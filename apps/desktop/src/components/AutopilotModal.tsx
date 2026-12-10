import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Bell,
  BellRing,
  Check,
  CheckCheck,
  Clock,
  FolderGit2,
  FolderOpen,
  GitCommitHorizontal,
  GitPullRequest,
  Info,
  Loader2,
  Plus,
  Radio,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  Trash2,
  X,
  Zap
} from 'lucide-react';
import type {
  AutopilotConfig,
  AutopilotEvent,
  AutopilotWatchedRepo
} from '@prism/shared';
import {
  apiClient,
  isTauri,
  pickDirectoryNative,
  type AutopilotStatusWithError
} from '../api/client';
import { formatRelativeTime, healthScoreColor } from '../utils/format';

export interface AutopilotModalProps {
  isOpen: boolean;
  status: AutopilotStatusWithError | null;
  loading: boolean;
  polling: boolean;
  currentRepoPath?: string;
  onClose: () => void;
  onStatusChange?: (status: AutopilotStatusWithError) => void;
  onUpdateConfig: (patch: Partial<AutopilotConfig>) => Promise<void> | void;
  onAddRepo: (repoPath: string) => Promise<boolean | void> | boolean | void;
  onRemoveRepo: (repoPath: string) => Promise<void> | void;
  onPollNow: () => Promise<void> | void;
  onMarkAllRead: () => Promise<void> | void;
  onOpenRun: (runId: string) => void;
}

const POLL_INTERVAL_OPTIONS: Array<{ seconds: number; label: string }> = [
  { seconds: 60, label: '1 phút' },
  { seconds: 180, label: '3 phút' },
  { seconds: 300, label: '5 phút' },
  { seconds: 900, label: '15 phút' }
];

const NOTIFICATION_TOGGLES: Array<{
  key: 'notifyOnNewPr' | 'notifyOnBrokenBuild' | 'notifyOnLocalCommit';
  label: string;
  description: string;
}> = [
  {
    key: 'notifyOnNewPr',
    label: 'PR GitHub mới',
    description: 'Quét sẵn 0đ AST & báo ngay khi có PR mới cần bạn review'
  },
  {
    key: 'notifyOnBrokenBuild',
    label: 'Vỡ build tsc ngoài PR',
    description: 'Cảnh báo tức thì khi phát hiện caller bên ngoài bị lỗi biên dịch'
  },
  {
    key: 'notifyOnLocalCommit',
    label: 'Commit nhánh local',
    description: 'Quét ngầm tự động mỗi khi HEAD của repo thay đổi'
  }
];

function normalizePathKey(p: string): string {
  return p.trim().replace(/\\/g, '/').replace(/\/+$/, '');
}

function formatShortTime(iso?: string): string {
  if (!iso) return '—';
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return '—';
  return new Date(ts).toLocaleTimeString('vi-VN', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit'
  });
}

function getEventMeta(kind: AutopilotEvent['kind']): {
  label: string;
  badgeClass: string;
  iconBg: string;
  Icon: React.ComponentType<{ className?: string }>;
} {
  switch (kind) {
    case 'broken-build-alert':
      return {
        label: 'Vỡ build',
        badgeClass: 'bg-rose-500/15 text-rose-700 dark:text-rose-300',
        iconBg: 'bg-rose-500/14 text-rose-700 dark:text-rose-300',
        Icon: AlertTriangle
      };
    case 'selector-broken-alert':
      return {
        label: 'Selector vỡ',
        badgeClass: 'bg-amber-500/15 text-amber-700 dark:text-amber-300',
        iconBg: 'bg-amber-500/14 text-amber-700 dark:text-amber-300',
        Icon: ShieldAlert
      };
    case 'new-pr-prescanned':
      return {
        label: 'PR quét sẵn',
        badgeClass: 'bg-violet-500/15 text-violet-700 dark:text-violet-300',
        iconBg: 'bg-violet-500/14 text-violet-700 dark:text-violet-300',
        Icon: GitPullRequest
      };
    case 'local-commit-prescanned':
      return {
        label: 'Commit mới',
        badgeClass: 'bg-sky-500/15 text-sky-700 dark:text-sky-300',
        iconBg: 'bg-sky-500/14 text-sky-700 dark:text-sky-300',
        Icon: GitCommitHorizontal
      };
    default:
      return {
        label: 'Thông tin',
        badgeClass: 'bg-slate-500/15 text-slate-700 dark:text-slate-300',
        iconBg: 'bg-slate-500/14 text-slate-700 dark:text-slate-300',
        Icon: Info
      };
  }
}

