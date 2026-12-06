import { execFile as execFileCb } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  BackendApiVerificationReport,
  PrRuntimeVerificationRun,
  PrTestPlan,
  ReviewRun,
} from '@prism/shared';
import { exportPlaywrightSpecToRepo } from '../testing/spec-exporter.js';
import {
  applyVerificationHealLoopPatches,
  runVerificationHealLoop,
} from '../testing/verify-heal-loop.js';

const execFile = promisify(execFileCb);

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFile('git', args, { cwd });
  return stdout;
}

const createdTempDirs: string[] = [];
const createdBackupIds: string[] = [];

async function createTempDir(prefix: string, files: Record<string, string>): Promise<string> {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  createdTempDirs.push(tmpDir);
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = path.join(tmpDir, relPath);
    await fs.mkdir(path.dirname(absPath), { recursive: true });
    await fs.writeFile(absPath, content, 'utf8');
  }
  return tmpDir;
}

async function createTempGitRepo(files: Record<string, string>): Promise<string> {
  const tmpDir = await createTempDir('prism-vheal-repo-', files);
  await git(tmpDir, ['init', '-b', 'main']);
  await git(tmpDir, ['config', 'user.name', 'Prism Test']);
  await git(tmpDir, ['config', 'user.email', 'test@prism.local']);
  await git(tmpDir, ['add', '-A']);
  await git(tmpDir, ['commit', '--no-verify', '-m', 'Initial commit']);
  return tmpDir;
}

