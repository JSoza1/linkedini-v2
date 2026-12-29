import { Inject, Injectable, Optional } from '@nestjs/common';
import { z } from 'zod';
import { CandidateBundle } from '../common/config.service.js';
import { StorageRepository } from '../storage/storage.repository.js';
import { LlmClient } from './llm.client.js';

export const JobEvaluationSchema = z.object({
  fit: z.boolean(),
  score: z.number().int().min(0).max(100),
  summary: z.string().min(5),
  pros: z.array(z.string()).default([]),
  cons: z.array(z.string()).default([]),
  missingRequirements: z.array(z.string()).default([]),
});

export type JobEvaluation = z.infer<typeof JobEvaluationSchema>;

export interface JobContext {
  linkedinJobId: string;
  title: string;
  company?: string | null;
  location?: string | null;
  description: string;
  isEasyApply: boolean;
}

/**
 * Servicio de evaluación de aptitud laboral mediante IA.
 * Compara la descripción de la oferta contra el CV y las reglas del candidato
 * (salarios, modalidad, experiencia y deal-breakers) devolviendo puntaje y veredicto.
 */
@Injectable()
export class JobEvaluatorService {
  constructor(
    @Inject(LlmClient) private readonly llm: LlmClient,
    @Optional() @Inject(StorageRepository) private readonly storage?: StorageRepository,
  ) {}

