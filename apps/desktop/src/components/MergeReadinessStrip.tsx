import React from 'react';
import { AlertTriangle, CheckCircle2, MinusCircle, ShieldAlert, ShieldCheck } from 'lucide-react';
import type { MergeReadinessGate, RichMergeReadinessGate } from '@prism/shared';
import type { MergeCheckVisualStatus, RichMergeReadinessCheck } from '../utils/format';

interface MergeReadinessStripProps {
  gate: MergeReadinessGate | RichMergeReadinessGate;
  compact?: boolean;
}

export const MergeReadinessStrip: React.FC<MergeReadinessStripProps> = ({
  gate,
  compact = false
}) => {
  const richGate = gate as Partial<RichMergeReadinessGate>;
  const warningCount =
    typeof richGate.warningCount === 'number'
      ? richGate.warningCount
      : gate.checks.filter((c) => !c.blocking && !c.passed).length;
  const needsCaution =
    gate.ready && (richGate.recommendation === 'review-carefully' || warningCount > 0);

  return (
    <div
      className={`rounded-xl transition-colors ${
        !gate.ready
          ? 'bg-rose-500/[0.08]'
          : needsCaution
            ? 'bg-amber-500/[0.08]'
            : 'bg-emerald-500/[0.08]'
      } ${compact ? 'p-2.5' : 'p-3'}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          {!gate.ready ? (
            <span className="inline-flex items-center gap-1.5 rounded-full bg-rose-500/16 px-2.5 py-0.5 text-[11px] font-semibold text-rose-700 dark:text-rose-300">
              <ShieldAlert className="h-3.5 w-3.5" />
              Chưa nên Merge · {gate.blockingFailed} chốt chặn
            </span>
          ) : needsCaution ? (
            <span className="inline-flex items-center gap-1.5 rounded-full bg-amber-500/16 px-2.5 py-0.5 text-[11px] font-semibold text-amber-700 dark:text-amber-300">
              <AlertTriangle className="h-3.5 w-3.5" />
              Cần Review Kỹ{warningCount > 0 ? ` · ${warningCount} cảnh báo` : ''}
            </span>
          ) : (
            <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-500/16 px-2.5 py-0.5 text-[11px] font-semibold text-emerald-700 dark:text-emerald-300">
              <ShieldCheck className="h-3.5 w-3.5" />
              Sẵn sàng Merge ✓
            </span>
          )}
          <span className="text-[11px] text-[var(--text-muted)]">
            {!gate.ready
              ? 'Khuyên dùng Request Changes cho tới khi xử lý hết chốt chặn.'
              : needsCaution
                ? 'Không có chốt chặn cứng nhưng vẫn còn cảnh báo/lỗi High — nên xem kỹ trước khi Approve.'
                : 'Không còn chốt chặn nghiêm trọng — có thể Approve hoặc Comment nhẹ.'}
          </span>
        </div>
      </div>

      <div className="mt-2.5 grid grid-cols-1 gap-1.5 sm:grid-cols-2 lg:grid-cols-4">
        {gate.checks.map((check) => {
          const explicitStatus = (check as RichMergeReadinessCheck).status;
          const status: MergeCheckVisualStatus =
            explicitStatus ??
            (check.blocking && !check.passed
              ? 'fail'
              : !check.blocking && !check.passed
                ? 'warn'
                : check.passed &&
                    !check.blocking &&
                    (check.detail.startsWith('Chưa') ||
                      check.detail.startsWith('Không áp dụng') ||
                      check.detail.startsWith('Lỗi chạy'))
                  ? check.detail.startsWith('Lỗi chạy')
                    ? 'warn'
                    : 'neutral'
                  : 'pass');

          return (
            <div
              key={check.id}
              title={`${check.label}: ${check.detail}`}
              className={`flex items-start gap-2 rounded-lg px-2.5 py-1.5 text-[11px] ${
                status === 'fail'
                  ? 'bg-rose-500/12 text-rose-700 dark:text-rose-300'
                  : status === 'warn'
                    ? 'bg-amber-500/12 text-amber-800 dark:text-amber-300'
                    : status === 'neutral'
                      ? 'bg-[var(--bg-surface)]/85 text-[var(--text-secondary)]'
                      : 'bg-[var(--bg-surface)]/85 text-emerald-700 dark:text-emerald-300'
              }`}
            >
              <span className="mt-0.5 shrink-0">
                {status === 'fail' ? (
                  <AlertTriangle className="h-3.5 w-3.5 text-rose-600 dark:text-rose-400" />
                ) : status === 'warn' ? (
                  <AlertTriangle className="h-3.5 w-3.5 text-amber-600 dark:text-amber-400" />
                ) : status === 'neutral' ? (
                  <MinusCircle className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                ) : (
                  <CheckCircle2 className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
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
