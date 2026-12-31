import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_REVIEW_RULES,
  type AngularUnit,
  type Finding,
  type ParsedFileDiff,
  type PrTestPlan,
  type RepoDNA,
  type ReviewRun,
} from '@prism/shared';
import {
  PrismDatabase,
  analyzeSemanticDiff,
  applyHealerSessionToRepo,
  clearLocalPatchesForTests,
  generateFixPrompt,
  hasSemanticActionConflict,
  parseUnifiedDiff,
  runAngularAstRules,
  runAstGrepRules,
  runCompilerCheck,
  runFullStackAstRules,
  runPrRuntimeVerification,
  startServer,
} from '../index.js';
import { exportPlaywrightSpecToRepo } from '../testing/spec-exporter.js';

function makeAddedDiffFile(filePath: string, content: string): ParsedFileDiff {
  const lines = content.split('\n');
  const diff = [
    `diff --git a/${filePath} b/${filePath}`,
    'new file mode 100644',
    '--- /dev/null',
    `+++ b/${filePath}`,
    `@@ -0,0 +1,${lines.length} @@`,
    ...lines.map((l) => `+${l}`),
  ].join('\n');
  const parsed = parseUnifiedDiff(diff);
  const f = parsed[0]!;
  f.newContent = content;
  return f;
}

function makeEmptyDna(repoPath = '/tmp/mock-v2-repo'): RepoDNA {
  return {
    repoPath,
    repoName: 'mock-v2-repo',
    scannedAt: new Date().toISOString(),
    totalFilesScanned: 0,
    assets: [],
    folderRules: [],
    goldenPatterns: {
      diStyle: 'inject',
      stateStyle: 'signals',
      controlFlowStyle: 'modern-at',
      changeDetectionDefault: 'OnPush',
      componentStyle: 'standalone',
      baseApiServiceName: 'BaseApiService',
      sharedConstantsDirs: ['src/app/shared/constants'],
      sharedUtilsDirs: ['src/app/shared/utils'],
      sharedModelsDirs: ['src/app/shared/models'],
      sharedComponentsDirs: ['src/app/shared/components'],
      stats: {
        totalComponents: 0,
        injectCount: 0,
        constructorCount: 0,
        signalsCount: 0,
        behaviorSubjectCount: 0,
        onPushCount: 0,
        modernControlFlowCount: 0,
        legacyControlFlowCount: 0,
        standaloneCount: 0,
      },
    },
  };
}

function makeUnit(
  id: string,
  name: string,
  files: ParsedFileDiff[],
  overrides: Partial<AngularUnit> = {},
): AngularUnit {
  return {
    id,
    name,
    basePath: files[0]?.path ?? name,
    featureCluster: 'app',
    kind: 'service',
    riskTier: 'high',
    riskScore: 70,
    riskReasons: [],
    files,
    totalAdditions: files.reduce((s, f) => s + f.additions, 0),
    totalDeletions: files.reduce((s, f) => s + f.deletions, 0),
    blastRadius: [],
    findingCounts: { duplicate: 0, structure: 0, consistency: 0, ast: 0, ai: 0, total: 0 },
    ...overrides,
  };
}

