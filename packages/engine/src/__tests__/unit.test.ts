import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_REVIEW_RULES,
  type RepoDNA,
  type ReviewRun
} from '@prism/shared';
import {
  parseUnifiedDiff,
  groupIntoAngularUnits,
  detectDuplicateAssets,
  runAngularAstRules,
  computeHealthScore,
  deduplicateFindings,
  PrismDatabase
} from '../index.js';
import type { Finding } from '@prism/shared';

describe('@prism/engine core unit checks', () => {
  it('groups Angular .ts + .html + .scss into a single component-triplet unit', () => {
    const rawDiff = [
      'diff --git a/src/app/features/orders/components/order-card/order-card.component.ts b/src/app/features/orders/components/order-card/order-card.component.ts',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/src/app/features/orders/components/order-card/order-card.component.ts',
      '@@ -0,0 +1,10 @@',
      '+import { Component } from "@angular/core";',
      '+@Component({ selector: "app-order-card", templateUrl: "./order-card.component.html" })',
      '+export class OrderCardComponent {',
      '+  load(api: any) {',
      '+    api.get().subscribe(() => {});',
      '+  }',
      '+}',
      'diff --git a/src/app/features/orders/components/order-card/order-card.component.html b/src/app/features/orders/components/order-card/order-card.component.html',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/src/app/features/orders/components/order-card/order-card.component.html',
      '@@ -0,0 +1,2 @@',
      '+<div [innerHTML]="rawHtml">{{ computeTotal(item) }}</div>',
      'diff --git a/src/app/features/orders/components/order-card/order-card.component.scss b/src/app/features/orders/components/order-card/order-card.component.scss',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/src/app/features/orders/components/order-card/order-card.component.scss',
      '@@ -0,0 +1,2 @@',
      '+.card { color: #ff00aa; }'
    ].join('\n');

    const files = parseUnifiedDiff(rawDiff);
    const { units } = groupIntoAngularUnits(files);
    expect(units).toHaveLength(1);
    expect(units[0].kind).toBe('component-triplet');
    expect(units[0].files).toHaveLength(3);

    const dna: RepoDNA = {
      repoPath: '/tmp/mock',
      repoName: 'mock',
      scannedAt: new Date().toISOString(),
      totalFilesScanned: 10,
      assets: [
        {
          id: 'shared-const-1',
          name: 'ORDER_STATUS',
          kind: 'constant',
          filePath: 'src/app/shared/constants/order.constants.ts',
          line: 1,
          exported: true,
          isSharedLocation: true,
          tokens: ['order', 'status', 'pending', 'paid'],
          literalValues: ['PENDING', 'PAID', 'CANCELLED']
        }
      ],
      folderRules: [],
      goldenPatterns: {
        diStyle: 'inject',
        stateStyle: 'signals',
        controlFlowStyle: 'modern-at',
        changeDetectionDefault: 'OnPush',
        componentStyle: 'standalone',
        sharedConstantsDirs: ['src/app/shared/constants'],
        sharedUtilsDirs: ['src/app/shared/utils'],
        sharedModelsDirs: ['src/app/shared/models'],
        sharedComponentsDirs: ['src/app/shared/components'],
        stats: {
          totalComponents: 10,
          injectCount: 10,
          constructorCount: 0,
          signalsCount: 10,
          behaviorSubjectCount: 0,
          onPushCount: 10,
          modernControlFlowCount: 10,
          legacyControlFlowCount: 0,
          standaloneCount: 10
        }
      }
    };

    const unitByFile = new Map(files.map((f) => [f.path, units[0].id]));
    const findings = runAngularAstRules(files, DEFAULT_REVIEW_RULES, dna, 'run-1', unitByFile);
    const ids = new Set(findings.map((f) => f.ruleId));

    expect(ids.has('ng-rxjs-subscribe-leak')).toBe(true);
    expect(ids.has('ng-missing-onpush')).toBe(true);
    expect(ids.has('ng-xss-innerhtml')).toBe(true);
    expect(ids.has('ng-template-method-call')).toBe(true);
    expect(ids.has('ts-explicit-any-or-ignore')).toBe(true);
    expect(ids.has('scss-hardcoded-hex')).toBe(true);

    // Value-overlap duplicate constant detection
    const dupDiff = parseUnifiedDiff(
      [
        'diff --git a/src/app/features/orders/my.const.ts b/src/app/features/orders/my.const.ts',
        'new file mode 100644',
        '--- /dev/null',
        '+++ b/src/app/features/orders/my.const.ts',
        '@@ -0,0 +1,5 @@',
        '+export const LOCAL_STATES = {',
        '+  A: "PENDING",',
        '+  B: "PAID",',
        '+  C: "CANCELLED"',
        '+};'
      ].join('\n')
    );
    const dupRes = detectDuplicateAssets(dupDiff, dna, 'run-1', new Map());
    expect(dupRes.matches).toHaveLength(1);
    expect(dupRes.matches[0].matchType).toBe('value-overlap');
    expect(dupRes.matches[0].existingAsset.name).toBe('ORDER_STATUS');
  });

  it('calibrates computeHealthScore smoothly across clean, moderate, messy, and critical-disaster PRs', () => {
    const mkFinding = (id: string, severity: Finding['severity'], decision: Finding['decision'] = 'pending'): Finding => ({
      id,
      runId: 'r1',
      unitId: 'u1',
      filePath: 'a.ts',
      line: 1,
      side: 'RIGHT',
      category: 'ast',
      severity,
      source: 'ast-100',
      ruleId: 'test',
      ruleName: 'Test',
      title: 'Test',
      message: 'Test',
      decision,
      verified: true,
      confidence: 1
    });

    // Clean PR (or all findings dismissed) -> 100
    expect(computeHealthScore([], 10)).toBe(100);
    expect(computeHealthScore([mkFinding('1', 'critical', 'dismissed')], 10)).toBe(100);

    // Light PR: 2 medium findings across 10 units -> 90..100
    const lightScore = computeHealthScore([mkFinding('1', 'medium'), mkFinding('2', 'medium')], 10);
    expect(lightScore).toBeGreaterThanOrEqual(90);
    expect(lightScore).toBeLessThanOrEqual(100);

    // Moderate PR: 3 high + 8 medium across 10 units -> 55..80
    const moderateFindings = [
      ...Array.from({ length: 3 }, (_, i) => mkFinding(`h${i}`, 'high')),
      ...Array.from({ length: 8 }, (_, i) => mkFinding(`m${i}`, 'medium'))
    ];
    const moderateScore = computeHealthScore(moderateFindings, 10);
    expect(moderateScore).toBeGreaterThanOrEqual(55);
    expect(moderateScore).toBeLessThanOrEqual(80);

    // Extreme critical-only disaster -> 5..15
    const disasterFindings = Array.from({ length: 40 }, (_, i) => mkFinding(`c${i}`, 'critical'));
    const disasterScore = computeHealthScore(disasterFindings, 5);
    expect(disasterScore).toBeGreaterThanOrEqual(5);
    expect(disasterScore).toBeLessThanOrEqual(15);

    // Deduplication preserves human findings alongside AST findings on the same line
    const astF = mkFinding('ast-1', 'high');
    const humanF: Finding = { ...mkFinding('manual-1', 'medium'), source: 'human', ruleId: 'human-review' };
    const deduped = deduplicateFindings([astF, humanF]);
    expect(deduped).toHaveLength(2);
  });

  it('recovers orphan running runs on restart and cancels stale running runs in SQLite', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prism-db-recover-'));
    const db = new PrismDatabase(path.join(tmpDir, 'test.db'));

    const mkRun = (id: string, withCompletedCheckpoint: boolean): ReviewRun => ({
      id,
      repoPath: '/tmp/repo',
      repoName: 'repo',
      pr: {
        id: `pr-${id}`,
        source: 'local-branch',
        title: `Run ${id}`,
        author: 'dev',
        baseRef: 'main',
        headRef: 'feat/test',
        additions: 10,
        deletions: 2,
        changedFiles: 1,
        updatedAt: new Date().toISOString()
      },
      provider: 'claude-cli',
      status: 'running',
      startedAt: new Date().toISOString(),
      summary: {
        totalFiles: 1,
        noiseFilesCollapsed: 0,
        logicalUnits: 1,
        highRiskUnits: 0,
        totalAdditions: 10,
        totalDeletions: 2,
        healthScore: 95,
        countsByCategory: { duplicate: 0, structure: 0, consistency: 0, ast: 0, 'ai-logic': 0, security: 0 },
        countsBySeverity: { critical: 0, high: 0, medium: 0, low: 0, info: 0 },
        countsByDecision: { pending: 0, accepted: 0, dismissed: 0, 'false-positive': 0 }
      },
      units: [],
      clusters: [],
      findings: [],
      consistencyMetrics: [],
      duplicates: [],
      checkpoints: withCompletedCheckpoint
        ? [
            {
              batchId: 'b1',
              provider: 'claude-cli',
              auditorName: 'Auditor',
              unitIds: ['u1'],
              status: 'completed',
              findingsCount: 1,
              updatedAt: new Date().toISOString()
            }
          ]
        : []
    });

    try {
      // 1. Direct stale cancel fallback when run is no longer in RAM
      db.saveRun(mkRun('run-stale-cancel', false));
      expect(db.cancelStaleRunningRun('run-stale-cancel')).toBe(true);
      expect(db.getRun('run-stale-cancel')?.status).toBe('cancelled');
      expect(db.cancelStaleRunningRun('run-stale-cancel')).toBe(false);

      // 2. Startup recovery: uncheckpointed -> cancelled, checkpointed -> paused-rate-limit
      db.saveRun(mkRun('run-orphan-empty', false));
      db.saveRun(mkRun('run-orphan-cp', true));
      const recovered = db.recoverOrphanRunningRuns();
      expect(recovered).toBe(2);
      expect(db.getRun('run-orphan-empty')?.status).toBe('cancelled');
      expect(db.getRun('run-orphan-cp')?.status).toBe('paused-rate-limit');
      expect(db.recoverOrphanRunningRuns()).toBe(0);
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
