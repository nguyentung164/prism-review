import React, { useEffect, useRef, useState } from 'react';
import {
  ArrowRight,
  ArrowUp,
  BookOpenCheck,
  Brain,
  Bug,
  Check,
  CheckCheck,
  ChevronDown,
  Code2,
  Command,
  Copy,
  Download,
  FileDiff,
  FlaskConical,
  GitPullRequest,
  HelpCircle,
  Layers,
  Loader2,
  Maximize2,
  Minimize2,
  Minus,
  MoreHorizontal,
  Moon,
  Network,
  Radio,
  RefreshCw,
  Scale,
  ScanEye,
  Send,
  SlidersHorizontal,
  Smartphone,
  Sparkles,
  Square,
  Sun,
  Wallet,
  Wrench,
  X
} from 'lucide-react';
import type {
  AiBudgetStatusResponse,
  DetectedEditor,
  EditorId,
  EnvironmentStatus,
  ReviewProvider,
  ReviewRun
} from '@prism/shared';
import { isTauri } from '../api/client';
import { formatUsd, PROVIDER_META } from '../utils/format';
import { CURRENT_APP_VERSION, type AppUpdateBannerState } from '../utils/updater';
import { AiBadge } from './AiBadge';
import type { VerificationStudioTab } from './VerificationStudioModal';
import {
  MotionPopover,
  PrismTooltip,
  SlidingTabIndicator
} from './motion/PrismMotion';

export type WorkspacePage = 'review' | 'briefing' | 'verification';

export interface ReviewToolbarAction {
  kind: 'continue' | 'complete' | 'send' | 'refresh' | 'next';
  label: string;
  onClick: () => void;
  busy?: boolean;
  disabled?: boolean;
}

const REVIEW_ACTION_ICONS = {
  continue: BookOpenCheck,
  complete: Check,
  send: Send,
  refresh: RefreshCw,
  next: ArrowRight
};

export interface RepoUpdateNotice {
  kind: 'committed' | 'new-commit' | 'branch-switched' | 'working-tree-changed' | 'pr-local-commit';
  headSha?: string;
  branch?: string;
  workingTreeFiles?: number;
  detectedAt: string;
}

interface TitleBarProps {
  theme: 'dark' | 'light';
  onToggleTheme: () => void;
  provider: ReviewProvider;
  onChangeProvider: (provider: ReviewProvider) => void;
  envStatus: EnvironmentStatus | null;
  activeRun: ReviewRun | null;
  reviewAction?: ReviewToolbarAction;
  markAllViewedCount?: number;
  onMarkAllViewed?: () => void;
  backgroundScanning?: boolean;
  backgroundProgressPercent?: number;
  onShowScanProgress?: () => void;
  rescanning?: boolean;
  onRescanRun?: () => void;
  onResumeRun?: () => void;
  zenMode?: boolean;
  onToggleZenMode?: () => void;
  onGoHome: () => void;
  onOpenRuleStudio: () => void;
  onOpenCommandPalette: () => void;
  onOpenShortcutsHelp: () => void;
  onOpenUiDictionary?: () => void;
  uiXRayActive?: boolean;
  onToggleUiXRay?: () => void;
  detailedHintsEnabled?: boolean;
  onToggleDetailedHints?: () => void;
  onStartTour?: () => void;
  onOpenExportModal: () => void;
  onOpenFixPrompt: () => void;
  activeWorkspacePage?: WorkspacePage;
  onSelectWorkspacePage?: (page: WorkspacePage) => void;
  onOpenArchitectureGraph?: () => void;
  graphAlertCount?: number;
  onOpenVerificationStudio?: (tab?: VerificationStudioTab) => void;
  brokenSelectorCount?: number;
  liveWatchAvailable?: boolean;
  liveWatchActive?: boolean;
  liveWatchRefreshing?: boolean;
  liveWatchResolvedDelta?: number;
  repoUpdateNotice?: RepoUpdateNotice | null;
  onToggleLiveWatch?: () => void;
  editors?: DetectedEditor[];
  selectedEditor?: EditorId;
  onSelectEditor?: (editor: EditorId) => void;
  aiBudgetStatus?: AiBudgetStatusResponse | null;
  onOpenAiBudget?: () => void;
  onOpenAiModels?: () => void;
  onOpenCrossExam?: () => void;
  crossExamConsensusCount?: number;
  crossExamMode?: 'live-cli' | 'deterministic-fallback' | 'single-model' | null;
  onOpenPrHealer?: () => void;
  onOpenWalkthrough?: () => void;
  slopScore?: number | null;
  onOpenTeamMemory?: () => void;
  onOpenAutopilot?: () => void;
  autopilotEnabled?: boolean;
  autopilotUnread?: number;
  onCheckUpdate?: () => void;
  checkingUpdate?: boolean;
  updateState?: AppUpdateBannerState;
  onOpenUpdateModal?: () => void;
  appVersion?: string;
  onCopyDiagnostics?: () => void;
  onOpenCompanionPairing?: () => void;
  companionRunning?: boolean;
  companionDeviceCount?: number;
  companionDeviceSummary?: string;
  onOpenIsolatedWorkspace?: () => void;
  isolatedWorkspaceLiveUrl?: string | null;
  isolatingActiveRun?: boolean;
  windowMaximized?: boolean;
  onBeforeWindowResize?: () => void;
}

const PROVIDERS: ReviewProvider[] = ['ast-only', 'claude-cli', 'codex-cli', 'both'];

/**
 * Quantize effective TitleBar width (after subtracting macOS traffic-light space)
 * into discrete responsive breakpoint buckets down to 720px so dragging window width
 * or double-clicking to maximize/restore only triggers a React re-render when an
 * actual toolbar threshold is crossed.
 */
function quantizeTitleBarWidth(w: number): number {
  if (w <= 0) return 1440;
  if (w < 760) return 720;
  if (w < 840) return 800;
  if (w < 920) return 880;
  if (w < 1020) return 960;
  if (w < 1120) return 1060;
  if (w < 1200) return 1160;
  if (w < 1300) return 1250;
  if (w < 1360) return 1330;
  if (w < 1420) return 1390;
  if (w < 1440) return 1430;
  if (w < 1520) return 1480;
  if (w < 1560) return 1540;
  if (w < 1620) return 1590;
  return 1680;
}

export const PrismLogoMark: React.FC<{ size?: number; className?: string }> = ({
  size = 22,
  className = ''
}) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 32 32"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    className={className}
    aria-hidden="true"
  >
    <defs>
      <linearGradient id="prismGradA" x1="4" y1="4" x2="28" y2="28" gradientUnits="userSpaceOnUse">
        <stop offset="0%" stopColor="#A78BFA" />
        <stop offset="52%" stopColor="#6366F1" />
        <stop offset="100%" stopColor="#22D3EE" />
      </linearGradient>
      <linearGradient id="prismGradB" x1="16" y1="3" x2="27" y2="27" gradientUnits="userSpaceOnUse">
        <stop offset="0%" stopColor="#F472B6" stopOpacity="0.85" />
        <stop offset="100%" stopColor="#22D3EE" stopOpacity="0.95" />
      </linearGradient>
    </defs>
    <path
      d="M16 3.5L28 24.5C28.4 25.2 27.9 26 27.1 26H4.9C4.1 26 3.6 25.2 4 24.5L16 3.5Z"
      fill="url(#prismGradA)"
      fillOpacity="0.18"
      stroke="url(#prismGradA)"
      strokeWidth="1.8"
      strokeLinejoin="round"
    />
    <path
      d="M16 3.5L21.5 26H27.1C27.9 26 28.4 25.2 28 24.5L16 3.5Z"
      fill="url(#prismGradB)"
      fillOpacity="0.28"
    />
    <path
      d="M16 3.5V26M16 14.5L26.5 23.5M16 14.5L5.5 23.5"
      stroke="url(#prismGradA)"
      strokeWidth="1.25"
      strokeOpacity="0.7"
    />
  </svg>
);

