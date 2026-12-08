import { execFileSync } from 'node:child_process';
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
  handleMcpJsonRpcRequest,
  startServer
} from '@prism/engine';
import type {
  ApplyLocalFixResponse,
  ApplySelfHealingResponse,
  ArchifyDiagramBundle,
  ArchifyExportHtmlResponse,
  ArchitectureGraph,
  BatchFindingUpdateResponse,
  CreateManualFindingResponse,
  DeleteManualFindingResponse,
  DiscoverRepoInstructionsResponse,
  DryRunRuleResponse,
  EditorsResponse,
  FalsePositiveSuppression,
  FileSliceResponse,
  FixPromptResult,
  ImportRepoRulesResponse,
  InboxResponse,
  LaunchTarget,
  McpConfigResponse,
  PrRuntimeVerificationRun,
  PrTestPlan,
  ReadingChapterId,
  ReviewRule,
  ReviewRun,
  RulePrecisionStats,
  SelfHealingReport,
  UndoLocalFixResponse,
  VisualRegressionReport,
  WorkingTreeWatchEvent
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
    // 4 pure blank-line-only dashboard components collapse into noise (format-only), yielding 41 reviewable units
    expect(completedRun.summary.logicalUnits).toBe(41);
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

    // 4b. Wave 1-2 Native ast-grep & Hygiene Analyzer rules catch every planted showcase defect
    expect(ruleIds.has('ng-effect-signal-write')).toBe(true);
    expect(ruleIds.has('hygiene-unused-export')).toBe(true);
    expect(ruleIds.has('hygiene-circular-dependency')).toBe(true);
    expect(
      completedRun.findings.some(
        (f) => f.ruleId === 'hygiene-unused-export' && f.title.includes('legacyUnusedCrmScore')
      )
    ).toBe(true);
    expect(
      completedRun.findings.some(
        (f) =>
          f.ruleId === 'hygiene-circular-dependency' &&
          (f.filePath.includes('crm-sync.service.ts') || f.filePath.includes('crm-export.service.ts'))
      )
    ).toBe(true);

    // 4c. Guided Reading Order assigns valid readingChapter & sequential 1..N readingOrder to all non-noise units
    const validChapters = new Set<ReadingChapterId>([
      'contracts',
      'core-services',
      'routing-auth',
      'ui-components',
      'config-tests'
    ]);
    const nonNoiseUnits = completedRun.units.filter((u) => u.riskTier !== 'noise');
    const noiseUnits = completedRun.units.filter((u) => u.riskTier === 'noise');
    expect(nonNoiseUnits.every((u) => u.readingChapter && validChapters.has(u.readingChapter))).toBe(
      true
    );
    const assignedOrders = nonNoiseUnits
      .map((u) => u.readingOrder)
      .filter((n): n is number => typeof n === 'number')
      .sort((a, b) => a - b);
    expect(assignedOrders).toHaveLength(nonNoiseUnits.length);
    expect(assignedOrders[0]).toBe(1);
    expect(assignedOrders[assignedOrders.length - 1]).toBe(nonNoiseUnits.length);
    expect(noiseUnits.every((u) => u.readingOrder === undefined)).toBe(true);

    // 5. Blast Radius + Real TypeScript Compiler Ground-Truth Verification + Semantic Diff Moved Blocks
    expect(completedRun.compilerCheck?.ran).toBe(true);
    expect(completedRun.compilerCheck?.tool).toBe('tsc');
    expect(completedRun.compilerCheck?.brokenExternalCallers).toBeGreaterThanOrEqual(4);
    expect(completedRun.headCommitSha).toMatch(/^[0-9a-f]{40}$/i);

    const baseApiUnit = completedRun.units.find((u) =>
      u.files.some((f) => f.path.endsWith('base-api.service.ts'))
    );
    expect(baseApiUnit).toBeDefined();
    const baseApiFile = baseApiUnit!.files.find((f) => f.path.endsWith('base-api.service.ts'));
    expect(baseApiFile?.movedBlocks).toBeDefined();
    expect(baseApiFile!.movedBlocks!.length).toBeGreaterThanOrEqual(1);
    expect(
      baseApiFile!.movedBlocks!.some((b) => b.symbolName.includes('buildQueryParams'))
    ).toBe(true);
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
    expect(['ast-grep', 'ast-regex', 'structure', 'ai-scoped']).toContain(compiled.rule.engine);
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
      expect(health.platform).toBe(process.platform);
      expect(typeof health.gh.installed).toBe('boolean');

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

      // POST /api/rules/dry-run with native Rust ast-grep rule & fixPattern
      const astGrepDryRunRes = await fetch(`${handle.url}/api/rules/dry-run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          repoPath: demoInfo.repoPath,
          runId: completedRun.id,
          rule: {
            id: 'test-ast-grep-effect-write',
            name: 'Disallowed Signal Write in effect()',
            description: 'Avoid mutating signals inside Angular effect()',
            enabled: true,
            engine: 'ast-grep',
            astGrepLanguage: 'typescript',
            category: 'ast',
            severity: 'high',
            globs: ['**/*.ts', '!**/*.spec.ts'],
            pattern: 'effect(() => { $$$BEFORE $SIG.set($VAL); $$$AFTER })',
            fixPattern: 'computed(() => $VAL)',
            source: 'project'
          } satisfies ReviewRule,
          mustMatch: ['effect(() => { this.totalCount.set(rows.length); });'],
          mustNotMatch: ['readonly totalCount = computed(() => this.rows().length);']
        })
      });
      expect(astGrepDryRunRes.status).toBe(200);
      const astGrepDryRunJson = (await astGrepDryRunRes.json()) as DryRunRuleResponse;
      expect(astGrepDryRunJson.regexSafe).toBe(true);
      expect(astGrepDryRunJson.testResults).toHaveLength(2);
      expect(astGrepDryRunJson.testResults.every((r) => r.passed)).toBe(true);
      expect(astGrepDryRunJson.prMatchCount).toBeGreaterThanOrEqual(1);

      // GET /api/rules/discover finds CLAUDE.md & REVIEW.md, and POST /api/rules/import-repo compiles without saving
      const discoverRes = await fetch(
        `${handle.url}/api/rules/discover?repoPath=${encodeURIComponent(demoInfo.repoPath)}`
      );
      expect(discoverRes.status).toBe(200);
      const discoverJson = (await discoverRes.json()) as DiscoverRepoInstructionsResponse;
      const discoveredPaths = new Set(discoverJson.files.map((f) => f.relativePath));
      expect(discoveredPaths.has('CLAUDE.md')).toBe(true);
      expect(discoveredPaths.has('REVIEW.md')).toBe(true);
      expect(discoverJson.combinedPreview.length).toBeGreaterThan(20);

      const importRepoRes = await fetch(`${handle.url}/api/rules/import-repo`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          repoPath: demoInfo.repoPath,
          provider: 'heuristic',
          save: false
        })
      });
      expect(importRepoRes.status).toBe(200);
      const importRepoJson = (await importRepoRes.json()) as ImportRepoRulesResponse;
      expect(importRepoJson.savedCount).toBe(0);
      expect(importRepoJson.importedRules.length).toBeGreaterThanOrEqual(1);
      expect(importRepoJson.importedRules.every((r) => Boolean(r.id && r.name && r.globs.length > 0))).toBe(
        true
      );

      // POST /api/launch-target -> GET /api/launch-target consumes once then returns null
      const postLaunchRes = await fetch(`${handle.url}/api/launch-target`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          repoPath: demoInfo.repoPath,
          workingTreeMode: 'all'
        })
      });
      expect(postLaunchRes.status).toBe(200);
      const postLaunchJson = (await postLaunchRes.json()) as { ok: boolean; target: LaunchTarget };
      expect(postLaunchJson.ok).toBe(true);
      expect(postLaunchJson.target.repoPath).toBe(demoInfo.repoPath);
      expect(postLaunchJson.target.workingTreeMode).toBe('all');
      expect(postLaunchJson.target.createdAt).toBeTruthy();

      const getLaunchFirst = await fetch(`${handle.url}/api/launch-target`);
      expect(getLaunchFirst.status).toBe(200);
      const launchTargetFirst = (await getLaunchFirst.json()) as LaunchTarget | null;
      expect(launchTargetFirst).not.toBeNull();
      expect(launchTargetFirst!.repoPath).toBe(demoInfo.repoPath);
      expect(launchTargetFirst!.workingTreeMode).toBe('all');

      const getLaunchSecond = await fetch(`${handle.url}/api/launch-target`);
      expect(getLaunchSecond.status).toBe(200);
      const launchTargetSecond = (await getLaunchSecond.json()) as LaunchTarget | null;
      expect(launchTargetSecond).toBeNull();

      // GET /api/inbox returns a valid InboxResponse
      const inboxRes = await fetch(
        `${handle.url}/api/inbox?repoPaths=${encodeURIComponent(demoInfo.repoPath)}`
      );
      expect(inboxRes.status).toBe(200);
      const inboxJson = (await inboxRes.json()) as InboxResponse;
      expect(Array.isArray(inboxJson.items)).toBe(true);
      expect(typeof inboxJson.fetchedAt).toBe('string');
      expect(typeof inboxJson.ghAuthenticated).toBe('boolean');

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

  it('reviews uncommitted modified and untracked files via workingTreeMode: all in an isolated temp git repo', async () => {
    const tempRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'prism-wt-test-'));
    try {
      const git = (args: string[]) =>
        execFileSync('git', args, {
          cwd: tempRepo,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe']
        });

      git(['init', '-b', 'main']);
      git(['config', 'user.name', 'Test Dev']);
      git(['config', 'user.email', 'dev@test.local']);

      fs.mkdirSync(path.join(tempRepo, 'src/app/features/orders'), { recursive: true });
      fs.writeFileSync(
        path.join(tempRepo, 'src/app/features/orders/order-list.component.ts'),
        `import { ChangeDetectionStrategy, Component, signal } from '@angular/core';

@Component({
  selector: 'app-order-list',
  standalone: true,
  template: '<div>{{ count() }}</div>',
  changeDetection: ChangeDetectionStrategy.OnPush
})
export class OrderListComponent {
  readonly count = signal(0);
}
`,
        'utf8'
      );
      git(['add', '-A']);
      git(['commit', '--no-verify', '-m', 'chore: init']);

      // 1. Uncommitted modification with explicit any & console.log
      fs.writeFileSync(
        path.join(tempRepo, 'src/app/features/orders/order-list.component.ts'),
        `import { ChangeDetectionStrategy, Component, effect, signal } from '@angular/core';

@Component({
  selector: 'app-order-list',
  standalone: true,
  template: '<div>{{ count() }}</div>',
  changeDetection: ChangeDetectionStrategy.OnPush
})
export class OrderListComponent {
  readonly count = signal(0);
  rawPayload: any = null;

  sync(): void {
    effect(() => { this.count.set(42); });
    console.log('working tree debug', this.rawPayload);
  }
}
`,
        'utf8'
      );

      // 2. Untracked new helper file with orphan export
      fs.writeFileSync(
        path.join(tempRepo, 'src/app/features/orders/untracked-helper.ts'),
        `export function unusedWorkingTreeHelper(val: number): number {
  return val + 1;
}
`,
        'utf8'
      );

      const { runId } = await pipeline.startReview({
        repoPath: tempRepo,
        workingTreeMode: 'all',
        provider: 'ast-only'
      });

      const wtRun = await waitForCompletion(pipeline, db, runId);
      expect(wtRun.status).toBe('completed');
      expect(wtRun.pr.source).toBe('working-tree');
      expect(wtRun.pr.id).toBe('working-tree-all');
      expect(wtRun.githubComments).toBeUndefined();

      const allPaths = new Set(wtRun.units.flatMap((u) => u.files.map((f) => f.path)));
      expect(allPaths.has('src/app/features/orders/order-list.component.ts')).toBe(true);
      expect(allPaths.has('src/app/features/orders/untracked-helper.ts')).toBe(true);

      const wtRuleIds = new Set(wtRun.findings.map((f) => f.ruleId));
      expect(wtRuleIds.has('ng-effect-signal-write')).toBe(true);
      expect(wtRuleIds.has('ts-explicit-any-or-ignore')).toBe(true);
      expect(wtRuleIds.has('hygiene-unused-export')).toBe(true);
    } finally {
      fs.rmSync(tempRepo, { recursive: true, force: true });
    }
  }, 30_000);

  it('serves WOW features (Architecture Graph, Apply Local Fix + Safe Undo, Editors Detection, Live Watch Working Tree SSE) over HTTP', async () => {
    const handle = await startServer(0, db);
    try {
      // 1. WOW #2 — Architecture Graph
      const graphRes = await fetch(`${handle.url}/api/runs/${completedRun.id}/architecture-graph`);
      expect(graphRes.status).toBe(200);
      const graph = (await graphRes.json()) as ArchitectureGraph;
      expect(graph.nodes.length).toBeGreaterThan(5);
      expect(graph.nodes.some((n) => n.isExternal)).toBe(true);
      expect(graph.edges.some((e) => e.kind === 'blast-radius')).toBe(true);
      expect(graph.mermaid.startsWith('flowchart LR')).toBe(true);
      expect(graph.stats.totalNodes).toBe(graph.nodes.length);
      expect(graph.stats.prNodeCount + graph.stats.externalImpactCount).toBe(graph.nodes.length);
      expect(graph.stats.externalImpactCount).toBeGreaterThan(0);
      expect(graph.stats.blastRadiusEdgeCount).toBeGreaterThan(0);
      expect(
        graph.stats.importEdgeCount +
          graph.stats.circularEdgeCount +
          graph.stats.blastRadiusEdgeCount +
          graph.stats.crossFeatureEdgeCount
      ).toBe(graph.edges.length);

      // 2. WOW #1 — Apply Local Fix + Safe Undo (byte-for-byte restore)
      const latestRunRes = await fetch(`${handle.url}/api/runs/${completedRun.id}`);
      expect(latestRunRes.status).toBe(200);
      const latestRun = (await latestRunRes.json()) as ReviewRun;

      const fixableFinding =
        latestRun.findings.find(
          (f) =>
            f.githubSuggestion !== undefined &&
            fs.existsSync(path.resolve(demoInfo.repoPath, f.filePath))
        ) ??
        latestRun.findings.find(
          (f) =>
            Boolean((f as { suggestedCode?: string }).suggestedCode || (f.suggestion && /```[\s\S]+?```/.test(f.suggestion))) &&
            fs.existsSync(path.resolve(demoInfo.repoPath, f.filePath))
        );
      expect(fixableFinding).toBeDefined();

      const targetAbsPath = path.resolve(demoInfo.repoPath, fixableFinding!.filePath);
      const originalContent = fs.readFileSync(targetAbsPath, 'utf8');

      try {
        const applyRes = await fetch(
          `${handle.url}/api/runs/${completedRun.id}/findings/${encodeURIComponent(fixableFinding!.id)}/apply-fix`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ markAccepted: true })
          }
        );
        expect(applyRes.status).toBe(200);
        const applyJson = (await applyRes.json()) as ApplyLocalFixResponse;
        expect(applyJson.patch.patchId).toBeTruthy();
        expect(applyJson.patch.canUndo).toBe(true);
        expect(applyJson.patch.findingId).toBe(fixableFinding!.id);
        expect(applyJson.finding?.decision).toBe('accepted');
        expect(applyJson.summary).toBeDefined();

        const patchedContent = fs.readFileSync(targetAbsPath, 'utf8');
        expect(patchedContent).not.toBe(originalContent);

        const undoRes = await fetch(
          `${handle.url}/api/local-patches/${encodeURIComponent(applyJson.patch.patchId)}/undo`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({})
          }
        );
        expect(undoRes.status).toBe(200);
        const undoJson = (await undoRes.json()) as UndoLocalFixResponse;
        expect(undoJson.restored).toBe(true);
        expect(undoJson.patchId).toBe(applyJson.patch.patchId);

        const restoredContent = fs.readFileSync(targetAbsPath, 'utf8');
        expect(restoredContent).toBe(originalContent);
      } finally {
        const currentOnDisk = fs.readFileSync(targetAbsPath, 'utf8');
        if (currentOnDisk !== originalContent) {
          fs.writeFileSync(targetAbsPath, originalContent, 'utf8');
        }
      }

      // 3. WOW #3a — Editors Detection + Open-in-Editor Path Traversal Guard
      const editorsRes = await fetch(`${handle.url}/api/editors`);
      expect(editorsRes.status).toBe(200);
      const editorsJson = (await editorsRes.json()) as EditorsResponse;
      expect(Array.isArray(editorsJson.editors)).toBe(true);
      const defaultEntry = editorsJson.editors.find((e) => e.id === 'default');
      expect(defaultEntry).toBeDefined();
      expect(defaultEntry!.installed).toBe(true);
      expect(editorsJson.editors.some((e) => e.id === editorsJson.defaultEditor)).toBe(true);

      const badOpenRes = await fetch(`${handle.url}/api/open-in-editor`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          repoPath: demoInfo.repoPath,
          filePath: '../../etc/passwd',
          line: 1
        })
      });
      expect(badOpenRes.status).toBe(400);

      // 4. WOW #3b — Live Watch Working Tree SSE (receives 'ready' event and aborts cleanly)
      const controller = new AbortController();
      const abortTimer = setTimeout(() => controller.abort(), 10_000);
      abortTimer.unref();
      let readyEvent: WorkingTreeWatchEvent | null = null;
      let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;

      try {
        const watchRes = await fetch(
          `${handle.url}/api/watch/working-tree?repoPath=${encodeURIComponent(demoInfo.repoPath)}`,
          { signal: controller.signal }
        );
        expect(watchRes.status).toBe(200);
        expect(watchRes.headers.get('content-type')).toContain('text/event-stream');
        expect(watchRes.body).not.toBeNull();

        reader = watchRes.body!.getReader();
        const decoder = new TextDecoder();
        let buffer = '';

        while (!readyEvent) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });

          const frames = buffer.split('\n\n');
          buffer = frames.pop() ?? '';

          for (const frame of frames) {
            const lines = frame.split('\n');
            let eventName = '';
            let dataPayload = '';
            for (const line of lines) {
              if (line.startsWith('event:')) {
                eventName = line.slice('event:'.length).trim();
              } else if (line.startsWith('data:')) {
                dataPayload += line.slice('data:'.length).trim();
              }
            }
            if (eventName === 'ready' && dataPayload) {
              readyEvent = JSON.parse(dataPayload) as WorkingTreeWatchEvent;
              break;
            }
          }
        }
      } finally {
        clearTimeout(abortTimer);
        if (reader) {
          await reader.cancel().catch(() => {});
        }
        controller.abort();
      }

      expect(readyEvent).not.toBeNull();
      expect(readyEvent!.type).toBe('ready');
      expect(typeof readyEvent!.fingerprint).toBe('string');
      expect(readyEvent!.fingerprint.length).toBeGreaterThan(0);
      expect(readyEvent!.workingTree).toBeDefined();
      expect(typeof readyEvent!.workingTree.hasChanges).toBe('boolean');
      expect(typeof readyEvent!.workingTree.totalFiles).toBe('number');
    } finally {
      await handle.close();
    }
  }, 30_000);

  it('serves Triple Power Suites (Archify Pro, Local TestSprite + MCP Server, Autify Self-Healing & Pixelmatch Visual Diff) E2E', async () => {
    const handle = await startServer(0, db);
    try {
      // 1. Archify Pro — Multi-Diagram Bundle & Standalone Interactive HTML Export
      const archifyRes = await fetch(`${handle.url}/api/runs/${completedRun.id}/archify`);
      expect(archifyRes.status).toBe(200);
      const archify = (await archifyRes.json()) as ArchifyDiagramBundle;
      expect(archify.runId).toBe(completedRun.id);
      expect(archify.architecture.nodes.length).toBeGreaterThan(0);
      expect(archify.sequence.participants.length).toBeGreaterThanOrEqual(3);
      expect(archify.sequence.steps.length).toBeGreaterThanOrEqual(3);
      expect(archify.beforeAfter.items.length).toBeGreaterThanOrEqual(5);
      expect(archify.validation.score).toBeGreaterThan(0);

      const archifyExportRes = await fetch(
        `${handle.url}/api/runs/${completedRun.id}/archify/export-html`
      );
      expect(archifyExportRes.status).toBe(200);
      const archifyExport = (await archifyExportRes.json()) as ArchifyExportHtmlResponse;
      expect(archifyExport.html).toContain('<!DOCTYPE html>');
      expect(archifyExport.sizeBytes).toBeGreaterThan(10_000);
      expect(archifyExport.filename.endsWith('.html')).toBe(true);

      // 2. Local TestSprite — PR Test Plan + Real Headless Chromium Verification (Sandbox Mode)
      const testPlanRes = await fetch(`${handle.url}/api/runs/${completedRun.id}/test-plan`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({})
      });
      expect(testPlanRes.status).toBe(200);
      const testPlan = (await testPlanRes.json()) as PrTestPlan;
      expect(testPlan.runId).toBe(completedRun.id);
      expect(testPlan.detectedRoutes.length).toBeGreaterThanOrEqual(1);
      expect(testPlan.testCases.length).toBeGreaterThanOrEqual(3);
      expect(testPlan.fullPlaywrightSpec.trim().length).toBeGreaterThan(0);

      const verifyRes = await fetch(`${handle.url}/api/runs/${completedRun.id}/verify-runtime`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          testCaseIds: testPlan.testCases.slice(0, 2).map((tc) => tc.id),
          enableSelfHealing: true
        })
      });
      expect(verifyRes.status).toBe(200);
      const verifyRun = (await verifyRes.json()) as PrRuntimeVerificationRun;
      expect(verifyRun.browserInfo.mode).toBe('chromium-sandbox');
      expect(verifyRun.totals.total).toBeGreaterThanOrEqual(1);
      expect(verifyRun.results.length).toBeGreaterThanOrEqual(1);
      expect(verifyRun.results[0]?.finalScreenshotDataUrl?.startsWith('data:image/png;base64,')).toBe(
        true
      );
      expect(verifyRun.agentFeedbackPrompt.trim().length).toBeGreaterThan(0);

      // 3. PrismReview MCP Server — Config Endpoint + JSON-RPC 2.0 initialize & tools/list
      const mcpConfigRes = await fetch(`${handle.url}/api/mcp/config`);
      expect(mcpConfigRes.status).toBe(200);
      const mcpConfig = (await mcpConfigRes.json()) as McpConfigResponse;
      expect(mcpConfig.tools).toHaveLength(9);
      expect(mcpConfig.claudeCodeJson.trim().length).toBeGreaterThan(0);
      expect(mcpConfig.cursorJson.trim().length).toBeGreaterThan(0);
      expect(mcpConfig.codexToml.trim().length).toBeGreaterThan(0);

      const initResp = (await handleMcpJsonRpcRequest({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {}
      })) as {
        jsonrpc: string;
        id: number;
        result?: { protocolVersion?: string; serverInfo?: { name?: string } };
      };
      expect(initResp.jsonrpc).toBe('2.0');
      expect(initResp.id).toBe(1);
      expect(initResp.result?.protocolVersion).toBeTruthy();
      expect(initResp.result?.serverInfo?.name).toBe('prism-review');

      const toolsListResp = (await handleMcpJsonRpcRequest({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/list',
        params: {}
      })) as {
        jsonrpc: string;
        id: number;
        result?: { tools?: Array<{ name: string }> };
      };
      expect(toolsListResp.jsonrpc).toBe('2.0');
      expect(toolsListResp.id).toBe(2);
      expect(toolsListResp.result?.tools).toHaveLength(9);

      // 4. Autify Self-Healing — Detect Broken Selectors in e2e/checkout.e2e.spec.ts + Atomic Patch & Safe Undo
      const selfHealRes = await fetch(`${handle.url}/api/runs/${completedRun.id}/self-healing`);
      expect(selfHealRes.status).toBe(200);
      const selfHealReport = (await selfHealRes.json()) as SelfHealingReport;
      expect(selfHealReport.proposals.length).toBeGreaterThanOrEqual(1);
      const checkoutProposal = selfHealReport.proposals.find(
        (p) => p.specFilePath === 'e2e/checkout.e2e.spec.ts'
      );
      expect(checkoutProposal).toBeDefined();

      const specAbsPath = path.resolve(demoInfo.repoPath, checkoutProposal!.specFilePath);
      const originalSpecContent = fs.readFileSync(specAbsPath, 'utf8');
      let appliedPatchId: string | null = null;

      try {
        const applyHealRes = await fetch(
          `${handle.url}/api/runs/${completedRun.id}/self-healing/apply`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ proposal: checkoutProposal })
          }
        );
        expect(applyHealRes.status).toBe(200);
        const applyHealJson = (await applyHealRes.json()) as ApplySelfHealingResponse;
        expect(applyHealJson.proposalId).toBe(checkoutProposal!.id);
        expect(applyHealJson.patch.patchId).toBeTruthy();
        expect(applyHealJson.patch.canUndo).toBe(true);
        appliedPatchId = applyHealJson.patch.patchId;

        const patchedSpecContent = fs.readFileSync(specAbsPath, 'utf8');
        expect(patchedSpecContent).toContain(checkoutProposal!.healedSelector);
        expect(patchedSpecContent).not.toBe(originalSpecContent);

        const undoHealRes = await fetch(
          `${handle.url}/api/local-patches/${encodeURIComponent(appliedPatchId)}/undo`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({})
          }
        );
        expect(undoHealRes.status).toBe(200);
        const undoHealJson = (await undoHealRes.json()) as UndoLocalFixResponse;
        expect(undoHealJson.restored).toBe(true);
        expect(undoHealJson.patchId).toBe(appliedPatchId);
        appliedPatchId = null;

        const restoredSpecContent = fs.readFileSync(specAbsPath, 'utf8');
        expect(restoredSpecContent).toBe(originalSpecContent);
      } finally {
        if (appliedPatchId) {
          await fetch(
            `${handle.url}/api/local-patches/${encodeURIComponent(appliedPatchId)}/undo`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ force: true })
            }
          ).catch(() => {});
        }
        const currentOnDisk = fs.readFileSync(specAbsPath, 'utf8');
        if (currentOnDisk !== originalSpecContent) {
          fs.writeFileSync(specAbsPath, originalSpecContent, 'utf8');
        }
      }

      // 5. Autify Visual Regression — Real Headless Chromium + Pixelmatch
      const visualDiffRes = await fetch(`${handle.url}/api/runs/${completedRun.id}/visual-diff`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ theme: 'dark' })
      });
      expect(visualDiffRes.status).toBe(200);
      const visualDiff = (await visualDiffRes.json()) as VisualRegressionReport;
      expect(visualDiff.entries.length).toBeGreaterThanOrEqual(1);
      const firstEntry = visualDiff.entries[0]!;
      expect(firstEntry.beforeDataUrl.startsWith('data:image/png;base64,')).toBe(true);
      expect(firstEntry.afterDataUrl.startsWith('data:image/png;base64,')).toBe(true);
      expect(firstEntry.diffDataUrl.startsWith('data:image/png;base64,')).toBe(true);
      expect(typeof firstEntry.diffPercent).toBe('number');
      expect(firstEntry.diffPercent).toBeGreaterThanOrEqual(0);
    } finally {
      await handle.close();
    }
  }, 45_000);
});
