import React, { useEffect, useId, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCheck,
  ChevronDown,
  ChevronRight,
  Coins,
  Map as MapIcon,
  Maximize2,
  Minimize2,
  PanelLeft,
  PanelRight,
  Radar,
  RotateCw,
  ScanLine,
  Sparkles,
  Unplug,
  Wand2,
  X,
  XCircle
} from 'lucide-react';
import type { FindingSeverity, ReviewRun } from '@prism/shared';
import {
  formatCategorySelectionLabel,
  formatCompactDiffStat,
  formatCompactTokens,
  formatUsd,
  formatVnd,
  healthScoreColor,
  SEVERITY_FILTER_ORDER,
  SEVERITY_META,
  type ReviewCategoryFilter
} from '../utils/format';
import type { VerificationStudioTab } from './VerificationStudioModal';
import { AnimatedNumber, MotionAccordion, MotionPopover } from './motion/PrismMotion';
import { StaticCoveragePanel } from './StaticCoveragePanel';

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
  selectedCategories: ReviewCategoryFilter[];
  selectedSeverities: FindingSeverity[];
  activeTabBulkCount?: number;
  pendingAstCritHighCount: number;
  reviewedCount: number;
  totalReviewableUnits: number;
  reviewQueueCount: number;
  hasPendingFindings: boolean;
  reviewQueueActive: boolean;
  onToggleReviewQueue: () => void;
  onOpenBriefing: () => void;
  onAcceptAllAstHigh: () => void;
  onAcceptTabPending: (categories: ReviewCategoryFilter[]) => void;
  onDismissTabPending: (categories: ReviewCategoryFilter[]) => void;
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
  onOpenPrHealer?: () => void;
}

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

