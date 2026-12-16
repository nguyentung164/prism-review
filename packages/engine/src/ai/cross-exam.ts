import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  AiBudgetSettings,
  AngularUnit,
  BlastRadiusCaller,
  CrossExamReport,
  CrossExamRequest,
  CrossExamStatus,
  CrossExamVerdict,
  DiffHunk,
  Finding,
  FindingSeverity,
  ParsedFileDiff,
  ReviewProvider,
  ReviewRun
} from '@prism/shared';
import { detectEnvironment } from '../git/github.js';
import type { PrismDatabase } from '../storage/db.js';
import { runClaudeStructured } from './claude-cli.js';
import { runCodexStructured } from './codex-cli.js';
import {
  BASE_CLI_HARNESS_TOKENS_CLAUDE,
  BASE_CLI_HARNESS_TOKENS_CODEX,
  LEAN_CLI_OVERHEAD_SAVED_TOKENS_CLAUDE,
  LEAN_CLI_OVERHEAD_SAVED_TOKENS_CODEX,
  calculateCostUsd,
  createDefaultAiBudgetSettings,
  estimateTokensFromText,
  evaluateBudgetGuard,
  resolveAiModel,
  resolveModelRates
} from './pricing.js';
import {
  RateLimitError,
  type AiCliProvider,
  type AiReasoningEffort
} from './provider.js';

const DEFAULT_MAX_FINDINGS = 12;
const HARD_MAX_FINDINGS = 50;
const MAX_FINDINGS_PER_CLI_BATCH = 8;
const MAX_PROMPT_BYTES = 24_000;
const MAX_DISK_FILE_BYTES = 2 * 1024 * 1024;
const CROSS_EXAM_TIMEOUT_MS = 120_000;

export const CROSS_EXAM_VERDICT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['verdicts'],
  properties: {
    verdicts: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: [
          'findingId',
          'status',
          'defenseArgument',
          'judgeVerdict',
          'confidenceAfter',
          'recommendedAction'
        ],
        properties: {
          findingId: {
            type: 'string',
            description: 'Exact findingId from the input list.'
          },
          status: {
            type: 'string',
            enum: ['verified-consensus', 'disputed', 'refuted'],
            description: 'Final cross-examination verdict status.'
          },
          defenseArgument: {
            type: 'string',
            description:
              'Focused counter-argument from the Defense Attorney grounded in the real file lines, diff hunk, and compiler ground truth (in Vietnamese, technical symbols in English).'
          },
          judgeVerdict: {
            type: 'string',
            description:
              'Impartial Council Judge ruling reconciling Prosecutor and Defense evidence (in Vietnamese, technical symbols in English).'
          },
          confidenceAfter: {
            type: 'number',
            minimum: 0,
            maximum: 1,
            description: 'Calibrated confidence score (0..1) after adversarial cross-examination.'
          },
          recommendedAction: {
            type: 'string',
            enum: ['keep', 'review-human', 'dismiss'],
            description: 'Actionable recommendation for the Tech Lead.'
          }
        }
      }
    }
  }
} as const;

export interface RawCrossExamVerdictItem {
  findingId: string;
  status: 'verified-consensus' | 'disputed' | 'refuted';
  defenseArgument: string;
  judgeVerdict: string;
  confidenceAfter: number;
  recommendedAction: 'keep' | 'review-human' | 'dismiss';
}

export interface CrossExamRunnerRequest {
  provider: AiCliProvider;
  repoPath: string;
  systemPrompt: string;
  userPrompt: string;
  schema: Record<string, unknown>;
  model?: string;
  effort?: AiReasoningEffort;
  leanCliFlags?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
  findings: Finding[];
}

export interface CrossExamRunnerResponse {
  verdicts: RawCrossExamVerdictItem[];
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
    costUsd?: number;
    model?: string;
  };
  durationMs?: number;
}

export type CrossExamRunnerFn = (
  req: CrossExamRunnerRequest
) => Promise<
  | CrossExamRunnerResponse
  | RawCrossExamVerdictItem[]
  | { verdicts?: RawCrossExamVerdictItem[] }
>;

export interface CrossExamEnvironmentOverride {
  claudeInstalled: boolean;
  codexInstalled: boolean;
}

export interface RunCrossExaminationParams {
  run: ReviewRun;
  request?: CrossExamRequest;
  db?: PrismDatabase;
  signal?: AbortSignal;
  runnerOverride?: CrossExamRunnerFn;
  environmentOverride?: CrossExamEnvironmentOverride;
}

interface ParsedIgnoreDirective {
  matched: boolean;
  all: boolean;
  ruleIds: Set<string>;
}

interface FindingEvidenceContext {
  finding: Finding;
  normalizedFilePath: string;
  unit?: AngularUnit;
  parsedFile?: ParsedFileDiff;
  diskLines: string[] | null;
  diskSource: 'disk' | 'snapshot' | 'none';
  diskError?: string;
  matchingHunk?: DiffHunk;
  diffLineMap: Map<number, string>;
  lineInDiffHunk: boolean;
  nearDiffHunk: boolean;
  surroundingDiskSnippet: string;
  surroundingDiffSnippet: string;
  compilerBrokenCallers: BlastRadiusCaller[];
}

const SEVERITY_ORDER: Record<FindingSeverity, number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
  info: 4
};

function normalizePosixPath(filePath: string): string {
  return filePath.trim().replace(/\\/g, '/').replace(/^\.\//, '');
}

function normalizeWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function isAiFinding(finding: Finding): boolean {
  return finding.source === 'claude-cli' || finding.source === 'codex-cli';
}

function providerDisplayName(provider: Finding['source'] | AiCliProvider | 'deterministic'): string {
  switch (provider) {
    case 'claude-cli':
      return 'Claude CLI';
    case 'codex-cli':
      return 'Codex CLI';
    case 'deterministic':
      return 'Kiểm chứng tĩnh';
    case 'ast-100':
      return 'AST 100%';
    case 'custom-rule':
      return 'Rule dự án';
    case 'repo-dna':
      return 'Repo DNA';
    case 'human':
      return 'Tech Lead';
  }
}

function computeFindingPriorityTier(finding: Finding): number {
  if (finding.severity === 'critical') return 0;
  if (finding.severity === 'high') return 1;
  if (isAiFinding(finding)) return 2;
  return 3;
}

/**
 * Selects target findings for cross-examination.
 * Honors explicit `request.findingIds` if provided; otherwise picks non-shadow,
 * non-dismissed, non-false-positive findings prioritized by
 * `critical` -> `high` -> AI findings (`claude-cli`/`codex-cli`) -> others,
 * capped at `request.maxFindings ?? 12`.
 */
export function selectTargetFindings(
  run: ReviewRun,
  request?: CrossExamRequest
): Finding[] {
  const explicitMax =
    typeof request?.maxFindings === 'number' && Number.isFinite(request.maxFindings)
      ? Math.max(1, Math.min(HARD_MAX_FINDINGS, Math.floor(request.maxFindings)))
      : undefined;

  if (request?.findingIds && request.findingIds.length > 0) {
    const byId = new Map(run.findings.map((f) => [f.id, f]));
    const seen = new Set<string>();
    const selected: Finding[] = [];
    for (const id of request.findingIds) {
      if (seen.has(id)) continue;
      const found = byId.get(id);
      if (found && found.shadow !== true) {
        seen.add(id);
        selected.push(found);
      }
    }
    return selected.slice(0, explicitMax ?? HARD_MAX_FINDINGS);
  }

  const cap = explicitMax ?? DEFAULT_MAX_FINDINGS;
  const eligible = run.findings.filter(
    (f) =>
      f.shadow !== true &&
      f.decision !== 'dismissed' &&
      f.decision !== 'false-positive'
  );

  eligible.sort((a, b) => {
    const tierDiff = computeFindingPriorityTier(a) - computeFindingPriorityTier(b);
    if (tierDiff !== 0) return tierDiff;
    const aiDiff = Number(isAiFinding(b)) - Number(isAiFinding(a));
    if (aiDiff !== 0) return aiDiff;
    const sevDiff = SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity];
    if (sevDiff !== 0) return sevDiff;
    return (
      a.filePath.localeCompare(b.filePath) ||
      a.line - b.line ||
      a.id.localeCompare(b.id)
    );
  });

  return eligible.slice(0, cap);
}

/**
 * Opposite-model selection (Anti-Confirmation Bias):
 * - `claude-cli` finding -> defaults to `codex-cli` defense
 * - `codex-cli` finding -> defaults to `claude-cli` defense
 * - AST / RepoDNA / human or explicit request -> requested provider or best available CLI
 */
export function selectDefenseProviderForFinding(
  finding: Finding,
  opts?: {
    requestedProvider?: CrossExamRequest['defenseProvider'];
    runProvider?: ReviewProvider;
    availability?: { claude: boolean; codex: boolean };
  }
): {
  defenseProvider: AiCliProvider;
  preferredProvider: AiCliProvider;
  usedFallbackCli: boolean;
} {
  const requested = opts?.requestedProvider;
  const avail = opts?.availability;

  let preferredProvider: AiCliProvider;
  if (requested === 'claude-cli' || requested === 'codex-cli') {
    preferredProvider = requested;
  } else if (finding.source === 'claude-cli') {
    preferredProvider = 'codex-cli';
  } else if (finding.source === 'codex-cli') {
    preferredProvider = 'claude-cli';
  } else if (opts?.runProvider === 'claude-cli') {
    preferredProvider = 'codex-cli';
  } else if (opts?.runProvider === 'codex-cli') {
    preferredProvider = 'claude-cli';
  } else if (avail && avail.codex && !avail.claude) {
    preferredProvider = 'codex-cli';
  } else {
    preferredProvider = 'claude-cli';
  }

  if (!avail || (!avail.claude && !avail.codex)) {
    return {
      defenseProvider: preferredProvider,
      preferredProvider,
      usedFallbackCli: false
    };
  }

  if (preferredProvider === 'claude-cli') {
    if (avail.claude) {
      return { defenseProvider: 'claude-cli', preferredProvider, usedFallbackCli: false };
    }
    return { defenseProvider: 'codex-cli', preferredProvider, usedFallbackCli: true };
  }

  if (avail.codex) {
    return { defenseProvider: 'codex-cli', preferredProvider, usedFallbackCli: false };
  }
  return { defenseProvider: 'claude-cli', preferredProvider, usedFallbackCli: true };
}

function repoRealPrefix(repoReal: string): string {
  return repoReal.endsWith(path.sep) ? repoReal : `${repoReal}${path.sep}`;
}

function isContainedInRepo(targetPath: string, repoReal: string): boolean {
  if (targetPath === repoReal) return false;
  return targetPath.startsWith(repoRealPrefix(repoReal));
}

