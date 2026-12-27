import { Inject, Injectable, OnApplicationShutdown, Optional } from '@nestjs/common';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ConfigService } from '../common/config.service.js';
import { DEFAULT_LANGUAGE_KEYWORDS, DEFAULT_NEGATIVE_KEYWORDS, DEFAULT_POSITIVE_KEYWORDS } from './default-keywords.js';

/**
 * Administra la conexión SQLite nativa (node:sqlite) en modo WAL.
 * Ejecuta las migraciones de esquema al arrancar y cierra la base de datos
 * de forma segura durante el shutdown de NestJS.
 */
@Injectable()
export class SqliteService implements OnApplicationShutdown {
  public readonly db: DatabaseSync;

  constructor(
    @Inject(ConfigService) config: ConfigService,
    @Optional() customPath?: string,
  ) {
    const dbPath = customPath ?? config.dbPath;
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    // WAL permite lecturas concurrentes y mayor resiliencia ante cierres inesperados
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.migrate();
    this.seedDefaultKeywords();
  }

  /**
   * Crea las tablas e índices principales si todavía no existen.
   */
  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS search_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        apply_mode TEXT NOT NULL,
        status TEXT NOT NULL,
        cards_seen INTEGER NOT NULL DEFAULT 0,
        new_jobs INTEGER NOT NULL DEFAULT 0,
        ai_fit_count INTEGER NOT NULL DEFAULT 0,
        applied_count INTEGER NOT NULL DEFAULT 0,
        error_code TEXT,
        error_message TEXT
      );

      CREATE TABLE IF NOT EXISTS jobs (
        linkedin_job_id TEXT PRIMARY KEY,
        url TEXT NOT NULL,
        title TEXT NOT NULL,
        company TEXT,
        location TEXT,
        is_easy_apply INTEGER NOT NULL DEFAULT 0,
        description TEXT,
        search_id TEXT,
        status TEXT NOT NULL,
        matched_keyword TEXT,
        reject_reason TEXT,
        ai_fit INTEGER,
        ai_score INTEGER,
        ai_summary TEXT,
        ai_reasoning_json TEXT,
        ai_policy_hash TEXT,
        reviewed_by TEXT NOT NULL DEFAULT 'auto',
        first_seen_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs(status);

      CREATE TABLE IF NOT EXISTS applications (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        linkedin_job_id TEXT NOT NULL REFERENCES jobs(linkedin_job_id) ON DELETE CASCADE,
        run_id INTEGER REFERENCES search_runs(id) ON DELETE SET NULL,
        mode TEXT NOT NULL,
        status TEXT NOT NULL,
        steps_completed INTEGER NOT NULL DEFAULT 0,
        error_code TEXT,
        error_message TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_applications_job ON applications(linkedin_job_id);
      CREATE INDEX IF NOT EXISTS idx_applications_created ON applications(created_at);

      CREATE TABLE IF NOT EXISTS application_answers (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        application_id INTEGER NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
        step_index INTEGER NOT NULL,
        field_key TEXT NOT NULL,
        field_label TEXT NOT NULL,
        field_type TEXT NOT NULL,
        answer_value TEXT NOT NULL,
        confidence TEXT NOT NULL,
        reasoning TEXT,
        source TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS answer_cache (
        normalized_label TEXT PRIMARY KEY,
        field_type TEXT NOT NULL,
        answer_value TEXT NOT NULL,
        confirmed_by_human INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS keywords (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        type TEXT NOT NULL CHECK(type IN ('positive', 'negative', 'language')),
        value TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(type, value)
      );

      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id INTEGER REFERENCES search_runs(id) ON DELETE SET NULL,
        level TEXT NOT NULL,
        code TEXT,
        message TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS kv_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS candidate_memory (
        fact_key TEXT PRIMARY KEY,
        fact_value TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT 'telegram',
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS notified_not_applied (
        job_key TEXT PRIMARY KEY,
        reason TEXT NOT NULL,
        notified_at TEXT NOT NULL
      );
    `);
  }

  /**
   * Siembra la tabla keywords la primera vez (en ejecución real las listas se leen de private/keywords.json).
   */
  private seedDefaultKeywords(): void {
    const row = this.db.prepare('SELECT COUNT(*) as total FROM keywords').get() as
      | { total: number }
      | undefined;
    if ((row?.total ?? 0) > 0) {
      return;
    }

    const insert = this.db.prepare(
      'INSERT OR IGNORE INTO keywords (type, value, created_at) VALUES (?, ?, ?)',
    );
    const now = new Date().toISOString();

    const insertList = (type: 'positive' | 'negative' | 'language', items: readonly string[]) => {
      for (const item of items) {
        const normalized = item.trim().toLowerCase();
        if (normalized) {
          insert.run(type, normalized, now);
        }
      }
    };

    insertList('positive', DEFAULT_POSITIVE_KEYWORDS);
    insertList('negative', DEFAULT_NEGATIVE_KEYWORDS);
    insertList('language', DEFAULT_LANGUAGE_KEYWORDS);
  }

  onApplicationShutdown(): void {
    try {
      this.db.close();
    } catch {
      // Ignore if already closed
    }
  }
}
