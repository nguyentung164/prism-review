import React, {
  Suspense,
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState
} from 'react';
import { Minimize2 } from 'lucide-react';
import type {
  AiBudgetStatusResponse,
  AngularUnit,
  AppliedLocalPatchSummary,
  BatchFindingUpdateItem,
  CreateManualFindingRequest,
  DetectedEditor,
  EditorId,
  EnvironmentStatus,
  Finding,
  FindingDecision,
  InboxPrItem,
  LaunchTarget,
  ReadingChapterId,
  ReviewProvider,
  ReviewRun,
  ScanProgressEvent,
  SuppressionScope,
  WorkingTreeMode
} from '@prism/shared';
import {
  apiClient,
  isFullReviewRun,
  openExternalUrl,
  subscribeRunStream,
  takeTauriLaunchArgs,
  type RepoInfoResponse,
  type RunUpdatePayload
} from './api/client';
import {
  countByTab,
  countPendingByTab,
  fileBasename,
  formatCompactTokens,
  formatUsd,
  inferUnitChapter,
  matchesFilterTab,
  READING_CHAPTER_ORDER,
  RISK_META,
  sortFindingsDeterministic,
  type ReviewFilterTab
} from './utils/format';
import { TitleBar } from './components/TitleBar';
import { WelcomeSetup } from './components/WelcomeSetup';
import { ScanProgressOverlay } from './components/ScanProgressOverlay';
import { ReviewSummaryBar } from './components/ReviewSummaryBar';
import { UnitSidebar, type SidebarGroupMode } from './components/UnitSidebar';
import { DiffWorkspace } from './components/DiffWorkspace';
import { InspectorDrawer, type InspectorTab } from './components/InspectorDrawer';
import { ToastHost, type ToastAction, type ToastItem } from './components/ToastHost';
import type { CommandPaletteMode } from './components/CommandPalette';
import type { GuideHubTab } from './components/ShortcutsHelpModal';
import type { VerificationStudioTab } from './components/VerificationStudioModal';

// Code-split modals with zero-Suspense-throttle idle preloading:
// Keeps the initial Launchpad bundle lean while bypassing React 19's 300ms Suspense
// commit throttle on first modal open once idle preloading has resolved the module.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function createPrefetchableLazy<T extends React.ComponentType<any>>(
  loader: () => Promise<{ default: T }>
) {
  let Resolved: T | null = null;
  let inFlight: Promise<{ default: T }> | null = null;
  const preload = () => {
    if (!inFlight) {
      inFlight = loader().then((mod) => {
        Resolved = mod.default;
        return mod;
      });
    }
    return inFlight;
  };
  const LazyComp = React.lazy(preload);
  const Component: React.FC<React.ComponentProps<T>> = (props) => {
    if (Resolved) {
      return React.createElement(Resolved, props);
    }
    return React.createElement(LazyComp, props);
  };
  return { Component, preload };
}

const ruleStudioLazy = createPrefetchableLazy(() =>
  import('./components/RuleStudioModal').then((m) => ({ default: m.RuleStudioModal }))
);
const exportActionLazy = createPrefetchableLazy(() =>
  import('./components/ExportActionModal').then((m) => ({ default: m.ExportActionModal }))
);
const commandPaletteLazy = createPrefetchableLazy(() =>
  import('./components/CommandPalette').then((m) => ({ default: m.CommandPalette }))
);
const codePeekLazy = createPrefetchableLazy(() =>
  import('./components/CodePeekModal').then((m) => ({ default: m.CodePeekModal }))
);
const prBriefingLazy = createPrefetchableLazy(() =>
  import('./components/PrBriefingModal').then((m) => ({ default: m.PrBriefingModal }))
);
const shortcutsHelpLazy = createPrefetchableLazy(() =>
  import('./components/ShortcutsHelpModal').then((m) => ({ default: m.ShortcutsHelpModal }))
);
const interactiveTourLazy = createPrefetchableLazy(() =>
  import('./components/InteractiveTourOverlay').then((m) => ({
    default: m.InteractiveTourOverlay
  }))
);
const verificationStudioLazy = createPrefetchableLazy(() =>
  import('./components/VerificationStudioModal').then((m) => ({
    default: m.VerificationStudioModal
  }))
);
const aiBudgetLazy = createPrefetchableLazy(() =>
  import('./components/AiBudgetModal').then((m) => ({
    default: m.AiBudgetModal
  }))
);

const RuleStudioModal = ruleStudioLazy.Component;
const ExportActionModal = exportActionLazy.Component;
const CommandPalette = commandPaletteLazy.Component;
const CodePeekModal = codePeekLazy.Component;
const PrBriefingModal = prBriefingLazy.Component;
const ShortcutsHelpModal = shortcutsHelpLazy.Component;
const InteractiveTourOverlay = interactiveTourLazy.Component;
const VerificationStudioModal = verificationStudioLazy.Component;
const AiBudgetModal = aiBudgetLazy.Component;

const RECENT_REPOS_KEY = 'prism-recent-repos';
const ACTIVE_RUN_ID_KEY = 'prism-active-run-id';
const SIDEBAR_WIDTH_KEY = 'prism-sidebar-width';
const INSPECTOR_WIDTH_KEY = 'prism-inspector-width';
const EDITOR_PREF_KEY = 'prism.editor';
const ONBOARDING_STATUS_KEY = 'prism-onboarding-v1';

interface PersistedRunState {
  selectedUnitId: string | null;
  selectedFilePath: string | null;
  activeTab: ReviewFilterTab;
  reviewedUnitIds: string[];
  diffViewMode: 'unified' | 'split';
  focusMode: boolean;
  groupMode?: SidebarGroupMode;
}

function isSidebarGroupMode(value: unknown): value is SidebarGroupMode {
  return value === 'risk' || value === 'cluster' || value === 'chapters';
}

function inferWorkingTreeMode(pr: ReviewRun['pr']): WorkingTreeMode | undefined {
  if (pr.source === 'working-tree') {
    if (pr.id === 'working-tree-staged') return 'staged';
    if (pr.id === 'working-tree-unstaged') return 'unstaged';
    return 'all';
  }
  if (
    pr.baseRef === 'HEAD' ||
    pr.headRef === 'WORKING_TREE' ||
    pr.title.includes('Working Tree') ||
    pr.title.includes('Uncommitted') ||
    pr.title.includes('Staged')
  ) {
    if (pr.title.includes('Staged')) return 'staged';
    return 'all';
  }
  return undefined;
}

function loadSavedRepos(): string[] {
  try {
    const raw = localStorage.getItem(RECENT_REPOS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function saveRecentRepo(repoPath: string, current: string[]): string[] {
  const next = [repoPath, ...current.filter((p) => p !== repoPath)].slice(0, 6);
  try {
    localStorage.setItem(RECENT_REPOS_KEY, JSON.stringify(next));
  } catch {
    // ignore storage errors
  }
  return next;
}

function loadNumberSetting(key: string, fallback: number, min: number, max: number): number {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    const n = Number(raw);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, Math.round(n)));
  } catch {
    return fallback;
  }
}