async function readContainedFileLines(
  repoReal: string | null,
  relFilePath: string,
  cache: Map<string, { lines: string[] | null; error?: string }>
): Promise<{ lines: string[] | null; error?: string }> {
  const norm = normalizePosixPath(relFilePath);
  if (cache.has(norm)) {
    return cache.get(norm)!;
  }

  if (!repoReal || !norm || norm.includes('\0')) {
    const res = { lines: null, error: 'Repository root unavailable on disk' };
    cache.set(norm, res);
    return res;
  }

  if (norm.split('/').some((seg) => seg === '.git')) {
    const res = { lines: null, error: 'Refused reading path inside .git directory' };
    cache.set(norm, res);
    return res;
  }

  const candidatePath = path.resolve(repoReal, norm);
  if (!isContainedInRepo(candidatePath, repoReal)) {
    const res = { lines: null, error: 'Path escapes repository root' };
    cache.set(norm, res);
    return res;
  }

  try {
    const targetReal = await fs.realpath(candidatePath);
    if (!isContainedInRepo(targetReal, repoReal)) {
      const res = { lines: null, error: 'Symlink escapes repository root' };
      cache.set(norm, res);
      return res;
    }

    const stat = await fs.stat(targetReal);
    if (!stat.isFile()) {
      const res = { lines: null, error: 'Target is not a regular file' };
      cache.set(norm, res);
      return res;
    }
    if (stat.size > MAX_DISK_FILE_BYTES) {
      const res = { lines: null, error: 'Target file exceeds 2MB safety cap' };
      cache.set(norm, res);
      return res;
    }

    const raw = await fs.readFile(targetReal, 'utf8');
    const lines = raw.split(/\r?\n/);
    const res = { lines };
    cache.set(norm, res);
    return res;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const res = { lines: null, error: msg };
    cache.set(norm, res);
    return res;
  }
}

function buildFileIndex(run: ReviewRun): Map<string, { unit: AngularUnit; file: ParsedFileDiff }> {
  const index = new Map<string, { unit: AngularUnit; file: ParsedFileDiff }>();
  for (const unit of run.units) {
    for (const file of unit.files) {
      const norm = normalizePosixPath(file.path);
      index.set(norm, { unit, file });
    }
  }
  return index;
}

function formatDiffHunkAroundLine(hunk: DiffHunk | undefined, targetLine: number): string {
  if (!hunk || hunk.lines.length === 0) return '[không có diff hunk trùng khớp]';

  // Keep up to 24 lines centered around targetLine so prompt remains crisp
  let centerIdx = hunk.lines.findIndex(
    (dl) => dl.newLineNumber !== null && dl.newLineNumber >= targetLine
  );
  if (centerIdx < 0) centerIdx = 0;

  const start = Math.max(0, centerIdx - 10);
  const end = Math.min(hunk.lines.length, start + 24);
  const rendered: string[] = [hunk.header];
  for (let i = start; i < end; i++) {
    const dl = hunk.lines[i];
    if (dl.type === 'add') {
      const ln = dl.newLineNumber !== null ? `L${dl.newLineNumber}` : 'L?';
      rendered.push(`+ ${ln.padEnd(5)} | ${dl.content}`);
    } else if (dl.type === 'del') {
      rendered.push(`-       | ${dl.content}`);
    } else {
      const ln = dl.newLineNumber !== null ? `L${dl.newLineNumber}` : 'L?';
      rendered.push(`  ${ln.padEnd(5)} | ${dl.content}`);
    }
  }
  return rendered.join('\n');
}

function formatDiskContextAroundLine(lines: string[] | null, targetLine: number): string {
  if (!lines || lines.length === 0) return '[không đọc được file thực tế trên đĩa]';

  const startLine = Math.max(1, targetLine - 12);
  const endLine = Math.min(lines.length, targetLine + 12);
  const out: string[] = [];

  // Include top 3 header lines if not already in window (to expose prism-ignore-file / imports)
  if (startLine > 4) {
    for (let ln = 1; ln <= Math.min(3, lines.length); ln++) {
      out.push(`  L${String(ln).padEnd(5)} | ${lines[ln - 1]}`);
    }
    out.push('  ...');
  }

  for (let ln = startLine; ln <= endLine; ln++) {
    const marker = ln === targetLine ? '>' : ' ';
    out.push(`${marker} L${String(ln).padEnd(5)} | ${lines[ln - 1]}`);
  }
  return out.join('\n');
}

async function gatherFindingContext(
  finding: Finding,
  run: ReviewRun,
  fileIndex: Map<string, { unit: AngularUnit; file: ParsedFileDiff }>,
  repoReal: string | null,
  diskCache: Map<string, { lines: string[] | null; error?: string }>
): Promise<FindingEvidenceContext> {
  const normalizedFilePath = normalizePosixPath(finding.filePath);
  const matchedEntry = fileIndex.get(normalizedFilePath);
  const unit =
    matchedEntry?.unit ?? run.units.find((u) => u.id === finding.unitId);
  const parsedFile = matchedEntry?.file;

  const diffLineMap = new Map<number, string>();
  let matchingHunk: DiffHunk | undefined;
  let lineInDiffHunk = false;
  let nearDiffHunk = false;

  if (parsedFile) {
    for (const hunk of parsedFile.hunks) {
      let hunkContainsExact = false;
      let hunkContainsNear = false;
      for (const dl of hunk.lines) {
        if (dl.newLineNumber !== null) {
          diffLineMap.set(dl.newLineNumber, dl.content);
          if (dl.newLineNumber === finding.line) {
            hunkContainsExact = true;
          } else if (Math.abs(dl.newLineNumber - finding.line) <= 2) {
            hunkContainsNear = true;
          }
        }
      }
      if (hunkContainsExact) {
        lineInDiffHunk = true;
        nearDiffHunk = true;
        matchingHunk = hunk;
      } else if (hunkContainsNear && !matchingHunk) {
        nearDiffHunk = true;
        matchingHunk = hunk;
      }
    }
    if (!matchingHunk && parsedFile.hunks.length > 0) {
      matchingHunk = parsedFile.hunks[0];
    }
  }

  const diskRead = await readContainedFileLines(repoReal, normalizedFilePath, diskCache);
  let diskLines: string[] | null = diskRead.lines;
  let diskSource: 'disk' | 'snapshot' | 'none' = diskLines ? 'disk' : 'none';

  if (!diskLines && typeof parsedFile?.newContent === 'string' && parsedFile.newContent.length > 0) {
    diskLines = parsedFile.newContent.split(/\r?\n/);
    diskSource = 'snapshot';
  }

  const targetLineText =
    diskLines && finding.line >= 1 && finding.line <= diskLines.length
      ? diskLines[finding.line - 1]
      : (diffLineMap.get(finding.line) ?? '');
  const findingTextBlob = [
    finding.title,
    finding.message,
    finding.evidenceQuote ?? '',
    finding.codeSnippet ?? '',
    targetLineText
  ].join(' ');
  const isUnrelatedStyleOrBoundaryRule =
    /^(?:struct-cross-feature-import|ng-missing-onpush|ts-console-log|ng-xss-innerhtml|ng-rxjs-subscribe-leak|hygiene-copy-paste-block|dna-duplicate-|drift-)/i.test(
      finding.ruleId
    );
  const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const isCompilerCallerRelevant = (c: BlastRadiusCaller): boolean => {
    const callerPath = normalizePosixPath(c.filePath);
    // 1. Direct match on the same file & target line (±2 lines)
    if (callerPath === normalizedFilePath && Math.abs(c.line - finding.line) <= 2) {
      return true;
    }
    // 2. Explicit compiler error code cited in finding message
    if (c.compilerCode && findingTextBlob.includes(c.compilerCode)) {
      return true;
    }
    // 3. Symbol match on target line or finding text (skip unrelated structural/style rules)
    if (isUnrelatedStyleOrBoundaryRule) {
      return false;
    }
    const sym = (c.symbol ?? '').trim();
    if (sym.length >= 2) {
      const symRe = new RegExp(`\\b${escapeRe(sym)}\\b`);
      if (symRe.test(findingTextBlob)) {
        return true;
      }
    }
    return false;
  };

  const compilerBrokenCallers: BlastRadiusCaller[] = [];
  const seenCaller = new Set<string>();
  const collectCallers = (callers: BlastRadiusCaller[]) => {
    for (const c of callers) {
      if (!c.compilerBroken) continue;
      if (!isCompilerCallerRelevant(c)) continue;
      const key = `${c.filePath}:${c.line}:${c.compilerCode ?? ''}`;
      if (seenCaller.has(key)) continue;
      seenCaller.add(key);
      compilerBrokenCallers.push(c);
    }
  };
  if (unit?.blastRadius?.length) {
    collectCallers(unit.blastRadius);
  }
  for (const u of run.units) {
    if (u.id === unit?.id) continue;
    for (const c of u.blastRadius) {
      if (c.compilerBroken && normalizePosixPath(c.filePath) === normalizedFilePath) {
        collectCallers([c]);
      }
    }
  }

  return {
    finding,
    normalizedFilePath,
    unit,
    parsedFile,
    diskLines,
    diskSource,
    diskError: diskRead.error,
    matchingHunk,
    diffLineMap,
    lineInDiffHunk,
    nearDiffHunk,
    surroundingDiskSnippet: formatDiskContextAroundLine(diskLines, finding.line),
    surroundingDiffSnippet: formatDiffHunkAroundLine(matchingHunk, finding.line),
    compilerBrokenCallers
  };
}

function buildProsecutorSummary(finding: Finding): string {
  const parts = [`[${finding.ruleId} · ${finding.severity.toUpperCase()}] ${finding.title}`];
  if (finding.message && finding.message.trim().length > 0) {
    const trimmed = finding.message.trim();
    parts.push(trimmed.length > 260 ? `${trimmed.slice(0, 257)}...` : trimmed);
  }
  return parts.join(' — ');
}

function isHtmlFilePath(filePath: string): boolean {
  return /\.(?:html?|svg|xml)$/i.test(filePath);
}

/**
 * Strips comments (`// ...`, `/* ... *\/`, `<!-- ... -->`) while preserving exact newline
 * offsets and leaving string literals intact so commented TODOs never count as executable code.
 */
function stripCodeCommentsPreserveLines(source: string, isHtml: boolean): string {
  if (!source) return source;
  const out: string[] = [];
  const len = source.length;
  let i = 0;

  if (isHtml) {
    while (i < len) {
      if (
        source[i] === '<' &&
        source[i + 1] === '!' &&
        source[i + 2] === '-' &&
        source[i + 3] === '-'
      ) {
        const end = source.indexOf('-->', i + 4);
        const stop = end >= 0 ? end + 3 : len;
        for (let k = i; k < stop; k++) {
          out.push(source[k] === '\n' ? '\n' : ' ');
        }
        i = stop;
        continue;
      }
      out.push(source[i]);
      i++;
    }
    return out.join('');
  }

  let quote: "'" | '"' | '`' | null = null;
  while (i < len) {
    const ch = source[i];
    const next = i + 1 < len ? source[i + 1] : '';

    if (quote !== null) {
      out.push(ch);
      if (ch === '\\' && i + 1 < len) {
        out.push(source[i + 1]);
        i += 2;
        continue;
      }
      if (ch === quote) {
        quote = null;
      } else if (ch === '\n' && quote !== '`') {
        quote = null;
      }
      i++;
      continue;
    }

    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      out.push(ch);
      i++;
      continue;
    }

    if (ch === '/' && next === '/') {
      while (i < len && source[i] !== '\n') {
        out.push(' ');
        i++;
      }
      continue;
    }

    if (ch === '/' && next === '*') {
      const end = source.indexOf('*/', i + 2);
      const stop = end >= 0 ? end + 2 : len;
      for (let k = i; k < stop; k++) {
        out.push(source[k] === '\n' ? '\n' : ' ');
      }
      i = stop;
      continue;
    }

    if (
      ch === '<' &&
      next === '!' &&
      source[i + 2] === '-' &&
      source[i + 3] === '-'
    ) {
      const end = source.indexOf('-->', i + 4);
      const stop = end >= 0 ? end + 3 : len;
      for (let k = i; k < stop; k++) {
        out.push(source[k] === '\n' ? '\n' : ' ');
      }
      i = stop;
      continue;
    }

    out.push(ch);
    i++;
  }

  return out.join('');
}

