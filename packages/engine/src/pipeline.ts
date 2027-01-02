import { conditionTest } from './analyzer/condition-test.js';
import { calibrate, critiqueFocus } from './ai/critique.js';
import { reviewChanges, withNullableOrigins, type FlowDiagnostic } from './analyzer/change-evidence.js';
import { ruleProgram } from './analyzer/compiler-check.js';
import { execFile as execFileCb } from 'node:child_process';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type ts from 'typescript';
import type {
  AiTokenUsage,
  AngularUnit,
  BatchCheckpoint,
  ConsistencyMetric,
  DuplicateMatch,
  FeatureCluster,
  Finding,
  FindingCategory,
  FindingDecision,
  FindingSeverity,
  GitHubReviewComment,
  ParsedFileDiff,
  PrSummary,
  RepoDNA,
  ReviewRule,
  ReviewRun,
  ReviewRunSummary,
  ScanProgressEvent,
  StackEntry,
  StartReviewRequest,
  TeamMemoryProfile,
  UnitAiReviewRequest,
  UnitAiReviewResponse
} from '@prism/shared';
import {
  analyzeConsistencyDrift,
  analyzeSemanticDiff,
  assignReadingOrder,
  buildArchitectureGraph,
  computeBlastRadius,
  detectDuplicateAssets,
  groupIntoAngularUnits,
  runAngularAstRules,
  runAstGrepRules,
  runCompilerCheck,
  runHygieneAnalysis,
  scanRepoDNA
} from './analyzer/index.js';
import { gateFindings, type GateResult } from './analyzer/finding-gate.js';
import { runFullStackAstRules } from './analyzer/fullstack-rules.js';
import { runLanguageRules, type LanguageRulesResult } from './analyzer/language-rules.js';
import { attachProjects, detectProjects, scopeRules } from './analyzer/project-profile.js';
import { buildStaticCoverage } from './analyzer/static-coverage.js';
import { createRepoReader, type RepoReader } from './git/repo-reader.js';
import { reviewPlacement } from './analyzer/placement.js';
import { listRepeats, settleConsistency } from './analyzer/consistency-gate.js';
import { findCodeCopies, judgeHelperNamesByBody, withoutRepeatedCopies } from './analyzer/code-copies.js';
import {
  buildReviewBatches,
  deduplicateFindings,
  estimateUnitsAiCost,
  runAiBatches,
  type AiReviewBatch
} from './ai/batch-reviewer.js';
import { createEmptyAiUsage, mergeAiUsage, resolveReviewModels } from './ai/pricing.js';
import { buildProofCalls, readProof, type ProofOutcome } from './ai/proof.js';
import * as gitModule from './git/index.js';
import {
  fetchGitHubPrComments,
  fetchPrDiff,
  fetchWorkingTreeDiff,
  getChangeDescription,
  getChangedFilesBetween,
  getHeadCommitSha,
  getRepoName,
  parseUnifiedDiff
} from './git/index.js';
import {
  applySuppressions,
  loadEffectiveRules,
  loadSuppressions,
  stripInlineIgnoredFindings
} from './rules/loader.js';
import { loadGuidelinesForChange } from './rules/repo-guidelines.js';
import { computeHealthScore, type PrismDatabase } from './storage/db.js';

const execFileAsync = promisify(execFileCb);

const DNA_CACHE_TTL_MS = 30 * 60 * 1000;
const PROGRESS_HISTORY_TTL_MS = 5 * 60 * 1000;
const MAX_TRACKED_DELETED_RUNS = 500;

function expandHomeDir(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed === '~') return os.homedir();
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return trimmed;
}

function countVisibleFindings(findings: Finding[]): number {
  let count = 0;
  for (const f of findings) {
    if (f.shadow !== true) count++;
  }
  return count;
}

interface GitHubPrCommentsSyncResult {
  comments?: GitHubReviewComment[];
  synced: boolean;
  error?: string;
}

async function syncGitHubPrComments(
  repoPath: string,
  prNumber: number
): Promise<GitHubPrCommentsSyncResult> {
  const mod = gitModule as unknown as {
    fetchGitHubPrCommentsWithStatus?: (
      repoPath: string,
      prNumber: number
    ) => Promise<{ comments: GitHubReviewComment[]; synced: boolean; error?: string }>;
  };

  if (typeof mod.fetchGitHubPrCommentsWithStatus === 'function') {
    try {
      const res = await mod.fetchGitHubPrCommentsWithStatus(repoPath, prNumber);
      return {
        comments: res.synced ? res.comments : undefined,
        synced: Boolean(res.synced),
        error: res.error
      };
    } catch (err) {
      return {
        synced: false,
        error: err instanceof Error ? err.message : String(err)
      };
    }
  }

  try {
    const comments = await fetchGitHubPrComments(repoPath, prNumber);
    if (!Array.isArray(comments)) {
      return {
        synced: false,
        error: 'GitHub PR comments fetch returned an invalid payload.'
      };
    }
    // `fetchGitHubPrComments` currently catches `gh` errors and returns `[]`.
    // Verify `gh` auth when 0 comments come back so Merge Gate never shows false-green "0 thread mở"
    // when `gh` is missing or unauthenticated.
    if (comments.length === 0) {
      try {
        await execFileAsync('gh', ['auth', 'status'], {
          cwd: repoPath,
          timeout: 4000,
          windowsHide: true
        });
      } catch (authErr) {
        const msg =
          authErr instanceof Error ? authErr.message : 'GitHub CLI (gh) authentication unavailable';
        return {
          synced: false,
          error: `Không thể đồng bộ review thread GitHub (${msg.slice(0, 180)})`
        };
      }
    }
    return { comments, synced: true };
  } catch (err) {
    return {
      synced: false,
      error: err instanceof Error ? err.message : String(err)
    };
  }
}

class PipelineStatusError extends Error {
  public readonly statusCode: number;
  constructor(statusCode: number, message: string) {
    super(message);
    this.name = 'PipelineStatusError';
    this.statusCode = statusCode;
  }
}

function emptySummary(): ReviewRunSummary {
  return {
    totalFiles: 0,
    noiseFilesCollapsed: 0,
    logicalUnits: 0,
    highRiskUnits: 0,
    totalAdditions: 0,
    totalDeletions: 0,
    healthScore: 100,
    countsByCategory: {
      duplicate: 0,
      structure: 0,
      consistency: 0,
      ast: 0,
      'ai-logic': 0,
      security: 0
    },
    countsBySeverity: {
      critical: 0,
      high: 0,
      medium: 0,
      low: 0,
      info: 0
    },
    countsByDecision: {
      pending: 0,
      accepted: 0,
      dismissed: 0,
      'false-positive': 0
    }
  };
}

export function attachFindingCountsAndSummary(
  files: ParsedFileDiff[],
  units: AngularUnit[],
  clusters: FeatureCluster[],
  findings: Finding[],
  _consistencyMetrics: ConsistencyMetric[]
): ReviewRunSummary {
  // Reset and attach findingCounts onto every AngularUnit
  const unitCounts = new Map<
    string,
    { duplicate: number; structure: number; consistency: number; ast: number; ai: number; total: number }
  >();
  for (const unit of units) {
    unitCounts.set(unit.id, {
      duplicate: 0,
      structure: 0,
      consistency: 0,
      ast: 0,
      ai: 0,
      total: 0
    });
  }

  const countsByCategory: Record<FindingCategory, number> = {
    duplicate: 0,
    structure: 0,
    consistency: 0,
    ast: 0,
    'ai-logic': 0,
    security: 0
  };
  const countsBySeverity: Record<FindingSeverity, number> = {
    critical: 0,
    high: 0,
    medium: 0,
    low: 0,
    info: 0
  };
  const countsByDecision: Record<FindingDecision, number> = {
    pending: 0,
    accepted: 0,
    dismissed: 0,
    'false-positive': 0
  };

  for (const f of findings) {
    if (f.shadow === true) continue;
    countsByCategory[f.category] = (countsByCategory[f.category] ?? 0) + 1;
    countsBySeverity[f.severity] = (countsBySeverity[f.severity] ?? 0) + 1;
    countsByDecision[f.decision] = (countsByDecision[f.decision] ?? 0) + 1;

    const uc = unitCounts.get(f.unitId);
    if (uc) {
      uc.total++;
      if (f.category === 'duplicate') uc.duplicate++;
      else if (f.category === 'structure') uc.structure++;
      else if (f.category === 'consistency') uc.consistency++;
      else if (f.category === 'ast') uc.ast++;
      else uc.ai++;
    }
  }

  for (const unit of units) {
    unit.findingCounts = unitCounts.get(unit.id) ?? {
      duplicate: 0,
      structure: 0,
      consistency: 0,
      ast: 0,
      ai: 0,
      total: 0
    };
  }

  for (const cluster of clusters) {
    let clusterFindings = 0;
    for (const uid of cluster.unitIds) {
      clusterFindings += unitCounts.get(uid)?.total ?? 0;
    }
    cluster.findingCount = clusterFindings;
  }

  // Count ONLY reviewable non-noise units for logicalUnits & healthScore normalization
  const reviewableUnits = units.filter((u) => u.riskTier !== 'noise').length;
  const healthScore = computeHealthScore(findings, reviewableUnits);

  const totalAdditions = files.reduce((sum, f) => sum + f.additions, 0);
  const totalDeletions = files.reduce((sum, f) => sum + f.deletions, 0);

  return {
    totalFiles: files.length,
    noiseFilesCollapsed: files.filter((f) => f.isNoise).length,
    logicalUnits: reviewableUnits,
    highRiskUnits: units.filter((u) => u.riskTier === 'critical' || u.riskTier === 'high').length,
    totalAdditions,
    totalDeletions,
    healthScore,
    countsByCategory,
    countsBySeverity,
    countsByDecision
  };
}

function findingFingerprint(f: Finding): string {
  return `${f.filePath}::${f.ruleId}::${(f.title || '').slice(0, 60)}`;
}

