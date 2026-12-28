import 'reflect-metadata';
import { existsSync } from 'node:fs';
import { NestFactory } from '@nestjs/core';
import { createInterface } from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { AppModule } from './app.module.js';
import { LlmClient } from './ai/llm.client.js';
import { BrowserService } from './browser/browser.service.js';
import { ApplyModeSchema } from './common/config.schema.js';
import { ConfigService } from './common/config.service.js';
import { AppError, toAppError } from './common/errors.js';
import { ConsoleLoggerService } from './common/logger.js';
import { OrchestratorService } from './orchestrator/orchestrator.service.js';
import { StorageRepository } from './storage/storage.repository.js';
import { TelegramBotService } from './telegram/telegram-bot.service.js';
import { TelegramClient } from './telegram/telegram.client.js';
import { TelegramScheduleService } from './telegram/telegram-schedule.service.js';

function printHelp(): void {
  console.log(`
linkedini-v2 — Agente CLI (NestJS Standalone + IA + Easy Apply + Telegram)

Comandos disponibles:
  npm run cli -- check-config                  Valida .env, private/cv.md, private/profile.json, private/searches.json y private/keywords.json
  npm run cli -- test-llm                      Prueba la conexión y salida JSON con el proveedor de IA configurado
  npm run cli -- test-telegram                 Envía un mensaje de prueba al chat de Telegram configurado en .env
  npm run cli -- login                         Abre Chromium visible con perfil persistente para iniciar sesión en LinkedIn
  npm run cli -- run                           Ejecuta una búsqueda usando APPLY_MODE de .env
  npm run cli -- run --mode=dry-run            Solo evalúa ofertas con IA contra tu CV (sin postular)
  npm run cli -- run --mode=fill-and-pause     Abre Solicitud Sencilla, completa inputs con IA y pausa antes de enviar
  npm run cli -- run --mode=auto-submit        Envía automáticamente si hay confianza alta (pausa si needsHuman=true)
  npm run cli -- apply-url <url> [--mode=...]  Postula directo a una oferta puntual ignorando filtros (default: fill-and-pause)
  npm run cli -- daemon [--mode=...] [--headless|--visible] Corre ciclos escuchando Telegram (acepta archivos private/ adjuntos si faltan)
  npm run start                                  Compila y arranca el agente completo (daemon + auto-submit + headless + Telegram)
  npm run start:visible                          Igual que start, pero con ventana de Chromium visible para observar/intervenir
  npm run cli -- stats                         Muestra resumen de ofertas, postulaciones y últimos errores en SQLite
  npm run cli -- help                          Muestra esta ayuda
`);
}

/**
 * Parsea el flag opcional --mode=<dry-run|fill-and-pause|auto-submit> desde los argumentos CLI.
 */
function parseModeFlag(cliArgs: string[]) {
  const modeFlag = cliArgs.find((argument) => argument.startsWith('--mode='));
  if (!modeFlag) return undefined;
  const rawMode = modeFlag.slice('--mode='.length);
  const parsedMode = ApplyModeSchema.safeParse(rawMode);
  if (!parsedMode.success) {
    throw new AppError(
      'CONFIG_INVALID',
      `Modo inválido "${rawMode}". Usá dry-run, fill-and-pause o auto-submit.`,
    );
  }
  return parsedMode.data;
}

/**
 * Ejecuta y muestra un checklist previo al arranque para validar credenciales,
 * archivos privados, búsquedas y estado opcional de Telegram antes de abrir Chromium.
 */
