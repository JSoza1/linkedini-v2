/**
 * Test Unitario + Integración — Carga segura de archivos privados (ConfigService + TelegramBotService)
 *
 * Verifica la lista blanca de archivos permitidos, la protección contra path traversal,
 * la validación estricta con Zod y firma mágica PDF, el sanitizado de tokens de Telegram
 * y la recepción segura de adjuntos únicamente desde el chat autorizado.
 */
import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LlmClient } from '../src/ai/llm.client.js';
import { ConfigService } from '../src/common/config.service.js';
import { sanitizeMessage } from '../src/common/errors.js';
import { ConsoleLoggerService } from '../src/common/logger.js';
import { SqliteService } from '../src/storage/sqlite.service.js';
import { StorageRepository } from '../src/storage/storage.repository.js';
import { TelegramAgentService } from '../src/telegram/telegram-agent.service.js';
import { TelegramBotService } from '../src/telegram/telegram-bot.service.js';
import { FetchLike, TelegramClient } from '../src/telegram/telegram.client.js';
import { TelegramScheduleService } from '../src/telegram/telegram-schedule.service.js';

const VALID_PROFILE_JSON = JSON.stringify({
  fullName: 'Persona Demo',
  email: 'persona@example.com',
  phone: '+54 11 0000-0000',
  city: 'Buenos Aires',
  country: 'Argentina',
  cvPdfPath: 'cv.pdf',
  yearsOfExperienceTotal: 3,
  experienceByTech: { typescript: 3, nodejs: 3 },
  englishLevel: 'Intermedio',
  salaryExpectations: {
    ARS: { min: 2000000, desired: 2400000, period: 'monthly' },
    USD: { min: 1200, desired: 1500, period: 'monthly' },
    EUR: { min: 1200, desired: 1500, period: 'monthly' },
  },
  noticePeriodDays: 0,
  workAuthorization: 'Autorizado legalmente para trabajar sin visa',
  preferredWorkModes: ['remote', 'hybrid'],
  willingToRelocate: false,
  decisionRules: { minAiScore: 65, dealBreakers: [], mustMatch: ['Full Stack'] },
});

const VALID_SEARCHES_JSON = JSON.stringify({
  searches: [
    {
      id: 'dev-remoto',
      name: 'Desarrollador Remoto',
      url: 'https://www.linkedin.com/jobs/search-results/?keywords=desarrollador',
      enabled: true,
      maxPages: 5,
      onlyEasyApply: true,
    },
  ],
});

const VALID_KEYWORDS_JSON = JSON.stringify({
  positive: ['typescript', 'nodejs'],
  negative: ['cobol'],
  language: ['must have'],
});

const VALID_CV_MD =
  '# Persona Demo\nIngeniero de software con experiencia en TypeScript, Node.js, NestJS, React y SQL.';

