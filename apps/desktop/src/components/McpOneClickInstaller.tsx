import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Code2,
  Copy,
  Cpu,
  Loader2,
  Plug,
  RefreshCw,
  Sparkles,
  Terminal,
  Wind,
  Zap
} from 'lucide-react';
import type { McpClientId, McpInstallTargetStatus } from '@prism/shared';
import { apiClient } from '../api/client';

export interface McpOneClickInstallerProps {
  onNotify?: (toast: {
    kind: 'success' | 'error' | 'info';
    title: string;
    description?: string;
  }) => void;
}

const CLIENT_ORDER: McpClientId[] = ['cursor', 'claude-code', 'codex', 'windsurf', 'vscode'];

interface ClientDisplayMeta {
  defaultLabel: string;
  subtitle: string;
  accentBg: string;
  accentText: string;
  icon: React.ReactNode;
}

const CLIENT_META: Record<McpClientId, ClientDisplayMeta> = {
  cursor: {
    defaultLabel: 'Cursor',
    subtitle: 'AI Code Editor',
    accentBg: 'bg-violet-500/15',
    accentText: 'text-violet-700 dark:text-violet-300',
    icon: <Sparkles className="h-4 w-4" />
  },
  'claude-code': {
    defaultLabel: 'Claude Code',
    subtitle: 'Anthropic CLI',
    accentBg: 'bg-amber-500/15',
    accentText: 'text-amber-700 dark:text-amber-300',
    icon: <Terminal className="h-4 w-4" />
  },
  codex: {
    defaultLabel: 'Codex CLI',
    subtitle: 'OpenAI Agent CLI',
    accentBg: 'bg-emerald-500/15',
    accentText: 'text-emerald-700 dark:text-emerald-300',
    icon: <Cpu className="h-4 w-4" />
  },
  windsurf: {
    defaultLabel: 'Windsurf',
    subtitle: 'Cascade IDE',
    accentBg: 'bg-sky-500/15',
    accentText: 'text-sky-700 dark:text-sky-300',
    icon: <Wind className="h-4 w-4" />
  },
  vscode: {
    defaultLabel: 'VS Code',
    subtitle: 'Copilot MCP',
    accentBg: 'bg-indigo-500/15',
    accentText: 'text-indigo-700 dark:text-indigo-300',
    icon: <Code2 className="h-4 w-4" />
  }
};

function formatCompactPath(fullPath: string): string {
  if (!fullPath) return 'Chưa có đường dẫn cấu hình';
  const normalized = fullPath.replace(/\\/g, '/');
  const homeMatch = normalized.match(/^\/(?:Users|home)\/[^/]+(\/.*)$/);
  if (homeMatch) {
    return `~${homeMatch[1]}`;
  }
  return fullPath;
}

