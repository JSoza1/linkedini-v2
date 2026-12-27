/**
 * Test Unitario — RulesFilterService
 *
 * Verifica la lógica pura sin usar red, navegador ni base de datos:
 * extracción de linkedin_job_id, normalización de URL y detección de idioma.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { RulesFilterService } from '../src/filter/rules-filter.service.js';

describe('RulesFilterService', () => {
  const rules = new RulesFilterService();

  it('extrae linkedin_job_id desde distintos formatos de URL', () => {
    // URL directa de detalle (/jobs/view/<id>)
    assert.equal(
      rules.extractLinkedInJobId('https://www.linkedin.com/jobs/view/4370168830/?trackingId=abc'),
      '4370168830',
    );
    // URL de búsqueda con query param currentJobId
    assert.equal(
      rules.extractLinkedInJobId(
        'https://www.linkedin.com/jobs/search/?currentJobId=4364542629&keywords=dev',
      ),
      '4364542629',
    );
    // Normalización de URL eliminando parámetros de tracking
    assert.equal(
      rules.cleanJobUrl('https://www.linkedin.com/jobs/view/4370168830/?refId=xyz'),
      'https://www.linkedin.com/jobs/view/4370168830/',
    );
  });

  it('detecta idioma bloqueado en la descripción', () => {
    const lang = ['we are looking for', 'estamos à procura'];
    // Descripción en español -> pasa el filtro
    assert.equal(
      rules.evaluateLanguage('Buscamos un desarrollador web junior en Argentina.', lang).passed,
      true,
    );
    // Descripción con frase en inglés -> bloqueada localmente sin llamar a la IA
    const blocked = rules.evaluateLanguage('We are looking for a Frontend Engineer', lang);
    assert.equal(blocked.passed, false);
    assert.equal(blocked.blockedBy, 'we are looking for');
  });
});
