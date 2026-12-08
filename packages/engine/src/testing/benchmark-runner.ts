import fs from 'node:fs';
import { performance } from 'node:perf_hooks';
import {
  DEFAULT_REVIEW_RULES,
  type Finding,
  type ParsedFileDiff,
  type PrTestCase,
  type RepoDNA,
  type ReviewRun,
  type VerificationBenchmarkCase,
  type VerificationBenchmarkReport,
} from '@prism/shared';
import { runAngularAstRules } from '../analyzer/angular-ast-rules.js';
import { analyzeFullStackMonorepo } from '../analyzer/fullstack-bridge.js';
import { groupIntoAngularUnits } from '../analyzer/triplet-grouper.js';
import { parseUnifiedDiff } from '../git/diff-parser.js';
import { generatePrTestPlan } from './pr-test-planner.js';
import { analyzePrSelfHealing } from './self-healer.js';

// ============================================================================
// Local Deterministic Verification Benchmark Suite
// Runs 4 realistic synthetic PR verification scenarios strictly in-memory
// (zero network calls, zero disk writes, < 2s total) against real PrismReview
// analyzers (`generatePrTestPlan`, `analyzePrSelfHealing`, `runAngularAstRules`,
// `analyzeFullStackMonorepo`).
//
// Pass rates are represented on a 0..100 percentage scale (matching
// `VerificationHealLoopResult` and `VerificationPowerPanel`); `deltaPct` is
// `avgFinalPassRate - avgBaselinePassRate` in percentage points.
// ============================================================================

const BENCHMARK_TIMESTAMP = '2026-01-01T00:00:00.000Z';

function roundPct(value: number): number {
  return Number(Math.max(0, Math.min(100, value)).toFixed(1));
}

function roundMs(value: number): number {
  return Number(Math.max(0.01, value).toFixed(2));
}

function makeAddedFileDiff(filePath: string, content: string): string {
  const lines = content.split('\n');
  return [
    `diff --git a/${filePath} b/${filePath}`,
    'new file mode 100644',
    '--- /dev/null',
    `+++ b/${filePath}`,
    `@@ -0,0 +1,${lines.length} @@`,
    ...lines.map((line) => `+${line}`),
  ].join('\n');
}

function makeModifiedSingleHunkDiff(
  filePath: string,
  hunkLines: Array<{ type: 'context' | 'del' | 'add'; content: string }>,
): string {
  const oldCount = hunkLines.filter((l) => l.type !== 'add').length;
  const newCount = hunkLines.filter((l) => l.type !== 'del').length;
  const body = hunkLines.map((l) => {
    const prefix = l.type === 'add' ? '+' : l.type === 'del' ? '-' : ' ';
    return `${prefix}${l.content}`;
  });
  return [
    `diff --git a/${filePath} b/${filePath}`,
    `--- a/${filePath}`,
    `+++ b/${filePath}`,
    `@@ -1,${oldCount} +1,${newCount} @@`,
    ...body,
  ].join('\n');
}

function buildSyntheticParsedFiles(
  rawDiffParts: string[],
  contentByPath: Record<string, string>,
): ParsedFileDiff[] {
  const parsed = parseUnifiedDiff(rawDiffParts.join('\n'));
  for (const file of parsed) {
    const fullContent = contentByPath[file.path];
    if (typeof fullContent === 'string') {
      file.newContent = fullContent;
    }
  }
  return parsed;
}

