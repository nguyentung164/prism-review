import crypto from 'node:crypto';
import {
  AI_REVIEW_BATCH_SCHEMA,
  type AngularUnit,
  type BatchCheckpoint,
  type FalsePositiveSuppression,
  type Finding,
  type FindingCategory,
  type FindingSeverity,
  type ParsedFileDiff,
  type RepoAsset,
  type RepoDNA,
  type ReviewProvider,
  type ReviewRule,
  type RiskTier
} from '@prism/shared';
import { matchesRuleGlobs } from '../rules/loader.js';
import type { PrismDatabase } from '../storage/db.js';
import { runClaudeStructured } from './claude-cli.js';
import { runCodexStructured } from './codex-cli.js';
import { RateLimitError, type AiCliProvider } from './provider.js';

const MAX_BATCH_PROMPT_BYTES = 24_000;
const MAX_UNITS_PER_BATCH = 4;
const MAX_FILE_DIFF_CHARS = 5_500;

interface RawAiFinding {
  filePath: string;
  line: number;
  endLine?: number;
  category: 'duplicate' | 'structure' | 'consistency' | 'ai-logic' | 'security';
  severity: 'critical' | 'high' | 'medium' | 'low';
  ruleId: string;
  title: string;
  message: string;
  suggestion: string;
  evidenceQuote?: string;
  confidence: number;
}

interface RawAiBatchResponse {
  unitSummary?: string;
  findings?: RawAiFinding[];
}

export interface AiReviewBatch {
  batchId: string;
  provider: AiCliProvider;
  auditorName: string;
  auditorFocus: string;
  units: AngularUnit[];
  estimatedBytes: number;
}

export interface RunAiBatchesOptions {
  runId: string;
  repoPath: string;
  units: AngularUnit[];
  rules: ReviewRule[];
  dna: RepoDNA;
  existingFindings: Finding[];
  provider: Exclude<ReviewProvider, 'ast-only'>;
  /** Optional pre-built batches (e.g. for on-demand single-unit deep dive) */
  batches?: AiReviewBatch[];
  claudeModel?: string;
  codexModel?: string;
  concurrency?: number;
  smartScope?: boolean;
  existingCheckpoints?: BatchCheckpoint[];
  /** Optional repo false-positive suppressions injected as negative few-shot examples */
  suppressions?: FalsePositiveSuppression[];
  /** Optional 1-line Tech Lead priority focus directive (e.g. from deep-dive AI review) */
  customFocus?: string;
  /** Optional combined repository guidelines (CLAUDE.md / REVIEW.md / AGENTS.md / .cursor/rules) */
  repoGuidelines?: string;
  db: PrismDatabase;
  signal?: AbortSignal;
  onProgress?: (info: {
    completedBatches: number;
    totalBatches: number;
    batchId: string;
    auditorName: string;
    findingsSoFar: number;
    detail?: string;
  }) => void;
  onCheckpoint?: (cp: BatchCheckpoint) => void;
}

export interface RunAiBatchesResult {
  findings: Finding[];
  checkpoints: BatchCheckpoint[];
  pausedRateLimit: boolean;
  rateLimitError?: string;
}

const RISK_ORDER: Record<RiskTier, number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
  noise: 4
};

const SEVERITY_RANK: Record<FindingSeverity, number> = {
  critical: 4,
  high: 3,
  medium: 2,
  low: 1,
  info: 0
};

function renderFileDiffWithLines(file: ParsedFileDiff, maxChars = MAX_FILE_DIFF_CHARS): string {
  const header = `### FILE: ${file.path} (${file.status}, role=${file.role}, +${file.additions}/-${file.deletions})`;
  if (file.isBinary) {
    return `${header}\n[binary file omitted]`;
  }
  if (file.hunks.length === 0) {
    return `${header}\n[no text hunks]`;
  }

  const lines: string[] = [header];
  let charCount = header.length;

  for (const hunk of file.hunks) {
    const hunkLine = hunk.header;
    if (charCount + hunkLine.length > maxChars) {
      lines.push('... [remaining hunks truncated for prompt budget] ...');
      break;
    }
    lines.push(hunkLine);
    charCount += hunkLine.length + 1;

    for (const dl of hunk.lines) {
      let formatted: string;
      if (dl.type === 'add') {
        const ln = dl.newLineNumber !== null ? `L${dl.newLineNumber}` : 'L?';
        formatted = `+ ${ln.padEnd(5)} | ${dl.content}`;
      } else if (dl.type === 'del') {
        formatted = `-       | ${dl.content}`;
      } else {
        const ln = dl.newLineNumber !== null ? `L${dl.newLineNumber}` : 'L?';
        formatted = `  ${ln.padEnd(5)} | ${dl.content}`;
      }

      if (charCount + formatted.length > maxChars) {
        lines.push('... [hunk truncated for prompt budget] ...');
        charCount = maxChars + 1;
        break;
      }
      lines.push(formatted);
      charCount += formatted.length + 1;
    }

    if (charCount > maxChars) break;
  }

  return lines.join('\n');
}

