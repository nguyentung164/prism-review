import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertOctagon,
  AlertTriangle,
  ArrowRight,
  BookPlus,
  Check,
  CheckCheck,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Code2,
  Columns2,
  Copy,
  Dna,
  Edit3,
  ExternalLink,
  Eye,
  EyeOff,
  FileCode,
  Filter,
  Flag,
  FolderGit2,
  GitPullRequest,
  Loader2,
  MessageSquare,
  MessageSquareOff,
  MessageSquarePlus,
  MoreHorizontal,
  Plus,
  Rows3,
  ShieldCheck,
  Sparkles,
  Trash2,
  User,
  WrapText,
  X,
  XCircle
} from 'lucide-react';
import type {
  AngularUnit,
  CreateManualFindingRequest,
  DiffLine,
  EnvironmentStatus,
  Finding,
  FindingDecision,
  FindingSeverity,
  GitHubReviewComment,
  ParsedFileDiff,
  ReviewProvider,
  SuppressionScope
} from '@prism/shared';
import { openExternalUrl } from '../api/client';
import { detectLanguage, tokenizeLine, type SyntaxToken } from '../utils/syntax';
import {
  buildImportSuggestion,
  CATEGORY_LABEL,
  fileBasename,
  formatRelativeTime,
  matchesFilterTab,
  parseInlineMarkdown,
  RISK_META,
  SEVERITY_META,
  sortFindingsDeterministic,
  SOURCE_META,
  stripCodeFences,
  SUPPRESSION_SCOPE_META,
  type ReviewFilterTab
} from '../utils/format';

// ============================================================================
// Constants & Helpers
// ============================================================================

const EDITOR_PREF_KEY = 'prism-preferred-editor';
const LARGE_FILE_THRESHOLD = 300;
const INITIAL_LINE_CAP = 350;
const MANUAL_SEVERITIES: FindingSeverity[] = ['critical', 'high', 'medium', 'low'];
const FP_SCOPES: SuppressionScope[] = ['line', 'file', 'folder', 'repo'];

function loadPreferredEditor(): 'vscode' | 'cursor' {
  try {
    return localStorage.getItem(EDITOR_PREF_KEY) === 'cursor' ? 'cursor' : 'vscode';
  } catch {
    return 'vscode';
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
  repoPath: string;
  unit: AngularUnit | null;
  selectedFilePath: string | null;
  onSelectFilePath: (path: string) => void;
  findings: Finding[];
  githubComments?: GitHubReviewComment[];
  activeTab: ReviewFilterTab;
  onlyHighSeverity: boolean;
  focusedFindingId: string | null;
  onFocusFinding: (id: string) => void;
  onStepFinding: (direction: 1 | -1) => void;
  onStepUnit: (direction: 1 | -1) => void;
  canStepPrevUnit: boolean;
  canStepNextUnit: boolean;
  isUnitReviewed: boolean;
  onToggleUnitReviewed: (unitId: string) => void;
  onMarkReviewedAndNext: (unitId: string) => void;
  provider: ReviewProvider;
  envStatus: EnvironmentStatus | null;
  aiReviewingUnitId: string | null;
  onReviewUnitWithAi: (
    unitId: string,
    chosenProvider: 'claude-cli' | 'codex-cli' | 'both',
    customFocus?: string
  ) => Promise<void>;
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
      suppressionScope?: SuppressionScope;
    }
  ) => Promise<void>;
  onCreateManualFinding: (req: CreateManualFindingRequest) => Promise<void>;
  onDeleteManualFinding: (findingId: string) => Promise<void>;
  onBatchUpdateRule: (ruleId: string, decision: FindingDecision) => void;
  onAcceptFilePending: (filePath: string) => void;
  onCreateRuleFromFinding: (finding: Finding) => void;
  onCopySuccess: (label: string) => void;
  batchBusy: boolean;
}

