import React, { useEffect, useRef, useState } from 'react';
import {
  AnimatePresence,
  motion,
  useDragControls,
  useReducedMotion,
  type PanInfo,
  type Transition
} from 'motion/react';
import { triggerHaptic } from '../../utils/haptics';

/* ============================================================================
 * PrismReview Companion — Apple-Grade Spring & Easing Physics Tokens
 * Tuned for 60Hz / 120Hz iOS ProMotion WKWebView & Zero-Border Tonal Surfaces
 * ============================================================================ */

export const EASE_OUT_EXPO = [0.22, 1, 0.36, 1] as const;

export const SPRING_SNAPPY: Transition = {
  type: 'spring',
  stiffness: 480,
  damping: 34,
  mass: 0.78
};

export const SPRING_GENTLE: Transition = {
  type: 'spring',
  stiffness: 320,
  damping: 29,
  mass: 0.88
};

export const SPRING_SHEET: Transition = {
  type: 'spring',
  stiffness: 390,
  damping: 35,
  mass: 0.86
};

export const SPRING_BOUNCY: Transition = {
  type: 'spring',
  stiffness: 520,
  damping: 24,
  mass: 0.72
};

export const TAP_PRESS = { scale: 0.97 };
export const TAP_CARD = { scale: 0.988 };

/**
 * Capped stagger delay so the first 6-7 visible cards ripple smoothly into view
 * without penalizing long lists (PRs with 50-300 files/findings).
 */
export function staggerDelay(index: number, step = 0.032, cap = 0.22): number {
  return Math.min(index * step, cap);
}

/* ============================================================================
 * MotionAccordion — Smooth height + opacity collapse/expand (zero layout snap)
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
          key="accordion-content"
          initial={prefersReduced ? { opacity: 0 } : { height: 0, opacity: 0 }}
          animate={prefersReduced ? { opacity: 1 } : { height: 'auto', opacity: 1 }}
          exit={prefersReduced ? { opacity: 0 } : { height: 0, opacity: 0 }}
          transition={
            prefersReduced
              ? { duration: 0.12 }
              : {
                  height: { duration: 0.26, ease: EASE_OUT_EXPO },
                  opacity: { duration: 0.18, ease: 'easeOut' }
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
 * MotionBottomSheet — Native iOS Sheet Presentation with Drag-to-Dismiss
 * - Mobile (< md): slides from bottom with spring + interactive drag grabber
 * - Tablet/Desktop (md+): centered modal scale-fade spring
 * - Body scroll never conflicts with drag because dragControls attach to header
 * ============================================================================ */

interface MotionBottomSheetProps {
  isOpen: boolean;
  onClose: () => void;
  ariaLabel?: string;
  ariaLabelledBy?: string;
  disableDismiss?: boolean;
  zIndexClass?: string;
  backdropClassName?: string;
  panelClassName?: string;
  showMobileGrabber?: boolean;
  grabberClassName?: string;
  header?: React.ReactNode;
  children: React.ReactNode;
}