function applyIncrementalDelta(
  findings: Finding[],
  previousRun: ReviewRun | null
): {
  findings: Finding[];
  previousRunId?: string;
  deltaSummary?: ReviewRun['deltaSummary'];
} {
  if (!previousRun) {
    return { findings };
  }

  const prevAutomated = previousRun.findings.filter((f) => f.source !== 'human');
  const prevCounts = new Map<string, number>();

  // Track prior dismissed / false-positive entries by exact line and by fingerprint budget
  const exactDismissed = new Map<string, FindingDecision>();
  const fpDismissedPool = new Map<string, FindingDecision[]>();

  for (const pf of prevAutomated) {
    const fp = findingFingerprint(pf);
    // Exclude shadow & false-positive findings from prevCounts so suppressed false positives
    // are never falsely counted as "fixed" on re-scan
    if (pf.shadow !== true && pf.decision !== 'false-positive') {
      prevCounts.set(fp, (prevCounts.get(fp) ?? 0) + 1);
    }

    if (pf.decision === 'dismissed' || pf.decision === 'false-positive') {
      exactDismissed.set(`${fp}::${pf.line}`, pf.decision);
      let pool = fpDismissedPool.get(fp);
      if (!pool) {
        pool = [];
        fpDismissedPool.set(fp, pool);
      }
      pool.push(pf.decision);
    }
  }

  // First pass: exact-line matches consume from fingerprint pool
  const exactMatchedIdx = new Map<number, FindingDecision>();
  for (let i = 0; i < findings.length; i++) {
    const f = findings[i];
    if (f.source === 'human' || f.decision !== 'pending') continue;
    const fp = findingFingerprint(f);
    const exactKey = `${fp}::${f.line}`;
    const exactDec = exactDismissed.get(exactKey);
    const pool = fpDismissedPool.get(fp);
    if (exactDec && pool && pool.length > 0) {
      const idxInPool = pool.indexOf(exactDec);
      if (idxInPool >= 0) {
        pool.splice(idxInPool, 1);
      } else {
        pool.shift();
      }
      exactMatchedIdx.set(i, exactDec);
    }
  }

  // Second pass: apply exact matches + remaining fingerprint matches (handles shifted lines)
  let carriedOverDismissed = 0;
  const curCounts = new Map<string, number>();
  const updatedFindings = findings.map((f, idx) => {
    if (f.source !== 'human' && f.shadow !== true) {
      const fp = findingFingerprint(f);
      curCounts.set(fp, (curCounts.get(fp) ?? 0) + 1);
    }

    if (f.source === 'human' || f.decision !== 'pending') {
      return f;
    }

    const exactDec = exactMatchedIdx.get(idx);
    if (exactDec) {
      carriedOverDismissed++;
      return { ...f, decision: exactDec };
    }

    const fp = findingFingerprint(f);
    const pool = fpDismissedPool.get(fp);
    if (pool && pool.length > 0) {
      const carriedDec = pool.shift()!;
      carriedOverDismissed++;
      return { ...f, decision: carriedDec };
    }

    return f;
  });

  let fixed = 0;
  let persisted = 0;
  let added = 0;

  const allFingerprints = new Set<string>([...prevCounts.keys(), ...curCounts.keys()]);
  for (const fp of allFingerprints) {
    const prevN = prevCounts.get(fp) ?? 0;
    const curN = curCounts.get(fp) ?? 0;
    persisted += Math.min(prevN, curN);
    if (prevN > curN) fixed += prevN - curN;
    if (curN > prevN) added += curN - prevN;
  }

  return {
    findings: updatedFindings,
    previousRunId: previousRun.id,
    deltaSummary: {
      fixed,
      persisted,
      added,
      carriedOverDismissed
    }
  };
}

function stripNewContentFromRun(run: ReviewRun): ReviewRun {
  if (!run.units || run.units.length === 0) return run;
  return {
    ...run,
    units: run.units.map((unit) => ({
      ...unit,
      files: unit.files.map((file) => {
        if (file.newContent === undefined) return file;
        const { newContent: _omit, ...rest } = file;
        return rest;
      })
    }))
  };
}

function isRuleEnabled(ruleId: string, rules: ReviewRule[]): boolean {
  const found = rules.find((r) => r.id === ruleId);
  return found ? found.enabled : true;
}

function applyRuleOverrides(finding: Finding, rules: ReviewRule[]): Finding {
  const rule = rules.find((r) => r.id === finding.ruleId);
  if (!rule) return finding;
  const nextShadow = rule.mode === 'shadow' ? true : finding.shadow;
  // Never downgrade critical Full-Stack API Contract Drift findings (e.g. broken HTTP method /
  // missing endpoint / API version mismatch) to the built-in rule's default 'high' severity.
  const nextSeverity =
    finding.ruleId === 'fullstack-api-contract-drift' &&
    finding.severity === 'critical' &&
    rule.severity === 'high'
      ? 'critical'
      : (rule.severity ?? finding.severity);
  if (nextShadow === finding.shadow && nextSeverity === finding.severity) {
    return finding;
  }
  return {
    ...finding,
    severity: nextSeverity,
    ...(nextShadow ? { shadow: true } : {})
  };
}

function hasHydratedFileContents(run: ReviewRun): boolean {
  for (const unit of run.units) {
    for (const file of unit.files) {
      if (typeof file.newContent === 'string' && file.newContent.length > 0) {
        return true;
      }
    }
  }
  return false;
}

function buildArchitectureGraphSafe(run: ReviewRun): ReviewRun['architectureGraph'] {
  // Never overwrite a valid stored architectureGraph using a stripped run whose `newContent` is missing
  if (run.architectureGraph && !hasHydratedFileContents(run)) {
    return run.architectureGraph;
  }
  try {
    return buildArchitectureGraph(run);
  } catch {
    return run.architectureGraph;
  }
}

async function hydrateFilesForInlineIgnore(
  repoPath: string,
  files: ParsedFileDiff[]
): Promise<Map<string, ParsedFileDiff>> {
  const result = new Map<string, ParsedFileDiff>();
  let repoReal: string | null = null;
  try {
    repoReal = await fs.realpath(repoPath);
  } catch {
    repoReal = null;
  }

  for (const f of files) {
    if (f.newContent !== undefined || f.isBinary || f.status === 'deleted' || !repoReal) {
      result.set(f.path, f);
      continue;
    }
    try {
      const candidate = path.resolve(repoReal, f.path);
      const rel = path.relative(repoReal, candidate);
      if (rel === '' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
        result.set(f.path, f);
        continue;
      }
      const realTarget = await fs.realpath(candidate);
      const realRel = path.relative(repoReal, realTarget);
      if (
        realRel === '' ||
        realRel === '..' ||
        realRel.startsWith(`..${path.sep}`) ||
        path.isAbsolute(realRel)
      ) {
        result.set(f.path, f);
        continue;
      }
      const stat = await fs.stat(realTarget);
      if (stat.isFile() && stat.size <= 2 * 1024 * 1024) {
        const content = await fs.readFile(realTarget, 'utf8');
        result.set(f.path, { ...f, newContent: content });
        continue;
      }
    } catch {
      // Fall back to hunk-only file entry
    }
    result.set(f.path, f);
  }

  return result;
}

export class ReviewPipelineManager extends EventEmitter {
  private readonly db: PrismDatabase;
  private readonly activeControllers = new Map<string, AbortController>();
  private readonly progressHistory = new Map<string, ScanProgressEvent[]>();
  private readonly progressCleanupTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly deletedRunIds = new Set<string>();
  private readonly inFlightUnitAiRuns = new Set<string>();

  constructor(db: PrismDatabase, private readonly evaluationWithoutFeedback = false) {
    super();
    this.db = db;
  }

  public getProgressHistory(runId: string): ScanProgressEvent[] {
    return this.progressHistory.get(runId) ?? [];
  }

  public isRunning(runId: string): boolean {
    return this.activeControllers.has(runId);
  }

  public isRunDeleted(runId: string): boolean {
    return this.deletedRunIds.has(runId);
  }

  public markRunDeleted(runId: string): void {
    const controller = this.activeControllers.get(runId);
    const hasSubscribers =
      Boolean(controller) ||
      this.listenerCount(`progress:${runId}`) > 0 ||
      this.listenerCount(`run-updated:${runId}`) > 0;
    const existing = hasSubscribers ? this.db.getRun(runId) : null;

    this.deletedRunIds.add(runId);
    if (this.deletedRunIds.size > MAX_TRACKED_DELETED_RUNS) {
      const oldest = this.deletedRunIds.values().next().value;
      if (oldest !== undefined) {
        this.deletedRunIds.delete(oldest);
      }
    }

    if (controller) {
      controller.abort();
      this.activeControllers.delete(runId);
    }
    this.clearProgressCleanupTimer(runId);
    this.progressHistory.delete(runId);

    if (hasSubscribers) {
      const nowIso = new Date().toISOString();
      const deletedEv: ScanProgressEvent = {
        runId,
        stage: 'error',
        percent: 100,
        message: 'Review run deleted',
        timestamp: nowIso
      };
      this.emit(`progress:${runId}`, deletedEv);
      this.emit('progress', deletedEv);

      const terminalRun: ReviewRun = existing
        ? {
            ...existing,
            status: 'cancelled',
            completedAt: nowIso,
            error: 'Deleted by user'
          }
        : {
            id: runId,
            repoPath: '',
            repoName: '',
            pr: {
              id: runId,
              source: 'local-branch',
              title: 'Deleted run',
              author: 'local',
              baseRef: '',
              headRef: '',
              state: 'LOCAL',
              additions: 0,
              deletions: 0,
              changedFiles: 0,
              updatedAt: nowIso
            },
            provider: 'ast-only',
            status: 'cancelled',
            startedAt: nowIso,
            completedAt: nowIso,
            summary: emptySummary(),
            units: [],
            clusters: [],
            findings: [],
            consistencyMetrics: [],
            duplicates: [],
            checkpoints: [],
            error: 'Deleted by user'
          };
      this.emitRunUpdated(terminalRun);
    }
  }

  public cancelAllRuns(): void {
    for (const [runId, controller] of [...this.activeControllers.entries()]) {
      try {
        controller.abort();
      } catch {
        // ignore abort errors during shutdown
      }
      this.activeControllers.delete(runId);
      this.clearProgressCleanupTimer(runId);
    }
  }

