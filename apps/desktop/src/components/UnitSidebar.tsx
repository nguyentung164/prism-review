import React, { useMemo, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  FolderTree,
  Flame,
  Search,
  Sparkles,
  VolumeX
} from 'lucide-react';
import type { AngularUnit, FeatureCluster, Finding } from '@prism/shared';
import {
  fileBasename,
  matchesFilterTab,
  NOISE_REASON_LABEL,
  RISK_META,
  rolePillColor,
  shortRolePill,
  type ReviewFilterTab
} from '../utils/format';

interface UnitSidebarProps {
  units: AngularUnit[];
  clusters: FeatureCluster[];
  findings: Finding[];
  activeTab: ReviewFilterTab;
  selectedUnitId: string | null;
  onSelectUnit: (unitId: string, filePath?: string) => void;
}

export const UnitSidebar: React.FC<UnitSidebarProps> = ({
  units,
  clusters,
  findings,
  activeTab,
  selectedUnitId,
  onSelectUnit
}) => {
  const [groupMode, setGroupMode] = useState<'risk' | 'cluster'>('risk');
  const [search, setSearch] = useState('');
  const [onlyWithFindings, setOnlyWithFindings] = useState(false);
  const [noiseOpen, setNoiseOpen] = useState(false);

  const findingsByUnit = useMemo(() => {
    const map = new Map<string, Finding[]>();
    for (const f of findings) {
      if (!matchesFilterTab(f, activeTab)) continue;
      const list = map.get(f.unitId) ?? [];
      list.push(f);
      map.set(f.unitId, list);
    }
    return map;
  }, [findings, activeTab]);

  const { activeUnits, noiseUnits } = useMemo(() => {
    const active: AngularUnit[] = [];
    const noise: AngularUnit[] = [];
    for (const u of units) {
      if (u.riskTier === 'noise' || u.files.every((f) => f.isNoise)) {
        noise.push(u);
      } else {
        active.push(u);
      }
    }
    return { activeUnits: active, noiseUnits: noise };
  }, [units]);

  const noiseFiles = useMemo(() => {
    const items: Array<{
      unitId: string;
      path: string;
      reason?: AngularUnit['files'][number]['noiseReason'];
      additions: number;
      deletions: number;
    }> = [];
    for (const u of units) {
      for (const f of u.files) {
        if (f.isNoise) {
          items.push({
            unitId: u.id,
            path: f.path,
            reason: f.noiseReason,
            additions: f.additions,
            deletions: f.deletions
          });
        }
      }
    }
    return items;
  }, [units]);

  const filteredUnits = useMemo(() => {
    const q = search.trim().toLowerCase();
    return activeUnits
      .filter((u) => {
        const unitFindings = findingsByUnit.get(u.id) ?? [];
        if (onlyWithFindings && unitFindings.length === 0) return false;
        if (activeTab !== 'all' && unitFindings.length === 0) return false;
        if (!q) return true;
        return (
          u.name.toLowerCase().includes(q) ||
          u.featureCluster.toLowerCase().includes(q) ||
          u.files.some((f) => f.path.toLowerCase().includes(q))
        );
      })
      .sort((a, b) => {
        const aCount = (findingsByUnit.get(a.id) ?? []).length;
        const bCount = (findingsByUnit.get(b.id) ?? []).length;
        const aHas = aCount > 0 ? 1 : 0;
        const bHas = bCount > 0 ? 1 : 0;
        if (bHas !== aHas) return bHas - aHas;
        const orderDiff = RISK_META[a.riskTier].order - RISK_META[b.riskTier].order;
        if (orderDiff !== 0) return orderDiff;
        if (bCount !== aCount) return bCount - aCount;
        return b.riskScore - a.riskScore;
      });
  }, [activeUnits, findingsByUnit, onlyWithFindings, activeTab, search]);

  const groupedByCluster = useMemo(() => {
    const map = new Map<string, AngularUnit[]>();
    for (const u of filteredUnits) {
      const key = u.featureCluster || 'other';
      const arr = map.get(key) ?? [];
      arr.push(u);
      map.set(key, arr);
    }
    const clusterOrder = new Map(clusters.map((c, idx) => [c.name, idx]));
    return Array.from(map.entries()).sort((a, b) => {
      const aIdx = clusterOrder.get(a[0]) ?? 999;
      const bIdx = clusterOrder.get(b[0]) ?? 999;
      return aIdx - bIdx;
    });
  }, [filteredUnits, clusters]);

  const renderUnitCard = (unit: AngularUnit) => {
    const isSelected = unit.id === selectedUnitId;
    const unitFindings = findingsByUnit.get(unit.id) ?? [];
    const risk = RISK_META[unit.riskTier];
    const hasCritical = unitFindings.some((f) => f.severity === 'critical');
    const hasDuplicate = unitFindings.some((f) => f.category === 'duplicate');
    const acceptedInUnit = unitFindings.filter((f) => f.decision === 'accepted').length;

    return (
      <button
        key={unit.id}
        type="button"
        onClick={() => onSelectUnit(unit.id)}
        className={`group relative flex w-full flex-col gap-1.5 rounded-xl border px-3 py-2.5 text-left transition-all ${
          isSelected
            ? 'border-violet-500/45 bg-[var(--bg-active)] shadow-[inset_3px_0_0_0_#8b5cf6]'
            : 'border-transparent bg-transparent hover:border-[var(--border-hairline)] hover:bg-[var(--bg-hover)]'
        }`}
      >
        <div className="flex items-start justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <span className={`h-2 w-2 shrink-0 rounded-full ${risk.dotClass}`} />
            <span className="truncate text-xs font-semibold text-[var(--text-primary)]">
              {unit.name}
            </span>
          </div>

          {unitFindings.length > 0 && (
            <span
              className={`shrink-0 rounded-full px-1.5 py-0.5 font-mono text-[10px] font-bold tabular-nums ${
                hasCritical
                  ? 'bg-rose-500/18 text-rose-400'
                  : hasDuplicate
                    ? 'bg-amber-500/18 text-amber-400'
                    : 'bg-violet-500/18 text-violet-300'
              }`}
            >
              {unitFindings.length}
            </span>
          )}
        </div>

        {/* Mini Role Pills + Diff Stats */}
        <div className="flex items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1">
            {unit.files.slice(0, 4).map((f) => (
              <span
                key={f.path}
                className={`rounded border px-1 py-0 font-mono text-[9px] font-medium ${rolePillColor(f.role)}`}
              >
                {shortRolePill(f.role, f.path)}
              </span>
            ))}
            {unit.files.length > 4 && (
              <span className="font-mono text-[9px] text-[var(--text-muted)]">
                +{unit.files.length - 4}
              </span>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1.5 font-mono text-[10px] tabular-nums">
            {acceptedInUnit > 0 && (
              <span className="rounded bg-emerald-500/15 px-1 text-[9px] font-semibold text-emerald-400">
                ✓{acceptedInUnit}
              </span>
            )}
            <span className="text-emerald-400">+{unit.totalAdditions}</span>
            <span className="text-rose-400">-{unit.totalDeletions}</span>
          </div>
        </div>
      </button>
    );
  };

  return (
    <aside className="flex w-[296px] shrink-0 flex-col border-r border-[var(--border-hairline)] bg-[var(--bg-elevated)]">
      {/* Top Controls */}
      <div className="flex flex-col gap-2 border-b border-[var(--border-hairline)] p-3">
        {/* View Mode Segmented Control */}
        <div className="grid grid-cols-2 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-canvas)]/70 p-0.5">
          <button
            type="button"
            onClick={() => setGroupMode('risk')}
            className={`flex items-center justify-center gap-1.5 rounded-md py-1 text-[11px] font-medium transition-colors ${
              groupMode === 'risk'
                ? 'bg-[var(--bg-surface-2)] text-[var(--text-primary)] shadow-sm'
                : 'text-[var(--text-muted)] hover:text-[var(--text-secondary)]'
            }`}
          >
            <Flame className="h-3 w-3 text-amber-400" />
            Mức rủi ro
          </button>
          <button
            type="button"
            onClick={() => setGroupMode('cluster')}
            className={`flex items-center justify-center gap-1.5 rounded-md py-1 text-[11px] font-medium transition-colors ${
              groupMode === 'cluster'
                ? 'bg-[var(--bg-surface-2)] text-[var(--text-primary)] shadow-sm'
                : 'text-[var(--text-muted)] hover:text-[var(--text-secondary)]'
            }`}
          >
            <FolderTree className="h-3 w-3 text-violet-400" />
            Feature Cluster
          </button>
        </div>

        {/* Search Input */}
        <div className="relative">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Tìm component, service, file..."
            className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-canvas)] py-1.5 pl-8 pr-2.5 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-violet-500/60 focus:outline-none"
          />
        </div>

        {/* Quick Filter Row */}
        <div className="flex items-center justify-between text-[11px]">
          <button
            type="button"
            onClick={() => setOnlyWithFindings((v) => !v)}
            className={`inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 font-medium transition-colors ${
              onlyWithFindings
                ? 'border-violet-500/40 bg-violet-500/15 text-violet-300'
                : 'border-[var(--border-hairline)] bg-transparent text-[var(--text-muted)] hover:text-[var(--text-secondary)]'
            }`}
          >
            <Sparkles className="h-3 w-3" />
            Chỉ hiện có lỗi
          </button>
          <span className="font-mono text-[10px] text-[var(--text-muted)] tabular-nums">
            {filteredUnits.length} / {activeUnits.length} units
          </span>
        </div>
      </div>

      {/* Scrollable Units List */}
      <div className="flex-1 overflow-y-auto p-2">
        {filteredUnits.length === 0 ? (
          <div className="flex flex-col items-center justify-center px-4 py-12 text-center">
            <p className="text-xs font-medium text-[var(--text-secondary)]">
              Không có Angular Unit khớp bộ lọc
            </p>
            <p className="mt-1 text-[11px] text-[var(--text-muted)]">
              Thử chuyển sang tab “Tất cả” hoặc xóa từ khóa tìm kiếm.
            </p>
          </div>
        ) : groupMode === 'risk' ? (
          <div className="flex flex-col gap-1">{filteredUnits.map(renderUnitCard)}</div>
        ) : (
          <div className="flex flex-col gap-3">
            {groupedByCluster.map(([clusterName, clusterUnits]) => (
              <div key={clusterName}>
                <div className="mb-1 flex items-center justify-between px-2 text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                  <span className="truncate">{clusterName}</span>
                  <span className="font-mono tabular-nums">{clusterUnits.length}</span>
                </div>
                <div className="flex flex-col gap-1">{clusterUnits.map(renderUnitCard)}</div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Collapsible Bottom Drawer: Noise Collapsed */}
      {noiseFiles.length > 0 && (
        <div className="border-t border-[var(--border-hairline)] bg-[var(--bg-canvas)]/55">
          <button
            type="button"
            onClick={() => setNoiseOpen((v) => !v)}
            className="flex w-full items-center justify-between px-3 py-2 text-left text-[11px] font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <div className="flex items-center gap-1.5">
              {noiseOpen ? (
                <ChevronDown className="h-3.5 w-3.5 text-[var(--text-muted)]" />
              ) : (
                <ChevronRight className="h-3.5 w-3.5 text-[var(--text-muted)]" />
              )}
              <VolumeX className="h-3.5 w-3.5 text-cyan-400" />
              <span>Nhiễu đã tự thu gọn</span>
            </div>
            <span className="rounded-full bg-[var(--bg-surface-2)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)] tabular-nums">
              {noiseFiles.length} files
            </span>
          </button>

          {noiseOpen && (
            <div className="max-h-44 overflow-y-auto border-t border-[var(--border-hairline)] px-2 py-1.5">
              {noiseFiles.map((nf) => (
                <button
                  key={`${nf.unitId}-${nf.path}`}
                  type="button"
                  onClick={() => onSelectUnit(nf.unitId, nf.path)}
                  className="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1 text-left text-[11px] text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  title={nf.path}
                >
                  <span className="truncate font-mono">{fileBasename(nf.path)}</span>
                  <span className="shrink-0 rounded bg-[var(--bg-surface-2)] px-1.5 py-0.5 text-[9px]">
                    {nf.reason ? NOISE_REASON_LABEL[nf.reason] : 'Nhiễu'}
                  </span>
                </button>
              ))}
              {noiseUnits.length === 0 && (
                <div className="px-2 py-1 text-[10px] text-[var(--text-muted)]">
                  Tất cả file nhiễu đã được ẩn khỏi danh sách review chính.
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* Keyboard Hints Footer */}
      <div className="flex items-center justify-between border-t border-[var(--border-hairline)] px-3 py-1.5 text-[10px] text-[var(--text-muted)]">
        <span className="flex items-center gap-1">
          <kbd className="rounded border border-[var(--border-hairline)] px-1 font-mono">j</kbd>
          <kbd className="rounded border border-[var(--border-hairline)] px-1 font-mono">k</kbd>
          <span>chuyển unit</span>
        </span>
        <span className="flex items-center gap-1">
          <kbd className="rounded border border-[var(--border-hairline)] px-1 font-mono">a</kbd>
          <kbd className="rounded border border-[var(--border-hairline)] px-1 font-mono">d</kbd>
          <span>duyệt lỗi</span>
        </span>
      </div>
    </aside>
  );
};
