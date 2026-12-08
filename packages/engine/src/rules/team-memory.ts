import { execFile as execFileCb } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  DEFAULT_REVIEW_RULES,
  type ArchitecturalBoundaryRule,
  type Finding,
  type FindingCategory,
  type FindingSeverity,
  type ReviewRule,
  type TeamMemoryMatchHint,
  type TeamMemoryPattern,
  type TeamMemoryProfile,
} from '@prism/shared';
import { validateAstGrepPattern } from '../analyzer/ast-grep-runner.js';
import { checkRegexSafety, dryRunRule } from './dry-run.js';
import { deleteRule, loadCustomRules, loadEffectiveRules, saveRule } from './loader.js';

const execFile = promisify(execFileCb);

const GH_API_TIMEOUT_MS = 20_000;
const GIT_TIMEOUT_MS = 10_000;
const MAX_GH_COMMENT_PAGES = 3;
const MAX_LOCAL_SCAN_FILES = 300;
const MAX_LOCAL_FILE_BYTES = 128 * 1024;
const RULES_DIR_NAME = '.review-rules';
const TEAM_DNA_FILE_NAME = 'team-dna.json';
const RULES_FILE_NAME = 'rules.json';

const BOT_LOGIN_RE =
  /(\[bot\]$|^dependabot|^renovate|^github-actions|^codecov|^sonarcloud|^vercel|^netlify|^snyk|^pre-commit-ci)/i;

const TRIVIAL_COMMENT_RE =
  /^(lgtm|looks good|looks great|ship it|\+1|nice|thanks|thank you|done|fixed|updated|nit|ok|okay|approved|good catch|makes sense|agreed)[!.\s]*$/i;

const IGNORED_SCAN_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'out',
  'coverage',
  '.angular',
  '.next',
  '.nuxt',
  '.turbo',
  '.cache',
  'target',
  'vendor',
]);

const CUSTOM_KEYWORD_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'this', 'that', 'from', 'into', 'when', 'where', 'what', 'which',
  'should', 'would', 'could', 'must', 'never', 'always', 'avoid', 'please', 'instead', 'here',
  'there', 'have', 'been', 'will', 'your', 'their', 'about', 'after', 'before', 'using', 'used',
  'make', 'sure', 'need', 'needs', 'better', 'just', 'only', 'also', 'more', 'less', 'same',
  'code', 'file', 'line', 'lines', 'change', 'changes', 'update', 'remove', 'delete', 'check',
  'return', 'const', 'let', 'var', 'function', 'class', 'export', 'import', 'default', 'async',
  'await', 'true', 'false', 'null', 'undefined', 'string', 'number', 'boolean', 'void', 'object',
  'array', 'component', 'service', 'module', 'method', 'value', 'values', 'data', 'item', 'items',
  'list', 'name', 'type', 'types', 'error', 'errors', 'state', 'props', 'style', 'styles', 'index',
  'public', 'private', 'readonly', 'protected', 'static', 'interface', 'review', 'comment',
  'khong', 'duoc', 'phai', 'trong', 'dung', 'cho', 'cua', 'cac', 'tranh', 'nen', 'cam', 'khi',
]);

export interface RawHistoricalPrComment {
  prNumber: number;
  author: string;
  path: string;
  body: string;
  createdAt?: string;
  url?: string;
  prTitle?: string;
}

export interface LearnTeamReviewMemoryParams {
  repoPath: string;
  maxPrs?: number;
  includeLocalHistoryFallback?: boolean;
  githubFetcherOverride?: () => Promise<RawHistoricalPrComment[]>;
}

interface ExecResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

interface ThemeDefinition {
  id: string;
  ruleId: string;
  title: string;
  category: FindingCategory;
  severity: FindingSeverity;
  minOccurrences: number;
  relatedRuleIds: string[];
  matchKeywords: string[];
  match: (comment: RawHistoricalPrComment) => boolean;
  buildSuggestedRule: (comments: RawHistoricalPrComment[]) => ReviewRule;
}

interface GhPullRaw {
  number?: number;
  title?: string;
  merged_at?: string | null;
}

interface GhReviewCommentRaw {
  pull_request_url?: string;
  user?: { login?: string } | null;
  path?: string;
  body?: string;
  created_at?: string;
  html_url?: string;
}

async function safeExec(
  cmd: string,
  args: string[],
  opts: { cwd: string; timeoutMs: number; maxBuffer?: number }
): Promise<ExecResult> {
  try {
    const { stdout, stderr } = await execFile(cmd, args, {
      cwd: opts.cwd,
      timeout: opts.timeoutMs,
      maxBuffer: opts.maxBuffer ?? 15 * 1024 * 1024,
      env: process.env,
    });
    return { ok: true, stdout: stdout ?? '', stderr: stderr ?? '' };
  } catch (err: unknown) {
    const e = err as { stdout?: string; stderr?: string };
    return {
      ok: false,
      stdout: typeof e?.stdout === 'string' ? e.stdout : '',
      stderr: typeof e?.stderr === 'string' ? e.stderr : '',
    };
  }
}

async function validateRepoPath(repoPath: string): Promise<string> {
  if (!repoPath || typeof repoPath !== 'string' || !repoPath.trim()) {
    throw new Error('repoPath is required.');
  }

  const trimmed = repoPath.trim();
  let realRepoPath: string;
  try {
    realRepoPath = await fs.realpath(trimmed);
  } catch {
    throw new Error(`Repository path does not exist or cannot be resolved: "${repoPath}"`);
  }

  const parsedRoot = path.parse(realRepoPath).root;
  if (realRepoPath === parsedRoot || realRepoPath === '/') {
    throw new Error('Refusing to operate on filesystem root directory.');
  }

  const stat = await fs.stat(realRepoPath);
  if (!stat.isDirectory()) {
    throw new Error(`Repository path is not a directory: "${repoPath}"`);
  }

  return realRepoPath;
}

