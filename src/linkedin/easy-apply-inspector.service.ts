import { Injectable } from '@nestjs/common';
import type { Page } from 'playwright';
import type { EasyApplyField } from '../ai/form-reasoner.service.js';
import { LINKEDIN_SELECTORS } from './linkedin.selectors.js';

export type ModalFooterAction = 'submit' | 'review' | 'next' | 'unknown';

export interface InspectedModalStep {
  modalVisible: boolean;
  progressText: string;
  fields: EasyApplyField[];
  footerAction: ModalFooterAction;
  stepErrors: string[];
}

/**
 * Inspecciona el DOM del modal activo de Solicitud Sencilla (Easy Apply)
 * y extrae un esquema estructurado de todos los campos visibles, sus opciones
 * y los posibles errores de validación inline.
 */
@Injectable()
export class EasyApplyInspectorService {
  /**
   * Espera a que el modal visible de Solicitud Sencilla renderice sus controles y devuelve
   * todos los campos detectados, sus opciones, errores inline y la acción disponible en el pie.
   */
  async inspectStep(page: Page, stepIndex: number): Promise<InspectedModalStep> {
    // Usar visible=true evita quedar atrapado si LinkedIn tiene otro dialog oculto antes en el DOM
    const modal = page.locator(LINKEDIN_SELECTORS.easyApplyModal).locator('visible=true').first();
    const modalVisible = await modal.isVisible().catch(() => false);
    if (!modalVisible) {
      return {
        modalVisible: false,
        progressText: '',
        fields: [],
        footerAction: 'unknown',
        stepErrors: [],
      };
    }

    // Esperar a que el cuerpo/pie del modal termine de renderizarse (evita leer el skeleton vacío)
    const anyFooterButton = modal
      .locator(
        `${LINKEDIN_SELECTORS.submitButton}, ${LINKEDIN_SELECTORS.reviewButton}, ${LINKEDIN_SELECTORS.nextStepButton}`,
      )
      .first();
    await anyFooterButton.waitFor({ state: 'visible', timeout: 6000 }).catch(() => {});

    const { fields, stepErrors, progressText } = await modal.evaluate(
      (dialog, { errorSel, stepIdx }) => {
        if (!dialog) {
          return { fields: [] as EasyApplyField[], stepErrors: [] as string[], progressText: '' };
        }
        const progressEl = dialog.querySelector<HTMLElement>(
          '[aria-label*="página"], [aria-label*="page"], [role="progressbar"], progress, .artdeco-completeness-meter-linear__progress-element',
        );
        const progressValue =
          progressEl?.getAttribute('aria-valuetext') ||
          progressEl?.getAttribute('aria-valuenow') ||
          progressEl?.getAttribute('value') ||
          progressEl?.innerText ||
          '';
        const sectionHeading = Array.from(dialog.querySelectorAll<HTMLElement>('h3, h4'))
          .map((heading) => heading.innerText.replace(/\s+/g, ' ').trim())
          .filter((text) => text.length > 0 && !/^(aplicar a|apply to)/i.test(text))
          .join(' / ');
        const progressText = `${progressValue.trim()}|${sectionHeading}`.trim();

        // Limpiar marcas previas de pasos anteriores
        dialog.querySelectorAll('[data-linkedini-field]').forEach((taggedElement) => {
          taggedElement.removeAttribute('data-linkedini-field');
        });

        const extracted: EasyApplyField[] = [];
        let fieldCounter = 0;

        const isVisibleElement = (element: Element): boolean => {
          const htmlElement = element as HTMLElement;
          const computedStyle = window.getComputedStyle(htmlElement);
          return (
            computedStyle.display !== 'none' &&
            computedStyle.visibility !== 'hidden' &&
            htmlElement.offsetParent !== null
          );
        };

        const findErrorNear = (element: Element): string | undefined => {
          // 1. Revisar aria-describedby cuando el control fue marcado como aria-invalid="true"
          if (element.getAttribute('aria-invalid') === 'true') {
            const describedBy = element.getAttribute('aria-describedby');
            if (describedBy) {
              const descText = describedBy
                .split(/\s+/)
                .map((refId) =>
                  dialog
                    .querySelector<HTMLElement>(`[id="${refId.replace(/"/g, '\\"')}"]`)
                    ?.innerText?.trim(),
                )
                .filter(Boolean)
                .join(' ')
                .trim();
              if (descText) {
                return descText;
              }
            }
          }

          // 2. Buscar mensaje de error inline dentro del contenedor del campo
          const formGroup =
            element.closest('.jobs-easy-apply-form-element, .fb-dash-form-element, fieldset') ??
            element.parentElement?.parentElement ??
            element.parentElement;
          const errorElement = formGroup?.querySelector<HTMLElement>(errorSel);
          const errorText = errorElement?.innerText?.trim();
          if (errorText) {
            return errorText;
          }
          return element.getAttribute('aria-invalid') === 'true'
            ? 'Valor rechazado por validación del campo (verificá formato numérico sin puntos ni texto).'
            : undefined;
        };

        const findLabelFor = (controlElement: HTMLElement): string => {
          const elementId = controlElement.getAttribute('id');
          if (elementId) {
            const explicitLabel = dialog.querySelector<HTMLLabelElement>(
              `label[for="${CSS.escape(elementId)}"]`,
            );
            if (explicitLabel?.innerText?.trim()) {
              return explicitLabel.innerText.replace(/\s+/g, ' ').trim();
            }
          }
          const ariaLabel = controlElement.getAttribute('aria-label');
          if (ariaLabel?.trim()) {
            return ariaLabel.trim();
          }
          const formGroup = controlElement.closest(
            '.jobs-easy-apply-form-element, .fb-dash-form-element',
          );
          const groupLabel = formGroup?.querySelector<HTMLElement>(
            'label, .fb-dash-form-element__label, span[aria-hidden="true"]',
          );
          if (groupLabel?.innerText?.trim()) {
            return groupLabel.innerText.replace(/\s+/g, ' ').trim();
          }
          return controlElement.getAttribute('placeholder')?.trim() || 'Campo sin etiqueta';
        };

        // 1. Grupos de radio buttons (fieldset)
        const processedRadios = new Set<Element>();
        const fieldsets = Array.from(dialog.querySelectorAll('fieldset'));
        for (const fieldset of fieldsets) {
          const radios = Array.from(
            fieldset.querySelectorAll<HTMLInputElement>('input[type="radio"]'),
          );
          if (radios.length === 0) continue;
          if (!isVisibleElement(fieldset)) continue;

          radios.forEach((radioInput) => processedRadios.add(radioInput));

          // Recolectar primero las opciones de radio y marcar cada opción para poder cliquearla con precisión
          const options: string[] = [];
          const optionRowElements = new Set<Element>();
          let currentValue = '';

          for (const radioInput of radios) {
            const explicitLabel = radioInput.id
              ? (fieldset.querySelector<HTMLLabelElement>(
                  `label[for="${radioInput.id.replace(/"/g, '\\"')}"]`,
                ) ??
                dialog.querySelector<HTMLLabelElement>(
                  `label[for="${radioInput.id.replace(/"/g, '\\"')}"]`,
                ))
              : null;
            const wrappingLabel = radioInput.closest('label');
            const labelElement = explicitLabel ?? wrappingLabel;

            // Subir hasta el contenedor más externo dentro del fieldset que contenga SOLO este radio (captura el texto visible aunque haya divs anidados)
            let singleOptionWrapper: HTMLElement | null = null;
            let cursor = radioInput.parentElement;
            while (
              cursor &&
              cursor !== fieldset &&
              cursor.querySelectorAll('input[type="radio"]').length === 1
            ) {
              singleOptionWrapper = cursor;
              cursor = cursor.parentElement;
            }

            const nextSiblingEl = radioInput.nextElementSibling as HTMLElement | null;
            // Priorizar siempre el texto visible de la opción (LinkedIn suele poner la pregunta repetida en el aria-label del input)
            const rawOptionText =
              labelElement?.innerText ||
              labelElement?.textContent ||
              nextSiblingEl?.innerText ||
              singleOptionWrapper?.innerText ||
              (radioInput.value && radioInput.value !== 'on' ? radioInput.value : '') ||
              radioInput.getAttribute('aria-label') ||
              '';
            const optionText = rawOptionText.replace(/\s+/g, ' ').trim();

            if (labelElement) optionRowElements.add(labelElement);
            if (nextSiblingEl) optionRowElements.add(nextSiblingEl);
            if (singleOptionWrapper) optionRowElements.add(singleOptionWrapper);

            if (optionText) {
              const optionIndex = options.length;
              options.push(optionText);
              radioInput.setAttribute('data-linkedini-radio-idx', String(optionIndex));
              const clickTarget = labelElement ?? singleOptionWrapper ?? nextSiblingEl;
              if (clickTarget) {
                clickTarget.setAttribute('data-linkedini-radio-click', String(optionIndex));
              }
              if (radioInput.checked) {
                currentValue = optionText;
              }
            }
          }
          const optionTextSet = new Set(options.map((opt) => opt.toLowerCase()));
          const isInsideOptionRow = (el: Element): boolean => {
            for (const row of optionRowElements) {
              if (row === el || row.contains(el)) return true;
            }
            return false;
          };

          // Extraer la pregunta real del grupo de radios probando estrategias ordenadas de mayor a menor confiabilidad
          const extractLegend = (): string => {
            const strategies: Array<() => string | undefined> = [
              () => {
                const legendEl = fieldset.querySelector<HTMLElement>(
                  'legend, span[data-test-form-builder-radio-button-form-component__title]',
                );
                return (legendEl?.innerText || legendEl?.textContent || '')
                  .replace(/\s+/g, ' ')
                  .trim();
              },
              () => {
                const labelledBy = fieldset.getAttribute('aria-labelledby');
                if (!labelledBy) return undefined;
                return labelledBy
                  .split(/\s+/)
                  .map((refId) => {
                    const refEl = dialog.querySelector<HTMLElement>(
                      `[id="${refId.replace(/"/g, '\\"')}"]`,
                    );
                    return (refEl?.innerText || refEl?.textContent || '').trim();
                  })
                  .filter(Boolean)
                  .join(' ')
                  .replace(/\s+/g, ' ')
                  .trim();
              },
              () => fieldset.getAttribute('aria-label')?.trim(),
              () => {
                const prevText = (fieldset.previousElementSibling as HTMLElement | null)
                  ?.innerText?.replace(/\s+/g, ' ')
                  .trim();
                return prevText && prevText.length > 2 && !optionTextSet.has(prevText.toLowerCase())
                  ? prevText
                  : undefined;
              },
              () => {
                const groupContainer =
                  fieldset.closest('.jobs-easy-apply-form-element, .fb-dash-form-element') ??
                  fieldset.parentElement;
                return Array.from(
                  groupContainer?.querySelectorAll<HTMLElement>(
                    'label, p, span, h3, h4, .fb-dash-form-element__label, div',
                  ) ?? [],
                )
                  .filter((el) => !fieldset.contains(el) && !el.contains(fieldset))
                  .map((el) => (el.innerText || '').replace(/\s+/g, ' ').trim())
                  .find((text) => text.length > 2 && !optionTextSet.has(text.toLowerCase()));
              },
              () =>
                Array.from(fieldset.querySelectorAll<HTMLElement>('p, span, div, h3, h4, label'))
                  .filter(
                    (candidate) =>
                      !isInsideOptionRow(candidate) && !candidate.querySelector('input[type="radio"]'),
                  )
                  .map((candidate) => (candidate.innerText || '').replace(/\s+/g, ' ').trim())
                  .find((text) => text.length > 2 && !optionTextSet.has(text.toLowerCase())),
            ];

            for (const strategy of strategies) {
              const candidate = strategy();
              if (candidate) return candidate;
            }
            return 'Opción requerida';
          };

          const legend = extractLegend();

          fieldCounter += 1;
          const fieldKey = `s${stepIdx}_f${fieldCounter}`;
          fieldset.setAttribute('data-linkedini-field', fieldKey);

          extracted.push({
            fieldKey,
            type: 'radio',
            label: legend,
            required:
              fieldset.getAttribute('aria-required') === 'true' ||
              radios.some((radioInput) => radioInput.required) ||
              legend.includes('*'),
            options,
            currentValue: currentValue || undefined,
            validationError: findErrorNear(fieldset),
          });
        }

        // 2. Inputs, textareas y selects
        const controls = Array.from(
          dialog.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(
            'input, textarea, select',
          ),
        );

        for (const control of controls) {
          if (control instanceof HTMLInputElement) {
            if (control.type === 'hidden' || control.type === 'submit' || control.type === 'button')
              continue;
            if (control.type === 'radio' && processedRadios.has(control)) continue;
            if (control.type !== 'file' && !isVisibleElement(control)) continue;
          } else if (!isVisibleElement(control)) {
            continue;
          }

          fieldCounter += 1;
          const fieldKey = `s${stepIdx}_f${fieldCounter}`;
          control.setAttribute('data-linkedini-field', fieldKey);

          const label = findLabelFor(control);
          const required =
            control.required ||
            control.getAttribute('aria-required') === 'true' ||
            label.includes('*');
          const validationError = findErrorNear(control);

          if (control instanceof HTMLSelectElement) {
            const options = Array.from(control.options)
              .map((optionElement) => optionElement.text.trim())
              .filter(
                (optionText) =>
                  optionText.length > 0 &&
                  !/^(select an option|seleccionar una opción|selecciona una opción)$/i.test(
                    optionText,
                  ),
              );
            const selectedText = control.selectedOptions[0]?.text?.trim() || '';
            const isPlaceholder =
              !selectedText ||
              /^(select an option|seleccionar una opción|selecciona una opción)$/i.test(
                selectedText,
              );
            extracted.push({
              fieldKey,
              type: 'select',
              label,
              required,
              options,
              currentValue: isPlaceholder ? undefined : selectedText,
              validationError,
            });
          } else if (control instanceof HTMLTextAreaElement) {
            extracted.push({
              fieldKey,
              type: 'textarea',
              label,
              required,
              currentValue: control.value.trim() || undefined,
              validationError,
            });
          } else if (control.type === 'checkbox') {
            extracted.push({
              fieldKey,
              type: 'checkbox',
              label,
              required,
              currentValue: control.checked ? 'true' : 'false',
              validationError,
            });
          } else if (control.type === 'file') {
            extracted.push({
              fieldKey,
              type: 'file',
              label: label || 'Adjuntar CV',
              required,
              validationError,
            });
          } else {
            const isCombobox =
              control.getAttribute('role') === 'combobox' ||
              control.getAttribute('aria-autocomplete') === 'list' ||
              control.getAttribute('aria-autocomplete') === 'both';
            const inputType = isCombobox
              ? 'typeahead'
              : control.type === 'number' ||
                  control.getAttribute('inputmode') === 'numeric' ||
                  control.getAttribute('inputmode') === 'decimal'
                ? 'number'
                : control.type === 'tel'
                  ? 'tel'
                  : control.type === 'email'
                    ? 'email'
                    : 'text';

            extracted.push({
              fieldKey,
              type: inputType,
              label,
              required,
              currentValue: control.value.trim() || undefined,
              validationError,
            });
          }
        }

        const stepErrors = Array.from(dialog.querySelectorAll<HTMLElement>(errorSel))
          .map((errorElement) => errorElement.innerText.trim())
          .filter((errorText) => errorText.length > 0);

        return { fields: extracted, stepErrors, progressText };
      },
      {
        errorSel: LINKEDIN_SELECTORS.validationError,
        stepIdx: stepIndex,
      },
    );

    const footerAction = await this.detectFooterAction(page);

    return {
      modalVisible: true,
      progressText,
      fields,
      footerAction,
      stepErrors,
    };
  }

  /**
   * Identifica el botón de acción principal visible en el pie del modal actual
   * (Enviar solicitud, Revisar o Siguiente).
   */
  private async detectFooterAction(page: Page): Promise<ModalFooterAction> {
    const modal = page.locator(LINKEDIN_SELECTORS.easyApplyModal).locator('visible=true').first();
    if (await modal.locator(LINKEDIN_SELECTORS.submitButton).first().isVisible().catch(() => false)) {
      return 'submit';
    }
    if (await modal.locator(LINKEDIN_SELECTORS.reviewButton).first().isVisible().catch(() => false)) {
      return 'review';
    }
    if (await modal.locator(LINKEDIN_SELECTORS.nextStepButton).first().isVisible().catch(() => false)) {
      return 'next';
    }
    return 'unknown';
  }
}
