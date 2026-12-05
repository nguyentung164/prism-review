import { describe, expect, it } from 'vitest';
import {
  DEFAULT_REVIEW_RULES,
  type RepoDNA
} from '@prism/shared';
import {
  parseUnifiedDiff,
  groupIntoAngularUnits,
  detectDuplicateAssets,
  runAngularAstRules,
  computeHealthScore,
  deduplicateFindings
} from '../index.js';
import type { Finding } from '@prism/shared';

describe('@prism/engine core unit checks', () => {
  it('groups Angular .ts + .html + .scss into a single component-triplet unit', () => {
    const rawDiff = [
      'diff --git a/src/app/features/orders/components/order-card/order-card.component.ts b/src/app/features/orders/components/order-card/order-card.component.ts',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/src/app/features/orders/components/order-card/order-card.component.ts',
      '@@ -0,0 +1,10 @@',
      '+import { Component } from "@angular/core";',
      '+@Component({ selector: "app-order-card", templateUrl: "./order-card.component.html" })',
      '+export class OrderCardComponent {',
      '+  load(api: any) {',
      '+    api.get().subscribe(() => {});',
      '+  }',
      '+}',
      'diff --git a/src/app/features/orders/components/order-card/order-card.component.html b/src/app/features/orders/components/order-card/order-card.component.html',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/src/app/features/orders/components/order-card/order-card.component.html',
      '@@ -0,0 +1,2 @@',
      '+<div [innerHTML]="rawHtml">{{ computeTotal(item) }}</div>',
      'diff --git a/src/app/features/orders/components/order-card/order-card.component.scss b/src/app/features/orders/components/order-card/order-card.component.scss',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/src/app/features/orders/components/order-card/order-card.component.scss',
      '@@ -0,0 +1,2 @@',
      '+.card { color: #ff00aa; }'
    ].join('\n');

    const files = parseUnifiedDiff(rawDiff);
    const { units } = groupIntoAngularUnits(files);
    expect(units).toHaveLength(1);
    expect(units[0].kind).toBe('component-triplet');
    expect(units[0].files).toHaveLength(3);

    const dna: RepoDNA = {
      repoPath: '/tmp/mock',
      repoName: 'mock',
      scannedAt: new Date().toISOString(),
      totalFilesScanned: 10,
      assets: [
        {
          id: 'shared-const-1',
          name: 'ORDER_STATUS',
          kind: 'constant',
          filePath: 'src/app/shared/constants/order.constants.ts',
          line: 1,
          exported: true,
          isSharedLocation: true,
          tokens: ['order', 'status', 'pending', 'paid'],
          literalValues: ['PENDING', 'PAID', 'CANCELLED']
        }
      ],
      folderRules: [],
      goldenPatterns: {
        diStyle: 'inject',
        stateStyle: 'signals',
        controlFlowStyle: 'modern-at',
        changeDetectionDefault: 'OnPush',
        componentStyle: 'standalone',
        sharedConstantsDirs: ['src/app/shared/constants'],
        sharedUtilsDirs: ['src/app/shared/utils'],
        sharedModelsDirs: ['src/app/shared/models'],
        sharedComponentsDirs: ['src/app/shared/components'],
        stats: {
          totalComponents: 10,
          injectCount: 10,
          constructorCount: 0,
          signalsCount: 10,
          behaviorSubjectCount: 0,
          onPushCount: 10,
          modernControlFlowCount: 10,
          legacyControlFlowCount: 0,
          standaloneCount: 10
        }
      }
    };

    const unitByFile = new Map(files.map((f) => [f.path, units[0].id]));
    const findings = runAngularAstRules(files, DEFAULT_REVIEW_RULES, dna, 'run-1', unitByFile);
    const ids = new Set(findings.map((f) => f.ruleId));

    expect(ids.has('ng-rxjs-subscribe-leak')).toBe(true);
    expect(ids.has('ng-missing-onpush')).toBe(true);
    expect(ids.has('ng-xss-innerhtml')).toBe(true);
    expect(ids.has('ng-template-method-call')).toBe(true);
    expect(ids.has('ts-explicit-any-or-ignore')).toBe(true);
    expect(ids.has('scss-hardcoded-hex')).toBe(true);

    // Value-overlap duplicate constant detection
    const dupDiff = parseUnifiedDiff(
      [
        'diff --git a/src/app/features/orders/my.const.ts b/src/app/features/orders/my.const.ts',
        'new file mode 100644',
        '--- /dev/null',
        '+++ b/src/app/features/orders/my.const.ts',
        '@@ -0,0 +1,5 @@',
        '+export const LOCAL_STATES = {',
        '+  A: "PENDING",',
        '+  B: "PAID",',
        '+  C: "CANCELLED"',
        '+};'
      ].join('\n')
    );
    const dupRes = detectDuplicateAssets(dupDiff, dna, 'run-1', new Map());
    expect(dupRes.matches).toHaveLength(1);
    expect(dupRes.matches[0].matchType).toBe('value-overlap');
    expect(dupRes.matches[0].existingAsset.name).toBe('ORDER_STATUS');
  });

  it('calibrates computeHealthScore smoothly across clean, moderate, messy, and critical-disaster PRs', () => {
    const mkFinding = (id: string, severity: Finding['severity'], decision: Finding['decision'] = 'pending'): Finding => ({
      id,
      runId: 'r1',
      unitId: 'u1',
      filePath: 'a.ts',
      line: 1,
      side: 'RIGHT',
      category: 'ast',
      severity,
      source: 'ast-100',
      ruleId: 'test',
      ruleName: 'Test',
      title: 'Test',
      message: 'Test',
      decision,
      verified: true,
      confidence: 1
    });

    // Clean PR (or all findings dismissed) -> 100
    expect(computeHealthScore([], 10)).toBe(100);
    expect(computeHealthScore([mkFinding('1', 'critical', 'dismissed')], 10)).toBe(100);

    // Light PR: 2 medium findings across 10 units -> 90..100
    const lightScore = computeHealthScore([mkFinding('1', 'medium'), mkFinding('2', 'medium')], 10);
    expect(lightScore).toBeGreaterThanOrEqual(90);
    expect(lightScore).toBeLessThanOrEqual(100);

    // Moderate PR: 3 high + 8 medium across 10 units -> 55..80
    const moderateFindings = [
      ...Array.from({ length: 3 }, (_, i) => mkFinding(`h${i}`, 'high')),
      ...Array.from({ length: 8 }, (_, i) => mkFinding(`m${i}`, 'medium'))
    ];
    const moderateScore = computeHealthScore(moderateFindings, 10);
    expect(moderateScore).toBeGreaterThanOrEqual(55);
    expect(moderateScore).toBeLessThanOrEqual(80);

    // Extreme critical-only disaster -> 5..15
    const disasterFindings = Array.from({ length: 40 }, (_, i) => mkFinding(`c${i}`, 'critical'));
    const disasterScore = computeHealthScore(disasterFindings, 5);
    expect(disasterScore).toBeGreaterThanOrEqual(5);
    expect(disasterScore).toBeLessThanOrEqual(15);

    // Deduplication preserves human findings alongside AST findings on the same line
    const astF = mkFinding('ast-1', 'high');
    const humanF: Finding = { ...mkFinding('manual-1', 'medium'), source: 'human', ruleId: 'human-review' };
    const deduped = deduplicateFindings([astF, humanF]);
    expect(deduped).toHaveLength(2);
  });
});
