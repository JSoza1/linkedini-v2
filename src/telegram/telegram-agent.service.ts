import { Inject, Injectable } from '@nestjs/common';
import { z } from 'zod';
import { LlmClient } from '../ai/llm.client.js';
import { ApplyMode, ApplyModeSchema } from '../common/config.schema.js';
import { ConfigService } from '../common/config.service.js';
import { ConsoleLoggerService } from '../common/logger.js';
import { StorageRepository } from '../storage/storage.repository.js';
import { escapeTelegramHtml } from './telegram.client.js';
import { TelegramScheduleService } from './telegram-schedule.service.js';

const KeywordBucketSchema = z.enum(['positive', 'negative', 'language']);

const ToolCallSchema = z.discriminatedUnion('tool', [
  z.object({
    tool: z.literal('add_keyword'),
    args: z.object({ bucket: KeywordBucketSchema, term: z.string().min(1) }),
  }),
  z.object({
    tool: z.literal('remove_keyword'),
    args: z.object({ bucket: KeywordBucketSchema, term: z.string().min(1) }),
  }),
  z.object({
    tool: z.literal('list_keywords'),
    args: z.object({ bucket: z.enum(['positive', 'negative', 'language', 'all']).default('all') }),
  }),
  z.object({
    tool: z.literal('list_searches'),
    args: z.object({}).default({}),
  }),
  z.object({
    tool: z.literal('toggle_search'),
    args: z.object({ searchId: z.string().min(1), enabled: z.boolean() }),
  }),
  z.object({
    tool: z.literal('get_schedule'),
    args: z.object({}).default({}),
  }),
  z.object({
    tool: z.literal('set_schedule'),
    args: z.object({
      mode: z.enum(['interval', 'daily_times']),
      intervalMinutes: z.number().int().min(10).max(1440).optional(),
      dailyTimes: z
        .array(z.string().regex(/^([01]\d|2[0-3]):([0-5]\d)$/))
        .optional(),
    }),
  }),
  z.object({
    tool: z.literal('trigger_run'),
    args: z.object({ mode: ApplyModeSchema.optional() }).default({}),
  }),
  z.object({
    tool: z.literal('stop_run'),
    args: z.object({}).default({}),
  }),
  z.object({
    tool: z.literal('apply_url'),
    args: z.object({
      url: z
        .string()
        .url()
        .refine((rawUrl) => rawUrl.includes('linkedin.com/jobs/'), {
          message: 'Debe ser una URL de empleo de LinkedIn',
        }),
      mode: ApplyModeSchema.optional(),
    }),
  }),
  z.object({
    tool: z.literal('get_stats'),
    args: z.object({}).default({}),
  }),
  z.object({
    tool: z.literal('list_memory'),
    args: z.object({}).default({}),
  }),
  z.object({
    tool: z.literal('set_memory'),
    args: z.object({
      key: z.string().min(2),
      value: z.string().min(1),
    }),
  }),
  z.object({
    tool: z.literal('delete_memory'),
    args: z.object({
      key: z.string().min(2),
    }),
  }),
]);

const AgentDecisionSchema = z.object({
  toolCalls: z.array(ToolCallSchema).default([]),
  reply: z.string().min(1),
});

export interface AgentTurnResult {
  replyHtml: string;
  requestedRun: { triggered: boolean; mode?: ApplyMode };
  requestedStop: boolean;
  requestedApply: { url: string; mode?: ApplyMode } | null;
}

/**
 * Agente conversacional de Telegram basado en Tool Calling con Nemotron.
 * Interpreta mensajes en lenguaje natural y ejecuta herramientas validadas con Zod
 * sobre keywords, búsquedas, horarios programados, estadísticas y disparo manual de corridas.
 */
@Injectable()
export class TelegramAgentService {
  constructor(
    @Inject(LlmClient) private readonly llm: LlmClient,
    @Inject(ConfigService) private readonly config: ConfigService,
    @Inject(StorageRepository) private readonly storage: StorageRepository,
    @Inject(TelegramScheduleService) private readonly schedule: TelegramScheduleService,
    @Inject(ConsoleLoggerService) private readonly logger: ConsoleLoggerService,
  ) {}