function estimateUnitDiffBytes(unit: AngularUnit): number {
  let bytes = 350;
  for (const f of unit.files) {
    if (f.isNoise || f.isBinary) continue;
    let fileChars = 120;
    for (const h of f.hunks) {
      for (const l of h.lines) {
        fileChars += l.content.length + 14;
      }
    }
    bytes += Math.min(fileChars, MAX_FILE_DIFF_CHARS);
  }
  return bytes;
}

export function buildReviewBatches(
  units: AngularUnit[],
  provider: Exclude<ReviewProvider, 'ast-only'>,
  smartScope = true
): AiReviewBatch[] {
  const nonNoise = units.filter((u) => u.riskTier !== 'noise' && u.files.some((f) => !f.isNoise));

  let scoped = nonNoise;
  if (smartScope) {
    const highMedium = nonNoise.filter(
      (u) => u.riskTier === 'critical' || u.riskTier === 'high' || u.riskTier === 'medium'
    );
    scoped = highMedium.length > 0 ? highMedium : nonNoise.slice(0, 8);
  }

  // Sort by riskTier (critical -> high -> medium -> low), then cluster, then riskScore desc
  const sorted = [...scoped].sort((a, b) => {
    const tierDiff = RISK_ORDER[a.riskTier] - RISK_ORDER[b.riskTier];
    if (tierDiff !== 0) return tierDiff;
    if (b.riskScore !== a.riskScore) return b.riskScore - a.riskScore;
    return a.featureCluster.localeCompare(b.featureCluster);
  });

  // Pack 2-4 related units per group keeping total prompt <= ~24KB (reserve ~5KB for DNA + rules)
  const diffBudgetBytes = MAX_BATCH_PROMPT_BYTES - 5_500;
  const groups: Array<{ units: AngularUnit[]; bytes: number; maxRisk: RiskTier }> = [];

  for (const unit of sorted) {
    const unitBytes = estimateUnitDiffBytes(unit);

    // Prefer joining an existing group with the same featureCluster if room permits
    let placed = false;
    for (const g of groups) {
      if (
        g.units.length < MAX_UNITS_PER_BATCH &&
        g.bytes + unitBytes <= diffBudgetBytes &&
        g.units.some((u) => u.featureCluster === unit.featureCluster)
      ) {
        g.units.push(unit);
        g.bytes += unitBytes;
        if (RISK_ORDER[unit.riskTier] < RISK_ORDER[g.maxRisk]) {
          g.maxRisk = unit.riskTier;
        }
        placed = true;
        break;
      }
    }

    if (!placed) {
      // Try joining the last group if it has < 2 units and fits in budget
      const last = groups[groups.length - 1];
      if (
        last &&
        last.units.length < MAX_UNITS_PER_BATCH &&
        last.bytes + unitBytes <= diffBudgetBytes &&
        Math.abs(RISK_ORDER[last.maxRisk] - RISK_ORDER[unit.riskTier]) <= 1
      ) {
        last.units.push(unit);
        last.bytes += unitBytes;
        if (RISK_ORDER[unit.riskTier] < RISK_ORDER[last.maxRisk]) {
          last.maxRisk = unit.riskTier;
        }
      } else {
        groups.push({
          units: [unit],
          bytes: unitBytes,
          maxRisk: unit.riskTier
        });
      }
    }
  }

  const batches: AiReviewBatch[] = [];
  let idx = 1;

  for (const g of groups) {
    const clusterLabel = Array.from(new Set(g.units.map((u) => u.featureCluster)))
      .slice(0, 2)
      .join('+');

    if (provider === 'claude-cli') {
      batches.push({
        batchId: `batch-${String(idx++).padStart(2, '0')}-claude`,
        provider: 'claude-cli',
        auditorName: `Claude Angular Auditor (${clusterLabel})`,
        auditorFocus:
          'Business logic correctness, Angular reactivity (RxJS/Signals/OnPush), architecture boundaries, and Repo DNA reuse.',
        units: g.units,
        estimatedBytes: g.bytes + 5_000
      });
    } else if (provider === 'codex-cli') {
      batches.push({
        batchId: `batch-${String(idx++).padStart(2, '0')}-codex`,
        provider: 'codex-cli',
        auditorName: `Codex Deep Auditor (${clusterLabel})`,
        auditorFocus:
          'Edge cases, race conditions, null/undefined safety, security/auth guards, API contracts, and template-to-TS mismatches.',
        units: g.units,
        estimatedBytes: g.bytes + 5_000
      });
    } else {
      // 'both': dual auditors on critical/high groups (or small PRs <= 4 groups); alternate on medium/low
      const runDual = g.maxRisk === 'critical' || g.maxRisk === 'high' || groups.length <= 4;
      if (runDual) {
        batches.push({
          batchId: `batch-${String(idx++).padStart(2, '0')}-claude-arch`,
          provider: 'claude-cli',
          auditorName: `Claude Architecture & Logic (${clusterLabel})`,
          auditorFocus:
            'Business logic flows, Angular state/reactivity (Signals/RxJS), Repo DNA reuse, and component-template cohesion.',
          units: g.units,
          estimatedBytes: g.bytes + 5_000
        });
        batches.push({
          batchId: `batch-${String(idx++).padStart(2, '0')}-codex-edge`,
          provider: 'codex-cli',
          auditorName: `Codex Edge-Cases & Security (${clusterLabel})`,
          auditorFocus:
            'Edge cases, race conditions, double-submit bugs, null dereference, XSS/AuthGuard/token security, and breaking API contracts.',
          units: g.units,
          estimatedBytes: g.bytes + 5_000
        });
      } else {
        const useClaude = idx % 2 === 1;
        batches.push({
          batchId: `batch-${String(idx++).padStart(2, '0')}-${useClaude ? 'claude' : 'codex'}`,
          provider: useClaude ? 'claude-cli' : 'codex-cli',
          auditorName: useClaude
            ? `Claude Architecture & Logic (${clusterLabel})`
            : `Codex Edge-Cases & Security (${clusterLabel})`,
          auditorFocus: useClaude
            ? 'Business logic, Angular reactivity, and Repo DNA reuse.'
            : 'Edge cases, race conditions, null safety, and security.',
          units: g.units,
          estimatedBytes: g.bytes + 5_000
        });
      }
    }
  }

  return batches;
}

