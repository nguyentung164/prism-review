// Score visible reports once per defect. A disputed finding is still visible to the user.
export function interval(hits,n) {
  if (!n) return null;
  const z=1.96, p=hits/n, k=z*z/n, radius=z*Math.sqrt(p*(1-p)/n+k/(4*n));
  return {hits,n,rate:p,low:Math.max(0,(p+k/2-radius)/(1+k)),high:Math.min(1,(p+k/2+radius)/(1+k))};
}

export function score(labels,reports) {
  const visible=reports.filter(r=>!r.shadow);
  const defects=labels.filter(l=>l.bug);
  const controls=labels.filter(l=>!l.bug);
  const matched=new Set();
  const predictions=visible.map(r=>{
    const label=labels.find(l=>l.filePath===r.filePath && l.line===r.line);
    const hit=!!label?.bug && !matched.has(label.id) && r.evidenceOrigin==='added' &&
      (r.ruleId==='ts-nullable-flow' ? label.kind==='nullability' :
       ['claude-cli','codex-cli'].includes(r.source) && r.category==='ai-logic');
    if (hit) matched.add(label.id);
    return {...r,id:label?.id,hit};
  });
  const critical=defects.filter(l=>l.critical);
  const missed=defects.filter(l=>!matched.has(l.id));
  const ai=predictions.filter(p=>['claude-cli','codex-cli'].includes(p.source));
  const brier=key=>ai.length ? ai.reduce((sum,p)=>sum+(p[key]-Number(p.hit))**2,0)/ai.length : null;
  return {precision:interval(matched.size,visible.length),recall:interval(matched.size,defects.length),
    criticalRecall:interval(critical.filter(l=>matched.has(l.id)).length,critical.length),
    cleanCaseAlarmRate:interval(controls.filter(l=>predictions.some(p=>p.id===l.id)).length,controls.length),
    aiConfidence:{n:ai.length,rawBrier:brier('rawConfidence'),adjustedBrier:brier('confidence')},
    missed:missed.map(l=>l.id),criticalMissed:missed.filter(l=>l.critical).map(l=>l.id),
    shadow:reports.filter(r=>r.shadow),predictions};
}
