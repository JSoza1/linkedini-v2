import { Inject, Injectable } from '@nestjs/common';
import { z } from 'zod';
import { CandidateBundle } from '../common/config.service.js';
import { RulesFilterService } from '../filter/rules-filter.service.js';
import { StorageRepository } from '../storage/storage.repository.js';
import { LlmClient } from './llm.client.js';
import { JobContext } from './job-evaluator.service.js';

export type EasyApplyFieldType =
  | 'text'
  | 'number'
  | 'tel'
  | 'email'
  | 'textarea'
  | 'select'
  | 'radio'
  | 'checkbox'
  | 'file'
  | 'typeahead';

export interface EasyApplyField {
  fieldKey: string;
  type: EasyApplyFieldType;
  label: string;
  required: boolean;
  options?: string[];
  currentValue?: string;
  validationError?: string;
}

export const FormAnswerSchema = z.object({
  fieldKey: z.string().min(1),
  value: z.string(),
  confidence: z.enum(['high', 'medium', 'low']),
  reasoning: z.string().min(1),
});

export const FormStepPlanSchema = z.object({
  answers: z.array(FormAnswerSchema),
  needsHuman: z.boolean(),
  humanReason: z.string().nullable().default(null),
});

export type FormAnswer = z.infer<typeof FormAnswerSchema> & { source: 'ai' | 'cache' };
export type FormStepPlan = {
  answers: FormAnswer[];
  needsHuman: boolean;
  humanReason: string | null;
};

/**
 * Razonador de formularios dinámicos para Solicitud Sencilla (Easy Apply).
 * Resuelve primero respuestas desde el caché confirmado y consulta al LLM
 * para los campos restantes, marcando needsHuman=true ante cualquier duda.
 */
@Injectable()
export class FormReasonerService {
  constructor(
    @Inject(LlmClient) private readonly llm: LlmClient,
    @Inject(StorageRepository) private readonly storage: StorageRepository,
    @Inject(RulesFilterService) private readonly rules: RulesFilterService,
  ) {}

