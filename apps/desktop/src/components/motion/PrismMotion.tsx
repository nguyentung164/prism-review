import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  getUiGuideEntry,
  UI_GUIDE_IMPACT_META
} from '../../data/uiGuideCatalog';
import {
  AnimatePresence,
  motion,
  useReducedMotion,
  type Transition
} from 'motion/react';

/* ============================================================================
 * PrismReview Desktop — Linear / macOS-Grade Motion Physics Tokens
 * Tuned for 60Hz / 120Hz ProMotion Desktop Displays & Fast Keyboard Triage
 * ============================================================================ */

export const EASE_OUT_EXPO = [0.22, 1, 0.36, 1] as const;

export const SPRING_TAB: Transition = {
  type: 'spring',
  stiffness: 560,
  damping: 38,
  mass: 0.7
};

export const SPRING_MODAL: Transition = {
  type: 'spring',
  stiffness: 460,
  damping: 34,
  mass: 0.78
};

export const SPRING_POPOVER: Transition = {
  type: 'spring',
  stiffness: 580,
  damping: 36,
  mass: 0.65
};

export const SPRING_TOAST: Transition = {
  type: 'spring',
  stiffness: 440,
  damping: 32,
  mass: 0.75
};

export const SPRING_BADGE: Transition = {
  type: 'spring',
  stiffness: 620,
  damping: 24,
  mass: 0.65
};

export const TAP_BUTTON = { scale: 0.975 };
export const TAP_CARD = { scale: 0.99 };

/**
 * Capped stagger delay so the first 6-7 visible cards ripple smoothly into view
 * without ever slowing down large PR lists.
 */
export function staggerDelay(index: number, step = 0.024, cap = 0.16): number {
  return Math.min(index * step, cap);
}

/**
 * Keeps a lazily-loaded modal mounted after its first open so its internal
 * AnimatePresence can play smooth exit animations while preserving zero initial bundle cost.
 */
export function useStickyMount(active: boolean): boolean {
  const [mounted, setMounted] = useState(active);
  useEffect(() => {
    if (active) setMounted(true);
  }, [active]);
  return mounted;
}

/* ============================================================================
 * SlidingTabIndicator — Shared layoutId Spring Pill for Segmented Tabs
 * Place inside a `relative` tab button; wrap the button's label in `relative z-10`.
 * ============================================================================ */

interface SlidingTabIndicatorProps {
  layoutId: string;
  className?: string;
}

export const SlidingTabIndicator: React.FC<SlidingTabIndicatorProps> = ({
  layoutId,
  className = 'rounded-md bg-[var(--bg-surface)] shadow-sm'
}) => {
  const prefersReduced = useReducedMotion();

  return (
    <motion.span
      layoutId={layoutId}
      aria-hidden="true"
      transition={prefersReduced ? { duration: 0.08 } : SPRING_TAB}
      className={`pointer-events-none absolute inset-0 ${className}`}
    />
  );
};

/* ============================================================================
 * MotionModal — AnimatePresence Dialog with Glass Backdrop Fade & Spring Scale
 * ============================================================================ */

interface MotionModalProps {
  open: boolean;
  onClose?: () => void;
  disableDismiss?: boolean;
  ariaLabel?: string;
  ariaLabelledBy?: string;
  zIndexClass?: string;
  alignClassName?: string;
  overlayClassName?: string;
  panelClassName?: string;
  onPanelKeyDown?: React.KeyboardEventHandler<HTMLDivElement>;
  children: React.ReactNode;
}

