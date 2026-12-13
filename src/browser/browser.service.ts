import { Inject, Injectable, OnApplicationShutdown } from '@nestjs/common';
import { mkdirSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { BrowserContext, chromium, Page } from 'playwright';
import { ConfigService } from '../common/config.service.js';
import { ConsoleLoggerService } from '../common/logger.js';

/**
 * Administra el ciclo de vida del navegador Chromium con perfil persistente.
 * - Mantiene cookies y sesión de LinkedIn en .data/browser-profile.
 * - Usa el stack de red nativo de Chromium (sin interceptores TLS invasivos).
 * - Cierra siempre el contexto al apagar la aplicación (evita procesos zombis).
 */
@Injectable()
export class BrowserService implements OnApplicationShutdown {
  private context: BrowserContext | null = null;
  private page: Page | null = null;

  constructor(
    @Inject(ConfigService) private readonly config: ConfigService,
    @Inject(ConsoleLoggerService) private readonly logger: ConsoleLoggerService,
  ) {}

  /**
   * Abre (o reutiliza) la pestaña principal del perfil persistente de Chromium.
   */
  async open(options: { forceVisible?: boolean } = {}): Promise<Page> {
    if (this.context && this.page && !this.page.isClosed()) {
      return this.page;
    }

    const profileDir = this.config.browserProfileDir;
    mkdirSync(profileDir, { recursive: true });

    // Limpiar locks huérfanos de Chromium (crítico en Docker/Dokploy tras Stop o Redeploy con cambio de hostname)
    for (const lockFile of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) {
      try {
        rmSync(resolve(profileDir, lockFile), { force: true });
      } catch {
        // Ignorar si no existe o ya fue liberado
      }
    }

    const headless = options.forceVisible ? false : this.config.env.HEADLESS;
    this.logger.info(
      'Browser',
      `Iniciando Chromium persistente (headless=${headless}) en ${profileDir}`,
    );

    this.context = await chromium.launchPersistentContext(profileDir, {
      headless,
      viewport: null,
      args: [
        '--start-maximized',
        '--disable-blink-features=AutomationControlled',
        '--disable-gpu',
        '--disable-extensions',
        '--disable-background-networking',
        '--disable-default-apps',
        '--disable-sync',
        '--metrics-recording-only',
        '--no-first-run',
        '--renderer-process-limit=2',
      ],
    });

    // Shim preventivo: tsx (esbuild keepNames) inyecta __name() al serializar funciones en page.evaluate()
    await this.context.addInitScript('window.__name = window.__name || ((fn) => fn);');

    const existingPages = this.context.pages();
    this.page = existingPages[0] ?? (await this.context.newPage());
    return this.page;
  }

  /**
   * Pausa aleatoria (jitter) entre acciones para simular ritmo humano y reducir riesgo anti-bot.
   */
  async humanDelay(minMs?: number, maxMs?: number): Promise<void> {
    const minDelay = minMs ?? this.config.env.MIN_ACTION_DELAY_MS;
    const maxDelay = maxMs ?? this.config.env.MAX_ACTION_DELAY_MS;
    const randomDelayMs = Math.floor(minDelay + Math.random() * Math.max(1, maxDelay - minDelay));
    await new Promise((resolvePromise) => setTimeout(resolvePromise, randomDelayMs));
  }

  /**
   * Cierra el contexto del navegador liberando el perfil local.
   */
  async close(): Promise<void> {
    if (this.context) {
      this.logger.info('Browser', 'Cerrando Chromium de forma limpia...');
      try {
        await this.context.close();
      } catch {
        // El navegador ya pudo haberse cerrado manualmente
      }
      this.context = null;
      this.page = null;
    }
  }

  async onApplicationShutdown(): Promise<void> {
    await this.close();
  }
}
