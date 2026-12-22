import {test} from 'node:test';
import assert from 'node:assert/strict';
import {score,interval} from './score.mjs';

test('count one match per defect, no shadow credit, all visible extras count',()=>{
  const labels=[{filePath:'f',line:1,id:'x',bug:true},{filePath:'f',line:2,id:'y',bug:true,critical:true},{filePath:'f',line:3,id:'z',bug:false}];
  const r={filePath:'f',line:1,ruleId:'ai-logic',source:'codex-cli',category:'ai-logic',evidenceOrigin:'added',confidence:.8,rawConfidence:.9};
  const s=score(labels,[r,r,{...r,line:2,shadow:true},{...r,line:3},{...r,line:5}]);
  assert.equal(s.precision.rate,.25);
  assert.equal(s.recall.rate,.5);
  assert.equal(s.cleanCaseAlarmRate.rate,1);
  assert.deepEqual(s.criticalMissed,['y']);
  assert.ok(s.aiConfidence.adjustedBrier<s.aiConfidence.rawBrier);
  assert.equal(interval(0,0),null);
  assert.equal(score(labels,[]).precision,null);
});
