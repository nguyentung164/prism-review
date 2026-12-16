import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowRight,
  Check,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Code2,
  Copy,
  Download,
  FileCode,
  Flame,
  GitBranch,
  GitPullRequest,
  Layers,
  ListChecks,
  Loader2,
  MessageSquare,
  Pause,
  Play,
  Radar,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  X,
} from 'lucide-react';
import type {
  AiSlopRadarReport,
  AiSlopSignalKind,
  PrWalkthroughBundle,
  PrWalkthroughChapter,
  ReviewRun,
} from '@prism/shared';
import { fileBasename, parseInlineMarkdown } from '../utils/format';
import { AiBadge } from './AiBadge';

export interface PrWalkthroughModalProps {
  isOpen: boolean;
  embedded?: boolean;
  run: ReviewRun;
  bundle: PrWalkthroughBundle | null;
  slopRadar: AiSlopRadarReport | null;
  loading: boolean;
  error?: string | null;
  onClose: () => void;
  onRefresh: () => void;
  onJumpToUnit: (unitId: string) => void;
  onJumpToFile: (filePath: string, line?: number) => void;
  onPeekExternalFile?: (filePath: string, line: number, title?: string, subtitle?: string) => void;
}

type ModalTab = 'walkthrough' | 'slop-radar';

function normalizeFilePath(rawPath: string): string {
  return rawPath.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
}

function formatSeconds(sec: number): string {
  const clamped = Math.max(0, Math.floor(sec));
  const m = String(Math.floor(clamped / 60)).padStart(2, '0');
  const s = String(clamped % 60).padStart(2, '0');
  return `${m}:${s}`;
}

function slugifyFilename(title: string): string {
  const slug = title
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return slug || 'pr-walkthrough';
}

const SLOP_KIND_META: Record<
  AiSlopSignalKind,
  { label: string; shortLabel: string; badgeClass: string }
> = {
  'silent-catch-swallow': {
    label: 'Nuốt lỗi catch{}',
    shortLabel: 'Catch rỗng',
    badgeClass: 'bg-rose-500/15 text-rose-700 dark:text-rose-300',
  },
  'deleted-test-assertion': {
    label: 'Xóa / Skip Test',
    shortLabel: 'Tắt test',
    badgeClass: 'bg-rose-500/15 text-rose-700 dark:text-rose-300',
  },
  'ai-verbose-comment': {
    label: 'Comment thừa kiểu AI',
    shortLabel: 'Comment thừa',
    badgeClass: 'bg-amber-500/15 text-amber-700 dark:text-amber-300',
  },
  'unused-abstraction': {
    label: 'Abstraction thừa',
    shortLabel: 'Abstraction thừa',
    badgeClass: 'bg-violet-500/15 text-violet-700 dark:text-violet-300',
  },
  'untyped-escape-hatch': {
    label: 'Bỏ qua type / lint',
    shortLabel: 'as any / ignore',
    badgeClass: 'bg-amber-500/15 text-amber-700 dark:text-amber-300',
  },
  'duplicate-boilerplate': {
    label: 'Trùng lặp boilerplate',
    shortLabel: 'Trùng lặp',
    badgeClass: 'bg-sky-500/15 text-sky-700 dark:text-sky-300',
  },
  'high-churn-rewrite': {
    label: 'File churn cao',
    shortLabel: 'Churn cao',
    badgeClass: 'bg-orange-500/15 text-orange-700 dark:text-orange-300',
  },
};

function getSlopScoreVisual(score: number): {
  textClass: string;
  pillClass: string;
  barClass: string;
  strokeColor: string;
  label: string;
} {
  if (score >= 55) {
    return {
      textClass: 'text-rose-700 dark:text-rose-300',
      pillClass: 'bg-rose-500/15 text-rose-700 dark:text-rose-300',
      barClass: 'bg-rose-500',
      strokeColor: '#f43f5e',
      label: 'Cảnh báo AI Slop cao',
    };
  }
  if (score >= 25) {
    return {
      textClass: 'text-amber-700 dark:text-amber-300',
      pillClass: 'bg-amber-500/15 text-amber-700 dark:text-amber-300',
      barClass: 'bg-amber-500',
      strokeColor: '#f59e0b',
      label: 'Pha trộn AI (Cần rà soát)',
    };
  }
  return {
    textClass: 'text-emerald-700 dark:text-emerald-300',
    pillClass: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300',
    barClass: 'bg-emerald-500',
    strokeColor: '#10b981',
    label: 'Code sạch (Human-clean)',
  };
}

function getMergeRecommendationMeta(
  rec: PrWalkthroughBundle['mergeRecommendation'],
): { label: string; className: string; icon: 'good' | 'warn' | 'danger' } {
  if (rec === 'block') {
    return {
      label: 'Chặn Merge',
      className: 'bg-rose-500/15 text-rose-700 dark:text-rose-300',
      icon: 'danger',
    };
  }
  if (rec === 'review-carefully') {
    return {
      label: 'Cần Review Kỹ',
      className: 'bg-amber-500/15 text-amber-700 dark:text-amber-300',
      icon: 'warn',
    };
  }
  return {
    label: 'Sẵn sàng Merge',
    className: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300',
    icon: 'good',
  };
}

function metricToneClass(tone: PrWalkthroughChapter['metrics'][number]['tone']): string {
  switch (tone) {
    case 'good':
      return 'text-emerald-700 dark:text-emerald-300';
    case 'warn':
      return 'text-amber-700 dark:text-amber-300';
    case 'danger':
      return 'text-rose-700 dark:text-rose-300';
    default:
      return 'text-[var(--text-primary)]';
  }
}

