import { execFile as execFileCb } from 'node:child_process';
import { promisify } from 'node:util';
import ts from 'typescript';
import type { DiffHunk, MovedCodeBlock, ParsedFileDiff } from '@prism/shared';
import { getOrParseSourceFile } from './repo-dna.js';

const execFile = promisify(execFileCb);

const MAX_MODIFIED_FILES = 120;
const GIT_SHOW_CONCURRENCY = 8;
const GIT_SHOW_TIMEOUT_MS = 3000;
const GIT_SHOW_MAX_BUFFER = 4 * 1024 * 1024;
const MAX_AST_FILE_BYTES = 1024 * 1024;

const MIN_BLOCK_LINES = 5;
const MIN_MOVED_LINE_SHIFT = 4;
const MIN_MOVED_SIMILARITY = 1.0;
const MIN_DIFF_OVERLAP_RATIO = 0.6;

const TS_JS_EXT_RE = /\.(ts|tsx|js|jsx|mts|cts|mjs|cjs)$/i;
const JSX_EXT_RE = /\.(tsx|jsx)$/i;
const HTML_LIKE_EXT_RE = /\.(?:html?|xml|svg|vue|svelte)$/i;
const INDENT_SENSITIVE_EXT_RE =
  /(?:^|\/)(?:Makefile|GNUmakefile|makefile)$|\.(?:py|pyi|ya?ml|sh|bash|zsh|fish|md|mdx|markdown|rst|tsv|coffee|haml|pug|jade|sass|nim|hs|lhs|Makefile)$/i;
const HTML_WHITESPACE_TAG_RE = /<(?:pre|textarea)\b|white-space\s*:\s*pre/i;

// ----------------------------------------------------------------------------
// A. Format-Only Hunk Detection
// ----------------------------------------------------------------------------

const ASI_SENSITIVE_PREV_KINDS = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.ReturnKeyword,
  ts.SyntaxKind.ThrowKeyword,
  ts.SyntaxKind.BreakKeyword,
  ts.SyntaxKind.ContinueKeyword,
  ts.SyntaxKind.YieldKeyword,
  ts.SyntaxKind.AsyncKeyword,
  ts.SyntaxKind.PlusPlusToken,
  ts.SyntaxKind.MinusMinusToken,
]);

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
  ts.SyntaxKind.EqualsGreaterThanToken,
  ts.SyntaxKind.ExclamationToken,
  ts.SyntaxKind.TildeToken,
  ts.SyntaxKind.AmpersandAmpersandToken,
  ts.SyntaxKind.BarBarToken,
  ts.SyntaxKind.AmpersandToken,
  ts.SyntaxKind.BarToken,
  ts.SyntaxKind.CaretToken,
  ts.SyntaxKind.PlusToken,
  ts.SyntaxKind.MinusToken,
  ts.SyntaxKind.AsteriskToken,
  ts.SyntaxKind.AsteriskAsteriskToken,
  ts.SyntaxKind.PercentToken,
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.LessThanToken,
  ts.SyntaxKind.LessThanEqualsToken,
  ts.SyntaxKind.GreaterThanToken,
  ts.SyntaxKind.GreaterThanEqualsToken,
  ts.SyntaxKind.PlusEqualsToken,
  ts.SyntaxKind.MinusEqualsToken,
  ts.SyntaxKind.AsteriskEqualsToken,
  ts.SyntaxKind.PercentEqualsToken,
  ts.SyntaxKind.AmpersandAmpersandEqualsToken,
  ts.SyntaxKind.BarBarEqualsToken,
  ts.SyntaxKind.QuestionQuestionEqualsToken,
  ts.SyntaxKind.ReturnKeyword,
  ts.SyntaxKind.CaseKeyword,
  ts.SyntaxKind.ThrowKeyword,
  ts.SyntaxKind.AwaitKeyword,
  ts.SyntaxKind.YieldKeyword,
  ts.SyntaxKind.TypeOfKeyword,
  ts.SyntaxKind.VoidKeyword,
  ts.SyntaxKind.DeleteKeyword,
  ts.SyntaxKind.InKeyword,
  ts.SyntaxKind.InstanceOfKeyword,
  ts.SyntaxKind.NewKeyword,
  ts.SyntaxKind.ElseKeyword,
  ts.SyntaxKind.DoKeyword,
  ts.SyntaxKind.OfKeyword,
  ts.SyntaxKind.TemplateHead,
  ts.SyntaxKind.TemplateMiddle,
]);

const CONTROL_PAREN_KEYWORDS = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.IfKeyword,
  ts.SyntaxKind.WhileKeyword,
  ts.SyntaxKind.ForKeyword,
  ts.SyntaxKind.WithKeyword,
]);

const ASI_DANGEROUS_NEXT_AFTER_SEMI = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.OpenParenToken,
  ts.SyntaxKind.OpenBracketToken,
  ts.SyntaxKind.NoSubstitutionTemplateLiteral,
  ts.SyntaxKind.TemplateHead,
  ts.SyntaxKind.PlusToken,
  ts.SyntaxKind.MinusToken,
  ts.SyntaxKind.PlusPlusToken,
  ts.SyntaxKind.MinusMinusToken,
  ts.SyntaxKind.SlashToken,
  ts.SyntaxKind.RegularExpressionLiteral,
]);

function isCommentOrBlankLine(line: string): boolean {
  const t = line.trim();
  return !t || t.startsWith('//') || t.startsWith('/*') || t.startsWith('*') || t === '*/';
}

