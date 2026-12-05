import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowDownLeft,
  ArrowUpRight,
  Check,
  Code2,
  Copy,
  ExternalLink,
  Eye,
  FileCode2,
  Filter,
  GitBranch,
  Layers,
  Loader2,
  Maximize2,
  Network,
  Radio,
  RefreshCw,
  X
} from 'lucide-react';
import type {
  AngularUnit,
  ArchitectureGraph,
  ArchitectureGraphEdge,
  ArchitectureGraphEdgeKind,
  ArchitectureGraphLane,
  ArchitectureGraphNode,
  ReviewRun,
  RiskTier
} from '@prism/shared';
import { fileBasename, inferUnitChapter, RISK_META } from '../utils/format';

export interface ArchitectureGraphViewProps {
  run: ReviewRun;
  graph: ArchitectureGraph | null;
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

// Layout geometry constants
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
    if (f.shadow) continue;
    const cur = findingsByUnit.get(f.unitId) ?? {
      total: 0,
      critical: 0,
      hasCircular: false,
      hasDrift: false
    };
    cur.total++;
    if (f.severity === 'critical') cur.critical++;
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
      const base = stripTsExt(fileBasename(norm));
      if (base && !stemToNodeId.has(base)) {
        stemToNodeId.set(base, nodeId);
      }
    }
  }

  // Extract directed PR-to-PR imports from newContent or diff lines
  const directedImports = new Map<string, { source: string; target: string; crossFeature: boolean }>();
  const IMPORT_RE = /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g;

  const resolveImportTarget = (fromFile: string, specifier: string): string | null => {
    if (!specifier) return null;
    if (specifier.startsWith('.')) {
      const dir = normalizePosixPath(fromFile).split('/').slice(0, -1).join('/');
      const joined = normalizePosixPath(dir ? `${dir}/${specifier}` : specifier);
      return (
        filePathToNodeId.get(joined) ??
        stemToNodeId.get(stripTsExt(joined)) ??
        stemToNodeId.get(stripTsExt(`${joined}/index`)) ??
        null
      );
    }
    // Alias imports like @app/..., @shared/...
    const cleaned = specifier
      .replace(/^@app\//, 'src/app/')
      .replace(/^@shared\//, 'src/app/shared/')
      .replace(/^@core\//, 'src/app/core/')
      .replace(/^@\//, 'src/');
    const norm = normalizePosixPath(cleaned);
    const direct =
      filePathToNodeId.get(norm) ??
      stemToNodeId.get(stripTsExt(norm)) ??
      stemToNodeId.get(stripTsExt(`${norm}/index`));
    if (direct) return direct;

    // Suffix match for monorepo/alias paths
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
      if (!/\.(tsx?|jsx?|mjs|cjs)$/i.test(file.path)) continue;
      const text =
        file.newContent ??
        file.hunks
          .flatMap((h) => h.lines.filter((l) => l.type !== 'del').map((l) => l.content))
          .join('\n');
      if (!text) continue;

      IMPORT_RE.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = IMPORT_RE.exec(text)) !== null) {
        const targetId = resolveImportTarget(file.path, match[1]);
        if (!targetId || targetId === sourceId) continue;
        const targetUnit = unitByNodeId.get(targetId);
        const crossFeature =
          Boolean(targetUnit) &&
          !isSharedCluster(unit.featureCluster) &&
          !isSharedCluster(targetUnit!.featureCluster) &&
          unit.featureCluster !== targetUnit!.featureCluster;

        const key = `${sourceId}->${targetId}`;
        const existing = directedImports.get(key);
        if (!existing || (crossFeature && !existing.crossFeature)) {
          directedImports.set(key, { source: sourceId, target: targetId, crossFeature });
        }
      }
    }
  }

  // Also link in-PR blast radius callers
  const edges: ArchitectureGraphEdge[] = [];
  const edgeIds = new Set<string>();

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
            directedImports.set(key, { source: callerNodeId, target: prNodeId, crossFeature });
          }
        }
        continue;
      }

      // External Blast Radius node
      const extNorm = normalizePosixPath(caller.filePath);
      const extId = `ext:${extNorm}`;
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
          riskTier: caller.compilerBroken ? 'critical' : 'high',
          riskScore: caller.compilerBroken ? 94 : 68,
          findingCount: 0,
          criticalCount: 0,
          fileCount: 1,
          isExternal: true,
          hasCircular: false,
          hasBlastRadius: true,
          hasCrossFeature: false,
          hasDrift: false,
          compilerErrorCount: caller.compilerBroken ? 1 : 0,
          sampleSymbol: caller.symbol
        };
        nodeMap.set(extId, extNode);
      } else if (caller.compilerBroken) {
        extNode.compilerErrorCount += 1;
        extNode.riskTier = 'critical';
        extNode.riskScore = Math.max(extNode.riskScore, 94);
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
          diagnosticCode: caller.compilerCode || (caller.compilerBroken ? 'TS-ERR' : undefined)
        });
      }
    }
  }

  // Convert directed PR imports into import / cross-feature / circular edges
  const handledCircularPairs = new Set<string>();
  for (const imp of directedImports.values()) {
    const reverseKey = `${imp.target}->${imp.source}`;
    const pairKey = [imp.source, imp.target].sort().join('<->');
    if (directedImports.has(reverseKey)) {
      if (handledCircularPairs.has(pairKey)) continue;
      handledCircularPairs.add(pairKey);
      const srcNode = nodeMap.get(imp.source);
      const tgtNode = nodeMap.get(imp.target);
      if (srcNode) srcNode.hasCircular = true;
      if (tgtNode) tgtNode.hasCircular = true;
      edges.push({
        id: `circ:${pairKey}`,
        source: imp.source,
        target: imp.target,
        kind: 'circular',
        label: 'Circular',
        bidirectional: true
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
  const externalImpactCount = nodes.filter((n) => n.isExternal).length;
  const importEdgeCount = edges.filter((e) => e.kind === 'import').length;
  const circularEdgeCount = edges.filter((e) => e.kind === 'circular').length;
  const blastRadiusEdgeCount = edges.filter((e) => e.kind === 'blast-radius').length;
  const crossFeatureEdgeCount = edges.filter((e) => e.kind === 'cross-feature').length;

  // Build Mermaid LR export
  const mermaidLines: string[] = ['flowchart LR'];
  for (const laneId of LANE_ORDER) {
    const laneNodes = nodes.filter((n) => n.lane === laneId);
    if (laneNodes.length === 0) continue;
    mermaidLines.push(`  subgraph ${laneId}["${escapeMermaidLabel(LANE_META[laneId].title)}"]`);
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
      mermaidLines.push(`  ${s} <==>|Circular| ${t}`);
    } else if (e.kind === 'blast-radius') {
      const lbl = e.diagnosticCode || e.label || 'Blast Radius';
      mermaidLines.push(`  ${s} -.->|"${escapeMermaidLabel(lbl)}"| ${t}`);
    } else if (e.kind === 'cross-feature') {
      mermaidLines.push(`  ${s} -.->|Cross-feature| ${t}`);
    } else {
      mermaidLines.push(`  ${s} --> ${t}`);
    }
  }

  return {
    generatedAt: run.completedAt ?? run.startedAt ?? new Date().toISOString(),
    nodes,
    edges,
    mermaid: mermaidLines.join('\n'),
    stats: {
      totalNodes: nodes.length,
      prNodeCount,
      externalImpactCount,
      importEdgeCount,
      circularEdgeCount,
      blastRadiusEdgeCount,
      crossFeatureEdgeCount,
      omittedPrUnits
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

function buildNodeBadges(node: ArchitectureGraphNode): NodeBadge[] {
  const badges: NodeBadge[] = [];
  if (node.compilerErrorCount > 0) {
    const text = node.compilerErrorCount > 1 ? `TS ×${node.compilerErrorCount}` : 'TS Error';
    badges.push({
      text,
      bg: 'rgba(244, 63, 94, 0.22)',
      fg: '#fb7185',
      width: Math.max(46, text.length * 6.2 + 12)
    });
  }
  if (node.hasCircular) {
    badges.push({
      text: 'Circular ↻',
      bg: 'rgba(244, 63, 94, 0.18)',
      fg: '#fb7185',
      width: 62
    });
  }
  if (node.findingCount > 0) {
    const text = `${node.findingCount} lỗi`;
    const isCrit = node.criticalCount > 0;
    badges.push({
      text,
      bg: isCrit ? 'rgba(244, 63, 94, 0.18)' : 'rgba(245, 158, 11, 0.18)',
      fg: isCrit ? '#fb7185' : '#f59e0b',
      width: Math.max(38, text.length * 6 + 12)
    });
  }
  if (node.isExternal) {
    const text = node.line ? `Blast · L${node.line}` : 'Blast Radius';
    badges.push({
      text,
      bg: 'rgba(244, 63, 94, 0.16)',
      fg: '#fb7185',
      width: Math.max(66, text.length * 5.8 + 12)
    });
  } else if (node.hasBlastRadius) {
    badges.push({
      text: 'Blast Radius',
      bg: 'rgba(245, 158, 11, 0.17)',
      fg: '#f59e0b',
      width: 68
    });
  }
  if (node.hasCrossFeature && badges.length < 3) {
    badges.push({
      text: 'Import chéo',
      bg: 'rgba(192, 132, 252, 0.18)',
      fg: '#c084fc',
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

export const ArchitectureGraphView: React.FC<ArchitectureGraphViewProps> = ({
  run,
  graph,
  loading = false,
  error = null,
  editorLabel,
  onSelectUnit,
  onJumpToFile,
  onPeekExternalFile,
  onOpenInEditor,
  onCopyMermaid
}) => {
  const [filterMode, setFilterMode] = useState<GraphFilterMode>('all');
  const [zoomMode, setZoomMode] = useState<ZoomMode>('fit');
  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [copiedMermaid, setCopiedMermaid] = useState(false);
  const [viewportWidth, setViewportWidth] = useState(960);
  const [isPanning, setIsPanning] = useState(false);

  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const copyTimerRef = useRef<number | null>(null);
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

  // Fallback graph synthesis when engine graph isn't present on legacy cached runs
  const fallbackGraph = useMemo(
    () => (graph ? null : buildFallbackArchitectureGraph(run)),
    [graph, run]
  );
  const effectiveGraph = graph ?? fallbackGraph;

  // Reset selection when run changes
  useEffect(() => {
    setSelectedNodeId(null);
    setHoveredNodeId(null);
  }, [run.id]);

  // Clean up Mermaid copy feedback timer on unmount
  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  // Track viewport width for "Fit" zoom mode (re-attaches if canvas mounts after empty filter)
  useEffect(() => {
    const el = scrollContainerRef.current;
    if (!el) return;
    const measure = () => {
      if (el.clientWidth > 0) {
        setViewportWidth(el.clientWidth);
      }
    };
    measure();
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(measure);
      ro.observe(el);
      return () => ro.disconnect();
    }
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [filterMode, effectiveGraph]);

  // Compute filtered nodes & edges
  const { visibleNodes, visibleEdges } = useMemo(() => {
    if (!effectiveGraph) {
      return { visibleNodes: [] as ArchitectureGraphNode[], visibleEdges: [] as ArchitectureGraphEdge[] };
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

    // 'risk-focus': nodes with circular / blast-radius / cross-feature / critical findings / compiler errors + connected neighbors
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
    return {
      visibleNodes: nodes.filter((n) => expandedIds.has(n.id)),
      visibleEdges: edges.filter((e) => expandedIds.has(e.source) && expandedIds.has(e.target))
    };
  }, [effectiveGraph, filterMode]);

  // Compute swimlane layout & node coordinates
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

    // Sort nodes within each lane: highest risk / compiler errors / circular / blast first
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
        36 // extra right breathing space for same-lane curved loops
    );
    const totalHeight = CANVAS_PAD_Y * 2 + laneHeight;

    // Route edges with smooth cubic Bézier geometry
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
        // Same-lane smooth loop on right side of cards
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
        // Left-to-right flow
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
        // Right-to-left (backward / cycle)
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
      // Place long cross-lane blast-radius pills cleanly inside the open gutter before target node
      // so they NEVER overlap intermediate swimlane cards!
      const spansMultipleLanes = Math.abs(tgt.laneIndex - src.laneIndex) > 1;
      const t = edge.kind === 'blast-radius' && spansMultipleLanes ? 0.91 : 0.5;
      const mt = 1 - t;
      const bezierX =
        mt * mt * mt * x1 + 3 * mt * mt * t * cx1 + 3 * mt * t * t * cx2 + t * t * t * x2;
      const bezierY =
        mt * mt * mt * y1 + 3 * mt * mt * t * cy1 + 3 * mt * t * t * cy2 + t * t * t * y2;
      const labelX =
        edge.kind === 'blast-radius' && spansMultipleLanes ? x2 - 34 : bezierX;
      const labelY = bezierY;

      const isBrokenBlast = edge.kind === 'blast-radius' && Boolean(edge.diagnosticCode);
      let pillText: string | null = null;
      if (edge.kind === 'circular') {
        pillText = 'Circular ↻';
      } else if (edge.kind === 'blast-radius') {
        if (edge.diagnosticCode) {
          pillText = edge.diagnosticCode;
        } else if (edge.label) {
          pillText = truncateText(edge.label, 14);
        }
      } else if (edge.kind === 'cross-feature' && filterMode === 'cross-feature') {
        pillText = 'Chéo';
      }

      routedEdges.push({
        edge,
        path,
        labelX,
        labelY,
        pillText,
        isBrokenBlast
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

  // Spotlight upstream/downstream chain for hovered or selected node
  const focusNodeId = hoveredNodeId ?? selectedNodeId;

  const { focusedNodeIds, focusedEdgeIds } = useMemo(() => {
    if (!focusNodeId) {
      return { focusedNodeIds: null as Set<string> | null, focusedEdgeIds: null as Set<string> | null };
    }
    const nIds = new Set<string>([focusNodeId]);
    const eIds = new Set<string>();
    for (const item of layout.routedEdges) {
      const { edge } = item;
      if (edge.source === focusNodeId || edge.target === focusNodeId) {
        eIds.add(edge.id);
        nIds.add(edge.source);
        nIds.add(edge.target);
      }
    }
    return { focusedNodeIds: nIds, focusedEdgeIds: eIds };
  }, [focusNodeId, layout.routedEdges]);

  // Selected node details + incoming/outgoing connections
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
        if (peer) incoming.push({ edge, peer });
      }
      if (edge.source === node.id) {
        const peer = nodeById.get(edge.target);
        if (peer) outgoing.push({ edge, peer });
      }
      if (edge.bidirectional && edge.target === node.id) {
        const peer = nodeById.get(edge.source);
        if (peer && !outgoing.some((x) => x.peer.id === peer.id)) {
          outgoing.push({ edge, peer });
        }
      }
    }

    return { node, incoming, outgoing };
  }, [selectedNodeId, effectiveGraph]);

  // Effective scale factor
  const zoomScale = useMemo(() => {
    if (zoomMode === '70') return 0.7;
    if (zoomMode === '100') return 1;
    if (zoomMode === '125') return 1.25;
    const available = Math.max(360, viewportWidth - 20);
    return Math.min(1.06, Math.max(0.55, available / layout.totalWidth));
  }, [zoomMode, viewportWidth, layout.totalWidth]);

  // Drag-to-pan handlers on canvas background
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

  const handleCanvasMouseMove = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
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
  }, []);

  const stopPanning = useCallback(() => {
    if (panStateRef.current.active) {
      panStateRef.current.active = false;
      setIsPanning(false);
    }
  }, []);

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

  const handleCopyMermaid = useCallback(async () => {
    if (!effectiveGraph?.mermaid) return;
    try {
      await navigator.clipboard.writeText(effectiveGraph.mermaid);
    } catch {
      // Fallback copy via temporary textarea if clipboard API is restricted
      const ta = document.createElement('textarea');
      ta.value = effectiveGraph.mermaid;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
    }
    onCopyMermaid?.(effectiveGraph.mermaid);
    setCopiedMermaid(true);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      copyTimerRef.current = null;
      setCopiedMermaid(false);
    }, 2200);
  }, [effectiveGraph?.mermaid, onCopyMermaid]);

  const stats = effectiveGraph?.stats;
  const circularCount = stats?.circularEdgeCount ?? 0;
  const blastCount = Math.max(stats?.blastRadiusEdgeCount ?? 0, stats?.externalImpactCount ?? 0);
  const crossCount = stats?.crossFeatureEdgeCount ?? 0;
  const hasExternalImpacts = (stats?.externalImpactCount ?? 0) > 0;

  // Loading state (only if no fallback graph available yet)
  if (loading && !effectiveGraph) {
    return (
      <div className="flex min-h-[380px] flex-col items-center justify-center gap-3 rounded-2xl bg-[var(--bg-canvas)]/60 p-8 text-center">
        <div className="flex h-11 w-11 items-center justify-center rounded-2xl bg-violet-500/14 text-violet-700 dark:text-violet-300">
          <Loader2 className="h-5 w-5 animate-spin" />
        </div>
        <div className="text-xs font-semibold text-[var(--text-primary)]">
          Đang phân tích đồ thị kiến trúc &amp; Blast Radius...
        </div>
        <p className="max-w-sm text-[11px] text-[var(--text-muted)]">
          Đang dựng 6 swimlane phụ thuộc, phát hiện vòng lặp Circular và các file ngoài PR bị ảnh hưởng.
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
    count?: number;
    accentPill?: string;
  }> = [
    { id: 'all', label: 'Tất cả', count: stats?.totalNodes ?? 0 },
    { id: 'risk-focus', label: 'Chỉ lỗi & Ảnh hưởng' },
    {
      id: 'circular',
      label: 'Vòng lặp Circular',
      count: circularCount,
      accentPill:
        circularCount > 0 ? 'bg-rose-500/18 text-rose-700 dark:text-rose-300' : undefined
    },
    {
      id: 'blast-radius',
      label: 'Blast Radius ngoài PR',
      count: blastCount,
      accentPill:
        blastCount > 0 ? 'bg-amber-500/18 text-amber-700 dark:text-amber-300' : undefined
    },
    {
      id: 'cross-feature',
      label: 'Import chéo',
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

  return (
    <div className="flex flex-col gap-3">
      {/* Row 1: Filter Segmented Pills + Zoom + Copy Mermaid */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1 rounded-xl bg-[var(--bg-elevated)]/85 p-1">
          {filterButtons.map((btn) => {
            const active = filterMode === btn.id;
            return (
              <button
                key={btn.id}
                type="button"
                onClick={() => setFilterMode(btn.id)}
                className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[11px] font-medium transition-all ${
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

        <div className="flex flex-wrap items-center gap-2">
          {/* Zoom segmented control */}
          <div className="inline-flex items-center gap-0.5 rounded-xl bg-[var(--bg-elevated)]/85 p-1">
            {zoomButtons.map((zb) => {
              const active = zoomMode === zb.id;
              return (
                <button
                  key={zb.id}
                  type="button"
                  onClick={() => setZoomMode(zb.id)}
                  className={`inline-flex items-center gap-1 rounded-lg px-2 py-1 font-mono text-[10.5px] font-semibold transition-all tabular-nums ${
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

          {/* Copy Mermaid CTA */}
          <button
            type="button"
            onClick={() => void handleCopyMermaid()}
            disabled={!effectiveGraph?.mermaid}
            className={`inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-[11px] font-semibold transition-all ${
              copiedMermaid
                ? 'bg-emerald-500/18 text-emerald-700 dark:text-emerald-300'
                : 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs hover:bg-[var(--bg-surface-2)]'
            }`}
          >
            {copiedMermaid ? (
              <>
                <Check className="h-3.5 w-3.5" />
                <span>✓ Đã copy Mermaid</span>
              </>
            ) : (
              <>
                <Copy className="h-3.5 w-3.5 text-violet-600 dark:text-violet-300" />
                <span>Copy Mermaid</span>
              </>
            )}
          </button>
        </div>
      </div>

      {/* Row 2: Summary Stat Strip + Edge Legend */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-[var(--bg-surface)]/75 px-3 py-2 text-[11px]">
        <div className="flex flex-wrap items-center gap-2">
          <span className="inline-flex items-center gap-1.5 rounded-full bg-[var(--bg-surface-2)] px-2.5 py-0.5 font-mono text-[10.5px] font-semibold text-[var(--text-primary)] tabular-nums">
            <Network className="h-3 w-3 text-violet-600 dark:text-violet-300" />
            {stats?.prNodeCount ?? 0} PR node
          </span>
          {(stats?.externalImpactCount ?? 0) > 0 && (
            <span className="inline-flex items-center gap-1.5 rounded-full bg-rose-500/14 px-2.5 py-0.5 font-mono text-[10.5px] font-semibold text-rose-700 tabular-nums dark:text-rose-300">
              <Radio className="h-3 w-3 animate-pulse" />
              {stats?.externalImpactCount} ngoài PR
            </span>
          )}
          {circularCount > 0 && (
            <span className="inline-flex items-center gap-1 rounded-full bg-rose-500/14 px-2 py-0.5 font-mono text-[10.5px] font-semibold text-rose-700 tabular-nums dark:text-rose-300">
              <RefreshCw className="h-2.5 w-2.5" />
              {circularCount} vòng lặp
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
              Đang đồng bộ đồ thị chi tiết...
            </span>
          )}
        </div>

        {/* Compact SVG edge legend */}
        <div className="flex flex-wrap items-center gap-3 text-[10.5px] text-[var(--text-secondary)]">
          <span className="inline-flex items-center gap-1.5">
            <svg width="20" height="8" aria-hidden="true">
              <line
                x1="1"
                y1="4"
                x2="19"
                y2="4"
                stroke="currentColor"
                strokeOpacity="0.45"
                strokeWidth="1.6"
              />
            </svg>
            <span>Import ({stats?.importEdgeCount ?? 0})</span>
          </span>
          <span className="inline-flex items-center gap-1.5">
            <svg width="20" height="8" aria-hidden="true">
              <line x1="1" y1="4" x2="19" y2="4" stroke="#fb7185" strokeWidth="2.2" />
            </svg>
            <span className="text-rose-700 dark:text-rose-300">Circular</span>
          </span>
          <span className="inline-flex items-center gap-1.5">
            <svg width="20" height="8" aria-hidden="true">
              <line
                x1="1"
                y1="4"
                x2="19"
                y2="4"
                stroke="#f59e0b"
                strokeWidth="2"
                strokeDasharray="4 3"
              />
            </svg>
            <span className="text-amber-700 dark:text-amber-300">Blast Radius</span>
          </span>
          <span className="inline-flex items-center gap-1.5">
            <svg width="20" height="8" aria-hidden="true">
              <line
                x1="1"
                y1="4"
                x2="19"
                y2="4"
                stroke="#c084fc"
                strokeWidth="1.8"
                strokeDasharray="3 3"
              />
            </svg>
            <span className="text-violet-700 dark:text-violet-300">Import chéo</span>
          </span>
        </div>
      </div>

      {/* Row 3: Interactive Pan/Zoom SVG 6-Swimlane Canvas */}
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
        <div
          ref={scrollContainerRef}
          onMouseDown={handleCanvasMouseDown}
          onMouseMove={handleCanvasMouseMove}
          onMouseUp={stopPanning}
          onMouseLeave={stopPanning}
          onClick={(e) => {
            if (panStateRef.current.moved) return;
            const target = e.target as HTMLElement | SVGElement;
            if (!target.closest('[data-graph-node="true"]')) {
              setSelectedNodeId(null);
            }
          }}
          className={`relative max-h-[54vh] min-h-[340px] w-full overflow-auto rounded-2xl bg-[var(--bg-canvas)]/75 select-none ${
            isPanning ? 'cursor-grabbing' : 'cursor-grab'
          }`}
        >
          <div
            className="relative"
            style={{
              width: `${Math.max(scaledW, viewportWidth - 2)}px`,
              height: `${Math.max(scaledH, 340)}px`,
              display: 'flex',
              justifyContent: scaledW < viewportWidth - 2 ? 'center' : 'flex-start',
              alignItems: 'flex-start'
            }}
          >
            <svg
              width={scaledW}
              height={scaledH}
              viewBox={`0 0 ${layout.totalWidth} ${layout.totalHeight}`}
              className="block shrink-0 text-[var(--text-primary)]"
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

                {/* Glow filter for circular & critical broken blast edges */}
                <filter id="prism-edge-glow" x="-20%" y="-20%" width="140%" height="140%">
                  <feGaussianBlur stdDeviation="2.4" result="blur" />
                  <feMerge>
                    <feMergeNode in="blur" />
                    <feMergeNode in="SourceGraphic" />
                  </feMerge>
                </filter>

                {/* Subtle drop shadow for SVG node cards */}
                <filter id="prism-node-shadow" x="-12%" y="-12%" width="124%" height="132%">
                  <feDropShadow
                    dx="0"
                    dy="3"
                    stdDeviation="4.5"
                    floodColor="#000000"
                    floodOpacity="0.16"
                  />
                </filter>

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
                  <path d="M 1 1.5 L 9 5 L 1 8.5 z" fill="currentColor" fillOpacity="0.45" />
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
                    {/* Column surface */}
                    <rect
                      x={lane.x}
                      y={lane.y}
                      width={lane.width}
                      height={lane.height}
                      rx="16"
                      fill={lane.meta.columnTintHex}
                    />
                    {/* Column tonal header */}
                    <rect
                      x={lane.x}
                      y={lane.y}
                      width={lane.width}
                      height={LANE_HEADER_H}
                      rx="14"
                      fill={lane.meta.headerBgHex}
                    />
                    {/* Header indicator dot (with pulsing danger halo on external lane) */}
                    {showDangerPulse ? (
                      <g>
                        <circle
                          cx={lane.x + 18}
                          cy={lane.y + LANE_HEADER_H / 2}
                          r="4.5"
                          fill="#f43f5e"
                          opacity="0.35"
                        >
                          <animate
                            attributeName="r"
                            values="4.5;9.5;4.5"
                            dur="1.9s"
                            repeatCount="indefinite"
                          />
                          <animate
                            attributeName="opacity"
                            values="0.55;0.05;0.55"
                            dur="1.9s"
                            repeatCount="indefinite"
                          />
                        </circle>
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
                    {/* Lane title */}
                    <text
                      x={lane.x + 30}
                      y={lane.y + LANE_HEADER_H / 2 + 4}
                      fontSize="11.5"
                      fontWeight="600"
                      fill="var(--text-primary)"
                    >
                      {lane.meta.title}
                    </text>
                    {/* Lane count capsule */}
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
                      fill={lane.meta.accentHex}
                    >
                      {lane.nodes.length}
                    </text>
                  </g>
                );
              })}

              {/* Layer 2: Cubic Bézier Dependency & Blast Radius Edges */}
              <g>
                {layout.routedEdges.map(({ edge, path, isBrokenBlast }) => {
                  const isFocused = focusedEdgeIds ? focusedEdgeIds.has(edge.id) : false;
                  const isDimmed = Boolean(focusedEdgeIds) && !isFocused;

                  let stroke = 'currentColor';
                  let strokeWidth = 1.45;
                  let strokeOpacity = 0.22;
                  let dashArray: string | undefined;
                  let markerEnd = 'url(#arrow-import)';
                  let markerStart: string | undefined;
                  let filterAttr: string | undefined;
                  let animateDash = false;

                  if (edge.kind === 'circular') {
                    stroke = '#fb7185';
                    strokeWidth = isFocused ? 2.7 : 2.2;
                    strokeOpacity = isDimmed ? 0.14 : 0.96;
                    dashArray = '8 4';
                    markerEnd = 'url(#arrow-circular)';
                    if (edge.bidirectional) {
                      markerStart = 'url(#arrow-circular)';
                    }
                    filterAttr = isDimmed ? undefined : 'url(#prism-edge-glow)';
                    animateDash = !isDimmed;
                  } else if (edge.kind === 'blast-radius') {
                    stroke = isBrokenBlast ? '#f43f5e' : '#f59e0b';
                    strokeWidth = isFocused ? 2.5 : isBrokenBlast ? 2.1 : 1.9;
                    strokeOpacity = isDimmed ? 0.14 : 0.94;
                    dashArray = '5 4';
                    markerEnd = isBrokenBlast
                      ? 'url(#arrow-blast-broken)'
                      : 'url(#arrow-blast)';
                    filterAttr =
                      isBrokenBlast && !isDimmed ? 'url(#prism-edge-glow)' : undefined;
                    animateDash = (isBrokenBlast || isFocused) && !isDimmed;
                  } else if (edge.kind === 'cross-feature') {
                    stroke = '#c084fc';
                    strokeWidth = isFocused ? 2.3 : 1.8;
                    strokeOpacity = isDimmed ? 0.12 : 0.86;
                    dashArray = '3 3';
                    markerEnd = 'url(#arrow-cross)';
                  } else {
                    // import
                    stroke = isFocused ? '#8b5cf6' : 'currentColor';
                    strokeWidth = isFocused ? 2.1 : 1.45;
                    strokeOpacity = isFocused ? 0.85 : isDimmed ? 0.08 : 0.22;
                    markerEnd = isFocused
                      ? 'url(#arrow-import-active)'
                      : 'url(#arrow-import)';
                  }

                  return (
                    <path
                      key={edge.id}
                      d={path}
                      fill="none"
                      stroke={stroke}
                      strokeWidth={strokeWidth}
                      strokeOpacity={strokeOpacity}
                      strokeDasharray={dashArray}
                      strokeLinecap="round"
                      markerEnd={markerEnd}
                      markerStart={markerStart}
                      filter={filterAttr}
                      style={{ transition: 'stroke-opacity 150ms ease, stroke-width 150ms ease' }}
                    >
                      {animateDash && (
                        <animate
                          attributeName="stroke-dashoffset"
                          from="24"
                          to="0"
                          dur={edge.kind === 'circular' ? '1.6s' : '2.1s'}
                          repeatCount="indefinite"
                        />
                      )}
                    </path>
                  );
                })}
              </g>

              {/* Layer 3: Interactive Node Cards */}
              <g>
                {layout.lanes.flatMap((lane) =>
                  lane.nodes.map(({ node, x, y }) => {
                    const isHovered = hoveredNodeId === node.id;
                    const isSelected = selectedNodeId === node.id;
                    const isActive = isHovered || isSelected;
                    const isDimmed =
                      Boolean(focusedNodeIds) && !focusedNodeIds!.has(node.id);
                    const riskHex = RISK_HEX[node.riskTier];
                    const badges = buildNodeBadges(node);

                    const cardStroke = isSelected
                      ? '#8b5cf6'
                      : isHovered
                        ? riskHex
                        : node.compilerErrorCount > 0 || node.hasCircular
                          ? '#f43f5e'
                          : node.isExternal
                            ? '#fb7185'
                            : 'currentColor';
                    const cardStrokeOpacity = isSelected
                      ? 0.92
                      : isHovered
                        ? 0.78
                        : node.compilerErrorCount > 0 || node.hasCircular
                          ? 0.45
                          : node.isExternal
                            ? 0.34
                            : 0.09;
                    const cardStrokeWidth = isSelected ? 2 : isHovered ? 1.6 : 1;

                    return (
                      <g
                        key={node.id}
                        data-graph-node="true"
                        transform={`translate(${x}, ${y})`}
                        opacity={isDimmed ? 0.18 : 1}
                        style={{
                          cursor: 'pointer',
                          transition: 'opacity 150ms ease'
                        }}
                        onMouseEnter={() => setHoveredNodeId(node.id)}
                        onMouseLeave={() =>
                          setHoveredNodeId((cur) => (cur === node.id ? null : cur))
                        }
                        onClick={(e) => {
                          e.stopPropagation();
                          setSelectedNodeId(node.id);
                        }}
                        onDoubleClick={(e) => {
                          e.stopPropagation();
                          handleNodeDoubleClick(node);
                        }}
                      >
                        <title>
                          {`${node.label}\n${node.filePath}${node.line ? `:${node.line}` : ''}\nRisk: ${node.riskScore}/100 · ${node.findingCount} lỗi`}
                        </title>

                        {/* Main rounded card surface */}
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
                          filter={isActive ? 'url(#prism-node-shadow)' : undefined}
                        />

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
                          fill={riskHex}
                        />

                        {/* Module name (truncated) */}
                        <text
                          x="15"
                          y="23"
                          fontSize="11.5"
                          fontWeight="600"
                          fill="var(--text-primary)"
                        >
                          {truncateText(node.label, 22)}
                        </text>

                        {/* Top-right risk score capsule */}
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
                          fill={riskHex}
                        >
                          {node.riskScore}
                        </text>

                        {/* Sublabel (cluster / folder hint) */}
                        <text
                          x="15"
                          y="39"
                          fontSize="9.8"
                          fontFamily="JetBrains Mono, ui-monospace, monospace"
                          fill="var(--text-muted)"
                        >
                          {truncateText(node.sublabel || fileBasename(node.filePath), 29)}
                        </text>

                        {/* Compact bottom pill badges */}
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
                    );
                  })
                )}
              </g>

              {/* Layer 4: Floating Edge Pills (Circular, Diagnostic TS Error, Blast Labels) */}
              <g pointerEvents="none">
                {layout.routedEdges.map(({ edge, labelX, labelY, pillText, isBrokenBlast }) => {
                  const isFocused = focusedEdgeIds ? focusedEdgeIds.has(edge.id) : false;
                  const isDimmed = Boolean(focusedEdgeIds) && !isFocused;

                  // Keep overview ultra-clean: always show Circular & TS diagnostic badges (placed in open gutters),
                  // and show non-broken symbol pills only when hovered/selected or when graph has few edges.
                  const alwaysShow = edge.kind === 'circular' || isBrokenBlast;
                  const showOnCleanCanvas =
                    isFocused || alwaysShow || layout.routedEdges.length <= 12;
                  const effectiveText = showOnCleanCanvas
                    ? (pillText ?? (isFocused && edge.label ? truncateText(edge.label, 16) : null))
                    : null;
                  if (!effectiveText) return null;

                  const pillW = Math.max(46, effectiveText.length * 5.8 + 14);
                  const pillH = 18;
                  const bgFill =
                    edge.kind === 'circular' || isBrokenBlast
                      ? '#f43f5e'
                      : edge.kind === 'blast-radius'
                        ? '#f59e0b'
                        : '#8b5cf6';

                  return (
                    <g
                      key={`lbl-${edge.id}`}
                      opacity={isDimmed ? 0.14 : 1}
                      style={{ transition: 'opacity 150ms ease' }}
                    >
                      <rect
                        x={labelX - pillW / 2}
                        y={labelY - pillH / 2}
                        width={pillW}
                        height={pillH}
                        rx="9"
                        fill="var(--bg-surface)"
                      />
                      <rect
                        x={labelX - pillW / 2}
                        y={labelY - pillH / 2}
                        width={pillW}
                        height={pillH}
                        rx="9"
                        fill={bgFill}
                        fillOpacity={isBrokenBlast || edge.kind === 'circular' ? 0.92 : 0.2}
                      />
                      <text
                        x={labelX}
                        y={labelY + 3.2}
                        textAnchor="middle"
                        fontSize="9.2"
                        fontWeight="700"
                        fontFamily="JetBrains Mono, ui-monospace, monospace"
                        fill={
                          isBrokenBlast || edge.kind === 'circular'
                            ? '#ffffff'
                            : bgFill
                        }
                      >
                        {effectiveText}
                      </text>
                    </g>
                  );
                })}
              </g>
            </svg>
          </div>
        </div>
      )}

      {/* Row 4: Interactive Hint or Selected Node Detail Bar */}
      {selectedNodeDetails ? (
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

          {/* Connected Incoming & Outgoing Chains */}
          {(selectedNodeDetails.incoming.length > 0 ||
            selectedNodeDetails.outgoing.length > 0) && (
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <div className="rounded-xl bg-[var(--bg-elevated)]/75 p-2.5">
                <div className="mb-1.5 flex items-center gap-1.5 text-[10.5px] font-semibold text-[var(--text-secondary)]">
                  <ArrowDownLeft className="h-3 w-3 text-sky-600 dark:text-sky-400" />
                  <span>Đầu vào / Phụ thuộc từ ({selectedNodeDetails.incoming.length})</span>
                </div>
                {selectedNodeDetails.incoming.length === 0 ? (
                  <div className="text-[10.5px] text-[var(--text-muted)]">Không có kết nối vào</div>
                ) : (
                  <div className="flex flex-wrap gap-1">
                    {selectedNodeDetails.incoming.slice(0, 6).map(({ edge, peer }) => (
                      <button
                        key={`in-${edge.id}-${peer.id}`}
                        type="button"
                        onClick={() => setSelectedNodeId(peer.id)}
                        className="inline-flex items-center gap-1 rounded-lg bg-[var(--bg-surface)] px-2 py-0.5 font-mono text-[10px] font-medium text-[var(--text-primary)] shadow-xs transition-colors hover:bg-[var(--bg-hover)]"
                      >
                        <span
                          className={`h-1.5 w-1.5 rounded-full ${RISK_META[peer.riskTier].dotClass}`}
                        />
                        <span className="max-w-[140px] truncate">{peer.label}</span>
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
                  <div className="text-[10.5px] text-[var(--text-muted)]">Không có kết nối ra</div>
                ) : (
                  <div className="flex flex-wrap gap-1">
                    {selectedNodeDetails.outgoing.slice(0, 6).map(({ edge, peer }) => (
                      <button
                        key={`out-${edge.id}-${peer.id}`}
                        type="button"
                        onClick={() => setSelectedNodeId(peer.id)}
                        className="inline-flex items-center gap-1 rounded-lg bg-[var(--bg-surface)] px-2 py-0.5 font-mono text-[10px] font-medium text-[var(--text-primary)] shadow-xs transition-colors hover:bg-[var(--bg-hover)]"
                      >
                        <span
                          className={`h-1.5 w-1.5 rounded-full ${RISK_META[peer.riskTier].dotClass}`}
                        />
                        <span className="max-w-[140px] truncate">{peer.label}</span>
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
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-[var(--bg-elevated)]/65 px-3 py-2 text-[11px] text-[var(--text-muted)]">
          <span className="inline-flex items-center gap-1.5">
            <Layers className="h-3.5 w-3.5 text-violet-600 dark:text-violet-300" />
            Hover bất kỳ node nào để soi chuỗi phụ thuộc trực tiếp · Click để xem chi tiết · Double-click để nhảy ngay tới code
          </span>
          <span className="inline-flex items-center gap-1 font-mono text-[10px]">
            <GitBranch className="h-3 w-3" />
            Kéo nền để di chuyển
          </span>
        </div>
      )}
    </div>
  );
};
