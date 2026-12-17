import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { AngularUnit, Finding, FindingDecision } from '@prism/shared';
import {
  matchesFindingDecisionFilter,
  resolveNextFindingStep
} from '../src/utils/findingNavigation';

function makeUnit(id: string, name: string, filePaths: string[]): AngularUnit {
  return {
    id,
    name,
    kind: filePaths.length > 1 ? 'component-triplet' : 'service',
    basePath: filePaths[0] ?? id,
    featureCluster: 'checkout',
    riskTier: 'high',
    riskScore: 70,
    riskReasons: [],
    totalAdditions: 10,
    totalDeletions: 2,
    findingCounts: { total: 0, critical: 0, high: 0, medium: 0, low: 0, info: 0 },
    blastRadius: [],
    files: filePaths.map((p) => ({
      path: p,
      status: 'modified',
      role: 'ts',
      additions: 10,
      deletions: 2,
      isBinary: false,
      isNoise: false,
      hunks: []
    }))
  };
}

function makeFinding(
  id: string,
  unitId: string,
  filePath: string,
  line: number,
  decision: FindingDecision = 'pending',
  overrides: Partial<Finding> = {}
): Finding {
  return {
    id,
    unitId,
    filePath,
    line,
    side: 'RIGHT',
    severity: 'high',
    category: 'memory-leak',
    source: 'ast-100',
    ruleId: 'no-unsubscribed',
    ruleName: 'No Unsubscribed',
    title: `Finding ${id}`,
    message: `Message ${id}`,
    confidence: 1,
    decision,
    ...overrides
  };
}

describe('matchesFindingDecisionFilter', () => {
  it('returns true for all decisions when onlyPendingFindings is false', () => {
    assert.equal(matchesFindingDecisionFilter(makeFinding('1', 'u1', 'a.ts', 1, 'pending'), false), true);
    assert.equal(matchesFindingDecisionFilter(makeFinding('2', 'u1', 'a.ts', 2, 'accepted'), false), true);
    assert.equal(matchesFindingDecisionFilter(makeFinding('3', 'u1', 'a.ts', 3, 'dismissed'), false), true);
    assert.equal(matchesFindingDecisionFilter(makeFinding('4', 'u1', 'a.ts', 4, 'false-positive'), false), true);
  });

  it('returns true only for pending findings when onlyPendingFindings is true', () => {
    assert.equal(matchesFindingDecisionFilter(makeFinding('1', 'u1', 'a.ts', 1, 'pending'), true), true);
    assert.equal(matchesFindingDecisionFilter(makeFinding('2', 'u1', 'a.ts', 2, 'accepted'), true), false);
    assert.equal(matchesFindingDecisionFilter(makeFinding('3', 'u1', 'a.ts', 3, 'dismissed'), true), false);
    assert.equal(matchesFindingDecisionFilter(makeFinding('4', 'u1', 'a.ts', 4, 'false-positive'), true), false);
  });
});