export const ReviewSummaryBar: React.FC<ReviewSummaryBarProps> = React.memo(
  ({
    run,
    selectedCategories,
    selectedSeverities,
    activeTabBulkCount,
    pendingAstCritHighCount,
    reviewedCount,
    totalReviewableUnits,
    reviewQueueCount,
    hasPendingFindings,
    reviewQueueActive,
    onToggleReviewQueue,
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
    onOpenPrHealer
  }) => {
    const [priorityCollapsed, setPriorityCollapsed] = useState<boolean>(() =>
      loadPriorityStripCollapsed()
    );
    const barRef = useRef<HTMLDivElement | null>(null);
    const [barWidth, setBarWidth] = useState<number>(() =>
      quantizeSummaryBarWidth(typeof window !== 'undefined' ? window.innerWidth : 1440)
    );

    const [coverageOpen, setCoverageOpen] = useState(false);
    const coverageId = useId();
    const coverageButtonRef = useRef<HTMLButtonElement>(null);
    const coveragePanelRef = useRef<HTMLDivElement>(null);
    const coverage = !zenMode && run.staticCoverage?.languages.length ? run.staticCoverage : undefined;
    const hasCoverageGaps = coverage?.languages.some(({ level, incomplete }) => level === 'none' || incomplete);
    const coverageLabel = hasCoverageGaps ? 'Phạm vi kiểm tra tĩnh · Có file chưa kiểm tra đầy đủ' : 'Phạm vi kiểm tra tĩnh';
    const showCoverageLabel = barWidth >= 1380;

    useEffect(() => {
      if (!coverage || !coverageOpen) return;

      const dismissOutside = (event: Event) => {
        const target = event.target;
        if (!(target instanceof Node)) return;
        if (!coverageButtonRef.current?.contains(target) && !coveragePanelRef.current?.contains(target)) {
          setCoverageOpen(false);
        }
      };
      const onEscape = (event: KeyboardEvent) => {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        setCoverageOpen(false);
        coverageButtonRef.current?.focus();
      };

      document.addEventListener('pointerdown', dismissOutside);
      document.addEventListener('focusin', dismissOutside);
      document.addEventListener('keydown', onEscape, true);
      return () => {
        document.removeEventListener('pointerdown', dismissOutside);
        document.removeEventListener('focusin', dismissOutside);
        document.removeEventListener('keydown', onEscape, true);
      };
    }, [coverage, coverageOpen]);

    useEffect(() => {
      setCoverageOpen(false);
    }, [run.id, zenMode]);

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

    // With category tabs unified into Sidebar Filter, the summary bar has generous horizontal room
    const showBriefingPill = barWidth >= 760;
    const showFullQueueLabel = barWidth >= 1050;
    const showAiCostPill = barWidth >= 1050;
    const showDeltaPill = barWidth >= 1140;
    const showPriorityWord = barWidth >= 960;
    const showScoreDetail = barWidth >= 1200;
    const showBulkFullLabel = barWidth >= 1050;
    const showBulkCompactLabel = barWidth >= 760;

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

    const reviewCoverage = `Đã đánh dấu xem ${reviewedCount}/${totalReviewableUnits} nhóm`;
    const reviewQueueLabel = `Còn ${reviewQueueCount} nhóm cần xem`;

    const hasFindingFilter = selectedCategories.length > 0 || selectedSeverities.length > 0;
    const filteredPendingCount = activeTabBulkCount ?? 0;

    const filteredScopeParts: string[] = [];
    if (selectedCategories.length > 0) {
      filteredScopeParts.push(formatCategorySelectionLabel(selectedCategories));
    }
    if (selectedSeverities.length > 0) {
      const isCritHigh =
        selectedSeverities.length === 2 &&
        selectedSeverities.includes('critical') &&
        selectedSeverities.includes('high');
      filteredScopeParts.push(
        isCritHigh
          ? 'Crit/High'
          : SEVERITY_FILTER_ORDER.filter((s) => selectedSeverities.includes(s))
              .map((s) => SEVERITY_META[s].label)
              .join(', ')
      );
    }
    const filteredScopeLabel = filteredScopeParts.join(' · ') || 'bộ lọc hiện tại';

    const healthTooltip = [
      `Điểm sức khỏe PR: ${score}/100 (${scoreStyle.label})`,
      `+${summary.totalAdditions} / -${summary.totalDeletions} dòng`,
      deltaSummary
        ? `So với phiên trước: Đã sửa ${deltaSummary.fixed}, Còn ${deltaSummary.persisted}, +${deltaSummary.added} mới${
            deltaSummary.carriedOverDismissed > 0
              ? `, Tự giữ ${deltaSummary.carriedOverDismissed} mục đã bỏ qua`
              : ''
          }`
        : null
    ]
      .filter(Boolean)
      .join(' · ');

    const briefingTooltip = `Xem Tổng quan PR (Bản đồ PR) — ${summary.totalFiles} file → ${totalReviewableUnits} nhóm${
      summary.noiseFilesCollapsed > 0
        ? ` · đã gom ${summary.noiseFilesCollapsed} file nhiễu`
        : ''
    }`;

    const aiUsage = run.aiUsage;
    const aiTotalTokens = (aiUsage?.inputTokens ?? 0) + (aiUsage?.outputTokens ?? 0);
    const hasAiActivity = Boolean(
      aiUsage && (aiTotalTokens > 0 || aiUsage.cachedUnits > 0 || aiUsage.budgetNotice)
    );

    const hasMeaningfulDelta = Boolean(
      deltaSummary && (deltaSummary.fixed > 0 || deltaSummary.added > 0)
    );

    const pendingCriticalCount = run.findings.filter(
      (f) => !f.shadow && f.decision === 'pending' && f.severity === 'critical'
    ).length;

    const showPrHealerChip = Boolean(pendingCriticalCount > 0 && onOpenPrHealer);

    type PriorityTone = 'danger' | 'warn' | 'violet' | 'sky';
    interface PriorityAlertItem {
      id: string;
      barLabel: string;
      compactBarLabel: string;
      stripLabel: string;
      title: string;
      tone: PriorityTone;
      icon: React.ReactNode;
      onClick: () => void;
    }

    const priorityToneClasses: Record<PriorityTone, string> = {
      danger:
        'bg-rose-500/14 text-rose-700 hover:bg-rose-500/22 dark:bg-rose-500/18 dark:text-rose-300 dark:hover:bg-rose-500/26',
      warn: 'bg-amber-500/14 text-amber-800 hover:bg-amber-500/22 dark:bg-amber-500/18 dark:text-amber-300 dark:hover:bg-amber-500/26',
      violet:
        'bg-violet-500/15 text-violet-800 hover:bg-violet-500/24 dark:bg-violet-500/18 dark:text-violet-300 dark:hover:bg-violet-500/28',
      sky: 'bg-sky-500/14 text-sky-800 hover:bg-sky-500/22 dark:bg-sky-500/16 dark:text-sky-300 dark:hover:bg-sky-500/24'
    };

    const priorityItems: PriorityAlertItem[] = [];
    if (externalBlastCount > 0) {
      priorityItems.push({
        id: 'external-blast',
        barLabel: `${externalBlastCount} file ngoài PR bị ảnh hưởng`,
        compactBarLabel: `${externalBlastCount} file ngoài PR`,
        stripLabel: `${externalBlastCount} file ngoài PR bị ảnh hưởng`,
        title: 'Mở Sơ đồ Kiến trúc & Blast Radius để xem các file ngoài PR bị ảnh hưởng',
        tone: 'danger',
        icon: <AlertTriangle className="h-3 w-3 shrink-0" />,
        onClick: () => onOpenArchitectureGraph?.()
      });
    }
    if (circularCount > 0) {
      priorityItems.push({
        id: 'circular',
        barLabel: `${circularCount} vòng lặp Circular`,
        compactBarLabel: `${circularCount} Circular`,
        stripLabel: `${circularCount} vòng lặp Circular`,
        title: 'Mở Sơ đồ Kiến trúc để soi các vòng lặp phụ thuộc (Circular Dependency)',
        tone: 'danger',
        icon: <RotateCw className="h-3 w-3 shrink-0" />,
        onClick: () => onOpenArchitectureGraph?.()
      });
    }
    if (showPrHealerChip) {
      priorityItems.push({
        id: 'pr-healer',
        barLabel: `${pendingCriticalCount} lỗi Critical cần sửa`,
        compactBarLabel: `${pendingCriticalCount} Critical`,
        stripLabel: `Tự chữa PR (${pendingCriticalCount} Critical)`,
        title: `Có ${pendingCriticalCount} lỗi Nghiêm trọng — mở Tự chữa PR (PR Healer) để sinh patch & chạy verify tự động`,
        tone: 'sky',
        icon: <Wand2 className="h-3 w-3 shrink-0" />,
        onClick: () => onOpenPrHealer?.()
      });
    }
    if (brokenSelectorCount > 0) {
      priorityItems.push({
        id: 'broken-selector',
        barLabel: `${brokenSelectorCount} selector E2E bị gãy`,
        compactBarLabel: `${brokenSelectorCount} selector gãy`,
        stripLabel: `${brokenSelectorCount} selector E2E bị gãy`,
        title: 'Mở Tự chữa Selector (Autify) để xem & vá nhanh selector E2E bị gãy',
        tone: 'warn',
        icon: <Sparkles className="h-3 w-3 shrink-0" />,
        onClick: () => onOpenVerificationStudio?.('self-healing')
      });
    }
    if (aiUsage?.budgetNotice && onOpenAiBudget) {
      priorityItems.push({
        id: 'ai-budget',
        barLabel: aiUsage.budgetNotice,
        compactBarLabel: 'Hạn mức AI',
        stripLabel: aiUsage.budgetNotice,
        title: 'Mở Quản lý Hạn mức AI để xem hoặc điều chỉnh ngưỡng',
        tone: 'warn',
        icon: <Coins className="h-3 w-3 shrink-0" />,
        onClick: () => onOpenAiBudget()
      });
    }

    const priorityItemCount = priorityItems.length;
    const singlePriorityItem = priorityItemCount === 1 ? priorityItems[0] : null;
    const hasSeverePriority = priorityItems.some(
      (item) => item.tone === 'danger' || item.id === 'pr-healer'
    );

    const showPriorityStrip = !zenMode && !priorityCollapsed && priorityItemCount >= 2;

    return (
      <div className="relative z-40 flex shrink-0 flex-col">
        {!!run.astWarnings?.length && (
          <details className="max-h-32 overflow-auto bg-amber-500/10 px-3 py-1 text-xs text-amber-600">
            <summary className="cursor-pointer">Kiểm tra AST chưa đầy đủ · Xem cảnh báo</summary>
            {run.astWarnings.map(message => <div key={message}>{message}</div>)}
          </details>
        )}
        {/* Main 40px Responsive Executive Triage Summary Bar (zero horizontal clipping down to 720px) */}
        <div
          ref={barRef}
          className="flex h-10 shrink-0 flex-nowrap items-center justify-between gap-1.5 overflow-hidden bg-[var(--bg-elevated)] px-2.5 2xl:gap-2 2xl:px-3"
        >
          {/* Left: Sidebar Toggle + Health Gauge | Progress | Tổng quan Button | Priority Alert | Delta / AI Cost */}
          <div className="flex min-w-0 shrink-0 items-center gap-2 2xl:gap-2.5">
            {onToggleSidebar && (
              <button
                type="button"
                data-ui-guide="summary-sidebar-toggle"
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

            {/* Layer 1 (Passive): 30px Health Score Gauge */}
            <div
              data-ui-guide="summary-health-gauge"
              className="flex items-center gap-2"
              title={healthTooltip}
            >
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

            {!run.reviewCompletion &&
              (reviewQueueCount > 0 || hasPendingFindings || run.status === 'completed') && (
              <>
                <span aria-hidden="true" className="h-4 w-px shrink-0 bg-[var(--text-muted)]/20" />
                {reviewQueueCount > 0 ? (
                  <button
                    type="button"
                    data-ui-guide="summary-progress-pill"
                    aria-label={reviewQueueLabel}
                    aria-pressed={reviewQueueActive}
                    onClick={onToggleReviewQueue}
                    title={`${reviewQueueActive ? 'Hiển thị tất cả thay đổi' : 'Lọc danh sách nhóm cần xem'} · ${reviewCoverage}`}
                    className={`inline-flex h-7 shrink-0 items-center gap-1 rounded-lg px-2 text-[11px] font-semibold whitespace-nowrap tabular-nums transition-colors ${
                      reviewQueueActive
                        ? 'bg-amber-500/24 text-amber-900 dark:text-amber-200'
                        : 'bg-amber-500/10 text-amber-800 hover:bg-amber-500/20 dark:text-amber-300'
                    }`}
                  >
                    {showFullQueueLabel ? reviewQueueLabel : `${reviewQueueCount} cần xem`}
                    <ChevronRight aria-hidden="true" className="h-3 w-3" />
                  </button>
                ) : (
                  <span
                    data-ui-guide="summary-progress-pill"
                    title={reviewCoverage}
                    className={`inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-[11px] font-medium ${
                      hasPendingFindings ? 'text-amber-800 dark:text-amber-300' : 'text-emerald-700 dark:text-emerald-300'
                    }`}
                  >
                    {hasPendingFindings ? <AlertTriangle aria-hidden="true" className="h-3.5 w-3.5" /> : <CheckCheck aria-hidden="true" className="h-3.5 w-3.5" />}
                    {hasPendingFindings ? 'Còn phát hiện' : 'Đã xử lý hết'}
                  </span>
                )}
              </>
            )}

            {/* Layer 2 (Clickable Action): Distinct Surface Button -> Opens Tổng quan / Bản đồ PR */}
            {showBriefingPill && (
              <>
                <span aria-hidden="true" className="h-4 w-px shrink-0 bg-[var(--text-muted)]/20" />
                <button
                  type="button"
                  data-ui-guide="summary-briefing-pill"
                  onClick={onOpenBriefing}
                  className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-lg bg-[var(--bg-surface)] px-2.5 text-[11px] font-medium text-[var(--text-primary)] shadow-xs transition-colors hover:bg-[var(--bg-surface-2)]"
                  title={briefingTooltip}
                >
                  <MapIcon className="h-3.5 w-3.5 shrink-0 text-[var(--text-secondary)]" />
                  <span className="whitespace-nowrap">Tổng quan</span>
                </button>
              </>
            )}

            {/* Layer 3 (Semantic Alert): Direct 1-click alert if 1 item; collapsible dropdown if >= 2 */}
            {!zenMode && singlePriorityItem && (
              <button
                type="button"
                data-ui-guide="summary-priority-pill"
                onClick={singlePriorityItem.onClick}
                title={singlePriorityItem.title}
                className={`group inline-flex h-7 max-w-[240px] shrink-0 items-center gap-1.5 rounded-full px-2.5 text-[11px] font-semibold transition-colors ${priorityToneClasses[singlePriorityItem.tone]}`}
              >
                {singlePriorityItem.icon}
                <span className="truncate tabular-nums">
                  {showScoreDetail ? singlePriorityItem.barLabel : singlePriorityItem.compactBarLabel}
                </span>
                <ChevronRight className="h-3 w-3 shrink-0 opacity-70 transition-transform group-hover:translate-x-0.5" />
              </button>
            )}

            {!zenMode && priorityItemCount >= 2 && (
              <button
                type="button"
                data-ui-guide="summary-priority-pill"
                aria-expanded={!priorityCollapsed}
                onClick={() => handleSetPriorityCollapsed(!priorityCollapsed)}
                title={
                  priorityCollapsed
                    ? `Mở dải Ưu tiên trước (${priorityItemCount} cảnh báo quan trọng)`
                    : 'Thu gọn dải Ưu tiên trước để tăng diện tích xem code'
                }
                className={`inline-flex h-7 shrink-0 items-center gap-1 rounded-full px-2.5 text-[11px] font-semibold transition-colors ${
                  hasSeverePriority ? priorityToneClasses.danger : priorityToneClasses.warn
                }`}
              >
                <AlertTriangle className="h-3 w-3 shrink-0" />
                {showPriorityWord && <span className="whitespace-nowrap">Ưu tiên</span>}
                <span className="font-mono text-[10.5px] tabular-nums">({priorityItemCount})</span>
                <ChevronDown
                  className={`h-3 w-3 shrink-0 transition-transform ${
                    priorityCollapsed ? '' : 'rotate-180'
                  }`}
                />
              </button>
            )}

            {/* Incremental Re-Review Delta Badge (only shown when commits actually fixed or added findings) */}
            {hasMeaningfulDelta && deltaSummary && showDeltaPill && (
              <div
                data-ui-guide="summary-delta-pill"
                className={`flex h-7 shrink-0 items-center gap-1.5 rounded-full px-2.5 text-[10.5px] font-medium tabular-nums ${
                  deltaSummary.fixed > 0 && deltaSummary.added === 0
                    ? 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                    : deltaSummary.added > 0 && deltaSummary.fixed === 0
                      ? 'bg-amber-500/12 text-amber-800 dark:text-amber-300'
                      : 'bg-[var(--bg-surface)] text-[var(--text-secondary)]'
                }`}
                title={`So sánh với phiên trước: Đã sửa ${deltaSummary.fixed}, Còn lại ${deltaSummary.persisted}, Mới thêm ${deltaSummary.added}${
                  deltaSummary.carriedOverDismissed > 0
                    ? `, Tự giữ ${deltaSummary.carriedOverDismissed} mục đã bỏ qua`
                    : ''
                }`}
              >
                {deltaSummary.fixed > 0 && (
                  <span className="whitespace-nowrap font-semibold text-emerald-700 dark:text-emerald-300">
                    Đã sửa {deltaSummary.fixed}
                  </span>
                )}
                {deltaSummary.fixed > 0 && deltaSummary.added > 0 && (
                  <span className="text-[var(--text-muted)]">·</span>
                )}
                {deltaSummary.added > 0 && (
                  <span className="whitespace-nowrap font-semibold text-amber-700 dark:text-amber-300">
                    +{deltaSummary.added} mới
                  </span>
                )}
              </div>
            )}

            {/* Compact Clickable AI Token & Cost Pill -> Opens Quản lý Hạn mức AI */}
            {onOpenAiBudget && hasAiActivity && showAiCostPill && (
              <button
                type="button"
                data-ui-guide="summary-ai-cost-pill"
                onClick={onOpenAiBudget}
                title={
                  hasAiActivity && aiUsage
                    ? `Phiên này đã dùng ${formatCompactTokens(aiTotalTokens)} tok (In ${formatCompactTokens(aiUsage.inputTokens)} / Out ${formatCompactTokens(aiUsage.outputTokens)}) · Quy đổi ${formatUsd(aiUsage.costUsd)} (≈ ${formatVnd(aiUsage.costUsd * usdToVndRate)})${
                        aiUsage.savedInputTokens > 0
                          ? ` · Đã tiết kiệm ${formatCompactTokens(aiUsage.savedInputTokens)} tok (${formatUsd(aiUsage.savedCostUsd)})`
                          : ''
                      }${aiUsage.budgetNotice ? ` · ${aiUsage.budgetNotice}` : ''} — Bấm để mở Quản lý Hạn mức AI`
                    : 'Chạy Kiểm tra tĩnh cục bộ — 0 token, $0.00. Bấm để mở Quản lý Hạn mức AI'
                }
                className={`flex h-7 shrink-0 items-center gap-1 rounded-lg px-2 font-mono text-[10.5px] font-medium tabular-nums transition-colors ${
                  aiUsage?.budgetNotice
                    ? 'bg-amber-500/16 text-amber-800 hover:bg-amber-500/24 dark:text-amber-300'
                    : hasAiActivity
                      ? 'bg-[var(--bg-surface)] text-[var(--text-secondary)] shadow-xs hover:bg-[var(--bg-surface-2)] hover:text-[var(--text-primary)]'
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
          </div>

          {/* Right: Smart Bulk Actions (synced with unified Sidebar filter) + Zen + Inspector Toggle */}
          <div
            data-tour="summary-tabs"
            className="flex shrink-0 flex-nowrap items-center gap-1 2xl:gap-1.5"
          >
            {!hasFindingFilter && pendingAstCritHighCount > 0 && (
              <button
                type="button"
                data-ui-guide="summary-bulk-ast"
                disabled={batchBusy}
                onClick={onAcceptAllAstHigh}
                title={`Chấp nhận nhanh toàn bộ ${pendingAstCritHighCount} lỗi kiểm tra tĩnh mức Nghiêm trọng/Cao`}
                className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-emerald-500/14 px-2 py-1 text-[11px] font-semibold text-emerald-700 transition-colors hover:bg-emerald-500/22 disabled:opacity-50 dark:text-emerald-300 2xl:px-2.5"
              >
                <CheckCheck className="h-3.5 w-3.5 shrink-0" />
                <span className="whitespace-nowrap">
                  {showBulkFullLabel ? (
                    <>
                      Chấp nhận lỗi tĩnh{showScoreDetail ? ' Crit/High' : ''} ({pendingAstCritHighCount})
                    </>
                  ) : showBulkCompactLabel ? (
                    <>Lỗi tĩnh ({pendingAstCritHighCount})</>
                  ) : (
                    <>({pendingAstCritHighCount})</>
                  )}
                </span>
              </button>
            )}

            {hasFindingFilter && filteredPendingCount > 0 && (
              <div className="inline-flex shrink-0 items-center gap-1">
                <button
                  type="button"
                  data-ui-guide="summary-bulk-accept-tab"
                  disabled={batchBusy}
                  onClick={() => onAcceptTabPending(selectedCategories)}
                  aria-label={`Chấp nhận toàn bộ ${filteredPendingCount} lỗi đang chờ theo bộ lọc ${filteredScopeLabel}`}
                  title={`Chấp nhận nhanh toàn bộ ${filteredPendingCount} lỗi đang chờ (${filteredScopeLabel})`}
                  className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-emerald-500/14 px-2 py-1 text-[11px] font-semibold text-emerald-700 transition-colors hover:bg-emerald-500/22 disabled:opacity-50 dark:text-emerald-300 2xl:px-2.5"
                >
                  <CheckCheck className="h-3.5 w-3.5 shrink-0" />
                  <span className="whitespace-nowrap">
                    {showBulkFullLabel
                      ? `Chấp nhận hết (${filteredPendingCount})`
                      : showBulkCompactLabel
                        ? `Chấp nhận (${filteredPendingCount})`
                        : `(${filteredPendingCount})`}
                  </span>
                </button>
                <button
                  type="button"
                  data-ui-guide="summary-bulk-dismiss-tab"
                  disabled={batchBusy}
                  onClick={() => onDismissTabPending(selectedCategories)}
                  aria-label={`Bỏ qua toàn bộ ${filteredPendingCount} lỗi đang chờ theo bộ lọc ${filteredScopeLabel}`}
                  title={`Bỏ qua toàn bộ ${filteredPendingCount} lỗi đang chờ (${filteredScopeLabel} · có thể Hoàn tác)`}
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
                data-ui-guide="summary-zen-toggle"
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
                data-ui-guide="summary-inspector-toggle"
                onClick={onToggleInspector}
                aria-pressed={showInspector}
                aria-label={showInspector ? 'Ẩn Inspector chi tiết' : 'Mở Inspector chi tiết'}
                title={
                  showInspector
                    ? 'Ẩn Inspector phải (Phím ])'
                    : inspectorAlertCount > 0
                      ? `Mở Inspector phải (${inspectorAlertCount} cảnh báo Critical/vỡ build · Phím ])`
                      : acceptedCount > 0
                        ? `Mở Inspector phải (${acceptedCount} nhận xét đã chấp nhận · Phím ])`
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
            {coverage && (
              <button
                ref={coverageButtonRef}
                type="button"
                aria-label={coverageLabel}
                aria-expanded={coverageOpen}
                aria-controls={coverageOpen ? coverageId : undefined}
                title={coverageLabel}
                onClick={() => setCoverageOpen((open) => !open)}
                className={`relative inline-flex h-7 shrink-0 items-center justify-center gap-1.5 rounded-lg text-[11px] font-medium transition-colors focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-violet-500 ${
                  showCoverageLabel ? 'px-2' : 'w-7'
                } ${
                  coverageOpen
                    ? 'bg-violet-500/16 text-violet-700 dark:text-violet-300'
                    : hasCoverageGaps
                      ? 'bg-amber-500/12 text-amber-800 hover:bg-amber-500/20 dark:text-amber-300'
                      : 'bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:bg-[var(--bg-surface-2)] hover:text-[var(--text-primary)]'
                }`}
              >
                <ScanLine aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
                {showCoverageLabel && (
                  <>
                    <span className="whitespace-nowrap">Phạm vi kiểm tra</span>
                    <ChevronDown aria-hidden="true" className={`h-3 w-3 shrink-0 transition-transform ${coverageOpen ? 'rotate-180' : ''}`} />
                  </>
                )}
                {hasCoverageGaps && (
                  <span aria-hidden="true" className="absolute right-0.5 top-0.5 h-1.5 w-1.5 rounded-full bg-amber-500 ring-1 ring-[var(--bg-elevated)]" />
                )}
              </button>
            )}
          </div>
        </div>

        {coverage && (
          <MotionPopover
            open={coverageOpen}
            role="region"
            ariaLabel="Phạm vi kiểm tra tĩnh"
            className="prism-modal absolute right-2.5 top-full z-10 mt-1.5 w-[min(440px,calc(100vw-20px))] rounded-xl border border-black/8 dark:border-white/10"
          >
            <div
              ref={coveragePanelRef}
              id={coverageId}
              className="flex max-h-[min(26rem,calc(100vh-16rem))] flex-col overflow-hidden rounded-xl"
            >
              <StaticCoveragePanel coverage={coverage} />
            </div>
          </MotionPopover>
        )}

        {/* Smart 1-Line Guided Priority Strip (Only expanded when there are >= 2 priority alerts) */}
        <MotionAccordion isOpen={showPriorityStrip}>
          <div className="flex h-8 shrink-0 items-center justify-between gap-2 bg-[var(--bg-surface)]/75 px-3.5">
            <div className="flex min-w-0 items-center gap-2 overflow-x-auto">
              <span className="inline-flex shrink-0 items-center gap-1 text-[11px] font-semibold text-[var(--text-secondary)]">
                <Sparkles className="h-3 w-3 shrink-0 text-violet-700 dark:text-violet-300" />
                <span className="whitespace-nowrap">Ưu tiên trước:</span>
              </span>

              {priorityItems.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={item.onClick}
                  title={item.title}
                  className={`group inline-flex h-5.5 shrink-0 items-center gap-1 rounded-full px-2.5 text-[11px] font-medium transition-colors ${priorityToneClasses[item.tone]}`}
                >
                  {item.icon}
                  <span
                    className={
                      item.id === 'ai-budget'
                        ? 'max-w-[360px] truncate'
                        : 'whitespace-nowrap tabular-nums'
                    }
                  >
                    {item.stripLabel}
                  </span>
                  <ChevronRight className="h-3 w-3 shrink-0 opacity-60 transition-transform group-hover:translate-x-0.5" />
                </button>
              ))}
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