function buildSyntheticRun(params: {
  id: string;
  title: string;
  files: ParsedFileDiff[];
  findings?: Finding[];
}): { run: ReviewRun; unitIdByFile: Map<string, string> } {
  const { units, clusters } = groupIntoAngularUnits(params.files);
  const unitIdByFile = new Map<string, string>();
  for (const unit of units) {
    for (const file of unit.files) {
      unitIdByFile.set(file.path, unit.id);
    }
  }

  const totalAdditions = params.files.reduce((sum, f) => sum + f.additions, 0);
  const totalDeletions = params.files.reduce((sum, f) => sum + f.deletions, 0);

  const run: ReviewRun = {
    id: params.id,
    // Empty repoPath ensures in-memory analyzers never touch or walk the real filesystem
    repoPath: '',
    repoName: 'prism-benchmark-synthetic',
    pr: {
      id: `pr-${params.id}`,
      source: 'local-branch',
      title: params.title,
      author: 'prism-benchmark',
      baseRef: 'main',
      headRef: `bench/${params.id}`,
      additions: totalAdditions,
      deletions: totalDeletions,
      changedFiles: params.files.length,
      updatedAt: BENCHMARK_TIMESTAMP,
    },
    provider: 'ast-only',
    status: 'completed',
    startedAt: BENCHMARK_TIMESTAMP,
    completedAt: BENCHMARK_TIMESTAMP,
    summary: {
      totalFiles: params.files.length,
      noiseFilesCollapsed: 0,
      logicalUnits: units.length,
      highRiskUnits: units.filter((u) => u.riskTier === 'critical' || u.riskTier === 'high').length,
      totalAdditions,
      totalDeletions,
      healthScore: 85,
      countsByCategory: {
        duplicate: 0,
        structure: 0,
        consistency: 0,
        ast: 0,
        'ai-logic': 0,
        security: 0,
      },
      countsBySeverity: {
        critical: 0,
        high: 0,
        medium: 0,
        low: 0,
        info: 0,
      },
      countsByDecision: {
        pending: 0,
        accepted: 0,
        dismissed: 0,
        'false-positive': 0,
      },
    },
    units,
    clusters,
    findings: params.findings ?? [],
    consistencyMetrics: [],
    duplicates: [],
    checkpoints: [],
  };

  return { run, unitIdByFile };
}

function createEmptySyntheticDna(): RepoDNA {
  return {
    repoPath: '',
    repoName: 'prism-benchmark-synthetic',
    scannedAt: BENCHMARK_TIMESTAMP,
    totalFilesScanned: 0,
    assets: [],
    folderRules: [],
    goldenPatterns: {
      diStyle: 'inject',
      stateStyle: 'signals',
      controlFlowStyle: 'modern-at',
      changeDetectionDefault: 'OnPush',
      componentStyle: 'standalone',
      sharedConstantsDirs: [],
      sharedUtilsDirs: [],
      sharedModelsDirs: [],
      sharedComponentsDirs: [],
      stats: {
        totalComponents: 1,
        injectCount: 1,
        constructorCount: 0,
        signalsCount: 1,
        behaviorSubjectCount: 0,
        onPushCount: 1,
        modernControlFlowCount: 1,
        legacyControlFlowCount: 0,
        standaloneCount: 1,
      },
    },
  };
}

// ============================================================================
// Scenario 1: Broken `data-testid` Selector Rename + Autify Self-Healing Recovery
// ============================================================================

function extractTestIdsFromSpec(specSource: string): string[] {
  const matches: string[] = [];
  const re = /getByTestId\(\s*['"]([^'"]+)['"]\s*\)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(specSource)) !== null) {
    matches.push(match[1]);
  }
  return matches;
}

function countTemplateTestIdMatches(specSource: string, templateHtml: string): {
  matched: number;
  total: number;
} {
  const testIds = extractTestIdsFromSpec(specSource);
  let matched = 0;
  for (const id of testIds) {
    if (templateHtml.includes(`data-testid="${id}"`)) {
      matched++;
    }
  }
  return { matched, total: testIds.length };
}

