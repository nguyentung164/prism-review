import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import {
  Check,
  CheckCheck,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Code2,
  Copy,
  FileDiff,
  Flag,
  Folder,
  Layers,
  List,
  Loader2,
  Pencil,
  RotateCcw,
  Send,
  Share2,
  Sparkles,
  Undo2,
  X
} from 'lucide-react';
import type {
  BatchFindingUpdateItem,
  FileSliceResponse,
  Finding,
  FindingDecision,
  ReviewRun,
  ReviewRunSummary
} from '@prism/shared';
import type { CompanionApiClient } from '../api/companionClient';
import {
  AnimatedProgressBar,
  EASE_OUT_EXPO,
  MotionAccordion,
  MotionBottomSheet,
  SPRING_BOUNCY,
  SPRING_GENTLE,
  SPRING_SNAPPY,
  TAP_CARD,
  TAP_PRESS,
  staggerDelay
} from './motion/PrismMotion';
import { triggerHaptic } from '../utils/haptics';

type TriageFilter = 'all' | 'severe' | 'pending' | 'accepted' | 'duplicate';
type ViewMode = 'list' | 'swipe';
type SwipeIntent = 'accepted' | 'dismissed' | 'false-positive' | null;

export interface TriageTabProps {
  run: ReviewRun | null;
  client: CompanionApiClient | null;
  initialModuleFilter?: string | null;
  onClearModuleFilter?: () => void;
  onUpdateFinding: (
    findingId: string,
    patch: { decision?: FindingDecision; editedMessage?: string; falsePositiveReason?: string }
  ) => Promise<void>;
  onBatchUpdated: (findings: Finding[], summary: ReviewRunSummary) => void;
  onOpenInDiff?: (filePath: string, line?: number) => void;
  onNotify: (kind: 'success' | 'error' | 'info', text: string) => void;
}

interface SwipeHistoryEntry {
  findingId: string;
  prevDecision: FindingDecision;
  nextDecision: FindingDecision;
}

interface DragState {
  pointerId: number;
  startX: number;
  startY: number;
  dx: number;
  dy: number;
  dragging: boolean;
}

interface FlyOutState {
  findingId: string;
  dx: number;
  dy: number;
  rotate: number;
  intent: Exclude<SwipeIntent, null>;
}

type SheetState =
  | { kind: 'edit-note'; finding: Finding }
  | { kind: 'false-positive'; finding: Finding; fromSwipeDeck: boolean }
  | null;

const SWIPE_THRESHOLD = 85;

const SEVERITY_ORDER: Record<Finding['severity'], number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
  info: 4
};

const QUICK_FALSE_POSITIVE_REASONS: readonly string[] = [
  'Intentional / đúng nghiệp vụ',
  'Đã xử lý ở tầng khác',
  'Rule quét nhầm',
  'Code test / mock'
];

function resolveSwipeIntent(dx: number, dy: number, threshold = SWIPE_THRESHOLD): SwipeIntent {
  if (dy < -threshold && Math.abs(dy) > Math.abs(dx)) return 'false-positive';
  if (dx > threshold) return 'accepted';
  if (dx < -threshold) return 'dismissed';
  return null;
}

function getSeverityBadgeClass(severity: Finding['severity']): string {
  if (severity === 'critical') return 'bg-rose-500/15 text-rose-700 dark:text-rose-300';
  if (severity === 'high') return 'bg-amber-500/15 text-amber-700 dark:text-amber-300';
  if (severity === 'medium') return 'bg-sky-500/15 text-sky-700 dark:text-sky-300';
  return 'bg-[var(--bg-surface-2)] text-[var(--text-secondary)]';
}

function getDecisionBadgeMeta(decision: FindingDecision): { label: string; cls: string } | null {
  if (decision === 'pending') return null;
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
  return {
    label: 'Báo giả',
    cls: 'bg-amber-500/16 text-amber-700 dark:text-amber-300'
  };
}

function useIsTabletOrDesktop(): boolean {
  const [matches, setMatches] = useState<boolean>(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
    return window.matchMedia('(min-width: 768px)').matches;
  });

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mql = window.matchMedia('(min-width: 768px)');
    const onChange = (ev: MediaQueryListEvent) => setMatches(ev.matches);
    setMatches(mql.matches);
    mql.addEventListener('change', onChange);
    return () => mql.removeEventListener('change', onChange);
  }, []);

  return matches;
}

async function copyTextWithFallback(text: string): Promise<boolean> {
  if (
    typeof navigator !== 'undefined' &&
    navigator.clipboard &&
    typeof navigator.clipboard.writeText === 'function'
  ) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to execCommand fallback
    }
  }
  if (typeof document === 'undefined') return false;
  let textarea: HTMLTextAreaElement | null = null;
  try {
    textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.top = '0';
    textarea.style.left = '-9999px';
    textarea.style.opacity = '0';
    textarea.style.fontSize = '16px';
    document.body.appendChild(textarea);
    textarea.focus();
    textarea.select();
    textarea.setSelectionRange(0, text.length);
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    if (textarea && textarea.parentNode) {
      textarea.parentNode.removeChild(textarea);
    }
  }
}

