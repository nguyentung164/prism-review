import React from 'react';
import {
  Check,
  CheckCheck,
  Copy,
  Cpu,
  Filter,
  GitFork,
  Layers,
  Sparkles
} from 'lucide-react';
import type { ReviewRun } from '@prism/shared';
import {
  healthScoreColor,
  type ReviewFilterTab
} from '../utils/format';

interface ReviewSummaryBarProps {
  run: ReviewRun;
  activeTab: ReviewFilterTab;
  onChangeTab: (tab: ReviewFilterTab) => void;
  totalTabCounts: Record<ReviewFilterTab, number>;
  pendingTabCounts: Record<ReviewFilterTab, number>;
  reviewedCount: number;
  totalReviewableUnits: number;
  resolvedFindingsCount: number;
  totalFindingsCount: number;
  onAcceptTabPending: (tab: ReviewFilterTab) => void;
  batchBusy: boolean;
}

const TABS: Array<{
  id: ReviewFilterTab;
  hotkey: string;
  label: string;
  shortBulkLabel: string;
  icon: React.ReactNode;
  activeClass: string;
  badgeClass: string;
}> = [
  {
    id: 'all',
    hotkey: '1',
    label: 'Tất cả',
    shortBulkLabel: 'Tất cả',
    icon: <Layers className="h-3.5 w-3.5" />,
    activeClass:
      'border-[var(--border-strong)] bg-[var(--bg-surface-2)] text-[var(--text-primary)]',
    badgeClass: 'bg-[var(--bg-hover)] text-[var(--text-secondary)]'
  },
  {
    id: 'duplicate',
    hotkey: '2',
    label: 'Trùng lặp',
    shortBulkLabel: 'Trùng lặp',
    icon: <Copy className="h-3.5 w-3.5 text-amber-700 dark:text-amber-300" />,
    activeClass: 'border-amber-500/40 bg-amber-500/12 text-amber-700 dark:text-amber-300',
    badgeClass: 'bg-amber-500/20 text-amber-700 dark:text-amber-300'
  },
  {
    id: 'structure-drift',
    hotkey: '3',
    label: 'Lệch chuẩn',
    shortBulkLabel: 'Lệch chuẩn',
    icon: <GitFork className="h-3.5 w-3.5 text-violet-700 dark:text-violet-300" />,
    activeClass: 'border-violet-500/40 bg-violet-500/12 text-violet-700 dark:text-violet-300',
    badgeClass: 'bg-violet-500/20 text-violet-700 dark:text-violet-300'
  },
  {
    id: 'ast',
    hotkey: '4',
    label: 'AST 100%',
    shortBulkLabel: 'AST 100%',
    icon: <Cpu className="h-3.5 w-3.5 text-emerald-700 dark:text-emerald-300" />,
    activeClass: 'border-emerald-500/40 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300',
    badgeClass: 'bg-emerald-500/20 text-emerald-700 dark:text-emerald-300'
  },
  {
    id: 'ai-security',
    hotkey: '5',
    label: 'AI & Bảo mật',
    shortBulkLabel: 'AI & Bảo mật',
    icon: <Sparkles className="h-3.5 w-3.5 text-orange-700 dark:text-orange-300" />,
    activeClass: 'border-orange-500/40 bg-orange-500/12 text-orange-700 dark:text-orange-300',
    badgeClass: 'bg-orange-500/20 text-orange-700 dark:text-orange-300'
  }
];