export const DiffWorkspace: React.FC<DiffWorkspaceProps> = React.memo(
  ({
    repoPath,
    unit,
    selectedFilePath,
    onSelectFilePath,
    findings,
    githubComments,
    activeTab,
    onlyHighSeverity,
    focusedFindingId,
    onFocusFinding,
    onStepFinding,
    onStepUnit,
    canStepPrevUnit,
    canStepNextUnit,
    isUnitReviewed,
    onToggleUnitReviewed,
    onMarkReviewedAndNext,
    provider,
    envStatus,
    aiReviewingUnitId,
    onReviewUnitWithAi,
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
    onCreateManualFinding,
    onDeleteManualFinding,
    onBatchUpdateRule,
    onAcceptFilePending,
    onCreateRuleFromFinding,
    onCopySuccess,
    batchBusy
  }) => {
    const scrollContainerRef = useRef<HTMLDivElement | null>(null);
    const aiPopoverRef = useRef<HTMLDivElement | null>(null);
    const editorMenuRef = useRef<HTMLDivElement | null>(null);

    const [viewportWidth, setViewportWidth] = useState<number>(0);
    const [wrapLines, setWrapLines] = useState<boolean>(false);
    const [preferredEditor, setPreferredEditor] = useState<'vscode' | 'cursor'>(() =>
      loadPreferredEditor()
    );
    const [editorMenuOpen, setEditorMenuOpen] = useState(false);
    const [aiPopoverOpen, setAiPopoverOpen] = useState(false);
    const [aiCustomFocus, setAiCustomFocus] = useState('');
    const [riskPopoverOpen, setRiskPopoverOpen] = useState(false);
    const [expandedCleanHunks, setExpandedCleanHunks] = useState<Record<string, boolean>>({});
    const [expandedCleanRanges, setExpandedCleanRanges] = useState<Record<string, boolean>>({});
    const [expandedLineAccordions, setExpandedLineAccordions] = useState<Record<string, boolean>>(
      {}
    );
    const [expandedResolvedIds, setExpandedResolvedIds] = useState<Record<string, boolean>>({});
    const [tempHighlightLine, setTempHighlightLine] = useState<number | null>(null);
    const [visibleLineCap, setVisibleLineCap] = useState<number>(INITIAL_LINE_CAP);

    // Human inline comment composer state
    const [commentComposer, setCommentComposer] = useState<{
      rowKey: string;
      line: number;
      side: 'RIGHT' | 'LEFT';
    } | null>(null);

    // Close popovers on outside click
    useEffect(() => {
      if (!aiPopoverOpen && !editorMenuOpen) return;
      const onDocClick = (e: MouseEvent) => {
        if (aiPopoverOpen && aiPopoverRef.current && !aiPopoverRef.current.contains(e.target as Node)) {
          setAiPopoverOpen(false);
        }
        if (editorMenuOpen && editorMenuRef.current && !editorMenuRef.current.contains(e.target as Node)) {
          setEditorMenuOpen(false);
        }
      };
      window.addEventListener('mousedown', onDocClick);
      return () => window.removeEventListener('mousedown', onDocClick);
    }, [aiPopoverOpen, editorMenuOpen]);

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

    // Reset per-file ephemeral UI state on unit/file switch
    useEffect(() => {
      setRiskPopoverOpen(false);
      setAiPopoverOpen(false);
      setAiCustomFocus('');
      setExpandedCleanHunks({});
      setExpandedCleanRanges({});
      setExpandedLineAccordions({});
      setCommentComposer(null);
      setVisibleLineCap(INITIAL_LINE_CAP);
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

    // Lazy Split Compute: ONLY compute splitHunks when diffViewMode === 'split'
    const splitHunks = useMemo<SplitRow[][]>(() => {
      if (!activeFile || diffViewMode !== 'split') return [];
      return activeFile.hunks.map((hunk, hIdx) =>
        buildSplitRows(hunk.lines, tokenizedHunks[hIdx] ?? [])
      );
    }, [activeFile, tokenizedHunks, diffViewMode]);

    // Total diff line count for chunked large-file rendering
    const totalFileLines = useMemo(() => {
      if (!activeFile) return 0;
      let count = 0;
      for (const h of activeFile.hunks) count += h.lines.length;
      return count;
    }, [activeFile]);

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
      return findings.filter((f) => {
        if (f.unitId !== unit.id || !matchesFilterTab(f, activeTab)) return false;
        if (onlyHighSeverity && f.severity !== 'critical' && f.severity !== 'high') return false;
        return true;
      });
    }, [unit, findings, activeTab, onlyHighSeverity]);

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

    // Map synced GitHub PR review threads to their diff line keys
    const { topGithubComments, lineGithubCommentsMap } = useMemo(() => {
      const top: GitHubReviewComment[] = [];
      const byKey = new Map<string, GitHubReviewComment[]>();
      if (!activeFile || !githubComments || githubComments.length === 0) {
        return { topGithubComments: top, lineGithubCommentsMap: byKey };
      }

      const fileThreads = githubComments.filter((c) => c.filePath === activeFile.path);
      if (fileThreads.length === 0) {
        return { topGithubComments: top, lineGithubCommentsMap: byKey };
      }

      const validKeys = new Set<string>();
      for (const hunk of activeFile.hunks) {
        for (const line of hunk.lines) {
          if (line.newLineNumber !== null) validKeys.add(`R:${line.newLineNumber}`);
          if (line.oldLineNumber !== null) validKeys.add(`L:${line.oldLineNumber}`);
        }
      }

      for (const c of fileThreads) {
        const rightKey = `R:${c.line}`;
        const leftKey = `L:${c.line}`;
        if (c.line > 0 && validKeys.has(rightKey)) {
          const arr = byKey.get(rightKey) ?? [];
          arr.push(c);
          byKey.set(rightKey, arr);
        } else if (c.line > 0 && validKeys.has(leftKey)) {
          const arr = byKey.get(leftKey) ?? [];
          arr.push(c);
          byKey.set(leftKey, arr);
        } else {
          top.push(c);
        }
      }

      return { topGithubComments: top, lineGithubCommentsMap: byKey };
    }, [activeFile, githubComments]);

    // Auto-expand visibleLineCap if focusedFindingId or highlightLineRequest targets a later line
    useEffect(() => {
      if (!activeFile || totalFileLines <= LARGE_FILE_THRESHOLD) return;
      let targetLine: number | null = null;
      if (highlightLineRequest && highlightLineRequest.filePath === activeFile.path) {
        targetLine = highlightLineRequest.line;
      } else if (focusedFindingId) {
        const found = fileFindings.find((f) => f.id === focusedFindingId);
        if (found && found.line > 0) targetLine = found.line;
      }
      if (targetLine === null) return;

      let cumulative = 0;
      for (const hunk of activeFile.hunks) {
        for (const line of hunk.lines) {
          cumulative++;
          if (line.newLineNumber === targetLine || line.oldLineNumber === targetLine) {
            if (cumulative > visibleLineCap) {
              setVisibleLineCap(cumulative + 120);
            }
            return;
          }
        }
      }
    }, [activeFile, totalFileLines, focusedFindingId, fileFindings, highlightLineRequest, visibleLineCap]);

    // Smooth scroll focused finding into view
    useEffect(() => {
      if (!focusedFindingId || !scrollContainerRef.current) return;
      const timer = window.setTimeout(() => {
        const el = scrollContainerRef.current?.querySelector<HTMLElement>(
          `[data-finding-id="${CSS.escape(focusedFindingId)}"]`
        );
        if (el) {
          el.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
      }, 25);
      return () => window.clearTimeout(timer);
    }, [focusedFindingId, activeFile?.path, visibleLineCap]);

    // Smooth scroll to specific line when jumping from Blast Radius / Diff Search / Inspector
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
      }, 45);
      const clearTimer = window.setTimeout(() => setTempHighlightLine(null), 2400);
      return () => {
        window.clearTimeout(timer);
        window.clearTimeout(clearTimer);
      };
    }, [highlightLineRequest, activeFile, visibleLineCap]);

    // Stable callbacks for React.memo children (zero inline arrows!)
    const handleToggleResolvedExpanded = useCallback((id: string) => {
      setExpandedResolvedIds((prev) => ({ ...prev, [id]: !prev[id] }));
    }, []);

    const handleStartComment = useCallback(
      (lineNum: number, side: 'RIGHT' | 'LEFT', rowKey: string) => {
        if (lineNum <= 0) return;
        setCommentComposer((prev) =>
          prev && prev.rowKey === rowKey ? null : { rowKey, line: lineNum, side }
        );
      },
      []
    );

    const handleCancelComment = useCallback(() => {
      setCommentComposer(null);
    }, []);

    const handleSubmitComment = useCallback(
      async (severity: FindingSeverity, message: string) => {
        if (!unit || !activeFile || !commentComposer) return;
        await onCreateManualFinding({
          unitId: unit.id,
          filePath: activeFile.path,
          line: commentComposer.line,
          side: commentComposer.side,
          severity,
          message
        });
        setCommentComposer(null);
      },
      [unit, activeFile, commentComposer, onCreateManualFinding]
    );

    const handleOpenInEditor = useCallback(
      (editorOverride?: 'vscode' | 'cursor') => {
        if (!activeFile) return;
        const editor = editorOverride ?? preferredEditor;
        const base = (repoPath || '').replace(/\/+$/, '');
        const fullPath = base
          ? `${base}/${activeFile.path.replace(/^\/+/, '')}`
          : activeFile.path;
        const normalized = fullPath.startsWith('/') ? fullPath : `/${fullPath}`;
        const focusedLine =
          fileFindings.find((f) => f.id === focusedFindingId)?.line ??
          activeFile.hunks[0]?.newStart ??
          1;
        void openExternalUrl(`${editor}://file${encodeURI(normalized)}:${Math.max(1, focusedLine)}`);
      },
      [activeFile, preferredEditor, repoPath, fileFindings, focusedFindingId]
    );

    const selectEditor = (ed: 'vscode' | 'cursor') => {
      setPreferredEditor(ed);
      setEditorMenuOpen(false);
      try {
        localStorage.setItem(EDITOR_PREF_KEY, ed);
      } catch {
        // ignore
      }
      handleOpenInEditor(ed);
    };

    const handleAiDeepDiveClick = () => {
      if (!unit) return;
      setAiPopoverOpen((v) => !v);
    };

    if (!unit || !activeFile) {
      return (
        <main className="flex flex-1 flex-col items-center justify-center bg-[var(--bg-canvas)] p-8 text-center">
          <FileCode className="h-10 w-10 text-[var(--text-muted)]/50" />
          <h3 className="mt-3 text-sm font-semibold text-[var(--text-primary)]">
            Chọn một nhóm code bên trái để bắt đầu review
          </h3>
          <p className="mt-1 max-w-sm text-xs text-[var(--text-muted)]">
            Dùng phím <kbd className="rounded border border-[var(--border-hairline)] px-1 font-mono">j</kbd> /{' '}
            <kbd className="rounded border border-[var(--border-hairline)] px-1 font-mono">k</kbd> để duyệt nhanh qua các cụm component, service và constant.
          </p>
        </main>
      );
    }

    const risk = RISK_META[unit.riskTier];
    const externalCallers = unit.blastRadius.filter((c) => !c.inPr);
    const externalCallerCount = externalCallers.length;
    const brokenExternalCallerCount = externalCallers.filter((c) => c.compilerBroken).length;
    const isAiReviewingThisUnit = aiReviewingUnitId === unit.id;
    const stickyStyle: React.CSSProperties =
      viewportWidth > 0 ? { width: `${viewportWidth}px` } : { width: '100%' };
    const isLargeFile = totalFileLines > LARGE_FILE_THRESHOLD;
    const effectiveLineCap = focusMode ? Number.MAX_SAFE_INTEGER : visibleLineCap;

    const claudeInstalled = Boolean(envStatus?.claude.installed);
    const codexInstalled = Boolean(envStatus?.codex.installed);
    const preferredAiProvider: 'claude-cli' | 'codex-cli' | 'both' | null =
      provider === 'claude-cli' && claudeInstalled
        ? 'claude-cli'
        : provider === 'codex-cli' && codexInstalled
          ? 'codex-cli'
          : provider === 'both' && claudeInstalled && codexInstalled
            ? 'both'
            : claudeInstalled
              ? 'claude-cli'
              : codexInstalled
                ? 'codex-cli'
                : null;

    const triggerUnitAiReview = (chosen: 'claude-cli' | 'codex-cli' | 'both') => {
      const focus = aiCustomFocus.trim();
      setAiPopoverOpen(false);
      setAiCustomFocus('');
      void onReviewUnitWithAi(unit.id, chosen, focus || undefined);
    };

    const renderGithubThreadCluster = (
      clusterKey: string,
      anchoredThreads: GitHubReviewComment[]
    ) => {
      if (anchoredThreads.length === 0) return null;
      return (
        <div
          key={`gh-cluster-${clusterKey}`}
          style={stickyStyle}
          className="sticky left-0 z-10 border-y border-sky-500/20 bg-[var(--bg-canvas)]/92 px-4 py-2 font-sans"
        >
          <div className="mx-auto flex max-w-4xl flex-col gap-1.5">
            {anchoredThreads.map((comment) => (
              <GitHubThreadCard key={comment.id} comment={comment} />
            ))}
          </div>
        </div>
      );
    };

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
                  isAnchored={true}
                  manualExpanded={Boolean(expandedResolvedIds[finding.id])}
                  onToggleExpand={handleToggleResolvedExpanded}
                  sameRulePendingCount={pendingByRuleId.get(finding.ruleId) ?? 0}
                  batchBusy={batchBusy}
                  onFocus={onFocusFinding}
                  onUpdate={onUpdateFinding}
                  onDeleteManual={onDeleteManualFinding}
                  onBatchUpdateRule={onBatchUpdateRule}
                  onPeekFile={onPeekFile}
                  onCreateRule={onCreateRuleFromFinding}
                  onCopySuccess={onCopySuccess}
                />
              );
            })}
          </div>
        </div>
      );
    };

    const effectiveFocusMode = focusMode && (fileFindings.length > 0 || lineGithubCommentsMap.size > 0);
    const hiddenCleanHunkIndices = new Set<number>();
    if (effectiveFocusMode) {
      activeFile.hunks.forEach((hunk, hIdx) => {
        const hasAnchor = hunk.lines.some((line) => {
          const rKey = line.newLineNumber !== null ? `R:${line.newLineNumber}` : '';
          const lKey = line.oldLineNumber !== null ? `L:${line.oldLineNumber}` : '';
          return (
            (rKey && (lineFindingsMap.has(rKey) || (lineGithubCommentsMap.get(rKey)?.some((c) => !c.isResolved) ?? false))) ||
            (lKey && line.type === 'del' && (lineFindingsMap.has(lKey) || (lineGithubCommentsMap.get(lKey)?.some((c) => !c.isResolved) ?? false)))
          );
        });
        if (!hasAnchor && !expandedCleanHunks[`${activeFile.path}:${hIdx}`]) {
          hiddenCleanHunkIndices.add(hIdx);
        }
      });
    }

    // Track cumulative lines rendered across hunks for large-file capping
    let cumulativeLinesRendered = 0;

    return (
      <main className="flex min-w-0 flex-1 flex-col bg-[var(--bg-canvas)]">
        {/* Unit Header Bar — Strictly 2 Sleek Lines Max */}
        <div className="shrink-0 border-b border-[var(--border-hairline)] bg-[var(--bg-elevated)]/90 px-3.5 pt-2">
          {/* Line 1: Unit Identity + Risk Popover + External Callers + Prev/Next + Soi AI + Reviewed & Next */}
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <span className={`h-2 w-2 shrink-0 rounded-full ${risk.dotClass}`} />
              <h2 className="truncate text-[13px] font-semibold tracking-tight text-[var(--text-primary)]">
                {unit.name}
              </h2>
              <span className="hidden shrink-0 items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--text-secondary)] xl:inline-flex">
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
                  className={`inline-flex shrink-0 items-center gap-1 rounded-md border px-1.5 py-0.5 text-[10px] font-semibold transition-colors ${
                    brokenExternalCallerCount > 0
                      ? 'border-rose-500/50 bg-rose-500/20 text-rose-700 shadow-xs hover:bg-rose-500/25 dark:text-rose-200'
                      : 'border-rose-500/30 bg-rose-500/12 text-rose-700 hover:bg-rose-500/20 dark:text-rose-300'
                  }`}
                  title={
                    brokenExternalCallerCount > 0
                      ? `Compiler xác nhận ${brokenExternalCallerCount} caller ngoài PR vỡ build! Bấm để mở tab Ảnh hưởng.`
                      : 'Bấm để mở tab Ảnh hưởng (Blast Radius) xem các caller ngoài PR'
                  }
                >
                  <AlertTriangle className="h-3 w-3" />
                  <span className="whitespace-nowrap">
                    {brokenExternalCallerCount > 0
                      ? `${brokenExternalCallerCount} vỡ build · ${externalCallerCount} ngoài PR`
                      : `${externalCallerCount} ngoài PR`}
                  </span>
                </button>
              )}
            </div>

            {/* Mouse-First Unit Flow: Prev/Next Unit + On-Demand Soi AI + Split Reviewed & Next */}
            <div className="flex shrink-0 items-center gap-1.5">
              {/* Subtle Prev/Next Unit Buttons */}
              <div className="inline-flex items-center rounded-md border border-[var(--border-hairline)] bg-[var(--bg-surface)]">
                <button
                  type="button"
                  disabled={!canStepPrevUnit}
                  onClick={() => onStepUnit(-1)}
                  title="Nhóm trước (Phím k)"
                  className="px-1.5 py-0.5 text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-35"
                >
                  <ChevronUp className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  disabled={!canStepNextUnit}
                  onClick={() => onStepUnit(1)}
                  title="Nhóm tiếp theo (Phím j)"
                  className="border-l border-[var(--border-hairline)] px-1.5 py-0.5 text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-35"
                >
                  <ChevronDown className="h-3.5 w-3.5" />
                </button>
              </div>

              {/* On-Demand AI Deep-Dive per Unit (`✨ Soi AI`) */}
              <div className="relative" ref={aiPopoverRef}>
                <button
                  type="button"
                  disabled={Boolean(aiReviewingUnitId)}
                  onClick={handleAiDeepDiveClick}
                  title="Chạy AI soi sâu logic nghiệp vụ, race condition & bảo mật riêng cho nhóm này"
                  className="inline-flex items-center gap-1 rounded-md border border-violet-500/35 bg-violet-500/12 px-2 py-0.5 text-[11px] font-semibold text-violet-700 transition-colors hover:bg-violet-500/20 disabled:opacity-55 dark:text-violet-300"
                >
                  {isAiReviewingThisUnit ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <Sparkles className="h-3 w-3" />
                  )}
                  <span className="whitespace-nowrap">
                    {isAiReviewingThisUnit ? 'Đang soi...' : 'Soi AI'}
                  </span>
                </button>

                {aiPopoverOpen && (
                  <div className="prism-modal animate-fade-slide-up absolute right-0 top-7 z-40 w-72 rounded-xl p-2">
                    <div className="px-1.5 pb-1.5">
                      <label className="block text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                        Trọng tâm cần AI soi (tùy chọn)
                      </label>
                      <input
                        autoFocus
                        type="text"
                        value={aiCustomFocus}
                        onChange={(e) => setAiCustomFocus(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' && preferredAiProvider) {
                            e.preventDefault();
                            triggerUnitAiReview(preferredAiProvider);
                          } else if (e.key === 'Escape') {
                            e.preventDefault();
                            setAiPopoverOpen(false);
                          }
                        }}
                        placeholder="VD: Soi race condition khi bấm thanh toán 2 lần"
                        className="mt-1 w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-2 py-1.5 text-[11px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-violet-500/60 focus:outline-none"
                      />
                    </div>

                    <div className="border-t border-[var(--border-hairline)] pt-1">
                      {(
                        [
                          ['claude-cli', 'Claude Sub', claudeInstalled],
                          ['codex-cli', 'Codex Sub', codexInstalled],
                          ['both', 'Cả 2 (Claude + Codex)', claudeInstalled && codexInstalled]
                        ] as const
                      ).map(([id, label, ready]) => {
                        const isPreferred = preferredAiProvider === id;
                        return (
                          <button
                            key={id}
                            type="button"
                            disabled={!ready}
                            title={!ready ? 'Chưa cài CLI trên máy' : `Chạy ${label} trên ${unit.name}`}
                            onClick={() => {
                              if (!ready) return;
                              triggerUnitAiReview(id);
                            }}
                            className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors ${
                              ready
                                ? isPreferred
                                  ? 'bg-violet-500/12 font-semibold text-violet-700 hover:bg-violet-500/20 dark:text-violet-300'
                                  : 'text-[var(--text-primary)] hover:bg-[var(--bg-hover)]'
                                : 'cursor-not-allowed text-[var(--text-muted)] opacity-50'
                            }`}
                          >
                            <span>{label}</span>
                            {!ready ? (
                              <span className="rounded bg-amber-500/15 px-1 py-0 text-[9px] text-amber-700 dark:text-amber-300">
                                Chưa cài
                              </span>
                            ) : isPreferred ? (
                              <span className="rounded bg-violet-500/15 px-1.5 py-0 font-mono text-[9px] text-violet-700 dark:text-violet-300">
                                ↵ Chạy ngay
                              </span>
                            ) : null}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>

              {/* Split Action: Đã xem & Tiếp → */}
              <div className="inline-flex items-center overflow-hidden rounded-md border border-[var(--border-hairline)]">
                {isUnitReviewed ? (
                  <>
                    <button
                      type="button"
                      onClick={() => onToggleUnitReviewed(unit.id)}
                      title="Bỏ đánh dấu Đã xem (Phím v)"
                      className="inline-flex items-center gap-1 bg-emerald-500/15 px-2 py-0.5 text-[11px] font-semibold text-emerald-700 transition-colors hover:bg-emerald-500/25 dark:text-emerald-300"
                    >
                      <CheckCircle2 className="h-3 w-3" />
                      <span>Đã xem</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => onMarkReviewedAndNext(unit.id)}
                      title="Chuyển tới nhóm chưa xem tiếp theo"
                      className="border-l border-emerald-500/30 bg-emerald-500/10 px-1.5 py-0.5 text-emerald-700 transition-colors hover:bg-emerald-500/20 dark:text-emerald-300"
                    >
                      <ArrowRight className="h-3 w-3" />
                    </button>
                  </>
                ) : (
                  <>
                    <button
                      type="button"
                      onClick={() => onMarkReviewedAndNext(unit.id)}
                      title="Đánh dấu Đã xem và chuyển tới nhóm chưa xem tiếp theo"
                      className="inline-flex items-center gap-1 bg-[var(--bg-surface)] px-2 py-0.5 text-[11px] font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)]"
                    >
                      <CheckCircle2 className="h-3 w-3 text-emerald-600 dark:text-emerald-400" />
                      <span className="whitespace-nowrap">Đã xem &amp; Tiếp</span>
                      <ArrowRight className="h-3 w-3 text-[var(--text-muted)]" />
                    </button>
                    <button
                      type="button"
                      onClick={() => onToggleUnitReviewed(unit.id)}
                      title="Chỉ đánh dấu Đã xem (Phím v)"
                      className="border-l border-[var(--border-hairline)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-emerald-600 dark:hover:text-emerald-400"
                    >
                      <Check className="h-3 w-3" />
                    </button>
                  </>
                )}
              </div>
            </div>
          </div>

          {/* Line 2: Triplet File Tabs */}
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

        {/* File Path + Diff Toolbar Sub-bar — Strictly 1 Single Row */}
        <div className="flex h-9 shrink-0 flex-nowrap items-center justify-between gap-2 border-b border-[var(--border-hairline)] bg-[var(--bg-code)] px-3.5">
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
            <span className="min-w-0 truncate" title={activeFile.path}>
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

          {/* Right: Compact 1-Row Icon Controls */}
          <div className="flex shrink-0 items-center gap-1">
            {/* Finding Cursor Pill */}
            {fileFindings.length > 0 && (
              <div className="inline-flex h-6 items-center rounded-md border border-[var(--border-hairline)] bg-[var(--bg-surface)] text-[10.5px]">
                <span className="whitespace-nowrap px-2 font-mono font-medium text-[var(--text-secondary)] tabular-nums">
                  {focusedIndex >= 0 ? focusedIndex + 1 : 1}/{fileFindings.length}
                  {filePendingCount > 0 ? ` (${filePendingCount} chờ)` : ''}
                </span>
                <button
                  type="button"
                  onClick={() => onStepFinding(-1)}
                  title="Lỗi trước (Phím p)"
                  className="flex h-full items-center border-l border-[var(--border-hairline)] px-1.5 text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  <ChevronLeft className="h-3 w-3" />
                </button>
                <button
                  type="button"
                  onClick={() => onStepFinding(1)}
                  title="Lỗi tiếp theo (Phím n)"
                  className="flex h-full items-center border-l border-[var(--border-hairline)] px-1.5 text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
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
                className="inline-flex h-6 items-center gap-1 rounded-md border border-emerald-500/35 bg-emerald-500/12 px-2 text-[10.5px] font-semibold text-emerald-700 transition-colors hover:bg-emerald-500/20 disabled:opacity-50 dark:text-emerald-300"
                title={`Chốt nhanh toàn bộ ${filePendingCount} lỗi chờ xử lý trong file này`}
              >
                <CheckCheck className="h-3 w-3" />
                <span className="whitespace-nowrap">Chốt file ({filePendingCount})</span>
              </button>
            )}

            {/* Icon-Only Unified | Split Segmented Toggle */}
            <div className="inline-flex h-6 items-center rounded-md border border-[var(--border-hairline)] bg-[var(--bg-surface)] p-0.5">
              <button
                type="button"
                onClick={() => onChangeDiffViewMode('unified')}
                title="Xem Diff gộp (Unified)"
                className={`flex h-5 w-6 items-center justify-center rounded transition-colors ${
                  diffViewMode === 'unified'
                    ? 'bg-[var(--bg-surface-2)] text-[var(--text-primary)]'
                    : 'text-[var(--text-muted)] hover:text-[var(--text-secondary)]'
                }`}
              >
                <Rows3 className="h-3 w-3" />
              </button>
              <button
                type="button"
                onClick={() => onChangeDiffViewMode('split')}
                title="Xem Diff song song (Split)"
                className={`flex h-5 w-6 items-center justify-center rounded transition-colors ${
                  diffViewMode === 'split'
                    ? 'bg-[var(--bg-surface-2)] text-[var(--text-primary)]'
                    : 'text-[var(--text-muted)] hover:text-[var(--text-secondary)]'
                }`}
              >
                <Columns2 className="h-3 w-3" />
              </button>
            </div>

            {/* Icon-Only Wrap / No-Wrap Toggle */}
            <button
              type="button"
              onClick={() => setWrapLines((v) => !v)}
              title={wrapLines ? 'Đang bật xuống dòng (Wrap) — bấm để cuộn ngang không cắt từ' : 'Đang tắt xuống dòng (No-Wrap) — bấm để tự động xuống dòng'}
              className={`flex h-6 w-6 items-center justify-center rounded-md border transition-colors ${
                wrapLines
                  ? 'border-violet-500/40 bg-violet-500/15 text-violet-700 dark:text-violet-300'
                  : 'border-[var(--border-hairline)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
              }`}
            >
              <WrapText className="h-3 w-3" />
            </button>

            {/* Icon-Only Focus Mode & Collapse Cards (Hidden when file has 0 findings!) */}
            {fileFindings.length > 0 && (
              <>
                <button
                  type="button"
                  onClick={onToggleFocusMode}
                  title="Chỉ hiện lỗi — thu gọn các đoạn code sạch (±4 dòng quanh lỗi)"
                  className={`flex h-6 w-6 items-center justify-center rounded-md border transition-colors ${
                    focusMode
                      ? 'border-violet-500/40 bg-violet-500/15 text-violet-700 dark:text-violet-300'
                      : 'border-[var(--border-hairline)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  <Filter className="h-3 w-3" />
                </button>

                <button
                  type="button"
                  onClick={onToggleCardsCollapsed}
                  title={cardsCollapsed ? 'Hiện thẻ nhận xét (Phím c)' : 'Ẩn thẻ nhận xét để đọc code thuần (Phím c)'}
                  className={`flex h-6 w-6 items-center justify-center rounded-md border transition-colors ${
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
                </button>
              </>
            )}

            {/* Open in VS Code / Cursor with Tiny Editor Switcher */}
            <div className="relative inline-flex h-6 items-center" ref={editorMenuRef}>
              <button
                type="button"
                onClick={() => handleOpenInEditor()}
                title={`Mở file này trong ${preferredEditor === 'cursor' ? 'Cursor' : 'VS Code'}`}
                className="flex h-6 items-center gap-1 rounded-l-md border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-1.5 text-[10.5px] font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <Code2 className="h-3 w-3 text-sky-700 dark:text-sky-300" />
                <span className="hidden 2xl:inline">
                  {preferredEditor === 'cursor' ? 'Cursor' : 'VS Code'}
                </span>
              </button>
              <button
                type="button"
                onClick={() => setEditorMenuOpen((v) => !v)}
                title="Đổi trình soạn thảo (VS Code / Cursor)"
                className="flex h-6 items-center rounded-r-md border-y border-r border-[var(--border-hairline)] bg-[var(--bg-surface)] px-1 text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <ChevronDown className="h-2.5 w-2.5" />
              </button>

              {editorMenuOpen && (
                <div className="prism-modal animate-fade-slide-up absolute right-0 top-7 z-40 w-36 rounded-lg p-1">
                  <button
                    type="button"
                    onClick={() => selectEditor('vscode')}
                    className={`flex w-full items-center justify-between rounded-md px-2 py-1 text-left text-[11px] transition-colors hover:bg-[var(--bg-hover)] ${
                      preferredEditor === 'vscode'
                        ? 'font-semibold text-[var(--text-primary)]'
                        : 'text-[var(--text-secondary)]'
                    }`}
                  >
                    <span>VS Code</span>
                    {preferredEditor === 'vscode' && <Check className="h-3 w-3 text-emerald-500" />}
                  </button>
                  <button
                    type="button"
                    onClick={() => selectEditor('cursor')}
                    className={`flex w-full items-center justify-between rounded-md px-2 py-1 text-left text-[11px] transition-colors hover:bg-[var(--bg-hover)] ${
                      preferredEditor === 'cursor'
                        ? 'font-semibold text-[var(--text-primary)]'
                        : 'text-[var(--text-secondary)]'
                    }`}
                  >
                    <span>Cursor</span>
                    {preferredEditor === 'cursor' && <Check className="h-3 w-3 text-emerald-500" />}
                  </button>
                </div>
              )}
            </div>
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
                    isAnchored={false}
                    manualExpanded={Boolean(expandedResolvedIds[finding.id])}
                    onToggleExpand={handleToggleResolvedExpanded}
                    sameRulePendingCount={pendingByRuleId.get(finding.ruleId) ?? 0}
                    batchBusy={batchBusy}
                    onFocus={onFocusFinding}
                    onUpdate={onUpdateFinding}
                    onDeleteManual={onDeleteManualFinding}
                    onBatchUpdateRule={onBatchUpdateRule}
                    onPeekFile={onPeekFile}
                    onCreateRule={onCreateRuleFromFinding}
                    onCopySuccess={onCopySuccess}
                  />
                ))}
              </div>
            </div>
          )}

          {/* File-level / Unanchored GitHub PR Threads */}
          {topGithubComments.length > 0 && (
            <div
              style={stickyStyle}
              className="sticky left-0 z-10 flex flex-col gap-1.5 border-b border-sky-500/20 bg-[var(--bg-canvas)]/85 px-4 py-2.5"
            >
              <div className="mx-auto flex w-full max-w-4xl flex-col gap-1.5">
                <div className="text-[10px] font-semibold uppercase tracking-wider text-sky-700 dark:text-sky-300">
                  Thread GitHub trên file này ({topGithubComments.length})
                </div>
                {topGithubComments.map((comment) => (
                  <GitHubThreadCard key={comment.id} comment={comment} />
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

                // Chunked large-file line cap enforcement
                if (isLargeFile && cumulativeLinesRendered >= effectiveLineCap) {
                  return null;
                }

                const remainingBudget = isLargeFile
                  ? Math.max(0, effectiveLineCap - cumulativeLinesRendered)
                  : Number.MAX_SAFE_INTEGER;

                if (diffViewMode === 'split') {
                  const allRows = splitHunks[hIdx] ?? [];
                  const rows =
                    allRows.length > remainingBudget
                      ? allRows.slice(0, remainingBudget)
                      : allRows;
                  cumulativeLinesRendered += rows.length;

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

                  const splitGithubPerRow: GitHubReviewComment[][] = rows.map((row, rIdx) => {
                    const anchored: GitHubReviewComment[] = [];
                    for (const k of row.anchorKeys) {
                      const list = lineGithubCommentsMap.get(k);
                      if (list) anchored.push(...list);
                    }
                    if (anchored.some((c) => !c.isResolved) && !splitFindingRowIndices.includes(rIdx)) {
                      splitFindingRowIndices.push(rIdx);
                    }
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
                      className={`border-b border-[var(--border-hairline)]/60 ${
                        isLargeFile ? 'diff-hunk-chunk' : ''
                      }`}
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
                        const rowKey = `split-${hIdx}-${rIdx}`;
                        const anchored = splitFindingsPerRow[rIdx];
                        const anchoredGh = splitGithubPerRow[rIdx] ?? [];
                        const anchorLine =
                          row.right?.line.newLineNumber ?? row.left?.line.oldLineNumber ?? 0;
                        const isLineHighlighted =
                          tempHighlightLine !== null && row.lineNumbers.includes(tempHighlightLine);

                        return (
                          <React.Fragment key={rowKey}>
                            <SplitDiffLineRow
                              row={row}
                              rowKey={rowKey}
                              highlighted={isLineHighlighted}
                              primaryLine={anchorLine}
                              wrapLines={wrapLines}
                              onStartComment={handleStartComment}
                            />
                            {commentComposer && commentComposer.rowKey === rowKey && (
                              <InlineCommentComposer
                                line={commentComposer.line}
                                side={commentComposer.side}
                                stickyStyle={stickyStyle}
                                onSubmit={handleSubmitComment}
                                onCancel={handleCancelComment}
                              />
                            )}
                            {renderGithubThreadCluster(rowKey, anchoredGh)}
                            {renderFindingCluster(rowKey, anchorLine, anchored)}
                          </React.Fragment>
                        );
                      })}
                    </div>
                  );
                }

                // Unified Diff Mode (with Focus Mode ±4 line folding & large-file cap)
                const linesToRender =
                  hunk.lines.length > remainingBudget
                    ? hunk.lines.slice(0, remainingBudget)
                    : hunk.lines;
                cumulativeLinesRendered += linesToRender.length;

                const lineTokensList = tokenizedHunks[hIdx] ?? [];
                const findingLineIndices: number[] = [];
                const lineFindingsPerIdx: Finding[][] = linesToRender.map((line, lIdx) => {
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

                const lineGithubPerIdx: GitHubReviewComment[][] = linesToRender.map((line, lIdx) => {
                  const keyRight = line.newLineNumber !== null ? `R:${line.newLineNumber}` : '';
                  const keyLeft = line.oldLineNumber !== null ? `L:${line.oldLineNumber}` : '';
                  const anchored: GitHubReviewComment[] = [];
                  if (keyRight && lineGithubCommentsMap.has(keyRight)) {
                    anchored.push(...(lineGithubCommentsMap.get(keyRight) ?? []));
                  }
                  if (keyLeft && line.type === 'del' && lineGithubCommentsMap.has(keyLeft)) {
                    anchored.push(...(lineGithubCommentsMap.get(keyLeft) ?? []));
                  }
                  if (anchored.some((c) => !c.isResolved) && !findingLineIndices.includes(lIdx)) {
                    findingLineIndices.push(lIdx);
                  }
                  return anchored;
                });

                type UnifiedSegment =
                  | { kind: 'line'; idx: number }
                  | { kind: 'folded'; startIdx: number; endIdx: number };

                const segments: UnifiedSegment[] = [];
                if (focusMode && findingLineIndices.length > 0) {
                  const visibleMask = new Array<boolean>(linesToRender.length).fill(false);
                  for (const fi of findingLineIndices) {
                    const lo = Math.max(0, fi - 4);
                    const hi = Math.min(linesToRender.length - 1, fi + 4);
                    for (let k = lo; k <= hi; k++) visibleMask[k] = true;
                  }
                  let cursor = 0;
                  while (cursor < linesToRender.length) {
                    if (visibleMask[cursor]) {
                      segments.push({ kind: 'line', idx: cursor });
                      cursor++;
                    } else {
                      const startIdx = cursor;
                      while (cursor < linesToRender.length && !visibleMask[cursor]) cursor++;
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
                  for (let k = 0; k < linesToRender.length; k++) {
                    segments.push({ kind: 'line', idx: k });
                  }
                }

                return (
                  <div
                    key={`${hunk.header}-${hIdx}`}
                    className={`border-b border-[var(--border-hairline)]/60 ${
                      isLargeFile ? 'diff-hunk-chunk' : ''
                    }`}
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
                      const line = linesToRender[lIdx];
                      const rowKey = `uni-${hIdx}-${lIdx}`;
                      const anchored = lineFindingsPerIdx[lIdx];
                      const anchoredGh = lineGithubPerIdx[lIdx] ?? [];
                      const anchorLine = line.newLineNumber ?? line.oldLineNumber ?? 0;
                      const isLineHighlighted =
                        tempHighlightLine !== null &&
                        (line.newLineNumber === tempHighlightLine ||
                          line.oldLineNumber === tempHighlightLine);

                      return (
                        <React.Fragment key={rowKey}>
                          <UnifiedDiffLineRow
                            line={line}
                            rowKey={rowKey}
                            tokens={lineTokensList[lIdx] ?? []}
                            highlighted={isLineHighlighted}
                            wrapLines={wrapLines}
                            onStartComment={handleStartComment}
                          />
                          {commentComposer && commentComposer.rowKey === rowKey && (
                            <InlineCommentComposer
                              line={commentComposer.line}
                              side={commentComposer.side}
                              stickyStyle={stickyStyle}
                              onSubmit={handleSubmitComment}
                              onCancel={handleCancelComment}
                            />
                          )}
                          {renderGithubThreadCluster(rowKey, anchoredGh)}
                          {renderFindingCluster(rowKey, anchorLine, anchored)}
                        </React.Fragment>
                      );
                    })}
                  </div>
                );
              })}

              {/* Large File Progressive Expansion Bar */}
              {isLargeFile && !focusMode && totalFileLines > cumulativeLinesRendered && (
                <div
                  style={stickyStyle}
                  className="sticky left-0 z-10 flex flex-wrap items-center justify-center gap-3 border-t border-[var(--border-hairline)] bg-[var(--bg-surface)] px-4 py-3 font-sans text-xs"
                >
                  <span className="text-[var(--text-muted)] tabular-nums">
                    Đang hiển thị {cumulativeLinesRendered}/{totalFileLines} dòng (tối ưu 60fps cho file lớn)
                  </span>
                  <button
                    type="button"
                    onClick={() => setVisibleLineCap((c) => c + INITIAL_LINE_CAP)}
                    className="rounded-lg border border-violet-500/35 bg-violet-500/12 px-3 py-1 font-semibold text-violet-700 transition-colors hover:bg-violet-500/20 dark:text-violet-300"
                  >
                    Hiển thị thêm {INITIAL_LINE_CAP} dòng (còn{' '}
                    {totalFileLines - cumulativeLinesRendered} dòng)
                  </button>
                  <button
                    type="button"
                    onClick={() => setVisibleLineCap(totalFileLines + 100)}
                    className="rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-surface-2)] px-3 py-1 font-medium text-[var(--text-secondary)] transition-colors hover:text-[var(--text-primary)]"
                  >
                    Hiện toàn bộ
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      </main>
    );
  }
);

DiffWorkspace.displayName = 'DiffWorkspace';

// ============================================================================
// Inline Human Comment Composer (`+` Gutter Action)
// ============================================================================

const InlineCommentComposer: React.FC<{
  line: number;
  side: 'RIGHT' | 'LEFT';
  stickyStyle: React.CSSProperties;
  onSubmit: (severity: FindingSeverity, message: string) => Promise<void>;
  onCancel: () => void;
}> = ({ line, side, stickyStyle, onSubmit, onCancel }) => {
  const [message, setMessage] = useState('');
  const [severity, setSeverity] = useState<FindingSeverity>('medium');
  const [saving, setSaving] = useState(false);

  const handleSave = async () => {
    const trimmed = message.trim();
    if (!trimmed || saving) return;
    setSaving(true);
    try {
      await onSubmit(severity, trimmed);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      style={stickyStyle}
      className="sticky left-0 z-10 border-y border-sky-500/35 bg-[var(--bg-canvas)]/95 px-4 py-3 font-sans"
    >
      <div className="prism-card mx-auto max-w-4xl rounded-xl border-sky-500/35 p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-sky-700 dark:text-sky-300">
            <MessageSquarePlus className="h-3.5 w-3.5" />
            <span>Thêm nhận xét thủ công tại dòng {line}</span>
            <span className="font-mono text-[10px] font-normal text-[var(--text-muted)]">
              ({side === 'LEFT' ? 'Bản cũ' : 'Bản mới'})
            </span>
          </div>

          <div className="flex items-center gap-1">
            {MANUAL_SEVERITIES.map((sev) => {
              const meta = SEVERITY_META[sev];
              const active = severity === sev;
              return (
                <button
                  key={sev}
                  type="button"
                  onClick={() => setSeverity(sev)}
                  className={`rounded-md border px-2 py-0.5 text-[10px] font-semibold transition-colors ${
                    active
                      ? meta.badgeClass
                      : 'border-[var(--border-hairline)] bg-[var(--bg-surface)] text-[var(--text-muted)] hover:text-[var(--text-secondary)]'
                  }`}
                >
                  {meta.label}
                </button>
              );
            })}
          </div>
        </div>

        <textarea
          autoFocus
          rows={3}
          value={message}
          onChange={(e) => setMessage(e.target.value)}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
              e.preventDefault();
              void handleSave();
            } else if (e.key === 'Escape') {
              e.preventDefault();
              onCancel();
            }
          }}
          placeholder="Viết nhận xét review cho dòng code này (hỗ trợ `code` và **in đậm**)... Nhấn ⌘↵ để lưu & chốt ngay."
          className="mt-2 w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-canvas)] p-2.5 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-sky-500/60 focus:outline-none"
        />

        <div className="mt-2 flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={onCancel}
            className="rounded-lg border border-[var(--border-hairline)] px-3 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
          >
            Hủy
          </button>
          <button
            type="button"
            disabled={saving || !message.trim()}
            onClick={() => void handleSave()}
            className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/40 bg-emerald-500/15 px-3 py-1 text-[11px] font-semibold text-emerald-700 transition-colors hover:bg-emerald-500/25 disabled:opacity-45 dark:text-emerald-300"
          >
            {saving ? <Loader2 className="h-3 w-3 animate-spin" /> : <Check className="h-3 w-3" />}
            <span>⌘↵ Lưu &amp; Chấp nhận</span>
          </button>
        </div>
      </div>
    </div>
  );
};

// ============================================================================
// Memoized Unified & Split Diff Line Rows (Zero re-render during finding triage)
// ============================================================================

const UnifiedDiffLineRow = React.memo<{
  line: DiffLine;
  rowKey: string;
  tokens: SyntaxToken[];
  highlighted: boolean;
  wrapLines: boolean;
  onStartComment: (lineNum: number, side: 'RIGHT' | 'LEFT', rowKey: string) => void;
}>(({ line, rowKey, tokens, highlighted, wrapLines, onStartComment }) => {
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
  const commentSide: 'RIGHT' | 'LEFT' =
    line.type === 'del' || line.newLineNumber === null ? 'LEFT' : 'RIGHT';
  const commentLine = commentSide === 'LEFT' ? line.oldLineNumber : line.newLineNumber;

  return (
    <div
      data-diff-line={dataLine}
      className={`group flex items-stretch transition-colors hover:bg-[var(--bg-hover)] ${
        wrapLines ? 'w-full' : 'min-w-max'
      } ${rowBg} ${
        highlighted ? 'ring-1 ring-inset ring-violet-500/70 bg-violet-500/15' : ''
      }`}
    >
      <span
        className={`relative w-12 shrink-0 select-none border-r border-[var(--border-hairline)]/50 px-2 text-right text-[11px] tabular-nums ${gutterClass}`}
      >
        {commentLine !== null && (
          <button
            type="button"
            onClick={() => onStartComment(commentLine, commentSide, rowKey)}
            title={`Thêm nhận xét tại dòng ${commentLine}`}
            className="absolute left-1 top-1/2 flex h-4 w-4 -translate-y-1/2 items-center justify-center rounded bg-sky-500 text-white opacity-0 shadow-sm transition-opacity hover:bg-sky-600 group-hover:opacity-100 focus:opacity-100"
          >
            <Plus className="h-3 w-3 stroke-[2.5]" />
          </button>
        )}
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
      <code
        className={`min-w-0 flex-1 pr-6 text-[var(--text-primary)] ${
          wrapLines ? 'whitespace-pre-wrap break-words' : 'whitespace-pre'
        }`}
      >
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
  rowKey: string;
  highlighted: boolean;
  primaryLine: number;
  wrapLines: boolean;
  onStartComment: (lineNum: number, side: 'RIGHT' | 'LEFT', rowKey: string) => void;
}>(({ row, rowKey, highlighted, primaryLine, wrapLines, onStartComment }) => {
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
    const commentSide: 'LEFT' | 'RIGHT' = side === 'left' ? 'LEFT' : 'RIGHT';
    const sign = isAdd ? '+' : isDel ? '-' : ' ';

    return (
      <div
        className={`group/cell flex min-w-0 flex-1 items-stretch transition-colors hover:bg-[var(--bg-hover)] ${bg}`}
      >
        <span
          className={`relative w-11 shrink-0 select-none border-r border-[var(--border-hairline)]/40 px-1.5 text-right text-[11px] tabular-nums ${gutter}`}
        >
          {lineNum !== null && (
            <button
              type="button"
              onClick={() => onStartComment(lineNum, commentSide, rowKey)}
              title={`Thêm nhận xét tại dòng ${lineNum}`}
              className="absolute left-0.5 top-1/2 flex h-4 w-4 -translate-y-1/2 items-center justify-center rounded bg-sky-500 text-white opacity-0 shadow-sm transition-opacity hover:bg-sky-600 group-hover/cell:opacity-100 focus:opacity-100"
            >
              <Plus className="h-3 w-3 stroke-[2.5]" />
            </button>
          )}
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
        <div className={`min-w-0 flex-1 ${wrapLines ? '' : 'overflow-x-auto'}`}>
          <code
            className={`block pr-3 text-[var(--text-primary)] ${
              wrapLines ? 'whitespace-pre-wrap break-words' : 'whitespace-pre'
            }`}
          >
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
// Inline Finding Card (Properly Memoized — Stable Callback Props Only!)
// ============================================================================

interface InlineFindingCardProps {
  finding: Finding;
  focused: boolean;
  isAnchored: boolean;
  manualExpanded: boolean;
  onToggleExpand: (findingId: string) => void;
  sameRulePendingCount: number;
  batchBusy: boolean;
  onFocus: (findingId: string) => void;
  onUpdate: (
    findingId: string,
    patch: {
      decision?: FindingDecision;
      editedMessage?: string;
      falsePositiveReason?: string;
      suppressionScope?: SuppressionScope;
    }
  ) => Promise<void>;
  onDeleteManual: (findingId: string) => Promise<void>;
  onBatchUpdateRule: (ruleId: string, decision: FindingDecision) => void;
  onPeekFile: (filePath: string, line: number, title?: string, subtitle?: string) => void;
  onCreateRule: (finding: Finding) => void;
  onCopySuccess: (label: string) => void;
}

const InlineFindingCard: React.FC<InlineFindingCardProps> = React.memo(
  ({
    finding,
    focused,
    isAnchored,
    manualExpanded,
    onToggleExpand,
    sameRulePendingCount,
    batchBusy,
    onFocus,
    onUpdate,
    onDeleteManual,
    onBatchUpdateRule,
    onPeekFile,
    onCreateRule,
    onCopySuccess
  }) => {
    const [editing, setEditing] = useState(false);
    const [draftMsg, setDraftMsg] = useState(finding.editedMessage ?? finding.message);
    const [reportingFp, setReportingFp] = useState(false);
    const [fpScope, setFpScope] = useState<SuppressionScope>('line');
    const [fpReason, setFpReason] = useState('');
    const [moreOpen, setMoreOpen] = useState(false);
    const [busy, setBusy] = useState(false);
    const moreRef = useRef<HTMLDivElement | null>(null);

    useEffect(() => {
      setDraftMsg(finding.editedMessage ?? finding.message);
    }, [finding.editedMessage, finding.message]);

    useEffect(() => {
      if (!moreOpen) return;
      const onDocClick = (e: MouseEvent) => {
        if (moreRef.current && !moreRef.current.contains(e.target as Node)) {
          setMoreOpen(false);
        }
      };
      window.addEventListener('mousedown', onDocClick);
      return () => window.removeEventListener('mousedown', onDocClick);
    }, [moreOpen]);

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
            onFocus(finding.id);
            onToggleExpand(finding.id);
          }}
          role="button"
          tabIndex={0}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              onFocus(finding.id);
              onToggleExpand(finding.id);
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
              {finding.source === 'human' ? sourceMeta.label : finding.ruleId}
            </span>
            <span className="truncate font-medium text-[var(--text-primary)]">
              {renderInlineMarkdown(finding.title)}
            </span>
            {finding.shadow && (
              <span
                className="shrink-0 rounded border border-dashed border-amber-500/45 bg-amber-500/[0.08] px-1.5 py-0 text-[9.5px] font-semibold text-amber-700 dark:text-amber-300"
                title="Chế độ Shadow — không ảnh hưởng điểm PR hay mặc định đẩy GitHub"
              >
                Shadow
              </span>
            )}
            {finding.source === 'human' && finding.carriedOverStatus && (
              <span
                className={`shrink-0 rounded border px-1.5 py-0 text-[9.5px] font-semibold ${
                  finding.carriedOverStatus === 'line-changed'
                    ? 'border-amber-500/35 bg-amber-500/12 text-amber-700 dark:text-amber-300'
                    : 'border-rose-500/35 bg-rose-500/12 text-rose-700 dark:text-rose-300'
                }`}
              >
                {finding.carriedOverStatus === 'line-changed'
                  ? 'Dòng đã sửa — cần kiểm tra lại'
                  : 'Chưa sửa từ vòng trước'}
              </span>
            )}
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
      suppressionScope?: SuppressionScope;
    }) => {
      setBusy(true);
      try {
        await onUpdate(finding.id, patch);
      } finally {
        setBusy(false);
      }
    };

    const dup = finding.duplicateMatch;
    const rawSuggestion = finding.suggestion || finding.githubSuggestion?.replacement || '';
    const cleanedSuggestion = rawSuggestion ? stripCodeFences(rawSuggestion) : '';
    const hideCategoryPill =
      (finding.category === 'ast' && finding.source === 'ast-100') || finding.source === 'human';

    return (
      <article
        id={`finding-card-${finding.id}`}
        data-finding-id={finding.id}
        onClick={() => onFocus(finding.id)}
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
            {/* Source Badge */}
            <span
              className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 font-mono text-[10px] font-semibold ${sourceMeta.badgeClass}`}
            >
              {finding.source === 'ast-100' && <ShieldCheck className="h-3 w-3" />}
              {finding.source === 'repo-dna' && <Dna className="h-3 w-3" />}
              {(finding.source === 'claude-cli' || finding.source === 'codex-cli') && (
                <Sparkles className="h-3 w-3" />
              )}
              {finding.source === 'human' && <User className="h-3 w-3" />}
              {sourceMeta.label}
            </span>

            {/* Severity Badge */}
            <span
              className={`inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[10px] font-semibold ${severityMeta.badgeClass}`}
            >
              <span className={`h-1.5 w-1.5 rounded-full ${severityMeta.dotClass}`} />
              {severityMeta.label}
            </span>

            {/* Category */}
            {!hideCategoryPill && (
              <span className="rounded-md bg-[var(--bg-surface-2)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--text-secondary)]">
                {CATEGORY_LABEL[finding.category]}
              </span>
            )}

            {/* Rule ID */}
            {finding.source !== 'human' && (
              <span className="font-mono text-[10px] text-[var(--text-muted)]">
                {finding.ruleId}
              </span>
            )}

            {/* Shadow Mode Indicator */}
            {finding.shadow && (
              <span
                className="rounded-md border border-dashed border-amber-500/45 bg-amber-500/[0.08] px-1.5 py-0.5 text-[10px] font-semibold text-amber-700 dark:text-amber-300"
                title="Rule đang chạy chế độ Shadow — chỉ theo dõi độ chính xác, không trừ điểm PR và không mặc định đẩy lên GitHub"
              >
                Shadow
              </span>
            )}

            {/* Carried-Over Human Comment Status */}
            {finding.source === 'human' && finding.carriedOverStatus && (
              <span
                className={`rounded-md border px-1.5 py-0.5 text-[10px] font-semibold ${
                  finding.carriedOverStatus === 'line-changed'
                    ? 'border-amber-500/35 bg-amber-500/12 text-amber-700 dark:text-amber-300'
                    : 'border-rose-500/35 bg-rose-500/12 text-rose-700 dark:text-rose-300'
                }`}
              >
                {finding.carriedOverStatus === 'line-changed'
                  ? 'Dòng đã sửa — cần kiểm tra lại'
                  : 'Chưa sửa từ vòng trước'}
              </span>
            )}
          </div>

          <div className="flex items-center gap-2 text-[10px] text-[var(--text-muted)]">
            {/* Show line number ONLY on unanchored file-level cards */}
            {!isAnchored && finding.line > 0 && (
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
                  onToggleExpand(finding.id);
                }}
                className="rounded px-1.5 py-0.5 text-[10px] font-medium text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                Thu gọn
              </button>
            )}
          </div>
        </div>

        {/* Title & Explanation */}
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
                className="rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface-2)] px-2.5 py-1 text-[11px] font-semibold text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
              >
                Lưu
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={async () => {
                  await runPatch({ editedMessage: draftMsg.trim(), decision: 'accepted' });
                  setEditing(false);
                }}
                className="inline-flex items-center gap-1 rounded-lg border border-emerald-500/40 bg-emerald-500/15 px-3 py-1 text-[11px] font-semibold text-emerald-700 hover:bg-emerald-500/25 dark:text-emerald-300"
              >
                <Check className="h-3 w-3" />
                Lưu &amp; Chấp nhận
              </button>
            </div>
          </div>
        ) : (
          <p className="mt-1 whitespace-pre-line text-xs leading-relaxed text-[var(--text-secondary)]">
            {renderInlineMarkdown(finding.editedMessage ?? finding.message)}
          </p>
        )}

        {/* Duplicate Match Comparison Strip */}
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

        {/* Concrete Code Suggestion Box */}
        {cleanedSuggestion && (() => {
          const isSingleLineProse =
            !cleanedSuggestion.includes('\n') &&
            cleanedSuggestion.includes('`') &&
            !/^(import|export|const|let|var|return|this\.|@|<)/.test(cleanedSuggestion);
          return (
            <div className="mt-3 overflow-hidden rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-code)]">
              <div className="flex items-center justify-between border-b border-[var(--border-hairline)] px-2.5 py-1 text-[10px] text-[var(--text-muted)]">
                <div className="flex items-center gap-1.5">
                  <span className="font-medium text-emerald-700 dark:text-emerald-300">
                    Gợi ý sửa nhanh
                  </span>
                  {finding.githubSuggestion && (
                    <span
                      className="inline-flex items-center gap-0.5 rounded-full border border-emerald-500/35 bg-emerald-500/15 px-1.5 py-0 text-[9.5px] font-semibold text-emerald-700 dark:text-emerald-300"
                      title="Khi đẩy lên GitHub, PR sẽ hiển thị nút Commit suggestion 1-click"
                    >
                      <Sparkles className="h-2.5 w-2.5" />
                      1-click Commit
                    </span>
                  )}
                </div>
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

        {/* Inline Scoped False Positive Form */}
        {reportingFp && (
          <div
            onClick={(e) => e.stopPropagation()}
            className="mt-3 flex flex-col gap-2 rounded-lg border border-rose-500/30 bg-rose-500/[0.06] p-2.5"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1">
                <span className="mr-0.5 text-[10.5px] font-semibold text-rose-700 dark:text-rose-300">
                  Phạm vi bỏ qua:
                </span>
                {FP_SCOPES.map((scope) => {
                  const meta = SUPPRESSION_SCOPE_META[scope];
                  const active = fpScope === scope;
                  return (
                    <button
                      key={scope}
                      type="button"
                      onClick={() => setFpScope(scope)}
                      title={meta.description}
                      className={`rounded-md border px-2 py-0.5 text-[10.5px] font-semibold transition-colors ${
                        active
                          ? meta.badgeClass
                          : 'border-[var(--border-hairline)] bg-[var(--bg-surface)] text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                      }`}
                    >
                      {meta.label}
                    </button>
                  );
                })}
              </div>

              <button
                type="button"
                onClick={() => {
                  void navigator.clipboard.writeText(`// prism-ignore-next-line ${finding.ruleId}`);
                  onCopySuccess('Đã copy // prism-ignore-next-line');
                }}
                className="inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-2 py-0.5 font-mono text-[10px] text-[var(--text-secondary)] transition-colors hover:border-violet-500/35 hover:text-[var(--text-primary)]"
                title={`Copy "// prism-ignore-next-line ${finding.ruleId}"`}
              >
                <Copy className="h-2.5 w-2.5" />
                Copy // prism-ignore-next-line
              </button>
            </div>

            <div className="flex items-center gap-2">
              <AlertOctagon className="h-3.5 w-3.5 shrink-0 text-rose-700 dark:text-rose-400" />
              <input
                type="text"
                value={fpReason}
                onChange={(e) => setFpReason(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !busy) {
                    e.preventDefault();
                    void (async () => {
                      await runPatch({
                        decision: 'false-positive',
                        suppressionScope: fpScope,
                        falsePositiveReason: fpReason.trim() || 'Người review đánh dấu báo sai'
                      });
                      setReportingFp(false);
                      setFpReason('');
                    })();
                  } else if (e.key === 'Escape') {
                    e.preventDefault();
                    setReportingFp(false);
                  }
                }}
                placeholder="Lý do báo sai để lần sau không lặp lại (tùy chọn)..."
                className="min-w-0 flex-1 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-2 py-1 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-rose-500/50 focus:outline-none"
              />
              <button
                type="button"
                disabled={busy}
                onClick={async () => {
                  await runPatch({
                    decision: 'false-positive',
                    suppressionScope: fpScope,
                    falsePositiveReason: fpReason.trim() || 'Người review đánh dấu báo sai'
                  });
                  setReportingFp(false);
                  setFpReason('');
                }}
                className="shrink-0 rounded-md bg-rose-500/20 px-2.5 py-1 text-[11px] font-semibold text-rose-700 hover:bg-rose-500/30 dark:text-rose-300"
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
          </div>
        )}

        {/* Decluttered Action Bar: 3 Primary Buttons + `⋯` Secondary Dropdown */}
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

            {finding.decision === 'pending' && sameRulePendingCount >= 2 && (
              <button
                type="button"
                disabled={batchBusy}
                onClick={(e) => {
                  e.stopPropagation();
                  onBatchUpdateRule(finding.ruleId, 'accepted');
                }}
                className="inline-flex items-center gap-1 rounded-lg border border-emerald-500/25 bg-emerald-500/10 px-2.5 py-1 text-[11px] font-semibold text-emerald-700 transition-colors hover:bg-emerald-500/20 disabled:opacity-50 dark:text-emerald-300"
                title={`Chốt toàn bộ ${sameRulePendingCount} lỗi đang chờ của rule ${finding.ruleId}`}
              >
                <CheckCheck className="h-3.5 w-3.5" />
                <span>Chốt cả {sameRulePendingCount} cùng rule</span>
              </button>
            )}
          </div>

          {/* Secondary Actions Dropdown (`⋯`) */}
          <div className="relative" ref={moreRef}>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                setMoreOpen((v) => !v);
              }}
              title="Thao tác khác (Sửa, Báo sai, Tạo Rule...)"
              className="flex h-7 w-7 items-center justify-center rounded-lg border border-transparent text-[var(--text-muted)] transition-colors hover:border-[var(--border-hairline)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <MoreHorizontal className="h-4 w-4" />
            </button>

            {moreOpen && (
              <div
                onClick={(e) => e.stopPropagation()}
                className="prism-modal animate-fade-slide-up absolute bottom-8 right-0 z-40 w-48 rounded-xl p-1"
              >
                <button
                  type="button"
                  onClick={() => {
                    setMoreOpen(false);
                    setEditing((v) => !v);
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)]"
                >
                  <Edit3 className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                  <span>Sửa nội dung</span>
                </button>

                {finding.source !== 'human' && (
                  <button
                    type="button"
                    onClick={() => {
                      setMoreOpen(false);
                      setReportingFp((v) => !v);
                    }}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)]"
                  >
                    <Flag className="h-3.5 w-3.5 text-rose-600 dark:text-rose-400" />
                    <span>Báo sai (False Positive)</span>
                  </button>
                )}

                {finding.decision === 'pending' && sameRulePendingCount >= 2 && (
                  <button
                    type="button"
                    disabled={batchBusy}
                    onClick={() => {
                      setMoreOpen(false);
                      onBatchUpdateRule(finding.ruleId, 'dismissed');
                    }}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-50"
                  >
                    <XCircle className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                    <span>Bỏ qua cả {sameRulePendingCount} cùng rule</span>
                  </button>
                )}

                <button
                  type="button"
                  onClick={() => {
                    setMoreOpen(false);
                    onCreateRule(finding);
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-violet-700 transition-colors hover:bg-violet-500/12 dark:text-violet-300"
                >
                  <BookPlus className="h-3.5 w-3.5" />
                  <span>Tạo Rule từ lỗi này</span>
                </button>

                {finding.source === 'human' && (
                  <>
                    <div className="my-1 border-t border-[var(--border-hairline)]" />
                    <button
                      type="button"
                      disabled={busy}
                      onClick={async () => {
                        setMoreOpen(false);
                        setBusy(true);
                        try {
                          await onDeleteManual(finding.id);
                        } finally {
                          setBusy(false);
                        }
                      }}
                      className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-rose-700 transition-colors hover:bg-rose-500/12 dark:text-rose-300"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                      <span>Xóa nhận xét</span>
                    </button>
                  </>
                )}
              </div>
            )}
          </div>
        </div>
      </article>
    );
  }
);

