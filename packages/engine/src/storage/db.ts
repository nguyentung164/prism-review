import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import type {
  AiBudgetSettings,
  AiBudgetStatusResponse,
  AiUsageLogEntry,
  BatchCheckpoint,
  BatchFindingUpdateItem,
  BatchFindingUpdateResponse,
  CompilerCheckSummary,
  Finding,
  FindingCategory,
  FindingDecision,
  FindingSeverity,
  RepoDNA,
  ReviewRun,
  ReviewRunSummary,
  RulePrecisionStats
} from '@prism/shared';
import {
  buildBudgetAlerts,
  createDefaultAiBudgetSettings,
  normalizeAiBudgetSettings
} from '../ai/pricing.js';

export interface CachedAiUnitEntry {
  cacheKey: string;
  repoPath: string;
  unitName: string;
  provider: 'claude-cli' | 'codex-cli';
  model: string;
  findings: Finding[];
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  createdAt: string;
}

export interface FindingPatch {
  decision?: FindingDecision;
  editedMessage?: string;
  suppressionId?: string | null;
}

interface DecisionRow {
  finding_id: string;
  decision: string;
  edited_message: string | null;
  suppression_id?: string | null;
}

export interface StoredDecisionOverride {
  decision: FindingDecision;
  editedMessage?: string;
  suppressionId?: string;
}

interface CachedRunMeta {
  status: ReviewRun['status'];
  completedAt: string | null;
  totalFindings: number;
  findings: Finding[];
  findingsById: Map<string, Finding>;
  reviewableUnits: number;
}

interface PreparedStatements {
  upsertRun: StatementSync;
  clearDecisionsForRun: StatementSync;
  upsertDecision: StatementSync;
  updateDecisionSuppressionId: StatementSync;
  deleteDecision: StatementSync;
  getDecision: StatementSync;
  getDecisionsForRun: StatementSync;
  getRunRepoPath: StatementSync;
  getRunStatus: StatementSync;
  getRunHeader: StatementSync;
  getRunData: StatementSync;
  updateRunSummary: StatementSync;
  updateRunDataAndSummary: StatementSync;
  listRunsByRepo: StatementSync;
  listRunsAll: StatementSync;
  backfillDecision: StatementSync;
  getLegacyNullDecisionRunIds: StatementSync;
  updateDecisionTelemetry: StatementSync;
  getRulePrecisionStatsByRepo: StatementSync;
  getCompletedRunsByRepo: StatementSync;
  deleteRun: StatementSync;
  deleteCheckpointsForRun: StatementSync;
  deleteManualFindingsForRun: StatementSync;
  insertManualFinding: StatementSync;
  deleteManualFinding: StatementSync;
  getManualFindingsForRun: StatementSync;
  getManualFindingIdsForRun: StatementSync;
  saveCheckpoint: StatementSync;
  getCheckpoints: StatementSync;
  saveRepoDNA: StatementSync;
  getRepoDNA: StatementSync;
  getAiUnitCache: StatementSync;
  saveAiUnitCache: StatementSync;
  clearAiUnitCache: StatementSync;
  countAiUnitCache: StatementSync;
  insertAiUsageLog: StatementSync;
  getAiUsageRecent: StatementSync;
  getAiUsageRecentLive: StatementSync;
  getAiUsageRecentCachedGrouped: StatementSync;
  getAiUsageSummaryInRange: StatementSync;
  getAiUsageAllSaved: StatementSync;
  deleteAiUsageInRange: StatementSync;
  deleteAllAiUsage: StatementSync;
  getAiBudgetSettings: StatementSync;
  saveAiBudgetSettings: StatementSync;
}

const MAX_CACHED_RUN_META = 16;

function canonicalizeRepoPathBestEffort(rawPath: string): string {
  try {
    return fs.realpathSync(rawPath);
  } catch {
    if (!path.isAbsolute(rawPath)) {
      return rawPath;
    }
    // Walk up to nearest existing ancestor so macOS symlink prefixes (/tmp -> /private/tmp,
    // /var -> /private/var) still resolve consistently even if the leaf directory doesn't exist yet.
    const tail: string[] = [];
    let cursor = rawPath;
    while (cursor !== path.dirname(cursor)) {
      tail.unshift(path.basename(cursor));
      cursor = path.dirname(cursor);
      try {
        const ancestorReal = fs.realpathSync(cursor);
        return path.join(ancestorReal, ...tail);
      } catch {
        // continue walking up
      }
    }
    return rawPath;
  }
}

function normalizeRepoPath(repoPath: string): string {
  if (!repoPath) return repoPath;
  return canonicalizeRepoPathBestEffort(path.resolve(repoPath));
}

function safeNonNegInt(value: unknown): number {
  const num = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(num) ? Math.max(0, Math.round(num)) : 0;
}

function safeNonNegUsd(value: unknown): number {
  const num = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(num) ? Number(Math.max(0, num).toFixed(6)) : 0;
}

export function resolveDefaultDbPath(): string {
  if (process.env.PRISM_DB_PATH && process.env.PRISM_DB_PATH.trim().length > 0) {
    return process.env.PRISM_DB_PATH.trim();
  }
  return path.join(os.homedir(), '.prism-review', 'prism.db');
}

function stripNewContentDefensively(run: ReviewRun): ReviewRun {
  if (!run.units || run.units.length === 0) return run;
  let hadAny = false;
  for (const unit of run.units) {
    for (const file of unit.files) {
      if (file.newContent !== undefined) {
        hadAny = true;
        break;
      }
    }
    if (hadAny) break;
  }
  if (!hadAny) return run;

  return {
    ...run,
    units: run.units.map((unit) => ({
      ...unit,
      files: unit.files.map((file) => {
        if (file.newContent === undefined) return file;
        const { newContent: _omit, ...rest } = file;
        return rest;
      })
    }))
  };
}

function buildRunSummaryProjection(run: ReviewRun): ReviewRun {
  const compilerSummary = run.compilerCheck && { ...run.compilerCheck };
  if (compilerSummary) delete compilerSummary.diagnostics;
  return {
    id: run.id,
    repoPath: run.repoPath,
    repoName: run.repoName,
    pr: run.pr,
    provider: run.provider,
    ...(run.claudeModel !== undefined ? { claudeModel: run.claudeModel } : {}),
    ...(run.codexModel !== undefined ? { codexModel: run.codexModel } : {}),
    status: run.status,
    startedAt: run.startedAt,
    ...(run.completedAt !== undefined ? { completedAt: run.completedAt } : {}),
    summary: run.summary,
    units: [],
    clusters: [],
    findings: [],
    consistencyMetrics: [],
    duplicates: [],
    checkpoints: [],
    ...(run.previousRunId !== undefined ? { previousRunId: run.previousRunId } : {}),
    ...(run.headCommitSha !== undefined ? { headCommitSha: run.headCommitSha } : {}),
    ...(run.reviewCompletion ? { reviewCompletion: run.reviewCompletion } : {}),
    ...(run.deltaSummary !== undefined ? { deltaSummary: run.deltaSummary } : {}),
    ...(compilerSummary ? { compilerCheck: compilerSummary } : {}),
    ...(run.aiUsage !== undefined ? { aiUsage: run.aiUsage } : {}),
    ...(run.isolatedWorkspace !== undefined ? { isolatedWorkspace: run.isolatedWorkspace } : {}),
    ...(run.error !== undefined ? { error: run.error } : {})
  };
}

function getLocalPeriodBounds(now: Date = new Date()): {
  monthKey: string;
  dayKey: string;
  monthStartUtc: string;
  monthEndUtc: string;
  dayStartUtc: string;
  dayEndUtc: string;
} {
  const y = now.getFullYear();
  const m = now.getMonth();
  const d = now.getDate();
  const monthKey = `${y}-${String(m + 1).padStart(2, '0')}`;
  const dayKey = `${monthKey}-${String(d).padStart(2, '0')}`;
  return {
    monthKey,
    dayKey,
    monthStartUtc: new Date(y, m, 1, 0, 0, 0, 0).toISOString(),
    monthEndUtc: new Date(y, m + 1, 1, 0, 0, 0, 0).toISOString(),
    dayStartUtc: new Date(y, m, d, 0, 0, 0, 0).toISOString(),
    dayEndUtc: new Date(y, m, d + 1, 0, 0, 0, 0).toISOString()
  };
}

/**
 * Calibrated per-unit weighted density health score (5..100).
 * Shared by both pipeline.ts and db.ts so scores are always 100% consistent.
 */
export function computeHealthScore(
  findings: Finding[],
  reviewableUnits: number,
  decisionOverrides?: Map<string, { decision: FindingDecision; editedMessage?: string }> | null
): number {
  let weightedPenalty = 0;

  for (const f of findings) {
    if (f.shadow === true) continue;
    const decision = decisionOverrides?.get(f.id)?.decision ?? f.decision;
    if (decision === 'dismissed' || decision === 'false-positive') continue;

    // A remark is not a defect, whatever severity the team gave its rule.
    if (f.advisory) weightedPenalty += 0.25;
    else if (f.severity === 'critical') weightedPenalty += 9;
    else if (f.severity === 'high') weightedPenalty += 4.5;
    else if (f.severity === 'medium') weightedPenalty += 1.0;
    else if (f.severity === 'low') weightedPenalty += 0.25;
  }

  if (weightedPenalty <= 0) return 100;

  const norm = Math.max(8, reviewableUnits * 4.2);
  const raw = Math.round(100 / (1 + Math.pow(weightedPenalty / norm, 1.15)));
  return Math.max(5, Math.min(100, raw));
}