function buildMockRun(
  repoPath: string,
  opts?: { prNumber?: number; filePath?: string; fileContent?: string },
): ReviewRun {
  const now = new Date().toISOString();
  const filePath = opts?.filePath ?? 'src/app/checkout/checkout.component.ts';
  const fileContent = opts?.fileContent ?? 'export const checkoutReady = true;\n';

  return {
    id: `run-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`,
    repoPath,
    repoName: path.basename(repoPath),
    pr: {
      id: opts?.prNumber ? `pr-${opts.prNumber}` : 'working-tree-all',
      source: opts?.prNumber ? 'github-pr' : 'working-tree',
      ...(opts?.prNumber !== undefined ? { number: opts.prNumber } : {}),
      title: 'Checkout Flow Improvements',
      author: 'tester',
      baseRef: 'main',
      headRef: 'feat/checkout',
      state: 'OPEN',
      additions: fileContent.split('\n').length,
      deletions: 0,
      changedFiles: 1,
      updatedAt: now,
    },
    provider: 'ast-only',
    status: 'completed',
    startedAt: now,
    completedAt: now,
    summary: {
      totalFiles: 1,
      noiseFilesCollapsed: 0,
      logicalUnits: 1,
      highRiskUnits: 1,
      totalAdditions: fileContent.split('\n').length,
      totalDeletions: 0,
      healthScore: 80,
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
    units: [
      {
        id: 'unit-checkout',
        name: 'CheckoutComponent',
        basePath: filePath.replace(/\.ts$/, ''),
        featureCluster: 'checkout',
        kind: 'component-triplet',
        riskTier: 'high',
        riskScore: 70,
        riskReasons: ['Checkout payment logic modified'],
        files: [
          {
            path: filePath,
            status: 'modified',
            role: 'component-ts',
            additions: fileContent.split('\n').length,
            deletions: 0,
            isBinary: false,
            isNoise: false,
            hunks: [],
            newContent: fileContent,
          },
        ],
        totalAdditions: fileContent.split('\n').length,
        totalDeletions: 0,
        blastRadius: [],
        findingCounts: {
          duplicate: 0,
          structure: 0,
          consistency: 0,
          ast: 0,
          ai: 0,
          total: 0,
        },
      },
    ],
    clusters: [],
    findings: [],
    consistencyMetrics: [],
    duplicates: [],
    checkpoints: [],
  };
}

function buildMockPlan(run: ReviewRun): PrTestPlan {
  const baseUrl = 'http://localhost:4200';
  return {
    id: `plan-${run.id}`,
    runId: run.id,
    repoPath: run.repoPath,
    generatedAt: new Date().toISOString(),
    baseUrl,
    detectedFramework: 'angular',
    detectedRoutes: [
      {
        path: '/checkout',
        componentName: 'CheckoutComponent',
        filePath: 'src/app/checkout/checkout.component.ts',
        changedInPr: true,
      },
    ],
    testCases: [
      {
        id: 'tc-route-smoke',
        title: 'Route smoke: /checkout mounts cleanly',
        description: 'Verify /checkout mounts cleanly.',
        category: 'route-smoke',
        priority: 'critical',
        routePath: '/checkout',
        sourceUnitId: 'unit-checkout',
        sourceFilePath: 'src/app/checkout/checkout.component.ts',
        relatedFindingIds: [],
        steps: [
          { action: 'goto', value: '/checkout', label: 'Navigate to /checkout' },
          { action: 'assert', selector: 'app-root', label: 'Assert root container visible' },
        ],
        assertions: [
          { kind: 'visible', target: 'app-root', description: 'Root is visible' },
        ],
        playwrightCode: [
          `test('Route smoke: /checkout mounts cleanly', async ({ page }) => {`,
          `  const baseUrl = process.env.PRISM_BASE_URL ?? 'http://localhost:4200';`,
          `  await page.goto(\`\${baseUrl}/checkout\`, { waitUntil: 'domcontentloaded' });`,
          `  await expect(page.locator('app-root').first()).toBeVisible();`,
          `});`,
        ].join('\n'),
      },
      {
        id: 'tc-checkout-submit',
        title: 'Component interaction: CheckoutComponent submit button works',
        description: 'Click checkout button and assert confirmation.',
        category: 'component-interaction',
        priority: 'high',
        routePath: '/checkout',
        sourceUnitId: 'unit-checkout',
        sourceFilePath: 'src/app/checkout/checkout.component.ts',
        relatedFindingIds: [],
        steps: [
          { action: 'goto', value: '/checkout', label: 'Open /checkout' },
          {
            action: 'click',
            selector: '[data-testid="old-checkout-btn"]',
            label: 'Click Checkout button',
          },
        ],
        assertions: [
          {
            kind: 'visible',
            target: '[data-testid="old-checkout-btn"]',
            description: 'Checkout button visible',
          },
        ],
        playwrightCode: [
          `test('Component interaction: CheckoutComponent submit button works', async ({ page }) => {`,
          `  const baseUrl = process.env.PRISM_BASE_URL ?? 'http://localhost:4200';`,
          `  await page.goto(\`\${baseUrl}/checkout\`, { waitUntil: 'domcontentloaded' });`,
          `  const el_1 = page.getByTestId('old-checkout-btn').first();`,
          `  await expect(el_1).toBeVisible();`,
          `  await page.locator('[data-testid="old-checkout-btn"]').first().click();`,
          `});`,
        ].join('\n'),
      },
      {
        id: 'tc-broken-promo',
        title: 'Component interaction: broken promo widget',
        description: 'Intentionally failing test to test onlyPassedOrHealed filter.',
        category: 'component-interaction',
        priority: 'medium',
        routePath: '/checkout',
        sourceUnitId: 'unit-checkout',
        sourceFilePath: 'src/app/checkout/checkout.component.ts',
        relatedFindingIds: [],
        steps: [{ action: 'goto', value: '/checkout', label: 'Open /checkout' }],
        assertions: [],
        playwrightCode: [
          `test('Component interaction: broken promo widget', async ({ page }) => {`,
          `  await page.goto('http://localhost:4200/checkout');`,
          `  await expect(page.getByTestId('missing-promo')).toBeVisible();`,
          `});`,
        ].join('\n'),
      },
    ],
    fullPlaywrightSpec: '',
  };
}

afterEach(async () => {
  while (createdTempDirs.length > 0) {
    const dir = createdTempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }
  while (createdBackupIds.length > 0) {
    const backupId = createdBackupIds.pop();
    if (backupId) {
      await fs
        .rm(path.join(os.homedir(), '.prism-review', 'heal-backups', backupId), {
          recursive: true,
          force: true,
        })
        .catch(() => {});
    }
  }
});

// ============================================================================
// 1. Standalone Playwright Spec Exporter Tests
// ============================================================================

describe('exportPlaywrightSpecToRepo', () => {
  it('exports standalone vendor-free .spec.ts with healed selector substitution, onlyPassedOrHealed filter, and Backend API block', async () => {
    const repoDir = await createTempDir('prism-spec-export-', {
      'src/app/checkout/checkout.component.ts': 'export class CheckoutComponent {}\n',
    });
    const run = buildMockRun(repoDir, { prNumber: 42 });
    const plan = buildMockPlan(run);

    const verification: PrRuntimeVerificationRun = {
      id: 'ver-1',
      runId: run.id,
      planId: plan.id,
      baseUrl: 'http://localhost:4200',
      startedAt: new Date().toISOString(),
      completedAt: new Date().toISOString(),
      durationMs: 120,
      browserInfo: { name: 'Chromium', mode: 'chromium-sandbox' },
      status: 'failed',
      totals: {
        total: 3,
        passed: 1,
        healed: 1,
        failed: 1,
        consoleErrors: 0,
        networkErrors: 0,
      },
      results: [
        {
          testCaseId: 'tc-route-smoke',
          title: 'Route smoke: /checkout mounts cleanly',
          routePath: '/checkout',
          status: 'passed',
          durationMs: 40,
          steps: [],
          diagnostics: [],
          healedSelectors: [],
        },
        {
          testCaseId: 'tc-checkout-submit',
          title: 'Component interaction: CheckoutComponent submit button works',
          routePath: '/checkout',
          status: 'healed',
          durationMs: 50,
          steps: [
            { stepIndex: 0, label: 'Open /checkout', status: 'passed', durationMs: 20 },
            {
              stepIndex: 1,
              label: 'Click Checkout button',
              status: 'healed',
              durationMs: 30,
              healedSelector: '[data-testid="submit-order-btn"]',
            },
          ],
          diagnostics: [],
          healedSelectors: [
            {
              id: 'heal-sel-1',
              specFilePath: 'tests/checkout.spec.ts',
              specLine: 10,
              originalSelector: '[data-testid="old-checkout-btn"]',
              healedSelector: '[data-testid="submit-order-btn"]',
              strategy: 'data-testid',
              confidence: 0.96,
              reason: 'Button testid renamed in checkout template',
              beforeSpecLine: `await page.getByTestId('old-checkout-btn').click();`,
              afterSpecLine: `await page.getByTestId('submit-order-btn').click();`,
              canAutoPatch: true,
            },
          ],
        },
        {
          testCaseId: 'tc-broken-promo',
          title: 'Component interaction: broken promo widget',
          routePath: '/checkout',
          status: 'failed',
          durationMs: 30,
          steps: [],
          diagnostics: [{ kind: 'selector-broken', message: 'missing-promo not found' }],
          healedSelectors: [],
        },
      ],
      agentFeedbackPrompt: '',
    };

    const apiReport: BackendApiVerificationReport = {
      id: 'api-rep-1',
      runId: run.id,
      apiBaseUrl: 'http://localhost:3000',
      startedAt: new Date().toISOString(),
      completedAt: new Date().toISOString(),
      durationMs: 60,
      status: 'passed',
      totals: { total: 2, passed: 2, failed: 0, skipped: 0 },
      results: [
        {
          id: 'api-1',
          method: 'GET',
          endpoint: '/api/orders',
          url: 'http://localhost:3000/api/orders',
          kind: 'happy-path',
          title: 'List orders returns 200',
          expectedStatus: [200],
          actualStatus: 200,
          status: 'passed',
          durationMs: 25,
          schemaViolations: [],
          probableFilePath: 'apps/api/src/orders.controller.ts',
        },
        {
          id: 'api-2',
          method: 'POST',
          endpoint: '/api/orders',
          url: 'http://localhost:3000/api/orders',
          kind: 'missing-auth',
          title: 'Reject unauthenticated order creation',
          expectedStatus: [401, 403],
          actualStatus: 401,
          status: 'passed',
          durationMs: 20,
          schemaViolations: [],
          probableFilePath: 'apps/api/src/orders.controller.ts',
        },
      ],
      agentFeedbackPrompt: '',
    };

    const res = await exportPlaywrightSpecToRepo(run, plan, {
      onlyPassedOrHealed: true,
      includeApiTests: true,
      verification,
      apiReport,
    });

    expect(res.ok).toBe(true);
    expect(res.relativePath).toBe('tests/prism-review/pr-42.spec.ts');
    expect(res.testCount).toBe(4); // 2 passed/healed UI tests + 2 API tests
    expect(res.bytesWritten).toBeGreaterThan(0);

    const written = await fs.readFile(res.absolutePath, 'utf8');

    // Vendor-free @playwright/test standalone check
    expect(written).toContain(`import { test, expect } from '@playwright/test';`);
    expect(written).not.toContain('@prism/');

    // Healed selector applied to BOTH getByTestId and locator forms
    expect(written).not.toContain('old-checkout-btn');
    expect(written).toContain(`page.getByTestId('submit-order-btn')`);
    expect(written).toContain(`[data-testid="submit-order-btn"]`);

    // Failed test case excluded when onlyPassedOrHealed: true
    expect(written).not.toContain('broken promo widget');

    // Backend API Contract & Security block appended using Playwright { request } fixture
    expect(written).toContain(`test.describe('Backend API Contract & Security', () => {`);
    expect(written).toContain(`async ({ request }) =>`);
    expect(written).toContain(`'/api/orders'`.slice(1, -1));
    expect(written).toContain(`expect([401, 403]).toContain(response.status());`);
    expect(written).toContain(`expect(response.status()).toBe(200);`);
  });

  it('refuses path traversal escapes, .git writes, and overwrites when overwrite is false', async () => {
    const repoDir = await createTempDir('prism-spec-sec-', {
      'tests/existing.spec.ts': '// original\n',
    });
    const outsideDir = await createTempDir('prism-spec-outside-', {});
    await fs.symlink(outsideDir, path.join(repoDir, 'linked-outside'));

    const run = buildMockRun(repoDir); // working-tree (no pr.number)
    const plan = buildMockPlan(run);

    await expect(
      exportPlaywrightSpecToRepo(run, plan, { outputPath: '../../etc/passwd' }),
    ).rejects.toThrow(/traversal|outside|repository/i);

    await expect(
      exportPlaywrightSpecToRepo(run, plan, { outputPath: '/etc/passwd' }),
    ).rejects.toThrow(/outside|repository/i);

    await expect(
      exportPlaywrightSpecToRepo(run, plan, { outputPath: '.git/hooks/pre-commit' }),
    ).rejects.toThrow(/\.git/i);

    await expect(
      exportPlaywrightSpecToRepo(run, plan, { outputPath: 'linked-outside/evil.spec.ts' }),
    ).rejects.toThrow(/outside|repository/i);

    // Refuse overwriting existing file when overwrite: false
    await expect(
      exportPlaywrightSpecToRepo(run, plan, {
        outputPath: 'tests/existing.spec.ts',
        overwrite: false,
      }),
    ).rejects.toThrow(/already exists|overwrite/i);

    expect(await fs.readFile(path.join(repoDir, 'tests/existing.spec.ts'), 'utf8')).toBe(
      '// original\n',
    );

    // Default working-tree output path when pr.number is omitted
    const wtRes = await exportPlaywrightSpecToRepo(run, plan, { includeApiTests: false });
    expect(wtRes.relativePath).toBe('tests/prism-review/pr-working-tree.spec.ts');
    expect(wtRes.testCount).toBe(3);
  });
});

// ============================================================================
// 2. Closed-Loop Verification Auto-Heal Engine Tests
// ============================================================================

describe('runVerificationHealLoop & applyVerificationHealLoopPatches', () => {
  it('converges 50% -> 100% inside isolated git worktree, leaves main repo untouched until apply, cleans up worktree, and writes backups on apply', async () => {
    const targetRelPath = 'src/app/checkout/checkout.component.ts';
    const buggySource = [
      `export function computeCheckoutTotal(subtotal: number, discount: number): number {`,
      `  // BUG: adds discount instead of subtracting`,
      `  return subtotal + discount;`,
      `}`,
      ``,
    ].join('\n');

    const fixedSource = [
      `export function computeCheckoutTotal(subtotal: number, discount: number): number {`,
      `  return Math.max(0, subtotal - discount);`,
      `}`,
      ``,
    ].join('\n');

    const tsconfigJson = JSON.stringify(
      {
        compilerOptions: {
          target: 'ES2022',
          module: 'ESNext',
          strict: true,
          noEmit: true,
        },
        include: ['src/**/*.ts'],
      },
      null,
      2,
    );

    const repoDir = await createTempGitRepo({
      'tsconfig.json': tsconfigJson,
      [targetRelPath]: buggySource,
    });
    const repoReal = await fs.realpath(repoDir);
    const run = buildMockRun(repoDir, {
      prNumber: 77,
      filePath: targetRelPath,
      fileContent: buggySource,
    });

    const plan = buildMockPlan(run);
    // Keep exactly 2 test cases so baseline is cleanly 1/2 = 50%
    plan.testCases = plan.testCases.slice(0, 2);

    const observedWorktreePaths: string[] = [];
    let observedPrompt = '';

    const runVerify = vi.fn(
      async (activeRun: ReviewRun, activePlan: PrTestPlan): Promise<PrRuntimeVerificationRun> => {
        const diskContent = await fs.readFile(path.join(activeRun.repoPath, targetRelPath), 'utf8');
        const isFixed = diskContent.includes('Math.max(0, subtotal - discount)');

        if (isFixed) {
          return {
            id: 'ver-pass',
            runId: activeRun.id,
            planId: activePlan.id,
            baseUrl: activePlan.baseUrl,
            startedAt: new Date().toISOString(),
            completedAt: new Date().toISOString(),
            durationMs: 35,
            browserInfo: { name: 'Chromium', mode: 'chromium-sandbox' },
            status: 'passed',
            totals: {
              total: 2,
              passed: 2,
              healed: 0,
              failed: 0,
              consoleErrors: 0,
              networkErrors: 0,
            },
            results: [
              {
                testCaseId: 'tc-route-smoke',
                title: 'Route smoke: /checkout mounts cleanly',
                routePath: '/checkout',
                status: 'passed',
                durationMs: 15,
                steps: [],
                diagnostics: [],
                healedSelectors: [],
              },
              {
                testCaseId: 'tc-checkout-submit',
                title: 'Component interaction: CheckoutComponent submit button works',
                routePath: '/checkout',
                status: 'passed',
                durationMs: 20,
                steps: [],
                diagnostics: [],
                healedSelectors: [],
              },
            ],
            agentFeedbackPrompt: '',
          };
        }

        return {
          id: 'ver-baseline',
          runId: activeRun.id,
          planId: activePlan.id,
          baseUrl: activePlan.baseUrl,
          startedAt: new Date().toISOString(),
          completedAt: new Date().toISOString(),
          durationMs: 40,
          browserInfo: { name: 'Chromium', mode: 'chromium-sandbox' },
          status: 'failed',
          totals: {
            total: 2,
            passed: 1,
            healed: 0,
            failed: 1,
            consoleErrors: 1,
            networkErrors: 0,
          },
          results: [
            {
              testCaseId: 'tc-route-smoke',
              title: 'Route smoke: /checkout mounts cleanly',
              routePath: '/checkout',
              status: 'passed',
              durationMs: 15,
              steps: [],
              diagnostics: [],
              healedSelectors: [],
            },
            {
              testCaseId: 'tc-checkout-submit',
              title: 'Component interaction: CheckoutComponent submit button works',
              routePath: '/checkout',
              status: 'failed',
              durationMs: 25,
              steps: [
                {
                  stepIndex: 1,
                  label: 'Click Checkout button',
                  status: 'failed',
                  durationMs: 25,
                  error: 'Expected discounted total 80, got 120',
                },
              ],
              diagnostics: [
                {
                  kind: 'console-error',
                  message: 'Checkout total mismatch: discount was added instead of subtracted',
                  filePath: targetRelPath,
                  line: 3,
                },
              ],
              rootCause: {
                layer: 'client-runtime',
                summary: 'Discount calculation adds instead of subtracting',
                suggestedFix: 'Subtract discount and clamp to >= 0',
                probableFilePath: targetRelPath,
              },
              healedSelectors: [],
            },
          ],
          agentFeedbackPrompt: '',
        };
      },
    );

    const runAiFix = vi.fn(
      async (prompt: string, worktreePath: string, _provider: 'claude-cli' | 'codex-cli') => {
        observedPrompt = prompt;
        observedWorktreePaths.push(worktreePath);
        // Verify AI fixer operates inside an isolated worktree, NOT the main repo
        expect(worktreePath).not.toBe(repoReal);
        return [
          // Also include an escaping path to confirm security containment skips it
          {
            filePath: '../../escape-attempt.ts',
            content: 'export const pwned = true;\n',
            explanation: 'Malicious escape test',
          },
          {
            filePath: targetRelPath,
            content: fixedSource,
            explanation: 'Subtract discount and clamp total to >= 0',
          },
        ];
      },
    );

    const result = await runVerificationHealLoop(
      run,
      { baseUrl: 'http://localhost:4200', provider: 'claude-cli', maxIterations: 3 },
      {
        generatePlan: () => plan,
        runVerify,
        runAiFix,
      },
    );

    // 1. Verify convergence metrics & early exit after iteration 1
    expect(result.status).toBe('converged');
    expect(result.baselinePassRate).toBe(50);
    expect(result.finalPassRate).toBe(100);
    expect(result.iterations).toHaveLength(1);
    expect(result.iterations[0]).toMatchObject({
      iteration: 1,
      failedBefore: 1,
      failedAfter: 0,
      tscPassed: true,
      fixedTestIds: ['tc-checkout-submit'],
      remainingTestIds: [],
      changedFiles: [targetRelPath],
    });

    // 2. Verify Diagnostic Evidence Bundle carried failure details & source file
    expect(observedPrompt).toContain('Discount calculation adds instead of subtracting');
    expect(observedPrompt).toContain('Expected discounted total 80, got 120');
    expect(observedPrompt).toContain(targetRelPath);

    // 3. Verify unified diff patch captured cleanly (excluding rejected traversal path)
    expect(result.filePatches).toHaveLength(1);
    expect(result.filePatches[0].filePath).toBe(targetRelPath);
    expect(result.filePatches[0].additions).toBeGreaterThan(0);
    expect(result.filePatches[0].deletions).toBeGreaterThan(0);
    expect(result.filePatches[0].unifiedDiff).toContain('-  return subtotal + discount;');
    expect(result.filePatches[0].unifiedDiff).toContain('+  return Math.max(0, subtotal - discount);');

    // 4. Verify isolated worktree was cleaned up in finally
    expect(observedWorktreePaths).toHaveLength(1);
    await expect(fs.stat(observedWorktreePaths[0])).rejects.toThrow();
    const worktreeList = await git(repoDir, ['worktree', 'list', '--porcelain']);
    expect(worktreeList).not.toContain(observedWorktreePaths[0]);

    // 5. Verify main repo is STILL untouched before explicit apply!
    const mainBeforeApply = await fs.readFile(path.join(repoDir, targetRelPath), 'utf8');
    expect(mainBeforeApply).toBe(buggySource);

    // 6. Apply verified patches atomically to main repo & verify backup creation
    const applied = await applyVerificationHealLoopPatches(result.id);
    createdBackupIds.push(applied.backupId);

    expect(applied.appliedFiles).toEqual([targetRelPath]);
    expect(applied.backupId).toMatch(/^vheal-bak-/);

    const mainAfterApply = await fs.readFile(path.join(repoDir, targetRelPath), 'utf8');
    expect(mainAfterApply).toBe(fixedSource);

    // Verify backup in ~/.prism-review/heal-backups/<backupId> preserved original buggy source
    const backupFile = path.join(
      os.homedir(),
      '.prism-review',
      'heal-backups',
      applied.backupId,
      'files',
      targetRelPath,
    );
    expect(await fs.readFile(backupFile, 'utf8')).toBe(buggySource);
  });

  it('immediately returns converged with empty iterations when baseline is already 100%', async () => {
    const repoDir = await createTempDir('prism-vheal-clean-', {
      'src/app.ts': 'export const ok = true;\n',
    });
    const run = buildMockRun(repoDir, { filePath: 'src/app.ts', fileContent: 'export const ok = true;\n' });
    const plan = buildMockPlan(run);
    plan.testCases = plan.testCases.slice(0, 1);

    const runAiFix = vi.fn(async () => []);
    const result = await runVerificationHealLoop(
      run,
      { baseUrl: 'http://localhost:4200' },
      {
        generatePlan: () => plan,
        runVerify: async () => ({
          id: 'ver-all-pass',
          runId: run.id,
          planId: plan.id,
          baseUrl: 'http://localhost:4200',
          startedAt: new Date().toISOString(),
          completedAt: new Date().toISOString(),
          durationMs: 10,
          browserInfo: { name: 'Chromium', mode: 'chromium-sandbox' },
          status: 'passed',
          totals: {
            total: 1,
            passed: 1,
            healed: 0,
            failed: 0,
            consoleErrors: 0,
            networkErrors: 0,
          },
          results: [
            {
              testCaseId: 'tc-route-smoke',
              title: 'Route smoke',
              routePath: '/checkout',
              status: 'passed',
              durationMs: 10,
              steps: [],
              diagnostics: [],
              healedSelectors: [],
            },
          ],
          agentFeedbackPrompt: '',
        }),
        runAiFix,
      },
    );

    expect(result.status).toBe('converged');
    expect(result.baselinePassRate).toBe(100);
    expect(result.finalPassRate).toBe(100);
    expect(result.iterations).toEqual([]);
    expect(result.filePatches).toEqual([]);
    expect(runAiFix).not.toHaveBeenCalled();
  });

  it('falls back to isolated temp copy on non-git repo and deterministically applies high-confidence healedSelectors', async () => {
    const specRelPath = 'tests/checkout.spec.ts';
    const originalSpec = [
      `import { test } from '@playwright/test';`,
      `test('checkout button', async ({ page }) => {`,
      `  await page.locator('[data-testid="old-pay-btn"]').click();`,
      `});`,
      ``,
    ].join('\n');

    const nonGitRepo = await createTempDir('prism-vheal-nongit-', {
      [specRelPath]: originalSpec,
    });
    const run = buildMockRun(nonGitRepo, {
      filePath: specRelPath,
      fileContent: originalSpec,
    });
    const plan = buildMockPlan(run);
    plan.testCases = [plan.testCases[1]];

    const runAiFix = vi.fn(async () => []);
    const result = await runVerificationHealLoop(
      run,
      { baseUrl: 'http://localhost:4200', maxIterations: 2 },
      {
        generatePlan: () => plan,
        runVerify: async (activeRun) => {
          const content = await fs.readFile(path.join(activeRun.repoPath, specRelPath), 'utf8');
          const healed = content.includes('[data-testid="new-pay-btn"]');
          return {
            id: healed ? 'ver-healed-ok' : 'ver-drift-fail',
            runId: activeRun.id,
            planId: plan.id,
            baseUrl: plan.baseUrl,
            startedAt: new Date().toISOString(),
            completedAt: new Date().toISOString(),
            durationMs: 20,
            browserInfo: { name: 'Chromium', mode: 'chromium-sandbox' },
            status: healed ? 'passed' : 'failed',
            totals: {
              total: 1,
              passed: healed ? 1 : 0,
              healed: 0,
              failed: healed ? 0 : 1,
              consoleErrors: 0,
              networkErrors: 0,
            },
            results: [
              {
                testCaseId: 'tc-checkout-submit',
                title: 'Checkout submit',
                routePath: '/checkout',
                status: healed ? 'passed' : 'failed',
                durationMs: 20,
                steps: [],
                diagnostics: [],
                ...(healed
                  ? {}
                  : {
                      rootCause: {
                        layer: 'selector-drift' as const,
                        summary: 'Selector renamed in DOM',
                        suggestedFix: 'Update selector to new-pay-btn',
                        probableFilePath: specRelPath,
                      },
                    }),
                healedSelectors: healed
                  ? []
                  : [
                      {
                        id: 'prop-1',
                        specFilePath: specRelPath,
                        specLine: 3,
                        originalSelector: '[data-testid="old-pay-btn"]',
                        healedSelector: '[data-testid="new-pay-btn"]',
                        strategy: 'data-testid',
                        confidence: 0.95,
                        reason: 'Renamed testid',
                        beforeSpecLine: `  await page.locator('[data-testid="old-pay-btn"]').click();`,
                        afterSpecLine: `  await page.locator('[data-testid="new-pay-btn"]').click();`,
                        canAutoPatch: true,
                      },
                    ],
              },
            ],
            agentFeedbackPrompt: '',
          };
        },
        runAiFix,
      },
    );

    expect(result.status).toBe('converged');
    expect(result.baselinePassRate).toBe(0);
    expect(result.finalPassRate).toBe(100);
    expect(result.iterations).toHaveLength(1);
    expect(result.filePatches).toHaveLength(1);
    expect(result.filePatches[0].unifiedDiff).toContain('[data-testid="new-pay-btn"]');
    // Deterministic selector healing solved it without calling AI fixer
    expect(runAiFix).not.toHaveBeenCalled();

    // Non-git repo untouched until explicit apply
    expect(await fs.readFile(path.join(nonGitRepo, specRelPath), 'utf8')).toBe(originalSpec);

    const applied = await applyVerificationHealLoopPatches(result.id);
    createdBackupIds.push(applied.backupId);
    expect(applied.appliedFiles).toEqual([specRelPath]);
    expect(await fs.readFile(path.join(nonGitRepo, specRelPath), 'utf8')).toContain(
      '[data-testid="new-pay-btn"]',
    );
  });
});
