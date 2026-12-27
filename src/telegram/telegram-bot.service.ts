import { Inject, Injectable, OnApplicationShutdown } from '@nestjs/common';
import type { ApplyMode } from '../common/config.schema.js';
import { ConfigService } from '../common/config.service.js';
import { toAppError } from '../common/errors.js';
import { ConsoleLoggerService } from '../common/logger.js';
import { StorageRepository } from '../storage/storage.repository.js';
import { TelegramAgentService } from './telegram-agent.service.js';
import {
  escapeTelegramHtml,
  TelegramClient,
  TelegramMessage,
} from './telegram.client.js';

const LAST_UPDATE_KEY = 'telegram_last_update_id';

export interface ManualRunRequest {
  mode?: ApplyMode;
}

export interface NotAppliedJobSummary {
  jobKey?: string;
  title: string;
  company?: string | null;
  url: string;
  reason: string;
}

/**
 * Servicio de notificaciones y conversación con agente IA vía Telegram.
 * - Soporta disparo rápido ("iniciar" / "/iniciar") para forzar una búsqueda inmediata.
 * - Delega mensajes en lenguaje natural a TelegramAgentService (Tool Calling con Nemotron).
 */
@Injectable()
export class TelegramBotService implements OnApplicationShutdown {
  private pollTimer: NodeJS.Timeout | null = null;
  private isPolling = false;
  private isRunActive = false;
  private currentSearchName: string | null = null;
  private stopRunRequested = false;
  private stopHandler: (() => Promise<void>) | null = null;
  private pendingRunRequest: ManualRunRequest | null = null;
  private pendingApplyRequest: { url: string; mode?: ApplyMode } | null = null;
  private humanInterventionResolver: ((replyText: string) => void) | null = null;

  constructor(
    @Inject(ConfigService) private readonly config: ConfigService,
    @Inject(TelegramClient) private readonly client: TelegramClient,
    @Inject(StorageRepository) private readonly storage: StorageRepository,
    @Inject(TelegramAgentService) private readonly agent: TelegramAgentService,
    @Inject(ConsoleLoggerService) private readonly logger: ConsoleLoggerService,
  ) {}

  get isEnabled(): boolean {
    return this.client.isConfigured;
  }

  /**
   * Inicia el polling continuo en segundo plano (usado en modo daemon).
   */
  startPolling(): void {
    if (!this.isEnabled || this.pollTimer) {
      return;
    }
    const intervalMs = this.config.env.TELEGRAM_POLL_INTERVAL_MS;
    this.logger.info('Telegram', `Polling del agente activo cada ${intervalMs}ms.`);
    this.pollTimer = setInterval(() => {
      void this.pollOnce();
    }, intervalMs);
  }

  stopPolling(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  onApplicationShutdown(): void {
    this.stopPolling();
  }

  /**
   * Marca si hay una corrida de búsqueda actualmente activa (evita encolar "iniciar").
   */
  setRunActive(active: boolean): void {
    this.isRunActive = active;
    if (!active) {
      this.currentSearchName = null;
      this.stopRunRequested = false;
    }
  }

  /** Actualiza el nombre de la búsqueda en curso para informarlo en Telegram. */
  setCurrentSearchName(searchName: string | null): void {
    this.currentSearchName = searchName;
  }

  /** Limpia cualquier señal previa de detención antes de empezar una nueva corrida. */
  resetStopRequest(): void {
    this.stopRunRequested = false;
  }

  /** Registra un callback (ej. cerrar Chromium) que se ejecuta al instante cuando llega una orden de detención. */
  setStopHandler(handler: (() => Promise<void>) | null): void {
    this.stopHandler = handler;
  }

  /** Indica si el usuario pidió detener la corrida actual desde Telegram. */
  isStopRequested(): boolean {
    return this.stopRunRequested;
  }

  /** Marca detención inmediata, desbloquea cualquier espera activa y ejecuta el cierre de navegador. */
  private triggerImmediateStop(): void {
    this.stopRunRequested = true;
    if (this.humanInterventionResolver) {
      const resolver = this.humanInterventionResolver;
      this.humanInterventionResolver = null;
      resolver('__STOP_RUN__');
    }
    if (this.stopHandler) {
      void this.stopHandler().catch(() => {});
    }
  }

  /**
   * Espera la respuesta del usuario por Telegram cuando una postulación requiere
   * intervención humana (ej. "continuar", "dejalo en blanco", "cancelar").
   */
  waitForHumanIntervention(timeoutMs = 7 * 60 * 1000): Promise<string | null> {
    if (!this.isEnabled) {
      return Promise.resolve(null);
    }
    // Asegurar polling activo aunque estemos en modo `apply-url` o `run` puntual
    const startedTempPolling = !this.pollTimer;
    if (startedTempPolling) {
      this.startPolling();
    }

    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.humanInterventionResolver = null;
        if (startedTempPolling) this.stopPolling();
        resolve(null);
      }, timeoutMs);

