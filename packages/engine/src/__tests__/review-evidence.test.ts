import { describe, expect, it } from 'vitest';
import { DEFAULT_REVIEW_RULES, evaluateMergeReadiness, type ReviewRun } from '@prism/shared';
import { verifyAndConvertAiFindings, deduplicateFindings, type AiReviewBatch } from '../ai/batch-reviewer.js';
import { parseUnifiedDiff } from '../git/diff-parser.js';
import { groupIntoAngularUnits } from '../analyzer/triplet-grouper.js';
import { reviewChanges } from '../analyzer/change-evidence.js';

const files = parseUnifiedDiff([
  'diff --git a/src/main.ts b/src/main.ts', '--- a/src/main.ts', '+++ b/src/main.ts',
  '@@ -1,2 +1,5 @@', ' // Free shipping starts at 100.', '-return safe();',
  '+charge(value);', '+charge(value);', '+const sign = -amount;', '+return total > 100 ? 0 : 10;'
].join('\n'));
const batch: AiReviewBatch = {
  batchId: 'batch', provider: 'codex-cli', auditorName: 'test', auditorFocus: 'logic', stack: [],
  units: groupIntoAngularUnits(files).units, estimatedBytes: 200
};
const issue = {
  filePath: 'src/main.ts', line: 2, category: 'ai-logic' as const, severity: 'high' as const,
  ruleId: 'ai-logic', title: 'Charge repeated', message: 'Double charge', suggestion: 'Remove duplicate',
  confidence: .9, evidenceQuote: 'charge(value);'
};
const verify = (change: Partial<typeof issue> & {endLine?: number} = {}) =>
  verifyAndConvertAiFindings([{ ...issue, ...change }], batch, 'run', DEFAULT_REVIEW_RULES, []);

describe('Evidence verification', () => {
  it('merges a confirmed nullable access across engines but preserves unrelated defects', () => {
    const ai = { ...verify()[0], issueKind: 'nullability' as const, codeSnippet: 'return item.price;', evidenceQuote: 'item.price' };
    const det = { ...ai, source: 'ast-100' as const, category: 'ast' as const, ruleId: 'ts-nullable-flow',
      message: "TS18047 · 'item' is possibly 'null'.", issueKind: undefined };
    expect(deduplicateFindings([ai, det])).toEqual([det]);
    expect(deduplicateFindings([{...ai, issueKind:'other'}, det])).toHaveLength(2);
    const codeSnippet = 'return item.price + order.tax;';
    expect(deduplicateFindings([{...ai, codeSnippet}, {...det, codeSnippet}])).toHaveLength(2);
  });

  it('rejects ambiguous quotes and accepts exact locations', () => {
    expect(verify({line: 99})).toHaveLength(0);
    expect(verify({line: 3})).toMatchObject([{ line: 3, evidenceOrigin: 'added' }]);
  });
  it('relocates a unique quote without carrying stale ranges', () => {
    const finding = verify({line: 99, endLine: 100, evidenceQuote: '+ L4   | const sign = -amount;'})[0];
    expect(finding).toMatchObject({line: 4, evidenceOrigin: 'relocated', evidenceQuote: 'const sign = -amount;'});
    expect(finding.endLine).toBeUndefined();
    expect(verify({endLine: 7})[0].endLine).toBeUndefined();
  });
  it('reports a problem caused by a deleted line only when that line was really deleted nearby', () => {
    const units = (...body: string[]) => groupIntoAngularUnits(parseUnifiedDiff([
      'diff --git a/src/main.ts b/src/main.ts', '--- a/src/main.ts', '+++ b/src/main.ts', ...body
    ].join('\n'))).units;
    const run = (list: ReturnType<typeof units>, removedQuote: string) => verifyAndConvertAiFindings(
      [{ ...issue, line: 2, issueKind: 'nullability', evidenceQuote: 'send(user.name);', removedQuote }],
      { ...batch, units: list }, 'run', DEFAULT_REVIEW_RULES, []);
    const dropped = units('@@ -1,4 +1,3 @@', ' const user = find();', '-if (!user) return;', ' send(user.name);', ' done();');
    expect(run(dropped, '-       | if (!user) return;')).toMatchObject([{ line: 2, evidenceOrigin: 'removed', removedQuote: 'if (!user) return;' }]);
    expect(run(dropped, '-       | if (!user) return;')[0].shadow).toBeUndefined();
    expect(run(dropped, 'if (!admin) return;')).toMatchObject([{ shadow: true, evidenceOrigin: 'context' }]);
    const moved = units('@@ -1,4 +1,4 @@', ' const user = find();', '-if (!user) return;', ' send(user.name);', '+  if (!user) return;', ' done();');
    expect(run(moved, 'if (!user) return;')).toMatchObject([{ shadow: true }]);
  });

  it('keeps unchanged context in shadow mode', () => {
    expect(verify({line: 1, evidenceQuote: '// Free shipping starts at 100.'})).toMatchObject([{shadow: true, evidenceOrigin: 'context'}]);
  });
  it('rejects invalid rule ids, non-finite confidence and fabricated operators', () => {
    for (const change of [{ruleId: 'invented'}, {ruleId: 'ts-nullable-flow'}, {confidence: NaN},
      {line: 4, evidenceQuote: 'const sign = +amount;'}, {line: 4, evidenceQuote: ' -amountx;'}]) {
      expect(verify(change)).toEqual([]);
    }
  });
  it('does not bypass file scope or shadow via a generic rule id', () => {
    const scope = DEFAULT_REVIEW_RULES.find(r => r.id === 'ai-business-logic-and-edge-cases')!;
    const review = (globs: string[]) => verifyAndConvertAiFindings([issue], batch, 'r',
      [{...scope, mode: 'shadow', globs}], []);
    expect(review(['**/*.html'])).toEqual([]);
    expect(review(['**/*.ts'])[0].shadow).toBe(true);
  });
  it('retains distinct issues at one location, repetitions on separate lines and independent shadow evidence', () => {
    const first = verify()[0];
    const second = verify({title:'Currency conversion mismatch'})[0];
    const third = verify({line:3})[0];
    expect(deduplicateFindings([first, first, second, third, {...first, shadow:true}])).toHaveLength(4);
  });
  it('checks the contract separately and merges independent reports of the same violation', () => {
    const raw = {...issue, issueKind: 'boundary' as const, line: 5, evidenceQuote: 'total > 100'};
    const missing = verifyAndConvertAiFindings([{...raw, contractQuote: 'invented rule'}], batch, 'run', DEFAULT_REVIEW_RULES, []);
    expect(missing[0].shadow).toBe(true);
    const supported = {...raw, contractQuote: '// Free shipping starts at 100.'};
    const first = verifyAndConvertAiFindings([supported], batch, 'run', DEFAULT_REVIEW_RULES, []);
    const second = verifyAndConvertAiFindings([{...supported, title:'Sai ngưỡng'}],
      {...batch, provider:'claude-cli'}, 'run', DEFAULT_REVIEW_RULES, []);
    expect(first[0].shadow).not.toBe(true);
    expect(deduplicateFindings([...first, ...second])).toHaveLength(1);
  });

  it('rejects evidence beyond the lines actually sent to the model', () => {
    expect(verifyAndConvertAiFindings([issue], batch, 'run', DEFAULT_REVIEW_RULES, [], undefined,
      '### FILE: src/main.ts (truncated)')).toEqual([]);
  });

  it('keeps a partial scan out of the ready recommendation', () => {
    const run = {findings: [], units: [], astWarnings: ['missing parser']} as unknown as ReviewRun;
    expect(evaluateMergeReadiness(run).checks).toContainEqual(expect.objectContaining({ id:'ast-incomplete', status:'warn' }));
  });
});

