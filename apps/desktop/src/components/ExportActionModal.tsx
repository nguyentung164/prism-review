import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  Eye,
  ExternalLink,
  GitPullRequest,
  Layers,
  Loader2,
  Pencil,
  RotateCcw,
  Send,
  Sparkles,
  Trash2,
  X
} from 'lucide-react';
import type {
  FindingSeverity,
  FixPromptResult,
  GitHubPendingReviewInfo,
  GitHubPublishMode,
  GitHubPublishResult,
  ReviewRun
} from '@prism/shared';
import { apiClient, openExternalUrl } from '../api/client';
import { computeMergeReadiness, fileBasename, SEVERITY_META } from '../utils/format';
import {
  analyzeFindingsForGitHubPublish,
  buildDefaultGitHubSummary,
  buildGitHubCommentPreview
} from '../utils/githubExport';
import { MergeReadinessStrip } from './MergeReadinessStrip';
import { MotionModal, SlidingTabIndicator } from './motion/PrismMotion';

interface ExportActionModalProps {
  open: boolean;
  initialTab: 'github' | 'prompt';
  run: ReviewRun | null;
  onClose: () => void;
  onNotify: (kind: 'success' | 'error' | 'info', title: string, description?: string) => void;
  onDeleteIsolatedWorkspace?: (workspaceId: string) => Promise<void> | void;
  onEditFindingMessage?: (findingId: string, editedMessage: string) => Promise<void> | void;
}

const SEVERITY_LIST: FindingSeverity[] = ['critical', 'high', 'medium', 'low'];

