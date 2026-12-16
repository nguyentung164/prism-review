import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  ArrowRight,
  Check,
  CheckCircle2,
  Circle,
  Copy,
  FileCode2,
  GitBranch,
  Loader2,
  MinusCircle,
  Play,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  Trash2,
  Wrench,
  X,
  XCircle,
} from 'lucide-react';
import type {
  ApplyHealerPatchResponse,
  Finding,
  HealerStepKind,
  HealerStepTrace,
  PrHealerRequest,
  PrHealerSession,
  ReviewRun,
} from '@prism/shared';
import { fileBasename, parseInlineMarkdown, SEVERITY_META } from '../utils/format';
import { AiBadge } from './AiBadge';

export interface PrHealerModalProps {
  isOpen: boolean;
  run: ReviewRun;
  session: PrHealerSession | null;
  running: boolean;
  applying: boolean;
  error?: string | null;
  appliedBackup?: ApplyHealerPatchResponse | null;
  onClose: () => void;
  onStartHealing: (req: PrHealerRequest) => Promise<void> | void;
  onApplyPatch: (sessionId: string) => Promise<void> | void;
  onUndoPatch: (backupId: string) => Promise<void> | void;
  onDiscardSession: (sessionId: string) => Promise<void> | void;
}

const DETERMINISTIC_RULE_IDS = new Set([
  'ng-missing-onpush',
  'ts-console-log',
  'ts-explicit-any-or-ignore',
]);

const DEFAULT_STEPS: HealerStepTrace[] = [
  {
    kind: 'create-worktree',
    label: 'Tạo Git Worktree cô lập',
    status: 'pending',
    durationMs: 0,
    detail: 'Tạo nhánh tạm trong os.tmpdir(), giữ nguyên nhánh chính',
  },
  {
    kind: 'apply-fixes',
    label: 'Áp dụng bản vá',
    status: 'pending',
    durationMs: 0,
    detail: 'Chạy deterministic AST patch và AI CLI nếu cần',
  },
  {
    kind: 'compiler-check',
    label: 'Kiểm tra tsc',
    status: 'pending',
    durationMs: 0,
    detail: 'So sánh lỗi tsc --noEmit trước và sau khi sửa',
  },
  {
    kind: 'playwright-verify',
    label: 'Xác minh Playwright',
    status: 'pending',
    durationMs: 0,
    detail: 'Kiểm tra runtime trong Playwright E2E Sandbox',
  },
  {
    kind: 'generate-patch',
    label: 'Sinh Diff tổng',
    status: 'pending',
    durationMs: 0,
    detail: 'Xuất Git unified diff theo từng file',
  },
  {
    kind: 'cleanup-worktree',
    label: 'Dọn dẹp Worktree',
    status: 'pending',
    durationMs: 0,
    detail: 'Gỡ sạch worktree tạm sau khi hoàn tất',
  },
];

const STEP_SHORT_LABELS: Record<HealerStepKind, string> = {
  'create-worktree': 'Tạo Git Worktree cô lập',
  'apply-fixes': 'Áp dụng bản vá',
  'compiler-check': 'Kiểm tra tsc',
  'playwright-verify': 'Xác minh Playwright',
  'generate-patch': 'Sinh Diff tổng',
  'cleanup-worktree': 'Dọn dẹp Worktree',
};

type ProviderOption = NonNullable<PrHealerRequest['provider']>;

const PROVIDER_OPTIONS: Array<{ value: ProviderOption; label: string; hint: string }> = [
  {
    value: 'auto',
    label: 'Tự động (AST + AI)',
    hint: 'Ưu tiên deterministic ($0), tự dùng Claude/Codex CLI cho phần còn lại',
  },
  {
    value: 'deterministic-only',
    label: 'Chỉ deterministic (0 AI · $0)',
    hint: '100% cục bộ không tốn token AI (OnPush, console.log, any, suggestion)',
  },
  {
    value: 'claude-cli',
    label: 'Claude CLI (AI)',
    hint: 'Deterministic + Claude Code CLI trong worktree',
  },
  {
    value: 'codex-cli',
    label: 'Codex CLI (AI)',
    hint: 'Deterministic + OpenAI Codex CLI trong worktree',
  },
];

