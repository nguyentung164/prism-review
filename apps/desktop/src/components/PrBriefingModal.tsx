import React, { useMemo } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Dna,
  FolderGit2,
  GitBranch,
  GitFork,
  GitPullRequest,
  Map as MapIcon,
  Radio,
  X
} from 'lucide-react';
import type { ReviewRun } from '@prism/shared';
import { computeMergeReadiness, fileBasename, healthScoreColor, RISK_META } from '../utils/format';
import { MergeReadinessStrip } from './MergeReadinessStrip';

interface PrBriefingModalProps {
  open: boolean;
  run: ReviewRun | null;
  onClose: () => void;
  onSelectCluster: (clusterName: string) => void;
  onSelectUnit: (unitId: string) => void;
  onJumpToFile: (filePath: string) => void;
}

export const PrBriefingModal: React.FC<PrBriefingModalProps> = ({
  open,
  run,
  onClose,
  onSelectCluster,
  onSelectUnit,
  onJumpToFile
}) => {
  const clusterStats = useMemo(() => {
    if (!run) return [];
    const pendingByUnit = new Map<string, number>();
    for (const f of run.findings) {
      if (f.decision === 'pending') {
        pendingByUnit.set(f.unitId, (pendingByUnit.get(f.unitId) ?? 0) + 1);
      }
    }

    const reviewableUnits = run.units.filter(
      (u) => !(u.riskTier === 'noise' || u.files.every((f) => f.isNoise))
    );

    if (run.clusters.length > 0) {
      return run.clusters
        .map((c) => {
          const units = reviewableUnits.filter((u) => c.unitIds.includes(u.id));
          const pending = units.reduce((acc, u) => acc + (pendingByUnit.get(u.id) ?? 0), 0);
          return {
            id: c.id,
            name: c.name,
            unitCount: units.length || c.unitIds.length,
            fileCount: c.fileCount,
            pendingCount: pending,
            maxRiskTier: c.maxRiskTier,
            additions: c.additions,
            deletions: c.deletions
          };
        })
        .sort(
          (a, b) =>
            RISK_META[a.maxRiskTier].order - RISK_META[b.maxRiskTier].order ||
            b.pendingCount - a.pendingCount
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
    for (const u of reviewableUnits) {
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
          b.pendingCount - a.pendingCount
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
      totalByUnit.set(f.unitId, (totalByUnit.get(f.unitId) ?? 0) + 1);
      if (f.decision === 'pending') {
        pendingByUnit.set(f.unitId, (pendingByUnit.get(f.unitId) ?? 0) + 1);
      }
    }
    const impactScore = (u: ReviewRun['units'][number]) => {
      const ext = u.blastRadius.filter((c) => !c.inPr).length;
      const pending = pendingByUnit.get(u.id) ?? 0;
      const total = totalByUnit.get(u.id) ?? u.findingCounts.total;
      return ext * 30 + pending * 8 + total * 3 + u.riskScore;
    };
    return [...reviewable]
      .sort((a, b) => impactScore(b) - impactScore(a))
      .slice(0, 5);
  }, [run]);

  const reviewableUnitCount = useMemo(() => {
    if (!run) return 0;
    const count = run.units.filter(
      (u) => !(u.riskTier === 'noise' || u.files.every((f) => f.isNoise))
    ).length;
    return count || run.summary.logicalUnits;
  }, [run]);

  const driftAxes = useMemo(
    () => (run ? run.consistencyMetrics.filter((m) => m.driftScore > 0).slice(0, 4) : []),
    [run]
  );

  const mergeGate = useMemo(() => (run ? computeMergeReadiness(run) : null), [run]);

  if (!open || !run) return null;

  const score = Math.max(0, Math.min(100, Math.round(run.summary.healthScore)));
  const scoreMeta = healthScoreColor(score);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
      onClick={onClose}
    >
      <div
        className="prism-modal animate-fade-slide-up flex max-h-[86vh] w-full max-w-4xl flex-col overflow-hidden rounded-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-start justify-between gap-4 border-b border-[var(--border-hairline)] px-5 py-4">
          <div className="flex min-w-0 items-start gap-3">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-cyan-500/15 text-cyan-700 dark:text-cyan-300">
              <MapIcon className="h-4.5 w-4.5" />
            </div>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="truncate text-sm font-semibold text-[var(--text-primary)]">
                  Bản đồ PR: {run.pr.number ? `#${run.pr.number} ` : ''}
                  {run.pr.title}
                </h2>
                <span
                  className={`rounded-full border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-2 py-0.5 font-mono text-[10.5px] font-bold tabular-nums ${scoreMeta.text}`}
                >
                  Điểm {score}/100 · {scoreMeta.label}
                </span>
              </div>
              <div className="mt-1 flex flex-wrap items-center gap-2 text-[11px] text-[var(--text-muted)]">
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
                  <span className="rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2 py-0 font-mono text-[10px] font-semibold text-emerald-700 dark:text-emerald-300">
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

        {/* Body */}
        <div className="flex-1 space-y-5 overflow-y-auto p-5">
          {/* 0. Merge Readiness Gate */}
          {mergeGate && <MergeReadinessStrip gate={mergeGate} />}

          {/* 1. Feature Clusters Grid */}
          <section>
            <div className="mb-2.5 flex items-center justify-between">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
                <FolderGit2 className="h-3.5 w-3.5 text-violet-700 dark:text-violet-300" />
                <span>Cụm tính năng (Bấm để lọc Sidebar)</span>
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
                    className="prism-card group flex flex-col gap-1.5 rounded-xl p-3 text-left transition-all hover:border-violet-500/45 hover:bg-[var(--bg-hover)]"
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
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
            {/* Top 5 Risk & Blast Radius Hotspots */}
            <section className="prism-card rounded-xl p-3.5">
              <div className="mb-2.5 flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
                <Radio className="h-3.5 w-3.5 text-rose-700 dark:text-rose-300" />
                <span>Top 5 Rủi ro &amp; Ảnh hưởng ngoài PR</span>
              </div>

              <div className="flex flex-col gap-1.5">
                {topHotspots.map((u) => {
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
                      className="group flex items-center justify-between gap-2 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-canvas)]/50 px-2.5 py-2 text-left transition-colors hover:border-violet-500/40 hover:bg-[var(--bg-hover)]"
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
                          <span className="font-mono tabular-nums">{u.findingCounts.total} lỗi</span>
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
                        className={`shrink-0 rounded-md border px-1.5 py-0.5 font-mono text-[10px] font-bold tabular-nums ${risk.pillClass}`}
                      >
                        {u.riskScore}
                      </span>
                    </button>
                  );
                })}
              </div>
            </section>

            {/* Repo DNA Duplicates & Consistency Drift Summary */}
            <section className="prism-card flex flex-col gap-3 rounded-xl p-3.5">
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
                    Không phát hiện constant, enum hoặc helper bị đẻ thừa trong PR này.
                  </p>
                ) : (
                  <div className="flex flex-col gap-1">
                    {run.duplicates.slice(0, 4).map((dup, idx) => (
                      <button
                        key={`${dup.newFilePath}-${dup.newSymbol}-${idx}`}
                        type="button"
                        onClick={() => {
                          onJumpToFile(dup.newFilePath);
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
                  </div>
                )}
              </div>

              <div className="border-t border-[var(--border-hairline)] pt-3">
                <div className="mb-2 flex items-center justify-between text-xs font-semibold text-[var(--text-primary)]">
                  <span className="inline-flex items-center gap-1.5">
                    <GitFork className="h-3.5 w-3.5 text-violet-700 dark:text-violet-300" />
                    Trục lệch chuẩn (Consistency Drift)
                  </span>
                  <span className="font-mono text-[10.5px] text-violet-700 tabular-nums dark:text-violet-300">
                    {driftAxes.length} trục
                  </span>
                </div>
                {driftAxes.length === 0 ? (
                  <p className="text-[11px] text-[var(--text-muted)]">
                    Code trong PR đồng nhất 100% với chuẩn Repo DNA.
                  </p>
                ) : (
                  <div className="flex flex-col gap-1.5">
                    {driftAxes.map((m) => (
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
            </section>
          </div>
        </div>
      </div>
    </div>
  );
};
