import { describe, expect, it } from 'vitest';
import type { AngularUnit, ParsedFileDiff, ReviewRun } from '@prism/shared';
import {
  analyzeAiSlopRadar,
  collectPrCommitTouchCounts,
} from '../analyzer/ai-slop-radar.js';
import { buildPrWalkthrough } from '../analyzer/pr-walkthrough.js';

function makeAddedFile(
  path: string,
  role: ParsedFileDiff['role'],
  code: string,
): ParsedFileDiff {
  const lines = code.split('\n');
  return {
    path,
    status: 'added',
    role,
    additions: lines.length,
    deletions: 0,
    isBinary: false,
    isNoise: false,
    hunks: [
      {
        header: `@@ -0,0 +1,${lines.length} @@`,
        oldStart: 0,
        oldCount: 0,
        newStart: 1,
        newCount: lines.length,
        lines: lines.map((content, idx) => ({
          type: 'add' as const,
          content,
          oldLineNumber: null,
          newLineNumber: idx + 1,
        })),
      },
    ],
    newContent: code,
  };
}

function makeModifiedSpecFile(path: string): ParsedFileDiff {
  return {
    path,
    status: 'modified',
    role: 'spec',
    additions: 2,
    deletions: 3,
    isBinary: false,
    isNoise: false,
    hunks: [
      {
        header: '@@ -10,6 +10,5 @@',
        oldStart: 10,
        oldCount: 6,
        newStart: 10,
        newCount: 5,
        lines: [
          { type: 'context', content: "describe('OrderCheckout', () => {", oldLineNumber: 10, newLineNumber: 10 },
          { type: 'del', content: "  it('validates totals', () => {", oldLineNumber: 11, newLineNumber: null },
          { type: 'del', content: '    expect(component.total()).toBe(150);', oldLineNumber: 12, newLineNumber: null },
          { type: 'del', content: '    expect(component.tax()).toBe(15);', oldLineNumber: 13, newLineNumber: null },
          { type: 'add', content: "  it.skip('validates totals', () => {", oldLineNumber: null, newLineNumber: 11 },
          { type: 'add', content: '    // skipped to unblock CI', oldLineNumber: null, newLineNumber: 12 },
          { type: 'context', content: '  });', oldLineNumber: 14, newLineNumber: 13 },
        ],
      },
    ],
  };
}

