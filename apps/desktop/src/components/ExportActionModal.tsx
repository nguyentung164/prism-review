import React, { useEffect, useMemo, useState } from 'react';
import {
  Check,
  CheckCircle2,
  Copy,
  ExternalLink,
  GitPullRequest,
  Loader2,
  Send,
  Sparkles,
  X
} from 'lucide-react';
import type {
  FixPromptResult,
  GitHubPublishResult,
  ReviewRun
} from '@prism/shared';
import { apiClient, openExternalUrl } from '../api/client';

interface ExportActionModalProps {
  open: boolean;
  initialTab: 'github' | 'prompt';
  run: ReviewRun | null;
  onClose: () => void;
  onNotify: (kind: 'success' | 'error' | 'info', title: string, description?: string) => void;
}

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
  const [summaryBody, setSummaryBody] = useState('');
  const [publishing, setPublishing] = useState(false);
  const [publishResult, setPublishResult] = useState<GitHubPublishResult | null>(null);

  // Fix prompt state
  const [language, setLanguage] = useState<'vi' | 'en'>('vi');
  const [includeBlueprint, setIncludeBlueprint] = useState(true);
  const [loadingPrompt, setLoadingPrompt] = useState(false);
  const [promptResult, setPromptResult] = useState<FixPromptResult | null>(null);
  const [copied, setCopied] = useState(false);

  const acceptedFindings = useMemo(
    () => (run ? run.findings.filter((f) => f.decision === 'accepted') : []),
    [run]
  );

  useEffect(() => {
    if (!open || !run) return;
    setTab(initialTab);
    setPublishResult(null);
    setCopied(false);

    const dupCount = acceptedFindings.filter((f) => f.category === 'duplicate').length;
    const astCount = acceptedFindings.filter((f) => f.source === 'ast-100').length;
    const defaultSummary = `### PrismReview Summary (Điểm PR: ${run.summary.healthScore}/100)\n\n- Đã rà soát **${run.summary.totalFiles} files** (gom thành ${run.summary.logicalUnits} Angular units, lọc ${run.summary.noiseFilesCollapsed} file nhiễu).\n- Chốt **${acceptedFindings.length} nhận xét** cần xử lý (${dupCount} trùng lặp tài sản chung, ${astCount} lỗi cứng AST).`;
    setSummaryBody(defaultSummary);
  }, [open, initialTab, run, acceptedFindings]);

  // Auto-generate Fix Prompt preview when prompt tab opens or options change
  useEffect(() => {
    if (!open || !run || tab !== 'prompt') return;
    let cancelled = false;
    const generate = async () => {
      setLoadingPrompt(true);
      try {
        const res = await apiClient.generateFixPrompt(run.id, {
          findingIds:
            acceptedFindings.length > 0 ? acceptedFindings.map((f) => f.id) : undefined,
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
  }, [open, run, tab, language, includeBlueprint, acceptedFindings, onNotify]);

  if (!open || !run) return null;

  const handlePublish = async () => {
    setPublishing(true);
    setPublishResult(null);
    try {
      const res = await apiClient.publishGitHub(run.id, {
        mode: publishMode,
        summaryBody: summaryBody.trim() || undefined,
        findingIds: acceptedFindings.map((f) => f.id)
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
            <div className="flex h-8 w-8 items-center justify-center rounded-xl bg-violet-500/15 text-violet-400">
              <Send className="h-4 w-4" />
            </div>
            <div>
              <h2 className="text-sm font-semibold text-[var(--text-primary)]">
                Xuất kết quả Review
              </h2>
              <p className="text-[11px] text-[var(--text-muted)]">
                {acceptedFindings.length > 0
                  ? `${acceptedFindings.length} comment đã chốt sẽ được xuất`
                  : 'Chưa chốt comment riêng — Fix Prompt sẽ gom tất cả lỗi cần xử lý'}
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
            <GitPullRequest className="h-3.5 w-3.5 text-violet-400" />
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
            <Sparkles className="h-3.5 w-3.5 text-cyan-400" />
            Copy “Fix Prompt” cho Member
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-5">
          {tab === 'github' ? (
            <div className="flex flex-col gap-4">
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

              {/* Editable Summary Header */}
              <div>
                <div className="flex items-center justify-between">
                  <label className="text-xs font-semibold text-[var(--text-primary)]">
                    Nội dung tóm tắt PR Review (Markdown)
                  </label>
                  <span className="font-mono text-[11px] text-emerald-400 tabular-nums">
                    {acceptedFindings.length} inline comments đã chốt
                  </span>
                </div>
                <textarea
                  rows={5}
                  value={summaryBody}
                  onChange={(e) => setSummaryBody(e.target.value)}
                  className="mt-1.5 w-full rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-code)] p-3 font-mono text-xs text-[var(--text-primary)] focus:border-violet-500/60 focus:outline-none"
                />
              </div>

              {!run.pr.number && (
                <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 px-3.5 py-2.5 text-xs text-amber-300">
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
                      ? 'border-emerald-500/35 bg-emerald-500/10 text-emerald-300'
                      : 'border-rose-500/35 bg-rose-500/10 text-rose-300'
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
                          className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-emerald-500/40 bg-emerald-500/20 px-2.5 py-1 text-[11px] font-semibold text-emerald-200 hover:bg-emerald-500/30"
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
                  disabled={publishing || acceptedFindings.length === 0 || !run.pr.number}
                  onClick={() => void handlePublish()}
                  className="prism-btn-glow inline-flex items-center gap-1.5 rounded-xl px-4 py-2 text-xs font-semibold"
                >
                  {publishing ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Send className="h-3.5 w-3.5" />
                  )}
                  Đẩy {acceptedFindings.length} comment lên GitHub
                </button>
              </div>
            </div>
          ) : (
            <div className="flex flex-col gap-3.5">
              {/* Options Bar */}
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-2">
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

                  <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-[var(--text-secondary)]">
                    <input
                      type="checkbox"
                      checked={includeBlueprint}
                      onChange={(e) => setIncludeBlueprint(e.target.checked)}
                      className="rounded border-[var(--border-strong)] accent-violet-500"
                    />
                    <span>Đính kèm Repo DNA Blueprint</span>
                  </label>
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

              {/* Prompt Metadata Strip */}
              {promptResult && (
                <div className="flex items-center gap-3 text-[11px] text-[var(--text-muted)]">
                  <span>
                    Gom nhóm theo Trùng lặp / Cấu trúc / AST / Logic:{' '}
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
                    <Loader2 className="mr-2 h-4 w-4 animate-spin text-violet-400" />
                    Đang tạo Fix Prompt chuẩn hóa cho member dán vào Cursor / Claude Code...
                  </div>
                ) : (
                  <pre className="whitespace-pre-wrap font-mono text-[11.5px] leading-relaxed text-[var(--text-primary)]">
                    {promptResult?.markdown || 'Chưa có nội dung Fix Prompt.'}
                  </pre>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
