import { Inject, Injectable } from '@nestjs/common';
import { createInterface } from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import type { Page } from 'playwright';
import { JobEvaluatorService } from '../ai/job-evaluator.service.js';
import { BrowserService } from '../browser/browser.service.js';
import type { ApplyMode } from '../common/config.schema.js';
import { ConfigService } from '../common/config.service.js';
import { AppError, toAppError } from '../common/errors.js';
import { ConsoleLoggerService } from '../common/logger.js';
import { RulesFilterService } from '../filter/rules-filter.service.js';
import { EasyApplyFillerService } from '../linkedin/easy-apply-filler.service.js';
import { LinkedInScraperService } from '../linkedin/linkedin-scraper.service.js';
import { StorageRepository } from '../storage/storage.repository.js';
import { type NotAppliedJobSummary, TelegramBotService } from '../telegram/telegram-bot.service.js';

export interface RunSummary {
  runId: number;
  mode: ApplyMode;
  cardsSeen: number;
  newJobs: number;
  aiFitCount: number;
  appliedCount: number;
}

/**
 * Orquestador principal de cada corrida de búsqueda y postulación.
 * Ejecuta el pipeline en cascada: caché SQLite -> filtros rápidos -> IA contra CV -> Easy Apply.
 */
@Injectable()
export class OrchestratorService {
  constructor(
    @Inject(ConfigService) private readonly config: ConfigService,
    @Inject(BrowserService) private readonly browser: BrowserService,
    @Inject(LinkedInScraperService) private readonly scraper: LinkedInScraperService,
    @Inject(EasyApplyFillerService) private readonly easyApply: EasyApplyFillerService,
    @Inject(RulesFilterService) private readonly rules: RulesFilterService,
    @Inject(JobEvaluatorService) private readonly evaluator: JobEvaluatorService,
    @Inject(StorageRepository) private readonly storage: StorageRepository,
    @Inject(ConsoleLoggerService) private readonly logger: ConsoleLoggerService,
    @Inject(TelegramBotService) private readonly telegram: TelegramBotService,
  ) {}

