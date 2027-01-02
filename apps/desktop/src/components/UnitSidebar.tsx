import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  CheckCheck,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  Cpu,
  EyeOff,
  Filter,
  Flame,
  FolderTree,
  GitFork,
  History,
  Layers,
  ListOrdered,
  Search,
  Sparkles,
  VolumeX,
  X
} from 'lucide-react';
import type {
  AngularUnit,
  FeatureCluster,
  Finding,
  FindingSeverity,
  ReadingChapterId
} from '@prism/shared';
import { MotionPopover } from './motion/PrismMotion';
import {
  compareUnitsByRisk,
  fileBasename,
  formatCategorySelectionLabel,
  inferUnitChapter,
  matchesFilterTab,
  matchesSelectedSeverities,
  NOISE_REASON_LABEL,
  normalizeCategorySelection,
  READING_CHAPTER_META,
  READING_CHAPTER_ORDER,
  REVIEW_TABS,
  SEVERITY_FILTER_ORDER,
  SEVERITY_META,
  shortRolePill,
  type ReviewCategoryFilter,
  type ReviewFilterTab
} from '../utils/format';

const CATEGORY_FILTER_VISUALS: Record<
  ReviewFilterTab,
  {
    icon: React.ReactNode;
    activeClass: string;
    chipClass: string;
    shortLabel: string;
  }
> = {
  all: {
    icon: <Layers className="h-3 w-3 shrink-0" />,
    activeClass: 'bg-violet-500/16 font-semibold text-violet-700 dark:text-violet-300',
    chipClass: 'bg-[var(--bg-surface)] text-[var(--text-primary)]',
    shortLabel: 'Tất cả'
  },
  duplicate: {
    icon: <Copy className="h-3 w-3 shrink-0 text-amber-700 dark:text-amber-300" />,
    activeClass: 'bg-amber-500/16 font-semibold text-amber-800 dark:text-amber-300',
    chipClass: 'bg-amber-500/14 text-amber-800 dark:text-amber-300',
    shortLabel: 'Trùng lặp'
  },
  'structure-drift': {
    icon: <GitFork className="h-3 w-3 shrink-0 text-violet-700 dark:text-violet-300" />,
    activeClass: 'bg-violet-500/16 font-semibold text-violet-700 dark:text-violet-300',
    chipClass: 'bg-violet-500/14 text-violet-700 dark:text-violet-300',
    shortLabel: 'Lệch chuẩn'
  },
  ast: {
    icon: <Cpu className="h-3 w-3 shrink-0 text-emerald-700 dark:text-emerald-300" />,
    activeClass: 'bg-emerald-500/16 font-semibold text-emerald-700 dark:text-emerald-300',
    chipClass: 'bg-emerald-500/14 text-emerald-700 dark:text-emerald-300',
    shortLabel: 'Lỗi cứng'
  },
  'ai-security': {
    icon: <Sparkles className="h-3 w-3 shrink-0 text-orange-700 dark:text-orange-300" />,
    activeClass: 'bg-orange-500/16 font-semibold text-orange-700 dark:text-orange-300',
    chipClass: 'bg-orange-500/14 text-orange-700 dark:text-orange-300',
    shortLabel: 'AI & Bảo mật'
  }
};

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

export type SidebarStatusKey = 'pending' | 'resolved' | 'clean';

export const SIDEBAR_STATUS_ORDER: SidebarStatusKey[] = ['pending', 'resolved', 'clean'];

export const WITH_FINDINGS_STATUS_PRESET: SidebarStatusKey[] = ['pending', 'resolved'];

export function isSidebarStatusKey(value: unknown): value is SidebarStatusKey {
  return value === 'pending' || value === 'resolved' || value === 'clean';
}

export function normalizeSidebarStatuses(
  statuses: readonly SidebarStatusKey[]
): SidebarStatusKey[] {
  const unique = SIDEBAR_STATUS_ORDER.filter((s) => statuses.includes(s));
  return unique.length >= SIDEBAR_STATUS_ORDER.length ? [] : unique;
}

export function isWithFindingsStatusPreset(statuses: readonly SidebarStatusKey[]): boolean {
  return (
    statuses.length === 2 && statuses.includes('pending') && statuses.includes('resolved')
  );
}

export function sameSidebarStatuses(
  a: readonly SidebarStatusKey[],
  b: readonly SidebarStatusKey[]
): boolean {
  if (a.length !== b.length) return false;
  return a.every((item) => b.includes(item));
}

export function matchesSidebarStatuses(
  count: number,
  pendingCount: number,
  selectedStatuses: readonly SidebarStatusKey[]
): boolean {
  if (selectedStatuses.length === 0) return true;
  if (selectedStatuses.includes('pending') && pendingCount > 0) return true;
  if (selectedStatuses.includes('resolved') && count > 0 && pendingCount === 0) return true;
  if (selectedStatuses.includes('clean') && count === 0) return true;
  return false;
}

const SIDEBAR_STATUS_OPTIONS: Array<{
  id: SidebarStatusKey;
  label: string;
  description: string;
  dotClass: string;
}> = [
  {
    id: 'pending',
    label: 'Chờ xử lý',
    description: 'Mục còn ít nhất 1 lỗi chưa duyệt',
    dotClass: 'bg-amber-500'
  },
  {
    id: 'resolved',
    label: 'Đã xử lý',
    description: 'Mục đã duyệt/bỏ qua toàn bộ lỗi',
    dotClass: 'bg-emerald-500'
  },
  {
    id: 'clean',
    label: 'Không có lỗi',
    description: 'Mục sạch không có lỗi phát hiện',
    dotClass: 'bg-[var(--text-muted)]/45'
  }
];

const SIDEBAR_STATUS_LABEL: Record<SidebarStatusKey, string> = {
  pending: 'Chờ xử lý',
  resolved: 'Đã xử lý',
  clean: 'Không có lỗi'
};

const SIDEBAR_STATUS_DOT_CLASS: Record<SidebarStatusKey, string> = {
  pending: 'bg-amber-500',
  resolved: 'bg-emerald-500',
  clean: 'bg-[var(--text-muted)]/55'
};

export function formatSidebarStatusLabel(statuses: readonly SidebarStatusKey[]): string {
  if (statuses.length === 0) return 'Tất cả';
  if (isWithFindingsStatusPreset(statuses)) return 'Có lỗi';
  return SIDEBAR_STATUS_ORDER.filter((s) => statuses.includes(s))
    .map((s) => SIDEBAR_STATUS_LABEL[s])
    .join(', ');
}

type SidebarPendingLevel = 'critical' | 'high' | 'normal';

function getPendingSeverityLevel(items: Finding[]): SidebarPendingLevel {
  let level: SidebarPendingLevel = 'normal';
  for (const f of items) {
    if (f.decision !== 'pending') continue;
    if (f.severity === 'critical') return 'critical';
    if (f.severity === 'high') level = 'high';
  }
  return level;
}

const PENDING_LEVEL_BADGE_CLASS: Record<SidebarPendingLevel, string> = {
  critical: 'bg-rose-500/15 text-rose-700 dark:text-rose-300',
  high: 'bg-amber-500/15 text-amber-800 dark:text-amber-300',
  normal: 'bg-violet-500/15 text-violet-700 dark:text-violet-300'
};

const PENDING_LEVEL_DOT_CLASS: Record<SidebarPendingLevel, string> = {
  critical: 'bg-rose-500',
  high: 'bg-amber-500',
  normal: 'bg-violet-500'
};

const PENDING_LEVEL_LABEL: Record<SidebarPendingLevel, string> = {
  critical: 'Nghiêm trọng',
  high: 'Cao',
  normal: 'Trung bình / Thấp'
};