async function runScenario1SelectorSelfHealing(): Promise<VerificationBenchmarkCase> {
  const start = performance.now();

  const templatePath =
    'src/app/features/orders/components/order-checkout/order-checkout.component.html';
  const componentPath =
    'src/app/features/orders/components/order-checkout/order-checkout.component.ts';
  const specPath = 'e2e/order-checkout.spec.ts';

  const templateHunk: Array<{ type: 'context' | 'del' | 'add'; content: string }> = [
    { type: 'context', content: '<section class="checkout-page">' },
    { type: 'context', content: '  <h1 data-testid="checkout-heading">Order Checkout</h1>' },
    { type: 'context', content: '  <div data-testid="order-summary-total">Total: $149.00</div>' },
    {
      type: 'del',
      content: '  <input type="text" data-testid="promo-code-input" placeholder="Promo code" />',
    },
    {
      type: 'add',
      content: '  <input type="text" data-testid="coupon-code-input" placeholder="Promo code" />',
    },
    {
      type: 'del',
      content: '  <button type="submit" data-testid="checkout-submit-btn">Place Order</button>',
    },
    {
      type: 'add',
      content:
        '  <button type="submit" data-testid="order-confirm-submit-btn">Place Order</button>',
    },
    { type: 'context', content: '</section>' },
  ];

  const newTemplateHtml = templateHunk
    .filter((l) => l.type !== 'del')
    .map((l) => l.content)
    .join('\n');

  const componentTs = [
    `import { ChangeDetectionStrategy, Component } from '@angular/core';`,
    `@Component({`,
    `  selector: 'app-order-checkout',`,
    `  standalone: true,`,
    `  templateUrl: './order-checkout.component.html',`,
    `  changeDetection: ChangeDetectionStrategy.OnPush,`,
    `})`,
    `export class OrderCheckoutComponent {`,
    `  submitOrder(): void {}`,
    `}`,
  ].join('\n');

  const specTs = [
    `import { expect, test } from '@playwright/test';`,
    ``,
    `test('order checkout flow', async ({ page }) => {`,
    `  await page.goto('/orders/checkout');`,
    `  await expect(page.getByTestId('checkout-heading')).toBeVisible();`,
    `  await expect(page.getByTestId('order-summary-total')).toBeVisible();`,
    `  await page.getByTestId('promo-code-input').fill('SAVE20');`,
    `  await page.getByTestId('checkout-submit-btn').click();`,
    `});`,
  ].join('\n');

  const files = buildSyntheticParsedFiles(
    [
      makeModifiedSingleHunkDiff(templatePath, templateHunk),
      makeAddedFileDiff(componentPath, componentTs),
      makeAddedFileDiff(specPath, specTs),
    ],
    {
      [templatePath]: newTemplateHtml,
      [componentPath]: componentTs,
      [specPath]: specTs,
    },
  );

  const { run } = buildSyntheticRun({
    id: 'bench-selector-self-healing',
    title: 'Rename checkout data-testid attributes without updating E2E spec',
    files,
  });

  // Execute real PrismReview analyzers
  const testPlan = generatePrTestPlan(run);
  const healingReport = await analyzePrSelfHealing(run);

  const baselineEval = countTemplateTestIdMatches(specTs, newTemplateHtml);

  // Apply Autify self-healing proposals in-memory to verify selector recovery
  const healedSpecLines = specTs.split('\n');
  let appliedCount = 0;
  for (const proposal of healingReport.proposals) {
    if (proposal.specFilePath !== specPath || !proposal.canAutoPatch) continue;
    const idx = proposal.specLine - 1;
    if (idx >= 0 && idx < healedSpecLines.length && healedSpecLines[idx] === proposal.beforeSpecLine) {
      healedSpecLines[idx] = proposal.afterSpecLine;
      appliedCount++;
    }
  }
  const healedSpecTs = healedSpecLines.join('\n');
  const finalEval = countTemplateTestIdMatches(healedSpecTs, newTemplateHtml);

  const totalSelectors = Math.max(1, baselineEval.total);
  const baselinePassRate = roundPct((baselineEval.matched / totalSelectors) * 100);
  const finalPassRate = roundPct((finalEval.matched / totalSelectors) * 100);
  const durationMs = roundMs(performance.now() - start);

  const passed =
    testPlan.testCases.length > 0 &&
    healingReport.brokenSelectorsFound >= 2 &&
    appliedCount >= 2 &&
    finalPassRate === 100 &&
    finalPassRate > baselinePassRate;

  return {
    id: 'selector-self-healing',
    name: 'Broken data-testid Rename + Autify Self-Healing Recovery',
    baselinePassRate,
    finalPassRate,
    healedCount: appliedCount,
    durationMs,
    passed,
  };
}

// ============================================================================
// Scenario 2: Angular `OnPush` + `console.log` Hygiene + Route Smoke Verification
// ============================================================================

