import { Inject, Injectable } from '@nestjs/common';
import { existsSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import type { Page } from 'playwright';
import {
  EasyApplyField,
  FormAnswer,
  FormReasonerService,
  FormStepPlan,
} from '../ai/form-reasoner.service.js';
import type { JobContext } from '../ai/job-evaluator.service.js';
import { BrowserService } from '../browser/browser.service.js';
import type { ApplyMode } from '../common/config.schema.js';
import { CandidateBundle, ConfigService } from '../common/config.service.js';
import { AppError, toAppError } from '../common/errors.js';
import { ConsoleLoggerService } from '../common/logger.js';
import { StorageRepository } from '../storage/storage.repository.js';
import { TelegramBotService } from '../telegram/telegram-bot.service.js';
import {
  EasyApplyInspectorService,
  ModalFooterAction,
} from './easy-apply-inspector.service.js';
import { LINKEDIN_SELECTORS } from './linkedin.selectors.js';

export interface EasyApplyResult {
  status: 'submitted' | 'paused_human' | 'cancelled' | 'failed';
  stepsCompleted: number;
  errorCode?: string;
  errorMessage?: string;
}

/**
 * Motor de ejecución paso a paso para formularios de Solicitud Sencilla (Easy Apply).
 * Coordina inspección del DOM, razonamiento IA, llenado con pausas humanas,
 * reintento ante errores de validación y confirmación manual en fill-and-pause.
 */
@Injectable()
export class EasyApplyFillerService {
  constructor(
    @Inject(ConfigService) private readonly config: ConfigService,
    @Inject(BrowserService) private readonly browser: BrowserService,
    @Inject(EasyApplyInspectorService) private readonly inspector: EasyApplyInspectorService,
    @Inject(FormReasonerService) private readonly reasoner: FormReasonerService,
    @Inject(StorageRepository) private readonly storage: StorageRepository,
    @Inject(ConsoleLoggerService) private readonly logger: ConsoleLoggerService,
    @Inject(TelegramBotService) private readonly telegram: TelegramBotService,
  ) { }

  /**
   * Ejecuta el flujo completo de Solicitud Sencilla (Easy Apply) sobre la oferta abierta:
   * abre el modal, inspecciona cada paso, razona con IA, rellena con pausas humanas
   * y envía o pausa para confirmación según APPLY_MODE y needsHuman.
   */
  async applyToJob(
    page: Page,
    job: JobContext,
    candidate: CandidateBundle,
    mode: ApplyMode,
    runId: number | null,
  ): Promise<EasyApplyResult> {
    const applyBtn = page.locator(LINKEDIN_SELECTORS.easyApplyButton).first();
    const visible = await applyBtn.isVisible().catch(() => false);
    if (!visible) {
      return {
        status: 'failed',
        stepsCompleted: 0,
        errorCode: 'EASY_APPLY_UNAVAILABLE',
        errorMessage: 'El botón de Solicitud Sencilla no está visible para esta oferta.',
      };
    }

    const appId = this.storage.createApplication(job.linkedinJobId, runId, mode);
    let stepsCompleted = 0;

    try {
      await applyBtn.scrollIntoViewIfNeeded().catch(() => { });
      await this.browser.humanDelay(500, 1200);
      await applyBtn.click();
      // Esperar explícitamente a que algún modal visible de Solicitud Sencilla aparezca
      await page
        .locator(LINKEDIN_SELECTORS.easyApplyModal)
        .locator('visible=true')
        .first()
        .waitFor({ state: 'visible', timeout: 8000 })
        .catch(() => { });
      await this.browser.humanDelay(600, 1200);

      const maxSteps = 15;
      let retryCountOnSameStep = 0;
      let forceRevisitOnRetry = false;
      const skippedOptionalLabels = new Set<string>();

      for (let step = 1; step <= maxSteps; step++) {
        const inspected = await this.inspector.inspectStep(page, step);
        if (!inspected.modalVisible) {
          throw new AppError(
            'EASY_APPLY_UNAVAILABLE',
            'El modal de Solicitud Sencilla no se abrió o se cerró inesperadamente.',
          );
        }

        // Campos que necesitan acción (vacíos, con error, checkboxes, o campos editables en reintento)
        const fieldsToResolve = inspected.fields
          .filter((field) => {
            if (!field.required && !field.validationError && skippedOptionalLabels.has(field.label)) {
              return false;
            }
            if (
              forceRevisitOnRetry &&
              ['typeahead', 'text', 'number', 'tel'].includes(field.type)
            ) {
              return true;
            }
            return Boolean(field.validationError) || !field.currentValue || field.type === 'checkbox';
          })
          .map((field) =>
            forceRevisitOnRetry && !field.validationError
              ? {
                  ...field,
                  validationError:
                    'El formulario no permitió avanzar con el valor actual; verificá si exige solo dígitos enteros sin puntos ni moneda o confirmar una opción del desplegable.',
                }
              : field,
          );
        forceRevisitOnRetry = false;

        if (fieldsToResolve.length > 0) {
          const fieldLabelsPreview = fieldsToResolve
            .map((field) => `"${field.label}" (${field.type}${field.required ? ', obligatorio' : ''})`)
            .join(' | ');
          this.logger.info(
            'EasyApply',
            `Paso ${step}: razonando ${fieldsToResolve.length} campo(s) con IA: ${fieldLabelsPreview}`,
          );

          const plan = await this.reasoner.planStep(fieldsToResolve, job, candidate);
          const fieldByKey = new Map(fieldsToResolve.map((field) => [field.fieldKey, field]));

          for (const answer of plan.answers) {
            const field = fieldByKey.get(answer.fieldKey);
            if (!field) continue;

            this.logger.info('EasyApply', `  ❓ Pregunta: ${field.label}`);
            this.logger.success(
              'EasyApply',
              `  ✍️  Respuesta enviada: "${answer.value}" [${answer.confidence}/${answer.source}]`,
            );
            this.logger.info('EasyApply', `  🧠 Motivo: ${answer.reasoning}`);

            this.storage.recordApplicationAnswer({
              applicationId: appId,
              stepIndex: step,
              fieldKey: answer.fieldKey,
              fieldLabel: field.label,
              fieldType: field.type,
              answerValue: answer.value,
              confidence: answer.confidence,
              reasoning: answer.reasoning,
              source: answer.source,
            });

            if (answer.confidence !== 'low') {
              if (!field.required && answer.value.trim() === '') {
                skippedOptionalLabels.add(field.label);
              } else {
                await this.fillField(page, field, answer);
              }
            }
          }

          if (plan.needsHuman) {
            const earlyResult = await this.handleHumanIntervention(
              page,
              appId,
              step,
              stepsCompleted,
              job,
              candidate,
              plan,
              fieldByKey,
            );
            if (earlyResult) {
              return earlyResult;
            }
          }
        }

        // Acción del pie del modal según el estado discreto del paso actual
        switch (inspected.footerAction) {
          case 'submit': {
            if (mode === 'fill-and-pause') {
              const confirm = await this.promptUser(
                `\n📝 [fill-and-pause] Postulación lista para "${job.title}" (${job.company ?? 'Empresa'}).\n` +
                  `   Revisá el modal en Chrome.\n` +
                  `   Presioná [ENTER] para ENVIAR la solicitud, o escribí 's' para cancelar y descartar: `,
              );
              if (this.isCancelDecision(confirm)) {
                await this.discardModalSafely(page);
                this.storage.updateApplication(appId, 'cancelled', stepsCompleted);
                this.storage.updateJobStatus(job.linkedinJobId, 'skipped', 'human');
                return { status: 'cancelled', stepsCompleted };
              }
            }

            await this.clickFooterAction(page, 'submit');
            await this.browser.humanDelay(2000, 3500);
            await this.closePostSubmitModal(page);

            stepsCompleted = step;
            this.storage.updateApplication(appId, 'submitted', stepsCompleted);
            this.storage.updateJobStatus(job.linkedinJobId, 'applied');
            this.logger.success(
              'EasyApply',
              `Postulación ENVIADA: "${job.title}" (${job.company ?? 'Empresa'})`,
            );
            return { status: 'submitted', stepsCompleted };
          }

          case 'next':
          case 'review': {
            const beforeFingerprint = `${inspected.progressText}::${inspected.fields.map((f) => f.label).join('|')}`;
            await this.clickFooterAction(page, inspected.footerAction);
            await this.browser.humanDelay(1400, 2400);

            // Verificar si LinkedIn mostró errores de validación o si el modal no avanzó de pantalla
            const afterClick = await this.inspector.inspectStep(page, step);
            const afterFingerprint = `${afterClick.progressText}::${afterClick.fields.map((f) => f.label).join('|')}`;
            const stayedOnSameScreen =
              afterClick.modalVisible &&
              afterClick.footerAction !== 'submit' &&
              inspected.fields.length > 0 &&
              afterFingerprint === beforeFingerprint;

            if (afterClick.stepErrors.length > 0 || stayedOnSameScreen) {
              retryCountOnSameStep += 1;
              const errorDetail =
                afterClick.stepErrors.length > 0
                  ? afterClick.stepErrors.join(' | ')
                  : 'El modal no avanzó al hacer clic en Siguiente (posible campo autocomplete/obligatorio sin confirmar).';
              this.logger.warn('EasyApply', `Validación / bloqueo en paso ${step}: ${errorDetail}`);

              if (retryCountOnSameStep <= 1) {
                forceRevisitOnRetry = true;
                step -= 1; // Reintentar este mismo paso una vez pidiendo corrección de formato a la IA
                continue;
              }
              if (!this.config.env.HEADLESS || this.telegram.isEnabled) {
                const actionHint = this.config.env.HEADLESS
                  ? 'En modo headless no hay ventana de Chrome abierta. Respondé "saltar" o "cancelar" para omitir esta oferta y seguir buscando.'
                  : 'Corregilo en Chrome y respondé "continuar", o respondé "saltar" / "cancelar" para omitir esta oferta.';
                await this.telegram.notifyInterventionNeeded(
                  `EasyApply — ${job.title}`,
                  `Paso ${step} bloqueado: ${errorDetail}\n\n${actionHint}`,
                );
                const decision = await this.waitForHumanDecision(
                  `⚠️  [EasyApply] ${errorDetail}\n` +
                    `   Corregilo manualmente en Chrome y presioná [ENTER] (o respondé por Telegram), o 's' para cancelar: `,
                );
                if (this.isCancelDecision(decision)) {
                  await this.discardModalSafely(page);
                  this.storage.updateApplication(appId, 'cancelled', stepsCompleted);
                  return { status: 'cancelled', stepsCompleted };
                }
                retryCountOnSameStep = 0;
                continue;
              }
              throw new AppError(
                'EASY_APPLY_VALIDATION_ERROR',
                `Validación fallida en paso ${step}: ${errorDetail}`,
              );
            }

            retryCountOnSameStep = 0;
            stepsCompleted = step;
            break;
          }

          default: {
            throw new AppError(
              'LINKEDIN_SELECTOR_EMPTY',
              `No se encontró botón Siguiente/Revisar/Enviar en el paso ${step} del modal.`,
            );
          }
        }
      }

      throw new AppError(
        'EASY_APPLY_VALIDATION_ERROR',
        `Se excedió el límite de ${maxSteps} pasos en el modal de Solicitud Sencilla.`,
      );
    } catch (error) {
      const appErr = toAppError(error, 'EASY_APPLY_VALIDATION_ERROR');
      this.logger.error('EasyApply', appErr.message, appErr.code);
      await this.discardModalSafely(page);
      this.storage.updateApplication(appId, 'failed', stepsCompleted, {
        code: appErr.code,
        message: appErr.message,
      });
      this.storage.updateJobStatus(job.linkedinJobId, 'apply_failed');
      return {
        status: 'failed',
        stepsCompleted,
        errorCode: appErr.code,
        errorMessage: appErr.message,
      };
    }
  }

  /**
   * Gestiona la pausa por intervención humana cuando la IA marca needsHuman=true.
   * Devuelve un resultado terminal si se pausa en headless o se cancela, o null para continuar.
   */
  private async handleHumanIntervention(
    page: Page,
    appId: number,
    stepIndex: number,
    stepsCompleted: number,
    job: JobContext,
    candidate: CandidateBundle,
    plan: FormStepPlan,
    fieldByKey: Map<string, EasyApplyField>,
  ): Promise<EasyApplyResult | null> {
    const reason = plan.humanReason ?? 'La IA marcó que requiere revisión manual.';
    const lowConfidenceFields = plan.answers
      .filter((answer) => answer.confidence === 'low')
      .map((answer) => fieldByKey.get(answer.fieldKey))
      .filter((field): field is EasyApplyField => Boolean(field));
    const answeredKeys = new Set(plan.answers.map((answer) => answer.fieldKey));
    const missingRequiredFields = Array.from(fieldByKey.values()).filter(
      (field) => field.required && !answeredKeys.has(field.fieldKey),
    );
    const pendingFields = Array.from(
      new Map(
        [...lowConfidenceFields, ...missingRequiredFields].map((field) => [field.fieldKey, field]),
      ).values(),
    );

    const fieldSummaryLines = pendingFields.map((field) => {
      const opts = field.options?.length ? ` (Opciones: ${field.options.join(' / ')})` : '';
      return `• ${field.label}${opts}`;
    });
    const telegramDetail = [
      reason,
      ...(fieldSummaryLines.length > 0 ? ['', 'Campos con duda:', ...fieldSummaryLines] : []),
      '',
      'Respondé directamente con el dato (ej. "24", "2 años", "Sí") para que lo complete y lo guarde en mi memoria, "continuar" si ya lo cargaste en Chrome, o "saltar" / "cancelar" para omitir.',
    ].join('\n');

    this.logger.warn('EasyApply', `Intervención humana requerida: ${reason}`);
    await this.telegram.notifyInterventionNeeded(`EasyApply — ${job.title}`, telegramDetail);

    if (this.config.env.HEADLESS && !this.telegram.isEnabled) {
      await this.discardModalSafely(page);
      this.storage.updateApplication(appId, 'paused_human', stepsCompleted, {
        code: 'EASY_APPLY_NEEDS_HUMAN',
        message: reason,
      });
      this.storage.updateJobStatus(job.linkedinJobId, 'paused_human');
      return {
        status: 'paused_human',
        stepsCompleted,
        errorCode: 'EASY_APPLY_NEEDS_HUMAN',
        errorMessage: reason,
      };
    }

    const decision = await this.waitForHumanDecision(
      `⚠️  [EasyApply] ${reason}\n` +
        `   Respondé con el dato (ej. "24", "2 años", "Sí"), [ENTER] si ya lo completaste en Chrome, o 'saltar' para cancelar: `,
    );

    if (decision === '__STOP_RUN__') {
      await this.discardModalSafely(page);
      this.storage.updateApplication(appId, 'cancelled', stepsCompleted);
      return { status: 'cancelled', stepsCompleted };
    }

    if (decision === '__TIMEOUT__') {
      await this.discardModalSafely(page);
      this.storage.updateApplication(appId, 'cancelled', stepsCompleted);
      this.storage.updateJobStatus(job.linkedinJobId, 'new', 'auto');
      this.logger.warn(
        'EasyApply',
        `⏱️ Tiempo agotado esperando respuesta para "${job.title}". Queda pendiente para reintentar y continúo buscando.`,
      );
      await this.telegram.notifyInterventionNeeded(
        `EasyApply — ${job.title}`,
        '⏱️ Tiempo agotado esperando respuesta. Omito esta oferta por ahora (queda pendiente para volver a preguntar) y sigo buscando.',
      );
      return { status: 'cancelled', stepsCompleted };
    }

    const normalizedDecision = decision
      .trim()
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '');

    if (['s', 'saltar', 'cancelar', 'omitir', 'descartar'].includes(normalizedDecision)) {
      await this.discardModalSafely(page);
      this.storage.updateApplication(appId, 'cancelled', stepsCompleted);
      this.storage.updateJobStatus(job.linkedinJobId, 'skipped', 'human');
      return { status: 'cancelled', stepsCompleted };
    }

    if (
      normalizedDecision === '' ||
      ['continuar', 'listo', 'ok', 'seguir'].includes(normalizedDecision) ||
      pendingFields.length === 0
    ) {
      return null;
    }

    // Razonar la respuesta libre del usuario en Telegram/consola, completar el formulario y guardar en memoria
    const interpreted = await this.reasoner.interpretHumanReply(
      decision,
      pendingFields,
      job,
      candidate,
    );

    if (interpreted.action === 'cancel') {
      await this.discardModalSafely(page);
      this.storage.updateApplication(appId, 'cancelled', stepsCompleted);
      this.storage.updateJobStatus(job.linkedinJobId, 'skipped', 'human');
      return { status: 'cancelled', stepsCompleted };
    }

    if (interpreted.action === 'fill' && interpreted.answers.length > 0) {
      const appliedDetails: string[] = [];
      for (const answer of interpreted.answers) {
        const field = fieldByKey.get(answer.fieldKey);
        if (!field || !answer.value.trim()) continue;

        await this.fillField(page, field, answer);
        this.storage.recordApplicationAnswer({
          applicationId: appId,
          stepIndex,
          fieldKey: answer.fieldKey,
          fieldLabel: field.label,
          fieldType: field.type,
          answerValue: answer.value,
          confidence: 'high',
          reasoning: answer.reasoning,
          source: 'human',
        });
        this.reasoner.saveLearnedAnswer(field, answer.value);
        appliedDetails.push(`${field.label} => "${answer.value}"`);
        this.logger.success(
          'EasyApply',
          `🧠 Dato interpretado desde Telegram: "${field.label}" => "${answer.value}"`,
        );
      }

      for (const fact of interpreted.learnedFacts) {
        const saved = this.storage.upsertCandidateFact(fact.key, fact.value, 'telegram');
        appliedDetails.push(`Memoria guardada: ${saved.factKey} = ${saved.factValue}`);
      }

      if (appliedDetails.length > 0) {
        await this.telegram.notifyMemoryApplied(`EasyApply — ${job.title}`, appliedDetails);
      }
    }

    return null;
  }

  /**
   * Determina si la respuesta recibida por consola o Telegram indica cancelar/saltar la oferta.
   */
  private isCancelDecision(rawDecision: string): boolean {
    const normalized = rawDecision
      .trim()
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '');
    return ['s', 'saltar', 'cancelar', 'no', 'omitir'].includes(normalized);
  }

  /**
   * Completa un campo individual dentro del modal de Solicitud Sencilla según su tipo
   * (texto, autocomplete/typeahead, select, radio indexado, checkbox o carga de archivo).
   */
  private async fillField(
    page: Page,
    field: EasyApplyField,
    answer: FormAnswer,
  ): Promise<void> {
    const locator = page.locator(`[data-linkedini-field="${field.fieldKey}"]`).first();
    if ((await locator.count()) === 0) {
      return;
    }

    // Desplaza el scroll vertical del modal hasta el campo antes de completarlo
    await locator.scrollIntoViewIfNeeded().catch(() => {});
    await this.browser.humanDelay(300, 750);

    switch (field.type) {
      case 'text':
      case 'number':
      case 'tel':
      case 'email':
      case 'textarea': {
        await locator.click().catch(() => { });
        await locator.fill(answer.value);
        break;
      }

      case 'typeahead': {
        await this.fillTypeaheadField(page, locator, answer.value);
        break;
      }

      case 'select': {
        try {
          await locator.selectOption({ label: answer.value });
        } catch {
          // Fallback insensible a mayúsculas
          const matchingOption = field.options?.find(
            (optionText) => optionText.toLowerCase() === answer.value.toLowerCase(),
          );
          if (matchingOption) {
            await locator.selectOption({ label: matchingOption });
          }
        }
        break;
      }

      case 'radio': {
        const optionIndex = field.options?.findIndex(
          (opt) => opt.toLowerCase() === answer.value.toLowerCase(),
        );
        if (optionIndex !== undefined && optionIndex >= 0) {
          const clickTarget = locator
            .locator(`[data-linkedini-radio-click="${optionIndex}"]`)
            .first();
          const radioInput = locator
            .locator(`input[type="radio"][data-linkedini-radio-idx="${optionIndex}"]`)
            .first();

          if (await clickTarget.isVisible().catch(() => false)) {
            await clickTarget.click().catch(() => {});
          }
          // Verificar que quedó marcado; si no, forzar check directo sobre el input radio
          if ((await radioInput.count().catch(() => 0)) > 0) {
            const isChecked = await radioInput.isChecked().catch(() => false);
            if (!isChecked) {
              await radioInput.check({ force: true }).catch(async () => {
                await radioInput.click({ force: true }).catch(() => {});
              });
            }
          }
          break;
        }

        // Fallback por texto si la opción no estaba indexada
        const escapedValue = answer.value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const exactLabel = locator
          .locator('label')
          .filter({ hasText: new RegExp(`^\\s*${escapedValue}\\s*$`, 'i') })
          .first();
        if (await exactLabel.isVisible().catch(() => false)) {
          await exactLabel.click();
        }
        break;
      }

      case 'checkbox': {
        const shouldCheck = answer.value.toLowerCase() === 'true';
        const isChecked = await locator.isChecked().catch(() => false);
        if (shouldCheck === isChecked) {
          break;
        }
        try {
          if (shouldCheck) {
            await locator.check({ force: true, timeout: 3000 });
          } else {
            await locator.uncheck({ force: true, timeout: 3000 });
          }
        } catch {
          // Fallback para checkboxes estilizados fuera del viewport (ej. "Sigue a <empresa>" en la pantalla de revisión)
          const toggled = await locator
            .evaluate((el: HTMLInputElement, target: boolean) => {
              el.scrollIntoView({ block: 'center', behavior: 'instant' });
              if (el.checked !== target) {
                el.click();
              }
              return el.checked === target;
            }, shouldCheck)
            .catch(() => false);

          if (!toggled && field.required) {
            throw new AppError(
              'EASY_APPLY_VALIDATION_ERROR',
              `No se pudo marcar/desmarcar el checkbox obligatorio "${field.label}".`,
            );
          }
        }
        break;
      }

      case 'file': {
        if (existsSync(answer.value)) {
          await locator.setInputFiles(answer.value);
        }
        break;
      }
    }
  }

  /**
   * Hace clic en el botón principal del pie del modal (Siguiente, Revisar o Enviar solicitud).
   */
  private async clickFooterAction(page: Page, action: ModalFooterAction): Promise<void> {
    const modal = page.locator(LINKEDIN_SELECTORS.easyApplyModal).locator('visible=true').first();
    const selector =
      action === 'submit'
        ? LINKEDIN_SELECTORS.submitButton
        : action === 'review'
          ? LINKEDIN_SELECTORS.reviewButton
          : LINKEDIN_SELECTORS.nextStepButton;

    const btn = modal.locator(selector).first();
    await btn.scrollIntoViewIfNeeded().catch(() => { });
    await this.browser.humanDelay(400, 900);
    await btn.click();
  }

  /**
   * Cierra el modal de confirmación que muestra LinkedIn luego de enviar una postulación.
   */
  private async closePostSubmitModal(page: Page): Promise<void> {
    const dismiss = page.locator(LINKEDIN_SELECTORS.dismissModalButton).first();
    if (await dismiss.isVisible().catch(() => false)) {
      await dismiss.click().catch(() => { });
      await this.browser.humanDelay(400, 800);
    }
  }

  /**
   * Descarta el modal de Solicitud Sencilla de forma segura (incluyendo el popup de confirmación)
   * cuando se cancela o falla un paso.
   */
  private async discardModalSafely(page: Page): Promise<void> {
    try {
      const dismiss = page.locator(LINKEDIN_SELECTORS.dismissModalButton).first();
      if (await dismiss.isVisible().catch(() => false)) {
        await dismiss.click();
        await this.browser.humanDelay(400, 800);
        const confirmDiscard = page.locator(LINKEDIN_SELECTORS.confirmDiscardButton).first();
        if (await confirmDiscard.isVisible().catch(() => false)) {
          await confirmDiscard.click();
          await this.browser.humanDelay(400, 800);
        }
      }
    } catch {
      // Mejor esfuerzo al cerrar modal
    }
  }

  /**
   * Completa un campo autocompletable (typeahead) de LinkedIn y confirma una sugerencia
   * real de la lista desplegable usando selectores seguros para IDs con URN (dos puntos).
   */
  private async fillTypeaheadField(
    page: Page,
    locator: ReturnType<Page['locator']>,
    rawValue: string,
  ): Promise<void> {
    await locator.click().catch(() => {});
    await locator.fill('');
    await locator.pressSequentially(rawValue, { delay: 45 });
    await this.browser.humanDelay(1000, 1500);

    // 1. Buscar la primera sugerencia usando el contenedor referenciado por aria-controls / aria-owns
    //    Nota: LinkedIn usa IDs con ":" (URNs), por eso se usa selector de atributo [id="..."] y NO #id.
    const controlsId =
      (await locator.getAttribute('aria-controls').catch(() => null)) ??
      (await locator.getAttribute('aria-owns').catch(() => null));

    const escapedControlsId = controlsId ? controlsId.replace(/"/g, '\\"') : null;
    const candidateSelectors = [
      ...(escapedControlsId
        ? [
            `[id="${escapedControlsId}"] [role="option"]`,
            `[id="${escapedControlsId}"] .basic-typeahead__selectable`,
            `[id="${escapedControlsId}"] li`,
            `[id="${escapedControlsId}"] > div`,
          ]
        : []),
      '.basic-typeahead__triggered-content .basic-typeahead__selectable',
      '[role="listbox"] [role="option"]',
      '[data-test-single-typeahead-entity-form-search-result]',
    ];

    let confirmed = false;
    for (const selector of candidateSelectors) {
      const option = page.locator(selector).locator('visible=true').first();
      const visibleCount = await option.count().catch(() => 0);
      if (visibleCount === 0) continue;

      const optionText = ((await option.innerText().catch(() => '')) || '').trim();
      try {
        // Algunos dropdowns de LinkedIn reaccionan al mousedown/click con force si hay overlay
        await option.click({ timeout: 3000 });
        await this.browser.humanDelay(350, 600);
        const stillOpen = await option.isVisible().catch(() => false);
        if (!stillOpen) {
          this.logger.info('EasyApply', `  ↳ Autocomplete confirmado: "${optionText}"`);
          confirmed = true;
          break;
        }
      } catch {
        // Probar siguiente selector si este falló al hacer clic
      }
    }

    // 2. Fallback por teclado directo sobre el input (ArrowDown + Enter)
    if (!confirmed) {
      await locator.focus().catch(() => {});
      await this.browser.humanDelay(150, 300);
      await locator.press('ArrowDown').catch(() => {});
      await this.browser.humanDelay(200, 350);
      await locator.press('Enter').catch(() => {});
      await this.browser.humanDelay(350, 600);
      const finalValue = await locator.inputValue().catch(() => '');
      this.logger.info('EasyApply', `  ↳ Autocomplete vía teclado: "${finalValue}"`);
    }
  }

  /**
   * Espera la decisión humana en consola y/o Telegram limpiando correctamente readline al resolver.
   */
  private async waitForHumanDecision(consolePrompt: string): Promise<string> {
    if ((this.config.env.HEADLESS || !process.stdin.isTTY) && this.telegram.isEnabled) {
      this.logger.info('EasyApply', 'Esperando respuesta en Telegram...');
      return (await this.telegram.waitForHumanIntervention()) ?? '__TIMEOUT__';
    }
    if (!this.telegram.isEnabled) {
      return this.promptUser(`\n${consolePrompt}`);
    }

    const abortController = new AbortController();
    const consolePromise = this.promptUser(`\n${consolePrompt}`, abortController.signal);
    const telegramPromise = this.telegram.waitForHumanIntervention().then((reply) => {
      abortController.abort();
      return reply ?? '__TIMEOUT__';
    });
    return Promise.race([consolePromise, telegramPromise]);
  }

  /**
   * Lee una respuesta por teclado en la consola local, con soporte de cancelación vía AbortSignal.
   */
  private async promptUser(question: string, signal?: AbortSignal): Promise<string> {
    const readlineInterface = createInterface({ input, output });
    try {
      const answer = signal
        ? await readlineInterface.question(question, { signal })
        : await readlineInterface.question(question);
      return answer.trim();
    } catch {
      return '';
    } finally {
      readlineInterface.close();
    }
  }
}