      this.humanInterventionResolver = (replyText: string) => {
        clearTimeout(timer);
        this.humanInterventionResolver = null;
        if (startedTempPolling) this.stopPolling();
        resolve(replyText);
      };
    });
  }

  /**
   * Consume (y limpia) una solicitud de inicio manual recibida desde Telegram.
   */
  consumeRunRequest(): ManualRunRequest | null {
    const request = this.pendingRunRequest;
    this.pendingRunRequest = null;
    return request;
  }

  /**
   * Consume (y limpia) una solicitud de postulación directa por URL recibida desde Telegram.
   */
  consumeApplyRequest(): { url: string; mode?: ApplyMode } | null {
    const request = this.pendingApplyRequest;
    this.pendingApplyRequest = null;
    return request;
  }

  // --- Notificaciones operativas ---

  async notifyRunStart(_runId: number, _mode: string): Promise<void> {
    if (!this.isEnabled) return;
    await this.client.sendMessage('🔎 <b>Iniciando búsqueda en LinkedIn...</b>');
  }

  async notifyJobMatch(input: {
    title: string;
    company: string | null;
    location: string | null;
    score: number;
    summary: string;
    url: string;
    kind: 'dry-run' | 'external_fit';
  }): Promise<void> {
    if (!this.isEnabled) return;
    const header =
      input.kind === 'external_fit'
        ? `🔗 <b>OFERTA APTA (Externa — ${input.score}/100)</b>`
        : `✨ <b>OFERTA APTA (Solicitud Sencilla — ${input.score}/100)</b>`;

    const lines = [
      header,
      `📌 <b>${escapeTelegramHtml(input.title)}</b>`,
      `🏢 ${escapeTelegramHtml(input.company ?? 'Empresa desconocida')} · 📍 ${escapeTelegramHtml(input.location ?? 'Sin ubicación')}`,
      `🧠 ${escapeTelegramHtml(input.summary)}`,
      `🔗 <a href="${escapeTelegramHtml(input.url)}">Ver oferta en LinkedIn</a>`,
    ];
    await this.client.sendMessage(lines.join('\n'));
  }

  async notifyApplicationSubmitted(input: {
    title: string;
    company: string | null;
    score: number;
    url: string;
    stepsCompleted: number;
  }): Promise<void> {
    if (!this.isEnabled) return;
    await this.client.sendMessage(
      [
        `✅ <b>POSTULACIÓN ENVIADA (${input.score}/100)</b>`,
        `📌 <b>${escapeTelegramHtml(input.title)}</b> @ ${escapeTelegramHtml(input.company ?? 'Empresa')}`,
        `📝 Pasos completados: ${input.stepsCompleted}`,
        `🔗 <a href="${escapeTelegramHtml(input.url)}">Ver oferta</a>`,
      ].join('\n'),
    );
  }

  async notifyInterventionNeeded(context: string, reason: string): Promise<void> {
    if (!this.isEnabled) return;
    await this.client.sendMessage(
      `🚨 <b>Intervención requerida (${escapeTelegramHtml(context)})</b>\n${escapeTelegramHtml(reason)}`,
    );
  }

  async notifyMemoryApplied(context: string, details: string[]): Promise<void> {
    if (!this.isEnabled) return;
    await this.client.sendMessage(
      [
        `🧠 <b>Dato aplicado y guardado en memoria (${escapeTelegramHtml(context)})</b>`,
        ...details.map((line) => `• ${escapeTelegramHtml(line)}`),
        '',
        'Continuando con la postulación...',
      ].join('\n'),
    );
  }

  /**
   * Avisa al usuario por Telegram que faltan archivos en private/ y explica cuáles enviar adjuntos.
   */
  async notifyMissingPrivateFiles(missingRequired: string[], optionalPdfPath?: string): Promise<void> {
    if (!this.isEnabled) return;
    const requiredList = missingRequired
      .map((fileName) => `• <code>${escapeTelegramHtml(fileName)}</code>`)
      .join('\n');
    const optionalLine = optionalPdfPath
      ? `\n\n📎 <b>Opcional (CV PDF):</b> <code>${escapeTelegramHtml(optionalPdfPath)}</code>`
      : '\n\n📎 <b>Opcional:</b> también podés adjuntar tu CV en formato <code>.pdf</code>.';

    await this.client.sendMessage(
      [
        '📂 <b>Faltan archivos de configuración privada para iniciar</b>',
        '',
        'Enviame estos archivos adjuntos directamente en este chat (en el orden que quieras):',
        requiredList,
        optionalLine,
        '',
        'Apenas reciba y valide todos los obligatorios, arranco automáticamente.',
      ].join('\n'),
    );
  }

  /**
   * Notifica que la configuración privada ya está completa y el agente quedó operativo.
   */
  async notifyPrivateFilesReady(): Promise<void> {
    if (!this.isEnabled) return;
    await this.client.sendMessage(
      '✅ <b>Todos los archivos privados fueron recibidos y validados.</b> Iniciando operación normal...',
    );
  }

  async notifyRunFinished(
    _runId: number,
    stats: { cardsSeen: number; newJobs: number; aiFitCount: number; appliedCount: number },
    statusLabel = 'finalizada',
    notApplied: NotAppliedJobSummary[] = [],
  ): Promise<void> {
    if (!this.isEnabled) return;

    const seenKeys = new Set<string>();
    const pendingNotApplied: Array<NotAppliedJobSummary & { resolvedKey: string }> = [];
    for (const item of notApplied) {
      const resolvedKey = item.jobKey ?? item.url;
      if (seenKeys.has(resolvedKey) || this.storage.hasNotifiedNotApplied(resolvedKey)) {
        continue;
      }
      seenKeys.add(resolvedKey);
      pendingNotApplied.push({ ...item, resolvedKey });
    }

    const summaryLines = [
      `📊 <b>Búsqueda ${escapeTelegramHtml(statusLabel)}</b>`,
      `• Tarjetas vistas: ${stats.cardsSeen}`,
      `• Nuevas: ${stats.newJobs}`,
      `• Aptas IA: ${stats.aiFitCount}`,
      `• Postulaciones enviadas: ${stats.appliedCount}`,
    ];
    if (pendingNotApplied.length > 0) {
      summaryLines.push(`• No postuladas (nuevas): ${pendingNotApplied.length}`);
    }
    await this.client.sendMessage(summaryLines.join('\n'));

    if (pendingNotApplied.length === 0) return;

    const maxMessageChars = 3700;
    const header = `📋 <b>Resumen de ofertas no postuladas (${pendingNotApplied.length})</b>`;
    let currentChunk = header;
    let allSent = true;

    for (let index = 0; index < pendingNotApplied.length; index++) {
      const item = pendingNotApplied[index];
      if (!item) continue;
      const companyPart = item.company ? ` @ ${escapeTelegramHtml(item.company)}` : '';
      const block = [
        `${index + 1}. <b>${escapeTelegramHtml(item.title)}</b>${companyPart}`,
        `   • Motivo: ${escapeTelegramHtml(item.reason)}`,
        `   • 🔗 <a href="${escapeTelegramHtml(item.url)}">Ver oferta</a>`,
      ].join('\n');

      if (currentChunk.length + block.length + 2 > maxMessageChars) {
        const ok = await this.client.sendMessage(currentChunk);
        if (!ok) allSent = false;
        currentChunk = block;
      } else {
        currentChunk = `${currentChunk}\n\n${block}`;
      }
    }

    if (currentChunk.length > 0) {
      const ok = await this.client.sendMessage(currentChunk);
      if (!ok) allSent = false;
    }

    if (allSent) {
      this.storage.markNotifiedNotApplied(
        pendingNotApplied.map((item) => ({ jobKey: item.resolvedKey, reason: item.reason })),
      );
    }
  }

  // --- Polling y despacho conversacional ---

  async pollOnce(): Promise<number> {
    if (!this.isEnabled || this.isPolling) {
      return 0;
    }
    this.isPolling = true;
    try {
      const lastId = Number(this.storage.getState(LAST_UPDATE_KEY) ?? '0') || 0;
      const updates = await this.client.getUpdates(lastId + 1);
      if (updates.length === 0) {
        return 0;
      }

      let highestUpdateId = lastId;
      let processedCount = 0;

      for (const update of updates) {
        if (update.update_id > highestUpdateId) {
          highestUpdateId = update.update_id;
        }
        const message = update.message;
        if (!message) continue;

        if (String(message.chat.id) !== this.client.authorizedChatId) {
          this.logger.warn(
            'Telegram',
            `Mensaje no autorizado ignorado desde chat ${message.chat.id}`,
          );
          continue;
        }

        await this.handleAuthorizedMessage(message);
        processedCount += 1;
      }

      if (highestUpdateId > lastId) {
        this.storage.setState(LAST_UPDATE_KEY, String(highestUpdateId));
      }

      return processedCount;
    } finally {
      this.isPolling = false;
    }
  }

  private async handleAuthorizedMessage(message: TelegramMessage): Promise<void> {
    // 1. Si el usuario autorizado adjuntó un archivo, descargarlo, validarlo y guardarlo en private/
    if (message.document) {
      await this.handleAuthorizedDocument(message);
      return;
    }

    const rawText = (message.text ?? '').trim();
    if (!rawText) return;

    const lowerText = rawText
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '');

    // PRIORIDAD MÁXIMA: "detener" / "parar" / "stop" pisa cualquier espera o proceso en curso y cierra Chromium al instante
    if (
      [
        'detener',
        '/detener',
        'parar',
        '/parar',
        'para',
        'stop',
        '/stop',
        'para la busqueda',
        'detene la busqueda',
        'detener la busqueda',
        'frena la busqueda',
        'cancela la busqueda',
      ].includes(lowerText)
    ) {
      if (!this.isRunActive && !this.humanInterventionResolver) {
        await this.client.sendMessage(
          'ℹ️ No hay ninguna búsqueda en curso. Sigo escuchando para la próxima búsqueda programada.',
        );
        return;
      }
      this.triggerImmediateStop();
      this.logger.warn('Telegram', '[CMD] Detención inmediata solicitada desde Telegram.');
      await this.client.sendMessage(
        '🛑 <b>Deteniendo la búsqueda actual...</b> Cierro el navegador al instante y quedo escuchando para la próxima búsqueda.',
      );
      return;
    }

    // Si el bot está esperando una respuesta humana en un formulario, entregarle el mensaje directo
    if (this.humanInterventionResolver) {
      const resolver = this.humanInterventionResolver;
      this.humanInterventionResolver = null;
      resolver(rawText);
      return;
    }

    // Atajo instantáneo: "iniciar" o "/iniciar" fuerza una búsqueda no programada sin gastar tokens
    if (lowerText === 'iniciar' || lowerText === '/iniciar') {
      const privateStatus = this.config.getPrivateFilesStatus();
      if (!privateStatus.ready) {
        await this.client.sendMessage(
          `⏳ Todavía no puedo iniciar porque faltan archivos en <code>private/</code>: ${privateStatus.missingRequired
            .map((fileName) => `<code>${escapeTelegramHtml(fileName)}</code>`)
            .join(', ')}. Enviamelos como adjuntos primero.`,
        );
        return;
      }
      if (this.isRunActive) {
        await this.client.sendMessage(
          '⏳ <b>Ya hay una búsqueda en curso.</b> Te aviso apenas termine.',
        );
        return;
      }
      this.pendingRunRequest = {};
      this.logger.info('Telegram', '[CMD] Inicio inmediato solicitado desde Telegram.');
      await this.client.sendMessage(
        '🚀 <b>Recibido.</b> Iniciando una búsqueda inmediata ahora mismo...',
      );
      return;
    }

    if (['/ayuda', '/help', '/comandos'].includes(lowerText)) {
      await this.client.sendMessage(
        [
          '🤖 <b>Linkedini — Agente buscador de empleos en LinkedIn</b>',
          '',
          'Podés hablarme en lenguaje natural, usar atajos o enviarme archivos adjuntos:',
          '• <i>"iniciar"</i> — fuerza una búsqueda inmediata.',
          '• <i>"detener"</i> — frena la búsqueda actual sin cerrar el bot.',
          '• <i>"agregá nestjs a las buenas y sacá php de las malas"</i>',
          '• <i>"mostrame las palabras negativas"</i>',
          '• <i>"qué búsquedas tenés programadas?"</i>',
          '• <i>"programá la búsqueda para las 09:00 y 18:00"</i>',
          '• <i>"postulate a https://www.linkedin.com/jobs/view/..."</i>',
          '• <i>"cómo venimos hoy?"</i>',
          '• 📎 <b>Adjuntar archivos</b>: enviá <code>cv.md</code>, <code>profile.json</code>, <code>searches.json</code>, <code>keywords.json</code> o tu <code>.pdf</code> para cargarlos o actualizarlos en <code>private/</code>.',
        ].join('\n'),
      );
      return;
    }

    // Si faltan archivos privados obligatorios, evitar invocar al agente con configuración incompleta
    const privateStatus = this.config.getPrivateFilesStatus();
    if (!privateStatus.ready) {
      await this.client.sendMessage(
        `⏳ Todavía faltan archivos obligatorios en <code>private/</code>: ${privateStatus.missingRequired
          .map((fileName) => `<code>${escapeTelegramHtml(fileName)}</code>`)
          .join(', ')}.\n\nEnviamelos como archivos adjuntos en este chat para activarme.`,
      );
      return;
    }

    // Conversación libre con el agente (Tool Calling con IA)
    try {
      const result = await this.agent.handleUserMessage(rawText, {
        isRunning: this.isRunActive,
        currentSearchName: this.currentSearchName,
      });
      if (result.requestedStop) {
        if (this.isRunActive || this.humanInterventionResolver) {
          this.triggerImmediateStop();
        } else {
          await this.client.sendMessage(
            `${result.replyHtml}\n\nℹ️ No había ninguna búsqueda en curso en este momento.`,
          );
          return;
        }
      }
      if (result.requestedRun.triggered) {
        if (this.isRunActive) {
          await this.client.sendMessage(
            `${result.replyHtml}\n\n⏳ <b>Nota:</b> Ya hay una búsqueda en curso; no se encoló otra.`,
          );
          return;
        }
        this.pendingRunRequest = { mode: result.requestedRun.mode };
      }
      if (result.requestedApply) {
        if (this.isRunActive) {
          await this.client.sendMessage(
            `${result.replyHtml}\n\n⏳ <b>Nota:</b> Ya hay una búsqueda en curso; esperá a que termine o mandá <code>detener</code> antes de postular a una URL puntual.`,
          );
          return;
        }
        this.pendingApplyRequest = result.requestedApply;
      }
      await this.client.sendMessage(result.replyHtml);
    } catch (error) {
      const appError = toAppError(error);
      this.logger.error('TelegramAgent', appError.message, appError.code);
      await this.client.sendMessage(
        `⚠️ No pude procesar tu pedido (<code>${escapeTelegramHtml(appError.code)}</code>): ${escapeTelegramHtml(appError.message)}`,
      );
    }
  }

  /**
   * Descarga, valida con Zod/firma mágica y guarda un archivo adjunto enviado al chat autorizado.
   */
  private async handleAuthorizedDocument(message: TelegramMessage): Promise<void> {
    const document = message.document;
    if (!document) return;

    const originalFileName = document.file_name?.trim() || '';
    if (!originalFileName) {
      await this.client.sendMessage(
        '⚠️ El archivo adjunto no tiene nombre. Envialo como <code>cv.md</code>, <code>profile.json</code>, <code>searches.json</code>, <code>keywords.json</code> o <code>.pdf</code>.',
      );
      return;
    }

    try {
      this.logger.info('Telegram', `📎 Recibiendo archivo adjunto "${originalFileName}"...`);
      const fileBuffer = await this.client.downloadFile(document.file_id);
      const saved = this.config.saveValidatedPrivateFile(originalFileName, fileBuffer);
      this.logger.success(
        'Telegram',
        `Archivo privado guardado: private/${saved.savedFileName} (${saved.summary})`,
      );

      const pendingLine =
        saved.status.missingRequired.length > 0
          ? `\n⏳ <b>Aún faltan:</b> ${saved.status.missingRequired.map((fileName) => `<code>${escapeTelegramHtml(fileName)}</code>`).join(', ')}`
          : '\n🎉 <b>Configuración privada completa.</b>';

      const pdfHintLine =
        saved.savedFileName.toLowerCase().endsWith('.pdf') &&
        saved.status.optionalPdfPath &&
        saved.status.optionalPdfPath !== saved.savedFileName
          ? `\nℹ️ Nota: tu <code>profile.json</code> referencia <code>${escapeTelegramHtml(saved.status.optionalPdfPath)}</code>. Asegurate de que coincida con <code>${escapeTelegramHtml(saved.savedFileName)}</code>.`
          : '';

      await this.client.sendMessage(
        `✅ <b>Guardado:</b> <code>private/${escapeTelegramHtml(saved.savedFileName)}</code>\n${escapeTelegramHtml(saved.summary)}${pendingLine}${pdfHintLine}`,
      );
    } catch (error) {
      const appError = toAppError(error);
      this.logger.error(
        'Telegram',
        `Error guardando archivo "${originalFileName}": ${appError.message}`,
        appError.code,
      );
      await this.client.sendMessage(
        `❌ <b>No se guardó <code>${escapeTelegramHtml(originalFileName)}</code></b>\n${escapeTelegramHtml(appError.message)}`,
      );
    }
  }
}
