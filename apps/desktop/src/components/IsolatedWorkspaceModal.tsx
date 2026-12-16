import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  CheckCircle2,
  Code2,
  Copy,
  ExternalLink,
  FlaskConical,
  FolderOpen,
  Globe,
  Hammer,
  HardDrive,
  Layers,
  Loader2,
  Package,
  Play,
  RefreshCw,
  ShieldCheck,
  Square,
  Terminal,
  Trash2,
  X,
  XCircle
} from 'lucide-react';
import type {
  IsolatedPrWorkspace,
  WorkspaceCommandKind,
  WorkspaceCommandPreset,
  WorkspaceProcessInfo
} from '@prism/shared';
import { apiClient, openExternalUrl } from '../api/client';
import { formatDiskBytes, formatRelativeTime } from '../utils/format';
import { MotionModal } from './motion/PrismMotion';

export interface IsolatedWorkspaceModalProps {
  open: boolean;
  workspaceId: string | null;
  editorLabel?: string;
  onClose: () => void;
  onWorkspaceDeleted?: (workspaceId: string, deletedRunIds: string[], freedBytes: number) => void;
  onUseLiveUrlInVerification?: (liveUrl: string) => void;
  onNotify?: (kind: 'success' | 'error' | 'info', title: string, description?: string) => void;
}

const KIND_META: Record<
  WorkspaceCommandKind,
  { label: string; badgeCls: string; icon: React.ComponentType<{ className?: string }> }
> = {
  install: {
    label: 'Cài đặt',
    badgeCls: 'bg-sky-500/14 text-sky-700 dark:text-sky-300',
    icon: Package
  },
  dev: {
    label: 'Dev Server',
    badgeCls: 'bg-emerald-500/16 text-emerald-700 dark:text-emerald-300',
    icon: Globe
  },
  test: {
    label: 'Test',
    badgeCls: 'bg-violet-500/16 text-violet-700 dark:text-violet-300',
    icon: FlaskConical
  },
  build: {
    label: 'Build / Check',
    badgeCls: 'bg-amber-500/16 text-amber-700 dark:text-amber-300',
    icon: Hammer
  },
  lint: {
    label: 'Lint',
    badgeCls: 'bg-cyan-500/16 text-cyan-700 dark:text-cyan-300',
    icon: ShieldCheck
  },
  custom: {
    label: 'Lệnh tùy chọn',
    badgeCls: 'bg-[var(--bg-surface-2)] text-[var(--text-secondary)]',
    icon: Terminal
  }
};

function extractPresetModule(preset: WorkspaceCommandPreset): string {
  const bracket = preset.label.match(/^\[([^\]]+)\]\s*/);
  if (bracket?.[1]) return bracket[1].trim();
  const cwd = (preset.cwdRelative || '.').replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  if (!cwd || cwd === '.') return 'root';
  return cwd.split('/').filter(Boolean).pop() ?? cwd;
}

function stripPresetModulePrefix(label: string): string {
  return label.replace(/^\[[^\]]+\]\s*/, '').trim() || label;
}

function formatMiddleTruncatedPath(fullPath: string, keepTailSegments = 2): string {
  const normalized = fullPath.replace(/\\/g, '/');
  const parts = normalized.split('/').filter(Boolean);
  if (parts.length <= keepTailSegments + 1) return fullPath;
  return `…/${parts.slice(-keepTailSegments).join('/')}`;
}

