import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  BookOpen,
  BookOpenCheck,
  Check,
  Compass,
  FlaskConical,
  GitPullRequest,
  Layers,
  Loader2,
  Network,
  Play,
  Send,
  ShieldCheck,
  Sparkles,
  X
} from 'lucide-react';
import type { GuideHubTab } from './ShortcutsHelpModal';
import type { VerificationStudioTab } from './VerificationStudioModal';

export interface InteractiveTourOverlayProps {
  open: boolean;
  stepIndex: number;
  onChangeStep: (index: number) => void;
  onClose: (completed: boolean) => void;
  hasActiveRun: boolean;
  startingDemo?: boolean;
  onStartDemoForTour: () => void;
  onEnsureCockpitPanesVisible?: () => void;
  onOpenGuideHub?: (tab?: GuideHubTab) => void;
  onOpenArchitectureGraph?: () => void;
  onOpenVerificationStudio?: (tab?: VerificationStudioTab) => void;
  onOpenRuleStudio?: () => void;
}

interface SpotlightRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

interface TourStepDef {
  id: string;
  badge: string;
  cockpitBadge?: string;
  title: string;
  cockpitTitle?: string;
  description: string;
  cockpitDescription?: string;
  highlights: string[];
  keys?: string[];
  requiresActiveRun: boolean;
  selectorLaunchpad?: string;
  selectorCockpit: string;
  fallbackSelector?: string;
  preferredSide: 'bottom' | 'right' | 'left' | 'top';
  cockpitPreferredSide?: 'bottom' | 'right' | 'left' | 'top';
  clampHeight?: number;
  accentBg: string;
  accentText: string;
  icon: React.ReactNode;
  previewActionLabel?: string;
  previewAction?: 'archify' | 'verification' | 'rules' | 'guide';
}

export const TOUR_TOTAL_STEPS = 6;

