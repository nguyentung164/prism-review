import fs from 'node:fs';
import path from 'node:path';
import {
  ASTWithSource,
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

const CUSTOM_REGEX_OVERLY_BROAD = new Set([
  '.*',
  '.+',
  '^.*$',
  '^.+$',
  '^.$',
  '.',
  '\\w+',
  '\\w*',
  '^\\w+$',
  '\\S+',
  '\\s*',
  '[\\s\\S]+',
  '[\\s\\S]*',
]);

function isCustomRegexSafe(pattern: string): boolean {
  const trimmed = (pattern ?? '').trim();
  if (!trimmed || CUSTOM_REGEX_OVERLY_BROAD.has(trimmed)) return false;
  let compiled: RegExp;
  try {
    compiled = new RegExp(trimmed);
  } catch {
    return false;
  }
  if (compiled.test('')) return false;

  // Reject quantified backreferences (e.g. `(\w+)\1+`) and adjacent unbounded wildcards
  if (/\\[1-9][+*]/.test(trimmed)) return false;
  if (/(?:\.\*|\.\+|\\w\+|\\S\+)\s*(?:\.\*|\.\+|\\w\+|\\S\+)/.test(trimmed)) return false;

  // Detect nested quantifiers and overlapping alternations in repeated groups (incl. named groups)
  interface Frame {
    hasQuantifier: boolean;
    hasAlternation: boolean;
    branches: string[];
    currentBranch: string;
  }
  const stack: Frame[] = [{ hasQuantifier: false, hasAlternation: false, branches: [], currentBranch: '' }];
  let inCharClass = false;
  let escaped = false;
  let justClosed: Frame | null = null;

  for (let i = 0; i < trimmed.length; ) {
    const ch = trimmed[i];
    if (escaped) {
      stack[stack.length - 1].currentBranch += `\\${ch}`;
      escaped = false;
      justClosed = null;
      i++;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      i++;
      continue;
    }
    if (inCharClass) {
      if (ch === ']') inCharClass = false;
      stack[stack.length - 1].currentBranch += ch;
      justClosed = null;
      i++;
      continue;
    }
    if (ch === '[') {
      inCharClass = true;
      stack[stack.length - 1].currentBranch += ch;
      justClosed = null;
      i++;
      continue;
    }
    if (ch === '(') {
      stack.push({ hasQuantifier: false, hasAlternation: false, branches: [], currentBranch: '' });
      justClosed = null;
      if (trimmed[i + 1] === '?') {
        if (trimmed.slice(i + 2, i + 4) === '<=' || trimmed.slice(i + 2, i + 4) === '<!') {
          i += 4;
          continue;
        }
        if (trimmed[i + 2] === '<') {
          const closeAngle = trimmed.indexOf('>', i + 3);
          if (closeAngle > i + 3) {
            i = closeAngle + 1;
            continue;
          }
        }
        if (trimmed[i + 2] === ':' || trimmed[i + 2] === '=' || trimmed[i + 2] === '!') {
          i += 3;
          continue;
        }
      }
      i++;
      continue;
    }
    if (ch === '|') {
      const top = stack[stack.length - 1];
      top.hasAlternation = true;
      top.branches.push(top.currentBranch);
      top.currentBranch = '';
      justClosed = null;
      i++;
      continue;
    }
    if (ch === ')') {
      if (stack.length > 1) {
        const closed = stack.pop()!;
        closed.branches.push(closed.currentBranch);
        if (closed.hasQuantifier) {
          stack[stack.length - 1].hasQuantifier = true;
        }
        justClosed = closed;
      } else {
        justClosed = null;
      }
      i++;
      continue;
    }

    let isRepeating = false;
    let nextIdx = -1;
    if (ch === '*' || ch === '+') {
      isRepeating = true;
      nextIdx = i + 1 + (trimmed[i + 1] === '?' ? 1 : 0);
    } else if (ch === '?') {
      nextIdx = i + 1 + (trimmed[i + 1] === '?' ? 1 : 0);
    } else if (ch === '{') {
      const m = trimmed.slice(i).match(/^\{(\d+)(?:,(\d*))?\}(\??)/);
      if (m) {
        const min = Number(m[1]);
        const maxStr = m[2];
        isRepeating = maxStr === '' || (maxStr !== undefined ? Number(maxStr) > 1 : min > 1);
        nextIdx = i + m[0].length;
      }
    }

    if (nextIdx !== -1) {
      if (isRepeating) {
        if (justClosed) {
          if (justClosed.hasQuantifier) return false;
          if (justClosed.hasAlternation) {
            const branches = justClosed.branches.map((b) => b.trim()).filter(Boolean);
            for (let a = 0; a < branches.length; a++) {
              for (let b = a + 1; b < branches.length; b++) {
                if (
                  branches[a] === branches[b] ||
                  branches[a].startsWith(branches[b]) ||
                  branches[b].startsWith(branches[a]) ||
                  branches[a] === '.' ||
                  branches[b] === '.'
                ) {
                  return false;
                }
              }
            }
          }
        }
        stack[stack.length - 1].hasQuantifier = true;
      }
      justClosed = null;
      i = nextIdx;
      continue;
    }

    stack[stack.length - 1].currentBranch += ch;
    justClosed = null;
    i++;
  }

  return true;
}

function stripNonTsComments(filePath: string, content: string): string {
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.html')) {
    return content.replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\r\n]/g, ' '));
  }
  if (lower.endsWith('.scss') || lower.endsWith('.css') || lower.endsWith('.sass')) {
    return content
      .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\r\n]/g, ' '))
      .replace(/\/\/[^\r\n]*/g, (m) => ' '.repeat(m.length));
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
  'takeWhile',
  'takeLast',
  'untilDestroyed',
]);

