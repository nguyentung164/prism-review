import React, { useEffect, useRef, useState } from 'react';
import {
  ArrowUp,
  BookOpenCheck,
  Brain,
  Bug,
  Check,
  ChevronDown,
  Code2,
  Command,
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
  Moon,
  Network,
  PanelLeft,
  PanelRight,
  Play,
  Radio,
  RefreshCw,
  Scale,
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
import type { VerificationStudioTab } from './VerificationStudioModal';

export type WorkspacePage = 'review' | 'briefing' | 'verification';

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
  acceptedCount: number;
  backgroundScanning?: boolean;
  backgroundProgressPercent?: number;
  onShowScanProgress?: () => void;
  rescanning?: boolean;
  onRescanRun?: () => void;
  onResumeRun?: () => void;
  showSidebar: boolean;
  onToggleSidebar: () => void;
  showInspector: boolean;
  onToggleInspector: () => void;
  zenMode?: boolean;
  onToggleZenMode?: () => void;
  onGoHome: () => void;
  onOpenRuleStudio: () => void;
  onOpenCommandPalette: () => void;
  onOpenShortcutsHelp: () => void;
  onStartTour?: () => void;
  onOpenExportModal: () => void;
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
}

const PROVIDERS: ReviewProvider[] = ['ast-only', 'claude-cli', 'codex-cli', 'both'];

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
    acceptedCount,
    backgroundScanning = false,
    backgroundProgressPercent,
    onShowScanProgress,
    rescanning = false,
    onRescanRun,
    onResumeRun,
    showSidebar,
    onToggleSidebar,
    showInspector,
    onToggleInspector,
    zenMode = false,
    onToggleZenMode,
    onGoHome,
    onOpenRuleStudio,
    onOpenCommandPalette,
    onOpenShortcutsHelp,
    onStartTour,
    onOpenExportModal,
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
    onOpenCrossExam,
    crossExamConsensusCount = 0,
    crossExamMode = null,
    onOpenPrHealer,
    onOpenWalkthrough,
    slopScore = null,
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
    isolatingActiveRun = false
  }) => {
    const [settingsOpen, setSettingsOpen] = useState(false);
    const [aiStudioOpen, setAiStudioOpen] = useState(false);
    const [windowFocused, setWindowFocused] = useState(true);
    const [windowMaximized, setWindowMaximized] = useState(false);
    const settingsRef = useRef<HTMLDivElement | null>(null);
    const aiStudioRef = useRef<HTMLDivElement | null>(null);
    const inTauri = isTauri();
    const isMacDesktop =
      inTauri &&
      typeof navigator !== 'undefined' &&
      /mac/i.test(`${navigator.platform ?? ''} ${navigator.userAgent ?? ''}`);

    useEffect(() => {
      if (!inTauri) return;
      const onFocus = () => setWindowFocused(true);
      const onBlur = () => setWindowFocused(false);
      window.addEventListener('focus', onFocus);
      window.addEventListener('blur', onBlur);

      let unlisten: (() => void) | undefined;
      void import('@tauri-apps/api/window')
        .then(async ({ getCurrentWindow }) => {
          const win = getCurrentWindow();
          const syncMax = async () => {
            try {
              const [max, full] = await Promise.all([win.isMaximized(), win.isFullscreen()]);
              setWindowMaximized(max || full);
            } catch {
              // ignore
            }
          };
          await syncMax();
          unlisten = await win.onResized(() => {
            void syncMax();
          });
        })
        .catch(() => {});

      return () => {
        window.removeEventListener('focus', onFocus);
        window.removeEventListener('blur', onBlur);
        if (unlisten) unlisten();
      };
    }, [inTauri]);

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
          await win.toggleMaximize();
        }
      } catch {
        // ignore outside desktop runtime
      }
    };

    useEffect(() => {
      if (!settingsOpen && !aiStudioOpen) return;
      const onDocClick = (e: MouseEvent) => {
        const target = e.target as Node;
        if (settingsOpen && settingsRef.current && !settingsRef.current.contains(target)) {
          setSettingsOpen(false);
        }
        if (aiStudioOpen && aiStudioRef.current && !aiStudioRef.current.contains(target)) {
          setAiStudioOpen(false);
        }
      };
      const onKeyDown = (e: KeyboardEvent) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          setSettingsOpen(false);
          setAiStudioOpen(false);
        }
      };
      window.addEventListener('mousedown', onDocClick);
      window.addEventListener('keydown', onKeyDown, true);
      return () => {
        window.removeEventListener('mousedown', onDocClick);
        window.removeEventListener('keydown', onKeyDown, true);
      };
    }, [settingsOpen, aiStudioOpen]);

    const hasAiStudioMenu = Boolean(
      onOpenCrossExam || onOpenPrHealer || onOpenWalkthrough || onOpenTeamMemory || onOpenAutopilot
    );

    const installedEditors = editors ? editors.filter((e) => e.installed) : [];
    const effectiveSelectedEditor = selectedEditor ?? installedEditors[0]?.id;
    const currentProviderMeta = PROVIDER_META[provider];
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

    const handleWindowMouseDown = (e: React.MouseEvent<HTMLElement>) => {
      if (!inTauri || e.button !== 0 || e.detail >= 2) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest('button, a, input, select, textarea, [role="button"], [role="menuitem"], [role="tab"]')) {
        return;
      }
      void import('@tauri-apps/api/window')
        .then(({ getCurrentWindow }) => getCurrentWindow().startDragging())
        .catch(() => {});
    };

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

    return (
      <header
        data-tauri-drag-region
        onMouseDown={handleWindowMouseDown}
        onDoubleClick={(e) => {
          if (!inTauri) return;
          const target = e.target as HTMLElement | null;
          if (target?.closest('button, a, input, [role="button"]')) return;
          void handleWindowAction('toggle-maximize');
        }}
        className="prism-glass relative z-50 flex h-10 shrink-0 items-center justify-between gap-2 px-3.5 select-none"
      >
        {/* Left & Center-Left: Borderless macOS Traffic Lights, Brand, Clean PR Breadcrumb & Active Studio Pills */}
        <div
          data-tauri-drag-region
          className="flex min-w-0 flex-1 items-center gap-1.5 sm:gap-2"
        >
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
            <button
              type="button"
              data-tour="titlebar-home"
              onClick={onGoHome}
              title="Về trang chủ Launchpad"
              className="group flex h-7 shrink-0 items-center gap-2 rounded-lg px-1.5 transition-colors hover:bg-[var(--bg-hover)]"
            >
              <PrismLogoMark
                size={19}
                className="transition-transform duration-200 group-hover:scale-105"
              />
              <span
                className={
                  activeRun
                    ? 'hidden text-[13px] font-semibold tracking-tight text-[var(--text-primary)] xl:inline'
                    : 'text-[13px] font-semibold tracking-tight text-[var(--text-primary)]'
                }
              >
                PrismReview
              </span>
            </button>
            <button
              type="button"
              onClick={() => {
                if (hasActiveUpdate && onOpenUpdateModal) {
                  onOpenUpdateModal();
                } else {
                  onCheckUpdate?.();
                }
              }}
              disabled={isCheckingAppUpdate && !hasActiveUpdate}
              title={
                hasActiveUpdate && activeUpdateVersion
                  ? `Đang dùng v${cleanAppVersion} · Có bản mới v${activeUpdateVersion} — bấm để xem & cập nhật`
                  : `PrismReview v${cleanAppVersion} — bấm để kiểm tra cập nhật`
              }
              className={`h-5 shrink-0 items-center gap-1 rounded-md px-1.5 font-mono text-[10px] font-medium tabular-nums transition-colors disabled:opacity-65 ${
                activeRun ? 'hidden xl:inline-flex' : 'inline-flex'
              } ${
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
          </div>

          {activeRun && (
            <>
              <span className="shrink-0 text-[var(--text-muted)]/55">/</span>
              <span
                className="max-w-[115px] shrink-0 truncate text-xs font-medium text-[var(--text-secondary)] lg:max-w-[140px] xl:max-w-[165px]"
                title={activeRun.repoPath || activeRun.repoName}
              >
                {activeRun.repoName}
              </span>
              <span className="shrink-0 text-[var(--text-muted)]/55">/</span>

              {/* Clean PR Breadcrumb Pill with generous truncation */}
              <div
                className="flex h-7 min-w-0 max-w-[175px] items-center gap-1.5 rounded-lg bg-[var(--bg-surface)] px-2.5 text-xs shadow-xs lg:max-w-[230px] xl:max-w-[340px] 2xl:max-w-[460px]"
                title={
                  activeRun.pr.number
                    ? `#${activeRun.pr.number} ${activeRun.pr.title}`
                    : activeRun.pr.title
                }
              >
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

              {/* Center-Left Active-Run Workspace Page Switcher + AI Studio */}
              <div className="ml-0.5 flex shrink-0 items-center gap-1.5">
                <div
                  role="tablist"
                  aria-label="Trang làm việc PR"
                  className="inline-flex h-7 shrink-0 items-center gap-0.5 rounded-lg bg-[var(--bg-surface)] p-0.5 shadow-xs"
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={activeWorkspacePage === 'review'}
                    onClick={() => onSelectWorkspacePage?.('review')}
                    title="Trang Code Diff & Triage 3 cột"
                    className={`inline-flex h-6 shrink-0 items-center gap-1.5 rounded-md px-2 text-[11.5px] font-medium transition-all ${
                      activeWorkspacePage === 'review'
                        ? 'bg-[var(--bg-active)] font-semibold text-[var(--text-primary)] shadow-xs'
                        : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    <FileDiff className="h-3.5 w-3.5 shrink-0 text-indigo-600 dark:text-indigo-300" />
                    <span className="hidden whitespace-nowrap lg:inline">Code Diff</span>
                  </button>

                  {onOpenArchitectureGraph && (
                    <button
                      type="button"
                      role="tab"
                      aria-selected={activeWorkspacePage === 'briefing'}
                      data-tour="btn-archify"
                      onClick={onOpenArchitectureGraph}
                      title="Trang Sơ đồ Kiến trúc & Blast Radius (phím G)"
                      className={`inline-flex h-6 shrink-0 items-center gap-1.5 rounded-md px-2 text-[11.5px] font-medium transition-all ${
                        activeWorkspacePage === 'briefing'
                          ? 'bg-violet-500/18 font-semibold text-violet-800 shadow-xs dark:bg-violet-500/24 dark:text-violet-100'
                          : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                      }`}
                    >
                      <Network className="h-3.5 w-3.5 shrink-0 text-violet-700 dark:text-violet-300" />
                      <span className="hidden whitespace-nowrap md:inline">Sơ đồ</span>
                      {graphAlertCount > 0 && (
                        <span className="rounded-full bg-rose-500/18 px-1.5 py-0 font-mono text-[10px] font-semibold tabular-nums text-rose-700 dark:text-rose-300">
                          {graphAlertCount}
                        </span>
                      )}
                    </button>
                  )}

                  {onOpenVerificationStudio && (
                    <button
                      type="button"
                      role="tab"
                      aria-selected={activeWorkspacePage === 'verification'}
                      data-tour="btn-verification"
                      onClick={() => onOpenVerificationStudio('e2e')}
                      title="Trang Kiểm thử AI: E2E Runtime, Tự chữa Selector, Visual Diff & MCP (phím T)"
                      className={`inline-flex h-6 shrink-0 items-center gap-1.5 rounded-md px-2 text-[11.5px] font-medium transition-all ${
                        activeWorkspacePage === 'verification'
                          ? 'bg-cyan-500/20 font-semibold text-cyan-900 shadow-xs dark:bg-cyan-500/25 dark:text-cyan-100'
                          : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                      }`}
                    >
                      <FlaskConical className="h-3.5 w-3.5 shrink-0 text-cyan-700 dark:text-cyan-300" />
                      <span className="hidden whitespace-nowrap md:inline">
                        Kiểm thử<span className="hidden xl:inline"> AI</span>
                      </span>
                      {brokenSelectorCount > 0 && (
                        <span
                          className="rounded-full bg-rose-500/18 px-1.5 py-0 font-mono text-[10px] font-semibold tabular-nums text-rose-700 dark:bg-amber-500/22 dark:text-amber-300"
                          aria-label={`${brokenSelectorCount} selector E2E bị gãy`}
                          title={`${brokenSelectorCount} selector E2E bị gãy`}
                        >
                          {brokenSelectorCount}
                        </span>
                      )}
                    </button>
                  )}
                </div>

                {hasAiStudioMenu && (
                  <div className="relative" ref={aiStudioRef} data-no-drag>
                    <button
                      type="button"
                      onClick={() => {
                        setSettingsOpen(false);
                        setAiStudioOpen((v) => !v);
                      }}
                      aria-expanded={aiStudioOpen}
                      aria-haspopup="menu"
                      title="AI Studio — Thẩm phán AI, Tự chữa PR, Trình chiếu 60s, Team Memory & Autopilot"
                      className={`inline-flex h-7 shrink-0 items-center gap-1.5 rounded-lg px-2.5 text-[11.5px] font-medium transition-colors ${
                        aiStudioOpen
                          ? 'bg-[var(--bg-active)] text-violet-700 dark:text-violet-200'
                          : 'bg-violet-500/12 text-violet-800 hover:bg-violet-500/20 dark:bg-violet-500/15 dark:text-violet-200 dark:hover:bg-violet-500/24'
                      }`}
                    >
                      <Sparkles className="h-3.5 w-3.5 shrink-0 text-violet-700 dark:text-violet-300" />
                      <span className="hidden whitespace-nowrap md:inline">AI Studio</span>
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

                    {aiStudioOpen && (
                      <div
                        data-prism-popover="true"
                        role="menu"
                        className="prism-modal animate-fade-slide-up absolute left-0 top-9 z-50 flex w-80 flex-col gap-1 rounded-2xl p-1.5 shadow-xl"
                      >
                        <div className="px-2.5 pb-1 pt-1 text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                          Công cụ AI &amp; Tự động hóa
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
                                <span className="block truncate text-xs font-medium text-[var(--text-primary)]">
                                  Hội đồng Thẩm phán (Claude ↔ Codex)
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
                                <span className="block truncate text-xs font-medium text-[var(--text-primary)]">
                                  Tự chữa lành PR (Worktree Healer)
                                </span>
                                <span className="block truncate text-[10.5px] text-[var(--text-muted)]">
                                  Sửa lỗi &amp; kiểm tra tsc trong nhánh cô lập
                                </span>
                              </span>
                            </span>
                          </button>
                        )}

                        {onOpenWalkthrough && (
                          <button
                            type="button"
                            role="menuitem"
                            onClick={() => {
                              setAiStudioOpen(false);
                              onOpenWalkthrough();
                            }}
                            className="flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-2 text-left transition-colors hover:bg-[var(--bg-hover)]"
                          >
                            <span className="flex min-w-0 items-center gap-2.5">
                              <Play className="h-4 w-4 shrink-0 text-amber-700 dark:text-amber-300" />
                              <span className="min-w-0">
                                <span className="block truncate text-xs font-medium text-[var(--text-primary)]">
                                  Trình chiếu PR 60s &amp; AI Slop Radar
                                </span>
                                <span className="block truncate text-[10.5px] text-[var(--text-muted)]">
                                  Tóm tắt 5 chương &amp; đo điểm AI Slop
                                </span>
                              </span>
                            </span>
                            {typeof slopScore === 'number' && (
                              <span
                                className={`shrink-0 rounded-full px-1.5 py-0.5 font-mono text-[10px] font-semibold tabular-nums ${
                                  slopScore >= 55
                                    ? 'bg-rose-500/15 text-rose-700 dark:text-rose-300'
                                    : slopScore >= 25
                                      ? 'bg-amber-500/15 text-amber-800 dark:text-amber-300'
                                      : 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                                }`}
                              >
                                {slopScore}/100
                              </span>
                            )}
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
                      </div>
                    )}
                  </div>
                )}

                {liveWatchAvailable && onToggleLiveWatch && (
                  <button
                    type="button"
                    disabled={!canToggleLiveWatch}
                    onClick={() => {
                      if (!canToggleLiveWatch) return;
                      onToggleLiveWatch();
                    }}
                    title={
                      !canToggleLiveWatch
                        ? 'Live Watch khả dụng cho phiên Working Tree hoặc nhánh local'
                        : liveWatchActive
                          ? isWorkingTreeRun
                            ? 'Live Watch đang bật — tự động quét lại khi lưu file, git add hoặc git commit (bấm để tắt)'
                            : 'Live Watch đang bật — tự động quét lại khi có commit mới qua CLI trên nhánh này (bấm để tắt)'
                          : isWorkingTreeRun
                            ? 'Bật Live Watch — tự động quét lại Working Tree theo thời gian thực khi lưu file hoặc commit'
                            : 'Bật Live Watch — tự động quét lại khi có commit mới qua CLI trên nhánh này'
                    }
                    className={`inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full text-[11.5px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-45 ${
                      liveWatchActive
                        ? 'bg-emerald-500/15 px-2.5 text-emerald-700 hover:bg-emerald-500/22 dark:text-emerald-300'
                        : 'bg-[var(--bg-surface)] px-2 text-[var(--text-secondary)] hover:bg-[var(--bg-surface-2)] hover:text-[var(--text-primary)] xl:px-2.5'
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
                      <span className="flex shrink-0 items-center gap-1">
                        <span className="h-1.5 w-1.5 rounded-full bg-[var(--text-muted)]/60" />
                        <Radio className="h-3 w-3" />
                      </span>
                    )}
                    <span
                      className={
                        liveWatchActive
                          ? 'whitespace-nowrap'
                          : 'hidden whitespace-nowrap xl:inline'
                      }
                    >
                      Live Watch
                    </span>
                    {liveWatchActive && liveWatchResolvedDelta > 0 && (
                      <span className="rounded-full bg-emerald-500/22 px-1.5 py-0.5 font-mono text-[10px] font-bold tabular-nums text-emerald-800 dark:text-emerald-200">
                        -{liveWatchResolvedDelta} lỗi
                      </span>
                    )}
                  </button>
                )}

                {activeRun.status === 'paused-rate-limit' && onResumeRun && !backgroundScanning && (
                  <button
                    type="button"
                    onClick={onResumeRun}
                    title="Tiếp tục chạy các batch AI còn lại từ Checkpoint"
                    className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full bg-amber-500/16 px-2.5 text-[11px] font-semibold text-amber-800 transition-colors hover:bg-amber-500/24 dark:text-amber-300"
                  >
                    <RefreshCw className="h-3 w-3" />
                    <span className="whitespace-nowrap">Tiếp tục AI</span>
                  </button>
                )}

                {canRescan &&
                  (repoUpdateMeta ? (
                    <button
                      type="button"
                      disabled={rescanning}
                      onClick={onRescanRun}
                      title={repoUpdateMeta.title}
                      aria-label={repoUpdateMeta.label}
                      className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full bg-amber-500/18 px-2.5 text-[11px] font-semibold text-amber-800 ring-1 ring-inset ring-amber-500/35 transition-colors hover:bg-amber-500/26 disabled:opacity-50 dark:text-amber-200"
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
                  ) : (
                    <button
                      type="button"
                      disabled={rescanning}
                      onClick={onRescanRun}
                      title="Quét lại PR (Incremental Re-Review)"
                      aria-label="Quét lại PR (Incremental Re-Review)"
                      className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-[var(--bg-surface)] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-surface-2)] hover:text-[var(--text-primary)] disabled:opacity-50"
                    >
                      <RefreshCw className={`h-3.5 w-3.5 ${rescanning ? 'animate-spin' : ''}`} />
                    </button>
                  ))}

                {onOpenIsolatedWorkspace &&
                  (activeRun.isolatedWorkspace ? (
                    <button
                      type="button"
                      onClick={onOpenIsolatedWorkspace}
                      title={
                        isolatedWorkspaceLiveUrl
                          ? `Thư mục PR cô lập đang chạy tại ${isolatedWorkspaceLiveUrl} — Bấm để xem log, test hoặc xóa thư mục`
                          : `Thư mục PR cô lập: ${activeRun.isolatedWorkspace.workspacePath} — Bấm để cài đặt, chạy dev server, test hoặc xóa sau khi review xong`
                      }
                      className={`inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full px-2.5 text-[11px] font-semibold transition-colors ${
                        isolatedWorkspaceLiveUrl
                          ? 'bg-emerald-500/16 text-emerald-800 hover:bg-emerald-500/24 dark:text-emerald-200'
                          : 'bg-cyan-500/14 text-cyan-800 hover:bg-cyan-500/22 dark:text-cyan-200'
                      }`}
                    >
                      {isolatedWorkspaceLiveUrl ? (
                        <span className="h-2 w-2 shrink-0 animate-pulse rounded-full bg-emerald-500" />
                      ) : (
                        <Layers className="h-3 w-3 shrink-0" />
                      )}
                      <span className="whitespace-nowrap">
                        {isolatedWorkspaceLiveUrl
                          ? `PR · ${isolatedWorkspaceLiveUrl.replace(/^https?:\/\/(localhost|127\.0\.0\.1)/, '')}`
                          : 'Thư mục PR'}
                      </span>
                    </button>
                  ) : activeRun.pr.source !== 'working-tree' ? (
                    <button
                      type="button"
                      disabled={isolatingActiveRun}
                      onClick={onOpenIsolatedWorkspace}
                      title="Tạo thư mục cô lập riêng cho PR này để chạy dev server & test trên local không ảnh hưởng nhánh hiện tại"
                      className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full bg-[var(--bg-surface)] px-2.5 text-[11px] font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-surface-2)] hover:text-[var(--text-primary)] disabled:opacity-50"
                    >
                      {isolatingActiveRun ? (
                        <Loader2 className="h-3 w-3 shrink-0 animate-spin" />
                      ) : (
                        <Layers className="h-3 w-3 shrink-0 text-cyan-600 dark:text-cyan-400" />
                      )}
                      <span className="hidden whitespace-nowrap xl:inline">Chạy PR cô lập</span>
                    </button>
                  ) : null)}

                {backgroundScanning && (
                  <button
                    type="button"
                    onClick={onShowScanProgress}
                    title="AI đang tiếp tục chạy nền và tự động đổ thêm kết quả vào Cockpit"
                    className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full bg-violet-500/14 px-2.5 text-[11px] font-medium text-violet-700 transition-colors hover:bg-violet-500/22 dark:text-violet-300"
                  >
                    <Loader2 className="h-3 w-3 animate-spin" />
                    <span className="whitespace-nowrap font-mono tabular-nums">
                      AI đang quét...{' '}
                      {typeof backgroundProgressPercent === 'number'
                        ? `${Math.round(backgroundProgressPercent)}%`
                        : ''}
                    </span>
                  </button>
                )}
              </div>
            </>
          )}
          {/* Draggable spacer region */}
          <div data-tauri-drag-region className="h-full min-w-2 flex-1" />
        </div>

        {/* Right: Ultra-Clean Control Cluster */}
        <div className="flex shrink-0 items-center gap-1.5">
          {/* Launchpad-only quick access shortcuts (plenty of room when no PR loaded) */}
          {!activeRun && (
            <>
              {onOpenAutopilot && (
                <button
                  type="button"
                  onClick={onOpenAutopilot}
                  className={`flex h-7 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium transition-colors ${
                    autopilotEnabled
                      ? 'bg-emerald-500/12 text-emerald-800 hover:bg-emerald-500/20 dark:text-emerald-200'
                      : 'bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:bg-[var(--bg-surface-2)] hover:text-[var(--text-primary)]'
                  }`}
                  title="macOS Menu Bar Autopilot — Quét sẵn 0đ AST-only cho PR mới & commit local"
                >
                  <span
                    className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                      autopilotEnabled ? 'bg-emerald-500' : 'bg-[var(--text-muted)]/60'
                    }`}
                  />
                  <span className="hidden sm:inline">Autopilot</span>
                  {autopilotUnread > 0 && (
                    <span className="rounded-full bg-rose-500/18 px-1.5 py-0 font-mono text-[10px] font-bold tabular-nums text-rose-700 dark:text-rose-300">
                      {autopilotUnread}
                    </span>
                  )}
                </button>
              )}

              {onOpenTeamMemory && (
                <button
                  type="button"
                  onClick={onOpenTeamMemory}
                  className="flex h-7 items-center gap-1.5 rounded-lg bg-[var(--bg-surface)] px-2.5 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-surface-2)] hover:text-[var(--text-primary)]"
                  title="Team Review Memory — Học quy tắc & biên giới kiến trúc từ lịch sử PR"
                >
                  <Brain className="h-3.5 w-3.5 text-violet-700 dark:text-violet-300" />
                  <span className="hidden md:inline">Team Memory</span>
                </button>
              )}

              <button
                type="button"
                onClick={onOpenRuleStudio}
                className="flex h-7 items-center gap-1.5 rounded-lg bg-[var(--bg-surface)] px-2.5 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-surface-2)] hover:text-[var(--text-primary)]"
                title="Quản lý & biên dịch Rule từ tiếng Việt"
              >
                <BookOpenCheck className="h-3.5 w-3.5 text-violet-700 dark:text-violet-300" />
                <span className="hidden sm:inline">Rule Studio</span>
              </button>

              <button
                type="button"
                onClick={onToggleTheme}
                className="flex h-7 w-7 items-center justify-center rounded-lg bg-[var(--bg-surface)] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-surface-2)] hover:text-[var(--text-primary)]"
                title={
                  theme === 'dark'
                    ? 'Chuyển sang Apple Daylight Light'
                    : 'Chuyển sang Obsidian Dark'
                }
                aria-label="Đổi giao diện sáng/tối"
              >
                {theme === 'dark' ? (
                  <Sun className="h-3.5 w-3.5" />
                ) : (
                  <Moon className="h-3.5 w-3.5" />
                )}
              </button>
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
            <button
              type="button"
              onClick={onOpenCompanionPairing}
              className={`flex h-7 items-center gap-1.5 rounded-lg px-2 text-[11px] font-medium transition-colors ${
                companionDeviceCount > 0
                  ? 'bg-emerald-500/14 text-emerald-800 hover:bg-emerald-500/22 dark:text-emerald-200'
                  : 'bg-violet-500/14 text-violet-800 hover:bg-violet-500/22 dark:text-violet-200'
              }`}
              title={
                companionDeviceSummary ||
                (companionDeviceCount > 0
                  ? `${companionDeviceCount} thiết bị di động đã ghép đôi với PrismReview`
                  : 'Remote Companion Bridge đang bật — bấm để xem mã QR ghép đôi')
              }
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
          )}

          {/* 1. Compact Command Palette & Direct Guide Hub Triggers */}
          <button
            type="button"
            onClick={onOpenCommandPalette}
            className="flex h-7 items-center gap-1 rounded-lg bg-[var(--bg-surface)] px-2 text-[11px] font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-surface-2)] hover:text-[var(--text-primary)]"
            title="Mở bảng lệnh nhanh (⌘K) hoặc tìm trong Code Diff (⌘⇧F)"
          >
            <Command className="h-3 w-3" />
            <span className="font-mono">K</span>
          </button>

          <button
            type="button"
            data-tour="btn-guide"
            onClick={onOpenShortcutsHelp}
            className="flex h-7 w-7 items-center justify-center rounded-lg bg-[var(--bg-surface)] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-surface-2)] hover:text-violet-700 dark:hover:text-violet-300"
            title="Trung tâm Hướng dẫn, Lộ trình 5 phút & Phím tắt (?)"
            aria-label="Mở Trung tâm Hướng dẫn và Phím tắt"
          >
            <HelpCircle className="h-3.5 w-3.5" />
          </button>

          {/* 2. Unified Environment & Settings Popover */}
          <div className="relative" ref={settingsRef} data-no-drag>
            <button
              type="button"
              onClick={() => setSettingsOpen((v) => !v)}
              aria-expanded={settingsOpen}
              aria-haspopup="menu"
              title="Cài đặt AI, Editor, Rule Studio & Giao diện"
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
              {!activeRun && (
                <span className="hidden whitespace-nowrap text-[11px] font-medium text-[var(--text-primary)] sm:inline">
                  {currentProviderMeta.shortLabel}
                </span>
              )}
              <ChevronDown
                className={`h-3 w-3 shrink-0 text-[var(--text-muted)] transition-transform duration-150 ${
                  settingsOpen ? 'rotate-180' : ''
                }`}
              />
            </button>

            {settingsOpen && (
              <div
                data-prism-popover="true"
                className="prism-modal animate-fade-slide-up absolute right-0 top-9 z-50 flex max-h-[calc(100vh-4rem)] w-80 flex-col gap-2 overflow-y-auto rounded-2xl p-2 shadow-xl"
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
                              <div className="truncate text-[11.5px] font-medium text-[var(--text-primary)]">
                                {meta.shortLabel}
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
                </div>

                {/* Section 2: Editor mặc định (phím O) */}
                {installedEditors.length > 0 && onSelectEditor && (
                  <div className="rounded-xl bg-[var(--bg-canvas)]/65 p-1.5">
                    <div className="flex items-center justify-between px-1.5 pb-1.5 pt-0.5">
                      <span className="inline-flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                        <Code2 className="h-3 w-3 text-cyan-700 dark:text-cyan-300" />
                        Editor mặc định
                      </span>
                      <kbd className="rounded bg-[var(--bg-surface-2)] px-1.5 py-0.5 font-mono text-[9.5px] text-[var(--text-muted)]">
                        O
                      </kbd>
                    </div>
                    <div className="flex flex-wrap gap-1">
                      {installedEditors.map((ed) => {
                        const isSelected = ed.id === effectiveSelectedEditor;
                        return (
                          <button
                            key={ed.id}
                            type="button"
                            onClick={() => onSelectEditor(ed.id)}
                            className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-[11.5px] transition-colors ${
                              isSelected
                                ? 'bg-[var(--bg-active)] font-semibold text-violet-700 dark:text-violet-200'
                                : 'bg-[var(--bg-surface)]/80 font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                            }`}
                          >
                            {isSelected && <Check className="h-3 w-3 shrink-0" />}
                            <span>{ed.label}</span>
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

                {/* Section 4: Bố cục Cockpit (only when activeRun exists) */}
                {activeRun && (
                  <div className="rounded-xl bg-[var(--bg-canvas)]/65 p-1.5">
                    <div className="px-1.5 pb-1.5 pt-0.5 text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                      Bố cục Cockpit
                    </div>
                    <div className="grid grid-cols-2 gap-1.5">
                      <button
                        type="button"
                        onClick={onToggleSidebar}
                        className={`flex items-center justify-between gap-1.5 rounded-lg px-2.5 py-1.5 text-[11.5px] transition-colors ${
                          showSidebar
                            ? 'bg-violet-500/16 font-medium text-violet-700 dark:text-violet-300'
                            : 'bg-[var(--bg-surface)]/80 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                        }`}
                      >
                        <span className="flex items-center gap-1.5">
                          <PanelLeft className="h-3.5 w-3.5 shrink-0" />
                          <span>Sidebar trái</span>
                        </span>
                        <kbd className="rounded bg-[var(--bg-surface-2)] px-1 py-0.5 font-mono text-[9.5px] text-[var(--text-muted)]">
                          [
                        </kbd>
                      </button>

                      <button
                        type="button"
                        onClick={onToggleInspector}
                        className={`flex items-center justify-between gap-1.5 rounded-lg px-2.5 py-1.5 text-[11.5px] transition-colors ${
                          showInspector
                            ? 'bg-violet-500/16 font-medium text-violet-700 dark:text-violet-300'
                            : 'bg-[var(--bg-surface)]/80 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                        }`}
                      >
                        <span className="flex items-center gap-1.5">
                          <PanelRight className="h-3.5 w-3.5 shrink-0" />
                          <span>Inspector phải</span>
                        </span>
                        <kbd className="rounded bg-[var(--bg-surface-2)] px-1 py-0.5 font-mono text-[9.5px] text-[var(--text-muted)]">
                          ]
                        </kbd>
                      </button>
                    </div>
                  </div>
                )}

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
              </div>
            )}
          </div>

          {/* 3. Primary Export Review CTA (Single glowing CTA per Apple HIG) */}
          {activeRun && (
            <button
              type="button"
              data-tour="btn-export"
              onClick={onOpenExportModal}
              className="prism-btn-glow ml-0.5 flex h-7 items-center gap-1.5 rounded-lg px-3 text-xs font-semibold"
            >
              <Send className="h-3 w-3" />
              <span>Xuất Review</span>
              {acceptedCount > 0 && (
                <span className="rounded-full bg-white/22 px-1.5 py-0.5 font-mono text-[10px] font-bold tabular-nums">
                  {acceptedCount}
                </span>
              )}
            </button>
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
