import React, { useEffect, useMemo, useState } from 'react';
import { motion } from 'motion/react';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Copy,
  Dna,
  ExternalLink,
  Eye,
  FileCode2,
  GitFork,
  Loader2,
  MinusCircle,
  Radio,
  RotateCcw,
  Send,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Trash2,
  Wand2,
  X
} from 'lucide-react';
import type {
  AngularUnit,
  AppliedLocalPatchSummary,
  CompilerCheckSummary,
  ConsistencyMetric,
  DuplicateMatch,
  Finding,
  ReviewRun
} from '@prism/shared';
import {
  fileBasename,
  getFindingSourceMeta,
  parseInlineMarkdown,
  SEVERITY_META
} from '../utils/format';
import { SPRING_BADGE, SlidingTabIndicator } from './motion/PrismMotion';
import { AiBadge } from './AiBadge';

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

function formatGoldenEnum(
  kind: 'di' | 'state' | 'controlFlow' | 'cd' | 'component',
  value: string
): string {
  switch (kind) {
    case 'di':
      if (value === 'inject') return 'inject()';
      if (value === 'constructor') return 'constructor DI';
      if (value === 'mixed') return 'Hỗn hợp';
      return value;
    case 'state':
      if (value === 'signals' || value === 'signal') return 'Signals';
      if (value === 'rxjs-subject' || value === 'rxjs') return 'RxJS Subject';
      if (value === 'ngrx') return 'NgRx';
      if (value === 'mixed') return 'Hỗn hợp';
      return value;
    case 'controlFlow':
      if (value === 'modern-at') return '@if/@for';
      if (value === 'structural-star') return '*ngIf/*ngFor';
      if (value === 'mixed') return 'Hỗn hợp';
      return value;
    case 'cd':
      if (value === 'mixed') return 'Hỗn hợp';
      return value;
    case 'component':
      if (value === 'standalone') return 'Standalone';
      if (value === 'ngmodule') return 'NgModule';
      if (value === 'mixed') return 'Hỗn hợp';
      return value;
  }
}

function formatRepoBaselineHint(canonicalLabel: string, repoBaseline?: string): string | null {
  const raw = repoBaseline?.trim();
  if (!raw) return null;
  let cleaned = raw;
  const canonical = canonicalLabel.trim();
  if (canonical && cleaned.toLowerCase().startsWith(canonical.toLowerCase())) {
    cleaned = cleaned.slice(canonical.length).trim();
  }
  if (!cleaned) return null;
  if (cleaned.startsWith('(') && cleaned.endsWith(')')) {
    return cleaned;
  }
  if (cleaned.includes('(') || cleaned.includes(')')) {
    return `· ${cleaned}`;
  }
  return `(${cleaned})`;
}

export type InspectorTab = 'drift' | 'dna' | 'blast' | 'accepted';

interface InspectorDrawerProps {
  width: number | string;
  run: ReviewRun;
  selectedUnit: AngularUnit | null;
  activeTab: InspectorTab;
  onChangeTab: (tab: InspectorTab) => void;
  onJumpToFile: (filePath: string, findingId?: string, line?: number) => void;
  onPeekFile: (filePath: string, line: number, title?: string, subtitle?: string) => void;
  onUnacceptFinding: (findingId: string) => void;
  onDeleteManualFinding?: (findingId: string) => void;
  onOpenExport: (initialTab: 'github' | 'prompt') => void;
  appliedPatches?: Record<string, AppliedLocalPatchSummary>;
  applyingFindingId?: string | null;
  undoingPatchId?: string | null;
  onApplyLocalFix?: (finding: Finding) => void;
  onUndoLocalPatch?: (patchId: string, findingId: string) => void;
  onOpenInEditor?: (filePath: string, line?: number) => void;
  editorLabel?: string;
  onOpenCrossExam?: () => void;
  onOpenPrHealer?: () => void;
  isOverlay?: boolean;
  onCloseOverlay?: () => void;
}

