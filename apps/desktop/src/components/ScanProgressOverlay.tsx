import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Coins,
  Cpu,
  Dna,
  Eye,
  FileCode2,
  GitPullRequest,
  Loader2,
  PauseCircle,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  XCircle
} from 'lucide-react';
import type { ReviewRun, ScanProgressEvent } from '@prism/shared';
import { formatCompactTokens, formatUsd, PROVIDER_META } from '../utils/format';

interface ScanProgressOverlayProps {
  run: ReviewRun | null;
  progress: ScanProgressEvent | null;
  onCancel: () => void;
  onResume: () => void;
  onViewPartial: () => void;
  onEnterLiveReview: () => void;
  resuming?: boolean;
}

const PIPELINE_STEPS: Array<{
  id: string;
  label: string;
  sub: string;
  stages: ScanProgressEvent['stage'][];
  icon: React.ReactNode;
}> = [
  {
    id: 'fetch',
    label: 'Kéo PR & Lọc nhiễu',
    sub: 'Tách diff, thu gọn lockfile & format-only',
    stages: ['fetching-pr', 'parsing-diff'],
    icon: <GitPullRequest className="h-4 w-4" />
  },
  {
    id: 'dna',
    label: 'Quét Repo DNA',
    sub: 'Lập chỉ mục constant, utils & Golden Patterns',
    stages: ['scanning-dna'],
    icon: <Dna className="h-4 w-4" />
  },
  {
    id: 'deterministic',
    label: 'AST 100%, Trùng lặp & Lệch chuẩn',
    sub: 'Phân tích Angular AST, tìm đẻ thừa & drift',
    stages: ['running-ast', 'checking-duplicates', 'checking-consistency'],
    icon: <FileCode2 className="h-4 w-4" />
  },
  {
    id: 'ai',
    label: 'Chạy Batch AI Claude/Codex',
    sub: 'Soi sâu logic nghiệp vụ, race condition & bảo mật',
    stages: ['running-ai-batches'],
    icon: <Sparkles className="h-4 w-4" />
  },
  {
    id: 'verify',
    label: 'Xác thực dòng & Tổng hợp',
    sub: 'Kiểm chứng chính xác line diff trước khi hiển thị',
    stages: ['verifying', 'completed'],
    icon: <ShieldCheck className="h-4 w-4" />
  }
];

function inferStepIndex(
  stage?: ScanProgressEvent['stage'],
  run?: ReviewRun | null
): number {
  if (stage) {
    for (let i = 0; i < PIPELINE_STEPS.length; i++) {
      if (PIPELINE_STEPS[i].stages.includes(stage)) return i;
    }
    if (stage === 'paused-rate-limit') return 3;
    if (stage === 'error') {
      if (run && run.checkpoints.length > 0) return 3;
      if (run && (run.findings.length > 0 || run.units.length > 0)) return 2;
      if (run?.repoDnaSummary) return 1;
      return 0;
    }
  }
  if (run) {
    if (run.status === 'completed') return 4;
    if (run.status === 'paused-rate-limit') return 3;
    if (run.status === 'failed' || run.status === 'cancelled') {
      if (run.checkpoints.length > 0) return 3;
      if (run.findings.length > 0 || run.units.length > 0) return 2;
      if (run.repoDnaSummary) return 1;
      return 0;
    }
  }
  return 0;
}

