// Offline replay. Never check out commits or infer defect labels from commit titles.
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const root = resolve(process.argv[2] ?? '.');
const input = process.argv[3] ?? '5';
const git = (...args) => execFileSync('git', ['-C', root, ...args], {encoding:'utf8'}).trim();
const commit = ref => {
  if (!/^[0-9a-f]{7,40}$/i.test(ref)) throw Error('Expected a commit hash');
  return git('rev-parse', '--verify', ref + '^{commit}');
};
const samples = /^\d+$/.test(input)
  ? git('log','--first-parent','--format=%P %H','-n',input,'--','*.ts','*.tsx','*.html')
    .split('\n').filter(line => line.includes(' ')).map(line => {
      const ids = line.split(' ');
      return {base:ids[0], head:ids.at(-1)};
    })
  : JSON.parse(readFileSync(input,'utf8'));
if (!Array.isArray(samples) || !samples.length) throw Error('No historical pairs to review');
const out = resolve('.prism-cache/history');
mkdirSync(out, {recursive:true});
const rows = [];
const seen = new Set();
for (const sample of samples) {
  const base = commit(sample.base), head = commit(sample.head);
  if (base === head || seen.has(base + head)) throw Error('Duplicate or empty range');
  seen.add(base + head);
  const dir = mkdtempSync(join(tmpdir(),'prism-history-'));
  try {
    const args = [fileURLToPath(new URL('./eval-real-repo.mjs',import.meta.url)), '--repo',root,
      '--base',base,'--head',head,'--out-dir',dir,'--provider','ast-only','--no-enforce'];
    if (sample.golden) {
      if (!sample.golden.mustCatch?.length && !sample.golden.mustBeClean?.length) throw Error('Empty golden labels');
      const spec = join(dir,'labels.json');
      writeFileSync(spec, JSON.stringify({minRecall:1,...sample.golden}));
      args.push('--golden',spec);
    }
    execFileSync(process.execPath,args,{stdio:['ignore','ignore','inherit']});
    const file = readdirSync(dir).find(name => name.endsWith('-latest.json'));
    const report = JSON.parse(readFileSync(join(dir,file),'utf8'));
    rows.push({base,head,files:report.summary.totalFiles,findings:report.findingsTotal,
      compiler:report.compilerCheck?.ran ?? false, compilerError:report.compilerCheck?.error ?? null, unconfiguredJsFiles:report.compilerCheck?.unconfiguredJsFiles ?? 0, warnings:report.astWarnings?.length ?? 0, golden:report.golden});
  } catch (error) {
    console.error(head, error.message);
    rows.push({base,head,failed:true});
  } finally { rmSync(dir,{recursive:true,force:true}); }
}
const labelled = rows.filter(row => row.golden);
const summary = {ranges: rows.length, labelled: labelled.length, failed: rows.filter(r =>
  r.failed || r.compilerError || r.warnings || r.golden?.passed === false).length,
  matched: labelled.reduce((n,r) => n+r.golden.matchedCount,0),
  expected: labelled.reduce((n,r) => n+r.golden.totalMustCatch,0),
  unexpected: labelled.reduce((n,r) => n+r.golden.falsePositiveCount,0)};
writeFileSync(join(out,'latest.json'),JSON.stringify({summary,rows},null,2)+'\n');
console.log(summary);
if (summary.failed) process.exitCode=1;
