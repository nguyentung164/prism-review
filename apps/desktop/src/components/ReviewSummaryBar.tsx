import React, { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  CheckCheck,
  ChevronDown,
  ChevronRight,
  Coins,
  Copy,
  Cpu,
  GitFork,
  Layers,
  Map as MapIcon,
  Maximize2,
  Minimize2,
  PanelLeft,
  PanelRight,
  Radar,
  RotateCw,
  Sparkles,
  Unplug,
  Wand2,
  X,
  XCircle
} from 'lucide-react';
import type { ReviewRun } from '@prism/shared';
import {
  formatCompactDiffStat,
  formatCompactTokens,
  formatUsd,
  formatVnd,
  healthScoreColor,
  REVIEW_TABS,
  type ReviewFilterTab
} from '../utils/format';
import type { VerificationStudioTab } from './VerificationStudioModal';
import {
  AnimatedNumber,
  MotionAccordion,
  SlidingTabIndicator
} from './motion/PrismMotion';

const PRIORITY_STRIP_COLLAPSED_KEY = 'prism-priority-strip-collapsed';

function loadPriorityStripCollapsed(): boolean {
  try {
    const stored = localStorage.getItem(PRIORITY_STRIP_COLLAPSED_KEY);
    if (stored === '0' || stored === 'false') return false;
    if (stored === '1' || stored === 'true') return true;
  } catch {
    // ignore storage errors
  }
  // Default collapsed into compact badge on main summary bar to maximize code viewport height
  return true;
}

interface ReviewSummaryBarProps {
  run: ReviewRun;
  activeTab: ReviewFilterTab;
  onChangeTab: (tab: ReviewFilterTab) => void;
  totalTabCounts: Record<ReviewFilterTab, number>;
  pendingTabCounts: Record<ReviewFilterTab, number>;
  activeTabBulkCount?: number;
  pendingAstCritHighCount: number;
  reviewedCount: number;
  totalReviewableUnits: number;
  resolvedFindingsCount: number;
  totalFindingsCount: number;
  onOpenBriefing: () => void;
  onAcceptAllAstHigh: () => void;
  onAcceptTabPending: (tab: ReviewFilterTab) => void;
  onDismissTabPending: (tab: ReviewFilterTab) => void;
  batchBusy: boolean;
  zenMode?: boolean;
  onToggleZenMode?: () => void;
  showSidebar?: boolean;
  onToggleSidebar?: () => void;
  showInspector?: boolean;
  onToggleInspector?: () => void;
  inspectorAlertCount?: number;
  acceptedCount?: number;
  onOpenArchitectureGraph?: () => void;
  onOpenVerificationStudio?: (tab?: VerificationStudioTab) => void;
  externalBlastCount?: number;
  circularCount?: number;
  brokenSelectorCount?: number;
  usdToVndRate?: number;
  onOpenAiBudget?: () => void;
  onOpenWalkthrough?: () => void;
  onOpenCrossExam?: () => void;
  onOpenPrHealer?: () => void;
}

const SHORT_TAB_LABELS: Record<ReviewFilterTab, string> = {
  all: 'Tất cả',
  duplicate: 'Trùng',
  'structure-drift': 'Lệch',
  ast: 'AST',
  'ai-security': 'AI'
};

function quantizeSummaryBarWidth(w: number): number {
  if (w <= 0) return 1440;
  if (w < 820) return 760;
  if (w < 960) return 890;
  if (w < 1140) return 1050;
  if (w < 1260) return 1200;
  if (w < 1380) return 1320;
  if (w < 1520) return 1440;
  return 1600;
}

const TAB_VISUALS: Record<
  ReviewFilterTab,
  { icon: React.ReactNode; activeTextClass: string; pillBgClass: string; badgeClass: string }
