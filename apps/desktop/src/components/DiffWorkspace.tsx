import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertOctagon,
  BookPlus,
  Check,
  CheckCircle2,
  Copy,
  Dna,
  Edit3,
  FileCode,
  Flag,
  FolderGit2,
  ShieldCheck,
  Sparkles,
  X,
  XCircle
} from 'lucide-react';
import type { AngularUnit, Finding, FindingDecision, ParsedFileDiff } from '@prism/shared';
import { detectLanguage, tokenizeLine } from '../utils/syntax';
import {
  buildImportSuggestion,
  CATEGORY_LABEL,
  fileBasename,
  matchesFilterTab,
  RISK_META,
  rolePillColor,
  SEVERITY_META,
  shortRolePill,
  SOURCE_META,
  type ReviewFilterTab
} from '../utils/format';

interface DiffWorkspaceProps {
  unit: AngularUnit | null;
  selectedFilePath: string | null;
  onSelectFilePath: (path: string) => void;
  findings: Finding[];
  activeTab: ReviewFilterTab;
  focusedFindingId: string | null;
  onFocusFinding: (id: string) => void;
  onUpdateFinding: (
    findingId: string,
    patch: {
      decision?: FindingDecision;
      editedMessage?: string;
      falsePositiveReason?: string;
    }
  ) => Promise<void>;
  onCreateRuleFromFinding: (finding: Finding) => void;
  onCopySuccess: (label: string) => void;
}

