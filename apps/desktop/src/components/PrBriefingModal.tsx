import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Check,
  ChevronRight,
  Dna,
  Download,
  FolderGit2,
  GitBranch,
  GitFork,
  GitPullRequest,
  LayoutGrid,
  Loader2,
  Map as MapIcon,
  Network,
  Radio,
  X
} from 'lucide-react';
import type {
  ArchifyDiagramBundle,
  ArchitectureGraph,
  ReviewRun
} from '@prism/shared';
import { apiClient } from '../api/client';
import { computeMergeReadiness, fileBasename, healthScoreColor, RISK_META } from '../utils/format';
import { ArchitectureGraphView } from './ArchitectureGraphView';
import { MergeReadinessStrip } from './MergeReadinessStrip';
import { PrIssueCommentAction } from './PrIssueCommentAction';
import { PrMergeDiagnostics } from './PrMergeDiagnostics';
import { SlidingTabIndicator } from './motion/PrismMotion';

export type PrBriefingTab = 'overview' | 'graph';

export interface PrBriefingModalProps {
  open: boolean;
  run: ReviewRun | null;
  onClose: () => void;
  onSelectCluster: (clusterName: string) => void;
  onSelectUnit: (unitId: string) => void;
  onJumpToFile: (filePath: string, line?: number) => void;
  initialTab?: PrBriefingTab;
  embedded?: boolean;
  onPeekExternalFile?: (filePath: string, line: number, title?: string, subtitle?: string) => void;
  onOpenInEditor?: (filePath: string, line?: number) => void;
  editorLabel?: string;
}

function normalizeJumpFilePath(rawPath: string): string {
  return rawPath.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
}

