import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  ArrowRight,
  BookOpen,
  Pin,
  Play,
  ScanEye,
  X
} from 'lucide-react';
import {
  getUiGuideEntry,
  UI_GUIDE_IMPACT_META,
  UI_GUIDE_KIND_META,
  UI_GUIDE_SCREEN_META,
  type UiGuideEntry
} from '../data/uiGuideCatalog';
import { UiGuideVisualPreview } from './UiGuideVisualPreview';

interface UiGuideOverlayProps {
  xrayActive: boolean;
  detailedHintsEnabled: boolean;
  onExitXRay: () => void;
  onOpenDictionary: (searchQuery?: string) => void;
}

interface ResolvedGuideTarget {
  el: HTMLElement;
  rect: DOMRect;
  entry: UiGuideEntry;
  isFallback: boolean;
  isClickable: boolean;
}

function isElementVisible(el: HTMLElement): boolean {
  const rect = el.getBoundingClientRect();
  return rect.width > 2 && rect.height > 2;
}

function isElementClickable(el: HTMLElement): boolean {
  const tag = el.tagName;
  if (tag === 'BUTTON' || tag === 'A' || tag === 'INPUT' || tag === 'SELECT' || tag === 'LABEL') {
    return !(el as HTMLButtonElement).disabled;
  }
  const role = el.getAttribute('role');
  if (role === 'button' || role === 'tab' || role === 'menuitem' || role === 'checkbox') {
    return el.getAttribute('aria-disabled') !== 'true';
  }
  return Boolean(el.closest('button, a, [role="button"], [role="tab"]'));
}

function resolveGuideTargetFromNode(
  rawTarget: EventTarget | null,
  allowFallback: boolean
): ResolvedGuideTarget | null {
  if (!(rawTarget instanceof Element)) return null;
  if (rawTarget.closest('[data-ui-xray-hud="true"]')) return null;

  const annotated = rawTarget.closest<HTMLElement>('[data-ui-guide]');
  if (annotated && isElementVisible(annotated)) {
    const id = annotated.getAttribute('data-ui-guide');
    const entry = getUiGuideEntry(id);
    if (entry) {
      return {
        el: annotated,
        rect: annotated.getBoundingClientRect(),
        entry,
        isFallback: false,
        isClickable: isElementClickable(annotated)
      };
    }
  }

  if (!allowFallback) return null;

  const fallbackEl = rawTarget.closest<HTMLElement>(
    'button, [role="button"], [role="tab"], [role="menuitem"], a, [aria-label], [title]'
  );
  if (!fallbackEl || !isElementVisible(fallbackEl)) return null;

  const label =
    fallbackEl.getAttribute('aria-label')?.trim() ||
    fallbackEl.textContent?.replace(/\s+/g, ' ').trim().slice(0, 64) ||
    fallbackEl.getAttribute('title')?.trim().slice(0, 64) ||
    'Thành phần giao diện';
  const titleHint =
    fallbackEl.getAttribute('title')?.trim() ||
    fallbackEl.getAttribute('data-prism-saved-title')?.trim() ||
    '';

  const clickable = isElementClickable(fallbackEl);
  const fallbackEntry: UiGuideEntry = {
    id: '__fallback__',
    screen: 'diff',
    kind: clickable ? 'button' : 'badge',
    title: label,
    previewVariant: 'default',
    meaning:
      titleHint && titleHint !== label
        ? titleHint
        : clickable
          ? `Nút điều khiển “${label}” trên màn hình hiện tại.`
          : `Nhãn hiển thị thông tin “${label}”.`,
    onClickResult: clickable
      ? 'Bấm “Chạy thử nút này →” nếu bạn muốn thực thi trực tiếp hành động này.'
      : 'Chỉ hiển thị thông tin trạng thái, không làm thay đổi dữ liệu.',
    impacts: ['safe-read']
  };

  return {
    el: fallbackEl,
    rect: fallbackEl.getBoundingClientRect(),
    entry: fallbackEntry,
    isFallback: true,
    isClickable: clickable
  };
}

