import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { AngularUnit, Finding, ReviewRun } from '@prism/shared';
import {
  applyCrossExamToRun,
  runCrossExamination,
  selectDefenseProviderForFinding,
  selectTargetFindings,
  type CrossExamRunnerRequest
} from '../ai/cross-exam.js';
import { PrismDatabase } from '../storage/db.js';

function makeFinding(overrides: Partial<Finding> & { id: string }): Finding {
  return {
    id: overrides.id,
    runId: overrides.runId ?? 'run-test-1',
    unitId: overrides.unitId ?? 'unit-order',
    filePath: overrides.filePath ?? 'src/app/features/orders/order-list.component.ts',
    line: overrides.line ?? 12,
    side: overrides.side ?? 'RIGHT',
    category: overrides.category ?? 'ast',
    severity: overrides.severity ?? 'high',
    source: overrides.source ?? 'claude-cli',
    ruleId: overrides.ruleId ?? 'ng-rxjs-subscribe-leak',
    ruleName: overrides.ruleName ?? 'RxJS .subscribe() có nguy cơ Memory Leak',
    title: overrides.title ?? 'Subscribe thiếu cơ chế hủy stream',
    message:
      overrides.message ??
      'Gọi .subscribe() trong Component mà không có takeUntilDestroyed() hoặc unsubscribe.',
    suggestion: overrides.suggestion,
    codeSnippet: overrides.codeSnippet,
    decision: overrides.decision ?? 'pending',
    verified: overrides.verified ?? true,
    confidence: overrides.confidence ?? 0.9,
    shadow: overrides.shadow,
    evidenceQuote: overrides.evidenceQuote
  };
}

function makeUnit(filePath: string, diffLines: Array<{ line: number; content: string }>): AngularUnit {
  return {
    id: 'unit-order',
    name: 'OrderListComponent',
    basePath: filePath.replace(/\.ts$/, ''),
    featureCluster: 'orders',
    kind: 'component-triplet',
    riskTier: 'high',
    riskScore: 76,
    riskReasons: ['RxJS subscription in component'],
    files: [
      {
        path: filePath,
        status: 'modified',
        role: 'component-ts',
        additions: diffLines.length,
        deletions: 0,
        isBinary: false,
        isNoise: false,
        hunks: [
          {
            header: `@@ -1,0 +1,${Math.max(1, diffLines.length)} @@`,
            oldStart: 1,
            oldCount: 0,
            newStart: 1,
            newCount: diffLines.length,
            lines: diffLines.map((dl) => ({
              type: 'add',
              content: dl.content,
              oldLineNumber: null,
              newLineNumber: dl.line
            }))
          }
        ]
      }
    ],
    totalAdditions: diffLines.length,
    totalDeletions: 0,
    blastRadius: [],
    findingCounts: {
      duplicate: 0,
      structure: 0,
      consistency: 0,
      ast: 0,
      ai: 0,
      total: 0
    }
  };
}

function makeRun(params: {
  repoPath: string;
  findings: Finding[];
  units?: AngularUnit[];
  provider?: ReviewRun['provider'];
}): ReviewRun {
  return {
    id: 'run-test-1',
    repoPath: params.repoPath,
    repoName: 'demo/angular-app',
    pr: {
      id: 'pr-101',
      source: 'github-pr',
      number: 101,
      title: 'feat(orders): live order stream & checkout validation',
      author: 'dev-user',
      baseRef: 'main',
      headRef: 'feat/orders-stream',
      additions: 48,
      deletions: 6,
      changedFiles: 2,
      updatedAt: '2026-12-06T10:00:00.000Z'
    },
    provider: params.provider ?? 'both',
    status: 'completed',
    startedAt: '2026-12-06T10:00:00.000Z',
    completedAt: '2026-12-06T10:00:05.000Z',
    summary: {
      totalFiles: 2,
      noiseFilesCollapsed: 0,
      logicalUnits: 1,
      highRiskUnits: 1,
      totalAdditions: 48,
      totalDeletions: 6,
      healthScore: 72,
      countsByCategory: {
        duplicate: 0,
        structure: 0,
        consistency: 0,
        ast: 1,
        'ai-logic': 2,
        security: 0
      },
      countsBySeverity: {
        critical: 1,
        high: 1,
        medium: 1,
        low: 0,
        info: 0
      },
      countsByDecision: {
        pending: params.findings.length,
        accepted: 0,
        dismissed: 0,
        'false-positive': 0
      }
    },
    units: params.units ?? [],
    clusters: [],
    findings: params.findings,
    consistencyMetrics: [],
    duplicates: [],
    checkpoints: []
  };
}