function prevLineEndsWithControlHeader(prevLine?: string): boolean {
  if (!prevLine) return false;
  const cleaned = prevLine.replace(/\/\/.*$/, '').trim();
  if (!cleaned) return false;
  if (/(?:^|[\s;{}])(?:else|do)\s*$/.test(cleaned)) return true;
  if (/(?:^|[\s;{}])(?:if|while|for|with)\b.*\)\s*$/.test(cleaned)) return true;
  return false;
}

function nextContextStartsWithAsiHazard(nextCodeLine?: string): boolean {
  if (!nextCodeLine) return false;
  const first = nextCodeLine.trimStart()[0];
  return (
    first === '(' ||
    first === '[' ||
    first === '`' ||
    first === '+' ||
    first === '-' ||
    first === '/'
  );
}

function hasUnbalancedBackticks(text: string): boolean {
  let count = 0;
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\\') {
      i++;
      continue;
    }
    if (!inDouble && ch === "'") {
      inSingle = !inSingle;
      continue;
    }
    if (!inSingle && ch === '"') {
      inDouble = !inDouble;
      continue;
    }
    if (!inSingle && !inDouble && ch === '`') {
      count++;
    }
  }
  return count % 2 === 1;
}

function extractJsxTextRuns(text: string): string[] {
  const runs: string[] = [];
  const re = />([^<{]+)</g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const raw = m[1];
    if (raw.trim().length > 0) {
      runs.push(raw.replace(/^\s*\r?\n\s*|\s*\r?\n\s*$/g, ''));
    }
  }
  return runs;
}

function normalizeTsFragment(
  text: string,
  isJsx: boolean,
  prevContextLine?: string,
  nextContextLine?: string,
  nextCodeLineUnknown = false,
): string {
  const variant = isJsx ? ts.LanguageVariant.JSX : ts.LanguageVariant.Standard;
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, variant, text);
  const rawTokens: Array<{ kind: ts.SyntaxKind; value: string }> = [];
  let prevNonTriviaKind: ts.SyntaxKind | null = null;
  let sawNewlineSinceCode = false;
  // Track nested parentheses so we know when `)` closes `if (...)` / `while (...)` / `for (...)` / `with (...)`
  // and whether we are currently inside a `for (...; ...; ...)` header.
  const parenStack: Array<{ isControlHeader: boolean; isForHeader: boolean }> = [];
  const templateBraceDepthStack: number[] = [];
  let afterControlHeader = prevLineEndsWithControlHeader(prevContextLine);
  let pendingDroppedSemicolon = false;
  let sawNewlineAfterPendingSemi = false;

  while (true) {
    let kind = scanner.scan();
    if (kind === ts.SyntaxKind.EndOfFileToken) break;

    if (kind === ts.SyntaxKind.WhitespaceTrivia) {
      continue;
    }

    if (kind === ts.SyntaxKind.NewLineTrivia) {
      sawNewlineSinceCode = true;
      if (pendingDroppedSemicolon) {
        sawNewlineAfterPendingSemi = true;
      }
      continue;
    }

    // Re-scan template continuation after closing `}` of `${expr}`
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

    // Re-scan regex literal after expression-starting tokens so `/foo  bar/` & `ok ? /foo  bar/ : /baz/` aren't corrupted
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
      rawTokens.push({
        kind,
        value: `CMT:${scanner.getTokenText().replace(/\s+/g, ' ').trim()}`,
      });
      continue;
    }

    if (kind === ts.SyntaxKind.SemicolonToken) {
      const inForHeader =
        parenStack.length > 0 && parenStack[parenStack.length - 1].isForHeader;
      // Preserve semicolons that are semantically meaningful:
      // 1) Leading semicolon at start of block (e.g. `;deleteAllRecords()` after `if (isAdmin)` or defensive `;[1,2]`)
      // 2) Empty statement right after `while (...);`, `for (...);`, `if (...);`, `else;`, `do;`
      // 3) Inside `for (init; cond; incr)` headers
      if (rawTokens.length === 0 || afterControlHeader || inForHeader) {
        rawTokens.push({ kind, value: ';' });
        afterControlHeader = false;
        pendingDroppedSemicolon = false;
        sawNewlineAfterPendingSemi = false;
      } else {
        // Defer decision: keep if next token is on the SAME line (e.g. `return; deleteAllUsers();`)
        // OR if next token (including on next context line) starts with an ASI-dangerous token!
        pendingDroppedSemicolon = true;
        sawNewlineAfterPendingSemi = false;
      }
      sawNewlineSinceCode = false;
      prevNonTriviaKind = kind;
      continue;
    }

    // Resolve deferred semicolon:
    // - Same-line statement separator (not before `}`) MUST be kept (fixes `return; deleteAllUsers()` -> `return deleteAllUsers()`)
    // - Across newline, keep before `(`, `[`, `` ` ``, `+`, `-`, `++`, `--`, `/`, regex
    if (pendingDroppedSemicolon) {
      if (
        (!sawNewlineAfterPendingSemi && kind !== ts.SyntaxKind.CloseBraceToken) ||
        ASI_DANGEROUS_NEXT_AFTER_SEMI.has(kind)
      ) {
        rawTokens.push({ kind: ts.SyntaxKind.SemicolonToken, value: ';' });
      }
      pendingDroppedSemicolon = false;
      sawNewlineAfterPendingSemi = false;
    }

    // Preserve ASI-sensitive and restricted-production newlines:
    // - `return\nvalue`, `throw\n`, `break\n`, `continue\n`, `yield\n`, `async\nfunction`
    // - `a\n++b` vs `a++\nb`, `(x)\n=> x` (newline before `=>` is a syntax error!)
    if (
      sawNewlineSinceCode &&
      prevNonTriviaKind !== null &&
      (ASI_SENSITIVE_PREV_KINDS.has(prevNonTriviaKind) ||
        kind === ts.SyntaxKind.PlusPlusToken ||
        kind === ts.SyntaxKind.MinusMinusToken ||
        kind === ts.SyntaxKind.EqualsGreaterThanToken) &&
      kind !== ts.SyntaxKind.CloseBraceToken
    ) {
      rawTokens.push({ kind: ts.SyntaxKind.NewLineTrivia, value: 'ASI_NL' });
    }

    // Update control-flow header tracking
    if (kind === ts.SyntaxKind.OpenParenToken) {
      const isControlHeader =
        prevNonTriviaKind !== null && CONTROL_PAREN_KEYWORDS.has(prevNonTriviaKind);
      const isForHeader = prevNonTriviaKind === ts.SyntaxKind.ForKeyword;
      parenStack.push({ isControlHeader, isForHeader });
      afterControlHeader = false;
    } else if (kind === ts.SyntaxKind.CloseParenToken) {
      const top = parenStack.pop();
      afterControlHeader = Boolean(top?.isControlHeader);
    } else if (kind === ts.SyntaxKind.ElseKeyword || kind === ts.SyntaxKind.DoKeyword) {
      afterControlHeader = true;
    } else {
      afterControlHeader = false;
    }

    if (kind === ts.SyntaxKind.StringLiteral) {
      // Normalize single vs double quotes while preserving exact string contents
      rawTokens.push({ kind, value: `STR:${scanner.getTokenValue()}` });
      prevNonTriviaKind = kind;
      sawNewlineSinceCode = false;
      continue;
    }

    rawTokens.push({ kind, value: scanner.getTokenText() });
    prevNonTriviaKind = kind;
    sawNewlineSinceCode = false;
  }

  // CRITICAL: Check trailing deferred semicolon against the next context line (ASI hazard at block EOF!)
  if (pendingDroppedSemicolon) {
    if (nextContextStartsWithAsiHazard(nextContextLine) || nextCodeLineUnknown) {
      rawTokens.push({ kind: ts.SyntaxKind.SemicolonToken, value: ';' });
    }
    pendingDroppedSemicolon = false;
  }

  // Drop trailing commas immediately before '}', ']', or ')' (including when closing token is on next context line)
  const nextContextFirstChar = nextContextLine?.trimStart()[0];
  const nextContextClosesCollection =
    nextContextFirstChar === '}' ||
    nextContextFirstChar === ']' ||
    nextContextFirstChar === ')';

  const filtered: string[] = [];
  for (let i = 0; i < rawTokens.length; i++) {
    const cur = rawTokens[i];
    if (cur.kind === ts.SyntaxKind.CommaToken) {
      const prev = i > 0 ? rawTokens[i - 1] : undefined;
      const next = rawTokens[i + 1];
      const isSparseArrayComma = prev?.kind === ts.SyntaxKind.CommaToken;
      if (!isSparseArrayComma) {
        if (
          next &&
          (next.kind === ts.SyntaxKind.CloseBraceToken ||
            next.kind === ts.SyntaxKind.CloseBracketToken ||
            next.kind === ts.SyntaxKind.CloseParenToken)
        ) {
          continue;
        }
        if (!next && nextContextClosesCollection && prev) {
          continue;
        }
      }
    }
    filtered.push(cur.value);
  }

  return filtered.join('\0');
}

