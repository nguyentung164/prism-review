// Standalone evaluation. Only the directives go to the compiler, never the labeled examples.
import { compileNaturalLanguageRulesBatch, compileRuleHeuristically } from './src/ai/rule-compiler.js';
import { dryRunRule, sampleValidationError } from './src/rules/dry-run.js';

const cases = [
  {
    naturalLanguage: 'Cấm localStorage.setItem nhưng cho phép localStorage.getItem',
    bad: ["localStorage.setItem('token', id)", "localStorage.setItem(\n k,\n v\n)", 'if (ok) localStorage.setItem(k, v)'],
    good: ['localStorage.getItem(k)', 'sessionStorage.setItem(k,v)', 'localStorage.clear()', '// localStorage.setItem(k, v)']
  },
  {
    naturalLanguage: 'Ban console.log, but allow console.error',
    bad: ['console.log()', 'console.log(1,2)', 'function f() { console.log(x) }'],
    good: ['console.error(e)', 'logger.log(x)', 'const s = "console.log(x)"', '/* console.log(x) */']
  },
  {
    naturalLanguage: 'Không gọi setInterval trực tiếp trong TypeScript',
    bad: ['setInterval(tick, 1)', 'setInterval(() => run(), 10)', 'const id = setInterval(fn, ms)'],
    good: ['clearInterval(id)', 'timer.setInterval(fn, 1)', 'setTimeout(fn, 1)', '/* setInterval(fn, 1) */']
  },
  {
    naturalLanguage: 'Angular: avoid synchronous signal writes (.set or .update) inside effect()',
    bad: ['effect(() => s.set(1))', 'effect(() => { if (ok) s.update(x => x + 1) })',
      "import { effect as watch } from '@angular/core'; watch(() => s.set(1))"],
    good: ['effect(() => map.set(k,v))', 'effect(() => setTimeout(() => s.set(1)))',
      'effect(() => untracked(() => s.set(1)))', 'computed(() => s())']
  },
  {
    naturalLanguage: 'Ban sessionStorage.removeItem only, but allow sessionStorage.getItem and clear',
    bad: ["sessionStorage.removeItem('x')", 'sessionStorage.removeItem(k)', 'if (ok) sessionStorage.removeItem(id)'],
    good: ['sessionStorage.clear()', 'sessionStorage.getItem(k)', 'localStorage.removeItem(k)', 'sessionStorage.setItem(k,v)']
  },
  {
    naturalLanguage: 'TypeScript: ban direct calls to setTimeout, including inside functions',
    bad: ['setTimeout(fn,100)', 'const a = setTimeout(task)', 'if (ok) setTimeout(() => save(), 1)'],
    good: ['clearTimeout(id)', 'obj.setTimeout(1)', '// setTimeout(fn,1)', 'const fn = setTimeout']
  },
  {
    naturalLanguage: 'Ban exactly console.warn calls in TypeScript, allow all other console methods',
    bad: ['console.warn()', 'console.warn(err, data)', 'if (x) console.warn(1)'],
    good: ['console.info(x)', 'console.error(x)', 'logger.warn(x)', '// console.warn(x)']
  },
  {
    naturalLanguage: 'TypeScript: forbid direct calls to eval only',
    bad: ['eval(src)', 'const x = eval("1+2")', 'if (ok) eval(input)'],
    good: ['obj.eval(x)', 'evaluate(x)', 'const key = "eval(x)"', '// eval(x)']
  },
  {
    naturalLanguage: 'TypeScript: prohibit new Date() with zero arguments. Allow constructors with arguments.',
    bad: ['new Date()', 'return new Date( )', 'const d = new Date(/* now */)'],
    good: ['new Date(0)', 'Date.now()', 'new Date(s)', 'new OtherDate()']
  },
  {
    naturalLanguage: 'TypeScript: ban direct Math.random() calls only',
    bad: ['Math.random()', 'const n = Math.random() * 100', 'f(Math.random())'],
    good: ['rng.random()', 'const fn = Math.random', 'Math.floor(x)', '// Math.random()']
  },
  {
    naturalLanguage: 'TypeScript: ban document.write calls, allow document.writeln',
    bad: ['document.write(x)', 'document.write(a,b)', 'if(x) document.write(html)'],
    good: ['document.writeln(x)', 'writer.write(x)', 'document.title = x', '// document.write(x)']
  },
  {
    naturalLanguage: 'TypeScript: ban JSON.parse calls only. Allow JSON.stringify.',
    bad: ['JSON.parse(text)', 'return JSON.parse(s, reviver)', 'const obj = JSON.parse(input)'],
    good: ['JSON.stringify(x)', 'schema.parse(x)', 'const fn = JSON.parse', '// JSON.parse(x)']
  }
];
const provider = process.argv[2] ?? 'heuristic';
if (provider !== 'heuristic' && provider !== 'codex-cli' && provider !== 'claude-cli') throw Error('Unknown provider');
const inputs = cases.map(({ naturalLanguage }, index) => ({ index, naturalLanguage }));
const started = Date.now();
const batch = provider === 'heuristic' ? undefined :
  await compileNaturalLanguageRulesBatch(inputs, provider, '.', undefined, { timeoutMs: 150000 });
if (batch?.aiFailed) throw Error(batch.failureReason);
const details: object[] = [];
const results = provider === 'heuristic'
  ? new Map(inputs.map(input => [input.index, compileRuleHeuristically({ ...input, repoPath: '.', provider })]))
  : batch!.results;
let ready = 0;
let tp = 0, fp = 0, fn = 0, tn = 0, skipped = 0;
for (const [index, item] of cases.entries()) {
  const rule = results.get(index)?.rule;
  if (!rule || !['ast-grep', 'ast-regex'].includes(rule.engine)) {
    skipped++;
    details.push({ index, engine: rule?.engine ?? 'missing' });
    console.warn('No deterministic rule:', item.naturalLanguage);
    continue;
  }
  const issue = sampleValidationError(rule);
  if (!issue) ready++;
  const report = dryRunRule({ rule, repoPath: '.', mustMatch: item.bad, mustNotMatch: item.good });
  details.push({ index, engine: rule.engine, pattern: rule.pattern, globs: rule.globs,
    examples: [rule.mustMatch?.length ?? 0, rule.mustNotMatch?.length ?? 0],
    validation: issue ?? 'passed',
    errors: report.testResults.filter(t => !t.passed).map(t => t.sample) });
  for (const test of report.testResults) {
    if (test.kind === 'must-match') test.passed ? tp++ : fn++;
    else test.passed ? tn++ : fp++;
    if (!test.passed) console.warn(item.naturalLanguage, test.sample);
  }
}
console.log(JSON.stringify({ provider, usage: batch?.usage, elapsedMs: Date.now() - started, details,
  totalCases: cases.reduce((n, c) => n + c.bad.length + c.good.length, 0), rules: cases.length, ready, skipped, tp, fp, fn, tn,
  precision: tp + fp ? tp / (tp + fp) : null, recall: tp + fn ? tp / (tp + fn) : null }, null, 2));
if (skipped || fp || fn || ready !== cases.length) process.exitCode = 1;
