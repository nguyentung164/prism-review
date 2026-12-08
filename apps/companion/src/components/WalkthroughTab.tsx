import React, { useEffect, useRef, useState } from 'react';
import { motion } from 'motion/react';
import {
  AlertOctagon,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Clock,
  ExternalLink,
  ShieldAlert,
  Sparkles
} from 'lucide-react';
import type { CompanionPermissionMode, PrWalkthroughBundle, ReviewRun } from '@prism/shared';
import type { CompanionApiClient } from '../api/companionClient';
import {
  EASE_OUT_EXPO,
  SPRING_BOUNCY,
  SPRING_SNAPPY,
  ShimmerBox,
  TAP_PRESS,
  staggerDelay
} from './motion/PrismMotion';
import { triggerHaptic } from '../utils/haptics';
import { AiInsightsPanel } from './AiInsightsPanel';

export interface WalkthroughRunProgress {
  subView: 'story' | 'insights';
  chapterIndex: number;
  checkedQa: Record<string, boolean>;
}

interface WalkthroughTabProps {
  run: ReviewRun | null;
  bundle: PrWalkthroughBundle | null;
  loading: boolean;
  client?: CompanionApiClient | null;
  permissionMode?: CompanionPermissionMode;
  progress?: WalkthroughRunProgress;
  onProgressChange?: (next: WalkthroughRunProgress) => void;
  onJumpToTriage: () => void;
  onOpenFileInDiff?: (filePath: string, line?: number) => void;
  onRunUpdated?: (run: ReviewRun) => void;
  onNotify?: (kind: 'success' | 'error' | 'info', text: string) => void;
}