  /**
   * Planifica las respuestas de un paso del modal de Solicitud Sencilla.
   * 1. Resuelve archivos (CV PDF) y preguntas ya confirmadas desde SQLite (answer_cache).
   * 2. Consulta al LLM solo para los campos restantes o con error de validación.
   * 3. Valida opciones de select/radio y marca needsHuman=true si falta certeza.
   */
  async planStep(
    fields: EasyApplyField[],
    job: JobContext,
    candidate: CandidateBundle,
  ): Promise<FormStepPlan> {
    const resolvedFromCache: FormAnswer[] = [];
    const pendingForAi: EasyApplyField[] = [];

    for (const field of fields) {
      // Adjuntar el PDF local automáticamente si el formulario pide CV; si es otro archivo opcional (ej. Foto), omitir
      if (field.type === 'file') {
        const isCvUpload = /cv|resume|curr[ií]culo|hoja de vida/i.test(field.label);
        if (candidate.cvPdfAbsolutePath && (isCvUpload || field.required)) {
          resolvedFromCache.push({
            fieldKey: field.fieldKey,
            value: candidate.cvPdfAbsolutePath,
            confidence: 'high',
            reasoning: 'Ruta de CV PDF configurada en private/profile.json.',
            source: 'cache',
          });
        } else if (field.required) {
          pendingForAi.push(field);
        }
        continue;
      }

      // Si hubo error de validación en este campo, no usar caché: dejar que la IA corrija
      if (!field.validationError) {
        const normLabel = this.rules.normalizeFieldLabel(field.label);
        const cached = this.storage.getCachedAnswer(normLabel);
        if (cached && cached.confirmed_by_human === 1 && cached.field_type === field.type) {
          const validOption =
            !field.options?.length || field.options.includes(cached.answer_value);
          if (validOption) {
            resolvedFromCache.push({
              fieldKey: field.fieldKey,
              value: cached.answer_value,
              confidence: 'high',
              reasoning: 'Respuesta reutilizada del caché confirmado manualmente.',
              source: 'cache',
            });
            continue;
          }
        }
      }

      pendingForAi.push(field);
    }

    // Si todo se resolvió por caché o archivo local, ahorrar la llamada al LLM
    if (pendingForAi.length === 0) {
      return {
        answers: resolvedFromCache,
        needsHuman: false,
        humanReason: null,
      };
    }

    const systemPrompt = [
      'Eres un asistente experto que completa formularios de "Solicitud sencilla" (Easy Apply) en LinkedIn en nombre del candidato.',
      'REGLAS ESTRICTAS:',
      '1. Basate ÚNICAMENTE en el CV y el perfil JSON del candidato. Nunca inventes años de experiencia, títulos, certificaciones ni datos legales.',
      '2. Para campos tipo "select" o "radio", el valor "value" DEBE ser exactamente una de las opciones listadas en "options".',
      '3. Para campos tipo "number" O cualquier pregunta que pida una cifra numérica (expectativa salarial, remuneración, pretensión económica, años de experiencia, cantidad, aunque el input sea tipo "text"), devolvé ÚNICAMENTE dígitos enteros sin puntos, sin comas, sin símbolos ni texto de moneda (ej. "2200000", "1200", "3", "0"). Si el candidato no tiene experiencia en esa tecnología, devolvé "0".',
      '3b. REGLA SALARIAL INTELIGENTE: en preguntas de salario/remuneración pretendida, revisá primero la descripción de la oferta. Si la oferta ya declara un sueldo fijo o rango salarial que es mayor o igual al "min" del candidato, respondé con ese monto ofrecido (o el límite superior del rango ofrecido si es menor que "desired", y si el rango supera "desired" podés usar "desired" o un valor dentro del rango) para nunca pedir por encima de lo publicado y evitar descartes automáticos. Solo usá "desired" directamente cuando la oferta no mencione salario.',
      '4. Para campos tipo "checkbox", devolvé "true" o "false".',
      '5. Si un campo trae "validationError", corregí el formato según ese mensaje de error.',
      '6. Si un campo NO es obligatorio ("required": false) y no tenés el dato (ej. foto, carta de presentación, sitio web), devolvé value="" con confidence="high" y NO marques needsHuman=true: dejalo en blanco para avanzar.',
      '7. Si un campo OBLIGATORIO ("required": true) no puede responderse de forma segura con los datos del candidato (ej. pregunta legal/personal no cubierta o archivo CV faltante), marcá confidence="low", needsHuman=true y explicá en humanReason.',
      '8. Respondé ÚNICAMENTE con JSON válido con esta estructura exacta:',
      '{',
      '  "answers": [',
      '    { "fieldKey": "...", "value": "...", "confidence": "high|medium|low", "reasoning": "..." }',
      '  ],',
      '  "needsHuman": boolean,',
      '  "humanReason": string | null',
      '}',
    ].join('\n');

    const userPrompt = [
      '=== CANDIDATO ===',
      JSON.stringify(candidate.profile, null, 2),
      '',
      '=== CV ===',
      candidate.cvText.slice(0, 6000),
      '',
      '=== OFERTA ===',
      `Título: ${job.title} | Empresa: ${job.company ?? 'Desconocida'} | Ubicación: ${job.location ?? 'N/A'}`,
      `Descripción (extracto): ${job.description.slice(0, 2500)}`,
      '',
      '=== CAMPOS DEL FORMULARIO ACTUAL ===',
      JSON.stringify(pendingForAi, null, 2),
    ].join('\n');

    const aiPlan = await this.llm.completeJson(
      [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      FormStepPlanSchema,
      { temperature: 0.1 },
    );

    const fieldMap = new Map(pendingForAi.map((field) => [field.fieldKey, field]));
    let needsHuman = aiPlan.needsHuman;
    let humanReason = aiPlan.humanReason;

    const validatedAiAnswers: FormAnswer[] = aiPlan.answers.map((answer) => {
      const field = fieldMap.get(answer.fieldKey);
      // Verificación defensiva: para select/radio la opción elegida debe existir
      if (field?.options?.length && !field.options.includes(answer.value)) {
        needsHuman = true;
        humanReason =
          humanReason ??
          `La IA devolvió "${answer.value}" para "${field.label}", que no coincide con las opciones disponibles.`;
        return { ...answer, confidence: 'low', source: 'ai' };
      }
      if (field?.required && answer.confidence === 'low') {
        needsHuman = true;
        humanReason = humanReason ?? `Baja confianza en campo obligatorio: "${field.label}"`;
      }
      return { ...answer, source: 'ai' };
    });

    // Verificar que ningún campo obligatorio quedó sin respuesta
    const answeredKeys = new Set([
      ...resolvedFromCache.map((answer) => answer.fieldKey),
      ...validatedAiAnswers.map((answer) => answer.fieldKey),
    ]);
    for (const field of pendingForAi) {
      if (field.required && !answeredKeys.has(field.fieldKey)) {
        needsHuman = true;
        humanReason = humanReason ?? `Falta respuesta para campo obligatorio: "${field.label}"`;
      }
    }

    return {
      answers: [...resolvedFromCache, ...validatedAiAnswers],
      needsHuman,
      humanReason,
    };
  }
}
