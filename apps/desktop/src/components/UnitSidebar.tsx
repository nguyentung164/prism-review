import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  EyeOff,
  Flame,
  FolderTree,
  History,
  ListOrdered,
  Search,
  Sparkles,
  VolumeX,
  X
} from 'lucide-react';
import type { AngularUnit, FeatureCluster, Finding, ReadingChapterId } from '@prism/shared';
import {
  compareUnitsByRisk,
  fileBasename,
  inferUnitChapter,
  matchesFilterTab,
  NOISE_REASON_LABEL,
  READING_CHAPTER_META,
  READING_CHAPTER_ORDER,
  RISK_META,
  shortRolePill,
  type ReviewFilterTab
} from '../utils/format';

function buildUnitDisambiguationHints(units: AngularUnit[]): Map<string, string> {
  const groups = new Map<string, AngularUnit[]>();
  for (const u of units) {
    if (u.riskTier === 'noise' || u.files.every((f) => f.isNoise)) continue;
    const key = u.name.trim().toLowerCase();
    const list = groups.get(key) ?? [];
    list.push(u);
    groups.set(key, list);
  }

  const hints = new Map<string, string>();
  for (const group of groups.values()) {
    if (group.length < 2) continue;

    const dirsByUnit = group.map((u) => {
      const raw = (u.basePath || u.files[0]?.path || '').replace(/\\/g, '/');
      const segs = raw.split('/').filter(Boolean);
      let dir = segs.length > 1 ? segs.slice(0, -1) : [];
      if (dir[0] === 'src' && dir[1] === 'app' && dir.length > 2) {
        dir = dir.slice(2);
      } else if (dir[0] === 'src' && dir.length > 1) {
        dir = dir.slice(1);
      }
      return { unit: u, dir };
    });

    let commonPrefixLen = 0;
    const minLen = Math.min(...dirsByUnit.map((d) => d.dir.length));
    while (
      commonPrefixLen < minLen &&
      dirsByUnit.every((d) => d.dir[commonPrefixLen] === dirsByUnit[0].dir[commonPrefixLen])
    ) {
      commonPrefixLen++;
    }

    for (const { unit, dir } of dirsByUnit) {
      if (dir.length === 0) {
        if (unit.featureCluster) hints.set(unit.id, `${unit.featureCluster}/`);
        continue;
      }
      const startIdx =
        commonPrefixLen > 1 && commonPrefixLen < dir.length ? commonPrefixLen - 1 : 0;
      const slice = dir.slice(startIdx);
      let label =
        slice.length > 3
          ? `${slice.slice(0, 2).join('/')}/…/${slice[slice.length - 1]}`
          : `${slice.join('/')}/`;
      if (startIdx > 0 && !label.startsWith('features/') && !label.startsWith('modules/')) {
        label = `…/${label}`;
      }
      hints.set(unit.id, label);
    }
  }
  return hints;
}

export type SidebarGroupMode = 'risk' | 'cluster' | 'chapters';

interface UnitSidebarProps {
  runId?: string;
  width: number | string;
  units: AngularUnit[];
  orderedUnits: AngularUnit[];
  clusters: FeatureCluster[];
  findings: Finding[];
  activeTab: ReviewFilterTab;
  selectedUnitId: string | null;
  selectedFilePath?: string | null;
  groupMode: SidebarGroupMode;
  onChangeGroupMode: (mode: SidebarGroupMode) => void;
  search: string;
  onChangeSearch: (value: string) => void;
  onlyWithFindings: boolean;
  onToggleOnlyWithFindings: () => void;
  onlyHighSeverity: boolean;
  onToggleOnlyHighSeverity: () => void;
  hideReviewed: boolean;
  onToggleHideReviewed: () => void;
  changedFilesCount: number;
  changedFilesSet?: Set<string>;
  onlyChangedSincePrevRun: boolean;
  onToggleOnlyChangedSincePrevRun: () => void;
  reviewedUnitIds: Set<string>;
  onSelectUnit: (unitId: string, filePath?: string) => void;
  onResetFilters?: () => void;
  isOverlay?: boolean;
  onCloseOverlay?: () => void;
}