const TOUR_STEPS: TourStepDef[] = [
  {
    id: 'launchpad',
    badge: 'Khởi động · Nguồn PR',
    cockpitBadge: 'Nguồn PR · Không gian làm việc',
    title: 'Chọn Repo, PR GitHub hoặc mở PR mẫu tức thì',
    cockpitTitle: 'Đổi Repo, PR khác hoặc quay về Launchpad bất cứ lúc nào',
    description:
      'Tại Không gian làm việc, bạn có thể mở mọi Git repo để quét GitHub PR, so sánh nhánh local, quét Working Tree chưa commit — hoặc bấm “Mở PR mẫu” để trải nghiệm ngay PR 129 file.',
    cockpitDescription:
      'Bạn đang ở trong Cockpit của PR hiện tại. Bấm nút này trên thanh tiêu đề bất kỳ lúc nào để về Không gian làm việc — chọn Git repo khác, nạp GitHub PR, so sánh nhánh local hoặc quét Working Tree.',
    highlights: [
      'Mặc định dùng AST Only chạy cục bộ trong ~0.5 giây, chính xác 100%, không tốn token AI.',
      'Có thể đổi sang Claude Sub / Codex Sub trong menu Cài đặt trên thanh tiêu đề bất kỳ lúc nào.'
    ],
    requiresActiveRun: false,
    selectorLaunchpad: '[data-tour="launchpad-repo"]',
    selectorCockpit: '[data-tour="titlebar-home"]',
    fallbackSelector: '[data-tour="launchpad-demo"]',
    preferredSide: 'right',
    cockpitPreferredSide: 'bottom',
    accentBg: 'bg-violet-500/16',
    accentText: 'text-violet-700 dark:text-violet-300',
    icon: <GitPullRequest className="h-4 w-4" />
  },
  {
    id: 'cockpit-sidebar',
    badge: 'Cockpit 3 cột · Triplet',
    title: 'Sidebar gom Triplet & 5 tab lọc ưu tiên',
    description:
      'PrismReview tự động gom file .ts / .html / .scss / .spec của cùng 1 component thành 1 Nhóm duy nhất, đồng thời thu gọn toàn bộ file nhiễu (lockfile, snapshot, generated).',
    highlights: [
      'Dùng phím j / k để nhảy mượt 60 FPS giữa các nhóm theo thứ tự Rủi ro hoặc Trình tự đọc.',
      'Dùng phím 1 – 5 trên thanh tóm tắt để lọc nhanh Trùng lặp Repo DNA, Lệch chuẩn và Lỗi cứng AST.'
    ],
    keys: ['j', 'k', '1–5'],
    requiresActiveRun: true,
    selectorCockpit: '[data-tour="cockpit-sidebar"]',
    fallbackSelector: '[data-tour="summary-tabs"]',
    preferredSide: 'right',
    accentBg: 'bg-sky-500/16',
    accentText: 'text-sky-700 dark:text-sky-300',
    icon: <Layers className="h-4 w-4" />
  },
  {
    id: 'diff-workspace',
    badge: 'Duyệt nhanh · Sửa 1-click',
    title: 'Đọc Diff thông minh, chốt a/d & Auto-fix tại chỗ',
    description:
      'Mỗi lỗi hiển thị ngay dưới dòng code liên quan với giải thích rõ ràng. Bạn có thể chốt/bỏ qua tức thì bằng bàn phím, ghi bản vá thẳng vào file local (có Hoàn tác) hoặc gọi Soi AI riêng cho Unit này.',
    highlights: [
      'Phím a chốt lỗi, d bỏ qua (Hoàn tác trong 5s), c ẩn/hiện thẻ lỗi để đọc code thuần.',
      'Phím Z bật Zen Mode toàn màn hình; phím O mở thẳng dòng code trong Cursor / VS Code.'
    ],
    keys: ['a', 'd', 'Z', 'O'],
    requiresActiveRun: true,
    selectorCockpit: '[data-tour="diff-workspace"]',
    fallbackSelector: 'main',
    preferredSide: 'bottom',
    clampHeight: 330,
    accentBg: 'bg-emerald-500/16',
    accentText: 'text-emerald-700 dark:text-emerald-300',
    icon: <ShieldCheck className="h-4 w-4" />
  },
  {
    id: 'archify',
    badge: 'Archify Pro Studio',
    title: 'Sơ đồ Kiến trúc 6 Swimlane & Blast Radius',
    description:
      'Chỉ với 1 phím G, nhìn rõ toàn bộ kiến trúc PR theo 6 tầng, phát hiện ngay caller NGOÀI PR bị gãy (như TS2554) hoặc vòng lặp Circular, xem Luồng Sequence và đối chiếu Trước ↔ Sau PR.',
    highlights: [
      'Click trực tiếp bất kỳ node nào để spotlight toàn bộ đường phụ thuộc upstream / downstream.',
      'Hỗ trợ xuất ảnh PNG sắc nét và báo cáo HTML tương tác offline gửi cho team.'
    ],
    keys: ['G'],
    requiresActiveRun: true,
    selectorCockpit: '[data-tour="btn-archify"]',
    preferredSide: 'bottom',
    accentBg: 'bg-indigo-500/16',
    accentText: 'text-indigo-700 dark:text-indigo-300',
    icon: <Network className="h-4 w-4" />,
    previewActionLabel: 'Mở thử Archify',
    previewAction: 'archify'
  },
  {
    id: 'verification',
    badge: 'TestSprite · Autify · Visual Diff · MCP',
    title: 'Trung tâm Xác minh Runtime bằng Chromium thật',
    description:
      'Chạy 6 kịch bản E2E song song bằng Chrome sẵn có trên máy (~2 giây), Autify tự tìm & vá selector .spec bị gãy, kéo thanh Visual Diff so sánh từng pixel và copy cấu hình MCP Server (9 tools).',
    highlights: [
      'Badge số đỏ trên nút “Kiểm thử AI” cảnh báo ngay nếu PR làm gãy selector E2E.',
      'Dán config MCP vào Claude Code / Cursor / Codex để AI Agent tự hỏi PrismReview.'
    ],
    keys: ['T'],
    requiresActiveRun: true,
    selectorCockpit: '[data-tour="btn-verification"]',
    preferredSide: 'bottom',
    accentBg: 'bg-cyan-500/16',
    accentText: 'text-cyan-700 dark:text-cyan-300',
    icon: <FlaskConical className="h-4 w-4" />,
    previewActionLabel: 'Mở thử Kiểm thử AI',
    previewAction: 'verification'
  },
  {
    id: 'export-and-rules',
    badge: 'Khép kín vòng lặp AI',
    title: 'Rule Studio, Live Watch & Xuất Review 1 chạm',
    description:
      'Xuất nhận xét chuẩn xác lên GitHub PR hoặc copy Fix Prompt giao lại cho Claude/Codex. Bật Live Watch để xem lỗi tự động giảm khi AI sửa file, và vào Rule Studio viết luật tiếng Việt / ast-grep cho team.',
    highlights: [
      'Rule Studio tự đọc CLAUDE.md / REVIEW.md trong dự án và hỗ trợ Shadow Mode an toàn.',
      'Mở lại Cẩm nang & Phím tắt bất cứ lúc nào bằng phím ? hoặc nút ? trên thanh tiêu đề.'
    ],
    keys: ['⌘', 'K', '?'],
    requiresActiveRun: true,
    selectorCockpit: '[data-tour="btn-export"]',
    fallbackSelector: '[data-tour="btn-guide"]',
    preferredSide: 'bottom',
    accentBg: 'bg-amber-500/16',
    accentText: 'text-amber-700 dark:text-amber-300',
    icon: <Send className="h-4 w-4" />,
    previewActionLabel: 'Mở Cẩm nang đầy đủ',
    previewAction: 'guide'
  }
];

