/**
 * Test de Integración — TelegramBotService y TelegramAgentService (Mocks HTTP + FS temporal + SQLite)
 *
 * Verifica la seguridad por chat ID autorizado, el flujo de Tool Calling en lenguaje
 * natural, la actualización real de keywords.json, la programación de horarios y
 * el atajo de disparo inmediato "iniciar".
 */
import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LlmClient } from '../src/ai/llm.client.js';
import { ConfigService } from '../src/common/config.service.js';
import { ConsoleLoggerService } from '../src/common/logger.js';
import { SqliteService } from '../src/storage/sqlite.service.js';
import { StorageRepository } from '../src/storage/storage.repository.js';
import { TelegramAgentService } from '../src/telegram/telegram-agent.service.js';
import { FetchLike, TelegramClient } from '../src/telegram/telegram.client.js';
import { TelegramBotService } from '../src/telegram/telegram-bot.service.js';
import { TelegramScheduleService } from '../src/telegram/telegram-schedule.service.js';

describe('TelegramBotService + TelegramAgentService (Tool Calling)', () => {
  // Directorio temporal aislado para probar lectura/escritura real de JSON sin tocar private/
  const tempRoot = mkdtempSync(join(tmpdir(), 'linkedini-tg-'));
  const privateDir = join(tempRoot, 'private');
  mkdirSync(privateDir, { recursive: true });

  writeFileSync(
    join(privateDir, 'cv.md'),
    '# Candidato de Prueba\nDesarrollador Full Stack con 4 años de experiencia en TypeScript, Node.js, NestJS y React.',
    'utf-8',
  );
  writeFileSync(
    join(privateDir, 'profile.json'),
    JSON.stringify({
      fullName: 'Candidato Demo',
      email: 'demo@example.com',
      phone: '+54 11 5555-5555',
      city: 'Buenos Aires',
      country: 'Argentina',
      yearsOfExperienceTotal: 4,
      experienceByTech: { typescript: 4, nodejs: 3 },
      englishLevel: 'Intermedio técnico',
      salaryExpectations: {
        USD: { min: 1200, desired: 1500, period: 'monthly' },
      },
      noticePeriodDays: 0,
      workAuthorization: 'Autorizado legalmente',
      preferredWorkModes: ['remote', 'hybrid'],
      willingToRelocate: false,
      decisionRules: { minAiScore: 65, dealBreakers: [], mustMatch: [] },
    }),
    'utf-8',
  );
  writeFileSync(
    join(privateDir, 'keywords.json'),
    JSON.stringify({ language: ['must have', 'nossa equipe'] }),
    'utf-8',
  );
  writeFileSync(
    join(privateDir, 'searches.json'),
    JSON.stringify({
      searches: [
        {
          id: 'dev-arg',
          name: 'Dev Argentina',
          url: 'https://www.linkedin.com/jobs/search-results/?keywords=desarrollador',
          enabled: true,
          maxPages: 5,
          onlyEasyApply: true,
        },
      ],
    }),
    'utf-8',
  );

  const config = new ConfigService(tempRoot, {
    PRIVATE_DIR: 'private',
    LLM_BASE_URL: 'https://integrate.api.nvidia.com/v1',
    LLM_API_KEY: 'nvapi-test',
    TELEGRAM_BOT_TOKEN: '123456:TEST_TOKEN',
    TELEGRAM_CHAT_ID: '777777',
  });

  const sqlite = new SqliteService(config, ':memory:');
  const storage = new StorageRepository(sqlite);
  const schedule = new TelegramScheduleService(config, storage);
  const logger = new ConsoleLoggerService();

  after(() => {
    // Limpiar SQLite en memoria y borrar la carpeta temporal
    sqlite.onApplicationShutdown();
    rmSync(tempRoot, { recursive: true, force: true });
  });

  it('ejecuta tool calls en lenguaje natural, soporta "iniciar" e ignora chats no autorizados', async () => {
    const sentMessages: string[] = [];

    // Mock del LLM devolviendo un lote de 4 toolCalls ante la frase del usuario
    const mockLlmFetch: FetchLike = (async () =>
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  toolCalls: [
                    { tool: 'add_keyword', args: { bucket: 'language', term: 'stiamo cercando' } },
                    { tool: 'remove_keyword', args: { bucket: 'language', term: 'nossa equipe' } },
                    {
                      tool: 'set_schedule',
                      args: { mode: 'daily_times', dailyTimes: ['09:00', '18:00'] },
                    },
                    { tool: 'list_searches', args: {} },
                  ],
                  reply: 'Listo, actualicé tus filtros y la programación diaria.',
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )) as FetchLike;

    const mockUpdates = [
      // Chat NO autorizado -> debe ignorarse
      {
        update_id: 200,
        message: { message_id: 1, chat: { id: 999999 }, text: 'iniciar' },
      },
      // Mensaje natural al agente -> dispara tool calling
      {
        update_id: 201,
        message: {
          message_id: 2,
          chat: { id: 777777 },
          text: 'agregá nestjs a buenas, sacá php de malas y programá a las 09:00 y 18:00',
        },
      },
      // Atajo directo "iniciar" -> activa corrida inmediata sin llamar al LLM
      {
        update_id: 202,
        message: { message_id: 3, chat: { id: 777777 }, text: 'iniciar' },
      },
    ];

    // Mock de la API HTTP de Telegram (/getUpdates devuelve los 3 mensajes y /sendMessage captura las respuestas)
    const mockTgFetch: FetchLike = (async (input: string | URL | Request, init?: RequestInit) => {
      const urlStr = String(input);
      if (urlStr.includes('/getUpdates')) {
        return new Response(JSON.stringify({ ok: true, result: mockUpdates }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (urlStr.includes('/sendMessage')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { text?: string };
        if (body.text) sentMessages.push(body.text);
        return new Response(JSON.stringify({ ok: true, result: {} }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('{}', { status: 404 });
    }) as FetchLike;

    const llmClient = new LlmClient(config, mockLlmFetch);
    const agent = new TelegramAgentService(llmClient, config, storage, schedule, logger);
    const tgClient = new TelegramClient(config, logger, mockTgFetch);
    const bot = new TelegramBotService(config, tgClient, storage, agent, logger);

    // Ejecutar una ronda de polling: procesa 2 mensajes válidos e ignora el no autorizado
    const processed = await bot.pollOnce();
    assert.equal(processed, 2);
    assert.equal(storage.getState('telegram_last_update_id'), '202');

    // Verificar resultados de las tools
    const updatedKeywords = config.loadKeywords();
    assert.ok(updatedKeywords.language.includes('stiamo cercando'));
    assert.ok(!updatedKeywords.language.includes('nossa equipe'));

    const savedSchedule = schedule.getSchedule();
    assert.equal(savedSchedule.mode, 'daily_times');
    assert.deepEqual(savedSchedule.dailyTimes, ['09:00', '18:00']);

    // Verificar que "iniciar" dejó la solicitud lista para el daemon
    const runReq = bot.consumeRunRequest();
    assert.ok(runReq !== null);
    assert.equal(bot.consumeRunRequest(), null);

    // Verificar que se incluyó el listado real de búsquedas en la respuesta
    assert.ok(sentMessages.some((msg) => msg.includes('dev-arg') && msg.includes('09:00, 18:00')));
  });

  it('permite detener una corrida activa desde Telegram con "detener" sin cerrar el bot', async () => {
    const sentMessages: string[] = [];
    const mockUpdates = [
      {
        update_id: 300,
        message: { message_id: 10, chat: { id: 777777 }, text: 'detener' },
      },
    ];
    const mockTgFetch: FetchLike = (async (input: string | URL | Request, init?: RequestInit) => {
      const urlStr = String(input);
      if (urlStr.includes('/getUpdates')) {
        return new Response(JSON.stringify({ ok: true, result: mockUpdates }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (urlStr.includes('/sendMessage')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { text?: string };
        if (body.text) sentMessages.push(body.text);
        return new Response(JSON.stringify({ ok: true, result: {} }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('{}', { status: 404 });
    }) as FetchLike;

    const llmClient = new LlmClient(config);
    const agent = new TelegramAgentService(llmClient, config, storage, schedule, logger);
    const tgClient = new TelegramClient(config, logger, mockTgFetch);
    const bot = new TelegramBotService(config, tgClient, storage, agent, logger);

    // Simular que hay una corrida en curso
    bot.setRunActive(true);
    await bot.pollOnce();

    assert.equal(bot.isStopRequested(), true);
    assert.ok(sentMessages.some((msg) => msg.includes('Deteniendo la búsqueda actual')));
  });

  it('interpreta una URL puntual desde Telegram mediante la tool apply_url', async () => {
    const sentMessages: string[] = [];
    const targetUrl = 'https://www.linkedin.com/jobs/view/4500999888/';

    const mockLlmFetch: FetchLike = (async () =>
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  toolCalls: [
                    { tool: 'apply_url', args: { url: targetUrl, mode: 'auto-submit' } },
                  ],
                  reply: 'Dale, ahí abro esa oferta y me postulo.',
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )) as FetchLike;

    const mockUpdates = [
      {
        update_id: 400,
        message: {
          message_id: 20,
          chat: { id: 777777 },
          text: `postulate a este enlace ${targetUrl}`,
        },
      },
    ];

    const mockTgFetch: FetchLike = (async (input: string | URL | Request, init?: RequestInit) => {
      const urlStr = String(input);
      if (urlStr.includes('/getUpdates')) {
        return new Response(JSON.stringify({ ok: true, result: mockUpdates }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (urlStr.includes('/sendMessage')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { text?: string };
        if (body.text) sentMessages.push(body.text);
        return new Response(JSON.stringify({ ok: true, result: {} }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('{}', { status: 404 });
    }) as FetchLike;

    const llmClient = new LlmClient(config, mockLlmFetch);
    const agent = new TelegramAgentService(llmClient, config, storage, schedule, logger);
    const tgClient = new TelegramClient(config, logger, mockTgFetch);
    const bot = new TelegramBotService(config, tgClient, storage, agent, logger);

    await bot.pollOnce();

    const applyReq = bot.consumeApplyRequest();
    assert.deepEqual(applyReq, { url: targetUrl, mode: 'auto-submit' });
    assert.equal(bot.consumeApplyRequest(), null);
    assert.ok(sentMessages.some((msg) => msg.includes(targetUrl)));
  });

  it('envía resumen de ofertas no postuladas con motivo y enlace y no las repite en corridas siguientes', async () => {
    const sentTexts: string[] = [];
    const mockTgFetch: FetchLike = (async (_input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { text?: string };
      if (body.text) sentTexts.push(body.text);
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
    }) as FetchLike;

    const llmClient = new LlmClient(config, mockTgFetch);
    const agent = new TelegramAgentService(llmClient, config, storage, schedule, logger);
    const tgClient = new TelegramClient(config, logger, mockTgFetch);
    const bot = new TelegramBotService(config, tgClient, storage, agent, logger);

    const sampleNotApplied = [
      {
        jobKey: '4503973285',
        title: 'Senior COBOL Developer',
        company: 'Banco Demo',
        url: 'https://www.linkedin.com/jobs/view/4503973285/',
        reason: 'IA 20/100 — Stack mayoritariamente ajeno al CV',
      },
      {
        jobKey: '4503973286',
        title: 'Backend Engineer',
        company: null,
        url: 'https://www.linkedin.com/jobs/view/4503973286/',
        reason: 'Idioma excluido ("we are looking for")',
      },
    ];

    await bot.notifyRunFinished(
      1,
      { cardsSeen: 10, newJobs: 3, aiFitCount: 1, appliedCount: 1 },
      'finalizada',
      sampleNotApplied,
    );

    assert.equal(sentTexts.length, 2);
    assert.ok(sentTexts[0]?.includes('No postuladas (nuevas): 2'));
    assert.ok(sentTexts[1]?.includes('Resumen de ofertas no postuladas (2)'));
    assert.ok(sentTexts[1]?.includes('Senior COBOL Developer'));
    assert.ok(sentTexts[1]?.includes('IA 20/100 — Stack mayoritariamente ajeno al CV'));
    assert.ok(sentTexts[1]?.includes('https://www.linkedin.com/jobs/view/4503973285/'));
    assert.ok(sentTexts[1]?.includes('https://www.linkedin.com/jobs/view/4503973286/'));

    // Segunda llamada con las mismas ofertas: NO debe volver a informarlas
    sentTexts.length = 0;
    await bot.notifyRunFinished(
      2,
      { cardsSeen: 5, newJobs: 0, aiFitCount: 0, appliedCount: 0 },
      'finalizada',
      sampleNotApplied,
    );
    assert.equal(sentTexts.length, 1);
    assert.ok(!sentTexts[0]?.includes('No postuladas'));
  });
});