export const ScanProgressOverlay: React.FC<ScanProgressOverlayProps> = ({
  run,
  progress,
  onCancel,
  onResume,
  onViewPartial,
  onEnterLiveReview,
  resuming = false
}) => {
  const [confirmingCancel, setConfirmingCancel] = useState(false);
  const [resumeSubmitted, setResumeSubmitted] = useState(false);

  useEffect(() => {
    setConfirmingCancel(false);
    setResumeSubmitted(false);
  }, [run?.id]);

  useEffect(() => {
    if (!confirmingCancel) return;
    const timer = window.setTimeout(() => setConfirmingCancel(false), 4500);
    return () => window.clearTimeout(timer);
  }, [confirmingCancel]);

  const hasActiveRunningStage = Boolean(
    progress?.stage &&
      progress.stage !== 'completed' &&
      progress.stage !== 'paused-rate-limit' &&
      progress.stage !== 'error'
  );
  const isPaused =
    progress?.stage === 'paused-rate-limit' ||
    (!hasActiveRunningStage && run?.status === 'paused-rate-limit');
  const isError =
    progress?.stage === 'error' || (!hasActiveRunningStage && run?.status === 'failed');
  const isCompleted =
    progress?.stage === 'completed' || (!hasActiveRunningStage && run?.status === 'completed');

  useEffect(() => {
    if (!isPaused) {
      setResumeSubmitted(false);
    }
  }, [isPaused]);

  const canStreamEarly =
    !isPaused &&
    !isError &&
    !isCompleted &&
    (progress?.stage === 'running-ai-batches' || progress?.stage === 'verifying');
  const currentIdx = inferStepIndex(progress?.stage, run);
  const checkpoints = run?.checkpoints ?? [];
  const completedCheckpoints = checkpoints.filter((c) => c.status === 'completed').length;
  const fallbackPausedPercent =
    checkpoints.length > 0
      ? Math.min(95, Math.round(55 + (completedCheckpoints / checkpoints.length) * 35))
      : 70;
  const rawPercent = Math.max(
    0,
    Math.min(
      100,
      Math.round(
        progress?.percent ?? (isCompleted ? 100 : isPaused ? fallbackPausedPercent : 12)
      )
    )
  );
  const percent = isCompleted ? 100 : Math.min(99, rawPercent);

  const findingsCount = progress?.findingsSoFar ?? run?.findings.length ?? 0;
  const totalFiles = run?.summary.totalFiles ?? 0;
  const noiseCollapsed = run?.summary.noiseFilesCollapsed ?? 0;
  const liveAiUsage = progress?.aiUsage ?? run?.aiUsage;
  const liveAiTokens = (liveAiUsage?.inputTokens ?? 0) + (liveAiUsage?.outputTokens ?? 0);

  return (
    <div className="prism-aura relative flex flex-1 items-center justify-center overflow-y-auto p-6">
      <div className="prism-modal animate-fade-slide-up w-full max-w-2xl rounded-2xl p-6">
        {/* Header */}
        <div className="flex items-start justify-between gap-4">
          <div className="flex items-center gap-3">
            <div
              className={`flex h-11 w-11 items-center justify-center rounded-xl ${
                isPaused
                  ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                  : isError
                    ? 'bg-rose-500/15 text-rose-700 dark:text-rose-300'
                    : 'bg-violet-500/15 text-violet-700 dark:text-violet-300'
              }`}
            >
              {isPaused ? (
                <PauseCircle className="h-5 w-5" />
              ) : isError ? (
                <AlertTriangle className="h-5 w-5" />
              ) : (
                <Cpu className="animate-prism-pulse h-5 w-5" />
              )}
            </div>
            <div>
              <h2 className="text-base font-semibold text-[var(--text-primary)]">
                {isPaused
                  ? 'Tạm dừng tại Checkpoint (Giới hạn Rate Limit)'
                  : isError
                    ? 'Quá trình phân tích gặp sự cố'
                    : 'Đang phân tích Pull Request'}
              </h2>
              <p className="mt-0.5 text-xs text-[var(--text-secondary)]">
                {run
                  ? `${run.repoName} · ${run.pr.number ? `#${run.pr.number} ` : ''}${run.pr.title}`
                  : progress?.message || 'Đang khởi tạo pipeline...'}
              </p>
            </div>
          </div>

          <div className="text-right">
            <div className="font-mono text-2xl font-bold tracking-tight text-[var(--text-primary)] tabular-nums">
              {percent}%
            </div>
            {run && (
              <div className="text-[10px] font-medium text-[var(--text-muted)]">
                {PROVIDER_META[run.provider].shortLabel}
              </div>
            )}
          </div>
        </div>

        {/* Sleek Progress Bar */}
        <div className="mt-5 h-2 w-full overflow-hidden rounded-full bg-[var(--bg-surface-2)]">
          <div
            className={`h-full rounded-full transition-all duration-500 ${
              isPaused
                ? 'bg-gradient-to-r from-amber-500 to-orange-400'
                : isError
                  ? 'bg-rose-500'
                  : 'bg-gradient-to-r from-violet-500 via-indigo-400 to-cyan-400'
            }`}
            style={{ width: `${Math.max(4, percent)}%` }}
          />
        </div>

        {/* Live Status Message */}
        <div className="mt-2.5 flex items-center justify-between gap-2 text-xs">
          <span className="truncate font-medium text-[var(--text-primary)]">
            {progress?.message || run?.error || 'Đang chuẩn bị dữ liệu...'}
          </span>
          {progress?.detail && (
            <span className="shrink-0 font-mono text-[11px] text-[var(--text-muted)]">
              {progress.detail}
            </span>
          )}
        </div>

        {/* Ticking Counters */}
        <div className="mt-5 grid grid-cols-3 gap-2.5">
          <StatBox
            label="Files phân tích"
            value={totalFiles > 0 ? totalFiles : '—'}
            tone="text-[var(--text-primary)]"
          />
          <StatBox
            label="Nhiễu đã thu gọn"
            value={noiseCollapsed > 0 ? noiseCollapsed : '0'}
            tone="text-cyan-700 dark:text-cyan-300"
          />
          <StatBox
            label="Vấn đề phát hiện"
            value={findingsCount}
            tone="text-amber-700 dark:text-amber-300"
          />
        </div>

        {/* Live AI Token & Cost Ticker (appears during AI batches) */}
        {liveAiUsage && (liveAiTokens > 0 || liveAiUsage.cachedUnits > 0 || liveAiUsage.savedInputTokens > 0) && (
          <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded-xl bg-violet-500/10 px-3.5 py-2 text-[11px]">
            <div className="flex items-center gap-2 font-mono tabular-nums text-[var(--text-primary)]">
              <Coins className="h-3.5 w-3.5 shrink-0 text-violet-700 dark:text-violet-300" />
              <span className="font-semibold">{formatCompactTokens(liveAiTokens)} tok</span>
              <span className="text-[var(--text-muted)]">·</span>
              <span className="font-semibold text-violet-700 dark:text-violet-300">
                {formatUsd(liveAiUsage.costUsd)}
              </span>
              {liveAiUsage.cachedUnits > 0 && (
                <span className="rounded-full bg-cyan-500/15 px-1.5 py-0 text-[10px] font-semibold text-cyan-700 dark:text-cyan-300">
                  {liveAiUsage.cachedUnits} cache
                </span>
              )}
            </div>
            {liveAiUsage.savedInputTokens > 0 && (
              <span className="font-mono text-[10.5px] font-medium tabular-nums text-emerald-700 dark:text-emerald-300">
                Đã tiết kiệm {formatCompactTokens(liveAiUsage.savedInputTokens)} tok ({formatUsd(liveAiUsage.savedCostUsd)})
              </span>
            )}
          </div>
        )}

        {/* 5-Stage Pipeline Stepper */}
        <div className="mt-5 flex flex-col gap-1.5">
          {PIPELINE_STEPS.map((step, idx) => {
            const done = idx < currentIdx || isCompleted;
            const active = idx === currentIdx && !isPaused && !isError && !isCompleted;
            const pausedHere = idx === currentIdx && isPaused;
            const failedHere = idx === currentIdx && isError;

            return (
              <div
                key={step.id}
                className={`flex items-center gap-3 rounded-xl px-3.5 py-2.5 transition-all ${
                  active
                    ? 'bg-violet-500/12'
                    : pausedHere
                      ? 'bg-amber-500/12'
                      : failedHere
                        ? 'bg-rose-500/12'
                        : done
                          ? 'bg-emerald-500/[0.07]'
                          : 'bg-[var(--bg-canvas)]/55 opacity-60'
                }`}
              >
                <div
                  className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-lg ${
                    done
                      ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                      : active
                        ? 'bg-violet-500/20 text-violet-700 dark:text-violet-300'
                        : pausedHere
                          ? 'bg-amber-500/20 text-amber-700 dark:text-amber-300'
                          : failedHere
                            ? 'bg-rose-500/20 text-rose-700 dark:text-rose-300'
                            : 'bg-[var(--bg-surface-2)] text-[var(--text-muted)]'
                  }`}
                >
                  {done ? (
                    <CheckCircle2 className="h-4 w-4" />
                  ) : active ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : failedHere ? (
                    <AlertTriangle className="h-4 w-4" />
                  ) : (
                    step.icon
                  )}
                </div>
                <div className="min-w-0 flex-1">
                  <div className="text-xs font-semibold text-[var(--text-primary)]">
                    {idx + 1}. {step.label}
                  </div>
                  <div className="text-[11px] text-[var(--text-muted)]">{step.sub}</div>
                </div>
                <span className="shrink-0 font-mono text-[10px] font-medium text-[var(--text-muted)]">
                  {done
                    ? 'Xong'
                    : active
                      ? 'Đang chạy'
                      : pausedHere
                        ? 'Tạm dừng'
                        : failedHere
                          ? 'Lỗi'
                          : 'Chờ'}
                </span>
              </div>
            );
          })}
        </div>

        {/* Batch Checkpoints Grid */}
        {checkpoints.length > 0 && (
          <div className="mt-4">
            <div className="mb-2 flex items-center justify-between text-[11px] font-medium text-[var(--text-muted)]">
              <span>Tiến độ AI Batch Checkpoints</span>
              <span className="font-mono tabular-nums">
                {checkpoints.filter((c) => c.status === 'completed').length}/{checkpoints.length} batch
              </span>
            </div>
            <div className="grid max-h-32 grid-cols-2 gap-1.5 overflow-y-auto pr-1">
              {checkpoints.map((cp) => (
                <div
                  key={cp.batchId}
                  className="flex items-center justify-between gap-2 rounded-lg bg-[var(--bg-canvas)]/60 px-2.5 py-1.5 text-[11px]"
                >
                  <div className="min-w-0">
                    <div className="truncate font-medium text-[var(--text-primary)]">
                      {cp.auditorName}
                    </div>
                    <div className="font-mono text-[10px] text-[var(--text-muted)]">
                      {cp.provider === 'claude-cli' ? 'Claude' : 'Codex'} · {cp.unitIds.length} units
                      {cp.cached
                        ? ' · Cache (0 tok)'
                        : cp.inputTokens || cp.outputTokens
                          ? ` · ${formatCompactTokens((cp.inputTokens ?? 0) + (cp.outputTokens ?? 0))} · ${formatUsd(cp.costUsd ?? 0)}`
                          : ''}
                    </div>
                  </div>
                  <span
                    className={`shrink-0 rounded-full px-1.5 py-0.5 font-mono text-[10px] font-medium ${
                      cp.status === 'completed'
                        ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                        : cp.status === 'running'
                          ? 'bg-violet-500/15 text-violet-700 dark:text-violet-300'
                          : cp.status === 'paused-rate-limit'
                            ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                            : cp.status === 'failed'
                              ? 'bg-rose-500/15 text-rose-700 dark:text-rose-300'
                              : 'bg-slate-500/15 text-slate-700 dark:text-slate-300'
                    }`}
                  >
                    {cp.status === 'completed'
                      ? `${cp.findingsCount} lỗi`
                      : cp.status === 'running'
                        ? 'chạy...'
                        : cp.status === 'paused-rate-limit'
                          ? 'rate limit'
                          : cp.status}
                  </span>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Footer Actions */}
        <div className="mt-6 flex items-center justify-between gap-3 pt-2">
          {isPaused ? (
            <>
              <button
                type="button"
                onClick={onViewPartial}
                className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--bg-surface-2)] px-3.5 py-2 text-xs font-medium text-[var(--text-primary)] transition-colors hover:brightness-105"
              >
                <Eye className="h-3.5 w-3.5" />
                Xem kết quả hiện có
              </button>
              <button
                type="button"
                disabled={resuming || resumeSubmitted}
                onClick={() => {
                  if (resuming || resumeSubmitted) return;
                  setResumeSubmitted(true);
                  onResume();
                }}
                className="prism-btn-glow inline-flex items-center gap-1.5 rounded-xl px-4 py-2 text-xs font-semibold disabled:cursor-not-allowed disabled:opacity-50"
              >
                {resuming || resumeSubmitted ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <RotateCcw className="h-3.5 w-3.5" />
                )}
                Tiếp tục từ Checkpoint
              </button>
            </>
          ) : isError ? (
            <>
              <span className="text-xs text-rose-700 dark:text-rose-300">
                {run?.error || progress?.message || 'Đã xảy ra lỗi không mong muốn'}
              </span>
              <button
                type="button"
                onClick={onCancel}
                className="rounded-xl bg-[var(--bg-surface-2)] px-4 py-2 text-xs font-semibold text-[var(--text-primary)] transition-colors hover:brightness-105"
              >
                Quay lại
              </button>
            </>
          ) : (
            <div className="flex w-full flex-wrap items-center justify-between gap-2.5">
              {canStreamEarly ? (
                <button
                  type="button"
                  onClick={onEnterLiveReview}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-violet-500/15 px-3.5 py-2 text-xs font-semibold text-violet-700 transition-colors hover:bg-violet-500/24 dark:text-violet-200"
                >
                  <Eye className="h-3.5 w-3.5" />
                  <span>Vào review trước (AI đang chạy nền)</span>
                  <ArrowRight className="h-3.5 w-3.5" />
                </button>
              ) : (
                <span className="text-[11px] text-[var(--text-muted)]">
                  Mọi batch AI đều lưu checkpoint tự động — không bao giờ mất công nếu chạm giới hạn sub.
                </span>
              )}

              {confirmingCancel ? (
                <div className="flex shrink-0 items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => setConfirmingCancel(false)}
                    className="rounded-xl bg-[var(--bg-surface-2)] px-2.5 py-1.5 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:text-[var(--text-primary)]"
                  >
                    Giữ lại
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setConfirmingCancel(false);
                      onCancel();
                    }}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-rose-500/22 px-3.5 py-1.5 text-xs font-semibold text-rose-700 transition-colors hover:bg-rose-500/32 dark:text-rose-200"
                  >
                    <XCircle className="h-3.5 w-3.5" />
                    Xác nhận hủy?
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => setConfirmingCancel(true)}
                  className="inline-flex shrink-0 items-center gap-1.5 rounded-xl bg-rose-500/12 px-3.5 py-1.5 text-xs font-medium text-rose-700 transition-colors hover:bg-rose-500/22 dark:text-rose-300"
                >
                  <XCircle className="h-3.5 w-3.5" />
                  Hủy phiên
                </button>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

const StatBox: React.FC<{ label: string; value: number | string; tone: string }> = ({
  label,
  value,
  tone
}) => (
  <div className="rounded-xl bg-[var(--bg-canvas)]/60 px-3.5 py-2.5">
    <div className="text-[10px] font-medium uppercase tracking-wider text-[var(--text-muted)]">
      {label}
    </div>
    <div className={`mt-1 font-mono text-lg font-bold tabular-nums ${tone}`}>{value}</div>
  </div>
);
