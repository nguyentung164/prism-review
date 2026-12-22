import ts from 'typescript';
import type { Finding, ParsedFileDiff } from '@prism/shared';

// Locate one contiguous edit inside an unambiguous replacement pair. Neither
// the provider nor its wording determines the edit coordinates.
export function changedEvidence(file: ParsedFileDiff, line: number, quote: string) {
  const hunk = file.hunks.find(h=>h.lines.some(l=>l.newLineNumber===line && l.type==='add'));
  if (!hunk || !quote) return;
  const i = hunk.lines.findIndex(l=>l.newLineNumber===line);
  let lo=i, hi=i;
  while (lo && hunk.lines[lo-1].type!=='context') lo--;
  while (hi+1<hunk.lines.length && hunk.lines[hi+1].type!=='context') hi++;
  const block=hunk.lines.slice(lo,hi+1);
  const removed=block.filter(l=>l.type==='del');
  const added=block.filter(l=>l.type==='add');
  if (removed.length!==added.length) return;
  const before=removed[added.indexOf(hunk.lines[i])].content.trim();
  const after=hunk.lines[i].content.trim();
  const start=after.indexOf(quote);
  if (start<0 || start!==after.lastIndexOf(quote) || Math.max(before.length,after.length)>2000) return;
  function tokens(text:string) {
    const scanner=ts.createScanner(ts.ScriptTarget.Latest,true,ts.LanguageVariant.Standard,text);
    const result=[];
    while (scanner.scan()!==ts.SyntaxKind.EndOfFileToken) {
      result.push({text:scanner.getTokenText(),start:scanner.getTokenPos(),end:scanner.getTextPos()});
    }
    return result;
  }
  const a=tokens(before), b=tokens(after);
  let first=0, last=b.length-1, oldLast=a.length-1;
  while (first<a.length && first<b.length && a[first].text===b[first].text) first++;
  while (oldLast>=first && last>=first && a[oldLast].text===b[last].text) {oldLast--;last--;}
  if (first>last || start>b[first].start || start+quote.length<b[last].end) return;
  // Do not assign one identity to several edits or independent statements.
  if (last!==first || oldLast>first || b.some((t,j)=>t.text===';' && j<b.length-1)) return;
  return [b[first].start,b[first].end].join('-');
}