export const MotionModal: React.FC<MotionModalProps> = ({
  open,
  onClose,
  disableDismiss = false,
  ariaLabel,
  ariaLabelledBy,
  zIndexClass = 'z-50',
  alignClassName = 'items-center justify-center',
  overlayClassName = 'bg-black/60 p-4 backdrop-blur-sm',
  panelClassName = '',
  onPanelKeyDown,
  children
}) => {
  const prefersReduced = useReducedMotion();

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          key="prism-modal-backdrop"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1, transition: { duration: prefersReduced ? 0.08 : 0.15, ease: 'easeOut' } }}
          exit={{ opacity: 0, transition: { duration: prefersReduced ? 0.06 : 0.12, ease: 'easeOut' } }}
          onMouseDown={(e) => {
            if (e.target === e.currentTarget && !disableDismiss) {
              onClose?.();
            }
          }}
          className={`fixed inset-0 ${zIndexClass} flex ${alignClassName} ${overlayClassName}`}
        >
          <motion.div
            key="prism-modal-panel"
            role="dialog"
            aria-modal="true"
            aria-label={ariaLabel}
            aria-labelledby={ariaLabelledBy}
            initial={
              prefersReduced ? { opacity: 0 } : { opacity: 0, scale: 0.972, y: 10 }
            }
            animate={
              prefersReduced
                ? { opacity: 1, transition: { duration: 0.08 } }
                : { opacity: 1, scale: 1, y: 0, transition: SPRING_MODAL }
            }
            exit={
              prefersReduced
                ? { opacity: 0, transition: { duration: 0.06 } }
                : {
                    opacity: 0,
                    scale: 0.978,
                    y: 6,
                    transition: { duration: 0.12, ease: EASE_OUT_EXPO }
                  }
            }
            onClick={(e) => e.stopPropagation()}
            onKeyDown={onPanelKeyDown}
            className={`will-change-transform ${panelClassName}`}
          >
            {children}
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
};

/* ============================================================================
 * MotionPopover — Crisp Spring Dropdown / Popover Menu (Enter + Exit)
 * ============================================================================ */

interface MotionPopoverProps {
  open: boolean;
  align?: 'left' | 'right';
  className?: string;
  role?: string;
  ariaLabel?: string;
  children: React.ReactNode;
}

export const MotionPopover: React.FC<MotionPopoverProps> = ({
  open,
  align = 'right',
  className = '',
  role,
  ariaLabel,
  children
}) => {
  const prefersReduced = useReducedMotion();

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          data-prism-popover="true"
          role={role}
          aria-label={ariaLabel}
          initial={
            prefersReduced ? { opacity: 0 } : { opacity: 0, scale: 0.96, y: -5 }
          }
          animate={
            prefersReduced
              ? { opacity: 1, transition: { duration: 0.08 } }
              : { opacity: 1, scale: 1, y: 0, transition: SPRING_POPOVER }
          }
          exit={
            prefersReduced
              ? { opacity: 0, transition: { duration: 0.06 } }
              : {
                  opacity: 0,
                  scale: 0.97,
                  y: -4,
                  transition: { duration: 0.1, ease: EASE_OUT_EXPO }
                }
          }
          style={{
            transformOrigin: align === 'left' ? 'top left' : 'top right'
          }}
          className={`will-change-transform ${className}`}
        >
          {children}
        </motion.div>
      )}
    </AnimatePresence>
  );
};

/* ============================================================================
 * MotionAccordion — Smooth Height + Opacity Expand/Collapse
 * ============================================================================ */

interface MotionAccordionProps {
  isOpen: boolean;
  children: React.ReactNode;
  className?: string;
}

export const MotionAccordion: React.FC<MotionAccordionProps> = ({
  isOpen,
  children,
  className = ''
}) => {
  const prefersReduced = useReducedMotion();

  return (
    <AnimatePresence initial={false}>
      {isOpen && (
        <motion.div
          key="prism-accordion"
          initial={prefersReduced ? { opacity: 0 } : { height: 0, opacity: 0 }}
          animate={prefersReduced ? { opacity: 1 } : { height: 'auto', opacity: 1 }}
          exit={prefersReduced ? { opacity: 0 } : { height: 0, opacity: 0 }}
          transition={
            prefersReduced
              ? { duration: 0.08 }
              : {
                  height: { duration: 0.22, ease: EASE_OUT_EXPO },
                  opacity: { duration: 0.16, ease: 'easeOut' }
                }
          }
          style={{ overflow: 'hidden' }}
          className={className}
        >
          {children}
        </motion.div>
      )}
    </AnimatePresence>
  );
};

