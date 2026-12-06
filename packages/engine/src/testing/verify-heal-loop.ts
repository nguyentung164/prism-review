import { execFile as execFileCb } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type {
  AngularUnit,
  BackendApiTestCaseResult,
  Finding,
  HealerFilePatch,
  PrRuntimeVerificationRun,
  PrTestCase,
  PrTestCaseResult,
  PrTestPlan,
  ReviewRun,
  RunPrVerificationRequest,
  SelfHealingProposal,
  VerificationHealIteration,
  VerificationHealLoopRequest,
  VerificationHealLoopResult,
} from '@prism/shared';
import { runClaudeStructured } from '../ai/claude-cli.js';
import { runCodexStructured } from '../ai/codex-cli.js';
import { runCompilerCheck } from '../analyzer/compiler-check.js';
import { applyFindingFixToLocalFile } from '../rules/local-patch.js';
import { runPrRuntimeVerification } from './playwright-runner.js';
import { generatePrTestPlan } from './pr-test-planner.js';
import { applySelfHealingProposal } from './self-healer.js';

const execFile = promisify(execFileCb);

// ============================================================================
// Constants, Types & Bounded In-Memory Patch Store
// ============================================================================

const MAX_STORED_LOOPS = 20;
const GIT_TIMEOUT_MS = 30_000;
const GIT_MAX_BUFFER = 16 * 1024 * 1024;
const AI_FIX_TIMEOUT_MS = 90_000;
const HIGH_CONFIDENCE_SELECTOR_THRESHOLD = 0.75;
const MAX_EVIDENCE_FILES = 6;
const MAX_EVIDENCE_FILE_CHARS = 12_000;

const IGNORED_COPY_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  '.angular',
  '.next',
  '.nuxt',
  '.nx',
  '.turbo',
  'coverage',
  'target',
  '.cache',
  'out',
]);

export interface AiVerificationFixPatch {
  filePath: string;
  content: string;
  explanation: string;
}

export interface VerificationHealLoopDeps {
  generatePlan?: (
    run: ReviewRun,
    baseUrl?: string,
    prdMarkdown?: string,
  ) => Promise<PrTestPlan> | PrTestPlan;
  runVerify?: (
    run: ReviewRun,
    plan: PrTestPlan,
    req: RunPrVerificationRequest,
  ) => Promise<PrRuntimeVerificationRun>;
  runAiFix?: (
    prompt: string,
    worktreePath: string,
    provider: 'claude-cli' | 'codex-cli',
  ) => Promise<AiVerificationFixPatch[]>;
}

interface CapturedFileSnapshot {
  relativePosixPath: string;
  afterBuffer: Buffer;
  fileMode: number;
}

interface StoredVerificationHealLoop {
  loopId: string;
  runId: string;
  repoPath: string;
  createdAt: string;
  applied: boolean;
  fileSnapshots: Map<string, CapturedFileSnapshot>;
}

interface AiStructuredPatchesPayload {
  patches: Array<{
    filePath: string;
    content: string;
    explanation: string;
  }>;
}

const AI_VERIFICATION_PATCHES_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['patches'],
  properties: {
    patches: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['filePath', 'content', 'explanation'],
        properties: {
          filePath: { type: 'string' },
          content: { type: 'string' },
          explanation: { type: 'string' },
        },
      },
    },
  },
};

const verificationHealLoopStore = new Map<string, StoredVerificationHealLoop>();

function storeLoopSnapshots(record: StoredVerificationHealLoop): void {
  verificationHealLoopStore.set(record.loopId, record);
  while (verificationHealLoopStore.size > MAX_STORED_LOOPS) {
    const oldestKey = verificationHealLoopStore.keys().next().value;
    if (oldestKey === undefined) break;
    verificationHealLoopStore.delete(oldestKey);
  }
}

// ============================================================================
// Safe Path Containment, Filesystem & Git Utilities
// ============================================================================