async function runScenario2AngularOnPushHygiene(): Promise<VerificationBenchmarkCase> {
  const start = performance.now();

  const routesPath = 'src/app/features/billing/billing.routes.ts';
  const compTsPath =
    'src/app/features/billing/components/invoice-panel/invoice-panel.component.ts';
  const compHtmlPath =
    'src/app/features/billing/components/invoice-panel/invoice-panel.component.html';

  const routesTs = [
    `import type { Routes } from '@angular/router';`,
    `import { InvoicePanelComponent } from './components/invoice-panel/invoice-panel.component';`,
    `export const BILLING_ROUTES: Routes = [`,
    `  { path: 'billing/invoices', component: InvoicePanelComponent },`,
    `];`,
  ].join('\n');

  const compHtml = [
    `<section class="invoice-panel">`,
    `  <h1>Billing Invoices</h1>`,
    `  <button type="button" data-testid="download-invoice-btn">Download PDF</button>`,
    `</section>`,
  ].join('\n');

  const baselineCompTs = [
    `import { Component } from '@angular/core';`,
    `@Component({`,
    `  selector: 'app-invoice-panel',`,
    `  standalone: true,`,
    `  templateUrl: './invoice-panel.component.html',`,
    `})`,
    `export class InvoicePanelComponent {`,
    `  invoices: string[] = ['INV-1001'];`,
    `  downloadInvoice(id: string): void {`,
    `    console.log('Downloading invoice', id);`,
    `  }`,
    `}`,
  ].join('\n');

  const healedCompTs = [
    `import { ChangeDetectionStrategy, Component } from '@angular/core';`,
    `@Component({`,
    `  selector: 'app-invoice-panel',`,
    `  standalone: true,`,
    `  templateUrl: './invoice-panel.component.html',`,
    `  changeDetection: ChangeDetectionStrategy.OnPush,`,
    `})`,
    `export class InvoicePanelComponent {`,
    `  invoices: string[] = ['INV-1001'];`,
    `  downloadInvoice(id: string): string {`,
    `    return id;`,
    `  }`,
    `}`,
  ].join('\n');

  const targetRules = DEFAULT_REVIEW_RULES.filter(
    (r) => r.id === 'ng-missing-onpush' || r.id === 'ts-console-log',
  );
  const syntheticDna = createEmptySyntheticDna();

  // Baseline analysis
  const baselineFiles = buildSyntheticParsedFiles(
    [
      makeAddedFileDiff(routesPath, routesTs),
      makeAddedFileDiff(compTsPath, baselineCompTs),
      makeAddedFileDiff(compHtmlPath, compHtml),
    ],
    {
      [routesPath]: routesTs,
      [compTsPath]: baselineCompTs,
      [compHtmlPath]: compHtml,
    },
  );
  const baselineBuild = buildSyntheticRun({
    id: 'bench-angular-hygiene-baseline',
    title: 'Add billing invoices panel',
    files: baselineFiles,
  });

  const baselineFindings = runAngularAstRules(
    baselineFiles,
    targetRules,
    syntheticDna,
    baselineBuild.run.id,
    baselineBuild.unitIdByFile,
    undefined,
    '',
  );
  baselineBuild.run.findings = baselineFindings;

  const testPlan = generatePrTestPlan(baselineBuild.run);
  const hasRouteSmoke = testPlan.testCases.some(
    (tc) => tc.category === 'route-smoke' && tc.routePath.includes('billing/invoices'),
  );
  const hasComponentInteraction = testPlan.testCases.some(
    (tc) => tc.category === 'component-interaction',
  );

  // Healed re-verification
  const healedFiles = buildSyntheticParsedFiles(
    [
      makeAddedFileDiff(routesPath, routesTs),
      makeAddedFileDiff(compTsPath, healedCompTs),
      makeAddedFileDiff(compHtmlPath, compHtml),
    ],
    {
      [routesPath]: routesTs,
      [compTsPath]: healedCompTs,
      [compHtmlPath]: compHtml,
    },
  );
  const healedBuild = buildSyntheticRun({
    id: 'bench-angular-hygiene-healed',
    title: 'Add billing invoices panel (healed)',
    files: healedFiles,
  });
  const healedFindings = runAngularAstRules(
    healedFiles,
    targetRules,
    syntheticDna,
    healedBuild.run.id,
    healedBuild.unitIdByFile,
    undefined,
    '',
  );

  const baselineHasOnPushViolation = baselineFindings.some((f) => f.ruleId === 'ng-missing-onpush');
  const baselineHasConsoleViolation = baselineFindings.some((f) => f.ruleId === 'ts-console-log');
  const healedHasOnPushViolation = healedFindings.some((f) => f.ruleId === 'ng-missing-onpush');
  const healedHasConsoleViolation = healedFindings.some((f) => f.ruleId === 'ts-console-log');

  const totalChecks = 4;
  const baselineChecksPassed =
    (hasRouteSmoke ? 1 : 0) +
    (hasComponentInteraction ? 1 : 0) +
    (baselineHasOnPushViolation ? 0 : 1) +
    (baselineHasConsoleViolation ? 0 : 1);
  const finalChecksPassed =
    (hasRouteSmoke ? 1 : 0) +
    (hasComponentInteraction ? 1 : 0) +
    (healedHasOnPushViolation ? 0 : 1) +
    (healedHasConsoleViolation ? 0 : 1);

  const baselinePassRate = roundPct((baselineChecksPassed / totalChecks) * 100);
  const finalPassRate = roundPct((finalChecksPassed / totalChecks) * 100);
  const healedCount = Math.max(0, baselineFindings.length - healedFindings.length);
  const durationMs = roundMs(performance.now() - start);

  const passed =
    baselineHasOnPushViolation &&
    baselineHasConsoleViolation &&
    healedFindings.length === 0 &&
    hasRouteSmoke &&
    hasComponentInteraction &&
    finalPassRate === 100;

  return {
    id: 'angular-onpush-hygiene-smoke',
    name: 'Angular OnPush + console.log Hygiene + Route Smoke Verification',
    baselinePassRate,
    finalPassRate,
    healedCount,
    durationMs,
    passed,
  };
}

