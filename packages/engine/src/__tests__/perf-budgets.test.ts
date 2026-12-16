import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'vitest';
import type { ReviewRun } from '@prism/shared';
import { parseUnifiedDiff } from '../git/diff-parser.js';
import { PrismDatabase } from '../storage/db.js';

function generateSyntheticUnifiedDiff(fileCount: number, linesPerFile: number): string {
  const chunks: string[] = [];
  for (let i = 0; i < fileCount; i++) {
    const filePath = `src/app/features/mod-${i % 8}/item-${i}.component.ts`;
    chunks.push(
      `diff --git a/${filePath} b/${filePath}`,
      `new file mode 100644`,
      `index 0000000..1111111`,
      `--- /dev/null`,
      `+++ b/${filePath}`,
      `@@ -0,0 +1,${linesPerFile} @@`,
    );
    for (let l = 1; l <= linesPerFile; l++) {
      chunks.push(`+export const val_${i}_${l} = ${l};`);
    }
  }
  return `${chunks.join('\n')}\n`;
}

function buildSyntheticRun(id: string, unitsCount: number, findingsCount: number): ReviewRun {
  const now = new Date().toISOString();
  const units = Array.from({ length: unitsCount }, (_, idx) => {
    const filePath = `src/features/area-${idx % 5}/unit-${idx}.service.ts`;
    return {
      id: `u-${idx}`,
      name: `FeatureUnit${idx}`,
      basePath: `src/features/area-${idx % 5}/unit-${idx}`,
      featureCluster: `area-${idx % 5}`,
      kind: 'service' as const,
      riskTier: (idx % 4 === 0 ? 'high' : 'medium') as 'high' | 'medium',
      riskScore: 50,
      riskReasons: ['Service modification'],
      totalAdditions: 40,
      totalDeletions: 5,
      blastRadius: [],
      findingCounts: { duplicate: 0, structure: 0, consistency: 0, ast: 0, ai: 0, total: 0 },
      files: [
        {
          path: filePath,
          status: 'modified' as const,
          role: 'service' as const,
          language: 'typescript' as const,
          additions: 40,
          deletions: 5,
          isBinary: false,
          isNoise: false,
          newContent: 'x'.repeat(2048),
          hunks: [
            {
              header: '@@ -1,2 +1,10 @@',
              oldStart: 1,
              oldCount: 2,
              newStart: 1,
              newCount: 10,
              lines: Array.from({ length: 10 }, (_, l) => ({
                type: 'add' as const,
                content: `  const item${l} = ${l};`,
                oldLineNumber: null,
                newLineNumber: l + 1,
              })),
            },
          ],
        },
      ],
    };
  });

  const findings = Array.from({ length: findingsCount }, (_, idx) => {
    const unitIdx = idx % unitsCount;
    units[unitIdx].findingCounts.ast += 1;
    units[unitIdx].findingCounts.total += 1;
    return {
      id: `${id}-f-${idx}`,
      runId: id,
      unitId: `u-${unitIdx}`,
      ruleId: 'ng-rxjs-subscribe-leak',
      ruleName: 'RxJS subscribe leak',
      source: 'ast-100' as const,
      category: 'ast' as const,
      severity: (idx % 3 === 0 ? 'high' : 'medium') as 'high' | 'medium',
      side: 'RIGHT' as const,
      verified: true,
      confidence: 1.0,
      title: `Synthetic finding ${idx}`,
      message: `Potential leak at line ${idx + 1}`,
      filePath: `src/features/area-${unitIdx % 5}/unit-${unitIdx}.service.ts`,
      line: idx + 1,
      decision: 'pending' as const,
    };
  });

  return {
    id,
    repoPath: '/tmp/perf-budget-repo',
    repoName: 'perf-budget-repo',
    pr: {
      id: `pr-${id}`,
      source: 'local-branch',
      title: `Perf run ${id}`,
      author: 'perf-bot',
      baseRef: 'main',
      headRef: `feat/${id}`,
      state: 'LOCAL',
      additions: unitsCount * 40,
      deletions: unitsCount * 5,
      changedFiles: unitsCount,
      updatedAt: now,
      labels: [],
    },
    provider: 'ast-only',
    status: 'completed',
    startedAt: now,
    completedAt: now,
    units,
    clusters: [],
    findings,
    duplicates: [],
    consistencyMetrics: [],
    checkpoints: [],
    summary: {
      totalFiles: unitsCount,
      logicalUnits: unitsCount,
      highRiskUnits: units.filter((u) => u.riskTier === 'high').length,
      noiseFilesCollapsed: 0,
      totalAdditions: unitsCount * 40,
      totalDeletions: unitsCount * 5,
      healthScore: 75,
      countsBySeverity: {
        critical: 0,
        high: Math.ceil(findingsCount / 3),
        medium: findingsCount - Math.ceil(findingsCount / 3),
        low: 0,
        info: 0,
      },
      countsByCategory: {
        duplicate: 0,
        structure: 0,
        consistency: 0,
        ast: findingsCount,
        'ai-logic': 0,
        security: 0,
      },
      countsByDecision: { pending: findingsCount, accepted: 0, dismissed: 0, 'false-positive': 0 },
    },
  };
}

