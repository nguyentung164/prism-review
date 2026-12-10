import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Brain,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Code2,
  ExternalLink,
  GitPullRequest,
  History,
  Info,
  Loader2,
  MessageSquareQuote,
  Save,
  ShieldAlert,
  Sparkles,
  Users,
  X,
} from 'lucide-react';
import type {
  ArchitecturalBoundaryRule,
  ReviewRule,
  TeamMemoryLearnRequest,
  TeamMemoryPattern,
  TeamMemoryProfile,
} from '@prism/shared';
import { CATEGORY_LABEL, SEVERITY_META } from '../utils/format';

export interface TeamMemoryModalProps {
  isOpen: boolean;
  repoPath: string;
  profile: TeamMemoryProfile | null;
  learning: boolean;
  saving: boolean;
  error?: string | null;
  onClose: () => void;
  onLearnMemory: (req: TeamMemoryLearnRequest) => Promise<void> | void;
  onSaveSelected: (patternIds: string[], boundaryIds: string[]) => Promise<void> | void;
}

const MAX_PRS_OPTIONS: readonly number[] = [30, 50, 100];

const BOUNDARY_SEVERITY_META: Record<
  ArchitecturalBoundaryRule['severity'],
  { label: string; badgeClass: string; dotClass: string }
> = {
  critical: {
    label: 'Nghiêm trọng',
    badgeClass: 'bg-rose-500/15 text-rose-700 dark:text-rose-300',
    dotClass: 'bg-rose-500',
  },
  high: {
    label: 'Cao',
    badgeClass: 'bg-amber-500/15 text-amber-700 dark:text-amber-300',
    dotClass: 'bg-amber-500',
  },
  medium: {
    label: 'Trung bình',
    badgeClass: 'bg-violet-500/15 text-violet-700 dark:text-violet-300',
    dotClass: 'bg-violet-500',
  },
};

const ENGINE_LABEL: Record<ReviewRule['engine'], string> = {
  'ast-builtin': 'AST Built-in',
  'ast-regex': 'AST Regex (0đ)',
  'ast-grep': 'ast-grep (0đ)',
  structure: 'Structure Path (0đ)',
  duplicate: 'Repo DNA Duplicate',
  consistency: 'Consistency Drift',
  'ai-scoped': 'AI Scoped',
};

function isSafeHttpUrl(url?: string): url is string {
  if (!url) return false;
  return /^https?:\/\//i.test(url.trim());
}

function formatGeneratedAt(iso?: string): string {
  if (!iso) return '';
  try {
    const dt = new Date(iso);
    if (Number.isNaN(dt.getTime())) return '';
    return dt.toLocaleString('vi-VN', {
      hour: '2-digit',
      minute: '2-digit',
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
    });
  } catch {
    return '';
  }
}

