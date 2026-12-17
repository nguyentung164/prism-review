import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  calculateCostUsd,
  createDefaultAiBudgetSettings,
  estimateQuickAiCost,
  evaluateBudgetGuard,
  mergeAiUsage,
  createEmptyAiUsage
} from '../ai/pricing.js';
import {
  buildReviewBatches,
  computeUnitAiCacheKey,
  estimateUnitsAiCost
} from '../ai/batch-reviewer.js';
import { runClaudeStructured } from '../ai/claude-cli.js';
import { parseCodexJsonlEvents, runCodexStructured } from '../ai/codex-cli.js';
import { parseUnifiedDiff } from '../git/index.js';
import { groupIntoAngularUnits } from '../analyzer/index.js';
import { PrismDatabase } from '../storage/db.js';
import { startServer } from '../server.js';
import { ReviewPipelineManager } from '../pipeline.js';

vi.mock('../ai/claude-cli.js', () => ({ runClaudeStructured: vi.fn() }));
vi.mock('../ai/codex-cli.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../ai/codex-cli.js')>(),
  runCodexStructured: vi.fn()
}));

describe('AI Token Optimization, Cost Estimation & Account Quota Manager', () => {
  it('computes accurate USD/VND costs, lean CLI savings, and budget guard triggers', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prism-ai-budget-'));
    const db = new PrismDatabase(path.join(tmpDir, 'test.db'));

    try {
      const defaults = createDefaultAiBudgetSettings();
      expect(defaults.optimizations.leanCliFlags).toBe(true);
      expect(defaults.optimizations.unitDiffCache).toBe(true);
      expect(defaults.optimizations.stripSemanticNoise).toBe(true);
      expect(defaults.optimizations.tieredEffort).toBe(true);

      // Verify exact Sonnet 3/15 pricing math: 100K in + 10K out = $0.30 + $0.15 = $0.45
      const cost = calculateCostUsd('claude-cli', 'claude-sonnet', 100_000, 10_000, 0, defaults);
      expect(cost).toBeCloseTo(0.45, 4);

      // Verify Opus override (15/75)
      const opusCost = calculateCostUsd('claude-cli', 'claude-opus-4', 10_000, 1_000, 0, defaults);
      expect(opusCost).toBeCloseTo(0.225, 4);

      // AST-only always costs 0 tokens and $0
      const status = db.getAiBudgetStatus();
      const astEst = estimateQuickAiCost({ provider: 'ast-only', mode: 'demo' }, status);
      expect(astEst.totalTokens).toBe(0);
      expect(astEst.costUsd).toBe(0);
      expect(astEst.wouldBlock).toBe(false);

      // Claude demo estimate shows significant savings (>50%) when lean CLI flags are on
      const claudeEst = estimateQuickAiCost({ provider: 'claude-cli', mode: 'demo' }, status);
      expect(claudeEst.estimatedBatches).toBe(11);
      expect(claudeEst.totalTokens).toBeGreaterThan(20_000);
      expect(claudeEst.costUsd).toBeGreaterThan(0);
      expect(claudeEst.costVnd).toBe(Math.round(claudeEst.costUsd * defaults.usdToVndRate));
      expect(claudeEst.savingsPercent).toBeGreaterThanOrEqual(50);

      // Subscription billingMode is NOT blocked by USD caps (only token limits apply)
      db.saveAiBudgetSettings({
        maxPerRunUsd: 0.01,
        onLimitAction: 'fallback-ast'
      });
      const subGuard = evaluateBudgetGuard(
        db.getAiBudgetStatus(),
        claudeEst.costUsd,
        claudeEst.totalTokens,
        'claude-cli'
      );
      expect(subGuard.exceedsPerRunLimit).toBe(false);
      expect(subGuard.wouldBlock).toBe(false);

      // Strict per-run USD limit triggers fallback-ast blocking guard for API billing mode
      db.saveAiBudgetSettings({
        maxPerRunUsd: 0.01,
        onLimitAction: 'fallback-ast',
        accounts: {
          claude: {
            ...defaults.accounts.claude,
            billingMode: 'api'
          },
          codex: defaults.accounts.codex
        }
      });
      const tightStatus = db.getAiBudgetStatus();
      const guard = evaluateBudgetGuard(
        tightStatus,
        claudeEst.costUsd,
        claudeEst.totalTokens,
        'claude-cli'
      );
      expect(guard.exceedsPerRunLimit).toBe(true);
      expect(guard.wouldBlock).toBe(true);
      expect(guard.warningMessage).toContain('vượt trần mỗi PR');

      // Warn mode flags warning without blocking
      db.saveAiBudgetSettings({ onLimitAction: 'warn' });
      const warnGuard = evaluateBudgetGuard(
        db.getAiBudgetStatus(),
        claudeEst.costUsd,
        claudeEst.totalTokens,
        'claude-cli'
      );
      expect(warnGuard.exceedsPerRunLimit).toBe(true);
      expect(warnGuard.wouldBlock).toBe(false);

      // Usage merge accumulates cleanly
      const a = createEmptyAiUsage();
      a.inputTokens = 1000;
      a.outputTokens = 200;
      a.costUsd = 0.006;
      a.byProvider.claude.inputTokens = 1000;
      a.byProvider.claude.batches = 1;
      const b = createEmptyAiUsage();
      b.inputTokens = 500;
      b.outputTokens = 100;
      b.costUsd = 0.003;
      b.byProvider.codex.inputTokens = 500;
      b.byProvider.codex.batches = 1;
      const merged = mergeAiUsage(a, b);
      expect(merged.inputTokens).toBe(1500);
      expect(merged.outputTokens).toBe(300);
      expect(merged.costUsd).toBeCloseTo(0.009, 5);
      expect(merged.byProvider.claude.batches).toBe(1);
      expect(merged.byProvider.codex.batches).toBe(1);
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('persists SQLite unit diff-hash cache and returns 0-token estimate on cache hit', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prism-ai-cache-'));
    const db = new PrismDatabase(path.join(tmpDir, 'test.db'));

    try {
      const rawDiff = [
        'diff --git a/src/app/features/checkout/checkout.service.ts b/src/app/features/checkout/checkout.service.ts',
        'new file mode 100644',
        '--- /dev/null',
        '+++ b/src/app/features/checkout/checkout.service.ts',
        '@@ -0,0 +1,8 @@',
        '+import { Injectable } from "@angular/core";',
        '+@Injectable({ providedIn: "root" })',
        '+export class CheckoutService {',
        '+  submitOrder(id: string) {',
        '+    return fetch(`/api/orders/${id}`, { method: "POST" });',
        '+  }',
        '+}'
      ].join('\n');

      const files = parseUnifiedDiff(rawDiff);
      const { units } = groupIntoAngularUnits(files);
      expect(units).toHaveLength(1);
      const unit = units[0];

      // Before caching: requires 1 live batch & non-zero tokens
      const before = estimateUnitsAiCost({
        units: [unit],
        provider: 'claude-cli',
        db,
        smartScope: false
      });
      expect(before.estimatedBatches).toBe(1);
      expect(before.cachedUnits).toBe(0);
      expect(before.totalTokens).toBeGreaterThan(0);

      // Populate SQLite unit cache using exact cache key (including batch auditorFocus)
      const [singleBatch] = buildReviewBatches([unit], 'claude-cli', false);
      const cacheKey = computeUnitAiCacheKey({
        unit,
        provider: 'claude-cli',
        ruleIds: [],
        guidelinesHash: 'none',
        stripSemanticNoise: true,
        auditorFocus: singleBatch.auditorFocus
      });
      db.saveAiUnitCache({
        cacheKey,
        repoPath: '/tmp/checkout-repo',
        unitName: unit.name,
        provider: 'claude-cli',
        model: 'claude-sonnet',
        findings: [],
        inputTokens: 1200,
        outputTokens: 250,
        costUsd: 0.00735,
        createdAt: new Date().toISOString()
      });

      // After caching: 100% cache hit -> 0 live batches, 0 tokens, $0.00!
      const after = estimateUnitsAiCost({
        units: [unit],
        provider: 'claude-cli',
        db,
        smartScope: false
      });
      expect(after.estimatedBatches).toBe(0);
      expect(after.cachedUnits).toBe(1);
      expect(after.totalTokens).toBe(0);
      expect(after.costUsd).toBe(0);
      expect(after.savedTokens).toBe(1450);

      // Clear cache restores fresh estimate
      expect(db.clearAiUnitCache()).toBe(1);
      const afterClear = estimateUnitsAiCost({
        units: [unit],
        provider: 'claude-cli',
        db,
        smartScope: false
      });
      expect(afterClear.estimatedBatches).toBe(1);
      expect(afterClear.cachedUnits).toBe(0);
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('serves /api/ai/budget, /api/ai/estimate, /api/ai/cache/clear, and /api/ai/budget/reset over HTTP', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prism-ai-http-'));
    const db = new PrismDatabase(path.join(tmpDir, 'test.db'));
    const srv = await startServer(0, db);

    try {
      // 1. GET /api/ai/budget
      const r1 = await fetch(`${srv.url}/api/ai/budget`);
      expect(r1.status).toBe(200);
      const b1 = await r1.json();
      expect(b1.settings.monthlyLimitUsd).toBe(25);
      expect(b1.monthUsage.costUsd).toBe(0);

      // 2. PUT /api/ai/budget
      const r2 = await fetch(`${srv.url}/api/ai/budget`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          monthlyLimitUsd: 12,
          maxPerRunUsd: 0.5,
          onLimitAction: 'block',
          accounts: {
            claude: {
              billingMode: 'api',
              planLabel: 'Claude API Team',
              inputPricePer1M: 3.0,
              outputPricePer1M: 15.0,
              monthlyLimitUsd: 10,
              dailyTokenLimit: 100_000
            }
          }
        })
      });
      expect(r2.status).toBe(200);
      const b2 = await r2.json();
      expect(b2.settings.monthlyLimitUsd).toBe(12);
      expect(b2.settings.onLimitAction).toBe('block');
      expect(b2.settings.accounts.claude.billingMode).toBe('api');
      expect(b2.settings.accounts.claude.planLabel).toBe('Claude API Team');

      const updateModels = (claude: string, codex: string) =>
        fetch(`${srv.url}/api/ai/budget`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            accounts: { claude: { defaultModel: claude }, codex: { defaultModel: codex } }
          })
        });
      expect((await updateModels('bad model', '')).status).toBe(400);
      const selected = await updateModels(' claude-opus-4-5 ', 'gpt-6.2-astra');
      expect(selected.status).toBe(200);
      expect(db.getAiBudgetSettings().accounts).toMatchObject({
        claude: { defaultModel: 'claude-opus-4-5', planLabel: 'Claude API Team' },
        codex: { defaultModel: 'gpt-6.2-astra' }
      });

      // 3. Record usage & verify alert + ledger appear in GET /api/ai/budget
      db.recordAiUsage({
        id: 'usage-test-1',
        runId: 'run-1',
        batchId: 'b1',
        repoName: 'shop-fe',
        provider: 'claude-cli',
        model: 'claude-sonnet',
        inputTokens: 40_000,
        outputTokens: 6_000,
        cacheReadTokens: 0,
        savedInputTokens: 14_000,
        costUsd: 10.5,
        savedCostUsd: 0.042,
        cached: false,
        createdAt: new Date().toISOString()
      });

      const r3 = await fetch(`${srv.url}/api/ai/budget`);
      const b3 = await r3.json();
      expect(b3.monthUsage.costUsd).toBeCloseTo(10.5, 4);
      expect(b3.recentLogs).toHaveLength(1);
      // $10.50 / $12 = 88% (warning on monthly), $10.50 / $10 Claude = 105% (exceeded on claude)
      expect(b3.alerts.some((a: { scope: string; level: string }) => a.scope === 'claude' && a.level === 'exceeded')).toBe(true);

      // 4. POST /api/ai/estimate
      const r4 = await fetch(`${srv.url}/api/ai/estimate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: 'claude-cli',
          mode: 'pr',
          changedFiles: 20,
          additions: 600,
          deletions: 120
        })
      });
      expect(r4.status).toBe(200);
      const est = await r4.json();
      expect(est.totalTokens).toBeGreaterThan(0);
      expect(est.costUsd).toBeGreaterThan(0);
      expect(est.wouldBlock).toBe(true); // Claude account exceeded + block policy!
      expect((await updateModels('', '')).status).toBe(200);
      expect(db.getAiBudgetSettings().accounts.claude.defaultModel).toBe('');
      const cliDefaultEstimate = estimateQuickAiCost({
        provider: 'claude-cli', mode: 'pr', changedFiles: 20, additions: 600, deletions: 120
      }, db.getAiBudgetStatus());
      expect(est.costUsd).toBeGreaterThan(cliDefaultEstimate.costUsd);

      // 5. POST /api/ai/budget/reset
      const r5 = await fetch(`${srv.url}/api/ai/budget/reset`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope: 'month' })
      });
      expect(r5.status).toBe(200);
      const resetRes = await r5.json();
      expect(resetRes.deletedRows).toBe(1);
      expect(resetRes.status.monthUsage.costUsd).toBe(0);

      // 6. POST /api/ai/cache/clear
      const r6 = await fetch(`${srv.url}/api/ai/cache/clear`, { method: 'POST' });
      expect(r6.status).toBe(200);
      const clearRes = await r6.json();
      expect(clearRes.clearedEntries).toBe(0);
    } finally {
      await srv.close();
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('passes the saved defaults to each provider in a dual review and respects explicit overrides', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prism-ai-models-'));
    const repoPath = path.join(tmpDir, 'repo');
    fs.mkdirSync(repoPath);
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repoPath, stdio: 'pipe' });
    const db = new PrismDatabase(path.join(tmpDir, 'test.db'));
    const claude = vi.mocked(runClaudeStructured);
    const codex = vi.mocked(runCodexStructured);
    const result = {
      data: { findings: [] },
      rawText: '{}',
      durationMs: 1,
      usage: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 0 }
    };
    claude.mockResolvedValue({ ...result, provider: 'claude-cli' });
    codex.mockResolvedValue({ ...result, provider: 'codex-cli' });

    try {
      git('init', '-q');
      git('-c', 'user.name=PrismTest', '-c', 'user.email=test@prism.local', 'commit', '--allow-empty', '-qm', 'init');
      fs.mkdirSync(path.join(repoPath, 'src/app'), { recursive: true });
      fs.writeFileSync(path.join(repoPath, 'src/app/orders.service.ts'), 'export class OrdersService { count = 1; }\n');
      git('add', 'src/app/orders.service.ts');
      const settings = db.getAiBudgetSettings();
      db.saveAiBudgetSettings({
        optimizations: { ...settings.optimizations, unitDiffCache: false },
        accounts: {
          claude: { ...settings.accounts.claude, defaultModel: 'sonnet' },
          codex: { ...settings.accounts.codex, defaultModel: 'gpt-6.2-sol' }
        }
      });

      const pipeline = new ReviewPipelineManager(db);
      const run = await pipeline.runReviewAndWait({
        repoPath, workingTreeMode: 'staged', provider: 'both', smartScope: false
      });
      expect(run).toMatchObject({ status: 'completed', claudeModel: 'sonnet', codexModel: 'gpt-6.2-sol' });
      expect(claude).toHaveBeenLastCalledWith(expect.objectContaining({ model: 'sonnet' }));
      expect(codex).toHaveBeenLastCalledWith(expect.objectContaining({ model: 'gpt-6.2-sol' }));

      await pipeline.reviewSingleUnitWithAi(run.id, run.units[0]!.id, {
        provider: 'codex-cli', codexModel: 'gpt-6.2-astra'
      });
      expect(codex).toHaveBeenLastCalledWith(expect.objectContaining({ model: 'gpt-6.2-astra' }));
    } finally {
      claude.mockReset();
      codex.mockReset();
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('handles local-timezone midnight boundaries, Codex JSONL usage, per-account daily limits, and non-double-counted mid-run guards', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prism-ai-regress-'));
    const db = new PrismDatabase(path.join(tmpDir, 'test.db'));

    try {
      // 1. Timezone boundary regression (01:30 AM local time on 1st of month -> previous UTC day/month in UTC+7!)
      const localFirstMorning = new Date(2026, 11, 1, 1, 30, 0, 0); // Dec 1, 2026 01:30 local
      const localSameDayNoon = new Date(2026, 11, 1, 12, 0, 0, 0);
      db.recordAiUsage({
        id: 'tz-edge-1',
        runId: 'run-tz',
        batchId: 'b1',
        repoName: 'tz-repo',
        provider: 'claude-cli',
        model: 'claude-sonnet',
        inputTokens: 12_000,
        outputTokens: 1_500,
        cacheReadTokens: 0,
        savedInputTokens: 14_000,
        costUsd: 5.5,
        savedCostUsd: 0.042,
        cached: false,
        createdAt: localFirstMorning.toISOString()
      });

      const status = db.getAiBudgetStatus(localSameDayNoon);
      expect(status.period.monthKey).toBe('2026-12');
      expect(status.period.dayKey).toBe('2026-12-01');
      expect(status.monthUsage.costUsd).toBeCloseTo(5.5, 4);
      expect(status.todayUsage.totalTokens).toBe(13_500);

      // 2. Mid-run budget guard MUST NOT double-count current run's cost against monthlyLimitUsd
      db.saveAiBudgetSettings({
        monthlyLimitUsd: 10,
        maxPerRunUsd: 6,
        dailyTokenLimit: 0,
        onLimitAction: 'block',
        accounts: {
          claude: {
            billingMode: 'subscription',
            planLabel: 'Claude Sub',
            inputPricePer1M: 3,
            outputPricePer1M: 15,
            monthlyLimitUsd: 10,
            dailyTokenLimit: 20_000
          },
          codex: {
            billingMode: 'subscription',
            planLabel: 'Codex Sub',
            inputPricePer1M: 2.5,
            outputPricePer1M: 10,
            monthlyLimitUsd: 10,
            dailyTokenLimit: 20_000
          }
        }
      });
      const liveStatus = db.getAiBudgetStatus(localSameDayNoon);
      // 5.50 already in month + 0.20 next batch = 5.70 (< $10 monthly AND < $6 per-run!)
      const midOk = evaluateBudgetGuard(liveStatus, 0.2, 1_000, 'claude-cli', 5.5);
      expect(midOk.exceedsMonthlyLimit).toBe(false);
      expect(midOk.exceedsPerRunLimit).toBe(false);
      expect(midOk.wouldBlock).toBe(false);

      // 3. Per-account dailyTokenLimit (13.5K used + 8K next = 21.5K > 20K Claude daily cap) MUST block!
      const dailyHit = evaluateBudgetGuard(liveStatus, 0.05, 8_000, 'claude-cli', 5.5);
      expect(dailyHit.exceedsDailyLimit).toBe(true);
      expect(dailyHit.wouldBlock).toBe(true);
      expect(dailyHit.warningMessage).toContain('Claude');

      // 4. Local-month reset deletes that 01:30 AM local entry cleanly
      expect(db.resetAiUsageLogs('month', localSameDayNoon)).toBe(1);
      expect(db.getAiBudgetStatus(localSameDayNoon).monthUsage.costUsd).toBe(0);

      // 5. Codex JSONL parser extracts exact non-cached input, cached input, output & message
      const sampleJsonl = [
        '{"type":"thread.started","thread_id":"t1"}',
        '{"type":"turn.started"}',
        '{"type":"item.completed","item":{"id":"i0","type":"agent_message","text":"{\\"ok\\":true}"}}',
        '{"type":"turn.completed","usage":{"input_tokens":20568,"cached_input_tokens":5000,"output_tokens":15}}'
      ].join('\n');
      const parsed = parseCodexJsonlEvents(sampleJsonl);
      expect(parsed.hasUsage).toBe(true);
      expect(parsed.inputTokens).toBe(15_568);
      expect(parsed.cacheReadTokens).toBe(5_000);
      expect(parsed.outputTokens).toBe(15);
      expect(parsed.lastAgentMessage).toBe('{"ok":true}');

      // 6. preBuiltBatches in 'both' mode never duplicates unit cost
      const rawDiff = [
        'diff --git a/src/app/features/auth/auth.guard.ts b/src/app/features/auth/auth.guard.ts',
        'new file mode 100644',
        '--- /dev/null',
        '+++ b/src/app/features/auth/auth.guard.ts',
        '@@ -0,0 +1,5 @@',
        '+export function authGuard() {',
        '+  return localStorage.getItem("token") !== null;',
        '+}'
      ].join('\n');
      const { units } = groupIntoAngularUnits(parseUnifiedDiff(rawDiff));
      const bothBatches = buildReviewBatches(units, 'both', false);
      expect(bothBatches).toHaveLength(2);
      const exactEst = estimateUnitsAiCost({
        units,
        preBuiltBatches: bothBatches,
        provider: 'both',
        db,
        smartScope: false
      });
      expect(exactEst.estimatedBatches).toBe(2);
      expect(exactEst.scopedUnits).toBe(2); // 1 unit x 2 auditors, NOT 4!
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('tracks prompt cacheReadTokens separately so 1.71M cached prompt reads never inflate fresh totalTokens or falsely trigger daily token alerts', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prism-ai-cache-read-'));
    const db = new PrismDatabase(path.join(tmpDir, 'test.db'));

    try {
      const defaults = createDefaultAiBudgetSettings(); // 300K daily global, 250K daily Codex
      const costUsd = calculateCostUsd(
        'codex-cli',
        'codex-default',
        173_000,
        10_000,
        1_710_000,
        defaults
      );
      // 173K * $2.50/1M ($0.4325) + 1.71M * $0.25/1M ($0.4275) + 10K * $10/1M ($0.10) = $0.96
      expect(costUsd).toBeCloseTo(0.96, 3);

      db.recordAiUsage({
        id: 'codex-cached-turns-1',
        runId: 'run-codex-1',
        batchId: 'b1',
        repoName: 'dx-system',
        provider: 'codex-cli',
        model: 'codex-default',
        inputTokens: 173_000,
        outputTokens: 10_000,
        cacheReadTokens: 1_710_000,
        savedInputTokens: 4_500,
        costUsd,
        savedCostUsd: 0.01125,
        cached: false,
        createdAt: new Date().toISOString()
      });

      const status = db.getAiBudgetStatus();
      // Fresh tokens MUST equal In + Out (183K), NEVER 1.89M!
      expect(status.todayUsage.totalTokens).toBe(183_000);
      expect(status.todayUsage.codexTokens).toBe(183_000);
      expect(status.monthUsage.totalTokens).toBe(183_000);
      expect(status.monthUsage.codexTokens).toBe(183_000);
      // Prompt cache reads MUST be preserved transparently in their own fields
      expect(status.todayUsage.cacheReadTokens).toBe(1_710_000);
      expect(status.todayUsage.codexCacheReadTokens).toBe(1_710_000);
      expect(status.monthUsage.cacheReadTokens).toBe(1_710_000);
      expect(status.monthUsage.codexCacheReadTokens).toBe(1_710_000);
      // ZERO fake 631% / 757% exceeded alerts!
      expect(status.alerts).toHaveLength(0);

      // Next 20K fresh batch (183K + 20K = 203K < 250K Codex & 300K global) must NOT be blocked
      const guard = evaluateBudgetGuard(status, 0.06, 20_000, 'codex-cli');
      expect(guard.exceedsDailyLimit).toBe(false);
      expect(guard.wouldBlock).toBe(false);
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