export const DiffWorkspace: React.FC<DiffWorkspaceProps> = ({
  unit,
  selectedFilePath,
  onSelectFilePath,
  findings,
  activeTab,
  focusedFindingId,
  onFocusFinding,
  onUpdateFinding,
  onCreateRuleFromFinding,
  onCopySuccess
}) => {
  const activeFile: ParsedFileDiff | null = useMemo(() => {
    if (!unit || unit.files.length === 0) return null;
    if (selectedFilePath) {
      const found = unit.files.find((f) => f.path === selectedFilePath);
      if (found) return found;
    }
    return unit.files[0];
  }, [unit, selectedFilePath]);

  const unitFindings = useMemo(() => {
    if (!unit) return [];
    return findings.filter((f) => f.unitId === unit.id && matchesFilterTab(f, activeTab));
  }, [unit, findings, activeTab]);

  const findingsCountByFile = useMemo(() => {
    const map = new Map<string, number>();
    for (const f of unitFindings) {
      map.set(f.filePath, (map.get(f.filePath) ?? 0) + 1);
    }
    return map;
  }, [unitFindings]);

  const fileFindings = useMemo(() => {
    if (!activeFile) return [];
    return unitFindings
      .filter((f) => f.filePath === activeFile.path)
      .sort((a, b) => a.line - b.line || SEVERITY_META[a.severity].order - SEVERITY_META[b.severity].order);
  }, [unitFindings, activeFile]);

  // Map findings to their exact diff line key (`R:<line>` or `L:<line>`), collecting unmatched ones at top
  const { topFindings, lineFindingsMap } = useMemo(() => {
    const top: Finding[] = [];
    const byKey = new Map<string, Finding[]>();
    if (!activeFile) return { topFindings: top, lineFindingsMap: byKey };

    const validKeys = new Set<string>();
    for (const hunk of activeFile.hunks) {
      for (const line of hunk.lines) {
        if (line.newLineNumber !== null) validKeys.add(`R:${line.newLineNumber}`);
        if (line.oldLineNumber !== null) validKeys.add(`L:${line.oldLineNumber}`);
      }
    }

    for (const f of fileFindings) {
      const preferredKey = f.side === 'LEFT' ? `L:${f.line}` : `R:${f.line}`;
      const fallbackKey = f.side === 'LEFT' ? `R:${f.line}` : `L:${f.line}`;
      if (f.line > 0 && validKeys.has(preferredKey)) {
        const arr = byKey.get(preferredKey) ?? [];
        arr.push(f);
        byKey.set(preferredKey, arr);
      } else if (f.line > 0 && validKeys.has(fallbackKey)) {
        const arr = byKey.get(fallbackKey) ?? [];
        arr.push(f);
        byKey.set(fallbackKey, arr);
      } else {
        top.push(f);
      }
    }

    return { topFindings: top, lineFindingsMap: byKey };
  }, [activeFile, fileFindings]);

  // Smooth scroll focused finding into view
  useEffect(() => {
    if (!focusedFindingId) return;
    const el = document.getElementById(`finding-card-${focusedFindingId}`);
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  }, [focusedFindingId, activeFile?.path]);

  if (!unit || !activeFile) {
    return (
      <main className="flex flex-1 flex-col items-center justify-center bg-[var(--bg-canvas)] p-8 text-center">
        <FileCode className="h-10 w-10 text-[var(--text-muted)]/50" />
        <h3 className="mt-3 text-sm font-semibold text-[var(--text-primary)]">
          Chọn một Angular Unit bên trái để bắt đầu review
        </h3>
        <p className="mt-1 max-w-sm text-xs text-[var(--text-muted)]">
          Dùng phím <kbd className="rounded border border-[var(--border-hairline)] px-1 font-mono">j</kbd> /{' '}
          <kbd className="rounded border border-[var(--border-hairline)] px-1 font-mono">k</kbd> để duyệt nhanh qua các cụm component, service và constant.
        </p>
      </main>
    );
  }

  const risk = RISK_META[unit.riskTier];
  const lang = detectLanguage(activeFile.path);

  return (
    <main className="flex min-w-0 flex-1 flex-col bg-[var(--bg-canvas)]">
      {/* Unit Header Bar */}
      <div className="shrink-0 border-b border-[var(--border-hairline)] bg-[var(--bg-elevated)]/85 px-4 pt-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2.5">
            <span className={`h-2.5 w-2.5 shrink-0 rounded-full ${risk.dotClass}`} />
            <h2 className="truncate text-sm font-semibold tracking-tight text-[var(--text-primary)]">
              {unit.name}
            </h2>
            <span className="inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-2 py-0.5 text-[10px] font-medium text-[var(--text-secondary)]">
              <FolderGit2 className="h-3 w-3 text-violet-400" />
              {unit.featureCluster}
            </span>
            <span
              className={`rounded-md border px-1.5 py-0.5 font-mono text-[10px] font-semibold tabular-nums ${risk.pillClass}`}
            >
              {risk.label} · {unit.riskScore}
            </span>
          </div>

          <div className="flex items-center gap-2 font-mono text-xs tabular-nums">
            <span className="text-emerald-400">+{unit.totalAdditions}</span>
            <span className="text-rose-400">-{unit.totalDeletions}</span>
          </div>
        </div>

        {/* Risk Reasons Pills */}
        {unit.riskReasons.length > 0 && (
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            {unit.riskReasons.map((reason, idx) => (
              <span
                key={`${reason}-${idx}`}
                className="rounded-full border border-[var(--border-hairline)] bg-[var(--bg-canvas)]/70 px-2 py-0.5 text-[10px] text-[var(--text-secondary)]"
              >
                {reason}
              </span>
            ))}
          </div>
        )}

        {/* Triplet File Tabs */}
        <div className="mt-3 flex items-center gap-1 overflow-x-auto pb-0">
          {unit.files.map((file) => {
            const isActive = file.path === activeFile.path;
            const fCount = findingsCountByFile.get(file.path) ?? 0;
            return (
              <button
                key={file.path}
                type="button"
                onClick={() => onSelectFilePath(file.path)}
                className={`group relative flex shrink-0 items-center gap-1.5 rounded-t-lg border-x border-t px-3 py-2 text-xs transition-all ${
                  isActive
                    ? 'border-[var(--border-hairline)] bg-[var(--bg-canvas)] font-semibold text-[var(--text-primary)]'
                    : 'border-transparent bg-transparent font-medium text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-secondary)]'
                }`}
                title={file.path}
              >
                <span
                  className={`rounded border px-1 py-0 font-mono text-[9px] font-semibold ${rolePillColor(file.role)}`}
                >
                  {shortRolePill(file.role, file.path)}
                </span>
                <span
                  className="max-w-[165px] truncate font-mono text-[11px]"
                  title={file.path}
                >
                  {unit.kind === 'component-triplet' && fileBasename(file.path).includes('.component.')
                    ? `component.${fileBasename(file.path).split('.component.')[1]}`
                    : fileBasename(file.path)}
                </span>
                <span className="font-mono text-[10px] tabular-nums text-[var(--text-muted)]">
                  <span className="text-emerald-400/90">+{file.additions}</span>
                  {file.deletions > 0 && (
                    <span className="ml-0.5 text-rose-400/90">-{file.deletions}</span>
                  )}
                </span>
                {fCount > 0 && (
                  <span className="ml-0.5 rounded-full bg-amber-500/20 px-1.5 py-0 font-mono text-[10px] font-bold text-amber-400 tabular-nums">
                    {fCount}
                  </span>
                )}
                {isActive && (
                  <span className="absolute inset-x-0 -bottom-px h-px bg-[var(--bg-canvas)]" />
                )}
              </button>
            );
          })}
        </div>
      </div>

      {/* File Path Sub-bar */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--border-hairline)] bg-[var(--bg-code)] px-4 py-1.5">
        <div className="flex min-w-0 items-center gap-2 font-mono text-[11px] text-[var(--text-secondary)]">
          <span
            className={`rounded px-1.5 py-0.5 text-[9px] font-bold uppercase ${
              activeFile.status === 'added'
                ? 'bg-emerald-500/15 text-emerald-400'
                : activeFile.status === 'deleted'
                  ? 'bg-rose-500/15 text-rose-400'
                  : activeFile.status === 'renamed'
                    ? 'bg-sky-500/15 text-sky-400'
                    : 'bg-amber-500/15 text-amber-400'
            }`}
          >
            {activeFile.status}
          </span>
          <span className="truncate">{activeFile.path}</span>
        </div>
        <button
          type="button"
          onClick={() => {
            void navigator.clipboard.writeText(activeFile.path);
            onCopySuccess('Đã copy đường dẫn file');
          }}
          className="inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[10px] text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
        >
          <Copy className="h-3 w-3" />
          Copy path
        </button>
      </div>

      {/* Scrollable Unified Diff + Inline Finding Cards */}
      <div className="flex-1 overflow-auto bg-[var(--bg-code)]">
        {/* File-level / Unanchored Findings */}
        {topFindings.length > 0 && (
          <div className="flex flex-col gap-2.5 border-b border-[var(--border-hairline)] bg-[var(--bg-canvas)]/70 p-4">
            <div className="text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
              Nhận xét cấp file ({topFindings.length})
            </div>
            {topFindings.map((finding) => (
              <InlineFindingCard
                key={finding.id}
                finding={finding}
                focused={finding.id === focusedFindingId}
                onFocus={() => onFocusFinding(finding.id)}
                onUpdate={onUpdateFinding}
                onCreateRule={() => onCreateRuleFromFinding(finding)}
                onCopySuccess={onCopySuccess}
              />
            ))}
          </div>
        )}

        {/* Diff Content */}
        {activeFile.isBinary ? (
          <div className="p-8 text-center text-xs text-[var(--text-muted)]">
            File nhị phân (binary) — không hiển thị diff text.
          </div>
        ) : activeFile.hunks.length === 0 ? (
          <div className="p-8 text-center text-xs text-[var(--text-muted)]">
            Không có hunk diff văn bản cho file này.
          </div>
        ) : (
          <div className="min-w-full pb-14 font-mono text-[12px] leading-[1.6]">
            {activeFile.hunks.map((hunk, hIdx) => (
              <div key={`${hunk.header}-${hIdx}`} className="border-b border-[var(--border-hairline)]/60">
                {/* Hunk Header */}
                <div className="diff-hunk-row flex items-center gap-2 px-4 py-1 text-[11px] font-medium">
                  <span>{hunk.header.startsWith('@@') ? hunk.header : `@@ ${hunk.header}`}</span>
                </div>

                {/* Diff Lines */}
                {hunk.lines.map((line, lIdx) => {
                  const keyRight = line.newLineNumber !== null ? `R:${line.newLineNumber}` : '';
                  const keyLeft = line.oldLineNumber !== null ? `L:${line.oldLineNumber}` : '';
                  const anchoredFindings: Finding[] = [];
                  if (keyRight && lineFindingsMap.has(keyRight)) {
                    anchoredFindings.push(...(lineFindingsMap.get(keyRight) ?? []));
                  }
                  if (keyLeft && line.type === 'del' && lineFindingsMap.has(keyLeft)) {
                    anchoredFindings.push(...(lineFindingsMap.get(keyLeft) ?? []));
                  }

                  const tokens = tokenizeLine(line.content, lang);
                  const rowBg =
                    line.type === 'add'
                      ? 'diff-line-add'
                      : line.type === 'del'
                        ? 'diff-line-del'
                        : '';
                  const gutterClass =
                    line.type === 'add'
                      ? 'diff-gutter-add'
                      : line.type === 'del'
                        ? 'diff-gutter-del'
                        : 'text-[var(--text-muted)]/65';
                  const sign = line.type === 'add' ? '+' : line.type === 'del' ? '-' : ' ';

                  return (
                    <React.Fragment key={`${hIdx}-${lIdx}`}>
                      <div
                        className={`group flex min-w-max items-stretch hover:brightness-110 ${rowBg}`}
                      >
                        {/* Old line number */}
                        <span
                          className={`w-12 shrink-0 select-none border-r border-[var(--border-hairline)]/50 px-2 text-right text-[11px] tabular-nums ${gutterClass}`}
                        >
                          {line.oldLineNumber ?? ''}
                        </span>
                        {/* New line number */}
                        <span
                          className={`w-12 shrink-0 select-none border-r border-[var(--border-hairline)]/50 px-2 text-right text-[11px] tabular-nums ${gutterClass}`}
                        >
                          {line.newLineNumber ?? ''}
                        </span>
                        {/* Sign */}
                        <span
                          className={`w-6 shrink-0 select-none text-center font-semibold ${
                            line.type === 'add'
                              ? 'text-emerald-400'
                              : line.type === 'del'
                                ? 'text-rose-400'
                                : 'text-transparent'
                          }`}
                        >
                          {sign}
                        </span>
                        {/* Syntax-highlighted Code */}
                        <code className="flex-1 whitespace-pre pr-6 text-[var(--text-primary)]">
                          {tokens.map((tok, tIdx) =>
                            tok.className ? (
                              <span key={tIdx} className={tok.className}>
                                {tok.text}
                              </span>
                            ) : (
                              <React.Fragment key={tIdx}>{tok.text}</React.Fragment>
                            )
                          )}
                        </code>
                      </div>

                      {/* Inline Finding Cards anchored right below offending line */}
                      {anchoredFindings.length > 0 && (
                        <div className="border-y border-[var(--border-hairline)] bg-[var(--bg-canvas)]/90 px-5 py-3 font-sans">
                          <div className="mx-auto flex max-w-4xl flex-col gap-2.5">
                            {anchoredFindings.map((finding) => (
                              <InlineFindingCard
                                key={finding.id}
                                finding={finding}
                                focused={finding.id === focusedFindingId}
                                onFocus={() => onFocusFinding(finding.id)}
                                onUpdate={onUpdateFinding}
                                onCreateRule={() => onCreateRuleFromFinding(finding)}
                                onCopySuccess={onCopySuccess}
                              />
                            ))}
                          </div>
                        </div>
                      )}
                    </React.Fragment>
                  );
                })}
              </div>
            ))}
          </div>
        )}
      </div>
    </main>
  );
};

