import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { motion } from 'motion/react';
import { SPRING_BADGE } from './motion/PrismMotion';
import {
  AlertOctagon,
  AlertTriangle,
  ArrowLeftRight,
  ArrowRight,
  BookPlus,
  Brain,
  Check,
  CheckCheck,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Code2,
  Coins,
  Columns2,
  Copy,
  Dna,
  Edit3,
  ExternalLink,
  Eye,
  EyeOff,
  FileCode,
  FilePlus2,
  Filter,
  Flag,
  FoldVertical,
  FolderGit2,
  GitPullRequest,
  Loader2,
  MessageSquare,
  MessageSquareOff,
  MessageSquarePlus,
  MoreHorizontal,
  Plus,
  RotateCcw,
  Rows3,
  Scale,
  ShieldCheck,
  Sparkles,
  Trash2,
  UnfoldVertical,
  User,
  Wallet,
  Wand2,
  WrapText,
  X,
  XCircle
} from 'lucide-react';
import type {
  AiEstimateResponse,
  AngularUnit,
  AppliedLocalPatchSummary,
  CreateManualFindingRequest,
  DiffLine,
  EnvironmentStatus,
  Finding,
  FindingDecision,
  FindingSeverity,
  GitHubReviewComment,
  MovedCodeBlock,
  ParsedFileDiff,
  ReviewProvider,
  SuppressionScope
} from '@prism/shared';
import { apiClient, openExternalUrl } from '../api/client';
import { detectLanguage, tokenizeLine, type SyntaxToken } from '../utils/syntax';
import {
  buildImportSuggestion,
  CATEGORY_LABEL,
  fileBasename,
  formatCompactTokens,
  formatRelativeTime,
  formatUsd,
  formatVnd,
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
const FOCUS_EXPAND_PREF_KEY = 'prism-focus-expand-cards';
const LARGE_FILE_THRESHOLD = 300;
const INITIAL_LINE_CAP = 350;
const MANUAL_SEVERITIES: FindingSeverity[] = ['critical', 'high', 'medium', 'low'];
const FP_SCOPES: SuppressionScope[] = ['line', 'file', 'folder', 'repo'];

const STICKY_VIEWPORT_STYLE: React.CSSProperties = {
  width: 'var(--diff-viewport-w, 100%)'
};

/**
 * Quantize scroll-container width into discrete responsive tiers so live window
 * drag-resize and titlebar maximize/restore do NOT trigger per-pixel React
 * re-renders of DiffWorkspace. Sticky headers/cards bind directly to the
 * `--diff-viewport-w` CSS custom property for 0-frame compositor sync.
 */
function quantizeDiffViewportWidth(w: number): number {
  if (w <= 0) return 0;
  if (w < 430) return 400;
  if (w < 520) return 480;
  if (w < 600) return 560;
  if (w < 640) return 620;
  if (w < 680) return 660;
  if (w < 720) return 700;
  if (w < 740) return 730;
  if (w < 840) return 800;
  return 900;
}

function loadPreferredEditor(): 'vscode' | 'cursor' {
  try {
    return localStorage.getItem(EDITOR_PREF_KEY) === 'cursor' ? 'cursor' : 'vscode';
  } catch {
    return 'vscode';
  }
}

function loadFocusExpandMode(): boolean {
  try {
    const raw = localStorage.getItem(FOCUS_EXPAND_PREF_KEY);
    return raw === null ? true : raw === 'true';
  } catch {
    return true;
  }
}

function hasApplicableLocalFix(finding: Finding): boolean {
  if (finding.githubSuggestion !== undefined) return true;
  const withSuggestedCode = finding as Finding & { suggestedCode?: unknown };
  if (
    typeof withSuggestedCode.suggestedCode === 'string' &&
    withSuggestedCode.suggestedCode.trim().length > 0
  ) {
    return true;
  }
  return false;
}

function formatInlineIgnoreDirective(filePath: string, ruleId: string): string {
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.html') || lower.endsWith('.htm') || lower.endsWith('.svg')) {
    return `<!-- prism-ignore-next-line ${ruleId} -->`;
  }
  if (lower.endsWith('.css') || lower.endsWith('.scss') || lower.endsWith('.less')) {
    return `/* prism-ignore-next-line ${ruleId} */`;
  }
  return `// prism-ignore-next-line ${ruleId}`;
}

async function copyTextWithFallback(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fallback below when Clipboard API is denied in WebView/non-secure context
    }
  }
  if (typeof document === 'undefined') return false;
  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.top = '-9999px';
    textarea.style.left = '-9999px';
    document.body.appendChild(textarea);
    textarea.focus();
    textarea.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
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

interface MovedBlockMatch {
  block: MovedCodeBlock;
  blockIdx: number;
  side: 'old' | 'new';
}

function findMovedBlockForLine(line: DiffLine, blocks: MovedCodeBlock[]): MovedBlockMatch | null {
  if (blocks.length === 0) return null;
  if (line.type === 'del' && line.oldLineNumber !== null) {
    const ln = line.oldLineNumber;
    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i];
      if (ln >= b.oldStartLine && ln <= b.oldEndLine) {
        return { block: b, blockIdx: i, side: 'old' };
      }
    }
  } else if (line.type === 'add' && line.newLineNumber !== null) {
    const ln = line.newLineNumber;
    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i];
      if (ln >= b.newStartLine && ln <= b.newEndLine) {
        return { block: b, blockIdx: i, side: 'new' };
      }
    }
  }
  return null;
}

function findMovedBlockForSplitRow(
  row: SplitRow,
  blocks: MovedCodeBlock[]
): MovedBlockMatch | null {
  if (blocks.length === 0) return null;
  if (row.left && !row.right) {
    return findMovedBlockForLine(row.left.line, blocks);
  }
  if (row.right && !row.left) {
    return findMovedBlockForLine(row.right.line, blocks);
  }
  if (row.left && row.right && row.left.line.type === 'del' && row.right.line.type === 'add') {
    const lm = findMovedBlockForLine(row.left.line, blocks);
    const rm = findMovedBlockForLine(row.right.line, blocks);
    if (lm && rm && lm.blockIdx === rm.blockIdx) {
      return rm;
    }
  }
  return null;
}

