import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_REVIEW_RULES,
  type AngularUnit,
  type Finding,
  type RepoDNA,
  type ReviewRun,
} from '@prism/shared';
import {
  PrismDatabase,
  analyzePrSelfHealing,
  applyFindingFixToLocalFile,
  buildArchifyBundle,
  buildArchitectureGraph,
  clearLocalPatchesForTests,
  ensureWritableTmpDir,
  generatePrTestPlan,
  parseUnifiedDiff,
  runAngularAstRules,
  startServer,
  undoLocalPatch,
} from '../index.js';
import {
  buildBudgetAlerts,
  createDefaultAiBudgetSettings,
  resolveModelRates,
} from '../ai/pricing.js';

function makeMinimalRun(overrides: Partial<ReviewRun> = {}): ReviewRun {
  const now = new Date().toISOString();
  const id = overrides.id ?? `run-reg-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`;
  return {
    id,
    repoPath: overrides.repoPath ?? '/tmp/mock-repo',
    repoName: overrides.repoName ?? 'mock-repo',
    pr: overrides.pr ?? {
      id: `pr-${id}`,
      source: 'local-branch',
      title: 'Regression PR',
      author: 'dev',
      baseRef: 'main',
      headRef: 'feat/regression',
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
      healthScore: 95,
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
    id: overrides.id ?? 'f-1',
    runId: overrides.runId ?? 'run-1',
    unitId: overrides.unitId ?? 'u-1',
    ruleId: overrides.ruleId ?? 'ts-explicit-any-or-ignore',
    ruleName: overrides.ruleName ?? 'Tránh dùng any',
    category: overrides.category ?? 'ast',
    severity: overrides.severity ?? 'high',
    source: overrides.source ?? 'ast-100',
    title: overrides.title ?? 'Explicit any',
    message: overrides.message ?? 'Avoid explicit any',
    filePath: overrides.filePath ?? 'src/app/sample.ts',
    line: overrides.line ?? 3,
    side: overrides.side ?? 'RIGHT',
    decision: overrides.decision ?? 'pending',
    verified: overrides.verified ?? true,
    confidence: overrides.confidence ?? 1,
    ...overrides,
  };
}

describe('PrismReview Audit Regression Suite (P0/P1)', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    clearLocalPatchesForTests();
    for (const dir of tempDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('S1-C1-02 / S1-C8-07: blocks untrusted CORS origins with HTTP 403 and rejects malformed JSON with 400', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'prism-reg-srv-'));
    tempDirs.push(tmp);
    const db = new PrismDatabase(path.join(tmp, 'test.db'));
    const handle = await startServer(0, db);

    try {
      // Untrusted Origin must be rejected with 403 and NEVER receive ACAO: *
      const evilRes = await fetch(`${handle.url}/api/ping`, {
        headers: { Origin: 'https://evil.example.com' },
      });
      expect(evilRes.status).toBe(403);
      expect(evilRes.headers.get('access-control-allow-origin')).not.toBe('*');
      expect(evilRes.headers.get('access-control-allow-origin')).toBeNull();

      // Trusted localhost Origin is accepted and echoed explicitly (not wildcard)
      const okRes = await fetch(`${handle.url}/api/ping`, {
        headers: { Origin: 'http://localhost:1420' },
      });
      expect(okRes.status).toBe(200);
      expect(okRes.headers.get('access-control-allow-origin')).toBe('http://localhost:1420');

      // Malformed JSON body must return 400, not 500
      const badJsonRes = await fetch(`${handle.url}/api/runs/start`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'http://localhost:1420',
        },
        body: '{invalid-json',
      });
      expect(badJsonRes.status).toBe(400);

      // /api/repo/file-slice must block symlink escape and .git/config with 403
      const repoDir = path.join(tmp, 'repo');
      const outsideSecret = path.join(tmp, 'secret.txt');
      await fs.mkdir(path.join(repoDir, '.git'), { recursive: true });
      await fs.writeFile(path.join(repoDir, '.git', 'config'), '[core]\n\trepositoryformatversion = 0\n', 'utf8');
      await fs.writeFile(outsideSecret, 'TOP_SECRET=1\n', 'utf8');
      await fs.symlink(outsideSecret, path.join(repoDir, 'escape-link.ts'));

      const symlinkRes = await fetch(
        `${handle.url}/api/repo/file-slice?repoPath=${encodeURIComponent(repoDir)}&filePath=escape-link.ts&line=1`,
        { headers: { Origin: 'http://localhost:1420' } },
      );
      expect(symlinkRes.status).toBe(403);

      const gitConfigRes = await fetch(
        `${handle.url}/api/repo/file-slice?repoPath=${encodeURIComponent(repoDir)}&filePath=.git/config&line=1`,
        { headers: { Origin: 'http://localhost:1420' } },
      );
      expect(gitConfigRes.status).toBe(403);
    } finally {
      await handle.close();
      db.close();
    }
  });

  it('S1-C1-01 / S1-C3-02: db.saveRun preserves existing user finding decisions and notes across re-saves', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'prism-reg-db-'));
    tempDirs.push(tmp);
    const db = new PrismDatabase(path.join(tmp, 'test.db'));

    try {
      const f1 = makeFinding({ id: 'f-keep-1', runId: 'run-preserve-1' });
      const run = makeMinimalRun({ id: 'run-preserve-1', findings: [f1] });
      db.saveRun(run);

      // User accepts finding and adds an edited message
      db.updateFindingDecision('run-preserve-1', 'f-keep-1', {
        decision: 'accepted',
        editedMessage: 'Confirmed critical bug',
      });

      // Simulate Live Review / Single-Unit AI re-save where incoming finding payload has decision: 'pending'
      const refreshedRun = makeMinimalRun({
        id: 'run-preserve-1',
        findings: [makeFinding({ id: 'f-keep-1', runId: 'run-preserve-1', decision: 'pending' })],
      });
      db.saveRun(refreshedRun);

      const loaded = db.getRun('run-preserve-1');
      expect(loaded).not.toBeNull();
      const loadedFinding = loaded!.findings.find((f) => f.id === 'f-keep-1');
      expect(loadedFinding?.decision).toBe('accepted');
      expect(loadedFinding?.editedMessage).toBe('Confirmed critical bug');
    } finally {
      db.close();
    }
  });

  it('S2-C5-NEW-01 / S1-C5-01 / S1-C5-06 / S1-C5-08: prevents file-level TS bleed, detects 3-node cycles, ignores import type cycles, fixes HTML RISK_ORDER', () => {
    const fileA = parseUnifiedDiff([
      'diff --git a/src/app/core/base-api.service.ts b/src/app/core/base-api.service.ts',
      '--- a/src/app/core/base-api.service.ts',
      '+++ b/src/app/core/base-api.service.ts',
      '@@ -1,2 +1,3 @@',
      '+import { ServiceB } from "./service-b";',
      '+export class BaseApiService { getPaged(a: string, b: number) {} }',
    ].join('\n'))[0];

    const fileB = parseUnifiedDiff([
      'diff --git a/src/app/core/service-b.ts b/src/app/core/service-b.ts',
      '--- a/src/app/core/service-b.ts',
      '+++ b/src/app/core/service-b.ts',
      '@@ -1,2 +1,3 @@',
      '+import { ServiceC } from "./service-c";',
      '+export class ServiceB {}',
    ].join('\n'))[0];

    const fileC = parseUnifiedDiff([
      'diff --git a/src/app/core/service-c.ts b/src/app/core/service-c.ts',
      '--- a/src/app/core/service-c.ts',
      '+++ b/src/app/core/service-c.ts',
      '@@ -1,2 +1,3 @@',
      '+import { BaseApiService } from "./base-api.service";',
      '+export class ServiceC {}',
    ].join('\n'))[0];

    const fileConst = parseUnifiedDiff([
      'diff --git a/src/app/shared/constants/order.constants.ts b/src/app/shared/constants/order.constants.ts',
      '--- a/src/app/shared/constants/order.constants.ts',
      '+++ b/src/app/shared/constants/order.constants.ts',
      '@@ -1,2 +1,3 @@',
      '+import type { TypeOnlyPeer } from "./type-peer";',
      '+export const ORDER_CONST = 1;',
    ].join('\n'))[0];

    const fileTypePeer = parseUnifiedDiff([
      'diff --git a/src/app/shared/constants/type-peer.ts b/src/app/shared/constants/type-peer.ts',
      '--- a/src/app/shared/constants/type-peer.ts',
      '+++ b/src/app/shared/constants/type-peer.ts',
      '@@ -1,2 +1,3 @@',
      '+import type { ORDER_CONST } from "./order.constants";',
      '+export interface TypeOnlyPeer { id: string; }',
    ].join('\n'))[0];

    const makeUnit = (
      id: string,
      name: string,
      file: typeof fileA,
      blastRadius: AngularUnit['blastRadius'] = [],
    ): AngularUnit => ({
      id,
      name,
      kind: 'service',
      basePath: file.path,
      featureCluster: 'core',
      files: [file],
      riskScore: 70,
      riskTier: 'high',
      riskReasons: [],
      blastRadius,
      findingCounts: { duplicate: 0, structure: 0, consistency: 0, ast: 0, ai: 0, total: 0 },
      totalAdditions: file.additions,
      totalDeletions: file.deletions,
    });

    const units: AngularUnit[] = [
      makeUnit('u-base', 'BaseApiService', fileA, [
        {
          filePath: 'src/app/features/invoices/invoice-list.component.ts',
          line: 42,
          symbol: 'getPaged',
          snippet: 'this.api.getPaged(url)',
          inPr: false,
          compilerBroken: true,
          compilerCode: 'TS2554',
          compilerMessage: 'Expected 2 arguments, but got 1.',
        },
      ]),
      makeUnit('u-b', 'ServiceB', fileB),
      makeUnit('u-c', 'ServiceC', fileC),
      makeUnit('u-const', 'order.constants.ts', fileConst, [
        {
          filePath: 'src/app/features/invoices/invoice-list.component.ts',
          line: 5,
          symbol: 'ORDER_CONST',
          snippet: 'import { ORDER_CONST } from ...',
          inPr: false,
          compilerBroken: false,
        },
      ]),
      makeUnit('u-type', 'type-peer.ts', fileTypePeer),
    ];

    const runForGraph = makeMinimalRun({ units });
    const graph = buildArchitectureGraph(runForGraph);

    // Mathematical stats invariants required by integration contract
    expect(graph.stats.prNodeCount + graph.stats.externalImpactCount).toBe(graph.nodes.length);
    expect(
      graph.stats.importEdgeCount +
        graph.stats.circularEdgeCount +
        graph.stats.blastRadiusEdgeCount +
        graph.stats.crossFeatureEdgeCount,
    ).toBe(graph.edges.length);

    // S2-C5-NEW-01: order.constants.ts must NOT inherit TS2554 from invoice-list.component.ts!
    const baseNode = graph.nodes.find((n) => n.unitId === 'u-base');
    const constNode = graph.nodes.find((n) => n.unitId === 'u-const');
    expect(baseNode?.compilerErrorCount).toBe(1);
    expect(constNode?.compilerErrorCount).toBe(0);

    const constBlastEdge = graph.edges.find(
      (e) => e.kind === 'blast-radius' && e.source === constNode?.id,
    );
    expect(constBlastEdge?.diagnosticCode).toBeUndefined();

    const baseBlastEdge = graph.edges.find(
      (e) => e.kind === 'blast-radius' && e.source === baseNode?.id,
    );
    expect(baseBlastEdge?.diagnosticCode).toBe('TS2554');

    // S1-C5-01 & S1-C5-06: 3-node runtime cycle detected; type-only cycle ignored!
    const extStats = graph.stats as typeof graph.stats & { circularCycleCount?: number };
    expect(extStats.circularCycleCount).toBe(1);
    expect(graph.stats.circularEdgeCount).toBe(3);
    expect(constNode?.hasCircular).toBe(false);

    const run = makeMinimalRun({ units, architectureGraph: graph });
    const bundle = buildArchifyBundle(run);
    expect(bundle.architecture.nodes.length).toBeGreaterThan(0);
  });

  it('maps qualified Java imports without turning type relationships into runtime cycles', () => {
    const javaUnit = (name: string, path: string, source: string): AngularUnit => ({
      id: path,
      name,
      kind: 'standalone',
      basePath: path,
      readingChapter: 'config-tests',
      featureCluster: 'backend',
      files: [{
        ...parseUnifiedDiff([
          `diff --git a/${path} b/${path}`,
          `--- a/${path}`,
          `+++ b/${path}`,
          '@@ -1 +1 @@',
          '-// previous',
          '+// changed',
        ].join('\n'))[0],
        newContent: source,
      }],
      riskScore: 30,
      riskTier: 'medium',
      riskReasons: [],
      blastRadius: [],
      findingCounts: { duplicate: 0, structure: 0, consistency: 0, ast: 0, ai: 0, total: 0 },
      totalAdditions: 1,
      totalDeletions: 1,
    });
    const units = [
      javaUnit('OrdersController.java', 'src/main/java/app/web/OrdersController.java',
        'package app.web;\n/* import app.util.Helper; */\nimport app.logic.OrdersService;\nclass OrdersController {}'),
      javaUnit('OrdersService.java', 'src/main/java/app/logic/OrdersService.java',
        'package app.logic;\nimport app.web.OrdersController;\nimport static app.dao.OrdersDao.query;\nclass OrdersService {}'),
      javaUnit('OrdersDao.java', 'src/main/java/app/dao/OrdersDao.java',
        'package app.dao;\ninterface OrdersDao {}'),
      javaUnit('Helper.java', 'src/main/java/app/util/Helper.java',
        'package app.util;\nclass Helper {}'),
      javaUnit('OrdersService.java', 'src/main/java/different/OrdersService.java',
        'package different;\nclass OrdersService {}'),
      javaUnit('OrdersControllerTest.java', 'src/test/java/app/web/OrdersControllerTest.java',
        'package app.web;\nimport app.logic.OrdersService;\nclass OrdersControllerTest {}'),
    ];
    const graph = buildArchitectureGraph(makeMinimalRun({ units }));
    const nodes = new Map(graph.nodes.map(node => [node.id, node]));
    expect(graph.nodes.find(node => node.filePath === units[0].basePath)).toMatchObject({ lane: 'routing-auth', stackLayer: 'java' });
    expect(graph.nodes.find(node => node.filePath === units[2].basePath)).toMatchObject({ lane: 'core-services', stackLayer: 'java' });
    expect(graph.edges.map(edge => [edge.kind, nodes.get(edge.source)?.filePath, nodes.get(edge.target)?.filePath]))
      .toEqual(expect.arrayContaining([
        ['import', units[0].basePath, units[1].basePath],
        ['import', units[1].basePath, units[0].basePath],
        ['import', units[1].basePath, units[2].basePath],
      ]));
    expect(graph.edges).toHaveLength(3);
    expect(graph.stats.circularEdgeCount).toBe(0);
  });


  it('S1-C4-02: ng-xss-innerhtml catches non-sanitizing pipes while allowing safeHtml pipe', () => {
    const rawDiff = [
      'diff --git a/src/app/features/xss/xss.component.html b/src/app/features/xss/xss.component.html',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/src/app/features/xss/xss.component.html',
      '@@ -0,0 +1,4 @@',
      '+<div [innerHTML]="content | async"></div>',
      '+<div [innerHTML]="content | unsafePipe"></div>',
      '+<div [innerHTML]="content | safeHtml"></div>',
      '+<div [innerHTML]="domSanitizer.bypassSecurityTrustHtml(content)"></div>',
    ].join('\n');

    const emptyDna: RepoDNA = {
      repoPath: '/tmp/mock',
      repoName: 'mock',
      scannedAt: new Date().toISOString(),
      totalFilesScanned: 1,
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
    const files = parseUnifiedDiff(rawDiff);
    const unitByFile = new Map(files.map((f) => [f.path, 'u-xss']));
    const findings = runAngularAstRules(files, DEFAULT_REVIEW_RULES, emptyDna, 'run-xss', unitByFile);
    const xssLines = findings.filter((f) => f.ruleId === 'ng-xss-innerhtml').map((f) => f.line);

    expect(xssLines).toContain(1); // | async is NOT a sanitizer
    expect(xssLines).toContain(2); // | unsafePipe is NOT a sanitizer
    expect(xssLines).not.toContain(3); // | safeHtml IS a sanitizer
  });

  it('S1-C2-06 / S2-C2-NEW-04: does not classify moved guard statement as noise and unquotes git UTF-8 paths', () => {
    const guardMoveDiff = [
      'diff --git a/src/app/auth/guard.ts b/src/app/auth/guard.ts',
      '--- a/src/app/auth/guard.ts',
      '+++ b/src/app/auth/guard.ts',
      '@@ -1,6 +1,6 @@',
      ' export function run(isAdmin: boolean) {',
      '-  if (!isAdmin) return;',
      '   deleteAllRecords();',
      '+  if (!isAdmin) return;',
      '   return true;',
      ' }',
    ].join('\n');

    const parsedGuard = parseUnifiedDiff(guardMoveDiff);
    expect(parsedGuard).toHaveLength(1);
    expect(parsedGuard[0].isNoise).toBe(false);

    // Git C-quoted octal UTF-8 filename ("src/đối.ts")
    const quotedPathDiff = [
      'diff --git "a/src/\\304\\221\\341\\273\\221i.ts" "b/src/\\304\\221\\341\\273\\221i.ts"',
      'new file mode 100644',
      '--- /dev/null',
      '+++ "b/src/\\304\\221\\341\\273\\221i.ts"',
      '@@ -0,0 +1,1 @@',
      '+export const x = 1;',
    ].join('\n');

    const parsedUtf8 = parseUnifiedDiff(quotedPathDiff);
    expect(parsedUtf8).toHaveLength(1);
    expect(parsedUtf8[0].path).toBe('src/đối.ts');
  });

  it('S1-C3-08 / S2-C7-NEW-03 / S2-C7-NEW-07: local-patch rejects prose, adds ChangeDetectionStrategy import, and undoes out-of-order patches safely', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'prism-reg-patch-'));
    tempDirs.push(tmp);

    const compPath = path.join(tmp, 'src/app/card.component.ts');
    await fs.mkdir(path.dirname(compPath), { recursive: true });
    const original = [
      "import { Component } from '@angular/core';",
      '',
      '@Component({',
      "  selector: 'app-card',",
      "  template: '<div>{{ title }}</div>',",
      '})',
      'export class CardComponent {',
      '  title: any = "hello";',
      '  count: any = 1;',
      '}',
      '',
    ].join('\n');
    await fs.writeFile(compPath, original, 'utf8');

    // 1. Prose suggestion must be rejected instead of corrupting the .ts file
    await expect(
      applyFindingFixToLocalFile({
        repoPath: tmp,
        finding: makeFinding({
          id: 'f-prose',
          ruleId: 'ai-advice',
          filePath: 'src/app/card.component.ts',
          line: 8,
          suggestion: 'Bạn nên tách logic này sang Service riêng để dễ bảo trì và unit test hơn.',
        }),
      }),
    ).rejects.toThrow();

    expect(await fs.readFile(compPath, 'utf8')).toBe(original);

    // 2. ng-missing-onpush auto-imports ChangeDetectionStrategy and cleanly undoes byte-for-byte
    const onPushPatch = await applyFindingFixToLocalFile({
      repoPath: tmp,
      finding: makeFinding({
        id: 'f-onpush',
        ruleId: 'ng-missing-onpush',
        filePath: 'src/app/card.component.ts',
        line: 3,
        githubSuggestion: {
          startLine: 3,
          endLine: 6,
          replacement: [
            '@Component({',
            "  selector: 'app-card',",
            "  template: '<div>{{ title }}</div>',",
            '  changeDetection: ChangeDetectionStrategy.OnPush,',
            '})',
          ].join('\n'),
        },
      }),
    });

    const afterOnPush = await fs.readFile(compPath, 'utf8');
    expect(afterOnPush).toContain('ChangeDetectionStrategy');
    expect(afterOnPush).toContain("import { Component, ChangeDetectionStrategy } from '@angular/core';");

    await undoLocalPatch(onPushPatch.patchId);
    expect(await fs.readFile(compPath, 'utf8')).toBe(original);

    // 3. Multi-patch out-of-order undo: patch line 8 and line 9, then undo line 8 only
    const patch1 = await applyFindingFixToLocalFile({
      repoPath: tmp,
      finding: makeFinding({
        id: 'f-any-1',
        filePath: 'src/app/card.component.ts',
        line: 8,
        githubSuggestion: {
          startLine: 8,
          endLine: 8,
          replacement: '  title: string = "hello";',
        },
      }),
    });
    const patch2 = await applyFindingFixToLocalFile({
      repoPath: tmp,
      finding: makeFinding({
        id: 'f-any-2',
        filePath: 'src/app/card.component.ts',
        line: 9,
        githubSuggestion: {
          startLine: 9,
          endLine: 9,
          replacement: '  count: number = 1;',
        },
      }),
    });

    // Undo patch1 FIRST while patch2 remains applied
    await undoLocalPatch(patch1.patchId);
    const afterPartialUndo = await fs.readFile(compPath, 'utf8');
    expect(afterPartialUndo).toContain('  title: any = "hello";');
    expect(afterPartialUndo).toContain('  count: number = 1;');

    await undoLocalPatch(patch2.patchId);
    expect(await fs.readFile(compPath, 'utf8')).toBe(original);

    // 4. Empty deletion githubSuggestion (`replacement: ""`, e.g. console.log removal) + Undo
    const logPath = path.join(tmp, 'src/app/debug.ts');
    const origLog = 'export function f() {\n  console.log("debug");\n  return 1;\n}\n';
    await fs.writeFile(logPath, origLog, 'utf8');
    const delPatch = await applyFindingFixToLocalFile({
      repoPath: tmp,
      finding: makeFinding({
        id: 'f-del-log',
        ruleId: 'ts-console-log',
        filePath: 'src/app/debug.ts',
        line: 2,
        githubSuggestion: { endLine: 2, replacement: '' },
      }),
    });
    expect(await fs.readFile(logPath, 'utf8')).toBe('export function f() {\n  return 1;\n}\n');
    await undoLocalPatch(delPatch.patchId);
    expect(await fs.readFile(logPath, 'utf8')).toBe(origLog);
  });

  it('finds the registered Angular page for changed files without turning dialogs or backend folders into routes', async () => {
    const repoPath = await fs.mkdtemp(path.join(os.tmpdir(), 'prism-angular-routes-'));
    tempDirs.push(repoPath);
    const app = 'program-code/frontend/src/app';
    const inventory = `${app}/modules/inventory`;
    const files = {
      [`${app}/app-routing.module.ts`]: `
        import { RouterModule } from '@angular/router';
        import { URL } from 'src/app/url.constants';
        RouterModule.forRoot([
          { path: URL.INVENTORY.MAIN, loadChildren: () => import('./modules/inventory/inventory.module').then(m => m.InventoryModule) },
          { path: '', redirectTo: 'login', pathMatch: 'full' }
        ]);
      `,
      [`${app}/url.constants.ts`]: `
        export const URL = { INVENTORY: { MAIN: 'inventory', STOCK: 'inventory/stock' } } as const;
        export function getPath(url: string) {
          const segments = url.split('/');
          return segments.length > 1 ? segments[1] : segments[0];
        }
      `,
      [`${inventory}/inventory.module.ts`]: `
        import { NgModule } from '@angular/core';
        import { InventoryRoutingModule } from './inventory-routing.module';
        @NgModule({ imports: [InventoryRoutingModule] })
        export class InventoryModule {}
      `,
      [`${inventory}/inventory-routing.module.ts`]: `
        import { RouterModule } from '@angular/router';
        import { URL, getPath as childPath } from '../../url.constants';
        import { StockPage } from './stock/stock.component';
        RouterModule.forChild([
          { path: '', children: [{ path: childPath(URL.INVENTORY.STOCK), component: StockPage }] },
          { path: '**', redirectTo: 'notfound' }
        ]);
        export class InventoryRoutingModule {}
      `,
      [`${inventory}/stock/stock.component.ts`]: `
        import { Component } from '@angular/core';
        import { ChangeBranchDialog } from '../../modal/change-branch.component';
        @Component({ selector: 'app-stock', templateUrl: './stock.component.html' })
        export class StockPage { dialog = ChangeBranchDialog; }
      `,
      [`${inventory}/stock/stock.component.html`]: '<h2>Stock</h2>',
      [`${app}/modules/modal/change-branch.component.ts`]: `
        import { Component } from '@angular/core';
        @Component({ selector: 'app-branch-dialog', template: '<input id="branch-number">' })
        export class ChangeBranchDialog {}
      `,
      'program-code/backend/StockService.java': 'class StockService {}',
    };
    for (const [file, text] of Object.entries(files)) {
      const target = path.join(repoPath, file);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, text);
    }
    const changed = [
      `${inventory}/stock/stock.component.html`,
      `${app}/modules/modal/change-branch.component.ts`,
      'program-code/backend/StockService.java',
    ] as const;
    const units: AngularUnit[] = changed.map((file, index) => ({
      id: `u-${index}`, name: ['Stock', 'ChangeBranchDialog', 'StockService'][index],
      kind: 'component-triplet', basePath: file, featureCluster: ['inventory', 'modal', 'program-code'][index],
      files: parseUnifiedDiff([
        `diff --git a/${file} b/${file}`, 'new file mode 100644', '--- /dev/null', `+++ b/${file}`,
        `@@ -0,0 +1,${files[file].split('\n').length} @@`, ...files[file].split('\n').map((line) => `+${line}`),
      ].join('\n')),
      riskScore: 50, riskTier: 'high', riskReasons: [], blastRadius: [],
      findingCounts: { duplicate: 0, structure: 0, consistency: 0, ast: 0, ai: 0, total: 0 },
      totalAdditions: 1, totalDeletions: 0,
    }));
    const run = makeMinimalRun({ repoPath, units });
    const plan = generatePrTestPlan(run);
    expect(plan.detectedRoutes).toEqual([{
      path: '/inventory/stock', componentName: 'StockPage', componentSelector: 'app-stock',
      filePath: `${inventory}/inventory-routing.module.ts`, changedInPr: false,
    }]);
    expect(plan.testCases.length).toBeGreaterThan(0);
    expect(plan.testCases.every((test) => test.routePath === '/inventory/stock')).toBe(true);
    expect(plan.testCases[0]!.steps).toContainEqual(expect.objectContaining({ selector: 'app-stock' }));
    expect(plan.testCases.some((test) => test.sourceFilePath === changed[1])).toBe(false);

    const dialogOnly = generatePrTestPlan({ ...run, units: [units[1]!] });
    expect(dialogOnly.detectedRoutes).toEqual([]);
    expect(dialogOnly.testCases).toEqual([]);
  });

  it('S2-C6-NEW-01 / S2-C6-NEW-02 / S1-C6-07: Verification Studio TMPDIR recovery, clean assertions, and exact class self-healing', async () => {
    // 1. Stale unwritable TMPDIR recovery (use a child path under a regular file so mkdir fails on macOS, Linux, and Windows)
    const prevTmp = process.env.TMPDIR;
    const blockerParent = await fs.mkdtemp(path.join(os.tmpdir(), 'prism-tmpdir-blocker-'));
    const blockerFile = path.join(blockerParent, 'not-a-dir');
    await fs.writeFile(blockerFile, 'blocker', 'utf8');
    const unwritableTmp = path.join(blockerFile, 'prism-stale-tmpdir');
    try {
      process.env.TMPDIR = unwritableTmp;
      const recovered = ensureWritableTmpDir();
      expect(recovered).not.toBe(unwritableTmp);
      expect(process.env.TMPDIR).toBe(recovered);
      const stat = await fs.stat(recovered);
      expect(stat.isDirectory()).toBe(true);
    } finally {
      if (prevTmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = prevTmp;
      await fs.rm(blockerParent, { recursive: true, force: true });
    }

    // 2. Test planner never emits dangling " ()" even when template has interpolation like `Customers ({{ count }})`
    const htmlFile = parseUnifiedDiff([
      'diff --git a/src/app/features/customers/customer-table.component.html b/src/app/features/customers/customer-table.component.html',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/src/app/features/customers/customer-table.component.html',
      '@@ -0,0 +1,3 @@',
      '+<h2>CustomerTable ({{ count }})</h2>',
      '+<button class="btn-submit-v2">Save ({{ total }})</button>',
      '+<div data-testid="customer-row">Row</div>',
    ].join('\n'))[0];

    const planRun = makeMinimalRun({
      units: [
        {
          id: 'u-cust',
          name: 'CustomerTable',
          kind: 'component-triplet',
          basePath: 'src/app/features/customers/customer-table',
          featureCluster: 'customers',
          files: [htmlFile],
          riskScore: 60,
          riskTier: 'high',
          riskReasons: [],
          blastRadius: [],
          findingCounts: { duplicate: 0, structure: 0, consistency: 0, ast: 0, ai: 0, total: 0 },
          totalAdditions: 2,
          totalDeletions: 0,
        },
      ],
    });
    const plan = generatePrTestPlan(planRun, { baseUrl: 'http://localhost:4200' });
    for (const tc of plan.testCases) {
      expect(tc.title).not.toContain('()');
      for (const step of tc.steps) {
        expect(step.label).not.toContain('()');
      }
      for (const assertion of tc.assertions) {
        expect(assertion.description).not.toContain('()');
      }
    }

    // 3. Self-healer heals `.btn-submit` -> `.btn-submit-v2` without corrupting substrings
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'prism-reg-heal-'));
    tempDirs.push(tmp);
    const specFile = path.join(tmp, 'e2e/checkout.spec.ts');
    await fs.mkdir(path.dirname(specFile), { recursive: true });
    await fs.writeFile(
      specFile,
      "await page.locator('.btn-submit').click();\n",
      'utf8',
    );

    const renameDiff = parseUnifiedDiff([
      'diff --git a/src/app/checkout/checkout.component.html b/src/app/checkout/checkout.component.html',
      '--- a/src/app/checkout/checkout.component.html',
      '+++ b/src/app/checkout/checkout.component.html',
      '@@ -1,1 +1,1 @@',
      '-<button class="btn-submit">Submit</button>',
      '+<button class="btn-submit-v2">Submit</button>',
    ].join('\n'))[0];

    const healRun = makeMinimalRun({
      repoPath: tmp,
      units: [
        {
          id: 'u-checkout',
          name: 'CheckoutComponent',
          kind: 'component-triplet',
          basePath: 'src/app/checkout/checkout',
          featureCluster: 'checkout',
          files: [renameDiff],
          riskScore: 50,
          riskTier: 'medium',
          riskReasons: [],
          blastRadius: [],
          findingCounts: { duplicate: 0, structure: 0, consistency: 0, ast: 0, ai: 0, total: 0 },
          totalAdditions: 1,
          totalDeletions: 1,
        },
      ],
    });

    const report = await analyzePrSelfHealing(healRun);
    const healed = report.proposals.find((p) => p.originalSelector.includes('btn-submit'));
    expect(healed).toBeDefined();
    expect(healed?.healedSelector).toContain('btn-submit-v2');
    expect(healed?.afterSpecLine).toBe("await page.locator('.btn-submit-v2').click();");
  });

  it('S2-C8-NEW-07 / S1-C8-03 / S2-C8-NEW-02: updated official AI pricing rates and non-premature 99.5% budget alert', () => {
    const settings = createDefaultAiBudgetSettings();

    const o3 = resolveModelRates('codex-cli', 'o3', settings);
    expect(o3.inputPer1M).toBe(2.0);
    expect(o3.outputPer1M).toBe(8.0);

    const gpt5 = resolveModelRates('codex-cli', 'gpt-5', settings);
    expect(gpt5.inputPer1M).toBe(1.25);
    expect(gpt5.outputPer1M).toBe(10.0);
    expect(gpt5.cacheReadMultiplier).toBe(0.1);

    const opus45 = resolveModelRates('claude-cli', 'claude-opus-4-5', settings);
    expect(opus45.inputPer1M).toBe(5.0);
    expect(opus45.outputPer1M).toBe(25.0);

    // At 99.5% of daily token limit, alert must be warning (< 100%), NOT exceeded
    const emptyUsage = {
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      costUsd: 0,
      savedTokens: 0,
      savedCostUsd: 0,
      runsCount: 0,
      batchesCount: 0,
      cacheHits: 0,
      claudeCostUsd: 0,
      claudeTokens: 0,
      codexCostUsd: 0,
      codexTokens: 0,
    };
    const alerts995 = buildBudgetAlerts(
      settings,
      emptyUsage,
      {
        ...emptyUsage,
        totalTokens: Math.round(settings.dailyTokenLimit * 0.995),
      },
    );
    const dailyAlert = alerts995.find((a) => a.scope === 'daily');
    expect(dailyAlert?.level).toBe('warning');
    expect(dailyAlert?.percent).toBe(99);
  });
});
