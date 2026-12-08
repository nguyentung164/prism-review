import React, { useCallback, useEffect, useRef, useState } from 'react';
import { triggerHaptic } from '../utils/haptics';

export type FloatingNavTabId = 'inbox' | 'walkthrough' | 'diff' | 'triage' | 'architecture';

export interface FloatingNavItem {
  id: FloatingNavTabId;
  label: string;
  badge?: number;
}

interface FloatingNavDockProps {
  items: FloatingNavItem[];
  activeTab: FloatingNavTabId;
  onSelectTab: (id: FloatingNavTabId) => void;
}

const TabIcon: React.FC<{ id: FloatingNavTabId; animKey: number; active: boolean }> = ({
  id,
  animKey,
  active
}) => {
  const animClass =
    !active || animKey === 0
      ? ''
      : id === 'inbox'
        ? 'dock-anim-inbox'
        : id === 'walkthrough'
          ? 'dock-anim-star'
          : id === 'diff'
            ? 'dock-anim-diff'
            : id === 'triage'
              ? 'dock-anim-check'
              : 'dock-anim-net';

  if (id === 'inbox') {
    return (
      <svg
        key={animKey}
        className={`h-[19px] w-[19px] ${animClass}`}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <polyline points="22 12 16 12 14 15 10 15 8 12 2 12" />
        <path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z" />
      </svg>
    );
  }

  if (id === 'walkthrough') {
    return (
      <svg
        key={animKey}
        className={`h-[19px] w-[19px] ${animClass}`}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <path d="M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z" />
      </svg>
    );
  }

  if (id === 'diff') {
    return (
      <svg
        key={animKey}
        className={`h-[19px] w-[19px] ${animClass}`}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
        <path d="M14 2v6h6" />
        <path d="M9 13h6" />
        <path d="M12 10v6" />
        <path d="M9 18h6" />
      </svg>
    );
  }

  if (id === 'triage') {
    return (
      <svg
        key={animKey}
        className={`h-[19px] w-[19px] ${animClass}`}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <rect width="18" height="18" x="3" y="3" rx="4" />
        <path className="dock-check-path" d="m8.5 12 2.4 2.4 4.8-5" />
      </svg>
    );
  }

  return (
    <svg
      key={animKey}
      className={`h-[19px] w-[19px] ${animClass}`}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="16" y="16" width="6" height="6" rx="1.5" />
      <rect x="2" y="16" width="6" height="6" rx="1.5" />
      <rect x="9" y="2" width="6" height="6" rx="1.5" />
      <path d="M5 16v-3a1 1 0 0 1 1-1h12a1 1 0 0 1 1 1v3" />
      <path d="M12 12V8" />
    </svg>
  );
};

/**
 * Style 1A — Matte Frosted Neutral Floating Island (Borderless)
 * - 60/120fps spring velocity squash-and-stretch pill (auto-idles at 0% CPU when settled)
 * - Pointer thumb-scrubbing across tabs with icon proximity magnification & haptic tap
 * - Custom animated SVG icon micro-choreography
 */
