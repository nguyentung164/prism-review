import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Finding, RulePrecisionStats } from '@prism/shared';
import { calibrate,recordCritique } from '../ai/critique.js';
import { conditionTest } from '../analyzer/condition-test.js';
import { parseUnifiedDiff } from '../git/diff-parser.js';
import { applyFindingFixToLocalFile } from '../rules/local-patch.js';

const sample = () => ({id:'test',ruleId:'ai-logic',source:'codex-cli',confidence:.9,
  filePath:'a.ts',line:1,side:'RIGHT',decision:'pending',codeSnippet:'export const n = 1;',title:'test'} as Finding);

describe('review assurance',()=>{
  it('requires independent, unique and grounded critique',()=>{
    const f = sample();
    const r = {id:f.id,reason:'An earlier guard prevents this.',status:'dispute',quote:f.codeSnippet};
    recordCritique([f],'codex-cli',[r],()=>true);
    recordCritique([f],'claude-cli',[r,r],()=>true);
    recordCritique([f],'claude-cli',[{...r,quote:'invented'}],()=>true);
    recordCritique([f],'claude-cli',[r],()=>false);
    expect(f.crossExam).toBeUndefined();
    recordCritique([f],'claude-cli',[r],()=>true);
    expect(f.crossExam?.recommendedAction).toBe('review-human');
    expect(f.decision).toBe('pending');
  });
  it('never penalizes dismissal alone or recalibrates a score twice',()=>{
    const f = sample();
    const stats = {accepted:4,dismissed:100,falsePositives:0} as RulePrecisionStats;
    calibrate(f,stats);
    expect(f.confidence).toBe(.9);
    stats.falsePositives=16;
    calibrate(f,stats);
    const first = f.confidence;
    expect(first).toBeLessThan(.9);
    calibrate(f,stats);
    expect(f.confidence).toBe(first);
  });
  it.each([['a && b','a || b'],['n >= 100','n > 100']])('reproduces %s → %s with literal inputs',(old,next)=>{
    const file = parseUnifiedDiff(['diff --git a/a.ts b/a.ts','--- a/a.ts','+++ b/a.ts','@@ -1 +1 @@',
      '-if ('+old+') pay();','+if ('+next+') pay();'].join('\n'))[0];
    file.newContent='if ('+next+') pay();';
    const script=conditionTest(file,1)!;
    expect(script).toContain('assert.equal');
    expect(spawnSync(process.execPath,['-e',script.split('\n').slice(0,2).join('\n')]).status).toBe(0);
    expect(spawnSync(process.execPath,['-e',script]).stderr.toString()).toContain('ERR_ASSERTION');
  });
  it('blocks consumer regressions, rolls back failed tests and preserves intervening edits',async()=>{
    const root = realpathSync.native(mkdtempSync(path.join(tmpdir(),'prism-fix-')));
    const file = path.join(root,'a.ts');
    const original = 'export const n = 1;\n';
    const previous=process.env.PRISM_FIX_TEST_COMMANDS;
    const apply = (code:string)=>applyFindingFixToLocalFile({repoPath:root,finding:sample(),suggestedCodeOverride:code});
    try {
      writeFileSync(file,original);
      writeFileSync(path.join(root,'tsconfig.json'),'{"compilerOptions":{"strict":true}}');
      writeFileSync(path.join(root,'consumer.ts'),"import {n} from './a'; const count:number = n;");
      await expect(apply("export const n = 'wrong';")).rejects.toThrow(/TypeScript/);
      expect(readFileSync(file,'utf8')).toBe(original);
      process.env.PRISM_FIX_TEST_COMMANDS=JSON.stringify({[root]:[process.execPath,'-e','process.exit(1)']});
      await expect(apply('export const n = 2;')).rejects.toThrow(/restored/);
      expect(readFileSync(file,'utf8')).toBe(original);
      process.env.PRISM_FIX_TEST_COMMANDS=JSON.stringify({[root]:[process.execPath,'-e',"require('fs').writeFileSync('a.ts','concurrent'); process.exit(1)"]});
      await expect(apply('export const n = 3;')).rejects.toThrow(/Manual recovery/);
      expect(readFileSync(file,'utf8')).toBe('concurrent');
    } finally {
      if (previous===undefined) delete process.env.PRISM_FIX_TEST_COMMANDS;
      else process.env.PRISM_FIX_TEST_COMMANDS=previous;
      rmSync(root,{recursive:true,force:true});
    }
  });
});