function buildRunRevision(run: ReviewRun | null): string {
  if (!run) return '';
  let pending = 0;
  let accepted = 0;
  let dismissed = 0;
  let fp = 0;
  let hash = 2166136261;
  for (const f of run.findings) {
    if (!f.shadow) {
      if (f.decision === 'pending') pending++;
      else if (f.decision === 'accepted') accepted++;
      else if (f.decision === 'dismissed') dismissed++;
      else if (f.decision === 'false-positive') fp++;
    }
    const token = `${f.id}:${f.decision}:${f.shadow ? 1 : 0}`;
    for (let i = 0; i < token.length; i++) {
      hash ^= token.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
  }
  return `${run.id}:${run.status}:${run.completedAt ?? ''}:${run.findings.length}:${pending}/${accepted}/${dismissed}/${fp}:${(hash >>> 0).toString(36)}`;
}

export const PrBriefingModal: React.FC<PrBriefingModalProps> = ({
  open,
  run,
  onClose,
  onSelectCluster,
  onSelectUnit,
  onJumpToFile,
  initialTab = 'overview',
  embedded = false,
  onPeekExternalFile,
  onOpenInEditor,
  editorLabel
}) => {
  const [activeTab, setActiveTab] = useState<PrBriefingTab>(initialTab);
  const [showAllDuplicates, setShowAllDuplicates] = useState(false);
  const [fetchedGraph, setFetchedGraph] = useState<{
    runId: string;
    revision: string;
    graph: ArchitectureGraph;
  } | null>(() => {
    const cached = run ? apiClient.peekArchifyBundle(run.id) : null;
    const rev = buildRunRevision(run);
    return cached && run ? { runId: run.id, revision: rev, graph: cached.architecture } : null;
  });
  const [fetchedArchifyBundle, setFetchedArchifyBundle] = useState<{
    runId: string;
    revision: string;
    bundle: ArchifyDiagramBundle;
  } | null>(() => {
    const cached = run ? apiClient.peekArchifyBundle(run.id) : null;
    const rev = buildRunRevision(run);
    return cached && run ? { runId: run.id, revision: rev, bundle: cached } : null;
  });
  const [graphLoading, setGraphLoading] = useState(false);

  const runRevision = useMemo(() => buildRunRevision(run), [run]);
  const prevRunIdRef = useRef<string | null>(run?.id ?? null);
  const prevRunRevisionRef = useRef<string>(runRevision);
  const fetchedGraphRevRef = useRef<string | null>(fetchedGraph?.revision ?? null);
  const archifyFailedRevRef = useRef<string | null>(null);

  const handleNormalizedJumpToFile = useCallback(
    (filePath: string, line?: number) => {
      onJumpToFile(normalizeJumpFilePath(filePath), line);
    },
    [onJumpToFile]
  );

  // Sync active tab with initialTab whenever modal opens
  useEffect(() => {
    if (open) {
      setActiveTab(initialTab);
    }
  }, [open, initialTab]);

  // Reset local modal state cleanly when run.id changes or run revision mutates (e.g. AI completion / finding triage)
  useEffect(() => {
    const nextRunId = run?.id ?? null;
    if (prevRunIdRef.current !== nextRunId) {
      prevRunIdRef.current = nextRunId;
      prevRunRevisionRef.current = runRevision;
      fetchedGraphRevRef.current = null;
      archifyFailedRevRef.current = null;
      setShowAllDuplicates(false);
      setFetchedArchifyBundle(null);
      setFetchedGraph(null);
      setGraphLoading(false);
      return;
    }

    if (nextRunId && prevRunRevisionRef.current && prevRunRevisionRef.current !== runRevision) {
      prevRunRevisionRef.current = runRevision;
      apiClient.invalidateRunCaches(nextRunId);
      fetchedGraphRevRef.current = null;
      archifyFailedRevRef.current = null;
      setFetchedArchifyBundle(null);
      setFetchedGraph(null);
    }
  }, [run?.id, runRevision]);

  // Lazily fetch Archify Pro Multi-Diagram Bundle when opening Graph/Archify tab
  useEffect(() => {
    if (!open || !run || activeTab !== 'graph') return;
    if (fetchedArchifyBundle?.runId === run.id && fetchedArchifyBundle.revision === runRevision) {
      return;
    }
    if (archifyFailedRevRef.current === runRevision && fetchedGraphRevRef.current === runRevision) {
      return;
    }

    const cachedBundle = apiClient.peekArchifyBundle(run.id);
    if (cachedBundle && cachedBundle.architecture && Array.isArray(cachedBundle.architecture.nodes)) {
      setFetchedArchifyBundle({ runId: run.id, revision: runRevision, bundle: cachedBundle });
      setFetchedGraph({ runId: run.id, revision: runRevision, graph: cachedBundle.architecture });
      fetchedGraphRevRef.current = runRevision;
      setGraphLoading(false);
      return;
    }

    let cancelled = false;
    setGraphLoading(true);

    apiClient
      .getArchifyBundle(run.id)
      .then((bundle) => {
        if (
          !cancelled &&
          bundle &&
          bundle.architecture &&
          Array.isArray(bundle.architecture.nodes)
        ) {
          setFetchedArchifyBundle({ runId: run.id, revision: runRevision, bundle });
          setFetchedGraph({ runId: run.id, revision: runRevision, graph: bundle.architecture });
          fetchedGraphRevRef.current = runRevision;
        }
      })
      .catch(async () => {
        archifyFailedRevRef.current = runRevision;
        // Fallback: if older engine doesn't serve /archify yet, try /architecture-graph once
        if (cancelled || run.architectureGraph || fetchedGraphRevRef.current === runRevision) return;
        try {
          const data = await apiClient.getArchitectureGraph(run.id);
          if (!cancelled && data && Array.isArray(data.nodes) && Array.isArray(data.edges)) {
            fetchedGraphRevRef.current = runRevision;
            setFetchedGraph({ runId: run.id, revision: runRevision, graph: data });
          }
        } catch {
          // Gracefully degrade to client-side synthesized fallback in ArchitectureGraphView
        }
      })
      .finally(() => {
        if (!cancelled) {
          setGraphLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [open, run, runRevision, activeTab, fetchedArchifyBundle?.runId, fetchedArchifyBundle?.revision]);

  const resolvedArchifyBundle = useMemo<ArchifyDiagramBundle | null>(() => {
    if (!run) return null;
    if (fetchedArchifyBundle?.runId === run.id && fetchedArchifyBundle.revision === runRevision) {
      return fetchedArchifyBundle.bundle;
    }
    return apiClient.peekArchifyBundle(run.id);
  }, [run, runRevision, fetchedArchifyBundle]);

  const resolvedGraph = useMemo<ArchitectureGraph | null>(() => {
    if (!run) return null;
    if (resolvedArchifyBundle?.architecture) return resolvedArchifyBundle.architecture;
    if (run.architectureGraph) return run.architectureGraph;
    if (fetchedGraph?.runId === run.id && fetchedGraph.revision === runRevision) {
      return fetchedGraph.graph;
    }
    return null;
  }, [run, runRevision, resolvedArchifyBundle, fetchedGraph]);

  // Only badge real breaking architecture alerts (compiler-broken external callers + circular cycles),
  // NOT benign external references so touching a shared component never flashes a false red alarm.
  const graphAlertBadgeCount = useMemo(() => {
    if (!run) return 0;
    const brokenExtFiles = new Set<string>();
    for (const u of run.units) {
      for (const c of u.blastRadius) {
        if (!c.inPr && c.compilerBroken && c.filePath) {
          brokenExtFiles.add(normalizeJumpFilePath(c.filePath));
        }
      }
    }
    const circularKeys = new Set<string>();
    for (const f of run.findings) {
      if (f.shadow || f.decision === 'dismissed' || f.decision === 'false-positive') continue;
      if (f.ruleId === 'hygiene-circular-dependency') {
        circularKeys.add(f.message || f.title || f.id);
      }
    }
    if (circularKeys.size > 0 || brokenExtFiles.size > 0) {
      return brokenExtFiles.size + circularKeys.size;
    }
    if (resolvedGraph) {
      const extStats = resolvedGraph.stats as ArchitectureGraph['stats'] & {
        circularCycleCount?: number;
      };
      return extStats.circularCycleCount ?? resolvedGraph.stats.circularEdgeCount ?? 0;
    }
    return 0;
  }, [run, resolvedGraph]);

  const clusterStats = useMemo(() => {
    if (!run) return [];
    const pendingByUnit = new Map<string, number>();
    for (const f of run.findings) {
      if (!f.shadow && f.decision === 'pending') {
        pendingByUnit.set(f.unitId, (pendingByUnit.get(f.unitId) ?? 0) + 1);
      }
    }

    const reviewableUnits = run.units.filter(
      (u) => !(u.riskTier === 'noise' || u.files.every((f) => f.isNoise))
    );
    const activeUnits = reviewableUnits.length > 0 ? reviewableUnits : run.units;
    const activeUnitById = new Map(activeUnits.map((u) => [u.id, u]));

    if (run.clusters.length > 0) {
      return run.clusters
        .map((c) => {
          const units = c.unitIds
            .map((id) => activeUnitById.get(id))
            .filter((u): u is ReviewRun['units'][number] => Boolean(u));
          if (units.length === 0) return null;

          const pending = units.reduce((acc, u) => acc + (pendingByUnit.get(u.id) ?? 0), 0);
          const fileCount = units.reduce((acc, u) => acc + u.files.length, 0);
          const additions = units.reduce((acc, u) => acc + u.totalAdditions, 0);
          const deletions = units.reduce((acc, u) => acc + u.totalDeletions, 0);
          let maxRiskTier = units[0].riskTier;
          for (const u of units) {
            if (RISK_META[u.riskTier].order < RISK_META[maxRiskTier].order) {
              maxRiskTier = u.riskTier;
            }
          }
          return {
            id: c.id,
            name: c.name,
            unitCount: units.length,
            fileCount,
            pendingCount: pending,
            maxRiskTier,
            additions,
            deletions
          };
        })
        .filter((item): item is NonNullable<typeof item> => item !== null)
        .sort(
          (a, b) =>
            RISK_META[a.maxRiskTier].order - RISK_META[b.maxRiskTier].order ||
            b.pendingCount - a.pendingCount ||
            b.unitCount - a.unitCount
        );
    }

    // Fallback grouping directly from reviewable units
    const map = new Map<
      string,
      {
        unitCount: number;
        fileCount: number;
        pendingCount: number;
        maxRiskTier: ReviewRun['units'][number]['riskTier'];
        additions: number;
        deletions: number;
      }
    >();
    for (const u of activeUnits) {
      const key = u.featureCluster || 'other';
      const cur = map.get(key) ?? {
        unitCount: 0,
        fileCount: 0,
        pendingCount: 0,
        maxRiskTier: u.riskTier,
        additions: 0,
        deletions: 0
      };
      cur.unitCount++;
      cur.fileCount += u.files.length;
      cur.pendingCount += pendingByUnit.get(u.id) ?? 0;
      if (RISK_META[u.riskTier].order < RISK_META[cur.maxRiskTier].order) {
        cur.maxRiskTier = u.riskTier;
      }
      cur.additions += u.totalAdditions;
      cur.deletions += u.totalDeletions;
      map.set(key, cur);
    }
    return Array.from(map.entries())
      .map(([name, st]) => ({ id: name, name, ...st }))
      .sort(
        (a, b) =>
          RISK_META[a.maxRiskTier].order - RISK_META[b.maxRiskTier].order ||
          b.pendingCount - a.pendingCount ||
          b.unitCount - a.unitCount
      );
  }, [run]);

  const topHotspots = useMemo(() => {
    if (!run) return [];
    const reviewable = run.units.filter(
      (u) => !(u.riskTier === 'noise' || u.files.every((f) => f.isNoise))
    );
    const pendingByUnit = new Map<string, number>();
    const totalByUnit = new Map<string, number>();
    for (const f of run.findings) {
      if (f.shadow || f.decision === 'dismissed' || f.decision === 'false-positive') continue;
      totalByUnit.set(f.unitId, (totalByUnit.get(f.unitId) ?? 0) + 1);
      if (f.decision === 'pending') {
        pendingByUnit.set(f.unitId, (pendingByUnit.get(f.unitId) ?? 0) + 1);
      }
    }
    const impactScore = (u: ReviewRun['units'][number]) => {
      const ext = u.blastRadius.filter((c) => !c.inPr).length;
      const pending = pendingByUnit.get(u.id) ?? 0;
      const total = totalByUnit.get(u.id) ?? 0;
      return ext * 30 + pending * 8 + total * 3 + u.riskScore;
    };
    return [...reviewable]
      .sort((a, b) => impactScore(b) - impactScore(a))
      .slice(0, 5)
      .map((unit) => ({
        unit,
        liveFindingCount: totalByUnit.get(unit.id) ?? 0
      }));
  }, [run]);

  const reviewableUnitCount = useMemo(() => {
    if (!run) return 0;
    const count = run.units.filter(
      (u) => !(u.riskTier === 'noise' || u.files.every((f) => f.isNoise))
    ).length;
    return count || run.summary.logicalUnits;
  }, [run]);

  const allDriftAxes = useMemo(
    () => (run ? run.consistencyMetrics.filter((m) => m.driftScore > 0) : []),
    [run]
  );

  const mergeGate = useMemo(() => (run ? computeMergeReadiness(run) : null), [run, runRevision]);

  if (!open || !run) return null;

  const score = Math.max(0, Math.min(100, Math.round(run.summary.healthScore)));
  const scoreMeta = healthScoreColor(score);

  const contentNode = (
    <>
      {/* Header: Slim 1-Row 40px Sub-Tab Bar in embedded page mode (no duplicate PR title / ← Code Diff); full header in modal mode */}
      {embedded ? (
        <div className="flex min-h-[42px] shrink-0 flex-wrap items-center justify-between gap-2 bg-[var(--bg-elevated)]/75 px-3.5 py-1.5 sm:px-5">
          <div
            role="tablist"
            data-ui-guide="briefing-subtabs"
            aria-label="Chế độ hiểu nhanh PR"
            className="inline-flex max-w-full items-center gap-0.5 rounded-xl bg-[var(--bg-canvas)]/70 p-0.5 sm:gap-1"
          >
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'overview'}
              onClick={() => setActiveTab('overview')}
              className={`relative inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-semibold transition-colors ${
                activeTab === 'overview'
                  ? 'text-[var(--text-primary)]'
                  : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
              }`}
            >
              {activeTab === 'overview' && (
                <SlidingTabIndicator
                  layoutId="pr-briefing-tab"
                  className="rounded-lg bg-[var(--bg-surface)] shadow-xs"
                />
              )}
              <LayoutGrid className="relative z-10 h-3.5 w-3.5 text-cyan-600 dark:text-cyan-300" />
              <span className="relative z-10 whitespace-nowrap">
                Tổng quan<span className="hidden md:inline"> PR</span>
              </span>
            </button>

            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'graph'}
              onClick={() => setActiveTab('graph')}
              className={`relative inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-semibold transition-colors ${
                activeTab === 'graph'
                  ? 'text-[var(--text-primary)]'
                  : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
              }`}
            >
              {activeTab === 'graph' && (
                <SlidingTabIndicator
                  layoutId="pr-briefing-tab"
                  className="rounded-lg bg-[var(--bg-surface)] shadow-xs"
                />
              )}
              <Network className="relative z-10 h-3.5 w-3.5 text-violet-600 dark:text-violet-300" />
              <span className="relative z-10 whitespace-nowrap">
                Archify<span className="hidden md:inline"> Studio</span>
              </span>
              {graphAlertBadgeCount > 0 && (
                <span
                  title={`${graphAlertBadgeCount} cảnh báo kiến trúc (vỡ build ngoài PR / vòng lặp Circular)`}
                  className="relative z-10 rounded-full bg-rose-500/18 px-1.5 py-0 font-mono text-[10px] font-bold text-rose-700 tabular-nums dark:text-rose-300"
                >
                  {graphAlertBadgeCount}
                </span>
              )}
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-2 text-[11px] text-[var(--text-muted)]">
            {(activeTab !== 'overview' || mergeGate?.recommendation === 'ready') && (
              <span
                data-ui-guide="summary-health-gauge"
                className={`rounded-full bg-[var(--bg-surface)] px-2 py-0.5 font-mono text-[10.5px] font-bold tabular-nums ${scoreMeta.text}`}
              >
                Điểm review {score}/100
              </span>
            )}
            <span className="hidden font-mono tabular-nums md:inline">
              {run.summary.totalFiles} file → {reviewableUnitCount} nhóm
              {run.summary.noiseFilesCollapsed > 0
                ? ` (${run.summary.noiseFilesCollapsed} nhiễu)`
                : ''}
            </span>
            {run.deltaSummary && (
              <span
                data-ui-guide="summary-delta-pill"
                className="hidden rounded-full bg-emerald-500/12 px-2 py-0.5 font-mono text-[10px] font-semibold text-emerald-700 tabular-nums dark:text-emerald-300 xl:inline"
              >
                ✓ Sửa {run.deltaSummary.fixed} · Còn {run.deltaSummary.persisted} · +
                {run.deltaSummary.added} mới
              </span>
            )}
          </div>
        </div>
      ) : (
        <div className="flex flex-col gap-3 bg-[var(--bg-elevated)]/65 px-5 py-4">
          <div className="flex items-start justify-between gap-4">
            <div className="flex min-w-0 items-center gap-3">
              <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-cyan-500/15 text-cyan-700 dark:text-cyan-300">
                <MapIcon className="h-4 w-4" />
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex min-w-0 items-center gap-2">
                  <h2 className="min-w-0 truncate text-sm font-semibold text-[var(--text-primary)]">
                    Bản đồ PR: {run.pr.number ? `#${run.pr.number} ` : ''}
                    {run.pr.title}
                  </h2>
                  <span
                    className={`shrink-0 rounded-full bg-[var(--bg-surface)] px-2 py-0.5 font-mono text-[10.5px] font-bold tabular-nums ${scoreMeta.text}`}
                  >
                    Điểm {score}/100 · {scoreMeta.label}
                  </span>
                </div>
                <div className="mt-0.5 flex flex-wrap items-center gap-2 text-[11px] text-[var(--text-muted)]">
                  <span className="inline-flex items-center gap-1">
                    <GitPullRequest className="h-3 w-3 text-violet-700 dark:text-violet-300" />
                    @{run.pr.author}
                  </span>
                  <span>·</span>
                  <span className="inline-flex items-center gap-1 font-mono text-[10.5px]">
                    <GitBranch className="h-3 w-3" />
                    {run.pr.headRef} → {run.pr.baseRef}
                  </span>
                  <span>·</span>
                  <span className="font-mono tabular-nums">
                    {run.summary.totalFiles} file → {reviewableUnitCount} nhóm (
                    {run.summary.noiseFilesCollapsed} nhiễu)
                  </span>
                  {run.deltaSummary && (
                    <span className="rounded-full bg-emerald-500/12 px-2 py-0 font-mono text-[10px] font-semibold text-emerald-700 dark:text-emerald-300">
                      ✓ Sửa {run.deltaSummary.fixed} · Còn {run.deltaSummary.persisted} · +
                      {run.deltaSummary.added} mới
                    </span>
                  )}
                </div>
              </div>
            </div>

            <button
              type="button"
              onClick={onClose}
              className="rounded-lg p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          {/* Borderless Tonal Segmented Tab Bar */}
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-2">
            <div
              data-ui-guide="briefing-subtabs"
              className="inline-flex items-center gap-1 rounded-xl bg-[var(--bg-canvas)]/70 p-1"
            >
              <button
                type="button"
                onClick={() => setActiveTab('overview')}
                className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition-all ${
                  activeTab === 'overview'
                    ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs'
                    : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                }`}
              >
                <LayoutGrid className="h-3.5 w-3.5 text-cyan-600 dark:text-cyan-300" />
                <span>Tổng quan PR</span>
              </button>

              <button
                type="button"
                onClick={() => setActiveTab('graph')}
                className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition-all ${
                  activeTab === 'graph'
                    ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs'
                    : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                }`}
              >
                <Network className="h-3.5 w-3.5 text-violet-600 dark:text-violet-300" />
                <span>Archify Studio · Kiến trúc &amp; Blast Radius</span>
                {graphAlertBadgeCount > 0 && (
                  <span
                    title={`${graphAlertBadgeCount} cảnh báo kiến trúc (vỡ build ngoài PR / vòng lặp Circular)`}
                    className="rounded-full bg-rose-500/18 px-1.5 py-0 font-mono text-[10px] font-bold text-rose-700 tabular-nums dark:text-rose-300"
                  >
                    {graphAlertBadgeCount}
                  </span>
                )}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Body */}
      <div
        className={
          embedded
            ? 'flex-1 overflow-y-auto px-4 py-4 sm:px-6'
            : 'flex-1 overflow-y-auto p-5'
        }
      >
          {activeTab === 'graph' ? (
            <ArchitectureGraphView
              run={run}
              graph={resolvedGraph}
              archifyBundle={resolvedArchifyBundle}
              loading={graphLoading}
              editorLabel={editorLabel}
              onSelectUnit={(unitId) => {
                onSelectUnit(unitId);
                onClose();
              }}
              onJumpToFile={(filePath) => {
                handleNormalizedJumpToFile(filePath);
                onClose();
              }}
              onPeekExternalFile={onPeekExternalFile}
              onOpenInEditor={onOpenInEditor}
            />
          ) : (
            <div className="space-y-5">
              {mergeGate && (
                <MergeReadinessStrip
                  gate={mergeGate}
                  focusIssues
                  action={<PrIssueCommentAction key={run.id} run={run} gate={mergeGate} />}
                  renderDetails={(check) => (
                    <PrMergeDiagnostics
                      key={`${run.id}-${check.id}`}
                      run={run}
                      checkId={check.id}
                      onOpenLocation={({ filePath, line, code, message }) => {
                        const path = normalizeJumpFilePath(filePath);
                        const changed = run.units.some((unit) =>
                          unit.files.some((file) => normalizeJumpFilePath(file.path) === path)
                        );
                        if (changed) {
                          handleNormalizedJumpToFile(path, line);
                          onClose();
                        } else if (onPeekExternalFile) {
                          onPeekExternalFile(path, line, code ?? fileBasename(path), message);
                        } else {
                          onOpenInEditor?.(path, line);
                        }
                      }}
                    />
                  )}
                />
              )}

              <details className="group/context">
                <summary className="flex w-fit cursor-pointer list-none items-center gap-1.5 rounded-lg bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] [&::-webkit-details-marker]:hidden">
                  <ChevronRight aria-hidden="true" className="h-3.5 w-3.5 transition-transform group-open/context:rotate-90" />
                  Bối cảnh PR
                </summary>
                <div className="mt-3 space-y-4">
                  {/* 1. Feature Clusters Grid */}
                  <section>
                    <div className="mb-2.5 flex items-center justify-between">
                      <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
                        <FolderGit2 className="h-3.5 w-3.5 text-violet-700 dark:text-violet-300" />
                        <span>Cụm tính năng</span>
                      </div>
                      <span className="font-mono text-[11px] text-[var(--text-muted)] tabular-nums">
                        {clusterStats.length} cluster
                      </span>
                    </div>

                    <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
                      {clusterStats.map((c) => {
                        const risk = RISK_META[c.maxRiskTier];
                        return (
                          <button
                            key={c.id}
                            type="button"
                            onClick={() => {
                              onSelectCluster(c.name);
                              onClose();
                            }}
                            className="prism-card group flex flex-col gap-1.5 rounded-xl p-3 text-left transition-all hover:bg-[var(--bg-surface-2)]/75"
                          >
                            <div className="flex items-center justify-between gap-2">
                              <div className="flex min-w-0 items-center gap-1.5">
                                <span className={`h-2 w-2 shrink-0 rounded-full ${risk.dotClass}`} />
                                <span className="truncate font-mono text-xs font-semibold text-[var(--text-primary)]">
                                  {c.name}
                                </span>
                              </div>
                              {c.pendingCount > 0 && (
                                <span className="shrink-0 rounded-full bg-amber-500/18 px-1.5 py-0.5 font-mono text-[10px] font-bold text-amber-700 tabular-nums dark:text-amber-300">
                                  {c.pendingCount} chờ
                                </span>
                              )}
                            </div>
                            <div className="flex items-center justify-between font-mono text-[10.5px] text-[var(--text-muted)] tabular-nums">
                              <span>
                                {c.unitCount} nhóm · {c.fileCount} file
                              </span>
                              <span>
                                <span className="text-emerald-700 dark:text-emerald-400">+{c.additions}</span>{' '}
                                <span className="text-rose-700 dark:text-rose-400">-{c.deletions}</span>
                              </span>
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  </section>

                  {/* 2. Bottom 2-Column Split: Top 5 Hotspots & Repo DNA/Drift Summary */}
                  <div className={`grid grid-cols-1 gap-4 ${run.duplicates.length || allDriftAxes.length ? 'lg:grid-cols-2' : ''}`}>
                    {/* Top 5 Risk & Blast Radius Hotspots */}
                    <section className="prism-card rounded-xl p-3.5">
                      <div className="mb-2.5 flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
                        <Radio className="h-3.5 w-3.5 text-rose-700 dark:text-rose-300" />
                        <span>Top 5 Rủi ro &amp; Ảnh hưởng ngoài PR</span>
                      </div>

                      <div className="flex flex-col gap-1.5">
                        {topHotspots.map(({ unit: u, liveFindingCount }) => {
                          const risk = RISK_META[u.riskTier];
                          const extCallers = u.blastRadius.filter((c) => !c.inPr).length;
                          return (
                            <button
                              key={u.id}
                              type="button"
                              onClick={() => {
                                onSelectUnit(u.id);
                                onClose();
                              }}
                              className="group flex items-center justify-between gap-2 rounded-lg bg-[var(--bg-canvas)]/55 px-2.5 py-2 text-left transition-colors hover:bg-[var(--bg-hover)]"
                            >
                              <div className="min-w-0 flex-1">
                                <div className="flex items-center gap-1.5">
                                  <span className={`h-2 w-2 shrink-0 rounded-full ${risk.dotClass}`} />
                                  <span className="truncate text-xs font-semibold text-[var(--text-primary)]">
                                    {u.name}
                                  </span>
                                </div>
                                <div className="mt-0.5 flex items-center gap-1.5 text-[10px] text-[var(--text-muted)]">
                                  <span className="font-mono">{u.featureCluster}</span>
                                  <span>·</span>
                                  <span className="font-mono tabular-nums">{liveFindingCount} lỗi</span>
                                  {extCallers > 0 && (
                                    <>
                                      <span>·</span>
                                      <span className="inline-flex items-center gap-0.5 font-semibold text-rose-700 dark:text-rose-300">
                                        <AlertTriangle className="h-2.5 w-2.5" />
                                        {extCallers} ngoài PR
                                      </span>
                                    </>
                                  )}
                                </div>
                              </div>
                              <span
                                className={`shrink-0 rounded-md px-1.5 py-0.5 font-mono text-[10px] font-bold tabular-nums ${risk.pillClass}`}
                              >
                                {u.riskScore}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    </section>

                    {/* Repo DNA Duplicates & Consistency Drift Summary */}
                    {(run.duplicates.length > 0 || allDriftAxes.length > 0) && <section className="prism-card flex flex-col gap-3 rounded-xl p-3.5">
                      <div>
                        <div className="mb-2 flex items-center justify-between text-xs font-semibold text-[var(--text-primary)]">
                          <span className="inline-flex items-center gap-1.5">
                            <Dna className="h-3.5 w-3.5 text-amber-700 dark:text-amber-300" />
                            Trùng lặp Repo DNA
                          </span>
                          <span className="font-mono text-[10.5px] text-amber-700 tabular-nums dark:text-amber-300">
                            {run.duplicates.length} mục
                          </span>
                        </div>
                        {run.duplicates.length === 0 ? (
                          <p className="text-[11px] text-[var(--text-muted)]">
                            Không phát hiện constant, enum hoặc helper bị trùng lặp trong PR này.
                          </p>
                        ) : (
                          <div className="flex flex-col gap-1">
                            {(showAllDuplicates ? run.duplicates : run.duplicates.slice(0, 4)).map((dup, idx) => (
                              <button
                                key={`${dup.newFilePath}-${dup.newSymbol}-${idx}`}
                                type="button"
                                onClick={() => {
                                  handleNormalizedJumpToFile(dup.newFilePath);
                                  onClose();
                                }}
                                className="group flex items-center justify-between gap-2 rounded-lg bg-[var(--bg-canvas)]/55 px-2.5 py-1.5 text-left text-[11px] transition-colors hover:bg-[var(--bg-hover)]"
                              >
                                <div className="flex min-w-0 items-center gap-1.5 font-mono">
                                  <span className="truncate font-semibold text-amber-700 dark:text-amber-300">
                                    {dup.newSymbol}
                                  </span>
                                  <ArrowRight className="h-3 w-3 shrink-0 text-[var(--text-muted)]" />
                                  <span className="truncate text-emerald-700 dark:text-emerald-300">
                                    {fileBasename(dup.existingAsset.filePath)}
                                  </span>
                                </div>
                                <span className="shrink-0 font-mono text-[10px] font-bold text-amber-700 tabular-nums dark:text-amber-300">
                                  {Math.round(dup.similarity * 100)}%
                                </span>
                              </button>
                            ))}
                            {run.duplicates.length > 4 && (
                              <button
                                type="button"
                                onClick={() => setShowAllDuplicates((v) => !v)}
                                className="mt-0.5 self-start rounded-md px-2 py-0.5 font-mono text-[10.5px] font-semibold text-amber-700 transition-colors hover:bg-amber-500/12 dark:text-amber-300"
                              >
                                {showAllDuplicates
                                  ? 'Thu gọn danh sách trùng lặp'
                                  : `+${run.duplicates.length - 4} mục khác (xem tất cả ${run.duplicates.length})`}
                              </button>
                            )}
                          </div>
                        )}
                      </div>

                      <div className="pt-2">
                        <div className="mb-2 flex items-center justify-between text-xs font-semibold text-[var(--text-primary)]">
                          <span className="inline-flex items-center gap-1.5">
                            <GitFork className="h-3.5 w-3.5 text-violet-700 dark:text-violet-300" />
                            Trục lệch chuẩn (Consistency Drift)
                          </span>
                          <span className="font-mono text-[10.5px] text-violet-700 tabular-nums dark:text-violet-300">
                            {allDriftAxes.length} trục
                          </span>
                        </div>
                        {allDriftAxes.length === 0 ? (
                          <p className="text-[11px] text-[var(--text-muted)]">
                            Code trong PR đồng nhất 100% với chuẩn Repo DNA.
                          </p>
                        ) : (
                          <div className="flex flex-col gap-1.5">
                            {allDriftAxes.map((m) => (
                              <div
                                key={m.id}
                                className="flex items-center justify-between gap-2 rounded-lg bg-[var(--bg-canvas)]/55 px-2.5 py-1.5 text-[11px]"
                              >
                                <div className="min-w-0">
                                  <span className="font-medium text-[var(--text-primary)]">{m.name}</span>
                                  <span className="ml-1.5 text-[10px] text-[var(--text-muted)]">
                                    Chuẩn: <code className="font-mono">{m.canonicalLabel}</code>
                                  </span>
                                </div>
                                <span className="shrink-0 rounded-full bg-violet-500/18 px-2 py-0 font-mono text-[10px] font-bold text-violet-700 tabular-nums dark:text-violet-300">
                                  Lệch {m.driftScore}%
                                </span>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    </section>}
                  </div>
                </div>
              </details>
            </div>
          )}
      </div>
    </>
  );

  if (embedded) {
    return (
      <main
        aria-label={`Bản đồ PR: ${run.pr.title}`}
        className="prism-page-enter flex min-h-0 flex-1 flex-col overflow-hidden bg-[var(--bg-canvas)]"
      >
        {contentNode}
      </main>
    );
  }

  return (
    <div
      className="fixed inset-0 z-[45] flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={`Bản đồ PR: ${run.pr.title}`}
        className={`prism-modal animate-fade-slide-up flex max-h-[88vh] w-full flex-col overflow-hidden rounded-2xl transition-[max-width] duration-200 ${
          activeTab === 'graph' ? 'max-w-6xl' : 'max-w-4xl'
        }`}
        onClick={(e) => e.stopPropagation()}
      >
        {contentNode}
      </div>
    </div>
  );
};