interface UnitSidebarProps {
  runId?: string;
  width: number | string;
  units: AngularUnit[];
  orderedUnits: AngularUnit[];
  clusters: FeatureCluster[];
  findings: Finding[];
  selectedCategories: ReviewCategoryFilter[];
  onChangeSelectedCategories: (next: ReviewCategoryFilter[]) => void;
  selectedUnitId: string | null;
  selectedFilePath?: string | null;
  groupMode: SidebarGroupMode;
  onChangeGroupMode: (mode: SidebarGroupMode) => void;
  search: string;
  onChangeSearch: (value: string) => void;
  selectedStatuses: SidebarStatusKey[];
  onChangeSelectedStatuses: (next: SidebarStatusKey[]) => void;
  selectedSeverities: FindingSeverity[];
  onChangeSelectedSeverities: (next: FindingSeverity[]) => void;
  onlyPendingFindings?: boolean;
  onToggleOnlyPendingFindings?: () => void;
  hideReviewed: boolean;
  onToggleHideReviewed: () => void;
  changedFilesCount: number;
  changedFilesSet?: Set<string>;
  onlyChangedSincePrevRun: boolean;
  onToggleOnlyChangedSincePrevRun: () => void;
  reviewedUnitIds: Set<string>;
  unreviewedCount?: number;
  onMarkAllViewed?: () => void;
  reviewQueueCount?: number;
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
    selectedCategories,
    onChangeSelectedCategories,
    selectedUnitId,
    selectedFilePath,
    groupMode,
    onChangeGroupMode,
    search,
    onChangeSearch,
    selectedStatuses,
    onChangeSelectedStatuses,
    selectedSeverities,
    onChangeSelectedSeverities,
    onlyPendingFindings = false,
    onToggleOnlyPendingFindings,
    hideReviewed,
    onToggleHideReviewed,
    changedFilesCount,
    changedFilesSet,
    onlyChangedSincePrevRun,
    onToggleOnlyChangedSincePrevRun,
    reviewedUnitIds,
    unreviewedCount = 0,
    onMarkAllViewed,
    reviewQueueCount,
    onSelectUnit,
    onResetFilters,
    isOverlay = false,
    onCloseOverlay
  }) => {
    const [noiseOpen, setNoiseOpen] = useState(false);
    const [filterMenuOpen, setFilterMenuOpen] = useState(false);
    const [collapsedChapters, setCollapsedChapters] = useState<Record<string, boolean>>({});
    const [collapsedClusters, setCollapsedClusters] = useState<Record<string, boolean>>({});
    const listContainerRef = useRef<HTMLDivElement | null>(null);
    const filterMenuRef = useRef<HTMLDivElement | null>(null);
    const prevRunIdRef = useRef<string | undefined>(runId);
    const prevUnitIdsRef = useRef<Set<string>>(new Set(units.map((u) => u.id)));

    // Close unified filter menu on outside click or Escape
    useEffect(() => {
      if (!filterMenuOpen) return;
      const handleMouseDown = (event: MouseEvent) => {
        const target = event.target as Node;
        if (filterMenuRef.current && !filterMenuRef.current.contains(target)) {
          setFilterMenuOpen(false);
        }
      };
      const handleKeyDown = (event: KeyboardEvent) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          setFilterMenuOpen(false);
        }
      };
      document.addEventListener('mousedown', handleMouseDown);
      document.addEventListener('keydown', handleKeyDown, true);
      return () => {
        document.removeEventListener('mousedown', handleMouseDown);
        document.removeEventListener('keydown', handleKeyDown, true);
      };
    }, [filterMenuOpen]);

    // Reset local drawer/chapter state when switching to a different review run (S1-C2-12)
    useEffect(() => {
      if (runId !== undefined) {
        if (prevRunIdRef.current !== runId) {
          prevRunIdRef.current = runId;
          setNoiseOpen(false);
          setFilterMenuOpen(false);
          setCollapsedChapters({});
          setCollapsedClusters({});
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
          setFilterMenuOpen(false);
          setCollapsedChapters({});
          setCollapsedClusters({});
        }
      }
      prevUnitIdsRef.current = nextIds;
    }, [runId, units]);

    // Auto-expand collapsed chapter or cluster when j/k or navigation lands on a unit inside it (S1-C2-14)
    useEffect(() => {
      if (!selectedUnitId) return;
      const selected = orderedUnits.find((u) => u.id === selectedUnitId);
      if (!selected) return;
      if (groupMode === 'chapters') {
        const chapterId = inferUnitChapter(selected);
        setCollapsedChapters((prev) => (prev[chapterId] ? { ...prev, [chapterId]: false } : prev));
      } else if (groupMode === 'cluster') {
        const clusterKey = selected.featureCluster || 'other';
        setCollapsedClusters((prev) =>
          prev[clusterKey] ? { ...prev, [clusterKey]: false } : prev
        );
      }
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
    }, [selectedUnitId, groupMode, collapsedChapters, collapsedClusters]);

    const isSeverityFiltered = selectedSeverities.length > 0;
    const isCategoryFiltered = selectedCategories.length > 0;
    const isCritHighPreset =
      selectedSeverities.length === 2 &&
      selectedSeverities.includes('critical') &&
      selectedSeverities.includes('high');

    const toggleSingleCategory = (cat: ReviewCategoryFilter) => {
      const exists = selectedCategories.includes(cat);
      const next = exists
        ? selectedCategories.filter((c) => c !== cat)
        : [...selectedCategories, cat];
      onChangeSelectedCategories(normalizeCategorySelection(next));
    };

    const toggleSingleStatus = (status: SidebarStatusKey) => {
      const exists = selectedStatuses.includes(status);
      const next = exists
        ? selectedStatuses.filter((s) => s !== status)
        : [...selectedStatuses, status];
      onChangeSelectedStatuses(normalizeSidebarStatuses(next));
    };

    // Category counts synced with active severity & delta filter so numbers never contradict each other
    const categoryStats = useMemo(() => {
      const stats: Record<ReviewFilterTab, { total: number; pending: number }> = {
        all: { total: 0, pending: 0 },
        duplicate: { total: 0, pending: 0 },
        'structure-drift': { total: 0, pending: 0 },
        ast: { total: 0, pending: 0 },
        'ai-security': { total: 0, pending: 0 }
      };
      const filterByChanged =
        onlyChangedSincePrevRun && Boolean(changedFilesSet && changedFilesSet.size > 0);
      for (const f of findings) {
        if (f.shadow) continue;
        if (!matchesSelectedSeverities(f, selectedSeverities)) continue;
        if (filterByChanged && !changedFilesSet!.has(f.filePath)) continue;
        stats.all.total++;
        if (f.decision === 'pending') stats.all.pending++;
        for (const tab of REVIEW_TABS) {
          if (tab.id === 'all') continue;
          if (matchesFilterTab(f, tab.id)) {
            stats[tab.id].total++;
            if (f.decision === 'pending') stats[tab.id].pending++;
            break;
          }
        }
      }
      return stats;
    }, [findings, selectedSeverities, onlyChangedSincePrevRun, changedFilesSet]);

    const { severityCounts } = useMemo(() => {
      const counts: Record<FindingSeverity, number> = {
        critical: 0,
        high: 0,
        medium: 0,
        low: 0,
        info: 0
      };
      const filterByChanged =
        onlyChangedSincePrevRun && Boolean(changedFilesSet && changedFilesSet.size > 0);
      for (const f of findings) {
        if (f.shadow) continue;
        if (onlyPendingFindings && f.decision !== 'pending') continue;
        if (!matchesFilterTab(f, selectedCategories)) continue;
        if (filterByChanged && !changedFilesSet!.has(f.filePath)) continue;
        counts[f.severity]++;
      }
      return { severityCounts: counts };
    }, [
      findings,
      selectedCategories,
      onlyPendingFindings,
      onlyChangedSincePrevRun,
      changedFilesSet
    ]);

    const totalPendingFindingsCount = useMemo(() => {
      const filterByChanged =
        onlyChangedSincePrevRun && Boolean(changedFilesSet && changedFilesSet.size > 0);
      let count = 0;
      for (const f of findings) {
        if (f.shadow || f.decision !== 'pending') continue;
        if (!matchesFilterTab(f, selectedCategories)) continue;
        if (!matchesSelectedSeverities(f, selectedSeverities)) continue;
        if (filterByChanged && !changedFilesSet!.has(f.filePath)) continue;
        count++;
      }
      return count;
    }, [
      findings,
      selectedCategories,
      selectedSeverities,
      onlyChangedSincePrevRun,
      changedFilesSet
    ]);

    const highestSelectedSeverity: FindingSeverity | null = useMemo(() => {
      for (const sev of SEVERITY_FILTER_ORDER) {
        if (selectedSeverities.includes(sev)) return sev;
      }
      return null;
    }, [selectedSeverities]);

    const toggleSingleSeverity = (sev: FindingSeverity) => {
      const exists = selectedSeverities.includes(sev);
      const next = exists
        ? selectedSeverities.filter((s) => s !== sev)
        : [...selectedSeverities, sev];
      // Selecting all 5 levels is equivalent to showing all severities
      if (next.length >= SEVERITY_FILTER_ORDER.length) {
        onChangeSelectedSeverities([]);
      } else {
        onChangeSelectedSeverities(next);
      }
    };

    const findingsByUnit = useMemo(() => {
      const map = new Map<string, Finding[]>();
      const filterByChanged =
        onlyChangedSincePrevRun && Boolean(changedFilesSet && changedFilesSet.size > 0);
      for (const f of findings) {
        if (f.shadow) continue;
        if (!matchesFilterTab(f, selectedCategories)) continue;
        if (!matchesSelectedSeverities(f, selectedSeverities)) continue;
        if (filterByChanged && !changedFilesSet!.has(f.filePath)) continue;
        const list = map.get(f.unitId) ?? [];
        list.push(f);
        map.set(f.unitId, list);
      }
      return map;
    }, [findings, selectedCategories, selectedSeverities, onlyChangedSincePrevRun, changedFilesSet]);

    const reviewableUnits = useMemo(
      () => units.filter((u) => !(u.riskTier === 'noise' || u.files.every((f) => f.isNoise))),
      [units]
    );

    const activeUnitsCount = reviewableUnits.length;

    const hasAnyActiveFinding = useMemo(
      () => findings.some((f) => !f.shadow),
      [findings]
    );

    const defaultStatusFilters: SidebarStatusKey[] = useMemo(
      () => (hasAnyActiveFinding ? WITH_FINDINGS_STATUS_PRESET : []),
      [hasAnyActiveFinding]
    );

    const { statusCounts, withFindingsCount, reviewedActiveUnitsCount } = useMemo(() => {
      const filterByChanged =
        onlyChangedSincePrevRun && Boolean(changedFilesSet && changedFilesSet.size > 0);
      const counts: Record<SidebarStatusKey, number> = {
        pending: 0,
        resolved: 0,
        clean: 0
      };
      let withFindings = 0;
      let reviewed = 0;

      for (const u of reviewableUnits) {
        if (filterByChanged && !u.files.some((f) => changedFilesSet!.has(f.path))) continue;
        if (reviewedUnitIds.has(u.id)) reviewed++;

        const list = findingsByUnit.get(u.id) ?? [];
        const total = list.length;
        const pending = list.reduce((sum, f) => sum + (f.decision === 'pending' ? 1 : 0), 0);
        if (total === 0) {
          counts.clean++;
        } else {
          withFindings++;
          if (pending > 0) counts.pending++;
          else counts.resolved++;
        }
      }

      return {
        statusCounts: counts,
        withFindingsCount: withFindings,
        reviewedActiveUnitsCount: reviewed
      };
    }, [
      reviewableUnits,
      findingsByUnit,
      onlyChangedSincePrevRun,
      changedFilesSet,
      reviewedUnitIds
    ]);

    const isReviewQueue = reviewQueueCount !== undefined;
    const isStatusAll = selectedStatuses.length === 0 && !isReviewQueue;
    const isStatusWithFindingsPreset = isWithFindingsStatusPreset(selectedStatuses);
    const isStatusNonDefault =
      !isReviewQueue && !sameSidebarStatuses(selectedStatuses, defaultStatusFilters);
    const activeExtraFilterCount =
      (isCategoryFiltered ? 1 : 0) +
      (isSeverityFiltered ? 1 : 0) +
      (onlyPendingFindings ? 1 : 0) +
      (hideReviewed ? 1 : 0) +
      (isStatusNonDefault || isReviewQueue ? 1 : 0);
    const hasAnyMenuFilter = !isStatusAll || activeExtraFilterCount > 0;

    const severityChipLabel = isCritHighPreset
      ? 'Crit/High'
      : selectedSeverities.length === 1
        ? SEVERITY_META[selectedSeverities[0]].label
        : `${selectedSeverities.length} mức`;

    const severityChipClass =
      highestSelectedSeverity === 'critical'
        ? 'bg-rose-500/14 text-rose-700 dark:text-rose-300'
        : highestSelectedSeverity === 'high'
          ? 'bg-amber-500/14 text-amber-800 dark:text-amber-300'
          : highestSelectedSeverity === 'medium'
            ? 'bg-violet-500/14 text-violet-700 dark:text-violet-300'
            : 'bg-sky-500/14 text-sky-700 dark:text-sky-300';

    const statusSummaryLabel = isReviewQueue ? 'Cần xem' : formatSidebarStatusLabel(selectedStatuses);
    const statusChipLabel = isStatusAll
      ? 'Tất cả'
      : isStatusWithFindingsPreset
        ? 'Có lỗi'
        : selectedStatuses.length === 1
          ? SIDEBAR_STATUS_LABEL[selectedStatuses[0]]
          : `${selectedStatuses.length} trạng thái`;

    const categorySummaryLabel = formatCategorySelectionLabel(selectedCategories);

    const filterTooltipParts = [`Trạng thái: ${statusSummaryLabel}`];
    if (isCategoryFiltered) {
      filterTooltipParts.push(`Loại: ${categorySummaryLabel}`);
    }
    if (isSeverityFiltered) {
      filterTooltipParts.push(
        `Mức độ: ${SEVERITY_FILTER_ORDER.filter((s) => selectedSeverities.includes(s))
          .map((s) => SEVERITY_META[s].label)
          .join(', ')}`
      );
    }
    if (onlyPendingFindings) filterTooltipParts.push('Chỉ lỗi chưa xử lý');
    if (hideReviewed) filterTooltipParts.push('Ẩn đã xem');
    const filterButtonTooltip = `Bộ lọc hợp nhất (${filterTooltipParts.join(' · ')})`;

    const handleResetPopoverFilters = () => {
      if (isCategoryFiltered) onChangeSelectedCategories([]);
      if (selectedSeverities.length > 0) onChangeSelectedSeverities([]);
      if (isStatusNonDefault || isReviewQueue) onChangeSelectedStatuses(defaultStatusFilters);
      if (onlyPendingFindings && onToggleOnlyPendingFindings) onToggleOnlyPendingFindings();
      if (hideReviewed) onToggleHideReviewed();
    };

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
      return Array.from(map.entries())
        .sort((a, b) => {
          const aIdx = clusterOrder.get(a[0]) ?? 999;
          const bIdx = clusterOrder.get(b[0]) ?? 999;
          return aIdx - bIdx;
        })
        .map(([name, clusterUnits]) => {
          let pendingCount = 0;
          let totalCount = 0;
          const pendingItems: Finding[] = [];
          for (const u of clusterUnits) {
            for (const f of findingsByUnit.get(u.id) ?? []) {
              totalCount++;
              if (f.decision === 'pending') {
                pendingCount++;
                pendingItems.push(f);
              }
            }
          }
          const severityLevel = getPendingSeverityLevel(pendingItems);
          return {
            name,
            units: clusterUnits,
            pendingCount,
            allResolved: totalCount > 0 && pendingCount === 0,
            severityLevel
          };
        });
    }, [groupMode, orderedUnits, clusters, findingsByUnit]);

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
        let totalCount = 0;
        const pendingItems: Finding[] = [];
        for (const u of sortedUnits) {
          const uFindings = findingsByUnit.get(u.id) ?? [];
          for (const f of uFindings) {
            totalCount++;
            if (f.decision === 'pending') {
              pendingCount++;
              pendingItems.push(f);
            }
          }
        }
        const severityLevel = getPendingSeverityLevel(pendingItems);

        return [
          {
            id: chapterId,
            meta: READING_CHAPTER_META[chapterId],
            units: sortedUnits,
            pendingCount,
            allResolved: totalCount > 0 && pendingCount === 0,
            severityLevel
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

      const pendingLevel = getPendingSeverityLevel(pendingFindings);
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
          aria-current={isSelected ? 'true' : undefined}
          type="button"
          onClick={() => onSelectUnit(unit.id)}
          title={unit.basePath || unit.files[0]?.path || unit.name}
          className={`group relative flex w-full flex-col gap-1.5 rounded-lg px-2.5 py-2 text-left transition-all duration-150 ${
            isSelected
              ? 'bg-white ring-1 ring-inset ring-indigo-500/40 shadow-[0_6px_18px_-8px_rgba(79,70,229,0.24),0_1px_4px_-1px_rgba(15,23,42,0.07)] dark:bg-[#191d2c] dark:ring-indigo-400/40 dark:shadow-[0_8px_22px_-8px_rgba(0,0,0,0.65)]'
              : 'hover:translate-x-[1.5px] hover:bg-white/75 dark:hover:bg-[var(--bg-hover)]'
          } ${isReviewed && !isSelected ? 'opacity-70 hover:opacity-100' : ''}`}
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              {isReviewed ? (
                <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-700 dark:text-emerald-400" />
              ) : (
                <span
                  className={`h-2 w-2 shrink-0 rounded-full ${
                    pendingCount > 0
                      ? PENDING_LEVEL_DOT_CLASS[pendingLevel]
                      : allResolved
                        ? 'bg-emerald-500'
                        : 'bg-[var(--text-muted)]/35'
                  }`}
                />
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
                data-ui-guide="sidebar-risk-badge"
                className={`shrink-0 rounded-full px-1.5 py-0.5 font-mono text-[10px] font-bold tabular-nums ${PENDING_LEVEL_BADGE_CLASS[pendingLevel]}`}
                title={`${pendingCount} lỗi chờ xử lý (${PENDING_LEVEL_LABEL[pendingLevel]}) / ${totalCount} tổng`}
              >
                {pendingCount}
              </span>
            ) : allResolved ? (
              <span
                data-ui-guide="sidebar-risk-badge"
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
                  className="rounded bg-white/90 px-1.5 py-0 font-mono text-[9px] font-medium text-slate-600 ring-1 ring-slate-200/80 dark:bg-[var(--bg-surface-2)] dark:text-[var(--text-muted)] dark:ring-0"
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
                  data-ui-guide="sidebar-risk-badge"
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
        className={`flex shrink-0 flex-col border-r border-slate-200/80 bg-[#f4f6fa] dark:border-r-0 dark:bg-[var(--bg-elevated)] ${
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
          <div
            data-ui-guide="sidebar-sort-tabs"
            className="grid grid-cols-3 rounded-lg bg-slate-200/70 p-0.5 dark:bg-[var(--bg-canvas)]/75"
          >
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

          {/* Search Input + Unified Filter Icon Button (single compact row) */}
          <div ref={filterMenuRef} className="relative flex items-center gap-1.5">
            <div className="relative min-w-0 flex-1">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
              <input
                type="text"
                value={search}
                onFocus={() => setFilterMenuOpen(false)}
                onChange={(e) => onChangeSearch(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    e.preventDefault();
                    e.stopPropagation();
                    if (search) onChangeSearch('');
                    e.currentTarget.blur();
                  }
                }}
                placeholder="Tìm component, file..."
                className={`h-8 w-full rounded-lg bg-white pl-8 text-xs text-[var(--text-primary)] ring-1 ring-slate-200/85 placeholder:text-[var(--text-muted)] transition-colors focus:ring-indigo-400/60 focus:outline-none dark:bg-[var(--bg-canvas)] dark:ring-0 dark:focus:bg-[var(--bg-surface)] ${
                  search.length > 0 ? 'pr-14' : 'pr-11'
                }`}
              />
              <div className="absolute right-1.5 top-1/2 flex -translate-y-1/2 items-center gap-1">
                <span
                  className="pointer-events-none font-mono text-[10px] text-[var(--text-muted)] tabular-nums"
                  title={`${orderedUnits.length} đang hiển thị / ${activeUnitsCount} tổng (${statusSummaryLabel})`}
                >
                  {orderedUnits.length}/{activeUnitsCount}
                </span>
                {search.length > 0 && (
                  <button
                    type="button"
                    onClick={() => onChangeSearch('')}
                    title="Xóa từ khóa tìm kiếm"
                    className="rounded p-0.5 text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  >
                    <X className="h-3 w-3" />
                  </button>
                )}
              </div>
            </div>

            {/* Single Unified Filter Trigger + 3-Axis Context Menu (right side of search bar) */}
            <button
              type="button"
              data-ui-guide="sidebar-quick-filters"
              onClick={() => setFilterMenuOpen((v) => !v)}
              aria-haspopup="menu"
              aria-expanded={filterMenuOpen}
              aria-label="Bộ lọc hợp nhất (Loại lỗi, Mức độ, Trạng thái)"
              title={filterButtonTooltip}
              className={`inline-flex h-8 shrink-0 items-center justify-center gap-1 rounded-lg px-2 font-medium transition-colors ${
                filterMenuOpen
                  ? 'bg-violet-500/22 text-violet-700 dark:text-violet-300'
                  : hasAnyMenuFilter
                    ? 'bg-violet-500/14 text-violet-700 hover:bg-violet-500/20 dark:text-violet-300'
                    : 'bg-[var(--bg-canvas)] text-[var(--text-muted)] hover:bg-[var(--bg-surface)] hover:text-[var(--text-secondary)]'
              }`}
            >
              <Filter className="h-3.5 w-3.5 shrink-0" />
              {activeExtraFilterCount > 0 ? (
                <span className="font-mono text-[10.5px] font-bold leading-none tabular-nums">
                  {activeExtraFilterCount}
                </span>
              ) : !isStatusAll ? (
                <span
                  className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                    isStatusWithFindingsPreset
                      ? 'bg-violet-500'
                      : SIDEBAR_STATUS_DOT_CLASS[selectedStatuses[0]]
                  }`}
                />
              ) : null}
            </button>

            {unreviewedCount > 0 && onMarkAllViewed && (
              <button
                type="button"
                onClick={onMarkAllViewed}
                aria-label={`Đánh dấu đã xem tất cả (${unreviewedCount} nhóm)`}
                title={`Đánh dấu đã xem tất cả (${unreviewedCount} nhóm chưa xem)`}
                className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[var(--bg-canvas)] text-[var(--text-muted)] transition-colors hover:bg-emerald-500/14 hover:text-emerald-700 dark:hover:text-emerald-300"
              >
                <CheckCheck className="h-3.5 w-3.5 shrink-0" />
              </button>
            )}

            <MotionPopover
              open={filterMenuOpen}
              align="right"
              role="menu"
              ariaLabel="Bộ lọc hợp nhất Sidebar"
              className="prism-modal absolute left-0 top-full z-50 mt-1.5 flex max-h-[calc(100vh-170px)] w-[min(316px,calc(100vw-20px))] flex-col gap-1.5 overflow-y-auto rounded-2xl p-2 shadow-xl"
            >
                  {/* Popover Header */}
                  <div className="flex items-center justify-between px-1.5 pt-0.5">
                    <span className="text-[10.5px] font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
                      Bộ lọc
                    </span>
                    {activeExtraFilterCount > 0 && (
                      <button
                        type="button"
                        onClick={handleResetPopoverFilters}
                        className="text-[10.5px] font-medium text-violet-700 transition-colors hover:underline dark:text-violet-300"
                      >
                        Đặt lại
                      </button>
                    )}
                  </div>

                  {/* Section 1: Loại lỗi (Category — Multi-select + All preset) */}
                  <div className="rounded-xl bg-[var(--bg-canvas)]/70 p-1.5">
                    <div className="flex items-center justify-between gap-1 px-1.5 pb-1">
                      <span className="text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                        Loại lỗi
                      </span>
                      <div className="flex items-center gap-1.5">
                        <span className="font-mono text-[9.5px] text-[var(--text-muted)]">
                          1–5
                        </span>
                        <button
                          type="button"
                          onClick={() => onChangeSelectedCategories([])}
                          className={`rounded-md px-1.5 py-0.5 text-[10px] font-medium transition-colors ${
                            !isCategoryFiltered
                              ? 'bg-violet-500/16 text-violet-700 dark:text-violet-300'
                              : 'text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                          }`}
                          title={`Hiển thị tất cả loại lỗi (${categoryStats.all.pending} đang chờ · Phím 1)`}
                        >
                          Tất cả
                        </button>
                      </div>
                    </div>

                    {/* 4 Specific Categories in crisp 2x2 multi-select grid */}
                    <div className="grid grid-cols-2 gap-1">
                      {REVIEW_TABS.filter((t) => t.id !== 'all').map((tab) => {
                        const catId = tab.id as ReviewCategoryFilter;
                        const vis = CATEGORY_FILTER_VISUALS[catId];
                        const stat = categoryStats[catId];
                        const checked = selectedCategories.includes(catId);
                        const drained = stat.total > 0 && stat.pending === 0;
                        return (
                          <button
                            key={catId}
                            type="button"
                            role="menuitemcheckbox"
                            aria-checked={checked}
                            title={`${tab.label} (Phím ${tab.hotkey}) — ${tab.tooltip}`}
                            onClick={() => toggleSingleCategory(catId)}
                            className={`flex items-center justify-between gap-1.5 rounded-lg px-2 py-1.5 text-left text-[11px] transition-colors ${
                              checked
                                ? vis.activeClass
                                : stat.total === 0
                                  ? 'text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-secondary)]'
                                  : 'text-[var(--text-primary)] hover:bg-[var(--bg-hover)]'
                            }`}
                          >
                            <span className="flex min-w-0 items-center gap-1.5">
                              {vis.icon}
                              <span className="truncate">{vis.shortLabel}</span>
                            </span>
                            <span className="flex shrink-0 items-center gap-1">
                              {drained ? (
                                <span className="inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-full bg-emerald-500/18 text-emerald-700 dark:text-emerald-300">
                                  <Check className="h-2.5 w-2.5 stroke-[3]" />
                                </span>
                              ) : (
                                <span
                                  className={`shrink-0 font-mono text-[10px] tabular-nums ${
                                    stat.pending === 0
                                      ? 'text-[var(--text-muted)]/75'
                                      : checked
                                        ? 'font-bold'
                                        : 'text-[var(--text-secondary)]'
                                  }`}
                                >
                                  {stat.pending}
                                </span>
                              )}
                              {checked && <Check className="h-3 w-3 shrink-0 stroke-[2.5]" />}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  {/* Section 2: Mức độ lỗi (Severity — Quick Presets + 5-level multi-select) */}
                  <div className="rounded-xl bg-[var(--bg-canvas)]/70 p-1.5">
                    <div className="flex items-center justify-between gap-1 px-1.5 pb-1">
                      <span className="text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                        Mức độ
                      </span>
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() => onChangeSelectedSeverities([])}
                          className={`rounded-md px-1.5 py-0.5 text-[10px] font-medium transition-colors ${
                            !isSeverityFiltered
                              ? 'bg-violet-500/16 text-violet-700 dark:text-violet-300'
                              : 'text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                          }`}
                        >
                          Tất cả
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            onChangeSelectedSeverities(
                              isCritHighPreset ? [] : ['critical', 'high']
                            )
                          }
                          className={`rounded-md px-1.5 py-0.5 text-[10px] font-medium transition-colors ${
                            isCritHighPreset
                              ? 'bg-rose-500/16 text-rose-700 dark:text-rose-300'
                              : 'text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                          }`}
                        >
                          Crit/High
                        </button>
                      </div>
                    </div>

                    <div className="grid grid-cols-2 gap-1">
                      {SEVERITY_FILTER_ORDER.map((sev) => {
                        const checked = selectedSeverities.includes(sev);
                        const meta = SEVERITY_META[sev];
                        const count = severityCounts[sev];
                        return (
                          <button
                            key={sev}
                            type="button"
                            role="menuitemcheckbox"
                            aria-checked={checked}
                            onClick={() => toggleSingleSeverity(sev)}
                            className={`flex items-center justify-between gap-1.5 rounded-lg px-2 py-1.5 text-left text-[11px] transition-colors ${
                              checked
                                ? 'bg-violet-500/16 font-semibold text-violet-700 dark:text-violet-300'
                                : count === 0
                                  ? 'text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-secondary)]'
                                  : 'text-[var(--text-primary)] hover:bg-[var(--bg-hover)]'
                            }`}
                          >
                            <span className="flex min-w-0 items-center gap-1.5">
                              <span
                                className={`h-2 w-2 shrink-0 rounded-full ${meta.dotClass}`}
                              />
                              <span className="truncate">{meta.label}</span>
                            </span>
                            <span className="flex shrink-0 items-center gap-1">
                              <span className="font-mono text-[10px] text-[var(--text-muted)] tabular-nums">
                                {count}
                              </span>
                              {checked && <Check className="h-3 w-3 shrink-0 stroke-[2.5]" />}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  {/* Section 3: Trạng thái nhóm & Hiển thị (Quick Presets + 3-state multi-select) */}
                  <div className="rounded-xl bg-[var(--bg-canvas)]/70 p-1.5">
                    <div className="flex items-center justify-between gap-1 px-1.5 pb-1">
                      <span className="text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                        Trạng thái nhóm
                      </span>
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() => onChangeSelectedStatuses([])}
                          title={`Hiển thị toàn bộ ${activeUnitsCount} nhóm trong PR`}
                          className={`rounded-md px-1.5 py-0.5 text-[10px] font-medium transition-colors ${
                            isStatusAll
                              ? 'bg-violet-500/16 text-violet-700 dark:text-violet-300'
                              : 'text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                          }`}
                        >
                          Tất cả
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            onChangeSelectedStatuses(
                              isStatusWithFindingsPreset ? [] : WITH_FINDINGS_STATUS_PRESET
                            )
                          }
                          title={`Chỉ hiện ${withFindingsCount} nhóm có ít nhất 1 lỗi (Chờ xử lý + Đã xử lý)`}
                          className={`rounded-md px-1.5 py-0.5 text-[10px] font-medium transition-colors ${
                            isStatusWithFindingsPreset
                              ? 'bg-violet-500/16 text-violet-700 dark:text-violet-300'
                              : 'text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                          }`}
                        >
                          Có lỗi ({withFindingsCount})
                        </button>
                      </div>
                    </div>

                    <div className="grid grid-cols-2 gap-1">
                      {SIDEBAR_STATUS_OPTIONS.map((opt) => {
                        const checked = selectedStatuses.includes(opt.id);
                        const count = statusCounts[opt.id];
                        return (
                          <button
                            key={opt.id}
                            type="button"
                            role="menuitemcheckbox"
                            aria-checked={checked}
                            title={opt.description}
                            onClick={() => toggleSingleStatus(opt.id)}
                            className={`flex items-center justify-between gap-1.5 rounded-lg px-2 py-1.5 text-left text-[11px] transition-colors ${
                              checked
                                ? 'bg-violet-500/16 font-semibold text-violet-700 dark:text-violet-300'
                                : count === 0
                                  ? 'text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-secondary)]'
                                  : 'text-[var(--text-primary)] hover:bg-[var(--bg-hover)]'
                            }`}
                          >
                            <span className="flex min-w-0 items-center gap-1.5">
                              <span
                                className={`h-2 w-2 shrink-0 rounded-full ${opt.dotClass}`}
                              />
                              <span className="truncate">{opt.label}</span>
                            </span>
                            <span className="flex shrink-0 items-center gap-1">
                              <span className="font-mono text-[10px] text-[var(--text-muted)] tabular-nums">
                                {count}
                              </span>
                              {checked && <Check className="h-3 w-3 shrink-0 stroke-[2.5]" />}
                            </span>
                          </button>
                        );
                      })}
                    </div>

                    {/* Pending-only findings toggle (syncs across Sidebar + Diff + Cards) */}
                    {onToggleOnlyPendingFindings && (
                      <button
                        type="button"
                        role="menuitemcheckbox"
                        aria-checked={onlyPendingFindings}
                        onClick={onToggleOnlyPendingFindings}
                        title="Chỉ hiện lỗi chưa review — ẩn các lỗi đã chấp nhận/bỏ qua kể cả xử lý chung rule (phím u)"
                        className={`mt-1 flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-[11px] transition-colors ${
                          onlyPendingFindings
                            ? 'bg-amber-500/14 font-semibold text-amber-800 dark:text-amber-300'
                            : 'text-[var(--text-primary)] hover:bg-[var(--bg-hover)]'
                        }`}
                      >
                        <span className="flex min-w-0 items-center gap-1.5">
                          <span className="h-2 w-2 shrink-0 rounded-full bg-amber-500" />
                          <span className="truncate">Chỉ lỗi chưa xử lý</span>
                          <span className="font-mono text-[10px] font-normal text-[var(--text-muted)] tabular-nums">
                            ({totalPendingFindingsCount})
                          </span>
                        </span>
                        <span className="flex shrink-0 items-center gap-1.5">
                          <kbd className="rounded bg-[var(--bg-surface-2)] px-1 font-mono text-[9.5px] font-normal text-[var(--text-muted)]">
                            u
                          </kbd>
                          <span
                            aria-hidden="true"
                            className={`relative inline-flex h-4 w-7 shrink-0 items-center rounded-full transition-colors ${
                              onlyPendingFindings ? 'bg-amber-500' : 'bg-[var(--bg-surface-2)]'
                            }`}
                          >
                            <span
                              className={`h-3 w-3 rounded-full bg-white shadow-sm transition-transform ${
                                onlyPendingFindings ? 'translate-x-3.5' : 'translate-x-0.5'
                              }`}
                            />
                          </span>
                        </span>
                      </button>
                    )}

                    {/* Hide Reviewed toggle */}
                    <button
                      type="button"
                      role="menuitemcheckbox"
                      aria-checked={hideReviewed}
                      onClick={onToggleHideReviewed}
                      title="Ẩn các mục đã đánh dấu Đã xem (phím v)"
                      className={`mt-1 flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-[11px] transition-colors ${
                        hideReviewed
                          ? 'bg-emerald-500/14 font-semibold text-emerald-700 dark:text-emerald-300'
                          : 'text-[var(--text-primary)] hover:bg-[var(--bg-hover)]'
                      }`}
                    >
                      <span className="flex min-w-0 items-center gap-1.5">
                        <EyeOff className="h-3 w-3 shrink-0 text-emerald-600 dark:text-emerald-400" />
                        <span className="truncate">Ẩn đã xem</span>
                        {reviewedActiveUnitsCount > 0 && (
                          <span className="font-mono text-[10px] font-normal text-[var(--text-muted)] tabular-nums">
                            ({reviewedActiveUnitsCount})
                          </span>
                        )}
                      </span>
                      <span className="flex shrink-0 items-center gap-1.5">
                        <kbd className="rounded bg-[var(--bg-surface-2)] px-1 font-mono text-[9.5px] font-normal text-[var(--text-muted)]">
                          v
                        </kbd>
                        <span
                          aria-hidden="true"
                          className={`relative inline-flex h-4 w-7 shrink-0 items-center rounded-full transition-colors ${
                            hideReviewed ? 'bg-emerald-500' : 'bg-[var(--bg-surface-2)]'
                          }`}
                        >
                          <span
                            className={`h-3 w-3 rounded-full bg-white shadow-sm transition-transform ${
                              hideReviewed ? 'translate-x-3.5' : 'translate-x-0.5'
                            }`}
                          />
                        </span>
                      </span>
                    </button>
                    {unreviewedCount > 0 && onMarkAllViewed && (
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setFilterMenuOpen(false);
                          onMarkAllViewed();
                        }}
                        className="mt-0.5 flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-[11px] font-medium text-emerald-700 transition-colors hover:bg-emerald-500/12 dark:text-emerald-300"
                      >
                        <span className="flex min-w-0 items-center gap-1.5">
                          <CheckCheck className="h-3.5 w-3.5 shrink-0" />
                          <span className="truncate">Đánh dấu đã xem tất cả</span>
                        </span>
                        <span className="shrink-0 font-mono text-[10px] tabular-nums opacity-80">
                          {unreviewedCount}
                        </span>
                      </button>
                    )}
                  </div>
            </MotionPopover>
          </div>

          {/* Removable Active Filter Chips Row (only shown when extra filters or delta toggle exist) */}
          {(isCategoryFiltered ||
            isSeverityFiltered ||
            isStatusNonDefault ||
            isReviewQueue ||
            onlyPendingFindings ||
            hideReviewed ||
            changedFilesCount > 0) && (
            <div
              data-testid="sidebar-active-chips"
              className="flex flex-wrap items-center gap-1 text-[10.5px]"
            >
              {isReviewQueue && (
                <button
                  type="button"
                  onClick={onResetFilters}
                  title="Hiển thị tất cả thay đổi"
                  className="inline-flex h-[22px] items-center gap-1 rounded-md bg-amber-500/14 px-1.5 text-[10px] font-semibold text-amber-800 transition-colors hover:bg-amber-500/24 dark:text-amber-300"
                >
                  Cần xem
                  <X aria-hidden="true" className="h-2.5 w-2.5 shrink-0" />
                </button>
              )}
              {isCategoryFiltered && (
                <button
                  type="button"
                  onClick={() => onChangeSelectedCategories([])}
                  title={`Đang lọc loại: ${categorySummaryLabel} — bấm để bỏ`}
                  className={`inline-flex h-[22px] max-w-[140px] items-center gap-1 rounded-md px-1.5 text-[10px] font-semibold transition-opacity hover:opacity-80 ${
                    selectedCategories.length === 1
                      ? CATEGORY_FILTER_VISUALS[selectedCategories[0]].chipClass
                      : 'bg-violet-500/14 text-violet-700 dark:text-violet-300'
                  }`}
                >
                  {selectedCategories.length === 1
                    ? CATEGORY_FILTER_VISUALS[selectedCategories[0]].icon
                    : CATEGORY_FILTER_VISUALS.all.icon}
                  <span className="truncate">
                    {selectedCategories.length === 1
                      ? CATEGORY_FILTER_VISUALS[selectedCategories[0]].shortLabel
                      : `${selectedCategories.length} loại lỗi`}
                  </span>
                  <X className="h-2.5 w-2.5 shrink-0 opacity-70" />
                </button>
              )}

              {isSeverityFiltered && (
                <button
                  type="button"
                  onClick={() => onChangeSelectedSeverities([])}
                  title={`Đang lọc mức độ: ${SEVERITY_FILTER_ORDER.filter((s) =>
                    selectedSeverities.includes(s)
                  )
                    .map((s) => SEVERITY_META[s].label)
                    .join(', ')} — bấm để bỏ`}
                  className={`inline-flex h-[22px] items-center gap-1 rounded-md px-1.5 text-[10px] font-semibold transition-opacity hover:opacity-80 ${severityChipClass}`}
                >
                  <span className="inline-flex shrink-0 items-center -space-x-0.5">
                    {SEVERITY_FILTER_ORDER.filter((s) => selectedSeverities.includes(s))
                      .slice(0, 3)
                      .map((sev) => (
                        <span
                          key={sev}
                          className={`h-1.5 w-1.5 rounded-full ${SEVERITY_META[sev].dotClass}`}
                        />
                      ))}
                  </span>
                  <span className="whitespace-nowrap">{severityChipLabel}</span>
                  <X className="h-2.5 w-2.5 shrink-0 opacity-70" />
                </button>
              )}

              {isStatusNonDefault && (
                <button
                  type="button"
                  onClick={() => onChangeSelectedStatuses(defaultStatusFilters)}
                  title={`Trạng thái: ${statusSummaryLabel} — bấm để về mặc định`}
                  className="inline-flex h-[22px] items-center gap-1 rounded-md bg-[var(--bg-surface)] px-1.5 text-[10px] font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  {isStatusAll ? (
                    <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-sky-500/75" />
                  ) : isStatusWithFindingsPreset ? (
                    <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-violet-500" />
                  ) : (
                    <span className="inline-flex shrink-0 items-center -space-x-0.5">
                      {SIDEBAR_STATUS_ORDER.filter((s) => selectedStatuses.includes(s)).map((s) => (
                        <span
                          key={s}
                          className={`h-1.5 w-1.5 rounded-full ${SIDEBAR_STATUS_DOT_CLASS[s]}`}
                        />
                      ))}
                    </span>
                  )}
                  <span className="whitespace-nowrap">{statusChipLabel}</span>
                  <X className="h-2.5 w-2.5 shrink-0 opacity-65" />
                </button>
              )}

              {onlyPendingFindings && onToggleOnlyPendingFindings && (
                <button
                  type="button"
                  onClick={onToggleOnlyPendingFindings}
                  title="Đang lọc chỉ hiện lỗi chưa xử lý (phím u) — bấm để hiện tất cả"
                  className="inline-flex h-[22px] items-center gap-1 rounded-md bg-amber-500/14 px-1.5 text-[10px] font-semibold text-amber-800 transition-opacity hover:opacity-80 dark:text-amber-300"
                >
                  <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-500" />
                  <span className="whitespace-nowrap">Chưa xử lý</span>
                  <X className="h-2.5 w-2.5 shrink-0 opacity-70" />
                </button>
              )}

              {hideReviewed && (
                <button
                  type="button"
                  onClick={onToggleHideReviewed}
                  title="Đang ẩn mục đã xem — bấm để hiện lại"
                  className="inline-flex h-[22px] items-center gap-1 rounded-md bg-emerald-500/14 px-1.5 text-[10px] font-semibold text-emerald-700 transition-opacity hover:opacity-80 dark:text-emerald-300"
                >
                  <EyeOff className="h-2.5 w-2.5 shrink-0" />
                  <span className="whitespace-nowrap">Ẩn xem</span>
                  <X className="h-2.5 w-2.5 shrink-0 opacity-70" />
                </button>
              )}

              {changedFilesCount > 0 && (
                <button
                  type="button"
                  onClick={onToggleOnlyChangedSincePrevRun}
                  className={`inline-flex h-[22px] items-center gap-1 rounded-md px-1.5 font-medium transition-colors ${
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
          )}
        </div>

        {/* Scrollable Units List */}
        <div ref={listContainerRef} className="flex-1 overflow-y-auto p-1.5">
          {orderedUnits.length === 0 ? (
            <div className="flex flex-col items-center justify-center px-4 py-12 text-center">
              <p className="text-xs font-medium text-[var(--text-secondary)]">
                {reviewQueueCount === 0
                  ? 'Đã xử lý hết nhóm cần xem'
                  : onlyPendingFindings &&
                      !search &&
                      !isCategoryFiltered &&
                      !isSeverityFiltered &&
                      !hideReviewed
                    ? 'Đã xử lý hết lỗi chờ review'
                    : 'Không có mục nào khớp bộ lọc'}
              </p>
              {reviewQueueCount !== 0 && (
                <p className="mt-1 text-[11px] text-[var(--text-muted)]">
                  {onlyPendingFindings &&
                  !search &&
                  !isCategoryFiltered &&
                  !isSeverityFiltered &&
                  !hideReviewed
                    ? 'Tắt “Chỉ lỗi chưa xử lý” (phím u) để xem lại các nhóm đã xử lý hoặc sạch lỗi.'
                    : 'Thử đổi trạng thái trong bộ lọc, tắt “Ẩn đã xem” hoặc xóa từ khóa tìm kiếm.'}
                </p>
              )}
              {(Boolean(search) ||
                !isStatusAll ||
                isCategoryFiltered ||
                isSeverityFiltered ||
                onlyPendingFindings ||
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
                      if (isCategoryFiltered) onChangeSelectedCategories([]);
                      if (!isStatusAll) onChangeSelectedStatuses([]);
                      if (isSeverityFiltered) onChangeSelectedSeverities([]);
                      if (onlyPendingFindings && onToggleOnlyPendingFindings) {
                        onToggleOnlyPendingFindings();
                      }
                      if (hideReviewed) onToggleHideReviewed();
                      if (onlyChangedSincePrevRun) onToggleOnlyChangedSincePrevRun();
                    }
                  }}
                  className="mt-3 inline-flex items-center gap-1.5 rounded-lg bg-violet-500/14 px-2.5 py-1.5 text-[11px] font-semibold text-violet-700 transition-colors hover:bg-violet-500/22 dark:text-violet-300"
                >
                  <X className="h-3 w-3" />
                  Hiển thị tất cả
                </button>
              )}
            </div>
          ) : groupMode === 'risk' ? (
            <div className="flex flex-col gap-1">{riskSortedUnits.map(renderUnitCard)}</div>
          ) : groupMode === 'chapters' ? (
            <div className="flex flex-col gap-2">
              {groupedByChapter.length >= 2 && (() => {
                const allCollapsed = groupedByChapter.every((c) => Boolean(collapsedChapters[c.id]));
                return (
                  <div className="flex items-center justify-between px-1 pb-0.5 text-[10px] text-[var(--text-muted)]">
                    <span>{groupedByChapter.length} chương</span>
                    <button
                      type="button"
                      onClick={() => {
                        if (allCollapsed) {
                          setCollapsedChapters({});
                        } else {
                          const next: Record<string, boolean> = {};
                          for (const c of groupedByChapter) next[c.id] = true;
                          setCollapsedChapters(next);
                        }
                      }}
                      className="font-medium text-violet-700 hover:underline dark:text-violet-300"
                    >
                      {allCollapsed ? 'Mở tất cả' : 'Thu gọn tất cả'}
                    </button>
                  </div>
                );
              })()}
              {groupedByChapter.map((chapter, chapterIdx) => {
                const isCollapsed = Boolean(collapsedChapters[chapter.id]);
                const cleanTitle = chapter.meta.label.replace(/^\d+\.\s*/, '');
                const hasSelected = chapter.units.some((u) => u.id === selectedUnitId);
                return (
                  <div
                    key={chapter.id}
                    className={
                      chapterIdx > 0
                        ? 'border-t border-slate-200/80 pt-2 dark:border-white/[0.06]'
                        : ''
                    }
                  >
                    <button
                      type="button"
                      aria-expanded={!isCollapsed}
                      onClick={() =>
                        setCollapsedChapters((prev) => ({
                          ...prev,
                          [chapter.id]: !prev[chapter.id]
                        }))
                      }
                      title={`${chapter.meta.label} — ${chapter.meta.description}`}
                      className={`flex w-full items-center justify-between gap-1.5 rounded-lg px-2 py-1.5 text-left transition-colors ${
                        hasSelected
                          ? 'bg-indigo-500/[0.06] hover:bg-indigo-500/[0.1] dark:bg-white/[0.04] dark:hover:bg-white/[0.06]'
                          : 'hover:bg-slate-900/[0.04] dark:hover:bg-white/[0.04]'
                      }`}
                    >
                      <div className="flex min-w-0 items-center gap-1.5">
                        {isCollapsed ? (
                          <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                        ) : (
                          <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                        )}
                        <span
                          className={`inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-md font-mono text-[10px] font-bold tabular-nums ${chapter.meta.accentClass}`}
                        >
                          {chapter.meta.step}
                        </span>
                        <span className="truncate text-[11px] font-semibold text-[var(--text-primary)]">
                          {cleanTitle}
                        </span>
                      </div>

                      <div className="flex shrink-0 items-center gap-1.5">
                        <span
                          className="text-[10px] font-medium text-[var(--text-muted)] tabular-nums"
                          title={`${chapter.units.length} nhóm code trong chương này`}
                        >
                          {chapter.units.length} mục
                        </span>
                        {chapter.pendingCount > 0 ? (
                          <span
                            data-ui-guide="sidebar-risk-badge"
                            className={`rounded-full px-1.5 py-0 font-mono text-[9.5px] font-bold tabular-nums ${PENDING_LEVEL_BADGE_CLASS[chapter.severityLevel]}`}
                            title={`${chapter.pendingCount} lỗi chờ xử lý (${PENDING_LEVEL_LABEL[chapter.severityLevel]})`}
                          >
                            {chapter.pendingCount}
                          </span>
                        ) : chapter.allResolved ? (
                          <span
                            className="inline-flex h-4 min-w-[16px] items-center justify-center rounded-full bg-emerald-500/15 px-1 text-emerald-700 dark:text-emerald-300"
                            title="Đã xử lý hết lỗi trong chương này"
                          >
                            <Check className="h-2.5 w-2.5 stroke-[3]" />
                          </span>
                        ) : null}
                      </div>
                    </button>

                    {!isCollapsed && (
                      <div className="ml-2.5 mt-1 flex flex-col gap-1 border-l border-slate-300/70 pl-2 dark:border-white/[0.08]">
                        {chapter.units.map(renderUnitCard)}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="flex flex-col gap-2">
              {groupedByCluster.length >= 2 && (() => {
                const allCollapsed = groupedByCluster.every((c) => Boolean(collapsedClusters[c.name]));
                return (
                  <div className="flex items-center justify-between px-1 pb-0.5 text-[10px] text-[var(--text-muted)]">
                    <span>{groupedByCluster.length} nhóm thư mục</span>
                    <button
                      type="button"
                      onClick={() => {
                        if (allCollapsed) {
                          setCollapsedClusters({});
                        } else {
                          const next: Record<string, boolean> = {};
                          for (const c of groupedByCluster) next[c.name] = true;
                          setCollapsedClusters(next);
                        }
                      }}
                      className="font-medium text-violet-700 hover:underline dark:text-violet-300"
                    >
                      {allCollapsed ? 'Mở tất cả' : 'Thu gọn tất cả'}
                    </button>
                  </div>
                );
              })()}
              {groupedByCluster.map((cluster, clusterIdx) => {
                const isCollapsed = Boolean(collapsedClusters[cluster.name]);
                const hasSelected = cluster.units.some((u) => u.id === selectedUnitId);
                return (
                  <div
                    key={cluster.name}
                    className={
                      clusterIdx > 0
                        ? 'border-t border-slate-200/80 pt-2 dark:border-white/[0.06]'
                        : ''
                    }
                  >
                    <button
                      type="button"
                      aria-expanded={!isCollapsed}
                      onClick={() =>
                        setCollapsedClusters((prev) => ({
                          ...prev,
                          [cluster.name]: !prev[cluster.name]
                        }))
                      }
                      title={`${cluster.name} (${cluster.units.length} file/nhóm)`}
                      className={`flex w-full items-center justify-between gap-1.5 rounded-lg px-2 py-1.5 text-left transition-colors ${
                        hasSelected
                          ? 'bg-indigo-500/[0.06] hover:bg-indigo-500/[0.1] dark:bg-white/[0.04] dark:hover:bg-white/[0.06]'
                          : 'hover:bg-slate-900/[0.04] dark:hover:bg-white/[0.04]'
                      }`}
                    >
                      <div className="flex min-w-0 items-center gap-1.5">
                        {isCollapsed ? (
                          <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                        ) : (
                          <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                        )}
                        <FolderTree className="h-3 w-3 shrink-0 text-violet-600/80 dark:text-violet-300/80" />
                        <span className="truncate font-sans text-[10.5px] font-semibold uppercase tracking-wide text-[var(--text-primary)]">
                          {cluster.name}
                        </span>
                      </div>

                      <div className="flex shrink-0 items-center gap-1.5">
                        <span
                          className="text-[10px] font-medium text-[var(--text-muted)] tabular-nums"
                          title={`${cluster.units.length} nhóm code trong thư mục này`}
                        >
                          {cluster.units.length} mục
                        </span>
                        {cluster.pendingCount > 0 ? (
                          <span
                            data-ui-guide="sidebar-risk-badge"
                            className={`rounded-full px-1.5 py-0 font-mono text-[9.5px] font-bold tabular-nums ${PENDING_LEVEL_BADGE_CLASS[cluster.severityLevel]}`}
                            title={`${cluster.pendingCount} lỗi chờ xử lý (${PENDING_LEVEL_LABEL[cluster.severityLevel]})`}
                          >
                            {cluster.pendingCount}
                          </span>
                        ) : cluster.allResolved ? (
                          <span
                            className="inline-flex h-4 min-w-[16px] items-center justify-center rounded-full bg-emerald-500/15 px-1 text-emerald-700 dark:text-emerald-300"
                            title="Đã xử lý hết lỗi trong nhóm này"
                          >
                            <Check className="h-2.5 w-2.5 stroke-[3]" />
                          </span>
                        ) : null}
                      </div>
                    </button>

                    {!isCollapsed && (
                      <div className="ml-2.5 mt-1 flex flex-col gap-1 border-l border-slate-300/70 pl-2 dark:border-white/[0.08]">
                        {cluster.units.map(renderUnitCard)}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Collapsible Bottom Drawer: Noise Collapsed */}
        {!isReviewQueue && noiseFiles.length > 0 && (
          <div className="bg-[var(--bg-canvas)]/45">
            <button
              type="button"
              data-ui-guide="sidebar-noise-drawer"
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
                      className={`relative flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1 text-left text-[11px] transition-all duration-150 ${
                        isNoiseSelected
                          ? 'bg-white font-semibold text-[var(--text-primary)] ring-1 ring-inset ring-indigo-500/35 shadow-[0_3px_10px_-4px_rgba(79,70,229,0.2),0_1px_2px_rgba(15,23,42,0.05)] dark:bg-[#191d2c] dark:ring-indigo-400/40'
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