describe('Engine Performance & Payload Budgets (CI Regression Guard)', () => {
  const tmpDirs: string[] = [];

  afterEach(() => {
    while (tmpDirs.length > 0) {
      fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('parses a 250-file / 15,000-line unified diff within budget (< 1500ms)', () => {
    const rawDiff = generateSyntheticUnifiedDiff(250, 60);
    const start = performance.now();
    const parsed = parseUnifiedDiff(rawDiff);
    const elapsedMs = performance.now() - start;

    assert.equal(parsed.length, 250);
    assert.equal(parsed[0].additions, 60);
    assert.ok(elapsedMs < 1500, `parseUnifiedDiff(250 files, 15k lines) took ${elapsedMs.toFixed(1)}ms (budget < 1500ms)`);
  });

  it('keeps SQLite listRuns, getRun, payload stripping, and batch triage fast at 50 persisted runs', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prism-perf-db-'));
    tmpDirs.push(dir);
    const db = new PrismDatabase(path.join(dir, 'perf.db'));

    try {
      const runIds: string[] = [];
      for (let i = 0; i < 50; i++) {
        const id = `run-perf-${String(i).padStart(3, '0')}`;
        db.saveRun(buildSyntheticRun(id, 30, 50));
        runIds.push(id);
      }

      // 1. listRuns must stay summary-only (no heavy units/findings) and fast even with 50 runs
      const tList = performance.now();
      const listed = db.listRuns();
      const listMs = performance.now() - tList;
      assert.equal(listed.length, 50);
      assert.equal(listed[0].units.length, 0);
      assert.equal(listed[0].findings.length, 0);
      assert.ok(listMs < 500, `db.listRuns() across 50 runs took ${listMs.toFixed(1)}ms (budget < 500ms)`);

      // 2. getRun must strip raw newContent and stay fast
      const targetId = runIds[25];
      const tGet = performance.now();
      const loaded = db.getRun(targetId);
      const getMs = performance.now() - tGet;
      assert.ok(loaded);
      assert.equal(loaded.units.length, 30);
      assert.equal(loaded.findings.length, 50);
      assert.equal(
        loaded.units.some((u) => u.files.some((f) => Boolean(f.newContent))),
        false,
        'Persisted runs must strip raw newContent to keep DB & HTTP payloads lean',
      );
      assert.ok(getMs < 500, `db.getRun() took ${getMs.toFixed(1)}ms (budget < 500ms)`);

      // 3. Batch transactional finding updates across 50 findings must be fast
      const updates = loaded.findings.map((f) => ({
        findingId: f.id,
        decision: 'accepted' as const,
      }));
      const tBatch = performance.now();
      const updated = db.batchUpdateFindingDecisions(targetId, updates);
      const batchMs = performance.now() - tBatch;
      assert.ok(updated);
      assert.equal(updated.summary.countsByDecision.accepted, 50);
      assert.ok(batchMs < 500, `db.batchUpdateFindingDecisions(50) took ${batchMs.toFixed(1)}ms (budget < 500ms)`);
    } finally {
      db.close();
    }
  });
});
