import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  BatchCheckpoint,
  BatchFindingUpdateItem,
  BatchFindingUpdateResponse,
  Finding,
  FindingDecision,
  RepoDNA,
  ReviewRun,
  ReviewRunSummary
} from '@prism/shared';

export interface FindingPatch {
  decision?: FindingDecision;
  editedMessage?: string;
}

interface DecisionRow {
  finding_id: string;
  decision: string;
  edited_message: string | null;
}

interface CachedRunMeta {
  status: ReviewRun['status'];
  completedAt: string | null;
  totalFindings: number;
  findings: Finding[];
  findingsById: Map<string, Finding>;
  activeUnits: number;
  avgDrift: number;
}

const MAX_CACHED_RUN_META = 16;

function normalizeRepoPath(repoPath: string): string {
  if (!repoPath) return repoPath;
  return path.resolve(repoPath);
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
    ...(run.error !== undefined ? { error: run.error } : {})
  };
}

function computeActiveUnitsAndDrift(run: ReviewRun): { activeUnits: number; avgDrift: number } {
  const activeUnits = Math.max(1, run.units.filter((u) => u.riskTier !== 'noise').length);
  const avgDrift =
    run.consistencyMetrics.length > 0
      ? run.consistencyMetrics.reduce((acc, m) => acc + m.driftScore, 0) /
        run.consistencyMetrics.length
      : 0;
  return { activeUnits, avgDrift };
}