const CARD_WIDTH = 408;
const CARD_ESTIMATED_HEIGHT = 336;
const VIEWPORT_MARGIN = 16;
const SPOTLIGHT_PAD = 8;

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

export const InteractiveTourOverlay: React.FC<InteractiveTourOverlayProps> = ({
  open,
  stepIndex,
  onChangeStep,
  onClose,
  hasActiveRun,
  startingDemo = false,
  onStartDemoForTour,
  onEnsureCockpitPanesVisible,
  onOpenGuideHub,
  onOpenArchitectureGraph,
  onOpenVerificationStudio,
  onOpenRuleStudio
}) => {
  const safeIndex = clamp(stepIndex, 0, TOUR_STEPS.length - 1);
  const step = TOUR_STEPS[safeIndex];
  const needsDemoBridge = step.requiresActiveRun && !hasActiveRun;

  const [targetRect, setTargetRect] = useState<SpotlightRect | null>(null);
  const [viewport, setViewport] = useState<{ w: number; h: number }>(() => ({
    w: typeof window !== 'undefined' ? window.innerWidth : 1440,
    h: typeof window !== 'undefined' ? window.innerHeight : 920
  }));
  const [cardHeight, setCardHeight] = useState<number>(CARD_ESTIMATED_HEIGHT);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const scrolledStepRef = useRef<string | null>(null);

  useEffect(() => {
    if (!open) {
      scrolledStepRef.current = null;
      return;
    }
    const el = cardRef.current;
    if (!el) return;
    const syncHeight = () => {
      const h = el.offsetHeight;
      if (h > 0) setCardHeight(h);
    };
    syncHeight();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(syncHeight);
    ro.observe(el);
    return () => ro.disconnect();
  }, [open, safeIndex, needsDemoBridge, hasActiveRun]);

  // Ensure Cockpit sidebar is visible when spotlighting Sidebar step
  useEffect(() => {
    if (!open || !hasActiveRun) return;
    if (step.id === 'cockpit-sidebar' || step.id === 'diff-workspace') {
      onEnsureCockpitPanesVisible?.();
    }
  }, [open, hasActiveRun, step.id, onEnsureCockpitPanesVisible]);

  const measureTarget = useCallback(() => {
    if (!open) return;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    setViewport((prev) => (prev.w === vw && prev.h === vh ? prev : { w: vw, h: vh }));

    if (needsDemoBridge) {
      setTargetRect(null);
      return;
    }

    const primarySelector = hasActiveRun
      ? step.selectorCockpit
      : (step.selectorLaunchpad ?? step.selectorCockpit);

    const el =
      (document.querySelector(primarySelector) as HTMLElement | null) ??
      (step.fallbackSelector
        ? (document.querySelector(step.fallbackSelector) as HTMLElement | null)
        : null);

    if (!el) {
      setTargetRect(null);
      return;
    }

    const isTitlebarTarget = Boolean(el.closest('header'));
    const safeTopEdge = isTitlebarTarget ? 4 : 44;

    let raw = el.getBoundingClientRect();
    const stepKey = `${step.id}:${hasActiveRun ? 'c' : 'l'}`;
    if (
      !isTitlebarTarget &&
      scrolledStepRef.current !== stepKey &&
      (raw.top < safeTopEdge || raw.bottom > vh - 12)
    ) {
      scrolledStepRef.current = stepKey;
      try {
        el.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'nearest' });
        raw = el.getBoundingClientRect();
      } catch {
        // ignore
      }
    }

    if (raw.width < 4 || raw.height < 4) {
      setTargetRect(null);
      return;
    }

    const clampedTop = Math.max(safeTopEdge, raw.top);
    const visibleBottom = Math.min(vh - 12, raw.bottom);
    const availableH = visibleBottom - clampedTop;
    if (availableH < 24) {
      setTargetRect(null);
      return;
    }

    const clampedHeight = step.clampHeight ? Math.min(availableH, step.clampHeight) : availableH;
    const left = Math.max(4, raw.left);
    const maxVisibleW = Math.min(vw - left - 8, raw.right - left);
    if (maxVisibleW < 24) {
      setTargetRect(null);
      return;
    }

    setTargetRect({
      left,
      top: clampedTop,
      width: maxVisibleW,
      height: Math.max(24, clampedHeight)
    });
  }, [open, needsDemoBridge, hasActiveRun, step]);

  // Measure immediately + re-measure after layout settles (e.g. sidebar reveal or demo open)
  useLayoutEffect(() => {
    if (!open) return;
    measureTarget();
    const raf1 = requestAnimationFrame(() => {
      measureTarget();
    });
    const timer = window.setTimeout(measureTarget, 120);
    const onResize = () => measureTarget();
    window.addEventListener('resize', onResize);
    window.addEventListener('scroll', onResize, true);
    return () => {
      cancelAnimationFrame(raf1);
      window.clearTimeout(timer);
      window.removeEventListener('resize', onResize);
      window.removeEventListener('scroll', onResize, true);
    };
  }, [open, measureTarget]);

  // Keyboard navigation: Right/Enter = Next, Left = Back, Escape = Dismiss
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose(false);
        return;
      }
      if (e.key === 'ArrowRight') {
        e.preventDefault();
        e.stopPropagation();
        if (safeIndex < TOUR_STEPS.length - 1) {
          onChangeStep(safeIndex + 1);
        } else {
          onClose(true);
        }
        return;
      }
      if (e.key === 'Enter') {
        const activeTag = document.activeElement?.tagName;
        if (
          activeTag === 'BUTTON' ||
          activeTag === 'A' ||
          activeTag === 'INPUT' ||
          activeTag === 'TEXTAREA' ||
          activeTag === 'SELECT'
        ) {
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        if (safeIndex < TOUR_STEPS.length - 1) {
          onChangeStep(safeIndex + 1);
        } else {
          onClose(true);
        }
        return;
      }
      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        e.stopPropagation();
        if (safeIndex > 0) {
          onChangeStep(safeIndex - 1);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [open, safeIndex, onChangeStep, onClose]);

  const spotlightBox = useMemo<SpotlightRect | null>(() => {
    if (!targetRect) return null;
    const left = Math.max(4, targetRect.left - SPOTLIGHT_PAD);
    const top = Math.max(4, targetRect.top - SPOTLIGHT_PAD);
    const width = Math.min(viewport.w - left - 4, targetRect.width + SPOTLIGHT_PAD * 2);
    const height = Math.min(viewport.h - top - 4, targetRect.height + SPOTLIGHT_PAD * 2);
    return { left, top, width, height };
  }, [targetRect, viewport]);

  const cardPosition = useMemo<{
    left: number;
    top: number;
    caretStyle: React.CSSProperties | null;
  }>(() => {
    const cardW = Math.min(CARD_WIDTH, viewport.w - VIEWPORT_MARGIN * 2);
    const cardH = cardHeight || CARD_ESTIMATED_HEIGHT;

    if (!spotlightBox || !targetRect) {
      return {
        left: Math.round((viewport.w - cardW) / 2),
        top: Math.round(Math.max(VIEWPORT_MARGIN, (viewport.h - cardH) / 2 - 16)),
        caretStyle: null
      };
    }

    const gap = 16;
    const candidates: Array<{ side: TourStepDef['preferredSide']; left: number; top: number; fits: boolean }> = [
      {
        side: 'right',
        left: spotlightBox.left + spotlightBox.width + gap,
        top: spotlightBox.top,
        fits: spotlightBox.left + spotlightBox.width + gap + cardW <= viewport.w - VIEWPORT_MARGIN
      },
      {
        side: 'bottom',
        left: spotlightBox.left + spotlightBox.width / 2 - cardW / 2,
        top: spotlightBox.top + spotlightBox.height + gap,
        fits: spotlightBox.top + spotlightBox.height + gap + cardH <= viewport.h - VIEWPORT_MARGIN
      },
      {
        side: 'left',
        left: spotlightBox.left - cardW - gap,
        top: spotlightBox.top,
        fits: spotlightBox.left - cardW - gap >= VIEWPORT_MARGIN
      },
      {
        side: 'top',
        left: spotlightBox.left + spotlightBox.width / 2 - cardW / 2,
        top: spotlightBox.top - cardH - gap,
        fits: spotlightBox.top - cardH - gap >= VIEWPORT_MARGIN
      }
    ];

    const effectivePreferredSide =
      hasActiveRun && step.cockpitPreferredSide ? step.cockpitPreferredSide : step.preferredSide;
    const preferred = candidates.find((c) => c.side === effectivePreferredSide && c.fits);
    const chosen = preferred ?? candidates.find((c) => c.fits) ?? candidates[1];

    const left = Math.round(clamp(chosen.left, VIEWPORT_MARGIN, viewport.w - cardW - VIEWPORT_MARGIN));
    const top = Math.round(clamp(chosen.top, VIEWPORT_MARGIN, viewport.h - cardH - VIEWPORT_MARGIN));

    const CARET_SIZE = 10; // h-2.5 w-2.5
    const CARET_HALF = CARET_SIZE / 2;
    const EDGE_INSET = 22;
    const targetCenterX = targetRect.left + targetRect.width / 2;
    const targetCenterY = targetRect.top + targetRect.height / 2;

    let caretStyle: React.CSSProperties | null = null;
    if (chosen.side === 'bottom' && top >= spotlightBox.top + spotlightBox.height - 4) {
      const overlapLeft = Math.max(left + EDGE_INSET, targetRect.left);
      const overlapRight = Math.min(left + cardW - EDGE_INSET, targetRect.left + targetRect.width);
      const anchorX =
        targetRect.width > cardW && overlapRight > overlapLeft
          ? (overlapLeft + overlapRight) / 2
          : targetCenterX;
      const caretLeft = Math.round(
        clamp(anchorX - left - CARET_HALF, EDGE_INSET, cardW - EDGE_INSET - CARET_SIZE)
      );
      caretStyle = { top: -CARET_HALF, left: caretLeft };
    } else if (chosen.side === 'top' && top + cardH <= spotlightBox.top + 4) {
      const overlapLeft = Math.max(left + EDGE_INSET, targetRect.left);
      const overlapRight = Math.min(left + cardW - EDGE_INSET, targetRect.left + targetRect.width);
      const anchorX =
        targetRect.width > cardW && overlapRight > overlapLeft
          ? (overlapLeft + overlapRight) / 2
          : targetCenterX;
      const caretLeft = Math.round(
        clamp(anchorX - left - CARET_HALF, EDGE_INSET, cardW - EDGE_INSET - CARET_SIZE)
      );
      caretStyle = { bottom: -CARET_HALF, left: caretLeft };
    } else if (chosen.side === 'right' && left >= spotlightBox.left + spotlightBox.width - 4) {
      const overlapTop = Math.max(top + EDGE_INSET, targetRect.top);
      const overlapBottom = Math.min(top + cardH - EDGE_INSET, targetRect.top + targetRect.height);
      const anchorY =
        targetRect.height > cardH && overlapBottom > overlapTop
          ? (overlapTop + overlapBottom) / 2
          : targetCenterY;
      const caretTop = Math.round(
        clamp(anchorY - top - CARET_HALF, EDGE_INSET, cardH - EDGE_INSET - CARET_SIZE)
      );
      caretStyle = { left: -CARET_HALF, top: caretTop };
    } else if (chosen.side === 'left' && left + cardW <= spotlightBox.left + 4) {
      const overlapTop = Math.max(top + EDGE_INSET, targetRect.top);
      const overlapBottom = Math.min(top + cardH - EDGE_INSET, targetRect.top + targetRect.height);
      const anchorY =
        targetRect.height > cardH && overlapBottom > overlapTop
          ? (overlapTop + overlapBottom) / 2
          : targetCenterY;
      const caretTop = Math.round(
        clamp(anchorY - top - CARET_HALF, EDGE_INSET, cardH - EDGE_INSET - CARET_SIZE)
      );
      caretStyle = { right: -CARET_HALF, top: caretTop };
    }

    return { left, top, caretStyle };
  }, [spotlightBox, targetRect, viewport, step.preferredSide, step.cockpitPreferredSide, hasActiveRun, cardHeight]);

  if (!open) return null;

  const isFirst = safeIndex === 0;
  const isLast = safeIndex === TOUR_STEPS.length - 1;
  const activeBadge = hasActiveRun && step.cockpitBadge ? step.cockpitBadge : step.badge;
  const activeTitle = hasActiveRun && step.cockpitTitle ? step.cockpitTitle : step.title;
  const activeDescription =
    hasActiveRun && step.cockpitDescription ? step.cockpitDescription : step.description;

  const handlePreviewAction = () => {
    if (!step.previewAction) return;
    if (step.previewAction === 'archify') {
      onClose(false);
      onOpenArchitectureGraph?.();
    } else if (step.previewAction === 'verification') {
      onClose(false);
      onOpenVerificationStudio?.('e2e');
    } else if (step.previewAction === 'rules') {
      onClose(false);
      onOpenRuleStudio?.();
    } else if (step.previewAction === 'guide') {
      onClose(true);
      onOpenGuideHub?.('features');
    }
  };

  return (
    <div
      className="fixed inset-0 z-[70]"
      role="dialog"
      aria-modal="true"
      aria-label={`Hướng dẫn tương tác — Bước ${safeIndex + 1} trên ${TOUR_STEPS.length}`}
    >
      {/* Full-Viewport SVG Dimmer with True Rounded Spotlight Cutout */}
      <svg
        className="fixed inset-0 h-full w-full"
        width={viewport.w}
        height={viewport.h}
        onClick={(e) => {
          if (spotlightBox) {
            const x = e.clientX;
            const y = e.clientY;
            const insideSpotlight =
              x >= spotlightBox.left &&
              x <= spotlightBox.left + spotlightBox.width &&
              y >= spotlightBox.top &&
              y <= spotlightBox.top + spotlightBox.height;
            if (insideSpotlight) {
              return;
            }
          }
          onClose(false);
        }}
      >
        <defs>
          <mask id="prism-tour-spotlight-mask">
            <rect x="0" y="0" width={viewport.w} height={viewport.h} fill="white" />
            {spotlightBox && (
              <rect
                x={spotlightBox.left}
                y={spotlightBox.top}
                width={spotlightBox.width}
                height={spotlightBox.height}
                rx="14"
                ry="14"
                fill="black"
              />
            )}
          </mask>
        </defs>
        <rect
          x="0"
          y="0"
          width={viewport.w}
          height={viewport.h}
          fill="rgba(6, 8, 15, 0.64)"
          mask="url(#prism-tour-spotlight-mask)"
        />
      </svg>

      {/* Luminous Borderless Spotlight Halo Ring */}
      {spotlightBox && (
        <div
          className="pointer-events-none fixed rounded-[14px]"
          style={{
            left: `${spotlightBox.left}px`,
            top: `${spotlightBox.top}px`,
            width: `${spotlightBox.width}px`,
            height: `${spotlightBox.height}px`,
            boxShadow:
              '0 0 0 2px rgba(139, 92, 246, 0.88), 0 0 0 6px rgba(34, 211, 238, 0.16), 0 12px 36px -8px rgba(139, 92, 246, 0.45)',
            transition: 'all 220ms cubic-bezier(0.16, 1, 0.3, 1)'
          }}
        />
      )}

      {/* Floating Glass Tour Popover Card */}
      <div
        ref={cardRef}
        onClick={(e) => e.stopPropagation()}
        className="prism-modal animate-fade-slide-up fixed flex flex-col gap-3 rounded-2xl p-4"
        style={{
          width: `${Math.min(CARD_WIDTH, viewport.w - VIEWPORT_MARGIN * 2)}px`,
          left: `${cardPosition.left}px`,
          top: `${cardPosition.top}px`,
          transition: 'left 220ms cubic-bezier(0.16, 1, 0.3, 1), top 220ms cubic-bezier(0.16, 1, 0.3, 1)'
        }}
      >
        {/* Subtle Borderless Spatial Pointer Caret toward Spotlight Target */}
        {cardPosition.caretStyle && (
          <span
            aria-hidden="true"
            className="pointer-events-none absolute h-2.5 w-2.5 rotate-45 bg-[var(--bg-surface)]"
            style={cardPosition.caretStyle}
          />
        )}

        {/* Segmented 6-Step Progress Bar */}
        <div className="flex items-center gap-1">
          {TOUR_STEPS.map((st, idx) => {
            const done = idx < safeIndex;
            const current = idx === safeIndex;
            return (
              <button
                key={st.id}
                type="button"
                onClick={() => onChangeStep(idx)}
                title={`Bước ${idx + 1}: ${hasActiveRun && st.cockpitTitle ? st.cockpitTitle : st.title}`}
                aria-label={`Chuyển tới bước ${idx + 1}`}
                className="group flex h-2 flex-1 items-center py-0.5"
              >
                <span
                  className={`block h-1 w-full rounded-full transition-all ${
                    current
                      ? 'bg-gradient-to-r from-violet-500 to-cyan-400'
                      : done
                        ? 'bg-violet-500/45 group-hover:bg-violet-500/70'
                        : 'bg-[var(--bg-surface-2)] group-hover:bg-[var(--text-muted)]/35'
                  }`}
                />
              </button>
            );
          })}
        </div>

        {/* Header Row */}
        <div className="flex items-start justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2.5">
            <div
              className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-xl ${step.accentBg} ${step.accentText}`}
            >
              {step.icon}
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-1.5">
                <span className="font-mono text-[10px] font-bold text-violet-700 dark:text-violet-300">
                  BƯỚC {safeIndex + 1}/{TOUR_STEPS.length}
                </span>
                <span className="text-[10px] text-[var(--text-muted)]">·</span>
                <span className="truncate text-[10.5px] font-medium text-[var(--text-muted)]">
                  {activeBadge}
                </span>
              </div>
              <h3 className="mt-0.5 text-[14px] font-semibold leading-snug tracking-tight text-[var(--text-primary)]">
                {activeTitle}
              </h3>
            </div>
          </div>

          <button
            type="button"
            onClick={() => onClose(false)}
            aria-label="Đóng tour hướng dẫn"
            title="Đóng tour (Esc)"
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>

        {/* Description */}
        <p className="text-xs leading-relaxed text-[var(--text-secondary)]">{activeDescription}</p>

        {/* Key Highlights Box */}
        <div className="flex flex-col gap-1.5 rounded-xl bg-[var(--bg-canvas)]/65 p-2.5">
          {step.highlights.map((line, i) => (
            <div key={i} className="flex items-start gap-2 text-[11.5px] leading-relaxed">
              <Sparkles className="mt-0.5 h-3 w-3 shrink-0 text-violet-600 dark:text-violet-300" />
              <span className="text-[var(--text-secondary)]">{line}</span>
            </div>
          ))}
        </div>

        {/* Smart Launchpad -> Cockpit Demo Bridge when Step 2-6 is reached without an active PR */}
        {needsDemoBridge && (
          <div className="flex flex-col gap-2 rounded-xl bg-violet-500/12 p-3">
            <div className="flex items-center gap-1.5 text-[11.5px] font-semibold text-violet-700 dark:text-violet-200">
              <Compass className="h-3.5 w-3.5 shrink-0" />
              <span>Bước này nằm trong Cockpit PR</span>
            </div>
            <p className="text-[11px] leading-relaxed text-[var(--text-secondary)]">
              Mở nhanh PR mẫu Angular 129 file (~0.5 giây) để Tour tự động chiếu spotlight trực tiếp
              lên Sidebar, Diff, Archify và Kiểm thử AI thật.
            </p>
            <button
              type="button"
              disabled={startingDemo}
              onClick={onStartDemoForTour}
              className="prism-btn-glow inline-flex h-8 items-center justify-center gap-1.5 rounded-xl px-3 text-xs font-semibold"
            >
              {startingDemo ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Play className="h-3.5 w-3.5 fill-current" />
              )}
              <span>
                {startingDemo ? 'Đang nạp PR mẫu 129 file...' : 'Mở PR mẫu 129 file & tiếp tục Tour'}
              </span>
            </button>
          </div>
        )}

        {/* Shortcuts & Optional Try-Now Row */}
        {(step.keys || (step.previewActionLabel && (!needsDemoBridge || step.previewAction === 'guide'))) && (
          <div className="flex flex-wrap items-center justify-between gap-2">
            {step.keys ? (
              <div className="flex items-center gap-1 text-[10.5px] text-[var(--text-muted)]">
                <span>Phím nhanh:</span>
                {step.keys.map((k) => (
                  <kbd
                    key={k}
                    className="rounded-md bg-[var(--bg-surface-2)] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[var(--text-primary)]"
                  >
                    {k}
                  </kbd>
                ))}
              </div>
            ) : (
              <span />
            )}

            {step.previewActionLabel && (!needsDemoBridge || step.previewAction === 'guide') && (
              <button
                type="button"
                onClick={handlePreviewAction}
                className="inline-flex items-center gap-1 rounded-lg bg-[var(--bg-surface-2)]/85 px-2.5 py-1 text-[11px] font-semibold text-[var(--text-primary)] transition-colors hover:bg-violet-500/18 hover:text-violet-700 dark:hover:text-violet-200"
              >
                {step.previewAction === 'guide' ? (
                  <BookOpen className="h-3 w-3 text-violet-700 dark:text-violet-300" />
                ) : step.previewAction === 'rules' ? (
                  <BookOpenCheck className="h-3 w-3 text-violet-700 dark:text-violet-300" />
                ) : null}
                <span>{step.previewActionLabel}</span>
              </button>
            )}
          </div>
        )}

        {/* Footer Controls */}
        <div className="flex items-center justify-between gap-2 pt-1">
          <button
            type="button"
            onClick={() => onClose(false)}
            className="rounded-lg px-2 py-1 text-[11.5px] font-medium text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            Bỏ qua
          </button>

          <div className="flex items-center gap-1.5">
            {!isFirst && (
              <button
                type="button"
                onClick={() => onChangeStep(safeIndex - 1)}
                className="inline-flex h-8 items-center gap-1 rounded-xl bg-[var(--bg-surface-2)] px-3 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <ArrowLeft className="h-3.5 w-3.5" />
                <span>Trước</span>
              </button>
            )}

            {isLast ? (
              <button
                type="button"
                onClick={() => onClose(true)}
                className="prism-btn-glow inline-flex h-8 items-center gap-1.5 rounded-xl px-3.5 text-xs font-semibold"
              >
                <Check className="h-3.5 w-3.5" />
                <span>Hoàn tất</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={() => onChangeStep(safeIndex + 1)}
                className="prism-btn-glow inline-flex h-8 items-center gap-1.5 rounded-xl px-3.5 text-xs font-semibold"
              >
                <span>Tiếp theo</span>
                <ArrowRight className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