function makeMinimalRun(overrides: Partial<ReviewRun> = {}): ReviewRun {
  const now = new Date().toISOString();
  const id = overrides.id ?? `run-v2-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`;
  return {
    id,
    repoPath: overrides.repoPath ?? '/tmp/mock-v2-repo',
    repoName: overrides.repoName ?? 'mock-v2-repo',
    pr: overrides.pr ?? {
      id: `pr-${id}`,
      source: 'local-branch',
      title: 'Audit v2 Regression PR',
      author: 'dev',
      baseRef: 'main',
      headRef: 'feat/v2',
      additions: 10,
      deletions: 2,
      changedFiles: 1,
      updatedAt: now,
    },
    provider: overrides.provider ?? 'ast-only',
    status: overrides.status ?? 'completed',
    startedAt: overrides.startedAt ?? now,
    completedAt: overrides.completedAt ?? now,
    summary: overrides.summary ?? {
      totalFiles: 1,
      noiseFilesCollapsed: 0,
      logicalUnits: 1,
      highRiskUnits: 0,
      totalAdditions: 10,
      totalDeletions: 2,
      healthScore: 90,
      countsByCategory: {
        duplicate: 0,
        structure: 0,
        consistency: 0,
        ast: 0,
        'ai-logic': 0,
        security: 0,
      },
      countsBySeverity: { critical: 0, high: 0, medium: 0, low: 0, info: 0 },
      countsByDecision: { pending: 0, accepted: 0, dismissed: 0, 'false-positive': 0 },
    },
    units: overrides.units ?? [],
    clusters: overrides.clusters ?? [],
    findings: overrides.findings ?? [],
    consistencyMetrics: overrides.consistencyMetrics ?? [],
    duplicates: overrides.duplicates ?? [],
    checkpoints: overrides.checkpoints ?? [],
    ...overrides,
  };
}

