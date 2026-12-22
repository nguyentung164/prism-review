import { describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { FalsePositiveSuppression } from '@prism/shared';
import { matchDocumentedCriterion, selectScopedFeedback } from '../ai/batch-reviewer.js';
import { loadRepoGuidelinesBundle } from '../rules/repo-guidelines.js';
import { groupIntoAngularUnits } from '../analyzer/triplet-grouper.js';
import { parseUnifiedDiff } from '../git/diff-parser.js';

describe('Review context', () => {
  it('prefers same-code feedback to newer unrelated exceptions and respects scope', () => {
    const {units} = groupIntoAngularUnits(parseUnifiedDiff(['diff --git a/src/x.ts b/src/x.ts',
      '--- a/src/x.ts','+++ b/src/x.ts','@@ -1 +1 @@','-charge(oldValue);','+charge(newValue);'].join('\n')));
    const base: FalsePositiveSuppression = {id:'line',ruleId:'ai-logic', scope:'line',
      filePattern:'src/x.ts', symbolOrSnippet:'charge(newValue);', reason:'allowed',createdAt:'2025-01-01'};
    const feedback: FalsePositiveSuppression[] = [
      {...base,id:'other',filePattern:'src/y.ts'}, {...base,id:'deleted',symbolOrSnippet:'charge(oldValue);'},
      {...base,id:'all',scope:'repo',filePattern:'*',createdAt:'2026-01-01'},
      {...base,id:'folder',scope:'folder',filePattern:'src/**'}, base];
    expect(selectScopedFeedback(units,feedback).map(s=>s.id)).toEqual(['line','folder','all']);
  });

  it('accepts only exact visible Jira criteria in the right module', async () => {
    const root = mkdtempSync(path.join(tmpdir(),'prism-criteria-'));
    try {
      const file = path.join(root, 'issue.json');
      const text = 'Free shipping applies from 100 credits inclusive.';
      writeFileSync(file,JSON.stringify({key:'SHOP-22',fields:{description:'unrelated',customfield_14:{
        type:'doc',content:[{type:'paragraph',content:[{type:'text',text}]}]}}}));
      const cli = fileURLToPath(new URL('../../../../scripts/jira-criteria.mjs',import.meta.url));
      const md = execFileSync(process.execPath,[cli,file,'customfield_14'],{encoding:'utf8'});
      const quote = '[AC SHOP-22] ' + text;
      expect(md.trim()).toBe('- ' + quote);
      mkdirSync(path.join(root,'checkout'));
      writeFileSync(path.join(root,'checkout/REVIEW.md'),md);
      const bundle = await loadRepoGuidelinesBundle(root);
      const guidelines = bundle.resolveForFiles(['checkout/order.ts']);
      expect(matchDocumentedCriterion(quote,guidelines,guidelines)).toBe(quote);
      expect(matchDocumentedCriterion(quote,bundle.resolveForFiles(['profile/user.ts']),guidelines)).toBeUndefined();
      expect(matchDocumentedCriterion(quote,guidelines,'')).toBeUndefined();
      expect(matchDocumentedCriterion(quote.replace('100','101'),guidelines,guidelines)).toBeUndefined();
    } finally {
      rmSync(root,{recursive:true,force:true});
    }
  });
});
