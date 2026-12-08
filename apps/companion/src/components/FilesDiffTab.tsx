import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { motion } from 'motion/react';
import {
  AlertCircle,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Code2,
  FileCode2,
  FileDiff,
  Filter,
  Loader2,
  MessageSquarePlus,
  Search,
  Send,
  Sparkles,
  UserCheck,
  X
} from 'lucide-react';
import type {
  AngularUnit,
  CreateManualFindingRequest,
  DiffHunk,
  DiffLine,
  FileChangeStatus,
  FileSliceResponse,
  Finding,
  FindingSeverity,
  ParsedFileDiff,
  ReviewRun,
  ReviewRunSummary
} from '@prism/shared';
import type { CompanionApiClient } from '../api/companionClient';
import {
  EASE_OUT_EXPO,
  MotionAccordion,
  MotionBottomSheet,
  SPRING_SNAPPY,
  TAP_CARD,
  TAP_PRESS,
  staggerDelay
} from './motion/PrismMotion';
import { triggerHaptic } from '../utils/haptics';

export interface FilesDiffTabProps {
  run: ReviewRun | null;
  client: CompanionApiClient | null;
  initialFilePath?: string | null;
  initialLine?: number | null;
  onConsumeDiffTarget?: () => void;
  onFindingCreated: (finding: Finding, summary: ReviewRunSummary) => void;
  onNotify: (kind: 'success' | 'error' | 'info', text: string) => void;
}

type ManualCommentSeverity = 'high' | 'medium' | 'low' | 'info';

interface FlattenedDiffFile {
  normalizedPath: string;
  unitId: string;
  unitName: string;
  unitRiskTier: AngularUnit['riskTier'];
  file: ParsedFileDiff;
  findingCount: number;
  highestSeverity: FindingSeverity | null;
}

interface CommentTarget {
  unitId: string;
  filePath: string;
  line: number;
  side: 'RIGHT' | 'LEFT';
  codePreview: string;
}

interface HunkSegmentLine {
  line: DiffLine;
  lineIdx: number;
  findings: Finding[];
}

interface HunkSegment {
  lines: HunkSegmentLine[];
  trailingFindings: Finding[];
}

interface FileSliceState {
  status: 'loading' | 'loaded' | 'error';
  data?: FileSliceResponse;
  error?: string;
}

const SEVERITY_ORDER: Record<FindingSeverity, number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
  info: 4
};

const SEVERITY_STYLE: Record<
  FindingSeverity,
  { label: string; pillCls: string; activeCls: string }
> = {
  critical: {
    label: 'Nghiêm trọng',
    pillCls: 'bg-rose-500/16 text-rose-700 dark:text-rose-300',
    activeCls: 'bg-rose-600 text-white'
  },
  high: {
    label: 'Cao',
    pillCls: 'bg-amber-500/16 text-amber-700 dark:text-amber-300',
    activeCls: 'bg-amber-600 text-white'
  },
  medium: {
    label: 'Trung bình',
    pillCls: 'bg-sky-500/16 text-sky-700 dark:text-sky-300',
    activeCls: 'bg-sky-600 text-white'
  },
  low: {
    label: 'Thấp',
    pillCls: 'bg-indigo-500/14 text-indigo-700 dark:text-indigo-300',
    activeCls: 'bg-indigo-600 text-white'
  },
  info: {
    label: 'Ghi chú',
    pillCls: 'bg-violet-500/14 text-violet-700 dark:text-violet-300',
    activeCls: 'bg-violet-600 text-white'
  }
};

const MANUAL_SEVERITY_OPTIONS: Array<{ id: ManualCommentSeverity; label: string }> = [
  { id: 'high', label: 'Cao' },
  { id: 'medium', label: 'Trung bình' },
  { id: 'low', label: 'Thấp' },
  { id: 'info', label: 'Ghi chú' }
];

const STATUS_STYLE: Record<
  FileChangeStatus,
  { short: string; label: string; cls: string }
> = {
  added: {
    short: 'A',
    label: 'Thêm mới',
    cls: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
  },
  modified: {
    short: 'M',
    label: 'Chỉnh sửa',
    cls: 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
  },
  deleted: {
    short: 'D',
    label: 'Đã xóa',
    cls: 'bg-rose-500/15 text-rose-700 dark:text-rose-300'
  },
  renamed: {
    short: 'R',
    label: 'Đổi tên',
    cls: 'bg-sky-500/15 text-sky-700 dark:text-sky-300'
  }
};