  async runOnce(modeOverride?: ApplyMode): Promise<RunSummary> {
    const mode: ApplyMode = modeOverride ?? this.config.env.APPLY_MODE;
    const candidate = this.config.loadCandidateBundle();
    const searches = this.config.loadSearches().filter((searchEntry) => searchEntry.enabled);

    if (searches.length === 0) {
      throw new AppError(
        'CONFIG_INVALID',
        'No hay búsquedas habilitadas en private/searches.json.',
      );
    }

    const runId = this.storage.createRun(mode);
    const stats = {
      cardsSeen: 0,
      newJobs: 0,
      aiFitCount: 0,
      appliedCount: 0,
    };
    const notApplied: NotAppliedJobSummary[] = [];

    const appliedTodayStart = this.storage.countSubmittedApplicationsToday();
    // Caché efímero solo para esta corrida: evita re-cliquear la misma tarjeta entre URLs solapadas
    const sessionSeenSignatures = new Set<string>();
    this.telegram.resetStopRequest();
    this.telegram.setRunActive(true);
    this.telegram.setStopHandler(() => this.browser.close());
    this.logger.info(
      'Run',
      `🚀 Iniciando búsqueda | modo=${mode} | modelo=${this.config.env.LLM_MODEL} | postulaciones hoy=${appliedTodayStart}/${this.config.env.MAX_APPLICATIONS_PER_DAY}`,
    );
    await this.telegram.notifyRunStart(runId, mode);
    await this.telegram.pollOnce();

    try {
      let page = await this.browser.open();
      await this.scraper.ensureSession(page);
      await this.ensureAuthenticatedOrPause(page, 'Inicio de sesión');
      this.logger.success('Run', 'Sesión de LinkedIn confirmada.');

      let consecutiveEmptyPages = 0;
      let dailyLimitReachedOnLinkedIn = false;

      for (let searchIndex = 0; searchIndex < searches.length; searchIndex++) {
        const search = searches[searchIndex];
        if (!search || dailyLimitReachedOnLinkedIn || this.telegram.isStopRequested()) {
          break;
        }

        // Reciclar Chromium al cambiar de búsqueda para liberar toda la memoria acumulada por la SPA de LinkedIn
        if (searchIndex > 0) {
          this.logger.info('Browser', '♻️  Reciclando Chromium para liberar memoria RAM...');
          await this.browser.close();
          page = await this.browser.open();
        }

        this.telegram.setCurrentSearchName(search.name);
        this.logger.info('Search', `🔍 === ${search.name} (máx ${search.maxPages} págs) ===`);
        await this.scraper.openSearchUrl(page, search.url);
        await this.ensureAuthenticatedOrPause(page, `Búsqueda "${search.name}"`);

        for (let pageNum = 1; pageNum <= search.maxPages; pageNum++) {
          await this.telegram.pollOnce();
          if (this.telegram.isStopRequested()) {
            break;
          }
          // Recarga keywords en cada página para aplicar en vivo cambios hechos desde Telegram
          const keywords = this.config.loadKeywords();
          const languageFilters = keywords.language;

          await this.ensureAuthenticatedOrPause(page, `${search.id} pág ${pageNum}`);
          this.logger.info('Search', `📄 [${search.id}] Página ${pageNum}/${search.maxPages}...`);
          const cards = await this.scraper.scrollAndExtractCards(page);
          stats.cardsSeen += cards.length;
          this.logger.info('Search', `🃏 Tarjetas detectadas: ${cards.length}`);

          if (cards.length === 0) {
            consecutiveEmptyPages += 1;
            const softBlockReason = await this.scraper.detectSoftBlock(page);
            if (softBlockReason) {
              this.logger.warn('Guard', `Bloqueo/aviso detectado: ${softBlockReason}`);
              this.storage.logEvent('warn', softBlockReason, 'LINKEDIN_CHALLENGE', runId);
            } else {
              this.logger.warn(
                'Search',
                `0 tarjetas detectadas en esta página (racha vacía: ${consecutiveEmptyPages}/6).`,
              );
            }

            if (consecutiveEmptyPages >= 6) {
              const alertMessage =
                softBlockReason ??
                '6 páginas seguidas con 0 tarjetas: posible bloqueo silencioso o cambio de DOM en LinkedIn.';
              if (this.config.env.HEADLESS) {
                throw new AppError('LINKEDIN_SELECTOR_EMPTY', alertMessage);
              }
              const userChoice = await this.promptUser(
                `\n⚠️  [Guard] ${alertMessage}\n` +
                  `   Revisá la ventana de Chrome. Presioná [ENTER] para seguir con la próxima búsqueda, o escribí 's' para detener la corrida: `,
              );
              if (userChoice.toLowerCase() === 's') {
                this.storage.finishRun(runId, 'cancelled', stats);
                return { runId, mode, ...stats };
              }
              consecutiveEmptyPages = 0;
            }
            break;
          }

          consecutiveEmptyPages = 0;

          for (const card of cards) {
            if (this.telegram.isStopRequested()) {
              break;
            }
            const cardSignature = `${card.title.toLowerCase()}|${(card.company ?? '').toLowerCase()}|${(card.location ?? '').toLowerCase()}`;
            if (sessionSeenSignatures.has(cardSignature)) {
              this.logger.info(
                'Skip',
                `⏭️  Ya revisada en esta búsqueda: "${card.title}" @ ${card.company ?? 'Empresa'}`,
              );
              continue;
            }
            sessionSeenSignatures.add(cardSignature);

            // 1. Si la tarjeta ya trae linkedinJobId, chequear SQLite antes de tocar nada
            const existingBeforeClick = card.linkedinJobId
              ? this.storage.findJobById(card.linkedinJobId)
              : undefined;

            if (
              existingBeforeClick &&
              this.shouldSkipExistingJob(existingBeforeClick, candidate.policyHash)
            ) {
              this.logger.info(
                'Skip',
                `⏭️  Ya vista (${existingBeforeClick.status}): "${card.title}" @ ${card.company ?? 'Empresa'}`,
              );
              continue;
            }

            // Título, ubicación y modalidad se evalúan semánticamente con la IA (sin bloqueos locales).
            // 2. Abrir detalle en el panel derecho (resuelve el linkedinJobId real + descripción + Easy Apply)
            const detail = await this.scraper.openJobDetail(page, card);
            const resolvedJobId = detail.linkedinJobId;
            if (!resolvedJobId) {
              this.logger.warn(
                'Scraper',
                `No se pudo resolver linkedin_job_id para "${card.title}". Saltando.`,
              );
              continue;
            }

            const existing = this.storage.findJobById(resolvedJobId);
            if (existing && this.shouldSkipExistingJob(existing, candidate.policyHash)) {
              this.logger.info(
                'Skip',
                `⏭️  Ya vista (${existing.status}): "${card.title}" @ ${card.company ?? 'Empresa'}`,
              );
              continue;
            }
            if (!existing) {
              stats.newJobs += 1;
            }

            const description = detail.description || existing?.description || '';
            const isEasyApply = detail.isEasyApply;
            const jobUrl = detail.url;

            if (description.length < 30) {
              this.logger.warn(
                'Scraper',
                `Descripción vacía o demasiado corta para "${card.title}" (${resolvedJobId}). Saltando.`,
              );
              continue;
            }

            // 4. Filtro rápido de idioma en descripción
            const langEval = this.rules.evaluateLanguage(description, languageFilters);
            if (!langEval.passed) {
              this.storage.upsertJob({
                linkedinJobId: resolvedJobId,
                url: jobUrl,
                title: card.title,
                company: card.company,
                location: card.location,
                isEasyApply,
                description,
                searchId: search.id,
                status: 'rejected_language',
                matchedKeyword: null,
                rejectReason: langEval.blockedBy ?? 'language_filtered',
              });
              this.logger.info(
                'Filter',
                `🌐 Descartada por idioma ("${langEval.blockedBy}"): ${card.title}`,
              );
              notApplied.push({
                jobKey: resolvedJobId,
                title: card.title,
                company: card.company,
                url: jobUrl,
                reason: `Idioma excluido ("${langEval.blockedBy ?? 'otro idioma'}")`,
              });
              continue;
            }

            // Guardar oferta base antes de evaluar con IA
            this.storage.upsertJob({
              linkedinJobId: resolvedJobId,
              url: jobUrl,
              title: card.title,
              company: card.company,
              location: card.location,
              isEasyApply,
              description,
              searchId: search.id,
              status: 'new',
              matchedKeyword: null,
            });

            // 5. Evaluación con IA (Nemotron) contra CV + Profile (con caché por policyHash)
            let isFit = false;
            let score = 0;
            let summary = '';

            if (existing?.ai_policy_hash === candidate.policyHash && existing.ai_fit !== null) {
              isFit = existing.ai_fit === 1;
              score = existing.ai_score ?? 0;
              summary = existing.ai_summary ?? '';
              this.logger.info(
                'AI',
                `🧠 [CACHÉ · ${isFit ? 'APTA' : 'NO APTA'} ${score}/100] ${card.title} (${card.company ?? 'Empresa'})`,
              );
            } else {
              this.logger.info(
                'AI',
                `🧠 Evaluando con IA: "${card.title}" @ ${card.company ?? 'Empresa'}...`,
              );
              let evalResult;
              try {
                evalResult = await this.evaluator.evaluate(
                  {
                    linkedinJobId: resolvedJobId,
                    title: card.title,
                    company: card.company,
                    location: card.location,
                    description,
                    isEasyApply,
                  },
                  candidate,
                );
              } catch (evalError) {
                const appError = toAppError(evalError);
                // Si la API key es inválida, abortar; para errores puntuales de una oferta, registrar y continuar
                if (appError.code === 'LLM_AUTH_ERROR') {
                  throw appError;
                }
                this.logger.error(
                  'AI',
                  `Falló evaluación de "${card.title}": ${appError.message}. Continuando con la siguiente oferta...`,
                  appError.code,
                );
                this.storage.logEvent('error', appError.message, appError.code, runId);
                notApplied.push({
                  jobKey: resolvedJobId,
                  title: card.title,
                  company: card.company,
                  url: jobUrl,
                  reason: `Error al evaluar con IA: ${appError.message}`,
                });
                continue;
              }

              isFit = evalResult.fit;
              score = evalResult.score;
              summary = evalResult.summary;

              const nextStatus = !isFit
                ? 'rejected_ai'
                : isEasyApply
                  ? 'ai_fit'
                  : 'external_fit';

              this.storage.saveAiEvaluation({
                linkedinJobId: resolvedJobId,
                fit: isFit,
                score,
                summary,
                reasoningJson: JSON.stringify(evalResult),
                policyHash: candidate.policyHash,
                status: nextStatus,
              });

              if (isFit) {
                this.logger.success(
                  'AI',
                  `✨ [APTA · Puntaje ${score}/100] ${card.title} @ ${card.company ?? 'Empresa'} — ${summary}`,
                );
              } else {
                this.logger.info(
                  'AI',
                  `🚫 [NO APTA · Puntaje ${score}/100] ${card.title} @ ${card.company ?? 'Empresa'} — ${summary}`,
                );
              }
            }

            if (!isFit) {
              const reasonParts = [`IA ${score}/100`];
              if (summary) {
                reasonParts.push(summary);
              }
              notApplied.push({
                jobKey: resolvedJobId,
                title: card.title,
                company: card.company,
                url: jobUrl,
                reason: reasonParts.join(' — '),
              });
              continue;
            }

            stats.aiFitCount += 1;

            // 6. Postulación (solo Solicitud Sencilla por ahora)
            if (!isEasyApply) {
              this.logger.info(
                'Apply',
                `🔗 Oferta apta pero con postulación externa (guardada como external_fit): ${jobUrl}`,
              );
              notApplied.push({
                jobKey: resolvedJobId,
                title: card.title,
                company: card.company,
                url: jobUrl,
                reason: `Apta (${score}/100), pero con postulación externa`,
              });
              await this.telegram.notifyJobMatch({
                title: card.title,
                company: card.company,
                location: card.location,
                score,
                summary,
                url: jobUrl,
                kind: 'external_fit',
              });
              continue;
            }

            if (mode === 'dry-run') {
              this.logger.success(
                'DryRun',
                `📝 Apta para Solicitud Sencilla (${score}/100): ${jobUrl}`,
              );
              notApplied.push({
                jobKey: resolvedJobId,
                title: card.title,
                company: card.company,
                url: jobUrl,
                reason: `Apta (${score}/100), no enviada por modo dry-run`,
              });
              await this.telegram.notifyJobMatch({
                title: card.title,
                company: card.company,
                location: card.location,
                score,
                summary,
                url: jobUrl,
                kind: 'dry-run',
              });
              continue;
            }

            // Chequear topes diarios y por corrida
            const totalToday = appliedTodayStart + stats.appliedCount;
            if (stats.appliedCount >= this.config.env.MAX_APPLICATIONS_PER_RUN) {
              this.logger.warn(
                'Apply',
                `Límite por corrida alcanzado (${this.config.env.MAX_APPLICATIONS_PER_RUN}). Se detienen nuevas postulaciones.`,
              );
              notApplied.push({
                jobKey: resolvedJobId,
                title: card.title,
                company: card.company,
                url: jobUrl,
                reason: `Apta (${score}/100), límite por corrida alcanzado (${this.config.env.MAX_APPLICATIONS_PER_RUN})`,
              });
              break;
            }
            if (totalToday >= this.config.env.MAX_APPLICATIONS_PER_DAY) {
              this.logger.warn(
                'Apply',
                `Límite diario alcanzado (${this.config.env.MAX_APPLICATIONS_PER_DAY}). Se detienen nuevas postulaciones.`,
              );
              notApplied.push({
                jobKey: resolvedJobId,
                title: card.title,
                company: card.company,
                url: jobUrl,
                reason: `Apta (${score}/100), límite diario alcanzado (${this.config.env.MAX_APPLICATIONS_PER_DAY})`,
              });
              break;
            }

            const softBlockBeforeApply = await this.scraper.detectSoftBlock(page);
            if (softBlockBeforeApply) {
              this.logger.warn('Guard', `${softBlockBeforeApply} Se detienen nuevas postulaciones.`);
              this.storage.logEvent('warn', softBlockBeforeApply, 'LINKEDIN_CHALLENGE', runId);
              notApplied.push({
                jobKey: resolvedJobId,
                title: card.title,
                company: card.company,
                url: jobUrl,
                reason: `Bloqueo temporal de LinkedIn: ${softBlockBeforeApply}`,
              });
              dailyLimitReachedOnLinkedIn = true;
              break;
            }

            const applyResult = await this.easyApply.applyToJob(
              page,
              {
                linkedinJobId: resolvedJobId,
                title: card.title,
                company: card.company,
                location: card.location,
                description,
                isEasyApply,
              },
              candidate,
              mode,
              runId,
            );

            if (applyResult.status === 'submitted') {
              stats.appliedCount += 1;
              await this.telegram.notifyApplicationSubmitted({
                title: card.title,
                company: card.company,
                score,
                url: jobUrl,
                stepsCompleted: applyResult.stepsCompleted,
              });
              await this.browser.humanDelay(3000, 6000);
            } else {
              notApplied.push({
                jobKey: resolvedJobId,
                title: card.title,
                company: card.company,
                url: jobUrl,
                reason: `Postulación no enviada (${applyResult.status})${applyResult.errorMessage ? `: ${applyResult.errorMessage}` : ''}`,
              });
            }
          }

          if (pageNum < search.maxPages) {
            const moved = await this.scraper.goToNextPage(page);
            if (!moved) {
              this.logger.info('Search', '⏹️  Fin de resultados para esta búsqueda.');
              break;
            }
          }
        }
      }

      if (this.telegram.isStopRequested()) {
        this.storage.finishRun(runId, 'cancelled', stats);
        this.logger.warn(
          'Run',
          `🛑 Búsqueda detenida por pedido en Telegram | tarjetas=${stats.cardsSeen} | nuevas=${stats.newJobs} | aptas IA=${stats.aiFitCount} | postuladas=${stats.appliedCount}`,
        );
        await this.telegram.notifyRunFinished(runId, stats, 'detenida manualmente', notApplied);
        return { runId, mode, ...stats };
      }

      this.storage.finishRun(runId, 'completed', stats);
      this.logger.success(
        'Run',
        `🏁 Búsqueda finalizada | tarjetas=${stats.cardsSeen} | nuevas=${stats.newJobs} | aptas IA=${stats.aiFitCount} | postuladas=${stats.appliedCount} | no postuladas=${notApplied.length}`,
      );
      await this.telegram.notifyRunFinished(runId, stats, 'finalizada', notApplied);

      return { runId, mode, ...stats };
    } catch (error) {
      if (this.telegram.isStopRequested()) {
        this.storage.finishRun(runId, 'cancelled', stats);
        this.logger.warn(
          'Run',
          `🛑 Búsqueda detenida inmediatamente por pedido en Telegram | tarjetas=${stats.cardsSeen} | nuevas=${stats.newJobs} | aptas IA=${stats.aiFitCount} | postuladas=${stats.appliedCount}`,
        );
        await this.telegram.notifyRunFinished(runId, stats, 'detenida manualmente', notApplied);
        return { runId, mode, ...stats };
      }

      const rawMessage = error instanceof Error ? error.message : String(error);
      const isManualBrowserClose =
        /Target page, context or browser has been closed|Browser has been closed/i.test(rawMessage);

      if (isManualBrowserClose) {
        this.storage.finishRun(runId, 'cancelled', stats);
        this.logger.info(
          'Run',
          `Navegador cerrado manualmente. Búsqueda detenida de forma limpia | tarjetas=${stats.cardsSeen} | nuevas=${stats.newJobs} | aptas IA=${stats.aiFitCount} | postuladas=${stats.appliedCount}`,
        );
        return { runId, mode, ...stats };
      }

      const appError = toAppError(error);
      this.storage.finishRun(runId, 'error', stats, {
        code: appError.code,
        message: appError.message,
      });
      this.storage.logEvent('error', appError.message, appError.code, runId);
      throw appError;
    } finally {
      this.telegram.setStopHandler(null);
      this.telegram.setRunActive(false);
    }
  }

