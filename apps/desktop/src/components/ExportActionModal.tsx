import React, { useEffect, useMemo, useState } from 'react';
import {
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  ExternalLink,
  GitPullRequest,
  Loader2,
  RotateCcw,
  Send,
  Sparkles,
  X
} from 'lucide-react';
import type {
  FindingSeverity,
  FixPromptResult,
  GitHubPublishResult,
  ReviewRun
} from '@prism/shared';
import { apiClient, openExternalUrl } from '../api/client';
import { computeMergeReadiness, fileBasename, SEVERITY_META } from '../utils/format';
import { MergeReadinessStrip } from './MergeReadinessStrip';

interface ExportActionModalProps {
  open: boolean;
  initialTab: 'github' | 'prompt';
  run: ReviewRun | null;
  onClose: () => void;
  onNotify: (kind: 'success' | 'error' | 'info', title: string, description?: string) => void;
}

const SEVERITY_LIST: FindingSeverity[] = ['critical', 'high', 'medium', 'low'];

export const ExportActionModal: React.FC<ExportActionModalProps> = ({
  open,
  initialTab,
  run,
  onClose,
  onNotify
}) => {
  const [tab, setTab] = useState<'github' | 'prompt'>(initialTab);
  const [publishMode, setPublishMode] = useState<'pending-draft' | 'comment' | 'request-changes'>(
    'pending-draft'
  );
  const [selectedSeverities, setSelectedSeverities] = useState<Set<FindingSeverity>>(
    () => new Set<FindingSeverity>(['critical', 'high', 'medium', 'low', 'info'])
  );
  const [excludedIds, setExcludedIds] = useState<Set<string>>(() => new Set());
  const [previewCommentsOpen, setPreviewCommentsOpen] = useState(false);
  const [summaryBody, setSummaryBody] = useState('');
  const [summaryDirty, setSummaryDirty] = useState(false);
  const [publishing, setPublishing] = useState(false);
  const [publishResult, setPublishResult] = useState<GitHubPublishResult | null>(null);

  // Fix prompt state
  const [language, setLanguage] = useState<'vi' | 'en'>('vi');
  const [includeBlueprint, setIncludeBlueprint] = useState(true);
  const [usePendingFallback, setUsePendingFallback] = useState(false);
  const [loadingPrompt, setLoadingPrompt] = useState(false);
  const [promptResult, setPromptResult] = useState<FixPromptResult | null>(null);
  const [copied, setCopied] = useState(false);

  const acceptedFindings = useMemo(
    () => (run ? run.findings.filter((f) => f.decision === 'accepted' && !f.shadow) : []),
    [run]
  );

  const shadowAcceptedCount = useMemo(
    () => (run ? run.findings.filter((f) => f.decision === 'accepted' && Boolean(f.shadow)).length : 0),
    [run]
  );

  const pendingFindings = useMemo(
    () => (run ? run.findings.filter((f) => f.decision === 'pending' && !f.shadow) : []),
    [run]
  );

  const mergeGate = useMemo(() => (run ? computeMergeReadiness(run) : null), [run]);

  const acceptedCountBySeverity = useMemo(() => {
    const counts: Record<FindingSeverity, number> = {
      critical: 0,
      high: 0,
      medium: 0,
      low: 0,
      info: 0
    };
    for (const f of acceptedFindings) {
      counts[f.severity]++;
    }
    return counts;
  }, [acceptedFindings]);

  const severityFilteredFindings = useMemo(
    () => acceptedFindings.filter((f) => selectedSeverities.has(f.severity)),
    [acceptedFindings, selectedSeverities]
  );

  const githubFindings = useMemo(
    () => severityFilteredFindings.filter((f) => !excludedIds.has(f.id)),
    [severityFilteredFindings, excludedIds]
  );

  const suggestionCount = useMemo(
    () => githubFindings.filter((f) => Boolean(f.githubSuggestion)).length,
    [githubFindings]
  );

  // Reset modal state & smart default tab/severity filter when modal opens
  useEffect(() => {
    if (!open || !run) return;
    // Automatically default to 'prompt' tab for local/demo branches with no PR number
    const smartInitialTab: 'github' | 'prompt' = !run.pr.number ? 'prompt' : initialTab;
    setTab(smartInitialTab);
    setPublishResult(null);
    setCopied(false);
    setSummaryDirty(false);
    setExcludedIds(new Set());
    setPreviewCommentsOpen(false);
    setUsePendingFallback(false);
    setPromptResult(null);

    if (acceptedFindings.length > 15) {
      setSelectedSeverities(new Set<FindingSeverity>(['critical', 'high']));
    } else {
      setSelectedSeverities(
        new Set<FindingSeverity>(['critical', 'high', 'medium', 'low', 'info'])
      );
    }
  }, [open, initialTab, run, acceptedFindings.length]);

  const defaultSummary = useMemo(() => {
    if (!run) return '';
    const dupCount = githubFindings.filter((f) => f.category === 'duplicate').length;
    const astCount = githubFindings.filter((f) => f.source === 'ast-100').length;
    return `### PrismReview Summary (Điểm PR: ${run.summary.healthScore}/100)\n\n- Đã rà soát **${run.summary.totalFiles} files** (gom thành ${run.summary.logicalUnits} nhóm, lọc ${run.summary.noiseFilesCollapsed} file nhiễu).\n- Chốt **${githubFindings.length} nhận xét** cần xử lý (${dupCount} trùng lặp tài sản chung, ${astCount} lỗi cứng AST).`;
  }, [run, githubFindings]);

  // Keep summary body synced ONLY while the user hasn't manually edited it!
  useEffect(() => {
    if (!open || !run || summaryDirty) return;
    setSummaryBody(defaultSummary);
  }, [open, run, defaultSummary, summaryDirty]);

  // Generate Fix Prompt ONLY when acceptedFindings > 0 OR user explicitly opted into pending fallback
  useEffect(() => {
    if (!open || !run || tab !== 'prompt') return;
    const targetIds =
      acceptedFindings.length > 0
        ? acceptedFindings.map((f) => f.id)
        : usePendingFallback
          ? pendingFindings.map((f) => f.id)
          : [];

    if (targetIds.length === 0) {
      setPromptResult(null);
      setLoadingPrompt(false);
      return;
    }

    let cancelled = false;
    const generate = async () => {
      setLoadingPrompt(true);
      try {
        const res = await apiClient.generateFixPrompt(run.id, {
          findingIds: targetIds,
          language,
          includeRepoBlueprint: includeBlueprint
        });
        if (!cancelled) setPromptResult(res);
      } catch (err) {
        if (!cancelled) {
          onNotify(
            'error',
            'Không thể sinh Fix Prompt',
            err instanceof Error ? err.message : undefined
          );
        }
      } finally {
        if (!cancelled) setLoadingPrompt(false);
      }
    };
    void generate();
    return () => {
      cancelled = true;
    };
  }, [
    open,
    run,
    tab,
    language,
    includeBlueprint,
    acceptedFindings,
    pendingFindings,
    usePendingFallback,
    onNotify
  ]);

  if (!open || !run) return null;

  const toggleSeverity = (sev: FindingSeverity) => {
    setSelectedSeverities((prev) => {
      const next = new Set(prev);
      if (next.has(sev)) next.delete(sev);
      else next.add(sev);
      return next;
    });
  };

  const toggleCommentIncluded = (findingId: string) => {
    setExcludedIds((prev) => {
      const next = new Set(prev);
      if (next.has(findingId)) next.delete(findingId);
      else next.add(findingId);
      return next;
    });
  };

  const handlePublish = async () => {
    setPublishing(true);
    setPublishResult(null);
    try {
      const res = await apiClient.publishGitHub(run.id, {
        mode: publishMode,
        summaryBody: summaryBody.trim() || undefined,
        findingIds: githubFindings.map((f) => f.id)
      });
      setPublishResult(res);
      if (res.success) {
        onNotify(
          'success',
          'Đã đẩy review lên GitHub PR!',
          `Đã gửi ${res.postedComments} comment inline.`
        );
      } else {
        onNotify('error', 'Đẩy lên GitHub thất bại', res.error);
      }
    } catch (err) {
      onNotify(
        'error',
        'Không thể đẩy review lên GitHub',
        err instanceof Error ? err.message : undefined
      );
    } finally {
      setPublishing(false);
    }
  };

  const handleCopyPrompt = async () => {
    if (!promptResult?.markdown) return;
    await navigator.clipboard.writeText(promptResult.markdown);
    setCopied(true);
    onNotify(
      'success',
      'Đã copy Fix Prompt vào Clipboard!',
      `${promptResult.findingCount} vấn đề trên ${promptResult.fileCount} file sẵn sàng dán cho member.`
    );
    window.setTimeout(() => setCopied(false), 2200);
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
      onClick={onClose}
    >
      <div
        className="prism-modal animate-fade-slide-up flex max-h-[86vh] w-full max-w-3xl flex-col overflow-hidden rounded-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between border-b border-[var(--border-hairline)] px-5 py-3.5">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-xl bg-violet-500/15 text-violet-700 dark:text-violet-300">
              <Send className="h-4 w-4" />
            </div>
            <div>
              <h2 className="text-sm font-semibold text-[var(--text-primary)]">
                Xuất kết quả Review
              </h2>
              <p className="text-[11px] text-[var(--text-muted)]">
                {acceptedFindings.length > 0
                  ? `${acceptedFindings.length} comment đã chốt sẵn sàng xuất`
                  : 'Chưa chốt comment nào — hãy bấm Chấp nhận (phím a) hoặc chọn tạo từ lỗi đang chờ'}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Tabs */}
        <div className="flex items-center gap-1.5 border-b border-[var(--border-hairline)] bg-[var(--bg-canvas)]/45 px-5 py-2">
          <button
            type="button"
            onClick={() => setTab('github')}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors ${
              tab === 'github'
                ? 'bg-[var(--bg-surface-2)] text-[var(--text-primary)]'
                : 'text-[var(--text-muted)] hover:text-[var(--text-secondary)]'
            }`}
          >
            <GitPullRequest className="h-3.5 w-3.5 text-violet-700 dark:text-violet-300" />
            Đẩy lên GitHub PR
          </button>
          <button
            type="button"
            onClick={() => setTab('prompt')}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors ${
              tab === 'prompt'
                ? 'bg-[var(--bg-surface-2)] text-[var(--text-primary)]'
                : 'text-[var(--text-muted)] hover:text-[var(--text-secondary)]'
            }`}
          >
            <Sparkles className="h-3.5 w-3.5 text-cyan-700 dark:text-cyan-300" />
            Copy “Fix Prompt” cho Member
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-5">
          {tab === 'github' ? (
            <div className="flex flex-col gap-4">
              {/* Merge Readiness Gate */}
              {mergeGate && <MergeReadinessStrip gate={mergeGate} compact />}

              {/* Smart Severity Filter Chips (Styled Buttons — Zero Native Checkboxes) */}
              {acceptedFindings.length > 0 && (
                <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-surface-2)]/55 p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <span className="text-xs font-semibold text-[var(--text-primary)]">
                        Lọc mức độ đẩy comment lên GitHub
                      </span>
                      {acceptedFindings.length > 15 && (
                        <span className="ml-2 text-[10.5px] text-amber-700 dark:text-amber-300">
                          Mặc định chọn Critical + High (&gt;15 lỗi) để tránh spam PR
                        </span>
                      )}
                    </div>
                    <div className="flex items-center gap-2 text-[10.5px]">
                      <button
                        type="button"
                        onClick={() =>
                          setSelectedSeverities(
                            new Set<FindingSeverity>(['critical', 'high', 'medium', 'low', 'info'])
                          )
                        }
                        className="font-medium text-violet-700 hover:underline dark:text-violet-300"
                      >
                        Chọn tất cả
                      </button>
                      <span className="text-[var(--text-muted)]">·</span>
                      <button
                        type="button"
                        onClick={() =>
                          setSelectedSeverities(new Set<FindingSeverity>(['critical', 'high']))
                        }
                        className="font-medium text-[var(--text-secondary)] hover:underline"
                      >
                        Chỉ Critical + High
                      </button>
                    </div>
                  </div>

                  <div className="mt-2.5 flex flex-wrap items-center gap-2">
                    {[...SEVERITY_LIST, ...(acceptedCountBySeverity.info > 0 ? (['info'] as const) : [])].map(
                      (sev) => {
                        const meta = SEVERITY_META[sev];
                        const count = acceptedCountBySeverity[sev];
                        const checked = selectedSeverities.has(sev);
                        return (
                          <button
                            key={sev}
                            type="button"
                            role="checkbox"
                            aria-checked={checked}
                            onClick={() => toggleSeverity(sev)}
                            className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-medium transition-all ${
                              checked
                                ? meta.badgeClass
                                : 'border-[var(--border-hairline)] bg-[var(--bg-surface)] text-[var(--text-muted)] opacity-75 hover:opacity-100'
                            }`}
                          >
                            <span
                              className={`flex h-3.5 w-3.5 items-center justify-center rounded border ${
                                checked
                                  ? 'border-current bg-current/15'
                                  : 'border-[var(--border-strong)]'
                              }`}
                            >
                              {checked && <Check className="h-2.5 w-2.5 stroke-[3]" />}
                            </span>
                            <span>{meta.label}</span>
                            <span className="font-mono text-[10.5px] tabular-nums opacity-85">
                              ({count})
                            </span>
                          </button>
                        );
                      }
                    )}
                  </div>

                  {/* Collapsible Per-Comment Preview & Uncheck List */}
                  {severityFilteredFindings.length > 0 && (
                    <div className="mt-3 border-t border-[var(--border-hairline)] pt-2.5">
                      <button
                        type="button"
                        onClick={() => setPreviewCommentsOpen((v) => !v)}
                        className="flex w-full items-center justify-between text-left text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                      >
                        <span className="inline-flex items-center gap-1">
                          {previewCommentsOpen ? (
                            <ChevronDown className="h-3.5 w-3.5" />
                          ) : (
                            <ChevronRight className="h-3.5 w-3.5" />
                          )}
                          Xem trước {githubFindings.length} comment sẽ đẩy lên GitHub
                        </span>
                        {excludedIds.size > 0 && (
                          <span className="font-mono text-[10px] text-amber-700 dark:text-amber-300">
                            Đã bỏ chọn {excludedIds.size}
                          </span>
                        )}
                      </button>

                      {previewCommentsOpen && (
                        <div className="mt-2 flex max-h-44 flex-col gap-1 overflow-y-auto pr-1">
                          {severityFilteredFindings.map((f) => {
                            const included = !excludedIds.has(f.id);
                            const sev = SEVERITY_META[f.severity];
                            return (
                              <button
                                key={f.id}
                                type="button"
                                role="checkbox"
                                aria-checked={included}
                                onClick={() => toggleCommentIncluded(f.id)}
                                className={`flex w-full items-center gap-2 rounded-lg border px-2.5 py-1.5 text-left text-[11px] transition-colors ${
                                  included
                                    ? 'border-[var(--border-hairline)] bg-[var(--bg-surface)] text-[var(--text-primary)]'
                                    : 'border-transparent bg-[var(--bg-canvas)]/40 text-[var(--text-muted)] opacity-60'
                                }`}
                              >
                                <span
                                  className={`flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded border ${
                                    included
                                      ? 'border-violet-500 bg-violet-500 text-white'
                                      : 'border-[var(--border-strong)]'
                                  }`}
                                >
                                  {included && <Check className="h-2.5 w-2.5 stroke-[3]" />}
                                </span>
                                <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${sev.dotClass}`} />
                                <span className="shrink-0 font-mono text-[10px] text-[var(--text-muted)]">
                                  {fileBasename(f.filePath)}:{f.line}
                                </span>
                                <span className="min-w-0 flex-1 truncate font-medium">
                                  {f.title}
                                </span>
                                {f.githubSuggestion && (
                                  <span className="shrink-0 rounded-full border border-emerald-500/35 bg-emerald-500/12 px-1.5 py-0 text-[9.5px] font-semibold text-emerald-700 dark:text-emerald-300">
                                    1-click
                                  </span>
                                )}
                              </button>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}

              {/* Mode selector cards */}
              <div>
                <label className="block text-xs font-semibold text-[var(--text-primary)]">
                  Chế độ gửi Review lên GitHub
                </label>
                <div className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-3">
                  {(
                    [
                      [
                        'pending-draft',
                        'Pending Draft Review',
                        'Khuyên dùng — lưu nháp trên GitHub để bạn duyệt lần cuối rồi submit'
                      ],
                      [
                        'comment',
                        'Comment Review',
                        'Gửi trực tiếp dưới dạng comment trung lập lên PR'
                      ],
                      [
                        'request-changes',
                        'Request Changes',
                        'Yêu cầu tác giả chỉnh sửa trước khi merge PR'
                      ]
                    ] as const
                  ).map(([id, label, desc]) => (
                    <button
                      key={id}
                      type="button"
                      onClick={() => setPublishMode(id)}
                      className={`rounded-xl border p-3 text-left transition-all ${
                        publishMode === id
                          ? 'border-violet-500/50 bg-[var(--bg-active)]'
                          : 'border-[var(--border-hairline)] bg-[var(--bg-canvas)]/50 hover:border-[var(--border-strong)]'
                      }`}
                    >
                      <div className="text-xs font-semibold text-[var(--text-primary)]">
                        {label}
                      </div>
                      <p className="mt-1 text-[10px] leading-snug text-[var(--text-muted)]">
                        {desc}
                      </p>
                    </button>
                  ))}
                </div>
              </div>

              {/* Editable Summary Header (Preserves manual edits via summaryDirty) */}
              <div>
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <label className="text-xs font-semibold text-[var(--text-primary)]">
                      Nội dung tóm tắt PR Review (Markdown)
                    </label>
                    {summaryDirty && (
                      <button
                        type="button"
                        onClick={() => {
                          setSummaryDirty(false);
                          setSummaryBody(defaultSummary);
                        }}
                        className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium text-violet-700 hover:bg-violet-500/12 dark:text-violet-300"
                      >
                        <RotateCcw className="h-2.5 w-2.5" />
                        Khôi phục mẫu
                      </button>
                    )}
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    {suggestionCount > 0 && (
                      <span className="inline-flex items-center gap-1 rounded-full border border-emerald-500/35 bg-emerald-500/12 px-2 py-0.5 font-mono text-[10px] font-semibold text-emerald-700 tabular-nums dark:text-emerald-300">
                        <Sparkles className="h-2.5 w-2.5" />
                        {suggestionCount} gợi ý 1-click Commit
                      </span>
                    )}
                    <span className="font-mono text-[11px] font-medium text-emerald-700 tabular-nums dark:text-emerald-300">
                      {githubFindings.length} / {acceptedFindings.length} inline comments sẽ đẩy
                    </span>
                  </div>
                </div>
                {shadowAcceptedCount > 0 && (
                  <p className="mt-1 text-[10.5px] text-[var(--text-muted)]">
                    Đã tự động loại trừ {shadowAcceptedCount} nhận xét ở chế độ Shadow khỏi danh sách đẩy GitHub.
                  </p>
                )}
                <textarea
                  rows={5}
                  value={summaryBody}
                  onChange={(e) => {
                    setSummaryDirty(true);
                    setSummaryBody(e.target.value);
                  }}
                  className="mt-1.5 w-full rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-code)] p-3 font-mono text-xs text-[var(--text-primary)] focus:border-violet-500/60 focus:outline-none"
                />
              </div>

              {!run.pr.number && (
                <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 px-3.5 py-2.5 text-xs text-amber-700 dark:text-amber-300">
                  Phiên review này chạy trên nhánh local / Demo PR (chưa gắn GitHub PR #). Bạn có thể chuyển sang tab{' '}
                  <button
                    type="button"
                    onClick={() => setTab('prompt')}
                    className="font-semibold underline"
                  >
                    Copy “Fix Prompt”
                  </button>{' '}
                  để gửi cho team ngay!
                </div>
              )}

              {publishResult && (
                <div
                  className={`rounded-xl border p-3.5 text-xs ${
                    publishResult.success
                      ? 'border-emerald-500/35 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                      : 'border-rose-500/35 bg-rose-500/10 text-rose-700 dark:text-rose-300'
                  }`}
                >
                  {publishResult.success ? (
                    <div className="flex items-center justify-between gap-3">
                      <div className="flex items-center gap-2">
                        <CheckCircle2 className="h-4 w-4 shrink-0" />
                        <span>
                          Đã đẩy thành công {publishResult.postedComments} comment
                          {publishResult.skippedComments > 0
                            ? ` (bỏ qua ${publishResult.skippedComments} comment ngoài diff)`
                            : ''}
                          !
                        </span>
                      </div>
                      {publishResult.reviewUrl && (
                        <button
                          type="button"
                          onClick={() => void openExternalUrl(publishResult.reviewUrl!)}
                          className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-emerald-500/40 bg-emerald-500/20 px-2.5 py-1 text-[11px] font-semibold text-emerald-700 hover:bg-emerald-500/30 dark:text-emerald-200"
                        >
                          Mở trên GitHub
                          <ExternalLink className="h-3 w-3" />
                        </button>
                      )}
                    </div>
                  ) : (
                    <span>{publishResult.error || 'Không thể gửi review lên GitHub'}</span>
                  )}
                </div>
              )}

              <div className="flex items-center justify-end gap-2 border-t border-[var(--border-hairline)] pt-3">
                <button
                  type="button"
                  onClick={onClose}
                  className="rounded-xl border border-[var(--border-hairline)] px-4 py-2 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                >
                  Đóng
                </button>
                <button
                  type="button"
                  disabled={publishing || githubFindings.length === 0 || !run.pr.number}
                  onClick={() => void handlePublish()}
                  className="prism-btn-glow inline-flex items-center gap-1.5 rounded-xl px-4 py-2 text-xs font-semibold"
                >
                  {publishing ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Send className="h-3.5 w-3.5" />
                  )}
                  Đẩy {githubFindings.length} comment lên GitHub
                </button>
              </div>
            </div>
          ) : (
            <div className="flex flex-col gap-3.5">
              {/* Options Bar */}
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-2">
                  <div className="inline-flex rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-canvas)] p-0.5">
                    <button
                      type="button"
                      onClick={() => setLanguage('vi')}
                      className={`rounded-md px-2.5 py-1 text-xs font-medium ${
                        language === 'vi'
                          ? 'bg-[var(--bg-surface-2)] text-[var(--text-primary)]'
                          : 'text-[var(--text-muted)]'
                      }`}
                    >
                      Tiếng Việt
                    </button>
                    <button
                      type="button"
                      onClick={() => setLanguage('en')}
                      className={`rounded-md px-2.5 py-1 text-xs font-medium ${
                        language === 'en'
                          ? 'bg-[var(--bg-surface-2)] text-[var(--text-primary)]'
                          : 'text-[var(--text-muted)]'
                      }`}
                    >
                      English
                    </button>
                  </div>

                  {/* Styled Blueprint Toggle Chip */}
                  <button
                    type="button"
                    role="checkbox"
                    aria-checked={includeBlueprint}
                    onClick={() => setIncludeBlueprint((v) => !v)}
                    className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors ${
                      includeBlueprint
                        ? 'border-violet-500/40 bg-violet-500/12 text-violet-700 dark:text-violet-300'
                        : 'border-[var(--border-hairline)] bg-[var(--bg-surface)] text-[var(--text-muted)]'
                    }`}
                  >
                    <span
                      className={`flex h-3.5 w-3.5 items-center justify-center rounded border ${
                        includeBlueprint
                          ? 'border-violet-500 bg-violet-500 text-white'
                          : 'border-[var(--border-strong)]'
                      }`}
                    >
                      {includeBlueprint && <Check className="h-2.5 w-2.5 stroke-[3]" />}
                    </span>
                    <span>Đính kèm Repo DNA Blueprint</span>
                  </button>
                </div>

                <button
                  type="button"
                  disabled={loadingPrompt || !promptResult}
                  onClick={() => void handleCopyPrompt()}
                  className="prism-btn-glow inline-flex items-center gap-1.5 rounded-xl px-4 py-2 text-xs font-semibold"
                >
                  {copied ? (
                    <>
                      <Check className="h-3.5 w-3.5" />
                      Đã Copy!
                    </>
                  ) : (
                    <>
                      <Copy className="h-3.5 w-3.5" />
                      Copy Fix Prompt
                    </>
                  )}
                </button>
              </div>

              {/* Empty Accepted State with Explicit Opt-In Button */}
              {acceptedFindings.length === 0 && !usePendingFallback ? (
                <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-[var(--border-hairline)] bg-[var(--bg-canvas)]/50 px-6 py-12 text-center">
                  <Sparkles className="h-7 w-7 text-violet-700/70 dark:text-violet-300/70" />
                  <h3 className="mt-2.5 text-sm font-semibold text-[var(--text-primary)]">
                    Bạn chưa chốt (Chấp nhận) nhận xét nào
                  </h3>
                  <p className="mt-1 max-w-md text-xs leading-relaxed text-[var(--text-muted)]">
                    Để Fix Prompt chỉ chứa các lỗi bạn thực sự muốn member sửa, hãy bấm “Chấp nhận” (phím{' '}
                    <kbd className="rounded border border-[var(--border-hairline)] px-1 font-mono">a</kbd>) trên các thẻ lỗi, hoặc tạo nhanh từ danh sách đang chờ.
                  </p>
                  {pendingFindings.length > 0 && (
                    <button
                      type="button"
                      onClick={() => setUsePendingFallback(true)}
                      className="mt-4 inline-flex items-center gap-1.5 rounded-xl border border-violet-500/40 bg-violet-500/14 px-4 py-2 text-xs font-semibold text-violet-700 transition-colors hover:bg-violet-500/22 dark:text-violet-200"
                    >
                      <Sparkles className="h-3.5 w-3.5" />
                      Tạo từ toàn bộ lỗi đang chờ ({pendingFindings.length})
                    </button>
                  )}
                </div>
              ) : (
                <>
                  {/* Prompt Metadata Strip */}
                  {promptResult && (
                    <div className="flex items-center justify-between gap-3 text-[11px] text-[var(--text-muted)]">
                      <span>
                        {acceptedFindings.length > 0
                          ? 'Gom các lỗi đã chốt: '
                          : 'Đang tạo từ toàn bộ lỗi đang chờ: '}
                        <strong className="font-mono text-[var(--text-primary)] tabular-nums">
                          {promptResult.findingCount} vấn đề
                        </strong>{' '}
                        trên{' '}
                        <strong className="font-mono text-[var(--text-primary)] tabular-nums">
                          {promptResult.fileCount} files
                        </strong>
                      </span>
                    </div>
                  )}

                  {/* Live Markdown Preview */}
                  <div className="relative max-h-[420px] overflow-auto rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-code)] p-4">
                    {loadingPrompt ? (
                      <div className="flex items-center justify-center py-14 text-xs text-[var(--text-muted)]">
                        <Loader2 className="mr-2 h-4 w-4 animate-spin text-violet-700 dark:text-violet-300" />
                        Đang tạo Fix Prompt chuẩn hóa cho member dán vào Cursor / Claude Code...
                      </div>
                    ) : (
                      <pre className="whitespace-pre-wrap font-mono text-[11.5px] leading-relaxed text-[var(--text-primary)]">
                        {promptResult?.markdown || 'Chưa có nội dung Fix Prompt.'}
                      </pre>
                    )}
                  </div>
                </>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