function normalizeGenericFragment(text: string): string {
  // For CSS/SCSS/HTML/JSON/YAML: NEVER strip whitespace completely (would collapse `.a .b` into `.a.b`
  // or `<p>Confirm Order</p>` into `<p>ConfirmOrder</p>`) and NEVER strip `;` (meaningful in CSS/SCSS).
  // Only normalize indentation (leading/trailing whitespace per line) and collapse non-quoted runs of spaces
  // to a single space while preserving quoted string contents intact (fixes S1-C3-05).
  const lines = text.split(/\r?\n/);
  const normalizedLines: string[] = [];

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    let out = '';
    let i = 0;
    const len = trimmed.length;
    let inSpace = false;

    while (i < len) {
      const ch = trimmed[i];
      if (ch === '"' || ch === "'") {
        let j = i + 1;
        let closed = false;
        let inner = '';
        while (j < len) {
          const c = trimmed[j];
          if (c === '\\' && j + 1 < len) {
            inner += c + trimmed[j + 1];
            j += 2;
            continue;
          }
          if (c === ch) {
            closed = true;
            j++;
            break;
          }
          inner += c;
          j++;
        }
        if (closed) {
          if (inSpace) {
            out += ' ';
            inSpace = false;
          }
          out += `${ch}${inner}${ch}`;
          i = j;
          continue;
        }
      }

      if (ch === ' ' || ch === '\t') {
        inSpace = true;
        i++;
        continue;
      }

      if (inSpace) {
        out += ' ';
        inSpace = false;
      }
      out += ch;
      i++;
    }

    normalizedLines.push(out);
  }

  return normalizedLines.join('\n');
}

interface LineSpan {
  startLine: number;
  endLine: number;
}

interface SensitiveSourceSpans {
  multilineTemplates: LineSpan[];
  jsxTexts: LineSpan[];
  htmlPreRanges: LineSpan[];
  fileLines?: string[];
}