  /**
   * Tries every open AI finding against the files around it. Returns what changes per finding id; one that
   * could not be checked (budget, CLI failure) is left out and stays as the first review reported it.
   */
  private async proveAiFindings(args: {
    findings: Finding[];
    run: ReviewRun;
    rules: ReviewRule[];
    dna: RepoDNA;
    head: RepoReader;
    files: Map<string, ParsedFileDiff>;
    stackOf: (file: string) => StackEntry[];
    resolveGuidelinesForFiles?: (files: string[]) => string;
    models: { claudeModel?: string; codexModel?: string };
    concurrency: number;
    signal?: AbortSignal;
    spentUsd: () => number;
    onUsage: (usage: AiTokenUsage) => void;
    /** No call may be made any more: quota or budget is used up. */
    closed?: boolean;
  }): Promise<Map<string, ProofOutcome>> {
    const { run } = args;
    const outcomes = new Map<string, ProofOutcome>();
    const rank: Record<FindingSeverity, number> = { critical: 0, high: 1, medium: 2, low: 3, info: 4 };
    const open = args.findings
      .filter((f) => (f.source === 'claude-cli' || f.source === 'codex-cli') && (!f.shadow || f.needsProof) && f.decision === 'pending')
      .sort((a, b) => rank[a.severity] - rank[b.severity]);
    const queue = (['claude-cli', 'codex-cli'] as const).flatMap((provider) =>
      buildProofCalls({
        findings: open.filter((f) => f.source === provider),
        files: args.files, head: args.head, stackOf: args.stackOf, intent: run.pr.description, guidelinesFor: args.resolveGuidelinesForFiles
      }).map((call) => ({ call, provider })));
    let next = 0;
    let stopped = args.closed === true;
    const worker = async (): Promise<void> => {
      while (!stopped && next < queue.length && !args.signal?.aborted) {
        const nth = next++;
        const { call, provider } = queue[nth];
        const model = provider === 'claude-cli' ? args.models.claudeModel : args.models.codexModel;
        const cacheKey = crypto.createHash('sha256').update(`proof-v3|${provider}|${model ?? ''}|${call.userPrompt}`).digest('hex');
        const cached = this.db.getAiUnitCache(cacheKey)?.findings;
        if (cached?.length === call.findings.length) {
          call.findings.forEach((f, i) => {
            const { crossExam, shadow, advisory, severity } = cached[i];
            if (crossExam) outcomes.set(f.id, { crossExam, severity, shadow: Boolean(shadow), ...(advisory ? { advisory } : {}) });
          });
          continue;
        }
        const units = run.units.filter((u) => u.id === call.findings[0].unitId);
        let found = new Map<string, ProofOutcome>();
        // A call can fail or come back without a verdict for every claim; one more try is worth its cost.
        for (let attempt = 0; attempt < 2 && found.size < call.findings.length && !stopped && !args.signal?.aborted; attempt++) {
          let answer: unknown;
          const result = await runAiBatches({
            runId: run.id, repoPath: run.repoPath, repoName: run.repoName, units, rules: args.rules, dna: args.dna, existingFindings: [], provider,
            batches: [{ batchId: `proof-${nth}`, provider, auditorName: 'Kiểm chứng', auditorFocus: '', stack: [], units, estimatedBytes: call.userPrompt.length }],
            claudeModel: args.models.claudeModel, codexModel: args.models.codexModel, smartScope: false, customFocus: 'proof',
            proof: { userPrompt: call.userPrompt, onVerdicts: (verdicts) => { answer = verdicts; } },
            initialRunCostUsd: args.spentUsd(), db: this.db, signal: args.signal
          });
          args.onUsage(result.usage);
          const read = readProof(call, provider, answer);
          if (read.size >= found.size) found = read;
          // A notice alone is only a warning; without a call it means the budget is closed.
          if (result.pausedRateLimit || (result.usage.budgetNotice && result.usage.liveBatches === 0)) stopped = true;
          if (read.size < call.findings.length) {
            console.warn(`[PrismReview Pipeline] proof of ${call.findings[0].filePath}: ${read.size}/${call.findings.length} verdicts`,
              result.checkpoints.map((c) => c.error).filter(Boolean).join('; ') || result.usage.budgetNotice || JSON.stringify(answer)?.slice(0, 400) || 'no answer');
          }
        }
        for (const [id, outcome] of found) outcomes.set(id, outcome);
        if (found.size === call.findings.length) {
          this.db.saveAiUnitCache({
            cacheKey, repoPath: run.repoPath, unitName: 'proof', provider, model: model ?? 'default',
            findings: call.findings.map((f) => ({ ...f, ...found.get(f.id) })),
            inputTokens: 0, outputTokens: 0, costUsd: 0, createdAt: new Date().toISOString()
          });
        }
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, Math.min(args.concurrency, queue.length)) }, worker));
    // Say so when a finding was never tried, so it is not mistaken for a confirmed one.
    for (const f of open) {
      if (outcomes.has(f.id) || f.crossExam || f.shadow) continue;
      outcomes.set(f.id, { severity: f.severity, shadow: false, crossExam: {
        findingId: f.id, prosecutorProvider: f.source as 'claude-cli' | 'codex-cli', defenseProvider: f.source as 'claude-cli' | 'codex-cli',
        prosecutorSummary: f.title, defenseArgument: 'AI mới chỉ đọc phần thay đổi. Lượt đối chiếu với toàn bộ file không chạy được.',
        judgeVerdict: 'Chưa kiểm chứng', status: 'single-model', confidenceAfter: f.confidence, recommendedAction: 'review-human', examinedAt: new Date().toISOString()
      } });
    }
    return outcomes;
  }

  private hydrateDecisionsFromDb(
    runId: string,
    findings: Finding[],
    priorDecisionsByFingerprint?: Map<string, { decision: FindingDecision; editedMessage?: string }>
  ): Finding[] {
    const decisionMap = this.db.getDecisionMap(runId);
    if (decisionMap.size === 0 && (!priorDecisionsByFingerprint || priorDecisionsByFingerprint.size === 0)) {
      return findings;
    }

    return findings.map((f) => {
      const byId = decisionMap.get(f.id);
      if (byId) {
        const next: Finding = {
          ...f,
          decision: byId.decision
        };
        if (byId.editedMessage !== undefined) {
          next.editedMessage = byId.editedMessage;
        } else {
          delete next.editedMessage;
        }
        return next;
      }

      if (priorDecisionsByFingerprint && f.decision === 'pending') {
        const fp = findingFingerprint(f);
        const byFp =
          priorDecisionsByFingerprint.get(`${fp}::${f.line}`) ??
          priorDecisionsByFingerprint.get(fp);
        if (byFp) {
          const next: Finding = {
            ...f,
            decision: byFp.decision
          };
          if (byFp.editedMessage !== undefined) {
            next.editedMessage = byFp.editedMessage;
          }
          return next;
        }
      }

      return f;
    });
  }

  private clearProgressCleanupTimer(runId: string): void {
    const existing = this.progressCleanupTimers.get(runId);
    if (existing) {
      clearTimeout(existing);
      this.progressCleanupTimers.delete(runId);
    }
  }

  private scheduleProgressCleanup(runId: string): void {
    this.clearProgressCleanupTimer(runId);
    const timer = setTimeout(() => {
      this.progressHistory.delete(runId);
      this.progressCleanupTimers.delete(runId);
    }, PROGRESS_HISTORY_TTL_MS);
    timer.unref();
    this.progressCleanupTimers.set(runId, timer);
  }

  public subscribe(
    runId: string,
    onProgress: (ev: ScanProgressEvent) => void,
    onRunUpdated?: (run: ReviewRun) => void
  ): () => void {
    const progressEventName = `progress:${runId}`;
    const updateEventName = `run-updated:${runId}`;

    this.on(progressEventName, onProgress);
    if (onRunUpdated) {
      this.on(updateEventName, onRunUpdated);
    }

    return () => {
      this.off(progressEventName, onProgress);
      if (onRunUpdated) {
        this.off(updateEventName, onRunUpdated);
      }
    };
  }

  private emitProgress(ev: ScanProgressEvent): void {
    const list = this.progressHistory.get(ev.runId) ?? [];
    const diffStats = ev.diffStats ?? (
      ev.stage === 'fetching-pr' ? undefined : list.at(-1)?.diffStats
    );
    const event = diffStats ? { ...ev, diffStats } : ev;
    list.push(event);
    if (list.length > 100) list.shift();
    this.progressHistory.set(ev.runId, list);
    this.emit(`progress:${ev.runId}`, event);
    this.emit('progress', event);
  }

  private emitRunUpdated(run: ReviewRun): void {
    const stripped = stripNewContentFromRun(run);
    this.emit(`run-updated:${stripped.id}`, stripped);
    this.emit('run-updated', stripped);
  }

  private persistRun(run: ReviewRun): ReviewRun {
    const stripped = stripNewContentFromRun(run);
    // Guard against deleted run resurrection from an in-flight cancelling pipeline
    if (this.deletedRunIds.has(stripped.id)) {
      return stripped;
    }
    this.db.saveRun(stripped);
    return stripped;
  }

  public cancelRun(runId: string): boolean {
    const controller = this.activeControllers.get(runId);
    const run = this.db.getRun(runId);
    if (!controller && (!run || run.status !== 'running')) {
      return false;
    }

    if (controller) {
      controller.abort();
      this.activeControllers.delete(runId);
    }

    if (run && !this.deletedRunIds.has(runId)) {
      const updated: ReviewRun = {
        ...run,
        status: 'cancelled',
        completedAt: new Date().toISOString(),
        error: 'Cancelled by user'
      };
      const persisted = this.persistRun(updated);
      this.emitProgress({
        runId,
        stage: 'error',
        percent: 100,
        message: 'Review run cancelled',
        timestamp: new Date().toISOString()
      });
      this.emitRunUpdated(persisted);
      this.scheduleProgressCleanup(runId);
    }

    return true;
  }

  public async reviewSingleUnitWithAi(
    runId: string,
    unitId: string,
    req: UnitAiReviewRequest
  ): Promise<UnitAiReviewResponse> {
    if (this.inFlightUnitAiRuns.has(runId)) {
      throw new PipelineStatusError(
        409,
        `An AI review is already in progress for run ${runId}. Please wait for it to finish.`
      );
    }

    const run = this.db.getRun(runId);
    if (!run) {
      throw new PipelineStatusError(404, `Run ${runId} not found`);
    }

    const unit = run.units.find((u) => u.id === unitId);
    if (!unit) {
      throw new PipelineStatusError(404, `Unit ${unitId} not found in run ${runId}`);
    }

    this.inFlightUnitAiRuns.add(runId);
    try {
      const [dna, guidelinesBundle] = await Promise.all([
        this.getOrScanRepoDNA(run.repoPath, run.pr?.baseRef),
        loadGuidelinesForChange(run.repoPath, { ...run.pr, headCommitSha: run.headCommitSha }).catch(() => null)
      ]);
      const unitFilePaths = unit.files.map((f) => f.path);
      const repoGuidelines = guidelinesBundle
        ? guidelinesBundle.resolveForFiles(unitFilePaths, 3800)
        : '';
      const resolveGuidelinesForFiles = guidelinesBundle
        ? (fps: string[]) => guidelinesBundle.resolveForFiles(fps, 3800)
        : undefined;
      const rules = loadEffectiveRules(run.repoPath);
      const suppressions = loadSuppressions(run.repoPath);

      const prefix = `deepdive-${Date.now().toString(36)}`;
      const batches = buildReviewBatches([unit], req.provider, false).map((b) => ({
        ...b,
        batchId: `${prefix}-${b.batchId}`
      }));

      const aiResult = await runAiBatches({
        runId,
        repoPath: run.repoPath,
        repoName: run.repoName,
        units: [unit],
        batches,
        rules,
        dna,
        existingFindings: run.findings,
        provider: req.provider ?? 'ast-only',
        ...resolveReviewModels({
          claudeModel: req.claudeModel ?? run.claudeModel,
          codexModel: req.codexModel ?? run.codexModel
        }, this.db.getAiBudgetSettings()),
        concurrency: 2,
        smartScope: false,
        existingCheckpoints: [],
        suppressions,
        customFocus: req.customFocus,
        changeIntent: run.pr?.description,
        repoGuidelines: repoGuidelines || undefined,
        resolveGuidelinesForFiles,
        initialRunCostUsd: run.aiUsage?.costUsd ?? 0,
        db: this.db
      });

      // Propagate rate-limit / CLI failures instead of swallowing into a fake empty 200 OK
      const failedCheckpoints = aiResult.checkpoints.filter((c) => c.status === 'failed');
      const pausedCheckpoints = aiResult.checkpoints.filter(
        (c) => c.status === 'paused-rate-limit'
      );
      const completedCheckpoints = aiResult.checkpoints.filter((c) => c.status === 'completed');
      const cachedUnits = aiResult.usage?.cachedUnits ?? 0;
      const errorReasons = Array.from(
        new Set(
          [...failedCheckpoints, ...pausedCheckpoints]
            .map((c) => c.error?.trim())
            .filter((e): e is string => Boolean(e))
        )
      );

      if (aiResult.pausedRateLimit && completedCheckpoints.length === 0 && cachedUnits === 0) {
        throw new PipelineStatusError(
          429,
          aiResult.rateLimitError ??
            'AI CLI subscription rate limit reached. Please retry after quota resets.'
        );
      }

      if (
        failedCheckpoints.length > 0 &&
        completedCheckpoints.length === 0 &&
        cachedUnits === 0 &&
        !aiResult.usage?.budgetNotice
      ) {
        throw new PipelineStatusError(
          502,
          errorReasons.length > 0
            ? errorReasons.join('; ')
            : 'AI CLI review failed without returning results.'
        );
      }

      // Reload LATEST run state from SQLite so any user triage (Accept/Dismiss/Edit/FP)
      // or manual comments created/edited/deleted while waiting for AI are 100% preserved!
      if (this.deletedRunIds.has(runId)) {
        throw new PipelineStatusError(404, `Run ${runId} was deleted while AI review was running`);
      }
      const latestRun = this.db.getRun(runId);
      if (!latestRun) {
        throw new PipelineStatusError(404, `Run ${runId} not found`);
      }

      const allFiles = latestRun.units.flatMap((u) => u.files);
      const latestUnit = latestRun.units.find((u) => u.id === unitId);
      // Hydrate unit files from disk (safely) so `// prism-ignore-file` directives are honored
      const unitFilesHydrated = await hydrateFilesForInlineIgnore(
        latestRun.repoPath,
        latestUnit ? latestUnit.files : allFiles
      );
      const filesByPath = new Map(allFiles.map((f) => [f.path, unitFilesHydrated.get(f.path) ?? f]));
      const head = createRepoReader(run.repoPath, run.pr.source === 'working-tree' ? undefined : (run.headCommitSha || run.pr.headRef));
      const profile = detectProjects(head);
      const proofs = await this.proveAiFindings({
        findings: aiResult.findings, run, rules, dna, head, files: filesByPath, stackOf: (file) => profile.stackOf(file).stack,
        resolveGuidelinesForFiles, concurrency: 2,
        models: resolveReviewModels({
          claudeModel: req.claudeModel ?? run.claudeModel,
          codexModel: req.codexModel ?? run.codexModel
        }, this.db.getAiBudgetSettings()),
        spentUsd: () => (run.aiUsage?.costUsd ?? 0) + aiResult.usage.costUsd,
        onUsage: (usage) => { aiResult.usage = mergeAiUsage(aiResult.usage, usage); }
      });
      const filteredNew = applySuppressions(
        stripInlineIgnoredFindings(aiResult.findings.map((f) => ({ ...f, ...proofs.get(f.id) })), filesByPath),
        suppressions
      );

      const existingIds = new Set(latestRun.findings.map((f) => f.id));
      const mergedFindingsRaw = deduplicateFindings([...latestRun.findings, ...filteredNew]);
      const mergedFindings = this.hydrateDecisionsFromDb(runId, mergedFindingsRaw);
      const addedFindings = mergedFindings.filter((f) => !existingIds.has(f.id));

      const updatedSummary = attachFindingCountsAndSummary(
        allFiles,
        latestRun.units,
        latestRun.clusters,
        mergedFindings,
        latestRun.consistencyMetrics
      );

      const mergedRunAiUsage = mergeAiUsage(latestRun.aiUsage, aiResult.usage);
      const updatedRun: ReviewRun = {
        ...latestRun,
        findings: mergedFindings,
        summary: updatedSummary,
        checkpoints: [...latestRun.checkpoints, ...aiResult.checkpoints],
        aiUsage: mergedRunAiUsage
      };
      // Preserve existing valid architectureGraph (do NOT overwrite from stripped newContent run)
      updatedRun.architectureGraph = buildArchitectureGraphSafe(updatedRun);

      const persisted = this.persistRun(updatedRun);
      this.emitRunUpdated(persisted);

      const partialFailedCount = failedCheckpoints.length + pausedCheckpoints.length;
      const hasPartialRateLimit = aiResult.pausedRateLimit || pausedCheckpoints.length > 0;
      const hasPartialErrors = hasPartialRateLimit || failedCheckpoints.length > 0;
      const partialRateLimitMessage = hasPartialRateLimit
        ? (aiResult.rateLimitError ??
          pausedCheckpoints[0]?.error ??
          'Một nhà cung cấp AI chạm giới hạn rate limit trong khi nhà cung cấp còn lại đã hoàn tất.')
        : undefined;

      const response: UnitAiReviewResponse & {
        status?: 'completed' | 'partial' | 'failed' | 'paused-rate-limit';
        errors?: string[];
        rateLimitError?: string;
        failedBatches?: number;
      } = {
        unitId,
        addedFindings,
        findings: mergedFindings,
        summary: updatedSummary,
        aiUsage: aiResult.usage,
        runAiUsage: mergedRunAiUsage,
        status: hasPartialErrors ? 'partial' : 'completed',
        ...(partialRateLimitMessage ? { rateLimitError: partialRateLimitMessage } : {}),
        ...(errorReasons.length > 0 ? { errors: errorReasons } : {}),
        ...(partialFailedCount > 0 ? { failedBatches: partialFailedCount } : {})
      };
      return response;
    } finally {
      this.inFlightUnitAiRuns.delete(runId);
    }
  }

  public async startReview(
    req: StartReviewRequest & { isolatedWorkspace?: ReviewRun['isolatedWorkspace'] }
  ): Promise<{ runId: string }> {
    const resolvedRepoPath = path.resolve(expandHomeDir(req.repoPath));
    let runId: string;
    let resumeCheckpoints: BatchCheckpoint[] = [];
    let priorAiFindings: Finding[] = [];
    let priorDecisionsByFingerprint:
      | Map<string, { decision: FindingDecision; editedMessage?: string }>
      | undefined;
    let initialRun: ReviewRun;
    let effectiveWorkingTreeMode = req.workingTreeMode;

    if (req.resumeRunId) {
      // Single-flight guard: prevent double-click Resume from spawning parallel pipelines for same runId
      if (this.activeControllers.has(req.resumeRunId)) {
        return { runId: req.resumeRunId };
      }

      const existing = this.db.getRun(req.resumeRunId);
      if (!existing) {
        throw new Error(`Cannot resume: run ${req.resumeRunId} not found`);
      }
      runId = existing.id;
      this.deletedRunIds.delete(runId);
      if (!effectiveWorkingTreeMode && existing.pr.source === 'working-tree') {
        if (existing.pr.id === 'working-tree-staged' || existing.pr.labels?.includes('staged')) {
          effectiveWorkingTreeMode = 'staged';
        } else if (
          existing.pr.id === 'working-tree-unstaged' ||
          existing.pr.labels?.includes('unstaged')
        ) {
          effectiveWorkingTreeMode = 'unstaged';
        } else {
          effectiveWorkingTreeMode = 'all';
        }
      }
      resumeCheckpoints = this.db.getCheckpoints(runId);
      if (resumeCheckpoints.length === 0 && existing.checkpoints.length > 0) {
        resumeCheckpoints = existing.checkpoints;
      }
      priorAiFindings = existing.findings.filter(
        (f) => f.source === 'claude-cli' || f.source === 'codex-cli'
      );

      // Snapshot prior user triage decisions by fingerprint so regenerated AST IDs on Resume keep triage
      priorDecisionsByFingerprint = new Map();
      for (const f of existing.findings) {
        if (f.decision !== 'pending' || f.editedMessage !== undefined) {
          const entry = {
            decision: f.decision,
            ...(f.editedMessage !== undefined ? { editedMessage: f.editedMessage } : {})
          };
          const fp = findingFingerprint(f);
          priorDecisionsByFingerprint.set(`${fp}::${f.line}`, entry);
          if (!priorDecisionsByFingerprint.has(fp)) {
            priorDecisionsByFingerprint.set(fp, entry);
          }
        }
      }

      initialRun = {
        ...existing,
        provider: req.provider ?? existing.provider,
        claudeModel: req.claudeModel ?? existing.claudeModel,
        codexModel: req.codexModel ?? existing.codexModel,
        status: 'running',
        error: undefined
      };
    } else {
      runId = `run-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
      const placeholderPr: PrSummary = req.workingTreeMode
        ? {
            id: `working-tree-${req.workingTreeMode}`,
            source: 'working-tree',
            title:
              req.workingTreeMode === 'staged'
                ? 'Thay đổi đã stage (Staged Diff)'
                : req.workingTreeMode === 'unstaged'
                  ? 'Thay đổi chưa stage (Unstaged Diff)'
                  : 'Thay đổi chưa commit (Working Tree)',
            author: 'local',
            baseRef: 'HEAD',
            headRef: 'HEAD (working tree)',
            state: 'LOCAL',
            additions: 0,
            deletions: 0,
            changedFiles: 0,
            updatedAt: new Date().toISOString(),
            labels: ['working-tree', req.workingTreeMode]
          }
        : {
            id: req.prNumber
              ? `pr-${req.prNumber}`
              : `local-${req.baseRef ?? 'main'}..${req.headRef ?? 'HEAD'}`,
            source: req.prNumber ? 'github-pr' : 'local-branch',
            number: req.prNumber,
            title: req.prNumber
              ? `PR #${req.prNumber}`
              : `${req.baseRef ?? 'main'}..${req.headRef ?? 'HEAD'}`,
            author: 'local',
            baseRef: req.baseRef ?? 'main',
            headRef: req.headRef ?? 'HEAD',
            state: req.prNumber ? 'OPEN' : 'LOCAL',
            additions: 0,
            deletions: 0,
            changedFiles: 0,
            updatedAt: new Date().toISOString()
          };

      const provider = req.provider ?? 'ast-only';
      const modelSettings = provider === 'ast-only' ? undefined : this.db.getAiBudgetSettings();
      initialRun = {
        id: runId,
        repoPath: resolvedRepoPath,
        repoName: req.isolatedWorkspace?.repoName || path.basename(resolvedRepoPath),
        pr: placeholderPr,
        provider,
        ...resolveReviewModels(req, modelSettings),
        status: 'running',
        startedAt: new Date().toISOString(),
        summary: emptySummary(),
        units: [],
        clusters: [],
        findings: [],
        consistencyMetrics: [],
        duplicates: [],
        checkpoints: [],
        ...(req.isolatedWorkspace ? { isolatedWorkspace: req.isolatedWorkspace } : {})
      };
    }

    this.clearProgressCleanupTimer(runId);
    this.persistRun(initialRun);
    this.progressHistory.set(runId, []);

    const controller = new AbortController();
    this.activeControllers.set(runId, controller);

    // Kick off pipeline asynchronously without blocking the HTTP response
    void this.executePipeline(
      {
        ...req,
        repoPath: resolvedRepoPath,
        provider: initialRun.provider,
        claudeModel: initialRun.claudeModel,
        codexModel: initialRun.codexModel,
        workingTreeMode: effectiveWorkingTreeMode
      },
      initialRun,
      resumeCheckpoints,
      priorAiFindings,
      controller.signal,
      priorDecisionsByFingerprint
    ).finally(() => {
      if (this.activeControllers.get(runId) === controller) {
        this.activeControllers.delete(runId);
      }
      this.scheduleProgressCleanup(runId);
    });

    return { runId };
  }

  public async runReviewAndWait(
    req: StartReviewRequest,
    onProgress?: (ev: ScanProgressEvent) => void
  ): Promise<ReviewRun> {
    const { runId } = await this.startReview(req);

    return new Promise<ReviewRun>((resolve, reject) => {
      const unsubscribe = this.subscribe(
        runId,
        (ev) => {
          onProgress?.(ev);
        },
        (finalRun) => {
          if (finalRun.status !== 'running') {
            unsubscribe();
            resolve(finalRun);
          }
        }
      );

      // Guard in case run completed synchronously before subscribe attached
      const current = this.db.getRun(runId);
      if (current && current.status !== 'running') {
        unsubscribe();
        resolve(current);
      }

      if (!current) {
        unsubscribe();
        reject(new Error(`Run ${runId} disappeared from storage`));
      }
    });
  }

  private async getOrScanRepoDNA(
    repoPath: string,
    baseRef?: string,
    signal?: AbortSignal
  ): Promise<RepoDNA> {
    if (signal?.aborted) {
      throw new Error('Run cancelled by user');
    }
    const normalizedBaseRef =
      baseRef && baseRef.trim().length > 0 ? baseRef.trim() : undefined;
    let expectedCommitSha: string | undefined;
    if (normalizedBaseRef) {
      expectedCommitSha =
        (await getHeadCommitSha(repoPath, normalizedBaseRef).catch(() => undefined)) ??
        (normalizedBaseRef.startsWith('origin/')
          ? undefined
          : await getHeadCommitSha(repoPath, `origin/${normalizedBaseRef}`).catch(() => undefined)) ??
        (await getHeadCommitSha(repoPath, 'HEAD').catch(() => undefined));
    } else {
      expectedCommitSha = await getHeadCommitSha(repoPath, 'HEAD').catch(() => undefined);
    }

    const cached = this.db.getRepoDNA(repoPath, {
      baseRef: normalizedBaseRef ?? '',
      commitSha: expectedCommitSha
    });
    if (cached) {
      const ageMs = Date.now() - Date.parse(cached.scannedAt);
      if (Number.isFinite(ageMs) && ageMs >= 0 && ageMs < DNA_CACHE_TTL_MS) {
        return cached;
      }
    }
    const fresh = await scanRepoDNA(repoPath, {
      ...(normalizedBaseRef ? { baseRef: normalizedBaseRef } : {}),
      ...(signal ? { signal } : {})
    });
    if (signal?.aborted) {
      throw new Error('Run cancelled by user');
    }
    this.db.saveRepoDNA(fresh, { baseRef: normalizedBaseRef });
    return fresh;
  }

  private async executePipeline(
    req: StartReviewRequest,
    run: ReviewRun,
    resumeCheckpoints: BatchCheckpoint[],
    priorAiFindings: Finding[],
    signal: AbortSignal,
    priorDecisionsByFingerprint?: Map<string, { decision: FindingDecision; editedMessage?: string }>
  ): Promise<void> {
    const runId = run.id;
    const repoPath = run.repoPath;

    const checkCancelled = () => {
      if (signal.aborted || this.deletedRunIds.has(runId)) {
        throw new Error('Review run cancelled');
      }
    };

    try {
      // ── Stage 1: Fetch PR / Local Diff / Working Tree Diff ───────────────
      this.emitProgress({
        runId,
        stage: 'fetching-pr',
        percent: 5,
        message: req.workingTreeMode
          ? `Fetching local working tree diff (${req.workingTreeMode})...`
          : req.prNumber
            ? `Fetching GitHub PR #${req.prNumber} diff...`
            : `Fetching git diff (${req.baseRef ?? 'base'}..${req.headRef ?? 'HEAD'})...`,
        timestamp: new Date().toISOString()
      });

      const isWorkingTree = Boolean(req.workingTreeMode);
      const prNumber = isWorkingTree ? undefined : (req.prNumber ?? run.pr.number);
      const ghCommentsPromise: Promise<GitHubPrCommentsSyncResult | undefined> =
        !isWorkingTree && prNumber
          ? syncGitHubPrComments(repoPath, prNumber)
          : Promise.resolve(undefined);

      const [diffPayload, repoName] = await Promise.all([
        req.workingTreeMode
          ? fetchWorkingTreeDiff(repoPath, req.workingTreeMode).then(({ pr: wtPr, diffText }) => ({
              pr: wtPr,
              rawDiff: diffText,
              headCommitSha: undefined as string | undefined
            }))
          : fetchPrDiff(repoPath, {
              prNumber,
              baseRef: req.baseRef ?? (prNumber ? undefined : run.pr.baseRef),
              headRef: req.headRef ?? (prNumber ? undefined : run.pr.headRef)
            }),
        getRepoName(repoPath).catch(() => path.basename(repoPath))
      ]);
      const { pr, rawDiff, headCommitSha: prHeadCommitSha } = diffPayload;
      checkCancelled();

      if (pr.source !== 'github-pr' && pr.source !== 'working-tree' && pr.baseRef) {
        pr.baseCommitSha = await getHeadCommitSha(repoPath,pr.baseRef);
      }
      if (!pr.description && pr.source !== 'working-tree' && pr.baseRef) {
        pr.description = await getChangeDescription(repoPath, pr.baseCommitSha || pr.baseRef, prHeadCommitSha || pr.headRef).catch(() => undefined);
      }
      run.pr = pr;
      if (run.isolatedWorkspace?.repoName) {
        run.repoName = run.isolatedWorkspace.repoName;
      } else if (repoName) {
        run.repoName = repoName;
      }

      // ── Stage 2: Parse Unified Diff & Semantic Diff Analysis ─────────────
      this.emitProgress({
        runId,
        stage: 'parsing-diff',
        percent: 15,
        message: 'Đang tách diff, phát hiện khối code di chuyển & thu gọn file nhiễu...',
        timestamp: new Date().toISOString()
      });

      const parseDiffOptions: NonNullable<Parameters<typeof parseUnifiedDiff>[2]> & {
        isStaged?: boolean;
      } = {
        headRef: pr.source === 'working-tree' ? undefined : (prHeadCommitSha || pr.headRef),
        isWorkingTree: pr.source === 'working-tree',
        isStaged: req.workingTreeMode === 'staged'
      };
      const parsedFiles = parseUnifiedDiff(rawDiff, repoPath, parseDiffOptions);
      const filesByPath = new Map(parsedFiles.map((f) => [f.path, f]));
      // Shared TypeScript AST cache across Semantic Diff, Blast Radius, AST Rules, Hygiene, Duplicates & Drift
      const sourceFileCache = new Map<string, ts.SourceFile>();
      await analyzeSemanticDiff(
        parsedFiles,
        repoPath,
        pr.baseRef,
        sourceFileCache,
        pr.source === 'working-tree' ? undefined : (prHeadCommitSha || pr.headRef)
      );
      checkCancelled();

      // ── Stage 3: Scan or Load Cached Repo DNA ────────────────────────────
      this.emitProgress({
        runId,
        stage: 'scanning-dna',
        percent: 25,
        diffStats: {
          totalFiles: parsedFiles.length,
          noiseFilesCollapsed: parsedFiles.filter((file) => file.isNoise).length
        },
        message: 'Đang nạp Repo DNA (code dùng chung, cấu trúc thư mục & Golden Patterns)...',
        timestamp: new Date().toISOString()
      });

      const [dna, localHeadCommitSha] = await Promise.all([
        this.getOrScanRepoDNA(repoPath, pr.baseRef, signal),
        getHeadCommitSha(repoPath, pr.source === 'working-tree' ? 'HEAD' : pr.headRef).catch(
          () => undefined
        )
      ]);
      // For GitHub PRs, ALWAYS prefer remote GitHub headRefOid (`prHeadCommitSha`) over a
      // potentially stale local branch SHA of the same name.
      const headCommitSha =
        pr.source === 'github-pr'
          ? (prHeadCommitSha ?? localHeadCommitSha)
          : (localHeadCommitSha ?? prHeadCommitSha);
      checkCancelled();

      if (headCommitSha) {
        run.headCommitSha = headCommitSha;
      }

      run.repoDnaSummary = {
        totalAssets: dna.assets.length,
        sharedConstantsCount: dna.assets.filter(
          (a) => a.isSharedLocation && (a.kind === 'constant' || a.kind === 'enum')
        ).length,
        goldenPatterns: dna.goldenPatterns
      };

      // Group into Angular Triplets + Blast Radius (async git grep) + Compiler Ground-Truth
      const { units, clusters } = groupIntoAngularUnits(parsedFiles);
      const effectiveHeadRef =
        pr.source === 'working-tree' ? undefined : (headCommitSha || pr.headRef);
      const headReader = createRepoReader(repoPath, effectiveHeadRef);
      const profile = detectProjects(headReader);
      attachProjects(units, profile);
      const blastMap = await computeBlastRadius(repoPath, units, sourceFileCache, effectiveHeadRef);
      checkCancelled();

      const unitByFile = new Map<string, string>();
      for (const unit of units) {
        unit.blastRadius = blastMap.get(unit.id) ?? [];
        for (const f of unit.files) {
          unitByFile.set(f.path, unit.id);
        }
      }

      let headProgram: ts.Program | undefined;
      const comparedDiagnostics: FlowDiagnostic[] = [];
      let traceIncomplete = false;
      const [compilerCheck, ghCommentsResult] = await Promise.all([
        runCompilerCheck(repoPath, units, {
          onComparedDiagnostics: (list, program) => {
            try {
              if (!program && list.some(d => /^TS(1804[789]|253[123]|272[123])$/.test(d.code))) {
                headProgram = ruleProgram(repoPath, units, effectiveHeadRef);
              }
              comparedDiagnostics.push(...withNullableOrigins(repoPath, parsedFiles, program ?? headProgram, list));
            } catch {
              traceIncomplete = true;
              comparedDiagnostics.push(...list);
            }
          },
          onHeadProgram: program => { headProgram = program; },
          headRef: effectiveHeadRef,
          baseRef: pr.baseRef,
          isWorkingTree: pr.source === 'working-tree'
        }),
        pr.source === 'working-tree' ? Promise.resolve(undefined) : ghCommentsPromise
      ]);
      checkCancelled();

      // Promote pure-rename / noise units out of 'noise' whenever tsc confirms broken callers,
      // so build-breaking `git mv` / renames are NEVER trapped inside the Noise Drawer!
      const promotedNoiseUnitIds = new Set<string>();
      for (const unit of units) {
        const brokenCallers = (unit.blastRadius ?? []).filter((c) => c.compilerBroken === true);
        if (brokenCallers.length > 0 && unit.riskTier === 'noise') {
          const brokenExternalCount = brokenCallers.filter((c) => !c.inPr).length;
          unit.riskTier = brokenExternalCount > 0 ? 'critical' : 'high';
          unit.riskScore = Math.max(unit.riskScore, brokenExternalCount > 0 ? 88 : 74);
          const reason = `Compiler-confirmed breaking change (${brokenCallers.length} broken caller${brokenCallers.length === 1 ? '' : 's'})`;
          if (!unit.riskReasons.includes(reason)) {
            unit.riskReasons.unshift(reason);
          }
          for (const f of unit.files) {
            f.isNoise = false;
            f.noiseReason = undefined;
          }
          promotedNoiseUnitIds.add(unit.id);
        }
      }
      if (promotedNoiseUnitIds.size > 0) {
        const tierWeight: Record<AngularUnit['riskTier'], number> = {
          critical: 5,
          high: 4,
          medium: 3,
          low: 2,
          noise: 1
        };
        const unitById = new Map(units.map((u) => [u.id, u]));
        for (const cluster of clusters) {
          if (!cluster.unitIds.some((uid) => promotedNoiseUnitIds.has(uid))) continue;
          let maxTier = cluster.maxRiskTier;
          for (const uid of cluster.unitIds) {
            const u = unitById.get(uid);
            if (u && tierWeight[u.riskTier] > tierWeight[maxTier]) {
              maxTier = u.riskTier;
            }
          }
          cluster.maxRiskTier = maxTier;
        }
      }

      // Recompute Guided Reading Order now that real Blast Radius callers & compiler checks are attached
      assignReadingOrder(units);

      run.compilerCheck = compilerCheck;
      if (ghCommentsResult !== undefined) {
        run.githubCommentsSynced = ghCommentsResult.synced;
        if (ghCommentsResult.synced) {
          run.githubComments = ghCommentsResult.comments ?? [];
          run.githubCommentsError = undefined;
        } else {
          run.githubComments = undefined;
          run.githubCommentsError =
            ghCommentsResult.error ?? 'Failed to sync GitHub PR comments via gh CLI.';
        }
      }
      run.units = units;
      run.clusters = clusters;

      const rules = scopeRules(loadEffectiveRules(repoPath), parsedFiles, profile);
      const suppressions = this.evaluationWithoutFeedback ? [] : loadSuppressions(repoPath);
      const reviewableUnitCount = units.filter((u) => u.riskTier !== 'noise').length;

      // ── Stage 4: Deterministic Angular AST, ast-grep & Hygiene Rules ─────
      this.emitProgress({
        runId,
        stage: 'running-ast',
        percent: 42,
        message: `Đang kiểm tra AST, ast-grep & code hygiene trên ${reviewableUnitCount} nhóm logic...`,
        timestamp: new Date().toISOString()
      });

      const baseReader = createRepoReader(
        repoPath,
        pr.source === 'working-tree' ? 'HEAD' : pr.baseCommitSha || pr.baseRef
      );
      const astWarnings = new Set<string>();
      const warnAst = (message: string) => {
        if (astWarnings.size < 20) astWarnings.add(message);
      };
      let astFindings: Finding[] = [];
      let changeFindings: Finding[] = [];
      try {
        if (traceIncomplete) warnAst('Không hoàn tất truy vết giá trị rỗng qua các hàm.');
        changeFindings = reviewChanges(parsedFiles, rules, comparedDiagnostics, runId, unitByFile, sourceFileCache);
      } catch (err) {
        warnAst('Không hoàn tất đối chiếu các điều kiện và luồng dữ liệu.');
        console.warn('[PrismReview] reviewChanges failed:', err);
      }
      try {
        astFindings = runAngularAstRules(
          parsedFiles,
          rules,
          dna,
          runId,
          unitByFile,
          sourceFileCache,
          repoPath,
          warnAst,
          headReader
        );
      } catch (err) {
        warnAst('Không hoàn tất kiểm tra Angular AST.');
        console.warn('[PrismReview Pipeline] runAngularAstRules failed (isolated):', err);
      }
      const [astGrepFindings, hygieneFindings] = await Promise.all([
        runAstGrepRules(parsedFiles, rules, runId, unitByFile, dna, warnAst, {
          root: repoPath,
          load: () => headProgram ?? ruleProgram(repoPath, units, effectiveHeadRef)
        }).catch((err) => {
          warnAst('Không hoàn tất kiểm tra ast-grep.');
          console.warn('[PrismReview Pipeline] runAstGrepRules failed (isolated):', err);
          return [] as Finding[];
        }),
        runHygieneAnalysis(
          parsedFiles,
          dna,
          rules,
          runId,
          unitByFile,
          repoPath,
          sourceFileCache,
          effectiveHeadRef
        ).catch((err) => {
          console.warn('[PrismReview Pipeline] runHygieneAnalysis failed (isolated):', err);
          return [] as Finding[];
        })
      ]);
      headProgram = undefined;
      run.astWarnings = astWarnings.size ? [...astWarnings] : undefined;
      checkCancelled();

      // ── Stage 5: Duplicate Asset Detection against Repo DNA ──────────────
      this.emitProgress({
        runId,
        stage: 'checking-duplicates',
        percent: 52,
        message: `Đang đối chiếu symbol PR với ${dna.assets.length} symbol dùng chung trong Repo DNA...`,
        findingsSoFar: countVisibleFindings([
          ...astFindings,
          ...astGrepFindings,
          ...hygieneFindings
        ]),
        timestamp: new Date().toISOString()
      });

      let dupResult: ReturnType<typeof detectDuplicateAssets> = { matches: [], findings: [] };
      try {
        dupResult = detectDuplicateAssets(
          parsedFiles,
          dna,
          runId,
          unitByFile,
          sourceFileCache,
          rules
        );
      } catch (err) {
        console.warn('[PrismReview Pipeline] detectDuplicateAssets failed (isolated):', err);
      }
      let duplicateFindings = dupResult.findings.filter((f) => isRuleEnabled(f.ruleId, rules));
      try {
        const copies = findCodeCopies({
          files: parsedFiles, rules, runId, unitByFile, head: headReader, base: baseReader, profile, sourceFileCache
        });
        duplicateFindings = listRepeats([
          ...copies,
          ...judgeHelperNamesByBody(duplicateFindings, copies, parsedFiles, headReader)
        ]);
      } catch (err) {
        warnAst('Không hoàn tất so nội dung hàm với phần còn lại của repo.');
        console.warn('[PrismReview Pipeline] findCodeCopies failed (isolated):', err);
      }
      checkCancelled();

      // ── Stage 6: Intra-PR & Repo Consistency Drift ───────────────────────
      this.emitProgress({
        runId,
        stage: 'checking-consistency',
        percent: 62,
        message: 'Đang phân tích lệch chuẩn phong cách & Golden Patterns...',
        findingsSoFar: countVisibleFindings([
          ...astFindings,
          ...astGrepFindings,
          ...hygieneFindings,
          ...duplicateFindings
        ]),
        timestamp: new Date().toISOString()
      });

      let consistencyResult: ReturnType<typeof analyzeConsistencyDrift> = {
        metrics: [],
        findings: []
      };
      try {
        consistencyResult = analyzeConsistencyDrift(
          parsedFiles,
          dna,
          runId,
          unitByFile,
          sourceFileCache,
          rules
        );
      } catch (err) {
        console.warn('[PrismReview Pipeline] analyzeConsistencyDrift failed (isolated):', err);
      }
      const consistencyMetrics = consistencyResult.metrics;
      let consistencyFindings = consistencyResult.findings.filter((f) =>
        isRuleEnabled(f.ruleId, rules)
      );
      try {
        consistencyFindings = listRepeats(settleConsistency(consistencyFindings, parsedFiles, baseReader));
      } catch (err) {
        console.warn('[PrismReview Pipeline] settleConsistency failed (isolated):', err);
      }
      checkCancelled();

      // Multi-stack AST rules (React / Next.js / NestJS / Express / SQL / N+1)
      const activeRules = rules.filter((r) => r.enabled);
      let fullStackFindings: Finding[] = [];
      try {
        fullStackFindings = runFullStackAstRules(
          parsedFiles,
          runId,
          unitByFile,
          activeRules,
          repoPath
        )
          .filter((f) => isRuleEnabled(f.ruleId, rules))
          .map((f) => applyRuleOverrides(f, rules));
      } catch (err) {
        console.warn('[PrismReview Pipeline] runFullStackAstRules failed (isolated):', err);
      }

      let languageResult: LanguageRulesResult = { findings: [], states: new Map() };
      try {
        languageResult = await runLanguageRules(parsedFiles, rules, runId, unitByFile, baseReader, headReader);
      } catch (err) {
        warnAst('Không hoàn tất kiểm tra Java/Python/Go/C#/PHP/Ruby/Rust/C++/SQL.');
        console.warn('[PrismReview Pipeline] runLanguageRules failed (isolated):', err);
      }

      let placementFindings: Finding[] = [];
      try {
        placementFindings = listRepeats(reviewPlacement({
          files: parsedFiles, rules, runId, unitByFile, base: baseReader, profile,
          covered: new Set(astFindings.filter((f) => f.category === 'structure').map((f) => f.filePath))
        }));
      } catch (err) {
        console.warn('[PrismReview Pipeline] reviewPlacement failed (isolated):', err);
      }

      // Every deterministic match passes the same proof gate before anyone sees it.
      let gated: GateResult = {
        findings: deduplicateFindings([
          ...astFindings,
          ...changeFindings,
          ...astGrepFindings,
          ...withoutRepeatedCopies(hygieneFindings, duplicateFindings),
          ...fullStackFindings,
          ...languageResult.findings,
          ...duplicateFindings,
          ...placementFindings,
          ...consistencyFindings
        ]),
        notes: []
      };
      try {
        gated = await gateFindings({
          findings: gated.findings,
          files: parsedFiles,
          rules,
          head: headReader,
          base: baseReader,
          profile,
          runRules: async (sample, only) => [
            ...runAngularAstRules(sample, only, dna, runId, new Map(), undefined, repoPath, () => {}, baseReader),
            ...runFullStackAstRules(sample, runId, new Map(), only, repoPath),
            ...(await runLanguageRules(sample, only, runId, new Map())).findings
          ]
        });
      } catch (err) {
        warnAst('Không hoàn tất đối chiếu cảnh báo với thói quen của repo.');
        console.warn('[PrismReview Pipeline] gateFindings failed (isolated):', err);
      }
      run.astWarnings = astWarnings.size ? [...astWarnings] : undefined;
      run.staticCoverage = buildStaticCoverage(parsedFiles, compilerCheck, languageResult.states, gated.notes);
      const touchedRoots = new Set(units.filter((u) => u.riskTier !== 'noise').map((u) => u.project?.root));
      run.staticCoverage.projects = profile.projects.filter((p) => touchedRoots.has(p.root));

      const deterministicRawFindings = applySuppressions(
        stripInlineIgnoredFindings(
          gated.findings,
          filesByPath
        ),
        suppressions
      );
      const keptDuplicateMatches: DuplicateMatch[] = deterministicRawFindings
        .filter((f) => f.category === 'duplicate' && f.shadow !== true && f.duplicateMatch)
        .map((f) => f.duplicateMatch!);

      // Incremental Re-Review Delta + True Round-2 Diff + Carry-Over Human Comments
      const previousRun = this.db.getLatestCompletedRunForPr(repoPath, run.pr.id, runId);
      if (
        previousRun?.headCommitSha &&
        headCommitSha &&
        previousRun.headCommitSha !== headCommitSha
      ) {
        run.changedFilesSincePrevRun = await getChangedFilesBetween(
          repoPath,
          previousRun.headCommitSha,
          headCommitSha
        );
      }
      checkCancelled();
      const changedSincePrevSet = new Set(run.changedFilesSincePrevRun ?? []);

      // Carry over human inline comments from previousRun (or reuse already-carried ones on resume)
      const existingManualInCurrentRun = this.db.getManualFindings(runId);
      let carriedHumanFindings: Finding[] = [];
      let shouldInsertCarriedManual = false;

      if (existingManualInCurrentRun.length > 0) {
        carriedHumanFindings = existingManualInCurrentRun;
      } else if (previousRun) {
        const prevHumanMap = new Map<string, Finding>();
        for (const hf of previousRun.findings) {
          if (hf.source === 'human') prevHumanMap.set(hf.id, hf);
        }
        for (const hf of this.db.getManualFindings(previousRun.id)) {
          if (hf.source === 'human' && !prevHumanMap.has(hf.id)) {
            prevHumanMap.set(hf.id, hf);
          }
        }

        for (const hf of prevHumanMap.values()) {
          const normPath = hf.filePath.replace(/\\/g, '/').replace(/^\.\//, '');
          const nextUnitId = unitByFile.get(normPath) ?? unitByFile.get(hf.filePath);
          if (!nextUnitId) continue;

          carriedHumanFindings.push({
            ...hf,
            id: `manual-${crypto.randomUUID().slice(0, 10)}`,
            runId,
            unitId: nextUnitId,
            filePath: normPath,
            carriedOverStatus: changedSincePrevSet.has(normPath) ? 'line-changed' : 'unchanged'
          });
        }
        shouldInsertCarriedManual = carriedHumanFindings.length > 0;
      }

      const deterministicDelta = applyIncrementalDelta(deterministicRawFindings, previousRun);
      const deterministicDeltaSummary = deterministicDelta.deltaSummary
        ? {
            ...deterministicDelta.deltaSummary,
            carriedOverHuman: carriedHumanFindings.length
          }
        : undefined;

      // Single consolidated Stage 6 persist (eliminates redundant triple SQLite writes):
      // Keep priorAiFindings on Resume so interrupting Stage 7 never loses previous AI work,
      // and hydrate any existing triage decisions before saving.
      if (shouldInsertCarriedManual) {
        for (const carriedFinding of carriedHumanFindings) {
          this.db.addManualFinding(runId, carriedFinding);
        }
      }

      const stage6CombinedFindings = this.hydrateDecisionsFromDb(
        runId,
        deduplicateFindings([
          ...deterministicDelta.findings,
          ...priorAiFindings,
          ...carriedHumanFindings
        ]),
        priorDecisionsByFingerprint
      );

      run.duplicates = keptDuplicateMatches;
      run.consistencyMetrics = consistencyMetrics;
      run.findings = stage6CombinedFindings;
      run.previousRunId = deterministicDelta.previousRunId;
      run.deltaSummary = deterministicDeltaSummary;
      run.summary = attachFindingCountsAndSummary(
        parsedFiles,
        units,
        clusters,
        run.findings,
        consistencyMetrics
      );

      checkCancelled();
      if (req.provider !== 'ast-only') {
        // Persisted completed deterministic run
        run.architectureGraph = buildArchitectureGraphSafe(run);
        const persistedDeterministic = this.persistRun(run);
        // Streaming Review: emit partial run-updated before AI batches start so Desktop enters cockpit immediately
        this.emitRunUpdated(persistedDeterministic);
      }

      // ── Stage 7: Scoped AI Batches (Claude Code / Codex CLI) ─────────────
      let finalFindings = run.findings;
      const mergedAiIds = new Set<string>();

      if (req.provider !== 'ast-only') {
        this.emitProgress({
          runId,
          stage: 'running-ai-batches',
          percent: 66,
          message: `Starting scoped AI review batches (${req.provider})...`,
          findingsSoFar: countVisibleFindings(run.findings),
          timestamp: new Date().toISOString()
        });

        const guidelinesBundle = await loadGuidelinesForChange(repoPath, { ...pr, headCommitSha }).catch(() => null);
        const repoGuidelines = guidelinesBundle ? guidelinesBundle.resolveForFiles([], 3800) : '';
        const resolveGuidelinesForFiles = guidelinesBundle
          ? (fps: string[]) => guidelinesBundle.resolveForFiles(fps, 3800)
          : undefined;
        checkCancelled();

        // Framework packs refine the review; switching off the general AI rules still means no AI.
        const configuredAiRules = rules.filter((r) => r.engine === 'ai-scoped' && !r.requires);
        const allAiScopedDisabled =
          configuredAiRules.length > 0 && configuredAiRules.every((r) => !r.enabled);

        const allBatches: AiReviewBatch[] = allAiScopedDisabled
          ? []
          : buildReviewBatches(units, req.provider ?? 'claude-cli', req.smartScope ?? true);

        // Seed checkpoints for Resume, guarding against pre-fix crash states where a batch was
        // marked 'completed' with findingsCount > 0 in `batch_checkpoints` but its findings were
        // never persisted into `review_runs.data_json`.
        const stage7CheckpointMap = new Map<string, BatchCheckpoint>();
        for (const cp of resumeCheckpoints) {
          if (cp.batchId.startsWith('deepdive-')) continue;
          if (cp.status === 'completed' && (cp.findingsCount ?? 0) > 0) {
            const unitIdSet = new Set(cp.unitIds ?? []);
            const hasPersistedBatchFindings = priorAiFindings.some(
              (f) => f.source === cp.provider && unitIdSet.has(f.unitId)
            );
            if (!hasPersistedBatchFindings) {
              continue; // Re-run (hydrating from ai_unit_cache if present) so findings are recovered!
            }
          }
          stage7CheckpointMap.set(cp.batchId, cp);
        }

        const stage7Findings: Finding[] = [];
        let stage7Usage: AiTokenUsage = createEmptyAiUsage();
        const baseRunCostUsd = req.resumeRunId ? (run.aiUsage?.costUsd ?? 0) : 0;
        const pausedProviders = new Set<'claude-cli' | 'codex-cli'>();
        let rateLimitError: string | undefined;
        const budgetBlockedProviders = new Set<'claude-cli' | 'codex-cli'>();
        let completedBatchesCount = allBatches.filter(
          (b) => stage7CheckpointMap.get(b.batchId)?.status === 'completed'
        ).length;
        const totalBatchesCount = allBatches.length;

        const buildOrderedStage7Checkpoints = (
          deepDiveCheckpoints: BatchCheckpoint[]
        ): BatchCheckpoint[] => {
          const orderedStage7 = allBatches
            .map((b) => stage7CheckpointMap.get(b.batchId))
            .filter((cp): cp is BatchCheckpoint => Boolean(cp))
            .filter((cp) => !(budgetBlockedProviders.has(cp.provider) && cp.status === 'pending'));
          const seen = new Set(orderedStage7.map((cp) => cp.batchId));
          const merged = [...orderedStage7];
          for (const dd of deepDiveCheckpoints) {
            if (!seen.has(dd.batchId)) {
              seen.add(dd.batchId);
              merged.push(dd);
            }
          }
          return merged;
        };

        const persistStage7BatchIncremental = (
          batchUsageDelta: AiTokenUsage | undefined,
          auditorName: string,
          detail?: string
        ): void => {
          if (signal.aborted || this.deletedRunIds.has(runId)) return;
          const latestDbRun = this.db.getRun(runId);
          const currentManualFindings = this.db.getManualFindings(runId);
          const concurrentAiFindings = (latestDbRun?.findings ?? []).filter(
            (f) => f.source === 'claude-cli' || f.source === 'codex-cli'
          );
          const deepDiveCheckpoints = (latestDbRun?.checkpoints ?? []).filter((cp) =>
            cp.batchId.startsWith('deepdive-')
          );

          const mergedAiIncremental = applySuppressions(
            stripInlineIgnoredFindings(
              deduplicateFindings([...priorAiFindings, ...concurrentAiFindings, ...stage7Findings]),
              filesByPath
            ),
            suppressions
          );
          const incrementalDelta = applyIncrementalDelta(
            deduplicateFindings([...deterministicRawFindings, ...mergedAiIncremental]),
            previousRun
          );
          run.findings = this.hydrateDecisionsFromDb(
            runId,
            deduplicateFindings([...incrementalDelta.findings, ...currentManualFindings]),
            priorDecisionsByFingerprint
          );
          run.checkpoints = buildOrderedStage7Checkpoints(deepDiveCheckpoints);
          if (batchUsageDelta) {
            run.aiUsage = mergeAiUsage(latestDbRun?.aiUsage ?? run.aiUsage, batchUsageDelta);
          } else if (latestDbRun?.aiUsage) {
            run.aiUsage = latestDbRun.aiUsage;
          }
          run.summary = attachFindingCountsAndSummary(
            parsedFiles,
            units,
            clusters,
            run.findings,
            consistencyMetrics
          );

          const persistedIncremental = this.persistRun(run);
          const ratio = totalBatchesCount > 0 ? completedBatchesCount / totalBatchesCount : 1;
          const percent = Math.min(90, Math.round(66 + ratio * 24));
          this.emitProgress({
            runId,
            stage: 'running-ai-batches',
            percent,
            message: `AI batch ${completedBatchesCount}/${totalBatchesCount}: ${auditorName}`,
            detail,
            completedBatches: completedBatchesCount,
            totalBatches: totalBatchesCount,
            findingsSoFar: countVisibleFindings(run.findings),
            aiUsage: run.aiUsage,
            timestamp: new Date().toISOString()
          });
          this.emitRunUpdated(persistedIncremental);
        };

        const pendingBatches = allBatches.filter(
          (b) => stage7CheckpointMap.get(b.batchId)?.status !== 'completed'
        );

        const maxConcurrency = Math.max(1, Math.min(4, req.concurrency ?? 2));
        const runStage7Queue = async (
          queue: AiReviewBatch[],
          concurrency: number
        ): Promise<void> => {
          let cursor = 0;
          const worker = async (): Promise<void> => {
            while (cursor < queue.length) {
              if (signal.aborted || this.deletedRunIds.has(runId)) break;
              const batch = queue[cursor++];
              if (!batch) break;
              if (pausedProviders.has(batch.provider)) break;

              // Even after a provider hits a daily/monthly/per-run budget cap, never silently
              // drop subsequent 100%-cached batches (0 live tokens, $0, 0 CLI calls).
              if (budgetBlockedProviders.has(batch.provider)) {
                const currentBudget = this.db.getAiBudgetStatus();
                if (
                  currentBudget.settings.optimizations.unitDiffCache === false ||
                  currentBudget.cacheStats.cachedEntries === 0
                ) {
                  break;
                }
                const cacheProbe = estimateUnitsAiCost({
                  units,
                  preBuiltBatches: [batch],
                  provider: batch.provider,
                  db: this.db,
                  rules,
                  dna,
                  repoGuidelines: repoGuidelines || undefined,
                  resolveGuidelinesForFiles,
                  claudeModel: req.claudeModel,
                  codexModel: req.codexModel,
                  smartScope: false,
                  suppressions,
                  repoPath,
                  existingFindings: deterministicRawFindings,
                  changeIntent: pr.description
                });
                if (cacheProbe.cachedUnits === 0 || cacheProbe.estimatedBatches > 0) {
                  continue;
                }
              }

              const batchRes = await runAiBatches({
                runId,
                repoPath,
                repoName: run.repoName,
                units,
                batches: [batch],
                rules,
                dna,
                existingFindings: deterministicRawFindings,
                changeIntent: pr.description,
                provider: batch.provider,
                claudeModel: req.claudeModel,
                codexModel: req.codexModel,
                concurrency: 1,
                smartScope: false,
                existingCheckpoints: [],
                suppressions,
                repoGuidelines: repoGuidelines || undefined,
                resolveGuidelinesForFiles,
                initialRunCostUsd: baseRunCostUsd + stage7Usage.costUsd,
                db: this.db,
                signal,
                onCheckpoint: (cp) => {
                  stage7CheckpointMap.set(cp.batchId, cp);
                  const idx = run.checkpoints.findIndex((c) => c.batchId === cp.batchId);
                  if (idx >= 0) {
                    run.checkpoints[idx] = cp;
                  } else {
                    run.checkpoints.push(cp);
                  }
                }
              });

              if (signal.aborted || this.deletedRunIds.has(runId)) break;

              for (const cp of batchRes.checkpoints) {
                stage7CheckpointMap.set(cp.batchId, cp);
              }
              if (batchRes.findings.length > 0) {
                stage7Findings.push(...batchRes.findings);
              }
              stage7Usage = mergeAiUsage(stage7Usage, batchRes.usage);

              const batchCp = stage7CheckpointMap.get(batch.batchId);
              if (batchRes.pausedRateLimit || batchCp?.status === 'paused-rate-limit') {
                pausedProviders.add(batch.provider);
                rateLimitError = batchRes.rateLimitError ?? batchCp?.error ?? rateLimitError;
                persistStage7BatchIncremental(
                  batchRes.usage,
                  batch.auditorName,
                  rateLimitError
                );
                break;
              }

              const hitBudgetBlock =
                Boolean(batchRes.usage.budgetNotice) &&
                batchCp?.status !== 'completed' &&
                batchRes.findings.length === 0 &&
                batchRes.usage.cachedUnits === 0 &&
                batchRes.usage.liveBatches === 0;
              if (hitBudgetBlock) {
                budgetBlockedProviders.add(batch.provider);
                persistStage7BatchIncremental(
                  batchRes.usage,
                  batch.auditorName,
                  batchRes.usage.budgetNotice
                );
                continue;
              }

              if (batchCp?.status === 'completed' || batchCp?.status === 'failed') {
                completedBatchesCount++;
              }

              const detail =
                batchCp?.status === 'failed'
                  ? `Batch failed: ${(batchCp.error ?? 'Unknown error').slice(0, 120)}`
                  : batchRes.usage.cachedUnits > 0 && batchRes.usage.liveBatches === 0
                    ? `Cache hit (${batchRes.usage.cachedUnits} unit)`
                    : batchRes.usage.budgetNotice;
              persistStage7BatchIncremental(batchRes.usage, batch.auditorName, detail);
            }
          };

          const workers = Array.from(
            { length: Math.min(concurrency, Math.max(1, queue.length)) },
            () => worker()
          );
          await Promise.all(workers);
        };

        if (pendingBatches.length > 0) {
          if (req.provider === 'both') {
            const claudeQueue = pendingBatches.filter((b) => b.provider === 'claude-cli');
            const codexQueue = pendingBatches.filter((b) => b.provider === 'codex-cli');
            await Promise.all([
              claudeQueue.length > 0 ? runStage7Queue(claudeQueue, maxConcurrency) : Promise.resolve(),
              codexQueue.length > 0 ? runStage7Queue(codexQueue, maxConcurrency) : Promise.resolve()
            ]);
          } else {
            await runStage7Queue(pendingBatches, maxConcurrency);
          }
        }

        checkCancelled();

        const pausedRateLimit = pausedProviders.size > 0;
        if (pausedRateLimit) {
          for (const batch of allBatches) {
            const cp = stage7CheckpointMap.get(batch.batchId);
            if (!cp || cp.status === 'pending' || cp.status === 'running') {
              const pausedCp: BatchCheckpoint = {
                batchId: batch.batchId,
                provider: batch.provider,
                auditorName: batch.auditorName,
                unitIds: batch.units.map((u) => u.id),
                status: 'paused-rate-limit',
                findingsCount: cp?.findingsCount ?? 0,
                durationMs: cp?.durationMs,
                error: rateLimitError,
                updatedAt: new Date().toISOString()
              };
              stage7CheckpointMap.set(batch.batchId, pausedCp);
              this.db.saveCheckpoint(runId, pausedCp);
            }
          }
        }

        const challenged = new Map<string, Finding>();
        if (req.provider === 'both' && !pausedRateLimit && !budgetBlockedProviders.size && stage7Usage.liveBatches) {
          // Reuse the same budget, cancellation and accounting paths as the primary review.
          const candidates = deduplicateFindings([...deterministicRawFindings, ...stage7Findings])
            .filter(f => !f.shadow && f.decision === 'pending' && (f.source === 'claude-cli' || f.source === 'codex-cli'));
          critiqueLoop: for (const original of allBatches) {
            const selected = candidates.filter(f => f.source === original.provider &&
              original.units.some(u => u.id === f.unitId) && !challenged.has(f.id));
            for (let i = 0; i < selected.length; i += 8) {
              checkCancelled();
              const targets = selected.slice(i, i + 8);
              const provider = original.provider === 'codex-cli' ? 'claude-cli' : 'codex-cli';
              const batch: AiReviewBatch = {...original, provider, batchId:'critique-' + original.batchId + '-' + i,
                auditorName:'Phản biện độc lập', units:original.units.filter(u => targets.some(f=>f.unitId===u.id))};
              const result = await runAiBatches({
                runId, repoPath, repoName:run.repoName, units:batch.units, batches:[batch], rules, dna,
                existingFindings:deterministicRawFindings, provider, claudeModel:req.claudeModel, codexModel:req.codexModel,
                smartScope:false, customFocus:critiqueFocus(targets), critiqueTargets:targets,
                resolveGuidelinesForFiles, initialRunCostUsd:baseRunCostUsd+stage7Usage.costUsd, db:this.db, signal
              });
              checkCancelled();
              for (const f of targets) challenged.set(f.id,f);
              stage7Usage = mergeAiUsage(stage7Usage,result.usage);
              persistStage7BatchIncremental(result.usage,batch.auditorName,result.usage.budgetNotice);
              if (result.pausedRateLimit || result.usage.budgetNotice) break critiqueLoop;
            }
          }
        }

        const candidatesForProof = deduplicateFindings([...deterministicRawFindings, ...stage7Findings]);
        const distinct = new Set(candidatesForProof.map((f) => f.id));
        // A copy of a finding from another auditor must not outlive the verdict on the one that was tried.
        const copies = new Set(stage7Findings.filter((f) => !distinct.has(f.id)).map((f) => f.id));
        const proofs = await this.proveAiFindings({
          closed: pausedRateLimit || budgetBlockedProviders.size > 0,
          findings: candidatesForProof,
          run, rules, dna, head: headReader, files: filesByPath, stackOf: (file) => profile.stackOf(file).stack,
          resolveGuidelinesForFiles, models: req, signal, concurrency: maxConcurrency,
          spentUsd: () => baseRunCostUsd + stage7Usage.costUsd,
          onUsage: (usage) => {
            stage7Usage = mergeAiUsage(stage7Usage, usage);
            persistStage7BatchIncremental(usage, 'Kiểm chứng', usage.budgetNotice);
          }
        });
        checkCancelled();
        const settle = (f: Finding): Finding => ({ ...f, ...proofs.get(f.id) });

        // Reload latest SQLite state so concurrent Unit AI Review (`deepdive-*`) findings,
        // checkpoints, manual comments & user triage decisions are 100% preserved!
        const latestDbAtStage8 = this.db.getRun(runId);
        const concurrentAiAtStage8 = (latestDbAtStage8?.findings ?? []).filter(
          (f) => f.source === 'claude-cli' || f.source === 'codex-cli'
        );
        const deepDiveCheckpointsAtStage8 = (latestDbAtStage8?.checkpoints ?? []).filter((cp) =>
          cp.batchId.startsWith('deepdive-')
        );
        for (const f of [...concurrentAiAtStage8, ...stage7Findings]) mergedAiIds.add(f.id);
        run.checkpoints = buildOrderedStage7Checkpoints(deepDiveCheckpointsAtStage8);
        if (latestDbAtStage8?.aiUsage) {
          run.aiUsage = latestDbAtStage8.aiUsage;
        }

        // ── Stage 8: Verifying & Merging ───────────────────────────────────
        const mergedAi = applySuppressions(
          stripInlineIgnoredFindings(
            deduplicateFindings([...priorAiFindings, ...concurrentAiAtStage8, ...stage7Findings].filter((f) => !copies.has(f.id)).map(settle)),
            filesByPath
          ),
          suppressions
        );
        const mergedAllRaw = deduplicateFindings([...deterministicRawFindings, ...mergedAi]);

        this.emitProgress({
          runId,
          stage: 'verifying',
          percent: 93,
          message: 'Đang xác thực kết quả AI, lọc báo sai & tính điểm sức khỏe PR...',
          findingsSoFar: countVisibleFindings(mergedAllRaw),
          aiUsage: run.aiUsage,
          timestamp: new Date().toISOString()
        });

        for (const f of mergedAllRaw) {
          const exam = challenged.get(f.id)?.crossExam;
          if (exam && !proofs.has(f.id)) f.crossExam = exam;
        }
        const finalDelta = applyIncrementalDelta(mergedAllRaw, previousRun);
        // Reload latest manual comments AND latest user triage decisions from SQLite
        // so triage performed during Streaming Live Review is never wiped!
        const currentManualFindings = this.db.getManualFindings(runId);
        finalFindings = this.hydrateDecisionsFromDb(
          runId,
          deduplicateFindings([...finalDelta.findings, ...currentManualFindings]),
          priorDecisionsByFingerprint
        );
        run.findings = finalFindings;
        run.previousRunId = finalDelta.previousRunId;
        run.deltaSummary = finalDelta.deltaSummary
          ? {
              ...finalDelta.deltaSummary,
              carriedOverHuman: currentManualFindings.length
            }
          : undefined;
        run.summary = attachFindingCountsAndSummary(
          parsedFiles,
          units,
          clusters,
          finalFindings,
          consistencyMetrics
        );

        if (pausedRateLimit) {
          checkCancelled();
          run.status = 'paused-rate-limit';
          run.error =
            rateLimitError ??
            'Subscription rate limit reached. Click Resume once quota resets.';
          // Persisted paused-rate-limit run
          run.architectureGraph = buildArchitectureGraphSafe(run);
          const persistedPaused = this.persistRun(run);
          this.emitProgress({
            runId,
            stage: 'paused-rate-limit',
            percent: 95,
            message: 'Paused due to CLI rate limit. Checkpoints saved — resume anytime.',
            detail: run.error,
            completedBatches: run.checkpoints.filter(
              (c) => !c.batchId.startsWith('deepdive-') && c.status === 'completed'
            ).length,
            totalBatches: allBatches.length,
            findingsSoFar: countVisibleFindings(finalFindings),
            aiUsage: run.aiUsage,
            timestamp: new Date().toISOString()
          });
          this.emitRunUpdated(persistedPaused);
          return;
        }
      }

      // ── Stage 9: Completed ───────────────────────────────────────────────
      checkCancelled();
      if (req.provider === 'ast-only') {
        this.emitProgress({
          runId,
          stage: 'verifying',
          percent: 93,
          message: 'Đang tổng hợp kết quả phân tích tĩnh và lưu phiên review…',
          findingsSoFar: countVisibleFindings(finalFindings),
          timestamp: new Date().toISOString()
        });
      }
      // Final reload of latest decisions, manual findings & any concurrent Unit AI Review findings
      const latestDbAtComplete = this.db.getRun(runId);
      const latestManualAtComplete = this.db.getManualFindings(runId);
      const concurrentAiAtComplete = (latestDbAtComplete?.findings ?? []).filter(
        // The database still holds the version saved before proof and suppressions; only newer findings count here.
        (f) => (f.source === 'claude-cli' || f.source === 'codex-cli') && !mergedAiIds.has(f.id)
      );
      if (latestDbAtComplete?.checkpoints) {
        const existingCpIds = new Set(run.checkpoints.map((cp) => cp.batchId));
        for (const cp of latestDbAtComplete.checkpoints) {
          if (cp.batchId.startsWith('deepdive-') && !existingCpIds.has(cp.batchId)) {
            run.checkpoints.push(cp);
          }
        }
      }
      if (latestDbAtComplete?.aiUsage && !run.aiUsage) {
        run.aiUsage = latestDbAtComplete.aiUsage;
      }
      const nonHumanFinal = finalFindings.filter((f) => f.source !== 'human');
      finalFindings = this.hydrateDecisionsFromDb(
        runId,
        deduplicateFindings([...nonHumanFinal, ...concurrentAiAtComplete, ...latestManualAtComplete]),
        priorDecisionsByFingerprint
      );

      const stats = new Map<string, ReturnType<PrismDatabase['getRulePrecisionStats']>>();
      for (const f of finalFindings) {
        if (!f.shadow && (f.source === 'claude-cli' || f.source === 'codex-cli')) {
          if (!stats.has(f.source)) stats.set(f.source,this.db.getRulePrecisionStats(repoPath,f.source,runId));
          calibrate(f,stats.get(f.source)?.[f.ruleId]);
        }
        const file = filesByPath.get(f.filePath);
        if (file && (f.ruleId === 'ts-guard-change' || f.issueKind === 'guard' || f.issueKind === 'boundary')) {
          f.conditionTest = conditionTest(file,f.line);
        }
      }
      run.findings = finalFindings;
      run.summary = attachFindingCountsAndSummary(
        parsedFiles,
        units,
        clusters,
        finalFindings,
        consistencyMetrics
      );
      run.status = 'completed';
      run.completedAt = new Date().toISOString();
      run.error = undefined;
      run.architectureGraph = buildArchitectureGraphSafe(run);
      checkCancelled();
      const persistedDone = this.persistRun(run);
      const visibleFinalCount = countVisibleFindings(finalFindings);

      this.emitProgress({
        runId,
        stage: 'completed',
        percent: 100,
        message: `Hoàn tất phân tích — Điểm ${run.summary.healthScore}/100 (${visibleFinalCount} vấn đề trên ${run.summary.logicalUnits} nhóm)`,
        findingsSoFar: visibleFinalCount,
        aiUsage: run.aiUsage,
        timestamp: new Date().toISOString()
      });
      this.emitRunUpdated(persistedDone);
    } catch (err) {
      if (signal.aborted || this.deletedRunIds.has(runId)) {
        return; // cancelRun / markRunDeleted already handled status and cleanup
      }
      const message = err instanceof Error ? err.message : String(err);
      run.status = 'failed';
      run.completedAt = new Date().toISOString();
      run.error = message;
      const persistedErr = this.persistRun(run);

      this.emitProgress({
        runId,
        stage: 'error',
        percent: 100,
        message: `Review failed: ${message}`,
        timestamp: new Date().toISOString()
      });
      this.emitRunUpdated(persistedErr);
    }
  }
}
