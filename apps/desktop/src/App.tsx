import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  AngularUnit,
  BatchFindingUpdateItem,
  EnvironmentStatus,
  Finding,
  FindingDecision,
  ReviewProvider,
  ReviewRun,
  ScanProgressEvent
} from '@prism/shared';
import {
  apiClient,
  subscribeRunStream,
  type RepoInfoResponse
} from './api/client';
import {
  countByTab,
  countPendingByTab,
  matchesFilterTab,
  RISK_META,
  sortFindingsDeterministic,
  type ReviewFilterTab
} from './utils/format';
import { TitleBar } from './components/TitleBar';
import { WelcomeSetup } from './components/WelcomeSetup';
import { ScanProgressOverlay } from './components/ScanProgressOverlay';
import { ReviewSummaryBar } from './components/ReviewSummaryBar';
import { UnitSidebar } from './components/UnitSidebar';
import { DiffWorkspace } from './components/DiffWorkspace';
import { InspectorDrawer, type InspectorTab } from './components/InspectorDrawer';
import { RuleStudioModal } from './components/RuleStudioModal';
import { ExportActionModal } from './components/ExportActionModal';
import { CommandPalette } from './components/CommandPalette';
import { CodePeekModal } from './components/CodePeekModal';
import { ToastHost, type ToastAction, type ToastItem } from './components/ToastHost';

const RECENT_REPOS_KEY = 'prism-recent-repos';
const ACTIVE_RUN_ID_KEY = 'prism-active-run-id';
const SIDEBAR_WIDTH_KEY = 'prism-sidebar-width';
const INSPECTOR_WIDTH_KEY = 'prism-inspector-width';

