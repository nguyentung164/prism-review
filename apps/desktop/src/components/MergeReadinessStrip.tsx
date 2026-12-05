import React from 'react';
import { AlertTriangle, CheckCircle2, ShieldAlert, ShieldCheck } from 'lucide-react';
import type { MergeReadinessGate } from '@prism/shared';

interface MergeReadinessStripProps {
  gate: MergeReadinessGate;
  compact?: boolean;
}

export const MergeReadinessStrip: React.FC<MergeReadinessStripProps> = ({
  gate,
  compact = false
}) => {
  return (
    <div
      className={`rounded-xl border transition-colors ${
        gate.ready
          ? 'border-emerald-500/30 bg-emerald-500/[0.06]'
          : 'border-rose-500/35 bg-rose-500/[0.06]'
      } ${compact ? 'p-2.5' : 'p-3'}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          {gate.ready ? (
            <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-500/35 bg-emerald-500/15 px-2.5 py-0.5 text-[11px] font-semibold text-emerald-700 dark:text-emerald-300">
              <ShieldCheck className="h-3.5 w-3.5" />
              Sẵn sàng Merge ✓
            </span>
          ) : (
            <span className="inline-flex items-center gap-1.5 rounded-full border border-rose-500/35 bg-rose-500/15 px-2.5 py-0.5 text-[11px] font-semibold text-rose-700 dark:text-rose-300">
              <ShieldAlert className="h-3.5 w-3.5" />
              Chưa nên Merge · {gate.blockingFailed} chốt chặn
            </span>
          )}
          <span className="text-[11px] text-[var(--text-muted)]">
            {gate.ready
              ? 'Không còn chốt chặn nghiêm trọng — có thể Approve hoặc Comment nhẹ.'
              : 'Khuyên dùng Request Changes cho tới khi xử lý hết chốt chặn.'}
          </span>
        </div>
      </div>

      <div className="mt-2.5 grid grid-cols-1 gap-1.5 sm:grid-cols-2 lg:grid-cols-4">
        {gate.checks.map((check) => {
          const isBlockingFail = check.blocking && !check.passed;
          const isWarn = !check.blocking && !check.passed;
          const isInformative = check.passed && !check.blocking && check.detail.startsWith('Chưa');

          return (
            <div
              key={check.id}
              className={`flex items-start gap-2 rounded-lg border px-2.5 py-1.5 text-[11px] ${
                isBlockingFail
                  ? 'border-rose-500/35 bg-rose-500/10 text-rose-700 dark:text-rose-300'
                  : isWarn
                    ? 'border-amber-500/35 bg-amber-500/10 text-amber-700 dark:text-amber-300'
                    : isInformative
                      ? 'border-[var(--border-hairline)] bg-[var(--bg-surface)]/80 text-[var(--text-secondary)]'
                      : 'border-emerald-500/25 bg-[var(--bg-surface)]/80 text-emerald-700 dark:text-emerald-300'
              }`}
            >
              <span className="mt-0.5 shrink-0">
                {isBlockingFail ? (
                  <AlertTriangle className="h-3.5 w-3.5 text-rose-600 dark:text-rose-400" />
                ) : isWarn ? (
                  <AlertTriangle className="h-3.5 w-3.5 text-amber-600 dark:text-amber-400" />
                ) : (
                  <CheckCircle2
                    className={`h-3.5 w-3.5 ${
                      isInformative
                        ? 'text-[var(--text-muted)]'
                        : 'text-emerald-600 dark:text-emerald-400'
                    }`}
                  />
                )}
              </span>
              <div className="min-w-0 flex-1">
                <div className="truncate font-semibold leading-tight text-[var(--text-primary)]">
                  {check.label}
                </div>
                <div className="mt-0.5 truncate font-mono text-[10px] leading-tight opacity-90">
                  {check.detail}
                </div>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
};
