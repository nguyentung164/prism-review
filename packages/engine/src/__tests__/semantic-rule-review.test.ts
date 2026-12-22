import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_REVIEW_RULES, type ParsedFileDiff, type ReviewRun } from '@prism/shared';
import { runAstGrepRules } from '../analyzer/ast-grep-runner.js';
import { checkRegexSafety, dryRunRule } from '../rules/dry-run.js';
import { compileNaturalLanguageRule, compileNaturalLanguageRulesBatch } from '../ai/rule-compiler.js';
import { runCodexStructured } from '../ai/codex-cli.js';

vi.mock('../ai/codex-cli.js', () => ({ runCodexStructured: vi.fn() }));
const effect = DEFAULT_REVIEW_RULES.find(r => r.id === 'ng-effect-signal-write')!;
const file = (newContent: string, path = 'src/main.ts'): ParsedFileDiff => ({
  path, newContent, status: 'added', role: 'other', isBinary: false,
  isNoise: false, additions: 1, deletions: 0, hunks: []
});
const scan = (files: ParsedFileDiff[], rule = effect) =>
  runAstGrepRules(files, [rule], 'test', new Map());
const mock = (data: unknown) => vi.mocked(runCodexStructured).mockResolvedValueOnce({
  data, rawText: '', durationMs: 0, provider: 'codex-cli',
  usage: { model: 'mock', inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 }
});

describe('Review snapshots', () => {
  it('resolves aliases, untracked and namespace imports while rejecting shadowed effects', async () => {
    const source = `import { effect as watch, untracked as peek } from '@angular/core';
import * as ng from '@angular/core';
watch(() => state.set(1));
watch(() => peek(() => state.set(2)));
ng.effect(() => state.set(3));
function f(effect: Function) { effect(() => state.set(4)); }`;
    expect((await scan([file(source)])).map(f => f.line)).toEqual([3, 5]);
  });

  it('distinguishes non-callable objects from callable signals across changed files', async () => {
    const types = file(`export interface Store { set(v: number): void }
export interface Signal { (): number; set(v: number): void; update(fn: Function): void }`, 'src/types.ts');
    const main = file(`import { Store, Signal } from './types';
declare const store: Store, signalValue: Signal;
effect(() => {
  store.set(1);
  signalValue.set(2);
});`);
    const findings = await scan([types, main]);
    expect(findings.map(f => f.line)).toEqual([5]);
    const run = { units: [{ files: [types, main] }] } as ReviewRun;
    expect(dryRunRule({ rule: effect, repoPath: '' }, run).prMatches.map(m => m.line)).toEqual([5]);
  });

  it('keeps unrelated diff lines outside effect findings in preview and review', async () => {
    const main = file('effect(() => {\n  state.set(1);\n  other();\n});');
    main.status = 'modified';
    main.hunks = [{ header: '', oldStart: 1, oldCount: 3, newStart: 1, newCount: 4,
      lines: [{ type: 'add', content: '  other();', oldLineNumber: null, newLineNumber: 3 }] }];
    const run = { units: [{ files: [main] }] } as ReviewRun;
    expect(dryRunRule({ rule: effect, repoPath: '' }, run).prMatches).toEqual([]);
    expect(await scan([main])).toEqual([]);
  });

  it.each([
    ['logNumber($X)', true], ['logString($X)', false], ['missing($X)', false],
    ['logNumber($X', false], ['old($X)', false]
  ])('checks suggestion %s against the imported signature', async (fixPattern, ok) => {
    const main = file("import { logNumber, logString } from './log';\nold(123);");
    const log = file('export function logNumber(n: number) {} export function logString(s: string) {}', 'src/log.ts');
    const rule = { ...effect, id: 'fix', pattern: 'old($X)', fixPattern };
    const result = await scan([main, log], rule);
    const run = { units: [{ files: [main, log] }] } as ReviewRun;
    const preview = dryRunRule({ rule, repoPath: '' }, run).prMatches[0];
    expect(preview.fixVerified).toBe(ok);
    expect(preview.verifiedReplacement).toBe(ok ? 'logNumber(123)' : undefined);
    expect(result).toHaveLength(1);
    expect(!!result[0].githubSuggestion).toBe(ok);
  });

  it('does not pass negative examples on invalid regexes', () => {
    const rule = { ...effect, engine: 'ast-regex' as const, pattern: '(a+)+$', mustNotMatch: ['safe'] };
    expect(checkRegexSafety(rule.pattern).safe).toBe(false);
    expect(dryRunRule({ rule, repoPath: '' }).testResults.every(t => !t.passed)).toBe(true);
  });

  it('ignores comments and strings for JSX regex samples', () => {
    const rule = { ...effect, engine: 'ast-regex' as const, pattern: 'console[.]log', globs: ['**/*.tsx'],
      mustNotMatch: ['// console.log(1)', 'const s = "console.log()"'], mustMatch: ['console.log(1)'] };
    expect(dryRunRule({ rule, repoPath: '' }).testResults.every(t => t.passed)).toBe(true);
  });

  it('uses one retry and preserves the original cases, globs and severity', async () => {
    vi.mocked(runCodexStructured).mockClear();
    const rule = { ...effect, id: 'custom-call', pattern: 'wrong($X)', mustMatch: ['bad(1)'],
      mustNotMatch: ['ok(1)'], goodExample: undefined, badExample: undefined };
    mock({ rule });
    mock({ rule: { ...rule, severity: 'critical', pattern: 'bad($X)', globs: ['**/*'], mustMatch: ['changed()'] } });
    const result = await compileNaturalLanguageRule({ provider: 'codex-cli', repoPath: '.', naturalLanguage: 'Ban bad()' });
    expect(runCodexStructured).toHaveBeenCalledTimes(2);
    expect(result.rule).toMatchObject({ pattern: 'bad($X)', mustMatch: ['bad(1)'], globs: effect.globs, severity: effect.severity });
  });

  it('isolates duplicate, malformed and unknown batch indexes', async () => {
    const item = { ...effect, name: 'log', pattern: 'console.log($$$ARGS)' };
    mock({ rules: [1, 1, 2, 99].map(index => ({ ...item, index })).concat([{ ...item, index: 3, name: '' }]) });
    const result = await compileNaturalLanguageRulesBatch([1, 2, 3].map(index => ({
      index, naturalLanguage: 'No logging'
    })), 'codex-cli', '.');
    expect([...result.results.keys()]).toEqual([2]);
  });
});
