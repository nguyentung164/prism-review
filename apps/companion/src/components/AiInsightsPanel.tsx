import React, { useEffect, useMemo, useRef, useState } from 'react';
import { motion } from 'motion/react';
import {
  Activity,
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  Copy,
  Layers,
  Loader2,
  Lock,
  Play,
  RefreshCw,
  Scale,
  ShieldAlert,
  Sparkles,
  XCircle
} from 'lucide-react';
import type {
  AiSlopRadarReport,
  AiSlopSignalKind,
  CompanionPermissionMode,
  CrossExamReport,
  CrossExamStatus,
  CrossExamVerdict,
  DetectedTechStack,
  DuplicateMatch,
  Finding,
  FullStackContractBridge,
  FullStackMonorepoReport,
  ReviewRun
} from '@prism/shared';
import type { CompanionApiClient } from '../api/companionClient';
import {
  AnimatedNumber,
  AnimatedProgressBar,
  EASE_OUT_EXPO,
  MotionAccordion,
  SPRING_SNAPPY,
  ShimmerBox,
  TAP_PRESS,
  staggerDelay
} from './motion/PrismMotion';
import { triggerHaptic } from '../utils/haptics';

export interface AiInsightsPanelProps {
  run: ReviewRun;
  client: CompanionApiClient | null;
  permissionMode?: CompanionPermissionMode;
  onRunUpdated?: (run: ReviewRun) => void;
  onNotify: (kind: 'success' | 'error' | 'info', text: string) => void;
}

const SLOP_KIND_LABEL: Record<AiSlopSignalKind, string> = {
  'high-churn-rewrite': 'Sửa đi sửa lại nhiều lần',
  'unused-abstraction': 'Trừu tượng thừa (1 nơi dùng)',
  'silent-catch-swallow': 'Nuốt lỗi trong catch',
  'ai-verbose-comment': 'Comment AI rườm rà',
  'deleted-test-assertion': 'Xoá assertion kiểm thử',
  'duplicate-boilerplate': 'Boilerplate lặp lại',
  'untyped-escape-hatch': 'Thoát kiểu any / @ts-ignore'
};

const DUPLICATE_MATCH_LABEL: Record<DuplicateMatch['matchType'], string> = {
  'exact-name': 'Trùng tên',
  'value-overlap': 'Trùng giá trị',
  structural: 'Trùng cấu trúc',
  semantic: 'Trùng ngữ nghĩa'
};

const PROVIDER_LABEL: Record<
  CrossExamVerdict['prosecutorProvider'] | CrossExamVerdict['defenseProvider'],
  string
> = {
  'claude-cli': 'Claude',
  'codex-cli': 'Codex',
  'ast-100': 'AST',
  'custom-rule': 'Rule dự án',
  'repo-dna': 'Repo DNA',
  human: 'Reviewer',
  deterministic: 'Heuristic'
};

const STACK_LABEL: Record<DetectedTechStack, string> = {
  angular: 'Angular',
  react: 'React',
  nextjs: 'Next.js',
  nestjs: 'NestJS',
  express: 'Express',
  typescript: 'TypeScript'
};

const BRIDGE_STATUS_META: Record<
  Exclude<FullStackContractBridge['status'], 'matched'>,
  { label: string; cls: string }
> = {
  'missing-backend': {
    label: 'Thiếu BE Endpoint',
    cls: 'bg-rose-500/16 text-rose-700 dark:text-rose-300'
  },
  'dto-drift': {
    label: 'Lệch DTO / Field',
    cls: 'bg-amber-500/16 text-amber-700 dark:text-amber-300'
  },
  'method-mismatch': {
    label: 'Sai HTTP Method',
    cls: 'bg-rose-500/16 text-rose-700 dark:text-rose-300'
  }
};

function getConfidenceMeta(confidence: number): {
  textCls: string;
  barCls: string;
  label: string;
} {
  if (confidence >= 0.75) {
    return {
      textCls: 'text-emerald-700 dark:text-emerald-300',
      barCls: 'bg-emerald-500',
      label: 'Khả năng cao là lỗi thật'
    };
  }
  if (confidence >= 0.4) {
    return {
      textCls: 'text-amber-700 dark:text-amber-300',
      barCls: 'bg-amber-500',
      label: 'Chưa rõ, cần xem thêm'
    };
  }
  return {
    textCls: 'text-rose-700 dark:text-rose-300',
    barCls: 'bg-rose-500',
    label: 'Rất có thể báo sai'
  };
}

function getSlopScoreTone(score: number): {
  pillCls: string;
  barCls: string;
  verdictFallback: string;
} {
  if (score >= 55) {
    return {
      pillCls: 'bg-rose-500/16 text-rose-700 dark:text-rose-300',
      barCls: 'bg-rose-500',
      verdictFallback: 'Cảnh báo AI Slop cao'
    };
  }
  if (score >= 25) {
    return {
      pillCls: 'bg-amber-500/16 text-amber-700 dark:text-amber-300',
      barCls: 'bg-amber-500',
      verdictFallback: 'Pha trộn code AI'
    };
  }
  return {
    pillCls: 'bg-emerald-500/16 text-emerald-700 dark:text-emerald-300',
    barCls: 'bg-emerald-500',
    verdictFallback: 'Code sạch (Human-like)'
  };
}