InlineFindingCard.displayName = 'InlineFindingCard';

// ============================================================================
// Synced Existing GitHub PR Thread Card (Collapsible, Zero Clutter)
// ============================================================================

const GitHubThreadCard: React.FC<{ comment: GitHubReviewComment }> = React.memo(({ comment }) => {
  const [expanded, setExpanded] = useState(!comment.isResolved);
  const [repliesOpen, setRepliesOpen] = useState(false);
  const replies = comment.replies ?? [];

  return (
    <div
      className={`rounded-lg border transition-colors ${
        comment.isResolved
          ? 'border-[var(--border-hairline)] bg-[var(--bg-surface)]/75 opacity-85 hover:opacity-100'
          : 'border-sky-500/30 bg-sky-500/[0.05]'
      }`}
    >
      <div className="flex items-center justify-between gap-2 px-3 py-1.5 text-[11px]">
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
        >
          {expanded ? (
            <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
          )}
          <GitPullRequest className="h-3 w-3 shrink-0 text-sky-700 dark:text-sky-300" />
          <span className="font-mono font-semibold text-[var(--text-primary)]">
            @{comment.author}
          </span>
          <span className="text-[var(--text-muted)]">·</span>
          {comment.isResolved ? (
            <span className="shrink-0 rounded-full bg-emerald-500/14 px-1.5 py-0 text-[10px] font-semibold text-emerald-700 dark:text-emerald-300">
              Đã giải quyết ✓
            </span>
          ) : (
            <span className="shrink-0 rounded-full bg-sky-500/15 px-1.5 py-0 text-[10px] font-semibold text-sky-700 dark:text-sky-300">
              Đang mở
            </span>
          )}
          {comment.isOutdated && (
            <span className="shrink-0 rounded bg-[var(--bg-surface-2)] px-1.5 py-0 text-[9.5px] text-[var(--text-muted)]">
              Outdated
            </span>
          )}
          {!expanded && (
            <span className="truncate text-[11px] text-[var(--text-muted)]">
              — {comment.body}
            </span>
          )}
        </button>

        <div className="flex shrink-0 items-center gap-2 text-[10px] text-[var(--text-muted)]">
          {replies.length > 0 && (
            <span className="inline-flex items-center gap-1 font-mono tabular-nums">
              <MessageSquare className="h-3 w-3" />
              {replies.length}
            </span>
          )}
          {comment.createdAt && <span>{formatRelativeTime(comment.createdAt)}</span>}
          {comment.url && (
            <button
              type="button"
              onClick={() => void openExternalUrl(comment.url!)}
              title="Mở thread này trên GitHub"
              className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 font-medium text-sky-700 transition-colors hover:bg-sky-500/15 dark:text-sky-300"
            >
              <span>GitHub</span>
              <ExternalLink className="h-2.5 w-2.5" />
            </button>
          )}
        </div>
      </div>

      {expanded && (
        <div className="border-t border-[var(--border-hairline)]/70 px-3 py-2 text-xs text-[var(--text-secondary)]">
          <p className="whitespace-pre-line leading-relaxed">
            {renderInlineMarkdown(comment.body)}
          </p>

          {replies.length > 0 && (
            <div className="mt-2">
              <button
                type="button"
                onClick={() => setRepliesOpen((v) => !v)}
                className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10.5px] font-medium text-sky-700 hover:bg-sky-500/12 dark:text-sky-300"
              >
                {repliesOpen ? (
                  <ChevronDown className="h-3 w-3" />
                ) : (
                  <ChevronRight className="h-3 w-3" />
                )}
                <span>
                  {repliesOpen ? 'Ẩn phản hồi' : `Xem ${replies.length} phản hồi`}
                </span>
              </button>

              {repliesOpen && (
                <div className="mt-1.5 flex flex-col gap-1.5 border-l-2 border-sky-500/25 pl-3">
                  {replies.map((r, idx) => (
                    <div key={`${comment.id}-r-${idx}`} className="text-[11px]">
                      <div className="flex items-center gap-1.5 text-[10px]">
                        <span className="font-mono font-semibold text-[var(--text-primary)]">
                          @{r.author}
                        </span>
                        {r.createdAt && (
                          <span className="text-[var(--text-muted)]">
                            · {formatRelativeTime(r.createdAt)}
                          </span>
                        )}
                      </div>
                      <p className="mt-0.5 whitespace-pre-line leading-snug text-[var(--text-secondary)]">
                        {renderInlineMarkdown(r.body)}
                      </p>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
});

GitHubThreadCard.displayName = 'GitHubThreadCard';
