import type {
  AngularFileRole,
  AngularUnit,
  Finding,
  FindingCategory,
  FindingSeverity,
  FindingSource,
  MergeReadinessCheck,
  MergeReadinessGate,
  NoiseReason,
  ReadingChapterId,
  ReviewProvider,
  ReviewRun,
  RiskTier,
  SuppressionScope
} from '@prism/shared';

export type ReviewFilterTab = 'all' | 'duplicate' | 'structure-drift' | 'ast' | 'ai-security';

export interface ReviewTabMeta {
  id: ReviewFilterTab;
  hotkey: string;
  label: string;
  shortBulkLabel: string;
  tooltip: string;
}

export const REVIEW_TABS: ReviewTabMeta[] = [
  {
    id: 'all',
    hotkey: '1',
    label: 'Tất cả',
    shortBulkLabel: 'Tất cả',
    tooltip: 'Toàn bộ vấn đề phát hiện trong PR (AST + Repo DNA + AI + Thủ công)'
  },
  {
    id: 'duplicate',
    hotkey: '2',
    label: 'Trùng lặp',
    shortBulkLabel: 'Trùng lặp',
    tooltip: 'Tài sản mới tạo trùng tên hoặc trùng giá trị với Repo DNA (constant, enum, helper)'
  },
  {
    id: 'structure-drift',
    hotkey: '3',
    label: 'Lệch chuẩn',
    shortBulkLabel: 'Lệch chuẩn',
    tooltip: 'Trộn lẫn phong cách trong cùng PR hoặc lệch chuẩn Repo (DI, State, @if/@for, OnPush)'
  },
  {
    id: 'ast',
    hotkey: '4',
    label: 'Lỗi cứng',
    shortBulkLabel: 'Lỗi cứng',
    tooltip: 'Quy tắc phân tích tĩnh AST 100% & cấu trúc Angular — chính xác tuyệt đối'
  },
  {
    id: 'ai-security',
    hotkey: '5',
    label: 'AI & Bảo mật',
    shortBulkLabel: 'AI & Bảo mật',
    tooltip:
      'Logic sâu từ Claude/Codex CLI, lỗi bảo mật/XSS (gồm cả AST 100%) và nhận xét thủ công của Lead'
  }
];

/**
 * Assigns every finding to exactly ONE mutually exclusive filter tab so the 4 tabs
 * always sum cleanly to `Tất cả` without double-counting drift or security findings.
 */
export function classifyFindingTab(finding: Finding): Exclude<ReviewFilterTab, 'all'> {
  if (finding.category === 'duplicate') return 'duplicate';
  if (finding.category === 'consistency') return 'structure-drift';
  if (
    finding.source === 'claude-cli' ||
    finding.source === 'codex-cli' ||
    finding.source === 'human' ||
    finding.category === 'security' ||
    finding.category === 'ai-logic'
  ) {
    return 'ai-security';
  }
  return 'ast';
}

export function matchesFilterTab(finding: Finding, tab: ReviewFilterTab): boolean {
  if (tab === 'all') return true;
  return classifyFindingTab(finding) === tab;
}

export function countByTab(findings: Finding[]): Record<ReviewFilterTab, number> {
  const counts: Record<ReviewFilterTab, number> = {
    all: 0,
    duplicate: 0,
    'structure-drift': 0,
    ast: 0,
    'ai-security': 0
  };
  for (const f of findings) {
    if (f.shadow) continue;
    counts.all++;
    counts[classifyFindingTab(f)]++;
  }
  return counts;
}

export function countPendingByTab(findings: Finding[]): Record<ReviewFilterTab, number> {
  const counts: Record<ReviewFilterTab, number> = {
    all: 0,
    duplicate: 0,
    'structure-drift': 0,
    ast: 0,
    'ai-security': 0
  };
  for (const f of findings) {
    if (f.shadow || f.decision !== 'pending') continue;
    counts.all++;
    counts[classifyFindingTab(f)]++;
  }
  return counts;
}

export const PROVIDER_META: Record<
  ReviewProvider,
  { label: string; shortLabel: string; description: string; dotClass: string }
