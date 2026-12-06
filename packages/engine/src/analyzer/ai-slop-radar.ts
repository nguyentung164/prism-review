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

const AI_NARRATION_PATTERNS: RegExp[] = [
  /^\/\/\s*(?:step|phase|stage)\s+\d+\s*[:.-]/i,
  /^\/\/\s*(?:initialize|init|create|define|declare|setup|set up|configure)\s+(?:the|a|an|our|new)\b/i,
  /^\/\/\s*(?:helper|utility)\s+(?:function|method|class)\s+(?:to|for)\b/i,
  /^\/\/\s*(?:loop|iterate)\s+(?:through|over)\b/i,
  /^\/\/\s*(?:return|returning)\s+(?:the\s+)?(?:result|value|response|data|output|array|object|list|items)\b/i,
  /^\/\/\s*(?:check|verify|ensure|validate)\s+(?:if|that|whether)\s+(?:the|a|an|we)\b/i,
  /^\/\/\s*(?:handle|process|fetch|get|set|update|calculate|compute|convert|format|parse|filter|map|sort|extract)\s+(?:the|a|an)\b/i,
  /^\/\/\s*(?:import|export)\s+(?:the|necessary|required)\b/i,
  /^\/\/\s*(?:start|end)\s+of\b/i,
];

const DIRECTIVE_COMMENT_RE =
  /^(?:\/\/\s*(?:@ts-|eslint-|prism-ignore|prettier-ignore|vitest-|istanbul|c8|v8|region|endregion)|\/\/\/\s*<reference|\/\*\s*(?:eslint|istanbul|c8|v8|@preserve))/i;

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
  if (addedLineNumbers.size === 0) return true;
  for (let l = startLine; l <= endLine; l++) {
    if (addedLineNumbers.has(l)) return true;
  }
  return false;
}

