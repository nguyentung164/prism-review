import React from 'react';
import {
  AlertCircle,
  ArrowUpRight,
  Check,
  CheckCircle2,
  ExternalLink,
  Info,
  RotateCcw,
  X
} from 'lucide-react';

function renderToastActionIcon(label: string): React.ReactNode {
  if (/hoàn tác|undo/i.test(label)) {
    return <RotateCcw className="h-3 w-3" />;
  }
  if (/releases|github|external|liên kết|link/i.test(label)) {
    return <ExternalLink className="h-3 w-3" />;
  }
  if (/cập nhật|áp dụng|xác nhận|chốt|đồng ý/i.test(label)) {
    return <Check className="h-3 w-3" />;
  }
  return <ArrowUpRight className="h-3 w-3" />;
}

export interface ToastAction {
  label: string;
  onClick: () => void;
}

export interface ToastItem {
  id: string;
  kind: 'success' | 'error' | 'info';
  title: string;
  description?: string;
  action?: ToastAction;
}

interface ToastHostProps {
  toasts: ToastItem[];
  onDismiss: (id: string) => void;
}

export const ToastHost: React.FC<ToastHostProps> = React.memo(({ toasts, onDismiss }) => {
  if (toasts.length === 0) return null;

  return (
    <div
      role="region"
      aria-label="Thông báo"
      aria-live="polite"
      aria-atomic="false"
      className="pointer-events-none fixed bottom-14 right-4 z-[90] flex w-88 max-w-[calc(100vw-2rem)] flex-col gap-2"
    >
      {toasts.map((toast) => (
        <div
          key={toast.id}
          role={toast.kind === 'error' ? 'alert' : 'status'}
          className="prism-modal animate-fade-slide-up pointer-events-auto flex items-start gap-2.5 rounded-xl px-3.5 py-2.5"
        >
          {toast.kind === 'success' && (
            <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-700 dark:text-emerald-400" />
          )}
          {toast.kind === 'error' && (
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-700 dark:text-rose-400" />
          )}
          {toast.kind === 'info' && (
            <Info className="mt-0.5 h-4 w-4 shrink-0 text-sky-700 dark:text-sky-400" />
          )}
          <div className="min-w-0 flex-1">
            <div className="text-xs font-semibold text-[var(--text-primary)]">{toast.title}</div>
            {toast.description && (
              <div className="mt-0.5 text-[11px] leading-snug text-[var(--text-secondary)]">
                {toast.description}
              </div>
            )}
            {toast.action && (
              <div className="mt-2">
                <button
                  type="button"
                  onClick={() => {
                    toast.action?.onClick();
                    onDismiss(toast.id);
                  }}
                  className="inline-flex items-center gap-1 rounded-md bg-violet-500/15 px-2 py-0.5 text-[11px] font-semibold text-violet-700 transition-colors hover:bg-violet-500/24 dark:text-violet-300"
                >
                  {renderToastActionIcon(toast.action.label)}
                  {toast.action.label}
                </button>
              </div>
            )}
          </div>
          <button
            type="button"
            onClick={() => onDismiss(toast.id)}
            aria-label="Đóng thông báo"
            title="Đóng thông báo"
            className="rounded p-0.5 text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      ))}
    </div>
  );
});

ToastHost.displayName = 'ToastHost';
