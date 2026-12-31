import { execFile as execFileCb } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import ts from 'typescript';
import type {
  AngularUnit,
  ApplyHealerPatchResponse,
  BlastRadiusCaller,
  Finding,
  FindingSeverity,
  HealerFilePatch,
  HealerStepKind,
  HealerStepTrace,
  PrHealerRequest,
  PrHealerSession,
  ReviewRun,
} from '@prism/shared';
import { runClaudeStructured } from '../ai/claude-cli.js';
import { runCodexStructured } from '../ai/codex-cli.js';
import { generateFixPrompt } from '../ai/fix-prompt.js';
import {
  BASE_CLI_HARNESS_TOKENS_CLAUDE,
  BASE_CLI_HARNESS_TOKENS_CODEX,
  calculateCostUsd,
  estimateTokensFromText,
  evaluateBudgetGuard,
  LEAN_CLI_OVERHEAD_SAVED_TOKENS_CLAUDE,
  LEAN_CLI_OVERHEAD_SAVED_TOKENS_CODEX,
  resolveAiModel,
  resolveModelRates,
} from '../ai/pricing.js';
import { runCompilerCheck } from '../analyzer/compiler-check.js';
import { applyFindingFixToLocalFile } from '../rules/local-patch.js';
import type { PrismDatabase } from '../storage/db.js';
import { runPrRuntimeVerification } from './playwright-runner.js';
import { generatePrTestPlan } from './pr-test-planner.js';

const execFile = promisify(execFileCb);

// ============================================================================
// Constants & In-Memory Stores
// ============================================================================

const MAX_STORED_SESSIONS = 30;
const MAX_STORED_BACKUPS = 30;
const MAX_TARGET_FINDINGS = 20;
const GIT_TIMEOUT_MS = 30_000;
const GIT_MAX_BUFFER = 16 * 1024 * 1024;
const AI_HEAL_TIMEOUT_MS = 90_000;

const DETERMINISTIC_RULE_IDS = new Set([
  'ng-missing-onpush',
  'ts-console-log',
  'ts-explicit-any-or-ignore',
]);

const SEVERITY_RANK: Record<FindingSeverity, number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
  info: 4,
};

interface CapturedFileSnapshot {
  relativePosixPath: string;
  baselineSha256: string | null;
  afterBuffer: Buffer;
  fileMode: number;
}

interface StoredHealerSession {
  session: PrHealerSession;
  fileSnapshots: Map<string, CapturedFileSnapshot>;
  preAppliedStatus: 'verified-ready' | 'partial';
  baseCommitSha: string;
  isWorkingTreeRun: boolean;
}

interface HealerBackupFileEntry {
  relativePosixPath: string;
  absoluteFilePath: string;
  existedBefore: boolean;
  beforeBuffer: Buffer | null;
  afterSha256: string;
  fileMode: number;
}

interface StoredHealerBackup {
  backupId: string;
  sessionId: string;
  repoReal: string;
  appliedHeadSha: string;
  createdAt: string;
  files: HealerBackupFileEntry[];
}

const healerSessionStore = new Map<string, StoredHealerSession>();
const healerBackupStore = new Map<string, StoredHealerBackup>();

// ============================================================================
// Helpers: Cloning, Store Eviction, Git & Safe Filesystem Ops
// ============================================================================

function cloneSession(session: PrHealerSession): PrHealerSession {
  return {
    ...session,
    targetFindingIds: [...session.targetFindingIds],
    resolvedFindingIds: [...session.resolvedFindingIds],
    remainingFindingIds: [...session.remainingFindingIds],
    steps: session.steps.map((s) => ({ ...s })),
    ...(session.compilerBefore ? { compilerBefore: { ...session.compilerBefore } } : {}),
    ...(session.compilerAfter ? { compilerAfter: { ...session.compilerAfter } } : {}),
    ...(session.playwrightAfter ? { playwrightAfter: { ...session.playwrightAfter } } : {}),
    filePatches: session.filePatches.map((fp) => ({
      ...fp,
      fixedFindingIds: [...fp.fixedFindingIds],
    })),
  };
}

function storeHealerSession(record: StoredHealerSession): void {
  healerSessionStore.set(record.session.id, record);
  while (healerSessionStore.size > MAX_STORED_SESSIONS) {
    const oldestKey = healerSessionStore.keys().next().value;
    if (oldestKey === undefined) break;
    healerSessionStore.delete(oldestKey);
  }
}

function storeHealerBackup(record: StoredHealerBackup): void {
  healerBackupStore.set(record.backupId, record);
  while (healerBackupStore.size > MAX_STORED_BACKUPS) {
    const oldestKey = healerBackupStore.keys().next().value;
    if (oldestKey === undefined) break;
    healerBackupStore.delete(oldestKey);
  }
}

function repoRealPrefix(repoReal: string): string {
  return repoReal.endsWith(path.sep) ? repoReal : `${repoReal}${path.sep}`;
}

function isContainedInDir(candidatePath: string, rootReal: string): boolean {
  if (candidatePath === rootReal) return false;
  return candidatePath.startsWith(repoRealPrefix(rootReal));
}

function normalizePosixRelativePath(raw: string): string {
  return raw.trim().replace(/\\/g, '/').replace(/^\.\//, '');
}

function hasForbiddenGitSegment(relPosixPath: string): boolean {
  return relPosixPath.split('/').some((seg) => seg.toLowerCase() === '.git');
}

const FORBIDDEN_HEALER_DIRS = new Set(['.git', '.github', '.vscode', '.husky', 'node_modules']);
const FORBIDDEN_HEALER_BASENAMES = new Set([
  'package.json',
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
  'npm-shrinkwrap.json',
  '.npmrc',
  '.yarnrc',
  '.yarnrc.yml',
  '.gitconfig',
  '.gitattributes',
  '.gitignore',
  '.env',
]);

function isSafePrHealerTargetPath(relPosixPath: string): boolean {
  const norm = normalizePosixRelativePath(relPosixPath);
  if (!norm || hasForbiddenGitSegment(norm)) return false;
  const segments = norm.split('/').filter(Boolean);
  if (segments.length === 0) return false;
  for (const seg of segments.slice(0, -1)) {
    if (FORBIDDEN_HEALER_DIRS.has(seg.toLowerCase())) return false;
  }
  const base = segments[segments.length - 1].toLowerCase();
  if (FORBIDDEN_HEALER_BASENAMES.has(base) || base.startsWith('.env.')) return false;
  return true;
}

async function resolveSafePathInRepo(
  repoReal: string,
  relFilePath: string,
  opts?: { mustExist?: boolean },
): Promise<{
  absolutePath: string;
  relativePosixPath: string;
  exists: boolean;
  fileMode: number;
}> {
  if (typeof relFilePath !== 'string' || relFilePath.trim().length === 0 || relFilePath.includes('\0')) {
    throw new Error('Đường dẫn file không hợp lệ (trống hoặc chứa ký tự null).');
  }
  const normalized = normalizePosixRelativePath(relFilePath);
  if (hasForbiddenGitSegment(normalized)) {
    throw new Error(`Từ chối ghi đè tệp bên trong thư mục ".git/": ${normalized}`);
  }

  const candidate = path.resolve(repoReal, normalized);
  if (!isContainedInDir(candidate, repoReal)) {
    throw new Error(`Vi phạm bảo mật: đường dẫn "${relFilePath}" thoát ra ngoài repository.`);
  }

  try {
    const realTarget = await fs.realpath(candidate);
    if (!isContainedInDir(realTarget, repoReal)) {
      throw new Error(`Vi phạm bảo mật: symlink "${relFilePath}" trỏ ra ngoài repository.`);
    }
    const relFromReal = path.relative(repoReal, realTarget).split(path.sep).join('/');
    if (hasForbiddenGitSegment(relFromReal)) {
      throw new Error(`Từ chối ghi đè tệp bên trong ".git/": ${relFromReal}`);
    }
    const stat = await fs.stat(realTarget);
    if (!stat.isFile()) {
      throw new Error(`Đường dẫn đích không phải tệp tin thông thường: ${relFromReal}`);
    }
    return {
      absolutePath: realTarget,
      relativePosixPath: relFromReal,
      exists: true,
      fileMode: stat.mode & 0o777,
    };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code !== 'ENOENT') {
      throw err;
    }
    if (opts?.mustExist) {
      throw new Error(`File không tồn tại trong repository: ${normalized}`);
    }

    // Walk upward until we reach an existing ancestor directory and verify realpath containment
    let cursor = path.dirname(candidate);
    while (cursor !== path.dirname(cursor)) {
      try {
        const ancestorReal = await fs.realpath(cursor);
        if (ancestorReal !== repoReal && !isContainedInDir(ancestorReal, repoReal)) {
          throw new Error(`Vi phạm bảo mật: thư mục cha của "${relFilePath}" trỏ ra ngoài repository.`);
        }
        break;
      } catch (innerErr) {
        const innerCode = (innerErr as NodeJS.ErrnoException | undefined)?.code;
        if (innerCode === 'ENOENT') {
          cursor = path.dirname(cursor);
          continue;
        }
        throw innerErr;
      }
    }

    const relPosix = path.relative(repoReal, candidate).split(path.sep).join('/');
    if (hasForbiddenGitSegment(relPosix)) {
      throw new Error(`Từ chối ghi tệp bên trong ".git/": ${relPosix}`);
    }
    return {
      absolutePath: candidate,
      relativePosixPath: relPosix,
      exists: false,
      fileMode: 0o644,
    };
  }
}

