import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { EASE_OUT_EXPO } from './motion/PrismMotion';
import {
  AlertTriangle,
  ArrowDownLeft,
  ArrowRight,
  ArrowUpRight,
  Check,
  CheckCircle2,
  ChevronDown,
  Code2,
  Copy,
  Download,
  ExternalLink,
  Eye,
  FileCode2,
  Filter,
  GitBranch,
  ImageDown,
  Info,
  Layers,
  Loader2,
  Maximize2,
  Network,
  Radio,
  RefreshCw,
  Route,
  Search,
  ShieldCheck,
  X
} from 'lucide-react';
import type {
  AngularUnit,
  ArchifyBeforeAfterItem,
  ArchifyDiagramBundle,
  ArchifySequenceParticipant,
  ArchifySequenceStep,
  ArchifyValidationIssue,
  ArchitectureGraph,
  ArchitectureGraphEdge,
  ArchitectureGraphEdgeKind,
  ArchitectureGraphLane,
  ArchitectureGraphNode,
  ReviewRun,
  RiskTier
} from '@prism/shared';
import { apiClient } from '../api/client';
import { fileBasename, inferUnitChapter, RISK_META } from '../utils/format';

export interface ArchitectureGraphViewProps {
  run: ReviewRun;
  graph: ArchitectureGraph | null;
  archifyBundle?: ArchifyDiagramBundle | null;
  loading?: boolean;
  error?: string | null;
  editorLabel?: string;
  onSelectUnit: (unitId: string) => void;
  onJumpToFile: (filePath: string) => void;
  onPeekExternalFile?: (filePath: string, line: number, title?: string, subtitle?: string) => void;
  onOpenInEditor?: (filePath: string, line?: number) => void;
  onCopyMermaid?: (mermaid: string) => void;
}

type GraphFilterMode = 'all' | 'risk-focus' | 'circular' | 'blast-radius' | 'cross-feature';
type ZoomMode = '70' | '100' | '125' | 'fit';

interface LaneMeta {
  id: ArchitectureGraphLane;
  title: string;
  shortTitle: string;
  accentHex: string;
  headerBgHex: string;
  columnTintHex: string;
  pillClass: string;
  isExternal?: boolean;
}

const LANE_ORDER: ArchitectureGraphLane[] = [
  'contracts',
  'core-services',
  'routing-auth',
  'ui-components',
  'config-tests',
  'external'
];

const LANE_META: Record<ArchitectureGraphLane, LaneMeta> = {
  contracts: {
    id: 'contracts',
    title: '1. Contracts & Models',
    shortTitle: 'Contracts',
    accentHex: '#0ea5e9',
    headerBgHex: 'rgba(14, 165, 233, 0.14)',
    columnTintHex: 'rgba(14, 165, 233, 0.045)',
    pillClass: 'bg-sky-500/14 text-sky-700 dark:text-sky-300'
  },
  'core-services': {
    id: 'core-services',
    title: '2. Core Services',
    shortTitle: 'Core Services',
    accentHex: '#8b5cf6',
    headerBgHex: 'rgba(139, 92, 246, 0.14)',
    columnTintHex: 'rgba(139, 92, 246, 0.045)',
    pillClass: 'bg-violet-500/14 text-violet-700 dark:text-violet-300'
  },
  'routing-auth': {
    id: 'routing-auth',
    title: '3. Routing & Bảo mật',
    shortTitle: 'Routing',
    accentHex: '#f59e0b',
    headerBgHex: 'rgba(245, 158, 11, 0.14)',
    columnTintHex: 'rgba(245, 158, 11, 0.045)',
    pillClass: 'bg-amber-500/14 text-amber-700 dark:text-amber-300'
  },
  'ui-components': {
    id: 'ui-components',
    title: '4. UI Components',
    shortTitle: 'UI',
    accentHex: '#10b981',
    headerBgHex: 'rgba(16, 185, 129, 0.14)',
    columnTintHex: 'rgba(16, 185, 129, 0.045)',
    pillClass: 'bg-emerald-500/14 text-emerald-700 dark:text-emerald-300'
  },
  'config-tests': {
    id: 'config-tests',
    title: '5. Config & Tests',
    shortTitle: 'Config',
    accentHex: '#64748b',
    headerBgHex: 'rgba(100, 116, 139, 0.14)',
    columnTintHex: 'rgba(100, 116, 139, 0.045)',
    pillClass: 'bg-slate-500/14 text-slate-700 dark:text-slate-300'
  },
  external: {
    id: 'external',
    title: 'Ngoài PR (Blast Radius)',
    shortTitle: 'Blast Radius',
    accentHex: '#f43f5e',
    headerBgHex: 'rgba(244, 63, 94, 0.16)',
    columnTintHex: 'rgba(244, 63, 94, 0.06)',
    pillClass: 'bg-rose-500/14 text-rose-700 dark:text-rose-300',
    isExternal: true
  }
};

const RISK_HEX: Record<RiskTier, string> = {
  critical: '#f43f5e',
  high: '#f59e0b',
  medium: '#8b5cf6',
  low: '#10b981',
  noise: '#64748b'
};

const ARCH_RISK_ISSUE_CODES = new Set<string>([
  'CIRCULAR_DEPENDENCY',
  'CROSS_FEATURE_COUPLING',
  'HIGH_FANOUT_HUB'
]);

interface SequenceRoleMeta {
  label: string;
  accentHex: string;
  tintHex: string;
  pillClass: string;
  order: number;
}

const SEQUENCE_ROLE_META: Record<ArchifySequenceParticipant['role'], SequenceRoleMeta> = {
  route: {
    label: 'Route',
    accentHex: '#f59e0b',
    tintHex: 'rgba(245, 158, 11, 0.14)',
    pillClass: 'bg-amber-500/16 text-amber-700 dark:text-amber-300',
    order: 0
  },
  ui: {
    label: 'UI',
    accentHex: '#10b981',
    tintHex: 'rgba(16, 185, 129, 0.14)',
    pillClass: 'bg-emerald-500/16 text-emerald-700 dark:text-emerald-300',
    order: 1
  },
  service: {
    label: 'Service',
    accentHex: '#8b5cf6',
    tintHex: 'rgba(139, 92, 246, 0.14)',
    pillClass: 'bg-violet-500/16 text-violet-700 dark:text-violet-300',
    order: 2
  },
  state: {
    label: 'State',
    accentHex: '#06b6d4',
    tintHex: 'rgba(6, 182, 212, 0.14)',
    pillClass: 'bg-cyan-500/16 text-cyan-700 dark:text-cyan-300',
    order: 3
  },
  api: {
    label: 'API',
    accentHex: '#0ea5e9',
    tintHex: 'rgba(14, 165, 233, 0.14)',
    pillClass: 'bg-sky-500/16 text-sky-700 dark:text-sky-300',
    order: 4
  },
  external: {
    label: 'Ngoài PR',
    accentHex: '#f43f5e',
    tintHex: 'rgba(244, 63, 94, 0.16)',
    pillClass: 'bg-rose-500/16 text-rose-700 dark:text-rose-300',
    order: 5
  }
};

const BEFORE_AFTER_STATUS_META: Record<
  ArchifyBeforeAfterItem['status'],
  {
    label: string;
    pillClass: string;
    afterPanelClass: string;
    arrowClass: string;
    accentHex: string;
    order: number;
  }
> = {
  'broken-external': {
    label: 'Vỡ ngoài PR',
    pillClass: 'bg-rose-500/18 text-rose-700 dark:text-rose-300',
    afterPanelClass: 'bg-rose-500/12 text-[var(--text-primary)]',
    arrowClass: 'bg-rose-500/18 text-rose-700 dark:text-rose-300',
    accentHex: '#f43f5e',
    order: 0
  },
  circular: {
    label: 'Circular ↻',
    pillClass: 'bg-rose-500/16 text-rose-700 dark:text-rose-300',
    afterPanelClass: 'bg-rose-500/10 text-[var(--text-primary)]',
    arrowClass: 'bg-rose-500/16 text-rose-700 dark:text-rose-300',
    accentHex: '#fb7185',
    order: 1
  },
  added: {
    label: 'Thêm mới',
    pillClass: 'bg-emerald-500/16 text-emerald-700 dark:text-emerald-300',
    afterPanelClass: 'bg-emerald-500/10 text-[var(--text-primary)]',
    arrowClass: 'bg-emerald-500/16 text-emerald-700 dark:text-emerald-300',
    accentHex: '#10b981',
    order: 2
  },
  modified: {
    label: 'Sửa đổi',
    pillClass: 'bg-amber-500/16 text-amber-700 dark:text-amber-300',
    afterPanelClass: 'bg-violet-500/10 text-[var(--text-primary)]',
    arrowClass: 'bg-violet-500/16 text-violet-700 dark:text-violet-300',
    accentHex: '#8b5cf6',
    order: 3
  },
  removed: {
    label: 'Đã xóa',
    pillClass: 'bg-slate-500/16 text-slate-700 dark:text-slate-300',
    afterPanelClass: 'bg-slate-500/12 text-[var(--text-secondary)]',
    arrowClass: 'bg-slate-500/16 text-slate-600 dark:text-slate-300',
    accentHex: '#64748b',
    order: 4
  }
};

// Layout geometry constants (Architecture 6-swimlane SVG)
const CANVAS_PAD_X = 24;
const CANVAS_PAD_Y = 20;
const LANE_W = 248;
const LANE_GAP = 56;
const LANE_HEADER_H = 44;
const LANE_PAD_X = 12;
const LANE_PAD_TOP = 12;
const LANE_PAD_BOTTOM = 18;
const NODE_W = 224;
const NODE_H = 74;
const NODE_GAP_Y = 14;

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 1) return '…';
  return `${text.slice(0, maxChars - 1)}…`;
}

function sanitizeMermaidId(raw: string): string {
  return `n_${raw.replace(/[^a-zA-Z0-9_]/g, '_')}`;
}