// ============================================================================
// Scenario 3: Multi-Route RBAC / Auth-Guard Coverage Planning
// ============================================================================

function hasUnguardedSensitiveRouteWarning(testCase: PrTestCase): boolean {
  return /without an explicit route guard hint/i.test(testCase.description);
}

async function runScenario3RbacAuthGuardCoverage(): Promise<VerificationBenchmarkCase> {
  const start = performance.now();

  const routesPath = 'src/app/app.routes.ts';
  const guardPath = 'src/app/core/guards/admin-role.guard.ts';
  const compTsPath = 'src/app/features/admin/components/user-directory/user-directory.component.ts';
  const compHtmlPath =
    'src/app/features/admin/components/user-directory/user-directory.component.html';

  const baselineRoutesTs = [
    `import type { Routes } from '@angular/router';`,
    `import { authGuard } from './core/guards/auth.guard';`,
    `import { adminRoleGuard } from './core/guards/admin-role.guard';`,
    `export const APP_ROUTES: Routes = [`,
    `  {`,
    `    path: 'admin/users',`,
    `    canActivate: [authGuard, adminRoleGuard],`,
    `    loadComponent: () => import('./features/admin/components/user-directory/user-directory.component').then((m) => m.UserDirectoryComponent),`,
    `  },`,
    `  {`,
    `    path: 'admin/audit-logs',`,
    `    canActivate: [authGuard, adminRoleGuard],`,
    `    loadComponent: () => import('./features/audit/audit-logs.component').then((m) => m.AuditLogsComponent),`,
    `  },`,
    `  {`,
    `    path: 'settings/billing',`,
    `    loadComponent: () => import('./features/settings/billing-settings.component').then((m) => m.BillingSettingsComponent),`,
    `  },`,
    `];`,
  ].join('\n');

  const healedRoutesTs = [
    `import type { Routes } from '@angular/router';`,
    `import { authGuard } from './core/guards/auth.guard';`,
    `import { adminRoleGuard } from './core/guards/admin-role.guard';`,
    `export const APP_ROUTES: Routes = [`,
    `  {`,
    `    path: 'admin/users',`,
    `    canActivate: [authGuard, adminRoleGuard],`,
    `    loadComponent: () => import('./features/admin/components/user-directory/user-directory.component').then((m) => m.UserDirectoryComponent),`,
    `  },`,
    `  {`,
    `    path: 'admin/audit-logs',`,
    `    canActivate: [authGuard, adminRoleGuard],`,
    `    loadComponent: () => import('./features/audit/audit-logs.component').then((m) => m.AuditLogsComponent),`,
    `  },`,
    `  {`,
    `    path: 'settings/billing',`,
    `    canActivate: [authGuard, adminRoleGuard],`,
    `    loadComponent: () => import('./features/settings/billing-settings.component').then((m) => m.BillingSettingsComponent),`,
    `  },`,
    `];`,
  ].join('\n');

  const guardTs = [
    `import type { CanActivateFn } from '@angular/router';`,
    `export const adminRoleGuard: CanActivateFn = () => true;`,
  ].join('\n');

  const compTs = [
    `import { ChangeDetectionStrategy, Component } from '@angular/core';`,
    `@Component({`,
    `  selector: 'app-user-directory',`,
    `  standalone: true,`,
    `  templateUrl: './user-directory.component.html',`,
    `  changeDetection: ChangeDetectionStrategy.OnPush,`,
    `})`,
    `export class UserDirectoryComponent {}`,
  ].join('\n');

  const compHtml = [
    `<section>`,
    `  <h1>User Directory</h1>`,
    `  <button type="button" data-testid="invite-user-btn">Invite Member</button>`,
    `</section>`,
  ].join('\n');

  const baselineFiles = buildSyntheticParsedFiles(
    [
      makeAddedFileDiff(routesPath, baselineRoutesTs),
      makeAddedFileDiff(guardPath, guardTs),
      makeAddedFileDiff(compTsPath, compTs),
      makeAddedFileDiff(compHtmlPath, compHtml),
    ],
    {
      [routesPath]: baselineRoutesTs,
      [guardPath]: guardTs,
      [compTsPath]: compTs,
      [compHtmlPath]: compHtml,
    },
  );
  const { run: baselineRun } = buildSyntheticRun({
    id: 'bench-rbac-baseline',
    title: 'Add multi-route admin & billing settings RBAC routes',
    files: baselineFiles,
  });
  const baselinePlan = generatePrTestPlan(baselineRun);

  const healedFiles = buildSyntheticParsedFiles(
    [
      makeAddedFileDiff(routesPath, healedRoutesTs),
      makeAddedFileDiff(guardPath, guardTs),
      makeAddedFileDiff(compTsPath, compTs),
      makeAddedFileDiff(compHtmlPath, compHtml),
    ],
    {
      [routesPath]: healedRoutesTs,
      [guardPath]: guardTs,
      [compTsPath]: compTs,
      [compHtmlPath]: compHtml,
    },
  );
  const { run: healedRun } = buildSyntheticRun({
    id: 'bench-rbac-healed',
    title: 'Add multi-route admin & billing settings RBAC routes (guarded)',
    files: healedFiles,
  });
  const healedPlan = generatePrTestPlan(healedRun);

  const baselineSmokeCases = baselinePlan.testCases.filter((tc) => tc.category === 'route-smoke');
  const healedSmokeCases = healedPlan.testCases.filter((tc) => tc.category === 'route-smoke');

  const baselineUnguarded = baselineSmokeCases.filter(hasUnguardedSensitiveRouteWarning).length;
  const healedUnguarded = healedSmokeCases.filter(hasUnguardedSensitiveRouteWarning).length;

  const baselineTotal = Math.max(1, baselineSmokeCases.length);
  const healedTotal = Math.max(1, healedSmokeCases.length);

  const baselinePassRate = roundPct(((baselineTotal - baselineUnguarded) / baselineTotal) * 100);
  const finalPassRate = roundPct(((healedTotal - healedUnguarded) / healedTotal) * 100);
  const healedCount = Math.max(0, baselineUnguarded - healedUnguarded);
  const durationMs = roundMs(performance.now() - start);

  const passed =
    baselinePlan.detectedRoutes.length >= 3 &&
    baselineSmokeCases.length >= 3 &&
    baselineUnguarded >= 1 &&
    healedUnguarded === 0 &&
    finalPassRate === 100;

  return {
    id: 'rbac-auth-guard-coverage',
    name: 'Multi-Route RBAC / Auth-Guard Coverage Planning',
    baselinePassRate,
    finalPassRate,
    healedCount,
    durationMs,
    passed,
  };
}

