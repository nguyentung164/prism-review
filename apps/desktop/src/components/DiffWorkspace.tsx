import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertOctagon,
  AlertTriangle,
  BookPlus,
  Check,
  CheckCheck,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Columns2,
  Copy,
  Dna,
  Edit3,
  Eye,
  EyeOff,
  FileCode,
  Filter,
  Flag,
  FolderGit2,
  MessageSquareOff,
  Rows3,
  ShieldCheck,
  Sparkles,
  X,
  XCircle
} from 'lucide-react';
import type {
  AngularUnit,
  DiffLine,
  Finding,
  FindingDecision,
  ParsedFileDiff
} from '@prism/shared';
import { detectLanguage, tokenizeLine, type SyntaxToken } from '../utils/syntax';
import {
  buildImportSuggestion,
  CATEGORY_LABEL,
  fileBasename,
  matchesFilterTab,
  parseInlineMarkdown,
  RISK_META,
  SEVERITY_META,
  sortFindingsDeterministic,
  SOURCE_META,
  stripCodeFences,
  type ReviewFilterTab
} from '../utils/format';

// ============================================================================
// Helpers: Inline Markdown & Split Diff Pairing
// ============================================================================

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
          className="mx-0.5 rounded bg-[var(--bg-surface-2)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--text-primary)]"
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

interface SplitRow {
  left: { line: DiffLine; tokens: SyntaxToken[] } | null;
  right: { line: DiffLine; tokens: SyntaxToken[] } | null;
  anchorKeys: string[];
  lineNumbers: number[];
}

function buildSplitRows(lines: DiffLine[], tokenRows: SyntaxToken[][]): SplitRow[] {
  const rows: SplitRow[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (line.type === 'context') {
      const anchorKeys: string[] = [];
      const lineNumbers: number[] = [];
      if (line.newLineNumber !== null) {
        anchorKeys.push(`R:${line.newLineNumber}`);
        lineNumbers.push(line.newLineNumber);
      }
      if (line.oldLineNumber !== null) {
        lineNumbers.push(line.oldLineNumber);
      }
      rows.push({
        left: { line, tokens: tokenRows[i] ?? [] },
        right: { line, tokens: tokenRows[i] ?? [] },
        anchorKeys,
        lineNumbers
      });
      i++;
    } else {
      const dels: Array<{ line: DiffLine; tokens: SyntaxToken[] }> = [];
      const adds: Array<{ line: DiffLine; tokens: SyntaxToken[] }> = [];
      while (i < lines.length && lines[i].type === 'del') {
        dels.push({ line: lines[i], tokens: tokenRows[i] ?? [] });
        i++;
      }
      while (i < lines.length && lines[i].type === 'add') {
        adds.push({ line: lines[i], tokens: tokenRows[i] ?? [] });
        i++;
      }
      const pairCount = Math.max(dels.length, adds.length);
      for (let p = 0; p < pairCount; p++) {
        const l = dels[p] ?? null;
        const r = adds[p] ?? null;
        const anchorKeys: string[] = [];
        const lineNumbers: number[] = [];
        if (r && r.line.newLineNumber !== null) {
          anchorKeys.push(`R:${r.line.newLineNumber}`);
          lineNumbers.push(r.line.newLineNumber);
        }
        if (l && l.line.oldLineNumber !== null) {
          anchorKeys.push(`L:${l.line.oldLineNumber}`);
          lineNumbers.push(l.line.oldLineNumber);
        }
        rows.push({ left: l, right: r, anchorKeys, lineNumbers });
      }
    }
  }
  return rows;
}

// ============================================================================
// DiffWorkspace Component
// ============================================================================

export interface DiffWorkspaceProps {
  unit: AngularUnit | null;
  selectedFilePath: string | null;
  onSelectFilePath: (path: string) => void;
  findings: Finding[];
  activeTab: ReviewFilterTab;
  focusedFindingId: string | null;
  onFocusFinding: (id: string) => void;
  onStepFinding: (direction: 1 | -1) => void;
  isUnitReviewed: boolean;
  onToggleUnitReviewed: (unitId: string) => void;
  diffViewMode: 'unified' | 'split';
  onChangeDiffViewMode: (mode: 'unified' | 'split') => void;
  focusMode: boolean;
  onToggleFocusMode: () => void;
  cardsCollapsed: boolean;
  onToggleCardsCollapsed: () => void;
  highlightLineRequest?: { filePath: string; line: number; seq: number } | null;
  onOpenBlastRadius: () => void;
  onPeekFile: (filePath: string, line: number, title?: string, subtitle?: string) => void;
  onUpdateFinding: (
    findingId: string,
    patch: {
      decision?: FindingDecision;
      editedMessage?: string;
      falsePositiveReason?: string;
    }
  ) => Promise<void>;
  onBatchUpdateRule: (ruleId: string, decision: FindingDecision) => void;
  onAcceptFilePending: (filePath: string) => void;
  onCreateRuleFromFinding: (finding: Finding) => void;
  onCopySuccess: (label: string) => void;
  batchBusy: boolean;
}