  /**
   * Evalúa una oferta contra el CV y perfil del candidato.
   * Aplica el umbral minAiScore configurado en profile.json sobre el puntaje devuelto.
   */
  async evaluate(job: JobContext, candidate: CandidateBundle): Promise<JobEvaluation> {
    const systemPrompt = [
      'Eres un reclutador técnico estricto y honesto que evalúa si un candidato es apto para una oferta laboral de LinkedIn.',
      'Debes comparar el CV y las reglas de decisión del candidato contra la oferta.',
      'FILTRO OBLIGATORIO DE RUBRO/ÁREA: Si el puesto NO pertenece al ámbito IT / tecnología / software / IA / automatizaciones / implementación de sistemas / soporte técnico IT / help desk (por ejemplo: producción audiovisual, edición de video, redes sociales/community manager, marketing, ventas/comercial, administración, RRHH, logística, diseño gráfico puro, mantenimiento industrial o electrónico no-IT), DEVOLVÉ OBLIGATORIAMENTE fit=false y score <= 20, aunque coincidan la ubicación, los años de experiencia o habilidades blandas (organización, comunicación, coordinación).',
      'COINCIDENCIA REAL DE ESPECIALIDAD TÉCNICA: No descartes si al candidato le faltan solo 1 o 2 tecnologías secundarias o complementarias cuando cumple el núcleo del puesto. PERO si el núcleo técnico o la especialidad principal del puesto es completamente o casi completamente ajena al CV (ej. Administrador de Seguridad de Redes / Firewalls Palo Alto / Check Point / Prisma Access / Fortinet, SAP, Salesforce, Cisco/Redes avanzadas, Mainframe, COBOL, etc.), DEVOLVÉ OBLIGATORIAMENTE fit=false y score <= 35. NO fuerces un puesto de otra especialidad IT como "Soporte IT / Help Desk" solo porque mencione "resolución de incidencias", "troubleshooting", "documentación" o "soporte".',
      'PERMISO DE TRABAJO Y RESIDENCIA: El candidato reside en Argentina y NO tiene permiso de trabajo ni residencia en España, Unión Europea ni otros países. Si una oferta (incluso 100% remota) exige residencia/permiso de trabajo en España u otro país extranjero, o es claramente un contrato local español/extranjero (ej. contrato indefinido bajo convenio colectivo estatal de España, alta en Seguridad Social española, seguro médico local español, sin ofrecer modalidad contractor internacional desde LATAM/Argentina), DEVOLVÉ OBLIGATORIAMENTE fit=false y mencionalo en `summary` y `cons`.',
      'El candidato acepta jornada full-time, medio tiempo (part-time) y freelance/por horas. Las expectativas salariales del perfil (`min`/`desired`) son referencia full-time mensual (~160 hs/mes): si la oferta es medio tiempo (~20 hs/sem), escalá proporcionalmente al 50% del mínimo; si es por hora, multiplicá por ~160 hs equivalentes. Si no menciona salario, no penalices.',
      'Sé realista: revisá tanto el TÍTULO como la DESCRIPCIÓN. Si la oferta viola un deal-breaker del candidato (ej. menciona "inglés avanzado", "bilingüe", "fluido" o "C1/C2" en el título o requisitos, stack mayoritariamente ajeno o modalidad presencial incompatible), marca fit=false.',
      'ZONAS EXCLUIDAS (`excludedLocations`): si `excludedLocations` tiene ubicaciones y la oferta es PRESENCIAL o HÍBRIDA en cualquiera de esas zonas (aunque pertenezca a GBA o Buenos Aires), es un deal-breaker OBLIGATORIO: devolvé fit=false y mencioná la zona excluida en `summary` y `cons`. Si la oferta es 100% remota, nunca descartes por `excludedLocations`.',
      'Sé directo y conciso (sin análisis extensos previos). Responde ÚNICAMENTE con un objeto JSON válido (sin texto adicional) con esta estructura exacta:',
      '{',
      '  "fit": boolean,',
      '  "score": number (entero de 0 a 100),',
      '  "summary": "Explicación concisa en español de 1 a 2 oraciones",',
      '  "pros": ["puntos a favor"],',
      '  "cons": ["puntos en contra"],',
      '  "missingRequirements": ["requisitos obligatorios que le faltan al candidato"]',
      '}',
    ].join('\n');

    const learnedFacts = this.storage?.listCandidateFacts() ?? [];
    const learnedFactsBlock =
      learnedFacts.length > 0
        ? [
            '=== DATOS EXTRA APRENDIDOS DEL CANDIDATO (MEMORIA) ===',
            ...learnedFacts.map((fact) => `- ${fact.factKey}: ${fact.factValue}`),
            '',
          ]
        : [];

    const userPrompt = [
      '=== CV DEL CANDIDATO ===',
      candidate.cvText.slice(0, 4500),
      '',
      ...learnedFactsBlock,
      '=== PERFIL Y REGLAS DEL CANDIDATO ===',
      JSON.stringify(
        {
          yearsOfExperienceTotal: candidate.profile.yearsOfExperienceTotal,
          experienceByTech: candidate.profile.experienceByTech,
          englishLevel: candidate.profile.englishLevel,
          preferredWorkModes: candidate.profile.preferredWorkModes,
          excludedLocations: candidate.profile.excludedLocations,
          workModeRules: candidate.profile.workModeRules,
          salaryExpectations: candidate.profile.salaryExpectations,
          city: candidate.profile.city,
          country: candidate.profile.country,
          workAuthorization: candidate.profile.workAuthorization,
          willingToRelocate: candidate.profile.willingToRelocate,
          decisionRules: candidate.profile.decisionRules,
        },
        null,
        2,
      ),
      '',
      '=== OFERTA LABORAL ===',
      `Título: ${job.title}`,
      `Empresa: ${job.company ?? 'Desconocida'}`,
      `Ubicación: ${job.location ?? 'No especificada'}`,
      `Solicitud sencilla: ${job.isEasyApply ? 'Sí' : 'No'}`,
      'Descripción:',
      job.description.slice(0, 5000),
    ].join('\n');

    const result = await this.llm.completeJson(
      [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      JobEvaluationSchema,
      { maxTokens: 4500 },
    );

    // Doble seguro: además de la opinión del modelo, exigir superar el puntaje mínimo configurado
    const minScore = candidate.profile.decisionRules.minAiScore;
    return {
      ...result,
      fit: result.fit && result.score >= minScore,
    };
  }
}
