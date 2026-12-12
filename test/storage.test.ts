/**
 * Test de Integración — SqliteService y StorageRepository (SQLite en memoria)
 *
 * Verifica sobre una base :memory: real las migraciones iniciales, el seed de
 * keywords sin duplicados, la protección de revisiones manuales, el caché de
 * respuestas y el conteo diario de postulaciones.
 */
import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { ConfigService } from '../src/common/config.service.js';
import { SqliteService } from '../src/storage/sqlite.service.js';
import { StorageRepository } from '../src/storage/storage.repository.js';

describe('StorageRepository (node:sqlite in-memory)', () => {
  // Base de datos SQLite en RAM (:memory:) para aislar los tests del archivo real en .data/
  const config = new ConfigService(process.cwd(), {});
  const sqlite = new SqliteService(config, ':memory:');
  const repo = new StorageRepository(sqlite);

  after(() => {
    // Cerrar la conexión al finalizar la suite
    sqlite.onApplicationShutdown();
  });

  it('siembra keywords por defecto sin duplicados', () => {
    const positives = repo.getKeywords('positive');
    const negatives = repo.getKeywords('negative');
    const languages = repo.getKeywords('language');
    assert.ok(positives.length > 10);
    assert.ok(negatives.length > 20);
    assert.ok(languages.length > 20);
    // Verifica que no haya términos repetidos en la tabla
    assert.equal(new Set(negatives).size, negatives.length);
  });

  it('persiste ofertas y nunca sobrescribe estado aplicado o revisado por humano', () => {
    // 1. Insertar oferta nueva
    repo.upsertJob({
      linkedinJobId: '999000111',
      url: 'https://www.linkedin.com/jobs/view/999000111/',
      title: 'Desarrollador React Jr',
      company: 'Acme',
      isEasyApply: true,
      description: 'Buscamos dev React',
      status: 'new',
    });

    // 2. Guardar evaluación inicial de la IA
    repo.saveAiEvaluation({
      linkedinJobId: '999000111',
      fit: true,
      score: 88,
      summary: 'Buen match',
      reasoningJson: '{"fit":true}',
      policyHash: 'abc123',
      status: 'ai_fit',
    });

    // 3. Marcar como aplicada manualmente por el usuario
    repo.updateJobStatus('999000111', 'applied', 'human');

    // 4. Reintentar evaluación IA no debe pisar el estado 'applied' ni 'human'
    repo.saveAiEvaluation({
      linkedinJobId: '999000111',
      fit: false,
      score: 10,
      summary: 'Intento sobrescritura',
      reasoningJson: '{}',
      policyHash: 'def456',
      status: 'rejected_ai',
    });

    const job = repo.findJobById('999000111');
    assert.equal(job?.status, 'applied');
    assert.equal(job?.reviewed_by, 'human');
    assert.equal(job?.ai_score, 88);
  });

  it('guarda caché de respuestas y registra aplicaciones del día', () => {
    // Guardar una respuesta confirmada por humano en answer_cache
    repo.saveCachedAnswer('anos de experiencia en react', 'number', '2', true);
    const cached = repo.getCachedAnswer('anos de experiencia en react');
    assert.equal(cached?.answer_value, '2');
    assert.equal(cached?.confirmed_by_human, 1);

    // Simular una corrida, crear postulación, registrar respuesta de formulario y marcarla enviada
    const runId = repo.createRun('auto-submit');
    const appId = repo.createApplication('999000111', runId, 'auto-submit');
    repo.recordApplicationAnswer({
      applicationId: appId,
      stepIndex: 1,
      fieldKey: 'q1',
      fieldLabel: 'Años de experiencia en React',
      fieldType: 'number',
      answerValue: '2',
      confidence: 'high',
      reasoning: 'Caché',
      source: 'cache',
    });
    repo.updateApplication(appId, 'submitted', 3);

    // El contador diario debe reflejar la postulación enviada hoy
    assert.equal(repo.countSubmittedApplicationsToday(), 1);
  });
});
