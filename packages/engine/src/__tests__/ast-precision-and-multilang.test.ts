import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_REVIEW_RULES,
  type Finding,
  type ParsedFileDiff,
  type RepoDNA,
  type ReviewRule,
  type ReviewRun,
} from '@prism/shared';
import { runAngularAstRules } from '../analyzer/angular-ast-rules.js';
import { runAstGrepRules } from '../analyzer/ast-grep-runner.js';
import { analyzeConsistencyDrift } from '../analyzer/consistency-drift.js';
import { detectDuplicateAssets } from '../analyzer/duplicate-detector.js';
import { runHygieneAnalysis } from '../analyzer/hygiene-analyzer.js';
import { scanRepoDNA } from '../analyzer/repo-dna.js';
import { generateFixPrompt } from '../ai/fix-prompt.js';
import { compileRuleHeuristically } from '../ai/rule-compiler.js';

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

async function makeTempRepo(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeAddedDiffFile(filePath: string, content: string): ParsedFileDiff {
  const rawLines = content.split('\n');
  return {
    path: filePath,
    status: 'added',
    role: filePath.endsWith('.component.ts')
      ? 'component-ts'
      : filePath.endsWith('.component.html')
        ? 'component-html'
        : filePath.endsWith('.service.ts')
          ? 'service'
          : 'other',
    additions: rawLines.length,
    deletions: 0,
    isBinary: false,
    isNoise: false,
    newContent: content,
    hunks: [
      {
        oldStart: 0,
        oldCount: 0,
        newStart: 1,
        newCount: rawLines.length,
        header: `@@ -0,0 +1,${rawLines.length} @@`,
        lines: rawLines.map((line, i) => ({
          type: 'add' as const,
          content: line,
          oldLineNumber: null,
          newLineNumber: i + 1,
        })),
      },
    ],
  };
}

function makeDna(overrides?: Partial<RepoDNA['goldenPatterns']>, extra?: Partial<RepoDNA>): RepoDNA {
  return {
    repoPath: '/tmp/mock-repo',
    repoName: 'mock-repo',
    scannedAt: new Date().toISOString(),
    totalFilesScanned: 40,
    assets: [],
    folderRules: [],
    goldenPatterns: {
      diStyle: 'constructor',
      stateStyle: 'mixed',
      controlFlowStyle: 'structural-star',
      changeDetectionDefault: 'Default',
      componentStyle: 'ngmodule',
      angularMajorVersion: 21,
      ngForTrackByUsageRate: 0.11,
      sharedConstantsDirs: ['src/app/core/constants'],
      sharedUtilsDirs: ['src/app/core/utils'],
      sharedModelsDirs: ['src/app/core/models'],
      sharedComponentsDirs: ['src/app/shared/components'],
      stats: {
        totalComponents: 40,
        injectCount: 2,
        constructorCount: 38,
        signalsCount: 10,
        behaviorSubjectCount: 10,
        onPushCount: 2,
        modernControlFlowCount: 2,
        legacyControlFlowCount: 38,
        standaloneCount: 4,
      },
      ...overrides,
    },
    ...extra,
  };
}

describe('AST Precision, Architecture Boundaries & Multi-Language Generalization', () => {
  it('RepoDNA ignores docs/work-items/evidence archives, detects monorepo Angular major version, and tracks ngFor trackBy usage rate', async () => {
    const repoDir = await makeTempRepo('prism-dna-precision-');

    // Nested monorepo package.json with Angular 21
    await fs.mkdir(path.join(repoDir, 'program-code/frontend/src/app/core/utils'), {
      recursive: true,
    });
    await fs.writeFile(
      path.join(repoDir, 'program-code/frontend/package.json'),
      JSON.stringify({
        name: 'frontend',
        dependencies: { '@angular/core': '^21.2.17' },
      }),
    );
    await fs.writeFile(
      path.join(repoDir, 'program-code/frontend/src/app/core/utils/date.util.ts'),
      `export function formatDate(d: Date): string { return d.toISOString(); }\n`,
    );

    // Archived evidence directory that happens to contain `core/utils`
    await fs.mkdir(
      path.join(
        repoDir,
        'docs/work-items/completed/copper-price-revision/evidence/investigation/core/utils',
      ),
      { recursive: true },
    );
    await fs.writeFile(
      path.join(
        repoDir,
        'docs/work-items/completed/copper-price-revision/evidence/investigation/core/utils/snapshot.util.ts',
      ),
      `export function oldSnapshotHelper() { return 1; }\n`,
    );

    // 10 *ngFor without trackBy, 2 with trackBy => usage rate ~0.167
    await fs.mkdir(path.join(repoDir, 'program-code/frontend/src/app/modules/orders'), {
      recursive: true,
    });
    const htmlLines = [
      ...Array.from({ length: 10 }, (_, i) => `<div *ngFor="let item of list${i}">{{ item.name }}</div>`),
      `<div *ngFor="let row of rows; trackBy: trackById">{{ row.id }}</div>`,
      `<div *ngFor="let col of cols; trackBy: trackByCol">{{ col.id }}</div>`,
    ].join('\n');
    await fs.writeFile(
      path.join(repoDir, 'program-code/frontend/src/app/modules/orders/orders.component.html'),
      htmlLines,
    );

    const dna = await scanRepoDNA(repoDir);

    expect(dna.goldenPatterns.angularMajorVersion).toBe(21);
    expect(dna.goldenPatterns.sharedUtilsDirs).toContain('program-code/frontend/src/app/core/utils');
    expect(
      dna.goldenPatterns.sharedUtilsDirs.some(
        (d) => d.includes('docs/') || d.includes('evidence') || d.includes('work-items'),
      ),
    ).toBe(false);
    expect(
      dna.assets.some((a) => a.filePath.includes('evidence/') || a.filePath.includes('work-items/')),
    ).toBe(false);
    expect(dna.goldenPatterns.ngForTrackByUsageRate).toBeCloseTo(2 / 12, 2);
  });

  it('DuplicateDetector caps non-shared cross-feature duplicates at medium and avoids cross-feature import advice', () => {
    const dna = makeDna(undefined, {
      assets: [
        {
          id: 'home-const-1',
          name: 'DELIVERY_STATUS',
          kind: 'constant',
          filePath: 'src/app/modules/home/constants.ts',
          line: 1,
          exported: true,
          isSharedLocation: false,
          tokens: ['delivery', 'status', 'delivered', 'not'],
          literalValues: ['delivered', 'not_delivered'],
        },
        {
          id: 'core-const-1',
          name: 'ORDER_STATUS',
          kind: 'constant',
          filePath: 'src/app/core/constants/order.constants.ts',
          line: 1,
          exported: true,
          isSharedLocation: true,
          tokens: ['order', 'status', 'pending', 'paid'],
          literalValues: ['PENDING', 'PAID', 'CANCELLED'],
        },
      ],
    });

    const modalFile = makeAddedDiffFile(
      'src/app/modules/modal/rfid-add-products/rfid-add-products.component.ts',
      [
        `const DELIVERY_STATUS = {`,
        `  DELIVERED: 'delivered',`,
        `  NOT_DELIVERED: 'not_delivered',`,
        `};`,
        `const LOCAL_ORDER_STATUS = {`,
        `  A: 'PENDING',`,
        `  B: 'PAID',`,
        `  C: 'CANCELLED',`,
        `};`,
      ].join('\n'),
    );

    const res = detectDuplicateAssets(
      [modalFile],
      dna,
      'run-dup',
      new Map([[modalFile.path, 'u-1']]),
    );
    const nonSharedFinding = res.findings.find((f) => f.title.includes('DELIVERY_STATUS'));
    const sharedFinding = res.findings.find((f) => f.title.includes('LOCAL_ORDER_STATUS'));

    expect(nonSharedFinding).toBeDefined();
    expect(nonSharedFinding!.severity).toBe('medium');
    expect(nonSharedFinding!.suggestion).not.toContain(`import { DELIVERY_STATUS }`);
    expect(nonSharedFinding!.suggestion).toContain('src/app/core/constants');

    expect(sharedFinding).toBeDefined();
    expect(sharedFinding!.severity).toBe('high');
    expect(sharedFinding!.suggestion).toContain(`import { ORDER_STATUS }`);
  });

  it('HygieneAnalyzer skips exported types used in public API signatures & model files, while catching truly dead types and unused runtime exports', async () => {
    const repoDir = await makeTempRepo('prism-hygiene-precision-');
    const scannerFile = makeAddedDiffFile(
      'src/app/core/services/qr/qr-scanner.service.ts',
      [
        `export interface QrResolveResult {`,
        `  ok: boolean;`,
        `}`,
        `export interface QrCameraState {`,
        `  active: boolean;`,
        `}`,
        `export class QrScannerService {`,
        `  readonly cameraState: QrCameraState = { active: false };`,
        `  resolve(): unknown { return null; }`,
        `}`,
      ].join('\n'),
    );
    const modelFile = makeAddedDiffFile(
      'src/app/core/models/inventory.model.ts',
      [
        `export type RfidIssueMode = 'single' | 'batch';`,
        `export interface InventoryReorderPrefillItem { sku: string; qty: number; }`,
      ].join('\n'),
    );
    const utilFile = makeAddedDiffFile(
      'src/app/core/utils/tab-state.util.ts',
      [
        `export const TAB_STATE_TRANSFER_PARAM = 'tabState';`,
        `export function readTabState(params: URLSearchParams): string | null {`,
        `  return params.get(TAB_STATE_TRANSFER_PARAM);`,
        `}`,
      ].join('\n'),
    );

    for (const f of [scannerFile, modelFile, utilFile]) {
      const abs = path.join(repoDir, f.path);
      await fs.mkdir(path.dirname(abs), { recursive: true });
      await fs.writeFile(abs, f.newContent!);
    }

    const files = [scannerFile, modelFile, utilFile];
    const findings = await runHygieneAnalysis(
      files,
      makeDna(),
      DEFAULT_REVIEW_RULES,
      'run-hyg',
      new Map(files.map((f, i) => [f.path, `u-${i}`])),
      repoDir,
    );
    const unusedExports = findings.filter((f) => f.ruleId === 'hygiene-unused-export');

    // Truly dead type (unused even internally) MUST be flagged
    expect(unusedExports.some((f) => f.title.includes('QrResolveResult'))).toBe(true);
    // Public API signature type MUST NOT be flagged
    expect(unusedExports.some((f) => f.title.includes('QrCameraState'))).toBe(false);
    // Model file types MUST NOT be flagged
    expect(unusedExports.some((f) => f.title.includes('RfidIssueMode'))).toBe(false);
    expect(unusedExports.some((f) => f.title.includes('InventoryReorderPrefillItem'))).toBe(false);
    // Unused runtime export (`const`) MUST still be flagged
    expect(unusedExports.some((f) => f.title.includes('TAB_STATE_TRANSFER_PARAM'))).toBe(true);
  });

  it('FixPrompt aligns Section 0 and Section 4 checklist with actual RepoDNA and omits Angular boilerplate on non-Angular repos', () => {
    const ngModuleDna = makeDna({
      diStyle: 'constructor',
      stateStyle: 'mixed',
      controlFlowStyle: 'structural-star',
      changeDetectionDefault: 'Default',
      componentStyle: 'ngmodule',
    });
    const sampleFinding: Finding = {
      id: 'f-1',
      runId: 'r-1',
      unitId: 'u-1',
      filePath: 'src/app/modules/orders/order.component.ts',
      line: 10,
      side: 'RIGHT',
      category: 'ast',
      severity: 'high',
      source: 'ast-100',
      ruleId: 'ng-rxjs-subscribe-leak',
      ruleName: 'RxJS subscribe leak',
      title: 'RxJS .subscribe() leak',
      message: 'Missing takeUntil',
      decision: 'accepted',
      verified: true,
      confidence: 1,
    };
    const ngRun: ReviewRun = {
      id: 'r-1',
      repoPath: '/tmp/ng-repo',
      repoName: 'ng-repo',
      provider: 'ast-only',
      pr: {
        id: 'pr-1',
        source: 'local-branch',
        title: 'Test PR',
        author: 'tester',
        baseRef: 'dev',
        headRef: 'feature/test',
        updatedAt: new Date().toISOString(),
        changedFiles: 1,
        additions: 10,
        deletions: 0,
      },
      status: 'completed',
      startedAt: new Date().toISOString(),
      repoDnaSummary: {
        totalAssets: 0,
        sharedConstantsCount: 0,
        goldenPatterns: ngModuleDna.goldenPatterns,
      },
      units: [],
      clusters: [],
      findings: [sampleFinding],
      duplicates: [],
      consistencyMetrics: [],
      checkpoints: [],
      summary: {
        totalFiles: 1,
        logicalUnits: 1,
        noiseFilesCollapsed: 0,
        highRiskUnits: 1,
        totalAdditions: 10,
        totalDeletions: 0,
        healthScore: 85,
        countsByCategory: {
          duplicate: 0,
          structure: 0,
          consistency: 0,
          ast: 1,
          'ai-logic': 0,
          security: 0,
        },
        countsBySeverity: {
          critical: 0,
          high: 1,
          medium: 0,
          low: 0,
          info: 0,
        },
        countsByDecision: {
          pending: 0,
          accepted: 1,
          dismissed: 0,
          'false-positive': 0,
        },
      },
    };

    const ngPrompt = generateFixPrompt(ngRun, {
      runId: 'r-1',
      language: 'vi',
      includeRepoBlueprint: true,
    }).markdown;
    expect(ngPrompt).toContain('**Dependency Injection:** `constructor`');
    expect(ngPrompt).toContain('**Angular Template Control Flow:** `structural-star`');
    expect(ngPrompt).toContain('**ChangeDetection default:** `Default`');
    // Must NOT contradict Section 0 by demanding OnPush / inject() / @if/@for on a legacy NgModule baseline
    expect(ngPrompt).not.toContain('Dùng `inject()` thay vì constructor DI');
    expect(ngPrompt).not.toContain('Dùng `@if` / `@for` thay vì `*ngIf` / `*ngFor`');
    expect(ngPrompt).not.toContain('`ChangeDetectionStrategy.OnPush`');

    // Non-Angular (Java / React) repo must omit Angular Golden Patterns & Angular checklist entirely
    const nonAngularDna: RepoDNA = {
      ...ngModuleDna,
      goldenPatterns: {
        ...ngModuleDna.goldenPatterns,
        sharedConstantsDirs: [],
        sharedUtilsDirs: [],
        sharedModelsDirs: [],
        sharedComponentsDirs: [],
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
    const javaFinding: Finding = {
      ...sampleFinding,
      filePath: 'backend/src/main/java/com/acme/OrderService.java',
      ruleId: 'custom-no-runtime-exception',
    };
    const javaPrompt = generateFixPrompt(
      {
        ...ngRun,
        repoDnaSummary: {
          totalAssets: 0,
          sharedConstantsCount: 0,
          goldenPatterns: nonAngularDna.goldenPatterns,
        },
        findings: [javaFinding],
      },
      {
        runId: 'r-1',
        language: 'vi',
        includeRepoBlueprint: true,
      },
    ).markdown;
    expect(javaPrompt).not.toContain('Golden Patterns của repo');
    expect(javaPrompt).not.toContain('`takeUntilDestroyed()`');
    expect(javaPrompt).not.toContain('`@if` / `@for`');
  });

  it('ConsistencyDrift respects standalone vs NgModule boundaries, abstract base classes, established mixed baselines, and service ReplaySubject', () => {
    const legacyDna = makeDna({
      diStyle: 'constructor',
      stateStyle: 'mixed',
      controlFlowStyle: 'structural-star',
      changeDetectionDefault: 'Default',
      componentStyle: 'ngmodule',
      angularMajorVersion: 21,
    });

    // 1. Standalone modern component + template => ZERO drift findings against legacy NgModule baseline
    const standaloneComp = makeAddedDiffFile(
      'src/app/shared/components/ai-agent/panel/ai-panel.component.ts',
      [
        `import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';`,
        `@Component({`,
        `  selector: 'app-ai-panel',`,
        `  imports: [],`,
        `  templateUrl: './ai-panel.component.html',`,
        `  changeDetection: ChangeDetectionStrategy.OnPush,`,
        `})`,
        `export class AiPanelComponent {`,
        `  private readonly svc = inject(SomeService);`,
        `  readonly open = signal(false);`,
        `}`,
      ].join('\n'),
    );
    const standaloneHtml = makeAddedDiffFile(
      'src/app/shared/components/ai-agent/panel/ai-panel.component.html',
      `@if (open()) { <div>Active</div> }\n`,
    );

    // 2. Standalone template MIXING @if and *ngFor => flagged, directed toward MODERN @if/@for (not downgrade)
    const mixedStandaloneComp = makeAddedDiffFile(
      'src/app/shared/components/ai-agent/editor/ai-editor.component.ts',
      [
        `import { Component } from '@angular/core';`,
        `@Component({ selector: 'app-ai-editor', standalone: true, templateUrl: './ai-editor.component.html' })`,
        `export class AiEditorComponent {}`,
      ].join('\n'),
    );
    const mixedStandaloneHtml = makeAddedDiffFile(
      'src/app/shared/components/ai-agent/editor/ai-editor.component.html',
      [
        `@if (ready) {`,
        `  <div *ngFor="let x of items">{{ x }}</div>`,
        `}`,
      ].join('\n'),
    );

    // 3. Explicit NgModule (`standalone: false`) using inject() and @if => FLAGGED toward constructor & *ngIf
    const ngModuleComp = makeAddedDiffFile(
      'src/app/modules/master/ai-agent/ai-agent-master.component.ts',
      [
        `import { Component, inject } from '@angular/core';`,
        `@Component({ selector: 'app-ai-master', standalone: false, templateUrl: './ai-agent-master.component.html' })`,
        `export class AiAgentMasterComponent {`,
        `  private readonly svc = inject(MasterService);`,
        `}`,
      ].join('\n'),
    );
    const ngModuleHtml = makeAddedDiffFile(
      'src/app/modules/master/ai-agent/ai-agent-master.component.html',
      `@if (visible) { <span>Master</span> }\n`,
    );

    // 4. Abstract base class using inject() to avoid breaking subclass super(...) => EXEMPT
    const baseClass = makeAddedDiffFile(
      'src/app/layout/components/header/app.header.component.base.ts',
      [
        `import { inject } from '@angular/core';`,
        `export abstract class AppHeaderComponentBase {`,
        `  protected readonly auth = inject(AuthService);`,
        `}`,
      ].join('\n'),
    );

    // 5. Service using ReplaySubject for HTTP deduplication/multicast => EXEMPT even on signals-only repo
    const imageLoaderSvc = makeAddedDiffFile(
      'src/app/modules/order/shared/order-item-image-loader.service.ts',
      [
        `import { Injectable } from '@angular/core';`,
        `import { ReplaySubject } from 'rxjs';`,
        `@Injectable({ providedIn: 'root' })`,
        `export class OrderItemImageLoaderService {`,
        `  createSlot() { return new ReplaySubject<string | null>(1); }`,
        `}`,
      ].join('\n'),
    );

    const files = [
      standaloneComp,
      standaloneHtml,
      mixedStandaloneComp,
      mixedStandaloneHtml,
      ngModuleComp,
      ngModuleHtml,
      baseClass,
      imageLoaderSvc,
    ];
    const unitMap = new Map(files.map((f, i) => [f.path, `u-${i}`]));
    const { findings } = analyzeConsistencyDrift(files, legacyDna, 'run-drift', unitMap);

    // Pure standalone component & template have ZERO drift findings
    expect(findings.filter((f) => f.filePath === standaloneComp.path)).toHaveLength(0);
    expect(findings.filter((f) => f.filePath === standaloneHtml.path)).toHaveLength(0);

    // Mixed standalone template IS flagged and directed toward @if/@for (NOT *ngIf/*ngFor)
    const mixedTplFindings = findings.filter(
      (f) => f.filePath === mixedStandaloneHtml.path && f.ruleId === 'drift-template-control-flow',
    );
    expect(mixedTplFindings).toHaveLength(1);
    expect(mixedTplFindings[0].suggestion).toContain('@if');
    expect(mixedTplFindings[0].suggestion).not.toContain('Chuyển về `*ngIf`');

    // Explicit NgModule component & template ARE flagged
    expect(
      findings.some((f) => f.filePath === ngModuleComp.path && f.ruleId === 'drift-di-style'),
    ).toBe(true);
    expect(
      findings.some(
        (f) => f.filePath === ngModuleHtml.path && f.ruleId === 'drift-template-control-flow',
      ),
    ).toBe(true);

    // Abstract base class is exempt from drift-di-style
    expect(
      findings.filter((f) => f.filePath === baseClass.path && f.ruleId === 'drift-di-style'),
    ).toHaveLength(0);

    // ReplaySubject in @Injectable service is exempt even under a pure signals baseline
    const signalsDna = makeDna({
      stateStyle: 'signals',
      stats: {
        totalComponents: 20,
        injectCount: 20,
        constructorCount: 0,
        signalsCount: 20,
        behaviorSubjectCount: 0,
        onPushCount: 20,
        modernControlFlowCount: 20,
        legacyControlFlowCount: 0,
        standaloneCount: 20,
      },
    });
    const svcDrift = analyzeConsistencyDrift(
      [imageLoaderSvc],
      signalsDna,
      'run-drift-svc',
      new Map([[imageLoaderSvc.path, 'u-svc']]),
    );
    expect(svcDrift.findings.filter((f) => f.ruleId === 'drift-state-style')).toHaveLength(0);
  });

  it('ng-rxjs-subscribe-leak & ng-nested-subscribe trace helper methods, owner bags, base/subclass cleanup, finite dialogs, and calibrate severity', () => {
    // 1. Safe helpers, multi-branch helper, stop() in ngOnDestroy, PrimeNG onClose, confirmService.confirm
    const safeComp = makeAddedDiffFile(
      'src/app/modules/inventory/rfid/rfid.component.ts',
      [
        `import { Component, OnDestroy } from '@angular/core';`,
        `import { Observable, Subject, of, take, takeUntil } from 'rxjs';`,
        `@Component({ selector: 'app-rfid', standalone: false, template: '' })`,
        `export class RfidComponent implements OnDestroy {`,
        `  private readonly destroy$ = new Subject<void>();`,
        `  private readonly closed$ = new Subject<void>();`,
        `  constructor(private dialog: any, private confirmService: any, private api: any) {}`,
        `  private openDialog() {`,
        `    return this.dialog.open().onClose.pipe(take(1), takeUntil(this.destroy$));`,
        `  }`,
        `  private loadSiteData(siteId?: string): Observable<any> {`,
        `    if (!siteId) return of([]);`,
        `    return this.api.getSite(siteId).pipe(takeUntil(this.destroy$));`,
        `  }`,
        `  private readResult() {`,
        `    return this.api.streamScan().pipe(takeUntil(this.closed$));`,
        `  }`,
        `  run() {`,
        `    this.openDialog().subscribe(() => {});`,
        `    this.loadSiteData('S1').subscribe(() => {});`,
        `    this.readResult().subscribe(() => {});`,
        `    this.dialog.open().onClose.subscribe(() => {});`,
        `    this.confirmService.confirm({ msg: 'ok' }).subscribe(() => {});`,
        `  }`,
        `  stop() { this.closed$.next(); this.closed$.complete(); }`,
        `  ngOnDestroy() {`,
        `    this.destroy$.next();`,
        `    this.destroy$.complete();`,
        `    this.stop();`,
        `  }`,
        `}`,
      ].join('\n'),
    );

    // 2. Owner subscription bag helper (`owner.subscriptions.add(...)`) where owning Component unsubscribes `this.subscriptions`
    const ownerBagComp = makeAddedDiffFile(
      'src/app/shared/components/ai-agent/ai-agent.component.ts',
      [
        `import { Component, OnDestroy } from '@angular/core';`,
        `import { Subscription, interval } from 'rxjs';`,
        `function attachStream(owner: AiAgentComponent) {`,
        `  owner.subscriptions.add(interval(1000).subscribe(() => {}));`,
        `}`,
        `@Component({ selector: 'app-ai-agent', standalone: true, template: '' })`,
        `export class AiAgentComponent implements OnDestroy {`,
        `  readonly subscriptions = new Subscription();`,
        `  init() { attachStream(this); }`,
        `  ngOnDestroy() { this.subscriptions.unsubscribe(); }`,
        `}`,
      ].join('\n'),
    );

    // 3. Abstract base class assigning protected subscription + concrete subclass unsubscribing in ngOnDestroy
    const baseSubComp = makeAddedDiffFile(
      'src/app/modules/shipping/inspection/inspection.component.base.ts',
      [
        `import { Subscription, interval } from 'rxjs';`,
        `export abstract class InspectionComponentBase {`,
        `  protected searchSub?: Subscription;`,
        `  startSearch() {`,
        `    this.searchSub = interval(500).subscribe(() => {});`,
        `  }`,
        `}`,
      ].join('\n'),
    );
    const mobileSubComp = makeAddedDiffFile(
      'src/app/modules/shipping/inspection/inspection.component.mobile.ts',
      [
        `import { Component, OnDestroy } from '@angular/core';`,
        `import { InspectionComponentBase } from './inspection.component.base';`,
        `@Component({ selector: 'app-insp-mobile', standalone: false, template: '' })`,
        `export class InspectionComponentMobile extends InspectionComponentBase implements OnDestroy {`,
        `  ngOnDestroy() { this.searchSub?.unsubscribe(); }`,
        `}`,
      ].join('\n'),
    );

    // 4. Real leaks: infinite valueChanges (CRITICAL, NgModule suggests takeUntil(this.destroy$))
    //    vs one-shot service call (MEDIUM), plus nested subscribe on finite vs infinite outer
    const leakDialogComp = makeAddedDiffFile(
      'src/app/modules/master/ai-agent/dialogs/field-dialog.component.ts',
      [
        `import { Component } from '@angular/core';`,
        `@Component({ selector: 'app-field-dialog', standalone: false, template: '' })`,
        `export class FieldDialogComponent {`,
        `  constructor(private form: any, private s3Service: any, private confirmService: any, private apiService: any) {}`,
        `  init() {`,
        `    this.form.valueChanges.subscribe(() => {`,
        `      this.apiService.check().subscribe(() => {});`,
        `    });`,
        `    this.s3Service.showImage('key').subscribe(() => {});`,
        `    this.confirmService.confirm('delete?').subscribe(() => {`,
        `      this.apiService.deleteItem(1).subscribe(() => {});`,
        `    });`,
        `  }`,
        `}`,
      ].join('\n'),
    );

    const files = [safeComp, ownerBagComp, baseSubComp, mobileSubComp, leakDialogComp];
    const findings = runAngularAstRules(
      files,
      DEFAULT_REVIEW_RULES,
      makeDna(),
      'run-rxjs',
      new Map(files.map((f, i) => [f.path, `u-${i}`])),
    );

    // Zero false positives on safe helpers, owner.subscriptions.add, and base/subclass cleanup
    expect(
      findings.filter((f) => f.ruleId === 'ng-rxjs-subscribe-leak' && f.filePath === safeComp.path),
    ).toHaveLength(0);
    expect(
      findings.filter(
        (f) => f.ruleId === 'ng-rxjs-subscribe-leak' && f.filePath === ownerBagComp.path,
      ),
    ).toHaveLength(0);
    expect(
      findings.filter(
        (f) => f.ruleId === 'ng-rxjs-subscribe-leak' && f.filePath === baseSubComp.path,
      ),
    ).toHaveLength(0);

    // Infinite valueChanges leak => CRITICAL + NgModule-appropriate `takeUntil(this.destroy$)` suggestion
    const valueChangesLeak = findings.find(
      (f) =>
        f.ruleId === 'ng-rxjs-subscribe-leak' &&
        f.filePath === leakDialogComp.path &&
        f.line === 6,
    );
    expect(valueChangesLeak).toBeDefined();
    expect(valueChangesLeak!.severity).toBe('critical');
    expect(valueChangesLeak!.suggestion).toContain('takeUntil(this.destroy$)');

    // One-shot service call => calibrated to MEDIUM (still caught for Blob URL/destroyed state risk)
    const showImageLeak = findings.find(
      (f) =>
        f.ruleId === 'ng-rxjs-subscribe-leak' &&
        f.filePath === leakDialogComp.path &&
        f.line === 9,
    );
    expect(showImageLeak).toBeDefined();
    expect(showImageLeak!.severity).toBe('medium');

    // Nested subscribe: infinite outer (line 7) => HIGH; finite confirm outer (line 11) => MEDIUM
    const nestedInfinite = findings.find(
      (f) => f.ruleId === 'ng-nested-subscribe' && f.line === 7,
    );
    const nestedFinite = findings.find(
      (f) => f.ruleId === 'ng-nested-subscribe' && f.line === 11,
    );
    expect(nestedInfinite?.severity).toBe('high');
    expect(nestedFinite?.severity).toBe('medium');
  });

  it('ng-for-missing-track skips single-element remount literals & static readonly arrays, calibrates severity on low baseline, and avoids @for advice on NgModule', () => {
    const ngModuleTs = makeAddedDiffFile(
      'src/app/modules/inventory/rfid/rfid.component.ts',
      [
        `import { Component } from '@angular/core';`,
        `@Component({ selector: 'app-rfid', standalone: false, templateUrl: './rfid.component.html' })`,
        `export class RfidComponent {`,
        `  tableRenderVersions = { tabA: 1 };`,
        `  readonly viewModes = [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }];`,
        `  readonly skeletonRows = [1, 2, 3, 4];`,
        `  dynamicItems: Array<{ id: number; name: string }> = [];`,
        `}`,
      ].join('\n'),
    );
    const ngModuleHtml = makeAddedDiffFile(
      'src/app/modules/inventory/rfid/rfid.component.html',
      [
        `<ng-container *ngFor="let renderKey of [tableRenderVersions['tabA']]"><table></table></ng-container>`,
        `<button *ngFor="let m of viewModes">{{ m.label }}</button>`,
        `<div *ngFor="let s of skeletonRows" class="skeleton"></div>`,
        `<tr *ngFor="let item of dynamicItems"><td>{{ item.name }}</td></tr>`,
      ].join('\n'),
    );

    const files = [ngModuleTs, ngModuleHtml];
    const findings = runAngularAstRules(
      files,
      DEFAULT_REVIEW_RULES,
      makeDna({ controlFlowStyle: 'structural-star', ngForTrackByUsageRate: 0.11 }),
      'run-ngfor',
      new Map(files.map((f, i) => [f.path, `u-${i}`])),
    );
    const trackFindings = findings.filter((f) => f.ruleId === 'ng-for-missing-track');

    // Only line 4 (`dynamicItems`) should be flagged — lines 1 (remount literal), 2 (static readonly), 3 (primitive) are skipped!
    expect(trackFindings.map((f) => f.line)).toEqual([4]);
    // Low baseline adoption calibrates severity to 'low'
    expect(trackFindings[0].severity).toBe('low');
    // NgModule file MUST NOT be told to migrate to `@for`
    expect(trackFindings[0].suggestion).toContain('trackBy');
    expect(trackFindings[0].suggestion).not.toContain('@for');
  });

  it('ng-effect-signal-write skips timer/cleanup side-effect effects, catches pure mirror writes, and removes NG0600 warning on Angular 19+', async () => {
    const file = makeAddedDiffFile(
      'src/app/shared/components/ai-agent/panel.component.ts',
      [
        `import { Component, effect, signal } from '@angular/core';`,
        `@Component({ selector: 'app-panel', standalone: true, template: '' })`,
        `export class PanelComponent {`,
        `  open = signal(false);`,
        `  tick = signal(0);`,
        `  mirror = signal(false);`,
        `  constructor() {`,
        `    effect((onCleanup) => {`,
        `      if (!this.open()) {`,
        `        this.tick.set(0);`,
        `        return;`,
        `      }`,
        `      const id = setInterval(() => this.tick.update((v) => v + 1), 500);`,
        `      onCleanup(() => clearInterval(id));`,
        `    });`,
        `    effect(() => {`,
        `      this.mirror.set(this.open());`,
        `    });`,
        `  }`,
        `}`,
      ].join('\n'),
    );

    // Even if a stored project DB rule still had the old NG0600 description, Angular 21 DNA calibrates it
    const legacyEffectRule: ReviewRule = {
      ...DEFAULT_REVIEW_RULES.find((r) => r.id === 'ng-effect-signal-write')!,
      severity: 'high',
      description: 'Legacy NG0600 error without allowSignalWrites',
    };

    const findings = await runAstGrepRules(
      [file],
      [legacyEffectRule],
      'run-eff',
      new Map([[file.path, 'u-eff']]),
      makeDna({ angularMajorVersion: 21 }),
    );
    const effFindings = findings.filter((f) => f.ruleId === 'ng-effect-signal-write');

    // Timer + onCleanup effect (line 10) is SKIPPED; pure mirror effect (line 17) IS caught
    expect(effFindings.map((f) => f.line)).toEqual([17]);
    expect(effFindings[0].severity).toBe('medium');
    expect(effFindings[0].message).toContain('không còn ném NG0600');
  });

  it('ast-grep-runner supports JavaScript files natively and skips non-web languages (Java/Python/Dart), while rule-compiler infers multi-language stacks accurately', async () => {
    const jsFile = makeAddedDiffFile(
      'scripts/legacy-helper.js',
      `function save(k, v) {\n  localStorage.setItem(k, v);\n}\n`,
    );
    const javaFile = makeAddedDiffFile(
      'backend/src/OrderService.java',
      `public class OrderService {\n  void save() { localStorage.setItem("a", "b"); }\n}\n`,
    );
    const pyFile = makeAddedDiffFile(
      'ml/worker.py',
      `def run():\n    localStorage.setItem("a", "b")\n`,
    );

    const jsRule: ReviewRule = {
      id: 'custom-no-localstorage',
      name: 'No localStorage.setItem',
      description: 'Avoid direct localStorage.setItem',
      enabled: true,
      engine: 'ast-grep',
      astGrepLanguage: 'javascript',
      pattern: 'localStorage.setItem($KEY, $VAL)',
      category: 'security',
      severity: 'high',
      globs: ['**/*'],
      source: 'project',
    };

    const files = [jsFile, javaFile, pyFile];
    const hits = await runAstGrepRules(
      files,
      [jsRule],
      'run-multilang',
      new Map(files.map((f, i) => [f.path, `u-${i}`])),
    );

    // Matches .js via Lang.JavaScript and skips .java / .py gracefully
    expect(hits).toHaveLength(1);
    expect(hits[0].filePath).toBe(jsFile.path);
    expect(hits[0].line).toBe(2);

    // Rule compiler detects Java, Python, and React stacks without forcing Angular globs or ast-grep on Java/Python
    const javaCompiled = compileRuleHeuristically({
      repoPath: '/tmp/spring-repo',
      naturalLanguage: 'Không throw `RuntimeException` trực tiếp trong Spring Service',
      provider: 'heuristic',
    });
    expect(javaCompiled.rule.globs).toEqual(['**/*.java']);
    expect(javaCompiled.rule.engine).toBe('ast-regex');

    const pyCompiled = compileRuleHeuristically({
      repoPath: '/tmp/fastapi-repo',
      naturalLanguage: 'Trong FastAPI Python endpoint cấm gọi `eval` trực tiếp',
      provider: 'heuristic',
    });
    expect(pyCompiled.rule.globs).toEqual(['**/*.py']);
    expect(pyCompiled.rule.engine).toBe('ast-regex');

    const reactCompiled = compileRuleHeuristically({
      repoPath: '/tmp/react-repo',
      naturalLanguage: 'Cấm dùng localStorage.setItem trực tiếp trong React component',
      provider: 'heuristic',
    });
    expect(reactCompiled.rule.engine).toBe('ast-grep');
    expect(reactCompiled.rule.globs.some((g) => g.includes('.tsx'))).toBe(true);
  });
});