function makeReviewRun(overrides: Partial<ReviewRun> & { units: AngularUnit[] }): ReviewRun {
  const totalFiles = overrides.units.reduce((sum, u) => sum + u.files.length, 0);
  const totalAdditions = overrides.units.reduce((sum, u) => sum + u.totalAdditions, 0);
  const totalDeletions = overrides.units.reduce((sum, u) => sum + u.totalDeletions, 0);

  return {
    id: overrides.id ?? 'run-test-1',
    repoPath: overrides.repoPath ?? '/tmp/demo-angular-repo',
    repoName: overrides.repoName ?? 'demo-angular-repo',
    pr: overrides.pr ?? {
      id: 'pr-101',
      source: 'github-pr',
      number: 101,
      title: 'feat(orders): upgrade checkout flow',
      author: 'dev-alice',
      baseRef: 'main',
      headRef: 'feat/checkout-upgrade',
      additions: totalAdditions,
      deletions: totalDeletions,
      changedFiles: totalFiles,
      updatedAt: '2026-12-06T10:00:00.000Z',
    },
    provider: overrides.provider ?? 'ast-only',
    status: overrides.status ?? 'completed',
    startedAt: overrides.startedAt ?? '2026-12-06T10:00:00.000Z',
    completedAt: overrides.completedAt ?? '2026-12-06T10:00:02.000Z',
    summary: overrides.summary ?? {
      totalFiles,
      noiseFilesCollapsed: 0,
      logicalUnits: overrides.units.length,
      highRiskUnits: overrides.units.filter((u) => u.riskTier === 'critical' || u.riskTier === 'high').length,
      totalAdditions,
      totalDeletions,
      healthScore: 86,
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
    units: overrides.units,
    clusters: overrides.clusters ?? [],
    findings: overrides.findings ?? [],
    consistencyMetrics: overrides.consistencyMetrics ?? [],
    duplicates: overrides.duplicates ?? [],
    checkpoints: overrides.checkpoints ?? [],
    compilerCheck: overrides.compilerCheck,
    architectureGraph: overrides.architectureGraph,
    fullstackReport: overrides.fullstackReport,
    slopRadar: overrides.slopRadar,
  };
}

describe('Feature #7: AI Slop Radar & 60s PR Walkthrough', () => {
  it('detects silent catch{}, deleted/skipped tests, verbose AI comments, escape hatches, unused abstractions, and high commit churn', () => {
    const sloppyServiceCode = [
      '// Step 1: Initialize the order helper wrapper',
      'function formatOrderTag(id: string): string {',
      '  return `ORD-${id}`;',
      '}',
      '',
      'export class OrderSyncService {',
      '  async syncOrder(payload: unknown): Promise<string> {',
      '    // Step 2: Initialize the result array',
      '    const items: string[] = [];',
      '    // Helper function to normalize input payload',
      '    // @ts-ignore',
      '    const raw = (payload as any).rows as unknown as string[];',
      '    // Loop through all rows',
      '    for (const row of raw) {',
      '      items.push(formatOrderTag(row));',
      '    }',
      '    try {',
      '      await fetch("/api/orders", { method: "POST" });',
      '    } catch (e) {}',
      '    Promise.resolve().catch(() => {});',
      '    // Return the result',
      '    return items.join(",");',
      '  }',
      '}',
    ].join('\n');

    const serviceFile = makeAddedFile(
      'src/app/features/orders/services/order-sync.service.ts',
      'service',
      sloppyServiceCode,
    );
    const specFile = makeModifiedSpecFile(
      'src/app/features/orders/components/order-checkout/order-checkout.component.spec.ts',
    );

    const run = makeReviewRun({
      units: [
        {
          id: 'unit-orders-sync',
          name: 'OrderSyncService',
          basePath: 'src/app/features/orders/services/order-sync',
          featureCluster: 'orders',
          kind: 'service',
          riskTier: 'high',
          riskScore: 78,
          riskReasons: ['Service logic'],
          files: [serviceFile, specFile],
          totalAdditions: serviceFile.additions + specFile.additions,
          totalDeletions: specFile.deletions,
          blastRadius: [],
          findingCounts: { duplicate: 0, structure: 0, consistency: 0, ast: 0, ai: 0, total: 0 },
        },
      ],
    });

    const report = analyzeAiSlopRadar(run, {
      commitTouchCounts: {
        'src/app/features/orders/services/order-sync.service.ts': 6,
      },
    });

    const kinds = new Set(report.signals.map((s) => s.kind));
    expect(kinds.has('silent-catch-swallow')).toBe(true);
    expect(kinds.has('deleted-test-assertion')).toBe(true);
    expect(kinds.has('ai-verbose-comment')).toBe(true);
    expect(kinds.has('untyped-escape-hatch')).toBe(true);
    expect(kinds.has('unused-abstraction')).toBe(true);
    expect(kinds.has('high-churn-rewrite')).toBe(true);

    expect(report.stats.silentCatches).toBe(2);
    expect(report.stats.deletedTests).toBeGreaterThanOrEqual(2);
    expect(report.stats.verboseAiComments).toBe(1);
    expect(report.stats.singleUseAbstractions).toBe(1);
    expect(report.stats.highChurnFiles).toBe(1);

    expect(report.overallSlopScore).toBeGreaterThanOrEqual(55);
    expect(report.verdict).toBe('high-ai-slop');
    expect(report.unitScores[0]?.riskLevel).toBe('high-slop');
    expect(report.unitScores[0]?.commitTouchCount).toBe(6);
    expect(report.summary.length).toBeGreaterThan(20);
  });

  it('scores a clean, idiomatic Angular component as human-clean with 0 false positives', () => {
    const cleanComponentTs = [
      "import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';",
      '',
      'export interface OrderLineItem {',
      '  id: string;',
      '  unitPrice: number;',
      '  quantity: number;',
      '}',
      '',
      '@Component({',
      "  selector: 'app-order-summary',",
      '  standalone: true,',
      '  changeDetection: ChangeDetectionStrategy.OnPush,',
      "  templateUrl: './order-summary.component.html',",
      '})',
      'export class OrderSummaryComponent {',
      '  readonly items = input.required<OrderLineItem[]>();',
      '',
      '  readonly subtotal = computed(() =>',
      '    this.items().reduce((acc, item) => acc + item.unitPrice * item.quantity, 0),',
      '  );',
      '',
      '  async submit(save: () => Promise<void>): Promise<boolean> {',
      '    try {',
      '      await save();',
      '      return true;',
      '    } catch (error) {',
      "      console.error('Order submit failed', error);",
      '      return false;',
      '    }',
      '  }',
      '}',
    ].join('\n');

    const cleanHtml = [
      '<section class="order-summary">',
      '  @for (item of items(); track item.id) {',
      '    <div class="row">{{ item.id }}: {{ item.unitPrice * item.quantity }}</div>',
      '  }',
      '  <footer>Total: {{ subtotal() }}</footer>',
      '</section>',
    ].join('\n');

    const tsFile = makeAddedFile(
      'src/app/features/orders/components/order-summary/order-summary.component.ts',
      'component-ts',
      cleanComponentTs,
    );
    const htmlFile = makeAddedFile(
      'src/app/features/orders/components/order-summary/order-summary.component.html',
      'component-html',
      cleanHtml,
    );

    const run = makeReviewRun({
      units: [
        {
          id: 'unit-clean-summary',
          name: 'OrderSummaryComponent',
          basePath: 'src/app/features/orders/components/order-summary/order-summary',
          featureCluster: 'orders',
          kind: 'component-triplet',
          riskTier: 'low',
          riskScore: 15,
          riskReasons: [],
          files: [tsFile, htmlFile],
          totalAdditions: tsFile.additions + htmlFile.additions,
          totalDeletions: 0,
          blastRadius: [],
          findingCounts: { duplicate: 0, structure: 0, consistency: 0, ast: 0, ai: 0, total: 0 },
        },
      ],
    });

    const report = analyzeAiSlopRadar(run, {
      commitTouchCounts: {
        'src/app/features/orders/components/order-summary/order-summary.component.ts': 1,
      },
    });

    expect(report.signals).toHaveLength(0);
    expect(report.overallSlopScore).toBe(0);
    expect(report.verdict).toBe('human-clean');
    expect(report.unitScores[0]?.riskLevel).toBe('clean');
  });

  it('safely handles invalid git refs and non-git directories in collectPrCommitTouchCounts', async () => {
    expect(await collectPrCommitTouchCounts('/tmp', '--exec=evil', 'HEAD')).toEqual({});
    expect(await collectPrCommitTouchCounts('/tmp', 'main..HEAD', 'HEAD')).toEqual({});
    expect(await collectPrCommitTouchCounts('/non-existent-prism-dir-999', 'main', 'HEAD')).toEqual({});
  });

  it('builds a 60s 5-chapter walkthrough with non-empty Slack markdown and XSS-safe standalone HTML', () => {
    const xssTitle = 'Fix checkout <script>alert(1)</script> & "quote"';
    const routeFile = makeAddedFile(
      'src/app/features/orders/orders.routes.ts',
      'route',
      "export const ORDERS_ROUTES = [{ path: 'orders/checkout', loadComponent: () => import('./checkout') }];",
    );

    const run = makeReviewRun({
      pr: {
        id: 'pr-777',
        source: 'github-pr',
        number: 777,
        title: xssTitle,
        author: 'alice<img src=x onerror=alert(1)>',
        baseRef: 'main',
        headRef: 'feat/xss-test',
        additions: 42,
        deletions: 8,
        changedFiles: 1,
        updatedAt: '2026-12-06T11:00:00.000Z',
      },
      units: [
        {
          id: 'unit-orders-routes',
          name: 'orders.routes.ts',
          basePath: 'src/app/features/orders/orders.routes',
          featureCluster: 'orders',
          kind: 'routing-auth',
          riskTier: 'critical',
          riskScore: 92,
          riskReasons: ['Route config changed'],
          files: [routeFile],
          totalAdditions: 1,
          totalDeletions: 0,
          blastRadius: [
            {
              filePath: 'src/app/app.routes.ts',
              line: 24,
              symbol: 'ORDERS_ROUTES',
              snippet: 'loadChildren: () => ORDERS_ROUTES',
              inPr: false,
              compilerBroken: true,
              compilerCode: 'TS2322',
              compilerMessage: 'Type mismatch on ORDERS_ROUTES export',
            },
          ],
          findingCounts: { duplicate: 0, structure: 0, consistency: 0, ast: 1, ai: 0, total: 1 },
        },
      ],
      findings: [
        {
          id: 'f-crit-1',
          runId: 'run-test-1',
          unitId: 'unit-orders-routes',
          filePath: 'src/app/features/orders/orders.routes.ts',
          line: 1,
          side: 'RIGHT',
          category: 'security',
          severity: 'critical',
          source: 'ast-100',
          ruleId: 'ng-route-missing-guard',
          ruleName: 'Missing Auth Guard',
          title: 'Checkout route missing AuthGuard <script>alert(1)</script>',
          message: 'Checkout route should be protected by authGuard.',
          decision: 'pending',
          verified: true,
          confidence: 1,
        },
      ],
      clusters: [
        {
          id: 'orders',
          name: 'orders',
          unitIds: ['unit-orders-routes'],
          fileCount: 1,
          additions: 1,
          deletions: 0,
          maxRiskTier: 'critical',
          findingCount: 1,
        },
      ],
    });

    const bundle = buildPrWalkthrough(run);

    expect(bundle.chapters).toHaveLength(5);
    expect(bundle.chapters.map((c) => c.kind)).toEqual([
      'executive-impact',
      'architecture-flow',
      'critical-risks',
      'visual-e2e',
      'qa-checklist',
    ]);
    const summedDuration = bundle.chapters.reduce((sum, c) => sum + c.durationSeconds, 0);
    expect(summedDuration).toBe(60);
    expect(bundle.totalDurationSeconds).toBe(60);
    expect(bundle.mergeRecommendation).toBe('block');

    expect(bundle.qaChecklist.length).toBeGreaterThanOrEqual(2);
    expect(bundle.qaChecklist.some((q) => q.priority === 'must')).toBe(true);

    expect(bundle.slackMarkdown.trim().length).toBeGreaterThan(100);
    expect(bundle.slackMarkdown).toContain('PrismReview 60s PR Walkthrough');
    expect(bundle.slackMarkdown).toContain('Checklist QA');

    // XSS protection verification in standaloneHtml
    expect(bundle.standaloneHtml).toContain('<!DOCTYPE html>');
    expect(bundle.standaloneHtml).not.toContain('<script>alert(1)</script>');
    expect(bundle.standaloneHtml).not.toContain('<img src=x onerror=alert(1)>');
    expect(bundle.standaloneHtml).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(bundle.standaloneHtml).toContain('\\u003cscript\\u003ealert(1)\\u003c/script\\u003e');
  });
});
