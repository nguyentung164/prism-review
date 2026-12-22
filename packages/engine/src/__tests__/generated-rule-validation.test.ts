import { describe, expect, it, vi } from 'vitest';
import { compileRuleHeuristically, compileNaturalLanguageRulesBatch } from '../ai/rule-compiler.js';
import { runAstGrepRules, matchAstGrepInContent } from '../analyzer/ast-grep-runner.js';
import { sampleValidationError } from '../rules/dry-run.js';
import { runCodexStructured } from '../ai/codex-cli.js';

vi.mock('../ai/codex-cli.js', () => ({ runCodexStructured: vi.fn() }));

const intent = 'Cấm localStorage.setItem nhưng cho phép localStorage.getItem';
const compile = (naturalLanguage = intent) =>
  compileRuleHeuristically({ naturalLanguage, provider: 'heuristic', repoPath: '.' }).rule;

describe('Generated static rules', () => {
  it('isolates writes from permitted reads, comments and string literals', () => {
    const rule = compile();
    expect(rule.mode).toBe('shadow');
    expect(rule.requiresSampleValidation).toBe(true);
    expect(sampleValidationError(rule)).toBeUndefined();
    const matches = matchAstGrepInContent(`
      localStorage.getItem('a');
      // localStorage.setItem('a', 1);
      const s = "localStorage.setItem('a', 2)";
      localStorage.setItem(
        'a', 3);
      localStorage.clear();
    `, rule.pattern!);
    expect(matches.map(m => m.startLine)).toEqual([5]);
  });

  it('handles multiple banned methods and a sessionStorage exception', () => {
    const rule = compile('Ban sessionStorage.setItem and sessionStorage.removeItem but allow sessionStorage.getItem');
    expect(rule.mustMatch).toHaveLength(2);
    expect(rule.pattern).not.toMatch(/getItem|clear/);
    expect(sampleValidationError(rule)).toBeUndefined();
  });

  it('rechecks edited patterns and requires both sample kinds', () => {
    const rule = compile();
    expect(sampleValidationError({ ...rule, pattern: 'localStorage.getItem($K)' })).toBeTruthy();
    expect(sampleValidationError({ ...rule, goodExample: undefined, mustNotMatch: [] })).toBeTruthy();
  });

  it('detects broad batch output even when its own samples pass', async () => {
    vi.mocked(runCodexStructured).mockResolvedValueOnce({
      data: { rules: [{ index: 1, name: 'Storage', engine: 'ast-grep', category: 'ast',
        severity: 'medium', pattern: 'localStorage.$METHOD($$$ARGS)', triggers: [],
        mustMatch: ["localStorage.setItem('k', 1)"], mustNotMatch: ['logger.info()'] }] },
      rawText: '', durationMs: 0, provider: 'codex-cli',
      usage: { model: 'mock', inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 }
    });
    const result = await compileNaturalLanguageRulesBatch([{ index: 1, naturalLanguage: intent }], 'codex-cli', '.');
    const rule = result.results.get(1)!.rule;
    expect(rule.mode).toBe('shadow');
    expect(rule.globs).not.toContain('**/*');
    expect(rule.mustNotMatch).toContain('logger.info()');
    expect(rule.pattern).toBe('localStorage.setItem($KEY, $VAL)');
    expect(sampleValidationError(rule)).toBeUndefined();
  });

  it('suppresses fixes with unknown variadic captures but allows empty arguments', () => {
    const match = (fix: string) => matchAstGrepInContent(
      'console.log()', 'console.log($$$ARGS)', 'typescript', fix
    )[0];
    expect(match('logger.info($$$TYPO)').replacement).toBeUndefined();
    expect(match('logger.info($$$ARGS)').replacement).toBe('logger.info()');
  });

  it('reports invalid rule ids while running valid rules', async () => {
    const rule = compile();
    const warnings: string[] = [];
    const findings = await runAstGrepRules([{
      path: 'src/a.ts', role: 'other', status: 'added', newContent: "localStorage.setItem('a', 1);",
      hunks: [], additions: 1, deletions: 0, isBinary: false, isNoise: false
    }], [{ ...rule, id: 'broken', pattern: '$A' }, rule], 'run', new Map(), undefined,
      warning => warnings.push(warning));
    expect(warnings[0]).toContain('broken');
    expect(findings).toHaveLength(1);
  });
});
