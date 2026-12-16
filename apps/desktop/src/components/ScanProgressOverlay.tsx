import React, { useEffect, useRef, useState } from 'react';
import { motion } from 'motion/react';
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
import type { ReviewProvider, ReviewRun, ScanProgressEvent } from '@prism/shared';
import { formatCompactTokens, formatUsd, PROVIDER_META } from '../utils/format';
import { AiBadge } from './AiBadge';
import {
  AnimatedNumber,
  AnimatedProgressBar,
  SPRING_MODAL,
  staggerDelay
} from './motion/PrismMotion';

export interface PendingScanMeta {
  repoName: string;
  targetLabel: string;
  provider?: ReviewProvider;
  isResume?: boolean;
  baselinePercent?: number;
  completedBatches?: number;
  totalBatches?: number;
}

interface ScanProgressOverlayProps {
  run: ReviewRun | null;
  progress: ScanProgressEvent | null;
  pendingMeta?: PendingScanMeta | null;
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
  usesAi?: boolean;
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
    sub: 'Phân tích AST, tìm trùng lặp & lệch chuẩn',
    stages: ['running-ast', 'checking-duplicates', 'checking-consistency'],
    icon: <FileCode2 className="h-4 w-4" />
  },
  {
    id: 'ai',
    label: 'Chạy Batch AI Claude/Codex',
    sub: 'Soi sâu logic nghiệp vụ, race condition & bảo mật',
    stages: ['running-ai-batches'],
    icon: <Sparkles className="h-4 w-4" />,
    usesAi: true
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
  pendingMeta = null,
  onCancel,
  onResume,
  onViewPartial,
  onEnterLiveReview,
  resuming = false
}) => {
  const [confirmingCancel, setConfirmingCancel] = useState(false);
  const [resumeSubmitted, setResumeSubmitted] = useState(false);
  const wasResumingRef = useRef(false);
  const maxPercentRef = useRef<{ key: string; value: number }>({ key: '', value: 0 });

  // Never display an older activeRun's repo/PR title or counters while starting a new scan
  const runMatchesProgress =
    Boolean(run) &&
    (!progress || (progress.runId !== 'pending' && run!.id === progress.runId));
  const activeOverlayRun = runMatchesProgress ? run : null;

  useEffect(() => {
    setConfirmingCancel(false);
    setResumeSubmitted(false);
    wasResumingRef.current = false;
  }, [activeOverlayRun?.id]);

  useEffect(() => {
    if (wasResumingRef.current && !resuming) {
      setResumeSubmitted(false);
    }
    wasResumingRef.current = resuming;
  }, [resuming]);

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
    (!hasActiveRunningStage && activeOverlayRun?.status === 'paused-rate-limit');
  const isError =
    progress?.stage === 'error' || (!hasActiveRunningStage && activeOverlayRun?.status === 'failed');
  const isCompleted =
    progress?.stage === 'completed' ||
    (!hasActiveRunningStage && activeOverlayRun?.status === 'completed');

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
  const isResumeFlow = Boolean(pendingMeta?.isResume || resumeSubmitted);
  const inferredStepIdx = inferStepIndex(progress?.stage, activeOverlayRun);
  const currentIdx =
    isResumeFlow && !isError && !isCompleted ? Math.max(3, inferredStepIdx) : inferredStepIdx;
  const checkpoints = activeOverlayRun?.checkpoints ?? [];
  const completedCheckpoints = checkpoints.filter((c) => c.status === 'completed').length;
  const liveTotalBatches = Math.max(
    progress?.totalBatches ?? 0,
    pendingMeta?.totalBatches ?? 0,
    checkpoints.length
  );
  const liveCompletedBatches = Math.min(
    liveTotalBatches,
    Math.max(
      progress?.completedBatches ?? 0,
      pendingMeta?.completedBatches ?? 0,
      completedCheckpoints
    )
  );
  const fallbackPausedPercent =
    liveTotalBatches > 0
      ? Math.min(95, Math.round(55 + (liveCompletedBatches / liveTotalBatches) * 35))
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

  const trackingKey =
    activeOverlayRun?.id ??
    (progress?.runId && progress.runId !== 'pending'
      ? progress.runId
      : `pending:${pendingMeta?.repoName ?? ''}:${pendingMeta?.targetLabel ?? ''}:${pendingMeta?.isResume ? 'resume' : 'new'}`);
  if (maxPercentRef.current.key !== trackingKey) {
    const seeded = isResumeFlow
      ? Math.max(
          pendingMeta?.baselinePercent ?? 0,
          isPaused ? fallbackPausedPercent : 0,
          maxPercentRef.current.value
        )
      : 0;
    maxPercentRef.current = { key: trackingKey, value: seeded };
  }
  const resumeFloor = isResumeFlow
    ? Math.max(
        pendingMeta?.baselinePercent ?? 0,
        liveTotalBatches > 0 ? fallbackPausedPercent : 0
      )
    : 0;
  const candidatePercent = Math.max(rawPercent, resumeFloor);
  if (!isError && candidatePercent > maxPercentRef.current.value) {
    maxPercentRef.current.value = candidatePercent;
  }
  const percent = isCompleted
    ? 100
    : isError
      ? Math.min(99, rawPercent)
      : Math.min(99, Math.max(candidatePercent, maxPercentRef.current.value));

  const findingsCount = progress?.findingsSoFar ?? activeOverlayRun?.findings.length ?? 0;
  const totalFiles = activeOverlayRun?.summary.totalFiles ?? 0;
  const noiseCollapsed = activeOverlayRun?.summary.noiseFilesCollapsed ?? 0;
  const liveAiUsage = progress?.aiUsage ?? activeOverlayRun?.aiUsage;
  const liveAiTokens = (liveAiUsage?.inputTokens ?? 0) + (liveAiUsage?.outputTokens ?? 0);
  const displayProvider = activeOverlayRun?.provider ?? pendingMeta?.provider;
  const runUsesAi = displayProvider ? PROVIDER_META[displayProvider].usesAi : true;
  const aiStepBadgeLabel =
    displayProvider === 'codex-cli'
      ? 'AI · Codex'
      : displayProvider === 'claude-cli'
        ? 'AI · Claude'
        : displayProvider === 'both'
          ? 'AI · Kép'
          : 'AI';

  return (
    <div className="prism-aura relative flex flex-1 items-center justify-center overflow-y-auto p-6">
      <motion.div
        initial={{ opacity: 0, scale: 0.975, y: 12 }}
        animate={{ opacity: 1, scale: 1, y: 0 }}
        transition={SPRING_MODAL}
        className="prism-modal w-full max-w-2xl rounded-2xl p-6 will-change-transform"
      >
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
                {activeOverlayRun
                  ? `${activeOverlayRun.repoName} · ${
                      activeOverlayRun.pr.number &&
                      !new RegExp(`^(?:PR\\s*)?#${activeOverlayRun.pr.number}\\b`, 'i').test(
                        activeOverlayRun.pr.title.trim()
                      )
                        ? `#${activeOverlayRun.pr.number} `
                        : ''
                    }${activeOverlayRun.pr.title}`
                  : pendingMeta
                    ? `${pendingMeta.repoName} · ${pendingMeta.targetLabel}`
                    : progress?.message || 'Đang khởi tạo pipeline...'}
              </p>
            </div>
          </div>

          <div className="text-right">
            <div className="font-mono text-2xl font-bold tracking-tight text-[var(--text-primary)] tabular-nums">
              <AnimatedNumber value={percent} durationMs={340} format={(n) => `${Math.round(n)}%`} />
            </div>
            {displayProvider && (
              <div className="mt-1 flex justify-end">
                {PROVIDER_META[displayProvider].usesAi ? (
                  <AiBadge
                    size="sm"
                    label={
                      displayProvider === 'both'
                        ? 'AI · Claude + Codex'
                        : `AI · ${PROVIDER_META[displayProvider].shortLabel}`
                    }
                  />
                ) : (
                  <AiBadge size="sm" variant="local" label="AST Only · 0 AI" />
                )}
              </div>
            )}
          </div>
        </div>

        {/* Sleek Progress Bar */}
        <div className="mt-5">
          <AnimatedProgressBar
            percent={Math.max(4, percent)}
            heightClassName="h-2"
            sheen={!isPaused && !isError && !isCompleted}
            barClassName={
              isPaused
                ? 'bg-gradient-to-r from-amber-500 to-orange-400'
                : isError
                  ? 'bg-rose-500'
                  : 'bg-gradient-to-r from-violet-500 via-indigo-400 to-cyan-400'
            }
          />
        </div>

        {/* Live Status Message */}
        <div className="mt-2.5 flex items-center justify-between gap-2 text-xs">
          <span className="truncate font-medium text-[var(--text-primary)]">
            {progress?.message || activeOverlayRun?.error || 'Đang chuẩn bị dữ liệu...'}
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
              <motion.div
                key={step.id}
                initial={{ opacity: 0, x: -6 }}
                animate={{ opacity: 1, x: 0 }}
                transition={{ delay: staggerDelay(idx, 0.04, 0.16), duration: 0.2 }}
                className={`flex items-center gap-3 rounded-xl px-3.5 py-2.5 transition-colors duration-200 ${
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
                  <div className="flex flex-wrap items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
                    <span>
                      {idx + 1}. {step.label}
                    </span>
                    {step.usesAi &&
                      (runUsesAi ? (
                        <AiBadge size="xs" label={aiStepBadgeLabel} />
                      ) : (
                        <AiBadge
                          size="xs"
                          variant="local"
                          label="Bỏ qua · 0 AI"
                          title="Chế độ AST Only không chạy bước AI này"
                        />
                      ))}
                  </div>
                  <div className="text-[11px] text-[var(--text-muted)]">{step.sub}</div>
                </div>
                <span className="shrink-0 font-mono text-[10px] font-medium tabular-nums text-[var(--text-muted)]">
                  {step.usesAi && !runUsesAi
                    ? 'Bỏ qua'
                    : done
                      ? step.id === 'ai' && liveTotalBatches > 0
                        ? `${liveCompletedBatches}/${liveTotalBatches} batch`
                        : 'Xong'
                      : active
                        ? step.id === 'ai' && liveTotalBatches > 0
                          ? `${liveCompletedBatches}/${liveTotalBatches} batch`
                          : 'Đang chạy'
                        : pausedHere
                          ? step.id === 'ai' && liveTotalBatches > 0
                            ? `Tạm dừng (${liveCompletedBatches}/${liveTotalBatches})`
                            : 'Tạm dừng'
                          : failedHere
                            ? 'Lỗi'
                            : 'Chờ'}
                </span>
              </motion.div>
            );
          })}
        </div>

        {/* Batch Checkpoints Grid / Live Batch Counter */}
        {(checkpoints.length > 0 || liveTotalBatches > 0) && (
          <div className="mt-4">
            <div className="mb-2 flex items-center justify-between text-[11px] font-medium text-[var(--text-muted)]">
              <span>Tiến độ AI Batch Checkpoints</span>
              <span className="font-mono tabular-nums">
                {liveCompletedBatches}/{liveTotalBatches} batch
              </span>
            </div>
            {checkpoints.length > 0 ? (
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
            ) : (
              <div className="rounded-xl bg-[var(--bg-canvas)]/60 px-3 py-2">
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--bg-surface-2)]">
                  <div
                    className="h-full rounded-full bg-gradient-to-r from-violet-500 to-cyan-400 transition-all duration-300"
                    style={{
                      width: `${Math.max(
                        liveCompletedBatches > 0 ? 6 : 2,
                        Math.round((liveCompletedBatches / Math.max(1, liveTotalBatches)) * 100)
                      )}%`
                    }}
                  />
                </div>
              </div>
            )}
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
                {activeOverlayRun?.error || progress?.message || 'Đã xảy ra lỗi không mong muốn'}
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
                  {runUsesAi
                    ? 'Mọi batch AI đều lưu checkpoint tự động — không bao giờ mất công nếu chạm giới hạn sub.'
                    : 'Chế độ AST Only chạy 100% cục bộ — không gọi AI, không tốn quota.'}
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
                    className="prism-pressable inline-flex items-center gap-1.5 rounded-xl bg-rose-500/22 px-3.5 py-1.5 text-xs font-semibold text-rose-700 transition-colors hover:bg-rose-500/32 dark:text-rose-200"
                  >
                    <XCircle className="h-3.5 w-3.5" />
                    Xác nhận hủy?
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => setConfirmingCancel(true)}
                  className="prism-pressable inline-flex shrink-0 items-center gap-1.5 rounded-xl bg-rose-500/12 px-3.5 py-1.5 text-xs font-medium text-rose-700 transition-colors hover:bg-rose-500/22 dark:text-rose-300"
                >
                  <XCircle className="h-3.5 w-3.5" />
                  Hủy phiên
                </button>
              )}
            </div>
          )}
        </div>
      </motion.div>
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
