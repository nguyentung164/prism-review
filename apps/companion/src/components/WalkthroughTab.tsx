import React, { useState } from 'react';
import {
  AlertOctagon,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Clock,
  ExternalLink,
  Loader2,
  ShieldAlert,
  Sparkles
} from 'lucide-react';
import type { PrWalkthroughBundle, ReviewRun } from '@prism/shared';
import type { CompanionApiClient } from '../api/companionClient';
import { triggerHaptic } from '../utils/haptics';
import { AiInsightsPanel } from './AiInsightsPanel';

interface WalkthroughTabProps {
  run: ReviewRun | null;
  bundle: PrWalkthroughBundle | null;
  loading: boolean;
  client?: CompanionApiClient | null;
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
  onJumpToTriage,
  onOpenFileInDiff,
  onRunUpdated,
  onNotify
}) => {
  const [subView, setSubView] = useState<'story' | 'insights'>('story');
  const [chapterIndex, setChapterIndex] = useState(0);
  const [checkedQa, setCheckedQa] = useState<Record<string, boolean>>({});

  if (!run) {
    return (
      <div className="px-4 py-12 text-center text-sm text-[var(--text-muted)]">
        Chọn một phiên Review ở tab <strong>Inbox</strong> để xem Trình chiếu 60s.
      </div>
    );
  }

  if (loading && !bundle) {
    return (
      <div className="flex flex-col items-center justify-center gap-3 py-16 text-xs text-[var(--text-muted)]">
        <Loader2 className="h-6 w-6 animate-spin text-violet-500" />
        <span>Đang tổng hợp Trình chiếu PR 60s…</span>
      </div>
    );
  }

  if (!bundle) {
    return (
      <div className="px-4 py-12 text-center text-sm text-[var(--text-muted)]">
        Chưa có dữ liệu Trình chiếu 60s cho phiên này.
      </div>
    );
  }

  const chapters = bundle.chapters;
  const safeIndex = Math.min(chapterIndex, Math.max(0, chapters.length - 1));
  const chapter = chapters[safeIndex];

  const recBadge =
    bundle.mergeRecommendation === 'ready'
      ? {
          label: 'Sẵn sàng Merge',
          cls: 'bg-emerald-500/14 text-emerald-700 dark:text-emerald-300',
          icon: <CheckCircle2 className="h-4 w-4 shrink-0" />
        }
      : bundle.mergeRecommendation === 'block'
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
      {/* Sub-view Switcher: 60s PR Story vs AI Slop Radar & Cross-Exam */}
      <div className="grid grid-cols-2 gap-1 rounded-2xl bg-[var(--bg-elevated)] p-1">
        <button
          type="button"
          onClick={() => {
            triggerHaptic('selection');
            setSubView('story');
          }}
          className={`h-9 rounded-xl text-xs font-semibold transition-colors ${
            subView === 'story'
              ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-[var(--shadow-card)]'
              : 'text-[var(--text-muted)]'
          }`}
        >
          Trình chiếu 60s
        </button>
        <button
          type="button"
          onClick={() => {
            triggerHaptic('selection');
            setSubView('insights');
          }}
          className={`h-9 rounded-xl text-xs font-semibold transition-colors ${
            subView === 'insights'
              ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-[var(--shadow-card)]'
              : 'text-[var(--text-muted)]'
          }`}
        >
          AI Slop &amp; Thẩm phán AI
        </button>
      </div>

      {subView === 'insights' ? (
        <AiInsightsPanel
          run={run}
          client={client}
          onRunUpdated={onRunUpdated}
          onNotify={onNotify ?? (() => {})}
        />
      ) : (
        <>
          {/* Merge Recommendation Banner */}
      <div className={`flex items-start gap-2.5 rounded-2xl p-3.5 ${recBadge.cls}`}>
        <div className="mt-0.5">{recBadge.icon}</div>
        <div className="min-w-0 flex-1">
          <div className="text-xs font-bold">{recBadge.label}</div>
          <p className="mt-1 text-xs leading-relaxed opacity-90">{bundle.executiveSummary}</p>
        </div>
      </div>

      {/* Chapter Progress Pills */}
      {chapters.length > 0 && chapter && (
        <div className="space-y-3 rounded-2xl bg-[var(--bg-surface)] p-4 shadow-[var(--shadow-card)]">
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
                onClick={() => setChapterIndex(idx)}
                aria-label={`Chương ${idx + 1}`}
                className={`h-1.5 flex-1 rounded-full transition-colors ${
                  idx === safeIndex
                    ? 'bg-violet-500'
                    : idx < safeIndex
                      ? 'bg-violet-500/45'
                      : 'bg-[var(--bg-surface-2)]'
                }`}
              />
            ))}
          </div>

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
                <div
                  key={`${m.label}-${idx}`}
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
                </div>
              ))}
            </div>
          )}

          {chapter.highlights.length > 0 && (
            <div className="space-y-2">
              {chapter.highlights.map((h, idx) => (
                <div
                  key={`${h.title}-${idx}`}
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
                  <p className="mt-1 text-xs leading-snug text-[var(--text-secondary)]">{h.detail}</p>
                  {h.filePath &&
                    (onOpenFileInDiff ? (
                      <button
                        type="button"
                        onClick={() => {
                          triggerHaptic('light');
                          onOpenFileInDiff(h.filePath!, h.line);
                        }}
                        className="mt-1.5 inline-flex max-w-full items-center gap-1 rounded-lg bg-[var(--bg-surface)] px-2 py-1 font-mono text-[10.5px] text-violet-600 transition-colors active:scale-[0.98] dark:text-violet-300"
                      >
                        <span className="truncate">
                          {h.filePath}
                          {h.line ? `:${h.line}` : ''}
                        </span>
                        <ExternalLink className="h-3 w-3 shrink-0" />
                      </button>
                    ) : (
                      <div className="mt-1 truncate font-mono text-[10.5px] text-[var(--text-muted)]">
                        {h.filePath}
                        {h.line ? `:${h.line}` : ''}
                      </div>
                    ))}
                </div>
              ))}
            </div>
          )}

          {/* Prev / Next touch buttons */}
          <div className="flex items-center justify-between gap-2 pt-1">
            <button
              type="button"
              disabled={safeIndex === 0}
              onClick={() => setChapterIndex((i) => Math.max(0, i - 1))}
              className="inline-flex h-11 flex-1 items-center justify-center gap-1 rounded-xl bg-[var(--bg-surface-2)] text-xs font-semibold text-[var(--text-primary)] disabled:opacity-40"
            >
              <ChevronLeft className="h-4 w-4" />
              <span>Trước</span>
            </button>

            {safeIndex < chapters.length - 1 ? (
              <button
                type="button"
                onClick={() => setChapterIndex((i) => Math.min(chapters.length - 1, i + 1))}
                className="inline-flex h-11 flex-1 items-center justify-center gap-1 rounded-xl bg-violet-600 text-xs font-semibold text-white"
              >
                <span>Chương tiếp</span>
                <ChevronRight className="h-4 w-4" />
              </button>
            ) : (
              <button
                type="button"
                onClick={onJumpToTriage}
                className="inline-flex h-11 flex-1 items-center justify-center gap-1 rounded-xl bg-emerald-600 text-xs font-semibold text-white"
              >
                <span>Sang duyệt lỗi →</span>
              </button>
            )}
          </div>
        </div>
      )}

      {/* Interactive QA Checklist */}
      {bundle.qaChecklist.length > 0 && (
        <div className="space-y-2 rounded-2xl bg-[var(--bg-surface)] p-4 shadow-[var(--shadow-card)]">
          <div className="text-xs font-semibold uppercase tracking-wider text-[var(--text-muted)]">
            Checklist kiểm tra nhanh ({bundle.qaChecklist.length})
          </div>
          {bundle.qaChecklist.map((item) => {
            const done = Boolean(checkedQa[item.id]);
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => {
                  triggerHaptic('selection');
                  setCheckedQa((prev) => ({ ...prev, [item.id]: !prev[item.id] }));
                }}
                className="flex w-full items-start gap-2.5 rounded-xl bg-[var(--bg-elevated)] p-2.5 text-left"
              >
                <span
                  className={`mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded text-[10px] font-bold transition-colors ${
                    done
                      ? 'bg-emerald-500 text-white'
                      : 'bg-[var(--bg-surface-2)]'
                  }`}
                >
                  {done ? '✓' : ''}
                </span>
                <span
                  className={`flex-1 text-xs leading-snug ${
                    done ? 'text-[var(--text-muted)] line-through' : 'text-[var(--text-primary)]'
                  }`}
                >
                  {item.label}
                </span>
              </button>
            );
          })}
        </div>
      )}
        </>
      )}
    </div>
  );
};