function computePopoverPosition(
  rect: DOMRect,
  cardWidth: number,
  cardHeight: number,
  bottomMargin = 16
): { left: number; top: number } {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const gap = 12;
  const topMargin = 48;

  let left = rect.left + rect.width / 2 - cardWidth / 2;
  left = Math.max(12, Math.min(vw - cardWidth - 12, left));

  let top = rect.bottom + gap;
  if (top + cardHeight > vh - bottomMargin) {
    const above = rect.top - cardHeight - gap;
    if (above >= topMargin) {
      top = above;
    } else {
      // Try right or left side of element
      const rightX = rect.right + gap;
      const leftX = rect.left - cardWidth - gap;
      if (rightX + cardWidth <= vw - 12) {
        left = rightX;
        top = Math.max(topMargin, Math.min(vh - cardHeight - bottomMargin, rect.top));
      } else if (leftX >= 12) {
        left = leftX;
        top = Math.max(topMargin, Math.min(vh - cardHeight - bottomMargin, rect.top));
      } else {
        top = Math.max(topMargin, vh - cardHeight - bottomMargin);
      }
    }
  }

  return { left: Math.round(left), top: Math.round(top) };
}

function restoreSavedNativeTitle(el: HTMLElement | null): void {
  if (!el) return;
  const saved = el.getAttribute('data-prism-saved-title');
  if (saved !== null) {
    el.setAttribute('title', saved);
    el.removeAttribute('data-prism-saved-title');
  }
}

function suppressNativeTitle(el: HTMLElement): void {
  const nativeTitle = el.getAttribute('title');
  if (nativeTitle !== null) {
    el.setAttribute('data-prism-saved-title', nativeTitle);
    el.removeAttribute('title');
  }
}

