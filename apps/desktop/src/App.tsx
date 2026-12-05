import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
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
  matchesFilterTab,
  RISK_META,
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
import { ToastHost, type ToastItem } from './components/ToastHost';

const RECENT_REPOS_KEY = 'prism-recent-repos';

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

  // Cockpit UI state
  const [activeTab, setActiveTab] = useState<ReviewFilterTab>('all');
  const [selectedUnitId, setSelectedUnitId] = useState<string | null>(null);
  const [selectedFilePath, setSelectedFilePath] = useState<string | null>(null);
  const [focusedFindingId, setFocusedFindingId] = useState<string | null>(null);
  const [showInspector, setShowInspector] = useState(true);
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>('drift');
  const [batchAccepting, setBatchAccepting] = useState(false);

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
    (kind: 'success' | 'error' | 'info', title: string, description?: string) => {
      const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      setToasts((prev) => [...prev.slice(-3), { id, kind, title, description }]);
      window.setTimeout(() => {
        setToasts((prev) => prev.filter((t) => t.id !== id));
      }, 4200);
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

  const checkHealth = useCallback(async () => {
    try {
      const status = await apiClient.getHealth();
      setEnvStatus(status);
      setEngineOffline(false);
      await refreshRuns();
    } catch {
      setEngineOffline(true);
    }
  }, [refreshRuns]);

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

  const selectInitialUnit = useCallback((run: ReviewRun) => {
    const sorted = run.units
      .filter((u) => u.riskTier !== 'noise')
      .sort(
        (a, b) =>
          RISK_META[a.riskTier].order - RISK_META[b.riskTier].order ||
          b.findingCounts.total - a.findingCounts.total ||
          b.riskScore - a.riskScore
      );
    const first = sorted[0] ?? run.units[0] ?? null;
    setSelectedUnitId(first?.id ?? null);
    setSelectedFilePath(first?.files[0]?.path ?? null);
    setFocusedFindingId(null);
  }, []);

  const attachToRun = useCallback(
    async (runId: string) => {
      streamUnsubRef.current?.();
      streamUnsubRef.current = null;
      setViewPartialPaused(false);

      try {
        const initial = await apiClient.getRun(runId);
        setActiveRun(initial);
        if (initial.repoPath) {
          setRepoPath(initial.repoPath);
        }
        if (initial.status !== 'running') {
          setScanProgress(null);
          selectInitialUnit(initial);
          return;
        }
      } catch {
        // Run might still be initializing; subscribe to stream anyway
      }

      streamUnsubRef.current = subscribeRunStream(runId, {
        onProgress: (ev) => {
          setScanProgress(ev);
        },
        onRunUpdated: (updatedRun) => {
          setActiveRun(updatedRun);
          if (updatedRun.repoPath) {
            setRepoPath(updatedRun.repoPath);
          }
          if (updatedRun.status === 'completed') {
            setScanProgress(null);
            selectInitialUnit(updatedRun);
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
    [notify, refreshRuns, selectInitialUnit]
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
    void refreshRuns();
  }, [activeRun, refreshRuns]);

  const handleGoHome = useCallback(() => {
    streamUnsubRef.current?.();
    streamUnsubRef.current = null;
    setActiveRun(null);
    setScanProgress(null);
    void refreshRuns(repoPath || undefined);
  }, [refreshRuns, repoPath]);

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
    [activeRun, notify]
  );

  const handleAcceptAllAstHigh = useCallback(async () => {
    if (!activeRun) return;
    const targets = activeRun.findings.filter(
      (f) =>
        f.decision === 'pending' &&
        f.source === 'ast-100' &&
        (f.severity === 'critical' || f.severity === 'high')
    );
    if (targets.length === 0) {
      notify('info', 'Không còn lỗi [AST 100%] Critical/High nào đang chờ chốt.');
      return;
    }
    setBatchAccepting(true);
    try {
      await Promise.all(
        targets.map((f) =>
          apiClient.updateFinding(activeRun.id, f.id, { decision: 'accepted' })
        )
      );
      setActiveRun((prev) => {
        if (!prev) return prev;
        const targetIds = new Set(targets.map((t) => t.id));
        return {
          ...prev,
          findings: prev.findings.map((f) =>
            targetIds.has(f.id) ? { ...f, decision: 'accepted' } : f
          )
        };
      });
      notify(
        'success',
        `Đã chốt nhanh ${targets.length} lỗi cứng [AST 100%]`,
        'Sẵn sàng đẩy lên GitHub hoặc xuất Fix Prompt.'
      );
    } catch (err) {
      notify(
        'error',
        'Chốt nhanh thất bại',
        err instanceof Error ? err.message : undefined
      );
    } finally {
      setBatchAccepting(false);
    }
  }, [activeRun, notify]);

  const handleSelectUnit = useCallback(
    (unitId: string, filePath?: string) => {
      setSelectedUnitId(unitId);
      if (filePath) {
        setSelectedFilePath(filePath);
      } else if (activeRun) {
        const unit = activeRun.units.find((u) => u.id === unitId);
        setSelectedFilePath(unit?.files[0]?.path ?? null);
      }
      setFocusedFindingId(null);
    },
    [activeRun]
  );

  const handleJumpToFile = useCallback(
    (filePath: string, findingId?: string) => {
      if (!activeRun) return;
      const targetUnit = activeRun.units.find((u) =>
        u.files.some((f) => f.path === filePath)
      );
      if (targetUnit) {
        setActiveTab('all');
        setSelectedUnitId(targetUnit.id);
        setSelectedFilePath(filePath);
        if (findingId) setFocusedFindingId(findingId);
      }
    },
    [activeRun]
  );

  const handleCreateRuleFromFinding = useCallback((finding: Finding) => {
    setRuleStudioDraft({
      prompt: `Phát hiện và cảnh báo: ${finding.title}. ${finding.message}`,
      sample: finding.codeSnippet ?? finding.suggestion ?? ''
    });
    setRuleStudioOpen(true);
  }, []);

  // Derived cockpit values
  const tabCounts = useMemo(
    () => countByTab(activeRun?.findings ?? []),
    [activeRun?.findings]
  );

  const acceptedCount = useMemo(
    () => (activeRun ? activeRun.findings.filter((f) => f.decision === 'accepted').length : 0),
    [activeRun]
  );

  const selectedUnit = useMemo(
    () => activeRun?.units.find((u) => u.id === selectedUnitId) ?? null,
    [activeRun, selectedUnitId]
  );

  // Visible ordered units for j/k keyboard navigation
  const visibleOrderedUnits = useMemo(() => {
    if (!activeRun) return [];
    const findingsMap = new Map<string, number>();
    for (const f of activeRun.findings) {
      if (!matchesFilterTab(f, activeTab)) continue;
      findingsMap.set(f.unitId, (findingsMap.get(f.unitId) ?? 0) + 1);
    }
    return activeRun.units
      .filter((u) => {
        if (u.riskTier === 'noise' || u.files.every((f) => f.isNoise)) return false;
        if (activeTab !== 'all' && (findingsMap.get(u.id) ?? 0) === 0) return false;
        return true;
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
  }, [activeRun, activeTab]);

  // Auto-select first visible unit when switching filter tabs hides the currently selected unit
  useEffect(() => {
    if (!activeRun || visibleOrderedUnits.length === 0) return;
    if (!selectedUnitId || !visibleOrderedUnits.some((u) => u.id === selectedUnitId)) {
      setSelectedUnitId(visibleOrderedUnits[0].id);
      setSelectedFilePath(null);
    }
  }, [activeRun, visibleOrderedUnits, selectedUnitId]);

  // Global keyboard shortcuts (⌘K, 1-5, j/k, a/d, Esc)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setCommandOpen((v) => !v);
        return;
      }

      if (e.key === 'Escape') {
        if (commandOpen) setCommandOpen(false);
        else if (ruleStudioOpen) setRuleStudioOpen(false);
        else if (exportModal.open) setExportModal((prev) => ({ ...prev, open: false }));
        return;
      }

      // Skip single-key shortcuts when typing inside inputs/textareas or modals are open
      const tag = (e.target as HTMLElement | null)?.tagName;
      const isTyping =
        tag === 'INPUT' ||
        tag === 'TEXTAREA' ||
        tag === 'SELECT' ||
        (e.target as HTMLElement | null)?.isContentEditable;
      if (isTyping || commandOpen || ruleStudioOpen || exportModal.open || !activeRun) {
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
        setActiveTab(map[Number(e.key) - 1]);
        return;
      }

      if (e.key === 'j' || e.key === 'ArrowDown') {
        e.preventDefault();
        if (visibleOrderedUnits.length === 0) return;
        const idx = visibleOrderedUnits.findIndex((u) => u.id === selectedUnitId);
        const next = visibleOrderedUnits[Math.min(visibleOrderedUnits.length - 1, idx + 1)];
        if (next) handleSelectUnit(next.id);
        return;
      }

      if (e.key === 'k' || e.key === 'ArrowUp') {
        e.preventDefault();
        if (visibleOrderedUnits.length === 0) return;
        const idx = visibleOrderedUnits.findIndex((u) => u.id === selectedUnitId);
        const prev = visibleOrderedUnits[Math.max(0, idx - 1)];
        if (prev) handleSelectUnit(prev.id);
        return;
      }

      if (e.key === 'a' || e.key === 'd') {
        const unitFindings = activeRun.findings.filter(
          (f) =>
            f.unitId === selectedUnitId &&
            matchesFilterTab(f, activeTab) &&
            (!selectedFilePath || f.filePath === selectedFilePath)
        );
        const target =
          unitFindings.find((f) => f.id === focusedFindingId) ??
          unitFindings.find((f) => f.decision === 'pending') ??
          unitFindings[0];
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
    activeTab,
    commandOpen,
    exportModal.open,
    focusedFindingId,
    handleSelectUnit,
    handleUpdateFinding,
    ruleStudioOpen,
    selectedFilePath,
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
        onToggleTheme={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
        provider={provider}
        onChangeProvider={setProvider}
        envStatus={envStatus}
        activeRun={showScanOverlay ? null : activeRun}
        acceptedCount={acceptedCount}
        showInspector={showInspector}
        onToggleInspector={() => setShowInspector((v) => !v)}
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
            if (activeRun) selectInitialUnit(activeRun);
          }}
        />
      ) : !activeRun ? (
        <WelcomeSetup
          envStatus={envStatus}
          engineOffline={engineOffline}
          onRetryHealth={() => void checkHealth()}
          provider={provider}
          onChangeProvider={setProvider}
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
          {/* Executive Triage Summary Bar */}
          <ReviewSummaryBar
            run={activeRun}
            activeTab={activeTab}
            onChangeTab={setActiveTab}
            tabCounts={tabCounts}
          />

          {/* 3-Pane Review Cockpit */}
          <div className="flex min-h-0 flex-1 overflow-hidden">
            {/* Left Pane: Angular Units + Noise Drawer */}
            <UnitSidebar
              units={activeRun.units}
              clusters={activeRun.clusters}
              findings={activeRun.findings}
              activeTab={activeTab}
              selectedUnitId={selectedUnitId}
              onSelectUnit={handleSelectUnit}
            />

            {/* Center Pane: Triplet File Tabs + Unified Diff + Inline Finding Cards */}
            <DiffWorkspace
              unit={selectedUnit}
              selectedFilePath={selectedFilePath}
              onSelectFilePath={setSelectedFilePath}
              findings={activeRun.findings}
              activeTab={activeTab}
              focusedFindingId={focusedFindingId}
              onFocusFinding={setFocusedFindingId}
              onUpdateFinding={handleUpdateFinding}
              onCreateRuleFromFinding={handleCreateRuleFromFinding}
              onCopySuccess={(label) => notify('success', label)}
            />

            {/* Right Pane: Collapsible Contextual Inspector */}
            {showInspector && (
              <InspectorDrawer
                run={activeRun}
                selectedUnit={selectedUnit}
                activeTab={inspectorTab}
                onChangeTab={setInspectorTab}
                onJumpToFile={handleJumpToFile}
                onUnacceptFinding={(id) =>
                  void handleUpdateFinding(id, { decision: 'pending' })
                }
                onAcceptAllAstHigh={() => void handleAcceptAllAstHigh()}
                onOpenExport={(tab) => setExportModal({ open: true, tab })}
                batchAccepting={batchAccepting}
              />
            )}
          </div>
        </div>
      )}

      {/* Modals */}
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
        onSelectTab={setActiveTab}
        onAcceptAllAstHigh={() => void handleAcceptAllAstHigh()}
        onOpenRuleStudio={() => {
          setRuleStudioDraft({});
          setRuleStudioOpen(true);
        }}
        onOpenExport={(tab) => setExportModal({ open: true, tab })}
        onToggleTheme={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
        onToggleInspector={() => setShowInspector((v) => !v)}
        onGoHome={handleGoHome}
      />

      {/* Bottom-Right macOS HUD Toasts */}
      <ToastHost toasts={toasts} onDismiss={dismissToast} />
    </div>
  );
};