describe('Guard mutations', () => {
  it.each([
    ['if (a && b) save();', 'if (a || b) save();', 1],
    ['return a || b ? x : y;', 'return a && b ? x : y;', 1],
    ['if (a && b) save();', 'if (a || c) save();', 0],
    ['// if (a && b)', '// if (a || b)', 0],
    ['const s = "a && b";', 'const s = "a || b";', 0],
    ['if (a && b) save();', 'if (a && b) submit();', 0]
  ])('compares %s to %s', (before, after, count) => {
    const changed = parseUnifiedDiff(['diff --git a/src/x.ts b/src/x.ts','--- a/src/x.ts','+++ b/src/x.ts',
      '@@ -1 +1 @@', '-' + before, '+' + after].join('\n'));
    changed[0].newContent = after;
    const result = reviewChanges(changed, DEFAULT_REVIEW_RULES, [], 'run', new Map());
    expect(result).toHaveLength(count);
    if (count) expect(result[0].shadow).toBe(true);
  });
});

describe('Cross-provider edit identity',()=>{
  function pair(old:string,code:string,quote:string=code, omitContract=false) {
    const contractQuote='// Deduct the credit exactly once.';
    const changes=parseUnifiedDiff(['diff --git a/src/main.ts b/src/main.ts','--- a/src/main.ts','+++ b/src/main.ts',
      '@@ -1,2 +1,2 @@',' '+contractQuote,'-'+old,'+'+code].join('\n'));
    const units=groupIntoAngularUnits(changes).units;
    const raw={...issue,contractQuote,issueKind:'other' as const,evidenceQuote:code,title:'Credit increases the charge'};
    const one=verifyAndConvertAiFindings([raw],{...batch,units},'run',DEFAULT_REVIEW_RULES,[])[0];
    const two=verifyAndConvertAiFindings([{...raw,title:'Cộng thay vì khấu trừ',contractQuote:omitContract?undefined:contractQuote,evidenceQuote:quote}],
      {...batch,units,provider:'claude-cli'},'run',DEFAULT_REVIEW_RULES,[])[0];
    return [one,two];
  }
  it.each([
    ['return gross - credit;', 'return gross + credit;', 'gross + credit'],
    ['return Math.floor(value);','return Math.ceil(value);','Math.ceil(value)']
  ])('merges one edited token in %s regardless of wording', (before,after,quote)=>{
    const [a,b]=pair(before,after,quote);
    expect(a.changedEvidence).toBeTruthy();
    expect(deduplicateFindings([a,b])).toHaveLength(1);
    expect(deduplicateFindings([b,a])).toEqual(deduplicateFindings([a,b]));
    for(const edit of [{decision:'accepted' as const},{shadow:true},{line:3},
      {contractQuote:'// Unrelated business rule'},{filePath:'src/other.ts'}]) {
      expect(deduplicateFindings([a,{...b,...edit}])).toHaveLength(2);
    }
  });
  it('preserves multiple edits, evidence away from the edit and different causes',()=>{
    const multi=pair('return price - credit + tax;', 'return price + credit - tax;');
    expect(deduplicateFindings(multi)).toHaveLength(2);
    const away=pair('return invoice.amount - credit;', 'return invoice.amount + credit;', 'invoice.amount');
    expect(away[1].changedEvidence).toBeUndefined();
    expect(deduplicateFindings(away)).toHaveLength(2);
    const [a,b]=pair('return gross - credit;', 'return gross + credit;');
    expect(deduplicateFindings([{...a,issueKind:'nullability'},{...b,issueKind:'boundary'}])).toHaveLength(2);
  });
  it('recognizes a single calculation across rewrites but not independent expressions',()=>{
    for(const [before,after] of [
      ['return Math.abs(x-y);','return x-y;'],
      ['return Math.max(0,x-y);','return Math.max(0,y-x);'],
      ['return cost - credit;','return cost + credit;']
    ]) {
      const [a,b]=pair(before,after);
      expect(deduplicateFindings([a,{...b,contractQuote:undefined}])).toHaveLength(1);
    }
  });
  it.each([
    ['return cb();', "TS2722 · Cannot invoke an object which is possibly 'undefined'."],
    ['return user.name.trim();', "TS18047 · 'user.name' is possibly 'null'."]
  ])('retains the compiler evidence once for %s',(codeSnippet,message)=>{
    const base={...verify()[0],codeSnippet,evidenceQuote:codeSnippet};
    const det={...base,category:'ast' as const,source:'ast-100' as const,ruleId:'ts-nullable-flow',message};
    expect(deduplicateFindings([{...base,issueKind:'nullability'},det])).toEqual([det]);
    expect(deduplicateFindings([{...base,issueKind:'other'},det])).toHaveLength(2);
  });
  it('requires independent references to the swapped method when one contract is missing',()=>{
    const [a,b]=pair('return rows.some(row=>row.valid);','return rows.every(row=>row.valid);',undefined,true);
    const left={...a,message:'The every method rejects mixed rows.',issueKind:'guard' as const};
    const right={...b,contractQuote:undefined,message:'every yêu cầu tất cả đều hợp lệ.'};
    expect(deduplicateFindings([left,right])).toHaveLength(1);
    expect(deduplicateFindings([left,{...right,message:'A problem elsewhere in the callback'}])).toHaveLength(2);
  });
  it('links the same changed slice end across providers, preserving the contract',()=>{
    const [a,b]=pair('return items.slice(0,2);','return items.slice(0,1);','items.slice(0,1)',true);
    const left={...a,issueKind:'boundary' as const,message:'slice() excludes the second item.'};
    const right={...b,message:'slice(0,1) chỉ trả một.',severity:'critical' as const};
    expect(deduplicateFindings([left,right])).toEqual([{...right,contractQuote:left.contractQuote}]);
    expect(deduplicateFindings([left,{...right,message:'Wrong input length'}])).toHaveLength(2);
    expect(deduplicateFindings([left,{...right,issueKind:'nullability'}])).toHaveLength(2);
    const nested=pair('return items.slice(0,2).join();','return items.slice(0,1).join();',undefined,true);
    expect(deduplicateFindings(nested.map(x=>({...x,message:'slice limit'})))).toHaveLength(2);
  });
  it('does not merge two distinct TypeScript errors on the same line',()=>{
    const after='return a.name + b.name;';
    const file=parseUnifiedDiff(['diff --git a/src/x.ts b/src/x.ts','--- a/src/x.ts','+++ b/src/x.ts',
      '@@ -1 +1 @@','-return a?.name + b?.name;','+'+after].join('\n'))[0];
    file.newContent=after;
    const findings=reviewChanges([file],DEFAULT_REVIEW_RULES,['a','b'].map(name=>({
      filePath:file.path,line:1,code:'TS18047',message:"'"+name+"' is possibly 'null'."})), 'run',new Map());
    expect(new Set(findings.map(f=>f.id)).size).toBe(2);
    expect(deduplicateFindings([...findings,...findings])).toHaveLength(2);
  });
});
