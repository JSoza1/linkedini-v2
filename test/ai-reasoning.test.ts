/**
 * Test Unitario y de Integración — Módulo de IA (Mocks HTTP + SQLite en memoria)
 *
 * Verifica el cliente LlmClient (limpieza de bloques <think> y fences markdown),
 * el evaluador JobEvaluatorService (umbral minAiScore contra el CV) y el razonador
 * FormReasonerService (caché confirmado y regla anti-alucinación needsHuman).
 */
import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { CandidateBundle, ConfigService } from '../src/common/config.service.js';
import { RulesFilterService } from '../src/filter/rules-filter.service.js';
import { SqliteService } from '../src/storage/sqlite.service.js';
import { StorageRepository } from '../src/storage/storage.repository.js';
import { extractJsonText, FetchLike, LlmClient } from '../src/ai/llm.client.js';
import { JobEvaluatorService } from '../src/ai/job-evaluator.service.js';
import { FormReasonerService } from '../src/ai/form-reasoner.service.js';

// Perfil ficticio completo del candidato para probar evaluación y formularios sin leer private/
const mockCandidate: CandidateBundle = {
  cvText: 'Desarrollador Frontend con 2 años de experiencia en React, TypeScript y Node.js.',
  policyHash: 'hash001',
  cvPdfAbsolutePath: 'E:/private/cv.pdf',
  profile: {
    fullName: 'Juan Pérez',
    email: 'juan@ejemplo.com',
    phone: '+54 9 11 5555-5555',
    city: 'Buenos Aires',
    country: 'Argentina',
    yearsOfExperienceTotal: 2,
    experienceByTech: { react: 2, typescript: 1, node: 1 },
    englishLevel: 'Básico',
    salaryExpectations: {
      ARS: { min: 2000000, desired: 2400000, period: 'monthly' },
      USD: { min: 1200, desired: 1500, period: 'monthly' },
      EUR: { min: 1200, desired: 1500, period: 'monthly' },
    },
    noticePeriodDays: 0,
    workAuthorization: 'Autorizado en Argentina',
    willingToRelocate: false,
    preferredWorkModes: ['remote', 'hybrid'],
    allowedHybridLocations: [],
    decisionRules: { mustMatch: ['React'], dealBreakers: ['Inglés fluido'], minAiScore: 70 },
    extraFaq: {},
    cvPdfPath: 'cv.pdf',
  },
};

// Simula la respuesta HTTP de la API OpenAI-compatible sin hacer llamadas reales a NVIDIA
function makeMockFetch(content: string, status = 200): FetchLike {
  return (async () =>
    new Response(
      JSON.stringify({
        choices: [{ message: { content } }],
      }),
      { status, headers: { 'Content-Type': 'application/json' } },
    )) as FetchLike;
}

