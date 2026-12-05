import type {
  AngularFileRole,
  Finding,
  FindingCategory,
  FindingSeverity,
  FindingSource,
  NoiseReason,
  ReviewProvider,
  RiskTier
} from '@prism/shared';

export type ReviewFilterTab = 'all' | 'duplicate' | 'structure-drift' | 'ast' | 'ai-security';

export function matchesFilterTab(finding: Finding, tab: ReviewFilterTab): boolean {
  switch (tab) {
    case 'all':
      return true;
    case 'duplicate':
      return finding.category === 'duplicate';
    case 'structure-drift':
      return finding.category === 'structure' || finding.category === 'consistency';
    case 'ast':
      return (
        finding.category === 'ast' ||
        (finding.source === 'ast-100' &&
          finding.category !== 'security' &&
          finding.category !== 'structure')
      );
    case 'ai-security':
      return (
        finding.category === 'ai-logic' ||
        finding.category === 'security' ||
        finding.source === 'claude-cli' ||
        finding.source === 'codex-cli'
      );
  }
}

export function countByTab(findings: Finding[]): Record<ReviewFilterTab, number> {
  const counts: Record<ReviewFilterTab, number> = {
    all: findings.length,
    duplicate: 0,
    'structure-drift': 0,
    ast: 0,
    'ai-security': 0
  };
  for (const f of findings) {
    if (matchesFilterTab(f, 'duplicate')) counts.duplicate++;
    if (matchesFilterTab(f, 'structure-drift')) counts['structure-drift']++;
    if (matchesFilterTab(f, 'ast')) counts.ast++;
    if (matchesFilterTab(f, 'ai-security')) counts['ai-security']++;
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
    if (f.decision !== 'pending') continue;
    counts.all++;
    if (matchesFilterTab(f, 'duplicate')) counts.duplicate++;
    if (matchesFilterTab(f, 'structure-drift')) counts['structure-drift']++;
    if (matchesFilterTab(f, 'ast')) counts.ast++;
    if (matchesFilterTab(f, 'ai-security')) counts['ai-security']++;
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
    badgeClass:
      'bg-rose-500/15 text-rose-700 dark:text-rose-300 border-rose-500/30',
    dotClass: 'bg-rose-500 dark:shadow-[0_0_8px_rgba(244,63,94,0.7)]',
    order: 0
  },
  high: {
    label: 'Cao',
    badgeClass:
      'bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/30',
    dotClass: 'bg-amber-500 dark:shadow-[0_0_8px_rgba(245,158,11,0.65)]',
    order: 1
  },
  medium: {
    label: 'Trung bình',
    badgeClass:
      'bg-violet-500/15 text-violet-700 dark:text-violet-300 border-violet-500/30',
    dotClass: 'bg-violet-500 dark:bg-violet-400',
    order: 2
  },
  low: {
    label: 'Thấp',
    badgeClass:
      'bg-sky-500/15 text-sky-700 dark:text-sky-300 border-sky-500/30',
    dotClass: 'bg-sky-500 dark:bg-sky-400',
    order: 3
  },
  info: {
    label: 'Gợi ý',
    badgeClass:
      'bg-slate-500/15 text-slate-700 dark:text-slate-300 border-slate-500/25',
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
  { label: string; badgeClass: string }
> = {
  'ast-100': {
    label: 'AST 100%',
    badgeClass:
      'bg-emerald-500/14 text-emerald-700 dark:text-emerald-300 border-emerald-500/30'
  },
  'repo-dna': {
    label: 'Repo DNA',
    badgeClass:
      'bg-amber-500/14 text-amber-700 dark:text-amber-300 border-amber-500/30'
  },
  'claude-cli': {
    label: 'Claude Sub',
    badgeClass:
      'bg-orange-500/14 text-orange-700 dark:text-orange-300 border-orange-500/30'
  },
  'codex-cli': {
    label: 'Codex Sub',
    badgeClass:
      'bg-sky-500/14 text-sky-700 dark:text-sky-300 border-sky-500/30'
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
    pillClass: 'bg-rose-500/15 text-rose-700 dark:text-rose-300 border-rose-500/30',
    order: 0
  },
  high: {
    label: 'High',
    dotClass: 'bg-amber-500 dark:shadow-[0_0_7px_rgba(245,158,11,0.7)]',
    pillClass: 'bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/30',
    order: 1
  },
  medium: {
    label: 'Medium',
    dotClass: 'bg-violet-500 dark:bg-violet-400',
    pillClass: 'bg-violet-500/15 text-violet-700 dark:text-violet-300 border-violet-500/30',
    order: 2
  },
  low: {
    label: 'Low',
    dotClass: 'bg-emerald-500 dark:bg-emerald-400',
    pillClass: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/30',
    order: 3
  },
  noise: {
    label: 'Nhiễu',
    dotClass: 'bg-slate-400',
    pillClass: 'bg-slate-500/15 text-slate-700 dark:text-slate-300 border-slate-500/25',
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
      return 'bg-sky-500/14 text-sky-700 dark:text-sky-300 border-sky-500/25';
    case 'component-html':
      return 'bg-orange-500/14 text-orange-700 dark:text-orange-300 border-orange-500/25';
    case 'component-scss':
      return 'bg-pink-500/14 text-pink-700 dark:text-pink-300 border-pink-500/25';
    case 'constant':
      return 'bg-amber-500/14 text-amber-700 dark:text-amber-300 border-amber-500/25';
    case 'guard':
    case 'interceptor':
    case 'route':
      return 'bg-violet-500/14 text-violet-700 dark:text-violet-300 border-violet-500/25';
    case 'spec':
      return 'bg-emerald-500/14 text-emerald-700 dark:text-emerald-300 border-emerald-500/25';
    default:
      return 'bg-slate-500/12 text-slate-700 dark:text-slate-300 border-slate-500/20';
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
