import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  AngularUnit,
  Finding,
  PrRuntimeVerificationRun,
  PrTestCase,
  PrTestCaseResult,
  PrTestPlan,
  ReviewRun,
} from '@prism/shared';

vi.mock('../ai/claude-cli.js', () => ({
  runClaudeStructured: vi.fn(),
}));

vi.mock('../ai/codex-cli.js', () => ({
  runCodexStructured: vi.fn(),
}));

import { runClaudeStructured } from '../ai/claude-cli.js';
import { runCodexStructured } from '../ai/codex-cli.js';
import {
  buildStandardizedPrd,
  generateIntentDrivenTestPlan,
} from '../testing/prd-intent-planner.js';
import {
  deleteRegressionMemoryEntry,
  listRegressionMemory,
  matchRegressionCasesForRun,
  recordVerificationRegressions,
} from '../testing/regression-memory.js';

const tempDirs: string[] = [];

function createTempMemoryPath(prefix = 'prism-regression-mem-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return path.join(dir, 'regression-memory.json');
}

afterEach(() => {
  vi.clearAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

// ============================================================================
// Test Fixture Builders
// ============================================================================

function createUnit(overrides: Partial<AngularUnit> = {}): AngularUnit {
  return {
    id: overrides.id ?? 'unit-orders-checkout',
    name: overrides.name ?? 'OrderCheckoutComponent',
    basePath:
      overrides.basePath ??
      'src/app/features/orders/components/order-checkout/order-checkout',
    featureCluster: overrides.featureCluster ?? 'orders',
    kind: overrides.kind ?? 'component-triplet',
    riskTier: overrides.riskTier ?? 'high',
    riskScore: overrides.riskScore ?? 78,
    riskReasons: overrides.riskReasons ?? ['Modifies checkout payment flow'],
    files: overrides.files ?? [
      {
        path: 'src/app/features/orders/orders.routes.ts',
        status: 'modified',
        role: 'route',
        additions: 12,
        deletions: 2,
        isBinary: false,
        isNoise: false,
        hunks: [],
        newContent: `
          export const ORDERS_ROUTES = [
            { path: 'orders/checkout', component: OrderCheckoutComponent },
            { path: 'orders/success', component: OrderSuccessComponent },
          ];
        `,
      },
      {
        path: 'src/app/features/orders/components/order-checkout/order-checkout.component.html',
        status: 'modified',
        role: 'component-html',
        additions: 18,
        deletions: 4,
        isBinary: false,
        isNoise: false,
        hunks: [],
        newContent: `
          <main>
            <h1>Order Checkout</h1>
            <input data-testid="coupon-input" name="couponCode" placeholder="Enter coupon code" />
            <button data-testid="checkout-submit-btn" type="submit">Thanh toán</button>
          </main>
        `,
      },
      {
        path: 'src/app/features/orders/services/orders-api.service.ts',
        status: 'modified',
        role: 'service',
        additions: 15,
        deletions: 1,
        isBinary: false,
        isNoise: false,
        hunks: [],
        newContent: `
          export class OrdersApiService {
            submitCheckout(payload: unknown) {
              return this.http.post('/api/orders/checkout', payload);
            }
          }
        `,
      },
    ],
    totalAdditions: overrides.totalAdditions ?? 45,
    totalDeletions: overrides.totalDeletions ?? 7,
    blastRadius: overrides.blastRadius ?? [],
    findingCounts: overrides.findingCounts ?? {
      duplicate: 0,
      structure: 0,
      consistency: 0,
      ast: 1,
      ai: 0,
      total: 1,
    },
  };
}

function createFinding(overrides: Partial<Finding> = {}): Finding {
  return {
    id: overrides.id ?? 'finding-1',
    runId: overrides.runId ?? 'run-1',
    unitId: overrides.unitId ?? 'unit-orders-checkout',
    filePath:
      overrides.filePath ??
      'src/app/features/orders/components/order-checkout/order-checkout.component.ts',
    line: overrides.line ?? 42,
    side: 'RIGHT',
    category: overrides.category ?? 'ast',
    severity: overrides.severity ?? 'high',
    source: overrides.source ?? 'ast-100',
    ruleId: overrides.ruleId ?? 'ng-rxjs-subscribe-leak',
    ruleName: overrides.ruleName ?? 'RxJS Subscribe Leak',
    title: overrides.title ?? 'Missing takeUntilDestroyed on checkout subscription',
    message: overrides.message ?? 'Subscription may leak on route navigation.',
    decision: overrides.decision ?? 'pending',
    verified: true,
    confidence: 1,
  };
}

function createReviewRun(overrides: Partial<ReviewRun> = {}): ReviewRun {
  const units = overrides.units ?? [createUnit()];
  const findings = overrides.findings ?? [createFinding({ runId: overrides.id ?? 'run-1' })];
  return {
    id: overrides.id ?? 'run-1',
    repoPath: overrides.repoPath ?? '/repos/prism-shop',
    repoName: overrides.repoName ?? 'prism-shop',
    pr: overrides.pr ?? {
      id: 'pr-101',
      source: 'github-pr',
      number: 101,
      title: 'feat(orders): add coupon checkout & admin order management',
      author: 'dev-tung',
      baseRef: 'main',
      headRef: 'feat/orders-checkout',
      additions: 45,
      deletions: 7,
      changedFiles: 3,
      updatedAt: '2026-12-06T12:00:00.000Z',
    },
    provider: overrides.provider ?? 'ast-only',
    status: overrides.status ?? 'completed',
    startedAt: overrides.startedAt ?? '2026-12-06T12:00:00.000Z',
    completedAt: overrides.completedAt ?? '2026-12-06T12:01:00.000Z',
    summary: overrides.summary ?? {
      totalFiles: 3,
      noiseFilesCollapsed: 0,
      logicalUnits: units.length,
      highRiskUnits: 1,
      totalAdditions: 45,
      totalDeletions: 7,
      healthScore: 82,
      countsByCategory: {
        duplicate: 0,
        structure: 0,
        consistency: 0,
        ast: findings.length,
        'ai-logic': 0,
        security: 0,
      },
      countsBySeverity: {
        critical: 0,
        high: findings.length,
        medium: 0,
        low: 0,
        info: 0,
      },
      countsByDecision: {
        pending: findings.length,
        accepted: 0,
        dismissed: 0,
        'false-positive': 0,
      },
    },
    units,
    clusters: overrides.clusters ?? [],
    findings,
    consistencyMetrics: overrides.consistencyMetrics ?? [],
    duplicates: overrides.duplicates ?? [],
    checkpoints: overrides.checkpoints ?? [],
    changedFilesSincePrevRun: overrides.changedFilesSincePrevRun,
  };
}

function createVerificationRun(
  runId: string,
  planId: string,
  results: PrTestCaseResult[],
): PrRuntimeVerificationRun {
  return {
    id: `verify-${runId}`,
    runId,
    planId,
    baseUrl: 'http://localhost:4200',
    startedAt: '2026-12-06T12:05:00.000Z',
    completedAt: '2026-12-06T12:05:10.000Z',
    durationMs: 10_000,
    browserInfo: {
      name: 'Chromium',
      mode: 'chromium-sandbox',
    },
    status: results.some((r) => r.status === 'failed')
      ? 'failed'
      : results.some((r) => r.status === 'healed')
        ? 'healed'
        : 'passed',
    totals: {
      total: results.length,
      passed: results.filter((r) => r.status === 'passed').length,
      healed: results.filter((r) => r.status === 'healed').length,
      failed: results.filter((r) => r.status === 'failed').length,
      consoleErrors: results.reduce(
        (acc, r) => acc + r.diagnostics.filter((d) => d.kind === 'console-error').length,
        0,
      ),
      networkErrors: results.reduce(
        (acc, r) => acc + r.diagnostics.filter((d) => d.kind === 'network-error').length,
        0,
      ),
    },
    results,
    agentFeedbackPrompt: '# Feedback',
  };
}

// ============================================================================
// 1. PRD Parsing Tests (Vietnamese & English + Code Synthesis + AI Fallback)
// ============================================================================

describe('buildStandardizedPrd', () => {
  it('parses Vietnamese PRD markdown into structured features with AC, edge cases, routes & API endpoints', async () => {
    const run = createReviewRun();
    const vietnamesePrd = `
# Quản lý Thanh toán & Đơn hàng

Hệ thống giúp khách hàng đặt hàng nhanh và admin quản lý đơn hàng an toàn.

## Thanh toán giỏ hàng (/orders/checkout)
Mục tiêu: Khách hàng áp mã giảm giá và hoàn tất thanh toán đơn hàng.
- Hiển thị danh sách sản phẩm và tổng tiền tại \`/orders/checkout\`
- Nhập mã giảm giá và bấm Thanh toán gọi \`POST /api/orders/checkout\`
* Điều hướng sang trang \`/orders/success\` khi tạo đơn thành công
- Giỏ hàng trống phải hiển thị thông báo lỗi rõ ràng và không cho gửi form
- Người dùng chưa có quyền thanh toán bị chặn 403 và chuyển về \`/login\`

### Quản trị danh sách đơn hàng (/admin/orders)
1. Admin xem danh sách đơn hàng qua \`GET /api/admin/orders\`
2. Cập nhật trạng thái đơn hàng qua \`PATCH /api/admin/orders/:id\`
3. Không đủ quyền truy cập (403) phải ẩn nút xóa và hiển thị thông báo lỗi
`;

    const prd = await buildStandardizedPrd(run, { prdMarkdown: vietnamesePrd });

    expect(prd.source).toBe('user-prd');
    expect(prd.providerUsed).toBe('deterministic');
    expect(prd.productSummary).toContain('Quản lý Thanh toán & Đơn hàng');
    expect(prd.rawPrdMarkdown).toContain('Thanh toán giỏ hàng');
    expect(prd.features).toHaveLength(2);

    const checkoutFeat = prd.features[0];
    expect(checkoutFeat.title).toBe('Thanh toán giỏ hàng');
    expect(checkoutFeat.userGoal).toContain('Khách hàng áp mã giảm giá');
    expect(checkoutFeat.priority).toBe('p0');
    expect(checkoutFeat.acceptanceCriteria).toHaveLength(3);
    expect(checkoutFeat.edgeCases).toHaveLength(2);
    expect(checkoutFeat.edgeCases.join(' ')).toContain('trống');
    expect(checkoutFeat.edgeCases.join(' ')).toContain('quyền');
    expect(checkoutFeat.relatedRoutes).toEqual(
      expect.arrayContaining(['/orders/checkout', '/orders/success', '/login']),
    );
    expect(checkoutFeat.relatedRoutes[0]).toBe('/orders/checkout');
    expect(checkoutFeat.relatedEndpoints).toContain('POST /api/orders/checkout');

    const adminFeat = prd.features[1];
    expect(adminFeat.title).toBe('Quản trị danh sách đơn hàng');
    expect(adminFeat.acceptanceCriteria).toHaveLength(2);
    expect(adminFeat.edgeCases).toHaveLength(1);
    expect(adminFeat.relatedRoutes).toContain('/admin/orders');
    expect(adminFeat.relatedEndpoints).toEqual(
      expect.arrayContaining(['GET /api/admin/orders', 'PATCH /api/admin/orders/:id']),
    );
  });

  it('parses English PRD markdown with Acceptance Criteria & Edge Cases subsections cleanly', async () => {
    const run = createReviewRun();
    const englishPrd = `
# Commerce Checkout Specification

Upgrade checkout and invoice management experiences.

## Cart Checkout Flow
Goal: Shoppers complete checkout on /orders/checkout with coupon validation.
### Acceptance Criteria
- Display cart summary and grand total on /orders/checkout
* Enter coupon code and submit via POST /api/orders/checkout
1. Redirect shopper to /orders/success upon 201 Created
### Edge Cases
- Empty cart disables submit button and displays inline warning
- Invalid coupon returns 422 error toast without clearing fields
- Unauthorized user receives 403 and redirects to /login

## Invoice History [P2]
- Browse invoices at /billing/invoices loaded from GET /api/billing/invoices
- Boundary check when invoice table exceeds 100 items or returns empty array
`;

    const prd = await buildStandardizedPrd(run, { prdMarkdown: englishPrd });

    expect(prd.features).toHaveLength(2);
    expect(prd.features.map((f) => f.title)).toEqual([
      'Cart Checkout Flow',
      'Invoice History',
    ]);

    const checkout = prd.features[0];
    expect(checkout.priority).toBe('p0');
    expect(checkout.acceptanceCriteria).toHaveLength(3);
    expect(checkout.edgeCases).toHaveLength(3);
    expect(checkout.relatedRoutes[0]).toBe('/orders/checkout');
    expect(checkout.relatedRoutes).toContain('/orders/success');
    expect(checkout.relatedEndpoints).toContain('POST /api/orders/checkout');

    const invoices = prd.features[1];
    expect(invoices.priority).toBe('p2');
    expect(invoices.acceptanceCriteria).toHaveLength(1);
    expect(invoices.edgeCases).toHaveLength(1);
    expect(invoices.edgeCases[0]).toContain('Boundary');
    expect(invoices.relatedRoutes).toContain('/billing/invoices');
    expect(invoices.relatedEndpoints).toContain('GET /api/billing/invoices');
  });

  it('synthesizes inferred features from run.units and run.findings when no PRD markdown is provided', async () => {
    const run = createReviewRun();
    const prd = await buildStandardizedPrd(run);

    expect(prd.source).toBe('inferred-code');
    expect(prd.providerUsed).toBe('deterministic');
    expect(prd.features.length).toBeGreaterThanOrEqual(1);
    expect(prd.features[0].relatedRoutes).toContain('/orders/checkout');
    expect(prd.features[0].relatedEndpoints).toContain('POST /api/orders/checkout');
    expect(prd.features[0].edgeCases.some((e) => e.includes('ng-rxjs-subscribe-leak'))).toBe(true);
  });

  it('parses run.pr.description when present even without explicit prdMarkdown', async () => {
    const baseRun = createReviewRun();
    const runWithDescription: ReviewRun = {
      ...baseRun,
      pr: {
        ...baseRun.pr,
        description: `
## Promo Code Checkout (/orders/checkout)
- Apply promo code and call POST /api/orders/checkout
- Invalid promo code displays error toast
`,
      } as ReviewRun['pr'] & { description: string },
    };

    const prd = await buildStandardizedPrd(runWithDescription);
    expect(prd.source).toBe('user-prd');
    expect(prd.features).toHaveLength(1);
    expect(prd.features[0].title).toBe('Promo Code Checkout');
    expect(prd.features[0].relatedEndpoints).toContain('POST /api/orders/checkout');
    expect(prd.features[0].edgeCases).toHaveLength(1);
  });

  it('produces hybrid source when user PRD leaves an uncovered high-risk code cluster in run.units', async () => {
    const billingUnit = createUnit({
      id: 'unit-billing-guard',
      name: 'BillingAdminGuard',
      basePath: 'src/app/features/billing/billing-admin',
      featureCluster: 'billing',
      kind: 'routing-auth',
      riskTier: 'critical',
      riskScore: 94,
      files: [
        {
          path: 'src/app/features/billing/billing.routes.ts',
          status: 'modified',
          role: 'route',
          additions: 10,
          deletions: 1,
          isBinary: false,
          isNoise: false,
          hunks: [],
          newContent: `export const BILLING_ROUTES = [{ path: 'billing/admin', component: BillingAdminComponent }];`,
        },
      ],
    });
    const run = createReviewRun({ units: [createUnit(), billingUnit] });

    const prd = await buildStandardizedPrd(run, {
      prdMarkdown: `
## Order Checkout (/orders/checkout)
- Verify order summary and submit POST /api/orders/checkout
`,
    });

    expect(prd.source).toBe('hybrid');
    expect(prd.features.length).toBeGreaterThanOrEqual(2);
    expect(prd.features.some((f) => f.relatedRoutes.includes('/billing/admin'))).toBe(true);
  });

  it('falls back gracefully to deterministic PRD when useAi=true and CLI fails or times out (never throws)', async () => {
    vi.mocked(runClaudeStructured).mockRejectedValueOnce(new Error('spawn claude ENOENT'));
    const run = createReviewRun();

    const prd = await buildStandardizedPrd(run, {
      prdMarkdown: `
## Checkout (/orders/checkout)
- Submit checkout via POST /api/orders/checkout
- Empty cart shows error banner
`,
      useAi: true,
      provider: 'claude-cli',
    });

    expect(runClaudeStructured).toHaveBeenCalledTimes(1);
    expect(prd.providerUsed).toBe('deterministic');
    expect(prd.features).toHaveLength(1);
    expect(prd.features[0].relatedRoutes).toContain('/orders/checkout');
  });

  it('enriches PRD via codex-cli when useAi=true and structured JSON succeeds', async () => {
    vi.mocked(runCodexStructured).mockResolvedValueOnce({
      data: {
        productSummary: 'AI-refined checkout flow specification',
        features: [
          {
            id: 'prd-ai-checkout',
            title: 'Checkout With Coupon Validation',
            userGoal: 'Shoppers validate coupon and pay securely.',
            acceptanceCriteria: [
              'Apply valid coupon code SAVE20 on /orders/checkout',
              'Submit order via POST /api/orders/checkout and navigate to /orders/success',
            ],
            edgeCases: ['Reject unauthorized 403 checkout attempts cleanly'],
            relatedRoutes: ['/orders/checkout', '/orders/success'],
            relatedEndpoints: ['POST /api/orders/checkout'],
            priority: 'p0',
          },
        ],
      },
      rawText: '{}',
      durationMs: 120,
      provider: 'codex-cli',
      usage: { inputTokens: 100, outputTokens: 80, cacheReadTokens: 0 },
    });

    const run = createReviewRun();
    const prd = await buildStandardizedPrd(run, {
      prdMarkdown: '## Checkout (/orders/checkout)\n- Submit order',
      useAi: true,
      provider: 'codex-cli',
    });

    expect(runCodexStructured).toHaveBeenCalledTimes(1);
    expect(prd.providerUsed).toBe('codex-cli');
    expect(prd.productSummary).toBe('AI-refined checkout flow specification');
    expect(prd.features[0].title).toBe('Checkout With Coupon Validation');
  });
});

// ============================================================================
// 2. Intent-Driven Test Plan Generation
// ============================================================================

describe('generateIntentDrivenTestPlan', () => {
  it('produces multi-step business-flow & auth-guard test cases, attaches standardizedPrd, and regenerates fullPlaywrightSpec', async () => {
    const memoryPath = createTempMemoryPath();
    const run = createReviewRun();
    const prdMarkdown = `
# Checkout PRD

## Thanh toán đơn hàng (/orders/checkout)
Mục tiêu: Khách hàng nhập mã giảm giá và bấm Thanh toán thành công.
- Nhập mã giảm giá hợp lệ trên \`/orders/checkout\`
- Bấm nút Thanh toán gọi \`POST /api/orders/checkout\` và chuyển sang \`/orders/success\`
- Giỏ hàng trống báo lỗi hợp lệ và không crash trang
- Chưa đăng nhập (unauthorized 403) bị chuyển về \`/login\`
`;

    const plan = await generateIntentDrivenTestPlan(run, {
      baseUrl: 'http://localhost:4300',
      prdMarkdown,
      memoryPath,
    });

    expect(plan.baseUrl).toBe('http://localhost:4300');
    expect(plan.standardizedPrd).toBeDefined();
    expect(plan.standardizedPrd?.features[0].title).toBe('Thanh toán đơn hàng');
    expect(plan.regressionCaseCount).toBe(0);

    const flowCase = plan.testCases.find((tc) => tc.id.startsWith('tc-prd-flow-'));
    expect(flowCase).toBeDefined();
    expect(flowCase?.priority).toBe('critical');
    expect(flowCase?.routePath).toBe('/orders/checkout');
    expect(flowCase?.steps.map((s) => s.action)).toEqual(
      expect.arrayContaining(['goto', 'wait', 'fill', 'click', 'assert']),
    );
    expect(flowCase?.assertions.map((a) => a.kind)).toEqual(
      expect.arrayContaining(['visible', 'no-console-error', 'no-page-error', 'no-5xx']),
    );

    const guardCase = plan.testCases.find((tc) => tc.id.startsWith('tc-prd-auth-guard-'));
    expect(guardCase).toBeDefined();
    expect(guardCase?.priority).toBe('critical');
    expect(guardCase?.assertions.some((a) => a.kind === 'no-5xx')).toBe(true);

    // fullPlaywrightSpec cleanly includes generated PRD intent tests and custom baseUrl
    expect(plan.fullPlaywrightSpec).toContain('http://localhost:4300');
    expect(plan.fullPlaywrightSpec).toContain(flowCase!.title);
    expect(plan.fullPlaywrightSpec).toContain(guardCase!.title);
    expect(plan.fullPlaywrightSpec).toContain('PRD: source=user-prd');
  });
});

// ============================================================================
// 3. Regression Memory Lifecycle & Auto-Promotion
// ============================================================================

describe('regression memory lifecycle & auto-promotion', () => {
  it('records failed and healed-with-diagnostics cases, deduplicates & increments timesCaught, matches overlapping runs, and auto-promotes into subsequent plans', async () => {
    const memoryPath = createTempMemoryPath();

    // Step 1: Build initial plan for Run 1 (orders checkout)
    const run1 = createReviewRun({ id: 'run-orders-1', repoPath: '/repos/prism-shop' });
    const plan1 = await generateIntentDrivenTestPlan(run1, {
      baseUrl: 'http://localhost:4200',
      prdMarkdown: `
## Order Checkout (/orders/checkout)
- Enter coupon code and click submit calling POST /api/orders/checkout
- Empty cart displays inline validation error
`,
      memoryPath,
    });

    const targetFlowCase = plan1.testCases.find((tc) => tc.id.startsWith('tc-prd-flow-'))!;
    const targetSmokeCase = plan1.testCases.find((tc) => tc.category === 'route-smoke')!;
    const passedCase = plan1.testCases.find((tc) => tc.category === 'console-health') ?? plan1.testCases[plan1.testCases.length - 1];

    // Step 2: Simulate Verification Run 1 with 1 failed, 1 healed-with-diagnostics, 1 passed
    const verification1 = createVerificationRun(run1.id, plan1.id, [
      {
        testCaseId: targetFlowCase.id,
        title: targetFlowCase.title,
        routePath: targetFlowCase.routePath,
        status: 'failed',
        durationMs: 420,
        steps: [
          { stepIndex: 0, label: 'goto', status: 'passed', durationMs: 120 },
          {
            stepIndex: 3,
            label: 'Submit checkout',
            status: 'failed',
            durationMs: 300,
            error: 'HTTP 500 Internal Server Error on POST /api/orders/checkout',
          },
        ],
        diagnostics: [
          {
            kind: 'network-error',
            message: 'HTTP 500 Internal Server Error on POST /api/orders/checkout',
            url: 'http://localhost:4200/api/orders/checkout',
            statusCode: 500,
          },
        ],
        rootCause: {
          layer: 'api-network',
          summary: 'Checkout POST /api/orders/checkout crashed with HTTP 500 when coupon is applied',
          suggestedFix: 'Validate coupon payload before invoking discount calculator.',
          probableFilePath: 'src/app/features/orders/services/orders-api.service.ts',
        },
        healedSelectors: [],
      },
      {
        testCaseId: targetSmokeCase.id,
        title: targetSmokeCase.title,
        routePath: targetSmokeCase.routePath,
        status: 'healed',
        durationMs: 250,
        steps: [
          {
            stepIndex: 0,
            label: 'Assert control',
            status: 'healed',
            durationMs: 80,
            healedSelector: '[data-testid="checkout-submit-v2"]',
          },
        ],
        diagnostics: [
          {
            kind: 'console-error',
            message: 'NG0100: ExpressionChangedAfterItHasBeenCheckedError',
          },
        ],
        healedSelectors: [],
      },
      {
        testCaseId: passedCase.id,
        title: passedCase.title,
        routePath: passedCase.routePath,
        status: 'passed',
        durationMs: 100,
        steps: [],
        diagnostics: [],
        healedSelectors: [],
      },
    ]);

    const recorded1 = recordVerificationRegressions(run1, plan1, verification1, { memoryPath });
    expect(recorded1).toHaveLength(2);
    expect(recorded1[0].timesCaught).toBe(1);
    expect(recorded1[0].moduleKey).toBe('orders');
    expect(recorded1[0].steps.length).toBeGreaterThan(0);
    expect(recorded1[0].assertions.length).toBeGreaterThan(0);

    // Step 3: Record the exact same failure a second time -> deduplicates & increments timesCaught to 2
    const recorded2 = recordVerificationRegressions(
      createReviewRun({ id: 'run-orders-1b', repoPath: '/repos/prism-shop' }),
      plan1,
      createVerificationRun('run-orders-1b', plan1.id, [verification1.results[0]]),
      { memoryPath },
    );
    expect(recorded2).toHaveLength(1);
    expect(recorded2[0].timesCaught).toBe(2);
    expect(recorded2[0].sourceRunId).toBe('run-orders-1b');

    const stored = listRegressionMemory('/repos/prism-shop', { memoryPath });
    expect(stored).toHaveLength(2);
    expect(stored[0].timesCaught).toBe(2); // sorted by timesCaught desc
    expect(stored[1].timesCaught).toBe(1);

    // Step 4: Unrelated module in same repo should NOT match
    const unrelatedRun = createReviewRun({
      id: 'run-settings-2',
      repoPath: '/repos/prism-shop',
      units: [
        createUnit({
          id: 'unit-settings',
          name: 'ProfileSettingsComponent',
          basePath: 'src/app/features/settings/profile-settings',
          featureCluster: 'settings',
          files: [
            {
              path: 'src/app/features/settings/profile-settings.component.ts',
              status: 'modified',
              role: 'component-ts',
              additions: 5,
              deletions: 1,
              isBinary: false,
              isNoise: false,
              hunks: [],
              newContent: 'export class ProfileSettingsComponent {}',
            },
          ],
        }),
      ],
      findings: [],
    });
    expect(matchRegressionCasesForRun(unrelatedRun, { memoryPath })).toEqual([]);

    // Different repo touching orders should NOT match
    const otherRepoRun = createReviewRun({ id: 'run-other', repoPath: '/repos/different-app' });
    expect(matchRegressionCasesForRun(otherRepoRun, { memoryPath })).toEqual([]);

    // Step 5: Subsequent PR touching a different file in the `orders` module auto-promotes regressions!
    const run2 = createReviewRun({
      id: 'run-orders-2',
      repoPath: '/repos/prism-shop',
      units: [
        createUnit({
          id: 'unit-orders-summary',
          name: 'OrderSummaryCardComponent',
          basePath: 'src/app/features/orders/components/order-summary/order-summary',
          featureCluster: 'orders',
          files: [
            {
              path: 'src/app/features/orders/components/order-summary/order-summary.component.ts',
              status: 'modified',
              role: 'component-ts',
              additions: 14,
              deletions: 3,
              isBinary: false,
              isNoise: false,
              hunks: [],
              newContent: 'export class OrderSummaryCardComponent {}',
            },
          ],
        }),
      ],
      findings: [],
    });

    const matchedCases = matchRegressionCasesForRun(run2, { memoryPath });
    expect(matchedCases).toHaveLength(2);
    expect(matchedCases[0].id).toMatch(/^tc-regression-/);
    expect(matchedCases[0].priority).toBe('critical');
    expect(matchedCases[0].description).toContain('caught 2x');

    // Auto-promotion into generateIntentDrivenTestPlan puts regression guards AT THE FRONT
    const plan2 = await generateIntentDrivenTestPlan(run2, {
      baseUrl: 'http://localhost:4200',
      memoryPath,
    });
    expect(plan2.regressionCaseCount).toBe(2);
    expect(plan2.testCases[0].id).toMatch(/^tc-regression-/);
    expect(plan2.testCases[1].id).toMatch(/^tc-regression-/);
    expect(plan2.testCases[0].priority).toBe('critical');
    expect(plan2.fullPlaywrightSpec).toContain('Regression Guards Promoted: 2');
    expect(plan2.fullPlaywrightSpec).toContain('REGRESSION-GUARD');

    // Disabling includeRegressionMemory skips regression promotion cleanly
    const planWithoutReg = await generateIntentDrivenTestPlan(run2, {
      includeRegressionMemory: false,
      memoryPath,
    });
    expect(planWithoutReg.regressionCaseCount).toBe(0);
    expect(planWithoutReg.testCases.some((tc) => tc.id.startsWith('tc-regression-'))).toBe(false);

    // Deleting an entry removes it from store
    const deleted = deleteRegressionMemoryEntry(stored[0].id, { memoryPath });
    expect(deleted).toBe(true);
    expect(deleteRegressionMemoryEntry('non-existent-id', { memoryPath })).toBe(false);
    expect(listRegressionMemory('/repos/prism-shop', { memoryPath })).toHaveLength(1);
  });

  it('caps regression memory store at 150 entries and returns at most 4 highest-timesCaught matches per run', () => {
    const memoryPath = createTempMemoryPath();
    const run = createReviewRun({ id: 'run-bulk', repoPath: '/repos/bulk-app' });

    const fakeCases: PrTestCase[] = [];
    const fakeResults: PrTestCaseResult[] = [];

    for (let i = 1; i <= 160; i++) {
      const id = `tc-bulk-${i}`;
      const title = `Orders regression case #${i}`;
      const routePath = `/orders/step-${i}`;
      fakeCases.push({
        id,
        title,
        description: `Case ${i}`,
        category: 'route-smoke',
        priority: 'high',
        routePath,
        sourceUnitId: run.units[0].id,
        sourceFilePath: 'src/app/features/orders/orders.routes.ts',
        relatedFindingIds: [],
        steps: [{ action: 'goto', value: routePath, label: `Open ${routePath}` }],
        assertions: [{ kind: 'no-page-error', description: 'No page error' }],
        playwrightCode: `test('${title}', async ({ page }) => {});`,
      });
      fakeResults.push({
        testCaseId: id,
        title,
        routePath,
        status: 'failed',
        durationMs: 10,
        steps: [],
        diagnostics: [{ kind: 'page-error', message: `Crash #${i}` }],
        healedSelectors: [],
      });
    }

    const bulkPlan: PrTestPlan = {
      id: 'plan-bulk',
      runId: run.id,
      repoPath: run.repoPath,
      generatedAt: new Date().toISOString(),
      baseUrl: 'http://localhost:4200',
      detectedFramework: 'angular',
      detectedRoutes: [],
      testCases: fakeCases,
      fullPlaywrightSpec: '',
    };

    recordVerificationRegressions(
      run,
      bulkPlan,
      createVerificationRun(run.id, bulkPlan.id, fakeResults),
      { memoryPath },
    );

    const allStored = listRegressionMemory(undefined, { memoryPath });
    expect(allStored).toHaveLength(150);

    // Pick 2 entries that survived the 160 -> 150 hash-ordered cap (avoid hardcoded indices whose SHA-256 hash order varies with OS path canonicalization)
    const retainedRoutes = new Set(allStored.map((e) => e.routePath));
    const retainedResults = fakeResults.filter(
      (r) => typeof r.routePath === 'string' && retainedRoutes.has(r.routePath),
    );
    expect(retainedResults.length).toBeGreaterThanOrEqual(2);
    const [boostTop, boostSecond] = retainedResults;

    // Boost 2 retained cases so they have higher timesCaught (3x and 2x)
    const repeatResults = [boostTop, boostSecond];
    recordVerificationRegressions(
      run,
      bulkPlan,
      createVerificationRun('run-bulk-2', bulkPlan.id, repeatResults),
      { memoryPath },
    );
    recordVerificationRegressions(
      run,
      bulkPlan,
      createVerificationRun('run-bulk-3', bulkPlan.id, [boostTop]),
      { memoryPath },
    );

    const matched = matchRegressionCasesForRun(run, { memoryPath });
    expect(matched).toHaveLength(4);
    expect(matched[0].description).toContain('caught 3x');
    expect(matched[1].description).toContain('caught 2x');
  });

  it('aligns trailing url-matches assertion to the final follow-up route in multi-route PRD business flows', async () => {
    const run = createReviewRun();
    const multiRoutePrd = `
# Checkout Journey PRD
## Features
- Checkout on /orders/checkout and land on /orders/success
  - Route: /orders/checkout
  - Follow-up: /orders/success
  - Acceptance:
    - User submits order on /orders/checkout and transitions to /orders/success
`;
    const plan = await generateIntentDrivenTestPlan(run, {
      prdMarkdown: multiRoutePrd,
      includeRegressionMemory: false,
    });
    const flowCase = plan.testCases.find((tc) => tc.title.startsWith('PRD business flow:'));
    expect(flowCase).toBeDefined();
    const gotoSteps = flowCase!.steps.filter((s) => s.action === 'goto');
    expect(gotoSteps.length).toBeGreaterThanOrEqual(2);
    const lastGotoRoute = gotoSteps[gotoSteps.length - 1].value;
    const urlAssertion = flowCase!.assertions.find((a) => a.kind === 'url-matches');
    expect(urlAssertion?.expected).toBe(lastGotoRoute);
  });
});