/**
 * Extracts actual comment bodies from a single source line while skipping string literals.
 * Also reports whether any non-whitespace executable code precedes the comment.
 */
function extractLineComments(
  lineText: string
): Array<{ body: string; hasLeadingCode: boolean }> {
  const comments: Array<{ body: string; hasLeadingCode: boolean }> = [];
  const len = lineText.length;
  let i = 0;
  let quote: "'" | '"' | '`' | null = null;
  let sawCode = false;

  while (i < len) {
    const ch = lineText[i];
    const next = i + 1 < len ? lineText[i + 1] : '';

    if (quote !== null) {
      if (ch === '\\' && i + 1 < len) {
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i++;
      continue;
    }

    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      sawCode = true;
      i++;
      continue;
    }

    if (ch === '/' && next === '/') {
      comments.push({
        body: lineText.slice(i + 2).trim(),
        hasLeadingCode: sawCode
      });
      break;
    }

    if (ch === '/' && next === '*') {
      const end = lineText.indexOf('*/', i + 2);
      const rawBody = end >= 0 ? lineText.slice(i + 2, end) : lineText.slice(i + 2);
      comments.push({
        body: rawBody.replace(/^\*+/, '').trim(),
        hasLeadingCode: sawCode
      });
      i = end >= 0 ? end + 2 : len;
      continue;
    }

    if (
      ch === '<' &&
      next === '!' &&
      lineText[i + 2] === '-' &&
      lineText[i + 3] === '-'
    ) {
      const end = lineText.indexOf('-->', i + 4);
      const rawBody = end >= 0 ? lineText.slice(i + 4, end) : lineText.slice(i + 4);
      comments.push({
        body: rawBody.trim(),
        hasLeadingCode: sawCode
      });
      i = end >= 0 ? end + 3 : len;
      continue;
    }

    if (ch === '#' && !sawCode) {
      comments.push({
        body: lineText.slice(i + 1).trim(),
        hasLeadingCode: false
      });
      break;
    }

    if (!/\s/.test(ch)) {
      sawCode = true;
    }
    i++;
  }

  return comments;
}

function parseIgnoreDirectiveRules(
  lineText: string,
  directive: 'prism-ignore-file' | 'prism-ignore-next-line' | 'prism-ignore-line',
  requireCommentOnlyLine = false
): ParsedIgnoreDirective {
  const comments = extractLineComments(lineText);
  if (comments.length === 0) {
    return { matched: false, all: false, ruleIds: new Set() };
  }

  const re = new RegExp(`^${directive}(?=$|[\\s:,(\\[])([^\\r\\n]*)$`, 'i');
  for (const comment of comments) {
    if (requireCommentOnlyLine && comment.hasLeadingCode) continue;
    const m = comment.body.match(re);
    if (!m) continue;

    const tail = (m[1] ?? '')
      .replace(/\s+(?:--|—)\s.*$/, '')
      .replace(/^\s*:/, '')
      .trim();

    if (!tail) {
      return { matched: true, all: true, ruleIds: new Set() };
    }

    // Preserve rule IDs with `/`, `.`, `:`, `@`, or wrapping `()` — NEVER drop
    // explicit non-matching tokens into `all: true`!
    const tokens = tail
      .split(/[\s,]+/)
      .map((t) => t.trim().replace(/^[(\[]+|[)\]]+$/g, ''))
      .filter((t) => t.length > 0);

    if (tokens.some((t) => t === '*' || t.toLowerCase() === 'all')) {
      return { matched: true, all: true, ruleIds: new Set() };
    }

    if (tokens.length === 0) {
      // Tail was non-empty (e.g. punctuation only) — do NOT treat as wildcard `all: true`.
      return { matched: true, all: false, ruleIds: new Set() };
    }

    return { matched: true, all: false, ruleIds: new Set(tokens) };
  }

  return { matched: false, all: false, ruleIds: new Set() };
}

function directiveMatchesRule(parsed: ParsedIgnoreDirective, ruleId: string): boolean {
  if (!parsed.matched) return false;
  return parsed.all || parsed.ruleIds.has(ruleId);
}

function findPrismIgnoreDirective(
  ctx: FindingEvidenceContext
): { directive: string; line: number; text: string } | null {
  const { finding, diskLines, diffLineMap } = ctx;
  const getLine = (ln: number): string | undefined => {
    if (diskLines && ln >= 1 && ln <= diskLines.length) {
      return diskLines[ln - 1];
    }
    return diffLineMap.get(ln);
  };

  // 1. Top 5 lines for prism-ignore-file (must be a comment-only line)
  for (let ln = 1; ln <= 5; ln++) {
    const text = getLine(ln);
    if (text && /prism-ignore-file/i.test(text)) {
      if (
        directiveMatchesRule(
          parseIgnoreDirectiveRules(text, 'prism-ignore-file', true),
          finding.ruleId
        )
      ) {
        return { directive: 'prism-ignore-file', line: ln, text: text.trim() };
      }
    }
  }

  // 2. Target line for prism-ignore-line ONLY (never accept prism-ignore-next-line on the same line)
  const targetText = getLine(finding.line);
  if (targetText && /prism-ignore-line\b/i.test(targetText)) {
    if (
      directiveMatchesRule(
        parseIgnoreDirectiveRules(targetText, 'prism-ignore-line', false),
        finding.ruleId
      )
    ) {
      return { directive: 'prism-ignore-line', line: finding.line, text: targetText.trim() };
    }
  }

  // 3. Preceding line (line - 1) for prism-ignore-next-line (must be inside a comment, not a string literal)
  if (finding.line > 1) {
    const prevText = getLine(finding.line - 1);
    if (prevText && /prism-ignore-next-line\b/i.test(prevText)) {
      if (
        directiveMatchesRule(
          parseIgnoreDirectiveRules(prevText, 'prism-ignore-next-line', true),
          finding.ruleId
        )
      ) {
        return {
          directive: 'prism-ignore-next-line',
          line: finding.line - 1,
          text: prevText.trim()
        };
      }
    }
  }

  return null;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function extractMethodBody(source: string, methodName: string): string | null {
  const re = new RegExp(
    `\\b${escapeRegExp(methodName)}\\s*\\([^)]*\\)(?:\\s*:\\s*[\\w<>\\[\\]\\s|]+)?\\s*\\{`
  );
  const match = re.exec(source);
  if (!match) return null;
  const openIdx = match.index + match[0].length - 1;
  let depth = 0;
  for (let i = openIdx; i < source.length; i++) {
    const ch = source[i];
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        return source.slice(openIdx + 1, i);
      }
    }
  }
  return source.slice(openIdx + 1);
}

/**
 * Extracts ONLY the target `[innerHTML]` / `bind-innerHTML` attribute expression on or spanning
 * `targetLineNum`, never bleeding into sibling HTML elements or adjacent lines lacking `;`.
 */
