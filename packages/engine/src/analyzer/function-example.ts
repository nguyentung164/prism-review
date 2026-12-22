import { isDeepStrictEqual } from 'node:util';
import ts from 'typescript';
import type { ParsedFileDiff } from '@prism/shared';

type Scalar = number | boolean | string | null;
const scalar = (x: unknown): x is Scalar => x === null || typeof x === 'boolean' ||
  (typeof x === 'string' && x.length <= 120) || (typeof x === 'number' && Number.isFinite(x));

type Value = Scalar | Scalar[];
const value = (x: unknown): x is Value => scalar(x) ||
  (Array.isArray(x) && x.length <= 64 && x.every(scalar));

// Interpret only allowlisted operations over local JSON values. Never call a method supplied by PR code.
function evaluate(node: ts.Expression, env: Map<string,Value>, depth=0): Value {
  if (depth > 20) throw Error('depth');
  const read = (x:ts.Expression) => evaluate(x,env,depth+1);
  if (ts.isParenthesizedExpression(node)) return read(node.expression);
  if (ts.isIdentifier(node) && env.has(node.text)) return env.get(node.text)!;
  if (ts.isNumericLiteral(node)) return Number(node.text);
  if (ts.isStringLiteral(node)) return node.text;
  if (node.kind===ts.SyntaxKind.TrueKeyword) return true;
  if (node.kind===ts.SyntaxKind.FalseKeyword) return false;
  if (node.kind===ts.SyntaxKind.NullKeyword) return null;
  if (ts.isPrefixUnaryExpression(node) && node.operator===ts.SyntaxKind.MinusToken) {
    const arg=read(node.operand);
    if (typeof arg==='number') return -arg;
  }
  if (ts.isArrayLiteralExpression(node) && node.elements.length<=64) {
    const items=node.elements.map(read);
    if (items.every(scalar)) return items;
  }
  if (ts.isPropertyAccessExpression(node) && node.name.text==='length') {
    const sequence=read(node.expression);
    if (typeof sequence==='string' || Array.isArray(sequence)) return sequence.length;
  }
  if (ts.isElementAccessExpression(node)) {
    const sequence=read(node.expression), index=read(node.argumentExpression);
    if ((typeof sequence==='string' || Array.isArray(sequence)) && typeof index==='number' &&
        Number.isSafeInteger(index) && index>=0 && index<sequence.length) return sequence[index];
  }
  if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text==='slice' && node.arguments.length<=2) {
    const sequence=read(node.expression.expression);
    const bounds=node.arguments.map(read);
    if ((typeof sequence==='string' || Array.isArray(sequence)) &&
        bounds.every((n): n is number=>typeof n==='number' && Number.isSafeInteger(n))) {
      return sequence.slice(bounds[0],bounds[1]);
    }
  }
  if (ts.isConditionalExpression(node)) return read(node.condition)?read(node.whenTrue):read(node.whenFalse);
  if (ts.isPrefixUnaryExpression(node) && node.operator===ts.SyntaxKind.ExclamationToken) return !read(node.operand);
  if (ts.isBinaryExpression(node)) {
    const a=read(node.left), op=node.operatorToken.getText();
    if (op==='&&') return a && read(node.right);
    if (op==='||') return a || read(node.right);
    if (op==='??') return a ?? read(node.right);
    const b=read(node.right);
    if (op==='===') return a===b;
    if (op==='!==') return a!==b;
    if (typeof a==='number' && typeof b==='number') {
      switch(op) {
        case '+': return a+b;
        case '-': return a-b;
        case '*': return a*b;
        case '/': return a/b;
        case '%': return a%b;
        case '>': return a>b;
        case '<': return a<b;
        case '>=': return a>=b;
        case '<=': return a<=b;
      }
    }
  }
  throw Error('unsupported expression');
}