function selectRelevantRules(units: AngularUnit[], rules: ReviewRule[]): ReviewRule[] {
  const aiRules = rules.filter((r) => r.enabled && r.engine === 'ai-scoped');
  const batchFiles = units.flatMap((u) => u.files.filter((f) => !f.isNoise));
  const combinedDiffText = batchFiles
    .flatMap((f) => f.hunks.flatMap((h) => h.lines.map((l) => l.content)))
    .join('\n')
    .toLowerCase();

  const matched: ReviewRule[] = [];
  for (const rule of aiRules) {
    const globMatch = batchFiles.some((f) => matchesRuleGlobs(f.path, rule.globs, rule.excludeGlobs));
    if (!globMatch) continue;

    if (rule.triggers && rule.triggers.length > 0) {
      const triggerHit = rule.triggers.some((t) => combinedDiffText.includes(t.toLowerCase()));
      if (!triggerHit) continue;
    }
    matched.push(rule);
  }

  // Fallback: if trigger filter excluded all ai-scoped rules, include glob-matching ones
  if (matched.length === 0) {
    for (const rule of aiRules) {
      if (batchFiles.some((f) => matchesRuleGlobs(f.path, rule.globs, rule.excludeGlobs))) {
        matched.push(rule);
      }
    }
  }

  return matched;
}

function selectRelevantDnaAssets(units: AngularUnit[], dna: RepoDNA): RepoAsset[] {
  const sharedAssets = dna.assets.filter((a) => a.isSharedLocation);
  if (sharedAssets.length <= 25) return sharedAssets;

  const batchWords = new Set<string>();
  for (const u of units) {
    for (const part of u.name.split(/[^a-zA-Z0-9]+/)) {
      if (part.length >= 3) batchWords.add(part.toLowerCase());
    }
    for (const f of u.files) {
      for (const part of f.path.split(/[^a-zA-Z0-9]+/)) {
        if (part.length >= 3) batchWords.add(part.toLowerCase());
      }
    }
  }

  const scored = sharedAssets.map((asset) => {
    let score = asset.kind === 'constant' || asset.kind === 'enum' || asset.kind === 'helper' ? 2 : 1;
    const nameLower = asset.name.toLowerCase();
    for (const w of batchWords) {
      if (nameLower.includes(w) || asset.filePath.toLowerCase().includes(w)) {
        score += 5;
      }
    }
    return { asset, score };
  });

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, 25).map((s) => s.asset);
}

function selectRecentSuppressions(
  suppressions: FalsePositiveSuppression[] | undefined,
  maxCount = 5
): FalsePositiveSuppression[] {
  if (!suppressions || suppressions.length === 0) return [];
  return [...suppressions]
    .sort((a, b) => {
      const ta = Date.parse(a.createdAt || '');
      const tb = Date.parse(b.createdAt || '');
      if (Number.isFinite(tb) && Number.isFinite(ta)) return tb - ta;
      return 0;
    })
    .slice(0, maxCount);
}

