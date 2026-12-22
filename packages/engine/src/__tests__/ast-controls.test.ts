import { describe, expect, it } from 'vitest';
import { DEFAULT_REVIEW_RULES } from '@prism/shared';
import type { ParsedFileDiff, RepoDNA } from '@prism/shared';
import { runAngularAstRules } from '../analyzer/angular-ast-rules.js';

const dna = { repoPath: '/none', goldenPatterns: {}, symbols: [] } as unknown as RepoDNA;

function review(path: string, source: string, ruleId: string) {
  const lines = source.split('\n');
  const file = {
    path, status: 'added', isNoise: false, isBinary: false, additions: lines.length, deletions: 0, newContent: source,
    hunks: [{ oldStart: 0, oldCount: 0, newStart: 1, newCount: lines.length, header: '',
      lines: lines.map((content, i) => ({ type: 'add', content, newLineNumber: i + 1 })) }],
  } as unknown as ParsedFileDiff;
  return runAngularAstRules([file], DEFAULT_REVIEW_RULES, dna, 'run', new Map()).filter(f => f.ruleId === ruleId);
}

const leak = (statement: string, extra = '') => review('src/app/a.component.ts', [
  `import { Component } from '@angular/core';`,
  `@Component({ selector: 'app-a', template: '' })`,
  `export class A {`,
  `  readonly owned$ = new BehaviorSubject(0);`,
  `  constructor(private store: any) { ${extra} }`,
  `  start() { ${statement} }`,
  `}`,
].join('\n'), 'ng-rxjs-subscribe-leak');

describe('AST rule controls', () => {
  it('does not call a Subject owned by the component a memory leak', () => {
    const [finding] = leak('this.owned$.subscribe();');
    expect(finding.severity).toBe('medium');
    expect(finding.title).not.toContain('Memory Leak');
  });

  it('keeps critical severity once the Subject escapes or follows another stream', () => {
    for (const [statement, extra] of [
      ['this.owned$.subscribe();', 'store.register(this.owned$);'],
      ['this.owned$.subscribe();', 'store.register(this);'],
      ['this.owned$.subscribe();', 'this.owned$ = store.shared$;'],
      ['this.owned$.pipe(switchMap(() => this.store.rows$)).subscribe();', ''],
      ['this.store.rows$.subscribe();', ''],
    ]) {
      expect(leak(statement, extra).map(f => f.severity), statement + extra).toEqual(['critical']);
    }
  });

  it('treats a combined stream as finite only when every input is finite', () => {
    for (const safe of ['forkJoin([of(1), of(2)])', 'combineLatest({ a: of(1), b: timer(5) })', 'merge(of(1), of(2), 1)']) {
      expect(leak(safe + '.subscribe();'), safe).toEqual([]);
    }
    for (const unsafe of ['forkJoin([of(1), interval(5)])', 'race(timer(5), interval(5))', 'merge(...sources)',
      'combineLatest({ ...sources })', 'of(1).pipe(mergeWith(interval(5)))']) {
      expect(leak(unsafe + '.subscribe();'), unsafe).toHaveLength(1);
    }
  });

  it('skips one-line SCSS token definitions but not values beside them', () => {
    const css = [':host { --surface: #ffffff; }', '.a { --x: #eee; color: #333; }', '.b { color: #ff00aa; }'].join('\n');
    expect(review('src/app/a.component.scss', css, 'scss-hardcoded-hex').map(f => f.line)).toEqual([2, 3]);
  });
});
