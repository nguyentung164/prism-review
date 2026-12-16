import React, { useEffect } from 'react';
import { CheckCircle2, Info, Loader2, X } from 'lucide-react';
import { MotionModal } from './motion/PrismMotion';
import { parseInlineMarkdown } from '../utils/format';

const INLINE_HOME_PATH_RE = /(~\/[^\s,;:()[\]"']+)/g;
const SHORT_INLINE_TOKEN_MAX_LEN = 36;

function inlineCodeClass(token: string): string {
  const wrapClass =
    token.length <= SHORT_INLINE_TOKEN_MAX_LEN
      ? 'whitespace-nowrap'
      : 'break-words [overflow-wrap:anywhere]';
  return `rounded-md bg-[var(--bg-surface-2)] px-1.5 py-0.5 font-mono text-[11px] font-medium text-[var(--text-primary)] ${wrapClass}`;
}

function renderInlinePaths(text: string, keyPrefix: string): React.ReactNode {
  INLINE_HOME_PATH_RE.lastIndex = 0;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  const nodes: React.ReactNode[] = [];
  let partIdx = 0;

  while ((match = INLINE_HOME_PATH_RE.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(
        <React.Fragment key={`${keyPrefix}-t-${partIdx++}`}>
          {text.slice(lastIndex, match.index)}
        </React.Fragment>
      );
    }
    let token = match[0];
    let trailing = '';
    while (token.length > 2 && token.endsWith('.') && !token.endsWith('/.')) {
      trailing = `.${trailing}`;
      token = token.slice(0, -1);
    }
    nodes.push(
      <code key={`${keyPrefix}-p-${partIdx++}`} className={inlineCodeClass(token)}>
        {token}
      </code>
    );
    if (trailing) {
      nodes.push(
        <React.Fragment key={`${keyPrefix}-tr-${partIdx++}`}>{trailing}</React.Fragment>
      );
    }
    lastIndex = match.index + match[0].length;
  }

  if (nodes.length === 0) return text;
  if (lastIndex < text.length) {
    nodes.push(
      <React.Fragment key={`${keyPrefix}-tail-${partIdx++}`}>
        {text.slice(lastIndex)}
      </React.Fragment>
    );
  }
  return nodes;
}

function renderConfirmInlineText(text: string): React.ReactNode {
  const segments = parseInlineMarkdown(text);
  return segments.map((seg, idx) => {
    if (seg.type === 'code') {
      return (
        <code key={idx} className={inlineCodeClass(seg.value)}>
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
    return <React.Fragment key={idx}>{renderInlinePaths(seg.value, `s${idx}`)}</React.Fragment>;
  });
}

export type ActionConfirmTone = 'violet' | 'cyan' | 'emerald' | 'amber' | 'rose';

export interface ActionConfirmBullet {
  label: string;
  detail: string;
}

export interface ActionConfirmModalProps {
  open: boolean;
  tone?: ActionConfirmTone;
  icon: React.ReactNode;
  title: string;
  subtitle?: string;
  summary: string;
  banner?: React.ReactNode;
  bullets: ActionConfirmBullet[];
  note?: string;
  confirmLabel: string;
  cancelLabel?: string;
  secondaryAction?: { label: string; onClick: () => void };
  busy?: boolean;
  confirmDisabled?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

const TONE_STYLES: Record<
  ActionConfirmTone,
  {
    badge: string;
    bulletIcon: string;
    cta: string;
  }
> = {
  violet: {
    badge: 'bg-violet-500/15 text-violet-700 dark:text-violet-300',
    bulletIcon: 'text-violet-600 dark:text-violet-400',
    cta: 'prism-btn-glow'
  },
  cyan: {
    badge: 'bg-cyan-500/15 text-cyan-700 dark:text-cyan-300',
    bulletIcon: 'text-cyan-600 dark:text-cyan-400',
    cta: 'bg-cyan-600 text-white shadow-[0_8px_22px_rgba(8,145,178,0.28)] hover:bg-cyan-500 dark:bg-cyan-500 dark:text-slate-950 dark:hover:bg-cyan-400'
  },
  emerald: {
    badge: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300',
    bulletIcon: 'text-emerald-600 dark:text-emerald-400',
    cta: 'bg-emerald-600 text-white shadow-[0_8px_22px_rgba(5,150,105,0.28)] hover:bg-emerald-500 dark:bg-emerald-500 dark:text-slate-950 dark:hover:bg-emerald-400'
  },
  amber: {
    badge: 'bg-amber-500/16 text-amber-800 dark:text-amber-300',
    bulletIcon: 'text-amber-600 dark:text-amber-400',
    cta: 'bg-amber-600 text-white shadow-[0_8px_22px_rgba(217,119,6,0.28)] hover:bg-amber-500 dark:bg-amber-500 dark:text-slate-950 dark:hover:bg-amber-400'
  },
  rose: {
    badge: 'bg-rose-500/16 text-rose-700 dark:text-rose-300',
    bulletIcon: 'text-rose-600 dark:text-rose-400',
    cta: 'bg-rose-600 text-white shadow-[0_8px_22px_rgba(225,29,72,0.3)] hover:bg-rose-500 dark:bg-rose-500 dark:text-white dark:hover:bg-rose-400'
  }
};

export const ActionConfirmModal: React.FC<ActionConfirmModalProps> = ({
  open,
  tone = 'violet',
  icon,
  title,
  subtitle,
  summary,
  banner,
  bullets,
  note,
  confirmLabel,
  cancelLabel = 'Hủy',
  secondaryAction,
  busy = false,
  confirmDisabled = false,
  onConfirm,
  onCancel
}) => {
  const styles = TONE_STYLES[tone];

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) {
        e.preventDefault();
        e.stopPropagation();
        onCancel();
      } else if (e.key === 'Enter' && !busy && !confirmDisabled && !secondaryAction) {
        const tag = (e.target as HTMLElement | null)?.tagName;
        if (tag === 'BUTTON' || tag === 'INPUT' || tag === 'TEXTAREA') return;
        e.preventDefault();
        e.stopPropagation();
        onConfirm();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [open, busy, confirmDisabled, secondaryAction, onCancel, onConfirm]);

  return (
    <MotionModal
      open={open}
      onClose={busy ? undefined : onCancel}
      disableDismiss={busy}
      ariaLabel={title}
      zIndexClass="z-[85]"
      panelClassName="prism-modal flex w-full max-w-[470px] flex-col overflow-hidden rounded-2xl shadow-2xl"
    >
      {/* Header */}
      <div className="flex items-start justify-between gap-3 px-5 pb-3 pt-5">
        <div className="flex min-w-0 items-start gap-3">
          <div
            className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-xl ${styles.badge}`}
          >
            {icon}
          </div>
          <div className="min-w-0">
            <h2 className="break-words text-[14.5px] font-semibold leading-snug text-[var(--text-primary)] [overflow-wrap:anywhere]">
              {title}
            </h2>
            {subtitle && (
              <p
                title={subtitle}
                className="mt-0.5 line-clamp-2 break-words text-[11.5px] leading-snug text-[var(--text-muted)] [overflow-wrap:anywhere]"
              >
                {subtitle}
              </p>
            )}
          </div>
        </div>
        <button
          type="button"
          onClick={onCancel}
          disabled={busy}
          aria-label="Đóng hộp thoại xác nhận"
          className="rounded-lg p-1.5 text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-40"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      {/* Body */}
      <div className="flex flex-col gap-3 px-5 pb-4">
        <p className="break-words text-xs leading-relaxed text-[var(--text-secondary)] [overflow-wrap:anywhere]">
          {renderConfirmInlineText(summary)}
        </p>

        {banner}

        {bullets.length > 0 && <div className="flex flex-col gap-2 rounded-xl bg-[var(--bg-surface)]/80 p-3">
          {bullets.map((item, idx) => (
            <div key={idx} className="flex items-start gap-2.5 text-xs">
              <CheckCircle2
                className={`mt-0.5 h-3.5 w-3.5 shrink-0 ${styles.bulletIcon}`}
              />
              <div className="min-w-0 flex-1 break-words leading-relaxed [overflow-wrap:anywhere]">
                <span className="font-semibold text-[var(--text-primary)]">
                  {item.label}:{' '}
                </span>
                <span className="text-[var(--text-secondary)]">
                  {renderConfirmInlineText(item.detail)}
                </span>
              </div>
            </div>
          ))}
        </div>}

        {note && (
          <div className="flex items-start gap-2 rounded-xl bg-[var(--bg-surface-2)]/65 px-3 py-2 text-[11px] leading-relaxed text-[var(--text-muted)]">
            <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--text-secondary)]" />
            <span className="min-w-0 flex-1 break-words [overflow-wrap:anywhere]">
              {renderConfirmInlineText(note)}
            </span>
          </div>
        )}
      </div>

      {/* Footer */}
      <div className="flex items-center justify-end gap-2 bg-[var(--bg-elevated)]/65 px-5 py-3.5">
        <button
          type="button"
          autoFocus={Boolean(secondaryAction)}
          onClick={secondaryAction?.onClick ?? onCancel}
          disabled={busy}
          className="prism-pressable rounded-xl bg-[var(--bg-surface)] px-3.5 py-2 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-surface-2)] hover:text-[var(--text-primary)] disabled:opacity-50"
        >
          {secondaryAction?.label ?? cancelLabel}
        </button>
        <button
          type="button"
          onClick={onConfirm}
          disabled={busy || confirmDisabled}
          className={`prism-pressable inline-flex items-center gap-1.5 rounded-xl px-4 py-2 text-xs font-semibold transition-colors disabled:opacity-50 ${styles.cta}`}
        >
          {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
          <span>{confirmLabel}</span>
        </button>
      </div>
    </MotionModal>
  );
};