export const TeamMemoryModal: React.FC<TeamMemoryModalProps> = ({
  isOpen,
  repoPath,
  profile,
  learning,
  saving,
  error,
  onClose,
  onLearnMemory,
  onSaveSelected,
}) => {
  const [activeTab, setActiveTab] = useState<'patterns' | 'boundaries'>('patterns');
  const [maxPrs, setMaxPrs] = useState<number>(50);
  const [selectedPatternIds, setSelectedPatternIds] = useState<Set<string>>(new Set());
  const [selectedBoundaryIds, setSelectedBoundaryIds] = useState<Set<string>>(new Set());
  const [expandedComments, setExpandedComments] = useState<Set<string>>(new Set());
  const [expandedRulePreview, setExpandedRulePreview] = useState<Set<string>>(new Set());

  // Sync checkbox / toggle selections whenever profile updates
  useEffect(() => {
    if (!profile) {
      setSelectedPatternIds(new Set());
      setSelectedBoundaryIds(new Set());
      setExpandedComments(new Set());
      setExpandedRulePreview(new Set());
      return;
    }

    const approvedPatterns = profile.patterns.filter((p) => p.approved).map((p) => p.id);
    // If nothing has been approved yet, pre-select all discovered patterns so Lead can save in 1 click
    const initialPatterns =
      approvedPatterns.length > 0 ? approvedPatterns : profile.patterns.map((p) => p.id);
    setSelectedPatternIds(new Set(initialPatterns));

    const initialBoundaries = profile.boundaries.filter((b) => b.enabled).map((b) => b.id);
    setSelectedBoundaryIds(new Set(initialBoundaries));
  }, [profile]);

  // Layered Escape handler with preventDefault + stopPropagation
  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [isOpen, onClose]);

  const patterns = profile?.patterns ?? [];
  const boundaries = profile?.boundaries ?? [];
  const topReviewers = profile?.topReviewers ?? [];

  const allPatternsSelected = useMemo(
    () => patterns.length > 0 && patterns.every((p) => selectedPatternIds.has(p.id)),
    [patterns, selectedPatternIds]
  );

  const selectedCount = selectedPatternIds.size + selectedBoundaryIds.size;
  const hasRepo = Boolean(repoPath && repoPath.trim().length > 0);
  const generatedLabel = formatGeneratedAt(profile?.generatedAt);

  if (!isOpen) return null;

  const togglePattern = (patternId: string) => {
    setSelectedPatternIds((prev) => {
      const next = new Set(prev);
      if (next.has(patternId)) {
        next.delete(patternId);
      } else {
        next.add(patternId);
      }
      return next;
    });
  };

  const toggleAllPatterns = () => {
    if (allPatternsSelected) {
      setSelectedPatternIds(new Set());
    } else {
      setSelectedPatternIds(new Set(patterns.map((p) => p.id)));
    }
  };

  const toggleBoundary = (boundaryId: string) => {
    setSelectedBoundaryIds((prev) => {
      const next = new Set(prev);
      if (next.has(boundaryId)) {
        next.delete(boundaryId);
      } else {
        next.add(boundaryId);
      }
      return next;
    });
  };

  const toggleExpandedComments = (patternId: string) => {
    setExpandedComments((prev) => {
      const next = new Set(prev);
      if (next.has(patternId)) {
        next.delete(patternId);
      } else {
        next.add(patternId);
      }
      return next;
    });
  };

  const toggleExpandedRule = (patternId: string) => {
    setExpandedRulePreview((prev) => {
      const next = new Set(prev);
      if (next.has(patternId)) {
        next.delete(patternId);
      } else {
        next.add(patternId);
      }
      return next;
    });
  };

  const handleLearnClick = () => {
    if (!hasRepo || learning) return;
    void onLearnMemory({
      repoPath: repoPath.trim(),
      maxPrs,
      includeLocalHistoryFallback: true,
    });
  };

  const handleSaveClick = () => {
    if (!profile || saving || learning) return;
    void onSaveSelected(Array.from(selectedPatternIds), Array.from(selectedBoundaryIds));
  };

  const renderPatternCard = (pattern: TeamMemoryPattern) => {
    const isChecked = selectedPatternIds.has(pattern.id);
    const isCommentsOpen = expandedComments.has(pattern.id);
    const isRuleOpen = expandedRulePreview.has(pattern.id);
    const sevMeta = SEVERITY_META[pattern.severity];
    const catLabel = CATEGORY_LABEL[pattern.category] ?? pattern.category;

    return (
      <div
        key={pattern.id}
        className={`prism-card rounded-xl p-4 transition-all ${
          isChecked
            ? 'ring-1 ring-violet-500/45 dark:ring-violet-400/40'
            : 'opacity-85 hover:opacity-100'
        }`}
      >
        <div className="flex items-start gap-3">
          {/* Approval Checkbox */}
          <label className="mt-0.5 flex shrink-0 cursor-pointer items-center">
            <input
              type="checkbox"
              checked={isChecked}
              onChange={() => togglePattern(pattern.id)}
              aria-label={`Chọn mẫu ${pattern.title}`}
              className="sr-only"
            />
            <span
              className={`flex h-5 w-5 items-center justify-center rounded-md transition-colors ${
                isChecked
                  ? 'bg-violet-600 text-white dark:bg-violet-500'
                  : 'bg-[var(--bg-elevated)] text-transparent ring-1 ring-slate-400/45 dark:ring-slate-500/45'
              }`}
            >
              <Check className="h-3.5 w-3.5 stroke-[2.75]" />
            </span>
          </label>

          {/* Main Pattern Info */}
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-[13px] font-semibold leading-snug text-[var(--text-primary)]">
                {pattern.title}
              </h3>

              {/* Occurrence badge */}
              <span className="inline-flex items-center rounded-full bg-violet-500/15 px-2 py-0.5 font-mono text-[11px] font-bold text-violet-700 tabular-nums dark:text-violet-300">
                ×{pattern.occurrences} lần
              </span>

              {/* Severity badge */}
              <span
                className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10.5px] font-semibold ${sevMeta.badgeClass}`}
              >
                <span className={`h-1.5 w-1.5 rounded-full ${sevMeta.dotClass}`} />
                {sevMeta.label}
              </span>

              {/* Category badge */}
              <span className="rounded-full bg-[var(--bg-elevated)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--text-secondary)]">
                {catLabel}
              </span>

              {/* Already saved indicator */}
              {pattern.approved && (
                <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10.5px] font-semibold text-emerald-700 dark:text-emerald-300">
                  <CheckCircle2 className="h-3 w-3" />
                  Đã lưu
                </span>
              )}
            </div>

            <p className="mt-1.5 text-xs leading-relaxed text-[var(--text-secondary)]">
              {pattern.suggestedRule.description}
            </p>

            {/* PR Number Chips & Action Toggles */}
            <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1.5">
                {pattern.examplePrNumbers.length > 0 ? (
                  pattern.examplePrNumbers.slice(0, 6).map((prNum) => (
                    <span
                      key={prNum}
                      className="inline-flex items-center gap-1 rounded-md bg-sky-500/12 px-2 py-0.5 font-mono text-[11px] font-semibold text-sky-700 tabular-nums dark:text-sky-300"
                    >
                      <GitPullRequest className="h-3 w-3" />#{prNum}
                    </span>
                  ))
                ) : (
                  <span className="inline-flex items-center gap-1 rounded-md bg-[var(--bg-elevated)] px-2 py-0.5 text-[10.5px] text-[var(--text-muted)]">
                    <History className="h-3 w-3" />
                    Từ Local History
                  </span>
                )}
              </div>

              <div className="flex items-center gap-1.5">
                {pattern.exampleComments.length > 0 && (
                  <button
                    type="button"
                    onClick={() => toggleExpandedComments(pattern.id)}
                    aria-expanded={isCommentsOpen}
                    className="inline-flex items-center gap-1 rounded-lg bg-[var(--bg-elevated)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  >
                    <MessageSquareQuote className="h-3.5 w-3.5 text-cyan-600 dark:text-cyan-400" />
                    <span>Trích dẫn review ({pattern.exampleComments.length})</span>
                    {isCommentsOpen ? (
                      <ChevronUp className="h-3.5 w-3.5" />
                    ) : (
                      <ChevronDown className="h-3.5 w-3.5" />
                    )}
                  </button>
                )}

                <button
                  type="button"
                  onClick={() => toggleExpandedRule(pattern.id)}
                  aria-expanded={isRuleOpen}
                  className="inline-flex items-center gap-1 rounded-lg bg-[var(--bg-elevated)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  <Code2 className="h-3.5 w-3.5 text-violet-600 dark:text-violet-400" />
                  <span>Xem Rule đề xuất</span>
                  {isRuleOpen ? (
                    <ChevronUp className="h-3.5 w-3.5" />
                  ) : (
                    <ChevronDown className="h-3.5 w-3.5" />
                  )}
                </button>
              </div>
            </div>

            {/* Expandable Reviewer Comment Quotes */}
            {isCommentsOpen && pattern.exampleComments.length > 0 && (
              <div className="mt-3 space-y-2 rounded-xl bg-[var(--bg-canvas)]/75 p-3">
                <div className="text-[10.5px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                  Bình luận thực tế từ Reviewer
                </div>
                {pattern.exampleComments.map((comment, idx) => (
                  <div
                    key={`${pattern.id}-c-${idx}`}
                    className="rounded-lg bg-[var(--bg-surface)] p-2.5 text-xs"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[var(--text-muted)]">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-semibold text-[var(--text-primary)]">
                          @{comment.author}
                        </span>
                        {comment.prNumber > 0 && (
                          <span className="font-mono text-sky-700 dark:text-sky-300">
                            PR #{comment.prNumber}
                          </span>
                        )}
                        {comment.path && (
                          <span className="truncate font-mono text-[10.5px] text-[var(--text-muted)]">
                            · {comment.path}
                          </span>
                        )}
                      </div>
                      {isSafeHttpUrl(comment.url) && (
                        <a
                          href={comment.url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 text-[11px] font-medium text-violet-700 hover:underline dark:text-violet-300"
                        >
                          GitHub
                          <ExternalLink className="h-3 w-3" />
                        </a>
                      )}
                    </div>
                    <blockquote className="mt-1.5 border-l-2 border-violet-500/40 pl-2.5 text-xs leading-relaxed text-[var(--text-secondary)]">
                      “{comment.body}”
                    </blockquote>
                  </div>
                ))}
              </div>
            )}

            {/* Expandable Generated ReviewRule Preview */}
            {isRuleOpen && (
              <div className="mt-3 space-y-2 rounded-xl bg-[var(--bg-code)] p-3 font-mono text-[11px]">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-semibold text-[var(--text-primary)]">
                    {pattern.suggestedRule.id}
                  </span>
                  <span className="rounded-md bg-emerald-500/15 px-2 py-0.5 text-[10px] font-semibold text-emerald-700 dark:text-emerald-300">
                    {ENGINE_LABEL[pattern.suggestedRule.engine] ?? pattern.suggestedRule.engine}
                  </span>
                </div>

                <div className="text-[var(--text-secondary)]">
                  <span className="text-[var(--text-muted)]">globs: </span>
                  {pattern.suggestedRule.globs.join(', ')}
                </div>

                {pattern.suggestedRule.excludeGlobs &&
                  pattern.suggestedRule.excludeGlobs.length > 0 && (
                    <div className="text-amber-700 dark:text-amber-300">
                      <span className="text-[var(--text-muted)]">excludeGlobs: </span>
                      {pattern.suggestedRule.excludeGlobs.join(', ')}
                    </div>
                  )}

                {pattern.suggestedRule.pattern && (
                  <div className="overflow-x-auto rounded-lg bg-[var(--bg-surface)] px-2.5 py-1.5 text-violet-700 dark:text-violet-300">
                    <span className="text-[var(--text-muted)]">pattern: </span>
                    {pattern.suggestedRule.pattern}
                  </div>
                )}

                {pattern.suggestedRule.allowedPaths && pattern.suggestedRule.allowedPaths.length > 0 && (
                  <div className="text-emerald-700 dark:text-emerald-300">
                    <span className="text-[var(--text-muted)]">allowedPaths: </span>
                    {pattern.suggestedRule.allowedPaths.join(', ')}
                  </div>
                )}

                {pattern.suggestedRule.disallowedPaths &&
                  pattern.suggestedRule.disallowedPaths.length > 0 && (
                    <div className="text-rose-700 dark:text-rose-300">
                      <span className="text-[var(--text-muted)]">disallowedPaths: </span>
                      {pattern.suggestedRule.disallowedPaths.join(', ')}
                    </div>
                  )}

                {pattern.suggestedRule.promptInstruction && (
                  <div className="font-sans text-[11.5px] leading-relaxed text-[var(--text-secondary)]">
                    <span className="font-mono text-[10.5px] text-[var(--text-muted)]">
                      instruction:{' '}
                    </span>
                    {pattern.suggestedRule.promptInstruction}
                  </div>
                )}

                {(pattern.suggestedRule.badExample || pattern.suggestedRule.goodExample) && (
                  <div className="grid grid-cols-1 gap-2 pt-1 sm:grid-cols-2">
                    {pattern.suggestedRule.badExample && (
                      <div className="rounded-lg bg-rose-500/10 p-2 text-rose-700 dark:text-rose-300">
                        <div className="mb-1 text-[10px] font-semibold uppercase">Vi phạm</div>
                        <pre className="whitespace-pre-wrap break-words text-[10.5px]">
                          {pattern.suggestedRule.badExample}
                        </pre>
                      </div>
                    )}
                    {pattern.suggestedRule.goodExample && (
                      <div className="rounded-lg bg-emerald-500/10 p-2 text-emerald-700 dark:text-emerald-300">
                        <div className="mb-1 text-[10px] font-semibold uppercase">Nên dùng</div>
                        <pre className="whitespace-pre-wrap break-words text-[10.5px]">
                          {pattern.suggestedRule.goodExample}
                        </pre>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      </div>
    );
  };

  return (
    <div
      className="fixed inset-0 z-[55] flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="team-memory-modal-title"
        className="prism-modal animate-fade-slide-up flex max-h-[88vh] w-full max-w-5xl flex-col overflow-hidden rounded-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Top Header */}
        <div className="flex flex-col gap-3 bg-[var(--bg-elevated)]/70 px-5 py-4">
          <div className="flex items-start justify-between gap-4">
            <div className="flex min-w-0 items-start gap-3">
              <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-violet-500/15 text-violet-700 dark:text-violet-300">
                <Brain className="h-5 w-5" />
              </div>
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <h2
                    id="team-memory-modal-title"
                    className="truncate text-sm font-semibold text-[var(--text-primary)]"
                  >
                    Bộ nhớ Review của Team (Team Review Memory)
                  </h2>
                  <span className="rounded-full bg-emerald-500/15 px-2 py-0.5 font-mono text-[10px] font-bold text-emerald-700 dark:text-emerald-300">
                    0đ · Deterministic
                  </span>
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-2 text-[11px] text-[var(--text-muted)]">
                  <span className="truncate font-mono">
                    {profile?.repoName || repoPath || 'Chưa chọn repository'}
                  </span>
                  {generatedLabel && (
                    <>
                      <span>·</span>
                      <span>Cập nhật {generatedLabel}</span>
                    </>
                  )}
                </div>
              </div>
            </div>

            <button
              type="button"
              onClick={onClose}
              aria-label="Đóng hộp thoại Bộ nhớ Review của Team"
              className="rounded-lg p-1.5 text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          {/* Controls Bar: maxPrs selector + Learn CTA */}
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-[var(--bg-canvas)]/70 px-3.5 py-2.5">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs font-medium text-[var(--text-secondary)]">
                Phạm vi quét lịch sử:
              </span>
              <div
                role="radiogroup"
                aria-label="Số lượng PR lịch sử cần quét"
                className="inline-flex items-center gap-1 rounded-lg bg-[var(--bg-elevated)] p-0.5"
              >
                {MAX_PRS_OPTIONS.map((count) => {
                  const active = maxPrs === count;
                  return (
                    <button
                      key={count}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      onClick={() => setMaxPrs(count)}
                      disabled={learning}
                      className={`rounded-md px-2.5 py-1 font-mono text-xs font-semibold tabular-nums transition-all ${
                        active
                          ? 'bg-[var(--bg-surface)] text-violet-700 shadow-xs dark:text-violet-300'
                          : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                      }`}
                    >
                      {count} PR
                    </button>
                  );
                })}
              </div>
            </div>

            {profile && (
              <button
                type="button"
                onClick={handleLearnClick}
                disabled={!hasRepo || learning}
                className="prism-btn-glow inline-flex items-center gap-2 rounded-xl px-4 py-2 text-xs font-semibold"
              >
                {learning ? (
                  <>
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    <span>Đang quét &amp; phân tích lịch sử PR...</span>
                  </>
                ) : (
                  <>
                    <Sparkles className="h-3.5 w-3.5" />
                    <span>Quét &amp; Học từ Lịch sử PR</span>
                  </>
                )}
              </button>
            )}
          </div>

          {/* Metrics Strip + Top Reviewers when profile exists */}
          {profile && (
            <div className="space-y-2.5">
              <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
                <div className="prism-card rounded-xl px-3.5 py-2.5">
                  <div className="text-[11px] font-medium text-[var(--text-muted)]">PR đã quét</div>
                  <div className="mt-0.5 font-mono text-lg font-bold text-[var(--text-primary)] tabular-nums">
                    {profile.scannedPrCount}
                  </div>
                </div>
                <div className="prism-card rounded-xl px-3.5 py-2.5">
                  <div className="text-[11px] font-medium text-[var(--text-muted)]">
                    Bình luận review phân tích
                  </div>
                  <div className="mt-0.5 font-mono text-lg font-bold text-sky-700 tabular-nums dark:text-sky-300">
                    {profile.totalCommentsAnalyzed}
                  </div>
                </div>
                <div className="prism-card rounded-xl px-3.5 py-2.5">
                  <div className="text-[11px] font-medium text-[var(--text-muted)]">
                    Mẫu lỗi lặp lại
                  </div>
                  <div className="mt-0.5 font-mono text-lg font-bold text-violet-700 tabular-nums dark:text-violet-300">
                    {profile.patterns.length}
                  </div>
                </div>
                <div className="prism-card rounded-xl px-3.5 py-2.5">
                  <div className="text-[11px] font-medium text-[var(--text-muted)]">
                    Biên giới kiến trúc
                  </div>
                  <div className="mt-0.5 font-mono text-lg font-bold text-amber-700 tabular-nums dark:text-amber-300">
                    {profile.boundaries.length}
                  </div>
                </div>
              </div>

              {topReviewers.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--text-muted)]">
                    <Users className="h-3.5 w-3.5" />
                    Top Reviewer:
                  </span>
                  {topReviewers.map((rev) => (
                    <span
                      key={rev.login}
                      className="inline-flex items-center gap-1.5 rounded-full bg-[var(--bg-surface)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--text-primary)]"
                    >
                      <span>@{rev.login}</span>
                      <span className="font-mono text-[10.5px] font-semibold text-violet-700 tabular-nums dark:text-violet-300">
                        {rev.commentCount}
                      </span>
                    </span>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Segmented Tabs */}
          {profile && (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div
                role="tablist"
                aria-label="Danh mục Bộ nhớ Review của Team"
                className="inline-flex items-center gap-1 rounded-xl bg-[var(--bg-canvas)]/70 p-1"
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === 'patterns'}
                  onClick={() => setActiveTab('patterns')}
                  className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition-all ${
                    activeTab === 'patterns'
                      ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs'
                      : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  <MessageSquareQuote className="h-3.5 w-3.5 text-violet-600 dark:text-violet-300" />
                  <span>Mẫu review lặp lại</span>
                  <span className="rounded-full bg-violet-500/15 px-1.5 py-0 font-mono text-[10px] font-bold text-violet-700 tabular-nums dark:text-violet-300">
                    {patterns.length}
                  </span>
                </button>

                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === 'boundaries'}
                  onClick={() => setActiveTab('boundaries')}
                  className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition-all ${
                    activeTab === 'boundaries'
                      ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs'
                      : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  <ShieldAlert className="h-3.5 w-3.5 text-amber-600 dark:text-amber-300" />
                  <span>Ma trận Biên giới Kiến trúc</span>
                  <span className="rounded-full bg-amber-500/15 px-1.5 py-0 font-mono text-[10px] font-bold text-amber-700 tabular-nums dark:text-amber-300">
                    {boundaries.length}
                  </span>
                </button>
              </div>

              {activeTab === 'patterns' && patterns.length > 0 && (
                <button
                  type="button"
                  onClick={toggleAllPatterns}
                  className="rounded-lg px-2.5 py-1 text-xs font-medium text-violet-700 transition-colors hover:bg-violet-500/12 dark:text-violet-300"
                >
                  {allPatternsSelected ? 'Bỏ chọn tất cả' : 'Chọn tất cả mẫu'}
                </button>
              )}
            </div>
          )}
        </div>

        {/* Body Content */}
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          {/* Error Banner */}
          {error && (
            <div
              role="alert"
              className="mb-4 flex items-start gap-2.5 rounded-xl bg-rose-500/12 px-3.5 py-3 text-xs text-rose-700 dark:text-rose-300"
            >
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              <div className="min-w-0 leading-relaxed">{error}</div>
            </div>
          )}

          {/* Fallback / Info Warning Banner */}
          {profile?.warning && (
            <div className="mb-4 flex items-start gap-2.5 rounded-xl bg-amber-500/12 px-3.5 py-2.5 text-xs text-amber-800 dark:text-amber-200">
              <Info className="mt-0.5 h-4 w-4 shrink-0 text-amber-700 dark:text-amber-300" />
              <div className="min-w-0 leading-relaxed">{profile.warning}</div>
            </div>
          )}

          {/* Empty / Initial State */}
          {!profile && !learning && (
            <div className="prism-card flex flex-col items-center justify-center rounded-2xl px-6 py-12 text-center">
              <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-violet-500/15 text-violet-700 dark:text-violet-300">
                <Brain className="h-6 w-6" />
              </div>
              <h3 className="mt-4 text-sm font-semibold text-[var(--text-primary)]">
                Học “gu” review của Tech Lead từ lịch sử PR
              </h3>
              <p className="mt-1.5 max-w-lg text-xs leading-relaxed text-[var(--text-secondary)]">
                PrismReview sẽ quét các PR đã merge trên GitHub (hoặc tự động dùng Local Git History
                nếu là repo nội bộ), gom nhóm các lỗi team thường nhắc lại thành bộ Rule thực thi tự
                động và Ma trận Biên giới Kiến trúc tại{' '}
                <code className="rounded bg-[var(--bg-code)] px-1.5 py-0.5 font-mono text-[11px]">
                  .review-rules/team-dna.json
                </code>
                .
              </p>
              <button
                type="button"
                onClick={handleLearnClick}
                disabled={!hasRepo}
                className="prism-btn-glow mt-5 inline-flex items-center gap-2 rounded-xl px-4 py-2 text-xs font-semibold"
              >
                <Sparkles className="h-3.5 w-3.5" />
                <span>Quét &amp; Học từ Lịch sử PR</span>
              </button>
            </div>
          )}

          {/* Loading State without existing profile */}
          {!profile && learning && (
            <div className="prism-card flex flex-col items-center justify-center rounded-2xl px-6 py-14 text-center">
              <Loader2 className="h-7 w-7 animate-spin text-violet-600 dark:text-violet-400" />
              <div className="mt-3 text-sm font-semibold text-[var(--text-primary)]">
                Đang thu thập bình luận review PR &amp; gom nhóm mẫu lỗi...
              </div>
              <p className="mt-1 text-xs text-[var(--text-muted)]">
                Chạy hoàn toàn deterministic trên máy, không tốn token AI.
              </p>
            </div>
          )}

          {/* Tab 1: Patterns */}
          {profile && activeTab === 'patterns' && (
            <div className="space-y-3">
              {patterns.length === 0 ? (
                <div className="prism-card rounded-xl px-5 py-10 text-center text-xs text-[var(--text-secondary)]">
                  Chưa phát hiện mẫu review lặp lại nào đủ ngưỡng trong tập dữ liệu đã quét. Thử
                  tăng phạm vi lên <span className="font-mono font-semibold">100 PR</span> và quét
                  lại.
                </div>
              ) : (
                patterns.map(renderPatternCard)
              )}
            </div>
          )}

          {/* Tab 2: Architectural Boundary Matrix */}
          {profile && activeTab === 'boundaries' && (
            <div className="space-y-3">
              {boundaries.length === 0 ? (
                <div className="prism-card rounded-xl px-5 py-10 text-center text-xs text-[var(--text-secondary)]">
                  Chưa ghi nhận quy tắc biên giới kiến trúc nào trong lịch sử PR hoặc cấu trúc
                  import của repo này.
                </div>
              ) : (
                <div className="prism-card overflow-hidden rounded-xl">
                  <div className="overflow-x-auto">
                    <table className="w-full border-collapse text-left text-xs">
                      <thead>
                        <tr className="bg-[var(--bg-elevated)]/80 text-[11px] font-semibold text-[var(--text-muted)]">
                          <th className="px-4 py-2.5">Từ module</th>
                          <th className="w-8 px-1 py-2.5 text-center" aria-hidden="true" />
                          <th className="px-4 py-2.5">Cấm import</th>
                          <th className="px-4 py-2.5">Lý do &amp; PR tham chiếu</th>
                          <th className="px-4 py-2.5">Mức độ</th>
                          <th className="px-4 py-2.5 text-right">Bật / Tắt</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[var(--bg-elevated)]">
                        {boundaries.map((boundary) => {
                          const enabled = selectedBoundaryIds.has(boundary.id);
                          const sev = BOUNDARY_SEVERITY_META[boundary.severity];
                          return (
                            <tr
                              key={boundary.id}
                              className={`transition-colors ${
                                enabled ? 'bg-[var(--bg-surface)]' : 'opacity-65'
                              }`}
                            >
                              <td className="px-4 py-3 align-top">
                                <span className="inline-flex rounded-md bg-violet-500/12 px-2 py-0.5 font-mono text-[11.5px] font-semibold text-violet-700 dark:text-violet-300">
                                  {boundary.fromCluster}
                                </span>
                              </td>
                              <td className="px-1 py-3 text-center align-top text-[var(--text-muted)]">
                                <ArrowRight className="mx-auto mt-0.5 h-3.5 w-3.5" />
                              </td>
                              <td className="px-4 py-3 align-top">
                                <span className="inline-flex rounded-md bg-rose-500/12 px-2 py-0.5 font-mono text-[11.5px] font-semibold text-rose-700 dark:text-rose-300">
                                  {boundary.forbiddenTarget}
                                </span>
                              </td>
                              <td className="max-w-md px-4 py-3 align-top">
                                <p className="leading-relaxed text-[var(--text-secondary)]">
                                  {boundary.reason}
                                </p>
                                {boundary.examplePrNumbers.length > 0 && (
                                  <div className="mt-1.5 flex flex-wrap gap-1">
                                    {boundary.examplePrNumbers.slice(0, 5).map((prNum) => (
                                      <span
                                        key={prNum}
                                        className="rounded bg-sky-500/12 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-sky-700 tabular-nums dark:text-sky-300"
                                      >
                                        PR #{prNum}
                                      </span>
                                    ))}
                                  </div>
                                )}
                              </td>
                              <td className="px-4 py-3 align-top">
                                <span
                                  className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10.5px] font-semibold ${sev.badgeClass}`}
                                >
                                  <span className={`h-1.5 w-1.5 rounded-full ${sev.dotClass}`} />
                                  {sev.label}
                                </span>
                              </td>
                              <td className="px-4 py-3 text-right align-top">
                                <button
                                  type="button"
                                  role="switch"
                                  aria-checked={enabled}
                                  aria-label={`Bật hoặc tắt biên giới ${boundary.fromCluster} cấm ${boundary.forbiddenTarget}`}
                                  onClick={() => toggleBoundary(boundary.id)}
                                  className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full transition-colors ${
                                    enabled
                                      ? 'bg-violet-600 dark:bg-violet-500'
                                      : 'bg-slate-400/50 dark:bg-slate-600/70'
                                  }`}
                                >
                                  <span
                                    className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white shadow-xs transition-transform ${
                                      enabled ? 'translate-x-4.5' : 'translate-x-1'
                                    }`}
                                  />
                                </button>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Footer CTA */}
        <div className="flex flex-wrap items-center justify-between gap-3 bg-[var(--bg-elevated)]/75 px-5 py-3.5">
          <div className="text-xs text-[var(--text-secondary)]">
            {profile ? (
              <span>
                Đã chọn{' '}
                <strong className="font-semibold text-[var(--text-primary)] tabular-nums">
                  {selectedPatternIds.size}
                </strong>{' '}
                mẫu rule ·{' '}
                <strong className="font-semibold text-[var(--text-primary)] tabular-nums">
                  {selectedBoundaryIds.size}
                </strong>{' '}
                biên giới kiến trúc
              </span>
            ) : (
              <span>Chưa có dữ liệu Team DNA cho repository này.</span>
            )}
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-xl bg-[var(--bg-surface)] px-3.5 py-2 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              Đóng
            </button>

            {profile && (
              <button
                type="button"
                onClick={handleSaveClick}
                disabled={saving || learning}
                className="prism-btn-glow inline-flex items-center gap-2 rounded-xl px-4 py-2 text-xs font-semibold"
              >
                {saving ? (
                  <>
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    <span>Đang lưu vào .review-rules/...</span>
                  </>
                ) : (
                  <>
                    <Save className="h-3.5 w-3.5" />
                    <span>
                      {selectedCount === 0
                        ? 'Lưu (Gỡ toàn bộ Rule & Biên giới đã chọn)'
                        : 'Lưu các Rule & Biên giới đã chọn vào .review-rules/'}
                    </span>
                  </>
                )}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