export const McpOneClickInstaller: React.FC<McpOneClickInstallerProps> = ({ onNotify }) => {
  const [targets, setTargets] = useState<McpInstallTargetStatus[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [installingClient, setInstallingClient] = useState<McpClientId | null>(null);
  const [copiedClient, setCopiedClient] = useState<McpClientId | null>(null);
  const [lastBackupNote, setLastBackupNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loadStatuses = useCallback(async (isRefresh = false) => {
    if (isRefresh) {
      setRefreshing(true);
    } else {
      setLoading(true);
    }
    setError(null);
    try {
      const res = await apiClient.getMcpInstallStatuses();
      setTargets(Array.isArray(res.targets) ? res.targets : []);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    apiClient
      .getMcpInstallStatuses()
      .then((res) => {
        if (!cancelled) {
          setTargets(Array.isArray(res.targets) ? res.targets : []);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, []);

  const orderedTargets = useMemo(() => {
    const map = new Map<McpClientId, McpInstallTargetStatus>();
    for (const item of targets) {
      map.set(item.client, item);
    }

    const result: McpInstallTargetStatus[] = [];
    for (const clientId of CLIENT_ORDER) {
      const found = map.get(clientId);
      if (found) {
        result.push(found);
        map.delete(clientId);
      } else if (!loading) {
        result.push({
          client: clientId,
          label: CLIENT_META[clientId].defaultLabel,
          configPath: '',
          detected: false,
          installed: false
        });
      }
    }

    for (const remaining of map.values()) {
      result.push(remaining);
    }
    return result;
  }, [targets, loading]);

  const installedCount = useMemo(
    () => orderedTargets.filter((t) => t.installed).length,
    [orderedTargets]
  );

  const detectedCount = useMemo(
    () => orderedTargets.filter((t) => t.detected).length,
    [orderedTargets]
  );

  const handleInstall = async (target: McpInstallTargetStatus) => {
    if (installingClient) return;
    const meta = CLIENT_META[target.client];
    const displayName = target.label || meta?.defaultLabel || target.client;

    setInstallingClient(target.client);
    setError(null);
    try {
      const res = await apiClient.installMcpClient(target.client);
      if (!res.ok) {
        const msg = res.message || `Không thể cài cấu hình MCP cho ${displayName}.`;
        setError(msg);
        onNotify?.({
          kind: 'error',
          title: `Cài MCP cho ${displayName} thất bại`,
          description: msg
        });
        return;
      }

      setTargets((prev) => {
        const exists = prev.some((item) => item.client === target.client);
        const updatedItem: McpInstallTargetStatus = {
          ...target,
          configPath: res.configPath || target.configPath,
          detected: true,
          installed: true,
          error: undefined
        };
        if (!exists) return [...prev, updatedItem];
        return prev.map((item) => (item.client === target.client ? updatedItem : item));
      });

      if (res.backupPath) {
        setLastBackupNote(`Đã sao lưu cấu hình cũ tại ${formatCompactPath(res.backupPath)}`);
      }

      const actionLabel =
        res.action === 'already-configured'
          ? 'đã được cấu hình sẵn'
          : res.action === 'updated'
            ? 'đã được cập nhật'
            : 'đã được cài đặt';

      onNotify?.({
        kind: 'success',
        title: `MCP cho ${displayName} ${actionLabel}`,
        description: res.message || formatCompactPath(res.configPath)
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setError(msg);
      onNotify?.({
        kind: 'error',
        title: `Không thể cài MCP cho ${displayName}`,
        description: msg
      });
    } finally {
      setInstallingClient(null);
    }
  };

  const handleCopyPath = async (client: McpClientId, configPath: string) => {
    if (!configPath) return;
    try {
      await navigator.clipboard.writeText(configPath);
      setCopiedClient(client);
      window.setTimeout(() => {
        setCopiedClient((cur) => (cur === client ? null : cur));
      }, 1600);
    } catch {
      onNotify?.({
        kind: 'info',
        title: 'Đường dẫn cấu hình MCP',
        description: configPath
      });
    }
  };

  return (
    <section
      aria-label="Cài đặt PrismReview MCP 1 chạm"
      className="flex shrink-0 flex-col gap-3 rounded-2xl bg-[var(--bg-elevated)]/90 p-4 shadow-[var(--shadow-card)]"
    >
      {/* Header Strip */}
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex min-w-0 items-center gap-2.5">
          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-violet-500/15 text-violet-700 dark:text-violet-300">
            <Plug className="h-4 w-4" />
          </div>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-xs font-semibold text-[var(--text-primary)]">
                Cài đặt MCP 1 chạm cho AI IDE &amp; CLI
              </h3>
              <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/14 px-2 py-0.5 font-mono text-[10px] font-semibold tabular-nums text-emerald-700 dark:text-emerald-300">
                {installedCount}/{CLIENT_ORDER.length} đã cài
              </span>
              {detectedCount > 0 && (
                <span className="inline-flex items-center gap-1 rounded-full bg-[var(--bg-surface-2)] px-2 py-0.5 text-[10px] font-medium text-[var(--text-secondary)]">
                  Phát hiện {detectedCount} công cụ
                </span>
              )}
            </div>
            <p className="mt-0.5 text-[11px] text-[var(--text-muted)]">
              Tự động cấu hình PrismReview MCP Server (có sao lưu file cũ) cho Cursor, Claude Code, Codex CLI, Windsurf &amp; VS Code.
            </p>
          </div>
        </div>

        <button
          type="button"
          disabled={loading || refreshing}
          onClick={() => void loadStatuses(true)}
          className="inline-flex shrink-0 items-center gap-1.5 rounded-xl bg-[var(--bg-surface)] px-3 py-1.5 text-[11px] font-semibold text-[var(--text-secondary)] shadow-[var(--shadow-card)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-55"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? 'animate-spin' : ''}`} />
          <span>{refreshing ? 'Đang quét...' : 'Quét lại'}</span>
        </button>
      </div>

      {/* Error / Backup Notices */}
      {error && (
        <div className="flex items-center justify-between gap-2 rounded-xl bg-rose-500/12 px-3.5 py-2 text-xs text-rose-700 dark:text-rose-300">
          <div className="flex min-w-0 items-center gap-2">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate">{error}</span>
          </div>
          <button
            type="button"
            onClick={() => void loadStatuses(true)}
            className="shrink-0 rounded-lg bg-rose-500/16 px-2.5 py-1 text-[11px] font-semibold transition-colors hover:bg-rose-500/24"
          >
            Thử lại
          </button>
        </div>
      )}

      {lastBackupNote && !error && (
        <div className="flex items-center gap-2 rounded-xl bg-emerald-500/12 px-3 py-1.5 text-[11px] text-emerald-700 dark:text-emerald-300">
          <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
          <span className="truncate font-mono">{lastBackupNote}</span>
        </div>
      )}

      {/* 5-Card Client Grid */}
      {loading ? (
        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5">
          {CLIENT_ORDER.map((clientId) => (
            <div
              key={clientId}
              className="flex h-[138px] animate-pulse flex-col justify-between rounded-2xl bg-[var(--bg-surface)] p-3.5 shadow-[var(--shadow-card)]"
            >
              <div className="flex items-center gap-2">
                <div className="h-8 w-8 rounded-xl bg-[var(--bg-surface-2)]" />
                <div className="flex-1 space-y-1.5">
                  <div className="h-3 w-20 rounded bg-[var(--bg-surface-2)]" />
                  <div className="h-2.5 w-14 rounded bg-[var(--bg-surface-2)]" />
                </div>
              </div>
              <div className="h-6 w-full rounded-lg bg-[var(--bg-surface-2)]/80" />
              <div className="h-8 w-full rounded-xl bg-[var(--bg-surface-2)]" />
            </div>
          ))}
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5">
          {orderedTargets.map((target) => {
            const meta = CLIENT_META[target.client];
            const displayLabel = target.label || meta?.defaultLabel || target.client;
            const isInstalling = installingClient === target.client;
            const compactPath = formatCompactPath(target.configPath);

            return (
              <div
                key={target.client}
                className={`flex min-w-0 flex-col justify-between gap-3 rounded-2xl p-3.5 shadow-[var(--shadow-card)] transition-colors ${
                  target.installed
                    ? 'bg-[var(--bg-surface)]'
                    : 'bg-[var(--bg-surface)]/92 hover:bg-[var(--bg-surface)]'
                }`}
              >
                {/* Top: Icon + Name + Detected dot */}
                <div className="flex items-start justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-2">
                    <div
                      className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-xl ${
                        meta?.accentBg ?? 'bg-violet-500/15'
                      } ${meta?.accentText ?? 'text-violet-700 dark:text-violet-300'}`}
                    >
                      {meta?.icon ?? <Plug className="h-4 w-4" />}
                    </div>
                    <div className="min-w-0">
                      <div className="truncate text-xs font-semibold text-[var(--text-primary)]">
                        {displayLabel}
                      </div>
                      <div className="flex items-center gap-1.5 text-[10px] text-[var(--text-muted)]">
                        <span
                          className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                            target.detected
                              ? 'bg-emerald-500 shadow-[0_0_6px_rgba(16,185,129,0.75)]'
                              : 'bg-slate-400/70'
                          }`}
                        />
                        <span className="truncate">
                          {target.detected ? 'Đã phát hiện' : meta?.subtitle ?? 'Chưa phát hiện'}
                        </span>
                      </div>
                    </div>
                  </div>
                </div>

                {/* Middle: Truncated Mono Config Path */}
                <div className="flex flex-col gap-1">
                  <button
                    type="button"
                    disabled={!target.configPath}
                    onClick={() => void handleCopyPath(target.client, target.configPath)}
                    title={
                      target.configPath
                        ? `${target.configPath} (Bấm để sao chép đường dẫn)`
                        : 'Chưa xác định đường dẫn cấu hình'
                    }
                    className="group flex w-full items-center justify-between gap-1.5 rounded-lg bg-[var(--bg-canvas)]/75 px-2.5 py-1.5 text-left transition-colors hover:bg-[var(--bg-surface-2)] disabled:cursor-default disabled:hover:bg-[var(--bg-canvas)]/75"
                  >
                    <code className="min-w-0 flex-1 truncate font-mono text-[10px] text-[var(--text-secondary)]">
                      {compactPath}
                    </code>
                    {target.configPath && (
                      <span className="shrink-0 text-[var(--text-muted)] opacity-70 transition-opacity group-hover:opacity-100">
                        {copiedClient === target.client ? (
                          <Check className="h-3 w-3 text-emerald-600 dark:text-emerald-400" />
                        ) : (
                          <Copy className="h-3 w-3" />
                        )}
                      </span>
                    )}
                  </button>

                  {target.error && (
                    <p
                      title={target.error}
                      className="truncate text-[10px] text-rose-700 dark:text-rose-300"
                    >
                      {target.error}
                    </p>
                  )}
                </div>

                {/* Bottom: Installed Emerald Badge OR Violet 1-Click Install CTA */}
                <div className="flex items-center gap-1.5">
                  {target.installed ? (
                    <>
                      <span className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-xl bg-emerald-500/15 px-3 py-1.5 text-[11px] font-semibold text-emerald-700 dark:text-emerald-300">
                        <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                        <span>Đã cài</span>
                      </span>
                      <button
                        type="button"
                        disabled={Boolean(installingClient)}
                        onClick={() => void handleInstall(target)}
                        title={`Đồng bộ lại cấu hình MCP cho ${displayLabel}`}
                        aria-label={`Đồng bộ lại ${displayLabel}`}
                        className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-[var(--bg-surface-2)]/85 text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50"
                      >
                        {isInstalling ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <RefreshCw className="h-3.5 w-3.5" />
                        )}
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      disabled={Boolean(installingClient)}
                      onClick={() => void handleInstall(target)}
                      className={`inline-flex w-full items-center justify-center gap-1.5 rounded-xl px-3 py-1.5 text-[11px] font-semibold transition-all active:scale-[0.99] disabled:opacity-55 ${
                        target.detected
                          ? 'bg-violet-600 text-white shadow-xs hover:bg-violet-500 dark:bg-violet-500 dark:hover:bg-violet-400'
                          : 'bg-[var(--bg-surface-2)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                      }`}
                    >
                      {isInstalling ? (
                        <>
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          <span>Đang cài...</span>
                        </>
                      ) : (
                        <>
                          <Zap className="h-3.5 w-3.5" />
                          <span>Cài 1 chạm</span>
                        </>
                      )}
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
};
