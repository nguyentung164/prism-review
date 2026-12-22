import path from 'node:path';
import ts from 'typescript';
import type { ParsedFileDiff } from '@prism/shared';
import type { FlowDiagnostic } from './change-evidence.js';

// Trace only compiler-confirmed regressions through immutable aliases and resolved calls.
// A branch is attributable only when a single newly added nullish literal reaches the caller.
export function traceNullableOrigins(root: string, program: ts.Program, files: ParsedFileDiff[], diagnostics: FlowDiagnostic[]) {
  const checker = program.getTypeChecker();
  const changed = new Map<string, Set<number>>();
  for (const file of files) {
    const lines = new Set<number>();
    for (const hunk of file.hunks) for (const line of hunk.lines) {
      if (line.type === 'add' && line.newLineNumber) lines.add(line.newLineNumber);
    }
    changed.set(file.path, lines);
  }
  const results: FlowDiagnostic[] = [];
  for (const d of diagnostics.slice(0, 200)) {
    if (!d.column || changed.get(d.filePath)?.has(d.line)) continue;
    const sf = program.getSourceFile(path.resolve(root, d.filePath));
    if (!sf || d.line < 1 || d.line > sf.getLineStarts().length) continue;
    const offset = sf.getLineStarts()[d.line - 1] + d.column - 1;
    let node: ts.Node = sf;
    for (;;) {
      const child = node.forEachChild(n => n.pos <= offset && offset < n.end ? n : undefined);
      if (!child) break;
      node = child;
    }
    if (!ts.isIdentifier(node) || node.getStart(sf) !== offset) continue;
    const origins = new Map<string, FlowDiagnostic>();
    let budget = 96;
    const argumentsByParameter = new Map<ts.ParameterDeclaration,ts.Expression>();
    function walk(expr: ts.Expression, chain: string[]) {
      if (--budget < 0 || chain.length > 8) { budget = -1; return; }
      const source = expr.getSourceFile();
      const filePath = path.relative(root, source.fileName).replace(/\\/g, '/');
      if (source.isDeclarationFile || filePath.startsWith('../') || filePath.split('/').includes('node_modules')) return;
      const declared = checker.getTypeAtLocation(expr);
      const type = checker.getAwaitedType(declared) ?? declared;
      if (!(type.flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined)) && checker.getNonNullableType(type) === type) return;
      if (expr.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(expr) && expr.text === 'undefined' && type.flags & ts.TypeFlags.Undefined)) {
        const line = source.getLineAndCharacterOfPosition(expr.getStart(source)).line + 1;
        if (chain.length && changed.get(filePath)?.has(line)) origins.set(filePath + ':' + line, {
          filePath, line, code: d.code, message: [...chain].reverse().join(' → ') + ' → ' + d.filePath + ':' + d.line + ' · ' + d.message,
          traced: true
        });
      } else if (ts.isIdentifier(expr)) {
        const decl = checker.getSymbolAtLocation(expr)?.valueDeclaration;
        if (decl && ts.isParameter(decl)) {
          const arg = argumentsByParameter.get(decl);
          if (arg) walk(arg,chain);
        }
        if (decl && ts.isVariableDeclaration(decl) && ts.isIdentifier(decl.name) && decl.initializer &&
            ts.isVariableDeclarationList(decl.parent) && (decl.parent.flags & ts.NodeFlags.Const)) walk(decl.initializer, chain);
      } else if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken) {
        // Nullish left values are replaced. Only the fallback can propagate null here.
        walk(expr.right,chain);
      } else if (ts.isConditionalExpression(expr)) {
        walk(expr.whenTrue, chain);
        walk(expr.whenFalse, chain);
      } else if (ts.isParenthesizedExpression(expr) || ts.isAwaitExpression(expr)) {
        walk(expr.expression, chain);
      } else if (ts.isCallExpression(expr)) {
        const fn = checker.getResolvedSignature(expr)?.declaration;
        if (!fn || !(ts.isFunctionDeclaration(fn) || ts.isArrowFunction(fn) || ts.isMethodDeclaration(fn) || ts.isFunctionExpression(fn)) || !fn.body) return;
        const calls = [...chain, expr.expression.getText().slice(0, 80) + '()'];
        const mapped: ts.ParameterDeclaration[] = [];
        if (!expr.arguments.some(ts.isSpreadElement) && !fn.parameters.some(p=>p.name.getText()==='this')) {
          fn.parameters.forEach((p,i) => {
            if (!p.dotDotDotToken && ts.isIdentifier(p.name) && expr.arguments[i] && !argumentsByParameter.has(p)) {
              argumentsByParameter.set(p,expr.arguments[i]);
              mapped.push(p);
            }
          });
        }
        function returns(n: ts.Node) {
          if (--budget < 0 || ts.isFunctionLike(n) || ts.isClassLike(n)) return;
          if (ts.isReturnStatement(n)) {
            if (n.expression) walk(n.expression,calls);
          } else if (ts.isBlock(n) || ts.isIfStatement(n) || ts.isSwitchStatement(n) ||
            ts.isCaseBlock(n) || ts.isCaseClause(n) || ts.isDefaultClause(n)) ts.forEachChild(n,returns);
        }
        if (ts.isBlock(fn.body)) returns(fn.body);
        else walk(fn.body,calls);
        for (const p of mapped) argumentsByParameter.delete(p);
      }
    }
    let receiver: ts.Expression = node;
    const nullableReceiver = (e: ts.Expression) => {
      const t = checker.getTypeAtLocation(e);
      return checker.getNonNullableType(t) !== t;
    };
    while (!nullableReceiver(receiver) && ts.isPropertyAccessExpression(receiver.parent) && receiver.parent.expression === receiver &&
        ts.isCallExpression(receiver.parent.parent) && receiver.parent.parent.expression === receiver.parent) {
      receiver = receiver.parent.parent;
    }
    if (!nullableReceiver(receiver) && ts.isCallExpression(receiver.parent) && receiver.parent.expression === receiver) receiver = receiver.parent;
    while (ts.isParenthesizedExpression(receiver.parent) || ts.isAwaitExpression(receiver.parent)) receiver=receiver.parent;
    walk(receiver, []);
    if (budget >= 0 && origins.size === 1) results.push(...origins.values());
  }
  return results;
}