describe('Seguridad y carga de archivos privados (private/)', () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'linkedini-private-'));
  const config = new ConfigService(tempRoot, {
    PRIVATE_DIR: 'private',
    LLM_BASE_URL: 'https://integrate.api.nvidia.com/v1',
    LLM_API_KEY: 'nvapi-test',
    TELEGRAM_BOT_TOKEN: '123456789:AAFakeTelegramBotToken_123',
    TELEGRAM_CHAT_ID: '555111',
  });

  const sqlite = new SqliteService(config, ':memory:');
  const storage = new StorageRepository(sqlite);
  const schedule = new TelegramScheduleService(config, storage);
  const logger = new ConsoleLoggerService();

  after(() => {
    sqlite.onApplicationShutdown();
    rmSync(tempRoot, { recursive: true, force: true });
  });

  it('enmascara tokens de Telegram Bot API además de API keys en sanitizeMessage', () => {
    const raw =
      'Error en https://api.telegram.org/file/bot123456789:AAFakeSecret_XYZ/documents/cv.pdf con nvapi-secret123';
    const sanitized = sanitizeMessage(raw);
    assert.ok(!sanitized.includes('AAFakeSecret_XYZ'));
    assert.ok(!sanitized.includes('nvapi-secret123'));
    assert.ok(sanitized.includes('bot[REDACTED]'));
    assert.ok(sanitized.includes('nvapi-[REDACTED]'));
  });

  it('bloquea path traversal, extensiones no permitidas, PDFs falsos y JSON inválido', () => {
    assert.throws(
      () => config.saveValidatedPrivateFile('../.env', Buffer.from('LLM_API_KEY=hack')),
      /seguridad/i,
    );
    assert.throws(
      () => config.saveValidatedPrivateFile('script.sh', Buffer.from('#!/bin/bash\nrm -rf /')),
      /no permitido/i,
    );
    assert.throws(
      () => config.saveValidatedPrivateFile('cv.pdf', Buffer.from('esto no es un pdf real')),
      /encabezado PDF/i,
    );
    assert.throws(
      () => config.saveValidatedPrivateFile('profile.json', Buffer.from('{"fullName": 123}')),
      /profile\.json inválido/i,
    );
    assert.throws(
      () => config.saveValidatedPrivateFile('cv.md', Buffer.from('muy corto')),
      /demasiado corto/i,
    );
  });

  it('recibe archivos adjuntos solo del chat autorizado vía Telegram y completa el estado ready', async () => {
    const sentMessages: string[] = [];
    const filePayloadByPath: Record<string, Buffer> = {
      'docs/cv.md': Buffer.from(VALID_CV_MD, 'utf-8'),
      'docs/profile.json': Buffer.from(VALID_PROFILE_JSON, 'utf-8'),
      'docs/searches.json': Buffer.from(VALID_SEARCHES_JSON, 'utf-8'),
      'docs/keywords.json': Buffer.from(VALID_KEYWORDS_JSON, 'utf-8'),
      'docs/cv.pdf': Buffer.from('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF', 'ascii'),
    };

    const fileIdToRemotePath: Record<string, string> = {
      f_cv: 'docs/cv.md',
      f_profile: 'docs/profile.json',
      f_searches: 'docs/searches.json',
      f_keywords: 'docs/keywords.json',
      f_pdf: 'docs/cv.pdf',
    };

    // Estado inicial: faltan los 4 archivos obligatorios
    const beforeStatus = config.getPrivateFilesStatus();
    assert.equal(beforeStatus.ready, false);
    assert.equal(beforeStatus.missingRequired.length, 4);

    const mockUpdates = [
      // Adjunto desde un chat NO autorizado -> debe ignorarse por completo
      {
        update_id: 500,
        message: {
          message_id: 1,
          chat: { id: 999888 },
          document: { file_id: 'f_cv', file_name: 'cv.md' },
        },
      },
      // Intento de subir texto antes de tener archivos obligatorios -> avisa que aún faltan
      {
        update_id: 501,
        message: { message_id: 2, chat: { id: 555111 }, text: 'iniciar' },
      },
      // Carga progresiva de los 4 archivos obligatorios + PDF opcional desde el chat autorizado
      {
        update_id: 502,
        message: {
          message_id: 3,
          chat: { id: 555111 },
          document: { file_id: 'f_cv', file_name: 'cv.md' },
        },
      },
      {
        update_id: 503,
        message: {
          message_id: 4,
          chat: { id: 555111 },
          document: { file_id: 'f_profile', file_name: 'profile.json' },
        },
      },
      {
        update_id: 504,
        message: {
          message_id: 5,
          chat: { id: 555111 },
          document: { file_id: 'f_searches', file_name: 'searches.json' },
        },
      },
      {
        update_id: 505,
        message: {
          message_id: 6,
          chat: { id: 555111 },
          document: { file_id: 'f_keywords', file_name: 'keywords.json' },
        },
      },
      {
        update_id: 506,
        message: {
          message_id: 7,
          chat: { id: 555111 },
          document: { file_id: 'f_pdf', file_name: 'cv.pdf' },
        },
      },
    ];

    const mockTelegramFetch: FetchLike = (async (inputUrl: string | URL | Request, init?: RequestInit) => {
      const urlText = String(inputUrl);

      if (urlText.includes('/getUpdates')) {
        return new Response(JSON.stringify({ ok: true, result: mockUpdates }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (urlText.includes('/sendMessage')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { text: string };
        sentMessages.push(body.text);
        return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (urlText.includes('/getFile')) {
        const parsedUrl = new URL(urlText);
        const requestedFileId = parsedUrl.searchParams.get('file_id') ?? '';
        const remotePath = fileIdToRemotePath[requestedFileId];
        return new Response(JSON.stringify({ ok: true, result: { file_path: remotePath } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (urlText.includes('/file/bot')) {
        const matchedEntry = Object.entries(filePayloadByPath).find(([pathKey]) =>
          urlText.endsWith(pathKey),
        );
        return new Response(new Uint8Array(matchedEntry?.[1] ?? Buffer.alloc(0)), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    }) as FetchLike;

    const telegramClient = new TelegramClient(config, logger, mockTelegramFetch);
    const llmClient = new LlmClient(config);
    const agent = new TelegramAgentService(llmClient, config, storage, schedule, logger);
    const bot = new TelegramBotService(config, telegramClient, storage, agent, logger);

    const processed = await bot.pollOnce();
    assert.equal(processed, 6); // 1 ignorado (chat 999888) + 1 aviso "iniciar" + 5 archivos

    // Verificar que el estado ahora está completo y los archivos existen en disco
    const afterStatus = config.getPrivateFilesStatus();
    assert.equal(afterStatus.ready, true);
    assert.equal(afterStatus.missingRequired.length, 0);
    assert.equal(afterStatus.hasOptionalPdf, true);
    assert.equal(existsSync(join(tempRoot, 'private', 'cv.md')), true);
    assert.equal(existsSync(join(tempRoot, 'private', 'cv.pdf')), true);
    assert.ok(readFileSync(join(tempRoot, 'private', 'cv.md'), 'utf-8').includes('Persona Demo'));

    // Verificar que el primer "iniciar" fue bloqueado y el último archivo confirmó configuración completa
    assert.ok((sentMessages[0] ?? '').includes('faltan archivos'));
    assert.ok(sentMessages.some((msg) => msg.includes('Configuración privada completa')));
  });
});