function makeMovedBlockToggleKey(
  filePath: string,
  blockIdx: number,
  side: 'old' | 'new'
): string {
  return `${filePath}:moved:${blockIdx}:${side}`;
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
        anchorKeys.push(`L:${line.oldLineNumber}`);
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

// Module-level WeakMap cache so revisiting files or switching filter tabs is O(1)
const tokenizedHunksCache = new WeakMap<ParsedFileDiff, SyntaxToken[][][]>();

function isRecordEmpty(rec: Record<string, boolean>): boolean {
  for (const _ in rec) return false;
  return true;
}

// ============================================================================
// DiffWorkspace Component
// ============================================================================

export interface DiffWorkspaceProps {
  runId?: string;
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
  semanticDiff?: boolean;
  onToggleSemanticDiff?: () => void;
  highlightLineRequest?: {
    filePath: string;
    line: number;
    side?: 'LEFT' | 'RIGHT';
    seq: number;
  } | null;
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
  onDismissFilePending: (filePath: string) => void;
  onCreateRuleFromFinding: (finding: Finding) => void;
  onCopySuccess: (label: string) => void;
  batchBusy: boolean;
  appliedPatches?: Record<string, AppliedLocalPatchSummary>;
  applyingFindingId?: string | null;
  undoingPatchId?: string | null;
  onApplyLocalFix?: (finding: Finding) => void;
  onUndoLocalPatch?: (patchId: string, findingId: string) => void;
  onOpenInEditor?: (filePath: string, line?: number) => void;
  editorLabel?: string;
  onOpenAiBudget?: () => void;
  onOpenCrossExam?: () => void;
  onOpenPrHealer?: () => void;
  onOpenExport?: (tab?: 'github' | 'prompt') => void;
  totalRunFindingsCount?: number;
  allUnitsReviewed?: boolean;
  acceptedFindingsCount?: number;
  healthScore?: number;
}

export const DiffWorkspace: React.FC<DiffWorkspaceProps> = React.memo(
  ({
    runId,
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
    semanticDiff: semanticDiffProp,
    onToggleSemanticDiff,
    highlightLineRequest,
    onOpenBlastRadius,
    onPeekFile,
    onUpdateFinding,
    onCreateManualFinding,
    onDeleteManualFinding,
    onBatchUpdateRule,
    onAcceptFilePending,
    onDismissFilePending,
    onCreateRuleFromFinding,
    onCopySuccess,
    batchBusy,
    appliedPatches,
    applyingFindingId,
    undoingPatchId,
    onApplyLocalFix,
    onUndoLocalPatch,
    onOpenInEditor,
    editorLabel,
    onOpenAiBudget,
    onOpenCrossExam,
    onOpenPrHealer,
    onOpenExport,
    totalRunFindingsCount,
    allUnitsReviewed,
    acceptedFindingsCount,
    healthScore
  }) => {
    const scrollContainerRef = useRef<HTMLDivElement | null>(null);
    const aiPopoverRef = useRef<HTMLDivElement | null>(null);
    const editorMenuRef = useRef<HTMLDivElement | null>(null);
    const riskPopoverRef = useRef<HTMLDivElement | null>(null);
    const lastConsumedHighlightSeqRef = useRef<number | null>(null);

    const [viewportWidth, setViewportWidth] = useState<number>(0);
    const [wrapLines, setWrapLines] = useState<boolean>(false);
    const [preferredEditor, setPreferredEditor] = useState<'vscode' | 'cursor'>(() =>
      loadPreferredEditor()
    );
    const [focusExpandMode, setFocusExpandMode] = useState<boolean>(() => loadFocusExpandMode());
    const handleToggleFocusExpandMode = useCallback(() => {
      setFocusExpandMode((prev) => {
        const next = !prev;
        try {
          localStorage.setItem(FOCUS_EXPAND_PREF_KEY, String(next));
        } catch {
          // ignore
        }
        return next;
      });
    }, []);
    const [editorMenuOpen, setEditorMenuOpen] = useState(false);
    const [aiPopoverOpen, setAiPopoverOpen] = useState(false);
    const [aiCustomFocus, setAiCustomFocus] = useState('');
    const [unitAiEstimates, setUnitAiEstimates] = useState<
      Partial<Record<'claude-cli' | 'codex-cli' | 'both', AiEstimateResponse>>
    >({});
    const [loadingUnitEstimate, setLoadingUnitEstimate] = useState(false);
    const [riskPopoverOpen, setRiskPopoverOpen] = useState(false);
    const [expandedCleanHunks, setExpandedCleanHunks] = useState<Record<string, boolean>>({});
    const [expandedCleanRanges, setExpandedCleanRanges] = useState<Record<string, boolean>>({});
    const [expandedLineAccordions, setExpandedLineAccordions] = useState<Record<string, boolean>>(
      {}
    );
    const [expandedResolvedIds, setExpandedResolvedIds] = useState<Record<string, boolean>>({});
    const [internalSemanticDiff, setInternalSemanticDiff] = useState<boolean>(true);
    const [expandedFormatHunks, setExpandedFormatHunks] = useState<Record<string, boolean>>({});
    const [expandedMovedBlocks, setExpandedMovedBlocks] = useState<Record<string, boolean>>({});
    const [tempHighlightLine, setTempHighlightLine] = useState<number | null>(null);
    const [visibleLineCap, setVisibleLineCap] = useState<number>(INITIAL_LINE_CAP);

    const semanticDiffEnabled = semanticDiffProp ?? internalSemanticDiff;
    const handleToggleSemanticDiff = useCallback(() => {
      if (onToggleSemanticDiff) {
        onToggleSemanticDiff();
      } else {
        setInternalSemanticDiff((v) => !v);
      }
    }, [onToggleSemanticDiff]);

    // Human inline comment composer state
    const [commentComposer, setCommentComposer] = useState<{
      rowKey: string;
      line: number;
      side: 'RIGHT' | 'LEFT';
    } | null>(null);

    // Close popovers on outside click
    useEffect(() => {
      if (!aiPopoverOpen && !editorMenuOpen && !riskPopoverOpen) return;
      const onDocClick = (e: MouseEvent) => {
        if (aiPopoverOpen && aiPopoverRef.current && !aiPopoverRef.current.contains(e.target as Node)) {
          setAiPopoverOpen(false);
        }
        if (editorMenuOpen && editorMenuRef.current && !editorMenuRef.current.contains(e.target as Node)) {
          setEditorMenuOpen(false);
        }
        if (riskPopoverOpen && riskPopoverRef.current && !riskPopoverRef.current.contains(e.target as Node)) {
          setRiskPopoverOpen(false);
        }
      };
      window.addEventListener('mousedown', onDocClick);
      return () => window.removeEventListener('mousedown', onDocClick);
    }, [aiPopoverOpen, editorMenuOpen, riskPopoverOpen]);

    // Fetch exact per-unit AI token & USD cost estimates when the "Soi AI" popover opens
    useEffect(() => {
      if (!aiPopoverOpen || !runId || !unit?.id) return;
      let cancelled = false;
      setLoadingUnitEstimate(true);
      const providers = ['claude-cli', 'codex-cli', 'both'] as const;
      void Promise.all(
        providers.map((p) =>
          apiClient
            .estimateAiCost({
              mode: 'unit',
              runId,
              unitId: unit.id,
              provider: p,
              smartScope: false
            })
            .then((res) => [p, res] as const)
            .catch(() => [p, null] as const)
        )
      )
        .then((entries) => {
          if (cancelled) return;
          const next: Partial<Record<'claude-cli' | 'codex-cli' | 'both', AiEstimateResponse>> = {};
          for (const [p, res] of entries) {
            if (res) next[p] = res;
          }
          setUnitAiEstimates(next);
        })
        .finally(() => {
          if (!cancelled) setLoadingUnitEstimate(false);
        });
      return () => {
        cancelled = true;
      };
    }, [aiPopoverOpen, runId, unit?.id]);

    const hasActiveUnit = Boolean(unit && unit.files.length > 0);

    // Sync `--diff-viewport-w` directly on the scroll DOM element (0ms CSS sync, zero React lag)
    // and only update React state when crossing a discrete responsive layout tier.
    useEffect(() => {
      const el = scrollContainerRef.current;
      if (!el) return;
      const update = () => {
        const w = el.clientWidth;
        if (w > 0) {
          el.style.setProperty('--diff-viewport-w', `${w}px`);
        }
        const tier = quantizeDiffViewportWidth(w);
        setViewportWidth((prev) => (prev === tier ? prev : tier));
      };
      update();
      const ro = new ResizeObserver(update);
      ro.observe(el);
      return () => ro.disconnect();
    }, [hasActiveUnit]);

    // Reset per-file ephemeral UI state on run/unit/file switch ONLY when non-empty (zero wasted double-render!)
    useEffect(() => {
      setRiskPopoverOpen((prev) => (prev ? false : prev));
      setAiPopoverOpen((prev) => (prev ? false : prev));
      setAiCustomFocus((prev) => (prev ? '' : prev));
      setUnitAiEstimates((prev) => (Object.keys(prev).length === 0 ? prev : {}));
      setExpandedCleanHunks((prev) => (isRecordEmpty(prev) ? prev : {}));
      setExpandedCleanRanges((prev) => (isRecordEmpty(prev) ? prev : {}));
      setExpandedLineAccordions((prev) => (isRecordEmpty(prev) ? prev : {}));
      setExpandedResolvedIds((prev) => (isRecordEmpty(prev) ? prev : {}));
      setExpandedFormatHunks((prev) => (isRecordEmpty(prev) ? prev : {}));
      setExpandedMovedBlocks((prev) => (isRecordEmpty(prev) ? prev : {}));
      setTempHighlightLine((prev) => (prev === null ? prev : null));
      setCommentComposer((prev) => (prev === null ? prev : null));
      setVisibleLineCap((prev) => (prev === INITIAL_LINE_CAP ? prev : INITIAL_LINE_CAP));
    }, [runId, unit?.id, selectedFilePath]);

    const activeFile: ParsedFileDiff | null = useMemo(() => {
      if (!unit || unit.files.length === 0) return null;
      if (selectedFilePath) {
        const found = unit.files.find((f) => f.path === selectedFilePath);
        if (found) return found;
      }
      return unit.files[0];
    }, [unit, selectedFilePath]);

    const movedBlocks = useMemo<MovedCodeBlock[]>(
      () => activeFile?.movedBlocks ?? [],
      [activeFile]
    );

    const formatOnlyHunkSet = useMemo(
      () => new Set<number>(activeFile?.formatOnlyHunkIndices ?? []),
      [activeFile]
    );

    const hasSemanticNoise = movedBlocks.length > 0 || formatOnlyHunkSet.size > 0;

    const allMovedBlocksVisible = useMemo(() => {
      if (!activeFile || movedBlocks.length === 0) return false;
      if (!semanticDiffEnabled) return true;
      return movedBlocks.every(
        (_, idx) =>
          Boolean(expandedMovedBlocks[makeMovedBlockToggleKey(activeFile.path, idx, 'old')]) &&
          Boolean(expandedMovedBlocks[makeMovedBlockToggleKey(activeFile.path, idx, 'new')])
      );
    }, [activeFile, movedBlocks, semanticDiffEnabled, expandedMovedBlocks]);

    // Pre-tokenize ALL lines of activeFile ONCE per ParsedFileDiff (WeakMap-cached across revisits!)
    const tokenizedHunks = useMemo<SyntaxToken[][][]>(() => {
      if (!activeFile) return [];
      const cached = tokenizedHunksCache.get(activeFile);
      if (cached) return cached;
      const lang = detectLanguage(activeFile.path);
      const computed = activeFile.hunks.map((hunk) =>
        hunk.lines.map((line) => tokenizeLine(line.content, lang))
      );
      tokenizedHunksCache.set(activeFile, computed);
      return computed;
    }, [activeFile]);

    const isTooNarrowForSplit = viewportWidth > 0 && viewportWidth < 680;
    const effectiveDiffViewMode: 'unified' | 'split' =
      diffViewMode === 'split' && isTooNarrowForSplit ? 'unified' : diffViewMode;

    // Lazy Split Compute: ONLY compute splitHunks when rendering split diff
    const splitHunks = useMemo<SplitRow[][]>(() => {
      if (!activeFile || effectiveDiffViewMode !== 'split') return [];
      return activeFile.hunks.map((hunk, hIdx) =>
        buildSplitRows(hunk.lines, tokenizedHunks[hIdx] ?? [])
      );
    }, [activeFile, tokenizedHunks, effectiveDiffViewMode]);

    // Pure newly added file in Split Diff mode (left side has no old/deleted lines at all)
    const isPureAddedSplitFile = useMemo(() => {
      if (!activeFile || effectiveDiffViewMode !== 'split' || activeFile.status !== 'added') {
        return false;
      }
      return (
        splitHunks.length > 0 &&
        splitHunks.some((rows) => rows.length > 0) &&
        splitHunks.every((rows) => rows.every((r) => r.left === null))
      );
    }, [activeFile, effectiveDiffViewMode, splitHunks]);

    // Total diff line count for chunked large-file rendering
    const totalFileLines = useMemo(() => {
      if (!activeFile) return 0;
      let count = 0;
      for (const h of activeFile.hunks) count += h.lines.length;
      return count;
    }, [activeFile]);

    // Pre-compute pending count per ruleId across the entire run (excluding shadow findings for bulk rule buttons)
    const pendingByRuleId = useMemo(() => {
      const map = new Map<string, number>();
      for (const f of findings) {
        if (f.shadow || f.decision !== 'pending') continue;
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
        if (f.shadow) continue;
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
      () => fileFindings.filter((f) => !f.shadow && f.decision === 'pending').length,
      [fileFindings]
    );

    const focusedIndex = useMemo(() => {
      if (!focusedFindingId || fileFindings.length === 0) return -1;
      return fileFindings.findIndex((f) => f.id === focusedFindingId);
    }, [fileFindings, focusedFindingId]);

    const activeExpandedFindingId = useMemo<string | null>(() => {
      if (fileFindings.length === 0) return null;
      if (focusedFindingId && fileFindings.some((f) => f.id === focusedFindingId)) {
        return focusedFindingId;
      }
      return fileFindings.find((f) => f.decision === 'pending')?.id ?? null;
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
        if (f.line > 0 && validKeys.has(preferredKey)) {
          const arr = byKey.get(preferredKey) ?? [];
          arr.push(f);
          byKey.set(preferredKey, arr);
        } else {
          // Never cross-fallback RIGHT findings to LEFT oldLineNumber (causes shifted anchors)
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

    // Auto-expand visibleLineCap if an unconsumed highlightLineRequest or focusedFindingId targets a later line
    useEffect(() => {
      if (!activeFile || totalFileLines <= LARGE_FILE_THRESHOLD) return;
      let targetLine: number | null = null;
      let targetSide: 'LEFT' | 'RIGHT' | null = null;
      const hasUnconsumedHighlight =
        Boolean(highlightLineRequest) &&
        highlightLineRequest!.filePath === activeFile.path &&
        highlightLineRequest!.seq !== lastConsumedHighlightSeqRef.current;

      if (hasUnconsumedHighlight) {
        targetLine = highlightLineRequest!.line;
        targetSide = highlightLineRequest!.side ?? null;
      } else if (focusedFindingId) {
        const found = fileFindings.find((f) => f.id === focusedFindingId);
        if (found && found.line > 0) {
          targetLine = found.line;
          targetSide = found.side ?? null;
        }
      }
      if (targetLine === null) return;

      let cumulative = 0;
      for (const hunk of activeFile.hunks) {
        for (const line of hunk.lines) {
          cumulative++;
          const matchesTarget =
            targetSide === 'LEFT'
              ? line.oldLineNumber === targetLine
              : targetSide === 'RIGHT'
                ? line.newLineNumber === targetLine
                : line.newLineNumber === targetLine || line.oldLineNumber === targetLine;
          if (matchesTarget) {
            if (cumulative > visibleLineCap) {
              setVisibleLineCap(cumulative + 120);
            }
            return;
          }
        }
      }
    }, [activeFile, totalFileLines, focusedFindingId, fileFindings, highlightLineRequest, visibleLineCap]);

    // Smooth scroll focused finding into view (never hijack an explicit highlightLineRequest jump!)
    useEffect(() => {
      if (!focusedFindingId || !scrollContainerRef.current) return;
      const hasRecentLineJump =
        Boolean(highlightLineRequest) &&
        highlightLineRequest!.filePath === activeFile?.path &&
        (lastConsumedHighlightSeqRef.current !== highlightLineRequest!.seq ||
          Date.now() - highlightLineRequest!.seq < 600);
      if (hasRecentLineJump) return;
      const timer = window.setTimeout(() => {
        const el = scrollContainerRef.current?.querySelector<HTMLElement>(
          `[data-finding-id="${CSS.escape(focusedFindingId)}"]`
        );
        if (el) {
          el.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
      }, 25);
      return () => window.clearTimeout(timer);
    }, [focusedFindingId, activeFile?.path, visibleLineCap, highlightLineRequest]);

    // Smooth scroll to specific line when jumping from Blast Radius / Diff Search / Inspector (consume once per seq!)
    useEffect(() => {
      if (
        !highlightLineRequest ||
        !activeFile ||
        highlightLineRequest.filePath !== activeFile.path ||
        lastConsumedHighlightSeqRef.current === highlightLineRequest.seq
      ) {
        return;
      }
      const reqSeq = highlightLineRequest.seq;
      const reqLine = highlightLineRequest.line;
      const reqSide = highlightLineRequest.side;
      setTempHighlightLine(reqLine);
      const timer = window.setTimeout(() => {
        const container = scrollContainerRef.current;
        const el =
          reqSide === 'LEFT'
            ? container?.querySelector<HTMLElement>(`[data-diff-old-line="${reqLine}"]`) ??
              container?.querySelector<HTMLElement>(`[data-diff-line="${reqLine}"]`)
            : container?.querySelector<HTMLElement>(`[data-diff-line="${reqLine}"]`) ??
              container?.querySelector<HTMLElement>(`[data-diff-old-line="${reqLine}"]`);
        if (el) {
          el.scrollIntoView({ behavior: 'smooth', block: 'center' });
          lastConsumedHighlightSeqRef.current = reqSeq;
        } else if (totalFileLines <= LARGE_FILE_THRESHOLD || visibleLineCap >= totalFileLines) {
          lastConsumedHighlightSeqRef.current = reqSeq;
        }
      }, 45);
      const clearTimer = window.setTimeout(() => setTempHighlightLine(null), 2400);
      return () => {
        window.clearTimeout(timer);
        window.clearTimeout(clearTimer);
      };
    }, [highlightLineRequest, activeFile, totalFileLines, visibleLineCap]);

    // Stable callbacks for React.memo children (zero inline arrows!)
    const handleToggleResolvedExpanded = useCallback((id: string) => {
      setExpandedResolvedIds((prev) => ({ ...prev, [id]: !prev[id] }));
    }, []);

    const handleStartComment = useCallback(
      (lineNum: number, side: 'RIGHT' | 'LEFT', rowKey: string) => {
        if (lineNum <= 0) return;
        setCommentComposer((prev) =>
          prev && prev.rowKey === rowKey && prev.side === side
            ? null
            : { rowKey, line: lineNum, side }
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
        const encodedPath = encodeURI(normalized).replace(/#/g, '%23').replace(/\?/g, '%3F');
        void openExternalUrl(`${editor}://file${encodedPath}:${Math.max(1, focusedLine)}`);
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
            Dùng phím <kbd className="rounded bg-[var(--bg-surface-2)] px-1 font-mono">j</kbd> /{' '}
            <kbd className="rounded bg-[var(--bg-surface-2)] px-1 font-mono">k</kbd> để duyệt nhanh qua các cụm component, service và constant.
          </p>
        </main>
      );
    }

    const risk = RISK_META[unit.riskTier];
    const externalCallers = unit.blastRadius.filter((c) => !c.inPr);
    const externalCallerCount = externalCallers.length;
    const brokenExternalCallerCount = externalCallers.filter((c) => c.compilerBroken).length;
    const isAiReviewingThisUnit = aiReviewingUnitId === unit.id;
    const stickyStyle = STICKY_VIEWPORT_STYLE;
    const isVeryNarrowDiffPane = viewportWidth > 0 && viewportWidth < 430;
    const isUltraCompactToolbar = viewportWidth > 0 && viewportWidth < 520;
    const isNarrowDiffPane = viewportWidth > 0 && viewportWidth < 600;
    const isCompactMovedBanner = viewportWidth > 0 && viewportWidth < 640;
    const isCompactDiffToolbar = viewportWidth > 0 && viewportWidth < 760;
    const displayFilePath = (() => {
      if (!activeFile) return '';
      const raw = activeFile.path;
      if (viewportWidth <= 0 || viewportWidth >= 900 || raw.length <= 42) return raw;
      const parts = raw.replace(/\\/g, '/').split('/').filter(Boolean);
      const base = parts[parts.length - 1] ?? raw;
      if (viewportWidth < 740 || parts.length <= 2) return base;
      const parent = parts[parts.length - 2];
      return parts.length > 2 ? `…/${parent}/${base}` : raw;
    })();
    const showHeaderClusterPill =
      viewportWidth > 0 && viewportWidth >= (externalCallerCount > 0 ? 840 : 720);
    const isCompactBlastBadge = viewportWidth > 0 && viewportWidth < 740;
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
          className="sticky left-0 z-10 bg-[var(--bg-canvas)]/92 px-4 py-2 font-sans"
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

      // Collapsed cards mode (`c` hotkey): slim inline marker pill with data-finding-id anchors
      if (cardsCollapsed) {
        const pendingInCluster = anchoredFindings.filter((f) => f.decision === 'pending').length;
        const containsFocused = anchoredFindings.some((f) => f.id === focusedFindingId);
        const primary = anchoredFindings.find((f) => f.id === focusedFindingId) ?? anchoredFindings[0];
        return (
          <div
            style={stickyStyle}
            data-finding-id={primary.id}
            className="sticky left-0 z-10 bg-[var(--bg-canvas)]/90 px-4 py-1 font-sans"
          >
            {anchoredFindings.map((f) =>
              f.id === primary.id ? null : (
                <span key={f.id} data-finding-id={f.id} className="sr-only" />
              )
            )}
            <button
              type="button"
              onClick={onToggleCardsCollapsed}
              className={`inline-flex items-center gap-2 rounded-md px-2.5 py-0.5 text-[11px] transition-colors ${
                containsFocused
                  ? 'bg-violet-500/14 text-[var(--text-primary)] ring-1 ring-violet-500/55'
                  : 'bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:bg-[var(--bg-surface-2)] hover:text-[var(--text-primary)]'
              }`}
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
          className="sticky left-0 z-10 bg-[var(--bg-canvas)]/95 px-4 py-2.5 font-sans"
        >
          <div className="mx-auto flex max-w-4xl flex-col gap-2">
            {isMulti && (
              <div className="flex items-center justify-between gap-2 rounded-lg bg-[var(--bg-surface-2)]/75 px-2.5 py-1 text-[11px]">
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
                    className="flex h-8 w-full items-center justify-between gap-2 rounded-lg bg-[var(--bg-surface)] px-3 text-left text-xs transition-colors hover:bg-[var(--bg-surface-2)]"
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <span className={`h-2 w-2 shrink-0 rounded-full ${sev.dotClass}`} />
                      <span className="shrink-0 font-mono text-[10px] text-[var(--text-muted)]">
                        {finding.ruleId}
                      </span>
                      <span className="truncate font-medium text-[var(--text-primary)]">
                        {renderInlineMarkdown(
                          finding.source === 'human' && finding.editedMessage?.trim()
                            ? finding.editedMessage.trim().split('\n')[0]
                            : finding.title
                        )}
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

              const appliedPatch = appliedPatches?.[finding.id];
              return (
                <InlineFindingCard
                  key={finding.id}
                  finding={finding}
                  focused={isFocused}
                  compactPending={
                    focusExpandMode && !allExpanded && finding.id !== activeExpandedFindingId
                  }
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
                  appliedPatch={appliedPatch}
                  isApplyingFix={applyingFindingId === finding.id}
                  isUndoingPatch={Boolean(
                    appliedPatch && undoingPatchId === appliedPatch.patchId
                  )}
                  onApplyLocalFix={onApplyLocalFix}
                  onUndoLocalPatch={onUndoLocalPatch}
                  onOpenInEditor={onOpenInEditor}
                  editorLabel={editorLabel}
                  onOpenCrossExam={onOpenCrossExam}
                  onOpenPrHealer={onOpenPrHealer}
                />
              );
            })}
          </div>
        </div>
      );
    };

    const hasUnresolvedGithubComments = Array.from(lineGithubCommentsMap.values()).some((list) =>
      list.some((c) => !c.isResolved)
    );
    const effectiveFocusMode =
      focusMode && (lineFindingsMap.size > 0 || hasUnresolvedGithubComments);
    const hiddenCleanHunkIndices = new Set<number>();
    if (effectiveFocusMode) {
      activeFile.hunks.forEach((hunk, hIdx) => {
        const hasAnchor = hunk.lines.some((line) => {
          const rKey = line.newLineNumber !== null ? `R:${line.newLineNumber}` : '';
          const lKey = line.oldLineNumber !== null ? `L:${line.oldLineNumber}` : '';
          return (
            (rKey && (lineFindingsMap.has(rKey) || (lineGithubCommentsMap.get(rKey)?.some((c) => !c.isResolved) ?? false))) ||
            (lKey && (line.type === 'del' || line.type === 'context') && (lineFindingsMap.has(lKey) || (lineGithubCommentsMap.get(lKey)?.some((c) => !c.isResolved) ?? false)))
          );
        });
        if (!hasAnchor && !expandedCleanHunks[`${activeFile.path}:${hIdx}`]) {
          hiddenCleanHunkIndices.add(hIdx);
        }
      });
    }

    // Track cumulative lines rendered and actual raw diff lines consumed across hunks
    let cumulativeLinesRendered = 0;
    let rawLinesConsumed = 0;
    let hasTruncatedLines = false;
    let renderedSplitAddedNotice = false;

    const showZeroFindingBanner = Boolean(onOpenExport && totalRunFindingsCount === 0);
    const showAllReviewedBanner = Boolean(
      onOpenExport &&
        !showZeroFindingBanner &&
        allUnitsReviewed === true &&
        (totalRunFindingsCount ?? 0) > 0
    );
    const showCompletionBanner = showZeroFindingBanner || showAllReviewedBanner;

    return (
      <main
        data-tour="diff-workspace"
        className="flex min-w-0 flex-1 flex-col bg-[var(--bg-canvas)]"
      >
        {/* Unit Header + Dedicated Multi-File Tabs Sub-row (never crushes title or tabs at 1100/1280/1440px) */}
        <div
          className={`shrink-0 bg-[var(--bg-elevated)] py-1.5 ${
            isNarrowDiffPane ? 'px-2.5' : 'px-3.5'
          }`}
        >
          <div
            className={`flex items-center justify-between ${
              isNarrowDiffPane ? 'gap-1.5' : 'gap-2'
            }`}
          >
            <div
              className={`flex min-w-0 flex-1 items-center ${
                isNarrowDiffPane ? 'gap-1' : 'gap-1.5'
              }`}
            >
              <span className={`h-2 w-2 shrink-0 rounded-full ${risk.dotClass}`} />
              <h2
                className={`${
                  isNarrowDiffPane ? 'min-w-[100px]' : 'min-w-[100px] sm:min-w-[120px]'
                } truncate text-[13px] font-semibold tracking-tight text-[var(--text-primary)]`}
                title={unit.name}
              >
                {unit.name}
              </h2>
              {showHeaderClusterPill && (
                <span
                  className="inline-flex max-w-[130px] shrink-0 items-center gap-1 rounded-md bg-[var(--bg-surface)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--text-secondary)]"
                  title={unit.featureCluster}
                >
                  <FolderGit2 className="h-2.5 w-2.5 shrink-0 text-violet-700 dark:text-violet-300" />
                  <span className="truncate">{unit.featureCluster}</span>
                </span>
              )}

              {/* Risk Badge with Popover for riskReasons */}
              {!isVeryNarrowDiffPane && (
                <div className="relative shrink-0" ref={riskPopoverRef}>
                  <button
                    type="button"
                    aria-expanded={riskPopoverOpen}
                    aria-haspopup="dialog"
                    onClick={() => setRiskPopoverOpen((v) => !v)}
                    onMouseEnter={() => {
                      if (unit.riskReasons.length > 0) setRiskPopoverOpen(true);
                    }}
                    onMouseLeave={() => setRiskPopoverOpen(false)}
                    className={`inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 font-mono text-[10px] font-semibold tabular-nums transition-opacity hover:opacity-90 ${risk.pillClass}`}
                    title={
                      unit.riskReasons.length > 0
                        ? `${risk.label} · ${unit.riskScore}/100 — ${unit.riskReasons.join(' • ')}`
                        : `${risk.label} · Điểm rủi ro: ${unit.riskScore}/100`
                    }
                  >
                    {isNarrowDiffPane ? unit.riskScore : `${risk.label} · ${unit.riskScore}`}
                  </button>

                  {riskPopoverOpen && unit.riskReasons.length > 0 && (
                    <div
                      data-prism-popover="true"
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
                            <span
                              className={`mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full ${risk.dotClass}`}
                            />
                            <span>{reason}</span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                </div>
              )}

              {/* Clickable External Blast Radius Warning Badge */}
              {externalCallerCount > 0 && (
                <button
                  type="button"
                  onClick={onOpenBlastRadius}
                  className={`inline-flex shrink-0 items-center rounded-md px-1.5 py-0.5 text-[10px] font-semibold transition-colors ${
                    isCompactBlastBadge ? 'gap-0.5' : 'gap-1'
                  } ${
                    brokenExternalCallerCount > 0
                      ? 'bg-rose-500/20 text-rose-700 hover:bg-rose-500/28 dark:text-rose-200'
                      : 'bg-rose-500/14 text-rose-700 hover:bg-rose-500/22 dark:text-rose-300'
                  }`}
                  title={
                    brokenExternalCallerCount > 0
                      ? `Compiler xác nhận ${brokenExternalCallerCount} caller ngoài PR vỡ build (${externalCallerCount} caller ngoài PR)! Bấm để mở tab Ảnh hưởng.`
                      : `${externalCallerCount} caller ngoài PR — Bấm để mở tab Ảnh hưởng (Blast Radius)`
                  }
                >
                  <AlertTriangle className="h-3 w-3 shrink-0" />
                  <span className="whitespace-nowrap tabular-nums">
                    {brokenExternalCallerCount > 0
                      ? isCompactBlastBadge
                        ? `${brokenExternalCallerCount} vỡ`
                        : `${brokenExternalCallerCount} vỡ build · ${externalCallerCount} ngoài PR`
                      : isCompactBlastBadge
                        ? `${externalCallerCount} ngoài`
                        : `${externalCallerCount} ngoài PR`}
                  </span>
                </button>
              )}
            </div>

            {/* Mouse-First Unit Flow: Prev/Next Unit + On-Demand Soi AI + Split Reviewed & Next */}
            <div
              className={`flex shrink-0 items-center ${
                isNarrowDiffPane ? 'gap-1' : 'gap-1.5'
              }`}
            >
              {/* Subtle Prev/Next Unit Buttons */}
              <div className="inline-flex items-center gap-0.5 rounded-lg bg-[var(--bg-surface)] p-0.5">
                <button
                  type="button"
                  disabled={!canStepPrevUnit}
                  onClick={() => onStepUnit(-1)}
                  aria-label="Nhóm trước"
                  title="Nhóm trước (Phím k)"
                  className={`rounded-md py-0.5 text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-35 ${
                    isNarrowDiffPane ? 'px-1' : 'px-1.5'
                  }`}
                >
                  <ChevronUp className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  disabled={!canStepNextUnit}
                  onClick={() => onStepUnit(1)}
                  aria-label="Nhóm tiếp theo"
                  title="Nhóm tiếp theo (Phím j)"
                  className={`rounded-md py-0.5 text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-35 ${
                    isNarrowDiffPane ? 'px-1' : 'px-1.5'
                  }`}
                >
                  <ChevronDown className="h-3.5 w-3.5" />
                </button>
              </div>

              {/* On-Demand AI Deep-Dive per Unit (`✨ Soi AI`) */}
              <div className="relative" ref={aiPopoverRef}>
                <button
                  type="button"
                  disabled={Boolean(aiReviewingUnitId)}
                  aria-expanded={aiPopoverOpen}
                  aria-haspopup="dialog"
                  onClick={handleAiDeepDiveClick}
                  title="Chạy AI soi sâu logic nghiệp vụ, race condition & bảo mật riêng cho nhóm này"
                  className={`inline-flex items-center gap-1 rounded-lg bg-violet-500/14 py-1 text-[11px] font-semibold text-violet-700 transition-colors hover:bg-violet-500/22 disabled:opacity-55 dark:text-violet-300 ${
                    isNarrowDiffPane ? 'px-2' : 'px-2.5'
                  }`}
                >
                  {isAiReviewingThisUnit ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <Sparkles className="h-3 w-3" />
                  )}
                  <span className="whitespace-nowrap">
                    {isAiReviewingThisUnit ? (isNarrowDiffPane ? '...' : 'Đang soi...') : isNarrowDiffPane ? 'AI' : 'Soi AI'}
                  </span>
                </button>

                {aiPopoverOpen && (
                  <div
                    data-prism-popover="true"
                    className="prism-modal animate-fade-slide-up absolute right-0 top-8 z-40 w-80 rounded-xl p-2.5"
                  >
                    <div className="px-1 pb-2">
                      <div className="flex items-center justify-between gap-2">
                        <label className="block text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                          Trọng tâm cần AI soi (tùy chọn)
                        </label>
                        {loadingUnitEstimate && (
                          <Loader2 className="h-3 w-3 animate-spin text-violet-600 dark:text-violet-300" />
                        )}
                      </div>
                      <input
                        autoFocus
                        type="text"
                        value={aiCustomFocus}
                        onChange={(e) => setAiCustomFocus(e.target.value)}
                        onKeyDown={(e) => {
                          if (
                            e.key === 'Enter' &&
                            preferredAiProvider &&
                            !unitAiEstimates[preferredAiProvider]?.wouldBlock
                          ) {
                            e.preventDefault();
                            triggerUnitAiReview(preferredAiProvider);
                          } else if (e.key === 'Escape') {
                            e.preventDefault();
                            setAiPopoverOpen(false);
                          }
                        }}
                        placeholder="VD: Soi race condition khi bấm thanh toán 2 lần"
                        className="mt-1 w-full rounded-lg bg-[var(--bg-surface-2)]/75 px-2.5 py-1.5 text-[11px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] transition-colors focus:bg-[var(--bg-surface-2)] focus:outline-none focus-visible:ring-2 focus-visible:ring-violet-500/60"
                      />
                    </div>

                    <div className="flex flex-col gap-1 pt-0.5">
                      {(
                        [
                          ['claude-cli', 'Claude Sub', claudeInstalled],
                          ['codex-cli', 'Codex Sub', codexInstalled],
                          ['both', 'Cả 2 (Claude + Codex)', claudeInstalled && codexInstalled]
                        ] as const
                      ).map(([id, label, ready]) => {
                        const isPreferred = preferredAiProvider === id;
                        const est = unitAiEstimates[id];
                        const hasCustomFocus = aiCustomFocus.trim().length > 0;
                        const isOverBudget = Boolean(est?.wouldBlock);
                        const isCacheHit = Boolean(
                          est &&
                            est.cachedUnits > 0 &&
                            est.estimatedBatches === 0 &&
                            !hasCustomFocus
                        );
                        const cacheBypassedByFocus = Boolean(
                          est &&
                            est.cachedUnits > 0 &&
                            est.estimatedBatches === 0 &&
                            hasCustomFocus
                        );
                        const canTrigger = ready && !isOverBudget;
                        return (
                          <button
                            key={id}
                            type="button"
                            disabled={!canTrigger}
                            title={
                              !ready
                                ? 'Chưa cài CLI trên máy'
                                : isOverBudget
                                  ? est?.warningMessage || 'Đã vượt hạn mức ngân sách AI — mở Hạn mức AI để điều chỉnh'
                                  : cacheBypassedByFocus
                                    ? `${label}: Nhập trọng tâm tùy chỉnh sẽ bỏ qua cache và gọi AI live (high effort)`
                                    : est
                                      ? `${label}: ~${formatCompactTokens(est.totalTokens)} tok (${formatUsd(est.costUsd)} ≈ ${formatVnd(est.costVnd)})${est.warningMessage ? ` · ${est.warningMessage}` : ''}`
                                      : `Chạy ${label} trên ${unit.name}`
                            }
                            onClick={() => {
                              if (!canTrigger) return;
                              triggerUnitAiReview(id);
                            }}
                            className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left text-xs transition-colors ${
                              canTrigger
                                ? isPreferred
                                  ? 'bg-violet-500/14 font-semibold text-violet-700 hover:bg-violet-500/22 dark:text-violet-300'
                                  : 'bg-[var(--bg-canvas)]/55 text-[var(--text-primary)] hover:bg-[var(--bg-hover)]'
                                : 'cursor-not-allowed text-[var(--text-muted)] opacity-55'
                            }`}
                          >
                            <div className="min-w-0">
                              <div className="truncate">{label}</div>
                              {est && ready && (
                                <div className="mt-0.5 flex items-center gap-1 font-mono text-[10px] font-normal tabular-nums text-[var(--text-muted)]">
                                  {isCacheHit ? (
                                    <span className="font-semibold text-emerald-700 dark:text-emerald-300">
                                      ✓ Cache Hit · 0 tok · $0.00
                                    </span>
                                  ) : cacheBypassedByFocus ? (
                                    <span className="font-sans font-medium text-amber-700 dark:text-amber-300">
                                      Bỏ qua cache (soi live · high effort)
                                    </span>
                                  ) : (
                                    <>
                                      <span>~{formatCompactTokens(est.totalTokens)} tok</span>
                                      <span>·</span>
                                      <span
                                        className={
                                          est.wouldBlock || est.exceedsMonthlyLimit
                                            ? 'font-semibold text-rose-700 dark:text-rose-300'
                                            : 'text-[var(--text-secondary)]'
                                        }
                                      >
                                        {formatUsd(est.costUsd)}
                                      </span>
                                      <span>({formatVnd(est.costVnd)})</span>
                                    </>
                                  )}
                                </div>
                              )}
                            </div>
                            {!ready ? (
                              <span className="shrink-0 rounded bg-amber-500/15 px-1.5 py-0.5 text-[9.5px] text-amber-700 dark:text-amber-300">
                                Chưa cài
                              </span>
                            ) : isOverBudget ? (
                              <span className="shrink-0 rounded bg-rose-500/15 px-1.5 py-0.5 font-mono text-[9.5px] font-semibold text-rose-700 dark:text-rose-300">
                                Quá trần
                              </span>
                            ) : isPreferred ? (
                              <span className="shrink-0 rounded bg-violet-500/15 px-1.5 py-0.5 font-mono text-[9.5px] text-violet-700 dark:text-violet-300">
                                ↵ Chạy
                              </span>
                            ) : null}
                          </button>
                        );
                      })}
                    </div>

                    {/* Footer: Optimization hint + Direct link to AI Quota Manager */}
                    <div className="mt-2 flex items-center justify-between gap-2 rounded-lg bg-[var(--bg-canvas)]/65 px-2.5 py-1.5 text-[10px]">
                      <span className="inline-flex items-center gap-1 text-[var(--text-muted)]">
                        <Coins className="h-3 w-3 shrink-0 text-emerald-600 dark:text-emerald-400" />
                        {(() => {
                          const preferredEst =
                            (preferredAiProvider && unitAiEstimates[preferredAiProvider]) ||
                            unitAiEstimates['claude-cli'] ||
                            unitAiEstimates['codex-cli'];
                          return preferredEst?.savingsPercent
                            ? `Tiết kiệm ~${preferredEst.savingsPercent}% token`
                            : 'Tối ưu CLI & Cache bật';
                        })()}
                      </span>
                      {onOpenAiBudget && (
                        <button
                          type="button"
                          onClick={() => {
                            setAiPopoverOpen(false);
                            onOpenAiBudget();
                          }}
                          className="inline-flex items-center gap-1 font-semibold text-violet-700 transition-colors hover:underline dark:text-violet-300"
                        >
                          <Wallet className="h-3 w-3" />
                          Hạn mức AI
                        </button>
                      )}
                    </div>
                  </div>
                )}
              </div>

              {/* Split Action: Đã xem & Tiếp → */}
              <div className="inline-flex items-center gap-0.5 overflow-hidden rounded-lg bg-[var(--bg-surface)] p-0.5">
                {isUnitReviewed ? (
                  <>
                    <button
                      type="button"
                      onClick={() => onToggleUnitReviewed(unit.id)}
                      title="Bỏ đánh dấu Đã xem (Phím v)"
                      className={`inline-flex items-center gap-1 rounded-md bg-emerald-500/15 py-0.5 text-[11px] font-semibold text-emerald-700 transition-colors hover:bg-emerald-500/25 dark:text-emerald-300 ${
                        isNarrowDiffPane ? 'px-1.5' : 'px-2'
                      }`}
                    >
                      <CheckCircle2 className="h-3 w-3" />
                      <span className="whitespace-nowrap">Đã xem</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => onMarkReviewedAndNext(unit.id)}
                      title="Chuyển tới nhóm chưa xem tiếp theo"
                      className={`rounded-md bg-emerald-500/12 py-0.5 text-emerald-700 transition-colors hover:bg-emerald-500/22 dark:text-emerald-300 ${
                        isNarrowDiffPane ? 'px-1' : 'px-1.5'
                      }`}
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
                      className={`inline-flex items-center gap-1 rounded-md py-0.5 text-[11px] font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)] ${
                        isNarrowDiffPane ? 'px-1.5' : 'px-2'
                      }`}
                    >
                      <CheckCircle2 className="h-3 w-3 text-emerald-600 dark:text-emerald-400" />
                      <span className="whitespace-nowrap">
                        {isNarrowDiffPane ? 'Tiếp' : 'Đã xem & Tiếp'}
                      </span>
                      <ArrowRight className="h-3 w-3 text-[var(--text-muted)]" />
                    </button>
                    <button
                      type="button"
                      onClick={() => onToggleUnitReviewed(unit.id)}
                      title="Chỉ đánh dấu Đã xem (Phím v)"
                      className={`rounded-md py-0.5 text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-emerald-600 dark:hover:text-emerald-400 ${
                        isNarrowDiffPane ? 'px-1' : 'px-1.5'
                      }`}
                    >
                      <Check className="h-3 w-3" />
                    </button>
                  </>
                )}
              </div>
            </div>
          </div>

          {/* Dedicated Multi-File Tabs Sub-row — collapsed for single-file units to reclaim vertical code space */}
          {unit.files.length > 1 && (
            <div
              role="tablist"
              aria-label={`Các file trong nhóm ${unit.name}`}
              className="mt-1.5 flex max-h-[68px] min-w-0 flex-wrap items-center gap-1 overflow-y-auto border-t border-[var(--text-muted)]/10 pt-1.5"
            >
              {unit.files.map((file) => {
                const isActive = file.path === activeFile.path;
                const stats = fileStatsMap.get(file.path) ?? { total: 0, pending: 0 };
                const drained = stats.total > 0 && stats.pending === 0;
                const baseName = fileBasename(file.path);
                const tabLabel =
                  unit.kind === 'component-triplet' && baseName.includes('.component.')
                    ? `.${baseName.split('.component.')[1]}`
                    : baseName;

                return (
                  <button
                    key={file.path}
                    type="button"
                    role="tab"
                    aria-selected={isActive}
                    onClick={() => onSelectFilePath(file.path)}
                    className={`group flex shrink-0 items-center gap-1 rounded-lg px-2 py-1 text-[11px] transition-all ${
                      isActive
                        ? 'bg-[var(--bg-surface)] font-semibold text-[var(--text-primary)] shadow-xs'
                        : 'bg-transparent font-medium text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-secondary)]'
                    }`}
                    title={file.path}
                  >
                    <span className="max-w-[220px] truncate font-mono text-[11px]">
                      {tabLabel}
                    </span>
                    <span className="font-mono text-[9.5px] tabular-nums text-[var(--text-muted)]">
                      <span className="text-emerald-700 dark:text-emerald-400">
                        +{file.additions}
                      </span>
                      {file.deletions > 0 && (
                        <span className="ml-0.5 text-rose-700 dark:text-rose-400">
                          -{file.deletions}
                        </span>
                      )}
                    </span>
                    {stats.pending > 0 ? (
                      <span className="rounded-full bg-amber-500/18 px-1.5 py-0 font-mono text-[9.5px] font-bold text-amber-700 tabular-nums dark:text-amber-300">
                        {stats.pending}
                      </span>
                    ) : drained ? (
                      <span className="inline-flex h-3.5 min-w-[14px] items-center justify-center rounded-full bg-emerald-500/15 px-0.5 text-emerald-700 dark:text-emerald-300">
                        <Check className="h-2.5 w-2.5 stroke-[3]" />
                      </span>
                    ) : null}
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {/* File Path + Diff Toolbar Sub-bar — Strictly 1 Single Row */}
        <div className="flex h-9 shrink-0 flex-nowrap items-center justify-between gap-2 bg-[var(--bg-code)] px-2.5 sm:px-3.5">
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
              {displayFilePath}
            </span>
            <button
              type="button"
              onClick={async () => {
                const ok = await copyTextWithFallback(activeFile.path);
                if (ok) onCopySuccess('Đã copy đường dẫn file');
              }}
              aria-label="Copy đường dẫn file"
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
              <div className="inline-flex h-6 items-center gap-0.5 rounded-md bg-[var(--bg-surface)] px-0.5 text-[10.5px]">
                <span className="whitespace-nowrap px-1.5 font-mono font-medium text-[var(--text-secondary)] tabular-nums">
                  {focusedIndex >= 0 ? focusedIndex + 1 : 1}/{fileFindings.length}
                  {!isNarrowDiffPane && filePendingCount > 0 ? ` (${filePendingCount} chờ)` : ''}
                </span>
                <button
                  type="button"
                  onClick={() => onStepFinding(-1)}
                  aria-label="Lỗi trước"
                  title="Lỗi trước (Phím p)"
                  className="flex h-5 w-5 items-center justify-center rounded text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  <ChevronLeft className="h-3 w-3" />
                </button>
                <button
                  type="button"
                  onClick={() => onStepFinding(1)}
                  aria-label="Lỗi tiếp theo"
                  title="Lỗi tiếp theo (Phím n)"
                  className="flex h-5 w-5 items-center justify-center rounded text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  <ChevronRight className="h-3 w-3" />
                </button>
              </div>
            )}

            {/* Contextual Bulk File Accept & Dismiss */}
            {filePendingCount >= 2 && (
              <div className="inline-flex items-center gap-1">
                <button
                  type="button"
                  disabled={batchBusy}
                  onClick={() => onAcceptFilePending(activeFile.path)}
                  className="inline-flex h-6 items-center gap-1 rounded-md bg-emerald-500/14 px-2 text-[10.5px] font-semibold text-emerald-700 transition-colors hover:bg-emerald-500/22 disabled:opacity-50 dark:text-emerald-300"
                  title={`Chốt nhanh toàn bộ ${filePendingCount} lỗi chờ xử lý trong file này`}
                >
                  <CheckCheck className="h-3 w-3" />
                  <span className="whitespace-nowrap">
                    {isUltraCompactToolbar
                      ? `(${filePendingCount})`
                      : isCompactDiffToolbar
                        ? `Chốt (${filePendingCount})`
                        : `Chốt file (${filePendingCount})`}
                  </span>
                </button>
                <button
                  type="button"
                  disabled={batchBusy}
                  onClick={() => onDismissFilePending(activeFile.path)}
                  aria-label={`Bỏ qua toàn bộ ${filePendingCount} lỗi chờ xử lý trong file này`}
                  className="inline-flex h-6 items-center gap-1 rounded-md bg-[var(--bg-surface-2)] px-2 text-[10.5px] font-semibold text-[var(--text-secondary)] transition-colors hover:bg-rose-500/14 hover:text-rose-700 disabled:opacity-50 dark:hover:text-rose-300"
                  title={`Bỏ qua toàn bộ ${filePendingCount} lỗi chờ xử lý trong file này (có thể Hoàn tác)`}
                >
                  <XCircle className="h-3 w-3" />
                  {!isCompactDiffToolbar && !isUltraCompactToolbar && (
                    <span className="whitespace-nowrap">Bỏ qua</span>
                  )}
                </button>
              </div>
            )}

            {/* Icon-Only Unified | Split Segmented Toggle */}
            <div className="inline-flex h-6 items-center rounded-md bg-[var(--bg-surface-2)] p-0.5">
              <button
                type="button"
                onClick={() => onChangeDiffViewMode('unified')}
                aria-label="Xem Diff gộp (Unified)"
                aria-pressed={diffViewMode === 'unified'}
                title="Xem Diff gộp (Unified)"
                className={`flex h-5 w-6 items-center justify-center rounded transition-colors ${
                  diffViewMode === 'unified'
                    ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-sm'
                    : 'text-[var(--text-muted)] hover:text-[var(--text-secondary)]'
                }`}
              >
                <Rows3 className="h-3 w-3" />
              </button>
              <button
                type="button"
                onClick={() => onChangeDiffViewMode('split')}
                aria-label="Xem Diff song song (Split)"
                aria-pressed={diffViewMode === 'split'}
                title={
                  diffViewMode === 'split' && isTooNarrowForSplit
                    ? 'Khung code đang hẹp (< 680px) — tự tạm gộp Unified để dễ đọc; phóng rộng cửa sổ sẽ tự trả lại Split'
                    : 'Xem Diff song song (Split)'
                }
                className={`relative flex h-5 w-6 items-center justify-center rounded transition-colors ${
                  diffViewMode === 'split'
                    ? isTooNarrowForSplit
                      ? 'bg-amber-500/18 text-amber-700 dark:text-amber-300'
                      : 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-sm'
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
              aria-label="Tự động xuống dòng"
              aria-pressed={wrapLines}
              title={wrapLines ? 'Đang bật xuống dòng (Wrap) — bấm để cuộn ngang không cắt từ' : 'Đang tắt xuống dòng (No-Wrap) — bấm để tự động xuống dòng'}
              className={`flex h-6 w-6 items-center justify-center rounded-md transition-colors ${
                wrapLines
                  ? 'bg-violet-500/16 text-violet-700 dark:text-violet-300'
                  : 'bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:bg-[var(--bg-surface-2)] hover:text-[var(--text-primary)]'
              }`}
            >
              <WrapText className="h-3 w-3" />
            </button>

            {/* Semantic Diff Toggle (Only shown when file has moved blocks or format-only hunks!) */}
            {hasSemanticNoise && (
              <button
                type="button"
                onClick={handleToggleSemanticDiff}
                aria-label="Bật hoặc tắt Semantic Diff"
                aria-pressed={semanticDiffEnabled}
                title={
                  semanticDiffEnabled
                    ? `Semantic Diff đang bật (${formatOnlyHunkSet.size} hunk chỉ đổi format, ${movedBlocks.length} khối di chuyển) — bấm để xem diff gốc`
                    : `Semantic Diff đang tắt — bấm để ẩn ${formatOnlyHunkSet.size} hunk đổi format & thu gọn ${movedBlocks.length} khối di chuyển`
                }
                className={`flex h-6 w-6 items-center justify-center rounded-md transition-colors ${
                  semanticDiffEnabled
                    ? 'bg-cyan-500/16 text-cyan-700 hover:bg-cyan-500/24 dark:text-cyan-300'
                    : 'bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:bg-[var(--bg-surface-2)] hover:text-[var(--text-primary)]'
                }`}
              >
                <ArrowLeftRight className="h-3 w-3" />
              </button>
            )}

            {/* Icon-Only Focus Mode (always shown while active so user can always disable it) & Collapse Cards */}
            {(fileFindings.length > 0 || focusMode || effectiveFocusMode) && (
              <button
                type="button"
                onClick={onToggleFocusMode}
                aria-label="Chế độ tập trung lỗi"
                aria-pressed={focusMode}
                title={
                  focusMode
                    ? 'Tắt chế độ tập trung lỗi — hiện toàn bộ diff'
                    : 'Chỉ hiện lỗi — thu gọn các đoạn code sạch (±4 dòng quanh lỗi)'
                }
                className={`flex h-6 w-6 items-center justify-center rounded-md transition-colors ${
                  focusMode
                    ? 'bg-violet-500/16 text-violet-700 dark:text-violet-300'
                    : 'bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:bg-[var(--bg-surface-2)] hover:text-[var(--text-primary)]'
                }`}
              >
                <Filter className="h-3 w-3" />
              </button>
            )}
            {fileFindings.length > 0 && (
              <button
                type="button"
                onClick={onToggleCardsCollapsed}
                aria-label={cardsCollapsed ? 'Hiện thẻ nhận xét' : 'Ẩn thẻ nhận xét'}
                aria-pressed={cardsCollapsed}
                title={cardsCollapsed ? 'Hiện thẻ nhận xét (Phím c)' : 'Ẩn thẻ nhận xét để đọc code thuần (Phím c)'}
                className={`flex h-6 w-6 items-center justify-center rounded-md transition-colors ${
                  cardsCollapsed
                    ? 'bg-amber-500/16 text-amber-700 dark:text-amber-300'
                    : 'bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:bg-[var(--bg-surface-2)] hover:text-[var(--text-primary)]'
                }`}
              >
                {cardsCollapsed ? (
                  <Eye className="h-3 w-3" />
                ) : (
                  <MessageSquareOff className="h-3 w-3" />
                )}
              </button>
            )}
            {fileFindings.length >= 2 && (
              <button
                type="button"
                onClick={handleToggleFocusExpandMode}
                aria-label={
                  focusExpandMode
                    ? 'Tập trung 1 thẻ — chỉ bung lỗi đang chọn để rộng vùng đọc code'
                    : 'Mở rộng tất cả thẻ lỗi'
                }
                aria-pressed={focusExpandMode}
                title={
                  focusExpandMode
                    ? 'Tập trung 1 thẻ — chỉ bung lỗi đang chọn để rộng vùng đọc code'
                    : 'Mở rộng tất cả thẻ lỗi'
                }
                className={`flex h-6 w-6 items-center justify-center rounded-md transition-colors ${
                  focusExpandMode
                    ? 'bg-violet-500/16 text-violet-700 hover:bg-violet-500/24 dark:text-violet-300'
                    : 'bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:bg-[var(--bg-surface-2)] hover:text-[var(--text-primary)]'
                }`}
              >
                {focusExpandMode ? (
                  <FoldVertical className="h-3 w-3" />
                ) : (
                  <UnfoldVertical className="h-3 w-3" />
                )}
              </button>
            )}

            {/* Open in Editor (Backend-wired 1-Click Button or Legacy Switcher Fallback) */}
            {onOpenInEditor ? (
              <button
                type="button"
                disabled={activeFile.status === 'deleted'}
                onClick={() => {
                  const firstFindingLine =
                    fileFindings.find((f) => f.id === focusedFindingId)?.line ??
                    fileFindings[0]?.line ??
                    activeFile.hunks[0]?.newStart ??
                    1;
                  onOpenInEditor(activeFile.path, Math.max(1, firstFindingLine || 1));
                }}
                title={
                  activeFile.status === 'deleted'
                    ? 'File đã bị xóa trong PR — không thể mở trên đĩa'
                    : 'Mở file này trong Editor (phím O)'
                }
                className={`inline-flex h-6 items-center justify-center gap-1 rounded-md bg-sky-500/14 text-[10.5px] font-semibold text-sky-700 transition-colors hover:bg-sky-500/22 disabled:cursor-not-allowed disabled:opacity-45 dark:text-sky-300 ${
                  isCompactDiffToolbar ? 'w-6 px-0' : 'px-2'
                }`}
              >
                <ExternalLink className="h-3 w-3 shrink-0" />
                {!isCompactDiffToolbar && (
                  <span className="whitespace-nowrap">Mở {editorLabel || 'Editor'}</span>
                )}
              </button>
            ) : (
              <div className="relative inline-flex h-6 items-center gap-0.5 rounded-md bg-[var(--bg-surface)] p-0.5" ref={editorMenuRef}>
                <button
                  type="button"
                  onClick={() => handleOpenInEditor()}
                  title={`Mở file này trong ${preferredEditor === 'cursor' ? 'Cursor' : 'VS Code'}`}
                  className="flex h-5 items-center gap-1 rounded px-1.5 text-[10.5px] font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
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
                  className="flex h-5 items-center rounded px-1 text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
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
            )}
          </div>
        </div>

        {/* Scrollable Diff + Inline Finding Cards */}
        <div ref={scrollContainerRef} className="flex-1 overflow-auto bg-[var(--bg-code)]">
          {/* File-level / Unanchored Findings */}
          {topFindings.length > 0 && (
            <div
              style={stickyStyle}
              className="sticky left-0 z-10 flex flex-col gap-2 bg-[var(--bg-canvas)]/80 px-4 py-3"
            >
              {cardsCollapsed ? (() => {
                const pendingTop = topFindings.filter((f) => f.decision === 'pending').length;
                const focusedInTop = topFindings.some((f) => f.id === focusedFindingId);
                const primaryTop =
                  topFindings.find((f) => f.id === focusedFindingId) ?? topFindings[0];
                return (
                  <div className="mx-auto w-full max-w-4xl" data-finding-id={primaryTop.id}>
                    {topFindings.map((f) =>
                      f.id === primaryTop.id ? null : (
                        <span key={f.id} data-finding-id={f.id} className="sr-only" />
                      )
                    )}
                    <button
                      type="button"
                      onClick={onToggleCardsCollapsed}
                      className={`inline-flex items-center gap-2 rounded-md px-2.5 py-1 text-[11px] transition-colors ${
                        focusedInTop
                          ? 'bg-violet-500/14 text-[var(--text-primary)] ring-1 ring-violet-500/55'
                          : 'bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:bg-[var(--bg-surface-2)] hover:text-[var(--text-primary)]'
                      }`}
                    >
                      <span className="h-2 w-2 rounded-full bg-violet-500" />
                      <span className="font-semibold text-[var(--text-primary)]">
                        {topFindings.length} nhận xét cấp file
                      </span>
                      {pendingTop > 0 && (
                        <span className="text-amber-700 dark:text-amber-300">
                          ({pendingTop} chờ xử lý)
                        </span>
                      )}
                      <span className="text-[10px] text-[var(--text-muted)]">
                        · Bấm hoặc phím c để mở
                      </span>
                    </button>
                  </div>
                );
              })() : (
                <div className="mx-auto flex w-full max-w-4xl flex-col gap-2">
                  <div className="text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                    Nhận xét cấp file ({topFindings.length})
                  </div>
                  {topFindings.map((finding) => {
                    const appliedPatch = appliedPatches?.[finding.id];
                    return (
                      <InlineFindingCard
                        key={finding.id}
                        finding={finding}
                        focused={finding.id === focusedFindingId}
                        compactPending={
                          focusExpandMode && finding.id !== activeExpandedFindingId
                        }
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
                        appliedPatch={appliedPatch}
                        isApplyingFix={applyingFindingId === finding.id}
                        isUndoingPatch={Boolean(
                          appliedPatch && undoingPatchId === appliedPatch.patchId
                        )}
                        onApplyLocalFix={onApplyLocalFix}
                        onUndoLocalPatch={onUndoLocalPatch}
                        onOpenInEditor={onOpenInEditor}
                        editorLabel={editorLabel}
                        onOpenCrossExam={onOpenCrossExam}
                        onOpenPrHealer={onOpenPrHealer}
                      />
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {/* File-level / Unanchored GitHub PR Threads */}
          {topGithubComments.length > 0 && (
            <div
              style={stickyStyle}
              className="sticky left-0 z-10 flex flex-col gap-1.5 bg-[var(--bg-canvas)]/85 px-4 py-2.5"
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
            <div
              className={`${
                effectiveDiffViewMode === 'unified' && !wrapLines ? 'w-max min-w-full' : 'min-w-full'
              } ${showCompletionBanner ? 'pb-4' : 'pb-14'} font-mono text-[12px] leading-[1.6]`}
            >
              {/* Compact Semantic Diff Banner for Moved Code Blocks */}
              {movedBlocks.length > 0 && (() => {
                const toggleSingleMovedBlock = (bIdx: number, isBlockShown: boolean) => {
                  const oldKey = makeMovedBlockToggleKey(activeFile.path, bIdx, 'old');
                  const newKey = makeMovedBlockToggleKey(activeFile.path, bIdx, 'new');
                  const nextVal = !isBlockShown;
                  if (!nextVal && !semanticDiffEnabled) {
                    // Keep all OTHER moved blocks & format-only hunks expanded when re-enabling Semantic Diff for this one block (S1-C3-19)
                    const nextBlocks: Record<string, boolean> = { ...expandedMovedBlocks };
                    movedBlocks.forEach((_, idx) => {
                      const oKey = makeMovedBlockToggleKey(activeFile.path, idx, 'old');
                      const nKey = makeMovedBlockToggleKey(activeFile.path, idx, 'new');
                      nextBlocks[oKey] = idx !== bIdx;
                      nextBlocks[nKey] = idx !== bIdx;
                    });
                    setExpandedMovedBlocks(nextBlocks);
                    if (formatOnlyHunkSet.size > 0) {
                      const nextFormat: Record<string, boolean> = { ...expandedFormatHunks };
                      formatOnlyHunkSet.forEach((fhIdx) => {
                        nextFormat[`${activeFile.path}:${fhIdx}`] = true;
                      });
                      setExpandedFormatHunks(nextFormat);
                    }
                    handleToggleSemanticDiff();
                  } else {
                    setExpandedMovedBlocks((prev) => ({
                      ...prev,
                      [oldKey]: nextVal,
                      [newKey]: nextVal
                    }));
                  }
                };

                const toggleAllMovedBlocks = () => {
                  const next: Record<string, boolean> = { ...expandedMovedBlocks };
                  if (allMovedBlocksVisible) {
                    movedBlocks.forEach((_, idx) => {
                      next[makeMovedBlockToggleKey(activeFile.path, idx, 'old')] = false;
                      next[makeMovedBlockToggleKey(activeFile.path, idx, 'new')] = false;
                    });
                    setExpandedMovedBlocks(next);
                    if (!semanticDiffEnabled) {
                      handleToggleSemanticDiff();
                    }
                  } else {
                    movedBlocks.forEach((_, idx) => {
                      next[makeMovedBlockToggleKey(activeFile.path, idx, 'old')] = true;
                      next[makeMovedBlockToggleKey(activeFile.path, idx, 'new')] = true;
                    });
                    setExpandedMovedBlocks(next);
                  }
                };

                const visibleMovedBlocks = isCompactMovedBanner
                  ? movedBlocks.slice(0, 1)
                  : movedBlocks;
                const extraCompactBlocks = isCompactMovedBanner
                  ? movedBlocks.slice(1)
                  : [];

                return (
                  <div
                    style={stickyStyle}
                    className="sticky left-0 z-10 px-3 pb-1 pt-2 font-sans"
                  >
                    <div
                      className={`flex items-center justify-between gap-2 rounded-lg bg-indigo-500/[0.09] text-[11px] text-indigo-800 dark:bg-cyan-500/[0.10] dark:text-cyan-200 ${
                        isCompactMovedBanner ? 'flex-nowrap px-2.5 py-1' : 'flex-wrap px-3 py-1.5'
                      }`}
                    >
                      <div
                        className={`flex min-w-0 items-center gap-1.5 ${
                          isCompactMovedBanner ? 'flex-1 flex-nowrap overflow-hidden' : 'flex-wrap'
                        }`}
                      >
                        <span
                          title={`Phát hiện ${movedBlocks.length} khối code chỉ di chuyển vị trí (không đổi logic)`}
                          className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap font-semibold"
                        >
                          <span aria-hidden="true">⇄</span>
                          <span>
                            {isCompactMovedBanner
                              ? `${movedBlocks.length} khối di chuyển`
                              : `Phát hiện ${movedBlocks.length} khối code chỉ di chuyển vị trí (không đổi logic):`}
                          </span>
                        </span>
                        {visibleMovedBlocks.map((block, bIdx) => {
                          const oldKey = makeMovedBlockToggleKey(activeFile.path, bIdx, 'old');
                          const newKey = makeMovedBlockToggleKey(activeFile.path, bIdx, 'new');
                          const isBlockShown =
                            !semanticDiffEnabled ||
                            Boolean(expandedMovedBlocks[newKey] && expandedMovedBlocks[oldKey]);
                          const blockDetailTitle = `Bấm để ${isBlockShown ? 'thu gọn' : 'xem chi tiết'} ${block.symbolName} (dòng ${block.oldStartLine}→${block.newStartLine}, ${block.lineCount} dòng, giống ${Math.round(block.similarity * 100)}%)`;

                          return (
                            <button
                              key={`${block.symbolName}-${block.oldStartLine}-${block.newStartLine}-${bIdx}`}
                              type="button"
                              onClick={() => toggleSingleMovedBlock(bIdx, isBlockShown)}
                              title={blockDetailTitle}
                              className={`inline-flex items-center gap-1 rounded-md bg-indigo-500/12 px-1.5 py-0.5 font-mono text-[10px] text-indigo-700 transition-colors hover:bg-indigo-500/20 dark:bg-cyan-500/14 dark:text-cyan-200 dark:hover:bg-cyan-500/24 ${
                                isCompactMovedBanner ? 'min-w-0 max-w-full overflow-hidden' : ''
                              }`}
                            >
                              {isCompactMovedBanner ? (
                                <span className="min-w-0 truncate">
                                  <span className="font-semibold">{block.symbolName}</span>{' '}
                                  <span className="tabular-nums opacity-85">
                                    ({block.oldStartLine}→{block.newStartLine}, {block.lineCount}d)
                                  </span>
                                </span>
                              ) : (
                                <>
                                  <span className="font-semibold">{block.symbolName}</span>
                                  <span className="tabular-nums opacity-85">
                                    (dòng {block.oldStartLine}→{block.newStartLine}, {block.lineCount} dòng)
                                  </span>
                                </>
                              )}
                            </button>
                          );
                        })}
                        {extraCompactBlocks.length > 0 && (
                          <span
                            title={extraCompactBlocks
                              .map(
                                (b) =>
                                  `${b.symbolName} (dòng ${b.oldStartLine}→${b.newStartLine}, ${b.lineCount} dòng, giống ${Math.round(b.similarity * 100)}%)`
                              )
                              .join('\n')}
                            className="shrink-0 rounded-md bg-indigo-500/12 px-1.5 py-0.5 font-mono text-[10px] font-semibold tabular-nums text-indigo-700 dark:bg-cyan-500/14 dark:text-cyan-200"
                          >
                            +{extraCompactBlocks.length}
                          </span>
                        )}
                      </div>
                      <button
                        type="button"
                        onClick={toggleAllMovedBlocks}
                        title={
                          allMovedBlocksVisible
                            ? 'Thu gọn tất cả khối code chỉ di chuyển'
                            : 'Hiện tất cả khối code chỉ di chuyển'
                        }
                        className="shrink-0 rounded-md bg-indigo-500/16 px-2 py-0.5 text-[10.5px] font-semibold text-indigo-700 transition-colors hover:bg-indigo-500/24 dark:bg-cyan-500/18 dark:text-cyan-200 dark:hover:bg-cyan-500/28"
                      >
                        {allMovedBlocksVisible ? 'Ẩn' : 'Hiện'}
                      </button>
                    </div>
                  </div>
                );
              })()}

              {/* Banner if Focus Mode hid clean hunks */}
              {focusMode && hiddenCleanHunkIndices.size > 0 && (
                <div
                  style={stickyStyle}
                  className="sticky left-0 z-10 flex items-center justify-between bg-[var(--bg-surface-2)]/60 px-4 py-1.5 font-sans text-[11px] text-[var(--text-secondary)]"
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
                  hasTruncatedLines = true;
                  return null;
                }

                // Semantic Diff: Format-only hunk check (only collapse when 0 findings & 0 unresolved threads!)
                const hunkHasFindingsOrThreads = hunk.lines.some((line) => {
                  const rKey = line.newLineNumber !== null ? `R:${line.newLineNumber}` : '';
                  const lKey = line.oldLineNumber !== null ? `L:${line.oldLineNumber}` : '';
                  return (
                    (rKey &&
                      (lineFindingsMap.has(rKey) ||
                        (lineGithubCommentsMap.get(rKey)?.some((c) => !c.isResolved) ?? false))) ||
                    (lKey &&
                      (line.type === 'del' || line.type === 'context') &&
                      (lineFindingsMap.has(lKey) ||
                        (lineGithubCommentsMap.get(lKey)?.some((c) => !c.isResolved) ?? false)))
                  );
                });
                const formatHunkKey = `${activeFile.path}:${hIdx}`;
                const isFormatOnlyHunk =
                  formatOnlyHunkSet.has(hIdx) && !hunkHasFindingsOrThreads;
                const isFormatHunkCollapsed =
                  semanticDiffEnabled &&
                  isFormatOnlyHunk &&
                  !expandedFormatHunks[formatHunkKey];

                if (isFormatHunkCollapsed) {
                  let addCount = 0;
                  let delCount = 0;
                  for (const l of hunk.lines) {
                    if (l.type === 'add') addCount++;
                    else if (l.type === 'del') delCount++;
                  }
                  cumulativeLinesRendered += 1;
                  rawLinesConsumed += hunk.lines.length;
                  return (
                    <div
                      key={`fmt-hunk-${hunk.header}-${hIdx}`}
                      style={stickyStyle}
                      className="sticky left-0 z-10 my-1 px-3 font-sans"
                    >
                      <div className="flex items-center justify-between gap-2 rounded-lg bg-[var(--bg-surface)]/85 px-3 py-1.5 text-[11px] text-[var(--text-secondary)]">
                        <div className="flex min-w-0 items-center gap-2">
                          <span aria-hidden="true" className="shrink-0">✨</span>
                          <span className="truncate">
                            Đã ẩn hunk chỉ đổi format / khoảng trắng{' '}
                            <span className="font-mono text-[10.5px] tabular-nums">
                              (
                              <span className="text-emerald-700 dark:text-emerald-400">
                                +{addCount}
                              </span>{' '}
                              <span className="text-rose-700 dark:text-rose-400">
                                -{delCount}
                              </span>
                              )
                            </span>
                          </span>
                          <span className="hidden truncate font-mono text-[10px] text-[var(--text-muted)] lg:inline">
                            {hunk.header.startsWith('@@') ? hunk.header : `@@ ${hunk.header}`}
                          </span>
                        </div>
                        <button
                          type="button"
                          onClick={() =>
                            setExpandedFormatHunks((prev) => ({
                              ...prev,
                              [formatHunkKey]: true
                            }))
                          }
                          className="shrink-0 rounded-md bg-cyan-500/14 px-2 py-0.5 text-[10.5px] font-semibold text-cyan-700 transition-colors hover:bg-cyan-500/22 dark:text-cyan-300"
                        >
                          Hiện diff gốc
                        </button>
                      </div>
                    </div>
                  );
                }

                const remainingBudget = isLargeFile
                  ? Math.max(0, effectiveLineCap - cumulativeLinesRendered)
                  : Number.MAX_SAFE_INTEGER;

                if (effectiveDiffViewMode === 'split') {
                  const allRows = splitHunks[hIdx] ?? [];
                  const isHunkTruncated = allRows.length > remainingBudget;
                  const rows = isHunkTruncated
                    ? allRows.slice(0, remainingBudget)
                    : allRows;
                  cumulativeLinesRendered += rows.length;
                  if (isHunkTruncated) {
                    hasTruncatedLines = true;
                    rawLinesConsumed += Math.min(
                      hunk.lines.length - 1,
                      Math.round((rows.length / Math.max(1, allRows.length)) * hunk.lines.length)
                    );
                  } else {
                    rawLinesConsumed += hunk.lines.length;
                  }

                  const splitFindingRowIndices: number[] = [];
                  const splitFindingsPerRow: Finding[][] = rows.map((row, rIdx) => {
                    const anchored: Finding[] = [];
                    const seenIds = new Set<string>();
                    for (const k of row.anchorKeys) {
                      const list = lineFindingsMap.get(k);
                      if (list) {
                        for (const item of list) {
                          if (!seenIds.has(item.id)) {
                            seenIds.add(item.id);
                            anchored.push(item);
                          }
                        }
                      }
                    }
                    if (anchored.length > 0) splitFindingRowIndices.push(rIdx);
                    return anchored;
                  });

                  const splitGithubPerRow: GitHubReviewComment[][] = rows.map((row, rIdx) => {
                    const anchored: GitHubReviewComment[] = [];
                    const seenIds = new Set<string>();
                    for (const k of row.anchorKeys) {
                      const list = lineGithubCommentsMap.get(k);
                      if (list) {
                        for (const item of list) {
                          if (!seenIds.has(item.id)) {
                            seenIds.add(item.id);
                            anchored.push(item);
                          }
                        }
                      }
                    }
                    if (anchored.some((c) => !c.isResolved) && !splitFindingRowIndices.includes(rIdx)) {
                      splitFindingRowIndices.push(rIdx);
                    }
                    return anchored;
                  });

                  type RawSplitSegment =
                    | { kind: 'row'; idx: number }
                    | { kind: 'folded'; startIdx: number; endIdx: number };

                  type SplitSegment =
                    | RawSplitSegment
                    | {
                        kind: 'moved-collapsed';
                        block: MovedCodeBlock;
                        blockIdx: number;
                        side: 'old' | 'new';
                        startIdx: number;
                        endIdx: number;
                      }
                    | {
                        kind: 'moved-expanded';
                        block: MovedCodeBlock;
                        blockIdx: number;
                        side: 'old' | 'new';
                        indices: number[];
                      };

                  const rawSplitSegments: RawSplitSegment[] = [];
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
                        rawSplitSegments.push({ kind: 'row', idx: cursor });
                        cursor++;
                      } else {
                        const startIdx = cursor;
                        while (cursor < rows.length && !visibleMask[cursor]) cursor++;
                        const endIdx = cursor - 1;
                        const rangeKey = `split:${activeFile.path}:${hIdx}:${startIdx}-${endIdx}`;
                        if (endIdx - startIdx + 1 <= 2 || expandedCleanRanges[rangeKey]) {
                          for (let k = startIdx; k <= endIdx; k++) {
                            rawSplitSegments.push({ kind: 'row', idx: k });
                          }
                        } else {
                          rawSplitSegments.push({ kind: 'folded', startIdx, endIdx });
                        }
                      }
                    }
                  } else {
                    for (let k = 0; k < rows.length; k++) {
                      rawSplitSegments.push({ kind: 'row', idx: k });
                    }
                  }

                  const splitSegments: SplitSegment[] = [];
                  if (semanticDiffEnabled && movedBlocks.length > 0) {
                    let sIdx = 0;
                    while (sIdx < rawSplitSegments.length) {
                      const cur = rawSplitSegments[sIdx];
                      if (cur.kind !== 'row') {
                        splitSegments.push(cur);
                        sIdx++;
                        continue;
                      }
                      const match = findMovedBlockForSplitRow(rows[cur.idx], movedBlocks);
                      if (!match) {
                        splitSegments.push(cur);
                        sIdx++;
                        continue;
                      }
                      const runIndices: number[] = [cur.idx];
                      sIdx++;
                      while (sIdx < rawSplitSegments.length) {
                        const nextSeg = rawSplitSegments[sIdx];
                        if (nextSeg.kind !== 'row') break;
                        const nextMatch = findMovedBlockForSplitRow(rows[nextSeg.idx], movedBlocks);
                        if (
                          !nextMatch ||
                          nextMatch.blockIdx !== match.blockIdx ||
                          nextMatch.side !== match.side
                        ) {
                          break;
                        }
                        runIndices.push(nextSeg.idx);
                        sIdx++;
                      }
                      const hasInteractive = runIndices.some((rIdx) => {
                        const row = rows[rIdx];
                        const rowKey = `split-${hIdx}-${rIdx}`;
                        return (
                          splitFindingsPerRow[rIdx].length > 0 ||
                          (splitGithubPerRow[rIdx]?.some((c) => !c.isResolved) ?? false) ||
                          (commentComposer !== null && commentComposer.rowKey === rowKey) ||
                          (tempHighlightLine !== null && row.lineNumbers.includes(tempHighlightLine))
                        );
                      });
                      if (hasInteractive) {
                        for (const rIdx of runIndices) {
                          splitSegments.push({ kind: 'row', idx: rIdx });
                        }
                      } else {
                        const movedKey = makeMovedBlockToggleKey(
                          activeFile.path,
                          match.blockIdx,
                          match.side
                        );
                        if (expandedMovedBlocks[movedKey]) {
                          splitSegments.push({
                            kind: 'moved-expanded',
                            block: match.block,
                            blockIdx: match.blockIdx,
                            side: match.side,
                            indices: runIndices
                          });
                        } else {
                          splitSegments.push({
                            kind: 'moved-collapsed',
                            block: match.block,
                            blockIdx: match.blockIdx,
                            side: match.side,
                            startIdx: runIndices[0],
                            endIdx: runIndices[runIndices.length - 1]
                          });
                        }
                      }
                    }
                  } else {
                    splitSegments.push(...rawSplitSegments);
                  }

                  const renderSplitRowByIdx = (rIdx: number) => {
                    const row = rows[rIdx];
                    const rowKey = `split-${hIdx}-${rIdx}`;
                    const anchored = splitFindingsPerRow[rIdx];
                    const anchoredGh = splitGithubPerRow[rIdx] ?? [];
                    const anchorLine =
                      row.right?.line.newLineNumber ?? row.left?.line.oldLineNumber ?? 0;
                    const leftLineNum = row.left?.line.oldLineNumber ?? null;
                    const rightLineNum = row.right?.line.newLineNumber ?? null;
                    const leftFindings = anchored.filter((f) => f.side === 'LEFT');
                    const rightFindings = anchored.filter((f) => f.side !== 'LEFT');
                    const splitClustersSeparately =
                      leftFindings.length > 0 &&
                      rightFindings.length > 0 &&
                      leftLineNum !== null &&
                      rightLineNum !== null &&
                      leftLineNum !== rightLineNum;
                    const singleClusterLine =
                      leftFindings.length > 0 && rightFindings.length === 0
                        ? (leftLineNum ?? leftFindings[0].line)
                        : (rightLineNum ?? anchored[0]?.line ?? anchorLine);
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
                        {splitClustersSeparately ? (
                          <>
                            {renderFindingCluster(`${rowKey}-L`, leftLineNum, leftFindings)}
                            {renderFindingCluster(`${rowKey}-R`, rightLineNum, rightFindings)}
                          </>
                        ) : (
                          renderFindingCluster(rowKey, singleClusterLine, anchored)
                        )}
                      </React.Fragment>
                    );
                  };

                  const hasVisibleSplitRow = splitSegments.some(
                    (seg) => seg.kind === 'row' || seg.kind === 'moved-expanded'
                  );
                  const showAddedEmptySideNotice =
                    isPureAddedSplitFile && !renderedSplitAddedNotice && hasVisibleSplitRow;
                  if (showAddedEmptySideNotice) {
                    renderedSplitAddedNotice = true;
                  }

                  return (
                    <div
                      key={`${hunk.header}-${hIdx}`}
                      className={isLargeFile ? 'diff-hunk-chunk' : ''}
                    >
                      <div
                        style={stickyStyle}
                        className="diff-hunk-row sticky left-0 z-10 flex items-center justify-between gap-2 px-4 py-1 text-[11px] font-medium"
                      >
                        <span>
                          {hunk.header.startsWith('@@') ? hunk.header : `@@ ${hunk.header}`}
                        </span>
                        {semanticDiffEnabled && isFormatOnlyHunk && (
                          <button
                            type="button"
                            onClick={() =>
                              setExpandedFormatHunks((prev) => ({
                                ...prev,
                                [formatHunkKey]: false
                              }))
                            }
                            className="rounded px-1.5 py-0 font-sans text-[10px] font-semibold text-cyan-700 transition-colors hover:bg-cyan-500/15 dark:text-cyan-300"
                          >
                            Ẩn lại hunk format
                          </button>
                        )}
                      </div>

                      <div className={showAddedEmptySideNotice ? 'relative' : undefined}>
                        {showAddedEmptySideNotice && (
                          <div
                            data-testid="split-added-empty-notice"
                            className="pointer-events-none absolute inset-y-0 left-0 z-[5] w-[calc(50%-1.5px)] pl-11 select-none"
                          >
                            <div
                              className={
                                rows.length >= 4
                                  ? 'sticky top-3 flex items-center justify-center px-3 py-4 font-sans'
                                  : 'flex h-full items-center justify-center px-3 font-sans'
                              }
                            >
                              <div
                                className={`inline-flex max-w-full items-center gap-1.5 rounded-full bg-[var(--bg-surface)]/75 px-3 text-[11px] font-medium text-[var(--text-muted)] ${
                                  rows.length >= 4 ? 'py-1' : 'py-0.5'
                                }`}
                              >
                                <FilePlus2
                                  className="h-3.5 w-3.5 shrink-0 opacity-75"
                                  aria-hidden="true"
                                />
                                <span className="truncate">File mới — chưa có bản cũ</span>
                              </div>
                            </div>
                          </div>
                        )}

                        {splitSegments.map((seg) => {
                        if (seg.kind === 'folded') {
                          const count = seg.endIdx - seg.startIdx + 1;
                          const rangeKey = `split:${activeFile.path}:${hIdx}:${seg.startIdx}-${seg.endIdx}`;
                          return (
                            <div
                              key={`fold-${rangeKey}`}
                              style={stickyStyle}
                              className="sticky left-0 z-10 bg-[var(--bg-surface-2)]/45 px-4 py-1 font-sans text-[11px]"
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

                        if (seg.kind === 'moved-collapsed') {
                          const movedKey = makeMovedBlockToggleKey(
                            activeFile.path,
                            seg.blockIdx,
                            seg.side
                          );
                          return (
                            <div
                              key={`moved-split-${hIdx}-${seg.startIdx}-${movedKey}`}
                              style={stickyStyle}
                              className="sticky left-0 z-10 my-1 px-3 font-sans"
                            >
                              <button
                                type="button"
                                onClick={() =>
                                  setExpandedMovedBlocks((prev) => ({
                                    ...prev,
                                    [movedKey]: true
                                  }))
                                }
                                className="flex w-full items-center justify-between gap-2 rounded-lg bg-indigo-500/[0.11] px-3 py-1.5 text-left text-[11px] text-indigo-700 transition-colors hover:bg-indigo-500/[0.17] dark:bg-cyan-500/[0.12] dark:text-cyan-200 dark:hover:bg-cyan-500/[0.18]"
                              >
                                <div className="flex min-w-0 items-center gap-2">
                                  <span aria-hidden="true" className="shrink-0 font-semibold">
                                    ⇄
                                  </span>
                                  <span className="truncate">
                                    <span className="font-mono font-semibold">
                                      {seg.block.symbolName}
                                    </span>
                                    {' — chỉ di chuyển từ dòng '}
                                    <span className="font-mono tabular-nums">
                                      {seg.block.oldStartLine}
                                    </span>
                                    {' → '}
                                    <span className="font-mono tabular-nums">
                                      {seg.block.newStartLine}
                                    </span>
                                    {' ('}
                                    <span className="font-mono tabular-nums">
                                      {seg.block.lineCount}
                                    </span>
                                    {' dòng, giống '}
                                    <span className="font-mono tabular-nums">
                                      {Math.round(seg.block.similarity * 100)}%
                                    </span>
                                    {')'}
                                  </span>
                                  <span className="hidden shrink-0 rounded bg-indigo-500/14 px-1.5 py-0 font-mono text-[9.5px] font-medium text-indigo-700 dark:bg-cyan-500/16 dark:text-cyan-300 sm:inline">
                                    {seg.side === 'old' ? 'vị trí cũ' : 'vị trí mới'}
                                  </span>
                                </div>
                                <span className="shrink-0 rounded-md bg-indigo-500/15 px-2 py-0.5 text-[10.5px] font-semibold text-indigo-700 dark:bg-cyan-500/18 dark:text-cyan-200">
                                  Xem chi tiết
                                </span>
                              </button>
                            </div>
                          );
                        }

                        if (seg.kind === 'moved-expanded') {
                          const movedKey = makeMovedBlockToggleKey(
                            activeFile.path,
                            seg.blockIdx,
                            seg.side
                          );
                          return (
                            <React.Fragment key={`moved-exp-split-${hIdx}-${seg.indices[0]}-${movedKey}`}>
                              <div
                                style={stickyStyle}
                                className="sticky left-0 z-10 mt-1 px-3 font-sans"
                              >
                                <div className="flex items-center justify-between gap-2 rounded-t-lg bg-indigo-500/[0.08] px-3 py-1 text-[10.5px] text-indigo-700 dark:bg-cyan-500/[0.09] dark:text-cyan-300">
                                  <span className="truncate">
                                    ⇄ <span className="font-mono font-semibold">{seg.block.symbolName}</span>{' '}
                                    — chỉ di chuyển từ dòng{' '}
                                    <span className="font-mono tabular-nums">
                                      {seg.block.oldStartLine} → {seg.block.newStartLine}
                                    </span>{' '}
                                    ({seg.block.lineCount} dòng, giống{' '}
                                    {Math.round(seg.block.similarity * 100)}%)
                                  </span>
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setExpandedMovedBlocks((prev) => ({
                                        ...prev,
                                        [movedKey]: false
                                      }))
                                    }
                                    className="shrink-0 rounded px-1.5 py-0.5 text-[10px] font-semibold transition-colors hover:bg-indigo-500/16 dark:hover:bg-cyan-500/16"
                                  >
                                    Thu gọn
                                  </button>
                                </div>
                              </div>
                              {seg.indices.map(renderSplitRowByIdx)}
                            </React.Fragment>
                          );
                        }

                        return renderSplitRowByIdx(seg.idx);
                        })}
                      </div>
                    </div>
                  );
                }

                // Unified Diff Mode (with Focus Mode ±4 line folding, Semantic Diff & large-file cap)
                const isUnifiedTruncated = hunk.lines.length > remainingBudget;
                const linesToRender = isUnifiedTruncated
                  ? hunk.lines.slice(0, remainingBudget)
                  : hunk.lines;
                cumulativeLinesRendered += linesToRender.length;
                if (isUnifiedTruncated) {
                  hasTruncatedLines = true;
                  rawLinesConsumed += linesToRender.length;
                } else {
                  rawLinesConsumed += hunk.lines.length;
                }

                const lineTokensList = tokenizedHunks[hIdx] ?? [];
                const findingLineIndices: number[] = [];
                const lineFindingsPerIdx: Finding[][] = linesToRender.map((line, lIdx) => {
                  const keyRight = line.newLineNumber !== null ? `R:${line.newLineNumber}` : '';
                  const keyLeft = line.oldLineNumber !== null ? `L:${line.oldLineNumber}` : '';
                  const anchored: Finding[] = [];
                  if (keyRight && lineFindingsMap.has(keyRight)) {
                    anchored.push(...(lineFindingsMap.get(keyRight) ?? []));
                  }
                  if (
                    keyLeft &&
                    (line.type === 'del' || line.type === 'context') &&
                    lineFindingsMap.has(keyLeft)
                  ) {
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
                  if (
                    keyLeft &&
                    (line.type === 'del' || line.type === 'context') &&
                    lineGithubCommentsMap.has(keyLeft)
                  ) {
                    anchored.push(...(lineGithubCommentsMap.get(keyLeft) ?? []));
                  }
                  if (anchored.some((c) => !c.isResolved) && !findingLineIndices.includes(lIdx)) {
                    findingLineIndices.push(lIdx);
                  }
                  return anchored;
                });

                type RawUnifiedSegment =
                  | { kind: 'line'; idx: number }
                  | { kind: 'folded'; startIdx: number; endIdx: number };

                type UnifiedSegment =
                  | RawUnifiedSegment
                  | {
                      kind: 'moved-collapsed';
                      block: MovedCodeBlock;
                      blockIdx: number;
                      side: 'old' | 'new';
                      startIdx: number;
                      endIdx: number;
                    }
                  | {
                      kind: 'moved-expanded';
                      block: MovedCodeBlock;
                      blockIdx: number;
                      side: 'old' | 'new';
                      indices: number[];
                    };

                const rawSegments: RawUnifiedSegment[] = [];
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
                      rawSegments.push({ kind: 'line', idx: cursor });
                      cursor++;
                    } else {
                      const startIdx = cursor;
                      while (cursor < linesToRender.length && !visibleMask[cursor]) cursor++;
                      const endIdx = cursor - 1;
                      const rangeKey = `${activeFile.path}:${hIdx}:${startIdx}-${endIdx}`;
                      if (endIdx - startIdx + 1 <= 2 || expandedCleanRanges[rangeKey]) {
                        for (let k = startIdx; k <= endIdx; k++) {
                          rawSegments.push({ kind: 'line', idx: k });
                        }
                      } else {
                        rawSegments.push({ kind: 'folded', startIdx, endIdx });
                      }
                    }
                  }
                } else {
                  for (let k = 0; k < linesToRender.length; k++) {
                    rawSegments.push({ kind: 'line', idx: k });
                  }
                }

                const segments: UnifiedSegment[] = [];
                if (semanticDiffEnabled && movedBlocks.length > 0) {
                  let sIdx = 0;
                  while (sIdx < rawSegments.length) {
                    const cur = rawSegments[sIdx];
                    if (cur.kind !== 'line') {
                      segments.push(cur);
                      sIdx++;
                      continue;
                    }
                    const match = findMovedBlockForLine(linesToRender[cur.idx], movedBlocks);
                    if (!match) {
                      segments.push(cur);
                      sIdx++;
                      continue;
                    }
                    const runIndices: number[] = [cur.idx];
                    sIdx++;
                    while (sIdx < rawSegments.length) {
                      const nextSeg = rawSegments[sIdx];
                      if (nextSeg.kind !== 'line') break;
                      const nextMatch = findMovedBlockForLine(
                        linesToRender[nextSeg.idx],
                        movedBlocks
                      );
                      if (
                        !nextMatch ||
                        nextMatch.blockIdx !== match.blockIdx ||
                        nextMatch.side !== match.side
                      ) {
                        break;
                      }
                      runIndices.push(nextSeg.idx);
                      sIdx++;
                    }
                    const hasInteractive = runIndices.some((lIdx) => {
                      const line = linesToRender[lIdx];
                      const rowKey = `uni-${hIdx}-${lIdx}`;
                      return (
                        lineFindingsPerIdx[lIdx].length > 0 ||
                        (lineGithubPerIdx[lIdx]?.some((c) => !c.isResolved) ?? false) ||
                        (commentComposer !== null && commentComposer.rowKey === rowKey) ||
                        (tempHighlightLine !== null &&
                          (line.newLineNumber === tempHighlightLine ||
                            line.oldLineNumber === tempHighlightLine))
                      );
                    });
                    if (hasInteractive) {
                      for (const lIdx of runIndices) {
                        segments.push({ kind: 'line', idx: lIdx });
                      }
                    } else {
                      const movedKey = makeMovedBlockToggleKey(
                        activeFile.path,
                        match.blockIdx,
                        match.side
                      );
                      if (expandedMovedBlocks[movedKey]) {
                        segments.push({
                          kind: 'moved-expanded',
                          block: match.block,
                          blockIdx: match.blockIdx,
                          side: match.side,
                          indices: runIndices
                        });
                      } else {
                        segments.push({
                          kind: 'moved-collapsed',
                          block: match.block,
                          blockIdx: match.blockIdx,
                          side: match.side,
                          startIdx: runIndices[0],
                          endIdx: runIndices[runIndices.length - 1]
                        });
                      }
                    }
                  }
                } else {
                  segments.push(...rawSegments);
                }

                const renderUnifiedLineByIdx = (lIdx: number) => {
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
                };

                return (
                  <div
                    key={`${hunk.header}-${hIdx}`}
                    className={isLargeFile ? 'diff-hunk-chunk' : ''}
                  >
                    <div
                      style={stickyStyle}
                      className="diff-hunk-row sticky left-0 z-10 flex items-center justify-between gap-2 px-4 py-1 text-[11px] font-medium"
                    >
                      <span>
                        {hunk.header.startsWith('@@') ? hunk.header : `@@ ${hunk.header}`}
                      </span>
                      {semanticDiffEnabled && isFormatOnlyHunk && (
                        <button
                          type="button"
                          onClick={() =>
                            setExpandedFormatHunks((prev) => ({
                              ...prev,
                              [formatHunkKey]: false
                            }))
                          }
                          className="rounded px-1.5 py-0 font-sans text-[10px] font-semibold text-cyan-700 transition-colors hover:bg-cyan-500/15 dark:text-cyan-300"
                        >
                          Ẩn lại hunk format
                        </button>
                      )}
                    </div>

                    {segments.map((seg) => {
                      if (seg.kind === 'folded') {
                        const count = seg.endIdx - seg.startIdx + 1;
                        const rangeKey = `${activeFile.path}:${hIdx}:${seg.startIdx}-${seg.endIdx}`;
                        return (
                          <div
                            key={`fold-${rangeKey}`}
                            style={stickyStyle}
                            className="sticky left-0 z-10 bg-[var(--bg-surface-2)]/45 px-4 py-1 font-sans text-[11px]"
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

                      if (seg.kind === 'moved-collapsed') {
                        const movedKey = makeMovedBlockToggleKey(
                          activeFile.path,
                          seg.blockIdx,
                          seg.side
                        );
                        return (
                          <div
                            key={`moved-uni-${hIdx}-${seg.startIdx}-${movedKey}`}
                            style={stickyStyle}
                            className="sticky left-0 z-10 my-1 px-3 font-sans"
                          >
                            <button
                              type="button"
                              onClick={() =>
                                setExpandedMovedBlocks((prev) => ({
                                  ...prev,
                                  [movedKey]: true
                                }))
                              }
                              className="flex w-full items-center justify-between gap-2 rounded-lg bg-indigo-500/[0.11] px-3 py-1.5 text-left text-[11px] text-indigo-700 transition-colors hover:bg-indigo-500/[0.17] dark:bg-cyan-500/[0.12] dark:text-cyan-200 dark:hover:bg-cyan-500/[0.18]"
                            >
                              <div className="flex min-w-0 items-center gap-2">
                                <span aria-hidden="true" className="shrink-0 font-semibold">
                                  ⇄
                                </span>
                                <span className="truncate">
                                  <span className="font-mono font-semibold">
                                    {seg.block.symbolName}
                                  </span>
                                  {' — chỉ di chuyển từ dòng '}
                                  <span className="font-mono tabular-nums">
                                    {seg.block.oldStartLine}
                                  </span>
                                  {' → '}
                                  <span className="font-mono tabular-nums">
                                    {seg.block.newStartLine}
                                  </span>
                                  {' ('}
                                  <span className="font-mono tabular-nums">
                                    {seg.block.lineCount}
                                  </span>
                                  {' dòng, giống '}
                                  <span className="font-mono tabular-nums">
                                    {Math.round(seg.block.similarity * 100)}%
                                  </span>
                                  {')'}
                                </span>
                                <span className="hidden shrink-0 rounded bg-indigo-500/14 px-1.5 py-0 font-mono text-[9.5px] font-medium text-indigo-700 dark:bg-cyan-500/16 dark:text-cyan-300 sm:inline">
                                  {seg.side === 'old' ? 'vị trí cũ' : 'vị trí mới'}
                                </span>
                              </div>
                              <span className="shrink-0 rounded-md bg-indigo-500/15 px-2 py-0.5 text-[10.5px] font-semibold text-indigo-700 dark:bg-cyan-500/18 dark:text-cyan-200">
                                Xem chi tiết
                              </span>
                            </button>
                          </div>
                        );
                      }

                      if (seg.kind === 'moved-expanded') {
                        const movedKey = makeMovedBlockToggleKey(
                          activeFile.path,
                          seg.blockIdx,
                          seg.side
                        );
                        return (
                          <React.Fragment key={`moved-exp-uni-${hIdx}-${seg.indices[0]}-${movedKey}`}>
                            <div
                              style={stickyStyle}
                              className="sticky left-0 z-10 mt-1 px-3 font-sans"
                            >
                              <div className="flex items-center justify-between gap-2 rounded-t-lg bg-indigo-500/[0.08] px-3 py-1 text-[10.5px] text-indigo-700 dark:bg-cyan-500/[0.09] dark:text-cyan-300">
                                <span className="truncate">
                                  ⇄ <span className="font-mono font-semibold">{seg.block.symbolName}</span>{' '}
                                  — chỉ di chuyển từ dòng{' '}
                                  <span className="font-mono tabular-nums">
                                    {seg.block.oldStartLine} → {seg.block.newStartLine}
                                  </span>{' '}
                                  ({seg.block.lineCount} dòng, giống{' '}
                                  {Math.round(seg.block.similarity * 100)}%)
                                </span>
                                <button
                                  type="button"
                                  onClick={() =>
                                    setExpandedMovedBlocks((prev) => ({
                                      ...prev,
                                      [movedKey]: false
                                    }))
                                  }
                                  className="shrink-0 rounded px-1.5 py-0.5 text-[10px] font-semibold transition-colors hover:bg-indigo-500/16 dark:hover:bg-cyan-500/16"
                                >
                                  Thu gọn
                                </button>
                              </div>
                            </div>
                            {seg.indices.map(renderUnifiedLineByIdx)}
                          </React.Fragment>
                        );
                      }

                      return renderUnifiedLineByIdx(seg.idx);
                    })}
                  </div>
                );
              })}

              {/* Large File Progressive Expansion Bar */}
              {isLargeFile && !focusMode && hasTruncatedLines && totalFileLines > rawLinesConsumed && (
                <div
                  style={stickyStyle}
                  className="sticky left-0 z-10 flex flex-wrap items-center justify-center gap-3 bg-[var(--bg-surface)] px-4 py-3 font-sans text-xs"
                >
                  <span className="text-[var(--text-muted)] tabular-nums">
                    Đang hiển thị {rawLinesConsumed}/{totalFileLines} dòng (tối ưu 60fps cho file lớn)
                  </span>
                  <button
                    type="button"
                    onClick={() => setVisibleLineCap((c) => c + INITIAL_LINE_CAP)}
                    className="rounded-lg bg-violet-500/15 px-3 py-1 font-semibold text-violet-700 transition-colors hover:bg-violet-500/24 dark:text-violet-300"
                  >
                    Hiển thị thêm {INITIAL_LINE_CAP} dòng (còn{' '}
                    {totalFileLines - rawLinesConsumed} dòng)
                  </button>
                  <button
                    type="button"
                    onClick={() => setVisibleLineCap(totalFileLines + 100)}
                    className="rounded-lg bg-[var(--bg-surface-2)] px-3 py-1 font-medium text-[var(--text-secondary)] transition-colors hover:text-[var(--text-primary)] hover:brightness-105"
                  >
                    Hiện toàn bộ
                  </button>
                </div>
              )}
            </div>
          )}

          {/* Review Completion & Clean Zero-Finding Momentum Banner */}
          {showCompletionBanner && onOpenExport && (
            <div style={stickyStyle} className="sticky left-0 z-10 px-4 pb-10 pt-3 font-sans">
              {showZeroFindingBanner ? (
                <div className="mx-auto flex max-w-4xl flex-wrap items-center justify-between gap-3 rounded-xl bg-emerald-500/[0.08] px-4 py-3.5">
                  <div className="flex min-w-0 items-start gap-3">
                    <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-emerald-500/15 text-emerald-700 dark:text-emerald-300">
                      <CheckCircle2 className="h-4 w-4" />
                    </div>
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <p className="text-xs font-semibold text-[var(--text-primary)]">
                          PR sạch 100% — Không phát hiện lỗi AST, trùng lặp hay lệch chuẩn
                        </p>
                        {typeof healthScore === 'number' && (
                          <span className="rounded-md bg-emerald-500/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-emerald-700 tabular-nums dark:text-emerald-300">
                            {Math.round(healthScore)}/100
                          </span>
                        )}
                      </div>
                      <p className="mt-0.5 text-[11px] text-[var(--text-secondary)]">
                        Sẵn sàng duyệt và đẩy nhận xét Approve lên GitHub.
                      </p>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => onOpenExport('github')}
                    className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-emerald-500/18 px-3 py-1.5 text-[11.5px] font-semibold text-emerald-800 transition-colors hover:bg-emerald-500/26 dark:text-emerald-200"
                  >
                    <span>Xuất duyệt (Approve) →</span>
                  </button>
                </div>
              ) : (
                <div className="mx-auto flex max-w-4xl flex-wrap items-center justify-between gap-3 rounded-xl bg-violet-500/[0.09] px-4 py-3.5">
                  <div className="flex min-w-0 items-start gap-3">
                    <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-emerald-500/15 text-emerald-700 dark:text-emerald-300">
                      <CheckCircle2 className="h-4 w-4" />
                    </div>
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <p className="text-xs font-semibold text-[var(--text-primary)]">
                          Đã review xong toàn bộ nhóm trong PR
                        </p>
                        {typeof healthScore === 'number' && (
                          <span className="rounded-md bg-violet-500/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-violet-700 tabular-nums dark:text-violet-300">
                            {Math.round(healthScore)}/100
                          </span>
                        )}
                      </div>
                      <p className="mt-0.5 text-[11px] text-[var(--text-secondary)]">
                        {acceptedFindingsCount ?? 0} nhận xét đã chốt sẵn sàng xuất.
                      </p>
                    </div>
                  </div>
                  <div className="flex shrink-0 flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => onOpenExport('github')}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-violet-500/18 px-3 py-1.5 text-[11.5px] font-semibold text-violet-800 transition-colors hover:bg-violet-500/26 dark:text-violet-200"
                    >
                      <GitPullRequest className="h-3.5 w-3.5" />
                      <span>Đẩy lên GitHub PR</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => onOpenExport('prompt')}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--bg-surface)] px-3 py-1.5 text-[11.5px] font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-surface-2)]"
                    >
                      <Copy className="h-3.5 w-3.5 text-violet-600 dark:text-violet-300" />
                      <span>Copy Fix Prompt</span>
                    </button>
                  </div>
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
      className="sticky left-0 z-10 bg-[var(--bg-canvas)]/95 px-4 py-3 font-sans"
    >
      <div className="prism-card mx-auto max-w-4xl rounded-xl p-3 shadow-[0_6px_26px_-6px_rgba(14,165,233,0.28)]">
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
                  className={`rounded-md px-2 py-0.5 text-[10px] font-semibold transition-colors ${
                    active
                      ? meta.badgeClass
                      : 'bg-[var(--bg-surface-2)] text-[var(--text-muted)] hover:text-[var(--text-secondary)]'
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
          className="mt-2 w-full rounded-lg bg-[var(--bg-surface-2)]/75 p-2.5 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] transition-[background-color,box-shadow] focus:bg-[var(--bg-surface)] focus:outline-none focus:shadow-[0_0_0_2px_rgba(139,92,246,0.22)] dark:focus:shadow-[0_0_0_2px_rgba(167,139,250,0.28)]"
        />

        <div className="mt-2 flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={onCancel}
            className="rounded-lg bg-[var(--bg-surface-2)] px-3 py-1 text-[11px] font-medium text-[var(--text-secondary)] transition-colors hover:text-[var(--text-primary)] hover:brightness-105"
          >
            Hủy
          </button>
          <button
            type="button"
            disabled={saving || !message.trim()}
            onClick={() => void handleSave()}
            className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-500/16 px-3 py-1 text-[11px] font-semibold text-emerald-700 transition-colors hover:bg-emerald-500/25 disabled:opacity-45 dark:text-emerald-300"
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
        : 'bg-[var(--bg-elevated)]/40 text-[var(--text-secondary)]/85 dark:text-[var(--text-muted)]';
  const sign = line.type === 'add' ? '+' : line.type === 'del' ? '-' : ' ';
  const dataLine = line.newLineNumber ?? undefined;
  const dataOldLine = line.oldLineNumber ?? undefined;
  const commentSide: 'RIGHT' | 'LEFT' =
    line.type === 'del' || line.newLineNumber === null ? 'LEFT' : 'RIGHT';
  const commentLine = commentSide === 'LEFT' ? line.oldLineNumber : line.newLineNumber;

  return (
    <div
      data-diff-line={dataLine}
      data-diff-old-line={dataOldLine}
      className={`group flex items-stretch transition-colors hover:bg-[var(--bg-hover)] ${
        wrapLines ? 'w-full' : 'min-w-max'
      } ${rowBg} ${highlighted ? 'bg-violet-500/18' : ''}`}
    >
      <span
        className={`relative w-12 shrink-0 select-none px-2.5 text-right text-[11px] tabular-nums ${gutterClass}`}
      >
        {commentLine !== null && (
          <button
            type="button"
            tabIndex={-1}
            aria-label={`Thêm nhận xét tại dòng ${commentLine}`}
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
        className={`w-12 shrink-0 select-none px-2.5 text-right text-[11px] tabular-nums ${gutterClass}`}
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
        <div className="flex min-w-0 flex-1 items-stretch bg-[var(--bg-canvas)]/70">
          <span className="w-11 shrink-0 select-none bg-[var(--bg-elevated)]/40 px-2" />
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
        : 'bg-[var(--bg-elevated)]/40 text-[var(--text-secondary)]/85 dark:text-[var(--text-muted)]';
    const lineNum = side === 'left' ? line.oldLineNumber : line.newLineNumber;
    // Normalize context-line comments to RIGHT (newLineNumber) per GitHub PR review convention (S1-C3-01)
    const commentSide: 'LEFT' | 'RIGHT' =
      line.type === 'context' && line.newLineNumber !== null
        ? 'RIGHT'
        : side === 'left'
          ? 'LEFT'
          : 'RIGHT';
    const commentLineNum =
      commentSide === 'RIGHT' ? (line.newLineNumber ?? lineNum) : lineNum;
    const sign = isAdd ? '+' : isDel ? '-' : ' ';

    return (
      <div className="min-w-0 flex-1 bg-[var(--bg-code)]">
        <div
          className={`group/cell flex h-full min-w-0 items-stretch transition-colors hover:bg-[var(--bg-hover)] ${bg} ${
            highlighted ? 'bg-violet-500/18' : ''
          }`}
        >
          <span
            className={`relative w-11 shrink-0 select-none px-2 text-right text-[11px] tabular-nums ${gutter}`}
          >
            {commentLineNum !== null && (
              <button
                type="button"
                tabIndex={-1}
                aria-label={`Thêm nhận xét tại dòng ${commentLineNum}`}
                onClick={() => onStartComment(commentLineNum, commentSide, rowKey)}
                title={`Thêm nhận xét tại dòng ${commentLineNum}`}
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
      </div>
    );
  };

  return (
    <div
      data-diff-line={row.right?.line.newLineNumber ?? undefined}
      data-diff-old-line={row.left?.line.oldLineNumber ?? undefined}
      className="grid w-full grid-cols-2 gap-[3px] bg-[var(--bg-elevated)]"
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
  compactPending?: boolean;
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
  appliedPatch?: AppliedLocalPatchSummary;
  isApplyingFix?: boolean;
  isUndoingPatch?: boolean;
  onApplyLocalFix?: (finding: Finding) => void;
  onUndoLocalPatch?: (patchId: string, findingId: string) => void;
  onOpenInEditor?: (filePath: string, line?: number) => void;
  editorLabel?: string;
  onOpenAiBudget?: () => void;
  onOpenCrossExam?: () => void;
  onOpenPrHealer?: () => void;
}

const InlineFindingCard: React.FC<InlineFindingCardProps> = React.memo(
  ({
    finding,
    focused,
    compactPending = false,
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
    onCopySuccess,
    appliedPatch,
    isApplyingFix,
    isUndoingPatch,
    onApplyLocalFix,
    onUndoLocalPatch,
    onOpenInEditor,
    editorLabel,
    onOpenAiBudget,
    onOpenCrossExam,
    onOpenPrHealer
  }) => {
    const [editing, setEditing] = useState(false);
    const [draftMsg, setDraftMsg] = useState(finding.editedMessage?.trim() || finding.message);
    const [reportingFp, setReportingFp] = useState(false);
    const [fpScope, setFpScope] = useState<SuppressionScope>('line');
    const [fpReason, setFpReason] = useState('');
    const [moreOpen, setMoreOpen] = useState(false);
    const [moreMenuPos, setMoreMenuPos] = useState<{
      top?: number;
      bottom?: number;
      right: number;
    } | null>(null);
    const [busy, setBusy] = useState(false);
    const moreRef = useRef<HTMLDivElement | null>(null);
    const moreBtnRef = useRef<HTMLButtonElement | null>(null);
    const moreMenuRef = useRef<HTMLDivElement | null>(null);

    useEffect(() => {
      setDraftMsg(finding.editedMessage?.trim() || finding.message);
    }, [finding.editedMessage, finding.message]);

    useEffect(() => {
      if (!moreOpen) return;
      const updatePos = () => {
        const btn = moreBtnRef.current;
        if (!btn) return;
        const rect = btn.getBoundingClientRect();
        const right = Math.max(8, window.innerWidth - rect.right);
        const openDownward = rect.top < 220;
        if (openDownward) {
          setMoreMenuPos({ top: rect.bottom + 4, right });
        } else {
          setMoreMenuPos({ bottom: window.innerHeight - rect.top + 4, right });
        }
      };
      updatePos();
      const onDocClick = (e: MouseEvent) => {
        const target = e.target as Node;
        const inTrigger = Boolean(moreRef.current?.contains(target));
        const inMenu = Boolean(moreMenuRef.current?.contains(target));
        if (!inTrigger && !inMenu) {
          setMoreOpen(false);
        }
      };
      const onKeyDown = (e: KeyboardEvent) => {
        if (e.key === 'Escape') {
          e.stopPropagation();
          setMoreOpen(false);
        }
      };
      const onScrollOrResize = () => setMoreOpen(false);
      window.addEventListener('mousedown', onDocClick);
      window.addEventListener('keydown', onKeyDown, true);
      window.addEventListener('scroll', onScrollOrResize, true);
      window.addEventListener('resize', onScrollOrResize);
      return () => {
        window.removeEventListener('mousedown', onDocClick);
        window.removeEventListener('keydown', onKeyDown, true);
        window.removeEventListener('scroll', onScrollOrResize, true);
        window.removeEventListener('resize', onScrollOrResize);
      };
    }, [moreOpen]);

    const sourceMeta = SOURCE_META[finding.source] ?? SOURCE_META['ast-100'];
    const severityMeta = SEVERITY_META[finding.severity] ?? SEVERITY_META.medium;
    const isAstGrepRule =
      finding.ruleId.startsWith('ast-grep') ||
      finding.ruleName.toLowerCase().includes('ast-grep');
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
          className={`diff-finding-card-compact flex h-[34px] cursor-pointer items-center justify-between gap-2 rounded-lg px-3 text-xs transition-colors ${
            focused
              ? 'shadow-[0_6px_26px_-6px_rgba(139,92,246,0.34)] bg-violet-500/[0.06] dark:bg-[#1a1c2b]'
              : isAccepted
                ? 'bg-emerald-500/[0.08] hover:bg-emerald-500/[0.12]'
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
              {renderInlineMarkdown(
                finding.source === 'human' && finding.editedMessage?.trim()
                  ? finding.editedMessage.trim().split('\n')[0]
                  : finding.title
              )}
            </span>
            {finding.shadow && (
              <span
                className="shrink-0 rounded bg-amber-500/14 px-1.5 py-0 text-[9.5px] font-semibold text-amber-700 dark:text-amber-300"
                title="Chế độ Shadow — không ảnh hưởng điểm PR hay mặc định đẩy GitHub"
              >
                Shadow
              </span>
            )}
            {finding.source === 'human' && finding.carriedOverStatus && (
              <span
                className={`shrink-0 rounded px-1.5 py-0 text-[9.5px] font-semibold ${
                  finding.carriedOverStatus === 'line-changed'
                    ? 'bg-amber-500/14 text-amber-700 dark:text-amber-300'
                    : 'bg-rose-500/14 text-rose-700 dark:text-rose-300'
                }`}
              >
                {finding.carriedOverStatus === 'line-changed'
                  ? 'Dòng đã sửa — cần kiểm tra lại'
                  : 'Chưa sửa từ vòng trước'}
              </span>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {appliedPatch && (
              <>
                <span className="inline-flex items-center rounded-full bg-emerald-500/18 px-2 py-0.5 text-[10px] font-semibold text-emerald-700 dark:text-emerald-300">
                  ✓ Đã ghi file
                </span>
                {onUndoLocalPatch && appliedPatch.canUndo !== false && (
                  <button
                    type="button"
                    disabled={isUndoingPatch}
                    onClick={(e) => {
                      e.stopPropagation();
                      onUndoLocalPatch(appliedPatch.patchId, finding.id);
                    }}
                    title="Hoàn tác thay đổi vừa ghi vào file local"
                    className="inline-flex items-center gap-1 rounded-full bg-amber-500/14 px-2 py-0.5 text-[10px] font-semibold text-amber-700 transition-colors hover:bg-amber-500/24 disabled:opacity-50 dark:text-amber-300"
                  >
                    {isUndoingPatch ? (
                      <Loader2 className="h-2.5 w-2.5 animate-spin" />
                    ) : (
                      <RotateCcw className="h-2.5 w-2.5" />
                    )}
                    <span>Hoàn tác</span>
                  </button>
                )}
              </>
            )}
            <span className="text-[10.5px] font-medium text-violet-700 dark:text-violet-300">
              Mở rộng
            </span>
          </div>
        </div>
      );
    }

    // Focus-Expand Accordion Mode: collapse non-active pending cards into a sleek 34px 1-line triage bar
    if (!isResolved && compactPending && !focused && !manualExpanded) {
      return (
        <div
          id={`finding-card-${finding.id}`}
          data-finding-id={finding.id}
          onClick={() => onFocus(finding.id)}
          role="button"
          tabIndex={0}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              onFocus(finding.id);
            }
          }}
          className="diff-finding-card-compact flex h-[34px] cursor-pointer items-center justify-between gap-2 rounded-lg bg-[var(--bg-surface)] px-3 text-xs transition-colors hover:bg-[var(--bg-surface-2)]"
        >
          <div className="flex min-w-0 items-center gap-2">
            <span className={`h-2 w-2 shrink-0 rounded-full ${severityMeta.dotClass}`} />
            <span
              className={`shrink-0 rounded px-1.5 py-0 text-[9.5px] font-semibold ${severityMeta.badgeClass}`}
            >
              {severityMeta.label}
            </span>
            <span className="shrink-0 font-mono text-[10.5px] text-[var(--text-muted)]">
              {finding.ruleId}
            </span>
            <span className="truncate font-medium text-[var(--text-primary)]">
              {renderInlineMarkdown(
                finding.source === 'human' && finding.editedMessage?.trim()
                  ? finding.editedMessage.trim().split('\n')[0]
                  : finding.title
              )}
            </span>
            {finding.shadow && (
              <span
                className="shrink-0 rounded bg-amber-500/14 px-1.5 py-0 text-[9.5px] font-semibold text-amber-700 dark:text-amber-300"
                title="Chế độ Shadow — không ảnh hưởng điểm PR hay mặc định đẩy GitHub"
              >
                Shadow
              </span>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              disabled={busy || batchBusy}
              onClick={(e) => {
                e.stopPropagation();
                void onUpdate(finding.id, { decision: 'accepted' });
              }}
              aria-label="Chấp nhận nhanh"
              title="Chấp nhận nhanh"
              className="inline-flex h-5 w-5 items-center justify-center rounded-md bg-emerald-500/14 text-[11px] font-semibold text-emerald-700 transition-colors hover:bg-emerald-500/24 disabled:opacity-45 dark:text-emerald-300"
            >
              ✓
            </button>
            <button
              type="button"
              disabled={busy || batchBusy}
              onClick={(e) => {
                e.stopPropagation();
                void onUpdate(finding.id, { decision: 'dismissed' });
              }}
              aria-label="Bỏ qua nhanh"
              title="Bỏ qua nhanh"
              className="inline-flex h-5 w-5 items-center justify-center rounded-md bg-[var(--bg-surface-2)] text-[11px] font-semibold text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-45"
            >
              ×
            </button>
            <span className="ml-0.5 text-[10.5px] font-medium text-violet-700 dark:text-violet-300">
              Mở
            </span>
          </div>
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
    const canApplyLocalFix = hasApplicableLocalFix(finding);
    const hideCategoryPill =
      (finding.category === 'ast' && finding.source === 'ast-100') || finding.source === 'human';

    return (
      <article
        id={`finding-card-${finding.id}`}
        data-finding-id={finding.id}
        onClick={() => onFocus(finding.id)}
        className={`prism-card diff-finding-card relative rounded-xl p-3.5 transition-colors ${
          focused
            ? 'shadow-[0_6px_26px_-6px_rgba(139,92,246,0.34)] bg-violet-500/[0.06] dark:bg-[#1a1c2b]'
            : isAccepted
              ? 'bg-emerald-500/[0.06]'
              : ''
        } ${isDismissed ? 'opacity-75' : ''}`}
      >
        {/* Top Meta Row */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            {/* Source Badge */}
            <span
              className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 font-mono text-[10px] font-semibold ${sourceMeta.badgeClass}`}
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
              className={`inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] font-semibold ${severityMeta.badgeClass}`}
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

            {/* ast-grep Structural Engine Indicator */}
            {isAstGrepRule && (
              <span
                className="rounded-md bg-cyan-500/14 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-cyan-700 dark:text-cyan-300"
                title="Quy tắc khớp cấu trúc AST (ast-grep)"
              >
                ast-grep
              </span>
            )}

            {/* Shadow Mode Indicator */}
            {finding.shadow && (
              <span
                className="rounded-md bg-amber-500/14 px-1.5 py-0.5 text-[10px] font-semibold text-amber-700 dark:text-amber-300"
                title="Rule đang chạy chế độ Shadow — chỉ theo dõi độ chính xác, không trừ điểm PR và không mặc định đẩy lên GitHub"
              >
                Shadow
              </span>
            )}

            {/* Carried-Over Human Comment Status */}
            {finding.source === 'human' && finding.carriedOverStatus && (
              <span
                className={`rounded-md px-1.5 py-0.5 text-[10px] font-semibold ${
                  finding.carriedOverStatus === 'line-changed'
                    ? 'bg-amber-500/14 text-amber-700 dark:text-amber-300'
                    : 'bg-rose-500/14 text-rose-700 dark:text-rose-300'
                }`}
              >
                {finding.carriedOverStatus === 'line-changed'
                  ? 'Dòng đã sửa — cần kiểm tra lại'
                  : 'Chưa sửa từ vòng trước'}
              </span>
            )}

            {/* Feature #1: Cross-Examination Council Verdict Pill */}
            {finding.crossExam && finding.crossExam.status !== 'single-model' && (() => {
              const isDeterministic = finding.crossExam.defenseProvider === 'deterministic';
              const label =
                finding.crossExam.status === 'verified-consensus'
                  ? isDeterministic
                    ? 'Kiểm chứng tĩnh'
                    : 'Xác thực kép 2/2'
                  : finding.crossExam.status === 'disputed'
                    ? isDeterministic
                      ? 'Cần kiểm tra (tĩnh)'
                      : 'Tranh luận (Claude ↔ Codex)'
                    : isDeterministic
                      ? 'Bác bỏ (Kiểm chứng tĩnh)'
                      : 'Bị bác bỏ (Refuted)';
              const realBugPct = Math.round(
                Math.max(0, Math.min(1, finding.crossExam.confidenceAfter)) * 100
              );
              return (
                <span
                  title={`${finding.crossExam.judgeVerdict}\nKhả năng là lỗi thật sau phản biện: ${realBugPct}%`}
                  className={`inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] font-semibold ${
                    finding.crossExam.status === 'verified-consensus'
                      ? isDeterministic
                        ? 'bg-sky-500/15 text-sky-700 dark:text-sky-300'
                        : 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                      : finding.crossExam.status === 'disputed'
                        ? 'bg-amber-500/15 text-amber-800 dark:text-amber-300'
                        : 'bg-rose-500/15 text-rose-700 dark:text-rose-300'
                  }`}
                >
                  <Scale className="h-2.5 w-2.5 shrink-0" />
                  <span>{label}</span>
                </span>
              );
            })()}

            {/* Feature #5: Team Review Memory Citation Pill */}
            {finding.teamMemoryCitation && (
              <span
                title={`Trích dẫn từ Bộ nhớ Review của Team: ${finding.teamMemoryCitation}`}
                className="inline-flex items-center gap-1 rounded-md bg-violet-500/12 px-1.5 py-0.5 text-[10px] font-medium text-violet-700 dark:text-violet-300"
              >
                <Brain className="h-2.5 w-2.5 shrink-0" />
                <span>Team Memory: {finding.teamMemoryCitation}</span>
              </span>
            )}
          </div>

          <div className="flex items-center gap-1.5 text-[10px] text-[var(--text-muted)]">
            {/* Show line number ONLY on unanchored file-level cards */}
            {!isAnchored && finding.line > 0 && (
              <span className="font-mono tabular-nums">Dòng {finding.line}</span>
            )}
            {onOpenInEditor && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onOpenInEditor(finding.filePath, Math.max(1, finding.line || 1));
                }}
                title={`Mở ${fileBasename(finding.filePath)} dòng ${Math.max(1, finding.line || 1)} trong ${editorLabel || 'Editor'}`}
                className="inline-flex items-center gap-1 rounded-md bg-sky-500/12 px-1.5 py-0.5 font-mono text-[10px] font-medium text-sky-700 transition-colors hover:bg-sky-500/22 dark:text-sky-300"
              >
                <ExternalLink className="h-2.5 w-2.5" />
                <span>{finding.line > 0 ? `Mở dòng ${finding.line}` : `Mở ${editorLabel || 'Editor'}`}</span>
              </button>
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
        {(() => {
          const displayMessage = finding.editedMessage?.trim() || finding.message;
          const displayTitle =
            finding.source === 'human' && finding.editedMessage?.trim()
              ? finding.editedMessage.trim().split('\n')[0].slice(0, 120)
              : finding.title;
          const hideDuplicateHumanBody =
            !editing &&
            finding.source === 'human' &&
            displayTitle.trim() === displayMessage.trim();
          const trimmedDraft = draftMsg.trim();
          return (
            <>
              <h4 className="mt-2 text-[13px] font-semibold leading-snug text-[var(--text-primary)]">
                {renderInlineMarkdown(displayTitle)}
              </h4>

              {editing ? (
                <div className="mt-2 flex flex-col gap-2" onClick={(e) => e.stopPropagation()}>
                  <textarea
                    autoFocus
                    rows={3}
                    value={draftMsg}
                    onChange={(e) => setDraftMsg(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Escape') {
                        e.preventDefault();
                        e.stopPropagation();
                        setEditing(false);
                        setDraftMsg(finding.editedMessage?.trim() || finding.message);
                      } else if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                        e.preventDefault();
                        e.stopPropagation();
                        if (trimmedDraft && !busy) {
                          void (async () => {
                            await runPatch({ editedMessage: trimmedDraft });
                            setEditing(false);
                          })();
                        }
                      }
                    }}
                    className="w-full rounded-lg bg-[var(--bg-surface-2)]/80 p-2.5 text-xs text-[var(--text-primary)] transition-colors focus:bg-[var(--bg-surface-2)] focus:outline-none focus-visible:ring-2 focus-visible:ring-violet-500/60"
                  />
                  <div className="flex items-center justify-end gap-1.5">
                    <button
                      type="button"
                      onClick={() => {
                        setEditing(false);
                        setDraftMsg(finding.editedMessage?.trim() || finding.message);
                      }}
                      className="rounded-lg bg-[var(--bg-surface-2)] px-2.5 py-1 text-[11px] text-[var(--text-secondary)] transition-colors hover:text-[var(--text-primary)] hover:brightness-105"
                    >
                      Hủy (Esc)
                    </button>
                    <button
                      type="button"
                      disabled={busy || !trimmedDraft}
                      onClick={async () => {
                        if (!trimmedDraft) return;
                        await runPatch({ editedMessage: trimmedDraft });
                        setEditing(false);
                      }}
                      className="rounded-lg bg-[var(--bg-surface-2)] px-2.5 py-1 text-[11px] font-semibold text-[var(--text-primary)] transition-colors hover:brightness-105 disabled:opacity-45"
                    >
                      ⌘↵ Lưu
                    </button>
                    <button
                      type="button"
                      disabled={busy || !trimmedDraft}
                      onClick={async () => {
                        if (!trimmedDraft) return;
                        await runPatch({ editedMessage: trimmedDraft, decision: 'accepted' });
                        setEditing(false);
                      }}
                      className="inline-flex items-center gap-1 rounded-lg bg-emerald-500/16 px-3 py-1 text-[11px] font-semibold text-emerald-700 transition-colors hover:bg-emerald-500/25 disabled:opacity-45 dark:text-emerald-300"
                    >
                      <Check className="h-3 w-3" />
                      Lưu &amp; Chấp nhận
                    </button>
                  </div>
                </div>
              ) : !hideDuplicateHumanBody ? (
                <p className="mt-1 whitespace-pre-line text-xs leading-relaxed text-[var(--text-secondary)]">
                  {renderInlineMarkdown(displayMessage)}
                </p>
              ) : null}
            </>
          );
        })()}

        {/* Duplicate Match Comparison Strip */}
        {dup && (
          <div className="mt-3 rounded-xl bg-amber-500/[0.08] p-3">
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
                  void copyTextWithFallback(importStmt).then((ok) => {
                    if (ok) onCopySuccess('Đã copy dòng import có sẵn');
                  });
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
            <div className="mt-3 overflow-hidden rounded-lg bg-[var(--bg-code)]">
              <div className="flex items-center justify-between px-2.5 py-1.5 text-[10px] text-[var(--text-muted)]">
                <div className="flex items-center gap-1.5">
                  <span className="font-medium text-emerald-700 dark:text-emerald-300">
                    Gợi ý sửa nhanh
                  </span>
                  {finding.githubSuggestion && (
                    <span
                      className="inline-flex items-center gap-0.5 rounded-full bg-emerald-500/15 px-1.5 py-0 text-[9.5px] font-semibold text-emerald-700 dark:text-emerald-300"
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
                    void copyTextWithFallback(cleanedSuggestion).then((ok) => {
                      if (ok) onCopySuccess('Đã copy gợi ý code');
                    });
                  }}
                  className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  <Copy className="h-3 w-3" />
                  Copy
                </button>
              </div>
              {isSingleLineProse ? (
                <div className="px-2.5 pb-2.5 pt-1 text-xs leading-relaxed text-[var(--text-primary)]">
                  {renderInlineMarkdown(cleanedSuggestion)}
                </div>
              ) : (
                <pre className="whitespace-pre-wrap break-words px-2.5 pb-2.5 pt-1 font-mono text-[11px] leading-relaxed text-[var(--text-primary)]">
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
            className="mt-3 flex flex-col gap-2 rounded-lg bg-rose-500/[0.08] p-2.5"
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
                      className={`rounded-md px-2 py-0.5 text-[10.5px] font-semibold transition-colors ${
                        active
                          ? meta.badgeClass
                          : 'bg-[var(--bg-surface)] text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                      }`}
                    >
                      {meta.label}
                    </button>
                  );
                })}
              </div>

              {(() => {
                const ignoreDirective = formatInlineIgnoreDirective(
                  finding.filePath,
                  finding.ruleId
                );
                return (
                  <button
                    type="button"
                    onClick={async () => {
                      const ok = await copyTextWithFallback(ignoreDirective);
                      if (ok) {
                        onCopySuccess(`Đã copy ${ignoreDirective}`);
                      }
                    }}
                    className="inline-flex items-center gap-1 rounded-md bg-[var(--bg-surface)] px-2 py-0.5 font-mono text-[10px] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-surface-2)] hover:text-[var(--text-primary)]"
                    title={`Copy "${ignoreDirective}"`}
                  >
                    <Copy className="h-2.5 w-2.5" />
                    Copy ignore comment
                  </button>
                );
              })()}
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
                className="min-w-0 flex-1 rounded-md bg-[var(--bg-surface)] px-2.5 py-1 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] transition-colors focus:brightness-105 focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-500/60"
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
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 pt-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <motion.button
              type="button"
              disabled={busy}
              whileTap={{ scale: 0.96 }}
              onClick={(e) => {
                e.stopPropagation();
                void runPatch({ decision: isAccepted ? 'pending' : 'accepted' });
              }}
              className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-[11px] font-semibold transition-colors ${
                isAccepted
                  ? 'bg-emerald-500/22 text-emerald-700 dark:text-emerald-300'
                  : 'bg-emerald-500/12 text-emerald-700 hover:bg-emerald-500/22 dark:text-emerald-300'
              }`}
            >
              <motion.span
                key={isAccepted ? 'accepted' : 'pending'}
                initial={isAccepted ? { scale: 1.35 } : false}
                animate={{ scale: 1 }}
                transition={SPRING_BADGE}
                className="inline-flex"
              >
                <Check className="h-3.5 w-3.5" />
              </motion.span>
              <span>{isAccepted ? 'Đã chấp nhận' : 'Chấp nhận'}</span>
              {focused && (
                <kbd className="rounded bg-black/10 px-1 font-mono text-[9px] opacity-80 dark:bg-white/10">
                  a
                </kbd>
              )}
            </motion.button>

            <motion.button
              type="button"
              disabled={busy}
              whileTap={{ scale: 0.96 }}
              onClick={(e) => {
                e.stopPropagation();
                void runPatch({
                  decision: finding.decision === 'dismissed' ? 'pending' : 'dismissed'
                });
              }}
              className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-[11px] font-medium transition-colors ${
                finding.decision === 'dismissed'
                  ? 'bg-slate-500/22 text-slate-700 dark:text-slate-300'
                  : 'bg-[var(--bg-surface-2)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:brightness-105'
              }`}
            >
              <XCircle className="h-3.5 w-3.5" />
              <span>Bỏ qua</span>
              {focused && (
                <kbd className="rounded bg-black/10 px-1 font-mono text-[9px] opacity-80 dark:bg-white/10">
                  d
                </kbd>
              )}
            </motion.button>

            {/* 1-Click Apply Local Fix + Inline Undo */}
            {appliedPatch ? (
              <div className="inline-flex items-center gap-1.5">
                <span
                  className="inline-flex items-center gap-1 rounded-lg bg-emerald-500/18 px-2.5 py-1 text-[11px] font-semibold text-emerald-700 dark:text-emerald-300"
                  title={`Đã ghi bản sửa vào ${appliedPatch.filePath} (dòng ${appliedPatch.line})`}
                >
                  ✓ Đã ghi file
                </span>
                {onUndoLocalPatch && appliedPatch.canUndo !== false && (
                  <button
                    type="button"
                    disabled={isUndoingPatch}
                    onClick={(e) => {
                      e.stopPropagation();
                      onUndoLocalPatch(appliedPatch.patchId, finding.id);
                    }}
                    title="Hoàn tác thay đổi vừa ghi vào file local"
                    className="inline-flex items-center gap-1 rounded-lg bg-amber-500/14 px-2.5 py-1 text-[11px] font-semibold text-amber-700 transition-colors hover:bg-amber-500/24 disabled:opacity-50 dark:text-amber-300"
                  >
                    {isUndoingPatch ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <RotateCcw className="h-3.5 w-3.5" />
                    )}
                    <span>Hoàn tác (Undo)</span>
                  </button>
                )}
              </div>
            ) : canApplyLocalFix && onApplyLocalFix ? (
              <button
                type="button"
                disabled={isApplyingFix || busy}
                onClick={(e) => {
                  e.stopPropagation();
                  onApplyLocalFix(finding);
                }}
                title="Áp dụng bản sửa trực tiếp vào file trên máy (có thể hoàn tác 1-click)"
                className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-500/15 px-2.5 py-1 text-[11px] font-semibold text-emerald-700 transition-colors hover:bg-emerald-500/24 disabled:opacity-50 dark:text-emerald-300"
              >
                {isApplyingFix ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Wand2 className="h-3.5 w-3.5" />
                )}
                <span>{isApplyingFix ? 'Đang ghi file...' : 'Áp dụng sửa file'}</span>
              </button>
            ) : null}

            {finding.decision === 'pending' && sameRulePendingCount >= 2 && (
              <>
                <button
                  type="button"
                  disabled={batchBusy}
                  onClick={(e) => {
                    e.stopPropagation();
                    onBatchUpdateRule(finding.ruleId, 'accepted');
                  }}
                  className="inline-flex items-center gap-1 rounded-lg bg-emerald-500/12 px-2.5 py-1 text-[11px] font-semibold text-emerald-700 transition-colors hover:bg-emerald-500/22 disabled:opacity-50 dark:text-emerald-300"
                  title={`Chốt toàn bộ ${sameRulePendingCount} lỗi đang chờ của rule ${finding.ruleId}`}
                >
                  <CheckCheck className="h-3.5 w-3.5" />
                  <span>Chốt cả {sameRulePendingCount} cùng rule</span>
                </button>
                <button
                  type="button"
                  disabled={batchBusy}
                  onClick={(e) => {
                    e.stopPropagation();
                    onBatchUpdateRule(finding.ruleId, 'dismissed');
                  }}
                  className="inline-flex items-center gap-1 rounded-lg bg-[var(--bg-surface-2)] px-2.5 py-1 text-[11px] font-semibold text-[var(--text-secondary)] transition-colors hover:bg-rose-500/12 hover:text-rose-700 disabled:opacity-50 dark:hover:text-rose-300"
                  title={`Bỏ qua toàn bộ ${sameRulePendingCount} lỗi đang chờ của rule ${finding.ruleId} (có thể Hoàn tác)`}
                >
                  <XCircle className="h-3.5 w-3.5" />
                  <span>Bỏ qua cả {sameRulePendingCount} cùng rule</span>
                </button>
              </>
            )}

            {/* Contextual AI Studio Discovery for Critical Findings */}
            {finding.severity === 'critical' && finding.decision === 'pending' && (
              <>
                {onOpenCrossExam && (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onOpenCrossExam();
                    }}
                    title="Mở Thẩm phán AI (Claude × Codex) để thẩm định sâu lỗi Nghiêm trọng này"
                    className="inline-flex items-center gap-1 rounded-lg bg-violet-500/12 px-2 py-1 text-[11px] font-semibold text-violet-700 transition-colors hover:bg-violet-500/22 dark:text-violet-300"
                  >
                    <Scale className="h-3 w-3" />
                    <span>Thẩm phán AI</span>
                  </button>
                )}
                {onOpenPrHealer && (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onOpenPrHealer();
                    }}
                    title="Mở Tự chữa PR (PR Healer) để sinh patch sửa lỗi & tự chạy kiểm thử"
                    className="inline-flex items-center gap-1 rounded-lg bg-sky-500/12 px-2 py-1 text-[11px] font-semibold text-sky-700 transition-colors hover:bg-sky-500/22 dark:text-sky-300"
                  >
                    <Wand2 className="h-3 w-3" />
                    <span>Tự chữa PR</span>
                  </button>
                )}
              </>
            )}
          </div>

          {/* Secondary Actions Dropdown (`⋯`) — Portaled to body to never clip on short cards or viewport edges */}
          <div className="relative" ref={moreRef}>
            <button
              ref={moreBtnRef}
              type="button"
              aria-label="Thao tác khác"
              aria-expanded={moreOpen}
              aria-haspopup="menu"
              onClick={(e) => {
                e.stopPropagation();
                setMoreOpen((v) => !v);
              }}
              title="Thao tác khác (Sửa, Báo sai, Tạo Rule...)"
              className="flex h-7 w-7 items-center justify-center rounded-lg text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <MoreHorizontal className="h-4 w-4" />
            </button>

            {moreOpen &&
              moreMenuPos &&
              typeof document !== 'undefined' &&
              createPortal(
                <div
                  ref={moreMenuRef}
                  data-prism-popover="true"
                  role="menu"
                  style={{
                    position: 'fixed',
                    right: `${moreMenuPos.right}px`,
                    ...(moreMenuPos.top !== undefined
                      ? { top: `${moreMenuPos.top}px` }
                      : { bottom: `${moreMenuPos.bottom}px` })
                  }}
                  onClick={(e) => e.stopPropagation()}
                  className="prism-modal animate-fade-slide-up z-[80] w-52 rounded-xl p-1"
                >
                  <button
                    type="button"
                    role="menuitem"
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
                      role="menuitem"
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

                  <button
                    type="button"
                    role="menuitem"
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
                    <button
                      type="button"
                      role="menuitem"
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
                      className="mt-1 flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-rose-700 transition-colors hover:bg-rose-500/12 dark:text-rose-300"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                      <span>Xóa nhận xét</span>
                    </button>
                  )}
                </div>,
                document.body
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
      className={`rounded-lg transition-colors ${
        comment.isResolved
          ? 'bg-[var(--bg-surface)]/80 opacity-85 hover:opacity-100'
          : 'bg-sky-500/[0.08]'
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
        <div className="px-3 pb-2.5 pt-1 text-xs text-[var(--text-secondary)]">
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
                <div className="mt-1.5 flex flex-col gap-1.5 rounded-lg bg-[var(--bg-surface)]/75 p-2.5">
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