  /**
   * Postulación directa por URL puntual (omite filtros de título, idioma, ubicación y aptitud IA).
   * Pensado para probar el rellenador de Solicitud Sencilla con Nemotron o postular a una oferta elegida a mano.
   */
  async applyByUrl(rawUrl: string, mode: ApplyMode = 'fill-and-pause'): Promise<void> {
    const candidate = this.config.loadCandidateBundle();
    this.telegram.setRunActive(true);
    try {
      const page = await this.browser.open({ forceVisible: mode !== 'auto-submit' });

      await this.scraper.ensureSession(page);
      await this.ensureAuthenticatedOrPause(page, 'Postulación directa por URL');

      this.logger.info('ApplyUrl', `🔗 Abriendo oferta puntual: ${rawUrl}`);
      const job = await this.scraper.openDirectJobUrl(page, rawUrl);
      if (!job) {
        throw new AppError(
          'CONFIG_INVALID',
          `No pude extraer un linkedin_job_id válido de la URL: ${rawUrl}`,
        );
      }

      this.logger.info('ApplyUrl', `📌 "${job.title}" @ ${job.company ?? 'Empresa'} (ID=${job.linkedinJobId})`);

      if (!job.isEasyApply) {
        throw new AppError(
          'EASY_APPLY_UNAVAILABLE',
          `La oferta ${job.linkedinJobId} no tiene botón visible de Solicitud Sencilla (puede ser externa o ya estar postulada).`,
        );
      }

      // Registrar en SQLite para mantener integridad referencial con applications y application_answers
      this.storage.upsertJob({
        linkedinJobId: job.linkedinJobId,
        url: job.url,
        title: job.title,
        company: job.company,
        location: job.location,
        isEasyApply: true,
        description: job.description || null,
        searchId: 'manual-url',
        status: 'ai_fit',
      });
      this.storage.updateJobStatus(job.linkedinJobId, 'ai_fit', 'human');

      const result = await this.easyApply.applyToJob(
        page,
        {
          linkedinJobId: job.linkedinJobId,
          title: job.title,
          company: job.company,
          location: job.location,
          description: job.description,
          isEasyApply: true,
        },
        candidate,
        mode,
        null,
      );

      if (result.status === 'submitted') {
        await this.telegram.notifyApplicationSubmitted({
          title: job.title,
          company: job.company,
          score: 100,
          url: job.url,
          stepsCompleted: result.stepsCompleted,
        });
      } else if (result.status !== 'cancelled') {
        await this.telegram.notifyInterventionNeeded(
          `ApplyUrl — ${job.title}`,
          result.errorMessage ?? `La postulación finalizó en estado "${result.status}".`,
        );
      }

      this.logger.info(
        'ApplyUrl',
        `🏁 Resultado para ${job.linkedinJobId}: status=${result.status} | pasos=${result.stepsCompleted}`,
      );
    } finally {
      this.telegram.setStopHandler(null);
      this.telegram.setRunActive(false);
    }
  }

