import { useEffect, useState } from 'react';
import { motion, useReducedMotion } from 'motion/react';
import type { ScanProgressEvent } from '@prism/shared';
import { AnimatedNumber, EASE_OUT_EXPO } from './PrismMotion';

const stageBands: Partial<Record<ScanProgressEvent['stage'], { limit: number; seconds: number }>> = {
  'fetching-pr': { limit: 14, seconds: 11 },
  'parsing-diff': { limit: 24, seconds: 8 },
  'scanning-dna': { limit: 41, seconds: 15 },
  'running-ast': { limit: 51, seconds: 10 },
  'checking-duplicates': { limit: 61, seconds: 13 },
  'checking-consistency': { limit: 65, seconds: 10 },
  'running-ai-batches': { limit: 92, seconds: 32 },
  verifying: { limit: 98, seconds: 12 }
};

interface ScanProgressMeterProps {
  percent: number;
  progress: ScanProgressEvent | null;
  state: 'running' | 'paused' | 'error' | 'complete';
}

export function ScanProgressMeter({ percent, progress, state }: ScanProgressMeterProps) {
  const reduced = useReducedMotion();
  const running = state === 'running';
  const milestone = progress?.timestamp;
  const [clock, setClock] = useState(() => Date.now());
  const [openedAt] = useState(clock);
  const milestoneTime = milestone ? Date.parse(milestone) : openedAt;

  useEffect(() => {
    if (!running) return;
    const tick = () => setClock(Date.now());
    tick();
    const timer = window.setInterval(tick, 500);
    return () => window.clearInterval(timer);
  }, [running, milestone]);

  const seconds = Number.isFinite(milestoneTime)
    ? Math.max(0, (clock - milestoneTime) / 1000)
    : 0;
  const band = stageBands[progress?.stage ?? 'fetching-pr'];
  const nextBatch = progress?.totalBatches && progress.completedBatches !== undefined
    && progress.completedBatches < progress.totalBatches
    ? Math.round(66 + 24 * (progress.completedBatches + 1) / progress.totalBatches) - 1
    : undefined;
  const limit = band
    ? Math.min(
        band.limit,
        progress?.runId && progress.runId !== 'pending' ? band.limit : 4,
        progress?.stage === 'running-ai-batches' ? nextBatch ?? percent + 2 : band.limit
      )
    : percent;
  // The lighter segment is an activity estimate. Only events can advance the solid fill.
  const estimate = running && band && !reduced
    ? percent + Math.max(0, limit - percent) * (1 - Math.exp(-seconds / band.seconds))
    : percent;
  const wholeSeconds = Math.floor(seconds);
  const age = `${Math.floor(wholeSeconds / 60)}:${String(wholeSeconds % 60).padStart(2, '0')}`;

  return (
    <div className="mt-6" data-scan-meter={state}>
      <div className="mb-2 flex items-end justify-between gap-2">
        <span className="text-xs font-medium text-[var(--text-secondary)]">
          {running ? 'Tiến độ engine xác nhận' : 'Tiến độ quét'}
        </span>
        <span aria-hidden="true" className="font-mono text-2xl font-semibold leading-none tracking-tight tabular-nums text-[var(--text-primary)]">
          <AnimatedNumber value={percent} durationMs={state === 'complete' ? 220 : 300} format={(value) => `${Math.round(value)}%`} />
        </span>
      </div>
      <div
        role="progressbar"
        aria-label="Tiến độ quét PR"
        aria-valuenow={percent}
        className="scan-meter-track"
      >
        {running && (
          <motion.div
            aria-hidden="true"
            className="scan-meter-estimate"
            data-scan-estimate
            initial={false}
            animate={{ width: `${estimate}%` }}
            transition={{ duration: reduced ? 0 : 0.5, ease: 'linear' }}
          />
        )}
        <motion.div
          aria-hidden="true"
          className="scan-meter-fill"
          initial={false}
          animate={{ width: `${percent}%` }}
          transition={{ duration: reduced ? 0 : 0.4, ease: EASE_OUT_EXPO }}
        />
      </div>
      {running && (
        <div className="mt-2 flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-[11px] text-[var(--text-muted)]">
          <span className="inline-flex items-center gap-1.5">
            <span aria-hidden="true" className="scan-meter-dot" />
            {seconds >= 15 ? 'Đang chờ mốc tiếp theo từ engine' : 'Đang xử lý'}
            <span className="font-mono tabular-nums" title="Thời gian kể từ mốc tiến độ gần nhất">{age}</span>
          </span>
          {estimate - percent >= 0.5 && (
            <span className="inline-flex items-center gap-1.5">
              <span aria-hidden="true" className="scan-meter-legend" />
              Đoạn mờ là ước tính
            </span>
          )}
        </div>
      )}
    </div>
  );
}
