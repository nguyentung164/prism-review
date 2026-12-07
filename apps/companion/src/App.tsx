import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, MotionConfig, motion } from 'motion/react';
import {
  CheckSquare,
  FileDiff,
  Inbox,
  Moon,
  Network,
  RefreshCw,
  Settings,
  Sparkles,
  Sun,
  Wifi
} from 'lucide-react';
import type {
  ArchifyDiagramBundle,
  AutopilotStatusResponse,
  Finding,
  FindingDecision,
  PrWalkthroughBundle,
  ReviewRun,
  ReviewRunSummary
} from '@prism/shared';
import {
  CompanionApiClient,
  loadActiveHostId,
  loadHostProfiles,
  parsePairingInput,
  saveActiveHostId,
  saveHostProfiles,
  type CompanionHostProfile
} from './api/companionClient';
import { ArchitectureTab } from './components/ArchitectureTab';
import { FilesDiffTab } from './components/FilesDiffTab';
import { FloatingNavDock, type FloatingNavTabId } from './components/FloatingNavDock';
import { InboxTab } from './components/InboxTab';
import { PairingView } from './components/PairingView';
import { SettingsSheet } from './components/SettingsSheet';
import { TriageTab } from './components/TriageTab';
import { WalkthroughTab } from './components/WalkthroughTab';
import {
  EASE_OUT_EXPO,
  LiveSonarDot,
  SPRING_BOUNCY,
  SPRING_SNAPPY,
  TAP_PRESS
} from './components/motion/PrismMotion';
import { triggerHaptic } from './utils/haptics';

type CompanionTab = FloatingNavTabId;

const TAB_ORDER: CompanionTab[] = ['inbox', 'walkthrough', 'diff', 'triage', 'architecture'];

