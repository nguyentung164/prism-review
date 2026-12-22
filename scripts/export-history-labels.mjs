// Local, read-only. Export only resolved decisions, without snippets, messages or developer identities.
import { DatabaseSync } from 'node:sqlite';
import { realpathSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join,resolve } from 'node:path';

const root = realpathSync(process.argv[2] ?? '.');
const db = new DatabaseSync(process.env.PRISM_DB_PATH || join(homedir(),'.prism-review','prism.db'),{readOnly:true});
const groups = new Map();
try {
  const query = db.prepare(`SELECT r.id,r.data_json FROM review_runs r WHERE r.repo_path=?
    AND r.status='completed' AND EXISTS (SELECT 1 FROM finding_decisions d WHERE d.run_id=r.id
      AND d.decision IN ('accepted','false-positive')) ORDER BY r.completed_at DESC`);
  const decisions = db.prepare('SELECT finding_id,decision FROM finding_decisions WHERE run_id=?');
  const valid = sha => typeof sha==='string' && /^[a-f0-9]{40}$/i.test(sha);
  for (const row of query.iterate(root)) {
    const run = JSON.parse(row.data_json);
    const base = run.pr?.baseCommitSha, head = run.headCommitSha;
    if (!valid(base) || !valid(head) || base===head || run.pr.source==='working-tree') continue;
    const key = base + head;
    const group = groups.get(key) ?? {base,head,labels:new Map()};
    const byId = new Map(run.findings.map(f=>[f.id,f]));
    for (const d of decisions.all(row.id)) {
      const f = byId.get(d.finding_id);
      if (!f || f.side!=='RIGHT' || !['ast-100','custom-rule','repo-dna'].includes(f.source)) continue;
      if (!['accepted','false-positive'].includes(d.decision)) continue;
      if (!run.units.some(u=>u.files.some(file=>file.path===f.filePath &&
        file.hunks.some(h=>h.lines.some(l=>l.type==='add' && l.newLineNumber===f.line))))) continue;
      const label = {filePath:f.filePath,ruleId:f.ruleId,source:f.source,line:f.line,shadow:Boolean(f.shadow)};
      const identity = JSON.stringify(label);
      const previous = group.labels.get(identity);
      if (previous && previous.decision!==d.decision) group.labels.set(identity,{decision:'conflict'});
      else group.labels.set(identity,{decision:d.decision,label});
    }
    groups.set(key,group);
  }
} finally { db.close(); }
const samples = [];
for (const {base,head,labels} of groups.values()) {
  const golden = {mustCatch:[], mustBeClean:[]};
  for (const {decision,label} of labels.values()) {
    if (!label) continue;
    golden[decision==='accepted'?'mustCatch':'mustBeClean'].push({...label,id:label.ruleId+'@'+label.filePath+'#'+label.line});
  }
  if (golden.mustCatch.length || golden.mustBeClean.length) samples.push({base,head,golden});
}
const out=resolve('.prism-cache/history');
mkdirSync(out,{recursive:true});
writeFileSync(join(out,'decisions.json'),JSON.stringify(samples,null,2)+'\n');
console.log(samples.length+' labelled commit pairs. Check labels before using them as ground truth.');