function collectHtmlPreRanges(content: string): LineSpan[] {
  const ranges: LineSpan[] = [];
  const lines = content.split(/\r?\n/);
  let openStart: number | null = null;
  let openTag: 'pre' | 'textarea' | null = null;

  for (let i = 0; i < lines.length; i++) {
    const lineNum = i + 1;
    const line = lines[i];
    if (openStart === null) {
      const openMatch = line.match(/<(pre|textarea)\b/i);
      if (openMatch) {
        const tag = openMatch[1].toLowerCase() as 'pre' | 'textarea';
        const closeRe = new RegExp(`</${tag}\\s*>`, 'i');
        if (closeRe.test(line.slice((openMatch.index ?? 0) + openMatch[0].length))) {
          ranges.push({ startLine: lineNum, endLine: lineNum });
        } else {
          openStart = lineNum;
          openTag = tag;
        }
      }
    } else if (openTag) {
      const closeRe = new RegExp(`</${openTag}\\s*>`, 'i');
      if (closeRe.test(line)) {
        ranges.push({ startLine: openStart, endLine: lineNum });
        openStart = null;
        openTag = null;
      }
    }
  }
  if (openStart !== null) {
    ranges.push({ startLine: openStart, endLine: lines.length });
  }
  return ranges;
}

function collectSensitiveSourceSpans(
  file: ParsedFileDiff,
  isTsOrJs: boolean,
  isJsx: boolean,
  sourceFileCache?: Map<string, ts.SourceFile>,
): SensitiveSourceSpans {
  const multilineTemplates: LineSpan[] = [];
  const jsxTexts: LineSpan[] = [];
  const htmlPreRanges: LineSpan[] = [];

  if (!file.newContent || file.newContent.length > MAX_AST_FILE_BYTES) {
    return { multilineTemplates, jsxTexts, htmlPreRanges };
  }

  const fileLines = file.newContent.split(/\r?\n/);

  if (HTML_LIKE_EXT_RE.test(file.path)) {
    htmlPreRanges.push(...collectHtmlPreRanges(file.newContent));
    return { multilineTemplates, jsxTexts, htmlPreRanges, fileLines };
  }

  if (!isTsOrJs) {
    return { multilineTemplates, jsxTexts, htmlPreRanges, fileLines };
  }

  try {
    const sf = getOrParseSourceFile(file.path, file.newContent, sourceFileCache);
    const visit = (node: ts.Node): void => {
      if (
        ts.isNoSubstitutionTemplateLiteral(node) ||
        ts.isTemplateHead(node) ||
        ts.isTemplateMiddle(node) ||
        ts.isTemplateTail(node)
      ) {
        const startLine = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
        const endLine = sf.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
        if (endLine > startLine) {
          multilineTemplates.push({ startLine, endLine });
        }
      } else if (isJsx && ts.isJsxText(node) && !node.containsOnlyTriviaWhiteSpaces) {
        const startLine = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
        const endLine = sf.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
        jsxTexts.push({ startLine, endLine });
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  } catch {
    // fallback safely
  }

  return { multilineTemplates, jsxTexts, htmlPreRanges, fileLines };
}

function lineNumbersOverlapSpans(lineNumbers: number[], spans: LineSpan[]): boolean {
  if (lineNumbers.length === 0 || spans.length === 0) return false;
  for (const ln of lineNumbers) {
    for (const span of spans) {
      if (ln >= span.startLine && ln <= span.endLine) {
        return true;
      }
    }
  }
  return false;
}

function isFormatOnlyChangeBlock(
  delLines: string[],
  addLines: string[],
  addLineNumbers: number[],
  isTsOrJs: boolean,
  isJsx: boolean,
  prevContextLine?: string,
  nextContextLine?: string,
  nextCodeLineUnknown = false,
  spans?: SensitiveSourceSpans,
): boolean {
  // Pure blank-line insertion/deletion within a hunk is formatting-only
  // UNLESS it occurs inside a multi-line template literal or HTML <pre>/<textarea> block
  const allDelBlank = delLines.every((l) => l.trim() === '');
  const allAddBlank = addLines.every((l) => l.trim() === '');
  if (spans && lineNumbersOverlapSpans(addLineNumbers, spans.multilineTemplates)) {
    return false;
  }
  if (spans && lineNumbersOverlapSpans(addLineNumbers, spans.htmlPreRanges)) {
    return false;
  }
  if (allDelBlank && allAddBlank) {
    return true;
  }

  // Non-blank pure insertion or pure deletion is NEVER format-only
  if (delLines.length === 0 || addLines.length === 0) {
    return false;
  }

  const delText = delLines.join('\n');
  const addText = addLines.join('\n');

  if (isTsOrJs) {
    // Reject edits spanning unbalanced template literals when full AST isn't available
    if (hasUnbalancedBackticks(delText) || hasUnbalancedBackticks(addText)) {
      return false;
    }

    // Protect JSX/TSX visible text edits (spaces, semicolons, punctuation inside JSX text)
    if (isJsx) {
      const delJsxRuns = extractJsxTextRuns(delText);
      const addJsxRuns = extractJsxTextRuns(addText);
      if (delJsxRuns.length !== addJsxRuns.length) {
        return false;
      }
      for (let i = 0; i < delJsxRuns.length; i++) {
        if (delJsxRuns[i] !== addJsxRuns[i]) {
          return false;
        }
      }
      if (spans && lineNumbersOverlapSpans(addLineNumbers, spans.jsxTexts)) {
        const delTrimmed = delLines.map((l) => l.trim()).filter(Boolean);
        const addTrimmed = addLines.map((l) => l.trim()).filter(Boolean);
        if (
          delTrimmed.length !== addTrimmed.length ||
          !delTrimmed.every((l, idx) => l === addTrimmed[idx])
        ) {
          return false;
        }
      }
    }
  }

  let normDel: string;
  let normAdd: string;

  if (isTsOrJs) {
    try {
      normDel = normalizeTsFragment(
        delText,
        isJsx,
        prevContextLine,
        nextContextLine,
        nextCodeLineUnknown,
      );
      normAdd = normalizeTsFragment(
        addText,
        isJsx,
        prevContextLine,
        nextContextLine,
        nextCodeLineUnknown,
      );
    } catch {
      normDel = normalizeGenericFragment(delText);
      normAdd = normalizeGenericFragment(addText);
    }
  } else {
    normDel = normalizeGenericFragment(delText);
    normAdd = normalizeGenericFragment(addText);
  }

  if (normDel.length === 0 && normAdd.length === 0) {
    return allDelBlank && allAddBlank;
  }

  return normDel === normAdd;
}

function isFormatOnlyHunk(
  hunk: DiffHunk,
  filePath: string,
  isTsOrJs: boolean,
  isJsx: boolean,
  spans: SensitiveSourceSpans,
): boolean {
  // Never collapse HTML/XML/SVG hunks touching <pre>, <textarea>, or white-space: pre
  if (HTML_LIKE_EXT_RE.test(filePath)) {
    const hunkText = hunk.lines.map((l) => l.content).join('\n');
    if (HTML_WHITESPACE_TAG_RE.test(hunkText)) {
      return false;
    }
  }

  // CRITICAL (S1-C3-05): Split hunk into contiguous change blocks separated by `context` lines.
  // NEVER combine `del` and `add` lines across intervening `context` lines (moving a guard past
  // a context statement like `deleteAllOrders()` is a CRITICAL logic change, NOT formatting!).
  interface HunkChangeBlock {
    delLines: string[];
    addLines: string[];
    addLineNumbers: number[];
    prevContextLine?: string;
    nextContextLine?: string;
    nextCodeLineUnknown: boolean;
  }

  const blocks: HunkChangeBlock[] = [];
  let curDel: string[] = [];
  let curAdd: string[] = [];
  let curAddLineNums: number[] = [];
  let blockStartIdx = -1;
  let blockLastNewLine: number | null = null;

  const findPrevCodeContext = (beforeIdx: number): string | undefined => {
    for (let j = beforeIdx - 1; j >= 0; j--) {
      const l = hunk.lines[j];
      if (l.type === 'context' && !isCommentOrBlankLine(l.content)) {
        return l.content;
      }
      if (l.type !== 'context') break;
    }
    return undefined;
  };

  const findNextCodeContext = (
    fromIdx: number,
    lastNewLine: number | null,
  ): { line?: string; unknown: boolean } => {
    for (let j = fromIdx; j < hunk.lines.length; j++) {
      const l = hunk.lines[j];
      if (l.type === 'context') {
        if (!isCommentOrBlankLine(l.content)) {
          return { line: l.content, unknown: false };
        }
      } else {
        // Another change block follows immediately without code context
        break;
      }
    }
    // Check fileLines beyond hunk if full newContent is available
    if (spans.fileLines && lastNewLine !== null) {
      for (let ln = lastNewLine; ln < spans.fileLines.length; ln++) {
        if (!isCommentOrBlankLine(spans.fileLines[ln])) {
          return { line: spans.fileLines[ln], unknown: false };
        }
      }
      // Reached EOF of file -> safe (no ASI hazard after EOF)
      return { line: undefined, unknown: false };
    }
    // If hunk ends with at least one context line, we are likely at EOF or comment-only tail;
    // if hunk has zero trailing context and no fileLines, next code line is unknown.
    const endedWithContext = fromIdx < hunk.lines.length && hunk.lines[fromIdx]?.type === 'context';
    return { line: undefined, unknown: !endedWithContext && !spans.fileLines };
  };

  const flushBlock = (endIdx: number): void => {
    if (curDel.length > 0 || curAdd.length > 0) {
      const prevContextLine = findPrevCodeContext(blockStartIdx);
      const nextCtx = findNextCodeContext(endIdx, blockLastNewLine);
      blocks.push({
        delLines: curDel,
        addLines: curAdd,
        addLineNumbers: curAddLineNums,
        prevContextLine,
        nextContextLine: nextCtx.line,
        nextCodeLineUnknown: nextCtx.unknown,
      });
      curDel = [];
      curAdd = [];
      curAddLineNums = [];
      blockStartIdx = -1;
    }
  };

  for (let idx = 0; idx < hunk.lines.length; idx++) {
    const line = hunk.lines[idx];
    if (line.type === 'del') {
      if (blockStartIdx === -1) blockStartIdx = idx;
      curDel.push(line.content);
    } else if (line.type === 'add') {
      if (blockStartIdx === -1) blockStartIdx = idx;
      curAdd.push(line.content);
      if (line.newLineNumber !== null) {
        curAddLineNums.push(line.newLineNumber);
        blockLastNewLine = line.newLineNumber;
      }
    } else {
      flushBlock(idx);
      if (line.newLineNumber !== null) {
        blockLastNewLine = line.newLineNumber;
      }
    }
  }
  flushBlock(hunk.lines.length);

  if (blocks.length === 0) {
    return false;
  }

  return blocks.every((block) =>
    isFormatOnlyChangeBlock(
      block.delLines,
      block.addLines,
      block.addLineNumbers,
      isTsOrJs,
      isJsx,
      block.prevContextLine,
      block.nextContextLine,
      block.nextCodeLineUnknown,
      spans,
    ),
  );
}

function detectFormatOnlyHunks(
  file: ParsedFileDiff,
  sourceFileCache?: Map<string, ts.SourceFile>,
): number[] {
  // NEVER mark indentation/whitespace-sensitive languages (.py, .pyi, .sh, .md, .tsv, .yaml, Makefile, etc.) as format-only!
  if (INDENT_SENSITIVE_EXT_RE.test(file.path)) {
    return [];
  }

  const isTsOrJs = TS_JS_EXT_RE.test(file.path);
  const isJsx = JSX_EXT_RE.test(file.path);
  const spans = collectSensitiveSourceSpans(file, isTsOrJs, isJsx, sourceFileCache);
  const indices: number[] = [];

  for (let hIdx = 0; hIdx < file.hunks.length; hIdx++) {
    if (isFormatOnlyHunk(file.hunks[hIdx], file.path, isTsOrJs, isJsx, spans)) {
      indices.push(hIdx);
    }
  }

  return indices;
}

// ----------------------------------------------------------------------------
// B. Moved Code Block Detection
// ----------------------------------------------------------------------------

interface ExtractedDeclaration {
  symbolName: string;
  kind: MovedCodeBlock['kind'];
  startLine: number;
  endLine: number;
  lineCount: number;
  /** Strict ordered normalized token sequence (with comments & non-ASI whitespace stripped only). */
  normalizedBody: string;
  totalTokens: number;
}

function hasExportModifier(node: ts.Node): boolean {
  if (!ts.canHaveModifiers(node)) return false;
  return Boolean(ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
}

function unwrapInitializer(expr: ts.Expression): ts.Expression {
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
  if (
    ts.isCallExpression(cur) &&
    ts.isPropertyAccessExpression(cur.expression) &&
    cur.expression.name.text === 'freeze' &&
    cur.arguments.length === 1
  ) {
    return unwrapInitializer(cur.arguments[0]);
  }
  return cur;
}

function tokenizeBodyWithoutComments(
  rawText: string,
  isJsx: boolean,
  jsxTexts: string[] = [],
): { normalizedBody: string; totalTokens: number } {
  const variant = isJsx ? ts.LanguageVariant.JSX : ts.LanguageVariant.Standard;
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, variant, rawText);
  const tokens: string[] = [];
  const templateBraceDepthStack: number[] = [];
  let prevNonTriviaKind: ts.SyntaxKind | null = null;
  let sawNewlineSinceCode = false;

  while (true) {
    let kind = scanner.scan();
    if (kind === ts.SyntaxKind.EndOfFileToken) break;

    if (kind === ts.SyntaxKind.WhitespaceTrivia) {
      continue;
    }
    if (kind === ts.SyntaxKind.NewLineTrivia) {
      sawNewlineSinceCode = true;
      continue;
    }
    if (
      kind === ts.SyntaxKind.SingleLineCommentTrivia ||
      kind === ts.SyntaxKind.MultiLineCommentTrivia
    ) {
      continue;
    }

    // Re-scan template continuation after closing `}` of `${expr}`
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

    // Re-scan regex literal after expression-starting tokens
    if (
      (kind === ts.SyntaxKind.SlashToken || kind === ts.SyntaxKind.SlashEqualsToken) &&
      (prevNonTriviaKind === null || REGEX_PRECEDING_KINDS.has(prevNonTriviaKind))
    ) {
      kind = scanner.reScanSlashToken();
    }

    // Preserve ASI-sensitive newlines so moving a function while breaking `return`/`async`/`=>` never collapses
    if (
      sawNewlineSinceCode &&
      prevNonTriviaKind !== null &&
      (ASI_SENSITIVE_PREV_KINDS.has(prevNonTriviaKind) ||
        kind === ts.SyntaxKind.PlusPlusToken ||
        kind === ts.SyntaxKind.MinusMinusToken ||
        kind === ts.SyntaxKind.EqualsGreaterThanToken) &&
      kind !== ts.SyntaxKind.CloseBraceToken
    ) {
      tokens.push('ASI_NL');
    }

    if (kind === ts.SyntaxKind.StringLiteral) {
      tokens.push(`STR:${scanner.getTokenValue()}`);
    } else {
      const tok = scanner.getTokenText();
      if (tok) {
        tokens.push(`${kind}:${tok}`);
      }
    }

    prevNonTriviaKind = kind;
    sawNewlineSinceCode = false;
  }

  for (const jt of jsxTexts) {
    tokens.push(`JSXTEXT:${jt}`);
  }

  return {
    normalizedBody: tokens.join('\0'),
    totalTokens: tokens.length,
  };
}

function extractPropertyNameText(name: ts.PropertyName): string | null {
  if (
    ts.isIdentifier(name) ||
    ts.isStringLiteral(name) ||
    ts.isNumericLiteral(name) ||
    ts.isPrivateIdentifier(name)
  ) {
    return name.text;
  }
  return null;
}

function collectNodeJsxTexts(node: ts.Node, sf: ts.SourceFile): string[] {
  const texts: string[] = [];
  const visit = (n: ts.Node): void => {
    if (ts.isJsxText(n) && !n.containsOnlyTriviaWhiteSpaces) {
      const raw = n.getText(sf).replace(/^\s*\r?\n\s*|\s*\r?\n\s*$/g, '');
      if (raw.length > 0) {
        texts.push(raw);
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(node);
  return texts;
}

function extractDeclarations(sf: ts.SourceFile, isJsx: boolean): ExtractedDeclaration[] {
  const decls: ExtractedDeclaration[] = [];
  const sourceText = sf.text;

  const pushDecl = (
    symbolName: string,
    kind: MovedCodeBlock['kind'],
    node: ts.Node,
  ): void => {
    const startPos = node.getStart(sf);
    const endPos = node.getEnd();
    const startLine = sf.getLineAndCharacterOfPosition(startPos).line + 1;
    const endLine = sf.getLineAndCharacterOfPosition(endPos).line + 1;
    const lineCount = endLine - startLine + 1;
    if (lineCount < MIN_BLOCK_LINES) return;

    const rawText = sourceText.slice(startPos, endPos);
    const jsxTexts = isJsx ? collectNodeJsxTexts(node, sf) : [];
    const { normalizedBody, totalTokens } = tokenizeBodyWithoutComments(
      rawText,
      isJsx,
      jsxTexts,
    );
    if (totalTokens === 0) return;

    decls.push({
      symbolName,
      kind,
      startLine,
      endLine,
      lineCount,
      normalizedBody,
      totalTokens,
    });
  };

  for (const stmt of sf.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name && stmt.body) {
      pushDecl(stmt.name.text, 'function', stmt);
      continue;
    }

    if (ts.isClassDeclaration(stmt) && stmt.name) {
      const className = stmt.name.text;
      pushDecl(className, 'class', stmt);

      for (const member of stmt.members) {
        if (ts.isMethodDeclaration(member) && member.body) {
          const methodName = extractPropertyNameText(member.name);
          if (methodName) {
            pushDecl(`${className}.${methodName}`, 'method', member);
          }
        }
      }
      continue;
    }

    if (ts.isInterfaceDeclaration(stmt)) {
      pushDecl(stmt.name.text, 'interface', stmt);
      continue;
    }

    if (ts.isVariableStatement(stmt) && hasExportModifier(stmt)) {
      const declarations = stmt.declarationList.declarations;
      for (const decl of declarations) {
        if (!ts.isIdentifier(decl.name) || !decl.initializer) continue;
        const init = unwrapInitializer(decl.initializer);
        if (
          ts.isArrowFunction(init) ||
          ts.isFunctionExpression(init) ||
          ts.isObjectLiteralExpression(init)
        ) {
          const targetNode = declarations.length === 1 ? stmt : decl;
          pushDecl(decl.name.text, 'const', targetNode);
        }
      }
    }
  }

  return decls;
}

/**
 * Strict ordered normalized token-sequence equality (100% exact ordered match after stripping
 * comments and non-ASI formatting whitespace only). Swapping arguments, inverting operators,
 * or reordering statements NEVER produces a collapsed movedBlock!
 */
function computeBodySimilarity(a: ExtractedDeclaration, b: ExtractedDeclaration): number {
  if (a.totalTokens === 0 || b.totalTokens === 0) {
    return 0;
  }
  if (a.totalTokens !== b.totalTokens) {
    return 0;
  }
  return a.normalizedBody === b.normalizedBody ? 1.0 : 0;
}

function countRangeOverlap(startLine: number, endLine: number, lineSet: Set<number>): number {
  let count = 0;
  for (let line = startLine; line <= endLine; line++) {
    if (lineSet.has(line)) count++;
  }
  return count;
}

function collectDiffLineSets(hunks: DiffHunk[]): {
  deletedOldLines: Set<number>;
  addedNewLines: Set<number>;
} {
  const deletedOldLines = new Set<number>();
  const addedNewLines = new Set<number>();

  for (const hunk of hunks) {
    for (const line of hunk.lines) {
      if (line.type === 'del' && line.oldLineNumber !== null) {
        deletedOldLines.add(line.oldLineNumber);
      } else if (line.type === 'add' && line.newLineNumber !== null) {
        addedNewLines.add(line.newLineNumber);
      }
    }
  }

  return { deletedOldLines, addedNewLines };
}

function detectMovedBlocksInSources(
  file: ParsedFileDiff,
  oldSf: ts.SourceFile,
  newSf: ts.SourceFile,
): MovedCodeBlock[] {
  const isJsx = JSX_EXT_RE.test(file.path);
  const { deletedOldLines, addedNewLines } = collectDiffLineSets(file.hunks);
  if (deletedOldLines.size === 0 || addedNewLines.size === 0) {
    return [];
  }

  const oldDecls = extractDeclarations(oldSf, isJsx);
  const newDecls = extractDeclarations(newSf, isJsx);
  if (oldDecls.length === 0 || newDecls.length === 0) {
    return [];
  }

  const oldByKey = new Map<string, ExtractedDeclaration[]>();
  for (const decl of oldDecls) {
    const key = `${decl.kind}::${decl.symbolName}`;
    let list = oldByKey.get(key);
    if (!list) {
      list = [];
      oldByKey.set(key, list);
    }
    list.push(decl);
  }

  const usedOldDecls = new Set<ExtractedDeclaration>();
  const rawMatches: MovedCodeBlock[] = [];

  for (const newDecl of newDecls) {
    const key = `${newDecl.kind}::${newDecl.symbolName}`;
    const candidates = oldByKey.get(key);
    if (!candidates || candidates.length === 0) continue;

    // New declaration must overlap diff additions significantly (re-added at new location)
    const addOverlap = countRangeOverlap(newDecl.startLine, newDecl.endLine, addedNewLines);
    if (addOverlap === 0 || addOverlap / newDecl.lineCount < MIN_DIFF_OVERLAP_RATIO) {
      continue;
    }

    let bestOld: ExtractedDeclaration | null = null;
    let bestSim = 0;

    for (const oldDecl of candidates) {
      if (usedOldDecls.has(oldDecl)) continue;
      if (Math.abs(newDecl.startLine - oldDecl.startLine) < MIN_MOVED_LINE_SHIFT) continue;

      // Old declaration must overlap diff deletions significantly (deleted at old location)
      const delOverlap = countRangeOverlap(oldDecl.startLine, oldDecl.endLine, deletedOldLines);
      if (delOverlap === 0 || delOverlap / oldDecl.lineCount < MIN_DIFF_OVERLAP_RATIO) {
        continue;
      }

      const sim = computeBodySimilarity(oldDecl, newDecl);
      if (sim >= MIN_MOVED_SIMILARITY && sim > bestSim) {
        bestSim = sim;
        bestOld = oldDecl;
      }
    }

    if (bestOld) {
      usedOldDecls.add(bestOld);
      rawMatches.push({
        symbolName: newDecl.symbolName,
        kind: newDecl.kind,
        oldStartLine: bestOld.startLine,
        oldEndLine: bestOld.endLine,
        newStartLine: newDecl.startLine,
        newEndLine: newDecl.endLine,
        lineCount: newDecl.lineCount,
        similarity: Math.round(bestSim * 1000) / 1000,
      });
    }
  }

  if (rawMatches.length <= 1) {
    return rawMatches;
  }

  // Filter out methods strictly enclosed inside a moved class block to avoid duplicate badges
  const movedClasses = rawMatches.filter((m) => m.kind === 'class');
  const filtered =
    movedClasses.length === 0
      ? rawMatches
      : rawMatches.filter((m) => {
          if (m.kind !== 'method') return true;
          return !movedClasses.some(
            (cls) =>
              cls.oldStartLine <= m.oldStartLine &&
              m.oldEndLine <= cls.oldEndLine &&
              cls.newStartLine <= m.newStartLine &&
              m.newEndLine <= cls.newEndLine,
          );
        });

  filtered.sort(
    (a, b) =>
      a.newStartLine - b.newStartLine ||
      a.oldStartLine - b.oldStartLine ||
      a.symbolName.localeCompare(b.symbolName),
  );

  return filtered;
}

async function fetchOldFileContent(
  repoPath: string,
  ref: string,
  filePath: string,
): Promise<string | null> {
  const gitPath = filePath.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!gitPath) return null;

  try {
    const { stdout } = await execFile('git', ['show', `${ref}:${gitPath}`], {
      cwd: repoPath,
      timeout: GIT_SHOW_TIMEOUT_MS,
      maxBuffer: GIT_SHOW_MAX_BUFFER,
    });
    return stdout;
  } catch {
    return null;
  }
}

// ----------------------------------------------------------------------------
// Public Entry Point
// ----------------------------------------------------------------------------

async function resolveMergeBaseRef(
  repoPath: string,
  baseRef?: string,
  headRef?: string,
): Promise<string> {
  const cleanedBase = baseRef?.trim();
  if (!cleanedBase || cleanedBase === 'HEAD') {
    return 'HEAD';
  }
  const cleanedHead = headRef?.trim() || 'HEAD';
  const baseCandidates = cleanedBase.startsWith('origin/')
    ? [cleanedBase]
    : [cleanedBase, `origin/${cleanedBase}`];

  for (const cand of baseCandidates) {
    try {
      const { stdout } = await execFile('git', ['merge-base', cand, cleanedHead], {
        cwd: repoPath,
        timeout: GIT_SHOW_TIMEOUT_MS,
      });
      const sha = stdout.trim();
      if (sha) return sha;
    } catch {
      // try next candidate
    }
  }
  return cleanedBase;
}

export async function analyzeSemanticDiff(
  files: ParsedFileDiff[],
  repoPath: string,
  baseRef?: string,
  sourceFileCache?: Map<string, ts.SourceFile>,
  headRef?: string,
): Promise<void> {
  try {
    const eligibleFiles = files
      .filter(
        (f) =>
          !f.isNoise &&
          !f.isBinary &&
          (f.status === 'modified' || f.status === 'renamed'),
      )
      .slice(0, MAX_MODIFIED_FILES);

    if (eligibleFiles.length === 0) {
      return;
    }

    const movedBlockCandidates: ParsedFileDiff[] = [];

    // Pass A: Format-only hunk detection (synchronous, fast)
    for (const file of eligibleFiles) {
      try {
        const formatOnlyIndices = detectFormatOnlyHunks(file, sourceFileCache);
        if (formatOnlyIndices.length > 0) {
          file.formatOnlyHunkIndices = formatOnlyIndices;
        } else {
          file.formatOnlyHunkIndices = undefined;
        }
      } catch {
        file.formatOnlyHunkIndices = undefined;
      }

      if (
        TS_JS_EXT_RE.test(file.path) &&
        file.additions >= MIN_BLOCK_LINES &&
        file.deletions >= MIN_BLOCK_LINES &&
        file.newContent &&
        file.newContent.length <= MAX_AST_FILE_BYTES
      ) {
        movedBlockCandidates.push(file);
      }
    }

    // Pass B: Moved code block detection (bounded concurrency pool of 8 for git show)
    if (movedBlockCandidates.length === 0 || !repoPath) {
      return;
    }

    const ref = await resolveMergeBaseRef(repoPath, baseRef, headRef);
    let cursor = 0;
    const workerCount = Math.min(GIT_SHOW_CONCURRENCY, movedBlockCandidates.length);

    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (cursor < movedBlockCandidates.length) {
          const file = movedBlockCandidates[cursor++];
          try {
            const oldPath = file.oldPath || file.path;
            const oldContent = await fetchOldFileContent(repoPath, ref, oldPath);
            if (!oldContent || oldContent.length > MAX_AST_FILE_BYTES) {
              continue;
            }
            if (!file.newContent) {
              continue;
            }

            const newSf = getOrParseSourceFile(file.path, file.newContent, sourceFileCache);
            const oldSf = ts.createSourceFile(
              oldPath.replace(/\\/g, '/'),
              oldContent,
              ts.ScriptTarget.Latest,
              true,
            );

            const movedBlocks = detectMovedBlocksInSources(file, oldSf, newSf);
            if (movedBlocks.length > 0) {
              file.movedBlocks = movedBlocks;
            } else {
              file.movedBlocks = undefined;
            }
          } catch {
            // Silently skip any individual file failure
          }
        }
      }),
    );
  } catch {
    // Never throw from semantic diff analysis
  }
}