function computeCountsAndHealthScore(
  findings: Finding[],
  decisionOverrides: Map<string, { decision: FindingDecision; editedMessage?: string }> | null,
  activeUnits: number,
  avgDrift: number
): { countsByDecision: Record<FindingDecision, number>; healthScore: number } {
  const countsByDecision: Record<FindingDecision, number> = {
    pending: 0,
    accepted: 0,
    dismissed: 0,
    'false-positive': 0
  };

  let activeCritical = 0;
  let activeHigh = 0;
  let activeMedium = 0;
  let activeLow = 0;

  for (const f of findings) {
    const decision = decisionOverrides?.get(f.id)?.decision ?? f.decision;
    countsByDecision[decision] = (countsByDecision[decision] ?? 0) + 1;
    if (decision !== 'dismissed' && decision !== 'false-positive') {
      if (f.severity === 'critical') activeCritical++;
      else if (f.severity === 'high') activeHigh++;
      else if (f.severity === 'medium') activeMedium++;
      else if (f.severity === 'low') activeLow++;
    }
  }

  const weightedPenalty =
    activeCritical * 6.5 +
    activeHigh * 3.5 +
    activeMedium * 1.4 +
    activeLow * 0.4 +
    avgDrift * 0.35;

  const healthScore =
    weightedPenalty <= 0
      ? 100
      : Math.round(
          Math.max(
            5,
            Math.min(99, 100 * Math.exp(-weightedPenalty / Math.max(36, activeUnits * 2.4)))
          )
        );

  return { countsByDecision, healthScore };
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

export class PrismDatabase {
  private readonly db: DatabaseSync;
  public readonly dbPath: string;
  private readonly runMetaCache = new Map<string, CachedRunMeta>();

  constructor(dbPath: string = resolveDefaultDbPath()) {
    this.dbPath = dbPath;
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;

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
        PRIMARY KEY (run_id, finding_id)
      );

      CREATE INDEX IF NOT EXISTS idx_finding_decisions_run
        ON finding_decisions(run_id);

      CREATE TABLE IF NOT EXISTS repo_dna_cache (
        repo_path TEXT PRIMARY KEY,
        scanned_at TEXT NOT NULL,
        commit_sha TEXT,
        data_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS batch_checkpoints (
        run_id TEXT NOT NULL,
        batch_id TEXT NOT NULL,
        data_json TEXT NOT NULL,
        PRIMARY KEY (run_id, batch_id)
      );
    `);

    // Safe migration for pre-existing DBs created before summary_json column was added
    const cols = this.db.prepare(`PRAGMA table_info(review_runs)`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'summary_json')) {
      this.db.exec(`ALTER TABLE review_runs ADD COLUMN summary_json TEXT;`);
    }
  }

  private cacheRunMeta(run: ReviewRun): CachedRunMeta {
    const findingsById = new Map<string, Finding>();
    for (const f of run.findings) {
      findingsById.set(f.id, f);
    }
    const { activeUnits, avgDrift } = computeActiveUnitsAndDrift(run);
    const meta: CachedRunMeta = {
      status: run.status,
      completedAt: run.completedAt ?? null,
      totalFindings: run.findings.length,
      findings: run.findings,
      findingsById,
      activeUnits,
      avgDrift
    };
    if (this.runMetaCache.size >= MAX_CACHED_RUN_META && !this.runMetaCache.has(run.id)) {
      const oldestKey = this.runMetaCache.keys().next().value;
      if (oldestKey !== undefined) {
        this.runMetaCache.delete(oldestKey);
      }
    }
    this.runMetaCache.set(run.id, meta);
    return meta;
  }

  private loadDecisionMap(
    runId: string
  ): Map<string, { decision: FindingDecision; editedMessage?: string }> {
    const stmt = this.db.prepare(`
      SELECT finding_id, decision, edited_message
      FROM finding_decisions
      WHERE run_id = ?
    `);
    const rows = stmt.all(runId) as unknown as DecisionRow[];
    const map = new Map<string, { decision: FindingDecision; editedMessage?: string }>();
    for (const row of rows) {
      map.set(row.finding_id, {
        decision: row.decision as FindingDecision,
        ...(row.edited_message !== null ? { editedMessage: row.edited_message } : {})
      });
    }
    return map;
  }

  private loadRunMetaAndSummary(
    runId: string
  ): { meta: CachedRunMeta; summaryProjection: ReviewRun } | null {
    const headerStmt = this.db.prepare(`
      SELECT status, completed_at, summary_json
      FROM review_runs
      WHERE id = ?
    `);
    const header = headerStmt.get(runId) as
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

    // Cache miss or legacy row without summary_json: load full data_json once
    const dataRow = this.db
      .prepare(`SELECT data_json FROM review_runs WHERE id = ?`)
      .get(runId) as { data_json: string } | undefined;
    if (!dataRow) return null;

    try {
      const fullRun = JSON.parse(dataRow.data_json) as ReviewRun;
      const meta = this.cacheRunMeta(fullRun);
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
    const summaryProjection = buildRunSummaryProjection(stripped);
    const nowIso = new Date().toISOString();

    const upsertRunStmt = this.db.prepare(`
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
    `);

    const clearDecisionsStmt = this.db.prepare(`DELETE FROM finding_decisions WHERE run_id = ?`);
    const insertDecisionStmt = this.db.prepare(`
      INSERT INTO finding_decisions (run_id, finding_id, decision, edited_message, updated_at)
      VALUES (?, ?, ?, ?, ?)
    `);

    this.db.exec('BEGIN IMMEDIATE');
    try {
      upsertRunStmt.run(
        stripped.id,
        stripped.repoPath,
        stripped.repoName,
        stripped.status,
        stripped.startedAt,
        stripped.completedAt ?? null,
        JSON.stringify(stripped),
        JSON.stringify(summaryProjection)
      );

      clearDecisionsStmt.run(stripped.id);
      for (const f of stripped.findings) {
        if (f.decision !== 'pending' || f.editedMessage !== undefined) {
          insertDecisionStmt.run(
            stripped.id,
            f.id,
            f.decision,
            f.editedMessage ?? null,
            nowIso
          );
        }
      }

      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    this.cacheRunMeta(stripped);
  }

  public getRunRepoPath(id: string): string | null {
    const row = this.db
      .prepare(`SELECT repo_path FROM review_runs WHERE id = ?`)
      .get(id) as { repo_path: string } | undefined;
    return row ? row.repo_path : null;
  }

  public getRun(id: string): ReviewRun | null {
    const stmt = this.db.prepare(`SELECT data_json FROM review_runs WHERE id = ?`);
    const row = stmt.get(id) as { data_json: string } | undefined;
    if (!row) return null;

    let run: ReviewRun;
    try {
      run = JSON.parse(row.data_json) as ReviewRun;
    } catch {
      return null;
    }

    const decisionMap = this.loadDecisionMap(id);
    if (decisionMap.size > 0) {
      for (let i = 0; i < run.findings.length; i++) {
        const f = run.findings[i];
        const ov = decisionMap.get(f.id);
        if (ov) {
          run.findings[i] = {
            ...f,
            decision: ov.decision,
            ...(ov.editedMessage !== undefined ? { editedMessage: ov.editedMessage } : {})
          };
        }
      }
    }

    const { activeUnits, avgDrift } = computeActiveUnitsAndDrift(run);
    const { countsByDecision, healthScore } = computeCountsAndHealthScore(
      run.findings,
      null,
      activeUnits,
      avgDrift
    );
    run.summary = {
      ...run.summary,
      countsByDecision,
      healthScore
    };

    this.cacheRunMeta(run);
    return run;
  }

  public listRuns(repoPath?: string, limit = 50): ReviewRun[] {
    interface ListRow {
      id: string;
      summary_json: string | null;
      fallback_data_json: string | null;
    }

    let rows: ListRow[];
    if (repoPath && repoPath.trim().length > 0) {
      const normalized = normalizeRepoPath(repoPath);
      const stmt = this.db.prepare(`
        SELECT
          id,
          summary_json,
          CASE WHEN summary_json IS NULL THEN data_json ELSE NULL END AS fallback_data_json
        FROM review_runs
        WHERE repo_path = ?
        ORDER BY started_at DESC
        LIMIT ?
      `);
      rows = stmt.all(normalized, limit) as unknown as ListRow[];
    } else {
      const stmt = this.db.prepare(`
        SELECT
          id,
          summary_json,
          CASE WHEN summary_json IS NULL THEN data_json ELSE NULL END AS fallback_data_json
        FROM review_runs
        ORDER BY started_at DESC
        LIMIT ?
      `);
      rows = stmt.all(limit) as unknown as ListRow[];
    }

    const runs: ReviewRun[] = [];
    const backfillSummaryStmt = this.db.prepare(
      `UPDATE review_runs SET summary_json = ? WHERE id = ?`
    );
    const backfillDecisionStmt = this.db.prepare(`
      INSERT OR IGNORE INTO finding_decisions (run_id, finding_id, decision, edited_message, updated_at)
      VALUES (?, ?, ?, ?, ?)
    `);

    for (const row of rows) {
      if (row.summary_json) {
        try {
          runs.push(JSON.parse(row.summary_json) as ReviewRun);
          continue;
        } catch {
          // Fall through to fallback if summary_json was corrupted
        }
      }

      if (row.fallback_data_json) {
        try {
          const full = JSON.parse(row.fallback_data_json) as ReviewRun;
          const projection = buildRunSummaryProjection(full);
          const nowIso = new Date().toISOString();
          backfillSummaryStmt.run(JSON.stringify(projection), row.id);
          for (const f of full.findings) {
            if (f.decision !== 'pending' || f.editedMessage !== undefined) {
              backfillDecisionStmt.run(
                row.id,
                f.id,
                f.decision,
                f.editedMessage ?? null,
                nowIso
              );
            }
          }
          runs.push(projection);
        } catch {
          // skip corrupted row
        }
      }
    }

    // Overlay live decision counts from finding_decisions in a single aggregate query
    if (runs.length > 0) {
      const placeholders = runs.map(() => '?').join(', ');
      const aggStmt = this.db.prepare(`
        SELECT run_id, decision, COUNT(*) AS cnt
        FROM finding_decisions
        WHERE run_id IN (${placeholders})
        GROUP BY run_id, decision
      `);
      const aggRows = aggStmt.all(...runs.map((r) => r.id)) as Array<{
        run_id: string;
        decision: string;
        cnt: number;
      }>;

      const byRun = new Map<string, Partial<Record<FindingDecision, number>>>();
      for (const ar of aggRows) {
        let counts = byRun.get(ar.run_id);
        if (!counts) {
          counts = {};
          byRun.set(ar.run_id, counts);
        }
        counts[ar.decision as FindingDecision] = Number(ar.cnt);
      }

      for (const run of runs) {
        const live = byRun.get(run.id);
        if (!live) continue;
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

  public updateFindingDecision(
    runId: string,
    findingId: string,
    patch: FindingPatch
  ): Finding | null {
    const loaded = this.loadRunMetaAndSummary(runId);
    if (!loaded) return null;

    const { meta, summaryProjection } = loaded;
    const baseFinding = meta.findingsById.get(findingId);
    if (!baseFinding) return null;

    const existingRow = this.db
      .prepare(`
        SELECT finding_id, decision, edited_message
        FROM finding_decisions
        WHERE run_id = ? AND finding_id = ?
      `)
      .get(runId, findingId) as DecisionRow | undefined;

    const nextDecision: FindingDecision =
      patch.decision !== undefined
        ? patch.decision
        : existingRow
          ? (existingRow.decision as FindingDecision)
          : baseFinding.decision;

    const nextEditedMessage: string | undefined =
      patch.editedMessage !== undefined
        ? patch.editedMessage
        : existingRow && existingRow.edited_message !== null
          ? existingRow.edited_message
          : baseFinding.editedMessage;

    const nowIso = new Date().toISOString();

    this.db
      .prepare(`
        INSERT INTO finding_decisions (run_id, finding_id, decision, edited_message, updated_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(run_id, finding_id) DO UPDATE SET
          decision = excluded.decision,
          edited_message = excluded.edited_message,
          updated_at = excluded.updated_at
      `)
      .run(runId, findingId, nextDecision, nextEditedMessage ?? null, nowIso);

    const decisionMap = this.loadDecisionMap(runId);
    const { countsByDecision, healthScore } = computeCountsAndHealthScore(
      meta.findings,
      decisionMap,
      meta.activeUnits,
      meta.avgDrift
    );

    const nextProjection: ReviewRun = {
      ...summaryProjection,
      summary: {
        ...summaryProjection.summary,
        countsByDecision,
        healthScore
      }
    };

    this.db
      .prepare(`UPDATE review_runs SET summary_json = ? WHERE id = ?`)
      .run(JSON.stringify(nextProjection), runId);

    return {
      ...baseFinding,
      decision: nextDecision,
      ...(nextEditedMessage !== undefined ? { editedMessage: nextEditedMessage } : {})
    };
  }

  public batchUpdateFindingDecisions(
    runId: string,
    updates: BatchFindingUpdateItem[]
  ): BatchFindingUpdateResponse | null {
    const loaded = this.loadRunMetaAndSummary(runId);
    if (!loaded) return null;

    const { meta, summaryProjection } = loaded;
    const nowIso = new Date().toISOString();

    const upsertStmt = this.db.prepare(`
      INSERT INTO finding_decisions (run_id, finding_id, decision, edited_message, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(run_id, finding_id) DO UPDATE SET
        decision = excluded.decision,
        edited_message = excluded.edited_message,
        updated_at = excluded.updated_at
    `);
    const updateSummaryStmt = this.db.prepare(
      `UPDATE review_runs SET summary_json = ? WHERE id = ?`
    );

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

        const nextEditedMessage: string | undefined =
          item.editedMessage !== undefined
            ? item.editedMessage
            : current?.editedMessage ?? baseFinding.editedMessage;

        upsertStmt.run(
          runId,
          item.findingId,
          nextDecision,
          nextEditedMessage ?? null,
          nowIso
        );

        decisionMap.set(item.findingId, {
          decision: nextDecision,
          ...(nextEditedMessage !== undefined ? { editedMessage: nextEditedMessage } : {})
        });

        updatedById.set(item.findingId, {
          ...baseFinding,
          decision: nextDecision,
          ...(nextEditedMessage !== undefined ? { editedMessage: nextEditedMessage } : {})
        });
      }

      const { countsByDecision, healthScore } = computeCountsAndHealthScore(
        meta.findings,
        decisionMap,
        meta.activeUnits,
        meta.avgDrift
      );

      nextSummary = {
        ...summaryProjection.summary,
        countsByDecision,
        healthScore
      };

      const nextProjection: ReviewRun = {
        ...summaryProjection,
        summary: nextSummary
      };

      updateSummaryStmt.run(JSON.stringify(nextProjection), runId);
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
    const stmt = this.db.prepare(`
      INSERT INTO batch_checkpoints (run_id, batch_id, data_json)
      VALUES (?, ?, ?)
      ON CONFLICT(run_id, batch_id) DO UPDATE SET
        data_json = excluded.data_json
    `);
    stmt.run(runId, cp.batchId, JSON.stringify(cp));
  }

  public getCheckpoints(runId: string): BatchCheckpoint[] {
    const stmt = this.db.prepare(`
      SELECT data_json FROM batch_checkpoints
      WHERE run_id = ?
      ORDER BY batch_id ASC
    `);
    const rows = stmt.all(runId) as Array<{ data_json: string }>;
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

  public saveRepoDNA(dna: RepoDNA): void {
    const normalizedRepoPath = normalizeRepoPath(dna.repoPath);
    const toStore: RepoDNA = {
      ...dna,
      repoPath: normalizedRepoPath
    };
    const stmt = this.db.prepare(`
      INSERT INTO repo_dna_cache (repo_path, scanned_at, commit_sha, data_json)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(repo_path) DO UPDATE SET
        scanned_at = excluded.scanned_at,
        commit_sha = excluded.commit_sha,
        data_json = excluded.data_json
    `);
    stmt.run(
      toStore.repoPath,
      toStore.scannedAt,
      toStore.commitSha ?? null,
      JSON.stringify(toStore)
    );
  }

  public getRepoDNA(repoPath: string): RepoDNA | null {
    const normalized = normalizeRepoPath(repoPath);
    const stmt = this.db.prepare(`
      SELECT data_json FROM repo_dna_cache WHERE repo_path = ?
    `);
    const row = stmt.get(normalized) as { data_json: string } | undefined;
    if (!row) return null;
    try {
      return JSON.parse(row.data_json) as RepoDNA;
    } catch {
      return null;
    }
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