export const WalkthroughTab: React.FC<WalkthroughTabProps> = ({
  run,
  bundle,
  loading,
  client = null,
  permissionMode = 'full',
  progress,
  onProgressChange,
  onJumpToTriage,
  onOpenFileInDiff,
  onRunUpdated,
  onNotify
}) => {
  const [localSubView, setLocalSubView] = useState<'story' | 'insights'>('story');
  const [localChapterIndex, setLocalChapterIndex] = useState(0);
  const [chapterDir, setChapterDir] = useState<1 | -1>(1);
  const [localCheckedQa, setLocalCheckedQa] = useState<Record<string, boolean>>({});
  const swipeOriginRef = useRef<{ x: number; y: number } | null>(null);

  // Reset local fallback state whenever run.id changes
  const runId = run?.id ?? null;
  useEffect(() => {
    setLocalSubView('story');
    setLocalChapterIndex(0);
    setLocalCheckedQa({});
  }, [runId]);

  const subView = progress ? progress.subView : localSubView;
  const chapterIndex = progress ? progress.chapterIndex : localChapterIndex;
  const checkedQa = progress ? progress.checkedQa : localCheckedQa;

  const updateProgress = (patch: Partial<WalkthroughRunProgress>) => {
    const next: WalkthroughRunProgress = {
      subView: patch.subView ?? subView,
      chapterIndex: patch.chapterIndex ?? chapterIndex,
      checkedQa: patch.checkedQa ?? checkedQa
    };
    if (onProgressChange) {
      onProgressChange(next);
    } else {
      setLocalSubView(next.subView);
      setLocalChapterIndex(next.chapterIndex);
      setLocalCheckedQa(next.checkedQa);
    }
  };

  const goToChapter = (nextIdx: number, total: number) => {
    const clamped = Math.max(0, Math.min(total - 1, nextIdx));
    if (clamped === chapterIndex) return;
    triggerHaptic('selection');
    setChapterDir(clamped > chapterIndex ? 1 : -1);
    updateProgress({ chapterIndex: clamped });
  };

  if (!run) {
    return (
      <div className="px-4 py-12 text-center text-sm text-[var(--text-muted)]">
        Chọn một phiên Review ở tab <strong>Inbox</strong> để xem Trình chiếu 60s.
      </div>
    );
  }

  const chapters = bundle?.chapters ?? [];
  const safeIndex = Math.min(chapterIndex, Math.max(0, chapters.length - 1));
  const chapter = chapters[safeIndex];

  const recBadge =
    bundle?.mergeRecommendation === 'ready'
      ? {
          label: 'Sẵn sàng Merge',
          cls: 'bg-emerald-500/14 text-emerald-700 dark:text-emerald-300',
          icon: <CheckCircle2 className="h-4 w-4 shrink-0" />
        }
      : bundle?.mergeRecommendation === 'block'
        ? {
            label: 'Chặn Merge — Cần xử lý lỗi nghiêm trọng',
            cls: 'bg-rose-500/14 text-rose-700 dark:text-rose-300',
            icon: <AlertOctagon className="h-4 w-4 shrink-0" />
          }
        : {
            label: 'Cần xem kỹ trước khi Merge',
            cls: 'bg-amber-500/14 text-amber-700 dark:text-amber-300',
            icon: <ShieldAlert className="h-4 w-4 shrink-0" />
          };

  return (
    <div className="mx-auto max-w-3xl space-y-4 px-4 py-4">
      {/* Sub-view Switcher with Gliding Spring Pill (always accessible even if Walkthrough fails) */}
      <div className="grid grid-cols-2 gap-1 rounded-2xl bg-[var(--bg-elevated)] p-1">
        <button
          type="button"
          onClick={() => {
            triggerHaptic('selection');
            updateProgress({ subView: 'story' });
          }}
          className={`relative h-9 rounded-xl text-xs font-semibold transition-colors ${
            subView === 'story' ? 'text-[var(--text-primary)]' : 'text-[var(--text-muted)]'
          }`}
        >
          {subView === 'story' && (
            <motion.span
              layoutId="walkthrough-subview-pill"
              transition={SPRING_SNAPPY}
              aria-hidden="true"
              className="absolute inset-0 rounded-xl bg-[var(--bg-surface)] shadow-[var(--shadow-card)]"
            />
          )}
          <span className="relative z-10">Trình chiếu 60s</span>
        </button>
        <button
          type="button"
          onClick={() => {
            triggerHaptic('selection');
            updateProgress({ subView: 'insights' });
          }}
          className={`relative h-9 rounded-xl text-xs font-semibold transition-colors ${
            subView === 'insights' ? 'text-[var(--text-primary)]' : 'text-[var(--text-muted)]'
          }`}
        >
          {subView === 'insights' && (
            <motion.span
              layoutId="walkthrough-subview-pill"
              transition={SPRING_SNAPPY}
              aria-hidden="true"
              className="absolute inset-0 rounded-xl bg-[var(--bg-surface)] shadow-[var(--shadow-card)]"
            />
          )}
          <span className="relative z-10">AI Slop &amp; Thẩm phán AI</span>
        </button>
      </div>

      {subView === 'insights' ? (
        <motion.div
          key="walkthrough-insights"
          initial={{ opacity: 0, x: 16 }}
          animate={{ opacity: 1, x: 0 }}
          transition={{ duration: 0.24, ease: EASE_OUT_EXPO }}
        >
          <AiInsightsPanel
            run={run}
            client={client}
            permissionMode={permissionMode}
            onRunUpdated={onRunUpdated}
            onNotify={onNotify ?? (() => {})}
          />
        </motion.div>
      ) : loading && !bundle ? (
        <div className="space-y-4">
          <ShimmerBox className="h-20 w-full rounded-2xl" />
          <div className="space-y-3 rounded-2xl bg-[var(--bg-surface)] p-4 shadow-[var(--shadow-card)]">
            <div className="flex justify-between">
              <ShimmerBox className="h-4 w-24" />
              <ShimmerBox className="h-5 w-14 rounded-full" />
            </div>
            <div className="flex gap-1.5">
              <ShimmerBox className="h-1.5 flex-1 rounded-full" />
              <ShimmerBox className="h-1.5 flex-1 rounded-full" />
              <ShimmerBox className="h-1.5 flex-1 rounded-full" />
            </div>
            <ShimmerBox className="h-6 w-2/3" />
            <ShimmerBox className="h-14 w-full" />
            <div className="grid grid-cols-2 gap-2">
              <ShimmerBox className="h-14 w-full" />
              <ShimmerBox className="h-14 w-full" />
            </div>
          </div>
        </div>
      ) : !bundle ? (
        <div className="rounded-2xl bg-[var(--bg-surface)] px-4 py-10 text-center text-sm text-[var(--text-muted)] shadow-[var(--shadow-card)]">
          Chưa có dữ liệu Trình chiếu 60s cho phiên này.
        </div>
      ) : (
        <motion.div
          key="walkthrough-story"
          initial={{ opacity: 0, x: -16 }}
          animate={{ opacity: 1, x: 0 }}
          transition={{ duration: 0.24, ease: EASE_OUT_EXPO }}
          className="space-y-4"
        >
          {/* Merge Recommendation Banner */}
          <motion.div
            initial={{ opacity: 0, y: 10 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.26, ease: EASE_OUT_EXPO }}
            className={`flex items-start gap-2.5 rounded-2xl p-3.5 ${recBadge.cls}`}
          >
            <div className="mt-0.5">{recBadge.icon}</div>
            <div className="min-w-0 flex-1">
              <div className="text-xs font-bold">{recBadge.label}</div>
              <p className="mt-1 text-xs leading-relaxed opacity-90">{bundle.executiveSummary}</p>
            </div>
          </motion.div>

          {/* Chapter Story Deck (Supports Horizontal Touch Swipe) */}
          {chapters.length > 0 && chapter && (
            <div
              onTouchStart={(e) => {
                const t = e.touches[0];
                if (t) swipeOriginRef.current = { x: t.clientX, y: t.clientY };
              }}
              onTouchEnd={(e) => {
                const start = swipeOriginRef.current;
                swipeOriginRef.current = null;
                const t = e.changedTouches[0];
                if (!start || !t) return;
                const dx = t.clientX - start.x;
                const dy = t.clientY - start.y;
                if (Math.abs(dx) > 52 && Math.abs(dx) > Math.abs(dy) * 1.45) {
                  if (dx < 0 && safeIndex < chapters.length - 1) {
                    goToChapter(safeIndex + 1, chapters.length);
                  } else if (dx > 0 && safeIndex > 0) {
                    goToChapter(safeIndex - 1, chapters.length);
                  }
                }
              }}
              className="touch-pan-y space-y-3 overflow-hidden rounded-2xl bg-[var(--bg-surface)] p-4 shadow-[var(--shadow-card)]"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 text-[11px] font-semibold text-violet-600 dark:text-violet-300">
                  <Sparkles className="h-3.5 w-3.5" />
                  <span>
                    Chương {safeIndex + 1}/{chapters.length}
                  </span>
                </div>
                <span className="inline-flex items-center gap-1 rounded-full bg-[var(--bg-surface-2)] px-2.5 py-0.5 font-mono text-[10.5px] text-[var(--text-muted)]">
                  <Clock className="h-3 w-3" />
                  {chapter.durationSeconds}s
                </span>
              </div>

              <div className="flex gap-1.5">
                {chapters.map((c, idx) => (
                  <button
                    key={c.id}
                    type="button"
                    onClick={() => goToChapter(idx, chapters.length)}
                    aria-label={`Chương ${idx + 1}`}
                    className="relative h-1.5 flex-1 overflow-hidden rounded-full bg-[var(--bg-surface-2)]"
                  >
                    <motion.span
                      aria-hidden="true"
                      initial={false}
                      animate={{
                        scaleX: idx <= safeIndex ? 1 : 0,
                        opacity: idx === safeIndex ? 1 : idx < safeIndex ? 0.5 : 0
                      }}
                      transition={{ duration: 0.32, ease: EASE_OUT_EXPO }}
                      style={{ transformOrigin: 'left center' }}
                      className="absolute inset-0 rounded-full bg-violet-500"
                    />
                  </button>
                ))}
              </div>

              {/* Animated Directional Chapter Content */}
              <motion.div
                key={chapter.id}
                initial={{ opacity: 0, x: chapterDir * 24 }}
                animate={{ opacity: 1, x: 0 }}
                transition={{ duration: 0.25, ease: EASE_OUT_EXPO }}
                className="space-y-3"
              >
                <div>
                  <h3 className="text-base font-bold text-[var(--text-primary)]">{chapter.title}</h3>
                  <p className="text-xs text-[var(--text-muted)]">{chapter.subtitle}</p>
                </div>

                <p className="text-[13px] leading-relaxed text-[var(--text-secondary)]">
                  {chapter.narration}
                </p>

                {chapter.metrics.length > 0 && (
                  <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                    {chapter.metrics.map((m, idx) => (
                      <motion.div
                        key={`${m.label}-${idx}`}
                        initial={{ opacity: 0, y: 8 }}
                        animate={{ opacity: 1, y: 0 }}
                        transition={{
                          duration: 0.22,
                          delay: staggerDelay(idx, 0.04, 0.16),
                          ease: EASE_OUT_EXPO
                        }}
                        className="rounded-xl bg-[var(--bg-surface-2)]/75 px-3 py-2"
                      >
                        <div className="text-[10.5px] text-[var(--text-muted)]">{m.label}</div>
                        <div
                          className={`mt-0.5 font-mono text-sm font-bold ${
                            m.tone === 'danger'
                              ? 'text-rose-600 dark:text-rose-400'
                              : m.tone === 'warn'
                                ? 'text-amber-600 dark:text-amber-400'
                                : m.tone === 'good'
                                  ? 'text-emerald-600 dark:text-emerald-400'
                                  : 'text-[var(--text-primary)]'
                          }`}
                        >
                          {m.value}
                        </div>
                      </motion.div>
                    ))}
                  </div>
                )}

                {chapter.highlights.length > 0 && (
                  <div className="space-y-2">
                    {chapter.highlights.map((h, idx) => (
                      <motion.div
                        key={`${h.title}-${idx}`}
                        initial={{ opacity: 0, y: 8 }}
                        animate={{ opacity: 1, y: 0 }}
                        transition={{
                          duration: 0.22,
                          delay: staggerDelay(idx, 0.035, 0.18),
                          ease: EASE_OUT_EXPO
                        }}
                        className="rounded-xl bg-[var(--bg-elevated)] p-3"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-xs font-semibold text-[var(--text-primary)]">
                            {h.title}
                          </span>
                          {h.badge && (
                            <span className="shrink-0 rounded-md bg-violet-500/14 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-violet-700 dark:text-violet-300">
                              {h.badge}
                            </span>
                          )}
                        </div>
                        <p className="mt-1 text-xs leading-snug text-[var(--text-secondary)]">
                          {h.detail}
                        </p>
                        {h.filePath &&
                          (onOpenFileInDiff ? (
                            <motion.button
                              type="button"
                              whileTap={TAP_PRESS}
                              transition={SPRING_SNAPPY}
                              onClick={() => {
                                triggerHaptic('light');
                                onOpenFileInDiff(h.filePath!, h.line);
                              }}
                              className="mt-1.5 inline-flex max-w-full items-center gap-1 rounded-lg bg-[var(--bg-surface)] px-2 py-1 font-mono text-[10.5px] text-violet-600 transition-colors dark:text-violet-300"
                            >
                              <span className="truncate">
                                {h.filePath}
                                {h.line ? `:${h.line}` : ''}
                              </span>
                              <ExternalLink className="h-3 w-3 shrink-0" />
                            </motion.button>
                          ) : (
                            <div className="mt-1 truncate font-mono text-[10.5px] text-[var(--text-muted)]">
                              {h.filePath}
                              {h.line ? `:${h.line}` : ''}
                            </div>
                          ))}
                      </motion.div>
                    ))}
                  </div>
                )}
              </motion.div>

              {/* Prev / Next touch buttons */}
              <div className="flex items-center justify-between gap-2 pt-1">
                <motion.button
                  type="button"
                  whileTap={TAP_PRESS}
                  transition={SPRING_SNAPPY}
                  disabled={safeIndex === 0}
                  onClick={() => goToChapter(safeIndex - 1, chapters.length)}
                  className="inline-flex h-11 flex-1 items-center justify-center gap-1 rounded-xl bg-[var(--bg-surface-2)] text-xs font-semibold text-[var(--text-primary)] disabled:opacity-40"
                >
                  <ChevronLeft className="h-4 w-4" />
                  <span>Trước</span>
                </motion.button>

                {safeIndex < chapters.length - 1 ? (
                  <motion.button
                    type="button"
                    whileTap={TAP_PRESS}
                    transition={SPRING_SNAPPY}
                    onClick={() => goToChapter(safeIndex + 1, chapters.length)}
                    className="inline-flex h-11 flex-1 items-center justify-center gap-1 rounded-xl bg-violet-600 text-xs font-semibold text-white"
                  >
                    <span>Chương tiếp</span>
                    <ChevronRight className="h-4 w-4" />
                  </motion.button>
                ) : (
                  <motion.button
                    type="button"
                    whileTap={TAP_PRESS}
                    transition={SPRING_SNAPPY}
                    onClick={() => {
                      triggerHaptic('medium');
                      onJumpToTriage();
                    }}
                    className="inline-flex h-11 flex-1 items-center justify-center gap-1 rounded-xl bg-emerald-600 text-xs font-semibold text-white"
                  >
                    <span>Sang duyệt lỗi →</span>
                  </motion.button>
                )}
              </div>
            </div>
          )}

          {/* Interactive QA Checklist with Spring Checkmark Pop */}
          {bundle.qaChecklist.length > 0 && (
            <div className="space-y-2 rounded-2xl bg-[var(--bg-surface)] p-4 shadow-[var(--shadow-card)]">
              <div className="text-xs font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                Checklist kiểm tra nhanh ({bundle.qaChecklist.length})
              </div>
              {bundle.qaChecklist.map((item) => {
                const done = Boolean(checkedQa[item.id]);
                return (
                  <motion.button
                    key={item.id}
                    type="button"
                    whileTap={{ scale: 0.985 }}
                    transition={SPRING_SNAPPY}
                    onClick={() => {
                      triggerHaptic('selection');
                      updateProgress({
                        checkedQa: { ...checkedQa, [item.id]: !checkedQa[item.id] }
                      });
                    }}
                    className="flex w-full items-start gap-2.5 rounded-xl bg-[var(--bg-elevated)] p-2.5 text-left"
                  >
                    <motion.span
                      animate={{ scale: done ? [0.78, 1.16, 1] : 1 }}
                      transition={SPRING_BOUNCY}
                      className={`mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded text-[10px] font-bold transition-colors ${
                        done
                          ? 'bg-emerald-500 text-white'
                          : 'bg-[var(--bg-surface-2)]'
                      }`}
                    >
                      {done ? '✓' : ''}
                    </motion.span>
                    <span
                      className={`flex-1 text-xs leading-snug transition-opacity ${
                        done
                          ? 'text-[var(--text-muted)] line-through opacity-70'
                          : 'text-[var(--text-primary)]'
                      }`}
                    >
                      {item.label}
                    </span>
                  </motion.button>
                );
              })}
            </div>
          )}
        </motion.div>
      )}
    </div>
  );
};