  /**
   * Procesa un mensaje en lenguaje natural del usuario, solicita al LLM las
   * herramientas (toolCalls) necesarias, las ejecuta de forma determinística
   * y arma la respuesta HTML final para Telegram.
   */
  async handleUserMessage(
    userMessage: string,
    runtimeStatus: { isRunning: boolean; currentSearchName?: string | null } = { isRunning: false },
  ): Promise<AgentTurnResult> {
    const searches = this.config.loadSearches();
    const currentSchedule = this.schedule.describeSchedule();
    const localTime = new Date().toLocaleTimeString('es-AR', { hour12: false });

    const systemPrompt = [
      'Eres Linkedini, el agente buscador de empleos en LinkedIn. Si te preguntan quién sos, presentate como Linkedini, el agente buscador de empleos en LinkedIn. Hablás en español claro, directo y profesional (evitá muletillas exageradas como "Che").',
      'Tenés acceso a herramientas (toolCalls) para gestionar el bot de búsqueda de empleo en LinkedIn.',
      'Herramientas disponibles:',
      '1. add_keyword: { "bucket": "positive"|"negative"|"language", "term": "..." } — suma una palabra/frase al filtro.',
      '2. remove_keyword: { "bucket": "positive"|"negative"|"language", "term": "..." } — quita una palabra/frase del filtro.',
      '3. list_keywords: { "bucket": "positive"|"negative"|"language"|"all" } — lista las palabras configuradas.',
      '4. list_searches: {} — lista las búsquedas de LinkedIn configuradas (activas e inactivas).',
      '5. toggle_search: { "searchId": "...", "enabled": true|false } — activa o desactiva una búsqueda por ID.',
      '6. get_schedule: {} — consulta el horario/intervalo programado actual.',
      '7. set_schedule: { "mode": "daily_times"|"interval", "dailyTimes": ["09:00","18:00"], "intervalMinutes": 360 } — programa horarios fijos diarios (formato HH:MM 24h) o intervalo en minutos.',
      '8. trigger_run: { "mode": "dry-run"|"fill-and-pause"|"auto-submit" (opcional) } — fuerza el inicio inmediato de una búsqueda no programada.',
      '9. stop_run: {} — detiene la búsqueda actualmente en curso (sin apagar el daemon ni Telegram). Usala cuando digan "pará", "para la búsqueda", "detené", "frená", "cortá" o "cancelá".',
      '10. apply_url: { "url": "https://www.linkedin.com/jobs/...", "mode": "auto-submit"|"fill-and-pause" (opcional — OMITILO salvo que el usuario pida explícitamente pausar antes de enviar) } — postula directamente a un enlace puntual de LinkedIn ignorando filtros.',
      '11. get_stats: {} — consulta estadísticas de ofertas y postulaciones de hoy.',
      '12. list_memory: {} — lista los datos extra aprendidos del candidato almacenados en memoria persistente.',
      '13. set_memory: { "key": "...", "value": "..." } — guarda o actualiza un dato extra del candidato en memoria persistente (ej. experiencia con herramientas de IA, licencia de conducir, nivel de una herramienta).',
      '14. delete_memory: { "key": "..." } — elimina un dato extra de la memoria persistente.',
      '',
      'REGLAS:',
      '- Si el usuario pregunta si estás buscando ahora o qué estás haciendo, respondé usando exactamente el "Estado actual en vivo" que te paso abajo.',
      '- Si el usuario te pregunta sobre algún dato suyo (ej. "cuánta experiencia tengo guardada en herramientas de IA?", "qué datos extra sabés de mí?"), usá la sección "Datos extra en memoria" de abajo y/o list_memory.',
      '- Si el usuario pregunta cómo actualizar su CV, perfil, búsquedas o keywords (en natural, sin usar tools), explicá exactamente cómo funciona tu actualización:',
      '  1. Puede enviarte directamente por este chat de Telegram los archivos adjuntos: cv.md (CV en texto/markdown para la IA), profile.json (datos estructurados, experiencia por tecnología, salarios y reglas), searches.json (URLs de búsqueda en LinkedIn), keywords.json (palabras positivas/negativas/idioma) y su CV en .pdf (el nombre del PDF debe coincidir con "cvPdfPath" en profile.json).',
      '  2. Cada adjunto se valida automáticamente (lista blanca, esquema Zod, firma %PDF- y mínimo 50 caracteres en cv.md) y se guarda en caliente en private/ sin necesidad de reiniciar ni hacer deploy.',
      '  3. Al cambiar cv.md o profile.json se recalcula el policyHash, por lo que las ofertas que antes quedaron en rejected_ai o external_fit se vuelven a evaluar automáticamente en el próximo ciclo.',
      '  4. Recordale también actualizar el PDF manualmente en su perfil/solicitudes de LinkedIn si ya tenía uno guardado en su cuenta.',
      '  5. Para datos puntuales rápidos (ej. un dato extra para formularios), también puede pedírtelo por texto y vos lo guardás con set_memory.',
      '- Cuando uses apply_url, NUNCA digas "ya me postulé": decí que estás abriendo la oferta para iniciar la postulación y que le avisás apenas termine.',
      '- Si el usuario pide varias acciones (ej. sumar 2 palabras y quitar 1), emití todos los toolCalls necesarios en el mismo turno.',
      '- Nunca inventes listas ni estadísticas en "reply": cuando uses list_keywords, list_searches, list_memory, get_schedule o get_stats, el sistema adjuntará automáticamente los datos reales debajo de tu respuesta, así que redactá "reply" como un encabezado breve en presente (ej. "Acá tenés las búsquedas configuradas:" o "Esta es tu programación actual:"), nunca como "te consulto y te digo".',
      '- Respondé ÚNICAMENTE con un JSON válido:',
      '{ "toolCalls": [ { "tool": "...", "args": { ... } } ], "reply": "Respuesta corta y natural al usuario" }',
    ].join('\n');

    const liveStatusText = runtimeStatus.isRunning
      ? `BUSCANDO AHORA${runtimeStatus.currentSearchName ? ` (en "${runtimeStatus.currentSearchName}")` : ''}`
      : 'EN REPOSO (esperando próxima búsqueda programada o comando "iniciar")';

    const learnedFacts = this.storage.listCandidateFacts();
    const memorySummary =
      learnedFacts.length > 0
        ? learnedFacts.map((fact) => `• ${fact.factKey}: ${fact.factValue}`).join('\n')
        : 'Sin datos extra guardados aún.';

    const userPrompt = [
      `Estado actual en vivo: ${liveStatusText}`,
      `Hora local actual: ${localTime}`,
      `Programación actual: ${currentSchedule}`,
      `IDs de búsquedas disponibles: ${searches.map((searchEntry) => `${searchEntry.id} (${searchEntry.enabled ? 'activa' : 'inactiva'})`).join(', ')}`,
      '',
      'Datos extra en memoria del candidato:',
      memorySummary,
      '',
      `Mensaje del usuario: "${userMessage}"`,
    ].join('\n');

    const decision = await this.llm.completeJson(
      [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      AgentDecisionSchema,
      { temperature: 0.1 },
    );

    const executionOutputs: string[] = [];
    const requestedRun: { triggered: boolean; mode?: ApplyMode } = { triggered: false };
    let requestedStop = false;
    let requestedApply: { url: string; mode?: ApplyMode } | null = null;

    for (const call of decision.toolCalls) {
      this.logger.info('TelegramAgent', `Ejecutando tool: ${call.tool}`);

      switch (call.tool) {
        case 'add_keyword': {
          const keywords = this.config.loadKeywords();
          const term = call.args.term.trim().toLowerCase();
          if (keywords[call.args.bucket].includes(term)) {
            executionOutputs.push(
              `⚠️ <code>${escapeTelegramHtml(term)}</code> ya estaba en <b>${call.args.bucket}</b>.`,
            );
          } else {
            keywords[call.args.bucket].push(term);
            this.config.saveKeywords(keywords);
            executionOutputs.push(
              `✅ Sumada a <b>${call.args.bucket}</b>: <code>${escapeTelegramHtml(term)}</code>`,
            );
          }
          break;
        }

        case 'remove_keyword': {
          const keywords = this.config.loadKeywords();
          const term = call.args.term.trim().toLowerCase();
          const idx = keywords[call.args.bucket].indexOf(term);
          if (idx === -1) {
            executionOutputs.push(
              `⚠️ <code>${escapeTelegramHtml(term)}</code> no estaba en <b>${call.args.bucket}</b>.`,
            );
          } else {
            keywords[call.args.bucket].splice(idx, 1);
            this.config.saveKeywords(keywords);
            executionOutputs.push(
              `🗑️ Quitada de <b>${call.args.bucket}</b>: <code>${escapeTelegramHtml(term)}</code>`,
            );
          }
          break;
        }

        case 'list_keywords': {
          const keywords = this.config.loadKeywords();
          const buckets: Array<'positive' | 'negative' | 'language'> =
            call.args.bucket === 'all' ? ['positive', 'negative', 'language'] : [call.args.bucket];
          for (const bucket of buckets) {
            const label =
              bucket === 'positive'
                ? '✅ Positivas'
                : bucket === 'negative'
                  ? '🚫 Negativas'
                  : '🌐 Idioma';
            executionOutputs.push(
              `<b>${label} (${keywords[bucket].length}):</b>\n${escapeTelegramHtml(keywords[bucket].join(', '))}`,
            );
          }
          break;
        }

        case 'list_searches': {
          const currentSearches = this.config.loadSearches();
          const lines = currentSearches.map(
            (entry) =>
              `${entry.enabled ? '🟢' : '⚪'} <code>${escapeTelegramHtml(entry.id)}</code> — ${escapeTelegramHtml(entry.name)} (máx ${entry.maxPages} págs)`,
          );
          executionOutputs.push(
            `🔍 <b>Búsquedas configuradas (${currentSearches.length}):</b>\n${lines.join('\n')}\n\n⏰ <b>Horario:</b> ${escapeTelegramHtml(this.schedule.describeSchedule())}`,
          );
          break;
        }

        case 'toggle_search': {
          const currentSearches = this.config.loadSearches();
          const target = currentSearches.find((entry) => entry.id === call.args.searchId);
          if (!target) {
            executionOutputs.push(
              `⚠️ No encontré la búsqueda <code>${escapeTelegramHtml(call.args.searchId)}</code>.`,
            );
          } else {
            target.enabled = call.args.enabled;
            this.config.saveSearches(currentSearches);
            executionOutputs.push(
              `${call.args.enabled ? '🟢 Activada' : '⚪ Desactivada'}: <code>${escapeTelegramHtml(target.id)}</code>`,
            );
          }
          break;
        }

        case 'get_schedule': {
          executionOutputs.push(
            `⏰ <b>Programación actual:</b> ${escapeTelegramHtml(this.schedule.describeSchedule())}`,
          );
          break;
        }

        case 'set_schedule': {
          const prev = this.schedule.getSchedule();
          const saved = this.schedule.saveSchedule({
            mode: call.args.mode,
            intervalMinutes: call.args.intervalMinutes ?? prev.intervalMinutes,
            dailyTimes: call.args.dailyTimes ?? prev.dailyTimes,
          });
          const desc =
            saved.mode === 'daily_times'
              ? `Horarios fijos diarios: ${saved.dailyTimes.join(', ')}`
              : `Cada ${saved.intervalMinutes} minutos`;
          executionOutputs.push(`⏰ <b>Programación actualizada:</b> ${escapeTelegramHtml(desc)}`);
          break;
        }

        case 'trigger_run': {
          requestedRun.triggered = true;
          requestedRun.mode = call.args.mode;
          executionOutputs.push(
            `🚀 <b>Búsqueda inmediata solicitada</b>${call.args.mode ? ` (modo: <code>${call.args.mode}</code>)` : ''}.`,
          );
          break;
        }

        case 'stop_run': {
          requestedStop = true;
          executionOutputs.push('🛑 <b>Solicitud de detención enviada.</b>');
          break;
        }

        case 'apply_url': {
          requestedApply = { url: call.args.url, mode: call.args.mode };
          executionOutputs.push(
            `📝 <b>Iniciando postulación en:</b>\n<code>${escapeTelegramHtml(call.args.url)}</code>`,
          );
          break;
        }

        case 'get_stats': {
          const stats = this.storage.getStats();
          const statusLines = Object.entries(stats.jobsByStatus)
            .map(([status, count]) => `• ${status}: ${count}`)
            .join('\n');
          executionOutputs.push(
            `📊 <b>Estadísticas:</b>\nPostulaciones hoy: <b>${stats.appliedToday}/${this.config.env.MAX_APPLICATIONS_PER_DAY}</b>\n${statusLines || 'Sin ofertas registradas aún.'}`,
          );
          break;
        }

        case 'list_memory': {
          const facts = this.storage.listCandidateFacts();
          if (facts.length === 0) {
            executionOutputs.push('🧠 <b>Memoria extra:</b> todavía no hay datos guardados.');
          } else {
            const lines = facts.map(
              (fact) =>
                `• <code>${escapeTelegramHtml(fact.factKey)}</code>: ${escapeTelegramHtml(fact.factValue)}`,
            );
            executionOutputs.push(`🧠 <b>Datos extra en memoria (${facts.length}):</b>\n${lines.join('\n')}`);
          }
          break;
        }

        case 'set_memory': {
          const saved = this.storage.upsertCandidateFact(call.args.key, call.args.value, 'manual');
          executionOutputs.push(
            `🧠 <b>Memoria actualizada:</b>\n<code>${escapeTelegramHtml(saved.factKey)}</code> = ${escapeTelegramHtml(saved.factValue)}`,
          );
          break;
        }

        case 'delete_memory': {
          const deleted = this.storage.deleteCandidateFact(call.args.key);
          executionOutputs.push(
            deleted
              ? `🗑️ <b>Dato eliminado de memoria:</b> <code>${escapeTelegramHtml(call.args.key)}</code>`
              : `⚠️ No encontré <code>${escapeTelegramHtml(call.args.key)}</code> en la memoria.`,
          );
          break;
        }
      }
    }

    const parts = [escapeTelegramHtml(decision.reply)];
    if (executionOutputs.length > 0) {
      parts.push(executionOutputs.join('\n\n'));
    }

    return {
      replyHtml: parts.join('\n\n'),
      requestedRun,
      requestedStop,
      requestedApply,
    };
  }
}