export const DiffWorkspace: React.FC<DiffWorkspaceProps> = React.memo(
  ({
    unit,
    selectedFilePath,
    onSelectFilePath,
    findings,
    activeTab,
    focusedFindingId,
    onFocusFinding,
    onStepFinding,
    isUnitReviewed,
    onToggleUnitReviewed,
    diffViewMode,
    onChangeDiffViewMode,
    focusMode,
    onToggleFocusMode,
    cardsCollapsed,
    onToggleCardsCollapsed,
    highlightLineRequest,
    onOpenBlastRadius,
    onPeekFile,
    onUpdateFinding,
    onBatchUpdateRule,
    onAcceptFilePending,
    onCreateRuleFromFinding,
    onCopySuccess,
    batchBusy
  }) => {
    const scrollContainerRef = useRef<HTMLDivElement | null>(null);
    const [viewportWidth, setViewportWidth] = useState<number>(0);
    const [riskPopoverOpen, setRiskPopoverOpen] = useState(false);
    const [expandedCleanHunks, setExpandedCleanHunks] = useState<Record<string, boolean>>({});
    const [expandedCleanRanges, setExpandedCleanRanges] = useState<Record<string, boolean>>({});
    const [expandedLineAccordions, setExpandedLineAccordions] = useState<Record<string, boolean>>(
      {}
    );
    const [expandedResolvedIds, setExpandedResolvedIds] = useState<Record<string, boolean>>({});
    const [tempHighlightLine, setTempHighlightLine] = useState<number | null>(null);

    // Track scroll viewport width so sticky inline finding cards stay pinned cleanly on wide lines
    useEffect(() => {
      const el = scrollContainerRef.current;
      if (!el) return;
      const update = () => setViewportWidth(el.clientWidth);
      update();
      const ro = new ResizeObserver(update);
      ro.observe(el);
      return () => ro.disconnect();
    }, [unit?.id, selectedFilePath]);

    // Close risk popover when unit changes
    useEffect(() => {
      setRiskPopoverOpen(false);
      setExpandedCleanHunks({});
      setExpandedCleanRanges({});
      setExpandedLineAccordions({});
    }, [unit?.id, selectedFilePath]);

    const activeFile: ParsedFileDiff | null = useMemo(() => {
      if (!unit || unit.files.length === 0) return null;
      if (selectedFilePath) {
        const found = unit.files.find((f) => f.path === selectedFilePath);
        if (found) return found;
      }
      return unit.files[0];
    }, [unit, selectedFilePath]);

    // Pre-tokenize ALL lines of activeFile ONCE per activeFile change (60fps triage!)
    const tokenizedHunks = useMemo<SyntaxToken[][][]>(() => {
      if (!activeFile) return [];
      const lang = detectLanguage(activeFile.path);
      return activeFile.hunks.map((hunk) =>
        hunk.lines.map((line) => tokenizeLine(line.content, lang))
      );
    }, [activeFile]);

    // Pre-compute split diff rows keyed ONLY by [activeFile, tokenizedHunks]
    const splitHunks = useMemo<SplitRow[][]>(() => {
      if (!activeFile) return [];
      return activeFile.hunks.map((hunk, hIdx) =>
        buildSplitRows(hunk.lines, tokenizedHunks[hIdx] ?? [])
      );
    }, [activeFile, tokenizedHunks]);

    // Pre-compute pending count per ruleId across the entire run (for bulk rule buttons)
    const pendingByRuleId = useMemo(() => {
      const map = new Map<string, number>();
      for (const f of findings) {
        if (f.decision !== 'pending') continue;
        map.set(f.ruleId, (map.get(f.ruleId) ?? 0) + 1);
      }
      return map;
    }, [findings]);

    const unitFindings = useMemo(() => {
      if (!unit) return [];
      return findings.filter((f) => f.unitId === unit.id && matchesFilterTab(f, activeTab));
    }, [unit, findings, activeTab]);

    const fileStatsMap = useMemo(() => {
      const map = new Map<string, { total: number; pending: number }>();
      for (const f of unitFindings) {
        const cur = map.get(f.filePath) ?? { total: 0, pending: 0 };
        cur.total++;
        if (f.decision === 'pending') cur.pending++;
        map.set(f.filePath, cur);
      }
      return map;
    }, [unitFindings]);

    const fileFindings = useMemo(() => {
      if (!activeFile) return [];
      return unitFindings
        .filter((f) => f.filePath === activeFile.path)
        .sort(sortFindingsDeterministic);
    }, [unitFindings, activeFile]);

    const filePendingCount = useMemo(
      () => fileFindings.filter((f) => f.decision === 'pending').length,
      [fileFindings]
    );

    const focusedIndex = useMemo(() => {
      if (!focusedFindingId || fileFindings.length === 0) return -1;
      return fileFindings.findIndex((f) => f.id === focusedFindingId);
    }, [fileFindings, focusedFindingId]);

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
      if (!focusedFindingId || !scrollContainerRef.current) return;
      const el = scrollContainerRef.current.querySelector<HTMLElement>(
        `[data-finding-id="${CSS.escape(focusedFindingId)}"]`
      );
      if (el) {
        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    }, [focusedFindingId, activeFile?.path]);

    // Smooth scroll to specific line when jumping from Blast Radius / Inspector
    useEffect(() => {
      if (!highlightLineRequest || !activeFile || highlightLineRequest.filePath !== activeFile.path) {
        return;
      }
      setTempHighlightLine(highlightLineRequest.line);
      const timer = window.setTimeout(() => {
        const el = scrollContainerRef.current?.querySelector<HTMLElement>(
          `[data-diff-line="${highlightLineRequest.line}"]`
        );
        if (el) {
          el.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
      }, 40);
      const clearTimer = window.setTimeout(() => setTempHighlightLine(null), 2400);
      return () => {
        window.clearTimeout(timer);
        window.clearTimeout(clearTimer);
      };
    }, [highlightLineRequest, activeFile]);

    const toggleResolvedExpanded = useCallback((id: string) => {
      setExpandedResolvedIds((prev) => ({ ...prev, [id]: !prev[id] }));
    }, []);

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
    const externalCallerCount = unit.blastRadius.filter((c) => !c.inPr).length;
    const stickyStyle: React.CSSProperties =
      viewportWidth > 0 ? { width: `${viewportWidth}px` } : { width: '100%' };

    const renderFindingCluster = (
      clusterKey: string,
      lineNum: number,
      anchoredFindings: Finding[]
    ) => {
      if (anchoredFindings.length === 0) return null;

      // Collapsed cards mode (`c` hotkey): slim inline marker pill
      if (cardsCollapsed) {
        const pendingInCluster = anchoredFindings.filter((f) => f.decision === 'pending').length;
        return (
          <div
            style={stickyStyle}
            className="sticky left-0 z-10 border-y border-[var(--border-hairline)] bg-[var(--bg-canvas)]/90 px-4 py-1 font-sans"
          >
            <button
              type="button"
              onClick={onToggleCardsCollapsed}
              className="inline-flex items-center gap-2 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-2 py-0.5 text-[11px] text-[var(--text-secondary)] transition-colors hover:border-violet-500/40 hover:text-[var(--text-primary)]"
            >
              <span className="h-2 w-2 rounded-full bg-violet-500" />
              <span className="font-semibold text-[var(--text-primary)]">
                {anchoredFindings.length} lỗi tại dòng {lineNum}
              </span>
              {pendingInCluster > 0 && (
                <span className="text-amber-700 dark:text-amber-300">
                  ({pendingInCluster} chờ xử lý)
                </span>
              )}
              <span className="text-[10px] text-[var(--text-muted)]">· Bấm hoặc phím c để mở</span>
            </button>
          </div>
        );
      }

      const isMulti = anchoredFindings.length >= 2;
      const allExpanded = Boolean(expandedLineAccordions[clusterKey]);
      const pendingInCluster = anchoredFindings.filter((f) => f.decision === 'pending').length;

      // Determine primary expanded finding in multi-finding same-line accordion
      const primaryFindingId =
        anchoredFindings.find((f) => f.id === focusedFindingId)?.id ??
        anchoredFindings.find((f) => f.decision === 'pending')?.id ??
        anchoredFindings[0].id;

      return (
        <div
          style={stickyStyle}
          className="sticky left-0 z-10 border-y border-[var(--border-hairline)] bg-[var(--bg-canvas)]/95 px-4 py-2.5 font-sans"
        >
          <div className="mx-auto flex max-w-4xl flex-col gap-2">
            {isMulti && (
              <div className="flex items-center justify-between gap-2 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-surface-2)]/70 px-2.5 py-1 text-[11px]">
                <div className="flex items-center gap-2">
                  <span className="font-semibold text-[var(--text-primary)] tabular-nums">
                    {anchoredFindings.length} lỗi tại dòng {lineNum}
                  </span>
                  <span className="text-[var(--text-muted)]">·</span>
                  <span
                    className={
                      pendingInCluster > 0
                        ? 'font-medium text-amber-700 dark:text-amber-300'
                        : 'font-medium text-emerald-700 dark:text-emerald-300'
                    }
                  >
                    {pendingInCluster > 0 ? `${pendingInCluster} chờ xử lý` : 'Đã xử lý hết'}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() =>
                    setExpandedLineAccordions((prev) => ({
                      ...prev,
                      [clusterKey]: !prev[clusterKey]
                    }))
                  }
                  className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10.5px] font-medium text-violet-700 transition-colors hover:bg-violet-500/12 dark:text-violet-300"
                >
                  {allExpanded ? 'Thu gọn' : 'Mở tất cả'}
                </button>
              </div>
            )}

            {anchoredFindings.map((finding) => {
              const isFocused = finding.id === focusedFindingId;
              const isCollapsedSibling = isMulti && !allExpanded && finding.id !== primaryFindingId;

              if (isCollapsedSibling) {
                const sev = SEVERITY_META[finding.severity];
                return (
                  <button
                    key={finding.id}
                    type="button"
                    data-finding-id={finding.id}
                    onClick={() => onFocusFinding(finding.id)}
                    className="flex h-8 w-full items-center justify-between gap-2 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-3 text-left text-xs transition-colors hover:border-violet-500/40 hover:bg-[var(--bg-hover)]"
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <span className={`h-2 w-2 shrink-0 rounded-full ${sev.dotClass}`} />
                      <span className="shrink-0 font-mono text-[10px] text-[var(--text-muted)]">
                        {finding.ruleId}
                      </span>
                      <span className="truncate font-medium text-[var(--text-primary)]">
                        {renderInlineMarkdown(finding.title)}
                      </span>
                    </div>
                    <div className="flex shrink-0 items-center gap-2 text-[10px]">
                      {finding.decision !== 'pending' && (
                        <span
                          className={
                            finding.decision === 'accepted'
                              ? 'font-semibold text-emerald-700 dark:text-emerald-300'
                              : 'text-[var(--text-muted)]'
                          }
                        >
                          {finding.decision === 'accepted'
                            ? '✓ Đã chốt'
                            : finding.decision === 'dismissed'
                              ? 'Đã bỏ qua'
                              : 'Báo sai'}
                        </span>
                      )}
                      <span className="text-violet-700 dark:text-violet-300">Mở</span>
                    </div>
                  </button>
                );
              }

              return (
                <InlineFindingCard
                  key={finding.id}
                  finding={finding}
                  focused={isFocused}
                  manualExpanded={Boolean(expandedResolvedIds[finding.id])}
                  onToggleExpand={() => toggleResolvedExpanded(finding.id)}
                  sameRulePendingCount={pendingByRuleId.get(finding.ruleId) ?? 0}
                  batchBusy={batchBusy}
                  onFocus={() => onFocusFinding(finding.id)}
                  onUpdate={onUpdateFinding}
                  onBatchUpdateRule={onBatchUpdateRule}
                  onPeekFile={onPeekFile}
                  onCreateRule={() => onCreateRuleFromFinding(finding)}
                  onCopySuccess={onCopySuccess}
                />
              );
            })}
          </div>
        </div>
      );
    };

    const hiddenCleanHunkIndices = new Set<number>();
    if (focusMode) {
      activeFile.hunks.forEach((hunk, hIdx) => {
        const hasFinding = hunk.lines.some((line) => {
          const rKey = line.newLineNumber !== null ? `R:${line.newLineNumber}` : '';
          const lKey = line.oldLineNumber !== null ? `L:${line.oldLineNumber}` : '';
          return (
            (rKey && lineFindingsMap.has(rKey)) ||
            (lKey && line.type === 'del' && lineFindingsMap.has(lKey))
          );
        });
        if (!hasFinding && !expandedCleanHunks[`${activeFile.path}:${hIdx}`]) {
          hiddenCleanHunkIndices.add(hIdx);
        }
      });
    }

    return (
      <main className="flex min-w-0 flex-1 flex-col bg-[var(--bg-canvas)]">
        {/* Unit Header Bar — Strictly 2 Sleek Lines Max */}
        <div className="shrink-0 border-b border-[var(--border-hairline)] bg-[var(--bg-elevated)]/90 px-3.5 pt-2">
          {/* Line 1: Unit Identity + Risk Popover + External Callers Badge + Reviewed Toggle */}
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <span className={`h-2 w-2 shrink-0 rounded-full ${risk.dotClass}`} />
              <h2 className="truncate text-[13px] font-semibold tracking-tight text-[var(--text-primary)]">
                {unit.name}
              </h2>
              <span className="hidden shrink-0 items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--text-secondary)] sm:inline-flex">
                <FolderGit2 className="h-2.5 w-2.5 text-violet-700 dark:text-violet-300" />
                {unit.featureCluster}
              </span>

              {/* Risk Badge with Popover for riskReasons */}
              <div className="relative shrink-0">
                <button
                  type="button"
                  onClick={() => setRiskPopoverOpen((v) => !v)}
                  onMouseEnter={() => {
                    if (unit.riskReasons.length > 0) setRiskPopoverOpen(true);
                  }}
                  onMouseLeave={() => setRiskPopoverOpen(false)}
                  className={`inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 font-mono text-[10px] font-semibold tabular-nums transition-opacity hover:opacity-90 ${risk.pillClass}`}
                  title={
                    unit.riskReasons.length > 0
                      ? unit.riskReasons.join(' • ')
                      : `Điểm rủi ro: ${unit.riskScore}/100`
                  }
                >
                  {risk.label} · {unit.riskScore}
                </button>

                {riskPopoverOpen && unit.riskReasons.length > 0 && (
                  <div
                    onMouseEnter={() => setRiskPopoverOpen(true)}
                    onMouseLeave={() => setRiskPopoverOpen(false)}
                    className="prism-modal animate-fade-slide-up absolute left-0 top-7 z-40 w-72 rounded-xl p-2.5 text-left"
                  >
                    <div className="mb-1.5 text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                      Lý do đánh giá rủi ro ({unit.riskReasons.length})
                    </div>
                    <ul className="flex flex-col gap-1">
                      {unit.riskReasons.map((reason, idx) => (
                        <li
                          key={`${reason}-${idx}`}
                          className="flex items-start gap-1.5 text-[11px] leading-snug text-[var(--text-secondary)]"
                        >
                          <span className={`mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full ${risk.dotClass}`} />
                          <span>{reason}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>

              {/* Clickable External Blast Radius Warning Badge */}
              {externalCallerCount > 0 && (
                <button
                  type="button"
                  onClick={onOpenBlastRadius}
                  className="inline-flex shrink-0 items-center gap-1 rounded-md border border-rose-500/30 bg-rose-500/12 px-1.5 py-0.5 text-[10px] font-semibold text-rose-700 transition-colors hover:bg-rose-500/20 dark:text-rose-300"
                  title="Bấm để mở tab Blast Radius và xem các caller ngoài PR"
                >
                  <AlertTriangle className="h-3 w-3" />
                  <span className="whitespace-nowrap">{externalCallerCount} caller ngoài PR</span>
                </button>
              )}
            </div>

            <div className="flex shrink-0 items-center gap-2">
              <button
                type="button"
                onClick={() => onToggleUnitReviewed(unit.id)}
                title="Đánh dấu đã xem unit này (Phím v)"
                className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-medium transition-colors ${
                  isUnitReviewed
                    ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                    : 'border-[var(--border-hairline)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]'
                }`}
              >
                <CheckCircle2 className="h-3 w-3" />
                <span>Đã xem</span>
              </button>

              <div className="hidden items-center gap-1.5 font-mono text-[11px] tabular-nums sm:flex">
                <span className="text-emerald-700 dark:text-emerald-400">+{unit.totalAdditions}</span>
                <span className="text-rose-700 dark:text-rose-400">-{unit.totalDeletions}</span>
              </div>
            </div>
          </div>

          {/* Line 2: Triplet File Tabs (Clean, no redundant extension micro-badge) */}
          <div className="mt-1.5 flex items-center gap-1 overflow-x-auto pb-0">
            {unit.files.map((file) => {
              const isActive = file.path === activeFile.path;
              const stats = fileStatsMap.get(file.path) ?? { total: 0, pending: 0 };
              const drained = stats.total > 0 && stats.pending === 0;
              const tabLabel =
                unit.kind === 'component-triplet' && fileBasename(file.path).includes('.component.')
                  ? `component.${fileBasename(file.path).split('.component.')[1]}`
                  : fileBasename(file.path);

              return (
                <button
                  key={file.path}
                  type="button"
                  onClick={() => onSelectFilePath(file.path)}
                  className={`group relative flex shrink-0 items-center gap-1.5 rounded-t-lg border-x border-t px-2.5 py-1.5 text-xs transition-all ${
                    isActive
                      ? 'border-[var(--border-hairline)] bg-[var(--bg-code)] font-semibold text-[var(--text-primary)]'
                      : 'border-transparent bg-transparent font-medium text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-secondary)]'
                  }`}
                  title={file.path}
                >
                  <span className="max-w-[180px] truncate font-mono text-[11px]">{tabLabel}</span>
                  <span className="font-mono text-[10px] tabular-nums text-[var(--text-muted)]">
                    <span className="text-emerald-700 dark:text-emerald-400">+{file.additions}</span>
                    {file.deletions > 0 && (
                      <span className="ml-0.5 text-rose-700 dark:text-rose-400">-{file.deletions}</span>
                    )}
                  </span>
                  {stats.pending > 0 ? (
                    <span className="ml-0.5 rounded-full bg-amber-500/18 px-1.5 py-0 font-mono text-[10px] font-bold text-amber-700 tabular-nums dark:text-amber-300">
                      {stats.pending}
                    </span>
                  ) : drained ? (
                    <span className="ml-0.5 inline-flex h-4 min-w-[16px] items-center justify-center rounded-full bg-emerald-500/15 px-1 text-emerald-700 dark:text-emerald-300">
                      <Check className="h-2.5 w-2.5 stroke-[3]" />
                    </span>
                  ) : null}
                  {isActive && (
                    <span className="absolute inset-x-0 -bottom-px h-px bg-[var(--bg-code)]" />
                  )}
                </button>
              );
            })}
          </div>
        </div>

        {/* File Path + Diff Toolbar Sub-bar */}
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--border-hairline)] bg-[var(--bg-code)] px-3.5 py-1.5">
          {/* Left: Status + Path + Copy */}
          <div className="flex min-w-0 items-center gap-1.5 font-mono text-[11px] text-[var(--text-secondary)]">
            <span
              className={`shrink-0 rounded px-1.5 py-0.5 text-[9px] font-bold uppercase ${
                activeFile.status === 'added'
                  ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                  : activeFile.status === 'deleted'
                    ? 'bg-rose-500/15 text-rose-700 dark:text-rose-300'
                    : activeFile.status === 'renamed'
                      ? 'bg-sky-500/15 text-sky-700 dark:text-sky-300'
                      : 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
              }`}
            >
              {activeFile.status}
            </span>
            <span className="truncate" title={activeFile.path}>
              {activeFile.path}
            </span>
            <button
              type="button"
              onClick={() => {
                void navigator.clipboard.writeText(activeFile.path);
                onCopySuccess('Đã copy đường dẫn file');
              }}
              className="shrink-0 rounded p-1 text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              title="Copy đường dẫn file"
            >
              <Copy className="h-3 w-3" />
            </button>
          </div>

          {/* Right: Finding Jump Pill + Bulk File Accept + Unified/Split + Focus + Collapse Cards */}
          <div className="flex shrink-0 items-center gap-1.5">
            {/* Finding Cursor Jump Pill */}
            {fileFindings.length > 0 && (
              <div className="inline-flex items-center rounded-md border border-[var(--border-hairline)] bg-[var(--bg-surface)] text-[10.5px]">
                <span className="px-2 py-0.5 font-mono font-medium text-[var(--text-secondary)] tabular-nums">
                  Lỗi {focusedIndex >= 0 ? focusedIndex + 1 : 1} / {fileFindings.length}
                </span>
                <button
                  type="button"
                  onClick={() => onStepFinding(-1)}
                  title="Lỗi trước (Phím p)"
                  className="border-l border-[var(--border-hairline)] px-1.5 py-0.5 text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  <ChevronLeft className="h-3 w-3" />
                </button>
                <button
                  type="button"
                  onClick={() => onStepFinding(1)}
                  title="Lỗi tiếp theo (Phím n)"
                  className="border-l border-[var(--border-hairline)] px-1.5 py-0.5 text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  <ChevronRight className="h-3 w-3" />
                </button>
              </div>
            )}

            {/* Contextual Bulk File Accept */}
            {filePendingCount >= 2 && (
              <button
                type="button"
                disabled={batchBusy}
                onClick={() => onAcceptFilePending(activeFile.path)}
                className="inline-flex items-center gap-1 rounded-md border border-emerald-500/35 bg-emerald-500/12 px-2 py-0.5 text-[10.5px] font-semibold text-emerald-700 transition-colors hover:bg-emerald-500/20 disabled:opacity-50 dark:text-emerald-300"
                title={`Chốt nhanh toàn bộ ${filePendingCount} lỗi chờ xử lý trong file này`}
              >
                <CheckCheck className="h-3 w-3" />
                <span>Chốt file này ({filePendingCount})</span>
              </button>
            )}

            {/* Unified | Split Toggle */}
            <div className="inline-flex rounded-md border border-[var(--border-hairline)] bg-[var(--bg-surface)] p-0.5 text-[10.5px]">
              <button
                type="button"
                onClick={() => onChangeDiffViewMode('unified')}
                title="Xem Diff gộp (Unified)"
                className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 font-medium transition-colors ${
                  diffViewMode === 'unified'
                    ? 'bg-[var(--bg-surface-2)] text-[var(--text-primary)]'
                    : 'text-[var(--text-muted)] hover:text-[var(--text-secondary)]'
                }`}
              >
                <Rows3 className="h-3 w-3" />
                <span className="hidden xl:inline">Unified</span>
              </button>
              <button
                type="button"
                onClick={() => onChangeDiffViewMode('split')}
                title="Xem Diff song song (Split)"
                className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 font-medium transition-colors ${
                  diffViewMode === 'split'
                    ? 'bg-[var(--bg-surface-2)] text-[var(--text-primary)]'
                    : 'text-[var(--text-muted)] hover:text-[var(--text-secondary)]'
                }`}
              >
                <Columns2 className="h-3 w-3" />
                <span className="hidden xl:inline">Split</span>
              </button>
            </div>

            {/* Focus Mode Toggle */}
            <button
              type="button"
              onClick={onToggleFocusMode}
              title="Chỉ hiện các đoạn code gần lỗi (±4 dòng), thu gọn các đoạn sạch"
              className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[10.5px] font-medium transition-colors ${
                focusMode
                  ? 'border-violet-500/40 bg-violet-500/15 text-violet-700 dark:text-violet-300'
                  : 'border-[var(--border-hairline)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
              }`}
            >
              <Filter className="h-3 w-3" />
              <span>Chỉ hiện lỗi</span>
            </button>

            {/* Collapse/Expand Inline Finding Cards */}
            <button
              type="button"
              onClick={onToggleCardsCollapsed}
              title="Ẩn/Hiện thẻ nhận xét để đọc code thuần (Phím c)"
              className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[10.5px] font-medium transition-colors ${
                cardsCollapsed
                  ? 'border-amber-500/40 bg-amber-500/15 text-amber-700 dark:text-amber-300'
                  : 'border-[var(--border-hairline)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
              }`}
            >
              {cardsCollapsed ? (
                <Eye className="h-3 w-3" />
              ) : (
                <MessageSquareOff className="h-3 w-3" />
              )}
              <span className="hidden sm:inline">{cardsCollapsed ? 'Hiện thẻ' : 'Ẩn thẻ'}</span>
            </button>
          </div>
        </div>

        {/* Scrollable Diff + Inline Finding Cards */}
        <div ref={scrollContainerRef} className="flex-1 overflow-auto bg-[var(--bg-code)]">
          {/* File-level / Unanchored Findings */}
          {topFindings.length > 0 && (
            <div
              style={stickyStyle}
              className="sticky left-0 z-10 flex flex-col gap-2 border-b border-[var(--border-hairline)] bg-[var(--bg-canvas)]/80 px-4 py-3"
            >
              <div className="mx-auto flex w-full max-w-4xl flex-col gap-2">
                <div className="text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                  Nhận xét cấp file ({topFindings.length})
                </div>
                {topFindings.map((finding) => (
                  <InlineFindingCard
                    key={finding.id}
                    finding={finding}
                    focused={finding.id === focusedFindingId}
                    manualExpanded={Boolean(expandedResolvedIds[finding.id])}
                    onToggleExpand={() => toggleResolvedExpanded(finding.id)}
                    sameRulePendingCount={pendingByRuleId.get(finding.ruleId) ?? 0}
                    batchBusy={batchBusy}
                    onFocus={() => onFocusFinding(finding.id)}
                    onUpdate={onUpdateFinding}
                    onBatchUpdateRule={onBatchUpdateRule}
                    onPeekFile={onPeekFile}
                    onCreateRule={() => onCreateRuleFromFinding(finding)}
                    onCopySuccess={onCopySuccess}
                  />
                ))}
              </div>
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
              {/* Banner if Focus Mode hid clean hunks */}
              {focusMode && hiddenCleanHunkIndices.size > 0 && (
                <div
                  style={stickyStyle}
                  className="sticky left-0 z-10 flex items-center justify-between border-b border-[var(--border-hairline)] bg-[var(--bg-surface-2)]/60 px-4 py-1.5 font-sans text-[11px] text-[var(--text-secondary)]"
                >
                  <span>
                    Đã ẩn <strong className="font-mono">{hiddenCleanHunkIndices.size}</strong> hunk không có lỗi trong Chế độ tập trung.
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      const next: Record<string, boolean> = { ...expandedCleanHunks };
                      hiddenCleanHunkIndices.forEach((hIdx) => {
                        next[`${activeFile.path}:${hIdx}`] = true;
                      });
                      setExpandedCleanHunks(next);
                    }}
                    className="font-semibold text-violet-700 hover:underline dark:text-violet-300"
                  >
                    Hiện tất cả hunk
                  </button>
                </div>
              )}

              {activeFile.hunks.map((hunk, hIdx) => {
                if (hiddenCleanHunkIndices.has(hIdx)) {
                  return null;
                }

                if (diffViewMode === 'split') {
                  const rows = splitHunks[hIdx] ?? [];
                  const splitFindingRowIndices: number[] = [];
                  const splitFindingsPerRow: Finding[][] = rows.map((row, rIdx) => {
                    const anchored: Finding[] = [];
                    for (const k of row.anchorKeys) {
                      const list = lineFindingsMap.get(k);
                      if (list) anchored.push(...list);
                    }
                    if (anchored.length > 0) splitFindingRowIndices.push(rIdx);
                    return anchored;
                  });

                  type SplitSegment =
                    | { kind: 'row'; idx: number }
                    | { kind: 'folded'; startIdx: number; endIdx: number };

                  const splitSegments: SplitSegment[] = [];
                  if (focusMode && splitFindingRowIndices.length > 0) {
                    const visibleMask = new Array<boolean>(rows.length).fill(false);
                    for (const fi of splitFindingRowIndices) {
                      const lo = Math.max(0, fi - 4);
                      const hi = Math.min(rows.length - 1, fi + 4);
                      for (let k = lo; k <= hi; k++) visibleMask[k] = true;
                    }
                    let cursor = 0;
                    while (cursor < rows.length) {
                      if (visibleMask[cursor]) {
                        splitSegments.push({ kind: 'row', idx: cursor });
                        cursor++;
                      } else {
                        const startIdx = cursor;
                        while (cursor < rows.length && !visibleMask[cursor]) cursor++;
                        const endIdx = cursor - 1;
                        const rangeKey = `split:${activeFile.path}:${hIdx}:${startIdx}-${endIdx}`;
                        if (endIdx - startIdx + 1 <= 2 || expandedCleanRanges[rangeKey]) {
                          for (let k = startIdx; k <= endIdx; k++) {
                            splitSegments.push({ kind: 'row', idx: k });
                          }
                        } else {
                          splitSegments.push({ kind: 'folded', startIdx, endIdx });
                        }
                      }
                    }
                  } else {
                    for (let k = 0; k < rows.length; k++) {
                      splitSegments.push({ kind: 'row', idx: k });
                    }
                  }

                  return (
                    <div
                      key={`${hunk.header}-${hIdx}`}
                      className="border-b border-[var(--border-hairline)]/60"
                    >
                      <div
                        style={stickyStyle}
                        className="diff-hunk-row sticky left-0 z-10 flex items-center gap-2 px-4 py-1 text-[11px] font-medium"
                      >
                        <span>
                          {hunk.header.startsWith('@@') ? hunk.header : `@@ ${hunk.header}`}
                        </span>
                      </div>

                      {splitSegments.map((seg) => {
                        if (seg.kind === 'folded') {
                          const count = seg.endIdx - seg.startIdx + 1;
                          const rangeKey = `split:${activeFile.path}:${hIdx}:${seg.startIdx}-${seg.endIdx}`;
                          return (
                            <div
                              key={`fold-${rangeKey}`}
                              style={stickyStyle}
                              className="sticky left-0 z-10 border-y border-[var(--border-hairline)]/50 bg-[var(--bg-surface-2)]/40 px-4 py-1 font-sans text-[11px]"
                            >
                              <button
                                type="button"
                                onClick={() =>
                                  setExpandedCleanRanges((prev) => ({ ...prev, [rangeKey]: true }))
                                }
                                className="inline-flex items-center gap-1.5 text-[var(--text-muted)] transition-colors hover:text-[var(--text-primary)]"
                              >
                                <ChevronDown className="h-3 w-3" />
                                <span>⋯ {count} dòng không có lỗi (bấm để mở)</span>
                              </button>
                            </div>
                          );
                        }

                        const rIdx = seg.idx;
                        const row = rows[rIdx];
                        const anchored = splitFindingsPerRow[rIdx];
                        const anchorLine =
                          row.right?.line.newLineNumber ?? row.left?.line.oldLineNumber ?? 0;
                        const isLineHighlighted =
                          tempHighlightLine !== null && row.lineNumbers.includes(tempHighlightLine);

                        return (
                          <React.Fragment key={`${hIdx}-s-${rIdx}`}>
                            <SplitDiffLineRow
                              row={row}
                              highlighted={isLineHighlighted}
                              primaryLine={anchorLine}
                            />
                            {renderFindingCluster(`split-${hIdx}-${rIdx}`, anchorLine, anchored)}
                          </React.Fragment>
                        );
                      })}
                    </div>
                  );
                }

                // Unified Diff Mode (with Focus Mode ±4 line folding)
                const lineTokensList = tokenizedHunks[hIdx] ?? [];
                const findingLineIndices: number[] = [];
                const lineFindingsPerIdx: Finding[][] = hunk.lines.map((line, lIdx) => {
                  const keyRight = line.newLineNumber !== null ? `R:${line.newLineNumber}` : '';
                  const keyLeft = line.oldLineNumber !== null ? `L:${line.oldLineNumber}` : '';
                  const anchored: Finding[] = [];
                  if (keyRight && lineFindingsMap.has(keyRight)) {
                    anchored.push(...(lineFindingsMap.get(keyRight) ?? []));
                  }
                  if (keyLeft && line.type === 'del' && lineFindingsMap.has(keyLeft)) {
                    anchored.push(...(lineFindingsMap.get(keyLeft) ?? []));
                  }
                  if (anchored.length > 0) findingLineIndices.push(lIdx);
                  return anchored;
                });

                // Build render segments (normal lines vs folded clean ranges in focusMode)
                type UnifiedSegment =
                  | { kind: 'line'; idx: number }
                  | { kind: 'folded'; startIdx: number; endIdx: number };

                const segments: UnifiedSegment[] = [];
                if (focusMode && findingLineIndices.length > 0) {
                  const visibleMask = new Array<boolean>(hunk.lines.length).fill(false);
                  for (const fi of findingLineIndices) {
                    const lo = Math.max(0, fi - 4);
                    const hi = Math.min(hunk.lines.length - 1, fi + 4);
                    for (let k = lo; k <= hi; k++) visibleMask[k] = true;
                  }
                  let cursor = 0;
                  while (cursor < hunk.lines.length) {
                    if (visibleMask[cursor]) {
                      segments.push({ kind: 'line', idx: cursor });
                      cursor++;
                    } else {
                      const startIdx = cursor;
                      while (cursor < hunk.lines.length && !visibleMask[cursor]) cursor++;
                      const endIdx = cursor - 1;
                      const rangeKey = `${activeFile.path}:${hIdx}:${startIdx}-${endIdx}`;
                      if (endIdx - startIdx + 1 <= 2 || expandedCleanRanges[rangeKey]) {
                        for (let k = startIdx; k <= endIdx; k++) {
                          segments.push({ kind: 'line', idx: k });
                        }
                      } else {
                        segments.push({ kind: 'folded', startIdx, endIdx });
                      }
                    }
                  }
                } else {
                  for (let k = 0; k < hunk.lines.length; k++) {
                    segments.push({ kind: 'line', idx: k });
                  }
                }

                return (
                  <div
                    key={`${hunk.header}-${hIdx}`}
                    className="border-b border-[var(--border-hairline)]/60"
                  >
                    <div
                      style={stickyStyle}
                      className="diff-hunk-row sticky left-0 z-10 flex items-center gap-2 px-4 py-1 text-[11px] font-medium"
                    >
                      <span>
                        {hunk.header.startsWith('@@') ? hunk.header : `@@ ${hunk.header}`}
                      </span>
                    </div>

                    {segments.map((seg) => {
                      if (seg.kind === 'folded') {
                        const count = seg.endIdx - seg.startIdx + 1;
                        const rangeKey = `${activeFile.path}:${hIdx}:${seg.startIdx}-${seg.endIdx}`;
                        return (
                          <div
                            key={`fold-${rangeKey}`}
                            style={stickyStyle}
                            className="sticky left-0 z-10 border-y border-[var(--border-hairline)]/50 bg-[var(--bg-surface-2)]/40 px-4 py-1 font-sans text-[11px]"
                          >
                            <button
                              type="button"
                              onClick={() =>
                                setExpandedCleanRanges((prev) => ({ ...prev, [rangeKey]: true }))
                              }
                              className="inline-flex items-center gap-1.5 text-[var(--text-muted)] transition-colors hover:text-[var(--text-primary)]"
                            >
                              <ChevronDown className="h-3 w-3" />
                              <span>⋯ {count} dòng không có lỗi (bấm để mở)</span>
                            </button>
                          </div>
                        );
                      }

                      const lIdx = seg.idx;
                      const line = hunk.lines[lIdx];
                      const anchored = lineFindingsPerIdx[lIdx];
                      const anchorLine = line.newLineNumber ?? line.oldLineNumber ?? 0;
                      const isLineHighlighted =
                        tempHighlightLine !== null &&
                        (line.newLineNumber === tempHighlightLine ||
                          line.oldLineNumber === tempHighlightLine);

                      return (
                        <React.Fragment key={`${hIdx}-${lIdx}`}>
                          <UnifiedDiffLineRow
                            line={line}
                            tokens={lineTokensList[lIdx] ?? []}
                            highlighted={isLineHighlighted}
                          />
                          {renderFindingCluster(`uni-${hIdx}-${lIdx}`, anchorLine, anchored)}
                        </React.Fragment>
                      );
                    })}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </main>
    );
  }
);

DiffWorkspace.displayName = 'DiffWorkspace';

// ============================================================================
// Memoized Unified & Split Diff Line Rows (Zero re-render during finding triage)
// ============================================================================

const UnifiedDiffLineRow = React.memo<{
  line: DiffLine;
  tokens: SyntaxToken[];
  highlighted: boolean;
}>(({ line, tokens, highlighted }) => {
  const rowBg =
    line.type === 'add' ? 'diff-line-add' : line.type === 'del' ? 'diff-line-del' : '';
  const gutterClass =
    line.type === 'add'
      ? 'diff-gutter-add'
      : line.type === 'del'
        ? 'diff-gutter-del'
        : 'text-[var(--text-muted)]/65';
  const sign = line.type === 'add' ? '+' : line.type === 'del' ? '-' : ' ';
  const dataLine = line.newLineNumber ?? line.oldLineNumber ?? undefined;

  return (
    <div
      data-diff-line={dataLine}
      className={`group flex min-w-max items-stretch transition-colors hover:bg-[var(--bg-hover)] ${rowBg} ${
        highlighted ? 'ring-1 ring-inset ring-violet-500/70 bg-violet-500/15' : ''
      }`}
    >
      <span
        className={`w-12 shrink-0 select-none border-r border-[var(--border-hairline)]/50 px-2 text-right text-[11px] tabular-nums ${gutterClass}`}
      >
        {line.oldLineNumber ?? ''}
      </span>
      <span
        className={`w-12 shrink-0 select-none border-r border-[var(--border-hairline)]/50 px-2 text-right text-[11px] tabular-nums ${gutterClass}`}
      >
        {line.newLineNumber ?? ''}
      </span>
      <span
        className={`w-6 shrink-0 select-none text-center font-semibold ${
          line.type === 'add'
            ? 'text-emerald-700 dark:text-emerald-400'
            : line.type === 'del'
              ? 'text-rose-700 dark:text-rose-400'
              : 'text-transparent'
        }`}
      >
        {sign}
      </span>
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
  );
});

UnifiedDiffLineRow.displayName = 'UnifiedDiffLineRow';

const SplitDiffLineRow = React.memo<{
  row: SplitRow;
  highlighted: boolean;
  primaryLine: number;
}>(({ row, highlighted, primaryLine }) => {
  const renderCell = (
    cell: { line: DiffLine; tokens: SyntaxToken[] } | null,
    side: 'left' | 'right'
  ) => {
    if (!cell) {
      return (
        <div className="flex min-w-0 flex-1 items-stretch bg-[var(--bg-canvas)]/35">
          <span className="w-11 shrink-0 select-none border-r border-[var(--border-hairline)]/40 px-2" />
          <span className="w-5 shrink-0 select-none" />
          <span className="flex-1" />
        </div>
      );
    }
    const { line, tokens } = cell;
    const isDel = side === 'left' && line.type === 'del';
    const isAdd = side === 'right' && line.type === 'add';
    const bg = isAdd ? 'diff-line-add' : isDel ? 'diff-line-del' : '';
    const gutter = isAdd
      ? 'diff-gutter-add'
      : isDel
        ? 'diff-gutter-del'
        : 'text-[var(--text-muted)]/65';
    const lineNum = side === 'left' ? line.oldLineNumber : line.newLineNumber;
    const sign = isAdd ? '+' : isDel ? '-' : ' ';

    return (
      <div
        className={`flex min-w-0 flex-1 items-stretch overflow-x-hidden transition-colors hover:bg-[var(--bg-hover)] ${bg}`}
      >
        <span
          className={`w-11 shrink-0 select-none border-r border-[var(--border-hairline)]/40 px-1.5 text-right text-[11px] tabular-nums ${gutter}`}
        >
          {lineNum ?? ''}
        </span>
        <span
          className={`w-5 shrink-0 select-none text-center font-semibold ${
            isAdd
              ? 'text-emerald-700 dark:text-emerald-400'
              : isDel
                ? 'text-rose-700 dark:text-rose-400'
                : 'text-transparent'
          }`}
        >
          {sign}
        </span>
        <code className="min-w-0 flex-1 whitespace-pre-wrap break-words pr-3 text-[var(--text-primary)]">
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
    );
  };

  return (
    <div
      data-diff-line={primaryLine || undefined}
      className={`grid w-full grid-cols-2 divide-x divide-[var(--border-hairline)] ${
        highlighted ? 'ring-1 ring-inset ring-violet-500/70 bg-violet-500/12' : ''
      }`}
    >
      {renderCell(row.left, 'left')}
      {renderCell(row.right, 'right')}
    </div>
  );
});

SplitDiffLineRow.displayName = 'SplitDiffLineRow';

// ============================================================================
// Inline Finding Card (Memoized)
// ============================================================================

interface InlineFindingCardProps {
  finding: Finding;
  focused: boolean;
  manualExpanded: boolean;
  onToggleExpand: () => void;
  sameRulePendingCount: number;
  batchBusy: boolean;
  onFocus: () => void;
  onUpdate: (
    findingId: string,
    patch: {
      decision?: FindingDecision;
      editedMessage?: string;
      falsePositiveReason?: string;
    }
  ) => Promise<void>;
  onBatchUpdateRule: (ruleId: string, decision: FindingDecision) => void;
  onPeekFile: (filePath: string, line: number, title?: string, subtitle?: string) => void;
  onCreateRule: () => void;
  onCopySuccess: (label: string) => void;
}

const InlineFindingCard: React.FC<InlineFindingCardProps> = React.memo(
  ({
    finding,
    focused,
    manualExpanded,
    onToggleExpand,
    sameRulePendingCount,
    batchBusy,
    onFocus,
    onUpdate,
    onBatchUpdateRule,
    onPeekFile,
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
    const isResolved = finding.decision !== 'pending';
    const isAccepted = finding.decision === 'accepted';
    const isDismissed = finding.decision === 'dismissed' || finding.decision === 'false-positive';

    // Auto-collapse resolved cards into a crisp 34px 1-line summary bar unless expanded
    if (isResolved && !manualExpanded) {
      return (
        <div
          id={`finding-card-${finding.id}`}
          data-finding-id={finding.id}
          onClick={() => {
            onFocus();
            onToggleExpand();
          }}
          role="button"
          tabIndex={0}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              onFocus();
              onToggleExpand();
            }
          }}
          className={`flex h-[34px] cursor-pointer items-center justify-between gap-2 rounded-lg border px-3 text-xs transition-all ${
            focused
              ? 'border-l-4 border-l-violet-500 ring-2 ring-violet-500/35'
              : 'border-[var(--border-hairline)]'
          } ${
            isAccepted
              ? 'bg-emerald-500/[0.06] hover:bg-emerald-500/[0.1]'
              : 'bg-[var(--bg-surface)] opacity-75 hover:opacity-100'
          }`}
        >
          <div className="flex min-w-0 items-center gap-2">
            {isAccepted ? (
              <span className="inline-flex shrink-0 items-center gap-1 font-semibold text-emerald-700 dark:text-emerald-300">
                <CheckCircle2 className="h-3.5 w-3.5" />
                Đã chốt
              </span>
            ) : finding.decision === 'false-positive' ? (
              <span className="inline-flex shrink-0 items-center gap-1 font-medium text-rose-700 dark:text-rose-300">
                <Flag className="h-3 w-3" />
                Báo sai (FP)
              </span>
            ) : (
              <span className="inline-flex shrink-0 items-center gap-1 font-medium text-[var(--text-muted)]">
                <EyeOff className="h-3 w-3" />
                Đã bỏ qua
              </span>
            )}
            <span className="text-[var(--text-muted)]">·</span>
            <span className="shrink-0 font-mono text-[10.5px] text-[var(--text-muted)]">
              {finding.ruleId}
            </span>
            <span className="truncate font-medium text-[var(--text-primary)]">
              {renderInlineMarkdown(finding.title)}
            </span>
          </div>

          <span className="shrink-0 text-[10.5px] font-medium text-violet-700 dark:text-violet-300">
            Mở rộng
          </span>
        </div>
      );
    }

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
    const cleanedSuggestion = finding.suggestion ? stripCodeFences(finding.suggestion) : '';
    const hideCategoryPill = finding.category === 'ast' && finding.source === 'ast-100';

    return (
      <article
        id={`finding-card-${finding.id}`}
        data-finding-id={finding.id}
        onClick={onFocus}
        className={`prism-card relative rounded-xl p-3.5 transition-all ${
          focused ? 'border-l-4 border-l-violet-500 ring-2 ring-violet-500/35' : ''
        } ${
          isAccepted
            ? 'border-emerald-500/40 bg-emerald-500/[0.04]'
            : isDismissed
              ? 'opacity-75'
              : ''
        }`}
      >
        {/* Top Meta Row */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            {/* Source Badge (No literal square brackets) */}
            <span
              className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 font-mono text-[10px] font-semibold ${sourceMeta.badgeClass}`}
            >
              {finding.source === 'ast-100' && <ShieldCheck className="h-3 w-3" />}
              {finding.source === 'repo-dna' && <Dna className="h-3 w-3" />}
              {(finding.source === 'claude-cli' || finding.source === 'codex-cli') && (
                <Sparkles className="h-3 w-3" />
              )}
              {sourceMeta.label}
            </span>

            {/* Severity Badge */}
            <span
              className={`inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[10px] font-semibold ${severityMeta.badgeClass}`}
            >
              <span className={`h-1.5 w-1.5 rounded-full ${severityMeta.dotClass}`} />
              {severityMeta.label}
            </span>

            {/* Category (hidden when redundant with AST 100%) */}
            {!hideCategoryPill && (
              <span className="rounded-md bg-[var(--bg-surface-2)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--text-secondary)]">
                {CATEGORY_LABEL[finding.category]}
              </span>
            )}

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
              <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 font-semibold text-emerald-700 dark:text-emerald-300">
                <CheckCircle2 className="h-3 w-3" />
                Đã chốt
              </span>
            )}
            {finding.decision === 'dismissed' && (
              <span className="inline-flex items-center gap-1 rounded-full bg-slate-500/15 px-2 py-0.5 font-medium text-slate-700 dark:text-slate-300">
                Đã bỏ qua
              </span>
            )}
            {finding.decision === 'false-positive' && (
              <span className="inline-flex items-center gap-1 rounded-full bg-rose-500/15 px-2 py-0.5 font-medium text-rose-700 dark:text-rose-300">
                Đã báo sai (FP)
              </span>
            )}
            {isResolved && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onToggleExpand();
                }}
                className="rounded px-1.5 py-0.5 text-[10px] font-medium text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                Thu gọn
              </button>
            )}
          </div>
        </div>

        {/* Title & Explanation (rendered with clean inline code chips) */}
        <h4 className="mt-2 text-[13px] font-semibold leading-snug text-[var(--text-primary)]">
          {renderInlineMarkdown(finding.title)}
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
            {renderInlineMarkdown(finding.editedMessage ?? finding.message)}
          </p>
        )}

        {/* Duplicate Match Comparison Strip — Clean Soft Surface Fills (no nested border soup) */}
        {dup && (
          <div className="mt-3 rounded-xl border border-amber-500/25 bg-amber-500/[0.06] p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 text-[11px] font-semibold text-amber-700 dark:text-amber-300">
                <Dna className="h-3.5 w-3.5" />
                <span>Đã có sẵn trong Repo</span>
                <span className="rounded-full bg-amber-500/20 px-1.5 py-0 font-mono text-[10px] tabular-nums">
                  Trùng {Math.round(dup.similarity * 100)}%
                </span>
              </div>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  const importStmt = buildImportSuggestion(
                    dup.existingAsset.name,
                    dup.existingAsset.filePath
                  );
                  void navigator.clipboard.writeText(importStmt);
                  onCopySuccess('Đã copy dòng import có sẵn');
                }}
                className="inline-flex items-center gap-1 rounded-lg bg-amber-500/18 px-2 py-1 text-[10px] font-semibold text-amber-700 transition-colors hover:bg-amber-500/25 dark:text-amber-200"
              >
                <Copy className="h-3 w-3" />
                Copy Import
              </button>
            </div>

            <div className="mt-2 grid grid-cols-1 gap-2 text-[11px] sm:grid-cols-2">
              <div className="rounded-lg bg-[var(--bg-surface-2)]/70 px-2.5 py-1.5">
                <div className="text-[10px] text-[var(--text-muted)]">Mới tạo trong PR:</div>
                <div className="mt-0.5 truncate font-mono font-semibold text-rose-700 dark:text-rose-300">
                  {dup.newSymbol}
                </div>
                <div className="truncate font-mono text-[10px] text-[var(--text-muted)]">
                  {dup.newFilePath}:{dup.newLine}
                </div>
              </div>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onPeekFile(
                    dup.existingAsset.filePath,
                    dup.existingAsset.line,
                    dup.existingAsset.name,
                    'Tài sản sẵn có trong Repo DNA'
                  );
                }}
                className="group rounded-lg bg-emerald-500/[0.08] px-2.5 py-1.5 text-left transition-colors hover:bg-emerald-500/[0.14]"
                title="Bấm để xem nhanh code tài sản có sẵn"
              >
                <div className="flex items-center justify-between gap-1 text-[10px] text-[var(--text-muted)]">
                  <span>Tài sản chung có sẵn:</span>
                  <span className="inline-flex items-center gap-0.5 font-medium text-emerald-700 opacity-80 group-hover:opacity-100 dark:text-emerald-300">
                    <Eye className="h-2.5 w-2.5" />
                    Xem code
                  </span>
                </div>
                <div className="mt-0.5 truncate font-mono font-semibold text-emerald-700 dark:text-emerald-300">
                  {dup.existingAsset.name}
                </div>
                <div className="truncate font-mono text-[10px] text-[var(--text-muted)] group-hover:underline">
                  {dup.existingAsset.filePath}:{dup.existingAsset.line}
                </div>
              </button>
            </div>

            {dup.overlappingValues.length > 0 && (
              <div className="mt-2 flex flex-wrap items-center gap-1">
                <span className="text-[10px] text-[var(--text-muted)]">Giá trị trùng:</span>
                {dup.overlappingValues.slice(0, 6).map((val) => (
                  <code
                    key={val}
                    className="rounded bg-[var(--bg-surface-2)]/80 px-1.5 py-0.5 font-mono text-[10px] text-amber-700 dark:text-amber-300"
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

        {/* Concrete Code Suggestion Box (Markdown fences stripped; prose inline backticks rendered) */}
        {cleanedSuggestion && (() => {
          const isSingleLineProse =
            !cleanedSuggestion.includes('\n') &&
            cleanedSuggestion.includes('`') &&
            !/^(import|export|const|let|var|return|this\.|@|<)/.test(cleanedSuggestion);
          return (
            <div className="mt-3 overflow-hidden rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-code)]">
              <div className="flex items-center justify-between border-b border-[var(--border-hairline)] px-2.5 py-1 text-[10px] text-[var(--text-muted)]">
                <span className="font-medium text-emerald-700 dark:text-emerald-300">
                  Gợi ý sửa nhanh
                </span>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    void navigator.clipboard.writeText(cleanedSuggestion);
                    onCopySuccess('Đã copy gợi ý code');
                  }}
                  className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  <Copy className="h-3 w-3" />
                  Copy
                </button>
              </div>
              {isSingleLineProse ? (
                <div className="p-2.5 text-xs leading-relaxed text-[var(--text-primary)]">
                  {renderInlineMarkdown(cleanedSuggestion)}
                </div>
              ) : (
                <pre className="whitespace-pre-wrap break-words p-2.5 font-mono text-[11px] leading-relaxed text-[var(--text-primary)]">
                  {cleanedSuggestion}
                </pre>
              )}
            </div>
          );
        })()}

        {/* Inline False Positive Reason Form */}
        {reportingFp && (
          <div className="mt-3 flex items-center gap-2 rounded-lg border border-rose-500/30 bg-rose-500/[0.07] p-2">
            <AlertOctagon className="h-3.5 w-3.5 shrink-0 text-rose-700 dark:text-rose-400" />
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
              className="rounded-md bg-rose-500/20 px-2.5 py-1 text-[11px] font-semibold text-rose-700 hover:bg-rose-500/30 dark:text-rose-300"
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
              onClick={(e) => {
                e.stopPropagation();
                void runPatch({ decision: isAccepted ? 'pending' : 'accepted' });
              }}
              className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[11px] font-semibold transition-all ${
                isAccepted
                  ? 'border-emerald-500/45 bg-emerald-500/20 text-emerald-700 dark:text-emerald-300'
                  : 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 hover:bg-emerald-500/20 dark:text-emerald-300'
              }`}
            >
              <Check className="h-3.5 w-3.5" />
              <span>{isAccepted ? 'Đã chấp nhận' : 'Chấp nhận'}</span>
              {focused && (
                <kbd className="rounded bg-black/10 px-1 font-mono text-[9px] opacity-80 dark:bg-white/10">
                  a
                </kbd>
              )}
            </button>

            <button
              type="button"
              disabled={busy}
              onClick={(e) => {
                e.stopPropagation();
                void runPatch({
                  decision: finding.decision === 'dismissed' ? 'pending' : 'dismissed'
                });
              }}
              className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[11px] font-medium transition-colors ${
                finding.decision === 'dismissed'
                  ? 'border-slate-500/40 bg-slate-500/20 text-slate-700 dark:text-slate-300'
                  : 'border-[var(--border-hairline)] bg-[var(--bg-surface-2)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]'
              }`}
            >
              <XCircle className="h-3.5 w-3.5" />
              <span>Bỏ qua</span>
              {focused && (
                <kbd className="rounded bg-black/10 px-1 font-mono text-[9px] opacity-80 dark:bg-white/10">
                  d
                </kbd>
              )}
            </button>

            <button
              type="button"
              disabled={busy}
              onClick={(e) => {
                e.stopPropagation();
                setReportingFp((v) => !v);
              }}
              className="inline-flex items-center gap-1 rounded-lg border border-transparent px-2 py-1 text-[11px] font-medium text-[var(--text-muted)] transition-colors hover:border-rose-500/25 hover:bg-rose-500/10 hover:text-rose-700 dark:hover:text-rose-300"
            >
              <Flag className="h-3 w-3" />
              <span>Báo sai</span>
            </button>

            {/* Bulk same-rule actions when >= 2 pending across the PR */}
            {finding.decision === 'pending' && sameRulePendingCount >= 2 && (
              <div className="ml-1 flex items-center gap-1 border-l border-[var(--border-hairline)] pl-2">
                <button
                  type="button"
                  disabled={batchBusy}
                  onClick={(e) => {
                    e.stopPropagation();
                    onBatchUpdateRule(finding.ruleId, 'accepted');
                  }}
                  className="inline-flex items-center gap-1 rounded-md border border-emerald-500/25 bg-emerald-500/10 px-2 py-0.5 text-[10.5px] font-semibold text-emerald-700 transition-colors hover:bg-emerald-500/20 disabled:opacity-50 dark:text-emerald-300"
                  title={`Chốt toàn bộ ${sameRulePendingCount} lỗi đang chờ của rule ${finding.ruleId}`}
                >
                  <CheckCheck className="h-3 w-3" />
                  Chốt cả {sameRulePendingCount} cùng rule
                </button>
                <button
                  type="button"
                  disabled={batchBusy}
                  onClick={(e) => {
                    e.stopPropagation();
                    onBatchUpdateRule(finding.ruleId, 'dismissed');
                  }}
                  className="inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-surface-2)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--text-secondary)] transition-colors hover:text-[var(--text-primary)] disabled:opacity-50"
                  title={`Bỏ qua toàn bộ ${sameRulePendingCount} lỗi đang chờ của rule ${finding.ruleId}`}
                >
                  Bỏ qua cả {sameRulePendingCount}
                </button>
              </div>
            )}
          </div>

          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                setEditing((v) => !v);
              }}
              className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <Edit3 className="h-3 w-3" />
              <span>Sửa</span>
            </button>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onCreateRule();
              }}
              className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium text-violet-700 transition-colors hover:bg-violet-500/12 dark:text-violet-300"
              title="Biên dịch thành Rule lưu vào .review-rules/"
            >
              <BookPlus className="h-3 w-3" />
              <span>Tạo Rule</span>
            </button>
          </div>
        </div>
      </article>
    );
  }
);

InlineFindingCard.displayName = 'InlineFindingCard';