describe('checked examples and independent reasoning',()=>{
  it('requires an input, observable consequence and counterargument before consensus',()=>{
    const f=sample();
    const r={id:f.id,status:'confirm',reason:'The discount is applied twice.',quote:f.codeSnippet};
    recordCritique([f],'claude-cli',[r],()=>true);
    expect(f.crossExam?.status).toBe('single-model');
    recordCritique([f],'claude-cli',[{...r,trigger:'two items',impact:'two discounts',counterargument:'the guard only checks quantity'}],()=>true);
    expect(f.crossExam?.status).toBe('verified-consensus');
  });
  it('uses a stable pre-existing contract, verifies both functions and skips unsafe calls',async()=>{
    const {reviewChanges}=await import('../analyzer/change-evidence.js');
    const {DEFAULT_REVIEW_RULES}=await import('@prism/shared');
    function review(expected:number, next:string){
      const lines=['// @example hours(120) => '+expected,'export function hours(n: number) {',
        '  const minutes = n / 60;', '  if (n < 0) return 0;', '  return '+next+';', '}'];
      const file=parseUnifiedDiff(['diff --git a/a.ts b/a.ts','--- a/a.ts','+++ b/a.ts','@@ -1,6 +1,6 @@',
        ...lines.slice(0,4).map(l=>' '+l),'-  return minutes;', '+'+lines[4], ' }'].join('\n'))[0];
      file.newContent=lines.join('\n');
      return reviewChanges([file],DEFAULT_REVIEW_RULES,[],'test',new Map());
    }
    const r=review(2,'minutes + 1');
    expect(r).toMatchObject([{ruleId:'ts-example-regression',line:5}]);
    expect(r[0].conditionTest).toContain('hours(120), 2');
    expect(review(3,'minutes + 1')).toEqual([]);
    expect(review(2,'minutes * 1')).toEqual([]);
    expect(review(2,'unknownCall()')).toEqual([]);
  });
});

describe('AST sequence examples',()=>{
  async function review(input:string,expected:string,old:string,next:string) {
    const {checkExamples}=await import('../analyzer/function-example.js');
    const lines=['// extra header','// @example sample('+input+') => '+expected,
      'export function sample(xs: string[]) {','  return '+next+';','}'];
    const file=parseUnifiedDiff(['diff --git a/a.ts b/a.ts','--- a/a.ts','+++ b/a.ts','@@ -1,4 +1,5 @@',
      '+'+lines[0],' '+lines[1],' '+lines[2],'-  return '+old+';','+'+lines[3],' }'].join('\n'))[0];
    file.newContent=lines.join('\n');
    return checkExamples(file);
  }
  it('reproduces a shorter slice even after an unrelated insertion',async()=>{
    const [proof]=await review('["A","B","C"]','["A","B"]','xs.slice(0,2)','xs.slice(0,1)');
    expect(proof).toMatchObject({line:4,expected:['A','B'],actual:['A']});
    const run=(end:number)=>spawnSync(process.execPath,['-e',
      'function sample(xs){return xs.slice(0,'+end+')}\n'+proof.test]);
    expect(run(2).status).toBe(0);
    expect(run(1).stderr.toString()).toContain('ERR_ASSERTION');
  });
  it('distinguishes negative bounds, indexed access and size changes',async()=>{
    expect(await review('["A","B"]','"B"','xs[xs.length-1]','xs[0]')).toHaveLength(1);
    expect(await review('["A","B"]','["B"]','xs.slice(-1)','xs.slice(-2)')).toHaveLength(1);
    expect(await review('["A","B"]','2','xs.length','xs.slice(1).length')).toHaveLength(1);
  });
  it('does not flag equivalent output, bad baselines or dynamic calls',async()=>{
    for(const next of ['xs.slice(0,2)','xs.slice(0,unknown())','xs.splice(0,1)','xs.map(x=>x)']) {
      expect(await review('["a","b"]','["a","b"]','xs.slice()',next)).toEqual([]);
    }
    expect(await review('["a","b"]','["a"]','xs.slice()','xs.slice(1)')).toEqual([]);
    expect(await review('[]','0','xs.length','xs.length * -1')).toEqual([]);
  });
});
