import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  calculateCostUsd,
  createDefaultAiBudgetSettings,
  estimateQuickAiCost,
  evaluateBudgetGuard,
  mergeAiUsage,
  createEmptyAiUsage
} from '../ai/pricing.js';
import { computeUnitAiCacheKey, estimateUnitsAiCost } from '../ai/batch-reviewer.js';
import { parseUnifiedDiff } from '../git/index.js';
import { groupIntoAngularUnits } from '../analyzer/index.js';
import { PrismDatabase } from '../storage/db.js';
import { startServer } from '../server.js';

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

      // Strict per-run limit triggers fallback-ast blocking guard
      db.saveAiBudgetSettings({
        maxPerRunUsd: 0.01,
        onLimitAction: 'fallback-ast'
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

      // Populate SQLite unit cache using exact cache key
      const cacheKey = computeUnitAiCacheKey({
        unit,
        provider: 'claude-cli',
        ruleIds: [],
        guidelinesHash: 'none',
        stripSemanticNoise: true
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
});
