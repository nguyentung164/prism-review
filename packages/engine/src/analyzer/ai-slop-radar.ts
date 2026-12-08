import { execFile as execFileCb } from 'node:child_process';
import { promisify } from 'node:util';
import ts from 'typescript';
import type {
  AiSlopRadarReport,
  AiSlopSignal,
  AiSlopSignalKind,
  AiSlopUnitScore,
  AngularUnit,
  ParsedFileDiff,
  ReviewRun,
} from '@prism/shared';

const execFile = promisify(execFileCb);

const SAFE_GIT_REF_RE = /^[A-Za-z0-9._/@~^+-]+$/;
const TS_JS_EXT_RE = /\.[cm]?[jt]sx?$/i;
const CODE_EXT_RE = /\.(?:[cm]?[jt]sx?|s?css|less)$/i;
const SPEC_FILE_RE = /\.(?:spec|test|e2e-spec|e2e\.spec)\.[cm]?[jt]sx?$/i;
const SPEC_DIR_RE = /(?:^|\/)(?:__tests__|tests|e2e)\//i;

const DISABLED_TEST_RE =
  /\b(?:it|test|describe|suite)\s*\.\s*(?:skip|fixme)\s*\(|\b(?:xit|xdescribe|xtest)\s*\(/;
const ASSERTION_CALL_RE = /\bexpect(?:Async)?\s*\(|\bassert(?:\.[A-Za-z_$][\w$]*)?\s*\(/;
const STRUCTURAL_MATCHER_RE =
  /\.(?:toEqual|toStrictEqual|toMatchObject|toContainEqual|toMatchSnapshot|toMatchInlineSnapshot)\s*\(|\bassert\.(?:deepStrictEqual|deepEqual)\s*\(/;

// Only match genuinely mechanical AI narration (avoid normal human explanatory / ADR comments)
const AI_NARRATION_PATTERNS: RegExp[] = [
  /^\/\/\s*(?:step|phase|stage)\s+\d+\s*[:.-]/i,
  /^\/\/\s*(?:initialize|init|create|define|declare|setup|set up|configure)\s+(?:the|a|an|our|new)\s+(?:result|output|array|list|object|map|set|helper|wrapper|variable|counter|state)\b/i,
  /^\/\/\s*(?:helper|utility)\s+(?:function|method|class)\s+(?:to|for)\b/i,
  /^\/\/\s*(?:loop|iterate)\s+(?:through|over)\s+(?:all|each|the)\b/i,
  /^\/\/\s*(?:return|returning)\s+(?:the\s+)?(?:result|value|response|data|output|array|object|list|items)\s*\.?$/i,
  /^\/\/\s*(?:import|export)\s+(?:the|necessary|required)\b/i,
  /^\/\/\s*(?:start|end)\s+of\b/i,
];

const DIRECTIVE_COMMENT_RE =
  /^(?:\/\/\s*(?:@ts-|eslint-|prism-ignore|prettier-ignore|vitest-|istanbul|c8|v8|region|endregion)|\/\/\/\s*<reference|\/\*\s*(?:eslint|istanbul|c8|v8|@preserve))/i;

// Legitimate human engineering context (ADRs, tickets, rationale, edge-case notes, warnings, licenses)
const HUMAN_CONTEXT_COMMENT_RE =
  /\b(?:ADR[- ]?\d+|RFC[- ]?\d+|[A-Z]{2,10}-\d+|TODO|FIXME|NOTE|WARNING|IMPORTANT|HACK|SECURITY|BUG|WORKAROUND|because|due to|edge case|per spec|compatibility|invariant|regression|copyright|spdx-license-identifier|@license)\b|https?:\/\/|#[0-9]+/i;
const COMMENT_DIVIDER_RE = /^\/\/\s*[-=*_~#]{3,}\s*$/;

const READABILITY_HELPER_PREFIX_RE =
  /^(?:is|has|can|should|clamp|round|normalize|parse|build|compute|calc|validate|sanitize|ensure|resolve|extract|map|to)[A-Z_]/;

const REGEX_PRECEDING_KINDS = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.OpenParenToken,
  ts.SyntaxKind.OpenBracketToken,
  ts.SyntaxKind.OpenBraceToken,
  ts.SyntaxKind.CommaToken,
  ts.SyntaxKind.SemicolonToken,
  ts.SyntaxKind.ColonToken,
  ts.SyntaxKind.QuestionToken,
  ts.SyntaxKind.QuestionQuestionToken,
  ts.SyntaxKind.EqualsToken,
  ts.SyntaxKind.PlusEqualsToken,
  ts.SyntaxKind.MinusEqualsToken,
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.EqualsGreaterThanToken,
  ts.SyntaxKind.ExclamationToken,
  ts.SyntaxKind.TildeToken,
  ts.SyntaxKind.AmpersandAmpersandToken,
  ts.SyntaxKind.BarBarToken,
  ts.SyntaxKind.ReturnKeyword,
  ts.SyntaxKind.CaseKeyword,
  ts.SyntaxKind.ThrowKeyword,
  ts.SyntaxKind.AwaitKeyword,
  ts.SyntaxKind.YieldKeyword,
  ts.SyntaxKind.TypeOfKeyword,
  ts.SyntaxKind.VoidKeyword,
  ts.SyntaxKind.DeleteKeyword,
  ts.SyntaxKind.InKeyword,
  ts.SyntaxKind.OfKeyword,
  ts.SyntaxKind.InstanceOfKeyword,
  ts.SyntaxKind.NewKeyword,
  ts.SyntaxKind.ElseKeyword,
  ts.SyntaxKind.DoKeyword,
]);

const EXEMPT_ABSTRACTION_SUFFIXES = [
  'Component',
  'Directive',
  'Pipe',
  'Service',
  'Guard',
  'Interceptor',
  'Module',
  'Controller',
  'Resolver',
  'Provider',
  'Error',
  'Exception',
  'Dto',
  'Entity',
];

const EXEMPT_ABSTRACTION_NAMES = new Set([
  'main',
  'bootstrap',
  'setup',
  'teardown',
  'ngOnInit',
  'ngOnDestroy',
  'ngOnChanges',
  'ngAfterViewInit',
  'render',
]);

function normalizePath(p: string): string {
  return p.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
}

function isValidGitRef(ref: string): boolean {
  const trimmed = ref.trim();
  if (!trimmed || trimmed.length > 200) return false;
  if (trimmed.startsWith('-')) return false;
  if (trimmed.includes('..') || trimmed.includes('@{') || trimmed.includes('\\')) return false;
  return SAFE_GIT_REF_RE.test(trimmed);
}

function getScriptKind(filePath: string): ts.ScriptKind {
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.tsx')) return ts.ScriptKind.TSX;
  if (lower.endsWith('.jsx')) return ts.ScriptKind.JSX;
  if (lower.endsWith('.js') || lower.endsWith('.mjs') || lower.endsWith('.cjs')) {
    return ts.ScriptKind.JS;
  }
  return ts.ScriptKind.TS;
}

function isSpecFile(file: ParsedFileDiff): boolean {
  if (file.role === 'spec') return true;
  const norm = normalizePath(file.path);
  return SPEC_FILE_RE.test(norm) || SPEC_DIR_RE.test(norm);
}

interface AddedLineEntry {
  lineNumber: number;
  content: string;
}

function getAddedLines(file: ParsedFileDiff): AddedLineEntry[] {
  const entries: AddedLineEntry[] = [];
  for (const hunk of file.hunks) {
    for (const line of hunk.lines) {
      if (line.type === 'add' && line.newLineNumber != null) {
        entries.push({ lineNumber: line.newLineNumber, content: line.content });
      }
    }
  }
  if (entries.length === 0 && file.status === 'added' && file.newContent) {
    const rawLines = file.newContent.split(/\r?\n/);
    for (let i = 0; i < rawLines.length; i++) {
      entries.push({ lineNumber: i + 1, content: rawLines[i] });
    }
  }
  return entries;
}

/**
 * Reconstructs parseable source text for TypeScript AST inspection while preserving
 * 1-based new-file line numbers so AST positions match PR diff lines accurately.
 */
function getFileSourceForAst(file: ParsedFileDiff): string | null {
  if (typeof file.newContent === 'string' && file.newContent.length > 0) {
    return file.newContent;
  }
  if (file.hunks.length === 0) return null;

  let maxLine = 0;
  for (const hunk of file.hunks) {
    for (const line of hunk.lines) {
      if (line.type !== 'del' && line.newLineNumber != null && line.newLineNumber > maxLine) {
        maxLine = line.newLineNumber;
      }
    }
  }
  if (maxLine === 0) return null;

  const cap = Math.min(maxLine, 20_000);
  const lines = new Array<string>(cap).fill('');
  for (const hunk of file.hunks) {
    // Skip hunks with unbalanced backticks (interior of a multi-line template literal whose opener is outside the hunk)
    const hunkText = hunk.lines
      .filter((l) => l.type !== 'del')
      .map((l) => l.content)
      .join('\n');
    let backticks = 0;
    for (let i = 0; i < hunkText.length; i++) {
      if (hunkText[i] === '\\') {
        i++;
        continue;
      }
      if (hunkText[i] === '`') backticks++;
    }
    if (backticks % 2 === 1) continue;

    for (const line of hunk.lines) {
      if (line.type !== 'del' && line.newLineNumber != null && line.newLineNumber >= 1 && line.newLineNumber <= cap) {
        lines[line.newLineNumber - 1] = line.content;
      }
    }
  }
  return lines.join('\n');
}

function overlapsAddedLines(
  startLine: number,
  endLine: number,
  addedLineNumbers: Set<number>,
): boolean {
  if (addedLineNumbers.size === 0) return false;
  for (let l = startLine; l <= endLine; l++) {
    if (addedLineNumbers.has(l)) return true;
  }
  return false;
}

function hasExportModifier(node: ts.Node): boolean {
  if (!ts.canHaveModifiers(node)) return false;
  const modifiers = ts.getModifiers(node);
  return Boolean(modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
}

function splitLineCodeAndComments(line: string): { codeOnly: string; comments: string[] } {
  const codeChars: string[] = [];
  const comments: string[] = [];
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  let inRegex = false;
  let inRegexCharClass = false;
  let lastNonWsCodeChar = '';
  let lastWord = '';
  let i = 0;

  const canStartRegex = (): boolean => {
    if (!lastNonWsCodeChar) return true;
    if ('([{:;,=!?&|+-*~^<>'.includes(lastNonWsCodeChar)) return true;
    return /^(?:return|case|throw|in|of|typeof|void|delete|new|else|do|yield|await)$/.test(
      lastWord,
    );
  };

  while (i < line.length) {
    const ch = line[i];
    const next = line[i + 1];

    if (inSingle) {
      if (ch === '\\' && i + 1 < line.length) {
        codeChars.push(' ', ' ');
        i += 2;
        continue;
      }
      if (ch === "'") inSingle = false;
      codeChars.push(' ');
      i++;
      continue;
    }

    if (inDouble) {
      if (ch === '\\' && i + 1 < line.length) {
        codeChars.push(' ', ' ');
        i += 2;
        continue;
      }
      if (ch === '"') inDouble = false;
      codeChars.push(' ');
      i++;
      continue;
    }

    if (inTemplate) {
      if (ch === '\\' && i + 1 < line.length) {
        codeChars.push(' ', ' ');
        i += 2;
        continue;
      }
      if (ch === '`') inTemplate = false;
      codeChars.push(' ');
      i++;
      continue;
    }

    if (inRegex) {
      if (ch === '\\' && i + 1 < line.length) {
        codeChars.push(' ', ' ');
        i += 2;
        continue;
      }
      if (inRegexCharClass) {
        if (ch === ']') inRegexCharClass = false;
      } else if (ch === '[') {
        inRegexCharClass = true;
      } else if (ch === '/') {
        inRegex = false;
        codeChars.push(' ');
        i++;
        // Skip trailing regex flags (`gimsuy`)
        while (i < line.length && /[a-z]/i.test(line[i])) {
          codeChars.push(' ');
          i++;
        }
        lastNonWsCodeChar = '/';
        lastWord = '';
        continue;
      }
      codeChars.push(' ');
      i++;
      continue;
    }

    if (ch === '/' && next === '/') {
      comments.push(line.slice(i + 2).trim());
      break;
    }

    if (ch === '/' && next === '*') {
      const closeIdx = line.indexOf('*/', i + 2);
      if (closeIdx >= 0) {
        comments.push(line.slice(i + 2, closeIdx).trim());
        codeChars.push(' ');
        i = closeIdx + 2;
        continue;
      }
      comments.push(line.slice(i + 2).trim());
      break;
    }

    if (ch === '/' && next !== '/' && next !== '*' && canStartRegex()) {
      inRegex = true;
      inRegexCharClass = false;
      codeChars.push(' ');
      i++;
      continue;
    }

    if (ch === "'") {
      inSingle = true;
      codeChars.push(' ');
      lastNonWsCodeChar = "'";
      lastWord = '';
      i++;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      codeChars.push(' ');
      lastNonWsCodeChar = '"';
      lastWord = '';
      i++;
      continue;
    }
    if (ch === '`') {
      inTemplate = true;
      codeChars.push(' ');
      lastNonWsCodeChar = '`';
      lastWord = '';
      i++;
      continue;
    }

    codeChars.push(ch);
    if (!/\s/.test(ch)) {
      lastNonWsCodeChar = ch;
      if (/[A-Za-z0-9_$]/.test(ch)) {
        lastWord += ch;
      } else {
        lastWord = '';
      }
    } else if (lastWord && lastNonWsCodeChar && !/[A-Za-z0-9_$]/.test(lastNonWsCodeChar)) {
      lastWord = '';
    }
    i++;
  }

  return { codeOnly: codeChars.join(''), comments };
}

interface ScannedTsInfo {
  /** 1:1 line-preserving source with all string/template/regex literals and comments replaced by spaces */
  maskedLines: string[];
  /** Real TypeScript comment tokens (never inside string/template/regex literals) */
  comments: Array<{
    startLine: number;
    endLine: number;
    rawText: string;
    isMultiLine: boolean;
    isJsDoc: boolean;
  }>;
  /** 1-based line numbers containing at least one non-trivia code token */
  codeLineNumbers: Set<number>;
}

/**
 * Lexical TypeScript/JS scanner that masks string, template, and regex literals alongside comments
 * while collecting exact real comment tokens so patterns inside literals NEVER trigger false slop signals (K5-P2-15).
 */
function scanTsSourceForSlop(
  sourceText: string,
  filePath: string,
  sf: ts.SourceFile,
): ScannedTsInfo {
  const chars = sourceText.split('');
  const comments: ScannedTsInfo['comments'] = [];
  const codeLineNumbers = new Set<number>();

  const blankRange = (start: number, end: number): void => {
    for (let i = start; i < end; i++) {
      if (chars[i] !== '\n' && chars[i] !== '\r') {
        chars[i] = ' ';
      }
    }
  };

  const lower = filePath.toLowerCase();
  const variant =
    lower.endsWith('.tsx') || lower.endsWith('.jsx')
      ? ts.LanguageVariant.JSX
      : ts.LanguageVariant.Standard;
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, variant, sourceText);
  const templateBraceDepthStack: number[] = [];
  let prevNonTriviaKind: ts.SyntaxKind | null = null;

  while (true) {
    let kind = scanner.scan();
    if (kind === ts.SyntaxKind.EndOfFileToken) break;
    if (kind === ts.SyntaxKind.WhitespaceTrivia || kind === ts.SyntaxKind.NewLineTrivia) {
      continue;
    }

    if (
      (kind === ts.SyntaxKind.SlashToken || kind === ts.SyntaxKind.SlashEqualsToken) &&
      (prevNonTriviaKind === null || REGEX_PRECEDING_KINDS.has(prevNonTriviaKind))
    ) {
      kind = scanner.reScanSlashToken();
    }

    if (kind === ts.SyntaxKind.TemplateHead) {
      blankRange(scanner.getTokenPos(), scanner.getTextPos());
      templateBraceDepthStack.push(0);
      const startLn = sf.getLineAndCharacterOfPosition(scanner.getTokenStart()).line + 1;
      codeLineNumbers.add(startLn);
      prevNonTriviaKind = kind;
      continue;
    }

    if (kind === ts.SyntaxKind.OpenBraceToken) {
      if (templateBraceDepthStack.length > 0) {
        templateBraceDepthStack[templateBraceDepthStack.length - 1]++;
      }
      codeLineNumbers.add(sf.getLineAndCharacterOfPosition(scanner.getTokenStart()).line + 1);
      prevNonTriviaKind = kind;
      continue;
    }

    if (kind === ts.SyntaxKind.CloseBraceToken) {
      if (templateBraceDepthStack.length > 0) {
        if (templateBraceDepthStack[templateBraceDepthStack.length - 1] === 0) {
          kind = scanner.reScanTemplateToken(false);
          blankRange(scanner.getTokenPos(), scanner.getTextPos());
          if (kind === ts.SyntaxKind.TemplateTail) {
            templateBraceDepthStack.pop();
          }
          codeLineNumbers.add(sf.getLineAndCharacterOfPosition(scanner.getTokenStart()).line + 1);
          prevNonTriviaKind = kind;
          continue;
        }
        templateBraceDepthStack[templateBraceDepthStack.length - 1]--;
      }
      codeLineNumbers.add(sf.getLineAndCharacterOfPosition(scanner.getTokenStart()).line + 1);
      prevNonTriviaKind = kind;
      continue;
    }

    if (
      kind === ts.SyntaxKind.SingleLineCommentTrivia ||
      kind === ts.SyntaxKind.MultiLineCommentTrivia
    ) {
      const tokStart = scanner.getTokenStart();
      const tokEnd = scanner.getTextPos();
      const rawText = scanner.getTokenText();
      const startLine = sf.getLineAndCharacterOfPosition(tokStart).line + 1;
      const endLine = sf.getLineAndCharacterOfPosition(Math.max(tokStart, tokEnd - 1)).line + 1;
      const isMultiLine = kind === ts.SyntaxKind.MultiLineCommentTrivia;
      const isJsDoc = isMultiLine && rawText.startsWith('/**') && !rawText.startsWith('/***');
      comments.push({ startLine, endLine, rawText, isMultiLine, isJsDoc });
      blankRange(scanner.getTokenPos(), tokEnd);
      continue;
    }

    if (
      kind === ts.SyntaxKind.StringLiteral ||
      kind === ts.SyntaxKind.NoSubstitutionTemplateLiteral ||
      kind === ts.SyntaxKind.RegularExpressionLiteral
    ) {
      const startLine = sf.getLineAndCharacterOfPosition(scanner.getTokenStart()).line + 1;
      const endLine =
        sf.getLineAndCharacterOfPosition(Math.max(scanner.getTokenStart(), scanner.getTextPos() - 1))
          .line + 1;
      for (let ln = startLine; ln <= endLine; ln++) {
        codeLineNumbers.add(ln);
      }
      blankRange(scanner.getTokenPos(), scanner.getTextPos());
      prevNonTriviaKind = kind;
      continue;
    }

    codeLineNumbers.add(sf.getLineAndCharacterOfPosition(scanner.getTokenStart()).line + 1);
    prevNonTriviaKind = kind;
  }

  return {
    maskedLines: chars.join('').split(/\r?\n/),
    comments,
    codeLineNumbers,
  };
}

function isCommentOnlyLine(trimmed: string, inBlockComment = false): boolean {
  if (trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed === '*/') {
    return true;
  }
  if (inBlockComment) {
    return true;
  }
  // Match JSDoc/block-comment continuation `* ...` ONLY (never CSS universal selectors like `*:focus`, `*:hover`, `* {`)
  return trimmed === '*' || /^\*\s/.test(trimmed);
}

/**
 * Checks whether a 1-line helper function/arrow body is a genuinely trivial passthrough/template wrapper
 * (vs a concise readability helper containing branching, math, regex, or chained transforms).
 */
function isTrivialSingleLineWrapperBody(body: ts.ConciseBody): boolean {
  let expr: ts.Expression | undefined;
  if (ts.isBlock(body)) {
    if (body.statements.length !== 1) return false;
    const only = body.statements[0];
    if (!ts.isReturnStatement(only) || !only.expression) return false;
    expr = only.expression;
  } else {
    expr = body;
  }

  let hasMeaningfulLogic = false;
  let callDepth = 0;
  const inspect = (n: ts.Node): void => {
    if (hasMeaningfulLogic) return;
    if (
      ts.isConditionalExpression(n) ||
      ts.isRegularExpressionLiteral(n) ||
      ts.isArrowFunction(n) ||
      ts.isFunctionExpression(n) ||
      ts.isBinaryExpression(n)
    ) {
      hasMeaningfulLogic = true;
      return;
    }
    if (ts.isCallExpression(n)) {
      callDepth++;
      if (callDepth >= 2) {
        hasMeaningfulLogic = true;
        return;
      }
      if (
        ts.isPropertyAccessExpression(n.expression) &&
        ts.isIdentifier(n.expression.expression) &&
        n.expression.expression.text === 'Math'
      ) {
        hasMeaningfulLogic = true;
        return;
      }
    }
    ts.forEachChild(n, inspect);
  };
  inspect(expr);
  return !hasMeaningfulLogic;
}

function collectFileExportedNames(sf: ts.SourceFile): Set<string> {
  const exported = new Set<string>();
  for (const stmt of sf.statements) {
    if (ts.isExportDeclaration(stmt) && stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
      for (const el of stmt.exportClause.elements) {
        exported.add((el.propertyName ?? el.name).text);
        exported.add(el.name.text);
      }
    } else if (ts.isExportAssignment(stmt) && ts.isIdentifier(stmt.expression)) {
      exported.add(stmt.expression.text);
    }
  }
  return exported;
}

function collectVisibleHunkLineNumbers(file: ParsedFileDiff): Set<number> {
  const visible = new Set<number>();
  for (const h of file.hunks) {
    for (const l of h.lines) {
      if (l.type !== 'del' && l.newLineNumber != null) {
        visible.add(l.newLineNumber);
      }
    }
  }
  return visible;
}

function collectDirectiveCommentsFromSource(
  sourceText: string,
  filePath: string,
  sf: ts.SourceFile,
  addedLineNumbers: Set<number>,
): Array<{ line: number; kind: string; weight: number }> {
  const hits: Array<{ line: number; kind: string; weight: number }> = [];
  const lower = filePath.toLowerCase();
  const variant =
    lower.endsWith('.tsx') || lower.endsWith('.jsx')
      ? ts.LanguageVariant.JSX
      : ts.LanguageVariant.Standard;
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, variant, sourceText);
  const templateBraceDepthStack: number[] = [];
  let prevNonTriviaKind: ts.SyntaxKind | null = null;

  const directivePatterns: Array<{ re: RegExp; kind: string; weight: number }> = [
    { re: /^@ts-nocheck\b/, kind: '@ts-nocheck', weight: 2 },
    { re: /^@ts-ignore\b/, kind: '@ts-ignore', weight: 1 },
    { re: /^eslint-disable(?:-next-line|-line)?\b/, kind: 'eslint-disable', weight: 1 },
  ];

  while (true) {
    let kind = scanner.scan();
    if (kind === ts.SyntaxKind.EndOfFileToken) break;
    if (kind === ts.SyntaxKind.WhitespaceTrivia || kind === ts.SyntaxKind.NewLineTrivia) {
      continue;
    }

    if (kind === ts.SyntaxKind.TemplateHead) {
      templateBraceDepthStack.push(0);
    } else if (kind === ts.SyntaxKind.OpenBraceToken && templateBraceDepthStack.length > 0) {
      templateBraceDepthStack[templateBraceDepthStack.length - 1]++;
    } else if (kind === ts.SyntaxKind.CloseBraceToken && templateBraceDepthStack.length > 0) {
      if (templateBraceDepthStack[templateBraceDepthStack.length - 1] === 0) {
        kind = scanner.reScanTemplateToken(false);
        if (kind === ts.SyntaxKind.TemplateTail) {
          templateBraceDepthStack.pop();
        }
      } else {
        templateBraceDepthStack[templateBraceDepthStack.length - 1]--;
      }
    }

    if (
      (kind === ts.SyntaxKind.SlashToken || kind === ts.SyntaxKind.SlashEqualsToken) &&
      (prevNonTriviaKind === null || REGEX_PRECEDING_KINDS.has(prevNonTriviaKind))
    ) {
      kind = scanner.reScanSlashToken();
    }

    if (
      kind === ts.SyntaxKind.SingleLineCommentTrivia ||
      kind === ts.SyntaxKind.MultiLineCommentTrivia
    ) {
      const startPos = scanner.getTokenStart();
      const lineNum = sf.getLineAndCharacterOfPosition(startPos).line + 1;
      if (addedLineNumbers.has(lineNum)) {
        const raw = scanner.getTokenText();
        const inner =
          kind === ts.SyntaxKind.SingleLineCommentTrivia
            ? raw.slice(2).trim()
            : raw.slice(2, raw.endsWith('*/') ? -2 : undefined).trim();
        for (const dp of directivePatterns) {
          if (dp.re.test(inner)) {
            hits.push({ line: lineNum, kind: dp.kind, weight: dp.weight });
          }
        }
      }
      continue;
    }

    prevNonTriviaKind = kind;
  }

  return hits;
}

function isUndefinedExpr(expr: ts.Expression): boolean {
  if (ts.isIdentifier(expr) && expr.text === 'undefined') return true;
  if (ts.isVoidExpression(expr)) return true;
  if (ts.isParenthesizedExpression(expr)) return isUndefinedExpr(expr.expression);
  return false;
}

function hasAnyDecorator(node: ts.Node): boolean {
  if (!ts.canHaveDecorators(node)) return false;
  const decorators = ts.getDecorators(node);
  return Boolean(decorators && decorators.length > 0);
}

function countNonEmptyLines(text: string): number {
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && l !== '{' && l !== '}' && !isCommentOnlyLine(l)).length;
}

function countWholeWordOccurrences(corpus: string, identifier: string): number {
  if (!identifier) return 0;
  const escaped = identifier.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(?<![A-Za-z0-9_$])${escaped}(?![A-Za-z0-9_$])`, 'g');
  let count = 0;
  while (re.exec(corpus) !== null) {
    count++;
    if (count > 4) break; // early exit once clearly reused
  }
  return count;
}

function isLikelyJsxComponent(name: string, node: ts.Node): boolean {
  if (!/^[A-Z]/.test(name)) return false;
  let foundJsx = false;
  const walk = (n: ts.Node): void => {
    if (foundJsx) return;
    if (ts.isJsxElement(n) || ts.isJsxSelfClosingElement(n) || ts.isJsxFragment(n)) {
      foundJsx = true;
      return;
    }
    ts.forEachChild(n, walk);
  };
  walk(node);
  return foundJsx;
}

/**
 * Safely collects how many commits in `baseRef..headRef` touched each file.
 * Returns `{}` on invalid refs or non-git errors so callers never crash.
 */
export async function collectPrCommitTouchCounts(
  repoPath: string,
  baseRef: string,
  headRef: string,
): Promise<Record<string, number>> {
  if (!repoPath?.trim() || !isValidGitRef(baseRef) || !isValidGitRef(headRef)) {
    return {};
  }

  try {
    const range = `${baseRef.trim()}..${headRef.trim()}`;
    const { stdout } = await execFile(
      'git',
      ['-C', repoPath, 'log', '--name-only', '--pretty=format:', range],
      {
        timeout: 8000,
        maxBuffer: 8 * 1024 * 1024,
      },
    );

    const counts: Record<string, number> = {};
    for (const rawLine of stdout.split(/\r?\n/)) {
      const norm = normalizePath(rawLine);
      if (!norm) continue;
      counts[norm] = (counts[norm] ?? 0) + 1;
    }
    return counts;
  } catch {
    return {};
  }
}

export interface AnalyzeAiSlopOptions {
  commitTouchCounts?: Record<string, number>;
}

/**
 * Deterministic, ultra-fast (<50ms, $0) AI Slop Radar analyzer.
 * Detects 7 genuine AI-generated code anti-patterns across PR diff hunks & findings.
 */
export function analyzeAiSlopRadar(
  run: ReviewRun,
  options?: AnalyzeAiSlopOptions,
): AiSlopRadarReport {
  const generatedAt = new Date().toISOString();
  const signals: AiSlopSignal[] = [];
  let signalSeq = 1;

  const pushSignal = (input: Omit<AiSlopSignal, 'id'>): void => {
    signals.push({
      id: `slop-${signalSeq++}`,
      ...input,
    });
  };

  // Normalize commit touch counts map
  const touchCounts = new Map<string, number>();
  if (options?.commitTouchCounts) {
    for (const [rawPath, count] of Object.entries(options.commitTouchCounts)) {
      if (typeof count === 'number' && Number.isFinite(count) && count > 0) {
        touchCounts.set(normalizePath(rawPath), Math.floor(count));
      }
    }
  }

  // Gather active (non-noise) units and files
  const reviewableUnits = run.units.filter(
    (u) => !(u.riskTier === 'noise' || (u.files.length > 0 && u.files.every((f) => f.isNoise))),
  );
  const activeUnits: AngularUnit[] = reviewableUnits.length > 0 ? reviewableUnits : run.units;

  const fileToUnitId = new Map<string, string>();
  const allNonNoiseFiles: Array<{ file: ParsedFileDiff; unitId: string }> = [];
  const prFileSourceMap = new Map<string, string>();

  for (const unit of run.units) {
    for (const file of unit.files) {
      const norm = normalizePath(file.path);
      fileToUnitId.set(norm, unit.id);
      if (file.isNoise || file.isBinary) continue;
      allNonNoiseFiles.push({ file, unitId: unit.id });

      const src = getFileSourceForAst(file);
      if (src) {
        prFileSourceMap.set(norm, src);
      }
    }
  }

  // Combined PR corpus for single-use abstraction checks
  const combinedPrCorpus = Array.from(prFileSourceMap.values()).join('\n');

  const stats: AiSlopRadarReport['stats'] = {
    silentCatches: 0,
    verboseAiComments: 0,
    deletedTests: 0,
    singleUseAbstractions: 0,
    highChurnFiles: 0,
  };

  // Per-unit accumulator for untyped escape hatches
  interface EscapeHatchHit {
    filePath: string;
    line: number;
    kind: string;
    weight: number;
  }
  const escapeHatchesByUnit = new Map<string, EscapeHatchHit[]>();

  // --------------------------------------------------------------------------
  // Per-file AST & Diff Detectors (#1, #2, #3, #4, #5, #7)
  // --------------------------------------------------------------------------
  const seenSilentCatches = new Set<string>();
  const seenChurnFiles = new Set<string>();

  for (const { file, unitId } of allNonNoiseFiles) {
    const normPath = normalizePath(file.path);
    const addedLines = getAddedLines(file);
    const addedLineNumbers = new Set(addedLines.map((l) => l.lineNumber));
    const isTsJs = TS_JS_EXT_RE.test(normPath);
    const isCode = CODE_EXT_RE.test(normPath);
    const isSpec = isSpecFile(file);

    // Parse & lexically scan TS/JS source ONCE per file to mask string/template/regex literals cleanly (K5-P2-15)
    const fileSourceText = isTsJs && file.status !== 'deleted' ? prFileSourceMap.get(normPath) : undefined;
    const fileSourceFile = fileSourceText
      ? ts.createSourceFile(
          file.path,
          fileSourceText,
          ts.ScriptTarget.Latest,
          true,
          getScriptKind(file.path),
        )
      : undefined;
    const scannedTs =
      fileSourceText && fileSourceFile
        ? scanTsSourceForSlop(fileSourceText, file.path, fileSourceFile)
        : undefined;

    // ------------------------------------------------------------------------
    // Detector #7: High-Churn Rewrite (>= 5 commits touching the same file)
    // ------------------------------------------------------------------------
    const touches = touchCounts.get(normPath) ?? 0;
    if (touches >= 5 && !seenChurnFiles.has(normPath)) {
      seenChurnFiles.add(normPath);
      stats.highChurnFiles++;
      const highChurnSeverity: 'low' | 'medium' = touches >= 6 ? 'medium' : 'low';
      pushSignal({
        kind: 'high-churn-rewrite',
        severity: highChurnSeverity,
        filePath: file.path,
        line: addedLines[0]?.lineNumber ?? 1,
        unitId,
        title: `File bị sửa đi sửa lại ${touches} lần trong PR`,
        detail: `File ${file.path} bị ghi đè trong ${touches} commit khác nhau của PR — dấu hiệu điển hình của vòng lặp prompt/fix thử-sai bằng AI cần rà soát kỹ logic cuối cùng.`,
        scoreImpact: touches >= 6 ? 15 : 10,
      });
    }

    // ------------------------------------------------------------------------
    // Detector #2: Deleted Test Assertions or Newly Added .skip / xit / xdescribe
    // Skip deleted spec files (deprecated feature removal) and refactored expect().toEqual() consolidation!
    // ------------------------------------------------------------------------
    if (isSpec && file.status !== 'deleted') {
      // 2a. Newly added .skip / xit / xdescribe (mask strings, templates, regexes & comments so fixture literals never FP!)
      for (const entry of addedLines) {
        const trimmed = entry.content.trim();
        if (!trimmed || isCommentOnlyLine(trimmed)) continue;
        const codeOnly =
          scannedTs && entry.lineNumber >= 1 && entry.lineNumber <= scannedTs.maskedLines.length
            ? scannedTs.maskedLines[entry.lineNumber - 1]
            : splitLineCodeAndComments(entry.content).codeOnly;
        const match = codeOnly.match(DISABLED_TEST_RE);
        if (match) {
          stats.deletedTests++;
          pushSignal({
            kind: 'deleted-test-assertion',
            severity: 'high',
            filePath: file.path,
            line: entry.lineNumber,
            unitId,
            title: `Vô hiệu hóa test bằng ${match[0].replace(/\($/, '')}`,
            detail: `Phát hiện thêm \`${trimmed.slice(0, 120)}\` trong file test — nguy cơ AI tự tắt test để ép CI xanh.`,
            scoreImpact: 20,
          });
        }
      }

      // 2b. Net deleted expect(...) / assert(...) lines across the ENTIRE spec file
      // (moving assertions between hunks OR consolidating field-level .toBe() into .toEqual({...}) must not be penalized)
      let totalDeletedAsserts = 0;
      let totalAddedAsserts = 0;
      let addedStructuralMatchers = 0;
      let firstDeletedNewAnchor: number | undefined;
      let firstDeletedOldLine: number | undefined;
      let sampleDeleted = '';

      for (const hunk of file.hunks) {
        let lastSeenNewLine: number | undefined;
        for (let idx = 0; idx < hunk.lines.length; idx++) {
          const line = hunk.lines[idx];
          if (line.newLineNumber != null) {
            lastSeenNewLine = line.newLineNumber;
          }
          const trimmed = line.content.trim();
          if (!trimmed || isCommentOnlyLine(trimmed)) continue;
          const codeOnly =
            line.type === 'add' &&
            scannedTs &&
            line.newLineNumber != null &&
            line.newLineNumber >= 1 &&
            line.newLineNumber <= scannedTs.maskedLines.length
              ? scannedTs.maskedLines[line.newLineNumber - 1]
              : splitLineCodeAndComments(line.content).codeOnly;
          if (!ASSERTION_CALL_RE.test(codeOnly)) continue;

          if (line.type === 'del') {
            totalDeletedAsserts++;
            if (firstDeletedNewAnchor == null) {
              // Anchor to a valid new-file line number near the deletion site
              let nextNewLine: number | undefined;
              for (let j = idx + 1; j < hunk.lines.length; j++) {
                if (hunk.lines[j].newLineNumber != null) {
                  nextNewLine = hunk.lines[j].newLineNumber!;
                  break;
                }
              }
              firstDeletedNewAnchor = Math.max(
                1,
                nextNewLine ?? lastSeenNewLine ?? hunk.newStart ?? 1,
              );
              firstDeletedOldLine = line.oldLineNumber ?? undefined;
              sampleDeleted = trimmed.slice(0, 110);
            }
          } else if (line.type === 'add') {
            totalAddedAsserts++;
            if (STRUCTURAL_MATCHER_RE.test(codeOnly)) {
              addedStructuralMatchers++;
            }
          }
        }
      }

      // A single structural matcher like `expect(res).toEqual({ a, b, c })` legitimately consolidates
      // multiple simple field assertions (`expect(res.a).toBe(...)`).
      const effectiveAddedAsserts =
        totalAddedAsserts > 0 ? totalAddedAsserts + addedStructuralMatchers * 3 : 0;

      if (totalDeletedAsserts > effectiveAddedAsserts) {
        const netRemoved = totalDeletedAsserts - totalAddedAsserts;
        stats.deletedTests++;
        const oldRef = firstDeletedOldLine != null ? ` (dòng cũ L${firstDeletedOldLine})` : '';
        pushSignal({
          kind: 'deleted-test-assertion',
          severity: 'high',
          filePath: file.path,
          line: firstDeletedNewAnchor ?? 1,
          unitId,
          title: `Xóa ${netRemoved} assertion kiểm thử trong file spec`,
          detail: `File đã xóa ${totalDeletedAsserts} dòng expect/assert và chỉ thêm lại ${totalAddedAsserts}${oldRef}, ví dụ: \`${sampleDeleted}\`. Cần xác minh không bỏ sót kiểm tra regression.`,
          scoreImpact: 20,
        });
      }
    }

    // ------------------------------------------------------------------------
    // Detector #3: AI Verbose / Narration Comments
    // Uses real TS lexical scanner on TS/JS files so strings/template literals/regexes
    // containing `// Step 1: ...` NEVER fire false signals, and concise JSDoc / human notes are exempt!
    // ------------------------------------------------------------------------
    if (isCode && addedLines.length > 0) {
      let commentLines = 0;
      let codeLines = 0;
      let firstCommentLine: number | undefined;
      const narrationHits: Array<{ line: number; text: string }> = [];

      if (scannedTs) {
        for (const entry of addedLines) {
          if (scannedTs.codeLineNumbers.has(entry.lineNumber)) {
            codeLines++;
          }
        }

        for (const cmt of scannedTs.comments) {
          if (!overlapsAddedLines(cmt.startLine, cmt.endLine, addedLineNumbers)) continue;
          // Skip JSDoc blocks (`/** ... */`) and copyright/license headers
          if (cmt.isJsDoc) continue;
          const trimmed = cmt.rawText.trim();
          if (DIRECTIVE_COMMENT_RE.test(trimmed)) continue;
          if (HUMAN_CONTEXT_COMMENT_RE.test(trimmed)) continue;
          if (COMMENT_DIVIDER_RE.test(trimmed)) continue;

          if (cmt.isMultiLine) {
            const innerLines = trimmed.split(/\r?\n/);
            let countedInBlock = 0;
            for (let offset = 0; offset < innerLines.length; offset++) {
              const ln = cmt.startLine + offset;
              if (!addedLineNumbers.has(ln)) continue;
              const seg = innerLines[offset]
                .replace(/^\/\*+/, '')
                .replace(/\*+\/$/, '')
                .replace(/^\s*\*\s?/, '')
                .trim();
              if (!seg || HUMAN_CONTEXT_COMMENT_RE.test(seg)) continue;
              countedInBlock++;
              if (firstCommentLine == null) firstCommentLine = ln;
            }
            if (countedInBlock > 0) {
              commentLines += Math.min(countedInBlock, 1);
            }
          } else {
            // Only count standalone comment-only lines toward density (inline trailing notes on code lines are not narration spam)
            const isStandalone = !scannedTs.codeLineNumbers.has(cmt.startLine);
            if (isStandalone) {
              commentLines++;
              if (firstCommentLine == null) firstCommentLine = cmt.startLine;
            }
            if (AI_NARRATION_PATTERNS.some((re) => re.test(trimmed))) {
              narrationHits.push({ line: cmt.startLine, text: trimmed.slice(0, 90) });
              if (!isStandalone) {
                commentLines++;
                if (firstCommentLine == null) firstCommentLine = cmt.startLine;
              }
            }
          }
        }
      } else {
        let inJsDoc = false;
        let inBlockComment = false;

        for (const entry of addedLines) {
          const trimmed = entry.content.trim();
          if (!trimmed) continue;

          // Skip standard JSDoc documentation blocks (/** ... * ... */)
          if (trimmed.startsWith('/**')) {
            if (!trimmed.includes('*/')) {
              inJsDoc = true;
            }
            continue;
          }
          if (inJsDoc) {
            if (trimmed.includes('*/')) {
              inJsDoc = false;
            }
            continue;
          }
          if (trimmed.startsWith('/*')) {
            if (!trimmed.includes('*/')) {
              inBlockComment = true;
            }
            if (!DIRECTIVE_COMMENT_RE.test(trimmed) && !HUMAN_CONTEXT_COMMENT_RE.test(trimmed)) {
              commentLines++;
              if (firstCommentLine == null) firstCommentLine = entry.lineNumber;
            }
            continue;
          }
          if (inBlockComment) {
            if (trimmed.includes('*/')) {
              inBlockComment = false;
            }
            continue;
          }
          if (trimmed === '*/' || trimmed === '*' || /^\*\s+/.test(trimmed)) {
            continue;
          }

          if (isCommentOnlyLine(trimmed, false)) {
            if (DIRECTIVE_COMMENT_RE.test(trimmed)) continue;
            if (HUMAN_CONTEXT_COMMENT_RE.test(trimmed)) continue;
            if (COMMENT_DIVIDER_RE.test(trimmed)) continue;
            if (trimmed === '/*' || trimmed === '/**' || trimmed === '*/' || trimmed === '*') continue;
            commentLines++;
            if (firstCommentLine == null) firstCommentLine = entry.lineNumber;
            if (AI_NARRATION_PATTERNS.some((re) => re.test(trimmed))) {
              narrationHits.push({ line: entry.lineNumber, text: trimmed.slice(0, 90) });
            }
          } else {
            codeLines++;
          }
        }
      }

      const commentToCodeRatio = commentLines / Math.max(1, codeLines);
      const triggeredByNarration = narrationHits.length >= 3;
      const triggeredByDensity = commentLines >= 10 && commentToCodeRatio > 0.45;

      if (triggeredByNarration || triggeredByDensity) {
        stats.verboseAiComments++;
        const ratioPct = Math.round((commentLines / Math.max(1, commentLines + codeLines)) * 100);
        const detail = triggeredByNarration
          ? `Phát hiện ${narrationHits.length} comment tường thuật kiểu AI (ví dụ: "${narrationHits[0].text}") trên ${commentLines} dòng comment / ${codeLines} dòng code thêm mới.`
          : `Mật độ comment quá dày (${commentLines} dòng comment / ${codeLines} dòng code, chiếm ${ratioPct}% phần thêm mới) — dấu hiệu comment giải thích hiển nhiên do AI sinh.`;

        pushSignal({
          kind: 'ai-verbose-comment',
          severity: 'medium',
          filePath: file.path,
          line: narrationHits[0]?.line ?? firstCommentLine ?? 1,
          unitId,
          title: triggeredByNarration
            ? `Comment tường thuật kiểu AI (${narrationHits.length} mẫu thừa)`
            : `Mật độ comment thừa quá cao (${commentLines} dòng)`,
          detail,
          scoreImpact: 12,
        });
      }
    }

    // ------------------------------------------------------------------------
    // TypeScript AST Detectors (#1 Silent Catch Swallow, #4 Unused Abstraction, #5 Untyped Escape Hatches)
    // Using real TS AST + Scanner avoids false positives on `as any` / `catch {}` inside multi-line
    // block comments, string/template literals, or regex literals!
    // ------------------------------------------------------------------------
    if (isTsJs && file.status !== 'deleted') {
      const sourceText = fileSourceText;
      const hasFullNewContent = typeof file.newContent === 'string' && file.newContent.length > 0;
      const visibleHunkLines = hasFullNewContent ? null : collectVisibleHunkLineNumbers(file);

      if (sourceText && fileSourceFile) {
        const sf = fileSourceFile;
        const fileExportedNames = collectFileExportedNames(sf);
        const unitEscapeHits = escapeHatchesByUnit.get(unitId) ?? [];

        if (!isSpec && addedLines.length > 0) {
          const directiveHits = collectDirectiveCommentsFromSource(
            sourceText,
            file.path,
            sf,
            addedLineNumbers,
          );
          for (const dh of directiveHits) {
            unitEscapeHits.push({
              filePath: file.path,
              line: dh.line,
              kind: dh.kind,
              weight: dh.weight,
            });
          }
        }

        let abstractionsInFile = 0;

        const visit = (node: ts.Node): void => {
          // Detector #5 (AST): `as unknown as T` and `as any` in real code (never in comments/strings/templates!)
          if (!isSpec && addedLineNumbers.size > 0 && ts.isAsExpression(node)) {
            const asLine = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
            const endLine = sf.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
            if (overlapsAddedLines(asLine, endLine, addedLineNumbers)) {
              if (
                ts.isAsExpression(node.expression) &&
                node.expression.type.kind === ts.SyntaxKind.UnknownKeyword
              ) {
                unitEscapeHits.push({
                  filePath: file.path,
                  line: asLine,
                  kind: 'as unknown as',
                  weight: 1,
                });
              } else if (node.type.kind === ts.SyntaxKind.AnyKeyword) {
                unitEscapeHits.push({
                  filePath: file.path,
                  line: asLine,
                  kind: 'as any',
                  weight: 1,
                });
              }
            }
          }

          // Detector #1A: try { ... } catch (e) {} / catch { /* ignore */ }
          if (ts.isCatchClause(node)) {
            const startLine = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
            const endLine = sf.getLineAndCharacterOfPosition(node.block.getEnd()).line + 1;
            // When running on sparse hunk buffer (unhydrated), require EVERY line of the catch block to be visible
            // in the hunk so a non-empty catch body outside the hunk is NEVER misread as empty `{}`!
            let catchBlockFullyVisible = true;
            if (visibleHunkLines) {
              for (let ln = startLine; ln <= endLine; ln++) {
                if (!visibleHunkLines.has(ln)) {
                  catchBlockFullyVisible = false;
                  break;
                }
              }
            }
            const nonEmptyStatements = node.block.statements.filter(
              (s) => !ts.isEmptyStatement(s),
            );
            if (
              catchBlockFullyVisible &&
              nonEmptyStatements.length === 0 &&
              overlapsAddedLines(startLine, endLine, addedLineNumbers)
            ) {
              const dedupKey = `${normPath}:${startLine}`;
              if (!seenSilentCatches.has(dedupKey)) {
                seenSilentCatches.add(dedupKey);
                stats.silentCatches++;
                pushSignal({
                  kind: 'silent-catch-swallow',
                  severity: 'high',
                  filePath: file.path,
                  line: startLine,
                  unitId,
                  title: 'Khối catch {} nuốt lỗi âm thầm (không log / không rethrow)',
                  detail: `Khối catch tại dòng ${startLine} để trống hoàn toàn (hoặc chỉ có comment), khiến exception runtime bị che giấu khi vận hành.`,
                  scoreImpact: 18,
                });
              }
            }
          }

          // Detector #1B: promise.catch(() => {}) / .catch(function() {}) / .catch(() => undefined)
          if (
            ts.isCallExpression(node) &&
            ts.isPropertyAccessExpression(node.expression) &&
            node.expression.name.text === 'catch' &&
            node.arguments.length >= 1
          ) {
            const handler = node.arguments[0];
            let isSilent = false;
            if (ts.isArrowFunction(handler) || ts.isFunctionExpression(handler)) {
              if (ts.isBlock(handler.body)) {
                const stmts = handler.body.statements.filter((s) => !ts.isEmptyStatement(s));
                if (stmts.length === 0) isSilent = true;
              } else if (isUndefinedExpr(handler.body)) {
                isSilent = true;
              }
            }

            if (isSilent) {
              const startLine = sf.getLineAndCharacterOfPosition(node.expression.name.getStart(sf)).line + 1;
              const endLine = sf.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
              if (overlapsAddedLines(startLine, endLine, addedLineNumbers)) {
                const dedupKey = `${normPath}:${startLine}`;
                if (!seenSilentCatches.has(dedupKey)) {
                  seenSilentCatches.add(dedupKey);
                  stats.silentCatches++;
                  pushSignal({
                    kind: 'silent-catch-swallow',
                    severity: 'high',
                    filePath: file.path,
                    line: startLine,
                    unitId,
                    title: 'Promise .catch(() => {}) nuốt lỗi âm thầm',
                    detail: `Lời gọi .catch() tại dòng ${startLine} bỏ qua lỗi mà không log, thông báo hay khôi phục trạng thái.`,
                    scoreImpact: 18,
                  });
                }
              }
            }
          }

          // Detector #4: Unused / Trivial Single-Use Wrapper (only when full newContent is present,
          // skipping exported names including `export { fn }`, and never penalizing concise readability helpers!)
          if (hasFullNewContent && !isSpec && abstractionsInFile < 2 && node.parent === sf) {
            // 4a. Top-level function declaration
            if (
              ts.isFunctionDeclaration(node) &&
              node.name &&
              node.body &&
              !hasExportModifier(node) &&
              !fileExportedNames.has(node.name.text)
            ) {
              const fnName = node.name.text;
              const startLine = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
              const endLine = sf.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
              const bodyLines = countNonEmptyLines(node.body.getText(sf));
              const stmtCount = node.body.statements.length;

              if (
                fnName.length >= 4 &&
                !EXEMPT_ABSTRACTION_NAMES.has(fnName) &&
                !EXEMPT_ABSTRACTION_SUFFIXES.some((suf) => fnName.endsWith(suf)) &&
                !READABILITY_HELPER_PREFIX_RE.test(fnName) &&
                !(node.type && ts.isTypePredicateNode(node.type)) &&
                !isLikelyJsxComponent(fnName, node) &&
                overlapsAddedLines(startLine, endLine, addedLineNumbers) &&
                bodyLines === 1 &&
                stmtCount === 1 &&
                isTrivialSingleLineWrapperBody(node.body)
              ) {
                const totalRefs = countWholeWordOccurrences(combinedPrCorpus, fnName);
                const externalRefs = Math.max(0, totalRefs - 1);
                if (externalRefs <= 1) {
                  abstractionsInFile++;
                  stats.singleUseAbstractions++;
                  pushSignal({
                    kind: 'unused-abstraction',
                    severity: externalRefs === 0 ? 'medium' : 'low',
                    filePath: file.path,
                    line: startLine,
                    unitId,
                    title: `Hàm helper nhỏ \`${fnName}\` (${bodyLines} dòng) chỉ dùng ${externalRefs} lần`,
                    detail: `Hàm \`${fnName}\` mới thêm chỉ gồm ${bodyLines} dòng lệnh đơn giản nhưng chỉ được tham chiếu ${externalRefs} lần trong toàn bộ PR — nên inline để tránh phân mảnh code.`,
                    scoreImpact: externalRefs === 0 ? 11 : 8,
                  });
                }
              }
            }

            // 4b. Top-level const fn = (...) => ... (skip exported public helpers & readability helpers)
            if (ts.isVariableStatement(node) && !hasExportModifier(node)) {
              for (const decl of node.declarationList.declarations) {
                if (abstractionsInFile >= 2) break;
                if (!ts.isIdentifier(decl.name) || !decl.initializer) continue;
                if (fileExportedNames.has(decl.name.text)) continue;
                const init = decl.initializer;
                if (!ts.isArrowFunction(init) && !ts.isFunctionExpression(init)) continue;

                const fnName = decl.name.text;
                const startLine = sf.getLineAndCharacterOfPosition(decl.getStart(sf)).line + 1;
                const endLine = sf.getLineAndCharacterOfPosition(decl.getEnd()).line + 1;
                const bodyLines = countNonEmptyLines(init.body.getText(sf));
                const stmtCount = ts.isBlock(init.body) ? init.body.statements.length : 1;

                if (
                  fnName.length >= 4 &&
                  !EXEMPT_ABSTRACTION_NAMES.has(fnName) &&
                  !EXEMPT_ABSTRACTION_SUFFIXES.some((suf) => fnName.endsWith(suf)) &&
                  !READABILITY_HELPER_PREFIX_RE.test(fnName) &&
                  !(init.type && ts.isTypePredicateNode(init.type)) &&
                  !isLikelyJsxComponent(fnName, init) &&
                  overlapsAddedLines(startLine, endLine, addedLineNumbers) &&
                  bodyLines === 1 &&
                  stmtCount === 1 &&
                  isTrivialSingleLineWrapperBody(init.body)
                ) {
                  const totalRefs = countWholeWordOccurrences(combinedPrCorpus, fnName);
                  const externalRefs = Math.max(0, totalRefs - 1);
                  if (externalRefs <= 1) {
                    abstractionsInFile++;
                    stats.singleUseAbstractions++;
                    pushSignal({
                      kind: 'unused-abstraction',
                      severity: externalRefs === 0 ? 'medium' : 'low',
                      filePath: file.path,
                      line: startLine,
                      unitId,
                      title: `Helper \`${fnName}\` (${bodyLines} dòng) chỉ dùng ${externalRefs} lần`,
                      detail: `Arrow/helper \`${fnName}\` mới thêm chỉ dài ${bodyLines} dòng nhưng chỉ được gọi ${externalRefs} lần trong PR — dấu hiệu over-abstraction thường thấy khi AI sinh code.`,
                      scoreImpact: externalRefs === 0 ? 11 : 8,
                    });
                  }
                }
              }
            }

            // 4c. Trivial wrapper class without Angular/Nest decorators (skip exported classes)
            if (
              ts.isClassDeclaration(node) &&
              node.name &&
              !hasAnyDecorator(node) &&
              !hasExportModifier(node) &&
              !fileExportedNames.has(node.name.text)
            ) {
              const clsName = node.name.text;
              const startLine = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
              const endLine = sf.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
              const memberCount = node.members.length;
              const bodyLines = countNonEmptyLines(
                node.members.map((m) => m.getText(sf)).join('\n'),
              );

              if (
                clsName.length >= 4 &&
                !EXEMPT_ABSTRACTION_SUFFIXES.some((suf) => clsName.endsWith(suf)) &&
                overlapsAddedLines(startLine, endLine, addedLineNumbers) &&
                memberCount <= 2 &&
                bodyLines <= 4
              ) {
                const totalRefs = countWholeWordOccurrences(combinedPrCorpus, clsName);
                const externalRefs = Math.max(0, totalRefs - 1);
                if (externalRefs <= 1) {
                  abstractionsInFile++;
                  stats.singleUseAbstractions++;
                  pushSignal({
                    kind: 'unused-abstraction',
                    severity: externalRefs === 0 ? 'medium' : 'low',
                    filePath: file.path,
                    line: startLine,
                    unitId,
                    title: `Wrapper class \`${clsName}\` quá mỏng, chỉ dùng ${externalRefs} lần`,
                    detail: `Class \`${clsName}\` chỉ chứa ${memberCount} thành phần (${bodyLines} dòng) và được tham chiếu ${externalRefs} lần trong PR — cân nhắc dùng hàm thuần hoặc inline.`,
                    scoreImpact: externalRefs === 0 ? 11 : 8,
                  });
                }
              }
            }
          }

          ts.forEachChild(node, visit);
        };

        visit(sf);

        if (unitEscapeHits.length > 0) {
          escapeHatchesByUnit.set(unitId, unitEscapeHits);
        }
      }
    }
  }

  // Emit clustered untyped escape-hatch signals per unit
  for (const [unitId, hits] of escapeHatchesByUnit.entries()) {
    const totalWeight = hits.reduce((acc, h) => acc + h.weight, 0);
    if (totalWeight < 2) continue;

    const breakdownMap = new Map<string, number>();
    for (const h of hits) {
      breakdownMap.set(h.kind, (breakdownMap.get(h.kind) ?? 0) + 1);
    }
    const breakdown = Array.from(breakdownMap.entries())
      .map(([k, count]) => `${count}× ${k}`)
      .join(', ');

    const primary = hits[0];
    pushSignal({
      kind: 'untyped-escape-hatch',
      severity: 'medium',
      filePath: primary.filePath,
      line: primary.line,
      unitId,
      title: `Cụm bỏ qua kiểm tra kiểu / lint (${hits.length} vị trí)`,
      detail: `Phát hiện ${breakdown} trong cùng nhóm code — dấu hiệu ép TypeScript/ESLint biên dịch thay vì định nghĩa type chuẩn.`,
      scoreImpact: Math.min(22, 10 + totalWeight * 2),
    });
  }

  // --------------------------------------------------------------------------
  // Detector #6: Duplicate Boilerplate (run.duplicates + hygiene-copy-paste-block)
  // --------------------------------------------------------------------------
  const dismissedDupKeys = new Set<string>();
  const activeDupKeys = new Set<string>();
  for (const f of run.findings ?? []) {
    if (!f.duplicateMatch) continue;
    const key = `${normalizePath(f.duplicateMatch.newFilePath)}::${f.duplicateMatch.newSymbol}`;
    if (f.shadow || f.decision === 'dismissed' || f.decision === 'false-positive') {
      dismissedDupKeys.add(key);
    } else {
      activeDupKeys.add(key);
    }
  }

  const seenDuplicates = new Set<string>();
  for (const dup of run.duplicates ?? []) {
    const normNew = normalizePath(dup.newFilePath);
    const key = `${normNew}::${dup.newSymbol}`;
    if (seenDuplicates.has(key)) continue;
    if (dismissedDupKeys.has(key) && !activeDupKeys.has(key)) continue;
    seenDuplicates.add(key);

    pushSignal({
      kind: 'duplicate-boilerplate',
      severity: 'medium',
      filePath: dup.newFilePath,
      line: dup.newLine,
      unitId: fileToUnitId.get(normNew),
      title: `Tạo mới \`${dup.newSymbol}\` trùng ${Math.round(dup.similarity * 100)}% với Repo DNA`,
      detail: `Tài sản \`${dup.newSymbol}\` trùng với \`${dup.existingAsset.name}\` tại ${dup.existingAsset.filePath} — nên tái sử dụng thay vì sinh mới boilerplate.`,
      scoreImpact: 12,
    });
  }

  for (const f of run.findings ?? []) {
    if (f.shadow || f.decision === 'dismissed' || f.decision === 'false-positive') continue;
    if (f.ruleId !== 'hygiene-copy-paste-block') continue;

    const norm = normalizePath(f.filePath);
    const key = `cp::${norm}:${f.line}`;
    if (seenDuplicates.has(key)) continue;
    seenDuplicates.add(key);

    pushSignal({
      kind: 'duplicate-boilerplate',
      severity: 'medium',
      filePath: f.filePath,
      line: f.line,
      unitId: f.unitId || fileToUnitId.get(norm),
      title: f.title || 'Khối code copy-paste lặp lại trong PR',
      detail: f.message,
      scoreImpact: 12,
    });
  }

  // Sort signals: high -> medium -> low, then scoreImpact desc
  const severityOrder: Record<AiSlopSignal['severity'], number> = {
    high: 0,
    medium: 1,
    low: 2,
  };
  signals.sort(
    (a, b) =>
      severityOrder[a.severity] - severityOrder[b.severity] ||
      b.scoreImpact - a.scoreImpact ||
      a.filePath.localeCompare(b.filePath),
  );

  // --------------------------------------------------------------------------
  // Compute Per-Unit Slop Scores & Overall Verdict
  // --------------------------------------------------------------------------
  const signalsByUnit = new Map<string, AiSlopSignal[]>();
  for (const sig of signals) {
    if (!sig.unitId) continue;
    const list = signalsByUnit.get(sig.unitId) ?? [];
    list.push(sig);
    signalsByUnit.set(sig.unitId, list);
  }

  const unitScores: AiSlopUnitScore[] = activeUnits.map((unit) => {
    const unitSignals = signalsByUnit.get(unit.id) ?? [];
    const slopScore = Math.min(
      100,
      unitSignals.reduce((sum, s) => sum + s.scoreImpact, 0),
    );
    const riskLevel: AiSlopUnitScore['riskLevel'] =
      slopScore >= 55 ? 'high-slop' : slopScore >= 25 ? 'watch' : 'clean';

    let maxTouch = 0;
    for (const file of unit.files) {
      const t = touchCounts.get(normalizePath(file.path)) ?? 0;
      if (t > maxTouch) maxTouch = t;
    }

    const topReason =
      unitSignals.length > 0
        ? unitSignals[0].title
        : 'Sạch — không phát hiện dấu hiệu AI slop';

    return {
      unitId: unit.id,
      unitName: unit.name,
      slopScore,
      riskLevel,
      signalsCount: unitSignals.length,
      commitTouchCount: maxTouch,
      topReason,
    };
  });

  unitScores.sort(
    (a, b) =>
      b.slopScore - a.slopScore ||
      b.signalsCount - a.signalsCount ||
      a.unitName.localeCompare(b.unitName),
  );

  const rawImpact = signals.reduce((sum, s) => sum + s.scoreImpact, 0);
  const highSeverityCount = signals.filter((s) => s.severity === 'high').length;
  const peakUnitScore = unitScores[0]?.slopScore ?? 0;
  const avgUnitScore =
    unitScores.length > 0
      ? unitScores.reduce((sum, u) => sum + u.slopScore, 0) / unitScores.length
      : 0;
  const concentratedScore =
    unitScores.length > 0
      ? peakUnitScore * 0.75 + avgUnitScore * 0.25 + (highSeverityCount >= 2 ? 6 : 0)
      : Math.min(100, rawImpact);

  // Cross-unit spread aggregation (fixes DESK-H04 dilution bypass):
  // Spread-out severe slop (e.g., 10+ files each with empty `catch {}`) MUST aggregate cleanly
  // across the whole PR instead of being capped at `peakUnitScore + 6` (24/100 human-clean)!
  let weightedSpreadImpact = 0;
  for (const sig of signals) {
    if (sig.severity === 'high') {
      weightedSpreadImpact += sig.scoreImpact;
    } else if (sig.severity === 'medium') {
      weightedSpreadImpact += sig.scoreImpact * 0.35;
    } else {
      weightedSpreadImpact += sig.scoreImpact * 0.2;
    }
  }
  const rawSpreadScore = Math.round(100 * (1 - Math.exp(-weightedSpreadImpact / 120)));
  // Purely medium/low spread signals without concentrated peak or severe signals cap at `mixed-ai` (54)
  const spreadScore =
    highSeverityCount === 0 && peakUnitScore < 55
      ? Math.min(54, rawSpreadScore)
      : Math.min(100, rawSpreadScore);

  const overallSlopScore =
    signals.length === 0
      ? 0
      : Math.min(100, Math.max(Math.round(concentratedScore), spreadScore));

  const verdict: AiSlopRadarReport['verdict'] =
    overallSlopScore >= 55
      ? 'high-ai-slop'
      : overallSlopScore >= 25
        ? 'mixed-ai'
        : 'human-clean';

  const summary = buildVietnameseSummary(verdict, overallSlopScore, signals, stats);

  return {
    generatedAt,
    overallSlopScore,
    verdict,
    summary,
    signals,
    unitScores,
    stats,
  };
}