function getSlopVerdictLabel(verdict: AiSlopRadarReport['verdict']): string {
  if (verdict === 'high-ai-slop') return 'Cảnh báo AI Slop cao';
  if (verdict === 'mixed-ai') return 'Pha trộn AI — cần rà kỹ';
  return 'Code sạch — ít dấu hiệu Slop';
}

function getCrossExamStatusMeta(status: CrossExamStatus): {
  label: string;
  cls: string;
  icon: React.ReactNode;
} {
  if (status === 'verified-consensus') {
    return {
      label: 'Đồng thuận',
      cls: 'bg-emerald-500/16 text-emerald-700 dark:text-emerald-300',
      icon: <CheckCircle2 className="h-3 w-3 shrink-0" />
    };
  }
  if (status === 'refuted') {
    return {
      label: 'Bác bỏ',
      cls: 'bg-rose-500/16 text-rose-700 dark:text-rose-300',
      icon: <XCircle className="h-3 w-3 shrink-0" />
    };
  }
  if (status === 'disputed') {
    return {
      label: 'Tranh luận',
      cls: 'bg-amber-500/16 text-amber-700 dark:text-amber-300',
      icon: <ShieldAlert className="h-3 w-3 shrink-0" />
    };
  }
  return {
    label: 'Đơn mô hình',
    cls: 'bg-slate-500/16 text-slate-700 dark:text-slate-300',
    icon: <Sparkles className="h-3 w-3 shrink-0" />
  };
}

function getRecommendedActionLabel(action: CrossExamVerdict['recommendedAction']): {
  label: string;
  cls: string;
} {
  if (action === 'keep') {
    return {
      label: 'Giữ lại',
      cls: 'bg-emerald-500/14 text-emerald-700 dark:text-emerald-300'
    };
  }
  if (action === 'dismiss') {
    return {
      label: 'Nên bỏ qua',
      cls: 'bg-rose-500/14 text-rose-700 dark:text-rose-300'
    };
  }
  return {
    label: 'Cần người duyệt',
    cls: 'bg-amber-500/14 text-amber-700 dark:text-amber-300'
  };
}

