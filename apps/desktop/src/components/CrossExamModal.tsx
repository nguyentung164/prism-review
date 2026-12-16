import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowUpRight,
  Ban,
  Bot,
  Check,
  CheckCircle2,
  Clock,
  Coins,
  Cpu,
  FileCode2,
  Gavel,
  Info,
  Loader2,
  Play,
  Scale,
  Search,
  ShieldAlert,
  ShieldCheck,
  ShieldX,
  Sparkles,
  X
} from 'lucide-react';
import type {
  CrossExamReport,
  CrossExamRequest,
  CrossExamStatus,
  CrossExamVerdict,
  Finding,
  FindingDecision,
  ReviewRun
} from '@prism/shared';
import {
  fileBasename,
  formatCompactTokens,
  formatUsd,
  parseInlineMarkdown,
  SEVERITY_META,
  SOURCE_META
} from '../utils/format';
import { AiBadge } from './AiBadge';

export interface CrossExamModalProps {
  isOpen: boolean;
  run: ReviewRun;
  report: CrossExamReport | null;
  running: boolean;
  error?: string | null;
  onClose: () => void;
  onRunCrossExam: (req: CrossExamRequest) => Promise<void> | void;
  onApplyDecision: (findingId: string, decision: FindingDecision) => Promise<void> | void;
  onJumpToFinding: (finding: Finding) => void;
}

type VerdictFilter = 'all' | 'verified-consensus' | 'disputed' | 'refuted' | 'single-model';
type DefenseProviderOption = 'auto' | 'codex-cli' | 'claude-cli';

const DEFENSE_OPTIONS: Array<{
  value: DefenseProviderOption;
  label: string;
  shortDesc: string;
}> = [
  {
    value: 'auto',
    label: 'Tự động đối lập (Claude ↔ Codex · AI)',
    shortDesc: 'Lỗi Claude tìm → Codex phản biện & ngược lại'
  },
  {
    value: 'codex-cli',
    label: 'Codex phản biện (AI)',
    shortDesc: 'Dùng OpenAI Codex CLI làm luật sư & thẩm phán'
  },
  {
    value: 'claude-cli',
    label: 'Claude phản biện (AI)',
    shortDesc: 'Dùng Claude Code CLI làm luật sư & thẩm phán'
  }
];

const MAX_FINDINGS_OPTIONS = [5, 12, 25] as const;

const STATUS_META: Record<
  CrossExamStatus,
  {
    label: string;
    shortLabel: string;
    badgeClass: string;
    ringClass: string;
    barClass: string;
    actionHint: string;
  }
> = {
  'verified-consensus': {
    label: 'Xác thực kép (2/2)',
    shortLabel: 'Xác thực kép',
    badgeClass: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300',
    ringClass: 'ring-1 ring-inset ring-emerald-500/25',
    barClass: 'bg-emerald-500',
    actionHint: 'Khuyên giữ (Chấp nhận)'
  },
  disputed: {
    label: 'Tranh luận (Disputed)',
    shortLabel: 'Tranh luận',
    badgeClass: 'bg-amber-500/15 text-amber-800 dark:text-amber-300',
    ringClass: 'ring-1 ring-inset ring-amber-500/25',
    barClass: 'bg-amber-500',
    actionHint: 'Cần Tech Lead xem'
  },
  refuted: {
    label: 'Bác bỏ (Refuted)',
    shortLabel: 'Bác bỏ',
    badgeClass: 'bg-rose-500/15 text-rose-700 dark:text-rose-300',
    ringClass: 'ring-1 ring-inset ring-rose-500/25',
    barClass: 'bg-rose-500',
    actionHint: 'Khuyên loại bỏ'
  },
  'single-model': {
    label: 'Đơn mô hình',
    shortLabel: 'Đơn mô hình',
    badgeClass: 'bg-slate-500/15 text-slate-700 dark:text-slate-300',
    ringClass: 'ring-1 ring-inset ring-slate-500/20',
    barClass: 'bg-slate-400',
    actionHint: 'Cần xác nhận'
  }
};

function renderInlineRichText(text: string): React.ReactNode {
  const segments = parseInlineMarkdown(text);
  return segments.map((seg, idx) => {
    if (seg.type === 'code') {
      return (
        <code
          key={idx}
          className="rounded bg-[var(--bg-surface-2)] px-1 py-0.5 font-mono text-[11px] text-[var(--text-primary)]"
        >
          {seg.value}
        </code>
      );
    }
    if (seg.type === 'bold') {
      return (
        <strong key={idx} className="font-semibold text-[var(--text-primary)]">
          {seg.value}
        </strong>
      );
    }
    return <React.Fragment key={idx}>{seg.value}</React.Fragment>;
  });
}

function prosecutorBadgeInfo(provider: CrossExamVerdict['prosecutorProvider']): {
  label: string;
  badgeClass: string;
} {
  const meta = SOURCE_META[provider];
  if (meta) {
    return { label: meta.shortLabel, badgeClass: meta.badgeClass };
  }
  return {
    label: provider,
    badgeClass: 'bg-slate-500/15 text-slate-700 dark:text-slate-300'
  };
}