function escapeMermaidLabel(raw: string): string {
  return raw.replace(/"/g, "'").replace(/[\r\n]+/g, ' ');
}

function escapeMermaidSequenceText(raw: string): string {
  return raw
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[;#]/g, ' ')
    .replace(/:/g, ' ·')
    .replace(/"/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

type ArchitectureGraphStatsMeta = ArchitectureGraph['stats'] & {
  totalExternalImpactCount?: number;
  omittedExternalNodes?: number;
  brokenExternalCount?: number;
  circularCycleCount?: number;
};

type BeforeAfterItemWithLine = ArchifyBeforeAfterItem & {
  line?: number;
};

interface SvgSemanticPalette {
  rose: string;
  amber: string;
  purple: string;
  cyan: string;
  emerald: string;
  sky: string;
  slate: string;
}

function getSvgSemanticPalette(isLight: boolean): SvgSemanticPalette {
  if (isLight) {
    // WCAG AA >= 4.5:1 text contrast on white & pastel light tint badges
    return {
      rose: '#be123c',
      amber: '#b45309',
      purple: '#7e22ce',
      cyan: '#0e7490',
      emerald: '#047857',
      sky: '#0369a1',
      slate: '#334155'
    };
  }
  return {
    rose: '#fb7185',
    amber: '#fbbf24',
    purple: '#c084fc',
    cyan: '#22d3ee',
    emerald: '#34d399',
    sky: '#38bdf8',
    slate: '#94a3b8'
  };
}

function getLaneTextColor(laneId: ArchitectureGraphLane, palette: SvgSemanticPalette): string {
  switch (laneId) {
    case 'contracts':
      return palette.sky;
    case 'core-services':
      return palette.purple;
    case 'routing-auth':
      return palette.amber;
    case 'ui-components':
      return palette.emerald;
    case 'config-tests':
      return palette.slate;
    case 'external':
      return palette.rose;
  }
}

function getRiskTextColor(tier: RiskTier, palette: SvgSemanticPalette): string {
  switch (tier) {
    case 'critical':
      return palette.rose;
    case 'high':
      return palette.amber;
    case 'medium':
      return palette.purple;
    case 'low':
      return palette.emerald;
    case 'noise':
      return palette.slate;
  }
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function normalizePosixPath(p: string): string {
  const parts = p.replace(/\\/g, '/').split('/');
  const out: string[] = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') {
      out.pop();
    } else {
      out.push(part);
    }
  }
  return out.join('/');
}

function stripTsExt(p: string): string {
  return p.replace(/\.(tsx?|jsx?|mjs|cjs)$/i, '');
}

function isSharedCluster(cluster: string): boolean {
  const lower = cluster.toLowerCase();
  return (
    !lower ||
    lower === 'shared' ||
    lower === 'core' ||
    lower === 'common' ||
    lower === 'other' ||
    lower.startsWith('shared/') ||
    lower.startsWith('core/')
  );
}

function inferSequenceRole(node: ArchitectureGraphNode): ArchifySequenceParticipant['role'] {
  if (node.isExternal || node.lane === 'external') return 'external';
  const hint = `${node.label} ${node.sublabel} ${node.filePath}`.toLowerCase();
  if (node.lane === 'routing-auth' || /route|guard|auth|interceptor/.test(hint)) return 'route';
  if (node.lane === 'ui-components' || /component|modal|view|page|widget/.test(hint)) return 'ui';
  if (/store|state|signal|reducer|selector|facade/.test(hint)) return 'state';
  if (/http|client|api|endpoint|graphql|contract|dto|model/.test(hint) || node.lane === 'contracts') {
    return 'api';
  }
  return 'service';
}

/**
 * Lightweight deterministic client-side fallback graph synthesizer so older cached runs
 * (without engine-generated `run.architectureGraph`) still render a complete, interactive
 * 6-swimlane architecture & blast-radius diagram with valid Mermaid output.
 */
export function buildFallbackArchitectureGraph(run: ReviewRun): ArchitectureGraph {
  const allReviewable = run.units.filter(
    (u) => !(u.riskTier === 'noise' || u.files.every((f) => f.isNoise))
  );
  const candidates = allReviewable.length > 0 ? allReviewable : run.units;

  const findingsByUnit = new Map<
    string,
    { total: number; critical: number; hasCircular: boolean; hasDrift: boolean }
  >();
  for (const f of run.findings) {
    if (f.shadow || f.decision === 'dismissed' || f.decision === 'false-positive') continue;
    const cur = findingsByUnit.get(f.unitId) ?? {
      total: 0,
      critical: 0,
      hasCircular: false,
      hasDrift: false
    };
    cur.total++;
    if (f.severity === 'critical' || f.severity === 'high') cur.critical++;
    if (/circular|cycle/i.test(`${f.ruleId} ${f.ruleName} ${f.title}`)) {
      cur.hasCircular = true;
    }
    if (f.category === 'consistency') {
      cur.hasDrift = true;
    }
    findingsByUnit.set(f.unitId, cur);
  }

  const MAX_PR_NODES = 36;
  const sortedUnits = [...candidates].sort((a, b) => {
    const aExt = a.blastRadius.filter((c) => !c.inPr).length;
    const bExt = b.blastRadius.filter((c) => !c.inPr).length;
    const aScore = aExt * 40 + a.riskScore + (findingsByUnit.get(a.id)?.total ?? 0) * 6;
    const bScore = bExt * 40 + b.riskScore + (findingsByUnit.get(b.id)?.total ?? 0) * 6;
    return bScore - aScore || RISK_META[a.riskTier].order - RISK_META[b.riskTier].order;
  });

  const selectedUnits = sortedUnits.slice(0, MAX_PR_NODES);
  const omittedPrUnits = Math.max(0, sortedUnits.length - selectedUnits.length);

  const nodeMap = new Map<string, ArchitectureGraphNode>();
  const filePathToNodeId = new Map<string, string>();
  const stemToNodeId = new Map<string, string>();
  const unitByNodeId = new Map<string, AngularUnit>();

  for (const unit of selectedUnits) {
    const nodeId = `unit:${unit.id}`;
    const primaryFile = unit.files[0]?.path || unit.basePath;
    const fStats = findingsByUnit.get(unit.id);
    const extCallers = unit.blastRadius.filter((c) => !c.inPr);
    const brokenCount = extCallers.filter((c) => c.compilerBroken).length;

    const node: ArchitectureGraphNode = {
      id: nodeId,
      label: unit.name,
      sublabel: unit.featureCluster || fileBasename(primaryFile),
      lane: inferUnitChapter(unit),
      unitId: unit.id,
      filePath: primaryFile,
      riskTier: unit.riskTier,
      riskScore: unit.riskScore,
      findingCount: fStats?.total ?? unit.findingCounts.total,
      criticalCount: fStats?.critical ?? 0,
      fileCount: unit.files.length,
      isExternal: false,
      hasCircular: fStats?.hasCircular ?? false,
      hasBlastRadius: extCallers.length > 0,
      hasCrossFeature: false,
      hasDrift: (fStats?.hasDrift ?? false) || unit.findingCounts.consistency > 0,
      compilerErrorCount: brokenCount
    };

    nodeMap.set(nodeId, node);
    unitByNodeId.set(nodeId, unit);

    for (const file of unit.files) {
      const norm = normalizePosixPath(file.path);
      filePathToNodeId.set(norm, nodeId);
      stemToNodeId.set(stripTsExt(norm), nodeId);
    }
  }

  // Extract directed PR-to-PR imports from newContent or diff lines (skipping .spec/.test files & distinguishing import type)
  const directedImports = new Map<
    string,
    { source: string; target: string; crossFeature: boolean; isTypeOnly: boolean }
  >();
  const TEST_FILE_RE = /\.(?:spec|test)\.[a-z0-9]+$/i;
  const LOCAL_ALIAS_RE = /^(?:@(?:app|src|shared|core|features|modules|pages|env|libs?)\/|~\/|@\/)/;
  const IMPORT_FROM_RE =
    /(?:^|[\n;])[ \t]*(?:import|export)[ \t]+(?:(type)[ \t]+)?(\*(?:[ \t]+as[ \t]+[A-Za-z_$][\w$]*)?|\{[^;{}]*\}|[A-Za-z_$][\w$]*(?:[ \t]*,[ \t]*(?:\*[ \t]+as[ \t]+[A-Za-z_$][\w$]*|\{[^;{}]*\}))?)[ \t]+from[ \t]+['"]([^'"\n]+)['"]/g;
  const SIDE_EFFECT_IMPORT_RE = /(?:^|[\n;])[ \t]*import[ \t]+['"]([^'"\n]+)['"]/g;

  const stripCommentsForImports = (src: string): string =>
    src
      .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
      .replace(/\/\/[^\n]*/g, '');

  const isNamedTypeOnlyClause = (clause: string): boolean => {
    const m = clause.match(/^\{\s*([\s\S]*?)\s*\}$/);
    if (!m) return false;
    const specs = m[1]
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    return specs.length > 0 && specs.every((s) => /^type\s+/.test(s));
  };

  const resolveImportTarget = (fromFile: string, specifier: string): string | null => {
    if (!specifier) return null;
    if (specifier.startsWith('./') || specifier.startsWith('../')) {
      const dir = normalizePosixPath(fromFile).split('/').slice(0, -1).join('/');
      const joined = normalizePosixPath(dir ? `${dir}/${specifier}` : specifier);
      return (
        filePathToNodeId.get(joined) ??
        stemToNodeId.get(stripTsExt(joined)) ??
        stemToNodeId.get(stripTsExt(`${joined}/index`)) ??
        null
      );
    }
    // Skip bare / scoped npm packages (e.g., "rxjs", "uuid", "@angular/common/http", "rxjs/operators")
    if (!LOCAL_ALIAS_RE.test(specifier) && !/^(?:src|app|apps|packages|libs)\//i.test(specifier)) {
      return null;
    }
    const cleaned = specifier
      .replace(/^@app\//, 'src/app/')
      .replace(/^@src\//, 'src/')
      .replace(/^@shared\//, 'src/app/shared/')
      .replace(/^@core\//, 'src/app/core/')
      .replace(/^@features\//, 'src/app/features/')
      .replace(/^(?:@\/|~\/)/, 'src/');
    const norm = normalizePosixPath(cleaned);
    const direct =
      filePathToNodeId.get(norm) ??
      stemToNodeId.get(stripTsExt(norm)) ??
      stemToNodeId.get(stripTsExt(`${norm}/index`));
    if (direct) return direct;

    const stripped = stripTsExt(norm);
    for (const [stem, nid] of stemToNodeId.entries()) {
      if (stem.endsWith(`/${stripped}`) || stem === stripped) {
        return nid;
      }
    }
    return null;
  };

  for (const unit of selectedUnits) {
    const sourceId = `unit:${unit.id}`;
    for (const file of unit.files) {
      if (!/\.(tsx?|jsx?|mjs|cjs)$/i.test(file.path) || TEST_FILE_RE.test(file.path)) continue;
      const text =
        file.newContent ??
        file.hunks
          .flatMap((h) => h.lines.filter((l) => l.type !== 'del').map((l) => l.content))
          .join('\n');
      if (!text) continue;

      const cleanedText = stripCommentsForImports(text);
      const recordImport = (specifier: string, isTypeOnly: boolean) => {
        const targetId = resolveImportTarget(file.path, specifier);
        if (!targetId || targetId === sourceId) return;
        const targetUnit = unitByNodeId.get(targetId);
        const crossFeature =
          Boolean(targetUnit) &&
          !isSharedCluster(unit.featureCluster) &&
          !isSharedCluster(targetUnit!.featureCluster) &&
          unit.featureCluster !== targetUnit!.featureCluster;

        const key = `${sourceId}->${targetId}`;
        const existing = directedImports.get(key);
        if (!existing) {
          directedImports.set(key, {
            source: sourceId,
            target: targetId,
            crossFeature,
            isTypeOnly
          });
        } else {
          if (crossFeature) existing.crossFeature = true;
          if (!isTypeOnly) existing.isTypeOnly = false;
        }
      };

      IMPORT_FROM_RE.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = IMPORT_FROM_RE.exec(cleanedText)) !== null) {
        const typeKw = match[1];
        const clause = (match[2] ?? '').trim();
        const spec = (match[3] ?? '').trim();
        const isTypeOnly = Boolean(typeKw) || (clause.length > 0 && isNamedTypeOnlyClause(clause));
        recordImport(spec, isTypeOnly);
      }

      SIDE_EFFECT_IMPORT_RE.lastIndex = 0;
      while ((match = SIDE_EFFECT_IMPORT_RE.exec(cleanedText)) !== null) {
        recordImport((match[1] ?? '').trim(), false);
      }
    }
  }

  const edges: ArchitectureGraphEdge[] = [];
  const edgeIds = new Set<string>();
  const extErrorKeysById = new Map<string, Set<string>>();
  const extLineIsBrokenById = new Map<string, boolean>();
  const allExternalPaths = new Set<string>();

  for (const u of candidates) {
    for (const c of u.blastRadius) {
      if (!c.inPr) allExternalPaths.add(normalizePosixPath(c.filePath));
    }
  }

  for (const unit of selectedUnits) {
    const prNodeId = `unit:${unit.id}`;
    for (const caller of unit.blastRadius) {
      if (caller.inPr) {
        const callerNorm = normalizePosixPath(caller.filePath);
        const callerNodeId =
          filePathToNodeId.get(callerNorm) ?? stemToNodeId.get(stripTsExt(callerNorm));
        if (callerNodeId && callerNodeId !== prNodeId) {
          const callerUnit = unitByNodeId.get(callerNodeId);
          const crossFeature =
            Boolean(callerUnit) &&
            !isSharedCluster(callerUnit!.featureCluster) &&
            !isSharedCluster(unit.featureCluster) &&
            callerUnit!.featureCluster !== unit.featureCluster;
          const key = `${callerNodeId}->${prNodeId}`;
          if (!directedImports.has(key)) {
            directedImports.set(key, {
              source: callerNodeId,
              target: prNodeId,
              crossFeature,
              isTypeOnly: false
            });
          }
        }
        continue;
      }

      const extNorm = normalizePosixPath(caller.filePath);
      const extId = `ext:${extNorm}`;
      const isBroken = Boolean(caller.compilerBroken);
      const diagCode = isBroken ? (caller.compilerCode || 'TS-ERR') : undefined;

      let errKeys = extErrorKeysById.get(extId);
      if (!errKeys) {
        errKeys = new Set<string>();
        extErrorKeysById.set(extId, errKeys);
      }
      if (isBroken) {
        errKeys.add(`${caller.line}:${diagCode ?? 'BROKEN'}`);
      }

      let extNode = nodeMap.get(extId);
      if (!extNode) {
        const dirParts = extNorm.split('/');
        const parentHint =
          dirParts.length >= 2 ? dirParts.slice(-3, -1).join('/') : 'outside-pr';
        extNode = {
          id: extId,
          label: fileBasename(extNorm),
          sublabel: parentHint,
          lane: 'external',
          filePath: caller.filePath,
          line: caller.line,
          riskTier: isBroken ? 'critical' : 'high',
          riskScore: isBroken ? 94 : 68,
          findingCount: errKeys.size,
          criticalCount: errKeys.size,
          fileCount: 1,
          isExternal: true,
          hasCircular: false,
          hasBlastRadius: true,
          hasCrossFeature: false,
          hasDrift: false,
          compilerErrorCount: errKeys.size,
          sampleSymbol: caller.symbol
        };
        extLineIsBrokenById.set(extId, isBroken);
        nodeMap.set(extId, extNode);
      } else {
        extNode.compilerErrorCount = errKeys.size;
        extNode.findingCount = errKeys.size;
        extNode.criticalCount = errKeys.size;
        const prevBroken = extLineIsBrokenById.get(extId) ?? false;
        if (caller.line > 0) {
          if (
            !extNode.line ||
            (isBroken && !prevBroken) ||
            (isBroken === prevBroken && caller.line < extNode.line)
          ) {
            extNode.line = caller.line;
            extLineIsBrokenById.set(extId, isBroken);
          }
        }
        if (isBroken) {
          extNode.riskTier = 'critical';
          extNode.riskScore = Math.max(extNode.riskScore, 94);
          if (caller.symbol) extNode.sampleSymbol = caller.symbol;
        }
      }

      const eid = `blast:${prNodeId}->${extId}:${caller.symbol}`;
      if (!edgeIds.has(eid)) {
        edgeIds.add(eid);
        edges.push({
          id: eid,
          source: prNodeId,
          target: extId,
          kind: 'blast-radius',
          label: caller.symbol || undefined,
          diagnosticCode: diagCode
        });
      }
    }
  }

  // Detect ALL runtime cycles (2-node and 3+ node) via Tarjan SCC on non-type-only imports
  const runtimeAdj = new Map<string, Set<string>>();
  for (const imp of directedImports.values()) {
    if (imp.isTypeOnly) continue;
    const set = runtimeAdj.get(imp.source) ?? new Set<string>();
    set.add(imp.target);
    runtimeAdj.set(imp.source, set);
  }
  const sccIndex = new Map<string, number>();
  const sccLow = new Map<string, number>();
  const sccOnStack = new Set<string>();
  const sccStack: string[] = [];
  let sccCounter = 0;
  const sccs: string[][] = [];
  const tarjanVisit = (v: string) => {
    sccIndex.set(v, sccCounter);
    sccLow.set(v, sccCounter);
    sccCounter++;
    sccStack.push(v);
    sccOnStack.add(v);
    for (const w of runtimeAdj.get(v) ?? []) {
      if (!sccIndex.has(w)) {
        tarjanVisit(w);
        sccLow.set(v, Math.min(sccLow.get(v)!, sccLow.get(w)!));
      } else if (sccOnStack.has(w)) {
        sccLow.set(v, Math.min(sccLow.get(v)!, sccIndex.get(w)!));
      }
    }
    if (sccLow.get(v) === sccIndex.get(v)) {
      const comp: string[] = [];
      let w: string;
      do {
        w = sccStack.pop()!;
        sccOnStack.delete(w);
        comp.push(w);
      } while (w !== v);
      if (comp.length >= 2) sccs.push(comp);
    }
  };
  for (const nid of nodeMap.keys()) {
    if (!sccIndex.has(nid)) tarjanVisit(nid);
  }

  const circularDirectedSet = new Set<string>();
  for (const comp of sccs) {
    const compSet = new Set(comp);
    for (const u of comp) {
      for (const v of runtimeAdj.get(u) ?? []) {
        if (u !== v && compSet.has(v)) {
          circularDirectedSet.add(`${u}->${v}`);
        }
      }
    }
  }

  const handledCircularPairs = new Set<string>();
  for (const imp of directedImports.values()) {
    const fwdKey = `${imp.source}->${imp.target}`;
    const reverseKey = `${imp.target}->${imp.source}`;
    const pairKey = [imp.source, imp.target].sort().join('<->');
    if (circularDirectedSet.has(fwdKey)) {
      const isBidirectional = circularDirectedSet.has(reverseKey);
      if (isBidirectional) {
        if (handledCircularPairs.has(pairKey)) continue;
        handledCircularPairs.add(pairKey);
      }
      const srcNode = nodeMap.get(imp.source);
      const tgtNode = nodeMap.get(imp.target);
      if (srcNode) srcNode.hasCircular = true;
      if (tgtNode) tgtNode.hasCircular = true;
      edges.push({
        id: isBidirectional ? `circ:${pairKey}` : `circ:${fwdKey}`,
        source: imp.source,
        target: imp.target,
        kind: 'circular',
        label: 'Circular',
        ...(isBidirectional ? { bidirectional: true } : {})
      });
      continue;
    }

    const kind: ArchitectureGraphEdgeKind = imp.crossFeature ? 'cross-feature' : 'import';
    if (imp.crossFeature) {
      const srcNode = nodeMap.get(imp.source);
      const tgtNode = nodeMap.get(imp.target);
      if (srcNode) srcNode.hasCrossFeature = true;
      if (tgtNode) tgtNode.hasCrossFeature = true;
    }
    const eid = `${kind}:${imp.source}->${imp.target}`;
    if (!edgeIds.has(eid)) {
      edgeIds.add(eid);
      edges.push({
        id: eid,
        source: imp.source,
        target: imp.target,
        kind
      });
    }
  }

  const nodes = Array.from(nodeMap.values());
  const prNodeCount = nodes.filter((n) => !n.isExternal).length;
  const renderedExternalCount = nodes.filter((n) => n.isExternal).length;
  const totalExternalImpactCount = Math.max(renderedExternalCount, allExternalPaths.size);
  const importEdgeCount = edges.filter((e) => e.kind === 'import').length;
  const circularEdgeCount = edges.filter((e) => e.kind === 'circular').length;
  const circularCycleCount = sccs.length;
  const blastRadiusEdgeCount = edges.filter((e) => e.kind === 'blast-radius').length;
  const crossFeatureEdgeCount = edges.filter((e) => e.kind === 'cross-feature').length;

  const mermaidLines: string[] = ['flowchart LR'];
  for (const laneId of LANE_ORDER) {
    const laneNodes = nodes.filter((n) => n.lane === laneId);
    if (laneNodes.length === 0) continue;
    mermaidLines.push(
      `  subgraph ${sanitizeMermaidId(laneId)}["${escapeMermaidLabel(LANE_META[laneId].title)}"]`
    );
    for (const n of laneNodes) {
      const mid = sanitizeMermaidId(n.id);
      const suffix = n.compilerErrorCount > 0 ? ' [TS Error]' : n.hasCircular ? ' [Circular]' : '';
      mermaidLines.push(`    ${mid}["${escapeMermaidLabel(n.label + suffix)}"]`);
    }
    mermaidLines.push('  end');
  }
  for (const e of edges) {
    const s = sanitizeMermaidId(e.source);
    const t = sanitizeMermaidId(e.target);
    if (e.kind === 'circular') {
      const arrow = e.bidirectional ? '<==>' : '==>';
      mermaidLines.push(`  ${s} ${arrow}|Circular| ${t}`);
    } else if (e.kind === 'blast-radius') {
      const lbl = e.diagnosticCode || e.label || 'Blast Radius';
      mermaidLines.push(`  ${s} -.->|"${escapeMermaidLabel(lbl)}"| ${t}`);
    } else if (e.kind === 'cross-feature') {
      mermaidLines.push(`  ${s} -.->|Cross-feature| ${t}`);
    } else {
      mermaidLines.push(`  ${s} --> ${t}`);
    }
  }

  const fallbackStats: ArchitectureGraphStatsMeta = {
    totalNodes: nodes.length,
    prNodeCount,
    externalImpactCount: renderedExternalCount,
    totalExternalImpactCount,
    omittedExternalNodes: Math.max(0, totalExternalImpactCount - renderedExternalCount),
    circularCycleCount,
    importEdgeCount,
    circularEdgeCount,
    blastRadiusEdgeCount,
    crossFeatureEdgeCount,
    omittedPrUnits
  };

  return {
    generatedAt: run.completedAt ?? run.startedAt ?? new Date().toISOString(),
    nodes,
    edges,
    mermaid: mermaidLines.join('\n'),
    stats: fallbackStats
  };
}

/**
 * Deterministic client-side fallback ArchifyDiagramBundle synthesizer so all 3 Archify Pro
 * views (Architecture, Sequence, Before/After) and Layout Validation render immediately
 * without flicker before/if the engine endpoint responds.
 */
export function buildFallbackArchifyBundle(
  run: ReviewRun,
  archGraph: ArchitectureGraph
): ArchifyDiagramBundle {
  // 1. Sequence Diagram IR
  const degreeMap = new Map<string, number>();
  for (const e of archGraph.edges) {
    degreeMap.set(e.source, (degreeMap.get(e.source) ?? 0) + 1);
    degreeMap.set(e.target, (degreeMap.get(e.target) ?? 0) + 1);
  }

  const topNodes = [...archGraph.nodes]
    .sort((a, b) => {
      const aPri =
        a.compilerErrorCount * 50 +
        (a.hasCircular ? 35 : 0) +
        (a.isExternal ? 30 : 0) +
        (degreeMap.get(a.id) ?? 0) * 12 +
        a.riskScore;
      const bPri =
        b.compilerErrorCount * 50 +
        (b.hasCircular ? 35 : 0) +
        (b.isExternal ? 30 : 0) +
        (degreeMap.get(b.id) ?? 0) * 12 +
        b.riskScore;
      return bPri - aPri;
    })
    .slice(0, 8);

  const participants: ArchifySequenceParticipant[] = topNodes
    .map((n) => ({
      id: n.id,
      label: n.label,
      sublabel: n.sublabel,
      role: inferSequenceRole(n),
      filePath: n.filePath,
      unitId: n.unitId,
      riskTier: n.riskTier
    }))
    .sort(
      (a, b) =>
        SEQUENCE_ROLE_META[a.role].order - SEQUENCE_ROLE_META[b.role].order ||
        a.label.localeCompare(b.label)
    );

  const participantIdSet = new Set(participants.map((p) => p.id));
  const nodeById = new Map(archGraph.nodes.map((n) => [n.id, n]));

  const steps: ArchifySequenceStep[] = [];
  const orderedEdges = [...archGraph.edges]
    .filter((e) => participantIdSet.has(e.source) && participantIdSet.has(e.target))
    .sort((a, b) => {
      const score = (e: ArchitectureGraphEdge) =>
        e.kind === 'blast-radius' && e.diagnosticCode
          ? 0
          : e.kind === 'circular'
            ? 1
            : e.kind === 'blast-radius'
              ? 2
              : e.kind === 'cross-feature'
                ? 3
                : 4;
      return score(a) - score(b);
    });

  orderedEdges.slice(0, 18).forEach((e, idx) => {
    const srcNode = nodeById.get(e.source);
    const tgtNode = nodeById.get(e.target);
    const combinedHint = `${e.label ?? ''} ${srcNode?.label ?? ''} ${tgtNode?.label ?? ''}`.toLowerCase();

    let kind: ArchifySequenceStep['kind'] = 'call';
    if (e.kind === 'circular') {
      kind = 'circular';
    } else if (e.kind === 'blast-radius' && e.diagnosticCode) {
      kind = 'broken';
    } else if (/http|api|fetch|get|post|put|delete|client|endpoint/.test(combinedHint)) {
      kind = 'http';
    } else if (/signal|store|state|emit|subject|obs/.test(combinedHint)) {
      kind = 'signal';
    }

    const stepLabel =
      e.kind === 'circular'
        ? 'Circular dependency ↻'
        : e.label
          ? e.label
          : e.kind === 'blast-radius'
            ? `Gọi tới ${tgtNode?.sampleSymbol || tgtNode?.label || 'caller ngoài PR'}`
            : e.kind === 'cross-feature'
              ? 'Import chéo feature'
              : `uses ${tgtNode?.label ?? 'module'}`;

    const detail =
      kind === 'broken'
        ? `Thay đổi tại ${srcNode?.label ?? 'PR'} làm vỡ biên dịch (${e.diagnosticCode}) ở file ngoài PR ${tgtNode?.filePath ?? ''}`
        : kind === 'circular'
          ? `Phụ thuộc vòng hai chiều giữa ${srcNode?.label ?? ''} và ${tgtNode?.label ?? ''}`
          : `Luồng tương tác từ ${srcNode?.label ?? ''} sang ${tgtNode?.label ?? ''}`;

    // Match Engine Sequence direction: for blast-radius edges, external caller invokes PR unit (External -> PR)
    const isBlastEdge = e.kind === 'blast-radius' && Boolean(tgtNode?.isExternal);
    steps.push({
      id: `seq-${idx + 1}-${e.id}`,
      order: idx + 1,
      fromId: isBlastEdge ? e.target : e.source,
      toId: isBlastEdge ? e.source : e.target,
      label: stepLabel,
      detail,
      kind,
      filePath: isBlastEdge ? tgtNode?.filePath : srcNode?.filePath,
      line: isBlastEdge ? tgtNode?.line : srcNode?.line,
      diagnosticCode: e.diagnosticCode
    });
  });

  const seqMermaid: string[] = ['sequenceDiagram'];
  for (const p of participants) {
    seqMermaid.push(
      `  participant ${sanitizeMermaidId(p.id)} as "${escapeMermaidLabel(p.label)}"`
    );
  }
  for (const s of steps) {
    const f = sanitizeMermaidId(s.fromId);
    const t = sanitizeMermaidId(s.toId);
    const arrow =
      s.kind === 'broken' ? '--x' : s.kind === 'circular' ? '-->>' : s.kind === 'signal' ? '-->' : '->>';
    const lbl = s.diagnosticCode ? `[${s.diagnosticCode}] ${s.label}` : s.label;
    seqMermaid.push(`  ${f}${arrow}${t}: ${escapeMermaidSequenceText(lbl)}`);
  }

  // 2. Before ↔ After IR
  const beforeAfterItems: BeforeAfterItemWithLine[] = [];
  const unitById = new Map(run.units.map((u) => [u.id, u]));

  for (const node of archGraph.nodes) {
    if (node.isExternal) {
      // ONLY tag external callers with actual compiler errors as 'broken-external' (never clean external callers!)
      if (node.compilerErrorCount <= 0) continue;
      const brokenEdge = archGraph.edges.find(
        (e) => e.target === node.id && e.kind === 'blast-radius' && Boolean(e.diagnosticCode)
      ) ?? archGraph.edges.find((e) => e.target === node.id && e.kind === 'blast-radius');
      const srcLabel = brokenEdge ? nodeById.get(brokenEdge.source)?.label : undefined;
      beforeAfterItems.push({
        id: `ba-${node.id}`,
        label: node.label,
        sublabel: node.sublabel,
        status: 'broken-external',
        chapter: 'external',
        filePath: node.filePath,
        ...(node.line && node.line > 0 ? { line: node.line } : {}),
        beforeSummary: `Caller ngoài PR gọi ${node.sampleSymbol || srcLabel || 'symbol'} hoạt động bình thường trên ${run.pr.baseRef}.`,
        afterSummary: `Phát hiện ${node.compilerErrorCount} lỗi biên dịch${brokenEdge?.diagnosticCode ? ` (${brokenEdge.diagnosticCode})` : ''} tại dòng ${node.line ?? 1} do thay đổi trong ${srcLabel || 'PR'}.`,
        deltaLines: { added: 0, removed: 0 },
        findingCount: node.compilerErrorCount,
        isExternal: true
      });
      continue;
    }

    const unit = node.unitId ? unitById.get(node.unitId) : undefined;
    const allAdded = Boolean(unit && unit.files.length > 0 && unit.files.every((f) => f.status === 'added'));
    const allDeleted = Boolean(unit && unit.files.length > 0 && unit.files.every((f) => f.status === 'deleted'));

    let status: ArchifyBeforeAfterItem['status'] = 'modified';
    if (node.hasCircular) {
      status = 'circular';
    } else if (allAdded) {
      status = 'added';
    } else if (allDeleted) {
      status = 'removed';
    }

    const addedLines = unit?.totalAdditions ?? 0;
    const removedLines = unit?.totalDeletions ?? 0;

    beforeAfterItems.push({
      id: `ba-${node.id}`,
      label: node.label,
      sublabel: node.sublabel,
      status,
      chapter: node.lane,
      filePath: node.filePath,
      unitId: node.unitId,
      beforeSummary: allAdded
        ? `Chưa tồn tại trên nhánh ${run.pr.baseRef}.`
        : `Module hiện hữu thuộc nhóm ${LANE_META[node.lane].shortTitle} (${node.fileCount} file) trên ${run.pr.baseRef}.`,
      afterSummary: allDeleted
        ? `Đã gỡ bỏ khỏi codebase (-${removedLines} dòng).`
        : node.hasCircular
          ? `Tạo vòng lặp phụ thuộc Circular (+${addedLines}/-${removedLines} dòng, ${node.findingCount} cảnh báo).`
          : allAdded
            ? `Thêm mới ${node.fileCount} file (+${addedLines} dòng)${node.findingCount > 0 ? `, ghi nhận ${node.findingCount} lưu ý review` : ''}.`
            : `Cập nhật ${node.fileCount} file (+${addedLines}/-${removedLines} dòng)${node.findingCount > 0 ? `, ${node.findingCount} cảnh báo` : ''}${node.hasBlastRadius ? ', có Blast Radius ngoài PR' : ''}.`,
      deltaLines: { added: addedLines, removed: removedLines },
      findingCount: node.findingCount,
      isExternal: false
    });
  }

  beforeAfterItems.sort(
    (a, b) =>
      BEFORE_AFTER_STATUS_META[a.status].order - BEFORE_AFTER_STATUS_META[b.status].order ||
      b.findingCount - a.findingCount ||
      b.deltaLines.added + b.deltaLines.removed - (a.deltaLines.added + a.deltaLines.removed)
  );

  const fallbackGraphStats = archGraph.stats as ArchitectureGraphStatsMeta;
  const baSummary = {
    added: beforeAfterItems.filter((i) => i.status === 'added').length,
    modified: beforeAfterItems.filter((i) => i.status === 'modified').length,
    removed: beforeAfterItems.filter((i) => i.status === 'removed').length,
    brokenExternal: beforeAfterItems.filter((i) => i.status === 'broken-external').length,
    circularPairs: fallbackGraphStats.circularCycleCount ?? archGraph.stats.circularEdgeCount
  };

  const baMermaid: string[] = ['flowchart LR'];
  baMermaid.push(`  subgraph before["Trước PR (${escapeMermaidLabel(run.pr.baseRef)})"]`);
  for (const item of beforeAfterItems.slice(0, 12)) {
    const id = `${sanitizeMermaidId(item.id)}_b`;
    baMermaid.push(
      `    ${id}["${escapeMermaidLabel(item.status === 'added' ? `(Chưa có) ${item.label}` : item.label)}"]`
    );
  }
  baMermaid.push('  end');
  baMermaid.push(`  subgraph after["Sau PR (${escapeMermaidLabel(run.pr.headRef)})"]`);
  for (const item of beforeAfterItems.slice(0, 12)) {
    const id = `${sanitizeMermaidId(item.id)}_a`;
    const tag = BEFORE_AFTER_STATUS_META[item.status].label;
    baMermaid.push(`    ${id}["${escapeMermaidLabel(`${item.label} [${tag}]`)}"]`);
  }
  baMermaid.push('  end');
  for (const item of beforeAfterItems.slice(0, 12)) {
    const bId = `${sanitizeMermaidId(item.id)}_b`;
    const aId = `${sanitizeMermaidId(item.id)}_a`;
    const arrow =
      item.status === 'broken-external' || item.status === 'circular' ? '-.->|⚠|' : '-->';
    baMermaid.push(`  ${bId} ${arrow} ${aId}`);
  }

  // 3. Deterministic Layout Clarity Validation (aligned with engine validateDiagramLayout)
  const laneIndexMap = new Map<ArchitectureGraphLane, number>(
    LANE_ORDER.map((l, idx) => [l, idx])
  );
  const outDegree = new Map<string, number>();
  let multiLaneSpanEdges = 0;
  let longBlastPills = 0;
  for (const e of archGraph.edges) {
    const s = nodeById.get(e.source);
    const t = nodeById.get(e.target);
    if (!s || !t) continue;
    outDegree.set(e.source, (outDegree.get(e.source) ?? 0) + 1);
    if (e.bidirectional) {
      outDegree.set(e.target, (outDegree.get(e.target) ?? 0) + 1);
    }
    const span = Math.abs((laneIndexMap.get(t.lane) ?? 0) - (laneIndexMap.get(s.lane) ?? 0));
    if (span > 1) {
      multiLaneSpanEdges++;
      if (e.kind === 'blast-radius') longBlastPills++;
    }
  }

  const edgeCrossingsEstimate = Math.max(
    0,
    Math.round(multiLaneSpanEdges * 0.65 + archGraph.stats.circularEdgeCount * 0.5)
  );
  const labelOverlapCount = 0;
  const issues: ArchifyValidationIssue[] = [];

  // PR architectural insights (kept visible for reviewers, do NOT deduct from Layout Clarity score)
  const circularEdges = archGraph.edges.filter((e) => e.kind === 'circular');
  if (circularEdges.length > 0) {
    const samplePairs = circularEdges
      .slice(0, 3)
      .map((e) => `${nodeById.get(e.source)?.label ?? e.source} ⇄ ${nodeById.get(e.target)?.label ?? e.target}`)
      .join(', ');
    issues.push({
      code: 'CIRCULAR_DEPENDENCY',
      severity: 'warning',
      message: `Phát hiện ${circularEdges.length} vòng lặp phụ thuộc (Circular): ${samplePairs}${circularEdges.length > 3 ? '…' : ''}.`
    });
  }

  const hubNodes = archGraph.nodes
    .map((node) => ({ node, out: outDegree.get(node.id) ?? 0 }))
    .filter((entry) => entry.out > 6)
    .sort((a, b) => b.out - a.out || a.node.label.localeCompare(b.node.label));
  for (const hub of hubNodes.slice(0, 4)) {
    issues.push({
      code: 'HIGH_FANOUT_HUB',
      severity: 'warning',
      message: `Node hub "${hub.node.label}" có ${hub.out} cạnh đi ra (> 6) — dễ tạo nút thắt phụ thuộc; nên bật bộ lọc hoặc tách trách nhiệm.`
    });
  }

  if (archGraph.stats.crossFeatureEdgeCount > 0) {
    issues.push({
      code: 'CROSS_FEATURE_COUPLING',
      severity: 'warning',
      message: `Có ${archGraph.stats.crossFeatureEdgeCount} cạnh import chéo giữa các feature — nên đưa contract dùng chung về shared/.`
    });
  }

  // Layout-resolved & actual layout clarity checks
  if (longBlastPills > 0) {
    issues.push({
      code: 'CROSS_LANE_BLAST_RADIUS',
      severity: 'info',
      message: `Có ${longBlastPills} cạnh Blast Radius vượt nhiều làn; pill nhãn đã được neo vào rãnh trống sát đích để tránh đè lên thẻ trung gian.`,
      resolvedByLayout: true
    });
  }
  if (archGraph.stats.omittedPrUnits > 0) {
    issues.push({
      code: 'OMITTED_LOW_RISK_UNITS',
      severity: 'info',
      message: `Đã tự động ẩn ${archGraph.stats.omittedPrUnits} đơn vị rủi ro thấp để giữ mật độ sơ đồ rõ nét.`,
      resolvedByLayout: true
    });
  }

  const extremeCrossingExcess = Math.max(
    0,
    edgeCrossingsEstimate - Math.max(35, Math.round(archGraph.edges.length * 1.4))
  );
  const extremeCrossingPenalty =
    extremeCrossingExcess > 0
      ? Math.min(20, Math.round(Math.log2(1 + extremeCrossingExcess) * 2.8))
      : 0;
  const baseCrossingPenalty =
    edgeCrossingsEstimate === 0
      ? 0
      : Math.min(6, Math.round(Math.log2(1 + edgeCrossingsEstimate) * 1.1));
  const crossingPenalty = baseCrossingPenalty + extremeCrossingPenalty;

  if (edgeCrossingsEstimate >= 4) {
    issues.push({
      code: 'EDGE_CROSSINGS',
      severity: extremeCrossingPenalty > 0 ? 'warning' : 'info',
      message: `Ước tính ${edgeCrossingsEstimate} điểm giao cắt cạnh xuyên làn; nhấn vào bất kỳ node nào để kích hoạt Click-to-Trace cô lập luồng.`,
      resolvedByLayout: false
    });
  }

  const overlapPenalty = Math.min(28, labelOverlapCount * 7);
  const densityPenalty = Math.min(6, Math.max(0, Math.floor((archGraph.nodes.length - 44) / 2)));
  const score = Math.max(
    0,
    Math.min(100, Math.round(100 - crossingPenalty - overlapPenalty - densityPenalty))
  );

  return {
    generatedAt: archGraph.generatedAt,
    runId: run.id,
    prTitle: run.pr.title,
    repoName: run.repoName,
    architecture: archGraph,
    sequence: {
      participants,
      steps,
      mermaid: seqMermaid.join('\n')
    },
    beforeAfter: {
      items: beforeAfterItems,
      summary: baSummary,
      mermaid: baMermaid.join('\n')
    },
    validation: {
      valid: score >= 70,
      score,
      edgeCrossingsEstimate,
      labelOverlapCount,
      issues
    }
  };
}

interface PositionedNode {
  node: ArchitectureGraphNode;
  laneIndex: number;
  x: number;
  y: number;
}

interface PositionedLane {
  meta: LaneMeta;
  laneIndex: number;
  x: number;
  y: number;
  width: number;
  height: number;
  nodes: PositionedNode[];
}

interface ComputedEdgeGeom {
  edge: ArchitectureGraphEdge;
  path: string;
  labelX: number;
  labelY: number;
  pillText: string | null;
  isBrokenBlast: boolean;
  isGutterPlaced: boolean;
}

function edgePriority(kind: ArchitectureGraphEdgeKind): number {
  switch (kind) {
    case 'import':
      return 0;
    case 'cross-feature':
      return 1;
    case 'blast-radius':
      return 2;
    case 'circular':
      return 3;
  }
}

interface NodeBadge {
  text: string;
  bg: string;
  fg: string;
  width: number;
}

function getStackLayerChipMeta(
  stackLayer: ArchitectureGraphNode['stackLayer'],
  isLight: boolean
): { label: string; bg: string; fg: string; pillClass: string; width: number } | null {
  if (!stackLayer || stackLayer === 'external') return null;
  const palette = getSvgSemanticPalette(isLight);
  switch (stackLayer) {
    case 'angular':
      return {
        label: 'Angular',
        bg: isLight ? 'rgba(225, 29, 72, 0.11)' : 'rgba(244, 63, 94, 0.17)',
        fg: palette.rose,
        pillClass: 'bg-rose-500/14 text-rose-700 dark:text-rose-300',
        width: 50
      };
    case 'react-nextjs':
      return {
        label: 'React/Next',
        bg: isLight ? 'rgba(14, 116, 144, 0.12)' : 'rgba(34, 211, 238, 0.18)',
        fg: palette.cyan,
        pillClass: 'bg-cyan-500/14 text-cyan-800 dark:text-cyan-300',
        width: 66
      };
    case 'nestjs-api':
      return {
        label: 'NestJS API',
        bg: isLight ? 'rgba(126, 34, 206, 0.12)' : 'rgba(192, 132, 252, 0.18)',
        fg: palette.purple,
        pillClass: 'bg-violet-500/14 text-violet-700 dark:text-violet-300',
        width: 66
      };
    case 'shared-contract':
      return {
        label: 'Contract',
        bg: isLight ? 'rgba(3, 105, 161, 0.12)' : 'rgba(56, 189, 248, 0.18)',
        fg: palette.sky,
        pillClass: 'bg-sky-500/14 text-sky-700 dark:text-sky-300',
        width: 54
      };
    default:
      return null;
  }
}

function buildNodeBadges(
  node: ArchitectureGraphNode,
  isLight = false,
  isMonorepo = false
): NodeBadge[] {
  const palette = getSvgSemanticPalette(isLight);
  const badges: NodeBadge[] = [];
  if (isMonorepo && node.stackLayer) {
    const stackMeta = getStackLayerChipMeta(node.stackLayer, isLight);
    if (stackMeta) {
      badges.push({
        text: stackMeta.label,
        bg: stackMeta.bg,
        fg: stackMeta.fg,
        width: stackMeta.width
      });
    }
  }
  if (node.compilerErrorCount > 0) {
    const text = node.compilerErrorCount > 1 ? `TS ×${node.compilerErrorCount}` : 'TS Error';
    badges.push({
      text,
      bg: isLight ? 'rgba(225, 29, 72, 0.14)' : 'rgba(244, 63, 94, 0.22)',
      fg: palette.rose,
      width: Math.max(46, text.length * 6.2 + 12)
    });
  }
  if (node.hasCircular) {
    badges.push({
      text: 'Circular ↻',
      bg: isLight ? 'rgba(225, 29, 72, 0.12)' : 'rgba(244, 63, 94, 0.18)',
      fg: palette.rose,
      width: 62
    });
  }
  if (node.findingCount > 0 && !node.isExternal) {
    const text = `${node.findingCount} lỗi`;
    const isCrit = node.criticalCount > 0;
    badges.push({
      text,
      bg: isCrit
        ? isLight
          ? 'rgba(225, 29, 72, 0.12)'
          : 'rgba(244, 63, 94, 0.18)'
        : isLight
          ? 'rgba(217, 119, 6, 0.14)'
          : 'rgba(245, 158, 11, 0.18)',
      fg: isCrit ? palette.rose : palette.amber,
      width: Math.max(38, text.length * 6 + 12)
    });
  }
  if (node.isExternal) {
    const text = node.line ? `Blast · L${node.line}` : 'Blast Radius';
    const hasErr = node.compilerErrorCount > 0;
    badges.push({
      text,
      bg: hasErr
        ? isLight
          ? 'rgba(225, 29, 72, 0.12)'
          : 'rgba(244, 63, 94, 0.16)'
        : isLight
          ? 'rgba(217, 119, 6, 0.14)'
          : 'rgba(245, 158, 11, 0.16)',
      fg: hasErr ? palette.rose : palette.amber,
      width: Math.max(66, text.length * 5.8 + 12)
    });
  } else if (node.hasBlastRadius) {
    badges.push({
      text: 'Blast Radius',
      bg: isLight ? 'rgba(217, 119, 6, 0.14)' : 'rgba(245, 158, 11, 0.17)',
      fg: palette.amber,
      width: 68
    });
  }
  if (node.hasCrossFeature && badges.length < 3) {
    badges.push({
      text: 'Import chéo',
      bg: isLight ? 'rgba(126, 34, 206, 0.12)' : 'rgba(192, 132, 252, 0.18)',
      fg: palette.purple,
      width: 66
    });
  }
  if (badges.length === 0 && node.fileCount > 1) {
    const text = `${node.fileCount} files`;
    badges.push({
      text,
      bg: 'rgba(148, 163, 184, 0.16)',
      fg: 'var(--text-secondary)',
      width: 48
    });
  }

  // Fit cleanly inside NODE_W - 22px horizontal budget
  const fitted: NodeBadge[] = [];
  let usedW = 0;
  const maxW = NODE_W - 22;
  for (const b of badges) {
    const nextW = usedW + (fitted.length > 0 ? 5 : 0) + b.width;
    if (nextW <= maxW) {
      fitted.push(b);
      usedW = nextW;
    }
  }
  return fitted;
}

function triggerBlobDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  window.setTimeout(() => URL.revokeObjectURL(url), 1500);
}

function resolveCssVariablesInSvg(svgEl: SVGSVGElement): {
  markup: string;
  width: number;
  height: number;
  isLight: boolean;
} {
  const rootEl = document.documentElement;
  const isLight = rootEl.classList.contains('light');
  const computed = window.getComputedStyle(rootEl);

  const varCache: Record<string, string> = {
    '--bg-canvas': computed.getPropertyValue('--bg-canvas').trim() || (isLight ? '#f1f3f8' : '#08090d'),
    '--bg-elevated': computed.getPropertyValue('--bg-elevated').trim() || (isLight ? '#e7eaf2' : '#0e1017'),
    '--bg-surface': computed.getPropertyValue('--bg-surface').trim() || (isLight ? '#ffffff' : '#151822'),
    '--bg-surface-2': computed.getPropertyValue('--bg-surface-2').trim() || (isLight ? '#e4e8f2' : '#1d2130'),
    '--text-primary': computed.getPropertyValue('--text-primary').trim() || (isLight ? '#0f172a' : '#f1f3f9'),
    '--text-secondary': computed.getPropertyValue('--text-secondary').trim() || (isLight ? '#475569' : '#a1a8be'),
    '--text-muted': computed.getPropertyValue('--text-muted').trim() || (isLight ? '#64748b' : '#8690a8'),
    '--accent-prism': computed.getPropertyValue('--accent-prism').trim() || (isLight ? '#7c3aed' : '#8b5cf6'),
    '--accent-cyan': computed.getPropertyValue('--accent-cyan').trim() || (isLight ? '#0891b2' : '#22d3ee')
  };

  const replaceVars = (val: string): string =>
    val
      .replace(/var\((--[a-zA-Z0-9-_]+)\)/g, (_, name: string) => {
        if (varCache[name]) return varCache[name];
        const live = computed.getPropertyValue(name).trim();
        return live || varCache['--text-primary'];
      })
      .replace(/\bcurrentColor\b/g, varCache['--text-primary']);

  const clone = svgEl.cloneNode(true) as SVGSVGElement;
  const vb = svgEl.viewBox.baseVal;
  const width = Math.max(320, Math.round(vb?.width || svgEl.getBoundingClientRect().width || 960));
  const height = Math.max(240, Math.round(vb?.height || svgEl.getBoundingClientRect().height || 540));

  clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
  clone.setAttribute('width', String(width));
  clone.setAttribute('height', String(height));
  clone.setAttribute('viewBox', `0 0 ${width} ${height}`);
  clone.style.color = varCache['--text-primary'];
  clone.style.fontFamily =
    "Inter, -apple-system, BlinkMacSystemFont, 'SF Pro Text', 'Segoe UI', sans-serif";

  // Remove SMIL <animate> elements for static raster stability
  clone.querySelectorAll('animate').forEach((anim) => anim.remove());

  const allNodes = [clone, ...Array.from(clone.querySelectorAll('*'))];
  for (const el of allNodes) {
    for (const attr of Array.from(el.attributes)) {
      if (attr.value.includes('var(') || attr.value.includes('currentColor')) {
        el.setAttribute(attr.name, replaceVars(attr.value));
      }
    }
  }

  const serializer = new XMLSerializer();
  return {
    markup: serializer.serializeToString(clone),
    width,
    height,
    isLight
  };
}

function buildFallbackInteractiveHtml(
  run: ReviewRun,
  bundle: ArchifyDiagramBundle,
  svgs: { archSvgMarkup: string | null }
): string {
  const title = `PrismReview Archify Pro — ${run.pr.number ? `#${run.pr.number} ` : ''}${run.pr.title}`;
  const isLight = typeof document !== 'undefined' && document.documentElement.classList.contains('light');
  const bg = isLight ? '#f1f3f8' : '#08090d';
  const surface = isLight ? '#ffffff' : '#151822';
  const elevated = isLight ? '#e7eaf2' : '#0e1017';
  const text = isLight ? '#0f172a' : '#f1f3f9';
  const muted = isLight ? '#64748b' : '#8690a8';

  return `<!DOCTYPE html>
<html lang="vi">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(title)}</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; padding: 28px; background: ${bg}; color: ${text}; font-family: Inter, -apple-system, BlinkMacSystemFont, sans-serif; }
    .wrap { max-width: 1220px; margin: 0 auto; display: flex; flex-direction: column; gap: 18px; }
    .hero { background: ${surface}; border-radius: 18px; padding: 20px 24px; box-shadow: 0 12px 32px -12px rgba(0,0,0,0.35); display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 12px; }
    .tabs { display: inline-flex; gap: 6px; background: ${elevated}; padding: 6px; border-radius: 14px; }
    .tab { cursor: pointer; padding: 8px 14px; border-radius: 10px; font-size: 13px; font-weight: 600; color: ${muted}; background: transparent; border: none; }
    .tab.active { background: ${surface}; color: ${text}; box-shadow: 0 2px 8px rgba(0,0,0,0.15); }
    .panel { display: none; background: ${surface}; border-radius: 18px; padding: 20px; box-shadow: 0 10px 28px -12px rgba(0,0,0,0.28); overflow: auto; }
    .panel.active { display: block; }
    .mono { font-family: 'JetBrains Mono', ui-monospace, monospace; font-size: 12px; }
    .muted { color: ${muted}; }
    pre { background: ${elevated}; padding: 14px; border-radius: 12px; overflow: auto; font-size: 12px; }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="hero">
      <div>
        <div class="mono muted">PrismReview · Archify Pro Studio</div>
        <h1 style="margin:6px 0 4px;font-size:18px;">${escapeHtml(title)}</h1>
        <div class="mono muted">${escapeHtml(run.repoName)} · ${escapeHtml(run.pr.headRef)} → ${escapeHtml(run.pr.baseRef)} · Archify Score ${bundle.validation.score}/100</div>
      </div>
      <div class="tabs">
        <button class="tab active" onclick="showTab('arch', this)">Kiến trúc &amp; Blast Radius</button>
        <button class="tab" onclick="showTab('mmd', this)">Mermaid Source</button>
      </div>
    </div>

    <div id="tab-arch" class="panel active">
      ${svgs.archSvgMarkup ?? '<p class="muted">Xem Mermaid Source để nhúng sơ đồ kiến trúc.</p>'}
    </div>

    <div id="tab-mmd" class="panel">
      <h3>Architecture Mermaid</h3>
      <pre class="mono">${escapeHtml(bundle.architecture.mermaid)}</pre>
    </div>
  </div>
  <script>
    function showTab(id, btn) {
      document.querySelectorAll('.panel').forEach(p => p.classList.remove('active'));
      document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
      document.getElementById('tab-' + id).classList.add('active');
      btn.classList.add('active');
    }
  </script>
</body>
</html>`;
}

export const ArchitectureGraphView: React.FC<ArchitectureGraphViewProps> = ({
  run,
  graph,
  archifyBundle = null,
  loading = false,
  error = null,
  editorLabel,
  onSelectUnit,
  onJumpToFile,
  onPeekExternalFile,
  onOpenInEditor,
  onCopyMermaid
}) => {
  // Architecture mode states
  const [filterMode, setFilterMode] = useState<GraphFilterMode>('all');
  const [autoFocusedLargePr, setAutoFocusedLargePr] = useState(false);
  const autoFocusAppliedRunRef = useRef<string | null>(null);
  const [zoomMode, setZoomMode] = useState<ZoomMode>('fit');
  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null);
  const [hoveredEdgeId, setHoveredEdgeId] = useState<string | null>(null);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [pathTracerEnabled, setPathTracerEnabled] = useState(false);
  const [calmEdges, setCalmEdges] = useState(true);

  // Validation & Export popovers + Export feedback states
  const [validationOpen, setValidationOpen] = useState(false);
  const [exportMenuOpen, setExportMenuOpen] = useState(false);
  const [copiedMermaid, setCopiedMermaid] = useState(false);
  const [exportingHtml, setExportingHtml] = useState(false);
  const [exportedHtml, setExportedHtml] = useState(false);
  const [exportingPng, setExportingPng] = useState(false);
  const [exportedPng, setExportedPng] = useState(false);
  const [pngExportError, setPngExportError] = useState<string | null>(null);

  // Reactive Light/Dark mode detection for WCAG AA SVG contrast
  const [isLight, setIsLight] = useState<boolean>(() =>
    typeof document !== 'undefined' && document.documentElement.classList.contains('light')
  );
  const svgPalette = useMemo(() => getSvgSemanticPalette(isLight), [isLight]);

  // Viewport & drag-to-pan
  const [viewportWidth, setViewportWidth] = useState(960);
  const [isPanning, setIsPanning] = useState(false);

  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const archSvgRef = useRef<SVGSVGElement | null>(null);
  const validationPopoverRef = useRef<HTMLDivElement | null>(null);
  const exportPopoverRef = useRef<HTMLDivElement | null>(null);

  const copyTimerRef = useRef<number | null>(null);
  const htmlTimerRef = useRef<number | null>(null);
  const pngTimerRef = useRef<number | null>(null);

  const panStateRef = useRef<{
    active: boolean;
    startX: number;
    startY: number;
    scrollLeft: number;
    scrollTop: number;
    moved: boolean;
  }>({
    active: false,
    startX: 0,
    startY: 0,
    scrollLeft: 0,
    scrollTop: 0,
    moved: false
  });

  // Fallback graph + Archify bundle synthesis (instant zero-flicker rendering)
  const fallbackGraph = useMemo(
    () => (graph || archifyBundle?.architecture ? null : buildFallbackArchitectureGraph(run)),
    [graph, archifyBundle?.architecture, run]
  );
  const effectiveGraph = archifyBundle?.architecture ?? graph ?? fallbackGraph;

  const fallbackBundle = useMemo(
    () =>
      archifyBundle || !effectiveGraph
        ? null
        : buildFallbackArchifyBundle(run, effectiveGraph),
    [archifyBundle, effectiveGraph, run]
  );
  const effectiveBundle = archifyBundle ?? fallbackBundle;

  // Observe html.light class changes so SVG pills & badges maintain >= 4.5:1 contrast in Light Mode
  useEffect(() => {
    if (typeof document === 'undefined') return;
    const root = document.documentElement;
    const syncTheme = () => setIsLight(root.classList.contains('light'));
    syncTheme();
    if (typeof MutationObserver === 'undefined') return;
    const mo = new MutationObserver(syncTheme);
    mo.observe(root, { attributes: true, attributeFilter: ['class'] });
    return () => mo.disconnect();
  }, []);

  // Reset selections, filters, zoom & scroll cleanly when run changes
  useEffect(() => {
    autoFocusAppliedRunRef.current = null;
    setAutoFocusedLargePr(false);
    setFilterMode('all');
    setZoomMode('fit');
    setSelectedNodeId(null);
    setHoveredNodeId(null);
    setHoveredEdgeId(null);
    setSearchQuery('');
    setValidationOpen(false);
    setExportMenuOpen(false);
    setPngExportError(null);
    if (scrollContainerRef.current) {
      scrollContainerRef.current.scrollLeft = 0;
      scrollContainerRef.current.scrollTop = 0;
    }
  }, [run.id]);

  const computeRiskFocusNodeIds = useCallback(
    (nodes: ArchitectureGraphNode[], edges: ArchitectureGraphEdge[]): Set<string> => {
      const seedIds = new Set<string>();
      for (const n of nodes) {
        if (
          n.hasCircular ||
          n.hasBlastRadius ||
          n.hasCrossFeature ||
          n.isExternal ||
          n.criticalCount > 0 ||
          n.compilerErrorCount > 0 ||
          n.riskTier === 'critical'
        ) {
          seedIds.add(n.id);
        }
      }
      // Graceful fallback when PR has no critical/blast/circular nodes yet has high-risk or finding nodes
      if (seedIds.size === 0) {
        for (const n of nodes) {
          if (n.riskTier === 'high' || n.findingCount > 0) {
            seedIds.add(n.id);
          }
        }
      }
      const expandedIds = new Set<string>(seedIds);
      for (const e of edges) {
        if (e.kind !== 'import') {
          expandedIds.add(e.source);
          expandedIds.add(e.target);
        } else if (seedIds.has(e.source) || seedIds.has(e.target)) {
          expandedIds.add(e.source);
          expandedIds.add(e.target);
        }
      }
      return expandedIds;
    },
    []
  );

  // Auto-enable focused view ('risk-focus') once per large PR (> 25 nodes) when risk/blast nodes exist
  // and strictly reduce the graph (never leaves an empty canvas)
  useEffect(() => {
    if (!effectiveGraph || autoFocusAppliedRunRef.current === run.id) return;
    autoFocusAppliedRunRef.current = run.id;
    const totalNodes = effectiveGraph.nodes.length;
    if (totalNodes > 25) {
      const focusedIds = computeRiskFocusNodeIds(effectiveGraph.nodes, effectiveGraph.edges);
      if (focusedIds.size > 0 && focusedIds.size < totalNodes) {
        setFilterMode('risk-focus');
        setAutoFocusedLargePr(true);
      }
    }
  }, [effectiveGraph, run.id, computeRiskFocusNodeIds]);

  // Clean up feedback timers on unmount
  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      if (htmlTimerRef.current !== null) window.clearTimeout(htmlTimerRef.current);
      if (pngTimerRef.current !== null) window.clearTimeout(pngTimerRef.current);
    };
  }, []);

  // Close validation popover on outside click
  useEffect(() => {
    if (!validationOpen) return;
    const handleOutside = (e: MouseEvent) => {
      if (
        validationPopoverRef.current &&
        !validationPopoverRef.current.contains(e.target as Node)
      ) {
        setValidationOpen(false);
      }
    };
    document.addEventListener('mousedown', handleOutside);
    return () => document.removeEventListener('mousedown', handleOutside);
  }, [validationOpen]);

  // Close export popover on outside click or Escape
  useEffect(() => {
    if (!exportMenuOpen) return;
    const handleOutside = (e: MouseEvent) => {
      if (exportPopoverRef.current && !exportPopoverRef.current.contains(e.target as Node)) {
        setExportMenuOpen(false);
      }
    };
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setExportMenuOpen(false);
    };
    document.addEventListener('mousedown', handleOutside);
    document.addEventListener('keydown', handleEsc);
    return () => {
      document.removeEventListener('mousedown', handleOutside);
      document.removeEventListener('keydown', handleEsc);
    };
  }, [exportMenuOpen]);

  // Track viewport width for "Fit" zoom mode across architecture & sequence canvases.
  // Coalesce rapid ResizeObserver ticks with rAF + trailing exact settle so live window
  // drag-resize and titlebar maximize/restore stay silky smooth without heavy SVG thrashing.
  useEffect(() => {
    const el = scrollContainerRef.current;
    if (!el) return;
    let rafId: number | null = null;
    let settleTimer: number | null = null;
    let lastCommitted = el.clientWidth;

    const commit = (exact: boolean) => {
      const w = el.clientWidth;
      if (w <= 0) return;
      if (!exact && Math.abs(w - lastCommitted) < 6) return;
      lastCommitted = w;
      setViewportWidth((prev) => (prev === w ? prev : w));
    };

    const scheduleMeasure = () => {
      if (rafId === null) {
        rafId = window.requestAnimationFrame(() => {
          rafId = null;
          commit(false);
        });
      }
      if (settleTimer !== null) window.clearTimeout(settleTimer);
      settleTimer = window.setTimeout(() => {
        settleTimer = null;
        commit(true);
      }, 90);
    };

    commit(true);
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(scheduleMeasure);
      ro.observe(el);
      return () => {
        ro.disconnect();
        if (rafId !== null) window.cancelAnimationFrame(rafId);
        if (settleTimer !== null) window.clearTimeout(settleTimer);
      };
    }
    window.addEventListener('resize', scheduleMeasure);
    return () => {
      window.removeEventListener('resize', scheduleMeasure);
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      if (settleTimer !== null) window.clearTimeout(settleTimer);
    };
  }, [filterMode, effectiveGraph]);

  // ---------------------------------------------------------------------------
  // Mode 1: Architecture & Blast Radius Computation
  // ---------------------------------------------------------------------------
  const { visibleNodes, visibleEdges } = useMemo(() => {
    if (!effectiveGraph) {
      return {
        visibleNodes: [] as ArchitectureGraphNode[],
        visibleEdges: [] as ArchitectureGraphEdge[]
      };
    }
    const { nodes, edges } = effectiveGraph;
    if (filterMode === 'all') {
      return { visibleNodes: nodes, visibleEdges: edges };
    }

    if (filterMode === 'circular') {
      const circEdges = edges.filter((e) => e.kind === 'circular');
      const ids = new Set<string>();
      for (const e of circEdges) {
        ids.add(e.source);
        ids.add(e.target);
      }
      for (const n of nodes) {
        if (n.hasCircular) ids.add(n.id);
      }
      return {
        visibleNodes: nodes.filter((n) => ids.has(n.id)),
        visibleEdges: circEdges
      };
    }

    if (filterMode === 'blast-radius') {
      const blastEdges = edges.filter((e) => e.kind === 'blast-radius');
      const ids = new Set<string>();
      for (const e of blastEdges) {
        ids.add(e.source);
        ids.add(e.target);
      }
      for (const n of nodes) {
        if (n.isExternal || n.hasBlastRadius || n.compilerErrorCount > 0) {
          ids.add(n.id);
        }
      }
      return {
        visibleNodes: nodes.filter((n) => ids.has(n.id)),
        visibleEdges: edges.filter(
          (e) => e.kind === 'blast-radius' || (ids.has(e.source) && ids.has(e.target))
        )
      };
    }

    if (filterMode === 'cross-feature') {
      const crossEdges = edges.filter((e) => e.kind === 'cross-feature');
      const ids = new Set<string>();
      for (const e of crossEdges) {
        ids.add(e.source);
        ids.add(e.target);
      }
      for (const n of nodes) {
        if (n.hasCrossFeature) ids.add(n.id);
      }
      return {
        visibleNodes: nodes.filter((n) => ids.has(n.id)),
        visibleEdges: crossEdges
      };
    }

    // 'risk-focus'
    const expandedIds = computeRiskFocusNodeIds(nodes, edges);
    return {
      visibleNodes: nodes.filter((n) => expandedIds.has(n.id)),
      visibleEdges: edges.filter((e) => expandedIds.has(e.source) && expandedIds.has(e.target))
    };
  }, [effectiveGraph, filterMode, computeRiskFocusNodeIds]);

  // Auto-clear selectedNodeId if filter switch hides it (prevents dimming the whole canvas)
  useEffect(() => {
    if (selectedNodeId && !visibleNodes.some((n) => n.id === selectedNodeId)) {
      setSelectedNodeId(null);
    }
  }, [selectedNodeId, visibleNodes]);

  // Layered Escape handling: clear local popover / search / trace FIRST before App.tsx closes PrBriefingModal
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      // Never intercept Escape if a higher-z modal (e.g., CodePeekModal at z-50) is stacked on top
      const hasHigherOverlay = Boolean(
        document.querySelector('.fixed.inset-0.z-50, .fixed.inset-0.z-\\[50\\], .fixed.inset-0.z-\\[60\\]')
      );
      if (hasHigherOverlay) return;

      if (validationOpen) {
        e.preventDefault();
        setValidationOpen(false);
        return;
      }
      if (searchQuery.trim().length > 0) {
        e.preventDefault();
        setSearchQuery('');
        return;
      }
      if (selectedNodeId) {
        e.preventDefault();
        setSelectedNodeId(null);
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [validationOpen, searchQuery, selectedNodeId]);

  // Live node search matching
  const normalizedSearch = searchQuery.trim().toLowerCase();
  const { searchMatchedNodes, searchMatchedNodeIds } = useMemo(() => {
    if (!normalizedSearch) {
      return {
        searchMatchedNodes: [] as ArchitectureGraphNode[],
        searchMatchedNodeIds: null as Set<string> | null
      };
    }
    const matched = visibleNodes.filter((n) => {
      const hay = `${n.label} ${n.sublabel} ${n.filePath} ${n.sampleSymbol ?? ''}`.toLowerCase();
      return hay.includes(normalizedSearch);
    });
    return {
      searchMatchedNodes: matched,
      searchMatchedNodeIds: new Set(matched.map((n) => n.id))
    };
  }, [visibleNodes, normalizedSearch]);

  // Compute 6-swimlane layout & node coordinates (preserving gutter TS2554 pill routing)
  const layout = useMemo(() => {
    const grouped = new Map<ArchitectureGraphLane, ArchitectureGraphNode[]>();
    for (const laneId of LANE_ORDER) {
      grouped.set(laneId, []);
    }
    for (const n of visibleNodes) {
      const list = grouped.get(n.lane) ?? grouped.get('config-tests')!;
      list.push(n);
    }

    const activeLaneIds = LANE_ORDER.filter((laneId) => {
      const count = grouped.get(laneId)?.length ?? 0;
      if (count > 0) return true;
      if (
        laneId === 'external' &&
        filterMode === 'all' &&
        (effectiveGraph?.stats.externalImpactCount ?? 0) > 0
      ) {
        return true;
      }
      return false;
    });

    let maxNodesInLane = 0;
    for (const laneId of activeLaneIds) {
      const list = grouped.get(laneId)!;
      list.sort(
        (a, b) =>
          b.compilerErrorCount - a.compilerErrorCount ||
          Number(b.hasCircular) - Number(a.hasCircular) ||
          Number(b.hasBlastRadius) - Number(a.hasBlastRadius) ||
          RISK_META[a.riskTier].order - RISK_META[b.riskTier].order ||
          b.riskScore - a.riskScore ||
          b.findingCount - a.findingCount ||
          a.label.localeCompare(b.label)
      );
      if (list.length > maxNodesInLane) {
        maxNodesInLane = list.length;
      }
    }

    const laneHeight = Math.max(
      260,
      LANE_HEADER_H +
        LANE_PAD_TOP +
        Math.max(1, maxNodesInLane) * NODE_H +
        Math.max(0, maxNodesInLane - 1) * NODE_GAP_Y +
        LANE_PAD_BOTTOM
    );

    const lanes: PositionedLane[] = [];
    const nodePosMap = new Map<string, PositionedNode>();

    activeLaneIds.forEach((laneId, laneIndex) => {
      const x = CANVAS_PAD_X + laneIndex * (LANE_W + LANE_GAP);
      const y = CANVAS_PAD_Y;
      const laneNodes = grouped.get(laneId) ?? [];
      const positionedNodes: PositionedNode[] = laneNodes.map((node, idx) => {
        const pNode: PositionedNode = {
          node,
          laneIndex,
          x: x + LANE_PAD_X,
          y: y + LANE_HEADER_H + LANE_PAD_TOP + idx * (NODE_H + NODE_GAP_Y)
        };
        nodePosMap.set(node.id, pNode);
        return pNode;
      });

      lanes.push({
        meta: LANE_META[laneId],
        laneIndex,
        x,
        y,
        width: LANE_W,
        height: laneHeight,
        nodes: positionedNodes
      });
    });

    const totalWidth = Math.max(
      560,
      CANVAS_PAD_X * 2 +
        lanes.length * LANE_W +
        Math.max(0, lanes.length - 1) * LANE_GAP +
        36
    );
    const totalHeight = CANVAS_PAD_Y * 2 + laneHeight;

    const pairCounts = new Map<string, number>();
    const pairSeen = new Map<string, number>();
    for (const e of visibleEdges) {
      if (!nodePosMap.has(e.source) || !nodePosMap.has(e.target)) continue;
      const key = [e.source, e.target].sort().join('|');
      pairCounts.set(key, (pairCounts.get(key) ?? 0) + 1);
    }

    const routedEdges: ComputedEdgeGeom[] = [];
    const sortedEdges = [...visibleEdges].sort(
      (a, b) => edgePriority(a.kind) - edgePriority(b.kind)
    );

    for (const edge of sortedEdges) {
      const src = nodePosMap.get(edge.source);
      const tgt = nodePosMap.get(edge.target);
      if (!src || !tgt) continue;

      const pairKey = [edge.source, edge.target].sort().join('|');
      const totalForPair = pairCounts.get(pairKey) ?? 1;
      const idxInPair = pairSeen.get(pairKey) ?? 0;
      pairSeen.set(pairKey, idxInPair + 1);
      const spreadOffset = totalForPair > 1 ? (idxInPair - (totalForPair - 1) / 2) * 10 : 0;

      let x1: number;
      let y1: number;
      let cx1: number;
      let cy1: number;
      let cx2: number;
      let cy2: number;
      let x2: number;
      let y2: number;

      if (src.laneIndex === tgt.laneIndex) {
        x1 = src.x + NODE_W;
        y1 = src.y + NODE_H / 2 + spreadOffset;
        x2 = tgt.x + NODE_W;
        y2 = tgt.y + NODE_H / 2 + spreadOffset;
        const vDist = Math.abs(y2 - y1);
        const bulge = 32 + Math.min(34, vDist * 0.14) + Math.abs(spreadOffset);
        cx1 = x1 + bulge;
        cy1 = y1;
        cx2 = x2 + bulge;
        cy2 = y2;
      } else if (src.laneIndex < tgt.laneIndex) {
        x1 = src.x + NODE_W;
        y1 = src.y + NODE_H / 2 + spreadOffset;
        x2 = tgt.x;
        y2 = tgt.y + NODE_H / 2 + spreadOffset;
        const dx = Math.max(42, (x2 - x1) * 0.42);
        const laneSpan = tgt.laneIndex - src.laneIndex;
        const arcLift = laneSpan > 1 ? -Math.min(34, (laneSpan - 1) * 16) : 0;
        cx1 = x1 + dx;
        cy1 = y1 + arcLift;
        cx2 = x2 - dx;
        cy2 = y2 + arcLift;
      } else {
        x1 = src.x;
        y1 = src.y + NODE_H / 2 + spreadOffset;
        x2 = tgt.x + NODE_W;
        y2 = tgt.y + NODE_H / 2 + spreadOffset;
        const dx = Math.max(42, (x1 - x2) * 0.42);
        const laneSpan = src.laneIndex - tgt.laneIndex;
        const arcDrop = laneSpan > 1 ? Math.min(34, (laneSpan - 1) * 16) : 10;
        cx1 = x1 - dx;
        cy1 = y1 + arcDrop;
        cx2 = x2 + dx;
        cy2 = y2 + arcDrop;
      }

      const path = `M ${x1.toFixed(1)} ${y1.toFixed(1)} C ${cx1.toFixed(1)} ${cy1.toFixed(1)}, ${cx2.toFixed(1)} ${cy2.toFixed(1)}, ${x2.toFixed(1)} ${y2.toFixed(1)}`;
      // Place incoming blast-radius pills cleanly inside the open left gutter before the target node;
      // Layer 4 deduplicates multi-source pills per (target, effectiveText) and positions them cleanly.
      const isGutterPlaced = edge.kind === 'blast-radius' && src.laneIndex < tgt.laneIndex;
      const t = isGutterPlaced ? 0.91 : 0.5;
      const mt = 1 - t;
      const bezierX =
        mt * mt * mt * x1 + 3 * mt * mt * t * cx1 + 3 * mt * t * t * cx2 + t * t * t * x2;
      const bezierY =
        mt * mt * mt * y1 + 3 * mt * mt * t * cy1 + 3 * mt * t * t * cy2 + t * t * t * y2;
      const labelX = isGutterPlaced ? x2 - 34 : bezierX;
      const labelY = isGutterPlaced ? tgt.y + NODE_H / 2 : bezierY;

      const isBrokenBlast = edge.kind === 'blast-radius' && Boolean(edge.diagnosticCode);
      let pillText: string | null = null;
      if (edge.isApiContractBridge) {
        pillText = edge.contractDrift
          ? 'Lệch FE↔BE'
          : edge.label
            ? truncateText(edge.label, 14)
            : 'API Bridge';
      } else if (edge.kind === 'circular') {
        pillText = 'Circular ↻';
      } else if (edge.kind === 'blast-radius') {
        if (edge.diagnosticCode) {
          pillText = edge.diagnosticCode;
        } else if (edge.label) {
          pillText = truncateText(edge.label, 14);
        } else if (filterMode === 'blast-radius') {
          pillText = 'Blast';
        }
      } else if (edge.kind === 'cross-feature' && filterMode === 'cross-feature') {
        pillText = edge.label ? truncateText(edge.label, 14) : 'Chéo';
      }

      routedEdges.push({
        edge,
        path,
        labelX,
        labelY,
        pillText,
        isBrokenBlast,
        isGutterPlaced
      });
    }

    return {
      lanes,
      nodePosMap,
      routedEdges,
      totalWidth,
      totalHeight
    };
  }, [visibleNodes, visibleEdges, filterMode, effectiveGraph?.stats.externalImpactCount]);

  // Spotlight 1-hop, Direct Edge Hover OR Full End-to-End BFS Path Tracer
  const focusNodeId = hoveredNodeId ?? selectedNodeId;

  const { focusedNodeIds, focusedEdgeIds, tracedUpstreamCount, tracedDownstreamCount } = useMemo(() => {
    if (hoveredEdgeId) {
      const targetEdge = layout.routedEdges.find((r) => r.edge.id === hoveredEdgeId)?.edge;
      if (targetEdge) {
        return {
          focusedNodeIds: new Set<string>([targetEdge.source, targetEdge.target]),
          focusedEdgeIds: new Set<string>([targetEdge.id]),
          tracedUpstreamCount: 1,
          tracedDownstreamCount: 1
        };
      }
    }

    if (!focusNodeId) {
      return {
        focusedNodeIds: null as Set<string> | null,
        focusedEdgeIds: null as Set<string> | null,
        tracedUpstreamCount: 0,
        tracedDownstreamCount: 0
      };
    }

    const nIds = new Set<string>([focusNodeId]);
    const eIds = new Set<string>();

    if (!pathTracerEnabled) {
      let up = 0;
      let down = 0;
      for (const item of layout.routedEdges) {
        const { edge } = item;
        if (edge.source === focusNodeId || edge.target === focusNodeId) {
          eIds.add(edge.id);
          if (edge.target === focusNodeId && edge.source !== focusNodeId) up++;
          if (edge.source === focusNodeId && edge.target !== focusNodeId) down++;
          nIds.add(edge.source);
          nIds.add(edge.target);
        }
      }
      return {
        focusedNodeIds: nIds,
        focusedEdgeIds: eIds,
        tracedUpstreamCount: up,
        tracedDownstreamCount: down
      };
    }

    // Full directed BFS upstream + downstream
    const outAdj = new Map<string, Array<{ next: string; edgeId: string }>>();
    const inAdj = new Map<string, Array<{ prev: string; edgeId: string }>>();

    const addEdge = (src: string, tgt: string, edgeId: string) => {
      const outList = outAdj.get(src) ?? [];
      outList.push({ next: tgt, edgeId });
      outAdj.set(src, outList);

      const inList = inAdj.get(tgt) ?? [];
      inList.push({ prev: src, edgeId });
      inAdj.set(tgt, inList);
    };

    for (const item of layout.routedEdges) {
      const { edge } = item;
      addEdge(edge.source, edge.target, edge.id);
      if (edge.bidirectional) {
        addEdge(edge.target, edge.source, edge.id);
      }
    }

    // Upstream BFS
    const visitedUp = new Set<string>([focusNodeId]);
    const upQueue: string[] = [focusNodeId];
    while (upQueue.length > 0) {
      const curr = upQueue.shift()!;
      for (const entry of inAdj.get(curr) ?? []) {
        eIds.add(entry.edgeId);
        nIds.add(entry.prev);
        if (!visitedUp.has(entry.prev)) {
          visitedUp.add(entry.prev);
          upQueue.push(entry.prev);
        }
      }
    }

    // Downstream BFS
    const visitedDown = new Set<string>([focusNodeId]);
    const downQueue: string[] = [focusNodeId];
    while (downQueue.length > 0) {
      const curr = downQueue.shift()!;
      for (const entry of outAdj.get(curr) ?? []) {
        eIds.add(entry.edgeId);
        nIds.add(entry.next);
        if (!visitedDown.has(entry.next)) {
          visitedDown.add(entry.next);
          downQueue.push(entry.next);
        }
      }
    }

    return {
      focusedNodeIds: nIds,
      focusedEdgeIds: eIds,
      tracedUpstreamCount: Math.max(0, visitedUp.size - 1),
      tracedDownstreamCount: Math.max(0, visitedDown.size - 1)
    };
  }, [focusNodeId, hoveredEdgeId, layout.routedEdges, pathTracerEnabled]);

  const hoveredHudInfo = useMemo(() => {
    if (!effectiveGraph) return null;
    if (hoveredNodeId) {
      const node = effectiveGraph.nodes.find((n) => n.id === hoveredNodeId);
      if (!node) return null;
      let inCount = 0;
      let outCount = 0;
      for (const e of layout.routedEdges) {
        if (e.edge.target === node.id) inCount++;
        if (e.edge.source === node.id) outCount++;
      }
      return { kind: 'node' as const, node, inCount, outCount };
    }
    if (hoveredEdgeId) {
      const edge = layout.routedEdges.find((r) => r.edge.id === hoveredEdgeId)?.edge;
      if (!edge) return null;
      const src = effectiveGraph.nodes.find((n) => n.id === edge.source);
      const tgt = effectiveGraph.nodes.find((n) => n.id === edge.target);
      return { kind: 'edge' as const, edge, src, tgt };
    }
    return null;
  }, [effectiveGraph, hoveredNodeId, hoveredEdgeId, layout.routedEdges]);

  const selectedNodeDetails = useMemo(() => {
    if (!selectedNodeId || !effectiveGraph) return null;
    const node = effectiveGraph.nodes.find((n) => n.id === selectedNodeId);
    if (!node) return null;

    const nodeById = new Map(effectiveGraph.nodes.map((n) => [n.id, n]));
    const incoming: Array<{ edge: ArchitectureGraphEdge; peer: ArchitectureGraphNode }> = [];
    const outgoing: Array<{ edge: ArchitectureGraphEdge; peer: ArchitectureGraphNode }> = [];

    for (const edge of effectiveGraph.edges) {
      if (edge.target === node.id) {
        const peer = nodeById.get(edge.source);
        if (peer && !incoming.some((x) => x.peer.id === peer.id && x.edge.id === edge.id)) {
          incoming.push({ edge, peer });
        }
        if (edge.bidirectional && peer && !outgoing.some((x) => x.peer.id === peer.id && x.edge.id === edge.id)) {
          outgoing.push({ edge, peer });
        }
      }
      if (edge.source === node.id) {
        const peer = nodeById.get(edge.target);
        if (peer && !outgoing.some((x) => x.peer.id === peer.id && x.edge.id === edge.id)) {
          outgoing.push({ edge, peer });
        }
        if (edge.bidirectional && peer && !incoming.some((x) => x.peer.id === peer.id && x.edge.id === edge.id)) {
          incoming.push({ edge, peer });
        }
      }
    }

    return { node, incoming, outgoing };
  }, [selectedNodeId, effectiveGraph]);

  const isMonorepo = Boolean(run.fullstackReport?.isMonorepo);
  const hasApiContractBridges = useMemo(
    () => Boolean(effectiveGraph?.edges.some((e) => e.isApiContractBridge)),
    [effectiveGraph]
  );

  const nodeBadgesById = useMemo(() => {
    const map = new Map<string, ReturnType<typeof buildNodeBadges>>();
    for (const lane of layout.lanes) {
      for (const { node } of lane.nodes) {
        map.set(node.id, buildNodeBadges(node, isLight, isMonorepo));
      }
    }
    return map;
  }, [layout.lanes, isLight, isMonorepo]);

  const renderedEdgePills = useMemo(() => {
    interface RenderedEdgePill {
      key: string;
      text: string;
      labelX: number;
      labelY: number;
      pillW: number;
      pillH: number;
      bgFill: string;
      fgFill: string;
      solidFill: boolean;
      isDimmed: boolean;
    }

    interface GutterBucket {
      targetId: string;
      effectiveText: string;
      count: number;
      isBrokenBlast: boolean;
      anyFocused: boolean;
      anySearchMatch: boolean;
    }

    const pills: RenderedEdgePill[] = [];
    const pillH = 18;
    const hasFocus = Boolean(focusedEdgeIds);
    const focusedGutterBuckets = new Map<string, GutterBucket>();
    const unfocusedGutterBuckets = new Map<string, GutterBucket>();

    for (const {
      edge,
      labelX,
      labelY,
      pillText,
      isBrokenBlast,
      isGutterPlaced
    } of layout.routedEdges) {
      const isFocused = focusedEdgeIds ? focusedEdgeIds.has(edge.id) : false;
      // When a node or edge is actively hovered/focused, completely omit unrelated edge
      // labels so non-connected pills never ghost behind highlighted labels.
      if (hasFocus && !isFocused) continue;
      const touchesSearchMatch = searchMatchedNodeIds
        ? searchMatchedNodeIds.has(edge.source) || searchMatchedNodeIds.has(edge.target)
        : false;
      const isDimmed = !hasFocus && Boolean(searchMatchedNodeIds) && !touchesSearchMatch;

      const matchesActiveEdgeFilter =
        (filterMode === 'cross-feature' && edge.kind === 'cross-feature') ||
        (filterMode === 'blast-radius' && edge.kind === 'blast-radius') ||
        (filterMode === 'circular' && edge.kind === 'circular');
      const alwaysShow =
        edge.kind === 'circular' ||
        isBrokenBlast ||
        matchesActiveEdgeFilter ||
        Boolean(edge.isApiContractBridge && edge.contractDrift);
      const showOnCleanCanvas =
        isFocused || alwaysShow || (!calmEdges && layout.routedEdges.length <= 12);
      const effectiveText = showOnCleanCanvas
        ? (pillText ?? (isFocused && edge.label ? truncateText(edge.label, 14) : null))
        : null;
      if (!effectiveText) continue;

      if (isGutterPlaced && layout.nodePosMap.has(edge.target)) {
        const groupKey = `${edge.target}::${effectiveText}`;
        const bucketMap =
          focusedEdgeIds && isFocused ? focusedGutterBuckets : unfocusedGutterBuckets;
        const existing = bucketMap.get(groupKey);
        if (existing) {
          existing.count += 1;
          existing.isBrokenBlast = existing.isBrokenBlast || isBrokenBlast;
          existing.anyFocused = existing.anyFocused || isFocused;
          existing.anySearchMatch = existing.anySearchMatch || touchesSearchMatch;
        } else {
          bucketMap.set(groupKey, {
            targetId: edge.target,
            effectiveText,
            count: 1,
            isBrokenBlast,
            anyFocused: isFocused,
            anySearchMatch: touchesSearchMatch
          });
        }
        continue;
      }

      const pillW = Math.max(46, effectiveText.length * 5.8 + 14);
      const solidFill =
        isBrokenBlast ||
        edge.kind === 'circular' ||
        Boolean(edge.isApiContractBridge && edge.contractDrift);
      const bgFill =
        edge.kind === 'circular' ||
        isBrokenBlast ||
        (edge.isApiContractBridge && edge.contractDrift)
          ? '#f43f5e'
          : edge.isApiContractBridge
            ? '#06b6d4'
            : edge.kind === 'blast-radius'
              ? '#f59e0b'
              : '#8b5cf6';
      const fgFill = solidFill
        ? '#ffffff'
        : edge.isApiContractBridge
          ? svgPalette.cyan
          : edge.kind === 'blast-radius'
            ? svgPalette.amber
            : svgPalette.purple;

      pills.push({
        key: `lbl-${edge.id}`,
        text: effectiveText,
        labelX,
        labelY,
        pillW,
        pillH,
        bgFill,
        fgFill,
        solidFill,
        isDimmed
      });
    }

    const mergedGutterByTarget = new Map<string, Array<GutterBucket & { isDimmed: boolean }>>();

    const pushBucket = (bucket: GutterBucket, isDimmed: boolean) => {
      const list = mergedGutterByTarget.get(bucket.targetId) ?? [];
      list.push({ ...bucket, isDimmed });
      mergedGutterByTarget.set(bucket.targetId, list);
    };

    if (!hasFocus) {
      for (const bucket of unfocusedGutterBuckets.values()) {
        const isDimmed = Boolean(searchMatchedNodeIds) && !bucket.anySearchMatch;
        pushBucket(bucket, isDimmed);
      }
    }

    for (const bucket of focusedGutterBuckets.values()) {
      pushBucket(bucket, false);
    }

    for (const [targetId, buckets] of mergedGutterByTarget.entries()) {
      const tgtPos = layout.nodePosMap.get(targetId);
      if (!tgtPos) continue;
      buckets.sort(
        (a, b) =>
          Number(b.anyFocused) - Number(a.anyFocused) ||
          Number(b.isBrokenBlast) - Number(a.isBrokenBlast) ||
          a.effectiveText.localeCompare(b.effectiveText)
      );
      const baseCenterY = tgtPos.y + NODE_H / 2;

      buckets.forEach((bucket, idx) => {
        // Clamp gutter pill text so pillW <= 68px and stays strictly inside the 80px inter-lane gutter!
        const displayText =
          bucket.count > 1
            ? `${truncateText(bucket.effectiveText, 7)} ×${bucket.count}`
            : truncateText(bucket.effectiveText, 9);
        const pillW = Math.min(68, Math.max(44, displayText.length * 5.6 + 12));
        const labelX = tgtPos.x - pillW / 2 - 10;
        const staggerY = buckets.length > 1 ? (idx - (buckets.length - 1) / 2) * 20 : 0;
        const labelY = baseCenterY + staggerY;
        const solidFill = bucket.isBrokenBlast;
        const bgFill = bucket.isBrokenBlast ? '#f43f5e' : '#f59e0b';
        const fgFill = solidFill ? '#ffffff' : svgPalette.amber;

        pills.push({
          key: `lbl-gutter-${targetId}-${bucket.effectiveText}-${bucket.anyFocused ? 'f' : 'u'}`,
          text: displayText,
          labelX,
          labelY,
          pillW,
          pillH,
          bgFill,
          fgFill,
          solidFill,
          isDimmed: bucket.isDimmed
        });
      });
    }

    return pills;
  }, [layout.routedEdges, layout.nodePosMap, focusedEdgeIds, searchMatchedNodeIds, svgPalette, calmEdges, filterMode]);

  const zoomScale = useMemo(() => {
    if (zoomMode === '70') return 0.7;
    if (zoomMode === '100') return 1;
    if (zoomMode === '125') return 1.25;
    const available = Math.max(320, viewportWidth - 20);
    return Math.min(1.06, Math.max(0.32, available / layout.totalWidth));
  }, [zoomMode, viewportWidth, layout.totalWidth]);

  // ---------------------------------------------------------------------------
  // Canvas Panning & Interactions (window-level mousemove/mouseup prevents stuck pan on mouse leave)
  // ---------------------------------------------------------------------------
  const stopPanning = useCallback(() => {
    if (panStateRef.current.active) {
      panStateRef.current.active = false;
      setIsPanning(false);
    }
  }, []);

  useEffect(() => {
    if (!isPanning) return;
    const onWinMouseMove = (e: MouseEvent) => {
      const pan = panStateRef.current;
      if (!pan.active) return;
      const el = scrollContainerRef.current;
      if (!el) return;
      const dx = e.clientX - pan.startX;
      const dy = e.clientY - pan.startY;
      if (Math.abs(dx) > 3 || Math.abs(dy) > 3) {
        pan.moved = true;
      }
      el.scrollLeft = pan.scrollLeft - dx;
      el.scrollTop = pan.scrollTop - dy;
    };
    const onWinMouseUp = () => {
      stopPanning();
    };
    window.addEventListener('mousemove', onWinMouseMove);
    window.addEventListener('mouseup', onWinMouseUp);
    window.addEventListener('blur', onWinMouseUp);
    return () => {
      window.removeEventListener('mousemove', onWinMouseMove);
      window.removeEventListener('mouseup', onWinMouseUp);
      window.removeEventListener('blur', onWinMouseUp);
    };
  }, [isPanning, stopPanning]);

  const handleCanvasMouseDown = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    const target = e.target as HTMLElement | SVGElement;
    if (target.closest('[data-graph-node="true"]')) return;
    const el = scrollContainerRef.current;
    if (!el) return;
    panStateRef.current = {
      active: true,
      startX: e.clientX,
      startY: e.clientY,
      scrollLeft: el.scrollLeft,
      scrollTop: el.scrollTop,
      moved: false
    };
    setIsPanning(true);
  }, []);

  const scrollNodeIntoView = useCallback(
    (nodeId: string) => {
      const pos = layout.nodePosMap.get(nodeId);
      const container = scrollContainerRef.current;
      if (!pos || !container) return;
      const targetX = Math.max(0, (pos.x + NODE_W / 2) * zoomScale - container.clientWidth / 2);
      const targetY = Math.max(0, (pos.y + NODE_H / 2) * zoomScale - container.clientHeight / 2);
      container.scrollTo({ left: targetX, top: targetY, behavior: 'smooth' });
    },
    [layout.nodePosMap, zoomScale]
  );

  const handleSearchKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLInputElement>) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        e.nativeEvent.stopPropagation();
        if (searchQuery) {
          setSearchQuery('');
        } else {
          e.currentTarget.blur();
        }
        return;
      }
      if (e.key === 'Enter' && searchMatchedNodes.length > 0) {
        e.preventDefault();
        const first = searchMatchedNodes[0];
        setSelectedNodeId(first.id);
        scrollNodeIntoView(first.id);
      }
    },
    [searchQuery, searchMatchedNodes, scrollNodeIntoView]
  );

  const handleNodeDoubleClick = useCallback(
    (node: ArchitectureGraphNode) => {
      if (node.isExternal) {
        if (onPeekExternalFile) {
          onPeekExternalFile(
            node.filePath,
            node.line ?? 1,
            node.label,
            node.sampleSymbol
              ? `Blast Radius · ${node.sampleSymbol}`
              : 'File ngoài PR bị ảnh hưởng'
          );
        } else if (onOpenInEditor) {
          onOpenInEditor(node.filePath, node.line ?? 1);
        }
        return;
      }
      if (node.unitId) {
        onSelectUnit(node.unitId);
      } else {
        onJumpToFile(node.filePath);
      }
    },
    [onJumpToFile, onOpenInEditor, onPeekExternalFile, onSelectUnit]
  );

  // ---------------------------------------------------------------------------
  // Export Actions: Copy Mermaid, Xuất HTML, Tải PNG
  // ---------------------------------------------------------------------------
  const activeMermaid = useMemo(() => {
    if (!effectiveBundle) return effectiveGraph?.mermaid ?? '';
    return effectiveBundle.architecture.mermaid;
  }, [effectiveBundle, effectiveGraph?.mermaid]);

  const handleCopyMermaid = useCallback(async () => {
    if (!activeMermaid) return;
    try {
      await navigator.clipboard.writeText(activeMermaid);
    } catch {
      const ta = document.createElement('textarea');
      ta.value = activeMermaid;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
    }
    onCopyMermaid?.(activeMermaid);
    setCopiedMermaid(true);
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => {
      copyTimerRef.current = null;
      setCopiedMermaid(false);
    }, 2200);
  }, [activeMermaid, onCopyMermaid]);

  const handleExportHtml = useCallback(async () => {
    if (!effectiveBundle || exportingHtml) return;
    setExportingHtml(true);
    try {
      let htmlContent: string | null = null;
      let filename = `archify-${(run.repoName || 'prism').replace(/[^a-zA-Z0-9-_]/g, '_')}-${run.pr.number ? `pr-${run.pr.number}` : run.id.slice(0, 8)}.html`;

      try {
        const res = await apiClient.exportArchifyHtml(run.id);
        if (res?.html) {
          htmlContent = res.html;
          if (res.filename) filename = res.filename;
        }
      } catch {
        // Fallback to deterministic client-side interactive HTML export
      }

      if (!htmlContent) {
        const archSvgMarkup = archSvgRef.current
          ? resolveCssVariablesInSvg(archSvgRef.current).markup
          : null;
        htmlContent = buildFallbackInteractiveHtml(run, effectiveBundle, {
          archSvgMarkup
        });
      }

      const blob = new Blob([htmlContent], { type: 'text/html;charset=utf-8' });
      triggerBlobDownload(blob, filename);

      setExportedHtml(true);
      if (htmlTimerRef.current !== null) window.clearTimeout(htmlTimerRef.current);
      htmlTimerRef.current = window.setTimeout(() => {
        htmlTimerRef.current = null;
        setExportedHtml(false);
      }, 2400);
    } finally {
      setExportingHtml(false);
    }
  }, [effectiveBundle, exportingHtml, run]);

  // Clear stale PNG export error when switching filters
  useEffect(() => {
    setPngExportError(null);
  }, [filterMode]);

  const handleExportPng = useCallback(async () => {
    if (!effectiveBundle || exportingPng) return;
    setExportingPng(true);
    setPngExportError(null);
    const scheduleClearPngError = () => {
      if (pngTimerRef.current !== null) window.clearTimeout(pngTimerRef.current);
      pngTimerRef.current = window.setTimeout(() => {
        pngTimerRef.current = null;
        setPngExportError(null);
      }, 4200);
    };
    try {
      const isLight = document.documentElement.classList.contains('light');
      const backdropHex = isLight ? '#f8fafc' : '#0c0e14';
      const footerTextHex = isLight ? '#475569' : '#94a3b8';

      if (visibleNodes.length === 0 || layout.lanes.length === 0 || !archSvgRef.current) {
        setPngExportError(
          'Không có node nào hiển thị trên sơ đồ Kiến trúc để xuất PNG (hãy đổi hoặc bỏ bộ lọc).'
        );
        scheduleClearPngError();
        return;
      }
      const resolved = resolveCssVariablesInSvg(archSvgRef.current);
      const svgMarkup = resolved.markup;
      const svgW = resolved.width;
      const svgH = resolved.height;

      const pad = 28;
      const footerH = 32;
      const totalW = svgW + pad * 2;
      const totalH = svgH + pad * 2 + footerH;
      const dpr = 2;

      const svgDataUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svgMarkup)}`;
      await new Promise<void>((resolve, reject) => {
        const img = new Image();
        img.onload = () => {
          const canvas = document.createElement('canvas');
          canvas.width = totalW * dpr;
          canvas.height = totalH * dpr;
          const ctx = canvas.getContext('2d');
          if (!ctx) {
            reject(new Error('Canvas context unavailable'));
            return;
          }
          ctx.scale(dpr, dpr);
          ctx.fillStyle = backdropHex;
          ctx.fillRect(0, 0, totalW, totalH);
          ctx.drawImage(img, pad, pad, svgW, svgH);

          // Crisp share-card attribution footer
          ctx.fillStyle = footerTextHex;
          ctx.font = '600 11px Inter, -apple-system, BlinkMacSystemFont, sans-serif';
          ctx.fillText(
            `PrismReview · Archify Pro Studio · Kiến trúc & Blast Radius · ${run.pr.number ? `PR #${run.pr.number}` : run.repoName}`,
            pad,
            totalH - 14
          );
          ctx.textAlign = 'right';
          ctx.fillText(
            `Archify Score ${effectiveBundle.validation.score}/100`,
            totalW - pad,
            totalH - 14
          );

          const filename = `archify-architecture-${(run.repoName || 'prism').replace(/[^a-zA-Z0-9-_]/g, '_')}-${run.pr.number ? `pr-${run.pr.number}` : run.id.slice(0, 8)}.png`;

          canvas.toBlob((blob) => {
            if (blob) {
              triggerBlobDownload(blob, filename);
              resolve();
            } else {
              const a = document.createElement('a');
              a.href = canvas.toDataURL('image/png');
              a.download = filename;
              a.click();
              resolve();
            }
          }, 'image/png');
        };
        img.onerror = () => reject(new Error('Không thể render SVG sang PNG'));
        img.src = svgDataUrl;
      });

      setExportedPng(true);
      if (pngTimerRef.current !== null) window.clearTimeout(pngTimerRef.current);
      pngTimerRef.current = window.setTimeout(() => {
        pngTimerRef.current = null;
        setExportedPng(false);
      }, 2400);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Không thể xuất ảnh PNG';
      setPngExportError(msg);
      if (pngTimerRef.current !== null) window.clearTimeout(pngTimerRef.current);
      pngTimerRef.current = window.setTimeout(() => {
        pngTimerRef.current = null;
        setPngExportError(null);
      }, 3200);
    } finally {
      setExportingPng(false);
    }
  }, [effectiveBundle, exportingPng, layout.lanes.length, run, visibleNodes.length]);

  const stats = effectiveGraph?.stats as ArchitectureGraphStatsMeta | undefined;
  const circularCount = stats?.circularCycleCount ?? stats?.circularEdgeCount ?? 0;
  const blastCount = stats?.totalExternalImpactCount ?? stats?.externalImpactCount ?? 0;
  const renderedExternalNodeCount = useMemo(
    () => (effectiveGraph?.nodes ?? []).filter((n) => n.isExternal).length,
    [effectiveGraph?.nodes]
  );
  const omittedExternalNodes =
    stats?.omittedExternalNodes ?? Math.max(0, blastCount - renderedExternalNodeCount);
  const crossCount = stats?.crossFeatureEdgeCount ?? 0;
  const hasExternalImpacts = blastCount > 0;
  const validation = effectiveBundle?.validation ?? null;

  // Loading state (only if no fallback graph available yet)
  if (loading && !effectiveGraph) {
    return (
      <div className="flex min-h-[380px] flex-col items-center justify-center gap-3 rounded-2xl bg-[var(--bg-canvas)]/60 p-8 text-center">
        <div className="flex h-11 w-11 items-center justify-center rounded-2xl bg-violet-500/14 text-violet-700 dark:text-violet-300">
          <Loader2 className="h-5 w-5 animate-spin" />
        </div>
        <div className="text-xs font-semibold text-[var(--text-primary)]">
          Đang phân tích Sơ đồ Kiến trúc &amp; Blast Radius...
        </div>
        <p className="max-w-sm text-[11px] text-[var(--text-muted)]">
          Đang dựng sơ đồ phụ thuộc theo tầng và vùng ảnh hưởng ngoài PR.
        </p>
      </div>
    );
  }

  if (error && (!effectiveGraph || effectiveGraph.nodes.length === 0)) {
    return (
      <div className="flex min-h-[320px] flex-col items-center justify-center gap-2.5 rounded-2xl bg-rose-500/10 p-8 text-center">
        <AlertTriangle className="h-6 w-6 text-rose-600 dark:text-rose-400" />
        <div className="text-xs font-semibold text-[var(--text-primary)]">
          Không thể tải sơ đồ kiến trúc
        </div>
        <p className="max-w-md text-[11px] text-[var(--text-secondary)]">{error}</p>
      </div>
    );
  }

  const filterButtons: Array<{
    id: GraphFilterMode;
    label: string;
    title?: string;
    count?: number;
    accentPill?: string;
  }> = [
    { id: 'all', label: 'Tất cả', count: stats?.totalNodes ?? 0 },
    { id: 'risk-focus', label: 'Chỉ lỗi', title: 'Chỉ lỗi & Ảnh hưởng' },
    {
      id: 'circular',
      label: 'Circular',
      title: 'Vòng lặp Circular',
      count: circularCount,
      accentPill:
        circularCount > 0 ? 'bg-rose-500/18 text-rose-700 dark:text-rose-300' : undefined
    },
    {
      id: 'blast-radius',
      label: 'Blast Radius',
      title: 'Blast Radius ngoài PR',
      count: blastCount,
      accentPill:
        blastCount > 0 ? 'bg-amber-500/18 text-amber-700 dark:text-amber-300' : undefined
    },
    {
      id: 'cross-feature',
      label: 'Import chéo',
      title: 'Import chéo giữa các feature',
      count: crossCount,
      accentPill:
        crossCount > 0 ? 'bg-violet-500/18 text-violet-700 dark:text-violet-300' : undefined
    }
  ];

  const zoomButtons: Array<{ id: ZoomMode; label: string }> = [
    { id: '70', label: '70%' },
    { id: '100', label: '100%' },
    { id: '125', label: '125%' },
    { id: 'fit', label: 'Fit' }
  ];

  const scaledW = Math.round(layout.totalWidth * zoomScale);
  const scaledH = Math.round(layout.totalHeight * zoomScale);
  const isExportBusy = exportingHtml || exportingPng;

  return (
    <div className="flex flex-col gap-1.5">
      {/* Row 1 (Studio Header): Architecture & Blast Radius Title + Quality Badge + Compact Export Menu */}
      <div className="flex flex-wrap items-center justify-between gap-1.5 rounded-xl bg-[var(--bg-elevated)]/80 px-2.5 py-1.5">
        <div
          data-ui-guide="archify-view-modes"
          className="inline-flex items-center gap-2 text-xs font-semibold text-[var(--text-primary)]"
        >
          <Network className="h-3.5 w-3.5 text-violet-600 dark:text-violet-300" />
          <span>Kiến trúc &amp; Blast Radius</span>
          <span className="rounded-full bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[10px] font-bold tabular-nums text-[var(--text-secondary)]">
            {stats?.totalNodes ?? 0}
          </span>
        </div>

        {/* Right Side: Archify Layout Quality Badge + 1-Click Export Toolbar */}
        <div className="flex flex-wrap items-center gap-1.5">
          {/* Archify Layout Clarity Pill & Popover */}
          {validation && (() => {
            const layoutIssues = validation.issues.filter(
              (issue) => !ARCH_RISK_ISSUE_CODES.has(issue.code)
            );
            const archRiskIssues = validation.issues.filter((issue) =>
              ARCH_RISK_ISSUE_CODES.has(issue.code)
            );
            return (
              <div ref={validationPopoverRef} className="relative">
                <button
                  type="button"
                  onClick={() => {
                    setExportMenuOpen(false);
                    setValidationOpen((v) => !v);
                  }}
                  className={`inline-flex items-center gap-1.5 rounded-xl px-2.5 py-1 font-mono text-[11px] font-bold transition-all tabular-nums ${
                    validation.score >= 80
                      ? 'bg-emerald-500/14 text-emerald-700 hover:bg-emerald-500/22 dark:text-emerald-300'
                      : 'bg-amber-500/16 text-amber-700 hover:bg-amber-500/24 dark:text-amber-300'
                  }`}
                  title="Xem báo cáo Độ sạch bố cục Archify (Layout Clarity)"
                >
                  <ShieldCheck className="h-3.5 w-3.5" />
                  <span>✓ Archify {validation.score}/100</span>
                </button>

                {validationOpen && (
                  <div className="prism-modal animate-fade-slide-up absolute right-0 top-full z-30 mt-2 w-[min(340px,calc(100vw-2rem))] rounded-2xl p-3.5">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
                          <ShieldCheck
                            className={`h-4 w-4 shrink-0 ${
                              validation.score >= 80
                                ? 'text-emerald-600 dark:text-emerald-400'
                                : 'text-amber-600 dark:text-amber-400'
                            }`}
                          />
                          <span>Độ sạch bố cục Archify</span>
                        </div>
                        <div className="mt-0.5 pl-5.5 text-[10.5px] text-[var(--text-muted)]">
                          Layout Clarity ·{' '}
                          <span
                            className={`font-mono font-bold tabular-nums ${
                              validation.score >= 80
                                ? 'text-emerald-700 dark:text-emerald-300'
                                : 'text-amber-700 dark:text-amber-300'
                            }`}
                          >
                            {validation.score}/100
                          </span>
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => setValidationOpen(false)}
                        className="rounded-lg p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    </div>

                    {/* Deterministic Layout Metrics */}
                    <div className="mt-2.5 grid grid-cols-2 gap-2">
                      <div className="rounded-xl bg-[var(--bg-surface)]/85 px-2.5 py-2">
                        <div className="text-[10px] text-[var(--text-muted)]">Giao cắt ước tính</div>
                        <div className="mt-0.5 font-mono text-sm font-bold text-[var(--text-primary)] tabular-nums">
                          {validation.edgeCrossingsEstimate}
                        </div>
                      </div>
                      <div className="rounded-xl bg-[var(--bg-surface)]/85 px-2.5 py-2">
                        <div className="text-[10px] text-[var(--text-muted)]">Chồng nhãn (Overlap)</div>
                        <div
                          className={`mt-0.5 font-mono text-sm font-bold tabular-nums ${
                            validation.labelOverlapCount === 0
                              ? 'text-emerald-700 dark:text-emerald-300'
                              : 'text-amber-700 dark:text-amber-300'
                          }`}
                        >
                          {validation.labelOverlapCount}
                        </div>
                      </div>
                    </div>

                    {/* Layout Clarity Status & Issues */}
                    <div className="mt-3 max-h-72 space-y-2.5 overflow-y-auto pr-0.5">
                      <div className="space-y-1.5">
                        <div className="text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                          Kiểm định bố cục sơ đồ
                        </div>
                        {layoutIssues.length === 0 ? (
                          <div className="flex items-start gap-2 rounded-xl bg-emerald-500/12 p-2.5 text-[11px] text-emerald-700 dark:text-emerald-300">
                            <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                            <span>
                              Bố cục sạch rõ — tất cả swimlane và nhãn cạnh đều tách bạch, không chồng chéo.
                            </span>
                          </div>
                        ) : (
                          layoutIssues.map((issue, idx) => (
                            <div
                              key={`layout-${issue.code}-${idx}`}
                              className="rounded-xl bg-[var(--bg-surface)]/85 p-2.5 text-[11px]"
                            >
                              <div className="flex flex-wrap items-center justify-between gap-1.5">
                                <span className="inline-flex items-center gap-1 font-mono text-[10px] font-bold text-[var(--text-secondary)]">
                                  {issue.severity === 'warning' ? (
                                    <AlertTriangle className="h-3 w-3 text-amber-600 dark:text-amber-400" />
                                  ) : (
                                    <Info className="h-3 w-3 text-sky-600 dark:text-sky-400" />
                                  )}
                                  {issue.code}
                                </span>
                                {issue.resolvedByLayout && (
                                  <span className="rounded-full bg-emerald-500/16 px-2 py-0.5 text-[9.5px] font-semibold text-emerald-700 dark:text-emerald-300">
                                    Đã tự căn chỉnh
                                  </span>
                                )}
                              </div>
                              <p className="mt-1 leading-relaxed text-[var(--text-secondary)]">
                                {issue.message}
                              </p>
                            </div>
                          ))
                        )}
                      </div>

                      {/* PR Architectural Risk Notes (distinct from Layout Clarity score) */}
                      {archRiskIssues.length > 0 && (
                        <div className="space-y-1.5 pt-1">
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-[10px] font-semibold uppercase tracking-wider text-amber-700 dark:text-amber-300">
                              Lưu ý kiến trúc PR ({archRiskIssues.length})
                            </span>
                            <span className="rounded-full bg-[var(--bg-surface)] px-2 py-0.5 text-[9.5px] font-medium text-[var(--text-muted)]">
                              Không trừ điểm bố cục
                            </span>
                          </div>
                          {archRiskIssues.map((issue, idx) => (
                            <div
                              key={`arch-${issue.code}-${idx}`}
                              className="rounded-xl bg-amber-500/10 p-2.5 text-[11px]"
                            >
                              <div className="flex flex-wrap items-center justify-between gap-1.5">
                                <span className="inline-flex items-center gap-1 font-mono text-[10px] font-bold text-amber-700 dark:text-amber-300">
                                  <AlertTriangle className="h-3 w-3" />
                                  {issue.code}
                                </span>
                                <span className="rounded-full bg-amber-500/16 px-2 py-0.5 text-[9.5px] font-semibold text-amber-700 dark:text-amber-300">
                                  Rủi ro PR
                                </span>
                              </div>
                              <p className="mt-1 leading-relaxed text-[var(--text-secondary)]">
                                {issue.message}
                              </p>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </div>
            );
          })()}

          {/* Unified Export Popover Menu (HTML · PNG · Mermaid) */}
          <div ref={exportPopoverRef} className="relative">
            <button
              type="button"
              aria-haspopup="menu"
              aria-expanded={exportMenuOpen}
              onClick={() => {
                setValidationOpen(false);
                setExportMenuOpen((v) => !v);
              }}
              className={`inline-flex items-center gap-1.5 rounded-xl px-2.5 py-1 text-[11px] font-semibold transition-all ${
                pngExportError
                  ? 'bg-rose-500/18 text-rose-700 dark:text-rose-300'
                  : exportedHtml || exportedPng || copiedMermaid
                    ? 'bg-emerald-500/18 text-emerald-700 dark:text-emerald-300'
                    : 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs hover:bg-[var(--bg-surface-2)]'
              }`}
              title="Xuất sơ đồ (HTML độc lập, ảnh PNG 2x, hoặc copy mã Mermaid)"
            >
              {isExportBusy ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin text-violet-600 dark:text-violet-300" />
              ) : pngExportError ? (
                <AlertTriangle className="h-3.5 w-3.5" />
              ) : exportedHtml || exportedPng || copiedMermaid ? (
                <Check className="h-3.5 w-3.5" />
              ) : (
                <Download className="h-3.5 w-3.5 text-sky-600 dark:text-sky-400" />
              )}
              <span>
                {isExportBusy
                  ? 'Đang xuất...'
                  : pngExportError
                    ? 'Lỗi xuất PNG'
                    : exportedHtml
                      ? 'Đã tải HTML'
                      : exportedPng
                        ? 'Đã tải PNG'
                        : copiedMermaid
                          ? 'Đã copy Mermaid'
                          : 'Xuất'}
              </span>
              <ChevronDown
                className={`h-3 w-3 opacity-75 transition-transform ${
                  exportMenuOpen ? 'rotate-180' : ''
                }`}
              />
            </button>

            {exportMenuOpen && (
              <div
                role="menu"
                aria-label="Tùy chọn xuất sơ đồ Archify"
                className="prism-modal animate-fade-slide-up absolute right-0 top-full z-30 mt-1.5 flex w-60 flex-col gap-0.5 rounded-2xl p-1.5"
              >
                <button
                  type="button"
                  role="menuitem"
                  disabled={!effectiveBundle || exportingHtml}
                  onClick={() => {
                    setExportMenuOpen(false);
                    void handleExportHtml();
                  }}
                  className="flex items-start gap-2.5 rounded-xl px-2.5 py-2 text-left transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-45"
                >
                  <span className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-lg bg-sky-500/14 text-sky-600 dark:text-sky-400">
                    {exportingHtml ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : exportedHtml ? (
                      <Check className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                    ) : (
                      <Download className="h-3.5 w-3.5" />
                    )}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block text-[11.5px] font-semibold text-[var(--text-primary)]">
                      {exportedHtml ? 'Đã tải HTML' : 'Xuất HTML'}
                    </span>
                    <span className="block text-[10px] text-[var(--text-muted)]">
                      Báo cáo tương tác .html độc lập
                    </span>
                  </span>
                </button>

                <button
                  type="button"
                  role="menuitem"
                  disabled={!effectiveBundle || exportingPng}
                  onClick={() => {
                    setExportMenuOpen(false);
                    void handleExportPng();
                  }}
                  className="flex items-start gap-2.5 rounded-xl px-2.5 py-2 text-left transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-45"
                >
                  <span className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-lg bg-emerald-500/14 text-emerald-600 dark:text-emerald-400">
                    {exportingPng ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : exportedPng ? (
                      <Check className="h-3.5 w-3.5" />
                    ) : (
                      <ImageDown className="h-3.5 w-3.5" />
                    )}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block text-[11.5px] font-semibold text-[var(--text-primary)]">
                      {exportedPng ? 'Đã tải PNG' : 'Tải PNG'}
                    </span>
                    <span className="block text-[10px] text-[var(--text-muted)]">
                      Ảnh 2x Retina của sơ đồ kiến trúc
                    </span>
                  </span>
                </button>

                <button
                  type="button"
                  role="menuitem"
                  disabled={!activeMermaid}
                  onClick={() => {
                    setExportMenuOpen(false);
                    void handleCopyMermaid();
                  }}
                  className="flex items-start gap-2.5 rounded-xl px-2.5 py-2 text-left transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-45"
                >
                  <span className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-lg bg-violet-500/14 text-violet-600 dark:text-violet-300">
                    {copiedMermaid ? (
                      <Check className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                    ) : (
                      <Copy className="h-3.5 w-3.5" />
                    )}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block text-[11.5px] font-semibold text-[var(--text-primary)]">
                      {copiedMermaid ? 'Đã copy Mermaid' : 'Copy Mermaid'}
                    </span>
                    <span className="block text-[10px] text-[var(--text-muted)]">
                      Mã Mermaid của sơ đồ kiến trúc
                    </span>
                  </span>
                </button>
              </div>
            )}
          </div>
        </div>
      </div>

      {pngExportError && (
        <div
          role="alert"
          className="flex items-center justify-between gap-2 rounded-xl bg-amber-500/14 px-3 py-2 text-[11.5px] font-medium text-amber-900 dark:text-amber-200"
        >
          <div className="flex min-w-0 items-center gap-2">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-700 dark:text-amber-300" />
            <span className="truncate">{pngExportError}</span>
          </div>
          <button
            type="button"
            onClick={() => setPngExportError(null)}
            aria-label="Đóng thông báo xuất PNG"
            className="shrink-0 rounded-md p-0.5 hover:bg-amber-500/20"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* ===================================================================== */}
      {/* ARCHITECTURE & BLAST RADIUS (6-SWIMLANE SVG + SEARCH + TRACER)        */}
      {/* ===================================================================== */}
      <>
          {autoFocusedLargePr && filterMode === 'risk-focus' && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-violet-500/10 px-3 py-1.5 text-[11px] text-violet-800 dark:text-violet-200">
              <span>
                PR lớn (<strong className="font-mono">{stats?.totalNodes ?? 0}</strong> node) — đang tự lọc gọn các điểm rủi ro &amp; vùng ảnh hưởng.
              </span>
              <button
                type="button"
                onClick={() => {
                  setAutoFocusedLargePr(false);
                  setFilterMode('all');
                }}
                className="rounded-lg bg-violet-500/16 px-2 py-0.5 text-[10.5px] font-semibold transition-colors hover:bg-violet-500/24"
              >
                Xem tất cả ({stats?.totalNodes ?? 0})
              </button>
            </div>
          )}

          {/* Row 2 (Unified Controls Bar): Compact Filters + Search + Path Tracer + Zoom */}
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-[var(--bg-elevated)]/75 px-2 py-1.5">
            <div className="flex flex-wrap items-center gap-1 rounded-lg bg-[var(--bg-canvas)]/60 p-0.5">
              {filterButtons.map((btn) => {
                const active = filterMode === btn.id;
                return (
                  <button
                    key={btn.id}
                    type="button"
                    title={btn.title}
                    onClick={() => {
                      setAutoFocusedLargePr(false);
                      setFilterMode(btn.id);
                    }}
                    className={`inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium transition-all ${
                      active
                        ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs'
                        : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    <span>{btn.label}</span>
                    {btn.count !== undefined && (
                      <span
                        className={`rounded-full px-1.5 py-0 font-mono text-[10px] font-bold tabular-nums ${
                          btn.accentPill ??
                          (active
                            ? 'bg-[var(--bg-surface-2)] text-[var(--text-primary)]'
                            : 'bg-[var(--bg-surface)]/70 text-[var(--text-muted)]')
                        }`}
                      >
                        {btn.count}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              {/* Compact Live Node Search Input */}
              <div className="flex items-center gap-1.5 rounded-lg bg-[var(--bg-canvas)]/65 px-2 py-1 transition-colors focus-within:bg-[var(--bg-surface)] focus-within:shadow-xs">
                <Search className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  onKeyDown={handleSearchKeyDown}
                  placeholder="Tìm node / file..."
                  aria-label="Tìm node hoặc file trong sơ đồ"
                  className="w-44 bg-transparent text-[11px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"
                />
                {normalizedSearch && (
                  <>
                    <span className="rounded-full bg-cyan-500/16 px-1.5 py-0 font-mono text-[10px] font-bold text-cyan-700 tabular-nums dark:text-cyan-300">
                      {searchMatchedNodes.length}
                    </span>
                    <button
                      type="button"
                      onClick={() => setSearchQuery('')}
                      aria-label="Xóa từ khóa tìm kiếm"
                      className="rounded-md p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </>
                )}
              </div>

              {/* Calm Edges Toggle (Dims non-critical edges to ~20% until hover/select) */}
              <button
                type="button"
                aria-pressed={calmEdges}
                onClick={() => setCalmEdges((v) => !v)}
                className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-[11px] font-semibold transition-all ${
                  calmEdges
                    ? 'bg-emerald-500/15 text-emerald-700 shadow-xs dark:text-emerald-300'
                    : 'bg-[var(--bg-canvas)]/65 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                }`}
                title={
                  calmEdges
                    ? 'Đang bật chế độ thoáng dây: hạ mờ dây thường (~20%), giữ sáng lỗi TS & Circular; di chuột hoặc bấm node để soi 100% — bấm để hiện đậm tất cả dây'
                    : 'Đang hiện đậm tất cả dây nối — bấm để bật chế độ thoáng dây'
                }
              >
                <Eye className="h-3.5 w-3.5" />
                <span>{calmEdges ? 'Thoáng dây' : 'Hiện đủ dây'}</span>
                <span
                  className={`h-1.5 w-1.5 rounded-full ${
                    calmEdges ? 'bg-emerald-500' : 'bg-[var(--text-muted)]/40'
                  }`}
                />
              </button>

              {/* Path Tracer Toggle (Full Upstream + Downstream BFS) */}
              <button
                type="button"
                onClick={() => setPathTracerEnabled((v) => !v)}
                className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-[11px] font-semibold transition-all ${
                  pathTracerEnabled
                    ? 'bg-violet-500/18 text-violet-700 shadow-xs dark:text-violet-300'
                    : 'bg-[var(--bg-canvas)]/65 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                }`}
                title="Bật để dò toàn bộ chuỗi phụ thuộc Upstream → Downstream xuyên suốt các tầng"
              >
                <Route className="h-3.5 w-3.5" />
                <span>Dò chuỗi</span>
                <span
                  className={`h-1.5 w-1.5 rounded-full ${
                    pathTracerEnabled ? 'bg-violet-500' : 'bg-[var(--text-muted)]/40'
                  }`}
                />
              </button>

              {/* Zoom segmented control */}
              <div className="inline-flex items-center gap-0.5 rounded-lg bg-[var(--bg-canvas)]/65 p-0.5">
                {zoomButtons.map((zb) => {
                  const active = zoomMode === zb.id;
                  return (
                    <button
                      key={zb.id}
                      type="button"
                      onClick={() => setZoomMode(zb.id)}
                      className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 font-mono text-[10.5px] font-semibold transition-all tabular-nums ${
                        active
                          ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs'
                          : 'text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                      }`}
                    >
                      {zb.id === 'fit' && <Maximize2 className="h-2.5 w-2.5" />}
                      {zb.label}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>

          {/* Interactive Pan/Zoom SVG 6-Swimlane Canvas */}
          {layout.lanes.length === 0 ? (
            <div className="flex min-h-[300px] flex-col items-center justify-center gap-2.5 rounded-2xl bg-[var(--bg-canvas)]/70 p-8 text-center">
              <div className="flex h-10 w-10 items-center justify-center rounded-2xl bg-[var(--bg-surface)] text-[var(--text-muted)] shadow-xs">
                <Filter className="h-4.5 w-4.5" />
              </div>
              <div className="text-xs font-semibold text-[var(--text-primary)]">
                Không có node nào khớp bộ lọc hiện tại
              </div>
              <p className="max-w-sm text-[11px] text-[var(--text-muted)]">
                {filterMode === 'circular'
                  ? 'Tuyệt vời! PR này không phát hiện vòng lặp phụ thuộc (Circular Dependency).'
                  : filterMode === 'blast-radius'
                    ? 'PR này chưa ghi nhận caller ngoài PR bị ảnh hưởng trực tiếp.'
                    : filterMode === 'cross-feature'
                      ? 'Không phát hiện import chéo giữa các feature cluster độc lập.'
                      : 'Chuyển về chế độ Tất cả để xem toàn bộ kiến trúc PR.'}
              </p>
              {filterMode !== 'all' && (
                <button
                  type="button"
                  onClick={() => setFilterMode('all')}
                  className="mt-1 rounded-xl bg-[var(--bg-surface)] px-3 py-1.5 text-[11px] font-semibold text-[var(--text-primary)] shadow-xs transition-colors hover:bg-[var(--bg-surface-2)]"
                >
                  Xem tất cả ({stats?.totalNodes ?? 0} node)
                </button>
              )}
            </div>
          ) : (
            <div className="relative">
            <div
              ref={scrollContainerRef}
              onMouseDown={handleCanvasMouseDown}
              onClick={(e) => {
                if (panStateRef.current.moved) {
                  panStateRef.current.moved = false;
                  return;
                }
                const target = e.target as HTMLElement | SVGElement;
                if (!target.closest('[data-graph-node="true"]')) {
                  setSelectedNodeId(null);
                }
              }}
              className={`relative max-h-[72vh] min-h-[min(460px,54vh)] w-full overflow-auto rounded-2xl bg-[var(--bg-canvas)]/75 select-none ${
                isPanning ? 'cursor-grabbing' : 'cursor-grab'
              }`}
            >
              <div
                className="relative"
                style={{
                  width: `${Math.max(scaledW, viewportWidth - 2)}px`,
                  height: `${Math.max(scaledH, 410)}px`,
                  display: 'flex',
                  justifyContent: scaledW < viewportWidth - 2 ? 'center' : 'flex-start',
                  alignItems: 'flex-start'
                }}
              >
                <svg
                  ref={archSvgRef}
                  width={scaledW}
                  height={scaledH}
                  viewBox={`0 0 ${layout.totalWidth} ${layout.totalHeight}`}
                  className="block shrink-0 text-[var(--text-primary)]"
                  style={{
                    contain: 'layout style paint'
                  }}
                  role="img"
                  aria-label="Sơ đồ Kiến trúc và Blast Radius 6 swimlane"
                >
                  <defs>
                    {/* Precision engineering dot grid */}
                    <pattern
                      id="prism-arch-dots"
                      width="20"
                      height="20"
                      patternUnits="userSpaceOnUse"
                    >
                      <circle cx="2" cy="2" r="1" fill="currentColor" fillOpacity="0.065" />
                    </pattern>

                    {/* Arrowhead markers */}
                    <marker
                      id="arrow-import"
                      viewBox="0 0 10 10"
                      refX="8.5"
                      refY="5"
                      markerWidth="6.5"
                      markerHeight="6.5"
                      orient="auto-start-reverse"
                    >
                      <path
                        d="M 1 1.5 L 9 5 L 1 8.5 z"
                        fill={isLight ? '#64748b' : 'currentColor'}
                        fillOpacity={isLight ? '0.28' : '0.45'}
                      />
                    </marker>

                    <marker
                      id="arrow-import-active"
                      viewBox="0 0 10 10"
                      refX="8.5"
                      refY="5"
                      markerWidth="7"
                      markerHeight="7"
                      orient="auto-start-reverse"
                    >
                      <path d="M 1 1.5 L 9 5 L 1 8.5 z" fill="#8b5cf6" />
                    </marker>

                    <marker
                      id="arrow-circular"
                      viewBox="0 0 10 10"
                      refX="8.5"
                      refY="5"
                      markerWidth="7"
                      markerHeight="7"
                      orient="auto-start-reverse"
                    >
                      <path d="M 1 1.2 L 9 5 L 1 8.8 z" fill="#fb7185" />
                    </marker>

                    <marker
                      id="arrow-blast"
                      viewBox="0 0 10 10"
                      refX="8.5"
                      refY="5"
                      markerWidth="7"
                      markerHeight="7"
                      orient="auto-start-reverse"
                    >
                      <path d="M 1 1.5 L 9 5 L 1 8.5 z" fill="#f59e0b" />
                    </marker>

                    <marker
                      id="arrow-blast-broken"
                      viewBox="0 0 10 10"
                      refX="8.5"
                      refY="5"
                      markerWidth="7.5"
                      markerHeight="7.5"
                      orient="auto-start-reverse"
                    >
                      <path d="M 1 1.2 L 9 5 L 1 8.8 z" fill="#f43f5e" />
                    </marker>

                    <marker
                      id="arrow-cross"
                      viewBox="0 0 10 10"
                      refX="8.5"
                      refY="5"
                      markerWidth="6.5"
                      markerHeight="6.5"
                      orient="auto-start-reverse"
                    >
                      <path d="M 1 1.5 L 9 5 L 1 8.5 z" fill="#c084fc" />
                    </marker>

                    <marker
                      id="arrow-contract-bridge"
                      viewBox="0 0 10 10"
                      refX="8.5"
                      refY="5"
                      markerWidth="7"
                      markerHeight="7"
                      orient="auto-start-reverse"
                    >
                      <path d="M 1 1.4 L 9 5 L 1 8.6 z" fill="#06b6d4" />
                    </marker>

                    <marker
                      id="arrow-contract-drift"
                      viewBox="0 0 10 10"
                      refX="8.5"
                      refY="5"
                      markerWidth="7.5"
                      markerHeight="7.5"
                      orient="auto-start-reverse"
                    >
                      <path d="M 1 1.2 L 9 5 L 1 8.8 z" fill="#f43f5e" />
                    </marker>
                  </defs>

                  {/* Canvas dot grid background */}
                  <rect
                    x="0"
                    y="0"
                    width={layout.totalWidth}
                    height={layout.totalHeight}
                    fill="url(#prism-arch-dots)"
                  />

                  {/* Layer 1: Swimlane Tonal Columns & Headers */}
                  {layout.lanes.map((lane) => {
                    const showDangerPulse = lane.meta.isExternal && hasExternalImpacts;
                    return (
                      <g key={lane.meta.id}>
                        <rect
                          x={lane.x}
                          y={lane.y}
                          width={lane.width}
                          height={lane.height}
                          rx="16"
                          fill={lane.meta.columnTintHex}
                        />
                        <rect
                          x={lane.x}
                          y={lane.y}
                          width={lane.width}
                          height={LANE_HEADER_H}
                          rx="14"
                          fill={lane.meta.headerBgHex}
                        />
                        {showDangerPulse ? (
                          <g>
                            <circle
                              cx={lane.x + 18}
                              cy={lane.y + LANE_HEADER_H / 2}
                              r="7.5"
                              fill="#f43f5e"
                              opacity="0.22"
                            />
                            <circle
                              cx={lane.x + 18}
                              cy={lane.y + LANE_HEADER_H / 2}
                              r="4"
                              fill="#f43f5e"
                            />
                          </g>
                        ) : (
                          <circle
                            cx={lane.x + 18}
                            cy={lane.y + LANE_HEADER_H / 2}
                            r="4"
                            fill={lane.meta.accentHex}
                          />
                        )}
                        <text
                          x={lane.x + 30}
                          y={lane.y + LANE_HEADER_H / 2 + 4}
                          fontSize="11.5"
                          fontWeight="600"
                          fill="var(--text-primary)"
                        >
                          {lane.meta.title}
                        </text>
                        <rect
                          x={lane.x + lane.width - 36}
                          y={lane.y + LANE_HEADER_H / 2 - 10}
                          width="24"
                          height="20"
                          rx="10"
                          fill="var(--bg-surface)"
                          fillOpacity="0.72"
                        />
                        <text
                          x={lane.x + lane.width - 24}
                          y={lane.y + LANE_HEADER_H / 2 + 3.5}
                          textAnchor="middle"
                          fontSize="10"
                          fontWeight="700"
                          fontFamily="JetBrains Mono, ui-monospace, monospace"
                          fill={getLaneTextColor(lane.meta.id, svgPalette)}
                        >
                          {lane.nodes.length}
                        </text>
                      </g>
                    );
                  })}

                  {/* Layer 2: Cubic Bézier Dependency & Blast Radius Edges */}
                  <g>
                    {layout.routedEdges.map(({ edge, path, isBrokenBlast }, edgeIdx) => {
                      const isFocused = focusedEdgeIds ? focusedEdgeIds.has(edge.id) : false;
                      const touchesSearchMatch = searchMatchedNodeIds
                        ? searchMatchedNodeIds.has(edge.source) ||
                          searchMatchedNodeIds.has(edge.target)
                        : false;
                      const isDimmed = focusedEdgeIds
                        ? !isFocused
                        : Boolean(searchMatchedNodeIds) && !touchesSearchMatch;

                      const isFilteredHighlight =
                        (filterMode === 'cross-feature' && edge.kind === 'cross-feature') ||
                        (filterMode === 'blast-radius' && edge.kind === 'blast-radius') ||
                        (filterMode === 'circular' && edge.kind === 'circular');
                      const isIdleCalm =
                        calmEdges &&
                        !focusedEdgeIds &&
                        !searchMatchedNodeIds &&
                        !isFilteredHighlight;

                      let stroke = 'currentColor';
                      let strokeWidth = 1.45;
                      let strokeOpacity = 0.22;
                      let dashArray: string | undefined;
                      let markerEnd = 'url(#arrow-import)';
                      let markerStart: string | undefined;
                      let showHalo = false;

                      if (edge.isApiContractBridge) {
                        stroke = edge.contractDrift ? '#f43f5e' : '#06b6d4';
                        strokeWidth = isFocused ? 2.6 : edge.contractDrift ? 2.2 : 1.85;
                        strokeOpacity = isDimmed
                          ? isLight
                            ? 0.08
                            : 0.12
                          : isFocused
                            ? 0.98
                            : edge.contractDrift
                              ? 0.96
                              : isIdleCalm
                                ? isLight
                                  ? 0.24
                                  : 0.26
                                : 0.92;
                        dashArray = '6 3';
                        markerEnd = edge.contractDrift
                          ? 'url(#arrow-contract-drift)'
                          : 'url(#arrow-contract-bridge)';
                        showHalo = Boolean(edge.contractDrift) && !isDimmed;
                      } else if (edge.kind === 'circular') {
                        stroke = '#fb7185';
                        strokeWidth = isFocused ? 2.7 : 2.2;
                        strokeOpacity = isDimmed ? 0.12 : 0.96;
                        dashArray = '8 4';
                        markerEnd = 'url(#arrow-circular)';
                        if (edge.bidirectional) {
                          markerStart = 'url(#arrow-circular)';
                        }
                        showHalo = !isDimmed;
                      } else if (edge.kind === 'blast-radius') {
                        stroke = isBrokenBlast ? '#f43f5e' : '#f59e0b';
                        strokeWidth = isFocused ? 2.5 : isBrokenBlast ? 2.15 : isIdleCalm ? 1.55 : 1.9;
                        strokeOpacity = isDimmed
                          ? isLight
                            ? 0.08
                            : 0.1
                          : isFocused
                            ? 0.98
                            : isBrokenBlast
                              ? 0.96
                              : isIdleCalm
                                ? isLight
                                  ? 0.22
                                  : 0.24
                                : 0.92;
                        dashArray = '5 4';
                        markerEnd = isBrokenBlast
                          ? 'url(#arrow-blast-broken)'
                          : 'url(#arrow-blast)';
                        showHalo = isBrokenBlast && !isDimmed;
                      } else if (edge.kind === 'cross-feature') {
                        stroke = '#c084fc';
                        strokeWidth = isFocused ? 2.3 : isIdleCalm ? 1.45 : 1.8;
                        strokeOpacity = isDimmed
                          ? 0.08
                          : isFocused
                            ? 0.94
                            : isIdleCalm
                              ? isLight
                                ? 0.2
                                : 0.22
                              : isLight
                                ? 0.78
                                : 0.86;
                        dashArray = '3 3';
                        markerEnd = 'url(#arrow-cross)';
                      } else {
                        stroke = isFocused ? '#8b5cf6' : isLight ? '#64748b' : 'currentColor';
                        strokeWidth = isFocused ? 2.15 : 1.35;
                        strokeOpacity = isFocused
                          ? 0.94
                          : isDimmed
                            ? isLight
                              ? 0.05
                              : 0.06
                            : isIdleCalm
                              ? isLight
                                ? 0.24
                                : 0.15
                              : isLight
                                ? 0.28
                                : 0.24;
                        markerEnd = isFocused
                          ? 'url(#arrow-import-active)'
                          : 'url(#arrow-import)';
                      }

                      const isDirectEdgeHover = hoveredEdgeId === edge.id;
                      const showFlowMotion =
                        (isFocused || isDirectEdgeHover) && !isDimmed;
                      const shouldShowHalo = showHalo || showFlowMotion;
                      const activeDashArray = showFlowMotion
                        ? (dashArray ?? '7 5')
                        : dashArray;
                      const animatePulseDot =
                        showFlowMotion && (focusedEdgeIds?.size ?? 1) <= 28;
                      const pulseBegin = `${((edgeIdx % 6) * 0.18).toFixed(2)}s`;

                      return (
                        <g
                          key={edge.id}
                          style={{ cursor: isPanning ? 'grabbing' : 'pointer' }}
                          onMouseEnter={() => {
                            if (!isPanning) setHoveredEdgeId(edge.id);
                          }}
                          onMouseLeave={() =>
                            setHoveredEdgeId((cur) => (cur === edge.id ? null : cur))
                          }
                          onClick={(e) => {
                            if (panStateRef.current.moved) return;
                            e.stopPropagation();
                            setSelectedNodeId(edge.target);
                          }}
                        >
                          {/* Subtle hover target (does not block canvas drag-to-pan) */}
                          <path
                            d={path}
                            fill="none"
                            stroke="transparent"
                            strokeWidth={7}
                            pointerEvents="stroke"
                          />
                          {shouldShowHalo && (
                            <path
                              d={path}
                              fill="none"
                              stroke={stroke}
                              strokeWidth={strokeWidth + (isDirectEdgeHover ? 6 : 4.8)}
                              strokeOpacity={isDirectEdgeHover ? 0.28 : 0.18}
                              strokeLinecap="round"
                              pointerEvents="none"
                              className="prism-graph-edge prism-graph-halo-pulse"
                            />
                          )}
                          <path
                            d={path}
                            fill="none"
                            stroke={stroke}
                            strokeWidth={isDirectEdgeHover ? strokeWidth + 0.65 : strokeWidth}
                            strokeOpacity={strokeOpacity}
                            strokeDasharray={activeDashArray}
                            strokeLinecap="round"
                            markerEnd={markerEnd}
                            markerStart={markerStart}
                            pointerEvents="none"
                            className={`prism-graph-edge ${showFlowMotion ? 'prism-graph-edge-flow' : ''}`}
                          />
                          {animatePulseDot && (
                            <g pointerEvents="none">
                              <circle r="6" fill={stroke} fillOpacity="0.24">
                                <animateMotion
                                  dur={isDirectEdgeHover ? '1.1s' : '1.45s'}
                                  begin={pulseBegin}
                                  repeatCount="indefinite"
                                  path={path}
                                />
                              </circle>
                              <circle r="2.8" fill={stroke}>
                                <animateMotion
                                  dur={isDirectEdgeHover ? '1.1s' : '1.45s'}
                                  begin={pulseBegin}
                                  repeatCount="indefinite"
                                  path={path}
                                />
                              </circle>
                            </g>
                          )}
                        </g>
                      );
                    })}
                  </g>

                  {/* Layer 3: Interactive Node Cards */}
                  <g>
                    {layout.lanes.flatMap((lane) =>
                      lane.nodes.map(({ node, x, y }) => {
                        const isHovered = hoveredNodeId === node.id;
                        const isSelected = selectedNodeId === node.id;
                        const isSearchMatch = Boolean(searchMatchedNodeIds?.has(node.id));
                        const isActive = isHovered || isSelected || isSearchMatch;
                        const isDimmed = focusedNodeIds
                          ? !focusedNodeIds.has(node.id) && !isSearchMatch
                          : Boolean(searchMatchedNodeIds) && !isSearchMatch;
                        const riskHex = RISK_HEX[node.riskTier];
                        const badges = nodeBadgesById.get(node.id) ?? [];

                        const cardStroke = isSelected
                          ? '#8b5cf6'
                          : isSearchMatch
                            ? '#22d3ee'
                            : isHovered
                              ? riskHex
                              : node.compilerErrorCount > 0 || node.hasCircular
                                ? '#f43f5e'
                                : node.isExternal
                                  ? '#fb7185'
                                  : 'currentColor';
                        const cardStrokeOpacity = isSelected
                          ? 0.94
                          : isSearchMatch
                            ? 0.92
                            : isHovered
                              ? 0.78
                              : node.compilerErrorCount > 0 || node.hasCircular
                                ? 0.45
                                : node.isExternal
                                  ? 0.34
                                  : isLight
                                    ? 0.14
                                    : 0.09;
                        const cardStrokeWidth =
                          isSelected || isSearchMatch ? 2.1 : isHovered ? 1.6 : 1;

                        return (
                          <g
                            key={node.id}
                            data-graph-node="true"
                            data-active={isHovered || isSelected ? 'true' : undefined}
                            role="button"
                            tabIndex={0}
                            aria-label={`${node.label}, ${node.filePath}, rủi ro ${node.riskScore}`}
                            transform={`translate(${x}, ${y})`}
                            opacity={isDimmed ? 0.16 : 1}
                            className="prism-graph-node"
                            style={{ cursor: 'pointer', outline: 'none' }}
                            onMouseEnter={() => {
                              setHoveredEdgeId(null);
                              setHoveredNodeId(node.id);
                            }}
                            onMouseLeave={() =>
                              setHoveredNodeId((cur) => (cur === node.id ? null : cur))
                            }
                            onFocus={() => setHoveredNodeId(node.id)}
                            onBlur={() =>
                              setHoveredNodeId((cur) => (cur === node.id ? null : cur))
                            }
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' || e.key === ' ') {
                                e.preventDefault();
                                e.stopPropagation();
                                if (selectedNodeId === node.id && e.key === 'Enter') {
                                  handleNodeDoubleClick(node);
                                } else {
                                  setSelectedNodeId(node.id);
                                }
                              }
                            }}
                            onClick={(e) => {
                              e.stopPropagation();
                              setSelectedNodeId(node.id);
                            }}
                            onDoubleClick={(e) => {
                              e.stopPropagation();
                              handleNodeDoubleClick(node);
                            }}
                          >
                            {/* Immovable hit anchor so upward hover lift never oscillates on bottom edge */}
                            <rect
                              x="0"
                              y="0"
                              width={NODE_W}
                              height={NODE_H}
                              rx="12"
                              fill="transparent"
                            />
                            <g className="prism-graph-node-inner">
                            {isActive && (
                              <rect
                                x="0"
                                y="4"
                                width={NODE_W}
                                height={NODE_H}
                                rx="12"
                                fill="#000000"
                                fillOpacity={isHovered ? '0.24' : '0.16'}
                                pointerEvents="none"
                              />
                            )}

                            <rect
                              x="0"
                              y="0"
                              width={NODE_W}
                              height={NODE_H}
                              rx="12"
                              fill="var(--bg-surface)"
                              stroke={cardStroke}
                              strokeOpacity={cardStrokeOpacity}
                              strokeWidth={cardStrokeWidth}
                              className="prism-graph-node-card"
                            />

                            {/* Cyan search match wash */}
                            {isSearchMatch && (
                              <rect
                                x="0"
                                y="0"
                                width={NODE_W}
                                height={NODE_H}
                                rx="12"
                                fill="#22d3ee"
                                fillOpacity="0.09"
                                pointerEvents="none"
                              />
                            )}

                            {/* Subtle rose tonal wash for external / compiler-broken nodes */}
                            {(node.isExternal || node.compilerErrorCount > 0) && (
                              <rect
                                x="0"
                                y="0"
                                width={NODE_W}
                                height={NODE_H}
                                rx="12"
                                fill="#f43f5e"
                                fillOpacity={node.compilerErrorCount > 0 ? 0.08 : 0.05}
                                pointerEvents="none"
                              />
                            )}

                            {/* Left risk accent bar */}
                            <rect
                              x="4"
                              y="10"
                              width="3.5"
                              height={NODE_H - 20}
                              rx="2"
                              fill={isSearchMatch ? '#22d3ee' : riskHex}
                            />

                            <text
                              x="15"
                              y="23"
                              fontSize="11.5"
                              fontWeight="600"
                              fill="var(--text-primary)"
                            >
                              {truncateText(node.label, 22)}
                            </text>

                            <rect
                              x={NODE_W - 36}
                              y="10"
                              width="27"
                              height="16"
                              rx="6"
                              fill={riskHex}
                              fillOpacity="0.16"
                            />
                            <text
                              x={NODE_W - 22.5}
                              y="21.2"
                              textAnchor="middle"
                              fontSize="9.5"
                              fontWeight="700"
                              fontFamily="JetBrains Mono, ui-monospace, monospace"
                              fill={getRiskTextColor(node.riskTier, svgPalette)}
                            >
                              {node.riskScore}
                            </text>

                            <text
                              x="15"
                              y="39"
                              fontSize="10"
                              fontWeight={isLight ? '500' : '400'}
                              fontFamily="JetBrains Mono, ui-monospace, monospace"
                              fill={isLight ? 'var(--text-secondary)' : 'var(--text-muted)'}
                            >
                              {truncateText(node.sublabel || fileBasename(node.filePath), 29)}
                            </text>

                            {(() => {
                              let cursorX = 15;
                              return badges.map((badge, bi) => {
                                const bx = cursorX;
                                cursorX += badge.width + 5;
                                return (
                                  <g key={`${node.id}-b-${bi}`}>
                                    <rect
                                      x={bx}
                                      y="49"
                                      width={badge.width}
                                      height="17"
                                      rx="8.5"
                                      fill={badge.bg}
                                    />
                                    <text
                                      x={bx + badge.width / 2}
                                      y="60.5"
                                      textAnchor="middle"
                                      fontSize="9"
                                      fontWeight="700"
                                      fontFamily="JetBrains Mono, ui-monospace, monospace"
                                      fill={badge.fg}
                                    >
                                      {badge.text}
                                    </text>
                                  </g>
                                );
                              });
                            })()}
                            </g>
                          </g>
                        );
                      })
                    )}
                  </g>

                  {/* Layer 4: Floating Edge Pills (Memoized — Circular, Deduplicated Gutter TS Error Pills, Blast Labels) */}
                  <g pointerEvents="none">
                    {renderedEdgePills.map((p) => (
                      <g
                        key={p.key}
                        opacity={p.isDimmed ? (focusedEdgeIds ? 0 : 0.14) : 1}
                        className="prism-graph-pill"
                      >
                        <rect
                          x={p.labelX - p.pillW / 2}
                          y={p.labelY - p.pillH / 2}
                          width={p.pillW}
                          height={p.pillH}
                          rx="9"
                          fill="var(--bg-surface)"
                        />
                        <rect
                          x={p.labelX - p.pillW / 2}
                          y={p.labelY - p.pillH / 2}
                          width={p.pillW}
                          height={p.pillH}
                          rx="9"
                          fill={p.bgFill}
                          fillOpacity={p.solidFill ? 0.92 : isLight ? 0.16 : 0.2}
                        />
                        <text
                          x={p.labelX}
                          y={p.labelY + 3.2}
                          textAnchor="middle"
                          fontSize="9.2"
                          fontWeight="700"
                          fontFamily="JetBrains Mono, ui-monospace, monospace"
                          fill={p.fgFill}
                        >
                          {p.text}
                        </text>
                      </g>
                    ))}
                  </g>
                </svg>
              </div>
            </div>

            {/* Animated Floating Hover HUD Card (replaces raw native SVG tooltip) */}
            <AnimatePresence>
              {hoveredHudInfo && (
                <motion.div
                  key={
                    hoveredHudInfo.kind === 'node'
                      ? `hud-node-${hoveredHudInfo.node.id}`
                      : `hud-edge-${hoveredHudInfo.edge.id}`
                  }
                  initial={{ opacity: 0, y: 6, scale: 0.97 }}
                  animate={{ opacity: 1, y: 0, scale: 1 }}
                  exit={{ opacity: 0, y: 4, scale: 0.98 }}
                  transition={{ duration: 0.16, ease: EASE_OUT_EXPO }}
                  className="prism-modal pointer-events-none absolute bottom-3 left-3 z-30 max-w-[340px] rounded-xl px-3 py-2.5 shadow-xl"
                >
                  {hoveredHudInfo.kind === 'node' ? (
                    <div className="flex flex-col gap-1">
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate text-xs font-semibold text-[var(--text-primary)]">
                          {hoveredHudInfo.node.label}
                        </span>
                        <span
                          className="shrink-0 rounded-md px-1.5 py-0.5 font-mono text-[10px] font-bold tabular-nums"
                          style={{
                            backgroundColor: `${RISK_HEX[hoveredHudInfo.node.riskTier]}24`,
                            color: getRiskTextColor(hoveredHudInfo.node.riskTier, svgPalette)
                          }}
                        >
                          Risk {hoveredHudInfo.node.riskScore}/100
                        </span>
                      </div>
                      <span className="truncate font-mono text-[10px] text-[var(--text-muted)]">
                        {hoveredHudInfo.node.filePath}
                        {hoveredHudInfo.node.line ? `:${hoveredHudInfo.node.line}` : ''}
                      </span>
                      <div className="mt-0.5 flex flex-wrap items-center gap-2 text-[10.5px] text-[var(--text-secondary)]">
                        <span>{hoveredHudInfo.node.findingCount} phát hiện</span>
                        <span>·</span>
                        <span>
                          {hoveredHudInfo.inCount} đầu vào · {hoveredHudInfo.outCount} đầu ra
                        </span>
                        {hoveredHudInfo.node.isExternal && (
                          <>
                            <span>·</span>
                            <span className="font-semibold text-amber-700 dark:text-amber-300">
                              Ngoài PR (Blast)
                            </span>
                          </>
                        )}
                      </div>
                    </div>
                  ) : (
                    <div className="flex flex-col gap-1">
                      <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
                        <span className="truncate">
                          {hoveredHudInfo.src?.label ?? hoveredHudInfo.edge.source}
                        </span>
                        <ArrowRight className="h-3 w-3 shrink-0 text-violet-500" />
                        <span className="truncate">
                          {hoveredHudInfo.tgt?.label ?? hoveredHudInfo.edge.target}
                        </span>
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5 text-[10.5px] text-[var(--text-secondary)]">
                        <span className="rounded-md bg-violet-500/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-violet-700 dark:text-violet-300">
                          {hoveredHudInfo.edge.isApiContractBridge
                            ? hoveredHudInfo.edge.contractDrift
                              ? 'Lệch hợp đồng FE↔BE'
                              : 'Cầu nối API FE↔BE'
                            : hoveredHudInfo.edge.kind === 'blast-radius'
                              ? 'Blast Radius ngoài PR'
                              : hoveredHudInfo.edge.kind === 'circular'
                                ? 'Phụ thuộc vòng tròn'
                                : hoveredHudInfo.edge.kind === 'cross-feature'
                                  ? 'Cross-Feature Import'
                                  : 'Import phụ thuộc'}
                        </span>
                        {hoveredHudInfo.edge.label && (
                          <span className="truncate font-mono text-[10px] text-[var(--text-muted)]">
                            {hoveredHudInfo.edge.label}
                          </span>
                        )}
                      </div>
                    </div>
                  )}
                </motion.div>
              )}
            </AnimatePresence>
            </div>
          )}

          {/* Sleek Compact Footer Bar: Summary Chips + Edge Legend (+ Interactive Hint when idle) */}
          <div className="flex flex-col gap-1.5 rounded-xl bg-[var(--bg-surface)]/75 px-3 py-1.5 text-[11px]">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="inline-flex items-center gap-1.5 rounded-full bg-[var(--bg-surface-2)] px-2.5 py-0.5 font-mono text-[10.5px] font-semibold text-[var(--text-primary)] tabular-nums">
                  <Network className="h-3 w-3 text-violet-600 dark:text-violet-300" />
                  {stats?.prNodeCount ?? 0} PR node
                </span>
                {blastCount > 0 && (
                  <span className="inline-flex items-center gap-1.5 rounded-full bg-rose-500/14 px-2.5 py-0.5 font-mono text-[10.5px] font-semibold text-rose-700 tabular-nums dark:text-rose-300">
                    <Radio className="h-3 w-3 animate-pulse" />
                    {blastCount} ngoài PR
                  </span>
                )}
                {omittedExternalNodes > 0 && (
                  <span className="rounded-full bg-amber-500/12 px-2 py-0.5 font-mono text-[10px] font-medium text-amber-800 tabular-nums dark:text-amber-300">
                    +{omittedExternalNodes} ngoài PR thu gọn
                  </span>
                )}
                {circularCount > 0 && (
                  <span className="inline-flex items-center gap-1 rounded-full bg-rose-500/14 px-2 py-0.5 font-mono text-[10.5px] font-semibold text-rose-700 tabular-nums dark:text-rose-300">
                    <RefreshCw className="h-2.5 w-2.5" />
                    {circularCount} vòng lặp
                  </span>
                )}
                {pathTracerEnabled && focusNodeId && (
                  <span className="inline-flex items-center gap-1 rounded-full bg-violet-500/16 px-2.5 py-0.5 font-mono text-[10px] font-semibold text-violet-700 tabular-nums dark:text-violet-300">
                    <Route className="h-2.5 w-2.5" />
                    Chuỗi BFS: {tracedUpstreamCount} đầu vào · {tracedDownstreamCount} đầu ra
                  </span>
                )}
                {(stats?.omittedPrUnits ?? 0) > 0 && (
                  <span className="rounded-full bg-[var(--bg-elevated)] px-2 py-0.5 font-mono text-[10px] text-[var(--text-muted)] tabular-nums">
                    +{stats?.omittedPrUnits} unit nhỏ được thu gọn
                  </span>
                )}
                {loading && (
                  <span className="inline-flex items-center gap-1 text-[10.5px] text-[var(--text-muted)]">
                    <Loader2 className="h-3 w-3 animate-spin" />
                    Đang đồng bộ Archify Pro...
                  </span>
                )}
              </div>

              {/* Compact SVG edge color legend */}
              <div className="flex flex-wrap items-center gap-3 text-[10.5px] text-[var(--text-secondary)]">
                <span className="inline-flex items-center gap-1.5">
                  <svg width="18" height="8" aria-hidden="true">
                    <line
                      x1="1"
                      y1="4"
                      x2="17"
                      y2="4"
                      stroke={isLight ? '#64748b' : 'currentColor'}
                      strokeOpacity={isLight ? '0.42' : '0.45'}
                      strokeWidth="1.6"
                    />
                  </svg>
                  <span>Import ({stats?.importEdgeCount ?? 0})</span>
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <svg width="18" height="8" aria-hidden="true">
                    <line x1="1" y1="4" x2="17" y2="4" stroke="#fb7185" strokeWidth="2.2" />
                  </svg>
                  <span className="text-rose-700 dark:text-rose-300">Circular</span>
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <svg width="18" height="8" aria-hidden="true">
                    <line
                      x1="1"
                      y1="4"
                      x2="17"
                      y2="4"
                      stroke="#f59e0b"
                      strokeWidth="2"
                      strokeDasharray="4 3"
                    />
                  </svg>
                  <span className="text-amber-700 dark:text-amber-300">Blast Radius</span>
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <svg width="18" height="8" aria-hidden="true">
                    <line
                      x1="1"
                      y1="4"
                      x2="17"
                      y2="4"
                      stroke="#c084fc"
                      strokeWidth="1.8"
                      strokeDasharray="3 3"
                    />
                  </svg>
                  <span className="text-violet-700 dark:text-violet-300">Import chéo</span>
                </span>
                {hasApiContractBridges && (
                  <span className="inline-flex items-center gap-1.5">
                    <svg width="18" height="8" aria-hidden="true">
                      <line
                        x1="1"
                        y1="4"
                        x2="17"
                        y2="4"
                        stroke="#06b6d4"
                        strokeWidth="2"
                        strokeDasharray="6 3"
                      />
                    </svg>
                    <span className="text-cyan-700 dark:text-cyan-300">API Bridge FE↔BE</span>
                  </span>
                )}
              </div>
            </div>

            {!selectedNodeDetails && (
              <div className="flex flex-wrap items-center justify-between gap-2 text-[10.5px] text-[var(--text-muted)]">
                <span className="inline-flex items-center gap-1.5">
                  <Layers className="h-3 w-3 shrink-0 text-violet-600 dark:text-violet-300" />
                  {pathTracerEnabled
                    ? 'Đang bật Dò chuỗi (BFS) · Hover hoặc Click bất kỳ node nào để soi toàn tuyến Upstream → Downstream'
                    : 'Hover node để soi phụ thuộc trực tiếp · Bật Dò chuỗi để lần toàn tuyến · Gõ tìm kiếm + Enter để chọn nhanh'}
                </span>
                <span className="inline-flex items-center gap-1 font-mono text-[10px]">
                  <GitBranch className="h-3 w-3" />
                  Kéo nền để di chuyển
                </span>
              </div>
            )}
          </div>

          {/* Selected Node Detail Bar (only when a node is selected) */}
          {selectedNodeDetails && (
            <div className="prism-card animate-fade-slide-up flex flex-col gap-3 rounded-2xl p-3.5">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span
                      className={`h-2.5 w-2.5 shrink-0 rounded-full ${RISK_META[selectedNodeDetails.node.riskTier].dotClass}`}
                    />
                    <span className="truncate text-xs font-semibold text-[var(--text-primary)]">
                      {selectedNodeDetails.node.label}
                    </span>
                    <span
                      className={`rounded-full px-2 py-0.5 font-mono text-[10px] font-bold tabular-nums ${RISK_META[selectedNodeDetails.node.riskTier].pillClass}`}
                    >
                      Risk {selectedNodeDetails.node.riskScore}
                    </span>
                    <span
                      className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${LANE_META[selectedNodeDetails.node.lane].pillClass}`}
                    >
                      {LANE_META[selectedNodeDetails.node.lane].shortTitle}
                    </span>
                    {isMonorepo &&
                      selectedNodeDetails.node.stackLayer &&
                      (() => {
                        const stackMeta = getStackLayerChipMeta(
                          selectedNodeDetails.node.stackLayer,
                          isLight
                        );
                        if (!stackMeta) return null;
                        return (
                          <span
                            className={`rounded-full px-2 py-0.5 font-mono text-[10px] font-semibold ${stackMeta.pillClass}`}
                          >
                            {stackMeta.label}
                          </span>
                        );
                      })()}
                    {selectedNodeDetails.node.isExternal && (
                      <span className="inline-flex items-center gap-1 rounded-full bg-rose-500/16 px-2 py-0.5 text-[10px] font-semibold text-rose-700 dark:text-rose-300">
                        <Radio className="h-2.5 w-2.5" />
                        Ngoài PR
                      </span>
                    )}
                    {selectedNodeDetails.node.hasCircular && (
                      <span className="inline-flex items-center gap-1 rounded-full bg-rose-500/16 px-2 py-0.5 text-[10px] font-semibold text-rose-700 dark:text-rose-300">
                        <RefreshCw className="h-2.5 w-2.5" />
                        Circular
                      </span>
                    )}
                    {selectedNodeDetails.node.compilerErrorCount > 0 && (
                      <span className="inline-flex items-center gap-1 rounded-full bg-rose-500/20 px-2 py-0.5 font-mono text-[10px] font-bold text-rose-700 tabular-nums dark:text-rose-300">
                        <AlertTriangle className="h-2.5 w-2.5" />
                        {selectedNodeDetails.node.compilerErrorCount} TS Error
                      </span>
                    )}
                    {selectedNodeDetails.node.findingCount > 0 && (
                      <span className="rounded-full bg-amber-500/16 px-2 py-0.5 font-mono text-[10px] font-bold text-amber-700 tabular-nums dark:text-amber-300">
                        {selectedNodeDetails.node.findingCount} lỗi
                        {selectedNodeDetails.node.criticalCount > 0
                          ? ` (${selectedNodeDetails.node.criticalCount} critical)`
                          : ''}
                      </span>
                    )}
                  </div>

                  <div className="mt-1 flex flex-wrap items-center gap-2 font-mono text-[11px] text-[var(--text-muted)]">
                    <FileCode2 className="h-3.5 w-3.5 shrink-0 text-[var(--text-secondary)]" />
                    <span className="truncate select-text">
                      {selectedNodeDetails.node.filePath}
                      {selectedNodeDetails.node.line ? `:${selectedNodeDetails.node.line}` : ''}
                    </span>
                    {selectedNodeDetails.node.sampleSymbol && (
                      <span className="rounded-md bg-[var(--bg-surface-2)] px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)]">
                        symbol: {selectedNodeDetails.node.sampleSymbol}
                      </span>
                    )}
                  </div>
                </div>

                {/* Direct CTA buttons */}
                <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                  {selectedNodeDetails.node.isExternal ? (
                    <>
                      {onPeekExternalFile && (
                        <button
                          type="button"
                          onClick={() =>
                            onPeekExternalFile(
                              selectedNodeDetails.node.filePath,
                              selectedNodeDetails.node.line ?? 1,
                              selectedNodeDetails.node.label,
                              selectedNodeDetails.node.sampleSymbol
                                ? `Blast Radius · ${selectedNodeDetails.node.sampleSymbol}`
                                : 'File ngoài PR bị ảnh hưởng'
                            )
                          }
                          className="inline-flex items-center gap-1.5 rounded-xl bg-rose-500/18 px-3 py-1.5 text-[11px] font-semibold text-rose-700 transition-colors hover:bg-rose-500/26 dark:text-rose-300"
                        >
                          <Eye className="h-3.5 w-3.5" />
                          <span>Xem code (Peek)</span>
                        </button>
                      )}
                      {onOpenInEditor && (
                        <button
                          type="button"
                          onClick={() =>
                            onOpenInEditor(
                              selectedNodeDetails.node.filePath,
                              selectedNodeDetails.node.line ?? 1
                            )
                          }
                          className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--bg-surface-2)] px-3 py-1.5 text-[11px] font-semibold text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)]"
                        >
                          <ExternalLink className="h-3.5 w-3.5 text-violet-600 dark:text-violet-300" />
                          <span>Mở trong {editorLabel || 'Editor'}</span>
                        </button>
                      )}
                    </>
                  ) : (
                    <>
                      <button
                        type="button"
                        onClick={() => {
                          if (selectedNodeDetails.node.unitId) {
                            onSelectUnit(selectedNodeDetails.node.unitId);
                          } else {
                            onJumpToFile(selectedNodeDetails.node.filePath);
                          }
                        }}
                        className="prism-btn-glow inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-[11px] font-semibold"
                      >
                        <Code2 className="h-3.5 w-3.5" />
                        <span>Mở trong Diff</span>
                      </button>
                      {onOpenInEditor && (
                        <button
                          type="button"
                          onClick={() =>
                            onOpenInEditor(
                              selectedNodeDetails.node.filePath,
                              selectedNodeDetails.node.line
                            )
                          }
                          className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--bg-surface-2)] px-3 py-1.5 text-[11px] font-semibold text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)]"
                        >
                          <ExternalLink className="h-3.5 w-3.5 text-violet-600 dark:text-violet-300" />
                          <span>Mở trong {editorLabel || 'Editor'}</span>
                        </button>
                      )}
                    </>
                  )}

                  <button
                    type="button"
                    onClick={() => setSelectedNodeId(null)}
                    aria-label="Đóng chi tiết node"
                    className="rounded-lg p-1.5 text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>

              {(selectedNodeDetails.incoming.length > 0 ||
                selectedNodeDetails.outgoing.length > 0) && (
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <div className="rounded-xl bg-[var(--bg-elevated)]/75 p-2.5">
                    <div className="mb-1.5 flex items-center gap-1.5 text-[10.5px] font-semibold text-[var(--text-secondary)]">
                      <ArrowDownLeft className="h-3 w-3 text-sky-600 dark:text-sky-400" />
                      <span>Đầu vào / Phụ thuộc từ ({selectedNodeDetails.incoming.length})</span>
                    </div>
                    {selectedNodeDetails.incoming.length === 0 ? (
                      <div className="text-[10.5px] text-[var(--text-muted)]">
                        Không có kết nối vào
                      </div>
                    ) : (
                      <div className="flex flex-wrap gap-1">
                        {selectedNodeDetails.incoming.slice(0, 6).map(({ edge, peer }) => (
                          <button
                            key={`in-${edge.id}-${peer.id}`}
                            type="button"
                            onClick={() => {
                              if (!visibleNodes.some((n) => n.id === peer.id)) {
                                setFilterMode('all');
                              }
                              setSelectedNodeId(peer.id);
                            }}
                            className="inline-flex items-center gap-1 rounded-lg bg-[var(--bg-surface)] px-2 py-0.5 font-mono text-[10px] font-medium text-[var(--text-primary)] shadow-xs transition-colors hover:bg-[var(--bg-hover)]"
                          >
                            <span
                              className={`h-1.5 w-1.5 rounded-full ${RISK_META[peer.riskTier].dotClass}`}
                            />
                            <span className="max-w-[140px] truncate">{peer.label}</span>
                            {edge.isApiContractBridge && (
                              <span
                                className={`rounded px-1 py-0 text-[9px] font-semibold ${
                                  edge.contractDrift
                                    ? 'bg-rose-500/18 text-rose-700 dark:text-rose-300'
                                    : 'bg-cyan-500/16 text-cyan-800 dark:text-cyan-300'
                                }`}
                              >
                                {edge.contractDrift ? 'Lệch FE↔BE' : 'API'}
                              </span>
                            )}
                            {edge.diagnosticCode && (
                              <span className="text-rose-600 dark:text-rose-400">
                                {edge.diagnosticCode}
                              </span>
                            )}
                          </button>
                        ))}
                        {selectedNodeDetails.incoming.length > 6 && (
                          <span className="px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                            +{selectedNodeDetails.incoming.length - 6}
                          </span>
                        )}
                      </div>
                    )}
                  </div>

                  <div className="rounded-xl bg-[var(--bg-elevated)]/75 p-2.5">
                    <div className="mb-1.5 flex items-center gap-1.5 text-[10.5px] font-semibold text-[var(--text-secondary)]">
                      <ArrowUpRight className="h-3 w-3 text-amber-600 dark:text-amber-400" />
                      <span>Đầu ra / Ảnh hưởng tới ({selectedNodeDetails.outgoing.length})</span>
                    </div>
                    {selectedNodeDetails.outgoing.length === 0 ? (
                      <div className="text-[10.5px] text-[var(--text-muted)]">
                        Không có kết nối ra
                      </div>
                    ) : (
                      <div className="flex flex-wrap gap-1">
                        {selectedNodeDetails.outgoing.slice(0, 6).map(({ edge, peer }) => (
                          <button
                            key={`out-${edge.id}-${peer.id}`}
                            type="button"
                            onClick={() => {
                              if (!visibleNodes.some((n) => n.id === peer.id)) {
                                setFilterMode('all');
                              }
                              setSelectedNodeId(peer.id);
                            }}
                            className="inline-flex items-center gap-1 rounded-lg bg-[var(--bg-surface)] px-2 py-0.5 font-mono text-[10px] font-medium text-[var(--text-primary)] shadow-xs transition-colors hover:bg-[var(--bg-hover)]"
                          >
                            <span
                              className={`h-1.5 w-1.5 rounded-full ${RISK_META[peer.riskTier].dotClass}`}
                            />
                            <span className="max-w-[140px] truncate">{peer.label}</span>
                            {edge.isApiContractBridge && (
                              <span
                                className={`rounded px-1 py-0 text-[9px] font-semibold ${
                                  edge.contractDrift
                                    ? 'bg-rose-500/18 text-rose-700 dark:text-rose-300'
                                    : 'bg-cyan-500/16 text-cyan-800 dark:text-cyan-300'
                                }`}
                              >
                                {edge.contractDrift ? 'Lệch FE↔BE' : 'API'}
                              </span>
                            )}
                            {edge.kind === 'circular' && (
                              <span className="text-rose-600 dark:text-rose-400">↻</span>
                            )}
                            {edge.diagnosticCode && (
                              <span className="text-rose-600 dark:text-rose-400">
                                {edge.diagnosticCode}
                              </span>
                            )}
                          </button>
                        ))}
                        {selectedNodeDetails.outgoing.length > 6 && (
                          <span className="px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                            +{selectedNodeDetails.outgoing.length - 6}
                          </span>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              )}
            </div>
          )}
        </>
    </div>
  );
};