function normalizePath(raw: string): string {
  return raw.replace(/\\/g, '/').replace(/^\.\//, '');
}

function splitPath(filePath: string): { name: string; dir: string } {
  const normalized = normalizePath(filePath);
  const idx = normalized.lastIndexOf('/');
  if (idx === -1) return { name: normalized, dir: '' };
  return {
    name: normalized.slice(idx + 1),
    dir: normalized.slice(0, idx)
  };
}

function getDecisionBadge(decision: Finding['decision']): { label: string; cls: string } | null {
  if (decision === 'accepted') {
    return {
      label: 'Đã chọn',
      cls: 'bg-emerald-500/16 text-emerald-700 dark:text-emerald-300'
    };
  }
  if (decision === 'dismissed') {
    return {
      label: 'Đã bỏ qua',
      cls: 'bg-slate-500/16 text-slate-600 dark:text-slate-300'
    };
  }
  if (decision === 'false-positive') {
    return {
      label: 'Báo giả',
      cls: 'bg-amber-500/16 text-amber-700 dark:text-amber-300'
    };
  }
  return null;
}

const InlineFindingCard: React.FC<{ finding: Finding }> = ({ finding }) => {
  const sev = SEVERITY_STYLE[finding.severity];
  const decisionBadge = getDecisionBadge(finding.decision);
  const isHuman = finding.source === 'human';
  const bodyText = finding.editedMessage?.trim() || finding.message;

  return (
    <div className="rounded-xl bg-[var(--bg-surface)] p-3 shadow-[var(--shadow-card)]">
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <span
            className={`rounded-md px-1.5 py-0.5 font-mono text-[10px] font-bold uppercase ${sev.pillCls}`}
          >
            {finding.severity}
          </span>
          {isHuman ? (
            <span className="inline-flex items-center gap-1 rounded-md bg-violet-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-violet-700 dark:text-violet-300">
              <UserCheck className="h-3 w-3" />
              <span>Reviewer</span>
            </span>
          ) : (
            <span className="rounded-md bg-[var(--bg-surface-2)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
              {finding.ruleId}
            </span>
          )}
          <span className="font-mono text-[10px] text-[var(--text-muted)]">
            Dòng {finding.line}
            {finding.side === 'LEFT' ? ' (cũ)' : ''}
          </span>
        </div>

        {decisionBadge && (
          <span
            className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold ${decisionBadge.cls}`}
          >
            {decisionBadge.label}
          </span>
        )}
      </div>

      {finding.title && (
        <div className="mt-1.5 text-xs font-semibold leading-snug text-[var(--text-primary)]">
          {finding.title}
        </div>
      )}

      <p className="mt-1 whitespace-pre-wrap text-xs leading-relaxed text-[var(--text-secondary)]">
        {bodyText}
      </p>

      {finding.suggestion && (
        <div className="mt-2 rounded-lg bg-emerald-500/10 px-2.5 py-2 text-[11px] leading-relaxed text-emerald-800 dark:text-emerald-200">
          <div className="mb-0.5 flex items-center gap-1 font-semibold">
            <Sparkles className="h-3 w-3 shrink-0" />
            <span>Gợi ý sửa</span>
          </div>
          <div className="whitespace-pre-wrap font-mono text-[11px]">{finding.suggestion}</div>
        </div>
      )}
    </div>
  );
};

export const FilesDiffTab: React.FC<FilesDiffTabProps> = ({
  run,
  client,
  initialFilePath,
  initialLine,
  onConsumeDiffTarget,
  onFindingCreated,
  onNotify
}) => {
  const [searchQuery, setSearchQuery] = useState('');
  const [onlyWithFindings, setOnlyWithFindings] = useState(false);
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [mobileView, setMobileView] = useState<'list' | 'diff'>(() =>
    initialFilePath ? 'diff' : 'list'
  );
  const [highlightedLine, setHighlightedLine] = useState<number | null>(
    initialLine ?? null
  );
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [fileSlices, setFileSlices] = useState<Record<string, FileSliceState>>({});
  const [visibleLineLimitByFile, setVisibleLineLimitByFile] = useState<Record<string, number>>({});

  // Manual inline review comment sheet state
  const [commentTarget, setCommentTarget] = useState<CommentTarget | null>(null);
  const [commentSeverity, setCommentSeverity] = useState<ManualCommentSeverity>('medium');
  const [commentTitle, setCommentTitle] = useState('');
  const [commentMessage, setCommentMessage] = useState('');
  const [submittingComment, setSubmittingComment] = useState(false);

  const highlightedLineElRef = useRef<HTMLDivElement | null>(null);
  const lastInitialNavRef = useRef<string>('');
  const lastRunIdRef = useRef<string | null>(null);

  // Group non-shadow findings by normalized file path
  const findingsByFile = useMemo(() => {
    const map = new Map<string, Finding[]>();
    if (!run) return map;
    for (const f of run.findings) {
      if (f.shadow) continue;
      const key = normalizePath(f.filePath);
      const list = map.get(key);
      if (list) list.push(f);
      else map.set(key, [f]);
    }
    for (const [, list] of map) {
      list.sort((a, b) => {
        if (a.line !== b.line) return a.line - b.line;
        return SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity];
      });
    }
    return map;
  }, [run]);

  // Flatten all files across run.units preserving unitId & unit.name
  const allFiles = useMemo<FlattenedDiffFile[]>(() => {
    if (!run) return [];
    const seen = new Set<string>();
    const result: FlattenedDiffFile[] = [];

    for (const unit of run.units) {
      for (const file of unit.files) {
        const norm = normalizePath(file.path);
        if (seen.has(norm)) continue;
        seen.add(norm);

        const list = findingsByFile.get(norm) ?? [];
        let highestSeverity: FindingSeverity | null = null;
        for (const f of list) {
          if (
            highestSeverity === null ||
            SEVERITY_ORDER[f.severity] < SEVERITY_ORDER[highestSeverity]
          ) {
            highestSeverity = f.severity;
          }
        }

        result.push({
          normalizedPath: norm,
          unitId: unit.id,
          unitName: unit.name,
          unitRiskTier: unit.riskTier,
          file,
          findingCount: list.length,
          highestSeverity
        });
      }
    }
    return result;
  }, [run, findingsByFile]);

  const filesWithFindingsCount = useMemo(
    () => allFiles.filter((f) => f.findingCount > 0).length,
    [allFiles]
  );

  const totalFindingsCount = useMemo(
    () => allFiles.reduce((acc, f) => acc + f.findingCount, 0),
    [allFiles]
  );

  const totalAdditions = useMemo(
    () => allFiles.reduce((acc, f) => acc + f.file.additions, 0),
    [allFiles]
  );

  const totalDeletions = useMemo(
    () => allFiles.reduce((acc, f) => acc + f.file.deletions, 0),
    [allFiles]
  );

  const filteredFiles = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return allFiles.filter((item) => {
      if (onlyWithFindings && item.findingCount === 0) return false;
      if (!q) return true;
      return (
        item.normalizedPath.toLowerCase().includes(q) ||
        item.unitName.toLowerCase().includes(q) ||
        (item.file.oldPath ? item.file.oldPath.toLowerCase().includes(q) : false)
      );
    });
  }, [allFiles, searchQuery, onlyWithFindings]);

  // Reset transient UI when switching to a different ReviewRun
  useEffect(() => {
    const currentRunId = run?.id ?? null;
    if (lastRunIdRef.current !== currentRunId) {
      lastRunIdRef.current = currentRunId;
      setSwitcherOpen(false);
      setCommentTarget(null);
      if (!initialFilePath) {
        setMobileView('list');
        setHighlightedLine(null);
      }
    }
  }, [run?.id, initialFilePath]);

  // Auto-select file & jump to Diff view whenever initialFilePath / initialLine changes
  useEffect(() => {
    if (!run || allFiles.length === 0) return;

    const navSig = `${run.id}::${initialFilePath ?? ''}::${initialLine ?? ''}`;
    if (initialFilePath && lastInitialNavRef.current !== navSig) {
      const targetNorm = normalizePath(initialFilePath);
      const matched =
        allFiles.find((item) => item.normalizedPath === targetNorm) ??
        allFiles.find(
          (item) =>
            item.normalizedPath.endsWith(`/${targetNorm}`) ||
            targetNorm.endsWith(`/${item.normalizedPath}`)
        );

      if (matched) {
        lastInitialNavRef.current = navSig;
        setSelectedPath(matched.normalizedPath);
        setHighlightedLine(initialLine ?? null);
        setMobileView('diff');
        setSwitcherOpen(false);
        onConsumeDiffTarget?.();
        return;
      }
      // File not present in PR diff — consume target so it doesn't hijack future tab visits
      lastInitialNavRef.current = navSig;
      setMobileView('list');
      onConsumeDiffTarget?.();
    }

    // Ensure a valid default selection exists (primarily for iPad Split View)
    setSelectedPath((cur) => {
      if (cur && allFiles.some((item) => item.normalizedPath === cur)) {
        return cur;
      }
      const firstWithError = allFiles.find((item) => item.findingCount > 0);
      return firstWithError?.normalizedPath ?? allFiles[0]?.normalizedPath ?? null;
    });
  }, [run, allFiles, initialFilePath, initialLine, onConsumeDiffTarget]);

  const activeFile = useMemo(() => {
    if (!selectedPath) return allFiles[0] ?? null;
    return (
      allFiles.find((item) => item.normalizedPath === selectedPath) ??
      allFiles[0] ??
      null
    );
  }, [allFiles, selectedPath]);

  const activeFileFindings = useMemo(() => {
    if (!activeFile) return [];
    return findingsByFile.get(activeFile.normalizedPath) ?? [];
  }, [activeFile, findingsByFile]);

  // Navigation list for quick switcher (prefers filteredFiles when activeFile is inside it)
  const switcherFiles = useMemo(() => {
    if (
      activeFile &&
      filteredFiles.some((f) => f.normalizedPath === activeFile.normalizedPath)
    ) {
      return filteredFiles;
    }
    return allFiles;
  }, [activeFile, filteredFiles, allFiles]);

  const activeSwitcherIndex = useMemo(() => {
    if (!activeFile) return -1;
    return switcherFiles.findIndex((f) => f.normalizedPath === activeFile.normalizedPath);
  }, [activeFile, switcherFiles]);

  const sliceKey = run && activeFile ? `${run.id}::${activeFile.normalizedPath}` : null;
  const activeSliceState = sliceKey ? fileSlices[sliceKey] : undefined;

  // Map findings to exact diff hunk lines & segment each hunk so inline cards render full-width
  const { segmentedHunks, unattachedFindings } = useMemo(() => {
    if (!activeFile) {
      return {
        segmentedHunks: [] as Array<{
          hunk: DiffHunk;
          hunkIdx: number;
          isFormatOnly: boolean;
          segments: HunkSegment[];
        }>,
        unattachedFindings: [] as Finding[]
      };
    }

    const attachedIds = new Set<string>();
    const lineFindingsMap = new Map<string, Finding[]>();
    const hunks = activeFile.file.hunks;

    // Pass 1: exact side + line match
    hunks.forEach((hunk, hunkIdx) => {
      hunk.lines.forEach((line, lineIdx) => {
        const matched = activeFileFindings.filter((f) => {
          if (attachedIds.has(f.id)) return false;
          const side = f.side ?? 'RIGHT';
          if (line.type === 'del') {
            return (
              side === 'LEFT' &&
              line.oldLineNumber !== null &&
              f.line === line.oldLineNumber
            );
          }
          return (
            side === 'RIGHT' &&
            line.newLineNumber !== null &&
            f.line === line.newLineNumber
          );
        });
        if (matched.length > 0) {
          matched.forEach((f) => attachedIds.add(f.id));
          lineFindingsMap.set(`${hunkIdx}:${lineIdx}`, matched);
        }
      });
    });

    // Pass 2: LEFT findings anchored to context lines
    hunks.forEach((hunk, hunkIdx) => {
      hunk.lines.forEach((line, lineIdx) => {
        if (line.type !== 'context' || line.oldLineNumber === null) return;
        const matched = activeFileFindings.filter(
          (f) =>
            !attachedIds.has(f.id) &&
            f.side === 'LEFT' &&
            f.line === line.oldLineNumber
        );
        if (matched.length > 0) {
          const key = `${hunkIdx}:${lineIdx}`;
          matched.forEach((f) => attachedIds.add(f.id));
          lineFindingsMap.set(key, [...(lineFindingsMap.get(key) ?? []), ...matched]);
        }
      });
    });

    const formatOnlySet = new Set(activeFile.file.formatOnlyHunkIndices ?? []);

    const segmented = hunks.map((hunk, hunkIdx) => {
      const segments: HunkSegment[] = [];
      let buffer: HunkSegmentLine[] = [];

      hunk.lines.forEach((line, lineIdx) => {
        const lineFindings = lineFindingsMap.get(`${hunkIdx}:${lineIdx}`) ?? [];
        buffer.push({ line, lineIdx, findings: lineFindings });
        if (lineFindings.length > 0) {
          segments.push({ lines: buffer, trailingFindings: lineFindings });
          buffer = [];
        }
      });

      if (buffer.length > 0) {
        segments.push({ lines: buffer, trailingFindings: [] });
      }

      return {
        hunk,
        hunkIdx,
        isFormatOnly: formatOnlySet.has(hunkIdx),
        segments
      };
    });

    const unattached = activeFileFindings.filter((f) => !attachedIds.has(f.id));
    return { segmentedHunks: segmented, unattachedFindings: unattached };
  }, [activeFile, activeFileFindings]);

  const INITIAL_VISIBLE_DIFF_LINES = 300;
  const DIFF_LINES_STEP = 300;

  const visibleDiffView = useMemo(() => {
    const fileKey = activeFile?.normalizedPath ?? '';
    const totalLines = segmentedHunks.reduce((sum, h) => sum + h.hunk.lines.length, 0);
    if (totalLines === 0) {
      return { visibleHunks: segmentedHunks, totalLines: 0, shownLines: 0, hiddenLines: 0 };
    }

    let effectiveLimit = visibleLineLimitByFile[fileKey] ?? INITIAL_VISIBLE_DIFF_LINES;

    // Ensure deep-linked target lines are always rendered on first paint
    let deepLinkMinLines = 0;
    if (highlightedLine !== null) {
      let running = 0;
      for (const entry of segmentedHunks) {
        const hitIdx = entry.hunk.lines.findIndex((line) =>
          line.type === 'del'
            ? line.newLineNumber === null && line.oldLineNumber === highlightedLine
            : line.newLineNumber === highlightedLine
        );
        running += entry.hunk.lines.length;
        if (hitIdx >= 0) {
          deepLinkMinLines = running;
          effectiveLimit = Math.max(effectiveLimit, deepLinkMinLines);
          break;
        }
      }
    }

    const visibleHunks: typeof segmentedHunks = [];
    let shownLines = 0;

    for (const entry of segmentedHunks) {
      const hunkLen = entry.hunk.lines.length;
      if (shownLines + hunkLen <= effectiveLimit) {
        visibleHunks.push(entry);
        shownLines += hunkLen;
        continue;
      }

      if (visibleHunks.length === 0) {
        // First hunk itself exceeds effectiveLimit: slice cleanly unless deep-link needs more
        const cap = Math.max(effectiveLimit, deepLinkMinLines);
        if (hunkLen <= cap) {
          visibleHunks.push(entry);
          shownLines += hunkLen;
        } else {
          const slicedSegments: typeof entry.segments = [];
          let remaining = cap;
          for (const seg of entry.segments) {
            if (remaining <= 0) break;
            if (seg.lines.length <= remaining) {
              slicedSegments.push(seg);
              remaining -= seg.lines.length;
            } else {
              slicedSegments.push({
                lines: seg.lines.slice(0, remaining),
                trailingFindings: []
              });
              remaining = 0;
            }
          }
          visibleHunks.push({ ...entry, segments: slicedSegments });
          shownLines += cap;
        }
      }
      break;
    }

    return {
      visibleHunks,
      totalLines,
      shownLines,
      hiddenLines: Math.max(0, totalLines - shownLines)
    };
  }, [segmentedHunks, activeFile?.normalizedPath, visibleLineLimitByFile, highlightedLine]);

  // Scroll smoothly to highlighted line when opening a file from an external deep-link
  useEffect(() => {
    if (!highlightedLine || !activeFile) return;
    const rafId = window.requestAnimationFrame(() => {
      highlightedLineElRef.current?.scrollIntoView({
        behavior: 'smooth',
        block: 'center'
      });
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [activeFile?.normalizedPath, highlightedLine, mobileView, activeSliceState?.status]);

  // Dismiss comment sheet with Escape key on tablets/desktops
  useEffect(() => {
    if (!commentTarget) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !submittingComment) {
        setCommentTarget(null);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [commentTarget, submittingComment]);

  const handleSelectFile = useCallback((item: FlattenedDiffFile) => {
    triggerHaptic('selection');
    setSelectedPath(item.normalizedPath);
    setHighlightedLine(null);
    setMobileView('diff');
    setSwitcherOpen(false);
  }, []);

  const handleStepFile = useCallback(
    (delta: -1 | 1) => {
      if (switcherFiles.length <= 1 || activeSwitcherIndex < 0) return;
      const nextIndex = activeSwitcherIndex + delta;
      if (nextIndex < 0 || nextIndex >= switcherFiles.length) return;
      const target = switcherFiles[nextIndex];
      if (!target) return;
      triggerHaptic('selection');
      setSelectedPath(target.normalizedPath);
      setHighlightedLine(null);
      setSwitcherOpen(false);
    },
    [switcherFiles, activeSwitcherIndex]
  );

  const handleLoadFileSlice = useCallback(async () => {
    if (!run || !activeFile || !client || !sliceKey) return;
    triggerHaptic('light');
    setFileSlices((prev) => ({ ...prev, [sliceKey]: { status: 'loading' } }));
    try {
      const targetLine = highlightedLine ?? initialLine ?? 1;
      const data = await client.getFileSlice(
        run.repoPath,
        activeFile.file.path,
        targetLine,
        20
      );
      setFileSlices((prev) => ({
        ...prev,
        [sliceKey]: { status: 'loaded', data }
      }));
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : 'Không tải được trích đoạn mã nguồn.';
      setFileSlices((prev) => ({
        ...prev,
        [sliceKey]: { status: 'error', error: msg }
      }));
      onNotify('error', msg);
    }
  }, [run, activeFile, client, sliceKey, highlightedLine, initialLine, onNotify]);

  const openCommentSheetForDiffLine = useCallback(
    (line: DiffLine) => {
      if (!activeFile) return;
      const isLeftOnly = line.type === 'del' || line.newLineNumber === null;
      const lineNum = isLeftOnly ? line.oldLineNumber : line.newLineNumber;
      if (lineNum === null || lineNum < 1) return;

      triggerHaptic('light');
      setCommentSeverity('medium');
      setCommentTitle('');
      setCommentMessage('');
      setCommentTarget({
        unitId: activeFile.unitId,
        filePath: activeFile.file.path,
        line: lineNum,
        side: isLeftOnly ? 'LEFT' : 'RIGHT',
        codePreview: line.content
      });
    },
    [activeFile]
  );

  const openCommentSheetForSliceLine = useCallback(
    (lineNumber: number, content: string) => {
      if (!activeFile || lineNumber < 1) return;
      triggerHaptic('light');
      setCommentSeverity('medium');
      setCommentTitle('');
      setCommentMessage('');
      setCommentTarget({
        unitId: activeFile.unitId,
        filePath: activeFile.file.path,
        line: lineNumber,
        side: 'RIGHT',
        codePreview: content
      });
    },
    [activeFile]
  );

  const handleSubmitComment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!run || !client || !commentTarget || submittingComment) return;
    const trimmedMessage = commentMessage.trim();
    if (!trimmedMessage) return;

    setSubmittingComment(true);
    try {
      const payload: CreateManualFindingRequest = {
        unitId: commentTarget.unitId,
        filePath: commentTarget.filePath,
        line: commentTarget.line,
        side: commentTarget.side,
        severity: commentSeverity,
        ...(commentTitle.trim() ? { title: commentTitle.trim() } : {}),
        message: trimmedMessage
      };
      const res = await client.createManualFinding(run.id, payload);
      triggerHaptic('success');
      onFindingCreated(res.finding, res.summary);
      onNotify(
        'success',
        `Đã thêm nhận xét tại ${splitPath(commentTarget.filePath).name}:${commentTarget.line}.`
      );
      setCommentTarget(null);
      setCommentTitle('');
      setCommentMessage('');
    } catch (err) {
      triggerHaptic('error');
      onNotify(
        'error',
        err instanceof Error ? err.message : 'Không thể lưu nhận xét inline.'
      );
    } finally {
      setSubmittingComment(false);
    }
  };

  if (!run) {
    return (
      <div className="px-4 py-12 text-center text-sm text-[var(--text-muted)]">
        Chọn một phiên Review ở tab <strong>Inbox</strong> để xem danh sách tệp và diff mã nguồn.
      </div>
    );
  }

  if (allFiles.length === 0) {
    return (
      <div className="mx-auto max-w-2xl px-4 py-12">
        <div className="rounded-2xl bg-[var(--bg-surface)] px-5 py-10 text-center shadow-[var(--shadow-card)]">
          <FileDiff className="mx-auto mb-2.5 h-8 w-8 text-[var(--text-muted)]" />
          <div className="text-sm font-semibold text-[var(--text-primary)]">
            Không có tệp thay đổi trong phiên Review này
          </div>
          <p className="mt-1 text-xs text-[var(--text-muted)]">
            Phiên quét chưa ghi nhận tệp diff nào thuộc PR hoặc nhánh hiện tại.
          </p>
        </div>
      </div>
    );
  }

  // Track first matching line ref per render pass for scrollIntoView
  let assignedHighlightRef = false;
  const activeFileSplit = activeFile ? splitPath(activeFile.file.path) : null;
  const activeStatusMeta = activeFile ? STATUS_STYLE[activeFile.file.status] : null;

  return (
    <>
      <div className="mx-auto w-full max-w-7xl px-3 py-3 md:grid md:grid-cols-[290px_1fr] md:items-start md:gap-4 md:px-4 md:py-4">
        {/* ================================================================ */}
        {/* LEFT COLUMN: FILE EXPLORER (Full screen on mobile 'list', pinned rail on md+) */}
        {/* ================================================================ */}
        <section
          aria-label="Danh sách tệp thay đổi"
          className={`min-w-0 flex-col gap-3 md:sticky md:top-3 md:flex md:max-h-[calc(100dvh-108px)] ${
            mobileView === 'diff' ? 'hidden' : 'flex'
          }`}
        >
          {/* Explorer Summary + Search + Filter */}
          <div className="shrink-0 space-y-2.5 rounded-2xl bg-[var(--bg-surface)] p-3 shadow-[var(--shadow-card)]">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 text-xs font-bold text-[var(--text-primary)]">
                <FileCode2 className="h-4 w-4 text-violet-500" />
                <span>Tệp thay đổi ({allFiles.length})</span>
              </div>
              <div className="flex items-center gap-1.5 font-mono text-[11px] font-semibold">
                <span className="text-emerald-600 dark:text-emerald-400">
                  +{totalAdditions}
                </span>
                <span className="text-rose-600 dark:text-rose-400">
                  -{totalDeletions}
                </span>
              </div>
            </div>

            {/* Search Input */}
            <div className="flex items-center gap-2 rounded-xl bg-[var(--bg-surface-2)] px-2.5 transition-shadow focus-within:ring-2 focus-within:ring-violet-500/35">
              <Search className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Tìm theo đường dẫn tệp…"
                className="h-9 w-full bg-transparent text-[16px] text-[var(--text-primary)] outline-none placeholder:text-[var(--text-muted)]"
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => setSearchQuery('')}
                  aria-label="Xóa tìm kiếm"
                  className="rounded-lg p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)]"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>

            {/* Filter Pill Row */}
            <div className="flex items-center justify-between gap-2">
              <motion.button
                type="button"
                whileTap={TAP_PRESS}
                transition={SPRING_SNAPPY}
                onClick={() => {
                  triggerHaptic('selection');
                  setOnlyWithFindings((v) => !v);
                }}
                className={`inline-flex h-8 items-center gap-1.5 rounded-full px-3 text-xs font-semibold transition-colors ${
                  onlyWithFindings
                    ? 'bg-violet-600 text-white'
                    : 'bg-[var(--bg-surface-2)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]'
                }`}
              >
                <Filter className="h-3 w-3" />
                <span>Chỉ file có lỗi</span>
                <span
                  className={`rounded-full px-1.5 py-0.5 font-mono text-[10px] ${
                    onlyWithFindings
                      ? 'bg-white/20 text-white'
                      : 'bg-[var(--bg-elevated)] text-[var(--text-muted)]'
                  }`}
                >
                  {filesWithFindingsCount}
                </span>
              </motion.button>

              <span className="font-mono text-[10.5px] text-[var(--text-muted)]">
                {totalFindingsCount} lỗi
              </span>
            </div>
          </div>

          {/* Scrollable File Rows */}
          <div className="space-y-1.5 md:min-h-0 md:flex-1 md:overflow-y-auto md:pr-0.5">
            {filteredFiles.length === 0 ? (
              <div className="rounded-2xl bg-[var(--bg-surface)]/85 px-4 py-8 text-center text-xs text-[var(--text-muted)] shadow-[var(--shadow-card)]">
                Không có tệp nào khớp với bộ lọc hiện tại.
              </div>
            ) : (
              filteredFiles.map((item, idx) => {
                const { name, dir } = splitPath(item.file.path);
                const statusMeta = STATUS_STYLE[item.file.status];
                const isSelected = activeFile?.normalizedPath === item.normalizedPath;
                const findingPillCls =
                  item.highestSeverity === 'critical'
                    ? 'bg-rose-500/16 text-rose-700 dark:text-rose-300'
                    : item.highestSeverity === 'high'
                      ? 'bg-amber-500/16 text-amber-700 dark:text-amber-300'
                      : 'bg-violet-500/15 text-violet-700 dark:text-violet-300';

                return (
                  <motion.button
                    key={item.normalizedPath}
                    type="button"
                    initial={{ opacity: 0, y: 8 }}
                    animate={{ opacity: 1, y: 0 }}
                    whileTap={TAP_CARD}
                    transition={{
                      duration: 0.2,
                      delay: staggerDelay(idx, 0.022, 0.18),
                      ease: EASE_OUT_EXPO
                    }}
                    onClick={() => handleSelectFile(item)}
                    className={`group flex w-full items-stretch gap-2.5 rounded-2xl p-2.5 text-left transition-colors ${
                      isSelected
                        ? 'bg-[var(--bg-active)] shadow-[var(--shadow-card)]'
                        : 'bg-[var(--bg-surface)] shadow-[var(--shadow-card)] hover:bg-[var(--bg-surface-2)]'
                    }`}
                  >
                    {/* Gliding Active Tonal Bar (zero border) */}
                    <span aria-hidden="true" className="relative w-1 shrink-0 rounded-full">
                      {isSelected && (
                        <motion.span
                          layoutId="diff-active-file-bar"
                          transition={SPRING_SNAPPY}
                          className="absolute inset-0 rounded-full bg-violet-500"
                        />
                      )}
                    </span>

                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex min-w-0 items-center gap-1.5">
                          <span
                            className={`inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-md font-mono text-[10px] font-bold ${statusMeta.cls}`}
                          >
                            {statusMeta.short}
                          </span>
                          <span className="truncate text-xs font-semibold text-[var(--text-primary)]">
                            {name}
                          </span>
                        </div>

                        {item.findingCount > 0 && (
                          <span
                            className={`shrink-0 rounded-full px-2 py-0.5 font-mono text-[10px] font-bold ${findingPillCls}`}
                          >
                            {item.findingCount} lỗi
                          </span>
                        )}
                      </div>

                      {dir && (
                        <div className="truncate font-mono text-[10.5px] text-[var(--text-muted)]">
                          {dir}
                        </div>
                      )}

                      <div className="flex items-center justify-between gap-2 pt-0.5">
                        <span className="truncate rounded-md bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--text-secondary)]">
                          {item.unitName}
                        </span>

                        <div className="flex shrink-0 items-center gap-1.5 font-mono text-[10.5px] font-semibold">
                          {item.file.isNoise && (
                            <span className="rounded bg-[var(--bg-surface-2)] px-1 py-0.5 font-sans text-[9.5px] font-medium text-[var(--text-muted)]">
                              Nhiễu
                            </span>
                          )}
                          <span className="text-emerald-600 dark:text-emerald-400">
                            +{item.file.additions}
                          </span>
                          <span className="text-rose-600 dark:text-rose-400">
                            -{item.file.deletions}
                          </span>
                        </div>
                      </div>
                    </div>

                    <ChevronRight className="my-auto h-4 w-4 shrink-0 text-[var(--text-muted)] md:hidden" />
                  </motion.button>
                );
              })
            )}
          </div>
        </section>

        {/* ================================================================ */}
        {/* RIGHT COLUMN: UNIFIED DIFF VIEWER */}
        {/* ================================================================ */}
        <motion.section
          key={activeFile ? `diff-view-${activeFile.normalizedPath}-${mobileView}` : 'diff-empty'}
          initial={{ opacity: 0, x: 14 }}
          animate={{ opacity: 1, x: 0 }}
          transition={{ duration: 0.22, ease: EASE_OUT_EXPO }}
          aria-label="Trình xem diff tệp"
          className={`min-w-0 space-y-3 ${mobileView === 'list' ? 'hidden md:block' : 'block'}`}
        >
          {activeFile && activeFileSplit && activeStatusMeta && (
            <>
              {/* Sticky File Header + Quick Switcher */}
              <div className="sticky top-0 z-20 space-y-2 rounded-2xl bg-[var(--bg-glass)] p-3 shadow-[var(--shadow-card)] backdrop-blur-xl">
                <div className="flex items-start gap-2">
                  {/* Mobile Back Button */}
                  <button
                    type="button"
                    onClick={() => {
                      triggerHaptic('selection');
                      setSwitcherOpen(false);
                      setMobileView('list');
                    }}
                    aria-label="Quay lại danh sách tệp"
                    className="mt-0.5 inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-[var(--bg-surface-2)] text-[var(--text-primary)] active:scale-95 md:hidden"
                  >
                    <ChevronLeft className="h-5 w-5" />
                  </button>

                  {/* File Title + Metadata */}
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span
                        className={`inline-flex h-5 shrink-0 items-center rounded-md px-1.5 font-mono text-[10px] font-bold ${activeStatusMeta.cls}`}
                      >
                        {activeStatusMeta.short}
                      </span>
                      <h2 className="truncate text-sm font-bold text-[var(--text-primary)]">
                        {activeFileSplit.name}
                      </h2>
                      {activeFile.findingCount > 0 && (
                        <span className="rounded-full bg-rose-500/16 px-2 py-0.5 font-mono text-[10px] font-bold text-rose-700 dark:text-rose-300">
                          {activeFile.findingCount} lỗi
                        </span>
                      )}
                    </div>

                    <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-[var(--text-muted)]">
                      <span className="truncate font-mono">
                        {activeFile.file.oldPath &&
                        activeFile.file.oldPath !== activeFile.file.path
                          ? `${activeFile.file.oldPath} → ${activeFile.file.path}`
                          : activeFileSplit.dir || activeFile.file.path}
                      </span>
                      <span className="rounded-md bg-[var(--bg-surface-2)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--text-secondary)]">
                        {activeFile.unitName}
                      </span>
                    </div>
                  </div>
                </div>

                {/* Stats + Quick File Switcher Bar */}
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 font-mono text-[11px] font-semibold">
                    <span className="rounded-lg bg-emerald-500/12 px-2 py-0.5 text-emerald-700 dark:text-emerald-300">
                      +{activeFile.file.additions}
                    </span>
                    <span className="rounded-lg bg-rose-500/12 px-2 py-0.5 text-rose-700 dark:text-rose-300">
                      -{activeFile.file.deletions}
                    </span>
                    <span className="hidden items-center gap-1 font-sans text-[11px] font-normal text-[var(--text-muted)] sm:inline-flex">
                      <MessageSquarePlus className="h-3.5 w-3.5 text-violet-500" />
                      <span>Chạm dòng code để nhận xét</span>
                    </span>
                  </div>

                  {/* Quick File Switcher Controls */}
                  {switcherFiles.length > 1 && (
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        disabled={activeSwitcherIndex <= 0}
                        onClick={() => handleStepFile(-1)}
                        aria-label="Tệp trước"
                        className="inline-flex h-8 w-8 items-center justify-center rounded-xl bg-[var(--bg-surface-2)] text-[var(--text-primary)] active:scale-95 disabled:opacity-35"
                      >
                        <ChevronLeft className="h-4 w-4" />
                      </button>

                      <button
                        type="button"
                        onClick={() => {
                          triggerHaptic('selection');
                          setSwitcherOpen((v) => !v);
                        }}
                        className="inline-flex h-8 items-center gap-1 rounded-xl bg-[var(--bg-surface-2)] px-2.5 font-mono text-[11px] font-semibold text-[var(--text-primary)] active:scale-95"
                      >
                        <span>
                          {activeSwitcherIndex >= 0 ? activeSwitcherIndex + 1 : 1}/
                          {switcherFiles.length}
                        </span>
                        <ChevronDown
                          className={`h-3.5 w-3.5 text-[var(--text-muted)] transition-transform ${
                            switcherOpen ? 'rotate-180' : ''
                          }`}
                        />
                      </button>

                      <button
                        type="button"
                        disabled={
                          activeSwitcherIndex < 0 ||
                          activeSwitcherIndex >= switcherFiles.length - 1
                        }
                        onClick={() => handleStepFile(1)}
                        aria-label="Tệp tiếp theo"
                        className="inline-flex h-8 w-8 items-center justify-center rounded-xl bg-[var(--bg-surface-2)] text-[var(--text-primary)] active:scale-95 disabled:opacity-35"
                      >
                        <ChevronRight className="h-4 w-4" />
                      </button>
                    </div>
                  )}
                </div>

                {/* Inline Quick File Switcher Tray (Smooth Accordion) */}
                <MotionAccordion isOpen={switcherOpen}>
                  <div className="max-h-60 space-y-1 overflow-y-auto rounded-xl bg-[var(--bg-elevated)] p-2">
                    {switcherFiles.map((item) => {
                      const sp = splitPath(item.file.path);
                      const isCur = item.normalizedPath === activeFile.normalizedPath;
                      return (
                        <button
                          key={item.normalizedPath}
                          type="button"
                          onClick={() => handleSelectFile(item)}
                          className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left text-xs transition-colors ${
                            isCur
                              ? 'bg-violet-500/18 font-semibold text-violet-700 dark:text-violet-200'
                              : 'text-[var(--text-primary)] hover:bg-[var(--bg-hover)]'
                          }`}
                        >
                          <div className="min-w-0 flex-1">
                            <div className="truncate">{sp.name}</div>
                            {sp.dir && (
                              <div className="truncate font-mono text-[10px] text-[var(--text-muted)]">
                                {sp.dir}
                              </div>
                            )}
                          </div>
                          <div className="flex shrink-0 items-center gap-1.5 font-mono text-[10px]">
                            {item.findingCount > 0 && (
                              <span className="rounded-full bg-rose-500/16 px-1.5 py-0.5 font-bold text-rose-700 dark:text-rose-300">
                                {item.findingCount}
                              </span>
                            )}
                            <span className="text-emerald-600 dark:text-emerald-400">
                              +{item.file.additions}
                            </span>
                            <span className="text-rose-600 dark:text-rose-400">
                              -{item.file.deletions}
                            </span>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </MotionAccordion>
              </div>

              {/* Mobile Tap-to-Comment Hint Pill */}
              <div className="flex items-center gap-2 rounded-xl bg-[var(--bg-elevated)] px-3 py-2 text-[11px] text-[var(--text-muted)] sm:hidden">
                <MessageSquarePlus className="h-3.5 w-3.5 shrink-0 text-violet-500" />
                <span>Chạm vào bất kỳ dòng code nào để thêm nhận xét inline.</span>
              </div>

              {/* Findings Outside Hunks / File-level Findings */}
              {unattachedFindings.length > 0 && (
                <div className="space-y-2 rounded-2xl bg-[var(--bg-elevated)] p-3 shadow-[var(--shadow-card)]">
                  <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                    <AlertCircle className="h-3.5 w-3.5 text-amber-500" />
                    <span>
                      Nhận xét ngoài vùng diff ({unattachedFindings.length})
                    </span>
                  </div>
                  <div className="space-y-2">
                    {unattachedFindings.map((f) => (
                      <InlineFindingCard key={f.id} finding={f} />
                    ))}
                  </div>
                </div>
              )}

              {/* Unified Diff Hunks OR Empty/Binary Slice Fallback */}
              {visibleDiffView.visibleHunks.length > 0 ? (
                <div className="space-y-3">
                  {visibleDiffView.visibleHunks.map(({ hunk, hunkIdx, isFormatOnly, segments }) => (
                    <div
                      key={`${activeFile.normalizedPath}-hunk-${hunkIdx}`}
                      className="prism-diff-hunk overflow-hidden rounded-2xl bg-[var(--bg-code)] shadow-[var(--shadow-card)]"
                    >
                      {/* Hunk Header */}
                      <div className="flex flex-wrap items-center justify-between gap-2 bg-[var(--bg-surface-2)]/90 px-3 py-2 font-mono text-[11px] text-sky-700 dark:text-sky-300">
                        <span className="truncate">{hunk.header}</span>
                        {isFormatOnly && (
                          <span className="shrink-0 rounded-md bg-[var(--bg-surface)] px-1.5 py-0.5 font-sans text-[10px] font-semibold text-[var(--text-muted)]">
                            Chỉ định dạng
                          </span>
                        )}
                      </div>

                      {/* Code Segments + Full-width Inline Finding Trays */}
                      {segments.map((segment, segIdx) => (
                        <React.Fragment key={`seg-${hunkIdx}-${segIdx}`}>
                          <div className="overflow-x-auto">
                            <div className="w-max min-w-full py-1 font-mono text-[11.5px] leading-[1.65]">
                              {segment.lines.map(({ line, lineIdx, findings }) => {
                                const effectiveLine =
                                  line.type === 'del'
                                    ? line.oldLineNumber
                                    : (line.newLineNumber ?? line.oldLineNumber);
                                const isCommentable =
                                  effectiveLine !== null && effectiveLine > 0;
                                const isHighlighted =
                                  highlightedLine !== null &&
                                  (line.type === 'del'
                                    ? line.newLineNumber === null &&
                                      line.oldLineNumber === highlightedLine &&
                                      findings.some((f) => f.side === 'LEFT' && f.line === highlightedLine)
                                    : line.newLineNumber === highlightedLine);

                                const shouldAttachRef =
                                  isHighlighted && !assignedHighlightRef;
                                if (shouldAttachRef) {
                                  assignedHighlightRef = true;
                                }

                                const isSelectedForComment =
                                  commentTarget !== null &&
                                  normalizePath(commentTarget.filePath) ===
                                    activeFile.normalizedPath &&
                                  commentTarget.line === effectiveLine &&
                                  commentTarget.side ===
                                    (line.type === 'del' || line.newLineNumber === null
                                      ? 'LEFT'
                                      : 'RIGHT');

                                const rowToneCls = isSelectedForComment
                                  ? 'bg-violet-500/22 dark:bg-violet-500/28 shadow-[inset_3px_0_0_0_var(--accent)]'
                                  : isHighlighted
                                    ? 'prism-line-flash bg-violet-500/16 dark:bg-violet-500/22 shadow-[inset_3px_0_0_0_var(--accent)]'
                                    : line.type === 'add'
                                      ? 'bg-emerald-500/10 dark:bg-emerald-500/14'
                                      : line.type === 'del'
                                        ? 'bg-rose-500/10 dark:bg-rose-500/14'
                                        : 'hover:bg-[var(--bg-hover)]';

                                const gutterToneCls =
                                  line.type === 'add'
                                    ? 'text-emerald-700/80 dark:text-emerald-300/80'
                                    : line.type === 'del'
                                      ? 'text-rose-700/80 dark:text-rose-300/80'
                                      : 'text-[var(--text-muted)]';

                                const signChar =
                                  line.type === 'add'
                                    ? '+'
                                    : line.type === 'del'
                                      ? '-'
                                      : ' ';

                                const signCls =
                                  line.type === 'add'
                                    ? 'text-emerald-700 dark:text-emerald-300'
                                    : line.type === 'del'
                                      ? 'text-rose-700 dark:text-rose-300'
                                      : 'text-[var(--text-muted)]/60';

                                return (
                                  <div
                                    key={`ln-${hunkIdx}-${lineIdx}`}
                                    ref={
                                      shouldAttachRef
                                        ? (el) => {
                                            highlightedLineElRef.current = el;
                                          }
                                        : undefined
                                    }
                                    role={isCommentable ? 'button' : undefined}
                                    tabIndex={isCommentable ? 0 : undefined}
                                    onClick={
                                      isCommentable
                                        ? () => openCommentSheetForDiffLine(line)
                                        : undefined
                                    }
                                    onKeyDown={
                                      isCommentable
                                        ? (ev) => {
                                            if (ev.key === 'Enter' || ev.key === ' ') {
                                              ev.preventDefault();
                                              openCommentSheetForDiffLine(line);
                                            }
                                          }
                                        : undefined
                                    }
                                    className={`group flex items-baseline px-1.5 transition-colors ${
                                      isCommentable ? 'cursor-pointer' : ''
                                    } ${rowToneCls}`}
                                  >
                                    {/* Old Line Number */}
                                    <span
                                      className={`w-9 shrink-0 select-none pr-1.5 text-right text-[10.5px] ${gutterToneCls}`}
                                    >
                                      {line.oldLineNumber ?? ''}
                                    </span>

                                    {/* New Line Number */}
                                    <span
                                      className={`w-9 shrink-0 select-none pr-1.5 text-right text-[10.5px] ${gutterToneCls}`}
                                    >
                                      {line.newLineNumber ?? ''}
                                    </span>

                                    {/* Diff Sign */}
                                    <span
                                      className={`w-4 shrink-0 select-none text-center font-bold ${signCls}`}
                                    >
                                      {signChar}
                                    </span>

                                    {/* Code Content */}
                                    <span className="flex-1 whitespace-pre pr-3 text-[var(--text-primary)]">
                                      {line.content || ' '}
                                    </span>

                                    {/* Subtle Indicator / Comment Affordance */}
                                    {findings.length > 0 ? (
                                      <span className="mr-1.5 shrink-0 rounded-full bg-rose-500/18 px-1.5 py-0.5 font-sans text-[9.5px] font-bold text-rose-700 dark:text-rose-300">
                                        {findings.length}
                                      </span>
                                    ) : isCommentable ? (
                                      <MessageSquarePlus
                                        aria-hidden="true"
                                        className="mr-1.5 h-3.5 w-3.5 shrink-0 text-violet-500 opacity-0 transition-opacity group-hover:opacity-100"
                                      />
                                    ) : null}
                                  </div>
                                );
                              })}
                            </div>
                          </div>

                          {/* Inline Findings Directly Under Matching Line */}
                          {segment.trailingFindings.length > 0 && (
                            <div className="space-y-2 bg-[var(--bg-elevated)]/90 px-3 py-2.5">
                              {segment.trailingFindings.map((finding) => (
                                <InlineFindingCard key={finding.id} finding={finding} />
                              ))}
                            </div>
                          )}
                        </React.Fragment>
                      ))}
                    </div>
                  ))}

                  {visibleDiffView.hiddenLines > 0 && (
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl bg-[var(--bg-surface)] px-3.5 py-2.5 shadow-[var(--shadow-card)]">
                      <span className="text-[11px] font-medium text-[var(--text-muted)]">
                        Đang hiển thị {visibleDiffView.shownLines}/{visibleDiffView.totalLines} dòng diff
                      </span>
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => {
                            triggerHaptic('selection');
                            const key = activeFile.normalizedPath;
                            setVisibleLineLimitByFile((prev) => ({
                              ...prev,
                              [key]:
                                (prev[key] ?? visibleDiffView.shownLines) + DIFF_LINES_STEP
                            }));
                          }}
                          className="rounded-xl bg-violet-500/14 px-3 py-1.5 text-[11px] font-semibold text-violet-700 active:scale-95 dark:text-violet-300"
                        >
                          Xem thêm {Math.min(DIFF_LINES_STEP, visibleDiffView.hiddenLines)} dòng (
                          {visibleDiffView.shownLines}/{visibleDiffView.totalLines})
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            triggerHaptic('selection');
                            const key = activeFile.normalizedPath;
                            setVisibleLineLimitByFile((prev) => ({
                              ...prev,
                              [key]: visibleDiffView.totalLines
                            }));
                          }}
                          className="rounded-xl bg-[var(--bg-surface-2)] px-3 py-1.5 text-[11px] font-semibold text-[var(--text-primary)] active:scale-95"
                        >
                          Hiện tất cả
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              ) : (
                /* No Hunks / Binary / Empty Diff Graceful Fallback */
                <div className="space-y-3 rounded-2xl bg-[var(--bg-surface)] p-4 shadow-[var(--shadow-card)]">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
                        <Code2 className="h-4 w-4 text-violet-500" />
                        <span>
                          {activeFile.file.isBinary
                            ? 'Tệp nhị phân — không có diff văn bản'
                            : activeFile.file.status === 'renamed'
                              ? 'Tệp chỉ đổi tên, không có thay đổi nội dung'
                              : 'Không có hunk diff cho tệp này'}
                        </span>
                      </div>
                      <p className="text-xs text-[var(--text-muted)]">
                        Bạn có thể tải nhanh trích đoạn mã nguồn trực tiếp từ máy chủ Desktop.
                      </p>
                    </div>

                    <button
                      type="button"
                      disabled={!client || activeSliceState?.status === 'loading'}
                      onClick={() => void handleLoadFileSlice()}
                      className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-xl bg-violet-600 px-3.5 text-xs font-semibold text-white active:scale-[0.98] disabled:opacity-50"
                    >
                      {activeSliceState?.status === 'loading' ? (
                        <>
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          <span>Đang tải…</span>
                        </>
                      ) : (
                        <>
                          <Code2 className="h-3.5 w-3.5" />
                          <span>
                            {activeSliceState?.status === 'loaded'
                              ? 'Tải lại trích đoạn'
                              : 'Tải trích đoạn mã nguồn'}
                          </span>
                        </>
                      )}
                    </button>
                  </div>

                  {activeSliceState?.status === 'error' && (
                    <div className="rounded-xl bg-rose-500/14 px-3 py-2.5 text-xs text-rose-700 dark:text-rose-300">
                      {activeSliceState.error || 'Không thể tải trích đoạn mã nguồn cho tệp này.'}
                    </div>
                  )}

                  {activeSliceState?.status === 'loaded' && activeSliceState.data && (
                    <div className="overflow-hidden rounded-xl bg-[var(--bg-code)]">
                      <div className="flex items-center justify-between bg-[var(--bg-surface-2)]/90 px-3 py-1.5 font-mono text-[10.5px] text-[var(--text-secondary)]">
                        <span>
                          Dòng {activeSliceState.data.startLine}–
                          {activeSliceState.data.endLine} / {activeSliceState.data.totalLines}
                        </span>
                        <span className="font-sans text-[10px] text-[var(--text-muted)]">
                          Chạm dòng để nhận xét
                        </span>
                      </div>
                      <div className="overflow-x-auto">
                        <div className="w-max min-w-full py-1.5 font-mono text-[11.5px] leading-[1.65]">
                          {activeSliceState.data.lines.map((ln) => {
                            const isHl =
                              ln.isHighlight ||
                              (highlightedLine !== null &&
                                ln.lineNumber === highlightedLine);
                            const attachRef = isHl && !assignedHighlightRef;
                            if (attachRef) assignedHighlightRef = true;

                            return (
                              <div
                                key={ln.lineNumber}
                                ref={
                                  attachRef
                                    ? (el) => {
                                        highlightedLineElRef.current = el;
                                      }
                                    : undefined
                                }
                                role="button"
                                tabIndex={0}
                                onClick={() =>
                                  openCommentSheetForSliceLine(ln.lineNumber, ln.content)
                                }
                                onKeyDown={(ev) => {
                                  if (ev.key === 'Enter' || ev.key === ' ') {
                                    ev.preventDefault();
                                    openCommentSheetForSliceLine(ln.lineNumber, ln.content);
                                  }
                                }}
                                className={`group flex cursor-pointer items-baseline px-2 transition-colors ${
                                  isHl
                                    ? 'bg-violet-500/16 shadow-[inset_3px_0_0_0_var(--accent)] dark:bg-violet-500/22'
                                    : 'hover:bg-[var(--bg-hover)]'
                                }`}
                              >
                                <span className="w-10 shrink-0 select-none pr-2.5 text-right text-[10.5px] text-[var(--text-muted)]">
                                  {ln.lineNumber}
                                </span>
                                <span className="flex-1 whitespace-pre pr-3 text-[var(--text-primary)]">
                                  {ln.content || ' '}
                                </span>
                                <MessageSquarePlus
                                  aria-hidden="true"
                                  className="mr-1 h-3.5 w-3.5 shrink-0 text-violet-500 opacity-0 transition-opacity group-hover:opacity-100"
                                />
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </>
          )}
        </motion.section>
      </div>

      {/* ================================================================== */}
      {/* BORDERLESS MANUAL INLINE REVIEW COMMENT BOTTOM SHEET (SPRING)      */}
      {/* ================================================================== */}
      <MotionBottomSheet
        isOpen={Boolean(commentTarget)}
        onClose={() => {
          if (!submittingComment) setCommentTarget(null);
        }}
        disableDismiss={submittingComment}
        zIndexClass="z-[60]"
        ariaLabelledBy="manual-comment-sheet-title"
        grabberClassName="bg-[var(--bg-surface-2)]"
        panelClassName="safe-bottom max-w-lg rounded-t-3xl bg-[var(--bg-surface)] shadow-2xl md:rounded-3xl"
        header={
          commentTarget ? (
            <div className="flex items-start justify-between gap-2 px-4 pt-3 md:px-5 md:pt-5">
              <div className="min-w-0">
                <h3
                  id="manual-comment-sheet-title"
                  className="text-sm font-bold text-[var(--text-primary)]"
                >
                  Thêm nhận xét inline
                </h3>
                <div className="mt-1 flex flex-wrap items-center gap-1.5 font-mono text-[11px] text-violet-700 dark:text-violet-300">
                  <span className="truncate rounded-lg bg-violet-500/14 px-2 py-0.5 font-semibold">
                    {commentTarget.filePath}:{commentTarget.line}
                  </span>
                  {commentTarget.side === 'LEFT' && (
                    <span className="rounded-lg bg-rose-500/14 px-1.5 py-0.5 font-sans text-[10px] font-semibold text-rose-700 dark:text-rose-300">
                      Dòng cũ (LEFT)
                    </span>
                  )}
                </div>
              </div>

              <motion.button
                type="button"
                whileTap={TAP_PRESS}
                disabled={submittingComment}
                onClick={() => setCommentTarget(null)}
                aria-label="Đóng hộp nhận xét"
                className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-[var(--bg-surface-2)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] disabled:opacity-50"
              >
                <X className="h-4 w-4" />
              </motion.button>
            </div>
          ) : null
        }
      >
        {commentTarget && (
          <form
            onSubmit={(e) => void handleSubmitComment(e)}
            className="space-y-3.5 px-4 pb-5 pt-3 md:px-5 md:pb-5"
          >
            {/* Selected Code Line Preview */}
            {commentTarget.codePreview.trim().length > 0 && (
              <div className="truncate rounded-xl bg-[var(--bg-code)] px-3 py-2 font-mono text-[11px] text-[var(--text-secondary)]">
                {commentTarget.codePreview}
              </div>
            )}

            {/* Severity Pills */}
            <div className="space-y-1.5">
              <div className="text-[11px] font-semibold text-[var(--text-secondary)]">
                Mức độ nghiêm trọng
              </div>
              <div className="grid grid-cols-4 gap-1.5">
                {MANUAL_SEVERITY_OPTIONS.map((opt) => {
                  const selected = commentSeverity === opt.id;
                  const style = SEVERITY_STYLE[opt.id];
                  return (
                    <motion.button
                      key={opt.id}
                      type="button"
                      whileTap={TAP_PRESS}
                      transition={SPRING_SNAPPY}
                      onClick={() => {
                        triggerHaptic('selection');
                        setCommentSeverity(opt.id);
                      }}
                      className={`h-9 rounded-xl px-2 text-xs font-semibold transition-colors ${
                        selected
                          ? style.activeCls
                          : 'bg-[var(--bg-surface-2)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]'
                      }`}
                    >
                      {opt.label}
                    </motion.button>
                  );
                })}
              </div>
            </div>

            {/* Optional Title Input */}
            <div className="space-y-1">
              <label
                htmlFor="manual-comment-title"
                className="block text-[11px] font-semibold text-[var(--text-secondary)]"
              >
                Tiêu đề (tùy chọn)
              </label>
              <input
                id="manual-comment-title"
                type="text"
                value={commentTitle}
                onChange={(e) => setCommentTitle(e.target.value)}
                placeholder="VD: Thiếu kiểm tra null trước khi truy cập"
                className="h-10 w-full rounded-xl bg-[var(--bg-surface-2)] px-3 text-[16px] text-[var(--text-primary)] outline-none transition-shadow placeholder:text-[var(--text-muted)] focus:ring-2 focus:ring-violet-500/35"
              />
            </div>

            {/* Comment Message Textarea */}
            <div className="space-y-1">
              <label
                htmlFor="manual-comment-message"
                className="block text-[11px] font-semibold text-[var(--text-secondary)]"
              >
                Nội dung nhận xét
              </label>
              <textarea
                id="manual-comment-message"
                rows={3}
                autoFocus
                required
                value={commentMessage}
                onChange={(e) => setCommentMessage(e.target.value)}
                placeholder="Mô tả rõ vấn đề, tác động hoặc gợi ý sửa cho dòng code này…"
                className="w-full resize-none rounded-xl bg-[var(--bg-surface-2)] p-3 text-[16px] leading-relaxed text-[var(--text-primary)] outline-none transition-shadow placeholder:text-[var(--text-muted)] focus:ring-2 focus:ring-violet-500/35"
              />
            </div>

            {/* Action Buttons */}
            <div className="flex items-center gap-2 pt-1">
              <motion.button
                type="button"
                whileTap={TAP_PRESS}
                transition={SPRING_SNAPPY}
                disabled={submittingComment}
                onClick={() => setCommentTarget(null)}
                className="inline-flex h-11 flex-1 items-center justify-center rounded-xl bg-[var(--bg-surface-2)] text-xs font-semibold text-[var(--text-secondary)] disabled:opacity-50"
              >
                Hủy
              </motion.button>
              <motion.button
                type="submit"
                whileTap={TAP_PRESS}
                transition={SPRING_SNAPPY}
                disabled={submittingComment || !commentMessage.trim() || !client}
                className="inline-flex h-11 flex-[1.6] items-center justify-center gap-1.5 rounded-xl bg-violet-600 px-4 text-xs font-semibold text-white shadow-lg shadow-violet-600/25 disabled:opacity-45"
              >
                {submittingComment ? (
                  <>
                    <Loader2 className="h-4 w-4 animate-spin" />
                    <span>Đang lưu…</span>
                  </>
                ) : (
                  <>
                    <Send className="h-3.5 w-3.5" />
                    <span>Thêm nhận xét</span>
                  </>
                )}
              </motion.button>
            </div>
          </form>
        )}
      </MotionBottomSheet>
    </>
  );
};
