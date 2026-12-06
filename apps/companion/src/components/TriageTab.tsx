import React, { useMemo, useState } from 'react';
import {
  Check,
  ChevronDown,
  ChevronUp,
  Code2,
  Copy,
  Flag,
  Loader2,
  Send,
  X
} from 'lucide-react';
import type { FileSliceResponse, Finding, FindingDecision, ReviewRun } from '@prism/shared';
import type { CompanionApiClient } from '../api/companionClient';

type TriageFilter = 'all' | 'severe' | 'pending' | 'accepted' | 'duplicate';

interface TriageTabProps {
  run: ReviewRun | null;
  client: CompanionApiClient | null;
  onUpdateDecision: (findingId: string, decision: FindingDecision) => Promise<void>;
  onNotify: (kind: 'success' | 'error' | 'info', text: string) => void;
}

const SEVERITY_ORDER: Record<Finding['severity'], number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
  info: 4
};

export const TriageTab: React.FC<TriageTabProps> = ({
  run,
  client,
  onUpdateDecision,
  onNotify
}) => {
  const [filter, setFilter] = useState<TriageFilter>('severe');
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [slices, setSlices] = useState<Record<string, FileSliceResponse | 'loading' | 'error'>>({});
  const [updatingId, setUpdatingId] = useState<string | null>(null);
  const [exporting, setExporting] = useState<'prompt' | 'github' | null>(null);

  const visibleFindings = useMemo(() => {
    if (!run) return [];
    const base = run.findings.filter((f) => !f.shadow);
    const filtered = base.filter((f) => {
      if (filter === 'severe') return f.severity === 'critical' || f.severity === 'high';
      if (filter === 'pending') return f.decision === 'pending';
      if (filter === 'accepted') return f.decision === 'accepted';
      if (filter === 'duplicate') {
        return f.category === 'duplicate' || f.ruleId.includes('duplicate');
      }
      return true;
    });
    return [...filtered].sort((a, b) => {
      const sev = SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity];
      if (sev !== 0) return sev;
      return a.filePath.localeCompare(b.filePath);
    });
  }, [run, filter]);

  const acceptedCount = useMemo(
    () => (run ? run.findings.filter((f) => !f.shadow && f.decision === 'accepted').length : 0),
    [run]
  );

  if (!run) {
    return (
      <div className="px-4 py-12 text-center text-sm text-[var(--text-muted)]">
        Chọn một phiên Review ở tab <strong>Inbox</strong> để bắt đầu Triage lỗi.
      </div>
    );
  }

  const toggleCodePreview = async (finding: Finding) => {
    if (expandedId === finding.id) {
      setExpandedId(null);
      return;
    }
    setExpandedId(finding.id);
    if (slices[finding.id] || !client) return;

    setSlices((prev) => ({ ...prev, [finding.id]: 'loading' }));
    try {
      const slice = await client.getFileSlice(run.repoPath, finding.filePath, finding.line ?? 1, 7);
      setSlices((prev) => ({ ...prev, [finding.id]: slice }));
    } catch {
      setSlices((prev) => ({ ...prev, [finding.id]: 'error' }));
    }
  };

  const handleDecision = async (findingId: string, decision: FindingDecision) => {
    setUpdatingId(findingId);
    try {
      await onUpdateDecision(findingId, decision);
    } finally {
      setUpdatingId(null);
    }
  };

  const handleCopyFixPrompt = async () => {
    if (!client) return;
    setExporting('prompt');
    try {
      const res = await client.generateFixPrompt(run.id);
      await navigator.clipboard.writeText(res.markdown);
      onNotify('success', `Đã copy Fix Prompt (${res.findingCount} lỗi đã chọn).`);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Không thể tạo Fix Prompt');
    } finally {
      setExporting(null);
    }
  };

  const handlePublishGitHub = async () => {
    if (!client) return;
    setExporting('github');
    try {
      const res = await client.publishGitHubDraft(run.id);
      onNotify(
        'success',
        `Đã đẩy Draft Review lên GitHub (${res.postedComments} inline comments).`
      );
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Không thể đẩy Review lên GitHub');
    } finally {
      setExporting(null);
    }
  };

  const filterOptions: Array<{ id: TriageFilter; label: string }> = [
    { id: 'severe', label: 'Critical / High' },
    { id: 'pending', label: 'Chưa duyệt' },
    { id: 'accepted', label: `Đã chọn (${acceptedCount})` },
    { id: 'duplicate', label: 'Trùng DNA' },
    { id: 'all', label: `Tất cả (${run.findings.filter((f) => !f.shadow).length})` }
  ];

  return (
    <div className="mx-auto max-w-3xl space-y-3 px-4 py-4">
      {/* Export Action Strip */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl bg-[var(--bg-surface)] p-3 shadow-[var(--shadow-card)]">
        <div className="text-xs text-[var(--text-secondary)]">
          Đã chọn xuất:{' '}
          <span className="font-mono font-bold text-[var(--text-primary)]">{acceptedCount}</span>{' '}
          lỗi
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={acceptedCount === 0 || exporting !== null}
            onClick={() => void handleCopyFixPrompt()}
            className="inline-flex h-9 items-center gap-1.5 rounded-xl bg-[var(--bg-surface-2)] px-3 text-xs font-semibold text-[var(--text-primary)] disabled:opacity-45"
          >
            {exporting === 'prompt' ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Copy className="h-3.5 w-3.5" />
            )}
            <span>Copy Fix Prompt</span>
          </button>
          <button
            type="button"
            disabled={acceptedCount === 0 || exporting !== null}
            onClick={() => void handlePublishGitHub()}
            className="inline-flex h-9 items-center gap-1.5 rounded-xl bg-violet-600 px-3 text-xs font-semibold text-white disabled:opacity-45"
          >
            {exporting === 'github' ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Send className="h-3.5 w-3.5" />
            )}
            <span>Xuất GitHub</span>
          </button>
        </div>
      </div>

      {/* Horizontal Filter Chips */}
      <div className="flex gap-1.5 overflow-x-auto pb-1">
        {filterOptions.map((opt) => (
          <button
            key={opt.id}
            type="button"
            onClick={() => setFilter(opt.id)}
            className={`h-8 shrink-0 rounded-full px-3 text-xs font-semibold transition-colors ${
              filter === opt.id
                ? 'bg-violet-600 text-white'
                : 'bg-[var(--bg-surface)] text-[var(--text-secondary)]'
            }`}
          >
            {opt.label}
          </button>
        ))}
      </div>

      {/* Finding Cards */}
      {visibleFindings.length === 0 ? (
        <div className="rounded-2xl bg-[var(--bg-surface)]/80 px-5 py-10 text-center text-xs text-[var(--text-muted)] shadow-[var(--shadow-card)]">
          Không có finding nào trong bộ lọc này.
        </div>
      ) : (
        <div className="space-y-3">
          {visibleFindings.slice(0, 80).map((f) => {
            const isExpanded = expandedId === f.id;
            const slice = slices[f.id];
            const isBusy = updatingId === f.id;
            const sevCls =
              f.severity === 'critical'
                ? 'bg-rose-500/15 text-rose-700 dark:text-rose-300'
                : f.severity === 'high'
                  ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                  : 'bg-sky-500/15 text-sky-700 dark:text-sky-300';

            return (
              <div
                key={f.id}
                className="overflow-hidden rounded-2xl bg-[var(--bg-surface)] shadow-[var(--shadow-card)]"
              >
                <div className="space-y-2 p-3.5">
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span
                        className={`rounded-md px-1.5 py-0.5 font-mono text-[10px] font-bold uppercase ${sevCls}`}
                      >
                        {f.severity}
                      </span>
                      <span className="rounded-md bg-[var(--bg-surface-2)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                        {f.ruleId}
                      </span>
                    </div>
                    {f.decision !== 'pending' && (
                      <span
                        className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                          f.decision === 'accepted'
                            ? 'bg-emerald-500/16 text-emerald-700 dark:text-emerald-300'
                            : f.decision === 'dismissed'
                              ? 'bg-slate-500/16 text-slate-600 dark:text-slate-300'
                              : 'bg-amber-500/16 text-amber-700 dark:text-amber-300'
                        }`}
                      >
                        {f.decision === 'accepted'
                          ? 'Đã chọn'
                          : f.decision === 'dismissed'
                            ? 'Đã bỏ qua'
                            : 'Báo giả'}
                      </span>
                    )}
                  </div>

                  <div className="text-sm font-semibold leading-snug text-[var(--text-primary)]">
                    {f.title}
                  </div>
                  <p className="text-xs leading-relaxed text-[var(--text-secondary)]">
                    {f.message}
                  </p>

                  <button
                    type="button"
                    onClick={() => void toggleCodePreview(f)}
                    className="flex w-full items-center justify-between gap-2 rounded-xl bg-[var(--bg-elevated)] px-2.5 py-2 text-left font-mono text-[11px] text-[var(--text-secondary)]"
                  >
                    <span className="flex min-w-0 items-center gap-1.5">
                      <Code2 className="h-3.5 w-3.5 shrink-0 text-violet-500" />
                      <span className="truncate">
                        {f.filePath}
                        {f.line ? `:${f.line}` : ''}
                      </span>
                    </span>
                    {isExpanded ? (
                      <ChevronUp className="h-3.5 w-3.5 shrink-0" />
                    ) : (
                      <ChevronDown className="h-3.5 w-3.5 shrink-0" />
                    )}
                  </button>

                  {isExpanded && (
                    <div className="overflow-x-auto rounded-xl bg-[var(--bg-code)] p-2.5 font-mono text-[11px] text-[var(--text-primary)]">
                      {slice === 'loading' ? (
                        <div className="flex items-center gap-2 py-2 text-[var(--text-muted)]">
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          <span>Đang tải trích đoạn code…</span>
                        </div>
                      ) : slice === 'error' || !slice ? (
                        <div className="py-1 text-[var(--text-muted)]">
                          {f.codeSnippet || 'Không tải được trích đoạn file.'}
                        </div>
                      ) : (
                        <pre className="m-0 leading-relaxed">
                          {slice.lines.map((ln) => (
                            <div
                              key={ln.lineNumber}
                              className={`flex gap-2.5 px-1 ${
                                ln.lineNumber === f.line
                                  ? 'rounded bg-rose-500/18 text-rose-700 dark:text-rose-200'
                                  : ''
                              }`}
                            >
                              <span className="w-8 shrink-0 select-none text-right text-[var(--text-muted)]">
                                {ln.lineNumber}
                              </span>
                              <span className="whitespace-pre">{ln.content}</span>
                            </div>
                          ))}
                        </pre>
                      )}
                    </div>
                  )}

                  {/* 44px Thumb-Friendly Triage Buttons */}
                  <div className="grid grid-cols-3 gap-2 pt-1">
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => void handleDecision(f.id, 'accepted')}
                      className={`flex h-11 items-center justify-center gap-1 rounded-xl text-xs font-semibold transition-colors active:scale-[0.98] ${
                        f.decision === 'accepted'
                          ? 'bg-emerald-600 text-white'
                          : 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                      }`}
                    >
                      <Check className="h-3.5 w-3.5" />
                      <span>Chấp nhận</span>
                    </button>

                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => void handleDecision(f.id, 'dismissed')}
                      className={`flex h-11 items-center justify-center gap-1 rounded-xl text-xs font-semibold transition-colors active:scale-[0.98] ${
                        f.decision === 'dismissed'
                          ? 'bg-slate-600 text-white'
                          : 'bg-[var(--bg-surface-2)] text-[var(--text-secondary)]'
                      }`}
                    >
                      <X className="h-3.5 w-3.5" />
                      <span>Bỏ qua</span>
                    </button>

                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => void handleDecision(f.id, 'false-positive')}
                      className={`flex h-11 items-center justify-center gap-1 rounded-xl text-xs font-semibold transition-colors active:scale-[0.98] ${
                        f.decision === 'false-positive'
                          ? 'bg-amber-600 text-white'
                          : 'bg-amber-500/12 text-amber-700 dark:text-amber-300'
                      }`}
                    >
                      <Flag className="h-3.5 w-3.5" />
                      <span>Báo giả</span>
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