function buildVietnameseSummary(
  verdict: AiSlopRadarReport['verdict'],
  score: number,
  signals: AiSlopSignal[],
  stats: AiSlopRadarReport['stats'],
): string {
  if (signals.length === 0) {
    return 'Code PR gọn gàng và tự nhiên — không phát hiện dấu hiệu nuốt lỗi catch{}, tắt test hay boilerplate kiểu AI sinh thừa.';
  }

  const parts: string[] = [];
  if (stats.silentCatches > 0) parts.push(`${stats.silentCatches} khối catch nuốt lỗi`);
  if (stats.deletedTests > 0) parts.push(`${stats.deletedTests} cảnh báo xóa/skip test`);
  if (stats.verboseAiComments > 0) parts.push(`${stats.verboseAiComments} file comment tường thuật thừa`);
  if (stats.singleUseAbstractions > 0) parts.push(`${stats.singleUseAbstractions} abstraction thừa`);
  if (stats.highChurnFiles > 0) parts.push(`${stats.highChurnFiles} file churn cao`);

  const escapeCount = signals.filter((s) => s.kind === 'untyped-escape-hatch').length;
  if (escapeCount > 0) parts.push(`${escapeCount} cụm as any/@ts-ignore`);

  const dupCount = signals.filter((s) => s.kind === 'duplicate-boilerplate').length;
  if (dupCount > 0) parts.push(`${dupCount} mục trùng lặp boilerplate`);

  const detailStr = parts.join(', ');

  if (verdict === 'high-ai-slop') {
    return `Cảnh báo mức AI Slop cao (${score}/100) với ${signals.length} tín hiệu: ${detailStr}. Khuyến nghị yêu cầu tác giả dọn dẹp và bổ sung lại kiểm tra lỗi/test trước khi merge.`;
  }
  if (verdict === 'mixed-ai') {
    return `Phát hiện dấu hiệu pha trộn code AI sinh (${score}/100) với ${signals.length} tín hiệu: ${detailStr}. Nên rà soát các điểm nóng trước khi duyệt.`;
  }
  return `Mức AI Slop thấp (${score}/100), tổng thể sạch với ${signals.length} lưu ý nhẹ: ${detailStr}.`;
}

export type { AiSlopSignalKind };
