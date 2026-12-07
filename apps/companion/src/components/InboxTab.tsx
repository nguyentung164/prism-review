import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  AlertTriangle,
  ArrowRight,
  Bell,
  CheckCheck,
  CheckCircle2,
  ChevronRight,
  Clock,
  Cpu,
  ExternalLink,
  GitBranch,
  GitCommitHorizontal,
  GitPullRequest,
  Info,
  Loader2,
  Lock,
  PauseCircle,
  Play,
  Radio,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  X,
  XCircle
} from 'lucide-react';
import type {
  AutopilotEvent,
  AutopilotStatusResponse,
  CompanionPermissionMode,
  InboxPrItem,
  InboxResponse,
  ReviewRun,
  ScanProgressEvent
} from '@prism/shared';
import type { CompanionApiClient } from '../api/companionClient';
import {
  AnimatedProgressBar,
  EASE_OUT_EXPO,
  SPRING_BOUNCY,
  SPRING_GENTLE,
  SPRING_SNAPPY,
  ShimmerBox,
  TAP_CARD,
  TAP_PRESS,
  staggerDelay
} from './motion/PrismMotion';
import { triggerHaptic } from '../utils/haptics';

export interface InboxTabProps {
  runs: ReviewRun[];
  activeRunId: string | null;
  autopilot: AutopilotStatusResponse | null;
  client: CompanionApiClient | null;
  permissionMode: CompanionPermissionMode;
  loading: boolean;
  polling: boolean;
  onRefresh: () => void;
  onPollAutopilot: () => void;
  onAutopilotChange: (next: AutopilotStatusResponse) => void;
  onSelectRun: (runId: string) => void;
  onNotify: (kind: 'success' | 'error' | 'info', text: string) => void;
}

type InboxSubTab = 'runs' | 'github' | 'autopilot';
type RemoteScanProvider = 'ast-only' | 'claude-cli';
const INBOX_SUBTAB_ORDER: InboxSubTab[] = ['runs', 'github', 'autopilot'];

interface RemoteScanState {
  runId: string;
  prNumber: number;
  prTitle: string;
  repoFullName: string;
  provider: RemoteScanProvider;
  stage: ScanProgressEvent['stage'] | 'starting';
  percent: number;
  message: string;
  detail?: string;
  findingsSoFar?: number;
  completedBatches?: number;
  totalBatches?: number;
}

const STAGE_LABELS: Record<RemoteScanState['stage'], string> = {
  starting: 'Đang khởi tạo',
  'fetching-pr': 'Kéo dữ liệu PR',
  'parsing-diff': 'Phân tích Diff',
  'scanning-dna': 'Quét Repo DNA',
  'running-ast': 'Phân tích AST',
  'checking-duplicates': 'Kiểm tra trùng DNA',
  'checking-consistency': 'Kiểm tra lệch chuẩn',
  'running-ai-batches': 'Chạy AI Review',
  verifying: 'Xác thực dòng',
  completed: 'Hoàn tất',
  'paused-rate-limit': 'Tạm dừng giới hạn',
  error: 'Gặp lỗi'
};

