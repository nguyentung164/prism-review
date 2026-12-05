import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ensureDemoAngularRepo } from '../index.js';
import {
  PrismDatabase,
  ReviewPipelineManager,
  compileNaturalLanguageRule,
  generateFixPrompt,
  startServer
} from '@prism/engine';
import type {
  BatchFindingUpdateResponse,
  CreateManualFindingResponse,
  DeleteManualFindingResponse,
  DryRunRuleResponse,
  FalsePositiveSuppression,
  FileSliceResponse,
  FixPromptResult,
  ReviewRule,
  ReviewRun,
  RulePrecisionStats
} from '@prism/shared';

async function waitForCompletion(
  mgr: ReviewPipelineManager,
  database: PrismDatabase,
  runId: string
): Promise<ReviewRun> {
  const existing = database.getRun(runId);
  if (existing && existing.status !== 'running') return existing;
  return new Promise<ReviewRun>((resolve, reject) => {
    const timer = setTimeout(() => {
      unsub();
      reject(new Error(`Timed out waiting for run ${runId}`));
    }, 25_000);
    const unsub = mgr.subscribe(
      runId,
      () => {},
      (updated) => {
        if (updated.status !== 'running') {
          clearTimeout(timer);
          unsub();
          resolve(updated);
        }
      }
    );
  });
}

