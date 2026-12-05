import React from 'react';
import {
  Check,
  CheckCheck,
  Copy,
  Cpu,
  GitFork,
  Layers,
  Map as MapIcon,
  Sparkles
} from 'lucide-react';
import type { ReviewRun } from '@prism/shared';
import {
  healthScoreColor,
  REVIEW_TABS,
  type ReviewFilterTab
} from '../utils/format';

interface ReviewSummaryBarProps {
  run: ReviewRun;
  activeTab: ReviewFilterTab;
  onChangeTab: (tab: ReviewFilterTab) => void;
  totalTabCounts: Record<ReviewFilterTab, number>;
  pendingTabCounts: Record<ReviewFilterTab, number>;
  pendingAstCritHighCount: number;
  reviewedCount: number;
  totalReviewableUnits: number;
  resolvedFindingsCount: number;
  totalFindingsCount: number;
  onOpenBriefing: () => void;
  onAcceptAllAstHigh: () => void;
  onAcceptTabPending: (tab: ReviewFilterTab) => void;
  batchBusy: boolean;
}

const TAB_VISUALS: Record<
  ReviewFilterTab,
  { icon: React.ReactNode; activeClass: string; badgeClass: string }
> = {
  all: {
    icon: <Layers className="h-3.5 w-3.5" />,
    activeClass:
      'border-[var(--border-strong)] bg-[var(--bg-surface-2)] text-[var(--text-primary)]',
    badgeClass: 'bg-[var(--bg-hover)] text-[var(--text-secondary)]'
  },
  duplicate: {
    icon: <Copy className="h-3.5 w-3.5 text-amber-700 dark:text-amber-300" />,
    activeClass: 'border-amber-500/40 bg-amber-500/12 text-amber-700 dark:text-amber-300',
    badgeClass: 'bg-amber-500/20 text-amber-700 dark:text-amber-300'
  },
  'structure-drift': {
    icon: <GitFork className="h-3.5 w-3.5 text-violet-700 dark:text-violet-300" />,
    activeClass: 'border-violet-500/40 bg-violet-500/12 text-violet-700 dark:text-violet-300',
    badgeClass: 'bg-violet-500/20 text-violet-700 dark:text-violet-300'
  },
  ast: {
    icon: <Cpu className="h-3.5 w-3.5 text-emerald-700 dark:text-emerald-300" />,
    activeClass: 'border-emerald-500/40 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300',
    badgeClass: 'bg-emerald-500/20 text-emerald-700 dark:text-emerald-300'
  },
  'ai-security': {
    icon: <Sparkles className="h-3.5 w-3.5 text-orange-700 dark:text-orange-300" />,
    activeClass: 'border-orange-500/40 bg-orange-500/12 text-orange-700 dark:text-orange-300',
    badgeClass: 'bg-orange-500/20 text-orange-700 dark:text-orange-300'
  }
};