function runStartupChecklist(params: {
  config: ConfigService;
  logger: ConsoleLoggerService;
  telegramEnabled: boolean;
  effectiveMode: string;
  scheduleDescription?: string;
  allowNoEnabledSearches?: boolean;
}): void {
  const { config, logger, telegramEnabled, effectiveMode, scheduleDescription, allowNoEnabledSearches } =
    params;
  const baseUrl = config.env.LLM_BASE_URL.replace(/\/+$/, '');
  const isLocalLlm =
    baseUrl.startsWith('http://localhost') || baseUrl.startsWith('http://127.0.0.1');
  const hasApiKey = config.env.LLM_API_KEY.trim().length > 0;

  logger.info('Checklist', '📋 --- Verificación inicial del sistema ---');

  if (hasApiKey || isLocalLlm) {
    logger.success(
      'Checklist',
      `🧠 IA: ${config.env.LLM_MODEL} (${isLocalLlm ? 'local' : 'API key OK'})`,
    );
  } else {
    throw new AppError(
      'LLM_AUTH_ERROR',
      'Falta LLM_API_KEY en .env para conectar con el proveedor de IA.',
    );
  }

  if (telegramEnabled) {
    logger.success('Checklist', `💬 Telegram: ACTIVO (chat=${config.env.TELEGRAM_CHAT_ID})`);
  } else {
    logger.warn(
      'Checklist',
      '💬 Telegram: DESACTIVADO (completá TELEGRAM_BOT_TOKEN y TELEGRAM_CHAT_ID en .env para habilitar alertas y agente).',
    );
  }

  const candidate = config.loadCandidateBundle();
  const hasPdf = Boolean(candidate.cvPdfAbsolutePath && existsSync(candidate.cvPdfAbsolutePath));
  logger.success(
    'Checklist',
    `👤 Perfil y CV: ${candidate.profile.fullName} | PDF=${hasPdf ? 'OK' : 'no configurado'} | policyHash=${candidate.policyHash}`,
  );

  const searches = config.loadSearches();
  const enabledSearches = searches.filter((searchEntry) => searchEntry.enabled).length;
  if (enabledSearches === 0) {
    if (!allowNoEnabledSearches) {
      throw new AppError('CONFIG_INVALID', 'No hay búsquedas habilitadas en private/searches.json.');
    }
    logger.warn(
      'Checklist',
      `⚠️  Búsquedas: 0/${searches.length} activas (enviá searches.json o activá búsquedas por Telegram).`,
    );
  } else {
    logger.success('Checklist', `🔍 Búsquedas: ${enabledSearches}/${searches.length} activas`);
  }

  const keywords = config.loadKeywords();
  logger.success(
    'Checklist',
    `🏷️  Filtro idioma: ${keywords.language.length} frases`,
  );

  const schedulePart = scheduleDescription ? ` | ${scheduleDescription}` : '';
  logger.info(
    'Checklist',
    `⚙️  Ejecución: modo=${effectiveMode} | headless=${config.env.HEADLESS}${schedulePart}`,
  );
  logger.info('Checklist', '----------------------------------------');
}