function defenseBadgeInfo(
  provider: CrossExamVerdict['defenseProvider'] | 'deterministic',
  isDeterministic?: boolean
): {
  label: string;
  badgeClass: string;
} {
  if (isDeterministic || provider === 'deterministic') {
    return {
      label: 'Kiểm chứng tĩnh (0 token)',
      badgeClass: 'bg-slate-500/15 text-slate-700 dark:text-slate-300'
    };
  }
  if (provider === 'codex-cli') {
    return {
      label: 'Codex',
      badgeClass: 'bg-sky-500/15 text-sky-700 dark:text-sky-300'
    };
  }
  return {
    label: 'Claude',
    badgeClass: 'bg-orange-500/15 text-orange-700 dark:text-orange-300'
  };
}

function decisionPill(decision: FindingDecision): { label: string; className: string } {
  switch (decision) {
    case 'accepted':
      return {
        label: 'Đã chấp nhận',
        className: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
      };
    case 'dismissed':
      return {
        label: 'Đã bỏ qua',
        className: 'bg-slate-500/15 text-slate-700 dark:text-slate-300'
      };
    case 'false-positive':
      return {
        label: 'Đã báo sai',
        className: 'bg-rose-500/15 text-rose-700 dark:text-rose-300'
      };
    default:
      return {
        label: 'Chờ quyết định',
        className: 'bg-violet-500/12 text-violet-700 dark:text-violet-300'
      };
  }
}

function confidenceMeterTone(confidence: number): {
  barClass: string;
  textClass: string;
  interpretation: string;
} {
  if (confidence >= 0.75) {
    return {
      barClass: 'bg-emerald-500',
      textClass: 'text-emerald-700 dark:text-emerald-300',
      interpretation: 'Khả năng cao là lỗi thật'
    };
  }
  if (confidence >= 0.4) {
    return {
      barClass: 'bg-amber-500',
      textClass: 'text-amber-800 dark:text-amber-300',
      interpretation: 'Chưa rõ, cần kiểm tra thêm'
    };
  }
  return {
    barClass: 'bg-rose-500',
    textClass: 'text-rose-700 dark:text-rose-300',
    interpretation: 'Rất có thể báo sai'
  };
}