> = {
  'ast-only': {
    label: 'AST + Repo DNA (2s)',
    shortLabel: 'AST Only',
    description: 'Quét tức thì 100% local, không tốn quota AI',
    dotClass: 'bg-emerald-500 dark:bg-emerald-400'
  },
  'claude-cli': {
    label: 'Claude Code Sub',
    shortLabel: 'Claude Sub',
    description: 'Dùng subscription Claude Code CLI của bạn',
    dotClass: 'bg-orange-500 dark:bg-orange-400'
  },
  'codex-cli': {
    label: 'Codex Sub',
    shortLabel: 'Codex Sub',
    description: 'Dùng subscription OpenAI Codex CLI của bạn',
    dotClass: 'bg-sky-500 dark:bg-sky-400'
  },
  both: {
    label: 'Claude + Codex (Kép)',
    shortLabel: 'Cả 2 AI',
    description: 'Phối hợp song song Claude & Codex cho PR quan trọng',
    dotClass: 'bg-violet-500 dark:bg-violet-400'
  }
};

export const SEVERITY_META: Record<
  FindingSeverity,
  { label: string; badgeClass: string; dotClass: string; order: number }
> = {
  critical: {
    label: 'Nghiêm trọng',
    badgeClass: 'bg-rose-500/15 text-rose-700 dark:text-rose-300',
    dotClass: 'bg-rose-500 dark:shadow-[0_0_8px_rgba(244,63,94,0.7)]',
    order: 0
  },
  high: {
    label: 'Cao',
    badgeClass: 'bg-amber-500/15 text-amber-700 dark:text-amber-300',
    dotClass: 'bg-amber-500 dark:shadow-[0_0_8px_rgba(245,158,11,0.65)]',
    order: 1
  },
  medium: {
    label: 'Trung bình',
    badgeClass: 'bg-violet-500/15 text-violet-700 dark:text-violet-300',
    dotClass: 'bg-violet-500 dark:bg-violet-400',
    order: 2
  },
  low: {
    label: 'Thấp',
    badgeClass: 'bg-sky-500/15 text-sky-700 dark:text-sky-300',
    dotClass: 'bg-sky-500 dark:bg-sky-400',
    order: 3
  },
  info: {
    label: 'Gợi ý',
    badgeClass: 'bg-slate-500/15 text-slate-700 dark:text-slate-300',
    dotClass: 'bg-slate-400',
    order: 4
  }
};

export function sortFindingsDeterministic(a: Finding, b: Finding): number {
  return (
    a.line - b.line ||
    SEVERITY_META[a.severity].order - SEVERITY_META[b.severity].order ||
    a.id.localeCompare(b.id)
  );
}

export const SOURCE_META: Record<
  FindingSource,
  { label: string; shortLabel: string; badgeClass: string }
> = {
  'ast-100': {
    label: 'AST 100%',
    shortLabel: 'AST',
    badgeClass: 'bg-emerald-500/14 text-emerald-700 dark:text-emerald-300'
  },
  'repo-dna': {
    label: 'Repo DNA',
    shortLabel: 'DNA',
    badgeClass: 'bg-amber-500/14 text-amber-700 dark:text-amber-300'
  },
  'claude-cli': {
    label: 'Claude Sub',
    shortLabel: 'Claude',
    badgeClass: 'bg-orange-500/14 text-orange-700 dark:text-orange-300'
  },
  'codex-cli': {
    label: 'Codex Sub',
    shortLabel: 'Codex',
    badgeClass: 'bg-sky-500/14 text-sky-700 dark:text-sky-300'
  },
  human: {
    label: 'Bạn (Lead)',
    shortLabel: 'Lead',
    badgeClass: 'bg-sky-500/15 text-sky-700 dark:text-sky-300'
  }
};

export const CATEGORY_LABEL: Record<FindingCategory, string> = {
  duplicate: 'Trùng lặp',
  structure: 'Cấu trúc',
  consistency: 'Lệch chuẩn',
  ast: 'Quy tắc tĩnh',
  'ai-logic': 'Logic AI',
  security: 'Bảo mật'
};

export const RISK_META: Record<
  RiskTier,
  { label: string; dotClass: string; pillClass: string; order: number }