export const App: React.FC = () => {
  const [theme, setTheme] = useState<'dark' | 'light'>(() => {
    try {
      return localStorage.getItem('prism-companion-theme') === 'light' ? 'light' : 'dark';
    } catch {
      return 'dark';
    }
  });

  const [profiles, setProfiles] = useState<CompanionHostProfile[]>(() => loadHostProfiles());
  const [activeProfileId, setActiveProfileId] = useState<string | null>(() => {
    const saved = loadActiveHostId();
    const list = loadHostProfiles();
    if (saved && list.some((p) => p.id === saved)) return saved;
    return list[0]?.id ?? null;
  });

  // Check if launched via QR URL (?pair=...&code=...)
  const initialQrPayload = useMemo(() => {
    if (typeof window === 'undefined') return null;
    return parsePairingInput(window.location.href);
  }, []);

  const [forcePairingView, setForcePairingView] = useState<boolean>(() => Boolean(initialQrPayload));
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [activeTab, setActiveTabState] = useState<CompanionTab>('inbox');
  const [tabDirection, setTabDirection] = useState<1 | -1>(1);
  const activeTabRef = useRef<CompanionTab>('inbox');

  const setActiveTab = useCallback((next: CompanionTab) => {
    const prevIdx = TAB_ORDER.indexOf(activeTabRef.current);
    const nextIdx = TAB_ORDER.indexOf(next);
    if (nextIdx !== prevIdx) {
      setTabDirection(nextIdx >= prevIdx ? 1 : -1);
      activeTabRef.current = next;
      setActiveTabState(next);
      if (mainRef.current) {
        mainRef.current.scrollTop = 0;
      }
    }
  }, []);

  const [runs, setRuns] = useState<ReviewRun[]>([]);
  const [activeRunId, setActiveRunId] = useState<string | null>(null);
  const [activeRun, setActiveRun] = useState<ReviewRun | null>(null);
  const [autopilot, setAutopilot] = useState<AutopilotStatusResponse | null>(null);
  const [walkthrough, setWalkthrough] = useState<PrWalkthroughBundle | null>(null);
  const [archify, setArchify] = useState<ArchifyDiagramBundle | null>(null);
  const [liveConnected, setLiveConnected] = useState(false);

  // Cross-tab deep jump state
  const [diffTarget, setDiffTarget] = useState<{ filePath: string; line?: number | null } | null>(
    null
  );
  const [triageModuleFilter, setTriageModuleFilter] = useState<string | null>(null);

  const [loadingRuns, setLoadingRuns] = useState(false);
  const [pollingAutopilot, setPollingAutopilot] = useState(false);
  const [loadingWalkthrough, setLoadingWalkthrough] = useState(false);
  const [loadingArchify, setLoadingArchify] = useState(false);
  const [toast, setToast] = useState<{ kind: 'success' | 'error' | 'info'; text: string } | null>(
    null
  );

  // Pull-to-Refresh gesture state on <main>
  const mainRef = useRef<HTMLElement | null>(null);
  const pullStartYRef = useRef<number | null>(null);
  const pullThresholdHapticRef = useRef(false);
  const [pullDistance, setPullDistance] = useState(0);

  const activeRunIdRef = useRef<string | null>(null);
  activeRunIdRef.current = activeRunId;

  const activeProfile = useMemo(
    () => profiles.find((p) => p.id === activeProfileId) ?? null,
    [profiles, activeProfileId]
  );

  const client = useMemo(
    () => (activeProfile ? new CompanionApiClient(activeProfile) : null),
    [activeProfile]
  );

  const notify = useCallback((kind: 'success' | 'error' | 'info', text: string) => {
    setToast({ kind, text });
    window.setTimeout(() => {
      setToast((cur) => (cur?.text === text ? null : cur));
    }, 3600);
  }, []);

  useEffect(() => {
    const isDark = theme === 'dark';
    const html = document.documentElement;
    html.classList.toggle('dark', isDark);
    html.classList.toggle('light', !isDark);
    html.dataset.theme = theme;

    const themeColorMeta = document.querySelector('meta[name="theme-color"]');
    if (themeColorMeta) {
      themeColorMeta.setAttribute('content', isDark ? '#08090d' : '#f1f3f8');
    }

    const tauriInvoke = (
      window as unknown as {
        __TAURI_INTERNALS__?: {
          invoke?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
        };
      }
    ).__TAURI_INTERNALS__?.invoke;
    if (typeof tauriInvoke === 'function') {
      void tauriInvoke('sync_ios_appearance', { isDark }).catch(() => {});
    }

    try {
      localStorage.setItem('prism-companion-theme', theme);
    } catch {
      // ignore
    }
  }, [theme]);

  const loadWorkspace = useCallback(async () => {
    if (!client) return;
    setLoadingRuns(true);
    try {
      const [runsList, apStatus] = await Promise.all([
        client.listRuns(),
        client.getAutopilotStatus().catch(() => null)
      ]);
      setRuns(runsList);
      setAutopilot(apStatus);
      if (runsList.length > 0 && !activeRunIdRef.current) {
        setActiveRunId(runsList[0].id);
      } else if (activeRunIdRef.current) {
        void client
          .getRun(activeRunIdRef.current)
          .then((detail) => setActiveRun(detail))
          .catch(() => {});
      }
    } catch (err) {
      const status = (err as { status?: number })?.status;
      if (status === 401) {
        notify('error', 'Phiên thiết bị đã bị thu hồi — hãy quét lại mã QR trên Desktop.');
        setForcePairingView(true);
      } else {
        notify('error', err instanceof Error ? err.message : 'Không kết nối được tới máy chủ.');
      }
    } finally {
      setLoadingRuns(false);
    }
  }, [client, notify]);

  useEffect(() => {
    if (client && !forcePairingView) {
      void loadWorkspace();
    }
  }, [client, forcePairingView, loadWorkspace]);

  // 2-Way Realtime Sync SSE (Desktop -> Mobile)
  useEffect(() => {
    if (!client || forcePairingView) {
      setLiveConnected(false);
      return;
    }
    let active = true;
    const unsub = client.subscribeMobileSync((ev) => {
      if (!active) return;
      if (ev.type === 'connected') {
        setLiveConnected(true);
      } else if (ev.type === 'runs_changed') {
        void client
          .listRuns()
          .then((list) => {
            if (!active) return;
            setRuns(list);
            if (!activeRunIdRef.current && list.length > 0) {
              setActiveRunId(list[0].id);
            }
          })
          .catch(() => {});
        if (ev.runId && ev.runId === activeRunIdRef.current) {
          void client
            .getRun(ev.runId)
            .then((detail) => {
              if (active && activeRunIdRef.current === ev.runId) {
                setActiveRun(detail);
              }
            })
            .catch(() => {});
        }
      } else if (ev.type === 'finding_updated') {
        if (ev.runId === activeRunIdRef.current) {
          void client
            .getRun(ev.runId)
            .then((detail) => {
              if (active && activeRunIdRef.current === ev.runId) {
                setActiveRun(detail);
              }
            })
            .catch(() => {});
        }
      } else if (ev.type === 'autopilot_updated') {
        void client
          .getAutopilotStatus()
          .then((ap) => {
            if (active) setAutopilot(ap);
          })
          .catch(() => {});
      }
    });

    return () => {
      active = false;
      setLiveConnected(false);
      unsub();
    };
  }, [client, forcePairingView]);

  // Load full run details whenever activeRunId changes
  useEffect(() => {
    if (!client || !activeRunId || forcePairingView) return;
    let cancelled = false;
    setWalkthrough(null);
    setArchify(null);
    setDiffTarget(null);
    setTriageModuleFilter(null);
    void client
      .getRun(activeRunId)
      .then((detail) => {
        if (!cancelled) setActiveRun(detail);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [client, activeRunId, forcePairingView]);

  // Lazy-load Walkthrough 60s when tab opened
  useEffect(() => {
    if (activeTab !== 'walkthrough' || !client || !activeRunId || walkthrough) return;
    let cancelled = false;
    setLoadingWalkthrough(true);
    void client
      .getWalkthrough(activeRunId)
      .then((b) => {
        if (!cancelled) setWalkthrough(b);
      })
      .catch((err) => {
        if (!cancelled) notify('error', err instanceof Error ? err.message : 'Lỗi tải Trình chiếu 60s');
      })
      .finally(() => {
        if (!cancelled) setLoadingWalkthrough(false);
      });
    return () => {
      cancelled = true;
    };
  }, [activeTab, client, activeRunId, walkthrough, notify]);

  // Lazy-load Archify diagram when tab opened
  useEffect(() => {
    if (activeTab !== 'architecture' || !client || !activeRunId || archify) return;
    let cancelled = false;
    setLoadingArchify(true);
    void client
      .getArchify(activeRunId)
      .then((b) => {
        if (!cancelled) setArchify(b);
      })
      .catch((err) => {
        if (!cancelled) notify('error', err instanceof Error ? err.message : 'Lỗi tải Sơ đồ Kiến trúc');
      })
      .finally(() => {
        if (!cancelled) setLoadingArchify(false);
      });
    return () => {
      cancelled = true;
    };
  }, [activeTab, client, activeRunId, archify, notify]);

  const handlePaired = (profile: CompanionHostProfile) => {
    triggerHaptic('success');
    setProfiles((prev) => {
      const next = [profile, ...prev.filter((p) => p.hostUrl !== profile.hostUrl)];
      saveHostProfiles(next);
      return next;
    });
    setActiveProfileId(profile.id);
    saveActiveHostId(profile.id);
    setForcePairingView(false);
    setActiveRunId(null);
    setActiveRun(null);
    notify('success', `Đã kết nối với ${profile.hostName}!`);
  };

  const handleSelectProfile = (profile: CompanionHostProfile) => {
    triggerHaptic('selection');
    setActiveProfileId(profile.id);
    saveActiveHostId(profile.id);
    setForcePairingView(false);
    setSettingsOpen(false);
    setActiveRunId(null);
    setActiveRun(null);
  };

  const handleRemoveProfile = (id: string) => {
    setProfiles((prev) => {
      const next = prev.filter((p) => p.id !== id);
      saveHostProfiles(next);
      return next;
    });
    if (activeProfileId === id) {
      setActiveProfileId(null);
      saveActiveHostId(null);
    }
  };

  const handlePollAutopilot = async () => {
    if (!client || pollingAutopilot) return;
    setPollingAutopilot(true);
    try {
      const res = await client.pollAutopilotNow();
      setAutopilot(res.status);
      triggerHaptic(res.newEvents.length > 0 ? 'success' : 'light');
      notify(
        'success',
        res.newEvents.length > 0
          ? `Phát hiện ${res.newEvents.length} sự kiện PR mới!`
          : 'Không có PR mới nào.'
      );
      await loadWorkspace();
    } catch (err) {
      triggerHaptic('error');
      notify('error', err instanceof Error ? err.message : 'Không thể quét Autopilot');
    } finally {
      setPollingAutopilot(false);
    }
  };

  const handleUpdateFinding = async (
    findingId: string,
    patch: { decision?: FindingDecision; editedMessage?: string; falsePositiveReason?: string }
  ) => {
    if (!client || !activeRun) return;
    const updated = await client.updateFinding(activeRun.id, findingId, patch);
    setActiveRun((prev) =>
      prev
        ? {
            ...prev,
            findings: prev.findings.map((f) => (f.id === findingId ? { ...f, ...updated } : f))
          }
        : prev
    );
  };

  const handleBatchUpdated = useCallback((findings: Finding[], summary: ReviewRunSummary) => {
    setActiveRun((prev) => (prev ? { ...prev, findings, summary } : prev));
  }, []);

  const handleFindingCreated = useCallback((finding: Finding, summary: ReviewRunSummary) => {
    setActiveRun((prev) =>
      prev ? { ...prev, findings: [finding, ...prev.findings], summary } : prev
    );
  }, []);

  const handleOpenFileInDiff = useCallback(
    (filePath: string, line?: number) => {
      setDiffTarget({ filePath, line: line ?? null });
      setActiveTab('diff');
    },
    [setActiveTab]
  );

  const handleFilterTriageByNode = useCallback(
    (nodeLabel: string, filePath?: string) => {
      const query = filePath ? filePath.split('/').slice(-2).join('/') : nodeLabel;
      setTriageModuleFilter(query);
      setActiveTab('triage');
    },
    [setActiveTab]
  );

  // Touch Pull-to-Refresh handlers on <main>
  const handleTouchStart = (e: React.TouchEvent<HTMLElement>) => {
    if (activeTab === 'architecture') return;
    const el = mainRef.current;
    if (!el || el.scrollTop > 0) {
      pullStartYRef.current = null;
      return;
    }
    pullStartYRef.current = e.touches[0]?.clientY ?? null;
    pullThresholdHapticRef.current = false;
  };

  const handleTouchMove = (e: React.TouchEvent<HTMLElement>) => {
    if (pullStartYRef.current === null) return;
    const el = mainRef.current;
    if (!el || el.scrollTop > 0) {
      pullStartYRef.current = null;
      setPullDistance(0);
      return;
    }
    const dy = (e.touches[0]?.clientY ?? 0) - pullStartYRef.current;
    if (dy <= 0) {
      setPullDistance(0);
      return;
    }
    const damped = Math.min(84, dy * 0.45);
    setPullDistance(damped);
    if (damped >= 58 && !pullThresholdHapticRef.current) {
      pullThresholdHapticRef.current = true;
      triggerHaptic('selection');
    }
  };

  const handleTouchEnd = () => {
    if (pullStartYRef.current === null) return;
    const shouldRefresh = pullDistance >= 58;
    pullStartYRef.current = null;
    setPullDistance(0);
    if (shouldRefresh && !loadingRuns) {
      triggerHaptic('medium');
      void loadWorkspace();
    }
  };

  const showPairing = !activeProfile || forcePairingView;

  const changedFileCount = activeRun
    ? activeRun.units.reduce((sum, u) => sum + u.files.length, 0)
    : undefined;

  const navItems: Array<{ id: CompanionTab; label: string; icon: React.ReactNode; badge?: number }> =
    [
      {
        id: 'inbox',
        label: 'Inbox',
        icon: <Inbox className="h-5 w-5" />,
        badge: autopilot?.unreadCount || undefined
      },
      { id: 'walkthrough', label: '60s PR', icon: <Sparkles className="h-5 w-5" /> },
      {
        id: 'diff',
        label: 'Diff',
        icon: <FileDiff className="h-5 w-5" />,
        badge: changedFileCount && changedFileCount > 0 ? changedFileCount : undefined
      },
      {
        id: 'triage',
        label: 'Triage',
        icon: <CheckSquare className="h-5 w-5" />,
        badge: activeRun
          ? activeRun.findings.filter(
              (f) =>
                !f.shadow &&
                f.decision === 'pending' &&
                (f.severity === 'critical' || f.severity === 'high')
            ).length || undefined
          : undefined
      },
      { id: 'architecture', label: 'Sơ đồ', icon: <Network className="h-5 w-5" /> }
    ];

  return (
    <MotionConfig reducedMotion="user">
      <AnimatePresence mode="wait" initial={false}>
        {showPairing ? (
          <motion.div
            key="pairing-screen"
            initial={{ opacity: 0, scale: 0.985 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={{ opacity: 0, scale: 0.98 }}
            transition={{ duration: 0.24, ease: EASE_OUT_EXPO }}
            className="h-full w-full"
          >
            <PairingView
              profiles={profiles}
              initialHostUrl={initialQrPayload?.hostUrl}
              initialNonce={initialQrPayload?.nonce}
              initialCode={initialQrPayload?.code}
              onPaired={handlePaired}
              onSelectProfile={handleSelectProfile}
              onRemoveProfile={handleRemoveProfile}
            />
          </motion.div>
        ) : (
          <motion.div
            key="workspace-shell"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.22, ease: EASE_OUT_EXPO }}
            className="flex h-full w-full flex-col bg-[var(--bg-canvas)] text-[var(--text-primary)] md:flex-row"
          >
            {/* iPad / Tablet Left Rail */}
            <aside className="safe-top-screen hidden w-20 shrink-0 flex-col items-center justify-between bg-[var(--bg-elevated)] md:flex">
              <div className="flex flex-col items-center gap-3">
                <motion.img
                  src="/icon.png"
                  alt="PrismReview"
                  whileHover={{ scale: 1.06 }}
                  whileTap={{ scale: 0.94 }}
                  transition={SPRING_SNAPPY}
                  className="h-10 w-10 rounded-xl shadow-md"
                />
                <nav className="mt-2 flex flex-col gap-1.5">
                  {navItems.map((item) => {
                    const isActive = activeTab === item.id;
                    return (
                      <motion.button
                        key={item.id}
                        type="button"
                        whileTap={TAP_PRESS}
                        transition={SPRING_SNAPPY}
                        onClick={() => {
                          triggerHaptic('selection');
                          setActiveTab(item.id);
                        }}
                        className={`relative flex h-14 w-14 flex-col items-center justify-center gap-1 rounded-xl text-[10px] font-semibold transition-colors ${
                          isActive
                            ? 'text-violet-600 dark:text-violet-300'
                            : 'text-[var(--text-muted)] hover:bg-[var(--bg-hover)]'
                        }`}
                      >
                        {isActive && (
                          <motion.span
                            layoutId="ipad-rail-active"
                            transition={SPRING_SNAPPY}
                            aria-hidden="true"
                            className="absolute inset-0 rounded-xl bg-violet-500/16"
                          />
                        )}
                        <span className="relative z-10 flex flex-col items-center gap-1">
                          {item.icon}
                          <span>{item.label}</span>
                        </span>
                        {item.badge !== undefined && item.badge > 0 && (
                          <span
                            key={`${item.id}-b-${item.badge}`}
                            className="prism-badge-pop absolute right-1 top-1 z-20 min-w-[16px] rounded-full bg-rose-500 px-1 text-center text-[9px] font-bold text-white"
                          >
                            {item.badge > 99 ? '99+' : item.badge}
                          </span>
                        )}
                      </motion.button>
                    );
                  })}
                </nav>
              </div>

              <div className="flex flex-col items-center gap-2">
                <motion.button
                  type="button"
                  whileTap={{ scale: 0.9 }}
                  transition={SPRING_SNAPPY}
                  onClick={() => {
                    triggerHaptic('selection');
                    setTheme((t) => (t === 'dark' ? 'light' : 'dark'));
                  }}
                  aria-label="Đổi giao diện"
                  className="flex h-10 w-10 items-center justify-center rounded-xl text-[var(--text-muted)] hover:bg-[var(--bg-hover)]"
                >
                  <AnimatePresence mode="wait" initial={false}>
                    <motion.span
                      key={theme}
                      initial={{ rotate: -65, scale: 0.65, opacity: 0 }}
                      animate={{ rotate: 0, scale: 1, opacity: 1 }}
                      exit={{ rotate: 65, scale: 0.65, opacity: 0 }}
                      transition={SPRING_SNAPPY}
                      className="flex items-center justify-center"
                    >
                      {theme === 'dark' ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
                    </motion.span>
                  </AnimatePresence>
                </motion.button>
                <motion.button
                  type="button"
                  whileTap={{ scale: 0.9, rotate: 35 }}
                  transition={SPRING_SNAPPY}
                  onClick={() => {
                    triggerHaptic('light');
                    setSettingsOpen(true);
                  }}
                  aria-label="Cài đặt & Hạn mức AI"
                  className="flex h-10 w-10 items-center justify-center rounded-xl text-[var(--text-muted)] hover:bg-[var(--bg-hover)]"
                >
                  <Settings className="h-4 w-4" />
                </motion.button>
              </div>
            </aside>

            {/* Main Column */}
            <div className="flex min-h-0 min-w-0 flex-1 flex-col">
              {/* Top Mobile Header */}
              <header className="safe-top-header flex shrink-0 items-center justify-between gap-2 bg-[var(--bg-glass)] px-4 backdrop-blur-xl">
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5">
                    <LiveSonarDot active={liveConnected} />
                    <Wifi className="h-3.5 w-3.5 shrink-0 text-emerald-500" />
                    <AnimatePresence mode="wait" initial={false}>
                      <motion.span
                        key={activeRun ? activeRun.id : activeProfile.id}
                        initial={{ opacity: 0, y: 4 }}
                        animate={{ opacity: 1, y: 0 }}
                        exit={{ opacity: 0, y: -4 }}
                        transition={{ duration: 0.18, ease: EASE_OUT_EXPO }}
                        className="truncate text-xs font-bold text-[var(--text-primary)]"
                      >
                        {activeRun ? activeRun.pr.title : activeProfile.hostName}
                      </motion.span>
                    </AnimatePresence>
                  </div>
                  <div className="truncate font-mono text-[10.5px] text-[var(--text-muted)]">
                    {activeProfile.hostName} ·{' '}
                    {activeProfile.permissionMode === 'triage-only' ? 'Triage-Only' : 'Full Control'}
                    {liveConnected ? ' · Live' : ''}
                  </div>
                </div>

                <div className="flex shrink-0 items-center gap-1 md:hidden">
                  <motion.button
                    type="button"
                    whileTap={{ scale: 0.88 }}
                    transition={SPRING_SNAPPY}
                    onClick={() => {
                      triggerHaptic('selection');
                      setTheme((t) => (t === 'dark' ? 'light' : 'dark'));
                    }}
                    aria-label="Đổi giao diện"
                    className="rounded-lg p-2 text-[var(--text-secondary)]"
                  >
                    <AnimatePresence mode="wait" initial={false}>
                      <motion.span
                        key={theme}
                        initial={{ rotate: -65, scale: 0.65, opacity: 0 }}
                        animate={{ rotate: 0, scale: 1, opacity: 1 }}
                        exit={{ rotate: 65, scale: 0.65, opacity: 0 }}
                        transition={SPRING_SNAPPY}
                        className="flex items-center justify-center"
                      >
                        {theme === 'dark' ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
                      </motion.span>
                    </AnimatePresence>
                  </motion.button>
                  <motion.button
                    type="button"
                    whileTap={{ scale: 0.88, rotate: 35 }}
                    transition={SPRING_SNAPPY}
                    onClick={() => {
                      triggerHaptic('light');
                      setSettingsOpen(true);
                    }}
                    aria-label="Cài đặt & Hạn mức AI"
                    className="rounded-lg p-2 text-[var(--text-secondary)]"
                  >
                    <Settings className="h-4 w-4" />
                  </motion.button>
                </div>
              </header>

              {/* Pull-to-Refresh Elastic Indicator */}
              <AnimatePresence>
                {pullDistance > 6 && (
                  <motion.div
                    initial={{ height: 0, opacity: 0 }}
                    animate={{ height: Math.round(pullDistance), opacity: 1 }}
                    exit={{ height: 0, opacity: 0 }}
                    transition={{ duration: 0.22, ease: EASE_OUT_EXPO }}
                    className="flex shrink-0 items-center justify-center overflow-hidden"
                  >
                    <motion.div
                      animate={{
                        scale: pullDistance >= 58 ? 1.05 : 0.94 + (pullDistance / 58) * 0.06
                      }}
                      transition={SPRING_BOUNCY}
                      className="inline-flex items-center gap-1.5 rounded-full bg-[var(--bg-surface)] px-3 py-1 text-[11px] font-semibold text-[var(--text-secondary)] shadow-[var(--shadow-card)]"
                    >
                      <RefreshCw
                        className={`h-3 w-3 text-violet-500 ${pullDistance >= 58 ? 'animate-spin' : ''}`}
                        style={
                          pullDistance < 58
                            ? { transform: `rotate(${Math.round(pullDistance * 5.2)}deg)` }
                            : undefined
                        }
                      />
                      <span>{pullDistance >= 58 ? 'Thả để đồng bộ' : 'Kéo xuống để làm mới'}</span>
                    </motion.div>
                  </motion.div>
                )}
              </AnimatePresence>

              {/* Scrollable Content Stage with Directional Tab Choreography */}
              <main
                ref={mainRef}
                onTouchStart={handleTouchStart}
                onTouchMove={handleTouchMove}
                onTouchEnd={handleTouchEnd}
                className="safe-main-bottom min-h-0 flex-1 overflow-x-hidden overflow-y-auto"
              >
                <motion.div
                  key={activeTab}
                  initial={{ opacity: 0, x: tabDirection * 18 }}
                  animate={{ opacity: 1, x: 0 }}
                  transition={{ duration: 0.24, ease: EASE_OUT_EXPO }}
                  className="min-h-full will-change-transform"
                >
                  {activeTab === 'inbox' && (
                    <InboxTab
                      runs={runs}
                      activeRunId={activeRunId}
                      autopilot={autopilot}
                      client={client}
                      permissionMode={activeProfile.permissionMode}
                      loading={loadingRuns}
                      polling={pollingAutopilot}
                      onRefresh={() => void loadWorkspace()}
                      onPollAutopilot={() => void handlePollAutopilot()}
                      onAutopilotChange={setAutopilot}
                      onSelectRun={(id) => {
                        setActiveRunId(id);
                        setActiveTab('walkthrough');
                      }}
                      onNotify={notify}
                    />
                  )}

                  {activeTab === 'walkthrough' && (
                    <WalkthroughTab
                      run={activeRun}
                      bundle={walkthrough}
                      loading={loadingWalkthrough}
                      client={client}
                      onJumpToTriage={() => setActiveTab('triage')}
                      onOpenFileInDiff={handleOpenFileInDiff}
                      onRunUpdated={(updatedRun) => setActiveRun(updatedRun)}
                      onNotify={notify}
                    />
                  )}

                  {activeTab === 'diff' && (
                    <FilesDiffTab
                      run={activeRun}
                      client={client}
                      initialFilePath={diffTarget?.filePath ?? null}
                      initialLine={diffTarget?.line ?? null}
                      onFindingCreated={handleFindingCreated}
                      onNotify={notify}
                    />
                  )}

                  {activeTab === 'triage' && (
                    <TriageTab
                      run={activeRun}
                      client={client}
                      initialModuleFilter={triageModuleFilter}
                      onClearModuleFilter={() => setTriageModuleFilter(null)}
                      onUpdateFinding={handleUpdateFinding}
                      onBatchUpdated={handleBatchUpdated}
                      onOpenInDiff={handleOpenFileInDiff}
                      onNotify={notify}
                    />
                  )}

                  {activeTab === 'architecture' && (
                    <ArchitectureTab
                      run={activeRun}
                      bundle={archify}
                      loading={loadingArchify}
                      onFilterTriageByNode={handleFilterTriageByNode}
                      onOpenFileInDiff={(filePath) => handleOpenFileInDiff(filePath)}
                    />
                  )}
                </motion.div>
              </main>

              {/* Matte Frosted Neutral Floating Island Dock on Phones (< md) */}
              <FloatingNavDock
                items={navItems.map(({ id, label, badge }) => ({ id, label, badge }))}
                activeTab={activeTab}
                onSelectTab={setActiveTab}
              />
            </div>

            {/* Settings, Live Ping & AI Budget Sheet */}
            <SettingsSheet
              isOpen={settingsOpen}
              onClose={() => setSettingsOpen(false)}
              theme={theme}
              onToggleTheme={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
              profile={activeProfile}
              profiles={profiles}
              client={client}
              liveConnected={liveConnected}
              onSelectProfile={handleSelectProfile}
              onOpenPairing={() => {
                setSettingsOpen(false);
                setForcePairingView(true);
              }}
            />

            {/* Floating Spring Toast */}
            <AnimatePresence>
              {toast && (
                <motion.div
                  key={toast.text}
                  initial={{ opacity: 0, y: 24, scale: 0.92 }}
                  animate={{ opacity: 1, y: 0, scale: 1 }}
                  exit={{ opacity: 0, y: 14, scale: 0.94 }}
                  transition={SPRING_BOUNCY}
                  className="pointer-events-none fixed inset-x-4 bottom-24 z-50 flex justify-center md:bottom-6"
                >
                  <div
                    className={`rounded-xl px-4 py-2.5 text-xs font-semibold shadow-xl ${
                      toast.kind === 'error'
                        ? 'bg-rose-600 text-white'
                        : toast.kind === 'success'
                          ? 'bg-emerald-600 text-white'
                          : 'bg-slate-800 text-white'
                    }`}
                  >
                    {toast.text}
                  </div>
                </motion.div>
              )}
            </AnimatePresence>
          </motion.div>
        )}
      </AnimatePresence>
    </MotionConfig>
  );
};
