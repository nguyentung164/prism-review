// Labelled AST rule controls. Every line without a marker is a clean control for the scored rules.
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {mkdirSync,mkdtempSync,readdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join,relative} from 'node:path';
import {fileURLToPath} from 'node:url';

const here=dirname(fileURLToPath(import.meta.url));
const suite=process.argv[2]??'v1', out=process.argv[3];
const root=join(here,suite);
const SCORED=new Set(['ng-rxjs-subscribe-leak','ng-nested-subscribe','ts-explicit-any-or-ignore','ts-console-log',
  'ng-missing-onpush','ng-component-direct-http','ng-for-missing-track','ng-template-method-call','ng-xss-innerhtml',
  'scss-hardcoded-hex','ng-effect-signal-write']);
const MARK=/\s*(?:\/\/!|<!--!|\/\*!)\s*([\w-]+)(?::(\w+))?\s*(?:-->|\*\/)?\s*$/;
const files=readdirSync(root,{recursive:true,withFileTypes:true}).filter(e=>e.isFile()).map(e=>join(e.parentPath,e.name)).sort();
const temp=mkdtempSync(join(tmpdir(),'prism-ast-')), repo=join(temp,'shop');
const git=(...a)=>execFileSync('git',['-c','core.hooksPath='+join(temp,'hooks'),'-c','user.name=Benchmark','-c','user.email=bench@example.invalid','-c','commit.gpgsign=false',...a],{cwd:repo});
const labels=[], hash=createHash('sha256'), text=new Map();
try {
  mkdirSync(repo); git('init','-q','-b','main');
  writeFileSync(join(repo,'package.json'),JSON.stringify({name:'shop',dependencies:{'@angular/core':'^19.0.0',rxjs:'^7.8.0'}}));
  git('add','.'); git('commit','-qm','baseline'); git('switch','-qc','review');
  let lines=0;
  for (const f of files) {
    const path=relative(root,f), raw=readFileSync(f,'utf8');
    hash.update(path+'\0'+raw+'\0');
    const clean=raw.split('\n').map((l,i)=>{
      const m=l.match(MARK);
      if (l.trim()) lines++;
      if (!m) return l;
      if (!SCORED.has(m[1])) throw Error('Unknown rule '+m[1]);
      labels.push({path,line:i+1,ruleId:m[1],severity:m[2]});
      return l.slice(0,m.index);
    });
    text.set(path,clean);
    mkdirSync(dirname(join(repo,path)),{recursive:true});
    writeFileSync(join(repo,path),clean.join('\n'));
  }
  git('add','.'); git('commit','-qm','add shop screens');
  execFileSync(process.execPath,[join(here,'../eval-real-repo.mjs'),'--repo',repo,'--base','main','--head','review',
    '--provider','ast-only','--out-dir',temp,'--benchmark-details'],{stdio:'pipe'});
  const r=JSON.parse(readFileSync(join(temp,'eval-shop-latest.json'),'utf8'));
  if (r.astWarnings.length) throw Error('Incomplete AST pass: '+r.astWarnings.join('; '));
  const key=x=>(x.path??x.filePath)+':'+x.line+' '+x.ruleId;
  const reports=r.locations.filter(f=>!f.shadow && SCORED.has(f.ruleId));
  const want=new Map(labels.map(l=>[key(l),l])), seen=new Set();
  const show=x=>key(x)+'  '+text.get(x.path??x.filePath)[x.line-1].trim();
  const extra=reports.filter(f=>{const k=key(f); if(!want.has(k)||seen.has(k)) return true; seen.add(k);});
  const missed=labels.filter(l=>!seen.has(key(l)));
  const severity=reports.filter(f=>want.get(key(f))?.severity && want.get(key(f)).severity!==f.severity)
    .map(f=>show(f)+'  expected '+want.get(key(f)).severity+', got '+f.severity);
  const result={suite,digest:hash.digest('hex'),labels:labels.length,cleanLines:lines-labels.length,reports:reports.length,
    precision:reports.length?(reports.length-extra.length)/reports.length:null,recall:seen.size/labels.length,
    falseAlarms:extra.map(show),missed:missed.map(show),wrongSeverity:severity};
  if (out) writeFileSync(out,JSON.stringify(result,null,2)+'\n');
  console.log(JSON.stringify(result,null,2));
  if (extra.length||missed.length||severity.length) process.exitCode=1;
} finally { rmSync(temp,{recursive:true,force:true}); }
