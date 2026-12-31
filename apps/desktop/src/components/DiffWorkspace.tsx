import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { motion } from 'motion/react';
import { MotionPopover, SPRING_BADGE } from './motion/PrismMotion';
import type { ReviewToolbarAction } from './TitleBar';
import { AiBadge } from './AiBadge';
import {
  AlertOctagon,
  AlertTriangle,
  ArrowLeftRight,
  ArrowRight,
  Ban,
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
  Crosshair,
  Dna,
  Edit3,
  ExternalLink,
  Eye,
  EyeOff,
  FileCode,
  FilePlus2,
  Flag,
  FoldVertical,
  FolderGit2,
  GitPullRequest,
  Layers,
  LayoutList,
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
  SlidersHorizontal,
  Sparkles,
  Trash2,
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
import {
  detectLanguage,
  tokenizeDiffHunkLines,
  tokenizeLines,
  type SyntaxToken
} from '../utils/syntax';
import { alignDiffBlock, overlayHighlightRanges } from '../utils/wordDiff';
import {
  buildImportSuggestion,
  CATEGORY_LABEL,
  fileBasename,
  formatCompactTokens,
  formatRelativeTime,
  formatUsd,
  formatVnd,
  getFindingSourceMeta,
  matchesFilterTab,
  matchesSelectedSeverities,
  parseInlineMarkdown,
  RISK_META,
  SEVERITY_META,
  sortFindingsDeterministic,
  stripCodeFences,
  SUPPRESSION_SCOPE_META,
  type ReviewCategorySelection
} from '../utils/format';
import { matchesFindingDecisionFilter } from '../utils/findingNavigation';
import { canDisableRuleForProject } from '@prism/shared';

// ============================================================================
// Constants & Helpers
// ============================================================================

/** Marks a remark about style or cost, as opposed to something that is wrong. */
function AdvisoryBadge() {
  return (
    <span
      title="Góp ý về phong cách hoặc hiệu năng, chưa có bằng chứng là lỗi"
      className="shrink-0 rounded-md bg-sky-500/12 px-1.5 py-0.5 text-[10px] font-semibold text-sky-700 dark:text-sky-300"
    >
      Góp ý
    </span>
  );
}

const EDITOR_PREF_KEY = 'prism-preferred-editor';
const FOCUS_EXPAND_PREF_KEY = 'prism-focus-expand-cards';
const LARGE_FILE_THRESHOLD = 300;
const INITIAL_LINE_CAP = 350;
const MANUAL_SEVERITIES: FindingSeverity[] = ['critical', 'high', 'medium', 'low'];
const FP_SCOPES: SuppressionScope[] = ['line', 'file', 'folder', 'repo'];
const EMPTY_FINDINGS: Finding[] = [];

type CalloutPointerAlign = 'unified' | 'left' | 'right';

const CALLOUT_POINTER_LEFT: Record<CalloutPointerAlign, string> = {
  unified: 'left-[100px]',
  left: 'left-[48px]',
  right: 'left-[calc(50%+48px)]'
};

function getLineAnchoredSeverity(items: Finding[]): FindingSeverity | null {
  let highest: FindingSeverity | null = null;
  for (const f of items) {
    if (f.decision !== 'pending') continue;
    if (f.severity === 'critical') return 'critical';
    if (f.severity === 'high') highest = 'high';
    else if (highest === null) highest = f.severity;
  }
  return highest;
}

const LINE_ANCHOR_ACCENT_CLASS: Record<FindingSeverity, string> = {
  critical: 'shadow-[inset_3px_0_0_0_rgba(244,63,94,0.85)]',
  high: 'shadow-[inset_3px_0_0_0_rgba(245,158,11,0.85)]',
  medium: 'shadow-[inset_3px_0_0_0_rgba(139,92,246,0.75)]',
  low: 'shadow-[inset_3px_0_0_0_rgba(139,92,246,0.55)]',
  info: 'shadow-[inset_3px_0_0_0_rgba(14,165,233,0.6)]'
};

const CalloutBeak: React.FC<{
  align: CalloutPointerAlign;
  fillClass: string;
  strokeClass: string;
}> = ({ align, fillClass, strokeClass }) => (
  <svg
    aria-hidden="true"
    width="22"
    height="10"
    viewBox="0 0 22 10"
    style={{ top: '-9px' }}
    className={`pointer-events-none absolute z-10 ${CALLOUT_POINTER_LEFT[align]}`}
  >
    {/* Opaque fill matching the card surface — completely masks the card's 1px top border beneath the beak */}
    <path
      d="M0 10 L0 8.5 C4.6 8.5 7.3 2.7 10.1 0.95 C10.6 0.6 11.4 0.6 11.9 0.95 C14.7 2.7 17.4 8.5 22 8.5 L22 10 Z"
      fill="currentColor"
      className={`transition-colors duration-150 ${fillClass}`}
    />
    {/* Seamless 1px stroke whose centerline sits at y=8.5 — exact continuation of the card's 1px solid border */}
    <path
      d="M0 8.5 C4.6 8.5 7.3 2.7 10.1 0.95 C10.6 0.6 11.4 0.6 11.9 0.95 C14.7 2.7 17.4 8.5 22 8.5"
      fill="none"
      stroke="currentColor"
      strokeWidth="1"
      strokeLinecap="butt"
      className={`transition-colors duration-150 ${strokeClass}`}
    />
  </svg>
);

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

/**
 * Tokenizes a hunk with stateful multi-line highlighting AND overlays word-level diff ranges
 * onto contiguous del/add blocks for Unified view.
 */
function buildUnifiedTokensWithWordDiff(
  lines: DiffLine[],
  baseTokenRows: SyntaxToken[][]
): SyntaxToken[][] {
  const result = baseTokenRows.slice();
  let i = 0;
  while (i < lines.length) {
    if (lines[i].type === 'context') {
      i++;
      continue;
    }
    const delStart = i;
    const delTexts: string[] = [];
    while (i < lines.length && lines[i].type === 'del') {
      delTexts.push(lines[i].content);
      i++;
    }
    const addStart = i;
    const addTexts: string[] = [];
    while (i < lines.length && lines[i].type === 'add') {
      addTexts.push(lines[i].content);
      i++;
    }
    if (delTexts.length > 0 && addTexts.length > 0) {
      const aligned = alignDiffBlock(delTexts, addTexts);
      for (const pair of aligned) {
        if (pair.delIdx !== null && pair.oldRanges.length > 0) {
          const idx = delStart + pair.delIdx;
          result[idx] = overlayHighlightRanges(
            result[idx] ?? [],
            pair.oldRanges,
            'diff-word-del'
          );
        }
        if (pair.addIdx !== null && pair.newRanges.length > 0) {
          const idx = addStart + pair.addIdx;
          result[idx] = overlayHighlightRanges(
            result[idx] ?? [],
            pair.newRanges,
            'diff-word-add'
          );
        }
      }
    }
  }
  return result;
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
      const aligned = alignDiffBlock(
        dels.map((d) => d.line.content),
        adds.map((a) => a.line.content)
      );
      for (const pair of aligned) {
        const lRaw = pair.delIdx !== null ? dels[pair.delIdx] : null;
        const rRaw = pair.addIdx !== null ? adds[pair.addIdx] : null;
        const l = lRaw
          ? {
              line: lRaw.line,
              tokens:
                pair.oldRanges.length > 0
                  ? overlayHighlightRanges(lRaw.tokens, pair.oldRanges, 'diff-word-del')
                  : lRaw.tokens
            }
          : null;
        const r = rRaw
          ? {
              line: rRaw.line,
              tokens:
                pair.newRanges.length > 0
                  ? overlayHighlightRanges(rRaw.tokens, pair.newRanges, 'diff-word-add')
                  : rRaw.tokens
            }
          : null;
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

// Module-level WeakMap caches so revisiting files or switching views is O(1)
const tokenizedHunksCache = new WeakMap<ParsedFileDiff, SyntaxToken[][][]>();
const unifiedWordDiffTokensCache = new WeakMap<ParsedFileDiff, SyntaxToken[][][]>();

function isRecordEmpty(rec: Record<string, boolean>): boolean {
  for (const _ in rec) return false;
  return true;
}

// ============================================================================
// DiffWorkspace Component
// ============================================================================

export type DiffViewMode = 'unified' | 'split' | 'cards';

export interface DiffWorkspaceProps {
  runId?: string;
  repoPath: string;
  unit: AngularUnit | null;
  allUnits?: AngularUnit[];
  selectedFilePath: string | null;
  onSelectFilePath: (path: string) => void;
  findings: Finding[];
  githubComments?: GitHubReviewComment[];
  activeTab: ReviewCategorySelection;
  selectedSeverities: FindingSeverity[];
  onlyPendingFindings?: boolean;
  onToggleOnlyPendingFindings?: () => void;
  totalPendingInScope?: number;
  focusedFindingId: string | null;
  onFocusFinding: (id: string) => void;
  onJumpToFinding?: (finding: Finding) => void;
  onStepFinding: (direction: 1 | -1) => void;
  onStepUnit: (direction: 1 | -1) => void;
  currentUnitPosition?: number;
  totalUnitsCount?: number;
  canStepPrevUnit: boolean;
  canStepNextUnit: boolean;
  isUnitReviewed: boolean;
  reviewQueueActive?: boolean;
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
  diffViewMode: DiffViewMode;
  onChangeDiffViewMode: (mode: DiffViewMode) => void;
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
  onDisableRuleForProject?: (finding: Finding) => void;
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
  onOpenPrHealer?: () => void;
  completionNotice?: {
    title: string;
    detail: string;
    action: ReviewToolbarAction;
    onOpenReview?: () => void;
  };
}

export const DiffWorkspace: React.FC<DiffWorkspaceProps> = React.memo(
  ({
    runId,
    repoPath,
    unit,
    allUnits,
    selectedFilePath,
    onSelectFilePath,
    findings,
    githubComments,
    activeTab,
    selectedSeverities,
    onlyPendingFindings = false,
    onToggleOnlyPendingFindings,
    totalPendingInScope = 0,
    focusedFindingId,
    onFocusFinding,
    onJumpToFinding,
    onStepFinding,
    onStepUnit,
    currentUnitPosition,
    totalUnitsCount,
    canStepPrevUnit,
    canStepNextUnit,
    isUnitReviewed,
    reviewQueueActive = false,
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
    onDisableRuleForProject,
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
    onOpenPrHealer,
    completionNotice
  }) => {
    const scrollContainerRef = useRef<HTMLDivElement | null>(null);
    const aiPopoverRef = useRef<HTMLDivElement | null>(null);
    const editorMenuRef = useRef<HTMLDivElement | null>(null);
    const riskPopoverRef = useRef<HTMLDivElement | null>(null);
    const displayMenuRef = useRef<HTMLDivElement | null>(null);
    const fileBulkMenuRef = useRef<HTMLDivElement | null>(null);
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
    const [displayMenuOpen, setDisplayMenuOpen] = useState(false);
    const [fileBulkMenuOpen, setFileBulkMenuOpen] = useState(false);
    const [copiedPath, setCopiedPath] = useState(false);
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
    const [cardsScope, setCardsScope] = useState<'file' | 'unit' | 'pr'>('file');
    const [expandedCardCodeIds, setExpandedCardCodeIds] = useState<Record<string, boolean>>({});
    const [internalSemanticDiff, setInternalSemanticDiff] = useState<boolean>(true);
    const [expandedFormatHunks, setExpandedFormatHunks] = useState<Record<string, boolean>>({});
    const [expandedMovedBlocks, setExpandedMovedBlocks] = useState<Record<string, boolean>>({});
    const [tempHighlightLine, setTempHighlightLine] = useState<number | null>(null);
    const [visibleLineCap, setVisibleLineCap] = useState<number>(INITIAL_LINE_CAP);
    // On-demand expanded context lines fetched between hunks via /api/file-slice
    const [expandedContextMap, setExpandedContextMap] = useState<
      Record<string, Array<{ line: DiffLine; tokens: SyntaxToken[] }>>
    >({});
    const [loadingContextGapKey, setLoadingContextGapKey] = useState<string | null>(null);

    const handleExpandHunkGap = useCallback(
      async (
        gapKey: string,
        filePath: string,
        startNewLine: number,
        endNewLine: number,
        oldNewDelta: number
      ) => {
        if (!repoPath.trim() || loadingContextGapKey === gapKey || endNewLine < startNewLine) return;
        setLoadingContextGapKey(gapKey);
        try {
          const span = endNewLine - startNewLine + 1;
          const centerLine = Math.floor((startNewLine + endNewLine) / 2);
          const radius = Math.min(200, Math.ceil(span / 2) + 2);
          const slice = await apiClient.getFileSlice(repoPath, filePath, centerLine, radius, {
            runId
          });
          const filtered = slice.lines.filter(
            (l) => l.lineNumber >= startNewLine && l.lineNumber <= endNewLine
          );
          const lang = detectLanguage(filePath);
          const tokenRows = tokenizeLines(
            filtered.map((l) => l.content),
            lang
          );
          const expandedRows = filtered.map((l, idx) => ({
            line: {
              type: 'context' as const,
              content: l.content,
              newLineNumber: l.lineNumber,
              oldLineNumber: Math.max(1, l.lineNumber + oldNewDelta)
            },
            tokens: tokenRows[idx] ?? []
          }));
          setExpandedContextMap((prev) => ({
            ...prev,
            [gapKey]: expandedRows
          }));
        } catch {
          // ignore if file unavailable on disk/ref
        } finally {
          setLoadingContextGapKey((cur) => (cur === gapKey ? null : cur));
        }
      },
      [repoPath, runId, loadingContextGapKey]
    );

    // Synchronize horizontal scroll across all split cells on the same side (no per-row drift)
    const splitSyncLockRef = useRef(false);
    const handleSyncSplitScroll = useCallback((side: 'left' | 'right', scrollLeft: number) => {
      if (splitSyncLockRef.current || !scrollContainerRef.current) return;
      splitSyncLockRef.current = true;
      const nodes = scrollContainerRef.current.querySelectorAll<HTMLElement>(
        `[data-split-scroll-side="${side}"]`
      );
      for (let idx = 0; idx < nodes.length; idx++) {
        if (nodes[idx].scrollLeft !== scrollLeft) {
          nodes[idx].scrollLeft = scrollLeft;
        }
      }
      splitSyncLockRef.current = false;
    }, []);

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

    // Close popovers on outside click or Escape
    useEffect(() => {
      if (
        !aiPopoverOpen &&
        !editorMenuOpen &&
        !riskPopoverOpen &&
        !displayMenuOpen &&
        !fileBulkMenuOpen
      ) {
        return;
      }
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
        if (displayMenuOpen && displayMenuRef.current && !displayMenuRef.current.contains(e.target as Node)) {
          setDisplayMenuOpen(false);
        }
        if (
          fileBulkMenuOpen &&
          fileBulkMenuRef.current &&
          !fileBulkMenuRef.current.contains(e.target as Node)
        ) {
          setFileBulkMenuOpen(false);
        }
      };
      const onKeyDown = (e: KeyboardEvent) => {
        if (e.key === 'Escape' && (displayMenuOpen || fileBulkMenuOpen)) {
          e.preventDefault();
          e.stopPropagation();
          setDisplayMenuOpen(false);
          setFileBulkMenuOpen(false);
        }
      };
      window.addEventListener('mousedown', onDocClick);
      window.addEventListener('keydown', onKeyDown, true);
      return () => {
        window.removeEventListener('mousedown', onDocClick);
        window.removeEventListener('keydown', onKeyDown, true);
      };
    }, [aiPopoverOpen, editorMenuOpen, riskPopoverOpen, displayMenuOpen, fileBulkMenuOpen]);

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
      setDisplayMenuOpen((prev) => (prev ? false : prev));
      setCopiedPath(false);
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

    // Pre-tokenize ALL lines of activeFile ONCE per ParsedFileDiff using stateful multi-line lexer
    const tokenizedHunks = useMemo<SyntaxToken[][][]>(() => {
      if (!activeFile) return [];
      const cached = tokenizedHunksCache.get(activeFile);
      if (cached) return cached;
      const lang = detectLanguage(activeFile.path);
      const computed = activeFile.hunks.map((hunk) => tokenizeDiffHunkLines(hunk.lines, lang));
      tokenizedHunksCache.set(activeFile, computed);
      return computed;
    }, [activeFile]);

    // Unified view tokens with intra-line word-level diff highlights (WeakMap-cached)
    const unifiedWordDiffTokens = useMemo<SyntaxToken[][][]>(() => {
      if (!activeFile || diffViewMode === 'split' || diffViewMode === 'cards') return [];
      const cached = unifiedWordDiffTokensCache.get(activeFile);
      if (cached) return cached;
      const computed = activeFile.hunks.map((hunk, hIdx) =>
        buildUnifiedTokensWithWordDiff(hunk.lines, tokenizedHunks[hIdx] ?? [])
      );
      unifiedWordDiffTokensCache.set(activeFile, computed);
      return computed;
    }, [activeFile, tokenizedHunks, diffViewMode]);

    const isTooNarrowForSplit = viewportWidth > 0 && viewportWidth < 680;
    const handleToggleCardCode = useCallback((findingId: string) => {
      setExpandedCardCodeIds((prev) => ({ ...prev, [findingId]: !prev[findingId] }));
    }, []);

    // O(1) lookup of parsed diff files across the entire PR for on-demand code snippets in `cards` mode
    const fileByPath = useMemo(() => {
      const map = new Map<string, ParsedFileDiff>();
      if (allUnits) {
        for (const u of allUnits) {
          for (const f of u.files) {
            map.set(f.path, f);
          }
        }
      }
      if (unit) {
        for (const f of unit.files) {
          map.set(f.path, f);
        }
      }
      return map;
    }, [allUnits, unit]);

    const allTabMatchingFindings = useMemo(
      () =>
        findings
          .filter((f) => {
            if (!matchesFilterTab(f, activeTab)) return false;
            if (!matchesSelectedSeverities(f, selectedSeverities)) return false;
            return true;
          })
          .sort(sortFindingsDeterministic),
      [findings, activeTab, selectedSeverities]
    );

    const allTabFindings = useMemo(
      () =>
        onlyPendingFindings
          ? allTabMatchingFindings.filter((f) => matchesFindingDecisionFilter(f, true))
          : allTabMatchingFindings,
      [allTabMatchingFindings, onlyPendingFindings]
    );

    const effectiveDiffViewMode: DiffViewMode =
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

    // Pre-compute pending count and full occurrence list per ruleId across the entire run
    const { pendingByRuleId, findingsByRuleId } = useMemo(() => {
      const pendingMap = new Map<string, number>();
      const allMap = new Map<string, Finding[]>();
      for (const f of findings) {
        if (f.shadow) continue;
        const list = allMap.get(f.ruleId);
        if (list) list.push(f);
        else allMap.set(f.ruleId, [f]);
        if (f.decision === 'pending') {
          pendingMap.set(f.ruleId, (pendingMap.get(f.ruleId) ?? 0) + 1);
        }
      }
      for (const list of allMap.values()) {
        list.sort((a, b) => a.filePath.localeCompare(b.filePath) || a.line - b.line);
      }
      return { pendingByRuleId: pendingMap, findingsByRuleId: allMap };
    }, [findings]);

    const allUnitMatchingFindings = useMemo(() => {
      if (!unit) return [];
      return findings.filter((f) => {
        if (f.unitId !== unit.id || !matchesFilterTab(f, activeTab)) return false;
        if (!matchesSelectedSeverities(f, selectedSeverities)) return false;
        return true;
      });
    }, [unit, findings, activeTab, selectedSeverities]);

    const unitFindings = useMemo(
      () =>
        onlyPendingFindings
          ? allUnitMatchingFindings.filter((f) => matchesFindingDecisionFilter(f, true))
          : allUnitMatchingFindings,
      [allUnitMatchingFindings, onlyPendingFindings]
    );

    const sortedUnitFindings = useMemo(
      () => [...unitFindings].sort(sortFindingsDeterministic),
      [unitFindings]
    );

    const fileStatsMap = useMemo(() => {
      const map = new Map<string, { total: number; pending: number }>();
      for (const f of allUnitMatchingFindings) {
        if (f.shadow) continue;
        const cur = map.get(f.filePath) ?? { total: 0, pending: 0 };
        cur.total++;
        if (f.decision === 'pending') cur.pending++;
        map.set(f.filePath, cur);
      }
      return map;
    }, [allUnitMatchingFindings]);

    const allFileMatchingFindings = useMemo(() => {
      if (!activeFile) return [];
      return allUnitMatchingFindings
        .filter((f) => f.filePath === activeFile.path)
        .sort(sortFindingsDeterministic);
    }, [allUnitMatchingFindings, activeFile]);

    const fileFindings = useMemo(() => {
      if (!onlyPendingFindings) return allFileMatchingFindings;
      return allFileMatchingFindings.filter((f) => matchesFindingDecisionFilter(f, true));
    }, [allFileMatchingFindings, onlyPendingFindings]);

    const fileTotalCount = useMemo(
      () => allFileMatchingFindings.filter((f) => !f.shadow).length,
      [allFileMatchingFindings]
    );

    const filePendingCount = useMemo(
      () => allFileMatchingFindings.filter((f) => !f.shadow && f.decision === 'pending').length,
      [allFileMatchingFindings]
    );

    const fileResolvedHiddenCount = onlyPendingFindings
      ? Math.max(0, fileTotalCount - filePendingCount)
      : 0;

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
        const preferredSide: 'LEFT' | 'RIGHT' = c.side === 'LEFT' ? 'LEFT' : 'RIGHT';
        const preferredKey = `${preferredSide === 'LEFT' ? 'L' : 'R'}:${c.line}`;
        if (c.line > 0 && validKeys.has(preferredKey)) {
          const arr = byKey.get(preferredKey) ?? [];
          arr.push(c);
          byKey.set(preferredKey, arr);
        } else {
          // Never cross-anchor RIGHT threads onto LEFT line numbers (causes shifted threads)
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
    const useSplitFileAndToolbarRows =
      unit.files.length > 1 &&
      (unit.files.length > 4 ||
        (cardsCollapsed && fileFindings.length > 0 && viewportWidth > 0 && viewportWidth < 920) ||
        (viewportWidth > 0 && viewportWidth < 860));
    const showDiffViewModeLabels = viewportWidth <= 0 || viewportWidth >= 980;
    const riskTierViLabel =
      unit.riskTier === 'critical'
        ? 'Nghiêm trọng'
        : unit.riskTier === 'high'
          ? 'Cao'
          : unit.riskTier === 'medium'
            ? 'Trung bình'
            : unit.riskTier === 'low'
              ? 'Thấp'
              : 'Nhiễu';
    const fileStatusViLabel =
      activeFile.status === 'added'
        ? 'Mới'
        : activeFile.status === 'deleted'
          ? 'Xóa'
          : activeFile.status === 'renamed'
            ? 'Đổi tên'
            : 'Sửa';
    const fileStatusBadgeClass =
      activeFile.status === 'added'
        ? 'bg-emerald-500/14 text-emerald-700 dark:text-emerald-300'
        : activeFile.status === 'deleted'
          ? 'bg-rose-500/14 text-rose-700 dark:text-rose-300'
          : activeFile.status === 'renamed'
            ? 'bg-sky-500/14 text-sky-700 dark:text-sky-300'
            : 'bg-amber-500/14 text-amber-800 dark:text-amber-300';
    const activeFileBaseName = fileBasename(activeFile.path);
    const activeFileParentDir = (() => {
      const parts = activeFile.path.replace(/\\/g, '/').split('/').filter(Boolean);
      if (parts.length <= 1) return '';
      if (parts.length === 2) return `${parts[0]}/`;
      return `…/${parts[parts.length - 2]}/`;
    })();
    const nonDefaultDisplayCount =
      (wrapLines ? 1 : 0) +
      (cardsCollapsed ? 1 : 0) +
      (!focusMode && fileFindings.length > 0 ? 1 : 0) +
      (!focusExpandMode && fileFindings.length >= 2 ? 1 : 0) +
      (!semanticDiffEnabled && hasSemanticNoise ? 1 : 0);
    const handleCopyActiveFilePath = async () => {
      const ok = await copyTextWithFallback(activeFile.path);
      if (ok) {
        setCopiedPath(true);
        onCopySuccess('Đã copy đường dẫn file');
        window.setTimeout(() => setCopiedPath(false), 1500);
      }
    };
    const showHeaderClusterPill =
      viewportWidth > 0 && viewportWidth >= (externalCallerCount > 0 ? 880 : 760);
    const isCompactBlastBadge = viewportWidth > 0 && viewportWidth < 740;
    const isLargeFile = totalFileLines > LARGE_FILE_THRESHOLD;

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
          className="sticky left-0 z-10 bg-[var(--bg-canvas)]/92 px-2.5 py-3 font-sans"
        >
          <div className="flex w-full flex-col gap-2">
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
      anchoredFindings: Finding[],
      pointerAlign: CalloutPointerAlign = 'unified'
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
          className="sticky left-0 z-10 bg-[var(--bg-canvas)]/95 px-2.5 pb-4 pt-3 font-sans"
        >
          <div className="flex w-full flex-col gap-2">
            {isMulti && (
              <div className="relative flex items-center justify-between gap-2 rounded-lg border border-[#d5dbe9] bg-[#e4e8f2] px-2.5 py-1 text-[11px] dark:border-[#2c334a] dark:bg-[#1d2130]">
                <CalloutBeak
                  align={pointerAlign}
                  fillClass="text-[#e4e8f2] dark:text-[#1d2130]"
                  strokeClass="text-[#d5dbe9] dark:text-[#2c334a]"
                />
                <div className="flex items-center gap-2">
                  <span className="font-semibold text-[var(--text-primary)] tabular-nums">
                    ↑ {anchoredFindings.length} lỗi tại dòng {lineNum}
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

            {anchoredFindings.map((finding, fIdx) => {
              const isFocused = finding.id === focusedFindingId;
              const isCollapsedSibling = isMulti && !allExpanded && finding.id !== primaryFindingId;
              const cardCalloutPointer = !isMulti && fIdx === 0 ? pointerAlign : null;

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
                            ? '✓ Đã chấp nhận'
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
                  calloutPointer={cardCalloutPointer}
                  anchoredLineNumber={lineNum}
                  manualExpanded={Boolean(expandedResolvedIds[finding.id])}
                  onToggleExpand={handleToggleResolvedExpanded}
                  sameRulePendingCount={pendingByRuleId.get(finding.ruleId) ?? 0}
                  sameRuleFindings={findingsByRuleId.get(finding.ruleId) ?? EMPTY_FINDINGS}
                  onJumpToFinding={onJumpToFinding}
                  batchBusy={batchBusy}
                  onFocus={onFocusFinding}
                  onUpdate={onUpdateFinding}
                  onDeleteManual={onDeleteManualFinding}
                  onBatchUpdateRule={onBatchUpdateRule}
                  onDisableRuleForProject={onDisableRuleForProject}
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
    // Keep chunked large-file rendering active even in Focus Mode so 5k-10k line files
    // (or large files with 0 findings) never dump 300k+ DOM nodes into the browser at once.
    const effectiveLineCap = effectiveFocusMode ? Math.max(visibleLineCap, 500) : visibleLineCap;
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
                  className="inline-flex h-6 max-w-[140px] shrink-0 items-center gap-1 rounded-md bg-[var(--bg-surface)] px-2 text-[10.5px] font-medium leading-none text-[var(--text-secondary)]"
                  title={unit.featureCluster}
                >
                  <FolderGit2 className="h-3 w-3 shrink-0 text-violet-700 dark:text-violet-300" />
                  <span className="truncate">{unit.featureCluster}</span>
                </span>
              )}

              {/* Risk Badge with Popover for riskReasons */}
              {!isVeryNarrowDiffPane && (
                <div className="relative flex shrink-0 items-center" ref={riskPopoverRef}>
                  <button
                    type="button"
                    aria-expanded={riskPopoverOpen}
                    aria-haspopup="dialog"
                    onClick={() => setRiskPopoverOpen((v) => !v)}
                    onMouseEnter={() => {
                      if (unit.riskReasons.length > 0) setRiskPopoverOpen(true);
                    }}
                    onMouseLeave={() => setRiskPopoverOpen(false)}
                    className={`inline-flex h-6 items-center gap-1 rounded-md px-2 font-mono text-[10.5px] font-semibold leading-none tabular-nums transition-opacity hover:opacity-90 ${risk.pillClass}`}
                    title={
                      unit.riskReasons.length > 0
                        ? `Rủi ro ${riskTierViLabel} (${unit.riskScore}/100) — ${unit.riskReasons.join(' • ')}`
                        : `Rủi ro ${riskTierViLabel} · Điểm rủi ro: ${unit.riskScore}/100`
                    }
                  >
                    {isNarrowDiffPane ? unit.riskScore : `${riskTierViLabel} · ${unit.riskScore}`}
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
                  className={`inline-flex h-6 shrink-0 items-center rounded-md px-2 text-[10.5px] font-semibold leading-none transition-colors ${
                    isCompactBlastBadge ? 'gap-1' : 'gap-1'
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
              {/* Explicit Prev/Next Group/File Stepper (clearly labeled "Nhóm" so never confused with finding stepper) */}
              <div
                data-ui-guide="diff-unit-stepper"
                className="inline-flex h-7 items-center gap-0.5 rounded-lg bg-[var(--bg-surface)] px-0.5 shadow-xs"
                title={
                  currentUnitPosition && totalUnitsCount
                    ? `Chuyển giữa các nhóm/file trong PR (đang ở nhóm ${currentUnitPosition}/${totalUnitsCount} · Phím k / j)`
                    : 'Chuyển giữa các nhóm/file trong PR (Phím k / j)'
                }
              >
                <button
                  type="button"
                  disabled={!canStepPrevUnit}
                  onClick={() => onStepUnit(-1)}
                  aria-label="Nhóm trước"
                  title="Nhóm/file trước (Phím k)"
                  className="flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-35"
                >
                  <ChevronUp className="h-3.5 w-3.5" />
                </button>
                {!isNarrowDiffPane && (
                  <span className="whitespace-nowrap px-1 text-[10.5px] font-medium text-[var(--text-secondary)] tabular-nums">
                    Nhóm
                    {currentUnitPosition && totalUnitsCount
                      ? ` ${currentUnitPosition}/${totalUnitsCount}`
                      : ''}
                  </span>
                )}
                <button
                  type="button"
                  disabled={!canStepNextUnit}
                  onClick={() => onStepUnit(1)}
                  aria-label="Nhóm tiếp theo"
                  title="Nhóm/file tiếp theo (Phím j)"
                  className="flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-35"
                >
                  <ChevronDown className="h-3.5 w-3.5" />
                </button>
              </div>

              {/* On-Demand AI Deep-Dive per Unit (`✨ Soi AI` — calm secondary surface button) */}
              <div className="relative flex items-center" ref={aiPopoverRef}>
                <button
                  type="button"
                  data-ui-guide="diff-ai-unit-review"
                  disabled={Boolean(aiReviewingUnitId)}
                  aria-expanded={aiPopoverOpen}
                  aria-haspopup="dialog"
                  onClick={handleAiDeepDiveClick}
                  title="Chạy AI soi sâu riêng nhóm này (hữu ích khi quét Kiểm tra tĩnh hoặc muốn hỏi AI trọng tâm cụ thể)"
                  className={`inline-flex h-7 items-center gap-1 rounded-lg bg-[var(--bg-surface)] text-[11px] font-medium text-violet-700 shadow-xs transition-colors hover:bg-violet-500/12 disabled:opacity-55 dark:text-violet-300 dark:hover:bg-violet-500/18 ${
                    isNarrowDiffPane ? 'px-2' : 'px-2.5'
                  }`}
                >
                  {isAiReviewingThisUnit ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Sparkles className="h-3.5 w-3.5" />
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

              {/* Clean Split Action: Đã xem & Tiếp → (uniform h-7 container, h-6 inner buttons) */}
              <div
                data-ui-guide="diff-mark-reviewed"
                className="inline-flex h-7 items-center gap-0.5 overflow-hidden rounded-lg bg-[var(--bg-surface)] p-0.5 shadow-xs"
              >
                {isUnitReviewed ? (
                  <>
                    <button
                      type="button"
                      onClick={() => onToggleUnitReviewed(unit.id)}
                      title="Bỏ đánh dấu Đã xem (Phím v)"
                      className={`inline-flex h-6 items-center gap-1 rounded-md bg-emerald-500/16 text-[11px] font-semibold text-emerald-700 transition-colors hover:bg-emerald-500/24 dark:text-emerald-300 ${
                        isNarrowDiffPane ? 'px-1.5' : 'px-2'
                      }`}
                    >
                      <CheckCircle2 className="h-3 w-3" />
                      <span className="whitespace-nowrap">Đã xem</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => onMarkReviewedAndNext(unit.id)}
                      aria-label={reviewQueueActive ? 'Sang nhóm cần xem tiếp theo' : 'Sang nhóm chưa xem tiếp theo'}
                      title={reviewQueueActive ? 'Sang nhóm cần xem tiếp theo' : 'Sang nhóm chưa xem tiếp theo'}
                      className="flex h-6 w-6 items-center justify-center rounded-md bg-emerald-500/10 text-emerald-700 transition-colors hover:bg-emerald-500/20 dark:text-emerald-300"
                    >
                      <ArrowRight className="h-3 w-3" />
                    </button>
                  </>
                ) : (
                  <>
                    <button
                      type="button"
                      onClick={() => onMarkReviewedAndNext(unit.id)}
                      title={reviewQueueActive
                        ? 'Đánh dấu Đã xem và chuyển tới nhóm cần xem tiếp theo'
                        : 'Đánh dấu Đã xem và chuyển tới nhóm chưa xem tiếp theo'}
                      className={`inline-flex h-6 items-center gap-1 rounded-md bg-emerald-500/12 text-[11px] font-semibold text-emerald-800 transition-colors hover:bg-emerald-500/20 dark:text-emerald-300 ${
                        isNarrowDiffPane ? 'px-1.5' : 'px-2.5'
                      }`}
                    >
                      <span className="whitespace-nowrap">
                        {isNarrowDiffPane ? 'Tiếp' : 'Đã xem & Tiếp'}
                      </span>
                      <ArrowRight className="h-3 w-3 shrink-0" />
                    </button>
                    <button
                      type="button"
                      onClick={() => onToggleUnitReviewed(unit.id)}
                      aria-label="Chỉ đánh dấu Đã xem (Phím v)"
                      title="Chỉ đánh dấu Đã xem — giữ nguyên ở nhóm này (Phím v)"
                      className="flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-emerald-700 dark:hover:text-emerald-300"
                    >
                      <Check className="h-3 w-3" />
                    </button>
                  </>
                )}
              </div>
            </div>
          </div>
        </div>

        {/* Row 2: Unified File Tabs + Smart Diff Controls (1 row when spacious; 2 symmetrically balanced rows when compact) */}
        <div
          className={`shrink-0 bg-[var(--bg-code)] px-2.5 sm:px-3.5 ${
            useSplitFileAndToolbarRows
              ? 'flex flex-col gap-1.5 py-1.5'
              : 'flex min-h-[38px] flex-nowrap items-center justify-between gap-2 py-1'
          }`}
        >
          {/* Zone A: File Switcher / Single-File Name + Status & Copy Path */}
          <div
            className={`flex min-w-0 items-center gap-1.5 ${
              useSplitFileAndToolbarRows ? 'w-full justify-between' : ''
            }`}
          >
            {unit.files.length > 1 ? (
              <>
                <div
                  role="tablist"
                  data-ui-guide="diff-triplet-tabs"
                  aria-label={`Các file trong nhóm ${unit.name}`}
                  className="flex min-w-0 flex-wrap items-center gap-1"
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
                        className={`group flex h-7 shrink-0 items-center gap-1 rounded-lg px-2 text-[11px] transition-all ${
                          isActive
                            ? 'bg-[var(--bg-surface)] font-semibold text-[var(--text-primary)] shadow-xs'
                            : 'bg-transparent font-medium text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-secondary)]'
                        }`}
                        title={file.path}
                      >
                        <span className="max-w-[200px] truncate font-mono text-[11px]">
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

                {/* Compact Active File Status + Copy Full Path Pill */}
                <button
                  type="button"
                  onClick={() => void handleCopyActiveFilePath()}
                  aria-label="Copy đường dẫn file"
                  title={`Copy đường dẫn: ${activeFile.path}`}
                  className={`inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 text-[10px] font-semibold transition-opacity hover:opacity-85 ${fileStatusBadgeClass}`}
                >
                  <span>{fileStatusViLabel}</span>
                  {copiedPath ? (
                    <Check className="h-2.5 w-2.5 stroke-[3]" />
                  ) : (
                    <Copy className="h-2.5 w-2.5 opacity-75" />
                  )}
                </button>
              </>
            ) : (
              <div className="flex min-w-0 items-center gap-1.5 font-mono text-[11px] text-[var(--text-secondary)]">
                <span
                  className={`inline-flex h-6 shrink-0 items-center rounded-md px-2 font-sans text-[10.5px] font-semibold leading-none ${fileStatusBadgeClass}`}
                >
                  {fileStatusViLabel}
                </span>
                <span className="flex min-w-0 items-baseline truncate" title={activeFile.path}>
                  {!isNarrowDiffPane && activeFileParentDir && (
                    <span className="hidden truncate text-[var(--text-muted)] xl:inline">
                      {activeFileParentDir}
                    </span>
                  )}
                  <span className="truncate font-semibold text-[var(--text-primary)]">
                    {activeFileBaseName}
                  </span>
                </span>
                <button
                  type="button"
                  onClick={() => void handleCopyActiveFilePath()}
                  aria-label="Copy đường dẫn file"
                  className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  title={`Copy đường dẫn: ${activeFile.path}`}
                >
                  {copiedPath ? (
                    <Check className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                  ) : (
                    <Copy className="h-3.5 w-3.5" />
                  )}
                </button>
              </div>
            )}
          </div>

          {/* Zone B: Calm, Balanced Diff Controls (Finding Triage on left when split; View Mode · Hiển thị · Editor on right) */}
          <div
            className={`flex shrink-0 items-center gap-1.5 ${
              useSplitFileAndToolbarRows ? 'w-full justify-between' : ''
            }`}
          >
            {/* Left Cluster: Finding Stepper (< Lỗi 1/3 >) + Pending-Only Filter Pill + File Split Bulk Action + Hidden Cards Reminder */}
            <div className="flex items-center gap-1.5">
              {(() => {
                const fileDoneWithPendingElsewhere =
                  filePendingCount === 0 && totalPendingInScope > 0;
                const showStepper = fileFindings.length > 0 || totalPendingInScope > 0;
                const showOnlyPendingPill =
                  Boolean(onToggleOnlyPendingFindings) &&
                  (fileTotalCount > 0 ||
                    totalPendingInScope > 0 ||
                    allTabMatchingFindings.length > 0 ||
                    onlyPendingFindings);
                return (
                  <>
                    {showStepper && (
                      <div
                        data-ui-guide="diff-finding-stepper"
                        className="inline-flex h-7 items-center rounded-lg bg-[var(--bg-surface)] px-0.5 text-[11px] ring-1 ring-inset ring-slate-900/[0.06] dark:ring-white/[0.06]"
                        title={
                          fileDoneWithPendingElsewhere
                            ? `File này không còn lỗi chưa xử lý — bấm < / > hoặc phím p / n để nhảy thẳng tới lỗi chưa xử lý tiếp theo ở file/nhóm khác (còn ${totalPendingInScope} lỗi chờ)`
                            : filePendingCount > 0
                              ? onlyPendingFindings
                                ? `Lỗi chưa xử lý ${focusedIndex >= 0 ? focusedIndex + 1 : 1}/${fileFindings.length}${fileResolvedHiddenCount > 0 ? ` (đang ẩn ${fileResolvedHiddenCount} lỗi đã xử lý)` : ''} · Phím p / n`
                                : `Lỗi ${focusedIndex >= 0 ? focusedIndex + 1 : 1}/${fileFindings.length} (${filePendingCount} chưa xử lý — Phím p / n tự bỏ qua lỗi đã xử lý)`
                              : `Lỗi ${focusedIndex >= 0 ? focusedIndex + 1 : 1}/${fileFindings.length} (đã xử lý hết · Phím p / n)`
                        }
                      >
                        <button
                          type="button"
                          onClick={() => onStepFinding(-1)}
                          aria-label="Lỗi trước"
                          title={
                            fileDoneWithPendingElsewhere
                              ? 'Sang lỗi chưa xử lý trước đó ở file/nhóm khác (Phím p)'
                              : 'Lỗi chưa xử lý trước đó (Phím p)'
                          }
                          className="flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                        >
                          <ChevronLeft className="h-3.5 w-3.5" />
                        </button>
                        {fileDoneWithPendingElsewhere ? (
                          <span className="inline-flex items-center gap-1 whitespace-nowrap px-1.5 text-[10.5px] font-semibold text-emerald-700 dark:text-emerald-300">
                            <Check className="h-3 w-3 shrink-0 stroke-[2.75]" />
                            <span>{isUltraCompactToolbar ? '0 chờ' : 'Xong file'}</span>
                          </span>
                        ) : (
                          <span className="whitespace-nowrap px-1 font-mono text-[11px] font-medium text-[var(--text-secondary)] tabular-nums">
                            {!isUltraCompactToolbar && (
                              <span className="mr-1 font-sans text-[10.5px] text-[var(--text-muted)]">
                                {onlyPendingFindings ? 'Chờ' : 'Lỗi'}
                              </span>
                            )}
                            {focusedIndex >= 0 ? focusedIndex + 1 : 1}/{fileFindings.length}
                            {!onlyPendingFindings &&
                            useSplitFileAndToolbarRows &&
                            !isNarrowDiffPane &&
                            filePendingCount > 0 &&
                            filePendingCount < fileFindings.length
                              ? ` (${filePendingCount} chờ)`
                              : ''}
                          </span>
                        )}
                        <button
                          type="button"
                          onClick={() => onStepFinding(1)}
                          aria-label="Lỗi tiếp theo"
                          title={
                            fileDoneWithPendingElsewhere
                              ? `Sang lỗi chưa xử lý tiếp theo ở file/nhóm khác (còn ${totalPendingInScope} lỗi · Phím n)`
                              : 'Lỗi chưa xử lý tiếp theo — tự bỏ qua lỗi đã xử lý (Phím n)'
                          }
                          className={`flex h-6 w-6 items-center justify-center rounded-md transition-colors ${
                            fileDoneWithPendingElsewhere
                              ? 'text-amber-700 hover:bg-amber-500/16 dark:text-amber-300'
                              : 'text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                          }`}
                        >
                          <ChevronRight className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    )}

                    {showOnlyPendingPill && onToggleOnlyPendingFindings && (
                      <button
                        type="button"
                        data-ui-guide="diff-only-pending-toggle"
                        data-testid="diff-only-pending-toggle"
                        aria-pressed={onlyPendingFindings}
                        aria-label={
                          onlyPendingFindings
                            ? 'Đang lọc chỉ lỗi chưa xử lý — bấm để hiện tất cả'
                            : 'Lọc chỉ lỗi chưa xử lý'
                        }
                        onClick={onToggleOnlyPendingFindings}
                        title={
                          onlyPendingFindings
                            ? `Đang lọc chỉ hiện lỗi chưa review${fileResolvedHiddenCount > 0 ? ` (đang ẩn ${fileResolvedHiddenCount} lỗi đã xử lý trong file này)` : ''} — bấm để hiện tất cả (Phím u)`
                            : 'Chỉ hiện các lỗi chưa review — ẩn lỗi đã chấp nhận / bỏ qua / báo sai (Phím u)'
                        }
                        className={`inline-flex h-7 shrink-0 items-center gap-1.5 rounded-lg px-2 text-[11px] font-medium ring-1 ring-inset transition-colors ${
                          onlyPendingFindings
                            ? 'bg-amber-500/16 font-semibold text-amber-800 ring-amber-500/30 hover:bg-amber-500/24 dark:bg-amber-500/18 dark:text-amber-300 dark:ring-amber-400/30'
                            : 'bg-[var(--bg-surface)] text-[var(--text-secondary)] ring-slate-900/[0.06] hover:bg-[var(--bg-surface-2)] hover:text-[var(--text-primary)] dark:ring-white/[0.06]'
                        }`}
                      >
                        <span
                          aria-hidden="true"
                          className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                            onlyPendingFindings ? 'bg-amber-500' : 'bg-amber-500/65'
                          }`}
                        />
                        <span className="whitespace-nowrap">
                          {isUltraCompactToolbar ? 'Chờ' : 'Chưa xử lý'}
                        </span>
                        {onlyPendingFindings && fileResolvedHiddenCount > 0 && !isNarrowDiffPane && (
                          <span className="rounded bg-amber-500/20 px-1 py-0.5 text-[9.5px] font-semibold leading-none tabular-nums dark:bg-amber-400/20">
                            ẩn {fileResolvedHiddenCount}
                          </span>
                        )}
                      </button>
                    )}
                  </>
                );
              })()}

              {filePendingCount >= 2 && (
                <div ref={fileBulkMenuRef} className="relative">
                  <div
                    data-ui-guide="diff-file-bulk-accept"
                    className="inline-flex h-7 items-stretch overflow-hidden rounded-lg bg-emerald-500/14 text-emerald-800 ring-1 ring-inset ring-emerald-600/20 dark:bg-emerald-500/16 dark:text-emerald-300 dark:ring-emerald-400/22"
                  >
                    <button
                      type="button"
                      disabled={batchBusy}
                      onClick={() => {
                        setFileBulkMenuOpen(false);
                        onAcceptFilePending(activeFile.path);
                      }}
                      className="inline-flex items-center gap-1 pl-2.5 pr-2 text-[11px] font-semibold transition-colors hover:bg-emerald-500/18 focus:outline-none focus-visible:bg-emerald-500/20 active:bg-emerald-500/25 disabled:opacity-50 dark:hover:bg-emerald-400/18"
                      title={`Chấp nhận nhanh toàn bộ ${filePendingCount} lỗi chờ xử lý trong file này`}
                    >
                      <CheckCheck className="h-3.5 w-3.5 shrink-0" />
                      <span className="whitespace-nowrap tabular-nums">
                        {isUltraCompactToolbar ? `${filePendingCount}` : `Chấp nhận ${filePendingCount}`}
                      </span>
                    </button>
                    <span
                      aria-hidden="true"
                      className="w-px self-stretch bg-emerald-600/20 dark:bg-emerald-400/25"
                    />
                    <button
                      type="button"
                      data-ui-guide="diff-file-bulk-dismiss"
                      disabled={batchBusy}
                      aria-label={`Tùy chọn xử lý hàng loạt ${filePendingCount} lỗi trong file`}
                      aria-haspopup="menu"
                      aria-expanded={fileBulkMenuOpen}
                      title={`Tùy chọn hàng loạt (${filePendingCount} lỗi chờ trong file)`}
                      onClick={() => {
                        setDisplayMenuOpen(false);
                        setFileBulkMenuOpen((v) => !v);
                      }}
                      className={`inline-flex items-center justify-center px-1.5 transition-colors hover:bg-emerald-500/18 focus:outline-none focus-visible:bg-emerald-500/20 active:bg-emerald-500/25 disabled:opacity-50 dark:hover:bg-emerald-400/18 ${
                        fileBulkMenuOpen ? 'bg-emerald-500/22 dark:bg-emerald-400/22' : ''
                      }`}
                    >
                      <ChevronDown
                        className={`h-3 w-3 opacity-80 transition-transform duration-150 ${
                          fileBulkMenuOpen ? 'rotate-180' : ''
                        }`}
                      />
                    </button>
                  </div>

                  <MotionPopover
                    open={fileBulkMenuOpen}
                    align="left"
                    role="menu"
                    ariaLabel="Thao tác hàng loạt cho file"
                    className="prism-modal absolute left-0 top-full z-50 mt-1.5 min-w-[228px] max-w-[290px] rounded-xl border border-slate-200/90 p-1 shadow-xl dark:border-white/10"
                  >
                    <button
                      type="button"
                      role="menuitem"
                      disabled={batchBusy}
                      onClick={() => {
                        setFileBulkMenuOpen(false);
                        onDismissFilePending(activeFile.path);
                      }}
                      className="flex w-full items-start gap-2 rounded-lg px-2.5 py-1.5 text-left transition-colors hover:bg-rose-500/10 disabled:opacity-50 dark:hover:bg-rose-500/14"
                    >
                      <XCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-600 dark:text-rose-400" />
                      <div className="min-w-0 flex-1">
                        <div className="text-[11.5px] font-semibold text-[var(--text-primary)]">
                          Bỏ qua cả {filePendingCount} lỗi trong file
                        </div>
                        <div className="truncate font-mono text-[10px] text-[var(--text-muted)]">
                          {activeFileBaseName}
                        </div>
                      </div>
                    </button>
                  </MotionPopover>
                </div>
              )}

              {/* Reminder Chip ONLY when Cards are Hidden so user never forgets why findings disappeared */}
              {cardsCollapsed && fileFindings.length > 0 && (
                <button
                  type="button"
                  onClick={onToggleCardsCollapsed}
                  title="Đang ẩn thẻ lỗi — bấm để hiện lại (Phím c)"
                  className="inline-flex h-7 items-center gap-1 rounded-lg bg-amber-500/16 px-2 text-[10.5px] font-semibold text-amber-800 transition-colors hover:bg-amber-500/24 dark:text-amber-300"
                >
                  <Eye className="h-3.5 w-3.5 shrink-0" />
                  <span className="whitespace-nowrap">Đang ẩn thẻ</span>
                  <X className="h-3 w-3 shrink-0 opacity-75" />
                </button>
              )}
            </div>

            {!useSplitFileAndToolbarRows &&
              (fileFindings.length > 0 ||
                totalPendingInScope > 0 ||
                fileTotalCount > 0 ||
                onlyPendingFindings ||
                filePendingCount >= 2) && (
              <span
                aria-hidden="true"
                className="h-4 w-px shrink-0 bg-slate-900/10 dark:bg-white/10"
              />
            )}

            {/* Right Cluster: Uniform View Mode Segmented Control · Neutral Display Popover │ Neutral Open in IDE */}
            <div className="flex items-center gap-1.5">
              <div
                data-ui-guide="diff-view-mode"
                className="inline-flex h-7 items-center rounded-lg bg-[var(--bg-surface-2)] p-0.5 ring-1 ring-inset ring-slate-900/[0.06] dark:ring-white/[0.06]"
              >
                <button
                  type="button"
                  onClick={() => onChangeDiffViewMode('unified')}
                  aria-label="Xem Diff gộp (Unified)"
                  aria-pressed={diffViewMode === 'unified'}
                  title="Xem Diff gộp (Unified)"
                  className={`flex h-6 items-center justify-center gap-1 rounded-md px-1.5 text-[10.5px] font-medium transition-colors ${
                    diffViewMode === 'unified'
                      ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs'
                      : 'text-[var(--text-muted)] hover:text-[var(--text-secondary)]'
                  }`}
                >
                  <Rows3 className="h-3.5 w-3.5 shrink-0" />
                  {showDiffViewModeLabels && <span>Gộp</span>}
                </button>
                <button
                  type="button"
                  onClick={() => onChangeDiffViewMode('split')}
                  aria-label="Xem Diff song song (Split)"
                  aria-pressed={diffViewMode === 'split'}
                  title={
                    diffViewMode === 'split' && isTooNarrowForSplit
                      ? 'Khung code đang hẹp (< 680px) — tự tạm gộp Unified để dễ đọc; phóng rộng cửa sổ sẽ tự trả lại Split'
                      : 'Xem Diff 2 cột (Split)'
                  }
                  className={`relative flex h-6 items-center justify-center gap-1 rounded-md px-1.5 text-[10.5px] font-medium transition-colors ${
                    diffViewMode === 'split'
                      ? isTooNarrowForSplit
                        ? 'bg-amber-500/18 text-amber-700 dark:text-amber-300'
                        : 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs'
                      : 'text-[var(--text-muted)] hover:text-[var(--text-secondary)]'
                  }`}
                >
                  <Columns2 className="h-3.5 w-3.5 shrink-0" />
                  {showDiffViewModeLabels && <span>2 cột</span>}
                </button>
                <button
                  type="button"
                  onClick={() => onChangeDiffViewMode('cards')}
                  aria-label="Chế độ Chỉ lỗi (bấm để xem code)"
                  aria-pressed={diffViewMode === 'cards'}
                  title="Chế độ Chỉ lỗi — chỉ hiện các thẻ lỗi cho gọn, bấm vào thẻ để mở đoạn code liên quan"
                  className={`flex h-6 items-center justify-center gap-1 rounded-md px-1.5 text-[10.5px] font-medium transition-colors ${
                    diffViewMode === 'cards'
                      ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs'
                      : 'text-[var(--text-muted)] hover:text-[var(--text-secondary)]'
                  }`}
                >
                  <LayoutList className="h-3.5 w-3.5 shrink-0" />
                  {showDiffViewModeLabels && <span>Chỉ lỗi</span>}
                </button>
              </div>

              {/* Unified Display Options Popover (calm neutral tone; tiny violet dot only when customized) */}
              <div ref={displayMenuRef} className="relative">
                <button
                  type="button"
                  data-ui-guide="diff-display-options"
                  onClick={() => {
                    setFileBulkMenuOpen(false);
                    setDisplayMenuOpen((v) => !v);
                  }}
                  aria-haspopup="menu"
                  aria-expanded={displayMenuOpen}
                  aria-label="Tùy chọn hiển thị Code Diff"
                  title={
                    nonDefaultDisplayCount > 0
                      ? `Tùy chọn hiển thị (${nonDefaultDisplayCount} mục đang tùy chỉnh)`
                      : 'Tùy chọn hiển thị (Tập trung quanh lỗi, Thu gọn thẻ, Ẩn thẻ, Xuống dòng...)'
                  }
                  className={`inline-flex h-7 items-center justify-center gap-1.5 rounded-lg px-2 text-[11px] font-medium ring-1 ring-inset transition-colors ${
                    displayMenuOpen
                      ? 'bg-violet-500/16 text-violet-700 ring-violet-500/25 dark:text-violet-300 dark:ring-violet-400/25'
                      : 'bg-[var(--bg-surface)] text-[var(--text-secondary)] ring-slate-900/[0.06] hover:bg-[var(--bg-surface-2)] hover:text-[var(--text-primary)] dark:ring-white/[0.06]'
                  }`}
                >
                  <SlidersHorizontal className="h-3.5 w-3.5 shrink-0" />
                  {!isNarrowDiffPane && <span className="whitespace-nowrap">Hiển thị</span>}
                  {nonDefaultDisplayCount > 0 && (
                    <span
                      aria-hidden="true"
                      className="h-1.5 w-1.5 shrink-0 rounded-full bg-violet-500"
                    />
                  )}
                </button>

              <MotionPopover
                open={displayMenuOpen}
                align="right"
                role="menu"
                ariaLabel="Tùy chọn hiển thị Code Diff"
                className="prism-modal absolute right-0 top-full z-50 mt-1.5 flex w-[288px] flex-col gap-1.5 rounded-2xl p-2 shadow-xl"
              >
                <div className="px-1.5 pt-0.5 text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                  Tùy chọn hiển thị Diff
                </div>

                <div className="flex flex-col gap-0.5 rounded-xl bg-[var(--bg-canvas)]/70 p-1">
                  {/* 1. Focus Mode (±4 lines around findings) */}
                  {(fileFindings.length > 0 || focusMode || effectiveFocusMode) && (
                    <button
                      type="button"
                      role="menuitemcheckbox"
                      aria-checked={focusMode}
                      onClick={onToggleFocusMode}
                      className="flex w-full items-center justify-between gap-2.5 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-[var(--bg-hover)]"
                    >
                      <span className="flex min-w-0 items-start gap-2">
                        <Crosshair className="mt-0.5 h-3.5 w-3.5 shrink-0 text-violet-600 dark:text-violet-400" />
                        <span className="min-w-0">
                          <span className="block text-[11.5px] font-medium text-[var(--text-primary)]">
                            Chỉ hiện code quanh lỗi
                          </span>
                          <span className="block text-[10px] leading-snug text-[var(--text-muted)]">
                            Thu gọn các đoạn sạch (±4 dòng quanh lỗi)
                          </span>
                        </span>
                      </span>
                      <span
                        aria-hidden="true"
                        className={`relative inline-flex h-4 w-7 shrink-0 items-center rounded-full transition-colors ${
                          focusMode ? 'bg-violet-500' : 'bg-[var(--bg-surface-2)]'
                        }`}
                      >
                        <span
                          className={`h-3 w-3 rounded-full bg-white shadow-sm transition-transform ${
                            focusMode ? 'translate-x-3.5' : 'translate-x-0.5'
                          }`}
                        />
                      </span>
                    </button>
                  )}

                  {/* 2. Focus-Expand 1 Card at a time */}
                  {fileFindings.length >= 2 && (
                    <button
                      type="button"
                      role="menuitemcheckbox"
                      aria-checked={focusExpandMode}
                      onClick={handleToggleFocusExpandMode}
                      className="flex w-full items-center justify-between gap-2.5 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-[var(--bg-hover)]"
                    >
                      <span className="flex min-w-0 items-start gap-2">
                        <FoldVertical className="mt-0.5 h-3.5 w-3.5 shrink-0 text-sky-600 dark:text-sky-400" />
                        <span className="min-w-0">
                          <span className="block text-[11.5px] font-medium text-[var(--text-primary)]">
                            Tập trung 1 thẻ lỗi
                          </span>
                          <span className="block text-[10px] leading-snug text-[var(--text-muted)]">
                            Chỉ bung thẻ đang chọn để rộng khung code
                          </span>
                        </span>
                      </span>
                      <span
                        aria-hidden="true"
                        className={`relative inline-flex h-4 w-7 shrink-0 items-center rounded-full transition-colors ${
                          focusExpandMode ? 'bg-violet-500' : 'bg-[var(--bg-surface-2)]'
                        }`}
                      >
                        <span
                          className={`h-3 w-3 rounded-full bg-white shadow-sm transition-transform ${
                            focusExpandMode ? 'translate-x-3.5' : 'translate-x-0.5'
                          }`}
                        />
                      </span>
                    </button>
                  )}

                  {/* 3. Hide All Finding Cards */}
                  {fileFindings.length > 0 && (
                    <button
                      type="button"
                      role="menuitemcheckbox"
                      aria-checked={cardsCollapsed}
                      onClick={onToggleCardsCollapsed}
                      className="flex w-full items-center justify-between gap-2.5 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-[var(--bg-hover)]"
                    >
                      <span className="flex min-w-0 items-start gap-2">
                        <MessageSquareOff className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
                        <span className="min-w-0">
                          <span className="flex items-center gap-1.5 text-[11.5px] font-medium text-[var(--text-primary)]">
                            <span>Ẩn thẻ nhận xét</span>
                            <kbd className="rounded bg-[var(--bg-surface-2)] px-1 font-mono text-[9.5px] font-normal text-[var(--text-muted)]">
                              c
                            </kbd>
                          </span>
                          <span className="block text-[10px] leading-snug text-[var(--text-muted)]">
                            Đọc code thuần không bị chen thẻ lỗi
                          </span>
                        </span>
                      </span>
                      <span
                        aria-hidden="true"
                        className={`relative inline-flex h-4 w-7 shrink-0 items-center rounded-full transition-colors ${
                          cardsCollapsed ? 'bg-amber-500' : 'bg-[var(--bg-surface-2)]'
                        }`}
                      >
                        <span
                          className={`h-3 w-3 rounded-full bg-white shadow-sm transition-transform ${
                            cardsCollapsed ? 'translate-x-3.5' : 'translate-x-0.5'
                          }`}
                        />
                      </span>
                    </button>
                  )}

                  {/* 4. Wrap Long Lines */}
                  <button
                    type="button"
                    role="menuitemcheckbox"
                    aria-checked={wrapLines}
                    onClick={() => setWrapLines((v) => !v)}
                    className="flex w-full items-center justify-between gap-2.5 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-[var(--bg-hover)]"
                  >
                    <span className="flex min-w-0 items-start gap-2">
                      <WrapText className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--text-secondary)]" />
                      <span className="min-w-0">
                        <span className="block text-[11.5px] font-medium text-[var(--text-primary)]">
                          Tự động xuống dòng
                        </span>
                        <span className="block text-[10px] leading-snug text-[var(--text-muted)]">
                          Không cần cuộn ngang với dòng code dài
                        </span>
                      </span>
                    </span>
                    <span
                      aria-hidden="true"
                      className={`relative inline-flex h-4 w-7 shrink-0 items-center rounded-full transition-colors ${
                        wrapLines ? 'bg-violet-500' : 'bg-[var(--bg-surface-2)]'
                      }`}
                    >
                      <span
                        className={`h-3 w-3 rounded-full bg-white shadow-sm transition-transform ${
                          wrapLines ? 'translate-x-3.5' : 'translate-x-0.5'
                        }`}
                      />
                    </span>
                  </button>

                  {/* 5. Semantic Diff (when file has format-only / moved blocks) */}
                  {hasSemanticNoise && (
                    <button
                      type="button"
                      role="menuitemcheckbox"
                      aria-checked={semanticDiffEnabled}
                      onClick={handleToggleSemanticDiff}
                      className="flex w-full items-center justify-between gap-2.5 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-[var(--bg-hover)]"
                    >
                      <span className="flex min-w-0 items-start gap-2">
                        <ArrowLeftRight className="mt-0.5 h-3.5 w-3.5 shrink-0 text-cyan-600 dark:text-cyan-400" />
                        <span className="min-w-0">
                          <span className="block text-[11.5px] font-medium text-[var(--text-primary)]">
                            Lọc diff format &amp; di chuyển
                          </span>
                          <span className="block text-[10px] leading-snug text-[var(--text-muted)]">
                            Ẩn {formatOnlyHunkSet.size} hunk format · {movedBlocks.length} khối di chuyển
                          </span>
                        </span>
                      </span>
                      <span
                        aria-hidden="true"
                        className={`relative inline-flex h-4 w-7 shrink-0 items-center rounded-full transition-colors ${
                          semanticDiffEnabled ? 'bg-cyan-500' : 'bg-[var(--bg-surface-2)]'
                        }`}
                      >
                        <span
                          className={`h-3 w-3 rounded-full bg-white shadow-sm transition-transform ${
                            semanticDiffEnabled ? 'translate-x-3.5' : 'translate-x-0.5'
                          }`}
                        />
                      </span>
                    </button>
                  )}
                </div>

                {/* Full Path Readout & 1-Click Copy */}
                <button
                  type="button"
                  onClick={() => void handleCopyActiveFilePath()}
                  className="flex w-full items-center justify-between gap-2 rounded-xl bg-[var(--bg-canvas)]/70 px-2.5 py-1.5 text-left transition-colors hover:bg-[var(--bg-hover)]"
                  title="Bấm để copy đường dẫn đầy đủ"
                >
                  <span className="min-w-0 truncate font-mono text-[10px] text-[var(--text-secondary)]">
                    {activeFile.path}
                  </span>
                  <span className="inline-flex shrink-0 items-center gap-1 text-[10px] font-medium text-violet-700 dark:text-violet-300">
                    {copiedPath ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                    <span>{copiedPath ? 'Đã copy' : 'Copy'}</span>
                  </span>
                </button>
              </MotionPopover>
            </div>

            <span
              aria-hidden="true"
              className="h-4 w-px shrink-0 bg-slate-900/10 dark:bg-white/10"
            />

            {/* Open in Editor (1-Click Handoff — uniform h-7 neutral button with Code2 icon & optional editor label) */}
            {onOpenInEditor ? (
              <button
                type="button"
                data-ui-guide="diff-open-editor"
                disabled={activeFile.status === 'deleted'}
                onClick={() => {
                  const firstFindingLine =
                    fileFindings.find((f) => f.id === focusedFindingId)?.line ??
                    fileFindings[0]?.line ??
                    activeFile.hunks[0]?.newStart ??
                    1;
                  onOpenInEditor(activeFile.path, Math.max(1, firstFindingLine || 1));
                }}
                aria-label={`Mở file này trong ${editorLabel || 'Editor'} (phím O)`}
                title={
                  activeFile.status === 'deleted'
                    ? 'File đã bị xóa trong PR — không thể mở trên đĩa'
                    : `Mở file này trong ${editorLabel || 'Editor'} (phím O)`
                }
                className="inline-flex h-7 min-w-7 items-center justify-center gap-1.5 rounded-lg bg-[var(--bg-surface)] px-2 text-[11px] font-medium text-[var(--text-secondary)] ring-1 ring-inset ring-slate-900/[0.06] transition-colors hover:bg-[var(--bg-surface-2)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-45 dark:ring-white/[0.06]"
              >
                <Code2 className="h-3.5 w-3.5 shrink-0" />
                {showDiffViewModeLabels && editorLabel && (
                  <span className="max-w-[72px] truncate">{editorLabel}</span>
                )}
              </button>
            ) : (
              <div
                data-ui-guide="diff-open-editor"
                className="relative inline-flex h-7 items-center gap-0.5 rounded-lg bg-[var(--bg-surface)] p-0.5 ring-1 ring-inset ring-slate-900/[0.06] dark:ring-white/[0.06]"
                ref={editorMenuRef}
              >
                <button
                  type="button"
                  onClick={() => handleOpenInEditor()}
                  title={`Mở file này trong ${preferredEditor === 'cursor' ? 'Cursor' : 'VS Code'}`}
                  className="flex h-6 items-center gap-1 rounded-md px-1.5 text-[11px] font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  <Code2 className="h-3.5 w-3.5 text-sky-700 dark:text-sky-300" />
                  <span className="hidden 2xl:inline">
                    {preferredEditor === 'cursor' ? 'Cursor' : 'VS Code'}
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => setEditorMenuOpen((v) => !v)}
                  title="Đổi trình soạn thảo (VS Code / Cursor)"
                  className="flex h-6 items-center rounded-md px-1 text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  <ChevronDown className="h-3 w-3" />
                </button>

                {editorMenuOpen && (
                  <div className="prism-modal animate-fade-slide-up absolute right-0 top-8 z-40 w-36 rounded-lg p-1">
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
        </div>

        {/* Scrollable Diff + Inline Finding Cards */}
        <div ref={scrollContainerRef} className="flex-1 overflow-auto bg-[var(--bg-code)]">
          {effectiveDiffViewMode === 'cards' ? (() => {
            const visibleCards =
              cardsScope === 'pr'
                ? allTabFindings
                : cardsScope === 'unit'
                  ? sortedUnitFindings
                  : fileFindings;
            const totalInCardsScope =
              cardsScope === 'pr'
                ? allTabMatchingFindings.length
                : cardsScope === 'unit'
                  ? allUnitMatchingFindings.length
                  : allFileMatchingFindings.length;
            const hiddenResolvedInCardsScope = onlyPendingFindings
              ? Math.max(0, totalInCardsScope - visibleCards.length)
              : 0;
            const allCodeExpanded =
              visibleCards.length > 0 &&
              visibleCards.every((f) => Boolean(expandedCardCodeIds[f.id]));

            return (
              <div className="flex w-full flex-col gap-3.5 px-3 py-4 pb-14">
                {/* Cards-Only Mode Toolbar */}
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-[var(--bg-surface)]/85 px-3 py-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="mr-1 inline-flex items-center gap-1 text-[11px] font-semibold text-[var(--text-primary)]">
                      <LayoutList className="h-3.5 w-3.5 text-violet-600 dark:text-violet-400" />
                      Chỉ lỗi
                    </span>
                    {(
                      [
                        ['file', `File này (${fileFindings.length})`],
                        ['unit', `Nhóm này (${sortedUnitFindings.length})`],
                        ['pr', `Toàn PR (${allTabFindings.length})`]
                      ] as const
                    ).map(([scopeId, label]) => (
                      <button
                        key={scopeId}
                        type="button"
                        onClick={() => setCardsScope(scopeId)}
                        className={`rounded-lg px-2 py-0.5 text-[11px] font-medium transition-colors ${
                          cardsScope === scopeId
                            ? 'bg-violet-500/18 text-violet-700 dark:text-violet-200'
                            : 'bg-[var(--bg-surface-2)]/70 text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                        }`}
                      >
                        {label}
                      </button>
                    ))}
                    {onToggleOnlyPendingFindings && (
                      <button
                        type="button"
                        aria-pressed={onlyPendingFindings}
                        onClick={onToggleOnlyPendingFindings}
                        title={
                          onlyPendingFindings
                            ? 'Đang chỉ hiện lỗi chưa xử lý — bấm để xem cả lỗi đã xử lý (Phím u)'
                            : 'Lọc chỉ hiện lỗi chưa xử lý (Phím u)'
                        }
                        className={`inline-flex items-center gap-1 rounded-lg px-2 py-0.5 text-[11px] font-medium transition-colors ${
                          onlyPendingFindings
                            ? 'bg-amber-500/18 font-semibold text-amber-800 dark:text-amber-300'
                            : 'bg-[var(--bg-surface-2)]/70 text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                        }`}
                      >
                        <span className="h-1.5 w-1.5 rounded-full bg-amber-500" />
                        <span>Chỉ chưa xử lý</span>
                      </button>
                    )}
                  </div>

                  <div className="flex items-center gap-2">
                    {visibleCards.length > 0 && (
                      <button
                        type="button"
                        onClick={() => {
                          if (allCodeExpanded) {
                            setExpandedCardCodeIds({});
                          } else {
                            const next: Record<string, boolean> = {};
                            for (const f of visibleCards) next[f.id] = true;
                            setExpandedCardCodeIds(next);
                          }
                        }}
                        className="inline-flex items-center gap-1 rounded-lg bg-[var(--bg-surface-2)] px-2 py-1 text-[10.5px] font-medium text-[var(--text-secondary)] transition-colors hover:text-[var(--text-primary)]"
                      >
                        <Code2 className="h-3 w-3" />
                        <span>{allCodeExpanded ? 'Ẩn code tất cả' : 'Mở code tất cả'}</span>
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => onChangeDiffViewMode('unified')}
                      className="inline-flex items-center gap-1 rounded-lg bg-[var(--bg-surface-2)] px-2 py-1 text-[10.5px] font-medium text-violet-700 transition-colors hover:bg-violet-500/15 dark:text-violet-300"
                    >
                      <Rows3 className="h-3 w-3" />
                      <span>Xem full diff</span>
                    </button>
                  </div>
                </div>

                {visibleCards.length === 0 ? (
                  <div
                    data-testid={cardsScope === 'file' && hiddenResolvedInCardsScope > 0 ? 'diff-all-resolved-banner' : undefined}
                    className="flex flex-col items-center justify-center gap-2.5 rounded-2xl bg-[var(--bg-surface)]/70 px-6 py-10 text-center"
                  >
                    <CheckCircle2 className="h-6 w-6 text-emerald-600 dark:text-emerald-400" />
                    <div className="text-xs font-semibold text-[var(--text-primary)]">
                      {hiddenResolvedInCardsScope > 0
                        ? cardsScope === 'file'
                          ? `File này đã xử lý xong toàn bộ ${hiddenResolvedInCardsScope} lỗi.`
                          : cardsScope === 'unit'
                            ? `Nhóm này đã xử lý xong toàn bộ ${hiddenResolvedInCardsScope} lỗi.`
                            : `Toàn bộ PR đã xử lý xong toàn bộ ${hiddenResolvedInCardsScope} lỗi.`
                        : cardsScope === 'file'
                          ? 'File này không có lỗi nào khớp bộ lọc hiện tại.'
                          : cardsScope === 'unit'
                            ? 'Nhóm này không có lỗi nào khớp bộ lọc hiện tại.'
                            : 'Toàn bộ PR không có lỗi nào khớp bộ lọc hiện tại.'}
                    </div>
                    <div className="flex flex-wrap items-center justify-center gap-2">
                      {cardsScope === 'file' && totalPendingInScope > 0 && (
                        <button
                          type="button"
                          onClick={() => onStepFinding(1)}
                          className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-3 py-1 text-[11px] font-semibold text-white hover:bg-emerald-700 dark:bg-emerald-500 dark:text-slate-950 dark:hover:bg-emerald-400"
                        >
                          <span>Sang lỗi chưa xử lý tiếp theo</span>
                          <ArrowRight className="h-3 w-3" />
                        </button>
                      )}
                      {cardsScope === 'file' && sortedUnitFindings.length > 0 && (
                        <button
                          type="button"
                          onClick={() => setCardsScope('unit')}
                          className="rounded-lg bg-violet-500/16 px-3 py-1 text-[11px] font-semibold text-violet-700 hover:bg-violet-500/24 dark:text-violet-200"
                        >
                          Xem {sortedUnitFindings.length} lỗi {onlyPendingFindings ? 'chưa xử lý ' : ''}trong nhóm này
                        </button>
                      )}
                      {cardsScope !== 'pr' && allTabFindings.length > 0 && (
                        <button
                          type="button"
                          onClick={() => setCardsScope('pr')}
                          className="rounded-lg bg-violet-500/16 px-3 py-1 text-[11px] font-semibold text-violet-700 hover:bg-violet-500/24 dark:text-violet-200"
                        >
                          Xem tất cả {allTabFindings.length} lỗi {onlyPendingFindings ? 'chưa xử lý ' : ''}toàn PR
                        </button>
                      )}
                      {hiddenResolvedInCardsScope > 0 && onToggleOnlyPendingFindings && (
                        <button
                          type="button"
                          onClick={onToggleOnlyPendingFindings}
                          className="rounded-lg bg-[var(--bg-surface-2)] px-3 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                        >
                          Hiện {hiddenResolvedInCardsScope} lỗi đã xử lý
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => onChangeDiffViewMode('unified')}
                        className="rounded-lg bg-[var(--bg-surface-2)] px-3 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                      >
                        Quay lại xem full diff
                      </button>
                    </div>
                  </div>
                ) : (
                  visibleCards.map((finding) => {
                    const appliedPatch = appliedPatches?.[finding.id];
                    const codeExpanded = Boolean(expandedCardCodeIds[finding.id]);
                    const targetFile = fileByPath.get(finding.filePath);
                    return (
                      <InlineFindingCard
                        key={finding.id}
                        finding={finding}
                        focused={finding.id === focusedFindingId}
                        compactPending={false}
                        isAnchored={false}
                        manualExpanded={Boolean(expandedResolvedIds[finding.id])}
                        onToggleExpand={handleToggleResolvedExpanded}
                        sameRulePendingCount={pendingByRuleId.get(finding.ruleId) ?? 0}
                        sameRuleFindings={findingsByRuleId.get(finding.ruleId) ?? EMPTY_FINDINGS}
                        onJumpToFinding={onJumpToFinding}
                        batchBusy={batchBusy}
                        onFocus={onFocusFinding}
                        onUpdate={onUpdateFinding}
                        onDeleteManual={onDeleteManualFinding}
                        onBatchUpdateRule={onBatchUpdateRule}
                        onDisableRuleForProject={onDisableRuleForProject}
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
                        onOpenPrHealer={onOpenPrHealer}
                        showFileLocationBadge={cardsScope !== 'file'}
                        codeExpanded={codeExpanded}
                        onToggleCardCode={handleToggleCardCode}
                        inlineCodeSlot={
                          codeExpanded ? (
                            <FindingDiffSnippet
                              file={targetFile}
                              finding={finding}
                              wrapLines={wrapLines}
                              onPeekFile={onPeekFile}
                              onOpenInFullDiff={() => {
                                onChangeDiffViewMode('unified');
                                if (onJumpToFinding) {
                                  onJumpToFinding(finding);
                                } else {
                                  onFocusFinding(finding.id);
                                }
                              }}
                            />
                          ) : undefined
                        }
                      />
                    );
                  })
                )}
              </div>
            );
          })() : (
            <>
          {/* Resolved-File Banner when Pending-Only Filter hides all resolved findings in this file */}
          {onlyPendingFindings && filePendingCount === 0 && fileResolvedHiddenCount > 0 && (
            <div
              style={stickyStyle}
              data-testid="diff-all-resolved-banner"
              className="sticky left-0 z-10 flex flex-wrap items-center justify-between gap-2 border-b border-emerald-500/15 bg-emerald-500/[0.07] px-3 py-2 font-sans text-xs dark:border-emerald-400/15 dark:bg-emerald-500/[0.09]"
            >
              <div className="flex min-w-0 items-center gap-2 text-emerald-800 dark:text-emerald-200">
                <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
                <span className="font-medium">
                  File này đã xử lý xong {fileResolvedHiddenCount} lỗi
                </span>
                <span className="hidden text-[11px] text-emerald-700/80 sm:inline dark:text-emerald-300/80">
                  (đang ẩn theo bộ lọc Chưa xử lý)
                </span>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                {totalPendingInScope > 0 && (
                  <button
                    type="button"
                    onClick={() => onStepFinding(1)}
                    className="inline-flex h-6 items-center gap-1 rounded-md bg-emerald-600 px-2.5 text-[11px] font-semibold text-white transition-colors hover:bg-emerald-700 dark:bg-emerald-500 dark:text-slate-950 dark:hover:bg-emerald-400"
                  >
                    <span>Lỗi chưa xử lý tiếp theo</span>
                    <ArrowRight className="h-3 w-3 shrink-0" />
                  </button>
                )}
                {onToggleOnlyPendingFindings && (
                  <button
                    type="button"
                    onClick={onToggleOnlyPendingFindings}
                    className="inline-flex h-6 items-center gap-1 rounded-md bg-[var(--bg-surface)] px-2 text-[11px] font-medium text-[var(--text-secondary)] ring-1 ring-inset ring-slate-900/10 transition-colors hover:text-[var(--text-primary)] dark:ring-white/10"
                  >
                    <Eye className="h-3 w-3 shrink-0" />
                    <span>Hiện {fileResolvedHiddenCount} lỗi đã xử lý</span>
                  </button>
                )}
              </div>
            </div>
          )}

          {/* File-level / Unanchored Findings */}
          {topFindings.length > 0 && (
            <div
              style={stickyStyle}
              className="sticky left-0 z-10 flex flex-col gap-2.5 bg-[var(--bg-canvas)]/80 px-2.5 py-4"
            >
              {cardsCollapsed ? (() => {
                const pendingTop = topFindings.filter((f) => f.decision === 'pending').length;
                const focusedInTop = topFindings.some((f) => f.id === focusedFindingId);
                const primaryTop =
                  topFindings.find((f) => f.id === focusedFindingId) ?? topFindings[0];
                return (
                  <div className="w-full" data-finding-id={primaryTop.id}>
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
                <div className="flex w-full flex-col gap-2.5">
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
                  sameRuleFindings={findingsByRuleId.get(finding.ruleId) ?? EMPTY_FINDINGS}
                  onJumpToFinding={onJumpToFinding}
                        batchBusy={batchBusy}
                        onFocus={onFocusFinding}
                        onUpdate={onUpdateFinding}
                        onDeleteManual={onDeleteManualFinding}
                        onBatchUpdateRule={onBatchUpdateRule}
                        onDisableRuleForProject={onDisableRuleForProject}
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
              className="sticky left-0 z-10 flex flex-col gap-2 bg-[var(--bg-canvas)]/85 px-2.5 py-3.5"
            >
              <div className="flex w-full flex-col gap-2">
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
              } ${completionNotice ? 'pb-4' : 'pb-14'} font-mono text-[12px] leading-[1.6]`}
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

                // Compute expandable hidden context gap BEFORE this hunk (GitHub-style context expansion)
                const canExpandContext =
                  Boolean(repoPath.trim()) &&
                  !activeFile.isBinary &&
                  activeFile.status !== 'deleted' &&
                  hunk.newStart > 1;
                let gapStartNew = 0;
                let gapEndNew = 0;
                if (canExpandContext) {
                  if (hIdx === 0) {
                    gapStartNew = 1;
                    gapEndNew = hunk.newStart - 1;
                  } else {
                    const prevHunk = activeFile.hunks[hIdx - 1];
                    const prevEndNew = prevHunk.newStart + Math.max(0, prevHunk.newCount) - 1;
                    gapStartNew = prevEndNew + 1;
                    gapEndNew = hunk.newStart - 1;
                  }
                }
                const gapCount = gapEndNew >= gapStartNew ? gapEndNew - gapStartNew + 1 : 0;
                const gapKey = `${activeFile.path}:gap:${hIdx}:${gapStartNew}-${gapEndNew}`;
                const expandedGapRows = gapCount > 0 ? expandedContextMap[gapKey] : undefined;
                const oldNewDelta = hunk.oldStart - hunk.newStart;
                const renderGapExpander = () => {
                  if (gapCount <= 0) return null;
                  if (expandedGapRows && expandedGapRows.length > 0) {
                    return (
                      <div key={`exp-gap-${gapKey}`}>
                        {expandedGapRows.map((entry, gIdx) => {
                          const expKey = `gap-${hIdx}-${gIdx}`;
                          if (effectiveDiffViewMode === 'split') {
                            const splitGapRow: SplitRow = {
                              left: entry,
                              right: entry,
                              anchorKeys: [],
                              lineNumbers: [entry.line.newLineNumber ?? 0]
                            };
                            return (
                              <SplitDiffLineRow
                                key={expKey}
                                row={splitGapRow}
                                rowKey={expKey}
                                highlighted={false}
                                primaryLine={entry.line.newLineNumber ?? 0}
                                wrapLines={wrapLines}
                                onStartComment={handleStartComment}
                                onSyncSplitScroll={handleSyncSplitScroll}
                              />
                            );
                          }
                          return (
                            <UnifiedDiffLineRow
                              key={expKey}
                              line={entry.line}
                              rowKey={expKey}
                              tokens={entry.tokens}
                              highlighted={false}
                              wrapLines={wrapLines}
                              onStartComment={handleStartComment}
                            />
                          );
                        })}
                      </div>
                    );
                  }
                  const expandEnd = gapEndNew;
                  const expandStart =
                    gapCount <= 40 ? gapStartNew : Math.max(gapStartNew, gapEndNew - 19);
                  const isLoadingGap = loadingContextGapKey === gapKey;
                  return (
                    <div
                      key={`gap-bar-${gapKey}`}
                      style={stickyStyle}
                      className="sticky left-0 z-10 flex items-center justify-center gap-2 bg-[var(--bg-elevated)]/45 px-4 py-0.5 font-sans text-[10.5px] text-[var(--text-muted)]"
                    >
                      <button
                        type="button"
                        disabled={isLoadingGap}
                        onClick={() =>
                          void handleExpandHunkGap(
                            gapKey,
                            activeFile.path,
                            expandStart,
                            expandEnd,
                            oldNewDelta
                          )
                        }
                        className="inline-flex items-center gap-1 rounded px-2 py-0.5 font-medium text-sky-600 transition-colors hover:bg-sky-500/12 disabled:opacity-50 dark:text-sky-300"
                      >
                        <ChevronUp className="h-3 w-3" />
                        {isLoadingGap
                          ? 'Đang mở dòng ngữ cảnh...'
                          : gapCount <= 40
                            ? `Mở ${gapCount} dòng ẩn (dòng ${gapStartNew}–${gapEndNew})`
                            : `Mở thêm 20 dòng trên (trong ${gapCount} dòng ẩn)`}
                      </button>
                      {gapCount > 40 && gapCount <= 250 && (
                        <button
                          type="button"
                          disabled={isLoadingGap}
                          onClick={() =>
                            void handleExpandHunkGap(
                              gapKey,
                              activeFile.path,
                              gapStartNew,
                              gapEndNew,
                              oldNewDelta
                            )
                          }
                          className="rounded px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                        >
                          Mở tất cả {gapCount} dòng
                        </button>
                      )}
                    </div>
                  );
                };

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

                    const leftSeverity = getLineAnchoredSeverity(leftFindings);
                    const rightSeverity = getLineAnchoredSeverity(rightFindings);

                    return (
                      <React.Fragment key={rowKey}>
                        <SplitDiffLineRow
                          row={row}
                          rowKey={rowKey}
                          highlighted={isLineHighlighted}
                          leftSeverity={leftSeverity}
                          rightSeverity={rightSeverity}
                          primaryLine={anchorLine}
                          wrapLines={wrapLines}
                          onStartComment={handleStartComment}
                          onSyncSplitScroll={handleSyncSplitScroll}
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
                            {renderFindingCluster(`${rowKey}-L`, leftLineNum, leftFindings, 'left')}
                            {renderFindingCluster(`${rowKey}-R`, rightLineNum, rightFindings, 'right')}
                          </>
                        ) : (
                          renderFindingCluster(
                            rowKey,
                            singleClusterLine,
                            anchored,
                            leftFindings.length > 0 && rightFindings.length === 0 ? 'left' : 'right'
                          )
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
                      {renderGapExpander()}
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

                const lineTokensList =
                  unifiedWordDiffTokens[hIdx] ?? tokenizedHunks[hIdx] ?? [];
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
                  } else if (keyLeft && line.type === 'context' && lineFindingsMap.has(keyLeft)) {
                    for (const lf of lineFindingsMap.get(keyLeft) ?? []) {
                      if (lf.side === 'LEFT') anchored.push(lf);
                    }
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

                  const anchoredSeverity = getLineAnchoredSeverity(anchored);

                  return (
                    <React.Fragment key={rowKey}>
                      <UnifiedDiffLineRow
                        line={line}
                        rowKey={rowKey}
                        tokens={lineTokensList[lIdx] ?? []}
                        highlighted={isLineHighlighted}
                        anchoredSeverity={anchoredSeverity}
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
                      {renderFindingCluster(rowKey, anchorLine, anchored, 'unified')}
                    </React.Fragment>
                  );
                };

                return (
                  <div
                    key={`${hunk.header}-${hIdx}`}
                    className={isLargeFile ? 'diff-hunk-chunk' : ''}
                  >
                    {renderGapExpander()}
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

              {/* Large File Progressive Expansion Bar (always shown when truncated, including Focus Mode) */}
              {isLargeFile && hasTruncatedLines && totalFileLines > rawLinesConsumed && (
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
            </>
          )}

          {completionNotice && (
            <div style={stickyStyle} className="sticky left-0 z-10 px-2.5 pb-10 pt-4 font-sans">
              <section className="flex w-full flex-wrap items-center justify-between gap-3 rounded-xl bg-[var(--bg-surface)] px-4 py-3.5">
                <div className="min-w-0">
                  <p className="text-xs font-semibold text-[var(--text-primary)]">{completionNotice.title}</p>
                  <p className="mt-0.5 text-[11px] text-[var(--text-secondary)]">{completionNotice.detail}</p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {completionNotice.onOpenReview && (
                    <button type="button" onClick={completionNotice.onOpenReview} className="px-2 text-xs underline">
                      Xem kết quả trên GitHub
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={completionNotice.action.disabled || completionNotice.action.busy}
                    onClick={completionNotice.action.onClick}
                    className="prism-pressable inline-flex items-center gap-1.5 rounded-lg bg-[var(--bg-surface-2)] px-3 py-1.5 text-xs font-semibold hover:bg-[var(--bg-hover)] disabled:opacity-50"
                  >
                    {completionNotice.action.label}
                    {completionNotice.action.busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ArrowRight className="h-3.5 w-3.5" />}
                  </button>
                </div>
              </section>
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
      className="sticky left-0 z-10 my-1 bg-[var(--bg-canvas)]/95 px-2.5 py-3.5 font-sans"
    >
      <div className="w-full rounded-xl bg-[var(--bg-surface)] p-3.5">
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
          placeholder="Viết nhận xét review cho dòng code này (hỗ trợ `code` và **in đậm**)... Nhấn ⌘↵ để lưu & chấp nhận ngay."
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
  anchoredSeverity?: FindingSeverity | null;
  wrapLines: boolean;
  onStartComment: (lineNum: number, side: 'RIGHT' | 'LEFT', rowKey: string) => void;
}>(({ line, rowKey, tokens, highlighted, anchoredSeverity, wrapLines, onStartComment }) => {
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
      } ${rowBg} ${highlighted ? 'bg-violet-500/18' : ''} ${
        anchoredSeverity ? LINE_ANCHOR_ACCENT_CLASS[anchoredSeverity] : ''
      }`}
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
  leftSeverity?: FindingSeverity | null;
  rightSeverity?: FindingSeverity | null;
  primaryLine: number;
  wrapLines: boolean;
  onStartComment: (lineNum: number, side: 'RIGHT' | 'LEFT', rowKey: string) => void;
  onSyncSplitScroll?: (side: 'left' | 'right', scrollLeft: number) => void;
}>(({ row, rowKey, highlighted, leftSeverity, rightSeverity, wrapLines, onStartComment, onSyncSplitScroll }) => {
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

    const sideSeverity = side === 'left' ? leftSeverity : rightSeverity;

    return (
      <div className="min-w-0 flex-1 bg-[var(--bg-code)]">
        <div
          className={`group/cell flex h-full min-w-0 items-stretch transition-colors hover:bg-[var(--bg-hover)] ${bg} ${
            highlighted ? 'bg-violet-500/18' : ''
          } ${sideSeverity ? LINE_ANCHOR_ACCENT_CLASS[sideSeverity] : ''}`}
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
          <div
            data-split-scroll-side={wrapLines ? undefined : side}
            onScroll={
              wrapLines || !onSyncSplitScroll
                ? undefined
                : (e) => onSyncSplitScroll(side, e.currentTarget.scrollLeft)
            }
            className={`min-w-0 flex-1 ${wrapLines ? '' : 'split-code-scroll'}`}
          >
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
// On-Demand Syntax-Highlighted Diff Snippet (used in Cards-Only "Chỉ lỗi" mode)
// ============================================================================

const FindingDiffSnippet = React.memo<{
  file: ParsedFileDiff | undefined;
  finding: Finding;
  wrapLines: boolean;
  onPeekFile: (filePath: string, line: number, title?: string, subtitle?: string) => void;
  onOpenInFullDiff: () => void;
}>(({ file, finding, wrapLines, onPeekFile, onOpenInFullDiff }) => {
  const snippet = useMemo(() => {
    if (!file || file.isBinary || file.hunks.length === 0 || finding.line <= 0) {
      return null;
    }
    const targetEnd =
      finding.endLine && finding.endLine >= finding.line ? finding.endLine : finding.line;
    const isLeft = finding.side === 'LEFT';
    const lang = detectLanguage(file.path);

    for (const hunk of file.hunks) {
      const startIdx = hunk.lines.findIndex((dl) =>
        isLeft ? dl.oldLineNumber === finding.line : dl.newLineNumber === finding.line
      );
      if (startIdx < 0) continue;

      let endIdx = startIdx;
      if (targetEnd > finding.line) {
        const foundEnd = hunk.lines.findIndex((dl) =>
          isLeft ? dl.oldLineNumber === targetEnd : dl.newLineNumber === targetEnd
        );
        if (foundEnd > endIdx) endIdx = foundEnd;
      }

      const from = Math.max(0, startIdx - 5);
      const to = Math.min(hunk.lines.length, endIdx + 6);
      const sliceLines = hunk.lines.slice(from, to);
      const sliceTokens = tokenizeDiffHunkLines(sliceLines, lang);
      const rows = sliceLines.map((dl, relIdx) => {
        const lineNum = isLeft ? dl.oldLineNumber : dl.newLineNumber;
        const isTarget =
          lineNum !== null && lineNum >= finding.line && lineNum <= targetEnd;
        return {
          key: `${from + relIdx}:${dl.oldLineNumber ?? 'n'}:${dl.newLineNumber ?? 'n'}`,
          line: dl,
          tokens: sliceTokens[relIdx] ?? [],
          isTarget
        };
      });
      return { hunkHeader: hunk.header, rows };
    }
    return null;
  }, [file, finding.line, finding.endLine, finding.side]);

  return (
    <div
      onClick={(e) => e.stopPropagation()}
      className="mt-3 overflow-hidden rounded-xl bg-[var(--bg-code)]"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 bg-[var(--bg-surface-2)]/75 px-3 py-1.5 text-[10.5px]">
        <span className="min-w-0 flex-1 truncate font-mono text-[var(--text-secondary)]">
          {finding.filePath}
          {finding.line > 0 ? `:${finding.line}` : ''}
        </span>
        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            onClick={() =>
              onPeekFile(
                finding.filePath,
                Math.max(1, finding.line || 1),
                finding.title,
                `${finding.filePath}:${Math.max(1, finding.line || 1)}`
              )
            }
            className="inline-flex items-center gap-1 rounded-md bg-[var(--bg-surface)] px-2 py-0.5 text-[10px] font-medium text-[var(--text-secondary)] transition-colors hover:text-[var(--text-primary)]"
          >
            <Eye className="h-2.5 w-2.5" />
            <span>Xem toàn file</span>
          </button>
          <button
            type="button"
            onClick={onOpenInFullDiff}
            className="inline-flex items-center gap-1 rounded-md bg-violet-500/15 px-2 py-0.5 text-[10px] font-semibold text-violet-700 transition-colors hover:bg-violet-500/24 dark:text-violet-200"
          >
            <Rows3 className="h-2.5 w-2.5" />
            <span>Mở trong Diff</span>
          </button>
        </div>
      </div>

      {snippet ? (
        <div className="max-h-72 overflow-auto py-1 font-mono text-[11.5px] leading-[1.55]">
          {snippet.rows.map(({ key, line: dl, tokens, isTarget }) => {
            const rowBg =
              dl.type === 'add' ? 'diff-line-add' : dl.type === 'del' ? 'diff-line-del' : '';
            const gutterClass =
              dl.type === 'add'
                ? 'diff-gutter-add'
                : dl.type === 'del'
                  ? 'diff-gutter-del'
                  : 'bg-[var(--bg-elevated)]/40 text-[var(--text-muted)]';
            const sign = dl.type === 'add' ? '+' : dl.type === 'del' ? '-' : ' ';
            return (
              <div
                key={key}
                className={`flex items-stretch ${wrapLines ? 'w-full' : 'min-w-max'} ${rowBg} ${
                  isTarget ? 'bg-violet-500/18 shadow-[inset_3px_0_0_0_rgba(139,92,246,0.8)]' : ''
                }`}
              >
                <span
                  className={`w-10 shrink-0 select-none px-2 text-right text-[10.5px] tabular-nums ${gutterClass}`}
                >
                  {dl.oldLineNumber ?? ''}
                </span>
                <span
                  className={`w-10 shrink-0 select-none px-2 text-right text-[10.5px] tabular-nums ${gutterClass}`}
                >
                  {dl.newLineNumber ?? ''}
                </span>
                <span
                  className={`w-5 shrink-0 select-none text-center font-semibold ${
                    dl.type === 'add'
                      ? 'text-emerald-700 dark:text-emerald-400'
                      : dl.type === 'del'
                        ? 'text-rose-700 dark:text-rose-400'
                        : 'text-transparent'
                  }`}
                >
                  {sign}
                </span>
                <code
                  className={`min-w-0 flex-1 pr-4 text-[var(--text-primary)] ${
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
          })}
        </div>
      ) : (
        <div className="px-3 py-3 text-[11px] text-[var(--text-muted)]">
          Không tìm thấy diff hunk tương ứng cho dòng này — hãy bấm <strong>Xem toàn file</strong> để xem ngữ cảnh code đầy đủ.
        </div>
      )}
    </div>
  );
});

FindingDiffSnippet.displayName = 'FindingDiffSnippet';

// ============================================================================
// Inline Finding Card (Properly Memoized — Stable Callback Props Only!)
// ============================================================================

interface InlineFindingCardProps {
  finding: Finding;
  focused: boolean;
  compactPending?: boolean;
  isAnchored: boolean;
  calloutPointer?: CalloutPointerAlign | null;
  anchoredLineNumber?: number;
  manualExpanded: boolean;
  onToggleExpand: (findingId: string) => void;
  sameRulePendingCount: number;
  sameRuleFindings: Finding[];
  onJumpToFinding?: (finding: Finding) => void;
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
  onDisableRuleForProject?: (finding: Finding) => void;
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
  onOpenPrHealer?: () => void;
  showFileLocationBadge?: boolean;
  codeExpanded?: boolean;
  onToggleCardCode?: (findingId: string) => void;
  inlineCodeSlot?: React.ReactNode;
}

const InlineFindingCard: React.FC<InlineFindingCardProps> = React.memo(
  ({
    finding,
    focused,
    compactPending = false,
    isAnchored,
    calloutPointer = null,
    anchoredLineNumber,
    manualExpanded,
    onToggleExpand,
    sameRulePendingCount,
    sameRuleFindings,
    onJumpToFinding,
    batchBusy,
    onFocus,
    onUpdate,
    onDeleteManual,
    onBatchUpdateRule,
    onDisableRuleForProject,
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
    onOpenPrHealer,
    showFileLocationBadge = false,
    codeExpanded = false,
    onToggleCardCode,
    inlineCodeSlot
  }) => {
    const [editing, setEditing] = useState(false);
    const [draftMsg, setDraftMsg] = useState(finding.editedMessage?.trim() || finding.message);
    const [reportingFp, setReportingFp] = useState(false);
    const [fpScope, setFpScope] = useState<SuppressionScope>('line');
    const [fpReason, setFpReason] = useState('');
    const [showSameRuleList, setShowSameRuleList] = useState(false);
    const [moreOpen, setMoreOpen] = useState(false);
    const [moreMenuPos, setMoreMenuPos] = useState<{
      top?: number;
      bottom?: number;
      right: number;
    } | null>(null);
    const [splitMenu, setSplitMenu] = useState<'accept' | 'dismiss' | null>(null);
    const [splitMenuPos, setSplitMenuPos] = useState<{
      top?: number;
      bottom?: number;
      left: number;
    } | null>(null);
    const [busy, setBusy] = useState(false);
    const moreRef = useRef<HTMLDivElement | null>(null);
    const moreBtnRef = useRef<HTMLButtonElement | null>(null);
    const moreMenuRef = useRef<HTMLDivElement | null>(null);
    const acceptGroupRef = useRef<HTMLDivElement | null>(null);
    const dismissGroupRef = useRef<HTMLDivElement | null>(null);
    const splitMenuRef = useRef<HTMLDivElement | null>(null);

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

    useEffect(() => {
      if (!splitMenu) {
        setSplitMenuPos(null);
        return;
      }
      const updatePos = () => {
        const anchor =
          splitMenu === 'accept' ? acceptGroupRef.current : dismissGroupRef.current;
        if (!anchor) return;
        const rect = anchor.getBoundingClientRect();
        const estimatedWidth = 296;
        const left = Math.max(8, Math.min(rect.left, window.innerWidth - estimatedWidth - 8));
        const spaceBelow = window.innerHeight - rect.bottom;
        const estimatedHeight = splitMenu === 'dismiss' ? 148 : 88;
        const openUpward = spaceBelow < estimatedHeight && rect.top > estimatedHeight + 12;
        if (openUpward) {
          setSplitMenuPos({ bottom: window.innerHeight - rect.top + 4, left });
        } else {
          setSplitMenuPos({ top: rect.bottom + 4, left });
        }
      };
      updatePos();
      const onDocClick = (e: MouseEvent) => {
        const target = e.target as Node;
        const inAccept = Boolean(acceptGroupRef.current?.contains(target));
        const inDismiss = Boolean(dismissGroupRef.current?.contains(target));
        const inMenu = Boolean(splitMenuRef.current?.contains(target));
        if (!inAccept && !inDismiss && !inMenu) {
          setSplitMenu(null);
        }
      };
      const onKeyDown = (e: KeyboardEvent) => {
        if (e.key === 'Escape') {
          e.stopPropagation();
          setSplitMenu(null);
        }
      };
      const onScrollOrResize = () => setSplitMenu(null);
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
    }, [splitMenu]);

    const sourceMeta = getFindingSourceMeta(finding);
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
          className={`diff-finding-card-compact group relative flex h-[34px] cursor-pointer items-center justify-between gap-2 rounded-xl border px-3 text-xs transition-colors duration-150 ${
            focused
              ? isAccepted
                ? 'border-[#6dd0a3] bg-[#effbf5] dark:border-[#2b6b57] dark:bg-[#11241e]'
                : 'border-[#bfc6f4] bg-white dark:border-[#3f4778] dark:bg-[#171b2a]'
              : isAccepted
                ? 'border-[#b7e7d0] bg-[#f2fcf7] hover:border-[#85d7b1] hover:bg-[#effbf5] dark:border-[#1e483c] dark:bg-[#0f1f1a] dark:hover:border-[#275e4d] dark:hover:bg-[#122620]'
                : 'border-[#e2e6f0] bg-[#fafbfe] opacity-90 hover:border-[#cfd6e6] hover:bg-white hover:opacity-100 dark:border-[#23283a] dark:bg-[#131620] dark:hover:border-[#323952] dark:hover:bg-[#171b28]'
          }`}
        >
          {calloutPointer && (
            <CalloutBeak
              align={calloutPointer}
              fillClass={
                focused
                  ? isAccepted
                    ? 'text-[#effbf5] dark:text-[#11241e]'
                    : 'text-white dark:text-[#171b2a]'
                  : isAccepted
                    ? 'text-[#f2fcf7] group-hover:text-[#effbf5] dark:text-[#0f1f1a] dark:group-hover:text-[#122620]'
                    : 'text-[#fafbfe] group-hover:text-white dark:text-[#131620] dark:group-hover:text-[#171b28]'
              }
              strokeClass={
                focused
                  ? isAccepted
                    ? 'text-[#6dd0a3] dark:text-[#2b6b57]'
                    : 'text-[#bfc6f4] dark:text-[#3f4778]'
                  : isAccepted
                    ? 'text-[#b7e7d0] group-hover:text-[#85d7b1] dark:text-[#1e483c] dark:group-hover:text-[#275e4d]'
                    : 'text-[#e2e6f0] group-hover:text-[#cfd6e6] dark:text-[#23283a] dark:group-hover:text-[#323952]'
              }
            />
          )}
          <div className="flex min-w-0 items-center gap-2">
            {isAccepted ? (
              <span className="inline-flex shrink-0 items-center gap-1 font-semibold text-emerald-700 dark:text-emerald-300">
                <CheckCircle2 className="h-3.5 w-3.5" />
                Đã chấp nhận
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
          className="diff-finding-card-compact group relative flex h-[34px] cursor-pointer items-center justify-between gap-2 rounded-xl border border-[#e2e6f0] bg-[#fafbfe] px-3 text-xs transition-colors duration-150 hover:border-[#cfd6e6] hover:bg-white dark:border-[#23283a] dark:bg-[#131620] dark:hover:border-[#323952] dark:hover:bg-[#171b28]"
        >
          {calloutPointer && (
            <CalloutBeak
              align={calloutPointer}
              fillClass="text-[#fafbfe] group-hover:text-white dark:text-[#131620] dark:group-hover:text-[#171b28]"
              strokeClass="text-[#e2e6f0] group-hover:text-[#cfd6e6] dark:text-[#23283a] dark:group-hover:text-[#323952]"
            />
          )}
          <div className="flex min-w-0 items-center gap-2">
            <span className={`h-2 w-2 shrink-0 rounded-full ${severityMeta.dotClass}`} />
            <span
              data-ui-guide="finding-severity-badge"
              className={`shrink-0 rounded px-1.5 py-0 text-[9.5px] font-semibold ${severityMeta.badgeClass}`}
            >
              {severityMeta.label}
            </span>
            {finding.advisory && <AdvisoryBadge />}
            {(finding.source === 'claude-cli' || finding.source === 'codex-cli') && (
              <AiBadge
                size="xs"
                label={finding.source === 'claude-cli' ? 'AI · Claude' : 'AI · Codex'}
              />
            )}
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
              data-ui-guide="finding-accept-btn"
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
              data-ui-guide="finding-dismiss-btn"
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
      (finding.category === 'ast' && finding.source === 'ast-100' && !sourceMeta.isCustomRule) ||
      (finding.category === 'structure' && sourceMeta.customRuleKind === 'structure') ||
      finding.source === 'human';

    return (
      <article
        id={`finding-card-${finding.id}`}
        data-finding-id={finding.id}
        onClick={() => {
          onFocus(finding.id);
          if (onToggleCardCode && !editing && !reportingFp) {
            onToggleCardCode(finding.id);
          }
        }}
        className={`diff-finding-card group relative rounded-xl border p-3.5 transition-colors duration-150 ${
          onToggleCardCode ? 'cursor-pointer' : ''
        } ${
          focused
            ? isAccepted
              ? 'border-[#6dd0a3] bg-[#effbf5] dark:border-[#2b6b57] dark:bg-[#11241e]'
              : 'border-[#bfc6f4] bg-white dark:border-[#3f4778] dark:bg-[#171b2a]'
            : isAccepted
              ? 'border-[#b7e7d0] bg-[#f2fcf7] hover:border-[#85d7b1] hover:bg-[#effbf5] dark:border-[#1e483c] dark:bg-[#0f1f1a] dark:hover:border-[#275e4d] dark:hover:bg-[#122620]'
              : 'border-[#e2e6f0] bg-[#fafbfe] hover:border-[#cfd6e6] hover:bg-white dark:border-[#23283a] dark:bg-[#131620] dark:hover:border-[#323952] dark:hover:bg-[#171b28]'
        } ${isDismissed ? 'opacity-75' : ''}`}
      >
        {calloutPointer && (
          <CalloutBeak
            align={calloutPointer}
            fillClass={
              focused
                ? isAccepted
                  ? 'text-[#effbf5] dark:text-[#11241e]'
                  : 'text-white dark:text-[#171b2a]'
                : isAccepted
                  ? 'text-[#f2fcf7] group-hover:text-[#effbf5] dark:text-[#0f1f1a] dark:group-hover:text-[#122620]'
                  : 'text-[#fafbfe] group-hover:text-white dark:text-[#131620] dark:group-hover:text-[#171b28]'
            }
            strokeClass={
              focused
                ? isAccepted
                  ? 'text-[#6dd0a3] dark:text-[#2b6b57]'
                  : 'text-[#bfc6f4] dark:text-[#3f4778]'
                : isAccepted
                  ? 'text-[#b7e7d0] group-hover:text-[#85d7b1] dark:text-[#1e483c] dark:group-hover:text-[#275e4d]'
                  : 'text-[#e2e6f0] group-hover:text-[#cfd6e6] dark:text-[#23283a] dark:group-hover:text-[#323952]'
            }
          />
        )}
        {/* Top Meta Row */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            {/* Upward Line Anchor Indicator (clearly connects callout bubble to offending code line above) */}
            {isAnchored && (anchoredLineNumber || finding.line) > 0 && (
              <span
                title={`Lỗi gắn trực tiếp vào dòng ${anchoredLineNumber || finding.line} ngay phía trên`}
                className="inline-flex items-center gap-0.5 rounded-md bg-[var(--bg-surface-2)] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[var(--text-secondary)] tabular-nums"
              >
                ↑ Dòng {anchoredLineNumber || finding.line}
              </span>
            )}
            {/* Source Badge */}
            <span
              data-ui-guide="finding-source-badge"
              className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 font-mono text-[10px] font-semibold ${sourceMeta.badgeClass}`}
            >
              {!sourceMeta.isCustomRule && finding.source === 'ast-100' && (
                <ShieldCheck className="h-3 w-3" />
              )}
              {sourceMeta.customRuleKind === 'ast-regex' && <Code2 className="h-3 w-3" />}
              {sourceMeta.customRuleKind === 'structure' && <FolderGit2 className="h-3 w-3" />}
              {finding.source === 'repo-dna' && <Dna className="h-3 w-3" />}
              {(finding.source === 'claude-cli' || finding.source === 'codex-cli') && (
                <Sparkles className="h-3 w-3" />
              )}
              {finding.source === 'human' && <User className="h-3 w-3" />}
              {sourceMeta.label}
            </span>

            {/* Severity Badge */}
            <span
              data-ui-guide="finding-severity-badge"
              className={`inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] font-semibold ${severityMeta.badgeClass}`}
            >
              <span className={`h-1.5 w-1.5 rounded-full ${severityMeta.dotClass}`} />
              {severityMeta.label}
            </span>
            {finding.advisory && <AdvisoryBadge />}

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

            {/* File location badge when viewing multi-file cards feed */}
            {showFileLocationBadge && (
              <span
                title={finding.filePath}
                className="rounded-md bg-[var(--bg-surface-2)] px-1.5 py-0.5 font-mono text-[10px] font-medium text-[var(--text-secondary)]"
              >
                {fileBasename(finding.filePath)}
                {finding.line > 0 ? `:${finding.line}` : ''}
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

          </div>

          <div className="flex items-center gap-1.5 text-[10px] text-[var(--text-muted)]">
            {onToggleCardCode && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onFocus(finding.id);
                  onToggleCardCode(finding.id);
                }}
                title={codeExpanded ? 'Ẩn đoạn code diff' : 'Bấm để xem đoạn code diff quanh dòng lỗi'}
                className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 font-sans text-[10.5px] font-semibold transition-colors ${
                  codeExpanded
                    ? 'bg-violet-500/20 text-violet-700 dark:text-violet-200'
                    : 'bg-violet-500/12 text-violet-700 hover:bg-violet-500/22 dark:text-violet-300'
                }`}
              >
                <Code2 className="h-3 w-3" />
                <span>{codeExpanded ? 'Ẩn code' : 'Xem code'}</span>
                {codeExpanded ? (
                  <ChevronDown className="h-2.5 w-2.5" />
                ) : (
                  <ChevronRight className="h-2.5 w-2.5" />
                )}
              </button>
            )}
            {/* Show line number ONLY on unanchored file-level cards */}
            {!isAnchored && !onToggleCardCode && finding.line > 0 && (
              <span className="font-mono tabular-nums">Dòng {finding.line}</span>
            )}
            {onOpenInEditor && (
              <button
                type="button"
                data-ui-guide="diff-open-editor"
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
                Đã chấp nhận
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
              {finding.conditionTest && (
                <details className="mt-2 text-xs">
                  <summary>{finding.ruleId === 'ts-example-regression' ? 'Test theo ví dụ có sẵn' : 'Test mô phỏng thay đổi điều kiện'}</summary>
                  <p>{finding.ruleId === 'ts-example-regression' ? 'Import hàm cần kiểm tra trước khi chạy test. Xác nhận ví dụ còn hiệu lực.' : 'Giả định giữ hành vi cũ. Kiểm tra lại yêu cầu trước khi kết luận có lỗi.'}</p>
                  <pre className="overflow-auto">{finding.conditionTest}</pre>
                </details>
              )}
              {finding.crossExam && (
                <div className="mt-2 text-xs">
                  <strong>{finding.crossExam.judgeVerdict} · {finding.crossExam.defenseProvider}</strong>
                  <div>{finding.crossExam.defenseArgument}</div>
                </div>
              )}
              {finding.calibration && (
                <div className="mt-1 text-xs text-[var(--text-muted)]">
                  Độ tin cậy {Math.round(finding.calibration.raw*100)}% → {Math.round(finding.confidence*100)}%
                  {' · '}{finding.calibration.accepted} xác nhận, {finding.calibration.falsePositives} báo sai,
                  {' '}{finding.calibration.dismissed} bỏ qua
                </div>
              )}
              {finding.removedQuote && (
                <div className="mt-2 border-l-2 border-[var(--border)] pl-2 text-xs text-[var(--text-secondary)]">
                  <div>Dòng đã bị xoá gây ra vấn đề</div>
                  <code className="break-words">{finding.removedQuote}</code>
                </div>
              )}
              {finding.contractQuote && (
                <div className="mt-2 border-l-2 border-[var(--border)] pl-2 text-xs text-[var(--text-secondary)]">
                  <div>Đối chiếu với yêu cầu hoặc bằng chứng trong diff</div>
                  <code className="break-words">{finding.contractQuote}</code>
                </div>
              )}
              {finding.evidenceOrigin === 'relocated' && (
                <div className="mt-1 text-xs text-[var(--text-muted)]">Đã định vị lại theo trích dẫn duy nhất trong diff.</div>
              )}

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
                    'Code có sẵn trong Repo DNA'
                  );
                }}
                className="group rounded-lg bg-emerald-500/[0.08] px-2.5 py-1.5 text-left transition-colors hover:bg-emerald-500/[0.14]"
                title="Bấm để xem nhanh code dùng chung có sẵn"
              >
                <div className="flex items-center justify-between gap-1 text-[10px] text-[var(--text-muted)]">
                  <span>Code dùng chung có sẵn:</span>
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
            <div className="mt-3 overflow-hidden rounded-lg bg-[#f6f8fc] ring-1 ring-slate-900/[0.05] dark:bg-[var(--bg-code)] dark:ring-white/[0.05]">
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
                  {tokenizeLines(cleanedSuggestion.split('\n'), detectLanguage(finding.filePath)).map(
                    (lineToks, lineIdx, arr) => (
                      <React.Fragment key={lineIdx}>
                        {lineToks.map((tok, tIdx) =>
                          tok.className ? (
                            <span key={tIdx} className={tok.className}>
                              {tok.text}
                            </span>
                          ) : (
                            <React.Fragment key={tIdx}>{tok.text}</React.Fragment>
                          )
                        )}
                        {lineIdx < arr.length - 1 ? '\n' : null}
                      </React.Fragment>
                    )
                  )}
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

        {/* On-Demand Inline Code Snippet (Cards-Only mode) */}
        {inlineCodeSlot}

        {/* Decluttered Action Bar: Split Button Groups (Accept / Dismiss) + Contextual Actions + `⋯` */}
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 pt-1">
          <div className="flex flex-wrap items-center gap-1.5">
            {(() => {
              const showAcceptSplit =
                finding.decision === 'pending' && sameRulePendingCount >= 2;
              const showDismissSameRule =
                finding.decision === 'pending' && sameRulePendingCount >= 2;
              const showDisableRuleForProject =
                Boolean(onDisableRuleForProject) && canDisableRuleForProject(finding);
              const showDismissSplit = showDismissSameRule || showDisableRuleForProject;
              const showSplitPopover =
                (splitMenu === 'accept' && showAcceptSplit) ||
                (splitMenu === 'dismiss' && showDismissSplit);
              return (
                <>
                  {/* Split Button: Chấp nhận (+ caret batch same-rule) */}
                  <div
                    ref={acceptGroupRef}
                    data-ui-guide="finding-accept-btn"
                    className={`inline-flex items-stretch overflow-hidden rounded-lg transition-colors ${
                      isAccepted
                        ? 'bg-emerald-500/20 text-emerald-800 ring-1 ring-inset ring-emerald-600/22 dark:text-emerald-300 dark:ring-emerald-400/28'
                        : 'bg-emerald-500/12 text-emerald-800 ring-1 ring-inset ring-emerald-600/18 dark:bg-emerald-500/15 dark:text-emerald-300 dark:ring-emerald-400/22'
                    }`}
                  >
                    <motion.button
                      type="button"
                      disabled={busy}
                      whileTap={{ scale: 0.97 }}
                      onClick={(e) => {
                        e.stopPropagation();
                        setSplitMenu(null);
                        void runPatch({ decision: isAccepted ? 'pending' : 'accepted' });
                      }}
                      className={`inline-flex items-center gap-1.5 py-1 pl-2.5 ${
                        showAcceptSplit ? 'pr-2' : 'pr-2.5'
                      } text-[11px] font-semibold transition-colors hover:bg-emerald-500/15 active:bg-emerald-500/22 disabled:opacity-50 dark:hover:bg-emerald-400/15`}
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
                    {showAcceptSplit && (
                      <>
                        <span
                          aria-hidden="true"
                          className="w-px self-stretch bg-emerald-600/20 dark:bg-emerald-400/25"
                        />
                        <button
                          type="button"
                          data-ui-guide="finding-same-rule-accept"
                          disabled={batchBusy || busy}
                          aria-label={`Tùy chọn chấp nhận ${sameRulePendingCount} chỗ cùng rule`}
                          aria-haspopup="menu"
                          aria-expanded={splitMenu === 'accept'}
                          title={`Chấp nhận cả ${sameRulePendingCount} chỗ cùng rule (${finding.ruleId})`}
                          onClick={(e) => {
                            e.stopPropagation();
                            setMoreOpen(false);
                            setSplitMenu((prev) => (prev === 'accept' ? null : 'accept'));
                          }}
                          className={`inline-flex items-center justify-center px-1.5 transition-colors hover:bg-emerald-500/18 active:bg-emerald-500/25 disabled:opacity-50 dark:hover:bg-emerald-400/18 ${
                            splitMenu === 'accept'
                              ? 'bg-emerald-500/20 dark:bg-emerald-400/22'
                              : ''
                          }`}
                        >
                          <ChevronDown
                            className={`h-3 w-3 opacity-80 transition-transform duration-150 ${
                              splitMenu === 'accept' ? 'rotate-180' : ''
                            }`}
                          />
                        </button>
                      </>
                    )}
                  </div>

                  {/* Split Button: Bỏ qua (+ caret batch same-rule / tắt rule cho dự án) */}
                  <div
                    ref={dismissGroupRef}
                    data-ui-guide="finding-dismiss-btn"
                    className={`inline-flex items-stretch overflow-hidden rounded-lg transition-colors ${
                      finding.decision === 'dismissed'
                        ? 'bg-slate-500/20 text-slate-700 ring-1 ring-inset ring-slate-500/20 dark:text-slate-300 dark:ring-white/12'
                        : 'bg-slate-100 text-slate-700 ring-1 ring-inset ring-slate-900/[0.08] dark:bg-[var(--bg-surface-2)] dark:text-[var(--text-secondary)] dark:ring-white/[0.08]'
                    }`}
                  >
                    <motion.button
                      type="button"
                      disabled={busy}
                      whileTap={{ scale: 0.97 }}
                      onClick={(e) => {
                        e.stopPropagation();
                        setSplitMenu(null);
                        void runPatch({
                          decision: finding.decision === 'dismissed' ? 'pending' : 'dismissed'
                        });
                      }}
                      className={`inline-flex items-center gap-1.5 py-1 pl-2.5 ${
                        showDismissSplit ? 'pr-2' : 'pr-2.5'
                      } text-[11px] font-medium transition-colors hover:bg-slate-200/80 hover:text-slate-900 active:bg-slate-200 disabled:opacity-50 dark:hover:bg-white/[0.07] dark:hover:text-[var(--text-primary)]`}
                    >
                      <XCircle className="h-3.5 w-3.5" />
                      <span>Bỏ qua</span>
                      {focused && (
                        <kbd className="rounded bg-black/10 px-1 font-mono text-[9px] opacity-80 dark:bg-white/10">
                          d
                        </kbd>
                      )}
                    </motion.button>
                    {showDismissSplit && (
                      <>
                        <span
                          aria-hidden="true"
                          className="w-px self-stretch bg-slate-900/10 dark:bg-white/10"
                        />
                        <button
                          type="button"
                          data-ui-guide="finding-same-rule-dismiss"
                          disabled={batchBusy || busy}
                          aria-label={
                            showDismissSameRule
                              ? `Tùy chọn bỏ qua ${sameRulePendingCount} chỗ cùng rule hoặc tắt rule cho dự án`
                              : `Tắt rule ${finding.ruleId} cho dự án`
                          }
                          aria-haspopup="menu"
                          aria-expanded={splitMenu === 'dismiss'}
                          title={
                            showDismissSameRule
                              ? `Bỏ qua cả ${sameRulePendingCount} chỗ cùng rule hoặc tắt rule cho dự án (${finding.ruleId})`
                              : `Tắt rule "${finding.ruleId}" cho dự án từ các lần quét sau`
                          }
                          onClick={(e) => {
                            e.stopPropagation();
                            setMoreOpen(false);
                            setSplitMenu((prev) => (prev === 'dismiss' ? null : 'dismiss'));
                          }}
                          className={`inline-flex items-center justify-center px-1.5 transition-colors hover:bg-slate-200/80 hover:text-slate-900 active:bg-slate-200 disabled:opacity-50 dark:hover:bg-white/[0.07] dark:hover:text-[var(--text-primary)] ${
                            splitMenu === 'dismiss'
                              ? 'bg-slate-200/90 text-slate-900 dark:bg-white/[0.1] dark:text-[var(--text-primary)]'
                              : ''
                          }`}
                        >
                          <ChevronDown
                            className={`h-3 w-3 opacity-75 transition-transform duration-150 ${
                              splitMenu === 'dismiss' ? 'rotate-180' : ''
                            }`}
                          />
                        </button>
                      </>
                    )}
                  </div>

                  {/* Portaled Dropdown for Split Buttons */}
                  {showSplitPopover &&
                    splitMenuPos &&
                    typeof document !== 'undefined' &&
                    createPortal(
                      <div
                        ref={splitMenuRef}
                        data-prism-popover="true"
                        role="menu"
                        style={{
                          position: 'fixed',
                          left: `${splitMenuPos.left}px`,
                          ...(splitMenuPos.top !== undefined
                            ? { top: `${splitMenuPos.top}px` }
                            : { bottom: `${splitMenuPos.bottom}px` })
                        }}
                        onClick={(e) => e.stopPropagation()}
                        className="prism-modal animate-fade-slide-up z-[85] min-w-[248px] max-w-[320px] rounded-xl border border-slate-200/90 p-1 dark:border-white/10"
                      >
                        {splitMenu === 'accept' ? (
                          <button
                            type="button"
                            role="menuitem"
                            disabled={batchBusy}
                            onClick={() => {
                              setSplitMenu(null);
                              onBatchUpdateRule(finding.ruleId, 'accepted');
                            }}
                            className="flex w-full items-start gap-2 rounded-lg px-2.5 py-1.5 text-left transition-colors hover:bg-emerald-500/12 disabled:opacity-50 dark:hover:bg-emerald-500/16"
                          >
                            <CheckCheck className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
                            <div className="min-w-0 flex-1">
                              <div className="text-[11.5px] font-semibold text-emerald-800 dark:text-emerald-300">
                                Chấp nhận cả {sameRulePendingCount} chỗ cùng rule
                              </div>
                              <div className="truncate font-mono text-[10px] text-[var(--text-muted)]">
                                {finding.ruleId}
                              </div>
                            </div>
                          </button>
                        ) : (
                          <>
                            {showDismissSameRule && (
                              <button
                                type="button"
                                role="menuitem"
                                disabled={batchBusy}
                                onClick={() => {
                                  setSplitMenu(null);
                                  onBatchUpdateRule(finding.ruleId, 'dismissed');
                                }}
                                className="flex w-full items-start gap-2 rounded-lg px-2.5 py-1.5 text-left transition-colors hover:bg-rose-500/10 disabled:opacity-50 dark:hover:bg-rose-500/14"
                              >
                                <XCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-600 dark:text-rose-400" />
                                <div className="min-w-0 flex-1">
                                  <div className="text-[11.5px] font-semibold text-[var(--text-primary)]">
                                    Bỏ qua cả {sameRulePendingCount} chỗ cùng rule
                                  </div>
                                  <div className="truncate font-mono text-[10px] text-[var(--text-muted)]">
                                    {finding.ruleId} · Chỉ PR này
                                  </div>
                                </div>
                              </button>
                            )}
                            {showDismissSameRule && showDisableRuleForProject && (
                              <div
                                role="separator"
                                className="my-1 border-t border-slate-200/80 dark:border-white/[0.08]"
                              />
                            )}
                            {showDisableRuleForProject && (
                              <button
                                type="button"
                                role="menuitem"
                                disabled={batchBusy || busy}
                                onClick={() => {
                                  setSplitMenu(null);
                                  onDisableRuleForProject?.(finding);
                                }}
                                className="flex w-full items-start gap-2 rounded-lg px-2.5 py-1.5 text-left transition-colors hover:bg-amber-500/12 disabled:opacity-50 dark:hover:bg-amber-500/16"
                              >
                                <Ban className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
                                <div className="min-w-0 flex-1">
                                  <div className="text-[11.5px] font-semibold text-amber-800 dark:text-amber-300">
                                    Tắt rule này cho dự án
                                  </div>
                                  <div className="truncate font-mono text-[10px] text-[var(--text-muted)]">
                                    {finding.ruleId}
                                  </div>
                                  <div className="mt-0.5 text-[10px] leading-snug text-[var(--text-muted)]">
                                    {sameRulePendingCount >= 2
                                      ? `Bỏ qua ${sameRulePendingCount} chỗ & các lần quét sau`
                                      : 'Bỏ qua từ các lần quét sau (bật lại trong Rule Studio)'}
                                  </div>
                                </div>
                              </button>
                            )}
                          </>
                        )}
                      </div>,
                      document.body
                    )}
                </>
              );
            })()}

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
                data-ui-guide="finding-apply-fix-btn"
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

            {sameRuleFindings.length >= 2 && (
              <button
                type="button"
                data-ui-guide="finding-same-rule-list"
                onClick={(e) => {
                  e.stopPropagation();
                  setShowSameRuleList((v) => !v);
                }}
                className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-[11px] font-semibold transition-colors ${
                  showSameRuleList
                    ? 'bg-violet-500/20 text-violet-700 dark:text-violet-200'
                    : 'bg-violet-500/10 text-violet-700 hover:bg-violet-500/18 dark:text-violet-300'
                }`}
                title={`Xem toàn bộ ${sameRuleFindings.length} vị trí tương tự (rule ${finding.ruleId}) trong PR`}
              >
                <Layers className="h-3 w-3" />
                <span>Xem {sameRuleFindings.length} chỗ tương tự</span>
                {showSameRuleList ? (
                  <ChevronDown className="h-3 w-3" />
                ) : (
                  <ChevronRight className="h-3 w-3" />
                )}
              </button>
            )}

            {/* Contextual AI Studio Discovery for Critical Findings */}
            {finding.severity === 'critical' && finding.decision === 'pending' && onOpenPrHealer && (
              <>
                {onOpenPrHealer && (
                  <button
                    type="button"
                    data-ui-guide="finding-healer-btn"
                    onClick={(e) => {
                      e.stopPropagation();
                      onOpenPrHealer();
                    }}
                    title="Mở Tự chữa PR (PR Healer) để sinh patch sửa lỗi & tự chạy kiểm thử"
                    className="inline-flex items-center gap-1 rounded-lg bg-sky-500/12 px-2 py-1 text-[11px] font-semibold text-sky-700 transition-colors hover:bg-sky-500/22 dark:text-sky-300"
                  >
                    <Wand2 className="h-3 w-3" />
                    <span>Tự chữa PR</span>
                    <AiBadge size="xs" hideIcon />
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
              data-ui-guide="finding-more-menu"
              aria-label="Thao tác khác"
              aria-expanded={moreOpen}
              aria-haspopup="menu"
              onClick={(e) => {
                e.stopPropagation();
                setSplitMenu(null);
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

                  {finding.source !== 'human' &&
                    (() => {
                      const normalizedPath = finding.filePath
                        .replace(/\\/g, '/')
                        .replace(/^\.\//, '')
                        .replace(/^\/+/, '');
                      const lastSlash = normalizedPath.lastIndexOf('/');
                      const ruleId = finding.ruleId?.trim() ?? '';
                      const isBroadAiRule = ruleId === 'ai-logic' || ruleId === 'security';
                      if (lastSlash <= 0 || !ruleId || isBroadAiRule) return null;
                      const folderPath = normalizedPath.slice(0, lastSlash);
                      const shortFolder = folderPath.split('/').slice(-2).join('/');
                      return (
                        <button
                          type="button"
                          role="menuitem"
                          disabled={busy}
                          title={`Tắt rule "${ruleId}" cho toàn bộ thư mục ${folderPath}/ (áp dụng từ lần quét sau)`}
                          onClick={async () => {
                            setMoreOpen(false);
                            await runPatch({
                              decision: 'false-positive',
                              suppressionScope: 'folder',
                              falsePositiveReason: `Tắt rule ${ruleId} cho thư mục ${folderPath}/`
                            });
                          }}
                          className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-amber-800 transition-colors hover:bg-amber-500/12 disabled:opacity-45 dark:text-amber-300"
                        >
                          <Ban className="h-3.5 w-3.5 shrink-0" />
                          <span className="truncate">Tắt rule cho {shortFolder}/</span>
                        </button>
                      );
                    })()}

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

        {/* Same-Rule Occurrences Collapsible List */}
        {showSameRuleList && sameRuleFindings.length >= 2 && (
          <div
            className="mt-2.5 rounded-xl bg-[var(--bg-surface-2)]/70 p-2.5"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="mb-1.5 flex items-center justify-between gap-2 text-[10.5px]">
              <span className="font-semibold text-[var(--text-primary)]">
                Các vị trí tương tự ({sameRuleFindings.length} chỗ)
              </span>
              <span className="truncate font-mono text-[10px] text-[var(--text-muted)]">
                {finding.ruleId}
              </span>
            </div>
            <div className="flex max-h-48 flex-col gap-1 overflow-y-auto pr-0.5">
              {sameRuleFindings.map((item, idx) => {
                const isCurrent = item.id === finding.id;
                const decisionBadge =
                  item.decision === 'accepted'
                    ? {
                        label: '✓ Đã chấp nhận',
                        cls: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                      }
                    : item.decision === 'dismissed'
                      ? {
                          label: 'Đã bỏ qua',
                          cls: 'bg-[var(--bg-surface)] text-[var(--text-muted)]'
                        }
                      : item.decision === 'false-positive'
                        ? {
                            label: 'Báo sai',
                            cls: 'bg-rose-500/14 text-rose-700 dark:text-rose-300'
                          }
                        : {
                            label: 'Chờ duyệt',
                            cls: 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                          };

                return (
                  <div
                    key={item.id}
                    className={`flex items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-[11px] transition-colors ${
                      isCurrent
                        ? 'bg-violet-500/14 text-[var(--text-primary)]'
                        : 'bg-[var(--bg-surface)]/80 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]'
                    }`}
                  >
                    <button
                      type="button"
                      disabled={isCurrent}
                      onClick={() => {
                        if (!isCurrent && onJumpToFinding) {
                          onJumpToFinding(item);
                        }
                      }}
                      className="flex min-w-0 flex-1 items-center gap-2 text-left disabled:cursor-default"
                      title={
                        isCurrent
                          ? 'Vị trí bạn đang xem'
                          : `Nhảy tới ${item.filePath}:${item.line}`
                      }
                    >
                      <span className="w-4 shrink-0 font-mono text-[10px] text-[var(--text-muted)] tabular-nums">
                        {idx + 1}.
                      </span>
                      <span className="shrink-0 font-mono text-[11px] font-semibold text-[var(--text-primary)]">
                        {fileBasename(item.filePath)}:{item.line}
                      </span>
                      {item.filePath !== finding.filePath && (
                        <span className="min-w-0 flex-1 truncate font-mono text-[10px] text-[var(--text-muted)]">
                          {item.filePath}
                        </span>
                      )}
                      {item.filePath === finding.filePath && (
                        <span className="min-w-0 flex-1 truncate text-[10.5px] text-[var(--text-muted)]">
                          {item.title}
                        </span>
                      )}
                    </button>

                    <div className="flex shrink-0 items-center gap-1.5">
                      <span
                        className={`inline-flex h-5 w-[72px] items-center justify-center rounded-md text-[10px] font-semibold ${decisionBadge.cls}`}
                      >
                        {decisionBadge.label}
                      </span>
                      {isCurrent ? (
                        <span className="inline-flex h-5 w-[82px] items-center justify-center rounded-md bg-violet-500/20 text-[10px] font-semibold text-violet-700 dark:text-violet-200">
                          Đang xem
                        </span>
                      ) : (
                        <button
                          type="button"
                          onClick={() =>
                            onPeekFile(
                              item.filePath,
                              item.line,
                              item.title,
                              `${item.filePath}:${item.line}`
                            )
                          }
                          title="Xem nhanh đoạn code tại vị trí này (không đổi vị trí cuộn hiện tại)"
                          className="inline-flex h-5 w-[82px] items-center justify-center gap-1 rounded-md bg-[var(--bg-surface-2)] text-[10px] font-medium text-[var(--text-secondary)] transition-colors hover:bg-violet-500/15 hover:text-violet-700 dark:hover:text-violet-300"
                        >
                          <Eye className="h-2.5 w-2.5 shrink-0" />
                          <span>Xem nhanh</span>
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}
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