export const TriageTab: React.FC<TriageTabProps> = ({
  run,
  client,
  initialModuleFilter,
  onClearModuleFilter,
  onUpdateFinding,
  onBatchUpdated,
  onOpenInDiff,
  onNotify
}) => {
  const isSplitViewport = useIsTabletOrDesktop();
  const prefersReduced = useReducedMotion();

  const [viewMode, setViewMode] = useState<ViewMode>('list');
  const [filter, setFilter] = useState<TriageFilter>('severe');
  const [visibleLimit, setVisibleLimit] = useState<number>(80);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [swipeCodeOpenId, setSwipeCodeOpenId] = useState<string | null>(null);

  const [slices, setSlices] = useState<Record<string, FileSliceResponse | 'loading' | 'error'>>({});
  const [updatingId, setUpdatingId] = useState<string | null>(null);
  const [batchBusy, setBatchBusy] = useState(false);
  const [exporting, setExporting] = useState<'prompt' | 'share' | 'github' | null>(null);
  const [copyFallbackPrompt, setCopyFallbackPrompt] = useState<{
    markdown: string;
    findingCount: number;
  } | null>(null);
  const fallbackCopyTextareaRef = useRef<HTMLTextAreaElement | null>(null);

  // Swipe Deck state
  const [swipeHistory, setSwipeHistory] = useState<SwipeHistoryEntry[]>([]);
  const [undoBusy, setUndoBusy] = useState(false);
  const [includeDecidedInDeck, setIncludeDecidedInDeck] = useState(false);
  const [deckCursor, setDeckCursor] = useState(0);
  const [undoneFindingId, setUndoneFindingId] = useState<string | null>(null);
  const [pendingFilterBaseline, setPendingFilterBaseline] = useState<number>(0);
  const [drag, setDrag] = useState<DragState | null>(null);
  const [flyOut, setFlyOut] = useState<FlyOutState | null>(null);

  const crossedIntentRef = useRef<SwipeIntent>(null);
  const flyOutTimerRef = useRef<number | null>(null);

  // Bottom sheet state (Edit Note & False Positive Reason)
  const [sheet, setSheet] = useState<SheetState>(null);
  const [noteDraft, setNoteDraft] = useState('');
  const [fpReason, setFpReason] = useState('');
  const [sheetSaving, setSheetSaving] = useState(false);

  const normalizedModuleFilter = useMemo(() => {
    const trimmed = initialModuleFilter?.trim() ?? '';
    return trimmed.length > 0 ? trimmed : null;
  }, [initialModuleFilter]);

  const canNativeShare = useMemo(
    () => typeof navigator !== 'undefined' && typeof navigator.share === 'function',
    []
  );

  // Reset per-run transient UI state when switching review runs
  const runId = run?.id ?? null;
  useEffect(() => {
    setSlices({});
    setExpandedId(null);
    setSelectedId(null);
    setSwipeCodeOpenId(null);
    setSwipeHistory([]);
    setIncludeDecidedInDeck(false);
    setDeckCursor(0);
    setUndoneFindingId(null);
    setDrag(null);
    setFlyOut(null);
    setSheet(null);
    setCopyFallbackPrompt(null);
    setVisibleLimit(80);
    setPendingFilterBaseline(0);
  }, [runId]);

  // Reset pagination when filter or module filter changes
  useEffect(() => {
    setVisibleLimit(80);
  }, [filter, normalizedModuleFilter]);

  // When a module filter is applied externally (e.g. from Architecture/Walkthrough), show all severities in that module
  useEffect(() => {
    if (normalizedModuleFilter) {
      setFilter('all');
      setDeckCursor(0);
      setUndoneFindingId(null);
    }
  }, [normalizedModuleFilter]);

  useEffect(() => {
    if (!sheet) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape' && !sheetSaving) {
        setSheet(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [sheet, sheetSaving]);

  useEffect(() => {
    return () => {
      if (flyOutTimerRef.current !== null) {
        window.clearTimeout(flyOutTimerRef.current);
      }
    };
  }, []);

  const baseFindings = useMemo(() => {
    if (!run) return [];
    const nonShadow = run.findings.filter((f) => !f.shadow);
    if (!normalizedModuleFilter) return nonShadow;
    const needle = normalizedModuleFilter.toLowerCase();
    return nonShadow.filter((f) => f.filePath.toLowerCase().includes(needle));
  }, [run, normalizedModuleFilter]);

  const counts = useMemo(() => {
    let severe = 0;
    let pending = 0;
    let accepted = 0;
    let duplicate = 0;
    for (const f of baseFindings) {
      if (f.severity === 'critical' || f.severity === 'high') severe += 1;
      if (f.decision === 'pending') pending += 1;
      if (f.decision === 'accepted') accepted += 1;
      if (f.category === 'duplicate' || f.ruleId.includes('duplicate')) duplicate += 1;
    }
    return {
      all: baseFindings.length,
      severe,
      pending,
      accepted,
      duplicate
    };
  }, [baseFindings]);

  const totalAcceptedCount = useMemo(
    () => (run ? run.findings.filter((f) => !f.shadow && f.decision === 'accepted').length : 0),
    [run]
  );

  const pendingSevereFindings = useMemo(
    () =>
      baseFindings.filter(
        (f) => f.decision === 'pending' && (f.severity === 'critical' || f.severity === 'high')
      ),
    [baseFindings]
  );

  const visibleFindings = useMemo(() => {
    const filtered = baseFindings.filter((f) => {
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
      const fileCmp = a.filePath.localeCompare(b.filePath);
      if (fileCmp !== 0) return fileCmp;
      return (a.line ?? 0) - (b.line ?? 0);
    });
  }, [baseFindings, filter]);

  const listFindings = useMemo(
    () => visibleFindings.slice(0, visibleLimit),
    [visibleFindings, visibleLimit]
  );
  const remainingListCount = Math.max(0, visibleFindings.length - listFindings.length);

  // Deck items: pending items within current filter (unless accepted filter or user opted to review all)
  const deckReviewAll = filter === 'accepted' || includeDecidedInDeck;
  const deckItems = useMemo(() => {
    const pool = deckReviewAll
      ? visibleFindings
      : visibleFindings.filter((f) => f.decision === 'pending');

    if (undoneFindingId && !deckReviewAll) {
      const idx = pool.findIndex((f) => f.id === undoneFindingId);
      if (idx > 0) {
        const copy = [...pool];
        const [item] = copy.splice(idx, 1);
        copy.unshift(item);
        return copy;
      }
    }
    return pool;
  }, [visibleFindings, deckReviewAll, undoneFindingId]);

  // Keep a stable denominator when triaging under the 'pending' filter so progress advances 1/N -> 2/N -> N/N
  const pendingBaselineKey = `${runId ?? ''}::${filter}::${normalizedModuleFilter ?? ''}::${viewMode}`;
  const lastBaselineKeyRef = useRef<string>('');
  useEffect(() => {
    if (filter !== 'pending') {
      lastBaselineKeyRef.current = pendingBaselineKey;
      setPendingFilterBaseline(0);
      return;
    }
    if (lastBaselineKeyRef.current !== pendingBaselineKey) {
      lastBaselineKeyRef.current = pendingBaselineKey;
      setPendingFilterBaseline(deckItems.length);
    } else if (deckItems.length > pendingFilterBaseline) {
      setPendingFilterBaseline(deckItems.length);
    }
  }, [pendingBaselineKey, filter, deckItems.length, pendingFilterBaseline]);

  const swipeToggleBadgeCount = useMemo(() => {
    if (filter === 'accepted') return visibleFindings.length;
    return visibleFindings.filter((f) => f.decision === 'pending').length;
  }, [filter, visibleFindings]);

  const activeDeckIndex = deckReviewAll ? deckCursor : 0;
  const activeDeckFinding = deckItems[activeDeckIndex] ?? null;
  const peekDeckFinding = deckItems[activeDeckIndex + 1] ?? null;

  const decidedInVisibleCount = useMemo(
    () => visibleFindings.filter((f) => f.decision !== 'pending').length,
    [visibleFindings]
  );

  const deckProgress = useMemo(() => {
    if (filter === 'pending' && !deckReviewAll) {
      const total = Math.max(pendingFilterBaseline, deckItems.length);
      if (!activeDeckFinding) {
        return { current: total, total };
      }
      const done = Math.max(0, total - deckItems.length);
      return { current: Math.min(done + 1, total), total };
    }
    if (!activeDeckFinding) {
      return { current: visibleFindings.length, total: visibleFindings.length };
    }
    if (deckReviewAll) {
      return { current: Math.min(activeDeckIndex + 1, deckItems.length), total: deckItems.length };
    }
    const total = Math.max(visibleFindings.length, deckItems.length);
    const current = Math.min(decidedInVisibleCount + 1, total);
    return { current, total };
  }, [
    filter,
    pendingFilterBaseline,
    activeDeckFinding,
    deckItems.length,
    deckReviewAll,
    activeDeckIndex,
    visibleFindings.length,
    decidedInVisibleCount
  ]);

  // Keep selectedId synced for iPad 2-column split view
  const selectedFinding = useMemo(() => {
    if (listFindings.length === 0) return null;
    if (selectedId) {
      const found = listFindings.find((f) => f.id === selectedId);
      if (found) return found;
    }
    return listFindings[0] ?? null;
  }, [listFindings, selectedId]);

  const loadCodeSlice = useCallback(
    async (finding: Finding) => {
      if (!run || !client) return;
      setSlices((prev) => {
        if (prev[finding.id]) return prev;
        return { ...prev, [finding.id]: 'loading' };
      });
      try {
        const slice = await client.getFileSlice(run.repoPath, finding.filePath, finding.line ?? 1, 7);
        setSlices((prev) => ({ ...prev, [finding.id]: slice }));
      } catch {
        setSlices((prev) => ({ ...prev, [finding.id]: 'error' }));
      }
    },
    [run, client]
  );

  // Auto-load code slice for the selected finding in iPad Split View
  useEffect(() => {
    if (viewMode === 'list' && isSplitViewport && selectedFinding && !slices[selectedFinding.id]) {
      void loadCodeSlice(selectedFinding);
    }
  }, [viewMode, isSplitViewport, selectedFinding, slices, loadCodeSlice]);

  if (!run) {
    return (
      <div className="px-4 py-12 text-center text-sm text-[var(--text-muted)]">
        Chọn một phiên Review ở tab <strong>Inbox</strong> để bắt đầu Triage lỗi.
      </div>
    );
  }

  const toggleMobileCodePreview = async (finding: Finding) => {
    if (expandedId === finding.id) {
      setExpandedId(null);
      return;
    }
    setExpandedId(finding.id);
    if (!slices[finding.id]) {
      await loadCodeSlice(finding);
    }
  };

  const toggleSwipeCodePreview = async (finding: Finding) => {
    if (swipeCodeOpenId === finding.id) {
      setSwipeCodeOpenId(null);
      return;
    }
    setSwipeCodeOpenId(finding.id);
    if (!slices[finding.id]) {
      await loadCodeSlice(finding);
    }
  };

  const handleDecision = async (
    finding: Finding,
    decision: FindingDecision,
    extra?: {
      falsePositiveReason?: string;
      recordSwipeHistory?: boolean;
      skipHaptic?: boolean;
      successToast?: string;
    }
  ): Promise<boolean> => {
    setUpdatingId(finding.id);
    try {
      await onUpdateFinding(finding.id, {
        decision,
        ...(extra?.falsePositiveReason ? { falsePositiveReason: extra.falsePositiveReason } : {})
      });
      if (!extra?.skipHaptic) {
        triggerHaptic(decision === 'accepted' ? 'success' : 'medium');
      }
      if (extra?.recordSwipeHistory) {
        setSwipeHistory((prev) => [
          ...prev.slice(-24),
          {
            findingId: finding.id,
            prevDecision: finding.decision,
            nextDecision: decision
          }
        ]);
        setUndoneFindingId(null);
        setSwipeCodeOpenId(null);
        if (deckReviewAll) {
          const staysInList =
            filter !== 'pending' && !(filter === 'accepted' && decision !== 'accepted');
          if (staysInList) {
            setDeckCursor((c) => c + 1);
          }
        }
      }
      if (extra?.successToast) {
        onNotify('info', extra.successToast);
      }
      return true;
    } catch (err) {
      triggerHaptic('error');
      onNotify('error', err instanceof Error ? err.message : 'Không thể cập nhật trạng thái lỗi');
      return false;
    } finally {
      setUpdatingId(null);
    }
  };

  const commitSwipeWithAnimation = (
    finding: Finding,
    intent: Exclude<SwipeIntent, null>,
    extra?: { falsePositiveReason?: string; successToast?: string }
  ) => {
    if (flyOut || updatingId) return;

    triggerHaptic(intent === 'accepted' ? 'success' : 'medium');
    setDrag(null);
    crossedIntentRef.current = null;

    if (prefersReduced) {
      void handleDecision(finding, intent, {
        falsePositiveReason: extra?.falsePositiveReason,
        recordSwipeHistory: true,
        skipHaptic: true,
        successToast: extra?.successToast
      });
      return;
    }

    const targetDx = intent === 'accepted' ? 420 : intent === 'dismissed' ? -420 : 0;
    const targetDy = intent === 'false-positive' ? -360 : 28;
    const targetRotate = intent === 'accepted' ? 16 : intent === 'dismissed' ? -16 : 0;

    setFlyOut({
      findingId: finding.id,
      dx: targetDx,
      dy: targetDy,
      rotate: targetRotate,
      intent
    });

    if (flyOutTimerRef.current !== null) {
      window.clearTimeout(flyOutTimerRef.current);
    }
    flyOutTimerRef.current = window.setTimeout(() => {
      flyOutTimerRef.current = null;
      void handleDecision(finding, intent, {
        falsePositiveReason: extra?.falsePositiveReason,
        recordSwipeHistory: true,
        skipHaptic: true,
        successToast: extra?.successToast
      }).finally(() => {
        setFlyOut(null);
      });
    }, 185);
  };

  const handleUndoSwipe = async () => {
    if (swipeHistory.length === 0 || undoBusy || updatingId || flyOut) return;
    const last = swipeHistory[swipeHistory.length - 1];
    setUndoBusy(true);
    try {
      await onUpdateFinding(last.findingId, { decision: last.prevDecision });
      setSwipeHistory((prev) => prev.slice(0, -1));
      setUndoneFindingId(last.findingId);
      if (deckReviewAll) {
        const idx = visibleFindings.findIndex((f) => f.id === last.findingId);
        if (idx >= 0) setDeckCursor(idx);
      }
      triggerHaptic('light');
      onNotify('info', 'Đã hoàn tác thẻ vừa vuốt.');
    } catch (err) {
      triggerHaptic('error');
      onNotify('error', err instanceof Error ? err.message : 'Không thể hoàn tác');
    } finally {
      setUndoBusy(false);
    }
  };

  const handleBatchAcceptSevere = async () => {
    if (!client || batchBusy || pendingSevereFindings.length === 0) return;
    setBatchBusy(true);
    try {
      const updates: BatchFindingUpdateItem[] = pendingSevereFindings.map((f) => ({
        findingId: f.id,
        decision: 'accepted'
      }));
      const res = await client.batchUpdateFindings(run.id, updates);
      const updatedMap = new Map(res.updated.map((u) => [u.id, u]));
      const mergedFindings = run.findings.map((f) => updatedMap.get(f.id) ?? f);
      triggerHaptic('success');
      onBatchUpdated(mergedFindings, res.summary);
      onNotify(
        'success',
        `Đã chấp nhận hàng loạt ${res.updated.length} lỗi Critical/High.`
      );
    } catch (err) {
      triggerHaptic('error');
      onNotify('error', err instanceof Error ? err.message : 'Không thể cập nhật hàng loạt');
    } finally {
      setBatchBusy(false);
    }
  };

  const handleCopyFixPrompt = async () => {
    if (!client || exporting !== null) return;
    setExporting('prompt');
    try {
      const res = await client.generateFixPrompt(run.id);
      const copied = await copyTextWithFallback(res.markdown);
      if (copied) {
        triggerHaptic('success');
        onNotify('success', `Đã copy Fix Prompt (${res.findingCount} lỗi đã chọn).`);
      } else {
        triggerHaptic('warning');
        setCopyFallbackPrompt({ markdown: res.markdown, findingCount: res.findingCount });
        onNotify('info', 'Trình duyệt chặn tự động copy — hãy chọn và sao chép trong hộp thoại.');
      }
    } catch (err) {
      triggerHaptic('error');
      onNotify('error', err instanceof Error ? err.message : 'Không thể tạo Fix Prompt');
    } finally {
      setExporting(null);
    }
  };

  const handleShareFixPrompt = async () => {
    if (!client || exporting !== null) return;
    setExporting('share');
    try {
      const res = await client.generateFixPrompt(run.id);
      if (typeof navigator !== 'undefined' && typeof navigator.share === 'function') {
        try {
          await navigator.share({
            title: `PrismReview Fix Prompt — ${run.pr.title}`,
            text: res.markdown
          });
          triggerHaptic('success');
          onNotify('success', `Đã chia sẻ Fix Prompt (${res.findingCount} lỗi).`);
          return;
        } catch (shareErr) {
          if (shareErr instanceof DOMException && shareErr.name === 'AbortError') {
            return;
          }
          // Fallback to clipboard / manual copy sheet if share sheet is unsupported in current context
          const copied = await copyTextWithFallback(res.markdown);
          if (copied) {
            triggerHaptic('success');
            onNotify('success', `Đã copy Fix Prompt (${res.findingCount} lỗi đã chọn).`);
          } else {
            triggerHaptic('warning');
            setCopyFallbackPrompt({ markdown: res.markdown, findingCount: res.findingCount });
            onNotify('info', 'Hãy sao chép thủ công Fix Prompt trong hộp thoại.');
          }
          return;
        }
      }
      const copied = await copyTextWithFallback(res.markdown);
      if (copied) {
        triggerHaptic('success');
        onNotify('success', `Đã copy Fix Prompt (${res.findingCount} lỗi đã chọn).`);
      } else {
        triggerHaptic('warning');
        setCopyFallbackPrompt({ markdown: res.markdown, findingCount: res.findingCount });
        onNotify('info', 'Trình duyệt chặn tự động copy — hãy sao chép trong hộp thoại.');
      }
    } catch (err) {
      triggerHaptic('error');
      onNotify('error', err instanceof Error ? err.message : 'Không thể chia sẻ Fix Prompt');
    } finally {
      setExporting(null);
    }
  };

  const handlePublishGitHub = async () => {
    if (!client || exporting !== null) return;
    setExporting('github');
    try {
      const res = await client.publishGitHubDraft(run.id);
      if (!res.success) {
        triggerHaptic('error');
        onNotify('error', res.error || 'Không thể xuất Draft Review lên GitHub.');
        return;
      }
      triggerHaptic('success');
      onNotify(
        'success',
        `Đã đẩy Draft Review lên GitHub (${res.postedComments} inline comments).`
      );
    } catch (err) {
      triggerHaptic('error');
      onNotify('error', err instanceof Error ? err.message : 'Không thể đẩy Review lên GitHub');
    } finally {
      setExporting(null);
    }
  };

  const openEditNoteSheet = (finding: Finding) => {
    triggerHaptic('light');
    setNoteDraft(finding.editedMessage ?? finding.message);
    setSheet({ kind: 'edit-note', finding });
  };

  const openFalsePositiveSheet = (finding: Finding, fromSwipeDeck = false) => {
    triggerHaptic('light');
    setFpReason('');
    setSheet({ kind: 'false-positive', finding, fromSwipeDeck });
  };

  const handleSaveSheet = async () => {
    if (!sheet || sheetSaving) return;
    setSheetSaving(true);
    try {
      if (sheet.kind === 'edit-note') {
        const trimmed = noteDraft.trim();
        const editedMessage = trimmed === sheet.finding.message.trim() ? '' : trimmed;
        await onUpdateFinding(sheet.finding.id, { editedMessage });
        triggerHaptic('success');
        onNotify(
          'success',
          editedMessage ? 'Đã cập nhật ghi chú nhận xét.' : 'Đã khôi phục nội dung gốc.'
        );
        setSheet(null);
      } else {
        const trimmedReason = fpReason.trim();
        const targetFinding = sheet.finding;
        const fromSwipe = sheet.fromSwipeDeck;
        const toastMsg = trimmedReason
          ? `Đã đánh dấu Báo giả: ${trimmedReason}`
          : 'Đã đánh dấu Báo giả.';
        setSheet(null);
        if (fromSwipe && viewMode === 'swipe') {
          commitSwipeWithAnimation(targetFinding, 'false-positive', {
            falsePositiveReason: trimmedReason || undefined,
            successToast: toastMsg
          });
        } else {
          await handleDecision(targetFinding, 'false-positive', {
            falsePositiveReason: trimmedReason || undefined,
            successToast: toastMsg
          });
        }
      }
    } catch (err) {
      triggerHaptic('error');
      onNotify('error', err instanceof Error ? err.message : 'Không thể lưu thay đổi');
    } finally {
      setSheetSaving(false);
    }
  };

  // Pointer drag handlers for active swipe card
  const handleCardPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!activeDeckFinding || flyOut || updatingId) return;
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    const target = e.target as HTMLElement | null;
    if (target?.closest('button, a, input, textarea, pre, [data-no-swipe="true"]')) {
      return;
    }
    e.currentTarget.setPointerCapture(e.pointerId);
    crossedIntentRef.current = null;
    setDrag({
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      dx: 0,
      dy: 0,
      dragging: true
    });
  };

  const handleCardPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!drag || drag.pointerId !== e.pointerId || !drag.dragging) return;
    const dx = e.clientX - drag.startX;
    const dy = e.clientY - drag.startY;
    const nextIntent = resolveSwipeIntent(dx, dy);
    if (nextIntent !== null && crossedIntentRef.current !== nextIntent) {
      triggerHaptic('selection');
    }
    crossedIntentRef.current = nextIntent;
    setDrag((prev) => (prev ? { ...prev, dx, dy } : null));
  };

  const handleCardPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!drag || drag.pointerId !== e.pointerId) return;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    const intent = resolveSwipeIntent(drag.dx, drag.dy);
    if (intent && activeDeckFinding) {
      commitSwipeWithAnimation(activeDeckFinding, intent);
    } else {
      crossedIntentRef.current = null;
      setDrag(null);
    }
  };

  const handleCardPointerCancel = (e: React.PointerEvent<HTMLDivElement>) => {
    if (drag && e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    crossedIntentRef.current = null;
    setDrag(null);
  };

  const renderCodeSliceBox = (finding: Finding) => {
    const slice = slices[finding.id];
    return (
      <div
        data-no-swipe="true"
        className="overflow-x-auto rounded-xl bg-[var(--bg-code)] p-2.5 font-mono text-[11px] text-[var(--text-primary)]"
      >
        {slice === 'loading' ? (
          <div className="flex items-center gap-2 py-2 text-[var(--text-muted)]">
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
            <span>Đang tải trích đoạn code…</span>
          </div>
        ) : slice === 'error' || !slice ? (
          <pre className="m-0 whitespace-pre-wrap py-1 text-[var(--text-muted)]">
            {finding.codeSnippet || 'Không tải được trích đoạn file.'}
          </pre>
        ) : (
          <pre className="m-0 leading-relaxed">
            {slice.lines.map((ln) => (
              <div
                key={ln.lineNumber}
                className={`flex gap-2.5 px-1 ${
                  ln.lineNumber === finding.line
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
    );
  };

  const renderMessageBlock = (finding: Finding) => {
    const hasEdited = Boolean(finding.editedMessage && finding.editedMessage.trim().length > 0);
    return (
      <div className="space-y-1.5">
        {hasEdited && (
          <div className="inline-flex items-center gap-1 rounded-full bg-violet-500/14 px-2 py-0.5 text-[10px] font-semibold text-violet-700 dark:text-violet-300">
            <Pencil className="h-2.5 w-2.5" />
            <span>Ghi chú đã chỉnh sửa</span>
          </div>
        )}
        <p className="text-xs leading-relaxed text-[var(--text-secondary)]">
          {hasEdited ? finding.editedMessage : finding.message}
        </p>
        {finding.suggestion && (
          <div className="rounded-xl bg-emerald-500/10 px-2.5 py-2 text-[11px] leading-relaxed text-emerald-800 dark:text-emerald-200">
            <span className="font-semibold">Gợi ý sửa: </span>
            {finding.suggestion}
          </div>
        )}
      </div>
    );
  };

  const filterOptions: Array<{ id: TriageFilter; label: string }> = [
    { id: 'severe', label: `Critical / High (${counts.severe})` },
    { id: 'pending', label: `Chưa duyệt (${counts.pending})` },
    { id: 'accepted', label: `Đã chọn (${counts.accepted})` },
    { id: 'duplicate', label: `Trùng DNA (${counts.duplicate})` },
    { id: 'all', label: `Tất cả (${counts.all})` }
  ];

  // Derived visual physics for Swipe Deck active card & peek card
  const isFlyingActive = Boolean(flyOut && activeDeckFinding && flyOut.findingId === activeDeckFinding.id);
  const activeDx = isFlyingActive && flyOut ? flyOut.dx : drag?.dx ?? 0;
  const activeDy = isFlyingActive && flyOut ? flyOut.dy : drag?.dy ?? 0;
  const activeRotate =
    isFlyingActive && flyOut ? flyOut.rotate : Math.max(-14, Math.min(14, activeDx * 0.045));

  let previewIntent: SwipeIntent = isFlyingActive && flyOut ? flyOut.intent : null;
  let intentStrength = isFlyingActive ? 1 : 0;
  if (!isFlyingActive && drag) {
    if (drag.dy < -16 && Math.abs(drag.dy) > Math.abs(drag.dx)) {
      previewIntent = 'false-positive';
      intentStrength = Math.min(1, Math.abs(drag.dy) / SWIPE_THRESHOLD);
    } else if (drag.dx > 16) {
      previewIntent = 'accepted';
      intentStrength = Math.min(1, drag.dx / SWIPE_THRESHOLD);
    } else if (drag.dx < -16) {
      previewIntent = 'dismissed';
      intentStrength = Math.min(1, Math.abs(drag.dx) / SWIPE_THRESHOLD);
    }
  }

  const peekScale = 0.94 + intentStrength * 0.05;
  const peekOffsetY = 14 - intentStrength * 10;

  const selectedIndex = selectedFinding
    ? listFindings.findIndex((f) => f.id === selectedFinding.id)
    : -1;

  return (
    <div className="mx-auto max-w-3xl space-y-3 px-4 py-4 md:max-w-6xl">
      {/* Top Action & Mode Strip */}
      <div className="space-y-2.5 rounded-2xl bg-[var(--bg-surface)] p-3.5 shadow-[var(--shadow-card)]">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-xs text-[var(--text-secondary)]">
            <span>
              Đã chọn xuất:{' '}
              <span className="font-mono font-bold text-[var(--text-primary)]">
                {totalAcceptedCount}
              </span>{' '}
              lỗi
            </span>
          </div>

          {/* Dual View Mode Switcher with Gliding Spring Pill */}
          <div
            role="tablist"
            aria-label="Chế độ xem Triage"
            className="inline-flex items-center gap-1 rounded-xl bg-[var(--bg-elevated)] p-1"
          >
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === 'list'}
              onClick={() => {
                triggerHaptic('selection');
                setViewMode('list');
              }}
              className={`relative inline-flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-xs font-semibold transition-colors ${
                viewMode === 'list' ? 'text-white' : 'text-[var(--text-secondary)]'
              }`}
            >
              {viewMode === 'list' && (
                <motion.span
                  layoutId="triage-mode-pill"
                  transition={SPRING_SNAPPY}
                  aria-hidden="true"
                  className="absolute inset-0 rounded-lg bg-violet-600 shadow-sm"
                />
              )}
              <span className="relative z-10 inline-flex items-center gap-1.5">
                <List className="h-3.5 w-3.5" />
                <span>Danh sách</span>
              </span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === 'swipe'}
              onClick={() => {
                triggerHaptic('selection');
                setViewMode('swipe');
              }}
              className={`relative inline-flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-xs font-semibold transition-colors ${
                viewMode === 'swipe' ? 'text-white' : 'text-[var(--text-secondary)]'
              }`}
            >
              {viewMode === 'swipe' && (
                <motion.span
                  layoutId="triage-mode-pill"
                  transition={SPRING_SNAPPY}
                  aria-hidden="true"
                  className="absolute inset-0 rounded-lg bg-violet-600 shadow-sm"
                />
              )}
              <span className="relative z-10 inline-flex items-center gap-1.5">
                <Layers className="h-3.5 w-3.5" />
                <span>Vuốt thẻ</span>
                {swipeToggleBadgeCount > 0 && (
                  <span
                    className={`rounded-full px-1.5 py-0.5 font-mono text-[10px] font-bold ${
                      viewMode === 'swipe'
                        ? 'bg-white/20 text-white'
                        : 'bg-violet-500/16 text-violet-700 dark:text-violet-300'
                    }`}
                  >
                    {swipeToggleBadgeCount}
                  </span>
                )}
              </span>
            </button>
          </div>
        </div>

        {/* Batch Triage + Export Strip */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <button
            type="button"
            disabled={pendingSevereFindings.length === 0 || batchBusy || !client}
            onClick={() => void handleBatchAcceptSevere()}
            className="inline-flex h-9 items-center gap-1.5 rounded-xl bg-emerald-500/14 px-3 text-xs font-semibold text-emerald-700 transition-colors active:scale-[0.98] disabled:opacity-45 dark:text-emerald-300"
          >
            {batchBusy ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <CheckCheck className="h-3.5 w-3.5" />
            )}
            <span>Chọn hết Critical/High ({pendingSevereFindings.length})</span>
          </button>

          <div className="flex flex-wrap items-center gap-1.5">
            {canNativeShare && (
              <button
                type="button"
                disabled={totalAcceptedCount === 0 || exporting !== null || !client}
                onClick={() => void handleShareFixPrompt()}
                className="inline-flex h-9 items-center gap-1.5 rounded-xl bg-[var(--bg-surface-2)] px-3 text-xs font-semibold text-[var(--text-primary)] active:scale-[0.98] disabled:opacity-45"
              >
                {exporting === 'share' ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Share2 className="h-3.5 w-3.5" />
                )}
                <span>Chia sẻ Prompt</span>
              </button>
            )}
            <button
              type="button"
              disabled={totalAcceptedCount === 0 || exporting !== null || !client}
              onClick={() => void handleCopyFixPrompt()}
              className="inline-flex h-9 items-center gap-1.5 rounded-xl bg-[var(--bg-surface-2)] px-3 text-xs font-semibold text-[var(--text-primary)] active:scale-[0.98] disabled:opacity-45"
            >
              {exporting === 'prompt' ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Copy className="h-3.5 w-3.5" />
              )}
              <span>Copy Prompt</span>
            </button>
            <button
              type="button"
              disabled={totalAcceptedCount === 0 || exporting !== null || !client}
              onClick={() => void handlePublishGitHub()}
              className="inline-flex h-9 items-center gap-1.5 rounded-xl bg-violet-600 px-3 text-xs font-semibold text-white active:scale-[0.98] disabled:opacity-45"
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
      </div>

      {/* Active Module Filter Chip */}
      <AnimatePresence initial={false}>
        {normalizedModuleFilter && (
          <motion.div
            initial={{ opacity: 0, y: -8, scale: 0.97 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: -8, scale: 0.97 }}
            transition={SPRING_GENTLE}
            className="flex items-center justify-between gap-2 rounded-2xl bg-violet-500/14 px-3.5 py-2 text-xs text-violet-700 dark:text-violet-300"
          >
            <div className="flex min-w-0 items-center gap-2">
              <Folder className="h-3.5 w-3.5 shrink-0" />
              <span className="truncate font-semibold">
                Đang lọc theo module: <span className="font-mono">{normalizedModuleFilter}</span>
              </span>
            </div>
            {onClearModuleFilter && (
              <motion.button
                type="button"
                whileTap={TAP_PRESS}
                onClick={() => {
                  triggerHaptic('light');
                  onClearModuleFilter();
                }}
                aria-label="Xóa bộ lọc module"
                className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-violet-500/18 text-violet-700 transition-colors dark:text-violet-200"
              >
                <X className="h-3.5 w-3.5" />
              </motion.button>
            )}
          </motion.div>
        )}
      </AnimatePresence>

      {/* Horizontal Filter Chips with Gliding Active Pill */}
      <div className="no-scrollbar flex gap-1.5 overflow-x-auto pb-1">
        {filterOptions.map((opt) => {
          const isActive = filter === opt.id;
          return (
            <motion.button
              key={opt.id}
              type="button"
              whileTap={TAP_PRESS}
              transition={SPRING_SNAPPY}
              onClick={() => {
                triggerHaptic('selection');
                setFilter(opt.id);
                setDeckCursor(0);
                setIncludeDecidedInDeck(false);
              }}
              className={`relative h-8 shrink-0 rounded-full px-3 text-xs font-semibold transition-colors ${
                isActive ? 'text-white' : 'bg-[var(--bg-surface)] text-[var(--text-secondary)]'
              }`}
            >
              {isActive && (
                <motion.span
                  layoutId="triage-filter-pill"
                  transition={SPRING_SNAPPY}
                  aria-hidden="true"
                  className="absolute inset-0 rounded-full bg-violet-600 shadow-sm"
                />
              )}
              <span className="relative z-10">{opt.label}</span>
            </motion.button>
          );
        })}
      </div>

      {/* =================================================================== */}
      {/* SWIPE DECK VIEW MODE                                                */}
      {/* =================================================================== */}
      {viewMode === 'swipe' ? (
        <motion.div
          key="triage-swipe-mode"
          initial={{ opacity: 0, x: 16 }}
          animate={{ opacity: 1, x: 0 }}
          transition={{ duration: 0.22, ease: EASE_OUT_EXPO }}
          className="mx-auto max-w-md space-y-3 pt-1"
        >
          {/* Deck Header: Progress Counter + Undo */}
          <div className="flex items-center justify-between gap-2 rounded-2xl bg-[var(--bg-surface)] px-3.5 py-2.5 shadow-[var(--shadow-card)]">
            <div className="min-w-0 flex-1 space-y-1">
              <div className="flex items-center gap-2 text-xs">
                <span className="font-mono font-bold text-[var(--text-primary)]">
                  {deckProgress.total > 0
                    ? `${deckProgress.current} / ${deckProgress.total}`
                    : '0 / 0'}
                </span>
                <span className="text-[11px] text-[var(--text-muted)]">
                  {deckItems.length > 0
                    ? deckReviewAll
                      ? 'Đang duyệt toàn bộ thẻ'
                      : `Còn ${deckItems.length} chưa duyệt`
                    : 'Hoàn tất hàng chờ'}
                </span>
              </div>
              <AnimatedProgressBar
                percent={
                  deckProgress.total > 0
                    ? Math.min(100, Math.round((deckProgress.current / deckProgress.total) * 100))
                    : 0
                }
                barClassName="bg-violet-500"
                heightClassName="h-1.5"
              />
            </div>

            <motion.button
              type="button"
              whileTap={TAP_PRESS}
              transition={SPRING_SNAPPY}
              disabled={swipeHistory.length === 0 || undoBusy || updatingId !== null || flyOut !== null}
              onClick={() => void handleUndoSwipe()}
              className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-xl bg-[var(--bg-surface-2)] px-3 text-xs font-semibold text-[var(--text-primary)] disabled:opacity-40"
            >
              {undoBusy ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Undo2 className="h-3.5 w-3.5" />
              )}
              <span>Hoàn tác</span>
            </motion.button>
          </div>

          {!activeDeckFinding ? (
            <motion.div
              initial={{ opacity: 0, scale: 0.94, y: 12 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              transition={SPRING_BOUNCY}
              className="space-y-3 rounded-3xl bg-[var(--bg-surface)] px-5 py-10 text-center shadow-[var(--shadow-card)]"
            >
              <motion.div
                initial={{ scale: 0.5, rotate: -18 }}
                animate={{ scale: 1, rotate: 0 }}
                transition={SPRING_BOUNCY}
                className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-emerald-500/15 text-emerald-600 dark:text-emerald-300"
              >
                <Sparkles className="h-6 w-6" />
              </motion.div>
              <div className="space-y-1">
                <div className="text-sm font-bold text-[var(--text-primary)]">
                  {deckProgress.total === 0
                    ? 'Không có lỗi nào trong bộ lọc này'
                    : 'Đã vuốt xong toàn bộ lỗi chưa duyệt!'}
                </div>
                <p className="text-xs text-[var(--text-muted)]">
                  {deckProgress.total === 0
                    ? 'Thử chuyển sang bộ lọc khác hoặc xóa bộ lọc module.'
                    : `Hiện có ${totalAcceptedCount} lỗi đã chọn sẵn sàng xuất Fix Prompt hoặc GitHub Draft.`}
                </p>
              </div>
              <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
                {visibleFindings.length > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      triggerHaptic('selection');
                      setIncludeDecidedInDeck(true);
                      setDeckCursor(0);
                    }}
                    className="inline-flex h-10 items-center gap-1.5 rounded-xl bg-[var(--bg-surface-2)] px-3.5 text-xs font-semibold text-[var(--text-primary)]"
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    <span>
                      {deckReviewAll
                        ? `Xem lại từ đầu (${visibleFindings.length})`
                        : `Xem lại cả ${visibleFindings.length} thẻ`}
                    </span>
                  </button>
                )}
                {swipeHistory.length > 0 && (
                  <button
                    type="button"
                    disabled={undoBusy}
                    onClick={() => void handleUndoSwipe()}
                    className="inline-flex h-10 items-center gap-1.5 rounded-xl bg-violet-600 px-3.5 text-xs font-semibold text-white"
                  >
                    <Undo2 className="h-3.5 w-3.5" />
                    <span>Hoàn tác thẻ cuối</span>
                  </button>
                )}
              </div>
            </motion.div>
          ) : (
            <>
              {/* Gesture Cue */}
              <div className="flex items-center justify-center gap-3 text-[11px] font-medium text-[var(--text-muted)]">
                <span>← Bỏ qua</span>
                <span>·</span>
                <span>↑ Báo giả</span>
                <span>·</span>
                <span>Chấp nhận →</span>
              </div>

              {/* Stacked Deck Stage */}
              <div className="relative pb-5 pt-1">
                {/* Peek Card Behind Active Card */}
                {peekDeckFinding && (
                  <div
                    aria-hidden="true"
                    className="pointer-events-none absolute inset-x-2 bottom-1 top-3 overflow-hidden rounded-3xl bg-[var(--bg-elevated)] p-4 opacity-85 shadow-[var(--shadow-card)] transition-transform duration-150"
                    style={{
                      transform: `translateY(${peekOffsetY}px) scale(${peekScale})`
                    }}
                  >
                    <div className="flex items-center gap-1.5">
                      <span
                        className={`rounded-md px-1.5 py-0.5 font-mono text-[10px] font-bold uppercase ${getSeverityBadgeClass(
                          peekDeckFinding.severity
                        )}`}
                      >
                        {peekDeckFinding.severity}
                      </span>
                      <span className="truncate rounded-md bg-[var(--bg-surface-2)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                        {peekDeckFinding.ruleId}
                      </span>
                    </div>
                    <div className="mt-2 line-clamp-2 text-sm font-semibold text-[var(--text-primary)] opacity-75">
                      {peekDeckFinding.title}
                    </div>
                  </div>
                )}

                {/* Active Draggable Top Card */}
                <div
                  key={activeDeckFinding.id}
                  onPointerDown={handleCardPointerDown}
                  onPointerMove={handleCardPointerMove}
                  onPointerUp={handleCardPointerUp}
                  onPointerCancel={handleCardPointerCancel}
                  className={`relative touch-none select-none overflow-hidden rounded-3xl bg-[var(--bg-surface)] p-4 shadow-[var(--shadow-card)] ${
                    prefersReduced
                      ? 'cursor-grab'
                      : drag?.dragging
                        ? 'cursor-grabbing transition-none'
                        : isFlyingActive
                          ? 'transition-all duration-200 ease-out'
                          : 'prism-card-promote cursor-grab transition-transform duration-300 ease-[cubic-bezier(0.22,1,0.36,1)]'
                  }`}
                  style={{
                    transform:
                      drag?.dragging || isFlyingActive || activeDx !== 0 || activeDy !== 0
                        ? `translate3d(${activeDx}px, ${activeDy}px, 0) rotate(${activeRotate}deg)`
                        : undefined,
                    opacity: isFlyingActive ? 0 : 1
                  }}
                >
                  {/* Directional Tonal Tint Overlay */}
                  {previewIntent && intentStrength > 0.05 && (
                    <div
                      aria-hidden="true"
                      className={`pointer-events-none absolute inset-0 z-10 transition-opacity ${
                        previewIntent === 'accepted'
                          ? 'bg-emerald-500/20'
                          : previewIntent === 'dismissed'
                            ? 'bg-slate-500/22'
                            : 'bg-amber-500/22'
                      }`}
                      style={{ opacity: Math.min(1, intentStrength) }}
                    />
                  )}

                  {/* Directional Stamp */}
                  {previewIntent && intentStrength > 0.15 && (
                    <div
                      aria-hidden="true"
                      className={`pointer-events-none absolute z-20 rounded-xl px-3 py-1.5 font-mono text-xs font-extrabold tracking-wider shadow-lg backdrop-blur-md ${
                        previewIntent === 'accepted'
                          ? 'left-4 top-4 bg-emerald-600 text-white'
                          : previewIntent === 'dismissed'
                            ? 'right-4 top-4 bg-slate-700 text-white'
                            : 'left-1/2 top-4 bg-amber-600 text-white'
                      }`}
                      style={{
                        opacity: Math.min(1, intentStrength * 1.15),
                        transform:
                          previewIntent === 'false-positive'
                            ? `translateX(-50%) scale(${0.88 + intentStrength * 0.16})`
                            : previewIntent === 'accepted'
                              ? `rotate(-6deg) scale(${0.88 + intentStrength * 0.16})`
                              : `rotate(6deg) scale(${0.88 + intentStrength * 0.16})`
                      }}
                    >
                      {previewIntent === 'accepted'
                        ? 'CHẤP NHẬN'
                        : previewIntent === 'dismissed'
                          ? 'BỎ QUA'
                          : 'BÁO GIẢ'}
                    </div>
                  )}

                  <div className="relative z-0 space-y-3">
                    {/* Badges */}
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span
                          className={`rounded-md px-2 py-0.5 font-mono text-[10px] font-bold uppercase ${getSeverityBadgeClass(
                            activeDeckFinding.severity
                          )}`}
                        >
                          {activeDeckFinding.severity}
                        </span>
                        <span className="rounded-md bg-[var(--bg-surface-2)] px-2 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                          {activeDeckFinding.ruleId}
                        </span>
                      </div>
                      {(() => {
                        const badge = getDecisionBadgeMeta(activeDeckFinding.decision);
                        return badge ? (
                          <span
                            className={`shrink-0 rounded-full px-2.5 py-0.5 text-[10px] font-semibold ${badge.cls}`}
                          >
                            {badge.label}
                          </span>
                        ) : null;
                      })()}
                    </div>

                    {/* Title & Message */}
                    <div className="text-[15px] font-bold leading-snug text-[var(--text-primary)]">
                      {activeDeckFinding.title}
                    </div>
                    {renderMessageBlock(activeDeckFinding)}

                    {/* File Path & Expand Code Snippet */}
                    <button
                      type="button"
                      data-no-swipe="true"
                      onClick={() => void toggleSwipeCodePreview(activeDeckFinding)}
                      className="flex w-full items-center justify-between gap-2 rounded-xl bg-[var(--bg-elevated)] px-3 py-2.5 text-left font-mono text-[11px] text-[var(--text-secondary)]"
                    >
                      <span className="flex min-w-0 items-center gap-1.5">
                        <Code2 className="h-3.5 w-3.5 shrink-0 text-violet-500" />
                        <span className="truncate">
                          {activeDeckFinding.filePath}
                          {activeDeckFinding.line ? `:${activeDeckFinding.line}` : ''}
                        </span>
                      </span>
                      <motion.span
                        animate={{ rotate: swipeCodeOpenId === activeDeckFinding.id ? 180 : 0 }}
                        transition={SPRING_SNAPPY}
                        className="flex shrink-0 items-center"
                      >
                        <ChevronDown className="h-3.5 w-3.5" />
                      </motion.span>
                    </button>

                    <MotionAccordion isOpen={swipeCodeOpenId === activeDeckFinding.id}>
                      {renderCodeSliceBox(activeDeckFinding)}
                    </MotionAccordion>

                    {/* Secondary Utility Row (Edit Note + Open in Diff) */}
                    <div data-no-swipe="true" className="flex flex-wrap items-center gap-2 pt-0.5">
                      <button
                        type="button"
                        onClick={() => openEditNoteSheet(activeDeckFinding)}
                        className="inline-flex h-9 items-center gap-1.5 rounded-xl bg-[var(--bg-surface-2)] px-3 text-xs font-semibold text-[var(--text-primary)] active:scale-[0.98]"
                      >
                        <Pencil className="h-3.5 w-3.5 text-violet-500" />
                        <span>Sửa ghi chú</span>
                      </button>

                      {onOpenInDiff && (
                        <button
                          type="button"
                          onClick={() => {
                            triggerHaptic('light');
                            onOpenInDiff(activeDeckFinding.filePath, activeDeckFinding.line);
                          }}
                          className="inline-flex h-9 items-center gap-1.5 rounded-xl bg-violet-500/14 px-3 text-xs font-semibold text-violet-700 active:scale-[0.98] dark:text-violet-300"
                        >
                          <FileDiff className="h-3.5 w-3.5" />
                          <span>Mở trong Diff</span>
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              </div>

              {/* 3 Thumb-Friendly Deck Action Buttons */}
              <div className="grid grid-cols-3 gap-2.5">
                <motion.button
                  type="button"
                  whileTap={{ scale: 0.94 }}
                  transition={SPRING_SNAPPY}
                  disabled={updatingId !== null || flyOut !== null}
                  onClick={() => commitSwipeWithAnimation(activeDeckFinding, 'dismissed')}
                  className="flex h-12 items-center justify-center gap-1.5 rounded-2xl bg-[var(--bg-surface)] text-xs font-bold text-[var(--text-secondary)] shadow-[var(--shadow-card)] disabled:opacity-45"
                >
                  <X className="h-4 w-4" />
                  <span>Bỏ qua</span>
                </motion.button>

                <motion.button
                  type="button"
                  whileTap={{ scale: 0.94 }}
                  transition={SPRING_SNAPPY}
                  disabled={updatingId !== null || flyOut !== null}
                  onClick={() => openFalsePositiveSheet(activeDeckFinding, true)}
                  className="flex h-12 items-center justify-center gap-1.5 rounded-2xl bg-amber-500/14 text-xs font-bold text-amber-700 shadow-[var(--shadow-card)] disabled:opacity-45 dark:text-amber-300"
                >
                  <Flag className="h-4 w-4" />
                  <span>Báo giả</span>
                </motion.button>

                <motion.button
                  type="button"
                  whileTap={{ scale: 0.94 }}
                  transition={SPRING_SNAPPY}
                  disabled={updatingId !== null || flyOut !== null}
                  onClick={() => commitSwipeWithAnimation(activeDeckFinding, 'accepted')}
                  className="flex h-12 items-center justify-center gap-1.5 rounded-2xl bg-emerald-600 text-xs font-bold text-white shadow-[var(--shadow-card)] disabled:opacity-45"
                >
                  <Check className="h-4 w-4" />
                  <span>Chấp nhận</span>
                </motion.button>
              </div>
            </>
          )}
        </motion.div>
      ) : listFindings.length === 0 ? (
        /* =================================================================== */
        /* EMPTY LIST STATE                                                    */
        /* =================================================================== */
        <motion.div
          initial={{ opacity: 0, scale: 0.97 }}
          animate={{ opacity: 1, scale: 1 }}
          transition={SPRING_GENTLE}
          className="rounded-2xl bg-[var(--bg-surface)]/80 px-5 py-10 text-center text-xs text-[var(--text-muted)] shadow-[var(--shadow-card)]"
        >
          Không có finding nào trong bộ lọc này.
        </motion.div>
      ) : isSplitViewport ? (
        /* =================================================================== */
        /* IPAD / TABLET 2-COLUMN SPLIT VIEW (md:)                             */
        /* =================================================================== */
        <motion.div
          key="triage-split-mode"
          initial={{ opacity: 0, x: -12 }}
          animate={{ opacity: 1, x: 0 }}
          transition={{ duration: 0.22, ease: EASE_OUT_EXPO }}
          className="md:grid md:grid-cols-[340px_1fr] md:items-start md:gap-4"
        >
          {/* Left Compact Selectable List */}
          <div className="max-h-[calc(100vh-230px)] space-y-2 overflow-y-auto pr-1">
            {listFindings.map((f, idx) => {
              const isSelected = selectedFinding?.id === f.id;
              const decisionBadge = getDecisionBadgeMeta(f.decision);
              return (
                <motion.button
                  key={f.id}
                  type="button"
                  initial={{ opacity: 0, y: 8 }}
                  animate={{ opacity: 1, y: 0 }}
                  whileTap={TAP_CARD}
                  transition={{
                    duration: 0.2,
                    delay: staggerDelay(idx, 0.025, 0.18),
                    ease: EASE_OUT_EXPO
                  }}
                  onClick={() => {
                    triggerHaptic('selection');
                    setSelectedId(f.id);
                    if (!slices[f.id]) void loadCodeSlice(f);
                  }}
                  className={`w-full rounded-2xl p-3 text-left transition-colors ${
                    isSelected
                      ? 'bg-violet-500/16 shadow-[var(--shadow-card)]'
                      : 'bg-[var(--bg-surface)] shadow-[var(--shadow-card)] hover:bg-[var(--bg-surface-2)]'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <span
                        className={`shrink-0 rounded-md px-1.5 py-0.5 font-mono text-[10px] font-bold uppercase ${getSeverityBadgeClass(
                          f.severity
                        )}`}
                      >
                        {f.severity}
                      </span>
                      {f.editedMessage && (
                        <Pencil className="h-3 w-3 shrink-0 text-violet-500" />
                      )}
                    </div>
                    {decisionBadge && (
                      <span
                        className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold ${decisionBadge.cls}`}
                      >
                        {decisionBadge.label}
                      </span>
                    )}
                  </div>
                  <div className="mt-1.5 line-clamp-2 text-xs font-semibold leading-snug text-[var(--text-primary)]">
                    {f.title}
                  </div>
                  <div className="mt-1 truncate font-mono text-[10.5px] text-[var(--text-muted)]">
                    {f.filePath}
                    {f.line ? `:${f.line}` : ''}
                  </div>
                </motion.button>
              );
            })}
            {remainingListCount > 0 && (
              <motion.button
                type="button"
                whileTap={TAP_PRESS}
                transition={SPRING_SNAPPY}
                onClick={() => {
                  triggerHaptic('light');
                  setVisibleLimit((lim) => lim + 80);
                }}
                className="w-full rounded-2xl bg-[var(--bg-surface)] py-3 text-xs font-semibold text-violet-600 shadow-[var(--shadow-card)] transition-colors hover:bg-[var(--bg-surface-2)] dark:text-violet-300"
              >
                Xem thêm (+{remainingListCount} lỗi còn lại)
              </motion.button>
            )}
          </div>

          {/* Right Full Detail & Live Code Slice Pane */}
          {selectedFinding && (
            <motion.div
              key={selectedFinding.id}
              initial={{ opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.2, ease: EASE_OUT_EXPO }}
              className="sticky top-3 space-y-4 rounded-2xl bg-[var(--bg-surface)] p-5 shadow-[var(--shadow-card)]"
            >
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span
                    className={`rounded-md px-2 py-0.5 font-mono text-[10px] font-bold uppercase ${getSeverityBadgeClass(
                      selectedFinding.severity
                    )}`}
                  >
                    {selectedFinding.severity}
                  </span>
                  <span className="rounded-md bg-[var(--bg-surface-2)] px-2 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                    {selectedFinding.ruleId}
                  </span>
                  {(() => {
                    const badge = getDecisionBadgeMeta(selectedFinding.decision);
                    return badge ? (
                      <span
                        className={`rounded-full px-2.5 py-0.5 text-[10px] font-semibold ${badge.cls}`}
                      >
                        {badge.label}
                      </span>
                    ) : null;
                  })()}
                </div>

                {/* Prev / Next Quick Stepper */}
                <div className="flex items-center gap-1.5">
                  <span className="font-mono text-[11px] text-[var(--text-muted)]">
                    {selectedIndex + 1}/{listFindings.length}
                  </span>
                  <button
                    type="button"
                    disabled={selectedIndex <= 0}
                    onClick={() => {
                      const prev = listFindings[selectedIndex - 1];
                      if (prev) {
                        triggerHaptic('selection');
                        setSelectedId(prev.id);
                      }
                    }}
                    aria-label="Lỗi trước"
                    className="flex h-8 w-8 items-center justify-center rounded-lg bg-[var(--bg-surface-2)] text-[var(--text-secondary)] disabled:opacity-35"
                  >
                    <ChevronLeft className="h-4 w-4" />
                  </button>
                  <button
                    type="button"
                    disabled={selectedIndex < 0 || selectedIndex >= listFindings.length - 1}
                    onClick={() => {
                      const next = listFindings[selectedIndex + 1];
                      if (next) {
                        triggerHaptic('selection');
                        setSelectedId(next.id);
                      }
                    }}
                    aria-label="Lỗi tiếp theo"
                    className="flex h-8 w-8 items-center justify-center rounded-lg bg-[var(--bg-surface-2)] text-[var(--text-secondary)] disabled:opacity-35"
                  >
                    <ChevronRight className="h-4 w-4" />
                  </button>
                </div>
              </div>

              <div className="space-y-2">
                <h3 className="text-base font-bold leading-snug text-[var(--text-primary)]">
                  {selectedFinding.title}
                </h3>
                {renderMessageBlock(selectedFinding)}
              </div>

              {/* File Location Bar + Open in Diff */}
              <div className="space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-[var(--bg-elevated)] px-3 py-2">
                  <span className="flex min-w-0 items-center gap-1.5 font-mono text-[11px] text-[var(--text-secondary)]">
                    <Code2 className="h-3.5 w-3.5 shrink-0 text-violet-500" />
                    <span className="truncate">
                      {selectedFinding.filePath}
                      {selectedFinding.line ? `:${selectedFinding.line}` : ''}
                    </span>
                  </span>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => openEditNoteSheet(selectedFinding)}
                      className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-[var(--bg-surface-2)] px-2.5 text-xs font-semibold text-[var(--text-primary)]"
                    >
                      <Pencil className="h-3.5 w-3.5 text-violet-500" />
                      <span>Sửa ghi chú</span>
                    </button>
                    {onOpenInDiff && (
                      <button
                        type="button"
                        onClick={() => {
                          triggerHaptic('light');
                          onOpenInDiff(selectedFinding.filePath, selectedFinding.line);
                        }}
                        className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-violet-500/16 px-2.5 text-xs font-semibold text-violet-700 dark:text-violet-300"
                      >
                        <FileDiff className="h-3.5 w-3.5" />
                        <span>Mở trong Diff</span>
                      </button>
                    )}
                  </div>
                </div>

                {renderCodeSliceBox(selectedFinding)}
              </div>

              {/* Triage Action Buttons */}
              <div className="grid grid-cols-3 gap-2.5 pt-1">
                <button
                  type="button"
                  disabled={updatingId === selectedFinding.id}
                  onClick={() => void handleDecision(selectedFinding, 'accepted')}
                  className={`flex h-11 items-center justify-center gap-1.5 rounded-xl text-xs font-semibold transition-colors active:scale-[0.98] ${
                    selectedFinding.decision === 'accepted'
                      ? 'bg-emerald-600 text-white'
                      : 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                  }`}
                >
                  <Check className="h-3.5 w-3.5" />
                  <span>Chấp nhận</span>
                </button>

                <button
                  type="button"
                  disabled={updatingId === selectedFinding.id}
                  onClick={() => void handleDecision(selectedFinding, 'dismissed')}
                  className={`flex h-11 items-center justify-center gap-1.5 rounded-xl text-xs font-semibold transition-colors active:scale-[0.98] ${
                    selectedFinding.decision === 'dismissed'
                      ? 'bg-slate-600 text-white'
                      : 'bg-[var(--bg-surface-2)] text-[var(--text-secondary)]'
                  }`}
                >
                  <X className="h-3.5 w-3.5" />
                  <span>Bỏ qua</span>
                </button>

                <button
                  type="button"
                  disabled={updatingId === selectedFinding.id}
                  onClick={() => openFalsePositiveSheet(selectedFinding, false)}
                  className={`flex h-11 items-center justify-center gap-1.5 rounded-xl text-xs font-semibold transition-colors active:scale-[0.98] ${
                    selectedFinding.decision === 'false-positive'
                      ? 'bg-amber-600 text-white'
                      : 'bg-amber-500/12 text-amber-700 dark:text-amber-300'
                  }`}
                >
                  <Flag className="h-3.5 w-3.5" />
                  <span>Báo giả</span>
                </button>
              </div>
            </motion.div>
          )}
        </motion.div>
      ) : (
        /* =================================================================== */
        /* MOBILE SINGLE-COLUMN EXPANDABLE LIST (< md)                         */
        /* =================================================================== */
        <motion.div
          key="triage-mobile-list"
          initial={{ opacity: 0, x: -16 }}
          animate={{ opacity: 1, x: 0 }}
          transition={{ duration: 0.22, ease: EASE_OUT_EXPO }}
          className="space-y-3"
        >
          {listFindings.map((f, idx) => {
            const isExpanded = expandedId === f.id;
            const isBusy = updatingId === f.id;
            const decisionBadge = getDecisionBadgeMeta(f.decision);

            return (
              <motion.div
                key={f.id}
                initial={{ opacity: 0, y: 10 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{
                  duration: 0.22,
                  delay: staggerDelay(idx, 0.028, 0.2),
                  ease: EASE_OUT_EXPO
                }}
                className="overflow-hidden rounded-2xl bg-[var(--bg-surface)] shadow-[var(--shadow-card)]"
              >
                <div className="space-y-2.5 p-3.5">
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span
                        className={`rounded-md px-1.5 py-0.5 font-mono text-[10px] font-bold uppercase ${getSeverityBadgeClass(
                          f.severity
                        )}`}
                      >
                        {f.severity}
                      </span>
                      <span className="rounded-md bg-[var(--bg-surface-2)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                        {f.ruleId}
                      </span>
                    </div>
                    {decisionBadge && (
                      <motion.span
                        key={`${f.id}-${f.decision}`}
                        initial={{ scale: 0.78, opacity: 0 }}
                        animate={{ scale: 1, opacity: 1 }}
                        transition={SPRING_BOUNCY}
                        className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold ${decisionBadge.cls}`}
                      >
                        {decisionBadge.label}
                      </motion.span>
                    )}
                  </div>

                  <div className="text-sm font-semibold leading-snug text-[var(--text-primary)]">
                    {f.title}
                  </div>
                  {renderMessageBlock(f)}

                  <button
                    type="button"
                    onClick={() => void toggleMobileCodePreview(f)}
                    className="flex w-full items-center justify-between gap-2 rounded-xl bg-[var(--bg-elevated)] px-2.5 py-2 text-left font-mono text-[11px] text-[var(--text-secondary)]"
                  >
                    <span className="flex min-w-0 items-center gap-1.5">
                      <Code2 className="h-3.5 w-3.5 shrink-0 text-violet-500" />
                      <span className="truncate">
                        {f.filePath}
                        {f.line ? `:${f.line}` : ''}
                      </span>
                    </span>
                    <motion.span
                      animate={{ rotate: isExpanded ? 180 : 0 }}
                      transition={SPRING_SNAPPY}
                      className="flex shrink-0 items-center"
                    >
                      <ChevronDown className="h-3.5 w-3.5" />
                    </motion.span>
                  </button>

                  <MotionAccordion isOpen={isExpanded}>
                    {renderCodeSliceBox(f)}
                  </MotionAccordion>

                  {/* Quick Secondary Row: Edit Note & Open in Diff */}
                  <div className="flex flex-wrap items-center gap-2">
                    <motion.button
                      type="button"
                      whileTap={TAP_PRESS}
                      transition={SPRING_SNAPPY}
                      onClick={() => openEditNoteSheet(f)}
                      className="inline-flex h-8 items-center gap-1.5 rounded-xl bg-[var(--bg-surface-2)] px-2.5 text-[11px] font-semibold text-[var(--text-primary)]"
                    >
                      <Pencil className="h-3 w-3 text-violet-500" />
                      <span>Sửa ghi chú</span>
                    </motion.button>

                    {onOpenInDiff && (
                      <motion.button
                        type="button"
                        whileTap={TAP_PRESS}
                        transition={SPRING_SNAPPY}
                        onClick={() => {
                          triggerHaptic('light');
                          onOpenInDiff(f.filePath, f.line);
                        }}
                        className="inline-flex h-8 items-center gap-1.5 rounded-xl bg-violet-500/14 px-2.5 text-[11px] font-semibold text-violet-700 dark:text-violet-300"
                      >
                        <FileDiff className="h-3 w-3" />
                        <span>Mở trong Diff</span>
                      </motion.button>
                    )}
                  </div>

                  {/* 44px Thumb-Friendly Triage Buttons */}
                  <div className="grid grid-cols-3 gap-2 pt-0.5">
                    <motion.button
                      type="button"
                      whileTap={TAP_PRESS}
                      transition={SPRING_SNAPPY}
                      disabled={isBusy}
                      onClick={() => void handleDecision(f, 'accepted')}
                      className={`flex h-11 items-center justify-center gap-1 rounded-xl text-xs font-semibold transition-colors ${
                        f.decision === 'accepted'
                          ? 'bg-emerald-600 text-white'
                          : 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                      }`}
                    >
                      <Check className="h-3.5 w-3.5" />
                      <span>Chấp nhận</span>
                    </motion.button>

                    <motion.button
                      type="button"
                      whileTap={TAP_PRESS}
                      transition={SPRING_SNAPPY}
                      disabled={isBusy}
                      onClick={() => void handleDecision(f, 'dismissed')}
                      className={`flex h-11 items-center justify-center gap-1 rounded-xl text-xs font-semibold transition-colors ${
                        f.decision === 'dismissed'
                          ? 'bg-slate-600 text-white'
                          : 'bg-[var(--bg-surface-2)] text-[var(--text-secondary)]'
                      }`}
                    >
                      <X className="h-3.5 w-3.5" />
                      <span>Bỏ qua</span>
                    </motion.button>

                    <motion.button
                      type="button"
                      whileTap={TAP_PRESS}
                      transition={SPRING_SNAPPY}
                      disabled={isBusy}
                      onClick={() => openFalsePositiveSheet(f, false)}
                      className={`flex h-11 items-center justify-center gap-1 rounded-xl text-xs font-semibold transition-colors ${
                        f.decision === 'false-positive'
                          ? 'bg-amber-600 text-white'
                          : 'bg-amber-500/12 text-amber-700 dark:text-amber-300'
                      }`}
                    >
                      <Flag className="h-3.5 w-3.5" />
                      <span>Báo giả</span>
                    </motion.button>
                  </div>
                </div>
              </motion.div>
            );
          })}
          {remainingListCount > 0 && (
            <motion.button
              type="button"
              whileTap={TAP_PRESS}
              transition={SPRING_SNAPPY}
              onClick={() => {
                triggerHaptic('light');
                setVisibleLimit((lim) => lim + 80);
              }}
              className="w-full rounded-2xl bg-[var(--bg-surface)] py-3.5 text-xs font-semibold text-violet-600 shadow-[var(--shadow-card)] transition-colors hover:bg-[var(--bg-surface-2)] dark:text-violet-300"
            >
              Xem thêm (+{remainingListCount} lỗi còn lại)
            </motion.button>
          )}
        </motion.div>
      )}

      {/* =================================================================== */}
      {/* EDIT COMMENT / FALSE-POSITIVE REASON BOTTOM SHEET (SPRING)          */}
      {/* =================================================================== */}
      <MotionBottomSheet
        isOpen={Boolean(sheet)}
        onClose={() => {
          if (!sheetSaving) setSheet(null);
        }}
        disableDismiss={sheetSaving}
        ariaLabel={
          sheet?.kind === 'edit-note'
            ? 'Sửa ghi chú nhận xét'
            : 'Đánh dấu Báo giả (False Positive)'
        }
        grabberClassName="bg-[var(--bg-surface-2)]"
        panelClassName="max-w-lg rounded-t-3xl bg-[var(--bg-surface)] pb-[calc(max(18px,env(safe-area-inset-bottom,0px))+10px)] shadow-2xl md:rounded-3xl md:pb-5"
        header={
          sheet ? (
            <div className="flex items-start justify-between gap-3 px-5 pt-4">
              <div className="min-w-0 space-y-1">
                <div className="flex items-center gap-2 text-sm font-bold text-[var(--text-primary)]">
                  {sheet.kind === 'edit-note' ? (
                    <>
                      <Pencil className="h-4 w-4 text-violet-500" />
                      <span>Sửa ghi chú nhận xét</span>
                    </>
                  ) : (
                    <>
                      <Flag className="h-4 w-4 text-amber-500" />
                      <span>Đánh dấu Báo giả (False Positive)</span>
                    </>
                  )}
                </div>
                <p className="truncate font-mono text-[11px] text-[var(--text-muted)]">
                  {sheet.finding.filePath}
                  {sheet.finding.line ? `:${sheet.finding.line}` : ''} · {sheet.finding.ruleId}
                </p>
              </div>
              <motion.button
                type="button"
                whileTap={TAP_PRESS}
                disabled={sheetSaving}
                onClick={() => setSheet(null)}
                aria-label="Đóng"
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[var(--bg-surface-2)] text-[var(--text-secondary)]"
              >
                <X className="h-4 w-4" />
              </motion.button>
            </div>
          ) : null
        }
      >
        {sheet && (
          <div className="space-y-4 px-5 pt-3">
            {sheet.kind === 'edit-note' ? (
              <div className="space-y-2.5">
                <textarea
                  rows={5}
                  value={noteDraft}
                  onChange={(e) => setNoteDraft(e.target.value)}
                  placeholder="Nhập nội dung nhận xét sẽ xuất lên GitHub hoặc Fix Prompt…"
                  className="w-full resize-none rounded-2xl bg-[var(--bg-elevated)] p-3 text-[16px] leading-relaxed text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"
                />
                {sheet.finding.editedMessage && (
                  <button
                    type="button"
                    onClick={() => {
                      triggerHaptic('light');
                      setNoteDraft(sheet.finding.message);
                    }}
                    className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-violet-600 dark:text-violet-300"
                  >
                    <RotateCcw className="h-3 w-3" />
                    <span>Khôi phục nội dung gốc</span>
                  </button>
                )}
              </div>
            ) : (
              <div className="space-y-3">
                <div className="text-xs leading-relaxed text-[var(--text-secondary)]">
                  Chọn nhanh lý do (không bắt buộc) để hệ thống ghi nhớ và giảm báo nhầm ở các lần
                  quét sau:
                </div>

                {/* Quick Reason Chips */}
                <div className="flex flex-wrap gap-1.5">
                  {QUICK_FALSE_POSITIVE_REASONS.map((reason) => {
                    const active = fpReason === reason;
                    return (
                      <motion.button
                        key={reason}
                        type="button"
                        whileTap={TAP_PRESS}
                        transition={SPRING_SNAPPY}
                        onClick={() => {
                          triggerHaptic('selection');
                          setFpReason(active ? '' : reason);
                        }}
                        className={`rounded-full px-3 py-1.5 text-xs font-semibold transition-colors ${
                          active
                            ? 'bg-amber-600 text-white'
                            : 'bg-[var(--bg-elevated)] text-[var(--text-secondary)]'
                        }`}
                      >
                        {reason}
                      </motion.button>
                    );
                  })}
                </div>

                <input
                  type="text"
                  value={fpReason}
                  onChange={(e) => setFpReason(e.target.value)}
                  placeholder="Hoặc nhập lý do cụ thể (không bắt buộc)…"
                  className="h-11 w-full rounded-2xl bg-[var(--bg-elevated)] px-3.5 text-[16px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"
                />
              </div>
            )}

            <div className="flex items-center justify-end gap-2 pt-1">
              <motion.button
                type="button"
                whileTap={TAP_PRESS}
                transition={SPRING_SNAPPY}
                disabled={sheetSaving}
                onClick={() => setSheet(null)}
                className="h-11 rounded-xl bg-[var(--bg-surface-2)] px-4 text-xs font-semibold text-[var(--text-secondary)]"
              >
                Hủy
              </motion.button>
              <motion.button
                type="button"
                whileTap={TAP_PRESS}
                transition={SPRING_SNAPPY}
                disabled={sheetSaving}
                onClick={() => void handleSaveSheet()}
                className={`inline-flex h-11 items-center gap-1.5 rounded-xl px-4 text-xs font-semibold text-white disabled:opacity-50 ${
                  sheet.kind === 'edit-note' ? 'bg-violet-600' : 'bg-amber-600'
                }`}
              >
                {sheetSaving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                <span>{sheet.kind === 'edit-note' ? 'Lưu ghi chú' : 'Xác nhận Báo giả'}</span>
              </motion.button>
            </div>
          </div>
        )}
      </MotionBottomSheet>

      {/* Manual Copy Fallback Sheet when Clipboard API & execCommand are blocked (HTTP LAN) */}
      <MotionBottomSheet
        isOpen={Boolean(copyFallbackPrompt)}
        onClose={() => setCopyFallbackPrompt(null)}
        ariaLabel="Sao chép Fix Prompt thủ công"
        grabberClassName="bg-[var(--bg-surface-2)]"
        panelClassName="max-w-lg rounded-t-3xl bg-[var(--bg-surface)] pb-[calc(max(18px,env(safe-area-inset-bottom,0px))+10px)] shadow-2xl md:rounded-3xl md:pb-5"
        header={
          copyFallbackPrompt ? (
            <div className="flex items-start justify-between gap-3 px-5 pt-4">
              <div className="min-w-0 space-y-1">
                <div className="flex items-center gap-2 text-sm font-bold text-[var(--text-primary)]">
                  <Copy className="h-4 w-4 text-violet-500" />
                  <span>Sao chép Fix Prompt ({copyFallbackPrompt.findingCount} lỗi)</span>
                </div>
                <p className="text-[11px] text-[var(--text-muted)]">
                  Kết nối HTTP LAN hạn chế tự động copy. Bấm Chọn tất cả rồi Copy.
                </p>
              </div>
              <motion.button
                type="button"
                whileTap={TAP_PRESS}
                onClick={() => setCopyFallbackPrompt(null)}
                aria-label="Đóng"
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[var(--bg-surface-2)] text-[var(--text-secondary)]"
              >
                <X className="h-4 w-4" />
              </motion.button>
            </div>
          ) : null
        }
      >
        {copyFallbackPrompt && (
          <div className="space-y-3 px-5 pt-3">
            <textarea
              ref={fallbackCopyTextareaRef}
              readOnly
              rows={8}
              value={copyFallbackPrompt.markdown}
              onFocus={(e) => e.currentTarget.select()}
              className="w-full resize-none rounded-2xl bg-[var(--bg-elevated)] p-3 font-mono text-[16px] leading-relaxed text-[var(--text-primary)] focus:outline-none"
            />
            <div className="flex items-center justify-end gap-2">
              <motion.button
                type="button"
                whileTap={TAP_PRESS}
                onClick={() => setCopyFallbackPrompt(null)}
                className="h-11 rounded-xl bg-[var(--bg-surface-2)] px-4 text-xs font-semibold text-[var(--text-secondary)]"
              >
                Đóng
              </motion.button>
              <motion.button
                type="button"
                whileTap={TAP_PRESS}
                onClick={() => {
                  const el = fallbackCopyTextareaRef.current;
                  if (el) {
                    el.focus();
                    el.select();
                    el.setSelectionRange(0, el.value.length);
                    try {
                      if (document.execCommand('copy')) {
                        triggerHaptic('success');
                        onNotify(
                          'success',
                          `Đã copy Fix Prompt (${copyFallbackPrompt.findingCount} lỗi đã chọn).`
                        );
                        setCopyFallbackPrompt(null);
                        return;
                      }
                    } catch {
                      // user can tap OS Copy on the selected text
                    }
                  }
                  onNotify('info', 'Đã chọn toàn bộ nội dung — hãy chạm Sao chép (Copy).');
                }}
                className="inline-flex h-11 items-center gap-1.5 rounded-xl bg-violet-600 px-4 text-xs font-semibold text-white"
              >
                <Copy className="h-3.5 w-3.5" />
                <span>Chọn tất cả &amp; Copy</span>
              </motion.button>
            </div>
          </div>
        )}
      </MotionBottomSheet>
    </div>
  );
};
