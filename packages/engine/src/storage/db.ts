import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  BatchCheckpoint,
  Finding,
  FindingDecision,
  RepoDNA,
  ReviewRun
} from '@prism/shared';

export interface FindingPatch {
  decision?: FindingDecision;
  editedMessage?: string;
}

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

export class PrismDatabase {
  private readonly db: DatabaseSync;
  public readonly dbPath: string;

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
        data_json TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_review_runs_repo_started
        ON review_runs (repo_path, started_at DESC);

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
  }

  public saveRun(run: ReviewRun): void {
    const normalizedRepoPath = normalizeRepoPath(run.repoPath);
    const toStore: ReviewRun = {
      ...run,
      repoPath: normalizedRepoPath
    };
    const stmt = this.db.prepare(`
      INSERT INTO review_runs (id, repo_path, repo_name, status, started_at, completed_at, data_json)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        repo_path = excluded.repo_path,
        repo_name = excluded.repo_name,
        status = excluded.status,
        started_at = excluded.started_at,
        completed_at = excluded.completed_at,
        data_json = excluded.data_json
    `);
    stmt.run(
      toStore.id,
      toStore.repoPath,
      toStore.repoName,
      toStore.status,
      toStore.startedAt,
      toStore.completedAt ?? null,
      JSON.stringify(toStore)
    );
  }

  public getRun(id: string): ReviewRun | null {
    const stmt = this.db.prepare(`SELECT data_json FROM review_runs WHERE id = ?`);
    const row = stmt.get(id) as { data_json: string } | undefined;
    if (!row) return null;
    try {
      return JSON.parse(row.data_json) as ReviewRun;
    } catch {
      return null;
    }
  }

  public listRuns(repoPath?: string, limit = 50): ReviewRun[] {
    let rows: Array<{ data_json: string }>;
    if (repoPath && repoPath.trim().length > 0) {
      const normalized = normalizeRepoPath(repoPath);
      const stmt = this.db.prepare(`
        SELECT data_json FROM review_runs
        WHERE repo_path = ?
        ORDER BY started_at DESC
        LIMIT ?
      `);
      rows = stmt.all(normalized, limit) as Array<{ data_json: string }>;
    } else {
      const stmt = this.db.prepare(`
        SELECT data_json FROM review_runs
        ORDER BY started_at DESC
        LIMIT ?
      `);
      rows = stmt.all(limit) as Array<{ data_json: string }>;
    }

    const runs: ReviewRun[] = [];
    for (const row of rows) {
      try {
        runs.push(JSON.parse(row.data_json) as ReviewRun);
      } catch {
        // skip corrupted row
      }
    }
    return runs;
  }

  public updateFindingDecision(
    runId: string,
    findingId: string,
    patch: FindingPatch
  ): Finding | null {
    const run = this.getRun(runId);
    if (!run) return null;

    const idx = run.findings.findIndex((f) => f.id === findingId);
    if (idx === -1) return null;

    const existing = run.findings[idx];
    const updated: Finding = {
      ...existing,
      ...(patch.decision !== undefined ? { decision: patch.decision } : {}),
      ...(patch.editedMessage !== undefined ? { editedMessage: patch.editedMessage } : {})
    };
    run.findings[idx] = updated;

    const countsByDecision: Record<FindingDecision, number> = {
      pending: 0,
      accepted: 0,
      dismissed: 0,
      'false-positive': 0
    };
    for (const f of run.findings) {
      countsByDecision[f.decision] = (countsByDecision[f.decision] ?? 0) + 1;
    }
    run.summary = {
      ...run.summary,
      countsByDecision
    };

    this.saveRun(run);
    return updated;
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