describe('AI Module (Nemotron OpenAI-compatible)', () => {
  const config = new ConfigService(process.cwd(), {
    LLM_BASE_URL: 'https://integrate.api.nvidia.com/v1',
    LLM_API_KEY: 'nvapi-test-key',
    LLM_MODEL: 'nvidia/llama-3.1-nemotron-70b-instruct',
  });
  const sqlite = new SqliteService(config, ':memory:');
  const storage = new StorageRepository(sqlite);
  const rules = new RulesFilterService();

  after(() => {
    sqlite.onApplicationShutdown();
  });

  it('extrae JSON incluso con bloques <think> y fences markdown', () => {
    const raw = `<think>Analizando el CV del candidato...</think>\n\`\`\`json\n{"fit": true, "score": 85}\n\`\`\``;
    assert.equal(extractJsonText(raw), '{"fit": true, "score": 85}');
  });

  it('evalúa aptitud contra CV y aplica umbral minAiScore', async () => {
    const mockReply = `<think>Buena afinidad parcial pero score 60.</think>
    \`\`\`json
    {
      "fit": true,
      "score": 60,
      "summary": "Cumple parcialmente pero le falta experiencia backend.",
      "pros": ["React"],
      "cons": ["Poca experiencia"],
      "missingRequirements": ["AWS"]
    }
    \`\`\``;

    const llm = new LlmClient(config, makeMockFetch(mockReply));
    const evaluator = new JobEvaluatorService(llm);

    const res = await evaluator.evaluate(
      {
        linkedinJobId: '123',
        title: 'Desarrollador React',
        description: 'Buscamos dev React + AWS',
        isEasyApply: true,
      },
      mockCandidate,
    );

    // Aunque el modelo devolvió fit=true, score=60 < minAiScore=70 -> fit efectivo false
    assert.equal(res.score, 60);
    assert.equal(res.fit, false);
  });

  it('razona campos dinámicos, usa caché humano y marca needsHuman si una opción no existe', async () => {
    // 1. Precargar caché confirmado para evitar llamar a la IA en preguntas ya respondidas
    storage.saveCachedAnswer('anos de experiencia en react', 'number', '2', true);

    // 2. Simular que el modelo devuelve una opción inexistente en el <select>
    const aiResponse = JSON.stringify({
      answers: [
        {
          fieldKey: 'f_mode',
          value: 'Opción Inventada',
          confidence: 'high',
          reasoning: 'Prueba de opción inválida',
        },
      ],
      needsHuman: false,
      humanReason: null,
    });

    const llm = new LlmClient(config, makeMockFetch(aiResponse));
    const reasoner = new FormReasonerService(llm, storage, rules);

    // 3. Ejecutar razonamiento sobre 3 tipos de campo: número (caché), archivo (CV PDF) y select (IA)
    const plan = await reasoner.planStep(
      [
        {
          fieldKey: 'f_react',
          type: 'number',
          label: 'Años de experiencia en React',
          required: true,
        },
        {
          fieldKey: 'f_cv',
          type: 'file',
          label: 'Adjuntar CV',
          required: true,
        },
        {
          fieldKey: 'f_mode',
          type: 'select',
          label: 'Modalidad preferida',
          required: true,
          options: ['Remoto', 'Híbrido', 'Presencial'],
        },
      ],
      {
        linkedinJobId: '123',
        title: 'Desarrollador React',
        description: '...',
        isEasyApply: true,
      },
      mockCandidate,
    );

    const reactAns = plan.answers.find((a) => a.fieldKey === 'f_react');
    const cvAns = plan.answers.find((a) => a.fieldKey === 'f_cv');
    const modeAns = plan.answers.find((a) => a.fieldKey === 'f_mode');

    // El campo numérico salió del caché y el archivo usó la ruta del PDF configurado
    assert.equal(reactAns?.value, '2');
    assert.equal(reactAns?.source, 'cache');
    assert.equal(cvAns?.value, 'E:/private/cv.pdf');
    // Como "Opción Inventada" no existe en options[], la validación defensiva baja la confianza y pide revisión humana
    assert.equal(modeAns?.confidence, 'low');
    assert.equal(plan.needsHuman, true);
    assert.ok(plan.humanReason?.includes('Opción Inventada'));
  });

  it('interpreta respuestas libres por Telegram y persiste hechos en memoria (candidate_memory)', async () => {
    const replyJson = JSON.stringify({
      action: 'fill',
      answers: [
        {
          fieldKey: 's3_f4',
          value: '24',
          reasoning: 'El usuario indicó 2 años, equivalente a 24 meses.',
        },
      ],
      learnedFacts: [
        {
          key: 'experiencia con herramientas de ia (chatgpt, copilot, devin, windsurf)',
          value: '24 meses (2 años)',
        },
      ],
    });

    const llm = new LlmClient(config, makeMockFetch(replyJson));
    const reasoner = new FormReasonerService(llm, storage, rules);

    const resolution = await reasoner.interpretHumanReply(
      'pone 2 años',
      [
        {
          fieldKey: 's3_f4',
          type: 'number',
          label: '¿Cuántos meses de experiencia tenés con herramientas de IA?',
          required: true,
        },
      ],
      {
        linkedinJobId: '456',
        title: 'Desarrollador Java Trainee',
        description: '...',
        isEasyApply: true,
      },
      mockCandidate,
    );

    assert.equal(resolution.action, 'fill');
    assert.equal(resolution.answers[0]?.value, '24');
    assert.equal(resolution.answers[0]?.source, 'human');
    assert.equal(resolution.learnedFacts.length, 1);

    const saved = storage.upsertCandidateFact(
      resolution.learnedFacts[0]!.key,
      resolution.learnedFacts[0]!.value,
      'telegram',
    );
    assert.equal(storage.listCandidateFacts().some((f) => f.factKey === saved.factKey), true);
    assert.equal(storage.deleteCandidateFact(saved.factKey), true);
  });
});