export const MotionBottomSheet: React.FC<MotionBottomSheetProps> = ({
  isOpen,
  onClose,
  ariaLabel,
  ariaLabelledBy,
  disableDismiss = false,
  zIndexClass = 'z-50',
  backdropClassName = 'bg-black/55 backdrop-blur-sm',
  panelClassName = '',
  showMobileGrabber = true,
  grabberClassName = 'bg-[var(--text-muted)]/35',
  header,
  children
}) => {
  const prefersReduced = useReducedMotion();
  const dragControls = useDragControls();
  const [isTabletUp, setIsTabletUp] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    return window.matchMedia('(min-width: 768px)').matches;
  });

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const mq = window.matchMedia('(min-width: 768px)');
    const onChange = () => setIsTabletUp(mq.matches);
    onChange();
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !disableDismiss) {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, disableDismiss, onClose]);

  const handleDragEnd = (_: MouseEvent | TouchEvent | PointerEvent, info: PanInfo) => {
    if (disableDismiss) return;
    if (info.offset.y > 105 || info.velocity.y > 520) {
      triggerHaptic('light');
      onClose();
    }
  };

  return (
    <AnimatePresence>
      {isOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={ariaLabel}
          aria-labelledby={ariaLabelledBy}
          className={`fixed inset-0 ${zIndexClass} flex items-end justify-center md:items-center md:p-6`}
        >
          {/* Dimmed Glass Backdrop */}
          <motion.div
            aria-hidden="true"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: prefersReduced ? 0.1 : 0.22, ease: 'easeOut' }}
            onClick={() => {
              if (!disableDismiss) {
                triggerHaptic('light');
                onClose();
              }
            }}
            className={`absolute inset-0 ${backdropClassName}`}
          />

          {/* Sheet / Modal Surface */}
          <motion.div
            initial={
              prefersReduced
                ? { opacity: 0 }
                : isTabletUp
                  ? { opacity: 0, scale: 0.94, y: 18 }
                  : { y: '100%' }
            }
            animate={
              prefersReduced
                ? { opacity: 1 }
                : isTabletUp
                  ? { opacity: 1, scale: 1, y: 0 }
                  : { y: 0 }
            }
            exit={
              prefersReduced
                ? { opacity: 0 }
                : isTabletUp
                  ? { opacity: 0, scale: 0.95, y: 12 }
                  : { y: '100%' }
            }
            transition={
              prefersReduced
                ? { duration: 0.12 }
                : isTabletUp
                  ? SPRING_SHEET
                  : { ...SPRING_SHEET, restDelta: 0.5 }
            }
            drag={!isTabletUp && !disableDismiss && !prefersReduced ? 'y' : false}
            dragControls={dragControls}
            dragListener={false}
            dragConstraints={{ top: 0, bottom: 0 }}
            dragElastic={{ top: 0.06, bottom: 0.52 }}
            onDragEnd={handleDragEnd}
            onClick={(e) => e.stopPropagation()}
            className={`relative z-10 w-full will-change-transform ${panelClassName}`}
          >
            {/* Interactive Drag Handle + Optional Drag-Enabled Header */}
            {(showMobileGrabber || header) && (
              <div
                onPointerDown={(e) => {
                  if (!isTabletUp && !disableDismiss && !prefersReduced) {
                    const target = e.target as HTMLElement | null;
                    if (target?.closest('button, a, input, textarea, select')) return;
                    dragControls.start(e);
                  }
                }}
                className={!isTabletUp && !disableDismiss ? 'touch-none select-none' : undefined}
              >
                {showMobileGrabber && (
                  <div className="flex justify-center pt-2.5 md:hidden">
                    <div className={`h-1 w-10 rounded-full ${grabberClassName}`} />
                  </div>
                )}
                {header}
              </div>
            )}

            {children}
          </motion.div>
        </div>
      )}
    </AnimatePresence>
  );
};

/* ============================================================================
 * AnimatedNumber — Lightweight rAF counter for metric & score readouts
 * ============================================================================ */

interface AnimatedNumberProps {
  value: number;
  durationMs?: number;
  format?: (val: number) => string;
  className?: string;
}

export const AnimatedNumber: React.FC<AnimatedNumberProps> = ({
  value,
  durationMs = 460,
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
      // Cubic ease-out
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
 * ShimmerSkeleton — Borderless Tonal Diagonal Shimmer Loading Placeholder
 * ============================================================================ */

export const ShimmerBox: React.FC<{ className?: string }> = ({ className = '' }) => (
  <div aria-hidden="true" className={`prism-shimmer rounded-xl ${className}`} />
);

/* ============================================================================
 * AnimatedProgressBar — Smooth Spring Width Bar + Optional Active Sheen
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
  heightClassName = 'h-2',
  sheen = false
}) => {
  const prefersReduced = useReducedMotion();
  const clamped = Math.max(0, Math.min(100, Number.isFinite(percent) ? percent : 0));

  return (
    <div className={`${heightClassName} w-full overflow-hidden rounded-full ${trackClassName}`}>
      <motion.div
        initial={prefersReduced ? false : { width: '0%' }}
        animate={{ width: `${clamped}%` }}
        transition={prefersReduced ? { duration: 0.1 } : { duration: 0.55, ease: EASE_OUT_EXPO }}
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
 * LiveSonarDot — Pulsing Radar Ring for Active 2-Way SSE / Autopilot Status
 * ============================================================================ */

interface LiveSonarDotProps {
  active: boolean;
  sizeClass?: string;
  activeColorClass?: string;
  inactiveColorClass?: string;
}

export const LiveSonarDot: React.FC<LiveSonarDotProps> = ({
  active,
  sizeClass = 'h-2 w-2',
  activeColorClass = 'bg-emerald-500',
  inactiveColorClass = 'bg-amber-400'
}) => {
  const prefersReduced = useReducedMotion();

  return (
    <span className={`relative inline-flex shrink-0 items-center justify-center ${sizeClass}`}>
      {active && !prefersReduced && (
        <span
          aria-hidden="true"
          className={`prism-sonar-ring absolute inline-flex h-full w-full rounded-full ${activeColorClass}`}
        />
      )}
      <span
        className={`relative inline-flex rounded-full ${sizeClass} ${
          active
            ? `${activeColorClass} shadow-[0_0_6px_rgba(16,185,129,0.75)]`
            : `${inactiveColorClass}${prefersReduced ? '' : ' animate-pulse'}`
        }`}
      />
    </span>
  );
};