function loadRunState(runId: string): Partial<PersistedRunState> | null {
  try {
    const raw = localStorage.getItem(`prism-run-state:${runId}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PersistedRunState>;
    if (parsed.groupMode !== undefined && !isSidebarGroupMode(parsed.groupMode)) {
      delete parsed.groupMode;
    }
    return parsed;
  } catch {
    return null;
  }
}

function saveRunState(runId: string, state: PersistedRunState): void {
  try {
    localStorage.setItem(`prism-run-state:${runId}`, JSON.stringify(state));
  } catch {
    // ignore
  }
}

function matchesSeverityFilter(finding: Finding, onlyHighSeverity: boolean): boolean {
  if (!onlyHighSeverity) return true;
  return finding.severity === 'critical' || finding.severity === 'high';
}

function pickSmartFileForUnit(
  unit: AngularUnit | undefined | null,
  findings: Finding[],
  tab: ReviewFilterTab,
  onlyHighSeverity = false
): string | null {
  if (!unit || unit.files.length === 0) return null;
  const matching = findings.filter(
    (f) =>
      f.unitId === unit.id &&
      matchesFilterTab(f, tab) &&
      matchesSeverityFilter(f, onlyHighSeverity)
  );
  for (const file of unit.files) {
    if (matching.some((f) => f.filePath === file.path && f.decision === 'pending')) {
      return file.path;
    }
  }
  for (const file of unit.files) {
    if (matching.some((f) => f.filePath === file.path)) {
      return file.path;
    }
  }
  return unit.files[0]?.path ?? null;
}

export const App: React.FC = () => {
  // Theme state
  const [theme, setTheme] = useState<'dark' | 'light'>(() => {
    try {
      return localStorage.getItem('prism-theme') === 'light' ? 'light' : 'dark';
    } catch {
      return 'dark';
    }
  });

  // Environment & Engine state
  const [envStatus, setEnvStatus] = useState<EnvironmentStatus | null>(null);
  const [engineConnected, setEngineConnected] = useState(false);
  const [engineOffline, setEngineOffline] = useState(false);
  const [provider, setProvider] = useState<ReviewProvider>('ast-only');
  const userChoseProviderRef = useRef(false);
  const providerRef = useRef<ReviewProvider>(provider);
  providerRef.current = provider;

  // Repo explorer state
  const [repoPath, setRepoPath] = useState<string>('');
  const [recentRepos, setRecentRepos] = useState<string[]>(() => loadSavedRepos());
  const [repoInfo, setRepoInfo] = useState<RepoInfoResponse | null>(null);
  const [loadingRepo, setLoadingRepo] = useState(false);
  const [repoError, setRepoError] = useState<string | null>(null);
  const [scanningDna, setScanningDna] = useState(false);

  // Runs & live scan state
  const [recentRuns, setRecentRuns] = useState<ReviewRun[]>([]);
  const [activeRun, setActiveRun] = useState<ReviewRun | null>(null);
  const [scanProgress, setScanProgress] = useState<ScanProgressEvent | null>(null);
  const [startingRun, setStartingRun] = useState(false);
  const [rescanning, setRescanning] = useState(false);
  const [viewPartialPaused, setViewPartialPaused] = useState(false);
  const [dismissedRunningOverlay, setDismissedRunningOverlay] = useState(false);
  const [aiReviewingUnitId, setAiReviewingUnitId] = useState<string | null>(null);

  const streamUnsubRef = useRef<(() => void) | null>(null);
  const restoredRunRef = useRef(false);
  const checkingLaunchTargetRef = useRef(false);
  const lastHandledLaunchRef = useRef<{ signature: string; at: number } | null>(null);
  const prevEngineConnectedRef = useRef(false);
  const inFlightRunFetchRef = useRef<string | null>(null);
  const pendingRunRefetchRef = useRef<string | null>(null);
  const dismissedRunningOverlayRef = useRef(false);
  const activeRunIdRef = useRef<string | null>(null);
  const findingMutationSeqRef = useRef<Map<string, number>>(new Map());

  // Keep refs synced for async SSE callbacks
  dismissedRunningOverlayRef.current = dismissedRunningOverlay;
  activeRunIdRef.current = activeRun?.id ?? null;

  // Cockpit UI state
  const [activeTab, setActiveTab] = useState<ReviewFilterTab>('all');
  const [selectedUnitId, setSelectedUnitId] = useState<string | null>(null);
  const [selectedFilePath, setSelectedFilePath] = useState<string | null>(null);
  const [focusedFindingId, setFocusedFindingId] = useState<string | null>(null);
  const [groupMode, setGroupMode] = useState<SidebarGroupMode>('risk');
  const [sidebarSearch, setSidebarSearch] = useState('');
  const deferredSidebarSearch = useDeferredValue(sidebarSearch);
  const [onlyWithFindings, setOnlyWithFindings] = useState(false);
  const [onlyHighSeverity, setOnlyHighSeverity] = useState(false);
  const [hideReviewed, setHideReviewed] = useState(false);
  const [onlyChangedSincePrevRun, setOnlyChangedSincePrevRun] = useState(false);
  const [reviewedUnitIds, setReviewedUnitIds] = useState<Set<string>>(() => new Set());
  const [diffViewMode, setDiffViewMode] = useState<'unified' | 'split'>('unified');
  const [focusMode, setFocusMode] = useState(false);
  const [cardsCollapsed, setCardsCollapsed] = useState(false);
  const [highlightLineRequest, setHighlightLineRequest] = useState<{
    filePath: string;
    line: number;
    seq: number;
  } | null>(null);

  // Collapsible & Drag-Resizable Panes
  const [showSidebar, setShowSidebar] = useState(true);
  const [showInspector, setShowInspector] = useState(true);
  const [zenMode, setZenMode] = useState(false);
  const preZenPanesRef = useRef<{ sidebar: boolean; inspector: boolean }>({
    sidebar: true,
    inspector: true
  });
  const zenModeRef = useRef(false);
  zenModeRef.current = zenMode;
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>('drift');
  const [sidebarWidth, setSidebarWidth] = useState<number>(() =>
    loadNumberSetting(SIDEBAR_WIDTH_KEY, 296, 220, 460)
  );
  const [inspectorWidth, setInspectorWidth] = useState<number>(() =>
    loadNumberSetting(INSPECTOR_WIDTH_KEY, 348, 280, 520)
  );
  const [draggingPane, setDraggingPane] = useState<'left' | 'right' | null>(null);
  const [batchBusy, setBatchBusy] = useState(false);

  // Modals & Toasts
  const [ruleStudioOpen, setRuleStudioOpen] = useState(false);
  const [ruleStudioDraft, setRuleStudioDraft] = useState<{
    prompt?: string;
    sample?: string;
  }>({});
  const [exportModal, setExportModal] = useState<{
    open: boolean;
    tab: 'github' | 'prompt';
  }>({ open: false, tab: 'github' });
  const [codePeek, setCodePeek] = useState<{
    open: boolean;
    filePath: string | null;
    line: number;
    title?: string;
    subtitle?: string;
  }>({ open: false, filePath: null, line: 1 });
  const [commandState, setCommandState] = useState<{
    open: boolean;
    mode: CommandPaletteMode;
  }>({ open: false, mode: 'all' });
  const [briefingOpen, setBriefingOpen] = useState(false);
  const [briefingInitialTab, setBriefingInitialTab] = useState<'overview' | 'graph'>('overview');
  const [verificationOpen, setVerificationOpen] = useState(false);
  const [verificationInitialTab, setVerificationInitialTab] =
    useState<VerificationStudioTab>('e2e');
  const [verificationMounted, setVerificationMounted] = useState(false);
  const [brokenSelectorCount, setBrokenSelectorCount] = useState(0);
  const [selfHealingSyncSeq, setSelfHealingSyncSeq] = useState(0);
  const prevVerificationOpenRef = useRef(false);
  const lastSelfHealingRunIdRef = useRef<string | null>(null);
  const [shortcutsHelpOpen, setShortcutsHelpOpen] = useState(false);
  const [guideHubTab, setGuideHubTab] = useState<GuideHubTab>('quickstart');
  const [aiBudgetOpen, setAiBudgetOpen] = useState(false);
  const [aiBudgetStatus, setAiBudgetStatus] = useState<AiBudgetStatusResponse | null>(null);
  const [tourOpen, setTourOpen] = useState(false);
  const [tourStepIndex, setTourStepIndex] = useState(0);
  const [onboardingDismissed, setOnboardingDismissed] = useState<boolean>(() => {
    try {
      return Boolean(localStorage.getItem(ONBOARDING_STATUS_KEY));
    } catch {
      return false;
    }
  });
  const [toasts, setToasts] = useState<ToastItem[]>([]);

  // WOW #1: Apply Local Fix & Safe Undo state
  const [appliedPatches, setAppliedPatches] = useState<Record<string, AppliedLocalPatchSummary>>({});
  const [applyingFindingId, setApplyingFindingId] = useState<string | null>(null);
  const [undoingPatchId, setUndoingPatchId] = useState<string | null>(null);
  const prevActiveRepoPathRef = useRef<string | null>(null);

  // WOW #3A: Detected Editors & Preferred Editor persistence
  const [editors, setEditors] = useState<DetectedEditor[]>([]);
  const [selectedEditor, setSelectedEditor] = useState<EditorId>('default');
  const loadedEditorsRef = useRef(false);

  // WOW #3B: Live Watch Working Tree auto-refresh state
  const [liveWatchActive, setLiveWatchActive] = useState(false);
  const [liveWatchRefreshing, setLiveWatchRefreshing] = useState(false);
  const [liveWatchResolvedDelta, setLiveWatchResolvedDelta] = useState(0);
  const liveWatchBaselineFindingsRef = useRef<number | null>(null);
  const liveWatchRefreshingRef = useRef(false);
  const rescanningRef = useRef(false);
  const liveWatchScanUnsubRef = useRef<(() => void) | null>(null);
  const liveWatchDebounceRef = useRef<number | null>(null);
  const selectedUnitIdRef = useRef<string | null>(null);
  const selectedFilePathRef = useRef<string | null>(null);
  const activeRunRef = useRef<ReviewRun | null>(null);
  const activeTabRef = useRef<ReviewFilterTab>(activeTab);
  const onlyHighSeverityRef = useRef(onlyHighSeverity);

  liveWatchRefreshingRef.current = liveWatchRefreshing;
  rescanningRef.current = rescanning;
  selectedUnitIdRef.current = selectedUnitId;
  selectedFilePathRef.current = selectedFilePath;
  activeRunRef.current = activeRun;
  activeTabRef.current = activeTab;
  onlyHighSeverityRef.current = onlyHighSeverity;

  const editorLabel = useMemo(
    () => editors.find((e) => e.id === selectedEditor)?.label ?? 'Editor',
    [editors, selectedEditor]
  );

  const handleSelectEditor = useCallback((editor: EditorId) => {
    setSelectedEditor(editor);
    try {
      localStorage.setItem(EDITOR_PREF_KEY, editor);
    } catch {
      // ignore
    }
  }, []);

  const handleChangeProvider = useCallback((p: ReviewProvider) => {
    userChoseProviderRef.current = true;
    setProvider(p);
  }, []);

  // Apply theme class to html element
  useEffect(() => {
    const html = document.documentElement;
    html.classList.toggle('dark', theme === 'dark');
    html.classList.toggle('light', theme === 'light');
    html.dataset.theme = theme;
    try {
      localStorage.setItem('prism-theme', theme);
    } catch {
      // ignore
    }
  }, [theme]);

  const notify = useCallback(
    (
      kind: 'success' | 'error' | 'info',
      title: string,
      description?: string,
      options?: { action?: ToastAction; durationMs?: number }
    ) => {
      const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      const duration = options?.durationMs ?? (options?.action ? 6000 : 4200);
      setToasts((prev) => [
        ...prev.slice(-3),
        { id, kind, title, description, action: options?.action }
      ]);
      window.setTimeout(() => {
        setToasts((prev) => prev.filter((t) => t.id !== id));
      }, duration);
    },
    []
  );

  const dismissToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const refreshRuns = useCallback(async () => {
    try {
      const list = await apiClient.listRuns();
      setRecentRuns(list);
    } catch {
      // ignore if engine offline
    }
  }, []);

  const refreshAiBudgetStatus = useCallback(async () => {
    try {
      const status = await apiClient.getAiBudgetStatus();
      setAiBudgetStatus(status);
    } catch {
      // ignore if engine offline
    }
  }, []);

  // Initialize or restore cockpit state for a loaded run
  const initializeRunCockpit = useCallback((run: ReviewRun) => {
    const saved = loadRunState(run.id);
    const restoredTab: ReviewFilterTab = saved?.activeTab ?? 'all';
    setActiveTab(restoredTab);
    setReviewedUnitIds(new Set(saved?.reviewedUnitIds ?? []));
    setDiffViewMode(saved?.diffViewMode ?? 'unified');
    setFocusMode(Boolean(saved?.focusMode));
    if (isSidebarGroupMode(saved?.groupMode)) {
      setGroupMode(saved.groupMode);
    }
    setCardsCollapsed(false);
    setOnlyHighSeverity(false);
    setOnlyChangedSincePrevRun(false);

    if (saved?.selectedUnitId && run.units.some((u) => u.id === saved.selectedUnitId)) {
      const unit = run.units.find((u) => u.id === saved.selectedUnitId)!;
      setSelectedUnitId(unit.id);
      const validFile =
        saved.selectedFilePath && unit.files.some((f) => f.path === saved.selectedFilePath)
          ? saved.selectedFilePath
          : pickSmartFileForUnit(unit, run.findings, restoredTab);
      setSelectedFilePath(validFile);
      setFocusedFindingId(null);
      return;
    }

    const sorted = run.units
      .filter((u) => u.riskTier !== 'noise' && !u.files.every((f) => f.isNoise))
      .sort(
        (a, b) =>
          RISK_META[a.riskTier].order - RISK_META[b.riskTier].order ||
          b.findingCounts.total - a.findingCounts.total ||
          b.riskScore - a.riskScore
      );
    const first = sorted[0] ?? run.units[0] ?? null;
    setSelectedUnitId(first?.id ?? null);
    setSelectedFilePath(pickSmartFileForUnit(first, run.findings, restoredTab));
    setFocusedFindingId(null);
  }, []);

  // Apply a full ReviewRun snapshot smoothly (preserving live-review selection if already reviewing!)
  const applyRunSnapshot = useCallback(
    (updatedRun: ReviewRun, fromStream: boolean) => {
      const wasLiveReviewingSameRun =
        dismissedRunningOverlayRef.current && activeRunIdRef.current === updatedRun.id;

      setActiveRun(updatedRun);
      try {
        localStorage.setItem(ACTIVE_RUN_ID_KEY, updatedRun.id);
      } catch {
        // ignore
      }
      if (updatedRun.repoPath) {
        setRepoPath(updatedRun.repoPath);
      }

      if (updatedRun.status === 'completed') {
        setScanProgress(null);
        setDismissedRunningOverlay(false);
        if (!wasLiveReviewingSameRun) {
          initializeRunCockpit(updatedRun);
        }
        void refreshRuns();
        void refreshAiBudgetStatus();
        if (fromStream) {
          notify(
            'success',
            wasLiveReviewingSameRun
              ? 'AI chạy nền đã hoàn tất!'
              : 'Hoàn tất phân tích PR!',
            `Tổng cộng ${updatedRun.findings.length} vấn đề trên ${updatedRun.summary.logicalUnits} nhóm.`
          );
        }
      } else if (updatedRun.status === 'paused-rate-limit') {
        setDismissedRunningOverlay(false);
        void refreshRuns();
        void refreshAiBudgetStatus();
        if (fromStream) {
          notify(
            'info',
            'Tạm dừng tại Checkpoint (Rate Limit)',
            'Kết quả các batch đã xong đều đã được lưu an toàn.'
          );
        }
      } else if (updatedRun.status === 'failed') {
        setDismissedRunningOverlay(false);
        if (fromStream) {
          notify('error', 'Phiên review thất bại', updatedRun.error);
        }
      }
    },
    [initializeRunCockpit, notify, refreshAiBudgetStatus, refreshRuns]
  );

  // Deduplicated full-run fetcher for lightweight SSE `run-updated` notifications
  const fetchFullRunDeduplicated = useCallback(
    async (targetRunId: string) => {
      if (inFlightRunFetchRef.current === targetRunId) {
        pendingRunRefetchRef.current = targetRunId;
        return;
      }
      inFlightRunFetchRef.current = targetRunId;
      try {
        const full = await apiClient.getRun(targetRunId);
        applyRunSnapshot(full, true);
      } catch {
        // ignore transient errors
      } finally {
        inFlightRunFetchRef.current = null;
        if (pendingRunRefetchRef.current === targetRunId) {
          pendingRunRefetchRef.current = null;
          void fetchFullRunDeduplicated(targetRunId);
        }
      }
    },
    [applyRunSnapshot]
  );

  const attachToRun = useCallback(
    async (runId: string, silentIfMissing = false) => {
      streamUnsubRef.current?.();
      streamUnsubRef.current = null;
      setViewPartialPaused(false);
      setDismissedRunningOverlay(false);

      try {
        const initial = await apiClient.getRun(runId);
        setActiveRun(initial);
        try {
          localStorage.setItem(ACTIVE_RUN_ID_KEY, initial.id);
        } catch {
          // ignore
        }
        if (initial.repoPath) {
          setRepoPath(initial.repoPath);
        }
        if (initial.status !== 'running') {
          setScanProgress(null);
          initializeRunCockpit(initial);
          return;
        }
      } catch {
        if (silentIfMissing) {
          try {
            localStorage.removeItem(ACTIVE_RUN_ID_KEY);
          } catch {
            // ignore
          }
          return;
        }
        // Run might still be initializing; subscribe to stream anyway
      }

      streamUnsubRef.current = subscribeRunStream(runId, {
        onProgress: (ev) => {
          setScanProgress(ev);
        },
        onRunUpdated: (payload: RunUpdatePayload) => {
          if (isFullReviewRun(payload)) {
            applyRunSnapshot(payload, true);
          } else {
            // Lightweight `{ runId, status, summary, partial? }` -> fetch gzipped full run cleanly
            void fetchFullRunDeduplicated(payload.runId || runId);
          }
        }
      });
    },
    [applyRunSnapshot, fetchFullRunDeduplicated, initializeRunCockpit]
  );

  // Fast Cold Start: ping `/api/ping` with exponential backoff (150ms -> 300ms -> 600ms -> 1500ms),
  // then load `/api/health` in the background!
  const loadHealthBackground = useCallback(async () => {
    try {
      const status = await apiClient.getHealth();
      setEnvStatus(status);
      if (!userChoseProviderRef.current) {
        if (status.claude.installed) {
          setProvider('claude-cli');
        } else if (status.codex.installed) {
          setProvider('codex-cli');
        } else {
          setProvider('ast-only');
        }
      }
    } catch {
      // ignore background health errors if ping succeeded
    }
  }, []);

  const bootEngine = useCallback(async () => {
    const delays = [150, 300, 600, 1500];
    let connected = false;
    for (let attempt = 0; attempt <= delays.length; attempt++) {
      try {
        await apiClient.ping();
        connected = true;
        break;
      } catch {
        if (attempt === 0) {
          // Only flash offline banner if still not up after first fast retry
        }
        if (attempt < delays.length) {
          await new Promise((r) => window.setTimeout(r, delays[attempt]));
        }
      }
    }

    if (!connected) {
      setEngineConnected(false);
      setEngineOffline(true);
      return;
    }

    setEngineOffline(false);
    setEngineConnected(true);
    // Fire runs + health + AI budget status in parallel immediately after sub-1ms ping!
    void loadHealthBackground();
    void refreshRuns();
    void refreshAiBudgetStatus();
  }, [loadHealthBackground, refreshAiBudgetStatus, refreshRuns]);

  useEffect(() => {
    void bootEngine();
  }, [bootEngine]);

  // Auto-retry ping while offline
  useEffect(() => {
    if (!engineOffline) return;
    const timer = window.setInterval(() => {
      void bootEngine();
    }, 2500);
    return () => window.clearInterval(timer);
  }, [engineOffline, bootEngine]);

  // Load available editors once when engine connects
  useEffect(() => {
    if (!engineConnected || loadedEditorsRef.current) return;
    loadedEditorsRef.current = true;
    void apiClient
      .getEditors()
      .then((res) => {
        setEditors(res.editors);
        let saved: EditorId | null = null;
        try {
          const raw = localStorage.getItem(EDITOR_PREF_KEY);
          if (raw) saved = raw as EditorId;
        } catch {
          // ignore
        }
        const savedInstalled =
          saved !== null && res.editors.some((e) => e.id === saved && e.installed);
        setSelectedEditor(savedInstalled ? saved! : res.defaultEditor);
      })
      .catch(() => {
        loadedEditorsRef.current = false;
      });
  }, [engineConnected]);

  // Clear applied local patches when switching to a different repository
  useEffect(() => {
    const nextRepo = activeRun?.repoPath ?? null;
    if (prevActiveRepoPathRef.current && nextRepo !== prevActiveRepoPathRef.current) {
      setAppliedPatches({});
    }
    prevActiveRepoPathRef.current = nextRepo;
  }, [activeRun?.repoPath]);

  // Cleanup SSE & Live Watch streams on unmount
  useEffect(() => {
    return () => {
      streamUnsubRef.current?.();
      streamUnsubRef.current = null;
      liveWatchScanUnsubRef.current?.();
      liveWatchScanUnsubRef.current = null;
      if (liveWatchDebounceRef.current !== null) {
        window.clearTimeout(liveWatchDebounceRef.current);
        liveWatchDebounceRef.current = null;
      }
    };
  }, []);

  // Debounced (300ms) localStorage persistence keyed on activeRunId — NEVER triggered by finding updates!
  const activeRunId = activeRun?.id ?? null;
  const activeRunStatus = activeRun?.status ?? null;
  const activeRunReadyForSelfHealing = Boolean(
    activeRun &&
      (activeRun.status === 'completed' ||
        activeRun.status === 'paused-rate-limit' ||
        activeRun.units.length > 0)
  );

  // Re-sync proactive self-healing badge when Verification Studio closes (e.g., after patching selectors)
  useEffect(() => {
    if (prevVerificationOpenRef.current && !verificationOpen) {
      setSelfHealingSyncSeq((s) => s + 1);
    }
    prevVerificationOpenRef.current = verificationOpen;
  }, [verificationOpen]);

  // Proactive background self-healing detection for broken E2E selectors
  useEffect(() => {
    if (!activeRunId) {
      lastSelfHealingRunIdRef.current = null;
      setBrokenSelectorCount(0);
      return;
    }
    if (lastSelfHealingRunIdRef.current !== activeRunId) {
      lastSelfHealingRunIdRef.current = activeRunId;
      setBrokenSelectorCount(0);
    }
    if (!activeRunReadyForSelfHealing) return;

    let cancelled = false;
    void apiClient
      .analyzeSelfHealing(activeRunId)
      .then((res) => {
        if (cancelled) return;
        const nextCount =
          typeof res.brokenSelectorsFound === 'number'
            ? res.brokenSelectorsFound
            : res.proposals.length;
        setBrokenSelectorCount(Math.max(0, nextCount));
      })
      .catch(() => {
        // Silent background check — never show error toast
      });

    return () => {
      cancelled = true;
    };
  }, [activeRunId, activeRunStatus, activeRunReadyForSelfHealing, selfHealingSyncSeq]);

  // Idle prefetch lazy modal chunks & lightweight API payloads once a PR Cockpit is active
  // so pressing G (Archify), T (Verification Studio), ⌘K, or Rule Studio paints on frame 1 (< 60ms)
  useEffect(() => {
    if (!activeRunId || activeRunStatus === 'running') return;
    let cancelled = false;
    const warmCockpitModals = () => {
      if (cancelled) return;
      void prBriefingLazy.preload().catch(() => {});
      void verificationStudioLazy.preload().catch(() => {});
      void ruleStudioLazy.preload().catch(() => {});
      void commandPaletteLazy.preload().catch(() => {});
      void exportActionLazy.preload().catch(() => {});
      void codePeekLazy.preload().catch(() => {});
      void shortcutsHelpLazy.preload().catch(() => {});
      void interactiveTourLazy.preload().catch(() => {});
      void aiBudgetLazy.preload().catch(() => {});
      void apiClient.getArchifyBundle(activeRunId).catch(() => {});
      void apiClient.generateTestPlan(activeRunId).catch(() => {});
      void apiClient.getMcpConfig().catch(() => {});
    };

    const win = window as Window & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
      cancelIdleCallback?: (id: number) => void;
    };
    if (typeof win.requestIdleCallback === 'function') {
      const idleId = win.requestIdleCallback(warmCockpitModals, { timeout: 600 });
      return () => {
        cancelled = true;
        win.cancelIdleCallback?.(idleId);
      };
    }
    const timer = window.setTimeout(warmCockpitModals, 140);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [activeRunId, activeRunStatus]);

  useEffect(() => {
    if (!activeRunId || activeRunStatus === 'running') return;
    const timer = window.setTimeout(() => {
      saveRunState(activeRunId, {
        selectedUnitId,
        selectedFilePath,
        activeTab,
        reviewedUnitIds: Array.from(reviewedUnitIds),
        diffViewMode,
        focusMode,
        groupMode
      });
    }, 300);
    return () => window.clearTimeout(timer);
  }, [
    activeRunId,
    activeRunStatus,
    selectedUnitId,
    selectedFilePath,
    activeTab,
    reviewedUnitIds,
    diffViewMode,
    focusMode,
    groupMode
  ]);

  // Pane drag-resize handlers
  const startPaneResize = useCallback(
    (side: 'left' | 'right', e: React.MouseEvent) => {
      e.preventDefault();
      setDraggingPane(side);
      const startX = e.clientX;
      const startWidth = side === 'left' ? sidebarWidth : inspectorWidth;
      document.body.style.cursor = 'col-resize';
      document.body.style.userSelect = 'none';

      let latestWidth = startWidth;
      const onMove = (ev: MouseEvent) => {
        const delta = ev.clientX - startX;
        if (side === 'left') {
          latestWidth = Math.max(220, Math.min(460, startWidth + delta));
          setSidebarWidth(latestWidth);
        } else {
          latestWidth = Math.max(280, Math.min(520, startWidth - delta));
          setInspectorWidth(latestWidth);
        }
      };

      const onUp = () => {
        setDraggingPane(null);
        document.body.style.cursor = '';
        document.body.style.userSelect = '';
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
        try {
          localStorage.setItem(
            side === 'left' ? SIDEBAR_WIDTH_KEY : INSPECTOR_WIDTH_KEY,
            String(Math.round(latestWidth))
          );
        } catch {
          // ignore
        }
      };

      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
    },
    [sidebarWidth, inspectorWidth]
  );

  const handleLoadRepo = useCallback(
    async (path: string) => {
      const trimmed = path.trim();
      if (!trimmed) return;
      setLoadingRepo(true);
      setRepoError(null);
      try {
        const info = await apiClient.getRepoInfo(trimmed);
        setRepoPath(trimmed);
        setRepoInfo(info);
        setRecentRepos((prev) => saveRecentRepo(trimmed, prev));
        void refreshRuns();
      } catch (err) {
        setRepoError(
          err instanceof Error ? err.message : 'Không thể đọc thông tin Git repository'
        );
      } finally {
        setLoadingRepo(false);
      }
    },
    [refreshRuns]
  );

  const handleScanDna = useCallback(
    async (path: string) => {
      if (!path) return;
      setScanningDna(true);
      try {
        const dna = await apiClient.scanRepoDna(path, true);
        setRepoInfo((prev) => (prev ? { ...prev, hasDna: true } : prev));
        notify(
          'success',
          'Quét Repo DNA hoàn tất!',
          `Đã lập chỉ mục ${dna.assets.length} tài sản từ ${dna.totalFilesScanned} file.`
        );
      } catch (err) {
        notify(
          'error',
          'Quét Repo DNA thất bại',
          err instanceof Error ? err.message : undefined
        );
      } finally {
        setScanningDna(false);
      }
    },
    [notify]
  );

  const handleStartDemo = useCallback(
    async (chosenProvider: ReviewProvider) => {
      setStartingRun(true);
      setDismissedRunningOverlay(false);
      setLiveWatchActive(false);
      setLiveWatchResolvedDelta(0);
      liveWatchBaselineFindingsRef.current = null;
      setScanProgress({
        runId: 'pending',
        stage: 'fetching-pr',
        percent: 5,
        message: 'Đang khởi tạo Demo PR Angular 120+ file...',
        timestamp: new Date().toISOString()
      });
      try {
        const { runId, repoPath: demoRepo } = await apiClient.startDemoReview({
          provider: chosenProvider
        });
        setRepoPath(demoRepo);
        setActiveTab('all');
        await attachToRun(runId);
      } catch (err) {
        setScanProgress(null);
        notify(
          'error',
          'Không thể chạy Demo PR',
          err instanceof Error ? err.message : 'Kiểm tra kết nối PrismReview Engine'
        );
      } finally {
        setStartingRun(false);
      }
    },
    [attachToRun, notify]
  );

  const handleStartPrReview = useCallback(
    async (opts: {
      repoPath: string;
      prNumber?: number;
      baseRef?: string;
      headRef?: string;
      workingTreeMode?: WorkingTreeMode;
      provider: ReviewProvider;
      progressMessage?: string;
    }) => {
      const trimmedRepo = opts.repoPath.trim();
      setStartingRun(true);
      setDismissedRunningOverlay(false);
      setLiveWatchActive(Boolean(opts.workingTreeMode));
      setLiveWatchResolvedDelta(0);
      liveWatchBaselineFindingsRef.current = null;
      if (trimmedRepo) {
        setRepoPath(trimmedRepo);
        setRecentRepos((prev) => saveRecentRepo(trimmedRepo, prev));
      }
      setScanProgress({
        runId: 'pending',
        stage: 'fetching-pr',
        percent: 6,
        message:
          opts.progressMessage ??
          (opts.workingTreeMode
            ? 'Đang quét thay đổi Working Tree chưa commit...'
            : 'Đang kéo diff và khởi chạy pipeline phân tích...'),
        timestamp: new Date().toISOString()
      });
      try {
        const { runId } = await apiClient.startReview({
          repoPath: trimmedRepo,
          prNumber: opts.prNumber,
          baseRef: opts.baseRef,
          headRef: opts.headRef,
          workingTreeMode: opts.workingTreeMode,
          provider: opts.provider,
          smartScope: true
        });
        setActiveTab('all');
        await attachToRun(runId);
      } catch (err) {
        setScanProgress(null);
        notify(
          'error',
          'Không thể bắt đầu Review',
          err instanceof Error ? err.message : undefined
        );
      } finally {
        setStartingRun(false);
      }
    },
    [attachToRun, notify]
  );

  const handleStartWorkingTreeReview = useCallback(
    async (targetRepoPath: string, mode: WorkingTreeMode) => {
      const modeLabel =
        mode === 'staged'
          ? 'Staged changes'
          : mode === 'unstaged'
            ? 'Unstaged changes'
            : 'toàn bộ Working Tree';
      await handleStartPrReview({
        repoPath: targetRepoPath,
        workingTreeMode: mode,
        provider,
        progressMessage: `Đang quét ${modeLabel} chưa commit...`
      });
    },
    [handleStartPrReview, provider]
  );

  const handleStartInboxPrReview = useCallback(
    async (item: InboxPrItem) => {
      if (item.localRepoPath) {
        await handleStartPrReview({
          repoPath: item.localRepoPath,
          prNumber: item.number,
          provider,
          progressMessage: `Đang nạp PR #${item.number} (${item.repoFullName})...`
        });
        return;
      }
      if (item.url) {
        void openExternalUrl(item.url);
      }
      notify(
        'info',
        `Chưa có thư mục local cho ${item.repoFullName}`,
        'Hãy nạp thư mục Git repo trên máy trước để review trực tiếp trong Cockpit.'
      );
    },
    [handleStartPrReview, notify, provider]
  );

  // CLI `prism .` & Tauri Deep-Link LaunchTarget handoff (concurrent-safe)
  const checkPendingLaunchTarget = useCallback(async (): Promise<boolean> => {
    if (!engineConnected || checkingLaunchTargetRef.current) return false;
    checkingLaunchTargetRef.current = true;
    try {
      let target: LaunchTarget | null = null;
      try {
        target = await takeTauriLaunchArgs();
      } catch {
        target = null;
      }
      if (!target) {
        try {
          target = await apiClient.consumeLaunchTarget();
        } catch {
          target = null;
        }
      }
      if (!target?.repoPath) {
        return false;
      }

      const normalizedRepo = target.repoPath.trim();
      if (!normalizedRepo) {
        return false;
      }

      const signature = JSON.stringify({
        repoPath: normalizedRepo,
        prNumber: target.prNumber ?? null,
        workingTreeMode: target.workingTreeMode ?? null,
        baseRef: target.baseRef ?? null,
        headRef: target.headRef ?? null
      });
      const prev = lastHandledLaunchRef.current;
      if (prev && prev.signature === signature && Date.now() - prev.at < 8000) {
        return false;
      }
      lastHandledLaunchRef.current = { signature, at: Date.now() };

      setRepoPath(normalizedRepo);
      setRecentRepos((current) => saveRecentRepo(normalizedRepo, current));
      const repoLabel =
        normalizedRepo.replace(/\/+$/, '').split('/').pop() || normalizedRepo;
      notify('info', `Mở từ CLI: ${repoLabel}`);

      await handleStartPrReview({
        repoPath: normalizedRepo,
        prNumber: target.prNumber,
        workingTreeMode: target.workingTreeMode,
        baseRef: target.baseRef,
        headRef: target.headRef,
        provider: providerRef.current
      });
      return true;
    } finally {
      checkingLaunchTargetRef.current = false;
    }
  }, [engineConnected, handleStartPrReview, notify]);

  // Run pending CLI LaunchTarget handoff once when engine connects; otherwise restore last active run
  useEffect(() => {
    const wasConnected = prevEngineConnectedRef.current;
    prevEngineConnectedRef.current = engineConnected;
    if (!engineConnected || wasConnected) return;

    void (async () => {
      const launched = await checkPendingLaunchTarget();
      if (launched) {
        restoredRunRef.current = true;
        return;
      }
      if (!restoredRunRef.current) {
        restoredRunRef.current = true;
        try {
          const savedRunId = localStorage.getItem(ACTIVE_RUN_ID_KEY);
          if (savedRunId) {
            void attachToRun(savedRunId, true);
          }
        } catch {
          // ignore
        }
      }
    })();
  }, [engineConnected, checkPendingLaunchTarget, attachToRun]);

  // Check for new CLI LaunchTarget whenever window regains focus (e.g. `prism .` while app is already open)
  useEffect(() => {
    if (!engineConnected) return;
    const onFocus = () => {
      void checkPendingLaunchTarget();
    };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [engineConnected, checkPendingLaunchTarget]);

  const handleRescanRun = useCallback(async () => {
    if (!activeRun || rescanning) return;
    const workingTreeMode = inferWorkingTreeMode(activeRun.pr);
    setRescanning(true);
    setDismissedRunningOverlay(false);
    setScanProgress({
      runId: 'pending',
      stage: 'fetching-pr',
      percent: 6,
      message: workingTreeMode
        ? 'Đang quét lại Working Tree & đối chiếu Delta với phiên trước...'
        : 'Đang quét lại PR & đối chiếu Delta với phiên trước...',
      timestamp: new Date().toISOString()
    });
    try {
      const { runId } = await apiClient.startReview({
        repoPath: activeRun.repoPath,
        prNumber: workingTreeMode ? undefined : activeRun.pr.number,
        baseRef: workingTreeMode ? undefined : activeRun.pr.baseRef,
        headRef: workingTreeMode ? undefined : activeRun.pr.headRef,
        workingTreeMode,
        provider,
        smartScope: true
      });
      await attachToRun(runId);
    } catch (err) {
      setScanProgress(null);
      notify(
        'error',
        'Không thể quét lại PR',
        err instanceof Error ? err.message : undefined
      );
    } finally {
      setRescanning(false);
    }
  }, [activeRun, rescanning, provider, attachToRun, notify]);

  const handleResumeRun = useCallback(
    async (run: ReviewRun) => {
      const workingTreeMode = inferWorkingTreeMode(run.pr);
      setStartingRun(true);
      setDismissedRunningOverlay(false);
      setScanProgress({
        runId: run.id,
        stage: 'running-ai-batches',
        percent: 65,
        message: 'Đang tiếp tục các batch AI từ Checkpoint...',
        timestamp: new Date().toISOString()
      });
      try {
        const { runId } = await apiClient.startReview({
          repoPath: run.repoPath,
          prNumber: workingTreeMode ? undefined : run.pr.number,
          baseRef: workingTreeMode ? undefined : run.pr.baseRef,
          headRef: workingTreeMode ? undefined : run.pr.headRef,
          workingTreeMode,
          provider: run.provider,
          resumeRunId: run.id,
          smartScope: true
        });
        await attachToRun(runId);
      } catch (err) {
        setScanProgress(null);
        notify(
          'error',
          'Không thể tiếp tục từ Checkpoint',
          err instanceof Error ? err.message : undefined
        );
      } finally {
        setStartingRun(false);
      }
    },
    [attachToRun, notify]
  );

  const handleDeleteRun = useCallback(
    async (runId: string) => {
      try {
        await apiClient.deleteRun(runId);
        setRecentRuns((prev) => prev.filter((r) => r.id !== runId));
        try {
          if (localStorage.getItem(ACTIVE_RUN_ID_KEY) === runId) {
            localStorage.removeItem(ACTIVE_RUN_ID_KEY);
          }
          localStorage.removeItem(`prism-run-state:${runId}`);
        } catch {
          // ignore
        }
        notify('info', 'Đã xóa phiên review khỏi lịch sử');
      } catch (err) {
        notify(
          'error',
          'Không thể xóa phiên review',
          err instanceof Error ? err.message : undefined
        );
      }
    },
    [notify]
  );

  const handleCancelScan = useCallback(async () => {
    streamUnsubRef.current?.();
    streamUnsubRef.current = null;
    liveWatchScanUnsubRef.current?.();
    liveWatchScanUnsubRef.current = null;
    if (liveWatchDebounceRef.current !== null) {
      window.clearTimeout(liveWatchDebounceRef.current);
      liveWatchDebounceRef.current = null;
    }
    const cancelTargetId =
      activeRun?.status === 'running' ? activeRun.id : scanProgress?.runId ?? null;
    if (cancelTargetId) {
      try {
        await apiClient.cancelRun(cancelTargetId);
      } catch {
        // ignore
      }
    }
    setActiveRun(null);
    setScanProgress(null);
    setDismissedRunningOverlay(false);
    setVerificationOpen(false);
    setBrokenSelectorCount(0);
    lastSelfHealingRunIdRef.current = null;
    void apiClient
      .listRuns()
      .then((runs) => setRecentRuns(runs))
      .catch(() => {});
    if (zenModeRef.current) {
      const prev = preZenPanesRef.current;
      setShowSidebar(prev.sidebar || !prev.inspector);
      setShowInspector(prev.inspector);
    }
    setZenMode(false);
    setLiveWatchActive(false);
    setLiveWatchRefreshing(false);
    setLiveWatchResolvedDelta(0);
    liveWatchBaselineFindingsRef.current = null;
    setAppliedPatches({});
    try {
      localStorage.removeItem(ACTIVE_RUN_ID_KEY);
    } catch {
      // ignore
    }
    void refreshRuns();
  }, [activeRun, refreshRuns]);

  const handleEnterLiveReview = useCallback(async () => {
    const targetId = activeRun?.id || scanProgress?.runId;
    if (targetId && targetId !== 'pending') {
      try {
        const latest = await apiClient.getRun(targetId);
        setActiveRun(latest);
        if (!selectedUnitId || !latest.units.some((u) => u.id === selectedUnitId)) {
          initializeRunCockpit(latest);
        }
      } catch {
        if (activeRun && !selectedUnitId) {
          initializeRunCockpit(activeRun);
        }
      }
    } else if (activeRun && !selectedUnitId) {
      initializeRunCockpit(activeRun);
    }
    setDismissedRunningOverlay(true);
    notify(
      'info',
      'Đã vào Cockpit với kết quả AST + Repo DNA',
      'AI vẫn đang chạy nền và sẽ tự động đổ thêm nhận xét khi hoàn tất.'
    );
  }, [activeRun, scanProgress, selectedUnitId, initializeRunCockpit, notify]);

  const handleGoHome = useCallback(() => {
    streamUnsubRef.current?.();
    streamUnsubRef.current = null;
    liveWatchScanUnsubRef.current?.();
    liveWatchScanUnsubRef.current = null;
    if (liveWatchDebounceRef.current !== null) {
      window.clearTimeout(liveWatchDebounceRef.current);
      liveWatchDebounceRef.current = null;
    }
    setActiveRun(null);
    setScanProgress(null);
    setDismissedRunningOverlay(false);
    setVerificationOpen(false);
    setBrokenSelectorCount(0);
    lastSelfHealingRunIdRef.current = null;
    if (zenModeRef.current) {
      const prev = preZenPanesRef.current;
      setShowSidebar(prev.sidebar || !prev.inspector);
      setShowInspector(prev.inspector);
    }
    setZenMode(false);
    setLiveWatchActive(false);
    setLiveWatchRefreshing(false);
    setLiveWatchResolvedDelta(0);
    liveWatchBaselineFindingsRef.current = null;
    setAppliedPatches({});
    try {
      localStorage.removeItem(ACTIVE_RUN_ID_KEY);
    } catch {
      // ignore
    }
    void refreshRuns();
  }, [refreshRuns]);

  // Derived cockpit values
  const totalTabCounts = useMemo(
    () => countByTab(activeRun?.findings ?? []),
    [activeRun?.findings]
  );

  const pendingTabCounts = useMemo(
    () => countPendingByTab(activeRun?.findings ?? []),
    [activeRun?.findings]
  );

  const { acceptedCount, resolvedFindingsCount, pendingAstCritHighCount } = useMemo(() => {
    if (!activeRun) {
      return { acceptedCount: 0, resolvedFindingsCount: 0, pendingAstCritHighCount: 0 };
    }
    let accepted = 0;
    let resolved = 0;
    let astCritHigh = 0;
    for (const f of activeRun.findings) {
      if (f.decision === 'accepted') accepted++;
      if (f.decision !== 'pending') resolved++;
      if (
        f.decision === 'pending' &&
        f.source === 'ast-100' &&
        (f.severity === 'critical' || f.severity === 'high')
      ) {
        astCritHigh++;
      }
    }
    return {
      acceptedCount: accepted,
      resolvedFindingsCount: resolved,
      pendingAstCritHighCount: astCritHigh
    };
  }, [activeRun]);

  const reviewableUnits = useMemo(
    () =>
      activeRun
        ? activeRun.units.filter((u) => !(u.riskTier === 'noise' || u.files.every((f) => f.isNoise)))
        : [],
    [activeRun]
  );

  const reviewedCount = useMemo(() => {
    if (reviewableUnits.length === 0) return 0;
    let count = 0;
    for (const u of reviewableUnits) {
      if (reviewedUnitIds.has(u.id)) count++;
    }
    return count;
  }, [reviewableUnits, reviewedUnitIds]);

  const changedFilesSincePrevSet = useMemo(
    () => new Set(activeRun?.changedFilesSincePrevRun ?? []),
    [activeRun?.changedFilesSincePrevRun]
  );

  const selectedUnit = useMemo(
    () => activeRun?.units.find((u) => u.id === selectedUnitId) ?? null,
    [activeRun, selectedUnitId]
  );

  const effectiveSelectedUnit = useMemo(() => {
    if (!selectedUnit) return null;
    if (!onlyChangedSincePrevRun || changedFilesSincePrevSet.size === 0) {
      return selectedUnit;
    }
    const filteredFiles = selectedUnit.files.filter((f) => changedFilesSincePrevSet.has(f.path));
    if (filteredFiles.length === 0) return selectedUnit;
    return {
      ...selectedUnit,
      files: filteredFiles
    };
  }, [selectedUnit, onlyChangedSincePrevRun, changedFilesSincePrevSet]);

  const effectiveFilePath = useMemo(() => {
    if (!effectiveSelectedUnit || effectiveSelectedUnit.files.length === 0) return null;
    if (selectedFilePath && effectiveSelectedUnit.files.some((f) => f.path === selectedFilePath)) {
      return selectedFilePath;
    }
    return effectiveSelectedUnit.files[0]?.path ?? null;
  }, [effectiveSelectedUnit, selectedFilePath]);

  // Exact visible ordered units matching UnitSidebar (with useDeferredValue for zero-lag typing!)
  const visibleOrderedUnits = useMemo(() => {
    if (!activeRun) return [];
    const findingsMap = new Map<string, number>();
    for (const f of activeRun.findings) {
      if (!matchesFilterTab(f, activeTab)) continue;
      if (!matchesSeverityFilter(f, onlyHighSeverity)) continue;
      findingsMap.set(f.unitId, (findingsMap.get(f.unitId) ?? 0) + 1);
    }
    const q = deferredSidebarSearch.trim().toLowerCase();
    const baseSorted = reviewableUnits
      .filter((u) => {
        const count = findingsMap.get(u.id) ?? 0;
        if ((onlyWithFindings || onlyHighSeverity || activeTab !== 'all') && count === 0) {
          return false;
        }
        if (hideReviewed && reviewedUnitIds.has(u.id)) return false;
        if (
          onlyChangedSincePrevRun &&
          changedFilesSincePrevSet.size > 0 &&
          !u.files.some((f) => changedFilesSincePrevSet.has(f.path))
        ) {
          return false;
        }
        if (!q) return true;
        return (
          u.name.toLowerCase().includes(q) ||
          u.featureCluster.toLowerCase().includes(q) ||
          u.files.some((f) => f.path.toLowerCase().includes(q))
        );
      })
      .sort((a, b) => {
        const aCount = findingsMap.get(a.id) ?? 0;
        const bCount = findingsMap.get(b.id) ?? 0;
        const aHas = aCount > 0 ? 1 : 0;
        const bHas = bCount > 0 ? 1 : 0;
        if (bHas !== aHas) return bHas - aHas;
        const diff = RISK_META[a.riskTier].order - RISK_META[b.riskTier].order;
        if (diff !== 0) return diff;
        if (bCount !== aCount) return bCount - aCount;
        return b.riskScore - a.riskScore;
      });

    if (groupMode === 'chapters') {
      const buckets = new Map<ReadingChapterId, AngularUnit[]>();
      for (const u of baseSorted) {
        const chapterId = inferUnitChapter(u);
        const arr = buckets.get(chapterId) ?? [];
        arr.push(u);
        buckets.set(chapterId, arr);
      }
      return READING_CHAPTER_ORDER.flatMap((chapterId) => {
        const chapterUnits = buckets.get(chapterId);
        if (!chapterUnits || chapterUnits.length === 0) return [];
        return [...chapterUnits].sort((a, b) => {
          const orderA = a.readingOrder ?? Number.MAX_SAFE_INTEGER;
          const orderB = b.readingOrder ?? Number.MAX_SAFE_INTEGER;
          if (orderA !== orderB) return orderA - orderB;
          return b.riskScore - a.riskScore || a.name.localeCompare(b.name);
        });
      });
    }

    if (groupMode !== 'cluster') {
      return baseSorted;
    }

    const map = new Map<string, AngularUnit[]>();
    for (const u of baseSorted) {
      const key = u.featureCluster || 'other';
      const arr = map.get(key) ?? [];
      arr.push(u);
      map.set(key, arr);
    }
    const clusterOrder = new Map(activeRun.clusters.map((c, idx) => [c.name, idx]));
    return Array.from(map.entries())
      .sort((a, b) => (clusterOrder.get(a[0]) ?? 999) - (clusterOrder.get(b[0]) ?? 999))
      .flatMap(([, list]) => list);
  }, [
    activeRun,
    reviewableUnits,
    activeTab,
    deferredSidebarSearch,
    onlyWithFindings,
    onlyHighSeverity,
    hideReviewed,
    onlyChangedSincePrevRun,
    changedFilesSincePrevSet,
    reviewedUnitIds,
    groupMode
  ]);

  // Deterministic sorted findings for active file
  const activeFileFindings = useMemo(() => {
    if (!activeRun || !selectedUnitId || !effectiveFilePath) return [];
    return activeRun.findings
      .filter(
        (f) =>
          f.unitId === selectedUnitId &&
          f.filePath === effectiveFilePath &&
          matchesFilterTab(f, activeTab) &&
          matchesSeverityFilter(f, onlyHighSeverity)
      )
      .sort(sortFindingsDeterministic);
  }, [activeRun, selectedUnitId, effectiveFilePath, activeTab, onlyHighSeverity]);

  // Auto-select first visible unit when filter hides currently selected unit
  useEffect(() => {
    if (!activeRun || visibleOrderedUnits.length === 0) return;
    if (!selectedUnitId || !visibleOrderedUnits.some((u) => u.id === selectedUnitId)) {
      const nextUnit = visibleOrderedUnits[0];
      setSelectedUnitId(nextUnit.id);
      setSelectedFilePath(
        pickSmartFileForUnit(nextUnit, activeRun.findings, activeTab, onlyHighSeverity)
      );
      setFocusedFindingId(null);
    }
  }, [activeRun, visibleOrderedUnits, selectedUnitId, activeTab, onlyHighSeverity]);

  // Auto-focus first pending finding in active file whenever file/unit/tab changes
  useEffect(() => {
    if (activeFileFindings.length === 0) {
      setFocusedFindingId(null);
      return;
    }
    setFocusedFindingId((prev) => {
      if (prev && activeFileFindings.some((f) => f.id === prev)) return prev;
      const firstPending = activeFileFindings.find((f) => f.decision === 'pending');
      return firstPending?.id ?? activeFileFindings[0].id;
    });
  }, [activeFileFindings]);

  const handleChangeTab = useCallback(
    (nextTab: ReviewFilterTab) => {
      setActiveTab(nextTab);
      if (activeRun && selectedUnit) {
        const smartFile = pickSmartFileForUnit(
          selectedUnit,
          activeRun.findings,
          nextTab,
          onlyHighSeverity
        );
        if (smartFile) setSelectedFilePath(smartFile);
      }
      setFocusedFindingId(null);
    },
    [activeRun, selectedUnit, onlyHighSeverity]
  );

  const handleSelectUnit = useCallback(
    (unitId: string, filePath?: string) => {
      setSelectedUnitId(unitId);
      if (filePath) {
        setSelectedFilePath(filePath);
      } else if (activeRun) {
        const unit = activeRun.units.find((u) => u.id === unitId);
        setSelectedFilePath(
          pickSmartFileForUnit(unit, activeRun.findings, activeTab, onlyHighSeverity)
        );
      }
      setFocusedFindingId(null);
    },
    [activeRun, activeTab, onlyHighSeverity]
  );

  const selectedUnitIndex = useMemo(
    () => visibleOrderedUnits.findIndex((u) => u.id === selectedUnitId),
    [visibleOrderedUnits, selectedUnitId]
  );

  const handleStepUnit = useCallback(
    (direction: 1 | -1) => {
      if (visibleOrderedUnits.length === 0) return;
      const nextIdx = Math.max(
        0,
        Math.min(visibleOrderedUnits.length - 1, selectedUnitIndex + direction)
      );
      const target = visibleOrderedUnits[nextIdx];
      if (target && target.id !== selectedUnitId) {
        handleSelectUnit(target.id);
      }
    },
    [visibleOrderedUnits, selectedUnitIndex, selectedUnitId, handleSelectUnit]
  );

  const handleToggleUnitReviewed = useCallback((unitId: string) => {
    setReviewedUnitIds((prev) => {
      const next = new Set(prev);
      if (next.has(unitId)) next.delete(unitId);
      else next.add(unitId);
      return next;
    });
  }, []);

  const handleMarkReviewedAndNext = useCallback(
    (unitId: string) => {
      const nextReviewed = new Set(reviewedUnitIds);
      nextReviewed.add(unitId);
      setReviewedUnitIds(nextReviewed);

      const curIdx = visibleOrderedUnits.findIndex((u) => u.id === unitId);
      const nextUnreviewed =
        (curIdx >= 0
          ? visibleOrderedUnits.slice(curIdx + 1).find((u) => !nextReviewed.has(u.id))
          : undefined) ??
        visibleOrderedUnits.slice(0, Math.max(0, curIdx)).find((u) => !nextReviewed.has(u.id));

      if (nextUnreviewed) {
        handleSelectUnit(nextUnreviewed.id);
      } else {
        notify('success', 'Đã xem hết tất cả nhóm hiển thị!', 'Bạn có thể bấm Xuất Review ở góc trên phải.');
      }
    },
    [reviewedUnitIds, visibleOrderedUnits, handleSelectUnit, notify]
  );

  // Cross-file & Cross-unit `n` / `p` finding navigation!
  const handleStepFinding = useCallback(
    (direction: 1 | -1) => {
      if (!activeRun || !selectedUnit) return;

      const curIdx = activeFileFindings.findIndex((f) => f.id === focusedFindingId);
      const nextInFileIdx = curIdx + direction;

      // 1. Stay inside current file if within bounds
      if (
        activeFileFindings.length > 0 &&
        curIdx >= 0 &&
        nextInFileIdx >= 0 &&
        nextInFileIdx < activeFileFindings.length
      ) {
        setFocusedFindingId(activeFileFindings[nextInFileIdx].id);
        return;
      }

      // 2. If no finding focused yet in current file, focus first/last
      if (activeFileFindings.length > 0 && curIdx < 0) {
        setFocusedFindingId(
          direction === 1
            ? activeFileFindings[0].id
            : activeFileFindings[activeFileFindings.length - 1].id
        );
        return;
      }

      // 3. Jump to next/previous file with matching findings inside the SAME unit
      const curFileIdx = selectedUnit.files.findIndex((f) => f.path === effectiveFilePath);
      const fileCount = selectedUnit.files.length;
      if (fileCount > 1 && curFileIdx >= 0) {
        const candidateFiles =
          direction === 1
            ? selectedUnit.files.slice(curFileIdx + 1)
            : [...selectedUnit.files.slice(0, curFileIdx)].reverse();

        for (const file of candidateFiles) {
          const matches = activeRun.findings
            .filter(
              (f) =>
                f.unitId === selectedUnit.id &&
                f.filePath === file.path &&
                matchesFilterTab(f, activeTab) &&
                matchesSeverityFilter(f, onlyHighSeverity)
            )
            .sort(sortFindingsDeterministic);
          if (matches.length > 0) {
            setSelectedFilePath(file.path);
            setFocusedFindingId(direction === 1 ? matches[0].id : matches[matches.length - 1].id);
            return;
          }
        }
      }

      // 4. Jump to next/previous unit in visibleOrderedUnits with findings (preferring pending)
      if (visibleOrderedUnits.length > 1 && selectedUnitIndex >= 0) {
        const orderedCandidates =
          direction === 1
            ? [
                ...visibleOrderedUnits.slice(selectedUnitIndex + 1),
                ...visibleOrderedUnits.slice(0, selectedUnitIndex)
              ]
            : [
                ...[...visibleOrderedUnits.slice(0, selectedUnitIndex)].reverse(),
                ...[...visibleOrderedUnits.slice(selectedUnitIndex + 1)].reverse()
              ];

        const findUnitTarget = (requirePending: boolean) => {
          for (const candidateUnit of orderedCandidates) {
            const unitMatches = activeRun.findings.filter(
              (f) =>
                f.unitId === candidateUnit.id &&
                matchesFilterTab(f, activeTab) &&
                matchesSeverityFilter(f, onlyHighSeverity) &&
                (!requirePending || f.decision === 'pending')
            );
            if (unitMatches.length === 0) continue;
            const smartFile =
              pickSmartFileForUnit(candidateUnit, activeRun.findings, activeTab, onlyHighSeverity) ??
              unitMatches[0].filePath;
            const fileMatches = activeRun.findings
              .filter(
                (f) =>
                  f.unitId === candidateUnit.id &&
                  f.filePath === smartFile &&
                  matchesFilterTab(f, activeTab) &&
                  matchesSeverityFilter(f, onlyHighSeverity)
              )
              .sort(sortFindingsDeterministic);
            const chosen =
              (requirePending ? fileMatches.find((f) => f.decision === 'pending') : undefined) ??
              (direction === 1 ? fileMatches[0] : fileMatches[fileMatches.length - 1]);
            if (chosen) {
              setSelectedUnitId(candidateUnit.id);
              setSelectedFilePath(smartFile);
              setFocusedFindingId(chosen.id);
              notify('info', `Chuyển sang ${candidateUnit.name}`, smartFile, { durationMs: 2200 });
              return true;
            }
          }
          return false;
        };

        if (findUnitTarget(true) || findUnitTarget(false)) {
          return;
        }
      }

      // 5. Fallback wrap inside current file
      if (activeFileFindings.length > 0) {
        const wrapped =
          (curIdx + direction + activeFileFindings.length) % activeFileFindings.length;
        setFocusedFindingId(activeFileFindings[wrapped].id);
      }
    },
    [
      activeRun,
      selectedUnit,
      activeFileFindings,
      focusedFindingId,
      effectiveFilePath,
      activeTab,
      onlyHighSeverity,
      visibleOrderedUnits,
      selectedUnitIndex,
      notify
    ]
  );

  // Single Finding Update with Out-of-Order Seq Guard + 5-Second Undo Toast
  const handleUpdateFinding = useCallback(
    async (
      findingId: string,
      patch: {
        decision?: FindingDecision;
        editedMessage?: string;
        falsePositiveReason?: string;
        suppressionScope?: SuppressionScope;
      },
      options?: { silentUndo?: boolean }
    ) => {
      if (!activeRun) return;
      const runId = activeRun.id;
      const existing = activeRun.findings.find((f) => f.id === findingId);
      const prevDecision = existing?.decision;

      // Increment per-finding mutation sequence so out-of-order HTTP responses cannot overwrite newer state
      const seq = (findingMutationSeqRef.current.get(findingId) ?? 0) + 1;
      findingMutationSeqRef.current.set(findingId, seq);

      // Auto-advance focus to next pending finding when triaging a finding out of 'pending'
      if (patch.decision && patch.decision !== 'pending') {
        const curIdx = activeFileFindings.findIndex((f) => f.id === findingId);
        if (curIdx >= 0) {
          const nextPending =
            activeFileFindings.slice(curIdx + 1).find((f) => f.decision === 'pending') ??
            activeFileFindings.slice(0, curIdx).find((f) => f.decision === 'pending');
          if (nextPending) {
            setFocusedFindingId(nextPending.id);
          }
        }
      }

      // Optimistic update
      setActiveRun((prev) => {
        if (!prev || prev.id !== runId) return prev;
        const nextFindings = prev.findings.map((f) =>
          f.id === findingId
            ? {
                ...f,
                decision: patch.decision ?? f.decision,
                editedMessage:
                  patch.editedMessage !== undefined ? patch.editedMessage : f.editedMessage
              }
            : f
        );
        return { ...prev, findings: nextFindings };
      });

      // 5-second Undo toast for single-card Accept / Dismiss triage
      if (
        !options?.silentUndo &&
        prevDecision &&
        patch.decision &&
        patch.decision !== prevDecision &&
        (patch.decision === 'accepted' || patch.decision === 'dismissed')
      ) {
        notify(
          'info',
          patch.decision === 'accepted' ? 'Đã chấp nhận nhận xét' : 'Đã bỏ qua nhận xét',
          existing?.title,
          {
            durationMs: 5000,
            action: {
              label: 'Hoàn tác',
              onClick: () => {
                void handleUpdateFinding(findingId, { decision: prevDecision }, { silentUndo: true });
              }
            }
          }
        );
      }

      try {
        const updated = await apiClient.updateFinding(runId, findingId, patch);
        // Out-of-order guard: ignore stale response if user already triggered a newer mutation
        if (findingMutationSeqRef.current.get(findingId) !== seq) return;

        setActiveRun((prev) => {
          if (!prev || prev.id !== runId) return prev;
          return {
            ...prev,
            findings: prev.findings.map((f) => (f.id === findingId ? updated : f))
          };
        });
        if (patch.decision === 'false-positive') {
          notify(
            'info',
            'Đã ghi nhận Báo sai (False Positive)',
            'PrismReview sẽ lọc bỏ mẫu tương tự trong các lần quét sau.'
          );
        }
      } catch (err) {
        if (findingMutationSeqRef.current.get(findingId) === seq && existing) {
          setActiveRun((prev) => {
            if (!prev || prev.id !== runId) return prev;
            return {
              ...prev,
              findings: prev.findings.map((f) => (f.id === findingId ? existing : f))
            };
          });
        }
        notify(
          'error',
          'Không thể lưu trạng thái nhận xét',
          err instanceof Error ? err.message : undefined
        );
      }
    },
    [activeRun, activeFileFindings, notify]
  );

  // FEATURE 1: Create & Delete Manual Human Inline Comments
  const handleCreateManualFinding = useCallback(
    async (req: CreateManualFindingRequest) => {
      if (!activeRun) return;
      const runId = activeRun.id;
      try {
        const res = await apiClient.createManualFinding(runId, req);
        setActiveRun((prev) => {
          if (!prev || prev.id !== runId) return prev;
          const nextUnits = prev.units.map((u) =>
            u.id === req.unitId
              ? {
                  ...u,
                  findingCounts: {
                    ...u.findingCounts,
                    total: u.findingCounts.total + 1
                  }
                }
              : u
          );
          return {
            ...prev,
            summary: res.summary,
            units: nextUnits,
            findings: [...prev.findings, res.finding]
          };
        });
        setFocusedFindingId(res.finding.id);
        notify('success', 'Đã thêm nhận xét thủ công (Đã chốt)', `${req.filePath}:${req.line}`);
      } catch (err) {
        notify(
          'error',
          'Không thể lưu nhận xét thủ công',
          err instanceof Error ? err.message : undefined
        );
        throw err;
      }
    },
    [activeRun, notify]
  );

  const handleDeleteManualFinding = useCallback(
    async (findingId: string) => {
      if (!activeRun) return;
      const runId = activeRun.id;
      const target = activeRun.findings.find((f) => f.id === findingId);
      try {
        const res = await apiClient.deleteManualFinding(runId, findingId);
        setActiveRun((prev) => {
          if (!prev || prev.id !== runId) return prev;
          const nextUnits = target
            ? prev.units.map((u) =>
                u.id === target.unitId
                  ? {
                      ...u,
                      findingCounts: {
                        ...u.findingCounts,
                        total: Math.max(0, u.findingCounts.total - 1)
                      }
                    }
                  : u
              )
            : prev.units;
          return {
            ...prev,
            summary: res.summary,
            units: nextUnits,
            findings: prev.findings.filter((f) => f.id !== findingId)
          };
        });
        notify('info', 'Đã xóa nhận xét thủ công');
      } catch (err) {
        notify(
          'error',
          'Không thể xóa nhận xét',
          err instanceof Error ? err.message : undefined
        );
      }
    },
    [activeRun, notify]
  );

  // FEATURE 2: On-Demand AI Deep-Dive per Unit (`✨ Soi AI`)
  const handleReviewUnitWithAi = useCallback(
    async (
      unitId: string,
      chosenProvider: 'claude-cli' | 'codex-cli' | 'both',
      customFocus?: string
    ) => {
      if (!activeRun || aiReviewingUnitId) return;
      const runId = activeRun.id;
      const targetUnit = activeRun.units.find((u) => u.id === unitId);
      setAiReviewingUnitId(unitId);
      try {
        const res = await apiClient.reviewUnitWithAi(runId, unitId, {
          provider: chosenProvider,
          customFocus: customFocus?.trim() || undefined
        });
        setActiveRun((prev) => {
          if (!prev || prev.id !== runId) return prev;
          const addedCount = res.addedFindings.length;
          const nextUnits = prev.units.map((u) =>
            u.id === unitId
              ? {
                  ...u,
                  findingCounts: {
                    ...u.findingCounts,
                    ai: u.findingCounts.ai + addedCount,
                    total: u.findingCounts.total + addedCount
                  }
                }
              : u
          );
          return {
            ...prev,
            summary: res.summary,
            units: nextUnits,
            findings: res.findings,
            ...(res.runAiUsage ? { aiUsage: res.runAiUsage } : {})
          };
        });
        void refreshAiBudgetStatus();

        const usageTag = res.aiUsage
          ? res.aiUsage.cachedUnits > 0 && res.aiUsage.inputTokens + res.aiUsage.outputTokens === 0
            ? ' · Cache Hit (0 tok)'
            : ` · ${formatCompactTokens(res.aiUsage.inputTokens + res.aiUsage.outputTokens)} tok (${formatUsd(res.aiUsage.costUsd)})`
          : '';

        if (res.aiUsage?.budgetNotice) {
          notify(
            'info',
            `Soi AI dừng do Hạn mức trên ${targetUnit?.name ?? 'Unit'}`,
            res.aiUsage.budgetNotice
          );
        } else if (res.addedFindings.length > 0) {
          const firstAdded = res.addedFindings[0];
          setSelectedFilePath(firstAdded.filePath);
          setFocusedFindingId(firstAdded.id);
          notify(
            'success',
            `Soi AI hoàn tất trên ${targetUnit?.name ?? 'Unit'}`,
            `Phát hiện thêm ${res.addedFindings.length} vấn đề mới${usageTag}.`
          );
        } else {
          notify(
            'info',
            `Soi AI hoàn tất trên ${targetUnit?.name ?? 'Unit'}`,
            `Không phát hiện thêm vấn đề logic hay bảo mật mới${usageTag}.`
          );
        }
      } catch (err) {
        notify(
          'error',
          'Soi AI trên Unit thất bại',
          err instanceof Error ? err.message : undefined
        );
      } finally {
        setAiReviewingUnitId(null);
      }
    },
    [activeRun, aiReviewingUnitId, notify, refreshAiBudgetStatus]
  );

  // Unified Single-Request Bulk Triage with 6-Second Undo Toast
  const runBatchDecision = useCallback(
    async (
      targets: Finding[],
      decision: FindingDecision,
      successTitle: string,
      successDescription?: string
    ) => {
      if (!activeRun || targets.length === 0) return;
      const runId = activeRun.id;
      const undoSnapshot: BatchFindingUpdateItem[] = targets.map((t) => ({
        findingId: t.id,
        decision: t.decision
      }));
      const updates: BatchFindingUpdateItem[] = targets.map((t) => ({
        findingId: t.id,
        decision
      }));
      const targetIds = new Set(targets.map((t) => t.id));

      setBatchBusy(true);
      setActiveRun((prev) => {
        if (!prev || prev.id !== runId) return prev;
        return {
          ...prev,
          findings: prev.findings.map((f) => (targetIds.has(f.id) ? { ...f, decision } : f))
        };
      });

      if (decision !== 'pending' && focusedFindingId && targetIds.has(focusedFindingId)) {
        const curIdx = activeFileFindings.findIndex((f) => f.id === focusedFindingId);
        const nextPending =
          (curIdx >= 0
            ? activeFileFindings
                .slice(curIdx + 1)
                .find((f) => !targetIds.has(f.id) && f.decision === 'pending')
            : undefined) ??
          activeFileFindings.find((f) => !targetIds.has(f.id) && f.decision === 'pending');
        if (nextPending) {
          setFocusedFindingId(nextPending.id);
        }
      }

      try {
        const res = await apiClient.batchUpdateFindings(runId, updates);
        const updatedMap = new Map(res.updated.map((u) => [u.id, u]));
        setActiveRun((prev) => {
          if (!prev || prev.id !== runId) return prev;
          return {
            ...prev,
            summary: res.summary,
            findings: prev.findings.map((f) => updatedMap.get(f.id) ?? f)
          };
        });

        notify('success', successTitle, successDescription, {
          durationMs: 6000,
          action: {
            label: 'Hoàn tác',
            onClick: () => {
              void (async () => {
                setBatchBusy(true);
                try {
                  const undoRes = await apiClient.batchUpdateFindings(runId, undoSnapshot);
                  const revertedMap = new Map(undoRes.updated.map((u) => [u.id, u]));
                  setActiveRun((prev) => {
                    if (!prev || prev.id !== runId) return prev;
                    return {
                      ...prev,
                      summary: undoRes.summary,
                      findings: prev.findings.map((f) => revertedMap.get(f.id) ?? f)
                    };
                  });
                  notify('info', `Đã hoàn tác ${undoSnapshot.length} nhận xét`);
                } catch (undoErr) {
                  notify(
                    'error',
                    'Hoàn tác thất bại',
                    undoErr instanceof Error ? undoErr.message : undefined
                  );
                } finally {
                  setBatchBusy(false);
                }
              })();
            }
          }
        });
      } catch (err) {
        const revertMap = new Map(undoSnapshot.map((u) => [u.findingId, u.decision!]));
        setActiveRun((prev) => {
          if (!prev || prev.id !== runId) return prev;
          return {
            ...prev,
            findings: prev.findings.map((f) =>
              revertMap.has(f.id) ? { ...f, decision: revertMap.get(f.id)! } : f
            )
          };
        });
        notify(
          'error',
          'Cập nhật hàng loạt thất bại',
          err instanceof Error ? err.message : undefined
        );
      } finally {
        setBatchBusy(false);
      }
    },
    [activeRun, activeFileFindings, focusedFindingId, notify]
  );

  const handleAcceptAllAstHigh = useCallback(() => {
    if (!activeRun) return;
    const targets = activeRun.findings.filter(
      (f) =>
        f.decision === 'pending' &&
        f.source === 'ast-100' &&
        (f.severity === 'critical' || f.severity === 'high')
    );
    if (targets.length === 0) {
      notify('info', 'Không còn lỗi AST 100% Critical/High nào đang chờ chốt.');
      return;
    }
    void runBatchDecision(
      targets,
      'accepted',
      `Đã chốt nhanh ${targets.length} lỗi cứng AST 100%`,
      'Sẵn sàng đẩy lên GitHub hoặc xuất Fix Prompt.'
    );
  }, [activeRun, notify, runBatchDecision]);

  const handleAcceptTabPending = useCallback(
    (tab: ReviewFilterTab) => {
      if (!activeRun) return;
      const targets = activeRun.findings.filter(
        (f) => f.decision === 'pending' && matchesFilterTab(f, tab)
      );
      if (targets.length === 0) return;
      void runBatchDecision(
        targets,
        'accepted',
        `Đã chốt ${targets.length} lỗi đang chờ trong tab`,
        'Bấm Hoàn tác nếu cần khôi phục lại trạng thái trước đó.'
      );
    },
    [activeRun, runBatchDecision]
  );

  const handleAcceptFilePending = useCallback(
    (filePath: string) => {
      if (!activeRun) return;
      const targets = activeRun.findings.filter(
        (f) =>
          f.filePath === filePath &&
          f.decision === 'pending' &&
          matchesFilterTab(f, activeTab) &&
          matchesSeverityFilter(f, onlyHighSeverity)
      );
      if (targets.length === 0) return;
      void runBatchDecision(
        targets,
        'accepted',
        `Đã chốt ${targets.length} lỗi trong file`,
        filePath
      );
    },
    [activeRun, activeTab, onlyHighSeverity, runBatchDecision]
  );

  const handleBatchUpdateRule = useCallback(
    (ruleId: string, decision: FindingDecision) => {
      if (!activeRun) return;
      const targets = activeRun.findings.filter(
        (f) => f.ruleId === ruleId && f.decision === 'pending'
      );
      if (targets.length === 0) return;
      const verb = decision === 'accepted' ? 'Đã chốt' : 'Đã bỏ qua';
      void runBatchDecision(
        targets,
        decision,
        `${verb} ${targets.length} lỗi rule ${ruleId}`,
        'Áp dụng cho toàn bộ PR trong 1 thao tác.'
      );
    },
    [activeRun, runBatchDecision]
  );

  const handleJumpToFile = useCallback(
    (filePath: string, findingId?: string, line?: number) => {
      if (!activeRun) return;
      const targetUnit = activeRun.units.find((u) =>
        u.files.some((f) => f.path === filePath)
      );
      if (!targetUnit) return;

      if (findingId) {
        const targetFinding = activeRun.findings.find((f) => f.id === findingId);
        if (targetFinding) {
          if (!matchesFilterTab(targetFinding, activeTab)) {
            setActiveTab('all');
          }
          if (!matchesSeverityFilter(targetFinding, onlyHighSeverity)) {
            setOnlyHighSeverity(false);
          }
        }
        setFocusedFindingId(findingId);
      }

      setSelectedUnitId(targetUnit.id);
      setSelectedFilePath(filePath);
      if (
        onlyChangedSincePrevRun &&
        changedFilesSincePrevSet.size > 0 &&
        !changedFilesSincePrevSet.has(filePath)
      ) {
        setOnlyChangedSincePrevRun(false);
      }

      if (line && line > 0) {
        setHighlightLineRequest({ filePath, line, seq: Date.now() });
      }
    },
    [activeRun, activeTab, onlyHighSeverity, onlyChangedSincePrevRun, changedFilesSincePrevSet]
  );

  const handleJumpToDiffLine = useCallback(
    (unitId: string, filePath: string, line: number) => {
      setSelectedUnitId(unitId);
      setSelectedFilePath(filePath);
      setFocusMode(false);
      setHighlightLineRequest({ filePath, line: Math.max(1, line), seq: Date.now() });
    },
    []
  );

  const handleSelectClusterFromBriefing = useCallback((clusterName: string) => {
    setShowSidebar(true);
    setGroupMode('cluster');
    setSidebarSearch(clusterName);
  }, []);

  const handlePeekFile = useCallback(
    (filePath: string, line: number, title?: string, subtitle?: string) => {
      setCodePeek({ open: true, filePath, line: Math.max(1, line), title, subtitle });
    },
    []
  );

  const handleOpenBlastRadius = useCallback(() => {
    setShowInspector(true);
    setInspectorTab('blast');
  }, []);

  const handleCreateRuleFromFinding = useCallback((finding: Finding) => {
    setRuleStudioDraft({
      prompt: `Phát hiện và cảnh báo: ${finding.title}. ${finding.message}`,
      sample: finding.codeSnippet ?? finding.suggestion ?? ''
    });
    setRuleStudioOpen(true);
  }, []);

  const handleCopySuccess = useCallback(
    (label: string) => {
      notify('success', label);
    },
    [notify]
  );

  const handleUnacceptFinding = useCallback(
    (id: string) => {
      void handleUpdateFinding(id, { decision: 'pending' }, { silentUndo: true });
    },
    [handleUpdateFinding]
  );

  const handleOpenExport = useCallback((tab: 'github' | 'prompt') => {
    setExportModal({ open: true, tab });
  }, []);

  const handleToggleTheme = useCallback(() => {
    setTheme((t) => (t === 'dark' ? 'light' : 'dark'));
  }, []);

  const handleToggleSidebar = useCallback(() => {
    setShowSidebar((v) => !v);
  }, []);

  const handleToggleInspector = useCallback(() => {
    setShowInspector((v) => !v);
  }, []);

  const handleToggleZenMode = useCallback(() => {
    if (!zenMode) {
      preZenPanesRef.current = {
        sidebar: showSidebar,
        inspector: showInspector
      };
      setShowSidebar(false);
      setShowInspector(false);
      setZenMode(true);
    } else {
      const prev = preZenPanesRef.current;
      setShowSidebar(prev.sidebar || !prev.inspector);
      setShowInspector(prev.inspector);
      setZenMode(false);
    }
  }, [zenMode, showSidebar, showInspector]);

  // Auto-exit Zen mode when the user manually re-opens Sidebar or Inspector
  useEffect(() => {
    if (zenMode && (showSidebar || showInspector)) {
      setZenMode(false);
    }
  }, [zenMode, showSidebar, showInspector]);

  const handleToggleOnlyWithFindings = useCallback(() => {
    setOnlyWithFindings((v) => !v);
  }, []);

  const handleToggleOnlyHighSeverity = useCallback(() => {
    setOnlyHighSeverity((v) => !v);
  }, []);

  const handleToggleHideReviewed = useCallback(() => {
    setHideReviewed((v) => !v);
  }, []);

  const handleToggleOnlyChangedSincePrevRun = useCallback(() => {
    setOnlyChangedSincePrevRun((v) => !v);
  }, []);

  const handleToggleFocusMode = useCallback(() => {
    setFocusMode((v) => !v);
  }, []);

  const handleToggleCardsCollapsed = useCallback(() => {
    setCardsCollapsed((v) => !v);
  }, []);

  const handleToggleDiffViewMode = useCallback(() => {
    setDiffViewMode((m) => (m === 'unified' ? 'split' : 'unified'));
  }, []);

  const handleOpenBriefingOverview = useCallback(() => {
    setBriefingInitialTab('overview');
    setBriefingOpen(true);
  }, []);

  const handleOpenArchitectureGraph = useCallback(() => {
    setBriefingInitialTab('graph');
    setBriefingOpen(true);
  }, []);

  const handleOpenVerificationStudio = useCallback((tab: VerificationStudioTab = 'e2e') => {
    setVerificationMounted(true);
    setVerificationInitialTab(tab);
    setVerificationOpen(true);
  }, []);

  const handleOpenGuideHub = useCallback((tab: GuideHubTab = 'quickstart') => {
    setGuideHubTab(tab);
    setShortcutsHelpOpen(true);
  }, []);

  const handleDismissOnboarding = useCallback(() => {
    setOnboardingDismissed(true);
    try {
      localStorage.setItem(ONBOARDING_STATUS_KEY, 'dismissed');
    } catch {
      // ignore storage errors
    }
  }, []);

  const handleStartTour = useCallback((startStep = 0) => {
    // Close any open modal so the spotlight tour has a clean stage
    setShortcutsHelpOpen(false);
    setCommandState((prev) => (prev.open ? { ...prev, open: false } : prev));
    setBriefingOpen(false);
    setVerificationOpen(false);
    setRuleStudioOpen(false);
    setExportModal((prev) => (prev.open ? { ...prev, open: false } : prev));
    setCodePeek((prev) => (prev.open ? { ...prev, open: false } : prev));
    void interactiveTourLazy.preload().catch(() => {});
    setTourStepIndex(startStep);
    setTourOpen(true);
  }, []);

  const handleCloseTour = useCallback(
    (completed: boolean) => {
      setTourOpen(false);
      setOnboardingDismissed(true);
      try {
        localStorage.setItem(ONBOARDING_STATUS_KEY, completed ? 'completed' : 'dismissed');
      } catch {
        // ignore storage errors
      }
      if (completed) {
        notify(
          'success',
          'Đã hoàn tất Tour hướng dẫn 6 bước',
          'Bạn luôn có thể mở lại Trung tâm Hướng dẫn hoặc Tour từ nút ? trên thanh tiêu đề.'
        );
      }
    },
    [notify]
  );

  const handleStartDemoForTour = useCallback(() => {
    setTourStepIndex(1);
    void handleStartDemo('ast-only');
  }, [handleStartDemo]);

  const handleEnsureCockpitPanesVisible = useCallback(() => {
    setZenMode(false);
    setShowSidebar(true);
  }, []);

  const handleVerificationNotify = useCallback(
    (toast: {
      kind: 'success' | 'error' | 'info';
      title: string;
      description?: string;
      action?: { label: string; onClick: () => void };
    }) => {
      notify(
        toast.kind,
        toast.title,
        toast.description,
        toast.action ? { action: toast.action } : undefined
      );
    },
    [notify]
  );

  const { externalBlastCount, circularCount, graphAlertCount } = useMemo(() => {
    if (!activeRun) {
      return { externalBlastCount: 0, circularCount: 0, graphAlertCount: 0 };
    }
    const extCount =
      activeRun.architectureGraph?.stats.externalImpactCount ??
      (() => {
        const extFiles = new Set<string>();
        for (const u of activeRun.units) {
          for (const c of u.blastRadius) {
            if (!c.inPr) extFiles.add(c.filePath);
          }
        }
        return extFiles.size;
      })();

    const circCount =
      activeRun.architectureGraph?.stats.circularEdgeCount ??
      activeRun.findings.filter((f) => f.ruleId === 'hygiene-circular-dependency').length;

    return {
      externalBlastCount: extCount,
      circularCount: circCount,
      graphAlertCount: extCount + circCount
    };
  }, [activeRun]);

  // WOW #1: Safe Undo for applied local file patches
  const handleUndoLocalPatch = useCallback(
    async (patchId: string, findingId: string) => {
      if (undoingPatchId) return;
      setUndoingPatchId(patchId);
      try {
        await apiClient.undoLocalPatch(patchId);
        setAppliedPatches((prev) => {
          if (!(findingId in prev)) return prev;
          const next = { ...prev };
          delete next[findingId];
          return next;
        });
        notify('info', 'Đã hoàn tác file về nguyên trạng');
      } catch (err) {
        notify(
          'error',
          'Không thể hoàn tác bản sửa',
          err instanceof Error ? err.message : undefined
        );
      } finally {
        setUndoingPatchId(null);
      }
    },
    [undoingPatchId, notify]
  );

  // WOW #1: 1-Click Apply Local Fix directly to repository file + Undo toast
  const handleApplyLocalFix = useCallback(
    async (finding: Finding) => {
      if (!activeRun || applyingFindingId) return;
      const runId = activeRun.id;
      setApplyingFindingId(finding.id);
      try {
        const res = await apiClient.applyLocalFix(runId, finding.id, { markAccepted: true });
        setAppliedPatches((prev) => ({ ...prev, [finding.id]: res.patch }));
        if (res.finding || res.summary) {
          setActiveRun((prev) => {
            if (!prev || prev.id !== runId) return prev;
            return {
              ...prev,
              summary: res.summary ?? prev.summary,
              findings: res.finding
                ? prev.findings.map((f) => (f.id === finding.id ? res.finding! : f))
                : prev.findings
            };
          });
        }
        notify(
          'success',
          `Đã ghi bản sửa vào ${fileBasename(finding.filePath)}:${finding.line}`,
          'Bấm Hoàn tác (Undo) nếu muốn khôi phục file về nguyên trạng.',
          {
            durationMs: 7000,
            action: {
              label: 'Hoàn tác (Undo)',
              onClick: () => {
                void handleUndoLocalPatch(res.patch.patchId, finding.id);
              }
            }
          }
        );
      } catch (err) {
        notify(
          'error',
          'Không thể ghi bản sửa vào file local',
          err instanceof Error ? err.message : undefined
        );
      } finally {
        setApplyingFindingId(null);
      }
    },
    [activeRun, applyingFindingId, handleUndoLocalPatch, notify]
  );

  // WOW #3A: Open file/line in detected preferred Editor (Cursor / VS Code / Zed / ...)
  const handleOpenInEditor = useCallback(
    async (filePath: string, line?: number) => {
      const targetRepo = activeRun?.repoPath || repoPath;
      if (!targetRepo || !filePath) return;
      try {
        const res = await apiClient.openInEditor({
          repoPath: targetRepo,
          filePath,
          line: Math.max(1, line ?? 1),
          editor: selectedEditor
        });
        if (!res.opened) {
          notify('error', `Không thể mở trong ${res.editorLabel || editorLabel}`, res.error);
          return;
        }
        notify(
          'info',
          `Đã mở trong ${res.editorLabel || editorLabel}`,
          `${fileBasename(filePath)}:${res.line}`,
          { durationMs: 2200 }
        );
      } catch (err) {
        notify(
          'error',
          `Không thể mở trong ${editorLabel}`,
          err instanceof Error ? err.message : undefined
        );
      }
    },
    [activeRun?.repoPath, repoPath, selectedEditor, editorLabel, notify]
  );

  const handleOpenCurrentInEditor = useCallback(() => {
    if (!activeRun) return;
    const focused =
      (focusedFindingId ? activeRun.findings.find((f) => f.id === focusedFindingId) : undefined) ??
      (selectedUnit
        ? activeRun.findings.find((f) => f.unitId === selectedUnit.id && f.decision === 'pending')
        : undefined);
    if (focused) {
      void handleOpenInEditor(focused.filePath, focused.line);
      return;
    }
    const targetFile = effectiveFilePath ?? selectedUnit?.files[0]?.path;
    if (targetFile) {
      void handleOpenInEditor(targetFile, 1);
    }
  }, [activeRun, focusedFindingId, selectedUnit, effectiveFilePath, handleOpenInEditor]);

  // WOW #3B: Live Watch Working Tree toggle + real-time incremental auto-refresh
  const handleToggleLiveWatch = useCallback(() => {
    if (!activeRun?.repoPath) return;
    if (liveWatchActive) {
      setLiveWatchActive(false);
      setLiveWatchRefreshing(false);
      setLiveWatchResolvedDelta(0);
      liveWatchBaselineFindingsRef.current = null;
      liveWatchScanUnsubRef.current?.();
      liveWatchScanUnsubRef.current = null;
      if (liveWatchDebounceRef.current !== null) {
        window.clearTimeout(liveWatchDebounceRef.current);
        liveWatchDebounceRef.current = null;
      }
      notify('info', 'Đã tắt Live Watch', undefined, { durationMs: 2200 });
      return;
    }
    liveWatchBaselineFindingsRef.current = activeRun.findings.filter(
      (f) => f.decision === 'pending'
    ).length;
    setLiveWatchResolvedDelta(0);
    setLiveWatchActive(true);
    notify(
      'info',
      'Live Watch đã bật',
      'Tự động quét lại Working Tree theo thời gian thực khi bạn lưu file.',
      { durationMs: 2800 }
    );
  }, [activeRun, liveWatchActive, notify]);

  const backgroundScanning = Boolean(
    activeRun && activeRun.status === 'running' && dismissedRunningOverlay
  );

  const watchRepoPath =
    liveWatchActive && !backgroundScanning && activeRunStatus !== 'running'
      ? activeRun?.repoPath || null
      : null;

  useEffect(() => {
    if (!watchRepoPath) return;

    if (liveWatchBaselineFindingsRef.current === null && activeRunRef.current) {
      liveWatchBaselineFindingsRef.current = activeRunRef.current.findings.filter(
        (f) => f.decision === 'pending'
      ).length;
    }

    let unmounted = false;

    const triggerSilentRefresh = async () => {
      if (unmounted || liveWatchRefreshingRef.current || rescanningRef.current) return;
      const currentRun = activeRunRef.current;
      if (!currentRun || currentRun.repoPath !== watchRepoPath) return;

      liveWatchRefreshingRef.current = true;
      setLiveWatchRefreshing(true);

      const mode = inferWorkingTreeMode(currentRun.pr) ?? 'all';
      try {
        const { runId } = await apiClient.startReview({
          repoPath: watchRepoPath,
          workingTreeMode: mode,
          provider: 'ast-only',
          smartScope: true
        });
        if (unmounted) {
          liveWatchRefreshingRef.current = false;
          setLiveWatchRefreshing(false);
          return;
        }

        let handledTerminal = false;
        const finishRefresh = (nextRun: ReviewRun | null) => {
          if (handledTerminal) return;
          handledTerminal = true;
          liveWatchScanUnsubRef.current?.();
          liveWatchScanUnsubRef.current = null;
          liveWatchRefreshingRef.current = false;
          if (!unmounted) {
            setLiveWatchRefreshing(false);
          }
          if (unmounted || !nextRun || nextRun.status !== 'completed') return;

          const prevUnitId = selectedUnitIdRef.current;
          const prevFilePath = selectedFilePathRef.current;

          setActiveRun(nextRun);
          try {
            localStorage.setItem(ACTIVE_RUN_ID_KEY, nextRun.id);
          } catch {
            // ignore
          }

          // Preserve current unit / matching file path smoothly across live refreshes
          const unitMatchingFile = prevFilePath
            ? nextRun.units.find((u) => u.files.some((f) => f.path === prevFilePath))
            : undefined;
          const unitMatchingId = prevUnitId
            ? nextRun.units.find((u) => u.id === prevUnitId)
            : undefined;

          if (unitMatchingFile && prevFilePath) {
            setSelectedUnitId(unitMatchingFile.id);
            setSelectedFilePath(prevFilePath);
          } else if (unitMatchingId) {
            setSelectedUnitId(unitMatchingId.id);
            setSelectedFilePath(
              pickSmartFileForUnit(
                unitMatchingId,
                nextRun.findings,
                activeTabRef.current,
                onlyHighSeverityRef.current
              )
            );
          } else {
            const firstUnit =
              nextRun.units.find(
                (u) => u.riskTier !== 'noise' && !u.files.every((f) => f.isNoise)
              ) ?? nextRun.units[0] ?? null;
            setSelectedUnitId(firstUnit?.id ?? null);
            setSelectedFilePath(
              pickSmartFileForUnit(
                firstUnit,
                nextRun.findings,
                activeTabRef.current,
                onlyHighSeverityRef.current
              )
            );
          }

          const newPendingCount = nextRun.findings.filter((f) => f.decision === 'pending').length;
          if (liveWatchBaselineFindingsRef.current === null) {
            liveWatchBaselineFindingsRef.current = newPendingCount;
          }
          const delta = liveWatchBaselineFindingsRef.current - newPendingCount;
          if (delta > 0) {
            setLiveWatchResolvedDelta(delta);
            notify(
              'success',
              `Live Watch: Đã cập nhật diff · Giảm ${delta} lỗi!`,
              `Còn ${newPendingCount} lỗi đang chờ xử lý trên ${nextRun.summary.logicalUnits} nhóm.`,
              { durationMs: 4200 }
            );
          } else {
            setLiveWatchResolvedDelta(0);
            notify(
              'info',
              'Live Watch: Đã cập nhật diff',
              `${nextRun.findings.length} vấn đề trên ${nextRun.summary.logicalUnits} nhóm.`,
              { durationMs: 2600 }
            );
          }
          void refreshRuns();
        };

        liveWatchScanUnsubRef.current?.();
        liveWatchScanUnsubRef.current = subscribeRunStream(runId, {
          onProgress: () => {
            // Silent incremental refresh in background
          },
          onRunUpdated: (payload: RunUpdatePayload) => {
            if (handledTerminal) return;
            if (isFullReviewRun(payload)) {
              if (payload.status !== 'running') {
                finishRefresh(payload);
              }
            } else if (payload.status !== 'running') {
              void apiClient
                .getRun(payload.runId || runId)
                .then((full) => finishRefresh(full))
                .catch(() => finishRefresh(null));
            }
          },
          onError: () => {
            // Stream fallback polling handles transient errors automatically
          }
        });
      } catch {
        liveWatchRefreshingRef.current = false;
        if (!unmounted) {
          setLiveWatchRefreshing(false);
        }
      }
    };

    const unsubWatch = apiClient.subscribeWorkingTreeWatch(watchRepoPath, (ev) => {
      if (unmounted || ev.type !== 'changed') return;
      if (liveWatchDebounceRef.current !== null) {
        window.clearTimeout(liveWatchDebounceRef.current);
      }
      liveWatchDebounceRef.current = window.setTimeout(() => {
        liveWatchDebounceRef.current = null;
        void triggerSilentRefresh();
      }, 350);
    });

    return () => {
      unmounted = true;
      unsubWatch();
      if (liveWatchDebounceRef.current !== null) {
        window.clearTimeout(liveWatchDebounceRef.current);
        liveWatchDebounceRef.current = null;
      }
      liveWatchScanUnsubRef.current?.();
      liveWatchScanUnsubRef.current = null;
      liveWatchRefreshingRef.current = false;
      setLiveWatchRefreshing(false);
    };
  }, [watchRepoPath, notify, refreshRuns]);

  // Global keyboard shortcuts (⌘K, ⌘⇧F, ?, 1-5, j/k, n/p, a/d, v, c, g, t, o, z, [, ], Esc)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setCommandState((prev) => ({ open: !prev.open, mode: 'all' }));
        return;
      }

      if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === 'f') {
        if (activeRun) {
          e.preventDefault();
          setCommandState({ open: true, mode: 'diff' });
          return;
        }
      }

      if (e.key === 'Escape') {
        if (tourOpen) handleCloseTour(false);
        else if (codePeek.open) setCodePeek((prev) => ({ ...prev, open: false }));
        else if (aiBudgetOpen) setAiBudgetOpen(false);
        else if (shortcutsHelpOpen) setShortcutsHelpOpen(false);
        else if (commandState.open) setCommandState((prev) => ({ ...prev, open: false }));
        else if (verificationOpen) setVerificationOpen(false);
        else if (briefingOpen) setBriefingOpen(false);
        else if (ruleStudioOpen) setRuleStudioOpen(false);
        else if (exportModal.open) setExportModal((prev) => ({ ...prev, open: false }));
        return;
      }

      if (tourOpen) return;

      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const tag = (e.target as HTMLElement | null)?.tagName;
      const isTyping =
        tag === 'INPUT' ||
        tag === 'TEXTAREA' ||
        tag === 'SELECT' ||
        (e.target as HTMLElement | null)?.isContentEditable;
      if (isTyping) return;

      // `?` opens Guide Hub anywhere (when no other modal is open)
      if (
        e.key === '?' &&
        !commandState.open &&
        !ruleStudioOpen &&
        !exportModal.open &&
        !codePeek.open &&
        !briefingOpen &&
        !verificationOpen &&
        !aiBudgetOpen
      ) {
        e.preventDefault();
        if (shortcutsHelpOpen) {
          setShortcutsHelpOpen(false);
        } else {
          handleOpenGuideHub(activeRun ? 'shortcuts' : 'quickstart');
        }
        return;
      }

      if (
        commandState.open ||
        ruleStudioOpen ||
        exportModal.open ||
        codePeek.open ||
        briefingOpen ||
        verificationOpen ||
        aiBudgetOpen ||
        shortcutsHelpOpen ||
        !activeRun
      ) {
        return;
      }

      if (e.key >= '1' && e.key <= '5') {
        const map: ReviewFilterTab[] = [
          'all',
          'duplicate',
          'structure-drift',
          'ast',
          'ai-security'
        ];
        handleChangeTab(map[Number(e.key) - 1]);
        return;
      }

      if (e.key === 'j') {
        e.preventDefault();
        handleStepUnit(1);
        return;
      }

      if (e.key === 'k') {
        e.preventDefault();
        handleStepUnit(-1);
        return;
      }

      if (e.key === 'n') {
        e.preventDefault();
        handleStepFinding(1);
        return;
      }

      if (e.key === 'p') {
        e.preventDefault();
        handleStepFinding(-1);
        return;
      }

      if (e.key === 'v' && selectedUnitId) {
        e.preventDefault();
        handleToggleUnitReviewed(selectedUnitId);
        return;
      }

      if (e.key === 'c') {
        e.preventDefault();
        setCardsCollapsed((v) => !v);
        return;
      }

      if (e.key.toLowerCase() === 'g') {
        e.preventDefault();
        handleOpenArchitectureGraph();
        return;
      }

      if (e.key.toLowerCase() === 't') {
        e.preventDefault();
        handleOpenVerificationStudio('e2e');
        return;
      }

      if (e.key.toLowerCase() === 'o') {
        e.preventDefault();
        handleOpenCurrentInEditor();
        return;
      }

      if (e.key.toLowerCase() === 'z') {
        e.preventDefault();
        handleToggleZenMode();
        return;
      }

      if (e.key === '[') {
        e.preventDefault();
        setShowSidebar((v) => !v);
        return;
      }

      if (e.key === ']') {
        e.preventDefault();
        setShowInspector((v) => !v);
        return;
      }

      if (e.key === 'a' || e.key === 'd') {
        const target =
          activeFileFindings.find((f) => f.id === focusedFindingId) ??
          activeFileFindings.find((f) => f.decision === 'pending') ??
          activeFileFindings[0];
        if (target) {
          e.preventDefault();
          const decision: FindingDecision = e.key === 'a' ? 'accepted' : 'dismissed';
          void handleUpdateFinding(target.id, { decision });
        }
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    activeRun,
    activeFileFindings,
    aiBudgetOpen,
    briefingOpen,
    codePeek.open,
    commandState.open,
    exportModal.open,
    focusedFindingId,
    handleChangeTab,
    handleCloseTour,
    handleOpenArchitectureGraph,
    handleOpenCurrentInEditor,
    handleOpenGuideHub,
    handleOpenVerificationStudio,
    handleStepFinding,
    handleStepUnit,
    handleToggleUnitReviewed,
    handleToggleZenMode,
    handleUpdateFinding,
    ruleStudioOpen,
    selectedUnitId,
    shortcutsHelpOpen,
    tourOpen,
    verificationOpen
  ]);

  const showScanOverlay =
    (!dismissedRunningOverlay && (Boolean(scanProgress) || activeRun?.status === 'running')) ||
    (activeRun?.status === 'paused-rate-limit' && !viewPartialPaused) ||
    activeRun?.status === 'failed';

  return (
    <div className="flex h-screen w-screen flex-col overflow-hidden bg-[var(--bg-canvas)] text-[var(--text-primary)]">
      {/* macOS Native Traffic-Light Safe TitleBar */}
      <TitleBar
        theme={theme}
        onToggleTheme={handleToggleTheme}
        provider={provider}
        onChangeProvider={handleChangeProvider}
        envStatus={envStatus}
        activeRun={showScanOverlay ? null : activeRun}
        acceptedCount={acceptedCount}
        backgroundScanning={backgroundScanning}
        backgroundProgressPercent={scanProgress?.percent}
        onShowScanProgress={() => setDismissedRunningOverlay(false)}
        rescanning={rescanning}
        onRescanRun={() => void handleRescanRun()}
        showSidebar={showSidebar}
        onToggleSidebar={handleToggleSidebar}
        showInspector={showInspector}
        onToggleInspector={handleToggleInspector}
        onGoHome={handleGoHome}
        onOpenRuleStudio={() => {
          setRuleStudioDraft({});
          setRuleStudioOpen(true);
        }}
        onOpenCommandPalette={() => setCommandState({ open: true, mode: 'all' })}
        onOpenShortcutsHelp={() => handleOpenGuideHub('quickstart')}
        onStartTour={() => handleStartTour(0)}
        onOpenExportModal={() => setExportModal({ open: true, tab: 'github' })}
        onOpenArchitectureGraph={handleOpenArchitectureGraph}
        graphAlertCount={graphAlertCount}
        onOpenVerificationStudio={handleOpenVerificationStudio}
        brokenSelectorCount={brokenSelectorCount}
        zenMode={zenMode}
        onToggleZenMode={handleToggleZenMode}
        liveWatchAvailable={Boolean(activeRun?.repoPath)}
        liveWatchActive={liveWatchActive}
        liveWatchRefreshing={liveWatchRefreshing}
        liveWatchResolvedDelta={liveWatchResolvedDelta}
        onToggleLiveWatch={handleToggleLiveWatch}
        editors={editors}
        selectedEditor={selectedEditor}
        onSelectEditor={handleSelectEditor}
        aiBudgetStatus={aiBudgetStatus}
        onOpenAiBudget={() => setAiBudgetOpen(true)}
      />

      {/* Main Content Stage: Launchpad | Scan Progress | 3-Pane Cockpit */}
      {showScanOverlay ? (
        <ScanProgressOverlay
          run={activeRun}
          progress={scanProgress}
          onCancel={() => void handleCancelScan()}
          onResume={() => {
            if (activeRun) void handleResumeRun(activeRun);
          }}
          onViewPartial={() => {
            setViewPartialPaused(true);
            setScanProgress(null);
            if (activeRun) initializeRunCockpit(activeRun);
          }}
          onEnterLiveReview={() => void handleEnterLiveReview()}
        />
      ) : !activeRun ? (
        <WelcomeSetup
          envStatus={envStatus}
          engineOffline={engineOffline}
          onRetryHealth={() => void bootEngine()}
          provider={provider}
          onChangeProvider={handleChangeProvider}
          repoPath={repoPath}
          recentRepos={recentRepos}
          repoInfo={repoInfo}
          loadingRepo={loadingRepo}
          repoError={repoError}
          onLoadRepo={(p) => void handleLoadRepo(p)}
          onScanDna={handleScanDna}
          scanningDna={scanningDna}
          recentRuns={recentRuns}
          onStartDemo={(p) => void handleStartDemo(p)}
          onStartPrReview={(opts) => void handleStartPrReview(opts)}
          onStartWorkingTreeReview={(path, mode) => void handleStartWorkingTreeReview(path, mode)}
          onStartInboxPrReview={(item) => void handleStartInboxPrReview(item)}
          onOpenRun={(id) => void attachToRun(id)}
          onResumeRun={(run) => void handleResumeRun(run)}
          onDeleteRun={(id) => void handleDeleteRun(id)}
          onNotify={notify}
          starting={startingRun}
          showOnboardingBanner={!onboardingDismissed}
          onStartTour={() => handleStartTour(0)}
          onOpenGuideHub={() => handleOpenGuideHub('quickstart')}
          onDismissOnboarding={handleDismissOnboarding}
          aiBudgetStatus={aiBudgetStatus}
          onOpenAiBudget={() => setAiBudgetOpen(true)}
        />
      ) : (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          {/* Single-Row Executive Triage Summary Bar */}
          <ReviewSummaryBar
            run={activeRun}
            activeTab={activeTab}
            onChangeTab={handleChangeTab}
            totalTabCounts={totalTabCounts}
            pendingTabCounts={pendingTabCounts}
            pendingAstCritHighCount={pendingAstCritHighCount}
            reviewedCount={reviewedCount}
            totalReviewableUnits={reviewableUnits.length}
            resolvedFindingsCount={resolvedFindingsCount}
            totalFindingsCount={activeRun.findings.length}
            onOpenBriefing={handleOpenBriefingOverview}
            onAcceptAllAstHigh={handleAcceptAllAstHigh}
            onAcceptTabPending={handleAcceptTabPending}
            batchBusy={batchBusy}
            zenMode={zenMode}
            onToggleZenMode={handleToggleZenMode}
            onOpenArchitectureGraph={handleOpenArchitectureGraph}
            onOpenVerificationStudio={handleOpenVerificationStudio}
            externalBlastCount={externalBlastCount}
            circularCount={circularCount}
            brokenSelectorCount={brokenSelectorCount}
            usdToVndRate={aiBudgetStatus?.settings.usdToVndRate}
            onOpenAiBudget={() => setAiBudgetOpen(true)}
          />

          {/* 3-Pane Resizable Review Cockpit */}
          <div className="flex min-h-0 flex-1 overflow-hidden">
            {/* Left Pane: Angular Units + Noise Drawer */}
            {showSidebar && (
              <>
                <UnitSidebar
                  width={sidebarWidth}
                  units={activeRun.units}
                  orderedUnits={visibleOrderedUnits}
                  clusters={activeRun.clusters}
                  findings={activeRun.findings}
                  activeTab={activeTab}
                  selectedUnitId={selectedUnitId}
                  groupMode={groupMode}
                  onChangeGroupMode={setGroupMode}
                  search={sidebarSearch}
                  onChangeSearch={setSidebarSearch}
                  onlyWithFindings={onlyWithFindings}
                  onToggleOnlyWithFindings={handleToggleOnlyWithFindings}
                  onlyHighSeverity={onlyHighSeverity}
                  onToggleOnlyHighSeverity={handleToggleOnlyHighSeverity}
                  hideReviewed={hideReviewed}
                  onToggleHideReviewed={handleToggleHideReviewed}
                  changedFilesCount={changedFilesSincePrevSet.size}
                  changedFilesSet={changedFilesSincePrevSet}
                  onlyChangedSincePrevRun={onlyChangedSincePrevRun}
                  onToggleOnlyChangedSincePrevRun={handleToggleOnlyChangedSincePrevRun}
                  reviewedUnitIds={reviewedUnitIds}
                  onSelectUnit={handleSelectUnit}
                />
                <div
                  role="separator"
                  aria-orientation="vertical"
                  data-dragging={draggingPane === 'left'}
                  onMouseDown={(e) => startPaneResize('left', e)}
                  className="pane-resize-handle -ml-0.5"
                  title="Kéo để thay đổi độ rộng danh sách Unit"
                />
              </>
            )}

            {/* Center Pane: Triplet File Tabs + Unified/Split Diff + Inline Finding Cards */}
            <DiffWorkspace
              runId={activeRun.id}
              repoPath={activeRun.repoPath}
              unit={effectiveSelectedUnit}
              selectedFilePath={effectiveFilePath}
              onSelectFilePath={setSelectedFilePath}
              findings={activeRun.findings}
              githubComments={activeRun.githubComments}
              activeTab={activeTab}
              onlyHighSeverity={onlyHighSeverity}
              focusedFindingId={focusedFindingId}
              onFocusFinding={setFocusedFindingId}
              onStepFinding={handleStepFinding}
              onStepUnit={handleStepUnit}
              canStepPrevUnit={selectedUnitIndex > 0}
              canStepNextUnit={
                selectedUnitIndex >= 0 && selectedUnitIndex < visibleOrderedUnits.length - 1
              }
              isUnitReviewed={Boolean(selectedUnit && reviewedUnitIds.has(selectedUnit.id))}
              onToggleUnitReviewed={handleToggleUnitReviewed}
              onMarkReviewedAndNext={handleMarkReviewedAndNext}
              provider={provider}
              envStatus={envStatus}
              aiReviewingUnitId={aiReviewingUnitId}
              onReviewUnitWithAi={handleReviewUnitWithAi}
              diffViewMode={diffViewMode}
              onChangeDiffViewMode={setDiffViewMode}
              focusMode={focusMode}
              onToggleFocusMode={handleToggleFocusMode}
              cardsCollapsed={cardsCollapsed}
              onToggleCardsCollapsed={handleToggleCardsCollapsed}
              highlightLineRequest={highlightLineRequest}
              onOpenBlastRadius={handleOpenBlastRadius}
              onPeekFile={handlePeekFile}
              onUpdateFinding={handleUpdateFinding}
              onCreateManualFinding={handleCreateManualFinding}
              onDeleteManualFinding={handleDeleteManualFinding}
              onBatchUpdateRule={handleBatchUpdateRule}
              onAcceptFilePending={handleAcceptFilePending}
              onCreateRuleFromFinding={handleCreateRuleFromFinding}
              onCopySuccess={handleCopySuccess}
              batchBusy={batchBusy}
              appliedPatches={appliedPatches}
              applyingFindingId={applyingFindingId}
              undoingPatchId={undoingPatchId}
              onApplyLocalFix={handleApplyLocalFix}
              onUndoLocalPatch={handleUndoLocalPatch}
              onOpenInEditor={handleOpenInEditor}
              editorLabel={editorLabel}
              onOpenAiBudget={() => setAiBudgetOpen(true)}
            />

            {/* Right Pane: Drag-Resizable Collapsible Contextual Inspector */}
            {showInspector && (
              <>
                <div
                  role="separator"
                  aria-orientation="vertical"
                  data-dragging={draggingPane === 'right'}
                  onMouseDown={(e) => startPaneResize('right', e)}
                  className="pane-resize-handle -mr-0.5"
                  title="Kéo để thay đổi độ rộng Inspector"
                />
                <InspectorDrawer
                  width={inspectorWidth}
                  run={activeRun}
                  selectedUnit={selectedUnit}
                  activeTab={inspectorTab}
                  onChangeTab={setInspectorTab}
                  onJumpToFile={handleJumpToFile}
                  onPeekFile={handlePeekFile}
                  onUnacceptFinding={handleUnacceptFinding}
                  onOpenExport={handleOpenExport}
                  appliedPatches={appliedPatches}
                  applyingFindingId={applyingFindingId}
                  undoingPatchId={undoingPatchId}
                  onApplyLocalFix={handleApplyLocalFix}
                  onUndoLocalPatch={handleUndoLocalPatch}
                  onOpenInEditor={handleOpenInEditor}
                  editorLabel={editorLabel}
                />
              </>
            )}
          </div>

          {/* Floating Borderless Zen Mode Exit Pill — bottom-right so it never overlaps left-aligned code */}
          {zenMode && (
            <button
              type="button"
              onClick={handleToggleZenMode}
              className="fixed right-4 bottom-3 z-30 flex items-center gap-1.5 rounded-full bg-[var(--bg-elevated)]/92 px-3 py-1.5 text-[11px] font-medium text-[var(--text-secondary)] shadow-md backdrop-blur-md transition-colors hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)]"
              title="Khôi phục Sidebar & Inspector (Phím Z)"
            >
              <Minimize2 className="h-3 w-3 shrink-0" />
              <span>Thoát chế độ Zen (Z)</span>
            </button>
          )}
        </div>
      )}

      {/* Lazy-Loaded Modals */}
      <Suspense fallback={null}>
        {codePeek.open && (
          <CodePeekModal
            open={codePeek.open}
            repoPath={activeRun?.repoPath || repoPath || '.'}
            filePath={codePeek.filePath}
            line={codePeek.line}
            title={codePeek.title}
            subtitle={codePeek.subtitle}
            onClose={() => setCodePeek((prev) => ({ ...prev, open: false }))}
            onCopySuccess={handleCopySuccess}
            onOpenInEditor={handleOpenInEditor}
            editorLabel={editorLabel}
          />
        )}

        {ruleStudioOpen && (
          <RuleStudioModal
            open={ruleStudioOpen}
            repoPath={activeRun?.repoPath || repoPath || '.'}
            activeRunId={activeRun?.id}
            initialPrompt={ruleStudioDraft.prompt}
            initialSampleCode={ruleStudioDraft.sample}
            onClose={() => setRuleStudioOpen(false)}
            onNotify={notify}
          />
        )}

        {exportModal.open && (
          <ExportActionModal
            open={exportModal.open}
            initialTab={exportModal.tab}
            run={activeRun}
            onClose={() => setExportModal((prev) => ({ ...prev, open: false }))}
            onNotify={notify}
          />
        )}

        {commandState.open && (
          <CommandPalette
            open={commandState.open}
            initialMode={commandState.mode}
            onClose={() => setCommandState((prev) => ({ ...prev, open: false }))}
            run={activeRun}
            theme={theme}
            onSelectUnit={(id) => handleSelectUnit(id)}
            onJumpToDiffLine={handleJumpToDiffLine}
            onSelectTab={handleChangeTab}
            onAcceptAllAstHigh={handleAcceptAllAstHigh}
            onOpenBriefing={handleOpenBriefingOverview}
            onOpenArchitectureGraph={handleOpenArchitectureGraph}
            onOpenVerificationStudio={handleOpenVerificationStudio}
            onToggleLiveWatch={activeRun?.repoPath ? handleToggleLiveWatch : undefined}
            liveWatchActive={liveWatchActive}
            onOpenCurrentInEditor={handleOpenCurrentInEditor}
            editorLabel={editorLabel}
            onOpenShortcutsHelp={() => handleOpenGuideHub('quickstart')}
            onStartTour={() => handleStartTour(0)}
            onOpenRuleStudio={() => {
              setRuleStudioDraft({});
              setRuleStudioOpen(true);
            }}
            onOpenAiBudget={() => setAiBudgetOpen(true)}
            onOpenExport={handleOpenExport}
            onToggleTheme={handleToggleTheme}
            onToggleSidebar={handleToggleSidebar}
            onToggleInspector={handleToggleInspector}
            onToggleDiffViewMode={handleToggleDiffViewMode}
            onToggleFocusMode={handleToggleFocusMode}
            zenMode={zenMode}
            onToggleZenMode={handleToggleZenMode}
            onGoHome={handleGoHome}
          />
        )}

        {briefingOpen && (
          <PrBriefingModal
            open={briefingOpen}
            run={activeRun}
            initialTab={briefingInitialTab}
            onClose={() => setBriefingOpen(false)}
            onSelectCluster={handleSelectClusterFromBriefing}
            onSelectUnit={(id) => handleSelectUnit(id)}
            onJumpToFile={(fp) => handleJumpToFile(fp)}
            onPeekExternalFile={handlePeekFile}
            onOpenInEditor={handleOpenInEditor}
            editorLabel={editorLabel}
          />
        )}

        {shortcutsHelpOpen && (
          <ShortcutsHelpModal
            open={shortcutsHelpOpen}
            initialTab={guideHubTab}
            hasActiveRun={Boolean(activeRun)}
            onClose={() => setShortcutsHelpOpen(false)}
            onStartTour={() => handleStartTour(0)}
            onStartDemo={() => void handleStartDemo(provider)}
            onGoHome={handleGoHome}
            onOpenCommandPalette={() => setCommandState({ open: true, mode: 'all' })}
            onOpenArchitectureGraph={handleOpenArchitectureGraph}
            onOpenVerificationStudio={handleOpenVerificationStudio}
            onOpenRuleStudio={() => {
              setRuleStudioDraft({});
              setRuleStudioOpen(true);
            }}
            onOpenExportModal={() => setExportModal({ open: true, tab: 'github' })}
          />
        )}

        {tourOpen && !showScanOverlay && (
          <InteractiveTourOverlay
            open={tourOpen}
            stepIndex={tourStepIndex}
            onChangeStep={setTourStepIndex}
            onClose={handleCloseTour}
            hasActiveRun={Boolean(activeRun)}
            startingDemo={startingRun}
            onStartDemoForTour={handleStartDemoForTour}
            onEnsureCockpitPanesVisible={handleEnsureCockpitPanesVisible}
            onOpenGuideHub={handleOpenGuideHub}
            onOpenArchitectureGraph={handleOpenArchitectureGraph}
            onOpenVerificationStudio={handleOpenVerificationStudio}
            onOpenRuleStudio={() => {
              setRuleStudioDraft({});
              setRuleStudioOpen(true);
            }}
          />
        )}

        {aiBudgetOpen && (
          <AiBudgetModal
            open={aiBudgetOpen}
            initialStatus={aiBudgetStatus}
            onClose={() => setAiBudgetOpen(false)}
            onStatusChange={setAiBudgetStatus}
            onNotify={notify}
          />
        )}

        {verificationMounted && (
          <VerificationStudioModal
            open={verificationOpen}
            run={activeRun}
            theme={theme}
            initialTab={verificationInitialTab}
            editorLabel={editorLabel}
            onClose={() => setVerificationOpen(false)}
            onOpenInEditor={handleOpenInEditor}
            onJumpToFile={(filePath) => {
              setVerificationOpen(false);
              handleJumpToFile(filePath);
            }}
            onNotify={handleVerificationNotify}
          />
        )}
      </Suspense>

      {/* Bottom-Right macOS HUD Toasts (with Undo Action Support) */}
      <ToastHost toasts={toasts} onDismiss={dismissToast} />
    </div>
  );
};