export const ExportActionModal: React.FC<ExportActionModalProps> = ({
  open,
  initialTab,
  run,
  onClose,
  onNotify,
  onDeleteIsolatedWorkspace,
  onEditFindingMessage
}) => {
  const [deletingWorkspace, setDeletingWorkspace] = useState(false);
  const [confirmDeleteFooter, setConfirmDeleteFooter] = useState(false);
  const [tab, setTab] = useState<'github' | 'prompt'>(initialTab);
  const [publishMode, setPublishMode] = useState<GitHubPublishMode>('pending-draft');
  const [selectedSeverities, setSelectedSeverities] = useState<Set<FindingSeverity>>(
    () => new Set<FindingSeverity>(['critical', 'high', 'medium', 'low', 'info'])
  );
  const [excludedIds, setExcludedIds] = useState<Set<string>>(() => new Set());
  const [previewCommentsOpen, setPreviewCommentsOpen] = useState(false);
  const [expandedPreviewIds, setExpandedPreviewIds] = useState<Set<string>>(() => new Set());
  const [localEditedMessages, setLocalEditedMessages] = useState<Record<string, string>>({});
  const [editingFindingId, setEditingFindingId] = useState<string | null>(null);
  const [editingDraftText, setEditingDraftText] = useState('');
  const [savingFindingEdit, setSavingFindingEdit] = useState(false);

  const [existingPendingReview, setExistingPendingReview] =
    useState<GitHubPendingReviewInfo | null>(null);
  const [deletingPendingReview, setDeletingPendingReview] = useState(false);
  const [confirmDeletePending, setConfirmDeletePending] = useState(false);

  const [summaryBody, setSummaryBody] = useState('');
  const [summaryDirty, setSummaryDirty] = useState(false);
  const [publishing, setPublishing] = useState(false);
  const [publishResult, setPublishResult] = useState<GitHubPublishResult | null>(null);

  // Fix prompt state
  const [language, setLanguage] = useState<'vi' | 'en'>('vi');
  const [includeBlueprint, setIncludeBlueprint] = useState(true);
  const [usePendingFallback, setUsePendingFallback] = useState(false);
  const [loadingPrompt, setLoadingPrompt] = useState(false);
  const [promptError, setPromptError] = useState<string | null>(null);
  const [promptRetryTick, setPromptRetryTick] = useState(0);
  const [promptResult, setPromptResult] = useState<FixPromptResult | null>(null);
  const [editablePrompt, setEditablePrompt] = useState('');
  const [promptDirty, setPromptDirty] = useState(false);
  const promptDirtyRef = useRef(false);
  promptDirtyRef.current = promptDirty;
  const [copied, setCopied] = useState(false);
  const lastResetKeyRef = useRef<string | null>(null);

  const acceptedFindings = useMemo(
    () =>
      run
        ? run.findings
            .filter((f) => f.decision === 'accepted' && !f.shadow)
            .map((f) =>
              localEditedMessages[f.id] !== undefined
                ? { ...f, editedMessage: localEditedMessages[f.id] }
                : f
            )
        : [],
    [run, localEditedMessages]
  );

  const allPrFiles = useMemo(
    () => (run ? run.units.flatMap((u) => u.files) : []),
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
  const approvalBlocked = mergeGate?.ready === false;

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
    () =>
      acceptedFindings.filter(
        (f) => f.source === 'human' || selectedSeverities.has(f.severity)
      ),
    [acceptedFindings, selectedSeverities]
  );

  const githubFindings = useMemo(
    () => severityFilteredFindings.filter((f) => !excludedIds.has(f.id)),
    [severityFilteredFindings, excludedIds]
  );

  const excludedVisibleCount = Math.max(0, severityFilteredFindings.length - githubFindings.length);

  const suggestionCount = useMemo(
    () => githubFindings.filter((f) => Boolean(f.githubSuggestion) && f.side === 'RIGHT').length,
    [githubFindings]
  );

  const visiblePreflight = useMemo(
    () =>
      analyzeFindingsForGitHubPublish(
        severityFilteredFindings,
        allPrFiles,
        run?.githubComments ?? []
      ),
    [severityFilteredFindings, allPrFiles, run?.githubComments]
  );

  const selectedPreflight = useMemo(
    () =>
      analyzeFindingsForGitHubPublish(githubFindings, allPrFiles, run?.githubComments ?? []),
    [githubFindings, allPrFiles, run?.githubComments]
  );

  // Reset modal state ONLY when freshly opened or when switching to a different run.id
  // (preserves user edits, selected event, and exclusions on background run updates)
  useEffect(() => {
    if (!open || !run) {
      lastResetKeyRef.current = null;
      return;
    }
    const resetKey = `${run.id}:${initialTab}`;
    if (lastResetKeyRef.current === resetKey) {
      return;
    }
    lastResetKeyRef.current = resetKey;

    const smartInitialTab: 'github' | 'prompt' = !run.pr.number ? 'prompt' : initialTab;
    setTab(smartInitialTab);
    setPublishResult(null);
    setConfirmDeleteFooter(false);
    setCopied(false);
    setSummaryDirty(false);
    setExcludedIds(new Set());
    setPreviewCommentsOpen(false);
    setExpandedPreviewIds(new Set());
    setLocalEditedMessages({});
    setEditingFindingId(null);
    setEditingDraftText('');
    setExistingPendingReview(null);
    setConfirmDeletePending(false);
    setUsePendingFallback(false);
    setPromptResult(null);
    setEditablePrompt('');
    setPromptDirty(false);
    setPromptError(null);

    const hasCritOrHighAccepted = acceptedFindings.some(
      (f) => f.severity === 'critical' || f.severity === 'high'
    );
    if (acceptedFindings.length > 15 && hasCritOrHighAccepted) {
      setSelectedSeverities(new Set<FindingSeverity>(['critical', 'high']));
    } else {
      setSelectedSeverities(
        new Set<FindingSeverity>(['critical', 'high', 'medium', 'low', 'info'])
      );
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, initialTab, run?.id]);

  // Proactively check whether the user already has a Pending Draft Review on this GitHub PR
  useEffect(() => {
    if (!open || !run?.pr.number || tab !== 'github') return;
    let cancelled = false;
    apiClient
      .getGitHubPendingReview(run.id)
      .then((res) => {
        if (cancelled) return;
        setExistingPendingReview(res.hasPending && res.review ? res.review : null);
      })
      .catch(() => {
        // Non-blocking pre-flight check
      });
    return () => {
      cancelled = true;
    };
  }, [open, run?.id, run?.pr.number, tab]);

  const defaultSummary = useMemo(() => {
    if (!run) return '';
    return buildDefaultGitHubSummary(run, githubFindings);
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
      setEditablePrompt('');
      setPromptError(null);
      setLoadingPrompt(false);
      return;
    }

    let cancelled = false;
    const generate = async () => {
      setLoadingPrompt(true);
      setPromptError(null);
      try {
        const res = await apiClient.generateFixPrompt(run.id, {
          findingIds: targetIds,
          language,
          includeRepoBlueprint: includeBlueprint
        });
        if (!cancelled) {
          setPromptResult(res);
          if (!promptDirtyRef.current) {
            setEditablePrompt(res.markdown);
          }
        }
      } catch (err) {
        if (!cancelled) {
          const msg = err instanceof Error ? err.message : 'Lỗi không xác định';
          setPromptError(msg);
          onNotify('error', 'Không thể sinh Fix Prompt', msg);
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
    promptRetryTick,
    onNotify
  ]);

  if (!run) return null;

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

  const toggleCommentPreviewExpanded = (findingId: string) => {
    setExpandedPreviewIds((prev) => {
      const next = new Set(prev);
      if (next.has(findingId)) next.delete(findingId);
      else next.add(findingId);
      return next;
    });
  };

  const handleSaveFindingEdit = async (findingId: string) => {
    const trimmed = editingDraftText.trim();
    if (!trimmed) {
      onNotify('error', 'Nội dung comment không được để trống');
      return;
    }
    setSavingFindingEdit(true);
    try {
      if (onEditFindingMessage) {
        await onEditFindingMessage(findingId, trimmed);
      } else {
        await apiClient.updateFinding(run.id, findingId, { editedMessage: trimmed });
      }
      setLocalEditedMessages((prev) => ({ ...prev, [findingId]: trimmed }));
      setEditingFindingId(null);
      setEditingDraftText('');
      onNotify('success', 'Đã lưu chỉnh sửa comment');
    } catch (err) {
      onNotify(
        'error',
        'Không thể lưu chỉnh sửa comment',
        err instanceof Error ? err.message : undefined
      );
    } finally {
      setSavingFindingEdit(false);
    }
  };

  const handleDeletePendingReview = async (reviewId: number, retryPublishAfter = false) => {
    setDeletingPendingReview(true);
    try {
      const res = await apiClient.deleteGitHubPendingReview(run.id, reviewId);
      if (!res.deleted) {
        onNotify('error', 'Không thể xóa Pending Review cũ', res.error);
        return;
      }
      setExistingPendingReview(null);
      setConfirmDeletePending(false);
      setPublishResult(null);
      onNotify('success', `Đã xóa Pending Draft Review #${reviewId} trên GitHub`);
      if (retryPublishAfter) {
        await handlePublish();
      }
    } catch (err) {
      onNotify(
        'error',
        'Không thể xóa Pending Review cũ',
        err instanceof Error ? err.message : undefined
      );
    } finally {
      setDeletingPendingReview(false);
    }
  };

  const handlePublish = async () => {
    if (publishMode === 'approve' && approvalBlocked) return;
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
        if (publishMode === 'pending-draft') {
          // Refresh pending status so banner reflects the new draft if user stays in modal
          void apiClient
            .getGitHubPendingReview(run.id)
            .then((status) => {
              setExistingPendingReview(status.hasPending && status.review ? status.review : null);
            })
            .catch(() => {});
        }
        const successDesc =
          publishMode === 'approve' && res.postedComments === 0
            ? 'Đã phê duyệt PR trên GitHub.'
            : res.postedComments === 0
              ? 'Đã gửi phần tóm tắt PR Review lên GitHub.'
              : `Đã gửi ${res.postedComments} comment inline (gom trong 1 PR Review).`;
        onNotify(
          'success',
          publishMode === 'approve' ? 'Đã Approve PR trên GitHub!' : 'Đã đẩy review lên GitHub PR!',
          successDesc
        );
      } else {
        if (res.existingPendingReviewId && res.existingPendingReviewUrl) {
          setExistingPendingReview({
            id: res.existingPendingReviewId,
            htmlUrl: res.existingPendingReviewUrl,
            filesUrl:
              res.existingPendingReviewFilesUrl ||
              (run.pr.url ? `${run.pr.url.replace(/\/+$/, '')}/files` : res.existingPendingReviewUrl)
          });
        }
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
    const textToCopy = editablePrompt || promptResult?.markdown || '';
    if (!textToCopy) return;
    let ok = false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(textToCopy);
        ok = true;
      }
    } catch {
      ok = false;
    }
    if (!ok) {
      try {
        const ta = document.createElement('textarea');
        ta.value = textToCopy;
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
    if (!ok) {
      onNotify(
        'error',
        'Không thể copy vào Clipboard',
        'Hãy chọn nội dung trong ô Fix Prompt và nhấn ⌘C thủ công.'
      );
      return;
    }
    setCopied(true);
    onNotify(
      'success',
      'Đã copy Fix Prompt vào Clipboard!',
      promptResult
        ? `${promptResult.findingCount} vấn đề trên ${promptResult.fileCount} file sẵn sàng dán cho member.`
        : 'Nội dung Fix Prompt đã sẵn sàng dán cho member.'
    );
    window.setTimeout(() => setCopied(false), 2200);
  };

  return (
    <MotionModal
      open={open}
      onClose={onClose}
      ariaLabel="Xuất kết quả Review"
      overlayClassName="bg-black/60 p-4 backdrop-blur-sm"
      panelClassName="prism-modal flex max-h-[86vh] w-full max-w-3xl flex-col overflow-hidden rounded-2xl"
    >
        {/* Header */}
        <div className="flex items-center justify-between bg-[var(--bg-elevated)]/65 px-5 py-3.5">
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
                  ? `${acceptedFindings.length} nhận xét đã chấp nhận sẵn sàng xuất`
                  : 'Chưa chấp nhận nhận xét nào — hãy bấm Chấp nhận (phím a) hoặc chọn tạo từ lỗi đang chờ'}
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
        <div
          data-ui-guide="export-publish-modes"
          className="flex items-center gap-1.5 bg-[var(--bg-elevated)]/45 px-5 py-2"
        >
          <button
            type="button"
            onClick={() => setTab('github')}
            className={`relative inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors ${
              tab === 'github'
                ? 'text-[var(--text-primary)]'
                : 'text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-secondary)]'
            }`}
          >
            {tab === 'github' && (
              <SlidingTabIndicator
                layoutId="export-modal-tab"
                className="rounded-lg bg-[var(--bg-surface)] shadow-sm"
              />
            )}
            <GitPullRequest className="relative z-10 h-3.5 w-3.5 text-violet-700 dark:text-violet-300" />
            <span className="relative z-10">Đẩy lên GitHub PR</span>
          </button>
          <button
            type="button"
            onClick={() => setTab('prompt')}
            className={`relative inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors ${
              tab === 'prompt'
                ? 'text-[var(--text-primary)]'
                : 'text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-secondary)]'
            }`}
          >
            {tab === 'prompt' && (
              <SlidingTabIndicator
                layoutId="export-modal-tab"
                className="rounded-lg bg-[var(--bg-surface)] shadow-sm"
              />
            )}
            <Sparkles className="relative z-10 h-3.5 w-3.5 text-cyan-700 dark:text-cyan-300" />
            <span className="relative z-10">Copy “Fix Prompt” cho Member</span>
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-5">
          {tab === 'github' ? (
            <div className="flex flex-col gap-4">
              {/* Merge Readiness Gate */}
              {mergeGate && <MergeReadinessStrip gate={mergeGate} compact />}

              {/* Proactive Existing Pending Draft Review Banner */}
              {existingPendingReview &&
                publishMode === 'pending-draft' &&
                !publishResult?.success && (
                  <div className="flex flex-col gap-2 rounded-xl bg-amber-500/12 px-3.5 py-2.5 text-xs text-amber-800 dark:text-amber-200">
                    <div className="flex items-start gap-2">
                      <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
                      <span className="leading-relaxed">
                        PR #{run.pr.number} đang có sẵn một <strong>Pending Draft Review</strong> (
                        <span className="font-mono">#{existingPendingReview.id}</span>
                        {typeof existingPendingReview.commentCount === 'number'
                          ? ` · ${existingPendingReview.commentCount} comment nháp`
                          : ''}
                        ). GitHub chỉ cho phép 1 bản nháp mỗi người — hãy xóa bản nháp cũ hoặc đổi sang chế độ Comment / Request Changes / Approve.
                      </span>
                    </div>
                    <div className="flex flex-wrap items-center gap-2 pl-5">
                      {confirmDeletePending ? (
                        <>
                          <button
                            type="button"
                            disabled={deletingPendingReview}
                            onClick={() =>
                              void handleDeletePendingReview(existingPendingReview.id, false)
                            }
                            className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-rose-500/22 px-2.5 py-1 text-[11px] font-semibold text-rose-700 transition-colors hover:bg-rose-500/32 disabled:opacity-50 dark:text-rose-200"
                          >
                            {deletingPendingReview ? (
                              <Loader2 className="h-3 w-3 animate-spin" />
                            ) : (
                              <Trash2 className="h-3 w-3" />
                            )}
                            <span>Xác nhận xóa bản nháp #{existingPendingReview.id}</span>
                          </button>
                          <button
                            type="button"
                            disabled={deletingPendingReview}
                            onClick={() => setConfirmDeletePending(false)}
                            className="rounded-lg bg-[var(--bg-surface-2)] px-2 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                          >
                            Hủy
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setConfirmDeletePending(true)}
                          className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-amber-500/20 px-2.5 py-1 text-[11px] font-semibold text-amber-800 transition-colors hover:bg-amber-500/30 dark:text-amber-100"
                        >
                          <Trash2 className="h-3 w-3" />
                          <span>Xóa bản nháp cũ</span>
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => void openExternalUrl(existingPendingReview.htmlUrl)}
                        className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-amber-500/14 px-2.5 py-1 text-[11px] font-semibold text-amber-800 transition-colors hover:bg-amber-500/24 dark:text-amber-200"
                      >
                        <span>Mở trên GitHub</span>
                        <ExternalLink className="h-3 w-3" />
                      </button>
                      <button
                        type="button"
                        onClick={() => void openExternalUrl(existingPendingReview.filesUrl)}
                        className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-amber-500/10 px-2.5 py-1 text-[11px] font-medium text-amber-800 transition-colors hover:bg-amber-500/20 dark:text-amber-200"
                      >
                        <span>Tab Files changed</span>
                        <ExternalLink className="h-3 w-3" />
                      </button>
                    </div>
                  </div>
                )}

              {/* Smart Severity Filter Chips (Styled Buttons — Zero Native Checkboxes) */}
              {acceptedFindings.length > 0 && (
                <div className="rounded-xl bg-[var(--bg-surface-2)]/60 p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <span className="text-xs font-semibold text-[var(--text-primary)]">
                        Lọc mức độ đẩy comment lên GitHub
                      </span>
                      {acceptedFindings.length > 15 && (
                        <span className="ml-2 text-[10.5px] text-amber-700 dark:text-amber-300">
                          Mặc định chọn Critical + High (&gt;15 lỗi) &amp; giữ toàn bộ nhận xét thủ công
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
                            className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-medium transition-all ${
                              checked
                                ? meta.badgeClass
                                : 'bg-[var(--bg-surface)] text-[var(--text-muted)] opacity-75 hover:opacity-100'
                            }`}
                          >
                            <span
                              className={`flex h-3.5 w-3.5 items-center justify-center rounded ${
                                checked ? 'bg-current/20' : 'bg-[var(--bg-surface-2)]'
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
                    <div className="mt-3 pt-2">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <button
                          type="button"
                          onClick={() => setPreviewCommentsOpen((v) => !v)}
                          className="inline-flex items-center gap-1 text-left text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                        >
                          {previewCommentsOpen ? (
                            <ChevronDown className="h-3.5 w-3.5" />
                          ) : (
                            <ChevronRight className="h-3.5 w-3.5" />
                          )}
                          <span>
                            Xem trước {githubFindings.length} comment sẽ đẩy lên GitHub
                          </span>
                          <span className="text-[10px] font-normal text-[var(--text-muted)]">
                            (gom trong 1 PR Review)
                          </span>
                        </button>
                        <div className="flex items-center gap-2">
                          {previewCommentsOpen && (
                            <button
                              type="button"
                              onClick={() => {
                                const allExpanded = severityFilteredFindings.every((f) =>
                                  expandedPreviewIds.has(f.id)
                                );
                                setExpandedPreviewIds(
                                  allExpanded
                                    ? new Set()
                                    : new Set(severityFilteredFindings.map((f) => f.id))
                                );
                              }}
                              className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium text-violet-700 transition-colors hover:bg-violet-500/12 dark:text-violet-300"
                            >
                              <Eye className="h-3 w-3" />
                              {severityFilteredFindings.every((f) => expandedPreviewIds.has(f.id))
                                ? 'Thu gọn nội dung'
                                : 'Xem đầy đủ tất cả'}
                            </button>
                          )}
                          {excludedVisibleCount > 0 && (
                            <span className="font-mono text-[10px] text-amber-700 dark:text-amber-300">
                              Đã bỏ chọn {excludedVisibleCount}
                            </span>
                          )}
                        </div>
                      </div>

                      {previewCommentsOpen && (
                        <div
                          className={`mt-2 flex flex-col gap-1.5 overflow-y-auto pr-1 ${
                            expandedPreviewIds.size > 0 ? 'max-h-72' : 'max-h-44'
                          }`}
                        >
                          {severityFilteredFindings.map((f) => {
                            const included = !excludedIds.has(f.id);
                            const expanded = expandedPreviewIds.has(f.id);
                            const sev = SEVERITY_META[f.severity];
                            const preflightStatus = visiblePreflight.statusById.get(f.id) ?? 'inline';
                            const isEditingThis = editingFindingId === f.id;
                            const preview = expanded ? buildGitHubCommentPreview(f) : null;
                            return (
                              <div
                                key={f.id}
                                className={`rounded-lg transition-colors ${
                                  included
                                    ? 'bg-[var(--bg-surface)] text-[var(--text-primary)]'
                                    : 'bg-[var(--bg-canvas)]/45 text-[var(--text-muted)] opacity-60'
                                }`}
                              >
                                <div className="flex w-full items-center gap-2 px-2.5 py-1.5 text-[11px]">
                                  <button
                                    type="button"
                                    role="checkbox"
                                    aria-checked={included}
                                    aria-label={`Chọn gửi comment ${fileBasename(f.filePath)}:${f.line}`}
                                    onClick={() => toggleCommentIncluded(f.id)}
                                    className={`flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded transition-colors ${
                                      included
                                        ? 'bg-violet-500 text-white'
                                        : 'bg-[var(--bg-surface-2)]'
                                    }`}
                                  >
                                    {included && <Check className="h-2.5 w-2.5 stroke-[3]" />}
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => toggleCommentPreviewExpanded(f.id)}
                                    className="flex min-w-0 flex-1 items-center gap-2 text-left"
                                  >
                                    <span
                                      className={`h-1.5 w-1.5 shrink-0 rounded-full ${sev.dotClass}`}
                                    />
                                    <span className="shrink-0 font-mono text-[10px] text-[var(--text-muted)]">
                                      {fileBasename(f.filePath)}:{f.line}
                                    </span>
                                    <span className="min-w-0 flex-1 truncate font-medium">
                                      {f.title}
                                    </span>
                                    {preflightStatus === 'duplicate' && (
                                      <span
                                        title="Nhận xét tương tự đã có trên GitHub PR — sẽ tự động bỏ qua khi đẩy"
                                        className="shrink-0 rounded-full bg-amber-500/16 px-1.5 py-0 text-[9.5px] font-semibold text-amber-700 dark:text-amber-300"
                                      >
                                        Đã có trên GitHub
                                      </span>
                                    )}
                                    {preflightStatus === 'out-of-diff' && (
                                      <span
                                        title="Dòng này nằm ngoài diff hunk của PR — sẽ tự động gộp vào nội dung tóm tắt PR Review"
                                        className="shrink-0 rounded-full bg-cyan-500/16 px-1.5 py-0 text-[9.5px] font-semibold text-cyan-700 dark:text-cyan-300"
                                      >
                                        Gộp vào Summary
                                      </span>
                                    )}
                                    {f.source === 'human' && (
                                      <span className="shrink-0 rounded-full bg-sky-500/14 px-1.5 py-0 text-[9.5px] font-semibold text-sky-700 dark:text-sky-300">
                                        Thủ công
                                      </span>
                                    )}
                                    {f.githubSuggestion && f.side === 'RIGHT' && (
                                      <span className="shrink-0 rounded-full bg-emerald-500/14 px-1.5 py-0 text-[9.5px] font-semibold text-emerald-700 dark:text-emerald-300">
                                        1-click
                                      </span>
                                    )}
                                    <span className="inline-flex shrink-0 items-center gap-0.5 text-[10px] font-medium text-violet-700 dark:text-violet-300">
                                      {expanded ? 'Ẩn' : 'Chi tiết'}
                                      {expanded ? (
                                        <ChevronDown className="h-3 w-3" />
                                      ) : (
                                        <ChevronRight className="h-3 w-3" />
                                      )}
                                    </span>
                                  </button>
                                </div>

                                {expanded && preview && (
                                  <div className="bg-[var(--bg-canvas)]/45 px-2.5 py-2">
                                    <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2 font-mono text-[10px] text-[var(--text-muted)]">
                                      <span className="min-w-0 flex-1 truncate">{f.filePath}</span>
                                      <div className="flex shrink-0 items-center gap-1.5">
                                        <span className="rounded bg-[var(--bg-surface-2)] px-1.5 py-0.5">
                                          {preview.lineLabel} · {f.side}
                                        </span>
                                        {!isEditingThis && (
                                          <button
                                            type="button"
                                            onClick={() => {
                                              setEditingFindingId(f.id);
                                              setEditingDraftText(
                                                f.editedMessage?.trim() || f.message
                                              );
                                            }}
                                            className="inline-flex items-center gap-1 rounded bg-violet-500/14 px-1.5 py-0.5 font-sans text-[10px] font-medium text-violet-700 transition-colors hover:bg-violet-500/24 dark:text-violet-300"
                                          >
                                            <Pencil className="h-2.5 w-2.5" />
                                            Sửa nội dung
                                          </button>
                                        )}
                                      </div>
                                    </div>
                                    {isEditingThis ? (
                                      <div className="flex flex-col gap-2">
                                        <textarea
                                          rows={4}
                                          value={editingDraftText}
                                          onChange={(e) => setEditingDraftText(e.target.value)}
                                          onKeyDown={(e) => {
                                            if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                                              e.preventDefault();
                                              void handleSaveFindingEdit(f.id);
                                            } else if (e.key === 'Escape') {
                                              e.preventDefault();
                                              setEditingFindingId(null);
                                              setEditingDraftText('');
                                            }
                                          }}
                                          className="w-full rounded-lg bg-[var(--bg-code)] p-2.5 font-mono text-[11px] leading-relaxed text-[var(--text-primary)] focus:outline-none focus:ring-1 focus:ring-violet-500/60"
                                        />
                                        <div className="flex items-center justify-between gap-2">
                                          <span className="text-[10px] text-[var(--text-muted)]">
                                            ⌘/Ctrl+Enter để lưu · Esc để hủy
                                          </span>
                                          <div className="flex items-center gap-1.5">
                                            <button
                                              type="button"
                                              disabled={savingFindingEdit}
                                              onClick={() => {
                                                setEditingFindingId(null);
                                                setEditingDraftText('');
                                              }}
                                              className="rounded-lg bg-[var(--bg-surface-2)] px-2.5 py-1 text-[10.5px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                                            >
                                              Hủy
                                            </button>
                                            <button
                                              type="button"
                                              disabled={savingFindingEdit || !editingDraftText.trim()}
                                              onClick={() => void handleSaveFindingEdit(f.id)}
                                              className="inline-flex items-center gap-1 rounded-lg bg-violet-600 px-2.5 py-1 text-[10.5px] font-semibold text-white transition-colors hover:bg-violet-500 disabled:opacity-50"
                                            >
                                              {savingFindingEdit && (
                                                <Loader2 className="h-3 w-3 animate-spin" />
                                              )}
                                              Lưu
                                            </button>
                                          </div>
                                        </div>
                                      </div>
                                    ) : (
                                      <pre className="max-h-44 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-[var(--bg-code)] p-2.5 font-mono text-[11px] leading-relaxed text-[var(--text-primary)]">
                                        {preview.body}
                                      </pre>
                                    )}
                                  </div>
                                )}
                              </div>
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
                <div
                  data-ui-guide="export-publish-modes"
                  className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-2"
                >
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
                      ],
                      [
                        'approve',
                        'Approve PR',
                        'Phê duyệt PR sẵn sàng merge (kèm tóm tắt hoặc góp ý nhẹ)'
                      ]
                    ] as const
                  ).map(([id, label, desc]) => (
                    <button
                      key={id}
                      type="button"
                      disabled={id === 'approve' && approvalBlocked}
                      onClick={() => {
                        setPublishMode(id);
                        setPublishResult((prev) => (prev?.success ? prev : null));
                      }}
                      className={`rounded-xl p-3 text-left transition-all disabled:cursor-not-allowed disabled:opacity-50 ${
                        publishMode === id
                          ? id === 'approve'
                            ? 'bg-emerald-500/16 shadow-[0_4px_16px_-6px_rgba(16,185,129,0.3)]'
                            : 'bg-[var(--bg-active)] shadow-[0_4px_16px_-6px_rgba(139,92,246,0.3)]'
                          : 'bg-[var(--bg-surface-2)]/65 hover:bg-[var(--bg-surface-2)]'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2 text-xs font-semibold text-[var(--text-primary)]">
                        <span>{label}</span>
                        {id === 'approve' && (
                          <CheckCircle2 className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                        )}
                      </div>
                      <p className="mt-1 text-[10px] leading-snug text-[var(--text-muted)]">
                        {desc}
                      </p>
                    </button>
                  ))}
                </div>
                {approvalBlocked && (
                  <p className="mt-2 inline-flex items-center gap-1.5 text-[11px] text-amber-700 dark:text-amber-300">
                    <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                    <span>
                      Approve chỉ khả dụng sau khi xử lý hết chốt chặn. Bạn vẫn có thể gửi Comment Review hoặc Request Changes.
                    </span>
                  </p>
                )}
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
                      <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/14 px-2 py-0.5 font-mono text-[10px] font-semibold text-emerald-700 tabular-nums dark:text-emerald-300">
                        <Sparkles className="h-2.5 w-2.5" />
                        {suggestionCount} gợi ý 1-click Commit
                      </span>
                    )}
                    <span className="font-mono text-[11px] font-medium text-emerald-700 tabular-nums dark:text-emerald-300">
                      {githubFindings.length === 0
                        ? 'Chỉ gửi tóm tắt (0 inline comment)'
                        : selectedPreflight.duplicateCount > 0 ||
                            selectedPreflight.outOfDiffCount > 0
                          ? [
                              `${selectedPreflight.inlineCount} inline`,
                              selectedPreflight.outOfDiffCount > 0
                                ? `${selectedPreflight.outOfDiffCount} gộp summary`
                                : '',
                              selectedPreflight.duplicateCount > 0
                                ? `${selectedPreflight.duplicateCount} trùng`
                                : ''
                            ]
                              .filter(Boolean)
                              .join(' · ')
                          : `${githubFindings.length} / ${acceptedFindings.length} inline comments sẽ đẩy`}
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
                  className="mt-1.5 w-full rounded-xl bg-[var(--bg-code)] p-3 font-mono text-xs text-[var(--text-primary)] transition-colors focus:brightness-105 focus:outline-none"
                />
              </div>

              {!run.pr.number && (
                <div className="rounded-xl bg-amber-500/12 px-3.5 py-2.5 text-xs text-amber-700 dark:text-amber-300">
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
                  className={`rounded-xl p-3.5 text-xs ${
                    publishResult.success
                      ? 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                      : 'bg-rose-500/12 text-rose-700 dark:text-rose-300'
                  }`}
                >
                  {publishResult.success ? (
                    <div className="flex flex-col gap-2.5">
                      <div className="flex items-center justify-between gap-3">
                        <div className="flex items-center gap-2">
                          <CheckCircle2 className="h-4 w-4 shrink-0" />
                          <span>
                            {publishResult.postedComments === 0
                              ? publishMode === 'approve'
                                ? 'Đã Approve PR trên GitHub thành công'
                                : 'Đã gửi Review tóm tắt lên GitHub thành công'
                              : `Đã đẩy thành công ${publishResult.postedComments} comment`}
                            {(() => {
                              const extended = publishResult as GitHubPublishResult & {
                                skippedDuplicates?: number;
                                skippedOutOfDiff?: number;
                              };
                              const parts: string[] = [];
                              if (typeof extended.skippedDuplicates === 'number' && extended.skippedDuplicates > 0) {
                                parts.push(`${extended.skippedDuplicates} trùng lặp`);
                              }
                              if (typeof extended.skippedOutOfDiff === 'number' && extended.skippedOutOfDiff > 0) {
                                parts.push(`${extended.skippedOutOfDiff} ngoài diff`);
                              }
                              if (parts.length > 0) {
                                return ` (bỏ qua ${parts.join(', ')})`;
                              }
                              if (publishResult.skippedComments > 0) {
                                return ` (bỏ qua ${publishResult.skippedComments} comment trùng lặp/ngoài diff)`;
                              }
                              return '';
                            })()}
                            !
                          </span>
                        </div>
                        {publishResult.reviewUrl && (
                          <button
                            type="button"
                            onClick={() => void openExternalUrl(publishResult.reviewUrl!)}
                            className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-emerald-500/20 px-2.5 py-1 text-[11px] font-semibold text-emerald-700 hover:bg-emerald-500/30 dark:text-emerald-200"
                          >
                            Mở trên GitHub
                            <ExternalLink className="h-3 w-3" />
                          </button>
                        )}
                      </div>
                      {run.isolatedWorkspace && onDeleteIsolatedWorkspace && (
                        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-[var(--bg-surface)]/80 px-3 py-2 text-[11px] text-[var(--text-secondary)]">
                          <span className="inline-flex items-center gap-1.5">
                            <Layers className="h-3.5 w-3.5 text-cyan-600 dark:text-cyan-400" />
                            <span>
                              Review xong rồi — bạn có thể xóa thư mục PR cô lập để giải phóng ổ đĩa.
                            </span>
                          </span>
                          <button
                            type="button"
                            disabled={deletingWorkspace}
                            onClick={async () => {
                              setDeletingWorkspace(true);
                              try {
                                await onDeleteIsolatedWorkspace(run.isolatedWorkspace!.id);
                                onClose();
                              } finally {
                                setDeletingWorkspace(false);
                              }
                            }}
                            className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-rose-500/16 px-2.5 py-1 text-[11px] font-semibold text-rose-700 transition-colors hover:bg-rose-500/26 disabled:opacity-50 dark:text-rose-300"
                          >
                            {deletingWorkspace ? (
                              <Loader2 className="h-3 w-3 animate-spin" />
                            ) : (
                              <Trash2 className="h-3 w-3" />
                            )}
                            <span>Xóa thư mục PR</span>
                          </button>
                        </div>
                      )}
                    </div>
                  ) : (
                    (() => {
                      const isPendingConflict =
                        Boolean(
                          publishResult.existingPendingReviewUrl ||
                            publishResult.existingPendingReviewFilesUrl
                        ) ||
                        /Pending Draft Review|only have one pending review/i.test(
                          publishResult.error || ''
                        );
                      const fallbackFilesUrl = run.pr.url
                        ? `${run.pr.url.replace(/\/+$/, '')}/files`
                        : undefined;
                      const pendingReviewUrl =
                        publishResult.existingPendingReviewUrl || fallbackFilesUrl;
                      const pendingFilesUrl =
                        publishResult.existingPendingReviewFilesUrl || fallbackFilesUrl;

                      const pendingReviewId =
                        publishResult.existingPendingReviewId ?? existingPendingReview?.id;

                      return (
                        <div className="flex flex-col gap-2.5">
                          <span className="leading-relaxed">
                            {publishResult.error || 'Không thể gửi review lên GitHub'}
                          </span>
                          {(isPendingConflict || run.pr.url) && (
                            <div className="flex flex-wrap items-center gap-2">
                              {isPendingConflict && pendingReviewId !== undefined && (
                                confirmDeletePending ? (
                                  <>
                                    <button
                                      type="button"
                                      disabled={deletingPendingReview || publishing}
                                      onClick={() =>
                                        void handleDeletePendingReview(pendingReviewId, true)
                                      }
                                      className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-rose-600 px-2.5 py-1 text-[11px] font-semibold text-white transition-colors hover:bg-rose-500 disabled:opacity-50"
                                    >
                                      {deletingPendingReview ? (
                                        <Loader2 className="h-3 w-3 animate-spin" />
                                      ) : (
                                        <Trash2 className="h-3 w-3" />
                                      )}
                                      <span>Xác nhận xóa #{pendingReviewId} &amp; Đẩy lại</span>
                                    </button>
                                    <button
                                      type="button"
                                      disabled={deletingPendingReview || publishing}
                                      onClick={() => setConfirmDeletePending(false)}
                                      className="rounded-lg bg-[var(--bg-surface-2)] px-2 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                                    >
                                      Hủy
                                    </button>
                                  </>
                                ) : (
                                  <button
                                    type="button"
                                    disabled={deletingPendingReview || publishing}
                                    onClick={() => setConfirmDeletePending(true)}
                                    className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-rose-500/24 px-2.5 py-1 text-[11px] font-semibold text-rose-700 transition-colors hover:bg-rose-500/34 disabled:opacity-50 dark:text-rose-100"
                                  >
                                    <Trash2 className="h-3 w-3" />
                                    <span>Xóa nháp cũ (#{pendingReviewId}) &amp; Đẩy lại</span>
                                  </button>
                                )
                              )}
                              {isPendingConflict && pendingReviewUrl && (
                                <button
                                  type="button"
                                  onClick={() => void openExternalUrl(pendingReviewUrl)}
                                  className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-rose-500/18 px-2.5 py-1 text-[11px] font-semibold text-rose-700 transition-colors hover:bg-rose-500/28 dark:text-rose-100"
                                >
                                  <span>
                                    Mở Pending Review
                                    {pendingReviewId ? ` (#${pendingReviewId})` : ''}
                                  </span>
                                  <ExternalLink className="h-3 w-3" />
                                </button>
                              )}
                              {isPendingConflict &&
                                pendingFilesUrl &&
                                pendingFilesUrl !== pendingReviewUrl && (
                                  <button
                                    type="button"
                                    onClick={() => void openExternalUrl(pendingFilesUrl)}
                                    className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-rose-500/14 px-2.5 py-1 text-[11px] font-semibold text-rose-700 transition-colors hover:bg-rose-500/24 dark:text-rose-200"
                                  >
                                    <span>Mở tab Files changed</span>
                                    <ExternalLink className="h-3 w-3" />
                                  </button>
                                )}
                              {isPendingConflict && publishMode === 'pending-draft' && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setPublishMode('comment');
                                    setPublishResult(null);
                                  }}
                                  className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-rose-500/14 px-2.5 py-1 text-[11px] font-semibold text-rose-700 transition-colors hover:bg-rose-500/24 dark:text-rose-200"
                                >
                                  Chuyển sang Comment Review
                                </button>
                              )}
                              {!isPendingConflict && run.pr.url && (
                                <button
                                  type="button"
                                  onClick={() => void openExternalUrl(run.pr.url!)}
                                  className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-rose-500/14 px-2.5 py-1 text-[11px] font-semibold text-rose-700 transition-colors hover:bg-rose-500/24 dark:text-rose-200"
                                >
                                  Mở PR trên GitHub
                                  <ExternalLink className="h-3 w-3" />
                                </button>
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })()
                  )}
                </div>
              )}

              <div className="flex items-center justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={onClose}
                  className="rounded-xl bg-[var(--bg-surface-2)] px-4 py-2 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:text-[var(--text-primary)] hover:brightness-105"
                >
                  Đóng
                </button>
                <button
                  type="button"
                  disabled={
                    publishing ||
                    !run.pr.number ||
                    (publishMode === 'approve' && approvalBlocked) ||
                    (githubFindings.length === 0 &&
                      summaryBody.trim().length === 0 &&
                      publishMode !== 'approve')
                  }
                  onClick={() => void handlePublish()}
                  className="prism-btn-glow inline-flex items-center gap-1.5 rounded-xl px-4 py-2 text-xs font-semibold"
                >
                  {publishing ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : publishMode === 'approve' ? (
                    <CheckCircle2 className="h-3.5 w-3.5" />
                  ) : (
                    <Send className="h-3.5 w-3.5" />
                  )}
                  {publishMode === 'approve'
                    ? githubFindings.length > 0
                      ? `Approve PR & đẩy ${githubFindings.length} comment`
                      : 'Approve PR trên GitHub'
                    : githubFindings.length > 0
                      ? `Đẩy ${githubFindings.length} comment lên GitHub`
                      : 'Gửi Review tóm tắt lên GitHub'}
                </button>
              </div>
            </div>
          ) : (
            <div className="flex flex-col gap-3.5">
              {/* Options Bar */}
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-2">
                  <div className="inline-flex rounded-lg bg-[var(--bg-surface-2)] p-0.5">
                    <button
                      type="button"
                      onClick={() => setLanguage('vi')}
                      className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                        language === 'vi'
                          ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-sm'
                          : 'text-[var(--text-muted)]'
                      }`}
                    >
                      Tiếng Việt
                    </button>
                    <button
                      type="button"
                      onClick={() => setLanguage('en')}
                      className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                        language === 'en'
                          ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-sm'
                          : 'text-[var(--text-muted)]'
                      }`}
                    >
                      English
                    </button>
                  </div>

                  {/* Styled Blueprint Toggle Chip */}
                  <button
                    type="button"
                    data-ui-guide="export-fix-prompt"
                    role="checkbox"
                    aria-checked={includeBlueprint}
                    onClick={() => setIncludeBlueprint((v) => !v)}
                    className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-medium transition-colors ${
                      includeBlueprint
                        ? 'bg-violet-500/15 text-violet-700 dark:text-violet-300'
                        : 'bg-[var(--bg-surface-2)] text-[var(--text-muted)]'
                    }`}
                  >
                    <span
                      className={`flex h-3.5 w-3.5 items-center justify-center rounded ${
                        includeBlueprint
                          ? 'bg-violet-500 text-white'
                          : 'bg-[var(--bg-surface)]'
                      }`}
                    >
                      {includeBlueprint && <Check className="h-2.5 w-2.5 stroke-[3]" />}
                    </span>
                    <span>Đính kèm Repo DNA Blueprint</span>
                  </button>
                </div>

                <button
                  type="button"
                  data-ui-guide="export-fix-prompt"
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
                <div className="flex flex-col items-center justify-center rounded-xl bg-[var(--bg-surface-2)]/55 px-6 py-12 text-center">
                  <Sparkles className="h-7 w-7 text-violet-700/70 dark:text-violet-300/70" />
                  <h3 className="mt-2.5 text-sm font-semibold text-[var(--text-primary)]">
                    Bạn chưa chấp nhận nhận xét nào
                  </h3>
                  <p className="mt-1 max-w-md text-xs leading-relaxed text-[var(--text-muted)]">
                    Để Fix Prompt chỉ chứa các lỗi bạn thực sự muốn member sửa, hãy bấm “Chấp nhận” (phím{' '}
                    <kbd className="rounded bg-[var(--bg-surface-2)] px-1 font-mono">a</kbd>) trên các thẻ lỗi, hoặc tạo nhanh từ danh sách đang chờ.
                  </p>
                  {pendingFindings.length > 0 && (
                    <button
                      type="button"
                      onClick={() => setUsePendingFallback(true)}
                      className="mt-4 inline-flex items-center gap-1.5 rounded-xl bg-violet-500/15 px-4 py-2 text-xs font-semibold text-violet-700 transition-colors hover:bg-violet-500/24 dark:text-violet-200"
                    >
                      <Sparkles className="h-3.5 w-3.5" />
                      Tạo từ toàn bộ lỗi đang chờ ({pendingFindings.length})
                    </button>
                  )}
                </div>
              ) : (
                <>
                  {/* Prompt Metadata Strip */}
                  <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[var(--text-muted)]">
                    <div className="flex flex-wrap items-center gap-2">
                      {promptResult && (
                        <span>
                          {acceptedFindings.length > 0
                            ? 'Gom các lỗi đã chấp nhận: '
                            : 'Đang tạo từ toàn bộ lỗi đang chờ: '}
                          <strong className="font-mono text-[var(--text-primary)] tabular-nums">
                            {promptResult.findingCount} vấn đề
                          </strong>{' '}
                          trên{' '}
                          <strong className="font-mono text-[var(--text-primary)] tabular-nums">
                            {promptResult.fileCount} file
                          </strong>
                        </span>
                      )}
                      {editablePrompt && (
                        <span className="rounded-full bg-[var(--bg-surface-2)] px-2 py-0.5 font-mono text-[10px] tabular-nums">
                          {editablePrompt.length.toLocaleString()} ký tự · ~
                          {Math.max(1, Math.round(editablePrompt.length / 3.8)).toLocaleString()} tok
                        </span>
                      )}
                      {promptDirty && promptResult && editablePrompt !== promptResult.markdown && (
                        <button
                          type="button"
                          onClick={() => {
                            setPromptDirty(false);
                            setEditablePrompt(promptResult.markdown);
                          }}
                          className="inline-flex items-center gap-1 rounded-md bg-violet-500/12 px-2 py-0.5 text-[10px] font-medium text-violet-700 transition-colors hover:bg-violet-500/20 dark:text-violet-300"
                        >
                          <RotateCcw className="h-2.5 w-2.5" />
                          Đồng bộ lại bản sinh tự động
                        </button>
                      )}
                    </div>
                    <div className="flex items-center gap-2">
                      {acceptedFindings.length === 0 && usePendingFallback && (
                        <button
                          type="button"
                          onClick={() => {
                            setUsePendingFallback(false);
                            setPromptResult(null);
                            setEditablePrompt('');
                          }}
                          className="inline-flex items-center gap-1 rounded-md bg-[var(--bg-surface-2)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                        >
                          <RotateCcw className="h-3 w-3" />
                          Quay lại
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Live Editable Markdown Preview */}
                  <div className="relative rounded-xl bg-[var(--bg-code)] p-3">
                    {loadingPrompt ? (
                      <div className="flex items-center justify-center py-14 text-xs text-[var(--text-muted)]">
                        <Loader2 className="mr-2 h-4 w-4 animate-spin text-violet-700 dark:text-violet-300" />
                        Đang tạo Fix Prompt chuẩn hóa cho member dán vào Cursor / Claude Code...
                      </div>
                    ) : promptError ? (
                      <div className="flex flex-col items-center justify-center gap-2 py-10 text-center text-xs">
                        <p className="text-rose-700 dark:text-rose-300">{promptError}</p>
                        <button
                          type="button"
                          onClick={() => setPromptRetryTick((t) => t + 1)}
                          className="inline-flex items-center gap-1.5 rounded-lg bg-violet-500/15 px-3 py-1.5 text-xs font-semibold text-violet-700 hover:bg-violet-500/24 dark:text-violet-300"
                        >
                          <RotateCcw className="h-3.5 w-3.5" />
                          Thử lại
                        </button>
                      </div>
                    ) : (
                      <textarea
                        rows={16}
                        value={editablePrompt}
                        onChange={(e) => {
                          setEditablePrompt(e.target.value);
                          setPromptDirty(true);
                        }}
                        aria-label="Nội dung Fix Prompt Markdown"
                        placeholder="Chưa có nội dung Fix Prompt."
                        className="max-h-[420px] min-h-[260px] w-full resize-y bg-transparent font-mono text-[11.5px] leading-relaxed text-[var(--text-primary)] focus:outline-none"
                      />
                    )}
                  </div>
                </>
              )}
            </div>
          )}
        </div>

        {/* Isolated PR Workspace post-review cleanup footer */}
        {run.isolatedWorkspace && onDeleteIsolatedWorkspace && !publishResult?.success && (
          <div className="flex flex-wrap items-center justify-between gap-2 bg-[var(--bg-elevated)]/65 px-5 py-2.5 text-[11px]">
            <div className="min-w-0 flex-1 truncate text-[var(--text-muted)]">
              <span>Thư mục PR cô lập: </span>
              <span
                className="font-mono text-[var(--text-secondary)]"
                title={run.isolatedWorkspace.workspacePath}
              >
                {run.isolatedWorkspace.workspacePath}
              </span>
            </div>
            {confirmDeleteFooter ? (
              <div className="flex shrink-0 items-center gap-1.5">
                <button
                  type="button"
                  disabled={deletingWorkspace}
                  onClick={() => setConfirmDeleteFooter(false)}
                  className="rounded-lg bg-[var(--bg-surface-2)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-secondary)] transition-colors hover:text-[var(--text-primary)]"
                >
                  Hủy
                </button>
                <button
                  type="button"
                  disabled={deletingWorkspace}
                  onClick={async () => {
                    const wsId = run.isolatedWorkspace?.id;
                    if (!wsId) return;
                    setDeletingWorkspace(true);
                    try {
                      await onDeleteIsolatedWorkspace(wsId);
                      onClose();
                    } finally {
                      setDeletingWorkspace(false);
                    }
                  }}
                  className="inline-flex items-center gap-1 rounded-lg bg-rose-600 px-2.5 py-1 text-[11px] font-semibold text-white transition-colors hover:bg-rose-500 disabled:opacity-50"
                >
                  {deletingWorkspace ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <Trash2 className="h-3 w-3" />
                  )}
                  <span>Xác nhận xóa thư mục PR</span>
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setConfirmDeleteFooter(true)}
                className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-rose-500/14 px-2.5 py-1 text-[11px] font-semibold text-rose-700 transition-colors hover:bg-rose-500/24 dark:text-rose-300"
              >
                <Trash2 className="h-3 w-3" />
                <span>Xóa thư mục PR sau review</span>
              </button>
            )}
          </div>
        )}
    </MotionModal>
  );
};