function computeFindingSummaryMetrics(
  findings: Finding[],
  decisionOverrides: Map<string, { decision: FindingDecision; editedMessage?: string }> | null,
  reviewableUnits: number
): {
  countsByCategory: Record<FindingCategory, number>;
  countsBySeverity: Record<FindingSeverity, number>;
  countsByDecision: Record<FindingDecision, number>;
  healthScore: number;
} {
  const countsByCategory: Record<FindingCategory, number> = {
    duplicate: 0,
    structure: 0,
    consistency: 0,
    ast: 0,
    'ai-logic': 0,
    security: 0
  };
  const countsBySeverity: Record<FindingSeverity, number> = {
    critical: 0,
    high: 0,
    medium: 0,
    low: 0,
    info: 0
  };
  const countsByDecision: Record<FindingDecision, number> = {
    pending: 0,
    accepted: 0,
    dismissed: 0,
    'false-positive': 0
  };

  for (const f of findings) {
    if (f.shadow === true) continue;
    countsByCategory[f.category] = (countsByCategory[f.category] ?? 0) + 1;
    countsBySeverity[f.severity] = (countsBySeverity[f.severity] ?? 0) + 1;
    const decision = decisionOverrides?.get(f.id)?.decision ?? f.decision;
    countsByDecision[decision] = (countsByDecision[decision] ?? 0) + 1;
  }

  const healthScore = computeHealthScore(findings, reviewableUnits, decisionOverrides);
  return { countsByCategory, countsBySeverity, countsByDecision, healthScore };
}

function countReviewableUnits(run: ReviewRun): number {
  return run.units.filter((u) => u.riskTier !== 'noise').length;
}

function totalFindingsFromSummary(summary: ReviewRunSummary): number {
  const c = summary.countsByCategory;
  if (!c) return 0;
  return (
    (c.duplicate ?? 0) +
    (c.structure ?? 0) +
    (c.consistency ?? 0) +
    (c.ast ?? 0) +
    (c['ai-logic'] ?? 0) +
    (c.security ?? 0)
  );
}

function recomputeUnitAndClusterCounts(run: ReviewRun): void {
  const unitCounts = new Map<
    string,
    { duplicate: number; structure: number; consistency: number; ast: number; ai: number; total: number }
  >();
  for (const unit of run.units) {
    unitCounts.set(unit.id, {
      duplicate: 0,
      structure: 0,
      consistency: 0,
      ast: 0,
      ai: 0,
      total: 0
    });
  }

  for (const f of run.findings) {
    if (f.shadow === true) continue;
    const uc = unitCounts.get(f.unitId);
    if (!uc) continue;
    uc.total++;
    if (f.category === 'duplicate') uc.duplicate++;
    else if (f.category === 'structure') uc.structure++;
    else if (f.category === 'consistency') uc.consistency++;
    else if (f.category === 'ast') uc.ast++;
    else uc.ai++;
  }

  for (const unit of run.units) {
    unit.findingCounts = unitCounts.get(unit.id) ?? {
      duplicate: 0,
      structure: 0,
      consistency: 0,
      ast: 0,
      ai: 0,
      total: 0
    };
  }

  for (const cluster of run.clusters) {
    let clusterFindings = 0;
    for (const uid of cluster.unitIds) {
      clusterFindings += unitCounts.get(uid)?.total ?? 0;
    }
    cluster.findingCount = clusterFindings;
  }
}

export class PrismDatabase {
  private readonly db: DatabaseSync;
  public readonly dbPath: string;
  private readonly runMetaCache = new Map<string, CachedRunMeta>();
  private stmts!: PreparedStatements;