// A literal argument edit is only unambiguous for a single direct call.
// Require both reports to identify the callee as well as cover the edited token.
function changedCallName(code:string, start:number, end:number) {
  const token=code.slice(start,end);
  if (/^[A-Za-z_$][\w$]*$/.test(token) && /^\s*\(/.test(code.slice(end))) return token;
  if (!/^\d+$/.test(token) || code.length>2000) return;
  const sf=ts.createSourceFile('argument.ts',code,ts.ScriptTarget.Latest,true);
  const stmt=sf.statements[0];
  if (sf.statements.length!==1 || !ts.isReturnStatement(stmt) || !stmt.expression ||
      !ts.isCallExpression(stmt.expression)) return;
  const call=stmt.expression;
  if (!call.arguments.every(arg=>ts.isNumericLiteral(arg)||ts.isIdentifier(arg)) ||
      !call.arguments.some(arg=>ts.isNumericLiteral(arg) && arg.getStart(sf)===start && arg.end===end)) return;
  const target=call.expression;
  if (ts.isIdentifier(target)) return target.text;
  if (ts.isPropertyAccessExpression(target) && ts.isIdentifier(target.expression)) return target.name.text;
}

export function sameEdit(a: Finding,b:Finding) {
  if (a.source===b.source || a.category!=='ai-logic' || b.category!==a.category ||
      !a.changedEvidence || a.changedEvidence!==b.changedEvidence || a.codeSnippet!==b.codeSnippet ||
      !a.codeSnippet || (a.ruleId!==b.ruleId && ![a.ruleId,b.ruleId].includes('ai-logic'))) return false;
  if (a.contractQuote && b.contractQuote && a.contractQuote!==b.contractQuote) return false;
  if (!a.contractQuote || !b.contractQuote) {
    // A missing contract on one report can be bridged only by two explicit
    // references to the same changed callee, not just overlapping code quotes.
    const [start,end]=a.changedEvidence.split('-').map(Number);
    const token=changedCallName(a.codeSnippet,start,end);
    if (!(a.contractQuote || b.contractQuote) || !token) return false;
    if (/^\d+$/.test(a.codeSnippet.slice(start,end)) &&
        ![a.issueKind,b.issueKind].every(kind=>kind==='boundary'||kind==='other')) return false;
    const mentions=(f:Finding)=>(f.title+' '+f.message).split(/[^\p{L}\p{N}_$]+/u).includes(token);
    if (!mentions(a) || !mentions(b)) return false;
  }
  if (a.issueKind!==b.issueKind && ![a.issueKind,b.issueKind].includes('other')) return false;
  // Even with the same edit, two separate diagnoses should survive if either
  // report has already been triaged differently.
  return a.decision===b.decision;
}

// A single scalar computation has only one output to compare with its contract.
// Exclude compound statements, dynamic calls, multiple branches and side effects.
function scalarReturn(text:string) {
  if (text.length>500 || !/^return\s/.test(text)) return false;
  const sf=ts.createSourceFile('expr.ts',text,ts.ScriptTarget.Latest,true);
  const stmt=sf.statements[0];
  if (sf.statements.length!==1 || !ts.isReturnStatement(stmt) || !stmt.expression) return false;
  const atom=(n:ts.Expression)=>ts.isIdentifier(n)||ts.isNumericLiteral(n);
  const arithmetic=(n:ts.Expression)=>ts.isBinaryExpression(n) && atom(n.left) && atom(n.right) &&
    ['+','-','*','/','%','<','>','<=','>=','===','!==','&&','||','??'].includes(n.operatorToken.getText());
  const x=stmt.expression;
  return arithmetic(x) || (ts.isCallExpression(x) && /^Math\.(floor|ceil|abs|round|trunc|min|max)$/.test(x.expression.getText())
    && x.arguments.filter(arithmetic).length<=1 && x.arguments.every(a=>atom(a)||arithmetic(a)));
}

export function sameComputation(a:Finding,b:Finding) {
  if (a.source===b.source || a.category!=='ai-logic' || a.decision!==b.decision ||
      !a.codeSnippet || a.codeSnippet!==b.codeSnippet || !a.evidenceQuote || !b.evidenceQuote ||
      !a.codeSnippet.includes(a.evidenceQuote) || !a.codeSnippet.includes(b.evidenceQuote) ||
      !(a.contractQuote || b.contractQuote) || a.issueKind==='nullability' || b.issueKind==='nullability') return false;
  if (a.ruleId!==b.ruleId && ![a.ruleId,b.ruleId].includes('ai-logic')) return false;
  if (a.issueKind!==b.issueKind && ![a.issueKind,b.issueKind].includes('other')) return false;
  if (!a.evidenceQuote.includes(b.evidenceQuote) && !b.evidenceQuote.includes(a.evidenceQuote)) return false;
  return scalarReturn(a.codeSnippet);
}

export function sameNullableReceiver(det:Finding,ai:Finding) {
  const code=det.codeSnippet;
  if (!code || ai.codeSnippet!==code || !ai.evidenceQuote || !code.includes(ai.evidenceQuote) ||
      ai.issueKind!=='nullability' || det.ruleId!=='ts-nullable-flow') return false;
  // A bare callback invocation has no other possible receiver.
  const call=code.match(/^return\s+([\w$]+)\(\)\s*;?$/);
  if (call && /^TS272[123]\b/.test(det.message)) return ai.evidenceQuote.includes(call[1]);
  const symbol=det.message.match(/^TS1804[789] · '([\w$]+(?:\.[\w$]+)*)'/)?.[1];
  if (!symbol) return false;
  const token=code.match(/^return\s+([\w$]+(?:\.[\w$]+)+)(?:\(\))?\s*;?$/)?.[1];
  return !!token && token.slice(0,token.lastIndexOf('.'))===symbol && ai.evidenceQuote.includes(token);
}