function makeFinding(overrides: Partial<Finding> = {}): Finding {
  return {
    id: overrides.id ?? 'f-v2-1',
    runId: overrides.runId ?? 'run-v2',
    unitId: overrides.unitId ?? 'u-1',
    ruleId: overrides.ruleId ?? 'ng-xss-innerhtml',
    ruleName: overrides.ruleName ?? 'XSS innerHTML',
    category: overrides.category ?? 'security',
    severity: overrides.severity ?? 'critical',
    source: overrides.source ?? 'ast-100',
    title: overrides.title ?? 'Potential XSS',
    message: overrides.message ?? 'Potential XSS vulnerability',
    filePath: overrides.filePath ?? 'src/app/sample.component.ts',
    line: overrides.line ?? 5,
    side: overrides.side ?? 'RIGHT',
    decision: overrides.decision ?? 'pending',
    verified: overrides.verified ?? true,
    confidence: overrides.confidence ?? 1,
    ...overrides,
  };
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

describe('PrismReview Audit v2 Regression Suite (BUG-C01..C12, HIGH, Q-01..Q-05)', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    clearLocalPatchesForTests();
    for (const dir of tempDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('BUG-C01: eliminates SQLi FPs on non-SQL receivers & parameterized TypeORM while catching indirect SQLi', () => {
    const cleanFile = makeAddedDiffFile(
      'apps/api/src/jobs/order-sync.service.ts',
      [
        `import { Injectable } from '@nestjs/common';`,
        `@Injectable()`,
        `export class OrderSyncService {`,
        `  async sync(jobRunner: any, searchClient: any, qb: any, id: string, status: string) {`,
        `    await jobRunner.execute(\`sync-order-\${id}\`);`,
        `    await searchClient.query(\`status:\${status}\`);`,
        `    const alias = 'ord';`,
        `    return qb.andWhere(\`\${alias}.status = :status\`, { status }).getMany();`,
        `  }`,
        `}`,
      ].join('\n'),
    );
    const vulnFile = makeAddedDiffFile(
      'apps/api/src/orders/orders.repository.ts',
      [
        `export class OrdersRepository {`,
        `  async findUnsafe(db: any, userId: string) {`,
        `    const sql = \`SELECT * FROM orders WHERE user_id = '\${userId}'\`;`,
        `    return db.query(sql);`,
        `  }`,
        `}`,
      ].join('\n'),
    );

    const cleanFindings = runFullStackAstRules(
      [cleanFile],
      'run-c01',
      new Map([[cleanFile.path, 'u1']]),
    ).filter((f) => f.ruleId === 'nestjs-raw-sql-interpolation');
    expect(cleanFindings).toHaveLength(0);

    const vulnFindings = runFullStackAstRules(
      [vulnFile],
      'run-c01',
      new Map([[vulnFile.path, 'u2']]),
    ).filter((f) => f.ruleId === 'nestjs-raw-sql-interpolation');
    expect(vulnFindings.length).toBeGreaterThanOrEqual(1);
  });

  it('BUG-C03 & Q-02: exposes all 9 fullstack rules in DEFAULT_REVIEW_RULES and enforces governance, XSS comment bypass, APP_GUARD & N+1', () => {
    const requiredRuleIds = [
      'nextjs-client-server-boundary',
      'react-useeffect-missing-cleanup',
      'react-dangerously-set-innerhtml',
      'react-index-as-key',
      'nestjs-missing-auth-guard',
      'nestjs-unvalidated-body',
      'nestjs-raw-sql-interpolation',
      'nestjs-n-plus-one-loop',
      'fullstack-api-contract-drift',
    ];
    for (const id of requiredRuleIds) {
      expect(DEFAULT_REVIEW_RULES.some((r) => r.id === id)).toBe(true);
    }

    const xssFile = makeAddedDiffFile(
      'apps/web/src/components/BioCard.tsx',
      [
        `import React, { useMemo } from 'react';`,
        `import DOMPurify from 'dompurify';`,
        `export function BioCard({ bio, schema }: { bio: string; schema: Record<string, unknown> }) {`,
        `  const safeBio = useMemo(() => DOMPurify.sanitize(bio), [bio]);`,
        `  return (`,
        `    <div>`,
        `      <div dangerouslySetInnerHTML={{ __html: bio /* TODO: DOMPurify.sanitize(bio) */ }} />`,
        `      <div dangerouslySetInnerHTML={{ __html: safeBio }} />`,
        `      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(schema) }} />`,
        `      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(schema).replace(/</g, '\\\\u003c') }} />`,
        `    </div>`,
        `  );`,
        `}`,
      ].join('\n'),
    );
    const xssFindings = runFullStackAstRules(
      [xssFile],
      'run-c03',
      new Map([[xssFile.path, 'u-xss']]),
    ).filter((f) => f.ruleId === 'react-dangerously-set-innerhtml');
    // Line 7 (comment-bypassed bio) and Line 9 (unescaped JSON-LD \`</script>\` breakout) are flagged;
    // Line 8 (DOMPurify.sanitize) and Line 10 (JSON-LD with \`<\` escaped to \`\\u003c\`) are safe.
    expect(xssFindings.map((f) => f.line)).toEqual([7, 9]);

    // Governance: disabled rule produces 0 findings
    const disabledRules = DEFAULT_REVIEW_RULES.map((r) =>
      r.id === 'react-dangerously-set-innerhtml' ? { ...r, enabled: false } : r,
    );
    const suppressedByConfig = runFullStackAstRules(
      [xssFile],
      'run-c03',
      new Map([[xssFile.path, 'u-xss']]),
      disabledRules,
    ).filter((f) => f.ruleId === 'react-dangerously-set-innerhtml');
    expect(suppressedByConfig).toHaveLength(0);

    // @Patch(':id/status') without guard is caught; APP_GUARD suppresses it
    const ctrlFile = makeAddedDiffFile(
      'apps/api/src/orders/orders.controller.ts',
      [
        `import { Controller, Patch, Param } from '@nestjs/common';`,
        `@Controller('orders')`,
        `export class OrdersController {`,
        `  @Patch(':id/status')`,
        `  updateStatus(@Param('id') id: string) { return { id }; }`,
        `}`,
      ].join('\n'),
    );
    const noGuardFindings = runFullStackAstRules(
      [ctrlFile],
      'run-c03',
      new Map([[ctrlFile.path, 'u-ctrl']]),
    ).filter((f) => f.ruleId === 'nestjs-missing-auth-guard');
    expect(noGuardFindings).toHaveLength(1);

    const appModuleFile = makeAddedDiffFile(
      'apps/api/src/app.module.ts',
      [
        `import { Module } from '@nestjs/common';`,
        `import { APP_GUARD } from '@nestjs/core';`,
        `@Module({ providers: [{ provide: APP_GUARD, useClass: JwtAuthGuard }] })`,
        `export class AppModule {}`,
      ].join('\n'),
    );
    const withGlobalGuard = runFullStackAstRules(
      [ctrlFile, appModuleFile],
      'run-c03',
      new Map([
        [ctrlFile.path, 'u-ctrl'],
        [appModuleFile.path, 'u-mod'],
      ]),
    ).filter((f) => f.ruleId === 'nestjs-missing-auth-guard');
    expect(withGlobalGuard).toHaveLength(0);

    // N+1: item.validate() inside for-of is NOT a DB query
    const loopFile = makeAddedDiffFile(
      'apps/api/src/orders/validator.service.ts',
      [
        `export class ValidatorService {`,
        `  async checkAll(items: Array<{ validate(): Promise<void> }>) {`,
        `    for (const item of items) {`,
        `      await item.validate();`,
        `    }`,
        `  }`,
        `}`,
      ].join('\n'),
    );
    const n1Findings = runFullStackAstRules(
      [loopFile],
      'run-c03',
      new Map([[loopFile.path, 'u-loop']]),
    ).filter((f) => f.ruleId === 'nestjs-n-plus-one-loop');
    expect(n1Findings).toHaveLength(0);
  });

  it('BUG-C04 & Q-01: Angular AST RxJS valid cleanups, operator order, spec exclusion & XSS severity calibration', () => {
    const cleanComp = makeAddedDiffFile(
      'src/app/features/billing/billing.component.ts',
      [
        `import { Component, DestroyRef, inject, OnDestroy } from '@angular/core';`,
        `import { Observable, Subscription } from 'rxjs';`,
        `@Component({ selector: 'app-billing', template: '' })`,
        `export class BillingComponent implements OnDestroy {`,
        `  private destroyRef = inject(DestroyRef);`,
        `  private subs: Subscription[] = [];`,
        `  init(a$: Observable<number>, b$: Observable<number>) {`,
        `    this.subs.push(a$.subscribe(() => {}));`,
        `    const s = b$.subscribe(() => {});`,
        `    this.destroyRef.onDestroy(s.unsubscribe.bind(s));`,
        `  }`,
        `  ngOnDestroy() {`,
        `    for (const s of this.subs) { s.unsubscribe(); }`,
        `  }`,
        `}`,
      ].join('\n'),
    );
    const badOrderComp = makeAddedDiffFile(
      'src/app/features/billing/bad-order.component.ts',
      [
        `import { Component, DestroyRef, inject } from '@angular/core';`,
        `import { takeUntilDestroyed } from '@angular/core/rxjs-interop';`,
        `import { Observable, switchMap } from 'rxjs';`,
        `@Component({ selector: 'app-bad', template: '' })`,
        `export class BadOrderComponent {`,
        `  private destroyRef = inject(DestroyRef);`,
        `  load(a$: Observable<number>, b$: Observable<number>) {`,
        `    a$.pipe(takeUntilDestroyed(this.destroyRef), switchMap(() => b$)).subscribe(() => {});`,
        `  }`,
        `}`,
      ].join('\n'),
    );
    const specFile = makeAddedDiffFile(
      'src/app/features/billing/billing.component.spec.ts',
      `const el = document.createElement('div'); el.innerHTML = '<b>test</b>';\n`,
    );
    const xssHtml = makeAddedDiffFile(
      'src/app/features/billing/preview.component.html',
      `<div [innerHTML]="userBio"></div>\n`,
    );
    const xssTs = makeAddedDiffFile(
      'src/app/features/billing/preview.component.ts',
      [
        `import { Component } from '@angular/core';`,
        `import { DomSanitizer } from '@angular/platform-browser';`,
        `@Component({ selector: 'app-preview', templateUrl: './preview.component.html' })`,
        `export class PreviewComponent {`,
        `  constructor(private sanitizer: DomSanitizer) {}`,
        `  unsafe(raw: string, el: HTMLElement) {`,
        `    el.insertAdjacentHTML('beforeend', raw);`,
        `    return this.sanitizer.bypassSecurityTrustHtml(raw);`,
        `  }`,
        `}`,
      ].join('\n'),
    );

    const files = [cleanComp, badOrderComp, specFile, xssHtml, xssTs];
    const unitMap = new Map(files.map((f, i) => [f.path, `u-${i}`]));
    const findings = runAngularAstRules(files, DEFAULT_REVIEW_RULES, makeEmptyDna(), 'run-c04', unitMap);

    expect(
      findings.filter((f) => f.ruleId === 'ng-rxjs-subscribe-leak' && f.filePath === cleanComp.path),
    ).toHaveLength(0);
    expect(
      findings.filter((f) => f.ruleId === 'ng-rxjs-subscribe-leak' && f.filePath === badOrderComp.path)
        .length,
    ).toBeGreaterThanOrEqual(1);

    expect(
      findings.filter((f) => f.ruleId === 'ng-xss-innerhtml' && f.filePath === specFile.path),
    ).toHaveLength(0);

    const htmlXss = findings.find(
      (f) => f.ruleId === 'ng-xss-innerhtml' && f.filePath === xssHtml.path,
    );
    // Per Q-01 / angular.dev/guide/security: plain [innerHTML] is auto-sanitized by Angular (low advisory),
    // while bypassSecurityTrustHtml and insertAdjacentHTML remain critical.
    expect(htmlXss?.severity).toBe('low');

    const tsXss = findings.filter(
      (f) => f.ruleId === 'ng-xss-innerhtml' && f.filePath === xssTs.path,
    );
    expect(tsXss.length).toBeGreaterThanOrEqual(2);
    expect(tsXss.every((f) => f.severity === 'critical')).toBe(true);
  });

  it('BUG-C05: ng-effect-signal-write ignores chart.update and catches optional-chaining & multiple writes', async () => {
    const file = makeAddedDiffFile(
      'src/app/features/charts/chart-panel.component.ts',
      [
        `import { Component, effect, signal } from '@angular/core';`,
        `@Component({ selector: 'app-chart-panel', template: '' })`,
        `export class ChartPanelComponent {`,
        `  a = signal(0);`,
        `  b = signal(0);`,
        `  maybeSig?: ReturnType<typeof signal<number>>;`,
        `  constructor(chart: { update(mode: string): void }) {`,
        `    effect(() => {`,
        `      chart.update('none');`,
        `    });`,
        `    effect(() => {`,
        `      this.a.set(1);`,
        `      this.maybeSig?.set(2);`,
        `    });`,
        `  }`,
        `}`,
      ].join('\n'),
    );

    const findings = await runAstGrepRules(
      [file],
      DEFAULT_REVIEW_RULES,
      'run-c05',
      new Map([[file.path, 'u-c05']]),
    );
    const effectFindings = findings.filter((f) => f.ruleId === 'ng-effect-signal-write');
    expect(effectFindings.some((f) => f.line === 9)).toBe(false);
    expect(effectFindings.map((f) => f.line).sort((x, y) => x - y)).toEqual([12, 13]);
  });

  it('BUG-C06: compiler-check uses Virtual FS Overlay on main checkout, excludes pre-existing main errors & shims Angular effect', async () => {
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'prism-c06-'));
    tempDirs.push(repoDir);

    git(repoDir, ['init', '-b', 'main']);
    git(repoDir, ['config', 'user.email', 'test@prism.local']);
    git(repoDir, ['config', 'user.name', 'Test']);

    await fs.writeFile(
      path.join(repoDir, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          module: 'ESNext',
          moduleResolution: 'Bundler',
          strict: true,
          noEmit: true,
        },
        include: ['src/**/*.ts'],
      }),
    );
    await fs.mkdir(path.join(repoDir, 'src'), { recursive: true });
    await fs.writeFile(
      path.join(repoDir, 'src/service.ts'),
      `export function computeTotal(amount: number): number { return amount * 2; }\n`,
    );
    await fs.writeFile(
      path.join(repoDir, 'src/caller.ts'),
      `import { computeTotal } from './service';\nexport const result = computeTotal(10);\n`,
    );
    await fs.writeFile(
      path.join(repoDir, 'src/preexisting.ts'),
      `export const brokenOnMain: number = 'already-broken';\n`,
    );
    git(repoDir, ['add', '.']);
    git(repoDir, ['commit', '-m', 'base main']);

    git(repoDir, ['checkout', '-b', 'feat/sig-change']);
    await fs.writeFile(
      path.join(repoDir, 'src/service.ts'),
      [
        `import { effect, signal } from '@angular/core';`,
        `export const count = signal(0);`,
        `export function initLog() { effect(() => { count(); }); }`,
        `export function computeTotal(amount: number, currency: string): number { return amount * currency.length; }`,
      ].join('\n') + '\n',
    );
    git(repoDir, ['add', '.']);
    git(repoDir, ['commit', '-m', 'breaking signature']);

    const rawDiff = git(repoDir, ['diff', 'main...feat/sig-change']);

    // Switch disk BACK to main!
    git(repoDir, ['checkout', 'main']);

    const files = parseUnifiedDiff(rawDiff, repoDir, { headRef: 'feat/sig-change' });
    const unit = makeUnit('u-svc', 'service.ts', files, {
      blastRadius: [
        {
          filePath: 'src/caller.ts',
          line: 2,
          symbol: 'computeTotal',
          snippet: 'computeTotal(10)',
          inPr: false,
        },
      ],
    });

    const report = await runCompilerCheck(repoDir, [unit], {
      baseRef: 'main',
      headRef: 'feat/sig-change',
    });

    expect(report.ran).toBe(true);
    // Must detect TS2554 on external caller src/caller.ts even while disk is on main, AND exclude pre-existing main error!
    expect(report.totalErrors).toBe(1);
    expect(report.brokenExternalCallers).toBe(1);
    expect(report.diagnostics).toEqual([
      expect.objectContaining({
        filePath: 'src/caller.ts',
        code: 'TS2554',
        scope: 'application',
        message: 'Expected 2 arguments, but got 1.',
      }),
    ]);
    const brokenCaller = unit.blastRadius.find((b) => b.filePath === 'src/caller.ts');
    expect(brokenCaller?.compilerBroken).toBe(true);
    expect(brokenCaller?.compilerCode).toBe('TS2554');
  }, 20_000);

  it('BUG-C07: semantic-diff never classifies Python indentation/dedent change as format-only', async () => {
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'prism-c07-'));
    tempDirs.push(repoDir);
    const pyDiff = [
      'diff --git a/scripts/auth.py b/scripts/auth.py',
      '--- a/scripts/auth.py',
      '+++ b/scripts/auth.py',
      '@@ -1,4 +1,4 @@',
      ' def check_access(is_admin):',
      '     if is_admin:',
      '-        return True',
      '+    return True',
      '     return False',
    ].join('\n');
    const files = parseUnifiedDiff(pyDiff);
    await analyzeSemanticDiff(files, repoDir);
    expect(files[0]?.formatOnlyHunkIndices ?? []).toEqual([]);
  });

  it('BUG-C09, BUG-H10 & BUG-H13: server security, symlink .git block, Host check & budget validation', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'prism-sec-v2-'));
    tempDirs.push(tmp);
    const repoA = path.join(tmp, 'repo-a');
    await fs.mkdir(path.join(repoA, 'src'), { recursive: true });
    git(repoA, ['init', '-b', 'main']);
    git(repoA, ['config', 'user.email', 't@t.local']);
    git(repoA, ['config', 'user.name', 'T']);
    await fs.writeFile(path.join(repoA, 'src/index.ts'), 'export const a = 1;\n');
    await fs.symlink(path.join(repoA, '.git/config'), path.join(repoA, 'src/leak.ts'));
    git(repoA, ['add', 'src/index.ts']);
    git(repoA, ['commit', '-m', 'init']);

    const db = new PrismDatabase(path.join(tmp, 'prism.db'));
    const run = makeMinimalRun({
      id: 'run-sec-v2',
      repoPath: repoA,
      findings: [makeFinding({ id: 'f-sec-1', runId: 'run-sec-v2', filePath: 'src/index.ts', line: 1 })],
    });
    db.saveRun(run);

    const server = await startServer(0, db);
    const port = Number(new URL(server.url).port);

    try {
      // 1. BUG-C09: symlink into .git/config blocked with 403
      const symlinkRes = await fetch(
        `${server.url}/api/repo/file-slice?repoPath=${encodeURIComponent(repoA)}&filePath=src/leak.ts&line=1`,
      );
      expect(symlinkRes.status).toBe(403);

      // 2. BUG-H10: Host: evil.com blocked with 403 even on OPTIONS & Absolute-URI
      const rawResponse = await new Promise<string>((resolve, reject) => {
        const sock = net.createConnection({ host: '127.0.0.1', port }, () => {
          sock.write(
            `OPTIONS http://127.0.0.1:${port}/api/runs HTTP/1.1\r\nHost: evil.com\r\nConnection: close\r\n\r\n`,
          );
        });
        let data = '';
        sock.on('data', (chunk) => (data += chunk.toString('utf8')));
        sock.on('end', () => resolve(data));
        sock.on('error', reject);
      });
      expect(rawResponse).toMatch(/^HTTP\/1\.1 403 /);

      // 3. BUG-H13: PUT /api/ai/budget rejects negative values with 400
      const negBudget = await fetch(`${server.url}/api/ai/budget`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ monthlyLimitUsd: -5 }),
      });
      expect(negBudget.status).toBe(400);
    } finally {
      await server.close();
      db.close();
    }
  });

  it('BUG-C11: spec-exporter rejects package.json (400), escapes apostrophes in selectors, and strips sandbox://prism-preview', async () => {
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'prism-c11-'));
    tempDirs.push(repoDir);
    await fs.writeFile(path.join(repoDir, 'package.json'), '{"name":"safe"}\n');

    const run = makeMinimalRun({ repoPath: repoDir });
    const plan: PrTestPlan = {
      id: 'plan-c11',
      runId: run.id,
      repoPath: repoDir,
      generatedAt: new Date().toISOString(),
      baseUrl: 'http://localhost:4200',
      detectedFramework: 'angular',
      detectedRoutes: [],
      fullPlaywrightSpec: '',
      testCases: [
        {
          id: 'tc-1',
          title: 'Click apostrophe button',
          description: 'Verify selector apostrophe escaping',
          category: 'component-interaction',
          priority: 'high',
          routePath: '/checkout',
          sourceFilePath: 'src/app/checkout.component.html',
          relatedFindingIds: [],
          steps: [{ action: 'click', selector: '[data-testid="old-btn"]', label: 'Click' }],
          assertions: [],
          playwrightCode: `await page.goto('sandbox://prism-preview/checkout');\nawait page.getByTestId('old-btn').click();`,
        },
      ],
    };

    await expect(
      exportPlaywrightSpecToRepo(run, plan, { outputPath: 'package.json', overwrite: true }),
    ).rejects.toThrow(/\.spec\.ts/i);
    expect(await fs.readFile(path.join(repoDir, 'package.json'), 'utf8')).toBe('{"name":"safe"}\n');

    const res = await exportPlaywrightSpecToRepo(run, plan, {
      outputPath: 'tests/apostrophe.spec.ts',
      verification: {
        id: 'ver-1',
        runId: run.id,
        planId: plan.id,
        baseUrl: 'sandbox://prism-preview',
        status: 'passed',
        startedAt: new Date().toISOString(),
        completedAt: new Date().toISOString(),
        durationMs: 100,
        browserInfo: { name: 'chromium', mode: 'chromium-sandbox' },
        totals: { total: 1, passed: 1, healed: 1, failed: 0, consoleErrors: 0, networkErrors: 0 },
        results: [
          {
            testCaseId: 'tc-1',
            title: 'Click apostrophe button',
            routePath: '/checkout',
            status: 'healed',
            durationMs: 50,
            steps: [],
            diagnostics: [],
            healedSelectors: [
              {
                id: 'heal-1',
                specFilePath: 'tests/apostrophe.spec.ts',
                specLine: 2,
                originalSelector: '[data-testid="old-btn"]',
                healedSelector: `button:has-text("Don't click")`,
                strategy: 'label-text',
                confidence: 0.9,
                reason: 'Matched button text',
                sourceTemplateFile: 'src/app/checkout.component.html',
                beforeSpecLine: `await page.getByTestId('old-btn').click();`,
                afterSpecLine: `await page.locator('button:has-text("Don\\'t click")').click();`,
                canAutoPatch: true,
              },
            ],
          },
        ],
        agentFeedbackPrompt: '',
      },
    });
    const exported = await fs.readFile(res.absolutePath, 'utf8');
    expect(exported).not.toContain('sandbox://prism-preview');
    expect(exported).toContain(`Don\\'t click`);
  });

  it('BUG-C12, Q-05 & BUG-H06: semantic action conflict blocks submit->cancel, unreachable Live URL fails explicitly, and PR Healer validates session', async () => {
    expect(hasSemanticActionConflict('submit-order-btn', 'cancel-order-btn')).toBe(true);
    expect(hasSemanticActionConflict('save-profile', 'delete-profile')).toBe(true);
    expect(hasSemanticActionConflict('checkout-submit-btn', 'submit-checkout-btn')).toBe(false);

    const run = makeMinimalRun();
    const plan: PrTestPlan = {
      id: 'plan-live',
      runId: run.id,
      repoPath: run.repoPath,
      generatedAt: new Date().toISOString(),
      baseUrl: 'http://127.0.0.1:59999',
      detectedFramework: 'angular',
      detectedRoutes: [],
      fullPlaywrightSpec: '',
      testCases: [
        {
          id: 'tc-live',
          title: 'Smoke',
          description: 'Smoke check',
          category: 'route-smoke',
          priority: 'high',
          routePath: '/',
          sourceFilePath: 'src/app/app.component.ts',
          relatedFindingIds: [],
          steps: [],
          assertions: [],
          playwrightCode: `await page.goto('/dashboard');`,
        },
      ],
    };
    const verifyRes = await runPrRuntimeVerification(run, plan, {
      baseUrl: 'http://127.0.0.1:59999',
    });
    expect(verifyRes.status).toBe('failed');
    expect(verifyRes.browserInfo.mode).toBe('chromium-live');

    await expect(applyHealerSessionToRepo('non-existent-session')).rejects.toThrow();
  });

  it('BUG-H09 & BUG-H12: staged diff reads Git index on MM file; fix-prompt respects findingIds:[] and excludes shadow', async () => {
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'prism-h09-'));
    tempDirs.push(repoDir);
    git(repoDir, ['init', '-b', 'main']);
    git(repoDir, ['config', 'user.email', 't@t.local']);
    git(repoDir, ['config', 'user.name', 'T']);
    await fs.writeFile(path.join(repoDir, 'a.ts'), 'export const v = 1;\n');
    git(repoDir, ['add', 'a.ts']);
    git(repoDir, ['commit', '-m', 'base']);

    await fs.writeFile(path.join(repoDir, 'a.ts'), 'export const v = 2; // STAGED\n');
    git(repoDir, ['add', 'a.ts']);
    await fs.writeFile(path.join(repoDir, 'a.ts'), 'export const v = 3; // UNSTAGED_ON_DISK\n');

    const stagedDiff = git(repoDir, ['diff', '--cached']);
    const parsed = parseUnifiedDiff(stagedDiff, repoDir, { isStaged: true });
    expect(parsed[0]?.newContent).toContain('STAGED');
    expect(parsed[0]?.newContent).not.toContain('UNSTAGED_ON_DISK');

    const run = makeMinimalRun({
      findings: [
        makeFinding({ id: 'f-real', decision: 'accepted', shadow: false }),
        makeFinding({ id: 'f-shadow', decision: 'accepted', shadow: true }),
      ],
    });
    const emptySelection = generateFixPrompt(run, {
      runId: run.id,
      language: 'vi',
      includeRepoBlueprint: false,
      findingIds: [],
    });
    expect(emptySelection.findingCount).toBe(0);

    const allAccepted = generateFixPrompt(run, {
      runId: run.id,
      language: 'vi',
      includeRepoBlueprint: false,
    });
    expect(allAccepted.findingCount).toBe(1);
    expect(allAccepted.markdown).not.toContain('f-shadow');
  });
});