/* ============================================================================
 * AnimatedNumber — Smooth rAF Counter for Scores, Findings, Progress Metrics
 * ============================================================================ */

interface AnimatedNumberProps {
  value: number;
  durationMs?: number;
  format?: (val: number) => string;
  className?: string;
}

export const AnimatedNumber: React.FC<AnimatedNumberProps> = ({
  value,
  durationMs = 380,
  format = (n) => String(Math.round(n)),
  className
}) => {
  const prefersReduced = useReducedMotion();
  const [display, setDisplay] = useState<number>(value);
  const prevRef = useRef<number>(value);

  useEffect(() => {
    if (prefersReduced || !Number.isFinite(value)) {
      prevRef.current = value;
      setDisplay(value);
      return;
    }

    const from = prevRef.current;
    const to = value;
    if (from === to) return;

    let rafId = 0;
    const start = performance.now();

    const tick = (now: number) => {
      const t = Math.min(1, (now - start) / durationMs);
      const eased = 1 - Math.pow(1 - t, 3);
      setDisplay(from + (to - from) * eased);
      if (t < 1) {
        rafId = window.requestAnimationFrame(tick);
      } else {
        prevRef.current = to;
        setDisplay(to);
      }
    };

    rafId = window.requestAnimationFrame(tick);
    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      prevRef.current = to;
    };
  }, [value, durationMs, prefersReduced]);

  return <span className={className}>{format(display)}</span>;
};

/* ============================================================================
 * AnimatedProgressBar — Smooth Width Transition + Optional Active Sheen
 * ============================================================================ */

interface AnimatedProgressBarProps {
  percent: number;
  barClassName: string;
  trackClassName?: string;
  heightClassName?: string;
  sheen?: boolean;
}

export const AnimatedProgressBar: React.FC<AnimatedProgressBarProps> = ({
  percent,
  barClassName,
  trackClassName = 'bg-[var(--bg-surface-2)]',
  heightClassName = 'h-1.5',
  sheen = false
}) => {
  const prefersReduced = useReducedMotion();
  const clamped = Math.max(0, Math.min(100, Number.isFinite(percent) ? percent : 0));

  return (
    <div className={`${heightClassName} w-full overflow-hidden rounded-full ${trackClassName}`}>
      <motion.div
        initial={false}
        animate={{ width: `${clamped}%` }}
        transition={prefersReduced ? { duration: 0.08 } : { duration: 0.42, ease: EASE_OUT_EXPO }}
        className={`relative h-full overflow-hidden rounded-full ${barClassName}`}
      >
        {sheen && !prefersReduced && (
          <div aria-hidden="true" className="prism-bar-sheen absolute inset-0" />
        )}
      </motion.div>
    </div>
  );
};

/* ============================================================================
 * PrismTooltip — Instant, Portal-Mounted, Viewport-Clamped Motion Tooltip
 * Zero-border Apple/Linear aesthetic; never clipped by overflow-hidden bars.
 * ============================================================================ */

interface PrismTooltipProps {
  label: string;
  description?: string;
  shortcut?: string;
  guideId?: string;
  side?: 'bottom' | 'top';
  delayMs?: number;
  disabled?: boolean;
  className?: string;
  children: React.ReactNode;
}

