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
const MIN_MOVED_SIMILARITY = 0.92;
const MIN_DIFF_OVERLAP_RATIO = 0.6;

const TS_JS_EXT_RE = /\.(ts|tsx|js|jsx|mts|cts|mjs|cjs)$/i;
const JSX_EXT_RE = /\.(tsx|jsx)$/i;

// ----------------------------------------------------------------------------
// A. Format-Only Hunk Detection
// ----------------------------------------------------------------------------

const ASI_SENSITIVE_PREV_KINDS = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.ReturnKeyword,
  ts.SyntaxKind.ThrowKeyword,
  ts.SyntaxKind.BreakKeyword,
  ts.SyntaxKind.ContinueKeyword,
  ts.SyntaxKind.YieldKeyword,
]);

function normalizeTsFragment(text: string, isJsx: boolean): string {
  const variant = isJsx ? ts.LanguageVariant.JSX : ts.LanguageVariant.Standard;
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, variant, text);
  const rawTokens: Array<{ kind: ts.SyntaxKind; value: string }> = [];
  let prevNonTriviaKind: ts.SyntaxKind | null = null;
  let sawNewlineAfterAsiKeyword = false;

  while (true) {
    let kind = scanner.scan();
    if (kind === ts.SyntaxKind.EndOfFileToken) break;

    if (kind === ts.SyntaxKind.WhitespaceTrivia) {
      continue;
    }

    if (kind === ts.SyntaxKind.NewLineTrivia) {
      if (prevNonTriviaKind !== null && ASI_SENSITIVE_PREV_KINDS.has(prevNonTriviaKind)) {
        sawNewlineAfterAsiKeyword = true;
      }
      continue;
    }

    // Re-scan regex literal after expression-starting tokens so `/don't/` isn't corrupted
    if (
      (kind === ts.SyntaxKind.SlashToken || kind === ts.SyntaxKind.SlashEqualsToken) &&
      (prevNonTriviaKind === null ||
        prevNonTriviaKind === ts.SyntaxKind.OpenParenToken ||
        prevNonTriviaKind === ts.SyntaxKind.OpenBracketToken ||
        prevNonTriviaKind === ts.SyntaxKind.OpenBraceToken ||
        prevNonTriviaKind === ts.SyntaxKind.CommaToken ||
        prevNonTriviaKind === ts.SyntaxKind.SemicolonToken ||
        prevNonTriviaKind === ts.SyntaxKind.ColonToken ||
        prevNonTriviaKind === ts.SyntaxKind.EqualsToken ||
        prevNonTriviaKind === ts.SyntaxKind.EqualsGreaterThanToken ||
        prevNonTriviaKind === ts.SyntaxKind.ReturnKeyword ||
        prevNonTriviaKind === ts.SyntaxKind.ExclamationToken ||
        prevNonTriviaKind === ts.SyntaxKind.AmpersandAmpersandToken ||
        prevNonTriviaKind === ts.SyntaxKind.BarBarToken)
    ) {
      kind = scanner.reScanSlashToken();
    }

    if (kind === ts.SyntaxKind.SemicolonToken) {
      // Explicit semicolon terminates an ASI-sensitive statement cleanly
      sawNewlineAfterAsiKeyword = false;
      prevNonTriviaKind = kind;
      continue;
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

    // Preserve ASI-sensitive newline (`return\nvalue` != `return value` — fixes S1-C3-05!)
    if (sawNewlineAfterAsiKeyword) {
      rawTokens.push({ kind: ts.SyntaxKind.NewLineTrivia, value: 'ASI_NL' });
      sawNewlineAfterAsiKeyword = false;
    }

    if (kind === ts.SyntaxKind.StringLiteral) {
      // Normalize single vs double quotes while preserving exact string contents
      rawTokens.push({ kind, value: `STR:${scanner.getTokenValue()}` });
      prevNonTriviaKind = kind;
      continue;
    }

    rawTokens.push({ kind, value: scanner.getTokenText() });
    prevNonTriviaKind = kind;
  }

  // Drop trailing commas immediately before '}', ']', or ')'
  const filtered: string[] = [];
  for (let i = 0; i < rawTokens.length; i++) {
    const cur = rawTokens[i];
    if (cur.kind === ts.SyntaxKind.CommaToken) {
      const next = rawTokens[i + 1];
      if (
        next &&
        (next.kind === ts.SyntaxKind.CloseBraceToken ||
          next.kind === ts.SyntaxKind.CloseBracketToken ||
          next.kind === ts.SyntaxKind.CloseParenToken)
      ) {
        continue;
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

function isFormatOnlyChangeBlock(
  delLines: string[],
  addLines: string[],
  isTsOrJs: boolean,
  isJsx: boolean,
): boolean {
  // Pure blank-line insertion/deletion within a hunk is formatting-only
  const allDelBlank = delLines.every((l) => l.trim() === '');
  const allAddBlank = addLines.every((l) => l.trim() === '');
  if (allDelBlank && allAddBlank) {
    return true;
  }

  // Non-blank pure insertion or pure deletion is NEVER format-only
  if (delLines.length === 0 || addLines.length === 0) {
    return false;
  }

  const delText = delLines.join('\n');
  const addText = addLines.join('\n');

  let normDel: string;
  let normAdd: string;

  if (isTsOrJs) {
    try {
      normDel = normalizeTsFragment(delText, isJsx);
      normAdd = normalizeTsFragment(addText, isJsx);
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

function isFormatOnlyHunk(hunk: DiffHunk, isTsOrJs: boolean, isJsx: boolean): boolean {
  // CRITICAL (S1-C3-05): Split hunk into contiguous change blocks separated by `context` lines.
  // NEVER combine `del` and `add` lines across intervening `context` lines (moving a guard past
  // a context statement like `deleteAllOrders()` is a CRITICAL logic change, NOT formatting!).
  const blocks: Array<{ delLines: string[]; addLines: string[] }> = [];
  let curDel: string[] = [];
  let curAdd: string[] = [];

  const flushBlock = (): void => {
    if (curDel.length > 0 || curAdd.length > 0) {
      blocks.push({ delLines: curDel, addLines: curAdd });
      curDel = [];
      curAdd = [];
    }
  };

  for (const line of hunk.lines) {
    if (line.type === 'del') {
      curDel.push(line.content);
    } else if (line.type === 'add') {
      curAdd.push(line.content);
    } else {
      flushBlock();
    }
  }
  flushBlock();

  if (blocks.length === 0) {
    return false;
  }

  return blocks.every((block) =>
    isFormatOnlyChangeBlock(block.delLines, block.addLines, isTsOrJs, isJsx),
  );
}

function detectFormatOnlyHunks(file: ParsedFileDiff): number[] {
  const isTsOrJs = TS_JS_EXT_RE.test(file.path);
  const isJsx = JSX_EXT_RE.test(file.path);
  const indices: number[] = [];

  for (let hIdx = 0; hIdx < file.hunks.length; hIdx++) {
    if (isFormatOnlyHunk(file.hunks[hIdx], isTsOrJs, isJsx)) {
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
  normalizedBody: string;
  tokenCounts: Map<string, number>;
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
): { normalizedBody: string; tokenCounts: Map<string, number>; totalTokens: number } {
  const variant = isJsx ? ts.LanguageVariant.JSX : ts.LanguageVariant.Standard;
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, variant, rawText);
  const tokens: string[] = [];
  const tokenCounts = new Map<string, number>();

  while (true) {
    const kind = scanner.scan();
    if (kind === ts.SyntaxKind.EndOfFileToken) break;
    const tok = scanner.getTokenText();
    if (!tok) continue;
    tokens.push(tok);
    tokenCounts.set(tok, (tokenCounts.get(tok) ?? 0) + 1);
  }

  return {
    normalizedBody: tokens.join(' '),
    tokenCounts,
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
    const { normalizedBody, tokenCounts, totalTokens } = tokenizeBodyWithoutComments(
      rawText,
      isJsx,
    );
    if (totalTokens === 0) return;

    decls.push({
      symbolName,
      kind,
      startLine,
      endLine,
      lineCount,
      normalizedBody,
      tokenCounts,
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

function computeBodySimilarity(a: ExtractedDeclaration, b: ExtractedDeclaration): number {
  if (a.normalizedBody === b.normalizedBody) {
    return 1.0;
  }

  if (a.totalTokens === 0 || b.totalTokens === 0) {
    return 0;
  }

  // Fast upper-bound check before scanning token maps:
  // multiset Jaccard <= min(|A|, |B|) / max(|A|, |B|)
  const minTotal = Math.min(a.totalTokens, b.totalTokens);
  const maxTotal = Math.max(a.totalTokens, b.totalTokens);
  if (minTotal / maxTotal < MIN_MOVED_SIMILARITY) {
    return 0;
  }

  let intersection = 0;
  const [smaller, larger] =
    a.tokenCounts.size <= b.tokenCounts.size
      ? [a.tokenCounts, b.tokenCounts]
      : [b.tokenCounts, a.tokenCounts];

  for (const [token, countA] of smaller.entries()) {
    const countB = larger.get(token);
    if (countB !== undefined) {
      intersection += countA < countB ? countA : countB;
    }
  }

  const union = a.totalTokens + b.totalTokens - intersection;
  if (union <= 0) return 0;
  return intersection / union;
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
      .filter((f) => !f.isNoise && !f.isBinary && f.status === 'modified')
      .slice(0, MAX_MODIFIED_FILES);

    if (eligibleFiles.length === 0) {
      return;
    }

    const movedBlockCandidates: ParsedFileDiff[] = [];

    // Pass A: Format-only hunk detection (synchronous, fast)
    for (const file of eligibleFiles) {
      try {
        const formatOnlyIndices = detectFormatOnlyHunks(file);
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