function renderInlineTitle(text: string): React.ReactNode {
  const segments = parseInlineMarkdown(text);
  return segments.map((seg, idx) => {
    if (seg.type === 'code') {
      return (
        <code
          key={idx}
          className="rounded bg-[var(--bg-surface-2)] px-1 py-px font-mono text-[10px] font-medium text-[var(--text-primary)]"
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

function isAutoFixableFinding(f: Finding): boolean {
  if (f.githubSuggestion !== undefined) return true;
  if (DETERMINISTIC_RULE_IDS.has(f.ruleId)) return true;
  if (typeof f.suggestion === 'string' && /`{3,}[\s\S]+?`{3,}/.test(f.suggestion)) return true;
  return false;
}

function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '—';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function renderStatusBadge(status: PrHealerSession['status']): {
  label: string;
  className: string;
} {
  switch (status) {
    case 'running':
      return {
        label: 'Đang chạy trong Worktree',
        className: 'bg-violet-500/15 text-violet-700 dark:text-violet-300',
      };
    case 'verified-ready':
      return {
        label: 'Đã xác minh · Sẵn sàng áp dụng',
        className: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300',
      };
    case 'partial':
      return {
        label: 'Hoàn tất một phần',
        className: 'bg-amber-500/15 text-amber-800 dark:text-amber-300',
      };
    case 'applied':
      return {
        label: 'Đã áp dụng vào nhánh',
        className: 'bg-sky-500/15 text-sky-700 dark:text-sky-300',
      };
    case 'discarded':
      return {
        label: 'Đã hủy bản vá',
        className: 'bg-slate-500/15 text-slate-700 dark:text-slate-300',
      };
    case 'failed':
      return {
        label: 'Không tạo được bản vá',
        className: 'bg-rose-500/15 text-rose-700 dark:text-rose-300',
      };
  }
}

export const PrHealerModal: React.FC<PrHealerModalProps> = ({
  isOpen,
  run,
  session,
  running,
  applying,
  error,
  appliedBackup,
  onClose,
  onStartHealing,
  onApplyPatch,
  onUndoPatch,
  onDiscardSession,
}) => {
  const candidateFindings = useMemo(() => {
    const severityOrder = { critical: 0, high: 1, medium: 2, low: 3, info: 4 };
    return run.findings
      .filter(
        (f) => f.shadow !== true && f.decision !== 'dismissed' && f.decision !== 'false-positive',
      )
      .sort((a, b) => {
        const accDiff = Number(b.decision === 'accepted') - Number(a.decision === 'accepted');
        if (accDiff !== 0) return accDiff;
        const fixDiff = Number(isAutoFixableFinding(b)) - Number(isAutoFixableFinding(a));
        if (fixDiff !== 0) return fixDiff;
        const sevDiff = severityOrder[a.severity] - severityOrder[b.severity];
        if (sevDiff !== 0) return sevDiff;
        return a.filePath.localeCompare(b.filePath) || a.line - b.line;
      });
  }, [run.findings]);

  const brokenExternalCallerCount = useMemo(() => {
    let count = 0;
    for (const unit of run.units) {
      for (const caller of unit.blastRadius) {
        if (!caller.inPr && caller.compilerBroken) count += 1;
      }
    }
    return count;
  }, [run.units]);

  const defaultSelectedIds = useMemo(() => {
    const accepted = candidateFindings.filter((f) => f.decision === 'accepted');
    const autoFixable = candidateFindings.filter((f) => isAutoFixableFinding(f));
    const combined: string[] = [];
    const seen = new Set<string>();
    for (const f of [...accepted, ...autoFixable]) {
      if (seen.has(f.id)) continue;
      seen.add(f.id);
      combined.push(f.id);
      if (combined.length >= 20) break;
    }
    return combined;
  }, [candidateFindings]);

  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set(defaultSelectedIds));
  const [includeBrokenExternalCallers, setIncludeBrokenExternalCallers] = useState<boolean>(
    () => brokenExternalCallerCount > 0,
  );
  const [runCompilerCheck, setRunCompilerCheck] = useState<boolean>(true);
  const [runPlaywrightVerify, setRunPlaywrightVerify] = useState<boolean>(false);
  const [devServerUrl, setDevServerUrl] = useState<string>('');
  const [provider, setProvider] = useState<ProviderOption>('auto');
  const [activePatchKey, setActivePatchKey] = useState<string>('');
  const [copiedPatch, setCopiedPatch] = useState<boolean>(false);
  const lastInitRunIdRef = useRef<string | null>(null);

  // Sync defaults when modal opens for a new run
  useEffect(() => {
    if (!isOpen) return;
    if (lastInitRunIdRef.current !== run.id) {
      lastInitRunIdRef.current = run.id;
      setSelectedIds(new Set(defaultSelectedIds));
      setIncludeBrokenExternalCallers(brokenExternalCallerCount > 0);
      setCopiedPatch(false);
    }
  }, [isOpen, run.id, defaultSelectedIds, brokenExternalCallerCount]);

  // Keep active file patch tab synchronized with latest session patches
  useEffect(() => {
    if (!session || session.filePatches.length === 0) {
      setActivePatchKey('');
      return;
    }
    setActivePatchKey((prev) => {
      if (prev === '__combined__') return prev;
      if (prev && session.filePatches.some((fp) => fp.filePath === prev)) return prev;
      return session.filePatches[0].filePath;
    });
  }, [session]);

  // Layered Escape handling (capture phase + preventDefault so outer listeners don't race)
  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [isOpen, onClose]);

  const toggleFinding = useCallback((findingId: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(findingId)) next.delete(findingId);
      else if (next.size < 20) next.add(findingId);
      return next;
    });
  }, []);

  const selectAllCandidates = useCallback(() => {
    setSelectedIds(new Set(candidateFindings.slice(0, 20).map((f) => f.id)));
  }, [candidateFindings]);

  const selectAutoFixOnly = useCallback(() => {
    setSelectedIds(
      new Set(candidateFindings.filter((f) => isAutoFixableFinding(f)).slice(0, 20).map((f) => f.id)),
    );
  }, [candidateFindings]);

  const clearSelection = useCallback(() => {
    setSelectedIds(new Set());
  }, []);

  const handleStart = useCallback(() => {
    const req: PrHealerRequest = {
      findingIds: Array.from(selectedIds),
      includeBrokenExternalCallers,
      provider,
      runCompilerCheck,
      runPlaywrightVerify,
      ...(runPlaywrightVerify && devServerUrl.trim() ? { devServerUrl: devServerUrl.trim() } : {}),
    };
    void onStartHealing(req);
  }, [
    selectedIds,
    includeBrokenExternalCallers,
    provider,
    runCompilerCheck,
    runPlaywrightVerify,
    devServerUrl,
    onStartHealing,
  ]);

  const handleCopyPatch = useCallback(async () => {
    const patchText = session?.combinedPatch;
    if (!patchText) return;
    let ok = false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(patchText);
        ok = true;
      }
    } catch {
      // Fallback below
    }
    if (!ok) {
      try {
        const ta = document.createElement('textarea');
        ta.value = patchText;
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
      setCopiedPatch(true);
      window.setTimeout(() => setCopiedPatch(false), 2200);
    }
  }, [session?.combinedPatch]);

  const displayedSteps = useMemo(() => {
    if (session?.steps && session.steps.length > 0) {
      return session.steps;
    }
    return DEFAULT_STEPS;
  }, [session?.steps]);

  const activeDiffText = useMemo(() => {
    if (!session || session.filePatches.length === 0) return '';
    if (activePatchKey === '__combined__') return session.combinedPatch;
    const found = session.filePatches.find((fp) => fp.filePath === activePatchKey);
    return found?.unifiedDiff ?? session.filePatches[0]?.unifiedDiff ?? '';
  }, [session, activePatchKey]);

  const activeDiffLines = useMemo(() => {
    if (!activeDiffText) return [];
    return activeDiffText.replace(/\r\n/g, '\n').split('\n');
  }, [activeDiffText]);

  const compilerRegressed = Boolean(
    session?.compilerBefore &&
      session?.compilerAfter &&
      (session.compilerAfter.totalErrors > session.compilerBefore.totalErrors ||
        (session.compilerAfter.brokenExternalCallers ?? 0) >
          (session.compilerBefore.brokenExternalCallers ?? 0))
  );

  const hasApplicablePatch = Boolean(
    session &&
      !running &&
      !applying &&
      session.filePatches.length > 0 &&
      (session.status === 'verified-ready' || session.status === 'partial'),
  );

  const canApply = hasApplicablePatch && !compilerRegressed;

  const canDiscard = Boolean(
    session &&
      !running &&
      !applying &&
      session.status !== 'applied' &&
      session.status !== 'discarded',
  );

  const canUndo = Boolean(appliedBackup && appliedBackup.canUndo && !running && !applying);

  if (!isOpen) return null;

  const statusBadge = session ? renderStatusBadge(session.status) : null;
  const effectiveError = error || session?.error || null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="pr-healer-modal-title"
        className="prism-modal animate-fade-slide-up flex h-[88vh] max-h-[860px] w-full max-w-6xl flex-col overflow-hidden rounded-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between gap-3 bg-[var(--bg-elevated)]/80 px-5 py-3.5">
          <div className="flex min-w-0 items-center gap-3">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-violet-500/20 to-cyan-500/20 text-violet-700 dark:text-violet-300">
              <Wrench className="h-4.5 w-4.5" />
            </div>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h2
                  id="pr-healer-modal-title"
                  className="truncate text-sm font-semibold text-[var(--text-primary)]"
                >
                  Tự chữa lành PR (Worktree Healer)
                </h2>
                <AiBadge
                  size="sm"
                  variant={provider === 'deterministic-only' ? 'local' : 'ai'}
                  label={provider === 'deterministic-only' ? '0 AI · Cục bộ' : 'AI'}
                />
                {statusBadge && (
                  <span
                    className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-semibold ${statusBadge.className}`}
                  >
                    {session?.status === 'running' && <Loader2 className="h-3 w-3 animate-spin" />}
                    {statusBadge.label}
                  </span>
                )}
                {session?.worktreeCleaned && (
                  <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/12 px-2 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-300">
                    <ShieldCheck className="h-3 w-3" />
                    Worktree đã dọn sạch
                  </span>
                )}
              </div>
              <p className="truncate text-[11px] text-[var(--text-muted)]">
                Vòng lặp Tự Sửa → Re-tsc → Re-Playwright trong Git Worktree cô lập · Nhánh{' '}
                {(() => {
                  const rawRef = session?.branchBaseRef || run.pr.headRef || 'HEAD';
                  const shortRef = /^[0-9a-f]{40}$/i.test(rawRef) ? rawRef.slice(0, 7) : rawRef;
                  return (
                    <span className="font-mono text-[var(--text-secondary)]" title={rawRef}>
                      {shortRef}
                    </span>
                  );
                })()}{' '}
                luôn nguyên vẹn cho đến khi bạn bấm Áp dụng
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            title="Đóng (ESC)"
            aria-label="Đóng Tự chữa lành PR (Worktree Healer)"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Main Content Grid */}
        <div className="grid min-h-0 flex-1 grid-cols-1 overflow-hidden lg:grid-cols-[360px_1fr]">
          {/* Left Panel: Configuration & Candidate Findings */}
          <div className="flex min-h-0 flex-col bg-[var(--bg-elevated)]/45 p-4">
            <div className="flex items-center justify-between gap-2 pb-2">
              <div>
                <div className="text-xs font-semibold text-[var(--text-primary)]">
                  Vấn đề mục tiêu ({selectedIds.size}/{Math.min(candidateFindings.length, 20)})
                </div>
                <div className="text-[10px] text-[var(--text-muted)]">
                  Tối đa 20 finding mỗi phiên chữa lành
                </div>
              </div>
              <div className="flex items-center gap-1 text-[10px]">
                <button
                  type="button"
                  onClick={selectAutoFixOnly}
                  disabled={running}
                  className="rounded-md bg-[var(--bg-surface-2)] px-2 py-1 font-medium text-[var(--text-secondary)] transition-colors hover:text-[var(--text-primary)] disabled:opacity-50"
                >
                  Auto-fix
                </button>
                <button
                  type="button"
                  onClick={selectAllCandidates}
                  disabled={running}
                  className="rounded-md bg-[var(--bg-surface-2)] px-2 py-1 font-medium text-[var(--text-secondary)] transition-colors hover:text-[var(--text-primary)] disabled:opacity-50"
                >
                  Tất cả
                </button>
                <button
                  type="button"
                  onClick={clearSelection}
                  disabled={running}
                  className="rounded-md px-1.5 py-1 font-medium text-[var(--text-muted)] transition-colors hover:text-[var(--text-primary)] disabled:opacity-50"
                >
                  Bỏ
                </button>
              </div>
            </div>

            {/* Findings checklist */}
            <div className="min-h-0 flex-1 space-y-1.5 overflow-y-auto pr-1">
              {candidateFindings.length === 0 ? (
                <div className="rounded-xl bg-[var(--bg-surface)] p-4 text-center text-xs text-[var(--text-muted)]">
                  Chưa có finding khả dụng nào trong lần quét này.
                </div>
              ) : (
                candidateFindings.map((finding) => {
                  const checked = selectedIds.has(finding.id);
                  const autoFix = isAutoFixableFinding(finding);
                  const sevMeta = SEVERITY_META[finding.severity];
                  const isResolved = session?.resolvedFindingIds.includes(finding.id);
                  const isRemaining = session?.remainingFindingIds.includes(finding.id);

                  return (
                    <label
                      key={finding.id}
                      className={`flex cursor-pointer items-start gap-2.5 rounded-xl p-2.5 transition-colors ${
                        checked
                          ? 'bg-[var(--bg-active)]'
                          : 'bg-[var(--bg-surface)] hover:bg-[var(--bg-hover)]'
                      }`}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={running}
                        onChange={() => toggleFinding(finding.id)}
                        className="mt-0.5 h-3.5 w-3.5 shrink-0 accent-violet-600"
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span
                            className={`rounded px-1.5 py-0.5 text-[9px] font-semibold uppercase ${sevMeta.badgeClass}`}
                          >
                            {sevMeta.label}
                          </span>
                          {finding.decision === 'accepted' && (
                            <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 text-[9px] font-semibold text-emerald-700 dark:text-emerald-300">
                              Chấp nhận
                            </span>
                          )}
                          {autoFix && (
                            <span className="rounded bg-violet-500/15 px-1.5 py-0.5 text-[9px] font-semibold text-violet-700 dark:text-violet-300">
                              Auto-fix
                            </span>
                          )}
                          {isResolved && (
                            <span className="inline-flex items-center gap-0.5 rounded bg-emerald-500/20 px-1.5 py-0.5 text-[9px] font-semibold text-emerald-700 dark:text-emerald-300">
                              <Check className="h-2.5 w-2.5" /> Đã vá
                            </span>
                          )}
                          {isRemaining && (
                            <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[9px] font-semibold text-amber-800 dark:text-amber-300">
                              Còn lại
                            </span>
                          )}
                        </div>
                        <div className="mt-1 line-clamp-2 text-[11px] font-medium leading-snug text-[var(--text-primary)]">
                          {renderInlineTitle(finding.title)}
                        </div>
                        <div className="mt-0.5 truncate font-mono text-[10px] text-[var(--text-muted)]">
                          {fileBasename(finding.filePath)}:{finding.line} · {finding.ruleId}
                        </div>
                      </div>
                    </label>
                  );
                })
              )}
            </div>

            {/* Controls & Options */}
            <div className="mt-3 space-y-2.5 rounded-xl bg-[var(--bg-surface)] p-3">
              <div className="space-y-2">
                <label className="flex cursor-pointer items-center justify-between gap-2 text-xs text-[var(--text-primary)]">
                  <span className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={includeBrokenExternalCallers}
                      disabled={running}
                      onChange={(e) => setIncludeBrokenExternalCallers(e.target.checked)}
                      className="h-3.5 w-3.5 accent-violet-600"
                    />
                    <span>Bao gồm sửa caller ngoài PR vỡ tsc</span>
                  </span>
                  {brokenExternalCallerCount > 0 && (
                    <span className="rounded-full bg-rose-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-rose-700 dark:text-rose-300">
                      {brokenExternalCallerCount}
                    </span>
                  )}
                </label>

                <label className="flex cursor-pointer items-center gap-2 text-xs text-[var(--text-primary)]">
                  <input
                    type="checkbox"
                    checked={runCompilerCheck}
                    disabled={running}
                    onChange={(e) => setRunCompilerCheck(e.target.checked)}
                    className="h-3.5 w-3.5 accent-violet-600"
                  />
                  <span>Tự chạy lại tsc --noEmit xác minh</span>
                </label>

                <label className="flex cursor-pointer items-center gap-2 text-xs text-[var(--text-primary)]">
                  <input
                    type="checkbox"
                    checked={runPlaywrightVerify}
                    disabled={running}
                    onChange={(e) => setRunPlaywrightVerify(e.target.checked)}
                    className="h-3.5 w-3.5 accent-violet-600"
                  />
                  <span>Chạy Playwright E2E Sandbox</span>
                </label>

                {runPlaywrightVerify && (
                  <input
                    type="text"
                    value={devServerUrl}
                    disabled={running}
                    onChange={(e) => setDevServerUrl(e.target.value)}
                    placeholder="Dev server URL (tùy chọn, vd: http://localhost:4200)"
                    className="w-full rounded-lg bg-[var(--bg-elevated)] px-2.5 py-1.5 font-mono text-[11px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none focus:ring-2 focus:ring-violet-500/50"
                  />
                )}
              </div>

              <div>
                <label
                  htmlFor="pr-healer-provider"
                  className="mb-1 block text-[10px] font-semibold uppercase tracking-wide text-[var(--text-muted)]"
                >
                  Bộ động cơ vá lỗi
                </label>
                <select
                  id="pr-healer-provider"
                  value={provider}
                  disabled={running}
                  onChange={(e) => setProvider(e.target.value as ProviderOption)}
                  className="w-full rounded-lg bg-[var(--bg-elevated)] px-2.5 py-1.5 text-xs font-medium text-[var(--text-primary)] focus:outline-none focus:ring-2 focus:ring-violet-500/50"
                >
                  {PROVIDER_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
                <p className="mt-1 text-[10px] text-[var(--text-muted)]">
                  {PROVIDER_OPTIONS.find((o) => o.value === provider)?.hint}
                </p>
              </div>

              <button
                type="button"
                onClick={handleStart}
                disabled={
                  running ||
                  applying ||
                  (selectedIds.size === 0 && !includeBrokenExternalCallers)
                }
                title="Tự Sửa & Kiểm Chứng trong Worktree cô lập"
                className="prism-btn-glow flex w-full items-center justify-center gap-2 whitespace-nowrap rounded-xl px-3.5 py-2.5 text-xs font-semibold"
              >
                {running ? (
                  <>
                    <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
                    Đang sửa &amp; kiểm chứng...
                  </>
                ) : (
                  <>
                    <Play className="h-3.5 w-3.5 shrink-0" />
                    <span>Tự Sửa &amp; Kiểm Chứng</span>
                    <span className="rounded-full bg-white/20 px-1.5 py-0 font-mono text-[9.5px] font-bold">
                      {provider === 'deterministic-only' ? '0 AI' : 'AI'}
                    </span>
                  </>
                )}
              </button>
            </div>
          </div>

          {/* Right Panel: Live 6-Step Pipeline, Scoreboard & Unified Diff Viewer */}
          <div className="flex min-h-0 flex-col gap-3 overflow-y-auto p-4">
            {effectiveError && (
              <div className="flex items-start gap-2.5 rounded-xl bg-rose-500/12 px-3.5 py-2.5 text-xs text-rose-800 dark:text-rose-200">
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-600 dark:text-rose-400" />
                <div className="min-w-0 flex-1">
                  <div className="font-semibold">Lỗi trong quá trình chạy PR Healer</div>
                  <div className="mt-0.5 text-[11px] opacity-90">{effectiveError}</div>
                </div>
              </div>
            )}

            {/* 6-Step Pipeline Stepper */}
            <div className="rounded-xl bg-[var(--bg-surface)] p-3.5">
              <div className="mb-2.5 flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
                  <Sparkles className="h-3.5 w-3.5 text-violet-600 dark:text-violet-400" />
                  Pipeline 6 bước trong Git Worktree cô lập
                </div>
                {session && (
                  <span className="font-mono text-[11px] tabular-nums text-[var(--text-muted)]">
                    Tổng thời gian: {formatDuration(session.durationMs)}
                  </span>
                )}
              </div>

              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 xl:grid-cols-3">
                {displayedSteps.map((step, index) => {
                  const isRunning = step.status === 'running';
                  const isPassed = step.status === 'passed';
                  const isFailed = step.status === 'failed';
                  const isSkipped = step.status === 'skipped';

                  return (
                    <div
                      key={step.kind}
                      className={`rounded-lg p-2.5 transition-colors ${
                        isRunning
                          ? 'bg-violet-500/14'
                          : isPassed
                            ? 'bg-emerald-500/10'
                            : isFailed
                              ? 'bg-rose-500/12'
                              : 'bg-[var(--bg-elevated)]/70'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-1.5">
                        <div className="flex min-w-0 items-center gap-1.5">
                          {isRunning ? (
                            <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-violet-600 dark:text-violet-400" />
                          ) : isPassed ? (
                            <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
                          ) : isFailed ? (
                            <XCircle className="h-3.5 w-3.5 shrink-0 text-rose-600 dark:text-rose-400" />
                          ) : isSkipped ? (
                            <MinusCircle className="h-3.5 w-3.5 shrink-0 text-slate-500 dark:text-slate-400" />
                          ) : (
                            <Circle className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]/60" />
                          )}
                          <span className="truncate text-[11px] font-semibold text-[var(--text-primary)]">
                            {index + 1}. {STEP_SHORT_LABELS[step.kind] || step.label}
                          </span>
                        </div>
                        <span className="shrink-0 font-mono text-[10px] tabular-nums text-[var(--text-muted)]">
                          {formatDuration(step.durationMs)}
                        </span>
                      </div>
                      <p
                        className="mt-1 line-clamp-2 text-[10px] leading-relaxed text-[var(--text-secondary)]"
                        title={step.detail}
                      >
                        {step.detail}
                      </p>
                    </div>
                  );
                })}
              </div>
            </div>

            {/* Before <-> After Compiler & Verification Scoreboard */}
            {session && (
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                {/* Compiler Errors */}
                <div className="rounded-xl bg-[var(--bg-surface)] p-3">
                  <div className="text-[10px] font-semibold uppercase tracking-wide text-[var(--text-muted)]">
                    Lỗi biên dịch (tsc)
                  </div>
                  {session.compilerBefore && session.compilerAfter ? (
                    <div className="mt-1.5 flex items-center gap-2">
                      <span className="font-mono text-lg font-bold tabular-nums text-[var(--text-secondary)]">
                        {session.compilerBefore.totalErrors}
                      </span>
                      <ArrowRight className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                      <span
                        className={`font-mono text-lg font-bold tabular-nums ${
                          session.compilerAfter.totalErrors > session.compilerBefore.totalErrors
                            ? 'text-rose-700 dark:text-rose-400'
                            : 'text-emerald-700 dark:text-emerald-400'
                        }`}
                      >
                        {session.compilerAfter.totalErrors}
                      </span>
                      <span className="ml-auto text-[10px] text-[var(--text-muted)]">
                        {session.compilerAfter.totalErrors <= session.compilerBefore.totalErrors
                          ? 'An toàn'
                          : 'Tăng lỗi'}
                      </span>
                    </div>
                  ) : (
                    <div className="mt-1.5 text-xs text-[var(--text-muted)]">
                      Không chạy hoặc không có tsconfig
                    </div>
                  )}
                </div>

                {/* Broken External Callers */}
                <div className="rounded-xl bg-[var(--bg-surface)] p-3">
                  <div className="text-[10px] font-semibold uppercase tracking-wide text-[var(--text-muted)]">
                    Caller ngoài PR bị vỡ
                  </div>
                  {session.compilerBefore && session.compilerAfter ? (
                    <div className="mt-1.5 flex items-center gap-2">
                      <span className="font-mono text-lg font-bold tabular-nums text-[var(--text-secondary)]">
                        {session.compilerBefore.brokenExternalCallers}
                      </span>
                      <ArrowRight className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                      <span
                        className={`font-mono text-lg font-bold tabular-nums ${
                          session.compilerAfter.brokenExternalCallers > 0
                            ? 'text-amber-700 dark:text-amber-300'
                            : 'text-emerald-700 dark:text-emerald-400'
                        }`}
                      >
                        {session.compilerAfter.brokenExternalCallers}
                      </span>
                    </div>
                  ) : (
                    <div className="mt-1.5 text-xs text-[var(--text-muted)]">
                      {brokenExternalCallerCount} caller ghi nhận ban đầu
                    </div>
                  )}
                </div>

                {/* Resolved Findings & Playwright */}
                <div className="rounded-xl bg-[var(--bg-surface)] p-3">
                  <div className="text-[10px] font-semibold uppercase tracking-wide text-[var(--text-muted)]">
                    Kết quả vá & Playwright
                  </div>
                  <div className="mt-1.5 flex items-baseline justify-between gap-2">
                    <span className="font-mono text-lg font-bold tabular-nums text-emerald-700 dark:text-emerald-400">
                      {session.resolvedFindingIds.length}/{session.targetFindingIds.length}
                      <span className="ml-1 text-[11px] font-medium text-[var(--text-secondary)]">
                        đã vá
                      </span>
                    </span>
                    {session.playwrightAfter?.ran && (
                      <span className="rounded-md bg-sky-500/14 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-sky-700 dark:text-sky-300">
                        E2E {session.playwrightAfter.passed}✓ / {session.playwrightAfter.failed}✗
                      </span>
                    )}
                  </div>
                </div>
              </div>
            )}

            {/* File Patch Tabs & Colored Unified Diff Viewer */}
            <div className="flex min-h-[260px] flex-1 flex-col overflow-hidden rounded-xl bg-[var(--bg-surface)]">
              {session && session.filePatches.length > 0 ? (
                <>
                  {/* File Tabs */}
                  <div className="flex items-center gap-1.5 overflow-x-auto bg-[var(--bg-elevated)]/70 px-3 py-2">
                    {session.filePatches.map((fp) => {
                      const active = activePatchKey === fp.filePath;
                      return (
                        <button
                          key={fp.filePath}
                          type="button"
                          onClick={() => setActivePatchKey(fp.filePath)}
                          className={`inline-flex shrink-0 items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[11px] font-medium transition-colors ${
                            active
                              ? 'bg-[var(--bg-active)] text-[var(--text-primary)]'
                              : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                          }`}
                          title={fp.filePath}
                        >
                          <FileCode2 className="h-3.5 w-3.5 shrink-0 text-violet-600 dark:text-violet-400" />
                          <span className="font-mono">{fileBasename(fp.filePath)}</span>
                          <span className="font-mono text-[10px] text-emerald-700 dark:text-emerald-400">
                            +{fp.additions}
                          </span>
                          <span className="font-mono text-[10px] text-rose-700 dark:text-rose-400">
                            -{fp.deletions}
                          </span>
                        </button>
                      );
                    })}
                    {session.filePatches.length > 1 && (
                      <button
                        type="button"
                        onClick={() => setActivePatchKey('__combined__')}
                        className={`inline-flex shrink-0 items-center gap-1 rounded-lg px-2.5 py-1.5 text-[11px] font-medium transition-colors ${
                          activePatchKey === '__combined__'
                            ? 'bg-[var(--bg-active)] text-[var(--text-primary)]'
                            : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                        }`}
                      >
                        <GitBranch className="h-3 w-3" />
                        Toàn bộ Patch
                      </button>
                    )}
                  </div>

                  {/* Unified Diff Lines */}
                  <div className="flex-1 overflow-auto bg-[var(--bg-code)] py-2 font-mono text-[12px] leading-[1.6]">
                    <div className="min-w-max">
                      {activeDiffLines.map((line, idx) => {
                        const isMeta =
                          line.startsWith('diff --git ') ||
                          line.startsWith('index ') ||
                          line.startsWith('--- ') ||
                          line.startsWith('+++ ');
                        const isHunk = line.startsWith('@@');
                        const isAdd = !isMeta && line.startsWith('+');
                        const isDel = !isMeta && line.startsWith('-');

                        const rowClass = isAdd
                          ? 'diff-line-add text-[var(--diff-add-text)]'
                          : isDel
                            ? 'diff-line-del text-[var(--diff-del-text)]'
                            : isHunk
                              ? 'diff-hunk-row font-semibold'
                              : isMeta
                                ? 'text-[var(--text-muted)]'
                                : 'text-[var(--text-primary)]';

                        return (
                          <div key={idx} className={`flex px-3 whitespace-pre ${rowClass}`}>
                            <span className="w-9 shrink-0 select-none pr-3 text-right text-[10px] tabular-nums opacity-55">
                              {idx + 1}
                            </span>
                            <code className="flex-1 whitespace-pre">{line || ' '}</code>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                </>
              ) : (
                <div className="flex flex-1 flex-col items-center justify-center gap-2.5 px-6 py-12 text-center">
                  <div className="flex h-11 w-11 items-center justify-center rounded-2xl bg-violet-500/12 text-violet-700 dark:text-violet-300">
                    {running ? (
                      <Loader2 className="h-5 w-5 animate-spin" />
                    ) : session?.status === 'failed' ? (
                      <AlertTriangle className="h-5 w-5 text-amber-600 dark:text-amber-400" />
                    ) : (
                      <ShieldCheck className="h-5 w-5" />
                    )}
                  </div>
                  <div className="text-xs font-semibold text-[var(--text-primary)]">
                    {running
                      ? 'Đang chạy vòng lặp chữa lành trong Git Worktree cô lập...'
                      : session
                        ? session.summary
                        : 'Sẵn sàng tự sửa & kiểm chứng an toàn trong Worktree tách biệt'}
                  </div>
                  <p className="max-w-md text-[11px] leading-relaxed text-[var(--text-muted)]">
                    {running
                      ? 'Mọi thay đổi chỉ diễn ra trong worktree tạm tại thư mục hệ thống. Working tree hiện tại của bạn được bảo vệ tuyệt đối.'
                      : 'Chọn các vấn đề bên trái rồi bấm "Tự Sửa & Kiểm Chứng". Bạn sẽ xem được toàn bộ diff và kết quả tsc trước khi quyết định áp dụng.'}
                  </p>
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Bottom Action Bar */}
        <div className="flex flex-wrap items-center justify-between gap-3 bg-[var(--bg-elevated)]/85 px-5 py-3">
          <div className="min-w-0 flex-1 text-[11px] text-[var(--text-secondary)]">
            {appliedBackup ? (
              <span className="inline-flex items-center gap-1.5 font-medium text-emerald-700 dark:text-emerald-300">
                <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                Đã áp dụng an toàn vào {appliedBackup.appliedFiles.length} file · Đã lưu snapshot
                Safe Undo
              </span>
            ) : compilerRegressed && session?.compilerBefore && session?.compilerAfter ? (
              <span className="inline-flex items-center gap-1.5 font-semibold text-rose-700 dark:text-rose-300">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                Đã chặn Áp dụng: lỗi biên dịch tăng từ {session.compilerBefore.totalErrors} →{' '}
                {session.compilerAfter.totalErrors} lỗi (tsc). Hãy hủy bản vá hoặc sửa lại trước
                khi ghi vào nhánh làm việc.
              </span>
            ) : session ? (
              <span className="truncate">{session.summary}</span>
            ) : (
              <span>Chưa chỉnh sửa file nào trong nhánh làm việc hiện tại.</span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {session?.combinedPatch && (
              <button
                type="button"
                onClick={handleCopyPatch}
                className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--bg-surface-2)] px-3 py-1.5 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:text-[var(--text-primary)]"
              >
                {copiedPatch ? (
                  <>
                    <Check className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                    Đã copy Patch
                  </>
                ) : (
                  <>
                    <Copy className="h-3.5 w-3.5" />
                    Copy Git Patch
                  </>
                )}
              </button>
            )}

            {canDiscard && session && (
              <button
                type="button"
                onClick={() => void onDiscardSession(session.id)}
                className="inline-flex items-center gap-1.5 rounded-lg bg-rose-500/12 px-3 py-1.5 text-xs font-medium text-rose-700 transition-colors hover:bg-rose-500/20 dark:text-rose-300"
              >
                <Trash2 className="h-3.5 w-3.5" />
                Hủy bản vá
              </button>
            )}

            {canUndo && appliedBackup && (
              <button
                type="button"
                onClick={() => void onUndoPatch(appliedBackup.backupId)}
                className="inline-flex items-center gap-1.5 rounded-lg bg-amber-500/18 px-3.5 py-1.5 text-xs font-semibold text-amber-800 transition-colors hover:bg-amber-500/28 dark:text-amber-200"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                Hoàn tác toàn bộ (Safe Undo)
              </button>
            )}

            {hasApplicablePatch && session && (
              <button
                type="button"
                onClick={() => {
                  if (!canApply) return;
                  void onApplyPatch(session.id);
                }}
                disabled={applying || compilerRegressed}
                title={
                  compilerRegressed
                    ? 'Bị chặn vì bản vá làm tăng số lỗi biên dịch (tsc)'
                    : undefined
                }
                className={
                  compilerRegressed
                    ? 'inline-flex cursor-not-allowed items-center gap-1.5 rounded-lg bg-rose-500/15 px-4 py-1.5 text-xs font-semibold text-rose-700 opacity-75 dark:text-rose-300'
                    : 'prism-btn-glow inline-flex items-center gap-1.5 rounded-lg px-4 py-1.5 text-xs font-semibold'
                }
              >
                {applying ? (
                  <>
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    Đang áp dụng...
                  </>
                ) : compilerRegressed ? (
                  <>
                    <AlertTriangle className="h-3.5 w-3.5" />
                    Bị chặn (Lỗi compile tăng)
                  </>
                ) : (
                  <>
                    <CheckCircle2 className="h-3.5 w-3.5" />
                    Áp dụng toàn bộ vào nhánh làm việc ({session.filePatches.length} file)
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
