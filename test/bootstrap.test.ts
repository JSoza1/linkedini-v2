/**
 * Test de Integración — Bootstrap de NestJS (AppModule)
 *
 * Verifica que el contenedor standalone de NestJS instancia AppModule y resuelve
 * todo el grafo de inyección de dependencias de sus servicios sin errores.
 */
import 'reflect-metadata';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { NestFactory } from '@nestjs/core';
import { AppModule } from '../src/app.module.js';
import { OrchestratorService } from '../src/orchestrator/orchestrator.service.js';
import { LinkedInScraperService } from '../src/linkedin/linkedin-scraper.service.js';
import { EasyApplyFillerService } from '../src/linkedin/easy-apply-filler.service.js';

describe('NestJS AppModule DI bootstrap', () => {
  it('resuelve todos los módulos y servicios standalone sin errores', async () => {
    // Arranca el contexto standalone completo (sin abrir servidor HTTP)
    const app = await NestFactory.createApplicationContext(AppModule, { logger: false });
    try {
      // Comprueba que los servicios principales fueron inyectados correctamente
      assert.ok(app.get(OrchestratorService));
      assert.ok(app.get(LinkedInScraperService));
      assert.ok(app.get(EasyApplyFillerService));
    } finally {
      // Dispara OnApplicationShutdown para cerrar SQLite limpiamente
      await app.close();
    }
  });
});