export const IsolatedWorkspaceModal: React.FC<IsolatedWorkspaceModalProps> = ({
  open,
  workspaceId,
  editorLabel = 'Editor',
  onClose,
  onWorkspaceDeleted,
  onUseLiveUrlInVerification,
  onNotify
}) => {
  const [workspace, setWorkspace] = useState<IsolatedPrWorkspace | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [processes, setProcesses] = useState<WorkspaceProcessInfo[]>([]);
  const [selectedProcessId, setSelectedProcessId] = useState<string | null>(null);
  const [customCommand, setCustomCommand] = useState('');
  const [customCwd, setCustomCwd] = useState('.');
  const [selectedModule, setSelectedModule] = useState<string>('all');
  const [startingCmd, setStartingCmd] = useState(false);
  const [stoppingProcId, setStoppingProcId] = useState<string | null>(null);
  const [refreshingPr, setRefreshingPr] = useState(false);
  const [copiedPath, setCopiedPath] = useState(false);
  const [copiedLogs, setCopiedLogs] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleteRunsToo, setDeleteRunsToo] = useState(false);
  const [deleting, setDeleting] = useState(false);

  const logBottomRef = useRef<HTMLDivElement | null>(null);

  const loadWorkspaceDetail = useCallback(async (id: string) => {
    setLoading(true);
    setError(null);
    try {
      const detail = await apiClient.getIsolatedWorkspace(id);
      setWorkspace(detail);
      const procs = detail.processes ?? [];
      setProcesses(procs);
      setSelectedProcessId((prev) =>
        prev && procs.some((p) => p.id === prev) ? prev : (procs[0]?.id ?? null)
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Không thể tải thông tin thư mục PR cô lập.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open || !workspaceId) return;
    setConfirmDelete(false);
    setDeleteRunsToo(false);
    setSelectedModule('all');
    void loadWorkspaceDetail(workspaceId);

    const unsub = apiClient.subscribeWorkspaceStream(workspaceId, {
      onSnapshot: (snap) => {
        setProcesses(snap);
        setSelectedProcessId((prev) =>
          prev && snap.some((p) => p.id === prev) ? prev : (snap[0]?.id ?? null)
        );
      },
      onProcessUpdate: (proc) => {
        setProcesses((prev) => {
          const idx = prev.findIndex((p) => p.id === proc.id);
          if (idx >= 0) {
            const next = [...prev];
            next[idx] = proc;
            return next;
          }
          return [proc, ...prev];
        });
        setSelectedProcessId((prev) => prev ?? proc.id);
      },
      onProcessLog: ({ processId, line, detectedUrls }) => {
        setProcesses((prev) =>
          prev.map((p) => {
            if (p.id !== processId) return p;
            const nextLogs = [...p.logs, line];
            if (nextLogs.length > 500) {
              nextLogs.splice(0, nextLogs.length - 500);
            }
            return {
              ...p,
              logs: nextLogs,
              totalLogLines: p.totalLogLines + 1,
              detectedUrls: detectedUrls.length > 0 ? detectedUrls : p.detectedUrls
            };
          })
        );
      }
    });

    return () => {
      unsub();
    };
  }, [open, workspaceId, loadWorkspaceDetail]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !deleting) {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [open, deleting, onClose]);

  const activeProcess = useMemo(
    () => processes.find((p) => p.id === selectedProcessId) ?? processes[0] ?? null,
    [processes, selectedProcessId]
  );

  useEffect(() => {
    logBottomRef.current?.scrollIntoView({ behavior: 'auto', block: 'end' });
  }, [activeProcess?.totalLogLines, activeProcess?.id]);

  const liveUrls = useMemo(() => {
    const urls = new Set<string>();
    for (const proc of processes) {
      if (proc.status === 'running') {
        for (const u of proc.detectedUrls) urls.add(u);
      }
    }
    return Array.from(urls);
  }, [processes]);

  const runningCount = useMemo(
    () => processes.filter((p) => p.status === 'running').length,
    [processes]
  );

  const cwdOptions = useMemo(() => {
    const set = new Set<string>(['.']);
    for (const preset of workspace?.commandPresets ?? []) {
      set.add(preset.cwdRelative || '.');
    }
    return Array.from(set);
  }, [workspace?.commandPresets]);

  const moduleTabs = useMemo(() => {
    const map = new Map<string, { count: number; cwd: string }>();
    for (const preset of workspace?.commandPresets ?? []) {
      const mod = extractPresetModule(preset);
      const existing = map.get(mod);
      if (existing) {
        existing.count += 1;
      } else {
        map.set(mod, { count: 1, cwd: preset.cwdRelative || '.' });
      }
    }
    return Array.from(map.entries()).map(([name, info]) => ({
      name,
      count: info.count,
      cwd: info.cwd
    }));
  }, [workspace?.commandPresets]);

  const visiblePresets = useMemo(() => {
    const all = workspace?.commandPresets ?? [];
    if (selectedModule === 'all') return all;
    return all.filter((p) => extractPresetModule(p) === selectedModule);
  }, [workspace?.commandPresets, selectedModule]);

  const shortRepoName = useMemo(() => {
    if (!workspace?.repoName) return '';
    return workspace.repoName.split('/').filter(Boolean).pop() ?? workspace.repoName;
  }, [workspace?.repoName]);

  const openEditorButtonLabel = useMemo(() => {
    if (!editorLabel || editorLabel === 'Hệ thống mặc định' || editorLabel === 'Editor') {
      return 'Mở IDE';
    }
    return `Mở ${editorLabel}`;
  }, [editorLabel]);

  const handleRunPreset = async (preset: WorkspaceCommandPreset) => {
    if (!workspaceId || startingCmd) return;
    setStartingCmd(true);
    try {
      const proc = await apiClient.runWorkspaceCommand(workspaceId, {
        presetId: preset.id,
        label: preset.label,
        kind: preset.kind,
        cwdRelative: preset.cwdRelative,
        command: preset.command
      });
      setProcesses((prev) => [proc, ...prev.filter((p) => p.id !== proc.id)]);
      setSelectedProcessId(proc.id);
    } catch (err) {
      onNotify?.(
        'error',
        'Không thể chạy lệnh trong thư mục PR',
        err instanceof Error ? err.message : undefined
      );
    } finally {
      setStartingCmd(false);
    }
  };

  const handleRunCustom = async (e: React.FormEvent) => {
    e.preventDefault();
    const cmd = customCommand.trim();
    if (!workspaceId || !cmd || startingCmd) return;
    setStartingCmd(true);
    try {
      const proc = await apiClient.runWorkspaceCommand(workspaceId, {
        label: cmd.slice(0, 60),
        kind: 'custom',
        cwdRelative: customCwd.trim() || '.',
        command: cmd
      });
      setProcesses((prev) => [proc, ...prev.filter((p) => p.id !== proc.id)]);
      setSelectedProcessId(proc.id);
      setCustomCommand('');
    } catch (err) {
      onNotify?.(
        'error',
        'Không thể chạy lệnh tùy chọn',
        err instanceof Error ? err.message : undefined
      );
    } finally {
      setStartingCmd(false);
    }
  };

  const handleStopProcess = async (processId: string) => {
    if (!workspaceId) return;
    setStoppingProcId(processId);
    try {
      const stopped = await apiClient.stopWorkspaceProcess(workspaceId, processId);
      setProcesses((prev) => prev.map((p) => (p.id === stopped.id ? stopped : p)));
    } catch (err) {
      onNotify?.(
        'error',
        'Không thể dừng tiến trình',
        err instanceof Error ? err.message : undefined
      );
    } finally {
      setStoppingProcId(null);
    }
  };

  const handleRefreshWorkspace = async () => {
    if (!workspace || refreshingPr) return;
    setRefreshingPr(true);
    try {
      const res = await apiClient.prepareIsolatedWorkspace({
        remoteUrl: workspace.kind === 'remote-pr' ? workspace.remoteUrl : undefined,
        sourceRepoPath: workspace.kind === 'local-pr' ? workspace.sourceRepoPath : undefined,
        prNumber: workspace.prNumber,
        prTitle: workspace.prTitle,
        baseRef: workspace.baseRef,
        headRef: workspace.headRef,
        forceRefresh: true
      });
      setWorkspace(res.workspace);
      onNotify?.(
        'success',
        'Đã đồng bộ commit mới nhất cho thư mục PR',
        res.workspace.headCommitSha
          ? `HEAD hiện tại: ${res.workspace.headCommitSha.slice(0, 8)}`
          : undefined
      );
    } catch (err) {
      onNotify?.(
        'error',
        'Không thể làm mới thư mục PR',
        err instanceof Error ? err.message : undefined
      );
    } finally {
      setRefreshingPr(false);
    }
  };

  const handleCopyPath = async () => {
    if (!workspace) return;
    try {
      await navigator.clipboard.writeText(workspace.workspacePath);
      setCopiedPath(true);
      setTimeout(() => setCopiedPath(false), 1800);
    } catch {
      // ignore clipboard errors
    }
  };

  const handleCopyLogs = async () => {
    if (!activeProcess) return;
    try {
      await navigator.clipboard.writeText(activeProcess.logs.join('\n'));
      setCopiedLogs(true);
      setTimeout(() => setCopiedLogs(false), 1800);
    } catch {
      // ignore
    }
  };

  const handleOpenInEditor = async () => {
    if (!workspace) return;
    try {
      await apiClient.openInEditor({
        repoPath: workspace.workspacePath,
        filePath: '.'
      });
    } catch (err) {
      onNotify?.(
        'error',
        `Không thể mở bằng ${editorLabel}`,
        err instanceof Error ? err.message : undefined
      );
    }
  };

  const handleDeleteConfirm = async () => {
    if (!workspaceId || deleting) return;
    setDeleting(true);
    try {
      const res = await apiClient.deleteIsolatedWorkspace(workspaceId, deleteRunsToo);
      onNotify?.(
        'success',
        'Đã xóa sạch thư mục PR cô lập',
        `Giải phóng ${formatDiskBytes(res.freedBytes)}${res.stoppedProcesses > 0 ? ` · Đã dừng ${res.stoppedProcesses} tiến trình` : ''}.`
      );
      onWorkspaceDeleted?.(workspaceId, res.deletedRunIds, res.freedBytes);
      onClose();
    } catch (err) {
      onNotify?.(
        'error',
        'Không thể xóa thư mục PR',
        err instanceof Error ? err.message : undefined
      );
    } finally {
      setDeleting(false);
    }
  };

  if (!workspaceId) return null;

  return (
    <MotionModal
      open={open}
      onClose={onClose}
      disableDismiss={deleting}
      ariaLabel="Thư mục PR cô lập — Chạy & Test trên Local"
      overlayClassName="bg-black/55 p-4 backdrop-blur-sm"
      panelClassName="prism-modal flex max-h-[88vh] w-full max-w-4xl flex-col overflow-hidden rounded-2xl shadow-2xl"
    >
        {/* Header */}
        <div className="flex shrink-0 items-start justify-between gap-3 bg-[var(--bg-surface-2)]/55 px-5 py-3.5">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <span className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-xl bg-cyan-500/18 text-cyan-700 dark:text-cyan-300">
                <Layers className="h-4 w-4" />
              </span>
              <h2 className="text-[15px] font-semibold tracking-tight text-[var(--text-primary)]">
                Thư mục PR cô lập
              </h2>
              {workspace && (
                <span className="rounded-full bg-violet-500/16 px-2.5 py-0.5 font-mono text-[11px] font-semibold text-violet-700 dark:text-violet-300">
                  {workspace.prNumber ? `PR #${workspace.prNumber}` : workspace.headRef}
                </span>
              )}
              {runningCount > 0 && (
                <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-500/16 px-2.5 py-0.5 text-[11px] font-semibold text-emerald-700 dark:text-emerald-300">
                  <span className="relative inline-flex h-2 w-2 items-center justify-center">
                    <span className="prism-sonar-ring absolute inline-flex h-full w-full rounded-full bg-emerald-400" />
                    <span className="relative inline-flex h-2 w-2 rounded-full bg-emerald-500" />
                  </span>
                  {runningCount} đang chạy
                </span>
              )}
            </div>
            {workspace && (
              <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11.5px] text-[var(--text-muted)]">
                <span
                  className="font-semibold text-[var(--text-secondary)]"
                  title={workspace.repoName}
                >
                  {shortRepoName}
                </span>
                <span aria-hidden="true">·</span>
                <span className="font-mono text-[11px]">
                  {workspace.baseRef} ← {workspace.headRef}
                </span>
                {workspace.headCommitSha && (
                  <span className="rounded bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[10px]">
                    {workspace.headCommitSha.slice(0, 8)}
                  </span>
                )}
                <span className="inline-flex items-center gap-1 font-mono text-[11px]">
                  <HardDrive className="h-3 w-3" />
                  {formatDiskBytes(workspace.sizeBytes)}
                </span>
                <span>· {formatRelativeTime(workspace.lastUsedAt)}</span>
              </div>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {workspace && (
              <button
                type="button"
                disabled={refreshingPr}
                onClick={() => void handleRefreshWorkspace()}
                title="Fetch commit mới nhất của PR vào thư mục cô lập (giữ nguyên node_modules)"
                className="inline-flex h-8 items-center gap-1.5 rounded-xl bg-[var(--bg-surface)] px-2.5 text-[11.5px] font-medium text-[var(--text-secondary)] transition-colors hover:text-[var(--text-primary)] disabled:opacity-45"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${refreshingPr ? 'animate-spin' : ''}`} />
                <span className="hidden sm:inline">Đồng bộ PR</span>
              </button>
            )}
            <button
              type="button"
              disabled={deleting}
              onClick={onClose}
              aria-label="Đóng"
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-[var(--bg-surface)] text-[var(--text-muted)] transition-colors hover:text-[var(--text-primary)] disabled:opacity-45"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto px-5 py-3.5">
          {loading && !workspace ? (
            <div className="flex flex-col items-center justify-center py-14 text-center">
              <Loader2 className="h-6 w-6 animate-spin text-cyan-600 dark:text-cyan-400" />
              <p className="mt-2.5 text-xs text-[var(--text-secondary)]">
                Đang nạp thư mục PR cô lập &amp; quét lệnh chạy/test...
              </p>
            </div>
          ) : error ? (
            <div className="rounded-xl bg-rose-500/12 px-4 py-3 text-xs text-rose-700 dark:text-rose-300">
              {error}
            </div>
          ) : workspace ? (
            <>
              {/* Clean Workspace Path Strip + 3 Focused Actions */}
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-[var(--bg-surface-2)]/50 px-3 py-2">
                <div className="flex min-w-0 flex-1 items-center gap-2">
                  <FolderOpen className="h-3.5 w-3.5 shrink-0 text-cyan-600 dark:text-cyan-400" />
                  <code
                    className="min-w-0 flex-1 truncate font-mono text-[11px] text-[var(--text-secondary)]"
                    title={workspace.workspacePath}
                  >
                    {formatMiddleTruncatedPath(workspace.workspacePath, 3)}
                  </code>
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  <button
                    type="button"
                    onClick={() => void handleCopyPath()}
                    title="Sao chép đường dẫn đầy đủ của thư mục PR"
                    className="inline-flex h-7 items-center gap-1 rounded-lg bg-[var(--bg-surface)] px-2.5 text-[11px] font-medium text-[var(--text-secondary)] transition-colors hover:text-[var(--text-primary)]"
                  >
                    {copiedPath ? (
                      <Check className="h-3 w-3 text-emerald-500" />
                    ) : (
                      <Copy className="h-3 w-3" />
                    )}
                    <span>{copiedPath ? 'Đã copy' : 'Copy'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => void apiClient.openWorkspaceFolder(workspace.id)}
                    title="Mở thư mục PR trong Finder"
                    className="inline-flex h-7 items-center gap-1 rounded-lg bg-[var(--bg-surface)] px-2.5 text-[11px] font-medium text-[var(--text-secondary)] transition-colors hover:text-[var(--text-primary)]"
                  >
                    <FolderOpen className="h-3 w-3" />
                    <span>Finder</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleOpenInEditor()}
                    title={`Mở thư mục PR bằng ${editorLabel}`}
                    className="inline-flex h-7 items-center gap-1 rounded-lg bg-[var(--bg-surface)] px-2.5 text-[11px] font-medium text-[var(--text-secondary)] transition-colors hover:text-[var(--text-primary)]"
                  >
                    <Code2 className="h-3 w-3" />
                    <span>{openEditorButtonLabel}</span>
                  </button>
                </div>
              </div>

              {/* Detected Live Preview URLs Strip (1-click Open or Test in Verification Studio) */}
              {liveUrls.length > 0 && (
                <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-xl bg-emerald-500/12 px-3.5 py-2.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-emerald-800 dark:text-emerald-200">
                      <span className="relative inline-flex h-2 w-2 items-center justify-center">
                        <span className="prism-sonar-ring absolute inline-flex h-full w-full rounded-full bg-emerald-400" />
                        <span className="relative inline-flex h-2 w-2 rounded-full bg-emerald-500" />
                      </span>
                      Dev Server đang chạy trên Local:
                    </span>
                    {liveUrls.map((url) => (
                      <code
                        key={url}
                        className="rounded-md bg-[var(--bg-surface)] px-2 py-0.5 font-mono text-[11.5px] font-semibold text-emerald-700 dark:text-emerald-300"
                      >
                        {url}
                      </code>
                    ))}
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => void openExternalUrl(liveUrls[0])}
                      className="inline-flex items-center gap-1 rounded-lg bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] font-semibold text-[var(--text-primary)] transition-colors hover:brightness-105"
                    >
                      <ExternalLink className="h-3 w-3" />
                      <span>Mở trình duyệt</span>
                    </button>
                    {onUseLiveUrlInVerification && (
                      <button
                        type="button"
                        onClick={() => {
                          onUseLiveUrlInVerification(liveUrls[0]);
                          onClose();
                        }}
                        className="inline-flex items-center gap-1 rounded-lg bg-violet-500/20 px-2.5 py-1 text-[11px] font-semibold text-violet-800 transition-colors hover:bg-violet-500/28 dark:text-violet-200"
                      >
                        <FlaskConical className="h-3 w-3" />
                        <span>Chạy E2E / Visual Diff</span>
                      </button>
                    )}
                  </div>
                </div>
              )}

              {/* Smart Module-Grouped Quick Commands */}
              <div className="flex flex-col gap-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <h3 className="text-xs font-semibold text-[var(--text-primary)]">
                      Lệnh nhanh ({workspace.commandPresets?.length ?? 0})
                    </h3>
                    {moduleTabs.length >= 2 && (
                      <div
                        role="tablist"
                        aria-label="Lọc lệnh theo module"
                        className="inline-flex flex-wrap items-center gap-0.5 rounded-xl bg-[var(--bg-surface-2)]/70 p-0.5"
                      >
                        <button
                          type="button"
                          role="tab"
                          aria-selected={selectedModule === 'all'}
                          onClick={() => setSelectedModule('all')}
                          className={`rounded-lg px-2 py-0.5 text-[11px] font-medium transition-colors ${
                            selectedModule === 'all'
                              ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs'
                              : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                          }`}
                        >
                          Tất cả
                        </button>
                        {moduleTabs.map((mod) => (
                          <button
                            key={mod.name}
                            type="button"
                            role="tab"
                            aria-selected={selectedModule === mod.name}
                            onClick={() => {
                              setSelectedModule(mod.name);
                              setCustomCwd(mod.cwd);
                            }}
                            className={`inline-flex items-center gap-1 rounded-lg px-2 py-0.5 text-[11px] font-medium transition-colors ${
                              selectedModule === mod.name
                                ? 'bg-[var(--bg-surface)] text-violet-700 shadow-xs dark:text-violet-300'
                                : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                            }`}
                          >
                            <span>{mod.name}</span>
                            <span className="font-mono text-[10px] opacity-65 tabular-nums">
                              {mod.count}
                            </span>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                  <span
                    className="inline-flex items-center gap-1 text-[10.5px] text-[var(--text-muted)]"
                    title="An toàn tuyệt đối: PrismReview chỉ thực thi lệnh khi bạn bấm chọn"
                  >
                    <ShieldCheck className="h-3 w-3 shrink-0 text-emerald-600/80 dark:text-emerald-400/80" />
                    <span>Chỉ chạy khi bạn bấm</span>
                  </span>
                </div>

                {(workspace.commandPresets ?? []).length === 0 ? (
                  <div className="rounded-xl bg-[var(--bg-surface-2)]/40 px-3.5 py-3 text-xs text-[var(--text-muted)]">
                    Không tự nhận diện được script chuẩn (`package.json`, Maven, Gradle, Flutter, Cargo, Go, Python). Gõ lệnh trực tiếp vào Terminal bên dưới.
                  </div>
                ) : (
                  <div className="max-h-[248px] overflow-y-auto rounded-2xl bg-[var(--bg-surface-2)]/40 p-2">
                    <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                      {visiblePresets.map((preset) => {
                        const meta = KIND_META[preset.kind] ?? KIND_META.custom;
                        const Icon = meta.icon;
                        const modName = extractPresetModule(preset);
                        const cleanTitle = stripPresetModulePrefix(preset.label);
                        const isRunningThis = processes.some(
                          (p) => p.presetId === preset.id && p.status === 'running'
                        );
                        return (
                          <button
                            key={preset.id}
                            type="button"
                            disabled={startingCmd}
                            onClick={() => void handleRunPreset(preset)}
                            title={`${preset.command}  (cwd: ${preset.cwdRelative})`}
                            className="group flex items-center gap-2.5 rounded-xl bg-[var(--bg-surface)] px-3 py-2 text-left transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-50"
                          >
                            <span
                              className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-lg ${meta.badgeCls}`}
                            >
                              <Icon className="h-4 w-4" />
                            </span>
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-1.5">
                                <span className="truncate text-xs font-semibold text-[var(--text-primary)]">
                                  {cleanTitle}
                                </span>
                                {selectedModule === 'all' && moduleTabs.length >= 2 && (
                                  <span className="shrink-0 rounded bg-[var(--bg-surface-2)] px-1.5 py-0 font-mono text-[9.5px] font-medium text-[var(--text-muted)]">
                                    {modName}
                                  </span>
                                )}
                                <span className="sr-only">{meta.label}</span>
                              </div>
                              <code className="mt-0.5 block truncate font-mono text-[10.5px] text-[var(--text-muted)]">
                                {preset.command}
                              </code>
                            </div>
                            <span
                              className={`inline-flex h-7 shrink-0 items-center gap-1 rounded-lg px-2 text-[11px] font-medium transition-colors ${
                                isRunningThis
                                  ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                                  : 'text-[var(--text-muted)] group-hover:bg-violet-500/14 group-hover:text-violet-700 dark:group-hover:text-violet-300'
                              }`}
                            >
                              {isRunningThis ? (
                                <>
                                  <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-500" />
                                  <span>Đang chạy</span>
                                </>
                              ) : (
                                <Play className="h-3.5 w-3.5 fill-current" />
                              )}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>

              {/* Integrated Terminal Workbench: Process Tabs + Live Output + Command Prompt */}
              <div className="flex min-h-[210px] flex-1 flex-col overflow-hidden rounded-2xl bg-[#0d1117]">
                {/* Top Terminal Tab Bar */}
                <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 bg-[#161b24] px-3 py-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    {processes.length === 0 ? (
                      <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-slate-400">
                        <Terminal className="h-3.5 w-3.5 text-cyan-400" />
                        <span>Terminal cục bộ (PR cô lập)</span>
                      </span>
                    ) : (
                      processes.map((proc) => {
                        const selected = activeProcess?.id === proc.id;
                        return (
                          <button
                            key={proc.id}
                            type="button"
                            onClick={() => setSelectedProcessId(proc.id)}
                            className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-[11px] font-medium transition-colors ${
                              selected
                                ? 'bg-[#0d1117] text-slate-100'
                                : 'text-slate-400 hover:bg-white/5 hover:text-slate-200'
                            }`}
                          >
                            {proc.status === 'running' ? (
                              <span className="relative inline-flex h-2 w-2 items-center justify-center">
                                <span className="prism-sonar-ring absolute inline-flex h-full w-full rounded-full bg-emerald-400" />
                                <span className="relative inline-flex h-2 w-2 rounded-full bg-emerald-500" />
                              </span>
                            ) : proc.status === 'exited' ? (
                              <CheckCircle2 className="h-3 w-3 text-emerald-400" />
                            ) : proc.status === 'stopped' ? (
                              <Square className="h-2.5 w-2.5 text-amber-400" />
                            ) : (
                              <XCircle className="h-3 w-3 text-rose-400" />
                            )}
                            <span className="max-w-[160px] truncate">{proc.label}</span>
                          </button>
                        );
                      })
                    )}
                  </div>
                  {activeProcess && (
                    <div className="flex shrink-0 items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => void handleCopyLogs()}
                        className="inline-flex items-center gap-1 rounded-md bg-white/8 px-2 py-1 text-[10.5px] font-medium text-slate-300 transition-colors hover:bg-white/14 hover:text-white"
                      >
                        {copiedLogs ? (
                          <Check className="h-3 w-3 text-emerald-400" />
                        ) : (
                          <Copy className="h-3 w-3" />
                        )}
                        <span>{copiedLogs ? 'Đã copy' : 'Copy log'}</span>
                      </button>
                      {activeProcess.status === 'running' && (
                        <button
                          type="button"
                          disabled={stoppingProcId === activeProcess.id}
                          onClick={() => void handleStopProcess(activeProcess.id)}
                          className="inline-flex items-center gap-1 rounded-md bg-rose-500/20 px-2.5 py-1 text-[10.5px] font-semibold text-rose-300 transition-colors hover:bg-rose-500/30 disabled:opacity-45"
                        >
                          {stoppingProcId === activeProcess.id ? (
                            <Loader2 className="h-3 w-3 animate-spin" />
                          ) : (
                            <Square className="h-3 w-3 fill-current" />
                          )}
                          <span>Dừng</span>
                        </button>
                      )}
                    </div>
                  )}
                </div>

                {/* Live Terminal Log Stream */}
                <div className="max-h-[240px] min-h-[136px] flex-1 overflow-y-auto px-3.5 py-3 font-mono text-[11.5px] leading-relaxed text-slate-200">
                  {!activeProcess ? (
                    <div className="flex h-full min-h-[112px] flex-col items-center justify-center text-center text-slate-400">
                      <p className="text-xs text-slate-400">
                        Bấm một lệnh nhanh ở trên hoặc gõ lệnh trực tiếp vào dòng nhắc bên dưới.
                      </p>
                    </div>
                  ) : (
                    <>
                      {activeProcess.logs.map((line, i) => (
                        <div key={`${activeProcess.id}-${i}`} className="whitespace-pre-wrap break-all">
                          {line}
                        </div>
                      ))}
                      <div ref={logBottomRef} />
                    </>
                  )}
                </div>

                {/* Integrated Terminal Prompt Bar */}
                <form
                  onSubmit={(e) => void handleRunCustom(e)}
                  className="flex shrink-0 flex-wrap items-center gap-2 border-t border-white/8 bg-[#141923] px-3 py-2"
                >
                  <div className="flex items-center gap-1.5">
                    <span className="font-mono text-xs font-bold text-cyan-400" aria-hidden="true">
                      $
                    </span>
                    <select
                      value={customCwd}
                      onChange={(e) => setCustomCwd(e.target.value)}
                      title="Thư mục chạy lệnh trong workspace PR"
                      className="max-w-[220px] rounded-lg bg-white/8 px-2 py-1 font-mono text-[11px] text-slate-200 focus:outline-none"
                    >
                      {cwdOptions.map((c) => (
                        <option key={c} value={c} className="bg-[#161b24] text-slate-100">
                          {c === '.' ? './ (root)' : c}
                        </option>
                      ))}
                    </select>
                  </div>
                  <input
                    type="text"
                    value={customCommand}
                    onChange={(e) => setCustomCommand(e.target.value)}
                    placeholder="Nhập lệnh chạy bất kỳ (vd: pnpm test, mvn test)..."
                    className="min-w-[180px] flex-1 bg-transparent px-1 py-1 font-mono text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none"
                  />
                  <button
                    type="submit"
                    disabled={startingCmd || !customCommand.trim()}
                    className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-violet-500/25 px-3 py-1.5 text-xs font-semibold text-violet-200 transition-colors hover:bg-violet-500/38 disabled:opacity-40"
                  >
                    {startingCmd ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Play className="h-3 w-3 fill-current" />
                    )}
                    <span>Chạy lệnh</span>
                  </button>
                </form>
              </div>
            </>
          ) : null}
        </div>

        {/* Footer: Cleanup After Review */}
        {workspace && (
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-3 bg-[var(--bg-surface-2)]/65 px-5 py-3">
            {confirmDelete ? (
              <div className="flex w-full flex-wrap items-center justify-between gap-3">
                <div className="flex flex-col gap-1">
                  <span className="text-xs font-semibold text-rose-700 dark:text-rose-300">
                    Xác nhận xóa thư mục PR cô lập ({formatDiskBytes(workspace.sizeBytes)})?
                    {runningCount > 0 ? ` Sẽ tự dừng ${runningCount} tiến trình đang chạy.` : ''}
                  </span>
                  <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] text-[var(--text-secondary)]">
                    <input
                      type="checkbox"
                      checked={deleteRunsToo}
                      onChange={(e) => setDeleteRunsToo(e.target.checked)}
                      className="rounded accent-rose-500"
                    />
                    <span>Xóa luôn lịch sử phiên review gắn với thư mục này</span>
                  </label>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={deleting}
                    onClick={() => setConfirmDelete(false)}
                    className="rounded-xl bg-[var(--bg-surface)] px-3 py-1.5 text-xs font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                  >
                    Hủy
                  </button>
                  <button
                    type="button"
                    disabled={deleting}
                    onClick={() => void handleDeleteConfirm()}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-rose-600 px-3.5 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-rose-500 disabled:opacity-50"
                  >
                    {deleting ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Trash2 className="h-3.5 w-3.5" />
                    )}
                    <span>Xóa vĩnh viễn</span>
                  </button>
                </div>
              </div>
            ) : (
              <>
                <div className="text-[11px] text-[var(--text-muted)]">
                  Thư mục cô lập hoàn toàn — không ảnh hưởng nhánh làm việc chính.
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setConfirmDelete(true)}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-rose-500/12 px-3 py-1.5 text-xs font-semibold text-rose-700 transition-colors hover:bg-rose-500/20 dark:text-rose-300"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    <span>Xóa thư mục PR</span>
                  </button>
                  <button
                    type="button"
                    onClick={onClose}
                    className="rounded-xl bg-[var(--bg-surface)] px-3.5 py-1.5 text-xs font-semibold text-[var(--text-primary)] transition-colors hover:brightness-105"
                  >
                    Đóng
                  </button>
                </div>
              </>
            )}
          </div>
        )}
    </MotionModal>
  );
};