export const CrossExamModal: React.FC<CrossExamModalProps> = ({
  isOpen,
  run,
  report,
  running,
  error,
  onClose,
  onRunCrossExam,
  onApplyDecision,
  onJumpToFinding
}) => {
  const [defenseProvider, setDefenseProvider] = useState<DefenseProviderOption>('auto');
  const [maxFindings, setMaxFindings] = useState<number>(12);
  const [activeFilter, setActiveFilter] = useState<VerdictFilter>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [busyIds, setBusyIds] = useState<Set<string>>(() => new Set());
  const [bulkBusy, setBulkBusy] = useState<'refuted' | 'consensus' | null>(null);

  // Layered Escape handling: clear active search filter first, then close modal
  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (searchQuery.trim().length > 0) {
        setSearchQuery('');
      } else {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [isOpen, searchQuery, onClose]);

  const findingsById = useMemo(
    () => new Map<string, Finding>(run.findings.map((f) => [f.id, f])),
    [run.findings]
  );

  const eligibleFindingsCount = useMemo(
    () =>
      run.findings.filter(
        (f) => !f.shadow && f.decision !== 'dismissed' && f.decision !== 'false-positive'
      ).length,
    [run.findings]
  );

  const verdicts = report?.verdicts ?? [];
  const isDeterministicReport = Boolean(
    report &&
      (report.mode === 'deterministic-fallback' ||
        report.defenseProvider === 'deterministic' ||
        (verdicts.length > 0 &&
          verdicts.every((v) => (v.defenseProvider as string) === 'deterministic')))
  );
  const isSingleModelReport = Boolean(
    report &&
      !isDeterministicReport &&
      verdicts.length > 0 &&
      verdicts.every(
        (v) => v.status === 'single-model' || v.prosecutorProvider === v.defenseProvider
      )
  );

  const counts = useMemo(() => {
    const singleModelCount = verdicts.filter((v) => v.status === 'single-model').length;
    if (report?.summary) {
      return {
        all: report.summary.totalExamined,
        consensus: report.summary.consensus,
        disputed: report.summary.disputed,
        refuted: report.summary.refuted,
        singleModel: singleModelCount
      };
    }
    return {
      all: verdicts.length,
      consensus: verdicts.filter((v) => v.status === 'verified-consensus').length,
      disputed: verdicts.filter((v) => v.status === 'disputed').length,
      refuted: verdicts.filter((v) => v.status === 'refuted').length,
      singleModel: singleModelCount
    };
  }, [report?.summary, verdicts]);

  const actionableRefuted = useMemo(
    () =>
      verdicts.filter((v) => {
        if (v.status !== 'refuted') return false;
        const finding = findingsById.get(v.findingId);
        return (
          Boolean(finding) &&
          finding!.decision !== 'dismissed' &&
          finding!.decision !== 'false-positive'
        );
      }),
    [verdicts, findingsById]
  );

  const actionableConsensus = useMemo(
    () =>
      verdicts.filter((v) => {
        if (v.status !== 'verified-consensus') return false;
        const finding = findingsById.get(v.findingId);
        return Boolean(finding) && finding!.decision !== 'accepted';
      }),
    [verdicts, findingsById]
  );

  const filteredVerdicts = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return verdicts.filter((v) => {
      if (activeFilter !== 'all' && v.status !== activeFilter) return false;
      if (!q) return true;
      const f = findingsById.get(v.findingId);
      const haystack = [
        f?.filePath ?? '',
        f?.ruleId ?? '',
        f?.title ?? '',
        v.prosecutorSummary,
        v.defenseArgument,
        v.judgeVerdict
      ]
        .join(' ')
        .toLowerCase();
      return haystack.includes(q);
    });
  }, [verdicts, activeFilter, searchQuery, findingsById]);

  const handleStartCrossExam = useCallback(() => {
    void onRunCrossExam({
      defenseProvider,
      maxFindings,
      claudeModel: run.claudeModel,
      codexModel: run.codexModel
    });
  }, [onRunCrossExam, defenseProvider, maxFindings, run.claudeModel, run.codexModel]);

  const handleSingleDecision = useCallback(
    async (findingId: string, decision: FindingDecision) => {
      setBusyIds((prev) => {
        const next = new Set(prev);
        next.add(findingId);
        return next;
      });
      try {
        await onApplyDecision(findingId, decision);
      } finally {
        setBusyIds((prev) => {
          const next = new Set(prev);
          next.delete(findingId);
          return next;
        });
      }
    },
    [onApplyDecision]
  );

  const handleBulkDismissRefuted = useCallback(async () => {
    if (actionableRefuted.length === 0 || bulkBusy) return;
    setBulkBusy('refuted');
    try {
      for (const v of actionableRefuted) {
        await onApplyDecision(v.findingId, 'false-positive');
      }
    } finally {
      setBulkBusy(null);
    }
  }, [actionableRefuted, bulkBusy, onApplyDecision]);

  const handleBulkAcceptConsensus = useCallback(async () => {
    if (actionableConsensus.length === 0 || bulkBusy) return;
    setBulkBusy('consensus');
    try {
      for (const v of actionableConsensus) {
        await onApplyDecision(v.findingId, 'accepted');
      }
    } finally {
      setBulkBusy(null);
    }
  }, [actionableConsensus, bulkBusy, onApplyDecision]);

  if (!isOpen) return null;

  const durationLabel =
    report && report.durationMs >= 1000
      ? `${(report.durationMs / 1000).toFixed(1)}s`
      : report
        ? `${report.durationMs}ms`
        : null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Hội Đồng Thẩm Phán AI — Phản biện chéo Claude và Codex"
        className="prism-modal animate-fade-slide-up flex max-h-[90vh] w-full max-w-6xl flex-col overflow-hidden rounded-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex shrink-0 items-start justify-between gap-4 bg-[var(--bg-elevated)] px-5 py-4">
          <div className="flex min-w-0 items-start gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-violet-500/20 via-indigo-500/18 to-cyan-500/20 text-violet-700 dark:text-violet-300">
              <Scale className="h-5 w-5" />
            </div>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="truncate text-[15px] font-semibold tracking-tight text-[var(--text-primary)]">
                  {isDeterministicReport
                    ? 'Hội Đồng Thẩm Phán · Kiểm chứng tĩnh'
                    : isSingleModelReport
                      ? 'Hội Đồng Thẩm Phán · Đơn mô hình'
                      : 'Hội Đồng Thẩm Phán AI (Claude ↔ Codex)'}
                </h2>
                {!isDeterministicReport && <AiBadge size="sm" />}
                {report && (
                  <span
                    className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[10.5px] font-semibold ${
                      isDeterministicReport
                        ? 'bg-sky-500/15 text-sky-700 dark:text-sky-300'
                        : isSingleModelReport
                          ? 'bg-amber-500/15 text-amber-800 dark:text-amber-300'
                          : 'bg-violet-500/15 text-violet-700 dark:text-violet-300'
                    }`}
                  >
                    {isDeterministicReport ? (
                      <>
                        <Cpu className="h-3 w-3" />
                        Kiểm chứng tĩnh (Fallback)
                      </>
                    ) : isSingleModelReport ? (
                      <>
                        <Bot className="h-3 w-3" />
                        Đơn mô hình (1/1)
                      </>
                    ) : (
                      <>
                        <Sparkles className="h-3 w-3" />
                        Live CLI (2 mô hình)
                      </>
                    )}
                  </span>
                )}
              </div>
              <p className="mt-0.5 text-[11.5px] text-[var(--text-muted)]">
                Phản biện chéo chống thiên kiến xác nhận (Anti-Confirmation Bias): mô hình đối lập truy vấn mã nguồn thật trên đĩa, diff hunk &amp; compiler trước khi chốt phán quyết.
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Đóng Hội Đồng Thẩm Phán AI"
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[var(--bg-surface)] text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-surface-2)] hover:text-[var(--text-primary)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Controls Bar */}
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-3 bg-[var(--bg-elevated)]/60 px-5 py-3">
          <div className="flex flex-wrap items-center gap-2.5">
            <label className="flex items-center gap-2 text-xs text-[var(--text-secondary)]">
              <span className="font-medium text-[var(--text-muted)]">Mô hình phản biện:</span>
              <select
                aria-label="Chọn mô hình phản biện"
                value={defenseProvider}
                disabled={running}
                onChange={(e) => setDefenseProvider(e.target.value as DefenseProviderOption)}
                className="h-8 rounded-lg bg-[var(--bg-surface)] px-2.5 text-xs font-medium text-[var(--text-primary)] outline-none ring-1 ring-inset ring-black/10 transition-colors focus:ring-violet-500 disabled:opacity-50 dark:ring-white/10"
              >
                {DEFENSE_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </label>

            <div className="flex items-center gap-1.5 text-xs text-[var(--text-secondary)]">
              <span className="font-medium text-[var(--text-muted)]">Tối đa:</span>
              <div
                role="group"
                aria-label="Số finding tối đa cần thẩm định"
                className="inline-flex rounded-lg bg-[var(--bg-surface)] p-0.5"
              >
                {MAX_FINDINGS_OPTIONS.map((n) => (
                  <button
                    key={n}
                    type="button"
                    disabled={running}
                    onClick={() => setMaxFindings(n)}
                    className={`rounded-md px-2.5 py-1 font-mono text-[11px] font-semibold tabular-nums transition-colors ${
                      maxFindings === n
                        ? 'bg-[var(--accent-prism)] text-white shadow-xs'
                        : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                    } disabled:opacity-50`}
                  >
                    {n}
                  </button>
                ))}
              </div>
              <span className="text-[11px] text-[var(--text-muted)] tabular-nums">
                ({eligibleFindingsCount} lỗi đủ điều kiện)
              </span>
            </div>
          </div>

          <button
            type="button"
            disabled={running || eligibleFindingsCount === 0}
            onClick={handleStartCrossExam}
            className="prism-btn-glow inline-flex h-8.5 items-center gap-2 rounded-xl px-4 text-xs font-semibold"
          >
            {running ? (
              <>
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                <span>Đang thẩm định chéo...</span>
              </>
            ) : (
              <>
                <Play className="h-3.5 w-3.5 fill-current" />
                <span>Bắt đầu Thẩm định chéo</span>
                <span className="rounded-full bg-white/20 px-1.5 py-0 font-mono text-[9.5px] font-bold">
                  AI
                </span>
              </>
            )}
          </button>
        </div>

        {/* Summary Strip (when report exists) */}
        {report && (
          <div className="shrink-0 bg-[var(--bg-canvas)]/55 px-5 py-3">
            <div
              data-ui-guide="studio-cross-exam-verdict"
              className="grid grid-cols-2 gap-2.5 sm:grid-cols-4"
            >
              <div className="prism-card flex items-center justify-between rounded-xl px-3.5 py-2.5">
                <div>
                  <div className="text-[11px] font-medium text-emerald-700 dark:text-emerald-300">
                    {isDeterministicReport
                      ? 'Kiểm chứng tĩnh (0 token)'
                      : isSingleModelReport
                        ? 'Đơn mô hình (1/1)'
                        : 'Xác thực kép (2/2)'}
                  </div>
                  <div className="mt-0.5 font-mono text-lg font-bold text-emerald-700 tabular-nums dark:text-emerald-300">
                    {counts.consensus}
                  </div>
                </div>
                <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-emerald-500/15 text-emerald-700 dark:text-emerald-300">
                  <ShieldCheck className="h-4 w-4" />
                </div>
              </div>

              <div className="prism-card flex items-center justify-between rounded-xl px-3.5 py-2.5">
                <div>
                  <div className="text-[11px] font-medium text-amber-800 dark:text-amber-300">
                    Tranh luận (Disputed)
                  </div>
                  <div className="mt-0.5 font-mono text-lg font-bold text-amber-800 tabular-nums dark:text-amber-300">
                    {counts.disputed}
                  </div>
                </div>
                <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-amber-500/15 text-amber-800 dark:text-amber-300">
                  <ShieldAlert className="h-4 w-4" />
                </div>
              </div>

              <div className="prism-card flex items-center justify-between rounded-xl px-3.5 py-2.5">
                <div>
                  <div className="text-[11px] font-medium text-rose-700 dark:text-rose-300">
                    Bác bỏ (Refuted)
                  </div>
                  <div className="mt-0.5 font-mono text-lg font-bold text-rose-700 tabular-nums dark:text-rose-300">
                    {counts.refuted}
                  </div>
                </div>
                <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-rose-500/15 text-rose-700 dark:text-rose-300">
                  <ShieldX className="h-4 w-4" />
                </div>
              </div>

              <div className="prism-card flex flex-col justify-center rounded-xl px-3.5 py-2.5">
                <div className="flex items-center justify-between gap-2 text-[11px] text-[var(--text-muted)]">
                  <span className="inline-flex items-center gap-1 font-medium">
                    <Coins className="h-3 w-3 text-violet-700 dark:text-violet-300" />
                    Token / Chi phí
                  </span>
                  {durationLabel && (
                    <span className="inline-flex items-center gap-1 font-mono text-[10.5px] tabular-nums">
                      <Clock className="h-3 w-3" />
                      {durationLabel}
                    </span>
                  )}
                </div>
                <div className="mt-1 flex items-baseline gap-2 font-mono text-sm font-bold text-[var(--text-primary)] tabular-nums">
                  <span>{formatCompactTokens(report.tokensUsed)} tok</span>
                  <span className="text-xs font-semibold text-violet-700 dark:text-violet-300">
                    {formatUsd(report.costUsd)}
                  </span>
                </div>
              </div>
            </div>

            {report.warning && (
              <div className="mt-2.5 flex items-start gap-2 rounded-xl bg-amber-500/12 px-3.5 py-2 text-[11.5px] text-amber-800 dark:text-amber-200">
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-700 dark:text-amber-300" />
                <span>{report.warning}</span>
              </div>
            )}
          </div>
        )}

        {/* Error banner */}
        {error && (
          <div className="shrink-0 px-5 pt-3">
            <div className="flex items-start gap-2 rounded-xl bg-rose-500/14 px-3.5 py-2.5 text-xs text-rose-700 dark:text-rose-200">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-600 dark:text-rose-300" />
              <span>{error}</span>
            </div>
          </div>
        )}

        {/* Filter Pills + Bulk Action Bar */}
        {report && verdicts.length > 0 && (
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-2.5 bg-[var(--bg-elevated)]/45 px-5 py-2.5">
            <div className="flex flex-wrap items-center gap-1.5">
              {(
                [
                  { id: 'all', label: 'Tất cả', count: counts.all },
                  {
                    id: 'verified-consensus',
                    label: isDeterministicReport
                      ? 'Kiểm chứng tĩnh'
                      : isSingleModelReport
                        ? 'Đơn mô hình'
                        : 'Xác thực kép',
                    count: counts.consensus
                  },
                  { id: 'disputed', label: 'Tranh luận', count: counts.disputed },
                  { id: 'refuted', label: 'Bác bỏ', count: counts.refuted },
                  ...(counts.singleModel > 0
                    ? [{ id: 'single-model' as const, label: 'Đơn mô hình (chưa đối lập)', count: counts.singleModel }]
                    : [])
                ] as Array<{ id: VerdictFilter; label: string; count: number }>
              ).map((pill) => {
                const active = activeFilter === pill.id;
                return (
                  <button
                    key={pill.id}
                    type="button"
                    onClick={() => setActiveFilter(pill.id)}
                    className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-[11.5px] font-medium transition-colors ${
                      active
                        ? 'bg-[var(--accent-prism)] text-white shadow-xs'
                        : 'bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:bg-[var(--bg-surface-2)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    <span>{pill.label}</span>
                    <span
                      className={`rounded-full px-1.5 py-0 font-mono text-[10px] font-bold tabular-nums ${
                        active
                          ? 'bg-white/20 text-white'
                          : 'bg-[var(--bg-surface-2)] text-[var(--text-muted)]'
                      }`}
                    >
                      {pill.count}
                    </span>
                  </button>
                );
              })}

              <div className="relative ml-1">
                <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Lọc theo file, ruleId..."
                  aria-label="Lọc phán quyết theo file hoặc ruleId"
                  className="h-7.5 w-44 rounded-lg bg-[var(--bg-surface)] pr-7 pl-8 text-[11.5px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none ring-1 ring-inset ring-black/10 focus:ring-violet-500 dark:ring-white/10"
                />
                {searchQuery && (
                  <button
                    type="button"
                    onClick={() => setSearchQuery('')}
                    aria-label="Xóa từ khóa lọc"
                    className="absolute top-1/2 right-1.5 -translate-y-1/2 rounded p-0.5 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  >
                    <X className="h-3 w-3" />
                  </button>
                )}
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={actionableRefuted.length === 0 || bulkBusy !== null || running}
                onClick={() => void handleBulkDismissRefuted()}
                className="inline-flex h-7.5 items-center gap-1.5 rounded-lg bg-rose-500/15 px-3 text-[11.5px] font-semibold text-rose-700 transition-colors hover:bg-rose-500/22 disabled:cursor-not-allowed disabled:opacity-45 dark:text-rose-300"
              >
                {bulkBusy === 'refuted' ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Ban className="h-3.5 w-3.5" />
                )}
                <span>
                  Loại bỏ tất cả lỗi bị bác bỏ (Refuted)
                  {actionableRefuted.length > 0 ? ` · ${actionableRefuted.length}` : ''}
                </span>
              </button>

              <button
                type="button"
                disabled={actionableConsensus.length === 0 || bulkBusy !== null || running}
                onClick={() => void handleBulkAcceptConsensus()}
                className="inline-flex h-7.5 items-center gap-1.5 rounded-lg bg-emerald-500/15 px-3 text-[11.5px] font-semibold text-emerald-700 transition-colors hover:bg-emerald-500/22 disabled:cursor-not-allowed disabled:opacity-45 dark:text-emerald-300"
              >
                {bulkBusy === 'consensus' ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <CheckCircle2 className="h-3.5 w-3.5" />
                )}
                <span>
                  {isDeterministicReport
                    ? 'Chấp nhận tất cả Kiểm chứng tĩnh (0 token)'
                    : isSingleModelReport
                      ? 'Chấp nhận tất cả Xác nhận đơn mô hình'
                      : 'Chấp nhận tất cả Xác thực kép (2/2)'}
                  {actionableConsensus.length > 0 ? ` · ${actionableConsensus.length}` : ''}
                </span>
              </button>
            </div>
          </div>
        )}

        {/* Body */}
        <div className="flex-1 overflow-y-auto px-5 py-4">
          {running ? (
            <div className="flex flex-col items-center justify-center py-16 text-center">
              <div className="animate-prism-pulse flex h-14 w-14 items-center justify-center rounded-2xl bg-gradient-to-br from-violet-500/20 via-indigo-500/20 to-cyan-500/20 text-violet-700 dark:text-violet-300">
                <Scale className="h-7 w-7" />
              </div>
              <h3 className="mt-4 text-sm font-semibold text-[var(--text-primary)]">
                Hội Đồng Thẩm Phán đang phản biện chéo...
              </h3>
              <p className="mt-1.5 max-w-md text-xs text-[var(--text-muted)]">
                Đang đối chiếu mã nguồn thực tế trên đĩa, diff hunk và bằng chứng compiler để tách lỗi thật khỏi báo sai (false positive).
              </p>
              <div className="mt-4 inline-flex items-center gap-2 rounded-full bg-[var(--bg-surface)] px-3.5 py-1.5 text-[11px] font-medium text-[var(--text-secondary)]">
                <Loader2 className="h-3.5 w-3.5 animate-spin text-violet-600 dark:text-violet-400" />
                <span>
                  Chế độ:{' '}
                  {DEFENSE_OPTIONS.find((d) => d.value === defenseProvider)?.label} · Tối đa{' '}
                  {maxFindings} lỗi
                </span>
              </div>
            </div>
          ) : !report ? (
            <div className="flex flex-col items-center justify-center py-12 text-center">
              <div className="flex h-14 w-14 items-center justify-center rounded-2xl bg-gradient-to-br from-violet-500/18 via-indigo-500/16 to-cyan-500/18 text-violet-700 dark:text-violet-300">
                <Gavel className="h-7 w-7" />
              </div>
              <h3 className="mt-4 text-[15px] font-semibold text-[var(--text-primary)]">
                Sẵn sàng mở phiên Phản Biện Chéo AI
              </h3>
              <p className="mt-1.5 max-w-lg text-xs leading-relaxed text-[var(--text-muted)]">
                Mỗi lỗi quan trọng sẽ được một mô hình AI đối lập (Claude ↔ Codex) đóng vai{' '}
                <strong className="font-semibold text-[var(--text-secondary)]">
                  Luật sư phản biện
                </strong>{' '}
                kiểm chứng lại trên file thực tế trên đĩa và đưa ra phán quyết độc lập. Nếu CLI không khả dụng, hệ thống tự chạy{' '}
                <strong className="font-semibold text-[var(--text-secondary)]">
                  Kiểm chứng tĩnh
                </strong>{' '}
                (0 token).
              </p>

              <div className="mt-6 grid w-full max-w-2xl grid-cols-1 gap-2.5 text-left sm:grid-cols-3">
                <div className="prism-card rounded-xl p-3">
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-emerald-700 dark:text-emerald-300">
                    <ShieldCheck className="h-3.5 w-3.5" />
                    Xác thực kép (2/2)
                  </div>
                  <p className="mt-1 text-[11px] text-[var(--text-muted)]">
                    Cả 2 phía đều xác nhận lỗi có thật trên mã nguồn — ưu tiên chấp nhận ngay.
                  </p>
                </div>
                <div className="prism-card rounded-xl p-3">
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-amber-800 dark:text-amber-300">
                    <ShieldAlert className="h-3.5 w-3.5" />
                    Tranh luận (Disputed)
                  </div>
                  <p className="mt-1 text-[11px] text-[var(--text-muted)]">
                    Còn yếu tố ngữ cảnh nghiệp vụ hoặc runtime — Tech Lead xem và quyết.
                  </p>
                </div>
                <div className="prism-card rounded-xl p-3">
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-rose-700 dark:text-rose-300">
                    <ShieldX className="h-3.5 w-3.5" />
                    Bác bỏ (Refuted)
                  </div>
                  <p className="mt-1 text-[11px] text-[var(--text-muted)]">
                    Đã có biện pháp xử lý / <code className="whitespace-nowrap rounded bg-[var(--bg-surface-2)] px-1 py-0.5 font-mono text-[10.5px]">prism-ignore</code> hoặc lệch dòng — loại bỏ chỉ với 1 click.
                  </p>
                </div>
              </div>
            </div>
          ) : filteredVerdicts.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-14 text-center">
              <p className="text-xs font-medium text-[var(--text-secondary)]">
                {verdicts.length === 0
                  ? 'Không có finding nào được thẩm định trong báo cáo này.'
                  : 'Không có phán quyết nào khớp bộ lọc hiện tại.'}
              </p>
              {(activeFilter !== 'all' || searchQuery.trim().length > 0) && (
                <button
                  type="button"
                  onClick={() => {
                    setActiveFilter('all');
                    setSearchQuery('');
                  }}
                  className="mt-3 rounded-lg bg-[var(--bg-surface)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-surface-2)]"
                >
                  Đặt lại bộ lọc
                </button>
              )}
            </div>
          ) : (
            <div className="flex flex-col gap-3.5">
              {filteredVerdicts.map((verdict) => {
                const finding = findingsById.get(verdict.findingId);
                const isDeterministicVerdict =
                  isDeterministicReport ||
                  (verdict.defenseProvider as string) === 'deterministic';
                const isSameModelVerdict =
                  !isDeterministicVerdict &&
                  (verdict.status === 'single-model' ||
                    verdict.prosecutorProvider === verdict.defenseProvider);
                const statusMeta = STATUS_META[verdict.status] ?? STATUS_META.disputed;
                const displayStatusLabel =
                  isDeterministicVerdict && verdict.status === 'verified-consensus'
                    ? 'Kiểm chứng tĩnh (0 token)'
                    : isDeterministicVerdict && verdict.status === 'disputed'
                      ? 'Cần kiểm tra (Kiểm chứng tĩnh)'
                      : isSameModelVerdict && verdict.status === 'verified-consensus'
                        ? 'Xác nhận đơn mô hình (1/1)'
                        : statusMeta.label;
                const prosBadge = prosecutorBadgeInfo(verdict.prosecutorProvider);
                const defBadge = defenseBadgeInfo(verdict.defenseProvider, isDeterministicVerdict);
                const sevMeta = finding ? SEVERITY_META[finding.severity] : null;
                const decMeta = finding ? decisionPill(finding.decision) : null;
                const beforeConfidencePct =
                  typeof finding?.confidence === 'number' && Number.isFinite(finding.confidence)
                    ? Math.round(Math.max(0, Math.min(1, finding.confidence)) * 100)
                    : null;
                const confidencePct = Math.round(
                  Math.max(0, Math.min(1, verdict.confidenceAfter)) * 100
                );
                const meterTone = confidenceMeterTone(verdict.confidenceAfter);
                const isBusy = busyIds.has(verdict.findingId) || bulkBusy !== null;
                const isAccepted = finding?.decision === 'accepted';
                const isRejected =
                  finding?.decision === 'dismissed' || finding?.decision === 'false-positive';

                return (
                  <article
                    key={verdict.findingId}
                    className={`prism-card overflow-hidden rounded-2xl ${statusMeta.ringClass}`}
                  >
                    {/* Debate Card Header */}
                    <div className="flex flex-wrap items-center justify-between gap-2 bg-[var(--bg-elevated)]/70 px-4 py-2.5">
                      <div className="flex min-w-0 flex-wrap items-center gap-2">
                        <span
                          className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${statusMeta.badgeClass}`}
                        >
                          {verdict.status === 'verified-consensus' ? (
                            <ShieldCheck className="h-3.5 w-3.5" />
                          ) : verdict.status === 'refuted' ? (
                            <ShieldX className="h-3.5 w-3.5" />
                          ) : (
                            <ShieldAlert className="h-3.5 w-3.5" />
                          )}
                          {displayStatusLabel}
                        </span>

                        {sevMeta && (
                          <span
                            className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10.5px] font-semibold ${sevMeta.badgeClass}`}
                          >
                            <span className={`h-1.5 w-1.5 rounded-full ${sevMeta.dotClass}`} />
                            {sevMeta.label}
                          </span>
                        )}

                        {finding && (
                          <span className="rounded-md bg-[var(--bg-surface-2)] px-2 py-0.5 font-mono text-[10.5px] font-medium text-[var(--text-secondary)]">
                            {finding.ruleId}
                          </span>
                        )}

                        {finding && (
                          <button
                            type="button"
                            onClick={() => {
                              onJumpToFinding(finding);
                              onClose();
                            }}
                            title={`${finding.filePath}:${finding.line}`}
                            className="inline-flex max-w-xs items-center gap-1 truncate rounded-md bg-[var(--bg-surface)] px-2 py-0.5 font-mono text-[11px] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-surface-2)] hover:text-[var(--text-primary)]"
                          >
                            <FileCode2 className="h-3 w-3 shrink-0 text-violet-700 dark:text-violet-300" />
                            <span className="truncate">
                              {fileBasename(finding.filePath)}:{finding.line}
                            </span>
                          </button>
                        )}
                      </div>

                      <div className="flex items-center gap-2">
                        {decMeta && (
                          <span
                            className={`rounded-full px-2.5 py-0.5 text-[10.5px] font-semibold ${decMeta.className}`}
                          >
                            {decMeta.label}
                          </span>
                        )}
                        {typeof verdict.tokensUsed === 'number' && verdict.tokensUsed > 0 && (
                          <span className="font-mono text-[10.5px] text-[var(--text-muted)] tabular-nums">
                            {formatCompactTokens(verdict.tokensUsed)} tok
                            {typeof verdict.costUsd === 'number' && verdict.costUsd > 0
                              ? ` · ${formatUsd(verdict.costUsd)}`
                              : ''}
                          </span>
                        )}
                      </div>
                    </div>

                    {/* Side-by-Side Debate Grid */}
                    <div className="grid grid-cols-1 gap-3 p-4 md:grid-cols-2">
                      {/* Left: Prosecutor */}
                      <div className="flex flex-col rounded-xl bg-[var(--bg-canvas)]/65 p-3.5">
                        <div className="flex items-center justify-between gap-2">
                          <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold tracking-wide text-[var(--text-secondary)] uppercase">
                            <Bot className="h-3.5 w-3.5 text-orange-700 dark:text-orange-300" />
                            Công tố viên (Prosecutor: {prosBadge.label})
                          </span>
                          <span
                            className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${prosBadge.badgeClass}`}
                          >
                            {prosBadge.label}
                          </span>
                        </div>

                        {finding && (
                          <h4 className="mt-2 text-xs font-semibold text-[var(--text-primary)]">
                            {finding.title}
                          </h4>
                        )}

                        <p className="mt-1.5 text-xs leading-relaxed text-[var(--text-secondary)]">
                          {renderInlineRichText(finding?.message || verdict.prosecutorSummary)}
                        </p>

                        {finding?.evidenceQuote && (
                          <pre className="mt-2.5 overflow-x-auto rounded-lg bg-[var(--bg-code)] px-2.5 py-2 font-mono text-[11px] leading-relaxed text-[var(--text-primary)]">
                            {finding.evidenceQuote}
                          </pre>
                        )}
                      </div>

                      {/* Right: Defense */}
                      <div className="flex flex-col rounded-xl bg-[var(--bg-elevated)]/75 p-3.5">
                        <div className="flex items-center justify-between gap-2">
                          <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold tracking-wide text-[var(--text-secondary)] uppercase">
                            <Scale className="h-3.5 w-3.5 text-sky-700 dark:text-sky-300" />
                            Luật sư phản biện (Defense: {defBadge.label})
                          </span>
                          <span
                            className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${defBadge.badgeClass}`}
                          >
                            {isDeterministicVerdict
                              ? 'Kiểm chứng tĩnh (0 token)'
                              : defBadge.label}
                          </span>
                        </div>

                        <p className="mt-2 text-xs leading-relaxed text-[var(--text-primary)]">
                          {renderInlineRichText(verdict.defenseArgument)}
                        </p>
                      </div>
                    </div>

                    {/* Bottom: Judge Ruling + Confidence Meter + 1-Click Actions */}
                    <div className="flex flex-col gap-3 bg-[var(--bg-elevated)]/45 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-[var(--text-primary)]">
                            <Gavel className="h-3.5 w-3.5 text-violet-700 dark:text-violet-300" />
                            Phán quyết Hội đồng (Judge)
                          </span>
                          <span
                            className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${statusMeta.badgeClass}`}
                          >
                            {verdict.recommendedAction === 'keep'
                              ? 'Khuyên giữ (Chấp nhận)'
                              : verdict.recommendedAction === 'dismiss'
                                ? 'Khuyên bỏ qua / báo sai'
                                : 'Cần Tech Lead xem'}
                          </span>
                        </div>

                        <p className="mt-1 text-xs leading-relaxed text-[var(--text-secondary)]">
                          {renderInlineRichText(verdict.judgeVerdict)}
                        </p>

                        {/* Finding Truth Confidence Meter (measures likelihood original finding is a real bug) */}
                        <div
                          className="mt-2 flex flex-wrap items-center gap-x-2.5 gap-y-1"
                          title="Xác suất lỗi ban đầu của Công tố viên là lỗi thật sau khi phản biện (không phải độ chắc chắn của phán quyết). Điểm càng thấp nghĩa là khả năng báo sai (false positive) càng cao."
                        >
                          <span className="inline-flex cursor-help items-center gap-1 text-[10.5px] font-medium text-[var(--text-muted)]">
                            <span>Khả năng là lỗi thật</span>
                            <Info className="h-3 w-3 opacity-75" aria-hidden="true" />
                          </span>
                          <div
                            className="h-1.5 w-28 overflow-hidden rounded-full bg-[var(--bg-surface-2)]"
                            role="progressbar"
                            aria-valuenow={confidencePct}
                            aria-valuemin={0}
                            aria-valuemax={100}
                            aria-label={`Khả năng là lỗi thật sau phản biện: ${confidencePct}%`}
                          >
                            <div
                              className={`h-full rounded-full transition-all duration-300 ${meterTone.barClass}`}
                              style={{ width: `${confidencePct}%` }}
                            />
                          </div>
                          <span className="inline-flex items-center gap-1 font-mono text-[11px] tabular-nums">
                            {beforeConfidencePct !== null &&
                              beforeConfidencePct !== confidencePct && (
                                <>
                                  <span className="text-[var(--text-muted)]">
                                    {beforeConfidencePct}%
                                  </span>
                                  <span className="text-[var(--text-muted)]" aria-hidden="true">
                                    →
                                  </span>
                                </>
                              )}
                            <span className={`font-bold ${meterTone.textClass}`}>
                              {confidencePct}%
                            </span>
                          </span>
                          <span className={`text-[10.5px] font-medium ${meterTone.textClass}`}>
                            · {meterTone.interpretation}
                          </span>
                        </div>
                      </div>

                      {/* 1-Click Action Buttons */}
                      <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                        <button
                          type="button"
                          disabled={!finding || isBusy}
                          onClick={() => void handleSingleDecision(verdict.findingId, 'accepted')}
                          className={`inline-flex h-8 items-center gap-1.5 rounded-lg px-3 text-xs font-semibold transition-colors disabled:cursor-not-allowed disabled:opacity-45 ${
                            isAccepted
                              ? 'bg-emerald-600 text-white dark:bg-emerald-500'
                              : 'bg-emerald-500/15 text-emerald-700 hover:bg-emerald-500/24 dark:text-emerald-300'
                          }`}
                        >
                          {busyIds.has(verdict.findingId) ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <Check className="h-3.5 w-3.5" />
                          )}
                          <span>Chấp nhận</span>
                        </button>

                        <button
                          type="button"
                          disabled={!finding || isBusy}
                          onClick={() =>
                            void handleSingleDecision(
                              verdict.findingId,
                              verdict.status === 'refuted' ? 'false-positive' : 'dismissed'
                            )
                          }
                          title={
                            verdict.status === 'refuted'
                              ? 'Đánh dấu báo sai (False Positive)'
                              : 'Bỏ qua lỗi này (Dismiss)'
                          }
                          className={`inline-flex h-8 items-center gap-1.5 rounded-lg px-3 text-xs font-semibold transition-colors disabled:cursor-not-allowed disabled:opacity-45 ${
                            isRejected
                              ? 'bg-rose-600 text-white dark:bg-rose-500'
                              : 'bg-rose-500/15 text-rose-700 hover:bg-rose-500/24 dark:text-rose-300'
                          }`}
                        >
                          <Ban className="h-3.5 w-3.5" />
                          <span>Bỏ qua / Báo sai</span>
                        </button>

                        {finding && (
                          <button
                            type="button"
                            onClick={() => {
                              onJumpToFinding(finding);
                              onClose();
                            }}
                            className="inline-flex h-8 items-center gap-1 rounded-lg bg-[var(--bg-surface)] px-3 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-surface-2)] hover:text-[var(--text-primary)]"
                          >
                            <span>Nhảy tới dòng code</span>
                            <ArrowUpRight className="h-3.5 w-3.5" />
                          </button>
                        )}
                      </div>
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