async function writeBufferAtomically(
  filePath: string,
  buffer: Buffer,
  mode?: number,
): Promise<void> {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.prism-healer-${process.pid}-${crypto.randomUUID().slice(0, 12)}.tmp`,
  );
  try {
    await fs.writeFile(tmpPath, buffer, mode !== undefined ? { mode } : undefined);
    if (mode !== undefined) {
      await fs.chmod(tmpPath, mode).catch(() => {});
    }
    await fs.rename(tmpPath, filePath);
  } catch (err) {
    await fs.unlink(tmpPath).catch(() => {});
    throw err;
  }
}

function sha256Buffer(buffer: Buffer): string {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function createHttpStatusError(message: string, statusCode: number): Error & { statusCode: number } {
  const err = new Error(message) as Error & { statusCode: number };
  err.statusCode = statusCode;
  return err;
}

async function readWorktreeHeadFileSha256(
  worktreeReal: string,
  relPosixPath: string,
): Promise<string | null> {
  try {
    const { stdout } = await execFile('git', ['show', `HEAD:${relPosixPath}`], {
      cwd: worktreeReal,
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: GIT_MAX_BUFFER,
      encoding: 'buffer',
      env: process.env,
    });
    const buf = Buffer.isBuffer(stdout) ? stdout : Buffer.from(String(stdout ?? ''), 'utf8');
    return sha256Buffer(buf);
  } catch {
    return null;
  }
}

async function execGit(
  cwd: string,
  args: string[],
  timeoutMs = GIT_TIMEOUT_MS,
): Promise<{ stdout: string; stderr: string }> {
  const effectiveArgs =
    args[0] !== '--version' && !args.includes('core.longpaths=true')
      ? ['-c', 'core.longpaths=true', ...args]
      : args;
  const { stdout, stderr } = await execFile('git', effectiveArgs, {
    cwd,
    timeout: timeoutMs,
    maxBuffer: GIT_MAX_BUFFER,
    env: process.env,
    windowsHide: true,
  });
  return {
    stdout: typeof stdout === 'string' ? stdout : String(stdout ?? ''),
    stderr: typeof stderr === 'string' ? stderr : String(stderr ?? ''),
  };
}

async function validateGitRepository(repoPath: string): Promise<{
  repoReal: string;
  headRefLabel: string;
  headCommitSha: string;
}> {
  if (typeof repoPath !== 'string' || repoPath.trim().length === 0 || repoPath.includes('\0')) {
    throw new Error('repoPath không hợp lệ.');
  }

  let repoReal: string;
  try {
    repoReal = await fs.realpath(repoPath);
  } catch (err) {
    throw new Error(
      `Không tìm thấy thư mục repository "${repoPath}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const stat = await fs.stat(repoReal);
  if (!stat.isDirectory()) {
    throw new Error(`Đường dẫn "${repoPath}" không phải thư mục.`);
  }

  let headCommitSha = '';
  try {
    const inside = await execGit(repoReal, ['rev-parse', '--is-inside-work-tree']);
    if (inside.stdout.trim() !== 'true') {
      throw new Error(`"${repoPath}" không nằm trong một Git repository hợp lệ.`);
    }
    const headRes = await execGit(repoReal, ['rev-parse', '--verify', 'HEAD']);
    headCommitSha = headRes.stdout.trim();
  } catch (err) {
    throw new Error(
      `Repository "${repoPath}" chưa phải Git repo hợp lệ hoặc chưa có commit HEAD: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  let headRefLabel = 'HEAD';
  try {
    const branch = await execGit(repoReal, ['rev-parse', '--abbrev-ref', 'HEAD']);
    const trimmed = branch.stdout.trim();
    if (trimmed) headRefLabel = trimmed;
  } catch {
    // keep HEAD fallback
  }

  return { repoReal, headRefLabel, headCommitSha };
}

// ============================================================================
// Helpers: Step Initialization & Target Finding Selection
// ============================================================================

function createInitialSteps(): HealerStepTrace[] {
  return [
    {
      kind: 'create-worktree',
      label: 'Tạo Git Worktree cô lập',
      status: 'pending',
      durationMs: 0,
      detail: 'Chờ khởi tạo worktree tách biệt khỏi nhánh hiện tại',
    },
    {
      kind: 'apply-fixes',
      label: 'Áp dụng bản vá tự động',
      status: 'pending',
      durationMs: 0,
      detail: 'Chờ áp dụng deterministic & AI patch trong worktree',
    },
    {
      kind: 'compiler-check',
      label: 'Kiểm tra lại tsc --noEmit',
      status: 'pending',
      durationMs: 0,
      detail: 'Chờ chạy TypeScript compiler xác minh',
    },
    {
      kind: 'playwright-verify',
      label: 'Xác minh Playwright E2E',
      status: 'pending',
      durationMs: 0,
      detail: 'Chờ xác minh runtime trong sandbox',
    },
    {
      kind: 'generate-patch',
      label: 'Sinh Diff tổng (Git Patch)',
      status: 'pending',
      durationMs: 0,
      detail: 'Chờ trích xuất unified diff từ worktree',
    },
    {
      kind: 'cleanup-worktree',
      label: 'Dọn dẹp Worktree tạm',
      status: 'pending',
      durationMs: 0,
      detail: 'Đảm bảo xóa sạch worktree tạm, không để lại rác',
    },
  ];
}

function hasFencedSuggestionCode(finding: Finding): boolean {
  if (finding.githubSuggestion !== undefined) return true;
  const dynamicCode = (finding as Finding & { suggestedCode?: unknown }).suggestedCode;
  if (typeof dynamicCode === 'string' && dynamicCode.trim().length > 0) return true;
  if (typeof finding.suggestion === 'string' && /`{3,}[\s\S]+?`{3,}/.test(finding.suggestion)) {
    return true;
  }
  return false;
}

function isDeterministicTransformSupported(finding: Finding): boolean {
  return DETERMINISTIC_RULE_IDS.has(finding.ruleId);
}

function isAutoFixableFinding(finding: Finding): boolean {
  return hasFencedSuggestionCode(finding) || isDeterministicTransformSupported(finding);
}

function sortFindingsByPriority(findings: Finding[]): Finding[] {
  return [...findings].sort((a, b) => {
    const sevDiff = SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity];
    if (sevDiff !== 0) return sevDiff;
    const fixDiff = Number(isAutoFixableFinding(b)) - Number(isAutoFixableFinding(a));
    if (fixDiff !== 0) return fixDiff;
    const fileDiff = a.filePath.localeCompare(b.filePath);
    if (fileDiff !== 0) return fileDiff;
    return a.line - b.line;
  });
}

function selectTargetFindings(run: ReviewRun, request?: PrHealerRequest): Finding[] {
  if (Array.isArray(request?.findingIds)) {
    if (request.findingIds.length === 0) {
      return [];
    }
    const wanted = new Set(request.findingIds);
    return sortFindingsByPriority(run.findings.filter((f) => wanted.has(f.id))).slice(
      0,
      MAX_TARGET_FINDINGS,
    );
  }

  const eligible = run.findings.filter(
    (f) => f.shadow !== true && f.decision !== 'dismissed' && f.decision !== 'false-positive',
  );

  const accepted = eligible.filter((f) => f.decision === 'accepted');
  if (accepted.length > 0) {
    return sortFindingsByPriority(accepted).slice(0, MAX_TARGET_FINDINGS);
  }

  const pending = eligible.filter((f) => f.decision === 'pending');
  const pendingHighOrFixable = pending.filter(
    (f) =>
      ((f.severity === 'critical' || f.severity === 'high') &&
        (isAutoFixableFinding(f) || Boolean(f.suggestion))) ||
      isAutoFixableFinding(f),
  );

  return sortFindingsByPriority(pendingHighOrFixable).slice(0, MAX_TARGET_FINDINGS);
}

function collectBrokenExternalCallers(run: ReviewRun): BlastRadiusCaller[] {
  const seen = new Set<string>();
  const callers: BlastRadiusCaller[] = [];
  for (const unit of run.units) {
    for (const caller of unit.blastRadius) {
      if (caller.inPr || !caller.compilerBroken) continue;
      const key = `${normalizePosixRelativePath(caller.filePath)}:${caller.line}:${caller.compilerCode ?? ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      callers.push(caller);
    }
  }
  return callers;
}

// ============================================================================
// Built-in Safe Deterministic AST Transforms (TypeScript Compiler API)
// ============================================================================

function ensureAngularCoreImport(content: string, symbolName: string, eol: string): string {
  const alreadyImportedRe = new RegExp(
    `import\\s*\\{[^}]*\\b${symbolName}\\b[^}]*\\}\\s*from\\s*['"]@angular\\/core['"]`,
  );
  if (alreadyImportedRe.test(content)) {
    return content;
  }

  const importRe = /import\s*\{([^}]*)\}\s*from\s*(['"])@angular\/core\2\s*;?/;
  const match = content.match(importRe);
  if (match && match.index !== undefined) {
    const beforeImport = match[0];
    const inner = match[1];
    const quote = match[2];
    const hasSemi = beforeImport.trimEnd().endsWith(';');

    let afterImport: string;
    if (inner.includes('\n')) {
      const innerLines = inner.split(/\r?\n/);
      const indentMatch = innerLines.find((l) => l.trim().length > 0)?.match(/^([ \t]+)/);
      const memberIndent = indentMatch?.[1] ?? '  ';
      const cleanedInner = inner.replace(/\s+$/, '');
      const needsComma = cleanedInner.trim().length > 0 && !cleanedInner.trimEnd().endsWith(',');
      afterImport = `import {${cleanedInner}${needsComma ? ',' : ''}${eol}${memberIndent}${symbolName}${eol}} from ${quote}@angular/core${quote}${hasSemi ? ';' : ''}`;
    } else {
      const symbols = inner
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      if (!symbols.includes(symbolName)) {
        symbols.push(symbolName);
      }
      afterImport = `import { ${symbols.join(', ')} } from ${quote}@angular/core${quote}${hasSemi ? ';' : ''}`;
    }

    return (
      content.slice(0, match.index) +
      afterImport +
      content.slice(match.index + beforeImport.length)
    );
  }

  return `import { ${symbolName} } from '@angular/core';${eol}${content}`;
}

function applyDeterministicOnPushTransform(
  content: string,
  filePath: string,
  targetLine: number,
): { changed: boolean; nextContent: string; alreadySatisfied?: boolean } {
  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  const sf = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true);

  interface CandidateDecorator {
    objLit: ts.ObjectLiteralExpression;
    line: number;
    distance: number;
  }

  const candidates: CandidateDecorator[] = [];

  const visit = (node: ts.Node): void => {
    if (ts.isDecorator(node) && ts.isCallExpression(node.expression)) {
      const expr = node.expression.expression;
      const decoratorName = ts.isIdentifier(expr)
        ? expr.text
        : ts.isPropertyAccessExpression(expr)
          ? expr.name.text
          : '';
      if (decoratorName === 'Component' && node.expression.arguments.length > 0) {
        const arg = node.expression.arguments[0];
        if (ts.isObjectLiteralExpression(arg)) {
          const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
          candidates.push({
            objLit: arg,
            line,
            distance: Math.abs(line - targetLine),
          });
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);

  if (candidates.length === 0) {
    return { changed: false, nextContent: content };
  }

  candidates.sort((a, b) => a.distance - b.distance);
  const chosen = candidates[0].objLit;

  const existingCdProp = chosen.properties.find((prop) => {
    if (!prop.name) return false;
    if (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)) {
      return prop.name.text === 'changeDetection';
    }
    return false;
  });

  if (existingCdProp) {
    if (ts.isPropertyAssignment(existingCdProp)) {
      const initText = existingCdProp.initializer.getText(sf).trim();
      if (/\bOnPush\b/.test(initText)) {
        const withImport = ensureAngularCoreImport(content, 'ChangeDetectionStrategy', eol);
        return {
          changed: withImport !== content,
          nextContent: withImport,
          alreadySatisfied: true,
        };
      }
      // Replace non-OnPush value (e.g. ChangeDetectionStrategy.Default) in-place — NEVER duplicate key
      const initStart = existingCdProp.initializer.getStart(sf);
      const initEnd = existingCdProp.initializer.getEnd();
      const replaced =
        content.slice(0, initStart) +
        'ChangeDetectionStrategy.OnPush' +
        content.slice(initEnd);
      const finalContent = ensureAngularCoreImport(replaced, 'ChangeDetectionStrategy', eol);
      return {
        changed: finalContent !== content,
        nextContent: finalContent,
      };
    }

    if (ts.isShorthandPropertyAssignment(existingCdProp)) {
      const propStart = existingCdProp.getStart(sf);
      const propEnd = existingCdProp.getEnd();
      const replaced =
        content.slice(0, propStart) +
        'changeDetection: ChangeDetectionStrategy.OnPush' +
        content.slice(propEnd);
      const finalContent = ensureAngularCoreImport(replaced, 'ChangeDetectionStrategy', eol);
      return {
        changed: finalContent !== content,
        nextContent: finalContent,
      };
    }

    // Unsupported property form (e.g., method/accessor); do not falsely report alreadySatisfied
    return { changed: false, nextContent: content };
  }

  const objStart = chosen.getStart(sf);
  const objEnd = chosen.getEnd();
  const objText = content.slice(objStart, objEnd);
  const isMultiline = objText.includes('\n');

  let updatedContent: string;
  if (chosen.properties.length === 0) {
    const replacement = `{${eol}  changeDetection: ChangeDetectionStrategy.OnPush,${eol}}`;
    updatedContent = content.slice(0, objStart) + replacement + content.slice(objEnd);
  } else if (isMultiline) {
    const lastProp = chosen.properties[chosen.properties.length - 1];
    const lastPropEnd = lastProp.getEnd();
    const lastPropStart = lastProp.getStart(sf);
    const lastPropLineStart = content.lastIndexOf('\n', lastPropStart - 1) + 1;
    const indentMatch = content.slice(lastPropLineStart, lastPropStart).match(/^([ \t]*)/);
    const propIndent = indentMatch?.[1] && indentMatch[1].length > 0 ? indentMatch[1] : '  ';

    const betweenLastAndClose = content.slice(lastPropEnd, objEnd - 1);
    const hasTrailingComma = /^\s*,/.test(betweenLastAndClose);

    if (hasTrailingComma) {
      const commaOffset = betweenLastAndClose.indexOf(',');
      const insertPos = lastPropEnd + commaOffset + 1;
      updatedContent =
        content.slice(0, insertPos) +
        `${eol}${propIndent}changeDetection: ChangeDetectionStrategy.OnPush,` +
        content.slice(insertPos);
    } else {
      updatedContent =
        content.slice(0, lastPropEnd) +
        `,${eol}${propIndent}changeDetection: ChangeDetectionStrategy.OnPush,` +
        content.slice(lastPropEnd);
    }
  } else {
    // Single-line @Component({ selector: 'app-x', template: '...' })
    const lastProp = chosen.properties[chosen.properties.length - 1];
    const lastPropEnd = lastProp.getEnd();
    const betweenLastAndClose = content.slice(lastPropEnd, objEnd - 1);
    const hasTrailingComma = /^\s*,/.test(betweenLastAndClose);
    if (hasTrailingComma) {
      const commaOffset = betweenLastAndClose.indexOf(',');
      const insertPos = lastPropEnd + commaOffset + 1;
      updatedContent =
        content.slice(0, insertPos) +
        ` changeDetection: ChangeDetectionStrategy.OnPush,` +
        content.slice(insertPos);
    } else {
      updatedContent =
        content.slice(0, lastPropEnd) +
        `, changeDetection: ChangeDetectionStrategy.OnPush,` +
        content.slice(lastPropEnd);
    }
  }

  const finalContent = ensureAngularCoreImport(updatedContent, 'ChangeDetectionStrategy', eol);
  return {
    changed: finalContent !== content,
    nextContent: finalContent,
  };
}

function isSafeStatementContainer(parent: ts.Node | undefined): boolean {
  if (!parent) return false;
  return (
    ts.isBlock(parent) ||
    ts.isSourceFile(parent) ||
    ts.isModuleBlock(parent) ||
    ts.isCaseClause(parent) ||
    ts.isDefaultClause(parent)
  );
}

function isConsoleLogCall(expr: ts.Expression): boolean {
  if (!ts.isCallExpression(expr)) return false;
  const callee = expr.expression;
  if (!ts.isPropertyAccessExpression(callee)) return false;
  if (!ts.isIdentifier(callee.expression) || callee.expression.text !== 'console') return false;
  const method = callee.name.text;
  return method === 'log' || method === 'debug' || method === 'info' || method === 'trace';
}

function applyDeterministicConsoleLogTransform(
  content: string,
  filePath: string,
  targetLine: number,
  evidenceSnippet?: string,
): { changed: boolean; nextContent: string } {
  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  const hasTrailingNewline = content.endsWith('\n');
  const sf = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true);

  interface ConsoleCandidate {
    stmt: ts.Statement;
    startLine: number;
    endLine: number;
    distance: number;
    evidenceBonus: number;
  }

  const candidates: ConsoleCandidate[] = [];
  const trimmedEvidence = (evidenceSnippet ?? '').trim();

  const visit = (node: ts.Node): void => {
    const isTargetStmt =
      (ts.isExpressionStatement(node) && isConsoleLogCall(node.expression)) ||
      ts.isDebuggerStatement(node);

    if (isTargetStmt) {
      const startLine = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
      const endLine = sf.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
      const distance =
        targetLine >= startLine && targetLine <= endLine
          ? 0
          : Math.min(Math.abs(startLine - targetLine), Math.abs(endLine - targetLine));

      if (distance <= 3) {
        const stmtText = node.getText(sf);
        const evidenceBonus =
          trimmedEvidence.length > 0 &&
          (stmtText.includes(trimmedEvidence) || trimmedEvidence.includes(stmtText))
            ? 0
            : 1;
        candidates.push({ stmt: node, startLine, endLine, distance, evidenceBonus });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);

  if (candidates.length === 0) {
    return { changed: false, nextContent: content };
  }

  candidates.sort((a, b) => a.distance - b.distance || a.evidenceBonus - b.evidenceBonus);
  const chosen = candidates[0];

  // CRITICAL SAFETY: never delete braceless if/for/while/do single-line body statements
  if (!isSafeStatementContainer(chosen.stmt.parent)) {
    return { changed: false, nextContent: content };
  }

  const bodyWithoutTrailing = hasTrailingNewline
    ? content.endsWith('\r\n')
      ? content.slice(0, -2)
      : content.slice(0, -1)
    : content;
  const lines = content.length === 0 ? [] : bodyWithoutTrailing.split(/\r?\n/);

  const startIdx = chosen.startLine - 1;
  const endIdx = chosen.endLine - 1;
  if (startIdx < 0 || endIdx >= lines.length) {
    return { changed: false, nextContent: content };
  }

  // Verify the statement is standalone on its line(s) (no sibling code before/after on same line)
  const startCol = sf.getLineAndCharacterOfPosition(chosen.stmt.getStart(sf)).character;
  const endCol = sf.getLineAndCharacterOfPosition(chosen.stmt.getEnd()).character;
  const leadingOnFirstLine = (lines[startIdx] ?? '').slice(0, startCol);
  const trailingOnLastLine = (lines[endIdx] ?? '').slice(endCol).trim();

  if (leadingOnFirstLine.trim().length > 0) {
    return { changed: false, nextContent: content };
  }
  if (
    trailingOnLastLine.length > 0 &&
    !trailingOnLastLine.startsWith('//') &&
    !trailingOnLastLine.startsWith('/*')
  ) {
    return { changed: false, nextContent: content };
  }

  const nextLines = [...lines.slice(0, startIdx), ...lines.slice(endIdx + 1)];
  const nextContent =
    nextLines.length === 0 ? '' : `${nextLines.join(eol)}${hasTrailingNewline ? eol : ''}`;

  return {
    changed: nextContent !== content,
    nextContent,
  };
}

function isIdentifierValueReference(node: ts.Identifier): boolean {
  const parent = node.parent;
  if (!parent) return false;
  if (ts.isPropertyAccessExpression(parent) && parent.name === node) return false;
  if (ts.isPropertyAssignment(parent) && parent.name === node) return false;
  if (ts.isPropertySignature(parent) && parent.name === node) return false;
  if (ts.isMethodDeclaration(parent) && parent.name === node) return false;
  if (ts.isMethodSignature(parent) && parent.name === node) return false;
  if (ts.isPropertyDeclaration(parent) && parent.name === node) return false;
  if (ts.isTypeReferenceNode(parent) && parent.typeName === node) return false;
  if (ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent)) return false;
  if (ts.isLabeledStatement(parent) && parent.label === node) return false;
  return true;
}

function isUnknownSafeCallTarget(call: ts.CallExpression | ts.NewExpression): boolean {
  if (ts.isNewExpression(call)) return false;
  const callee = call.expression;
  if (ts.isIdentifier(callee)) {
    return (
      callee.text === 'String' ||
      callee.text === 'Boolean' ||
      callee.text === 'Number' ||
      callee.text === 'Object'
    );
  }
  if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression)) {
    if (callee.expression.text === 'console') return true;
    if (callee.expression.text === 'JSON' && callee.name.text === 'stringify') return true;
    if (callee.expression.text === 'Array' && callee.name.text === 'isArray') return true;
    if (callee.expression.text === 'Object' && callee.name.text === 'is') return true;
  }
  return false;
}

function findEnclosingFunctionLike(node: ts.Node): ts.SignatureDeclarationBase | null {
  let cur: ts.Node | undefined = node.parent;
  while (cur) {
    if (ts.isFunctionLike(cur)) {
      return cur;
    }
    cur = cur.parent;
  }
  return null;
}

function isUnsafeUnknownOperationOnExpr(expr: ts.Node): boolean {
  const parent = expr.parent;
  if (!parent) return false;
  if (ts.isParenthesizedExpression(parent)) {
    return isUnsafeUnknownOperationOnExpr(parent);
  }
  // Direct member/index access: user.name, user['name'], items[0] -> TS18046 / TS2571
  if (ts.isPropertyAccessExpression(parent) && parent.expression === expr) return true;
  if (ts.isElementAccessExpression(parent) && parent.expression === expr) return true;
  // Direct invocation / constructor call: fn(), new Ctor()
  if ((ts.isCallExpression(parent) || ts.isNewExpression(parent)) && parent.expression === expr) return true;
  // Passing unknown as a typed call/constructor argument (e.g., greet(payload) where greet(name: string)) -> TS2345
  if (
    (ts.isCallExpression(parent) || ts.isNewExpression(parent)) &&
    Array.isArray(parent.arguments) &&
    parent.arguments.includes(expr as ts.Expression) &&
    !isUnknownSafeCallTarget(parent)
  ) {
    return true;
  }
  if (ts.isTaggedTemplateExpression(parent) && parent.tag === expr) return true;
  // Spread or iteration on unknown
  if (ts.isSpreadElement(parent) || ts.isSpreadAssignment(parent)) return true;
  if ((ts.isForOfStatement(parent) || ts.isForInStatement(parent)) && parent.expression === expr) return true;
  // Destructuring from unknown (`const { a } = user`) or assigning to an explicitly typed non-unknown variable (`const s: string = user`)
  if (ts.isVariableDeclaration(parent) && parent.initializer === expr) {
    if (!ts.isIdentifier(parent.name)) {
      return true;
    }
    if (
      parent.type &&
      parent.type.kind !== ts.SyntaxKind.UnknownKeyword &&
      parent.type.kind !== ts.SyntaxKind.AnyKeyword
    ) {
      return true;
    }
  }
  // Returning unknown from a function with an explicit non-unknown/non-any return type -> TS2322
  if (ts.isReturnStatement(parent) && parent.expression === expr) {
    const fn = findEnclosingFunctionLike(parent);
    if (
      fn?.type &&
      fn.type.kind !== ts.SyntaxKind.UnknownKeyword &&
      fn.type.kind !== ts.SyntaxKind.AnyKeyword &&
      fn.type.kind !== ts.SyntaxKind.VoidKeyword
    ) {
      return true;
    }
  }
  // Arithmetic / relational / bitwise binary ops on unknown
  if (ts.isBinaryExpression(parent) && (parent.left === expr || parent.right === expr)) {
    const op = parent.operatorToken.kind;
    if (
      op === ts.SyntaxKind.PlusToken ||
      op === ts.SyntaxKind.MinusToken ||
      op === ts.SyntaxKind.AsteriskToken ||
      op === ts.SyntaxKind.SlashToken ||
      op === ts.SyntaxKind.PercentToken ||
      op === ts.SyntaxKind.AsteriskAsteriskToken ||
      op === ts.SyntaxKind.LessThanToken ||
      op === ts.SyntaxKind.LessThanEqualsToken ||
      op === ts.SyntaxKind.GreaterThanToken ||
      op === ts.SyntaxKind.GreaterThanEqualsToken ||
      op === ts.SyntaxKind.AmpersandToken ||
      op === ts.SyntaxKind.BarToken ||
      op === ts.SyntaxKind.CaretToken ||
      op === ts.SyntaxKind.LessThanLessThanToken ||
      op === ts.SyntaxKind.GreaterThanGreaterThanToken ||
      op === ts.SyntaxKind.GreaterThanGreaterThanGreaterThanToken
    ) {
      return true;
    }
  }
  // Unary numeric ops (+x, -x, ~x, ++x, --x)
  if (ts.isPrefixUnaryExpression(parent) && parent.operator !== ts.SyntaxKind.ExclamationToken) {
    return true;
  }
  if (ts.isPostfixUnaryExpression(parent)) {
    return true;
  }
  return false;
}

function hasUnsafeUnknownUsageInNode(
  scope: ts.Node,
  identName: string,
  declIdent: ts.Identifier,
): boolean {
  let unsafe = false;

  const shadowsName = (node: ts.Node): boolean => {
    if (ts.isFunctionLike(node) && node !== scope) {
      return node.parameters.some((p) => ts.isIdentifier(p.name) && p.name.text === identName);
    }
    return false;
  };

  const visit = (node: ts.Node): void => {
    if (unsafe) return;
    if (node !== scope && shadowsName(node)) return;

    if (
      ts.isIdentifier(node) &&
      node !== declIdent &&
      node.text === identName &&
      isIdentifierValueReference(node) &&
      isUnsafeUnknownOperationOnExpr(node)
    ) {
      unsafe = true;
      return;
    }

    ts.forEachChild(node, visit);
  };

  visit(scope);
  return unsafe;
}

function hasUnsafeUnknownPropertyUsageInClass(
  classNode: ts.ClassLikeDeclaration,
  propName: string,
): boolean {
  let unsafe = false;
  const visit = (node: ts.Node): void => {
    if (unsafe) return;
    if (
      ts.isPropertyAccessExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ThisKeyword &&
      node.name.text === propName &&
      isUnsafeUnknownOperationOnExpr(node)
    ) {
      unsafe = true;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(classNode);
  return unsafe;
}

function isSafeExplicitAnyReplacement(anyNode: ts.Node, content: string, sf: ts.SourceFile): boolean {
  const parent = anyNode.parent;
  if (!parent) return false;

  // Never touch `as any` or `<any>expr` casts automatically as they can break downstream member access
  if (ts.isAsExpression(parent) || ts.isTypeAssertionExpression(parent)) {
    return false;
  }

  // Check if directly annotated with `: any` (including `: any[]`)
  let typeRoot: ts.Node = anyNode;
  while (typeRoot.parent && ts.isArrayTypeNode(typeRoot.parent)) {
    typeRoot = typeRoot.parent;
  }
  const typeStart = typeRoot.getStart(sf);
  const prefixBeforeType = content.slice(Math.max(0, typeStart - 16), typeStart).trimEnd();
  if (!prefixBeforeType.endsWith(':')) {
    return false;
  }

  // Prevent TS18046 / TS2339 by verifying the annotated binding does not undergo direct member/index/call access
  const owner = typeRoot.parent;
  if (!owner) return false;

  if (ts.isParameter(owner)) {
    if (!ts.isIdentifier(owner.name)) {
      // Destructured parameter like `({ name }: any)` breaks immediately when changed to `unknown`
      return false;
    }
    const fnLike = owner.parent;
    const fnBody = fnLike && 'body' in fnLike ? (fnLike as { body?: ts.Node }).body : undefined;
    if (fnLike && ts.isFunctionLike(fnLike) && fnBody) {
      if (hasUnsafeUnknownUsageInNode(fnBody, owner.name.text, owner.name)) {
        return false;
      }
    }
  } else if (ts.isVariableDeclaration(owner)) {
    if (!ts.isIdentifier(owner.name)) {
      return false;
    }
    const declList = owner.parent;
    const stmt = declList?.parent;
    const scope = stmt?.parent ?? sf;
    if (hasUnsafeUnknownUsageInNode(scope, owner.name.text, owner.name)) {
      return false;
    }
  } else if (ts.isPropertyDeclaration(owner)) {
    if (ts.isIdentifier(owner.name) && ts.isClassLike(owner.parent)) {
      if (hasUnsafeUnknownPropertyUsageInClass(owner.parent, owner.name.text)) {
        return false;
      }
    }
  }

  return true;
}

function applyDeterministicExplicitAnyTransform(
  content: string,
  filePath: string,
  targetLine: number,
): { changed: boolean; nextContent: string } {
  const sf = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true);
  const spans: Array<{ start: number; end: number; distance: number }> = [];

  const visit = (node: ts.Node): void => {
    if (node.kind === ts.SyntaxKind.AnyKeyword) {
      const start = node.getStart(sf);
      const end = node.getEnd();
      const line = sf.getLineAndCharacterOfPosition(start).line + 1;
      const distance = Math.abs(line - targetLine);
      if (distance <= 2 && isSafeExplicitAnyReplacement(node, content, sf)) {
        spans.push({ start, end, distance });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);

  if (spans.length === 0) {
    return { changed: false, nextContent: content };
  }

  const minDistance = Math.min(...spans.map((s) => s.distance));
  const targetSpans = spans
    .filter((s) => s.distance === minDistance)
    .sort((a, b) => b.start - a.start);

  let nextContent = content;
  for (const span of targetSpans) {
    nextContent = `${nextContent.slice(0, span.start)}unknown${nextContent.slice(span.end)}`;
  }

  return {
    changed: nextContent !== content,
    nextContent,
  };
}

async function applyBuiltInDeterministicTransform(
  worktreeReal: string,
  finding: Finding,
): Promise<{ applied: boolean; relativePosixPath: string }> {
  const resolved = await resolveSafePathInRepo(worktreeReal, finding.filePath, { mustExist: true });
  const beforeContent = await fs.readFile(resolved.absolutePath, 'utf8');

  let result: { changed: boolean; nextContent: string; alreadySatisfied?: boolean } = {
    changed: false,
    nextContent: beforeContent,
  };

  if (finding.ruleId === 'ng-missing-onpush') {
    result = applyDeterministicOnPushTransform(beforeContent, resolved.relativePosixPath, finding.line);
  } else if (finding.ruleId === 'ts-console-log') {
    result = applyDeterministicConsoleLogTransform(
      beforeContent,
      resolved.relativePosixPath,
      finding.line,
      finding.codeSnippet ?? finding.evidenceQuote,
    );
  } else if (finding.ruleId === 'ts-explicit-any-or-ignore') {
    result = applyDeterministicExplicitAnyTransform(
      beforeContent,
      resolved.relativePosixPath,
      finding.line,
    );
  }

  if (result.changed && result.nextContent !== beforeContent) {
    await writeBufferAtomically(
      resolved.absolutePath,
      Buffer.from(result.nextContent, 'utf8'),
      resolved.fileMode,
    );
    return { applied: true, relativePosixPath: resolved.relativePosixPath };
  }

  return { applied: Boolean(result.alreadySatisfied), relativePosixPath: resolved.relativePosixPath };
}

// ============================================================================
// Optional AI CLI Repair (Claude / Codex Structured Edits in Worktree)
// ============================================================================

interface AiHealerEditItem {
  filePath: string;
  findingIds?: string[];
  search: string;
  replace: string;
}

interface AiHealerResponsePayload {
  edits?: AiHealerEditItem[];
  notes?: string;
}

const AI_HEALER_SCHEMA = {
  type: 'object',
  properties: {
    edits: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          filePath: { type: 'string' },
          findingIds: { type: 'array', items: { type: 'string' } },
          search: { type: 'string' },
          replace: { type: 'string' },
        },
        required: ['filePath', 'search', 'replace'],
      },
    },
    notes: { type: 'string' },
  },
  required: ['edits'],
};

async function attemptAiCliRepairInWorktree(params: {
  worktreeReal: string;
  run: ReviewRun;
  provider: 'auto' | 'claude-cli' | 'codex-cli';
  remainingFindings: Finding[];
  brokenCallers: BlastRadiusCaller[];
  db?: PrismDatabase;
}): Promise<{
  appliedEditsCount: number;
  resolvedFindingIds: string[];
  fileFixedMap: Map<string, Set<string>>;
  providerUsed?: 'claude-cli' | 'codex-cli';
  warning?: string;
}> {
  const { worktreeReal, run, provider, remainingFindings, brokenCallers, db } = params;
  const fileFixedMap = new Map<string, Set<string>>();

  if (remainingFindings.length === 0 && brokenCallers.length === 0) {
    return { appliedEditsCount: 0, resolvedFindingIds: [], fileFixedMap };
  }

  // Collect relevant files (capped to keep prompts compact)
  const relFiles = new Set<string>();
  for (const f of remainingFindings) {
    relFiles.add(normalizePosixRelativePath(f.filePath));
  }
  for (const c of brokenCallers) {
    relFiles.add(normalizePosixRelativePath(c.filePath));
  }

  const fileBlocks: string[] = [];
  for (const relPath of Array.from(relFiles).slice(0, 10)) {
    try {
      const resolved = await resolveSafePathInRepo(worktreeReal, relPath, { mustExist: true });
      const content = await fs.readFile(resolved.absolutePath, 'utf8');
      if (content.length <= 24_000) {
        fileBlocks.push(`### FILE: ${resolved.relativePosixPath}\n\`\`\`ts\n${content}\n\`\`\``);
      }
    } catch {
      // skip unreadable files
    }
  }

  if (fileBlocks.length === 0) {
    return { appliedEditsCount: 0, resolvedFindingIds: [], fileFixedMap };
  }

  const fixPrompt =
    remainingFindings.length > 0
      ? generateFixPrompt(run, {
          runId: run.id,
          findingIds: remainingFindings.map((f) => f.id),
          language: 'en',
          includeRepoBlueprint: true,
        }).markdown
      : '';

  const callerSection =
    brokenCallers.length > 0
      ? [
          '## Broken External Callers (Compiler Diagnostics)',
          ...brokenCallers.map(
            (c, idx) =>
              `${idx + 1}. \`${normalizePosixRelativePath(c.filePath)}:${c.line}\` [${c.compilerCode ?? 'TS'}] symbol \`${c.symbol}\`: ${c.compilerMessage ?? 'Compiler mismatch'}\n   Snippet: \`${c.snippet}\``,
          ),
        ].join('\n')
      : '';

  const systemPrompt = [
    'You are PrismReview Autonomous PR Healer operating inside an isolated Git worktree.',
    'Produce minimal, exact, type-safe search-and-replace edits in JSON.',
    'Each edit MUST specify `filePath` (relative POSIX path), `search` (an exact unique substring currently present in that file), and `replace` (the fixed code).',
    'Never invent files, never modify unrelated code, never write prose into source code.',
  ].join(' ');

  const userPrompt = [
    fixPrompt,
    callerSection,
    '## Current File Contents in Isolated Worktree',
    ...fileBlocks,
    'Return JSON matching the schema with minimal exact `edits`.',
  ]
    .filter(Boolean)
    .join('\n\n');

  const providersToTry: Array<'claude-cli' | 'codex-cli'> =
    provider === 'claude-cli'
      ? ['claude-cli']
      : provider === 'codex-cli'
        ? ['codex-cli']
        : ['claude-cli', 'codex-cli'];

  let payload: AiHealerResponsePayload | null = null;
  let providerUsed: 'claude-cli' | 'codex-cli' | undefined;
  let lastError: string | undefined;

  const budgetStatus = db?.getAiBudgetStatus();
  const budgetSettings = budgetStatus?.settings;
  const leanCliFlags = budgetSettings ? budgetSettings.optimizations.leanCliFlags : true;

  for (const p of providersToTry) {
    const modelForProvider = resolveAiModel(
      p, p === 'claude-cli' ? run.claudeModel : run.codexModel, budgetSettings
    );

    // Enforce AI Budget Guard BEFORE spawning AI CLI subprocess
    if (budgetStatus && budgetSettings) {
      const harnessTok =
        p === 'claude-cli' ? BASE_CLI_HARNESS_TOKENS_CLAUDE : BASE_CLI_HARNESS_TOKENS_CODEX;
      const unleanOverhead = leanCliFlags
        ? 0
        : p === 'claude-cli'
          ? LEAN_CLI_OVERHEAD_SAVED_TOKENS_CLAUDE
          : LEAN_CLI_OVERHEAD_SAVED_TOKENS_CODEX;
      const estIn =
        estimateTokensFromText(systemPrompt) +
        estimateTokensFromText(userPrompt) +
        harnessTok +
        unleanOverhead;
      const estOut = 1_200;
      const estCost = calculateCostUsd(
        p,
        modelForProvider,
        estIn,
        estOut,
        0,
        budgetSettings,
      );
      const runSpentSoFarUsd =
        (run.aiUsage?.costUsd ?? 0) + (run.crossExamReport?.costUsd ?? 0);
      const guard = evaluateBudgetGuard(
        budgetStatus,
        estCost,
        estIn + estOut,
        p,
        runSpentSoFarUsd,
      );
      if (guard.wouldBlock) {
        lastError =
          guard.warningMessage ??
          `Đã chặn gọi ${p} trong PR Healer do vượt hạn mức ngân sách AI.`;
        continue;
      }
    }

    try {
      const res =
        p === 'claude-cli'
          ? await runClaudeStructured<AiHealerResponsePayload>({
              repoPath: worktreeReal,
              systemPrompt,
              userPrompt,
              schema: AI_HEALER_SCHEMA,
              timeoutMs: AI_HEAL_TIMEOUT_MS,
              model: modelForProvider,
              leanCliFlags,
            })
          : await runCodexStructured<AiHealerResponsePayload>({
              repoPath: worktreeReal,
              systemPrompt,
              userPrompt,
              schema: AI_HEALER_SCHEMA,
              timeoutMs: AI_HEAL_TIMEOUT_MS,
              model: modelForProvider,
              leanCliFlags,
            });

      if (db && budgetSettings) {
        const rates = resolveModelRates(p, res.usage.model ?? modelForProvider, budgetSettings);
        const callCacheWrite = res.usage.cacheWriteTokens ?? 0;
        const costUsd =
          typeof res.usage.costUsd === 'number' && Number.isFinite(res.usage.costUsd)
            ? Number(res.usage.costUsd.toFixed(6))
            : calculateCostUsd(
                p,
                res.usage.model ?? modelForProvider,
                res.usage.inputTokens,
                res.usage.outputTokens,
                res.usage.cacheReadTokens,
                budgetSettings,
                callCacheWrite,
              );
        const savedTok = leanCliFlags
          ? p === 'claude-cli'
            ? LEAN_CLI_OVERHEAD_SAVED_TOKENS_CLAUDE
            : LEAN_CLI_OVERHEAD_SAVED_TOKENS_CODEX
          : 0;
        const savedCostUsd = calculateCostUsd(
          p,
          rates.modelLabel,
          savedTok,
          0,
          0,
          budgetSettings,
        );
        db.recordAiUsage({
          id: `usage-healer-${crypto.randomBytes(6).toString('hex')}`,
          runId: run.id,
          batchId: 'pr-healer',
          repoName: run.repoPath.split(/[/\\]/).filter(Boolean).pop() || 'repo',
          provider: p,
          model: rates.modelLabel,
          inputTokens: res.usage.inputTokens + callCacheWrite,
          outputTokens: res.usage.outputTokens,
          cacheReadTokens: res.usage.cacheReadTokens,
          savedInputTokens: savedTok,
          costUsd,
          savedCostUsd,
          cached: false,
          createdAt: new Date().toISOString(),
        });
      }

      payload = res.data;
      providerUsed = p;
      break;
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  }

  if (!payload || !Array.isArray(payload.edits) || payload.edits.length === 0) {
    return {
      appliedEditsCount: 0,
      resolvedFindingIds: [],
      fileFixedMap,
      providerUsed,
      ...(lastError ? { warning: `AI CLI không khả dụng hoặc không trả về patch: ${lastError}` } : {}),
    };
  }

  const validFindingIds = new Set(remainingFindings.map((f) => f.id));
  const resolvedFindingIds = new Set<string>();
  let appliedEditsCount = 0;

  for (const edit of payload.edits) {
    if (
      !edit ||
      typeof edit.filePath !== 'string' ||
      typeof edit.search !== 'string' ||
      typeof edit.replace !== 'string' ||
      edit.search.length === 0 ||
      edit.search === edit.replace
    ) {
      continue;
    }
    try {
      const resolved = await resolveSafePathInRepo(worktreeReal, edit.filePath, { mustExist: true });
      if (!isSafePrHealerTargetPath(resolved.relativePosixPath)) {
        continue;
      }
      const content = await fs.readFile(resolved.absolutePath, 'utf8');
      const firstIdx = content.indexOf(edit.search);
      if (firstIdx === -1) continue;
      // Only apply unambiguous unique matches
      if (content.indexOf(edit.search, firstIdx + 1) !== -1) continue;

      const nextContent =
        content.slice(0, firstIdx) + edit.replace + content.slice(firstIdx + edit.search.length);
      if (nextContent === content) continue;

      await writeBufferAtomically(
        resolved.absolutePath,
        Buffer.from(nextContent, 'utf8'),
        resolved.fileMode,
      );
      appliedEditsCount += 1;

      const matchedIds = Array.isArray(edit.findingIds)
        ? edit.findingIds.filter((id) => validFindingIds.has(id))
        : [];
      for (const fid of matchedIds) {
        resolvedFindingIds.add(fid);
        let set = fileFixedMap.get(resolved.relativePosixPath);
        if (!set) {
          set = new Set<string>();
          fileFixedMap.set(resolved.relativePosixPath, set);
        }
        set.add(fid);
      }
    } catch {
      // ignore invalid edit paths safely
    }
  }

  return {
    appliedEditsCount,
    resolvedFindingIds: Array.from(resolvedFindingIds),
    fileFixedMap,
    providerUsed,
  };
}

// ============================================================================
// Helpers: Diff Parsing & Cloned Run View for Worktree Verification
// ============================================================================

function countDiffLineStats(unifiedDiff: string): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  for (const line of unifiedDiff.split(/\r?\n/)) {
    if (line.startsWith('+++') || line.startsWith('---')) continue;
    if (line.startsWith('+')) additions += 1;
    else if (line.startsWith('-')) deletions += 1;
  }
  return { additions, deletions };
}

function cloneUnitsForCompilerCheck(units: AngularUnit[]): AngularUnit[] {
  return units.map((u) => ({
    ...u,
    riskReasons: [...u.riskReasons],
    files: u.files.map((f) => ({
      ...f,
      hunks: f.hunks.map((h) => ({
        ...h,
        lines: h.lines.map((l) => ({ ...l })),
      })),
    })),
    blastRadius: u.blastRadius.map((c) => ({ ...c })),
    findingCounts: { ...u.findingCounts },
  }));
}

async function buildWorktreeRunView(run: ReviewRun, worktreeReal: string): Promise<ReviewRun> {
  const clonedUnits = cloneUnitsForCompilerCheck(run.units);
  for (const unit of clonedUnits) {
    for (const file of unit.files) {
      const norm = normalizePosixRelativePath(file.path);
      try {
        const resolved = await resolveSafePathInRepo(worktreeReal, norm, { mustExist: true });
        file.newContent = await fs.readFile(resolved.absolutePath, 'utf8');
      } catch {
        // retain existing newContent if file doesn't exist in worktree
      }
    }
  }
  return {
    ...run,
    repoPath: worktreeReal,
    units: clonedUnits,
  };
}

async function syncWorkingTreeFilesToWorktree(
  repoReal: string,
  worktreeReal: string,
  run: ReviewRun,
  targetFindings: Finding[],
): Promise<number> {
  const candidateFiles = new Set<string>();
  for (const f of targetFindings) {
    candidateFiles.add(normalizePosixRelativePath(f.filePath));
  }
  for (const unit of run.units) {
    for (const file of unit.files) {
      if (file.status !== 'deleted') {
        candidateFiles.add(normalizePosixRelativePath(file.path));
      }
    }
  }

  let copied = 0;
  for (const relPath of candidateFiles) {
    if (!relPath || hasForbiddenGitSegment(relPath)) continue;
    try {
      const src = await resolveSafePathInRepo(repoReal, relPath, { mustExist: true });
      const dst = await resolveSafePathInRepo(worktreeReal, src.relativePosixPath, { mustExist: false });
      const buf = await fs.readFile(src.absolutePath);
      await writeBufferAtomically(dst.absolutePath, buf, src.fileMode);
      copied += 1;
    } catch {
      // skip missing or excluded files
    }
  }

  if (copied > 0) {
    try {
      const status = await execGit(worktreeReal, ['status', '--porcelain']);
      if (status.stdout.trim().length > 0) {
        await execGit(worktreeReal, ['add', '-A']);
        await execGit(worktreeReal, [
          '-c',
          'user.name=PrismHealer',
          '-c',
          'user.email=healer@prism.local',
          '-c',
          'commit.gpgsign=false',
          'commit',
          '--no-verify',
          '-m',
          'prism-healer-working-tree-baseline',
        ]);
      }
    } catch {
      // ignore if nothing to commit
    }
  }

  return copied;
}

// ============================================================================
// Public API: Autonomous PR Healer Pipeline
// ============================================================================

export async function runAutonomousPrHealer(params: {
  run: ReviewRun;
  request?: PrHealerRequest;
  onProgress?: (session: PrHealerSession) => void;
  db?: PrismDatabase;
}): Promise<PrHealerSession> {
  const { run, request, onProgress, db } = params;
  const startedMs = Date.now();
  const startedAt = new Date(startedMs).toISOString();
  const sessionId = `healer-${crypto.randomBytes(6).toString('hex')}`;

  const session: PrHealerSession = {
    id: sessionId,
    runId: run.id,
    repoPath: run.repoPath,
    status: 'running',
    startedAt,
    durationMs: 0,
    branchBaseRef: run.pr?.headRef || 'HEAD',
    worktreeCleaned: false,
    targetFindingIds: [],
    resolvedFindingIds: [],
    remainingFindingIds: [],
    steps: createInitialSteps(),
    filePatches: [],
    combinedPatch: '',
    summary: 'Đang khởi chạy Autonomous PR Healer trong Git Worktree cô lập...',
  };

  const fileSnapshots = new Map<string, CapturedFileSnapshot>();
  const fileFixedFindings = new Map<string, Set<string>>();

  const updateStep = (
    kind: HealerStepKind,
    patch: Partial<Pick<HealerStepTrace, 'status' | 'durationMs' | 'detail'>>,
  ): void => {
    const step = session.steps.find((s) => s.kind === kind);
    if (step) {
      Object.assign(step, patch);
    }
    session.durationMs = Math.max(0, Date.now() - startedMs);
    onProgress?.(cloneSession(session));
  };

  let repoReal: string | null = null;
  let baseCommitSha = '';
  let tmpWorktreePath: string | null = null;
  let worktreeReal: string | null = null;
  let nodeModulesSymlinkPath: string | null = null;

  const recordFixedFinding = (relPath: string, findingId: string): void => {
    const norm = normalizePosixRelativePath(relPath);
    let set = fileFixedFindings.get(norm);
    if (!set) {
      set = new Set<string>();
      fileFixedFindings.set(norm, set);
    }
    set.add(findingId);
  };

  try {
    // ------------------------------------------------------------------------
    // Step 1: Create Isolated Git Worktree
    // ------------------------------------------------------------------------
    const step1Start = Date.now();
    updateStep('create-worktree', {
      status: 'running',
      detail: 'Đang kiểm tra Git repository và khởi tạo worktree tách biệt...',
    });

    const repoInfo = await validateGitRepository(run.repoPath);
    repoReal = repoInfo.repoReal;
    session.branchBaseRef = run.pr?.headRef || repoInfo.headRefLabel || 'HEAD';

    // Prefer the PR's headRef commit when it exists locally (and is not working-tree mode);
    // otherwise safely anchor to local HEAD.
    let worktreeCommitTarget = repoInfo.headCommitSha || 'HEAD';
    baseCommitSha = repoInfo.headCommitSha;
    if (run.pr?.source !== 'working-tree' && run.pr?.headRef && !run.pr.headRef.startsWith('-')) {
      try {
        const resolvedRef = await execGit(repoReal, ['rev-parse', '--verify', `${run.pr.headRef}^{commit}`]);
        const refSha = resolvedRef.stdout.trim();
        if (refSha) {
          worktreeCommitTarget = refSha;
          baseCommitSha = refSha;
        }
      } catch {
        // Synthetic or remote-only branch label; fall back to local HEAD
      }
    }

    const targetFindings = selectTargetFindings(run, request);
    session.targetFindingIds = targetFindings.map((f) => f.id);

    const tmpCandidate = path.join(
      os.tmpdir(),
      `prism-healer-wt-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`,
    );
    tmpWorktreePath = tmpCandidate;
    await execGit(repoReal, ['worktree', 'add', '--detach', tmpCandidate, worktreeCommitTarget]);
    worktreeReal = await fs.realpath(tmpCandidate);

    let syncedDirtyCount = 0;
    if (run.pr?.source === 'working-tree') {
      syncedDirtyCount = await syncWorkingTreeFilesToWorktree(
        repoReal,
        worktreeReal,
        run,
        targetFindings,
      );
    }

    updateStep('create-worktree', {
      status: 'passed',
      durationMs: Math.max(1, Date.now() - step1Start),
      detail:
        syncedDirtyCount > 0
          ? `Đã tạo worktree cô lập tại HEAD và đồng bộ ${syncedDirtyCount} file working-tree.`
          : `Đã tạo Git Worktree cô lập từ ${session.branchBaseRef} (nhánh chính 100% nguyên vẹn).`,
    });

    // ------------------------------------------------------------------------
    // Step 2: Apply Deterministic & Optional AI Fixes inside Worktree
    // ------------------------------------------------------------------------
    const step2Start = Date.now();
    updateStep('apply-fixes', {
      status: 'running',
      detail: `Đang áp dụng bản vá cho ${targetFindings.length} vấn đề trong worktree...`,
    });

    const resolvedSet = new Set<string>();
    const unresolvedFindings: Finding[] = [];

    // Group by file and apply bottom-to-top so earlier line edits never shift later line numbers;
    // run ng-missing-onpush last per file since it inserts import + decorator property.
    const findingsByFile = new Map<string, Finding[]>();
    for (const f of targetFindings) {
      const norm = normalizePosixRelativePath(f.filePath);
      let list = findingsByFile.get(norm);
      if (!list) {
        list = [];
        findingsByFile.set(norm, list);
      }
      list.push(f);
    }

    for (const fileFindings of findingsByFile.values()) {
      const ordered = [...fileFindings].sort((a, b) => {
        const aOnPush = a.ruleId === 'ng-missing-onpush' ? 1 : 0;
        const bOnPush = b.ruleId === 'ng-missing-onpush' ? 1 : 0;
        if (aOnPush !== bOnPush) return aOnPush - bOnPush;
        return b.line - a.line;
      });

      for (const finding of ordered) {
        let fixed = false;
        const preferSafeAstOnly =
          finding.ruleId === 'ng-missing-onpush' ||
          finding.ruleId === 'ts-explicit-any-or-ignore';

        // For ng-missing-onpush & ts-explicit-any-or-ignore, ALWAYS use our AST-aware
        // deterministic transform instead of blind line/fenced replacement so we never
        // duplicate `changeDetection` keys (TS1117) or break `unknown` member access (TS18046).
        if (preferSafeAstOnly) {
          try {
            const res = await applyBuiltInDeterministicTransform(worktreeReal, finding);
            if (res.applied) {
              resolvedSet.add(finding.id);
              recordFixedFinding(res.relativePosixPath, finding.id);
              fixed = true;
            }
          } catch {
            // Leave unresolved cleanly
          }
        } else {
          // 2a. Try deterministic local-patch when finding has githubSuggestion or fenced suggestion code
          if (hasFencedSuggestionCode(finding)) {
            try {
              const applied = await applyFindingFixToLocalFile({
                repoPath: worktreeReal,
                finding,
              });
              resolvedSet.add(finding.id);
              recordFixedFinding(applied.filePath, finding.id);
              fixed = true;
            } catch {
              // Fall through to built-in AST transform if supported
            }
          }

          // 2b. Built-in safe deterministic AST transforms
          if (!fixed && isDeterministicTransformSupported(finding)) {
            try {
              const res = await applyBuiltInDeterministicTransform(worktreeReal, finding);
              if (res.applied) {
                resolvedSet.add(finding.id);
                recordFixedFinding(res.relativePosixPath, finding.id);
                fixed = true;
              }
            } catch {
              // Leave unresolved cleanly
            }
          }
        }

        if (!fixed) {
          unresolvedFindings.push(finding);
        }
      }
    }

    // 2c. Optional AI CLI repair for unresolved findings or broken external callers
    const brokenCallers = request?.includeBrokenExternalCallers
      ? collectBrokenExternalCallers(run)
      : [];
    const providerMode = request?.provider ?? 'auto';
    let aiRepairNote = '';
    let aiAppliedEditsCount = 0;

    if (
      providerMode !== 'deterministic-only' &&
      (unresolvedFindings.length > 0 || brokenCallers.length > 0)
    ) {
      const aiResult = await attemptAiCliRepairInWorktree({
        worktreeReal,
        run,
        provider: providerMode,
        remainingFindings: unresolvedFindings,
        brokenCallers,
        db,
      });

      aiAppliedEditsCount = aiResult.appliedEditsCount;
      for (const fid of aiResult.resolvedFindingIds) {
        resolvedSet.add(fid);
      }
      for (const [relPath, fids] of aiResult.fileFixedMap.entries()) {
        for (const fid of fids) {
          recordFixedFinding(relPath, fid);
        }
      }

      if (aiResult.appliedEditsCount > 0) {
        aiRepairNote = ` + ${aiResult.appliedEditsCount} AI edit (${aiResult.providerUsed})`;
      } else if (aiResult.warning) {
        aiRepairNote = ` (${aiResult.warning})`;
      }
    }

    session.resolvedFindingIds = targetFindings
      .map((f) => f.id)
      .filter((id) => resolvedSet.has(id));
    session.remainingFindingIds = targetFindings
      .map((f) => f.id)
      .filter((id) => !resolvedSet.has(id));

    updateStep('apply-fixes', {
      status:
        session.resolvedFindingIds.length > 0 || aiAppliedEditsCount > 0
          ? 'passed'
          : targetFindings.length === 0 && brokenCallers.length === 0
            ? 'skipped'
            : 'failed',
      durationMs: Math.max(1, Date.now() - step2Start),
      detail:
        targetFindings.length === 0 && brokenCallers.length === 0
          ? 'Không có finding mục tiêu phù hợp để tự động vá.'
          : targetFindings.length === 0 && aiAppliedEditsCount > 0
            ? `Đã vá ${aiAppliedEditsCount} lỗi caller ngoài PR${aiRepairNote}.`
            : `Đã xử lý ${session.resolvedFindingIds.length}/${targetFindings.length} finding${aiRepairNote}.`,
    });

    // ------------------------------------------------------------------------
    // Step 3: Re-run TypeScript Compiler Check (`tsc --noEmit`) in Worktree
    // ------------------------------------------------------------------------
    const step3Start = Date.now();
    if (request?.runCompilerCheck === false) {
      updateStep('compiler-check', {
        status: 'skipped',
        durationMs: 0,
        detail: 'Đã bỏ qua bước kiểm tra tsc --noEmit theo cấu hình.',
      });
    } else {
      updateStep('compiler-check', {
        status: 'running',
        detail: 'Đang chạy TypeScript compiler xác minh trước & sau bản vá...',
      });

      // Resolve a real git baseRef for pre-existing diagnostic filtering so `runCompilerCheck`
      // NEVER falls back to reading the healed worktree disk file as the "base" branch.
      let compilerBaseRef: string | undefined = run.pr?.baseRef;
      if (compilerBaseRef && !compilerBaseRef.startsWith('-')) {
        try {
          await execGit(worktreeReal, ['rev-parse', '--verify', `${compilerBaseRef}^{commit}`]);
        } catch {
          compilerBaseRef = baseCommitSha || 'HEAD';
        }
      } else {
        compilerBaseRef = baseCommitSha || 'HEAD';
      }

      if (run.compilerCheck?.ran) {
        session.compilerBefore = {
          totalErrors: run.compilerCheck.totalErrors,
          brokenExternalCallers: run.compilerCheck.brokenExternalCallers,
        };
      } else {
        const beforeCheck = await runCompilerCheck(
          repoReal,
          cloneUnitsForCompilerCheck(run.units),
          { baseRef: compilerBaseRef },
        );
        if (beforeCheck.ran) {
          session.compilerBefore = {
            totalErrors: beforeCheck.totalErrors,
            brokenExternalCallers: beforeCheck.brokenExternalCallers,
          };
        }
      }

      // Safely symlink node_modules into worktree if missing so local tsc/ngc & types resolve cleanly
      const repoNodeModules = path.join(repoReal, 'node_modules');
      const wtNodeModules = path.join(worktreeReal, 'node_modules');
      try {
        const repoNmStat = await fs.stat(repoNodeModules).catch(() => null);
        const wtNmStat = await fs.lstat(wtNodeModules).catch(() => null);
        if (repoNmStat?.isDirectory() && !wtNmStat) {
          await fs.symlink(
            repoNodeModules,
            wtNodeModules,
            process.platform === 'win32' ? 'junction' : 'dir',
          );
          nodeModulesSymlinkPath = wtNodeModules;
        }
      } catch {
        // Proceed without symlink; runCompilerCheck falls back to Strategy B in-process TS API
      }

      let afterCheck: Awaited<ReturnType<typeof runCompilerCheck>>;
      try {
        const healedUnits = (await buildWorktreeRunView(run, worktreeReal)).units;
        afterCheck = await runCompilerCheck(worktreeReal, healedUnits, {
          baseRef: compilerBaseRef,
        });
      } finally {
        if (nodeModulesSymlinkPath) {
          await fs.unlink(nodeModulesSymlinkPath).catch(() => {});
          nodeModulesSymlinkPath = null;
        }
      }

      if (!afterCheck.ran) {
        updateStep('compiler-check', {
          status: 'skipped',
          durationMs: Math.max(1, Date.now() - step3Start),
          detail: afterCheck.error
            ? `Bỏ qua tsc: ${afterCheck.error}`
            : 'Không tìm thấy tsconfig.json trong repository để chạy tsc.',
        });
      } else {
        session.compilerAfter = {
          totalErrors: afterCheck.totalErrors,
          brokenExternalCallers: afterCheck.brokenExternalCallers,
        };
        if (!session.compilerBefore) {
          session.compilerBefore = { ...session.compilerAfter };
        }
        const regressed =
          session.compilerAfter.totalErrors > session.compilerBefore.totalErrors ||
          session.compilerAfter.brokenExternalCallers > session.compilerBefore.brokenExternalCallers;
        updateStep('compiler-check', {
          status: regressed ? 'failed' : 'passed',
          durationMs: Math.max(1, Date.now() - step3Start),
          detail: regressed
            ? `Phát hiện lỗi biên dịch tăng: ${session.compilerBefore.totalErrors} → ${session.compilerAfter.totalErrors} lỗi, caller vỡ: ${session.compilerBefore.brokenExternalCallers} → ${session.compilerAfter.brokenExternalCallers} (${afterCheck.tool}).`
            : `Xác minh ${afterCheck.tool}: ${session.compilerBefore.totalErrors} → ${session.compilerAfter.totalErrors} lỗi, caller vỡ: ${session.compilerBefore.brokenExternalCallers} → ${session.compilerAfter.brokenExternalCallers}.`,
        });
      }
    }

    // ------------------------------------------------------------------------
    // Step 4: Optional Playwright E2E Verification
    // ------------------------------------------------------------------------
    const step4Start = Date.now();
    if (request?.runPlaywrightVerify === true) {
      updateStep('playwright-verify', {
        status: 'running',
        detail: 'Đang sinh kịch bản test & chạy Playwright xác minh trong sandbox...',
      });
      try {
        const healedRunView = await buildWorktreeRunView(run, worktreeReal);
        const testPlan = generatePrTestPlan(healedRunView, {
          baseUrl: request.devServerUrl,
        });
        const verification = await runPrRuntimeVerification(healedRunView, testPlan, {
          baseUrl: request.devServerUrl,
          enableSelfHealing: true,
        });

        if (verification.status === 'error' || verification.status === 'skipped') {
          session.playwrightAfter = { ran: false, passed: 0, failed: 0, healed: 0 };
          updateStep('playwright-verify', {
            status: 'skipped',
            durationMs: Math.max(1, Date.now() - step4Start),
            detail: verification.error || (verification.status === 'skipped'
              ? 'Không có kịch bản nào có đủ dữ liệu để xác minh.'
              : 'Trình duyệt Chromium cục bộ chưa sẵn sàng cho Playwright.'),
          });
        } else {
          session.playwrightAfter = {
            ran: true,
            passed: verification.totals.passed,
            failed: verification.totals.failed,
            healed: verification.totals.healed,
          };
          updateStep('playwright-verify', {
            status: verification.totals.failed === 0 ? 'passed' : 'failed',
            durationMs: Math.max(1, Date.now() - step4Start),
            detail: `Playwright (${verification.browserInfo.mode}): ${verification.totals.passed} đạt, ${verification.totals.healed} tự chữa selector, ${verification.totals.failed} lỗi.`,
          });
        }
      } catch (pwErr) {
        session.playwrightAfter = { ran: false, passed: 0, failed: 0, healed: 0 };
        updateStep('playwright-verify', {
          status: 'skipped',
          durationMs: Math.max(1, Date.now() - step4Start),
          detail: `Bỏ qua Playwright: ${pwErr instanceof Error ? pwErr.message : String(pwErr)}`,
        });
      }
    } else {
      updateStep('playwright-verify', {
        status: 'skipped',
        durationMs: 0,
        detail: 'Chưa bật tùy chọn xác minh Playwright E2E Sandbox.',
      });
    }

    // ------------------------------------------------------------------------
    // Step 5: Generate Combined Patch & Per-File Unified Diffs + Snapshots
    // ------------------------------------------------------------------------
    const step5Start = Date.now();
    updateStep('generate-patch', {
      status: 'running',
      detail: 'Đang sinh unified git diff và chụp snapshot nội dung đã xác minh...',
    });

    const combinedDiffRes = await execGit(worktreeReal, ['-c', 'core.quotepath=false', 'diff', '--no-color']);
    const nameOnlyRes = await execGit(worktreeReal, ['-c', 'core.quotepath=false', 'diff', '--name-only', '-z']);
    const changedPaths = nameOnlyRes.stdout
      .split('\0')
      .map((line) => normalizePosixRelativePath(line))
      .filter((line) => line.length > 0 && !hasForbiddenGitSegment(line));

    const filePatches: HealerFilePatch[] = [];
    for (const relPath of changedPaths) {
      const fileDiffRes = await execGit(worktreeReal, ['diff', '--no-color', '--', relPath]);
      const unifiedDiff = fileDiffRes.stdout;
      const { additions, deletions } = countDiffLineStats(unifiedDiff);

      const resolvedInWt = await resolveSafePathInRepo(worktreeReal, relPath, { mustExist: true });
      const afterBuffer = await fs.readFile(resolvedInWt.absolutePath);
      const baselineSha256 = await readWorktreeHeadFileSha256(worktreeReal, relPath);
      fileSnapshots.set(relPath, {
        relativePosixPath: relPath,
        baselineSha256,
        afterBuffer,
        fileMode: resolvedInWt.fileMode,
      });

      filePatches.push({
        filePath: relPath,
        additions,
        deletions,
        unifiedDiff,
        fixedFindingIds: Array.from(fileFixedFindings.get(relPath) ?? []),
      });
    }

    session.filePatches = filePatches;
    session.combinedPatch = combinedDiffRes.stdout;

    updateStep('generate-patch', {
      status: filePatches.length > 0 ? 'passed' : 'failed',
      durationMs: Math.max(1, Date.now() - step5Start),
      detail:
        filePatches.length > 0
          ? `Đã sinh patch sạch cho ${filePatches.length} file (+${filePatches.reduce((a, b) => a + b.additions, 0)} / -${filePatches.reduce((a, b) => a + b.deletions, 0)} dòng).`
          : 'Không có thay đổi code nào được tạo ra trong worktree.',
    });

    // Compute final status
    const compilerRegressed =
      Boolean(session.compilerBefore && session.compilerAfter) &&
      (session.compilerAfter!.totalErrors > session.compilerBefore!.totalErrors ||
        session.compilerAfter!.brokenExternalCallers > session.compilerBefore!.brokenExternalCallers);

    if (filePatches.length === 0) {
      session.status = 'failed';
      session.summary =
        targetFindings.length === 0
          ? 'Không tìm thấy finding phù hợp để tự động sửa.'
          : 'Không thể tự động tạo bản vá cho các finding đã chọn (nhánh chính vẫn nguyên vẹn).';
    } else if (compilerRegressed) {
      session.status = 'partial';
      session.summary = `Đã tạo patch trên ${filePatches.length} file nhưng lỗi tsc tăng (${session.compilerBefore!.totalErrors} → ${session.compilerAfter!.totalErrors}). Hãy kiểm tra kỹ trước khi áp dụng.`;
    } else if (session.remainingFindingIds.length > 0) {
      session.status = 'partial';
      session.summary = `Đã tự động sửa ${session.resolvedFindingIds.length}/${session.targetFindingIds.length} vấn đề trên ${filePatches.length} file (còn ${session.remainingFindingIds.length} mục cần xem thêm).`;
    } else {
      session.status = 'verified-ready';
      session.summary = `Sẵn sàng áp dụng: đã tự động sửa & xác minh ${session.resolvedFindingIds.length} vấn đề trên ${filePatches.length} file trong worktree cô lập.`;
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    session.status = 'failed';
    session.error = message;
    session.summary = `Autonomous PR Healer gặp lỗi: ${message}`;

    const runningStep = session.steps.find((s) => s.status === 'running');
    if (runningStep) {
      runningStep.status = 'failed';
      runningStep.detail = message;
    }
  } finally {
    // ------------------------------------------------------------------------
    // Step 6: GUARANTEED Cleanup of Temporary Git Worktree (Zero Leaks)
    // ------------------------------------------------------------------------
    const step6Start = Date.now();
    try {
      if (nodeModulesSymlinkPath) {
        await fs.unlink(nodeModulesSymlinkPath).catch(() => {});
        nodeModulesSymlinkPath = null;
      }
      if (repoReal && tmpWorktreePath) {
        await execGit(repoReal, ['worktree', 'remove', '--force', tmpWorktreePath]).catch(() => {});
      }
      if (tmpWorktreePath) {
        await fs.rm(tmpWorktreePath, { recursive: true, force: true }).catch(() => {});
      }
      if (repoReal) {
        await execGit(repoReal, ['worktree', 'prune']).catch(() => {});
      }
    } finally {
      let cleanedOk = true;
      if (tmpWorktreePath) {
        cleanedOk = await fs
          .access(tmpWorktreePath)
          .then(() => false)
          .catch(() => true);
      }
      session.worktreeCleaned = cleanedOk;
      session.completedAt = new Date().toISOString();
      session.durationMs = Math.max(0, Date.now() - startedMs);
      updateStep('cleanup-worktree', {
        status: cleanedOk ? 'passed' : 'failed',
        durationMs: Math.max(1, Date.now() - step6Start),
        detail: cleanedOk
          ? 'Đã xóa hoàn toàn Git Worktree cô lập và chạy git worktree prune.'
          : `Không thể xóa hoàn toàn thư mục worktree tạm: ${tmpWorktreePath}`,
      });
    }
  }

  const preAppliedStatus: 'verified-ready' | 'partial' =
    session.status === 'partial' ? 'partial' : 'verified-ready';

  storeHealerSession({
    session: cloneSession(session),
    fileSnapshots,
    preAppliedStatus,
    baseCommitSha,
    isWorkingTreeRun: run.pr?.source === 'working-tree',
  });

  return cloneSession(session);
}

// ============================================================================
// Public API: Session Query, Atomic Apply, Safe Undo & Discard
// ============================================================================

export function getHealerSession(sessionId: string): PrHealerSession | null {
  const stored = healerSessionStore.get(sessionId);
  return stored ? cloneSession(stored.session) : null;
}

export function listHealerSessionsForRun(runId: string): PrHealerSession[] {
  const results: PrHealerSession[] = [];
  for (const record of healerSessionStore.values()) {
    if (record.session.runId === runId) {
      results.push(cloneSession(record.session));
    }
  }
  return results.reverse();
}

export async function applyHealerSessionToRepo(
  sessionId: string,
  options?: { forceApply?: boolean },
): Promise<ApplyHealerPatchResponse> {
  const stored = healerSessionStore.get(sessionId);
  if (!stored) {
    throw createHttpStatusError(`Không tìm thấy phiên PR Healer "${sessionId}".`, 404);
  }
  if (stored.session.status === 'running') {
    throw createHttpStatusError('Conflict: Phiên PR Healer vẫn đang chạy, chưa thể áp dụng.', 409);
  }
  if (stored.session.status === 'applied') {
    throw createHttpStatusError(
      'Conflict: Phiên PR Healer này đã được áp dụng trước đó. Hãy hoàn tác trước nếu muốn áp dụng lại.',
      409,
    );
  }
  if (stored.session.status === 'discarded') {
    throw createHttpStatusError('Conflict: Phiên PR Healer này đã bị hủy bỏ.', 409);
  }
  if (stored.fileSnapshots.size === 0) {
    throw createHttpStatusError('Phiên PR Healer không có bản vá nào để áp dụng.', 400);
  }

  // Block applying patches that caused TypeScript compiler errors or broken external callers to increase
  if (
    stored.session.compilerAfter &&
    stored.session.compilerBefore &&
    (stored.session.compilerAfter.totalErrors > stored.session.compilerBefore.totalErrors ||
      stored.session.compilerAfter.brokenExternalCallers >
        stored.session.compilerBefore.brokenExternalCallers) &&
    !options?.forceApply
  ) {
    throw createHttpStatusError(
      `Conflict: Từ chối áp dụng bản vá vì lỗi biên dịch tsc tăng (${stored.session.compilerBefore.totalErrors} → ${stored.session.compilerAfter.totalErrors}, caller vỡ: ${stored.session.compilerBefore.brokenExternalCallers} → ${stored.session.compilerAfter.brokenExternalCallers}). Hãy kiểm tra lại bản vá hoặc bật forceApply nếu bạn chắc chắn.`,
      409,
    );
  }

  let repoReal: string;
  try {
    repoReal = await fs.realpath(stored.session.repoPath);
  } catch (err) {
    throw createHttpStatusError(
      `Không thể truy cập repository "${stored.session.repoPath}": ${err instanceof Error ? err.message : String(err)}`,
      400,
    );
  }

  let appliedHeadSha = stored.baseCommitSha;
  try {
    const currentHead = (await execGit(repoReal, ['rev-parse', '--verify', 'HEAD'])).stdout.trim();
    if (currentHead) {
      if (stored.baseCommitSha && currentHead !== stored.baseCommitSha) {
        throw createHttpStatusError(
          `Conflict: nhánh cục bộ hiện tại (HEAD ${currentHead.slice(0, 7)}) khác với commit gốc của PR Healer (${stored.baseCommitSha.slice(0, 7)}). Hãy checkout đúng nhánh PR trước khi áp dụng bản vá.`,
          409,
        );
      }
      appliedHeadSha = currentHead;
    }
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('Conflict:')) {
      throw err;
    }
  }

  // Pass 1: Validate all target paths, enforce dirty working tree / baseline hash guard,
  // and capture exact byte-for-byte before snapshots
  const backupEntries: HealerBackupFileEntry[] = [];
  const writePlan: Array<{
    entry: HealerBackupFileEntry;
    afterBuffer: Buffer;
    mode: number;
  }> = [];

  for (const snapshot of stored.fileSnapshots.values()) {
    const resolved = await resolveSafePathInRepo(repoReal, snapshot.relativePosixPath, {
      mustExist: false,
    });

    let beforeBuffer: Buffer | null = null;
    if (resolved.exists) {
      beforeBuffer = await fs.readFile(resolved.absolutePath);
    }

    if (!options?.forceApply) {
      const diskSha256 = beforeBuffer !== null ? sha256Buffer(beforeBuffer) : null;
      if (diskSha256 !== snapshot.baselineSha256) {
        throw createHttpStatusError(
          `Conflict: File "${resolved.relativePosixPath}" trên đĩa có thay đổi chưa commit hoặc đã bị chỉnh sửa khác với bản gốc (${stored.baseCommitSha.slice(0, 7) || 'baseline'}). Hủy áp dụng để bảo vệ code chưa commit của bạn.`,
          409,
        );
      }

      if (!stored.isWorkingTreeRun) {
        try {
          const porcelain = await execGit(repoReal, [
            'status',
            '--porcelain',
            '--',
            resolved.relativePosixPath,
          ]);
          if (porcelain.stdout.trim().length > 0) {
            throw createHttpStatusError(
              `Conflict: File "${resolved.relativePosixPath}" đang có thay đổi chưa commit (dirty working tree). Hãy commit hoặc stash trước khi áp dụng bản vá PR Healer.`,
              409,
            );
          }
        } catch (err) {
          if (err instanceof Error && err.message.startsWith('Conflict:')) {
            throw err;
          }
        }
      }
    }

    const entry: HealerBackupFileEntry = {
      relativePosixPath: resolved.relativePosixPath,
      absoluteFilePath: resolved.absolutePath,
      existedBefore: resolved.exists,
      beforeBuffer,
      afterSha256: sha256Buffer(snapshot.afterBuffer),
      fileMode: resolved.exists ? resolved.fileMode : snapshot.fileMode,
    };
    backupEntries.push(entry);
    writePlan.push({
      entry,
      afterBuffer: snapshot.afterBuffer,
      mode: entry.fileMode,
    });
  }

  // Pass 2: Atomic writes with rollback if any write fails
  const writtenSoFar: HealerBackupFileEntry[] = [];
  try {
    for (const item of writePlan) {
      await writeBufferAtomically(item.entry.absoluteFilePath, item.afterBuffer, item.mode);
      writtenSoFar.push(item.entry);
    }
  } catch (writeErr) {
    for (const entry of writtenSoFar.reverse()) {
      if (entry.existedBefore && entry.beforeBuffer !== null) {
        await writeBufferAtomically(entry.absoluteFilePath, entry.beforeBuffer, entry.fileMode).catch(
          () => {},
        );
      } else {
        await fs.unlink(entry.absoluteFilePath).catch(() => {});
      }
    }
    throw writeErr;
  }

  const appliedAt = new Date().toISOString();
  const backupId = `healer-bak-${crypto.randomUUID()}`;
  storeHealerBackup({
    backupId,
    sessionId: stored.session.id,
    repoReal,
    appliedHeadSha,
    createdAt: appliedAt,
    files: backupEntries,
  });

  stored.session.status = 'applied';

  return {
    sessionId: stored.session.id,
    appliedFiles: backupEntries.map((e) => e.relativePosixPath),
    backupId,
    canUndo: true,
    appliedAt,
  };
}

export const applyPrHealerSession = applyHealerSessionToRepo;

export async function undoHealerPatch(
  backupId: string,
  options?: { force?: boolean },
): Promise<{ backupId: string; restoredFiles: string[]; revertedAt: string }> {
  if (typeof backupId !== 'string' || backupId.trim().length === 0) {
    throw createHttpStatusError('backupId là bắt buộc để hoàn tác.', 400);
  }

  const backup = healerBackupStore.get(backupId);
  if (!backup) {
    throw createHttpStatusError(
      `Không tìm thấy bản sao lưu "${backupId}" hoặc đã được hoàn tác trước đó.`,
      404,
    );
  }

  // Verify repository HEAD has not moved / switched branch since apply (unless forced)
  if (!options?.force && backup.appliedHeadSha) {
    try {
      const currentHead = (
        await execGit(backup.repoReal, ['rev-parse', '--verify', 'HEAD'])
      ).stdout.trim();
      if (currentHead && currentHead !== backup.appliedHeadSha) {
        throw createHttpStatusError(
          `Conflict: Nhánh cục bộ hiện tại (HEAD ${currentHead.slice(0, 7)}) khác với commit lúc áp dụng PR Healer (${backup.appliedHeadSha.slice(0, 7)}). Hủy hoàn tác để tránh ghi đè lên nhánh khác.`,
          409,
        );
      }
    } catch (err) {
      if (err instanceof Error && err.message.startsWith('Conflict:')) {
        throw err;
      }
    }
  }

  // Pass 1: Re-verify path containment AND verify every file still matches the exact post-apply SHA-256
  // so Safe Undo NEVER destroys post-apply uncommitted user edits!
  const verifiedEntries: Array<{ entry: HealerBackupFileEntry; targetPath: string }> = [];
  for (const entry of backup.files) {
    const resolved = await resolveSafePathInRepo(backup.repoReal, entry.relativePosixPath, {
      mustExist: false,
    });
    if (!options?.force) {
      if (!resolved.exists) {
        throw createHttpStatusError(
          `Conflict: File "${entry.relativePosixPath}" đã bị xóa hoặc di chuyển sau khi áp dụng PR Healer. Hủy hoàn tác để bảo vệ trạng thái hiện tại.`,
          409,
        );
      }
      const currentBuf = await fs.readFile(resolved.absolutePath);
      const currentSha = sha256Buffer(currentBuf);
      if (currentSha !== entry.afterSha256) {
        throw createHttpStatusError(
          `Conflict: File "${entry.relativePosixPath}" đã bị chỉnh sửa thêm sau khi áp dụng bản vá PR Healer. Hủy hoàn tác để bảo vệ các thay đổi chưa lưu của bạn.`,
          409,
        );
      }
    }
    verifiedEntries.push({ entry, targetPath: resolved.absolutePath });
  }

  // Pass 2: Atomically restore all pre-apply snapshots
  const restoredFiles: string[] = [];
  for (const { entry, targetPath } of verifiedEntries) {
    if (entry.existedBefore && entry.beforeBuffer !== null) {
      await writeBufferAtomically(targetPath, entry.beforeBuffer, entry.fileMode);
      restoredFiles.push(entry.relativePosixPath);
    } else {
      await fs.unlink(targetPath).catch(() => {});
      restoredFiles.push(entry.relativePosixPath);
    }
  }

  healerBackupStore.delete(backupId);

  const stored = healerSessionStore.get(backup.sessionId);
  if (stored && stored.session.status === 'applied') {
    stored.session.status = stored.preAppliedStatus;
  }

  return {
    backupId,
    restoredFiles,
    revertedAt: new Date().toISOString(),
  };
}

export function discardHealerSession(sessionId: string): PrHealerSession | null {
  const stored = healerSessionStore.get(sessionId);
  if (!stored) return null;
  if (stored.session.status === 'applied') {
    throw createHttpStatusError(
      'Conflict: Phiên PR Healer đã được áp dụng lên đĩa — hãy hoàn tác (Undo) trước thay vì hủy bỏ trực tiếp.',
      409,
    );
  }
  stored.session.status = 'discarded';
  stored.fileSnapshots.clear();
  return cloneSession(stored.session);
}