async function bootstrap(): Promise<void> {
  const command = process.argv[2] ?? 'help';
  if (command === 'help' || command === '--help' || command === '-h') {
    printHelp();
    return;
  }

  // Permite forzar modo con/sin ventana desde CLI antes de cargar ConfigService
  if (process.argv.includes('--headless')) {
    process.env.HEADLESS = 'true';
  } else if (process.argv.includes('--visible')) {
    process.env.HEADLESS = 'false';
  }

  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ['error', 'warn'],
  });
  app.enableShutdownHooks();

  const logger = app.get(ConsoleLoggerService);
  const config = app.get(ConfigService);
  const storage = app.get(StorageRepository);

  try {
    switch (command) {
      case 'check-config': {
        const telegramBot = app.get(TelegramBotService);
        const scheduleService = app.get(TelegramScheduleService);
        runStartupChecklist({
          config,
          logger,
          telegramEnabled: telegramBot.isEnabled,
          effectiveMode: config.env.APPLY_MODE,
          scheduleDescription: scheduleService.describeSchedule(),
        });
        break;
      }

      case 'test-llm': {
        logger.info('AI', `Probando conexión con ${config.env.LLM_MODEL}...`);
        const llmClient = app.get(LlmClient);
        const connectionResult = await llmClient.testConnection();
        logger.success(
          'AI',
          `Conexión exitosa con ${connectionResult.model}: "${connectionResult.reply}"`,
        );
        break;
      }

      case 'test-telegram': {
        logger.info('Telegram', 'Enviando mensaje de prueba a Telegram...');
        const telegramClient = app.get(TelegramClient);
        await telegramClient.testConnection();
        logger.success('Telegram', 'Mensaje de prueba enviado correctamente.');
        break;
      }

      case 'daemon': {
        const defaultModeOverride = parseModeFlag(process.argv.slice(3));
        const orchestrator = app.get(OrchestratorService);
        const browser = app.get(BrowserService);
        const telegramBot = app.get(TelegramBotService);
        const scheduleService = app.get(TelegramScheduleService);

        let stopRequested = false;
        const onSignal = () => {
          stopRequested = true;
          telegramBot.stopPolling();
        };
        process.once('SIGINT', onSignal);
        process.once('SIGTERM', onSignal);

        // Si faltan archivos en private/ y Telegram está activo, esperar en modo bootstrap remoto en vez de crashear
        const initialPrivateStatus = config.getPrivateFilesStatus();
        if (!initialPrivateStatus.ready && telegramBot.isEnabled) {
          logger.warn(
            'Checklist',
            `📂 Faltan archivos privados obligatorios en ${config.privateDir}: ${initialPrivateStatus.missingRequired.join(', ')}`,
          );
          logger.info(
            'Daemon',
            '💬 Telegram activo: enviá los archivos faltantes como adjuntos al chat autorizado para iniciar automáticamente.',
          );

          telegramBot.startPolling();
          await telegramBot.notifyMissingPrivateFiles(
            initialPrivateStatus.missingRequired,
            initialPrivateStatus.optionalPdfPath,
          );

          while (!stopRequested && !config.getPrivateFilesStatus().ready) {
            await new Promise((resolvePromise) => setTimeout(resolvePromise, 2000));
          }

          if (stopRequested) {
            break;
          }

          await telegramBot.notifyPrivateFilesReady();
        }

        // Si hay cualquier error de configuración en private/ con Telegram activo, esperar sin crashear para poder corregirlo por chat
        let notifiedConfigError = false;
        while (!stopRequested) {
          try {
            runStartupChecklist({
              config,
              logger,
              telegramEnabled: telegramBot.isEnabled,
              effectiveMode: defaultModeOverride ?? config.env.APPLY_MODE,
              scheduleDescription: scheduleService.describeSchedule(),
              allowNoEnabledSearches: telegramBot.isEnabled,
            });
            break;
          } catch (checklistError) {
            if (!telegramBot.isEnabled) {
              throw checklistError;
            }
            const appErr = toAppError(checklistError);
            if (!notifiedConfigError) {
              logger.warn('Daemon', `Esperando corrección de configuración vía Telegram: ${appErr.message}`);
              telegramBot.startPolling();
              await telegramBot.notifyInterventionNeeded(
                'Configuración',
                `${appErr.message}\n\nEnviame el archivo corregido por este chat (cv.md, profile.json, searches.json o keywords.json) y arranco automáticamente.`,
              );
              notifiedConfigError = true;
            }
            await new Promise((resolvePromise) => setTimeout(resolvePromise, 3000));
          }
        }
        if (stopRequested) {
          break;
        }
        if (notifiedConfigError) {
          await telegramBot.notifyPrivateFilesReady();
        }

        telegramBot.startPolling();

        logger.info(
          'Daemon',
          `Modo continuo iniciado (${scheduleService.describeSchedule()} | Telegram=${telegramBot.isEnabled ? 'activo' : 'desactivado'}). Ctrl+C para salir.`,
        );

        let lastRunTimestampMs: number | null = null;
        let lastDailySlotKey: string | null = null;

        while (!stopRequested) {
          const applyRequest = telegramBot.consumeApplyRequest();
          if (applyRequest) {
            const effectiveMode =
              applyRequest.mode ?? defaultModeOverride ?? config.env.APPLY_MODE;
            try {
              await orchestrator.applyByUrl(applyRequest.url, effectiveMode);
            } catch (applyError) {
              const appErr = toAppError(applyError);
              logger.error('Daemon', `Error en apply-url: ${appErr.message}`, appErr.code);
              await telegramBot.notifyInterventionNeeded(
                'ApplyUrl',
                `${appErr.code}: ${appErr.message}`,
              );
            } finally {
              await browser.close();
            }
            if (!stopRequested) {
              logger.info(
                'Daemon',
                `💤 Esperando próxima ejecución (${scheduleService.describeSchedule()}) o comando en Telegram...`,
              );
            }
            continue;
          }

          const manualRequest = telegramBot.consumeRunRequest();
          const dueCheck = scheduleService.isDueNow(lastRunTimestampMs, lastDailySlotKey);

          if (manualRequest || dueCheck.due) {
            const effectiveMode = manualRequest?.mode ?? defaultModeOverride;
            if (dueCheck.slotKey) {
              lastDailySlotKey = dueCheck.slotKey;
            }
            lastRunTimestampMs = Date.now();

            try {
              await orchestrator.runOnce(effectiveMode);
            } catch (cycleError) {
              const appErr = toAppError(cycleError);
              logger.error('Daemon', `Error en ciclo: ${appErr.message}`, appErr.code);
              await telegramBot.notifyInterventionNeeded(
                'Daemon',
                `${appErr.code}: ${appErr.message}`,
              );
            } finally {
              // Cerrar Chromium entre ciclos para liberar RAM (clave para VPS / Dokploy)
              await browser.close();
            }

            if (!stopRequested) {
              logger.info(
                'Daemon',
                `💤 Esperando próxima ejecución (${scheduleService.describeSchedule()}) o comando "iniciar" en Telegram...`,
              );
            }
          }

          await new Promise((resolvePromise) => setTimeout(resolvePromise, 2000));
        }
        break;
      }

      case 'login': {
        const browser = app.get(BrowserService);
        const page = await browser.open({ forceVisible: true });
        await page.goto('https://www.linkedin.com/feed/', { waitUntil: 'domcontentloaded' });
        logger.info(
          'Login',
          'Si no estás logueado, iniciá sesión manualmente en la ventana de Chromium (incluyendo CAPTCHA/2FA).',
        );
        const readlineInterface = createInterface({ input, output });
        try {
          await readlineInterface.question(
            '\nPresioná [ENTER] cuando ya veas tu feed de LinkedIn cargado... ',
          );
        } finally {
          readlineInterface.close();
        }
        const currentUrl = page.url();
        logger.success(
          'Login',
          `Sesión guardada en el perfil persistente. URL actual: ${currentUrl}`,
        );
        break;
      }

      case 'run': {
        const modeOverride = parseModeFlag(process.argv.slice(3));
        const telegramBot = app.get(TelegramBotService);
        runStartupChecklist({
          config,
          logger,
          telegramEnabled: telegramBot.isEnabled,
          effectiveMode: modeOverride ?? config.env.APPLY_MODE,
        });
        const orchestrator = app.get(OrchestratorService);
        await orchestrator.runOnce(modeOverride);
        break;
      }

      case 'apply-url': {
        const args = process.argv.slice(3);
        const targetUrl = args.find((argument) => !argument.startsWith('--'));
        if (!targetUrl) {
          throw new AppError(
            'CONFIG_INVALID',
            'Falta la URL de LinkedIn. Uso: npm run cli -- apply-url <https://www.linkedin.com/jobs/view/...> [--mode=fill-and-pause]',
          );
        }
        const modeOverride = parseModeFlag(args) ?? 'fill-and-pause';
        const orchestrator = app.get(OrchestratorService);
        await orchestrator.applyByUrl(targetUrl, modeOverride);
        break;
      }

      case 'stats': {
        const stats = storage.getStats();
        console.log('\n=== Estadísticas linkedini-v2 ===');
        console.log(
          `Postulaciones enviadas hoy: ${stats.appliedToday}/${config.env.MAX_APPLICATIONS_PER_DAY}`,
        );
        console.log('Ofertas por estado:', stats.jobsByStatus);
        console.log(`Últimas corridas (${stats.recentRuns.length}):`, stats.recentRuns);
        if (stats.recentErrors.length > 0) {
          console.log(`Últimos errores (${stats.recentErrors.length}):`, stats.recentErrors);
        }
        break;
      }

      case 'inspect-dom': {
        const searches = config.loadSearches().filter((searchEntry) => searchEntry.enabled);
        const targetUrl = searches[0]?.url;
        if (!targetUrl) {
          throw new AppError('CONFIG_INVALID', 'No hay búsquedas activas en private/searches.json.');
        }
        const browser = app.get(BrowserService);
        const page = await browser.open({ forceVisible: true });
        await page.goto(targetUrl, { waitUntil: 'domcontentloaded' });
        await browser.humanDelay(3500, 4500);

        const domSnapshot = await page.evaluate(() => {
          // 1. Contenedores scrolleables reales (panel izquierdo y derecho)
          const scrollables = Array.from(document.querySelectorAll<HTMLElement>('div, ul, section, main'))
            .filter((element) => {
              const style = window.getComputedStyle(element);
              const overflowY = style.overflowY;
              return (
                (overflowY === 'auto' || overflowY === 'scroll') &&
                element.scrollHeight > element.clientHeight + 50 &&
                element.clientWidth > 200
              );
            })
            .slice(0, 6)
            .map((element) => ({
              tag: element.tagName.toLowerCase(),
              id: element.id || null,
              className: element.className.toString().slice(0, 120),
              dataAttrs: Array.from(element.attributes)
                .filter((attr) => attr.name.startsWith('data-') || attr.name === 'role')
                .map((attr) => `${attr.name}=${attr.value}`),
              rect: {
                x: Math.round(element.getBoundingClientRect().x),
                w: Math.round(element.clientWidth),
                h: Math.round(element.clientHeight),
                scrollH: Math.round(element.scrollHeight),
              },
            }));

          // 2. Enlaces o elementos clickeables dentro de la mitad izquierda (lista de empleos)
          const leftSideElements = Array.from(
            document.querySelectorAll<HTMLElement>('a, [role="button"], [data-view-name], [data-job-id], li'),
          )
            .filter((element) => {
              const rect = element.getBoundingClientRect();
              const text = (element.innerText || '').trim();
              return rect.x < 550 && rect.y > 120 && rect.height > 20 && rect.height < 220 && text.length > 10;
            })
            .slice(0, 12)
            .map((element) => ({
              tag: element.tagName.toLowerCase(),
              href: element.getAttribute('href')?.slice(0, 100) || null,
              role: element.getAttribute('role') || null,
              dataAttrs: Array.from(element.attributes)
                .filter((attr) => attr.name.startsWith('data-'))
                .map((attr) => `${attr.name}=${attr.value.slice(0, 40)}`),
              text: (element.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 80),
            }));

          // 3. Botones visibles relacionados con Solicitud sencilla o Paginación
          const buttons = Array.from(document.querySelectorAll<HTMLElement>('button, a[role="button"]'))
            .filter((element) => {
              const label = `${element.getAttribute('aria-label') || ''} ${element.innerText || ''}`.toLowerCase();
              return (
                label.includes('solicitud') ||
                label.includes('easy apply') ||
                label.includes('siguiente') ||
                label.includes('next') ||
                label.includes('página') ||
                label.includes('page')
              );
            })
            .slice(0, 15)
            .map((element) => ({
              tag: element.tagName.toLowerCase(),
              ariaLabel: element.getAttribute('aria-label'),
              dataViewName: element.getAttribute('data-view-name'),
              text: (element.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 60),
              className: element.className.toString().slice(0, 80),
            }));

          return { url: window.location.href, scrollables, leftSideElements, buttons };
        });

        console.log('\n=== DOM SNAPSHOT (/jobs/search-results/) ===');
        console.log(JSON.stringify(domSnapshot, null, 2));
        break;
      }

      default:
        logger.warn('CLI', `Comando desconocido: "${command}"`);
        printHelp();
        process.exitCode = 1;
    }
  } catch (error) {
    const appError = toAppError(error);
    logger.error('CLI', appError.message, appError.code);
    storage.logEvent('error', appError.message, appError.code);
    process.exitCode = 1;
  } finally {
    await app.close();
  }
}

void bootstrap();