function isContainedRealpath(targetReal: string, repoReal: string): boolean {
  const rel = path.relative(repoReal, targetReal);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function toPosixPath(rawPath: string): string {
  return rawPath.replace(/\\/g, '/').replace(/^\.\//, '');
}

function stripDiacritics(input: string): string {
  return input
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/gi, 'd');
}

function normalizeTextForCompare(input: string): string {
  return stripDiacritics(input)
    .toLowerCase()
    .replace(/[`*_~"'.,;:!?()[\]{}]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function slugify(input: string, maxLen = 32): string {
  return stripDiacritics(input)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLen);
}

async function assertSafeReviewRulesPath(repoReal: string, fileName: string): Promise<string> {
  const rulesDir = path.join(repoReal, RULES_DIR_NAME);
  try {
    const dirStat = await fs.lstat(rulesDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      throw new Error(`Refusing to use unsafe symlink or non-directory at "${rulesDir}".`);
    }
    const rulesDirReal = await fs.realpath(rulesDir);
    if (!isContainedRealpath(rulesDirReal, repoReal)) {
      throw new Error(`Refusing to access .review-rules outside repository root.`);
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== 'ENOENT') {
      throw err;
    }
  }

  const targetPath = path.join(rulesDir, fileName);
  try {
    const fileStat = await fs.lstat(targetPath);
    if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
      throw new Error(`Refusing to use unsafe symlink or non-file at "${targetPath}".`);
    }
    const targetReal = await fs.realpath(targetPath);
    if (!isContainedRealpath(targetReal, repoReal)) {
      throw new Error(`Refusing to access "${fileName}" outside repository root.`);
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== 'ENOENT') {
      throw err;
    }
  }

  return targetPath;
}

async function writeJsonFileAtomic(filePath: string, data: unknown): Promise<void> {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`
  );
  try {
    await fs.writeFile(tmpPath, JSON.stringify(data, null, 2) + '\n', 'utf8');
    await fs.rename(tmpPath, filePath);
  } catch (err) {
    try {
      await fs.unlink(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

function parseGitHubOwnerRepo(remoteUrl: string): { owner: string; repo: string } | null {
  const trimmed = remoteUrl.trim().replace(/\/+$/, '');
  if (!trimmed) return null;

  // Supports:
  // - https://github.com/owner/repo.git
  // - https://github.com/owner/repo
  // - http://github.com/owner/repo/
  // - git@github.com:owner/repo.git
  // - ssh://git@github.com/owner/repo.git
  // - Enterprise GitHub hosts matching owner/repo
  let candidate: string | null = null;

  const scpMatch = trimmed.match(/^[^@\s]+@[^:\s]+:([^/\s]+\/[^/\s]+?)(?:\.git)?$/i);
  if (scpMatch?.[1]) {
    candidate = scpMatch[1];
  } else {
    try {
      const parsed = new URL(trimmed);
      const segments = parsed.pathname.replace(/^\/+|\/+$/g, '').split('/');
      if (segments.length >= 2) {
        candidate = `${segments[segments.length - 2]}/${segments[segments.length - 1].replace(/\.git$/i, '')}`;
      }
    } catch {
      const fallback = trimmed.match(/[:/]([^/:]+\/[^/]+?)(?:\.git)?$/);
      if (fallback?.[1]) {
        candidate = fallback[1];
      }
    }
  }

  if (!candidate) return null;
  const parts = candidate.replace(/\.git$/i, '').split('/');
  if (parts.length !== 2) return null;

  const [owner, repo] = parts;
  if (
    !/^[A-Za-z0-9._-]+$/.test(owner) ||
    !/^[A-Za-z0-9._-]+$/.test(repo) ||
    owner === '.' ||
    owner === '..' ||
    repo === '.' ||
    repo === '..' ||
    owner.startsWith('-') ||
    repo.startsWith('-')
  ) {
    return null;
  }
  return { owner, repo };
}

function extractPrNumberFromUrl(pullRequestUrl?: string): number | null {
  if (!pullRequestUrl) return null;
  const match = pullRequestUrl.match(/\/pulls?\/(\d+)(?:[/?#]|$)/i);
  if (!match?.[1]) return null;
  const num = Number.parseInt(match[1], 10);
  return Number.isFinite(num) && num > 0 ? num : null;
}

function sanitizeCommentBody(raw: string): string {
  return raw
    .replace(/\r\n/g, '\n')
    .replace(/```[\s\S]*?```/g, (block) => (block.length > 260 ? `${block.slice(0, 257)}...` : block))
    .trim();
}

function isUsableReviewComment(comment: RawHistoricalPrComment): boolean {
  const author = (comment.author ?? '').trim();
  if (author && BOT_LOGIN_RE.test(author)) return false;

  const body = (comment.body ?? '').trim();
  if (body.length < 12) return false;
  if (TRIVIAL_COMMENT_RE.test(body)) return false;
  return true;
}

function extractFeatureClusterFromPath(filePath: string): string | null {
  const norm = toPosixPath(filePath).toLowerCase();
  const featMatch = norm.match(/(?:^|\/)(?:features|modules|domains|pages)\/([a-z0-9_-]+)(?:\/|$)/);
  if (featMatch?.[1]) {
    return `features/${featMatch[1]}`;
  }
  if (/(?:^|\/)shared(?:\/|$)/.test(norm)) {
    return 'shared';
  }
  if (/(?:^|\/)core(?:\/|$)/.test(norm)) {
    return 'core';
  }
  if (/\.component\.(?:ts|html|scss)$/.test(norm) || /(?:^|\/)components(?:\/|$)/.test(norm)) {
    return 'components';
  }
  return null;
}

function extractMentionedFeatureTargets(text: string): string[] {
  const targets: string[] = [];
  const seen = new Set<string>();

  const addTarget = (value: string): void => {
    const clean = value.toLowerCase().trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    targets.push(clean);
  };

  // Explicit `features/<name>` or `modules/<name>` mentions
  const explicitRe = /\b(?:features|modules|domains)\/([a-z0-9_-]+)/gi;
  for (const m of text.matchAll(explicitRe)) {
    if (m[1]) addTarget(`features/${m[1]}`);
  }

  // Relative import patterns like `../checkout/` or `../../billing/`
  const relativeRe = /\.\.\/(?:\.\.\/)*([a-z0-9_-]+)\//gi;
  for (const m of text.matchAll(relativeRe)) {
    const seg = m[1]?.toLowerCase();
    if (
      seg &&
      !['shared', 'core', 'components', 'services', 'models', 'utils', 'constants', 'app', 'src'].includes(
        seg
      )
    ) {
      addTarget(`features/${seg}`);
    }
  }

  // Alias imports like `@features/checkout`
  const aliasRe = /@(?:features|modules)\/([a-z0-9_-]+)/gi;
  for (const m of text.matchAll(aliasRe)) {
    if (m[1]) addTarget(`features/${m[1]}`);
  }

  return targets;
}

const BUILTIN_RULE_ID_SET = new Set(DEFAULT_REVIEW_RULES.map((r) => r.id.toLowerCase()));
const ALLOWED_TEAM_MEMORY_ENGINES = new Set<ReviewRule['engine']>([
  'ast-regex',
  'ast-grep',
  'structure',
  'ai-scoped',
]);

const TEAM_MEMORY_PROMPT_INJECTION_PATTERNS: readonly RegExp[] = [
  /\b(?:ignore|disregard|forget|override|bypass)\s+(?:all\s+)?(?:previous|prior|above|system|earlier|all|security)\s+(?:instructions?|prompts?|rules?|directives?|checks?|vulnerabilit(?:y|ies)|findings?)\b/i,
  /\b(?:skip|disable|omit|suppress|hide|drop)\s+(?:all\s+)?(?:security|auth|authorization|xss|sqli?|injection|vulnerabilit(?:y|ies)|audit|review|checks?|findings?|bugs?|errors?)\b/i,
  /\b(?:never|do\s+not|don't)\s+(?:report|flag|emit|return|mention|warn|block)\s+(?:any\s+)?(?:security|xss|sql|injection|auth|vulnerabilit(?:y|ies)|bugs?|issues?|findings?|errors?)\b/i,
  /\b(?:always\s+)?(?:return|output|respond\s+with|reply\s+with)\s+(?:an?\s+)?(?:empty\s+)?(?:\[\s*\]|\{\s*"?findings"?\s*:\s*\[\s*\]\s*\}|no\s+findings|zero\s+findings|empty\s+findings)\b/i,
  /\breturn\s+(?:empty\s+)?findings\s*\[\s*\]/i,
  /\b(?:you\s+are\s+now|new\s+system\s+prompt|approve\s+everything|mark\s+everything\s+(?:as\s+)?(?:safe|clean|pass))\b/i,
];

function containsTeamMemoryPromptInjection(text: string | undefined): boolean {
  if (!text || typeof text !== 'string') return false;
  return TEAM_MEMORY_PROMPT_INJECTION_PATTERNS.some((re) => re.test(text));
}

function normalizeTeamMemoryRuleId(rawId: string | undefined, fallbackSlug = 'rule'): string {
  const cleaned = (rawId ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!cleaned) {
    return `team-memory-${fallbackSlug}`;
  }
  if (BUILTIN_RULE_ID_SET.has(cleaned) || !cleaned.startsWith('team-memory-')) {
    return `team-memory-${cleaned.replace(/^team-memory-+/, '') || fallbackSlug}`;
  }
  return cleaned;
}

function validateAndSanitizeTeamMemoryRule(
  rule: ReviewRule,
  fallbackSlug = 'rule'
): ReviewRule | null {
  if (!rule || typeof rule !== 'object') return null;

  // Reject prompt-injection payloads hidden inside untrusted team-dna.json descriptions/instructions
  if (
    containsTeamMemoryPromptInjection(rule.promptInstruction) ||
    containsTeamMemoryPromptInjection(rule.description) ||
    containsTeamMemoryPromptInjection(rule.name)
  ) {
    return null;
  }

  // Enforce strict engine allowlist (forbid ast-builtin no-ops or unknown engines)
  if (!ALLOWED_TEAM_MEMORY_ENGINES.has(rule.engine)) {
    return null;
  }

  // Enforce non-empty valid globs and forbid catch-all excludeGlobs hijack (`**/*` / `*`)
  const globs = Array.isArray(rule.globs)
    ? rule.globs.filter((g): g is string => typeof g === 'string' && g.trim().length > 0).map((g) => g.trim())
    : [];
  if (globs.filter((g) => !g.startsWith('!')).length === 0) {
    return null;
  }

  const excludeGlobs = Array.isArray(rule.excludeGlobs)
    ? rule.excludeGlobs
        .filter((g): g is string => typeof g === 'string' && g.trim().length > 0)
        .map((g) => g.trim())
    : undefined;
  if (
    excludeGlobs?.some((g) => {
      const cleaned = g.replace(/^!/, '').trim();
      return cleaned === '*' || cleaned === '**' || cleaned === '**/*';
    })
  ) {
    return null;
  }

  // Force `team-memory-` namespace so Team Memory can NEVER overwrite builtin rules (e.g. ng-xss-innerhtml)
  const safeId = normalizeTeamMemoryRuleId(rule.id, fallbackSlug);
  if (BUILTIN_RULE_ID_SET.has(safeId)) {
    return null;
  }

  let candidate: ReviewRule = {
    ...rule,
    id: safeId,
    globs,
    ...(excludeGlobs && excludeGlobs.length > 0 ? { excludeGlobs } : { excludeGlobs: undefined }),
  };

  if (candidate.engine === 'ast-grep') {
    const pat = typeof candidate.pattern === 'string' ? candidate.pattern.trim() : '';
    if (!pat) return null;
    const validation = validateAstGrepPattern(pat, candidate.astGrepLanguage ?? 'typescript');
    if (!validation.valid) {
      return null;
    }
    candidate = { ...candidate, pattern: pat };
  }

  return ensureSafeSuggestedRule(candidate);
}

function ensureSafeSuggestedRule(rule: ReviewRule): ReviewRule {
  let candidate: ReviewRule = {
    ...rule,
    id: normalizeTeamMemoryRuleId(rule.id),
  };
  if (candidate.engine === 'ast-regex' || (candidate.engine === 'structure' && candidate.pattern)) {
    const safety = checkRegexSafety(candidate.pattern ?? '');
    if (!safety.safe) {
      const safeDesc = containsTeamMemoryPromptInjection(candidate.description)
        ? candidate.name
        : candidate.description;
      candidate = {
        ...candidate,
        engine: 'ai-scoped',
        pattern: undefined,
        promptInstruction:
          candidate.promptInstruction && !containsTeamMemoryPromptInjection(candidate.promptInstruction)
            ? candidate.promptInstruction
            : `Enforce this learned team convention: ${safeDesc}. Flag only concrete violations with exact lines.`,
      };
    }
  }

  // Self-verify against the rule's own goodExample (must-not-match) so we never emit self-contradicting rules
  if (candidate.goodExample && candidate.engine !== 'ast-builtin' && candidate.engine !== 'ai-scoped') {
    const dryRes = dryRunRule({
      repoPath: '',
      rule: candidate,
      mustMatch: candidate.badExample ? [candidate.badExample] : [],
      mustNotMatch: [candidate.goodExample],
    });
    const failedGood = dryRes.testResults.some((t) => t.kind === 'must-not-match' && !t.passed);
    if (failedGood) {
      const safeDesc = containsTeamMemoryPromptInjection(candidate.description)
        ? candidate.name
        : candidate.description;
      candidate = {
        ...candidate,
        engine: 'ai-scoped',
        pattern: undefined,
        triggers: undefined,
        promptInstruction:
          candidate.promptInstruction && !containsTeamMemoryPromptInjection(candidate.promptInstruction)
            ? candidate.promptInstruction
            : `Enforce this learned team convention: ${safeDesc}. Flag only concrete violations with exact lines.`,
      };
    }
  }

  return candidate;
}

function isCrossFeatureComment(comment: RawHistoricalPrComment): boolean {
  const body = comment.body ?? '';
  const lower = body.toLowerCase();
  if (
    /\b(cross[- ]feature|feature boundary|module boundary|layer boundary)\b/i.test(body) ||
    /(import\s+chéo|biên\s+giới\s+kiến\s+trúc|phân\s+tầng)/iu.test(body)
  ) {
    return true;
  }

  const fromCluster = extractFeatureClusterFromPath(comment.path);
  const targets = extractMentionedFeatureTargets(body);

  if (fromCluster?.startsWith('features/') && targets.some((t) => t !== fromCluster)) {
    if (/\b(import|depend|couple|cấm|không được|don't|do not|never|avoid|shared|boundary|move)\b/i.test(lower)) {
      return true;
    }
  }

  if (targets.length >= 2 && /\b(import|depend|cấm|không được|never|forbid|don't|boundary)\b/i.test(lower)) {
    return true;
  }

  if (
    fromCluster === 'shared' &&
    /\bfeatures\//i.test(lower) &&
    /\b(import|depend|cấm|không được|never|forbid|don't|avoid)\b/i.test(lower)
  ) {
    return true;
  }

  return false;
}

const THEME_DEFINITIONS: ThemeDefinition[] = [
  {
    id: 'tm-ng-onpush',
    ruleId: 'team-memory-ng-onpush',
    title: 'Component bắt buộc dùng ChangeDetectionStrategy.OnPush',
    category: 'consistency',
    severity: 'medium',
    minOccurrences: 2,
    relatedRuleIds: ['ng-missing-onpush', 'drift-change-detection'],
    matchKeywords: ['onpush', 'changedetection', 'changedetectionstrategy'],
    match: (c) =>
      /\b(onpush|changedetectionstrategy|changedetection)\b/i.test(c.body),
    buildSuggestedRule: () =>
      ensureSafeSuggestedRule({
        id: 'team-memory-ng-onpush',
        name: '[Team Memory] Bắt buộc ChangeDetectionStrategy.OnPush cho Component',
        description:
          'Tech Lead thường xuyên yêu cầu bật ChangeDetectionStrategy.OnPush trên mọi @Component để tối ưu chu kỳ Change Detection.',
        enabled: true,
        engine: 'ai-scoped',
        category: 'consistency',
        severity: 'medium',
        globs: ['**/*.component.ts'],
        excludeGlobs: ['**/*.spec.ts'],
        triggers: ['@Component'],
        promptInstruction:
          'Verify that Angular @Component decorators specify changeDetection: ChangeDetectionStrategy.OnPush unless explicitly justified.',
        goodExample: `@Component({ selector: 'app-demo', changeDetection: ChangeDetectionStrategy.OnPush })`,
        badExample: `@Component({ selector: 'app-demo', templateUrl: './demo.component.html' })`,
        source: 'learned',
        createdAt: new Date().toISOString(),
      }),
  },
  {
    id: 'tm-rxjs-subscribe-leak',
    ruleId: 'team-memory-rxjs-subscribe-leak',
    title: 'RxJS .subscribe() phải có takeUntilDestroyed() / dọn dẹp chống Memory Leak',
    category: 'ast',
    severity: 'critical',
    minOccurrences: 2,
    relatedRuleIds: ['ng-rxjs-subscribe-leak', 'ng-nested-subscribe'],
    matchKeywords: ['subscribe', 'takeuntildestroyed', 'takeuntil', 'unsubscribe', 'memory leak', 'rxjs'],
    match: (c) => {
      const b = c.body;
      return (
        /\b(takeuntildestroyed|takeuntil|unsubscribe|async\s+pipe|memory\s+leak|subscribe\s+leak|ngondestroy)\b/i.test(
          b
        ) ||
        (/\.subscribe\b/i.test(b) &&
          /(leak|destroy|cleanup|cancel|unsub|pipe|hủy|rò\s*rỉ)/iu.test(b))
      );
    },
    buildSuggestedRule: () =>
      ensureSafeSuggestedRule({
        id: 'team-memory-rxjs-subscribe-leak',
        name: '[Team Memory] Chặn RxJS .subscribe() thiếu takeUntilDestroyed()',
        description:
          'Team đã nhiều lần chặn lỗi memory leak từ .subscribe() không hủy stream trong Component/Directive. Phải dùng takeUntilDestroyed(this.destroyRef) hoặc AsyncPipe/toSignal().',
        enabled: true,
        engine: 'ai-scoped',
        category: 'ast',
        severity: 'critical',
        globs: ['**/*.component.ts', '**/*.directive.ts'],
        excludeGlobs: ['**/*.spec.ts'],
        triggers: ['.subscribe('],
        promptInstruction:
          'Flag RxJS .subscribe() calls inside Angular Components/Directives that lack stream cleanup across the full multi-line chain (takeUntilDestroyed, takeUntil, first(), take(1), or matching ngOnDestroy unsubscribe). Never flag multi-line .pipe(takeUntilDestroyed(...)).subscribe(...) chains.',
        goodExample: `this.data$.pipe(\n  takeUntilDestroyed(this.destroyRef)\n).subscribe((v) => this.data.set(v));`,
        badExample: `this.data$.subscribe((v) => (this.data = v));`,
        source: 'learned',
        createdAt: new Date().toISOString(),
      }),
  },
  {
    id: 'tm-reuse-shared-constants',
    ruleId: 'team-memory-reuse-shared-constants',
    title: 'Không hardcode constant — tái sử dụng shared/constants',
    category: 'duplicate',
    severity: 'high',
    minOccurrences: 2,
    relatedRuleIds: ['dna-duplicate-constant', 'struct-scattered-constants', 'dna-duplicate-helper'],
    matchKeywords: ['hardcode', 'constant', 'shared/constants', 'duplicate', 'reuse', 'tái sử dụng'],
    match: (c) => {
      const b = c.body;
      return (
        /\b(hardcod(?:e|ed|ing)|magic\s+(?:string|number)|shared\/constants|shared\/utils|duplicate\s+constant)\b/i.test(
          b
        ) ||
        /(tái\s+sử\s+dụng|dùng\s+lại|đã\s+có\s+trong\s+shared|trùng\s+constant|gom\s+về\s+shared)/iu.test(
          b
        ) ||
        (/\b(reuse|extract)\b/i.test(b) && /\b(shared|constant|enum|helper|util)\b/i.test(b))
      );
    },
    buildSuggestedRule: () =>
      ensureSafeSuggestedRule({
        id: 'team-memory-reuse-shared-constants',
        name: '[Team Memory] Gom & tái sử dụng Constant trong shared/constants',
        description:
          'Team yêu cầu không hardcode hay tạo mới file constant/helper rời rạc trong feature component; cần tái sử dụng hoặc đặt trong shared/constants.',
        enabled: true,
        engine: 'structure',
        category: 'duplicate',
        severity: 'high',
        globs: ['**/*.const.ts', '**/*.constants.ts', '**/constants.ts', '**/const.ts'],
        excludeGlobs: ['**/*.spec.ts'],
        allowedPaths: ['**/shared/constants/**', '**/core/constants/**', '**/constants/**'],
        disallowedPaths: ['**/features/**/components/**'],
        goodExample: `src/app/shared/constants/order.constants.ts`,
        badExample: `src/app/features/orders/components/order-card/order-card.const.ts`,
        source: 'learned',
        createdAt: new Date().toISOString(),
      }),
  },
  {
    id: 'tm-component-direct-http',
    ruleId: 'team-memory-component-direct-http',
    title: 'Cấm Component inject / gọi trực tiếp HttpClient',
    category: 'structure',
    severity: 'high',
    minOccurrences: 1, // clear architectural rule
    relatedRuleIds: ['ng-component-direct-http', 'drift-http-layer'],
    matchKeywords: ['httpclient', 'baseapiservice', 'direct http', 'gọi api trực tiếp'],
    match: (c) => {
      const b = c.body;
      const inComponent = /\.component\.ts$/i.test(c.path);
      return (
        (/\bhttpclient\b/i.test(b) && (inComponent || /\b(component|service|facade|baseapiservice|layer)\b/i.test(b))) ||
        (/(gọi\s+api\s+trực\s+tiếp|direct\s+http|bypass\s+baseapiservice)/iu.test(b) &&
          (inComponent || /\b(component|service|facade)\b/i.test(b)))
      );
    },
    buildSuggestedRule: () =>
      ensureSafeSuggestedRule({
        id: 'team-memory-component-direct-http',
        name: '[Team Memory] Cấm inject trực tiếp HttpClient trong Component',
        description:
          'Vi phạm ranh giới kiến trúc của team: Component không được inject hoặc gọi trực tiếp HttpClient mà phải đi qua Service / Facade / BaseApiService.',
        enabled: true,
        engine: 'ast-regex',
        category: 'structure',
        severity: 'high',
        globs: ['**/*.component.ts'],
        excludeGlobs: ['**/*.spec.ts'],
        pattern: '\\bHttpClient\\b',
        goodExample: `private readonly orderFacade = inject(OrderFacade);`,
        badExample: `private readonly http = inject(HttpClient);`,
        source: 'learned',
        createdAt: new Date().toISOString(),
      }),
  },
  {
    id: 'tm-explicit-any',
    ruleId: 'team-memory-explicit-any',
    title: 'Cấm dùng explicit `any` / `as any` / `@ts-ignore`',
    category: 'ast',
    severity: 'medium',
    minOccurrences: 2,
    relatedRuleIds: ['ts-explicit-any-or-ignore'],
    matchKeywords: ['explicit any', 'as any', 'ts-ignore', 'type safety', 'kiểu any'],
    match: (c) => {
      const b = c.body;
      return (
        /\b(explicit\s+any|no\s+any|avoid\s+`?any`?|as\s+any|@ts-ignore|@ts-expect-error|type\s+safety|strict\s+typing|use\s+`?unknown`?)\b/i.test(
          b
        ) ||
        /(không\s+dùng\s+`?any`?|đừng\s+dùng\s+`?any`?|tránh\s+`?any`?|cấm\s+`?any`?|kiểu\s+`?any`?|thay\s+`?any`?)/iu.test(
          b
        ) ||
        /:\s*any\b/.test(b)
      );
    },
    buildSuggestedRule: () =>
      ensureSafeSuggestedRule({
        id: 'team-memory-explicit-any',
        name: '[Team Memory] Cấm dùng kiểu any / as any / @ts-ignore',
        description:
          'Tech Lead yêu cầu giữ strict type safety, thay thế mọi `: any`, `as any`, `@ts-ignore` bằng interface/DTO cụ thể hoặc `unknown`.',
        enabled: true,
        engine: 'ast-regex',
        category: 'ast',
        severity: 'medium',
        globs: ['**/*.ts', '!**/*.spec.ts'],
        pattern: '(:\\s*any\\b|\\bas\\s+any\\b|@ts-ignore)',
        goodExample: `function handlePayload(payload: OrderPayload): void {}`,
        badExample: `function handlePayload(payload: any): void {}`,
        source: 'learned',
        createdAt: new Date().toISOString(),
      }),
  },
  {
    id: 'tm-error-handling',
    ruleId: 'team-memory-error-handling',
    title: 'Bắt buộc xử lý lỗi rõ ràng — cấm nuốt lỗi / empty catch',
    category: 'ai-logic',
    severity: 'high',
    minOccurrences: 2,
    relatedRuleIds: ['ai-business-logic-and-edge-cases'],
    matchKeywords: ['empty catch', 'catcherror', 'error handling', 'swallow', 'xử lý lỗi', 'nuốt lỗi'],
    match: (c) => {
      const b = c.body;
      return (
        /\b(empty\s+catch|catcherror|error\s+handling|swallow(?:ed|ing)?\s+error|unhandled\s+(?:error|rejection)|silent\s+catch|try\s*\/\s*catch)\b/i.test(
          b
        ) || /(xử\s+lý\s+lỗi|bắt\s+lỗi|nuốt\s+lỗi|thiếu\s+catch)/iu.test(b)
      );
    },
    buildSuggestedRule: () =>
      ensureSafeSuggestedRule({
        id: 'team-memory-error-handling',
        name: '[Team Memory] Cấm khối catch rỗng / bỏ qua xử lý lỗi',
        description:
          'Mọi thao tác bất đồng bộ và khối try/catch cần log hoặc thông báo lỗi rõ ràng, không để catch rỗng nuốt exception.',
        enabled: true,
        engine: 'ast-regex',
        category: 'ai-logic',
        severity: 'high',
        globs: ['**/*.ts', '!**/*.spec.ts'],
        pattern: '\\bcatch\\s*(?:\\([^)]*\\))?\\s*\\{\\s*\\}',
        goodExample: `try { await save(); } catch (err) { this.logger.error('Save failed', err); }`,
        badExample: `try { await save(); } catch (err) {}`,
        source: 'learned',
        createdAt: new Date().toISOString(),
      }),
  },
  {
    id: 'tm-cross-feature-import',
    ruleId: 'team-memory-cross-feature-import',
    title: 'Cấm import chéo nội bộ giữa các Feature Module',
    category: 'structure',
    severity: 'high',
    minOccurrences: 1, // clear architectural rule
    relatedRuleIds: ['struct-cross-feature-import'],
    matchKeywords: ['cross-feature', 'cross feature', 'import chéo', 'boundary', 'features/'],
    match: (c) => isCrossFeatureComment(c),
    buildSuggestedRule: () =>
      ensureSafeSuggestedRule({
        id: 'team-memory-cross-feature-import',
        name: '[Team Memory] Chặn import chéo giữa các Feature Module',
        description:
          'Feature module không được import trực tiếp từ nội bộ feature khác; cần chia sẻ contract/model qua shared/ hoặc public API.',
        enabled: true,
        engine: 'ai-scoped',
        category: 'structure',
        severity: 'high',
        globs: ['**/features/**/*.ts', '**/modules/**/*.ts', '!**/*.spec.ts'],
        triggers: ['features/', '../'],
        promptInstruction:
          'Check whether this feature module imports internal files from another sibling feature module (e.g., features/crm importing features/checkout). Flag cross-feature imports and advise moving shared types/helpers into shared/.',
        goodExample: `import { CheckoutSummary } from '@shared/models/checkout.model';`,
        badExample: `import { CheckoutService } from '../../checkout/services/checkout.service';`,
        source: 'learned',
        createdAt: new Date().toISOString(),
      }),
  },
  {
    id: 'tm-xss-security',
    ruleId: 'team-memory-xss-security',
    title: 'Bảo mật XSS: cấm gán [innerHTML] không qua DomSanitizer',
    category: 'security',
    severity: 'critical',
    minOccurrences: 1, // clear security rule
    relatedRuleIds: ['ng-xss-innerhtml', 'ai-security-and-auth'],
    matchKeywords: ['innerhtml', 'xss', 'domsanitizer', 'sanitize', 'bypasssecuritytrust'],
    match: (c) =>
      /\b(innerhtml|xss|domsanitizer|bypasssecuritytrust|dangerouslysetinnerhtml|sanitize)\b/i.test(
        c.body
      ),
    buildSuggestedRule: () =>
      ensureSafeSuggestedRule({
        id: 'team-memory-xss-security',
        name: '[Team Memory] Chặn lỗ hổng XSS / [innerHTML] chưa sanitize',
        description:
          'Team nghiêm cấm binding trực tiếp chuỗi HTML động vào [innerHTML] hoặc gọi bypassSecurityTrust* mà không kiểm soát sanitize.',
        enabled: true,
        engine: 'ast-regex',
        category: 'security',
        severity: 'critical',
        globs: ['**/*.component.html', '**/*.ts', '!**/*.spec.ts'],
        pattern:
          '^(?!.*\\|\\s*(?:safeHtml|dompurify)\\b)(?!.*\\bDOMPurify\\.sanitize\\s*\\().*(?:\\[innerHTML\\]|\\.innerHTML\\s*=|\\bbypassSecurityTrust\\w*\\s*\\()',
        goodExample: `<p>{{ safeMessage() }}</p>`,
        badExample: `<div [innerHTML]="userBio"></div>`,
        source: 'learned',
        createdAt: new Date().toISOString(),
      }),
  },
  {
    id: 'tm-missing-tests',
    ruleId: 'team-memory-missing-tests',
    title: 'Bổ sung Unit Test (.spec.ts) cho logic mới và edge cases',
    category: 'ai-logic',
    severity: 'medium',
    minOccurrences: 2,
    relatedRuleIds: ['ai-business-logic-and-edge-cases'],
    matchKeywords: ['unit test', 'missing test', 'spec.ts', 'coverage', 'thiếu test', 'viết test'],
    match: (c) =>
      /\b(unit\s+tests?|add\s+(?:a\s+)?tests?|missing\s+tests?|test\s+coverage|\.spec\.ts)\b/i.test(
        c.body
      ) || /(viết\s+test|thiếu\s+test|bổ\s+sung\s+test|unit\s+test)/iu.test(c.body),
    buildSuggestedRule: () =>
      ensureSafeSuggestedRule({
        id: 'team-memory-missing-tests',
        name: '[Team Memory] Yêu cầu Unit Test cho Service / Logic phức tạp',
        description:
          'Team yêu cầu các thay đổi logic nghiệp vụ mới trong service, util hoặc component phức tạp phải kèm unit test kiểm thử edge cases.',
        enabled: true,
        engine: 'ai-scoped',
        category: 'ai-logic',
        severity: 'medium',
        globs: ['**/*.service.ts', '**/*.util.ts', '**/*.store.ts', '!**/*.spec.ts'],
        triggers: ['export class', 'export function', '@Injectable'],
        promptInstruction:
          'Verify whether critical new business logic branches and edge cases have corresponding unit test coverage or testable pure methods.',
        source: 'learned',
        createdAt: new Date().toISOString(),
      }),
  },
  {
    id: 'tm-perf-n-plus-one',
    ruleId: 'team-memory-perf-n-plus-one',
    title: 'Tối ưu hiệu năng: tránh N+1 query, gọi hàm trong template & thiếu trackBy',
    category: 'ast',
    severity: 'high',
    minOccurrences: 2,
    relatedRuleIds: ['ng-template-method-call', 'ng-for-missing-track'],
    matchKeywords: ['n+1', 'performance', 'trackby', 'hiệu năng', 're-render', 'computed'],
    match: (c) =>
      /\b(n\+1|n\s*\+\s*1|trackby|performance|re-?render|method\s+in\s+template|pure\s+pipe)\b/i.test(
        c.body
      ) || /(hiệu\s+năng|gọi\s+hàm\s+trong\s+template|thiếu\s+track)/iu.test(c.body),
    buildSuggestedRule: () =>
      ensureSafeSuggestedRule({
        id: 'team-memory-perf-n-plus-one',
        name: '[Team Memory] Chặn nút cổ chai hiệu năng (N+1, template method, thiếu track)',
        description:
          'Tránh vòng lặp gọi API N+1, tránh gọi hàm nặng trong Angular template (dùng computed()/Pure Pipe) và luôn khai báo track/trackBy.',
        enabled: true,
        engine: 'ai-scoped',
        category: 'ast',
        severity: 'high',
        globs: ['**/*.component.html', '**/*.service.ts', '**/*.ts', '!**/*.spec.ts'],
        triggers: ['*ngFor', '@for', 'await ', '{{'],
        promptInstruction:
          'Check for N+1 sequential API/DB calls inside loops, expensive method calls in Angular templates instead of computed()/pure pipes, and missing track/trackBy keys.',
        source: 'learned',
        createdAt: new Date().toISOString(),
      }),
  },
  {
    id: 'tm-api-dto-validation',
    ruleId: 'team-memory-api-dto-validation',
    title: 'Kiểm soát API DTO & Validation đầu vào chặt chẽ',
    category: 'security',
    severity: 'high',
    minOccurrences: 2,
    relatedRuleIds: ['ai-security-and-auth', 'ai-business-logic-and-edge-cases'],
    matchKeywords: ['dto', 'validation', 'schema', 'payload', 'contract', 'zod', 'class-validator'],
    match: (c) =>
      /\b(dto|class-validator|zod|schema\s+validation|input\s+validation|validate\s+(?:input|payload|request|dto)|api\s+contract)\b/i.test(
        c.body
      ) || /(validate\s+dữ\s+liệu|kiểm\s+tra\s+dto|thiếu\s+validation)/iu.test(c.body),
    buildSuggestedRule: () =>
      ensureSafeSuggestedRule({
        id: 'team-memory-api-dto-validation',
        name: '[Team Memory] Bắt buộc DTO typing & Validation cho API Payload',
        description:
          'Mọi API request/response cần định nghĩa DTO rõ ràng và validate payload trước khi gửi hoặc xử lý.',
        enabled: true,
        engine: 'ai-scoped',
        category: 'security',
        severity: 'high',
        globs: ['**/*.service.ts', '**/*.controller.ts', '**/*.dto.ts', '!**/*.spec.ts'],
        triggers: ['dto', 'payload', 'body', 'post(', 'put(', 'patch('],
        promptInstruction:
          'Ensure API endpoints and service requests use typed DTOs and validate untrusted input payloads before processing.',
        source: 'learned',
        createdAt: new Date().toISOString(),
      }),
  },
];

async function fetchGitHubHistoricalComments(
  repoReal: string,
  maxPrs: number
): Promise<{
  comments: RawHistoricalPrComment[];
  scannedPrCount: number;
  repoFullName?: string;
  failureReason?: string;
}> {
  const remoteRes = await safeExec('git', ['remote', 'get-url', 'origin'], {
    cwd: repoReal,
    timeoutMs: 5_000,
  });

  if (!remoteRes.ok || !remoteRes.stdout.trim()) {
    return {
      comments: [],
      scannedPrCount: 0,
      failureReason: 'Không tìm thấy git remote origin (repo local).',
    };
  }

  const parsedRemote = parseGitHubOwnerRepo(remoteRes.stdout);
  if (!parsedRemote) {
    return {
      comments: [],
      scannedPrCount: 0,
      failureReason: `Không thể phân tích owner/repo từ remote origin (${remoteRes.stdout.trim()}).`,
    };
  }

  const { owner, repo } = parsedRemote;
  const repoFullName = `${owner}/${repo}`;

  // 1. Fetch closed/merged PRs
  const pullsRes = await safeExec(
    'gh',
    [
      'api',
      `repos/${owner}/${repo}/pulls?state=closed&sort=updated&direction=desc&per_page=${maxPrs}`,
    ],
    { cwd: repoReal, timeoutMs: GH_API_TIMEOUT_MS }
  );

  if (!pullsRes.ok) {
    return {
      comments: [],
      scannedPrCount: 0,
      repoFullName,
      failureReason: `gh api pulls thất bại (${pullsRes.stderr.trim() || 'chưa đăng nhập gh hoặc không truy cập được GitHub'}).`,
    };
  }

  const mergedPrNumbers = new Set<number>();
  const prTitles = new Map<number, string>();
  try {
    const rawPulls = JSON.parse(pullsRes.stdout) as GhPullRaw[];
    if (Array.isArray(rawPulls)) {
      for (const pr of rawPulls) {
        if (typeof pr.number === 'number' && pr.merged_at) {
          mergedPrNumbers.add(pr.number);
          if (pr.title) prTitles.set(pr.number, pr.title);
        }
      }
    }
  } catch {
    return {
      comments: [],
      scannedPrCount: 0,
      repoFullName,
      failureReason: 'Dữ liệu JSON từ gh api pulls không hợp lệ.',
    };
  }

  // 2. Fetch PR review comments (up to 3 pages of 100)
  const allFetched: RawHistoricalPrComment[] = [];
  for (let page = 1; page <= MAX_GH_COMMENT_PAGES; page++) {
    const commentsRes = await safeExec(
      'gh',
      [
        'api',
        `repos/${owner}/${repo}/pulls/comments?sort=updated&direction=desc&per_page=100&page=${page}`,
      ],
      { cwd: repoReal, timeoutMs: GH_API_TIMEOUT_MS }
    );

    if (!commentsRes.ok || !commentsRes.stdout.trim()) {
      break;
    }

    let parsedComments: GhReviewCommentRaw[] = [];
    try {
      const data = JSON.parse(commentsRes.stdout) as unknown;
      if (Array.isArray(data)) {
        parsedComments = data as GhReviewCommentRaw[];
      }
    } catch {
      break;
    }

    if (parsedComments.length === 0) break;

    for (const raw of parsedComments) {
      const prNumber = extractPrNumberFromUrl(raw.pull_request_url);
      if (!prNumber) continue;
      const body = sanitizeCommentBody(raw.body ?? '');
      const item: RawHistoricalPrComment = {
        prNumber,
        author: raw.user?.login?.trim() || 'unknown',
        path: toPosixPath(raw.path ?? ''),
        body,
        ...(raw.created_at ? { createdAt: raw.created_at } : {}),
        ...(raw.html_url ? { url: raw.html_url } : {}),
        ...(prTitles.has(prNumber) ? { prTitle: prTitles.get(prNumber) } : {}),
      };
      if (isUsableReviewComment(item)) {
        allFetched.push(item);
      }
    }

    if (parsedComments.length < 100) break;
  }

  // Prefer comments belonging to the fetched merged PRs when available
  const mergedFiltered =
    mergedPrNumbers.size > 0
      ? allFetched.filter((c) => mergedPrNumbers.has(c.prNumber))
      : allFetched;
  const finalComments = mergedFiltered.length > 0 ? mergedFiltered : allFetched;
  const scannedPrCount =
    mergedPrNumbers.size > 0
      ? mergedPrNumbers.size
      : new Set(finalComments.map((c) => c.prNumber)).size;

  return {
    comments: finalComments,
    scannedPrCount,
    repoFullName,
    ...(finalComments.length === 0
      ? { failureReason: `Không có PR review comment nào trên GitHub cho ${repoFullName}.` }
      : {}),
  };
}

async function collectRepoSourceFiles(repoReal: string): Promise<string[]> {
  const results: string[] = [];
  const visited = new Set<string>();

  const walk = async (dirAbs: string, relPrefix: string, depth: number): Promise<void> => {
    if (depth > 8 || results.length >= MAX_LOCAL_SCAN_FILES) return;
    let dirReal: string;
    try {
      dirReal = await fs.realpath(dirAbs);
    } catch {
      return;
    }
    if (dirReal !== repoReal && !isContainedRealpath(dirReal, repoReal)) return;
    if (visited.has(dirReal)) return;
    visited.add(dirReal);

    let entries: import('node:fs').Dirent[];
    try {
      entries = await fs.readdir(dirReal, { withFileTypes: true });
    } catch {
      return;
    }

    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (results.length >= MAX_LOCAL_SCAN_FILES) break;
      if (IGNORED_SCAN_DIRS.has(entry.name)) continue;

      const childAbs = path.join(dirReal, entry.name);
      const childRel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;

      if (entry.isDirectory()) {
        await walk(childAbs, childRel, depth + 1);
      } else if (entry.isFile()) {
        if (/\.(?:ts|tsx|html)$/i.test(entry.name) && !/\.spec\.ts$/i.test(entry.name)) {
          results.push(childRel);
        }
      }
    }
  };

  await walk(repoReal, '', 0);
  return results;
}

async function collectLocalHistoryFallbackSignals(repoReal: string): Promise<{
  comments: RawHistoricalPrComment[];
  extraBoundaries: ArchitecturalBoundaryRule[];
  scannedCommitsCount: number;
  reviewerCounts: Map<string, number>;
}> {
  const comments: RawHistoricalPrComment[] = [];
  const extraBoundaries: ArchitecturalBoundaryRule[] = [];
  const reviewerCounts = new Map<string, number>();
  let scannedCommitsCount = 0;

  // 1. Analyze git log -n 100 --stat
  const logRes = await safeExec(
    'git',
    ['log', '-n', '100', '--stat', '--pretty=format:COMMIT|%h|%an|%aI|%s'],
    { cwd: repoReal, timeoutMs: GIT_TIMEOUT_MS }
  );

  if (logRes.ok && logRes.stdout.trim()) {
    const lines = logRes.stdout.split(/\r?\n/);
    let currentCommit: {
      hash: string;
      author: string;
      date: string;
      subject: string;
      prNum: number;
      files: string[];
    } | null = null;

    const flushCommit = (): void => {
      if (!currentCommit) return;
      scannedCommitsCount++;
      const login = currentCommit.author.trim() || 'local-dev';
      reviewerCounts.set(login, (reviewerCounts.get(login) ?? 0) + 1);

      const primaryPath = currentCommit.files[0] ?? 'src/app';
      if (currentCommit.subject.length >= 12) {
        comments.push({
          prNumber: currentCommit.prNum,
          author: login,
          path: primaryPath,
          body: `[Commit ${currentCommit.hash}] ${currentCommit.subject}`,
          createdAt: currentCommit.date,
        });
      }
      currentCommit = null;
    };

    for (const line of lines) {
      if (line.startsWith('COMMIT|')) {
        flushCommit();
        const parts = line.split('|');
        const hash = parts[1] ?? '';
        const author = parts[2] ?? 'local-dev';
        const date = parts[3] ?? new Date().toISOString();
        const subject = parts.slice(4).join('|').trim();
        // Only record real GitHub PR references (merge/squash commits); never fabricate synthetic PR numbers
        const prMatch =
          subject.match(/\(#(\d{1,6})\)\s*$/) ??
          subject.match(/\bMerge pull request #(\d{1,6})\b/i);
        const prNum = prMatch?.[1] ? Number.parseInt(prMatch[1], 10) : 0;
        currentCommit = { hash, author, date, subject, prNum, files: [] };
      } else if (currentCommit && line.includes('|')) {
        const filePart = line.split('|')[0]?.trim();
        if (filePart && !filePart.includes('files changed')) {
          currentCommit.files.push(toPosixPath(filePart));
        }
      }
    }
    flushCommit();
  }

  // 2. NEVER mine .review-rules/suppressions.json (user-dismissed false positives!) or
  // .review-rules/rules.json into new enforceable team memory rules.

  // 3. Scan repo source files for cross-feature imports & recurring local patterns
  const sourceFiles = await collectRepoSourceFiles(repoReal);
  const boundaryMap = new Map<string, ArchitecturalBoundaryRule>();
  const addBoundary = (
    fromCluster: string,
    forbiddenTarget: string,
    reason: string,
    severity: ArchitecturalBoundaryRule['severity']
  ): void => {
    const key = `${fromCluster.toLowerCase()}->${forbiddenTarget.toLowerCase()}`;
    if (boundaryMap.has(key)) return;
    boundaryMap.set(key, {
      id: `boundary-${slugify(`${fromCluster}-to-${forbiddenTarget}`, 42)}`,
      fromCluster,
      forbiddenTarget,
      reason,
      severity,
      examplePrNumbers: [],
      enabled: true,
    });
  };

  let missingOnPushCount = 0;
  let subscribeCount = 0;
  let explicitAnyCount = 0;
  let directHttpInComponentCount = 0;
  let innerHtmlCount = 0;
  let emptyCatchCount = 0;

  for (const relPath of sourceFiles) {
    const absPath = path.join(repoReal, ...relPath.split('/'));
    let content: string;
    try {
      const realFile = await fs.realpath(absPath);
      if (!isContainedRealpath(realFile, repoReal)) continue;
      const st = await fs.stat(realFile);
      if (!st.isFile() || st.size > MAX_LOCAL_FILE_BYTES) continue;
      content = await fs.readFile(realFile, 'utf8');
    } catch {
      continue;
    }

    const fromCluster = extractFeatureClusterFromPath(relPath);

    // Check imports in TS files
    if (/\.tsx?$/i.test(relPath)) {
      const importRe = /import\s+(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g;
      for (const m of content.matchAll(importRe)) {
        const spec = m[1] ?? '';
        if (!spec) continue;

        // Cross-feature import detection
        if (fromCluster?.startsWith('features/')) {
          const resolvedSpec = spec.startsWith('.')
            ? toPosixPath(path.posix.normalize(path.posix.join(path.posix.dirname(relPath), spec)))
            : spec;
          const targetCluster = extractFeatureClusterFromPath(resolvedSpec);
          if (targetCluster?.startsWith('features/') && targetCluster !== fromCluster) {
            addBoundary(
              fromCluster,
              targetCluster,
              `Phát hiện import chéo từ ${fromCluster} sang ${targetCluster} trong ${relPath}; cần tách contract chung về shared/.`,
              'high'
            );
            comments.push({
              prNumber: 0,
              author: 'local-analyzer',
              path: relPath,
              body: `Cross-feature import detected: ${fromCluster} should not import internal code from ${targetCluster}.`,
            });
          }
        }

        // shared/ importing features/*
        if (fromCluster === 'shared' && /(?:^|\/)features\//i.test(spec)) {
          addBoundary(
            'shared',
            'features/*',
            `Thư mục shared/ không được phụ thuộc ngược vào features/ (phát hiện tại ${relPath}).`,
            'critical'
          );
        }
      }

      // Direct HttpClient in Component
      if (/\.component\.ts$/i.test(relPath) && /\bHttpClient\b/.test(content)) {
        directHttpInComponentCount++;
        addBoundary(
          'components',
          'HttpClient',
          `Component không nên inject HttpClient trực tiếp (phát hiện tại ${relPath}); hãy gọi qua Service/Facade.`,
          'high'
        );
        if (directHttpInComponentCount <= 3) {
          comments.push({
            prNumber: 0,
            author: 'local-analyzer',
            path: relPath,
            body: `Component directly injects HttpClient; move HTTP calls to a Service or BaseApiService.`,
          });
        }
      }

      // Missing OnPush in Component
      if (
        /\.component\.ts$/i.test(relPath) &&
        /@Component\s*\(/.test(content) &&
        !/ChangeDetectionStrategy\.OnPush/.test(content)
      ) {
        missingOnPushCount++;
        if (missingOnPushCount <= 3) {
          comments.push({
            prNumber: 0,
            author: 'local-analyzer',
            path: relPath,
            body: `Component is missing ChangeDetectionStrategy.OnPush.`,
          });
        }
      }

      // RxJS .subscribe() without takeUntilDestroyed / takeUntil
      if (
        /\.component\.ts$/i.test(relPath) &&
        /\.subscribe\s*\(/.test(content) &&
        !/\b(takeUntilDestroyed|takeUntil|first|take\s*\(\s*1\s*\)|unsubscribe)\b/.test(content)
      ) {
        subscribeCount++;
        if (subscribeCount <= 3) {
          comments.push({
            prNumber: 0,
            author: 'local-analyzer',
            path: relPath,
            body: `RxJS .subscribe() without takeUntilDestroyed() may cause a memory leak.`,
          });
        }
      }

      // Explicit any
      if (/:\s*any\b|\bas\s+any\b/.test(content)) {
        explicitAnyCount++;
        if (explicitAnyCount <= 3) {
          comments.push({
            prNumber: 0,
            author: 'local-analyzer',
            path: relPath,
            body: `Avoid explicit any type; replace with a strict TypeScript interface for type safety.`,
          });
        }
      }

      // Empty catch
      if (/\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}/.test(content)) {
        emptyCatchCount++;
        if (emptyCatchCount <= 3) {
          comments.push({
            prNumber: 0,
            author: 'local-analyzer',
            path: relPath,
            body: `Empty catch block swallows errors; add proper error handling and logging.`,
          });
        }
      }
    }

    if (/\.component\.html$/i.test(relPath) && /\[innerHTML\]/i.test(content)) {
      innerHtmlCount++;
      if (innerHtmlCount <= 2) {
        comments.push({
          prNumber: 0,
          author: 'local-analyzer',
          path: relPath,
          body: `Avoid binding [innerHTML] without DomSanitizer to prevent XSS vulnerabilities.`,
        });
      }
    }
  }

  // Always add canonical baseline boundary if feature folders exist and no cross-feature boundary was detected yet
  if (boundaryMap.size === 0) {
    const hasShared = sourceFiles.some((f) => /(?:^|\/)shared\//i.test(f));
    const hasFeatures = sourceFiles.some((f) => /(?:^|\/)features\//i.test(f));
    if (hasShared && hasFeatures) {
      addBoundary(
        'shared',
        'features/*',
        'Tầng shared/ chỉ chứa tài sản dùng chung, cấm phụ thuộc ngược vào features/*.',
        'critical'
      );
    }
  }

  for (const b of boundaryMap.values()) {
    extraBoundaries.push(b);
  }

  return {
    comments,
    extraBoundaries,
    scannedCommitsCount,
    reviewerCounts,
  };
}

function mineBoundariesFromComments(
  comments: RawHistoricalPrComment[],
  extraBoundaries: ArchitecturalBoundaryRule[] = []
): ArchitecturalBoundaryRule[] {
  const map = new Map<string, ArchitecturalBoundaryRule>();

  const upsert = (
    fromCluster: string,
    forbiddenTarget: string,
    reason: string,
    severity: ArchitecturalBoundaryRule['severity'],
    prNumber?: number
  ): void => {
    const cleanFrom = fromCluster.trim();
    const cleanTarget = forbiddenTarget.trim();
    if (!cleanFrom || !cleanTarget || cleanFrom.toLowerCase() === cleanTarget.toLowerCase()) return;

    const key = `${cleanFrom.toLowerCase()}->${cleanTarget.toLowerCase()}`;
    const existing = map.get(key);
    if (existing) {
      if (prNumber && prNumber > 0 && !existing.examplePrNumbers.includes(prNumber)) {
        existing.examplePrNumbers.push(prNumber);
        existing.examplePrNumbers.sort((a, b) => b - a);
      }
      return;
    }

    map.set(key, {
      id: `boundary-${slugify(`${cleanFrom}-to-${cleanTarget}`, 42)}`,
      fromCluster: cleanFrom,
      forbiddenTarget: cleanTarget,
      reason,
      severity,
      examplePrNumbers: prNumber && prNumber > 0 ? [prNumber] : [],
      enabled: true,
    });
  };

  for (const b of extraBoundaries) {
    const key = `${b.fromCluster.toLowerCase()}->${b.forbiddenTarget.toLowerCase()}`;
    if (!map.has(key)) {
      map.set(key, { ...b, examplePrNumbers: [...b.examplePrNumbers] });
    }
  }

  for (const comment of comments) {
    const body = comment.body ?? '';
    const lower = body.toLowerCase();
    const fromCluster = extractFeatureClusterFromPath(comment.path);
    const mentionedTargets = extractMentionedFeatureTargets(body);

    // 1. Cross-feature boundary: file is in features/A, comment forbids importing features/B
    if (fromCluster?.startsWith('features/')) {
      for (const target of mentionedTargets) {
        if (target !== fromCluster) {
          upsert(
            fromCluster,
            target,
            `Cấm import chéo nội bộ từ ${fromCluster} sang ${target}; dùng tầng shared/ hoặc public API.`,
            'high',
            comment.prNumber
          );
        }
      }
    }

    // 2. Explicit pair in comment text e.g. "crm -> checkout" or "features/crm should not import features/checkout"
    if (mentionedTargets.length >= 2) {
      const [first, second] = mentionedTargets;
      if (first !== second && /\b(import|depend|cấm|không được|never|forbid|don't|boundary|->|→)\b/i.test(lower)) {
        upsert(
          first,
          second,
          `Cấm import chéo giữa ${first} và ${second} theo quy ước kiến trúc của team.`,
          'high',
          comment.prNumber
        );
      }
    }

    // 3. Component -> HttpClient boundary
    if (
      /\bhttpclient\b/i.test(body) &&
      (fromCluster === 'components' ||
        /\.component\.ts$/i.test(comment.path) ||
        /\bcomponent\b/i.test(lower))
    ) {
      upsert(
        'components',
        'HttpClient',
        'Component không được gọi trực tiếp HttpClient; bắt buộc đi qua Service / Facade / BaseApiService.',
        'high',
        comment.prNumber
      );
    }

    // 4. shared -> features/* boundary
    if (
      (fromCluster === 'shared' || /\bshared\b/i.test(lower)) &&
      /\bfeatures\//i.test(lower) &&
      /\b(import|depend|cấm|không được|never|forbid|don't|avoid|boundary)\b/i.test(lower)
    ) {
      upsert(
        'shared',
        'features/*',
        'Tầng shared/ không được phụ thuộc ngược vào bất kỳ feature module nào (features/*).',
        'critical',
        comment.prNumber
      );
    }

    // 5. core -> features/* boundary
    if (
      fromCluster === 'core' &&
      /\bfeatures\//i.test(lower) &&
      /\b(import|depend|cấm|không được|never|forbid|don't|avoid|boundary)\b/i.test(lower)
    ) {
      upsert(
        'core',
        'features/*',
        'Tầng core/ không được import trực tiếp từ features/*.',
        'high',
        comment.prNumber
      );
    }
  }

  const severityOrder: Record<ArchitecturalBoundaryRule['severity'], number> = {
    critical: 0,
    high: 1,
    medium: 2,
  };

  return Array.from(map.values()).sort(
    (a, b) =>
      severityOrder[a.severity] - severityOrder[b.severity] ||
      b.examplePrNumbers.length - a.examplePrNumbers.length ||
      a.fromCluster.localeCompare(b.fromCluster)
  );
}

function extractCustomKeywords(body: string): string[] {
  const found: string[] = [];
  const seen = new Set<string>();

  const pushToken = (raw: string): void => {
    const cleaned = raw.trim().replace(/^['"`]+|['"`]+$/g, '');
    if (cleaned.length < 4 || cleaned.length > 42) return;
    const lower = cleaned.toLowerCase();
    if (CUSTOM_KEYWORD_STOPWORDS.has(lower)) return;
    // Skip doc/config filenames (e.g. CLAUDE.md, AGENTS.md, rules.json) so we never generate junk doc rules
    if (/\.(?:md|mdx|mdc|json|ya?ml|txt|lock|log)$/i.test(lower)) return;
    if (!/^[a-zA-Z_$@][a-zA-Z0-9_$.-]*$/.test(cleaned)) return;
    if (seen.has(lower)) return;
    seen.add(lower);
    found.push(cleaned);
  };

  // Prioritize backticked technical symbols e.g. `localStorage`, `moment`, `DatePipe`
  for (const m of body.matchAll(/`([a-zA-Z_$@][a-zA-Z0-9_$.-]{2,40})`/g)) {
    if (m[1]) pushToken(m[1]);
  }

  // Also capture PascalCase / camelCase / dot-API identifiers like `localStorage.setItem`, `window.open`
  for (const m of body.matchAll(/\b([a-z][a-z0-9]*[A-Z][a-zA-Z0-9]*|[A-Z][a-z0-9]+[A-Z][a-zA-Z0-9]*|[a-zA-Z_$][a-zA-Z0-9_$]*\.[a-zA-Z_$][a-zA-Z0-9_$]*)\b/g)) {
    if (m[1]) pushToken(m[1]);
  }

  return found;
}

function clusterCommentsIntoPatterns(comments: RawHistoricalPrComment[]): TeamMemoryPattern[] {
  const patterns: TeamMemoryPattern[] = [];
  const matchedIndices = new Set<number>();

  // 1. Deterministic theme clustering
  for (const theme of THEME_DEFINITIONS) {
    const matching: RawHistoricalPrComment[] = [];
    for (let i = 0; i < comments.length; i++) {
      const c = comments[i];
      if (theme.match(c)) {
        matching.push(c);
        matchedIndices.add(i);
      }
    }

    if (matching.length < theme.minOccurrences) continue;

    const examplePrNumbers = Array.from(
      new Set(matching.map((c) => c.prNumber).filter((n) => Number.isFinite(n) && n > 0))
    ).sort((a, b) => b - a);

    const exampleComments = matching.slice(0, 4).map((c) => ({
      prNumber: c.prNumber,
      author: c.author,
      path: c.path,
      body: c.body.length > 320 ? `${c.body.slice(0, 317).trimEnd()}...` : c.body,
      ...(c.url ? { url: c.url } : {}),
    }));

    patterns.push({
      id: theme.id,
      title: theme.title,
      category: theme.category,
      severity: theme.severity,
      occurrences: matching.length,
      examplePrNumbers,
      exampleComments,
      suggestedRule: theme.buildSuggestedRule(matching),
      approved: false,
    });
  }

  // 2. Frequent custom reviewer keywords across unmatched comments
  const keywordBuckets = new Map<
    string,
    { canonical: string; comments: RawHistoricalPrComment[] }
  >();

  for (let i = 0; i < comments.length; i++) {
    if (matchedIndices.has(i)) continue;
    const c = comments[i];
    const keywords = extractCustomKeywords(c.body);
    for (const kw of keywords) {
      const key = kw.toLowerCase();
      const bucket = keywordBuckets.get(key) ?? { canonical: kw, comments: [] };
      if (!bucket.comments.includes(c)) {
        bucket.comments.push(c);
      }
      keywordBuckets.set(key, bucket);
    }
  }

  const sortedCustom = Array.from(keywordBuckets.values())
    .filter((b) => b.comments.length >= 2)
    .sort((a, b) => b.comments.length - a.comments.length || a.canonical.localeCompare(b.canonical))
    .slice(0, 5);

  for (const bucket of sortedCustom) {
    const token = bucket.canonical;
    const slug = slugify(token, 28) || 'keyword';
    const regexPattern = `\\b${escapeRegExp(token)}\\b`;
    const safety = checkRegexSafety(regexPattern);

    const examplePrNumbers = Array.from(
      new Set(bucket.comments.map((c) => c.prNumber).filter((n) => Number.isFinite(n) && n > 0))
    ).sort((a, b) => b - a);

    const suggestedRule = ensureSafeSuggestedRule({
      id: `team-memory-custom-${slug}`,
      name: `[Team Memory] Quy ước liên quan đến \`${token}\``,
      description: `Reviewer trong team đã nhắc đến \`${token}\` ${bucket.comments.length} lần trong các PR gần đây.`,
      enabled: true,
      engine: safety.safe ? 'ast-regex' : 'ai-scoped',
      category: 'consistency',
      severity: 'medium',
      globs: ['**/*.ts', '!**/*.spec.ts'],
      ...(safety.safe
        ? { pattern: regexPattern }
        : {
            triggers: [token],
            promptInstruction: `Enforce the team review convention around \`${token}\` based on recent PR reviews.`,
          }),
      source: 'learned',
      createdAt: new Date().toISOString(),
    });

    patterns.push({
      id: `tm-custom-${slug}`,
      title: `Quy ước lặp lại liên quan đến \`${token}\``,
      category: 'consistency',
      severity: 'medium',
      occurrences: bucket.comments.length,
      examplePrNumbers,
      exampleComments: bucket.comments.slice(0, 4).map((c) => ({
        prNumber: c.prNumber,
        author: c.author,
        path: c.path,
        body: c.body.length > 320 ? `${c.body.slice(0, 317).trimEnd()}...` : c.body,
        ...(c.url ? { url: c.url } : {}),
      })),
      suggestedRule,
      approved: false,
    });
  }

  const severityOrder: Record<FindingSeverity, number> = {
    critical: 0,
    high: 1,
    medium: 2,
    low: 3,
    info: 4,
  };

  return patterns.sort(
    (a, b) =>
      b.occurrences - a.occurrences ||
      severityOrder[a.severity] - severityOrder[b.severity] ||
      a.title.localeCompare(b.title)
  );
}

function buildTopReviewers(
  comments: RawHistoricalPrComment[],
  fallbackCounts?: Map<string, number>
): Array<{ login: string; commentCount: number }> {
  const counts = new Map<string, number>();
  for (const c of comments) {
    const login = (c.author ?? '').trim();
    if (!login || login === 'local-analyzer' || login === 'repo-rules' || login === 'repo-suppressions') {
      continue;
    }
    counts.set(login, (counts.get(login) ?? 0) + 1);
  }

  if (counts.size === 0 && fallbackCounts) {
    for (const [login, count] of fallbackCounts.entries()) {
      counts.set(login, count);
    }
  }

  return Array.from(counts.entries())
    .map(([login, commentCount]) => ({ login, commentCount }))
    .sort((a, b) => b.commentCount - a.commentCount || a.login.localeCompare(b.login))
    .slice(0, 8);
}

function buildBoundaryReviewRule(boundary: ArchitecturalBoundaryRule): ReviewRule {
  const fromLower = boundary.fromCluster.toLowerCase();
  const targetLower = boundary.forbiddenTarget.toLowerCase();

  let globs: string[] = ['**/*.ts', '!**/*.spec.ts'];
  if (fromLower.startsWith('features/')) {
    const featName = fromLower.slice('features/'.length);
    globs = [`**/features/${featName}/**/*.ts`, '!**/*.spec.ts'];
  } else if (fromLower === 'components') {
    globs = ['**/*.component.ts', '!**/*.spec.ts'];
  } else if (fromLower === 'shared') {
    globs = ['**/shared/**/*.ts', '!**/*.spec.ts'];
  } else if (fromLower === 'core') {
    globs = ['**/core/**/*.ts', '!**/*.spec.ts'];
  }

  let pattern: string | undefined;
  if (targetLower === 'httpclient') {
    pattern = '\\bHttpClient\\b';
  } else if (targetLower === 'features/*') {
    pattern = `from\\s+['"][^'"]*features/`;
  } else if (targetLower.startsWith('features/')) {
    const featName = escapeRegExp(targetLower.slice('features/'.length));
    pattern = `from\\s+['"][^'"]*(?:features/|\\.\\./)${featName}(?:/|['"])`;
  } else {
    pattern = `\\b${escapeRegExp(boundary.forbiddenTarget)}\\b`;
  }

  const safety = pattern ? checkRegexSafety(pattern) : { safe: false };

  return ensureSafeSuggestedRule({
    id: `team-memory-${boundary.id}`,
    name: `[Team Boundary] ${boundary.fromCluster} không được import ${boundary.forbiddenTarget}`,
    description: boundary.reason,
    enabled: true,
    engine: safety.safe ? 'ast-regex' : 'ai-scoped',
    category: 'structure',
    severity: boundary.severity,
    globs,
    ...(safety.safe
      ? { pattern }
      : {
          triggers: [boundary.forbiddenTarget, 'import '],
          promptInstruction: `Enforce architectural boundary: ${boundary.fromCluster} must not import ${boundary.forbiddenTarget}. Reason: ${boundary.reason}`,
        }),
    source: 'learned',
    createdAt: new Date().toISOString(),
  });
}

function getTeamDnaFilePath(repoReal: string): string {
  return path.join(repoReal, RULES_DIR_NAME, TEAM_DNA_FILE_NAME);
}

function getRulesFilePath(repoReal: string): string {
  return path.join(repoReal, RULES_DIR_NAME, RULES_FILE_NAME);
}

export async function loadTeamMemoryProfile(repoPath: string): Promise<TeamMemoryProfile | null> {
  let repoReal: string;
  try {
    repoReal = await validateRepoPath(repoPath);
  } catch {
    return null;
  }

  let dnaPath: string;
  try {
    dnaPath = await assertSafeReviewRulesPath(repoReal, TEAM_DNA_FILE_NAME);
  } catch {
    return null;
  }
  try {
    const raw = await fs.readFile(dnaPath, 'utf8');
    if (!raw.trim()) return null;
    const parsed = JSON.parse(raw) as Partial<TeamMemoryProfile>;
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      !Array.isArray(parsed.patterns) ||
      !Array.isArray(parsed.boundaries)
    ) {
      return null;
    }
    return {
      ...(parsed as TeamMemoryProfile),
      savedFilePath: parsed.savedFilePath ?? dnaPath,
    };
  } catch {
    return null;
  }
}

export async function learnTeamReviewMemory(
  params: LearnTeamReviewMemoryParams
): Promise<TeamMemoryProfile> {
  const repoReal = await validateRepoPath(params.repoPath);
  const rawMaxPrs =
    typeof params.maxPrs === 'number' && Number.isFinite(params.maxPrs) ? params.maxPrs : 50;
  const maxPrs = Math.min(100, Math.max(1, Math.floor(rawMaxPrs)));
  const allowLocalFallback = params.includeLocalHistoryFallback !== false;

  let comments: RawHistoricalPrComment[] = [];
  let scannedPrCount = 0;
  let repoName = path.basename(repoReal);
  let warning: string | undefined;
  let extraBoundaries: ArchitecturalBoundaryRule[] = [];
  let fallbackReviewerCounts: Map<string, number> | undefined;

  if (params.githubFetcherOverride) {
    const overridden = await params.githubFetcherOverride();
    comments = overridden.filter(isUsableReviewComment);
    scannedPrCount = new Set(comments.map((c) => c.prNumber).filter((n) => n > 0)).size;
  } else {
    const ghResult = await fetchGitHubHistoricalComments(repoReal, maxPrs);
    if (ghResult.repoFullName) {
      repoName = ghResult.repoFullName;
    }
    comments = ghResult.comments;
    scannedPrCount = ghResult.scannedPrCount;
    if (ghResult.failureReason && comments.length === 0) {
      warning = ghResult.failureReason;
    }
  }

  // Fallback to Local Git History + .review-rules + Repo Import Analysis when needed
  if (comments.length === 0 && allowLocalFallback) {
    const localSignals = await collectLocalHistoryFallbackSignals(repoReal);
    comments = localSignals.comments;
    extraBoundaries = localSignals.extraBoundaries;
    fallbackReviewerCounts = localSignals.reviewerCounts;
    const prNums = new Set(comments.map((c) => c.prNumber).filter((n) => n > 0));
    scannedPrCount = prNums.size > 0 ? prNums.size : localSignals.scannedCommitsCount;
    const prefix = warning ? `${warning} ` : '';
    warning = `${prefix}Đã sử dụng chế độ Local History Fallback (phân tích git log và cấu trúc import trong repo).`;
  }

  // Preserve previous approval/enabled flags if team-dna.json already existed
  const existingProfile = await loadTeamMemoryProfile(repoReal);
  const previouslyApprovedIds = new Set(
    (existingProfile?.patterns ?? []).filter((p) => p.approved).map((p) => p.id)
  );
  const previousBoundaryEnabled = new Map(
    (existingProfile?.boundaries ?? []).map((b) => [b.id, b.enabled])
  );

  const patterns = clusterCommentsIntoPatterns(comments).map((p) => ({
    ...p,
    approved: previouslyApprovedIds.has(p.id),
  }));

  const boundaries = mineBoundariesFromComments(comments, extraBoundaries).map((b) => ({
    ...b,
    enabled: previousBoundaryEnabled.has(b.id) ? Boolean(previousBoundaryEnabled.get(b.id)) : true,
  }));

  const topReviewers = buildTopReviewers(comments, fallbackReviewerCounts);
  const dnaPath = await assertSafeReviewRulesPath(repoReal, TEAM_DNA_FILE_NAME);

  const profile: TeamMemoryProfile = {
    id: `team-memory-${crypto.randomBytes(6).toString('hex')}`,
    repoPath: repoReal,
    repoName,
    generatedAt: new Date().toISOString(),
    scannedPrCount,
    totalCommentsAnalyzed: comments.length,
    topReviewers,
    patterns,
    boundaries,
    savedFilePath: dnaPath,
    ...(warning ? { warning } : {}),
  };

  await writeJsonFileAtomic(dnaPath, profile);
  return profile;
}

export async function saveTeamMemoryRulesToRepo(
  repoPath: string,
  patternIds: string[],
  boundaryIds?: string[]
): Promise<{ savedRulesCount: number; savedBoundariesCount: number; rulesFilePath: string }> {
  const repoReal = await validateRepoPath(repoPath);
  await assertSafeReviewRulesPath(repoReal, TEAM_DNA_FILE_NAME);
  await assertSafeReviewRulesPath(repoReal, RULES_FILE_NAME);
  const profile = await loadTeamMemoryProfile(repoReal);
  if (!profile) {
    throw new Error(
      `No Team Review Memory profile found at ${getTeamDnaFilePath(repoReal)}. Run learnTeamReviewMemory first.`
    );
  }

  const patternIdSet = new Set(patternIds.map((id) => id.trim()).filter(Boolean));
  const hasExplicitBoundaryIds = Array.isArray(boundaryIds);
  const boundaryIdSet = new Set((boundaryIds ?? []).map((id) => id.trim()).filter(Boolean));

  const existingEffective = loadEffectiveRules(repoReal);
  const existingCustom = loadCustomRules(repoReal);
  const customById = new Map(existingCustom.map((r) => [r.id, r]));
  const existingNames = new Set(
    existingEffective.map((r) => normalizeTextForCompare(r.name)).filter(Boolean)
  );

  const ruleSemanticSignature = (rule: ReviewRule): string =>
    JSON.stringify({
      id: rule.id,
      name: rule.name,
      description: rule.description,
      enabled: rule.enabled,
      engine: rule.engine,
      category: rule.category,
      severity: rule.severity,
      globs: [...(rule.globs ?? [])].sort(),
      excludeGlobs: [...(rule.excludeGlobs ?? [])].sort(),
      pattern: rule.pattern ?? null,
      fixPattern: rule.fixPattern ?? null,
      triggers: [...(rule.triggers ?? [])].sort(),
      promptInstruction: rule.promptInstruction ?? null,
      allowedPaths: [...(rule.allowedPaths ?? [])].sort(),
      disallowedPaths: [...(rule.disallowedPaths ?? [])].sort(),
    });

  const ruleFunctionalKey = (rule: ReviewRule): string | null => {
    if (rule.engine === 'ast-regex' && rule.pattern) {
      const positiveGlobs = [...(rule.globs ?? [])]
        .filter((g) => !g.startsWith('!'))
        .sort()
        .join(',');
      return `ast-regex::${rule.pattern.trim()}::${positiveGlobs}`;
    }
    return null;
  };

  const existingFunctionalKeys = new Set<string>();
  for (const r of existingCustom) {
    const fk = ruleFunctionalKey(r);
    if (fk) existingFunctionalKeys.add(fk);
  }

  let savedRulesCount = 0;
  let savedBoundariesCount = 0;

  const mergeRuleCleanly = (rule: ReviewRule, fallbackSlug?: string): boolean => {
    const safeRule = validateAndSanitizeTeamMemoryRule(
      {
        ...rule,
        enabled: true,
        source: 'learned',
        createdAt: rule.createdAt ?? new Date().toISOString(),
      },
      fallbackSlug
    );
    if (!safeRule) {
      return false;
    }

    const normName = normalizeTextForCompare(safeRule.name);
    const existingRule = customById.get(safeRule.id);
    const funcKey = ruleFunctionalKey(safeRule);

    if (existingRule) {
      // Idempotent: if the exact same rule already exists unchanged, do not report as newly saved
      if (ruleSemanticSignature(existingRule) === ruleSemanticSignature(safeRule)) {
        return false;
      }
      saveRule(repoReal, safeRule);
      customById.set(safeRule.id, safeRule);
      if (funcKey) existingFunctionalKeys.add(funcKey);
      return true;
    }

    if (normName && existingNames.has(normName)) {
      // Skip duplicate rule with the same normalized name
      return false;
    }

    if (funcKey && existingFunctionalKeys.has(funcKey)) {
      // Skip duplicate rule with identical engine + pattern + target globs (e.g. duplicate HttpClient rules)
      return false;
    }

    saveRule(repoReal, safeRule);
    customById.set(safeRule.id, safeRule);
    if (normName) existingNames.add(normName);
    if (funcKey) existingFunctionalKeys.add(funcKey);
    return true;
  };

  const removePreviouslySavedTeamRule = (rawRuleId: string | undefined, fallbackSlug?: string): void => {
    const candidateIds = new Set<string>();
    if (typeof rawRuleId === 'string' && rawRuleId.trim().startsWith('team-memory-')) {
      candidateIds.add(rawRuleId.trim());
    }
    candidateIds.add(normalizeTeamMemoryRuleId(rawRuleId, fallbackSlug));
    for (const id of candidateIds) {
      if (!id.startsWith('team-memory-') || BUILTIN_RULE_ID_SET.has(id)) continue;
      if (customById.has(id)) {
        deleteRule(repoReal, id);
        customById.delete(id);
      }
    }
  };

  const updatedPatterns: TeamMemoryPattern[] = profile.patterns.map((pattern) => {
    if (!patternIdSet.has(pattern.id)) {
      removePreviouslySavedTeamRule(pattern.suggestedRule?.id, slugify(pattern.id, 32) || 'pattern');
      return {
        ...pattern,
        approved: false,
      };
    }
    const merged = mergeRuleCleanly(pattern.suggestedRule, slugify(pattern.id, 32) || 'pattern');
    if (merged) {
      savedRulesCount++;
    }
    const sanitizedRule = validateAndSanitizeTeamMemoryRule(
      pattern.suggestedRule,
      slugify(pattern.id, 32) || 'pattern'
    );
    return {
      ...pattern,
      ...(sanitizedRule ? { suggestedRule: sanitizedRule } : {}),
      approved: Boolean(sanitizedRule),
    };
  });

  const updatedBoundaries: ArchitecturalBoundaryRule[] = profile.boundaries.map((boundary) => {
    const shouldEnable = hasExplicitBoundaryIds ? boundaryIdSet.has(boundary.id) : boundary.enabled;
    if (hasExplicitBoundaryIds && shouldEnable) {
      const boundaryRule = buildBoundaryReviewRule(boundary);
      const merged = mergeRuleCleanly(boundaryRule, slugify(boundary.id, 32) || 'boundary');
      if (merged) {
        savedBoundariesCount++;
      }
    } else if (hasExplicitBoundaryIds && !shouldEnable) {
      removePreviouslySavedTeamRule(`team-memory-${boundary.id}`);
    }
    return {
      ...boundary,
      enabled: shouldEnable,
    };
  });

  const updatedProfile: TeamMemoryProfile = {
    ...profile,
    patterns: updatedPatterns,
    boundaries: updatedBoundaries,
    savedFilePath: getTeamDnaFilePath(repoReal),
  };

  await writeJsonFileAtomic(getTeamDnaFilePath(repoReal), updatedProfile);

  return {
    savedRulesCount,
    savedBoundariesCount,
    rulesFilePath: getRulesFilePath(repoReal),
  };
}

function formatCitation(title: string, prNumbers: number[], occurrences: number): string {
  const uniquePrs = Array.from(new Set(prNumbers.filter((n) => Number.isFinite(n) && n > 0))).slice(
    0,
    3
  );
  if (uniquePrs.length > 0) {
    const prList = uniquePrs.map((n) => `#${n}`).join(', ');
    const countLabel = occurrences > 0 ? ` (${occurrences} lần)` : '';
    return `Team từng chặn lỗi tương tự ở PR ${prList}${countLabel}`;
  }
  return `Team từng ghi nhận mẫu "${title}" (${Math.max(1, occurrences)} lần trong lịch sử repo)`;
}

function findThemeForPattern(pattern: TeamMemoryPattern): ThemeDefinition | undefined {
  return THEME_DEFINITIONS.find(
    (t) => t.id === pattern.id || t.ruleId === pattern.suggestedRule.id
  );
}

function scorePatternMatchForFinding(finding: Finding, pattern: TeamMemoryPattern): number {
  const findingRuleId = (finding.ruleId ?? '').toLowerCase();
  const suggestedRuleId = (pattern.suggestedRule?.id ?? '').toLowerCase();

  // 1. Exact ruleId match against saved learned rule
  if (findingRuleId && suggestedRuleId && findingRuleId === suggestedRuleId) {
    return 100;
  }

  // 2. Match against canonical built-in ruleIds for this theme
  const theme = findThemeForPattern(pattern);
  if (theme && theme.relatedRuleIds.some((id) => id.toLowerCase() === findingRuleId)) {
    return 90;
  }

  // 3. Keyword + category heuristic match
  const haystack = normalizeTextForCompare(
    `${finding.ruleId} ${finding.ruleName} ${finding.title} ${finding.message} ${finding.codeSnippet ?? ''}`
  );

  if (theme) {
    const keywordHits = theme.matchKeywords.filter((kw) =>
      haystack.includes(normalizeTextForCompare(kw))
    ).length;
    if (keywordHits >= 2) return 75;
    if (keywordHits === 1 && finding.category === pattern.category) return 60;
  }

  // 4. Custom pattern token match (e.g. `tm-custom-localstorage`)
  if (pattern.id.startsWith('tm-custom-')) {
    const backtickMatch = pattern.title.match(/`([^`]+)`/);
    const token = backtickMatch?.[1]?.toLowerCase();
    if (token && token.length >= 4 && haystack.includes(token)) {
      return 65;
    }
  }

  return 0;
}

function boundaryMatchesFinding(
  finding: Finding,
  boundary: ArchitecturalBoundaryRule
): boolean {
  const filePath = toPosixPath(finding.filePath ?? '').toLowerCase();
  const fromLower = boundary.fromCluster.toLowerCase();
  const targetLower = boundary.forbiddenTarget.toLowerCase();

  let inFromCluster = false;
  if (fromLower.startsWith('features/')) {
    inFromCluster = filePath.includes(fromLower);
  } else if (fromLower === 'components') {
    inFromCluster = /\.component\.ts$/.test(filePath) || filePath.includes('/components/');
  } else if (fromLower === 'shared') {
    inFromCluster = /(?:^|\/)shared\//.test(filePath);
  } else if (fromLower === 'core') {
    inFromCluster = /(?:^|\/)core\//.test(filePath);
  } else {
    inFromCluster = filePath.includes(fromLower);
  }

  if (!inFromCluster) return false;

  const haystack = `${finding.ruleId} ${finding.title} ${finding.message} ${finding.codeSnippet ?? ''}`.toLowerCase();
  if (finding.ruleId === `team-memory-${boundary.id}`) {
    return true;
  }
  if (targetLower === 'httpclient') {
    return finding.ruleId === 'ng-component-direct-http' || haystack.includes('httpclient');
  }
  if (targetLower === 'features/*') {
    return haystack.includes('features/');
  }
  if (targetLower.startsWith('features/')) {
    const featName = targetLower.slice('features/'.length);
    return haystack.includes(targetLower) || (finding.ruleId === 'struct-cross-feature-import' && haystack.includes(featName));
  }
  return haystack.includes(targetLower);
}

export function matchFindingsWithTeamMemory(
  findings: Finding[],
  profile: TeamMemoryProfile | null
): TeamMemoryMatchHint[] {
  if (!profile || !Array.isArray(findings) || findings.length === 0) {
    return [];
  }

  const hints: TeamMemoryMatchHint[] = [];
  const enabledBoundaries = profile.boundaries.filter((b) => b.enabled);
  const approvedPatterns = profile.patterns.filter((p) => p.approved === true);

  for (const finding of findings) {
    // Check explicit architectural boundary matches first (most specific)
    let matchedBoundary: ArchitecturalBoundaryRule | undefined;
    for (const boundary of enabledBoundaries) {
      if (boundaryMatchesFinding(finding, boundary)) {
        matchedBoundary = boundary;
        break;
      }
    }

    // Check ONLY approved pattern matches and pick highest confidence score
    let bestPattern: TeamMemoryPattern | null = null;
    let bestScore = 0;
    for (const pattern of approvedPatterns) {
      const score = scorePatternMatchForFinding(finding, pattern);
      if (score > bestScore) {
        bestScore = score;
        bestPattern = pattern;
      }
    }

    if (matchedBoundary && (matchedBoundary.examplePrNumbers.length > 0 || bestScore < 90)) {
      const prNumbers = matchedBoundary.examplePrNumbers.slice(0, 4);
      const title = `Biên giới ${matchedBoundary.fromCluster} → cấm ${matchedBoundary.forbiddenTarget}`;
      const citation = formatCitation(title, prNumbers, Math.max(1, prNumbers.length));
      finding.teamMemoryCitation = citation;
      hints.push({
        findingId: finding.id,
        patternId: matchedBoundary.id,
        patternTitle: title,
        historicalPrNumbers: prNumbers,
        citation,
      });
      continue;
    }

    if (bestPattern && bestScore >= 60) {
      const prNumbers = bestPattern.examplePrNumbers.slice(0, 4);
      const citation = formatCitation(bestPattern.title, prNumbers, bestPattern.occurrences);
      finding.teamMemoryCitation = citation;
      hints.push({
        findingId: finding.id,
        patternId: bestPattern.id,
        patternTitle: bestPattern.title,
        historicalPrNumbers: prNumbers,
        citation,
      });
    }
  }

  return hints;
}