> = {
  critical: {
    label: 'Critical',
    dotClass: 'bg-rose-500 dark:shadow-[0_0_8px_rgba(244,63,94,0.75)]',
    pillClass: 'bg-rose-500/15 text-rose-700 dark:text-rose-300',
    order: 0
  },
  high: {
    label: 'High',
    dotClass: 'bg-amber-500 dark:shadow-[0_0_7px_rgba(245,158,11,0.7)]',
    pillClass: 'bg-amber-500/15 text-amber-700 dark:text-amber-300',
    order: 1
  },
  medium: {
    label: 'Medium',
    dotClass: 'bg-violet-500 dark:bg-violet-400',
    pillClass: 'bg-violet-500/15 text-violet-700 dark:text-violet-300',
    order: 2
  },
  low: {
    label: 'Low',
    dotClass: 'bg-emerald-500 dark:bg-emerald-400',
    pillClass: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300',
    order: 3
  },
  noise: {
    label: 'Nhiễu',
    dotClass: 'bg-slate-400',
    pillClass: 'bg-slate-500/15 text-slate-700 dark:text-slate-300',
    order: 4
  }
};

export function shortRolePill(role: AngularFileRole, filePath?: string): string {
  switch (role) {
    case 'component-ts':
      return '.ts';
    case 'component-html':
      return '.html';
    case 'component-scss':
      return '.scss';
    case 'spec':
      return '.spec';
    case 'service':
      return 'svc';
    case 'guard':
      return 'guard';
    case 'interceptor':
      return 'http';
    case 'directive':
      return 'dir';
    case 'pipe':
      return 'pipe';
    case 'constant':
      return 'const';
    case 'model':
      return 'model';
    case 'route':
      return 'route';
    case 'state':
      return 'store';
    case 'i18n':
      return 'i18n';
    case 'config':
      return 'cfg';
    case 'generated':
      return 'gen';
    default: {
      if (filePath) {
        const ext = filePath.split('.').pop();
        if (ext && ext.length <= 5) return `.${ext}`;
      }
      return 'file';
    }
  }
}

export function rolePillColor(role: AngularFileRole): string {
  switch (role) {
    case 'component-ts':
    case 'service':
    case 'state':
      return 'bg-sky-500/14 text-sky-700 dark:text-sky-300';
    case 'component-html':
      return 'bg-orange-500/14 text-orange-700 dark:text-orange-300';
    case 'component-scss':
      return 'bg-pink-500/14 text-pink-700 dark:text-pink-300';
    case 'constant':
      return 'bg-amber-500/14 text-amber-700 dark:text-amber-300';
    case 'guard':
    case 'interceptor':
    case 'route':
      return 'bg-violet-500/14 text-violet-700 dark:text-violet-300';
    case 'spec':
      return 'bg-emerald-500/14 text-emerald-700 dark:text-emerald-300';
    default:
      return 'bg-slate-500/12 text-slate-700 dark:text-slate-300';
  }
}

export const NOISE_REASON_LABEL: Record<NoiseReason, string> = {
  lockfile: 'Lockfile',
  generated: 'Auto-generated',
  snapshot: 'Snapshot',
  asset: 'Tài nguyên tĩnh',
  'pure-rename': 'Chỉ đổi tên',
  'format-only': 'Chỉ format lại',
  'import-sort-only': 'Chỉ sắp xếp import'
};

export function fileBasename(filePath: string): string {
  const parts = filePath.split('/');
  return parts[parts.length - 1] || filePath;
}

export function formatRelativeTime(iso?: string): string {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return iso;
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 45) return 'vừa xong';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} phút trước`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr} giờ trước`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 30) return `${diffDay} ngày trước`;
  return new Date(ts).toLocaleDateString('vi-VN');
}

export function healthScoreColor(score: number): {
  stroke: string;
  text: string;
  label: string;
} {
  if (score >= 80) {
    return { stroke: '#10b981', text: 'text-emerald-700 dark:text-emerald-400', label: 'Tốt' };
  }
  if (score >= 55) {
    return { stroke: '#f59e0b', text: 'text-amber-700 dark:text-amber-400', label: 'Cần chỉnh' };
  }
  return { stroke: '#f43f5e', text: 'text-rose-700 dark:text-rose-400', label: 'Rủi ro cao' };
}