function buildPrompts(
  batch: AiReviewBatch,
  rules: ReviewRule[],
  dna: RepoDNA,
  existingFindings: Finding[],
  suppressions?: FalsePositiveSuppression[],
  customFocus?: string,
  repoGuidelines?: string
): { systemPrompt: string; userPrompt: string } {
  const systemPrompt = [
    'You are PrismReview, a Principal Angular & TypeScript Code Review Auditor.',
    `Auditor Role: ${batch.auditorName}.`,
    `Primary Focus: ${batch.auditorFocus}`,
    '',
    'STRICT VERIFICATION RULES:',
    '1. Report ONLY real, high-signal bugs, security risks, architecture violations, or genuine Repo DNA duplication.',
    '2. NEVER report formatting, style nitpicks, missing comments, or things already caught in the "ALREADY DETECTED" list or matching "KNOWN FALSE POSITIVES".',
    '3. EVERY finding MUST reference an exact relative `filePath` from the provided diff and an exact `line` number shown with `L<number>` on the RIGHT side (`+ L...` or `  L...`).',
    '4. EVERY finding MUST include `evidenceQuote`: an exact verbatim substring (>= 8 chars) copied directly from that offending line in the provided diff hunk. Findings whose `evidenceQuote` does not appear verbatim in the diff are automatically discarded.',
    '5. Use ONLY a `ruleId` from the ACTIVE SCOPED REVIEW RULES list, or `"ai-logic"` / `"security"`. NEVER invent arbitrary rule IDs.',
    '6. NEVER invent or guess file paths or line numbers. If you have no high-confidence issues, return an empty `findings: []` array.',
    '7. Write crisp, actionable explanations in Vietnamese (technical terms in English are great) and concrete fix suggestions.',
    '8. Output MUST strictly match the provided JSON schema.'
  ].join('\n');

  const gp = dna.goldenPatterns;
  const relevantAssets = selectRelevantDnaAssets(batch.units, dna);
  const batchFilePaths = new Set(batch.units.flatMap((u) => u.files.map((f) => f.path)));
  const alreadyFound = existingFindings.filter((f) => batchFilePaths.has(f.filePath));
  const recentFalsePositives = selectRecentSuppressions(suppressions, 5);

  const sections: string[] = [];

  // 0. Tech Lead Priority Focus (when requested via 1-line AI deep-dive)
  if (customFocus && customFocus.trim().length > 0) {
    sections.push(
      `## TECH LEAD PRIORITY FOCUS\n${customFocus.trim()}\nPrioritize investigating this exact concern thoroughly across all files in this batch while still flagging any critical bugs or security issues.`
    );
  }

  // 1. Repo DNA context
  sections.push(
    [
      '## REPO DNA & GOLDEN PATTERNS',
      `- DI style: ${gp.diStyle} | State: ${gp.stateStyle} | Control Flow: ${gp.controlFlowStyle} | ChangeDetection: ${gp.changeDetectionDefault} | Components: ${gp.componentStyle}`,
      gp.baseApiServiceName ? `- Base API Service: ${gp.baseApiServiceName}` : '',
      gp.sharedConstantsDirs.length > 0
        ? `- Shared Constants dirs: ${gp.sharedConstantsDirs.join(', ')}`
        : '',
      gp.sharedUtilsDirs.length > 0 ? `- Shared Utils dirs: ${gp.sharedUtilsDirs.join(', ')}` : '',
      gp.sharedModelsDirs.length > 0 ? `- Shared Models dirs: ${gp.sharedModelsDirs.join(', ')}` : '',
      relevantAssets.length > 0
        ? `- Key existing shared assets (${relevantAssets.length}):\n` +
          relevantAssets
            .map(
              (a) =>
                `  * [${a.kind}] ${a.name} (${a.filePath}:${a.line})${a.literalValues.length > 0 ? ` values=[${a.literalValues.slice(0, 6).join(', ')}]` : ''}`
            )
            .join('\n')
        : ''
    ]
      .filter(Boolean)
      .join('\n')
  );

  // 1b. Project Guidelines (CLAUDE.md / REVIEW.md / AGENTS.md / .cursor/rules)
  if (repoGuidelines && repoGuidelines.trim().length > 0) {
    const trimmedGuidelines = repoGuidelines.trim();
    const boundedGuidelines =
      trimmedGuidelines.length > 3500
        ? `${trimmedGuidelines.slice(0, 3497).trimEnd()}...`
        : trimmedGuidelines;
    sections.push(
      `## PROJECT GUIDELINES (CLAUDE.md / REVIEW.md)\nFollow these repository standards when auditing this batch:\n${boundedGuidelines}`
    );
  }

  // 2. Scoped AI Rules
  if (rules.length > 0) {
    sections.push(
      '## ACTIVE SCOPED REVIEW RULES\n' +
        rules
          .map(
            (r) =>
              `- [${r.id}] (${r.severity}, ${r.category}) ${r.name}: ${r.promptInstruction || r.description}`
          )
          .join('\n')
    );
  }

  // 2b. Negative Few-Shot: Recent Team False Positives
  if (recentFalsePositives.length > 0) {
    sections.push(
      '## KNOWN FALSE POSITIVES (DO NOT FLAG SIMILAR PATTERNS)\n' +
        recentFalsePositives
          .map((sup) => {
            const snippetPart = sup.symbolOrSnippet
              ? ` | code: \`${sup.symbolOrSnippet.slice(0, 90)}\``
              : '';
            return `- [${sup.ruleId}] (${sup.filePattern}${sup.scope ? `, scope=${sup.scope}` : ''})${snippetPart} — Reason: ${sup.reason}`;
          })
          .join('\n')
    );
  }

  // 3. Already detected deterministic findings (do NOT duplicate!)
  if (alreadyFound.length > 0) {
    sections.push(
      '## ALREADY DETECTED BY AST / REPO-DNA (DO NOT DUPLICATE THESE)\n' +
        alreadyFound
          .slice(0, 30)
          .map((f) => `- ${f.filePath}:${f.line} [${f.ruleId}] ${f.title}`)
          .join('\n')
    );
  }

  // 4. Angular Units & Paired Diffs
  const unitBlocks: string[] = [];
  for (const unit of batch.units) {
    const callers =
      unit.blastRadius.length > 0
        ? `Blast radius (${unit.blastRadius.length} callers): ` +
          unit.blastRadius
            .slice(0, 5)
            .map((c) => `${c.filePath}:${c.line} (${c.symbol})`)
            .join(', ')
        : 'Blast radius: none detected';

    const fileDiffs = unit.files
      .filter((f) => !f.isNoise)
      .map((f) => renderFileDiffWithLines(f))
      .join('\n\n');

    unitBlocks.push(
      [
        `## UNIT: ${unit.name} [kind=${unit.kind}, cluster=${unit.featureCluster}, risk=${unit.riskTier} (${unit.riskScore})]`,
        unit.riskReasons.length > 0 ? `Risk signals: ${unit.riskReasons.join('; ')}` : '',
        callers,
        fileDiffs
      ]
        .filter(Boolean)
        .join('\n')
    );
  }

  sections.push(unitBlocks.join('\n\n---\n\n'));

  let userPrompt = sections.join('\n\n');
  if (Buffer.byteLength(userPrompt, 'utf8') > MAX_BATCH_PROMPT_BYTES) {
    userPrompt =
      userPrompt.slice(0, MAX_BATCH_PROMPT_BYTES - 120) +
      '\n\n... [prompt truncated at 24KB limit; review only the complete lines shown above]';
  }

  return { systemPrompt, userPrompt };
}

