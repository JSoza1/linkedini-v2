/**
 * Test Unitario — RulesFilterService
 *
 * Verifica la lógica pura de filtrado sin usar red, navegador ni base de datos:
 * extracción de linkedin_job_id, filtrado exacto de títulos, detección de idioma
 * y descarte local por ubicación/modalidad antes de invocar a la IA.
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

  it('filtra títulos respetando límites de palabra y símbolos especiales', () => {
    const pos = ['desarrollador', 'frontend', 'react'];
    const neg = ['senior', '.net', 'c#', 'java'];

    // Coincidencia válida: limpia la etiqueta "(Solicitud sencilla)" y detecta "desarrollador"
    const ok = rules.evaluateTitle('Desarrollador Frontend React (Solicitud sencilla)', pos, neg);
    assert.equal(ok.passed, true);
    assert.equal(ok.matchedKeyword, 'desarrollador');

    // Descarte por palabra negativa exacta ("senior")
    const badSenior = rules.evaluateTitle('Desarrollador Senior React', pos, neg);
    assert.equal(badSenior.passed, false);
    assert.equal(badSenior.rejectedBy, 'senior');

    // Descarte con símbolos técnicos especiales (".net")
    const badDotNet = rules.evaluateTitle('Desarrollador .NET / C#', pos, neg);
    assert.equal(badDotNet.passed, false);
    assert.equal(badDotNet.rejectedBy, '.net');

    // "javascript" NO debe ser bloqueado por la negativa "java" (respeto de límites de palabra)
    const okJs = rules.evaluateTitle('Desarrollador JavaScript', pos, neg);
    assert.equal(okJs.passed, true);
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

  it('filtra localmente por ubicación y modalidad antes de llamar a la IA', () => {
    const allowed = ['buenos aires', 'caba', 'vicente lopez', 'san isidro', 'argentina'];

    // Híbrido fuera de Buenos Aires / en otro país -> descartado
    assert.equal(
      rules.evaluateLocationAndMode('Ciudad de México (Híbrido)', ['remote', 'hybrid'], allowed, 'Argentina').passed,
      false,
    );
    // Caso trampa: "San Isidro" existe en GBA y en Lima, Perú -> debe detectar país extranjero y descartar
    assert.equal(
      rules.evaluateLocationAndMode('San Isidro, Lima, Perú (Híbrido)', ['remote', 'hybrid'], allowed, 'Argentina').passed,
      false,
    );
    // Híbrido dentro de zona permitida (Vicente López / GBA) -> pasa
    assert.equal(
      rules.evaluateLocationAndMode('Vicente López, Buenos Aires (Híbrido)', ['remote', 'hybrid'], allowed, 'Argentina').passed,
      true,
    );
    // Remoto desde cualquier país -> pasa
    assert.equal(
      rules.evaluateLocationAndMode('Bogotá, Colombia (En remoto)', ['remote', 'hybrid'], allowed, 'Argentina').passed,
      true,
    );
    // Modalidad 100% presencial cuando no está en preferredWorkModes -> descartado
    assert.equal(
      rules.evaluateLocationAndMode('Buenos Aires (Presencial)', ['remote', 'hybrid'], allowed, 'Argentina').passed,
      false,
    );
  });
});