export const FloatingNavDock: React.FC<FloatingNavDockProps> = ({
  items,
  activeTab,
  onSelectTab
}) => {
  const dockRef = useRef<HTMLElement | null>(null);
  const pillRef = useRef<HTMLDivElement | null>(null);
  const innerRefs = useRef<Array<HTMLSpanElement | null>>([]);

  const activeIdx = Math.max(
    0,
    items.findIndex((it) => it.id === activeTab)
  );

  // Physics state kept in refs to avoid React re-renders during 120fps spring loop
  const physRef = useRef({
    pos: activeIdx,
    vel: 0,
    target: activeIdx,
    dragging: false,
    pointerId: -1,
    startX: 0,
    didScrub: false,
    rafId: 0
  });

  const [animKeys, setAnimKeys] = useState<Record<FloatingNavTabId, number>>({
    inbox: 0,
    walkthrough: 0,
    diff: 0,
    triage: 0,
    architecture: 0
  });

  const fireDockHaptic = () => {
    triggerHaptic('selection');
  };

  const prefersReducedMotion = useCallback((): boolean => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  }, []);

  const bumpIconAnim = useCallback(
    (id: FloatingNavTabId) => {
      if (prefersReducedMotion()) return;
      setAnimKeys((prev) => ({ ...prev, [id]: (prev[id] ?? 0) + 1 }));
    },
    [prefersReducedMotion]
  );

  const applyVisuals = useCallback(
    (pos: number, vel: number, dragging: boolean) => {
      const dockEl = dockRef.current;
      const pillEl = pillRef.current;
      if (!dockEl || !pillEl || items.length === 0) return;

      const reduced = prefersReducedMotion();
      const innerW = Math.max(0, dockEl.clientWidth - 10);
      const slotW = innerW / items.length;
      const stretch = reduced ? 0 : Math.min(0.28, Math.abs(vel) * 1.1);
      const sx = reduced ? 1 : 1 + stretch + (dragging ? 0.04 : 0);
      const sy = reduced ? 1 : 1 - stretch * 0.36 + (dragging ? 0.02 : 0);

      pillEl.style.width = `${slotW}px`;
      pillEl.style.transform = reduced
        ? `translate3d(${(pos * slotW).toFixed(2)}px, 0, 0)`
        : `translate3d(${(pos * slotW).toFixed(2)}px, 0, 0) scale(${sx.toFixed(3)}, ${sy.toFixed(3)})`;

      for (let i = 0; i < items.length; i++) {
        const inner = innerRefs.current[i];
        if (!inner) continue;
        if (reduced) {
          inner.style.transform = '';
          continue;
        }
        const prox = Math.max(0, 1 - Math.abs(pos - i));
        inner.style.transform = `scale(${(1 + prox * 0.1).toFixed(3)}) translateY(${(-prox * 1.1).toFixed(2)}px)`;
      }
    },
    [items.length, prefersReducedMotion]
  );

  const startLoop = useCallback(() => {
    const p = physRef.current;
    if (prefersReducedMotion()) {
      if (p.rafId) {
        window.cancelAnimationFrame(p.rafId);
        p.rafId = 0;
      }
      p.pos = p.target;
      p.vel = 0;
      applyVisuals(p.pos, 0, false);
      return;
    }
    if (p.rafId) return;

    const step = () => {
      if (prefersReducedMotion()) {
        p.pos = p.target;
        p.vel = 0;
        applyVisuals(p.pos, 0, false);
        p.rafId = 0;
        return;
      }
      const k = p.dragging ? 0.34 : 0.17;
      const damp = p.dragging ? 0.62 : 0.72;
      p.vel = (p.vel + (p.target - p.pos) * k) * damp;
      p.pos += p.vel;

      applyVisuals(p.pos, p.vel, p.dragging);

      const settled = !p.dragging && Math.abs(p.target - p.pos) < 0.0008 && Math.abs(p.vel) < 0.0008;
      if (settled) {
        p.pos = p.target;
        p.vel = 0;
        applyVisuals(p.pos, 0, false);
        p.rafId = 0;
        return;
      }
      p.rafId = window.requestAnimationFrame(step);
    };

    p.rafId = window.requestAnimationFrame(step);
  }, [applyVisuals, prefersReducedMotion]);

  // Sync external tab changes (e.g. clicking a PR in Inbox jumps to 60s PR)
  useEffect(() => {
    const p = physRef.current;
    if (!p.dragging) {
      p.target = activeIdx;
      startLoop();
    }
  }, [activeIdx, startLoop]);

  // Keep pill aligned on mount & viewport resize
  useEffect(() => {
    const p = physRef.current;
    applyVisuals(p.pos, 0, false);
    const onResize = () => applyVisuals(physRef.current.pos, 0, false);
    window.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('resize', onResize);
      if (physRef.current.rafId) {
        window.cancelAnimationFrame(physRef.current.rafId);
        physRef.current.rafId = 0;
      }
    };
  }, [applyVisuals]);

  const pointerToPos = (clientX: number): number => {
    const dockEl = dockRef.current;
    if (!dockEl || items.length === 0) return 0;
    const rect = dockEl.getBoundingClientRect();
    const rel = (clientX - rect.left - 5) / Math.max(1, rect.width - 10);
    return Math.max(0, Math.min(items.length - 1, rel * items.length - 0.5));
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLElement>) => {
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    const p = physRef.current;
    p.pointerId = e.pointerId;
    p.startX = e.clientX;
    p.didScrub = false;
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLElement>) => {
    const p = physRef.current;
    if (p.pointerId !== e.pointerId) return;

    if (!p.dragging && Math.abs(e.clientX - p.startX) > 6) {
      p.dragging = true;
      p.didScrub = true;
      try {
        dockRef.current?.setPointerCapture(e.pointerId);
      } catch {
        // ignore
      }
    }

    if (!p.dragging) return;
    p.target = pointerToPos(e.clientX);
    startLoop();

    const nearest = Math.round(p.target);
    const nextItem = items[nearest];
    if (nextItem && nextItem.id !== activeTab) {
      fireDockHaptic();
      bumpIconAnim(nextItem.id);
      onSelectTab(nextItem.id);
    }
  };

  const endDrag = (e: React.PointerEvent<HTMLElement>) => {
    const p = physRef.current;
    if (p.pointerId !== e.pointerId) return;
    p.pointerId = -1;
    if (!p.dragging) return;
    p.dragging = false;
    const snap = Math.round(p.target);
    p.target = snap;
    const targetItem = items[snap];
    if (targetItem && targetItem.id !== activeTab) {
      bumpIconAnim(targetItem.id);
      onSelectTab(targetItem.id);
    }
    startLoop();
  };

  const handleTabClick = (item: FloatingNavItem, idx: number) => {
    if (physRef.current.didScrub) {
      physRef.current.didScrub = false;
      return;
    }
    physRef.current.target = idx;
    if (item.id !== activeTab) {
      fireDockHaptic();
      bumpIconAnim(item.id);
      onSelectTab(item.id);
    }
    startLoop();
  };

  return (
    <div className="pointer-events-none fixed inset-x-0 bottom-0 z-40 md:hidden">
      {/* Soft Canvas Fade Floor (zero hard separator line) */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 bottom-0 h-24"
        style={{
          background:
            'linear-gradient(to top, var(--bg-canvas) 22%, color-mix(in srgb, var(--bg-canvas) 0%, transparent) 100%)'
        }}
      />

      <div className="safe-bottom-dock prism-dock-enter relative mx-auto max-w-md px-3.5 pt-1.5">
        <nav
          ref={dockRef}
          aria-label="Điều hướng chính"
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
          style={{ gridTemplateColumns: `repeat(${items.length}, minmax(0, 1fr))` }}
          className="pointer-events-auto relative grid h-[58px] touch-pan-y select-none rounded-full bg-[var(--bg-dock)] p-[5px] shadow-[var(--shadow-dock)] backdrop-blur-2xl"
        >
          {/* Matte Frosted Neutral Elastic Pill */}
          <div
            ref={pillRef}
            aria-hidden="true"
            className="pointer-events-none absolute left-[5px] top-[5px] h-[48px] rounded-full bg-[var(--bg-dock-pill)] will-change-transform"
          />

          {items.map((item, idx) => {
            const isActive = item.id === activeTab;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => handleTabClick(item, idx)}
                className={`relative z-10 flex h-full flex-col items-center justify-center rounded-full text-[10px] font-semibold transition-colors ${
                  isActive ? 'text-[var(--text-primary)]' : 'text-[var(--text-muted)]'
                }`}
              >
                <span
                  ref={(el) => {
                    innerRefs.current[idx] = el;
                  }}
                  className="flex flex-col items-center justify-center gap-0.5 will-change-transform"
                >
                  <TabIcon id={item.id} animKey={animKeys[item.id] ?? 0} active={isActive} />
                  <span>{item.label}</span>
                </span>
                {item.badge !== undefined && item.badge > 0 && (
                  <span
                    key={`${item.id}-badge-${item.badge}`}
                    className="prism-badge-pop absolute right-2.5 top-1 min-w-[16px] rounded-full bg-rose-500 px-1 py-[1px] text-center text-[9px] font-bold leading-tight text-white"
                  >
                    {item.badge > 99 ? '99+' : item.badge}
                  </span>
                )}
              </button>
            );
          })}
        </nav>
      </div>
    </div>
  );
};
