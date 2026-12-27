import { Inject, Injectable } from '@nestjs/common';
import { SqliteService } from './sqlite.service.js';

export type JobStatus =
  | 'new'
  | 'rejected_title'
  | 'rejected_language'
  | 'rejected_ai'
  | 'ai_fit'
  | 'external_fit'
  | 'applied'
  | 'paused_human'
  | 'apply_failed'
  | 'skipped';

export interface JobRecord {
  linkedin_job_id: string;
  url: string;
  title: string;
  company: string | null;
  location: string | null;
  is_easy_apply: number;
  description: string | null;
  search_id: string | null;
  status: JobStatus;
  matched_keyword: string | null;
  reject_reason: string | null;
  ai_fit: number | null;
  ai_score: number | null;
  ai_summary: string | null;
  ai_reasoning_json: string | null;
  ai_policy_hash: string | null;
  reviewed_by: 'auto' | 'human';
  first_seen_at: string;
  last_seen_at: string;
}

export interface UpsertJobInput {
  linkedinJobId: string;
  url: string;
  title: string;
  company?: string | null;
  location?: string | null;
  isEasyApply?: boolean;
  description?: string | null;
  searchId?: string | null;
  status: JobStatus;
  matchedKeyword?: string | null;
  rejectReason?: string | null;
}

export interface SaveAiEvaluationInput {
  linkedinJobId: string;
  fit: boolean;
  score: number;
  summary: string;
  reasoningJson: string;
  policyHash: string;
  status: JobStatus;
}

export interface CachedAnswer {
  normalized_label: string;
  field_type: string;
  answer_value: string;
  confirmed_by_human: number;
  updated_at: string;
}

/**
 * Repositorio de acceso a datos SQLite.
 * Centraliza todas las lecturas/escrituras parametrizadas para ofertas,
 * postulaciones, caché de respuestas, corridas, eventos y estado clave-valor.
 */
@Injectable()
export class StorageRepository {
  constructor(@Inject(SqliteService) private readonly sqlite: SqliteService) {}

  /** Busca una oferta por su ID numérico canónico de LinkedIn. */
  findJobById(linkedinJobId: string): JobRecord | undefined {
    return this.sqlite.db
      .prepare('SELECT * FROM jobs WHERE linkedin_job_id = ?')
      .get(linkedinJobId) as JobRecord | undefined;
  }

