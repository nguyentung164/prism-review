import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  CheckSquare,
  Inbox,
  LogOut,
  Moon,
  Network,
  Sparkles,
  Sun,
  Wifi
} from 'lucide-react';
import type {
  ArchifyDiagramBundle,
  AutopilotStatusResponse,
  FindingDecision,
  PrWalkthroughBundle,
  ReviewRun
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
import { InboxTab } from './components/InboxTab';
import { PairingView } from './components/PairingView';
import { TriageTab } from './components/TriageTab';
import { WalkthroughTab } from './components/WalkthroughTab';

type CompanionTab = 'inbox' | 'walkthrough' | 'triage' | 'architecture';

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
  const [activeTab, setActiveTab] = useState<CompanionTab>('inbox');

  const [runs, setRuns] = useState<ReviewRun[]>([]);
  const [activeRunId, setActiveRunId] = useState<string | null>(null);
  const [activeRun, setActiveRun] = useState<ReviewRun | null>(null);
  const [autopilot, setAutopilot] = useState<AutopilotStatusResponse | null>(null);
  const [walkthrough, setWalkthrough] = useState<PrWalkthroughBundle | null>(null);
  const [archify, setArchify] = useState<ArchifyDiagramBundle | null>(null);

  const [loadingRuns, setLoadingRuns] = useState(false);
  const [pollingAutopilot, setPollingAutopilot] = useState(false);
  const [loadingWalkthrough, setLoadingWalkthrough] = useState(false);
  const [loadingArchify, setLoadingArchify] = useState(false);
  const [toast, setToast] = useState<{ kind: 'success' | 'error' | 'info'; text: string } | null>(
    null
  );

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
    const html = document.documentElement;
    html.classList.toggle('dark', theme === 'dark');
    html.classList.toggle('light', theme === 'light');
    html.dataset.theme = theme;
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
      if (runsList.length > 0 && !activeRunId) {
        setActiveRunId(runsList[0].id);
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
  }, [client, activeRunId, notify]);

  useEffect(() => {
    if (client && !forcePairingView) {
      void loadWorkspace();
    }
  }, [client, forcePairingView, loadWorkspace]);

  // Load full run details whenever activeRunId changes
  useEffect(() => {
    if (!client || !activeRunId || forcePairingView) return;
    let cancelled = false;
    setWalkthrough(null);
    setArchify(null);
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
    setActiveProfileId(profile.id);
    saveActiveHostId(profile.id);
    setForcePairingView(false);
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
      notify(
        'success',
        res.newEvents.length > 0
          ? `Phát hiện ${res.newEvents.length} sự kiện PR mới!`
          : 'Không có PR mới nào.'
      );
      await loadWorkspace();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Không thể quét Autopilot');
    } finally {
      setPollingAutopilot(false);
    }
  };

  const handleUpdateDecision = async (findingId: string, decision: FindingDecision) => {
    if (!client || !activeRun) return;
    const updated = await client.updateFinding(activeRun.id, findingId, { decision });
    setActiveRun((prev) =>
      prev
        ? {
            ...prev,
            findings: prev.findings.map((f) => (f.id === findingId ? updated : f))
          }
        : prev
    );
  };

  if (!activeProfile || forcePairingView) {
    return (
      <PairingView
        profiles={profiles}
        initialHostUrl={initialQrPayload?.hostUrl}
        initialNonce={initialQrPayload?.nonce}
        initialCode={initialQrPayload?.code}
        onPaired={handlePaired}
        onSelectProfile={handleSelectProfile}
        onRemoveProfile={handleRemoveProfile}
      />
    );
  }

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
        id: 'triage',
        label: 'Triage',
        icon: <CheckSquare className="h-5 w-5" />,
        badge: activeRun
          ? activeRun.findings.filter(
              (f) => !f.shadow && f.decision === 'pending' && (f.severity === 'critical' || f.severity === 'high')
            ).length || undefined
          : undefined
      },
      { id: 'architecture', label: 'Sơ đồ', icon: <Network className="h-5 w-5" /> }
    ];

  return (
    <div className="flex h-full w-full flex-col bg-[var(--bg-canvas)] text-[var(--text-primary)] md:flex-row">
      {/* iPad / Tablet Left Rail */}
      <aside className="safe-top hidden w-20 shrink-0 flex-col items-center justify-between border-r border-[var(--border-subtle)] bg-[var(--bg-surface)] py-4 md:flex">
        <div className="flex flex-col items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-gradient-to-br from-violet-500 to-cyan-400 font-bold text-white shadow">
            P
          </div>
          <nav className="mt-2 flex flex-col gap-1.5">
            {navItems.map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => setActiveTab(item.id)}
                className={`relative flex h-14 w-14 flex-col items-center justify-center gap-1 rounded-xl text-[10px] font-semibold transition-colors ${
                  activeTab === item.id
                    ? 'bg-violet-500/16 text-violet-600 dark:text-violet-300'
                    : 'text-[var(--text-muted)] hover:bg-[var(--bg-hover)]'
                }`}
              >
                {item.icon}
                <span>{item.label}</span>
                {item.badge && (
                  <span className="absolute right-1.5 top-1.5 rounded-full bg-rose-500 px-1.5 text-[9px] font-bold text-white">
                    {item.badge}
                  </span>
                )}
              </button>
            ))}
          </nav>
        </div>

        <div className="flex flex-col items-center gap-2">
          <button
            type="button"
            onClick={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
            aria-label="Đổi giao diện"
            className="flex h-10 w-10 items-center justify-center rounded-xl text-[var(--text-muted)] hover:bg-[var(--bg-hover)]"
          >
            {theme === 'dark' ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
          </button>
          <button
            type="button"
            onClick={() => setForcePairingView(true)}
            aria-label="Đổi máy chủ"
            className="flex h-10 w-10 items-center justify-center rounded-xl text-[var(--text-muted)] hover:bg-[var(--bg-hover)]"
          >
            <LogOut className="h-4 w-4" />
          </button>
        </div>
      </aside>

      {/* Main Column */}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        {/* Top Mobile Header */}
        <header className="safe-top flex shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)]/95 px-4 py-2.5 backdrop-blur">
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <Wifi className="h-3.5 w-3.5 shrink-0 text-emerald-500" />
              <span className="truncate text-xs font-bold text-[var(--text-primary)]">
                {activeRun ? activeRun.pr.title : activeProfile.hostName}
              </span>
            </div>
            <div className="truncate font-mono text-[10.5px] text-[var(--text-muted)]">
              {activeProfile.hostName} ·{' '}
              {activeProfile.permissionMode === 'triage-only' ? 'Triage-Only' : 'Full'}
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-1 md:hidden">
            <button
              type="button"
              onClick={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
              aria-label="Đổi giao diện"
              className="rounded-lg p-2 text-[var(--text-secondary)]"
            >
              {theme === 'dark' ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
            </button>
            <button
              type="button"
              onClick={() => setForcePairingView(true)}
              aria-label="Đổi máy chủ"
              className="rounded-lg p-2 text-[var(--text-secondary)]"
            >
              <LogOut className="h-4 w-4" />
            </button>
          </div>
        </header>

        {/* Scrollable Content Stage */}
        <main className="min-h-0 flex-1 overflow-y-auto">
          {activeTab === 'inbox' && (
            <InboxTab
              runs={runs}
              activeRunId={activeRunId}
              autopilot={autopilot}
              loading={loadingRuns}
              polling={pollingAutopilot}
              onRefresh={() => void loadWorkspace()}
              onPollAutopilot={() => void handlePollAutopilot()}
              onSelectRun={(id) => {
                setActiveRunId(id);
                setActiveTab('walkthrough');
              }}
            />
          )}

          {activeTab === 'walkthrough' && (
            <WalkthroughTab
              run={activeRun}
              bundle={walkthrough}
              loading={loadingWalkthrough}
              onJumpToTriage={() => setActiveTab('triage')}
            />
          )}

          {activeTab === 'triage' && (
            <TriageTab
              run={activeRun}
              client={client}
              onUpdateDecision={handleUpdateDecision}
              onNotify={notify}
            />
          )}

          {activeTab === 'architecture' && (
            <ArchitectureTab run={activeRun} bundle={archify} loading={loadingArchify} />
          )}
        </main>

        {/* Bottom Tab Bar on Phones (< md) */}
        <nav className="safe-bottom grid shrink-0 grid-cols-4 border-t border-[var(--border-subtle)] bg-[var(--bg-surface)]/95 px-2 pt-1.5 backdrop-blur md:hidden">
          {navItems.map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => setActiveTab(item.id)}
              className={`relative flex flex-col items-center justify-center gap-0.5 rounded-xl py-1.5 text-[10.5px] font-semibold ${
                activeTab === item.id
                  ? 'text-violet-600 dark:text-violet-300'
                  : 'text-[var(--text-muted)]'
              }`}
            >
              {item.icon}
              <span>{item.label}</span>
              {item.badge && (
                <span className="absolute right-3 top-0.5 rounded-full bg-rose-500 px-1.5 text-[9px] font-bold text-white">
                  {item.badge}
                </span>
              )}
            </button>
          ))}
        </nav>
      </div>

      {/* Floating Toast */}
      {toast && (
        <div className="pointer-events-none fixed inset-x-4 bottom-20 z-50 flex justify-center md:bottom-6">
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
        </div>
      )}
    </div>
  );
};
