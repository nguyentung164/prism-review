import React, { useMemo, useState } from 'react';
import { AlertTriangle, GitBranch, Loader2, Network, ZoomIn, ZoomOut } from 'lucide-react';
import type { ArchifyDiagramBundle, ReviewRun } from '@prism/shared';

interface ArchitectureTabProps {
  run: ReviewRun | null;
  bundle: ArchifyDiagramBundle | null;
  loading: boolean;
}

export const ArchitectureTab: React.FC<ArchitectureTabProps> = ({ run, bundle, loading }) => {
  const [zoom, setZoom] = useState(1);

  const groupedByLayer = useMemo(() => {
    if (!bundle) return [];
    const map = new Map<string, typeof bundle.architecture.nodes>();
    for (const node of bundle.architecture.nodes) {
      const key = node.isExternal ? 'Ngoài PR (Blast Radius)' : node.lane;
      const list = map.get(key) ?? [];
      list.push(node);
      map.set(key, list);
    }
    return [...map.entries()];
  }, [bundle]);

  if (!run) {
    return (
      <div className="px-4 py-12 text-center text-sm text-[var(--text-muted)]">
        Chọn một phiên Review ở tab <strong>Inbox</strong> để xem Sơ đồ Kiến trúc &amp; Blast Radius.
      </div>
    );
  }

  if (loading && !bundle) {
    return (
      <div className="flex flex-col items-center justify-center gap-3 py-16 text-xs text-[var(--text-muted)]">
        <Loader2 className="h-6 w-6 animate-spin text-violet-500" />
        <span>Đang dựng Sơ đồ Kiến trúc…</span>
      </div>
    );
  }

  if (!bundle) {
    return (
      <div className="px-4 py-12 text-center text-sm text-[var(--text-muted)]">
        Không có dữ liệu Sơ đồ Kiến trúc cho phiên này.
      </div>
    );
  }

  const { stats, edges, nodes } = bundle.architecture;
  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const riskEdges = edges.filter(
    (e) => e.kind === 'circular' || e.kind === 'cross-feature' || e.kind === 'blast-radius'
  );

  return (
    <div className="mx-auto max-w-4xl space-y-4 px-4 py-4">
      {/* Architecture Stats Strip */}
      <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
        <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
          <div className="text-[11px] text-[var(--text-muted)]">Node trong PR</div>
          <div className="mt-0.5 font-mono text-lg font-bold text-[var(--text-primary)]">
            {stats.prNodeCount}
          </div>
        </div>
        <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
          <div className="text-[11px] text-[var(--text-muted)]">Ảnh hưởng ngoài PR</div>
          <div className="mt-0.5 font-mono text-lg font-bold text-amber-600 dark:text-amber-400">
            {stats.externalImpactCount}
          </div>
        </div>
        <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
          <div className="text-[11px] text-[var(--text-muted)]">Vòng lặp Circular</div>
          <div className="mt-0.5 font-mono text-lg font-bold text-rose-600 dark:text-rose-400">
            {stats.circularEdgeCount}
          </div>
        </div>
        <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
          <div className="text-[11px] text-[var(--text-muted)]">Cross-Feature</div>
          <div className="mt-0.5 font-mono text-lg font-bold text-violet-600 dark:text-violet-400">
            {stats.crossFeatureEdgeCount}
          </div>
        </div>
      </div>

      {/* Risk Edges List */}
      {riskEdges.length > 0 && (
        <div className="space-y-2 rounded-2xl border border-rose-500/25 bg-[var(--bg-surface)] p-4">
          <div className="flex items-center gap-2 text-xs font-bold text-rose-600 dark:text-rose-300">
            <AlertTriangle className="h-4 w-4" />
            <span>Cảnh báo phụ thuộc &amp; Blast Radius ({riskEdges.length})</span>
          </div>
          <div className="space-y-1.5">
            {riskEdges.slice(0, 20).map((edge) => {
              const src = nodeById.get(edge.source);
              const dst = nodeById.get(edge.target);
              return (
                <div
                  key={edge.id}
                  className="flex flex-wrap items-center gap-1.5 rounded-xl bg-[var(--bg-canvas)]/70 px-3 py-2 text-xs"
                >
                  <span
                    className={`rounded px-1.5 py-0.5 font-mono text-[10px] font-bold uppercase ${
                      edge.kind === 'circular'
                        ? 'bg-rose-500/18 text-rose-600 dark:text-rose-300'
                        : edge.kind === 'blast-radius'
                          ? 'bg-amber-500/18 text-amber-700 dark:text-amber-300'
                          : 'bg-violet-500/18 text-violet-700 dark:text-violet-300'
                    }`}
                  >
                    {edge.kind}
                  </span>
                  <span className="font-mono font-semibold text-[var(--text-primary)]">
                    {src?.label ?? edge.source}
                  </span>
                  <span className="text-[var(--text-muted)]">→</span>
                  <span className="font-mono font-semibold text-[var(--text-primary)]">
                    {dst?.label ?? edge.target}
                  </span>
                  {edge.label && (
                    <span className="text-[11px] text-[var(--text-muted)]">({edge.label})</span>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Zoomable Layered Architecture Map (great on iPad & phone scroll) */}
      <div className="overflow-hidden rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
        <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-4 py-2.5">
          <div className="flex items-center gap-2 text-xs font-semibold text-[var(--text-primary)]">
            <Network className="h-4 w-4 text-violet-500" />
            <span>Bản đồ các tầng Kiến trúc ({nodes.length} module)</span>
          </div>
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => setZoom((z) => Math.max(0.75, Number((z - 0.15).toFixed(2))))}
              aria-label="Thu nhỏ"
              className="rounded-lg bg-[var(--bg-surface-2)] p-1.5 text-[var(--text-secondary)]"
            >
              <ZoomOut className="h-3.5 w-3.5" />
            </button>
            <span className="w-11 text-center font-mono text-[11px] text-[var(--text-muted)]">
              {Math.round(zoom * 100)}%
            </span>
            <button
              type="button"
              onClick={() => setZoom((z) => Math.min(1.5, Number((z + 0.15).toFixed(2))))}
              aria-label="Phóng to"
              className="rounded-lg bg-[var(--bg-surface-2)] p-1.5 text-[var(--text-secondary)]"
            >
              <ZoomIn className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>

        <div className="overflow-x-auto p-4">
          <div
            style={{ transform: `scale(${zoom})`, transformOrigin: 'top left' }}
            className="grid min-w-[320px] grid-cols-1 gap-3 md:grid-cols-2 lg:grid-cols-3"
          >
            {groupedByLayer.map(([layer, layerNodes]) => (
              <div
                key={layer}
                className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 p-3"
              >
                <div className="mb-2 flex items-center justify-between">
                  <span className="font-mono text-[11px] font-bold uppercase tracking-wider text-violet-600 dark:text-violet-300">
                    {layer}
                  </span>
                  <span className="rounded-full bg-[var(--bg-surface-2)] px-2 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                    {layerNodes.length}
                  </span>
                </div>
                <div className="space-y-1.5">
                  {layerNodes.slice(0, 18).map((node) => (
                    <div
                      key={node.id}
                      className="flex items-center justify-between gap-2 rounded-lg bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs"
                    >
                      <span className="flex min-w-0 items-center gap-1.5">
                        <GitBranch className="h-3 w-3 shrink-0 text-[var(--text-muted)]" />
                        <span className="truncate font-mono text-[11px] text-[var(--text-primary)]">
                          {node.label}
                        </span>
                      </span>
                      {node.findingCount > 0 && (
                        <span className="shrink-0 rounded bg-rose-500/15 px-1.5 py-0.5 font-mono text-[10px] font-bold text-rose-600 dark:text-rose-300">
                          {node.findingCount}
                        </span>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
};