// ============================================================================
// Inline Finding Card
// ============================================================================

interface InlineFindingCardProps {
  finding: Finding;
  focused: boolean;
  onFocus: () => void;
  onUpdate: (
    findingId: string,
    patch: {
      decision?: FindingDecision;
      editedMessage?: string;
      falsePositiveReason?: string;
    }
  ) => Promise<void>;
  onCreateRule: () => void;
  onCopySuccess: (label: string) => void;
}

const InlineFindingCard: React.FC<InlineFindingCardProps> = ({
  finding,
  focused,
  onFocus,
  onUpdate,
  onCreateRule,
  onCopySuccess
}) => {
  const [editing, setEditing] = useState(false);
  const [draftMsg, setDraftMsg] = useState(finding.editedMessage ?? finding.message);
  const [reportingFp, setReportingFp] = useState(false);
  const [fpReason, setFpReason] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setDraftMsg(finding.editedMessage ?? finding.message);
  }, [finding.editedMessage, finding.message]);

  const sourceMeta = SOURCE_META[finding.source];
  const severityMeta = SEVERITY_META[finding.severity];
  const isAccepted = finding.decision === 'accepted';
  const isDismissed = finding.decision === 'dismissed' || finding.decision === 'false-positive';

  const runPatch = async (patch: {
    decision?: FindingDecision;
    editedMessage?: string;
    falsePositiveReason?: string;
  }) => {
    setBusy(true);
    try {
      await onUpdate(finding.id, patch);
    } finally {
      setBusy(false);
    }
  };

  const dup = finding.duplicateMatch;

  return (
    <article
      id={`finding-card-${finding.id}`}
      onClick={onFocus}
      className={`prism-card relative rounded-xl p-3.5 transition-all ${
        focused ? 'ring-1 ring-violet-500/60' : ''
      } ${
        isAccepted
          ? 'border-emerald-500/40 bg-emerald-500/[0.04]'
          : isDismissed
            ? 'opacity-60'
            : ''
      }`}
    >
      {/* Top Meta Row */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          {/* Source Badge */}
          <span
            className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 font-mono text-[10px] font-semibold ${sourceMeta.badgeClass}`}
          >
            {finding.source === 'ast-100' && <ShieldCheck className="h-3 w-3" />}
            {finding.source === 'repo-dna' && <Dna className="h-3 w-3" />}
            {(finding.source === 'claude-cli' || finding.source === 'codex-cli') && (
              <Sparkles className="h-3 w-3" />
            )}
            [{sourceMeta.label}]
          </span>

          {/* Severity Badge */}
          <span
            className={`inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[10px] font-semibold ${severityMeta.badgeClass}`}
          >
            <span className={`h-1.5 w-1.5 rounded-full ${severityMeta.dotClass}`} />
            {severityMeta.label}
          </span>

          {/* Category */}
          <span className="rounded-md bg-[var(--bg-surface-2)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--text-secondary)]">
            {CATEGORY_LABEL[finding.category]}
          </span>

          {/* Rule ID */}
          <span className="font-mono text-[10px] text-[var(--text-muted)]">
            {finding.ruleId}
          </span>
        </div>

        <div className="flex items-center gap-2 text-[10px] text-[var(--text-muted)]">
          {finding.line > 0 && (
            <span className="font-mono tabular-nums">Dòng {finding.line}</span>
          )}
          {isAccepted && (
            <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 font-semibold text-emerald-400">
              <CheckCircle2 className="h-3 w-3" />
              Đã chốt
            </span>
          )}
          {finding.decision === 'dismissed' && (
            <span className="inline-flex items-center gap-1 rounded-full bg-slate-500/15 px-2 py-0.5 font-medium text-slate-400">
              Đã bỏ qua
            </span>
          )}
          {finding.decision === 'false-positive' && (
            <span className="inline-flex items-center gap-1 rounded-full bg-rose-500/15 px-2 py-0.5 font-medium text-rose-400">
              Đã báo sai (FP)
            </span>
          )}
        </div>
      </div>

      {/* Title & Explanation */}
      <h4 className="mt-2 text-[13px] font-semibold leading-snug text-[var(--text-primary)]">
        {finding.title}
      </h4>

      {editing ? (
        <div className="mt-2 flex flex-col gap-2">
          <textarea
            rows={3}
            value={draftMsg}
            onChange={(e) => setDraftMsg(e.target.value)}
            className="w-full rounded-lg border border-violet-500/45 bg-[var(--bg-canvas)] p-2.5 text-xs text-[var(--text-primary)] focus:outline-none"
          />
          <div className="flex items-center justify-end gap-1.5">
            <button
              type="button"
              onClick={() => {
                setEditing(false);
                setDraftMsg(finding.editedMessage ?? finding.message);
              }}
              className="rounded-lg border border-[var(--border-hairline)] px-2.5 py-1 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
            >
              Hủy
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={async () => {
                await runPatch({ editedMessage: draftMsg.trim() });
                setEditing(false);
              }}
              className="prism-btn-glow rounded-lg px-3 py-1 text-[11px] font-semibold"
            >
              Lưu nội dung
            </button>
          </div>
        </div>
      ) : (
        <p className="mt-1 whitespace-pre-line text-xs leading-relaxed text-[var(--text-secondary)]">
          {finding.editedMessage ?? finding.message}
        </p>
      )}

      {/* Duplicate Match Comparison Strip ("Đã có sẵn trong Repo") */}
      {dup && (
        <div className="mt-3 rounded-xl border border-amber-500/30 bg-amber-500/[0.07] p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-[11px] font-semibold text-amber-500 dark:text-amber-300">
              <Dna className="h-3.5 w-3.5" />
              <span>Đã có sẵn trong Repo</span>
              <span className="rounded-full bg-amber-500/20 px-1.5 py-0 font-mono text-[10px] tabular-nums">
                Trùng {Math.round(dup.similarity * 100)}%
              </span>
            </div>
            <button
              type="button"
              onClick={() => {
                const importStmt = buildImportSuggestion(
                  dup.existingAsset.name,
                  dup.existingAsset.filePath
                );
                void navigator.clipboard.writeText(importStmt);
                onCopySuccess('Đã copy dòng import có sẵn');
              }}
              className="inline-flex items-center gap-1 rounded-lg border border-amber-500/35 bg-amber-500/15 px-2 py-1 text-[10px] font-semibold text-amber-600 dark:text-amber-200 transition-colors hover:bg-amber-500/25"
            >
              <Copy className="h-3 w-3" />
              Copy Import
            </button>
          </div>

          <div className="mt-2 grid grid-cols-1 gap-2 text-[11px] sm:grid-cols-2">
            <div className="rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-canvas)]/70 px-2.5 py-1.5">
              <div className="text-[10px] text-[var(--text-muted)]">Mới tạo trong PR:</div>
              <div className="mt-0.5 truncate font-mono font-semibold text-rose-400">
                {dup.newSymbol}
              </div>
              <div className="truncate font-mono text-[10px] text-[var(--text-muted)]">
                {dup.newFilePath}:{dup.newLine}
              </div>
            </div>
            <div className="rounded-lg border border-emerald-500/25 bg-emerald-500/[0.06] px-2.5 py-1.5">
              <div className="text-[10px] text-[var(--text-muted)]">Tài sản chung có sẵn:</div>
              <div className="mt-0.5 truncate font-mono font-semibold text-emerald-400">
                {dup.existingAsset.name}
              </div>
              <div className="truncate font-mono text-[10px] text-[var(--text-muted)]">
                {dup.existingAsset.filePath}:{dup.existingAsset.line}
              </div>
            </div>
          </div>

          {dup.overlappingValues.length > 0 && (
            <div className="mt-2 flex flex-wrap items-center gap-1">
              <span className="text-[10px] text-[var(--text-muted)]">Giá trị trùng:</span>
              {dup.overlappingValues.slice(0, 6).map((val) => (
                <code
                  key={val}
                  className="rounded border border-amber-500/25 bg-[var(--bg-canvas)]/80 px-1.5 py-0.5 font-mono text-[10px] text-amber-400"
                >
                  {val}
                </code>
              ))}
              {dup.overlappingValues.length > 6 && (
                <span className="font-mono text-[10px] text-[var(--text-muted)]">
                  +{dup.overlappingValues.length - 6}
                </span>
              )}
            </div>
          )}
        </div>
      )}

      {/* Concrete Code Suggestion Box */}
      {finding.suggestion && (
        <div className="mt-3 overflow-hidden rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-code)]">
          <div className="flex items-center justify-between border-b border-[var(--border-hairline)] px-2.5 py-1 text-[10px] text-[var(--text-muted)]">
            <span className="font-medium text-emerald-400">Gợi ý sửa nhanh</span>
            <button
              type="button"
              onClick={() => {
                void navigator.clipboard.writeText(finding.suggestion ?? '');
                onCopySuccess('Đã copy gợi ý code');
              }}
              className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <Copy className="h-3 w-3" />
              Copy
            </button>
          </div>
          <pre className="whitespace-pre-wrap break-words p-2.5 font-mono text-[11px] leading-relaxed text-[var(--text-primary)]">
            {finding.suggestion}
          </pre>
        </div>
      )}

      {/* Inline False Positive Reason Form */}
      {reportingFp && (
        <div className="mt-3 flex items-center gap-2 rounded-lg border border-rose-500/30 bg-rose-500/[0.07] p-2">
          <AlertOctagon className="h-3.5 w-3.5 shrink-0 text-rose-400" />
          <input
            type="text"
            value={fpReason}
            onChange={(e) => setFpReason(e.target.value)}
            placeholder="Lý do báo sai để lần sau AI không lặp lại (tùy chọn)..."
            className="min-w-0 flex-1 bg-transparent text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"
          />
          <button
            type="button"
            disabled={busy}
            onClick={async () => {
              await runPatch({
                decision: 'false-positive',
                falsePositiveReason: fpReason.trim() || 'Người review đánh dấu báo sai'
              });
              setReportingFp(false);
              setFpReason('');
            }}
            className="rounded-md bg-rose-500/20 px-2.5 py-1 text-[11px] font-semibold text-rose-300 hover:bg-rose-500/30"
          >
            Xác nhận FP
          </button>
          <button
            type="button"
            onClick={() => setReportingFp(false)}
            className="rounded p-1 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* Action Bar */}
      <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-hairline)] pt-2.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            disabled={busy}
            onClick={() =>
              void runPatch({ decision: isAccepted ? 'pending' : 'accepted' })
            }
            className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[11px] font-semibold transition-all ${
              isAccepted
                ? 'border-emerald-500/45 bg-emerald-500/20 text-emerald-400'
                : 'border-emerald-500/30 bg-emerald-500/10 text-emerald-500 dark:text-emerald-300 hover:bg-emerald-500/20'
            }`}
          >
            <Check className="h-3.5 w-3.5" />
            <span>{isAccepted ? 'Đã chấp nhận' : 'Chấp nhận'}</span>
            <kbd className="rounded bg-black/15 px-1 font-mono text-[9px] opacity-75">a</kbd>
          </button>

          <button
            type="button"
            disabled={busy}
            onClick={() =>
              void runPatch({
                decision: finding.decision === 'dismissed' ? 'pending' : 'dismissed'
              })
            }
            className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[11px] font-medium transition-colors ${
              finding.decision === 'dismissed'
                ? 'border-slate-500/40 bg-slate-500/20 text-slate-300'
                : 'border-[var(--border-hairline)] bg-[var(--bg-surface-2)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]'
            }`}
          >
            <XCircle className="h-3.5 w-3.5" />
            <span>Bỏ qua</span>
            <kbd className="rounded bg-black/15 px-1 font-mono text-[9px] opacity-70">d</kbd>
          </button>

          <button
            type="button"
            disabled={busy}
            onClick={() => setReportingFp((v) => !v)}
            className="inline-flex items-center gap-1 rounded-lg border border-transparent px-2 py-1 text-[11px] font-medium text-[var(--text-muted)] transition-colors hover:border-rose-500/25 hover:bg-rose-500/10 hover:text-rose-400"
          >
            <Flag className="h-3 w-3" />
            <span>Báo sai</span>
          </button>
        </div>

        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => setEditing((v) => !v)}
            className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <Edit3 className="h-3 w-3" />
            <span>Sửa</span>
          </button>
          <button
            type="button"
            onClick={onCreateRule}
            className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium text-violet-400 transition-colors hover:bg-violet-500/12"
            title="Biên dịch thành Rule lưu vào .review-rules/"
          >
            <BookPlus className="h-3 w-3" />
            <span>Tạo Rule</span>
          </button>
        </div>
      </div>
    </article>
  );
};