function extractHtmlInnerHtmlBinding(
  getStrippedLine: (ln: number) => string | undefined,
  targetLineNum: number
): string {
  const line = getStrippedLine(targetLineNum) ?? '';
  const bindingRe = /(?:\[innerHTML\]|bind-innerHTML)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
  const sameLineExprs: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = bindingRe.exec(line)) !== null) {
    sameLineExprs.push(m[1] ?? m[2] ?? '');
  }
  if (sameLineExprs.length > 0) {
    return sameLineExprs.join(' ');
  }

  // Handle a single multi-line attribute like `[innerHTML]="expr\n  | safeHtml"`
  const openAttrRe = /(?:\[innerHTML\]|bind-innerHTML)\s*=\s*(["'])/i;
  const selfOpen = openAttrRe.exec(line);
  if (selfOpen) {
    const quoteChar = selfOpen[1];
    const startAfterQuote = selfOpen.index + selfOpen[0].length;
    const chunks = [line.slice(startAfterQuote)];
    for (let ln = targetLineNum + 1; ln <= targetLineNum + 2; ln++) {
      const nextLine = getStrippedLine(ln);
      if (nextLine === undefined) break;
      const closeIdx = nextLine.indexOf(quoteChar);
      const tagEndIdx = nextLine.indexOf('>');
      if (closeIdx >= 0 && (tagEndIdx < 0 || closeIdx < tagEndIdx)) {
        chunks.push(nextLine.slice(0, closeIdx));
        return chunks.join('\n');
      }
      if (tagEndIdx >= 0) break;
      chunks.push(nextLine);
    }
    return chunks.join('\n');
  }

  if (targetLineNum > 1) {
    const prevLine = getStrippedLine(targetLineNum - 1) ?? '';
    const prevOpen = openAttrRe.exec(prevLine);
    if (prevOpen) {
      const quoteChar = prevOpen[1];
      const restPrev = prevLine.slice(prevOpen.index + prevOpen[0].length);
      if (!restPrev.includes(quoteChar) && !restPrev.includes('>')) {
        const closeIdx = line.indexOf(quoteChar);
        if (closeIdx >= 0) {
          return `${restPrev}\n${line.slice(0, closeIdx)}`;
        }
      }
    }
  }

  // Fall back strictly to the single target line — never merge sibling lines
  return line;
}

function getStrippedSourceHelpers(ctx: FindingEvidenceContext): {
  isHtml: boolean;
  strippedFullText: string;
  getRawLine: (ln: number) => string | undefined;
  getStrippedLine: (ln: number) => string | undefined;
  collectStrippedWindow: (before: number, after: number) => string;
  collectStrippedStatementWindow: (maxBefore: number, maxAfter: number) => string;
} {
  const { finding, diskLines, diffLineMap, normalizedFilePath } = ctx;
  const isHtml = isHtmlFilePath(normalizedFilePath);

  let strippedDiskLines: string[] | null = null;
  let strippedFullText = '';
  if (diskLines && diskLines.length > 0) {
    strippedFullText = stripCodeCommentsPreserveLines(diskLines.join('\n'), isHtml);
    strippedDiskLines = strippedFullText.split('\n');
  }

  const getRawLine = (ln: number): string | undefined =>
    diskLines && ln >= 1 && ln <= diskLines.length ? diskLines[ln - 1] : diffLineMap.get(ln);

  const getStrippedLine = (ln: number): string | undefined => {
    if (strippedDiskLines && ln >= 1 && ln <= strippedDiskLines.length) {
      return strippedDiskLines[ln - 1];
    }
    const diffLine = diffLineMap.get(ln);
    return diffLine !== undefined ? stripCodeCommentsPreserveLines(diffLine, isHtml) : undefined;
  };

  const collectStrippedWindow = (before: number, after: number): string => {
    const chunks: string[] = [];
    if (strippedDiskLines && strippedDiskLines.length > 0) {
      const start = Math.max(1, finding.line - before);
      const end = Math.min(strippedDiskLines.length, finding.line + after);
      for (let ln = start; ln <= end; ln++) {
        chunks.push(strippedDiskLines[ln - 1]);
      }
    } else {
      for (let ln = Math.max(1, finding.line - before); ln <= finding.line + after; ln++) {
        const line = getStrippedLine(ln);
        if (line !== undefined) chunks.push(line);
      }
    }
    return chunks.join('\n');
  };

  if (!strippedFullText) {
    strippedFullText = collectStrippedWindow(30, 30);
  }

  const startsWithContinuation = (trimmed: string): boolean =>
    /^(?:\.|[)\]]|\?(?!\.)|:|\||&&|\|\||\?\?|\+|,)/.test(trimmed);
  const endsWithContinuation = (trimmed: string): boolean =>
    /(?:[([,=+\-?:.|]|&&|\|\||\?\?|=>|\breturn)$/.test(trimmed);

  const collectStrippedStatementWindow = (maxBefore: number, maxAfter: number): string => {
    const targetStripped = getStrippedLine(finding.line);
    if (targetStripped === undefined) return '';
    if (isHtml) {
      return targetStripped;
    }

    const lines: string[] = [];
    const above: string[] = [];
    let nextCodeTrimmed = targetStripped.trim();

    // Scan upward ONLY across genuine statement/call-chain continuations, skipping pure comment lines
    // and refusing to pull unrelated no-semicolon prior statements.
    for (let ln = finding.line - 1; ln >= Math.max(1, finding.line - maxBefore); ln--) {
      const raw = getRawLine(ln);
      const stripped = getStrippedLine(ln);
      if (raw === undefined || stripped === undefined) break;
      const rawTrimmed = raw.trim();
      const trimmed = stripped.trim();
      if (rawTrimmed === '') break;
      if (trimmed === '') {
        // Pure comment line inside or above statement: skip its content without injecting comments
        continue;
      }
      if (
        trimmed.endsWith(';') ||
        trimmed === '}' ||
        trimmed === '};' ||
        (trimmed.endsWith('{') && !/=>\s*\{$/.test(trimmed))
      ) {
        break;
      }
      if (!startsWithContinuation(nextCodeTrimmed) && !endsWithContinuation(trimmed)) {
        break;
      }
      above.unshift(stripped);
      nextCodeTrimmed = trimmed;
    }
    lines.push(...above);
    lines.push(targetStripped);

    // Scan downward only while statement is genuinely unclosed/continued
    let prevCodeTrimmed = targetStripped.trim();
    if (!prevCodeTrimmed.endsWith(';')) {
      for (let ln = finding.line + 1; ln <= finding.line + maxAfter; ln++) {
        const raw = getRawLine(ln);
        const stripped = getStrippedLine(ln);
        if (raw === undefined || stripped === undefined) break;
        const rawTrimmed = raw.trim();
        const trimmed = stripped.trim();
        if (rawTrimmed === '') break;
        if (trimmed === '') continue;
        if (trimmed === '}' || trimmed === '};') break;
        if (!endsWithContinuation(prevCodeTrimmed) && !startsWithContinuation(trimmed)) {
          break;
        }
        lines.push(stripped);
        prevCodeTrimmed = trimmed;
        if (trimmed.endsWith(';')) break;
      }
    }

    return lines.join('\n');
  };

  return {
    isHtml,
    strippedFullText,
    getRawLine,
    getStrippedLine,
    collectStrippedWindow,
    collectStrippedStatementWindow
  };
}

function detectCodeMitigation(ctx: FindingEvidenceContext): string | null {
  const { finding, diskLines } = ctx;
  const probe = `${finding.ruleId} ${finding.title} ${finding.message}`.toLowerCase();
  const {
    isHtml,
    strippedFullText,
    getRawLine,
    getStrippedLine,
    collectStrippedWindow,
    collectStrippedStatementWindow
  } = getStrippedSourceHelpers(ctx);

  // 1. RxJS subscribe leak mitigation (takeUntilDestroyed / takeUntil / first / take(1) / matching ngOnDestroy unsubscribe)
  if (
    /subscribe|rxjs.*leak|memory\s*leak/i.test(probe) &&
    !/nested/i.test(finding.ruleId)
  ) {
    const stmtWin = collectStrippedStatementWindow(8, 5);
    const subIdx = stmtWin.search(/\.subscribe\s*\(/);
    const beforeSubscribe = subIdx >= 0 ? stmtWin.slice(0, subIdx) : stmtWin;

    if (/\btakeUntilDestroyed\s*\(/.test(beforeSubscribe)) {
      return 'phát hiện `takeUntilDestroyed(...)` ngay trong chuỗi RxJS của lệnh `.subscribe()` này nên stream đã tự hủy an toàn';
    }
    if (/(?<![.\w$])\btakeUntil\s*\(/.test(beforeSubscribe)) {
      return 'phát hiện toán tử `takeUntil(...)` trong cùng chuỗi pipe giúp tự động unsubscribe';
    }
    const pipeIdx = beforeSubscribe.search(/\.pipe\s*\(/);
    if (pipeIdx >= 0) {
      const pipeSegment = beforeSubscribe.slice(pipeIdx);
      // Reject method calls like `list.first()` via negative lookbehind `(?<![.\w$])` and require `.pipe(...)` before `.subscribe(`
      if (/(?<![.\w$])\b(?:first|last)\s*\(|(?<![.\w$])\btake\s*\(\s*1\s*\)/.test(pipeSegment)) {
        return 'phát hiện toán tử kết thúc tự động (`first()` / `take(1)`) trong cùng chuỗi pipe';
      }
    }

    const strippedTargetLine = getStrippedLine(finding.line) ?? '';
    const subAssignScope = `${stmtWin}\n${strippedTargetLine}`;
    const assignedMatch = subAssignScope.match(
      /(?:this\.)?([A-Za-z_$][\w$]*)\s*=\s*[^=\n]*\.subscribe\s*\(/
    );
    const containerMatch = subAssignScope.match(
      /(?:this\.)?([A-Za-z_$][\w$]*)\.(?:add|push)\s*\([^)]*\.subscribe\s*\(/
    );
    const subVarName = assignedMatch?.[1] ?? containerMatch?.[1];
    if (subVarName) {
      const destroyBody = extractMethodBody(strippedFullText, 'ngOnDestroy');
      if (destroyBody) {
        const escapedVar = escapeRegExp(subVarName);
        const directUnsub = new RegExp(
          `(?:\\bthis\\.)?\\b${escapedVar}\\s*(?:\\?\\.|\\.)\\s*unsubscribe\\s*\\(`
        );
        const arrayUnsub = new RegExp(
          `(?:\\bthis\\.)?\\b${escapedVar}\\s*(?:\\?\\.|\\.)\\s*forEach\\s*\\([^)]*unsubscribe\\s*\\(|for\\s*\\([^)]*\\bof\\s+(?:this\\.)?${escapedVar}\\b[^)]*\\)[\\s\\S]{0,160}\\.unsubscribe\\s*\\(`
        );
        let matchesDestroy = directUnsub.test(destroyBody) || arrayUnsub.test(destroyBody);
        if (!matchesDestroy) {
          // Also allow `this.subs.add(this.mySub)` when `subs` is unsubscribed in ngOnDestroy
          const addedToContainerRe = new RegExp(
            `(?:this\\.)?([A-Za-z_$][\\w$]*)\\.(?:add|push)\\s*\\(\\s*(?:this\\.)?${escapedVar}\\s*\\)`
          );
          const containerAddHit = strippedFullText.match(addedToContainerRe);
          if (containerAddHit?.[1]) {
            const escContainer = escapeRegExp(containerAddHit[1]);
            const containerUnsubRe = new RegExp(
              `(?:\\bthis\\.)?\\b${escContainer}\\s*(?:\\?\\.|\\.)\\s*(?:unsubscribe|forEach)\\s*\\(`
            );
            matchesDestroy = containerUnsubRe.test(destroyBody);
          }
        }
        if (matchesDestroy) {
          return `subscription \`${subVarName}\` đã được hủy trực tiếp trong \`ngOnDestroy()\` bằng \`.unsubscribe()\``;
        }
      }
    }
  }

  // 2. ChangeDetectionStrategy.OnPush already present in the target @Component block (comments stripped!)
  if (/onpush|change-?detection/i.test(probe)) {
    const win = collectStrippedWindow(10, 28);
    if (/\bChangeDetectionStrategy\.OnPush\b/.test(win)) {
      return 'component đã khai báo `ChangeDetectionStrategy.OnPush` trong mã nguồn thực tế trên đĩa';
    }
  }

  // 3. XSS / [innerHTML] already sanitized via real sanitizer (DOMPurify.sanitize / sanitize() / safeHtml or dompurify pipe)
  // NEVER treat bypassSecurityTrust* (which DISABLES Angular's sanitizer) or comments or sibling HTML lines as mitigation!
  if (/innerhtml|xss/i.test(probe)) {
    const strippedTargetLine = getStrippedLine(finding.line) ?? '';
    const isHtmlBindingTarget =
      isHtml || /(?:\[innerHTML\]|bind-innerHTML)\s*=/i.test(strippedTargetLine);

    if (isHtmlBindingTarget) {
      const bindingExpr = extractHtmlInnerHtmlBinding(getStrippedLine, finding.line);
      const hasSafePipe = /\|\s*(?:safeHtml|dompurify)\b/i.test(bindingExpr);
      const hasDomPurify = /\bDOMPurify\.sanitize\s*\(/i.test(bindingExpr);
      if (hasSafePipe || hasDomPurify) {
        return 'biểu thức `[innerHTML]` đích đã đi qua lớp làm sạch thực sự (`| safeHtml` / `DOMPurify.sanitize`) ngay trên dòng binding này';
      }
    } else {
      const stmtWin = collectStrippedStatementWindow(2, 2);
      const hasExplicitBypass = /\bbypassSecurityTrust\w+\s*\(/i.test(stmtWin);
      const hasNonHtmlBypass =
        /\bbypassSecurityTrust(?:Script|Style|Url|ResourceUrl)\s*\(/i.test(stmtWin);
      const hasZeroSecurityContext =
        /\bsanitize\s*\(\s*(?:(?:[\w$.]+\.)?SecurityContext\.NONE|0)\b/.test(stmtWin);
      const hasDomPurify = !hasNonHtmlBypass && /\bDOMPurify\.sanitize\s*\(/i.test(stmtWin);
      const hasSanitizeCall = !hasZeroSecurityContext && /\bsanitize\s*\(/i.test(stmtWin);
      const hasSafePipe = /\|\s*(?:safeHtml|dompurify)\b/i.test(stmtWin);
      if (hasDomPurify || (!hasExplicitBypass && (hasSanitizeCall || hasSafePipe))) {
        return 'biểu thức `[innerHTML]` đã đi qua lớp làm sạch thực sự (`DOMPurify.sanitize` / `sanitize()` / pipe `safeHtml`) ngay trong biểu thức đích';
      }
    }
  }

  // 4. @for / *ngFor track already present (comments stripped!)
  if (finding.ruleId === 'ng-for-missing-track') {
    const win = collectStrippedWindow(1, 2);
    if (/\btrackBy\s*:/.test(win) || /\btrack\s+(?!\$index\b)[a-zA-Z_$][\w$.]*/.test(win)) {
      return 'vòng lặp đã khai báo `trackBy` hoặc `track` theo định danh ổn định trong mã nguồn thực tế';
    }
  }

  // 5. Explicit any / console.log already removed on disk
  if (ctx.diskSource === 'disk' && diskLines && finding.line >= 1 && finding.line <= diskLines.length) {
    const rawTargetLine = getRawLine(finding.line) ?? '';
    const strippedTargetLine = getStrippedLine(finding.line) ?? '';
    if (
      finding.ruleId === 'ts-explicit-any-or-ignore' &&
      !/\bany\b/.test(strippedTargetLine) &&
      !/@ts-ignore|@ts-expect-error/.test(rawTargetLine)
    ) {
      return 'dòng mã thực tế trên đĩa không còn chứa kiểu `any` hay `@ts-ignore`';
    }
    if (
      finding.ruleId === 'ts-console-log' &&
      !/\bconsole\.\w+|\bdebugger\b/.test(strippedTargetLine)
    ) {
      return 'dòng mã thực tế trên đĩa đã không còn lệnh `console.*` hay `debugger`';
    }
  }

  return null;
}

/**
 * Returns true ONLY when deterministic static/AST verification can directly prove the finding's
 * rule violation on the target line/statement (not just that the line exists in the diff).
 */
function isCustomRegexOrStructureFinding(finding: Finding): boolean {
  return (
    finding.source === 'custom-rule' ||
    finding.ruleEngine === 'ast-regex' ||
    finding.ruleEngine === 'structure' ||
    finding.id.startsWith('ast-regex-') ||
    finding.id.startsWith('ast-struct-')
  );
}

function canDeterministicallyVerifyRule(ctx: FindingEvidenceContext): boolean {
  const { finding } = ctx;
  if (
    !isCustomRegexOrStructureFinding(finding) &&
    (finding.source === 'ast-100' || finding.source === 'repo-dna')
  ) {
    return true;
  }

  const { getRawLine, getStrippedLine, collectStrippedWindow, collectStrippedStatementWindow } =
    getStrippedSourceHelpers(ctx);
  const rawLine = getRawLine(finding.line) ?? '';
  const strippedLine = getStrippedLine(finding.line) ?? '';

  switch (finding.ruleId) {
    case 'ng-rxjs-subscribe-leak': {
      const stmtWin = collectStrippedStatementWindow(4, 3);
      return /\.subscribe\s*\(/.test(strippedLine) || /\.subscribe\s*\(/.test(stmtWin);
    }
    case 'ng-missing-onpush': {
      const win = collectStrippedWindow(4, 6);
      return /@Component\s*\(/.test(win);
    }
    case 'ng-xss-innerhtml':
      return /\[innerHTML\]|bind-innerHTML|\.innerHTML\s*=|\bbypassSecurityTrust\w+\s*\(/i.test(
        strippedLine
      );
    case 'ng-for-missing-track':
      return /\*ngFor|@for\s*\(/.test(strippedLine);
    case 'ts-explicit-any-or-ignore':
      return (
        /:\s*any\b|\bas\s+any\b|<any>/.test(strippedLine) ||
        /@ts-ignore|@ts-expect-error/.test(rawLine)
      );
    case 'ts-console-log':
      return /\bconsole\.(?:log|debug|info|warn|error)\s*\(|\bdebugger\b/.test(strippedLine);
    default:
      return false;
  }
}

function checkQuoteMatchesLines(
  quote: string,
  lines: string[],
  centerLine: number,
  radius = 2
): boolean {
  const normQuote = normalizeWhitespace(quote);
  if (normQuote.length < 4) return true;

  const start = Math.max(1, centerLine - radius);
  const end = Math.min(lines.length, centerLine + radius);
  const windowLines: string[] = [];
  for (let ln = start; ln <= end; ln++) {
    const lineText = normalizeWhitespace(lines[ln - 1] ?? '');
    if (lineText.includes(normQuote)) return true;
    windowLines.push(lineText);
  }
  return windowLines.join(' ').includes(normQuote);
}

function checkQuoteMatchesDiffMap(
  quote: string,
  diffLineMap: Map<number, string>,
  centerLine: number,
  radius = 2
): boolean {
  const normQuote = normalizeWhitespace(quote);
  if (normQuote.length < 4) return true;
  const parts: string[] = [];
  for (let ln = Math.max(1, centerLine - radius); ln <= centerLine + radius; ln++) {
    const text = diffLineMap.get(ln);
    if (text !== undefined) {
      const n = normalizeWhitespace(text);
      if (n.includes(normQuote)) return true;
      parts.push(n);
    }
  }
  return parts.join(' ').includes(normQuote);
}

function evaluateDeterministicVerdict(
  ctx: FindingEvidenceContext,
  examinedAt: string
): CrossExamVerdict {
  const defenseProvider: CrossExamVerdict['defenseProvider'] = 'deterministic';
  const { finding, diskLines, diskSource, lineInDiffHunk, nearDiffHunk, diffLineMap, compilerBrokenCallers } =
    ctx;
  const prosecutorSummary = buildProsecutorSummary(finding);

  // 1. Inline prism-ignore directive on disk or diff
  const ignoreHit = findPrismIgnoreDirective(ctx);
  if (ignoreHit) {
    return {
      findingId: finding.id,
      status: 'refuted',
      prosecutorProvider: finding.source,
      defenseProvider,
      prosecutorSummary,
      defenseArgument: `Phát hiện chỉ thị miễn trừ \`${ignoreHit.directive}\` tại dòng L${ignoreHit.line} (\`${ignoreHit.text.slice(0, 100)}\`). Đội ngũ đã chủ động đánh dấu bỏ qua rule \`${finding.ruleId}\` tại vị trí này.`,
      judgeVerdict: `Bác bỏ cảnh báo vì mã nguồn có chỉ thị \`${ignoreHit.directive}\` hợp lệ ngay tại L${ignoreHit.line}. Khuyên loại bỏ để tránh báo sai.`,
      confidenceAfter: 0.08,
      recommendedAction: 'dismiss',
      examinedAt,
      tokensUsed: 0,
      costUsd: 0
    };
  }

  // 2. Concrete mitigation already present in surrounding code
  const mitigationReason = detectCodeMitigation(ctx);
  if (mitigationReason) {
    return {
      findingId: finding.id,
      status: 'refuted',
      prosecutorProvider: finding.source,
      defenseProvider,
      prosecutorSummary,
      defenseArgument: `Kiểm chứng tĩnh trực tiếp trên mã nguồn thực tế quanh L${finding.line}: ${mitigationReason}.`,
      judgeVerdict: `Bác bỏ cảnh báo — biện pháp phòng ngừa đã tồn tại trong ngữ cảnh thực tế của file \`${ctx.normalizedFilePath}\`. Khuyên bỏ qua / báo sai.`,
      confidenceAfter: 0.14,
      recommendedAction: 'dismiss',
      examinedAt,
      tokensUsed: 0,
      costUsd: 0
    };
  }

  // 3. Out-of-bounds line on disk
  if (diskLines && finding.line > diskLines.length) {
    return {
      findingId: finding.id,
      status: 'refuted',
      prosecutorProvider: finding.source,
      defenseProvider,
      prosecutorSummary,
      defenseArgument: `File \`${ctx.normalizedFilePath}\` trên đĩa chỉ có ${diskLines.length} dòng, trong khi cảnh báo trỏ tới L${finding.line}. Dòng mã không còn tồn tại hoặc bị hallucinate vị trí.`,
      judgeVerdict: `Bác bỏ cảnh báo do số dòng L${finding.line} vượt quá độ dài file thực tế (${diskLines.length} dòng).`,
      confidenceAfter: 0.1,
      recommendedAction: 'dismiss',
      examinedAt,
      tokensUsed: 0,
      costUsd: 0
    };
  }

  // 4. EvidenceQuote mismatch against real disk file
  const hasStrongQuote = Boolean(
    finding.evidenceQuote && normalizeWhitespace(finding.evidenceQuote).length >= 6
  );
  const quoteMatchesDisk =
    diskLines && hasStrongQuote
      ? checkQuoteMatchesLines(finding.evidenceQuote!, diskLines, finding.line, 3)
      : null;

  if (diskSource === 'disk' && hasStrongQuote && quoteMatchesDisk === false) {
    return {
      findingId: finding.id,
      status: 'refuted',
      prosecutorProvider: finding.source,
      defenseProvider,
      prosecutorSummary,
      defenseArgument: `Trích dẫn bằng chứng \`${finding.evidenceQuote!.trim().slice(0, 90)}\` không khớp với bất kỳ dòng nào quanh L${finding.line} (±3 dòng) trong file thực tế trên đĩa.`,
      judgeVerdict: `Bác bỏ cảnh báo vì evidenceQuote không tồn tại ở mã nguồn thực tế — dấu hiệu hallucination hoặc code đã được sửa.`,
      confidenceAfter: 0.18,
      recommendedAction: 'dismiss',
      examinedAt,
      tokensUsed: 0,
      costUsd: 0
    };
  }

  // 5. Compiler ground truth confirms breakage
  if (compilerBrokenCallers.length > 0) {
    const sample = compilerBrokenCallers[0];
    const codePart = sample.compilerCode ? ` (${sample.compilerCode})` : '';
    return {
      findingId: finding.id,
      status: 'verified-consensus',
      prosecutorProvider: finding.source,
      defenseProvider,
      prosecutorSummary,
      defenseArgument: `Không tìm thấy bằng chứng phản bác hợp lệ. Trình biên dịch thực tế (tsc/ngc) đã xác nhận vỡ build tại ${compilerBrokenCallers.length} caller liên quan (ví dụ \`${sample.filePath}:${sample.line}\`${codePart}).`,
      judgeVerdict: `Xác thực tĩnh bởi trình biên dịch với độ tin cậy rất cao nhờ bằng chứng compiler ground-truth (${sample.compilerMessage ? sample.compilerMessage.slice(0, 120) : 'build broken'}). Cần giữ và xử lý trước khi merge.`,
      confidenceAfter: 0.96,
      recommendedAction: 'keep',
      examinedAt,
      tokensUsed: 0,
      costUsd: 0
    };
  }

  // 6. Real file / diff hunk confirmation — ONLY elevate to verified-consensus when
  // deterministic AST/static verification directly verifies the rule (never rubber-stamp arbitrary AI findings!)
  const diskTargetLine =
    diskLines && finding.line >= 1 && finding.line <= diskLines.length
      ? diskLines[finding.line - 1]
      : undefined;
  const diffTargetLine = diffLineMap.get(finding.line);

  const snippetMatchesDisk = Boolean(
    diskLines &&
      finding.codeSnippet &&
      normalizeWhitespace(finding.codeSnippet).length >= 4 &&
      checkQuoteMatchesLines(finding.codeSnippet, diskLines, finding.line, 2)
  );
  const diffMatchesDisk = Boolean(
    diskTargetLine !== undefined &&
      diffTargetLine !== undefined &&
      normalizeWhitespace(diskTargetLine).length > 0 &&
      normalizeWhitespace(diskTargetLine) === normalizeWhitespace(diffTargetLine)
  );
  const quoteMatchesDiff = hasStrongQuote
    ? checkQuoteMatchesDiffMap(finding.evidenceQuote!, diffLineMap, finding.line, 2)
    : false;

  const isDeterministicSource =
    !isCustomRegexOrStructureFinding(finding) &&
    (finding.source === 'ast-100' || finding.source === 'repo-dna');
  const directlyVerifiedByStaticAst = canDeterministicallyVerifyRule(ctx);

  const lineVerifiedOnDisk = Boolean(
    diskLines &&
      diskTargetLine !== undefined &&
      diskTargetLine.trim().length > 0 &&
      (quoteMatchesDisk === true ||
        snippetMatchesDisk ||
        diffMatchesDisk ||
        (isDeterministicSource && (lineInDiffHunk || nearDiffHunk)))
  );

  if (lineVerifiedOnDisk && directlyVerifiedByStaticAst) {
    const evidenceBits: string[] = [];
    if (diskSource === 'disk') evidenceBits.push(`file thực tế trên đĩa tại L${finding.line}`);
    if (quoteMatchesDisk === true) evidenceBits.push('khớp chính xác `evidenceQuote`');
    if (lineInDiffHunk) evidenceBits.push('nằm đúng trong diff hunk của PR');
    if (isDeterministicSource) evidenceBits.push(`nguồn phân tích tĩnh ${providerDisplayName(finding.source)}`);

    const confidence = isDeterministicSource ? 0.92 : 0.85;
    return {
      findingId: finding.id,
      status: 'verified-consensus',
      prosecutorProvider: finding.source,
      defenseProvider,
      prosecutorSummary,
      defenseArgument: `Kiểm chứng tĩnh trực tiếp xác nhận mẫu vi phạm \`${finding.ruleId}\` trên ${evidenceBits.join(', ')} và không tìm thấy biện pháp phòng ngừa hợp lệ (\`prism-ignore\`, \`takeUntilDestroyed\`, \`OnPush\`, \`safeHtml\`).`,
      judgeVerdict: `Xác thực tĩnh — dòng mã thực tế khớp trực tiếp với mẫu vi phạm \`${finding.ruleId}\` và chưa có biện pháp xử lý. Khuyên giữ (Chấp nhận).`,
      confidenceAfter: confidence,
      recommendedAction: 'keep',
      examinedAt,
      tokensUsed: 0,
      costUsd: 0
    };
  }

  if (lineInDiffHunk && directlyVerifiedByStaticAst && (quoteMatchesDiff || isDeterministicSource)) {
    return {
      findingId: finding.id,
      status: 'verified-consensus',
      prosecutorProvider: finding.source,
      defenseProvider,
      prosecutorSummary,
      defenseArgument: `Kiểm chứng tĩnh xác nhận mẫu vi phạm \`${finding.ruleId}\` tại L${finding.line} trong diff hunk của PR${diskSource === 'none' ? ' (không có bản sao file đầy đủ trên đĩa để mở rộng ngữ cảnh ngoài diff)' : ''}; không thấy chỉ thị miễn trừ.`,
      judgeVerdict: `Xác thực tĩnh trên phạm vi diff hunk hiện có. Khuyên giữ (Chấp nhận).`,
      confidenceAfter: isDeterministicSource ? 0.88 : 0.82,
      recommendedAction: 'keep',
      examinedAt,
      tokensUsed: 0,
      costUsd: 0
    };
  }

  // 7. Arbitrary AI / semantic findings that deterministic fallback cannot prove -> cap at disputed (conf <= 0.65)
  if (lineVerifiedOnDisk || (lineInDiffHunk && quoteMatchesDiff)) {
    const cappedConfidence = quoteMatchesDisk === true ? 0.62 : 0.56;
    return {
      findingId: finding.id,
      status: 'disputed',
      prosecutorProvider: finding.source,
      defenseProvider,
      prosecutorSummary,
      defenseArgument: `Dòng mã L${finding.line} tồn tại trong mã nguồn/diff và chưa thấy chỉ thị miễn trừ tĩnh, nhưng chế độ Kiểm chứng tĩnh không thể tự chứng minh hoặc bác bỏ cáo buộc ngữ nghĩa/AI \`${finding.ruleId}\` khi thiếu mô hình AI phản biện đối lập.`,
      judgeVerdict: `Tranh luận (Disputed · Kiểm chứng tĩnh) — chưa đủ bằng chứng AST/compiler để xác thực tuyệt đối; cần Tech Lead xem trực tiếp L${finding.line} hoặc chạy phản biện AI đối lập.`,
      confidenceAfter: cappedConfidence,
      recommendedAction: 'review-human',
      examinedAt,
      tokensUsed: 0,
      costUsd: 0
    };
  }

  // 7. Ambiguous / unverifiable statically -> Disputed
  const reasons: string[] = [];
  if (!lineInDiffHunk) reasons.push(`L${finding.line} không nằm trực tiếp trong diff hunk`);
  if (diskSource === 'none') reasons.push('không truy cập được file thực tế trên đĩa');
  if (!hasStrongQuote) reasons.push('thiếu `evidenceQuote` đối chiếu trực tiếp');

  return {
    findingId: finding.id,
    status: 'disputed',
    prosecutorProvider: finding.source,
    defenseProvider,
    prosecutorSummary,
    defenseArgument: `Chưa đủ bằng chứng tĩnh để kết luận tuyệt đối (${reasons.join('; ')}). Cần ngữ cảnh runtime/nghiệp vụ ngoài diff để xác nhận tính thực tế của cảnh báo.`,
    judgeVerdict: `Tranh luận (Disputed) — cần Tech Lead kiểm tra trực tiếp dòng L${finding.line} trước khi quyết định giữ hay bỏ qua.`,
    confidenceAfter: 0.52,
    recommendedAction: 'review-human',
    examinedAt,
    tokensUsed: 0,
    costUsd: 0
  };
}

function buildCrossExamPrompts(
  run: ReviewRun,
  defenseProvider: AiCliProvider,
  contexts: FindingEvidenceContext[]
): { systemPrompt: string; userPrompt: string } {
  const systemPrompt = [
    'You are the PrismReview Cross-Examination Council (Hội Đồng Thẩm Phán AI).',
    `Defense & Judge Model: ${providerDisplayName(defenseProvider)} (selected specifically to counter confirmation bias).`,
    '',
    'ROLE & PROTOCOL:',
    'For EACH finding submitted by the Prosecutor, perform two strict steps:',
    '1. DEFENSE ATTORNEY (Luật sư phản biện): Aggressively challenge the finding using ONLY facts from the real disk file context, the diff hunk, and compiler/blast-radius ground truth. Check for false positives: existing mitigations (`takeUntilDestroyed`, `takeUntil`, `first()`, `take(1)`, `ngOnDestroy`, `ChangeDetectionStrategy.OnPush`, `DOMPurify.sanitize`/`sanitize()`/`| safeHtml` pipe — NEVER `bypassSecurityTrust*` or bare `DomSanitizer`, `trackBy`/`track`), `prism-ignore` comments, line mismatches, hallucinated `evidenceQuote`, or framework guarantees.',
    '2. IMPARTIAL JUDGE (Thẩm phán độc lập): Weigh Prosecutor vs Defense objectively and issue a final verdict:',
    '   - `verified-consensus`: Real, reproducible issue confirmed by actual code/diff/compiler; no valid mitigation -> `recommendedAction: "keep"`, `confidenceAfter` 0.78..1.0.',
    '   - `disputed`: Genuine nuance, missing runtime/business context, or architectural tradeoff needing Tech Lead decision -> `recommendedAction: "review-human"`, `confidenceAfter` 0.40..0.75.',
    '   - `refuted`: Concrete counter-evidence disproves the claim (mitigation exists, `prism-ignore` present, quote does not match actual code, or wrong line) -> `recommendedAction: "dismiss"`, `confidenceAfter` 0.05..0.35.',
    '',
    'OUTPUT RULES:',
    '- Return a verdict for EVERY `findingId` in the input.',
    '- Write crisp, technical, actionable arguments in Vietnamese (keep code symbols/identifiers in English).',
    '- Output MUST strictly conform to the provided JSON schema.'
  ].join('\n');

  const compilerLine = run.compilerCheck?.ran
    ? `Compiler ground truth (${run.compilerCheck.tool}): totalErrors=${run.compilerCheck.totalErrors}, brokenExternalCallers=${run.compilerCheck.brokenExternalCallers}`
    : 'Compiler ground truth: not run';

  const headerSection = [
    `## PR CONTEXT`,
    `Repo: ${run.repoName} | PR: ${run.pr.number ? `#${run.pr.number} ` : ''}${run.pr.title}`,
    `Branch: ${run.pr.headRef} -> ${run.pr.baseRef}`,
    compilerLine
  ].join('\n');

  const blocks: string[] = [headerSection];
  let totalBytes = Buffer.byteLength(headerSection, 'utf8');

  for (const ctx of contexts) {
    const { finding } = ctx;
    const compilerNote =
      ctx.compilerBrokenCallers.length > 0
        ? `Compiler-broken callers (${ctx.compilerBrokenCallers.length}): ` +
          ctx.compilerBrokenCallers
            .slice(0, 4)
            .map(
              (c) =>
                `${c.filePath}:${c.line} [${c.compilerCode ?? 'TS'}] ${c.compilerMessage ?? c.symbol}`
            )
            .join('; ')
        : ctx.unit?.blastRadius?.length
          ? `Blast radius callers: ${ctx.unit.blastRadius.length} (${ctx.unit.blastRadius.filter((c) => !c.inPr).length} external)`
          : 'Blast radius: none';

    const block = [
      `### FINDING: ${finding.id}`,
      `- Prosecutor: ${providerDisplayName(finding.source)} | Rule: ${finding.ruleId} | Severity: ${finding.severity} | Category: ${finding.category}`,
      `- Location: ${ctx.normalizedFilePath}:${finding.line} (inDiffHunk=${ctx.lineInDiffHunk}, diskSource=${ctx.diskSource})`,
      `- Title: ${finding.title}`,
      `- Claim: ${finding.message}`,
      finding.evidenceQuote ? `- EvidenceQuote: \`${finding.evidenceQuote}\`` : '',
      finding.suggestion ? `- Suggestion: ${finding.suggestion.slice(0, 220)}` : '',
      `- GroundTruth: ${compilerNote}`,
      `#### Diff Hunk`,
      ctx.surroundingDiffSnippet,
      `#### Real File Context`,
      ctx.surroundingDiskSnippet
    ]
      .filter(Boolean)
      .join('\n');

    const blockBytes = Buffer.byteLength(block, 'utf8');
    if (totalBytes + blockBytes > MAX_PROMPT_BYTES && blocks.length > 1) {
      // Trim file/diff snippets cleanly so every finding in batch stays represented
      const compactBlock = [
        `### FINDING: ${finding.id}`,
        `- Prosecutor: ${providerDisplayName(finding.source)} | Rule: ${finding.ruleId} | Severity: ${finding.severity}`,
        `- Location: ${ctx.normalizedFilePath}:${finding.line}`,
        `- Title: ${finding.title}`,
        `- Claim: ${finding.message.slice(0, 260)}`,
        finding.evidenceQuote ? `- EvidenceQuote: \`${finding.evidenceQuote}\`` : '',
        `- GroundTruth: ${compilerNote}`
      ]
        .filter(Boolean)
        .join('\n');
      blocks.push(compactBlock);
      totalBytes += Buffer.byteLength(compactBlock, 'utf8');
    } else {
      blocks.push(block);
      totalBytes += blockBytes;
    }
  }

  return {
    systemPrompt,
    userPrompt: blocks.join('\n\n---\n\n')
  };
}

function normalizeLiveStatus(raw: unknown): CrossExamStatus {
  if (raw === 'verified-consensus' || raw === 'disputed' || raw === 'refuted') {
    return raw;
  }
  return 'disputed';
}

function normalizeRecommendedAction(
  raw: unknown,
  status: CrossExamStatus
): CrossExamVerdict['recommendedAction'] {
  if (raw === 'keep' || raw === 'review-human' || raw === 'dismiss') {
    return raw;
  }
  if (status === 'verified-consensus') return 'keep';
  if (status === 'refuted') return 'dismiss';
  return 'review-human';
}

function normalizeConfidence(raw: unknown, status: CrossExamStatus): number {
  const num = Number(raw);
  if (Number.isFinite(num)) {
    return Number(Math.max(0, Math.min(1, num)).toFixed(2));
  }
  if (status === 'verified-consensus') return 0.88;
  if (status === 'refuted') return 0.15;
  return 0.55;
}

function extractRawVerdicts(
  result:
    | CrossExamRunnerResponse
    | RawCrossExamVerdictItem[]
    | { verdicts?: RawCrossExamVerdictItem[] }
    | null
    | undefined
): {
  items: RawCrossExamVerdictItem[];
  usage?: CrossExamRunnerResponse['usage'];
} {
  if (!result) return { items: [] };
  if (Array.isArray(result)) {
    return { items: result };
  }
  const items = Array.isArray(result.verdicts) ? result.verdicts : [];
  const usage = 'usage' in result ? result.usage : undefined;
  return { items, usage };
}

function chunkArray<T>(items: T[], chunkSize: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += chunkSize) {
    out.push(items.slice(i, i + chunkSize));
  }
  return out;
}

function resolvePrimaryDefenseProvider(
  verdicts: CrossExamVerdict[],
  mode: CrossExamReport['mode'],
  requested?: CrossExamRequest['defenseProvider']
): CrossExamReport['defenseProvider'] {
  if (mode === 'deterministic-fallback') {
    return 'deterministic';
  }
  if (requested === 'claude-cli' || requested === 'codex-cli') {
    return requested;
  }
  let claudeCount = 0;
  let codexCount = 0;
  for (const v of verdicts) {
    if (v.defenseProvider === 'claude-cli') claudeCount++;
    else if (v.defenseProvider === 'codex-cli') codexCount++;
  }
  if (codexCount >= claudeCount && codexCount > 0) return 'codex-cli';
  if (claudeCount > 0) return 'claude-cli';
  return 'deterministic';
}

/**
 * Runs Feature #1 — Multi-Model Cross-Examination Council (Claude <-> Codex).
 * Selects opposite defense models per finding to counter confirmation bias,
 * grounds the adversarial debate in real disk files + diff hunks + compiler truth,
 * tracks tokens/budget via pricing.ts & db.recordAiUsage, and falls back gracefully
 * to deterministic static verification whenever CLI/budget is unavailable.
 */
export async function runCrossExamination(
  params: RunCrossExaminationParams
): Promise<CrossExamReport> {
  const startedAt = Date.now();
  const { run, request, db, signal, runnerOverride, environmentOverride } = params;

  if (signal?.aborted) {
    throw new Error('Cross-examination aborted before start');
  }

  const targetFindings = selectTargetFindings(run, request);
  const reportId = `xexam-${crypto.randomBytes(6).toString('hex')}`;

  if (targetFindings.length === 0) {
    return {
      id: reportId,
      runId: run.id,
      generatedAt: new Date().toISOString(),
      durationMs: Date.now() - startedAt,
      defenseProvider: 'deterministic',
      mode: 'deterministic-fallback',
      summary: {
        totalExamined: 0,
        consensus: 0,
        disputed: 0,
        refuted: 0
      },
      verdicts: [],
      tokensUsed: 0,
      costUsd: 0,
      warning: 'Không có finding hợp lệ nào cần thẩm định chéo trong phiên review này.'
    };
  }

  // Resolve repository realpath once for safe path containment on disk reads
  let repoReal: string | null = null;
  if (run.repoPath && run.repoPath.trim().length > 0 && !run.repoPath.includes('\0')) {
    try {
      const resolved = await fs.realpath(run.repoPath);
      const stat = await fs.stat(resolved);
      if (stat.isDirectory()) {
        repoReal = resolved;
      }
    } catch {
      repoReal = null;
    }
  }

  const fileIndex = buildFileIndex(run);
  const diskCache = new Map<string, { lines: string[] | null; error?: string }>();
  const contextByFindingId = new Map<string, FindingEvidenceContext>();

  for (const f of targetFindings) {
    const ctx = await gatherFindingContext(f, run, fileIndex, repoReal, diskCache);
    contextByFindingId.set(f.id, ctx);
  }

  // Detect CLI availability (skip real binary probing when runnerOverride or environmentOverride is supplied)
  let availability: { claude: boolean; codex: boolean };
  if (environmentOverride) {
    availability = {
      claude: environmentOverride.claudeInstalled,
      codex: environmentOverride.codexInstalled
    };
  } else if (runnerOverride) {
    availability = { claude: true, codex: true };
  } else {
    const env = await detectEnvironment();
    availability = {
      claude: Boolean(env.claude.installed && env.claude.authenticated !== false),
      codex: Boolean(env.codex.installed && env.codex.authenticated !== false)
    };
  }

  const warnings: string[] = [];
  const verdictByFindingId = new Map<string, CrossExamVerdict>();
  const hasAnyLiveCli = availability.claude || availability.codex;

  // Assign defense provider per finding (anti-confirmation bias)
  const providerAssignments = new Map<string, AiCliProvider>();
  const groupedFindings: Record<AiCliProvider, Finding[]> = {
    'claude-cli': [],
    'codex-cli': []
  };
  let anyOppositeFallback = false;

  for (const f of targetFindings) {
    const sel = selectDefenseProviderForFinding(f, {
      requestedProvider: request?.defenseProvider,
      runProvider: run.provider,
      availability
    });
    providerAssignments.set(f.id, sel.defenseProvider);
    groupedFindings[sel.defenseProvider].push(f);
    if (sel.usedFallbackCli) {
      anyOppositeFallback = true;
    }
  }

  if (anyOppositeFallback && hasAnyLiveCli) {
    const missingCli = !availability.codex ? 'Codex CLI' : 'Claude CLI';
    const activeCli = availability.claude ? 'Claude CLI' : 'Codex CLI';
    warnings.push(
      `${missingCli} chưa sẵn sàng — đang dùng ${activeCli} làm mô hình phản biện dự phòng cho một số finding.`
    );
  }

  const budgetSettings: AiBudgetSettings = db
    ? db.getAiBudgetSettings()
    : createDefaultAiBudgetSettings();
  const leanCliFlags = budgetSettings.optimizations.leanCliFlags;

  let liveVerdictCount = 0;
  let totalTokensUsed = 0;
  let totalCostUsd = 0;
  let budgetBlockedLive = false;

  if (!hasAnyLiveCli) {
    warnings.push(
      'Chưa phát hiện Claude CLI hoặc Codex CLI khả dụng — đã tự động chạy Kiểm chứng tĩnh (đối chiếu file thật trên đĩa, diff hunk, prism-ignore & compiler ground-truth).'
    );
  } else {
    // Build batches per defense provider so claude-cli findings go to codex-cli and vice versa
    const providersToRun: AiCliProvider[] = (['codex-cli', 'claude-cli'] as AiCliProvider[]).filter(
      (p) => groupedFindings[p].length > 0
    );

    let batchSeq = 0;
    for (const defenseProvider of providersToRun) {
      if (signal?.aborted) {
        throw new Error('Cross-examination aborted');
      }

      const providerFindings = groupedFindings[defenseProvider];
      const chunks = chunkArray(providerFindings, MAX_FINDINGS_PER_CLI_BATCH);
      const model = resolveAiModel(
        defenseProvider,
        defenseProvider === 'claude-cli'
          ? (request?.claudeModel ?? run.claudeModel)
          : (request?.codexModel ?? run.codexModel),
        budgetSettings
      );

      for (const batchFindings of chunks) {
        if (signal?.aborted) {
          throw new Error('Cross-examination aborted');
        }
        batchSeq++;

        const batchContexts = batchFindings
          .map((f) => contextByFindingId.get(f.id)!)
          .filter(Boolean);
        const { systemPrompt, userPrompt } = buildCrossExamPrompts(
          run,
          defenseProvider,
          batchContexts
        );

        // Enforce AI Budget Guard before invoking live CLI
        if (db) {
          const liveBudgetStatus = db.getAiBudgetStatus();
          const baseHarnessTokens =
            defenseProvider === 'codex-cli'
              ? BASE_CLI_HARNESS_TOKENS_CODEX
              : BASE_CLI_HARNESS_TOKENS_CLAUDE;
          const unleanOverhead = leanCliFlags
            ? 0
            : defenseProvider === 'codex-cli'
              ? LEAN_CLI_OVERHEAD_SAVED_TOKENS_CODEX
              : LEAN_CLI_OVERHEAD_SAVED_TOKENS_CLAUDE;
          const estIn =
            estimateTokensFromText(systemPrompt) +
            estimateTokensFromText(userPrompt) +
            baseHarnessTokens +
            unleanOverhead;
          const estOut = Math.min(2400, Math.max(320, batchFindings.length * 240));
          const estCost = calculateCostUsd(
            defenseProvider,
            model,
            estIn,
            estOut,
            0,
            liveBudgetStatus.settings
          );
          const guard = evaluateBudgetGuard(
            liveBudgetStatus,
            estCost,
            estIn + estOut,
            defenseProvider,
            (run.aiUsage?.costUsd ?? 0) + (run.crossExamReport?.costUsd ?? 0) + totalCostUsd
          );
          if (guard.wouldBlock) {
            budgetBlockedLive = true;
            warnings.push(
              `${guard.warningMessage ?? 'Đã chạm hạn mức ngân sách AI.'} Đã chuyển sang Kiểm chứng tĩnh (0 token).`
            );
            break;
          }
        }

        try {
          let rawResult:
            | CrossExamRunnerResponse
            | RawCrossExamVerdictItem[]
            | { verdicts?: RawCrossExamVerdictItem[] };
          let callInTokens = 0;
          let callOutTokens = 0;
          let callCacheReadTokens = 0;
          let callCacheWriteTokens = 0;
          let callCostUsd = 0;
          let usedModelLabel = model || (defenseProvider === 'claude-cli' ? 'claude-sonnet' : 'codex-default');

          if (runnerOverride) {
            rawResult = await runnerOverride({
              provider: defenseProvider,
              repoPath: run.repoPath,
              systemPrompt,
              userPrompt,
              schema: CROSS_EXAM_VERDICT_SCHEMA as unknown as Record<string, unknown>,
              model,
              effort: 'medium',
              leanCliFlags,
              timeoutMs: CROSS_EXAM_TIMEOUT_MS,
              signal,
              findings: batchFindings
            });
            const extracted = extractRawVerdicts(rawResult);
            if (extracted.usage) {
              callInTokens = Math.max(0, Number(extracted.usage.inputTokens ?? 0));
              callOutTokens = Math.max(0, Number(extracted.usage.outputTokens ?? 0));
              callCacheReadTokens = Math.max(0, Number(extracted.usage.cacheReadTokens ?? 0));
              callCacheWriteTokens = Math.max(0, Number(extracted.usage.cacheWriteTokens ?? 0));
              usedModelLabel = extracted.usage.model || usedModelLabel;
              callCostUsd =
                typeof extracted.usage.costUsd === 'number' &&
                Number.isFinite(extracted.usage.costUsd)
                  ? Number(extracted.usage.costUsd.toFixed(6))
                  : calculateCostUsd(
                      defenseProvider,
                      usedModelLabel,
                      callInTokens,
                      callOutTokens,
                      callCacheReadTokens,
                      budgetSettings,
                      callCacheWriteTokens
                    );
            }
          } else {
            const callOpts = {
              repoPath: run.repoPath,
              systemPrompt,
              userPrompt,
              schema: CROSS_EXAM_VERDICT_SCHEMA as unknown as Record<string, unknown>,
              model,
              effort: 'medium' as AiReasoningEffort,
              leanCliFlags,
              timeoutMs: CROSS_EXAM_TIMEOUT_MS,
              signal
            };
            const cliRes =
              defenseProvider === 'claude-cli'
                ? await runClaudeStructured<{ verdicts?: RawCrossExamVerdictItem[] }>(callOpts)
                : await runCodexStructured<{ verdicts?: RawCrossExamVerdictItem[] }>(callOpts);

            rawResult = cliRes.data;
            callInTokens = Math.max(0, cliRes.usage.inputTokens);
            callOutTokens = Math.max(0, cliRes.usage.outputTokens);
            callCacheReadTokens = Math.max(0, cliRes.usage.cacheReadTokens);
            callCacheWriteTokens = Math.max(0, cliRes.usage.cacheWriteTokens ?? 0);
            const resolvedRates = resolveModelRates(
              defenseProvider,
              cliRes.usage.model || model,
              budgetSettings
            );
            usedModelLabel = resolvedRates.modelLabel;
            const modelLower = (cliRes.usage.model || model || '').trim().toLowerCase();
            const isDedicatedClaudeTier =
              modelLower.includes('opus') || modelLower.includes('haiku');
            const claudeCustomizedRates =
              defenseProvider === 'claude-cli' &&
              !isDedicatedClaudeTier &&
              (budgetSettings.accounts.claude.inputPricePer1M !== 3.0 ||
                budgetSettings.accounts.claude.outputPricePer1M !== 15.0);
            callCostUsd =
              !claudeCustomizedRates &&
              typeof cliRes.usage.costUsd === 'number' &&
              Number.isFinite(cliRes.usage.costUsd)
                ? Number(cliRes.usage.costUsd.toFixed(6))
                : calculateCostUsd(
                    defenseProvider,
                    cliRes.usage.model || model,
                    callInTokens,
                    callOutTokens,
                    callCacheReadTokens,
                    budgetSettings,
                    callCacheWriteTokens
                  );
          }

          const billableIn = callInTokens + callCacheWriteTokens;
          const batchTokens = billableIn + callOutTokens;
          totalTokensUsed += batchTokens;
          totalCostUsd = Number((totalCostUsd + callCostUsd).toFixed(6));

          // Record live usage to SQLite ledger if db is provided and usage was consumed
          if (db && (batchTokens > 0 || callCostUsd > 0 || !runnerOverride)) {
            db.recordAiUsage({
              id: `usage-xexam-${crypto.randomBytes(6).toString('hex')}`,
              runId: run.id,
              batchId: `cross-exam:${defenseProvider}:${batchSeq}`,
              repoName: run.repoName || path.basename(run.repoPath || 'repo'),
              provider: defenseProvider,
              model: usedModelLabel,
              inputTokens: billableIn,
              outputTokens: callOutTokens,
              cacheReadTokens: callCacheReadTokens,
              savedInputTokens: 0,
              costUsd: callCostUsd,
              savedCostUsd: 0,
              cached: false,
              createdAt: new Date().toISOString()
            });
          }

          const { items } = extractRawVerdicts(rawResult);
          const byId = new Map<string, RawCrossExamVerdictItem>();
          for (const item of items) {
            if (item && typeof item.findingId === 'string' && item.findingId.trim().length > 0) {
              byId.set(item.findingId.trim(), item);
            }
          }

          const nowIso = new Date().toISOString();
          const matchedCount = Math.max(
            1,
            batchFindings.filter((f) => byId.has(f.id)).length
          );
          const perVerdictTokens =
            batchTokens > 0 ? Math.round(batchTokens / matchedCount) : undefined;
          const perVerdictCost =
            callCostUsd > 0 ? Number((callCostUsd / matchedCount).toFixed(6)) : undefined;

          for (const f of batchFindings) {
            const rawItem = byId.get(f.id);
            if (!rawItem) continue;
            const isSameModelSelfExam = f.source === defenseProvider;
            let status = normalizeLiveStatus(rawItem.status);
            if (isSameModelSelfExam && status === 'verified-consensus') {
              status = 'single-model';
            }
            const recommendedAction = normalizeRecommendedAction(
              rawItem.recommendedAction,
              status
            );
            const rawConfidence = normalizeConfidence(rawItem.confidenceAfter, status);
            const confidenceAfter =
              status === 'single-model' ? Math.min(rawConfidence, 0.78) : rawConfidence;

            verdictByFindingId.set(f.id, {
              findingId: f.id,
              status,
              prosecutorProvider: f.source,
              defenseProvider,
              prosecutorSummary: buildProsecutorSummary(f),
              defenseArgument:
                typeof rawItem.defenseArgument === 'string' &&
                rawItem.defenseArgument.trim().length > 0
                  ? rawItem.defenseArgument.trim()
                  : 'Luật sư phản biện đã đối chiếu ngữ cảnh mã nguồn và diff hunk.',
              judgeVerdict:
                typeof rawItem.judgeVerdict === 'string' && rawItem.judgeVerdict.trim().length > 0
                  ? rawItem.judgeVerdict.trim()
                  : status === 'verified-consensus'
                    ? 'Hội đồng đồng thuận xác nhận lỗi có cơ sở rõ ràng.'
                    : status === 'single-model'
                      ? 'Phản biện đơn mô hình (cùng nhà cung cấp) — chưa có mô hình đối lập xác thực chéo.'
                      : status === 'refuted'
                        ? 'Hội đồng bác bỏ cảnh báo dựa trên bằng chứng mã nguồn thực tế.'
                        : 'Hội đồng đề nghị Tech Lead rà soát thêm ngữ cảnh nghiệp vụ.',
              confidenceAfter,
              recommendedAction,
              examinedAt: nowIso,
              ...(perVerdictTokens !== undefined ? { tokensUsed: perVerdictTokens } : {}),
              ...(perVerdictCost !== undefined ? { costUsd: perVerdictCost } : {})
            });
            liveVerdictCount++;
          }
        } catch (err) {
          if (signal?.aborted) {
            throw err instanceof Error ? err : new Error('Cross-examination aborted');
          }
          const errMsg = err instanceof Error ? err.message : String(err);
          if (err instanceof RateLimitError) {
            warnings.push(
              `${providerDisplayName(defenseProvider)} chạm giới hạn quota/rate-limit (${errMsg.slice(0, 140)}) — đã tự động chuyển các finding còn lại sang Kiểm chứng tĩnh.`
            );
          } else {
            warnings.push(
              `${providerDisplayName(defenseProvider)} gặp lỗi khi phản biện (${errMsg.slice(0, 140)}) — đã tự động chuyển sang Kiểm chứng tĩnh.`
            );
          }
        }
      }

      if (budgetBlockedLive) break;
    }
  }

  // Fill any unexamined finding via deterministic fallback so every selected finding gets an honest verdict
  const fallbackNow = new Date().toISOString();
  let deterministicFallbackCount = 0;
  for (const f of targetFindings) {
    if (verdictByFindingId.has(f.id)) continue;
    const ctx = contextByFindingId.get(f.id)!;
    const detVerdict = evaluateDeterministicVerdict(ctx, fallbackNow);
    verdictByFindingId.set(f.id, detVerdict);
    deterministicFallbackCount++;
  }

  if (liveVerdictCount > 0 && deterministicFallbackCount > 0 && warnings.length === 0) {
    warnings.push(
      `${deterministicFallbackCount} finding không nhận được phản hồi trực tiếp từ CLI đã được hoàn tất bằng Kiểm chứng tĩnh.`
    );
  }

  // Assemble verdicts in original selected target order
  const verdicts: CrossExamVerdict[] = targetFindings
    .map((f) => verdictByFindingId.get(f.id))
    .filter((v): v is CrossExamVerdict => Boolean(v));

  const hasSameModelLiveVerdict = verdicts.some(
    (v) =>
      v.defenseProvider !== 'deterministic' &&
      (v.prosecutorProvider === v.defenseProvider || v.status === 'single-model')
  );

  // Report 'live-cli' ONLY when genuinely dual-model/independent live CLI verified every verdict
  const resolvedMode =
    liveVerdictCount === 0
      ? 'deterministic-fallback'
      : deterministicFallbackCount > 0
        ? 'mixed'
        : hasSameModelLiveVerdict
          ? 'single-model'
          : 'live-cli';
  const mode = resolvedMode as CrossExamReport['mode'];

  const summary = {
    totalExamined: verdicts.length,
    consensus: verdicts.filter((v) => v.status === 'verified-consensus').length,
    disputed: verdicts.filter((v) => v.status === 'disputed').length,
    refuted: verdicts.filter((v) => v.status === 'refuted').length
  };

  const uniqueWarnings = Array.from(new Set(warnings.filter((w) => w.trim().length > 0)));

  return {
    id: reportId,
    runId: run.id,
    generatedAt: new Date().toISOString(),
    durationMs: Date.now() - startedAt,
    defenseProvider: resolvePrimaryDefenseProvider(verdicts, mode, request?.defenseProvider),
    mode,
    summary,
    verdicts,
    tokensUsed: totalTokensUsed,
    costUsd: Number(totalCostUsd.toFixed(6)),
    ...(uniqueWarnings.length > 0 ? { warning: uniqueWarnings.join(' ') } : {})
  };
}

/**
 * Returns a new ReviewRun with `finding.crossExam` attached onto every matching finding
 * and `run.crossExamReport` updated to the latest report.
 */
export function applyCrossExamToRun(
  run: ReviewRun,
  report: CrossExamReport
): ReviewRun {
  const verdictByFindingId = new Map<string, CrossExamVerdict>(
    report.verdicts.map((v) => [v.findingId, v])
  );

  return {
    ...run,
    crossExamReport: report,
    findings: run.findings.map((finding) => {
      const verdict = verdictByFindingId.get(finding.id);
      if (!verdict) return finding;
      return {
        ...finding,
        crossExam: verdict
      };
    })
  };
}