export const UnitSidebar: React.FC<UnitSidebarProps> = React.memo(
  ({
    runId,
    width,
    units,
    orderedUnits,
    clusters,
    findings,
    activeTab,
    selectedUnitId,
    selectedFilePath,
    groupMode,
    onChangeGroupMode,
    search,
    onChangeSearch,
    onlyWithFindings,
    onToggleOnlyWithFindings,
    onlyHighSeverity,
    onToggleOnlyHighSeverity,
    hideReviewed,
    onToggleHideReviewed,
    changedFilesCount,
    changedFilesSet,
    onlyChangedSincePrevRun,
    onToggleOnlyChangedSincePrevRun,
    reviewedUnitIds,
    onSelectUnit,
    onResetFilters,
    isOverlay = false,
    onCloseOverlay
  }) => {
    const [noiseOpen, setNoiseOpen] = useState(false);
    const [collapsedChapters, setCollapsedChapters] = useState<Record<string, boolean>>({});
    const listContainerRef = useRef<HTMLDivElement | null>(null);
    const prevRunIdRef = useRef<string | undefined>(runId);
    const prevUnitIdsRef = useRef<Set<string>>(new Set(units.map((u) => u.id)));

    // Reset local drawer/chapter state when switching to a different review run (S1-C2-12)
    useEffect(() => {
      if (runId !== undefined) {
        if (prevRunIdRef.current !== runId) {
          prevRunIdRef.current = runId;
          setNoiseOpen(false);
          setCollapsedChapters({});
        }
        return;
      }
      const nextIds = new Set(units.map((u) => u.id));
      const prevIds = prevUnitIdsRef.current;
      if (prevIds.size > 0 && nextIds.size > 0) {
        let hasOverlap = false;
        for (const id of nextIds) {
          if (prevIds.has(id)) {
            hasOverlap = true;
            break;
          }
        }
        if (!hasOverlap) {
          setNoiseOpen(false);
          setCollapsedChapters({});
        }
      }
      prevUnitIdsRef.current = nextIds;
    }, [runId, units]);

    // Auto-expand collapsed chapter when j/k or navigation lands on a unit inside it (S1-C2-14)
    useEffect(() => {
      if (groupMode !== 'chapters' || !selectedUnitId) return;
      const selected = orderedUnits.find((u) => u.id === selectedUnitId);
      if (!selected) return;
      const chapterId = inferUnitChapter(selected);
      setCollapsedChapters((prev) => (prev[chapterId] ? { ...prev, [chapterId]: false } : prev));
    }, [groupMode, selectedUnitId, orderedUnits]);

    // Keep selected unit visible when navigating with j/k or switching groupMode
    useEffect(() => {
      const container = listContainerRef.current;
      if (!selectedUnitId || !container) return;

      let target: HTMLElement | null = null;
      if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
        try {
          target = container.querySelector<HTMLElement>(
            `[data-unit-id="${CSS.escape(selectedUnitId)}"]`
          );
        } catch {
          target = null;
        }
      }
      if (!target) {
        const candidates = container.querySelectorAll<HTMLElement>('[data-unit-id]');
        for (const el of candidates) {
          if (el.getAttribute('data-unit-id') === selectedUnitId) {
            target = el;
            break;
          }
        }
      }

      if (target) {
        target.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      }
    }, [selectedUnitId, groupMode, collapsedChapters]);

    const findingsByUnit = useMemo(() => {
      const map = new Map<string, Finding[]>();
      const filterByChanged =
        onlyChangedSincePrevRun && Boolean(changedFilesSet && changedFilesSet.size > 0);
      for (const f of findings) {
        if (f.shadow) continue;
        if (!matchesFilterTab(f, activeTab)) continue;
        if (onlyHighSeverity && f.severity !== 'critical' && f.severity !== 'high') continue;
        if (filterByChanged && !changedFilesSet!.has(f.filePath)) continue;
        const list = map.get(f.unitId) ?? [];
        list.push(f);
        map.set(f.unitId, list);
      }
      return map;
    }, [findings, activeTab, onlyHighSeverity, onlyChangedSincePrevRun, changedFilesSet]);

    const activeUnitsCount = useMemo(
      () => units.filter((u) => !(u.riskTier === 'noise' || u.files.every((f) => f.isNoise))).length,
      [units]
    );

    const disambiguationHints = useMemo(() => buildUnitDisambiguationHints(units), [units]);

    const riskSortedUnits = useMemo(() => {
      if (groupMode !== 'risk') return orderedUnits;
      const counts = new Map<string, number>();
      for (const [unitId, list] of findingsByUnit.entries()) {
        counts.set(unitId, list.length);
      }
      return [...orderedUnits].sort((a, b) => compareUnitsByRisk(a, b, counts));
    }, [groupMode, orderedUnits, findingsByUnit]);

    const noiseFiles = useMemo(() => {
      const items: Array<{
        unitId: string;
        path: string;
        reason?: AngularUnit['files'][number]['noiseReason'];
        additions: number;
        deletions: number;
      }> = [];
      for (const u of units) {
        // Only list files from pure-noise units so noise files inside active mixed triplets
        // are never double-counted between the active unit list and the Noise Drawer.
        const isPureNoiseUnit = u.riskTier === 'noise' || u.files.every((f) => f.isNoise);
        if (!isPureNoiseUnit) continue;
        for (const f of u.files) {
          if (f.isNoise || u.riskTier === 'noise') {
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

    const groupedByCluster = useMemo(() => {
      if (groupMode !== 'cluster') return [];
      const map = new Map<string, AngularUnit[]>();
      for (const u of orderedUnits) {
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
    }, [groupMode, orderedUnits, clusters]);

    const groupedByChapter = useMemo(() => {
      if (groupMode !== 'chapters') return [];
      const buckets = new Map<ReadingChapterId, AngularUnit[]>();
      for (const u of orderedUnits) {
        const chapterId = inferUnitChapter(u);
        const arr = buckets.get(chapterId) ?? [];
        arr.push(u);
        buckets.set(chapterId, arr);
      }

      return READING_CHAPTER_ORDER.flatMap((chapterId) => {
        const chapterUnits = buckets.get(chapterId);
        if (!chapterUnits || chapterUnits.length === 0) return [];
        const sortedUnits = [...chapterUnits].sort((a, b) => {
          const orderA = a.readingOrder ?? Number.MAX_SAFE_INTEGER;
          const orderB = b.readingOrder ?? Number.MAX_SAFE_INTEGER;
          if (orderA !== orderB) return orderA - orderB;
          return b.riskScore - a.riskScore || a.name.localeCompare(b.name);
        });

        let pendingCount = 0;
        let hasCritical = false;
        for (const u of sortedUnits) {
          const uFindings = findingsByUnit.get(u.id) ?? [];
          for (const f of uFindings) {
            if (f.decision === 'pending') {
              pendingCount++;
              if (f.severity === 'critical') hasCritical = true;
            }
          }
        }

        return [
          {
            id: chapterId,
            meta: READING_CHAPTER_META[chapterId],
            units: sortedUnits,
            pendingCount,
            hasCritical
          }
        ];
      });
    }, [groupMode, orderedUnits, findingsByUnit]);

    const renderUnitCard = (unit: AngularUnit) => {
      const isSelected = unit.id === selectedUnitId;
      const isReviewed = reviewedUnitIds.has(unit.id);
      const disambiguationHint = disambiguationHints.get(unit.id);
      const unitFindings = findingsByUnit.get(unit.id) ?? [];
      const pendingFindings = unitFindings.filter((f) => f.decision === 'pending');
      const pendingCount = pendingFindings.length;
      const totalCount = unitFindings.length;
      const allResolved = totalCount > 0 && pendingCount === 0;

      const risk = RISK_META[unit.riskTier];
      const hasCritical = pendingFindings.some((f) => f.severity === 'critical');
      const hasDuplicate = pendingFindings.some((f) => f.category === 'duplicate');
      const brokenExternalCount = (unit.blastRadius ?? []).filter(
        (c) => !c.inPr && c.compilerBroken
      ).length;
      const filterByChanged =
        onlyChangedSincePrevRun && Boolean(changedFilesSet && changedFilesSet.size > 0);
      const displayedFiles = filterByChanged
        ? unit.files.filter((f) => changedFilesSet!.has(f.path))
        : unit.files;
      const roleFiles = displayedFiles.length > 0 ? displayedFiles : unit.files;
      const displayAdditions = filterByChanged
        ? roleFiles.reduce((sum, f) => sum + f.additions, 0)
        : unit.totalAdditions;
      const displayDeletions = filterByChanged
        ? roleFiles.reduce((sum, f) => sum + f.deletions, 0)
        : unit.totalDeletions;

      return (
        <button
          key={unit.id}
          data-unit-id={unit.id}
          type="button"
          onClick={() => onSelectUnit(unit.id)}
          title={unit.basePath || unit.files[0]?.path || unit.name}
          className={`group relative flex w-full flex-col gap-1.5 rounded-lg px-2.5 py-2 text-left transition-all duration-150 ${
            isSelected
              ? 'bg-[var(--bg-active)] before:absolute before:inset-y-1.5 before:left-0 before:w-[3px] before:rounded-r-full before:bg-violet-500'
              : 'hover:translate-x-[1.5px] hover:bg-[var(--bg-hover)]'
          } ${isReviewed && !isSelected ? 'opacity-70 hover:opacity-100' : ''}`}
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              {isReviewed ? (
                <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-700 dark:text-emerald-400" />
              ) : (
                <span className={`h-2 w-2 shrink-0 rounded-full ${risk.dotClass}`} />
              )}
              <span
                className="truncate text-xs font-semibold text-[var(--text-primary)]"
                title={unit.basePath || unit.files[0]?.path || unit.name}
              >
                {unit.name}
              </span>
            </div>

            {pendingCount > 0 ? (
              <span
                className={`shrink-0 rounded-full px-1.5 py-0.5 font-mono text-[10px] font-bold tabular-nums ${
                  hasCritical
                    ? 'bg-rose-500/15 text-rose-700 dark:text-rose-300'
                    : hasDuplicate
                      ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                      : 'bg-violet-500/15 text-violet-700 dark:text-violet-300'
                }`}
                title={`${pendingCount} lỗi chờ xử lý / ${totalCount} tổng`}
              >
                {pendingCount}
              </span>
            ) : allResolved ? (
              <span
                className="inline-flex h-4 min-w-[18px] shrink-0 items-center justify-center rounded-full bg-emerald-500/15 px-1 text-[10px] font-bold text-emerald-700 dark:text-emerald-300"
                title={`Đã xử lý hết ${totalCount} lỗi`}
              >
                <Check className="h-2.5 w-2.5 stroke-[3]" />
              </span>
            ) : null}
          </div>

          {disambiguationHint && (
            <div
              className="truncate pl-4 font-mono text-[10px] leading-tight text-[var(--text-muted)]"
              title={unit.basePath || unit.files[0]?.path || disambiguationHint}
            >
              {disambiguationHint}
            </div>
          )}

          {/* Calm Neutral Mini Role Pills + Diff Stats */}
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 flex-wrap items-center gap-1">
              {roleFiles.slice(0, 4).map((f) => (
                <span
                  key={f.path}
                  className="rounded bg-[var(--bg-surface-2)] px-1.5 py-0 font-mono text-[9px] font-medium text-[var(--text-muted)]"
                >
                  {shortRolePill(f.role, f.path)}
                </span>
              ))}
              {roleFiles.length > 4 && (
                <span className="font-mono text-[9px] text-[var(--text-muted)]">
                  +{roleFiles.length - 4}
                </span>
              )}
              {brokenExternalCount > 0 && (
                <span
                  className="inline-flex items-center gap-0.5 whitespace-nowrap rounded bg-rose-500/16 px-1.5 py-0 font-mono text-[9px] font-semibold tabular-nums text-rose-700 dark:text-rose-300"
                  title={`${brokenExternalCount} caller ngoài PR bị vỡ build do thay đổi trong unit này`}
                >
                  <AlertTriangle className="h-2.5 w-2.5 shrink-0" />
                  {brokenExternalCount} vỡ
                </span>
              )}
            </div>

            <div className="flex shrink-0 items-center gap-1.5 font-mono text-[10px] tabular-nums">
              <span className="text-emerald-700 dark:text-emerald-400">+{displayAdditions}</span>
              <span className="text-rose-700 dark:text-rose-400">-{displayDeletions}</span>
            </div>
          </div>
        </button>
      );
    };

    return (
      <aside
        data-tour="cockpit-sidebar"
        style={{ width }}
        className={`flex shrink-0 flex-col bg-[var(--bg-elevated)] ${
          isOverlay ? 'h-full shadow-2xl' : ''
        }`}
      >
        {isOverlay && onCloseOverlay && (
          <div className="flex shrink-0 items-center justify-between px-3 pt-2.5 pb-0.5">
            <span className="text-[11px] font-semibold tracking-tight text-[var(--text-secondary)]">
              Danh sách nhóm ({activeUnitsCount})
            </span>
            <button
              type="button"
              onClick={onCloseOverlay}
              aria-label="Đóng Sidebar"
              title="Đóng Sidebar (Esc)"
              className="flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}
        {/* Top Controls */}
        <div className="flex flex-col gap-2 p-2.5">
          {/* View Mode Segmented Control */}
          <div className="grid grid-cols-3 rounded-lg bg-[var(--bg-canvas)]/75 p-0.5">
            <button
              type="button"
              onClick={() => onChangeGroupMode('risk')}
              title="Sắp xếp theo mức độ rủi ro và số lỗi"
              className={`flex items-center justify-center gap-1 rounded-md px-1 py-1 text-[11px] font-medium transition-colors ${
                groupMode === 'risk'
                  ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-sm'
                  : 'text-[var(--text-muted)] hover:text-[var(--text-secondary)]'
              }`}
            >
              <Flame className="h-3 w-3 shrink-0 text-amber-700 dark:text-amber-300" />
              <span className="truncate">Rủi ro</span>
            </button>
            <button
              type="button"
              onClick={() => onChangeGroupMode('cluster')}
              title="Nhóm theo cụm tính năng (Feature Cluster)"
              className={`flex items-center justify-center gap-1 rounded-md px-1 py-1 text-[11px] font-medium transition-colors ${
                groupMode === 'cluster'
                  ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-sm'
                  : 'text-[var(--text-muted)] hover:text-[var(--text-secondary)]'
              }`}
            >
              <FolderTree className="h-3 w-3 shrink-0 text-violet-700 dark:text-violet-300" />
              <span className="truncate">Cluster</span>
            </button>
            <button
              type="button"
              onClick={() => onChangeGroupMode('chapters')}
              title="Trình tự đọc kiến trúc: Contracts → Services → Routing → UI → Config"
              className={`flex items-center justify-center gap-1 rounded-md px-1 py-1 text-[11px] font-medium transition-colors ${
                groupMode === 'chapters'
                  ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-sm'
                  : 'text-[var(--text-muted)] hover:text-[var(--text-secondary)]'
              }`}
            >
              <ListOrdered className="h-3 w-3 shrink-0 text-sky-700 dark:text-sky-300" />
              <span className="truncate">Trình tự</span>
            </button>
          </div>

          {/* Search Input with Clear Button */}
          <div className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
            <input
              type="text"
              value={search}
              onChange={(e) => onChangeSearch(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  e.preventDefault();
                  e.stopPropagation();
                  if (search) onChangeSearch('');
                  e.currentTarget.blur();
                }
              }}
              placeholder="Tìm component, service, file..."
              className="w-full rounded-lg bg-[var(--bg-canvas)] py-1.5 pl-8 pr-7 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] transition-colors focus:bg-[var(--bg-surface)] focus:outline-none"
            />
            {search.length > 0 && (
              <button
                type="button"
                onClick={() => onChangeSearch('')}
                title="Xóa từ khóa tìm kiếm"
                className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-0.5 text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <X className="h-3 w-3" />
              </button>
            )}
          </div>

          {/* Quick Filter Row */}
          <div className="flex items-center justify-between gap-1 text-[10.5px]">
            <div className="flex flex-wrap items-center gap-1">
              <button
                type="button"
                onClick={onToggleOnlyWithFindings}
                className={`inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 font-medium transition-colors ${
                  onlyWithFindings
                    ? 'bg-violet-500/16 text-violet-700 dark:text-violet-300'
                    : 'bg-[var(--bg-surface)]/75 text-[var(--text-muted)] hover:bg-[var(--bg-surface)] hover:text-[var(--text-secondary)]'
                }`}
              >
                <Sparkles className="h-2.5 w-2.5" />
                Có lỗi
              </button>
              <button
                type="button"
                onClick={onToggleOnlyHighSeverity}
                title="Chỉ hiển thị lỗi mức Nghiêm trọng (Critical) & Cao (High)"
                className={`inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 font-medium transition-colors ${
                  onlyHighSeverity
                    ? 'bg-rose-500/16 text-rose-700 dark:text-rose-300'
                    : 'bg-[var(--bg-surface)]/75 text-[var(--text-muted)] hover:bg-[var(--bg-surface)] hover:text-[var(--text-secondary)]'
                }`}
              >
                <AlertTriangle className="h-2.5 w-2.5" />
                Crit/High
              </button>
              <button
                type="button"
                onClick={onToggleHideReviewed}
                className={`inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 font-medium transition-colors ${
                  hideReviewed
                    ? 'bg-emerald-500/16 text-emerald-700 dark:text-emerald-300'
                    : 'bg-[var(--bg-surface)]/75 text-[var(--text-muted)] hover:bg-[var(--bg-surface)] hover:text-[var(--text-secondary)]'
                }`}
                title="Ẩn các unit đã đánh dấu Đã xem (phím v)"
              >
                <EyeOff className="h-2.5 w-2.5" />
                Ẩn xem
              </button>
              {changedFilesCount > 0 && (
                <button
                  type="button"
                  onClick={onToggleOnlyChangedSincePrevRun}
                  className={`inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 font-medium transition-colors ${
                    onlyChangedSincePrevRun
                      ? 'bg-violet-500/20 text-violet-700 dark:text-violet-300'
                      : 'bg-violet-500/10 text-violet-700/80 hover:bg-violet-500/16 dark:text-violet-300/85'
                  }`}
                  title={`Chỉ hiển thị ${changedFilesCount} file mới sửa từ vòng review trước`}
                >
                  <History className="h-2.5 w-2.5" />
                  Chỉ mới sửa
                </button>
              )}
            </div>
            <span className="shrink-0 font-mono text-[10px] text-[var(--text-muted)] tabular-nums">
              {orderedUnits.length}/{activeUnitsCount}
            </span>
          </div>
        </div>

        {/* Scrollable Units List */}
        <div ref={listContainerRef} className="flex-1 overflow-y-auto p-1.5">
          {orderedUnits.length === 0 ? (
            <div className="flex flex-col items-center justify-center px-4 py-12 text-center">
              <p className="text-xs font-medium text-[var(--text-secondary)]">
                Không có Angular Unit khớp bộ lọc
              </p>
              <p className="mt-1 text-[11px] text-[var(--text-muted)]">
                Thử chuyển sang tab “Tất cả”, tắt “Ẩn xem” hoặc xóa từ khóa tìm kiếm.
              </p>
              {(Boolean(search) ||
                onlyWithFindings ||
                onlyHighSeverity ||
                hideReviewed ||
                onlyChangedSincePrevRun ||
                Boolean(onResetFilters)) && (
                <button
                  type="button"
                  onClick={() => {
                    if (onResetFilters) {
                      onResetFilters();
                    } else {
                      if (search) onChangeSearch('');
                      if (onlyWithFindings) onToggleOnlyWithFindings();
                      if (onlyHighSeverity) onToggleOnlyHighSeverity();
                      if (hideReviewed) onToggleHideReviewed();
                      if (onlyChangedSincePrevRun) onToggleOnlyChangedSincePrevRun();
                    }
                  }}
                  className="mt-3 inline-flex items-center gap-1.5 rounded-lg bg-violet-500/14 px-2.5 py-1.5 text-[11px] font-semibold text-violet-700 transition-colors hover:bg-violet-500/22 dark:text-violet-300"
                >
                  <X className="h-3 w-3" />
                  Đặt lại bộ lọc
                </button>
              )}
            </div>
          ) : groupMode === 'risk' ? (
            <div className="flex flex-col gap-0.5">{riskSortedUnits.map(renderUnitCard)}</div>
          ) : groupMode === 'chapters' ? (
            <div className="flex flex-col gap-2.5">
              {groupedByChapter.map((chapter) => {
                const isCollapsed = Boolean(collapsedChapters[chapter.id]);
                const cleanTitle = chapter.meta.label.replace(/^\d+\.\s*/, '');
                return (
                  <div key={chapter.id}>
                    <button
                      type="button"
                      onClick={() =>
                        setCollapsedChapters((prev) => ({
                          ...prev,
                          [chapter.id]: !prev[chapter.id]
                        }))
                      }
                      title={`${chapter.meta.label} — ${chapter.meta.description}`}
                      className="mb-1 flex w-full items-center justify-between gap-1.5 rounded-lg px-1.5 py-1 text-left transition-colors hover:bg-[var(--bg-hover)]"
                    >
                      <div className="flex min-w-0 items-center gap-1.5">
                        {isCollapsed ? (
                          <ChevronRight className="h-3 w-3 shrink-0 text-[var(--text-muted)]" />
                        ) : (
                          <ChevronDown className="h-3 w-3 shrink-0 text-[var(--text-muted)]" />
                        )}
                        <span
                          className={`inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-md font-mono text-[10px] font-bold tabular-nums ${chapter.meta.accentClass}`}
                        >
                          {chapter.meta.step}
                        </span>
                        <span className="truncate text-[10.5px] font-semibold text-[var(--text-secondary)]">
                          {cleanTitle}
                        </span>
                      </div>

                      <div className="flex shrink-0 items-center gap-1.5">
                        {chapter.pendingCount > 0 && (
                          <span
                            className={`rounded-full px-1.5 py-0 font-mono text-[9.5px] font-bold tabular-nums ${
                              chapter.hasCritical
                                ? 'bg-rose-500/15 text-rose-700 dark:text-rose-300'
                                : 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                            }`}
                            title={`${chapter.pendingCount} lỗi chờ xử lý trong chương này`}
                          >
                            {chapter.pendingCount}
                          </span>
                        )}
                        <span
                          className="rounded bg-[var(--bg-surface-2)] px-1.5 py-0 font-mono text-[9.5px] text-[var(--text-muted)] tabular-nums"
                          title={`${chapter.units.length} unit`}
                        >
                          {chapter.units.length}
                        </span>
                      </div>
                    </button>

                    {!isCollapsed && (
                      <div className="flex flex-col gap-0.5">
                        {chapter.units.map(renderUnitCard)}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="flex flex-col gap-3">
              {groupedByCluster.map(([clusterName, clusterUnits]) => (
                <div key={clusterName}>
                  <div className="mb-1 flex items-center justify-between px-2 text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                    <span className="truncate">{clusterName}</span>
                    <span className="font-mono tabular-nums">{clusterUnits.length}</span>
                  </div>
                  <div className="flex flex-col gap-0.5">{clusterUnits.map(renderUnitCard)}</div>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Collapsible Bottom Drawer: Noise Collapsed */}
        {noiseFiles.length > 0 && (
          <div className="bg-[var(--bg-canvas)]/45">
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
                <VolumeX className="h-3.5 w-3.5 text-cyan-700 dark:text-cyan-300" />
                <span>Nhiễu đã thu gọn</span>
              </div>
              <span className="rounded-full bg-[var(--bg-surface-2)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)] tabular-nums">
                {noiseFiles.length}
              </span>
            </button>

            {noiseOpen && (
              <div className="max-h-44 overflow-y-auto px-2 pb-1.5">
                {noiseFiles.map((nf) => {
                  const isNoiseSelected =
                    nf.unitId === selectedUnitId &&
                    (!selectedFilePath || nf.path === selectedFilePath);
                  return (
                    <button
                      key={`${nf.unitId}-${nf.path}`}
                      type="button"
                      onClick={() => onSelectUnit(nf.unitId, nf.path)}
                      className={`relative flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1 text-left text-[11px] transition-colors ${
                        isNoiseSelected
                          ? 'bg-[var(--bg-active)] font-semibold text-[var(--text-primary)] before:absolute before:inset-y-1 before:left-0 before:w-[2.5px] before:rounded-r-full before:bg-violet-500'
                          : 'text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                      }`}
                      title={nf.path}
                    >
                      <span className="truncate font-mono">{fileBasename(nf.path)}</span>
                      <span className="shrink-0 rounded bg-[var(--bg-surface-2)] px-1.5 py-0.5 text-[9px] font-medium text-[var(--text-muted)]">
                        {nf.reason ? NOISE_REASON_LABEL[nf.reason] : 'Nhiễu'}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* Keyboard Hints Footer */}
        <div className="flex items-center justify-between bg-[var(--bg-canvas)]/30 px-2.5 py-1.5 text-[10px] text-[var(--text-muted)]">
          <span className="flex items-center gap-1">
            <kbd className="rounded bg-[var(--bg-surface-2)] px-1 font-mono">j/k</kbd>
            <span>unit</span>
          </span>
          <span className="flex items-center gap-1">
            <kbd className="rounded bg-[var(--bg-surface-2)] px-1 font-mono">n/p</kbd>
            <span>lỗi</span>
          </span>
          <span className="flex items-center gap-1">
            <kbd className="rounded bg-[var(--bg-surface-2)] px-1 font-mono">a/d</kbd>
            <span>duyệt</span>
          </span>
          <span className="flex items-center gap-1">
            <kbd className="rounded bg-[var(--bg-surface-2)] px-1 font-mono">v</kbd>
            <span>xem</span>
          </span>
        </div>
      </aside>
    );
  }
);

UnitSidebar.displayName = 'UnitSidebar';
