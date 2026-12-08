import React, { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, MotionConfig, animate, motion, useMotionValue, useTransform } from 'motion/react';
import {
  CheckSquare,
  FileDiff,
  Inbox,
  Loader2,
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
  type CompanionHostProfile,
  type ParsedPairingPayload
} from './api/companionClient';
import { FloatingNavDock, type FloatingNavTabId } from './components/FloatingNavDock';
import { InboxTab } from './components/InboxTab';
import type { WalkthroughRunProgress } from './components/WalkthroughTab';
import {
  EASE_OUT_EXPO,
  LiveSonarDot,
  SPRING_BOUNCY,
  SPRING_SNAPPY,
  TAP_PRESS
} from './components/motion/PrismMotion';
import { triggerHaptic } from './utils/haptics';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function createPrefetchableLazy<T extends React.ComponentType<any>>(
  loader: () => Promise<{ default: T }>
) {
  let Resolved: T | null = null;
  let pending: Promise<{ default: T }> | null = null;

  const load = () => {
    if (!pending) {
      pending = loader().then((mod) => {
        Resolved = mod.default;
        return mod;
      });
    }
    return pending;
  };

  const LazyComp = React.lazy(load);
  const Component: React.FC<React.ComponentProps<T>> = (props) => {
    if (Resolved) {
      const ReadyComp = Resolved;
      return <ReadyComp {...props} />;
    }
    return <LazyComp {...props} />;
  };

  return { Component, preload: load };
}

const pairingViewLazy = createPrefetchableLazy(() =>
  import('./components/PairingView').then((m) => ({ default: m.PairingView }))
);
const walkthroughTabLazy = createPrefetchableLazy(() =>
  import('./components/WalkthroughTab').then((m) => ({ default: m.WalkthroughTab }))
);
const filesDiffTabLazy = createPrefetchableLazy(() =>
  import('./components/FilesDiffTab').then((m) => ({ default: m.FilesDiffTab }))
);
const triageTabLazy = createPrefetchableLazy(() =>
  import('./components/TriageTab').then((m) => ({ default: m.TriageTab }))
);
const architectureTabLazy = createPrefetchableLazy(() =>
  import('./components/ArchitectureTab').then((m) => ({ default: m.ArchitectureTab }))
);
const settingsSheetLazy = createPrefetchableLazy(() =>
  import('./components/SettingsSheet').then((m) => ({ default: m.SettingsSheet }))
);

const PairingView = pairingViewLazy.Component;
const WalkthroughTab = walkthroughTabLazy.Component;
const FilesDiffTab = filesDiffTabLazy.Component;
const TriageTab = triageTabLazy.Component;
const ArchitectureTab = architectureTabLazy.Component;
const SettingsSheet = settingsSheetLazy.Component;