const HIGHER_ORDER_OR_REPEATING_OPERATORS = new Set([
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

function isInsideInjectionContext(node: ts.Node): boolean {
  let cur: ts.Node | undefined = node.parent;
  while (cur) {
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

function hasSafeUnsubscribePipe(subscribeCall: ts.CallExpression): boolean {
  if (!ts.isPropertyAccessExpression(subscribeCall.expression)) return false;
  const receiver = subscribeCall.expression.expression;

  // Walk up chained calls looking ONLY at direct top-level arguments of `.pipe(...)`
  // (never regex over nested switchMap callbacks or comments).
  let cur: ts.Expression = receiver;
  while (ts.isCallExpression(cur)) {
    if (ts.isPropertyAccessExpression(cur.expression) && cur.expression.name.text === 'pipe') {
      for (const arg of cur.arguments) {
        const unwrappedArg = unwrapTsExpression(arg);
        if (!ts.isCallExpression(unwrappedArg)) continue;
        const opName = getDirectCalleeName(unwrappedArg.expression);
        if (!opName) continue;

        if (opName === 'takeUntilDestroyed') {
          // 0-arg takeUntilDestroyed() only works in an Angular injection context (constructor / field initializer);
          // calling it with 0 args inside ngOnInit() crashes with NG0203!
          if (unwrappedArg.arguments.length >= 1 || isInsideInjectionContext(subscribeCall)) {
            return true;
          }
          continue;
        }

        if (SAFE_UNSUBSCRIBE_PIPE_OPERATORS.has(opName)) {
          return true;
        }

        if (opName === 'take' && unwrappedArg.arguments.length >= 1) {
          const countArg = unwrapTsExpression(unwrappedArg.arguments[0]);
          if (ts.isNumericLiteral(countArg) && Number(countArg.text) >= 1) {
            return true;
          }
        }
      }
    }
    if (ts.isPropertyAccessExpression(cur.expression)) {
      cur = cur.expression.expression;
    } else {
      break;
    }
  }

  return false;
}

function isKnownFiniteObservable(subscribeCall: ts.CallExpression, sf: ts.SourceFile): boolean {
  if (!ts.isPropertyAccessExpression(subscribeCall.expression)) return false;
  let cur: ts.Expression = subscribeCall.expression.expression;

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
    cur = cur.expression.expression;
  }

  const exprText = cur.getText(sf).trim();

  // Direct HttpClient calls (`this.http.*`, `this.httpClient.*`, `httpClient.*`)
  if (/^(?:this\.)?(?:http|httpClient)\.[a-zA-Z_$]\w*\s*(?:<[\s\S]*?>)?\s*\(/.test(exprText)) {
    return true;
  }

  // Known finite creation / Promise / Material Dialog & SnackBar observables
  if (
    /^(?:of|firstValueFrom|lastValueFrom)\s*(?:<[\s\S]*?>)?\s*\(/.test(exprText) ||
    /\.(?:afterClosed|afterDismissed)\s*\(/.test(exprText)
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

interface SubscriptionTarget {
  kind: 'member' | 'local';
  name: string;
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

function findMemberBagReceivingLocalSub(
  localName: string,
  scopeNode: ts.Node | undefined,
): string | null {
  if (!scopeNode) return null;
  let bagName: string | null = null;
  const visit = (n: ts.Node): void => {
    if (bagName) return;
    if (
      ts.isCallExpression(n) &&
      ts.isPropertyAccessExpression(n.expression) &&
      (n.expression.name.text === 'add' || n.expression.name.text === 'push') &&
      ts.isPropertyAccessExpression(n.expression.expression) &&
      n.expression.expression.expression.kind === ts.SyntaxKind.ThisKeyword &&
      n.arguments.some((a) => ts.isIdentifier(a) && a.text === localName)
    ) {
      bagName = n.expression.expression.name.text;
      return;
    }
    ts.forEachChild(n, visit);
  };
  visit(scopeNode);
  return bagName;
}

function extractSubscriptionTarget(
  subscribeCall: ts.CallExpression,
): SubscriptionTarget | null {
  const parent = subscribeCall.parent;
  if (!parent) return null;

  // this.sub = obs$.subscribe(...) or sub = obs$.subscribe(...)
  if (ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
    const lhs = parent.left;
    if (ts.isPropertyAccessExpression(lhs) && lhs.expression.kind === ts.SyntaxKind.ThisKeyword) {
      return { kind: 'member', name: lhs.name.text };
    }
    if (ts.isIdentifier(lhs)) {
      const bag = findMemberBagReceivingLocalSub(lhs.text, findEnclosingFunctionLike(subscribeCall));
      return bag
        ? { kind: 'member', name: bag, localAlias: lhs.text }
        : { kind: 'local', name: lhs.text };
    }
    return null;
  }

  // const sub = obs$.subscribe(...)
  if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) {
    const localName = parent.name.text;
    const bag = findMemberBagReceivingLocalSub(localName, findEnclosingFunctionLike(subscribeCall));
    return bag
      ? { kind: 'member', name: bag, localAlias: localName }
      : { kind: 'local', name: localName };
  }

  // this.subs.add(obs$.subscribe(...)) or this.subscriptions.push(obs$.subscribe(...))
  if (
    ts.isCallExpression(parent) &&
    ts.isPropertyAccessExpression(parent.expression) &&
    (parent.expression.name.text === 'add' || parent.expression.name.text === 'push')
  ) {
    const container = parent.expression.expression;
    if (
      ts.isPropertyAccessExpression(container) &&
      container.expression.kind === ts.SyntaxKind.ThisKeyword
    ) {
      return { kind: 'member', name: container.name.text };
    }
    if (ts.isIdentifier(container)) {
      return { kind: 'local', name: container.text };
    }
  }

  return null;
}

function astBodyUnsubscribesTarget(
  root: ts.Node,
  targetNames: Set<string>,
  requireThisPrefix: boolean,
): boolean {
  let foundUnsub = false;
  let foundNext = false;
  let foundComplete = false;

  const receiverMatchesTarget = (expr: ts.Expression): boolean => {
    const unwrapped = unwrapTsExpression(expr);
    if (
      ts.isPropertyAccessExpression(unwrapped) &&
      unwrapped.expression.kind === ts.SyntaxKind.ThisKeyword
    ) {
      return targetNames.has(unwrapped.name.text);
    }
    if (!requireThisPrefix && ts.isIdentifier(unwrapped)) {
      return targetNames.has(unwrapped.text);
    }
    return false;
  };

  const visit = (n: ts.Node): void => {
    if (foundUnsub) return;
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
      const methodName = n.expression.name.text;
      const receiver = n.expression.expression;

      if (methodName === 'unsubscribe' && receiverMatchesTarget(receiver)) {
        foundUnsub = true;
        return;
      }
      // this.subs.forEach(s => s.unsubscribe())
      if (methodName === 'forEach' && receiverMatchesTarget(receiver)) {
        let hasInnerUnsub = false;
        const scanCb = (cbNode: ts.Node): void => {
          if (hasInnerUnsub) return;
          if (
            ts.isCallExpression(cbNode) &&
            ts.isPropertyAccessExpression(cbNode.expression) &&
            cbNode.expression.name.text === 'unsubscribe'
          ) {
            hasInnerUnsub = true;
            return;
          }
          ts.forEachChild(cbNode, scanCb);
        };
        for (const a of n.arguments) scanCb(a);
        if (hasInnerUnsub) {
          foundUnsub = true;
          return;
        }
      }
      if (methodName === 'next' && receiverMatchesTarget(receiver)) {
        foundNext = true;
      }
      if (methodName === 'complete' && receiverMatchesTarget(receiver)) {
        foundComplete = true;
      }
    }
    ts.forEachChild(n, visit);
  };

  visit(root);
  return foundUnsub || (foundNext && foundComplete);
}

function classHasUnsubscribeForTargetInNgOnDestroy(
  cls: ts.ClassDeclaration,
  target: SubscriptionTarget,
  sf: ts.SourceFile,
): boolean {
  // Local variables cannot be referenced from ngOnDestroy()
  if (target.kind !== 'member') return false;

  const names = new Set<string>([target.name]);
  for (const member of cls.members) {
    if (
      ts.isMethodDeclaration(member) &&
      member.name.getText(sf) === 'ngOnDestroy' &&
      member.body
    ) {
      if (astBodyUnsubscribesTarget(member.body, names, true)) {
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
      ts.isIdentifier(n.name)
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
  // `this._destroyRef.onDestroy(...)` / `this.dr.onDestroy(...)`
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

function isCleanedUpByDestroyRefOnDestroy(
  subscribeCall: ts.CallExpression,
  target: SubscriptionTarget | null,
  enclosingCls: ts.ClassDeclaration | undefined,
  sf: ts.SourceFile,
): boolean {
  // CRITICAL (S2-C4-NEW-03): A bare `.subscribe()` whose return value is never assigned to any
  // variable/bag can NEVER be unsubscribed inside `destroyRef.onDestroy(...)`!
  if (!target) return false;

  const scopeNode =
    target.kind === 'local'
      ? findEnclosingFunctionLike(subscribeCall)
      : (findEnclosingFunctionLike(subscribeCall) ?? enclosingCls);
  if (!scopeNode) return false;

  const destroyRefNames = collectDestroyRefIdentifiers(enclosingCls, scopeNode, sf);
  const targetNames = new Set<string>([target.name]);
  if (target.localAlias) targetNames.add(target.localAlias);

  let foundCleanup = false;
  const checkScope = (n: ts.Node): void => {
    if (foundCleanup) return;
    if (ts.isCallExpression(n) && isDestroyRefOnDestroyCall(n, destroyRefNames, sf)) {
      for (const arg of n.arguments) {
        if (astBodyUnsubscribesTarget(arg, targetNames, false)) {
          foundCleanup = true;
          return;
        }
      }
    }
    ts.forEachChild(n, checkScope);
  };
  checkScope(scopeNode);

  if (!foundCleanup && target.kind === 'member' && enclosingCls && scopeNode !== enclosingCls) {
    checkScope(enclosingCls);
  }
  return foundCleanup;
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

function hasChangeDetectionStrategyImport(sf: ts.SourceFile): boolean {
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !stmt.importClause) continue;
    const bindings = stmt.importClause.namedBindings;
    if (bindings && ts.isNamedImports(bindings)) {
      for (const el of bindings.elements) {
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

function collectSignalNamesFromTs(
  tsInfo?: { path: string; content: string },
  sourceFileCache?: Map<string, ts.SourceFile>,
): Set<string> {
  const names = new Set<string>();
  if (!tsInfo) return names;
  const sf = getOrParseSourceFile(tsInfo.path, tsInfo.content, sourceFileCache);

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

  const SIGNAL_TYPE_RE = /\b(Signal|WritableSignal|InputSignal|InputSignalWithTransform|ModelSignal|OutputRef|ResourceRef|HttpResourceRef)\b/;

  const isSignalCreatorCallee = (expr: ts.Expression): boolean => {
    const text = expr.getText(sf);
    if (SIGNAL_CREATORS.has(text) || text.endsWith('.asReadonly')) return true;
    // Namespace-qualified calls like `ngCore.signal(0)`, `ngCore.input.required()`, `store.selectSignal(...)`
    if (ts.isPropertyAccessExpression(expr)) {
      const prop = expr.name.text;
      if (SIGNAL_CREATORS.has(prop) || prop === 'selectSignal') return true;
      if (prop === 'required' && ts.isPropertyAccessExpression(expr.expression)) {
        return SIGNAL_CREATORS.has(`${expr.expression.name.text}.required`);
      }
    }
    return false;
  };

  const visit = (node: ts.Node): void => {
    if (ts.isPropertyDeclaration(node)) {
      const propName = node.name.getText(sf).replace(/^['"]|['"]$/g, '');

      // Check explicit type annotation independently (NOT inside `else if`, and works even when assigned in constructor!)
      if (node.type && SIGNAL_TYPE_RE.test(node.type.getText(sf))) {
        names.add(propName);
      }

      if (node.initializer) {
        const init = unwrapTsExpression(node.initializer);
        if (ts.isCallExpression(init)) {
          if (isSignalCreatorCallee(init.expression)) {
            names.add(propName);
          } else {
            // Non-function PropertyDeclaration initialized by a store/service call (e.g. `this.store.selectSignal(...)`):
            // if it's called as zero-arg in template, treat as signal/callable property rather than a component method.
            names.add(propName);
          }
        } else if (ts.isPropertyAccessExpression(init)) {
          // Forwarded Signal from injected Store/Service: `readonly user = this.authStore.user;`
          names.add(propName);
        }
      }
    } else if (ts.isGetAccessorDeclaration(node)) {
      const getterName = node.name.getText(sf).replace(/^['"]|['"]$/g, '');
      if (node.type && SIGNAL_TYPE_RE.test(node.type.getText(sf))) {
        names.add(getterName);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return names;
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

class TemplateCallFinder extends RecursiveAstVisitor {
  calls: Array<{ name: string; isZeroArg: boolean; exprText: string; absStart: number }> = [];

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
        });
      } else {
        // Receiver call (e.g. `items.filter(...)` or `helper.calc(item)`):
        // Do NOT flag zero-arg `store.orders()` / `auth.user()` since those are Angular 19 Signal reads!
        if (ast.args.length > 0 || EXPENSIVE_RECEIVER_METHODS.has(rec.name)) {
          this.calls.push({
            name: rec.name,
            isZeroArg: false,
            exprText: `${rec.name}(${ast.args.length > 0 ? '...' : ''})`,
            absStart,
          });
        }
      }
    }
  }
}

function unwrapAst(ast: AST): AST {
  if (ast instanceof ASTWithSource) return ast.ast;
  return ast;
}

const SAFE_SANITIZER_PIPE_RE = /^(safeHtml|safeUrl|safeResourceUrl|sanitize|sanitizeHtml|domSanitizer)$/i;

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

function isStaticPrimitiveExpression(ast: AST): boolean {
  const inner = unwrapAst(ast);
  return inner instanceof LiteralPrimitive;
}

function isPrimitiveLiteralArray(ast: AST): boolean {
  const inner = unwrapAst(ast);
  if (inner instanceof LiteralArray) {
    return inner.expressions.every((e) => e instanceof LiteralPrimitive);
  }
  return false;
}

function buildOnPushGithubSuggestion(
  sf: ts.SourceFile,
  dec: ts.Decorator,
  arg: ts.ObjectLiteralExpression,
  contentLines: string[] | undefined,
): Finding['githubSuggestion'] | undefined {
  if (!contentLines) return undefined;
  // Only emit 1-click GitHub suggestion when ChangeDetectionStrategy is already imported in this file
  // so committing the suggestion on GitHub won't break TS compilation with TS2304 (S1-C4-10 / S2-C3-NEW-02).
  if (!hasChangeDetectionStrategyImport(sf)) return undefined;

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

export function runAngularAstRules(
  files: ParsedFileDiff[],
  rules: ReviewRule[],
  dna: RepoDNA,
  runId: string,
  unitByFile: Map<string, string>,
  sourceFileCache?: Map<string, ts.SourceFile>,
  repoPath?: string,
): Finding[] {
  const effectiveRepoPath = repoPath ?? dna.repoPath;
  const enabledRules = new Map<string, ReviewRule>();
  const customRegexRules: Array<{ rule: ReviewRule; regex: RegExp }> = [];
  const customStructureRules: Array<{ rule: ReviewRule; regex?: RegExp }> = [];
  const BUILTIN_STRUCTURE_IDS = new Set(['struct-scattered-constants', 'struct-model-placement']);

  for (const r of rules) {
    if (!r.enabled) continue;
    enabledRules.set(r.id, r);
    if (r.engine === 'ast-regex' && r.pattern) {
      if (!isCustomRegexSafe(r.pattern)) continue;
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
        if (!isCustomRegexSafe(r.pattern)) continue;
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

  // Map component base path -> .component.ts (or Angular 19 sibling .ts) info so HTML rules know which members are Signals
  const tsByCompBase = new Map<string, { path: string; content: string }>();
  const signalNamesCache = new Map<string, Set<string>>();
  for (const f of files) {
    const norm = f.path.replace(/\\/g, '/').replace(/^\.\//, '');
    filesByPath.set(norm, f);
    if (norm.endsWith('.ts') && !norm.endsWith('.spec.ts') && f.newContent) {
      if (f.role === 'component-ts' || /\.component\.ts$/i.test(norm)) {
        const base = norm.replace(/\.component\.ts$/i, '');
        tsByCompBase.set(base, { path: norm, content: f.newContent });
      }
      // Also map exact stem without `.ts` for Angular 19 style (`foo.html` <-> `foo.ts`)
      const stem = norm.replace(/\.ts$/i, '');
      if (!tsByCompBase.has(stem)) {
        tsByCompBase.set(stem, { path: norm, content: f.newContent });
      }
    }
  }

  const ruleApplies = (ruleId: string, normPath: string): ReviewRule | undefined => {
    const rule = enabledRules.get(ruleId);
    if (!rule) return undefined;
    return matchesRuleGlobs(normPath, rule.globs ?? [], rule.excludeGlobs) ? rule : undefined;
  };

  // Helper: check if a rule is enabled and not excluded by excludeGlobs (used for inline templates & TS XSS sinks)
  const ruleEnabledNotExcluded = (ruleId: string, normPath: string): ReviewRule | undefined => {
    const rule = enabledRules.get(ruleId);
    if (!rule) return undefined;
    if (rule.excludeGlobs && rule.excludeGlobs.length > 0) {
      if (matchesAnyPathPattern(normPath, rule.excludeGlobs)) return undefined;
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
      tplMethodRule,
      forTrackRule,
      xssRule,
    } = opts;
    if (!tplMethodRule && !forTrackRule && !xssRule) return;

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
        const inspectBindingAst = (ast: AST, fallbackLine: number): void => {
          if (!tplMethodRule) return;
          const finder = new TemplateCallFinder();
          unwrapAst(ast).visit(finder);
          for (const call of finder.calls) {
            if (call.name === '$any') continue;
            // Exclude declared Angular Signals (e.g. `items()`, `totalPrice()`)
            if (call.isZeroArg && signalNames.has(call.name)) continue;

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
                severity: tplMethodRule.severity,
                source: 'ast-100',
                ruleId: tplMethodRule.id,
                ruleName: tplMethodRule.name,
                title: `Gọi method \`${call.exprText}\` trực tiếp trong template HTML`,
                message: `Biểu thức gọi hàm \`${call.exprText}\` trong template sẽ bị thực thi lại ở mọi chu kỳ Change Detection, gây suy giảm hiệu năng.`,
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
              if (
                !isStaticPrimitiveExpression(attribute.value) &&
                !expressionHasSanitizerPipe(attribute.value)
              ) {
                pushFinding(
                  {
                    id: `ast-xss-${runId}-${normPath}-${line}`,
                    runId,
                    unitId,
                    filePath: normPath,
                    line,
                    side: 'RIGHT',
                    category: xssRule.category,
                    severity: xssRule.severity,
                    source: 'ast-100',
                    ruleId: xssRule.id,
                    ruleName: xssRule.name,
                    title: `Binding \`[${attribute.name}]\` có nguy cơ XSS`,
                    message: `Gán trực tiếp biểu thức động vào \`[${attribute.name}]\` mà không qua sanitizer/pipe an toàn có thể dẫn đến lỗ hổng XSS.`,
                    suggestion:
                      'Tránh dùng `[innerHTML]`/`[outerHTML]`/`[srcdoc]` (dùng interpolation `{{ ... }}` thay thế), hoặc làm sạch HTML qua Pure Sanitize Pipe đã kiểm duyệt.',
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
            super.visitLetDeclaration(decl);
          }

          override visitDeferredBlock(deferred: TmplAstDeferredBlock): void {
            super.visitDeferredBlock(deferred);
          }

          override visitForLoopBlock(block: TmplAstForLoopBlock): void {
            const blockStartLine = block.sourceSpan.start.line + 1 + baseLineOffset;
            // Check method calls in `@for (item of getItems(); ...)` (S1-C4-06)
            inspectBindingAst(block.expression, blockStartLine);

            if (forTrackRule) {
              const trackSource = (block.trackBy.source ?? '').trim();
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
                !isPrimitiveLiteralArray(block.expression)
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
              const hasNgFor = template.templateAttrs.some(
                (attr) => attr.name === 'ngFor' || attr.name === 'ngForOf',
              );
              if (hasNgFor) {
                const hasTrackBy = template.templateAttrs.some(
                  (attr) => attr.name === 'ngForTrackBy',
                );
                const line = template.sourceSpan.start.line + 1 + baseLineOffset;
                if (!hasTrackBy && addedLines.has(line)) {
                  pushFinding(
                    {
                      id: `ast-ngfor-track-${runId}-${normPath}-${line}`,
                      runId,
                      unitId,
                      filePath: normPath,
                      line,
                      side: 'RIGHT',
                      category: forTrackRule.category,
                      severity: forTrackRule.severity,
                      source: 'ast-100',
                      ruleId: forTrackRule.id,
                      ruleName: forTrackRule.name,
                      title: 'Directive `*ngFor` thiếu hàm `trackBy`',
                      message:
                        'Sử dụng `*ngFor` không có `trackBy` khiến Angular hủy và tạo lại toàn bộ DOM node mỗi khi mảng dữ liệu cập nhật.',
                      suggestion:
                        'Chuyển sang `@for (item of items; track item.id)` hoặc thêm `trackBy: trackById` vào `*ngFor`.',
                      codeSnippet: snippetAt(contentLines, line),
                      decision: 'pending',
                      verified: true,
                      confidence: 1.0,
                    },
                    forTrackRule,
                  );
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
          if (/\*ngFor\s*=\s*["'][^"']*["']/.test(text) && !/trackBy\s*:/.test(text)) {
            pushFinding(
              {
                id: `ast-ngfor-track-${runId}-${normPath}-${ln}`,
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
                title: 'Directive `*ngFor` thiếu `trackBy`',
                message: 'Vòng lặp `*ngFor` thiếu `trackBy` gây re-create DOM không cần thiết.',
                suggestion: 'Chuyển sang `@for (...; track item.id)` hoặc thêm `trackBy`.',
                codeSnippet: text.trim(),
                decision: 'pending',
                verified: true,
                confidence: 1.0,
              },
              forTrackRule,
            );
          } else if (/@for\s*\([^)]*;\s*track\s+\$index\s*\)/.test(text)) {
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
          const interpMatches = strippedText.matchAll(/\{\{[^}]*\b([a-zA-Z_]\w*)\s*\(([^)]*)\)[^}]*\}\}/g);
          for (const m of interpMatches) {
            const fnName = m[1];
            const args = (m[2] ?? '').trim();
            if (fnName === '$any' || (!args && signalNames.has(fnName))) continue;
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
    const deletedAnchorNewLines = new Set<number>();
    for (const h of file.hunks) {
      let lastNewLn = Math.max(1, h.newStart);
      for (const l of h.lines) {
        if (l.newLineNumber !== null) {
          lastNewLn = l.newLineNumber;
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
        // Check `components/` BEFORE allowing `constants?/` so `components/.../constants/` is NOT exempted (S1-C4-25)
        const insideComponents = /(^|\/)components\//i.test(dir);
        const inSharedConst =
          !insideComponents &&
          (/(^|\/)(shared|core|common)\/constants?(\/|$)/i.test(dir) ||
            /(^|\/)constants?(\/|$)/i.test(dir) ||
            allowedConstDirs.some((d) => dir === d || dir.startsWith(`${d}/`)));
        violated = !inSharedConst;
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

      const pathViolated = hasCustomPathOverride
        ? (Boolean(modelPlacementRule.disallowedPaths?.length) &&
            matchesAnyPathPattern(normPath, modelPlacementRule.disallowedPaths)) ||
          (Boolean(modelPlacementRule.allowedPaths?.length) &&
            !matchesAnyPathPattern(normPath, modelPlacementRule.allowedPaths))
        : /(^|\/)(components|pages)\//i.test(normPath);

      if (pathViolated) {
        let shouldFlag = file.status === 'added' || file.status === 'renamed';
        let flagLine = firstAddedLine(addedLines);
        if (!shouldFlag && content && normPath.endsWith('.ts')) {
          const sf = getOrParseSourceFile(normPath, content, sourceFileCache);
          for (const stmt of sf.statements) {
            if (
              (ts.isInterfaceDeclaration(stmt) ||
                ts.isTypeAliasDeclaration(stmt) ||
                ts.isEnumDeclaration(stmt)) &&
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

      const crossFeatRule = ruleApplies('struct-cross-feature-import', normPath);
      const subscribeLeakRule = ruleApplies('ng-rxjs-subscribe-leak', normPath);
      const nestedSubRule = ruleApplies('ng-nested-subscribe', normPath);
      const missingOnPushRule = ruleApplies('ng-missing-onpush', normPath);
      const directHttpRule = ruleApplies('ng-component-direct-http', normPath);
      const anyRule = ruleApplies('ts-explicit-any-or-ignore', normPath);
      const consoleRule = ruleApplies('ts-console-log', normPath);
      const tsXssRule = ruleEnabledNotExcluded('ng-xss-innerhtml', normPath);

      const currentFeature = extractFeatureName(normPath);

      const checkCrossFeatureSpecifier = (spec: string, line: number): void => {
        if (!crossFeatRule || !currentFeature) return;
        if (file.status !== 'added' && !addedLines.has(line)) return;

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
                  id: `ast-cross-feat-${runId}-${normPath}-${line}`,
                  runId,
                  unitId,
                  filePath: normPath,
                  line,
                  side: 'RIGHT',
                  category: crossFeatRule.category,
                  severity: crossFeatRule.severity,
                  source: 'ast-100',
                  ruleId: crossFeatRule.id,
                  ruleName: crossFeatRule.name,
                  title: `Import chéo nội bộ từ feature \`${targetFeature}\` vào \`${currentFeature}\``,
                  message: `Feature \`${currentFeature}\` đang import trực tiếp file nội bộ \`${spec}\` thuộc feature \`${targetFeature}\`. Điều này gây coupling chặt giữa các feature module.`,
                  suggestion: `Chuyển symbol dùng chung sang \`shared/\` hoặc export qua public API \`features/${targetFeature}/index.ts\`.`,
                  codeSnippet: snippetAt(contentLines, line),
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

      // 3. struct-cross-feature-import (ImportDeclaration & ExportDeclaration)
      if (crossFeatRule && currentFeature) {
        for (const stmt of sf.statements) {
          if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
            checkCrossFeatureSpecifier(stmt.moduleSpecifier.text, lineOfNode(sf, stmt));
          } else if (
            ts.isExportDeclaration(stmt) &&
            stmt.moduleSpecifier &&
            ts.isStringLiteral(stmt.moduleSpecifier)
          ) {
            checkCrossFeatureSpecifier(stmt.moduleSpecifier.text, lineOfNode(sf, stmt));
          }
        }
      }

      // Walk full TS AST for remaining TS rules
      const subscribeStack: ts.CallExpression[] = [];
      const anyFindingsByLine = new Map<number, Finding>();
      const inlineTemplates: Array<{ template: string; baseLineOffset: number }> = [];

      const visitTs = (node: ts.Node): void => {
        let pushedSubscribe = false;

        // Dynamic import('...') cross-feature check (S1-C4-24)
        if (
          crossFeatRule &&
          currentFeature &&
          ts.isCallExpression(node) &&
          node.expression.kind === ts.SyntaxKind.ImportKeyword &&
          node.arguments[0] &&
          ts.isStringLiteral(node.arguments[0])
        ) {
          checkCrossFeatureSpecifier(node.arguments[0].text, lineOfNode(sf, node));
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
                const hasOnPush =
                  cdProp !== undefined &&
                  (ts.isShorthandPropertyAssignment(cdProp) ||
                    (ts.isPropertyAssignment(cdProp) && isOnPushExpression(cdProp.initializer)));

                if (!hasOnPush && isRangeTouchedByAddOrDel(decLine, decEndLine)) {
                  const githubSuggestion = buildOnPushGithubSuggestion(sf, dec, arg, contentLines);
                  const needsImportNote = !hasChangeDetectionStrategyImport(sf);
                  pushFinding(
                    {
                      id: `ast-onpush-${runId}-${normPath}-${decLine}`,
                      runId,
                      unitId,
                      filePath: normPath,
                      line: decLine,
                      side: 'RIGHT',
                      category: missingOnPushRule.category,
                      severity: missingOnPushRule.severity,
                      source: 'ast-100',
                      ruleId: missingOnPushRule.id,
                      ruleName: missingOnPushRule.name,
                      title: `Component \`${node.name?.text ?? ''}\` thiếu ChangeDetectionStrategy.OnPush`,
                      message:
                        'Component không khai báo `changeDetection: ChangeDetectionStrategy.OnPush`, khiến Angular kiểm tra lại toàn bộ cây component ở mỗi sự kiện.',
                      suggestion: needsImportNote
                        ? 'Import `ChangeDetectionStrategy` từ `@angular/core` và thêm `changeDetection: ChangeDetectionStrategy.OnPush` vào `@Component({ ... })`.'
                        : 'Thêm `changeDetection: ChangeDetectionStrategy.OnPush` vào `@Component({ ... })`.',
                      codeSnippet: snippetAt(contentLines, decLine),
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

          // Check direct HttpClient in constructor parameters
          if (directHttpRule) {
            for (const member of node.members) {
              if (ts.isConstructorDeclaration(member)) {
                for (const p of member.parameters) {
                  if (p.type?.getText(sf) === 'HttpClient') {
                    const line = lineOfNode(sf, p);
                    if (file.status === 'added' || addedLines.has(line)) {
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
                          message:
                            'Component vi phạm phân tầng kiến trúc khi inject trực tiếp `HttpClient` thay vì gọi qua Service hoặc Facade.',
                          suggestion:
                            'Tạo hoặc tái sử dụng một `@Injectable()` Service để gọi API, sau đó inject Service đó vào Component.',
                          codeSnippet: snippetAt(contentLines, line),
                          decision: 'pending',
                          verified: true,
                          confidence: 1.0,
                        },
                        directHttpRule,
                      );
                    }
                  }
                }
              }
            }
          }
        }

        // Direct DOM innerHTML / outerHTML assignment in TypeScript (S1-C4-07)
        if (
          tsXssRule &&
          ts.isBinaryExpression(node) &&
          node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
          ts.isPropertyAccessExpression(node.left) &&
          (node.left.name.text === 'innerHTML' || node.left.name.text === 'outerHTML')
        ) {
          const rhs = unwrapTsExpression(node.right);
          if (!ts.isStringLiteral(rhs) && !ts.isNoSubstitutionTemplateLiteral(rhs)) {
            const line = lineOfNode(sf, node);
            if (addedLines.has(line)) {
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
                  title: `Gán trực tiếp \`.${node.left.name.text} =\` có nguy cơ XSS`,
                  message: `Gán giá trị động vào \`.${node.left.name.text}\` bỏ qua Angular template sanitizer và có thể gây lỗ hổng XSS.`,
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

        // CallExpression checks: inject(HttpClient), bypassSecurityTrust*, .subscribe(), console.log()
        if (ts.isCallExpression(node)) {
          const calleeText = node.expression.getText(sf);

          // XSS sink: DomSanitizer.bypassSecurityTrustHtml / Script / Style / Url / ResourceUrl (S1-C4-07)
          if (
            tsXssRule &&
            ts.isPropertyAccessExpression(node.expression) &&
            /^bypassSecurityTrust(Html|Script|Style|Url|ResourceUrl)$/.test(node.expression.name.text)
          ) {
            const line = lineOfNode(sf, node);
            if (addedLines.has(line)) {
              const method = node.expression.name.text;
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
                  message: `Lời gọi \`${method}()\` vô hiệu hóa hoàn toàn cơ chế bảo vệ XSS tích hợp của Angular. Nếu đầu vào không được làm sạch chặt chẽ (vd DOMPurify), sẽ dẫn đến XSS nghiêm trọng.`,
                  suggestion: 'Loại bỏ `bypassSecurityTrust*` hoặc chỉ truyền HTML đã được sanitize tường minh qua thư viện được kiểm duyệt.',
                  codeSnippet: snippetAt(contentLines, line),
                  decision: 'pending',
                  verified: true,
                  confidence: 1.0,
                },
                tsXssRule,
              );
            }
          }

          // ng-component-direct-http via inject(HttpClient)
          if (
            directHttpRule &&
            calleeText === 'inject' &&
            node.arguments[0]?.getText(sf) === 'HttpClient'
          ) {
            const enclosingCls = findEnclosingClass(node);
            if (enclosingCls && hasComponentDecorator(enclosingCls, sf, componentAliases)) {
              const line = lineOfNode(sf, node);
              if (file.status === 'added' || addedLines.has(line)) {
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
                    message:
                      'Component đang gọi `inject(HttpClient)` trực tiếp, vi phạm phân tầng kiến trúc Angular.',
                    suggestion:
                      'Đưa logic gọi HTTP vào Service/Facade riêng và inject Service đó vào Component.',
                    codeSnippet: snippetAt(contentLines, line),
                    decision: 'pending',
                    verified: true,
                    confidence: 1.0,
                  },
                  directHttpRule,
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
            const fullCallStartLine = lineOfNode(sf, node);
            const fullCallEndLine = sf.getLineAndCharacterOfPosition(node.getEnd()).line + 1;

            // ng-nested-subscribe
            if (nestedSubRule && subscribeStack.length > 0 && addedLines.has(subLine)) {
              pushFinding(
                {
                  id: `ast-nested-sub-${runId}-${normPath}-${subLine}`,
                  runId,
                  unitId,
                  filePath: normPath,
                  line: subLine,
                  side: 'RIGHT',
                  category: nestedSubRule.category,
                  severity: nestedSubRule.severity,
                  source: 'ast-100',
                  ruleId: nestedSubRule.id,
                  ruleName: nestedSubRule.name,
                  title: 'Nested .subscribe() bên trong callback của .subscribe()',
                  message:
                    'Lồng `.subscribe()` bên trong `.subscribe()` dễ gây race condition, memory leak và khó kiểm soát thứ tự hủy stream.',
                  suggestion:
                    'Chuyển sang RxJS higher-order operator như `switchMap`, `concatMap`, `exhaustMap` hoặc `mergeMap` trong `.pipe(...)`.',
                  codeSnippet: snippetAt(contentLines, subLine),
                  decision: 'pending',
                  verified: true,
                  confidence: 1.0,
                },
                nestedSubRule,
              );
            }

            // ng-rxjs-subscribe-leak (check touched range across full .pipe().subscribe() chain!)
            if (subscribeLeakRule && isRangeTouchedByAddOrDel(fullCallStartLine, fullCallEndLine)) {
              const finiteObs = isKnownFiniteObservable(node, sf);
              const safePipe = hasSafeUnsubscribePipe(node);
              const enclosingCls = findEnclosingClass(node);
              const subTarget = extractSubscriptionTarget(node);
              const safeNgOnDestroy =
                enclosingCls !== undefined &&
                subTarget !== null &&
                classHasUnsubscribeForTargetInNgOnDestroy(enclosingCls, subTarget, sf);
              const safeDestroyRef = isCleanedUpByDestroyRefOnDestroy(
                node,
                subTarget,
                enclosingCls,
                sf,
              );

              if (!finiteObs && !safePipe && !safeNgOnDestroy && !safeDestroyRef) {
                pushFinding(
                  {
                    id: `ast-sub-leak-${runId}-${normPath}-${subLine}`,
                    runId,
                    unitId,
                    filePath: normPath,
                    line: subLine,
                    side: 'RIGHT',
                    category: subscribeLeakRule.category,
                    severity: subscribeLeakRule.severity,
                    source: 'ast-100',
                    ruleId: subscribeLeakRule.id,
                    ruleName: subscribeLeakRule.name,
                    title: 'RxJS .subscribe() không có cơ chế hủy subscription (Memory Leak)',
                    message:
                      'Lời gọi `.subscribe()` trong Component/Directive không đi kèm `takeUntilDestroyed()`, `takeUntil()`, `first()`, `take(1)` hoặc hủy subscription trong `ngOnDestroy()`.',
                    suggestion:
                      'Bổ sung `.pipe(takeUntilDestroyed(this.destroyRef))` (hoặc `async` pipe / `toSignal()`) trước `.subscribe()`.',
                    codeSnippet: snippetAt(contentLines, subLine),
                    decision: 'pending',
                    verified: true,
                    confidence: 1.0,
                  },
                  subscribeLeakRule,
                );
              }
            }

            subscribeStack.push(node);
            pushedSubscribe = true;
          }

          // ts-console-log
          if (
            consoleRule &&
            ts.isPropertyAccessExpression(node.expression) &&
            node.expression.expression.getText(sf) === 'console' &&
            (node.expression.name.text === 'log' || node.expression.name.text === 'debug')
          ) {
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
                  title: `Còn sót \`console.${node.expression.name.text}()\` trong code`,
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
        // Exempt `(...args: any[]) => infer R` inside conditional utility type constraints (S1-C4-28).
        if (anyRule && node.kind === ts.SyntaxKind.AnyKeyword) {
          let inConditionalConstraint = false;
          let anc: ts.Node | undefined = node.parent;
          while (anc && !ts.isSourceFile(anc)) {
            if (ts.isConditionalTypeNode(anc)) {
              const nodeStart = node.getStart(sf);
              if (
                nodeStart >= anc.extendsType.getStart(sf) &&
                nodeStart <= anc.extendsType.getEnd()
              ) {
                inConditionalConstraint = true;
                break;
              }
            }
            anc = anc.parent;
          }
          if (!inConditionalConstraint) {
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

        if (pushedSubscribe) {
          subscribeStack.pop();
        }
      };

      visitTs(sf);

      // Run HTML template rules on inline `@Component({ template: \`...\` })` (S1-C4-08)
      if (inlineTemplates.length > 0) {
        const inlineMethodRule = ruleEnabledNotExcluded('ng-template-method-call', normPath);
        const inlineForRule = ruleEnabledNotExcluded('ng-for-missing-track', normPath);
        const inlineXssRule = ruleEnabledNotExcluded('ng-xss-innerhtml', normPath);
        if (inlineMethodRule || inlineForRule || inlineXssRule) {
          const inlineSignals = collectSignalNamesFromTs({ path: normPath, content }, sourceFileCache);
          for (const it of inlineTemplates) {
            inspectAngularTemplate({
              templateContent: it.template,
              normPath,
              unitId,
              contentLines,
              addedLines,
              baseLineOffset: it.baseLineOffset,
              signalNames: inlineSignals,
              tplMethodRule: inlineMethodRule,
              forTrackRule: inlineForRule,
              xssRule: inlineXssRule,
            });
          }
        }
      }

      // Check @ts-ignore / @ts-nocheck ONLY inside actual TS comments (never string literals — S1-C4-28)
      if (anyRule) {
        const lines = contentLines ?? [];
        const commentScanner = ts.createScanner(
          ts.ScriptTarget.Latest,
          /* skipTrivia */ false,
          ts.LanguageVariant.Standard,
          content,
        );
        let prevKind: ts.SyntaxKind | null = null;
        let tok = commentScanner.scan();
        while (tok !== ts.SyntaxKind.EndOfFileToken) {
          if (
            (tok === ts.SyntaxKind.SlashToken || tok === ts.SyntaxKind.SlashEqualsToken) &&
            canPrecedeRegexLiteral(prevKind)
          ) {
            tok = commentScanner.reScanSlashToken();
          }
          if (
            tok === ts.SyntaxKind.SingleLineCommentTrivia ||
            tok === ts.SyntaxKind.MultiLineCommentTrivia
          ) {
            const cmtText = commentScanner.getTokenText();
            const match = /@ts-ignore\b|@ts-nocheck\b/.exec(cmtText);
            if (match) {
              const absOffset = commentScanner.getTokenPos() + match.index;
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
                  title: 'Sử dụng `@ts-ignore` / `@ts-nocheck` bỏ qua lỗi biên dịch',
                  message:
                    'Chỉ thị `@ts-ignore` che giấu lỗi type thực sự thay vì sửa đúng kiểu dữ liệu.',
                  suggestion: 'Xóa `@ts-ignore` và sửa lại type annotation cho đúng (hoặc dùng `@ts-expect-error` kèm lý do nếu thực sự bất khả kháng).',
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
        let signalNames = signalNamesCache.get(compBase);
        if (!signalNames) {
          let tsInfo = tsByCompBase.get(compBase);
          // HTML-only PR fix: load sibling .component.ts or Angular 19 .ts directly from disk
          if (!tsInfo && effectiveRepoPath) {
            const candidateRels = /\.component\.html$/i.test(normPath)
              ? [normPath.replace(/\.component\.html$/i, '.component.ts')]
              : [normPath.replace(/\.html$/i, '.ts')];
            for (const siblingRel of candidateRels) {
              const siblingAbs = path.join(effectiveRepoPath, siblingRel);
              try {
                if (fs.existsSync(siblingAbs)) {
                  const diskContent = fs.readFileSync(siblingAbs, 'utf8');
                  tsInfo = { path: siblingRel, content: diskContent };
                  tsByCompBase.set(compBase, tsInfo);
                  break;
                }
              } catch {
                // ignore unreadable sibling file
              }
            }
          }
          signalNames = collectSignalNamesFromTs(tsInfo, sourceFileCache);
          signalNamesCache.set(compBase, signalNames);
        }

        inspectAngularTemplate({
          templateContent: content,
          normPath,
          unitId,
          contentLines,
          addedLines,
          baseLineOffset: 0,
          signalNames,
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
      const isTokenFile = /(variables|tokens|theme|palette|colors)/i.test(baseLower);
      if (!isTokenFile) {
        const rawLines = contentLines ?? [];
        // Strip multi-line /* ... */ and single-line // comments while preserving line numbers (S1-C4-28)
        const strippedLines = stripNonTsComments(normPath, content).split('\n');
        const scssHexFindingsByLine = new Map<number, Finding>();
        for (const ln of addedLines) {
          if (scssHexFindingsByLine.has(ln)) continue;
          const rawLine = rawLines[ln - 1] ?? '';
          const strippedLine = strippedLines[ln - 1] ?? '';
          const trimmed = strippedLine.trim();
          if (!trimmed) continue;
          // Skip CSS custom property or SCSS variable definition lines
          if (/^\s*(--|\$)[a-zA-Z0-9_-]+\s*:/.test(strippedLine)) {
            continue;
          }
          // Ignore hex inside `var(--token, #fallback)` and `url('/sprite.svg#fff')` (S1-C4-28)
          const sanitizedForHex = strippedLine
            .replace(/var\s*\([^)]*\)/gi, ' ')
            .replace(/url\s*\([^)]*\)/gi, ' ');
          const hexMatch = sanitizedForHex.match(/#([0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})\b/);
          if (hexMatch) {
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
              title: `Hardcode mã màu \`${hexMatch[0]}\` trong SCSS`,
              message: `Sử dụng mã màu HEX trực tiếp \`${hexMatch[0]}\` làm khó bảo trì theme và phá vỡ sự đồng nhất Design System.`,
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
      const stripped = normPath.endsWith('.ts') || normPath.endsWith('.js')
        ? stripTsCommentsAndStrings(content)
        : stripNonTsComments(normPath, content);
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
                source: 'ast-100',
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
                confidence: 1.0,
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
            source: 'ast-100',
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
            confidence: 1.0,
          },
          structRule,
        );
      }
    }
  }

  return stripInlineIgnoredFindings(findings, filesByPath);
}