interface FileLineIndex {
  file: ParsedFileDiff;
  unitId: string;
  addedLines: Set<number>;
  hunkLines: Set<number>;
  lineContent: Map<number, string>;
}

function buildBatchFileIndex(units: AngularUnit[]): Map<string, FileLineIndex> {
  const index = new Map<string, FileLineIndex>();

  for (const unit of units) {
    for (const file of unit.files) {
      const addedLines = new Set<number>();
      const hunkLines = new Set<number>();
      const lineContent = new Map<number, string>();

      for (const hunk of file.hunks) {
        for (const dl of hunk.lines) {
          if (dl.newLineNumber !== null) {
            hunkLines.add(dl.newLineNumber);
            lineContent.set(dl.newLineNumber, dl.content);
            if (dl.type === 'add') {
              addedLines.add(dl.newLineNumber);
            }
          }
        }
      }

      const normPath = file.path.replace(/\\/g, '/').replace(/^\.\//, '');
      index.set(normPath, {
        file,
        unitId: unit.id,
        addedLines,
        hunkLines,
        lineContent
      });
    }
  }

  return index;
}

function resolveBatchFile(
  rawPath: string,
  index: Map<string, FileLineIndex>
): FileLineIndex | null {
  if (!rawPath || typeof rawPath !== 'string') return null;
  const cleaned = rawPath.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\//, '');
  const exact = index.get(cleaned);
  if (exact) return exact;

  // Unique suffix match fallback
  const suffixMatches: FileLineIndex[] = [];
  for (const [k, v] of index.entries()) {
    if (k.endsWith('/' + cleaned) || cleaned.endsWith('/' + k)) {
      suffixMatches.push(v);
    }
  }
  return suffixMatches.length === 1 ? suffixMatches[0] : null;
}

function snapValidDiffLine(requestedLine: number, fileIdx: FileLineIndex): number | null {
  if (!Number.isFinite(requestedLine) || requestedLine < 1) return null;
  const line = Math.round(requestedLine);

  if (fileIdx.addedLines.has(line)) return line;

  // Snap to nearest added line within ±2
  for (const delta of [-1, 1, -2, 2]) {
    if (fileIdx.addedLines.has(line + delta)) {
      return line + delta;
    }
  }

  // Allow context line inside modified hunk (or within ±2)
  if (fileIdx.hunkLines.has(line)) return line;
  for (const delta of [-1, 1, -2, 2]) {
    if (fileIdx.hunkLines.has(line + delta)) {
      return line + delta;
    }
  }

  return null;
}

function normalizeCategory(cat: string): FindingCategory {
  if (
    cat === 'duplicate' ||
    cat === 'structure' ||
    cat === 'consistency' ||
    cat === 'ast' ||
    cat === 'ai-logic' ||
    cat === 'security'
  ) {
    return cat;
  }
  return 'ai-logic';
}

function normalizeSeverity(sev: string): FindingSeverity {
  if (sev === 'critical' || sev === 'high' || sev === 'medium' || sev === 'low' || sev === 'info') {
    return sev;
  }
  return 'medium';
}

function isDuplicateFindingInBucket(candidate: Finding, sameFileExisting: Finding[]): boolean {
  if (candidate.source === 'human') {
    return sameFileExisting.some((prev) => prev.id === candidate.id);
  }
  const candDet = candidate.source === 'ast-100' || candidate.source === 'repo-dna';
  for (const prev of sameFileExisting) {
    if (prev.source === 'human') continue;
    const lineDist = Math.abs(prev.line - candidate.line);
    if (lineDist > 3) continue;

    const prevDet = prev.source === 'ast-100' || prev.source === 'repo-dna';

    // Two deterministic findings with different ruleIds are distinct issues (e.g. subscribe leak + nested subscribe)
    if (candDet && prevDet) {
      if (prev.ruleId === candidate.ruleId && lineDist === 0) {
        return true;
      }
      continue;
    }

    // Exact same file+line or same category/rule within ±3 lines for AI findings
    if (lineDist === 0 || prev.ruleId === candidate.ruleId || prev.category === candidate.category) {
      return true;
    }

    // AST / Repo-DNA findings take precedence over overlapping AI findings within ±3 lines
    if (prevDet) {
      const prevTokens = new Set(prev.title.toLowerCase().split(/\W+/).filter((w) => w.length > 3));
      const candTokens = candidate.title.toLowerCase().split(/\W+/).filter((w) => w.length > 3);
      const overlap = candTokens.filter((w) => prevTokens.has(w)).length;
      if (overlap >= 2) return true;
    }
  }
  return false;
}

function normalizeCodeForEvidence(text: string): string {
  return text
    .trim()
    .replace(/^[+-]?\s*(?:L\d+\s*\|\s*)?/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function verifyEvidenceGroundedLine(
  requestedLine: number,
  evidenceQuote: string,
  fileIdx: FileLineIndex
): number | null {
  const needle = normalizeCodeForEvidence(evidenceQuote);
  if (needle.length < 6) {
    return snapValidDiffLine(requestedLine, fileIdx);
  }

  const lineMatches = (ln: number): boolean => {
    const content = fileIdx.lineContent.get(ln);
    if (!content) return false;
    return normalizeCodeForEvidence(content).includes(needle);
  };

  const targetLine = Number.isFinite(requestedLine) && requestedLine >= 1 ? Math.round(requestedLine) : 1;

  // 1. Exact requested line check first
  if (fileIdx.hunkLines.has(targetLine) && lineMatches(targetLine)) {
    return targetLine;
  }

  // 2. Nearest matching ADDED line in the same file
  const sortedAdded = Array.from(fileIdx.addedLines).sort(
    (a, b) => Math.abs(a - targetLine) - Math.abs(b - targetLine)
  );
  for (const ln of sortedAdded) {
    if (lineMatches(ln)) return ln;
  }

  // 3. Nearest matching CONTEXT hunk line in the same file
  const sortedHunk = Array.from(fileIdx.hunkLines)
    .filter((ln) => !fileIdx.addedLines.has(ln))
    .sort((a, b) => Math.abs(a - targetLine) - Math.abs(b - targetLine));
  for (const ln of sortedHunk) {
    if (lineMatches(ln)) return ln;
  }

  // Evidence quote does NOT exist anywhere in this file's diff hunks -> drop hallucination!
  return null;
}

export function verifyAndConvertAiFindings(
  rawFindings: RawAiFinding[],
  batch: AiReviewBatch,
  runId: string,
  rules: ReviewRule[],
  existingFindings: Finding[]
): Finding[] {
  const fileIndex = buildBatchFileIndex(batch.units);
  const activeRuleMap = new Map<string, ReviewRule>(rules.map((r) => [r.id, r]));
  const verified: Finding[] = [];
  const seenByFile = new Map<string, Finding[]>();
  for (const f of existingFindings) {
    let bucket = seenByFile.get(f.filePath);
    if (!bucket) {
      bucket = [];
      seenByFile.set(f.filePath, bucket);
    }
    bucket.push(f);
  }

  for (const raw of rawFindings) {
    if (!raw || typeof raw !== 'object') continue;
    const confidence = typeof raw.confidence === 'number' ? raw.confidence : 0.7;
    if (confidence < 0.55) continue;

    const fileIdx = resolveBatchFile(raw.filePath, fileIndex);
    if (!fileIdx) continue; // Discard hallucinated file path

    const rawEvidence = typeof raw.evidenceQuote === 'string' ? raw.evidenceQuote.trim() : '';
    const verifiedLine =
      rawEvidence.length >= 6
        ? verifyEvidenceGroundedLine(raw.line, rawEvidence, fileIdx)
        : snapValidDiffLine(raw.line, fileIdx);
    if (verifiedLine === null) continue; // Discard hallucinated line or fabricated evidenceQuote

    const category = normalizeCategory(raw.category);
    const candidateRuleId = (raw.ruleId || '').trim();
    const matchedRule = activeRuleMap.get(candidateRuleId);

    // Whitelist ruleId: normalize unknown hallucinated IDs to 'ai-logic' or 'security'
    let ruleId: string;
    if (matchedRule) {
      // Respect excludeGlobs if the finding belongs to a known scoped rule
      if (!matchesRuleGlobs(fileIdx.file.path, matchedRule.globs ?? [], matchedRule.excludeGlobs)) {
        continue;
      }
      ruleId = matchedRule.id;
    } else if (candidateRuleId === 'ai-logic' || candidateRuleId === 'security') {
      ruleId = candidateRuleId;
    } else {
      ruleId = category === 'security' ? 'security' : 'ai-logic';
    }

    const ruleName = matchedRule?.name ?? batch.auditorName;
    const snippet = fileIdx.lineContent.get(verifiedLine)?.trim();

    const finding: Finding = {
      id: `ai-${crypto.randomBytes(6).toString('hex')}`,
      runId,
      unitId: fileIdx.unitId,
      filePath: fileIdx.file.path,
      line: verifiedLine,
      ...(typeof raw.endLine === 'number' && raw.endLine >= verifiedLine
        ? { endLine: Math.min(raw.endLine, verifiedLine + 30) }
        : {}),
      side: 'RIGHT',
      category,
      severity: normalizeSeverity(raw.severity),
      source: batch.provider,
      ruleId,
      ruleName,
      title: String(raw.title || 'AI Review Finding').trim().slice(0, 140),
      message: String(raw.message || '').trim(),
      suggestion: raw.suggestion ? String(raw.suggestion).trim() : undefined,
      ...(snippet ? { codeSnippet: snippet } : {}),
      ...(rawEvidence ? { evidenceQuote: rawEvidence } : {}),
      ...(matchedRule?.mode === 'shadow' ? { shadow: true } : {}),
      decision: 'pending',
      verified: true,
      confidence: Math.max(0, Math.min(1, Number(confidence.toFixed(2))))
    };

    if (!finding.message) continue;
    let bucket = seenByFile.get(finding.filePath);
    if (bucket && isDuplicateFindingInBucket(finding, bucket)) continue;

    verified.push(finding);
    if (!bucket) {
      bucket = [];
      seenByFile.set(finding.filePath, bucket);
    }
    bucket.push(finding);
  }

  return verified;
}

export function deduplicateFindings(findings: Finding[]): Finding[] {
  // Sort so human & deterministic findings and higher severity/confidence win ties
  const sorted = [...findings].sort((a, b) => {
    const aHuman = a.source === 'human' ? 1 : 0;
    const bHuman = b.source === 'human' ? 1 : 0;
    if (bHuman !== aHuman) return bHuman - aHuman;
    const aDet = a.source === 'ast-100' || a.source === 'repo-dna' ? 1 : 0;
    const bDet = b.source === 'ast-100' || b.source === 'repo-dna' ? 1 : 0;
    if (bDet !== aDet) return bDet - aDet;
    const sevDiff = SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity];
    if (sevDiff !== 0) return sevDiff;
    return b.confidence - a.confidence;
  });

  const kept: Finding[] = [];
  const keptByFile = new Map<string, Finding[]>();
  for (const f of sorted) {
    let bucket = keptByFile.get(f.filePath);
    if (bucket && isDuplicateFindingInBucket(f, bucket)) {
      continue;
    }
    kept.push(f);
    if (!bucket) {
      bucket = [];
      keptByFile.set(f.filePath, bucket);
    }
    bucket.push(f);
  }
  return kept;
}

export async function runAiBatches(opts: RunAiBatchesOptions): Promise<RunAiBatchesResult> {
  const batches = opts.batches ?? buildReviewBatches(opts.units, opts.provider, opts.smartScope ?? true);
  const checkpointMap = new Map<string, BatchCheckpoint>();

  // Seed with existing checkpoints if resuming
  for (const cp of opts.existingCheckpoints ?? []) {
    checkpointMap.set(cp.batchId, cp);
  }

  // Ensure every batch has an initial checkpoint entry
  for (const batch of batches) {
    if (!checkpointMap.has(batch.batchId)) {
      const initial: BatchCheckpoint = {
        batchId: batch.batchId,
        provider: batch.provider,
        auditorName: batch.auditorName,
        unitIds: batch.units.map((u) => u.id),
        status: 'pending',
        findingsCount: 0,
        updatedAt: new Date().toISOString()
      };
      checkpointMap.set(batch.batchId, initial);
      opts.db.saveCheckpoint(opts.runId, initial);
    }
  }

  const pendingBatches = batches.filter(
    (b) => checkpointMap.get(b.batchId)?.status !== 'completed'
  );
  let completedCount = batches.length - pendingBatches.length;

  const collectedFindings: Finding[] = [];
  const pausedProviders = new Set<AiCliProvider>();
  let rateLimitError: string | undefined;

  const maxConcurrency = Math.max(1, Math.min(4, opts.concurrency ?? 2));

  const runQueue = async (queue: AiReviewBatch[], concurrency: number): Promise<void> => {
    if (queue.length === 0) return;
    let cursor = 0;

    const worker = async (): Promise<void> => {
      while (cursor < queue.length) {
        if (opts.signal?.aborted) break;
        const batch = queue[cursor++];
        if (pausedProviders.has(batch.provider)) break;
        const batchStartedAt = Date.now();

        const runningCp: BatchCheckpoint = {
          batchId: batch.batchId,
          provider: batch.provider,
          auditorName: batch.auditorName,
          unitIds: batch.units.map((u) => u.id),
          status: 'running',
          findingsCount: 0,
          updatedAt: new Date().toISOString()
        };
        checkpointMap.set(batch.batchId, runningCp);
        opts.db.saveCheckpoint(opts.runId, runningCp);
        opts.onCheckpoint?.(runningCp);

        try {
          const relevantRules = selectRelevantRules(batch.units, opts.rules);
          const { systemPrompt, userPrompt } = buildPrompts(
            batch,
            relevantRules,
            opts.dna,
            [...opts.existingFindings, ...collectedFindings],
            opts.suppressions,
            opts.customFocus,
            opts.repoGuidelines
          );

          const callOpts = {
            repoPath: opts.repoPath,
            systemPrompt,
            userPrompt,
            schema: AI_REVIEW_BATCH_SCHEMA as unknown as Record<string, unknown>,
            model: batch.provider === 'claude-cli' ? opts.claudeModel : opts.codexModel,
            signal: opts.signal
          };

          const res =
            batch.provider === 'claude-cli'
              ? await runClaudeStructured<RawAiBatchResponse>(callOpts)
              : await runCodexStructured<RawAiBatchResponse>(callOpts);

          const rawList = Array.isArray(res.data?.findings) ? res.data.findings : [];
          const verified = verifyAndConvertAiFindings(
            rawList,
            batch,
            opts.runId,
            opts.rules,
            [...opts.existingFindings, ...collectedFindings]
          );

          collectedFindings.push(...verified);
          completedCount++;

          const doneCp: BatchCheckpoint = {
            batchId: batch.batchId,
            provider: batch.provider,
            auditorName: batch.auditorName,
            unitIds: batch.units.map((u) => u.id),
            status: 'completed',
            findingsCount: verified.length,
            durationMs: Date.now() - batchStartedAt,
            updatedAt: new Date().toISOString()
          };
          checkpointMap.set(batch.batchId, doneCp);
          opts.db.saveCheckpoint(opts.runId, doneCp);
          opts.onCheckpoint?.(doneCp);

          opts.onProgress?.({
            completedBatches: completedCount,
            totalBatches: batches.length,
            batchId: batch.batchId,
            auditorName: batch.auditorName,
            findingsSoFar: opts.existingFindings.length + collectedFindings.length,
            detail: res.data?.unitSummary || `Verified ${verified.length} findings`
          });
        } catch (err) {
          if (err instanceof RateLimitError) {
            pausedProviders.add(batch.provider);
            rateLimitError = err.message;
            const pausedCp: BatchCheckpoint = {
              batchId: batch.batchId,
              provider: batch.provider,
              auditorName: batch.auditorName,
              unitIds: batch.units.map((u) => u.id),
              status: 'paused-rate-limit',
              findingsCount: 0,
              durationMs: Date.now() - batchStartedAt,
              error: err.message,
              updatedAt: new Date().toISOString()
            };
            checkpointMap.set(batch.batchId, pausedCp);
            opts.db.saveCheckpoint(opts.runId, pausedCp);
            opts.onCheckpoint?.(pausedCp);
            break;
          }

          const errMsg = err instanceof Error ? err.message : String(err);
          if (opts.signal?.aborted) break;

          completedCount++;
          const failedCp: BatchCheckpoint = {
            batchId: batch.batchId,
            provider: batch.provider,
            auditorName: batch.auditorName,
            unitIds: batch.units.map((u) => u.id),
            status: 'failed',
            findingsCount: 0,
            durationMs: Date.now() - batchStartedAt,
            error: errMsg,
            updatedAt: new Date().toISOString()
          };
          checkpointMap.set(batch.batchId, failedCp);
          opts.db.saveCheckpoint(opts.runId, failedCp);
          opts.onCheckpoint?.(failedCp);

          opts.onProgress?.({
            completedBatches: completedCount,
            totalBatches: batches.length,
            batchId: batch.batchId,
            auditorName: batch.auditorName,
            findingsSoFar: opts.existingFindings.length + collectedFindings.length,
            detail: `Batch failed: ${errMsg.slice(0, 120)}`
          });
        }
      }
    };

    const workers = Array.from({ length: Math.min(concurrency, queue.length) }, () => worker());
    await Promise.all(workers);
  };

  if (opts.provider === 'both') {
    const claudeQueue = pendingBatches.filter((b) => b.provider === 'claude-cli');
    const codexQueue = pendingBatches.filter((b) => b.provider === 'codex-cli');
    await Promise.all([
      runQueue(claudeQueue, maxConcurrency),
      runQueue(codexQueue, maxConcurrency)
    ]);
  } else {
    await runQueue(pendingBatches, maxConcurrency);
  }

  const pausedRateLimit = pausedProviders.size > 0;

  // If paused due to rate limit, mark all remaining pending batches as paused-rate-limit cleanly
  if (pausedRateLimit) {
    for (const batch of batches) {
      const cp = checkpointMap.get(batch.batchId);
      if (cp && (cp.status === 'pending' || cp.status === 'running')) {
        const pausedCp: BatchCheckpoint = {
          ...cp,
          status: 'paused-rate-limit',
          error: rateLimitError,
          updatedAt: new Date().toISOString()
        };
        checkpointMap.set(batch.batchId, pausedCp);
        opts.db.saveCheckpoint(opts.runId, pausedCp);
      }
    }
  }

  const orderedCheckpoints = batches
    .map((b) => checkpointMap.get(b.batchId))
    .filter((cp): cp is BatchCheckpoint => Boolean(cp));

  return {
    findings: deduplicateFindings(collectedFindings),
    checkpoints: orderedCheckpoints,
    pausedRateLimit,
    rateLimitError
  };
}