> = {
  all: {
    icon: <Layers className="relative z-10 h-3.5 w-3.5" />,
    activeTextClass: 'text-[var(--text-primary)]',
    pillBgClass: 'rounded-lg bg-[var(--bg-surface)] shadow-sm',
    badgeClass: 'bg-[var(--bg-surface-2)] text-[var(--text-secondary)]'
  },
  duplicate: {
    icon: <Copy className="relative z-10 h-3.5 w-3.5 text-amber-700 dark:text-amber-300" />,
    activeTextClass: 'text-amber-700 dark:text-amber-300',
    pillBgClass: 'rounded-lg bg-amber-500/16',
    badgeClass: 'bg-amber-500/20 text-amber-700 dark:text-amber-300'
  },
  'structure-drift': {
    icon: <GitFork className="relative z-10 h-3.5 w-3.5 text-violet-700 dark:text-violet-300" />,
    activeTextClass: 'text-violet-700 dark:text-violet-300',
    pillBgClass: 'rounded-lg bg-violet-500/16',
    badgeClass: 'bg-violet-500/20 text-violet-700 dark:text-violet-300'
  },
  ast: {
    icon: <Cpu className="relative z-10 h-3.5 w-3.5 text-emerald-700 dark:text-emerald-300" />,
    activeTextClass: 'text-emerald-700 dark:text-emerald-300',
    pillBgClass: 'rounded-lg bg-emerald-500/16',
    badgeClass: 'bg-emerald-500/20 text-emerald-700 dark:text-emerald-300'
  },
  'ai-security': {
    icon: <Sparkles className="relative z-10 h-3.5 w-3.5 text-orange-700 dark:text-orange-300" />,
    activeTextClass: 'text-orange-700 dark:text-orange-300',
    pillBgClass: 'rounded-lg bg-orange-500/16',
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
    activeTabBulkCount,
    pendingAstCritHighCount,
    reviewedCount,
    totalReviewableUnits,
    resolvedFindingsCount,
    totalFindingsCount,
    onOpenBriefing,
    onAcceptAllAstHigh,
    onAcceptTabPending,
    onDismissTabPending,
    batchBusy,
    zenMode = false,
    onToggleZenMode,
    showSidebar = true,
    onToggleSidebar,
    showInspector = true,
    onToggleInspector,
    inspectorAlertCount = 0,
    acceptedCount = 0,
    onOpenArchitectureGraph,
    onOpenVerificationStudio,
    externalBlastCount = 0,
    circularCount = 0,
    brokenSelectorCount = 0,
    usdToVndRate = 25_500,
    onOpenAiBudget,
    onOpenWalkthrough,
    onOpenPrHealer
  }) => {
    const [priorityCollapsed, setPriorityCollapsed] = useState<boolean>(() =>
      loadPriorityStripCollapsed()
    );
    const barRef = useRef<HTMLDivElement | null>(null);
    const [barWidth, setBarWidth] = useState<number>(() =>
      quantizeSummaryBarWidth(typeof window !== 'undefined' ? window.innerWidth : 1440)
    );

    useEffect(() => {
      const el = barRef.current;
      if (!el || typeof ResizeObserver === 'undefined') return;
      const sync = (w: number) => {
        const tier = quantizeSummaryBarWidth(w);
        setBarWidth((prev) => (prev === tier ? prev : tier));
      };
      sync(el.clientWidth || window.innerWidth);
      const ro = new ResizeObserver((entries) => {
        const w = entries[0]?.contentRect?.width;
        if (typeof w === 'number' && w > 0) sync(w);
      });
      ro.observe(el);
      return () => ro.disconnect();
    }, []);

    const showFullTabLabels = barWidth >= 1260;
    const showShortTabLabels = barWidth >= 960;
    const showBriefingPill = barWidth >= 820;
    const showBriefingUnitWord = barWidth >= 1200;
    const showProgressPill = barWidth >= 1300;
    const showAiCostPill = barWidth >= 1380;
    const showDeltaPill = barWidth >= 1400;
    const showPriorityWord = barWidth >= 1260;
    const showScoreDetail = barWidth >= 1520;
    const showBulkFullLabel = barWidth >= 1320;
    const showBulkCompactLabel = barWidth >= 820;

    const handleSetPriorityCollapsed = (next: boolean) => {
      setPriorityCollapsed(next);
      try {
        localStorage.setItem(PRIORITY_STRIP_COLLAPSED_KEY, next ? '1' : '0');
      } catch {
        // ignore storage errors
      }
    };

    const { summary, deltaSummary } = run;
    const score = Math.max(0, Math.min(100, Math.round(summary.healthScore)));
    const scoreStyle = healthScoreColor(score);
    const r = 12;
    const circumference = 2 * Math.PI * r;
    const dashOffset = circumference * (1 - score / 100);

    const reviewPercent =
      totalReviewableUnits <= 0
        ? 0
        : reviewedCount >= totalReviewableUnits
          ? 100
          : reviewedCount <= 0
            ? 0
            : Math.max(
                1,
                Math.min(99, Math.round((reviewedCount / totalReviewableUnits) * 100))
              );
    const findingTriageText =
      totalFindingsCount > 0
        ? ` · Đã xử lý ${resolvedFindingsCount}/${totalFindingsCount} lỗi`
        : ' · 0 lỗi cần xử lý';

    const activeTabMeta = REVIEW_TABS.find((t) => t.id === activeTab);
    const activeTabPending = activeTabBulkCount ?? (pendingTabCounts[activeTab] ?? 0);

    const healthTooltip = [
      `Điểm sức khỏe PR: ${score}/100 (${scoreStyle.label})`,
      `+${summary.totalAdditions} / -${summary.totalDeletions} dòng`,
      deltaSummary
        ? `So với phiên trước: ✓ Sửa ${deltaSummary.fixed}, Còn ${deltaSummary.persisted}, +${deltaSummary.added} mới${
            deltaSummary.carriedOverDismissed > 0
              ? `, Tự giữ ${deltaSummary.carriedOverDismissed} mục đã bỏ qua`
              : ''
          }`
        : null
    ]
      .filter(Boolean)
      .join(' · ');

    const briefingTooltip = `Xem Bản đồ PR (tổng quan 10 giây) — ${summary.totalFiles} file → ${totalReviewableUnits} nhóm${
      summary.noiseFilesCollapsed > 0
        ? ` · đã gom ${summary.noiseFilesCollapsed} file nhiễu`
        : ''
    }`;

    const aiUsage = run.aiUsage;
    const aiTotalTokens = (aiUsage?.inputTokens ?? 0) + (aiUsage?.outputTokens ?? 0);
    const hasAiActivity = Boolean(
      aiUsage && (aiTotalTokens > 0 || aiUsage.cachedUnits > 0 || aiUsage.budgetNotice)
    );

    const slopScore = run.slopRadar?.overallSlopScore ?? 0;
    const showSlopChip = Boolean(run.slopRadar && slopScore >= 25 && onOpenWalkthrough);
    const contractDriftCount = run.fullstackReport?.contractDriftCount ?? 0;
    const showContractDriftChip = Boolean(contractDriftCount > 0 && onOpenArchitectureGraph);
    const pendingCriticalCount = run.findings.filter(
      (f) => !f.shadow && f.decision === 'pending' && f.severity === 'critical'
    ).length;

    const showPrHealerChip = Boolean(pendingCriticalCount > 0 && onOpenPrHealer);

    const priorityItemCount =
      (externalBlastCount > 0 ? 1 : 0) +
      (brokenSelectorCount > 0 ? 1 : 0) +
      (circularCount > 0 ? 1 : 0) +
      (showSlopChip ? 1 : 0) +
      (showContractDriftChip ? 1 : 0) +
      (aiUsage?.budgetNotice && onOpenAiBudget ? 1 : 0) +
      (showPrHealerChip ? 1 : 0);

    const hasSeverePriority =
      externalBlastCount > 0 || circularCount > 0 || showContractDriftChip || showPrHealerChip;

    const showPriorityStrip = !zenMode && !priorityCollapsed && priorityItemCount > 0;

    return (
      <div className="flex shrink-0 flex-col">
        {/* Main 40px Responsive Executive Triage Summary Bar (zero horizontal clipping down to 720px) */}
        <div
          ref={barRef}
          className="flex h-10 shrink-0 flex-nowrap items-center justify-between gap-1.5 overflow-hidden bg-[var(--bg-elevated)] px-2.5 2xl:gap-2 2xl:px-3"
        >
          {/* Left: Sidebar Toggle + Health Score Gauge + Compact Briefing Pill + Progress + AI Spend + Delta */}
          <div className="flex min-w-0 shrink-0 items-center gap-1.5 2xl:gap-2">
            {onToggleSidebar && (
              <button
                type="button"
                onClick={onToggleSidebar}
                aria-pressed={showSidebar}
                aria-label={showSidebar ? 'Ẩn Sidebar danh sách nhóm' : 'Mở Sidebar danh sách nhóm'}
                title={showSidebar ? 'Ẩn Sidebar trái (Phím [)' : 'Mở Sidebar trái (Phím [)'}
                className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-lg transition-colors ${
                  showSidebar
                    ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs hover:bg-[var(--bg-surface-2)]'
                    : 'bg-[var(--bg-surface)]/55 text-[var(--text-muted)] hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)]'
                }`}
              >
                <PanelLeft className="h-3.5 w-3.5" />
              </button>
            )}

            {/* 30px Health Score Gauge */}
            <div className="flex items-center gap-2" title={healthTooltip}>
              <div className="relative flex h-[30px] w-[30px] shrink-0 items-center justify-center">
                <svg className="h-[30px] w-[30px] -rotate-90" viewBox="0 0 30 30">
                  <circle
                    cx="15"
                    cy="15"
                    r={r}
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="3"
                    className="text-[var(--bg-surface-2)]"
                  />
                  <circle
                    cx="15"
                    cy="15"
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
                <span className="absolute font-mono text-[10.5px] font-bold tabular-nums text-[var(--text-primary)]">
                  <AnimatedNumber value={score} durationMs={420} />
                </span>
              </div>
              {showScoreDetail && (
                <div className="leading-tight">
                  <div className={`text-[10px] font-semibold ${scoreStyle.text}`}>
                    {scoreStyle.label}
                  </div>
                  <div className="font-mono text-[10px] text-[var(--text-muted)] tabular-nums">
                    <span className="text-emerald-700 dark:text-emerald-400">
                      +{formatCompactDiffStat(summary.totalAdditions)}
                    </span>{' '}
                    <span className="text-rose-700 dark:text-rose-400">
                      -{formatCompactDiffStat(summary.totalDeletions)}
                    </span>
                  </div>
                </div>
              )}
            </div>

            {/* Compact Clickable Briefing Pill -> Opens Bản đồ PR (PrBriefingModal) */}
            {showBriefingPill && (
              <button
                type="button"
                onClick={onOpenBriefing}
                className="flex shrink-0 items-center gap-1 rounded-full bg-[var(--bg-surface)] px-2 py-1 text-[10.5px] transition-colors hover:bg-[var(--bg-surface-2)] 2xl:px-2.5"
                title={briefingTooltip}
              >
                <MapIcon className="h-3 w-3 shrink-0 text-cyan-700 dark:text-cyan-300" />
                <span className="whitespace-nowrap font-mono font-semibold text-[var(--text-primary)] tabular-nums">
                  {summary.totalFiles}
                </span>
                <span className="text-[var(--text-muted)]">→</span>
                <span className="whitespace-nowrap font-mono font-semibold text-violet-700 tabular-nums dark:text-violet-300">
                  {totalReviewableUnits}
                </span>
                {showBriefingUnitWord && (
                  <span className="whitespace-nowrap font-sans text-[11px] font-medium text-violet-700/90 dark:text-violet-300/90">
                    nhóm
                  </span>
                )}
              </button>
            )}

            {/* Compact Live Review Progress Pill */}
            {showProgressPill && (
              <div
                className="flex shrink-0 items-center gap-1.5 rounded-full bg-[var(--bg-surface)] px-2 py-1 text-[10.5px] 2xl:px-2.5"
                title={`Đã đánh dấu xem ${reviewedCount}/${totalReviewableUnits} nhóm (${reviewPercent}%)${findingTriageText}`}
              >
                <span className="whitespace-nowrap font-mono font-medium text-[var(--text-secondary)] tabular-nums">
                  {reviewedCount}/{totalReviewableUnits}
                </span>
                <span className="text-[var(--text-muted)]">·</span>
                <div className="flex items-center gap-1.5">
                  <div className="h-1.5 w-8 overflow-hidden rounded-full bg-[var(--bg-surface-2)] 2xl:w-10">
                    <div
                      className="h-full rounded-full bg-emerald-500 transition-all duration-300"
                      style={{ width: `${reviewPercent}%` }}
                    />
                  </div>
                  <span
                    className={`whitespace-nowrap font-mono font-semibold tabular-nums ${
                      reviewPercent > 0
                        ? 'text-emerald-700 dark:text-emerald-300'
                        : 'text-[var(--text-muted)]'
                    }`}
                  >
                    {reviewPercent}%
                  </span>
                </div>
              </div>
            )}

            {/* Compact Clickable AI Token & Cost Pill -> Opens Quản lý Hạn mức AI */}
            {onOpenAiBudget && hasAiActivity && showAiCostPill && (
              <button
                type="button"
                onClick={onOpenAiBudget}
                title={
                  hasAiActivity && aiUsage
                    ? `Phiên này đã dùng ${formatCompactTokens(aiTotalTokens)} tok (In ${formatCompactTokens(aiUsage.inputTokens)} / Out ${formatCompactTokens(aiUsage.outputTokens)}) · Quy đổi ${formatUsd(aiUsage.costUsd)} (≈ ${formatVnd(aiUsage.costUsd * usdToVndRate)})${
                        aiUsage.savedInputTokens > 0
                          ? ` · Đã tiết kiệm ${formatCompactTokens(aiUsage.savedInputTokens)} tok (${formatUsd(aiUsage.savedCostUsd)})`
                          : ''
                      }${aiUsage.budgetNotice ? ` · ${aiUsage.budgetNotice}` : ''} — Bấm để mở Quản lý Hạn mức AI`
                    : 'Chạy AST Only cục bộ — 0 token, $0.00. Bấm để mở Quản lý Hạn mức AI'
                }
                className={`flex shrink-0 items-center gap-1 rounded-full px-2 py-1 font-mono text-[10.5px] font-medium tabular-nums transition-colors 2xl:px-2.5 ${
                  aiUsage?.budgetNotice
                    ? 'bg-amber-500/16 text-amber-800 hover:bg-amber-500/24 dark:text-amber-300'
                    : hasAiActivity
                      ? 'bg-violet-500/12 text-violet-700 hover:bg-violet-500/20 dark:text-violet-300'
                      : 'bg-[var(--bg-surface)] text-[var(--text-muted)] hover:bg-[var(--bg-surface-2)] hover:text-[var(--text-primary)]'
                }`}
              >
                <Coins className="h-3 w-3 shrink-0" />
                {hasAiActivity && aiUsage ? (
                  aiTotalTokens === 0 && aiUsage.cachedUnits > 0 ? (
                    <span className="whitespace-nowrap">
                      Cache {aiUsage.cachedUnits}u · $0.00
                    </span>
                  ) : (
                    <span className="whitespace-nowrap">
                      {formatCompactTokens(aiTotalTokens)} · {formatUsd(aiUsage.costUsd)}
                    </span>
                  )
                ) : (
                  <span className="whitespace-nowrap">0 tok · $0</span>
                )}
              </button>
            )}

            {/* Collapsible Priority Alert Toggle Pill (remembers open/collapsed state across runs) */}
            {!zenMode && priorityItemCount > 0 && (
              <button
                type="button"
                aria-expanded={!priorityCollapsed}
                onClick={() => handleSetPriorityCollapsed(!priorityCollapsed)}
                title={
                  priorityCollapsed
                    ? `Mở dải Ưu tiên trước (${priorityItemCount} cảnh báo quan trọng)`
                    : 'Thu gọn dải Ưu tiên trước để tăng diện tích xem code'
                }
                className={`inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-1 text-[10.5px] font-semibold transition-colors ${
                  hasSeverePriority
                    ? 'bg-rose-500/14 text-rose-700 hover:bg-rose-500/22 dark:bg-rose-500/18 dark:text-rose-300'
                    : 'bg-amber-500/14 text-amber-800 hover:bg-amber-500/22 dark:bg-amber-500/18 dark:text-amber-300'
                }`}
              >
                <AlertTriangle className="h-3 w-3 shrink-0" />
                {showPriorityWord && <span className="whitespace-nowrap">Ưu tiên</span>}
                <span className="font-mono text-[10px] tabular-nums">({priorityItemCount})</span>
                <ChevronDown
                  className={`h-3 w-3 shrink-0 transition-transform ${
                    priorityCollapsed ? '' : 'rotate-180'
                  }`}
                />
              </button>
            )}

            {/* Incremental Re-Review Delta Pill */}
            {deltaSummary && showDeltaPill && (
              <div
                className="flex shrink-0 items-center gap-1 rounded-full bg-emerald-500/12 px-2 py-1 font-mono text-[10px] font-medium tabular-nums 2xl:px-2.5"
                title={`So sánh với phiên trước: Đã sửa ${deltaSummary.fixed}, Còn lại ${deltaSummary.persisted}, Mới thêm ${deltaSummary.added}${
                  deltaSummary.carriedOverDismissed > 0
                    ? `, Tự giữ ${deltaSummary.carriedOverDismissed} mục đã bỏ qua`
                    : ''
                }`}
              >
                <span className="text-emerald-700 dark:text-emerald-300">
                  ✓{deltaSummary.fixed}
                </span>
                <span className="text-[var(--text-muted)]">·</span>
                <span className="text-[var(--text-secondary)]">
                  {deltaSummary.persisted}
                </span>
                <span className="text-[var(--text-muted)]">·</span>
                <span className="text-amber-700 dark:text-amber-300">
                  +{deltaSummary.added}
                </span>
              </div>
            )}
          </div>

          {/* Right: 5 Responsive Filter Tabs + Unified Bulk Accept + Zen + Inspector Toggle */}
          <div
            data-tour="summary-tabs"
            className="flex shrink-0 flex-nowrap items-center gap-0.5 2xl:gap-1"
          >
            {REVIEW_TABS.map((tab) => {
              const visuals = TAB_VISUALS[tab.id];
              const isActive = activeTab === tab.id;
              const total = totalTabCounts[tab.id];
              const pending = pendingTabCounts[tab.id];
              const drained = total > 0 && pending === 0;
              const tabText = showFullTabLabels
                ? tab.label
                : showShortTabLabels || isActive
                  ? SHORT_TAB_LABELS[tab.id]
                  : null;

              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => onChangeTab(tab.id)}
                  title={`${tab.label} (Phím ${tab.hotkey}) — ${tab.tooltip} · ${pending} chờ / ${total} tổng`}
                  className={`group relative flex shrink-0 items-center gap-1 rounded-lg px-1.5 py-1 text-[11px] font-medium transition-colors 2xl:gap-1.5 2xl:px-2 2xl:text-[11.5px] ${
                    isActive
                      ? visuals.activeTextClass
                      : 'bg-transparent text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  {isActive && (
                    <SlidingTabIndicator
                      layoutId="cockpit-filter-tab"
                      className={visuals.pillBgClass}
                    />
                  )}
                  {visuals.icon}
                  {tabText && <span className="relative z-10 whitespace-nowrap">{tabText}</span>}
                  {drained ? (
                    <span className="relative z-10 inline-flex h-4 min-w-[18px] items-center justify-center rounded-full bg-emerald-500/15 px-1 text-[10px] font-bold text-emerald-700 dark:text-emerald-300">
                      <Check className="h-2.5 w-2.5 stroke-[3]" />
                    </span>
                  ) : (
                    <span
                      className={`relative z-10 rounded-full px-1.5 py-0 font-mono text-[10px] font-semibold tabular-nums ${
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
                className="ml-0.5 inline-flex shrink-0 items-center gap-1 rounded-lg bg-emerald-500/14 px-2 py-1 text-[11px] font-semibold text-emerald-700 transition-colors hover:bg-emerald-500/22 disabled:opacity-50 dark:text-emerald-300 2xl:ml-1 2xl:px-2.5"
              >
                <CheckCheck className="h-3.5 w-3.5 shrink-0" />
                <span className="whitespace-nowrap">
                  {showBulkFullLabel ? (
                    <>
                      Chốt AST{showScoreDetail ? ' Crit/High' : ''} ({pendingAstCritHighCount})
                    </>
                  ) : showBulkCompactLabel ? (
                    <>AST ({pendingAstCritHighCount})</>
                  ) : (
                    <>({pendingAstCritHighCount})</>
                  )}
                </span>
              </button>
            )}

            {activeTab !== 'all' && activeTabPending > 0 && activeTabMeta && (
              <div className="ml-0.5 inline-flex shrink-0 items-center gap-0.5 2xl:ml-1 2xl:gap-1">
                <button
                  type="button"
                  disabled={batchBusy}
                  onClick={() => onAcceptTabPending(activeTab)}
                  aria-label={`Chốt toàn bộ ${activeTabPending} lỗi trong tab ${activeTabMeta.shortBulkLabel}`}
                  title={`Chốt nhanh toàn bộ ${activeTabPending} lỗi đang chờ trong tab ${activeTabMeta.shortBulkLabel}`}
                  className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-emerald-500/14 px-2 py-1 text-[11px] font-semibold text-emerald-700 transition-colors hover:bg-emerald-500/22 disabled:opacity-50 dark:text-emerald-300 2xl:px-2.5"
                >
                  <CheckCheck className="h-3.5 w-3.5 shrink-0" />
                  <span className="whitespace-nowrap">
                    {showBulkFullLabel
                      ? `Chốt hết (${activeTabPending})`
                      : showBulkCompactLabel
                        ? `Chốt (${activeTabPending})`
                        : `(${activeTabPending})`}
                  </span>
                </button>
                <button
                  type="button"
                  disabled={batchBusy}
                  onClick={() => onDismissTabPending(activeTab)}
                  aria-label={`Bỏ qua toàn bộ ${activeTabPending} lỗi trong tab ${activeTabMeta.shortBulkLabel}`}
                  title={`Bỏ qua toàn bộ ${activeTabPending} lỗi đang chờ trong tab ${activeTabMeta.shortBulkLabel} (có thể Hoàn tác)`}
                  className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-[var(--bg-surface-2)] px-2 py-1 text-[11px] font-semibold text-[var(--text-secondary)] transition-colors hover:bg-rose-500/14 hover:text-rose-700 disabled:opacity-50 dark:hover:text-rose-300 2xl:px-2.5"
                >
                  <XCircle className="h-3.5 w-3.5 shrink-0" />
                  {showBulkFullLabel ? (
                    <span className="whitespace-nowrap">Bỏ qua hết</span>
                  ) : showBulkCompactLabel ? (
                    <span className="whitespace-nowrap">Bỏ qua</span>
                  ) : null}
                </button>
              </div>
            )}

            {onToggleZenMode && (
              <button
                type="button"
                onClick={onToggleZenMode}
                aria-pressed={zenMode}
                aria-label={zenMode ? 'Thoát chế độ tập trung Zen' : 'Chế độ tập trung Zen'}
                title={
                  zenMode
                    ? 'Thoát chế độ tập trung Zen (phím Z)'
                    : 'Chế độ tập trung Zen (phím Z)'
                }
                className={`ml-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg transition-colors ${
                  zenMode
                    ? 'bg-violet-500/16 text-violet-700 hover:bg-violet-500/24 dark:text-violet-300'
                    : 'text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                }`}
              >
                {zenMode ? (
                  <Minimize2 className="h-3.5 w-3.5" />
                ) : (
                  <Maximize2 className="h-3.5 w-3.5" />
                )}
              </button>
            )}

            {onToggleInspector && (
              <button
                type="button"
                onClick={onToggleInspector}
                aria-pressed={showInspector}
                aria-label={showInspector ? 'Ẩn Inspector chi tiết' : 'Mở Inspector chi tiết'}
                title={
                  showInspector
                    ? 'Ẩn Inspector phải (Phím ])'
                    : inspectorAlertCount > 0
                      ? `Mở Inspector phải (${inspectorAlertCount} cảnh báo Critical/vỡ build · Phím ])`
                      : acceptedCount > 0
                        ? `Mở Inspector phải (${acceptedCount} nhận xét đã chốt · Phím ])`
                        : 'Mở Inspector phải (Phím ])'
                }
                className={`relative flex h-7 w-7 shrink-0 items-center justify-center rounded-lg transition-colors ${
                  showInspector
                    ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs hover:bg-[var(--bg-surface-2)]'
                    : 'bg-[var(--bg-surface)]/55 text-[var(--text-muted)] hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)]'
                }`}
              >
                <PanelRight className="h-3.5 w-3.5" />
                {!showInspector && inspectorAlertCount > 0 && (
                  <span
                    aria-hidden="true"
                    className="absolute right-1 top-1 h-1.5 w-1.5 rounded-full bg-rose-500 ring-2 ring-[var(--bg-elevated)]"
                  />
                )}
                {!showInspector && inspectorAlertCount === 0 && acceptedCount > 0 && (
                  <span
                    aria-hidden="true"
                    className="absolute right-1 top-1 h-1.5 w-1.5 rounded-full bg-emerald-500 ring-2 ring-[var(--bg-elevated)]"
                  />
                )}
              </button>
            )}
          </div>
        </div>

        {/* Smart 1-Line Guided Priority Strip (Hidden in Zen Mode or once dismissed for this run) */}
        <MotionAccordion isOpen={showPriorityStrip}>
          <div className="flex h-8 shrink-0 items-center justify-between gap-2 bg-[var(--bg-surface)]/75 px-3.5">
            <div className="flex min-w-0 items-center gap-2 overflow-x-auto">
              <span className="inline-flex shrink-0 items-center gap-1 text-[11px] font-semibold text-[var(--text-secondary)]">
                <Sparkles className="h-3 w-3 shrink-0 text-violet-700 dark:text-violet-300" />
                <span className="whitespace-nowrap">Ưu tiên trước:</span>
              </span>

              {externalBlastCount > 0 && (
                <button
                  type="button"
                  onClick={() => onOpenArchitectureGraph?.()}
                  title="Mở Sơ đồ Kiến trúc & Blast Radius để xem các file ngoài PR bị ảnh hưởng"
                  className="group inline-flex h-5.5 shrink-0 items-center gap-1 rounded-full bg-rose-500/13 px-2.5 text-[11px] font-medium text-rose-700 transition-colors hover:bg-rose-500/20 dark:bg-rose-500/16 dark:text-rose-300 dark:hover:bg-rose-500/24"
                >
                  <AlertTriangle className="h-3 w-3 shrink-0" />
                  <span className="whitespace-nowrap tabular-nums">
                    {externalBlastCount} file ngoài PR bị ảnh hưởng
                  </span>
                  <ChevronRight className="h-3 w-3 shrink-0 opacity-60 transition-transform group-hover:translate-x-0.5" />
                </button>
              )}

              {brokenSelectorCount > 0 && (
                <button
                  type="button"
                  onClick={() => onOpenVerificationStudio?.('self-healing')}
                  title="Mở Tự chữa Selector (Autify) để xem & vá nhanh selector E2E bị gãy"
                  className="group inline-flex h-5.5 shrink-0 items-center gap-1 rounded-full bg-amber-500/14 px-2.5 text-[11px] font-medium text-amber-800 transition-colors hover:bg-amber-500/22 dark:bg-amber-500/16 dark:text-amber-300 dark:hover:bg-amber-500/24"
                >
                  <Sparkles className="h-3 w-3 shrink-0" />
                  <span className="whitespace-nowrap tabular-nums">
                    {brokenSelectorCount} selector E2E bị gãy
                  </span>
                  <ChevronRight className="h-3 w-3 shrink-0 opacity-60 transition-transform group-hover:translate-x-0.5" />
                </button>
              )}

              {circularCount > 0 && (
                <button
                  type="button"
                  onClick={() => onOpenArchitectureGraph?.()}
                  title="Mở Sơ đồ Kiến trúc để soi các vòng lặp phụ thuộc (Circular Dependency)"
                  className="group inline-flex h-5.5 shrink-0 items-center gap-1 rounded-full bg-rose-500/13 px-2.5 text-[11px] font-medium text-rose-700 transition-colors hover:bg-rose-500/20 dark:bg-rose-500/16 dark:text-rose-300 dark:hover:bg-rose-500/24"
                >
                  <RotateCw className="h-3 w-3 shrink-0" />
                  <span className="whitespace-nowrap tabular-nums">
                    {circularCount} vòng lặp Circular
                  </span>
                  <ChevronRight className="h-3 w-3 shrink-0 opacity-60 transition-transform group-hover:translate-x-0.5" />
                </button>
              )}

              {showContractDriftChip && (
                <button
                  type="button"
                  onClick={() => onOpenArchitectureGraph?.()}
                  title="Mở Sơ đồ Kiến trúc Archify để soi lệch API Contract giữa Frontend và Backend"
                  className="group inline-flex h-5.5 shrink-0 items-center gap-1 rounded-full bg-rose-500/13 px-2.5 text-[11px] font-medium text-rose-700 transition-colors hover:bg-rose-500/20 dark:bg-rose-500/16 dark:text-rose-300 dark:hover:bg-rose-500/24"
                >
                  <Unplug className="h-3 w-3 shrink-0" />
                  <span className="whitespace-nowrap tabular-nums">
                    {contractDriftCount} lệch Contract FE↔BE
                  </span>
                  <ChevronRight className="h-3 w-3 shrink-0 opacity-60 transition-transform group-hover:translate-x-0.5" />
                </button>
              )}

              {showSlopChip && run.slopRadar && (
                <button
                  type="button"
                  onClick={() => onOpenWalkthrough?.()}
                  title="Mở Trình chiếu PR 60s & AI Slop Radar để kiểm tra chi tiết dấu hiệu AI Slop"
                  className={`group inline-flex h-5.5 shrink-0 items-center gap-1 rounded-full px-2.5 text-[11px] font-medium transition-colors ${
                    slopScore >= 55
                      ? 'bg-violet-500/15 text-violet-800 hover:bg-violet-500/24 dark:bg-violet-500/18 dark:text-violet-300 dark:hover:bg-violet-500/28'
                      : 'bg-amber-500/14 text-amber-800 hover:bg-amber-500/22 dark:bg-amber-500/16 dark:text-amber-300 dark:hover:bg-amber-500/24'
                  }`}
                >
                  <Radar className="h-3 w-3 shrink-0" />
                  <span className="whitespace-nowrap font-mono tabular-nums">
                    AI Slop {run.slopRadar.overallSlopScore}/100
                  </span>
                  <ChevronRight className="h-3 w-3 shrink-0 opacity-60 transition-transform group-hover:translate-x-0.5" />
                </button>
              )}

              {aiUsage?.budgetNotice && onOpenAiBudget && (
                <button
                  type="button"
                  onClick={onOpenAiBudget}
                  title="Mở Quản lý Hạn mức AI để xem hoặc điều chỉnh ngưỡng"
                  className="group inline-flex h-5.5 shrink-0 items-center gap-1 rounded-full bg-amber-500/15 px-2.5 text-[11px] font-medium text-amber-800 transition-colors hover:bg-amber-500/24 dark:text-amber-300"
                >
                  <Coins className="h-3 w-3 shrink-0" />
                  <span className="max-w-[360px] truncate">{aiUsage.budgetNotice}</span>
                  <ChevronRight className="h-3 w-3 shrink-0 opacity-60 transition-transform group-hover:translate-x-0.5" />
                </button>
              )}
              {pendingCriticalCount > 0 && onOpenPrHealer && (
                <button
                  type="button"
                  onClick={onOpenPrHealer}
                  title={`Có ${pendingCriticalCount} lỗi Nghiêm trọng — mở Tự chữa PR (PR Healer) để sinh patch & chạy verify tự động`}
                  className="group inline-flex h-5.5 shrink-0 items-center gap-1 rounded-full bg-sky-500/14 px-2.5 text-[11px] font-medium text-sky-800 transition-colors hover:bg-sky-500/22 dark:bg-sky-500/16 dark:text-sky-300 dark:hover:bg-sky-500/24"
                >
                  <Wand2 className="h-3 w-3 shrink-0" />
                  <span className="whitespace-nowrap">
                    Tự chữa PR ({pendingCriticalCount} Critical)
                  </span>
                  <ChevronRight className="h-3 w-3 shrink-0 opacity-60 transition-transform group-hover:translate-x-0.5" />
                </button>
              )}
            </div>

            <button
              type="button"
              onClick={() => handleSetPriorityCollapsed(true)}
              title="Thu gọn dải Ưu tiên trước (bấm pill Ưu tiên trên thanh tóm tắt để mở lại)"
              aria-label="Thu gọn dải gợi ý ưu tiên"
              className="flex h-5 w-5 shrink-0 items-center justify-center rounded-md text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
        </MotionAccordion>
      </div>
    );
  }
);

ReviewSummaryBar.displayName = 'ReviewSummaryBar';
