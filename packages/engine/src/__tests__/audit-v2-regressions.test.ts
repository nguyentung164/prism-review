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
  analyzeFullStackMonorepo,
  analyzeSemanticDiff,
  applyHealerSessionToRepo,
  clearLocalPatchesForTests,
  generateFixPrompt,
  hasSemanticActionConflict,
  parseUnifiedDiff,
  runAngularAstRules,
  runAstGrepRules,
  runCompilerCheck,
  runCrossExamination,
  runFullStackAstRules,
  runPrRuntimeVerification,
  startServer,
} from '../index.js';
import {
  filterStorageStateCookiesForUrl,
  runBackendApiVerification,
} from '../testing/api-runner.js';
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

  it('BUG-C02: ignores Map/cache .get/.delete and catches same-name FE/BE DTO drift & API version mismatch', () => {
    const mapFile = makeAddedDiffFile(
      'apps/web/src/app/cache.service.ts',
      [
        `export class CacheService {`,
        `  private cache = new Map<string, unknown>();`,
        `  read() { return this.cache.get('/orders'); }`,
        `  evict() { this.cache.delete('/orders'); }`,
        `}`,
      ].join('\n'),
    );
    const feFile = makeAddedDiffFile(
      'apps/web/src/app/products/product.service.ts',
      [
        `import { HttpClient } from '@angular/common/http';`,
        `export interface ProductDto { id: string; price: number; }`,
        `export class ProductService {`,
        `  constructor(private http: HttpClient) {}`,
        `  list() { return this.http.get<ProductDto>('/api/v1/products'); }`,
        `}`,
      ].join('\n'),
    );
    const beFile = makeAddedDiffFile(
      'apps/api/src/products/products.controller.ts',
      [
        `import { Controller, Get } from '@nestjs/common';`,
        `export class ProductDto { id!: string; priceCents!: number; }`,
        `@Controller('api/v2/products')`,
        `export class ProductsController {`,
        `  @Get()`,
        `  list(): ProductDto { return { id: 'p1', priceCents: 1000 }; }`,
        `}`,
      ].join('\n'),
    );

    const result = analyzeFullStackMonorepo(
      [mapFile, feFile, beFile],
      'run-c02',
      new Map([
        [mapFile.path, 'u-map'],
        [feFile.path, 'u-fe'],
        [beFile.path, 'u-be'],
      ]),
    );

    expect(result.contractFindings.some((f) => f.filePath === mapFile.path)).toBe(false);
    const productFindings = result.contractFindings.filter((f) => f.filePath === feFile.path);
    expect(productFindings.length).toBeGreaterThanOrEqual(1);
    const combinedText = productFindings.map((f) => `${f.title} ${f.message}`).join('\n');
    expect(combinedText).toMatch(/price|v1|v2|version/i);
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

  it('BUG-C08: deterministic cross-exam does not refute bypassSecurityTrustHtml and marks defenseProvider=deterministic', async () => {
    const xssFile = makeAddedDiffFile(
      'src/app/unsafe.component.ts',
      [
        `import { Component } from '@angular/core';`,
        `import { DomSanitizer } from '@angular/platform-browser';`,
        `@Component({ selector: 'app-unsafe', template: '' })`,
        `export class UnsafeComponent {`,
        `  constructor(private sanitizer: DomSanitizer) {}`,
        `  render(input: string) {`,
        `    return this.sanitizer.bypassSecurityTrustHtml(input);`,
        `  }`,
        `}`,
      ].join('\n'),
    );
    const unit = makeUnit('u-unsafe', 'UnsafeComponent', [xssFile], {
      kind: 'component-triplet',
      riskTier: 'critical',
      riskScore: 95,
    });
    const finding = makeFinding({
      id: 'f-xss-bypass',
      unitId: 'u-unsafe',
      ruleId: 'ng-xss-innerhtml',
      filePath: xssFile.path,
      line: 7,
      severity: 'critical',
      category: 'security',
    });
    const run = makeMinimalRun({ units: [unit], findings: [finding] });

    const report = await runCrossExamination({
      run,
      environmentOverride: { claudeInstalled: false, codexInstalled: false },
    });

    expect(report.mode).toBe('deterministic-fallback');
    expect(report.defenseProvider).toBe('deterministic');
    expect(report.verdicts).toHaveLength(1);
    expect(report.verdicts[0]?.defenseProvider).toBe('deterministic');
    expect(report.verdicts[0]?.status).not.toBe('refuted');
  });

  it('BUG-C09, BUG-H02, BUG-H03, BUG-H10, BUG-H13 & Q-03: server security, symlink .git block, Host check, SSE revoke, triage-only & budget validation', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'prism-sec-v2-'));
    tempDirs.push(tmp);
    const repoA = path.join(tmp, 'repo-a');
    const repoB = path.join(tmp, 'repo-b');
    await fs.mkdir(path.join(repoA, 'src'), { recursive: true });
    await fs.mkdir(path.join(repoB, 'src'), { recursive: true });
    git(repoA, ['init', '-b', 'main']);
    git(repoA, ['config', 'user.email', 't@t.local']);
    git(repoA, ['config', 'user.name', 'T']);
    await fs.writeFile(path.join(repoA, 'src/index.ts'), 'export const a = 1;\n');
    await fs.symlink(path.join(repoA, '.git/config'), path.join(repoA, 'src/leak.ts'));
    git(repoA, ['add', 'src/index.ts']);
    git(repoA, ['commit', '-m', 'init']);

    await fs.writeFile(path.join(repoB, 'src/secret.ts'), 'export const secret = "top-secret";\n');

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

      // 4. Enable Companion Bridge in full mode, pair a device, then test security & downgrade to triage-only
      const enableRes = await fetch(`${server.url}/api/companion/enable`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ permissionMode: 'full', port: 0 }),
      });
      expect(enableRes.status).toBe(200);
      const bridgeStatus = (await enableRes.json()) as { port: number };
      const bridgeUrl = `http://127.0.0.1:${bridgeStatus.port}`;

      // Untrusted Internet Origin blocked on Companion Bridge with 403 and no ACAO
      const evilOriginRes = await fetch(`${bridgeUrl}/api/ping`, {
        headers: { Origin: 'https://evil-attacker.example' },
      });
      expect(evilOriginRes.status).toBe(403);
      expect(evilOriginRes.headers.get('access-control-allow-origin')).toBeNull();

      // Malformed LAN URL on Companion Bridge must return 400 and NEVER crash the Node process
      const malformedBridgeResp = await new Promise<string>((resolve, reject) => {
        const sock = net.createConnection({ host: '127.0.0.1', port: bridgeStatus.port }, () => {
          sock.write(`GET http://[::1 HTTP/1.1\r\nHost: 127.0.0.1:${bridgeStatus.port}\r\nConnection: close\r\n\r\n`);
        });
        let data = '';
        sock.on('data', (chunk) => (data += chunk.toString('utf8')));
        sock.on('end', () => resolve(data));
        sock.on('error', reject);
      });
      expect(malformedBridgeResp).toMatch(/^HTTP\/1\.1 400 /);
      expect((await fetch(`${bridgeUrl}/api/ping`)).status).toBe(200);

      // Generate pairing offer & pair device in full mode
      const offerRes = await fetch(`${server.url}/api/companion/pairing-code`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ permissionMode: 'full' }),
      });
      expect(offerRes.status).toBe(200);
      const offer = (await offerRes.json()) as { code: string; nonce: string };

      const pairRes = await fetch(`${bridgeUrl}/api/companion/pair`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: offer.code, nonce: offer.nonce, deviceName: 'Audit iPhone', platform: 'ios' }),
      });
      expect(pairRes.status).toBe(200);
      const paired = (await pairRes.json()) as { token: string; device: { id: string } };
      const companionToken = paired.token;

      // Companion cannot read arbitrary unreviewed repoB via file-slice (403)
      const arbitraryRead = await fetch(
        `${bridgeUrl}/api/repo/file-slice?repoPath=${encodeURIComponent(repoB)}&filePath=src/secret.ts&line=1`,
        { headers: { 'X-Prism-Companion-Token': companionToken } },
      );
      expect(arbitraryRead.status).toBe(403);

      // Q-03: Downgrade desktop bridge permissionMode to triage-only -> immediately constrains previously paired 'full' device!
      const downgradeRes = await fetch(`${server.url}/api/companion/enable`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ port: bridgeStatus.port, permissionMode: 'triage-only' }),
      });
      expect(downgradeRes.status).toBe(200);

      // Blocked in triage-only: POST /api/runs/:id/cross-exam -> 403
      const blockedCrossExam = await fetch(`${bridgeUrl}/api/runs/run-sec-v2/cross-exam`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Prism-Companion-Token': companionToken,
        },
        body: JSON.stringify({ mode: 'deterministic-fallback' }),
      });
      expect(blockedCrossExam.status).toBe(403);

      // Q-03: Marking false-positive in triage-only updates SQLite but does NOT write .review-rules/suppressions.json to disk
      const fpRes = await fetch(`${bridgeUrl}/api/runs/run-sec-v2/findings/f-sec-1`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'X-Prism-Companion-Token': companionToken,
        },
        body: JSON.stringify({ decision: 'false-positive', reason: 'triage-only test' }),
      });
      expect(fpRes.status).toBe(200);
      let suppressionFileExists = false;
      try {
        await fs.access(path.join(repoA, '.review-rules/suppressions.json'));
        suppressionFileExists = true;
      } catch {
        suppressionFileExists = false;
      }
      expect(suppressionFileExists).toBe(false);

      // BUG-H02: Open live SSE stream, then revokeDevice -> stream MUST close immediately!
      const sseClosed = new Promise<boolean>((resolve) => {
        const req = http.get(
          `${bridgeUrl}/api/companion/live?companionToken=${encodeURIComponent(companionToken)}`,
          (res) => {
            expect(res.statusCode).toBe(200);
            res.once('data', () => {
              fetch(`${server.url}/api/companion/devices/${paired.device.id}`, {
                method: 'DELETE',
              }).catch(() => {});
            });
            res.once('end', () => resolve(true));
            res.once('close', () => resolve(true));
          },
        );
        req.on('error', () => resolve(true));
      });
      const closedInTime = await Promise.race([
        sseClosed,
        new Promise<boolean>((r) => setTimeout(() => r(false), 3000)),
      ]);
      expect(closedInTime).toBe(true);

      const disableRes = await fetch(`${server.url}/api/companion/disable`, { method: 'POST' });
      expect(disableRes.status).toBe(200);
    } finally {
      await server.close();
      db.close();
    }
  });

  it('BUG-C10: filters cross-domain/secure/expired cookies and redacts individual cookie values in responsePreview', async () => {
    const cookies = [
      { name: 'session_id', value: 'secret-token-alpha-999', domain: '127.0.0.1', path: '/api', secure: false },
      { name: 'csrf', value: 'csrf-secret-beta-888', domain: '127.0.0.1', path: '/', secure: false },
      { name: 'other_site', value: 'should-not-leak-111', domain: 'evil.example.com', path: '/', secure: false },
      { name: 'https_only', value: 'secure-only-222', domain: '127.0.0.1', path: '/', secure: true },
      { name: 'expired', value: 'old-expired-333', domain: '127.0.0.1', path: '/', expires: 100 },
    ];

    const filtered = filterStorageStateCookiesForUrl(cookies, new URL('http://127.0.0.1:4100/api/orders'));
    expect(filtered.map((c) => c.name)).toEqual(['session_id', 'csrf']);

    const echoServer = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ echoed: req.headers.cookie ?? '' }));
    });
    await new Promise<void>((resolve) => echoServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = echoServer.address();
    const echoPort = typeof addr === 'object' && addr ? addr.port : 0;

    try {
      const apiFile = makeAddedDiffFile(
        'apps/api/src/orders.controller.ts',
        [
          `import { Controller, Get } from '@nestjs/common';`,
          `@Controller('api/orders')`,
          `export class OrdersController {`,
          `  @Get()`,
          `  list() { return []; }`,
          `}`,
        ].join('\n'),
      );
      const run = makeMinimalRun({
        units: [makeUnit('u-api', 'orders.controller.ts', [apiFile])],
      });

      const report = await runBackendApiVerification(run, {
        apiBaseUrl: `http://127.0.0.1:${echoPort}`,
        storageStateCookies: cookies,
      });
      const previews = report.results.map((r) => r.responsePreview ?? '').join('\n');
      expect(previews).not.toContain('secret-token-alpha-999');
      expect(previews).not.toContain('csrf-secret-beta-888');
      expect(previews).not.toContain('should-not-leak-111');
      // Verify path: '/api' cookie WAS actually delivered to /api/orders (redacted in preview!)
      const happy = report.results.find((r) => r.kind === 'happy-path');
      expect(happy?.status).toBe('passed');
      expect(happy?.responsePreview).toContain('session_id=[REDACTED]');
      expect(happy?.responsePreview).not.toContain('other_site=');
    } finally {
      await new Promise<void>((resolve) => echoServer.close(() => resolve()));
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
