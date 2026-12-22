import {createHash} from 'node:crypto';
import {createRequire} from 'node:module';
import {readFileSync,writeFileSync,mkdirSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {execFileSync} from 'node:child_process';
import {isDeepStrictEqual} from 'node:util';
import {score} from './score.mjs';

const ts=createRequire(new URL('../../packages/engine/package.json',import.meta.url))('typescript');
const provider=process.argv[2]??'ast-only';
if(!['both','ast-only'].includes(provider)) throw Error('Expected ast-only or both');
const suite=process.argv[3] ?? 'v1';
if(!['v1','v2','v3'].includes(suite)) throw Error('Expected v1, v2 or v3');
const bytes=readFileSync(new URL(suite==='v1'?'./cases.json':'./cases-'+suite+'.json',import.meta.url));
const digest=createHash('sha256').update(bytes).digest('hex');
if(digest!==(suite==='v3'?'b2c5d6edb419f1cb54192fffb858f638837c47f38ee626126ce1824494b1d9e1':suite==='v2'?'2cff1f391b94e9e2933bc50b46fd81b352f3778be72ae1325ff1ead2092b3650':'301d522034be96059d89d24ca423b2111dde50f6cccd468c21eb7b48c0e1a43d')) throw Error('Frozen cases changed');
const cases=JSON.parse(bytes);
const temp=mkdtempSync(join(tmpdir(),'prism-blind-'));
const repo=join(temp,'sample');
const git=(...args)=>execFileSync('git',['-c','core.hooksPath='+join(temp,'hooks'),'-c','user.name=Benchmark','-c','user.email=bench@example.invalid','-c','commit.gpgsign=false',...args],{cwd:repo});
const labels=[];
try {
  mkdirSync(repo);
  git('init','-q','-b','main');
  writeFileSync(join(repo,'tsconfig.json'),JSON.stringify({compilerOptions:{strict:true,target:'ES2022'}}));
  for(const version of [3,4]){
    if(version===4) git('switch','-qc','review');
    for(let i=0;i<cases.length;i+=6){
      const filePath='module'+(i/6+1)+'.ts';
      let code='';
      const group=cases.slice(i,i+6);
      for(const row of group) {
        const [id,params,requirement]=row;
        if(version===4)labels.push({id,filePath,line:code.split('\n').length+2,kind:row[6],critical:row[7],bug:!!row[6]});
        code+='// '+requirement+'\nexport function '+id+'('+params+') {\n  return '+row[version]+';\n}\n\n';
      }
      // Run only the frozen synthetic functions. No PR text or model output is executed.
      const js=ts.transpileModule(code,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}}).outputText;
      const mod=await import('data:text/javascript;base64,'+Buffer.from(js).toString('base64'));
      for(const [id,,,,,tests,kind] of group){
        const outcomes=tests.map(([args,want])=>{
          try {
            const actual=mod[id](...structuredClone(args));
            return {args,want,actual,ok:isDeepStrictEqual(actual,want)};
          } catch(error){return {args,want,error:error.message,ok:false};}
        });
        const failures=tests.filter((_,index)=>!outcomes[index].ok);
        if(version===4) labels.find(l=>l.id===id).outcomes=outcomes;
        if(Boolean(failures.length)!==(version===4 && !!kind))throw Error('Invalid oracle '+id);
        if(version===4)labels.find(l=>l.id===id).failingInputs=failures;
      }
      writeFileSync(join(repo,filePath),code);
    }
    git('add','.'); git('commit','-qm',version===3?'baseline':'update routines');
  }
  execFileSync(process.execPath,[fileURLToPath(new URL('../eval-real-repo.mjs',import.meta.url)),
    '--repo',repo,'--base','main','--head','review','--provider',provider,'--out-dir',temp,'--benchmark-details'],{stdio:'inherit'});
  const r=JSON.parse(readFileSync(join(temp,'eval-sample-latest.json'),'utf8'));
  const missing=labels.filter(l=>!r.reviewedLines.includes(l.filePath+':'+l.line));
  if(missing.length || r.astWarnings.length || !r.compilerCheck?.ran || r.compilerCheck.error ||
    (provider==='both' && (!r.aiUsage?.byProvider?.claude?.batches || !r.aiUsage?.byProvider?.codex?.batches ||
      r.aiUsage.liveBatches<2 || r.failedBatches.length)))throw Error('Incomplete review. No score. '+JSON.stringify({missing,failed:r.failedBatches}));
  const result=score(labels,r.locations);
  const dir=resolve('.prism-cache/holdout');
  mkdirSync(dir,{recursive:true});
  const path=join(dir,suite+'-'+provider+'-'+Date.now()+'.json');
  writeFileSync(path,JSON.stringify({suite,digest,provider,timestamp:r.timestamp,aiUsage:r.aiUsage,labels,...result},null,2)+'\n');
  console.log(path, result.precision,result.recall,result.criticalRecall,result.missed);
}finally{rmSync(temp,{recursive:true,force:true});}