export const AutopilotModal: React.FC<AutopilotModalProps> = ({
  isOpen,
  status,
  loading,
  polling,
  currentRepoPath,
  onClose,
  onStatusChange,
  onUpdateConfig,
  onAddRepo,
  onRemoveRepo,
  onPollNow,
  onMarkAllRead,
  onOpenRun
}) => {
  const [liveStatus, setLiveStatus] = useState<AutopilotStatusWithError | null>(status);
  const [manualRepoInput, setManualRepoInput] = useState('');
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [browseHint, setBrowseHint] = useState<string | null>(null);
  const manualInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setLiveStatus(status);
  }, [status]);

  useEffect(() => {
    if (!isOpen) setBrowseHint(null);
  }, [isOpen]);

  // Periodically refresh Autopilot status every 10s while modal is open so lastError & feed stay live
  useEffect(() => {
    if (!isOpen) return;
    let cancelled = false;
    let inFlight = false;

    const refresh = async () => {
      if (inFlight || cancelled) return;
      inFlight = true;
      try {
        const fresh = await apiClient.getAutopilotStatus();
        if (!cancelled) {
          setLiveStatus(fresh);
          onStatusChange?.(fresh);
        }
      } catch {
        // Ignore transient background poll errors while open
      } finally {
        inFlight = false;
      }
    };

    const timer = window.setInterval(() => {
      void refresh();
    }, 10_000);

    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [isOpen, onStatusChange]);

  // Layered Escape handling: close modal cleanly in capture phase so parent handlers never double-fire
  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      onClose();
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [isOpen, onClose]);

  const effectiveStatus = liveStatus ?? status;
  const config = effectiveStatus?.config;
  const repos = config?.repos ?? [];
  const events = effectiveStatus?.events ?? [];
  const unreadCount = effectiveStatus?.unreadCount ?? 0;
  const lastError = effectiveStatus?.lastError?.trim() || '';

  const isCurrentRepoWatched = useMemo(() => {
    if (!currentRepoPath?.trim()) return false;
    const target = normalizePathKey(currentRepoPath);
    return repos.some((r) => normalizePathKey(r.repoPath) === target);
  }, [currentRepoPath, repos]);

  if (!isOpen) return null;

  const runAction = async (key: string, fn: () => Promise<unknown> | unknown) => {
    setBusyAction(key);
    try {
      await fn();
    } finally {
      setBusyAction(null);
    }
  };

  const handleToggleRepoFlag = (
    repo: AutopilotWatchedRepo,
    field: 'enabled' | 'autoScanInboxPrs' | 'autoScanLocalCommits'
  ) => {
    if (!config) return;
    const nextRepos = config.repos.map((r) =>
      r.repoPath === repo.repoPath ? { ...r, [field]: !r[field] } : r
    );
    void runAction(`repo-${repo.repoPath}-${field}`, () => onUpdateConfig({ repos: nextRepos }));
  };

  const handleManualAddRepo = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = manualRepoInput.trim();
    if (!trimmed) return;
    setBrowseHint(null);
    await runAction('add-manual-repo', async () => {
      try {
        const ok = await onAddRepo(trimmed);
        if (ok !== false) {
          setManualRepoInput('');
        }
      } catch {
        // Keep manualRepoInput intact so user can edit and retry after validation failure
      }
    });
  };

  const handleBrowseFolder = async () => {
    setBrowseHint(null);
    const picked = await pickDirectoryNative();
    if (picked) {
      await runAction('pick-folder', async () => {
        try {
          const ok = await onAddRepo(picked);
          if (ok !== false) {
            setManualRepoInput('');
          }
        } catch {
          // Keep existing input on failure
        }
      });
      return;
    }
    if (!isTauri()) {
      setBrowseHint(
        'Đang chạy chế độ trình duyệt web — hãy dán đường dẫn thư mục repo vào ô bên cạnh rồi bấm Thêm (trên app macOS sẽ mở hộp thoại Finder).'
      );
      manualInputRef.current?.focus();
    }
  };

  const enabled = Boolean(config?.enabled);
  const running = Boolean(effectiveStatus?.running);
  const traySummary = effectiveStatus?.traySummary || 'PrismReview · Sẵn sàng';

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="autopilot-modal-title"
        className="prism-modal animate-fade-slide-up flex max-h-[88vh] w-full max-w-5xl flex-col overflow-hidden rounded-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex flex-wrap items-center justify-between gap-3 bg-[var(--bg-elevated)]/80 px-5 py-3.5">
          <div className="flex min-w-0 items-center gap-3">
            <div className="relative flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-violet-500/15 text-violet-700 dark:text-violet-300">
              <Radio className="h-4.5 w-4.5" />
              {running && (
                <span className="absolute -right-0.5 -top-0.5 flex h-2.5 w-2.5">
                  <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-75" />
                  <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-emerald-500" />
                </span>
              )}
            </div>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h2
                  id="autopilot-modal-title"
                  className="text-sm font-semibold text-[var(--text-primary)]"
                >
                  macOS Menu Bar Autopilot
                </h2>
                <span
                  className={`inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                    running
                      ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                      : 'bg-slate-500/15 text-slate-700 dark:text-slate-300'
                  }`}
                >
                  <span
                    className={`h-1.5 w-1.5 rounded-full ${
                      running ? 'bg-emerald-500' : 'bg-slate-400'
                    }`}
                  />
                  {running ? 'Đang chạy ngầm' : 'Đang tạm dừng'}
                </span>
                <span className="hidden rounded-md bg-[var(--bg-surface-2)] px-2 py-0.5 text-[10px] font-medium text-[var(--text-secondary)] sm:inline-block">
                  {traySummary}
                </span>
              </div>
              <p className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                Quét sẵn 0đ AST-only &amp; Repo DNA ngay trên thanh Menu Bar trước khi bạn mở ứng dụng.
              </p>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              onClick={() => void runAction('poll-now', onPollNow)}
              disabled={polling || loading || busyAction === 'poll-now'}
              className="prism-btn-glow inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-semibold"
              title="Quét ngay toàn bộ repo đang theo dõi (0đ AST)"
            >
              {polling || busyAction === 'poll-now' ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <RefreshCw className="h-3.5 w-3.5" />
              )}
              Quét ngay
            </button>
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg p-1.5 text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              aria-label="Đóng cài đặt Autopilot"
              title="Đóng (ESC)"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Last Poll Error Alert Banner */}
        {lastError && (
          <div
            role="alert"
            className="mx-5 mt-3 flex items-start justify-between gap-3 rounded-xl bg-amber-500/14 px-3.5 py-2.5 text-xs text-amber-900 dark:text-amber-200"
          >
            <div className="flex min-w-0 items-start gap-2">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-700 dark:text-amber-300" />
              <div className="min-w-0">
                <div className="font-semibold">Lỗi lần quét Autopilot gần nhất</div>
                <p className="mt-0.5 break-words text-[11px] leading-relaxed opacity-90">
                  {lastError}
                </p>
              </div>
            </div>
            <button
              type="button"
              disabled={polling || loading || busyAction === 'poll-now'}
              onClick={() => void runAction('poll-now', onPollNow)}
              className="shrink-0 rounded-lg bg-amber-500/20 px-2.5 py-1 text-[11px] font-semibold transition-colors hover:bg-amber-500/30 disabled:opacity-50"
            >
              Thử quét lại
            </button>
          </div>
        )}

        {/* Body */}
        <div className="grid flex-1 grid-cols-1 gap-4 overflow-y-auto p-5 lg:grid-cols-12">
          {/* Left Column: Controls & Watched Repos */}
          <div className="flex flex-col gap-4 lg:col-span-5">
            {/* Master Toggle Card */}
            <div className="prism-card rounded-2xl p-4">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
                    <Sparkles className="h-3.5 w-3.5 text-violet-600 dark:text-violet-400" />
                    Bật Menu Bar Autopilot (Quét nền 0đ)
                  </div>
                  <p className="mt-1 text-[11px] leading-relaxed text-[var(--text-secondary)]">
                    Tự kiểm tra PR GitHub mới &amp; commit local theo chu kỳ bằng AST + Repo DNA —{' '}
                    <span className="whitespace-nowrap font-semibold text-emerald-700 dark:text-emerald-300">
                      0đ token AI
                    </span>
                    .
                  </p>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={enabled}
                  aria-label="Bật Menu Bar Autopilot (Quét nền 0đ)"
                  disabled={!config || loading || busyAction === 'toggle-master'}
                  onClick={() =>
                    void runAction('toggle-master', () => onUpdateConfig({ enabled: !enabled }))
                  }
                  className={`relative mt-0.5 inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors disabled:opacity-50 ${
                    enabled ? 'bg-violet-600 dark:bg-violet-500' : 'bg-[var(--bg-surface-2)]'
                  }`}
                >
                  <span
                    className={`inline-block h-4.5 w-4.5 transform rounded-full bg-white shadow-sm transition-transform ${
                      enabled ? 'translate-x-5.5' : 'translate-x-1'
                    }`}
                  />
                </button>
              </div>

              {/* Poll Interval Pills */}
              <div className="mt-4">
                <div className="mb-2 flex items-center justify-between text-[11px]">
                  <span className="inline-flex items-center gap-1.5 font-medium text-[var(--text-secondary)]">
                    <Clock className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                    Chu kỳ kiểm tra
                  </span>
                  <span className="font-mono text-[10px] text-[var(--text-muted)] tabular-nums">
                    {effectiveStatus?.lastPollAt
                      ? `Lần cuối: ${formatRelativeTime(effectiveStatus.lastPollAt)}`
                      : 'Chưa quét lần nào'}
                  </span>
                </div>
                <div className="grid grid-cols-4 gap-1.5">
                  {POLL_INTERVAL_OPTIONS.map((opt) => {
                    const active = (config?.pollIntervalSeconds ?? 180) === opt.seconds;
                    return (
                      <button
                        key={opt.seconds}
                        type="button"
                        disabled={!config || loading}
                        onClick={() =>
                          void runAction(`interval-${opt.seconds}`, () =>
                            onUpdateConfig({ pollIntervalSeconds: opt.seconds })
                          )
                        }
                        className={`rounded-xl px-2 py-1.5 text-[11px] font-semibold transition-colors disabled:opacity-50 ${
                          active
                            ? 'bg-violet-500/18 text-violet-700 dark:text-violet-300'
                            : 'bg-[var(--bg-surface-2)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                        }`}
                      >
                        {opt.label}
                      </button>
                    );
                  })}
                </div>
                {effectiveStatus?.nextPollAt && running && (
                  <div className="mt-2 flex items-center justify-between text-[10px] text-[var(--text-muted)]">
                    <span>Lần quét tiếp theo</span>
                    <span className="font-mono tabular-nums">
                      {formatShortTime(effectiveStatus.nextPollAt)}
                    </span>
                  </div>
                )}
              </div>
            </div>

            {/* Notification Toggles Card */}
            <div className="prism-card rounded-2xl p-4">
              <div className="mb-2.5 flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
                  <BellRing className="h-3.5 w-3.5 text-amber-600 dark:text-amber-400" />
                  <span>Thông báo macOS Native</span>
                </div>
                {!enabled && (
                  <span
                    className="inline-flex shrink-0 items-center rounded-full bg-[var(--bg-surface-2)] px-2 py-0.5 text-[10px] font-medium text-[var(--text-muted)]"
                    title="Bật Autopilot ở trên để kích hoạt gửi thông báo macOS"
                  >
                    Tạm dừng
                  </span>
                )}
              </div>
              <div
                className={`flex flex-col gap-2 transition-opacity ${
                  !enabled ? 'opacity-55' : 'opacity-100'
                }`}
              >
                {NOTIFICATION_TOGGLES.map((item) => {
                  const checked = Boolean(config?.[item.key]);
                  return (
                    <button
                      key={item.key}
                      type="button"
                      role="switch"
                      aria-checked={checked}
                      disabled={!config || loading}
                      onClick={() =>
                        void runAction(`notify-${item.key}`, () =>
                          onUpdateConfig({ [item.key]: !checked })
                        )
                      }
                      className="flex items-center justify-between gap-3 rounded-xl bg-[var(--bg-elevated)]/75 px-3 py-2.5 text-left transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-50"
                    >
                      <div className="min-w-0">
                        <div className="text-xs font-medium text-[var(--text-primary)]">
                          {item.label}
                        </div>
                        <div className="mt-0.5 text-[10px] leading-snug text-[var(--text-muted)]">
                          {item.description}
                        </div>
                      </div>
                      <span
                        className={`inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors ${
                          checked ? 'bg-emerald-600 dark:bg-emerald-500' : 'bg-[var(--bg-surface-2)]'
                        }`}
                      >
                        <span
                          className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white shadow-sm transition-transform ${
                            checked ? 'translate-x-4.5' : 'translate-x-1'
                          }`}
                        />
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Watched Repositories Card */}
            <div className="prism-card flex flex-col gap-3 rounded-2xl p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
                  <FolderGit2 className="h-3.5 w-3.5 text-sky-600 dark:text-sky-400" />
                  Repo đang theo dõi
                  <span className="rounded-md bg-[var(--bg-surface-2)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)] tabular-nums">
                    {repos.length}
                  </span>
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    disabled={loading || busyAction === 'pick-folder'}
                    onClick={() => void handleBrowseFolder()}
                    className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-[var(--bg-surface-2)] px-2.5 py-1 text-[11px] font-semibold text-[var(--text-primary)] transition-colors hover:brightness-105 disabled:opacity-45"
                    title="Chọn thư mục repository trên máy"
                  >
                    {busyAction === 'pick-folder' ? (
                      <Loader2 className="h-3 w-3 animate-spin text-violet-700 dark:text-violet-300" />
                    ) : (
                      <FolderOpen className="h-3 w-3 text-violet-700 dark:text-violet-300" />
                    )}
                    <span>Chọn thư mục</span>
                  </button>

                  {currentRepoPath && (
                    <button
                      type="button"
                      disabled={isCurrentRepoWatched || loading || busyAction === 'add-current-repo'}
                      onClick={() =>
                        void runAction('add-current-repo', () => onAddRepo(currentRepoPath))
                      }
                      className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-[11px] font-semibold transition-colors disabled:opacity-60 ${
                        isCurrentRepoWatched
                          ? 'bg-emerald-500/14 text-emerald-700 dark:text-emerald-300'
                          : 'bg-violet-500/15 text-violet-700 hover:bg-violet-500/22 dark:text-violet-300'
                      }`}
                    >
                      {isCurrentRepoWatched ? (
                        <>
                          <Check className="h-3 w-3" />
                          Đang theo dõi repo hiện tại
                        </>
                      ) : (
                        <>
                          <Plus className="h-3 w-3" />
                          Theo dõi repo hiện tại
                        </>
                      )}
                    </button>
                  )}
                </div>
              </div>

              {repos.length === 0 ? (
                <div className="rounded-xl bg-[var(--bg-elevated)]/70 px-3 py-4 text-center text-[11px] text-[var(--text-muted)]">
                  Chưa có repository nào được theo dõi. Bấm Chọn thư mục, thêm repo hiện tại hoặc dán đường dẫn local bên dưới.
                </div>
              ) : (
                <div className="flex max-h-52 flex-col gap-2 overflow-y-auto pr-0.5">
                  {repos.map((repo) => (
                    <div
                      key={repo.repoPath}
                      className="flex flex-col gap-2 rounded-xl bg-[var(--bg-elevated)]/80 px-3 py-2.5"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5">
                            <span className="truncate text-xs font-semibold text-[var(--text-primary)]">
                              {repo.repoName}
                            </span>
                            {repo.lastHeadSha && (
                              <span className="shrink-0 rounded bg-[var(--bg-surface-2)] px-1.5 py-0.5 font-mono text-[9px] text-[var(--text-secondary)]">
                                {repo.lastHeadSha.slice(0, 7)}
                              </span>
                            )}
                          </div>
                          <div
                            className="truncate font-mono text-[10px] text-[var(--text-muted)]"
                            title={repo.repoPath}
                          >
                            {repo.repoPath}
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() =>
                            void runAction(`remove-${repo.repoPath}`, () =>
                              onRemoveRepo(repo.repoPath)
                            )
                          }
                          disabled={busyAction === `remove-${repo.repoPath}`}
                          className="shrink-0 rounded-lg p-1 text-[var(--text-muted)] transition-colors hover:bg-rose-500/15 hover:text-rose-700 dark:hover:text-rose-300"
                          title={`Bỏ theo dõi ${repo.repoName}`}
                          aria-label={`Bỏ theo dõi ${repo.repoName}`}
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>

                      <div className="flex flex-wrap items-center justify-between gap-1.5">
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => handleToggleRepoFlag(repo, 'autoScanInboxPrs')}
                            className={`rounded-md px-2 py-0.5 text-[10px] font-semibold transition-colors ${
                              repo.autoScanInboxPrs
                                ? 'bg-violet-500/15 text-violet-700 dark:text-violet-300'
                                : 'bg-[var(--bg-surface-2)] text-[var(--text-muted)]'
                            }`}
                          >
                            PR Inbox
                          </button>
                          <button
                            type="button"
                            onClick={() => handleToggleRepoFlag(repo, 'autoScanLocalCommits')}
                            className={`rounded-md px-2 py-0.5 text-[10px] font-semibold transition-colors ${
                              repo.autoScanLocalCommits
                                ? 'bg-sky-500/15 text-sky-700 dark:text-sky-300'
                                : 'bg-[var(--bg-surface-2)] text-[var(--text-muted)]'
                            }`}
                          >
                            Commit local
                          </button>
                        </div>
                        {repo.lastCheckedAt && (
                          <span className="text-[10px] text-[var(--text-muted)]">
                            Quét {formatRelativeTime(repo.lastCheckedAt)}
                          </span>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {/* Full-width manual path input + Add button */}
              <form onSubmit={(e) => void handleManualAddRepo(e)} className="flex items-center gap-1.5">
                <input
                  ref={manualInputRef}
                  type="text"
                  value={manualRepoInput}
                  onChange={(e) => {
                    setManualRepoInput(e.target.value);
                    if (browseHint) setBrowseHint(null);
                  }}
                  placeholder="Dán đường dẫn repo (/Users/.../repo)"
                  className="min-w-0 flex-1 rounded-xl bg-[var(--bg-elevated)] px-3 py-1.5 font-mono text-[11px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none focus:ring-2 focus:ring-violet-500/40"
                />
                <button
                  type="submit"
                  disabled={!manualRepoInput.trim() || busyAction === 'add-manual-repo'}
                  className="inline-flex shrink-0 items-center gap-1 rounded-xl bg-[var(--bg-surface-2)] px-3 py-1.5 text-[11px] font-semibold text-[var(--text-primary)] transition-colors hover:brightness-105 disabled:opacity-45"
                >
                  <Plus className="h-3.5 w-3.5" />
                  Thêm
                </button>
              </form>
              {browseHint && (
                <div className="rounded-lg bg-sky-500/12 px-2.5 py-1.5 text-[10.5px] leading-snug text-sky-700 dark:text-sky-300">
                  {browseHint}
                </div>
              )}
            </div>
          </div>

          {/* Right Column: Live Pre-Scan Event Feed */}
          <div className="prism-card flex min-h-[360px] flex-col overflow-hidden rounded-2xl lg:col-span-7">
            <div className="flex flex-wrap items-center justify-between gap-2 bg-[var(--bg-elevated)]/70 px-4 py-3">
              <div className="flex items-center gap-2">
                <Bell className="h-4 w-4 text-violet-600 dark:text-violet-400" />
                <span className="text-xs font-semibold text-[var(--text-primary)]">
                  Sự kiện quét sẵn (Live Event Feed)
                </span>
                {unreadCount > 0 && (
                  <span className="rounded-full bg-violet-500/18 px-2 py-0.5 font-mono text-[10px] font-bold text-violet-700 tabular-nums dark:text-violet-300">
                    {unreadCount} chưa đọc
                  </span>
                )}
              </div>

              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={unreadCount === 0 || busyAction === 'mark-all-read'}
                  onClick={() => void runAction('mark-all-read', onMarkAllRead)}
                  className="inline-flex items-center gap-1 rounded-lg bg-[var(--bg-surface-2)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-secondary)] transition-colors hover:text-[var(--text-primary)] disabled:opacity-45"
                >
                  <CheckCheck className="h-3.5 w-3.5" />
                  Đánh dấu đã đọc hết
                </button>
              </div>
            </div>

            <div className="flex-1 overflow-y-auto p-3">
              {loading && !effectiveStatus ? (
                <div className="flex h-full min-h-[260px] items-center justify-center gap-2 text-xs text-[var(--text-muted)]">
                  <Loader2 className="h-4 w-4 animate-spin text-violet-500" />
                  Đang tải trạng thái Autopilot...
                </div>
              ) : events.length === 0 ? (
                <div className="flex h-full min-h-[260px] flex-col items-center justify-center gap-2.5 px-6 text-center">
                  <div className="flex h-11 w-11 items-center justify-center rounded-2xl bg-[var(--bg-elevated)] text-[var(--text-muted)]">
                    <Radio className="h-5 w-5" />
                  </div>
                  <div className="text-xs font-semibold text-[var(--text-primary)]">
                    Chưa có sự kiện quét nền nào
                  </div>
                  <p className="max-w-sm text-[11px] leading-relaxed text-[var(--text-muted)]">
                    Thêm repository cần theo dõi và bật Autopilot hoặc bấm{' '}
                    <span className="font-semibold text-[var(--text-secondary)]">Quét ngay</span> để
                    PrismReview quét sẵn 0đ AST-only trước khi bạn mở PR.
                  </p>
                </div>
              ) : (
                <div className="flex flex-col gap-2.5">
                  {events.map((ev) => {
                    const meta = getEventMeta(ev.kind);
                    const Icon = meta.Icon;
                    const scoreMeta =
                      typeof ev.healthScore === 'number'
                        ? healthScoreColor(ev.healthScore)
                        : null;
                    const brokenCount = ev.brokenExternalCallers ?? 0;
                    const criticalCount = ev.criticalCount ?? 0;

                    return (
                      <div
                        key={ev.id}
                        className={`flex flex-col gap-2.5 rounded-xl p-3.5 transition-colors ${
                          ev.read
                            ? 'bg-[var(--bg-elevated)]/55'
                            : 'bg-[var(--bg-elevated)] ring-1 ring-violet-500/25'
                        }`}
                      >
                        <div className="flex items-start justify-between gap-3">
                          <div className="flex min-w-0 items-start gap-2.5">
                            <div
                              className={`mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg ${meta.iconBg}`}
                            >
                              <Icon className="h-3.5 w-3.5" />
                            </div>
                            <div className="min-w-0">
                              <div className="flex flex-wrap items-center gap-1.5">
                                {!ev.read && (
                                  <span
                                    className="h-2 w-2 shrink-0 rounded-full bg-violet-500"
                                    title="Chưa đọc"
                                  />
                                )}
                                <span
                                  className={`rounded-md px-1.5 py-0.5 text-[10px] font-semibold ${meta.badgeClass}`}
                                >
                                  {meta.label}
                                </span>
                                <span className="truncate text-xs font-semibold text-[var(--text-primary)]">
                                  {ev.title}
                                </span>
                              </div>
                              <p className="mt-1 text-[11px] leading-snug text-[var(--text-secondary)]">
                                {ev.subtitle}
                              </p>
                            </div>
                          </div>

                          <span className="shrink-0 font-mono text-[10px] text-[var(--text-muted)]">
                            {formatRelativeTime(ev.createdAt)}
                          </span>
                        </div>

                        <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="rounded-md bg-[var(--bg-surface-2)] px-2 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
                              {ev.repoName}
                            </span>

                            {scoreMeta && typeof ev.healthScore === 'number' && (
                              <span
                                className={`inline-flex items-center gap-1 rounded-md bg-[var(--bg-surface-2)] px-2 py-0.5 font-mono text-[10px] font-semibold tabular-nums ${scoreMeta.text}`}
                              >
                                Health {ev.healthScore}/100
                              </span>
                            )}

                            {brokenCount > 0 && (
                              <span className="inline-flex items-center gap-1 rounded-md bg-rose-500/15 px-2 py-0.5 text-[10px] font-semibold text-rose-700 tabular-nums dark:text-rose-300">
                                <AlertTriangle className="h-3 w-3" />
                                {brokenCount} vỡ build
                              </span>
                            )}

                            {criticalCount > 0 && (
                              <span className="rounded-md bg-amber-500/15 px-2 py-0.5 text-[10px] font-semibold text-amber-700 tabular-nums dark:text-amber-300">
                                {criticalCount} Critical
                              </span>
                            )}
                          </div>

                          {ev.runId && (
                            <button
                              type="button"
                              onClick={() => onOpenRun(ev.runId!)}
                              className="inline-flex items-center gap-1 rounded-lg bg-violet-500/16 px-2.5 py-1 text-[11px] font-semibold text-violet-700 transition-colors hover:bg-violet-500/25 dark:text-violet-300"
                            >
                              <Zap className="h-3 w-3" />
                              Mở ngay (0.1s)
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between bg-[var(--bg-elevated)]/85 px-5 py-2 text-[10px] text-[var(--text-muted)]">
          <span>
            Biểu tượng Menu Bar tự động cập nhật badge &amp; trạng thái từ PrismReview Engine
          </span>
          <span className="font-mono">ESC để đóng</span>
        </div>
      </div>
    </div>
  );
};