interface PersistedRunState {
  selectedUnitId: string | null;
  selectedFilePath: string | null;
  activeTab: ReviewFilterTab;
  reviewedUnitIds: string[];
  diffViewMode: 'unified' | 'split';
  focusMode: boolean;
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
    return JSON.parse(raw) as Partial<PersistedRunState>;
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

function pickSmartFileForUnit(
  unit: AngularUnit | undefined | null,
  findings: Finding[],
  tab: ReviewFilterTab
): string | null {
  if (!unit || unit.files.length === 0) return null;
  const matching = findings.filter((f) => f.unitId === unit.id && matchesFilterTab(f, tab));
  // 1. Prefer first file in unit.files with a PENDING finding matching activeTab
  for (const file of unit.files) {
    if (matching.some((f) => f.filePath === file.path && f.decision === 'pending')) {
      return file.path;
    }
  }
  // 2. Fallback: first file with ANY finding matching activeTab
  for (const file of unit.files) {
    if (matching.some((f) => f.filePath === file.path)) {
      return file.path;
    }
  }
  // 3. Fallback: first file in unit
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
  const [engineOffline, setEngineOffline] = useState(false);
  const [provider, setProvider] = useState<ReviewProvider>('ast-only');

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
  const [viewPartialPaused, setViewPartialPaused] = useState(false);
  const streamUnsubRef = useRef<(() => void) | null>(null);
  const restoredRunRef = useRef(false);

  // Cockpit UI state (lifted sidebar filters + diff view controls + review progress)
  const [activeTab, setActiveTab] = useState<ReviewFilterTab>('all');
  const [selectedUnitId, setSelectedUnitId] = useState<string | null>(null);
  const [selectedFilePath, setSelectedFilePath] = useState<string | null>(null);
  const [focusedFindingId, setFocusedFindingId] = useState<string | null>(null);
  const [groupMode, setGroupMode] = useState<'risk' | 'cluster'>('risk');
  const [sidebarSearch, setSidebarSearch] = useState('');
  const [onlyWithFindings, setOnlyWithFindings] = useState(false);
  const [hideReviewed, setHideReviewed] = useState(false);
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
  const [commandOpen, setCommandOpen] = useState(false);
  const [toasts, setToasts] = useState<ToastItem[]>([]);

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

  const refreshRuns = useCallback(async (filterRepo?: string) => {
    try {
      const list = await apiClient.listRuns(filterRepo || undefined);
      setRecentRuns(list);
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
    setCardsCollapsed(false);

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

  const attachToRun = useCallback(
    async (runId: string, silentIfMissing = false) => {
      streamUnsubRef.current?.();
      streamUnsubRef.current = null;
      setViewPartialPaused(false);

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
        onRunUpdated: (updatedRun) => {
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
            initializeRunCockpit(updatedRun);
            void refreshRuns();
            notify(
              'success',
              'Hoàn tất phân tích PR!',
              `Phát hiện ${updatedRun.findings.length} vấn đề trên ${updatedRun.summary.logicalUnits} Angular Units.`
            );
          } else if (updatedRun.status === 'paused-rate-limit') {
            void refreshRuns();
            notify(
              'info',
              'Tạm dừng tại Checkpoint (Rate Limit)',
              'Kết quả các batch đã xong đều đã được lưu an toàn.'
            );
          } else if (updatedRun.status === 'failed') {
            notify('error', 'Phiên review thất bại', updatedRun.error);
          }
        }
      });
    },
    [notify, refreshRuns, initializeRunCockpit]
  );

  const checkHealth = useCallback(async () => {
    try {
      const status = await apiClient.getHealth();
      setEnvStatus(status);
      setEngineOffline(false);
      await refreshRuns();

      // Auto-restore active run on initial page mount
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
    } catch {
      setEngineOffline(true);
    }
  }, [refreshRuns, attachToRun]);

  useEffect(() => {
    void checkHealth();
  }, [checkHealth]);

  // Auto-retry health ping while offline
  useEffect(() => {
    if (!engineOffline) return;
    const timer = window.setInterval(() => {
      void checkHealth();
    }, 3500);
    return () => window.clearInterval(timer);
  }, [engineOffline, checkHealth]);

  // Cleanup SSE on unmount
  useEffect(() => {
    return () => {
      streamUnsubRef.current?.();
      streamUnsubRef.current = null;
    };
  }, []);

  // Persist per-run cockpit state whenever key state changes
  useEffect(() => {
    if (!activeRun || activeRun.status === 'running') return;
    saveRunState(activeRun.id, {
      selectedUnitId,
      selectedFilePath,
      activeTab,
      reviewedUnitIds: Array.from(reviewedUnitIds),
      diffViewMode,
      focusMode
    });
  }, [
    activeRun,
    selectedUnitId,
    selectedFilePath,
    activeTab,
    reviewedUnitIds,
    diffViewMode,
    focusMode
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
        void refreshRuns(trimmed);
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
      provider: ReviewProvider;
    }) => {
      setStartingRun(true);
      setScanProgress({
        runId: 'pending',
        stage: 'fetching-pr',
        percent: 6,
        message: 'Đang kéo diff và khởi chạy pipeline phân tích...',
        timestamp: new Date().toISOString()
      });
      try {
        const { runId } = await apiClient.startReview({
          repoPath: opts.repoPath,
          prNumber: opts.prNumber,
          baseRef: opts.baseRef,
          headRef: opts.headRef,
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

  const handleResumeRun = useCallback(
    async (run: ReviewRun) => {
      setStartingRun(true);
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
          prNumber: run.pr.number,
          baseRef: run.pr.baseRef,
          headRef: run.pr.headRef,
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

  const handleCancelScan = useCallback(async () => {
    streamUnsubRef.current?.();
    streamUnsubRef.current = null;
    if (activeRun?.id && activeRun.status === 'running') {
      try {
        await apiClient.cancelRun(activeRun.id);
      } catch {
        // ignore
      }
    }
    setActiveRun(null);
    setScanProgress(null);
    try {
      localStorage.removeItem(ACTIVE_RUN_ID_KEY);
    } catch {
      // ignore
    }
    void refreshRuns();
  }, [activeRun, refreshRuns]);

  const handleGoHome = useCallback(() => {
    streamUnsubRef.current?.();
    streamUnsubRef.current = null;
    setActiveRun(null);
    setScanProgress(null);
    try {
      localStorage.removeItem(ACTIVE_RUN_ID_KEY);
    } catch {
      // ignore
    }
    void refreshRuns(repoPath || undefined);
  }, [refreshRuns, repoPath]);

  // Derived cockpit values
  const totalTabCounts = useMemo(
    () => countByTab(activeRun?.findings ?? []),
    [activeRun?.findings]
  );

  const pendingTabCounts = useMemo(
    () => countPendingByTab(activeRun?.findings ?? []),
    [activeRun?.findings]
  );

  const { acceptedCount, resolvedFindingsCount } = useMemo(() => {
    if (!activeRun) return { acceptedCount: 0, resolvedFindingsCount: 0 };
    let accepted = 0;
    let resolved = 0;
    for (const f of activeRun.findings) {
      if (f.decision === 'accepted') accepted++;
      if (f.decision !== 'pending') resolved++;
    }
    return { acceptedCount: accepted, resolvedFindingsCount: resolved };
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

  const selectedUnit = useMemo(
    () => activeRun?.units.find((u) => u.id === selectedUnitId) ?? null,
    [activeRun, selectedUnitId]
  );

  const effectiveFilePath = useMemo(() => {
    if (!selectedUnit || selectedUnit.files.length === 0) return null;
    if (selectedFilePath && selectedUnit.files.some((f) => f.path === selectedFilePath)) {
      return selectedFilePath;
    }
    return selectedUnit.files[0]?.path ?? null;
  }, [selectedUnit, selectedFilePath]);

  // Exact visible ordered units matching UnitSidebar (for deterministic j/k navigation)
  const visibleOrderedUnits = useMemo(() => {
    if (!activeRun) return [];
    const findingsMap = new Map<string, number>();
    for (const f of activeRun.findings) {
      if (!matchesFilterTab(f, activeTab)) continue;
      findingsMap.set(f.unitId, (findingsMap.get(f.unitId) ?? 0) + 1);
    }
    const q = sidebarSearch.trim().toLowerCase();
    const baseSorted = reviewableUnits
      .filter((u) => {
        const count = findingsMap.get(u.id) ?? 0;
        if (onlyWithFindings && count === 0) return false;
        if (activeTab !== 'all' && count === 0) return false;
        if (hideReviewed && reviewedUnitIds.has(u.id)) return false;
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

    if (groupMode !== 'cluster') {
      return baseSorted;
    }

    // Match exact cluster rendering order in UnitSidebar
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
    sidebarSearch,
    onlyWithFindings,
    hideReviewed,
    reviewedUnitIds,
    groupMode
  ]);

  // Deterministic sorted findings for active file (shared with DiffWorkspace for n/p & a/d)
  const activeFileFindings = useMemo(() => {
    if (!activeRun || !selectedUnitId || !effectiveFilePath) return [];
    return activeRun.findings
      .filter(
        (f) =>
          f.unitId === selectedUnitId &&
          f.filePath === effectiveFilePath &&
          matchesFilterTab(f, activeTab)
      )
      .sort(sortFindingsDeterministic);
  }, [activeRun, selectedUnitId, effectiveFilePath, activeTab]);

  // Auto-select first visible unit when filter hides currently selected unit
  useEffect(() => {
    if (!activeRun || visibleOrderedUnits.length === 0) return;
    if (!selectedUnitId || !visibleOrderedUnits.some((u) => u.id === selectedUnitId)) {
      const nextUnit = visibleOrderedUnits[0];
      setSelectedUnitId(nextUnit.id);
      setSelectedFilePath(pickSmartFileForUnit(nextUnit, activeRun.findings, activeTab));
      setFocusedFindingId(null);
    }
  }, [activeRun, visibleOrderedUnits, selectedUnitId, activeTab]);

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
        const smartFile = pickSmartFileForUnit(selectedUnit, activeRun.findings, nextTab);
        if (smartFile) setSelectedFilePath(smartFile);
      }
      setFocusedFindingId(null);
    },
    [activeRun, selectedUnit]
  );

  const handleSelectUnit = useCallback(
    (unitId: string, filePath?: string) => {
      setSelectedUnitId(unitId);
      if (filePath) {
        setSelectedFilePath(filePath);
      } else if (activeRun) {
        const unit = activeRun.units.find((u) => u.id === unitId);
        setSelectedFilePath(pickSmartFileForUnit(unit, activeRun.findings, activeTab));
      }
      setFocusedFindingId(null);
    },
    [activeRun, activeTab]
  );

  const handleToggleUnitReviewed = useCallback((unitId: string) => {
    setReviewedUnitIds((prev) => {
      const next = new Set(prev);
      if (next.has(unitId)) next.delete(unitId);
      else next.add(unitId);
      return next;
    });
  }, []);

  const handleStepFinding = useCallback(
    (direction: 1 | -1) => {
      if (activeFileFindings.length === 0) return;
      const curIdx = activeFileFindings.findIndex((f) => f.id === focusedFindingId);
      const nextIdx =
        curIdx < 0
          ? 0
          : (curIdx + direction + activeFileFindings.length) % activeFileFindings.length;
      setFocusedFindingId(activeFileFindings[nextIdx].id);
    },
    [activeFileFindings, focusedFindingId]
  );

  const handleUpdateFinding = useCallback(
    async (
      findingId: string,
      patch: {
        decision?: FindingDecision;
        editedMessage?: string;
        falsePositiveReason?: string;
      }
    ) => {
      if (!activeRun) return;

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
        if (!prev) return prev;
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

      try {
        const updated = await apiClient.updateFinding(activeRun.id, findingId, patch);
        setActiveRun((prev) => {
          if (!prev) return prev;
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
        notify(
          'error',
          'Không thể lưu trạng thái nhận xét',
          err instanceof Error ? err.message : undefined
        );
      }
    },
    [activeRun, activeFileFindings, notify]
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
      // Optimistic update
      setActiveRun((prev) => {
        if (!prev || prev.id !== runId) return prev;
        return {
          ...prev,
          findings: prev.findings.map((f) => (targetIds.has(f.id) ? { ...f, decision } : f))
        };
      });

      // Auto-advance focus if the focused card was resolved by this bulk action
      if (decision !== 'pending' && focusedFindingId && targetIds.has(focusedFindingId)) {
        const curIdx = activeFileFindings.findIndex((f) => f.id === focusedFindingId);
        const nextPending =
          (curIdx >= 0
            ? activeFileFindings.slice(curIdx + 1).find((f) => !targetIds.has(f.id) && f.decision === 'pending')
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
        // Revert optimistic update on error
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
          matchesFilterTab(f, activeTab)
      );
      if (targets.length === 0) return;
      void runBatchDecision(
        targets,
        'accepted',
        `Đã chốt ${targets.length} lỗi trong file`,
        filePath
      );
    },
    [activeRun, activeTab, runBatchDecision]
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

  // Jump to file (preserving activeTab unless findingId requires 'all')
  const handleJumpToFile = useCallback(
    (filePath: string, findingId?: string, line?: number) => {
      if (!activeRun) return;
      const targetUnit = activeRun.units.find((u) =>
        u.files.some((f) => f.path === filePath)
      );
      if (!targetUnit) return;

      if (findingId) {
        const targetFinding = activeRun.findings.find((f) => f.id === findingId);
        if (targetFinding && !matchesFilterTab(targetFinding, activeTab)) {
          setActiveTab('all');
        }
        setFocusedFindingId(findingId);
      }

      setSelectedUnitId(targetUnit.id);
      setSelectedFilePath(filePath);

      if (line && line > 0) {
        setHighlightLineRequest({ filePath, line, seq: Date.now() });
      }
    },
    [activeRun, activeTab]
  );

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
      void handleUpdateFinding(id, { decision: 'pending' });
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

  const handleToggleOnlyWithFindings = useCallback(() => {
    setOnlyWithFindings((v) => !v);
  }, []);

  const handleToggleHideReviewed = useCallback(() => {
    setHideReviewed((v) => !v);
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

  // Global keyboard shortcuts (⌘K, 1-5, j/k, n/p, a/d, v, c, [, ], Esc)
  // NOTE: Never hijack ArrowDown/ArrowUp so arrow keys naturally scroll the diff!
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setCommandOpen((v) => !v);
        return;
      }

      if (e.key === 'Escape') {
        if (codePeek.open) setCodePeek((prev) => ({ ...prev, open: false }));
        else if (commandOpen) setCommandOpen(false);
        else if (ruleStudioOpen) setRuleStudioOpen(false);
        else if (exportModal.open) setExportModal((prev) => ({ ...prev, open: false }));
        return;
      }

      // Skip single-key shortcuts when typing inside inputs/textareas, holding modifiers, or modals are open
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const tag = (e.target as HTMLElement | null)?.tagName;
      const isTyping =
        tag === 'INPUT' ||
        tag === 'TEXTAREA' ||
        tag === 'SELECT' ||
        (e.target as HTMLElement | null)?.isContentEditable;
      if (
        isTyping ||
        commandOpen ||
        ruleStudioOpen ||
        exportModal.open ||
        codePeek.open ||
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
        if (visibleOrderedUnits.length === 0) return;
        const idx = visibleOrderedUnits.findIndex((u) => u.id === selectedUnitId);
        const next = visibleOrderedUnits[Math.min(visibleOrderedUnits.length - 1, idx + 1)];
        if (next) handleSelectUnit(next.id);
        return;
      }

      if (e.key === 'k') {
        e.preventDefault();
        if (visibleOrderedUnits.length === 0) return;
        const idx = visibleOrderedUnits.findIndex((u) => u.id === selectedUnitId);
        const prev = visibleOrderedUnits[Math.max(0, idx - 1)];
        if (prev) handleSelectUnit(prev.id);
        return;
      }

      if (e.key === 'n') {
        if (activeFileFindings.length > 0) {
          e.preventDefault();
          handleStepFinding(1);
        }
        return;
      }

      if (e.key === 'p') {
        if (activeFileFindings.length > 0) {
          e.preventDefault();
          handleStepFinding(-1);
        }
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
    codePeek.open,
    commandOpen,
    exportModal.open,
    focusedFindingId,
    handleChangeTab,
    handleSelectUnit,
    handleStepFinding,
    handleToggleUnitReviewed,
    handleUpdateFinding,
    ruleStudioOpen,
    selectedUnitId,
    visibleOrderedUnits
  ]);

  const showScanOverlay =
    Boolean(scanProgress) ||
    activeRun?.status === 'running' ||
    (activeRun?.status === 'paused-rate-limit' && !viewPartialPaused) ||
    activeRun?.status === 'failed';

  return (
    <div className="flex h-screen w-screen flex-col overflow-hidden bg-[var(--bg-canvas)] text-[var(--text-primary)]">
      {/* macOS Native Traffic-Light Safe TitleBar */}
      <TitleBar
        theme={theme}
        onToggleTheme={handleToggleTheme}
        provider={provider}
        onChangeProvider={setProvider}
        envStatus={envStatus}
        activeRun={showScanOverlay ? null : activeRun}
        acceptedCount={acceptedCount}
        showSidebar={showSidebar}
        onToggleSidebar={handleToggleSidebar}
        showInspector={showInspector}
        onToggleInspector={handleToggleInspector}
        onGoHome={handleGoHome}
        onOpenRuleStudio={() => {
          setRuleStudioDraft({});
          setRuleStudioOpen(true);
        }}
        onOpenCommandPalette={() => setCommandOpen(true)}
        onOpenExportModal={() => setExportModal({ open: true, tab: 'github' })}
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
        />
      ) : !activeRun ? (
        <WelcomeSetup
          envStatus={envStatus}
          engineOffline={engineOffline}
          onRetryHealth={() => void checkHealth()}
          provider={provider}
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
          onOpenRun={(id) => void attachToRun(id)}
          onResumeRun={(run) => void handleResumeRun(run)}
          starting={startingRun}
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
            reviewedCount={reviewedCount}
            totalReviewableUnits={reviewableUnits.length}
            resolvedFindingsCount={resolvedFindingsCount}
            totalFindingsCount={activeRun.findings.length}
            onAcceptTabPending={handleAcceptTabPending}
            batchBusy={batchBusy}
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
                  hideReviewed={hideReviewed}
                  onToggleHideReviewed={handleToggleHideReviewed}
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
              unit={selectedUnit}
              selectedFilePath={effectiveFilePath}
              onSelectFilePath={setSelectedFilePath}
              findings={activeRun.findings}
              activeTab={activeTab}
              focusedFindingId={focusedFindingId}
              onFocusFinding={setFocusedFindingId}
              onStepFinding={handleStepFinding}
              isUnitReviewed={Boolean(selectedUnit && reviewedUnitIds.has(selectedUnit.id))}
              onToggleUnitReviewed={handleToggleUnitReviewed}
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
              onBatchUpdateRule={handleBatchUpdateRule}
              onAcceptFilePending={handleAcceptFilePending}
              onCreateRuleFromFinding={handleCreateRuleFromFinding}
              onCopySuccess={handleCopySuccess}
              batchBusy={batchBusy}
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
                  onAcceptAllAstHigh={handleAcceptAllAstHigh}
                  onOpenExport={handleOpenExport}
                  batchAccepting={batchBusy}
                />
              </>
            )}
          </div>
        </div>
      )}

      {/* Modals */}
      <CodePeekModal
        open={codePeek.open}
        repoPath={activeRun?.repoPath || repoPath || '.'}
        filePath={codePeek.filePath}
        line={codePeek.line}
        title={codePeek.title}
        subtitle={codePeek.subtitle}
        onClose={() => setCodePeek((prev) => ({ ...prev, open: false }))}
        onCopySuccess={handleCopySuccess}
      />

      <RuleStudioModal
        open={ruleStudioOpen}
        repoPath={activeRun?.repoPath || repoPath || '.'}
        initialPrompt={ruleStudioDraft.prompt}
        initialSampleCode={ruleStudioDraft.sample}
        onClose={() => setRuleStudioOpen(false)}
        onNotify={notify}
      />

      <ExportActionModal
        open={exportModal.open}
        initialTab={exportModal.tab}
        run={activeRun}
        onClose={() => setExportModal((prev) => ({ ...prev, open: false }))}
        onNotify={notify}
      />

      <CommandPalette
        open={commandOpen}
        onClose={() => setCommandOpen(false)}
        run={activeRun}
        theme={theme}
        onSelectUnit={(id) => handleSelectUnit(id)}
        onSelectTab={handleChangeTab}
        onAcceptAllAstHigh={handleAcceptAllAstHigh}
        onOpenRuleStudio={() => {
          setRuleStudioDraft({});
          setRuleStudioOpen(true);
        }}
        onOpenExport={handleOpenExport}
        onToggleTheme={handleToggleTheme}
        onToggleSidebar={handleToggleSidebar}
        onToggleInspector={handleToggleInspector}
        onToggleDiffViewMode={handleToggleDiffViewMode}
        onToggleFocusMode={handleToggleFocusMode}
        onGoHome={handleGoHome}
      />

      {/* Bottom-Right macOS HUD Toasts (with Undo Action Support) */}
      <ToastHost toasts={toasts} onDismiss={dismissToast} />
    </div>
  );
};