// ============================================================================
// Scenario 4: Full-Stack FE↔BE Contract Drift Detection
// ============================================================================

async function runScenario4FullStackContractDrift(): Promise<VerificationBenchmarkCase> {
  const start = performance.now();

  const feServicePath = 'apps/portal/src/app/orders/order-api.service.ts';
  const beDtoPath = 'apps/api/src/orders/orders.dto.ts';
  const beControllerPath = 'apps/api/src/orders/orders.controller.ts';

  const baselineFeService = [
    `import { Injectable } from '@angular/core';`,
    `import { HttpClient } from '@angular/common/http';`,
    `interface OrderSummary {`,
    `  grandTotal: number;`,
    `  status: string;`,
    `}`,
    `interface OrderReceipt {`,
    `  totalPrice: number;`,
    `  status: string;`,
    `}`,
    `@Injectable({ providedIn: 'root' })`,
    `export class OrderApiService {`,
    `  constructor(private http: HttpClient) {}`,
    `  listOrders() {`,
    `    return this.http.get<OrderSummary[]>('/api/orders');`,
    `  }`,
    `  createOrder(payload: { items: string[] }) {`,
    `    return this.http.post<OrderReceipt>('/api/orders', payload);`,
    `  }`,
    `  updateOrder(id: string, body: unknown) {`,
    `    return this.http.put<OrderSummary>(\`/api/v1/orders/\${id}\`, body);`,
    `  }`,
    `}`,
  ].join('\n');

  const healedFeService = [
    `import { Injectable } from '@angular/core';`,
    `import { HttpClient } from '@angular/common/http';`,
    `interface OrderSummary {`,
    `  grandTotal: number;`,
    `  status: string;`,
    `}`,
    `interface OrderReceipt {`,
    `  grandTotal: number;`,
    `  status: string;`,
    `}`,
    `@Injectable({ providedIn: 'root' })`,
    `export class OrderApiService {`,
    `  constructor(private http: HttpClient) {}`,
    `  listOrders() {`,
    `    return this.http.get<OrderSummary[]>('/api/orders');`,
    `  }`,
    `  createOrder(payload: { items: string[] }) {`,
    `    return this.http.post<OrderReceipt>('/api/orders', payload);`,
    `  }`,
    `  updateOrder(id: string, body: unknown) {`,
    `    return this.http.patch<OrderSummary>(\`/api/v1/orders/\${id}\`, body);`,
    `  }`,
    `}`,
  ].join('\n');

  const beDto = [
    `export class CreateOrderDto {`,
    `  items!: string[];`,
    `}`,
    `export class OrderResponseDto {`,
    `  grandTotal!: number;`,
    `  status!: string;`,
    `}`,
  ].join('\n');

  const beController = [
    `import { Body, Controller, Get, Param, Patch, Post, UseGuards } from '@nestjs/common';`,
    `import { CreateOrderDto, OrderResponseDto } from './orders.dto';`,
    `@Controller('api/orders')`,
    `@UseGuards(JwtAuthGuard)`,
    `export class OrdersController {`,
    `  @Get()`,
    `  list(): Promise<OrderResponseDto[]> {`,
    `    return Promise.resolve([]);`,
    `  }`,
    `  @Post()`,
    `  create(@Body() dto: CreateOrderDto): Promise<OrderResponseDto> {`,
    `    return Promise.resolve({ grandTotal: 100, status: 'PENDING' });`,
    `  }`,
    `  @Patch(':id')`,
    `  update(@Param('id') id: string): Promise<OrderResponseDto> {`,
    `    return Promise.resolve({ grandTotal: 100, status: 'PAID' });`,
    `  }`,
    `}`,
  ].join('\n');

  // Baseline analysis
  const baselineFiles = buildSyntheticParsedFiles(
    [
      makeAddedFileDiff(feServicePath, baselineFeService),
      makeAddedFileDiff(beDtoPath, beDto),
      makeAddedFileDiff(beControllerPath, beController),
    ],
    {
      [feServicePath]: baselineFeService,
      [beDtoPath]: beDto,
      [beControllerPath]: beController,
    },
  );
  const baselineBuild = buildSyntheticRun({
    id: 'bench-fullstack-baseline',
    title: 'Full-stack orders API integration with DTO & HTTP method drift',
    files: baselineFiles,
  });

  const baselineFs = analyzeFullStackMonorepo(
    baselineFiles,
    baselineBuild.run.id,
    baselineBuild.unitIdByFile,
  );
  baselineBuild.run.findings = baselineFs.contractFindings;
  const plan = generatePrTestPlan(baselineBuild.run);

  // Healed re-analysis
  const healedFiles = buildSyntheticParsedFiles(
    [
      makeAddedFileDiff(feServicePath, healedFeService),
      makeAddedFileDiff(beDtoPath, beDto),
      makeAddedFileDiff(beControllerPath, beController),
    ],
    {
      [feServicePath]: healedFeService,
      [beDtoPath]: beDto,
      [beControllerPath]: beController,
    },
  );
  const healedBuild = buildSyntheticRun({
    id: 'bench-fullstack-healed',
    title: 'Full-stack orders API integration (aligned contracts)',
    files: healedFiles,
  });
  const healedFs = analyzeFullStackMonorepo(
    healedFiles,
    healedBuild.run.id,
    healedBuild.unitIdByFile,
  );

  const baselineTotal = Math.max(1, baselineFs.report.bridges.length);
  const baselineMatched = baselineFs.report.bridges.filter((b) => b.status === 'matched').length;

  const healedTotal = Math.max(1, healedFs.report.bridges.length);
  const healedMatched = healedFs.report.bridges.filter((b) => b.status === 'matched').length;

  const baselinePassRate = roundPct((baselineMatched / baselineTotal) * 100);
  const finalPassRate = roundPct((healedMatched / healedTotal) * 100);
  const healedCount = Math.max(
    0,
    baselineFs.report.contractDriftCount - healedFs.report.contractDriftCount,
  );
  const durationMs = roundMs(performance.now() - start);

  const passed =
    baselineFs.report.isMonorepo &&
    baselineFs.report.contractDriftCount === 2 &&
    healedFs.report.contractDriftCount === 0 &&
    healedFs.report.bridges.length === 3 &&
    plan.testCases.length > 0 &&
    finalPassRate === 100;

  return {
    id: 'fullstack-contract-drift',
    name: 'Full-Stack FE↔BE Contract Drift Detection',
    baselinePassRate,
    finalPassRate,
    healedCount,
    durationMs,
    passed,
  };
}

