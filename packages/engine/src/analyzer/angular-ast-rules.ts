import { checkRegexSafety } from '../rules/regex-safety.js';
import { createRepoReader, type RepoReader } from '../git/repo-reader.js';
import fs from 'node:fs';
import path from 'node:path';
import {
  ASTWithSource,
  Binary,
  BindingPipe,
  Call,
  ImplicitReceiver,
  LiteralArray,
  LiteralPrimitive,
  PropertyRead,
  RecursiveAstVisitor,
  SafeCall,
  SafePropertyRead,
  ThisReceiver,
  TmplAstBoundAttribute,
  TmplAstBoundText,
  TmplAstDeferredBlock,
  TmplAstForLoopBlock,
  TmplAstIfBlockBranch,
  TmplAstLetDeclaration,
  TmplAstRecursiveVisitor,
  TmplAstSwitchBlock,
  TmplAstSwitchBlockCase,
  TmplAstTemplate,
  parseTemplate,
  tmplAstVisitAll,
  type AST,
} from '@angular/compiler';
import { Minimatch } from 'minimatch';
import ts from 'typescript';
import type {
  Finding,
  ParsedFileDiff,
  RepoDNA,
  ReviewRule,
} from '@prism/shared';
import { matchesRuleGlobs, stripInlineIgnoredFindings } from '../rules/loader.js';
import { getOrParseSourceFile } from './repo-dna.js';

const minimatchCache = new Map<string, Minimatch>();

function getCompiledMinimatch(pattern: string): Minimatch {
  let mm = minimatchCache.get(pattern);
  if (!mm) {
    mm = new Minimatch(pattern, { dot: true, matchBase: true });
    if (minimatchCache.size > 512) {
      minimatchCache.clear();
    }
    minimatchCache.set(pattern, mm);
  }
  return mm;
}

export function matchesAnyPathPattern(filePath: string, patterns?: string[]): boolean {
  if (!patterns || patterns.length === 0) return false;
  const normPath = filePath.replace(/\\/g, '/').replace(/^\.\//, '');
  for (const raw of patterns) {
    const cleaned = raw.trim().replace(/\\/g, '/').replace(/^\.\//, '');
    if (!cleaned) continue;
    if (cleaned === '*' || cleaned === '**/*' || cleaned === '**') return true;
    if (cleaned === normPath) return true;
    const trimmedDir = cleaned.replace(/\/\*\*$/, '').replace(/\/+$/, '');
    if (
      trimmedDir.length > 0 &&
      !/[*?[\]{}]/.test(trimmedDir) &&
      (normPath === trimmedDir || normPath.startsWith(`${trimmedDir}/`))
    ) {
      return true;
    }
    if (getCompiledMinimatch(cleaned).match(normPath)) return true;
  }
  return false;
}

/**
 * Strips TypeScript comments and non-import string literals using TypeScript's lexical scanner,
 * replacing stripped characters with spaces while preserving line numbers 1:1.
 * Module specifiers immediately following `from` or `import` are preserved so import-ban regexes
 * (e.g. `from\s+['"]moment['"]`) continue to match real imports while comments are ignored.
 */
function canPrecedeRegexLiteral(prevKind: ts.SyntaxKind | null): boolean {
  if (prevKind === null) return true;
  switch (prevKind) {
    case ts.SyntaxKind.OpenParenToken:
    case ts.SyntaxKind.OpenBracketToken:
    case ts.SyntaxKind.OpenBraceToken:
    case ts.SyntaxKind.CommaToken:
    case ts.SyntaxKind.SemicolonToken:
    case ts.SyntaxKind.ColonToken:
    case ts.SyntaxKind.QuestionToken:
    case ts.SyntaxKind.EqualsToken:
    case ts.SyntaxKind.PlusEqualsToken:
    case ts.SyntaxKind.MinusEqualsToken:
    case ts.SyntaxKind.EqualsGreaterThanToken:
    case ts.SyntaxKind.ExclamationToken:
    case ts.SyntaxKind.TildeToken:
    case ts.SyntaxKind.AmpersandAmpersandToken:
    case ts.SyntaxKind.BarBarToken:
    case ts.SyntaxKind.QuestionQuestionToken:
    case ts.SyntaxKind.EqualsEqualsToken:
    case ts.SyntaxKind.EqualsEqualsEqualsToken:
    case ts.SyntaxKind.ExclamationEqualsToken:
    case ts.SyntaxKind.ExclamationEqualsEqualsToken:
    case ts.SyntaxKind.ReturnKeyword:
    case ts.SyntaxKind.CaseKeyword:
    case ts.SyntaxKind.ThrowKeyword:
    case ts.SyntaxKind.InKeyword:
    case ts.SyntaxKind.OfKeyword:
    case ts.SyntaxKind.InstanceOfKeyword:
    case ts.SyntaxKind.TypeOfKeyword:
    case ts.SyntaxKind.VoidKeyword:
    case ts.SyntaxKind.DeleteKeyword:
    case ts.SyntaxKind.YieldKeyword:
    case ts.SyntaxKind.AwaitKeyword:
    case ts.SyntaxKind.NewKeyword:
    case ts.SyntaxKind.ElseKeyword:
    case ts.SyntaxKind.DoKeyword:
      return true;
    default:
      return false;
  }
}

export function stripTsCommentsAndStrings(content: string): string {
  const chars = content.split('');
  const scanner = ts.createScanner(
    ts.ScriptTarget.Latest,
    /* skipTrivia */ false,
    ts.LanguageVariant.Standard,
    content,
  );

  const templateBraceDepths: number[] = [];
  let prevPrevNonTriviaKind: ts.SyntaxKind | null = null;
  let prevNonTriviaKind: ts.SyntaxKind | null = null;
  let prevNonTriviaText = '';

  const blankRange = (start: number, end: number): void => {
    for (let i = start; i < end; i++) {
      if (chars[i] !== '\n' && chars[i] !== '\r') {
        chars[i] = ' ';
      }
    }
  };

  const advancePrev = (kind: ts.SyntaxKind, text = ''): void => {
    prevPrevNonTriviaKind = prevNonTriviaKind;
    prevNonTriviaKind = kind;
    prevNonTriviaText = text;
  };

  let token = scanner.scan();
  while (token !== ts.SyntaxKind.EndOfFileToken) {
    if (
      (token === ts.SyntaxKind.SlashToken || token === ts.SyntaxKind.SlashEqualsToken) &&
      canPrecedeRegexLiteral(prevNonTriviaKind)
    ) {
      token = scanner.reScanSlashToken();
      if (token === ts.SyntaxKind.RegularExpressionLiteral) {
        // Keep regex literal intact without mis-scanning quotes inside `/don't/`
        advancePrev(token);
        token = scanner.scan();
        continue;
      }
    }

    if (token === ts.SyntaxKind.TemplateHead) {
      blankRange(scanner.getTokenPos(), scanner.getTextPos());
      templateBraceDepths.push(0);
      advancePrev(token);
    } else if (token === ts.SyntaxKind.OpenBraceToken) {
      if (templateBraceDepths.length > 0) {
        templateBraceDepths[templateBraceDepths.length - 1]++;
      }
      advancePrev(token, '{');
    } else if (token === ts.SyntaxKind.CloseBraceToken) {
      if (templateBraceDepths.length > 0) {
        const top = templateBraceDepths[templateBraceDepths.length - 1];
        if (top === 0) {
          token = scanner.reScanTemplateToken(false);
          blankRange(scanner.getTokenPos(), scanner.getTextPos());
          if (token === ts.SyntaxKind.TemplateTail) {
            templateBraceDepths.pop();
          }
          advancePrev(token);
          token = scanner.scan();
          continue;
        } else {
          templateBraceDepths[templateBraceDepths.length - 1] = top - 1;
        }
      }
      advancePrev(token, '}');
    } else if (
      token === ts.SyntaxKind.SingleLineCommentTrivia ||
      token === ts.SyntaxKind.MultiLineCommentTrivia
    ) {
      blankRange(scanner.getTokenPos(), scanner.getTextPos());
    } else if (
      token === ts.SyntaxKind.StringLiteral ||
      token === ts.SyntaxKind.NoSubstitutionTemplateLiteral
    ) {
      const isDynamicImportArg =
        prevNonTriviaKind === ts.SyntaxKind.OpenParenToken &&
        prevPrevNonTriviaKind === ts.SyntaxKind.ImportKeyword;
      const isModuleSpecifier =
        prevNonTriviaKind === ts.SyntaxKind.ImportKeyword ||
        prevNonTriviaKind === ts.SyntaxKind.FromKeyword ||
        prevNonTriviaText === 'from' ||
        isDynamicImportArg;
      if (!isModuleSpecifier) {
        blankRange(scanner.getTokenPos(), scanner.getTextPos());
      }
      advancePrev(token);
    } else if (
      token !== ts.SyntaxKind.WhitespaceTrivia &&
      token !== ts.SyntaxKind.NewLineTrivia
    ) {
      advancePrev(
        token,
        token === ts.SyntaxKind.Identifier ? scanner.getTokenText() : '',
      );
    }

    token = scanner.scan();
  }

  return chars.join('');
}

function stripScssCommentsPreservingStringsAndUrls(content: string): string {
  const chars = content.split('');
  const len = chars.length;
  let i = 0;

  const blankRange = (start: number, end: number): void => {
    for (let k = start; k < end; k++) {
      if (chars[k] !== '\n' && chars[k] !== '\r') {
        chars[k] = ' ';
      }
    }
  };

  let quote: '"' | "'" | null = null;
  let urlParenDepth = 0;

  while (i < len) {
    const ch = chars[i];
    const next = chars[i + 1];

    if (quote) {
      if (ch === '\\' && i + 1 < len) {
        i += 2;
        continue;
      }
      if (ch === quote || ch === '\n') {
        quote = null;
      }
      i++;
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      i++;
      continue;
    }

    if (urlParenDepth > 0) {
      if (ch === '(') {
        urlParenDepth++;
      } else if (ch === ')') {
        urlParenDepth--;
      } else if (ch === '\n') {
        urlParenDepth = 0;
      }
      i++;
      continue;
    }

    // Detect unquoted `url(...)` so `https://...` inside `url(https://...)` is not treated as `//` comment
    if (
      (ch === 'u' || ch === 'U') &&
      (chars[i + 1] === 'r' || chars[i + 1] === 'R') &&
      (chars[i + 2] === 'l' || chars[i + 2] === 'L') &&
      (i === 0 || !/[a-zA-Z0-9_-]/.test(chars[i - 1]))
    ) {
      let j = i + 3;
      while (j < len && (chars[j] === ' ' || chars[j] === '\t')) j++;
      if (chars[j] === '(') {
        urlParenDepth = 1;
        i = j + 1;
        continue;
      }
    }

    // Block comment /* ... */
    if (ch === '/' && next === '*') {
      const start = i;
      i += 2;
      while (i < len && !(chars[i] === '*' && chars[i + 1] === '/')) {
        i++;
      }
      if (i < len) i += 2;
      blankRange(start, i);
      continue;
    }

    // Single-line SCSS comment // ...
    if (ch === '/' && next === '/') {
      const start = i;
      i += 2;
      while (i < len && chars[i] !== '\n' && chars[i] !== '\r') {
        i++;
      }
      blankRange(start, i);
      continue;
    }

    i++;
  }

  return chars.join('');
}

export function stripRuleContent(filePath: string, content: string): string {
  if (/\.[cm]?[jt]sx?$/i.test(filePath)) return stripTsCommentsAndStrings(content);
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.html')) {
    return content.replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\r\n]/g, ' '));
  }
  if (lower.endsWith('.scss') || lower.endsWith('.css') || lower.endsWith('.sass')) {
    return stripScssCommentsPreservingStringsAndUrls(content);
  }
  return content;
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function getAddedLines(file: ParsedFileDiff): Set<number> {
  const set = new Set<number>();
  for (const h of file.hunks) {
    for (const l of h.lines) {
      if (l.type === 'add' && l.newLineNumber !== null) {
        set.add(l.newLineNumber);
      }
    }
  }
  return set;
}

const MAX_ANY_FINDINGS_PER_FILE = 8;
const MAX_SCSS_HEX_FINDINGS_PER_FILE = 6;

function firstAddedLine(addedLines: Set<number>): number {
  if (addedLines.size === 0) return 1;
  let min = Infinity;
  for (const ln of addedLines) {
    if (ln < min) min = ln;
  }
  return Number.isFinite(min) ? min : 1;
}