export const AiInsightsPanel: React.FC<AiInsightsPanelProps> = ({
  run,
  client,
  permissionMode = 'full',
  onRunUpdated,
  onNotify
}) => {
  const isTriageOnly = permissionMode === 'triage-only';
  const [slopRadar, setSlopRadar] = useState<AiSlopRadarReport | null>(run.slopRadar ?? null);
  const [crossExam, setCrossExam] = useState<CrossExamReport | null>(run.crossExamReport ?? null);
  const [fullStack, setFullStack] = useState<FullStackMonorepoReport | null>(
    run.fullstackReport ?? null
  );
  const [loading, setLoading] = useState<boolean>(false);
  const [runningCrossExam, setRunningCrossExam] = useState<boolean>(false);

  const [openSlop, setOpenSlop] = useState<boolean>(true);
  const [openCrossExam, setOpenCrossExam] = useState<boolean>(true);
  const [openFullStack, setOpenFullStack] = useState<boolean>(true);
  const [showAllSignals, setShowAllSignals] = useState<boolean>(false);
  const [showAllDuplicates, setShowAllDuplicates] = useState<boolean>(false);
  const [showAllVerdicts, setShowAllVerdicts] = useState<boolean>(false);
  const [expandedVerdictIds, setExpandedVerdictIds] = useState<Record<string, boolean>>({});

  const mountedRef = useRef(true);
  const latestRunIdRef = useRef(run.id);
  latestRunIdRef.current = run.id;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Keep synced when parent refreshes `run` (e.g. after cross-exam or SSE update)
  useEffect(() => {
    if (run.slopRadar) setSlopRadar(run.slopRadar);
    if (run.crossExamReport) setCrossExam(run.crossExamReport);
    if (run.fullstackReport) setFullStack(run.fullstackReport);
  }, [run.slopRadar, run.crossExamReport, run.fullstackReport]);

  // Lazy-load all 3 AI insights endpoints whenever run.id or client changes
  useEffect(() => {
    let cancelled = false;

    setSlopRadar(run.slopRadar ?? null);
    setCrossExam(run.crossExamReport ?? null);
    setFullStack(run.fullstackReport ?? null);
    setShowAllSignals(false);
    setShowAllDuplicates(false);
    setShowAllVerdicts(false);
    setExpandedVerdictIds({});

    if (!client) {
      setLoading(false);
      return;
    }

    setLoading(true);
    void Promise.allSettled([
      client.getSlopRadar(run.id),
      client.getCrossExam(run.id),
      client.getFullStack(run.id)
    ]).then(([slopRes, crossRes, fsRes]) => {
      if (cancelled) return;
      if (slopRes.status === 'fulfilled' && slopRes.value) {
        setSlopRadar(slopRes.value);
      }
      if (crossRes.status === 'fulfilled' && crossRes.value) {
        setCrossExam(crossRes.value.report ?? null);
      }
      if (fsRes.status === 'fulfilled' && fsRes.value) {
        setFullStack(fsRes.value);
      }
      setLoading(false);
    });

    return () => {
      cancelled = true;
    };
  }, [run.id, client]);

  const findingById = useMemo(() => {
    const map = new Map<string, Finding>();
    for (const f of run.findings) {
      map.set(f.id, f);
    }
    return map;
  }, [run.findings]);

  const sortedSlopSignals = useMemo(() => {
    if (!slopRadar?.signals) return [];
    const sevWeight = { high: 0, medium: 1, low: 2 };
    return [...slopRadar.signals].sort((a, b) => {
      if (sevWeight[a.severity] !== sevWeight[b.severity]) {
        return sevWeight[a.severity] - sevWeight[b.severity];
      }
      return b.scoreImpact - a.scoreImpact;
    });
  }, [slopRadar]);

  const driftBridges = useMemo(
    () => (fullStack?.bridges ?? []).filter((b) => b.status !== 'matched'),
    [fullStack]
  );

  const showFullStackAlerts = Boolean(
    fullStack && (fullStack.contractDriftCount > 0 || driftBridges.length > 0)
  );

  const handleRunCrossExam = async () => {
    if (!client || runningCrossExam || isTriageOnly) return;
    const targetRunId = run.id;
    triggerHaptic('medium');
    setRunningCrossExam(true);
    try {
      const res = await client.runCrossExam(targetRunId);
      if (mountedRef.current && latestRunIdRef.current === targetRunId) {
        setCrossExam(res.report);
        setOpenCrossExam(true);
      }
      triggerHaptic('success');
      onRunUpdated?.(res.run);
      onNotify(
        'success',
        `Đối chất AI hoàn tất: ${res.report.summary.consensus} đồng thuận, ${res.report.summary.refuted} bác bỏ.`
      );
    } catch (err) {
      triggerHaptic('error');
      onNotify(
        'error',
        err instanceof Error ? err.message : 'Không thể chạy đối chất AI lúc này.'
      );
    } finally {
      if (mountedRef.current) {
        setRunningCrossExam(false);
      }
    }
  };

  const slopScore = slopRadar ? Math.round(slopRadar.overallSlopScore) : null;
  const slopTone = slopScore !== null ? getSlopScoreTone(slopScore) : null;
  const visibleSignals = showAllSignals ? sortedSlopSignals : sortedSlopSignals.slice(0, 4);
  const allDuplicates = run.duplicates ?? [];
  const topDuplicates = showAllDuplicates ? allDuplicates : allDuplicates.slice(0, 4);

  const slopStatChips = slopRadar
    ? [
        { label: 'Nuốt catch', value: slopRadar.stats.silentCatches },
        { label: 'Comment AI dài', value: slopRadar.stats.verboseAiComments },
        { label: 'Xoá test', value: slopRadar.stats.deletedTests },
        { label: 'Trừu tượng thừa', value: slopRadar.stats.singleUseAbstractions },
        { label: 'File sửa nhiều', value: slopRadar.stats.highChurnFiles }
      ].filter((c) => c.value > 0)
    : [];

  const verdicts = crossExam?.verdicts ?? [];
  const visibleVerdicts = showAllVerdicts ? verdicts : verdicts.slice(0, 5);

  return (
    <div className="space-y-3">
      {/* Section Header */}
      <div className="flex items-center justify-between px-0.5">
        <div className="flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-[var(--text-muted)]">
          <Sparkles className="h-3.5 w-3.5 text-violet-500" />
          <span>Phân tích AI chuyên sâu</span>
        </div>
        {loading && (
          <span className="inline-flex items-center gap-1 text-[10.5px] text-[var(--text-muted)]">
            <Loader2 className="h-3 w-3 animate-spin text-violet-500" />
            <span>Đang tải…</span>
          </span>
        )}
      </div>

      {/* 1. AI Slop Radar Card */}
      <div className="overflow-hidden rounded-2xl bg-[var(--bg-surface)] shadow-[var(--shadow-card)]">
        <button
          type="button"
          onClick={() => {
            triggerHaptic('selection');
            setOpenSlop((v) => !v);
          }}
          className="flex w-full items-center justify-between gap-2.5 bg-[var(--bg-elevated)]/65 px-4 py-3 text-left"
        >
          <div className="flex min-w-0 items-center gap-2">
            <Activity className="h-4 w-4 shrink-0 text-violet-500" />
            <span className="truncate text-xs font-bold text-[var(--text-primary)]">
              AI Slop Radar
            </span>
            {slopScore !== null && slopTone && (
              <span
                className={`shrink-0 rounded-full px-2 py-0.5 font-mono text-[10.5px] font-bold ${slopTone.pillCls}`}
              >
                <AnimatedNumber value={slopScore} format={(n) => `${Math.round(n)}/100`} />
              </span>
            )}
          </div>
          <motion.span
            animate={{ rotate: openSlop ? 180 : 0 }}
            transition={SPRING_SNAPPY}
            className="flex shrink-0 items-center justify-center text-[var(--text-muted)]"
          >
            <ChevronDown className="h-4 w-4" />
          </motion.span>
        </button>

        <MotionAccordion isOpen={openSlop}>
          <div className="space-y-3 p-4">
            {loading && !slopRadar ? (
              <div className="space-y-2">
                <ShimmerBox className="h-3.5 w-2/3 rounded-lg" />
                <ShimmerBox className="h-12 w-full" />
              </div>
            ) : !slopRadar && topDuplicates.length === 0 ? (
              <p className="text-xs text-[var(--text-muted)]">
                Chưa có dữ liệu AI Slop Radar cho phiên review này.
              </p>
            ) : (
              <>
                {slopRadar && slopTone && (
                  <div className="space-y-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span
                        className={`inline-flex items-center gap-1 rounded-lg px-2 py-0.5 text-[11px] font-bold ${slopTone.pillCls}`}
                      >
                        {getSlopVerdictLabel(slopRadar.verdict)}
                      </span>
                      <span className="font-mono text-[10.5px] text-[var(--text-muted)]">
                        {sortedSlopSignals.length} tín hiệu
                      </span>
                    </div>

                    {/* Animated Score Progress Bar */}
                    <AnimatedProgressBar
                      percent={Math.min(100, Math.max(4, slopRadar.overallSlopScore))}
                      barClassName={slopTone.barCls}
                      heightClassName="h-1.5"
                    />

                    {slopRadar.summary && (
                      <p className="text-xs leading-relaxed text-[var(--text-secondary)]">
                        {slopRadar.summary}
                      </p>
                    )}

                    {slopStatChips.length > 0 && (
                      <div className="flex flex-wrap gap-1.5">
                        {slopStatChips.map((chip) => (
                          <span
                            key={chip.label}
                            className="rounded-lg bg-[var(--bg-elevated)] px-2 py-1 text-[10.5px] text-[var(--text-secondary)]"
                          >
                            {chip.label}:{' '}
                            <strong className="font-mono text-[var(--text-primary)]">
                              {chip.value}
                            </strong>
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                )}

                {/* Top Slop Signals */}
                {visibleSignals.length > 0 && (
                  <div className="space-y-1.5">
                    <div className="text-[10.5px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                      Tín hiệu nổi bật ({sortedSlopSignals.length})
                    </div>
                    {visibleSignals.map((sig) => (
                      <div
                        key={sig.id}
                        className="rounded-xl bg-[var(--bg-elevated)] p-2.5 text-xs"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span
                                className={`rounded px-1.5 py-0.5 font-mono text-[9.5px] font-bold uppercase ${
                                  sig.severity === 'high'
                                    ? 'bg-rose-500/16 text-rose-700 dark:text-rose-300'
                                    : sig.severity === 'medium'
                                      ? 'bg-amber-500/16 text-amber-700 dark:text-amber-300'
                                      : 'bg-slate-500/16 text-slate-700 dark:text-slate-300'
                                }`}
                              >
                                {sig.severity}
                              </span>
                              <span className="text-[10.5px] font-medium text-[var(--text-muted)]">
                                {SLOP_KIND_LABEL[sig.kind]}
                              </span>
                            </div>
                            <div className="mt-1 font-semibold text-[var(--text-primary)]">
                              {sig.title}
                            </div>
                          </div>
                          {sig.scoreImpact > 0 && (
                            <span className="shrink-0 rounded-full bg-rose-500/14 px-2 py-0.5 font-mono text-[10px] font-bold text-rose-700 dark:text-rose-300">
                              +{sig.scoreImpact}
                            </span>
                          )}
                        </div>
                        {sig.detail && (
                          <p className="mt-1 text-[11.5px] leading-snug text-[var(--text-secondary)]">
                            {sig.detail}
                          </p>
                        )}
                        {sig.filePath && (
                          <div className="mt-1 truncate font-mono text-[10px] text-[var(--text-muted)]">
                            {sig.filePath}
                            {sig.line ? `:${sig.line}` : ''}
                          </div>
                        )}
                      </div>
                    ))}

                    {sortedSlopSignals.length > 4 && (
                      <button
                        type="button"
                        onClick={() => {
                          triggerHaptic('light');
                          setShowAllSignals((v) => !v);
                        }}
                        className="w-full rounded-xl bg-[var(--bg-surface-2)]/75 py-1.5 text-[11px] font-semibold text-[var(--text-secondary)]"
                      >
                        {showAllSignals
                          ? 'Thu gọn tín hiệu'
                          : `Xem thêm ${sortedSlopSignals.length - 4} tín hiệu`}
                      </button>
                    )}
                  </div>
                )}

                {/* Duplicate DNA Warnings */}
                {topDuplicates.length > 0 && (
                  <div className="space-y-1.5 pt-1">
                    <div className="flex items-center gap-1.5 text-[10.5px] font-semibold uppercase tracking-wider text-amber-700 dark:text-amber-300">
                      <Copy className="h-3 w-3" />
                      <span>Cảnh báo trùng lặp Repo DNA ({run.duplicates.length})</span>
                    </div>
                    {topDuplicates.map((dup, idx) => (
                      <div
                        key={`${dup.newSymbol}-${dup.existingAsset.id}-${idx}`}
                        className="rounded-xl bg-amber-500/10 p-2.5 text-xs"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-1.5">
                          <div className="flex min-w-0 flex-wrap items-center gap-1 font-mono text-[11px]">
                            <span className="font-bold text-[var(--text-primary)]">
                              {dup.newSymbol}
                            </span>
                            <ArrowRight className="h-3 w-3 shrink-0 text-[var(--text-muted)]" />
                            <span className="font-semibold text-amber-700 dark:text-amber-300">
                              {dup.existingAsset.name}
                            </span>
                          </div>
                          <span className="shrink-0 rounded-full bg-amber-500/18 px-2 py-0.5 font-mono text-[10px] font-bold text-amber-700 dark:text-amber-300">
                            {Math.round(dup.similarity * 100)}% · {DUPLICATE_MATCH_LABEL[dup.matchType]}
                          </span>
                        </div>
                        <div className="mt-1 truncate font-mono text-[10px] text-[var(--text-muted)]">
                          Đã có sẵn tại: {dup.existingAsset.filePath}:{dup.existingAsset.line}
                        </div>
                      </div>
                    ))}
                    {allDuplicates.length > 4 && (
                      <button
                        type="button"
                        onClick={() => {
                          triggerHaptic('light');
                          setShowAllDuplicates((v) => !v);
                        }}
                        className="w-full rounded-xl bg-[var(--bg-surface-2)]/75 py-1.5 text-[11px] font-semibold text-[var(--text-secondary)]"
                      >
                        {showAllDuplicates
                          ? 'Thu gọn trùng lặp DNA'
                          : `Xem thêm ${allDuplicates.length - 4} trùng lặp DNA`}
                      </button>
                    )}
                  </div>
                )}
              </>
            )}
          </div>
        </MotionAccordion>
      </div>

      {/* 2. Thẩm phán AI (Cross-Exam — Claude vs Codex) Card */}
      <div className="overflow-hidden rounded-2xl bg-[var(--bg-surface)] shadow-[var(--shadow-card)]">
        <button
          type="button"
          onClick={() => {
            triggerHaptic('selection');
            setOpenCrossExam((v) => !v);
          }}
          className="flex w-full items-center justify-between gap-2.5 bg-[var(--bg-elevated)]/65 px-4 py-3 text-left"
        >
          <div className="flex min-w-0 items-center gap-2">
            <Scale className="h-4 w-4 shrink-0 text-violet-500" />
            <div className="min-w-0">
              <div className="truncate text-xs font-bold text-[var(--text-primary)]">
                Thẩm phán AI (Cross-Exam)
              </div>
              <div className="truncate text-[10.5px] text-[var(--text-muted)]">
                Claude vs Codex đối chất chéo
              </div>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {crossExam && (
              <span className="rounded-full bg-violet-500/15 px-2 py-0.5 font-mono text-[10px] font-bold text-violet-700 dark:text-violet-300">
                {crossExam.summary.totalExamined} lỗi
              </span>
            )}
            <motion.span
              animate={{ rotate: openCrossExam ? 180 : 0 }}
              transition={SPRING_SNAPPY}
              className="flex items-center justify-center text-[var(--text-muted)]"
            >
              <ChevronDown className="h-4 w-4" />
            </motion.span>
          </div>
        </button>

        <MotionAccordion isOpen={openCrossExam}>
          <div className="space-y-3 p-4">
            {loading && !crossExam ? (
              <div className="space-y-2">
                <ShimmerBox className="h-10 w-full" />
                <ShimmerBox className="h-12 w-full" />
              </div>
            ) : !crossExam ? (
              <div className="space-y-3 rounded-xl bg-[var(--bg-elevated)] p-3.5">
                <p className="text-xs leading-relaxed text-[var(--text-secondary)]">
                  Chưa có báo cáo đối chất AI. Chạy Hội đồng đối chất để mô hình thứ hai phản biện
                  các lỗi hiện có — giữ lại lỗi thật và lọc bớt báo động giả.
                </p>
                <motion.button
                  type="button"
                  whileTap={TAP_PRESS}
                  transition={SPRING_SNAPPY}
                  disabled={!client || runningCrossExam || isTriageOnly}
                  onClick={() => void handleRunCrossExam()}
                  className="inline-flex h-10 w-full items-center justify-center gap-2 rounded-xl bg-violet-600 px-4 text-xs font-semibold text-white transition-opacity disabled:opacity-50"
                >
                  {runningCrossExam ? (
                    <>
                      <Loader2 className="h-4 w-4 animate-spin" />
                      <span>Đang chạy đối chất AI…</span>
                    </>
                  ) : isTriageOnly ? (
                    <>
                      <Lock className="h-3.5 w-3.5" />
                      <span>Chạy đối chất AI</span>
                    </>
                  ) : (
                    <>
                      <Play className="h-3.5 w-3.5" />
                      <span>Chạy đối chất AI</span>
                    </>
                  )}
                </motion.button>
                {isTriageOnly && (
                  <p className="text-[11px] leading-snug text-amber-700 dark:text-amber-300">
                    Chế độ Triage-Only khóa chạy AI CLI tốn ngân sách — bật Full Control trên Desktop để chạy đối chất AI.
                  </p>
                )}
              </div>
            ) : (
              <>
                {/* Consensus Summary Tiles */}
                <div className="grid grid-cols-3 gap-2">
                  <motion.div
                    initial={{ opacity: 0, y: 8 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={{ duration: 0.22, delay: staggerDelay(0), ease: EASE_OUT_EXPO }}
                    className="rounded-xl bg-emerald-500/12 p-2.5 text-center"
                  >
                    <div className="text-[10.5px] font-medium text-emerald-700 dark:text-emerald-300">
                      Đồng thuận
                    </div>
                    <AnimatedNumber
                      value={crossExam.summary.consensus}
                      className="mt-0.5 block font-mono text-base font-bold text-emerald-700 dark:text-emerald-300"
                    />
                  </motion.div>
                  <motion.div
                    initial={{ opacity: 0, y: 8 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={{ duration: 0.22, delay: staggerDelay(1), ease: EASE_OUT_EXPO }}
                    className="rounded-xl bg-amber-500/12 p-2.5 text-center"
                  >
                    <div className="text-[10.5px] font-medium text-amber-700 dark:text-amber-300">
                      Cần xem xét
                    </div>
                    <AnimatedNumber
                      value={crossExam.summary.disputed}
                      className="mt-0.5 block font-mono text-base font-bold text-amber-700 dark:text-amber-300"
                    />
                  </motion.div>
                  <motion.div
                    initial={{ opacity: 0, y: 8 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={{ duration: 0.22, delay: staggerDelay(2), ease: EASE_OUT_EXPO }}
                    className="rounded-xl bg-rose-500/12 p-2.5 text-center"
                  >
                    <div className="text-[10.5px] font-medium text-rose-700 dark:text-rose-300">
                      Đã bác bỏ
                    </div>
                    <AnimatedNumber
                      value={crossExam.summary.refuted}
                      className="mt-0.5 block font-mono text-base font-bold text-rose-700 dark:text-rose-300"
                    />
                  </motion.div>
                </div>

                {/* Metadata + Re-run Row */}
                <div className="flex flex-wrap items-center justify-between gap-2 text-[10.5px] text-[var(--text-muted)]">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="rounded-md bg-[var(--bg-surface-2)] px-2 py-0.5 font-mono font-semibold text-[var(--text-secondary)]">
                      Phản biện: {PROVIDER_LABEL[crossExam.defenseProvider]}
                    </span>
                    <span className="rounded-md bg-[var(--bg-surface-2)] px-2 py-0.5 font-mono text-[var(--text-muted)]">
                      {crossExam.mode === 'live-cli' ? 'Live CLI' : 'Heuristic'}
                    </span>
                  </div>

                  {client && (
                    <button
                      type="button"
                      disabled={runningCrossExam || isTriageOnly}
                      title={
                        isTriageOnly
                          ? 'Cần chế độ Full Control trên Desktop để chạy lại đối chất AI'
                          : undefined
                      }
                      onClick={() => void handleRunCrossExam()}
                      className="inline-flex items-center gap-1 rounded-lg bg-[var(--bg-surface-2)] px-2.5 py-1 text-[10.5px] font-semibold text-[var(--text-primary)] disabled:opacity-50"
                    >
                      {runningCrossExam ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : isTriageOnly ? (
                        <Lock className="h-3 w-3" />
                      ) : (
                        <RefreshCw className="h-3 w-3" />
                      )}
                      <span>Đối chất lại</span>
                    </button>
                  )}
                </div>

                {crossExam.warning && (
                  <div className="rounded-xl bg-amber-500/12 px-3 py-2 text-[11px] text-amber-700 dark:text-amber-300">
                    {crossExam.warning}
                  </div>
                )}

                {/* Verdict Cards */}
                {visibleVerdicts.length > 0 && (
                  <div className="space-y-2">
                    {visibleVerdicts.map((verdict) => {
                      const finding = findingById.get(verdict.findingId);
                      const statusMeta = getCrossExamStatusMeta(verdict.status);
                      const actionMeta = getRecommendedActionLabel(verdict.recommendedAction);
                      const isExpanded = Boolean(expandedVerdictIds[verdict.findingId]);
                      const beforePct =
                        typeof finding?.confidence === 'number' && Number.isFinite(finding.confidence)
                          ? Math.round(Math.max(0, Math.min(1, finding.confidence)) * 100)
                          : null;
                      const afterPct = Math.round(
                        Math.max(0, Math.min(1, verdict.confidenceAfter)) * 100
                      );
                      const confMeta = getConfidenceMeta(verdict.confidenceAfter);

                      return (
                        <div
                          key={verdict.findingId}
                          className="space-y-2 rounded-xl bg-[var(--bg-elevated)] p-3"
                        >
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span
                              className={`inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] font-bold ${statusMeta.cls}`}
                            >
                              {statusMeta.icon}
                              {statusMeta.label}
                            </span>
                            <span
                              className={`rounded-md px-1.5 py-0.5 text-[10px] font-semibold ${actionMeta.cls}`}
                            >
                              {actionMeta.label}
                            </span>
                          </div>

                          {finding && (
                            <div className="min-w-0">
                              <div className="text-xs font-semibold text-[var(--text-primary)]">
                                {finding.title}
                              </div>
                              <div className="truncate font-mono text-[10px] text-[var(--text-muted)]">
                                {finding.filePath}:{finding.line}
                              </div>
                            </div>
                          )}

                          <p className="text-xs leading-relaxed text-[var(--text-secondary)]">
                            {verdict.judgeVerdict}
                          </p>

                          <div
                            className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[10.5px]"
                            title="Xác suất lỗi ban đầu của Công tố viên là lỗi thật sau khi phản biện (không phải độ chắc chắn của phán quyết). Điểm càng thấp nghĩa là khả năng báo sai càng cao."
                          >
                            <span className="font-medium text-[var(--text-muted)]">
                              Khả năng là lỗi thật
                            </span>
                            <div
                              className="h-1.5 w-20 overflow-hidden rounded-full bg-[var(--bg-surface-2)]"
                              role="progressbar"
                              aria-valuenow={afterPct}
                              aria-valuemin={0}
                              aria-valuemax={100}
                              aria-label={`Khả năng là lỗi thật sau phản biện: ${afterPct}%`}
                            >
                              <div
                                className={`h-full rounded-full ${confMeta.barCls}`}
                                style={{ width: `${afterPct}%` }}
                              />
                            </div>
                            <span className="inline-flex items-center gap-1 font-mono tabular-nums">
                              {beforePct !== null && beforePct !== afterPct && (
                                <>
                                  <span className="text-[var(--text-muted)]">{beforePct}%</span>
                                  <span className="text-[var(--text-muted)]" aria-hidden="true">
                                    →
                                  </span>
                                </>
                              )}
                              <span className={`font-bold ${confMeta.textCls}`}>{afterPct}%</span>
                            </span>
                            <span className={`font-medium ${confMeta.textCls}`}>
                              · {confMeta.label}
                            </span>
                          </div>

                          <button
                            type="button"
                            onClick={() => {
                              triggerHaptic('light');
                              setExpandedVerdictIds((prev) => ({
                                ...prev,
                                [verdict.findingId]: !prev[verdict.findingId]
                              }));
                            }}
                            className="inline-flex items-center gap-1 text-[11px] font-semibold text-violet-600 dark:text-violet-300"
                          >
                            <span>
                              {isExpanded ? 'Ẩn tranh luận' : 'Xem lập luận công tố & phản biện'}
                            </span>
                            <motion.span
                              animate={{ rotate: isExpanded ? 180 : 0 }}
                              transition={SPRING_SNAPPY}
                              className="inline-flex items-center"
                            >
                              <ChevronDown className="h-3 w-3" />
                            </motion.span>
                          </button>

                          <MotionAccordion isOpen={isExpanded}>
                            <div className="space-y-1.5 pt-0.5 text-[11px]">
                              <div className="rounded-lg bg-[var(--bg-surface)] p-2.5">
                                <div className="font-mono text-[10px] font-bold uppercase text-sky-700 dark:text-sky-300">
                                  Công tố ({PROVIDER_LABEL[verdict.prosecutorProvider]})
                                </div>
                                <p className="mt-0.5 leading-snug text-[var(--text-secondary)]">
                                  {verdict.prosecutorSummary}
                                </p>
                              </div>
                              <div className="rounded-lg bg-[var(--bg-surface)] p-2.5">
                                <div className="font-mono text-[10px] font-bold uppercase text-violet-700 dark:text-violet-300">
                                  Phản biện ({PROVIDER_LABEL[verdict.defenseProvider]})
                                </div>
                                <p className="mt-0.5 leading-snug text-[var(--text-secondary)]">
                                  {verdict.defenseArgument}
                                </p>
                              </div>
                            </div>
                          </MotionAccordion>
                        </div>
                      );
                    })}

                    {verdicts.length > 5 && (
                      <button
                        type="button"
                        onClick={() => {
                          triggerHaptic('light');
                          setShowAllVerdicts((v) => !v);
                        }}
                        className="w-full rounded-xl bg-[var(--bg-surface-2)]/75 py-1.5 text-[11px] font-semibold text-[var(--text-secondary)]"
                      >
                        {showAllVerdicts
                          ? 'Thu gọn phán quyết'
                          : `Xem thêm ${verdicts.length - 5} phán quyết`}
                      </button>
                    )}
                  </div>
                )}
              </>
            )}
          </div>
        </MotionAccordion>
      </div>

      {/* 3. Full-Stack Monorepo Alerts (only shown if fullStack has warnings/mismatches) */}
      {showFullStackAlerts && fullStack && (
        <div className="overflow-hidden rounded-2xl bg-[var(--bg-surface)] shadow-[var(--shadow-card)]">
          <button
            type="button"
            onClick={() => {
              triggerHaptic('selection');
              setOpenFullStack((v) => !v);
            }}
            className="flex w-full items-center justify-between gap-2.5 bg-rose-500/10 px-4 py-3 text-left"
          >
            <div className="flex min-w-0 items-center gap-2">
              <Layers className="h-4 w-4 shrink-0 text-rose-500" />
              <div className="min-w-0">
                <div className="truncate text-xs font-bold text-rose-700 dark:text-rose-300">
                  Cảnh báo Full-Stack Monorepo
                </div>
                <div className="truncate text-[10.5px] text-[var(--text-muted)]">
                  Lệch hợp đồng API giữa Frontend ↔ Backend
                </div>
              </div>
            </div>

            <div className="flex shrink-0 items-center gap-1.5">
              <span className="rounded-full bg-rose-500/18 px-2 py-0.5 font-mono text-[10px] font-bold text-rose-700 dark:text-rose-300">
                {driftBridges.length || fullStack.contractDriftCount} lệch
              </span>
              <motion.span
                animate={{ rotate: openFullStack ? 180 : 0 }}
                transition={SPRING_SNAPPY}
                className="flex items-center justify-center text-[var(--text-muted)]"
              >
                <ChevronDown className="h-4 w-4" />
              </motion.span>
            </div>
          </button>

          <MotionAccordion isOpen={openFullStack}>
            <div className="space-y-3 p-4">
              {fullStack.detectedStacks.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5">
                  {fullStack.detectedStacks.map((stack) => (
                    <span
                      key={stack}
                      className="rounded-lg bg-[var(--bg-surface-2)] px-2 py-0.5 font-mono text-[10px] font-semibold text-[var(--text-secondary)]"
                    >
                      {STACK_LABEL[stack]}
                      {fullStack.stackFileCounts[stack]
                        ? ` (${fullStack.stackFileCounts[stack]})`
                        : ''}
                    </span>
                  ))}
                </div>
              )}

              {fullStack.summary && (
                <p className="text-xs leading-relaxed text-[var(--text-secondary)]">
                  {fullStack.summary}
                </p>
              )}

              <div className="space-y-2">
                {driftBridges.map((bridge) => {
                  const statusMeta =
                    bridge.status !== 'matched' ? BRIDGE_STATUS_META[bridge.status] : null;
                  return (
                    <div
                      key={bridge.id}
                      className="space-y-2 rounded-xl bg-[var(--bg-elevated)] p-3 text-xs"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-1.5">
                        <div className="flex min-w-0 items-center gap-1.5 font-mono">
                          <span className="shrink-0 rounded bg-violet-500/16 px-1.5 py-0.5 text-[10px] font-bold uppercase text-violet-700 dark:text-violet-300">
                            {bridge.method}
                          </span>
                          <span className="truncate font-semibold text-[var(--text-primary)]">
                            {bridge.path}
                          </span>
                        </div>
                        {statusMeta && (
                          <span
                            className={`shrink-0 rounded-md px-1.5 py-0.5 text-[10px] font-bold ${statusMeta.cls}`}
                          >
                            {statusMeta.label}
                          </span>
                        )}
                      </div>

                      <div className="space-y-1 font-mono text-[10.5px] text-[var(--text-muted)]">
                        <div className="truncate">
                          <span className="font-semibold text-sky-700 dark:text-sky-300">FE:</span>{' '}
                          {bridge.frontendCall.callerName} · {bridge.frontendCall.filePath}:
                          {bridge.frontendCall.line}
                        </div>
                        {bridge.backendEndpoint ? (
                          <div className="truncate">
                            <span className="font-semibold text-emerald-700 dark:text-emerald-300">
                              BE:
                            </span>{' '}
                            {bridge.backendEndpoint.controllerName}.
                            {bridge.backendEndpoint.handlerName} ·{' '}
                            {bridge.backendEndpoint.filePath}:{bridge.backendEndpoint.line}
                          </div>
                        ) : (
                          <div className="text-rose-600 dark:text-rose-300">
                            BE: Không tìm thấy controller/endpoint tương ứng
                          </div>
                        )}
                      </div>

                      {bridge.driftDetails.length > 0 && (
                        <ul className="space-y-1 pt-0.5 text-[11px] text-[var(--text-secondary)]">
                          {bridge.driftDetails.map((detail, idx) => (
                            <li key={`${bridge.id}-d-${idx}`} className="flex items-start gap-1.5">
                              <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0 text-amber-500" />
                              <span className="leading-snug">{detail}</span>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          </MotionAccordion>
        </div>
      )}
    </div>
  );
};
