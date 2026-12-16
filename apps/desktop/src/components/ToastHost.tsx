import React from 'react';
import { AnimatePresence, motion } from 'motion/react';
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
import { SPRING_TOAST } from './motion/PrismMotion';
import { parseInlineMarkdown } from '../utils/format';

function renderToastInlineText(text: string): React.ReactNode {
  const segments = parseInlineMarkdown(text);
  if (segments.length === 1 && segments[0].type === 'text') {
    return text;
  }
  return segments.map((seg, idx) => {
    if (seg.type === 'code') {
      return (
        <code
          key={idx}
          className="mx-0.5 rounded bg-[var(--bg-surface-2)] px-1 py-0.5 font-mono text-[0.92em] font-medium text-[var(--text-primary)]"
        >
          {seg.value}
        </code>
      );
    }
    if (seg.type === 'bold') {
      return (
        <strong key={idx} className="font-semibold text-[var(--text-primary)]">
          {seg.value}
        </strong>
      );
    }
    return <React.Fragment key={idx}>{seg.value}</React.Fragment>;
  });
}

function renderToastActionIcon(label: string): React.ReactNode {
  if (/hoàn tác|undo/i.test(label)) {
    return <RotateCcw className="h-3 w-3" />;
  }
  if (/releases|github|external|liên kết|link/i.test(label)) {
    return <ExternalLink className="h-3 w-3" />;
  }
  if (/cập nhật|áp dụng|xác nhận|chấp nhận|chốt|đồng ý/i.test(label)) {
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
  const visibleToasts = toasts.slice(-2);

  return (
    <div
      role="region"
      aria-label="Thông báo"
      aria-live="polite"
      aria-atomic="false"
      className="pointer-events-none fixed bottom-4 left-1/2 z-[90] flex w-[min(92vw,460px)] max-w-[460px] -translate-x-1/2 flex-col gap-1.5"
    >
      <AnimatePresence initial={false} mode="popLayout">
        {visibleToasts.map((toast) => {
          const fullText = toast.description
            ? `${toast.title} — ${toast.description}`
            : toast.title;

          return (
            <motion.div
              key={toast.id}
              layout
              initial={{ opacity: 0, y: 14, scale: 0.96 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: 10, scale: 0.96, transition: { duration: 0.16, ease: 'easeIn' } }}
              transition={SPRING_TOAST}
              role={toast.kind === 'error' ? 'alert' : 'status'}
              className="prism-modal pointer-events-auto flex items-center gap-2.5 rounded-xl px-3 py-2 will-change-transform"
            >
              {toast.kind === 'success' && (
                <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-700 dark:text-emerald-400" />
              )}
              {toast.kind === 'error' && (
                <AlertCircle className="h-4 w-4 shrink-0 text-rose-700 dark:text-rose-400" />
              )}
              {toast.kind === 'info' && (
                <Info className="h-4 w-4 shrink-0 text-sky-700 dark:text-sky-400" />
              )}
              <div
                className="min-w-0 flex-1 truncate text-xs leading-5"
                title={fullText}
              >
                <span className="font-semibold text-[var(--text-primary)]">
                  {renderToastInlineText(toast.title)}
                </span>
                {toast.description && (
                  <>
                    <span className="mx-1.5 text-[var(--text-muted)]" aria-hidden="true">
                      ·
                    </span>
                    <span className="text-[11px] font-normal text-[var(--text-secondary)]">
                      {renderToastInlineText(toast.description)}
                    </span>
                  </>
                )}
              </div>
              {toast.action && (
                <button
                  type="button"
                  onClick={() => {
                    toast.action?.onClick();
                    onDismiss(toast.id);
                  }}
                  className="prism-pressable inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md bg-violet-500/15 px-2 py-1 text-[11px] font-semibold leading-none text-violet-700 transition-colors hover:bg-violet-500/24 dark:text-violet-300"
                >
                  {renderToastActionIcon(toast.action.label)}
                  {toast.action.label}
                </button>
              )}
              <button
                type="button"
                onClick={() => onDismiss(toast.id)}
                aria-label="Đóng thông báo"
                title="Đóng thông báo"
                className="shrink-0 rounded-md p-0.5 text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </motion.div>
          );
        })}
      </AnimatePresence>
    </div>
  );
});

ToastHost.displayName = 'ToastHost';