export const ReviewSummaryBar: React.FC<ReviewSummaryBarProps> = React.memo(
  ({
    run,
    activeTab,
    onChangeTab,
    totalTabCounts,
    pendingTabCounts,
    pendingAstCritHighCount,
    reviewedCount,
    totalReviewableUnits,
    resolvedFindingsCount,
    totalFindingsCount,
    onOpenBriefing,
    onAcceptAllAstHigh,
    onAcceptTabPending,
    batchBusy
  }) => {
    const { summary, deltaSummary } = run;
    const score = Math.max(0, Math.min(100, Math.round(summary.healthScore)));
    const scoreStyle = healthScoreColor(score);
    const r = 13.5;
    const circumference = 2 * Math.PI * r;
    const dashOffset = circumference * (1 - score / 100);

    const triagePercent =
      totalFindingsCount > 0
        ? Math.round((resolvedFindingsCount / totalFindingsCount) * 100)
        : 100;

    const activeTabMeta = REVIEW_TABS.find((t) => t.id === activeTab);
    const activeTabPending = pendingTabCounts[activeTab] ?? 0;

    return (
      <div className="flex h-12 shrink-0 flex-nowrap items-center justify-between gap-2 overflow-x-auto border-b border-[var(--border-hairline)] bg-[var(--bg-elevated)] px-3">
        {/* Left: Compact 34px Health Ring + Clickable Funnel Pill + Progress + Optional Delta Pill */}
        <div className="flex shrink-0 items-center gap-2">
          {/* 34px Health Score Ring */}
          <div
            className="flex items-center gap-2"
            title={`Điểm sức khỏe PR: ${score}/100 (${scoreStyle.label}) · +${summary.totalAdditions} -${summary.totalDeletions}`}
          >
            <div className="relative flex h-[34px] w-[34px] shrink-0 items-center justify-center">
              <svg className="h-[34px] w-[34px] -rotate-90" viewBox="0 0 34 34">
                <circle
                  cx="17"
                  cy="17"
                  r={r}
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="3"
                  className="text-[var(--border-hairline)]"
                />
                <circle
                  cx="17"
                  cy="17"
                  r={r}
                  fill="none"
                  stroke={scoreStyle.stroke}
                  strokeWidth="3"
                  strokeDasharray={circumference}
                  strokeDashoffset={dashOffset}
                  strokeLinecap="round"
                  className="transition-all duration-700 ease-out"
                />
              </svg>
              <span className="absolute font-mono text-[11px] font-bold tabular-nums text-[var(--text-primary)]">
                {score}
              </span>
            </div>
            <div className="hidden leading-tight 2xl:block">
              <div className={`text-[10px] font-semibold ${scoreStyle.text}`}>
                {scoreStyle.label}
              </div>
              <div className="font-mono text-[10px] text-[var(--text-muted)] tabular-nums">
                <span className="text-emerald-700 dark:text-emerald-400">
                  +{summary.totalAdditions}
                </span>{' '}
                <span className="text-rose-700 dark:text-rose-400">
                  -{summary.totalDeletions}
                </span>
              </div>
            </div>
          </div>

          {/* Clickable Funnel Pill -> Opens Bản đồ PR (PrBriefingModal) */}
          <button
            type="button"
            onClick={onOpenBriefing}
            className="hidden items-center gap-1 rounded-full border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-2.5 py-1 text-[10.5px] transition-colors hover:border-violet-500/40 hover:bg-[var(--bg-surface-2)] lg:flex"
            title="Xem Bản đồ PR (tổng quan 10 giây)"
          >
            <MapIcon className="h-3 w-3 shrink-0 text-cyan-700 dark:text-cyan-300" />
            <span className="whitespace-nowrap font-mono font-semibold text-[var(--text-primary)] tabular-nums">
              {summary.totalFiles} file
            </span>
            <span className="text-[var(--text-muted)]">→</span>
            <span className="whitespace-nowrap font-mono font-semibold text-violet-700 tabular-nums dark:text-violet-300">
              {totalReviewableUnits} nhóm
            </span>
            {summary.noiseFilesCollapsed > 0 && (
              <>
                <span className="text-[var(--text-muted)]">·</span>
                <span className="whitespace-nowrap font-mono text-cyan-700 tabular-nums dark:text-cyan-300">
                  {summary.noiseFilesCollapsed} nhiễu
                </span>
              </>
            )}
          </button>

          {/* Compact Live Review Progress Bar */}
          <div
            className="hidden items-center gap-2 rounded-full border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-2.5 py-1 text-[10.5px] md:flex"
            title={`Đã đánh dấu xem ${reviewedCount}/${totalReviewableUnits} nhóm · Đã xử lý ${resolvedFindingsCount}/${totalFindingsCount} lỗi (${triagePercent}%)`}
          >
            <span className="whitespace-nowrap font-mono font-medium text-[var(--text-secondary)] tabular-nums">
              {reviewedCount}/{totalReviewableUnits} đã xem
            </span>
            <span className="text-[var(--text-muted)]">·</span>
            <div className="flex items-center gap-1.5">
              <div className="h-1.5 w-11 overflow-hidden rounded-full bg-[var(--bg-surface-2)]">
                <div
                  className="h-full rounded-full bg-emerald-500 transition-all duration-300"
                  style={{ width: `${triagePercent}%` }}
                />
              </div>
              <span className="whitespace-nowrap font-mono font-semibold text-emerald-700 tabular-nums dark:text-emerald-300">
                {triagePercent}%
              </span>
            </div>
          </div>

          {/* Incremental Re-Review Delta Pill */}
          {deltaSummary && (
            <div
              className="hidden items-center gap-1 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-1 font-mono text-[10px] font-medium tabular-nums xl:flex"
              title={`So sánh với phiên trước: Đã sửa ${deltaSummary.fixed}, Còn lại ${deltaSummary.persisted}, Mới thêm ${deltaSummary.added}${
                deltaSummary.carriedOverDismissed > 0
                  ? `, Tự giữ ${deltaSummary.carriedOverDismissed} mục đã bỏ qua`
                  : ''
              }`}
            >
              <span className="text-emerald-700 dark:text-emerald-300">
                ✓ Sửa {deltaSummary.fixed}
              </span>
              <span className="text-[var(--text-muted)]">·</span>
              <span className="text-[var(--text-secondary)]">
                Còn {deltaSummary.persisted}
              </span>
              <span className="text-[var(--text-muted)]">·</span>
              <span className="text-amber-700 dark:text-amber-300">
                +{deltaSummary.added} mới
              </span>
            </div>
          )}
        </div>

        {/* Right: 5 Crisp Mutually Exclusive Filter Tabs + Unified Contextual Bulk Accept */}
        <div className="flex shrink-0 flex-nowrap items-center gap-1">
          {REVIEW_TABS.map((tab) => {
            const visuals = TAB_VISUALS[tab.id];
            const isActive = activeTab === tab.id;
            const total = totalTabCounts[tab.id];
            const pending = pendingTabCounts[tab.id];
            const drained = total > 0 && pending === 0;

            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => onChangeTab(tab.id)}
                title={`${tab.label} (Phím ${tab.hotkey}) — ${tab.tooltip} · ${pending} chờ / ${total} tổng`}
                className={`group flex shrink-0 items-center gap-1.5 rounded-lg border px-2 py-1 text-[11.5px] font-medium transition-all ${
                  isActive
                    ? visuals.activeClass
                    : 'border-transparent bg-transparent text-[var(--text-secondary)] hover:border-[var(--border-hairline)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                }`}
              >
                {visuals.icon}
                <span className="whitespace-nowrap">{tab.label}</span>
                {drained ? (
                  <span className="inline-flex h-4 min-w-[18px] items-center justify-center rounded-full bg-emerald-500/15 px-1 text-[10px] font-bold text-emerald-700 dark:text-emerald-300">
                    <Check className="h-2.5 w-2.5 stroke-[3]" />
                  </span>
                ) : (
                  <span
                    className={`rounded-full px-1.5 py-0 font-mono text-[10px] font-semibold tabular-nums ${
                      pending === 0
                        ? 'bg-[var(--bg-surface-2)] text-[var(--text-muted)]'
                        : isActive
                          ? visuals.badgeClass
                          : 'bg-[var(--bg-surface-2)] text-[var(--text-secondary)]'
                    }`}
                  >
                    {pending}
                  </span>
                )}
              </button>
            );
          })}

          {activeTab === 'all' && pendingAstCritHighCount > 0 && (
            <button
              type="button"
              disabled={batchBusy}
              onClick={onAcceptAllAstHigh}
              title={`Chốt nhanh toàn bộ ${pendingAstCritHighCount} lỗi cứng AST 100% mức Nghiêm trọng/Cao`}
              className="ml-1 inline-flex shrink-0 items-center gap-1 rounded-lg border border-emerald-500/35 bg-emerald-500/12 px-2 py-1 text-[11px] font-semibold text-emerald-700 transition-colors hover:bg-emerald-500/20 disabled:opacity-50 dark:text-emerald-300"
            >
              <CheckCheck className="h-3.5 w-3.5" />
              <span className="whitespace-nowrap">
                Chốt AST Crit/High ({pendingAstCritHighCount})
              </span>
            </button>
          )}

          {activeTab !== 'all' && activeTabPending > 0 && activeTabMeta && (
            <button
              type="button"
              disabled={batchBusy}
              onClick={() => onAcceptTabPending(activeTab)}
              title={`Chốt nhanh toàn bộ ${activeTabPending} lỗi đang chờ trong tab ${activeTabMeta.shortBulkLabel}`}
              className="ml-1 inline-flex shrink-0 items-center gap-1 rounded-lg border border-emerald-500/35 bg-emerald-500/12 px-2 py-1 text-[11px] font-semibold text-emerald-700 transition-colors hover:bg-emerald-500/20 disabled:opacity-50 dark:text-emerald-300"
            >
              <CheckCheck className="h-3.5 w-3.5" />
              <span className="whitespace-nowrap">Chốt hết tab ({activeTabPending})</span>
            </button>
          )}
        </div>
      </div>
    );
  }
);

ReviewSummaryBar.displayName = 'ReviewSummaryBar';