  constructor(dbPath: string = resolveDefaultDbPath()) {
    this.dbPath = dbPath;
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.initSchema();
    this.initPreparedStatements();
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS review_runs (
        id TEXT PRIMARY KEY,
        repo_path TEXT NOT NULL,
        repo_name TEXT NOT NULL,
        status TEXT NOT NULL,
        started_at TEXT NOT NULL,
        completed_at TEXT,
        data_json TEXT NOT NULL,
        summary_json TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_review_runs_repo_started
        ON review_runs (repo_path, started_at DESC);

      CREATE TABLE IF NOT EXISTS finding_decisions (
        run_id TEXT NOT NULL,
        finding_id TEXT NOT NULL,
        decision TEXT NOT NULL,
        edited_message TEXT,
        updated_at TEXT NOT NULL,
        repo_path TEXT,
        rule_id TEXT,
        source TEXT,
        suppression_id TEXT,
        is_shadow INTEGER,
        PRIMARY KEY (run_id, finding_id)
      );

      CREATE INDEX IF NOT EXISTS idx_finding_decisions_run
        ON finding_decisions(run_id);

      CREATE TABLE IF NOT EXISTS manual_findings (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        data_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_manual_findings_run
        ON manual_findings(run_id);

      CREATE TABLE IF NOT EXISTS repo_dna_cache (
        repo_path TEXT PRIMARY KEY,
        scanned_at TEXT NOT NULL,
        commit_sha TEXT,
        base_ref TEXT,
        data_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS batch_checkpoints (
        run_id TEXT NOT NULL,
        batch_id TEXT NOT NULL,
        data_json TEXT NOT NULL,
        PRIMARY KEY (run_id, batch_id)
      );

      CREATE TABLE IF NOT EXISTS ai_unit_cache (
        cache_key TEXT PRIMARY KEY,
        repo_path TEXT NOT NULL,
        unit_name TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        findings_json TEXT NOT NULL,
        input_tokens INTEGER NOT NULL,
        output_tokens INTEGER NOT NULL,
        cost_usd REAL NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_ai_unit_cache_created
        ON ai_unit_cache(created_at DESC);

      CREATE TABLE IF NOT EXISTS ai_usage_log (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        batch_id TEXT NOT NULL,
        repo_name TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        input_tokens INTEGER NOT NULL,
        output_tokens INTEGER NOT NULL,
        cache_read_tokens INTEGER NOT NULL,
        saved_input_tokens INTEGER NOT NULL,
        cost_usd REAL NOT NULL,
        saved_cost_usd REAL NOT NULL,
        cached INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_ai_usage_log_created
        ON ai_usage_log(created_at DESC);

      CREATE TABLE IF NOT EXISTS ai_budget_settings (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        data_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);

    // Safe migration for pre-existing DBs created before summary_json column was added
    const cols = this.db.prepare(`PRAGMA table_info(review_runs)`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'summary_json')) {
      this.db.exec(`ALTER TABLE review_runs ADD COLUMN summary_json TEXT;`);
    }

    // One-time migration (user_version < 2): ensure legacy summary_json rows embed compilerCheck
    // so listRuns() never has to scan multi-megabyte data_json blobs on every Launchpad request.
    const uvRow = this.db.prepare(`PRAGMA user_version`).get() as { user_version?: number } | undefined;
    if ((uvRow?.user_version ?? 0) < 2) {
      const legacySummaryRows = this.db
        .prepare(
          `SELECT id, summary_json, json_extract(data_json, '$.compilerCheck') AS compiler_check_json
           FROM review_runs
           WHERE summary_json IS NOT NULL
             AND instr(summary_json, '"compilerCheck"') = 0`
        )
        .all() as Array<{ id: string; summary_json: string; compiler_check_json: string | null }>;
      if (legacySummaryRows.length > 0) {
        const updateSummary = this.db.prepare(`UPDATE review_runs SET summary_json = ? WHERE id = ?`);
        this.db.exec('BEGIN IMMEDIATE');
        try {
          for (const row of legacySummaryRows) {
            if (!row.compiler_check_json) continue;
            try {
              const parsed = JSON.parse(row.summary_json) as ReviewRun;
              parsed.compilerCheck = JSON.parse(row.compiler_check_json) as CompilerCheckSummary;
              updateSummary.run(JSON.stringify(parsed), row.id);
            } catch {
              // ignore malformed legacy row
            }
          }
          this.db.exec('COMMIT');
        } catch (err) {
          this.db.exec('ROLLBACK');
          throw err;
        }
      }
      this.db.exec(`PRAGMA user_version = 2;`);
    }

    // Safe migration for pre-existing DBs created before repo_dna_cache.base_ref column was added
    const dnaCols = this.db
      .prepare(`PRAGMA table_info(repo_dna_cache)`)
      .all() as Array<{ name: string }>;
    if (!dnaCols.some((c) => c.name === 'base_ref')) {
      this.db.exec(`ALTER TABLE repo_dna_cache ADD COLUMN base_ref TEXT;`);
    }

    // Safe migration for pre-existing DBs created before rule telemetry columns were added
    const fdCols = this.db
      .prepare(`PRAGMA table_info(finding_decisions)`)
      .all() as Array<{ name: string }>;
    if (!fdCols.some((c) => c.name === 'repo_path')) {
      this.db.exec(`ALTER TABLE finding_decisions ADD COLUMN repo_path TEXT;`);
    }
    if (!fdCols.some((c) => c.name === 'rule_id')) {
      this.db.exec(`ALTER TABLE finding_decisions ADD COLUMN rule_id TEXT;`);
    }
    if (!fdCols.some((c) => c.name === 'source')) {
      this.db.exec(`ALTER TABLE finding_decisions ADD COLUMN source TEXT;`);
    }
    if (!fdCols.some((c) => c.name === 'suppression_id')) {
      this.db.exec(`ALTER TABLE finding_decisions ADD COLUMN suppression_id TEXT;`);
    }
    if (!fdCols.some((c) => c.name === 'is_shadow')) {
      this.db.exec(`ALTER TABLE finding_decisions ADD COLUMN is_shadow INTEGER;`);
    }
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_finding_decisions_repo_rule
        ON finding_decisions(repo_path, rule_id);
    `);
  }

  private initPreparedStatements(): void {
    this.stmts = {
      upsertRun: this.db.prepare(`
        INSERT INTO review_runs (
          id, repo_path, repo_name, status, started_at, completed_at, data_json, summary_json
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          repo_path = excluded.repo_path,
          repo_name = excluded.repo_name,
          status = excluded.status,
          started_at = excluded.started_at,
          completed_at = excluded.completed_at,
          data_json = excluded.data_json,
          summary_json = excluded.summary_json
      `),
      clearDecisionsForRun: this.db.prepare(`DELETE FROM finding_decisions WHERE run_id = ?`),
      upsertDecision: this.db.prepare(`
        INSERT INTO finding_decisions (
          run_id, finding_id, decision, edited_message, updated_at, repo_path, rule_id, source, is_shadow
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(run_id, finding_id) DO UPDATE SET
          decision = excluded.decision,
          edited_message = excluded.edited_message,
          updated_at = excluded.updated_at,
          repo_path = COALESCE(excluded.repo_path, finding_decisions.repo_path),
          rule_id = COALESCE(excluded.rule_id, finding_decisions.rule_id),
          source = COALESCE(excluded.source, finding_decisions.source),
          is_shadow = COALESCE(excluded.is_shadow, finding_decisions.is_shadow)
      `),
      updateDecisionSuppressionId: this.db.prepare(`
        UPDATE finding_decisions
        SET suppression_id = ?
        WHERE run_id = ? AND finding_id = ?
      `),
      deleteDecision: this.db.prepare(
        `DELETE FROM finding_decisions WHERE run_id = ? AND finding_id = ?`
      ),
      getDecision: this.db.prepare(`
        SELECT finding_id, decision, edited_message, suppression_id
        FROM finding_decisions
        WHERE run_id = ? AND finding_id = ?
      `),
      getDecisionsForRun: this.db.prepare(`
        SELECT finding_id, decision, edited_message, suppression_id
        FROM finding_decisions
        WHERE run_id = ?
      `),
      getRunRepoPath: this.db.prepare(`SELECT repo_path FROM review_runs WHERE id = ?`),
      getRunStatus: this.db.prepare(`SELECT status FROM review_runs WHERE id = ?`),
      getRunHeader: this.db.prepare(`
        SELECT status, completed_at, summary_json
        FROM review_runs
        WHERE id = ?
      `),
      getRunData: this.db.prepare(`SELECT data_json FROM review_runs WHERE id = ?`),
      updateRunSummary: this.db.prepare(`UPDATE review_runs SET summary_json = ? WHERE id = ?`),
      updateRunDataAndSummary: this.db.prepare(
        `UPDATE review_runs SET data_json = ?, summary_json = ? WHERE id = ?`
      ),
      listRunsByRepo: this.db.prepare(`
        SELECT
          id,
          summary_json,
          CASE WHEN summary_json IS NULL THEN data_json ELSE NULL END AS fallback_data_json,
          NULL AS compiler_check_json
        FROM review_runs
        WHERE repo_path = ?
        ORDER BY started_at DESC
        LIMIT ?
      `),
      listRunsAll: this.db.prepare(`
        SELECT
          id,
          summary_json,
          CASE WHEN summary_json IS NULL THEN data_json ELSE NULL END AS fallback_data_json,
          NULL AS compiler_check_json
        FROM review_runs
        ORDER BY started_at DESC
        LIMIT ?
      `),
      backfillDecision: this.db.prepare(`
        INSERT OR IGNORE INTO finding_decisions (
          run_id, finding_id, decision, edited_message, updated_at, repo_path, rule_id, source, is_shadow
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `),
      getLegacyNullDecisionRunIds: this.db.prepare(`
        SELECT DISTINCT run_id
        FROM finding_decisions
        WHERE rule_id IS NULL OR repo_path IS NULL
      `),
      updateDecisionTelemetry: this.db.prepare(`
        UPDATE finding_decisions
        SET repo_path = ?, rule_id = ?, source = ?
        WHERE run_id = ? AND finding_id = ?
      `),
      getRulePrecisionStatsByRepo: this.db.prepare(`
        SELECT
          rule_id,
          SUM(CASE WHEN decision = 'accepted' THEN 1 ELSE 0 END) AS accepted,
          SUM(CASE WHEN decision = 'dismissed' THEN 1 ELSE 0 END) AS dismissed,
          SUM(CASE WHEN decision = 'false-positive' THEN 1 ELSE 0 END) AS false_positives
        FROM finding_decisions
        WHERE repo_path = ?
          AND rule_id IS NOT NULL
          AND (? IS NULL OR (source = ? AND COALESCE(is_shadow,0) = 0))
          AND (? IS NULL OR run_id <> ?)
          AND decision IN ('accepted', 'dismissed', 'false-positive')
        GROUP BY rule_id
      `),
      getCompletedRunsByRepo: this.db.prepare(`
        SELECT id, summary_json
        FROM review_runs
        WHERE repo_path = ? AND status = 'completed'
        ORDER BY completed_at DESC, started_at DESC
        LIMIT 30
      `),
      deleteRun: this.db.prepare(`DELETE FROM review_runs WHERE id = ?`),
      deleteCheckpointsForRun: this.db.prepare(`DELETE FROM batch_checkpoints WHERE run_id = ?`),
      deleteManualFindingsForRun: this.db.prepare(`DELETE FROM manual_findings WHERE run_id = ?`),
      insertManualFinding: this.db.prepare(`
        INSERT INTO manual_findings (id, run_id, data_json, created_at)
        VALUES (?, ?, ?, ?)
      `),
      deleteManualFinding: this.db.prepare(
        `DELETE FROM manual_findings WHERE run_id = ? AND id = ?`
      ),
      getManualFindingsForRun: this.db.prepare(`
        SELECT data_json
        FROM manual_findings
        WHERE run_id = ?
        ORDER BY created_at ASC
      `),
      getManualFindingIdsForRun: this.db.prepare(`
        SELECT id FROM manual_findings WHERE run_id = ?
      `),
      saveCheckpoint: this.db.prepare(`
        INSERT INTO batch_checkpoints (run_id, batch_id, data_json)
        VALUES (?, ?, ?)
        ON CONFLICT(run_id, batch_id) DO UPDATE SET
          data_json = excluded.data_json
      `),
      getCheckpoints: this.db.prepare(`
        SELECT data_json FROM batch_checkpoints
        WHERE run_id = ?
        ORDER BY batch_id ASC
      `),
      saveRepoDNA: this.db.prepare(`
        INSERT INTO repo_dna_cache (repo_path, scanned_at, commit_sha, base_ref, data_json)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(repo_path) DO UPDATE SET
          scanned_at = excluded.scanned_at,
          commit_sha = excluded.commit_sha,
          base_ref = excluded.base_ref,
          data_json = excluded.data_json
      `),
      getRepoDNA: this.db.prepare(`
        SELECT commit_sha, base_ref, data_json FROM repo_dna_cache WHERE repo_path = ?
      `),
      getAiUnitCache: this.db.prepare(`
        SELECT cache_key, repo_path, unit_name, provider, model, findings_json, input_tokens, output_tokens, cost_usd, created_at
        FROM ai_unit_cache
        WHERE cache_key = ?
      `),
      saveAiUnitCache: this.db.prepare(`
        INSERT INTO ai_unit_cache (
          cache_key, repo_path, unit_name, provider, model, findings_json, input_tokens, output_tokens, cost_usd, created_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(cache_key) DO UPDATE SET
          findings_json = excluded.findings_json,
          input_tokens = excluded.input_tokens,
          output_tokens = excluded.output_tokens,
          cost_usd = excluded.cost_usd,
          created_at = excluded.created_at
      `),
      clearAiUnitCache: this.db.prepare(`DELETE FROM ai_unit_cache`),
      countAiUnitCache: this.db.prepare(`SELECT COUNT(*) AS cnt FROM ai_unit_cache`),
      insertAiUsageLog: this.db.prepare(`
        INSERT INTO ai_usage_log (
          id, run_id, batch_id, repo_name, provider, model,
          input_tokens, output_tokens, cache_read_tokens, saved_input_tokens,
          cost_usd, saved_cost_usd, cached, created_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO NOTHING
      `),
      getAiUsageRecent: this.db.prepare(`
        SELECT id, run_id, batch_id, repo_name, provider, model,
               input_tokens, output_tokens, cache_read_tokens, saved_input_tokens,
               cost_usd, saved_cost_usd, cached, created_at
        FROM ai_usage_log
        ORDER BY created_at DESC
        LIMIT ?
      `),
      getAiUsageRecentLive: this.db.prepare(`
        SELECT id, run_id, batch_id, repo_name, provider, model,
               input_tokens, output_tokens, cache_read_tokens, saved_input_tokens,
               cost_usd, saved_cost_usd, cached, created_at
        FROM ai_usage_log
        WHERE cached = 0
        ORDER BY created_at DESC
        LIMIT ?
      `),
      getAiUsageRecentCachedGrouped: this.db.prepare(`
        SELECT
          MAX(id) AS id,
          run_id,
          CASE
            WHEN COUNT(*) > 1 THEN 'cache (' || COALESCE(SUM(
              CASE
                WHEN batch_id LIKE 'cache-summary:%u'
                  AND CAST(SUBSTR(batch_id, 15, LENGTH(batch_id) - 15) AS INTEGER) > 0
                THEN CAST(SUBSTR(batch_id, 15, LENGTH(batch_id) - 15) AS INTEGER)
                ELSE 1
              END
            ), COUNT(*)) || ' units)'
            ELSE MAX(batch_id)
          END AS batch_id,
          MAX(repo_name) AS repo_name,
          provider,
          model,
          COALESCE(SUM(input_tokens), 0) AS input_tokens,
          COALESCE(SUM(output_tokens), 0) AS output_tokens,
          COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
          COALESCE(SUM(saved_input_tokens), 0) AS saved_input_tokens,
          COALESCE(SUM(cost_usd), 0) AS cost_usd,
          COALESCE(SUM(saved_cost_usd), 0) AS saved_cost_usd,
          1 AS cached,
          MAX(created_at) AS created_at
        FROM ai_usage_log
        WHERE cached = 1
        GROUP BY run_id, provider, model
        ORDER BY MAX(created_at) DESC
        LIMIT ?
      `),
      getAiUsageSummaryInRange: this.db.prepare(`
        SELECT
          COALESCE(SUM(input_tokens), 0) AS input_tokens,
          COALESCE(SUM(output_tokens), 0) AS output_tokens,
          COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
          COALESCE(SUM(cost_usd), 0) AS cost_usd,
          COALESCE(SUM(saved_input_tokens), 0) AS saved_tokens,
          COALESCE(SUM(saved_cost_usd), 0) AS saved_cost_usd,
          COUNT(DISTINCT run_id) AS runs_count,
          COALESCE(SUM(CASE WHEN cached = 0 THEN 1 ELSE 0 END), 0) AS batches_count,
          COALESCE(SUM(
            CASE
              WHEN cached = 1 AND batch_id LIKE 'cache-summary:%u'
                AND CAST(SUBSTR(batch_id, 15, LENGTH(batch_id) - 15) AS INTEGER) > 0
              THEN CAST(SUBSTR(batch_id, 15, LENGTH(batch_id) - 15) AS INTEGER)
              WHEN cached = 1 THEN 1
              ELSE 0
            END
          ), 0) AS cache_hits,
          COALESCE(SUM(CASE WHEN provider = 'claude-cli' THEN cost_usd ELSE 0 END), 0) AS claude_cost_usd,
          COALESCE(SUM(CASE WHEN provider = 'claude-cli' THEN input_tokens + output_tokens ELSE 0 END), 0) AS claude_tokens,
          COALESCE(SUM(CASE WHEN provider = 'claude-cli' THEN cache_read_tokens ELSE 0 END), 0) AS claude_cache_read_tokens,
          COALESCE(SUM(CASE WHEN provider = 'codex-cli' THEN cost_usd ELSE 0 END), 0) AS codex_cost_usd,
          COALESCE(SUM(CASE WHEN provider = 'codex-cli' THEN input_tokens + output_tokens ELSE 0 END), 0) AS codex_tokens,
          COALESCE(SUM(CASE WHEN provider = 'codex-cli' THEN cache_read_tokens ELSE 0 END), 0) AS codex_cache_read_tokens
        FROM ai_usage_log
        WHERE created_at >= ? AND created_at < ?
      `),
      getAiUsageAllSaved: this.db.prepare(`
        SELECT
          COALESCE(SUM(saved_input_tokens), 0) AS total_saved_tokens,
          COALESCE(SUM(saved_cost_usd), 0) AS total_saved_cost_usd
        FROM ai_usage_log
      `),
      deleteAiUsageInRange: this.db.prepare(`
        DELETE FROM ai_usage_log WHERE created_at >= ? AND created_at < ?
      `),
      deleteAllAiUsage: this.db.prepare(`DELETE FROM ai_usage_log`),
      getAiBudgetSettings: this.db.prepare(`
        SELECT data_json FROM ai_budget_settings WHERE id = 1
      `),
      saveAiBudgetSettings: this.db.prepare(`
        INSERT INTO ai_budget_settings (id, data_json, updated_at)
        VALUES (1, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          data_json = excluded.data_json,
          updated_at = excluded.updated_at
      `)
    };
  }

  private cacheRunMeta(
    runId: string,
    status: ReviewRun['status'],
    completedAt: string | null,
    findings: Finding[],
    reviewableUnits: number
  ): CachedRunMeta {
    const findingsById = new Map<string, Finding>();
    let nonShadowCount = 0;
    for (const f of findings) {
      findingsById.set(f.id, f);
      if (f.shadow !== true) nonShadowCount++;
    }
    const meta: CachedRunMeta = {
      status,
      completedAt,
      totalFindings: nonShadowCount,
      findings,
      findingsById,
      reviewableUnits
    };
    if (this.runMetaCache.size >= MAX_CACHED_RUN_META && !this.runMetaCache.has(runId)) {
      const oldestKey = this.runMetaCache.keys().next().value;
      if (oldestKey !== undefined) {
        this.runMetaCache.delete(oldestKey);
      }
    }
    this.runMetaCache.set(runId, meta);
    return meta;
  }

  private loadDecisionMap(runId: string): Map<string, StoredDecisionOverride> {
    const rows = this.stmts.getDecisionsForRun.all(runId) as unknown as DecisionRow[];
    const map = new Map<string, StoredDecisionOverride>();
    for (const row of rows) {
      const cleanedMsg =
        row.edited_message !== null && row.edited_message.trim().length > 0
          ? row.edited_message
          : undefined;
      map.set(row.finding_id, {
        decision: row.decision as FindingDecision,
        ...(cleanedMsg !== undefined ? { editedMessage: cleanedMsg } : {}),
        ...(row.suppression_id ? { suppressionId: row.suppression_id } : {})
      });
    }
    return map;
  }

  public getDecisionMap(runId: string): Map<string, StoredDecisionOverride> {
    return this.loadDecisionMap(runId);
  }

  public getFindingSuppressionId(runId: string, findingId: string): string | null {
    const row = this.stmts.getDecision.get(runId, findingId) as DecisionRow | undefined;
    return row?.suppression_id ?? null;
  }

  public setFindingSuppressionId(
    runId: string,
    findingId: string,
    suppressionId: string | null
  ): void {
    this.stmts.updateDecisionSuppressionId.run(suppressionId ?? null, runId, findingId);
  }

  private loadManualFindings(runId: string): Finding[] {
    const rows = this.stmts.getManualFindingsForRun.all(runId) as Array<{ data_json: string }>;
    if (rows.length === 0) return [];
    const results: Finding[] = [];
    for (const row of rows) {
      try {
        results.push(JSON.parse(row.data_json) as Finding);
      } catch {
        // skip corrupted row
      }
    }
    return results;
  }

  private mergeFindingsWithManual(baseFindings: Finding[], manualFindings: Finding[]): Finding[] {
    if (manualFindings.length === 0) return baseFindings;
    const seen = new Set(baseFindings.map((f) => f.id));
    const merged = [...baseFindings];
    for (const mf of manualFindings) {
      if (!seen.has(mf.id)) {
        seen.add(mf.id);
        merged.push(mf);
      }
    }
    return merged;
  }

  private loadRunMetaAndSummary(
    runId: string
  ): { meta: CachedRunMeta; summaryProjection: ReviewRun } | null {
    const header = this.stmts.getRunHeader.get(runId) as
      | { status: ReviewRun['status']; completed_at: string | null; summary_json: string | null }
      | undefined;
    if (!header) return null;

    let summaryProjection: ReviewRun | null = null;
    if (header.summary_json) {
      try {
        summaryProjection = JSON.parse(header.summary_json) as ReviewRun;
      } catch {
        summaryProjection = null;
      }
    }

    const cached = this.runMetaCache.get(runId);
    if (
      cached &&
      summaryProjection &&
      cached.status === header.status &&
      cached.completedAt === header.completed_at &&
      cached.totalFindings === totalFindingsFromSummary(summaryProjection.summary)
    ) {
      return { meta: cached, summaryProjection };
    }

    // Cache miss or legacy row without summary_json: load full data_json + manual_findings once
    const dataRow = this.stmts.getRunData.get(runId) as { data_json: string } | undefined;
    if (!dataRow) return null;

    try {
      const fullRun = JSON.parse(dataRow.data_json) as ReviewRun;
      const manualFindings = this.loadManualFindings(runId);
      const allFindings = this.mergeFindingsWithManual(fullRun.findings, manualFindings);
      const reviewableUnits = countReviewableUnits(fullRun);
      const meta = this.cacheRunMeta(
        fullRun.id,
        fullRun.status,
        fullRun.completedAt ?? null,
        allFindings,
        reviewableUnits
      );
      const projection = summaryProjection ?? buildRunSummaryProjection(fullRun);
      return { meta, summaryProjection: projection };
    } catch {
      return null;
    }
  }

  public saveRun(run: ReviewRun): void {
    const normalizedRepoPath = normalizeRepoPath(run.repoPath);
    const stripped = stripNewContentDefensively({
      ...run,
      repoPath: normalizedRepoPath
    });
    const nowIso = new Date().toISOString();

    this.db.exec('BEGIN IMMEDIATE');
    let cachedFindings: Finding[] = stripped.findings;
    const reviewableUnits = countReviewableUnits(stripped);
    try {
      const runAlreadyExists = Boolean(this.stmts.getRunStatus.get(stripped.id));

      // CRITICAL: Load existing user triage decisions BEFORE writing so saveRun NEVER wipes
      // user Accept/Dismiss/Edit/FP decisions made during Live Streaming Review or Single-Unit AI Review.
      const existingDecisions = this.loadDecisionMap(stripped.id);

      // Keep manual_findings solely in the manual_findings table (avoid duplicating inside data_json
      // or resurrecting a manual comment that the user deleted while AI was running)
      const manualIdRows = this.stmts.getManualFindingIdsForRun.all(stripped.id) as Array<{
        id: string;
      }>;
      const manualIdSet = new Set(manualIdRows.map((r) => r.id));
      const rawBaseFindings = stripped.findings.filter((f) => {
        if (manualIdSet.has(f.id)) return false;
        if (runAlreadyExists && f.source === 'human') return false;
        return true;
      });

      const applyExistingDecision = (f: Finding): Finding => {
        const existing = existingDecisions.get(f.id);
        if (!existing) return f;
        const mergedDecision =
          f.decision === 'pending' && existing.decision !== 'pending'
            ? existing.decision
            : existing.decision;
        const mergedFinding: Finding = {
          ...f,
          decision: mergedDecision
        };
        if (existing.editedMessage !== undefined) {
          mergedFinding.editedMessage = existing.editedMessage;
        } else if (f.editedMessage !== undefined && f.editedMessage.trim().length > 0 && existing.decision === f.decision) {
          mergedFinding.editedMessage = f.editedMessage;
        } else {
          delete mergedFinding.editedMessage;
        }
        return mergedFinding;
      };

      const baseFindings = rawBaseFindings.map(applyExistingDecision);
      const manualFindings = (manualIdSet.size > 0 ? this.loadManualFindings(stripped.id) : []).map(
        applyExistingDecision
      );
      cachedFindings = this.mergeFindingsWithManual(baseFindings, manualFindings);

      const recomputedMetrics = computeFindingSummaryMetrics(cachedFindings, null, reviewableUnits);
      const mergedSummary: ReviewRunSummary = {
        ...stripped.summary,
        logicalUnits: reviewableUnits,
        countsByCategory: recomputedMetrics.countsByCategory,
        countsBySeverity: recomputedMetrics.countsBySeverity,
        countsByDecision: recomputedMetrics.countsByDecision,
        healthScore: recomputedMetrics.healthScore
      };

      const runForDataJson: ReviewRun = {
        ...stripped,
        findings: baseFindings,
        summary: mergedSummary
      };
      const summaryRun: ReviewRun = {
        ...stripped,
        summary: mergedSummary
      };

      const summaryProjection = buildRunSummaryProjection(summaryRun);

      this.stmts.upsertRun.run(
        stripped.id,
        stripped.repoPath,
        stripped.repoName,
        stripped.status,
        stripped.startedAt,
        stripped.completedAt ?? null,
        JSON.stringify(runForDataJson),
        JSON.stringify(summaryProjection)
      );

      // Preserve existing finding_decisions rows; ONLY remove rows for finding IDs that no longer exist
      // in this run (once findings have been populated), and upsert any new non-pending decisions.
      const validFindingIds = new Set(cachedFindings.map((f) => f.id));
      if (validFindingIds.size > 0) {
        for (const existingFindingId of existingDecisions.keys()) {
          if (!validFindingIds.has(existingFindingId)) {
            this.stmts.deleteDecision.run(stripped.id, existingFindingId);
          }
        }
      }

      for (const f of cachedFindings) {
        if (existingDecisions.has(f.id)) {
          // Existing DB decision row is authoritative (preserves user triage + suppression_id)
          continue;
        }
        if (f.decision !== 'pending' || f.editedMessage !== undefined) {
          this.stmts.upsertDecision.run(
            stripped.id,
            f.id,
            f.decision,
            f.editedMessage ?? null,
            nowIso,
            stripped.repoPath,
            f.ruleId ?? null,
            f.source ?? null,
            f.shadow === true ? 1 : 0
          );
        }
      }

      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    this.cacheRunMeta(
      stripped.id,
      stripped.status,
      stripped.completedAt ?? null,
      cachedFindings,
      reviewableUnits
    );
  }

  public getRunRepoPath(id: string): string | null {
    const row = this.stmts.getRunRepoPath.get(id) as { repo_path: string } | undefined;
    return row ? row.repo_path : null;
  }

  public getRunStatus(id: string): ReviewRun['status'] | null {
    const row = this.stmts.getRunStatus.get(id) as { status: ReviewRun['status'] } | undefined;
    return row ? row.status : null;
  }

  public getRunStatusAndSummary(
    id: string
  ): { status: ReviewRun['status']; summary: ReviewRunSummary | null } | null {
    const row = this.stmts.getRunHeader.get(id) as
      | { status: ReviewRun['status']; completed_at: string | null; summary_json: string | null }
      | undefined;
    if (!row) return null;
    let summary: ReviewRunSummary | null = null;
    if (row.summary_json) {
      try {
        const parsed = JSON.parse(row.summary_json) as ReviewRun;
        summary = parsed.summary ?? null;
      } catch {
        summary = null;
      }
    }
    return { status: row.status, summary };
  }

  public getLatestCompletedRunForPr(
    repoPath: string,
    prId: string,
    excludeRunId?: string
  ): ReviewRun | null {
    const normalized = normalizeRepoPath(repoPath);
    const rows = this.stmts.getCompletedRunsByRepo.all(normalized) as Array<{
      id: string;
      summary_json: string | null;
    }>;

    for (const row of rows) {
      if (excludeRunId && row.id === excludeRunId) continue;
      if (row.summary_json) {
        try {
          const proj = JSON.parse(row.summary_json) as ReviewRun;
          if (proj.pr?.id === prId) {
            return this.getRun(row.id);
          }
          continue;
        } catch {
          // Fall through to full load
        }
      }
      const full = this.getRun(row.id);
      if (full && full.pr?.id === prId) {
        return full;
      }
    }

    return null;
  }

  public getRun(id: string): ReviewRun | null {
    const row = this.stmts.getRunData.get(id) as { data_json: string } | undefined;
    if (!row) return null;

    let run: ReviewRun;
    try {
      run = JSON.parse(row.data_json) as ReviewRun;
    } catch {
      return null;
    }

    const manualFindings = this.loadManualFindings(id);
    if (manualFindings.length > 0) {
      run.findings = this.mergeFindingsWithManual(run.findings, manualFindings);
    }

    const decisionMap = this.loadDecisionMap(id);
    if (decisionMap.size > 0) {
      for (let i = 0; i < run.findings.length; i++) {
        const f = run.findings[i];
        const ov = decisionMap.get(f.id);
        if (ov) {
          const nextFinding: Finding = {
            ...f,
            decision: ov.decision
          };
          if (ov.editedMessage !== undefined && ov.editedMessage.trim().length > 0) {
            nextFinding.editedMessage = ov.editedMessage;
          } else {
            delete nextFinding.editedMessage;
          }
          run.findings[i] = nextFinding;
        }
      }
    }

    // Hydrate live checkpoints from batch_checkpoints table so Checkpoint Grid & orphan recovery work
    const dbCheckpoints = this.getCheckpoints(id);
    if (dbCheckpoints.length > 0) {
      const byBatchId = new Map<string, BatchCheckpoint>();
      for (const cp of run.checkpoints ?? []) {
        byBatchId.set(cp.batchId, cp);
      }
      for (const cp of dbCheckpoints) {
        byBatchId.set(cp.batchId, cp);
      }
      run.checkpoints = Array.from(byBatchId.values());
    }

    // Always recompute unit & cluster finding counts from the current active findings
    // so deleting carried-over/manual findings or toggling shadow findings never leaves stale counts.
    recomputeUnitAndClusterCounts(run);

    const reviewableUnits = countReviewableUnits(run);
    const metrics = computeFindingSummaryMetrics(run.findings, null, reviewableUnits);
    run.summary = {
      ...run.summary,
      logicalUnits: reviewableUnits,
      countsByCategory: metrics.countsByCategory,
      countsBySeverity: metrics.countsBySeverity,
      countsByDecision: metrics.countsByDecision,
      healthScore: metrics.healthScore
    };

    this.cacheRunMeta(
      run.id,
      run.status,
      run.completedAt ?? null,
      run.findings,
      reviewableUnits
    );
    return run;
  }

  public listRuns(repoPath?: string, limit = 50): ReviewRun[] {
    interface ListRow {
      id: string;
      summary_json: string | null;
      fallback_data_json: string | null;
      compiler_check_json: string | null;
    }

    let rows: ListRow[];
    if (repoPath && repoPath.trim().length > 0) {
      const normalized = normalizeRepoPath(repoPath);
      rows = this.stmts.listRunsByRepo.all(normalized, limit) as unknown as ListRow[];
    } else {
      rows = this.stmts.listRunsAll.all(limit) as unknown as ListRow[];
    }

    const runs: ReviewRun[] = [];

    for (const row of rows) {
      if (row.summary_json) {
        try {
          const parsed = JSON.parse(row.summary_json) as ReviewRun;
          if (parsed.compilerCheck === undefined && row.compiler_check_json) {
            try {
              parsed.compilerCheck = JSON.parse(row.compiler_check_json) as CompilerCheckSummary;
            } catch {
              // ignore malformed compilerCheck
            }
          }
          runs.push(parsed);
          continue;
        } catch {
          // Fall through to fallback if summary_json was corrupted
        }
      }

      if (row.fallback_data_json) {
        try {
          const full = JSON.parse(row.fallback_data_json) as ReviewRun;
          const manualFindings = this.loadManualFindings(row.id);
          const allFindings = this.mergeFindingsWithManual(full.findings, manualFindings);
          const reviewableUnits = countReviewableUnits(full);
          const metrics = computeFindingSummaryMetrics(allFindings, null, reviewableUnits);
          full.summary = {
            ...full.summary,
            logicalUnits: reviewableUnits,
            ...metrics
          };
          const projection = buildRunSummaryProjection(full);
          const nowIso = new Date().toISOString();
          this.stmts.updateRunSummary.run(JSON.stringify(projection), row.id);
          for (const f of allFindings) {
            if (f.decision !== 'pending' || f.editedMessage !== undefined) {
              this.stmts.backfillDecision.run(
                row.id,
                f.id,
                f.decision,
                f.editedMessage ?? null,
                nowIso,
                normalizeRepoPath(full.repoPath),
                f.ruleId ?? null,
                f.source ?? null,
                f.shadow === true ? 1 : 0
              );
            }
          }
          runs.push(projection);
        } catch {
          // skip corrupted row
        }
      }
    }

    // Overlay live decision counts from finding_decisions, strictly excluding shadow findings
    // so listRuns() matches getRun() 100%.
    if (runs.length > 0) {
      const runIds = runs.map((r) => r.id);
      const placeholders = runIds.map(() => '?').join(', ');

      const aggStmt = this.db.prepare(`
        SELECT run_id, finding_id, decision, is_shadow
        FROM finding_decisions
        WHERE run_id IN (${placeholders})
      `);
      const decRows = aggStmt.all(...runIds) as Array<{
        run_id: string;
        finding_id: string;
        decision: string;
        is_shadow: number | null;
      }>;

      const shadowIdsByRun = new Map<string, Set<string>>();
      const getShadowIdsForRun = (runId: string): Set<string> => {
        const cachedSet = shadowIdsByRun.get(runId);
        if (cachedSet) return cachedSet;
        const set = new Set<string>();
        const meta = this.runMetaCache.get(runId);
        if (meta) {
          for (const f of meta.findings) {
            if (f.shadow === true) set.add(f.id);
          }
        } else {
          const dataRow = this.stmts.getRunData.get(runId) as { data_json: string } | undefined;
          if (dataRow) {
            try {
              const full = JSON.parse(dataRow.data_json) as ReviewRun;
              for (const f of full.findings ?? []) {
                if (f.shadow === true) set.add(f.id);
              }
            } catch {
              // ignore corrupted data_json
            }
          }
        }
        shadowIdsByRun.set(runId, set);
        return set;
      };

      const byRun = new Map<string, Partial<Record<FindingDecision, number>>>();
      const runsWithDecisionRows = new Set<string>();
      for (const dr of decRows) {
        runsWithDecisionRows.add(dr.run_id);
        let isShadow = dr.is_shadow === 1;
        if (dr.is_shadow === null || dr.is_shadow === undefined) {
          isShadow = getShadowIdsForRun(dr.run_id).has(dr.finding_id);
        }
        if (isShadow) continue;

        let counts = byRun.get(dr.run_id);
        if (!counts) {
          counts = {};
          byRun.set(dr.run_id, counts);
        }
        const dec = dr.decision as FindingDecision;
        counts[dec] = (counts[dec] ?? 0) + 1;
      }

      for (const run of runs) {
        if (!runsWithDecisionRows.has(run.id)) continue;
        const live = byRun.get(run.id) ?? {};
        const total = totalFindingsFromSummary(run.summary);
        const accepted = live.accepted ?? 0;
        const dismissed = live.dismissed ?? 0;
        const falsePositive = live['false-positive'] ?? 0;
        const pending = Math.max(0, total - accepted - dismissed - falsePositive);
        run.summary = {
          ...run.summary,
          countsByDecision: {
            pending,
            accepted,
            dismissed,
            'false-positive': falsePositive
          }
        };
      }
    }

    return runs;
  }

  public deleteRun(id: string): boolean {
    let deleted = false;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.stmts.clearDecisionsForRun.run(id);
      this.stmts.deleteCheckpointsForRun.run(id);
      this.stmts.deleteManualFindingsForRun.run(id);
      const res = this.stmts.deleteRun.run(id);
      deleted = Number(res.changes ?? 0) > 0;
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    this.runMetaCache.delete(id);
    return deleted;
  }

  public getManualFindings(runId: string): Finding[] {
    return this.loadManualFindings(runId);
  }

  public getFindingDecision(runId: string, findingId: string): FindingDecision | null {
    const existingRow = this.stmts.getDecision.get(runId, findingId) as DecisionRow | undefined;
    if (existingRow) {
      return existingRow.decision as FindingDecision;
    }
    const loaded = this.loadRunMetaAndSummary(runId);
    const baseFinding = loaded?.meta.findingsById.get(findingId);
    return baseFinding ? baseFinding.decision : null;
  }

  public getRulePrecisionStats(repoPath: string, provider?: 'claude-cli' | 'codex-cli', excludeRun?: string): Record<string, RulePrecisionStats> {
    const normalized = normalizeRepoPath(repoPath);

    // Lazily backfill any legacy finding_decisions rows missing rule_id or repo_path
    const legacyRuns = this.stmts.getLegacyNullDecisionRunIds.all() as Array<{ run_id: string }>;
    if (legacyRuns.length > 0) {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        for (const { run_id: legacyRunId } of legacyRuns) {
          const dataRow = this.stmts.getRunData.get(legacyRunId) as { data_json: string } | undefined;
          if (!dataRow) continue;
          let fullRun: ReviewRun;
          try {
            fullRun = JSON.parse(dataRow.data_json) as ReviewRun;
          } catch {
            continue;
          }
          const runRepoPath = normalizeRepoPath(fullRun.repoPath);
          const allFindings = this.mergeFindingsWithManual(
            fullRun.findings ?? [],
            this.loadManualFindings(legacyRunId)
          );
          const byId = new Map<string, Finding>(allFindings.map((f) => [f.id, f]));
          const decRows = this.stmts.getDecisionsForRun.all(legacyRunId) as unknown as DecisionRow[];
          for (const dr of decRows) {
            const matched = byId.get(dr.finding_id);
            this.stmts.updateDecisionTelemetry.run(
              runRepoPath,
              matched?.ruleId ?? null,
              matched?.source ?? null,
              legacyRunId,
              dr.finding_id
            );
          }
        }
        this.db.exec('COMMIT');
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw err;
      }
    }

    const rows = this.stmts.getRulePrecisionStatsByRepo.all(normalized, provider ?? null, provider ?? null, excludeRun ?? null, excludeRun ?? null) as Array<{
      rule_id: string;
      accepted: number | null;
      dismissed: number | null;
      false_positives: number | null;
    }>;

    const stats: Record<string, RulePrecisionStats> = {};
    for (const row of rows) {
      if (!row.rule_id) continue;
      const accepted = Number(row.accepted ?? 0);
      const dismissed = Number(row.dismissed ?? 0);
      const falsePositives = Number(row.false_positives ?? 0);
      const total = accepted + dismissed + falsePositives;
      const labelled = accepted + falsePositives;
      const precision = labelled > 0 ? accepted / labelled : null;
      const noisy = labelled >= 5 && precision !== null && precision < 0.6;
      const suggestDisable = labelled >= 10 && precision !== null && precision < 0.35;

      stats[row.rule_id] = {
        ruleId: row.rule_id,
        accepted,
        dismissed,
        falsePositives,
        total,
        precision,
        noisy,
        suggestDisable
      };
    }

    return stats;
  }

  public addManualFinding(runId: string, finding: Finding): ReviewRunSummary | null {
    const loaded = this.loadRunMetaAndSummary(runId);
    if (!loaded) return null;

    const { meta, summaryProjection } = loaded;
    const nowIso = new Date().toISOString();
    let nextSummary: ReviewRunSummary;
    let nextFindings: Finding[];

    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.stmts.insertManualFinding.run(finding.id, runId, JSON.stringify(finding), nowIso);

      if (finding.decision !== 'pending' || finding.editedMessage !== undefined) {
        this.stmts.upsertDecision.run(
          runId,
          finding.id,
          finding.decision,
          finding.editedMessage ?? null,
          nowIso,
          normalizeRepoPath(summaryProjection.repoPath),
          finding.ruleId ?? null,
          finding.source ?? null,
          finding.shadow === true ? 1 : 0
        );
      }

      const decisionMap = this.loadDecisionMap(runId);
      nextFindings = [...meta.findings, finding];
      const metrics = computeFindingSummaryMetrics(nextFindings, decisionMap, meta.reviewableUnits);

      nextSummary = {
        ...summaryProjection.summary,
        countsByCategory: metrics.countsByCategory,
        countsBySeverity: metrics.countsBySeverity,
        countsByDecision: metrics.countsByDecision,
        healthScore: metrics.healthScore
      };

      const nextProjection: ReviewRun = {
        ...summaryProjection,
        summary: nextSummary
      };

      this.stmts.updateRunSummary.run(JSON.stringify(nextProjection), runId);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    this.cacheRunMeta(runId, meta.status, meta.completedAt, nextFindings, meta.reviewableUnits);
    return nextSummary;
  }

  public deleteManualFinding(runId: string, findingId: string): ReviewRunSummary | null {
    const loaded = this.loadRunMetaAndSummary(runId);
    if (!loaded) return null;

    const { meta, summaryProjection } = loaded;
    let nextSummary: ReviewRunSummary;
    let nextFindings: Finding[];

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const delRes = this.stmts.deleteManualFinding.run(runId, findingId);
      const deletedFromTable = Number(delRes.changes ?? 0) > 0;
      const existingFinding = meta.findingsById.get(findingId);
      const isCarriedHumanInRun = existingFinding?.source === 'human';
      if (!deletedFromTable && !isCarriedHumanInRun) {
        this.db.exec('ROLLBACK');
        return null;
      }

      this.stmts.deleteDecision.run(runId, findingId);

      const decisionMap = this.loadDecisionMap(runId);
      nextFindings = meta.findings.filter((f) => f.id !== findingId);
      const metrics = computeFindingSummaryMetrics(nextFindings, decisionMap, meta.reviewableUnits);

      nextSummary = {
        ...summaryProjection.summary,
        countsByCategory: metrics.countsByCategory,
        countsBySeverity: metrics.countsBySeverity,
        countsByDecision: metrics.countsByDecision,
        healthScore: metrics.healthScore
      };

      const nextProjection: ReviewRun = {
        ...summaryProjection,
        summary: nextSummary
      };

      const dataRow = this.stmts.getRunData.get(runId) as { data_json: string } | undefined;
      if (dataRow) {
        try {
          const fullRun = JSON.parse(dataRow.data_json) as ReviewRun;
          const nextBaseFindings = fullRun.findings.filter((f) => f.id !== findingId);
          const remainingManual = this.loadManualFindings(runId);
          const combinedForCounts = this.mergeFindingsWithManual(nextBaseFindings, remainingManual);
          fullRun.findings = combinedForCounts;
          recomputeUnitAndClusterCounts(fullRun);
          fullRun.findings = nextBaseFindings;
          fullRun.summary = nextSummary;
          this.stmts.updateRunDataAndSummary.run(
            JSON.stringify(fullRun),
            JSON.stringify(nextProjection),
            runId
          );
        } catch {
          this.stmts.updateRunSummary.run(JSON.stringify(nextProjection), runId);
        }
      } else {
        this.stmts.updateRunSummary.run(JSON.stringify(nextProjection), runId);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    this.cacheRunMeta(runId, meta.status, meta.completedAt, nextFindings, meta.reviewableUnits);
    return nextSummary;
  }

  public updateFindingDecisionWithSummary(
    runId: string,
    findingId: string,
    patch: FindingPatch
  ): { finding: Finding; summary: ReviewRunSummary } | null {
    const loaded = this.loadRunMetaAndSummary(runId);
    if (!loaded) return null;

    const { meta, summaryProjection } = loaded;
    const baseFinding = meta.findingsById.get(findingId);
    if (!baseFinding) return null;

    const nowIso = new Date().toISOString();
    let nextDecision!: FindingDecision;
    let nextEditedMessage: string | undefined;
    let nextSummary!: ReviewRunSummary;

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existingRow = this.stmts.getDecision.get(runId, findingId) as DecisionRow | undefined;

      nextDecision =
        patch.decision !== undefined
          ? patch.decision
          : existingRow
            ? (existingRow.decision as FindingDecision)
            : baseFinding.decision;

      if (patch.editedMessage !== undefined) {
        const trimmedMsg = patch.editedMessage.trim();
        nextEditedMessage = trimmedMsg.length > 0 ? trimmedMsg : undefined;
      } else if (existingRow) {
        nextEditedMessage =
          existingRow.edited_message !== null && existingRow.edited_message.trim().length > 0
            ? existingRow.edited_message
            : undefined;
      } else {
        nextEditedMessage =
          baseFinding.editedMessage && baseFinding.editedMessage.trim().length > 0
            ? baseFinding.editedMessage
            : undefined;
      }

      this.stmts.upsertDecision.run(
        runId,
        findingId,
        nextDecision,
        nextEditedMessage ?? null,
        nowIso,
        normalizeRepoPath(summaryProjection.repoPath),
        baseFinding.ruleId ?? null,
        baseFinding.source ?? null,
        baseFinding.shadow === true ? 1 : 0
      );

      if (patch.suppressionId !== undefined) {
        this.stmts.updateDecisionSuppressionId.run(patch.suppressionId ?? null, runId, findingId);
      }

      const decisionMap = this.loadDecisionMap(runId);
      const metrics = computeFindingSummaryMetrics(meta.findings, decisionMap, meta.reviewableUnits);

      nextSummary = {
        ...summaryProjection.summary,
        countsByCategory: metrics.countsByCategory,
        countsBySeverity: metrics.countsBySeverity,
        countsByDecision: metrics.countsByDecision,
        healthScore: metrics.healthScore
      };

      const nextProjection: ReviewRun = {
        ...summaryProjection,
        summary: nextSummary
      };

      this.stmts.updateRunSummary.run(JSON.stringify(nextProjection), runId);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    const { editedMessage: _prevEdited, ...findingBase } = baseFinding;
    const updatedFinding: Finding = {
      ...findingBase,
      decision: nextDecision,
      ...(nextEditedMessage !== undefined ? { editedMessage: nextEditedMessage } : {})
    };

    return {
      finding: updatedFinding,
      summary: nextSummary
    };
  }

  public updateFindingDecision(
    runId: string,
    findingId: string,
    patch: FindingPatch
  ): Finding | null {
    return this.updateFindingDecisionWithSummary(runId, findingId, patch)?.finding ?? null;
  }

  public batchUpdateFindingDecisions(
    runId: string,
    updates: BatchFindingUpdateItem[]
  ): BatchFindingUpdateResponse | null {
    const loaded = this.loadRunMetaAndSummary(runId);
    if (!loaded) return null;

    const { meta, summaryProjection } = loaded;
    const nowIso = new Date().toISOString();

    const updatedById = new Map<string, Finding>();
    let nextSummary: ReviewRunSummary;

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const decisionMap = this.loadDecisionMap(runId);

      for (const item of updates) {
        if (!item || !item.findingId) continue;
        const baseFinding = meta.findingsById.get(item.findingId);
        if (!baseFinding) continue;

        const current = decisionMap.get(item.findingId);
        const nextDecision: FindingDecision =
          item.decision !== undefined
            ? item.decision
            : current?.decision ?? baseFinding.decision;

        let nextEditedMessage: string | undefined;
        if (item.editedMessage !== undefined) {
          const trimmedMsg = item.editedMessage.trim();
          nextEditedMessage = trimmedMsg.length > 0 ? trimmedMsg : undefined;
        } else if (current) {
          nextEditedMessage = current.editedMessage;
        } else {
          nextEditedMessage =
            baseFinding.editedMessage && baseFinding.editedMessage.trim().length > 0
              ? baseFinding.editedMessage
              : undefined;
        }

        this.stmts.upsertDecision.run(
          runId,
          item.findingId,
          nextDecision,
          nextEditedMessage ?? null,
          nowIso,
          normalizeRepoPath(summaryProjection.repoPath),
          baseFinding.ruleId ?? null,
          baseFinding.source ?? null,
          baseFinding.shadow === true ? 1 : 0
        );

        decisionMap.set(item.findingId, {
          decision: nextDecision,
          ...(nextEditedMessage !== undefined ? { editedMessage: nextEditedMessage } : {}),
          ...(current?.suppressionId ? { suppressionId: current.suppressionId } : {})
        });

        const { editedMessage: _prevEdited, ...findingBase } = baseFinding;
        updatedById.set(item.findingId, {
          ...findingBase,
          decision: nextDecision,
          ...(nextEditedMessage !== undefined ? { editedMessage: nextEditedMessage } : {})
        });
      }

      const metrics = computeFindingSummaryMetrics(meta.findings, decisionMap, meta.reviewableUnits);

      nextSummary = {
        ...summaryProjection.summary,
        countsByCategory: metrics.countsByCategory,
        countsBySeverity: metrics.countsBySeverity,
        countsByDecision: metrics.countsByDecision,
        healthScore: metrics.healthScore
      };

      const nextProjection: ReviewRun = {
        ...summaryProjection,
        summary: nextSummary
      };

      this.stmts.updateRunSummary.run(JSON.stringify(nextProjection), runId);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    return {
      updated: Array.from(updatedById.values()),
      summary: nextSummary
    };
  }

  public saveCheckpoint(runId: string, cp: BatchCheckpoint): void {
    this.stmts.saveCheckpoint.run(runId, cp.batchId, JSON.stringify(cp));
  }

  public getCheckpoints(runId: string): BatchCheckpoint[] {
    const rows = this.stmts.getCheckpoints.all(runId) as Array<{ data_json: string }>;
    const checkpoints: BatchCheckpoint[] = [];
    for (const row of rows) {
      try {
        checkpoints.push(JSON.parse(row.data_json) as BatchCheckpoint);
      } catch {
        // skip corrupted row
      }
    }
    return checkpoints;
  }

  public saveRepoDNA(dna: RepoDNA, options?: { baseRef?: string }): void {
    const normalizedRepoPath = normalizeRepoPath(dna.repoPath);
    const toStore: RepoDNA = {
      ...dna,
      repoPath: normalizedRepoPath
    };
    const normalizedBaseRef =
      options?.baseRef && options.baseRef.trim().length > 0 ? options.baseRef.trim() : null;
    const normalizedCommitSha =
      toStore.commitSha && toStore.commitSha.trim().length > 0 ? toStore.commitSha.trim() : null;
    this.stmts.saveRepoDNA.run(
      toStore.repoPath,
      toStore.scannedAt,
      normalizedCommitSha,
      normalizedBaseRef,
      JSON.stringify(toStore)
    );
  }

  public getRepoDNA(
    repoPath: string,
    options?: { baseRef?: string; commitSha?: string }
  ): RepoDNA | null {
    const normalized = normalizeRepoPath(repoPath);
    const candidateKeys: string[] = [normalized];
    const resolvedOnly = repoPath ? path.resolve(repoPath) : repoPath;
    if (resolvedOnly && !candidateKeys.includes(resolvedOnly)) {
      candidateKeys.push(resolvedOnly);
    }
    // Compatibility fallback for pre-existing rows saved before macOS /tmp -> /private/tmp canonicalization
    if (
      process.platform === 'darwin' &&
      (normalized.startsWith('/private/tmp/') ||
        normalized === '/private/tmp' ||
        normalized.startsWith('/private/var/') ||
        normalized === '/private/var')
    ) {
      const unprefixed = normalized.slice('/private'.length);
      if (unprefixed && !candidateKeys.includes(unprefixed)) {
        candidateKeys.push(unprefixed);
      }
    }

    let row:
      | { commit_sha?: string | null; base_ref?: string | null; data_json: string }
      | undefined;
    for (const key of candidateKeys) {
      row = this.stmts.getRepoDNA.get(key) as
        | { commit_sha?: string | null; base_ref?: string | null; data_json: string }
        | undefined;
      if (row) break;
    }
    if (!row) return null;
    try {
      const parsed = JSON.parse(row.data_json) as RepoDNA;
      if (options?.baseRef !== undefined) {
        const expectedBaseRef = options.baseRef.trim() || null;
        const storedBaseRef = row.base_ref?.trim() || null;
        if (expectedBaseRef !== storedBaseRef) {
          return null;
        }
      }
      if (options?.commitSha !== undefined) {
        const expectedCommitSha = options.commitSha.trim();
        const storedCommitSha = (row.commit_sha ?? parsed.commitSha ?? '').trim();
        if (expectedCommitSha.length > 0 && expectedCommitSha !== storedCommitSha) {
          return null;
        }
      }
      return parsed;
    } catch {
      return null;
    }
  }

  /**
   * Recover stale runs left in status='running' after an abrupt engine shutdown or restart.
   * Runs with completed AI batch checkpoints transition to 'paused-rate-limit' (resumable);
   * others transition cleanly to 'cancelled' so the UI never gets stuck on a dead scan overlay.
   */
  public recoverOrphanRunningRuns(): number {
    const rows = this.db
      .prepare(`SELECT id FROM review_runs WHERE status = 'running'`)
      .all() as Array<{ id: string }>;
    if (rows.length === 0) return 0;

    const nowIso = new Date().toISOString();
    let recovered = 0;

    for (const row of rows) {
      const run = this.getRun(row.id);
      if (!run || run.status !== 'running') continue;

      const hasCompletedCheckpoints =
        Array.isArray(run.checkpoints) &&
        run.checkpoints.some((cp) => cp.status === 'completed');

      const updated: ReviewRun = hasCompletedCheckpoints
        ? {
            ...run,
            status: 'paused-rate-limit',
            error:
              run.error ||
              'Phiên quét trước bị gián đoạn khi khởi động lại Engine — bạn có thể tiếp tục từ checkpoint đã lưu.'
          }
        : {
            ...run,
            status: 'cancelled',
            completedAt: run.completedAt ?? nowIso,
            error: run.error || 'Phiên quét trước bị gián đoạn khi tắt ứng dụng.'
          };

      this.saveRun(updated);
      recovered++;
    }

    return recovered;
  }

  /**
   * Force-cancel a stale 'running' run directly in SQLite when it is no longer active in RAM.
   */
  public cancelStaleRunningRun(runId: string): boolean {
    const run = this.getRun(runId);
    if (!run || run.status !== 'running') return false;
    this.saveRun({
      ...run,
      status: 'cancelled',
      completedAt: run.completedAt ?? new Date().toISOString()
    });
    return true;
  }

  // --------------------------------------------------------------------------
  // AI Unit Diff-Hash Cache, Usage Ledger & Budget Settings
  // --------------------------------------------------------------------------

  public getAiBudgetSettings(): AiBudgetSettings {
    const row = this.stmts.getAiBudgetSettings.get() as { data_json: string } | undefined;
    if (!row?.data_json) return createDefaultAiBudgetSettings();
    try {
      const parsed = JSON.parse(row.data_json) as Partial<AiBudgetSettings>;
      return normalizeAiBudgetSettings(parsed);
    } catch {
      return createDefaultAiBudgetSettings();
    }
  }

  public saveAiBudgetSettings(patch: Partial<AiBudgetSettings>): AiBudgetSettings {
    const current = this.getAiBudgetSettings();
    const merged = normalizeAiBudgetSettings({
      ...current,
      ...patch,
      optimizations: {
        ...current.optimizations,
        ...(patch.optimizations ?? {})
      },
      accounts: {
        claude: {
          ...current.accounts.claude,
          ...(patch.accounts?.claude ?? {})
        },
        codex: {
          ...current.accounts.codex,
          ...(patch.accounts?.codex ?? {})
        }
      },
      updatedAt: new Date().toISOString()
    });
    this.stmts.saveAiBudgetSettings.run(JSON.stringify(merged), merged.updatedAt);
    return merged;
  }

  public getAiUnitCache(cacheKey: string): CachedAiUnitEntry | null {
    const row = this.stmts.getAiUnitCache.get(cacheKey) as
      | {
          cache_key: string;
          repo_path: string;
          unit_name: string;
          provider: 'claude-cli' | 'codex-cli';
          model: string;
          findings_json: string;
          input_tokens: number;
          output_tokens: number;
          cost_usd: number;
          created_at: string;
        }
      | undefined;
    if (!row) return null;
    try {
      const findings = JSON.parse(row.findings_json) as Finding[];
      return {
        cacheKey: row.cache_key,
        repoPath: row.repo_path,
        unitName: row.unit_name,
        provider: row.provider,
        model: row.model,
        findings: Array.isArray(findings) ? findings : [],
        inputTokens: Number(row.input_tokens ?? 0),
        outputTokens: Number(row.output_tokens ?? 0),
        costUsd: Number(row.cost_usd ?? 0),
        createdAt: row.created_at
      };
    } catch {
      return null;
    }
  }

  public saveAiUnitCache(entry: CachedAiUnitEntry): void {
    this.stmts.saveAiUnitCache.run(
      entry.cacheKey,
      normalizeRepoPath(entry.repoPath),
      entry.unitName,
      entry.provider,
      entry.model,
      JSON.stringify(entry.findings),
      Math.max(0, Math.round(entry.inputTokens)),
      Math.max(0, Math.round(entry.outputTokens)),
      Number(entry.costUsd.toFixed(6)),
      entry.createdAt
    );
  }

  public clearAiUnitCache(): number {
    const res = this.stmts.clearAiUnitCache.run() as { changes?: number };
    return Number(res.changes ?? 0);
  }

  public recordAiUsage(entry: AiUsageLogEntry): void {
    const parsedTs = Date.parse(entry.createdAt);
    const normalizedCreatedAt = Number.isFinite(parsedTs)
      ? new Date(parsedTs).toISOString()
      : new Date().toISOString();

    this.stmts.insertAiUsageLog.run(
      entry.id,
      entry.runId,
      entry.batchId,
      entry.repoName,
      entry.provider,
      entry.model,
      safeNonNegInt(entry.inputTokens),
      safeNonNegInt(entry.outputTokens),
      safeNonNegInt(entry.cacheReadTokens),
      safeNonNegInt(entry.savedInputTokens),
      safeNonNegUsd(entry.costUsd),
      safeNonNegUsd(entry.savedCostUsd),
      entry.cached ? 1 : 0,
      normalizedCreatedAt
    );
  }

  public resetAiUsageLogs(scope: 'month' | 'all' = 'month', now: Date = new Date()): number {
    if (scope === 'all') {
      const res = this.stmts.deleteAllAiUsage.run() as { changes?: number };
      return Number(res.changes ?? 0);
    }
    const { monthStartUtc, monthEndUtc } = getLocalPeriodBounds(now);
    const res = this.stmts.deleteAiUsageInRange.run(monthStartUtc, monthEndUtc) as {
      changes?: number;
    };
    return Number(res.changes ?? 0);
  }

  public getAiBudgetStatus(now: Date = new Date()): AiBudgetStatusResponse {
    const settings = this.getAiBudgetSettings();
    const { monthKey, dayKey, monthStartUtc, monthEndUtc, dayStartUtc, dayEndUtc } =
      getLocalPeriodBounds(now);

    const monthRow = this.stmts.getAiUsageSummaryInRange.get(monthStartUtc, monthEndUtc) as Record<
      string,
      number
    >;
    const dayRow = this.stmts.getAiUsageSummaryInRange.get(dayStartUtc, dayEndUtc) as Record<
      string,
      number
    >;
    const allSavedRow = this.stmts.getAiUsageAllSaved.get() as Record<string, number>;
    const cacheCountRow = this.stmts.countAiUnitCache.get() as { cnt: number };

    const monthInputTokens = Number(monthRow?.input_tokens ?? 0);
    const monthOutputTokens = Number(monthRow?.output_tokens ?? 0);
    const monthCacheReadTokens = Number(monthRow?.cache_read_tokens ?? 0);
    // `totalTokens` / `claudeTokens` / `codexTokens` track FRESH tokens (`input + output`)
    // so multi-turn prompt cache hits (billed at 0.1x) never inflate daily caps or contradict `In + Out`.
    const monthUsage = {
      inputTokens: monthInputTokens,
      outputTokens: monthOutputTokens,
      cacheReadTokens: monthCacheReadTokens,
      totalTokens: monthInputTokens + monthOutputTokens,
      costUsd: Number(Number(monthRow?.cost_usd ?? 0).toFixed(4)),
      savedTokens: Number(monthRow?.saved_tokens ?? 0),
      savedCostUsd: Number(Number(monthRow?.saved_cost_usd ?? 0).toFixed(4)),
      runsCount: Number(monthRow?.runs_count ?? 0),
      batchesCount: Number(monthRow?.batches_count ?? 0),
      cacheHits: Number(monthRow?.cache_hits ?? 0),
      claudeCostUsd: Number(Number(monthRow?.claude_cost_usd ?? 0).toFixed(4)),
      claudeTokens: Number(monthRow?.claude_tokens ?? 0),
      claudeCacheReadTokens: Number(monthRow?.claude_cache_read_tokens ?? 0),
      codexCostUsd: Number(Number(monthRow?.codex_cost_usd ?? 0).toFixed(4)),
      codexTokens: Number(monthRow?.codex_tokens ?? 0),
      codexCacheReadTokens: Number(monthRow?.codex_cache_read_tokens ?? 0)
    };

    const dayInputTokens = Number(dayRow?.input_tokens ?? 0);
    const dayOutputTokens = Number(dayRow?.output_tokens ?? 0);
    const dayCacheReadTokens = Number(dayRow?.cache_read_tokens ?? 0);
    const todayUsage = {
      inputTokens: dayInputTokens,
      outputTokens: dayOutputTokens,
      cacheReadTokens: dayCacheReadTokens,
      totalTokens: dayInputTokens + dayOutputTokens,
      costUsd: Number(Number(dayRow?.cost_usd ?? 0).toFixed(4)),
      savedTokens: Number(dayRow?.saved_tokens ?? 0),
      savedCostUsd: Number(Number(dayRow?.saved_cost_usd ?? 0).toFixed(4)),
      batchesCount: Number(dayRow?.batches_count ?? 0),
      cacheHits: Number(dayRow?.cache_hits ?? 0),
      claudeTokens: Number(dayRow?.claude_tokens ?? 0),
      claudeCacheReadTokens: Number(dayRow?.claude_cache_read_tokens ?? 0),
      codexTokens: Number(dayRow?.codex_tokens ?? 0),
      codexCacheReadTokens: Number(dayRow?.codex_cache_read_tokens ?? 0)
    };

    interface UsageLogRow {
      id: string;
      run_id: string;
      batch_id: string;
      repo_name: string;
      provider: 'claude-cli' | 'codex-cli';
      model: string;
      input_tokens: number;
      output_tokens: number;
      cache_read_tokens: number;
      saved_input_tokens: number;
      cost_usd: number;
      saved_cost_usd: number;
      cached: number;
      created_at: string;
    }

    // Fetch live paid calls separately from grouped cache hits so bulk cache hits
    // never evict real live AI calls from the 15-row Recent Logs ledger.
    const liveRows = this.stmts.getAiUsageRecentLive.all(15) as unknown as UsageLogRow[];
    const cachedSummaryRows = this.stmts.getAiUsageRecentCachedGrouped.all(5) as unknown as UsageLogRow[];

    const mapUsageRow = (r: UsageLogRow): AiUsageLogEntry => ({
      id: r.id,
      runId: r.run_id,
      batchId: r.batch_id,
      repoName: r.repo_name,
      provider: r.provider,
      model: r.model,
      inputTokens: Number(r.input_tokens ?? 0),
      outputTokens: Number(r.output_tokens ?? 0),
      cacheReadTokens: Number(r.cache_read_tokens ?? 0),
      savedInputTokens: Number(r.saved_input_tokens ?? 0),
      costUsd: Number(r.cost_usd ?? 0),
      savedCostUsd: Number(r.saved_cost_usd ?? 0),
      cached: r.cached === 1,
      createdAt: r.created_at
    });

    const maxCachedSlots = liveRows.length > 10 ? 15 - Math.min(liveRows.length, 12) : 5;
    const selectedCached = cachedSummaryRows.slice(0, maxCachedSlots).map(mapUsageRow);
    const selectedLive = liveRows.slice(0, 15 - selectedCached.length).map(mapUsageRow);

    const recentLogs: AiUsageLogEntry[] = [...selectedLive, ...selectedCached]
      .sort((a, b) => (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0))
      .slice(0, 15);

    return {
      settings,
      period: { monthKey, dayKey },
      monthUsage,
      todayUsage,
      cacheStats: {
        cachedEntries: Number(cacheCountRow?.cnt ?? 0),
        totalSavedTokens: Number(allSavedRow?.total_saved_tokens ?? 0),
        totalSavedCostUsd: Number(Number(allSavedRow?.total_saved_cost_usd ?? 0).toFixed(4))
      },
      alerts: buildBudgetAlerts(settings, monthUsage, todayUsage),
      recentLogs
    };
  }

  public close(): void {
    this.runMetaCache.clear();
    this.db.close();
  }
}

let sharedDbInstance: PrismDatabase | null = null;

export function getDb(dbPath?: string): PrismDatabase {
  if (!sharedDbInstance) {
    sharedDbInstance = new PrismDatabase(dbPath);
  }
  return sharedDbInstance;
}

export function closeDb(): void {
  if (sharedDbInstance) {
    sharedDbInstance.close();
    sharedDbInstance = null;
  }
}
