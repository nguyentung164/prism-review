import React from 'react';
import {
  AlertTriangle,
  ChevronRight,
  GitPullRequest,
  Radio,
  RefreshCw,
  ShieldCheck
} from 'lucide-react';
import type { AutopilotStatusResponse, ReviewRun } from '@prism/shared';

interface InboxTabProps {
  runs: ReviewRun[];
  activeRunId: string | null;
  autopilot: AutopilotStatusResponse | null;
  loading: boolean;
  polling: boolean;
  onRefresh: () => void;
  onPollAutopilot: () => void;
  onSelectRun: (runId: string) => void;
}

export const InboxTab: React.FC<InboxTabProps> = ({
  runs,
  activeRunId,
  autopilot,
  loading,
  polling,
  onRefresh,
  onPollAutopilot,
  onSelectRun
}) => {
  return (
    <div className="mx-auto max-w-3xl space-y-4 px-4 py-4">
      {/* Autopilot Banner */}
      <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-emerald-500/14 text-emerald-600 dark:text-emerald-400">
              <Radio className="h-4 w-4" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <span className="text-sm font-semibold text-[var(--text-primary)]">
                  Autopilot PR Radar
                </span>
                {(autopilot?.unreadCount ?? 0) > 0 && (
                  <span className="rounded-full bg-rose-500 px-2 py-0.5 text-[10px] font-bold text-white">
                    {autopilot?.unreadCount} mới
                  </span>
                )}
              </div>
              <p className="text-xs text-[var(--text-muted)]">
                {autopilot?.traySummary || 'Theo dõi PR & commit mới tự động trên máy chủ Desktop'}
              </p>
            </div>
          </div>

          <button
            type="button"
            disabled={polling}
            onClick={onPollAutopilot}
            className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-xl bg-violet-500/14 px-3 text-xs font-semibold text-violet-700 active:scale-[0.98] disabled:opacity-55 dark:text-violet-300"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${polling ? 'animate-spin' : ''}`} />
            <span>Quét ngay</span>
          </button>
        </div>
      </div>

      {/* Runs Header */}
      <div className="flex items-center justify-between">
        <h2 className="text-xs font-semibold uppercase tracking-wider text-[var(--text-muted)]">
          Phiên Review gần đây ({runs.length})
        </h2>
        <button
          type="button"
          onClick={onRefresh}
          className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
        >
          <RefreshCw className={`h-3 w-3 ${loading ? 'animate-spin' : ''}`} />
          <span>Làm mới</span>
        </button>
      </div>

      {runs.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-[var(--border-subtle)] bg-[var(--bg-surface)]/50 px-5 py-10 text-center">
          <GitPullRequest className="mx-auto mb-2.5 h-8 w-8 text-[var(--text-muted)]" />
          <div className="text-sm font-semibold text-[var(--text-primary)]">
            Chưa có phiên Review nào trên máy chủ
          </div>
          <p className="mt-1 text-xs text-[var(--text-muted)]">
            Mở một PR hoặc bấm &ldquo;Mở PR mẫu&rdquo; trên PrismReview Desktop, danh sách sẽ xuất hiện ngay tại đây.
          </p>
        </div>
      ) : (
        <div className="space-y-2.5">
          {runs.map((run) => {
            const crit = run.summary?.countsBySeverity?.critical ?? 0;
            const high = run.summary?.countsBySeverity?.high ?? 0;
            const broken = run.compilerCheck?.brokenExternalCallers ?? 0;
            const health = run.summary?.healthScore ?? 100;
            const isSelected = run.id === activeRunId;

            return (
              <button
                key={run.id}
                type="button"
                onClick={() => onSelectRun(run.id)}
                className={`flex w-full items-center justify-between gap-3 rounded-2xl border p-3.5 text-left transition-colors active:scale-[0.99] ${
                  isSelected
                    ? 'border-violet-500/45 bg-violet-500/10'
                    : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:bg-[var(--bg-hover)]'
                }`}
              >
                <div className="min-w-0 flex-1 space-y-1.5">
                  <div className="flex items-center gap-2">
                    <span className="truncate text-sm font-semibold text-[var(--text-primary)]">
                      {run.pr.title}
                    </span>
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
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
};