// ============================================================================
// Public Entry Point
// ============================================================================

export async function runLocalVerificationBenchmark(
  repoPath: string,
): Promise<
  VerificationBenchmarkReport & {
    synthetic: true;
    benchmarkKind: 'synthetic-engine-self-test';
    note: string;
  }
> {
  if (typeof repoPath !== 'string' || repoPath.trim().length === 0 || !fs.existsSync(repoPath)) {
    const err = new Error(
      `Invalid repoPath "${String(repoPath ?? '')}": repository directory does not exist.`,
    ) as Error & { statusCode?: number };
    err.statusCode = 400;
    throw err;
  }

  const stat = fs.statSync(repoPath);
  if (!stat.isDirectory()) {
    const err = new Error(
      `Invalid repoPath "${repoPath}": path must be an existing repository directory.`,
    ) as Error & { statusCode?: number };
    err.statusCode = 400;
    throw err;
  }

  const cases: VerificationBenchmarkCase[] = [
    await runScenario1SelectorSelfHealing(),
    await runScenario2AngularOnPushHygiene(),
    await runScenario3RbacAuthGuardCoverage(),
    await runScenario4FullStackContractDrift(),
  ];

  const count = Math.max(1, cases.length);
  const avgBaselinePassRate = roundPct(
    cases.reduce((sum, item) => sum + item.baselinePassRate, 0) / count,
  );
  const avgFinalPassRate = roundPct(
    cases.reduce((sum, item) => sum + item.finalPassRate, 0) / count,
  );
  const deltaPct = Number((avgFinalPassRate - avgBaselinePassRate).toFixed(1));
  const avgDurationMs = roundMs(
    cases.reduce((sum, item) => sum + item.durationMs, 0) / count,
  );

  return {
    generatedAt: new Date().toISOString(),
    repoPath,
    synthetic: true,
    benchmarkKind: 'synthetic-engine-self-test',
    note: 'Synthetic Engine Self-Test: runs 4 fixed in-memory verification fixtures to validate engine capabilities (not a live measurement of your repository code).',
    cases: cases.map((c) => ({
      ...c,
      name: c.name.startsWith('[Synthetic]') ? c.name : `[Synthetic] ${c.name}`,
    })),
    avgBaselinePassRate,
    avgFinalPassRate,
    deltaPct,
    avgDurationMs,
  };
}