export const PrismTooltip: React.FC<PrismTooltipProps> = ({
  label,
  description,
  shortcut,
  guideId,
  side = 'bottom',
  delayMs = 130,
  disabled = false,
  className = 'inline-flex shrink-0',
  children
}) => {
  const prefersReduced = useReducedMotion();
  const anchorRef = useRef<HTMLSpanElement | null>(null);
  const timerRef = useRef<number | null>(null);
  const suppressUntilRef = useRef<number>(0);
  const [open, setOpen] = useState(false);
  const [coords, setCoords] = useState<{
    x: number;
    y: number;
    resolvedSide: 'bottom' | 'top';
  }>({ x: 0, y: 0, resolvedSide: side });

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const hide = useCallback(() => {
    clearTimer();
    setOpen(false);
  }, [clearTimer]);

  const hideAndSuppress = useCallback(() => {
    suppressUntilRef.current = Date.now() + 300;
    hide();
  }, [hide]);

  const computeAndOpen = useCallback(() => {
    if (Date.now() < suppressUntilRef.current) return;
    if (
      typeof document !== 'undefined' &&
      document.documentElement.classList.contains('prism-xray-active')
    ) {
      return;
    }
    const el = anchorRef.current;
    if (!el) return;
    // Never pop a hover tooltip over an active blocking dialog if this anchor is outside it
    const activeDialog = document.querySelector('[role="dialog"][aria-modal="true"]');
    if (activeDialog && !activeDialog.contains(el)) return;
    const guideEntry =
      guideId &&
      typeof document !== 'undefined' &&
      document.documentElement.classList.contains('prism-detailed-hints')
        ? getUiGuideEntry(guideId)
        : undefined;
    const rect = el.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const estHalfW = guideEntry
      ? 168
      : Math.min(165, Math.max(70, (description ? 260 : label.length * 7.2) / 2));
    const estH = guideEntry ? 155 : 72;
    const centerX = rect.left + rect.width / 2;
    const clampedX = Math.max(estHalfW + 10, Math.min(vw - estHalfW - 10, centerX));
    let resolvedSide = side;
    if (side === 'bottom' && rect.bottom + estH > vh) {
      resolvedSide = 'top';
    } else if (side === 'top' && rect.top - estH < 0) {
      resolvedSide = 'bottom';
    }
    const y = resolvedSide === 'bottom' ? rect.bottom + 8 : rect.top - 8;
    setCoords({ x: clampedX, y, resolvedSide });
    setOpen(true);
  }, [description, guideId, label.length, side]);

  const scheduleOpen = useCallback(() => {
    if (
      disabled ||
      !label ||
      Date.now() < suppressUntilRef.current ||
      (typeof document !== 'undefined' &&
        document.documentElement.classList.contains('prism-xray-active'))
    ) {
      return;
    }
    clearTimer();
    timerRef.current = window.setTimeout(computeAndOpen, delayMs);
  }, [disabled, label, clearTimer, computeAndOpen, delayMs]);

  const handleFocus = useCallback(
    (e: React.FocusEvent<HTMLSpanElement>) => {
      // Only open tooltip on keyboard focus (:focus-visible), NEVER on mouse click focus
      const target = e.target as HTMLElement | null;
      if (target && typeof target.matches === 'function' && target.matches(':focus-visible')) {
        scheduleOpen();
      }
    },
    [scheduleOpen]
  );

  useEffect(() => {
    if (disabled) hide();
  }, [disabled, hide]);

  useEffect(() => {
    if (!open) return;
    const onDismiss = () => hide();
    const onGlobalPointerOrKey = () => hideAndSuppress();
    window.addEventListener('scroll', onDismiss, true);
    window.addEventListener('resize', onDismiss);
    window.addEventListener('pointerdown', onGlobalPointerOrKey, true);
    window.addEventListener('keydown', onGlobalPointerOrKey, true);
    window.addEventListener('blur', onDismiss);
    return () => {
      window.removeEventListener('scroll', onDismiss, true);
      window.removeEventListener('resize', onDismiss);
      window.removeEventListener('pointerdown', onGlobalPointerOrKey, true);
      window.removeEventListener('keydown', onGlobalPointerOrKey, true);
      window.removeEventListener('blur', onDismiss);
    };
  }, [open, hide, hideAndSuppress]);

  useEffect(() => () => clearTimer(), [clearTimer]);

  const portalTarget = typeof document !== 'undefined' ? document.body : null;
  const detailedGuideEntry =
    open &&
    guideId &&
    typeof document !== 'undefined' &&
    document.documentElement.classList.contains('prism-detailed-hints')
      ? getUiGuideEntry(guideId)
      : undefined;
  const resolvedShortcut = shortcut ?? detailedGuideEntry?.shortcut;

  return (
    <span
      ref={anchorRef}
      data-prism-tooltip-host="true"
      className={className}
      onMouseEnter={scheduleOpen}
      onMouseLeave={hide}
      onPointerDown={hideAndSuppress}
      onMouseDown={hideAndSuppress}
      onClick={hideAndSuppress}
      onFocus={handleFocus}
      onBlur={hide}
    >
      {children}
      {portalTarget &&
        createPortal(
          <AnimatePresence>
            {open && !disabled && (
              <motion.div
                key="prism-tooltip"
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                transition={{ duration: prefersReduced ? 0.08 : 0.14, ease: 'easeOut' }}
                style={{
                  position: 'fixed',
                  left: coords.x,
                  top: coords.y,
                  transform:
                    coords.resolvedSide === 'bottom'
                      ? 'translate(-50%, 0)'
                      : 'translate(-50%, -100%)',
                  zIndex: 75,
                  pointerEvents: 'none'
                }}
              >
                <motion.div
                  role="tooltip"
                  initial={
                    prefersReduced
                      ? false
                      : {
                          scale: 0.95,
                          y: coords.resolvedSide === 'bottom' ? -4 : 4
                        }
                  }
                  animate={prefersReduced ? undefined : { scale: 1, y: 0 }}
                  exit={
                    prefersReduced
                      ? undefined
                      : {
                          scale: 0.96,
                          y: coords.resolvedSide === 'bottom' ? -3 : 3
                        }
                  }
                  transition={
                    prefersReduced
                      ? { duration: 0.08 }
                      : { duration: 0.14, ease: EASE_OUT_EXPO }
                  }
                  className={`prism-modal rounded-xl px-2.5 py-1.5 shadow-[0_12px_32px_rgba(0,0,0,0.28)] ${
                    detailedGuideEntry ? 'max-w-[330px] px-3 py-2' : 'max-w-[300px]'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11.5px] font-semibold leading-snug text-[var(--text-primary)]">
                      {label}
                    </span>
                    {resolvedShortcut && (
                      <kbd className="shrink-0 rounded-md bg-[var(--bg-surface-2)] px-1.5 py-0.5 font-mono text-[10px] font-medium text-[var(--text-secondary)]">
                        {resolvedShortcut}
                      </kbd>
                    )}
                  </div>
                  {(description || detailedGuideEntry?.meaning) && (
                    <p className="mt-0.5 text-[10.5px] leading-snug text-[var(--text-muted)]">
                      {description || detailedGuideEntry?.meaning}
                    </p>
                  )}
                  {detailedGuideEntry && (
                    <>
                      <p className="mt-1.5 rounded-lg bg-[var(--bg-canvas)]/70 px-2 py-1 text-[10.5px] leading-snug text-[var(--text-secondary)]">
                        <span className="font-semibold text-violet-700 dark:text-violet-300">
                          {detailedGuideEntry.kind === 'badge' ? '→ Tác dụng: ' : '→ Khi bấm: '}
                        </span>
                        {detailedGuideEntry.onClickResult}
                      </p>
                      {detailedGuideEntry.impacts.length > 0 && (
                        <div className="mt-1.5 flex flex-wrap items-center gap-1">
                          {detailedGuideEntry.impacts.map((imp) => {
                            const meta = UI_GUIDE_IMPACT_META[imp];
                            return (
                              <span
                                key={imp}
                                className={`rounded-full px-1.5 py-0.5 text-[9.5px] font-semibold ${meta.badgeClass}`}
                              >
                                {meta.label}
                              </span>
                            );
                          })}
                        </div>
                      )}
                    </>
                  )}
                </motion.div>
              </motion.div>
            )}
          </AnimatePresence>,
          portalTarget
        )}
    </span>
  );
};