function lineOfNode(sf: ts.SourceFile, node: ts.Node): number {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

function snippetAt(contentLines: string[] | undefined, line: number): string | undefined {
  if (!contentLines) return undefined;
  return contentLines[line - 1]?.trim();
}

function extractFeatureName(filePath: string): string | null {
  const norm = filePath.replace(/\\/g, '/');
  // Exclude shared/core/common utility folders named `features/` (e.g. `@shared/features/flags/...`, `../../shared/features/...`)
  if (/(?:^|\/|@)(?:shared|core|common)\/features\//i.test(norm)) {
    return null;
  }
  const match = norm.match(/(?:^|\/)features\/([^/]+)\//i);
  return match?.[1] ?? null;
}

function unwrapTsExpression(expr: ts.Expression): ts.Expression {
  let cur = expr;
  while (
    ts.isAsExpression(cur) ||
    ts.isSatisfiesExpression(cur) ||
    ts.isParenthesizedExpression(cur) ||
    ts.isNonNullExpression(cur) ||
    ts.isTypeAssertionExpression(cur)
  ) {
    cur = cur.expression;
  }
  return cur;
}

const SAFE_UNSUBSCRIBE_PIPE_OPERATORS = new Set([
  'takeUntilDestroyed',
  'takeUntil',
  'first',
  'last',
  'single',
  'takeLast',
  'untilDestroyed',
]);

const COMBINATORS = new Set(['forkJoin', 'combineLatest', 'concat', 'merge', 'zip', 'race']);
const HIGHER_ORDER_OR_REPEATING_OPERATORS = new Set([
  'flatMap', 'switchMapTo', 'mergeMapTo', 'concatMapTo', 'mergeScan', 'switchScan',
  'mergeAll', 'switchAll', 'concatAll', 'exhaustAll', 'mergeWith', 'concatWith', 'combineLatestWith',
  'switchMap',
  'mergeMap',
  'concatMap',
  'exhaustMap',
  'expand',
  'repeat',
  'retry',
  'repeatWhen',
  'retryWhen',
]);

function getDirectCalleeName(expr: ts.Expression): string | null {
  const unwrapped = unwrapTsExpression(expr);
  if (ts.isIdentifier(unwrapped)) return unwrapped.text;
  if (ts.isPropertyAccessExpression(unwrapped)) return unwrapped.name.text;
  return null;
}

function isRunInInjectionContextCall(call: ts.CallExpression): boolean {
  return getDirectCalleeName(call.expression) === 'runInInjectionContext';
}

function isInsideInjectionContext(node: ts.Node): boolean {
  let cur: ts.Node | undefined = node.parent;
  while (cur) {
    if (
      ts.isArrowFunction(cur) ||
      ts.isFunctionExpression(cur) ||
      ts.isFunctionDeclaration(cur)
    ) {
      // Stop at async/nested callback boundaries (e.g. `setTimeout(() => ...)` in constructor -> NG0203),
      // EXCEPT when this function is the direct callback of `runInInjectionContext(injector, () => ...)`.
      const parent = cur.parent;
      if (
        parent &&
        ts.isCallExpression(parent) &&
        isRunInInjectionContextCall(parent) &&
        parent.arguments.some((a) => unwrapTsExpression(a) === cur)
      ) {
        // An `async` callback inside `runInInjectionContext` loses the injection context at the first `await`!
        const mods = ts.canHaveModifiers(cur) ? ts.getModifiers(cur) : undefined;
        const isAsync = Boolean(mods?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword));
        if (isAsync && cur.body) {
          const nodePos = node.getStart();
          let hasPriorAwait = false;
          const scanAwait = (n: ts.Node): void => {
            if (hasPriorAwait) return;
            if (n !== cur && ts.isFunctionLike(n)) return;
            if (ts.isAwaitExpression(n) && n.getStart() < nodePos) {
              hasPriorAwait = true;
              return;
            }
            if (ts.isForOfStatement(n) && n.awaitModifier && n.getStart() < nodePos) {
              hasPriorAwait = true;
              return;
            }
            ts.forEachChild(n, scanAwait);
          };
          scanAwait(cur.body);
          if (hasPriorAwait) return false;
        }
        return true;
      }
      return false;
    }
    if (ts.isConstructorDeclaration(cur)) return true;
    if (ts.isPropertyDeclaration(cur)) return true;
    if (
      ts.isMethodDeclaration(cur) ||
      ts.isGetAccessorDeclaration(cur) ||
      ts.isSetAccessorDeclaration(cur)
    ) {
      return false;
    }
    if (ts.isClassDeclaration(cur)) return false;
    cur = cur.parent;
  }
  return false;
}

interface ResolvedBaseClass {
  cls: ts.ClassDeclaration;
  sf: ts.SourceFile;
  filePath: string;
}

type BaseClassResolver = (
  cls: ts.ClassDeclaration,
  sf: ts.SourceFile,
  currentNormPath: string,
) => ResolvedBaseClass | null;

function resolveLocalObservableInitializer(
  expr: ts.Expression,
  scopeNode: ts.Node | undefined,
  enclosingCls: ts.ClassDeclaration | undefined,
  beforePos?: number,
): { expr: ts.Expression; writePos: number } | null {
  const unwrapped = unwrapTsExpression(expr);

  // Local variable (including latest reassignment before `beforePos`):
  // `let stream$ = interval(1000); stream$ = stream$.pipe(takeUntilDestroyed(this.destroyRef)); stream$.subscribe()`
  if (ts.isIdentifier(unwrapped) && scopeNode) {
    const varName = unwrapped.text;
    const limitPos = beforePos ?? unwrapped.pos;
    let latest: { expr: ts.Expression; writePos: number } | null = null;
    const visit = (n: ts.Node): void => {
      if (n !== scopeNode && ts.isFunctionLike(n)) {
        const shadows = n.parameters.some((p) => ts.isIdentifier(p.name) && p.name.text === varName);
        if (shadows) return;
      }
      if (
        ts.isVariableDeclaration(n) &&
        ts.isIdentifier(n.name) &&
        n.name.text === varName &&
        n.initializer
      ) {
        const wPos = n.pos;
        if (wPos < limitPos && (!latest || wPos > latest.writePos)) {
          latest = { expr: n.initializer, writePos: wPos };
        }
        return;
      }
      if (
        ts.isBinaryExpression(n) &&
        n.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        ts.isIdentifier(n.left) &&
        n.left.text === varName
      ) {
        const wPos = n.pos;
        if (wPos < limitPos && (!latest || wPos > latest.writePos)) {
          latest = { expr: n.right, writePos: wPos };
        }
        return;
      }
      ts.forEachChild(n, visit);
    };
    visit(scopeNode);
    return latest;
  }

  // Class member (supports both `this.safe$` and ES private `this.#safe$`):
  if (
    ts.isPropertyAccessExpression(unwrapped) &&
    unwrapped.expression.kind === ts.SyntaxKind.ThisKeyword &&
    enclosingCls
  ) {
    const propName = unwrapped.name.text;
    for (const m of enclosingCls.members) {
      if (
        ts.isPropertyDeclaration(m) &&
        (ts.isIdentifier(m.name) || ts.isPrivateIdentifier(m.name)) &&
        m.name.text === propName &&
        m.initializer
      ) {
        return { expr: m.initializer, writePos: m.pos };
      }
    }
  }

  return null;
}

function classDeclaresMember(cls: ts.ClassDeclaration, propName: string): boolean {
  for (const m of cls.members) {
    if (
      ts.isPropertyDeclaration(m) &&
      (ts.isIdentifier(m.name) || ts.isPrivateIdentifier(m.name)) &&
      m.name.text === propName
    ) {
      return true;
    }
    if (ts.isConstructorDeclaration(m)) {
      for (const p of m.parameters) {
        const mods = ts.canHaveModifiers(p) ? ts.getModifiers(p) : undefined;
        const isParamProp = mods?.some(
          (mod) =>
            mod.kind === ts.SyntaxKind.PrivateKeyword ||
            mod.kind === ts.SyntaxKind.ProtectedKeyword ||
            mod.kind === ts.SyntaxKind.PublicKeyword ||
            mod.kind === ts.SyntaxKind.ReadonlyKeyword,
        );
        if (isParamProp && ts.isIdentifier(p.name) && p.name.text === propName) {
          return true;
        }
      }
    }
  }
  return false;
}

function classHasExtendsClause(cls: ts.ClassDeclaration): boolean {
  return Boolean(
    cls.heritageClauses?.some((hc) => hc.token === ts.SyntaxKind.ExtendsKeyword),
  );
}

function isLocalSubjectConstructedInScope(
  varName: string,
  scopeNode: ts.Node | undefined,
): boolean {
  if (!scopeNode) return false;
  let isSubject = false;
  const visit = (n: ts.Node): void => {
    if (isSubject) return;
    if (
      ts.isVariableDeclaration(n) &&
      ts.isIdentifier(n.name) &&
      n.name.text === varName &&
      n.initializer
    ) {
      const init = unwrapTsExpression(n.initializer);
      if (ts.isNewExpression(init)) {
        const ctor = getDirectCalleeName(init.expression);
        if (
          ctor === 'Subject' ||
          ctor === 'ReplaySubject' ||
          ctor === 'BehaviorSubject' ||
          ctor === 'AsyncSubject'
        ) {
          isSubject = true;
          return;
        }
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(scopeNode);
  return isSubject;
}

function collectOrderedPipeOperators(
  receiver: ts.Expression,
  scopeNode: ts.Node | undefined,
  enclosingCls: ts.ClassDeclaration | undefined,
  depth = 0,
  beforePos?: number,
): ts.CallExpression[] {
  const pipeChains: ts.CallExpression[][] = [];
  let cur: ts.Expression = unwrapTsExpression(receiver);

  while (ts.isCallExpression(cur)) {
    if (ts.isPropertyAccessExpression(cur.expression) && cur.expression.name.text === 'pipe') {
      const ops: ts.CallExpression[] = [];
      for (const arg of cur.arguments) {
        const u = unwrapTsExpression(arg);
        if (ts.isCallExpression(u)) {
          ops.push(u);
        } else if (depth < 3) {
          // Resolve local variable or class-field operator:
          // `const untilDestroyed = takeUntilDestroyed(this.destroyRef); obs$.pipe(untilDestroyed)`
          // `private readonly untilDestroyed = takeUntilDestroyed(); obs$.pipe(this.untilDestroyed)`
          const resolvedOp = resolveLocalObservableInitializer(u, scopeNode, enclosingCls, u.pos);
          if (resolvedOp) {
            const unwrappedOp = unwrapTsExpression(resolvedOp.expr);
            if (ts.isCallExpression(unwrappedOp)) {
              ops.push(unwrappedOp);
            }
          }
        }
      }
      pipeChains.push(ops);
      cur = unwrapTsExpression(cur.expression.expression);
      continue;
    }
    if (ts.isPropertyAccessExpression(cur.expression)) {
      cur = unwrapTsExpression(cur.expression.expression);
    } else {
      break;
    }
  }

  // Follow intermediate local/member variable (e.g. `const safe$ = obs$.pipe(...); safe$.subscribe()`)
  if (depth < 3) {
    const resolved = resolveLocalObservableInitializer(
      cur,
      scopeNode,
      enclosingCls,
      beforePos ?? cur.pos,
    );
    if (resolved) {
      const upstream = collectOrderedPipeOperators(
        resolved.expr,
        scopeNode,
        enclosingCls,
        depth + 1,
        resolved.writePos,
      );
      pipeChains.push(upstream);
    }
  }

  // Reverse so operators are in exact execution order (earliest -> latest)
  const ordered: ts.CallExpression[] = [];
  for (let i = pipeChains.length - 1; i >= 0; i--) {
    ordered.push(...pipeChains[i]);
  }
  return ordered;
}

function hasTrailingHigherOrderOrRepeatingOp(receiver: ts.Expression): {
  hasHigherOrder: boolean;
  baseExpr: ts.Expression;
} {
  let cur: ts.Expression = unwrapTsExpression(receiver);
  let hasHigherOrder = false;
  while (
    ts.isCallExpression(cur) &&
    ts.isPropertyAccessExpression(cur.expression) &&
    cur.expression.name.text === 'pipe'
  ) {
    for (const arg of cur.arguments) {
      const u = unwrapTsExpression(arg);
      if (ts.isCallExpression(u)) {
        const opName = getDirectCalleeName(u.expression);
        if (opName && HIGHER_ORDER_OR_REPEATING_OPERATORS.has(opName)) {
          hasHigherOrder = true;
        }
      }
    }
    cur = unwrapTsExpression(cur.expression.expression);
  }
  return { hasHigherOrder, baseExpr: cur };
}

function resolveThisMethodReturns(
  methodName: string,
  cls: ts.ClassDeclaration,
  sf: ts.SourceFile,
  currentNormPath: string,
  resolveBaseClass?: BaseClassResolver,
  depth = 0,
): {
  returns: ts.Expression[];
  ownerCls: ts.ClassDeclaration;
  ownerSf: ts.SourceFile;
  ownerPath: string;
  methodScope: ts.Node;
} | null {
  for (const member of cls.members) {
    let body: ts.Node | undefined;
    if (
      ts.isMethodDeclaration(member) &&
      (ts.isIdentifier(member.name) || ts.isPrivateIdentifier(member.name)) &&
      member.name.text === methodName &&
      member.body
    ) {
      body = member.body;
    } else if (
      ts.isPropertyDeclaration(member) &&
      (ts.isIdentifier(member.name) || ts.isPrivateIdentifier(member.name)) &&
      member.name.text === methodName &&
      member.initializer
    ) {
      const init = unwrapTsExpression(member.initializer);
      if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
        body = init.body;
      }
    }

    if (body) {
      if (!ts.isBlock(body)) {
        return {
          returns: [body as ts.Expression],
          ownerCls: cls,
          ownerSf: sf,
          ownerPath: currentNormPath,
          methodScope: member,
        };
      }
      const returns: ts.Expression[] = [];
      let hasEmptyReturn = false;
      const collectReturns = (n: ts.Node): void => {
        if (ts.isFunctionLike(n)) return;
        if (ts.isReturnStatement(n)) {
          if (n.expression) {
            returns.push(n.expression);
          } else {
            hasEmptyReturn = true;
          }
          return;
        }
        ts.forEachChild(n, collectReturns);
      };
      for (const stmt of body.statements) {
        collectReturns(stmt);
      }
      if (returns.length === 0 || hasEmptyReturn) return null;
      return {
        returns,
        ownerCls: cls,
        ownerSf: sf,
        ownerPath: currentNormPath,
        methodScope: member,
      };
    }
  }

  if (depth < 3 && resolveBaseClass && classHasExtendsClause(cls)) {
    const base = resolveBaseClass(cls, sf, currentNormPath);
    if (base) {
      return resolveThisMethodReturns(
        methodName,
        base.cls,
        base.sf,
        base.filePath,
        resolveBaseClass,
        depth + 1,
      );
    }
  }
  return null;
}

function hasSafeUnsubscribePipeForExpr(
  receiver: ts.Expression,
  scopeNode: ts.Node | undefined,
  contextNode: ts.Node,
  sf: ts.SourceFile,
  enclosingCls: ts.ClassDeclaration | undefined,
  currentNormPath: string,
  resolveBaseClass?: BaseClassResolver,
  extraCleanupCtx?: {
    cls: ts.ClassDeclaration;
    sf: ts.SourceFile;
    filePath: string;
  },
  subclassesByBaseName?: Map<string, ResolvedBaseClass[]>,
): boolean {
  const orderedOps = collectOrderedPipeOperators(receiver, scopeNode, enclosingCls);
  if (orderedOps.length === 0) return false;

  for (let i = 0; i < orderedOps.length; i++) {
    const opCall = orderedOps[i];
    const opName = getDirectCalleeName(opCall.expression);
    if (!opName) continue;

    let isSafeOp = false;

    if (opName === 'takeUntilDestroyed') {
      // 0-arg takeUntilDestroyed() only works synchronously in an Angular injection context
      // (constructor, field initializer, or sync runInInjectionContext); calling inside setTimeout/ngOnInit
      // or after `await` in an async runInInjectionContext crashes with NG0203!
      if (opCall.arguments.length >= 1 || isInsideInjectionContext(opCall)) {
        isSafeOp = true;
      }
    } else if (opName === 'takeUntil') {
      if (opCall.arguments.length >= 1) {
        const notifierArg = unwrapTsExpression(opCall.arguments[0]);
        // Unwrap `this.destroy$.asObservable()` -> `this.destroy$`
        const subjectExpr =
          ts.isCallExpression(notifierArg) &&
          ts.isPropertyAccessExpression(notifierArg.expression) &&
          notifierArg.expression.name.text === 'asObservable'
            ? unwrapTsExpression(notifierArg.expression.expression)
            : notifierArg;

        if (
          enclosingCls &&
          ts.isPropertyAccessExpression(subjectExpr) &&
          subjectExpr.expression.kind === ts.SyntaxKind.ThisKeyword
        ) {
          const subjectProp = subjectExpr.name.text;
          const declaredLocally = classDeclaresMember(enclosingCls, subjectProp);
          if (declaredLocally) {
            // Per RxJS docs, `takeUntil(notifier$)` ONLY unsubscribes when `notifier$` emits a `.next()` value!
            // Calling ONLY `.complete()` or `.unsubscribe()` does NOT unsubscribe the outer observable.
            const target: SubscriptionTarget = { kind: 'member', name: subjectProp };
            isSafeOp =
              classHasUnsubscribeForTargetInNgOnDestroy(
                enclosingCls,
                target,
                sf,
                currentNormPath,
                resolveBaseClass,
                /* requireSubjectNext */ true,
                0,
                subclassesByBaseName,
              ) ||
              (extraCleanupCtx !== undefined &&
                extraCleanupCtx.cls !== enclosingCls &&
                classHasUnsubscribeForTargetInNgOnDestroy(
                  extraCleanupCtx.cls,
                  target,
                  extraCleanupCtx.sf,
                  extraCleanupCtx.filePath,
                  resolveBaseClass,
                  /* requireSubjectNext */ true,
                  0,
                  subclassesByBaseName,
                )) ||
              isCleanedUpByDestroyRefOnDestroy(
                contextNode,
                target,
                enclosingCls,
                sf,
                /* requireSubjectNext */ true,
              ) ||
              isCleanedUpByEffectOnCleanup(
                contextNode,
                target,
                /* requireSubjectNext */ true,
              );
          } else if (classHasExtendsClause(enclosingCls)) {
            // Inherited destroy$ from a base class
            const base = resolveBaseClass?.(enclosingCls, sf, currentNormPath);
            if (base) {
              const target: SubscriptionTarget = { kind: 'member', name: subjectProp };
              isSafeOp =
                classHasUnsubscribeForTargetInNgOnDestroy(
                  base.cls,
                  target,
                  base.sf,
                  base.filePath,
                  resolveBaseClass,
                  /* requireSubjectNext */ true,
                  0,
                  subclassesByBaseName,
                ) ||
                classHasUnsubscribeForTargetInNgOnDestroy(
                  enclosingCls,
                  target,
                  sf,
                  currentNormPath,
                  resolveBaseClass,
                  /* requireSubjectNext */ true,
                  0,
                  subclassesByBaseName,
                );
            } else {
              isSafeOp = true;
            }
          } else {
            isSafeOp = true;
          }
        } else if (ts.isIdentifier(subjectExpr)) {
          // Local `const dead$ = new Subject<void>()` must actually emit `.next()` somewhere in scope!
          const localScope = findScopeDeclaringLocal(contextNode, subjectExpr.text) ?? scopeNode;
          if (isLocalSubjectConstructedInScope(subjectExpr.text, localScope)) {
            isSafeOp = Boolean(
              localScope &&
                astBodyUnsubscribesTarget(
                  localScope,
                  new Set([subjectExpr.text]),
                  false,
                  /* requireSubjectNext */ true,
                ),
            );
          } else {
            isSafeOp = true;
          }
        } else {
          isSafeOp = true;
        }
      }
    } else if (SAFE_UNSUBSCRIBE_PIPE_OPERATORS.has(opName)) {
      isSafeOp = true;
    } else if (opName === 'take' && opCall.arguments.length >= 1) {
      const countArg = unwrapTsExpression(opCall.arguments[0]);
      if (ts.isNumericLiteral(countArg)) {
        const count = Number(countArg.text);
        // `take(0)` completes immediately; reject absurd counts like `take(99999)` (> 10).
        if (Number.isFinite(count) && count >= 0 && count <= 10) {
          isSafeOp = true;
        }
      }
    }

    if (!isSafeOp) continue;

    // Operator ordering guard (K1-P2-09): if a higher-order/repeating operator (`switchMap`, `mergeMap`,
    // `concatMap`, `exhaustMap`, `repeat`, `retry`, ...) comes AFTER `takeUntilDestroyed`/`takeUntil`,
    // inner streams can still leak after destroy!
    let hasUnsafeTrailingOp = false;
    for (let j = i + 1; j < orderedOps.length; j++) {
      const laterName = getDirectCalleeName(orderedOps[j].expression);
      if (laterName && HIGHER_ORDER_OR_REPEATING_OPERATORS.has(laterName)) {
        hasUnsafeTrailingOp = true;
        break;
      }
    }

    if (!hasUnsafeTrailingOp) {
      return true;
    }
  }

  return false;
}

/** Operators that open a new inner stream after the one that ends the subscription. */
function trailingOpsAfterSafePipe(
  subscribeCall: ts.CallExpression,
  enclosingCls: ts.ClassDeclaration | undefined,
): ts.CallExpression[] {
  if (!ts.isPropertyAccessExpression(subscribeCall.expression)) return [];
  const orderedOps = collectOrderedPipeOperators(
    subscribeCall.expression.expression, findEnclosingFunctionLike(subscribeCall), enclosingCls);
  const safeAt = orderedOps.findIndex((op) => {
    const name = getDirectCalleeName(op.expression);
    return Boolean(name && (SAFE_UNSUBSCRIBE_PIPE_OPERATORS.has(name) || name === 'take'));
  });
  if (safeAt < 0) return [];
  return orderedOps.slice(safeAt + 1).filter((op) => HIGHER_ORDER_OR_REPEATING_OPERATORS.has(getDirectCalleeName(op.expression) ?? ''));
}

function hasSafeUnsubscribePipe(
  subscribeCall: ts.CallExpression,
  sf: ts.SourceFile,
  enclosingCls: ts.ClassDeclaration | undefined,
  currentNormPath: string,
  resolveBaseClass?: BaseClassResolver,
  subclassesByBaseName?: Map<string, ResolvedBaseClass[]>,
): boolean {
  if (!ts.isPropertyAccessExpression(subscribeCall.expression)) return false;
  const receiver = subscribeCall.expression.expression;
  const scopeNode = findEnclosingFunctionLike(subscribeCall);
  return hasSafeUnsubscribePipeForExpr(
    receiver,
    scopeNode,
    subscribeCall,
    sf,
    enclosingCls,
    currentNormPath,
    resolveBaseClass,
    undefined,
    subclassesByBaseName,
  );
}

function isHelperMethodCallSafeOrFinite(
  receiver: ts.Expression,
  scopeNode: ts.Node | undefined,
  sf: ts.SourceFile,
  enclosingCls: ts.ClassDeclaration | undefined,
  currentNormPath: string,
  resolveBaseClass?: BaseClassResolver,
  subclassesByBaseName?: Map<string, ResolvedBaseClass[]>,
  depth = 0,
): boolean {
  if (!enclosingCls || depth >= 2) return false;
  const { hasHigherOrder, baseExpr } = hasTrailingHigherOrderOrRepeatingOp(receiver);
  if (hasHigherOrder) return false;

  let callExpr: ts.Expression = baseExpr;
  if (!ts.isCallExpression(callExpr)) {
    const resolvedVar = resolveLocalObservableInitializer(callExpr, scopeNode, enclosingCls, callExpr.pos);
    if (!resolvedVar) return false;
    const innerPipe = hasTrailingHigherOrderOrRepeatingOp(resolvedVar.expr);
    if (innerPipe.hasHigherOrder) return false;
    callExpr = innerPipe.baseExpr;
  }

  if (
    !ts.isCallExpression(callExpr) ||
    !ts.isPropertyAccessExpression(callExpr.expression) ||
    callExpr.expression.expression.kind !== ts.SyntaxKind.ThisKeyword
  ) {
    return false;
  }

  const methodName = callExpr.expression.name.text;
  const resolved = resolveThisMethodReturns(
    methodName,
    enclosingCls,
    sf,
    currentNormPath,
    resolveBaseClass,
  );
  if (!resolved || resolved.returns.length === 0) return false;

  const extraCleanupCtx = { cls: enclosingCls, sf, filePath: currentNormPath };
  return resolved.returns.every((retExpr) => {
    const unwrapped = unwrapTsExpression(retExpr);
    if (
      isKnownFiniteObservableExpr(
        unwrapped,
        resolved.ownerSf,
        resolved.methodScope,
        resolved.ownerCls,
        depth + 1,
      )
    ) {
      return true;
    }
    if (
      hasSafeUnsubscribePipeForExpr(
        unwrapped,
        resolved.methodScope,
        unwrapped,
        resolved.ownerSf,
        resolved.ownerCls,
        resolved.ownerPath,
        resolveBaseClass,
        extraCleanupCtx,
        subclassesByBaseName,
      )
    ) {
      return true;
    }
    return isHelperMethodCallSafeOrFinite(
      unwrapped,
      resolved.methodScope,
      resolved.ownerSf,
      resolved.ownerCls,
      resolved.ownerPath,
      resolveBaseClass,
      subclassesByBaseName,
      depth + 1,
    );
  });
}

function isKnownFiniteObservableExpr(
  expr: ts.Expression,
  sf: ts.SourceFile,
  scopeNode: ts.Node | undefined,
  enclosingCls: ts.ClassDeclaration | undefined,
  depth = 0,
): boolean {
  let cur: ts.Expression = unwrapTsExpression(expr);

  // Unwrap chained `.pipe(...)` calls; if any pipe introduces a higher-order/repeating stream
  // (e.g. switchMap(() => interval(1000)) or repeat()), the resulting stream is NOT finite.
  while (
    ts.isCallExpression(cur) &&
    ts.isPropertyAccessExpression(cur.expression) &&
    cur.expression.name.text === 'pipe'
  ) {
    for (const arg of cur.arguments) {
      const unwrappedArg = unwrapTsExpression(arg);
      if (ts.isCallExpression(unwrappedArg)) {
        const opName = getDirectCalleeName(unwrappedArg.expression);
        if (opName && HIGHER_ORDER_OR_REPEATING_OPERATORS.has(opName)) {
          return false;
        }
      }
    }
    cur = unwrapTsExpression(cur.expression.expression);
  }

  if (depth < 2) {
    const resolved = resolveLocalObservableInitializer(cur, scopeNode, enclosingCls, cur.pos);
    if (resolved) {
      return isKnownFiniteObservableExpr(resolved.expr, sf, scopeNode, enclosingCls, depth + 1);
    }
  }

  const exprText = cur.getText(sf).trim();

  // `EMPTY` completes immediately without emitting
  if (exprText === 'EMPTY') {
    return true;
  }

  // Direct HttpClient calls (`this.http.*`, `this._http.*`, `this.httpClient.*`, `this._httpClient.*`, `httpClient.*`)
  if (/^(?:this\.)?(?:_?http|_?httpClient)\.[a-zA-Z_$]\w*\s*(?:<[\s\S]*?>)?\s*\(/.test(exprText)) {
    return true;
  }

  // Known finite creation / Promise / Material, PrimeNG, CDK & NgZorro Dialog / Confirm / SnackBar observables
  if (
    /^(?:of|firstValueFrom|lastValueFrom)\s*(?:<[\s\S]*?>)?\s*\(/.test(exprText) ||
    /\.(?:afterClosed|afterDismissed|afterOpened|beforeClosed|onAction)\s*\(/.test(exprText) ||
    /\.onClose(?:\s*\(\s*\))?$/.test(exprText) ||
    /(?:^|\.)(?:_?(?:confirm|confirmation|dialog|modal|alert|message)(?:Service|Dialog|Modal)?)\.(?:confirm|confirmDiscard|confirmDelete|openConfirm|askConfirm)\s*(?:<[\s\S]*?>)?\s*\(/i.test(
      exprText,
    ) ||
    /^this\.(?:confirm|confirmDiscard|confirmDelete|openConfirm)\s*(?:<[\s\S]*?>)?\s*\(/i.test(
      exprText,
    )
  ) {
    return true;
  }

  // `from(...)` is only finite when wrapping an array literal, string literal, or explicit Promise
  if (ts.isCallExpression(cur) && getDirectCalleeName(cur.expression) === 'from') {
    const firstArg = cur.arguments[0] ? unwrapTsExpression(cur.arguments[0]) : undefined;
    if (
      firstArg &&
      (ts.isArrayLiteralExpression(firstArg) ||
        ts.isStringLiteral(firstArg) ||
        (ts.isNewExpression(firstArg) && getDirectCalleeName(firstArg.expression) === 'Promise') ||
        (ts.isCallExpression(firstArg) &&
          ts.isPropertyAccessExpression(firstArg.expression) &&
          ts.isIdentifier(firstArg.expression.expression) &&
          firstArg.expression.expression.text === 'Promise'))
    ) {
      return true;
    }
    return false;
  }

  // A combined stream completes when every input completes.
  if (
    ts.isCallExpression(cur) &&
    ts.isIdentifier(cur.expression) &&
    COMBINATORS.has(cur.expression.text)
  ) {
    const inputs: ts.Expression[] = [];
    for (const [i, raw] of cur.arguments.entries()) {
      const arg = unwrapTsExpression(raw);
      if (ts.isArrayLiteralExpression(arg)) inputs.push(...arg.elements);
      else if (ts.isObjectLiteralExpression(arg)) {
        for (const prop of arg.properties) {
          if (!ts.isPropertyAssignment(prop)) return false;
          inputs.push(prop.initializer);
        }
      } else if (
        i > 0 &&
        i === cur.arguments.length - 1 &&
        (ts.isNumericLiteral(arg) || ts.isArrowFunction(arg))
      ) {
        continue; // merge concurrency or legacy result selector
      } else inputs.push(arg);
    }
    return (
      inputs.length > 0 &&
      inputs.every((input) => isKnownFiniteObservableExpr(input, sf, scopeNode, enclosingCls, depth))
    );
  }

  // Single-emission timer(delay) (exclude periodic timer(delay, interval))
  if (
    ts.isCallExpression(cur) &&
    getDirectCalleeName(cur.expression) === 'timer' &&
    cur.arguments.length <= 1
  ) {
    return true;
  }

  return false;
}

function isKnownFiniteObservable(
  subscribeCall: ts.CallExpression,
  sf: ts.SourceFile,
  enclosingCls?: ts.ClassDeclaration,
): boolean {
  if (!ts.isPropertyAccessExpression(subscribeCall.expression)) return false;
  return isKnownFiniteObservableExpr(
    subscribeCall.expression.expression,
    sf,
    findEnclosingFunctionLike(subscribeCall),
    enclosingCls,
  );
}

type ObservableStreamKind = 'infinite' | 'likely-oneshot' | 'component-owned' | 'route' | 'unknown';

const ROUTE_STREAM_RE = /^(?:params|queryParams|paramMap|queryParamMap|data|fragment|url|title)$/;
const OWNED_FORM_CREATOR_RE =
  /^(?:new\s+(?:Untyped)?Form(?:Group|Control|Array|Record)\b|(?:this\.)?\w*(?:fb|formBuilder|formConfig)\w*\s*\.\s*\w+\s*(?:<[\s\S]*?>)?\()/i;

function memberTypeName(cls: ts.ClassDeclaration, name: string): string | undefined {
  for (const member of cls.members) {
    if (ts.isPropertyDeclaration(member) && member.name.getText() === name) {
      const init = member.initializer && unwrapTsExpression(member.initializer);
      return (
        member.type?.getText() ??
        (init && ts.isCallExpression(init) && getDirectCalleeName(init.expression) === 'inject'
          ? init.arguments[0]?.getText()
          : undefined)
      );
    }
    if (ts.isConstructorDeclaration(member)) {
      const param = member.parameters.find((p) => p.name.getText() === name);
      if (param) return param.type?.getText();
    }
  }
  return undefined;
}

/** A form built by this component is collected together with it, like a Subject it owns. */
function isComponentOwnedForm(name: string, cls: ts.ClassDeclaration): boolean {
  let created = false;
  let foreign = false;
  const visit = (node: ts.Node): void => {
    let value: ts.Expression | undefined;
    if (ts.isPropertyDeclaration(node) && node.name.getText() === name) {
      if (node.modifiers?.some((m) => ts.isDecorator(m))) foreign = true;
      value = node.initializer;
    } else if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      node.left.getText() === `this.${name}`
    ) {
      value = node.right;
    }
    if (value) {
      if (OWNED_FORM_CREATOR_RE.test(unwrapTsExpression(value).getText())) created = true;
      else foreign = true;
    }
    ts.forEachChild(node, visit);
  };
  visit(cls);
  return created && !foreign;
}

const OWNED_SUBJECT_MEMBERS = new Set([
  'next', 'error', 'complete', 'value', 'getValue', 'subscribe', 'pipe', 'asObservable', 'closed', 'observed', 'unsubscribe',
]);
const LOCAL_ONLY_OPERATORS = new Set([
  'map', 'filter', 'tap', 'distinctUntilChanged', 'startWith', 'skip', 'scan', 'pairwise', 'debounceTime', 'auditTime', 'throttleTime',
]);

/**
 * A Subject created by the component and never handed to anyone else is collected together with it.
 * Its subscription is not a leak, although callbacks can still run after destroy.
 */
function isComponentOwnedSubject(expr: ts.Expression, cls: ts.ClassDeclaration | undefined): boolean {
  let cur = unwrapTsExpression(expr);
  while (
    ts.isCallExpression(cur) &&
    ts.isPropertyAccessExpression(cur.expression) &&
    cur.expression.name.text === 'pipe'
  ) {
    for (const arg of cur.arguments) {
      const op = unwrapTsExpression(arg);
      if (!ts.isCallExpression(op) || !LOCAL_ONLY_OPERATORS.has(getDirectCalleeName(op.expression) ?? '')) return false;
    }
    cur = unwrapTsExpression(cur.expression.expression);
  }
  if (!cls || !ts.isPropertyAccessExpression(cur) || cur.expression.kind !== ts.SyntaxKind.ThisKeyword) return false;
  const name = cur.name.text;
  const member = cls.members.find(
    (m): m is ts.PropertyDeclaration =>
      ts.isPropertyDeclaration(m) &&
      (ts.isIdentifier(m.name) || ts.isPrivateIdentifier(m.name)) &&
      m.name.text === name,
  );
  const init = member?.initializer && unwrapTsExpression(member.initializer);
  if (
    !init ||
    !ts.isNewExpression(init) ||
    !/^(?:Subject|BehaviorSubject|ReplaySubject)$/.test(getDirectCalleeName(init.expression) ?? '')
  ) {
    return false;
  }
  let owned = true;
  const visit = (node: ts.Node): void => {
    if (!owned) return;
    if (
      ts.isPropertyAccessExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ThisKeyword &&
      node.name.text === name
    ) {
      const use = node.parent;
      // Combining it with other streams subscribes to it; the combined stream is judged on its own.
      if (
        ts.isCallExpression(use) &&
        ts.isIdentifier(use.expression) &&
        COMBINATORS.has(use.expression.text)
      ) {
        return;
      }
      if (!ts.isPropertyAccessExpression(use) || use.expression !== node || !OWNED_SUBJECT_MEMBERS.has(use.name.text)) {
        owned = false;
      }
      return;
    }
    // `{ records$ } = this`, `this['records$']` and passing `this` along can all expose the Subject.
    if (
      node.kind === ts.SyntaxKind.ThisKeyword &&
      !(ts.isPropertyAccessExpression(node.parent) && node.parent.expression === node)
    ) {
      owned = false;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(cls);
  return owned;
}

const INFINITE_CREATOR_RE = /^(?:interval|fromEvent|fromEventPattern|webSocket)\s*(?:<[\s\S]*?>)?\s*\(/;
const INFINITE_PROP_RE =
  /\.(?:valueChanges|statusChanges|events|params|queryParams|paramMap|queryParamMap|data|fragment|url|changes)$|\.asObservable\s*\(\s*\)$/;
const INFINITE_METHOD_RE =
  /^(?:observe|select|watch|listen|stream|subscribeTo|poll|connect|on[A-Z])/;
const SERVICE_RECEIVER_RE =
  /(?:^|\.)_?(?:[a-zA-Z0-9_]*(?:Service|Api|Client|Http|Rest|Backend|Gateway|Repository|Repo|Flow|Uploader|Loader|Downloader|Scanner|Printer|Storage|Auth|Session)|api|http|s3|graphql|apollo|guidedFlow)$/i;
const ONESHOT_METHOD_RE =
  /^(?:get|post|put|patch|delete|remove|fetch|load|find|search|list|query|read|show|create|add|insert|save|store|update|edit|upsert|submit|send|apply|approve|reject|cancel|close|start|stop|advance|execute|run|trigger|refresh|reload|sync|export|import|upload|download|print|issue|scan|resolve|check|verify|validate|invalidate|calculate|compute|preview|open|confirm)/i;

/** A source that keeps emitting until someone unsubscribes. */
function isEndlessSource(cur: ts.Expression, sf: ts.SourceFile): boolean {
  const exprText = cur.getText(sf).trim();

  // Proven infinite creators & streams
  if (
    exprText === 'NEVER' ||
    INFINITE_CREATOR_RE.test(exprText) ||
    INFINITE_PROP_RE.test(exprText)
  ) {
    return true;
  }

  // Periodic timer(delay, period)
  if (
    ts.isCallExpression(cur) &&
    getDirectCalleeName(cur.expression) === 'timer' &&
    cur.arguments.length >= 2
  ) {
    return true;
  }

  // Constructed Subject/BehaviorSubject/ReplaySubject or `$`-suffixed stream property/identifier
  if (
    ts.isNewExpression(cur) &&
    /^(?:Subject|BehaviorSubject|ReplaySubject)$/.test(getDirectCalleeName(cur.expression) ?? '')
  ) {
    return true;
  }
  if (
    (ts.isIdentifier(cur) && cur.text.endsWith('$')) ||
    (ts.isPropertyAccessExpression(cur) && cur.name.text.endsWith('$'))
  ) {
    return true;
  }

  if (ts.isCallExpression(cur) && ts.isPropertyAccessExpression(cur.expression)) {
    const methodName = cur.expression.name.text;
    // `store.select(...)` is a live query; `itemService.selectPrice(...)` is a repository-style read.
    const isRepositorySelect =
      /^select[A-Z]/.test(methodName) && !/(?:store|facade|query|state)$/i.test(cur.expression.expression.getText(sf).trim());
    return !isRepositorySelect && (INFINITE_METHOD_RE.test(methodName) || methodName.endsWith('$'));
  }
  return false;
}

/** Does the stream this operator switches to run forever, with nothing inside the callback to end it? */
function opensEndlessStream(op: ts.CallExpression, sf: ts.SourceFile): boolean {
  if (/^(?:repeat|repeatWhen|expand)$/.test(getDirectCalleeName(op.expression) ?? '')) return true;
  const results: ts.Expression[] = [];
  const callback = op.arguments[0];
  if (callback && (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback))) {
    if (!ts.isBlock(callback.body)) results.push(callback.body);
    else {
      const visit = (node: ts.Node): void => {
        if (ts.isReturnStatement(node) && node.expression) results.push(node.expression);
        else if (!ts.isFunctionLike(node)) ts.forEachChild(node, visit);
      };
      visit(callback.body);
    }
  }
  return results.some(function isEndless(result): boolean {
    let cur = unwrapTsExpression(result);
    if (ts.isConditionalExpression(cur)) return isEndless(cur.whenTrue) || isEndless(cur.whenFalse);
    while (ts.isCallExpression(cur) && ts.isPropertyAccessExpression(cur.expression) && cur.expression.name.text === 'pipe') {
      const names = cur.arguments.map((arg) => (ts.isCallExpression(arg) ? getDirectCalleeName(arg.expression) : undefined));
      if (names.some((n) => n && (SAFE_UNSUBSCRIBE_PIPE_OPERATORS.has(n) || n === 'take'))) return false;
      cur = unwrapTsExpression(cur.expression.expression);
    }
    return isEndlessSource(cur, sf);
  });
}

function classifyObservableStream(
  subscribeCall: ts.CallExpression,
  sf: ts.SourceFile,
  enclosingCls: ts.ClassDeclaration | undefined,
  dna?: RepoDNA,
): ObservableStreamKind {
  if (!ts.isPropertyAccessExpression(subscribeCall.expression)) return 'unknown';

  // `takeUntilDestroyed` BEFORE `switchMap` ends the source but not the inner stream, which only leaks if it never ends.
  const trailing = trailingOpsAfterSafePipe(subscribeCall, enclosingCls);
  if (trailing.length > 0) {
    return trailing.some((op) => opensEndlessStream(op, sf)) ? 'infinite' : 'unknown';
  }
  if (isComponentOwnedSubject(subscribeCall.expression.expression, enclosingCls)) return 'component-owned';

  const scopeNode = findEnclosingFunctionLike(subscribeCall);
  let cur: ts.Expression = unwrapTsExpression(subscribeCall.expression.expression);
  let hasRepeatingOp = false;

  while (
    ts.isCallExpression(cur) &&
    ts.isPropertyAccessExpression(cur.expression) &&
    cur.expression.name.text === 'pipe'
  ) {
    for (const arg of cur.arguments) {
      const u = unwrapTsExpression(arg);
      if (ts.isCallExpression(u)) {
        const opName = getDirectCalleeName(u.expression);
        if (opName === 'repeat' || opName === 'repeatWhen' || opName === 'expand') {
          hasRepeatingOp = true;
        }
      }
    }
    cur = unwrapTsExpression(cur.expression.expression);
  }
  if (hasRepeatingOp) return 'infinite';

  for (let depth = 0; depth < 2; depth++) {
    const resolved = resolveLocalObservableInitializer(cur, scopeNode, enclosingCls, cur.pos);
    if (!resolved) break;
    cur = unwrapTsExpression(resolved.expr);
    while (
      ts.isCallExpression(cur) &&
      ts.isPropertyAccessExpression(cur.expression) &&
      cur.expression.name.text === 'pipe'
    ) {
      cur = unwrapTsExpression(cur.expression.expression);
    }
  }

  const exprText = cur.getText(sf).trim();

  if (enclosingCls && ts.isPropertyAccessExpression(cur)) {
    const owner = /^this\.(\w+)/.exec(cur.expression.getText(sf))?.[1];
    // Angular ends a routed component together with its ActivatedRoute.
    if (
      owner &&
      ROUTE_STREAM_RE.test(cur.name.text) &&
      cur.expression.getText(sf) === `this.${owner}` &&
      memberTypeName(enclosingCls, owner) === 'ActivatedRoute'
    ) {
      return 'route';
    }
    if (
      owner &&
      /^(?:valueChanges|statusChanges)$/.test(cur.name.text) &&
      isComponentOwnedForm(owner, enclosingCls)
    ) {
      return 'component-owned';
    }
  }

  if (isEndlessSource(cur, sf)) return 'infinite';

  // Method call on receiver (`this.fooService.getItems()`, `api.get()`, etc.)
  if (ts.isCallExpression(cur) && ts.isPropertyAccessExpression(cur.expression)) {
    const methodName = cur.expression.name.text;
    const recvText = cur.expression.expression.getText(sf).trim();
    // `store.select(...)` is a live query; `itemService.selectPrice(...)` is a repository-style read.
    const isRepositorySelect =
      /^select[A-Z]/.test(methodName) && !/(?:store|facade|query|state)$/i.test(recvText);
    const baseApi = dna?.goldenPatterns.baseApiServiceName;
    const matchesBaseApi = Boolean(
      baseApi && new RegExp(`(?:^|\\.)${escapeRegExp(baseApi)}$`, 'i').test(recvText),
    );
    if (
      matchesBaseApi ||
      SERVICE_RECEIVER_RE.test(recvText) ||
      ONESHOT_METHOD_RE.test(methodName) ||
      isRepositorySelect
    ) {
      return 'likely-oneshot';
    }
  }

  return 'unknown';
}

function shouldPreferTakeUntilDestroySubject(
  enclosingCls: ts.ClassDeclaration | undefined,
  sf: ts.SourceFile,
  dna?: RepoDNA,
): boolean {
  if (
    dna?.goldenPatterns.angularMajorVersion !== undefined &&
    dna.goldenPatterns.angularMajorVersion < 16
  ) {
    return true;
  }

  if (enclosingCls) {
    // If class already has DestroyRef / destroyRef, prefer takeUntilDestroyed
    let hasDestroyRef = false;
    let hasDestroySubject = false;
    for (const m of enclosingCls.members) {
      if (
        ts.isPropertyDeclaration(m) &&
        (ts.isIdentifier(m.name) || ts.isPrivateIdentifier(m.name))
      ) {
        const name = m.name.text;
        const typeText = m.type?.getText(sf) ?? '';
        const initText = m.initializer?.getText(sf) ?? '';
        if (
          /destroyRef/i.test(name) ||
          /\bDestroyRef\b/.test(typeText) ||
          /\binject\s*\(\s*DestroyRef\s*\)/.test(initText)
        ) {
          hasDestroyRef = true;
        }
        if (/^(?:_?destroy|destroyed|closed|ngUnsubscribe|unsub)\$$/i.test(name)) {
          hasDestroySubject = true;
        }
      }
      if (ts.isConstructorDeclaration(m)) {
        for (const p of m.parameters) {
          const pName = ts.isIdentifier(p.name) ? p.name.text : '';
          const pType = p.type?.getText(sf) ?? '';
          if (/destroyRef/i.test(pName) || /\bDestroyRef\b/.test(pType)) {
            hasDestroyRef = true;
          }
        }
      }
    }
    if (hasDestroyRef) return false;
    if (hasDestroySubject) return true;

    // Check explicit `@Component({ standalone: false })`
    const decs = ts.canHaveDecorators(enclosingCls) ? ts.getDecorators(enclosingCls) ?? [] : [];
    for (const dec of decs) {
      if (ts.isCallExpression(dec.expression) && dec.expression.arguments[0]) {
        const arg = dec.expression.arguments[0];
        if (ts.isObjectLiteralExpression(arg)) {
          for (const prop of arg.properties) {
            if (ts.isPropertyAssignment(prop)) {
              const key = prop.name.getText(sf).replace(/^['"]|['"]$/g, '');
              if (key === 'standalone' && prop.initializer.kind === ts.SyntaxKind.FalseKeyword) {
                return true;
              }
              if (key === 'standalone' && prop.initializer.kind === ts.SyntaxKind.TrueKeyword) {
                return false;
              }
            }
          }
        }
      }
    }

    const implementsOnDestroy = Boolean(
      enclosingCls.heritageClauses?.some(
        (hc) =>
          hc.token === ts.SyntaxKind.ImplementsKeyword &&
          hc.types.some((t) => t.expression.getText(sf) === 'OnDestroy'),
      ),
    );
    if (implementsOnDestroy) return true;
  }

  if (dna?.goldenPatterns.diStyle === 'constructor') {
    return true;
  }
  return false;
}

interface SubscriptionTarget {
  kind: 'member' | 'local' | 'owner-member';
  name: string;
  /** Root receiver text for chained bags (`owner` in `owner.subscriptions.add(...)` or `this.ctx` in `this.ctx.subs.add(...)`) */
  ownerExpr?: string;
  /** When a local variable `const sub = ...` is added to `this.subs.add(sub)`, preserve both */
  localAlias?: string;
}

function findEnclosingFunctionLike(node: ts.Node): ts.Node | undefined {
  let cur: ts.Node | undefined = node.parent;
  while (cur) {
    if (
      ts.isMethodDeclaration(cur) ||
      ts.isConstructorDeclaration(cur) ||
      ts.isFunctionDeclaration(cur) ||
      ts.isArrowFunction(cur) ||
      ts.isFunctionExpression(cur)
    ) {
      return cur;
    }
    cur = cur.parent;
  }
  return undefined;
}

function findScopeDeclaringLocal(node: ts.Node, localName: string): ts.Node | undefined {
  let cur: ts.Node | undefined = findEnclosingFunctionLike(node);
  while (cur) {
    let declaredHere = false;
    if (ts.isFunctionLike(cur)) {
      if (cur.parameters.some((p) => ts.isIdentifier(p.name) && p.name.text === localName)) {
        declaredHere = true;
      }
    }
    if (!declaredHere) {
      const body = 'body' in cur && cur.body ? (cur.body as ts.Node) : cur;
      const scan = (n: ts.Node): void => {
        if (declaredHere) return;
        if (n !== cur && ts.isFunctionLike(n)) return;
        if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === localName) {
          declaredHere = true;
          return;
        }
        ts.forEachChild(n, scan);
      };
      scan(body);
    }
    if (declaredHere) return cur;
    if (
      ts.isMethodDeclaration(cur) ||
      ts.isConstructorDeclaration(cur) ||
      ts.isFunctionDeclaration(cur)
    ) {
      break;
    }
    cur = findEnclosingFunctionLike(cur);
  }
  return undefined;
}

function isIdentifierThisAlias(identName: string, scopeNode: ts.Node | undefined): boolean {
  if (!scopeNode) return false;
  let found = false;
  const visit = (n: ts.Node): void => {
    if (found) return;
    if (
      ts.isVariableDeclaration(n) &&
      ts.isIdentifier(n.name) &&
      n.name.text === identName &&
      n.initializer &&
      unwrapTsExpression(n.initializer).kind === ts.SyntaxKind.ThisKeyword
    ) {
      found = true;
      return;
    }
    ts.forEachChild(n, visit);
  };
  visit(scopeNode);
  return found;
}

function isIdentifierFunctionParameter(identName: string, node: ts.Node): boolean {
  let cur: ts.Node | undefined = node.parent;
  while (cur) {
    if (ts.isFunctionLike(cur)) {
      if (cur.parameters.some((p) => ts.isIdentifier(p.name) && p.name.text === identName)) {
        return true;
      }
    }
    cur = cur.parent;
  }
  return false;
}

function resolveBagContainerTarget(
  container: ts.Expression,
  scopeNode: ts.Node | undefined,
): { kind: 'member' | 'local' | 'owner-member'; name: string; ownerExpr?: string } | null {
  const u = unwrapTsExpression(container);
  if (ts.isPropertyAccessExpression(u)) {
    const base = unwrapTsExpression(u.expression);
    if (base.kind === ts.SyntaxKind.ThisKeyword) {
      return { kind: 'member', name: u.name.text };
    }
    if (ts.isIdentifier(base)) {
      if (isIdentifierThisAlias(base.text, scopeNode)) {
        return { kind: 'member', name: u.name.text };
      }
      return { kind: 'owner-member', name: u.name.text, ownerExpr: base.text };
    }
    if (ts.isPropertyAccessExpression(base) && base.expression.kind === ts.SyntaxKind.ThisKeyword) {
      return { kind: 'owner-member', name: u.name.text, ownerExpr: `this.${base.name.text}` };
    }
  }
  if (ts.isIdentifier(u)) {
    return { kind: 'local', name: u.text };
  }
  return null;
}

function findBagReceivingLocalSub(
  localName: string,
  scopeNode: ts.Node | undefined,
): { kind: 'member' | 'local' | 'owner-member'; name: string; ownerExpr?: string } | null {
  if (!scopeNode) return null;
  let bag: { kind: 'member' | 'local' | 'owner-member'; name: string; ownerExpr?: string } | null = null;
  const visit = (n: ts.Node): void => {
    if (bag) return;
    if (
      ts.isCallExpression(n) &&
      ts.isPropertyAccessExpression(n.expression) &&
      (n.expression.name.text === 'add' || n.expression.name.text === 'push') &&
      n.arguments.some((a) => ts.isIdentifier(a) && a.text === localName)
    ) {
      const resolved = resolveBagContainerTarget(n.expression.expression, scopeNode);
      if (resolved) {
        bag = resolved;
        return;
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(scopeNode);
  return bag;
}

function extractSubscriptionTarget(
  subscribeCall: ts.CallExpression,
): SubscriptionTarget | null {
  let parent: ts.Node | undefined = subscribeCall.parent;
  while (
    parent &&
    (ts.isParenthesizedExpression(parent) ||
      ts.isAsExpression(parent) ||
      ts.isSatisfiesExpression(parent) ||
      ts.isNonNullExpression(parent) ||
      ts.isTypeAssertionExpression(parent))
  ) {
    parent = parent.parent;
  }
  if (!parent) return null;

  // Property initializer: `private readonly fieldSub = this.stream$.subscribe(...)` or `#sub = ...`
  if (
    ts.isPropertyDeclaration(parent) &&
    (ts.isIdentifier(parent.name) || ts.isPrivateIdentifier(parent.name))
  ) {
    return { kind: 'member', name: parent.name.text };
  }

  // Array literal initializer: `private readonly listSubs = [this.s$.subscribe(...)]`
  if (ts.isArrayLiteralExpression(parent)) {
    let arrParent: ts.Node | undefined = parent.parent;
    while (
      arrParent &&
      (ts.isParenthesizedExpression(arrParent) ||
        ts.isAsExpression(arrParent) ||
        ts.isSatisfiesExpression(arrParent))
    ) {
      arrParent = arrParent.parent;
    }
    if (arrParent) {
      if (
        ts.isPropertyDeclaration(arrParent) &&
        (ts.isIdentifier(arrParent.name) || ts.isPrivateIdentifier(arrParent.name))
      ) {
        return { kind: 'member', name: arrParent.name.text };
      }
      if (
        ts.isBinaryExpression(arrParent) &&
        arrParent.operatorToken.kind === ts.SyntaxKind.EqualsToken
      ) {
        const lhs = arrParent.left;
        if (ts.isPropertyAccessExpression(lhs) && lhs.expression.kind === ts.SyntaxKind.ThisKeyword) {
          return { kind: 'member', name: lhs.name.text };
        }
        if (ts.isIdentifier(lhs)) {
          return { kind: 'local', name: lhs.text };
        }
      }
      if (ts.isVariableDeclaration(arrParent) && ts.isIdentifier(arrParent.name)) {
        return { kind: 'local', name: arrParent.name.text };
      }
    }
  }

  // this.sub = obs$.subscribe(...), owner.sub = obs$.subscribe(...), or sub = obs$.subscribe(...)
  if (ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
    const scopeNode = findEnclosingFunctionLike(subscribeCall);
    const lhs = unwrapTsExpression(parent.left);
    if (ts.isPropertyAccessExpression(lhs)) {
      const resolved = resolveBagContainerTarget(lhs, scopeNode);
      if (resolved) return resolved;
    }
    if (ts.isIdentifier(lhs)) {
      const bag = findBagReceivingLocalSub(lhs.text, scopeNode);
      return bag
        ? { kind: bag.kind, name: bag.name, ownerExpr: bag.ownerExpr, localAlias: lhs.text }
        : { kind: 'local', name: lhs.text };
    }
    return null;
  }

  // const sub = obs$.subscribe(...)
  if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) {
    const localName = parent.name.text;
    const bag = findBagReceivingLocalSub(localName, findEnclosingFunctionLike(subscribeCall));
    return bag
      ? { kind: bag.kind, name: bag.name, ownerExpr: bag.ownerExpr, localAlias: localName }
      : { kind: 'local', name: localName };
  }

  // this.subs.add(obs$.subscribe(...)), owner.subscriptions.add(...), subs.add(...), this.subscriptions.push(...)
  if (
    ts.isCallExpression(parent) &&
    ts.isPropertyAccessExpression(parent.expression) &&
    (parent.expression.name.text === 'add' || parent.expression.name.text === 'push')
  ) {
    return resolveBagContainerTarget(parent.expression.expression, findEnclosingFunctionLike(subscribeCall));
  }

  return null;
}

function astBodyUnsubscribesTarget(
  root: ts.Node,
  targetNames: Set<string>,
  requireThisPrefix: boolean,
  requireSubjectNext = false,
): boolean {
  let foundUnsub = false;
  let foundNext = false;
  let foundComplete = false;
  const derivedElementNames = new Set<string>();

  const receiverMatchesTarget = (expr: ts.Expression): boolean => {
    const unwrapped = unwrapTsExpression(expr);
    if (
      ts.isPropertyAccessExpression(unwrapped) &&
      unwrapped.expression.kind === ts.SyntaxKind.ThisKeyword
    ) {
      return targetNames.has(unwrapped.name.text);
    }
    if (ts.isIdentifier(unwrapped) && derivedElementNames.has(unwrapped.text)) {
      return true;
    }
    if (!requireThisPrefix && ts.isIdentifier(unwrapped)) {
      return targetNames.has(unwrapped.text);
    }
    return false;
  };

  // Direct identifier/member reference passed directly as teardown callback: `destroyRef.onDestroy(unsub)`
  // (Only valid for subscription teardown, NEVER for `takeUntil` subject `.next()`!)
  if (!requireSubjectNext && ts.isExpression(root) && receiverMatchesTarget(root)) {
    return true;
  }

  const visit = (n: ts.Node): void => {
    if (requireSubjectNext ? foundNext : foundUnsub) return;

    // Local element extracted from target array/bag inside a loop:
    // `const s = this.subs[i]; s.unsubscribe();` or `const s = this.subs.pop(); s?.unsubscribe();`
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) {
      const init = unwrapTsExpression(n.initializer);
      if (
        (ts.isElementAccessExpression(init) && receiverMatchesTarget(init.expression)) ||
        (ts.isCallExpression(init) &&
          ts.isPropertyAccessExpression(init.expression) &&
          (init.expression.name.text === 'pop' || init.expression.name.text === 'shift') &&
          receiverMatchesTarget(init.expression.expression))
      ) {
        derivedElementNames.add(n.name.text);
      }
    }

    // `for (const s of this.arr) { s.unsubscribe(); }` (or `s()` teardown fn)
    if (ts.isForOfStatement(n) && receiverMatchesTarget(n.expression)) {
      let loopVarName: string | null = null;
      if (ts.isVariableDeclarationList(n.initializer)) {
        const decl = n.initializer.declarations[0];
        if (decl && ts.isIdentifier(decl.name)) {
          loopVarName = decl.name.text;
        }
      } else if (ts.isIdentifier(n.initializer)) {
        loopVarName = n.initializer.text;
      }
      if (loopVarName) {
        const loopVarSet = new Set([loopVarName]);
        if (astBodyUnsubscribesTarget(n.statement, loopVarSet, false, requireSubjectNext)) {
          if (requireSubjectNext) foundNext = true;
          else foundUnsub = true;
          return;
        }
      }
    }

    if (ts.isCallExpression(n)) {
      const callee = unwrapTsExpression(n.expression);

      // Direct teardown function call: `unsub()` or `this.unsub()` / `this.unsub?.()`
      if (!requireSubjectNext && receiverMatchesTarget(callee)) {
        foundUnsub = true;
        return;
      }

      if (ts.isPropertyAccessExpression(callee)) {
        const methodName = callee.name.text;
        const receiver = unwrapTsExpression(callee.expression);

        if (methodName === 'unsubscribe') {
          if (receiverMatchesTarget(receiver)) {
            foundUnsub = true;
            if (!requireSubjectNext) return;
          }
          // `this.arr[i].unsubscribe()`
          if (ts.isElementAccessExpression(receiver) && receiverMatchesTarget(receiver.expression)) {
            foundUnsub = true;
            if (!requireSubjectNext) return;
          }
          // `while (this.subs.length) { this.subs.pop()?.unsubscribe(); }` / `.shift()?.unsubscribe()`
          if (
            ts.isCallExpression(receiver) &&
            ts.isPropertyAccessExpression(receiver.expression) &&
            (receiver.expression.name.text === 'pop' || receiver.expression.name.text === 'shift') &&
            receiverMatchesTarget(receiver.expression.expression)
          ) {
            foundUnsub = true;
            if (!requireSubjectNext) return;
          }
        }

        // `boundSub.unsubscribe.bind(boundSub)` / `this.sub.unsubscribe.bind(this.sub)`
        if (
          methodName === 'bind' &&
          ts.isPropertyAccessExpression(receiver) &&
          receiver.name.text === 'unsubscribe' &&
          receiverMatchesTarget(receiver.expression)
        ) {
          foundUnsub = true;
          if (!requireSubjectNext) return;
        }

        // `this.destroy$.next.bind(this.destroy$)`
        if (
          methodName === 'bind' &&
          ts.isPropertyAccessExpression(receiver) &&
          receiver.name.text === 'next' &&
          receiverMatchesTarget(receiver.expression)
        ) {
          foundNext = true;
          if (requireSubjectNext) return;
        }

        // `this.subs.forEach(s => s.unsubscribe())` or `this.subs.forEach(s => s())`
        // (Strictly require the callback parameter `s` itself to be unsubscribed/called — never `s => logSub(s)`!)
        if (methodName === 'forEach' && receiverMatchesTarget(receiver)) {
          for (const a of n.arguments) {
            const cb = unwrapTsExpression(a);
            if (
              (ts.isArrowFunction(cb) || ts.isFunctionExpression(cb)) &&
              cb.parameters.length >= 1 &&
              ts.isIdentifier(cb.parameters[0].name)
            ) {
              const paramName = cb.parameters[0].name.text;
              if (astBodyUnsubscribesTarget(cb.body, new Set([paramName]), false, requireSubjectNext)) {
                if (requireSubjectNext) foundNext = true;
                else foundUnsub = true;
                return;
              }
            }
          }
        }

        if (methodName === 'next' && receiverMatchesTarget(receiver)) {
          foundNext = true;
          if (requireSubjectNext) return;
        }
        if (methodName === 'complete' && receiverMatchesTarget(receiver)) {
          foundComplete = true;
        }
      }
    }
    ts.forEachChild(n, visit);
  };

  visit(root);
  if (requireSubjectNext) {
    return foundNext;
  }
  return foundUnsub || (foundNext && foundComplete);
}

function collectTeardownAliasNames(
  scopeNode: ts.Node,
  targetNames: Set<string>,
  requireSubjectNext = false,
): Set<string> {
  const aliases = new Set<string>();
  const visit = (n: ts.Node): void => {
    if (
      (ts.isVariableDeclaration(n) || ts.isPropertyDeclaration(n)) &&
      (ts.isIdentifier(n.name) || ts.isPrivateIdentifier(n.name)) &&
      n.initializer
    ) {
      const init = unwrapTsExpression(n.initializer);
      const isBoundOrFn =
        ts.isArrowFunction(init) ||
        ts.isFunctionExpression(init) ||
        (ts.isCallExpression(init) &&
          ts.isPropertyAccessExpression(init.expression) &&
          init.expression.name.text === 'bind');
      if (isBoundOrFn) {
        const checkTarget =
          ts.isArrowFunction(init) || ts.isFunctionExpression(init) ? init.body : init;
        if (astBodyUnsubscribesTarget(checkTarget, targetNames, false, requireSubjectNext)) {
          aliases.add(n.name.text);
        }
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(scopeNode);
  return aliases;
}

function collectClassHelperMethodBodies(
  cls: ts.ClassDeclaration,
  sf: ts.SourceFile,
): Map<string, ts.Node> {
  const map = new Map<string, ts.Node>();
  for (const member of cls.members) {
    if (ts.isMethodDeclaration(member) && member.body) {
      map.set(member.name.getText(sf), member.body);
    } else if (
      ts.isPropertyDeclaration(member) &&
      (ts.isIdentifier(member.name) || ts.isPrivateIdentifier(member.name)) &&
      member.initializer
    ) {
      const init = unwrapTsExpression(member.initializer);
      if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
        map.set(member.name.text, init.body);
      }
    }
  }
  return map;
}

function collectThisMethodCalls(root: ts.Node): string[] {
  const called: string[] = [];
  const visit = (n: ts.Node): void => {
    if (
      ts.isCallExpression(n) &&
      ts.isPropertyAccessExpression(n.expression) &&
      n.expression.expression.kind === ts.SyntaxKind.ThisKeyword
    ) {
      called.push(n.expression.name.text);
    }
    ts.forEachChild(n, visit);
  };
  visit(root);
  return called;
}

function collectInheritedHelperMethodBodies(
  cls: ts.ClassDeclaration,
  sf: ts.SourceFile,
  currentNormPath?: string,
  resolveBaseClass?: BaseClassResolver,
  maxDepth = 3,
): Map<string, ts.Node> {
  const merged = new Map<string, ts.Node>();
  const chain: Array<{ cls: ts.ClassDeclaration; sf: ts.SourceFile }> = [{ cls, sf }];
  let curCls = cls;
  let curSf = sf;
  let curPath = currentNormPath;
  for (let d = 0; d < maxDepth; d++) {
    if (!resolveBaseClass || !curPath || !classHasExtendsClause(curCls)) break;
    const base = resolveBaseClass(curCls, curSf, curPath);
    if (!base) break;
    chain.push({ cls: base.cls, sf: base.sf });
    curCls = base.cls;
    curSf = base.sf;
    curPath = base.filePath;
  }
  // Apply ancestors first so child overrides take precedence while inherited helpers remain visible
  for (let i = chain.length - 1; i >= 0; i--) {
    const map = collectClassHelperMethodBodies(chain[i].cls, chain[i].sf);
    for (const [k, v] of map) {
      merged.set(k, v);
    }
  }
  return merged;
}

function classIsAbstract(cls: ts.ClassDeclaration): boolean {
  const mods = ts.canHaveModifiers(cls) ? ts.getModifiers(cls) : undefined;
  return Boolean(mods?.some((m) => m.kind === ts.SyntaxKind.AbstractKeyword));
}

function classHasUnsubscribeForTargetInNgOnDestroy(
  cls: ts.ClassDeclaration,
  target: SubscriptionTarget,
  sf: ts.SourceFile,
  currentNormPath?: string,
  resolveBaseClass?: BaseClassResolver,
  acceptSingleSubjectTrigger = false,
  depth = 0,
  subclassesByBaseName?: Map<string, ResolvedBaseClass[]>,
): boolean {
  // Local variables cannot be referenced from ngOnDestroy()
  if (target.kind !== 'member') return false;

  const names = new Set<string>([target.name]);
  const ownHelpers = collectClassHelperMethodBodies(cls, sf);
  const allHelpers = collectInheritedHelperMethodBodies(cls, sf, currentNormPath, resolveBaseClass);
  const ngOnDestroyBody = ownHelpers.get('ngOnDestroy');

  if (ngOnDestroyBody) {
    // BFS over ngOnDestroy and any helper methods called via `this.cleanup()` (including inherited helpers, up to depth 4)
    const queue: Array<{ body: ts.Node; level: number }> = [{ body: ngOnDestroyBody, level: 0 }];
    const visitedHelpers = new Set<string>(['ngOnDestroy']);

    while (queue.length > 0) {
      const { body, level } = queue.shift()!;
      if (astBodyUnsubscribesTarget(body, names, true, acceptSingleSubjectTrigger)) {
        return true;
      }
      if (level < 4) {
        for (const helperName of collectThisMethodCalls(body)) {
          if (visitedHelpers.has(helperName)) continue;
          visitedHelpers.add(helperName);
          const helperBody = allHelpers.get(helperName);
          if (helperBody) {
            queue.push({ body: helperBody, level: level + 1 });
          }
        }
      }
    }
  }

  // Follow inheritance (`extends BaseComponent`) so inherited `this.subs` cleaned up in `BaseComponent.ngOnDestroy()` is recognized
  if (depth < 3 && resolveBaseClass && currentNormPath && classHasExtendsClause(cls)) {
    const base = resolveBaseClass(cls, sf, currentNormPath);
    if (base) {
      if (
        classHasUnsubscribeForTargetInNgOnDestroy(
          base.cls,
          target,
          base.sf,
          base.filePath,
          resolveBaseClass,
          acceptSingleSubjectTrigger,
          depth + 1,
          subclassesByBaseName,
        )
      ) {
        return true;
      }
    }
  }

  // For abstract base classes (`*.base.ts`) that defer `ngOnDestroy` to concrete subclasses (e.g. desktop/mobile split):
  // verify concrete subclass(es) extending this base class actually unsubscribe the member in `ngOnDestroy()`.
  if (
    depth === 0 &&
    !ngOnDestroyBody &&
    classIsAbstract(cls) &&
    cls.name &&
    subclassesByBaseName
  ) {
    const subs = subclassesByBaseName.get(cls.name.text);
    if (subs && subs.length > 0) {
      const anyCleaned = subs.some((sub) =>
        classHasUnsubscribeForTargetInNgOnDestroy(
          sub.cls,
          target,
          sub.sf,
          sub.filePath,
          resolveBaseClass,
          acceptSingleSubjectTrigger,
          1,
        ),
      );
      if (anyCleaned) return true;
    }
  }

  return false;
}

function isOwnerMemberTargetCleanedUp(
  subscribeCall: ts.CallExpression,
  target: SubscriptionTarget | null,
  enclosingCls: ts.ClassDeclaration | undefined,
  sf: ts.SourceFile,
  currentNormPath: string,
  componentAliases: Set<string>,
  directiveAliases: Set<string>,
  resolveBaseClass?: BaseClassResolver,
  subclassesByBaseName?: Map<string, ResolvedBaseClass[]>,
): boolean {
  if (!target || target.kind !== 'owner-member' || !target.ownerExpr) return false;

  // Case 1: `this.ctx.subs.add(...)` — verify ngOnDestroy cleans up `this.ctx` or `this.ctx.subs`
  if (target.ownerExpr.startsWith('this.') && enclosingCls) {
    const holderName = target.ownerExpr.slice('this.'.length);
    const allHelpers = collectInheritedHelperMethodBodies(
      enclosingCls,
      sf,
      currentNormPath,
      resolveBaseClass,
    );
    const ngOnDestroyBody = allHelpers.get('ngOnDestroy');
    if (ngOnDestroyBody) {
      const destroyText = ngOnDestroyBody.getText(sf);
      const escapedHolder = escapeRegExp(holderName);
      const escapedProp = escapeRegExp(target.name);
      if (
        new RegExp(
          `this\\.${escapedHolder}(?:\\?\\.|\\.)${escapedProp}(?:\\?\\.|\\.)unsubscribe\\s*\\(|this\\.${escapedHolder}(?:\\?\\.|\\.)(?:unsubscribe|dispose|destroy|cleanup|close)\\s*\\(`,
        ).test(destroyText)
      ) {
        return true;
      }
    }
    return false;
  }

  // Case 2: `owner.subscriptions.add(...)` inside a helper function/method taking `owner` as parameter
  // Verify `owner` is a parameter (not an untracked local object) AND the owning Component/Directive class
  // in this file actually unsubscribes `this.<target.name>` in `ngOnDestroy()`.
  if (!isIdentifierFunctionParameter(target.ownerExpr, subscribeCall)) {
    return false;
  }

  const memberTarget: SubscriptionTarget = { kind: 'member', name: target.name };
  if (
    enclosingCls &&
    classHasUnsubscribeForTargetInNgOnDestroy(
      enclosingCls,
      memberTarget,
      sf,
      currentNormPath,
      resolveBaseClass,
      false,
      0,
      subclassesByBaseName,
    )
  ) {
    return true;
  }

  // Helper function outside class body in the same `.component.ts` / `.directive.ts` file:
  // check the Component/Directive class declared in the same SourceFile.
  for (const stmt of sf.statements) {
    if (
      ts.isClassDeclaration(stmt) &&
      (hasComponentDecorator(stmt, sf, componentAliases) ||
        hasDirectiveDecorator(stmt, sf, directiveAliases))
    ) {
      if (
        classHasUnsubscribeForTargetInNgOnDestroy(
          stmt,
          memberTarget,
          sf,
          currentNormPath,
          resolveBaseClass,
          false,
          0,
          subclassesByBaseName,
        )
      ) {
        return true;
      }
    }
  }

  return false;
}

function collectDestroyRefIdentifiers(
  enclosingCls: ts.ClassDeclaration | undefined,
  scopeNode: ts.Node,
  sf: ts.SourceFile,
): Set<string> {
  const names = new Set<string>(['destroyRef', '_destroyRef']);

  const inspectDecl = (n: ts.Node): void => {
    if (
      (ts.isPropertyDeclaration(n) || ts.isVariableDeclaration(n) || ts.isParameter(n)) &&
      (ts.isIdentifier(n.name) || ts.isPrivateIdentifier(n.name))
    ) {
      const id = n.name.text;
      if (/destroyRef/i.test(id)) {
        names.add(id);
      } else if (n.type && /\bDestroyRef\b/.test(n.type.getText(sf))) {
        names.add(id);
      } else if (
        'initializer' in n &&
        n.initializer &&
        ts.isCallExpression(unwrapTsExpression(n.initializer))
      ) {
        const call = unwrapTsExpression(n.initializer) as ts.CallExpression;
        if (
          getDirectCalleeName(call.expression) === 'inject' &&
          call.arguments[0]?.getText(sf) === 'DestroyRef'
        ) {
          names.add(id);
        }
      }
    }
    ts.forEachChild(n, inspectDecl);
  };

  if (enclosingCls) inspectDecl(enclosingCls);
  if (scopeNode !== enclosingCls) inspectDecl(scopeNode);
  return names;
}

function isDestroyRefOnDestroyCall(
  call: ts.CallExpression,
  destroyRefNames: Set<string>,
  sf: ts.SourceFile,
): boolean {
  if (!ts.isPropertyAccessExpression(call.expression) || call.expression.name.text !== 'onDestroy') {
    return false;
  }
  const recv = unwrapTsExpression(call.expression.expression);
  // Direct `inject(DestroyRef).onDestroy(...)`
  if (
    ts.isCallExpression(recv) &&
    getDirectCalleeName(recv.expression) === 'inject' &&
    recv.arguments[0]?.getText(sf) === 'DestroyRef'
  ) {
    return true;
  }
  // `this._destroyRef.onDestroy(...)` / `this.dr.onDestroy(...)` / `this.#dr.onDestroy(...)`
  if (
    ts.isPropertyAccessExpression(recv) &&
    recv.expression.kind === ts.SyntaxKind.ThisKeyword &&
    destroyRefNames.has(recv.name.text)
  ) {
    return true;
  }
  // `dr.onDestroy(...)` / `destroyRef.onDestroy(...)`
  if (ts.isIdentifier(recv) && destroyRefNames.has(recv.text)) {
    return true;
  }
  return false;
}

function isCleanedUpByEffectOnCleanup(
  subscribeCall: ts.Node,
  target: SubscriptionTarget | null,
  requireSubjectNext = false,
): boolean {
  if (!target) return false;

  const baseTargetNames = new Set<string>([target.name]);
  if (target.localAlias) baseTargetNames.add(target.localAlias);

  // Walk up enclosing functions to find an Angular `effect((onCleanup) => ...)` or `afterRenderEffect((onCleanup) => ...)`
  let cur: ts.Node | undefined = subscribeCall.parent;
  while (cur) {
    if (ts.isArrowFunction(cur) || ts.isFunctionExpression(cur)) {
      let effectCall: ts.CallExpression | null = null;
      const parent = cur.parent;
      if (parent && ts.isCallExpression(parent)) {
        const calleeName = getDirectCalleeName(parent.expression);
        if (calleeName === 'effect' || calleeName === 'afterRenderEffect') {
          effectCall = parent;
        }
      } else if (
        parent &&
        ts.isPropertyAssignment(parent) &&
        parent.parent &&
        ts.isObjectLiteralExpression(parent.parent) &&
        parent.parent.parent &&
        ts.isCallExpression(parent.parent.parent) &&
        getDirectCalleeName(parent.parent.parent.expression) === 'afterRenderEffect'
      ) {
        effectCall = parent.parent.parent;
      }

      if (effectCall && cur.parameters.length >= 1 && ts.isIdentifier(cur.parameters[0].name)) {
        const cleanupParamName = cur.parameters[0].name.text;
        const targetNames = new Set<string>(baseTargetNames);
        for (const alias of collectTeardownAliasNames(cur.body, targetNames, requireSubjectNext)) {
          targetNames.add(alias);
        }

        let foundCleanup = false;
        const scan = (n: ts.Node): void => {
          if (foundCleanup) return;
          if (ts.isCallExpression(n)) {
            const callee = unwrapTsExpression(n.expression);
            if (ts.isIdentifier(callee) && callee.text === cleanupParamName) {
              for (const arg of n.arguments) {
                if (astBodyUnsubscribesTarget(arg, targetNames, false, requireSubjectNext)) {
                  foundCleanup = true;
                  return;
                }
              }
            }
          }
          ts.forEachChild(n, scan);
        };
        scan(cur.body);
        if (foundCleanup) return true;
      }
    }
    if (ts.isClassDeclaration(cur)) break;
    cur = cur.parent;
  }

  return false;
}

function isCleanedUpByDestroyRefOnDestroy(
  subscribeCall: ts.Node,
  target: SubscriptionTarget | null,
  enclosingCls: ts.ClassDeclaration | undefined,
  sf: ts.SourceFile,
  requireSubjectNext = false,
): boolean {
  // CRITICAL (S2-C4-NEW-03): A bare `.subscribe()` whose return value is never assigned to any
  // variable/bag can NEVER be unsubscribed inside `destroyRef.onDestroy(...)`!
  if (!target) return false;

  const scopesToCheck: ts.Node[] = [];
  if (target.kind === 'local') {
    const immScope = findEnclosingFunctionLike(subscribeCall);
    const declScope = findScopeDeclaringLocal(subscribeCall, target.name);
    if (immScope) scopesToCheck.push(immScope);
    if (declScope && declScope !== immScope) scopesToCheck.push(declScope);
  } else {
    const immScope = findEnclosingFunctionLike(subscribeCall);
    if (immScope) scopesToCheck.push(immScope);
    if (enclosingCls && enclosingCls !== immScope) scopesToCheck.push(enclosingCls);
  }
  if (scopesToCheck.length === 0) return false;

  const baseTargetNames = new Set<string>([target.name]);
  if (target.localAlias) baseTargetNames.add(target.localAlias);

  for (const scopeNode of scopesToCheck) {
    const destroyRefNames = collectDestroyRefIdentifiers(enclosingCls, scopeNode, sf);
    const targetNames = new Set<string>(baseTargetNames);
    for (const alias of collectTeardownAliasNames(scopeNode, targetNames, requireSubjectNext)) {
      targetNames.add(alias);
    }

    let foundCleanup = false;
    const checkScope = (n: ts.Node): void => {
      if (foundCleanup) return;
      if (ts.isCallExpression(n) && isDestroyRefOnDestroyCall(n, destroyRefNames, sf)) {
        for (const arg of n.arguments) {
          if (astBodyUnsubscribesTarget(arg, targetNames, false, requireSubjectNext)) {
            foundCleanup = true;
            return;
          }
        }
      }
      ts.forEachChild(n, checkScope);
    };
    checkScope(scopeNode);
    if (foundCleanup) return true;
  }

  return false;
}

function findEnclosingClass(node: ts.Node): ts.ClassDeclaration | undefined {
  let cur: ts.Node | undefined = node.parent;
  while (cur) {
    if (ts.isClassDeclaration(cur)) return cur;
    cur = cur.parent;
  }
  return undefined;
}

function getComponentDecoratorAliases(sf: ts.SourceFile): Set<string> {
  const aliases = new Set<string>(['Component']);
  for (const stmt of sf.statements) {
    if (
      ts.isImportDeclaration(stmt) &&
      ts.isStringLiteral(stmt.moduleSpecifier) &&
      stmt.moduleSpecifier.text === '@angular/core' &&
      stmt.importClause?.namedBindings &&
      ts.isNamedImports(stmt.importClause.namedBindings)
    ) {
      for (const el of stmt.importClause.namedBindings.elements) {
        const importedName = (el.propertyName ?? el.name).text;
        if (importedName === 'Component') {
          aliases.add(el.name.text);
        }
      }
    }
  }
  return aliases;
}

function isComponentDecorator(
  dec: ts.Decorator,
  sf: ts.SourceFile,
  componentAliases: Set<string>,
): boolean {
  if (!ts.isCallExpression(dec.expression)) return false;
  const expr = dec.expression.expression;
  if (ts.isIdentifier(expr)) return componentAliases.has(expr.text);
  if (ts.isPropertyAccessExpression(expr)) return expr.name.text === 'Component';
  return false;
}

function hasComponentDecorator(
  cls: ts.ClassDeclaration,
  sf: ts.SourceFile,
  componentAliases?: Set<string>,
): boolean {
  if (!ts.canHaveDecorators(cls)) return false;
  const aliases = componentAliases ?? getComponentDecoratorAliases(sf);
  const decs = ts.getDecorators(cls) ?? [];
  return decs.some((d) => isComponentDecorator(d, sf, aliases));
}

function getDirectiveDecoratorAliases(sf: ts.SourceFile): Set<string> {
  const aliases = new Set<string>(['Directive']);
  for (const stmt of sf.statements) {
    if (
      ts.isImportDeclaration(stmt) &&
      ts.isStringLiteral(stmt.moduleSpecifier) &&
      stmt.moduleSpecifier.text === '@angular/core' &&
      stmt.importClause?.namedBindings &&
      ts.isNamedImports(stmt.importClause.namedBindings)
    ) {
      for (const el of stmt.importClause.namedBindings.elements) {
        const importedName = (el.propertyName ?? el.name).text;
        if (importedName === 'Directive') {
          aliases.add(el.name.text);
        }
      }
    }
  }
  return aliases;
}

function isDirectiveDecorator(
  dec: ts.Decorator,
  directiveAliases: Set<string>,
): boolean {
  if (!ts.isCallExpression(dec.expression)) return false;
  const expr = dec.expression.expression;
  if (ts.isIdentifier(expr)) return directiveAliases.has(expr.text);
  if (ts.isPropertyAccessExpression(expr)) return expr.name.text === 'Directive';
  return false;
}

function hasDirectiveDecorator(
  cls: ts.ClassDeclaration,
  sf: ts.SourceFile,
  directiveAliases?: Set<string>,
): boolean {
  if (!ts.canHaveDecorators(cls)) return false;
  const aliases = directiveAliases ?? getDirectiveDecoratorAliases(sf);
  const decs = ts.getDecorators(cls) ?? [];
  return decs.some((d) => isDirectiveDecorator(d, aliases));
}

function hasInjectableDecorator(cls: ts.ClassDeclaration): boolean {
  if (!ts.canHaveDecorators(cls)) return false;
  const decs = ts.getDecorators(cls) ?? [];
  return decs.some((d) => {
    if (!ts.isCallExpression(d.expression)) return false;
    const expr = d.expression.expression;
    if (ts.isIdentifier(expr)) return expr.text === 'Injectable';
    if (ts.isPropertyAccessExpression(expr)) return expr.name.text === 'Injectable';
    return false;
  });
}

function hasChangeDetectionStrategyImport(sf: ts.SourceFile): boolean {
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !stmt.importClause) continue;
    // Do NOT treat `import type { ChangeDetectionStrategy }` as a runtime value import (prevents TS1361!)
    if (stmt.importClause.isTypeOnly) continue;
    const bindings = stmt.importClause.namedBindings;
    if (bindings && ts.isNamedImports(bindings)) {
      for (const el of bindings.elements) {
        if (el.isTypeOnly) continue;
        if (el.name.text === 'ChangeDetectionStrategy') {
          return true;
        }
      }
    }
  }
  return false;
}

function isOnPushExpression(expr: ts.Expression): boolean {
  const unwrapped = unwrapTsExpression(expr);
  if (ts.isPropertyAccessExpression(unwrapped)) {
    return unwrapped.name.text === 'OnPush';
  }
  if (ts.isIdentifier(unwrapped)) {
    return unwrapped.text === 'OnPush';
  }
  return false;
}

function resolveFileLocalVarInitializer(sf: ts.SourceFile, varName: string): ts.Expression | null {
  for (const stmt of sf.statements) {
    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.name.text === varName && decl.initializer) {
          return decl.initializer;
        }
      }
    }
  }
  return null;
}

function isStaticStringTsExpr(expr: ts.Expression): boolean {
  const u = unwrapTsExpression(expr);
  if (ts.isStringLiteral(u) || ts.isNoSubstitutionTemplateLiteral(u)) return true;
  if (ts.isBinaryExpression(u) && u.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    return isStaticStringTsExpr(u.left) && isStaticStringTsExpr(u.right);
  }
  return false;
}

type XssSanitizeContext = 'html' | 'style' | 'script' | 'url' | 'resource-url';

function bypassMethodToXssContext(method: string): XssSanitizeContext {
  switch (method) {
    case 'bypassSecurityTrustScript':
      return 'script';
    case 'bypassSecurityTrustStyle':
      return 'style';
    case 'bypassSecurityTrustUrl':
      return 'url';
    case 'bypassSecurityTrustResourceUrl':
      return 'resource-url';
    default:
      return 'html';
  }
}

function extractAngularSecurityContext(
  arg: ts.Expression,
  sf: ts.SourceFile,
): XssSanitizeContext | 'none' | null {
  const u = unwrapTsExpression(arg);
  if (ts.isPropertyAccessExpression(u)) {
    const objText = u.expression.getText(sf).trim();
    if (/(?:^|\.)SecurityContext$/.test(objText)) {
      switch (u.name.text) {
        case 'NONE':
          return 'none';
        case 'HTML':
          return 'html';
        case 'STYLE':
          return 'style';
        case 'SCRIPT':
          return 'script';
        case 'URL':
          return 'url';
        case 'RESOURCE_URL':
          return 'resource-url';
      }
    }
  }
  if (ts.isNumericLiteral(u)) {
    switch (Number(u.text)) {
      case 0:
        return 'none';
      case 1:
        return 'html';
      case 2:
        return 'style';
      case 3:
        return 'script';
      case 4:
        return 'url';
      case 5:
        return 'resource-url';
    }
  }
  return null;
}

function isDomPurifyFactoryIdentifier(
  varName: string,
  scopeNode: ts.Node | undefined,
  sf: ts.SourceFile,
  enclosingCls?: ts.ClassDeclaration,
): boolean {
  const checkNode = (root: ts.Node | undefined): boolean => {
    if (!root) return false;
    let found = false;
    const visit = (n: ts.Node): void => {
      if (found) return;
      if (
        (ts.isVariableDeclaration(n) || ts.isPropertyDeclaration(n)) &&
        (ts.isIdentifier(n.name) || ts.isPrivateIdentifier(n.name)) &&
        n.name.text === varName &&
        n.initializer
      ) {
        const init = unwrapTsExpression(n.initializer);
        if (ts.isCallExpression(init)) {
          const callee = getDirectCalleeName(init.expression);
          if (callee && /^(?:createDOMPurify|DOMPurify|domPurify|purify)$/i.test(callee)) {
            found = true;
            return;
          }
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(root);
    return found;
  };
  return checkNode(scopeNode) || checkNode(enclosingCls) || checkNode(sf);
}

function isSanitizerCallTsExpr(
  expr: ts.Expression,
  sf: ts.SourceFile,
  expectedContext: XssSanitizeContext = 'html',
  scopeNode?: ts.Node,
  enclosingCls?: ts.ClassDeclaration,
): boolean {
  const u = unwrapTsExpression(expr);
  if (!ts.isCallExpression(u)) return false;
  const callee = unwrapTsExpression(u.expression);
  if (ts.isPropertyAccessExpression(callee)) {
    const method = callee.name.text;
    if (method !== 'sanitize') return false;
    const recv = unwrapTsExpression(callee.expression);
    const recvText = recv.getText(sf).trim();

    // Angular `DomSanitizer.sanitize(SecurityContext.X, value)`
    if (u.arguments.length >= 2) {
      const secCtx = extractAngularSecurityContext(u.arguments[0], sf);
      // SecurityContext.NONE performs ZERO sanitization — NEVER treat as safe!
      if (secCtx === 'none') return false;
      if (secCtx !== null) {
        return secCtx === expectedContext;
      }
    }

    // DOMPurify / HTML sanitizer receivers only sanitize HTML — NEVER URL/Script/Style!
    const isDomPurifyRecv =
      /(?:domPurify|DOMPurify|purify|htmlSanitizer)$/i.test(recvText) ||
      (ts.isIdentifier(recv) && isDomPurifyFactoryIdentifier(recv.text, scopeNode, sf, enclosingCls)) ||
      (ts.isPropertyAccessExpression(recv) &&
        recv.expression.kind === ts.SyntaxKind.ThisKeyword &&
        isDomPurifyFactoryIdentifier(recv.name.text, scopeNode, sf, enclosingCls));
    if (isDomPurifyRecv) {
      return expectedContext === 'html';
    }

    // 1-arg custom sanitizer wrapper `sanitizer.sanitize(html)` (NOT 2-arg DomSanitizer with unknown context)
    if (
      u.arguments.length === 1 &&
      /(?:sanitizer|domSanitizer|_sanitizer)$/i.test(recvText)
    ) {
      return expectedContext === 'html';
    }
  }
  if (ts.isIdentifier(callee) && /^(?:sanitizeHtml|sanitize|purifyHtml|domPurifySanitize)$/i.test(callee.text)) {
    return expectedContext === 'html';
  }
  return false;
}

function isClassMemberSanitizedAndNeverTainted(
  cls: ts.ClassDeclaration,
  propName: string,
  sf: ts.SourceFile,
  depth: number,
  expectedContext: XssSanitizeContext,
): boolean {
  let hasSanitizedWrite = false;
  let hasUnsafeWrite = false;
  let hasInputDecorator = false;

  for (const member of cls.members) {
    if (
      ts.isPropertyDeclaration(member) &&
      (ts.isIdentifier(member.name) || ts.isPrivateIdentifier(member.name)) &&
      member.name.text === propName
    ) {
      if (ts.canHaveDecorators(member)) {
        const decs = ts.getDecorators(member) ?? [];
        if (
          decs.some(
            (d) => ts.isCallExpression(d.expression) && getDirectCalleeName(d.expression.expression) === 'Input',
          )
        ) {
          hasInputDecorator = true;
        }
      }
      if (member.initializer) {
        if (isSanitizedTsValue(member.initializer, member, sf, depth + 1, expectedContext, cls)) {
          hasSanitizedWrite = true;
        } else {
          hasUnsafeWrite = true;
        }
      }
    }
  }

  if (hasInputDecorator || hasUnsafeWrite) return false;

  const scanClassBody = (n: ts.Node, enclosingFn: ts.Node | undefined): void => {
    if (hasUnsafeWrite) return;
    const nextFn = ts.isFunctionLike(n) ? n : enclosingFn;
    if (
      ts.isBinaryExpression(n) &&
      (n.operatorToken.kind === ts.SyntaxKind.EqualsToken ||
        n.operatorToken.kind === ts.SyntaxKind.PlusEqualsToken) &&
      ts.isPropertyAccessExpression(n.left) &&
      n.left.expression.kind === ts.SyntaxKind.ThisKeyword &&
      n.left.name.text === propName
    ) {
      if (isSanitizedTsValue(n.right, nextFn, sf, depth + 1, expectedContext, cls)) {
        hasSanitizedWrite = true;
      } else {
        hasUnsafeWrite = true;
        return;
      }
    } else if (
      ts.isCallExpression(n) &&
      ts.isPropertyAccessExpression(n.expression) &&
      ts.isPropertyAccessExpression(n.expression.expression) &&
      n.expression.expression.expression.kind === ts.SyntaxKind.ThisKeyword &&
      n.expression.expression.name.text === propName
    ) {
      const m = n.expression.name.text;
      if (m === 'set') {
        const arg0 = n.arguments[0];
        if (arg0 && isSanitizedTsValue(arg0, nextFn, sf, depth + 1, expectedContext, cls)) {
          hasSanitizedWrite = true;
        } else {
          hasUnsafeWrite = true;
          return;
        }
      } else if (m === 'update') {
        hasUnsafeWrite = true;
        return;
      }
    }
    ts.forEachChild(n, (c) => scanClassBody(c, nextFn));
  };
  scanClassBody(cls, undefined);

  return hasSanitizedWrite && !hasUnsafeWrite;
}

function isSanitizedTsValue(
  expr: ts.Expression,
  scopeNode: ts.Node | undefined,
  sf: ts.SourceFile,
  depth = 0,
  expectedContext: XssSanitizeContext = 'html',
  enclosingCls?: ts.ClassDeclaration,
): boolean {
  const u = unwrapTsExpression(expr);
  if (isStaticStringTsExpr(u)) return true;
  if (isSanitizerCallTsExpr(u, sf, expectedContext, scopeNode, enclosingCls)) return true;

  // Nullish coalescing / fallback OR (`sanitizer.sanitize(SecurityContext.HTML, x) ?? ''`, `clean || ''`)
  if (
    ts.isBinaryExpression(u) &&
    (u.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
      u.operatorToken.kind === ts.SyntaxKind.BarBarToken)
  ) {
    return (
      isSanitizedTsValue(u.left, scopeNode, sf, depth + 1, expectedContext, enclosingCls) &&
      isSanitizedTsValue(u.right, scopeNode, sf, depth + 1, expectedContext, enclosingCls)
    );
  }

  // Ternary expression (`cond ? sanitizedA : ''`)
  if (ts.isConditionalExpression(u)) {
    return (
      isSanitizedTsValue(u.whenTrue, scopeNode, sf, depth + 1, expectedContext, enclosingCls) &&
      isSanitizedTsValue(u.whenFalse, scopeNode, sf, depth + 1, expectedContext, enclosingCls)
    );
  }

  // `bypassSecurityTrustHtml(DOMPurify.sanitize(x))` or `bypassSecurityTrustHtml('<svg...>')`
  // Strictly validate the matching SecurityContext (DOMPurify is valid for HTML only, NOT Url/Script/Style!)
  if (
    ts.isCallExpression(u) &&
    ts.isPropertyAccessExpression(u.expression) &&
    /^bypassSecurityTrust(Html|Script|Style|Url|ResourceUrl)$/.test(u.expression.name.text) &&
    u.arguments[0]
  ) {
    const innerCtx = bypassMethodToXssContext(u.expression.name.text);
    return isSanitizedTsValue(u.arguments[0], scopeNode, sf, depth + 1, innerCtx, enclosingCls);
  }

  // `computed(() => DOMPurify.sanitize(...))` or `signal(DOMPurify.sanitize(...))`
  if (ts.isCallExpression(u)) {
    const calleeName = getDirectCalleeName(u.expression);
    if (calleeName === 'signal' && u.arguments[0]) {
      return isSanitizedTsValue(u.arguments[0], scopeNode, sf, depth + 1, expectedContext, enclosingCls);
    }
    if (calleeName === 'computed' && u.arguments[0]) {
      const fn = unwrapTsExpression(u.arguments[0]);
      if (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) {
        if (ts.isBlock(fn.body)) {
          let hasSanitizedReturn = false;
          let hasUnsanitizedReturn = false;
          const scanRet = (n: ts.Node): void => {
            if (ts.isReturnStatement(n) && n.expression) {
              if (isSanitizedTsValue(n.expression, fn, sf, depth + 1, expectedContext, enclosingCls)) {
                hasSanitizedReturn = true;
              } else {
                hasUnsanitizedReturn = true;
              }
              return;
            }
            if (ts.isFunctionLike(n) && n !== fn) return;
            ts.forEachChild(n, scanRet);
          };
          scanRet(fn.body);
          return hasSanitizedReturn && !hasUnsanitizedReturn;
        }
        return isSanitizedTsValue(fn.body, fn, sf, depth + 1, expectedContext, enclosingCls);
      }
    }

    // Zero-arg signal call read: `cleanSig()` or `this.cleanSig()`
    if (depth < 4 && u.arguments.length === 0) {
      const callee = unwrapTsExpression(u.expression);
      if (
        ts.isIdentifier(callee) ||
        (ts.isPropertyAccessExpression(callee) && callee.expression.kind === ts.SyntaxKind.ThisKeyword)
      ) {
        return isSanitizedTsValue(callee, scopeNode, sf, depth + 1, expectedContext, enclosingCls);
      }
    }
  }

  // Class property read: `this.clean` (only safe if initialized/written cleanly and NEVER tainted anywhere in class!)
  if (
    depth < 4 &&
    ts.isPropertyAccessExpression(u) &&
    u.expression.kind === ts.SyntaxKind.ThisKeyword
  ) {
    const cls = enclosingCls ?? findEnclosingClass(u);
    if (cls) {
      return isClassMemberSanitizedAndNeverTainted(cls, u.name.text, sf, depth, expectedContext);
    }
  }

  // Local variable: track ALL writes (initializer + `=` / `+=` reassignments + `.set()` / `.update()`)
  if (depth < 4 && ts.isIdentifier(u) && scopeNode) {
    const varName = u.text;
    const usePos = u.pos;
    interface LocalWrite {
      pos: number;
      expr: ts.Expression | null;
      isOverwrite: boolean;
      isTopLevel: boolean;
    }
    const writes: LocalWrite[] = [];
    const scopeBody =
      'body' in scopeNode && scopeNode.body ? (scopeNode.body as ts.Node) : scopeNode;

    const collectWrites = (n: ts.Node, inBranch: boolean): void => {
      if (n !== scopeNode && ts.isFunctionLike(n)) {
        const shadows = n.parameters.some((p) => ts.isIdentifier(p.name) && p.name.text === varName);
        if (shadows) return;
        ts.forEachChild(n, (c) => collectWrites(c, true));
        return;
      }

      if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === varName) {
        if (n.initializer) {
          writes.push({
            pos: n.pos,
            expr: n.initializer,
            isOverwrite: true,
            isTopLevel: !inBranch,
          });
        }
        return;
      }

      if (
        ts.isBinaryExpression(n) &&
        (n.operatorToken.kind === ts.SyntaxKind.EqualsToken ||
          n.operatorToken.kind === ts.SyntaxKind.PlusEqualsToken) &&
        ts.isIdentifier(n.left) &&
        n.left.text === varName
      ) {
        writes.push({
          pos: n.pos,
          expr: n.right,
          isOverwrite: n.operatorToken.kind === ts.SyntaxKind.EqualsToken,
          isTopLevel: !inBranch,
        });
        return;
      }

      // Local signal mutations: `htmlSig.set(raw)` / `htmlSig.update(...)`
      if (
        ts.isCallExpression(n) &&
        ts.isPropertyAccessExpression(n.expression) &&
        ts.isIdentifier(n.expression.expression) &&
        n.expression.expression.text === varName
      ) {
        const m = n.expression.name.text;
        if (m === 'set') {
          writes.push({
            pos: n.pos,
            expr: n.arguments[0] ?? null,
            isOverwrite: true,
            isTopLevel: !inBranch,
          });
          return;
        }
        if (m === 'update') {
          writes.push({
            pos: n.pos,
            expr: null,
            isOverwrite: false,
            isTopLevel: !inBranch,
          });
          return;
        }
      }

      const branches =
        ts.isIfStatement(n) ||
        ts.isConditionalExpression(n) ||
        ts.isSwitchStatement(n) ||
        ts.isTryStatement(n) ||
        ts.isForStatement(n) ||
        ts.isForInStatement(n) ||
        ts.isForOfStatement(n) ||
        ts.isWhileStatement(n) ||
        ts.isDoStatement(n);

      ts.forEachChild(n, (c) => collectWrites(c, inBranch || branches));
    };

    collectWrites(scopeBody, false);

    const relevantWrites = writes
      .filter((w) => w.pos < usePos || usePos < scopeBody.pos || usePos > scopeBody.end)
      .sort((a, b) => a.pos - b.pos);

    if (relevantWrites.length > 0) {
      let startIdx = 0;
      for (let i = relevantWrites.length - 1; i >= 0; i--) {
        if (relevantWrites[i].isOverwrite && relevantWrites[i].isTopLevel) {
          startIdx = i;
          break;
        }
      }
      const activeWrites = relevantWrites.slice(startIdx);
      return activeWrites.every(
        (w) =>
          w.expr !== null &&
          isSanitizedTsValue(w.expr, scopeNode, sf, depth + 1, expectedContext, enclosingCls),
      );
    }
  }

  return false;
}

interface ComponentTsMeta {
  signalNames: Set<string>;
  sanitizedMemberNames: Set<string>;
  primitiveArrayNames: Set<string>;
  staticArrayNames: Set<string>;
  /** Members proven to do constant-time work, and every member whose body was found. */
  cheapMethodNames?: Set<string>;
  resolvedMethodNames?: Set<string>;
  standaloneFlag?: 'standalone' | 'ngmodule';
}

const PRIMITIVE_ARRAY_TYPE_RE =
  /^\s*(?:readonly\s+)?(?:(?:string|number|boolean)\[\]|(?:Readonly)?Array<\s*(?:string|number|boolean)\s*>|(?:Signal|WritableSignal|InputSignal)<\s*(?:readonly\s+)?(?:(?:string|number|boolean)\[\]|(?:Readonly)?Array<\s*(?:string|number|boolean)\s*>)\s*>)\s*$/;

function isTsPrimitiveLiteral(expr: ts.Expression): boolean {
  const u = unwrapTsExpression(expr);
  return (
    ts.isStringLiteral(u) ||
    ts.isNoSubstitutionTemplateLiteral(u) ||
    ts.isNumericLiteral(u) ||
    u.kind === ts.SyntaxKind.TrueKeyword ||
    u.kind === ts.SyntaxKind.FalseKeyword ||
    u.kind === ts.SyntaxKind.NullKeyword
  );
}

function isTsStaticLiteralValue(expr: ts.Expression, depth = 0): boolean {
  if (depth > 2) return false;
  const u = unwrapTsExpression(expr);
  if (isTsPrimitiveLiteral(u)) return true;
  if (ts.isObjectLiteralExpression(u)) {
    return u.properties.every(
      (p) =>
        ts.isPropertyAssignment(p) && isTsStaticLiteralValue(p.initializer, depth + 1),
    );
  }
  if (ts.isArrayLiteralExpression(u)) {
    return u.elements.every((el) => !ts.isSpreadElement(el) && isTsStaticLiteralValue(el, depth + 1));
  }
  return false;
}

/** A readonly array literal keeps one reference for the component's lifetime, so its rows are never recreated. */
function isTsConstantArrayExpr(expr: ts.Expression, hasReadonlyModifier: boolean): boolean {
  const isAsConst =
    ts.isAsExpression(expr) &&
    ts.isTypeReferenceNode(expr.type) &&
    ts.isIdentifier(expr.type.typeName) &&
    expr.type.typeName.text === 'const';
  if (!hasReadonlyModifier && !isAsConst) return false;
  const u = unwrapTsExpression(expr);
  return ts.isArrayLiteralExpression(u) && u.elements.length > 0;
}

const CONSTANT_TIME_CALLS = new Set([
  'get', 'has', 'hasError', 'getError', 'includes', 'startsWith', 'endsWith', 'trim', 'toString',
  'toLowerCase', 'toUpperCase', 'charAt', 'hasOwnProperty', 'isArray', 'Boolean', 'Number', 'String', 'isNaN',
]);

/** True only when every statement is a constant-time read; anything unrecognised counts as real work. */
function isConstantTimeMethod(
  name: string,
  methods: Map<string, ts.Block>,
  signalNames: Set<string>,
  visiting = new Set<string>(),
): boolean {
  const body = methods.get(name);
  if (!body || visiting.has(name)) return false;
  visiting.add(name);
  const cheap = (node: ts.Node): boolean => {
    if (
      ts.isIterationStatement(node, false) ||
      ts.isNewExpression(node) ||
      ts.isFunctionLike(node) ||
      ts.isSpreadElement(node) ||
      ts.isAwaitExpression(node) ||
      ts.isRegularExpressionLiteral(node)
    ) {
      return false;
    }
    if (ts.isCallExpression(node)) {
      const callee = unwrapTsExpression(node.expression);
      const calleeName = getDirectCalleeName(node.expression);
      if (!calleeName) return false;
      const onThis =
        ts.isPropertyAccessExpression(callee) && callee.expression.kind === ts.SyntaxKind.ThisKeyword;
      // `control.getRawValue()` on one control looked up by key is a plain read; on a whole form it is not.
      const readsOneControl =
        calleeName === 'getRawValue' &&
        ts.isPropertyAccessExpression(callee) &&
        /\.get\([^()]*\)[!?]?$/.test(callee.expression.getText());
      const allowed = onThis
        ? signalNames.has(calleeName) || isConstantTimeMethod(calleeName, methods, signalNames, visiting)
        : CONSTANT_TIME_CALLS.has(calleeName) || readsOneControl;
      if (!allowed) return false;
    }
    return ts.forEachChild(node, (child) => (cheap(child) ? undefined : true)) !== true;
  };
  const result = cheap(body);
  visiting.delete(name);
  return result;
}

function isTsPrimitiveArrayExpr(expr: ts.Expression, sf: ts.SourceFile): boolean {
  const u = unwrapTsExpression(expr);
  if (ts.isArrayLiteralExpression(u) && u.elements.length > 0) {
    return u.elements.every((el) => !ts.isSpreadElement(el) && isTsPrimitiveLiteral(el));
  }
  if (ts.isNewExpression(u) && ts.isIdentifier(u.expression) && u.expression.text === 'Array') {
    return true;
  }
  if (ts.isCallExpression(u)) {
    const calleeName = getDirectCalleeName(u.expression);
    if (calleeName === 'Array') {
      return true;
    }
    if (calleeName === 'signal') {
      if (u.typeArguments?.[0] && PRIMITIVE_ARRAY_TYPE_RE.test(u.typeArguments[0].getText(sf))) {
        return true;
      }
      if (u.arguments[0]) {
        return isTsPrimitiveArrayExpr(u.arguments[0], sf);
      }
    }
    if (
      ts.isPropertyAccessExpression(u.expression) &&
      u.expression.expression.getText(sf) === 'Array' &&
      u.expression.name.text === 'from'
    ) {
      return true;
    }
    if (
      ts.isPropertyAccessExpression(u.expression) &&
      u.expression.name.text === 'fill' &&
      isTsPrimitiveArrayExpr(u.expression.expression, sf)
    ) {
      return true;
    }
  }
  return false;
}

function collectComponentTsMeta(
  tsInfo?: { path: string; content: string },
  sourceFileCache?: Map<string, ts.SourceFile>,
  resolveBaseClass?: BaseClassResolver,
): ComponentTsMeta {
  const signalNames = new Set<string>();
  const sanitizedMemberNames = new Set<string>();
  const taintedMemberNames = new Set<string>();
  const primitiveArrayNames = new Set<string>();
  const staticArrayNames = new Set<string>();
  let standaloneFlag: 'standalone' | 'ngmodule' | undefined;
  if (!tsInfo) return { signalNames, sanitizedMemberNames, primitiveArrayNames, staticArrayNames };

  const SIGNAL_CREATORS = new Set([
    'signal',
    'computed',
    'input',
    'input.required',
    'output',
    'outputFromObservable',
    'model',
    'model.required',
    'viewChild',
    'viewChild.required',
    'viewChildren',
    'contentChild',
    'contentChild.required',
    'contentChildren',
    'toSignal',
    'linkedSignal',
    'resource',
    'rxResource',
    'httpResource',
  ]);

  const SIGNAL_TYPE_RE =
    /\b(Signal|WritableSignal|ReadonlySignal|DeepSignal|InputSignal|InputSignalWithTransform|ModelSignal|OutputRef|ResourceRef|HttpResourceRef)\b|\btypeof\s+(?:signal|computed|input|model|linkedSignal|toSignal|viewChild|viewChildren|contentChild|contentChildren)\b/;
  const SAFE_HTML_TYPE_RE = /\b(SafeHtml|SafeUrl|SafeResourceUrl|SafeStyle|SafeValue)\b/;

  const visitedFiles = new Set<string>();
  const methodBodies = new Map<string, ts.Block>();

  const collectFromFile = (
    filePath: string,
    sf: ts.SourceFile,
    targetCls: ts.ClassDeclaration | undefined,
    depth: number,
  ): void => {
    const visitKey = `${filePath}#${targetCls?.name?.text ?? '*'}`;
    if (visitedFiles.has(visitKey)) return;
    visitedFiles.add(visitKey);

    const isSignalCreatorCallee = (expr: ts.Expression): boolean => {
      const text = expr.getText(sf);
      if (SIGNAL_CREATORS.has(text) || text.endsWith('.asReadonly')) return true;
      if (ts.isPropertyAccessExpression(expr)) {
        const prop = expr.name.text;
        if (SIGNAL_CREATORS.has(prop) || prop === 'selectSignal') return true;
        if (prop === 'required' && ts.isPropertyAccessExpression(expr.expression)) {
          return SIGNAL_CREATORS.has(`${expr.expression.name.text}.required`);
        }
      }
      return false;
    };

    const isBoundFunctionCall = (init: ts.CallExpression): boolean => {
      if (
        ts.isPropertyAccessExpression(init.expression) &&
        init.expression.name.text === 'bind'
      ) {
        return true;
      }
      const callee = getDirectCalleeName(init.expression);
      return callee === 'debounce' || callee === 'throttle' || callee === 'memoize';
    };

    const isLikelySignalInitializer = (init: ts.Expression, initDepth = 0): boolean => {
      if (initDepth > 3) return false;
      const u = unwrapTsExpression(init);
      if (ts.isArrowFunction(u) || ts.isFunctionExpression(u)) return false;
      if (ts.isCallExpression(u)) {
        if (isBoundFunctionCall(u)) return false;
        return true;
      }
      if (ts.isPropertyAccessExpression(u)) {
        return true;
      }
      if (ts.isIdentifier(u)) {
        const refName = u.text;
        for (const stmt of sf.statements) {
          if (ts.isFunctionDeclaration(stmt) && stmt.name?.text === refName) {
            return false;
          }
          if (ts.isVariableStatement(stmt)) {
            for (const decl of stmt.declarationList.declarations) {
              if (ts.isIdentifier(decl.name) && decl.name.text === refName) {
                if (decl.type && SIGNAL_TYPE_RE.test(decl.type.getText(sf))) return true;
                return decl.initializer
                  ? isLikelySignalInitializer(decl.initializer, initDepth + 1)
                  : false;
              }
            }
          }
        }
        return /(?:Signal|Sig)$/.test(refName);
      }
      if (ts.isConditionalExpression(u)) {
        return (
          isLikelySignalInitializer(u.whenTrue, initDepth + 1) ||
          isLikelySignalInitializer(u.whenFalse, initDepth + 1)
        );
      }
      if (
        ts.isBinaryExpression(u) &&
        (u.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
          u.operatorToken.kind === ts.SyntaxKind.BarBarToken)
      ) {
        return (
          isLikelySignalInitializer(u.left, initDepth + 1) ||
          isLikelySignalInitializer(u.right, initDepth + 1)
        );
      }
      return false;
    };

    const gettersToRecheck: ts.GetAccessorDeclaration[] = [];

    const inspectClassOrNode = (rootNode: ts.Node): void => {
      const scanMutationsInNode = (
        body: ts.Node,
        enclosingFn: ts.Node,
        enclosingCls: ts.ClassDeclaration | undefined,
      ): void => {
        const scan = (mn: ts.Node): void => {
          const curFn = ts.isFunctionLike(mn) ? mn : enclosingFn;
          // Track `this.prop = rhs` and `this.prop += rhs`
          if (
            ts.isBinaryExpression(mn) &&
            (mn.operatorToken.kind === ts.SyntaxKind.EqualsToken ||
              mn.operatorToken.kind === ts.SyntaxKind.PlusEqualsToken) &&
            ts.isPropertyAccessExpression(mn.left) &&
            mn.left.expression.kind === ts.SyntaxKind.ThisKeyword
          ) {
            const propName = mn.left.name.text;
            if (isSanitizedTsValue(mn.right, curFn, sf, 0, 'html', enclosingCls)) {
              if (!taintedMemberNames.has(propName)) {
                sanitizedMemberNames.add(propName);
              }
            } else {
              taintedMemberNames.add(propName);
              sanitizedMemberNames.delete(propName);
            }
          }
          // Track WritableSignal mutations: `this.bio.set(raw)` / `this.bio.update(...)`
          if (
            ts.isCallExpression(mn) &&
            ts.isPropertyAccessExpression(mn.expression) &&
            ts.isPropertyAccessExpression(mn.expression.expression) &&
            mn.expression.expression.expression.kind === ts.SyntaxKind.ThisKeyword
          ) {
            const mName = mn.expression.name.text;
            const propName = mn.expression.expression.name.text;
            if (mName === 'set') {
              const arg0 = mn.arguments[0];
              if (arg0 && isSanitizedTsValue(arg0, curFn, sf, 0, 'html', enclosingCls)) {
                if (!taintedMemberNames.has(propName)) {
                  sanitizedMemberNames.add(propName);
                }
              } else {
                taintedMemberNames.add(propName);
                sanitizedMemberNames.delete(propName);
              }
            } else if (mName === 'update') {
              taintedMemberNames.add(propName);
              sanitizedMemberNames.delete(propName);
            }
          }
          ts.forEachChild(mn, scan);
        };
        scan(body);
      };

      const visit = (node: ts.Node): void => {
        if (ts.isPropertyDeclaration(node)) {
          const propName = node.name.getText(sf).replace(/^['"]|['"]$/g, '');
          const typeText = node.type?.getText(sf);
          const ownerCls = ts.isClassDeclaration(node.parent) ? node.parent : targetCls;
          const hasInputDec =
            ts.canHaveDecorators(node) &&
            (ts.getDecorators(node) ?? []).some(
              (d) => ts.isCallExpression(d.expression) && getDirectCalleeName(d.expression.expression) === 'Input',
            );

          if (typeText && SIGNAL_TYPE_RE.test(typeText)) {
            signalNames.add(propName);
          }

          if (typeText && PRIMITIVE_ARRAY_TYPE_RE.test(typeText)) {
            primitiveArrayNames.add(propName);
          }

          if (node.initializer) {
            const init = unwrapTsExpression(node.initializer);
            const hasReadonlyMod = Boolean(
              (ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined)?.some(
                (m) => m.kind === ts.SyntaxKind.ReadonlyKeyword,
              ),
            );
            if (isLikelySignalInitializer(init)) {
              signalNames.add(propName);
            }
            if (isTsPrimitiveArrayExpr(init, sf)) {
              primitiveArrayNames.add(propName);
            } else if (isTsConstantArrayExpr(node.initializer, hasReadonlyMod)) {
              staticArrayNames.add(propName);
            }
            if (!hasInputDec && isSanitizedTsValue(init, node, sf, 0, 'html', ownerCls)) {
              if (!taintedMemberNames.has(propName)) {
                sanitizedMemberNames.add(propName);
              }
            } else if (typeText && SAFE_HTML_TYPE_RE.test(typeText)) {
              // SafeHtml typed property is sanitized UNLESS directly initialized with raw unsanitized bypassSecurityTrust*
              const isRawBypass =
                ts.isCallExpression(init) &&
                ts.isPropertyAccessExpression(init.expression) &&
                /^bypassSecurityTrust/.test(init.expression.name.text) &&
                (!init.arguments[0] ||
                  !isSanitizedTsValue(
                    init.arguments[0],
                    node,
                    sf,
                    0,
                    bypassMethodToXssContext(init.expression.name.text),
                    ownerCls,
                  ));
              if (!isRawBypass && !taintedMemberNames.has(propName)) {
                sanitizedMemberNames.add(propName);
              } else if (isRawBypass) {
                taintedMemberNames.add(propName);
                sanitizedMemberNames.delete(propName);
              }
            }
            // Arrow/function property handlers can also mutate `this.doc = raw` / `this.bio.set(raw)`!
            if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
              scanMutationsInNode(init.body, init, ownerCls);
            }
          } else if (typeText && SAFE_HTML_TYPE_RE.test(typeText)) {
            if (!taintedMemberNames.has(propName)) {
              sanitizedMemberNames.add(propName);
            }
          }
        } else if (ts.isConstructorDeclaration(node)) {
          // Detect constructor parameter properties typed as Angular Signal / SafeHtml / primitive array
          for (const param of node.parameters) {
            if (!ts.isIdentifier(param.name)) continue;
            const mods = ts.canHaveModifiers(param) ? ts.getModifiers(param) : undefined;
            const isParamProp = Boolean(
              mods?.some(
                (m) =>
                  m.kind === ts.SyntaxKind.PublicKeyword ||
                  m.kind === ts.SyntaxKind.PrivateKeyword ||
                  m.kind === ts.SyntaxKind.ProtectedKeyword ||
                  m.kind === ts.SyntaxKind.ReadonlyKeyword,
              ),
            );
            if (!isParamProp) continue;
            const pName = param.name.text;
            const pTypeText = param.type?.getText(sf);
            if (pTypeText && SIGNAL_TYPE_RE.test(pTypeText)) {
              signalNames.add(pName);
            }
            if (pTypeText && PRIMITIVE_ARRAY_TYPE_RE.test(pTypeText)) {
              primitiveArrayNames.add(pName);
            }
            if (pTypeText && SAFE_HTML_TYPE_RE.test(pTypeText) && !taintedMemberNames.has(pName)) {
              sanitizedMemberNames.add(pName);
            }
          }
          if (node.body) {
            const ownerCls = ts.isClassDeclaration(node.parent) ? node.parent : targetCls;
            // Detect constructor-initialized Signals (`this.ctorInferredSignal = signal(...)` / `this.store.items`)
            // and track constructor assignments/mutations to HTML fields
            const scanCtor = (cn: ts.Node): void => {
              if (
                ts.isBinaryExpression(cn) &&
                cn.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
                ts.isPropertyAccessExpression(cn.left) &&
                cn.left.expression.kind === ts.SyntaxKind.ThisKeyword
              ) {
                const propName = cn.left.name.text;
                const rhs = unwrapTsExpression(cn.right);
                if (
                  (ts.isCallExpression(rhs) && isSignalCreatorCallee(rhs.expression)) ||
                  isLikelySignalInitializer(rhs) ||
                  (ts.isPropertyAccessExpression(rhs) &&
                    ts.isPropertyAccessExpression(rhs.expression) &&
                    rhs.expression.expression.kind === ts.SyntaxKind.ThisKeyword)
                ) {
                  signalNames.add(propName);
                }
                if (isTsPrimitiveArrayExpr(rhs, sf)) {
                  primitiveArrayNames.add(propName);
                }
              }
              ts.forEachChild(cn, scanCtor);
            };
            scanCtor(node.body);
            scanMutationsInNode(node.body, node, ownerCls);
          }
        } else if (ts.isGetAccessorDeclaration(node)) {
          const getterName = node.name.getText(sf).replace(/^['"]|['"]$/g, '');
          const typeText = node.type?.getText(sf);
          if (typeText && SIGNAL_TYPE_RE.test(typeText)) {
            signalNames.add(getterName);
          } else if (node.body) {
            gettersToRecheck.push(node);
          }
          if (typeText && SAFE_HTML_TYPE_RE.test(typeText)) {
            sanitizedMemberNames.add(getterName);
          }
        } else if ((ts.isMethodDeclaration(node) || ts.isSetAccessorDeclaration(node)) && node.body) {
          const ownerCls = ts.isClassDeclaration(node.parent) ? node.parent : targetCls;
          // Subclasses are read first, so an override wins over the inherited body.
          const memberName = node.name.getText(sf);
          if (ts.isMethodDeclaration(node) && !methodBodies.has(memberName)) methodBodies.set(memberName, node.body);
          scanMutationsInNode(node.body, node, ownerCls);
        }
        ts.forEachChild(node, visit);
      };
      visit(rootNode);
    };

    const classes: ts.ClassDeclaration[] = [];
    if (targetCls) {
      classes.push(targetCls);
      inspectClassOrNode(targetCls);
    } else {
      inspectClassOrNode(sf);
      for (const stmt of sf.statements) {
        if (ts.isClassDeclaration(stmt)) {
          classes.push(stmt);
        }
      }
    }

    // Recurse into base classes FIRST so getters referencing inherited signals can resolve them
    if (depth < 3 && resolveBaseClass) {
      for (const cls of classes) {
        if (!classHasExtendsClause(cls)) continue;
        const base = resolveBaseClass(cls, sf, filePath);
        if (base) {
          collectFromFile(base.filePath, base.sf, base.cls, depth + 1);
        }
      }
    }

    // Ensure any member reassigned/mutated with unsanitized data is never treated as sanitized
    for (const tainted of taintedMemberNames) {
      sanitizedMemberNames.delete(tainted);
    }

    // Second pass for getters without explicit return type (`get forwardedSignal() { return this._sig; }`, `get activeOrders() { return this.store.orders; }`)
    for (const getter of gettersToRecheck) {
      if (!getter.body) continue;
      const getterName = getter.name.getText(sf).replace(/^['"]|['"]$/g, '');
      const scanRet = (rn: ts.Node): void => {
        if (ts.isReturnStatement(rn) && rn.expression) {
          const ret = unwrapTsExpression(rn.expression);
          if (ts.isCallExpression(ret)) {
            if (isSignalCreatorCallee(ret.expression)) {
              signalNames.add(getterName);
            }
            if (isSanitizedTsValue(ret, getter, sf)) {
              sanitizedMemberNames.add(getterName);
            }
          } else if (ts.isPropertyAccessExpression(ret)) {
            if (ret.expression.kind === ts.SyntaxKind.ThisKeyword) {
              const prop = ret.name.text;
              if (signalNames.has(prop)) {
                signalNames.add(getterName);
              }
              if (sanitizedMemberNames.has(prop)) {
                sanitizedMemberNames.add(getterName);
              }
            } else if (
              ts.isPropertyAccessExpression(ret.expression) &&
              ret.expression.expression.kind === ts.SyntaxKind.ThisKeyword
            ) {
              // Forwarded Signal from injected store/service: `get activeOrders() { return this.store.orders; }`
              signalNames.add(getterName);
            }
          }
          return;
        }
        if (ts.isFunctionLike(rn) && rn !== getter) return;
        ts.forEachChild(rn, scanRet);
      };
      scanRet(getter.body);
    }
  };

  const sf = getOrParseSourceFile(tsInfo.path, tsInfo.content, sourceFileCache);
  // Inspect @Component decorator on this file to detect explicit standalone vs NgModule
  const compAliases = getComponentDecoratorAliases(sf);
  for (const stmt of sf.statements) {
    if (!ts.isClassDeclaration(stmt) || !hasComponentDecorator(stmt, sf, compAliases)) continue;
    const decs = ts.canHaveDecorators(stmt) ? ts.getDecorators(stmt) ?? [] : [];
    for (const dec of decs) {
      if (!isComponentDecorator(dec, sf, compAliases) || !ts.isCallExpression(dec.expression)) continue;
      const arg = dec.expression.arguments[0];
      if (!arg || !ts.isObjectLiteralExpression(arg)) continue;
      let sawImports = false;
      for (const prop of arg.properties) {
        if (!ts.isPropertyAssignment(prop)) continue;
        const key = prop.name.getText(sf).replace(/^['"]|['"]$/g, '');
        if (key === 'standalone') {
          if (prop.initializer.kind === ts.SyntaxKind.FalseKeyword) {
            standaloneFlag = 'ngmodule';
          } else if (prop.initializer.kind === ts.SyntaxKind.TrueKeyword) {
            standaloneFlag = 'standalone';
          }
        } else if (key === 'imports') {
          sawImports = true;
        }
      }
      if (!standaloneFlag && sawImports) {
        standaloneFlag = 'standalone';
      }
    }
  }
  collectFromFile(tsInfo.path, sf, undefined, 0);
  const resolvedMethodNames = new Set(methodBodies.keys());
  const cheapMethodNames = new Set(
    [...resolvedMethodNames].filter((name) => isConstantTimeMethod(name, methodBodies, signalNames)),
  );
  return {
    signalNames, sanitizedMemberNames, primitiveArrayNames, staticArrayNames,
    cheapMethodNames, resolvedMethodNames, standaloneFlag,
  };
}

function buildLineStarts(text: string): number[] {
  const starts: number[] = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      starts.push(i + 1);
    }
  }
  return starts;
}

function offsetToLine(lineStarts: number[], offset: number): number {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (lineStarts[mid] <= offset) {
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return Math.max(1, hi + 1);
}

const EXPENSIVE_RECEIVER_METHODS = new Set([
  'filter',
  'map',
  'sort',
  'slice',
  'reduce',
  'flatMap',
  'find',
  'some',
  'every',
  'join',
  'keys',
  'values',
  'entries',
]);

// Methods on Array that always take arguments; when called with 0 args on a receiver (e.g. `filterStore.filter()`),
// they are Angular 19 Signal reads rather than Array iterations.
const NON_ZERO_ARG_ARRAY_METHODS = new Set([
  'filter',
  'map',
  'reduce',
  'flatMap',
  'find',
  'some',
  'every',
]);

// Lightweight O(1) / Angular Reactive Forms lookup methods that are standard in templates
const SAFE_RECEIVER_METHODS = new Set(['hasError', 'getError', 'has', 'get']);

const STORE_LIKE_RECEIVER_RE = /(?:store|state|facade|service|vm|signals?|resource|ctx|context)$/i;

function getTemplateReceiverRootName(ast: AST): string | null {
  if (ast instanceof PropertyRead || ast instanceof SafePropertyRead) {
    return ast.name;
  }
  return null;
}

class TemplateCallFinder extends RecursiveAstVisitor {
  calls: Array<{
    name: string;
    isZeroArg: boolean;
    exprText: string;
    absStart: number;
    onComponent?: boolean;
  }> = [];

  override visitCall(ast: Call, context: unknown): void {
    this.recordCall(ast);
    super.visitCall(ast, context);
  }

  override visitSafeCall(ast: SafeCall, context: unknown): void {
    this.recordCall(ast);
    super.visitSafeCall(ast, context);
  }

  private recordCall(ast: Call | SafeCall): void {
    const rec = ast.receiver;
    if (rec instanceof PropertyRead || rec instanceof SafePropertyRead) {
      const target = rec.receiver;
      const absStart = ast.sourceSpan.start;
      // Direct component method call: foo(...) or this.foo(...)
      if (target instanceof ImplicitReceiver || target instanceof ThisReceiver) {
        this.calls.push({
          name: rec.name,
          isZeroArg: ast.args.length === 0,
          exprText: `${rec.name}(${ast.args.length > 0 ? '...' : ''})`,
          absStart,
          onComponent: true,
        });
      } else {
        // Exempt standard Angular Reactive Forms & O(1) Set/Map lookups:
        // `form.get('email')`, `form.controls.email.hasError('required')`, `selectedIds().has('1')`
        if (SAFE_RECEIVER_METHODS.has(rec.name)) {
          return;
        }
        // Receiver call (e.g. `items.filter(...)` or `helper.calc(item)`):
        // Do NOT flag zero-arg Angular 19 Signal reads on stores (`store.orders()`, `filterStore.filter()`, `tableStore.sort()`, `formStore.values()`).
        if (ast.args.length > 0) {
          this.calls.push({
            name: rec.name,
            isZeroArg: false,
            exprText: `${rec.name}(...)`,
            absStart,
          });
        } else if (
          EXPENSIVE_RECEIVER_METHODS.has(rec.name) &&
          !NON_ZERO_ARG_ARRAY_METHODS.has(rec.name)
        ) {
          const recvName = getTemplateReceiverRootName(target);
          if (!recvName || !STORE_LIKE_RECEIVER_RE.test(recvName)) {
            this.calls.push({
              name: rec.name,
              isZeroArg: false,
              exprText: `${rec.name}()`,
              absStart,
            });
          }
        }
      }
    }
  }
}

function unwrapAst(ast: AST): AST {
  if (ast instanceof ASTWithSource) return ast.ast;
  return ast;
}

const SAFE_SANITIZER_PIPE_RE =
  /^(safeHtml|safeUrl|safeResourceUrl|sanitize|sanitizeHtml|domSanitizer|dompurify|purify|purifyHtml|cleanHtml|safe)$/i;

const UNSAFE_HTML_PIPE_RE = /^(?:trustHtml|bypass|unsafe|rawHtml)/i;

function expressionHasSanitizerPipe(ast: AST): boolean {
  let found = false;
  class PipeFinder extends RecursiveAstVisitor {
    override visitPipe(pipe: BindingPipe, context: unknown): void {
      if (SAFE_SANITIZER_PIPE_RE.test(pipe.name)) {
        found = true;
      }
      super.visitPipe(pipe, context);
    }
  }
  unwrapAst(ast).visit(new PipeFinder());
  return found;
}

function expressionHasExplicitBypassOrUnsafePipe(ast: AST): boolean {
  let found = false;
  class DangerFinder extends RecursiveAstVisitor {
    override visitPipe(pipe: BindingPipe, context: unknown): void {
      if (UNSAFE_HTML_PIPE_RE.test(pipe.name)) {
        found = true;
      }
      super.visitPipe(pipe, context);
    }
    override visitCall(call: Call, context: unknown): void {
      const rec = call.receiver;
      if (
        (rec instanceof PropertyRead || rec instanceof SafePropertyRead) &&
        /^bypassSecurityTrust/.test(rec.name)
      ) {
        found = true;
      }
      super.visitCall(call, context);
    }
  }
  unwrapAst(ast).visit(new DangerFinder());
  return found;
}

function extractSimpleTemplateMemberName(ast: AST): string | null {
  const inner = unwrapAst(ast);
  if (inner instanceof PropertyRead || inner instanceof SafePropertyRead) {
    if (inner.receiver instanceof ImplicitReceiver || inner.receiver instanceof ThisReceiver) {
      return inner.name;
    }
  }
  if (inner instanceof Call || inner instanceof SafeCall) {
    if (inner.args.length === 0) {
      const rec = inner.receiver;
      if (
        (rec instanceof PropertyRead || rec instanceof SafePropertyRead) &&
        (rec.receiver instanceof ImplicitReceiver || rec.receiver instanceof ThisReceiver)
      ) {
        return rec.name;
      }
    }
  }
  return null;
}

function isStaticPrimitiveExpression(ast: AST): boolean {
  const inner = unwrapAst(ast);
  if (inner instanceof LiteralPrimitive) return true;
  if (inner instanceof Binary && inner.operation === '+') {
    return isStaticPrimitiveExpression(inner.left) && isStaticPrimitiveExpression(inner.right);
  }
  return false;
}

/** `'I0045' | translate` renders a text shipped with the app and Angular still sanitizes it. */
function isTranslatedConstantKey(ast: AST): boolean {
  const inner = unwrapAst(ast);
  return (
    inner instanceof BindingPipe &&
    /^(?:translate|transloco|i18n)$/i.test(inner.name) &&
    inner.args.length === 0 &&
    isStaticPrimitiveExpression(inner.exp)
  );
}

function isSingleElementRemountArray(ast: AST): boolean {
  const inner = unwrapAst(ast);
  return inner instanceof LiteralArray && inner.expressions.length <= 1;
}

function isStaticConfigArray(ast: AST, staticArrayNames?: Set<string>): boolean {
  if (!staticArrayNames || staticArrayNames.size === 0) return false;
  const inner = unwrapAst(ast);
  const memberName = extractSimpleTemplateMemberName(inner);
  return Boolean(memberName && staticArrayNames.has(memberName));
}

function isPrimitiveLiteralArray(ast: AST, primitiveArrayNames?: Set<string>): boolean {
  const inner = unwrapAst(ast);
  if (inner instanceof LiteralArray) {
    return inner.expressions.every((e) => e instanceof LiteralPrimitive);
  }
  if (primitiveArrayNames && primitiveArrayNames.size > 0) {
    const memberName = extractSimpleTemplateMemberName(inner);
    if (memberName && primitiveArrayNames.has(memberName)) {
      return true;
    }
  }
  return false;
}

function buildOnPushGithubSuggestion(
  sf: ts.SourceFile,
  dec: ts.Decorator,
  arg: ts.ObjectLiteralExpression,
  contentLines: string[] | undefined,
  cdProp?: ts.ObjectLiteralElementLike,
): Finding['githubSuggestion'] | undefined {
  if (!contentLines) return undefined;
  // Only emit 1-click GitHub suggestion when ChangeDetectionStrategy is imported as a runtime value
  // so committing the suggestion on GitHub won't break TS compilation with TS2304 or TS1361.
  if (!hasChangeDetectionStrategyImport(sf)) return undefined;

  // Case 0: `@Component` ALREADY declares `changeDetection` (e.g. `ChangeDetectionStrategy.Default` or shorthand):
  // Replace that exact property in-place — NEVER insert a second `changeDetection` key (prevents TS1117!).
  if (cdProp) {
    const propStartLine = sf.getLineAndCharacterOfPosition(cdProp.getStart(sf)).line + 1;
    const propEndLine = sf.getLineAndCharacterOfPosition(cdProp.getEnd()).line + 1;
    if (propStartLine === propEndLine) {
      const rawLine = contentLines[propStartLine - 1];
      if (rawLine !== undefined) {
        if (ts.isPropertyAssignment(cdProp)) {
          const initText = cdProp.initializer.getText(sf);
          const replaced = rawLine.replace(initText, 'ChangeDetectionStrategy.OnPush');
          if (replaced !== rawLine) {
            return {
              startLine: propStartLine,
              endLine: propStartLine,
              replacement: replaced,
            };
          }
        } else if (ts.isShorthandPropertyAssignment(cdProp)) {
          const replaced = rawLine.replace(
            /\bchangeDetection\b/,
            'changeDetection: ChangeDetectionStrategy.OnPush',
          );
          if (replaced !== rawLine) {
            return {
              startLine: propStartLine,
              endLine: propStartLine,
              replacement: replaced,
            };
          }
        }
      }
    }
    return undefined;
  }

  const startLine = sf.getLineAndCharacterOfPosition(dec.getStart(sf)).line + 1;
  const endLine = sf.getLineAndCharacterOfPosition(dec.getEnd()).line + 1;
  const rawStartLine = contentLines[startLine - 1];
  if (rawStartLine === undefined) return undefined;

  // Case 1: Clean multi-line `@Component({` header line
  if (endLine > startLine && /^\s*@Component\s*\(\s*\{\s*$/.test(rawStartLine)) {
    const nextLine = contentLines[startLine] ?? '';
    const propIndentMatch = nextLine.match(/^(\s+)/);
    const baseIndent = rawStartLine.match(/^(\s*)/)?.[1] ?? '';
    const propIndent = propIndentMatch ? propIndentMatch[1] : `${baseIndent}  `;
    return {
      endLine: startLine,
      replacement: `${rawStartLine}\n${propIndent}changeDetection: ChangeDetectionStrategy.OnPush,`,
    };
  }

  // Case 2: Clean single-line `@Component({ ... })` decorator (handle optional trailing comma without `, ,`)
  if (startLine === endLine && /\}\s*\)\s*$/.test(rawStartLine)) {
    const hasProps = arg.properties.length > 0;
    const replacement = hasProps
      ? rawStartLine.replace(/,?\s*\}\s*\)\s*$/, ', changeDetection: ChangeDetectionStrategy.OnPush })')
      : rawStartLine.replace(/\{\s*\}\s*\)\s*$/, '{ changeDetection: ChangeDetectionStrategy.OnPush })');
    if (replacement !== rawStartLine) {
      return {
        endLine: startLine,
        replacement,
      };
    }
  }

  return undefined;
}

function buildDeleteLineGithubSuggestion(
  sf: ts.SourceFile,
  node: ts.Node,
  contentLines: string[] | undefined,
  line: number,
): Finding['githubSuggestion'] | undefined {
  if (!contentLines) return undefined;
  // Guard (S2-C4-NEW-04): NEVER emit a delete-line suggestion when `console.log()`/`debugger`
  // is the single braceless body of `if`/`else`/`for`/`while`/`do`/`with` or concise arrow!
  const stmtNode: ts.Node | undefined = ts.isDebuggerStatement(node)
    ? node
    : node.parent && ts.isExpressionStatement(node.parent)
      ? node.parent
      : undefined;
  if (!stmtNode || !stmtNode.parent) return undefined;
  const container = stmtNode.parent;
  if (
    !ts.isBlock(container) &&
    !ts.isSourceFile(container) &&
    !ts.isCaseClause(container) &&
    !ts.isDefaultClause(container) &&
    !ts.isModuleBlock(container)
  ) {
    return undefined;
  }

  const startLine = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
  const endLine = sf.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
  if (startLine !== line || endLine !== line) return undefined;
  const trimmed = (contentLines[line - 1] ?? '').trim();
  const nodeText = node.getText(sf).trim();
  if (trimmed === nodeText || trimmed === `${nodeText};`) {
    return {
      endLine: line,
      replacement: '',
    };
  }
  return undefined;
}

interface AngularHttpImportInfo {
  httpClientAliases: Set<string>;
  httpNamespaces: Set<string>;
  injectAliases: Set<string>;
  injectDecoratorAliases: Set<string>;
  coreNamespaces: Set<string>;
}

function collectAngularHttpImports(sf: ts.SourceFile): AngularHttpImportInfo {
  const httpClientAliases = new Set<string>();
  const httpNamespaces = new Set<string>();
  const injectAliases = new Set<string>(['inject']);
  const injectDecoratorAliases = new Set<string>(['Inject']);
  const coreNamespaces = new Set<string>();

  let hasAngularHttpClientImport = false;
  let hasNonAngularHttpClientImportOrDecl = false;

  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
      const mod = stmt.moduleSpecifier.text;
      const clause = stmt.importClause;
      if (!clause) continue;

      if (mod === '@angular/common/http') {
        if (clause.namedBindings) {
          if (ts.isNamedImports(clause.namedBindings)) {
            for (const el of clause.namedBindings.elements) {
              const imported = (el.propertyName ?? el.name).text;
              if (imported === 'HttpClient') {
                httpClientAliases.add(el.name.text);
                hasAngularHttpClientImport = true;
              }
            }
          } else if (ts.isNamespaceImport(clause.namedBindings)) {
            httpNamespaces.add(clause.namedBindings.name.text);
            hasAngularHttpClientImport = true;
          }
        }
      } else {
        // Detect custom/facade `HttpClient` imported from a non-Angular module (e.g. `@shared/services/http-client`)
        if (clause.name?.text === 'HttpClient') {
          hasNonAngularHttpClientImportOrDecl = true;
        }
        if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
          for (const el of clause.namedBindings.elements) {
            if (el.name.text === 'HttpClient') {
              hasNonAngularHttpClientImportOrDecl = true;
            }
          }
        }
      }

      if (mod === '@angular/core' && clause.namedBindings) {
        if (ts.isNamedImports(clause.namedBindings)) {
          for (const el of clause.namedBindings.elements) {
            const imported = (el.propertyName ?? el.name).text;
            if (imported === 'inject') injectAliases.add(el.name.text);
            if (imported === 'Inject') injectDecoratorAliases.add(el.name.text);
          }
        } else if (ts.isNamespaceImport(clause.namedBindings)) {
          coreNamespaces.add(clause.namedBindings.name.text);
        }
      }
    } else if (
      (ts.isClassDeclaration(stmt) || ts.isInterfaceDeclaration(stmt) || ts.isTypeAliasDeclaration(stmt)) &&
      stmt.name?.text === 'HttpClient'
    ) {
      hasNonAngularHttpClientImportOrDecl = true;
    }
  }

  // Fallback for synthetic minimal snippets that omit imports, as long as HttpClient is not a custom facade/class
  if (!hasAngularHttpClientImport && !hasNonAngularHttpClientImportOrDecl) {
    httpClientAliases.add('HttpClient');
  }

  return {
    httpClientAliases,
    httpNamespaces,
    injectAliases,
    injectDecoratorAliases,
    coreNamespaces,
  };
}

function isAngularHttpClientTypeNode(
  typeNode: ts.TypeNode | undefined,
  info: AngularHttpImportInfo,
): boolean {
  if (!typeNode) return false;
  if (ts.isParenthesizedTypeNode(typeNode)) {
    return isAngularHttpClientTypeNode(typeNode.type, info);
  }
  if (ts.isUnionTypeNode(typeNode) || ts.isIntersectionTypeNode(typeNode)) {
    return typeNode.types.some((t) => isAngularHttpClientTypeNode(t, info));
  }
  if (ts.isTypeReferenceNode(typeNode)) {
    if (ts.isIdentifier(typeNode.typeName)) {
      return info.httpClientAliases.has(typeNode.typeName.text);
    }
    if (ts.isQualifiedName(typeNode.typeName)) {
      return (
        ts.isIdentifier(typeNode.typeName.left) &&
        info.httpNamespaces.has(typeNode.typeName.left.text) &&
        typeNode.typeName.right.text === 'HttpClient'
      );
    }
  }
  return false;
}

function isAngularHttpClientTokenExpr(
  expr: ts.Expression | undefined,
  info: AngularHttpImportInfo,
): boolean {
  if (!expr) return false;
  const u = unwrapTsExpression(expr);
  if (ts.isIdentifier(u)) {
    return info.httpClientAliases.has(u.text);
  }
  if (ts.isPropertyAccessExpression(u)) {
    return (
      ts.isIdentifier(u.expression) &&
      info.httpNamespaces.has(u.expression.text) &&
      u.name.text === 'HttpClient'
    );
  }
  return false;
}

function isAngularInjectCallExpr(expr: ts.Expression, info: AngularHttpImportInfo): boolean {
  const u = unwrapTsExpression(expr);
  if (ts.isIdentifier(u)) return info.injectAliases.has(u.text);
  if (ts.isPropertyAccessExpression(u)) {
    return (
      ts.isIdentifier(u.expression) &&
      info.coreNamespaces.has(u.expression.text) &&
      u.name.text === 'inject'
    );
  }
  return false;
}

function bindingNameBindsIdentifier(name: ts.BindingName, target: string): boolean {
  if (ts.isIdentifier(name)) return name.text === target;
  if (ts.isObjectBindingPattern(name) || ts.isArrayBindingPattern(name)) {
    return name.elements.some(
      (el) => ts.isBindingElement(el) && bindingNameBindsIdentifier(el.name, target),
    );
  }
  return false;
}

function isIdentifierShadowed(node: ts.Node, targetName: string): boolean {
  let cur: ts.Node | undefined = node.parent;
  while (cur) {
    if (
      ts.isFunctionDeclaration(cur) ||
      ts.isFunctionExpression(cur) ||
      ts.isArrowFunction(cur) ||
      ts.isMethodDeclaration(cur) ||
      ts.isConstructorDeclaration(cur) ||
      ts.isSetAccessorDeclaration(cur)
    ) {
      if (cur.parameters.some((p) => bindingNameBindsIdentifier(p.name, targetName))) {
        return true;
      }
    }
    if (ts.isBlock(cur) || ts.isSourceFile(cur) || ts.isCaseClause(cur) || ts.isDefaultClause(cur)) {
      for (const stmt of cur.statements) {
        if (ts.isVariableStatement(stmt)) {
          for (const decl of stmt.declarationList.declarations) {
            if (bindingNameBindsIdentifier(decl.name, targetName)) return true;
          }
        } else if (ts.isFunctionDeclaration(stmt) && stmt.name?.text === targetName) {
          return true;
        } else if (ts.isClassDeclaration(stmt) && stmt.name?.text === targetName) {
          return true;
        } else if (ts.isImportDeclaration(stmt) && stmt.importClause) {
          if (stmt.importClause.name?.text === targetName) return true;
          const nb = stmt.importClause.namedBindings;
          if (nb && ts.isNamespaceImport(nb) && nb.name.text === targetName) return true;
          if (nb && ts.isNamedImports(nb) && nb.elements.some((e) => e.name.text === targetName)) {
            return true;
          }
        }
      }
    }
    if (
      (ts.isForStatement(cur) || ts.isForOfStatement(cur) || ts.isForInStatement(cur)) &&
      cur.initializer &&
      ts.isVariableDeclarationList(cur.initializer)
    ) {
      if (cur.initializer.declarations.some((d) => bindingNameBindsIdentifier(d.name, targetName))) {
        return true;
      }
    }
    cur = cur.parent;
  }
  return false;
}

function extractTemplateUrlsFromTs(content: string): string[] {
  const urls: string[] = [];
  const re = /\btemplateUrl\s*:\s*(['"`])([^'"`\r\n]+)\1/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(content)) !== null) {
    if (m[2]) urls.push(m[2].trim());
  }
  return urls;
}

function collectScssTokenDefinitionLines(strippedLines: string[]): Set<number> {
  const defLines = new Set<number>();
  let inScssVarParenDepth = 0;
  let inCssCustomProp = false;

  for (let idx = 0; idx < strippedLines.length; idx++) {
    const ln = idx + 1;
    const line = strippedLines[idx] ?? '';
    const trimmed = line.trim();

    if (inScssVarParenDepth > 0) {
      defLines.add(ln);
      for (const ch of line) {
        if (ch === '(') inScssVarParenDepth++;
        else if (ch === ')') inScssVarParenDepth = Math.max(0, inScssVarParenDepth - 1);
      }
      continue;
    }

    if (inCssCustomProp) {
      defLines.add(ln);
      if (line.includes(';') || line.includes('}')) {
        inCssCustomProp = false;
      }
      continue;
    }

    // SCSS variable / map definition: `$primary: #fff;` or `$status-colors: ( ... );`
    if (/^\s*\$[a-zA-Z0-9_-]+\s*:/.test(line)) {
      defLines.add(ln);
      let openParens = 0;
      for (const ch of line) {
        if (ch === '(') openParens++;
        else if (ch === ')') openParens = Math.max(0, openParens - 1);
      }
      if (openParens > 0) {
        inScssVarParenDepth = openParens;
      }
      continue;
    }

    // CSS custom property definition: `--brand: #fff;` or multi-line `--card-shadow:\n 0 2px 8px #00000033;`
    if (/^\s*--[a-zA-Z0-9_-]+\s*:/.test(line)) {
      defLines.add(ln);
      if (trimmed && !line.includes(';') && !line.includes('}')) {
        inCssCustomProp = true;
      }
    }
  }

  return defLines;
}

function isScssSelectorHexContext(sanitizedLine: string, matchIndex: number): boolean {
  const before = sanitizedLine.slice(0, matchIndex);
  const after = sanitizedLine.slice(matchIndex);

  // If there is a CSS property colon (`prop: ...`) BEFORE this `#hex` on the same line, it is a value, not an ID selector.
  // Note: ignore pseudo-class colons like `:hover`, `:not(#ace)`, `::before`!
  const beforeNoPseudo = before.replace(/:{1,2}[a-zA-Z-]+(?:\([^)]*\))?/g, ' ');
  if (beforeNoPseudo.includes(':')) {
    return false;
  }

  // Selector line with `{` (e.g. `#facade {`, `#ace, .foo {`, `div > #ace {`)
  if (after.includes('{')) {
    return true;
  }

  // Selector line without `{` (e.g. multi-line selector list `#facade,`)
  if (/^\s*(?:[>+~,&.\w*\[\]="':()-]*\s+)?$/.test(before) && /,\s*$/.test(after)) {
    return true;
  }

  // Standalone selector line like `#facade` followed by `{` on next line
  if (/^\s*(?:[&>+~]\s*)?$/.test(before) && /^#[0-9a-fA-F]{3,8}\s*$/.test(after.trim())) {
    return true;
  }

  return false;
}

function stripNestedCssVarAndUrl(line: string): string {
  // Strip quoted strings first so `content: "#ace"` or `content: '#fff'` is never treated as a hex color
  let cur = line
    .replace(/"(?:\\.|[^"\\])*"/g, ' ')
    .replace(/'(?:\\.|[^'\\])*'/g, ' ')
    .replace(/url\s*\([^)]*\)/gi, ' ');
  // Iteratively strip nested `var(--a, var(--b, #ff0000))`
  for (let pass = 0; pass < 5; pass++) {
    const next = cur.replace(/var\s*\([^()]*\)/gi, ' ');
    if (next === cur) break;
    cur = next;
  }
  return cur;
}

export function runAngularAstRules(
  files: ParsedFileDiff[],
  rules: ReviewRule[],
  dna: RepoDNA,
  runId: string,
  unitByFile: Map<string, string>,
  sourceFileCache?: Map<string, ts.SourceFile>,
  repoPath?: string,
  warn: (message: string) => void = console.warn,
  reader?: RepoReader,
): Finding[] {
  const effectiveRepoPath = repoPath ?? dna.repoPath;
  const snapshot = reader ?? (effectiveRepoPath ? createRepoReader(effectiveRepoPath) : undefined);
  const enabledRules = new Map<string, ReviewRule>();
  const customRegexRules: Array<{ rule: ReviewRule; regex: RegExp }> = [];
  const customStructureRules: Array<{ rule: ReviewRule; regex?: RegExp }> = [];
  const BUILTIN_STRUCTURE_IDS = new Set(['struct-scattered-constants', 'struct-model-placement']);

  for (const r of rules) {
    if (!r.enabled) continue;
    enabledRules.set(r.id, r);
    if (r.engine === 'ast-regex') {
      const safety = checkRegexSafety(r.pattern ?? '');
      if (!r.pattern || !safety.safe) {
        warn(r.id + ': ' + safety.warning);
        continue;
      }
      try {
        customRegexRules.push({ rule: r, regex: new RegExp(r.pattern) });
      } catch {
        // skip invalid user regex pattern
      }
    } else if (
      r.engine === 'structure' &&
      !BUILTIN_STRUCTURE_IDS.has(r.id) &&
      ((r.allowedPaths && r.allowedPaths.length > 0) ||
        (r.disallowedPaths && r.disallowedPaths.length > 0))
    ) {
      let compiledPattern: RegExp | undefined;
      if (r.pattern) {
        const safety = checkRegexSafety(r.pattern ?? '');
        if (!r.pattern || !safety.safe) {
          warn(r.id + ': ' + safety.warning);
          continue;
        }
        try {
          compiledPattern = new RegExp(r.pattern);
        } catch {
          // skip invalid pattern on structure rule
          continue;
        }
      }
      customStructureRules.push({ rule: r, regex: compiledPattern });
    }
  }

  const findings: Finding[] = [];
  const emittedKeys = new Set<string>();
  const filesByPath = new Map<string, ParsedFileDiff>();

  const pushFinding = (f: Finding, rule?: ReviewRule): void => {
    const key = `${f.ruleId}:${f.filePath}:${f.line}`;
    if (emittedKeys.has(key)) return;
    emittedKeys.add(key);
    if (rule?.mode === 'shadow' && !f.shadow) {
      findings.push({ ...f, shadow: true });
    } else {
      findings.push(f);
    }
  };

  // Map component base path & resolved templateUrl -> .ts info so HTML rules know Signals, SafeHtml & primitive arrays
  const tsByCompBase = new Map<string, { path: string; content: string }>();
  const tsByTemplatePath = new Map<string, { path: string; content: string }>();
  const tsMetaCache = new Map<string, ComponentTsMeta>();
  for (const f of files) {
    const norm = f.path.replace(/\\/g, '/').replace(/^\.\//, '');
    filesByPath.set(norm, f);
    if (norm.endsWith('.ts') && !/\.(spec|test)\.ts$/i.test(norm) && f.newContent) {
      const tsInfo = { path: norm, content: f.newContent };
      if (f.role === 'component-ts' || /\.component\.ts$/i.test(norm)) {
        const base = norm.replace(/\.component\.ts$/i, '');
        tsByCompBase.set(base, tsInfo);
      }
      // Also map exact stem without `.ts` for Angular 19 style (`foo.html` <-> `foo.ts`)
      const stem = norm.replace(/\.ts$/i, '');
      if (!tsByCompBase.has(stem)) {
        tsByCompBase.set(stem, tsInfo);
      }
      // Map explicit `@Component({ templateUrl: '...' })` even when HTML basename differs from TS basename
      const tsDir = path.posix.dirname(norm);
      for (const relTpl of extractTemplateUrlsFromTs(f.newContent)) {
        const resolvedTpl = path.posix.normalize(path.posix.join(tsDir, relTpl));
        tsByTemplatePath.set(resolvedTpl, tsInfo);
      }
    }
  }

  // Base class resolver across same file, PR files, and disk (used for inherited Signals & BaseComponent.ngOnDestroy)
  const resolveBaseClass: BaseClassResolver = (cls, sf, currentNormPath) => {
    const extClause = cls.heritageClauses?.find(
      (hc) => hc.token === ts.SyntaxKind.ExtendsKeyword,
    );
    const firstType = extClause?.types[0];
    if (!firstType) return null;
    const baseExpr = unwrapTsExpression(firstType.expression);
    const baseName = ts.isIdentifier(baseExpr)
      ? baseExpr.text
      : ts.isPropertyAccessExpression(baseExpr)
        ? baseExpr.name.text
        : null;
    if (!baseName) return null;

    // 1. Check same SourceFile first
    for (const stmt of sf.statements) {
      if (ts.isClassDeclaration(stmt) && stmt.name?.text === baseName && stmt !== cls) {
        return { cls: stmt, sf, filePath: currentNormPath };
      }
    }

    // 2. Find import specifier for `baseName` in `sf`
    let importSpec: string | null = null;
    for (const stmt of sf.statements) {
      if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier) && stmt.importClause) {
        const nb = stmt.importClause.namedBindings;
        if (stmt.importClause.name?.text === baseName) {
          importSpec = stmt.moduleSpecifier.text;
          break;
        }
        if (nb && ts.isNamedImports(nb)) {
          if (nb.elements.some((el) => el.name.text === baseName)) {
            importSpec = stmt.moduleSpecifier.text;
            break;
          }
        }
      }
    }

    const candidatePaths: string[] = [];
    if (importSpec) {
      const strippedSpec = importSpec.replace(/\.(?:[cm]?js|ts)$/i, '');
      const srcIdx = currentNormPath.indexOf('/src/');
      const appPrefix = srcIdx >= 0 ? currentNormPath.slice(0, srcIdx + 1) : '';
      if (importSpec.startsWith('.')) {
        const resolvedBase = path.posix.normalize(
          path.posix.join(path.posix.dirname(currentNormPath), strippedSpec),
        );
        candidatePaths.push(`${resolvedBase}.ts`, `${resolvedBase}/index.ts`);
      } else if (/^@(?:shared|core|app|features)\//i.test(strippedSpec)) {
        const mapped = strippedSpec
          .replace(/^@app\//i, 'src/app/')
          .replace(/^@(shared|core|features)\//i, 'src/app/$1/');
        if (appPrefix) {
          candidatePaths.push(`${appPrefix}${mapped}.ts`, `${appPrefix}${mapped}/index.ts`);
        }
        candidatePaths.push(`${mapped}.ts`, `${mapped}/index.ts`);
      } else if (/^(?:src\/|app\/)/i.test(strippedSpec)) {
        const mapped = strippedSpec.startsWith('app/') ? `src/${strippedSpec}` : strippedSpec;
        if (appPrefix) {
          candidatePaths.push(`${appPrefix}${mapped}.ts`, `${appPrefix}${mapped}/index.ts`);
        }
        candidatePaths.push(`${mapped}.ts`, `${mapped}/index.ts`);
      }
    }

    const tryFindClassInContent = (
      candPath: string,
      candContent: string,
    ): ResolvedBaseClass | null => {
      const baseSf = getOrParseSourceFile(candPath, candContent, sourceFileCache);
      for (const stmt of baseSf.statements) {
        if (ts.isClassDeclaration(stmt) && stmt.name?.text === baseName) {
          return { cls: stmt, sf: baseSf, filePath: candPath };
        }
      }
      return null;
    };

    for (const cand of candidatePaths) {
      const fromPr = filesByPath.get(cand);
      if (fromPr?.newContent) {
        const hit = tryFindClassInContent(cand, fromPr.newContent);
        if (hit) return hit;
      }
      const content = snapshot?.read(cand);
      const hit = content !== undefined ? tryFindClassInContent(cand, content) : null;
      if (hit) return hit;
    }

    // 3. Fallback: check other PR `.ts` files declaring `class <baseName>`
    for (const [fPath, fDiff] of filesByPath) {
      if (fPath === currentNormPath || !fPath.endsWith('.ts') || !fDiff.newContent) continue;
      if (fDiff.newContent.includes(`class ${baseName}`)) {
        const hit = tryFindClassInContent(fPath, fDiff.newContent);
        if (hit) return hit;
      }
    }

    return null;
  };

  const listNeighbours = (dirRel: string): string[] => {
    const tracked = snapshot?.files() ?? [];
    const inDir = (file: string) =>
      path.posix.dirname(file) === dirRel && file.endsWith('.ts') && !/\.(spec|test)\.ts$/i.test(file);
    if (tracked.length > 0) return tracked.filter(inDir);
    // Not a git repository: list the folder itself.
    try {
      return fs
        .readdirSync(path.join(effectiveRepoPath, dirRel))
        .map((name) => (dirRel === '.' ? name : `${dirRel}/${name}`))
        .filter(inDir);
    } catch {
      return [];
    }
  };

  // Precompute concrete subclasses by base class name across PR `.ts` files
  // so abstract `*.base.ts` classes whose subclasses clean up inherited subscriptions in `ngOnDestroy` are recognized.
  const subclassesByBaseName = new Map<string, ResolvedBaseClass[]>();
  for (const [fPath, fDiff] of filesByPath) {
    if (!fPath.endsWith('.ts') || /\.(spec|test)\.ts$/i.test(fPath) || !fDiff.newContent) continue;
    if (!/\bextends\s+[A-Za-z_$]\w*/.test(fDiff.newContent)) continue;
    const subSf = getOrParseSourceFile(fPath, fDiff.newContent, sourceFileCache);
    for (const stmt of subSf.statements) {
      if (!ts.isClassDeclaration(stmt)) continue;
      const extClause = stmt.heritageClauses?.find(
        (hc) => hc.token === ts.SyntaxKind.ExtendsKeyword,
      );
      const firstType = extClause?.types[0];
      if (!firstType) continue;
      const baseExpr = unwrapTsExpression(firstType.expression);
      const baseName = ts.isIdentifier(baseExpr)
        ? baseExpr.text
        : ts.isPropertyAccessExpression(baseExpr)
          ? baseExpr.name.text
          : null;
      if (!baseName) continue;
      const arr = subclassesByBaseName.get(baseName) ?? [];
      arr.push({ cls: stmt, sf: subSf, filePath: fPath });
      subclassesByBaseName.set(baseName, arr);
    }
  }

  const ruleApplies = (ruleId: string, normPath: string): ReviewRule | undefined => {
    const rule = enabledRules.get(ruleId);
    if (!rule) return undefined;
    return matchesRuleGlobs(normPath, rule.globs ?? [], rule.excludeGlobs) ? rule : undefined;
  };

  // Helper: check if a rule is enabled and not excluded by excludeGlobs or negative globs
  // (used for inline templates & TS XSS sinks — MUST exclude *.spec.ts / *.test.ts!)
  const ruleEnabledNotExcluded = (ruleId: string, normPath: string): ReviewRule | undefined => {
    const rule = enabledRules.get(ruleId);
    if (!rule) return undefined;
    if (/\.(?:spec|test)\.[cm]?[jt]sx?$/i.test(normPath)) return undefined;
    if (rule.excludeGlobs && rule.excludeGlobs.length > 0) {
      if (matchesAnyPathPattern(normPath, rule.excludeGlobs)) return undefined;
    }
    const negGlobs = (rule.globs ?? [])
      .filter((g) => g.startsWith('!'))
      .map((g) => g.slice(1));
    if (negGlobs.length > 0 && matchesAnyPathPattern(normPath, negGlobs)) {
      return undefined;
    }
    return rule;
  };

  // Shared Angular template AST checker (used for both external `.html` files and inline `template: \`...\``)
  const inspectAngularTemplate = (opts: {
    templateContent: string;
    normPath: string;
    unitId: string;
    contentLines: string[] | undefined;
    addedLines: Set<number>;
    baseLineOffset: number; // 0 for external .html, (startLine - 1) for inline TS templates
    signalNames: Set<string>;
    sanitizedMemberNames?: Set<string>;
    primitiveArrayNames?: Set<string>;
    staticArrayNames?: Set<string>;
    cheapMethodNames?: Set<string>;
    resolvedMethodNames?: Set<string>;
    standaloneFlag?: 'standalone' | 'ngmodule';
    tplMethodRule?: ReviewRule;
    forTrackRule?: ReviewRule;
    xssRule?: ReviewRule;
  }): void => {
    const {
      templateContent,
      normPath,
      unitId,
      contentLines,
      addedLines,
      baseLineOffset,
      signalNames,
      sanitizedMemberNames,
      primitiveArrayNames,
      staticArrayNames,
      cheapMethodNames,
      resolvedMethodNames,
      standaloneFlag,
      tplMethodRule,
      forTrackRule,
      xssRule,
    } = opts;
    if (!tplMethodRule && !forTrackRule && !xssRule) return;

    const preferTrackByOnly =
      standaloneFlag === 'ngmodule' ||
      (standaloneFlag !== 'standalone' && dna.goldenPatterns.controlFlowStyle === 'structural-star');
    const ngForTrackRate = dna.goldenPatterns.ngForTrackByUsageRate;
    const lowTrackByBaseline =
      typeof ngForTrackRate === 'number' && ngForTrackRate < 0.25;
    const ngForEffectiveSeverity: Finding['severity'] =
      forTrackRule && lowTrackByBaseline && forTrackRule.severity === 'medium'
        ? 'low'
        : (forTrackRule?.severity ?? 'medium');
    const ngForSuggestion = preferTrackByOnly
      ? 'Thêm `trackBy: trackById` vào `*ngFor` và khai báo hàm `trackById(_index: number, item: T)` trả về khóa định danh duy nhất (tránh dùng `trackByIndex` cho danh sách động hoặc dùng để remount DOM).'
      : 'Chuyển sang `@for (item of items; track item.id)` hoặc thêm `trackBy: trackById` vào `*ngFor`.';

    const templateLineStarts = buildLineStarts(templateContent);
    const toFileLine = (absOffset: number): number =>
      offsetToLine(templateLineStarts, absOffset) + baseLineOffset;

    const rangeHasAddedLine = (startLine: number, endLine: number): number | null => {
      for (let ln = startLine; ln <= endLine; ln++) {
        if (addedLines.has(ln)) return ln;
      }
      return null;
    };

    let parsedOk = false;
    try {
      const parsed = parseTemplate(templateContent, normPath, {
        preserveWhitespaces: true,
      });

      // Check parse errors for `@for` missing `track` expression completely (S1-C4-09)
      if (forTrackRule && parsed.errors && parsed.errors.length > 0) {
        for (const err of parsed.errors) {
          if (/must have a ["']track["']|@for\b.*track/i.test(err.msg)) {
            const errLine = err.span.start.line + 1 + baseLineOffset;
            if (addedLines.has(errLine)) {
              pushFinding(
                {
                  id: `ast-for-missing-track-${runId}-${normPath}-${errLine}`,
                  runId,
                  unitId,
                  filePath: normPath,
                  line: errLine,
                  side: 'RIGHT',
                  category: forTrackRule.category,
                  severity: forTrackRule.severity,
                  source: 'ast-100',
                  ruleId: forTrackRule.id,
                  ruleName: forTrackRule.name,
                  title: 'Vòng lặp `@for` thiếu biểu thức `track` bắt buộc',
                  message:
                    'Cú pháp Angular `@for` bắt buộc phải khai báo biểu thức `track` (ví dụ `track item.id`) để tối ưu diffing DOM.',
                  suggestion: 'Bổ sung `; track item.id` vào vòng lặp `@for`.',
                  codeSnippet: snippetAt(contentLines, errLine),
                  decision: 'pending',
                  verified: true,
                  confidence: 1.0,
                },
                forTrackRule,
              );
            }
          }
        }
      }

      if (parsed.nodes.length > 0) {
        parsedOk = true;
        const effectiveSignalNames = new Set<string>(signalNames);
        const inspectBindingAst = (ast: AST, fallbackLine: number): void => {
          if (!tplMethodRule) return;
          const finder = new TemplateCallFinder();
          unwrapAst(ast).visit(finder);
          for (const call of finder.calls) {
            if (call.name === '$any') continue;
            // Exclude declared Angular Signals (e.g. `items()`, `totalPrice()`, and `@let sig = count`)
            if (call.isZeroArg && effectiveSignalNames.has(call.name)) continue;
            // Re-running a few property reads costs nothing measurable.
            if (call.onComponent && cheapMethodNames?.has(call.name)) continue;
            // `list.includes(x)` or `text.startsWith(y)` reads a value; caching it gains nothing.
            if (!call.onComponent && CONSTANT_TIME_CALLS.has(call.name)) continue;
            const costKnown = call.onComponent
              ? Boolean(resolvedMethodNames?.has(call.name))
              : EXPENSIVE_RECEIVER_METHODS.has(call.name);

            // Compute EXACT line from AST absolute sourceSpan offset (fixes S2-C4-NEW-02!)
            const exactLine =
              typeof call.absStart === 'number' && call.absStart >= 0
                ? toFileLine(call.absStart)
                : fallbackLine;
            if (!addedLines.has(exactLine)) continue;

            pushFinding(
              {
                id: `ast-tpl-call-${runId}-${normPath}-${exactLine}-${call.name}`,
                runId,
                unitId,
                filePath: normPath,
                line: exactLine,
                side: 'RIGHT',
                category: tplMethodRule.category,
                severity:
                  !costKnown && ['critical', 'high', 'medium'].includes(tplMethodRule.severity)
                    ? 'low'
                    : tplMethodRule.severity,
                source: 'ast-100',
                ruleId: tplMethodRule.id,
                ruleName: tplMethodRule.name,
                title: `Gọi method \`${call.exprText}\` trực tiếp trong template HTML`,
                message: costKnown
                  ? `\`${call.exprText}\` chạy lại ở mỗi chu kỳ Change Detection và ${call.onComponent ? 'thân hàm không chỉ đọc giá trị có sẵn' : 'duyệt lại cả danh sách'}. Đáng tối ưu nếu nằm trong danh sách dài hoặc màn hình cập nhật liên tục.`
                  : `\`${call.exprText}\` chạy lại ở mỗi chu kỳ Change Detection. Chưa xác định được chi phí vì không đọc được thân hàm ở đây.`,
                suggestion:
                  'Thay bằng `computed()` Signal trong Component hoặc một Pure `@Pipe` để cache kết quả tính toán.',
                codeSnippet: snippetAt(contentLines, exactLine),
                decision: 'pending',
                verified: true,
                confidence: 1.0,
              },
              tplMethodRule,
            );
          }
        };

        class TemplateRuleVisitor extends TmplAstRecursiveVisitor {
          override visitBoundText(text: TmplAstBoundText): void {
            const fallbackLine = text.sourceSpan.start.line + 1 + baseLineOffset;
            inspectBindingAst(text.value, fallbackLine);
          }

          override visitBoundAttribute(attribute: TmplAstBoundAttribute): void {
            const line = attribute.sourceSpan.start.line + 1 + baseLineOffset;
            const attrLower = attribute.name.toLowerCase();
            // ng-xss-innerhtml: `[innerHTML]`, `[outerHTML]`, `[srcdoc]`
            if (
              xssRule &&
              (attrLower === 'innerhtml' || attrLower === 'outerhtml' || attrLower === 'srcdoc') &&
              addedLines.has(line)
            ) {
              const boundMemberName = extractSimpleTemplateMemberName(attribute.value);
              const isSanitizedTsMember =
                boundMemberName !== null &&
                Boolean(sanitizedMemberNames?.has(boundMemberName));

              if (
                !isStaticPrimitiveExpression(attribute.value) &&
                !isTranslatedConstantKey(attribute.value) &&
                !expressionHasSanitizerPipe(attribute.value) &&
                !isSanitizedTsMember
              ) {
                // Decision Q-01 & DESK-C02b: plain Angular `[innerHTML]="expr"` is automatically sanitized
                // by Angular's built-in DomSanitizer (`SecurityContext.HTML`) per angular.dev/guide/security,
                // so downgrade to `'low'` and advise verifying no `bypassSecurityTrustHtml` is hidden in the
                // bound expression/pipe. Keep `'critical'` for explicit `bypassSecurityTrust*`, unsafe bypass
                // pipes, `[outerHTML]`, and `<iframe [srcdoc]>`.
                const hasExplicitBypass = expressionHasExplicitBypassOrUnsafePipe(attribute.value);
                const isPlainInnerHtml = attrLower === 'innerhtml' && !hasExplicitBypass;
                const effectiveSeverity: Finding['severity'] = isPlainInnerHtml
                  ? xssRule.severity === 'info'
                    ? 'info'
                    : 'low'
                  : xssRule.severity;
                const effectiveRuleName =
                  isPlainInnerHtml && /không qua DomSanitizer/i.test(xssRule.name)
                    ? 'Kiểm tra binding [innerHTML] / nguồn dữ liệu HTML'
                    : xssRule.name;

                pushFinding(
                  {
                    id: `ast-xss-${runId}-${normPath}-${line}`,
                    runId,
                    unitId,
                    filePath: normPath,
                    line,
                    side: 'RIGHT',
                    category: xssRule.category,
                    severity: effectiveSeverity,
                    source: 'ast-100',
                    ruleId: xssRule.id,
                    ruleName: effectiveRuleName,
                    ...(isPlainInnerHtml ? { advisory: true } : {}),
                    title: isPlainInnerHtml
                      ? `Kiểm tra nguồn dữ liệu cho binding \`[${attribute.name}]\``
                      : `Binding \`[${attribute.name}]\` có nguy cơ XSS`,
                    message: isPlainInnerHtml
                      ? `Angular tự động sanitize giá trị gán vào \`[${attribute.name}]\` qua \`DomSanitizer\` (\`SecurityContext.HTML\`) theo mặc định (angular.dev/guide/security). Chỉ cần xác minh biểu thức hoặc pipe được bind không gọi \`bypassSecurityTrustHtml()\` với dữ liệu chưa được làm sạch.`
                      : `Gán trực tiếp biểu thức động vào \`[${attribute.name}]\` mà không qua sanitizer/pipe an toàn có thể dẫn đến lỗ hổng XSS.`,
                    suggestion: isPlainInnerHtml
                      ? 'Ưu tiên dùng interpolation `{{ ... }}` nếu chỉ hiển thị văn bản thuần. Nếu cần render HTML, đảm bảo biểu thức/pipe không gọi `bypassSecurityTrustHtml()` mà chưa sanitize bằng `DOMPurify.sanitize(...)`.'
                      : 'Tránh dùng `[outerHTML]`/`[srcdoc]` hoặc `bypassSecurityTrust*` với dữ liệu động; hãy làm sạch HTML bằng `DOMPurify.sanitize(...)` hoặc dùng template binding an toàn.',
                    codeSnippet: snippetAt(contentLines, line),
                    decision: 'pending',
                    verified: true,
                    confidence: 1.0,
                  },
                  xssRule,
                );
              }
            }

            // ng-template-method-call on property bindings (NOT events!)
            inspectBindingAst(attribute.value, line);
          }

          override visitIfBlockBranch(block: TmplAstIfBlockBranch): void {
            if (block.expression) {
              const fallbackLine = block.sourceSpan.start.line + 1 + baseLineOffset;
              inspectBindingAst(block.expression, fallbackLine);
            }
            super.visitIfBlockBranch(block);
          }

          override visitSwitchBlock(block: TmplAstSwitchBlock): void {
            const fallbackLine = block.sourceSpan.start.line + 1 + baseLineOffset;
            inspectBindingAst(block.expression, fallbackLine);
            super.visitSwitchBlock(block);
          }

          override visitSwitchBlockCase(block: TmplAstSwitchBlockCase): void {
            if (block.expression) {
              const fallbackLine = block.sourceSpan.start.line + 1 + baseLineOffset;
              inspectBindingAst(block.expression, fallbackLine);
            }
            super.visitSwitchBlockCase(block);
          }

          override visitLetDeclaration(decl: TmplAstLetDeclaration): void {
            const fallbackLine = decl.sourceSpan.start.line + 1 + baseLineOffset;
            inspectBindingAst(decl.value, fallbackLine);
            // Track `@let mySig = count` or `@let mySig = store.count` signal aliases inside template
            const valAst = unwrapAst(decl.value);
            if (valAst instanceof PropertyRead || valAst instanceof SafePropertyRead) {
              if (
                ((valAst.receiver instanceof ImplicitReceiver ||
                  valAst.receiver instanceof ThisReceiver) &&
                  effectiveSignalNames.has(valAst.name)) ||
                (valAst.receiver instanceof PropertyRead &&
                  STORE_LIKE_RECEIVER_RE.test(valAst.receiver.name))
              ) {
                effectiveSignalNames.add(decl.name);
              }
            }
            super.visitLetDeclaration(decl);
          }

          override visitDeferredBlock(deferred: TmplAstDeferredBlock): void {
            // Catch method calls inside `@defer (when shouldHydrate())`, `prefetch when ...`, `hydrate when ...`
            const whenTriggers = [
              deferred.triggers.when,
              deferred.prefetchTriggers.when,
              deferred.hydrateTriggers?.when,
            ];
            for (const trigger of whenTriggers) {
              if (trigger) {
                const fallbackLine = trigger.sourceSpan.start.line + 1 + baseLineOffset;
                inspectBindingAst(trigger.value, fallbackLine);
              }
            }
            super.visitDeferredBlock(deferred);
          }

          override visitForLoopBlock(block: TmplAstForLoopBlock): void {
            const blockStartLine = block.sourceSpan.start.line + 1 + baseLineOffset;
            // Check method calls in `@for (item of getItems(); ...)` (S1-C4-06)
            inspectBindingAst(block.expression, blockStartLine);

            if (forTrackRule) {
              let trackSource = (block.trackBy.source ?? '').trim();
              // Strip outer parentheses so `track ($index)` is caught identically to `track $index`
              while (trackSource.startsWith('(') && trackSource.endsWith(')')) {
                trackSource = trackSource.slice(1, -1).trim();
              }
              const trackLine =
                typeof block.trackBy.sourceSpan?.start === 'number'
                  ? toFileLine(block.trackBy.sourceSpan.start)
                  : blockStartLine;
              const trackEndLine =
                typeof block.trackBy.sourceSpan?.end === 'number'
                  ? toFileLine(block.trackBy.sourceSpan.end)
                  : trackLine;
              const touchedLine =
                addedLines.has(trackLine)
                  ? trackLine
                  : rangeHasAddedLine(Math.min(blockStartLine, trackLine), Math.max(blockStartLine, trackEndLine));

              if (
                trackSource === '$index' &&
                touchedLine !== null &&
                !isPrimitiveLiteralArray(block.expression, primitiveArrayNames)
              ) {
                pushFinding(
                  {
                    id: `ast-for-track-${runId}-${normPath}-${touchedLine}`,
                    runId,
                    unitId,
                    filePath: normPath,
                    line: touchedLine,
                    side: 'RIGHT',
                    category: forTrackRule.category,
                    severity: forTrackRule.severity,
                    source: 'ast-100',
                    ruleId: forTrackRule.id,
                    ruleName: forTrackRule.name,
                    title: 'Vòng lặp `@for` đang dùng `track $index` thay vì định danh duy nhất',
                    message:
                      'Dùng `track $index` trên danh sách có thể thêm/xóa/sắp xếp lại sẽ làm Angular re-render sai state DOM và giảm hiệu năng.',
                    suggestion: `Thay \`track $index\` bằng khóa định danh duy nhất của phần tử, ví dụ \`track ${block.item.name}.id\`.`,
                    codeSnippet: snippetAt(contentLines, touchedLine),
                    decision: 'pending',
                    verified: true,
                    confidence: 1.0,
                  },
                  forTrackRule,
                );
              }
            }
            super.visitForLoopBlock(block);
          }

          override visitTemplate(template: TmplAstTemplate): void {
            // Check method calls inside structural directives (`*ngIf="getFlag()"`, `*ngFor="let x of getList()"`)
            for (const attr of template.templateAttrs) {
              if (attr instanceof TmplAstBoundAttribute) {
                const line = attr.sourceSpan.start.line + 1 + baseLineOffset;
                inspectBindingAst(attr.value, line);
              }
            }

            if (forTrackRule) {
              // Support BOTH shorthand `*ngFor="let x of list"` (`templateAttrs`)
              // AND explicit `<ng-template ngFor let-x [ngForOf]="list">` (`attributes` / `inputs`)
              const ngForAttr =
                template.templateAttrs.find(
                  (attr) => attr.name === 'ngFor' || attr.name === 'ngForOf',
                ) ??
                template.inputs.find((inp) => inp.name === 'ngForOf') ??
                template.attributes.find((attr) => attr.name === 'ngFor');

              if (ngForAttr) {
                const hasTrackBy =
                  template.templateAttrs.some((attr) => attr.name === 'ngForTrackBy') ||
                  template.inputs.some((inp) => inp.name === 'ngForTrackBy');

                if (!hasTrackBy) {
                  // Inspect the iterated collection expression (`ngForOf`)
                  const ngForOfBound =
                    template.templateAttrs.find(
                      (attr): attr is TmplAstBoundAttribute =>
                        attr instanceof TmplAstBoundAttribute && attr.name === 'ngForOf',
                    ) ?? template.inputs.find((inp) => inp.name === 'ngForOf');

                  // Skip intentional single-element remount literals (`*ngFor="let k of [tableRenderVersions[tab]]"`):
                  // adding `trackByIndex` breaks forced DOM teardown/remount and causes runtime bugs!
                  // Also skip static primitive arrays and small readonly static UI config arrays.
                  const isSafeNoTrackList =
                    ngForOfBound !== undefined &&
                    (isSingleElementRemountArray(ngForOfBound.value) ||
                      isPrimitiveLiteralArray(ngForOfBound.value, primitiveArrayNames) ||
                      isStaticConfigArray(ngForOfBound.value, staticArrayNames));

                  if (!isSafeNoTrackList) {
                    const attrStartLine = ngForAttr.sourceSpan.start.line + 1 + baseLineOffset;
                    const attrEndLine = ngForAttr.sourceSpan.end.line + 1 + baseLineOffset;
                    const tplStartLine = template.sourceSpan.start.line + 1 + baseLineOffset;
                    const touchedLine =
                      rangeHasAddedLine(attrStartLine, attrEndLine) ??
                      (addedLines.has(tplStartLine) ? tplStartLine : null);

                    if (touchedLine !== null) {
                      const baselineNote = lowTrackByBaseline
                        ? ` (Baseline repo hiện mới dùng \`trackBy\` ở ${Math.round((ngForTrackRate ?? 0) * 100)}% vòng lặp \`*ngFor\` — ưu tiên bổ sung cho danh sách dữ liệu động lớn hoặc có input tương tác.)`
                        : '';
                      pushFinding(
                        {
                          id: `ast-ngfor-track-${runId}-${normPath}-${touchedLine}`,
                          runId,
                          unitId,
                          filePath: normPath,
                          line: touchedLine,
                          side: 'RIGHT',
                          category: forTrackRule.category,
                          severity: ngForEffectiveSeverity,
                          source: 'ast-100',
                          ruleId: forTrackRule.id,
                          ruleName: forTrackRule.name,
                          title: 'Directive `*ngFor` thiếu hàm `trackBy`',
                          message: `Sử dụng \`*ngFor\` không có \`trackBy\` nên Angular so sánh theo tham chiếu object: nếu dữ liệu được tải lại thành object mới, DOM của các dòng sẽ bị tạo lại.${baselineNote}`,
                          suggestion: ngForSuggestion,
                          codeSnippet: snippetAt(contentLines, touchedLine),
                          decision: 'pending',
                          verified: true,
                          confidence: 1.0,
                        },
                        forTrackRule,
                      );
                    }
                  }
                }
              }
            }
            super.visitTemplate(template);
          }
        }

        tmplAstVisitAll(new TemplateRuleVisitor(), parsed.nodes);
      }
    } catch {
      parsedOk = false;
    }

    // Resilient regex fallback if Angular template parser failed
    if (!parsedOk && baseLineOffset === 0) {
      const lines = contentLines ?? [];
      for (const ln of addedLines) {
        const text = lines[ln - 1] ?? '';

        if (
          xssRule &&
          /\[(innerHTML|outerHTML|srcdoc)\]\s*=/i.test(text) &&
          !/\|\s*(safeHtml|safeUrl|safeResourceUrl|sanitize|sanitizeHtml|domSanitizer)\b/i.test(text)
        ) {
          pushFinding(
            {
              id: `ast-xss-${runId}-${normPath}-${ln}`,
              runId,
              unitId,
              filePath: normPath,
              line: ln,
              side: 'RIGHT',
              category: xssRule.category,
              severity: xssRule.severity,
              source: 'ast-100',
              ruleId: xssRule.id,
              ruleName: xssRule.name,
              title: 'Binding `[innerHTML]` có nguy cơ XSS',
              message: 'Binding `[innerHTML]` không qua sanitizer có thể dẫn đến lỗ hổng XSS.',
              suggestion: 'Tránh `[innerHTML]` hoặc làm sạch qua `DomSanitizer` / Sanitize Pipe.',
              codeSnippet: text.trim(),
              decision: 'pending',
              verified: true,
              confidence: 1.0,
            },
            xssRule,
          );
        }

        if (forTrackRule) {
          const ngForMatch = text.match(/\*ngFor\s*=\s*["']([^"']*)["']/);
          if (ngForMatch && !/trackBy\s*:/.test(text)) {
            const ngForExpr = ngForMatch[1] ?? '';
            // Skip single-element remount array literals like `of [tableRenderVersions[tab]]`
            const isSingleElemLiteral = /\bof\s+\[[^\],]+\]\s*(?:;|$)/.test(ngForExpr);
            if (!isSingleElemLiteral) {
              pushFinding(
                {
                  id: `ast-ngfor-track-${runId}-${normPath}-${ln}`,
                  runId,
                  unitId,
                  filePath: normPath,
                  line: ln,
                  side: 'RIGHT',
                  category: forTrackRule.category,
                  severity: ngForEffectiveSeverity,
                  source: 'ast-100',
                  ruleId: forTrackRule.id,
                  ruleName: forTrackRule.name,
                  title: 'Directive `*ngFor` thiếu `trackBy`',
                  message: 'Vòng lặp `*ngFor` thiếu `trackBy` gây re-create DOM không cần thiết.',
                  suggestion: ngForSuggestion,
                  codeSnippet: text.trim(),
                  decision: 'pending',
                  verified: true,
                  confidence: 1.0,
                },
                forTrackRule,
              );
            }
          } else if (/@for\s*\([^)]*;\s*track\s*\(?\s*\$index\s*\)?\s*\)/.test(text)) {
            pushFinding(
              {
                id: `ast-for-track-${runId}-${normPath}-${ln}`,
                runId,
                unitId,
                filePath: normPath,
                line: ln,
                side: 'RIGHT',
                category: forTrackRule.category,
                severity: forTrackRule.severity,
                source: 'ast-100',
                ruleId: forTrackRule.id,
                ruleName: forTrackRule.name,
                title: 'Vòng lặp `@for` đang dùng `track $index`',
                message: 'Dùng `track $index` nên được thay bằng khóa định danh duy nhất `track item.id`.',
                suggestion: 'Thay `track $index` bằng `track item.id`.',
                codeSnippet: text.trim(),
                decision: 'pending',
                verified: true,
                confidence: 1.0,
              },
              forTrackRule,
            );
          }
        }

        if (tplMethodRule) {
          // Strip quoted string literals inside `{{ ... }}` to avoid matching `{{ 'Call (1)' }}`
          const strippedText = text.replace(/(['"])(?:\\.|(?!\1).)*\1/g, '""');
          const interpMatches = strippedText.matchAll(
            /\{\{[^}]*(\.?)\b([a-zA-Z_$]\w*)\s*\(([^)]*)\)[^}]*\}\}/g,
          );
          for (const m of interpMatches) {
            const isReceiverCall = m[1] === '.';
            const fnName = m[2];
            const args = (m[3] ?? '').trim();
            if (fnName === '$any' || (!args && signalNames.has(fnName))) continue;
            // Match TemplateCallFinder: zero-arg receiver signal reads (e.g. `store.count()`, `res.value()`) are not flagged
            if (
              isReceiverCall &&
              !args &&
              (!EXPENSIVE_RECEIVER_METHODS.has(fnName) || NON_ZERO_ARG_ARRAY_METHODS.has(fnName))
            ) {
              continue;
            }
            pushFinding(
              {
                id: `ast-tpl-call-${runId}-${normPath}-${ln}-${fnName}`,
                runId,
                unitId,
                filePath: normPath,
                line: ln,
                side: 'RIGHT',
                category: tplMethodRule.category,
                severity: tplMethodRule.severity,
                source: 'ast-100',
                ruleId: tplMethodRule.id,
                ruleName: tplMethodRule.name,
                title: `Gọi method \`${fnName}(...)\` trực tiếp trong template HTML`,
                message: 'Gọi method trực tiếp trong template chạy lại ở mọi chu kỳ Change Detection.',
                suggestion: 'Chuyển sang `computed()` Signal hoặc Pure `@Pipe`.',
                codeSnippet: text.trim(),
                decision: 'pending',
                verified: true,
                confidence: 1.0,
              },
              tplMethodRule,
            );
          }
        }
      }
    }
  };

  for (const file of files) {
    if (file.status === 'deleted' || file.isNoise || file.isBinary) continue;

    const unitId = unitByFile.get(file.path) ?? file.path;
    const addedLines = getAddedLines(file);
    // Track new-side lines that immediately border deleted lines (to detect removing OnPush or takeUntilDestroyed)
    const hunkNewLines = new Set<number>();
    const deletedAnchorNewLines = new Set<number>();
    for (const h of file.hunks) {
      let lastNewLn = Math.max(1, h.newStart);
      for (const l of h.lines) {
        if (l.newLineNumber !== null) {
          lastNewLn = l.newLineNumber;
          hunkNewLines.add(l.newLineNumber);
        } else if (l.type === 'del') {
          deletedAnchorNewLines.add(lastNewLn);
          deletedAnchorNewLines.add(lastNewLn + 1);
        }
      }
    }
    const isRangeTouchedByAddOrDel = (startLn: number, endLn: number): boolean => {
      if (file.status === 'added') return true;
      for (let ln = startLn; ln <= endLn; ln++) {
        if (addedLines.has(ln) || deletedAnchorNewLines.has(ln)) return true;
      }
      return false;
    };

    const content = file.newContent;
    const contentLines = content ? content.split('\n') : undefined;
    // Normalize path consistently stripping leading `./` (fixes S2-C4-NEW-09)
    const normPath = file.path.replace(/\\/g, '/').replace(/^\.\//, '');

    // ------------------------------------------------------------------
    // 1. struct-scattered-constants
    // ------------------------------------------------------------------
    const scatteredRule = ruleApplies('struct-scattered-constants', normPath);
    if (scatteredRule && (file.status === 'added' || file.status === 'renamed')) {
      const dir = path.posix.dirname(normPath);
      const allowedConstDirs = dna.goldenPatterns.sharedConstantsDirs;
      const hasCustomPathOverride =
        Boolean(scatteredRule.allowedPaths?.length) ||
        Boolean(scatteredRule.disallowedPaths?.length);

      let violated = false;
      if (hasCustomPathOverride) {
        const hitsDisallowed =
          Boolean(scatteredRule.disallowedPaths?.length) &&
          matchesAnyPathPattern(normPath, scatteredRule.disallowedPaths);
        const outsideAllowed =
          Boolean(scatteredRule.allowedPaths?.length) &&
          !matchesAnyPathPattern(normPath, scatteredRule.allowedPaths);
        violated = hitsDisallowed || outsideAllowed;
      } else {
        // Check `components` segment (including when `dir` ends with `/components`) BEFORE allowing `constants?/` (S1-C4-25 / K1-P2-101)
        const baseName = path.posix.basename(normPath);
        const insideComponents = /(^|\/)components(\/|$)/i.test(dir);
        const isTopLevelSharedConstFile =
          /(^|\/)(shared|core|common)$/i.test(dir) && /^constants?\.ts$/i.test(baseName);
        const inSharedConst =
          !insideComponents &&
          (isTopLevelSharedConstFile ||
            /(^|\/)(shared|core|common)\/constants?(\/|$)/i.test(dir) ||
            /(^|\/)constants?(\/|$)/i.test(dir) ||
            allowedConstDirs.some((d) => dir === d || dir.startsWith(`${d}/`)));
        // Without such a folder in the repository there is no place it should have gone.
        violated = !inSharedConst && allowedConstDirs.length > 0;
      }

      if (violated) {
        const recDir =
          scatteredRule.allowedPaths?.[0]?.replace(/\/\*\*$/, '') ??
          allowedConstDirs[0] ??
          'src/app/shared/constants';
        const line = firstAddedLine(addedLines);
        pushFinding(
          {
            id: `ast-scattered-const-${runId}-${normPath}-${line}`,
            runId,
            unitId,
            filePath: normPath,
            line,
            side: 'RIGHT',
            category: scatteredRule.category,
            severity: scatteredRule.severity,
            source: 'ast-100',
            ruleId: scatteredRule.id,
            ruleName: scatteredRule.name,
            title: `File constant \`${path.posix.basename(normPath)}\` đặt sai thư mục chuẩn`,
            message: `File constant mới được tạo trong \`${dir}\` thay vì thư mục constants chuẩn của dự án (\`${recDir}\`). Tạo file constant rải rác trong thư mục component/feature dễ gây trùng lặp và khó tái sử dụng.`,
            suggestion: `Di chuyển file vào \`${recDir}/${path.posix.basename(normPath)}\` hoặc gộp vào file constant chung hiện có.`,
            codeSnippet: snippetAt(contentLines, line),
            decision: 'pending',
            verified: true,
            confidence: 1.0,
          },
          scatteredRule,
        );
      }
    }

    // ------------------------------------------------------------------
    // 2. struct-model-placement
    //    Respect allowedPaths/disallowedPaths overrides; flag components/ & pages/ for added/renamed
    //    or modified files adding exported interface/type/enum
    // ------------------------------------------------------------------
    const modelPlacementRule = ruleApplies('struct-model-placement', normPath);
    if (modelPlacementRule) {
      const hasCustomPathOverride =
        Boolean(modelPlacementRule.allowedPaths?.length) ||
        Boolean(modelPlacementRule.disallowedPaths?.length);

      const modelDir = path.posix.dirname(normPath);
      const alreadyInModelsOrTypes = /(^|\/)(models|types|interfaces|dtos)(\/|$)/i.test(modelDir);
      const pathViolated = hasCustomPathOverride
        ? (Boolean(modelPlacementRule.disallowedPaths?.length) &&
            matchesAnyPathPattern(normPath, modelPlacementRule.disallowedPaths)) ||
          (Boolean(modelPlacementRule.allowedPaths?.length) &&
            !matchesAnyPathPattern(normPath, modelPlacementRule.allowedPaths))
        : !alreadyInModelsOrTypes && /(^|\/)(components|pages)\//i.test(normPath);

      if (pathViolated) {
        let shouldFlag = file.status === 'added' || file.status === 'renamed';
        let flagLine = firstAddedLine(addedLines);
        if (!shouldFlag && content && normPath.endsWith('.ts')) {
          const sf = getOrParseSourceFile(normPath, content, sourceFileCache);
          for (const stmt of sf.statements) {
            if (
              (ts.isInterfaceDeclaration(stmt) ||
                ts.isTypeAliasDeclaration(stmt) ||
                ts.isEnumDeclaration(stmt) ||
                ts.isClassDeclaration(stmt)) &&
              ts.canHaveModifiers(stmt) &&
              ts.getModifiers(stmt)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
            ) {
              const ln = lineOfNode(sf, stmt);
              if (addedLines.has(ln)) {
                shouldFlag = true;
                flagLine = ln;
                break;
              }
            }
          }
        }
        if (shouldFlag) {
          const recDir =
            modelPlacementRule.allowedPaths?.[0]?.replace(/\/\*\*$/, '') ??
            dna.goldenPatterns.sharedModelsDirs[0] ??
            'src/app/shared/models';
          pushFinding(
            {
              id: `ast-model-placement-${runId}-${normPath}-${flagLine}`,
              runId,
              unitId,
              filePath: normPath,
              line: flagLine,
              side: 'RIGHT',
              category: modelPlacementRule.category,
              severity: modelPlacementRule.severity,
              source: 'ast-100',
              ruleId: modelPlacementRule.id,
              ruleName: modelPlacementRule.name,
              title: `File model \`${path.posix.basename(normPath)}\` nằm sai thư mục`,
              message: `File model/interface/DTO không nên đặt lẫn trong thư mục \`components/\` hoặc \`pages/\`. Hãy tách ra thư mục \`models/\` của feature hoặc \`${recDir}\`.`,
              suggestion: `Chuyển file sang thư mục \`models/\` tương ứng (ví dụ \`${recDir}\`).`,
              codeSnippet: snippetAt(contentLines, flagLine),
              decision: 'pending',
              verified: true,
              confidence: 1.0,
            },
            modelPlacementRule,
          );
        }
      }
    }

    // ------------------------------------------------------------------
    // TypeScript AST Rules
    // ------------------------------------------------------------------
    if (normPath.endsWith('.ts') && content) {
      const sf = getOrParseSourceFile(normPath, content, sourceFileCache);
      const componentAliases = getComponentDecoratorAliases(sf);
      const directiveAliases = getDirectiveDecoratorAliases(sf);
      const httpImportInfo = collectAngularHttpImports(sf);

      const crossFeatRule = ruleApplies('struct-cross-feature-import', normPath);
      const subscribeLeakRule = ruleApplies('ng-rxjs-subscribe-leak', normPath);
      const nestedSubRule = ruleApplies('ng-nested-subscribe', normPath);
      const missingOnPushRule = ruleApplies('ng-missing-onpush', normPath);
      const directHttpRule = ruleApplies('ng-component-direct-http', normPath);
      const anyRule = ruleApplies('ts-explicit-any-or-ignore', normPath);
      const consoleRule = ruleApplies('ts-console-log', normPath);
      const tsXssRule = ruleEnabledNotExcluded('ng-xss-innerhtml', normPath);

      const currentFeature = extractFeatureName(normPath);

      const checkCrossFeatureSpecifier = (
        spec: string,
        startLine: number,
        endLine: number = startLine,
        specLine: number = startLine,
      ): void => {
        if (!crossFeatRule || !currentFeature) return;
        // Skip shared/core/common alias imports (e.g. `@shared/features/flags/...`)
        if (/^@(?:shared|core|common)\//i.test(spec)) return;

        let anchorLine = startLine;
        if (file.status !== 'added') {
          let touchedLine: number | null = null;
          if (addedLines.has(specLine)) {
            touchedLine = specLine;
          } else if (addedLines.has(startLine)) {
            touchedLine = startLine;
          } else {
            for (let ln = startLine; ln <= endLine; ln++) {
              if (addedLines.has(ln)) {
                touchedLine = ln;
                break;
              }
            }
          }
          if (touchedLine === null) return;
          anchorLine = touchedLine;
        }

        let targetResolved: string | null = null;
        if (spec.startsWith('.')) {
          targetResolved = path.posix.normalize(path.posix.join(path.posix.dirname(normPath), spec));
        } else if (/^@features\//i.test(spec)) {
          targetResolved = spec.replace(/^@features\//i, 'src/app/features/');
        } else if (spec.includes('features/')) {
          targetResolved = spec;
        }

        if (targetResolved) {
          const targetFeature = extractFeatureName(targetResolved);
          if (targetFeature && targetFeature !== currentFeature) {
            const isPublicBarrel =
              /(?:^|\/)features\/[^/]+(\/(index|public-api)(\.[cm]?[jt]s)?)?$/i.test(targetResolved);
            if (!isPublicBarrel) {
              pushFinding(
                {
                  id: `ast-cross-feat-${runId}-${normPath}-${anchorLine}`,
                  runId,
                  unitId,
                  filePath: normPath,
                  line: anchorLine,
                  side: 'RIGHT',
                  category: crossFeatRule.category,
                  severity: crossFeatRule.severity,
                  source: 'ast-100',
                  ruleId: crossFeatRule.id,
                  ruleName: crossFeatRule.name,
                  title: `Import chéo nội bộ từ feature \`${targetFeature}\` vào \`${currentFeature}\``,
                  message: `Feature \`${currentFeature}\` đang import trực tiếp file nội bộ \`${spec}\` thuộc feature \`${targetFeature}\`. Điều này gây coupling chặt giữa các feature module.`,
                  suggestion: `Chuyển symbol dùng chung sang \`shared/\` hoặc export qua public API \`features/${targetFeature}/index.ts\`.`,
                  codeSnippet: snippetAt(contentLines, anchorLine),
                  decision: 'pending',
                  verified: true,
                  confidence: 1.0,
                },
                crossFeatRule,
              );
            }
          }
        }
      };

      // 3. struct-cross-feature-import (ImportDeclaration & ExportDeclaration — supports multi-line imports on modified files)
      if (crossFeatRule && currentFeature) {
        for (const stmt of sf.statements) {
          if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
            const stmtStart = lineOfNode(sf, stmt);
            const stmtEnd = sf.getLineAndCharacterOfPosition(stmt.getEnd()).line + 1;
            const specLn = lineOfNode(sf, stmt.moduleSpecifier);
            checkCrossFeatureSpecifier(stmt.moduleSpecifier.text, stmtStart, stmtEnd, specLn);
          } else if (
            ts.isExportDeclaration(stmt) &&
            stmt.moduleSpecifier &&
            ts.isStringLiteral(stmt.moduleSpecifier)
          ) {
            const stmtStart = lineOfNode(sf, stmt);
            const stmtEnd = sf.getLineAndCharacterOfPosition(stmt.getEnd()).line + 1;
            const specLn = lineOfNode(sf, stmt.moduleSpecifier);
            checkCrossFeatureSpecifier(stmt.moduleSpecifier.text, stmtStart, stmtEnd, specLn);
          }
        }
      }

      // Walk full TS AST for remaining TS rules
      const subscribeStack: ts.CallExpression[] = [];
      const anyFindingsByLine = new Map<number, Finding>();
      const tsXssReportedLines = new Set<number>();
      const inlineTemplates: Array<{ template: string; baseLineOffset: number }> = [];

      const emitDirectHttpFinding = (line: number, detailMsg: string): void => {
        if (!directHttpRule) return;
        if (file.status !== 'added' && !addedLines.has(line)) return;
        pushFinding(
          {
            id: `ast-comp-http-${runId}-${normPath}-${line}`,
            runId,
            unitId,
            filePath: normPath,
            line,
            side: 'RIGHT',
            category: directHttpRule.category,
            severity: directHttpRule.severity,
            source: 'ast-100',
            ruleId: directHttpRule.id,
            ruleName: directHttpRule.name,
            title: 'Component inject trực tiếp HttpClient',
            message: detailMsg,
            suggestion:
              'Tạo hoặc tái sử dụng một `@Injectable()` Service để gọi API, sau đó inject Service đó vào Component.',
            codeSnippet: snippetAt(contentLines, line),
            decision: 'pending',
            verified: true,
            confidence: 1.0,
          },
          directHttpRule,
        );
      };

      const visitTs = (node: ts.Node): void => {
        // Dynamic import('...') cross-feature check (S1-C4-24)
        if (
          crossFeatRule &&
          currentFeature &&
          ts.isCallExpression(node) &&
          node.expression.kind === ts.SyntaxKind.ImportKeyword &&
          node.arguments[0] &&
          ts.isStringLiteral(node.arguments[0])
        ) {
          const callStart = lineOfNode(sf, node);
          const callEnd = sf.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
          checkCrossFeatureSpecifier(
            node.arguments[0].text,
            callStart,
            callEnd,
            lineOfNode(sf, node.arguments[0]),
          );
        }

        // @Component checks: ng-missing-onpush, ng-component-direct-http, inline template
        if (ts.isClassDeclaration(node) && hasComponentDecorator(node, sf, componentAliases)) {
          const decs = ts.getDecorators(node) ?? [];
          for (const dec of decs) {
            if (!isComponentDecorator(dec, sf, componentAliases) || !ts.isCallExpression(dec.expression)) {
              continue;
            }
            const decLine = lineOfNode(sf, dec);
            const decEndLine = sf.getLineAndCharacterOfPosition(dec.getEnd()).line + 1;
            const arg = dec.expression.arguments[0];
            if (arg && ts.isObjectLiteralExpression(arg)) {
              // Capture inline `template: '...'` / `template: \`...\`` for HTML rules (S1-C4-08)
              const tplProp = arg.properties.find(
                (p) =>
                  ts.isPropertyAssignment(p) &&
                  p.name.getText(sf).replace(/^['"]|['"]$/g, '') === 'template',
              );
              if (tplProp && ts.isPropertyAssignment(tplProp)) {
                const tplInit = unwrapTsExpression(tplProp.initializer);
                if (ts.isNoSubstitutionTemplateLiteral(tplInit) || ts.isStringLiteral(tplInit)) {
                  const tplStartLine = sf.getLineAndCharacterOfPosition(tplInit.getStart(sf)).line + 1;
                  inlineTemplates.push({
                    template: tplInit.text,
                    baseLineOffset: tplStartLine - 1,
                  });
                }
              }

              if (missingOnPushRule) {
                const cdProp = arg.properties.find(
                  (p) =>
                    (ts.isPropertyAssignment(p) &&
                      p.name.getText(sf).replace(/^['"]|['"]$/g, '') === 'changeDetection') ||
                    (ts.isShorthandPropertyAssignment(p) && p.name.text === 'changeDetection'),
                );

                let hasOnPush = false;
                if (cdProp) {
                  if (ts.isPropertyAssignment(cdProp)) {
                    hasOnPush = isOnPushExpression(cdProp.initializer);
                  } else if (ts.isShorthandPropertyAssignment(cdProp)) {
                    const localInit = resolveFileLocalVarInitializer(sf, 'changeDetection');
                    hasOnPush = localInit ? isOnPushExpression(localInit) : true;
                  }
                } else {
                  // Check spread metadata `@Component({ ...BASE_META })` if local object declares `OnPush`
                  for (const prop of arg.properties) {
                    if (ts.isSpreadAssignment(prop) && ts.isIdentifier(prop.expression)) {
                      const spreadInit = resolveFileLocalVarInitializer(sf, prop.expression.text);
                      if (spreadInit) {
                        const unwrappedSpread = unwrapTsExpression(spreadInit);
                        if (ts.isObjectLiteralExpression(unwrappedSpread)) {
                          const spreadCd = unwrappedSpread.properties.find(
                            (sp) =>
                              ts.isPropertyAssignment(sp) &&
                              sp.name.getText(sf).replace(/^['"]|['"]$/g, '') === 'changeDetection' &&
                              isOnPushExpression(sp.initializer),
                          );
                          if (spreadCd) {
                            hasOnPush = true;
                            break;
                          }
                        }
                      }
                    }
                  }
                }

                if (!hasOnPush && isRangeTouchedByAddOrDel(decLine, decEndLine)) {
                  const githubSuggestion = buildOnPushGithubSuggestion(
                    sf,
                    dec,
                    arg,
                    contentLines,
                    cdProp,
                  );
                  const needsImportNote = !hasChangeDetectionStrategyImport(sf);
                  const cdPropLine = cdProp ? lineOfNode(sf, cdProp) : decLine;
                  const reportLine =
                    cdProp && (file.status === 'added' || addedLines.has(cdPropLine) || hunkNewLines.has(cdPropLine))
                      ? cdPropLine
                      : decLine;

                  pushFinding(
                    {
                      id: `ast-onpush-${runId}-${normPath}-${reportLine}`,
                      runId,
                      unitId,
                      filePath: normPath,
                      line: reportLine,
                      side: 'RIGHT',
                      category: missingOnPushRule.category,
                      severity: missingOnPushRule.severity,
                      source: 'ast-100',
                      ruleId: missingOnPushRule.id,
                      ruleName: missingOnPushRule.name,
                      title: `Component \`${node.name?.text ?? ''}\` thiếu ChangeDetectionStrategy.OnPush`,
                      message:
                        'Component không khai báo `changeDetection: ChangeDetectionStrategy.OnPush`, nên Angular kiểm tra template này ở mọi chu kỳ Change Detection.',
                      suggestion: needsImportNote
                        ? 'Import `ChangeDetectionStrategy` (không dùng `import type`) từ `@angular/core` và cấu hình `changeDetection: ChangeDetectionStrategy.OnPush` trong `@Component({ ... })`.'
                        : cdProp
                          ? 'Đổi `changeDetection` thành `ChangeDetectionStrategy.OnPush`.'
                          : 'Thêm `changeDetection: ChangeDetectionStrategy.OnPush` vào `@Component({ ... })`.',
                      codeSnippet: snippetAt(contentLines, reportLine),
                      ...(githubSuggestion ? { githubSuggestion } : {}),
                      decision: 'pending',
                      verified: true,
                      confidence: 1.0,
                    },
                    missingOnPushRule,
                  );
                }
              }
            }
          }

          // Check direct HttpClient in constructor parameters (types, aliases, namespaces, unions, `@Inject(HttpClient)`)
          if (directHttpRule) {
            for (const member of node.members) {
              if (ts.isConstructorDeclaration(member)) {
                for (const p of member.parameters) {
                  let injectsHttp = isAngularHttpClientTypeNode(p.type, httpImportInfo);
                  if (!injectsHttp && ts.canHaveDecorators(p)) {
                    const paramDecs = ts.getDecorators(p) ?? [];
                    for (const pd of paramDecs) {
                      if (!ts.isCallExpression(pd.expression)) continue;
                      const decCallee = unwrapTsExpression(pd.expression.expression);
                      const isInjectDec =
                        (ts.isIdentifier(decCallee) && httpImportInfo.injectDecoratorAliases.has(decCallee.text)) ||
                        (ts.isPropertyAccessExpression(decCallee) &&
                          ts.isIdentifier(decCallee.expression) &&
                          httpImportInfo.coreNamespaces.has(decCallee.expression.text) &&
                          decCallee.name.text === 'Inject');
                      if (
                        isInjectDec &&
                        isAngularHttpClientTokenExpr(pd.expression.arguments[0], httpImportInfo)
                      ) {
                        injectsHttp = true;
                        break;
                      }
                    }
                  }
                  if (injectsHttp) {
                    emitDirectHttpFinding(
                      lineOfNode(sf, p),
                      'Component vi phạm phân tầng kiến trúc khi inject trực tiếp `HttpClient` thay vì gọi qua Service hoặc Facade.',
                    );
                  }
                }
              }
            }
          }
        }

        // Direct DOM innerHTML / outerHTML assignment in TypeScript (`=`, `+=`, `el['innerHTML'] =`)
        if (
          tsXssRule &&
          ts.isBinaryExpression(node) &&
          (node.operatorToken.kind === ts.SyntaxKind.EqualsToken ||
            node.operatorToken.kind === ts.SyntaxKind.PlusEqualsToken)
        ) {
          let domSinkProp: string | null = null;
          if (
            ts.isPropertyAccessExpression(node.left) &&
            (node.left.name.text === 'innerHTML' || node.left.name.text === 'outerHTML')
          ) {
            domSinkProp = node.left.name.text;
          } else if (ts.isElementAccessExpression(node.left) && node.left.argumentExpression) {
            const keyExpr = unwrapTsExpression(node.left.argumentExpression);
            if (
              (ts.isStringLiteral(keyExpr) || ts.isNoSubstitutionTemplateLiteral(keyExpr)) &&
              (keyExpr.text === 'innerHTML' || keyExpr.text === 'outerHTML')
            ) {
              domSinkProp = keyExpr.text;
            }
          }

          if (domSinkProp) {
            const rhs = unwrapTsExpression(node.right);
            const scopeNode = findEnclosingFunctionLike(node);
            const enclosingCls = findEnclosingClass(node);
            if (!isSanitizedTsValue(rhs, scopeNode, sf, 0, 'html', enclosingCls)) {
              const line = lineOfNode(sf, node);
              if (addedLines.has(line)) {
                tsXssReportedLines.add(line);
                const opStr = node.operatorToken.kind === ts.SyntaxKind.PlusEqualsToken ? '+=' : '=';
                pushFinding(
                  {
                    id: `ast-xss-dom-${runId}-${normPath}-${line}`,
                    runId,
                    unitId,
                    filePath: normPath,
                    line,
                    side: 'RIGHT',
                    category: tsXssRule.category,
                    severity: tsXssRule.severity,
                    source: 'ast-100',
                    ruleId: tsXssRule.id,
                    ruleName: tsXssRule.name,
                    title: `Gán trực tiếp \`.${domSinkProp} ${opStr}\` có nguy cơ XSS`,
                    message: `Gán giá trị động vào \`.${domSinkProp}\` bỏ qua Angular template sanitizer và có thể gây lỗ hổng XSS.`,
                    suggestion: 'Dùng `textContent` hoặc template binding an toàn thay vì gán `.innerHTML`/`.outerHTML` trực tiếp.',
                    codeSnippet: snippetAt(contentLines, line),
                    decision: 'pending',
                    verified: true,
                    confidence: 1.0,
                  },
                  tsXssRule,
                );
              }
            }
          }
        }

        // CallExpression checks: inject(HttpClient), bypassSecurityTrust*, DOM XSS sinks, .subscribe(), console.log()
        if (ts.isCallExpression(node)) {
          // XSS sinks in TypeScript
          if (tsXssRule && ts.isPropertyAccessExpression(node.expression)) {
            const method = node.expression.name.text;
            const scopeNode = findEnclosingFunctionLike(node);
            const enclosingCls = findEnclosingClass(node);

            // 1. DomSanitizer.bypassSecurityTrustHtml / Script / Style / Url / ResourceUrl
            //    Exempt static string/SVG literals and values sanitized for the MATCHING SecurityContext
            //    (DOMPurify only sanitizes HTML — NEVER Url / Script / Style / ResourceUrl!).
            if (/^bypassSecurityTrust(Html|Script|Style|Url|ResourceUrl)$/.test(method)) {
              const firstArg = node.arguments[0];
              const expectedCtx = bypassMethodToXssContext(method);
              const isSafeArg = firstArg
                ? isSanitizedTsValue(firstArg, scopeNode, sf, 0, expectedCtx, enclosingCls)
                : false;
              if (!isSafeArg) {
                const line = lineOfNode(sf, node);
                if (addedLines.has(line)) {
                  tsXssReportedLines.add(line);
                  pushFinding(
                    {
                      id: `ast-xss-bypass-${runId}-${normPath}-${line}`,
                      runId,
                      unitId,
                      filePath: normPath,
                      line,
                      side: 'RIGHT',
                      category: tsXssRule.category,
                      severity: tsXssRule.severity,
                      source: 'ast-100',
                      ruleId: tsXssRule.id,
                      ruleName: tsXssRule.name,
                      title: `Gọi \`${method}()\` tắt Angular XSS Sanitizer`,
                      message: `Lời gọi \`${method}()\` vô hiệu hóa hoàn toàn cơ chế bảo vệ XSS tích hợp của Angular. Nếu đầu vào không được làm sạch đúng ngữ cảnh (${expectedCtx.toUpperCase()}), sẽ dẫn đến XSS nghiêm trọng.`,
                      suggestion:
                        expectedCtx === 'html'
                          ? 'Loại bỏ `bypassSecurityTrustHtml` hoặc chỉ truyền HTML đã được sanitize tường minh qua `DOMPurify.sanitize(...)`.'
                          : `Loại bỏ \`${method}()\` hoặc kiểm duyệt/whitelist chặt chẽ đầu vào đúng ngữ cảnh \`${expectedCtx}\` (lưu ý: \`DOMPurify.sanitize()\` chỉ làm sạch HTML, KHÔNG bảo vệ cho Script/URL).`,
                      codeSnippet: snippetAt(contentLines, line),
                      decision: 'pending',
                      verified: true,
                      confidence: 1.0,
                    },
                    tsXssRule,
                  );
                }
              }
            }

            // 2. DomSanitizer.sanitize(SecurityContext.NONE, untrusted) — performs ZERO sanitization!
            if (method === 'sanitize' && node.arguments.length >= 2) {
              const secCtx = extractAngularSecurityContext(node.arguments[0], sf);
              const valArg = node.arguments[1];
              if (secCtx === 'none' && valArg && !isStaticStringTsExpr(valArg)) {
                const line = lineOfNode(sf, node);
                if (addedLines.has(line) && !tsXssReportedLines.has(line)) {
                  tsXssReportedLines.add(line);
                  pushFinding(
                    {
                      id: `ast-xss-secnone-${runId}-${normPath}-${line}`,
                      runId,
                      unitId,
                      filePath: normPath,
                      line,
                      side: 'RIGHT',
                      category: tsXssRule.category,
                      severity: tsXssRule.severity,
                      source: 'ast-100',
                      ruleId: tsXssRule.id,
                      ruleName: tsXssRule.name,
                      title: 'Gọi `DomSanitizer.sanitize(SecurityContext.NONE, ...)` không thực hiện sanitize',
                      message:
                        'Theo tài liệu chính thức của Angular (`angular.dev/guide/security`), `SecurityContext.NONE` không thực hiện bất kỳ bước làm sạch XSS nào và trả về nguyên chuỗi đầu vào chưa an toàn.',
                      suggestion:
                        'Thay `SecurityContext.NONE` bằng ngữ cảnh bảo mật phù hợp (`SecurityContext.HTML`, `URL`, `STYLE`, `RESOURCE_URL`) hoặc sanitize bằng `DOMPurify.sanitize(...)`.',
                      codeSnippet: snippetAt(contentLines, line),
                      decision: 'pending',
                      verified: true,
                      confidence: 1.0,
                    },
                    tsXssRule,
                  );
                }
              }
            }

            // 3. element.insertAdjacentHTML(position, html)
            if (method === 'insertAdjacentHTML' && node.arguments.length >= 2) {
              const htmlArg = node.arguments[1];
              if (!isSanitizedTsValue(htmlArg, scopeNode, sf, 0, 'html', enclosingCls)) {
                const line = lineOfNode(sf, node);
                if (addedLines.has(line)) {
                  tsXssReportedLines.add(line);
                  pushFinding(
                    {
                      id: `ast-xss-adjacent-${runId}-${normPath}-${line}`,
                      runId,
                      unitId,
                      filePath: normPath,
                      line,
                      side: 'RIGHT',
                      category: tsXssRule.category,
                      severity: tsXssRule.severity,
                      source: 'ast-100',
                      ruleId: tsXssRule.id,
                      ruleName: tsXssRule.name,
                      title: 'Gọi `insertAdjacentHTML()` với HTML động có nguy cơ XSS',
                      message:
                        'Chèn chuỗi HTML động qua `insertAdjacentHTML()` bỏ qua Angular sanitizer và có thể dẫn đến DOM-based XSS.',
                      suggestion: 'Dùng `insertAdjacentText()` hoặc sanitize HTML bằng `DOMPurify.sanitize(...)` trước khi chèn.',
                      codeSnippet: snippetAt(contentLines, line),
                      decision: 'pending',
                      verified: true,
                      confidence: 1.0,
                    },
                    tsXssRule,
                  );
                }
              }
            }

            // 4. renderer.setProperty(el, 'innerHTML' | 'outerHTML', html)
            if (method === 'setProperty' && node.arguments.length >= 3) {
              const propArg = unwrapTsExpression(node.arguments[1]);
              if (
                (ts.isStringLiteral(propArg) || ts.isNoSubstitutionTemplateLiteral(propArg)) &&
                (propArg.text === 'innerHTML' || propArg.text === 'outerHTML')
              ) {
                const valArg = node.arguments[2];
                if (!isSanitizedTsValue(valArg, scopeNode, sf, 0, 'html', enclosingCls)) {
                  const line = lineOfNode(sf, node);
                  if (addedLines.has(line)) {
                    tsXssReportedLines.add(line);
                    pushFinding(
                      {
                        id: `ast-xss-renderer-${runId}-${normPath}-${line}`,
                        runId,
                        unitId,
                        filePath: normPath,
                        line,
                        side: 'RIGHT',
                        category: tsXssRule.category,
                        severity: tsXssRule.severity,
                        source: 'ast-100',
                        ruleId: tsXssRule.id,
                        ruleName: tsXssRule.name,
                        title: `Gọi \`setProperty(el, '${propArg.text}', ...)\` bỏ qua Angular XSS Sanitizer`,
                        message: `Gán động \`${propArg.text}\` qua \`Renderer2.setProperty()\` bỏ qua template sanitizer và có thể gây XSS.`,
                        suggestion: 'Dùng `textContent` hoặc làm sạch HTML bằng `DOMPurify.sanitize(...)` trước khi gán.',
                        codeSnippet: snippetAt(contentLines, line),
                        decision: 'pending',
                        verified: true,
                        confidence: 1.0,
                      },
                      tsXssRule,
                    );
                  }
                }
              }
            }

            // 5. document.write(...) / document.writeln(...)
            if (
              (method === 'write' || method === 'writeln') &&
              /(?:^|\.)_?document$/i.test(node.expression.expression.getText(sf).trim()) &&
              node.arguments.length >= 1
            ) {
              const arg0 = node.arguments[0];
              if (!isSanitizedTsValue(arg0, scopeNode, sf, 0, 'html', enclosingCls)) {
                const line = lineOfNode(sf, node);
                if (addedLines.has(line)) {
                  tsXssReportedLines.add(line);
                  pushFinding(
                    {
                      id: `ast-xss-docwrite-${runId}-${normPath}-${line}`,
                      runId,
                      unitId,
                      filePath: normPath,
                      line,
                      side: 'RIGHT',
                      category: tsXssRule.category,
                      severity: tsXssRule.severity,
                      source: 'ast-100',
                      ruleId: tsXssRule.id,
                      ruleName: tsXssRule.name,
                      title: `Gọi \`document.${method}()\` có nguy cơ XSS`,
                      message: `Lời gọi \`document.${method}()\` với dữ liệu động có nguy cơ XSS nghiêm trọng và làm hỏng luồng render DOM.`,
                      suggestion: 'Loại bỏ `document.write()` và sử dụng Angular template binding an toàn.',
                      codeSnippet: snippetAt(contentLines, line),
                      decision: 'pending',
                      verified: true,
                      confidence: 1.0,
                    },
                    tsXssRule,
                  );
                }
              }
            }
          }

          // ng-component-direct-http via `inject(HttpClient)`, `ngCore.inject(ngHttp.HttpClient)`, `this.injector.get(HttpClient)`
          if (directHttpRule) {
            const isDirectInjectCall =
              isAngularInjectCallExpr(node.expression, httpImportInfo) &&
              isAngularHttpClientTokenExpr(node.arguments[0], httpImportInfo);
            const isInjectorGetCall =
              ts.isPropertyAccessExpression(node.expression) &&
              node.expression.name.text === 'get' &&
              /(?:^|\.)_?injector$/i.test(node.expression.expression.getText(sf).trim()) &&
              isAngularHttpClientTokenExpr(node.arguments[0], httpImportInfo);

            if (isDirectInjectCall || isInjectorGetCall) {
              const enclosingCls = findEnclosingClass(node);
              if (enclosingCls && hasComponentDecorator(enclosingCls, sf, componentAliases)) {
                emitDirectHttpFinding(
                  lineOfNode(sf, node),
                  'Component đang inject `HttpClient` trực tiếp, vi phạm phân tầng kiến trúc Angular.',
                );
              }
            }
          }

          // .subscribe(...) checks
          if (
            ts.isPropertyAccessExpression(node.expression) &&
            node.expression.name.text === 'subscribe'
          ) {
            const subLine = lineOfNode(sf, node.expression.name);
            const chainStartLine = lineOfNode(sf, node.expression);

            // ng-nested-subscribe
            if (nestedSubRule && subscribeStack.length > 0 && addedLines.has(subLine)) {
              const outerSub = subscribeStack[subscribeStack.length - 1];
              const outerCls = findEnclosingClass(outerSub);
              const outerKind = classifyObservableStream(outerSub, sf, outerCls, dna);
              const repeating =
                outerKind === 'infinite' || outerKind === 'component-owned' || outerKind === 'route';
              const nestedTarget = extractSubscriptionTarget(node);
              const nestedIsManaged =
                hasSafeUnsubscribePipe(node, sf, outerCls, normPath, resolveBaseClass, subclassesByBaseName) ||
                (nestedTarget !== null &&
                  outerCls !== undefined &&
                  classHasUnsubscribeForTargetInNgOnDestroy(
                    outerCls, nestedTarget, sf, normPath, resolveBaseClass, false, 0, subclassesByBaseName,
                  ));
              // An outer stream that answers once cannot race or pile up a cancelled inner stream.
              const isHarmless = !repeating && nestedIsManaged;
              const nestedSeverity: Finding['severity'] =
                repeating && nestedSubRule.severity === 'medium'
                  ? 'high'
                  : nestedSubRule.severity;
              if (!isHarmless) pushFinding(
                {
                  id: `ast-nested-sub-${runId}-${normPath}-${subLine}`,
                  runId,
                  unitId,
                  filePath: normPath,
                  line: subLine,
                  side: 'RIGHT',
                  category: nestedSubRule.category,
                  severity: nestedSeverity,
                  source: 'ast-100',
                  ruleId: nestedSubRule.id,
                  ruleName: nestedSubRule.name,
                  title: 'Nested .subscribe() bên trong callback của .subscribe()',
                  message:
                    repeating
                      ? 'Lồng `.subscribe()` bên trong stream liên tục gây race condition và tích lũy subscription rò rỉ sau mỗi lần outer stream phát giá trị.'
                      : 'Hai `.subscribe()` lồng nhau vẫn chạy đúng khi stream ngoài chỉ phát một lần, nhưng tách rời xử lý lỗi và hủy stream.',
                  ...(repeating ? {} : { advisory: true }),
                  suggestion:
                    'Làm phẳng bằng RxJS higher-order operator như `switchMap`, `concatMap`, `exhaustMap` hoặc `mergeMap` trong `.pipe(...)` (kết hợp `filter(Boolean)` nếu cần chặn kết quả hủy confirm).',
                  codeSnippet: snippetAt(contentLines, subLine),
                  decision: 'pending',
                  verified: true,
                  confidence: 1.0,
                },
                nestedSubRule,
              );
            }

            // ng-rxjs-subscribe-leak:
            // 1. Only inspect inside @Component/@Directive (or *.component.ts/*.directive.ts) so Angular 19 suffix-less components are caught without FP on services!
            // 2. On modified files, only trigger if the `.pipe(...).subscribe` header chain itself (`chainStartLine..subLine`)
            //    is touched AND anchor strictly inside the diff hunk (never emit a line outside the diff hunk!).
            if (subscribeLeakRule) {
              const enclosingCls = findEnclosingClass(node);
              const isCompOrDirFile = /\.(component|directive)\.ts$/i.test(normPath);
              const isCompOrDirClass =
                enclosingCls !== undefined &&
                (hasComponentDecorator(enclosingCls, sf, componentAliases) ||
                  hasDirectiveDecorator(enclosingCls, sf, directiveAliases));
              const isInjectableOnly =
                enclosingCls !== undefined && !isCompOrDirClass && hasInjectableDecorator(enclosingCls);
              const inComponentOrDirectiveScope =
                isCompOrDirClass || (isCompOrDirFile && !isInjectableOnly);

              if (inComponentOrDirectiveScope) {
                let leakAnchorLine: number | null = null;
                if (file.status === 'added') {
                  leakAnchorLine = subLine;
                } else if (
                  addedLines.has(subLine) ||
                  (deletedAnchorNewLines.has(subLine) && hunkNewLines.has(subLine))
                ) {
                  leakAnchorLine = subLine;
                } else {
                  for (let ln = chainStartLine; ln <= subLine; ln++) {
                    if (addedLines.has(ln) || (deletedAnchorNewLines.has(ln) && hunkNewLines.has(ln))) {
                      leakAnchorLine = ln;
                      break;
                    }
                  }
                }

                if (leakAnchorLine !== null) {
                  const finiteObs = isKnownFiniteObservable(node, sf, enclosingCls);
                  const safePipe = hasSafeUnsubscribePipe(
                    node,
                    sf,
                    enclosingCls,
                    normPath,
                    resolveBaseClass,
                    subclassesByBaseName,
                  );
                  const safeHelperMethod =
                    !finiteObs &&
                    !safePipe &&
                    isHelperMethodCallSafeOrFinite(
                      node.expression.expression,
                      findEnclosingFunctionLike(node),
                      sf,
                      enclosingCls,
                      normPath,
                      resolveBaseClass,
                      subclassesByBaseName,
                    );
                  const subTarget = extractSubscriptionTarget(node);
                  const safeNgOnDestroy =
                    subTarget !== null &&
                    ((enclosingCls !== undefined &&
                      classHasUnsubscribeForTargetInNgOnDestroy(
                        enclosingCls,
                        subTarget,
                        sf,
                        normPath,
                        resolveBaseClass,
                        false,
                        0,
                        subclassesByBaseName,
                      )) ||
                      isOwnerMemberTargetCleanedUp(
                        node,
                        subTarget,
                        enclosingCls,
                        sf,
                        normPath,
                        componentAliases,
                        directiveAliases,
                        resolveBaseClass,
                        subclassesByBaseName,
                      ));
                  const safeDestroyRef = isCleanedUpByDestroyRefOnDestroy(
                    node,
                    subTarget,
                    enclosingCls,
                    sf,
                  );
                  const safeEffectCleanup = isCleanedUpByEffectOnCleanup(node, subTarget);

                  if (
                    !finiteObs &&
                    !safePipe &&
                    !safeHelperMethod &&
                    !safeNgOnDestroy &&
                    !safeDestroyRef &&
                    !safeEffectCleanup
                  ) {
                    const streamKind = classifyObservableStream(node, sf, enclosingCls, dna);
                    const preferDestroySubject = shouldPreferTakeUntilDestroySubject(
                      enclosingCls,
                      sf,
                      dna,
                    );
                    const isLikelyOneShot = streamKind === 'likely-oneshot';
                    const isOwned = streamKind === 'component-owned';
                    // Only a stream known to keep emitting can be called a leak.
                    const isProvenLeak = streamKind === 'infinite';
                    const effectiveSeverity: Finding['severity'] =
                      !isProvenLeak &&
                      (subscribeLeakRule.severity === 'critical' ||
                        subscribeLeakRule.severity === 'high')
                        ? 'medium'
                        : subscribeLeakRule.severity;

                    const leakSuggestion = preferDestroySubject
                      ? 'Bổ sung `.pipe(takeUntil(this.destroy$))` (phát `this.destroy$.next(); this.destroy$.complete()` trong `ngOnDestroy()`) hoặc dùng `async` pipe.'
                      : 'Bổ sung `.pipe(takeUntilDestroyed(this.destroyRef))` (hoặc `async` pipe / `toSignal()`) trước `.subscribe()`.';

                    pushFinding(
                      {
                        id: `ast-sub-leak-${runId}-${normPath}-${leakAnchorLine}`,
                        runId,
                        unitId,
                        filePath: normPath,
                        line: leakAnchorLine,
                        side: 'RIGHT',
                        category: subscribeLeakRule.category,
                        severity: effectiveSeverity,
                        source: 'ast-100',
                        ruleId: subscribeLeakRule.id,
                        ruleName: subscribeLeakRule.name,
                        title: isOwned
                          ? 'RxJS .subscribe() vào Subject nội bộ nên gắn hủy theo vòng đời component'
                          : isLikelyOneShot
                          ? 'RxJS .subscribe() gọi service nên gắn hủy theo vòng đời component'
                          : !isProvenLeak
                          ? 'RxJS .subscribe() chưa rõ có tự kết thúc hay không'
                          : 'RxJS .subscribe() không có cơ chế hủy subscription (Memory Leak)',
                        message: isOwned
                          ? 'Nguồn phát này do chính component tạo và không được truyền ra ngoài, nên subscription được thu hồi cùng component và không gây memory leak. Callback vẫn có thể chạy sau khi component destroy nếu một tác vụ bất đồng bộ còn cập nhật nguồn này.'
                          : isLikelyOneShot
                          ? 'Lời gọi `.subscribe()` trên observable từ service (thường là one-shot HTTP) không gắn cơ chế hủy theo vòng đời component. Tuy ít gây memory leak vô hạn, callback vẫn có thể chạy sau khi component destroy (lỗi state hoặc rò rỉ tài nguyên như Blob URL). Lưu ý: nếu đây là mutation cần hoàn tất phía server dù user rời trang, cân nhắc tách sang service.'
                          : streamKind === 'route'
                          ? 'Angular thu hồi `ActivatedRoute` cùng component được route tới, nên đây không phải memory leak. Chỉ cần chú ý nếu đoạn này có thể chạy nhiều lần, vì mỗi lần sẽ thêm một subscription.'
                          : !isProvenLeak
                          ? 'Không xác định được observable này có tự `complete` hay không. Nếu nó phát liên tục thì cần hủy khi component bị destroy; nếu chỉ phát một lần thì có thể bỏ qua.'
                          : 'Lời gọi `.subscribe()` trong Component/Directive không đi kèm `takeUntilDestroyed()`, `takeUntil()`, `first()`, `take(1)` hoặc hủy subscription trong `ngOnDestroy()`.',
                        suggestion: leakSuggestion,
                        ...(isProvenLeak ? {} : { advisory: true }),
                        codeSnippet: snippetAt(contentLines, leakAnchorLine),
                        decision: 'pending',
                        verified: true,
                        confidence: 1.0,
                      },
                      subscribeLeakRule,
                    );
                  }
                }
              }
            }

            // IMPORTANT (K1-P1-09 / K1-P2-09): Visit receiver (`node.expression`) BEFORE pushing
            // onto `subscribeStack`, and ONLY keep `subscribeStack` active while visiting `node.arguments`!
            // That prevents false positives on `new Observable(sub => source$.subscribe(sub)).subscribe()`.
            visitTs(node.expression);
            if (node.typeArguments) {
              for (const ta of node.typeArguments) visitTs(ta);
            }
            subscribeStack.push(node);
            for (const arg of node.arguments) {
              visitTs(arg);
            }
            subscribeStack.pop();
            return;
          }

          // ts-console-log (`console.log/debug`, `window.console.log/debug`, `globalThis.console.log/debug`, `console['log']`)
          if (consoleRule) {
            let consoleMethod: string | null = null;
            let usesBareConsole = false;

            if (ts.isPropertyAccessExpression(node.expression)) {
              const mName = node.expression.name.text;
              if (mName === 'log' || mName === 'debug') {
                const recvText = node.expression.expression.getText(sf).trim();
                if (recvText === 'console') {
                  consoleMethod = mName;
                  usesBareConsole = true;
                } else if (recvText === 'window.console' || recvText === 'globalThis.console') {
                  consoleMethod = mName;
                }
              }
            } else if (
              ts.isElementAccessExpression(node.expression) &&
              node.expression.argumentExpression
            ) {
              const keyExpr = unwrapTsExpression(node.expression.argumentExpression);
              if (
                (ts.isStringLiteral(keyExpr) || ts.isNoSubstitutionTemplateLiteral(keyExpr)) &&
                (keyExpr.text === 'log' || keyExpr.text === 'debug')
              ) {
                const recvText = node.expression.expression.getText(sf).trim();
                if (recvText === 'console') {
                  consoleMethod = keyExpr.text;
                  usesBareConsole = true;
                } else if (recvText === 'window.console' || recvText === 'globalThis.console') {
                  consoleMethod = keyExpr.text;
                }
              }
            }

            if (consoleMethod && (!usesBareConsole || !isIdentifierShadowed(node, 'console'))) {
              const line = lineOfNode(sf, node);
              if (addedLines.has(line)) {
                const githubSuggestion = buildDeleteLineGithubSuggestion(sf, node, contentLines, line);
                pushFinding(
                  {
                    id: `ast-console-${runId}-${normPath}-${line}`,
                    runId,
                    unitId,
                    filePath: normPath,
                    line,
                    side: 'RIGHT',
                    category: consoleRule.category,
                    severity: consoleRule.severity,
                    source: 'ast-100',
                    ruleId: consoleRule.id,
                    ruleName: consoleRule.name,
                    title: `Còn sót \`console.${consoleMethod}()\` trong code`,
                    message: 'Câu lệnh debug `console.log` / `console.debug` cần được xóa trước khi merge PR.',
                    suggestion: 'Xóa dòng debug này hoặc dùng LoggerService của dự án nếu cần ghi log.',
                    codeSnippet: snippetAt(contentLines, line),
                    ...(githubSuggestion ? { githubSuggestion } : {}),
                    decision: 'pending',
                    verified: true,
                    confidence: 1.0,
                  },
                  consoleRule,
                );
              }
            }
          }
        }

        // DebuggerStatement -> ts-console-log
        if (consoleRule && ts.isDebuggerStatement(node)) {
          const line = lineOfNode(sf, node);
          if (addedLines.has(line)) {
            const githubSuggestion = buildDeleteLineGithubSuggestion(sf, node, contentLines, line);
            pushFinding(
              {
                id: `ast-debugger-${runId}-${normPath}-${line}`,
                runId,
                unitId,
                filePath: normPath,
                line,
                side: 'RIGHT',
                category: consoleRule.category,
                severity: consoleRule.severity,
                source: 'ast-100',
                ruleId: consoleRule.id,
                ruleName: consoleRule.name,
                title: 'Còn sót câu lệnh `debugger` trong code',
                message: 'Câu lệnh `debugger` sẽ tạm dừng thực thi trên trình duyệt người dùng khi mở DevTools.',
                suggestion: 'Xóa câu lệnh `debugger` này trước khi merge.',
                codeSnippet: snippetAt(contentLines, line),
                ...(githubSuggestion ? { githubSuggestion } : {}),
                decision: 'pending',
                verified: true,
                confidence: 1.0,
              },
              consoleRule,
            );
          }
        }

        // ts-explicit-any-or-ignore: AnyKeyword (catches `: any`, `as any`, `<any>`, `any[]`)
        // Exempt:
        // 1. Conditional utility type constraints (`T extends (...args: any[]) => infer R`)
        // 2. TypeScript Mixin constructor types (`abstract new (...args: any[]) => T` / `new (...args: any[]) => T`, required by TS2545)
        // 3. Generic function/constructor constraints (`<T extends (...args: any[]) => unknown>`)
        if (anyRule && node.kind === ts.SyntaxKind.AnyKeyword) {
          let isExemptAny = false;
          const nodeStart = node.getStart(sf);

          // Check if `any` is inside a rest parameter `...args: any[]`
          let isRestParamAnyArray = false;
          if (
            node.parent &&
            ts.isArrayTypeNode(node.parent) &&
            node.parent.parent &&
            ts.isParameter(node.parent.parent) &&
            node.parent.parent.dotDotDotToken !== undefined
          ) {
            isRestParamAnyArray = true;
          }

          let anc: ts.Node | undefined = node.parent;
          while (anc && !ts.isSourceFile(anc)) {
            if (ts.isConditionalTypeNode(anc)) {
              if (
                nodeStart >= anc.extendsType.getStart(sf) &&
                nodeStart <= anc.extendsType.getEnd()
              ) {
                isExemptAny = true;
                break;
              }
            }
            if (isRestParamAnyArray && ts.isConstructorTypeNode(anc)) {
              isExemptAny = true;
              break;
            }
            if (
              ts.isTypeParameterDeclaration(anc) &&
              anc.constraint &&
              nodeStart >= anc.constraint.getStart(sf) &&
              nodeStart <= anc.constraint.getEnd() &&
              (isRestParamAnyArray ||
                ts.isFunctionTypeNode(anc.constraint) ||
                ts.isConstructorTypeNode(anc.constraint))
            ) {
              isExemptAny = true;
              break;
            }
            anc = anc.parent;
          }

          if (!isExemptAny) {
            const line = lineOfNode(sf, node);
            if (addedLines.has(line) && !anyFindingsByLine.has(line)) {
              anyFindingsByLine.set(line, {
                id: `ast-any-${runId}-${normPath}-${line}`,
                runId,
                unitId,
                filePath: normPath,
                line,
                side: 'RIGHT',
                category: anyRule.category,
                severity: anyRule.severity,
                source: 'ast-100',
                ruleId: anyRule.id,
                ruleName: anyRule.name,
                title: 'Sử dụng kiểu `any` làm mất an toàn kiểu TypeScript',
                message:
                  'Khai báo kiểu `any` hoặc ép kiểu `as any` bỏ qua kiểm tra kiểu tĩnh của TypeScript, dễ gây lỗi runtime khó phát hiện.',
                suggestion: 'Thay `any` bằng interface/type cụ thể hoặc `unknown` kết hợp type guard.',
                codeSnippet: snippetAt(contentLines, line),
                decision: 'pending',
                verified: true,
                confidence: 1.0,
              });
            }
          }
        }

        ts.forEachChild(node, visitTs);
      };

      visitTs(sf);

      // Run HTML template rules on inline `@Component({ template: \`...\` })` (S1-C4-08)
      if (inlineTemplates.length > 0) {
        const inlineMethodRule = ruleEnabledNotExcluded('ng-template-method-call', normPath);
        const inlineForRule = ruleEnabledNotExcluded('ng-for-missing-track', normPath);
        const inlineXssRule = ruleEnabledNotExcluded('ng-xss-innerhtml', normPath);
        if (inlineMethodRule || inlineForRule || inlineXssRule) {
          const inlineMeta = collectComponentTsMeta(
            { path: normPath, content },
            sourceFileCache,
            resolveBaseClass,
          );
          for (const it of inlineTemplates) {
            inspectAngularTemplate({
              templateContent: it.template,
              normPath,
              unitId,
              contentLines,
              addedLines,
              baseLineOffset: it.baseLineOffset,
              signalNames: inlineMeta.signalNames,
              sanitizedMemberNames: inlineMeta.sanitizedMemberNames,
              primitiveArrayNames: inlineMeta.primitiveArrayNames,
              staticArrayNames: inlineMeta.staticArrayNames,
              cheapMethodNames: inlineMeta.cheapMethodNames,
              resolvedMethodNames: inlineMeta.resolvedMethodNames,
              standaloneFlag: inlineMeta.standaloneFlag,
              tplMethodRule: inlineMethodRule,
              forTrackRule: inlineForRule,
              xssRule: inlineXssRule,
            });
          }
        }
      }

      // Check @ts-ignore / @ts-nocheck ONLY as real TS comment directives (proper template literal scanning!)
      if (anyRule) {
        const lines = contentLines ?? [];
        const commentScanner = ts.createScanner(
          ts.ScriptTarget.Latest,
          /* skipTrivia */ false,
          ts.LanguageVariant.Standard,
          content,
        );
        const templateBraceDepths: number[] = [];
        let prevKind: ts.SyntaxKind | null = null;
        let tok = commentScanner.scan();
        while (tok !== ts.SyntaxKind.EndOfFileToken) {
          if (
            (tok === ts.SyntaxKind.SlashToken || tok === ts.SyntaxKind.SlashEqualsToken) &&
            canPrecedeRegexLiteral(prevKind)
          ) {
            tok = commentScanner.reScanSlashToken();
          }

          if (tok === ts.SyntaxKind.TemplateHead) {
            templateBraceDepths.push(0);
            prevKind = tok;
          } else if (tok === ts.SyntaxKind.OpenBraceToken) {
            if (templateBraceDepths.length > 0) {
              templateBraceDepths[templateBraceDepths.length - 1]++;
            }
            prevKind = tok;
          } else if (tok === ts.SyntaxKind.CloseBraceToken) {
            if (templateBraceDepths.length > 0) {
              const top = templateBraceDepths[templateBraceDepths.length - 1];
              if (top === 0) {
                tok = commentScanner.reScanTemplateToken(false);
                if (tok === ts.SyntaxKind.TemplateTail) {
                  templateBraceDepths.pop();
                }
                prevKind = tok;
                tok = commentScanner.scan();
                continue;
              } else {
                templateBraceDepths[templateBraceDepths.length - 1] = top - 1;
              }
            }
            prevKind = tok;
          } else if (
            tok === ts.SyntaxKind.SingleLineCommentTrivia ||
            tok === ts.SyntaxKind.MultiLineCommentTrivia
          ) {
            const cmtText = commentScanner.getTokenText();
            // Match ONLY actual TypeScript suppression directives (never prose/JSDoc mentioning `@ts-ignore` mid-sentence!):
            // - Single-line: `// @ts-ignore`, `// @ts-nocheck` (preserve single-line behavior)
            // - Multi-line: `/* @ts-ignore */`, `/*\n * @ts-ignore */`, `/**\n * note\n * @ts-ignore */`,
            //   `/* note\n@ts-ignore */`, `/* ... @ts-expect-error */`
            let matchedDirective: string | null = null;
            let directiveRelOffset = -1;
            if (tok === ts.SyntaxKind.SingleLineCommentTrivia) {
              const m = /^\/\/+\s*(@ts-ignore|@ts-nocheck)\b/.exec(cmtText);
              if (m) {
                matchedDirective = m[1];
                directiveRelOffset = cmtText.indexOf(m[1]);
              }
            } else {
              const inner = cmtText.slice(2, cmtText.endsWith('*/') ? -2 : undefined);
              let segStart = 0;
              for (const seg of inner.split('\n')) {
                const m =
                  /^[\t ]*\*[\t *]*(@ts-ignore|@ts-nocheck|@ts-expect-error)\b|^[\t ]*(@ts-ignore|@ts-nocheck|@ts-expect-error)\b/.exec(
                    seg,
                  );
                const dir = m?.[1] ?? m?.[2];
                if (dir) {
                  matchedDirective = dir;
                  directiveRelOffset = 2 + segStart + seg.indexOf(dir);
                  break;
                }
                segStart += seg.length + 1;
              }
            }
            if (matchedDirective && directiveRelOffset >= 0) {
              const absOffset = commentScanner.getTokenPos() + directiveRelOffset;
              const ln = sf.getLineAndCharacterOfPosition(absOffset).line + 1;
              if (addedLines.has(ln) && !anyFindingsByLine.has(ln)) {
                const text = lines[ln - 1] ?? '';
                anyFindingsByLine.set(ln, {
                  id: `ast-tsignore-${runId}-${normPath}-${ln}`,
                  runId,
                  unitId,
                  filePath: normPath,
                  line: ln,
                  side: 'RIGHT',
                  category: anyRule.category,
                  severity: anyRule.severity,
                  source: 'ast-100',
                  ruleId: anyRule.id,
                  ruleName: anyRule.name,
                  title:
                    matchedDirective === '@ts-expect-error'
                      ? 'Sử dụng `@ts-expect-error` trong block comment bỏ qua lỗi biên dịch'
                      : 'Sử dụng `@ts-ignore` / `@ts-nocheck` bỏ qua lỗi biên dịch',
                  message: `Chỉ thị \`${matchedDirective}\` che giấu lỗi type thực sự thay vì sửa đúng kiểu dữ liệu.`,
                  suggestion:
                    'Xóa chỉ thị bỏ qua lỗi type và sửa lại type annotation cho đúng (hoặc dùng `// @ts-expect-error` trên dòng đơn kèm lý do rõ ràng nếu thực sự bất khả kháng).',
                  codeSnippet: text.trim(),
                  decision: 'pending',
                  verified: true,
                  confidence: 1.0,
                });
              }
            }
          } else if (
            tok !== ts.SyntaxKind.WhitespaceTrivia &&
            tok !== ts.SyntaxKind.NewLineTrivia
          ) {
            prevKind = tok;
          }
          tok = commentScanner.scan();
        }

        const sortedAnyFindings = Array.from(anyFindingsByLine.values()).sort(
          (a, b) => a.line - b.line,
        );
        const totalAnyInFile = sortedAnyFindings.length;
        const keptAny = sortedAnyFindings.slice(0, MAX_ANY_FINDINGS_PER_FILE);
        if (totalAnyInFile > MAX_ANY_FINDINGS_PER_FILE) {
          const extra = totalAnyInFile - MAX_ANY_FINDINGS_PER_FILE;
          const last = keptAny[keptAny.length - 1];
          last.message = `${last.message} (Còn thêm ${extra} dòng dùng \`any\` / \`@ts-ignore\` khác trong file này đã được ẩn bớt để tránh nhiễu.)`;
        }
        for (const f of keptAny) {
          pushFinding(f, anyRule);
        }
      }
    }

    // ------------------------------------------------------------------
    // Angular HTML Template AST Rules
    // ------------------------------------------------------------------
    if (normPath.endsWith('.html') && content) {
      const tplMethodRule = ruleApplies('ng-template-method-call', normPath);
      const forTrackRule = ruleApplies('ng-for-missing-track', normPath);
      const xssRule = ruleApplies('ng-xss-innerhtml', normPath);

      if (tplMethodRule || forTrackRule || xssRule) {
        const compBase = /\.component\.html$/i.test(normPath)
          ? normPath.replace(/\.component\.html$/i, '')
          : normPath.replace(/\.html$/i, '');

        let tsMeta = tsMetaCache.get(normPath);
        if (!tsMeta) {
          // 1. Prefer exact `@Component({ templateUrl })` match (handles mismatched basenames like order-editor.component.ts -> order-form.component.html!)
          let tsInfo = tsByTemplatePath.get(normPath) ?? tsByCompBase.get(compBase);

          // 2. HTML-only PR fix: load sibling .component.ts, Angular 19 .ts, or scan same directory for matching `templateUrl`
          if (!tsInfo && effectiveRepoPath) {
            const candidateRels = /\.component\.html$/i.test(normPath)
              ? [normPath.replace(/\.component\.html$/i, '.component.ts')]
              : [normPath.replace(/\.html$/i, '.ts')];
            for (const siblingRel of candidateRels) {
              const siblingContent = snapshot?.read(siblingRel);
              if (siblingContent !== undefined) {
                tsInfo = { path: siblingRel, content: siblingContent };
                tsByCompBase.set(compBase, tsInfo);
                break;
              }
            }
            // Otherwise look for a neighbouring `.ts` file whose `templateUrl` points at this template.
            if (!tsInfo) {
              const htmlDirRel = path.posix.dirname(normPath);
              for (const entryRel of listNeighbours(htmlDirRel)) {
                const entryContent = snapshot?.read(entryRel);
                if (entryContent === undefined) continue;
                if (
                  extractTemplateUrlsFromTs(entryContent).some(
                    (u) => path.posix.normalize(path.posix.join(htmlDirRel, u)) === normPath,
                  )
                ) {
                  tsInfo = { path: entryRel, content: entryContent };
                  tsByTemplatePath.set(normPath, tsInfo);
                  break;
                }
              }
            }
          }

          tsMeta = collectComponentTsMeta(tsInfo, sourceFileCache, resolveBaseClass);
          tsMetaCache.set(normPath, tsMeta);
        }

        inspectAngularTemplate({
          templateContent: content,
          normPath,
          unitId,
          contentLines,
          addedLines,
          baseLineOffset: 0,
          signalNames: tsMeta.signalNames,
          sanitizedMemberNames: tsMeta.sanitizedMemberNames,
          primitiveArrayNames: tsMeta.primitiveArrayNames,
          staticArrayNames: tsMeta.staticArrayNames,
          cheapMethodNames: tsMeta.cheapMethodNames,
          resolvedMethodNames: tsMeta.resolvedMethodNames,
          standaloneFlag: tsMeta.standaloneFlag,
          tplMethodRule,
          forTrackRule,
          xssRule,
        });
      }
    }

    // ------------------------------------------------------------------
    // SCSS Hardcoded Hex Rule (at most 1 per line, capped at 6 per file)
    // ------------------------------------------------------------------
    const scssHexRule = ruleApplies('scss-hardcoded-hex', normPath);
    if (scssHexRule && content) {
      const baseLower = path.posix.basename(normPath).toLowerCase();
      const dirLower = path.posix.dirname(normPath).toLowerCase();
      const isComponentStylesheet = /\.component\.(scss|css|sass)$/i.test(baseLower);
      const isTokenFile =
        !isComponentStylesheet &&
        (/(^|[-_.])(variables|tokens|themes?|palette|colors)([-_.]|$)/i.test(baseLower) ||
          /(^|\/)(variables|tokens|themes?|palette|design-tokens)(\/|$)/i.test(dirLower));
      if (!isTokenFile) {
        const rawLines = contentLines ?? [];
        // Strip /* ... */ and // comments while preserving quoted strings & `url('https://...')`
        const strippedLines = stripRuleContent(normPath, content).split('\n');
        const tokenDefLines = collectScssTokenDefinitionLines(strippedLines);
        const scssHexFindingsByLine = new Map<number, Finding>();
        for (const ln of addedLines) {
          if (scssHexFindingsByLine.has(ln)) continue;
          if (tokenDefLines.has(ln)) continue;
          const rawLine = rawLines[ln - 1] ?? '';
          const strippedLine = strippedLines[ln - 1] ?? '';
          const trimmed = strippedLine.trim();
          if (!trimmed) continue;

          // Ignore hex inside quoted strings (`content: "#ace"`), `var(--token, #fallback)`, and `url(...)`
          const sanitizedForHex = stripNestedCssVarAndUrl(strippedLine);

          // Match 3, 4 (#rgba), 6, or 8 digit hex NOT followed by hex/ident/hyphen (prevents `#fab-menu`, `#add-item-btn`, `#fee-summary`)
          const hexRe = /#([0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})(?![0-9a-fA-F_-])/g;
          let matchedHex: string | null = null;
          let hm: RegExpExecArray | null;
          while ((hm = hexRe.exec(sanitizedForHex)) !== null) {
            if (isScssSelectorHexContext(sanitizedForHex, hm.index)) {
              continue;
            }
            // One-line token definition: `:host { --surface: #fff; }`
            const declaration = sanitizedForHex.slice(0, hm.index).split(/[{;]/).pop() ?? '';
            if (/^\s*(?:--|\$)[\w-]+\s*:/.test(declaration)) continue;
            matchedHex = hm[0];
            break;
          }

          if (matchedHex) {
            scssHexFindingsByLine.set(ln, {
              id: `ast-scss-hex-${runId}-${normPath}-${ln}`,
              runId,
              unitId,
              filePath: normPath,
              line: ln,
              side: 'RIGHT',
              category: scssHexRule.category,
              severity: scssHexRule.severity,
              source: 'ast-100',
              ruleId: scssHexRule.id,
              ruleName: scssHexRule.name,
              title: `Hardcode mã màu \`${matchedHex}\` trong SCSS`,
              message: `Sử dụng mã màu HEX trực tiếp \`${matchedHex}\` làm khó bảo trì theme và phá vỡ sự đồng nhất Design System.`,
              suggestion: 'Thay bằng CSS variable (`var(--color-...)`) hoặc SCSS design token của dự án.',
              codeSnippet: rawLine.trim(),
              decision: 'pending',
              verified: true,
              confidence: 1.0,
            });
          }
        }

        const sortedHexFindings = Array.from(scssHexFindingsByLine.values()).sort(
          (a, b) => a.line - b.line,
        );
        const totalHexInFile = sortedHexFindings.length;
        const keptHex = sortedHexFindings.slice(0, MAX_SCSS_HEX_FINDINGS_PER_FILE);
        if (totalHexInFile > MAX_SCSS_HEX_FINDINGS_PER_FILE) {
          const extra = totalHexInFile - MAX_SCSS_HEX_FINDINGS_PER_FILE;
          const last = keptHex[keptHex.length - 1];
          last.message = `${last.message} (Còn thêm ${extra} dòng hardcode mã màu HEX khác trong file này đã được ẩn bớt để tránh nhiễu.)`;
        }
        for (const f of keptHex) {
          pushFinding(f, scssHexRule);
        }
      }
    }

    // Lazily strip comments & strings once per file for custom ast-regex / structure pattern rules
    let strippedContentLines: string[] | undefined;
    const getStrippedLines = (): string[] => {
      if (strippedContentLines) return strippedContentLines;
      if (!content) {
        strippedContentLines = [];
        return strippedContentLines;
      }
      const stripped = stripRuleContent(normPath, content);
      strippedContentLines = stripped.split('\n');
      return strippedContentLines;
    };

    // ------------------------------------------------------------------
    // Custom `ast-regex` Rules (comment & string-literal stripped!)
    // ------------------------------------------------------------------
    if (customRegexRules.length > 0 && content) {
      const rawLines = contentLines ?? [];
      for (const { rule: customRule, regex } of customRegexRules) {
        if (!matchesRuleGlobs(normPath, customRule.globs ?? [], customRule.excludeGlobs)) continue;
        const scanLines = getStrippedLines();
        for (const ln of addedLines) {
          const scanText = scanLines[ln - 1] ?? '';
          if (regex.test(scanText)) {
            const rawText = rawLines[ln - 1] ?? scanText;
            pushFinding(
              {
                id: `ast-regex-${customRule.id}-${runId}-${normPath}-${ln}`,
                runId,
                unitId,
                filePath: normPath,
                line: ln,
                side: 'RIGHT',
                category: customRule.category,
                severity: customRule.severity,
                source: 'custom-rule',
                ruleEngine: 'ast-regex',
                ruleId: customRule.id,
                ruleName: customRule.name,
                title: customRule.name,
                message: customRule.description,
                suggestion: customRule.goodExample
                  ? `Gợi ý sửa theo chuẩn:\n\`\`\`\n${customRule.goodExample}\n\`\`\``
                  : undefined,
                codeSnippet: rawText.trim(),
                decision: 'pending',
                verified: true,
                confidence: 0.85,
              },
              customRule,
            );
          }
        }
      }
    }

    // ------------------------------------------------------------------
    // Custom `structure` Rules (deterministic path & optional pattern checks)
    // ------------------------------------------------------------------
    if (customStructureRules.length > 0) {
      const rawLines = contentLines ?? [];
      for (const { rule: structRule, regex } of customStructureRules) {
        if (!matchesRuleGlobs(normPath, structRule.globs ?? [], structRule.excludeGlobs)) continue;
        // Pure folder-placement rules (no code pattern) must only flag newly added or moved files —
        // never spam false positives when a developer edits an unrelated line inside an existing file.
        if (!regex && file.status !== 'added' && file.status !== 'renamed') continue;

        const hitsDisallowed =
          Boolean(structRule.disallowedPaths?.length) &&
          matchesAnyPathPattern(normPath, structRule.disallowedPaths);
        const outsideAllowed =
          Boolean(structRule.allowedPaths?.length) &&
          !matchesAnyPathPattern(normPath, structRule.allowedPaths);

        if (!hitsDisallowed && !outsideAllowed) continue;

        let matchLine = firstAddedLine(addedLines);
        if (regex) {
          if (!content) continue;
          const scanLines = getStrippedLines();
          let matchedLn: number | null = null;
          // Prefer an added line match; fallback to whole stripped content if file is added
          for (const ln of addedLines) {
            if (regex.test(scanLines[ln - 1] ?? '')) {
              matchedLn = ln;
              break;
            }
          }
          if (matchedLn === null && file.status === 'added') {
            for (let idx = 0; idx < scanLines.length; idx++) {
              if (regex.test(scanLines[idx] ?? '')) {
                matchedLn = idx + 1;
                break;
              }
            }
          }
          if (matchedLn === null) continue;
          matchLine = matchedLn;
        }

        const allowedHint = structRule.allowedPaths?.length
          ? `Di chuyển vào thư mục chuẩn: ${structRule.allowedPaths.map((p) => `\`${p}\``).join(', ')}.`
          : undefined;
        pushFinding(
          {
            id: `ast-struct-${structRule.id}-${runId}-${normPath}-${matchLine}`,
            runId,
            unitId,
            filePath: normPath,
            line: matchLine,
            side: 'RIGHT',
            category: 'structure',
            severity: structRule.severity,
            source: 'custom-rule',
            ruleEngine: 'structure',
            ruleId: structRule.id,
            ruleName: structRule.name,
            title: structRule.name,
            message: `${structRule.description} (File \`${normPath}\` vi phạm cấu trúc thư mục quy định.)`,
            suggestion:
              structRule.goodExample
                ? `${allowedHint ? `${allowedHint}\n` : ''}Ví dụ đúng chuẩn: \`${structRule.goodExample}\``
                : allowedHint,
            codeSnippet: snippetAt(rawLines, matchLine),
            decision: 'pending',
            verified: true,
            confidence: 0.85,
          },
          structRule,
        );
      }
    }
  }

  return stripInlineIgnoredFindings(findings, filesByPath);
}