export function buildImportSuggestion(symbolName: string, existingFilePath: string): string {
  const cleanPath = existingFilePath
    .replace(/^src\/app\//, '@app/')
    .replace(/^@app\/shared\//, '@shared/')
    .replace(/\.ts$/, '');
  return `import { ${symbolName} } from '${cleanPath}';`;
}

/**
 * Strips leading/trailing Markdown code fences (e.g. ```ts ... ```) so code suggestions
 * render cleanly inside <pre> without raw backtick fences.
 */
export function stripCodeFences(text: string): string {
  const trimmed = text.trim();
  const singleBlockMatch = /^```[a-zA-Z0-9_-]*\s*\n([\s\S]*?)\n?```$/.exec(trimmed);
  if (singleBlockMatch) {
    return singleBlockMatch[1].trimEnd();
  }
  return trimmed
    .replace(/^```[a-zA-Z0-9_-]*\s*\n?/gm, '')
    .replace(/\n?```$/gm, '')
    .trim();
}

export interface InlineMarkdownSegment {
  type: 'text' | 'code' | 'bold';
  value: string;
}

const INLINE_MD_RE = /(`[^`\n]+`|\*\*[^*\n]+\*\*)/g;

/**
 * Splits a plain/markdown message into plain text, inline `code`, and **bold** spans.
 */
export function parseInlineMarkdown(text: string): InlineMarkdownSegment[] {
  const segments: InlineMarkdownSegment[] = [];
  INLINE_MD_RE.lastIndex = 0;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = INLINE_MD_RE.exec(text)) !== null) {
    if (match.index > lastIndex) {
      segments.push({ type: 'text', value: text.slice(lastIndex, match.index) });
    }
    const token = match[0];
    if (token.startsWith('`') && token.endsWith('`')) {
      segments.push({ type: 'code', value: token.slice(1, -1) });
    } else if (token.startsWith('**') && token.endsWith('**')) {
      segments.push({ type: 'bold', value: token.slice(2, -2) });
    } else {
      segments.push({ type: 'text', value: token });
    }
    lastIndex = match.index + token.length;
  }

  if (lastIndex < text.length) {
    segments.push({ type: 'text', value: text.slice(lastIndex) });
  }
  return segments;
}

export const SUPPRESSION_SCOPE_META: Record<
  SuppressionScope,
  { label: string; shortLabel: string; badgeClass: string; description: string }
> = {
  line: {
    label: 'Dòng này',
    shortLabel: 'Dòng',
    badgeClass: 'bg-sky-500/14 text-sky-700 dark:text-sky-300',
    description: 'Chỉ bỏ qua đúng đoạn code/dòng này'
  },
  file: {
    label: 'File này',
    shortLabel: 'File',
    badgeClass: 'bg-violet-500/14 text-violet-700 dark:text-violet-300',
    description: 'Bỏ qua rule này trên toàn bộ file hiện tại'
  },
  folder: {
    label: 'Thư mục này',
    shortLabel: 'Thư mục',
    badgeClass: 'bg-amber-500/14 text-amber-700 dark:text-amber-300',
    description: 'Bỏ qua rule này cho toàn bộ thư mục chứa file'
  },
  repo: {
    label: 'Toàn repo',
    shortLabel: 'Toàn repo',
    badgeClass: 'bg-rose-500/14 text-rose-700 dark:text-rose-300',
    description: 'Bỏ qua rule này trên toàn dự án'
  }
};

export type MergeCheckVisualStatus = 'pass' | 'fail' | 'warn' | 'neutral';

export interface RichMergeReadinessCheck extends MergeReadinessCheck {
  status?: MergeCheckVisualStatus;
}

export interface RichMergeReadinessGate extends MergeReadinessGate {
  checks: RichMergeReadinessCheck[];
}

/**
 * Deterministic 4-check Merge Readiness Gate evaluated from live run findings,
 * compiler ground-truth checks, and synced GitHub PR threads.
 */
export function computeMergeReadiness(run: ReviewRun): RichMergeReadinessGate {
  const activeFindings = run.findings.filter((f) => !f.shadow);

  // 1. Critical unresolved findings (BOTH pending and accepted block merge until fixed)
  let criticalPending = 0;
  let criticalAccepted = 0;
  for (const f of activeFindings) {
    if (f.severity !== 'critical') continue;
    if (f.decision === 'dismissed' || f.decision === 'false-positive') continue;
    if (f.decision === 'accepted') criticalAccepted++;
    else criticalPending++;
  }
  const criticalUnresolved = criticalPending + criticalAccepted;
  const criticalDetail =
    criticalUnresolved === 0
      ? '0 lỗi Critical'
      : criticalPending > 0 && criticalAccepted > 0
        ? `${criticalUnresolved} lỗi Critical chưa xử lý (${criticalPending} chờ, ${criticalAccepted} đã chốt)`
        : criticalAccepted > 0
          ? `${criticalAccepted} lỗi Critical đã chốt cần sửa`
          : `${criticalPending} lỗi Critical đang chờ`;

  // 2. Compiler ground-truth broken external callers (deduplicated by file:line)
  const compilerCheck = run.compilerCheck;
  const compilerRan = Boolean(compilerCheck?.ran);
  const brokenLocationSet = new Set<string>();
  for (const u of run.units) {
    for (const c of u.blastRadius) {
      if (!c.inPr && c.compilerBroken) {
        brokenLocationSet.add(`${c.filePath}:${c.line}`);
      }
    }
  }
  const brokenCallers = compilerRan
    ? Math.max(compilerCheck?.brokenExternalCallers ?? 0, brokenLocationSet.size)
    : brokenLocationSet.size;
  const compilerToolLabel =
    compilerCheck?.tool && compilerCheck.tool !== 'none' ? compilerCheck.tool : 'tsc';
  const compilerTotalErrors = compilerCheck?.totalErrors ?? 0;

  let compilerPassed: boolean;
  let compilerBlocking: boolean;
  let compilerStatus: MergeCheckVisualStatus;
  let compilerDetail: string;

  if (compilerRan) {
    if (brokenCallers > 0) {
      compilerPassed = false;
      compilerBlocking = true;
      compilerStatus = 'fail';
      compilerDetail = `${compilerToolLabel}: ${brokenCallers} caller vỡ build`;
    } else if (compilerTotalErrors > 0) {
      compilerPassed = true;
      compilerBlocking = false;
      compilerStatus = 'warn';
      compilerDetail = `${compilerToolLabel}: 0 caller vỡ (${compilerTotalErrors} lỗi TS)`;
    } else {
      compilerPassed = true;
      compilerBlocking = true;
      compilerStatus = 'pass';
      compilerDetail = `${compilerToolLabel}: 0 caller vỡ`;
    }
  } else if (brokenCallers > 0) {
    compilerPassed = false;
    compilerBlocking = true;
    compilerStatus = 'fail';
    compilerDetail = `${brokenCallers} caller vỡ build`;
  } else if (compilerCheck?.error) {
    compilerPassed = true;
    compilerBlocking = false;
    compilerStatus = 'warn';
    compilerDetail = `Lỗi chạy ${compilerToolLabel}`;
  } else {
    compilerPassed = true;
    compilerBlocking = false;
    compilerStatus = 'neutral';
    compilerDetail = `Chưa chạy ${compilerToolLabel}`;
  }

  // 3. Unresolved GitHub PR threads (distinguish local branch vs unsynced vs synced GitHub PR)
  const isGitHubPr = run.pr.source === 'github-pr' && run.pr.number !== undefined;
  const ghSynced = Array.isArray(run.githubComments);
  const ghComments = ghSynced ? run.githubComments! : [];
  const unresolvedGhThreads = ghComments.filter((c) => !c.isResolved).length;

  let ghPassed: boolean;
  let ghBlocking: boolean;
  let ghStatus: MergeCheckVisualStatus;
  let ghDetail: string;

  if (!isGitHubPr) {
    ghPassed = true;
    ghBlocking = false;
    ghStatus = 'neutral';
    ghDetail = 'Không áp dụng (nhánh local)';
  } else if (!ghSynced) {
    ghPassed = true;
    ghBlocking = false;
    ghStatus = 'warn';
    ghDetail = 'Chưa đồng bộ';
  } else {
    ghPassed = unresolvedGhThreads === 0;
    ghBlocking = ghComments.length > 0;
    ghStatus = unresolvedGhThreads === 0 ? 'pass' : 'fail';
    ghDetail =
      ghComments.length === 0
        ? '0 thread mở'
        : unresolvedGhThreads === 0
          ? `Đã giải quyết (${ghComments.length})`
          : `${unresolvedGhThreads} thread đang mở`;
  }

  // 4. Duplicate shared assets (High / Critical pending or accepted)
  let dupPending = 0;
  let dupAccepted = 0;
  for (const f of activeFindings) {
    if (f.category !== 'duplicate') continue;
    if (f.severity !== 'critical' && f.severity !== 'high') continue;
    if (f.decision === 'dismissed' || f.decision === 'false-positive') continue;
    if (f.decision === 'accepted') dupAccepted++;
    else dupPending++;
  }
  const dupUnresolved = dupPending + dupAccepted;
  const dupDetail =
    dupUnresolved === 0
      ? '0 trùng lặp High/Crit'
      : dupPending > 0 && dupAccepted > 0
        ? `${dupUnresolved} trùng lặp High/Crit (${dupPending} chờ, ${dupAccepted} đã chốt)`
        : dupAccepted > 0
          ? `${dupAccepted} trùng lặp đã chốt cần sửa`
          : `${dupPending} trùng lặp High/Crit`;

  const checks: RichMergeReadinessCheck[] = [
    {
      id: 'critical-pending',
      label: 'Lỗi Critical chưa xử lý',
      passed: criticalUnresolved === 0,
      blocking: true,
      count: criticalUnresolved,
      detail: criticalDetail,
      status: criticalUnresolved === 0 ? 'pass' : 'fail'
    },
    {
      id: 'compiler-broken',
      label: 'Ảnh hưởng vỡ Compile',
      passed: compilerPassed,
      blocking: compilerBlocking,
      count: brokenCallers,
      detail: compilerDetail,
      status: compilerStatus
    },
    {
      id: 'github-threads',
      label: 'Thread GitHub mở',
      passed: ghPassed,
      blocking: ghBlocking,
      count: unresolvedGhThreads,
      detail: ghDetail,
      status: ghStatus
    },
    {
      id: 'duplicate-assets',
      label: 'Trùng lặp tài sản',
      passed: dupUnresolved === 0,
      blocking: false,
      count: dupUnresolved,
      detail: dupDetail,
      status: dupUnresolved === 0 ? 'pass' : 'warn'
    }
  ];

  const blockingFailed = checks.filter((c) => c.blocking && !c.passed).length;

  return {
    ready: blockingFailed === 0,
    blockingFailed,
    checks
  };
}

// ============================================================================
// Guided Reading Order Chapters (Foundations -> Core -> Routing -> UI -> Config)
// ============================================================================

export const READING_CHAPTER_ORDER: ReadingChapterId[] = [
  'contracts',
  'core-services',
  'routing-auth',
  'ui-components',
  'config-tests'
];

export const READING_CHAPTER_META: Record<
  ReadingChapterId,
  { step: number; label: string; shortLabel: string; description: string; accentClass: string }
> = {
  contracts: {
    step: 1,
    label: '1. Contracts & Models',
    shortLabel: 'Contracts',
    description: 'Constants, enums, interfaces, API models',
    accentClass: 'bg-sky-500/14 text-sky-700 dark:text-sky-300'
  },
  'core-services': {
    step: 2,
    label: '2. Core Services & API',
    shortLabel: 'Services',
    description: 'Services, state stores, shared helpers',
    accentClass: 'bg-amber-500/14 text-amber-700 dark:text-amber-300'
  },
  'routing-auth': {
    step: 3,
    label: '3. Routing & Bảo mật',
    shortLabel: 'Routing',
    description: 'Routes, guards, interceptors',
    accentClass: 'bg-rose-500/14 text-rose-700 dark:text-rose-300'
  },
  'ui-components': {
    step: 4,
    label: '4. UI Components',
    shortLabel: 'UI',
    description: 'Component triplets (.ts / .html / .scss)',
    accentClass: 'bg-violet-500/14 text-violet-700 dark:text-violet-300'
  },
  'config-tests': {
    step: 5,
    label: '5. Config & Tests',
    shortLabel: 'Config',
    description: 'i18n, config, specs, standalone',
    accentClass: 'bg-slate-500/14 text-slate-700 dark:text-slate-300'
  }
};

/**
 * Resolves the architectural reading chapter for a unit.
 * Uses engine-computed `unit.readingChapter` when present, and falls back to
 * deterministic inference from `unit.kind`, file roles, and file paths so older
 * cached runs work identically.
 */
export function inferUnitChapter(unit: AngularUnit): ReadingChapterId {
  if (unit.readingChapter && unit.readingChapter in READING_CHAPTER_META) {
    return unit.readingChapter;
  }

  const files = unit.files ?? [];
  const allSpecOrConfig =
    files.length > 0 &&
    files.every(
      (f) =>
        f.role === 'spec' ||
        f.role === 'i18n' ||
        f.role === 'config' ||
        f.role === 'generated' ||
        /\.(spec|test)\.[jt]sx?$/i.test(f.path)
    );
  if (allSpecOrConfig) {
    return 'config-tests';
  }

  switch (unit.kind) {
    case 'constant-file':
    case 'model-file':
      return 'contracts';
    case 'service':
      return 'core-services';
    case 'routing-auth':
      return 'routing-auth';
    case 'component-triplet':
      return 'ui-components';
    case 'i18n':
    case 'config':
      return 'config-tests';
    default:
      break;
  }

  if (files.some((f) => f.role === 'guard' || f.role === 'interceptor' || f.role === 'route')) {
    return 'routing-auth';
  }
  if (files.some((f) => f.role === 'constant' || f.role === 'model')) {
    return 'contracts';
  }
  if (files.some((f) => f.role === 'service' || f.role === 'state')) {
    return 'core-services';
  }
  if (
    files.some(
      (f) =>
        f.role === 'component-ts' ||
        f.role === 'component-html' ||
        f.role === 'component-scss' ||
        f.role === 'directive' ||
        f.role === 'pipe'
    )
  ) {
    return 'ui-components';
  }

  const probe = `${unit.basePath} ${files.map((f) => f.path).join(' ')}`.toLowerCase();
  if (/(^|[/. _-])(i18n|locale|locales|config|configs|env|environments|__tests__|spec|test)\b/.test(probe)) {
    return 'config-tests';
  }
  if (/(^|[/. _-])(route|routes|routing|guard|guards|interceptor|interceptors)\b/.test(probe)) {
    return 'routing-auth';
  }
  if (/(^|[/. _-])(const|constants|enum|enums|model|models|dto|dtos|contract|contracts|interface|interfaces|types?)\b/.test(probe)) {
    return 'contracts';
  }
  if (/(^|[/. _-])(service|services|store|stores|state|facade|api|util|utils|helper|helpers)\b/.test(probe)) {
    return 'core-services';
  }
  if (/(^|[/. _-])(component|components|directive|directives|pipe|pipes|widget|modal|dialog|page|view)\b/.test(probe)) {
    return 'ui-components';
  }

  return 'config-tests';
}

// ============================================================================
// AI Token & Currency Formatting Helpers
// ============================================================================

export function formatCompactTokens(tokens: number): string {
  const n = Math.max(0, Math.round(tokens || 0));
  if (n >= 999_500) {
    const millions = n / 1_000_000;
    return `${millions.toFixed(n >= 10_000_000 || n < 1_005_000 ? 1 : 2)}M`;
  }
  if (n >= 99_950) {
    return `${Math.round(n / 1_000)}K`;
  }
  if (n >= 1_000) {
    return `${(n / 1_000).toFixed(1)}K`;
  }
  return String(n);
}

/**
 * Formats large line addition/deletion stats cleanly (e.g. 3004994 -> "3.0M", 2620 -> "2.6k")
 * while keeping exact numbers for small/medium diffs (< 10,000 lines).
 */
export function formatCompactDiffStat(lines: number): string {
  const n = Math.max(0, Math.round(Number.isFinite(lines) ? lines : 0));
  if (n >= 999_500) {
    const millions = n / 1_000_000;
    return `${millions.toFixed(millions >= 10 ? 0 : 1)}M`;
  }
  if (n >= 10_000) {
    const thousands = n / 1_000;
    return `${thousands.toFixed(thousands >= 100 ? 0 : 1)}k`;
  }
  return String(n);
}

export function formatUsd(usd: number): string {
  const n = Math.max(0, Number.isFinite(usd) ? usd : 0);
  if (n === 0) return '$0.00';
  if (n < 0.00995) return `$${n.toFixed(4)}`;
  if (n < 0.9995) return `$${n.toFixed(3)}`;
  return `$${n.toFixed(2)}`;
}

export function formatVnd(vnd: number): string {
  const n = Math.max(0, Math.round(Number.isFinite(vnd) ? vnd : 0));
  if (n === 0) return '0 đ';
  if (n >= 999_500) {
    const millions = n / 1_000_000;
    return `${millions.toFixed(millions >= 10 || millions < 1.005 ? 1 : 2)}M đ`;
  }
  if (n >= 10_000) {
    return `${Math.round(n / 1_000).toLocaleString('vi-VN')}K đ`;
  }
  return `${n.toLocaleString('vi-VN')} đ`;
}