const TabLoadingFallback: React.FC = () => (
  <div className="flex min-h-[240px] items-center justify-center p-6">
    <div className="inline-flex items-center gap-2 rounded-full bg-[var(--bg-surface)] px-3.5 py-2 text-xs font-medium text-[var(--text-muted)] shadow-[var(--shadow-card)]">
      <Loader2 className="h-3.5 w-3.5 animate-spin text-violet-500" />
      <span>Đang tải...</span>
    </div>
  </div>
);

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
    if (saved && list.some((p) => p.id === saved && !p.revoked)) return saved;
    return list.find((p) => !p.revoked)?.id ?? null;
  });

  // Check if launched via QR URL (?pair=...&code=...) — consumed once only!
  const [pendingQrPayload, setPendingQrPayload] = useState<ParsedPairingPayload | null>(() => {
    if (typeof window === 'undefined') return null;
    return parsePairingInput(window.location.href);
  });

  const [forcePairingView, setForcePairingView] = useState<boolean>(() => Boolean(pendingQrPayload));
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsMounted, setSettingsMounted] = useState(false);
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
  const [walkthroughProgressByRun, setWalkthroughProgressByRun] = useState<
    Record<string, WalkthroughRunProgress>
  >({});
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

  // Pull-to-Refresh gesture state on <main> (MotionValue avoids per-pixel React re-renders)
  const mainRef = useRef<HTMLElement | null>(null);
  const pullStartYRef = useRef<number | null>(null);
  const pullThresholdHapticRef = useRef(false);
  const pullVisibleRef = useRef(false);
  const pullReadyRef = useRef(false);
  const [pullVisible, setPullVisible] = useState(false);
  const [pullReady, setPullReady] = useState(false);
  const pullY = useMotionValue(0);
  const pullOpacity = useTransform(pullY, [0, 8, 58], [0, 0.25, 1]);
  const pullScale = useTransform(pullY, [0, 58], [0.92, 1.05]);
  const pullRotate = useTransform(pullY, [0, 58], [0, 300]);

  // Concurrency & anti-stale-data sequence guards
  const workspaceSeqRef = useRef(0);
  const runDetailSeqRef = useRef(0);
  const mutationSeqRef = useRef(0);
  const inFlightMutationsRef = useRef(0);
  const lastResumeSyncAtRef = useRef(0);
  const activeRunIdRef = useRef<string | null>(null);
  activeRunIdRef.current = activeRunId;
  const activeProfileIdRef = useRef<string | null>(null);
  activeProfileIdRef.current = activeProfileId;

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

  const resetHostWorkspaceState = useCallback(() => {
    workspaceSeqRef.current += 1;
    runDetailSeqRef.current += 1;
    setRuns([]);
    setActiveRunId(null);
    setActiveRun(null);
    setAutopilot(null);
    setWalkthrough(null);
    setWalkthroughProgressByRun({});
    setArchify(null);
    setDiffTarget(null);
    setTriageModuleFilter(null);
    setLiveConnected(false);
  }, []);

  const handleUnauthorizedProfile = useCallback(
    (profileId: string | null) => {
      if (profileId) {
        setProfiles((prev) => {
          const next = prev.map((p) => (p.id === profileId ? { ...p, revoked: true } : p));
          saveHostProfiles(next);
          return next;
        });
      }
      resetHostWorkspaceState();
      setPendingQrPayload(null);
      notify('error', 'Phiên thiết bị đã bị thu hồi — hãy quét lại mã QR trên Desktop.');
      setForcePairingView(true);
    },
    [notify, resetHostWorkspaceState]
  );

  const handleMissingActiveRun = useCallback(
    (missingRunId: string, remainingRuns?: ReviewRun[]) => {
      setRuns((prev) => {
        const nextList = remainingRuns
          ? remainingRuns.filter((r) => r.id !== missingRunId)
          : prev.filter((r) => r.id !== missingRunId);
        const fallbackId = nextList[0]?.id ?? null;
        if (activeRunIdRef.current === missingRunId) {
          setActiveRun(null);
          setWalkthrough(null);
          setArchify(null);
          setDiffTarget(null);
          setTriageModuleFilter(null);
          setActiveRunId(fallbackId);
        }
        return nextList;
      });
      notify('info', 'Phiên Review hiện tại đã bị xóa trên máy chủ Desktop.');
    },
    [notify]
  );

  const syncRunDetailIntoList = useCallback((detail: ReviewRun) => {
    setRuns((prev) =>
      prev.map((r) =>
        r.id === detail.id
          ? {
              ...r,
              status: detail.status,
              summary: detail.summary,
              ...(detail.compilerCheck ? { compilerCheck: detail.compilerCheck } : {})
            }
          : r
      )
    );
  }, []);

  const loadWorkspace = useCallback(async () => {
    if (!client) return;
    const seq = ++workspaceSeqRef.current;
    const targetProfileId = client.getProfile().id;
    setLoadingRuns(true);
    try {
      const [runsList, apStatus] = await Promise.all([
        client.listRuns(),
        client.getAutopilotStatus().catch(() => null)
      ]);
      if (seq !== workspaceSeqRef.current) return;
      setRuns(runsList);
      setAutopilot(apStatus);

      const currentId = activeRunIdRef.current;
      if (runsList.length > 0 && !currentId) {
        setActiveRunId(runsList[0].id);
      } else if (currentId) {
        const stillInList = runsList.some((r) => r.id === currentId);
        if (!stillInList) {
          handleMissingActiveRun(currentId, runsList);
        } else {
          const detailSeq = ++runDetailSeqRef.current;
          void client
            .getRun(currentId)
            .then((detail) => {
              if (seq !== workspaceSeqRef.current || detailSeq !== runDetailSeqRef.current) return;
              if (activeRunIdRef.current === currentId) {
                setActiveRun(detail);
                syncRunDetailIntoList(detail);
              }
            })
            .catch((err: unknown) => {
              if (seq !== workspaceSeqRef.current) return;
              const status = (err as { status?: number })?.status;
              if (status === 404) {
                handleMissingActiveRun(currentId, runsList);
              }
            });
        }
      }
    } catch (err) {
      if (seq !== workspaceSeqRef.current) return;
      const status = (err as { status?: number })?.status;
      if (status === 401) {
        handleUnauthorizedProfile(targetProfileId);
      } else {
        notify('error', err instanceof Error ? err.message : 'Không kết nối được tới máy chủ.');
      }
    } finally {
      if (seq === workspaceSeqRef.current) {
        setLoadingRuns(false);
      }
    }
  }, [client, notify, handleUnauthorizedProfile, handleMissingActiveRun, syncRunDetailIntoList]);

  useEffect(() => {
    if (client && !forcePairingView) {
      void loadWorkspace();
    }
  }, [client, forcePairingView, loadWorkspace]);

  // 2-Way Realtime Sync SSE (Desktop -> Mobile) with disconnect, 401 & reconnect resync
  useEffect(() => {
    if (!client || forcePairingView) {
      setLiveConnected(false);
      return;
    }
    let active = true;
    let wasDisconnected = false;
    let syncDebounceTimer: number | null = null;
    const subscribedHostId = client.getProfile().id;

    const refetchActiveRunSafe = (targetRunId: string) => {
      const startMutSeq = mutationSeqRef.current;
      const reqSeq = ++runDetailSeqRef.current;
      const wsSeq = workspaceSeqRef.current;
      void client
        .getRun(targetRunId)
        .then((detail) => {
          if (!active || wsSeq !== workspaceSeqRef.current) return;
          if (reqSeq !== runDetailSeqRef.current) return;
          // Ignore stale self-echo if a newer local triage mutation happened while fetching
          if (mutationSeqRef.current !== startMutSeq || inFlightMutationsRef.current > 0) return;
          if (activeRunIdRef.current === targetRunId) {
            setActiveRun(detail);
            syncRunDetailIntoList(detail);
          }
        })
        .catch((err: unknown) => {
          if (!active || wsSeq !== workspaceSeqRef.current) return;
          const status = (err as { status?: number })?.status;
          if (status === 404 && activeRunIdRef.current === targetRunId) {
            handleMissingActiveRun(targetRunId);
          }
        });
    };

    const unsub = client.subscribeMobileSync(
      (ev) => {
        if (!active) return;
        if (ev.type === 'connected') {
          setLiveConnected(true);
          if (wasDisconnected) {
            wasDisconnected = false;
            void loadWorkspace();
          }
        } else if (ev.type === 'run_deleted') {
          if (ev.runId === activeRunIdRef.current) {
            handleMissingActiveRun(ev.runId);
          } else {
            setRuns((prev) => prev.filter((r) => r.id !== ev.runId));
          }
        } else if (ev.type === 'runs_changed') {
          const wsSeq = workspaceSeqRef.current;
          void client
            .listRuns()
            .then((list) => {
              if (!active || wsSeq !== workspaceSeqRef.current) return;
              const currentId = activeRunIdRef.current;
              if (currentId && !list.some((r) => r.id === currentId)) {
                handleMissingActiveRun(currentId, list);
                return;
              }
              setRuns(list);
              if (!currentId && list.length > 0) {
                setActiveRunId(list[0].id);
              }
            })
            .catch(() => {});
          if (ev.runId && ev.runId === activeRunIdRef.current) {
            refetchActiveRunSafe(ev.runId);
          }
        } else if (ev.type === 'finding_updated' || ev.type === 'finding_deleted') {
          if (ev.runId === activeRunIdRef.current) {
            if (syncDebounceTimer !== null) {
              window.clearTimeout(syncDebounceTimer);
            }
            const delayMs = inFlightMutationsRef.current > 0 ? 220 : 60;
            syncDebounceTimer = window.setTimeout(() => {
              syncDebounceTimer = null;
              if (!active || activeRunIdRef.current !== ev.runId) return;
              refetchActiveRunSafe(ev.runId);
            }, delayMs);
          }
        } else if (ev.type === 'autopilot_updated') {
          const wsSeq = workspaceSeqRef.current;
          void client
            .getAutopilotStatus()
            .then((ap) => {
              if (active && wsSeq === workspaceSeqRef.current) setAutopilot(ap);
            })
            .catch(() => {});
        }
      },
      {
        onDisconnect: () => {
          if (!active) return;
          wasDisconnected = true;
          setLiveConnected(false);
        },
        onUnauthorized: () => {
          if (!active) return;
          if (activeProfileIdRef.current === subscribedHostId) {
            handleUnauthorizedProfile(subscribedHostId);
          }
        },
        onForegroundResume: () => {
          if (!active) return;
          const now = Date.now();
          if (now - lastResumeSyncAtRef.current < 3000) return;
          lastResumeSyncAtRef.current = now;
          void loadWorkspace();
        }
      }
    );

    return () => {
      active = false;
      if (syncDebounceTimer !== null) {
        window.clearTimeout(syncDebounceTimer);
        syncDebounceTimer = null;
      }
      setLiveConnected(false);
      unsub();
    };
  }, [
    client,
    forcePairingView,
    loadWorkspace,
    handleUnauthorizedProfile,
    handleMissingActiveRun,
    syncRunDetailIntoList
  ]);

  // Load full run details whenever activeRunId changes
  useEffect(() => {
    if (!activeRunId) {
      setActiveRun(null);
      setWalkthrough(null);
      setArchify(null);
      setDiffTarget(null);
      setTriageModuleFilter(null);
      return;
    }
    if (!client || forcePairingView) return;
    let cancelled = false;
    const reqSeq = ++runDetailSeqRef.current;
    const wsSeq = workspaceSeqRef.current;
    // Clear previous run immediately so UI never flashes stale findings/title
    setActiveRun((cur) => (cur?.id === activeRunId ? cur : null));
    setWalkthrough(null);
    setArchify(null);
    setDiffTarget(null);
    setTriageModuleFilter(null);
    void client
      .getRun(activeRunId)
      .then((detail) => {
        if (!cancelled && reqSeq === runDetailSeqRef.current && wsSeq === workspaceSeqRef.current) {
          setActiveRun(detail);
          syncRunDetailIntoList(detail);
        }
      })
      .catch((err: unknown) => {
        if (cancelled || reqSeq !== runDetailSeqRef.current || wsSeq !== workspaceSeqRef.current) {
          return;
        }
        const status = (err as { status?: number })?.status;
        if (status === 404) {
          handleMissingActiveRun(activeRunId);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [client, activeRunId, forcePairingView, syncRunDetailIntoList, handleMissingActiveRun]);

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
    const cleanProfile: CompanionHostProfile = { ...profile, revoked: false };
    setProfiles((prev) => {
      const next = [cleanProfile, ...prev.filter((p) => p.hostUrl !== cleanProfile.hostUrl)];
      saveHostProfiles(next);
      return next;
    });
    setPendingQrPayload(null);
    resetHostWorkspaceState();
    setActiveProfileId(cleanProfile.id);
    saveActiveHostId(cleanProfile.id);
    setForcePairingView(false);
    notify('success', `Đã kết nối với ${cleanProfile.hostName}!`);
  };

  const handleSelectProfile = (profile: CompanionHostProfile) => {
    triggerHaptic('selection');
    setPendingQrPayload(null);
    resetHostWorkspaceState();
    setActiveProfileId(profile.id);
    saveActiveHostId(profile.id);
    setForcePairingView(false);
    setSettingsOpen(false);
  };

  const handleRemoveProfile = (id: string) => {
    setProfiles((prev) => {
      const next = prev.filter((p) => p.id !== id);
      saveHostProfiles(next);
      return next;
    });
    if (activeProfileId === id) {
      resetHostWorkspaceState();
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
    const targetRunId = activeRun.id;
    inFlightMutationsRef.current += 1;
    mutationSeqRef.current += 1;
    try {
      const updated = await client.updateFinding(targetRunId, findingId, patch);
      mutationSeqRef.current += 1;
      setActiveRun((prev) =>
        prev && prev.id === targetRunId
          ? {
              ...prev,
              findings: prev.findings.map((f) => (f.id === findingId ? { ...f, ...updated } : f))
            }
          : prev
      );
    } finally {
      inFlightMutationsRef.current = Math.max(0, inFlightMutationsRef.current - 1);
    }
  };

  const handleBatchUpdated = useCallback((findings: Finding[], summary: ReviewRunSummary) => {
    mutationSeqRef.current += 1;
    const currentId = activeRunIdRef.current;
    setActiveRun((prev) => (prev ? { ...prev, findings, summary } : prev));
    if (currentId) {
      setRuns((prev) => prev.map((r) => (r.id === currentId ? { ...r, summary } : r)));
    }
  }, []);

  const handleFindingCreated = useCallback((finding: Finding, summary: ReviewRunSummary) => {
    mutationSeqRef.current += 1;
    const currentId = activeRunIdRef.current;
    setActiveRun((prev) =>
      prev ? { ...prev, findings: [finding, ...prev.findings], summary } : prev
    );
    if (currentId) {
      setRuns((prev) => prev.map((r) => (r.id === currentId ? { ...r, summary } : r)));
    }
  }, []);

  const handleCrossExamRunUpdated = useCallback((updatedRun: ReviewRun) => {
    setActiveRun((prev) => {
      if (!prev || prev.id !== updatedRun.id) return prev;
      // Merge Cross-Exam report/metadata safely without overwriting newer local triage decisions or manual findings
      const prevById = new Map(prev.findings.map((f) => [f.id, f]));
      const mergedFindings = updatedRun.findings.map((uf) => {
        const existing = prevById.get(uf.id);
        if (!existing) return uf;
        const keepDecision = existing.decision !== 'pending' && existing.decision !== uf.decision;
        const keepEdited =
          Boolean(existing.editedMessage) && existing.editedMessage !== uf.editedMessage;
        if (keepDecision || keepEdited) {
          return {
            ...uf,
            decision: keepDecision ? existing.decision : uf.decision,
            editedMessage: keepEdited ? existing.editedMessage : uf.editedMessage
          };
        }
        return uf;
      });
      const updatedIds = new Set(updatedRun.findings.map((f) => f.id));
      const extraLocalFindings = prev.findings.filter((f) => !updatedIds.has(f.id));
      return {
        ...updatedRun,
        findings: [...extraLocalFindings, ...mergedFindings],
        summary: prev.summary
      };
    });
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

  // Touch Pull-to-Refresh handlers on <main> (zero intermediate React state churn)
  const resetPullIndicator = useCallback((immediate = false) => {
    pullStartYRef.current = null;
    pullThresholdHapticRef.current = false;
    if (pullReadyRef.current) {
      pullReadyRef.current = false;
      setPullReady(false);
    }
    if (immediate) {
      pullY.stop();
      pullY.set(0);
      if (pullVisibleRef.current) {
        pullVisibleRef.current = false;
        setPullVisible(false);
      }
      return;
    }
    animate(pullY, 0, {
      duration: 0.22,
      ease: EASE_OUT_EXPO,
      onComplete: () => {
        if (pullStartYRef.current === null && pullVisibleRef.current) {
          pullVisibleRef.current = false;
          setPullVisible(false);
        }
      }
    });
  }, [pullY]);

  const handleTouchStart = (e: React.TouchEvent<HTMLElement>) => {
    if (activeTab === 'architecture') return;
    const el = mainRef.current;
    if (!el || el.scrollTop > 0) {
      pullStartYRef.current = null;
      return;
    }
    pullY.stop();
    pullStartYRef.current = e.touches[0]?.clientY ?? null;
    pullThresholdHapticRef.current = false;
  };

  const handleTouchMove = (e: React.TouchEvent<HTMLElement>) => {
    if (pullStartYRef.current === null) return;
    const el = mainRef.current;
    if (!el || el.scrollTop > 0) {
      resetPullIndicator(true);
      return;
    }
    const dy = (e.touches[0]?.clientY ?? 0) - pullStartYRef.current;
    if (dy <= 0) {
      pullY.set(0);
      if (pullVisibleRef.current) {
        pullVisibleRef.current = false;
        setPullVisible(false);
      }
      if (pullReadyRef.current) {
        pullReadyRef.current = false;
        setPullReady(false);
      }
      return;
    }
    const damped = Math.min(84, dy * 0.45);
    pullY.set(damped);

    const nextVisible = damped > 6;
    if (nextVisible !== pullVisibleRef.current) {
      pullVisibleRef.current = nextVisible;
      setPullVisible(nextVisible);
    }

    const nextReady = damped >= 58;
    if (nextReady !== pullReadyRef.current) {
      pullReadyRef.current = nextReady;
      setPullReady(nextReady);
    }

    if (nextReady && !pullThresholdHapticRef.current) {
      pullThresholdHapticRef.current = true;
      triggerHaptic('selection');
    }
  };

  const handleTouchEnd = () => {
    if (pullStartYRef.current === null) return;
    const shouldRefresh = pullY.get() >= 58;
    resetPullIndicator(false);
    if (shouldRefresh && !loadingRuns) {
      triggerHaptic('medium');
      void loadWorkspace();
    }
  };

  const showPairing = !activeProfile || forcePairingView;

  // Idle-prefetch secondary review tabs once workspace & activeRun are ready so tab switching feels instant
  useEffect(() => {
    if (showPairing || !activeRun?.id) return;
    let cancelled = false;
    const runPrefetch = () => {
      if (cancelled) return;
      void walkthroughTabLazy.preload();
      void filesDiffTabLazy.preload();
      void triageTabLazy.preload();
      void architectureTabLazy.preload();
    };
    const w = window as unknown as {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
      cancelIdleCallback?: (id: number) => void;
    };
    if (typeof w.requestIdleCallback === 'function') {
      const id = w.requestIdleCallback(runPrefetch, { timeout: 1500 });
      return () => {
        cancelled = true;
        w.cancelIdleCallback?.(id);
      };
    }
    const timer = window.setTimeout(runPrefetch, 600);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [showPairing, activeRun?.id]);

  const changedFileCount = useMemo(() => {
    if (!activeRun) return undefined;
    const seen = new Set<string>();
    for (const u of activeRun.units) {
      for (const f of u.files) {
        seen.add(f.path.replace(/\\/g, '/').replace(/^\.\//, ''));
      }
    }
    return seen.size;
  }, [activeRun]);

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
            <Suspense fallback={<TabLoadingFallback />}>
              <PairingView
                profiles={profiles}
                initialHostUrl={pendingQrPayload?.hostUrl}
                initialNonce={pendingQrPayload?.nonce}
                initialCode={pendingQrPayload?.code}
                onConsumeInitialQr={() => setPendingQrPayload(null)}
                onPaired={handlePaired}
                onSelectProfile={handleSelectProfile}
                onRemoveProfile={handleRemoveProfile}
              />
            </Suspense>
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
                    setSettingsMounted(true);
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
                      setSettingsMounted(true);
                      setSettingsOpen(true);
                    }}
                    aria-label="Cài đặt & Hạn mức AI"
                    className="rounded-lg p-2 text-[var(--text-secondary)]"
                  >
                    <Settings className="h-4 w-4" />
                  </motion.button>
                </div>
              </header>

              {/* Pull-to-Refresh Elastic Indicator (GPU-driven MotionValue) */}
              {pullVisible && (
                <motion.div
                  style={{ height: pullY, opacity: pullOpacity }}
                  className="flex shrink-0 items-center justify-center overflow-hidden"
                >
                  <motion.div
                    style={{ scale: pullScale }}
                    className="inline-flex items-center gap-1.5 rounded-full bg-[var(--bg-surface)] px-3 py-1 text-[11px] font-semibold text-[var(--text-secondary)] shadow-[var(--shadow-card)]"
                  >
                    <motion.span
                      className="inline-flex items-center justify-center"
                      style={pullReady ? undefined : { rotate: pullRotate }}
                    >
                      <RefreshCw
                        className={`h-3 w-3 text-violet-500 ${pullReady ? 'animate-spin' : ''}`}
                      />
                    </motion.span>
                    <span>{pullReady ? 'Thả để đồng bộ' : 'Kéo xuống để làm mới'}</span>
                  </motion.div>
                </motion.div>
              )}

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
                    <Suspense fallback={<TabLoadingFallback />}>
                      <WalkthroughTab
                        run={activeRun}
                        bundle={walkthrough}
                        loading={loadingWalkthrough}
                        client={client}
                        permissionMode={activeProfile.permissionMode}
                        progress={
                          activeRun
                            ? walkthroughProgressByRun[activeRun.id] ?? {
                                subView: 'story',
                                chapterIndex: 0,
                                checkedQa: {}
                              }
                            : undefined
                        }
                        onProgressChange={
                          activeRun
                            ? (next) =>
                                setWalkthroughProgressByRun((prev) => ({
                                  ...prev,
                                  [activeRun.id]: next
                                }))
                            : undefined
                        }
                        onJumpToTriage={() => setActiveTab('triage')}
                        onOpenFileInDiff={handleOpenFileInDiff}
                        onRunUpdated={handleCrossExamRunUpdated}
                        onNotify={notify}
                      />
                    </Suspense>
                  )}

                  {activeTab === 'diff' && (
                    <Suspense fallback={<TabLoadingFallback />}>
                      <FilesDiffTab
                        run={activeRun}
                        client={client}
                        initialFilePath={diffTarget?.filePath ?? null}
                        initialLine={diffTarget?.line ?? null}
                        onConsumeDiffTarget={() => setDiffTarget(null)}
                        onFindingCreated={handleFindingCreated}
                        onNotify={notify}
                      />
                    </Suspense>
                  )}

                  {activeTab === 'triage' && (
                    <Suspense fallback={<TabLoadingFallback />}>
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
                    </Suspense>
                  )}

                  {activeTab === 'architecture' && (
                    <Suspense fallback={<TabLoadingFallback />}>
                      <ArchitectureTab
                        run={activeRun}
                        bundle={archify}
                        loading={loadingArchify}
                        onFilterTriageByNode={handleFilterTriageByNode}
                        onOpenFileInDiff={(filePath) => handleOpenFileInDiff(filePath)}
                        onNotify={notify}
                      />
                    </Suspense>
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

            {/* Settings, Live Ping & AI Budget Sheet (lazy-mounted on first open) */}
            {(settingsMounted || settingsOpen) && (
              <Suspense fallback={null}>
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
                    setPendingQrPayload(null);
                    setSettingsOpen(false);
                    setForcePairingView(true);
                  }}
                />
              </Suspense>
            )}

            {/* Floating Spring Toast (above all bottom sheets) */}
            <AnimatePresence>
              {toast && (
                <motion.div
                  key={toast.text}
                  initial={{ opacity: 0, y: 24, scale: 0.92 }}
                  animate={{ opacity: 1, y: 0, scale: 1 }}
                  exit={{ opacity: 0, y: 14, scale: 0.94 }}
                  transition={SPRING_BOUNCY}
                  className="pointer-events-none fixed inset-x-4 bottom-24 z-[70] flex justify-center md:bottom-6"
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