function isCommentOnlyLine(trimmed: string): boolean {
  return (
    trimmed.startsWith('//') ||
    trimmed.startsWith('/*') ||
    trimmed.startsWith('*') ||
    trimmed === '*/'
  );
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

    // ------------------------------------------------------------------------
    // Detector #7: High-Churn Rewrite (>= 4 commits touching the same file)
    // ------------------------------------------------------------------------
    const touches = touchCounts.get(normPath) ?? 0;
    if (touches >= 4 && !seenChurnFiles.has(normPath)) {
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
    // ------------------------------------------------------------------------
    if (isSpec) {
      // 2a. Newly added .skip / xit / xdescribe
      for (const entry of addedLines) {
        const trimmed = entry.content.trim();
        if (!trimmed || isCommentOnlyLine(trimmed)) continue;
        const match = trimmed.match(DISABLED_TEST_RE);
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

      // 2b. Net deleted expect(...) / assert(...) lines per hunk
      for (const hunk of file.hunks) {
        let deletedAsserts = 0;
        let addedAsserts = 0;
        let firstDeletedLine: number | undefined;
        let sampleDeleted = '';

        for (const line of hunk.lines) {
          const trimmed = line.content.trim();
          if (!trimmed || isCommentOnlyLine(trimmed)) continue;
          if (!ASSERTION_CALL_RE.test(trimmed)) continue;

          if (line.type === 'del') {
            deletedAsserts++;
            if (firstDeletedLine == null) {
              firstDeletedLine = line.oldLineNumber ?? hunk.newStart ?? 1;
              sampleDeleted = trimmed.slice(0, 110);
            }
          } else if (line.type === 'add') {
            addedAsserts++;
          }
        }

        if (deletedAsserts > addedAsserts) {
          const netRemoved = deletedAsserts - addedAsserts;
          stats.deletedTests++;
          pushSignal({
            kind: 'deleted-test-assertion',
            severity: 'high',
            filePath: file.path,
            line: firstDeletedLine ?? hunk.newStart ?? 1,
            unitId,
            title: `Xóa ${netRemoved} assertion kiểm thử trong file spec`,
            detail: `Hunk đã xóa ${deletedAsserts} dòng expect/assert (chỉ thêm lại ${addedAsserts}), ví dụ: \`${sampleDeleted}\`. Cần xác minh không bỏ sót kiểm tra regression.`,
            scoreImpact: 20,
          });
        }
      }
    }

    // ------------------------------------------------------------------------
    // Detector #3: AI Verbose / Narration Comments
    // ------------------------------------------------------------------------
    if (isCode && addedLines.length > 0) {
      let commentLines = 0;
      let codeLines = 0;
      let firstCommentLine: number | undefined;
      const narrationHits: Array<{ line: number; text: string }> = [];

      for (const entry of addedLines) {
        const trimmed = entry.content.trim();
        if (!trimmed) continue;

        if (isCommentOnlyLine(trimmed)) {
          if (DIRECTIVE_COMMENT_RE.test(trimmed)) continue;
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

      const commentToCodeRatio = commentLines / Math.max(1, codeLines);
      const triggeredByNarration = narrationHits.length >= 3;
      const triggeredByDensity = commentLines >= 8 && commentToCodeRatio > 0.35;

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
    // Detector #5: Untyped Escape Hatches (accumulated per unit)
    // ------------------------------------------------------------------------
    if (isTsJs && !isSpec && addedLines.length > 0) {
      const unitHits = escapeHatchesByUnit.get(unitId) ?? [];
      for (const entry of addedLines) {
        const lineText = entry.content;
        const patterns: Array<{ re: RegExp; kind: string; weight: number }> = [
          { re: /\bas\s+unknown\s+as\b/g, kind: 'as unknown as', weight: 1 },
          { re: /\bas\s+any\b/g, kind: 'as any', weight: 1 },
          { re: /@ts-nocheck\b/g, kind: '@ts-nocheck', weight: 2 },
          { re: /@ts-ignore\b/g, kind: '@ts-ignore', weight: 1 },
          { re: /eslint-disable(?:-next-line|-line)?\b/g, kind: 'eslint-disable', weight: 1 },
        ];
        for (const p of patterns) {
          let m: RegExpExecArray | null;
          while ((m = p.re.exec(lineText)) !== null) {
            unitHits.push({
              filePath: file.path,
              line: entry.lineNumber,
              kind: p.kind,
              weight: p.weight,
            });
            if (!m[0]) break;
          }
        }
      }
      if (unitHits.length > 0) {
        escapeHatchesByUnit.set(unitId, unitHits);
      }
    }

    // ------------------------------------------------------------------------
    // TypeScript AST Detectors (#1 Silent Catch Swallow & #4 Unused Abstraction)
    // ------------------------------------------------------------------------
    if (isTsJs && file.status !== 'deleted') {
      const sourceText = prFileSourceMap.get(normPath);
      if (sourceText) {
        const sf = ts.createSourceFile(
          file.path,
          sourceText,
          ts.ScriptTarget.Latest,
          true,
          getScriptKind(file.path),
        );

        let abstractionsInFile = 0;

        const visit = (node: ts.Node): void => {
          // Detector #1A: try { ... } catch (e) {} / catch { /* ignore */ }
          if (ts.isCatchClause(node)) {
            const startLine = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
            const endLine = sf.getLineAndCharacterOfPosition(node.block.getEnd()).line + 1;
            const nonEmptyStatements = node.block.statements.filter(
              (s) => !ts.isEmptyStatement(s),
            );
            if (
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

          // Detector #4: Unused / Single-Use Trivial Abstraction (non-spec top-level declarations)
          if (!isSpec && abstractionsInFile < 3 && node.parent === sf) {
            // 4a. Top-level function declaration
            if (ts.isFunctionDeclaration(node) && node.name && node.body) {
              const fnName = node.name.text;
              const startLine = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
              const endLine = sf.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
              const bodyLines = countNonEmptyLines(node.body.getText(sf));
              const stmtCount = node.body.statements.length;

              if (
                fnName.length >= 4 &&
                !EXEMPT_ABSTRACTION_NAMES.has(fnName) &&
                !EXEMPT_ABSTRACTION_SUFFIXES.some((suf) => fnName.endsWith(suf)) &&
                !isLikelyJsxComponent(fnName, node) &&
                overlapsAddedLines(startLine, endLine, addedLineNumbers) &&
                bodyLines >= 1 &&
                bodyLines <= 3 &&
                stmtCount <= 2
              ) {
                const totalRefs = countWholeWordOccurrences(combinedPrCorpus, fnName);
                const externalRefs = Math.max(0, totalRefs - 1);
                if (externalRefs <= 1) {
                  abstractionsInFile++;
                  stats.singleUseAbstractions++;
                  pushSignal({
                    kind: 'unused-abstraction',
                    severity: 'medium',
                    filePath: file.path,
                    line: startLine,
                    unitId,
                    title: `Hàm helper nhỏ \`${fnName}\` (${bodyLines} dòng) chỉ dùng ${externalRefs} lần`,
                    detail: `Hàm \`${fnName}\` mới thêm chỉ gồm ${bodyLines} dòng lệnh đơn giản nhưng chỉ được tham chiếu ${externalRefs} lần trong toàn bộ PR — nên inline để tránh phân mảnh code.`,
                    scoreImpact: 11,
                  });
                }
              }
            }

            // 4b. Top-level const fn = (...) => ...
            if (ts.isVariableStatement(node)) {
              for (const decl of node.declarationList.declarations) {
                if (abstractionsInFile >= 3) break;
                if (!ts.isIdentifier(decl.name) || !decl.initializer) continue;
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
                  !isLikelyJsxComponent(fnName, init) &&
                  overlapsAddedLines(startLine, endLine, addedLineNumbers) &&
                  bodyLines >= 1 &&
                  bodyLines <= 3 &&
                  stmtCount <= 2
                ) {
                  const totalRefs = countWholeWordOccurrences(combinedPrCorpus, fnName);
                  const externalRefs = Math.max(0, totalRefs - 1);
                  if (externalRefs <= 1) {
                    abstractionsInFile++;
                    stats.singleUseAbstractions++;
                    pushSignal({
                      kind: 'unused-abstraction',
                      severity: 'medium',
                      filePath: file.path,
                      line: startLine,
                      unitId,
                      title: `Helper \`${fnName}\` (${bodyLines} dòng) chỉ dùng ${externalRefs} lần`,
                      detail: `Arrow/helper \`${fnName}\` mới thêm chỉ dài ${bodyLines} dòng nhưng chỉ được gọi ${externalRefs} lần trong PR — dấu hiệu over-abstraction thường thấy khi AI sinh code.`,
                      scoreImpact: 11,
                    });
                  }
                }
              }
            }

            // 4c. Trivial wrapper class without Angular/Nest decorators
            if (ts.isClassDeclaration(node) && node.name && !hasAnyDecorator(node)) {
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
                    severity: 'medium',
                    filePath: file.path,
                    line: startLine,
                    unitId,
                    title: `Wrapper class \`${clsName}\` quá mỏng, chỉ dùng ${externalRefs} lần`,
                    detail: `Class \`${clsName}\` chỉ chứa ${memberCount} thành phần (${bodyLines} dòng) và được tham chiếu ${externalRefs} lần trong PR — cân nhắc dùng hàm thuần hoặc inline.`,
                    scoreImpact: 11,
                  });
                }
              }
            }
          }

          ts.forEachChild(node, visit);
        };

        visit(sf);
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
  const seenDuplicates = new Set<string>();
  for (const dup of run.duplicates ?? []) {
    const normNew = normalizePath(dup.newFilePath);
    const key = `${normNew}::${dup.newSymbol}`;
    if (seenDuplicates.has(key)) continue;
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
  const highSeverityBonus = highSeverityCount >= 2 ? 8 : 0;
  const unitFactor = Math.max(1, Math.sqrt(Math.max(1, activeUnits.length) / 2));
  const peakUnitScore = unitScores[0]?.slopScore ?? 0;

  const overallSlopScore =
    signals.length === 0
      ? 0
      : Math.min(
          100,
          Math.round(Math.max(rawImpact / unitFactor, peakUnitScore * 0.85) + highSeverityBonus),
        );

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
