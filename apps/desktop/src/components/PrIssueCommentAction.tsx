import { useId, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ExternalLink, ImagePlus, Loader2, MessageSquare, Send } from 'lucide-react';
import type { MergeReadinessGate, ReviewRun } from '@prism/shared';
import { apiClient, openExternalUrl } from '../api/client';
import { buildGitHubIssueComment, GITHUB_ISSUE_COMMENT_LIMIT } from '../utils/mergeIssueDetails';
import { MotionModal } from './motion/PrismMotion';

export function PrIssueCommentAction({ run, gate }: { run: ReviewRun; gate: MergeReadinessGate }) {
  const [draft, setDraft] = useState<{ checkId: string; body: string } | null>(null);
  const [receipt, setReceipt] = useState<{ url?: string } | null>(null);
  const [image, setImage] = useState<File | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const [error, setError] = useState('');
  const [sending, setSending] = useState(false);
  const inFlight = useRef(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const bodyId = useId();
  const scopeId = useId();
  const issues = gate.checks.filter((check) => !check.passed);
  const initialBody = useMemo(() => buildGitHubIssueComment(run, gate.checks), [run, gate.checks]);
  if (run.pr.source !== 'github-pr' || !run.pr.number || !initialBody) return null;

  const sent = Boolean(receipt);
  const reviewUrl = receipt?.url;
  const close = () => {
    if (inFlight.current) return;
    setDraft(null);
    setImage(null);
    trigger.current?.focus();
  };
  const send = async () => {
    const body = draft?.body.trim();
    if (!draft || !body || body.length > GITHUB_ISSUE_COMMENT_LIMIT || inFlight.current || sent) return;

    inFlight.current = true;
    setSending(true);
    setError('');
    try {
      const imageBase64 = image && await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result).split(',')[1]);
        reader.onerror = () => reject(new Error('Không đọc được ảnh đã chọn.'));
        reader.onabort = () => reject(new Error('Đọc ảnh đã bị hủy.'));
        reader.readAsDataURL(image);
      });
      // A review body can report errors even when their files are outside the diff.
      const result = await apiClient.publishGitHub(run.id, {
        mode: 'comment',
        summaryBody: body,
        findingIds: [],
        ...(imageBase64 ? { imageBase64 } : {})
      });
      if (!result.success) {
        setError(result.error || 'GitHub chưa nhận comment. Bạn có thể thử lại.');
        return;
      }
      setReceipt({ url: result.reviewUrl });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Không thể gửi comment lên GitHub.');
    } finally {
      inFlight.current = false;
      setSending(false);
    }
  };

  return (
    <>
      <button
        ref={trigger}
        type="button"
        onClick={() => {
          setDraft({ checkId: '', body: initialBody });
          setReceipt(null);
          setError('');
        }}
        className="inline-flex items-center gap-1.5 rounded-lg bg-violet-500/16 px-2.5 py-1.5 text-[11px] font-semibold text-violet-700 transition-colors hover:bg-violet-500/24 dark:text-violet-300"
      >
        <MessageSquare aria-hidden="true" className="h-3.5 w-3.5" />
        Gửi lỗi lên GitHub
      </button>

      {draft && createPortal(
        <MotionModal
          open
          ariaLabel={`Comment lỗi cho PR #${run.pr.number}`}
          zIndexClass="z-[85]"
          panelClassName="prism-modal flex max-h-[88vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl"
          onClose={close}
          disableDismiss={sending}
          onPanelKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.preventDefault();
              event.stopPropagation();
              close();
            }
            if (event.key === 'Tab') {
              const controls = event.currentTarget.querySelectorAll<HTMLElement>('button:not(:disabled), textarea:not(:disabled), select:not(:disabled)');
              const first = controls[0];
              const last = controls[controls.length - 1];
              if (event.shiftKey && event.target === first && last) {
                event.preventDefault();
                last.focus();
              } else if (!event.shiftKey && event.target === last && first) {
                event.preventDefault();
                first.focus();
              }
            }
          }}
        >
          <header className="border-b border-current/10 px-5 py-4">
            <h2 className="text-sm font-semibold text-[var(--text-primary)]">Comment lỗi cho PR #{run.pr.number}</h2>
            <p className="mt-1 truncate text-xs text-[var(--text-secondary)]">{run.pr.title}</p>
          </header>

          {sent ? (
            <div role="status" className="px-5 py-4 text-sm text-emerald-700 dark:text-emerald-300">
              Đã gửi comment lên GitHub.
            </div>
          ) : (
            <div className="min-h-0 space-y-2 overflow-auto px-5 py-4">
              {issues.length > 1 && (
                <div className="flex flex-wrap items-center gap-2">
                  <label htmlFor={scopeId} className="text-xs font-medium text-[var(--text-primary)]">Vấn đề cần gửi</label>
                  <select
                    id={scopeId}
                    value={draft.checkId}
                    disabled={sending}
                    onChange={(event) => {
                      const checkId = event.target.value;
                      const currentTemplate = draft.checkId
                        ? buildGitHubIssueComment(run, issues.filter(({ id }) => id === draft.checkId))
                        : initialBody;
                      if (draft.body !== currentTemplate && !window.confirm('Đổi vấn đề sẽ thay nội dung bạn vừa chỉnh. Tiếp tục?')) return;
                      setDraft({
                        checkId,
                        body: checkId ? buildGitHubIssueComment(run, issues.filter(({ id }) => id === checkId)) : initialBody
                      });
                    }}
                    className="rounded-lg bg-[var(--bg-surface-2)] px-2 py-1 text-xs text-[var(--text-primary)]"
                  >
                    <option value="">Tất cả vấn đề ({issues.length})</option>
                    {issues.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
                  </select>
                </div>
              )}
              <label htmlFor={bodyId} className="text-xs font-medium text-[var(--text-primary)]">Nội dung comment</label>
              <textarea
                autoFocus
                id={bodyId}
                rows={14}
                maxLength={GITHUB_ISSUE_COMMENT_LIMIT}
                disabled={sending}
                value={draft.body}
                onChange={(event) => setDraft({ ...draft, body: event.target.value })}
                className="block w-full resize-y rounded-xl bg-[var(--bg-code)] p-3 font-mono text-[11px] leading-relaxed text-[var(--text-primary)] focus-visible:outline-2 focus-visible:outline-violet-500"
              />
              <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--text-secondary)]">
                <input
                  ref={fileInput}
                  type="file"
                  aria-label="Ảnh đính kèm"
                  accept="image/png,image/jpeg,image/gif,image/webp"
                  className="hidden"
                  disabled={sending}
                  onChange={(event) => {
                    const file = event.target.files?.[0];
                    event.target.value = '';
                    if (!file) return;
                    if (!/\.(?:png|jpe?g|gif|webp)$/i.test(file.name) || !file.size || file.size > 5 * 1024 * 1024) {
                      setError('Chọn ảnh PNG, JPG, GIF hoặc WebP tối đa 5 MB.');
                      return;
                    }
                    setImage(file);
                    setError('');
                  }}
                />
                <button
                  type="button"
                  disabled={sending}
                  onClick={() => fileInput.current?.click()}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--bg-surface-2)] px-2.5 py-1.5 hover:text-[var(--text-primary)] disabled:opacity-50"
                >
                  <ImagePlus aria-hidden="true" className="h-3.5 w-3.5" />
                  {image ? 'Đổi ảnh' : 'Đính kèm ảnh'}
                </button>
                {image && (
                  <>
                    <span className="max-w-full truncate" title={image.name}>{image.name}</span>
                    <button type="button" disabled={sending} onClick={() => { setImage(null); setError(''); }} className="underline disabled:opacity-50">Bỏ ảnh</button>
                  </>
                )}
              </div>
              {error && <p role="alert" className="break-words text-xs text-rose-700 dark:text-rose-300">{error}</p>}
            </div>
          )}

          <footer className="flex flex-wrap justify-end gap-2 border-t border-current/10 px-5 py-3">
            <button
              type="button"
              disabled={sending}
              onClick={close}
              className="rounded-lg bg-[var(--bg-surface-2)] px-3 py-1.5 text-xs font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] disabled:opacity-50"
            >
              {sent ? 'Đóng' : 'Hủy'}
            </button>
            {sent ? (
              reviewUrl && (
                <button
                  type="button"
                  onClick={() => void openExternalUrl(reviewUrl)}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-violet-500/16 px-3 py-1.5 text-xs font-semibold text-violet-700 dark:text-violet-300"
                >
                  Xem trên GitHub <ExternalLink aria-hidden="true" className="h-3 w-3" />
                </button>
              )
            ) : (
              <button
                type="button"
                disabled={sending || !draft.body.trim()}
                onClick={() => void send()}
                className="inline-flex items-center gap-1.5 rounded-lg bg-violet-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-violet-500 disabled:opacity-50"
              >
                {sending ? <Loader2 aria-hidden="true" className="h-3.5 w-3.5 animate-spin" /> : <Send aria-hidden="true" className="h-3.5 w-3.5" />}
                {sending ? 'Đang gửi…' : 'Gửi comment'}
              </button>
            )}
          </footer>
        </MotionModal>,
        document.body
      )}
    </>
  );
}