export const ReviewSummaryBar: React.FC<ReviewSummaryBarProps> = React.memo(
  ({
    run,
    activeTab,
    onChangeTab,
    totalTabCounts,
    pendingTabCounts,
    reviewedCount,
    totalReviewableUnits,
    resolvedFindingsCount,
    totalFindingsCount,
    onAcceptTabPending,
    batchBusy
  }) => {
    const { summary } = run;
    const score = Math.max(0, Math.min(100, Math.round(summary.healthScore)));
    const scoreStyle = healthScoreColor(score);
    const r = 13.5;
    const circumference = 2 * Math.PI * r;
    const dashOffset = circumference * (1 - score / 100);

    const triagePercent =
      totalFindingsCount > 0
        ? Math.round((resolvedFindingsCount / totalFindingsCount) * 100)
        : 100;

    const activeTabMeta = TABS.find((t) => t.id === activeTab);
    const activeTabPending = pendingTabCounts[activeTab] ?? 0;

    return (
      <div className="flex h-12 shrink-0 flex-nowrap items-center justify-between gap-2 overflow-x-auto border-b border-[var(--border-hairline)] bg-[var(--bg-elevated)] px-3">
        {/* Left: Compact 34px Health Ring + Funnel Pill + Live Review Progress */}
        <div className="flex shrink-0 items-center gap-2.5">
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
            <div className="hidden leading-tight xl:block">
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

          {/* Compact Funnel Pill */}
          <div
            className="hidden items-center gap-1 rounded-full border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-2.5 py-1 font-mono text-[10.5px] tabular-nums lg:flex"
            title={`${summary.totalFiles} files thay đổi → gom thành ${summary.logicalUnits} Angular Units (${summary.noiseFilesCollapsed} file nhiễu đã thu gọn)`}
          >
            <Filter className="h-3 w-3 shrink-0 text-cyan-700 dark:text-cyan-300" />
            <span className="font-semibold text-[var(--text-primary)]">
              {summary.totalFiles}f
            </span>
            <span className="text-[var(--text-muted)]">→</span>
            <span className="font-semibold text-violet-700 dark:text-violet-300">
              {summary.logicalUnits}u
            </span>
            {summary.noiseFilesCollapsed > 0 && (
              <>
                <span className="text-[var(--text-muted)]">·</span>
                <span className="text-cyan-700 dark:text-cyan-300">
                  {summary.noiseFilesCollapsed} nhiễu
                </span>
              </>
            )}
          </div>

          {/* Compact Live Review Progress Bar */}
          <div
            className="hidden items-center gap-2 rounded-full border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-2.5 py-1 text-[10.5px] md:flex"
            title={`Đã đánh dấu xem ${reviewedCount}/${totalReviewableUnits} unit · Đã xử lý ${resolvedFindingsCount}/${totalFindingsCount} lỗi (${triagePercent}%)`}
          >
            <span className="whitespace-nowrap font-mono font-medium text-[var(--text-secondary)] tabular-nums">
              {reviewedCount}/{totalReviewableUnits} đã xem
            </span>
            <span className="text-[var(--text-muted)]">·</span>
            <div className="flex items-center gap-1.5">
              <div className="h-1.5 w-12 overflow-hidden rounded-full bg-[var(--bg-surface-2)]">
                <div
                  className="h-full rounded-full bg-emerald-500 transition-all duration-300"
                  style={{ width: `${triagePercent}%` }}
                />
              </div>
              <span className="whitespace-nowrap font-mono font-semibold text-emerald-700 tabular-nums dark:text-emerald-300">
                {triagePercent}% xử lý
              </span>
            </div>
          </div>
        </div>

        {/* Right: 5 Crisp Filter Tabs + Contextual Bulk Accept */}
        <div className="flex shrink-0 flex-nowrap items-center gap-1">
          {TABS.map((tab) => {
            const isActive = activeTab === tab.id;
            const total = totalTabCounts[tab.id];
            const pending = pendingTabCounts[tab.id];
            const drained = total > 0 && pending === 0;

            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => onChangeTab(tab.id)}
                title={`${tab.label} · Phím ${tab.hotkey} (${pending} chờ xử lý / ${total} tổng)`}
                className={`group flex shrink-0 items-center gap-1.5 rounded-lg border px-2 py-1 text-[11.5px] font-medium transition-all ${
                  isActive
                    ? tab.activeClass
                    : 'border-transparent bg-transparent text-[var(--text-secondary)] hover:border-[var(--border-hairline)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                }`}
              >
                {tab.icon}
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
                          ? tab.badgeClass
                          : 'bg-[var(--bg-surface-2)] text-[var(--text-secondary)]'
                    }`}
                  >
                    {pending}
                  </span>
                )}
              </button>
            );
          })}

          {activeTab !== 'all' && activeTabPending > 0 && activeTabMeta && (
            <button
              type="button"
              disabled={batchBusy}
              onClick={() => onAcceptTabPending(activeTab)}
              title={`Chốt nhanh toàn bộ ${activeTabPending} lỗi đang chờ trong tab ${activeTabMeta.shortBulkLabel}`}
              className="ml-1 inline-flex shrink-0 items-center gap-1 rounded-lg border border-emerald-500/35 bg-emerald-500/12 px-2 py-1 text-[11px] font-semibold text-emerald-700 transition-colors hover:bg-emerald-500/20 disabled:opacity-50 dark:text-emerald-300"
            >
              <CheckCheck className="h-3.5 w-3.5" />
              <span className="whitespace-nowrap">
                Chốt hết {activeTabMeta.shortBulkLabel} ({activeTabPending})
              </span>
            </button>
          )}
        </div>
      </div>
    );
  }
);

ReviewSummaryBar.displayName = 'ReviewSummaryBar';