function repoRealPrefix(rootReal: string): string {
  return rootReal.endsWith(path.sep) ? rootReal : `${rootReal}${path.sep}`;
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

async function resolveSafePathInRepo(
  rootReal: string,
  relFilePath: string,
  opts?: { mustExist?: boolean },
): Promise<{
  absolutePath: string;
  relativePosixPath: string;
  exists: boolean;
  fileMode: number;
}> {
  if (
    typeof relFilePath !== 'string' ||
    relFilePath.trim().length === 0 ||
    relFilePath.includes('\0')
  ) {
    throw new Error('Invalid file path: empty or contains null bytes.');
  }

  const trimmed = relFilePath.trim();
  if (path.isAbsolute(trimmed) || /^[a-zA-Z]:[\\/]/.test(trimmed) || trimmed.startsWith('\\\\')) {
    throw new Error(`Security violation: absolute path "${relFilePath}" is not allowed.`);
  }

  const normalized = normalizePosixRelativePath(trimmed);
  if (normalized.length === 0 || hasForbiddenGitSegment(normalized)) {
    throw new Error(`Security violation: refusing path inside ".git/": "${relFilePath}".`);
  }

  const candidate = path.resolve(rootReal, normalized);
  if (!isContainedInDir(candidate, rootReal)) {
    throw new Error(`Security violation: path "${relFilePath}" escapes repository boundary.`);
  }

  try {
    const realTarget = await fs.realpath(candidate);
    if (!isContainedInDir(realTarget, rootReal)) {
      throw new Error(`Security violation: symlink "${relFilePath}" escapes repository boundary.`);
    }
    const relFromReal = path.relative(rootReal, realTarget).split(path.sep).join('/');
    if (hasForbiddenGitSegment(relFromReal)) {
      throw new Error(`Security violation: refusing path inside ".git/": "${relFromReal}".`);
    }
    const stat = await fs.stat(realTarget);
    if (!stat.isFile()) {
      throw new Error(`Target path is not a regular file: "${relFromReal}".`);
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
      throw new Error(`File does not exist inside workspace: "${normalized}".`);
    }

    // Verify nearest existing ancestor does not symlink outside rootReal
    let cursor = path.dirname(candidate);
    while (cursor !== path.dirname(cursor)) {
      try {
        const ancestorReal = await fs.realpath(cursor);
        if (ancestorReal !== rootReal && !isContainedInDir(ancestorReal, rootReal)) {
          throw new Error(
            `Security violation: parent directory of "${relFilePath}" resolves outside workspace.`,
          );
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

    const relPosix = path.relative(rootReal, candidate).split(path.sep).join('/');
    if (hasForbiddenGitSegment(relPosix)) {
      throw new Error(`Security violation: refusing path inside ".git/": "${relPosix}".`);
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
    `.prism-vheal-${process.pid}-${crypto.randomUUID().slice(0, 12)}.tmp`,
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

async function execGit(
  cwd: string,
  args: string[],
  timeoutMs = GIT_TIMEOUT_MS,
): Promise<{ stdout: string; stderr: string }> {
  const { stdout, stderr } = await execFile('git', args, {
    cwd,
    timeout: timeoutMs,
    maxBuffer: GIT_MAX_BUFFER,
    env: process.env,
  });
  return {
    stdout: typeof stdout === 'string' ? stdout : String(stdout ?? ''),
    stderr: typeof stderr === 'string' ? stderr : String(stderr ?? ''),
  };
}

async function copyDirectoryRecursive(
  srcDir: string,
  dstDir: string,
  repoReal: string,
): Promise<void> {
  await fs.mkdir(dstDir, { recursive: true });
  const entries = await fs.readdir(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    if (IGNORED_COPY_DIRS.has(entry.name)) continue;
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);

    if (entry.isSymbolicLink()) {
      try {
        const realTarget = await fs.realpath(srcPath);
        if (!isContainedInDir(realTarget, repoReal)) {
          continue;
        }
        const stat = await fs.stat(realTarget);
        if (stat.isFile()) {
          await fs.copyFile(realTarget, dstPath);
        }
      } catch {
        // skip broken or external symlinks
      }
      continue;
    }

    if (entry.isDirectory()) {
      await copyDirectoryRecursive(srcPath, dstPath, repoReal);
    } else if (entry.isFile()) {
      await fs.copyFile(srcPath, dstPath);
    }
  }
}

interface IsolatedWorkspaceHandle {
  mode: 'git-worktree' | 'temp-copy';
  tmpPath: string;
  worktreeReal: string;
  repoReal: string;
}

async function createIsolatedWorkspace(repoPath: string): Promise<IsolatedWorkspaceHandle> {
  const repoReal = await fs.realpath(repoPath);
  const stat = await fs.stat(repoReal);
  if (!stat.isDirectory()) {
    throw new Error(`Repository path "${repoPath}" is not a directory.`);
  }

  // Try git worktree add --detach when repo is a valid git repo with at least one commit
  let hasGitHead = false;
  try {
    const inside = await execGit(repoReal, ['rev-parse', '--is-inside-work-tree']);
    if (inside.stdout.trim() === 'true') {
      const head = await execGit(repoReal, ['rev-parse', '--verify', 'HEAD']);
      if (head.stdout.trim().length > 0) {
        hasGitHead = true;
      }
    }
  } catch {
    hasGitHead = false;
  }

  if (hasGitHead) {
    const tmpCandidate = path.join(
      os.tmpdir(),
      `prism-vheal-wt-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`,
    );
    try {
      await execGit(repoReal, ['worktree', 'add', '--detach', tmpCandidate, 'HEAD']);
      const worktreeReal = await fs.realpath(tmpCandidate);

      // Sync any uncommitted working-tree changes into the detached worktree baseline
      try {
        const statusRes = await execGit(repoReal, [
          '-c',
          'core.quotepath=false',
          'status',
          '--porcelain',
          '-z',
        ]);
        if (statusRes.stdout.length > 0) {
          const tokens = statusRes.stdout.split('\0').filter(Boolean);
          let syncedAny = false;
          for (let i = 0; i < tokens.length; i++) {
            const entry = tokens[i];
            if (entry.length < 4) continue;
            const statusCode = entry.slice(0, 2);
            const relRaw = entry.slice(3);
            // Skip second path emitted for renames/copies
            if (statusCode.includes('R') || statusCode.includes('C')) {
              i += 1;
            }
            const relNorm = normalizePosixRelativePath(relRaw);
            if (!relNorm || hasForbiddenGitSegment(relNorm)) continue;
            if (statusCode.includes('D')) {
              try {
                const dst = await resolveSafePathInRepo(worktreeReal, relNorm, { mustExist: true });
                await fs.unlink(dst.absolutePath);
                syncedAny = true;
              } catch {
                // ignore if already absent
              }
              continue;
            }
            try {
              const src = await resolveSafePathInRepo(repoReal, relNorm, { mustExist: true });
              const dst = await resolveSafePathInRepo(worktreeReal, src.relativePosixPath, {
                mustExist: false,
              });
              const buf = await fs.readFile(src.absolutePath);
              await writeBufferAtomically(dst.absolutePath, buf, src.fileMode);
              syncedAny = true;
            } catch {
              // skip non-regular or ignored entries
            }
          }

          if (syncedAny) {
            const wtStatus = await execGit(worktreeReal, ['status', '--porcelain']);
            if (wtStatus.stdout.trim().length > 0) {
              await execGit(worktreeReal, ['add', '-A']);
              await execGit(worktreeReal, [
                '-c',
                'user.name=PrismVerifyHeal',
                '-c',
                'user.email=verify-heal@prism.local',
                'commit',
                '--no-verify',
                '-m',
                'prism-verify-heal-baseline',
              ]);
            }
          }
        }
      } catch {
        // Proceed with HEAD checkout if dirty sync cannot commit
      }

      return {
        mode: 'git-worktree',
        tmpPath: tmpCandidate,
        worktreeReal,
        repoReal,
      };
    } catch {
      await fs.rm(tmpCandidate, { recursive: true, force: true }).catch(() => {});
      // Fall back to isolated temp directory copy below
    }
  }

  // Fallback for non-git repos or repos without any commits yet
  const tmpCopy = await fs.mkdtemp(path.join(os.tmpdir(), 'prism-vheal-copy-'));
  await copyDirectoryRecursive(repoReal, tmpCopy, repoReal);
  const worktreeReal = await fs.realpath(tmpCopy);
  return {
    mode: 'temp-copy',
    tmpPath: tmpCopy,
    worktreeReal,
    repoReal,
  };
}

async function cleanupIsolatedWorkspace(handle: IsolatedWorkspaceHandle | null): Promise<void> {
  if (!handle) return;
  if (handle.mode === 'git-worktree') {
    await execGit(handle.repoReal, ['worktree', 'remove', '--force', handle.tmpPath]).catch(
      () => {},
    );
    await fs.rm(handle.tmpPath, { recursive: true, force: true }).catch(() => {});
    await execGit(handle.repoReal, ['worktree', 'prune']).catch(() => {});
  } else {
    await fs.rm(handle.tmpPath, { recursive: true, force: true }).catch(() => {});
  }
}

// ============================================================================
// Verification Metrics, Worktree Run View & Diff Builders
// ============================================================================

function getFailedTestIds(verification: PrRuntimeVerificationRun): string[] {
  const ids: string[] = [];
  for (const res of verification.results ?? []) {
    if (res.status === 'failed') {
      ids.push(res.testCaseId);
    }
  }
  for (const apiRes of verification.apiReport?.results ?? []) {
    if (apiRes.status === 'failed') {
      ids.push(`api:${apiRes.id}`);
    }
  }
  return ids;
}

function computePassRate(verification: PrRuntimeVerificationRun): number {
  const uiResults = verification.results ?? [];
  const apiResults = (verification.apiReport?.results ?? []).filter((r) => r.status !== 'skipped');

  const uiPassed = uiResults.filter((r) => r.status === 'passed' || r.status === 'healed').length;
  const uiFailed = uiResults.filter((r) => r.status === 'failed').length;
  const apiPassed = apiResults.filter((r) => r.status === 'passed').length;
  const apiFailed = apiResults.filter((r) => r.status === 'failed').length;

  const executedTotal = uiPassed + uiFailed + apiPassed + apiFailed;
  if (executedTotal > 0) {
    return Math.round(((uiPassed + apiPassed) / executedTotal) * 100);
  }

  // Fallback to verification.totals if results array is empty
  const totalsExecuted =
    (verification.totals?.passed ?? 0) +
    (verification.totals?.healed ?? 0) +
    (verification.totals?.failed ?? 0);
  if (totalsExecuted > 0) {
    return Math.round(
      (((verification.totals?.passed ?? 0) + (verification.totals?.healed ?? 0)) / totalsExecuted) *
        100,
    );
  }

  return verification.status === 'error' ? 0 : 100;
}

function cloneUnits(units: AngularUnit[]): AngularUnit[] {
  return (units ?? []).map((u) => ({
    ...u,
    riskReasons: [...(u.riskReasons ?? [])],
    files: (u.files ?? []).map((f) => ({
      ...f,
      hunks: (f.hunks ?? []).map((h) => ({
        ...h,
        lines: (h.lines ?? []).map((l) => ({ ...l })),
      })),
    })),
    blastRadius: (u.blastRadius ?? []).map((c) => ({ ...c })),
    findingCounts: { ...u.findingCounts },
  }));
}

async function buildWorktreeRunView(run: ReviewRun, worktreeReal: string): Promise<ReviewRun> {
  const clonedUnits = cloneUnits(run.units);
  for (const unit of clonedUnits) {
    for (const file of unit.files) {
      const norm = normalizePosixRelativePath(file.path);
      if (!norm) continue;
      try {
        const resolved = await resolveSafePathInRepo(worktreeReal, norm, { mustExist: true });
        file.newContent = await fs.readFile(resolved.absolutePath, 'utf8');
      } catch {
        // Keep previous newContent if absent
      }
    }
  }
  return {
    ...run,
    repoPath: worktreeReal,
    units: clonedUnits,
  };
}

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

function buildUnifiedDiffFallback(
  relPath: string,
  beforeText: string | null,
  afterText: string,
): string {
  const oldLines = beforeText === null ? [] : beforeText.split(/\r?\n/);
  const newLines = afterText.split(/\r?\n/);

  // Trim common prefix & suffix for a clean compact hunk
  let prefix = 0;
  while (
    prefix < oldLines.length &&
    prefix < newLines.length &&
    oldLines[prefix] === newLines[prefix]
  ) {
    prefix += 1;
  }

  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const removedSlice = oldLines.slice(prefix, oldLines.length - suffix);
  const addedSlice = newLines.slice(prefix, newLines.length - suffix);
  if (removedSlice.length === 0 && addedSlice.length === 0) {
    return '';
  }

  const contextLines = 3;
  const ctxStart = Math.max(0, prefix - contextLines);
  const preCtx = oldLines.slice(ctxStart, prefix);
  const postCtx = oldLines.slice(
    oldLines.length - suffix,
    Math.min(oldLines.length, oldLines.length - suffix + contextLines),
  );

  const oldStart = beforeText === null ? 0 : ctxStart + 1;
  const oldCount = beforeText === null ? 0 : preCtx.length + removedSlice.length + postCtx.length;
  const newStart = ctxStart + 1;
  const newCount = preCtx.length + addedSlice.length + postCtx.length;

  const headerOld = beforeText === null ? '/dev/null' : `a/${relPath}`;
  const headerNew = `b/${relPath}`;

  const bodyLines = [
    ...preCtx.map((l) => ` ${l}`),
    ...removedSlice.map((l) => `-${l}`),
    ...addedSlice.map((l) => `+${l}`),
    ...postCtx.map((l) => ` ${l}`),
  ];

  return [
    `diff --git a/${relPath} b/${relPath}`,
    `--- ${headerOld}`,
    `+++ ${headerNew}`,
    `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`,
    ...bodyLines,
    '',
  ].join('\n');
}

// ============================================================================
// Compressed Diagnostic Evidence Bundle Builder
// ============================================================================

async function buildDiagnosticEvidenceBundle(params: {
  run: ReviewRun;
  plan: PrTestPlan;
  verification: PrRuntimeVerificationRun;
  worktreeReal: string;
  iteration: number;
}): Promise<string> {
  const { run, plan, verification, worktreeReal, iteration } = params;
  const testCaseById = new Map<string, PrTestCase>();
  for (const tc of plan.testCases ?? []) {
    testCaseById.set(tc.id, tc);
  }

  const failedUiResults: PrTestCaseResult[] = (verification.results ?? []).filter(
    (r) => r.status === 'failed',
  );
  const failedApiResults: BackendApiTestCaseResult[] = (
    verification.apiReport?.results ?? []
  ).filter((r) => r.status === 'failed');

  const lines: string[] = [];
  lines.push(`# Verification Heal Loop — Iteration ${iteration} Diagnostic Evidence Bundle`);
  lines.push(`- Repo: ${run.repoName} | Framework: ${plan.detectedFramework} | Base URL: ${verification.baseUrl}`);
  lines.push(
    `- Failed UI Tests: ${failedUiResults.length} | Failed API Tests: ${failedApiResults.length}`,
  );
  lines.push('');

  const candidateFiles = new Set<string>();

  for (const res of failedUiResults) {
    const planCase = testCaseById.get(res.testCaseId);
    lines.push(`## [FAILED UI] ${res.testCaseId}: ${res.title} (${res.routePath})`);

    if (res.rootCause) {
      lines.push(`- Root Cause (${res.rootCause.layer}): ${res.rootCause.summary}`);
      lines.push(`- Suggested Fix: ${res.rootCause.suggestedFix}`);
      if (res.rootCause.probableFilePath) {
        lines.push(`- Probable File: ${res.rootCause.probableFilePath}`);
        candidateFiles.add(normalizePosixRelativePath(res.rootCause.probableFilePath));
      }
    }

    if (planCase?.sourceFilePath) {
      candidateFiles.add(normalizePosixRelativePath(planCase.sourceFilePath));
    }

    const failedSteps = (res.steps ?? []).filter((s) => s.status === 'failed');
    if (failedSteps.length > 0) {
      lines.push('- Failing Steps:');
      for (const step of failedSteps.slice(0, 4)) {
        const planStep = planCase?.steps[step.stepIndex];
        const expected = planStep?.value ? ` (expected: "${planStep.value}")` : '';
        lines.push(
          `  - Step #${step.stepIndex + 1} [${step.label}]${expected}: ${step.error ?? 'step failed'}`,
        );
      }
    }

    if ((res.diagnostics ?? []).length > 0) {
      lines.push('- Console / Network / DOM Diagnostics:');
      const seenDiag = new Set<string>();
      for (const diag of res.diagnostics.slice(0, 6)) {
        const key = `${diag.kind}:${diag.message}`;
        if (seenDiag.has(key)) continue;
        seenDiag.add(key);
        const http = diag.statusCode ? ` [HTTP ${diag.statusCode}]` : '';
        const loc = diag.filePath
          ? ` (${diag.filePath}${diag.line ? `:${diag.line}` : ''})`
          : diag.url
            ? ` (${diag.url})`
            : '';
        lines.push(`  - ${diag.kind}${http}: ${diag.message}${loc}`);
        if (diag.filePath) {
          candidateFiles.add(normalizePosixRelativePath(diag.filePath));
        }
      }
    }

    if ((res.healedSelectors ?? []).length > 0) {
      lines.push('- Self-Healed Selectors Observed:');
      for (const h of res.healedSelectors.slice(0, 4)) {
        lines.push(
          `  - ${h.originalSelector} -> ${h.healedSelector} (${h.strategy}, ${Math.round(h.confidence * 100)}%) [${h.specFilePath}]`,
        );
        if (h.specFilePath) {
          candidateFiles.add(normalizePosixRelativePath(h.specFilePath));
        }
      }
    }
    lines.push('');
  }

  for (const apiRes of failedApiResults) {
    lines.push(`## [FAILED API] ${apiRes.method} ${apiRes.endpoint} (${apiRes.kind})`);
    lines.push(
      `- Expected HTTP [${apiRes.expectedStatus.join(', ')}], Actual: ${apiRes.actualStatus ?? 'no response'}`,
    );
    if (apiRes.error) lines.push(`- Error: ${apiRes.error}`);
    if (apiRes.schemaViolations.length > 0) {
      lines.push(`- Schema Violations: ${apiRes.schemaViolations.join('; ')}`);
    }
    if (apiRes.probableFilePath) {
      lines.push(`- Probable File: ${apiRes.probableFilePath}`);
      candidateFiles.add(normalizePosixRelativePath(apiRes.probableFilePath));
    }
    lines.push('');
  }

  // Fallback to PR unit files if no probable files were identified yet
  if (candidateFiles.size === 0) {
    for (const unit of run.units ?? []) {
      for (const file of unit.files ?? []) {
        if (file.status !== 'deleted') {
          candidateFiles.add(normalizePosixRelativePath(file.path));
        }
      }
    }
  }

  const fileBlocks: string[] = [];
  for (const relPath of Array.from(candidateFiles).slice(0, MAX_EVIDENCE_FILES)) {
    if (!relPath || hasForbiddenGitSegment(relPath)) continue;
    try {
      const resolved = await resolveSafePathInRepo(worktreeReal, relPath, { mustExist: true });
      const content = await fs.readFile(resolved.absolutePath, 'utf8');
      const snippet =
        content.length > MAX_EVIDENCE_FILE_CHARS
          ? `${content.slice(0, MAX_EVIDENCE_FILE_CHARS)}\n// ... (truncated)`
          : content;
      fileBlocks.push(`### FILE: ${resolved.relativePosixPath}\n\`\`\`\n${snippet}\n\`\`\``);
    } catch {
      // skip unreadable files
    }
  }

  if (fileBlocks.length > 0) {
    lines.push('## Current Source Files in Isolated Worktree');
    lines.push(...fileBlocks);
    lines.push('');
  }

  lines.push(
    'Return JSON `{ "patches": [{ "filePath": "<repo-relative-path>", "content": "<full-updated-file-content>", "explanation": "<short reason>" }] }` with minimal, type-safe fixes.',
  );

  return lines.join('\n');
}

// ============================================================================
// Deterministic Healing Phase (Selector Self-Heal + Linked Rule Fixes)
// ============================================================================

async function recordBaselineBeforeEdit(
  worktreeReal: string,
  relPosixPath: string,
  baselineFileContents: Map<string, string | null>,
): Promise<void> {
  if (baselineFileContents.has(relPosixPath)) return;
  try {
    const resolved = await resolveSafePathInRepo(worktreeReal, relPosixPath, { mustExist: true });
    const text = await fs.readFile(resolved.absolutePath, 'utf8');
    baselineFileContents.set(resolved.relativePosixPath, text);
  } catch {
    baselineFileContents.set(relPosixPath, null);
  }
}

async function applyDeterministicSelectorProposalInWorktree(
  worktreeReal: string,
  proposal: SelfHealingProposal,
  baselineFileContents: Map<string, string | null>,
): Promise<string | null> {
  if (!proposal.specFilePath || proposal.confidence < HIGH_CONFIDENCE_SELECTOR_THRESHOLD) {
    return null;
  }

  const normPath = normalizePosixRelativePath(proposal.specFilePath);
  if (!normPath || hasForbiddenGitSegment(normPath)) return null;

  let resolved: Awaited<ReturnType<typeof resolveSafePathInRepo>>;
  try {
    resolved = await resolveSafePathInRepo(worktreeReal, normPath, { mustExist: true });
  } catch {
    return null;
  }

  await recordBaselineBeforeEdit(worktreeReal, resolved.relativePosixPath, baselineFileContents);

  // Strategy 1: Use official applySelfHealingProposal when proposal is fully auto-patchable
  if (proposal.canAutoPatch && proposal.specLine >= 1 && proposal.afterSpecLine.trim().length > 0) {
    try {
      const applied = await applySelfHealingProposal(worktreeReal, proposal);
      return normalizePosixRelativePath(applied.filePath);
    } catch {
      // Fall through to unambiguous literal selector replacement
    }
  }

  // Strategy 2: Safe unambiguous selector string replacement inside spec file
  if (
    proposal.originalSelector &&
    proposal.healedSelector &&
    proposal.originalSelector !== proposal.healedSelector
  ) {
    const content = await fs.readFile(resolved.absolutePath, 'utf8');
    const firstIdx = content.indexOf(proposal.originalSelector);
    if (firstIdx !== -1 && content.indexOf(proposal.originalSelector, firstIdx + 1) === -1) {
      const nextContent =
        content.slice(0, firstIdx) +
        proposal.healedSelector +
        content.slice(firstIdx + proposal.originalSelector.length);
      if (nextContent !== content) {
        await writeBufferAtomically(
          resolved.absolutePath,
          Buffer.from(nextContent, 'utf8'),
          resolved.fileMode,
        );
        return resolved.relativePosixPath;
      }
    }
  }

  return null;
}

function hasDeterministicSuggestion(finding: Finding): boolean {
  if (finding.githubSuggestion !== undefined) return true;
  if (typeof finding.suggestion === 'string' && /`{3,}[\s\S]+?`{3,}/.test(finding.suggestion)) {
    return true;
  }
  return false;
}

async function applyDeterministicFixesInWorktree(params: {
  run: ReviewRun;
  plan: PrTestPlan;
  verification: PrRuntimeVerificationRun;
  worktreeReal: string;
  baselineFileContents: Map<string, string | null>;
}): Promise<{
  changedFiles: string[];
  addressedFailedTestIds: Set<string>;
  notes: string[];
}> {
  const { run, plan, verification, worktreeReal, baselineFileContents } = params;
  const changedFiles = new Set<string>();
  const addressedFailedTestIds = new Set<string>();
  const notes: string[] = [];

  const testCaseById = new Map<string, PrTestCase>();
  for (const tc of plan.testCases ?? []) {
    testCaseById.set(tc.id, tc);
  }

  // 1. Apply high-confidence self-healing selector proposals
  for (const res of verification.results ?? []) {
    for (const proposal of res.healedSelectors ?? []) {
      const patchedFile = await applyDeterministicSelectorProposalInWorktree(
        worktreeReal,
        proposal,
        baselineFileContents,
      );
      if (patchedFile) {
        changedFiles.add(patchedFile);
        notes.push(
          `Self-healed selector "${proposal.originalSelector}" -> "${proposal.healedSelector}" in ${patchedFile}`,
        );
        if (res.status === 'failed' && res.rootCause?.layer === 'selector-drift') {
          addressedFailedTestIds.add(res.testCaseId);
        }
      }
    }
  }

  // 2. Apply deterministic finding patches directly linked to failed test cases
  const failedResults = (verification.results ?? []).filter((r) => r.status === 'failed');
  const linkedFindingIds = new Set<string>();
  const failedTestIdsByFinding = new Map<string, string[]>();

  for (const res of failedResults) {
    const tc = testCaseById.get(res.testCaseId);
    for (const fid of tc?.relatedFindingIds ?? []) {
      linkedFindingIds.add(fid);
      const list = failedTestIdsByFinding.get(fid) ?? [];
      list.push(res.testCaseId);
      failedTestIdsByFinding.set(fid, list);
    }
  }

  if (linkedFindingIds.size > 0 && (run.findings ?? []).length > 0) {
    const candidateFindings = run.findings
      .filter(
        (f) =>
          linkedFindingIds.has(f.id) &&
          f.decision !== 'dismissed' &&
          f.decision !== 'false-positive' &&
          hasDeterministicSuggestion(f),
      )
      .sort((a, b) => b.line - a.line);

    for (const finding of candidateFindings) {
      const normPath = normalizePosixRelativePath(finding.filePath);
      if (!normPath || hasForbiddenGitSegment(normPath)) continue;
      try {
        const resolved = await resolveSafePathInRepo(worktreeReal, normPath, { mustExist: true });
        await recordBaselineBeforeEdit(worktreeReal, resolved.relativePosixPath, baselineFileContents);
        const applied = await applyFindingFixToLocalFile({
          repoPath: worktreeReal,
          finding,
        });
        const patchedRel = normalizePosixRelativePath(applied.filePath);
        changedFiles.add(patchedRel);
        notes.push(`Applied deterministic finding fix "${finding.ruleId}" in ${patchedRel}`);
        for (const tid of failedTestIdsByFinding.get(finding.id) ?? []) {
          addressedFailedTestIds.add(tid);
        }
      } catch {
        // Leave for AI fixer if deterministic patch cannot be applied cleanly
      }
    }
  }

  return {
    changedFiles: Array.from(changedFiles),
    addressedFailedTestIds,
    notes,
  };
}

// ============================================================================
// AI Fixer Integration (Injected Deps or Claude/Codex Structured CLI)
// ============================================================================

async function requestAiVerificationPatches(params: {
  run: ReviewRun;
  prompt: string;
  worktreeReal: string;
  requestedProvider?: 'claude-cli' | 'codex-cli' | 'auto';
  deps?: VerificationHealLoopDeps;
}): Promise<{
  patches: AiVerificationFixPatch[];
  providerUsed?: 'claude-cli' | 'codex-cli';
  warning?: string;
}> {
  const { run, prompt, worktreeReal, requestedProvider, deps } = params;
  const providersToTry: Array<'claude-cli' | 'codex-cli'> =
    requestedProvider === 'claude-cli'
      ? ['claude-cli']
      : requestedProvider === 'codex-cli'
        ? ['codex-cli']
        : ['claude-cli', 'codex-cli'];

  if (deps?.runAiFix) {
    const selectedProvider = providersToTry[0];
    const patches = await deps.runAiFix(prompt, worktreeReal, selectedProvider);
    return {
      patches: Array.isArray(patches) ? patches : [],
      providerUsed: selectedProvider,
    };
  }

  const systemPrompt = [
    'You are PrismReview Closed-Loop Verification Auto-Healer operating inside an isolated Git worktree.',
    'Analyze the verification failure evidence and produce minimal, exact, type-safe file patches in JSON.',
    'Return full updated file contents for each modified repo-relative file path.',
    'Never modify files outside the repository, never touch .git/, and never introduce unrelated edits.',
  ].join(' ');

  let lastError: string | undefined;
  for (const provider of providersToTry) {
    try {
      const res =
        provider === 'claude-cli'
          ? await runClaudeStructured<AiStructuredPatchesPayload>({
              repoPath: worktreeReal,
              systemPrompt,
              userPrompt: prompt,
              schema: AI_VERIFICATION_PATCHES_SCHEMA,
              timeoutMs: AI_FIX_TIMEOUT_MS,
              model: run.claudeModel,
            })
          : await runCodexStructured<AiStructuredPatchesPayload>({
              repoPath: worktreeReal,
              systemPrompt,
              userPrompt: prompt,
              schema: AI_VERIFICATION_PATCHES_SCHEMA,
              timeoutMs: AI_FIX_TIMEOUT_MS,
              model: run.codexModel,
            });
      const patches = Array.isArray(res.data?.patches) ? res.data.patches : [];
      return {
        patches,
        providerUsed: provider,
      };
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  }

  return {
    patches: [],
    ...(lastError ? { warning: `AI fixer unavailable: ${lastError}` } : {}),
  };
}

// ============================================================================
// Compiler Sanity Check inside Worktree
// ============================================================================

async function runWorktreeCompilerSanityCheck(
  repoReal: string,
  worktreeReal: string,
  worktreeRun: ReviewRun,
): Promise<{ tscPassed: boolean; detail: string }> {
  let nodeModulesSymlinkPath: string | null = null;
  try {
    const repoNodeModules = path.join(repoReal, 'node_modules');
    const wtNodeModules = path.join(worktreeReal, 'node_modules');
    const repoNmStat = await fs.stat(repoNodeModules).catch(() => null);
    const wtNmStat = await fs.lstat(wtNodeModules).catch(() => null);
    if (repoNmStat?.isDirectory() && !wtNmStat) {
      await fs
        .symlink(repoNodeModules, wtNodeModules, process.platform === 'win32' ? 'junction' : 'dir')
        .then(() => {
          nodeModulesSymlinkPath = wtNodeModules;
        })
        .catch(() => {});
    }

    const check = await runCompilerCheck(worktreeReal, cloneUnits(worktreeRun.units));
    if (!check.ran) {
      return {
        tscPassed: true,
        detail: check.error ? `tsc skipped (${check.error})` : 'no tsconfig (non-TS repo tolerated)',
      };
    }
    return {
      tscPassed: check.totalErrors === 0,
      detail:
        check.totalErrors === 0
          ? `${check.tool} passed (0 errors)`
          : `${check.tool} reported ${check.totalErrors} error(s)`,
    };
  } catch (err) {
    return {
      tscPassed: true,
      detail: `tsc skipped (${err instanceof Error ? err.message : String(err)})`,
    };
  } finally {
    if (nodeModulesSymlinkPath) {
      await fs.unlink(nodeModulesSymlinkPath).catch(() => {});
    }
  }
}

// ============================================================================
// Patch & Snapshot Capture from Isolated Worktree
// ============================================================================

async function captureWorktreePatches(params: {
  workspace: IsolatedWorkspaceHandle;
  touchedFiles: Set<string>;
  baselineFileContents: Map<string, string | null>;
  fileFixedIds: Map<string, Set<string>>;
}): Promise<{
  filePatches: HealerFilePatch[];
  fileSnapshots: Map<string, CapturedFileSnapshot>;
}> {
  const { workspace, touchedFiles, baselineFileContents, fileFixedIds } = params;
  const candidateRelPaths = new Set<string>(touchedFiles);

  if (workspace.mode === 'git-worktree') {
    try {
      const nameOnlyRes = await execGit(workspace.worktreeReal, [
        '-c',
        'core.quotepath=false',
        'diff',
        '--name-only',
        '-z',
      ]);
      for (const raw of nameOnlyRes.stdout.split('\0')) {
        const norm = normalizePosixRelativePath(raw);
        if (norm && !hasForbiddenGitSegment(norm)) {
          candidateRelPaths.add(norm);
        }
      }
    } catch {
      // Fall back to tracked touchedFiles
    }
  }

  const filePatches: HealerFilePatch[] = [];
  const fileSnapshots = new Map<string, CapturedFileSnapshot>();

  for (const relPath of Array.from(candidateRelPaths).sort()) {
    if (!relPath || hasForbiddenGitSegment(relPath) || relPath === 'node_modules') {
      continue;
    }
    let resolved: Awaited<ReturnType<typeof resolveSafePathInRepo>>;
    try {
      resolved = await resolveSafePathInRepo(workspace.worktreeReal, relPath, { mustExist: true });
    } catch {
      continue;
    }

    const afterBuffer = await fs.readFile(resolved.absolutePath);
    const afterText = afterBuffer.toString('utf8');

    let unifiedDiff = '';
    if (workspace.mode === 'git-worktree') {
      try {
        const diffRes = await execGit(workspace.worktreeReal, [
          '-c',
          'core.quotepath=false',
          'diff',
          '--no-color',
          '--',
          resolved.relativePosixPath,
        ]);
        unifiedDiff = diffRes.stdout;
      } catch {
        unifiedDiff = '';
      }
    }

    if (!unifiedDiff) {
      const beforeText = baselineFileContents.has(resolved.relativePosixPath)
        ? (baselineFileContents.get(resolved.relativePosixPath) ?? null)
        : null;
      if (beforeText === afterText) {
        continue;
      }
      unifiedDiff = buildUnifiedDiffFallback(resolved.relativePosixPath, beforeText, afterText);
    }

    const { additions, deletions } = countDiffLineStats(unifiedDiff);
    if (additions === 0 && deletions === 0 && !unifiedDiff.trim()) {
      continue;
    }

    fileSnapshots.set(resolved.relativePosixPath, {
      relativePosixPath: resolved.relativePosixPath,
      afterBuffer,
      fileMode: resolved.fileMode,
    });

    filePatches.push({
      filePath: resolved.relativePosixPath,
      additions,
      deletions,
      unifiedDiff,
      fixedFindingIds: Array.from(fileFixedIds.get(resolved.relativePosixPath) ?? []),
    });
  }

  return { filePatches, fileSnapshots };
}

// ============================================================================
// Public API: Closed-Loop Verification Auto-Heal Engine
// ============================================================================

export async function runVerificationHealLoop(
  run: ReviewRun,
  req: VerificationHealLoopRequest,
  deps?: VerificationHealLoopDeps,
): Promise<VerificationHealLoopResult> {
  const loopId = `vheal-${crypto.randomBytes(6).toString('hex')}`;
  const startedMs = Date.now();
  const startedAt = new Date(startedMs).toISOString();
  const maxIterations = Math.min(3, Math.max(1, Math.floor(req.maxIterations ?? 2)));

  const verifyRequest: RunPrVerificationRequest = {
    ...(req.baseUrl ? { baseUrl: req.baseUrl } : {}),
    enableSelfHealing: true,
    ...(req.authProfileId ? { authProfileId: req.authProfileId } : {}),
    ...(req.prdMarkdown ? { prdMarkdown: req.prdMarkdown } : {}),
    ...(req.includeBackendApi !== undefined ? { includeBackendApi: req.includeBackendApi } : {}),
    ...(req.apiBaseUrl ? { apiBaseUrl: req.apiBaseUrl } : {}),
    ...(req.bearerToken ? { bearerToken: req.bearerToken } : {}),
  };

  const runVerifyFn = deps?.runVerify ?? runPrRuntimeVerification;

  let workspace: IsolatedWorkspaceHandle | null = null;
  let baselinePassRate = 0;
  let baselineVerification: PrRuntimeVerificationRun | undefined;
  let currentVerification: PrRuntimeVerificationRun | undefined;
  const iterations: VerificationHealIteration[] = [];
  let filePatches: HealerFilePatch[] = [];
  let fileSnapshots = new Map<string, CapturedFileSnapshot>();

  try {
    // Step 1: Generate test plan and run baseline verification
    const plan = deps?.generatePlan
      ? await deps.generatePlan(run, req.baseUrl, req.prdMarkdown)
      : generatePrTestPlan(run, { baseUrl: req.baseUrl });

    baselineVerification = await runVerifyFn(run, plan, verifyRequest);
    currentVerification = baselineVerification;
    baselinePassRate = computePassRate(baselineVerification);

    if (baselineVerification.status === 'error' && baselineVerification.totals.total === 0) {
      return {
        id: loopId,
        runId: run.id,
        status: 'failed',
        startedAt,
        completedAt: new Date().toISOString(),
        durationMs: Math.max(0, Date.now() - startedMs),
        baselinePassRate: 0,
        finalPassRate: 0,
        iterations: [],
        filePatches: [],
        finalVerification: baselineVerification,
        summary: `Baseline verification errored: ${baselineVerification.error ?? 'unknown error'}`,
        error: baselineVerification.error ?? 'Baseline verification errored.',
      };
    }

    const baselineFailedIds = getFailedTestIds(baselineVerification);

    // Step 2: Short-circuit immediately when baseline already passes 100%
    if (baselineFailedIds.length === 0) {
      return {
        id: loopId,
        runId: run.id,
        status: 'converged',
        startedAt,
        completedAt: new Date().toISOString(),
        durationMs: Math.max(0, Date.now() - startedMs),
        baselinePassRate: 100,
        finalPassRate: 100,
        iterations: [],
        filePatches: [],
        finalVerification: baselineVerification,
        summary: 'Baseline verification already passed 100% (0 failed cases). No healing required.',
      };
    }

    // Step 3: Create isolated git worktree (or temp copy fallback for non-git / commitless repos)
    workspace = await createIsolatedWorkspace(run.repoPath);

    const touchedFiles = new Set<string>();
    const baselineFileContents = new Map<string, string | null>();
    const fileFixedIds = new Map<string, Set<string>>();

    // Step 4: Execute closed-loop verification & healing iterations inside isolated worktree
    for (let iteration = 1; iteration <= maxIterations; iteration++) {
      const iterStartedAt = new Date().toISOString();
      const failedBeforeIds = getFailedTestIds(currentVerification);
      const failedBefore = failedBeforeIds.length;
      if (failedBefore === 0) break;

      const iterChangedFiles = new Set<string>();
      const iterNotes: string[] = [];

      // 4a. Build compressed diagnostic evidence bundle
      const evidenceBundle = await buildDiagnosticEvidenceBundle({
        run,
        plan,
        verification: currentVerification,
        worktreeReal: workspace.worktreeReal,
        iteration,
      });

      // 4b. Apply deterministic self-healing selector & finding rule patches first
      const detResult = await applyDeterministicFixesInWorktree({
        run,
        plan,
        verification: currentVerification,
        worktreeReal: workspace.worktreeReal,
        baselineFileContents,
      });
      for (const f of detResult.changedFiles) {
        iterChangedFiles.add(f);
        touchedFiles.add(f);
      }
      iterNotes.push(...detResult.notes);

      // 4c. Invoke AI fixer if unaddressed failures remain
      const unaddressedFailures = failedBeforeIds.filter(
        (id) => !detResult.addressedFailedTestIds.has(id),
      );
      if (unaddressedFailures.length > 0) {
        const aiResult = await requestAiVerificationPatches({
          run,
          prompt: evidenceBundle,
          worktreeReal: workspace.worktreeReal,
          requestedProvider: req.provider ?? 'auto',
          deps,
        });

        if (aiResult.warning) {
          iterNotes.push(aiResult.warning);
        }

        for (const patch of aiResult.patches) {
          if (
            !patch ||
            typeof patch.filePath !== 'string' ||
            typeof patch.content !== 'string'
          ) {
            continue;
          }
          try {
            const resolved = await resolveSafePathInRepo(workspace.worktreeReal, patch.filePath, {
              mustExist: false,
            });
            await recordBaselineBeforeEdit(
              workspace.worktreeReal,
              resolved.relativePosixPath,
              baselineFileContents,
            );
            const currentDisk = resolved.exists
              ? await fs.readFile(resolved.absolutePath, 'utf8')
              : null;
            if (currentDisk === patch.content) continue;

            await writeBufferAtomically(
              resolved.absolutePath,
              Buffer.from(patch.content, 'utf8'),
              resolved.fileMode,
            );
            iterChangedFiles.add(resolved.relativePosixPath);
            touchedFiles.add(resolved.relativePosixPath);
            if (patch.explanation?.trim()) {
              iterNotes.push(`${resolved.relativePosixPath}: ${patch.explanation.trim()}`);
            }
          } catch (pathErr) {
            iterNotes.push(
              `Skipped unsafe patch path "${patch.filePath}": ${pathErr instanceof Error ? pathErr.message : String(pathErr)}`,
            );
          }
        }
      }

      // Stop early if no files were modified in this iteration
      if (iterChangedFiles.size === 0) {
        iterations.push({
          iteration,
          startedAt: iterStartedAt,
          completedAt: new Date().toISOString(),
          failedBefore,
          failedAfter: failedBefore,
          tscPassed: true,
          fixedTestIds: [],
          remainingTestIds: failedBeforeIds,
          changedFiles: [],
          summary:
            iterNotes.length > 0
              ? `Iteration ${iteration}: no files changed (${iterNotes.join('; ')}). Stopping.`
              : `Iteration ${iteration}: no patches produced. Stopping.`,
        });
        break;
      }

      // 4d. Run compiler sanity check + re-verify inside isolated worktree
      const worktreeRun = await buildWorktreeRunView(run, workspace.worktreeReal);
      const tscCheck = await runWorktreeCompilerSanityCheck(
        workspace.repoReal,
        workspace.worktreeReal,
        worktreeRun,
      );

      const nextVerification = await runVerifyFn(worktreeRun, plan, verifyRequest);
      const failedAfterIds = getFailedTestIds(nextVerification);
      const failedAfterSet = new Set(failedAfterIds);
      const fixedTestIds = failedBeforeIds.filter((id) => !failedAfterSet.has(id));
      const changedFilesList = Array.from(iterChangedFiles).sort();

      for (const relPath of changedFilesList) {
        let fixedSet = fileFixedIds.get(relPath);
        if (!fixedSet) {
          fixedSet = new Set<string>();
          fileFixedIds.set(relPath, fixedSet);
        }
        for (const tid of fixedTestIds) {
          fixedSet.add(tid);
        }
      }

      currentVerification = nextVerification;

      iterations.push({
        iteration,
        startedAt: iterStartedAt,
        completedAt: new Date().toISOString(),
        failedBefore,
        failedAfter: failedAfterIds.length,
        tscPassed: tscCheck.tscPassed,
        fixedTestIds,
        remainingTestIds: failedAfterIds,
        changedFiles: changedFilesList,
        summary: `Iteration ${iteration}: ${failedBefore} -> ${failedAfterIds.length} failed (${fixedTestIds.length} fixed), ${changedFilesList.length} file(s) patched, ${tscCheck.detail}.`,
      });

      // Stop early as soon as all failures converge to 0
      if (failedAfterIds.length === 0) {
        break;
      }
    }

    // Step 5: Capture unified diffs & file snapshots before cleanup
    const captured = await captureWorktreePatches({
      workspace,
      touchedFiles,
      baselineFileContents,
      fileFixedIds,
    });
    filePatches = captured.filePatches;
    fileSnapshots = captured.fileSnapshots;

    if (fileSnapshots.size > 0) {
      storeLoopSnapshots({
        loopId,
        runId: run.id,
        repoPath: workspace.repoReal,
        createdAt: new Date().toISOString(),
        applied: false,
        fileSnapshots,
      });
    }

    const finalPassRate = computePassRate(currentVerification);
    const finalFailedIds = getFailedTestIds(currentVerification);

    let status: VerificationHealLoopResult['status'];
    if (finalFailedIds.length === 0 && currentVerification.status !== 'error') {
      status = 'converged';
    } else if (
      finalPassRate > baselinePassRate ||
      finalFailedIds.length < baselineFailedIds.length
    ) {
      status = 'improved';
    } else {
      status = 'no-change';
    }

    const summary =
      status === 'converged'
        ? `Converged to 100% pass rate (baseline ${baselinePassRate}% -> 100%) in ${iterations.length} iteration(s) across ${filePatches.length} patched file(s).`
        : status === 'improved'
          ? `Improved pass rate from ${baselinePassRate}% to ${finalPassRate}% (${finalFailedIds.length} failure(s) remaining) across ${filePatches.length} patched file(s).`
          : `No convergence achieved (pass rate stayed at ${finalPassRate}%, ${finalFailedIds.length} failure(s) remaining).`;

    return {
      id: loopId,
      runId: run.id,
      status,
      startedAt,
      completedAt: new Date().toISOString(),
      durationMs: Math.max(0, Date.now() - startedMs),
      baselinePassRate,
      finalPassRate,
      iterations,
      filePatches,
      finalVerification: currentVerification,
      summary,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const finalPassRate = currentVerification ? computePassRate(currentVerification) : baselinePassRate;
    return {
      id: loopId,
      runId: run.id,
      status: 'failed',
      startedAt,
      completedAt: new Date().toISOString(),
      durationMs: Math.max(0, Date.now() - startedMs),
      baselinePassRate,
      finalPassRate,
      iterations,
      filePatches,
      ...(currentVerification ? { finalVerification: currentVerification } : {}),
      summary: `Verification heal loop failed: ${message}`,
      error: message,
    };
  } finally {
    // GUARANTEED cleanup of temporary git worktree / isolated copy
    await cleanupIsolatedWorkspace(workspace);
  }
}

// ============================================================================
// Public API: Atomic Apply of Verified Patches with Disk Backups
// ============================================================================

export async function applyVerificationHealLoopPatches(
  loopId: string,
): Promise<{ appliedFiles: string[]; backupId: string }> {
  if (typeof loopId !== 'string' || loopId.trim().length === 0) {
    throw new Error('loopId is required to apply verification heal patches.');
  }

  const stored = verificationHealLoopStore.get(loopId);
  if (!stored) {
    throw new Error(`Verification heal loop "${loopId}" not found or has been evicted.`);
  }
  if (stored.applied) {
    throw new Error(`Verification heal loop "${loopId}" patches were already applied.`);
  }
  if (stored.fileSnapshots.size === 0) {
    throw new Error(`Verification heal loop "${loopId}" has no patches to apply.`);
  }

  const repoReal = await fs.realpath(stored.repoPath);

  interface BackupPlanEntry {
    relativePosixPath: string;
    absolutePath: string;
    existedBefore: boolean;
    beforeBuffer: Buffer | null;
    afterBuffer: Buffer;
    fileMode: number;
  }

  // Pass 1: Validate every path stays inside repoReal and capture exact original bytes
  const planEntries: BackupPlanEntry[] = [];
  for (const snapshot of stored.fileSnapshots.values()) {
    const resolved = await resolveSafePathInRepo(repoReal, snapshot.relativePosixPath, {
      mustExist: false,
    });
    const beforeBuffer = resolved.exists ? await fs.readFile(resolved.absolutePath) : null;
    planEntries.push({
      relativePosixPath: resolved.relativePosixPath,
      absolutePath: resolved.absolutePath,
      existedBefore: resolved.exists,
      beforeBuffer,
      afterBuffer: snapshot.afterBuffer,
      fileMode: resolved.exists ? resolved.fileMode : snapshot.fileMode,
    });
  }

  // Write persistent backups to ~/.prism-review/heal-backups/<backupId>/
  const backupId = `vheal-bak-${crypto.randomUUID()}`;
  const backupRoot = path.join(os.homedir(), '.prism-review', 'heal-backups', backupId);
  const backupFilesDir = path.join(backupRoot, 'files');
  await fs.mkdir(backupFilesDir, { recursive: true });

  const manifestFiles: Array<{
    relativePosixPath: string;
    existedBefore: boolean;
    fileMode: number;
    backupFile?: string;
  }> = [];

  for (const entry of planEntries) {
    if (entry.existedBefore && entry.beforeBuffer !== null) {
      const backupTarget = path.join(backupFilesDir, ...entry.relativePosixPath.split('/'));
      await writeBufferAtomically(backupTarget, entry.beforeBuffer, 0o600);
      manifestFiles.push({
        relativePosixPath: entry.relativePosixPath,
        existedBefore: true,
        fileMode: entry.fileMode,
        backupFile: path.relative(backupRoot, backupTarget).split(path.sep).join('/'),
      });
    } else {
      manifestFiles.push({
        relativePosixPath: entry.relativePosixPath,
        existedBefore: false,
        fileMode: entry.fileMode,
      });
    }
  }

  const manifest = {
    backupId,
    loopId: stored.loopId,
    runId: stored.runId,
    repoPath: repoReal,
    createdAt: new Date().toISOString(),
    files: manifestFiles,
  };
  await writeBufferAtomically(
    path.join(backupRoot, 'manifest.json'),
    Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8'),
    0o600,
  );

  // Pass 2: Atomically write all verified patches to the real repo with rollback on failure
  const writtenEntries: BackupPlanEntry[] = [];
  try {
    for (const entry of planEntries) {
      await writeBufferAtomically(entry.absolutePath, entry.afterBuffer, entry.fileMode);
      writtenEntries.push(entry);
    }
  } catch (writeErr) {
    for (const entry of writtenEntries.reverse()) {
      if (entry.existedBefore && entry.beforeBuffer !== null) {
        await writeBufferAtomically(entry.absolutePath, entry.beforeBuffer, entry.fileMode).catch(
          () => {},
        );
      } else {
        await fs.unlink(entry.absolutePath).catch(() => {});
      }
    }
    throw writeErr;
  }

  stored.applied = true;

  return {
    appliedFiles: planEntries.map((e) => e.relativePosixPath),
    backupId,
  };
}