describe('PrismReview Engine — End-to-End Integration on 128-File Angular PR', () => {
  let tmpDbPath: string;
  let db: PrismDatabase;
  let pipeline: ReviewPipelineManager;
  let demoInfo: { repoPath: string; baseRef: string; headRef: string; fileCount: number };
  let completedRun: ReviewRun;

  beforeAll(async () => {
    tmpDbPath = path.join(os.tmpdir(), `prism-test-${Date.now()}.db`);
    db = new PrismDatabase(tmpDbPath);
    pipeline = new ReviewPipelineManager(db);
    demoInfo = await ensureDemoAngularRepo();
  }, 30_000);

  afterAll(() => {
    db.close();
    for (const suffix of ['', '-wal', '-shm']) {
      try {
        fs.unlinkSync(`${tmpDbPath}${suffix}`);
      } catch {
        // ignore cleanup errors
      }
    }
  });

  it('runs the full deterministic pipeline on the 128-file Angular demo PR with zero false positives on clean components', async () => {
    expect(demoInfo.fileCount).toBeGreaterThanOrEqual(120);

    const { runId } = await pipeline.startReview({
      repoPath: demoInfo.repoPath,
      baseRef: demoInfo.baseRef,
      headRef: demoInfo.headRef,
      provider: 'ast-only',
      smartScope: true
    });

    completedRun = await waitForCompletion(pipeline, db, runId);

    expect(completedRun.status).toBe('completed');
    expect(completedRun.summary.totalFiles).toBeGreaterThanOrEqual(120);
    expect(completedRun.summary.noiseFilesCollapsed).toBeGreaterThanOrEqual(40);
    const reviewableUnitCount = completedRun.units.filter((u) => u.riskTier !== 'noise').length;
    expect(completedRun.summary.logicalUnits).toBe(reviewableUnitCount);
    expect(completedRun.summary.logicalUnits).toBe(44);
    expect(completedRun.summary.logicalUnits).toBeLessThan(completedRun.summary.totalFiles);
    expect(completedRun.summary.healthScore).toBeGreaterThan(15);
    expect(completedRun.summary.healthScore).toBeLessThan(80);

    // 1. Clean Session 1 checkout components should have ZERO RxJS leak false positives
    const cleanCheckoutRxjsLeaks = completedRun.findings.filter(
      (f) =>
        f.ruleId === 'ng-rxjs-subscribe-leak' &&
        f.filePath.includes('features/checkout/components/billing-address-form/')
    );
    expect(cleanCheckoutRxjsLeaks).toHaveLength(0);

    // 2. Duplicate Asset Detector catches renamed duplicate constants & helpers with 100% precision
    const dupSymbols = new Set(completedRun.duplicates.map((d) => d.newSymbol));
    expect(dupSymbols.has('CHECKOUT_ORDER_STATES')).toBe(true);
    expect(dupSymbols.has('CHECKOUT_PAYMENT_TYPES')).toBe(true);
    expect(dupSymbols.has('CRM_ASSIGNABLE_ROLES')).toBe(true);
    expect(dupSymbols.has('PIPELINE_API_ERRORS')).toBe(true);
    expect(dupSymbols.has('formatVndCurrency')).toBe(true);
    expect(completedRun.duplicates.every((d) => d.existingAsset.isSharedLocation)).toBe(true);

    // 3. Intra-PR Consistency Drift detects mixed AI coding sessions across all 5 axes
    const metricIds = new Set(completedRun.consistencyMetrics.map((m) => m.id));
    expect(metricIds.has('di-style')).toBe(true);
    expect(metricIds.has('state-style')).toBe(true);
    expect(metricIds.has('control-flow')).toBe(true);
    expect(metricIds.has('change-detection')).toBe(true);
    expect(metricIds.has('http-layer')).toBe(true);
    expect(completedRun.consistencyMetrics.every((m) => m.driftScore > 0)).toBe(true);

    // 4. Deterministic Angular/TS/Structure AST rules catch every planted defect
    const ruleIds = new Set(completedRun.findings.map((f) => f.ruleId));
    expect(ruleIds.has('struct-scattered-constants')).toBe(true);
    expect(ruleIds.has('struct-cross-feature-import')).toBe(true);
    expect(ruleIds.has('ng-rxjs-subscribe-leak')).toBe(true);
    expect(ruleIds.has('ng-nested-subscribe')).toBe(true);
    expect(ruleIds.has('ng-missing-onpush')).toBe(true);
    expect(ruleIds.has('ng-component-direct-http')).toBe(true);
    expect(ruleIds.has('ng-template-method-call')).toBe(true);
    expect(ruleIds.has('ng-for-missing-track')).toBe(true);
    expect(ruleIds.has('ng-xss-innerhtml')).toBe(true);
    expect(ruleIds.has('ts-explicit-any-or-ignore')).toBe(true);
    expect(ruleIds.has('scss-hardcoded-hex')).toBe(true);

    // 5. Blast Radius + Real TypeScript Compiler Ground-Truth Verification
    expect(completedRun.compilerCheck?.ran).toBe(true);
    expect(completedRun.compilerCheck?.tool).toBe('tsc');
    expect(completedRun.compilerCheck?.brokenExternalCallers).toBeGreaterThanOrEqual(4);
    expect(completedRun.headCommitSha).toMatch(/^[0-9a-f]{40}$/i);

    const baseApiUnit = completedRun.units.find((u) =>
      u.files.some((f) => f.path.endsWith('base-api.service.ts'))
    );
    expect(baseApiUnit).toBeDefined();
    expect(baseApiUnit!.blastRadius.length).toBeGreaterThanOrEqual(4);
    expect(baseApiUnit!.blastRadius.some((c) => !c.inPr)).toBe(true);
    const brokenBaseApiCallers = baseApiUnit!.blastRadius.filter(
      (c) => !c.inPr && c.compilerBroken && c.compilerCode === 'TS2554'
    );
    expect(brokenBaseApiCallers.length).toBeGreaterThanOrEqual(1);
    // Compiler-broken external callers are prioritized at the top of blastRadius
    expect(baseApiUnit!.blastRadius[0]?.compilerBroken).toBe(true);
  }, 30_000);

  it('persists finding decisions in SQLite and generates a structured Vietnamese Fix Prompt', () => {
    const firstDuplicate = completedRun.findings.find((f) => f.category === 'duplicate')!;
    const firstCritical = completedRun.findings.find((f) => f.severity === 'critical')!;
    expect(firstDuplicate).toBeDefined();
    expect(firstCritical).toBeDefined();

    const updated = db.updateFindingDecision(completedRun.id, firstDuplicate.id, {
      decision: 'accepted'
    });
    expect(updated?.decision).toBe('accepted');

    db.updateFindingDecision(completedRun.id, firstCritical.id, {
      decision: 'accepted'
    });

    const reloaded = db.getRun(completedRun.id)!;
    const fixPrompt = generateFixPrompt(reloaded, {
      runId: reloaded.id,
      language: 'vi',
      includeRepoBlueprint: true
    });

    expect(fixPrompt.findingCount).toBe(2);
    expect(fixPrompt.markdown).toContain('shared/constants');
    expect(fixPrompt.markdown).toContain(firstCritical.filePath);
  });

  it('compiles a natural language Vietnamese rule heuristically into a valid ReviewRule', async () => {
    const compiled = await compileNaturalLanguageRule({
      repoPath: demoInfo.repoPath,
      naturalLanguage: 'Cấm dùng localStorage.setItem trực tiếp trong service, phải đi qua TokenStorageService',
      provider: 'heuristic'
    });

    expect(compiled.rule.id).toBeTruthy();
    expect(compiled.rule.globs.length).toBeGreaterThan(0);
    expect(['ast-regex', 'structure', 'ai-scoped']).toContain(compiled.rule.engine);
  });

  it('serves live HTTP health, repo info, run details, and demo endpoints', async () => {
    const handle = await startServer(0, db);
    try {
      // Ultra-fast /api/ping liveness endpoint (zero subprocesses)
      const pingStart = performance.now();
      const pingRes = await fetch(`${handle.url}/api/ping`);
      const pingMs = performance.now() - pingStart;
      expect(pingRes.status).toBe(200);
      const pingJson = (await pingRes.json()) as { ok: boolean; ts: number };
      expect(pingJson.ok).toBe(true);
      expect(typeof pingJson.ts).toBe('number');
      expect(pingMs).toBeLessThan(200);

      const healthRes = await fetch(`${handle.url}/api/health`);
      expect(healthRes.status).toBe(200);
      const health = (await healthRes.json()) as { platform: string; gh: { installed: boolean } };
      expect(health.platform).toBe('darwin');
      expect(health.gh.installed).toBe(true);

      const repoRes = await fetch(
        `${handle.url}/api/repo/info?repoPath=${encodeURIComponent(demoInfo.repoPath)}`
      );
      expect(repoRes.status).toBe(200);
      const repoInfo = (await repoRes.json()) as { repoName: string; prs: unknown[] };
      expect(repoInfo.repoName).toBe('demo-angular-repo');
      expect(repoInfo.prs.length).toBeGreaterThan(0);

      const runRes = await fetch(`${handle.url}/api/runs/${completedRun.id}`);
      expect(runRes.status).toBe(200);
      const fetchedRun = (await runRes.json()) as ReviewRun;
      expect(fetchedRun.id).toBe(completedRun.id);
      // Persisted run strips raw newContent to keep DB & HTTP payloads lean
      const anyNewContent = fetchedRun.units.some((u) =>
        u.files.some((f) => typeof f.newContent === 'string' && f.newContent.length > 0)
      );
      expect(anyNewContent).toBe(false);

      // Lightweight listRuns returns summary-only runs (empty heavy arrays)
      const listRes = await fetch(`${handle.url}/api/runs`);
      expect(listRes.status).toBe(200);
      const listJson = (await listRes.json()) as ReviewRun[];
      expect(listJson.length).toBeGreaterThanOrEqual(1);
      const listed = listJson.find((r) => r.id === completedRun.id)!;
      expect(listed).toBeDefined();
      expect(listed.units).toHaveLength(0);
      expect(listed.findings).toHaveLength(0);
      expect(listed.summary.countsByDecision.accepted).toBe(2);

      // Transactional batch finding update endpoint
      const batchTargets = fetchedRun.findings.filter((f) => f.decision === 'pending').slice(0, 5);
      expect(batchTargets.length).toBe(5);
      const batchRes = await fetch(`${handle.url}/api/runs/${completedRun.id}/findings/batch`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          updates: batchTargets.map((f) => ({ findingId: f.id, decision: 'dismissed' }))
        })
      });
      expect(batchRes.status).toBe(200);
      const batchJson = (await batchRes.json()) as BatchFindingUpdateResponse;
      expect(batchJson.updated).toHaveLength(5);
      expect(batchJson.summary.countsByDecision.dismissed).toBeGreaterThanOrEqual(5);

      // Code Peek file-slice endpoint + path traversal protection
      const baseApiCaller = fetchedRun.units
        .find((u) => u.files.some((f) => f.path.endsWith('base-api.service.ts')))
        ?.blastRadius.find((c) => !c.inPr);
      expect(baseApiCaller).toBeDefined();
      const sliceRes = await fetch(
        `${handle.url}/api/repo/file-slice?repoPath=${encodeURIComponent(demoInfo.repoPath)}&filePath=${encodeURIComponent(baseApiCaller!.filePath)}&line=${baseApiCaller!.line}&radius=8`
      );
      expect(sliceRes.status).toBe(200);
      const sliceJson = (await sliceRes.json()) as FileSliceResponse;
      expect(sliceJson.filePath).toBe(baseApiCaller!.filePath);
      expect(sliceJson.highlightLine).toBe(baseApiCaller!.line);
      expect(sliceJson.lines.some((l) => l.lineNumber === baseApiCaller!.line && l.isHighlight)).toBe(true);

      const traversalRes = await fetch(
        `${handle.url}/api/repo/file-slice?repoPath=${encodeURIComponent(demoInfo.repoPath)}&filePath=${encodeURIComponent('../../../../etc/passwd')}&line=1`
      );
      expect(traversalRes.status).toBe(403);

      // Manual Human Inline Comments: POST -> GET -> Fix Prompt -> DELETE
      const targetUnit = fetchedRun.units.find((u) => u.riskTier !== 'noise')!;
      const targetFile = targetUnit.files[0]!;
      const createManualRes = await fetch(`${handle.url}/api/runs/${completedRun.id}/findings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          unitId: targetUnit.id,
          filePath: targetFile.path,
          line: 12,
          severity: 'high',
          title: 'Kiểm tra lại logic phân quyền trước khi gọi API',
          message: 'Cần xác nhận role người dùng trước khi dispatch request thanh toán.',
          suggestion: 'Bổ sung guard hoặc check AuthService.hasPermission() trước khi submit.'
        })
      });
      expect(createManualRes.status).toBe(200);
      const createdManual = (await createManualRes.json()) as CreateManualFindingResponse;
      expect(createdManual.finding.id).toMatch(/^manual-/);
      expect(createdManual.finding.source).toBe('human');
      expect(createdManual.finding.decision).toBe('accepted');
      expect(createdManual.finding.ruleId).toBe('human-review');
      expect(createdManual.summary.countsByDecision.accepted).toBe(3);

      // Appears in GET /api/runs/:runId
      const afterManualRunRes = await fetch(`${handle.url}/api/runs/${completedRun.id}`);
      expect(afterManualRunRes.status).toBe(200);
      const afterManualRun = (await afterManualRunRes.json()) as ReviewRun;
      expect(
        afterManualRun.findings.some(
          (f) => f.id === createdManual.finding.id && f.source === 'human'
        )
      ).toBe(true);

      // Appears in Fix Prompt with [Reviewer] label
      const fixPromptRes = await fetch(`${handle.url}/api/runs/${completedRun.id}/fix-prompt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ language: 'vi', includeRepoBlueprint: false })
      });
      expect(fixPromptRes.status).toBe(200);
      const fixPromptJson = (await fixPromptRes.json()) as FixPromptResult;
      expect(fixPromptJson.markdown).toContain('[Reviewer]');
      expect(fixPromptJson.markdown).toContain('Kiểm tra lại logic phân quyền trước khi gọi API');

      // DELETE removes manual finding cleanly
      const deleteManualRes = await fetch(
        `${handle.url}/api/runs/${completedRun.id}/findings/${createdManual.finding.id}`,
        { method: 'DELETE' }
      );
      expect(deleteManualRes.status).toBe(200);
      const deletedManual = (await deleteManualRes.json()) as DeleteManualFindingResponse;
      expect(deletedManual.deletedId).toBe(createdManual.finding.id);
      expect(deletedManual.summary.countsByDecision.accepted).toBe(2);

      const afterDeleteRunRes = await fetch(`${handle.url}/api/runs/${completedRun.id}`);
      const afterDeleteRun = (await afterDeleteRunRes.json()) as ReviewRun;
      expect(afterDeleteRun.findings.some((f) => f.id === createdManual.finding.id)).toBe(false);

      // Lightweight SSE stream for completed run emits small run-updated payload
      const sseRes = await fetch(`${handle.url}/api/runs/${completedRun.id}/stream`);
      expect(sseRes.status).toBe(200);
      const sseText = await sseRes.text();
      expect(sseText).toContain('event: run-updated');
      expect(sseText).toContain(`"runId":"${completedRun.id}"`);
      expect(sseText).toContain('"partial":false');

      // POST /api/rules/dry-run: ReDoS guard + testbench + live PR match count
      const redosRes = await fetch(`${handle.url}/api/rules/dry-run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          repoPath: demoInfo.repoPath,
          runId: completedRun.id,
          rule: {
            id: 'test-redos',
            name: 'Unsafe ReDoS Rule',
            description: 'Catastrophic backtracking test',
            enabled: true,
            engine: 'ast-regex',
            category: 'ast',
            severity: 'high',
            globs: ['**/*.ts'],
            pattern: '(\\w+)+$',
            source: 'project'
          } satisfies ReviewRule
        })
      });
      expect(redosRes.status).toBe(200);
      const redosJson = (await redosRes.json()) as DryRunRuleResponse;
      expect(redosJson.regexSafe).toBe(false);
      expect(redosJson.regexWarning).toBeTruthy();

      const validDryRunRes = await fetch(`${handle.url}/api/rules/dry-run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          repoPath: demoInfo.repoPath,
          runId: completedRun.id,
          rule: {
            id: 'test-no-localstorage',
            name: 'Ban direct localStorage',
            description: 'Disallow localStorage.setItem in app services',
            enabled: true,
            engine: 'ast-regex',
            category: 'security',
            severity: 'high',
            globs: ['**/*.ts'],
            pattern: 'localStorage\\.setItem\\(',
            source: 'project'
          } satisfies ReviewRule,
          mustMatch: ["localStorage.setItem('auth_token', token);"],
          mustNotMatch: ["tokenStorage.save('auth_token', token);"]
        })
      });
      expect(validDryRunRes.status).toBe(200);
      const validDryRunJson = (await validDryRunRes.json()) as DryRunRuleResponse;
      expect(validDryRunJson.regexSafe).toBe(true);
      expect(validDryRunJson.testResults).toHaveLength(2);
      expect(validDryRunJson.testResults.every((r) => r.passed)).toBe(true);
      expect(validDryRunJson.prMatchCount).toBeGreaterThanOrEqual(2);
      expect(validDryRunJson.prMatches.some((m) => m.filePath.includes('crm-sync.service.ts'))).toBe(true);

      // Scoped false-positive suppression ('folder') + Undo cleanup when reverted back to 'pending'
      const fpTarget = fetchedRun.findings.find(
        (f) => f.decision === 'pending' && !batchTargets.some((b) => b.id === f.id)
      )!;
      expect(fpTarget).toBeDefined();

      const markFpRes = await fetch(
        `${handle.url}/api/runs/${completedRun.id}/findings/${encodeURIComponent(fpTarget.id)}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            decision: 'false-positive',
            suppressionScope: 'folder',
            falsePositiveReason: 'Folder exempted during Wave 2 E2E test'
          })
        }
      );
      expect(markFpRes.status).toBe(200);

      const rulesAfterFpRes = await fetch(
        `${handle.url}/api/rules?repoPath=${encodeURIComponent(demoInfo.repoPath)}`
      );
      expect(rulesAfterFpRes.status).toBe(200);
      const rulesAfterFp = (await rulesAfterFpRes.json()) as {
        rules: ReviewRule[];
        suppressions: FalsePositiveSuppression[];
        stats: Record<string, RulePrecisionStats>;
      };
      const expectedFolderPattern = `${path.posix.dirname(fpTarget.filePath)}/**`;
      expect(
        rulesAfterFp.suppressions.some(
          (s) =>
            s.ruleId === fpTarget.ruleId &&
            s.scope === 'folder' &&
            s.filePattern === expectedFolderPattern
        )
      ).toBe(true);
      expect(rulesAfterFp.stats).toBeDefined();
      expect(rulesAfterFp.stats[fpTarget.ruleId]?.falsePositives).toBeGreaterThanOrEqual(1);
      const totalAcceptedStats = Object.values(rulesAfterFp.stats).reduce(
        (sum, s) => sum + s.accepted,
        0
      );
      const totalDismissedStats = Object.values(rulesAfterFp.stats).reduce(
        (sum, s) => sum + s.dismissed,
        0
      );
      expect(totalAcceptedStats).toBeGreaterThanOrEqual(2);
      expect(totalDismissedStats).toBeGreaterThanOrEqual(5);

      // Undo false-positive back to 'pending' removes matching suppression cleanly
      const undoFpRes = await fetch(
        `${handle.url}/api/runs/${completedRun.id}/findings/${encodeURIComponent(fpTarget.id)}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ decision: 'pending' })
        }
      );
      expect(undoFpRes.status).toBe(200);

      const rulesAfterUndoRes = await fetch(
        `${handle.url}/api/rules?repoPath=${encodeURIComponent(demoInfo.repoPath)}`
      );
      const rulesAfterUndo = (await rulesAfterUndoRes.json()) as {
        suppressions: FalsePositiveSuppression[];
      };
      expect(
        rulesAfterUndo.suppressions.some(
          (s) =>
            s.ruleId === fpTarget.ruleId &&
            s.scope === 'folder' &&
            s.filePattern === expectedFolderPattern
        )
      ).toBe(false);

      // Create a persistent human comment so Round 2 Incremental Re-Review carries it over
      const carryManualRes = await fetch(`${handle.url}/api/runs/${completedRun.id}/findings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          unitId: targetUnit.id,
          filePath: targetFile.path,
          line: 15,
          severity: 'medium',
          title: 'Ghi chú carry-over qua Round 2',
          message: 'Kiểm tra xử lý error state khi API timeout.'
        })
      });
      expect(carryManualRes.status).toBe(200);

      // Second demo review computes Incremental Re-Review Delta & carries over dismissed + human comments
      const demoRes = await fetch(`${handle.url}/api/runs/demo`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider: 'ast-only' })
      });
      expect(demoRes.status).toBe(200);
      const demoStart = (await demoRes.json()) as { runId: string; repoPath: string };
      expect(demoStart.runId).toBeTruthy();
      const demoRun = await waitForCompletion(handle.pipeline, db, demoStart.runId);
      expect(demoRun.status).toBe('completed');
      expect(demoRun.previousRunId).toBe(completedRun.id);
      expect(demoRun.deltaSummary).toBeDefined();
      expect(demoRun.deltaSummary!.persisted).toBeGreaterThan(0);
      expect(demoRun.deltaSummary!.fixed).toBe(0);
      expect(demoRun.deltaSummary!.added).toBe(0);
      expect(demoRun.deltaSummary!.carriedOverDismissed).toBe(5);
      expect(demoRun.deltaSummary!.carriedOverHuman).toBeGreaterThanOrEqual(1);
      expect(demoRun.summary.countsByDecision.dismissed).toBe(5);
      expect(
        demoRun.findings.some(
          (f) =>
            f.source === 'human' &&
            f.title === 'Ghi chú carry-over qua Round 2' &&
            f.carriedOverStatus === 'unchanged'
        )
      ).toBe(true);

      // DELETE /api/runs/:runId deletes run cleanly from SQLite
      const deleteRunRes = await fetch(`${handle.url}/api/runs/${demoRun.id}`, {
        method: 'DELETE'
      });
      expect(deleteRunRes.status).toBe(200);
      const deleteRunJson = (await deleteRunRes.json()) as { deleted: boolean };
      expect(deleteRunJson.deleted).toBe(true);

      const getDeletedRes = await fetch(`${handle.url}/api/runs/${demoRun.id}`);
      expect(getDeletedRes.status).toBe(404);
      expect(db.getRun(demoRun.id)).toBeNull();
    } finally {
      await handle.close();
    }
  }, 30_000);
});