  /**
   * Inserta o actualiza una oferta preservando cualquier estado ya revisado
   * manualmente por el usuario o ya postulado.
   */
  upsertJob(input: UpsertJobInput): void {
    const now = new Date().toISOString();
    const existing = this.findJobById(input.linkedinJobId);

    if (!existing) {
      this.sqlite.db
        .prepare(
          `INSERT INTO jobs (
            linkedin_job_id, url, title, company, location, is_easy_apply,
            description, search_id, status, matched_keyword, reject_reason,
            first_seen_at, last_seen_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.linkedinJobId,
          input.url,
          input.title,
          input.company ?? null,
          input.location ?? null,
          input.isEasyApply ? 1 : 0,
          input.description ?? null,
          input.searchId ?? null,
          input.status,
          input.matchedKeyword ?? null,
          input.rejectReason ?? null,
          now,
          now,
        );
      return;
    }

    // Nunca pisar una revisión manual previa ni un estado terminal como applied
    const preserveStatus = existing.reviewed_by === 'human' || existing.status === 'applied';
    this.sqlite.db
      .prepare(
        `UPDATE jobs SET
          url = ?,
          title = ?,
          company = COALESCE(?, company),
          location = COALESCE(?, location),
          is_easy_apply = COALESCE(?, is_easy_apply),
          description = COALESCE(?, description),
          status = ?,
          matched_keyword = COALESCE(?, matched_keyword),
          reject_reason = COALESCE(?, reject_reason),
          last_seen_at = ?
        WHERE linkedin_job_id = ?`,
      )
      .run(
        input.url,
        input.title,
        input.company ?? null,
        input.location ?? null,
        input.isEasyApply === undefined ? null : input.isEasyApply ? 1 : 0,
        input.description ?? null,
        preserveStatus ? existing.status : input.status,
        input.matchedKeyword ?? null,
        input.rejectReason ?? null,
        now,
        input.linkedinJobId,
      );
  }

  saveAiEvaluation(input: SaveAiEvaluationInput): void {
    const existing = this.findJobById(input.linkedinJobId);
    if (!existing || existing.reviewed_by === 'human' || existing.status === 'applied') {
      return;
    }
    this.sqlite.db
      .prepare(
        `UPDATE jobs SET
          ai_fit = ?,
          ai_score = ?,
          ai_summary = ?,
          ai_reasoning_json = ?,
          ai_policy_hash = ?,
          status = ?,
          last_seen_at = ?
        WHERE linkedin_job_id = ?`,
      )
      .run(
        input.fit ? 1 : 0,
        input.score,
        input.summary,
        input.reasoningJson,
        input.policyHash,
        input.status,
        new Date().toISOString(),
        input.linkedinJobId,
      );
  }

  updateJobStatus(linkedinJobId: string, status: JobStatus, reviewedBy?: 'auto' | 'human'): void {
    this.sqlite.db
      .prepare(
        `UPDATE jobs SET
          status = ?,
          reviewed_by = COALESCE(?, reviewed_by),
          last_seen_at = ?
        WHERE linkedin_job_id = ?`,
      )
      .run(status, reviewedBy ?? null, new Date().toISOString(), linkedinJobId);
  }

  // --- Keywords ---
  getKeywords(type: 'positive' | 'negative' | 'language'): string[] {
    const keywordRows = this.sqlite.db
      .prepare('SELECT value FROM keywords WHERE type = ? ORDER BY value ASC')
      .all(type) as Array<{ value: string }>;
    return keywordRows.map((row) => row.value);
  }

  // --- Runs ---
  createRun(applyMode: string): number {
    const result = this.sqlite.db
      .prepare('INSERT INTO search_runs (started_at, apply_mode, status) VALUES (?, ?, ?)')
      .run(new Date().toISOString(), applyMode, 'running');
    return Number(result.lastInsertRowid);
  }

  finishRun(
    runId: number,
    status: string,
    stats: { cardsSeen: number; newJobs: number; aiFitCount: number; appliedCount: number },
    error?: { code: string; message: string },
  ): void {
    this.sqlite.db
      .prepare(
        `UPDATE search_runs SET
          finished_at = ?,
          status = ?,
          cards_seen = ?,
          new_jobs = ?,
          ai_fit_count = ?,
          applied_count = ?,
          error_code = ?,
          error_message = ?
        WHERE id = ?`,
      )
      .run(
        new Date().toISOString(),
        status,
        stats.cardsSeen,
        stats.newJobs,
        stats.aiFitCount,
        stats.appliedCount,
        error?.code ?? null,
        error?.message ?? null,
        runId,
      );
  }

  // --- Applications & Answers ---
  createApplication(linkedinJobId: string, runId: number | null, mode: string): number {
    const now = new Date().toISOString();
    const result = this.sqlite.db
      .prepare(
        `INSERT INTO applications (linkedin_job_id, run_id, mode, status, created_at, updated_at)
         VALUES (?, ?, ?, 'in_progress', ?, ?)`,
      )
      .run(linkedinJobId, runId, mode, now, now);
    return Number(result.lastInsertRowid);
  }

  updateApplication(
    applicationId: number,
    status: string,
    stepsCompleted: number,
    error?: { code: string; message: string },
  ): void {
    this.sqlite.db
      .prepare(
        `UPDATE applications SET
          status = ?,
          steps_completed = ?,
          error_code = ?,
          error_message = ?,
          updated_at = ?
        WHERE id = ?`,
      )
      .run(
        status,
        stepsCompleted,
        error?.code ?? null,
        error?.message ?? null,
        new Date().toISOString(),
        applicationId,
      );
  }

  recordApplicationAnswer(input: {
    applicationId: number;
    stepIndex: number;
    fieldKey: string;
    fieldLabel: string;
    fieldType: string;
    answerValue: string;
    confidence: string;
    reasoning: string;
    source: 'ai' | 'cache' | 'human';
  }): void {
    this.sqlite.db
      .prepare(
        `INSERT INTO application_answers (
          application_id, step_index, field_key, field_label, field_type,
          answer_value, confidence, reasoning, source, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.applicationId,
        input.stepIndex,
        input.fieldKey,
        input.fieldLabel,
        input.fieldType,
        input.answerValue,
        input.confidence,
        input.reasoning,
        input.source,
        new Date().toISOString(),
      );
  }

  countSubmittedApplicationsToday(): number {
    const todayPrefix = new Date().toISOString().slice(0, 10);
    const row = this.sqlite.db
      .prepare(
        `SELECT COUNT(*) as total FROM applications
         WHERE status = 'submitted' AND created_at LIKE ?`,
      )
      .get(`${todayPrefix}%`) as { total: number } | undefined;
    return row?.total ?? 0;
  }

  // --- Answer Cache ---
  getCachedAnswer(normalizedLabel: string): CachedAnswer | undefined {
    return this.sqlite.db
      .prepare('SELECT * FROM answer_cache WHERE normalized_label = ?')
      .get(normalizedLabel) as CachedAnswer | undefined;
  }

  saveCachedAnswer(
    normalizedLabel: string,
    fieldType: string,
    answerValue: string,
    confirmedByHuman: boolean,
  ): void {
    this.sqlite.db
      .prepare(
        `INSERT INTO answer_cache (normalized_label, field_type, answer_value, confirmed_by_human, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(normalized_label) DO UPDATE SET
           field_type = excluded.field_type,
           answer_value = excluded.answer_value,
           confirmed_by_human = excluded.confirmed_by_human,
           updated_at = excluded.updated_at`,
      )
      .run(
        normalizedLabel,
        fieldType,
        answerValue,
        confirmedByHuman ? 1 : 0,
        new Date().toISOString(),
      );
  }

  // --- Memoria persistente de datos extra del candidato (aprendidos por Telegram o editados) ---
  listCandidateFacts(): Array<{ factKey: string; factValue: string; source: string; updatedAt: string }> {
    const rows = this.sqlite.db
      .prepare(
        `SELECT fact_key, fact_value, source, updated_at
         FROM candidate_memory
         ORDER BY updated_at DESC`,
      )
      .all() as Array<{
      fact_key: string;
      fact_value: string;
      source: string;
      updated_at: string;
    }>;
    return rows.map((row) => ({
      factKey: row.fact_key,
      factValue: row.fact_value,
      source: row.source,
      updatedAt: row.updated_at,
    }));
  }

  upsertCandidateFact(
    rawKey: string,
    rawValue: string,
    source: 'telegram' | 'console' | 'manual' = 'telegram',
  ): { factKey: string; factValue: string } {
    const factKey = rawKey.trim().toLowerCase().replace(/\s+/g, ' ');
    const factValue = rawValue.trim();
    this.sqlite.db
      .prepare(
        `INSERT INTO candidate_memory (fact_key, fact_value, source, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(fact_key) DO UPDATE SET
           fact_value = excluded.fact_value,
           source = excluded.source,
           updated_at = excluded.updated_at`,
      )
      .run(factKey, factValue, source, new Date().toISOString());
    return { factKey, factValue };
  }

  deleteCandidateFact(rawKey: string): boolean {
    const normalized = rawKey.trim().toLowerCase().replace(/\s+/g, ' ');
    const res = this.sqlite.db
      .prepare('DELETE FROM candidate_memory WHERE LOWER(fact_key) = ?')
      .run(normalized);
    return Number(res.changes ?? 0) > 0;
  }

  /** Indica si ya se notificó al usuario el motivo por el cual no se postuló a esta oferta. */
  hasNotifiedNotApplied(jobKey: string): boolean {
    const row = this.sqlite.db
      .prepare('SELECT 1 AS found FROM notified_not_applied WHERE job_key = ?')
      .get(jobKey) as { found: number } | undefined;
    return row !== undefined;
  }

  /** Registra las ofertas ya informadas en el resumen de no postuladas para no repetirlas. */
  markNotifiedNotApplied(entries: ReadonlyArray<{ jobKey: string; reason: string }>): void {
    if (entries.length === 0) return;
    const now = new Date().toISOString();
    const stmt = this.sqlite.db.prepare(
      `INSERT INTO notified_not_applied (job_key, reason, notified_at)
       VALUES (?, ?, ?)
       ON CONFLICT(job_key) DO UPDATE SET
         reason = excluded.reason,
         notified_at = excluded.notified_at`,
    );
    for (const entry of entries) {
      stmt.run(entry.jobKey, entry.reason, now);
    }
  }

  // --- Events ---
  logEvent(level: 'info' | 'warn' | 'error', message: string, code?: string, runId?: number): void {
    this.sqlite.db
      .prepare(
        'INSERT INTO events (run_id, level, code, message, created_at) VALUES (?, ?, ?, ?, ?)',
      )
      .run(runId ?? null, level, code ?? null, message, new Date().toISOString());
  }

  // --- Key-Value State (ej. offset de Telegram) ---
  getState(key: string): string | undefined {
    const row = this.sqlite.db
      .prepare('SELECT value FROM kv_state WHERE key = ?')
      .get(key) as { value: string } | undefined;
    return row?.value;
  }

  setState(key: string, value: string): void {
    this.sqlite.db
      .prepare(
        `INSERT INTO kv_state (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(key, value, new Date().toISOString());
  }

  // --- Stats ---
  getStats(): {
    jobsByStatus: Record<string, number>;
    appliedToday: number;
    recentRuns: Array<Record<string, unknown>>;
    recentErrors: Array<Record<string, unknown>>;
  } {
    const statusRows = this.sqlite.db
      .prepare('SELECT status, COUNT(*) as total FROM jobs GROUP BY status')
      .all() as Array<{ status: string; total: number }>;

    const jobsByStatus: Record<string, number> = {};
    for (const row of statusRows) {
      jobsByStatus[row.status] = row.total;
    }

    const recentRuns = this.sqlite.db
      .prepare('SELECT * FROM search_runs ORDER BY id DESC LIMIT 5')
      .all() as Array<Record<string, unknown>>;

    const recentErrors = this.sqlite.db
      .prepare("SELECT * FROM events WHERE level = 'error' ORDER BY id DESC LIMIT 10")
      .all() as Array<Record<string, unknown>>;

    return {
      jobsByStatus,
      appliedToday: this.countSubmittedApplicationsToday(),
      recentRuns,
      recentErrors,
    };
  }
}
