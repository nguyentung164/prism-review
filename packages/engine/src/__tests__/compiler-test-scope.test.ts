import { expect, it } from 'vitest';
import { evaluateMergeReadiness, type ReviewRun } from '@prism/shared';
import { isCompilerTestFile } from '../analyzer/compiler-check.js';

it('recognizes test suffixes without exempting application files', () => {
  expect(isCompilerTestFile('inventory.service.spec.ts')).toBe(true);
  expect(isCompilerTestFile('src/ui.test.tsx')).toBe(true);
  expect(isCompilerTestFile('test/service.ts')).toBe(false);
});

it.each([
  [25, false, 'review-carefully'],
  [25, true, 'block'],
  [24, false, 'block'],
  [undefined, false, 'block'],
] as const)('handles %s test diagnostics with strict=%s', (testErrors, blockTestErrors, expected) => {
  const run = { compilerCheck: {
    ran: true, tool: 'tsc', totalErrors: 25, testErrors, blockTestErrors,
    brokenExternalCallers: 0, durationMs: 1,
  }} as ReviewRun;
  expect(evaluateMergeReadiness(run).recommendation).toBe(expected);
});

it('warns about incomplete dependency coverage without claiming build success', () => {
  const run = { compilerCheck: {
    ran: true, tool: 'tsc', totalErrors: 0, missingTslib: true,
    brokenExternalCallers: 0, durationMs: 1,
  }} as ReviewRun;
  const gate = evaluateMergeReadiness(run);
  expect(gate.recommendation).toBe('review-carefully');
  expect(gate.checks.find(c => c.id === 'compiler-broken')?.status).toBe('neutral');
});