export const UiGuideOverlay: React.FC<UiGuideOverlayProps> = ({
  xrayActive,
  detailedHintsEnabled,
  onExitXRay,
  onOpenDictionary
}) => {
  // ── Pillar 1: UI X-Ray State ─────────────────────────────────────────────
  const [xrayHoverTarget, setXrayHoverTarget] = useState<ResolvedGuideTarget | null>(null);
  const [xrayPinnedTarget, setXrayPinnedTarget] = useState<ResolvedGuideTarget | null>(null);
  const [annotatedCount, setAnnotatedCount] = useState(0);
  const xrayRafRef = useRef<number | null>(null);
  const xrayPinnedRef = useRef<ResolvedGuideTarget | null>(null);
  xrayPinnedRef.current = xrayPinnedTarget;

  // ── Pillar 3: Global Rich Hover Hint State (when X-Ray is OFF) ───────────
  const [hoverHint, setHoverHint] = useState<{
    entry: UiGuideEntry;
    rect: DOMRect;
  } | null>(null);
  const hoverTimerRef = useRef<number | null>(null);
  const hoverElRef = useRef<HTMLElement | null>(null);
  const hoverSuppressUntilRef = useRef<number>(0);

  const clearHoverHint = useCallback((suppressMs = 0) => {
    if (hoverTimerRef.current !== null) {
      window.clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
    restoreSavedNativeTitle(hoverElRef.current);
    hoverElRef.current = null;
    if (suppressMs > 0) {
      hoverSuppressUntilRef.current = Date.now() + suppressMs;
    }
    setHoverHint(null);
  }, []);

  // Reset X-Ray selection when deactivated & count visible annotated elements when activated
  useEffect(() => {
    if (!xrayActive) {
      setXrayHoverTarget(null);
      setXrayPinnedTarget(null);
      return;
    }
    clearHoverHint(250);
    const recount = () => {
      const dialogs = document.querySelectorAll<HTMLElement>('[role="dialog"][aria-modal="true"]');
      const activeScope: ParentNode =
        dialogs.length > 0 ? dialogs[dialogs.length - 1]! : document;
      const nodes = activeScope.querySelectorAll<HTMLElement>('[data-ui-guide]');
      let visible = 0;
      nodes.forEach((n) => {
        if (isElementVisible(n)) visible++;
      });
      setAnnotatedCount(visible);
    };
    recount();
    const onResize = () => {
      recount();
      setXrayPinnedTarget((prev) =>
        prev && prev.el.isConnected
          ? { ...prev, rect: prev.el.getBoundingClientRect() }
          : null
      );
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [xrayActive, clearHoverHint]);

  // Pillar 1: Global capture listeners while UI X-Ray is active
  useEffect(() => {
    if (!xrayActive) return;

    const handleMouseMove = (e: MouseEvent) => {
      if (xrayPinnedRef.current) return;
      if (xrayRafRef.current !== null) return;
      const target = e.target;
      xrayRafRef.current = window.requestAnimationFrame(() => {
        xrayRafRef.current = null;
        if (xrayPinnedRef.current) return;
        const resolved = resolveGuideTargetFromNode(target, true);
        setXrayHoverTarget(resolved);
      });
    };

    const handleClickCapture = (e: MouseEvent) => {
      const target = e.target;
      if (target instanceof Element && target.closest('[data-ui-xray-hud="true"]')) {
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();

      const resolved = resolveGuideTargetFromNode(target, true);
      if (resolved) {
        setXrayPinnedTarget(resolved);
        setXrayHoverTarget(resolved);
      } else {
        setXrayPinnedTarget(null);
      }
    };

    const handleKeyDownCapture = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      if (xrayPinnedRef.current) {
        setXrayPinnedTarget(null);
      } else {
        onExitXRay();
      }
    };

    window.addEventListener('mousemove', handleMouseMove, { passive: true });
    window.addEventListener('click', handleClickCapture, true);
    window.addEventListener('keydown', handleKeyDownCapture, true);

    return () => {
      if (xrayRafRef.current !== null) {
        window.cancelAnimationFrame(xrayRafRef.current);
        xrayRafRef.current = null;
      }
      window.removeEventListener('mousemove', handleMouseMove);
      window.removeEventListener('click', handleClickCapture, true);
      window.removeEventListener('keydown', handleKeyDownCapture, true);
    };
  }, [xrayActive, onExitXRay]);

  // Pillar 3: Delegated Rich Hover Hints for all `[data-ui-guide]` elements (outside PrismTooltip hosts)
  useEffect(() => {
    if (!detailedHintsEnabled || xrayActive) {
      clearHoverHint();
      return;
    }

    const handleMouseOver = (e: MouseEvent) => {
      if (Date.now() < hoverSuppressUntilRef.current) return;
      const raw = e.target;
      if (!(raw instanceof Element)) return;
      // PrismTooltip already handles its own enriched rich hint card
      if (raw.closest('[data-prism-tooltip-host="true"]')) {
        if (hoverElRef.current) clearHoverHint();
        return;
      }
      const guideEl = raw.closest<HTMLElement>('[data-ui-guide]');
      if (!guideEl) {
        if (hoverElRef.current) clearHoverHint();
        return;
      }
      if (guideEl === hoverElRef.current) return;

      // Never pop hint over an active blocking modal if anchor is behind it
      const activeDialog = document.querySelector('[role="dialog"][aria-modal="true"]');
      if (activeDialog && !activeDialog.contains(guideEl)) {
        if (hoverElRef.current) clearHoverHint();
        return;
      }

      const entry = getUiGuideEntry(guideEl.getAttribute('data-ui-guide'));
      if (!entry || !isElementVisible(guideEl)) {
        if (hoverElRef.current) clearHoverHint();
        return;
      }

      clearHoverHint();
      hoverElRef.current = guideEl;
      suppressNativeTitle(guideEl);

      hoverTimerRef.current = window.setTimeout(() => {
        hoverTimerRef.current = null;
        if (!guideEl.isConnected || !isElementVisible(guideEl)) {
          clearHoverHint();
          return;
        }
        setHoverHint({
          entry,
          rect: guideEl.getBoundingClientRect()
        });
      }, 260);
    };

    const handleMouseOut = (e: MouseEvent) => {
      if (!hoverElRef.current) return;
      const related = e.relatedTarget;
      if (related instanceof Node && hoverElRef.current.contains(related)) return;
      clearHoverHint();
    };

    const handleImmediateDismiss = () => clearHoverHint(280);
    const handlePassiveDismiss = () => clearHoverHint(0);

    document.addEventListener('mouseover', handleMouseOver, true);
    document.addEventListener('mouseout', handleMouseOut, true);
    window.addEventListener('pointerdown', handleImmediateDismiss, true);
    window.addEventListener('keydown', handleImmediateDismiss, true);
    window.addEventListener('scroll', handlePassiveDismiss, true);
    window.addEventListener('resize', handlePassiveDismiss);
    window.addEventListener('blur', handlePassiveDismiss);

    return () => {
      clearHoverHint();
      document.removeEventListener('mouseover', handleMouseOver, true);
      document.removeEventListener('mouseout', handleMouseOut, true);
      window.removeEventListener('pointerdown', handleImmediateDismiss, true);
      window.removeEventListener('keydown', handleImmediateDismiss, true);
      window.removeEventListener('scroll', handlePassiveDismiss, true);
      window.removeEventListener('resize', handlePassiveDismiss);
      window.removeEventListener('blur', handlePassiveDismiss);
    };
  }, [detailedHintsEnabled, xrayActive, clearHoverHint]);

  const handleRunPinnedElement = () => {
    const target = xrayPinnedTarget?.el;
    setXrayPinnedTarget(null);
    setXrayHoverTarget(null);
    onExitXRay();
    if (!target || !target.isConnected) return;
    const clickableEl =
      target.closest<HTMLElement>('button, a, [role="button"], [role="tab"]') ?? target;
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => {
        clickableEl.click();
      });
    });
  };

  if (typeof document === 'undefined') return null;

  const activeXrayTarget = xrayPinnedTarget ?? xrayHoverTarget;
  const xrayCardPos = activeXrayTarget
    ? computePopoverPosition(
        activeXrayTarget.rect,
        356,
        xrayPinnedTarget ? 320 : 250,
        74
      )
    : null;
  const hoverCardPos = hoverHint
    ? computePopoverPosition(hoverHint.rect, 326, 165, 16)
    : null;

  return createPortal(
    <>
      {/* ── PILLAR 1: UI X-RAY OVERLAY (Bottom Floating HUD + Spotlight + 4-part Card) ── */}
      {xrayActive && (
        <>
          {/* Bottom-center Single-Row X-Ray Control HUD (never blocks TitleBar or SummaryBar!) */}
          <div
            data-ui-xray-hud="true"
            role="status"
            aria-live="polite"
            className="prism-modal animate-fade-slide-up fixed bottom-4 left-1/2 z-[95] flex max-w-[94vw] -translate-x-1/2 flex-nowrap items-center gap-2 rounded-full bg-[var(--bg-elevated)]/96 px-3.5 py-1.5 shadow-[0_18px_48px_rgba(0,0,0,0.45)] backdrop-blur-md"
          >
            <span className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap text-xs font-semibold text-violet-700 dark:text-violet-300">
              <ScanEye className="h-3.5 w-3.5 shrink-0" />
              <span>Soi giao diện</span>
            </span>
            <span className="hidden truncate text-[11px] text-[var(--text-muted)] md:inline">
              Rê chuột hoặc bấm nút/badge bất kỳ (đã chặn bấm nhầm)
            </span>
            {annotatedCount > 0 && (
              <span className="shrink-0 whitespace-nowrap rounded-full bg-violet-500/14 px-2 py-0.5 font-mono text-[10px] font-semibold text-violet-700 tabular-nums dark:text-violet-300">
                {annotatedCount} mục
              </span>
            )}
            <button
              type="button"
              onClick={() => {
                onExitXRay();
                onOpenDictionary();
              }}
              className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full bg-[var(--bg-surface-2)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)]"
            >
              <BookOpen className="h-3 w-3 text-violet-600 dark:text-violet-300" />
              <span>Từ điển</span>
            </button>
            <button
              type="button"
              onClick={onExitXRay}
              className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full bg-rose-500/15 px-2.5 py-1 text-[11px] font-semibold text-rose-700 transition-colors hover:bg-rose-500/25 dark:text-rose-300"
            >
              <X className="h-3 w-3" />
              <span>Thoát (Esc)</span>
            </button>
          </div>

          {/* Luminous Spotlight Ring on hovered / pinned element */}
          {activeXrayTarget && (
            <div
              aria-hidden="true"
              style={{
                position: 'fixed',
                left: activeXrayTarget.rect.left - 4,
                top: activeXrayTarget.rect.top - 4,
                width: activeXrayTarget.rect.width + 8,
                height: activeXrayTarget.rect.height + 8,
                zIndex: 92,
                pointerEvents: 'none'
              }}
              className={`rounded-xl ring-2 transition-all duration-100 ${
                xrayPinnedTarget
                  ? 'bg-violet-500/10 ring-violet-500 shadow-[0_0_0_4px_rgba(139,92,246,0.22)]'
                  : 'bg-violet-500/6 ring-violet-400/90'
              }`}
            />
          )}

          {/* 4-Part Explanation Card */}
          {activeXrayTarget && xrayCardPos && (
            <div
              data-ui-xray-hud="true"
              style={{
                position: 'fixed',
                left: xrayCardPos.left,
                top: xrayCardPos.top,
                width: 356,
                zIndex: 96,
                pointerEvents: xrayPinnedTarget ? 'auto' : 'none'
              }}
              className="prism-modal rounded-2xl p-3.5 shadow-[0_20px_50px_rgba(0,0,0,0.42)]"
            >
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span
                      className={`rounded-md px-1.5 py-0.5 text-[9.5px] font-semibold ${
                        UI_GUIDE_KIND_META[activeXrayTarget.entry.kind].badgeClass
                      }`}
                    >
                      {UI_GUIDE_KIND_META[activeXrayTarget.entry.kind].label}
                    </span>
                    {!activeXrayTarget.isFallback && (
                      <span className="rounded-md bg-[var(--bg-surface-2)] px-1.5 py-0.5 text-[9.5px] font-medium text-[var(--text-muted)]">
                        {UI_GUIDE_SCREEN_META[activeXrayTarget.entry.screen].shortLabel}
                      </span>
                    )}
                    {xrayPinnedTarget && (
                      <span className="inline-flex items-center gap-0.5 rounded-md bg-violet-500/15 px-1.5 py-0.5 text-[9.5px] font-semibold text-violet-700 dark:text-violet-300">
                        <Pin className="h-2.5 w-2.5" /> Đã ghim
                      </span>
                    )}
                  </div>
                  <h3 className="mt-1.5 text-xs font-semibold leading-snug text-[var(--text-primary)]">
                    {activeXrayTarget.entry.title}
                  </h3>
                </div>
                {activeXrayTarget.entry.shortcut && (
                  <kbd className="shrink-0 rounded-md bg-[var(--bg-surface-2)] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[var(--text-secondary)]">
                    {activeXrayTarget.entry.shortcut}
                  </kbd>
                )}
              </div>

              {!activeXrayTarget.isFallback && (
                <div className="mt-2 flex items-center rounded-lg bg-[var(--bg-canvas)]/70 px-2.5 py-1.5">
                  <UiGuideVisualPreview variant={activeXrayTarget.entry.previewVariant} />
                </div>
              )}

              <div className="mt-2.5 flex flex-col gap-1.5 text-[11px] leading-relaxed">
                <p className="text-[var(--text-secondary)]">
                  <strong className="font-semibold text-[var(--text-primary)]">Ý nghĩa: </strong>
                  {activeXrayTarget.entry.meaning}
                </p>
                <p className="rounded-lg bg-[var(--bg-canvas)]/75 px-2.5 py-1.5 text-[var(--text-secondary)]">
                  <strong className="font-semibold text-violet-700 dark:text-violet-300">
                    {activeXrayTarget.entry.kind === 'badge' ? '→ Tác dụng: ' : '→ Khi bấm: '}
                  </strong>
                  {activeXrayTarget.entry.onClickResult}
                </p>
              </div>

              {/* Safety / Cost impact chips */}
              <div className="mt-2.5 flex flex-wrap items-center gap-1">
                {activeXrayTarget.entry.impacts.map((imp) => {
                  const meta = UI_GUIDE_IMPACT_META[imp];
                  return (
                    <span
                      key={imp}
                      className={`rounded-full px-2 py-0.5 text-[9.5px] font-semibold ${meta.badgeClass}`}
                    >
                      {meta.label}
                    </span>
                  );
                })}
              </div>

              {/* Footer hint or interactive pinned actions */}
              {xrayPinnedTarget ? (
                <div className="mt-3 flex items-center justify-between gap-2 pt-1">
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => setXrayPinnedTarget(null)}
                      className="rounded-lg bg-[var(--bg-surface-2)] px-2 py-1 text-[10.5px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                    >
                      Bỏ ghim
                    </button>
                    {!activeXrayTarget.isFallback && (
                      <button
                        type="button"
                        onClick={() => {
                          onExitXRay();
                          onOpenDictionary(activeXrayTarget.entry.title);
                        }}
                        className="rounded-lg bg-[var(--bg-surface-2)] px-2 py-1 text-[10.5px] font-medium text-violet-700 hover:bg-violet-500/12 dark:text-violet-300"
                      >
                        Mở trong Từ điển
                      </button>
                    )}
                  </div>
                  {activeXrayTarget.isClickable && (
                    <button
                      type="button"
                      onClick={handleRunPinnedElement}
                      className="inline-flex items-center gap-1 rounded-lg bg-violet-600 px-2.5 py-1 text-[10.5px] font-semibold text-white transition-colors hover:bg-violet-500"
                    >
                      <Play className="h-3 w-3 fill-current" />
                      <span>Chạy thử ngay</span>
                      <ArrowRight className="h-3 w-3" />
                    </button>
                  )}
                </div>
              ) : (
                <div className="mt-2 text-[10px] text-[var(--text-muted)]">
                  Bấm vào mục này để ghim thẻ &amp; chọn chạy thử · Nhấn Esc để thoát
                </div>
              )}
            </div>
          )}
        </>
      )}

      {/* ── PILLAR 3: GLOBAL RICH HOVER HINT CARD (when Detailed Hints ON & X-Ray OFF) ── */}
      {!xrayActive && detailedHintsEnabled && hoverHint && hoverCardPos && (
        <div
          role="tooltip"
          style={{
            position: 'fixed',
            left: hoverCardPos.left,
            top: hoverCardPos.top,
            width: 326,
            zIndex: 74,
            pointerEvents: 'none'
          }}
          className="prism-modal animate-fade-slide-up rounded-xl px-3 py-2 shadow-[0_14px_36px_rgba(0,0,0,0.3)]"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11.5px] font-semibold leading-snug text-[var(--text-primary)]">
              {hoverHint.entry.title}
            </span>
            {hoverHint.entry.shortcut && (
              <kbd className="shrink-0 rounded-md bg-[var(--bg-surface-2)] px-1.5 py-0.5 font-mono text-[10px] font-medium text-[var(--text-secondary)]">
                {hoverHint.entry.shortcut}
              </kbd>
            )}
          </div>
          <p className="mt-0.5 text-[10.5px] leading-snug text-[var(--text-muted)]">
            {hoverHint.entry.meaning}
          </p>
          <p className="mt-1.5 rounded-lg bg-[var(--bg-canvas)]/70 px-2 py-1 text-[10.5px] leading-snug text-[var(--text-secondary)]">
            <span className="font-semibold text-violet-700 dark:text-violet-300">
              {hoverHint.entry.kind === 'badge' ? '→ Tác dụng: ' : '→ Khi bấm: '}
            </span>
            {hoverHint.entry.onClickResult}
          </p>
          <div className="mt-1.5 flex flex-wrap items-center gap-1">
            {hoverHint.entry.impacts.map((imp) => {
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
        </div>
      )}
    </>,
    document.body
  );
};