function renderInlineMarkdown(text: string): React.ReactNode {
  const segments = parseInlineMarkdown(text);
  if (segments.length === 1 && segments[0].type === 'text') {
    return text;
  }
  return segments.map((seg, idx) => {
    if (seg.type === 'code') {
      return (
        <code
          key={idx}
          className="mx-0.5 rounded bg-[var(--bg-surface-2)] px-1.5 py-0.5 font-mono text-[0.92em] font-medium text-[var(--text-primary)]"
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

export const PrWalkthroughModal: React.FC<PrWalkthroughModalProps> = ({
  isOpen,
  embedded = false,
  run,
  bundle,
  slopRadar,
  loading,
  error,
  onClose,
  onRefresh,
  onJumpToUnit,
  onJumpToFile,
  onPeekExternalFile,
}) => {
  const [activeTab, setActiveTab] = useState<ModalTab>('walkthrough');
  const [chapterIndex, setChapterIndex] = useState(0);
  const [isPlaying, setIsPlaying] = useState(false);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [checkedQaIds, setCheckedQaIds] = useState<Record<string, boolean>>({});
  const [copiedSlack, setCopiedSlack] = useState(false);
  const [downloadedHtml, setDownloadedHtml] = useState(false);
  const [selectedSlopKind, setSelectedSlopKind] = useState<AiSlopSignalKind | 'all'>('all');

  const effectiveSlop = slopRadar ?? run.slopRadar ?? null;
  const chapters = useMemo(() => bundle?.chapters ?? [], [bundle]);
  const totalDuration = useMemo(
    () => Math.max(1, bundle?.totalDurationSeconds ?? 60),
    [bundle],
  );

  const chapterStarts = useMemo(() => {
    const starts: number[] = [];
    let acc = 0;
    for (const ch of chapters) {
      starts.push(acc);
      acc += ch.durationSeconds || 12;
    }
    return starts;
  }, [chapters]);

  // Reset player & checklist state cleanly when switching runs or reopening
  useEffect(() => {
    setChapterIndex(0);
    setElapsedSec(0);
    setIsPlaying(false);
    setCheckedQaIds({});
    setSelectedSlopKind('all');
  }, [run.id, bundle?.id]);

  // Pause auto-play when closing modal or switching away from walkthrough tab
  useEffect(() => {
    if (!isOpen || activeTab !== 'walkthrough') {
      setIsPlaying(false);
    }
  }, [isOpen, activeTab]);

  // ArrowLeft / ArrowRight navigation while Walkthrough tab is active.
  // Escape dismissal is handled by App.tsx's top-down modal priority stack so child overlays
  // like CodePeekModal (z-50) always close before PrWalkthroughModal (z-[48]).
  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      // Do not steal arrow keys if a higher-priority dialog (e.g., CodePeekModal) is mounted above us
      const dialogs = document.querySelectorAll('[role="dialog"]');
      if (!embedded && dialogs.length > 1) {
        return;
      }

      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }

      if (activeTab === 'walkthrough' && chapters.length > 0) {
        if (e.key === 'ArrowRight') {
          e.preventDefault();
          const next = Math.min(chapters.length - 1, chapterIndex + 1);
          setChapterIndex(next);
          setElapsedSec(chapterStarts[next] ?? 0);
        } else if (e.key === 'ArrowLeft') {
          e.preventDefault();
          const prev = Math.max(0, chapterIndex - 1);
          setChapterIndex(prev);
          setElapsedSec(chapterStarts[prev] ?? 0);
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, embedded, activeTab, chapters.length, chapterIndex, chapterStarts]);

  // 60-second Story Auto-Advance Timer
  useEffect(() => {
    if (!isOpen || !isPlaying || activeTab !== 'walkthrough' || chapters.length === 0) {
      return;
    }

    const interval = window.setInterval(() => {
      setElapsedSec((prev) => {
        const next = prev + 0.1;
        if (next >= totalDuration) {
          setIsPlaying(false);
          setChapterIndex(Math.max(0, chapters.length - 1));
          return totalDuration;
        }
        let targetIdx = 0;
        for (let i = 0; i < chapterStarts.length; i++) {
          if (next >= chapterStarts[i]) targetIdx = i;
        }
        setChapterIndex((cur) => (cur !== targetIdx ? targetIdx : cur));
        return next;
      });
    }, 100);

    return () => window.clearInterval(interval);
  }, [isOpen, isPlaying, activeTab, chapters.length, chapterStarts, totalDuration]);

  const handleJumpChapter = useCallback(
    (idx: number) => {
      if (idx < 0 || idx >= chapters.length) return;
      setChapterIndex(idx);
      setElapsedSec(chapterStarts[idx] ?? 0);
    },
    [chapters.length, chapterStarts],
  );

  const handleTogglePlay = useCallback(() => {
    if (chapters.length === 0) return;
    if (isPlaying) {
      setIsPlaying(false);
      return;
    }
    if (elapsedSec >= totalDuration - 0.1) {
      setElapsedSec(0);
      setChapterIndex(0);
    }
    setIsPlaying(true);
  }, [chapters.length, isPlaying, elapsedSec, totalDuration]);

  const handleRestart = useCallback(() => {
    setIsPlaying(false);
    setElapsedSec(0);
    setChapterIndex(0);
  }, []);

  const handleCopySlack = useCallback(async () => {
    if (!bundle?.slackMarkdown) return;
    let ok = false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(bundle.slackMarkdown);
        ok = true;
      }
    } catch {
      ok = false;
    }
    if (!ok) {
      try {
        const ta = document.createElement('textarea');
        ta.value = bundle.slackMarkdown;
        ta.setAttribute('readonly', '');
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        ok = document.execCommand('copy');
        document.body.removeChild(ta);
      } catch {
        ok = false;
      }
    }
    if (ok) {
      setCopiedSlack(true);
      window.setTimeout(() => setCopiedSlack(false), 2200);
    }
  }, [bundle?.slackMarkdown]);

  const handleDownloadHtml = useCallback(() => {
    if (!bundle?.standaloneHtml) return;
    try {
      const blob = new Blob([bundle.standaloneHtml], { type: 'text/html;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `prism-walkthrough-${slugifyFilename(run.pr.title)}.html`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      setDownloadedHtml(true);
      window.setTimeout(() => setDownloadedHtml(false), 2200);
    } catch {
      // Download unsupported in environment
    }
  }, [bundle?.standaloneHtml, run.pr.title]);

  const prFileSet = useMemo(() => {
    const set = new Set<string>();
    for (const u of run.units) {
      for (const f of u.files) {
        if (f.path) set.add(normalizeFilePath(f.path));
      }
    }
    return set;
  }, [run.units]);

  const handleJumpFileAndClose = useCallback(
    (filePath: string, line?: number, title?: string) => {
      const normalized = normalizeFilePath(filePath);
      if (!prFileSet.has(normalized) && onPeekExternalFile) {
        onPeekExternalFile(
          normalized,
          Math.max(1, line ?? 1),
          title || fileBasename(normalized),
          'File ngoài PR (Blast Radius / Caller)'
        );
        return;
      }
      onJumpToFile(normalized, line);
      onClose();
    },
    [prFileSet, onPeekExternalFile, onJumpToFile, onClose],
  );

  const handleJumpUnitAndClose = useCallback(
    (unitId: string) => {
      onJumpToUnit(unitId);
      onClose();
    },
    [onJumpToUnit, onClose],
  );

  const filteredSignals = useMemo(() => {
    if (!effectiveSlop) return [];
    if (selectedSlopKind === 'all') return effectiveSlop.signals;
    return effectiveSlop.signals.filter((s) => s.kind === selectedSlopKind);
  }, [effectiveSlop, selectedSlopKind]);

  const checkedQaCount = useMemo(() => {
    if (!bundle) return 0;
    return bundle.qaChecklist.filter((q) => checkedQaIds[q.id]).length;
  }, [bundle, checkedQaIds]);

  if (!isOpen) return null;

  const activeChapter = chapters[chapterIndex] ?? chapters[0] ?? null;
  const progressPct = Math.min(100, Math.max(0, (elapsedSec / totalDuration) * 100));
  const slopScore = effectiveSlop?.overallSlopScore ?? 0;
  const slopVisual = getSlopScoreVisual(slopScore);
  const mergeMeta = bundle ? getMergeRecommendationMeta(bundle.mergeRecommendation) : null;

  // SVG ring gauge math for AI Slop Radar
  const gaugeRadius = 42;
  const gaugeCircumference = 2 * Math.PI * gaugeRadius;
  const gaugeDashOffset = gaugeCircumference * (1 - Math.max(0, Math.min(100, slopScore)) / 100);

  const walkthroughContent = (
    <>
      {/* Header */}
      <div
        className={
          embedded
            ? 'flex flex-wrap items-center justify-between gap-2 px-4 pb-3 pt-3.5 sm:px-6'
            : 'flex flex-col gap-3 bg-[var(--bg-elevated)]/70 px-5 py-4'
        }
      >
        {!embedded && (
          <div className="flex items-start justify-between gap-4">
            <div className="flex min-w-0 items-start gap-3">
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-violet-500/15 text-violet-700 dark:text-violet-300">
                <Sparkles className="h-4.5 w-4.5" />
              </div>
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="truncate text-sm font-semibold text-[var(--text-primary)]">
                    PR Walkthrough 60s &amp; AI Slop Radar
                  </h2>
                  {mergeMeta && (
                    <span
                      className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10.5px] font-semibold ${mergeMeta.className}`}
                    >
                      {mergeMeta.icon === 'good' ? (
                        <ShieldCheck className="h-3 w-3" />
                      ) : (
                        <ShieldAlert className="h-3 w-3" />
                      )}
                      {mergeMeta.label}
                    </span>
                  )}
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-2 text-[11px] text-[var(--text-muted)]">
                  <span className="truncate font-medium text-[var(--text-secondary)]">
                    {run.pr.number ? `#${run.pr.number} ` : ''}
                    {run.pr.title}
                  </span>
                  <span>·</span>
                  <span className="inline-flex items-center gap-1">
                    <GitPullRequest className="h-3 w-3 text-violet-700 dark:text-violet-300" />@
                    {run.pr.author}
                  </span>
                  <span>·</span>
                  <span
                    className="inline-flex items-center gap-1 font-mono text-[10.5px]"
                    title={`${run.pr.headRef} → ${run.pr.baseRef}`}
                  >
                    <GitBranch className="h-3 w-3" />
                    {/^[0-9a-f]{40}$/i.test(run.pr.headRef)
                      ? run.pr.headRef.slice(0, 7)
                      : run.pr.headRef}{' '}
                    →{' '}
                    {/^[0-9a-f]{40}$/i.test(run.pr.baseRef)
                      ? run.pr.baseRef.slice(0, 7)
                      : run.pr.baseRef}
                  </span>
                </div>
              </div>
            </div>

            <div className="flex shrink-0 items-center gap-1.5">
              <button
                type="button"
                onClick={onRefresh}
                disabled={loading}
                title="Tính lại Walkthrough & AI Slop Radar"
                className="inline-flex items-center gap-1 rounded-lg bg-[var(--bg-surface)] px-2.5 py-1.5 text-[11.5px] font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
                <span>Làm mới</span>
              </button>
              <button
                type="button"
                onClick={onClose}
                aria-label="Đóng cửa sổ"
                className="rounded-lg p-1.5 text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          </div>
        )}

        {/* Segmented Switcher */}
        <div
          className={
            embedded
              ? 'flex w-full flex-wrap items-center justify-between gap-2'
              : 'flex flex-wrap items-center justify-between gap-2'
          }
        >
          <div className="flex flex-wrap items-center gap-2">
            <div
              role="tablist"
              aria-label="Chế độ xem PR Walkthrough"
              className="inline-flex items-center gap-1 rounded-xl bg-[var(--bg-elevated)]/85 p-1"
            >
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'walkthrough'}
                onClick={() => setActiveTab('walkthrough')}
                className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1 text-xs font-semibold transition-all ${
                  activeTab === 'walkthrough'
                    ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs'
                    : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                }`}
              >
                <Play className="h-3.5 w-3.5 text-violet-700 dark:text-violet-300" />
                <span>Trình chiếu 60s (5 Chương)</span>
              </button>

              <button
                type="button"
                role="tab"
                data-ui-guide="studio-slop-radar"
                aria-selected={activeTab === 'slop-radar'}
                onClick={() => setActiveTab('slop-radar')}
                className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1 text-xs font-semibold transition-all ${
                  activeTab === 'slop-radar'
                    ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs'
                    : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                }`}
              >
                <Radar className="h-3.5 w-3.5 text-cyan-700 dark:text-cyan-300" />
                <span>AI Slop Radar</span>
                {effectiveSlop && (
                  <span
                    className={`rounded-full px-1.5 py-0 font-mono text-[10px] font-bold tabular-nums ${slopVisual.pillClass}`}
                  >
                    {effectiveSlop.overallSlopScore}/100
                  </span>
                )}
              </button>
            </div>

            <AiBadge
              size="sm"
              variant="local"
              label="0 AI · Cục bộ"
              title="Trình chiếu 60s & AI Slop Radar phân tích 100% cục bộ bằng AST/heuristic — không gọi AI, không tốn token"
            />

            {embedded && mergeMeta && (
              <span
                className={`inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[10.5px] font-semibold ${mergeMeta.className}`}
              >
                {mergeMeta.icon === 'good' ? (
                  <ShieldCheck className="h-3 w-3" />
                ) : (
                  <ShieldAlert className="h-3 w-3" />
                )}
                {mergeMeta.label}
              </span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {activeTab === 'walkthrough' && bundle && (
              <>
                <button
                  type="button"
                  onClick={() => void handleCopySlack()}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--bg-surface)] px-2.5 py-1.5 text-[11.5px] font-semibold text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-surface-2)]"
                >
                  {copiedSlack ? (
                    <Check className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                  ) : (
                    <Copy className="h-3.5 w-3.5 text-violet-700 dark:text-violet-300" />
                  )}
                  <span>{copiedSlack ? 'Đã copy Slack / PR!' : 'Copy Slack / PR Summary'}</span>
                </button>

                <button
                  type="button"
                  onClick={handleDownloadHtml}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--bg-surface)] px-2.5 py-1.5 text-[11.5px] font-semibold text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-surface-2)]"
                >
                  {downloadedHtml ? (
                    <Check className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                  ) : (
                    <Download className="h-3.5 w-3.5 text-cyan-700 dark:text-cyan-300" />
                  )}
                  <span>
                    {downloadedHtml ? 'Đã tải file HTML!' : 'Tải HTML trình chiếu độc lập'}
                  </span>
                </button>
              </>
            )}

            {embedded && (
              <button
                type="button"
                onClick={onRefresh}
                disabled={loading}
                title="Tính lại Walkthrough & AI Slop Radar"
                className="inline-flex items-center gap-1 rounded-lg bg-[var(--bg-surface)] px-2.5 py-1.5 text-[11.5px] font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
                <span>Làm mới</span>
              </button>
            )}
          </div>
        </div>
      </div>

        {/* Error Banner */}
        {error && (
          <div
            className={`${
              embedded ? 'mx-4 mb-3 sm:mx-6' : 'mx-5 mt-3'
            } flex items-center justify-between gap-3 rounded-xl bg-rose-500/12 px-3.5 py-2.5 text-xs text-rose-700 dark:text-rose-300`}
          >
            <div className="flex items-center gap-2">
              <AlertTriangle className="h-4 w-4 shrink-0" />
              <span>{error}</span>
            </div>
            <button
              type="button"
              onClick={onRefresh}
              className="shrink-0 rounded-lg bg-rose-500/15 px-2.5 py-1 font-semibold hover:bg-rose-500/25"
            >
              Thử lại
            </button>
          </div>
        )}

        {/* Body */}
        <div
          className={
            embedded
              ? 'flex-1 overflow-y-auto px-4 pb-6 pt-1 sm:px-6'
              : 'flex-1 overflow-y-auto px-5 py-4'
          }
        >
          {loading && !bundle && !effectiveSlop ? (
            <div className="flex flex-col items-center justify-center gap-3 py-20 text-center">
              <Loader2 className="h-7 w-7 animate-spin text-violet-600 dark:text-violet-400" />
              <div className="text-xs font-semibold text-[var(--text-primary)]">
                Đang tổng hợp trình chiếu 60s &amp; quét AI Slop Radar...
              </div>
              <p className="text-[11px] text-[var(--text-muted)]">
                Phân tích AST 100% local, không tốn token AI.
              </p>
            </div>
          ) : activeTab === 'walkthrough' ? (
            !bundle || !activeChapter ? (
              <div className="flex flex-col items-center justify-center gap-3 py-16 text-center">
                <Sparkles className="h-7 w-7 text-[var(--text-muted)]" />
                <p className="text-xs text-[var(--text-secondary)]">
                  Chưa có dữ liệu trình chiếu PR cho phiên review này.
                </p>
                <button
                  type="button"
                  onClick={onRefresh}
                  className="prism-btn-glow rounded-xl px-4 py-2 text-xs font-semibold"
                >
                  Tạo PR Walkthrough 60s
                </button>
              </div>
            ) : (
              <div className="flex flex-col gap-4">
                {/* 60s Interactive Story Player Bar */}
                <section className="prism-card rounded-xl p-3.5">
                  <div className="flex flex-wrap items-center justify-between gap-2.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        onClick={handleTogglePlay}
                        className="prism-btn-glow inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold"
                      >
                        {isPlaying ? (
                          <>
                            <Pause className="h-3.5 w-3.5" />
                            <span>Tạm dừng</span>
                          </>
                        ) : (
                          <>
                            <Play className="h-3.5 w-3.5" />
                            <span>Phát tự động</span>
                          </>
                        )}
                      </button>

                      <button
                        type="button"
                        onClick={() => handleJumpChapter(Math.max(0, chapterIndex - 1))}
                        disabled={chapterIndex <= 0}
                        className="inline-flex items-center gap-1 rounded-lg bg-[var(--bg-canvas)]/70 px-2.5 py-1.5 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-40"
                      >
                        <ChevronLeft className="h-3.5 w-3.5" />
                        <span>Trước</span>
                      </button>

                      <button
                        type="button"
                        onClick={() =>
                          handleJumpChapter(Math.min(chapters.length - 1, chapterIndex + 1))
                        }
                        disabled={chapterIndex >= chapters.length - 1}
                        className="inline-flex items-center gap-1 rounded-lg bg-[var(--bg-canvas)]/70 px-2.5 py-1.5 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-40"
                      >
                        <span>Tiếp</span>
                        <ChevronRight className="h-3.5 w-3.5" />
                      </button>

                      <button
                        type="button"
                        onClick={handleRestart}
                        title="Phát lại từ đầu"
                        className="inline-flex items-center gap-1 rounded-lg bg-[var(--bg-canvas)]/70 px-2 py-1.5 text-xs text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                      >
                        <RotateCcw className="h-3.5 w-3.5" />
                      </button>
                    </div>

                    <div className="flex items-center gap-2 font-mono text-xs font-semibold text-[var(--text-secondary)] tabular-nums">
                      <span>
                        Chương {activeChapter.index}/{chapters.length}
                      </span>
                      <span className="text-[var(--text-muted)]">·</span>
                      <span className="text-[var(--text-primary)]">
                        {formatSeconds(elapsedSec)} / {formatSeconds(totalDuration)}
                      </span>
                    </div>
                  </div>

                  {/* Progress bar */}
                  <div className="mt-3 h-1.5 w-full overflow-hidden rounded-full bg-[var(--bg-canvas)]/80">
                    <div
                      className="h-full rounded-full bg-gradient-to-r from-violet-500 via-indigo-500 to-cyan-400 transition-[width] duration-100 ease-linear"
                      style={{ width: `${progressPct}%` }}
                    />
                  </div>

                  {/* 5 Chapter Stepper Pills */}
                  <div className="mt-3 grid grid-cols-2 gap-1.5 sm:grid-cols-5">
                    {chapters.map((ch, idx) => {
                      const active = idx === chapterIndex;
                      const passed = idx < chapterIndex;
                      return (
                        <button
                          key={ch.id}
                          type="button"
                          onClick={() => handleJumpChapter(idx)}
                          className={`prism-hover-card flex flex-col gap-0.5 rounded-lg px-2.5 py-2 text-left transition-all ${
                            active
                              ? 'bg-violet-500/20 text-[var(--text-primary)] shadow-xs'
                              : passed
                                ? 'bg-[var(--bg-canvas)]/75 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]'
                                : 'bg-[var(--bg-canvas)]/45 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                          }`}
                        >
                          <div className="flex items-center justify-between gap-1 font-mono text-[10px] font-bold tabular-nums">
                            <span
                              className={
                                active
                                  ? 'text-violet-700 dark:text-violet-300'
                                  : passed
                                    ? 'text-emerald-700 dark:text-emerald-300'
                                    : ''
                              }
                            >
                              0{ch.index}
                            </span>
                            <span>{ch.durationSeconds}s</span>
                          </div>
                          <span className="line-clamp-1 text-[11px] font-semibold">
                            {renderInlineMarkdown(ch.title)}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </section>

                {/* Narrated Briefing Card + KPI Tiles */}
                <section className="prism-card flex flex-col gap-3.5 rounded-xl p-4">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div>
                      <div className="font-mono text-[10.5px] font-bold uppercase tracking-wider text-violet-700 dark:text-violet-300">
                        Chương {activeChapter.index} / {chapters.length} ·{' '}
                        {activeChapter.durationSeconds} giây
                      </div>
                      <h3 className="mt-0.5 text-base font-bold text-[var(--text-primary)]">
                        {renderInlineMarkdown(activeChapter.title)}
                      </h3>
                      <p className="text-xs text-[var(--text-muted)]">
                        {renderInlineMarkdown(activeChapter.subtitle)}
                      </p>
                    </div>
                  </div>

                  <div className="rounded-xl bg-[var(--bg-canvas)]/65 px-3.5 py-3 text-[13px] leading-relaxed text-[var(--text-primary)]">
                    {renderInlineMarkdown(activeChapter.narration)}
                  </div>

                  {/* Metric KPI Tiles */}
                  <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
                    {activeChapter.metrics.map((m, idx) => (
                      <div
                        key={`${activeChapter.id}-m-${idx}`}
                        className="rounded-xl bg-[var(--bg-canvas)]/60 px-3 py-2.5"
                      >
                        <div className="text-[11px] text-[var(--text-muted)]">{m.label}</div>
                        <div
                          className={`mt-1 truncate font-mono text-sm font-bold tabular-nums ${metricToneClass(m.tone)}`}
                        >
                          {m.value}
                        </div>
                      </div>
                    ))}
                  </div>

                  {/* Clickable Highlights */}
                  {activeChapter.highlights.length > 0 && (
                    <div className="flex flex-col gap-1.5">
                      <div className="text-[11px] font-semibold uppercase tracking-wide text-[var(--text-muted)]">
                        Điểm nhấn chính (bấm để nhảy thẳng tới code / nhóm)
                      </div>
                      {activeChapter.highlights.map((h, idx) => {
                        const canJump = Boolean(h.filePath || h.unitId);
                        return (
                          <div
                            key={`${activeChapter.id}-hl-${idx}`}
                            className="prism-hover-card flex flex-col justify-between gap-2 rounded-xl bg-[var(--bg-canvas)]/55 px-3 py-2.5 hover:bg-[var(--bg-hover)]/80 sm:flex-row sm:items-center"
                          >
                            <div className="min-w-0 flex-1">
                              <div className="flex flex-wrap items-center gap-1.5">
                                {h.badge && (
                                  <span className="rounded-md bg-violet-500/15 px-1.5 py-0.5 font-mono text-[9.5px] font-bold text-violet-700 dark:text-violet-300">
                                    {h.badge}
                                  </span>
                                )}
                                <span className="text-xs font-semibold text-[var(--text-primary)]">
                                  {renderInlineMarkdown(h.title)}
                                </span>
                              </div>
                              <p className="mt-0.5 text-[11.5px] text-[var(--text-secondary)]">
                                {renderInlineMarkdown(h.detail)}
                              </p>
                              {h.filePath && (
                                <div className="mt-1 font-mono text-[10.5px] text-cyan-700 dark:text-cyan-300">
                                  {h.filePath}
                                  {h.line ? `:${h.line}` : ''}
                                </div>
                              )}
                            </div>

                            {canJump && (
                              <div className="flex shrink-0 items-center gap-1.5">
                                {h.filePath && (
                                  <button
                                    type="button"
                                    onClick={() => handleJumpFileAndClose(h.filePath!, h.line, h.title)}
                                    className="inline-flex items-center gap-1 rounded-lg bg-[var(--bg-surface)] px-2.5 py-1.5 text-[11px] font-semibold text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-surface-2)]"
                                  >
                                    <FileCode className="h-3 w-3 text-cyan-700 dark:text-cyan-300" />
                                    <span>Mở file</span>
                                  </button>
                                )}
                                {h.unitId && (
                                  <button
                                    type="button"
                                    onClick={() => handleJumpUnitAndClose(h.unitId!)}
                                    className="inline-flex items-center gap-1 rounded-lg bg-[var(--bg-surface)] px-2.5 py-1.5 text-[11px] font-semibold text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-surface-2)] hover:text-[var(--text-primary)]"
                                  >
                                    <span>Nhóm</span>
                                    <ArrowRight className="h-3 w-3" />
                                  </button>
                                )}
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </section>

                {/* Interactive QA Checklist */}
                <section className="prism-card rounded-xl p-4">
                  <div className="mb-2.5 flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
                      <ListChecks className="h-4 w-4 text-emerald-700 dark:text-emerald-300" />
                      <span>Checklist QA &amp; Tech Lead trước khi Merge</span>
                    </div>
                    <span className="rounded-full bg-[var(--bg-canvas)]/75 px-2 py-0.5 font-mono text-[10.5px] font-semibold text-[var(--text-secondary)] tabular-nums">
                      {checkedQaCount}/{bundle.qaChecklist.length} đã kiểm
                    </span>
                  </div>

                  <div className="flex flex-col gap-1.5">
                    {bundle.qaChecklist.map((item) => {
                      const checked = Boolean(checkedQaIds[item.id]);
                      return (
                        <div
                          key={item.id}
                          className="prism-hover-card flex items-start justify-between gap-2 rounded-xl bg-[var(--bg-canvas)]/55 px-3 py-2 hover:bg-[var(--bg-hover)]/80"
                        >
                          <label className="flex min-w-0 flex-1 cursor-pointer items-start gap-2.5">
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() =>
                                setCheckedQaIds((prev) => ({
                                  ...prev,
                                  [item.id]: !prev[item.id],
                                }))
                              }
                              className="mt-0.5 h-3.5 w-3.5 shrink-0 accent-violet-600"
                            />
                            <div className="min-w-0 flex-1">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span
                                  className={`rounded-md px-1.5 py-0 font-mono text-[9.5px] font-bold uppercase ${
                                    item.priority === 'must'
                                      ? 'bg-rose-500/15 text-rose-700 dark:text-rose-300'
                                      : 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                                  }`}
                                >
                                  {item.priority === 'must' ? 'Bắt buộc' : 'Nên kiểm'}
                                </span>
                                <span
                                  className={`text-xs ${
                                    checked
                                      ? 'text-[var(--text-muted)] line-through'
                                      : 'text-[var(--text-primary)]'
                                  }`}
                                >
                                  {renderInlineMarkdown(item.label)}
                                </span>
                              </div>
                              {(item.routePath || item.filePath) && (
                                <div className="mt-0.5 font-mono text-[10.5px] text-[var(--text-muted)]">
                                  {item.routePath ? `Route: ${item.routePath}` : item.filePath}
                                </div>
                              )}
                            </div>
                          </label>

                          {item.filePath && (
                            <button
                              type="button"
                              onClick={() => handleJumpFileAndClose(item.filePath!)}
                              className="shrink-0 rounded-lg bg-[var(--bg-surface)] px-2 py-1 font-mono text-[10.5px] font-semibold text-cyan-700 transition-colors hover:bg-[var(--bg-surface-2)] dark:text-cyan-300"
                            >
                              {fileBasename(item.filePath)}
                            </button>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </section>
              </div>
            )
          ) : (
            /* AI Slop Radar Tab */
            !effectiveSlop ? (
              <div className="flex flex-col items-center justify-center gap-3 py-16 text-center">
                <Radar className="h-7 w-7 text-[var(--text-muted)]" />
                <p className="text-xs text-[var(--text-secondary)]">
                  Chưa có báo cáo AI Slop Radar cho PR này.
                </p>
                <button
                  type="button"
                  onClick={onRefresh}
                  className="prism-btn-glow rounded-xl px-4 py-2 text-xs font-semibold"
                >
                  Chạy AI Slop Radar ngay
                </button>
              </div>
            ) : (
              <div className="flex flex-col gap-4">
                {/* Overall Gauge & Summary Hero */}
                <section className="prism-card flex flex-col items-center gap-4 rounded-xl p-4 sm:flex-row">
                  <div className="relative flex h-28 w-28 shrink-0 items-center justify-center">
                    <svg className="h-28 w-28 -rotate-90" viewBox="0 0 100 100" aria-hidden="true">
                      <circle
                        cx="50"
                        cy="50"
                        r={gaugeRadius}
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="8"
                        className="text-[var(--bg-canvas)]"
                      />
                      <circle
                        cx="50"
                        cy="50"
                        r={gaugeRadius}
                        fill="none"
                        stroke={slopVisual.strokeColor}
                        strokeWidth="8"
                        strokeLinecap="round"
                        strokeDasharray={gaugeCircumference}
                        strokeDashoffset={gaugeDashOffset}
                      />
                    </svg>
                    <div className="absolute inset-0 flex flex-col items-center justify-center">
                      <span
                        className={`font-mono text-2xl font-bold tabular-nums ${slopVisual.textClass}`}
                      >
                        {effectiveSlop.overallSlopScore}
                      </span>
                      <span className="font-mono text-[10px] text-[var(--text-muted)]">/ 100</span>
                    </div>
                  </div>

                  <div className="min-w-0 flex-1 text-center sm:text-left">
                    <div className="flex flex-wrap items-center justify-center gap-2 sm:justify-start">
                      <span
                        className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-xs font-semibold ${slopVisual.pillClass}`}
                      >
                        {effectiveSlop.verdict === 'human-clean' ? (
                          <CheckCircle2 className="h-3.5 w-3.5" />
                        ) : (
                          <Flame className="h-3.5 w-3.5" />
                        )}
                        {slopVisual.label}
                      </span>
                      <span className="font-mono text-[11px] text-[var(--text-muted)] tabular-nums">
                        {effectiveSlop.signals.length} tín hiệu phát hiện
                      </span>
                    </div>
                    <p className="mt-2 text-xs leading-relaxed text-[var(--text-primary)]">
                      {renderInlineMarkdown(effectiveSlop.summary)}
                    </p>
                  </div>
                </section>

                {/* 7 Stat Cards (includes untyped-escape-hatch & duplicate-boilerplate so high-slop PRs never show all-0 cards) */}
                <section className="grid grid-cols-2 gap-2.5 sm:grid-cols-4 lg:grid-cols-7">
                  {(() => {
                    const untypedCount = effectiveSlop.signals.filter(
                      (s) => s.kind === 'untyped-escape-hatch'
                    ).length;
                    const dupBoilerplateCount = effectiveSlop.signals.filter(
                      (s) => s.kind === 'duplicate-boilerplate'
                    ).length;
                    return [
                      {
                        kind: 'silent-catch-swallow' as AiSlopSignalKind,
                        label: 'Nuốt lỗi catch{}',
                        value: effectiveSlop.stats.silentCatches,
                        tone: effectiveSlop.stats.silentCatches > 0 ? 'danger' : 'good',
                        icon: ShieldAlert,
                      },
                      {
                        kind: 'deleted-test-assertion' as AiSlopSignalKind,
                        label: 'Xóa/Skip test',
                        value: effectiveSlop.stats.deletedTests,
                        tone: effectiveSlop.stats.deletedTests > 0 ? 'danger' : 'good',
                        icon: AlertTriangle,
                      },
                      {
                        kind: 'untyped-escape-hatch' as AiSlopSignalKind,
                        label: 'as any / ignore',
                        value: untypedCount,
                        tone: untypedCount > 0 ? 'warn' : 'good',
                        icon: Code2,
                      },
                      {
                        kind: 'duplicate-boilerplate' as AiSlopSignalKind,
                        label: 'Trùng lặp boilerplate',
                        value: dupBoilerplateCount,
                        tone: dupBoilerplateCount > 0 ? 'warn' : 'good',
                        icon: Copy,
                      },
                      {
                        kind: 'ai-verbose-comment' as AiSlopSignalKind,
                        label: 'Comment thừa kiểu AI',
                        value: effectiveSlop.stats.verboseAiComments,
                        tone: effectiveSlop.stats.verboseAiComments > 0 ? 'warn' : 'good',
                        icon: MessageSquare,
                      },
                      {
                        kind: 'unused-abstraction' as AiSlopSignalKind,
                        label: 'Abstraction thừa',
                        value: effectiveSlop.stats.singleUseAbstractions,
                        tone: effectiveSlop.stats.singleUseAbstractions > 0 ? 'warn' : 'good',
                        icon: Layers,
                      },
                      {
                        kind: 'high-churn-rewrite' as AiSlopSignalKind,
                        label: 'File churn cao',
                        value: effectiveSlop.stats.highChurnFiles,
                        tone: effectiveSlop.stats.highChurnFiles > 0 ? 'warn' : 'good',
                        icon: Activity,
                      },
                    ];
                  })().map((card) => {
                    const Icon = card.icon;
                    const active = selectedSlopKind === card.kind;
                    const isZero = card.value === 0;
                    return (
                      <button
                        key={card.kind}
                        type="button"
                        onClick={() =>
                          setSelectedSlopKind((prev) => (prev === card.kind ? 'all' : card.kind))
                        }
                        className={`prism-card prism-hover-card flex flex-col gap-1.5 rounded-xl p-3 text-left transition-all hover:bg-[var(--bg-surface-2)]/70 ${
                          active
                            ? 'bg-violet-500/16 shadow-sm'
                            : isZero
                              ? 'opacity-65 hover:opacity-100'
                              : ''
                        }`}
                      >
                        <div className="flex items-center justify-between gap-1">
                          <Icon className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                          <span
                            className={`font-mono text-lg font-bold tabular-nums ${
                              isZero
                                ? 'text-[var(--text-muted)]/60'
                                : card.tone === 'danger'
                                  ? 'text-rose-700 dark:text-rose-300'
                                  : card.tone === 'warn'
                                    ? 'text-amber-700 dark:text-amber-300'
                                    : 'text-[var(--text-muted)]/60'
                            }`}
                          >
                            {card.value}
                          </span>
                        </div>
                        <span className="text-[11px] font-medium text-[var(--text-secondary)]">
                          {card.label}
                        </span>
                      </button>
                    );
                  })}
                </section>

                {/* Two-Column Split: Unit Heatmap + Signal List */}
                <div className="grid grid-cols-1 items-stretch gap-4 lg:grid-cols-5">
                  {/* Ranked Unit Heatmap */}
                  <section className="prism-card flex flex-col gap-2.5 rounded-xl p-4 lg:col-span-2">
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-semibold text-[var(--text-primary)]">
                        Bản đồ nhiệt theo Nhóm (Unit)
                      </span>
                      <span className="font-mono text-[10.5px] text-[var(--text-muted)] tabular-nums">
                        {effectiveSlop.unitScores.length} nhóm
                      </span>
                    </div>

                    {effectiveSlop.unitScores.length === 0 ? (
                      <p className="py-4 text-xs text-[var(--text-muted)]">
                        Không có nhóm code nào để chấm điểm.
                      </p>
                    ) : (
                      <div className="flex max-h-[420px] flex-col gap-2 overflow-y-auto pb-1 pr-0.5">
                        {effectiveSlop.unitScores.map((u) => {
                          const vis = getSlopScoreVisual(u.slopScore);
                          return (
                            <button
                              key={u.unitId}
                              type="button"
                              onClick={() => handleJumpUnitAndClose(u.unitId)}
                              className="prism-hover-card flex flex-col gap-1 rounded-xl bg-[var(--bg-canvas)]/55 px-2.5 py-2 text-left hover:bg-[var(--bg-hover)]"
                            >
                              <div className="flex items-center justify-between gap-2">
                                <span className="truncate text-xs font-semibold text-[var(--text-primary)]">
                                  {u.unitName}
                                </span>
                                <span
                                  className={`shrink-0 rounded-md px-1.5 py-0.5 font-mono text-[10px] font-bold tabular-nums ${vis.pillClass}`}
                                >
                                  {u.slopScore}
                                </span>
                              </div>

                              <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--bg-surface-2)]">
                                <div
                                  className={`h-full rounded-full ${vis.barClass}`}
                                  style={{ width: `${Math.max(4, u.slopScore)}%` }}
                                />
                              </div>

                              <div className="flex items-center justify-between gap-2 text-[10.5px] text-[var(--text-muted)]">
                                <span className="truncate">
                                  {renderInlineMarkdown(u.topReason)}
                                </span>
                                <span className="shrink-0 font-mono tabular-nums">
                                  {u.signalsCount} dấu hiệu
                                  {u.commitTouchCount > 1 ? ` · ${u.commitTouchCount} commit` : ''}
                                </span>
                              </div>
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </section>

                  {/* Detailed Signal List */}
                  <section className="prism-card flex flex-col gap-2.5 rounded-xl p-4 lg:col-span-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-[var(--text-primary)]">
                        Chi tiết tín hiệu AI Slop
                      </span>
                      <div className="flex flex-wrap items-center gap-1">
                        <button
                          type="button"
                          onClick={() => setSelectedSlopKind('all')}
                          className={`rounded-full px-2 py-0.5 text-[10.5px] font-semibold transition-colors ${
                            selectedSlopKind === 'all'
                              ? 'bg-violet-500/20 text-violet-700 dark:text-violet-300'
                              : 'bg-[var(--bg-canvas)]/70 text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                          }`}
                        >
                          Tất cả ({effectiveSlop.signals.length})
                        </button>
                        {selectedSlopKind !== 'all' && (
                          <span className="rounded-full bg-cyan-500/15 px-2 py-0.5 text-[10.5px] font-semibold text-cyan-700 dark:text-cyan-300">
                            Đang lọc: {SLOP_KIND_META[selectedSlopKind].shortLabel} (
                            {filteredSignals.length})
                          </span>
                        )}
                      </div>
                    </div>

                    {filteredSignals.length === 0 ? (
                      <div className="flex flex-1 flex-col items-center justify-center gap-1.5 rounded-xl bg-[var(--bg-canvas)]/45 py-10 text-center">
                        <CheckCircle2 className="h-6 w-6 text-emerald-600 dark:text-emerald-400" />
                        <p className="text-xs font-semibold text-[var(--text-primary)]">
                          Không có tín hiệu AI Slop nào trong bộ lọc này
                        </p>
                        <p className="text-[11px] text-[var(--text-muted)]">
                          Code sạch, không phát hiện anti-pattern AI sinh thừa.
                        </p>
                      </div>
                    ) : (
                      <div className="flex max-h-[420px] flex-col gap-2 overflow-y-auto pb-2 pr-0.5">
                        {filteredSignals.map((sig) => {
                          const kindMeta = SLOP_KIND_META[sig.kind];
                          return (
                            <div
                              key={sig.id}
                              className="flex flex-col gap-1.5 rounded-xl bg-[var(--bg-canvas)]/55 p-3"
                            >
                              <div className="flex flex-wrap items-center justify-between gap-1.5">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <span
                                    className={`rounded-md px-1.5 py-0.5 font-mono text-[9.5px] font-bold uppercase ${
                                      sig.severity === 'high'
                                        ? 'bg-rose-500/15 text-rose-700 dark:text-rose-300'
                                        : sig.severity === 'medium'
                                          ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                                          : 'bg-sky-500/15 text-sky-700 dark:text-sky-300'
                                    }`}
                                  >
                                    {sig.severity === 'high'
                                      ? 'Cao'
                                      : sig.severity === 'medium'
                                        ? 'Trung bình'
                                        : 'Thấp'}
                                  </span>
                                  <span
                                    className={`rounded-md px-1.5 py-0.5 text-[10px] font-semibold ${kindMeta.badgeClass}`}
                                  >
                                    {kindMeta.shortLabel}
                                  </span>
                                  <span className="font-mono text-[10px] font-bold text-[var(--text-muted)] tabular-nums">
                                    +{sig.scoreImpact}đ
                                  </span>
                                </div>

                                <div className="flex items-center gap-1">
                                  <button
                                    type="button"
                                    onClick={() => handleJumpFileAndClose(sig.filePath, sig.line)}
                                    className="inline-flex items-center gap-1 rounded-lg bg-[var(--bg-surface)] px-2 py-1 font-mono text-[10.5px] font-semibold text-cyan-700 transition-colors hover:bg-[var(--bg-surface-2)] dark:text-cyan-300"
                                  >
                                    <Code2 className="h-3 w-3" />
                                    <span>
                                      {fileBasename(sig.filePath)}
                                      {sig.line ? `:${sig.line}` : ''}
                                    </span>
                                  </button>
                                  {sig.unitId && (
                                    <button
                                      type="button"
                                      onClick={() => handleJumpUnitAndClose(sig.unitId!)}
                                      className="rounded-lg bg-[var(--bg-surface)] p-1 text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-surface-2)] hover:text-[var(--text-primary)]"
                                      title="Nhảy tới nhóm"
                                    >
                                      <ArrowRight className="h-3 w-3" />
                                    </button>
                                  )}
                                </div>
                              </div>

                              <div className="text-xs font-semibold text-[var(--text-primary)]">
                                {renderInlineMarkdown(sig.title)}
                              </div>
                              <p className="text-[11.5px] leading-relaxed text-[var(--text-secondary)]">
                                {renderInlineMarkdown(sig.detail)}
                              </p>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </section>
                </div>
              </div>
            )
          )}
        </div>
    </>
  );

  if (embedded) {
    return (
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {walkthroughContent}
      </div>
    );
  }

  return (
    <div
      className="fixed inset-0 z-[48] flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={`Trình chiếu PR 60s & AI Slop Radar: ${run.pr.title}`}
        className="prism-modal animate-fade-slide-up flex max-h-[90vh] w-full max-w-5xl flex-col overflow-hidden rounded-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {walkthroughContent}
      </div>
    </div>
  );
};