describe('resolveNextFindingStep', () => {
  it('skips same-rule-resolved findings inside the current file and jumps directly to the next pending finding', () => {
    const u1 = makeUnit('u1', 'CheckoutComponent', ['checkout.component.ts']);
    const findings = [
      makeFinding('f1', 'u1', 'checkout.component.ts', 10, 'pending'),
      makeFinding('f2', 'u1', 'checkout.component.ts', 30, 'dismissed'),
      makeFinding('f3', 'u1', 'checkout.component.ts', 60, 'pending')
    ];

    const res = resolveNextFindingStep({
      direction: 1,
      findings,
      visibleOrderedUnits: [u1],
      currentUnit: u1,
      currentFilePath: 'checkout.component.ts',
      focusedFindingId: 'f1',
      selectedCategories: [],
      selectedSeverities: [],
      onlyPendingFindings: false
    });

    assert.equal(res.kind, 'found');
    if (res.kind === 'found') {
      assert.equal(res.findingId, 'f3');
      assert.equal(res.switchedFile, false);
      assert.equal(res.switchedUnit, false);
    }
  });

  it('jumps straight to another file/unit when remaining findings in the current file were already resolved via same-rule batch', () => {
    const u1 = makeUnit('u1', 'CartComponent', ['cart.component.ts', 'cart.component.html']);
    const u2 = makeUnit('u2', 'PaymentService', ['payment.service.ts']);
    const findings = [
      makeFinding('f1', 'u1', 'cart.component.ts', 10, 'accepted'),
      makeFinding('f2', 'u1', 'cart.component.ts', 40, 'dismissed'),
      makeFinding('f3', 'u1', 'cart.component.html', 12, 'dismissed'),
      makeFinding('f4', 'u2', 'payment.service.ts', 25, 'pending')
    ];

    const res = resolveNextFindingStep({
      direction: 1,
      findings,
      visibleOrderedUnits: [u1, u2],
      currentUnit: u1,
      currentFilePath: 'cart.component.ts',
      focusedFindingId: 'f1',
      selectedCategories: [],
      selectedSeverities: [],
      onlyPendingFindings: false
    });

    assert.equal(res.kind, 'found');
    if (res.kind === 'found') {
      assert.equal(res.unitId, 'u2');
      assert.equal(res.filePath, 'payment.service.ts');
      assert.equal(res.findingId, 'f4');
      assert.equal(res.switchedUnit, true);
    }
  });

  it('jumps to the next file inside the same unit when that file has pending findings, skipping resolved sibling files', () => {
    const u1 = makeUnit('u1', 'OrderComponent', [
      'order.component.ts',
      'order.component.html',
      'order.component.scss'
    ]);
    const findings = [
      makeFinding('f1', 'u1', 'order.component.ts', 10, 'accepted'),
      makeFinding('f2', 'u1', 'order.component.html', 15, 'dismissed'),
      makeFinding('f3', 'u1', 'order.component.scss', 8, 'pending')
    ];

    const res = resolveNextFindingStep({
      direction: 1,
      findings,
      visibleOrderedUnits: [u1],
      currentUnit: u1,
      currentFilePath: 'order.component.ts',
      focusedFindingId: 'f1',
      selectedCategories: [],
      selectedSeverities: [],
      onlyPendingFindings: false
    });

    assert.equal(res.kind, 'found');
    if (res.kind === 'found') {
      assert.equal(res.unitId, 'u1');
      assert.equal(res.filePath, 'order.component.scss');
      assert.equal(res.findingId, 'f3');
      assert.equal(res.switchedUnit, false);
      assert.equal(res.switchedFile, true);
    }
  });

  it('steps backward cleanly to the LAST pending finding of the previous unit', () => {
    const u1 = makeUnit('u1', 'AlphaComponent', ['alpha.ts', 'alpha.html']);
    const u2 = makeUnit('u2', 'BetaComponent', ['beta.ts']);
    const findings = [
      makeFinding('a1', 'u1', 'alpha.ts', 10, 'pending'),
      makeFinding('a2', 'u1', 'alpha.html', 20, 'pending'),
      makeFinding('a3', 'u1', 'alpha.html', 35, 'dismissed'),
      makeFinding('b1', 'u2', 'beta.ts', 5, 'pending')
    ];

    const res = resolveNextFindingStep({
      direction: -1,
      findings,
      visibleOrderedUnits: [u1, u2],
      currentUnit: u2,
      currentFilePath: 'beta.ts',
      focusedFindingId: 'b1',
      selectedCategories: [],
      selectedSeverities: [],
      onlyPendingFindings: false
    });

    assert.equal(res.kind, 'found');
    if (res.kind === 'found') {
      assert.equal(res.unitId, 'u1');
      assert.equal(res.filePath, 'alpha.html');
      assert.equal(res.findingId, 'a2');
      assert.equal(res.switchedUnit, true);
    }
  });

  it('still jumps to the sole remaining unit in visibleOrderedUnits when currentUnit is filtered out', () => {
    const u1 = makeUnit('u1', 'DoneComponent', ['done.ts']);
    const u2 = makeUnit('u2', 'TodoComponent', ['todo.ts']);
    const findings = [
      makeFinding('d1', 'u1', 'done.ts', 10, 'accepted'),
      makeFinding('t1', 'u2', 'todo.ts', 12, 'pending')
    ];

    const res = resolveNextFindingStep({
      direction: 1,
      findings,
      visibleOrderedUnits: [u2],
      currentUnit: u1,
      currentFilePath: 'done.ts',
      focusedFindingId: null,
      selectedCategories: [],
      selectedSeverities: [],
      onlyPendingFindings: true
    });

    assert.equal(res.kind, 'found');
    if (res.kind === 'found') {
      assert.equal(res.unitId, 'u2');
      assert.equal(res.findingId, 't1');
    }
  });

  it('returns only-pending-remaining instead of jumping onto a dismissed line when focused finding is the last pending bug', () => {
    const u1 = makeUnit('u1', 'SoleComponent', ['sole.ts']);
    const findings = [
      makeFinding('f1', 'u1', 'sole.ts', 10, 'pending'),
      makeFinding('f2', 'u1', 'sole.ts', 40, 'dismissed')
    ];

    const res = resolveNextFindingStep({
      direction: 1,
      findings,
      visibleOrderedUnits: [u1],
      currentUnit: u1,
      currentFilePath: 'sole.ts',
      focusedFindingId: 'f1',
      selectedCategories: [],
      selectedSeverities: [],
      onlyPendingFindings: false
    });

    assert.deepEqual(res, { kind: 'only-pending-remaining', findingId: 'f1' });
  });

  it('returns all-resolved when onlyPendingFindings is ON and zero pending bugs remain', () => {
    const u1 = makeUnit('u1', 'DoneComponent', ['done.ts']);
    const findings = [
      makeFinding('f1', 'u1', 'done.ts', 10, 'accepted'),
      makeFinding('f2', 'u1', 'done.ts', 40, 'dismissed')
    ];

    const res = resolveNextFindingStep({
      direction: 1,
      findings,
      visibleOrderedUnits: [u1],
      currentUnit: u1,
      currentFilePath: 'done.ts',
      focusedFindingId: 'f1',
      selectedCategories: [],
      selectedSeverities: [],
      onlyPendingFindings: true
    });

    assert.deepEqual(res, { kind: 'all-resolved' });
  });

  it('falls back to stepping through resolved findings when onlyPendingFindings is OFF and zero pending bugs remain', () => {
    const u1 = makeUnit('u1', 'DoneComponent', ['done.ts']);
    const findings = [
      makeFinding('f1', 'u1', 'done.ts', 10, 'accepted'),
      makeFinding('f2', 'u1', 'done.ts', 40, 'dismissed')
    ];

    const res = resolveNextFindingStep({
      direction: 1,
      findings,
      visibleOrderedUnits: [u1],
      currentUnit: u1,
      currentFilePath: 'done.ts',
      focusedFindingId: 'f1',
      selectedCategories: [],
      selectedSeverities: [],
      onlyPendingFindings: false
    });

    assert.equal(res.kind, 'found');
    if (res.kind === 'found') {
      assert.equal(res.findingId, 'f2');
      assert.equal(res.pendingOnly, false);
    }
  });
});