function run(fn: ts.FunctionDeclaration, args:Value[]) {
  if (!fn.body || fn.asteriskToken || fn.modifiers?.some(m=>m.kind===ts.SyntaxKind.AsyncKeyword) ||
      args.length!==fn.parameters.length || fn.body.statements.length>20) return;
  const env=new Map<string,Value>();
  for (const [i,p] of fn.parameters.entries()) {
    if (!ts.isIdentifier(p.name) || p.initializer || p.dotDotDotToken || env.has(p.name.text)) return;
    env.set(p.name.text,args[i]);
  }
  for (const stmt of fn.body.statements) {
    if (ts.isReturnStatement(stmt) && stmt.expression) return evaluate(stmt.expression,env);
    if (ts.isIfStatement(stmt) && !stmt.elseStatement && ts.isReturnStatement(stmt.thenStatement) && stmt.thenStatement.expression) {
      if (evaluate(stmt.expression,env)) return evaluate(stmt.thenStatement.expression,env);
    } else if (ts.isVariableStatement(stmt) && stmt.declarationList.flags & ts.NodeFlags.Const) {
      for (const d of stmt.declarationList.declarations) {
        if (!ts.isIdentifier(d.name) || !d.initializer || env.has(d.name.text)) return;
        env.set(d.name.text,evaluate(d.initializer,env));
      }
    } else return;
  }
}

// Require a pre-existing, unchanged example. A behavior change alone is not a defect.
export function checkExamples(file:ParsedFileDiff) {
  const result=[];
  if (!file.newContent || file.newContent.length>1_000_000 || !file.newContent.includes('@example ') ||
      !/\.[cm]?[jt]sx?$/.test(file.path)) return [];
  const head=file.newContent.split(/\r?\n/), base:string[]=[], changed=new Set<number>();
  // Map unchanged comments to their exact old line, even after unrelated insertions.
  const originalLine=new Map<number,number>();
  let cursor=0;
  function copyUntil(limit:number) {
    while (cursor<limit) {
      originalLine.set(cursor,base.length);
      base.push(head[cursor++]);
    }
  }
  for (const h of file.hunks) {
    const start=h.newCount ? h.newStart-1 : h.newStart;
    if (start<cursor || start>head.length) return [];
    copyUntil(start);
    for (const l of h.lines) {
      if (l.type==='del') {base.push(l.content);continue;}
      if (l.newLineNumber!==cursor+1 || head[cursor]!==l.content) return [];
      if (l.type==='add') changed.add(++cursor);
      else copyUntil(cursor+1);
    }
  }
  copyUntil(head.length);
  const parse=(text:string)=>ts.createSourceFile(file.path,text,ts.ScriptTarget.Latest,true);
  const prev=parse(base.join('\n')), next=parse(file.newContent);
  for (const fn of next.statements.filter(ts.isFunctionDeclaration)) {
    if (!fn.name || !fn.body) continue;
    const idx=next.getLineAndCharacterOfPosition(fn.getStart()).line;
    const comment=head[idx-1]?.trim();
    const oldComment=originalLine.get(idx-1);
    const match=comment?.match(/^\/\/ @example ([a-zA-Z_$][\w$]*)\((.{0,300})\) => (.{1,120})$/);
    if (!match || match[1]!==fn.name.text || oldComment===undefined) continue;
    const end=next.getLineAndCharacterOfPosition(fn.end).line+1;
    const lines=[...changed].filter(l=>l>idx && l<=end);
    if (lines.length!==1) continue;
    const old=prev.statements.find(s=>ts.isFunctionDeclaration(s) && s.name?.text===match[1] &&
      prev.getLineAndCharacterOfPosition(s.getStart()).line===oldComment+1);
    if (!old || !ts.isFunctionDeclaration(old)) continue;
    try {
      const args:unknown[]=JSON.parse('['+match[2]+']'), expected=JSON.parse(match[3]);
      if (!args.every(value) || !value(expected) || !isDeepStrictEqual(run(old,args),expected)) continue;
      const actual=run(fn,args);
      if (!value(actual) || isDeepStrictEqual(actual,expected) || (actual===0 && expected===0)) continue;
      result.push({line:lines[0],comment,actual,expected,
        test:"const assert = require('node:assert/strict');\nassert.deepStrictEqual("+fn.name.text+'('+args.map(x=>JSON.stringify(x)).join(', ')+'), '+JSON.stringify(expected)+');'});
    } catch { /* Ignore invalid examples and unsupported operations. */ }
  }
  return result;
}