describe('Feature #1 — Cross-Examination Council (Claude <-> Codex)', () => {
  it('selects opposite defense provider to prevent confirmation bias (claude -> codex, codex -> claude)', async () => {
    const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'prism-xexam-opp-'));
    try {
      const filePath = 'src/app/features/orders/order-list.component.ts';
      const absFile = path.join(tmpRepo, filePath);
      fs.mkdirSync(path.dirname(absFile), { recursive: true });
      fs.writeFileSync(
        absFile,
        [
          "import { Component } from '@angular/core';",
          '@Component({ selector: "app-order-list", template: "" })',
          'export class OrderListComponent {',
          '  load() {',
          '    this.api.getOrders().subscribe(list => this.items = list);',
          '    this.api.submit(this.payload).subscribe();',
          '  }',
          '}'
        ].join('\n'),
        'utf8'
      );

      const claudeFinding = makeFinding({
        id: 'f-claude-1',
        source: 'claude-cli',
        filePath,
        line: 5,
        severity: 'critical',
        evidenceQuote: 'this.api.getOrders().subscribe'
      });
      const codexFinding = makeFinding({
        id: 'f-codex-1',
        source: 'codex-cli',
        filePath,
        line: 6,
        severity: 'high',
        category: 'ai-logic',
        ruleId: 'ai-logic',
        title: 'Double submit khi nhấn liên tiếp',
        message: 'Không chặn nút submit khi request đang pending.',
        evidenceQuote: 'this.api.submit(this.payload).subscribe()'
      });

      // Unit-level verification of opposite selection
      expect(
        selectDefenseProviderForFinding(claudeFinding, {
          requestedProvider: 'auto',
          availability: { claude: true, codex: true }
        }).defenseProvider
      ).toBe('codex-cli');
      expect(
        selectDefenseProviderForFinding(codexFinding, {
          requestedProvider: 'auto',
          availability: { claude: true, codex: true }
        }).defenseProvider
      ).toBe('claude-cli');

      const run = makeRun({
        repoPath: tmpRepo,
        findings: [claudeFinding, codexFinding]
      });

      const recordedCalls: Array<{ provider: string; findingIds: string[] }> = [];
      const report = await runCrossExamination({
        run,
        request: { defenseProvider: 'auto' },
        runnerOverride: async (req: CrossExamRunnerRequest) => {
          recordedCalls.push({
            provider: req.provider,
            findingIds: req.findings.map((f) => f.id)
          });
          return {
            verdicts: req.findings.map((f) => ({
              findingId: f.id,
              status: 'verified-consensus' as const,
              defenseArgument: `Phản biện từ ${req.provider}: không thấy cơ chế bảo vệ ở file thật.`,
              judgeVerdict: 'Đồng thuận giữ lỗi.',
              confidenceAfter: 0.91,
              recommendedAction: 'keep' as const
            }))
          };
        }
      });

      expect(report.mode).toBe('live-cli');
      expect(recordedCalls).toEqual([
        { provider: 'codex-cli', findingIds: ['f-claude-1'] },
        { provider: 'claude-cli', findingIds: ['f-codex-1'] }
      ]);

      const vClaude = report.verdicts.find((v) => v.findingId === 'f-claude-1');
      const vCodex = report.verdicts.find((v) => v.findingId === 'f-codex-1');
      expect(vClaude?.prosecutorProvider).toBe('claude-cli');
      expect(vClaude?.defenseProvider).toBe('codex-cli');
      expect(vCodex?.prosecutorProvider).toBe('codex-cli');
      expect(vCodex?.defenseProvider).toBe('claude-cli');
    } finally {
      fs.rmSync(tmpRepo, { recursive: true, force: true });
    }
  });

  it('parses live runner verdicts (verified-consensus, disputed, refuted), computes summary, logs DB usage, and applies to run', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prism-xexam-live-'));
    const db = new PrismDatabase(path.join(tmpDir, 'prism.db'));
    try {
      const f1 = makeFinding({
        id: 'f-1',
        source: 'claude-cli',
        severity: 'critical',
        line: 5
      });
      const f2 = makeFinding({
        id: 'f-2',
        source: 'claude-cli',
        severity: 'high',
        category: 'ai-logic',
        ruleId: 'ai-logic',
        title: 'Race condition khi đổi filter nhanh',
        line: 9
      });
      const f3 = makeFinding({
        id: 'f-3',
        source: 'claude-cli',
        severity: 'medium',
        ruleId: 'ng-missing-onpush',
        title: 'Thiếu OnPush',
        line: 2
      });
      // Dismissed & shadow findings should be excluded by default selection
      const fDismissed = makeFinding({
        id: 'f-dismissed',
        severity: 'critical',
        decision: 'dismissed'
      });
      const fShadow = makeFinding({
        id: 'f-shadow',
        severity: 'critical',
        shadow: true
      });

      const run = makeRun({
        repoPath: tmpDir,
        findings: [f3, fDismissed, fShadow, f1, f2]
      });

      // Verify target selection excludes shadow/dismissed and orders critical -> high -> AI -> others
      const selected = selectTargetFindings(run);
      expect(selected.map((f) => f.id)).toEqual(['f-1', 'f-2', 'f-3']);

      const report = await runCrossExamination({
        run,
        db,
        request: { defenseProvider: 'codex-cli', maxFindings: 12 },
        runnerOverride: async (req) => {
          expect(req.provider).toBe('codex-cli');
          return {
            verdicts: [
              {
                findingId: 'f-1',
                status: 'verified-consensus',
                defenseArgument: 'Không tìm thấy takeUntilDestroyed hoặc unsubscribe ở component.',
                judgeVerdict: 'Xác thực kép (2/2): lỗi rò rỉ bộ nhớ rõ ràng.',
                confidenceAfter: 0.94,
                recommendedAction: 'keep'
              },
              {
                findingId: 'f-2',
                status: 'disputed',
                defenseArgument: 'API có thể idempotent hoặc debounce ở tầng cha chưa nằm trong diff.',
                judgeVerdict: 'Cần Tech Lead kiểm tra luồng gọi thực tế trước khi chốt.',
                confidenceAfter: 0.58,
                recommendedAction: 'review-human'
              },
              {
                findingId: 'f-3',
                status: 'refuted',
                defenseArgument: 'Component đã có ChangeDetectionStrategy.OnPush ở dòng 4.',
                judgeVerdict: 'Bác bỏ hoàn toàn — báo sai.',
                confidenceAfter: 0.12,
                recommendedAction: 'dismiss'
              }
            ],
            usage: {
              inputTokens: 1800,
              outputTokens: 420,
              cacheReadTokens: 0,
              model: 'gpt-5-codex'
            }
          };
        }
      });

      expect(report.mode).toBe('live-cli');
      expect(report.defenseProvider).toBe('codex-cli');
      expect(report.summary).toEqual({
        totalExamined: 3,
        consensus: 1,
        disputed: 1,
        refuted: 1
      });
      expect(report.tokensUsed).toBe(2220);
      expect(report.costUsd).toBeGreaterThan(0);

      // Verify SQLite AI usage ledger recorded this live cross-examination batch
      const budgetStatus = db.getAiBudgetStatus();
      expect(budgetStatus.recentLogs.some((l) => l.batchId.startsWith('cross-exam:codex-cli'))).toBe(
        true
      );

      // Verify applyCrossExamToRun immutably attaches crossExam onto findings + report onto run
      const updatedRun = applyCrossExamToRun(run, report);
      expect(updatedRun).not.toBe(run);
      expect(run.crossExamReport).toBeUndefined();
      expect(updatedRun.crossExamReport).toEqual(report);
      expect(updatedRun.findings.find((f) => f.id === 'f-1')?.crossExam?.status).toBe(
        'verified-consensus'
      );
      expect(updatedRun.findings.find((f) => f.id === 'f-2')?.crossExam?.status).toBe('disputed');
      expect(updatedRun.findings.find((f) => f.id === 'f-3')?.crossExam?.status).toBe('refuted');
      expect(updatedRun.findings.find((f) => f.id === 'f-dismissed')?.crossExam).toBeUndefined();
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('uses deterministic fallback to refute prism-ignore-next-line and takeUntilDestroyed on disk, while confirming verified-consensus for real unmitigated code', async () => {
    const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'prism-xexam-det-'));
    try {
      const filePath = 'src/app/features/orders/order-stream.component.ts';
      const absFile = path.join(tmpRepo, filePath);
      fs.mkdirSync(path.dirname(absFile), { recursive: true });

      const sourceLines = [
        "import { Component, DestroyRef, inject } from '@angular/core';",
        "import { takeUntilDestroyed } from '@angular/core/rxjs-interop';",
        '@Component({ selector: "app-order-stream", template: "" })',
        'export class OrderStreamComponent {',
        '  private readonly destroyRef = inject(DestroyRef);',
        '  loadSafe() {',
        '    this.orderApi.watchOrders()',
        '      .pipe(takeUntilDestroyed(this.destroyRef))',
        '      .subscribe((rows) => (this.rows = rows));',
        '  }',
        '  loadIgnored() {',
        '    // prism-ignore-next-line ng-rxjs-subscribe-leak',
        '    this.orderApi.watchLegacy().subscribe((x) => (this.legacy = x));',
        '  }',
        '  loadRealLeak() {',
        '    this.orderApi.watchAlerts().subscribe((alerts) => (this.alerts = alerts));',
        '  }',
        '}'
      ];
      fs.writeFileSync(absFile, sourceLines.join('\n'), 'utf8');

      const unit = makeUnit(
        filePath,
        sourceLines.map((content, idx) => ({ line: idx + 1, content }))
      );

      const fSafe = makeFinding({
        id: 'f-mitigated-take-until',
        source: 'claude-cli',
        filePath,
        line: 9,
        severity: 'critical',
        ruleId: 'ng-rxjs-subscribe-leak',
        evidenceQuote: '.subscribe((rows) => (this.rows = rows));'
      });

      const fIgnored = makeFinding({
        id: 'f-prism-ignored',
        source: 'ast-100',
        filePath,
        line: 13,
        severity: 'critical',
        ruleId: 'ng-rxjs-subscribe-leak',
        evidenceQuote: 'this.orderApi.watchLegacy().subscribe'
      });

      const fRealLeak = makeFinding({
        id: 'f-real-leak',
        source: 'claude-cli',
        filePath,
        line: 16,
        severity: 'critical',
        ruleId: 'ng-rxjs-subscribe-leak',
        evidenceQuote: 'this.orderApi.watchAlerts().subscribe'
      });

      const run = makeRun({
        repoPath: tmpRepo,
        units: [unit],
        findings: [fSafe, fIgnored, fRealLeak]
      });

      const report = await runCrossExamination({
        run,
        environmentOverride: { claudeInstalled: false, codexInstalled: false }
      });

      expect(report.mode).toBe('deterministic-fallback');
      expect(report.warning).toBeTruthy();
      expect(report.tokensUsed).toBe(0);
      expect(report.costUsd).toBe(0);
      expect(report.summary).toEqual({
        totalExamined: 3,
        consensus: 1,
        disputed: 0,
        refuted: 2
      });

      const vSafe = report.verdicts.find((v) => v.findingId === 'f-mitigated-take-until');
      expect(vSafe?.status).toBe('refuted');
      expect(vSafe?.recommendedAction).toBe('dismiss');
      expect(vSafe?.defenseArgument).toContain('takeUntilDestroyed');
      expect(vSafe?.confidenceAfter).toBeLessThan(0.3);

      const vIgnored = report.verdicts.find((v) => v.findingId === 'f-prism-ignored');
      expect(vIgnored?.status).toBe('refuted');
      expect(vIgnored?.recommendedAction).toBe('dismiss');
      expect(vIgnored?.defenseArgument).toContain('prism-ignore-next-line');
      expect(vIgnored?.confidenceAfter).toBeLessThan(0.2);

      const vReal = report.verdicts.find((v) => v.findingId === 'f-real-leak');
      expect(vReal?.status).toBe('verified-consensus');
      expect(vReal?.recommendedAction).toBe('keep');
      expect(vReal?.confidenceAfter).toBeGreaterThanOrEqual(0.8);
    } finally {
      fs.rmSync(tmpRepo, { recursive: true, force: true });
    }
  });

  it('gracefully falls back to deterministic mode when live CLI fails or budget guard blocks', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prism-xexam-fallback-'));
    const db = new PrismDatabase(path.join(tmpDir, 'prism.db'));
    try {
      const filePath = 'src/app/safe.component.ts';
      const absFile = path.join(tmpDir, filePath);
      fs.mkdirSync(path.dirname(absFile), { recursive: true });
      fs.writeFileSync(
        absFile,
        [
          "import { ChangeDetectionStrategy, Component } from '@angular/core';",
          '@Component({',
          '  selector: "app-safe",',
          '  template: "",',
          '  changeDetection: ChangeDetectionStrategy.OnPush',
          '})',
          'export class SafeComponent {}'
        ].join('\n'),
        'utf8'
      );

      const fOnPush = makeFinding({
        id: 'f-onpush',
        source: 'claude-cli',
        filePath,
        line: 2,
        ruleId: 'ng-missing-onpush',
        title: 'Component thiếu ChangeDetectionStrategy.OnPush',
        message: 'Cần bật OnPush cho component.',
        evidenceQuote: '@Component({'
      });

      const run = makeRun({
        repoPath: tmpDir,
        findings: [fOnPush]
      });

      // 1. CLI execution throws -> deterministic fallback refutes because OnPush is present on disk
      const cliFailReport = await runCrossExamination({
        run,
        runnerOverride: async () => {
          throw new Error('CLI timed out after 120000ms');
        }
      });

      expect(cliFailReport.mode).toBe('deterministic-fallback');
      expect(cliFailReport.warning).toContain('timed out');
      expect(cliFailReport.verdicts[0]?.status).toBe('refuted');
      expect(cliFailReport.verdicts[0]?.defenseArgument).toContain('ChangeDetectionStrategy.OnPush');

      // 2. Budget guard blocks live call -> deterministic fallback with budget warning, runner never called
      db.saveAiBudgetSettings({
        maxPerRunUsd: 0.0001,
        onLimitAction: 'fallback-ast'
      });
      let runnerCalled = false;
      const budgetBlockedReport = await runCrossExamination({
        run,
        db,
        runnerOverride: async () => {
          runnerCalled = true;
          return { verdicts: [] };
        }
      });

      expect(runnerCalled).toBe(false);
      expect(budgetBlockedReport.mode).toBe('deterministic-fallback');
      expect(budgetBlockedReport.warning).toContain('vượt trần mỗi PR');
      expect(budgetBlockedReport.verdicts[0]?.status).toBe('refuted');
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('refutes sanitized safeHtml XSS, elevates compilerBroken ground truth to verified-consensus, and blocks path traversal outside repoPath', async () => {
    const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'prism-xexam-extra-'));
    try {
      const htmlPath = 'src/app/features/orders/order-note.component.html';
      const absHtml = path.join(tmpRepo, htmlPath);
      fs.mkdirSync(path.dirname(absHtml), { recursive: true });
      fs.writeFileSync(
        absHtml,
        '<div [innerHTML]="noteHtml | safeHtml"></div>\n',
        'utf8'
      );

      const fXssSafe = makeFinding({
        id: 'f-xss-safe',
        source: 'claude-cli',
        filePath: htmlPath,
        line: 1,
        category: 'security',
        severity: 'critical',
        ruleId: 'ng-xss-innerhtml',
        title: 'Binding [innerHTML] nguy cơ XSS',
        message: 'Gán trực tiếp [innerHTML] có thể gây XSS.',
        evidenceQuote: '[innerHTML]="noteHtml | safeHtml"'
      });

      const tsPath = 'src/app/features/orders/order.service.ts';
      const absTs = path.join(tmpRepo, tsPath);
      fs.writeFileSync(absTs, 'export function computeTotal(id: number) { return id; }\n', 'utf8');

      const unitWithCompilerError = makeUnit(tsPath, [
        { line: 1, content: 'export function computeTotal(id: number) { return id; }' }
      ]);
      unitWithCompilerError.blastRadius.push({
        filePath: 'src/app/features/checkout/checkout.component.ts',
        line: 42,
        symbol: 'computeTotal',
        snippet: 'computeTotal("abc")',
        inPr: false,
        compilerBroken: true,
        compilerCode: 'TS2345',
        compilerMessage: "Argument of type 'string' is not assignable to parameter of type 'number'."
      });

      const fCompiler = makeFinding({
        id: 'f-compiler-broken',
        unitId: unitWithCompilerError.id,
        source: 'codex-cli',
        filePath: tsPath,
        line: 1,
        severity: 'critical',
        category: 'ai-logic',
        ruleId: 'ai-logic',
        title: 'Đổi signature làm vỡ caller ngoài PR',
        message: 'Chuyển tham số id sang number gây lỗi compile ở CheckoutComponent.',
        evidenceQuote: 'export function computeTotal(id: number)'
      });

      // Path traversal attempt outside repoPath must NOT read external files
      const fTraversal = makeFinding({
        id: 'f-traversal',
        unitId: 'unit-other',
        source: 'claude-cli',
        filePath: '../../../etc/hosts',
        line: 1,
        severity: 'high',
        category: 'security',
        ruleId: 'security',
        title: 'Traversal probe',
        message: 'Check containment'
      });

      const run = makeRun({
        repoPath: tmpRepo,
        units: [unitWithCompilerError],
        findings: [fXssSafe, fCompiler, fTraversal]
      });

      const report = await runCrossExamination({
        run,
        environmentOverride: { claudeInstalled: false, codexInstalled: false }
      });

      expect(report.mode).toBe('deterministic-fallback');

      const vXss = report.verdicts.find((v) => v.findingId === 'f-xss-safe');
      expect(vXss?.status).toBe('refuted');
      expect(vXss?.defenseArgument).toContain('safeHtml');

      const vCompiler = report.verdicts.find((v) => v.findingId === 'f-compiler-broken');
      expect(vCompiler?.status).toBe('verified-consensus');
      expect(vCompiler?.confidenceAfter).toBeGreaterThanOrEqual(0.95);
      expect(vCompiler?.defenseArgument).toContain('TS2345');

      const vTrav = report.verdicts.find((v) => v.findingId === 'f-traversal');
      expect(vTrav?.status).toBe('disputed');
    } finally {
      fs.rmSync(tmpRepo, { recursive: true, force: true });
    }
  });
});