export const TitleBar: React.FC<TitleBarProps> = React.memo(
  ({
    theme,
    onToggleTheme,
    provider,
    onChangeProvider,
    envStatus,
    activeRun,
    reviewAction,
    markAllViewedCount = 0,
    onMarkAllViewed,
    backgroundScanning = false,
    backgroundProgressPercent,
    onShowScanProgress,
    rescanning = false,
    onRescanRun,
    onResumeRun,
    zenMode = false,
    onToggleZenMode,
    onGoHome,
    onOpenRuleStudio,
    onOpenCommandPalette,
    onOpenShortcutsHelp,
    onOpenUiDictionary,
    uiXRayActive = false,
    onToggleUiXRay,
    detailedHintsEnabled = true,
    onToggleDetailedHints,
    onStartTour,
    onOpenExportModal,
    onOpenFixPrompt,
    activeWorkspacePage = 'review',
    onSelectWorkspacePage,
    onOpenArchitectureGraph,
    graphAlertCount = 0,
    onOpenVerificationStudio,
    brokenSelectorCount = 0,
    liveWatchAvailable = false,
    liveWatchActive = false,
    liveWatchRefreshing = false,
    liveWatchResolvedDelta = 0,
    repoUpdateNotice = null,
    onToggleLiveWatch,
    editors,
    selectedEditor,
    onSelectEditor,
    aiBudgetStatus,
    onOpenAiBudget,
    onOpenAiModels,
    onOpenCrossExam,
    crossExamConsensusCount = 0,
    crossExamMode = null,
    onOpenPrHealer,
    onOpenTeamMemory,
    onOpenAutopilot,
    autopilotEnabled = false,
    autopilotUnread = 0,
    onCheckUpdate,
    checkingUpdate = false,
    updateState,
    onOpenUpdateModal,
    appVersion,
    onCopyDiagnostics,
    onOpenCompanionPairing,
    companionRunning = false,
    companionDeviceCount = 0,
    companionDeviceSummary,
    onOpenIsolatedWorkspace,
    isolatedWorkspaceLiveUrl = null,
    isolatingActiveRun = false,
    windowMaximized: controlledWindowMaximized,
    onBeforeWindowResize
  }) => {
    const [settingsOpen, setSettingsOpen] = useState(false);
    const [aiStudioOpen, setAiStudioOpen] = useState(false);
    const [reviewExtrasOpen, setReviewExtrasOpen] = useState(false);
    const reviewExtrasRef = useRef<HTMLDivElement>(null);
    const [windowFocused, setWindowFocused] = useState(true);
    const [localWindowMaximized, setLocalWindowMaximized] = useState(false);
    const windowMaximized = controlledWindowMaximized ?? localWindowMaximized;
    const inTauri = isTauri();
    const isMacDesktop =
      inTauri &&
      typeof navigator !== 'undefined' &&
      /mac/i.test(`${navigator.platform ?? ''} ${navigator.userAgent ?? ''}`);
    const macTrafficLightOffset = isMacDesktop ? 76 : 0;
    const [headerWidth, setHeaderWidth] = useState<number>(() =>
      quantizeTitleBarWidth(
        (typeof window !== 'undefined' ? window.innerWidth : 1440) - macTrafficLightOffset
      )
    );
    const headerRef = useRef<HTMLElement | null>(null);
    const settingsRef = useRef<HTMLDivElement | null>(null);
    const aiStudioRef = useRef<HTMLDivElement | null>(null);

    useEffect(() => {
      const el = headerRef.current;
      if (!el || typeof ResizeObserver === 'undefined') return;
      const syncTier = (rawWidth: number) => {
        const tier = quantizeTitleBarWidth(Math.max(320, rawWidth - macTrafficLightOffset));
        setHeaderWidth((prev) => (prev === tier ? prev : tier));
      };
      syncTier(el.clientWidth || window.innerWidth);
      const ro = new ResizeObserver((entries) => {
        const w = entries[0]?.contentRect?.width;
        if (typeof w === 'number' && w > 0) {
          syncTier(w);
        }
      });
      ro.observe(el);
      return () => ro.disconnect();
    }, [macTrafficLightOffset]);

    useEffect(() => {
      if (!inTauri) return;
      const onFocus = () => setWindowFocused(true);
      const onBlur = () => setWindowFocused(false);
      window.addEventListener('focus', onFocus);
      window.addEventListener('blur', onBlur);

      // If App.tsx already manages windowMaximized via a single debounced Tauri listener,
      // skip attaching a duplicate win.onResized IPC listener here.
      if (controlledWindowMaximized !== undefined) {
        return () => {
          window.removeEventListener('focus', onFocus);
          window.removeEventListener('blur', onBlur);
        };
      }

      let unlisten: (() => void) | undefined;
      let syncTimer: number | null = null;
      void import('@tauri-apps/api/window')
        .then(async ({ getCurrentWindow }) => {
          const win = getCurrentWindow();
          const syncMax = async () => {
            try {
              const [max, full] = await Promise.all([win.isMaximized(), win.isFullscreen()]);
              setLocalWindowMaximized(max || full);
            } catch {
              // ignore
            }
          };
          await syncMax();
          unlisten = await win.onResized(() => {
            if (syncTimer !== null) window.clearTimeout(syncTimer);
            syncTimer = window.setTimeout(() => {
              syncTimer = null;
              void syncMax();
            }, 140);
          });
        })
        .catch(() => {});

      return () => {
        window.removeEventListener('focus', onFocus);
        window.removeEventListener('blur', onBlur);
        if (syncTimer !== null) window.clearTimeout(syncTimer);
        if (unlisten) unlisten();
      };
    }, [inTauri, controlledWindowMaximized]);

    const handleWindowAction = async (action: 'close' | 'minimize' | 'toggle-maximize') => {
      if (!inTauri) return;
      try {
        const { getCurrentWindow } = await import('@tauri-apps/api/window');
        const win = getCurrentWindow();
        if (action === 'close') {
          await win.close();
        } else if (action === 'minimize') {
          await win.minimize();
        } else {
          onBeforeWindowResize?.();
          await win.toggleMaximize();
        }
      } catch {
        // ignore outside desktop runtime
      }
    };

    useEffect(() => {
      if (!settingsOpen && !aiStudioOpen && !reviewExtrasOpen) return;
      const onDocClick = (e: MouseEvent) => {
        const target = e.target as Node;
        if (settingsOpen && settingsRef.current && !settingsRef.current.contains(target)) {
          setSettingsOpen(false);
        }
        if (aiStudioOpen && aiStudioRef.current && !aiStudioRef.current.contains(target)) {
          setAiStudioOpen(false);
        }
        if (reviewExtrasOpen && !reviewExtrasRef.current?.contains(target)) {
          setReviewExtrasOpen(false);
        }
      };
      const onKeyDown = (e: KeyboardEvent) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          setSettingsOpen(false);
          setAiStudioOpen(false);
          setReviewExtrasOpen(false);
        }
      };
      window.addEventListener('mousedown', onDocClick);
      window.addEventListener('keydown', onKeyDown, true);
      return () => {
        window.removeEventListener('mousedown', onDocClick);
        window.removeEventListener('keydown', onKeyDown, true);
      };
    }, [settingsOpen, aiStudioOpen, reviewExtrasOpen]);

    useEffect(() => setReviewExtrasOpen(false), [activeRun?.id]);

    const hasAiStudioMenu = Boolean(
      onOpenCrossExam || onOpenPrHealer || onOpenTeamMemory || onOpenAutopilot
    );

    const installedEditors = editors ? editors.filter((e) => e.installed) : [];
    const effectiveSelectedEditor = selectedEditor ?? installedEditors[0]?.id;
    const currentProviderMeta = PROVIDER_META[provider];
    const claudeDefaultModel = aiBudgetStatus?.settings.accounts.claude.defaultModel || 'Mặc định CLI';
    const codexDefaultModel = aiBudgetStatus?.settings.accounts.codex.defaultModel || 'Mặc định CLI';
    const aiModelSummary = `Claude · ${claudeDefaultModel} · Codex · ${codexDefaultModel}`;
    const hasExceededBudget = Boolean(
      aiBudgetStatus?.alerts.some((a) => a.level === 'exceeded')
    );
    const hasWarningBudget = Boolean(
      aiBudgetStatus?.alerts.some((a) => a.level === 'warning')
    );

    const isProviderReady = (p: ReviewProvider): boolean => {
      if (p === 'ast-only') return true;
      if (!envStatus) return false;
      if (p === 'claude-cli') return envStatus.claude.installed;
      if (p === 'codex-cli') return envStatus.codex.installed;
      return envStatus.claude.installed && envStatus.codex.installed;
    };

    const canRescan =
      Boolean(activeRun) &&
      Boolean(onRescanRun) &&
      !backgroundScanning &&
      (activeRun?.status === 'completed' || activeRun?.status === 'paused-rate-limit');
    const isWorkingTreeRun =
      activeRun?.pr.source === 'working-tree' || activeRun?.pr.headRef === 'WORKING_TREE';
    const canToggleLiveWatch = liveWatchAvailable || liveWatchActive;
    const shortNoticeSha =
      repoUpdateNotice?.headSha && repoUpdateNotice.headSha !== 'UNBORN'
        ? repoUpdateNotice.headSha.slice(0, 7)
        : '';
    const repoUpdateMeta = repoUpdateNotice
      ? repoUpdateNotice.kind === 'committed'
        ? {
            label: `Đã commit${shortNoticeSha ? ` ${shortNoticeSha}` : ''} · Cập nhật`,
            title: `Phát hiện commit mới qua CLI${shortNoticeSha ? ` (${shortNoticeSha})` : ''}${repoUpdateNotice.branch ? ` trên ${repoUpdateNotice.branch}` : ''} — Working Tree hiện còn ${repoUpdateNotice.workingTreeFiles ?? 0} file chưa commit. Bấm để cập nhật lại phiên review.`
          }
        : repoUpdateNotice.kind === 'new-commit'
          ? {
              label: `Commit mới${shortNoticeSha ? ` ${shortNoticeSha}` : ''} · Cập nhật`,
              title: `Phát hiện commit mới${shortNoticeSha ? ` (${shortNoticeSha})` : ''}${repoUpdateNotice.branch ? ` trên nhánh ${repoUpdateNotice.branch}` : ''}. Bấm để quét lại & đối chiếu Delta (Incremental Re-Review).`
            }
          : repoUpdateNotice.kind === 'branch-switched'
            ? {
                label: `Đổi nhánh${repoUpdateNotice.branch ? ` ${repoUpdateNotice.branch}` : ''} · Cập nhật`,
                title: `Git vừa chuyển sang nhánh ${repoUpdateNotice.branch || 'khác'}. Bấm để quét lại theo trạng thái hiện tại.`
              }
            : repoUpdateNotice.kind === 'pr-local-commit'
              ? {
                  label: `Commit local${shortNoticeSha ? ` ${shortNoticeSha}` : ''} · Quét lại`,
                  title: `Phát hiện commit local mới${shortNoticeSha ? ` (${shortNoticeSha})` : ''}${repoUpdateNotice.branch ? ` trên ${repoUpdateNotice.branch}` : ''}. Hãy git push lên GitHub rồi bấm để quét lại PR.`
                }
              : {
                  label: `Code đã đổi · Cập nhật`,
                  title: `Working Tree vừa thay đổi (${repoUpdateNotice.workingTreeFiles ?? 0} file). Bấm để quét lại diff mới nhất.`
                }
      : null;

    const cleanAppVersion = (appVersion || CURRENT_APP_VERSION).replace(/^v/i, '');
    const activeUpdateVersion = updateState?.update?.version?.replace(/^v/i, '') ?? null;
    const hasActiveUpdate =
      Boolean(updateState?.update) &&
      (updateState?.phase === 'available' ||
        updateState?.phase === 'downloading' ||
        updateState?.phase === 'ready-to-restart' ||
        updateState?.phase === 'installing' ||
        updateState?.phase === 'error');
    const isCheckingAppUpdate = checkingUpdate || updateState?.phase === 'checking';

    // Progressive width-aware icon collapsing (measured after macOS traffic lights)
    // so Launchpad and PR breadcrumbs stay clean and never clip from 720px to 2560px.
    const showBrandWordmark = !activeRun ? headerWidth >= 760 : headerWidth >= 1560;
    const showVersionPill = !activeRun ? headerWidth >= 880 : headerWidth >= 1620;
    const showLaunchpadShortcutLabels = headerWidth >= 960;
    const showLaunchpadProviderLabel = headerWidth >= 840;
    const showRepoBreadcrumb = headerWidth >= 1120;
    const showAllTabLabels = headerWidth >= 1340;
    const showActiveTabLabel = headerWidth >= 1120;
    const showAiStudioLabel = headerWidth >= 1420;
    const showIsolatedCreateLabel = headerWidth >= 1520;
    const showIsolatedActiveLabel = headerWidth >= 1300;
    const showLiveWatchLabel = liveWatchActive ? headerWidth >= 1440 : headerWidth >= 1560;
    const showSecondaryRunActions = headerWidth >= 860;
    const showHelpShortcut = !activeRun || headerWidth >= 900;
    const showXRayShortcut = !activeRun || headerWidth >= 960;
    const showCommandKeycap = !activeRun || headerWidth >= 820;
    const showReviewLabel = headerWidth >= 1060;
    const ReviewActionIcon = reviewAction?.busy ? Loader2 : REVIEW_ACTION_ICONS[reviewAction?.kind ?? 'continue'];
    const prBreadcrumbMaxWidthClass =
      headerWidth < 820
        ? 'max-w-[140px]'
        : headerWidth < 960
          ? 'max-w-[185px]'
          : headerWidth < 1120
            ? 'max-w-[230px]'
            : headerWidth < 1300
              ? 'max-w-[270px]'
              : 'max-w-[340px] xl:max-w-[420px] 2xl:max-w-[500px]';

    return (
      <header
        ref={headerRef}
        data-tauri-drag-region="deep"
        onMouseDown={(e) => {
          if (
            e.detail === 2 &&
            !(e.target as HTMLElement | null)?.closest('button,input,select,a,[data-no-drag]')
          ) {
            onBeforeWindowResize?.();
          }
        }}
        className="relative z-50 flex h-10 shrink-0 items-center justify-between gap-2 bg-[var(--bg-elevated)] px-3.5 shadow-[var(--shadow-glass)] select-none"
      >
        {/* Left & Center-Left: Borderless macOS Traffic Lights, Brand, Clean PR Breadcrumb & Active Studio Pills */}
        <div className="flex min-w-0 flex-1 items-center gap-1.5 sm:gap-2">
          {isMacDesktop && (
            <>
              <div
                className="group/lights mr-1 flex shrink-0 items-center gap-2"
                aria-label="Điều khiển cửa sổ"
              >
                <button
                  type="button"
                  onClick={() => void handleWindowAction('close')}
                  aria-label="Đóng cửa sổ"
                  title="Đóng"
                  className={`flex h-3 w-3 items-center justify-center rounded-full transition-colors ${
                    windowFocused
                      ? 'bg-[#ff5f57]'
                      : 'bg-[var(--text-muted)]/35 group-hover/lights:bg-[#ff5f57]'
                  }`}
                >
                  <X className="h-2 w-2 stroke-[3] text-[#4d0000] opacity-0 transition-opacity group-hover/lights:opacity-100" />
                </button>
                <button
                  type="button"
                  onClick={() => void handleWindowAction('minimize')}
                  aria-label="Thu nhỏ cửa sổ"
                  title="Thu nhỏ"
                  className={`flex h-3 w-3 items-center justify-center rounded-full transition-colors ${
                    windowFocused
                      ? 'bg-[#febc2e]'
                      : 'bg-[var(--text-muted)]/35 group-hover/lights:bg-[#febc2e]'
                  }`}
                >
                  <Minus className="h-2 w-2 stroke-[3] text-[#5c3c00] opacity-0 transition-opacity group-hover/lights:opacity-100" />
                </button>
                <button
                  type="button"
                  onClick={() => void handleWindowAction('toggle-maximize')}
                  aria-label={windowMaximized ? 'Khôi phục cửa sổ' : 'Phóng to cửa sổ'}
                  title={windowMaximized ? 'Khôi phục' : 'Phóng to'}
                  className={`flex h-3 w-3 items-center justify-center rounded-full transition-colors ${
                    windowFocused
                      ? 'bg-[#28c840]'
                      : 'bg-[var(--text-muted)]/35 group-hover/lights:bg-[#28c840]'
                  }`}
                >
                  <Maximize2 className="h-[7px] w-[7px] stroke-[3] text-[#004d0d] opacity-0 transition-opacity group-hover/lights:opacity-100" />
                </button>
              </div>
              <span
                aria-hidden="true"
                className="mr-0.5 h-3.5 w-px shrink-0 rounded-full bg-[var(--text-muted)]/20"
              />
            </>
          )}
          <div className="flex shrink-0 items-center gap-1">
            <PrismTooltip
              label={`PrismReview v${cleanAppVersion}`}
              description="Về trang chủ Launchpad"
              guideId="titlebar-home"
            >
              <button
                type="button"
                data-tour="titlebar-home"
                data-ui-guide="titlebar-home"
                onClick={onGoHome}
                aria-label="PrismReview — Về trang chủ Launchpad"
                className="group flex h-7 shrink-0 items-center gap-2 rounded-lg px-1.5 transition-colors hover:bg-[var(--bg-hover)]"
              >
                <PrismLogoMark
                  size={19}
                  className="transition-transform duration-200 group-hover:scale-105"
                />
                {showBrandWordmark && (
                  <span className="text-[13px] font-semibold tracking-tight text-[var(--text-primary)]">
                    PrismReview
                  </span>
                )}
              </button>
            </PrismTooltip>
            {showVersionPill && (
              <PrismTooltip
                label={`Phiên bản v${cleanAppVersion}`}
                description={
                  hasActiveUpdate && activeUpdateVersion
                    ? `Có bản mới v${activeUpdateVersion} — bấm để xem & cập nhật`
                    : 'Bấm để kiểm tra bản cập nhật mới'
                }
                guideId="titlebar-version-pill"
              >
                <button
                  type="button"
                  data-ui-guide="titlebar-version-pill"
                  onClick={() => {
                    if (hasActiveUpdate && onOpenUpdateModal) {
                      onOpenUpdateModal();
                    } else {
                      onCheckUpdate?.();
                    }
                  }}
                  disabled={isCheckingAppUpdate && !hasActiveUpdate}
                  className={`inline-flex h-5 shrink-0 items-center gap-1 rounded-md px-1.5 font-mono text-[10px] font-medium tabular-nums transition-colors disabled:opacity-65 ${
                    hasActiveUpdate
                      ? 'bg-emerald-500/14 text-emerald-700 hover:bg-emerald-500/22 dark:text-emerald-300'
                      : 'bg-[var(--bg-surface)] text-[var(--text-muted)] hover:bg-[var(--bg-surface-2)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  {isCheckingAppUpdate && !hasActiveUpdate ? (
                    <Loader2 className="h-2.5 w-2.5 shrink-0 animate-spin" />
                  ) : hasActiveUpdate ? (
                    <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-500" />
                  ) : null}
                  <span>v{cleanAppVersion}</span>
                </button>
              </PrismTooltip>
            )}
          </div>

          {activeRun && (
            <>
              {showRepoBreadcrumb && (
                <>
                  <span className="shrink-0 text-[var(--text-muted)]/55">/</span>
                  <PrismTooltip
                    label={activeRun.repoName}
                    description={activeRun.repoPath || undefined}
                    className="inline-flex min-w-0 max-w-[145px] shrink lg:max-w-[185px] xl:max-w-[225px]"
                  >
                    <span className="block w-full truncate text-xs font-medium text-[var(--text-secondary)]">
                      {activeRun.repoName}
                    </span>
                  </PrismTooltip>
                </>
              )}
              <span className="shrink-0 text-[var(--text-muted)]/55">/</span>

              {/* Clean PR Breadcrumb Pill with generous truncation */}
              <PrismTooltip
                label={
                  activeRun.pr.number
                    ? `#${activeRun.pr.number} ${activeRun.pr.title}`
                    : activeRun.pr.title
                }
                description={
                  [
                    !showRepoBreadcrumb ? activeRun.repoName : null,
                    activeRun.pr.headRef && activeRun.pr.baseRef
                      ? `${activeRun.pr.headRef} → ${activeRun.pr.baseRef}`
                      : null
                  ]
                    .filter(Boolean)
                    .join(' · ') || undefined
                }
                className={`inline-flex min-w-0 shrink ${prBreadcrumbMaxWidthClass}`}
              >
                <div className="flex h-7 w-full min-w-0 items-center gap-1.5 rounded-lg bg-[var(--bg-surface)] px-2.5 text-xs shadow-xs">
                  <GitPullRequest className="h-3.5 w-3.5 shrink-0 text-violet-700 dark:text-violet-300" />
                  {activeRun.pr.number ? (
                    <span className="shrink-0 font-mono text-[11px] font-semibold text-violet-700 tabular-nums dark:text-violet-300">
                      #{activeRun.pr.number}
                    </span>
                  ) : null}
                  <span className="min-w-0 truncate font-medium text-[var(--text-primary)]">
                    {activeRun.pr.title}
                  </span>
                </div>
              </PrismTooltip>

              {/* Center-Left Active-Run Workspace Page Switcher + AI Studio */}
              <div className="ml-0.5 flex shrink-0 items-center gap-1.5">
                <div
                  role="tablist"
                  aria-label="Trang làm việc PR"
                  className="inline-flex h-7 shrink-0 items-center gap-0.5 rounded-lg bg-[var(--bg-surface)] p-0.5 shadow-xs"
                >
                  <PrismTooltip
                    label="Code Diff"
                    description="Trang Code Diff & Triage 3 cột"
                    guideId="titlebar-page-review"
                  >
                    <button
                      type="button"
                      role="tab"
                      data-ui-guide="titlebar-page-review"
                      aria-selected={activeWorkspacePage === 'review'}
                      aria-label="Code Diff"
                      onClick={() => onSelectWorkspacePage?.('review')}
                      className={`relative inline-flex h-6 shrink-0 items-center gap-1.5 rounded-md px-2 text-[11.5px] font-medium transition-colors ${
                        activeWorkspacePage === 'review'
                          ? 'font-semibold text-[var(--text-primary)]'
                          : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                      }`}
                    >
                      {activeWorkspacePage === 'review' && (
                        <SlidingTabIndicator
                          layoutId="titlebar-workspace-tab"
                          className="rounded-md bg-[var(--bg-active)] shadow-xs"
                        />
                      )}
                      <FileDiff className="relative z-10 h-3.5 w-3.5 shrink-0 text-indigo-600 dark:text-indigo-300" />
                      {(showAllTabLabels ||
                        (showActiveTabLabel && activeWorkspacePage === 'review')) && (
                        <span className="relative z-10 whitespace-nowrap">Code Diff</span>
                      )}
                    </button>
                  </PrismTooltip>

                  {onOpenArchitectureGraph && (
                    <PrismTooltip
                      label="Tổng quan PR & Sơ đồ Kiến trúc"
                      description="Bản đồ PR, Sơ đồ Archify & Blast Radius"
                      shortcut="G"
                      guideId="titlebar-page-briefing"
                    >
                      <button
                        type="button"
                        role="tab"
                        data-ui-guide="titlebar-page-briefing"
                        aria-selected={activeWorkspacePage === 'briefing'}
                        aria-label="Tổng quan PR & Sơ đồ Kiến trúc"
                        data-tour="btn-archify"
                        onClick={onOpenArchitectureGraph}
                        className={`relative inline-flex h-6 shrink-0 items-center gap-1.5 rounded-md px-2 text-[11.5px] font-medium transition-colors ${
                          activeWorkspacePage === 'briefing'
                            ? 'font-semibold text-violet-800 dark:text-violet-100'
                            : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                        }`}
                      >
                        {activeWorkspacePage === 'briefing' && (
                          <SlidingTabIndicator
                            layoutId="titlebar-workspace-tab"
                            className="rounded-md bg-violet-500/18 shadow-xs dark:bg-violet-500/24"
                          />
                        )}
                        <Network className="relative z-10 h-3.5 w-3.5 shrink-0 text-violet-700 dark:text-violet-300" />
                        {(showAllTabLabels ||
                          (showActiveTabLabel && activeWorkspacePage === 'briefing')) && (
                          <span className="relative z-10 whitespace-nowrap">Tổng quan</span>
                        )}
                        {graphAlertCount > 0 && (
                          <span className="relative z-10 rounded-full bg-rose-500/18 px-1.5 py-0 font-mono text-[10px] font-semibold tabular-nums text-rose-700 dark:text-rose-300">
                            {graphAlertCount}
                          </span>
                        )}
                      </button>
                    </PrismTooltip>
                  )}

                  {onOpenVerificationStudio && (
                    <PrismTooltip
                      label="Kiểm thử AI"
                      description="E2E Runtime, Tự chữa Selector, Visual Diff & MCP"
                      shortcut="T"
                      guideId="titlebar-page-verification"
                    >
                      <button
                        type="button"
                        role="tab"
                        data-ui-guide="titlebar-page-verification"
                        aria-selected={activeWorkspacePage === 'verification'}
                        aria-label="Kiểm thử AI"
                        data-tour="btn-verification"
                        onClick={() => onOpenVerificationStudio('e2e')}
                        className={`relative inline-flex h-6 shrink-0 items-center gap-1.5 rounded-md px-2 text-[11.5px] font-medium transition-colors ${
                          activeWorkspacePage === 'verification'
                            ? 'font-semibold text-cyan-900 dark:text-cyan-100'
                            : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                        }`}
                      >
                        {activeWorkspacePage === 'verification' && (
                          <SlidingTabIndicator
                            layoutId="titlebar-workspace-tab"
                            className="rounded-md bg-cyan-500/20 shadow-xs dark:bg-cyan-500/25"
                          />
                        )}
                        <FlaskConical className="relative z-10 h-3.5 w-3.5 shrink-0 text-cyan-700 dark:text-cyan-300" />
                        {(showAllTabLabels ||
                          (showActiveTabLabel && activeWorkspacePage === 'verification')) && (
                          <span className="relative z-10 whitespace-nowrap">
                            Kiểm thử<span className="hidden 2xl:inline"> AI</span>
                          </span>
                        )}
                        {brokenSelectorCount > 0 && (
                          <span
                            className="relative z-10 rounded-full bg-rose-500/18 px-1.5 py-0 font-mono text-[10px] font-semibold tabular-nums text-rose-700 dark:bg-amber-500/22 dark:text-amber-300"
                            aria-label={`${brokenSelectorCount} selector E2E bị gãy`}
                          >
                            {brokenSelectorCount}
                          </span>
                        )}
                      </button>
                    </PrismTooltip>
                  )}
                </div>

                {hasAiStudioMenu && (
                  <div
                    className="relative"
                    ref={aiStudioRef}
                    data-no-drag
                    data-tauri-drag-region="false"
                  >
                    <PrismTooltip
                      label="AI Studio"
                      description="Thẩm phán AI, Tự chữa PR, Team Memory & Autopilot"
                      guideId="titlebar-ai-studio"
                      disabled={aiStudioOpen}
                    >
                      <button
                        type="button"
                        data-ui-guide="titlebar-ai-studio"
                        onClick={() => {
                          setSettingsOpen(false);
                          setAiStudioOpen((v) => !v);
                        }}
                        aria-expanded={aiStudioOpen}
                        aria-haspopup="menu"
                        aria-label="AI Studio"
                        className={`inline-flex h-7 shrink-0 items-center gap-1.5 rounded-lg text-[11.5px] font-medium transition-colors ${
                          showAiStudioLabel ? 'px-2.5' : 'px-2'
                        } ${
                          aiStudioOpen
                            ? 'bg-[var(--bg-active)] text-violet-700 dark:text-violet-200'
                            : 'bg-violet-500/12 text-violet-800 hover:bg-violet-500/20 dark:bg-violet-500/15 dark:text-violet-200 dark:hover:bg-violet-500/24'
                        }`}
                      >
                        <Sparkles className="h-3.5 w-3.5 shrink-0 text-violet-700 dark:text-violet-300" />
                        {showAiStudioLabel && (
                          <span className="whitespace-nowrap">AI Studio</span>
                        )}
                        {autopilotUnread > 0 && (
                          <span
                            className="h-1.5 w-1.5 shrink-0 rounded-full bg-rose-500"
                            aria-label={`${autopilotUnread} thông báo Autopilot mới`}
                          />
                        )}
                        <ChevronDown
                          className={`h-3 w-3 shrink-0 opacity-75 transition-transform duration-150 ${
                            aiStudioOpen ? 'rotate-180' : ''
                          }`}
                        />
                      </button>
                    </PrismTooltip>

                    <MotionPopover
                      open={aiStudioOpen}
                      align="left"
                      role="menu"
                      className="prism-modal absolute left-0 top-9 z-50 flex w-80 flex-col gap-1 rounded-2xl p-1.5 shadow-xl"
                    >
                        <div className="px-2.5 pb-1 pt-1 text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                          Mở rộng · Labs (AI nâng cao)
                        </div>

                        {onOpenCrossExam && (
                          <button
                            type="button"
                            role="menuitem"
                            onClick={() => {
                              setAiStudioOpen(false);
                              onOpenCrossExam();
                            }}
                            className="flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-2 text-left transition-colors hover:bg-[var(--bg-hover)]"
                          >
                            <span className="flex min-w-0 items-center gap-2.5">
                              <Scale className="h-4 w-4 shrink-0 text-violet-700 dark:text-violet-300" />
                              <span className="min-w-0">
                                <span className="flex items-center gap-1.5 text-xs font-medium text-[var(--text-primary)]">
                                  <span className="truncate">Hội đồng Thẩm phán (Claude ↔ Codex)</span>
                                  <AiBadge size="xs" />
                                </span>
                                <span className="block truncate text-[10.5px] text-[var(--text-muted)]">
                                  Phản biện chéo chống báo sai
                                </span>
                              </span>
                            </span>
                            {crossExamConsensusCount > 0 && (
                              <span
                                className={`shrink-0 rounded-full px-1.5 py-0.5 font-mono text-[10px] font-semibold tabular-nums ${
                                  crossExamMode === 'deterministic-fallback'
                                    ? 'bg-sky-500/15 text-sky-700 dark:text-sky-300'
                                    : crossExamMode === 'single-model'
                                      ? 'bg-amber-500/15 text-amber-800 dark:text-amber-300'
                                      : 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                                }`}
                              >
                                {crossExamConsensusCount} ·{' '}
                                {crossExamMode === 'deterministic-fallback'
                                  ? 'Tĩnh'
                                  : crossExamMode === 'single-model'
                                    ? '1/1'
                                    : '2/2'}
                              </span>
                            )}
                          </button>
                        )}

                        {onOpenPrHealer && (
                          <button
                            type="button"
                            role="menuitem"
                            onClick={() => {
                              setAiStudioOpen(false);
                              onOpenPrHealer();
                            }}
                            className="flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-2 text-left transition-colors hover:bg-[var(--bg-hover)]"
                          >
                            <span className="flex min-w-0 items-center gap-2.5">
                              <Wrench className="h-4 w-4 shrink-0 text-cyan-700 dark:text-cyan-300" />
                              <span className="min-w-0">
                                <span className="flex items-center gap-1.5 text-xs font-medium text-[var(--text-primary)]">
                                  <span className="truncate">Tự chữa lành PR (Worktree Healer)</span>
                                  <AiBadge size="xs" />
                                </span>
                                <span className="block truncate text-[10.5px] text-[var(--text-muted)]">
                                  Sửa lỗi &amp; kiểm tra tsc trong nhánh cô lập
                                </span>
                              </span>
                            </span>
                          </button>
                        )}

                        {onOpenTeamMemory && (
                          <button
                            type="button"
                            role="menuitem"
                            onClick={() => {
                              setAiStudioOpen(false);
                              onOpenTeamMemory();
                            }}
                            className="flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-2 text-left transition-colors hover:bg-[var(--bg-hover)]"
                          >
                            <span className="flex min-w-0 items-center gap-2.5">
                              <Brain className="h-4 w-4 shrink-0 text-violet-700 dark:text-violet-300" />
                              <span className="min-w-0">
                                <span className="block truncate text-xs font-medium text-[var(--text-primary)]">
                                  Team Review Memory (Học từ PR cũ)
                                </span>
                                <span className="block truncate text-[10.5px] text-[var(--text-muted)]">
                                  Rút ra quy tắc &amp; biên giới từ lịch sử PR
                                </span>
                              </span>
                            </span>
                          </button>
                        )}

                        {onOpenAutopilot && (
                          <button
                            type="button"
                            role="menuitem"
                            onClick={() => {
                              setAiStudioOpen(false);
                              onOpenAutopilot();
                            }}
                            className="flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-2 text-left transition-colors hover:bg-[var(--bg-hover)]"
                          >
                            <span className="flex min-w-0 items-center gap-2.5">
                              <Radio
                                className={`h-4 w-4 shrink-0 ${
                                  autopilotEnabled
                                    ? 'text-emerald-700 dark:text-emerald-300'
                                    : 'text-sky-700 dark:text-sky-300'
                                }`}
                              />
                              <span className="min-w-0">
                                <span className="block truncate text-xs font-medium text-[var(--text-primary)]">
                                  Menu Bar Autopilot (Quét nền 0đ)
                                </span>
                                <span className="block truncate text-[10.5px] text-[var(--text-muted)]">
                                  Tự quét PR mới &amp; commit local trên Menu Bar
                                </span>
                              </span>
                            </span>
                            {autopilotUnread > 0 ? (
                              <span className="shrink-0 rounded-full bg-rose-500/18 px-1.5 py-0.5 font-mono text-[10px] font-bold tabular-nums text-rose-700 dark:text-rose-300">
                                {autopilotUnread}
                              </span>
                            ) : autopilotEnabled ? (
                              <span className="shrink-0 rounded-full bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-700 dark:text-emerald-300">
                                Bật
                              </span>
                            ) : null}
                          </button>
                        )}
                    </MotionPopover>
                  </div>
                )}

                {liveWatchAvailable &&
                  onToggleLiveWatch &&
                  (showSecondaryRunActions || liveWatchActive) && (
                  <PrismTooltip
                    label={liveWatchActive ? 'Tắt Live Watch' : 'Bật Live Watch'}
                    guideId="titlebar-live-watch"
                    description={
                      !canToggleLiveWatch
                        ? 'Khả dụng cho phiên Working Tree hoặc nhánh local'
                        : liveWatchActive
                          ? isWorkingTreeRun
                            ? 'Đang tự động quét lại khi lưu file, git add hoặc commit — bấm để tắt'
                            : 'Đang tự động quét lại khi có commit mới trên nhánh này — bấm để tắt'
                          : isWorkingTreeRun
                            ? 'Tự động quét lại Working Tree theo thời gian thực khi lưu file hoặc commit'
                            : 'Tự động quét lại khi có commit mới qua CLI trên nhánh này'
                    }
                  >
                    <button
                      type="button"
                      data-ui-guide="titlebar-live-watch"
                      disabled={!canToggleLiveWatch}
                      onClick={() => {
                        if (!canToggleLiveWatch) return;
                        onToggleLiveWatch();
                      }}
                      aria-label={liveWatchActive ? 'Tắt Live Watch' : 'Bật Live Watch'}
                      className={`inline-flex h-7 shrink-0 items-center justify-center gap-1.5 rounded-full text-[11.5px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-45 ${
                        showLiveWatchLabel || (liveWatchActive && liveWatchResolvedDelta > 0)
                          ? 'px-2.5'
                          : 'w-7'
                      } ${
                        liveWatchActive
                          ? 'bg-emerald-500/15 text-emerald-700 hover:bg-emerald-500/22 dark:text-emerald-300'
                          : 'bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:bg-[var(--bg-surface-2)] hover:text-[var(--text-primary)]'
                      }`}
                    >
                      {liveWatchActive && liveWatchRefreshing ? (
                        <Loader2 className="h-3 w-3 shrink-0 animate-spin" />
                      ) : liveWatchActive ? (
                        <span className="relative flex h-2 w-2 shrink-0">
                          <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-75" />
                          <span className="relative inline-flex h-2 w-2 rounded-full bg-emerald-500" />
                        </span>
                      ) : (
                        <Radio className="h-3.5 w-3.5 shrink-0" />
                      )}
                      {showLiveWatchLabel && (
                        <span className="whitespace-nowrap">Live Watch</span>
                      )}
                      {liveWatchActive && liveWatchResolvedDelta > 0 && (
                        <span className="rounded-full bg-emerald-500/22 px-1.5 py-0.5 font-mono text-[10px] font-bold tabular-nums text-emerald-800 dark:text-emerald-200">
                          -{liveWatchResolvedDelta} lỗi
                        </span>
                      )}
                    </button>
                  </PrismTooltip>
                )}

                {activeRun.status === 'paused-rate-limit' && onResumeRun && !backgroundScanning && (
                  <PrismTooltip
                    label="Tiếp tục chạy AI từ Checkpoint"
                    description="Chạy tiếp các batch AI còn lại mà không mất tiến độ đã lưu"
                  >
                    <button
                      type="button"
                      onClick={onResumeRun}
                      className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full bg-amber-500/16 px-2.5 text-[11px] font-semibold text-amber-800 transition-colors hover:bg-amber-500/24 dark:text-amber-300"
                    >
                      <RefreshCw className="h-3 w-3" />
                      <span className="whitespace-nowrap">Tiếp tục AI</span>
                    </button>
                  </PrismTooltip>
                )}

                {canRescan &&
                  (repoUpdateMeta ? (
                    <PrismTooltip
                      label={repoUpdateMeta.label}
                      description={repoUpdateMeta.title}
                    >
                      <button
                        type="button"
                        disabled={rescanning}
                        onClick={onRescanRun}
                        aria-label={repoUpdateMeta.label}
                        className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full bg-amber-500/20 px-2.5 text-[11px] font-semibold text-amber-800 shadow-xs transition-colors hover:bg-amber-500/28 disabled:opacity-50 dark:text-amber-200"
                      >
                        <span className="relative flex h-2 w-2 shrink-0">
                          <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-amber-400 opacity-75" />
                          <span className="relative inline-flex h-2 w-2 rounded-full bg-amber-500" />
                        </span>
                        <span className="whitespace-nowrap">{repoUpdateMeta.label}</span>
                        <RefreshCw
                          className={`h-3 w-3 shrink-0 ${rescanning ? 'animate-spin' : ''}`}
                        />
                      </button>
                    </PrismTooltip>
                  ) : (
                    <PrismTooltip
                      label="Quét lại PR (Incremental Re-Review)"
                      description="Kéo diff mới nhất & đối chiếu Delta với phiên trước"
                      guideId="titlebar-rescan"
                    >
                      <button
                        type="button"
                        data-ui-guide="titlebar-rescan"
                        disabled={rescanning}
                        onClick={onRescanRun}
                        aria-label="Quét lại PR (Incremental Re-Review)"
                        className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-[var(--bg-surface)] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-surface-2)] hover:text-[var(--text-primary)] disabled:opacity-50"
                      >
                        <RefreshCw className={`h-3.5 w-3.5 ${rescanning ? 'animate-spin' : ''}`} />
                      </button>
                    </PrismTooltip>
                  ))}

                {onOpenIsolatedWorkspace &&
                  (activeRun.isolatedWorkspace ? (
                    <PrismTooltip
                      label={
                        isolatedWorkspaceLiveUrl
                          ? `Thư mục PR cô lập · ${isolatedWorkspaceLiveUrl}`
                          : 'Thư mục PR cô lập'
                      }
                      description={
                        isolatedWorkspaceLiveUrl
                          ? 'Bấm để mở terminal/log, test trên trình duyệt hoặc xóa thư mục'
                          : `${activeRun.isolatedWorkspace.workspacePath} — Bấm để chạy dev server, test hoặc xóa`
                      }
                      guideId="titlebar-isolated-workspace"
                    >
                      <button
                        type="button"
                        data-ui-guide="titlebar-isolated-workspace"
                        onClick={onOpenIsolatedWorkspace}
                        aria-label="Mở quản lý thư mục PR cô lập"
                        className={`inline-flex h-7 shrink-0 items-center justify-center gap-1.5 rounded-full text-[11px] font-semibold transition-colors ${
                          showIsolatedActiveLabel || (isolatedWorkspaceLiveUrl && headerWidth >= 940)
                            ? 'px-2.5'
                            : 'w-7'
                        } ${
                          isolatedWorkspaceLiveUrl
                            ? 'bg-emerald-500/16 text-emerald-800 hover:bg-emerald-500/24 dark:text-emerald-200'
                            : 'bg-cyan-500/14 text-cyan-800 hover:bg-cyan-500/22 dark:text-cyan-200'
                        }`}
                      >
                        {isolatedWorkspaceLiveUrl ? (
                          <span className="relative inline-flex h-2 w-2 shrink-0 items-center justify-center">
                            <span className="prism-sonar-ring absolute inline-flex h-full w-full rounded-full bg-emerald-400" />
                            <span className="relative inline-flex h-2 w-2 rounded-full bg-emerald-500" />
                          </span>
                        ) : (
                          <Layers className="h-3.5 w-3.5 shrink-0" />
                        )}
                        {(showIsolatedActiveLabel || (isolatedWorkspaceLiveUrl && headerWidth >= 940)) && (
                          <span className="whitespace-nowrap">
                            {isolatedWorkspaceLiveUrl
                              ? `PR · ${isolatedWorkspaceLiveUrl.replace(/^https?:\/\/(localhost|127\.0\.0\.1)/, '')}`
                              : 'Thư mục PR'}
                          </span>
                        )}
                      </button>
                    </PrismTooltip>
                  ) : showSecondaryRunActions && activeRun.pr.source !== 'working-tree' ? (
                    <PrismTooltip
                      label="Chạy PR cô lập"
                      description="Tạo thư mục riêng cho PR này để chạy dev server & test local không ảnh hưởng nhánh hiện tại"
                      guideId="titlebar-isolated-workspace"
                    >
                      <button
                        type="button"
                        data-ui-guide="titlebar-isolated-workspace"
                        disabled={isolatingActiveRun}
                        onClick={onOpenIsolatedWorkspace}
                        aria-label="Chạy PR cô lập"
                        className={`inline-flex h-7 shrink-0 items-center justify-center gap-1.5 rounded-full bg-[var(--bg-surface)] text-[11px] font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-surface-2)] hover:text-[var(--text-primary)] disabled:opacity-50 ${
                          showIsolatedCreateLabel ? 'px-2.5' : 'w-7'
                        }`}
                      >
                        {isolatingActiveRun ? (
                          <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
                        ) : (
                          <Layers className="h-3.5 w-3.5 shrink-0 text-cyan-600 dark:text-cyan-400" />
                        )}
                        {showIsolatedCreateLabel && (
                          <span className="whitespace-nowrap">Chạy PR cô lập</span>
                        )}
                      </button>
                    </PrismTooltip>
                  ) : null)}

                {backgroundScanning && (
                  <PrismTooltip
                    label="AI đang chạy nền"
                    description="Bấm để xem chi tiết tiến độ; kết quả tự động đổ vào Cockpit"
                  >
                    <button
                      type="button"
                      onClick={onShowScanProgress}
                      className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full bg-violet-500/14 px-2.5 text-[11px] font-medium text-violet-700 transition-colors hover:bg-violet-500/22 dark:text-violet-300"
                    >
                      <Loader2 className="h-3 w-3 animate-spin" />
                      <span className="whitespace-nowrap font-mono tabular-nums">
                        {headerWidth >= 1340 ? 'AI đang quét... ' : ''}
                        {typeof backgroundProgressPercent === 'number'
                          ? `${Math.round(backgroundProgressPercent)}%`
                          : ''}
                      </span>
                    </button>
                  </PrismTooltip>
                )}
              </div>
            </>
          )}
          {/* Draggable spacer region */}
          <div className="h-full min-w-2 flex-1" />
        </div>

        {/* Right: Ultra-Clean Control Cluster */}
        <div className="flex shrink-0 items-center gap-1.5">
          {/* Launchpad-only quick access shortcuts (plenty of room when no PR loaded) */}
          {!activeRun && (
            <>
              {onOpenAutopilot && (
                <PrismTooltip
                  label="Menu Bar Autopilot"
                  description="Quét sẵn 0đ AST-only cho PR mới & commit local trên Menu Bar"
                  guideId="titlebar-autopilot"
                >
                  <button
                    type="button"
                    data-ui-guide="titlebar-autopilot"
                    onClick={onOpenAutopilot}
                    aria-label="Menu Bar Autopilot"
                    className={`flex h-7 items-center justify-center gap-1.5 rounded-lg text-xs font-medium transition-colors ${
                      showLaunchpadShortcutLabels || autopilotUnread > 0 ? 'px-2.5' : 'w-7'
                    } ${
                      autopilotEnabled
                        ? 'bg-emerald-500/12 text-emerald-800 hover:bg-emerald-500/20 dark:text-emerald-200'
                        : 'bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:bg-[var(--bg-surface-2)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    {showLaunchpadShortcutLabels ? (
                      <>
                        <span
                          className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                            autopilotEnabled ? 'bg-emerald-500' : 'bg-[var(--text-muted)]/60'
                          }`}
                        />
                        <span>Autopilot</span>
                      </>
                    ) : (
                      <Radio
                        className={`h-3.5 w-3.5 shrink-0 ${
                          autopilotEnabled ? 'text-emerald-600 dark:text-emerald-400' : ''
                        }`}
                      />
                    )}
                    {autopilotUnread > 0 && (
                      <span className="rounded-full bg-rose-500/18 px-1.5 py-0 font-mono text-[10px] font-bold tabular-nums text-rose-700 dark:text-rose-300">
                        {autopilotUnread}
                      </span>
                    )}
                  </button>
                </PrismTooltip>
              )}

              {onOpenTeamMemory && (
                <PrismTooltip
                  label="Team Review Memory"
                  description="Học quy tắc & biên giới kiến trúc từ lịch sử PR cũ"
                  guideId="titlebar-team-memory"
                >
                  <button
                    type="button"
                    data-ui-guide="titlebar-team-memory"
                    onClick={onOpenTeamMemory}
                    aria-label="Team Review Memory"
                    className={`flex h-7 items-center justify-center gap-1.5 rounded-lg bg-[var(--bg-surface)] text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-surface-2)] hover:text-[var(--text-primary)] ${
                      showLaunchpadShortcutLabels ? 'px-2.5' : 'w-7'
                    }`}
                  >
                    <Brain className="h-3.5 w-3.5 shrink-0 text-violet-700 dark:text-violet-300" />
                    {showLaunchpadShortcutLabels && <span>Team Memory</span>}
                  </button>
                </PrismTooltip>
              )}

              <PrismTooltip
                label="Rule Studio"
                description="Quản lý & biên dịch Rule từ tiếng Việt sang CLAUDE.md / ast-grep"
                guideId="titlebar-rule-studio"
              >
                <button
                  type="button"
                  data-ui-guide="titlebar-rule-studio"
                  onClick={onOpenRuleStudio}
                  aria-label="Rule Studio"
                  className={`flex h-7 items-center justify-center gap-1.5 rounded-lg bg-[var(--bg-surface)] text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-surface-2)] hover:text-[var(--text-primary)] ${
                    showLaunchpadShortcutLabels ? 'px-2.5' : 'w-7'
                  }`}
                >
                  <BookOpenCheck className="h-3.5 w-3.5 shrink-0 text-violet-700 dark:text-violet-300" />
                  {showLaunchpadShortcutLabels && <span>Rule Studio</span>}
                </button>
              </PrismTooltip>

              <PrismTooltip
                label={theme === 'dark' ? 'Chuyển sang Giao diện Sáng' : 'Chuyển sang Giao diện Tối'}
                description={theme === 'dark' ? 'Apple Daylight Light' : 'Obsidian Dark'}
              >
                <button
                  type="button"
                  onClick={onToggleTheme}
                  className="flex h-7 w-7 items-center justify-center rounded-lg bg-[var(--bg-surface)] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-surface-2)] hover:text-[var(--text-primary)]"
                  aria-label="Đổi giao diện sáng/tối"
                >
                  {theme === 'dark' ? (
                    <Sun className="h-3.5 w-3.5" />
                  ) : (
                    <Moon className="h-3.5 w-3.5" />
                  )}
                </button>
              </PrismTooltip>
            </>
          )}

          {/* Persistent In-App Auto-Update Pill (Auto-Update v2) */}
          {updateState?.update &&
            onOpenUpdateModal &&
            (updateState.phase === 'available' ||
              updateState.phase === 'downloading' ||
              updateState.phase === 'ready-to-restart' ||
              updateState.phase === 'installing' ||
              updateState.phase === 'error') && (() => {
              const ver = updateState.update.version.replace(/^v/i, '');
              const pct = updateState.progress?.percent;
              const isDl = updateState.phase === 'downloading';
              const isReady = updateState.phase === 'ready-to-restart';
              const isInst = updateState.phase === 'installing';
              const isErr = updateState.phase === 'error';

              const pillStyle = isDl || isInst
                ? 'bg-violet-500/16 text-violet-800 hover:bg-violet-500/24 dark:text-violet-200'
                : isErr
                  ? 'bg-amber-500/16 text-amber-800 hover:bg-amber-500/24 dark:text-amber-200'
                  : 'bg-emerald-500/15 text-emerald-800 hover:bg-emerald-500/24 dark:text-emerald-200';

              const titleText = isInst
                ? `Đang cài đặt PrismReview v${ver}…`
                : isReady
                  ? `PrismReview v${ver} đã tải xong — bấm để khởi động lại & cài đặt`
                  : isDl
                    ? `Đang tải PrismReview v${ver}${pct !== null && pct !== undefined ? ` (${pct}%)` : ''} — bấm để xem chi tiết`
                    : isErr
                      ? `Tải PrismReview v${ver} bị gián đoạn — bấm để thử lại`
                      : `Có bản cập nhật PrismReview v${ver} — bấm để xem Release Notes & cập nhật`;

              return (
                <button
                  type="button"
                  onClick={onOpenUpdateModal}
                  className={`flex h-7 shrink-0 items-center gap-1.5 rounded-lg px-2 text-[11px] font-semibold transition-colors tabular-nums ${pillStyle}`}
                  title={titleText}
                >
                  {isDl || isInst ? (
                    <Loader2 className="h-3 w-3 shrink-0 animate-spin" />
                  ) : isReady ? (
                    <>
                      <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-500 shadow-[0_0_6px_rgba(16,185,129,0.85)]" />
                      <RefreshCw className="h-3 w-3 shrink-0" />
                    </>
                  ) : (
                    <>
                      {!isErr && (
                        <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-500 shadow-[0_0_6px_rgba(16,185,129,0.85)]" />
                      )}
                      <ArrowUp className="h-3 w-3 shrink-0" />
                    </>
                  )}
                  <span className="whitespace-nowrap">
                    {isInst ? (
                      'Đang cài…'
                    ) : isDl ? (
                      pct !== null && pct !== undefined ? (
                        <>
                          <span className="hidden md:inline">Đang tải </span>
                          {pct}%
                        </>
                      ) : (
                        'Đang tải…'
                      )
                    ) : isReady ? (
                      <>
                        <span className="hidden md:inline">Khởi động lại · </span>v{ver}
                      </>
                    ) : isErr ? (
                      <>
                        <span className="hidden md:inline">Thử lại </span>v{ver}
                      </>
                    ) : (
                      <>
                        <span className="hidden md:inline">Cập nhật </span>v{ver}
                      </>
                    )}
                  </span>
                </button>
              );
            })()}

          {/* Live Remote Companion Indicator Pill (shown when Bridge is active or mobile devices paired) */}
          {onOpenCompanionPairing && (companionRunning || companionDeviceCount > 0) && (
            <PrismTooltip
              label="Mobile Companion"
              description={
                companionDeviceSummary ||
                (companionDeviceCount > 0
                  ? `${companionDeviceCount} thiết bị di động đã ghép đôi với PrismReview`
                  : 'Remote Companion Bridge đang bật — bấm để xem mã QR ghép đôi')
              }
            >
              <button
                type="button"
                onClick={onOpenCompanionPairing}
                aria-label="Mobile Companion"
                className={`flex h-7 items-center gap-1.5 rounded-lg px-2 text-[11px] font-medium transition-colors ${
                  companionDeviceCount > 0
                    ? 'bg-emerald-500/14 text-emerald-800 hover:bg-emerald-500/22 dark:text-emerald-200'
                    : 'bg-violet-500/14 text-violet-800 hover:bg-violet-500/22 dark:text-violet-200'
                }`}
              >
                <span
                  className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                    companionDeviceCount > 0
                      ? 'bg-emerald-500 shadow-[0_0_6px_rgba(16,185,129,0.85)]'
                      : 'bg-violet-500'
                  }`}
                />
                <Smartphone className="h-3.5 w-3.5 shrink-0" />
                {companionDeviceCount > 0 && (
                  <span className="font-mono text-[10.5px] font-bold tabular-nums">
                    {companionDeviceCount}
                  </span>
                )}
              </button>
            </PrismTooltip>
          )}

          {/* 1. Compact Command Palette & Direct Guide Hub Triggers */}
          <PrismTooltip
            label="Bảng lệnh nhanh"
            description="Tìm nhanh lệnh, chuyển trang hoặc tìm trong Code Diff (⌘⇧F)"
            shortcut="⌘K"
            guideId="titlebar-command-palette"
          >
            <button
              type="button"
              data-ui-guide="titlebar-command-palette"
              onClick={onOpenCommandPalette}
              aria-label="Mở bảng lệnh nhanh"
              className={`flex h-7 items-center justify-center gap-1 rounded-lg bg-[var(--bg-surface)] text-[11px] font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-surface-2)] hover:text-[var(--text-primary)] ${
                showCommandKeycap ? 'px-2' : 'w-7'
              }`}
            >
              <Command className="h-3 w-3 shrink-0" />
              {showCommandKeycap && <span className="font-mono">K</span>}
            </button>
          </PrismTooltip>

          {onToggleUiXRay && (showXRayShortcut || uiXRayActive) && (
            <PrismTooltip
              label={uiXRayActive ? 'Thoát chế độ Soi giao diện' : 'Soi nút & Badge (UI X-Ray)'}
              description="Rê chuột hoặc bấm nút/badge bất kỳ để xem giải thích mà không bấm nhầm"
              shortcut="⌘⇧/"
              guideId="titlebar-xray-toggle"
            >
              <button
                type="button"
                data-ui-guide="titlebar-xray-toggle"
                data-ui-xray-hud="true"
                onClick={onToggleUiXRay}
                aria-pressed={uiXRayActive}
                aria-label={
                  uiXRayActive ? 'Thoát chế độ Soi giao diện' : 'Bật chế độ Soi nút & Badge (UI X-Ray)'
                }
                className={`flex h-7 w-7 items-center justify-center rounded-lg transition-colors ${
                  uiXRayActive
                    ? 'bg-violet-600 text-white shadow-xs hover:bg-violet-500'
                    : 'bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:bg-[var(--bg-surface-2)] hover:text-violet-700 dark:hover:text-violet-300'
                }`}
              >
                <ScanEye className="h-3.5 w-3.5" />
              </button>
            </PrismTooltip>
          )}

          {showHelpShortcut && (
            <PrismTooltip
              label="Trung tâm Hướng dẫn & Từ điển UI"
              description="Lộ trình 5 phút, Từ điển Nút/Badge/Icon & Phím tắt"
              shortcut="?"
              guideId="titlebar-guide-hub"
            >
              <button
                type="button"
                data-tour="btn-guide"
                data-ui-guide="titlebar-guide-hub"
                onClick={onOpenShortcutsHelp}
                className="flex h-7 w-7 items-center justify-center rounded-lg bg-[var(--bg-surface)] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-surface-2)] hover:text-violet-700 dark:hover:text-violet-300"
                aria-label="Mở Trung tâm Hướng dẫn và Phím tắt"
              >
                <HelpCircle className="h-3.5 w-3.5" />
              </button>
            </PrismTooltip>
          )}

          {/* 2. Unified Environment & Settings Popover */}
          <div
            className="relative"
            ref={settingsRef}
            data-no-drag
            data-tauri-drag-region="false"
          >
            <PrismTooltip
              label="Cài đặt & Môi trường"
              description={`Động cơ: ${currentProviderMeta.shortLabel} · Editor, Rule Studio & Giao diện`}
              guideId="titlebar-settings"
              disabled={settingsOpen}
            >
              <button
                type="button"
                data-ui-guide="titlebar-settings"
                onClick={() => setSettingsOpen((v) => !v)}
                aria-expanded={settingsOpen}
                aria-haspopup="menu"
                aria-label="Cài đặt & Môi trường"
                className={`flex h-7 items-center gap-1.5 rounded-lg px-2 text-xs font-medium transition-colors ${
                  settingsOpen
                    ? 'bg-[var(--bg-active)] text-[var(--text-primary)]'
                    : 'bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:bg-[var(--bg-surface-2)] hover:text-[var(--text-primary)]'
                }`}
              >
                <SlidersHorizontal className="h-3.5 w-3.5 shrink-0" />
                <span
                  className={`h-2 w-2 shrink-0 rounded-full ${
                    hasExceededBudget
                      ? 'bg-rose-500'
                      : hasWarningBudget
                        ? 'bg-amber-500'
                        : isProviderReady(provider)
                          ? currentProviderMeta.dotClass
                          : 'bg-amber-500'
                  }`}
                />
                {!activeRun && showLaunchpadProviderLabel && (
                  <span className="whitespace-nowrap text-[11px] font-medium text-[var(--text-primary)]">
                    {currentProviderMeta.shortLabel}
                  </span>
                )}
                <ChevronDown
                  className={`h-3 w-3 shrink-0 text-[var(--text-muted)] transition-transform duration-150 ${
                    settingsOpen ? 'rotate-180' : ''
                  }`}
                />
              </button>
            </PrismTooltip>

            <MotionPopover
              open={settingsOpen}
              align="right"
              className="prism-modal absolute right-0 top-9 z-50 flex max-h-[calc(100vh-4rem)] w-80 flex-col gap-2 overflow-y-auto rounded-2xl p-2 shadow-xl"
            >
                {/* Section 1: Động cơ AI mặc định */}
                <div className="rounded-xl bg-[var(--bg-canvas)]/65 p-1.5">
                  <div className="flex items-center justify-between px-1.5 pb-1.5 pt-0.5">
                    <span className="text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                      Động cơ AI mặc định
                    </span>
                    <span className="font-mono text-[10px] text-[var(--text-secondary)]">
                      {currentProviderMeta.shortLabel}
                    </span>
                  </div>
                  <div className="grid grid-cols-2 gap-1">
                    {PROVIDERS.map((p) => {
                      const meta = PROVIDER_META[p];
                      const ready = isProviderReady(p);
                      const selected = p === provider;
                      return (
                        <button
                          key={p}
                          type="button"
                          disabled={!ready}
                          title={
                            !ready
                              ? 'Chưa cài CLI trên máy — bấm vào badge trạng thái ở trang chủ để xem lệnh cài'
                              : `${meta.label} — ${meta.description}`
                          }
                          onClick={() => {
                            if (!ready) return;
                            onChangeProvider(p);
                          }}
                          className={`flex items-center justify-between gap-1.5 rounded-lg px-2.5 py-2 text-left transition-colors ${
                            !ready
                              ? 'cursor-not-allowed bg-[var(--bg-surface)]/40 opacity-50'
                              : selected
                                ? 'bg-[var(--bg-active)] text-[var(--text-primary)]'
                                : 'bg-[var(--bg-surface)]/80 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                          }`}
                        >
                          <div className="flex min-w-0 items-center gap-1.5">
                            <span
                              className={`h-2 w-2 shrink-0 rounded-full ${
                                ready ? meta.dotClass : 'bg-slate-400/60'
                              }`}
                            />
                            <div className="min-w-0">
                              <div className="flex items-center gap-1 text-[11.5px] font-medium text-[var(--text-primary)]">
                                <span className="truncate">{meta.shortLabel}</span>
                                {meta.usesAi && <AiBadge size="xs" hideIcon />}
                              </div>
                              {!ready && (
                                <div className="text-[9.5px] font-medium text-amber-700 dark:text-amber-300">
                                  Chưa cài CLI
                                </div>
                              )}
                            </div>
                          </div>
                          {selected && ready && (
                            <Check className="h-3.5 w-3.5 shrink-0 text-violet-700 dark:text-violet-300" />
                          )}
                        </button>
                      );
                    })}
                  </div>
                  <p className="px-1.5 pt-1.5 text-[10.5px] leading-snug text-[var(--text-muted)]">
                    {currentProviderMeta.description}
                  </p>
                  {onOpenAiModels && (
                    <button
                      type="button"
                      aria-label="Model mặc định"
                      onClick={() => {
                        setSettingsOpen(false);
                        onOpenAiModels();
                      }}
                      className="mt-1.5 flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-xs text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                    >
                      <span className="min-w-0">
                        <span className="block font-medium text-[var(--text-primary)]">Model mặc định</span>
                        <span
                          className="block truncate text-[10px] text-[var(--text-muted)]"
                          title={aiModelSummary}
                        >
                          {aiModelSummary}
                        </span>
                      </span>
                      <ArrowRight aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
                    </button>
                  )}
                </div>

                {/* Section 2: Editor mặc định (phím O) */}
                {installedEditors.length > 0 && onSelectEditor && (
                  <div className="rounded-xl bg-[var(--bg-canvas)]/65 p-1.5">
                    <div className="flex items-center justify-between px-1.5 pb-1.5 pt-0.5">
                      <span className="inline-flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                        <Code2 className="h-3 w-3 text-cyan-700 dark:text-cyan-300" />
                        Editor mặc định
                      </span>
                      <span
                        className="text-[10px] text-[var(--text-muted)]"
                        title="Nhấn phím O khi xem diff để mở file trong editor mặc định"
                      >
                        Phím O
                      </span>
                    </div>
                    <div className="grid grid-cols-2 gap-1">
                      {installedEditors.map((ed) => {
                        const isSelected = ed.id === effectiveSelectedEditor;
                        return (
                          <button
                            key={ed.id}
                            type="button"
                            onClick={() => onSelectEditor(ed.id)}
                            className={`flex items-center justify-between gap-1.5 rounded-lg px-2.5 py-1.5 text-left text-[11.5px] transition-colors last:odd:col-span-2 ${
                              isSelected
                                ? 'bg-[var(--bg-active)] font-semibold text-violet-700 dark:text-violet-200'
                                : 'bg-[var(--bg-surface)]/80 font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                            }`}
                          >
                            <span className="truncate">{ed.label}</span>
                            {isSelected && (
                              <Check className="h-3.5 w-3.5 shrink-0 text-violet-700 dark:text-violet-300" />
                            )}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}

                {/* Section 3: Công cụ & Hiển thị */}
                <div className="rounded-xl bg-[var(--bg-canvas)]/65 p-1">
                  <div className="px-2 pb-1 pt-1 text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                    Công cụ &amp; Hiển thị
                  </div>
                  <div className="flex flex-col gap-0.5">
                    <button
                      type="button"
                      onClick={() => {
                        onOpenRuleStudio();
                        setSettingsOpen(false);
                      }}
                      className="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-xs text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <BookOpenCheck className="h-3.5 w-3.5 shrink-0 text-violet-700 dark:text-violet-300" />
                        <span className="truncate font-medium text-[var(--text-primary)]">
                          Rule Studio
                        </span>
                        <span className="truncate font-mono text-[10px] text-[var(--text-muted)]">
                          CLAUDE.md · ast-grep
                        </span>
                      </span>
                    </button>

                    {onOpenAiBudget && (
                      <button
                        type="button"
                        onClick={() => {
                          onOpenAiBudget();
                          setSettingsOpen(false);
                        }}
                        className="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-xs text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          <Wallet className="h-3.5 w-3.5 shrink-0 text-emerald-700 dark:text-emerald-300" />
                          <span className="truncate font-medium text-[var(--text-primary)]">
                            Hạn mức &amp; Chi phí AI
                          </span>
                        </span>
                        <span
                          className={`shrink-0 rounded-full px-1.5 py-0.5 font-mono text-[10px] font-semibold tabular-nums ${
                            hasExceededBudget
                              ? 'bg-rose-500/16 text-rose-700 dark:text-rose-300'
                              : hasWarningBudget
                                ? 'bg-amber-500/16 text-amber-800 dark:text-amber-300'
                                : 'bg-[var(--bg-surface-2)] text-[var(--text-secondary)]'
                          }`}
                        >
                          {aiBudgetStatus
                            ? aiBudgetStatus.settings.monthlyLimitUsd > 0
                              ? `${formatUsd(aiBudgetStatus.monthUsage.costUsd)}/${formatUsd(aiBudgetStatus.settings.monthlyLimitUsd)}`
                              : formatUsd(aiBudgetStatus.monthUsage.costUsd)
                            : 'Quota'}
                        </span>
                      </button>
                    )}

                    <button
                      type="button"
                      onClick={onToggleTheme}
                      className="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-xs text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        {theme === 'dark' ? (
                          <Moon className="h-3.5 w-3.5 shrink-0 text-violet-700 dark:text-violet-300" />
                        ) : (
                          <Sun className="h-3.5 w-3.5 shrink-0 text-amber-700 dark:text-amber-300" />
                        )}
                        <span className="truncate">
                          Giao diện:{' '}
                          <span className="font-medium text-[var(--text-primary)]">
                            {theme === 'dark' ? 'Obsidian Dark' : 'Apple Daylight Light'}
                          </span>
                        </span>
                      </span>
                      <span className="shrink-0 rounded-md bg-[var(--bg-surface-2)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--text-secondary)]">
                        Đổi
                      </span>
                    </button>

                    {activeRun && onToggleZenMode && (
                      <button
                        type="button"
                        onClick={onToggleZenMode}
                        className="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-xs text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          {zenMode ? (
                            <Minimize2 className="h-3.5 w-3.5 shrink-0 text-emerald-700 dark:text-emerald-300" />
                          ) : (
                            <Maximize2 className="h-3.5 w-3.5 shrink-0 text-[var(--text-secondary)]" />
                          )}
                          <span className="truncate font-medium text-[var(--text-primary)]">
                            Chế độ tập trung Zen
                          </span>
                        </span>
                        {zenMode ? (
                          <span className="shrink-0 rounded-full bg-emerald-500/18 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-700 dark:text-emerald-300">
                            Đang bật
                          </span>
                        ) : (
                          <kbd className="shrink-0 rounded bg-[var(--bg-surface-2)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                            Z
                          </kbd>
                        )}
                      </button>
                    )}

                    {onToggleDetailedHints && (
                      <button
                        type="button"
                        onClick={onToggleDetailedHints}
                        className="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-xs text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          <Sparkles
                            className={`h-3.5 w-3.5 shrink-0 ${
                              detailedHintsEnabled
                                ? 'text-emerald-700 dark:text-emerald-300'
                                : 'text-[var(--text-muted)]'
                            }`}
                          />
                          <span className="truncate font-medium text-[var(--text-primary)]">
                            Gợi ý chi tiết khi rê chuột
                          </span>
                        </span>
                        <span
                          className={`shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-semibold ${
                            detailedHintsEnabled
                              ? 'bg-emerald-500/18 text-emerald-700 dark:text-emerald-300'
                              : 'bg-[var(--bg-surface-2)] text-[var(--text-muted)]'
                          }`}
                        >
                          {detailedHintsEnabled ? 'Đang bật' : 'Đang tắt'}
                        </span>
                      </button>
                    )}

                    {onToggleUiXRay && (
                      <button
                        type="button"
                        onClick={() => {
                          setSettingsOpen(false);
                          onToggleUiXRay();
                        }}
                        className="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-xs text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          <ScanEye className="h-3.5 w-3.5 shrink-0 text-violet-700 dark:text-violet-300" />
                          <span className="truncate font-medium text-[var(--text-primary)]">
                            Soi nút &amp; Badge (UI X-Ray)
                          </span>
                        </span>
                        {uiXRayActive ? (
                          <span className="shrink-0 rounded-full bg-violet-500/18 px-1.5 py-0.5 text-[10px] font-semibold text-violet-700 dark:text-violet-300">
                            Đang bật
                          </span>
                        ) : (
                          <kbd className="shrink-0 rounded bg-[var(--bg-surface-2)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                            ⌘⇧/
                          </kbd>
                        )}
                      </button>
                    )}

                    {onOpenUiDictionary && (
                      <button
                        type="button"
                        onClick={() => {
                          onOpenUiDictionary();
                          setSettingsOpen(false);
                        }}
                        className="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-xs text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          <HelpCircle className="h-3.5 w-3.5 shrink-0 text-cyan-700 dark:text-cyan-300" />
                          <span className="truncate font-medium text-[var(--text-primary)]">
                            Từ điển Nút, Badge &amp; Icon
                          </span>
                        </span>
                        <span className="shrink-0 rounded-md bg-cyan-500/14 px-1.5 py-0.5 text-[10px] font-semibold text-cyan-700 dark:text-cyan-300">
                          Tra cứu
                        </span>
                      </button>
                    )}

                    <button
                      type="button"
                      onClick={() => {
                        onOpenShortcutsHelp();
                        setSettingsOpen(false);
                      }}
                      className="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-xs text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <HelpCircle className="h-3.5 w-3.5 shrink-0 text-sky-700 dark:text-sky-300" />
                        <span className="truncate font-medium text-[var(--text-primary)]">
                          Hướng dẫn &amp; Phím tắt
                        </span>
                      </span>
                      <kbd className="shrink-0 rounded bg-[var(--bg-surface-2)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                        ?
                      </kbd>
                    </button>

                    {onStartTour && (
                      <button
                        type="button"
                        onClick={() => {
                          onStartTour();
                          setSettingsOpen(false);
                        }}
                        className="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-xs text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          <Network className="h-3.5 w-3.5 shrink-0 text-violet-700 dark:text-violet-300" />
                          <span className="truncate font-medium text-[var(--text-primary)]">
                            Tour tương tác 6 bước
                          </span>
                        </span>
                        <span className="shrink-0 rounded-md bg-violet-500/14 px-1.5 py-0.5 text-[10px] font-semibold text-violet-700 dark:text-violet-300">
                          60s
                        </span>
                      </button>
                    )}
                  </div>
                </div>

                {/* Section 5: Hệ thống, Mobile Companion & Chẩn đoán */}
                {(onCheckUpdate || onCopyDiagnostics || onOpenCompanionPairing) && (
                  <div className="rounded-xl bg-[var(--bg-canvas)]/65 p-1.5">
                    <div className="flex items-center justify-between px-1.5 pb-1 pt-0.5">
                      <span className="text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                        Hệ thống &amp; Chẩn đoán
                      </span>
                      <span className="font-mono text-[10px] text-[var(--text-muted)]">
                        v{cleanAppVersion}
                      </span>
                    </div>
                    <div className="space-y-0.5">
                      {onOpenCompanionPairing && (
                        <button
                          type="button"
                          onClick={() => {
                            onOpenCompanionPairing();
                            setSettingsOpen(false);
                          }}
                          className="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-xs text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                        >
                          <span className="flex min-w-0 items-center gap-2">
                            <Smartphone className="h-3.5 w-3.5 shrink-0 text-violet-700 dark:text-violet-300" />
                            <span className="truncate font-medium text-[var(--text-primary)]">
                              Ghép đôi Mobile (iOS / Android)
                            </span>
                          </span>
                          <span
                            className={`shrink-0 rounded-md px-1.5 py-0.5 text-[10px] font-semibold ${
                              companionDeviceCount > 0
                                ? 'bg-emerald-500/16 text-emerald-700 dark:text-emerald-300'
                                : companionRunning
                                  ? 'bg-violet-500/14 text-violet-700 dark:text-violet-300'
                                  : 'bg-[var(--bg-surface-2)] text-[var(--text-muted)]'
                            }`}
                          >
                            {companionDeviceCount > 0
                              ? `${companionDeviceCount} thiết bị`
                              : companionRunning
                                ? 'Đang bật'
                                : 'QR'}
                          </span>
                        </button>
                      )}
                      {(onCheckUpdate || onOpenUpdateModal) && (() => {
                        const activeUpdate = updateState?.update ?? null;
                        const phase = updateState?.phase ?? 'idle';
                        const isBusyCheck = checkingUpdate || phase === 'checking';
                        const isDl = phase === 'downloading';
                        const isReady = phase === 'ready-to-restart';
                        const isInst = phase === 'installing';
                        const hasOpenableUpdate =
                          Boolean(activeUpdate) &&
                          (phase === 'available' || isDl || isReady || isInst || phase === 'error');
                        const ver = activeUpdate?.version.replace(/^v/i, '');
                        const pct = updateState?.progress?.percent;

                        const label = isInst
                          ? `Đang cài đặt v${ver}…`
                          : isReady
                            ? `Sẵn sàng cài PrismReview v${ver}`
                            : isDl
                              ? `Đang tải PrismReview v${ver}…`
                              : hasOpenableUpdate && ver
                                ? `Có bản mới PrismReview v${ver}`
                                : isBusyCheck
                                  ? 'Đang kiểm tra cập nhật…'
                                  : 'Kiểm tra cập nhật';

                        const badgeText = isInst
                          ? 'Cài…'
                          : isReady
                            ? 'Khởi động lại'
                            : isDl
                              ? pct !== null && pct !== undefined
                                ? `${pct}%`
                                : 'Tải…'
                              : hasOpenableUpdate && ver
                                ? `v${ver}`
                                : 'Auto';

                        const badgeClass =
                          isReady || (hasOpenableUpdate && !isDl && !isInst)
                            ? 'bg-emerald-500/16 font-semibold text-emerald-700 dark:text-emerald-300'
                            : isDl || isInst
                              ? 'bg-violet-500/16 font-semibold text-violet-700 dark:text-violet-300 tabular-nums'
                              : 'bg-[var(--bg-surface-2)] text-[var(--text-muted)]';

                        return (
                          <button
                            type="button"
                            disabled={isBusyCheck && !hasOpenableUpdate}
                            onClick={() => {
                              if (hasOpenableUpdate && onOpenUpdateModal) {
                                onOpenUpdateModal();
                              } else {
                                onCheckUpdate?.();
                              }
                              setSettingsOpen(false);
                            }}
                            className="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-xs text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-60"
                          >
                            <span className="flex min-w-0 items-center gap-2">
                              {isBusyCheck || isDl || isInst ? (
                                <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-violet-700 dark:text-violet-300" />
                              ) : isReady ? (
                                <RefreshCw className="h-3.5 w-3.5 shrink-0 text-emerald-700 dark:text-emerald-300" />
                              ) : (
                                <Download className="h-3.5 w-3.5 shrink-0 text-emerald-700 dark:text-emerald-300" />
                              )}
                              <span className="truncate font-medium text-[var(--text-primary)]">
                                {label}
                              </span>
                            </span>
                            <span className={`shrink-0 rounded-md px-1.5 py-0.5 text-[10px] ${badgeClass}`}>
                              {badgeText}
                            </span>
                          </button>
                        );
                      })()}

                      {onCopyDiagnostics && (
                        <button
                          type="button"
                          onClick={() => {
                            onCopyDiagnostics();
                            setSettingsOpen(false);
                          }}
                          className="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-xs text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                        >
                          <span className="flex min-w-0 items-center gap-2">
                            <Bug className="h-3.5 w-3.5 shrink-0 text-amber-700 dark:text-amber-300" />
                            <span className="truncate font-medium text-[var(--text-primary)]">
                              Sao chép báo cáo lỗi (Diagnostics)
                            </span>
                          </span>
                          <span className="shrink-0 rounded-md bg-[var(--bg-surface-2)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]">
                            Log
                          </span>
                        </button>
                      )}
                    </div>
                  </div>
                )}
            </MotionPopover>
          </div>

          {activeRun && reviewAction && (
            <div className="ml-0.5 flex shrink-0 items-center gap-1">
              <PrismTooltip label={reviewAction.label} guideId="titlebar-export">
                <button
                  type="button"
                  data-tour="btn-export"
                  data-ui-guide="titlebar-export"
                  onClick={reviewAction.onClick}
                  disabled={reviewAction.disabled || reviewAction.busy}
                  aria-label={reviewAction.label}
                  className={`prism-btn-glow prism-pressable flex h-7 items-center justify-center gap-1.5 rounded-lg text-xs font-semibold disabled:opacity-50 ${
                    showReviewLabel ? 'px-2.5' : 'px-2'
                  }`}
                >
                  <ReviewActionIcon className={`h-3.5 w-3.5 shrink-0 ${reviewAction.busy ? 'animate-spin' : ''}`} />
                  {showReviewLabel && <span className="whitespace-nowrap">{reviewAction.label}</span>}
                </button>
              </PrismTooltip>
              <div ref={reviewExtrasRef} className="relative">
                <button
                  type="button"
                  aria-label="Tùy chọn review"
                  aria-expanded={reviewExtrasOpen}
                  title="Tùy chọn review"
                  onClick={() => setReviewExtrasOpen((open) => !open)}
                  className="flex h-7 w-7 items-center justify-center rounded-lg text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                >
                  <MoreHorizontal className="h-4 w-4" />
                </button>
                <MotionPopover
                  open={reviewExtrasOpen}
                  className="prism-modal absolute right-0 top-8 z-[70] w-60 rounded-xl p-1 shadow-xl"
                >
                  {markAllViewedCount > 0 && onMarkAllViewed && (
                    <button
                      type="button"
                      onClick={() => { setReviewExtrasOpen(false); onMarkAllViewed(); }}
                      className="flex w-full items-center gap-2 rounded-lg px-2 py-2 text-left text-xs hover:bg-[var(--bg-hover)]"
                    >
                      <CheckCheck aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
                      <span>Đánh dấu đã xem tất cả ({markAllViewedCount})</span>
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => { setReviewExtrasOpen(false); onOpenExportModal(); }}
                    className="flex w-full items-center gap-2 rounded-lg px-2 py-2 text-left text-xs hover:bg-[var(--bg-hover)]"
                  >
                    <Send className="h-3.5 w-3.5" /> Xuất Review
                  </button>
                  <button
                    type="button"
                    onClick={() => { setReviewExtrasOpen(false); onOpenFixPrompt(); }}
                    className="flex w-full items-center gap-2 rounded-lg px-2 py-2 text-left text-xs hover:bg-[var(--bg-hover)]"
                  >
                    <Copy className="h-3.5 w-3.5" /> Copy Fix Prompt
                  </button>
                </MotionPopover>
              </div>
            </div>
          )}

          {/* 4. Borderless Windows & Linux Window Controls */}
          {inTauri && !isMacDesktop && (
            <div className="ml-1 flex shrink-0 items-center gap-0.5">
              <span
                aria-hidden="true"
                className="mr-1 h-3.5 w-px shrink-0 rounded-full bg-[var(--text-muted)]/20"
              />
              <button
                type="button"
                onClick={() => void handleWindowAction('minimize')}
                aria-label="Thu nhỏ cửa sổ"
                title="Thu nhỏ"
                className="flex h-7 w-7 items-center justify-center rounded-lg text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <Minus className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => void handleWindowAction('toggle-maximize')}
                aria-label={windowMaximized ? 'Khôi phục cửa sổ' : 'Phóng to cửa sổ'}
                title={windowMaximized ? 'Khôi phục' : 'Phóng to'}
                className="flex h-7 w-7 items-center justify-center rounded-lg text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                {windowMaximized ? (
                  <svg
                    width="12"
                    height="12"
                    viewBox="0 0 12 12"
                    fill="none"
                    aria-hidden="true"
                  >
                    <rect
                      x="2"
                      y="3.75"
                      width="6.25"
                      height="6.25"
                      rx="1"
                      stroke="currentColor"
                      strokeWidth="1.2"
                    />
                    <path
                      d="M4 3.75V2.75C4 2.34 4.34 2 4.75 2H9.25C9.66 2 10 2.34 10 2.75V7.25C10 7.66 9.66 8 9.25 8H8.25"
                      stroke="currentColor"
                      strokeWidth="1.2"
                    />
                  </svg>
                ) : (
                  <Square className="h-3 w-3" />
                )}
              </button>
              <button
                type="button"
                onClick={() => void handleWindowAction('close')}
                aria-label="Đóng cửa sổ"
                title="Đóng"
                className="flex h-7 w-7 items-center justify-center rounded-lg text-[var(--text-secondary)] transition-colors hover:bg-rose-500/20 hover:text-rose-500"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}
        </div>
      </header>
    );
  }
);

TitleBar.displayName = 'TitleBar';