  /**
   * Determina si una oferta ya guardada en SQLite debe omitirse para no duplicar clics ni tokens.
   */
  private shouldSkipExistingJob(
    existing: { status: string; reviewed_by: string; ai_policy_hash: string | null },
    policyHash: string,
  ): boolean {
    if (existing.status === 'applied' || existing.reviewed_by === 'human') {
      return true;
    }
    if (existing.status === 'rejected_language') {
      return true;
    }
    return (
      existing.ai_policy_hash === policyHash &&
      (existing.status === 'rejected_ai' || existing.status === 'external_fit')
    );
  }

  /**
   * Verifica que la sesión siga activa y sin CAPTCHA en cualquier punto de la corrida.
   * En modo visible (HEADLESS=false) pausa en consola para intervención manual y continúa.
   */
  private async ensureAuthenticatedOrPause(page: Page, contextLabel: string): Promise<void> {
    let authState = await this.scraper.checkAuthState(page);
    if (authState === 'authenticated') {
      return;
    }

    if (this.config.env.HEADLESS) {
      throw new AppError(
        authState === 'challenge' ? 'LINKEDIN_CHALLENGE' : 'LINKEDIN_AUTH_REQUIRED',
        `[${contextLabel}] Sesión de LinkedIn requerida o desafío/CAPTCHA detectado en modo headless.`,
      );
    }

    if (authState === 'auth_required') {
      // Abrir pantalla de login directamente para facilitar el acceso en Chrome local o noVNC
      await page.goto('https://www.linkedin.com/login', { waitUntil: 'domcontentloaded' }).catch(() => {});
    }

    const warningMessage =
      authState === 'challenge'
        ? `[${contextLabel}] LinkedIn pidió resolver un desafío/CAPTCHA en Chrome.`
        : `[${contextLabel}] Sesión de LinkedIn requerida. Iniciá sesión en Chrome (o vía noVNC).`;

    this.logger.warn('Guard', warningMessage);
    await this.telegram.notifyInterventionNeeded(
      contextLabel,
      `${warningMessage}\n\nCuando termines en Chrome/noVNC, respondé "listo" o "continuar" acá para reanudar.`,
    );

    await this.waitForAuthResume(
      '\n🛡️  Resolvé el login/CAPTCHA en Chrome (o noVNC) y presioná [ENTER] — o respondé "listo" en Telegram — para reanudar... ',
    );

    authState = await this.scraper.checkAuthState(page);
    if (authState !== 'authenticated') {
      throw new AppError(
        authState === 'challenge' ? 'LINKEDIN_CHALLENGE' : 'LINKEDIN_AUTH_REQUIRED',
        'No se pudo confirmar la sesión activa de LinkedIn tras la pausa.',
      );
    }
    this.logger.success('Guard', 'Sesión revalidada. Reanudando búsqueda...');
  }

  /**
   * Espera confirmación humana por consola ([ENTER]) o por Telegram ("listo" / "continuar"),
   * permitiendo completar login inicial o CAPTCHA desde un contenedor Docker sin terminal interactiva.
   */
  private async waitForAuthResume(consolePrompt: string): Promise<string> {
    if (!this.telegram.isEnabled) {
      return this.promptUser(consolePrompt);
    }
    if (!process.stdin.isTTY) {
      this.logger.info('Guard', 'Esperando confirmación "listo" en Telegram...');
      return (await this.telegram.waitForHumanIntervention()) ?? '';
    }

    const abortController = new AbortController();
    const consolePromise = this.promptUser(consolePrompt, abortController.signal);
    const telegramPromise = this.telegram.waitForHumanIntervention().then((reply) => {
      abortController.abort();
      return reply ?? '';
    });
    return Promise.race([consolePromise, telegramPromise]);
  }

  private async promptUser(message: string, signal?: AbortSignal): Promise<string> {
    const readlineInterface = createInterface({ input, output });
    try {
      const answer = signal
        ? await readlineInterface.question(message, { signal })
        : await readlineInterface.question(message);
      return answer.trim();
    } catch {
      return '';
    } finally {
      readlineInterface.close();
    }
  }
}
