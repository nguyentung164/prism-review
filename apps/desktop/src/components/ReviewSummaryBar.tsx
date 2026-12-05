import React from 'react';
import {
  ArrowRight,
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
  tabCounts: Record<ReviewFilterTab, number>;
}

const TABS: Array<{
  id: ReviewFilterTab;
  hotkey: string;
  label: string;
  icon: React.ReactNode;
  activeClass: string;
  badgeClass: string;
}> = [
  {
    id: 'all',
    hotkey: '1',
    label: 'Tất cả',
    icon: <Layers className="h-3.5 w-3.5" />,
    activeClass: 'border-[var(--border-strong)] bg-[var(--bg-surface-2)] text-[var(--text-primary)]',
    badgeClass: 'bg-[var(--bg-hover)] text-[var(--text-secondary)]'
  },
  {
    id: 'duplicate',
    hotkey: '2',
    label: 'Trùng lặp & Đẻ thừa',
    icon: <Copy className="h-3.5 w-3.5 text-amber-400" />,
    activeClass: 'border-amber-500/40 bg-amber-500/12 text-amber-600 dark:text-amber-300',
    badgeClass: 'bg-amber-500/20 text-amber-600 dark:text-amber-300'
  },
  {
    id: 'structure-drift',
    hotkey: '3',
    label: 'Cấu trúc & Lệch chuẩn',
    icon: <GitFork className="h-3.5 w-3.5 text-violet-400" />,
    activeClass: 'border-violet-500/40 bg-violet-500/12 text-violet-600 dark:text-violet-300',
    badgeClass: 'bg-violet-500/20 text-violet-600 dark:text-violet-300'
  },
  {
    id: 'ast',
    hotkey: '4',
    label: 'Lỗi cứng [AST 100%]',
    icon: <Cpu className="h-3.5 w-3.5 text-emerald-400" />,
    activeClass: 'border-emerald-500/40 bg-emerald-500/12 text-emerald-600 dark:text-emerald-300',
    badgeClass: 'bg-emerald-500/20 text-emerald-600 dark:text-emerald-300'
  },
  {
    id: 'ai-security',
    hotkey: '5',
    label: 'Logic & Bảo mật [AI]',
    icon: <Sparkles className="h-3.5 w-3.5 text-orange-400" />,
    activeClass: 'border-orange-500/40 bg-orange-500/12 text-orange-600 dark:text-orange-300',
    badgeClass: 'bg-orange-500/20 text-orange-600 dark:text-orange-300'
  }
];

export const ReviewSummaryBar: React.FC<ReviewSummaryBarProps> = ({
  run,
  activeTab,
  onChangeTab,
  tabCounts
}) => {
  const { summary } = run;
  const score = Math.max(0, Math.min(100, Math.round(summary.healthScore)));
  const scoreStyle = healthScoreColor(score);
  const r = 17;
  const circumference = 2 * Math.PI * r;
  const dashOffset = circumference * (1 - score / 100);

  return (
    <div className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-[var(--border-hairline)] bg-[var(--bg-elevated)] px-4 py-2.5">
      {/* Left: Health Score Ring + Compression Funnel */}
      <div className="flex items-center gap-3.5">
        {/* Animated SVG Circular Health Score Ring */}
        <div className="flex items-center gap-2.5">
          <div className="relative flex h-11 w-11 shrink-0 items-center justify-center">
            <svg className="h-11 w-11 -rotate-90" viewBox="0 0 42 42">
              <circle
                cx="21"
                cy="21"
                r={r}
                fill="none"
                stroke="currentColor"
                strokeWidth="3.4"
                className="text-[var(--border-hairline)]"
              />
              <circle
                cx="21"
                cy="21"
                r={r}
                fill="none"
                stroke={scoreStyle.stroke}
                strokeWidth="3.4"
                strokeDasharray={circumference}
                strokeDashoffset={dashOffset}
                strokeLinecap="round"
                className="transition-all duration-700 ease-out"
              />
            </svg>
            <span className="absolute font-mono text-xs font-bold tabular-nums text-[var(--text-primary)]">
              {score}
            </span>
          </div>
          <div>
            <div className="flex items-center gap-1.5">
              <span className="text-[11px] font-semibold text-[var(--text-primary)]">
                Điểm PR
              </span>
              <span className={`text-[10px] font-semibold ${scoreStyle.text}`}>
                {scoreStyle.label}
              </span>
            </div>
            <div className="mt-0.5 font-mono text-[10px] text-[var(--text-muted)] tabular-nums">
              <span className="text-emerald-400">+{summary.totalAdditions}</span>{' '}
              <span className="text-rose-400">-{summary.totalDeletions}</span>
            </div>
          </div>
        </div>

        <div className="hidden h-7 w-px bg-[var(--border-hairline)] md:block" />

        {/* Visual Compression Funnel Pill */}
        <div className="hidden items-center gap-1.5 rounded-full border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-3 py-1.5 text-[11px] md:flex">
          <Filter className="h-3 w-3 text-cyan-400" />
          <span className="font-mono font-semibold text-[var(--text-primary)] tabular-nums">
            {summary.totalFiles} files
          </span>
          <ArrowRight className="h-3 w-3 text-[var(--text-muted)]" />
          <span className="font-mono font-semibold text-violet-400 tabular-nums">
            {summary.logicalUnits} Angular Units
          </span>
          {summary.noiseFilesCollapsed > 0 && (
            <span className="ml-1 rounded-full bg-cyan-500/12 px-2 py-0.5 font-mono text-[10px] font-medium text-cyan-500 dark:text-cyan-300 tabular-nums">
              {summary.noiseFilesCollapsed} nhiễu đã thu gọn
            </span>
          )}
        </div>
      </div>

      {/* Right: 5 Primary Review Tabs */}
      <div className="flex flex-wrap items-center gap-1.5">
        {TABS.map((tab) => {
          const isActive = activeTab === tab.id;
          const count = tabCounts[tab.id];
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => onChangeTab(tab.id)}
              className={`group flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-all ${
                isActive
                  ? tab.activeClass
                  : 'border-transparent bg-transparent text-[var(--text-secondary)] hover:border-[var(--border-hairline)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
              }`}
            >
              {tab.icon}
              <span className="whitespace-nowrap">{tab.label}</span>
              <span
                className={`rounded-full px-1.5 py-0.2 font-mono text-[10px] font-semibold tabular-nums ${
                  isActive ? tab.badgeClass : 'bg-[var(--bg-surface-2)] text-[var(--text-muted)]'
                }`}
              >
                {count}
              </span>
              <kbd className="hidden rounded border border-[var(--border-hairline)] px-1 font-mono text-[9px] text-[var(--text-muted)] xl:inline">
                {tab.hotkey}
              </kbd>
            </button>
          );
        })}
      </div>
    </div>
  );
};