export const InspectorDrawer: React.FC<InspectorDrawerProps> = React.memo(
  ({
    width,
    run,
    selectedUnit,
    activeTab,
    onChangeTab,
    onJumpToFile,
    onPeekFile,
    onUnacceptFinding,
    onDeleteManualFinding,
    onOpenExport,
    appliedPatches,
    applyingFindingId,
    undoingPatchId,
    onApplyLocalFix,
    onUndoLocalPatch,
    onOpenInEditor,
    editorLabel,
    onOpenCrossExam,
    onOpenPrHealer,
    isOverlay = false,
    onCloseOverlay
  }) => {
    const acceptedFindings = useMemo(
      () => run.findings.filter((f) => !f.shadow && f.decision === 'accepted'),
      [run.findings]
    );
    const pendingCriticalCount = useMemo(
      () =>
        run.findings.filter(
          (f) => !f.shadow && f.decision === 'pending' && f.severity === 'critical'
        ).length,
      [run.findings]
    );
    const brokenExternalCallers = run.compilerCheck?.brokenExternalCallers ?? 0;
    const contextualAlert = useMemo(() => {
      if (brokenExternalCallers <= 0 && pendingCriticalCount <= 0) return null;
      if (!onOpenPrHealer && !onOpenCrossExam) return null;

      if (brokenExternalCallers > 0 && onOpenPrHealer) {
        return {
          text:
            pendingCriticalCount > 0
              ? `${pendingCriticalCount} Critical · ${brokenExternalCallers} vỡ build`
              : `${brokenExternalCallers} caller vỡ build`,
          actionLabel: 'Tự chữa →',
          onAction: onOpenPrHealer,
          tooltip:
            'Mở Worktree Healer (Tự chữa PR) để tự động sinh patch sửa lỗi và kiểm chứng build trong worktree cô lập'
        };
      }

      if (pendingCriticalCount > 0 && onOpenCrossExam) {
        return {
          text:
            brokenExternalCallers > 0
              ? `${pendingCriticalCount} Critical · ${brokenExternalCallers} vỡ build`
              : `${pendingCriticalCount} lỗi Critical chờ xử lý`,
          actionLabel: 'Thẩm định →',
          onAction: onOpenCrossExam,
          tooltip:
            'Mở Hội đồng Thẩm phán AI (Claude × Codex) để thẩm định sâu các lỗi Critical đang chờ xử lý'
        };
      }

      if (onOpenPrHealer) {
        return {
          text: `${pendingCriticalCount} lỗi Critical chờ xử lý`,
          actionLabel: 'Tự chữa →',
          onAction: onOpenPrHealer,
          tooltip:
            'Mở Worktree Healer (Tự chữa PR) để tự động sinh patch sửa lỗi và kiểm chứng build trong worktree cô lập'
        };
      }

      if (onOpenCrossExam) {
        return {
          text: `${brokenExternalCallers} caller vỡ build`,
          actionLabel: 'Thẩm định →',
          onAction: onOpenCrossExam,
          tooltip:
            'Mở Hội đồng Thẩm phán AI (Claude × Codex) để thẩm định sâu các lỗi đang chờ xử lý'
        };
      }

      return null;
    }, [brokenExternalCallers, pendingCriticalCount, onOpenPrHealer, onOpenCrossExam]);

    // Reconcile Inspector "Trùng lặp" tab with SummaryBar Tab 2 (Repo DNA duplicates + hygiene copy-paste blocks)
    const copyPasteFindings = useMemo(
      () =>
        run.findings.filter(
          (f) => !f.shadow && f.category === 'duplicate' && !f.duplicateMatch
        ),
      [run.findings]
    );
    const totalDuplicateCount = run.duplicates.length + copyPasteFindings.length;

    const blastCallers = selectedUnit?.blastRadius ?? [];
    const externalCallers = useMemo(
      () =>
        blastCallers
          .filter((b) => !b.inPr)
          .sort(
            (a, b) =>
              Number(Boolean(b.compilerBroken)) - Number(Boolean(a.compilerBroken)) ||
              a.filePath.localeCompare(b.filePath) ||
              a.line - b.line
          ),
      [blastCallers]
    );
    const internalCallers = useMemo(
      () =>
        blastCallers
          .filter((b) => b.inPr)
          .sort(
            (a, b) =>
              Number(Boolean(b.compilerBroken)) - Number(Boolean(a.compilerBroken)) ||
              a.filePath.localeCompare(b.filePath) ||
              a.line - b.line
          ),
      [blastCallers]
    );

    const otherBrokenUnits = useMemo(() => {
      const currentId = selectedUnit?.id;
      return run.units
        .filter((u) => u.id !== currentId && u.blastRadius.some((b) => b.compilerBroken))
        .map((u) => ({
          id: u.id,
          name: u.name,
          brokenCount: u.blastRadius.filter((b) => b.compilerBroken).length,
          firstFilePath: u.files[0]?.path
        }))
        .filter((u): u is { id: string; name: string; brokenCount: number; firstFilePath: string } =>
          Boolean(u.firstFilePath)
        );
    }, [run.units, selectedUnit?.id]);

    const fallbackCompilerErrorTarget = useMemo(() => {
      if (otherBrokenUnits.length > 0) return null;
      if (!run.compilerCheck?.ran || run.compilerCheck.totalErrors <= 0) return null;
      const compilerFinding = run.findings.find(
        (f) =>
          !f.shadow &&
          f.unitId !== selectedUnit?.id &&
          (/(?:tsc|ngc|compiler|typecheck)/i.test(f.ruleId) ||
            /\b(?:TS|NG)\d{4}\b/.test(`${f.title} ${f.message}`))
      );
      if (!compilerFinding) return null;
      const targetUnit = run.units.find((u) => u.id === compilerFinding.unitId);
      if (!targetUnit) return null;
      return {
        unitName: targetUnit.name,
        filePath: compilerFinding.filePath,
        findingId: compilerFinding.id,
        line: compilerFinding.line
      };
    }, [otherBrokenUnits.length, run.compilerCheck, run.findings, run.units, selectedUnit?.id]);

    const tabs: Array<{
      id: InspectorTab;
      label: string;
      tooltip: string;
      count?: number;
      icon: React.ReactNode;
    }> = [
      {
        id: 'drift',
        label: 'Lệch chuẩn',
        tooltip: 'Consistency Drift — phát hiện phong cách code không đồng nhất trong PR',
        count: run.consistencyMetrics.filter((m) => m.driftScore > 0).length,
        icon: <GitFork className="h-3.5 w-3.5" />
      },
      {
        id: 'dna',
        label: 'Trùng lặp',
        tooltip: 'Repo DNA & Copy-paste — đối chiếu constant, enum, helper trùng và khối lặp code trong PR',
        count: totalDuplicateCount,
        icon: <Dna className="h-3.5 w-3.5" />
      },
      {
        id: 'blast',
        label: 'Ảnh hưởng',
        tooltip: 'Blast Radius (Unit đang chọn) — các file ngoài PR đang gọi symbol vừa thay đổi',
        count: externalCallers.length,
        icon: <Radio className="h-3.5 w-3.5" />
      },
      {
        id: 'accepted',
        label: 'Chấp nhận',
        tooltip: 'Danh sách nhận xét đã chấp nhận để xuất GitHub hoặc Fix Prompt',
        count: acceptedFindings.length,
        icon: <CheckCircle2 className="h-3.5 w-3.5" />
      }
    ];

    return (
      <aside
        style={{ width }}
        className={`flex shrink-0 flex-col bg-[var(--bg-elevated)] ${
          isOverlay ? 'h-full shadow-2xl' : ''
        }`}
      >
        {isOverlay && onCloseOverlay && (
          <div className="flex shrink-0 items-center justify-between px-3 pt-2.5 pb-0.5">
            <span className="text-[11px] font-semibold tracking-tight text-[var(--text-secondary)]">
              Inspector chi tiết
            </span>
            <button
              type="button"
              onClick={onCloseOverlay}
              aria-label="Đóng Inspector"
              title="Đóng Inspector (Esc)"
              className="flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}
        {/* Contextual Mini-Tabs (Aligned cleanly with DiffWorkspace header) */}
        <div
          data-ui-guide="inspector-tabs"
          className="grid shrink-0 grid-cols-4 gap-1 px-2 py-2"
        >
          {tabs.map((tab) => {
            const isActive = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                title={tab.tooltip}
                onClick={() => onChangeTab(tab.id)}
                className={`relative flex flex-col items-center justify-center gap-1 rounded-lg px-1 py-1.5 text-[10px] font-medium transition-colors ${
                  isActive
                    ? 'text-[var(--text-primary)]'
                    : 'text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-secondary)]'
                }`}
              >
                {isActive && (
                  <SlidingTabIndicator
                    layoutId="inspector-drawer-tab"
                    className="rounded-lg bg-[var(--bg-surface)] shadow-sm"
                  />
                )}
                <div className="relative z-10 flex items-center gap-1">
                  {tab.icon}
                  {typeof tab.count === 'number' && tab.count > 0 && (
                    <motion.span
                      key={`${tab.id}-${tab.count}`}
                      initial={{ scale: 1.24 }}
                      animate={{ scale: 1 }}
                      transition={SPRING_BADGE}
                      className={`rounded-full px-1 font-mono text-[9px] font-bold tabular-nums ${
                        tab.id === 'accepted'
                          ? 'bg-emerald-500/20 text-emerald-700 dark:text-emerald-300'
                          : tab.id === 'blast'
                            ? 'bg-rose-500/18 text-rose-700 dark:text-rose-300'
                            : 'bg-[var(--bg-surface-2)] text-[var(--text-primary)]'
                      }`}
                    >
                      {tab.count}
                    </motion.span>
                  )}
                </div>
                <span className="relative z-10 truncate">{tab.label}</span>
              </button>
            );
          })}
        </div>

        {/* Contextual single-action alert strip when broken build callers or pending Critical findings exist */}
        {contextualAlert && (
          <div
            data-ui-guide="inspector-smart-cta"
            className="mx-2 mb-1 flex items-center justify-between gap-2 rounded-xl bg-rose-500/10 px-2.5 py-1.5"
          >
            <div className="flex min-w-0 items-center gap-1.5 text-[10.5px] font-semibold text-rose-700 dark:text-rose-300">
              <AlertTriangle className="h-3 w-3 shrink-0" />
              <span className="truncate" title={contextualAlert.text}>
                {contextualAlert.text}
              </span>
            </div>
            <button
              type="button"
              onClick={contextualAlert.onAction}
              title={contextualAlert.tooltip}
              className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md bg-rose-500/15 px-2 py-0.5 text-[10px] font-semibold text-rose-700 transition-colors hover:bg-rose-500/24 dark:text-rose-200"
            >
              <AiBadge size="xs" hideIcon />
              <span>{contextualAlert.actionLabel}</span>
            </button>
          </div>
        )}

        {/* Tab Content */}
        <div className="flex-1 overflow-y-auto p-3.5">
          {activeTab === 'drift' && (
            <DriftPanel
              runId={run.id}
              metrics={run.consistencyMetrics}
              onJumpToFile={onJumpToFile}
            />
          )}

          {activeTab === 'dna' && (
            <RepoDnaPanel
              summary={run.repoDnaSummary}
              duplicates={run.duplicates}
              copyPasteFindings={copyPasteFindings}
              onJumpToFile={onJumpToFile}
              onPeekFile={onPeekFile}
            />
          )}

          {activeTab === 'blast' && (
            <BlastRadiusPanel
              unit={selectedUnit}
              compilerCheck={run.compilerCheck}
              externalCallers={externalCallers}
              internalCallers={internalCallers}
              otherBrokenUnits={otherBrokenUnits}
              fallbackCompilerErrorTarget={fallbackCompilerErrorTarget}
              onJumpToFile={onJumpToFile}
              onPeekFile={onPeekFile}
              onOpenInEditor={onOpenInEditor}
              editorLabel={editorLabel}
            />
          )}

          {activeTab === 'accepted' && (
            <AcceptedQueuePanel
              accepted={acceptedFindings}
              onUnaccept={onUnacceptFinding}
              onDeleteManualFinding={onDeleteManualFinding}
              onJumpToFile={onJumpToFile}
              onOpenExport={onOpenExport}
              appliedPatches={appliedPatches}
              applyingFindingId={applyingFindingId}
              undoingPatchId={undoingPatchId}
              onApplyLocalFix={onApplyLocalFix}
              onUndoLocalPatch={onUndoLocalPatch}
              onOpenInEditor={onOpenInEditor}
              editorLabel={editorLabel}
            />
          )}
        </div>
      </aside>
    );
  }
);

InspectorDrawer.displayName = 'InspectorDrawer';

// ── 1. Consistency Drift Panel ───────────────────────────────────────────────

const DriftPanel: React.FC<{
  runId: string;
  metrics: ConsistencyMetric[];
  onJumpToFile: (filePath: string) => void;
}> = ({ runId, metrics, onJumpToFile }) => {
  const [expandedMetrics, setExpandedMetrics] = useState<Record<string, boolean>>({});

  useEffect(() => {
    setExpandedMetrics({});
  }, [runId]);

  if (metrics.length === 0) {
    return (
      <EmptyInspector
        icon={<GitFork className="h-6 w-6 text-emerald-700 dark:text-emerald-400" />}
        title="Code trong PR đồng nhất 100%"
        sub="Không phát hiện sự trộn lẫn phong cách giữa các file hay lệch chuẩn Repo DNA."
      />
    );
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="text-[11px] leading-relaxed text-[var(--text-muted)]">
        Phát hiện dấu hiệu nhiều phiên AI code không đồng nhất trong cùng PR hoặc lệch chuẩn dự án (thống kê trên các khai báo được thêm/sửa trong PR).
      </div>

      {metrics.map((metric) => {
        const hasDrift = metric.driftScore > 0;
        const expanded = Boolean(expandedMetrics[metric.id]);
        const visibleOutliers = expanded ? metric.outlierFiles : metric.outlierFiles.slice(0, 4);
        const hiddenCount = Math.max(0, metric.outlierFiles.length - 4);

        return (
          <div key={metric.id} className="prism-card rounded-xl p-3">
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <div className="text-xs font-semibold text-[var(--text-primary)]">
                  {metric.name}
                </div>
                <div className="mt-0.5 text-[10px] text-[var(--text-muted)]">
                  Chuẩn repo:{' '}
                  <span className="font-mono font-semibold text-emerald-700 dark:text-emerald-300">
                    {metric.canonicalLabel}
                  </span>
                  {(() => {
                    const baselineHint = formatRepoBaselineHint(
                      metric.canonicalLabel,
                      metric.repoBaseline
                    );
                    return baselineHint ? (
                      <span className="ml-1 opacity-80">{baselineHint}</span>
                    ) : null;
                  })()}
                </div>
              </div>
              <span
                className={`shrink-0 rounded-full px-2 py-0.5 font-mono text-[10px] font-bold tabular-nums ${
                  hasDrift
                    ? 'bg-violet-500/18 text-violet-700 dark:text-violet-300'
                    : 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                }`}
              >
                {hasDrift ? `Lệch ${metric.driftScore}%` : 'Chuẩn'}
              </span>
            </div>

            {/* Stacked Horizontal Split Bar (color always matches legend: canonical = emerald, non-canonical = amber) */}
            <div className="mt-2.5 flex h-2 w-full overflow-hidden rounded-full bg-[var(--bg-surface-2)]">
              {metric.variants.map((v) => (
                <div
                  key={v.label}
                  style={{ width: `${Math.max(v.percentage, v.count > 0 ? 6 : 0)}%` }}
                  className={`h-full transition-all ${
                    v.isCanonical
                      ? 'bg-gradient-to-r from-emerald-500 to-teal-400'
                      : 'bg-gradient-to-r from-amber-500 to-orange-400'
                  }`}
                  title={`${v.label}: ${v.count} files (${v.percentage}%)`}
                />
              ))}
            </div>

            {/* Legend */}
            <div className="mt-2 flex flex-wrap items-center justify-between gap-1.5 text-[10px]">
              {metric.variants.map((v) => (
                <div key={v.label} className="flex items-center gap-1">
                  <span
                    className={`h-2 w-2 rounded-full ${
                      v.isCanonical ? 'bg-emerald-500' : 'bg-amber-500'
                    }`}
                  />
                  <span className="font-medium text-[var(--text-secondary)]">
                    {v.label}
                  </span>
                  <span className="font-mono font-semibold text-[var(--text-primary)] tabular-nums">
                    {v.percentage}%
                  </span>
                  <span className="font-mono text-[var(--text-muted)] tabular-nums">
                    ({v.count})
                  </span>
                </div>
              ))}
            </div>

            {/* Sleek Hover Rows for Outlier Files (First 4 + Show More toggle) */}
            {metric.outlierFiles.length > 0 && (
              <div className="mt-2.5 pt-1.5">
                <div className="mb-1 text-[10px] font-medium text-amber-700 dark:text-amber-300">
                  File lệch chuẩn ({metric.outlierFiles.length}):
                </div>
                <div className="flex flex-col gap-0.5">
                  {visibleOutliers.map((filePath) => (
                    <button
                      key={filePath}
                      type="button"
                      onClick={() => onJumpToFile(filePath)}
                      className="group flex w-full items-center justify-between gap-2 rounded-md px-2 py-1 text-left font-mono text-[10.5px] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                      title={filePath}
                    >
                      <span className="flex min-w-0 items-center gap-1.5">
                        <FileCode2 className="h-3 w-3 shrink-0 text-amber-700/80 dark:text-amber-300/80" />
                        <span className="truncate">{fileBasename(filePath)}</span>
                      </span>
                      <ArrowRight className="h-3 w-3 shrink-0 text-[var(--text-muted)] opacity-0 transition-opacity group-hover:opacity-100" />
                    </button>
                  ))}
                </div>
                {hiddenCount > 0 && (
                  <button
                    type="button"
                    onClick={() =>
                      setExpandedMetrics((prev) => ({ ...prev, [metric.id]: !prev[metric.id] }))
                    }
                    className="mt-1 inline-flex items-center gap-1 rounded px-2 py-0.5 text-[10.5px] font-medium text-violet-700 transition-colors hover:bg-violet-500/10 dark:text-violet-300"
                  >
                    {expanded ? (
                      <>
                        <ChevronUp className="h-3 w-3" />
                        Thu gọn
                      </>
                    ) : (
                      <>
                        <ChevronDown className="h-3 w-3" />
                        Hiện thêm {hiddenCount} file
                      </>
                    )}
                  </button>
                )}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
};

// ── 2. Repo DNA & Duplicates Panel ───────────────────────────────────────────

const RepoDnaPanel: React.FC<{
  summary?: ReviewRun['repoDnaSummary'];
  duplicates: DuplicateMatch[];
  copyPasteFindings: Finding[];
  onJumpToFile: (filePath: string, findingId?: string, line?: number) => void;
  onPeekFile: (filePath: string, line: number, title?: string, subtitle?: string) => void;
}> = ({ summary, duplicates, copyPasteFindings, onJumpToFile, onPeekFile }) => {
  const gp = summary?.goldenPatterns;
  const totalCount = duplicates.length + copyPasteFindings.length;

  return (
    <div className="flex flex-col gap-3.5">
      {summary && (
        <div className="prism-card rounded-xl p-3">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
            <Dna className="h-3.5 w-3.5 text-amber-700 dark:text-amber-300" />
            <span>Hồ sơ Repo DNA</span>
          </div>

          <div className="mt-2.5 grid grid-cols-2 gap-2">
            <div className="rounded-lg bg-[var(--bg-surface-2)]/70 px-2.5 py-2">
              <div className="text-[10px] text-[var(--text-muted)]">Symbol dùng chung đã lập chỉ mục</div>
              <div className="mt-0.5 font-mono text-base font-bold text-[var(--text-primary)] tabular-nums">
                {summary.totalAssets}
              </div>
            </div>
            <div className="rounded-lg bg-[var(--bg-surface-2)]/70 px-2.5 py-2">
              <div className="text-[10px] text-[var(--text-muted)]">Shared Constants</div>
              <div className="mt-0.5 font-mono text-base font-bold text-amber-700 tabular-nums dark:text-amber-300">
                {summary.sharedConstantsCount}
              </div>
            </div>
          </div>

          {gp && (
            <div className="mt-2.5 flex flex-wrap gap-1.5">
              <GoldenPill label="DI" value={formatGoldenEnum('di', gp.diStyle)} />
              <GoldenPill label="State" value={formatGoldenEnum('state', gp.stateStyle)} />
              <GoldenPill
                label="Template"
                value={formatGoldenEnum('controlFlow', gp.controlFlowStyle)}
              />
              <GoldenPill label="CD" value={formatGoldenEnum('cd', gp.changeDetectionDefault)} />
              <GoldenPill
                label="Style"
                value={formatGoldenEnum('component', gp.componentStyle)}
              />
            </div>
          )}
        </div>
      )}

      <div>
        <div className="mb-2 flex items-center justify-between text-[11px] font-semibold text-[var(--text-primary)]">
          <span>Trùng lặp &amp; Dư thừa phát hiện</span>
          <span className="font-mono text-[10px] text-amber-700 tabular-nums dark:text-amber-300">
            {totalCount} mục
          </span>
        </div>

        {totalCount === 0 ? (
          <EmptyInspector
            icon={<Dna className="h-6 w-6 text-emerald-700 dark:text-emerald-400" />}
            title="Không có file trùng lặp"
            sub="Tất cả constant, enum, helper và đoạn code mới tạo không trùng lặp."
          />
        ) : (
          <div className="flex flex-col gap-3">
            {duplicates.length > 0 && (
              <div className="flex flex-col gap-2">
                {copyPasteFindings.length > 0 && (
                  <div className="flex items-center justify-between text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                    <span>Trùng code Repo DNA</span>
                    <span className="font-mono tabular-nums">{duplicates.length}</span>
                  </div>
                )}
                {duplicates.map((dup, idx) => (
                  <div
                    key={`${dup.newFilePath}-${dup.newSymbol}-${idx}`}
                    onClick={() => onJumpToFile(dup.newFilePath, undefined, dup.newLine)}
                    role="button"
                    tabIndex={0}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        onJumpToFile(dup.newFilePath, undefined, dup.newLine);
                      }
                    }}
                    className="prism-card group flex cursor-pointer flex-col gap-1.5 rounded-xl p-3 text-left transition-all hover:bg-[var(--bg-surface-2)]/75"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate font-mono text-xs font-semibold text-amber-700 dark:text-amber-300">
                        {dup.newSymbol}
                      </span>
                      <span className="shrink-0 rounded-full bg-amber-500/18 px-1.5 py-0.5 font-mono text-[10px] font-bold text-amber-700 tabular-nums dark:text-amber-300">
                        {Math.round(dup.similarity * 100)}%
                      </span>
                    </div>

                    <div className="flex items-center gap-1.5 text-[10px] text-[var(--text-muted)]">
                      <span className="truncate font-mono text-rose-700 dark:text-rose-300">
                        {fileBasename(dup.newFilePath)}:{dup.newLine}
                      </span>
                      <ArrowRight className="h-3 w-3 shrink-0" />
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
                        className="inline-flex min-w-0 items-center gap-1 truncate rounded px-1 py-0.5 font-mono text-emerald-700 transition-colors hover:bg-emerald-500/12 hover:underline dark:text-emerald-300"
                        title={`Xem nhanh ${dup.existingAsset.filePath}:${dup.existingAsset.line}`}
                      >
                        <Eye className="h-2.5 w-2.5 shrink-0" />
                        <span className="truncate">{fileBasename(dup.existingAsset.filePath)}</span>
                      </button>
                    </div>

                    {dup.overlappingValues.length > 0 && (
                      <div className="truncate font-mono text-[10px] text-[var(--text-muted)]">
                        Giá trị: {dup.overlappingValues.slice(0, 4).join(', ')}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}

            {copyPasteFindings.length > 0 && (
              <div className="flex flex-col gap-2">
                <div className="flex items-center justify-between text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                  <span className="inline-flex items-center gap-1">
                    <Copy className="h-3 w-3 text-amber-700 dark:text-amber-300" />
                    Copy-paste trong PR
                  </span>
                  <span className="font-mono tabular-nums">{copyPasteFindings.length}</span>
                </div>
                {copyPasteFindings.map((f) => {
                  const sev = SEVERITY_META[f.severity];
                  return (
                    <button
                      key={f.id}
                      type="button"
                      onClick={() => onJumpToFile(f.filePath, f.id, f.line)}
                      className="prism-card group flex w-full flex-col gap-1 rounded-xl p-3 text-left transition-all hover:bg-[var(--bg-surface-2)]/75"
                      title={`${f.filePath}:${f.line}`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="flex min-w-0 items-center gap-1.5 font-mono text-[10.5px] font-semibold text-amber-700 dark:text-amber-300">
                          <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${sev.dotClass}`} />
                          <span className="truncate">
                            {fileBasename(f.filePath)}:{f.line}
                          </span>
                        </span>
                        <span className="shrink-0 rounded bg-[var(--bg-surface-2)] px-1.5 py-0 font-mono text-[9.5px] text-[var(--text-muted)]">
                          {f.ruleId}
                        </span>
                      </div>
                      <div className="line-clamp-2 text-[11.5px] font-medium text-[var(--text-primary)]">
                        {f.title}
                      </div>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
};

const GoldenPill: React.FC<{ label: string; value: string }> = ({ label, value }) => (
  <span className="inline-flex items-center gap-1 rounded-md bg-[var(--bg-surface-2)]/80 px-2 py-0.5 text-[10px]">
    <span className="text-[var(--text-muted)]">{label}:</span>
    <span className="font-mono font-semibold text-violet-700 dark:text-violet-300">{value}</span>
  </span>
);

// ── 3. Blast Radius Panel ────────────────────────────────────────────────────

const BlastRadiusPanel: React.FC<{
  unit: AngularUnit | null;
  compilerCheck?: CompilerCheckSummary;
  externalCallers: AngularUnit['blastRadius'];
  internalCallers: AngularUnit['blastRadius'];
  otherBrokenUnits: Array<{
    id: string;
    name: string;
    brokenCount: number;
    firstFilePath: string;
  }>;
  fallbackCompilerErrorTarget?: {
    unitName: string;
    filePath: string;
    findingId?: string;
    line?: number;
  } | null;
  onJumpToFile: (filePath: string, findingId?: string, line?: number) => void;
  onPeekFile: (filePath: string, line: number, title?: string, subtitle?: string) => void;
  onOpenInEditor?: (filePath: string, line?: number) => void;
  editorLabel?: string;
}> = ({
  unit,
  compilerCheck,
  externalCallers,
  internalCallers,
  otherBrokenUnits,
  fallbackCompilerErrorTarget = null,
  onJumpToFile,
  onPeekFile,
  onOpenInEditor,
  editorLabel
}) => {
  const compilerToolName =
    compilerCheck && compilerCheck.tool !== 'none' ? compilerCheck.tool : 'tsc';
  const compilerErrorLabel = compilerCheck?.tool === 'ngc' ? 'ngc' : 'TS';
  const compilerBanner = compilerCheck ? (
    compilerCheck.ran ? (
      <div
        className={`flex items-center justify-between gap-2 rounded-xl px-3 py-2 text-[11px] font-semibold ${
          compilerCheck.brokenExternalCallers > 0
            ? 'bg-rose-500/14 text-rose-700 dark:text-rose-300'
            : compilerCheck.totalErrors > 0
              ? 'bg-amber-500/14 text-amber-800 dark:text-amber-300'
              : 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
        }`}
      >
        <span className="inline-flex min-w-0 items-center gap-1.5">
          {compilerCheck.brokenExternalCallers > 0 ? (
            <ShieldAlert className="h-3.5 w-3.5 shrink-0" />
          ) : compilerCheck.totalErrors > 0 ? (
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
          ) : (
            <ShieldCheck className="h-3.5 w-3.5 shrink-0" />
          )}
          <span className="truncate">
            {compilerCheck.brokenExternalCallers > 0
              ? `${compilerToolName}: ${compilerCheck.brokenExternalCallers} caller vỡ build (Toàn PR)`
              : compilerCheck.totalErrors > 0
                ? `${compilerCheck.totalErrors} lỗi ${compilerErrorLabel} (0 caller ngoài PR vỡ · Toàn PR)`
                : `✓ Build sạch · 0 caller vỡ (Toàn PR)`}
          </span>
        </span>
        <span className="shrink-0 font-mono text-[10px] font-normal opacity-80 tabular-nums">
          {compilerToolName}
          {compilerCheck.durationMs > 0 ? ` · ${(compilerCheck.durationMs / 1000).toFixed(1)}s` : ''}
        </span>
      </div>
    ) : (
      <div
        title={compilerCheck.error || `Chưa chạy kiểm tra ${compilerToolName}`}
        className={`flex items-center justify-between gap-2 rounded-xl px-3 py-2 text-[11px] font-medium ${
          compilerCheck.error
            ? 'bg-amber-500/12 text-amber-800 dark:text-amber-300'
            : 'bg-[var(--bg-surface)] text-[var(--text-secondary)]'
        }`}
      >
        <span className="inline-flex min-w-0 items-center gap-1.5">
          {compilerCheck.error ? (
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
          ) : (
            <MinusCircle className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
          )}
          <span className="truncate">
            {compilerCheck.error
              ? `Không thể chạy ${compilerToolName} (Toàn PR)`
              : `Chưa chạy kiểm tra ${compilerToolName} (Toàn PR)`}
          </span>
        </span>
        {compilerCheck.error && (
          <span className="max-w-[110px] shrink-0 truncate font-mono text-[10px] opacity-80">
            {compilerCheck.error}
          </span>
        )}
      </div>
    )
  ) : null;

  const brokenExternalCount = externalCallers.filter((c) => c.compilerBroken).length;
  const brokenUnitsJumpBox =
    otherBrokenUnits.length > 0 && brokenExternalCount === 0 ? (
      <div className="rounded-xl bg-rose-500/10 p-2.5">
        <div className="mb-1.5 flex items-center gap-1.5 text-[10.5px] font-semibold text-rose-700 dark:text-rose-300">
          <ShieldAlert className="h-3.5 w-3.5 shrink-0" />
          <span>Unit khác đang gây vỡ build ({otherBrokenUnits.length}):</span>
        </div>
        <div className="flex flex-col gap-1">
          {otherBrokenUnits.map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => onJumpToFile(item.firstFilePath)}
              className="group flex w-full items-center justify-between gap-2 rounded-lg bg-[var(--bg-surface)]/85 px-2.5 py-1.5 text-left text-[11px] transition-colors hover:bg-[var(--bg-surface)]"
              title={`Nhảy tới ${item.name} (${item.firstFilePath})`}
            >
              <span className="truncate font-semibold text-[var(--text-primary)]">{item.name}</span>
              <span className="inline-flex shrink-0 items-center gap-1 font-mono text-[10px] font-semibold text-rose-700 dark:text-rose-300">
                <span>{item.brokenCount} vỡ build</span>
                <ArrowRight className="h-3 w-3 transition-transform group-hover:translate-x-0.5" />
              </span>
            </button>
          ))}
        </div>
      </div>
    ) : null;

  if (!unit) {
    return (
      <div className="flex flex-col gap-3">
        {compilerBanner}
        {brokenUnitsJumpBox}
        <EmptyInspector
          icon={<Radio className="h-6 w-6 text-[var(--text-muted)]" />}
          title="Chưa chọn Unit"
          sub="Chọn một Angular Unit để xem phạm vi ảnh hưởng tới các file ngoài PR."
        />
      </div>
    );
  }

  if (externalCallers.length === 0 && internalCallers.length === 0) {
    const hasPrCompilerWarning =
      otherBrokenUnits.length > 0 || Boolean(compilerCheck && compilerCheck.totalErrors > 0);
    return (
      <div className="flex flex-col gap-3">
        {compilerBanner}
        {brokenUnitsJumpBox}
        {hasPrCompilerWarning ? (
          <div
            role="alert"
            className="flex flex-col items-center justify-center rounded-xl bg-amber-500/12 px-4 py-8 text-center"
          >
            <AlertTriangle className="h-6 w-6 text-amber-700 dark:text-amber-300" />
            <div className="mt-2.5 text-xs font-semibold text-amber-900 dark:text-amber-200">
              {otherBrokenUnits.length > 0
                ? `Unit này không có caller trực tiếp, nhưng PR có ${otherBrokenUnits.length} unit vỡ build`
                : `Unit này không có caller trực tiếp, nhưng PR có ${compilerCheck?.totalErrors ?? 0} lỗi ${compilerErrorLabel}`}
            </div>
            <p className="mt-1 text-[11px] leading-relaxed text-[var(--text-secondary)]">
              {otherBrokenUnits.length > 0
                ? `Không tìm thấy file nào gọi trực tiếp ${unit.name}, nhưng trình biên dịch (${compilerToolName}) báo vỡ build ở unit khác trong PR.`
                : `Không tìm thấy file nào gọi trực tiếp ${unit.name}, tuy nhiên ${compilerToolName} vẫn ghi nhận lỗi biên dịch trong PR này.`}
            </p>
            {otherBrokenUnits.length > 0 ? (
              <button
                type="button"
                onClick={() => onJumpToFile(otherBrokenUnits[0].firstFilePath)}
                className="mt-3 inline-flex items-center gap-1.5 rounded-lg bg-rose-500/16 px-3 py-1.5 text-[11px] font-semibold text-rose-700 transition-colors hover:bg-rose-500/24 dark:text-rose-200"
              >
                <span>Nhảy tới {otherBrokenUnits[0].name}</span>
                <ArrowRight className="h-3.5 w-3.5" />
              </button>
            ) : fallbackCompilerErrorTarget ? (
              <button
                type="button"
                onClick={() =>
                  onJumpToFile(
                    fallbackCompilerErrorTarget.filePath,
                    fallbackCompilerErrorTarget.findingId,
                    fallbackCompilerErrorTarget.line
                  )
                }
                className="mt-3 inline-flex items-center gap-1.5 rounded-lg bg-amber-500/20 px-3 py-1.5 text-[11px] font-semibold text-amber-900 transition-colors hover:bg-amber-500/30 dark:text-amber-200"
              >
                <span>Nhảy tới {fallbackCompilerErrorTarget.unitName}</span>
                <ArrowRight className="h-3.5 w-3.5" />
              </button>
            ) : null}
          </div>
        ) : (
          <EmptyInspector
            icon={<Radio className="h-6 w-6 text-emerald-700 dark:text-emerald-400" />}
            title="Unit này không có caller bị ảnh hưởng"
            sub={`Không tìm thấy file nào bên ngoài PR đang gọi trực tiếp symbol đã thay đổi trong ${unit.name} (Unit đang chọn).`}
          />
        )}
      </div>
    );
  }

  // Hoist single repeated symbol name to header when all callers share the same symbol
  const allCallers = [...externalCallers, ...internalCallers];
  const uniqueSymbols = Array.from(new Set(allCallers.map((c) => c.symbol).filter(Boolean)));
  const sharedSymbol = uniqueSymbols.length === 1 ? uniqueSymbols[0] : null;

  return (
    <div className="flex flex-col gap-3">
      {compilerBanner}
      {brokenUnitsJumpBox}

      <div className="text-[11px] leading-relaxed text-[var(--text-muted)]">
        Các vị trí đang phụ thuộc vào{' '}
        {sharedSymbol ? (
          <code className="rounded bg-[var(--bg-surface-2)] px-1.5 py-0.5 font-mono text-[10.5px] font-semibold text-rose-700 dark:text-rose-300">
            {sharedSymbol}
          </code>
        ) : (
          <span>symbol bị sửa</span>
        )}{' '}
        trong <span className="font-semibold text-[var(--text-primary)]">{unit.name}</span>.
      </div>

      {externalCallers.length > 0 && (
        <div>
          <div className="mb-2 flex items-center justify-between text-[11px] font-semibold text-rose-700 dark:text-rose-300">
            <span>
              Ngoài PR (Bấm để xem code)
              {brokenExternalCount > 0 ? ` · ${brokenExternalCount} vỡ build` : ''}
            </span>
            <span className="font-mono tabular-nums">{externalCallers.length}</span>
          </div>
          <div className="flex flex-col gap-2">
            {externalCallers.map((c, idx) => (
              <div
                key={`${c.filePath}-${c.line}-${idx}`}
                role="button"
                tabIndex={0}
                onClick={() =>
                  onPeekFile(c.filePath, c.line, c.symbol, `Caller ngoài PR của ${unit.name}`)
                }
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    onPeekFile(c.filePath, c.line, c.symbol, `Caller ngoài PR của ${unit.name}`);
                  }
                }}
                className={`group w-full cursor-pointer rounded-xl p-2.5 text-left transition-all ${
                  c.compilerBroken
                    ? 'bg-rose-500/12 hover:bg-rose-500/18'
                    : 'prism-card hover:bg-[var(--bg-surface-2)]/70'
                }`}
              >
                {c.compilerBroken && (
                  <div className="mb-1.5 flex flex-col gap-1">
                    <span className="inline-flex w-fit items-center gap-1 rounded-md bg-rose-500/18 px-1.5 py-0.5 font-mono text-[9.5px] font-bold tracking-wide text-rose-700 dark:text-rose-300">
                      <AlertTriangle className="h-2.5 w-2.5" />
                      LỖI COMPILE{c.compilerCode ? ` · ${c.compilerCode}` : ''}
                    </span>
                    {c.compilerMessage && (
                      <p className="font-mono text-[10px] leading-snug text-rose-700 dark:text-rose-300">
                        {c.compilerMessage}
                      </p>
                    )}
                  </div>
                )}

                <div className="flex items-center justify-between gap-2">
                  <span
                    className="flex min-w-0 items-baseline font-mono text-[11px] font-semibold text-[var(--text-primary)]"
                    title={`${c.filePath}:${c.line}`}
                  >
                    <span className="min-w-0 truncate">{fileBasename(c.filePath)}</span>
                    <span className="shrink-0 text-[var(--text-muted)]">:{c.line}</span>
                  </span>
                  <div className="flex shrink-0 items-center gap-1">
                    {sharedSymbol ? (
                      <span className="inline-flex shrink-0 items-center gap-1 text-[10px] font-medium text-rose-700 opacity-75 group-hover:opacity-100 dark:text-rose-300">
                        <Eye className="h-3 w-3" />
                        Xem
                      </span>
                    ) : (
                      <span className="shrink-0 whitespace-nowrap rounded bg-rose-500/15 px-1.5 py-0.5 font-mono text-[9px] font-semibold text-rose-700 dark:text-rose-300">
                        {c.symbol}
                      </span>
                    )}
                    {onOpenInEditor && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onOpenInEditor(c.filePath, Math.max(1, c.line || 1));
                        }}
                        title={`Mở trong ${editorLabel || 'Editor'} (${fileBasename(c.filePath)}:${c.line})`}
                        aria-label={`Mở ${fileBasename(c.filePath)} dòng ${c.line} trong ${editorLabel || 'Editor'}`}
                        className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-sky-500/14 text-sky-700 transition-colors hover:bg-sky-500/24 dark:text-sky-300"
                      >
                        <ExternalLink className="h-3 w-3" />
                      </button>
                    )}
                  </div>
                </div>
                <div className="mt-0.5 truncate font-mono text-[10px] text-[var(--text-muted)]">
                  {c.filePath}
                </div>
                <code
                  title={c.snippet}
                  className="mt-1.5 block w-full truncate overflow-hidden text-ellipsis whitespace-nowrap rounded-md bg-[var(--bg-code)] px-2 py-1 font-mono text-[10px] text-[var(--text-secondary)]"
                >
                  {c.snippet.trim()}
                </code>
              </div>
            ))}
          </div>
        </div>
      )}

      {internalCallers.length > 0 && (
        <div>
          <div className="mb-2 flex items-center justify-between text-[11px] font-semibold text-[var(--text-secondary)]">
            <span>Bên trong PR (Bấm để nhảy tới)</span>
            <span className="font-mono tabular-nums">{internalCallers.length}</span>
          </div>
          <div className="flex flex-col gap-1">
            {internalCallers.map((c, idx) => (
              <button
                key={`${c.filePath}-${c.line}-${idx}`}
                type="button"
                onClick={() => onJumpToFile(c.filePath, undefined, c.line)}
                className="group flex w-full items-center justify-between gap-2 rounded-lg bg-[var(--bg-surface)]/80 px-2.5 py-1.5 text-left font-mono text-[11px] transition-colors hover:bg-[var(--bg-surface)]"
                title={c.filePath}
              >
                <span
                  className="flex min-w-0 items-baseline text-[var(--text-primary)]"
                  title={`${c.filePath}:${c.line}`}
                >
                  <span className="min-w-0 truncate">{fileBasename(c.filePath)}</span>
                  <span className="shrink-0 text-[var(--text-muted)]">:{c.line}</span>
                </span>
                {!sharedSymbol ? (
                  <span className="shrink-0 whitespace-nowrap text-[10px] text-violet-700 dark:text-violet-300">
                    {c.symbol}
                  </span>
                ) : (
                  <ArrowRight className="h-3 w-3 shrink-0 text-[var(--text-muted)] opacity-60 group-hover:opacity-100" />
                )}
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
};

// ── 4. Accepted Queue Panel ──────────────────────────────────────────────────

const AcceptedQueuePanel: React.FC<{
  accepted: Finding[];
  onUnaccept: (findingId: string) => void;
  onDeleteManualFinding?: (findingId: string) => void;
  onJumpToFile: (filePath: string, findingId?: string, line?: number) => void;
  onOpenExport: (initialTab: 'github' | 'prompt') => void;
  appliedPatches?: Record<string, AppliedLocalPatchSummary>;
  applyingFindingId?: string | null;
  undoingPatchId?: string | null;
  onApplyLocalFix?: (finding: Finding) => void;
  onUndoLocalPatch?: (patchId: string, findingId: string) => void;
  onOpenInEditor?: (filePath: string, line?: number) => void;
  editorLabel?: string;
}> = ({
  accepted,
  onUnaccept,
  onDeleteManualFinding,
  onJumpToFile,
  onOpenExport,
  appliedPatches,
  applyingFindingId,
  undoingPatchId,
  onApplyLocalFix,
  onUndoLocalPatch,
  onOpenInEditor,
  editorLabel
}) => (
  <div className="flex flex-col gap-3">
    {accepted.length === 0 ? (
      <EmptyInspector
        icon={<CheckCircle2 className="h-6 w-6 text-[var(--text-muted)]" />}
        title="Chưa có nhận xét nào được chấp nhận"
        sub="Bấm “Chấp nhận” (hoặc phím a) trên các thẻ lỗi trong diff để gom vào danh sách xuất GitHub / Fix Prompt."
      />
    ) : (
      <>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => onOpenExport('github')}
            className="flex flex-1 items-center justify-center gap-1.5 rounded-lg bg-violet-500/15 py-2 text-[11px] font-semibold text-violet-700 transition-colors hover:bg-violet-500/24 dark:text-violet-300"
          >
            <Send className="h-3 w-3" />
            Đẩy GitHub ({accepted.length})
          </button>
          <button
            type="button"
            onClick={() => onOpenExport('prompt')}
            className="flex flex-1 items-center justify-center gap-1.5 rounded-lg bg-[var(--bg-surface)] py-2 text-[11px] font-semibold text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-surface-2)]"
          >
            <Sparkles className="h-3 w-3 text-violet-700 dark:text-violet-300" />
            Fix Prompt
          </button>
        </div>

        <div className="flex flex-col gap-2">
          {accepted.map((f) => {
            const sev = SEVERITY_META[f.severity];
            const src = getFindingSourceMeta(f);
            const patch = appliedPatches?.[f.id];
            const canApplyFix = hasApplicableLocalFix(f) && Boolean(onApplyLocalFix);
            const isApplying = applyingFindingId === f.id;
            const isUndoing = Boolean(patch && undoingPatchId === patch.patchId);
            const resolvedEditorLabel = editorLabel || 'Editor';

            return (
              <div
                key={f.id}
                className="prism-card group rounded-xl p-2.5 transition-colors hover:bg-[var(--bg-surface-2)]/70"
              >
                <div className="flex items-start justify-between gap-1.5">
                  <div className="min-w-0 flex-1">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => onJumpToFile(f.filePath, f.id, f.line)}
                        className="flex min-w-0 items-center gap-1.5 text-left"
                        title={`${f.filePath}:${f.line}`}
                      >
                        <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${sev.dotClass}`} />
                        <span className="flex min-w-0 items-baseline font-mono text-[10px] text-[var(--text-muted)] hover:text-[var(--text-primary)]">
                          <span className="min-w-0 truncate">{fileBasename(f.filePath)}</span>
                          <span className="shrink-0">:{f.line}</span>
                        </span>
                      </button>
                      <span
                        className={`shrink-0 whitespace-nowrap rounded px-1.5 py-0 font-mono text-[9px] font-medium ${src.badgeClass}`}
                      >
                        {src.shortLabel}
                      </span>
                      {onOpenInEditor && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            onOpenInEditor(f.filePath, Math.max(1, f.line || 1));
                          }}
                          title={`Mở trong ${resolvedEditorLabel} (${fileBasename(f.filePath)}:${f.line})`}
                          aria-label={`Mở trong ${resolvedEditorLabel}`}
                          className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-sky-500/12 text-sky-700 transition-colors hover:bg-sky-500/22 dark:text-sky-300"
                        >
                          <ExternalLink className="h-2.5 w-2.5" />
                        </button>
                      )}
                    </div>

                    <button
                      type="button"
                      onClick={() => onJumpToFile(f.filePath, f.id, f.line)}
                      className="mt-1 block w-full text-left"
                    >
                      <div className="line-clamp-2 text-xs font-medium text-[var(--text-primary)]">
                        {parseInlineMarkdown(
                          f.source === 'human' && f.editedMessage?.trim()
                            ? f.editedMessage.trim().split('\n')[0]
                            : f.title
                        ).map((seg, i) =>
                          seg.type === 'code' ? (
                            <code
                              key={i}
                              className="mx-0.5 rounded bg-[var(--bg-surface-2)] px-1 py-0.5 font-mono text-[10.5px]"
                            >
                              {seg.value}
                            </code>
                          ) : seg.type === 'bold' ? (
                            <strong key={i} className="font-semibold">
                              {seg.value}
                            </strong>
                          ) : (
                            <React.Fragment key={i}>{seg.value}</React.Fragment>
                          )
                        )}
                      </div>
                    </button>
                  </div>

                  <button
                    type="button"
                    onClick={() => {
                      if (f.source === 'human' && onDeleteManualFinding) {
                        onDeleteManualFinding(f.id);
                      } else {
                        onUnaccept(f.id);
                      }
                    }}
                    title={
                      f.source === 'human'
                        ? 'Xóa nhận xét thủ công này'
                        : 'Gỡ khỏi danh sách đã chấp nhận'
                    }
                    className="shrink-0 rounded p-1 text-[var(--text-muted)] opacity-60 transition-colors hover:bg-rose-500/15 hover:text-rose-700 group-hover:opacity-100 dark:hover:text-rose-300"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>

                {/* 1-Click Local Fix & Inline Undo Bar */}
                {(patch || canApplyFix) && (
                  <div className="mt-2 flex flex-wrap items-center gap-1.5">
                    {patch ? (
                      <>
                        <span
                          className="inline-flex items-center gap-1 rounded-full bg-emerald-500/16 px-2 py-0.5 text-[10px] font-semibold text-emerald-700 dark:text-emerald-300"
                          title={`Đã ghi sửa vào ${patch.filePath} dòng ${patch.line}`}
                        >
                          ✓ Đã sửa file local
                        </span>
                        {onUndoLocalPatch && patch.canUndo !== false && (
                          <button
                            type="button"
                            disabled={isUndoing}
                            onClick={(e) => {
                              e.stopPropagation();
                              onUndoLocalPatch(patch.patchId, f.id);
                            }}
                            title="Hoàn tác bản sửa vừa ghi vào file local"
                            className="inline-flex items-center gap-1 rounded-full bg-amber-500/14 px-2 py-0.5 text-[10px] font-semibold text-amber-700 transition-colors hover:bg-amber-500/24 disabled:opacity-50 dark:text-amber-300"
                          >
                            {isUndoing ? (
                              <Loader2 className="h-2.5 w-2.5 animate-spin" />
                            ) : (
                              <RotateCcw className="h-2.5 w-2.5" />
                            )}
                            <span>Hoàn tác</span>
                          </button>
                        )}
                      </>
                    ) : (
                      <button
                        type="button"
                        disabled={isApplying}
                        onClick={(e) => {
                          e.stopPropagation();
                          onApplyLocalFix?.(f);
                        }}
                        title="Áp dụng bản sửa trực tiếp vào file trên máy (có thể hoàn tác)"
                        className="inline-flex items-center gap-1 rounded-full bg-emerald-500/14 px-2.5 py-0.5 text-[10px] font-semibold text-emerald-700 transition-colors hover:bg-emerald-500/24 disabled:opacity-50 dark:text-emerald-300"
                      >
                        {isApplying ? (
                          <Loader2 className="h-2.5 w-2.5 animate-spin" />
                        ) : (
                          <Wand2 className="h-2.5 w-2.5" />
                        )}
                        <span>{isApplying ? 'Đang áp dụng...' : 'Áp dụng sửa file'}</span>
                      </button>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </>
    )}
  </div>
);

const EmptyInspector: React.FC<{
  icon: React.ReactNode;
  title: string;
  sub: string;
}> = ({ icon, title, sub }) => (
  <div className="flex flex-col items-center justify-center rounded-xl bg-[var(--bg-surface-2)]/55 px-4 py-10 text-center">
    {icon}
    <div className="mt-2.5 text-xs font-semibold text-[var(--text-primary)]">{title}</div>
    <p className="mt-1 text-[11px] leading-relaxed text-[var(--text-muted)]">{sub}</p>
  </div>
);
