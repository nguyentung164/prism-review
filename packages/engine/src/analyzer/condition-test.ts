import ts from 'typescript';
import type { ParsedFileDiff } from '@prism/shared';

// Emit only literal values and allowlisted operators. Never execute arbitrary PR text.
export function conditionTest(file: ParsedFileDiff, line: number) {
  if (!file.newContent || file.newContent.length > 1_000_000 || !/\.[cm]?[jt]sx?$/i.test(file.path)) return;
  const hunk = file.hunks.find(h=>h.lines.some(l=>l.newLineNumber===line && l.type==='add'));
  if (!hunk) return;
  const index = hunk.lines.findIndex(l=>l.newLineNumber===line);
  let start = index, end = index;
  while (start && hunk.lines[start-1].type !== 'context') start--;
  while (end+1<hunk.lines.length && hunk.lines[end+1].type !== 'context') end++;
  const span = hunk.lines.slice(start,end+1);
  const removed = span.filter(l=>l.type==='del');
  const added = span.filter(l=>l.type==='add');
  if (removed.length !== added.length) return;
  const before = removed[added.indexOf(hunk.lines[index])]?.content;
  const after = hunk.lines[index].content;
  if (!before) return;
  const source = ts.createSourceFile(file.path,file.newContent,ts.ScriptTarget.Latest,true);
  const tests: string[] = [];
  function visit(node: ts.Node) {
    if (ts.isIfStatement(node) || ts.isConditionalExpression(node)) {
      const cond = ts.isIfStatement(node) ? node.expression : node.condition;
      if (ts.isBinaryExpression(cond) && ts.isIdentifier(cond.left)) {
        const token = cond.operatorToken;
        const pos = source.getLineAndCharacterOfPosition(token.getStart(source));
        const op = token.getText(source);
        const old = new Map([['&&','||'],['||','&&'],['>','>='],['>=','>'],['<','<='],['<=','<']]).get(op);
        if (old && pos.line+1 === line && before === after.slice(0,pos.character)+old+after.slice(pos.character+op.length)) {
          const bool = op==='&&' || op==='||';
          const number = ts.isNumericLiteral(cond.right) ? Number(cond.right.text) : NaN;
          if (bool ? ts.isIdentifier(cond.right) && cond.left.text !== cond.right.text : Number.isSafeInteger(number)) {
            const a = bool ? 'true' : String(number);
            const b = bool ? 'false' : String(number);
            const expected = bool ? old==='||' : old.includes('=');
            tests.push("const assert = require('node:assert/strict');\n" +
              'assert.equal(' + a+' '+old+' '+b+', '+expected+'); // base\n' +
              'assert.equal(' + a+' '+op+' '+b+', '+expected+'); // head');
          }
        }
      }
    }
    ts.forEachChild(node,visit);
  }
  visit(source);
  return tests.length===1 ? tests[0] : undefined;
}