function formatRelativeTimeVi(iso?: string): string {
  if (!iso) return '—';
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return '—';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 45) return 'Vừa xong';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} phút trước`;
  const diffHours = Math.floor(diffMin / 60);
  if (diffHours < 24) return `${diffHours} giờ trước`;
  const diffDays = Math.floor(diffHours / 24);
  if (diffDays < 7) return `${diffDays} ngày trước`;
  return new Date(ts).toLocaleDateString('vi-VN', {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit'
  });
}

function getAutopilotEventMeta(kind: AutopilotEvent['kind']): {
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
        iconBg: 'bg-rose-500/14 text-rose-600 dark:text-rose-400',
        Icon: AlertTriangle
      };
    case 'selector-broken-alert':
      return {
        label: 'Selector vỡ',
        badgeClass: 'bg-amber-500/15 text-amber-700 dark:text-amber-300',
        iconBg: 'bg-amber-500/14 text-amber-600 dark:text-amber-400',
        Icon: ShieldAlert
      };
    case 'new-pr-prescanned':
      return {
        label: 'PR quét sẵn',
        badgeClass: 'bg-violet-500/15 text-violet-700 dark:text-violet-300',
        iconBg: 'bg-violet-500/14 text-violet-600 dark:text-violet-400',
        Icon: GitPullRequest
      };
    case 'local-commit-prescanned':
      return {
        label: 'Commit mới',
        badgeClass: 'bg-sky-500/15 text-sky-700 dark:text-sky-300',
        iconBg: 'bg-sky-500/14 text-sky-600 dark:text-sky-400',
        Icon: GitCommitHorizontal
      };
    default:
      return {
        label: 'Thông báo',
        badgeClass: 'bg-[var(--bg-surface-2)] text-[var(--text-secondary)]',
        iconBg: 'bg-[var(--bg-surface-2)] text-[var(--text-secondary)]',
        Icon: Info
      };
  }
}

function getPrRoleMeta(role: InboxPrItem['role']): { label: string; className: string } {
  if (role === 'review-requested') {
    return {
      label: 'Cần review',
      className: 'bg-violet-500/14 text-violet-700 dark:text-violet-300'
    };
  }
  if (role === 'authored') {
    return {
      label: 'PR của bạn',
      className: 'bg-sky-500/14 text-sky-700 dark:text-sky-300'
    };
  }
  return {
    label: 'Repo cục bộ',
    className: 'bg-[var(--bg-surface-2)] text-[var(--text-secondary)]'
  };
}

function getCiStatusMeta(status: InboxPrItem['ciStatus']): {
  label: string;
  dotClass: string;
  textClass: string;
} | null {
  if (status === 'passing') {
    return {
      label: 'CI Đạt',
      dotClass: 'bg-emerald-500',
      textClass: 'text-emerald-700 dark:text-emerald-300'
    };
  }
  if (status === 'failing') {
    return {
      label: 'CI Lỗi',
      dotClass: 'bg-rose-500',
      textClass: 'text-rose-700 dark:text-rose-300'
    };
  }
  if (status === 'pending') {
    return {
      label: 'CI Đang chạy',
      dotClass: 'bg-amber-500',
      textClass: 'text-amber-700 dark:text-amber-300'
    };
  }
  return null;
}

export const InboxTab: React.FC<InboxTabProps> = ({
  runs,
  activeRunId,
  autopilot,
  client,
  permissionMode,
  loading,
  polling,
  onRefresh,
  onPollAutopilot,
  onAutopilotChange,
  onSelectRun,
  onNotify
}) => {
  const [subTab, setSubTabState] = useState<InboxSubTab>('runs');
  const [subTabDir, setSubTabDir] = useState<1 | -1>(1);

  const setSubTab = useCallback((next: InboxSubTab) => {
    setSubTabState((prev) => {
      if (prev === next) return prev;
      setSubTabDir(
        INBOX_SUBTAB_ORDER.indexOf(next) >= INBOX_SUBTAB_ORDER.indexOf(prev) ? 1 : -1
      );
      return next;
    });
  }, []);

  // GitHub PR Inbox state (lazy-loaded)
  const [githubPrs, setGithubPrs] = useState<InboxPrItem[]>([]);
  const [githubLoading, setGithubLoading] = useState(false);
  const [githubLoaded, setGithubLoaded] = useState(false);
  const [githubError, setGithubError] = useState<string | null>(null);
  const [ghAuthenticated, setGhAuthenticated] = useState(true);
  const [scanProvider, setScanProvider] = useState<RemoteScanProvider>('ast-only');
  const [startingPrId, setStartingPrId] = useState<string | null>(null);

  // Live Remote Scan progress card state
  const [remoteScan, setRemoteScan] = useState<RemoteScanState | null>(null);
  const streamCleanupRef = useRef<(() => void) | null>(null);
  const scanTerminalRef = useRef(false);

  // Autopilot read state tracking
  const [markingAllRead, setMarkingAllRead] = useState(false);
  const [markingEventId, setMarkingEventId] = useState<string | null>(null);

  // Unique repo paths from recent runs (plus autopilot watched repos) for /api/inbox
  const uniqueRepoPaths = useMemo(() => {
    const seen = new Set<string>();
    const paths: string[] = [];
    for (const run of runs) {
      const p = run.repoPath?.trim();
      if (p && !seen.has(p)) {
        seen.add(p);
        paths.push(p);
      }
    }
    for (const repo of autopilot?.config?.repos ?? []) {
      const p = repo.repoPath?.trim();
      if (p && !seen.has(p)) {
        seen.add(p);
        paths.push(p);
      }
    }
    return paths;
  }, [runs, autopilot]);

  // Fallback map from lowercase repoName -> local repoPath if InboxPrItem.localRepoPath wasn't resolved
  const repoPathByName = useMemo(() => {
    const map = new Map<string, string>();
    for (const run of runs) {
      if (run.repoName && run.repoPath) {
        const key = run.repoName.trim().toLowerCase();
        if (!map.has(key)) map.set(key, run.repoPath.trim());
      }
    }
    for (const repo of autopilot?.config?.repos ?? []) {
      if (repo.repoName && repo.repoPath) {
        const key = repo.repoName.trim().toLowerCase();
        if (!map.has(key)) map.set(key, repo.repoPath.trim());
      }
    }
    return map;
  }, [runs, autopilot]);

  const sortedAutopilotEvents = useMemo(() => {
    const events = autopilot?.events ?? [];
    return [...events].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  }, [autopilot?.events]);

  const unreadCount = autopilot?.unreadCount ?? 0;

  // Cleanup SSE stream on unmount
  useEffect(() => {
    return () => {
      streamCleanupRef.current?.();
      streamCleanupRef.current = null;
    };
  }, []);

  // Reset host-scoped GitHub inbox & remote scan state if Desktop host switches
  const activeHostId = client?.getProfile().id ?? null;
  useEffect(() => {
    streamCleanupRef.current?.();
    streamCleanupRef.current = null;
    scanTerminalRef.current = false;
    setRemoteScan(null);
    setGithubPrs([]);
    setGithubLoaded(false);
    setGithubError(null);
    setGhAuthenticated(true);
  }, [activeHostId]);

  const loadGitHubInbox = useCallback(async () => {
    if (!client) return;
    setGithubLoading(true);
    setGithubError(null);
    try {
      const raw: unknown = await client.getGitHubInbox(uniqueRepoPaths);
      let items: InboxPrItem[] = [];
      let authOk = true;
      let respErr: string | undefined;

      if (Array.isArray(raw)) {
        items = raw as InboxPrItem[];
      } else if (raw && typeof raw === 'object') {
        const resp = raw as Partial<InboxResponse>;
        items = Array.isArray(resp.items) ? resp.items : [];
        authOk = resp.ghAuthenticated ?? true;
        respErr = resp.error;
      }

      setGithubPrs(items);
      setGhAuthenticated(authOk);
      setGithubError(respErr ?? null);
      setGithubLoaded(true);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Không thể tải danh sách GitHub PR.';
      setGithubError(msg);
      setGithubLoaded(true);
      onNotify('error', msg);
    } finally {
      setGithubLoading(false);
    }
  }, [client, uniqueRepoPaths, onNotify]);

  // Lazy-load GitHub PRs when user switches to the GitHub PR sub-tab
  useEffect(() => {
    if (subTab === 'github' && client && !githubLoaded && !githubLoading) {
      void loadGitHubInbox();
    }
  }, [subTab, client, githubLoaded, githubLoading, loadGitHubInbox]);

  const resolvePrLocalRepoPath = (pr: InboxPrItem): string | undefined => {
    if (pr.localRepoPath?.trim()) return pr.localRepoPath.trim();
    const fullLower = pr.repoFullName.trim().toLowerCase();
    const shortName = fullLower.split('/').pop() ?? '';
    return repoPathByName.get(fullLower) ?? repoPathByName.get(shortName);
  };

  const handleDismissRemoteScan = () => {
    triggerHaptic('light');
    streamCleanupRef.current?.();
    streamCleanupRef.current = null;
    setRemoteScan(null);
  };

  const handleStartRemoteScan = async (pr: InboxPrItem) => {
    if (!client || permissionMode !== 'full') return;
    const repoPath = resolvePrLocalRepoPath(pr);
    if (!repoPath) {
      triggerHaptic('warning');
      onNotify('error', 'PR này chưa được liên kết thư mục repo cục bộ trên máy Mac.');
      return;
    }

    triggerHaptic('medium');
    setStartingPrId(pr.id);
    streamCleanupRef.current?.();
    streamCleanupRef.current = null;
    scanTerminalRef.current = false;

    try {
      const res = await client.startRemoteScan({
        repoPath,
        prNumber: pr.number,
        provider: scanProvider
      });

      setRemoteScan({
        runId: res.runId,
        prNumber: pr.number,
        prTitle: pr.title,
        repoFullName: pr.repoFullName,
        provider: scanProvider,
        stage: 'starting',
        percent: 5,
        message: 'Đã gửi lệnh quét PR tới máy chủ Desktop...'
      });

      onNotify('info', `Đang quét PR #${pr.number} trên Mac (${scanProvider === 'ast-only' ? 'AST 0đ' : 'Claude CLI'}).`);

      const cleanup = client.subscribeRunStream(
        res.runId,
        (ev: ScanProgressEvent) => {
          const pct = Number.isFinite(ev.percent)
            ? Math.max(0, Math.min(100, Math.round(ev.percent)))
            : 0;

          setRemoteScan((prev) =>
            prev && prev.runId === res.runId
              ? {
                  ...prev,
                  stage: ev.stage,
                  percent: ev.stage === 'completed' ? 100 : pct,
                  message: ev.message || prev.message,
                  detail: ev.detail,
                  findingsSoFar: ev.findingsSoFar,
                  completedBatches: ev.completedBatches,
                  totalBatches: ev.totalBatches
                }
              : prev
          );

          if (ev.stage === 'completed' && !scanTerminalRef.current) {
            scanTerminalRef.current = true;
            triggerHaptic('success');
            onRefresh();
            onNotify('success', `Quét xong PR #${pr.number} — chạm để mở kết quả Review!`);
          } else if (ev.stage === 'error' && !scanTerminalRef.current) {
            scanTerminalRef.current = true;
            triggerHaptic('error');
            onNotify('error', ev.message || `Quét PR #${pr.number} gặp lỗi.`);
          } else if (ev.stage === 'paused-rate-limit' && !scanTerminalRef.current) {
            scanTerminalRef.current = true;
            triggerHaptic('warning');
            onRefresh();
            onNotify('info', ev.message || `PR #${pr.number} tạm dừng do chạm giới hạn AI.`);
          }
        },
        () => {
          // If SSE closed before receiving an explicit terminal frame, verify final status via REST
          if (scanTerminalRef.current) return;
          void client
            .getRun(res.runId)
            .then((run) => {
              if (scanTerminalRef.current) return;
              if (run.status === 'completed') {
                scanTerminalRef.current = true;
                setRemoteScan((prev) =>
                  prev && prev.runId === res.runId
                    ? {
                        ...prev,
                        stage: 'completed',
                        percent: 100,
                        message: 'Phiên quét đã hoàn tất trên máy chủ Desktop.'
                      }
                    : prev
                );
                triggerHaptic('success');
                onRefresh();
                onNotify('success', `Quét xong PR #${pr.number}!`);
              } else if (run.status === 'failed' || run.status === 'cancelled') {
                scanTerminalRef.current = true;
                setRemoteScan((prev) =>
                  prev && prev.runId === res.runId
                    ? {
                        ...prev,
                        stage: 'error',
                        message: run.error || 'Phiên quét không hoàn tất.'
                      }
                    : prev
                );
                triggerHaptic('error');
              } else if (run.status === 'paused-rate-limit') {
                scanTerminalRef.current = true;
                setRemoteScan((prev) =>
                  prev && prev.runId === res.runId
                    ? {
                        ...prev,
                        stage: 'paused-rate-limit',
                        message: 'Phiên quét tạm dừng do giới hạn AI.'
                      }
                    : prev
                );
                onRefresh();
              }
            })
            .catch(() => {
              // ignore silent fallback error
            });
        }
      );

      streamCleanupRef.current = cleanup;
    } catch (err) {
      triggerHaptic('error');
      const msg = err instanceof Error ? err.message : 'Không thể bắt đầu quét PR từ xa.';
      onNotify('error', msg);
    } finally {
      setStartingPrId(null);
    }
  };

  const handleMarkAllAutopilotRead = async () => {
    if (!client || markingAllRead || unreadCount === 0) return;
    triggerHaptic('selection');
    setMarkingAllRead(true);
    try {
      const next = await client.markAllAutopilotRead();
      onAutopilotChange(next);
      onNotify('info', 'Đã đánh dấu đã đọc toàn bộ sự kiện Autopilot.');
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Không thể đánh dấu đã đọc.');
    } finally {
      setMarkingAllRead(false);
    }
  };

  const handleMarkEventRead = async (ev: AutopilotEvent) => {
    if (!client || ev.read || markingEventId === ev.id) return;
    triggerHaptic('light');
    setMarkingEventId(ev.id);
    try {
      const next = await client.markAutopilotEventRead(ev.id);
      onAutopilotChange(next);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Không thể cập nhật trạng thái sự kiện.');
    } finally {
      setMarkingEventId(null);
    }
  };

  const handleOpenEventRun = async (ev: AutopilotEvent) => {
    if (!ev.runId) return;
    triggerHaptic('selection');
    if (client && !ev.read) {
      void client
        .markAutopilotEventRead(ev.id)
        .then((next) => onAutopilotChange(next))
        .catch(() => {});
    }
    onSelectRun(ev.runId);
  };

  const isScanActive =
    remoteScan !== null &&
    remoteScan.stage !== 'completed' &&
    remoteScan.stage !== 'error' &&
    remoteScan.stage !== 'paused-rate-limit';

  const scanTone =
    remoteScan?.stage === 'completed'
      ? {
          iconWrap: 'bg-emerald-500/16 text-emerald-600 dark:text-emerald-400',
          bar: 'bg-emerald-500',
          pill: 'bg-emerald-500/14 text-emerald-700 dark:text-emerald-300'
        }
      : remoteScan?.stage === 'error'
        ? {
            iconWrap: 'bg-rose-500/16 text-rose-600 dark:text-rose-400',
            bar: 'bg-rose-500',
            pill: 'bg-rose-500/14 text-rose-700 dark:text-rose-300'
          }
        : remoteScan?.stage === 'paused-rate-limit'
          ? {
              iconWrap: 'bg-amber-500/16 text-amber-600 dark:text-amber-400',
              bar: 'bg-amber-500',
              pill: 'bg-amber-500/14 text-amber-700 dark:text-amber-300'
            }
          : {
              iconWrap: 'bg-violet-500/16 text-violet-600 dark:text-violet-300',
              bar: 'bg-violet-500',
              pill: 'bg-violet-500/14 text-violet-700 dark:text-violet-300'
            };

  return (
    <div className="mx-auto max-w-3xl space-y-4 px-4 py-4">
      {/* Live Remote Scan Progress Card (pinned at top of Inbox across sub-tabs) */}
      <AnimatePresence initial={false}>
        {remoteScan && (
          <motion.div
            key={`remote-scan-${remoteScan.runId}`}
            initial={{ opacity: 0, y: -12, scale: 0.97 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: -10, scale: 0.97 }}
            transition={SPRING_GENTLE}
            className="rounded-2xl bg-[var(--bg-surface)] p-4 shadow-[var(--shadow-card)]"
          >
            <div className="flex items-start justify-between gap-3">
              <div className="flex min-w-0 items-start gap-3">
                <motion.div
                  key={remoteScan.stage}
                  initial={{ scale: 0.85 }}
                  animate={{ scale: 1 }}
                  transition={SPRING_BOUNCY}
                  className={`mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-xl ${scanTone.iconWrap}`}
                >
                  {remoteScan.stage === 'completed' ? (
                    <CheckCircle2 className="h-4 w-4" />
                  ) : remoteScan.stage === 'error' ? (
                    <XCircle className="h-4 w-4" />
                  ) : remoteScan.stage === 'paused-rate-limit' ? (
                    <PauseCircle className="h-4 w-4" />
                  ) : (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  )}
                </motion.div>

                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className={`rounded-md px-2 py-0.5 text-[10.5px] font-bold ${scanTone.pill}`}>
                      {STAGE_LABELS[remoteScan.stage]}
                    </span>
                    <span className="rounded-md bg-[var(--bg-surface-2)] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[var(--text-secondary)]">
                      {remoteScan.provider === 'ast-only' ? 'AST 0đ' : 'Claude CLI'}
                    </span>
                    <span className="font-mono text-[11px] font-bold text-[var(--text-primary)]">
                      {remoteScan.percent}%
                    </span>
                  </div>

                  <div className="mt-1 truncate text-sm font-semibold text-[var(--text-primary)]">
                    #{remoteScan.prNumber} {remoteScan.prTitle}
                  </div>
                  <div className="truncate font-mono text-[11px] text-[var(--text-muted)]">
                    {remoteScan.repoFullName}
                  </div>
                </div>
              </div>

              <motion.button
                type="button"
                whileTap={TAP_PRESS}
                onClick={handleDismissRemoteScan}
                aria-label="Ẩn tiến độ quét"
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-[var(--bg-surface-2)] text-[var(--text-secondary)]"
              >
                <X className="h-4 w-4" />
              </motion.button>
            </div>

            {/* Animated Progress Bar */}
            <div className="mt-3">
              <AnimatedProgressBar
                percent={Math.max(4, remoteScan.percent)}
                barClassName={scanTone.bar}
                heightClassName="h-2"
                sheen={
                  remoteScan.stage !== 'completed' &&
                  remoteScan.stage !== 'error' &&
                  remoteScan.stage !== 'paused-rate-limit'
                }
              />
            </div>

            <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-xs">
              <div className="min-w-0 flex-1">
                <p className="truncate text-[var(--text-secondary)]">{remoteScan.message}</p>
                {remoteScan.detail && (
                  <p className="truncate text-[11px] text-[var(--text-muted)]">{remoteScan.detail}</p>
                )}
              </div>

              <div className="flex shrink-0 items-center gap-2">
                {typeof remoteScan.findingsSoFar === 'number' && remoteScan.findingsSoFar > 0 && (
                  <span className="rounded-md bg-[var(--bg-surface-2)] px-2 py-0.5 font-mono text-[11px] font-semibold text-[var(--text-secondary)]">
                    {remoteScan.findingsSoFar} lỗi
                  </span>
                )}
                {typeof remoteScan.completedBatches === 'number' &&
                  typeof remoteScan.totalBatches === 'number' &&
                  remoteScan.totalBatches > 0 && (
                    <span className="rounded-md bg-[var(--bg-surface-2)] px-2 py-0.5 font-mono text-[11px] text-[var(--text-muted)]">
                      Batch {remoteScan.completedBatches}/{remoteScan.totalBatches}
                    </span>
                  )}
              </div>
            </div>

            {(remoteScan.stage === 'completed' || remoteScan.stage === 'paused-rate-limit') && (
              <div className="mt-3 flex items-center gap-2">
                <motion.button
                  type="button"
                  whileTap={TAP_PRESS}
                  transition={SPRING_SNAPPY}
                  onClick={() => {
                    triggerHaptic('selection');
                    onSelectRun(remoteScan.runId);
                  }}
                  className="inline-flex h-9 flex-1 items-center justify-center gap-1.5 rounded-xl bg-violet-600 px-3.5 text-xs font-semibold text-white shadow-sm hover:bg-violet-500"
                >
                  <span>
                    {remoteScan.stage === 'completed'
                      ? 'Mở kết quả Review ngay'
                      : 'Xem kết quả hiện có'}
                  </span>
                  <ArrowRight className="h-3.5 w-3.5" />
                </motion.button>
              </div>
            )}
          </motion.div>
        )}
      </AnimatePresence>

      {/* Segmented Sub-Tabs with Gliding Spring Pill */}
      <div
        role="tablist"
        aria-label="Phân mục Inbox"
        className="grid grid-cols-3 gap-1 rounded-2xl bg-[var(--bg-elevated)] p-1 shadow-[var(--shadow-card)]"
      >
        <button
          type="button"
          role="tab"
          aria-selected={subTab === 'runs'}
          onClick={() => {
            if (subTab !== 'runs') {
              triggerHaptic('selection');
              setSubTab('runs');
            }
          }}
          className={`relative flex h-9 items-center justify-center gap-1 rounded-xl px-2 text-xs font-semibold transition-colors ${
            subTab === 'runs'
              ? 'text-[var(--text-primary)]'
              : 'text-[var(--text-muted)] hover:text-[var(--text-secondary)]'
          }`}
        >
          {subTab === 'runs' && (
            <motion.span
              layoutId="inbox-subtab-pill"
              transition={SPRING_SNAPPY}
              aria-hidden="true"
              className="absolute inset-0 rounded-xl bg-[var(--bg-surface)] shadow-sm"
            />
          )}
          <span className="relative z-10 truncate">Phiên Review ({runs.length})</span>
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={subTab === 'github'}
          onClick={() => {
            if (subTab !== 'github') {
              triggerHaptic('selection');
              setSubTab('github');
            }
          }}
          className={`relative flex h-9 items-center justify-center gap-1 rounded-xl px-2 text-xs font-semibold transition-colors ${
            subTab === 'github'
              ? 'text-[var(--text-primary)]'
              : 'text-[var(--text-muted)] hover:text-[var(--text-secondary)]'
          }`}
        >
          {subTab === 'github' && (
            <motion.span
              layoutId="inbox-subtab-pill"
              transition={SPRING_SNAPPY}
              aria-hidden="true"
              className="absolute inset-0 rounded-xl bg-[var(--bg-surface)] shadow-sm"
            />
          )}
          <span className="relative z-10 flex items-center gap-1 truncate">
            <GitPullRequest className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate">GitHub PR</span>
          </span>
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={subTab === 'autopilot'}
          onClick={() => {
            if (subTab !== 'autopilot') {
              triggerHaptic('selection');
              setSubTab('autopilot');
            }
          }}
          className={`relative flex h-9 items-center justify-center gap-1.5 rounded-xl px-2 text-xs font-semibold transition-colors ${
            subTab === 'autopilot'
              ? 'text-[var(--text-primary)]'
              : 'text-[var(--text-muted)] hover:text-[var(--text-secondary)]'
          }`}
        >
          {subTab === 'autopilot' && (
            <motion.span
              layoutId="inbox-subtab-pill"
              transition={SPRING_SNAPPY}
              aria-hidden="true"
              className="absolute inset-0 rounded-xl bg-[var(--bg-surface)] shadow-sm"
            />
          )}
          <span className="relative z-10 flex items-center gap-1.5 truncate">
            <span className="truncate">Autopilot ({unreadCount})</span>
            {unreadCount > 0 && (
              <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-violet-500" />
            )}
          </span>
        </button>
      </div>

      {/* ===================================================================== */}
      {/* SUB-TAB 1: Phiên Review (Runs + Quick Autopilot PR Radar Banner)      */}
      {/* ===================================================================== */}
      {subTab === 'runs' && (
        <motion.div
          key="inbox-panel-runs"
          initial={{ opacity: 0, x: subTabDir * 14 }}
          animate={{ opacity: 1, x: 0 }}
          transition={{ duration: 0.22, ease: EASE_OUT_EXPO }}
          className="space-y-4"
        >
          {/* Autopilot Quick-Poll Banner */}
          <div className="rounded-2xl bg-[var(--bg-surface)] p-4 shadow-[var(--shadow-card)]">
            <div className="flex items-center justify-between gap-3">
              <motion.button
                type="button"
                whileTap={{ scale: 0.99 }}
                onClick={() => {
                  triggerHaptic('selection');
                  setSubTab('autopilot');
                }}
                className="flex min-w-0 flex-1 items-center gap-2.5 text-left"
              >
                <div className="relative flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-emerald-500/14 text-emerald-600 dark:text-emerald-400">
                  {autopilot?.running && (
                    <span
                      aria-hidden="true"
                      className="prism-radar-wave pointer-events-none absolute inset-0 rounded-xl bg-emerald-500/20"
                    />
                  )}
                  <Radio className="relative z-10 h-4 w-4" />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span className="truncate text-sm font-semibold text-[var(--text-primary)]">
                      Autopilot PR Radar
                    </span>
                    {unreadCount > 0 && (
                      <span
                        key={`unread-${unreadCount}`}
                        className="prism-badge-pop shrink-0 rounded-full bg-rose-500 px-2 py-0.5 text-[10px] font-bold text-white"
                      >
                        {unreadCount} mới
                      </span>
                    )}
                  </div>
                  <p className="truncate text-xs text-[var(--text-muted)]">
                    {autopilot?.traySummary || 'Theo dõi PR & commit mới tự động trên máy chủ Desktop'}
                  </p>
                </div>
              </motion.button>

              <motion.button
                type="button"
                whileTap={TAP_PRESS}
                transition={SPRING_SNAPPY}
                disabled={polling}
                onClick={() => {
                  triggerHaptic('light');
                  onPollAutopilot();
                }}
                className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-xl bg-violet-500/14 px-3 text-xs font-semibold text-violet-700 disabled:opacity-55 dark:text-violet-300"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${polling ? 'animate-spin' : ''}`} />
                <span>Quét ngay</span>
              </motion.button>
            </div>
          </div>

          {/* Runs Header */}
          <div className="flex items-center justify-between">
            <h2 className="text-xs font-semibold uppercase tracking-wider text-[var(--text-muted)]">
              Phiên Review gần đây ({runs.length})
            </h2>
            <motion.button
              type="button"
              whileTap={TAP_PRESS}
              onClick={() => {
                triggerHaptic('light');
                onRefresh();
              }}
              className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
            >
              <RefreshCw className={`h-3 w-3 ${loading ? 'animate-spin' : ''}`} />
              <span>Làm mới</span>
            </motion.button>
          </div>

          {runs.length === 0 ? (
            <motion.div
              initial={{ opacity: 0, scale: 0.97 }}
              animate={{ opacity: 1, scale: 1 }}
              transition={SPRING_GENTLE}
              className="rounded-2xl bg-[var(--bg-surface)]/80 px-5 py-10 text-center shadow-[var(--shadow-card)]"
            >
              <GitPullRequest className="mx-auto mb-2.5 h-8 w-8 text-[var(--text-muted)]" />
              <div className="text-sm font-semibold text-[var(--text-primary)]">
                Chưa có phiên Review nào trên máy chủ
              </div>
              <p className="mt-1 text-xs text-[var(--text-muted)]">
                Mở một PR hoặc bấm &ldquo;Mở PR mẫu&rdquo; trên PrismReview Desktop, danh sách sẽ xuất hiện ngay tại đây.
              </p>
            </motion.div>
          ) : (
            <div className="space-y-2.5">
              {runs.map((run, idx) => {
                const crit = run.summary?.countsBySeverity?.critical ?? 0;
                const high = run.summary?.countsBySeverity?.high ?? 0;
                const broken = run.compilerCheck?.brokenExternalCallers ?? 0;
                const health = run.summary?.healthScore ?? 100;
                const isSelected = run.id === activeRunId;

                return (
                  <motion.button
                    key={run.id}
                    type="button"
                    initial={{ opacity: 0, y: 10 }}
                    animate={{ opacity: 1, y: 0 }}
                    whileTap={TAP_CARD}
                    transition={{
                      duration: 0.24,
                      delay: staggerDelay(idx),
                      ease: EASE_OUT_EXPO
                    }}
                    onClick={() => {
                      triggerHaptic('selection');
                      onSelectRun(run.id);
                    }}
                    className={`flex w-full items-center justify-between gap-3 rounded-2xl p-3.5 text-left shadow-[var(--shadow-card)] transition-colors ${
                      isSelected
                        ? 'bg-violet-500/16'
                        : 'bg-[var(--bg-surface)] hover:bg-[var(--bg-surface-2)]'
                    }`}
                  >
                    <div className="min-w-0 flex-1 space-y-1.5">
                      <div className="flex items-center gap-2">
                        <span className="truncate text-sm font-semibold text-[var(--text-primary)]">
                          {run.pr.title}
                        </span>
                        {run.status === 'running' && (
                          <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-violet-500/16 px-2 py-0.5 text-[10px] font-semibold text-violet-700 dark:text-violet-300">
                            <Loader2 className="h-2.5 w-2.5 animate-spin" />
                            Đang quét
                          </span>
                        )}
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--text-muted)]">
                        <span className="font-mono font-medium text-[var(--text-secondary)]">
                          {run.repoName}
                        </span>
                        <span>·</span>
                        <span>{run.pr.changedFiles} file</span>
                        <span>·</span>
                        <span>{new Date(run.startedAt).toLocaleString('vi-VN')}</span>
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                        <span
                          className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 font-mono text-[11px] font-bold ${
                            health >= 80
                              ? 'bg-emerald-500/14 text-emerald-700 dark:text-emerald-300'
                              : health >= 55
                                ? 'bg-amber-500/14 text-amber-700 dark:text-amber-300'
                                : 'bg-rose-500/14 text-rose-700 dark:text-rose-300'
                          }`}
                        >
                          <ShieldCheck className="h-3 w-3" />
                          {health}/100
                        </span>
                        {crit > 0 && (
                          <span className="rounded-md bg-rose-500/14 px-2 py-0.5 text-[11px] font-semibold text-rose-700 dark:text-rose-300">
                            {crit} Critical
                          </span>
                        )}
                        {high > 0 && (
                          <span className="rounded-md bg-amber-500/14 px-2 py-0.5 text-[11px] font-semibold text-amber-700 dark:text-amber-300">
                            {high} High
                          </span>
                        )}
                        {broken > 0 && (
                          <span className="inline-flex items-center gap-1 rounded-md bg-rose-500/18 px-2 py-0.5 text-[11px] font-semibold text-rose-700 dark:text-rose-300">
                            <AlertTriangle className="h-3 w-3" />
                            {broken} caller vỡ tsc
                          </span>
                        )}
                      </div>
                    </div>

                    <ChevronRight className="h-4 w-4 shrink-0 text-[var(--text-muted)]" />
                  </motion.button>
                );
              })}
            </div>
          )}
        </motion.div>
      )}

      {/* ===================================================================== */}
      {/* SUB-TAB 2: GitHub PR (Open PRs + Remote Mac Scan)                     */}
      {/* ===================================================================== */}
      {subTab === 'github' && (
        <motion.div
          key="inbox-panel-github"
          initial={{ opacity: 0, x: subTabDir * 14 }}
          animate={{ opacity: 1, x: 0 }}
          transition={{ duration: 0.22, ease: EASE_OUT_EXPO }}
          className="space-y-3.5"
        >
          {/* Controls Header */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-xs font-semibold uppercase tracking-wider text-[var(--text-muted)]">
              GitHub PR đang mở ({githubPrs.length})
            </h2>
            <motion.button
              type="button"
              whileTap={TAP_PRESS}
              disabled={githubLoading || !client}
              onClick={() => {
                triggerHaptic('light');
                void loadGitHubInbox();
              }}
              className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] disabled:opacity-50"
            >
              <RefreshCw className={`h-3 w-3 ${githubLoading ? 'animate-spin' : ''}`} />
              <span>Làm mới</span>
            </motion.button>
          </div>

          {/* Remote Control Permission & Provider Bar */}
          {permissionMode === 'full' ? (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl bg-[var(--bg-surface)] px-3.5 py-3 shadow-[var(--shadow-card)]">
              <div className="flex items-center gap-2">
                <div className="flex h-8 w-8 items-center justify-center rounded-xl bg-violet-500/14 text-violet-600 dark:text-violet-300">
                  <Cpu className="h-4 w-4" />
                </div>
                <div>
                  <div className="text-xs font-semibold text-[var(--text-primary)]">
                    Động cơ quét từ xa trên Mac
                  </div>
                  <div className="text-[11px] text-[var(--text-muted)]">
                    {scanProvider === 'ast-only'
                      ? 'AST + Repo DNA siêu nhanh, 0đ token'
                      : 'Chạy AST + Claude CLI soi sâu logic'}
                  </div>
                </div>
              </div>

              <div className="inline-flex rounded-xl bg-[var(--bg-elevated)] p-1">
                <button
                  type="button"
                  onClick={() => {
                    triggerHaptic('selection');
                    setScanProvider('ast-only');
                  }}
                  className={`relative rounded-lg px-2.5 py-1 text-[11px] font-semibold transition-colors ${
                    scanProvider === 'ast-only'
                      ? 'text-[var(--text-primary)]'
                      : 'text-[var(--text-muted)]'
                  }`}
                >
                  {scanProvider === 'ast-only' && (
                    <motion.span
                      layoutId="inbox-provider-pill"
                      transition={SPRING_SNAPPY}
                      aria-hidden="true"
                      className="absolute inset-0 rounded-lg bg-[var(--bg-surface)] shadow-sm"
                    />
                  )}
                  <span className="relative z-10">AST Only</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    triggerHaptic('selection');
                    setScanProvider('claude-cli');
                  }}
                  className={`relative inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-[11px] font-semibold transition-colors ${
                    scanProvider === 'claude-cli'
                      ? 'text-violet-700 dark:text-violet-300'
                      : 'text-[var(--text-muted)]'
                  }`}
                >
                  {scanProvider === 'claude-cli' && (
                    <motion.span
                      layoutId="inbox-provider-pill"
                      transition={SPRING_SNAPPY}
                      aria-hidden="true"
                      className="absolute inset-0 rounded-lg bg-violet-500/18 shadow-sm"
                    />
                  )}
                  <span className="relative z-10 inline-flex items-center gap-1">
                    <Sparkles className="h-3 w-3" />
                    <span>Claude CLI</span>
                  </span>
                </button>
              </div>
            </div>
          ) : (
            <div className="flex items-start gap-3 rounded-2xl bg-amber-500/12 p-3.5">
              <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-amber-500/18 text-amber-700 dark:text-amber-300">
                <Lock className="h-4 w-4" />
              </div>
              <div className="min-w-0 flex-1">
                <div className="text-xs font-semibold text-amber-800 dark:text-amber-200">
                  Chế độ Triage-Only đang bật
                </div>
                <p className="mt-0.5 text-xs leading-relaxed text-amber-800/85 dark:text-amber-200/80">
                  Bật chế độ Toàn quyền (Full Control) trên PrismReview Desktop để kích hoạt quét PR từ xa.
                </p>
              </div>
            </div>
          )}

          {/* GitHub PR List States */}
          {githubLoading && !githubLoaded ? (
            <div className="space-y-2.5">
              {[0, 1, 2].map((i) => (
                <div
                  key={i}
                  className="space-y-2.5 rounded-2xl bg-[var(--bg-surface)] p-4 shadow-[var(--shadow-card)]"
                >
                  <div className="flex items-center gap-2">
                    <ShimmerBox className="h-5 w-12" />
                    <ShimmerBox className="h-5 w-24" />
                  </div>
                  <ShimmerBox className="h-4 w-4/5" />
                  <ShimmerBox className="h-3.5 w-1/2" />
                  <ShimmerBox className="h-9 w-36" />
                </div>
              ))}
            </div>
          ) : !ghAuthenticated ? (
            <div className="rounded-2xl bg-[var(--bg-surface)] px-5 py-9 text-center shadow-[var(--shadow-card)]">
              <AlertTriangle className="mx-auto mb-2.5 h-7 w-7 text-amber-500" />
              <div className="text-sm font-semibold text-[var(--text-primary)]">
                GitHub CLI trên Desktop chưa đăng nhập
              </div>
              <p className="mt-1 text-xs text-[var(--text-muted)]">
                Chạy <code className="rounded bg-[var(--bg-surface-2)] px-1.5 py-0.5 font-mono">gh auth login</code> trên máy tính Desktop rồi bấm Làm mới.
              </p>
              {githubError && (
                <p className="mt-2 truncate font-mono text-[11px] text-rose-600 dark:text-rose-400">
                  {githubError}
                </p>
              )}
            </div>
          ) : githubError && githubPrs.length === 0 ? (
            <div className="rounded-2xl bg-[var(--bg-surface)] px-5 py-9 text-center shadow-[var(--shadow-card)]">
              <AlertTriangle className="mx-auto mb-2.5 h-7 w-7 text-rose-500" />
              <div className="text-sm font-semibold text-[var(--text-primary)]">
                Không thể tải GitHub PR
              </div>
              <p className="mt-1 text-xs text-[var(--text-muted)]">{githubError}</p>
              <motion.button
                type="button"
                whileTap={TAP_PRESS}
                onClick={() => void loadGitHubInbox()}
                className="mt-4 inline-flex h-9 items-center gap-1.5 rounded-xl bg-violet-500/16 px-3.5 text-xs font-semibold text-violet-700 dark:text-violet-300"
              >
                <RefreshCw className="h-3.5 w-3.5" />
                <span>Thử lại</span>
              </motion.button>
            </div>
          ) : githubPrs.length === 0 ? (
            <div className="rounded-2xl bg-[var(--bg-surface)]/80 px-5 py-10 text-center shadow-[var(--shadow-card)]">
              <GitPullRequest className="mx-auto mb-2.5 h-8 w-8 text-[var(--text-muted)]" />
              <div className="text-sm font-semibold text-[var(--text-primary)]">
                Không có Pull Request nào đang mở
              </div>
              <p className="mt-1 text-xs text-[var(--text-muted)]">
                Các PR cần bạn review hoặc thuộc repo đang theo dõi trên máy chủ sẽ hiển thị tại đây.
              </p>
            </div>
          ) : (
            <div className="space-y-2.5">
              {githubPrs.map((pr, idx) => {
                const roleMeta = getPrRoleMeta(pr.role);
                const ciMeta = getCiStatusMeta(pr.ciStatus);
                const localPath = resolvePrLocalRepoPath(pr);
                const isStartingThis = startingPrId === pr.id;
                const isScanningThis =
                  isScanActive &&
                  remoteScan?.prNumber === pr.number &&
                  remoteScan?.repoFullName === pr.repoFullName;
                const hasBranchInfo = Boolean(pr.headRef || pr.baseRef);
                const safeExternalUrl = /^https?:\/\//i.test(pr.url) ? pr.url : null;

                return (
                  <motion.div
                    key={pr.id}
                    initial={{ opacity: 0, y: 10 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={{
                      duration: 0.24,
                      delay: staggerDelay(idx),
                      ease: EASE_OUT_EXPO
                    }}
                    className="rounded-2xl bg-[var(--bg-surface)] p-4 shadow-[var(--shadow-card)]"
                  >
                    <div className="space-y-2">
                      {/* Badges Row */}
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="rounded-md bg-[var(--bg-surface-2)] px-1.5 py-0.5 font-mono text-[11px] font-bold text-[var(--text-primary)]">
                          #{pr.number}
                        </span>
                        <span
                          className={`rounded-md px-2 py-0.5 text-[10.5px] font-semibold ${roleMeta.className}`}
                        >
                          {roleMeta.label}
                        </span>
                        {pr.isDraft && (
                          <span className="rounded-md bg-[var(--bg-surface-2)] px-2 py-0.5 text-[10.5px] font-semibold text-[var(--text-muted)]">
                            Draft
                          </span>
                        )}
                        {ciMeta && (
                          <span
                            className={`inline-flex items-center gap-1 rounded-md bg-[var(--bg-surface-2)]/70 px-2 py-0.5 text-[10.5px] font-semibold ${ciMeta.textClass}`}
                          >
                            <span className={`h-1.5 w-1.5 rounded-full ${ciMeta.dotClass}`} />
                            {ciMeta.label}
                          </span>
                        )}
                      </div>

                      {/* PR Title */}
                      <div className="text-sm font-semibold leading-snug text-[var(--text-primary)]">
                        {pr.title}
                      </div>

                      {/* Repo, Author, Branch, Timestamp */}
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-[var(--text-muted)]">
                        <span className="font-mono font-medium text-[var(--text-secondary)]">
                          {pr.repoFullName}
                        </span>
                        <span>·</span>
                        <span>@{pr.author}</span>
                        <span>·</span>
                        <span>{formatRelativeTimeVi(pr.updatedAt)}</span>
                      </div>

                      {hasBranchInfo && (
                        <div className="inline-flex max-w-full items-center gap-1.5 rounded-lg bg-[var(--bg-surface-2)]/75 px-2.5 py-1 font-mono text-[11px] text-[var(--text-secondary)]">
                          <GitBranch className="h-3 w-3 shrink-0 text-[var(--text-muted)]" />
                          <span className="truncate">
                            {pr.headRef || '?'} → {pr.baseRef || '?'}
                          </span>
                        </div>
                      )}

                      {(pr.changedFiles > 0 || pr.additions > 0 || pr.deletions > 0) && (
                        <div className="flex items-center gap-2 font-mono text-[11px]">
                          <span className="text-[var(--text-muted)]">{pr.changedFiles} file</span>
                          <span className="text-emerald-600 dark:text-emerald-400">
                            +{pr.additions}
                          </span>
                          <span className="text-rose-600 dark:text-rose-400">-{pr.deletions}</span>
                        </div>
                      )}
                    </div>

                    {/* Action Footer */}
                    <div className="mt-3 flex flex-wrap items-center justify-between gap-2 pt-1">
                      {permissionMode === 'full' ? (
                        localPath ? (
                          <motion.button
                            type="button"
                            whileTap={TAP_PRESS}
                            transition={SPRING_SNAPPY}
                            disabled={isStartingThis || isScanningThis}
                            onClick={() => void handleStartRemoteScan(pr)}
                            className="inline-flex h-9 items-center gap-1.5 rounded-xl bg-violet-600 px-3.5 text-xs font-semibold text-white shadow-sm hover:bg-violet-500 disabled:opacity-55"
                          >
                            {isStartingThis || isScanningThis ? (
                              <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            ) : (
                              <Play className="h-3.5 w-3.5 fill-current" />
                            )}
                            <span>
                              {isScanningThis
                                ? 'Đang quét trên Mac...'
                                : isStartingThis
                                  ? 'Đang gửi lệnh...'
                                  : 'Quét trên Mac'}
                            </span>
                          </motion.button>
                        ) : (
                          <span className="inline-flex items-center gap-1 rounded-xl bg-[var(--bg-surface-2)] px-2.5 py-1.5 text-[11px] text-[var(--text-muted)]">
                            <Info className="h-3 w-3 shrink-0" />
                            Chưa mở repo này trên Desktop
                          </span>
                        )
                      ) : (
                        <span className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--bg-surface-2)] px-2.5 py-1.5 text-[11px] font-medium text-[var(--text-muted)]">
                          <Lock className="h-3 w-3 shrink-0" />
                          Cần Full Control để quét từ xa
                        </span>
                      )}

                      {safeExternalUrl && (
                        <a
                          href={safeExternalUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex h-9 items-center gap-1 rounded-xl bg-[var(--bg-surface-2)] px-3 text-xs font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] active:scale-[0.98]"
                        >
                          <span>GitHub</span>
                          <ExternalLink className="h-3 w-3" />
                        </a>
                      )}
                    </div>
                  </motion.div>
                );
              })}
            </div>
          )}
        </motion.div>
      )}

      {/* ===================================================================== */}
      {/* SUB-TAB 3: Autopilot (Control Banner + Chronological Event Feed)      */}
      {/* ===================================================================== */}
      {subTab === 'autopilot' && (
        <motion.div
          key="inbox-panel-autopilot"
          initial={{ opacity: 0, x: subTabDir * 14 }}
          animate={{ opacity: 1, x: 0 }}
          transition={{ duration: 0.22, ease: EASE_OUT_EXPO }}
          className="space-y-4"
        >
          {/* Full Autopilot PR Radar Control Banner */}
          <div className="rounded-2xl bg-[var(--bg-surface)] p-4 shadow-[var(--shadow-card)]">
            <div className="flex items-start gap-3">
              <div className="relative flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-emerald-500/14 text-emerald-600 dark:text-emerald-400">
                {autopilot?.running && (
                  <span
                    aria-hidden="true"
                    className="prism-radar-wave pointer-events-none absolute inset-0 rounded-xl bg-emerald-500/20"
                  />
                )}
                <Radio className="relative z-10 h-4.5 w-4.5" />
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-semibold text-[var(--text-primary)]">
                    Autopilot PR Radar
                  </span>
                  <span
                    className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${
                      autopilot?.running
                        ? 'bg-emerald-500/14 text-emerald-700 dark:text-emerald-300'
                        : 'bg-[var(--bg-surface-2)] text-[var(--text-muted)]'
                    }`}
                  >
                    {autopilot?.running ? 'Đang chạy' : 'Tạm dừng'}
                  </span>
                  {unreadCount > 0 && (
                    <span className="prism-badge-pop rounded-full bg-violet-500 px-2 py-0.5 text-[10px] font-bold text-white">
                      {unreadCount} chưa đọc
                    </span>
                  )}
                </div>
                <p className="mt-1 text-xs leading-relaxed text-[var(--text-muted)]">
                  {autopilot?.traySummary || 'Theo dõi PR & commit mới tự động trên máy chủ Desktop'}
                </p>
                {autopilot?.lastPollAt && (
                  <div className="mt-1.5 inline-flex items-center gap-1 text-[11px] text-[var(--text-muted)]">
                    <Clock className="h-3 w-3" />
                    <span>Quét gần nhất: {formatRelativeTimeVi(autopilot.lastPollAt)}</span>
                  </div>
                )}
              </div>
            </div>

            <div className="mt-3.5 flex items-center gap-2">
              <motion.button
                type="button"
                whileTap={TAP_PRESS}
                transition={SPRING_SNAPPY}
                disabled={polling}
                onClick={() => {
                  triggerHaptic('light');
                  onPollAutopilot();
                }}
                className="inline-flex h-9 flex-1 items-center justify-center gap-1.5 rounded-xl bg-violet-500/14 px-3 text-xs font-semibold text-violet-700 disabled:opacity-55 dark:text-violet-300"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${polling ? 'animate-spin' : ''}`} />
                <span>Quét ngay</span>
              </motion.button>

              <motion.button
                type="button"
                whileTap={TAP_PRESS}
                transition={SPRING_SNAPPY}
                disabled={!client || markingAllRead || unreadCount === 0}
                onClick={() => void handleMarkAllAutopilotRead()}
                className="inline-flex h-9 flex-1 items-center justify-center gap-1.5 rounded-xl bg-[var(--bg-surface-2)] px-3 text-xs font-semibold text-[var(--text-primary)] disabled:opacity-45"
              >
                {markingAllRead ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <CheckCheck className="h-3.5 w-3.5" />
                )}
                <span>Đọc hết</span>
              </motion.button>
            </div>
          </div>

          {/* Events Feed Header */}
          <div className="flex items-center justify-between">
            <h2 className="text-xs font-semibold uppercase tracking-wider text-[var(--text-muted)]">
              Dòng sự kiện ({sortedAutopilotEvents.length})
            </h2>
            {unreadCount > 0 && (
              <span className="text-[11px] font-medium text-violet-600 dark:text-violet-300">
                Chạm vào sự kiện để đánh dấu đã đọc
              </span>
            )}
          </div>

          {sortedAutopilotEvents.length === 0 ? (
            <div className="rounded-2xl bg-[var(--bg-surface)]/80 px-5 py-10 text-center shadow-[var(--shadow-card)]">
              <Bell className="mx-auto mb-2.5 h-8 w-8 text-[var(--text-muted)]" />
              <div className="text-sm font-semibold text-[var(--text-primary)]">
                Chưa có sự kiện Autopilot nào
              </div>
              <p className="mt-1 text-xs text-[var(--text-muted)]">
                Khi có PR mới, commit mới hoặc cảnh báo vỡ build trên Desktop, sự kiện sẽ xuất hiện ngay tại đây.
              </p>
            </div>
          ) : (
            <div className="space-y-2.5">
              {sortedAutopilotEvents.map((ev, idx) => {
                const meta = getAutopilotEventMeta(ev.kind);
                const EventIcon = meta.Icon;
                const isMarking = markingEventId === ev.id;

                return (
                  <motion.div
                    key={ev.id}
                    initial={{ opacity: 0, y: 10 }}
                    animate={{ opacity: 1, y: 0 }}
                    whileTap={ev.read ? undefined : TAP_CARD}
                    transition={{
                      duration: 0.24,
                      delay: staggerDelay(idx),
                      ease: EASE_OUT_EXPO
                    }}
                    onClick={() => {
                      if (!ev.read) {
                        void handleMarkEventRead(ev);
                      }
                    }}
                    role={ev.read ? undefined : 'button'}
                    tabIndex={ev.read ? undefined : 0}
                    onKeyDown={(e) => {
                      if (!ev.read && (e.key === 'Enter' || e.key === ' ')) {
                        e.preventDefault();
                        void handleMarkEventRead(ev);
                      }
                    }}
                    className={`rounded-2xl p-3.5 shadow-[var(--shadow-card)] transition-colors ${
                      ev.read
                        ? 'bg-[var(--bg-surface)]/70'
                        : 'cursor-pointer bg-[var(--bg-surface)]'
                    }`}
                  >
                    <div className="flex items-start gap-3">
                      <div
                        className={`relative mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-xl ${meta.iconBg}`}
                      >
                        {isMarking ? (
                          <Loader2 className="h-4 w-4 animate-spin" />
                        ) : (
                          <EventIcon className="h-4 w-4" />
                        )}
                      </div>

                      <div className="min-w-0 flex-1 space-y-1.5">
                        <div className="flex items-start justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <AnimatePresence>
                              {!ev.read && (
                                <motion.span
                                  initial={{ scale: 0.5, opacity: 0 }}
                                  animate={{ scale: 1, opacity: 1 }}
                                  exit={{ scale: 0, opacity: 0 }}
                                  transition={SPRING_BOUNCY}
                                  aria-label="Chưa đọc"
                                  className="h-2 w-2 shrink-0 rounded-full bg-violet-500"
                                />
                              )}
                            </AnimatePresence>
                            <span
                              className={`rounded-md px-1.5 py-0.5 text-[10px] font-semibold ${meta.badgeClass}`}
                            >
                              {meta.label}
                            </span>
                            {typeof ev.prNumber === 'number' && (
                              <span className="font-mono text-[10.5px] font-semibold text-[var(--text-secondary)]">
                                #{ev.prNumber}
                              </span>
                            )}
                          </div>
                          <span
                            title={new Date(ev.createdAt).toLocaleString('vi-VN')}
                            className="shrink-0 text-[10.5px] text-[var(--text-muted)]"
                          >
                            {formatRelativeTimeVi(ev.createdAt)}
                          </span>
                        </div>

                        <div
                          className={`text-sm leading-snug ${
                            ev.read
                              ? 'font-medium text-[var(--text-secondary)]'
                              : 'font-semibold text-[var(--text-primary)]'
                          }`}
                        >
                          {ev.title}
                        </div>

                        {ev.subtitle && (
                          <p className="text-xs leading-relaxed text-[var(--text-muted)]">
                            {ev.subtitle}
                          </p>
                        )}

                        <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="font-mono text-[11px] font-medium text-[var(--text-secondary)]">
                              {ev.repoName}
                            </span>

                            {typeof ev.healthScore === 'number' && (
                              <span
                                className={`rounded-md px-1.5 py-0.5 font-mono text-[10.5px] font-bold ${
                                  ev.healthScore >= 80
                                    ? 'bg-emerald-500/14 text-emerald-700 dark:text-emerald-300'
                                    : ev.healthScore >= 55
                                      ? 'bg-amber-500/14 text-amber-700 dark:text-amber-300'
                                      : 'bg-rose-500/14 text-rose-700 dark:text-rose-300'
                                }`}
                              >
                                {ev.healthScore}/100
                              </span>
                            )}

                            {(ev.criticalCount ?? 0) > 0 && (
                              <span className="rounded-md bg-rose-500/14 px-1.5 py-0.5 text-[10.5px] font-semibold text-rose-700 dark:text-rose-300">
                                {ev.criticalCount} Critical
                              </span>
                            )}

                            {(ev.brokenExternalCallers ?? 0) > 0 && (
                              <span className="rounded-md bg-rose-500/16 px-1.5 py-0.5 text-[10.5px] font-semibold text-rose-700 dark:text-rose-300">
                                {ev.brokenExternalCallers} caller vỡ tsc
                              </span>
                            )}

                            {(ev.brokenSelectors ?? 0) > 0 && (
                              <span className="rounded-md bg-amber-500/16 px-1.5 py-0.5 text-[10.5px] font-semibold text-amber-700 dark:text-amber-300">
                                {ev.brokenSelectors} selector vỡ
                              </span>
                            )}
                          </div>

                          {ev.runId && (
                            <motion.button
                              type="button"
                              whileTap={TAP_PRESS}
                              onClick={(e) => {
                                e.stopPropagation();
                                void handleOpenEventRun(ev);
                              }}
                              className="inline-flex items-center gap-1 rounded-lg bg-violet-500/14 px-2.5 py-1 text-[11px] font-semibold text-violet-700 dark:text-violet-300"
                            >
                              <span>Xem Review</span>
                              <ChevronRight className="h-3 w-3" />
                            </motion.button>
                          )}
                        </div>
                      </div>
                    </div>
                  </motion.div>
                );
              })}
            </div>
          )}
        </motion.div>
      )}
    </div>
  );
};
