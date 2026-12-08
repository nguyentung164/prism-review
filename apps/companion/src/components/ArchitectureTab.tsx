import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  AlertTriangle,
  ArrowDownLeft,
  ArrowUpRight,
  ChevronDown,
  FileCode2,
  Filter,
  GitBranch,
  Layers,
  Maximize2,
  Network,
  X,
  ZoomIn,
  ZoomOut
} from 'lucide-react';
import type {
  ArchifyDiagramBundle,
  ArchitectureGraphEdge,
  ArchitectureGraphLane,
  ArchitectureGraphNode,
  ReviewRun,
  RiskTier
} from '@prism/shared';
import {
  AnimatedNumber,
  EASE_OUT_EXPO,
  SPRING_GENTLE,
  SPRING_SNAPPY,
  ShimmerBox,
  TAP_CARD,
  TAP_PRESS,
  staggerDelay
} from './motion/PrismMotion';
import { triggerHaptic } from '../utils/haptics';

export interface ArchitectureTabProps {
  run: ReviewRun | null;
  bundle: ArchifyDiagramBundle | null;
  loading: boolean;
  onFilterTriageByNode?: (nodeLabel: string, filePath?: string) => void;
  onOpenFileInDiff?: (filePath: string) => void;
  onNotify?: (kind: 'success' | 'error' | 'info', text: string) => void;
}

type ExtendedArchStats = ArchifyDiagramBundle['architecture']['stats'] & {
  totalExternalImpactCount?: number;
  omittedExternalNodes?: number;
  brokenExternalCount?: number;
};

type ViewMode = 'graph' | 'layers';

interface LaneMeta {
  id: ArchitectureGraphLane;
  title: string;
  shortTitle: string;
  accentHex: string;
  headerBgHex: string;
  columnTintHex: string;
  pillClass: string;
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
    title: 'Contracts & Models',
    shortTitle: 'Contracts',
    accentHex: '#0ea5e9',
    headerBgHex: 'rgba(14, 165, 233, 0.14)',
    columnTintHex: 'rgba(14, 165, 233, 0.055)',
    pillClass: 'bg-sky-500/14 text-sky-700 dark:text-sky-300'
  },
  'core-services': {
    id: 'core-services',
    title: 'Core Services',
    shortTitle: 'Services',
    accentHex: '#8b5cf6',
    headerBgHex: 'rgba(139, 92, 246, 0.14)',
    columnTintHex: 'rgba(139, 92, 246, 0.055)',
    pillClass: 'bg-violet-500/14 text-violet-700 dark:text-violet-300'
  },
  'routing-auth': {
    id: 'routing-auth',
    title: 'Routing & Bảo mật',
    shortTitle: 'Routing',
    accentHex: '#f59e0b',
    headerBgHex: 'rgba(245, 158, 11, 0.14)',
    columnTintHex: 'rgba(245, 158, 11, 0.055)',
    pillClass: 'bg-amber-500/14 text-amber-700 dark:text-amber-300'
  },
  'ui-components': {
    id: 'ui-components',
    title: 'UI Components',
    shortTitle: 'UI',
    accentHex: '#10b981',
    headerBgHex: 'rgba(16, 185, 129, 0.14)',
    columnTintHex: 'rgba(16, 185, 129, 0.055)',
    pillClass: 'bg-emerald-500/14 text-emerald-700 dark:text-emerald-300'
  },
  'config-tests': {
    id: 'config-tests',
    title: 'Config & Tests',
    shortTitle: 'Config',
    accentHex: '#64748b',
    headerBgHex: 'rgba(100, 116, 139, 0.14)',
    columnTintHex: 'rgba(100, 116, 139, 0.055)',
    pillClass: 'bg-slate-500/14 text-slate-700 dark:text-slate-300'
  },
  external: {
    id: 'external',
    title: 'Ngoài PR (Blast Radius)',
    shortTitle: 'Blast Radius',
    accentHex: '#f43f5e',
    headerBgHex: 'rgba(244, 63, 94, 0.15)',
    columnTintHex: 'rgba(244, 63, 94, 0.065)',
    pillClass: 'bg-rose-500/14 text-rose-700 dark:text-rose-300'
  }
};

const RISK_HEX: Record<RiskTier, string> = {
  critical: '#f43f5e',
  high: '#f59e0b',
  medium: '#8b5cf6',
  low: '#10b981',
  noise: '#64748b'
};

const RISK_BADGE_CLASS: Record<RiskTier, string> = {
  critical: 'bg-rose-500/16 text-rose-700 dark:text-rose-300',
  high: 'bg-amber-500/16 text-amber-700 dark:text-amber-300',
  medium: 'bg-violet-500/16 text-violet-700 dark:text-violet-300',
  low: 'bg-emerald-500/16 text-emerald-700 dark:text-emerald-300',
  noise: 'bg-slate-500/16 text-slate-700 dark:text-slate-300'
};

const RISK_LABEL_VI: Record<RiskTier, string> = {
  critical: 'Nghiêm trọng',
  high: 'Cao',
  medium: 'Trung bình',
  low: 'Thấp',
  noise: 'Phụ trợ'
};

const STACK_LABEL: Record<NonNullable<ArchitectureGraphNode['stackLayer']>, string> = {
  angular: 'Angular',
  'react-nextjs': 'React / Next',
  'nestjs-api': 'NestJS API',
  'shared-contract': 'Shared Contract',
  external: 'External'
};

const EDGE_COLOR: Record<ArchitectureGraphEdge['kind'], string> = {
  circular: '#f43f5e',
  'blast-radius': '#f59e0b',
  'cross-feature': '#8b5cf6',
  import: 'var(--text-muted)'
};

const EDGE_KIND_LABEL: Record<ArchitectureGraphEdge['kind'], string> = {
  circular: 'Circular',
  'blast-radius': 'Blast Radius',
  'cross-feature': 'Cross-Feature',
  import: 'Import'
};

const MAX_GRAPH_NODES = 48;
const NODE_W = 196;
const NODE_H = 60;
const LANE_PAD_X = 14;
const LANE_W = NODE_W + LANE_PAD_X * 2;
const LANE_GAP_X = 62;
const LANE_HEADER_H = 44;
const LANE_PAD_BOTTOM = 16;
const NODE_GAP_Y = 12;
const CANVAS_PAD = 24;
const MIN_SCALE = 0.16;
const MAX_SCALE = 2.4;

interface PositionedNode {
  node: ArchitectureGraphNode;
  lane: ArchitectureGraphLane;
  laneIndex: number;
  x: number;
  y: number;
  cx: number;
  cy: number;
}

interface PositionedLane {
  lane: ArchitectureGraphLane;
  x: number;
  y: number;
  width: number;
  height: number;
  count: number;
}

interface GraphTransform {
  x: number;
  y: number;
  scale: number;
}

function resolveNodeLane(node: ArchitectureGraphNode): ArchitectureGraphLane {
  if (node.isExternal) return 'external';
  return LANE_META[node.lane] ? node.lane : 'config-tests';
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(1, maxChars - 1))}…`;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function buildEdgePath(src: PositionedNode, dst: PositionedNode, edgeIndexOffset: number): string {
  // Self-loop
  if (src.node.id === dst.node.id) {
    const x1 = src.x + NODE_W - 14;
    const y1 = src.y;
    const x2 = src.x + NODE_W;
    const y2 = src.y + 18;
    return `M ${x1} ${y1} C ${x1 + 22} ${y1 - 26}, ${x2 + 28} ${y2 - 12}, ${x2 + 2} ${y2}`;
  }

  // Same swimlane: graceful arc along right gutter of the lane
  if (src.laneIndex === dst.laneIndex) {
    const x1 = src.x + NODE_W;
    const y1 = src.cy;
    const x2 = dst.x + NODE_W + 2;
    const y2 = dst.cy;
    const dy = Math.abs(y2 - y1);
    const bulge = 26 + Math.min(34, dy * 0.14) + (edgeIndexOffset % 3) * 6;
    return `M ${x1} ${y1} C ${x1 + bulge} ${y1}, ${x2 + bulge} ${y2}, ${x2} ${y2}`;
  }

  // Forward (left -> right)
  if (src.laneIndex < dst.laneIndex) {
    const x1 = src.x + NODE_W;
    const y1 = src.cy;
    const x2 = dst.x - 4;
    const y2 = dst.cy;
    const span = x2 - x1;
    const ctrl = Math.max(40, span * 0.48);
    const laneJumpBow = dst.laneIndex - src.laneIndex > 1 ? -14 - (edgeIndexOffset % 3) * 8 : 0;
    return `M ${x1} ${y1} C ${x1 + ctrl} ${y1 + laneJumpBow}, ${x2 - ctrl} ${y2 + laneJumpBow}, ${x2} ${y2}`;
  }

  // Backward (right -> left, e.g. circular or reverse dependency)
  const x1 = src.x;
  const y1 = src.cy;
  const x2 = dst.x + NODE_W + 4;
  const y2 = dst.cy;
  const span = x1 - x2;
  const ctrl = Math.max(40, span * 0.48);
  const bow = 18 + (edgeIndexOffset % 3) * 8;
  return `M ${x1} ${y1} C ${x1 - ctrl} ${y1 + bow}, ${x2 + ctrl} ${y2 + bow}, ${x2} ${y2}`;
}

export const ArchitectureTab: React.FC<ArchitectureTabProps> = ({
  run,
  bundle,
  loading,
  onFilterTriageByNode,
  onOpenFileInDiff,
  onNotify
}) => {
  const [viewMode, setViewMode] = useState<ViewMode>('graph');
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [showAllRiskEdges, setShowAllRiskEdges] = useState(false);
  const [showAllIncoming, setShowAllIncoming] = useState(false);
  const [showAllOutgoing, setShowAllOutgoing] = useState(false);
  const [expandedLayers, setExpandedLayers] = useState<Record<string, boolean>>({});
  const [transform, setTransform] = useState<GraphTransform>({ x: 16, y: 16, scale: 0.9 });

  const viewportRef = useRef<HTMLDivElement | null>(null);
  const transformRef = useRef<GraphTransform>(transform);
  transformRef.current = transform;

  const pointersRef = useRef<Map<number, { x: number; y: number }>>(new Map());
  const gestureRef = useRef<{
    startX: number;
    startY: number;
    lastX: number;
    lastY: number;
    moved: boolean;
    downNodeId: string | null;
    pinchDist: number;
    pinchMidX: number;
    pinchMidY: number;
  }>({
    startX: 0,
    startY: 0,
    lastX: 0,
    lastY: 0,
    moved: false,
    downNodeId: null,
    pinchDist: 0,
    pinchMidX: 0,
    pinchMidY: 0
  });

  // Reset selection when switching runs/bundles
  useEffect(() => {
    setSelectedNodeId(null);
    setShowAllRiskEdges(false);
    setShowAllIncoming(false);
    setShowAllOutgoing(false);
    setExpandedLayers({});
  }, [run?.id, bundle?.generatedAt]);

  useEffect(() => {
    setShowAllIncoming(false);
    setShowAllOutgoing(false);
  }, [selectedNodeId]);

  const prFilePathsSet = useMemo(() => {
    const set = new Set<string>();
    if (!run) return set;
    for (const unit of run.units) {
      for (const file of unit.files) {
        set.add(file.path.replace(/\\/g, '/').replace(/^\.\//, ''));
      }
    }
    return set;
  }, [run]);

  const isNodeInPrDiff = useCallback(
    (node: ArchitectureGraphNode): boolean => {
      if (node.isExternal || !node.filePath) return false;
      const norm = node.filePath.replace(/\\/g, '/').replace(/^\.\//, '');
      if (prFilePathsSet.has(norm)) return true;
      for (const p of prFilePathsSet) {
        if (p.endsWith(`/${norm}`) || norm.endsWith(`/${p}`)) return true;
      }
      return false;
    },
    [prFilePathsSet]
  );

  const allNodes = bundle?.architecture.nodes ?? [];
  const allEdges = bundle?.architecture.edges ?? [];

  const nodeById = useMemo(() => {
    const map = new Map<string, ArchitectureGraphNode>();
    for (const n of allNodes) map.set(n.id, n);
    return map;
  }, [allNodes]);

  const degreeById = useMemo(() => {
    const counts = new Map<string, number>();
    for (const edge of allEdges) {
      counts.set(edge.source, (counts.get(edge.source) ?? 0) + 1);
      counts.set(edge.target, (counts.get(edge.target) ?? 0) + 1);
    }
    return counts;
  }, [allEdges]);

  const riskEdges = useMemo(
    () =>
      allEdges.filter(
        (e) =>
          e.kind === 'circular' ||
          e.kind === 'cross-feature' ||
          e.kind === 'blast-radius' ||
          e.contractDrift
      ),
    [allEdges]
  );

  // Layer list grouping (all nodes, ordered cleanly by LANE_ORDER)
  const groupedByLayer = useMemo(() => {
    if (!bundle) return [] as Array<{ lane: ArchitectureGraphLane; nodes: ArchitectureGraphNode[] }>;
    const map = new Map<ArchitectureGraphLane, ArchitectureGraphNode[]>();
    for (const node of allNodes) {
      const lane = resolveNodeLane(node);
      const list = map.get(lane) ?? [];
      list.push(node);
      map.set(lane, list);
    }
    return LANE_ORDER.filter((lane) => (map.get(lane)?.length ?? 0) > 0).map((lane) => ({
      lane,
      nodes: [...(map.get(lane) ?? [])].sort((a, b) => {
        if (b.findingCount !== a.findingCount) return b.findingCount - a.findingCount;
        if (b.riskScore !== a.riskScore) return b.riskScore - a.riskScore;
        const degDiff = (degreeById.get(b.id) ?? 0) - (degreeById.get(a.id) ?? 0);
        if (degDiff !== 0) return degDiff;
        return a.label.localeCompare(b.label);
      })
    }));
  }, [bundle, allNodes, degreeById]);

  // Deterministic SVG Swimlane Graph layout (capped at MAX_GRAPH_NODES)
  const graphLayout = useMemo(() => {
    if (!bundle || allNodes.length === 0) {
      return {
        lanes: [] as PositionedLane[],
        nodes: [] as PositionedNode[],
        nodeMap: new Map<string, PositionedNode>(),
        edges: [] as ArchitectureGraphEdge[],
        width: 480,
        height: 280,
        cappedCount: 0
      };
    }

    const sortedByPriority = [...allNodes].sort((a, b) => {
      if (b.findingCount !== a.findingCount) return b.findingCount - a.findingCount;
      if (b.criticalCount !== a.criticalCount) return b.criticalCount - a.criticalCount;
      if (b.compilerErrorCount !== a.compilerErrorCount) {
        return b.compilerErrorCount - a.compilerErrorCount;
      }
      const riskFlagsA =
        Number(a.hasCircular) + Number(a.hasBlastRadius) + Number(a.hasCrossFeature);
      const riskFlagsB =
        Number(b.hasCircular) + Number(b.hasBlastRadius) + Number(b.hasCrossFeature);
      if (riskFlagsB !== riskFlagsA) return riskFlagsB - riskFlagsA;
      const degDiff = (degreeById.get(b.id) ?? 0) - (degreeById.get(a.id) ?? 0);
      if (degDiff !== 0) return degDiff;
      if (b.riskScore !== a.riskScore) return b.riskScore - a.riskScore;
      return a.label.localeCompare(b.label);
    });

    const visibleNodes = sortedByPriority.slice(0, MAX_GRAPH_NODES);
    const visibleIdSet = new Set(visibleNodes.map((n) => n.id));
    const cappedCount = Math.max(0, allNodes.length - visibleNodes.length);

    const byLane = new Map<ArchitectureGraphLane, ArchitectureGraphNode[]>();
    for (const node of visibleNodes) {
      const lane = resolveNodeLane(node);
      const arr = byLane.get(lane) ?? [];
      arr.push(node);
      byLane.set(lane, arr);
    }

    const activeLanes = LANE_ORDER.filter((lane) => (byLane.get(lane)?.length ?? 0) > 0);
    const maxNodesInLane = Math.max(
      1,
      ...activeLanes.map((lane) => byLane.get(lane)?.length ?? 0)
    );

    const columnHeight =
      LANE_HEADER_H +
      maxNodesInLane * NODE_H +
      Math.max(0, maxNodesInLane - 1) * NODE_GAP_Y +
      LANE_PAD_BOTTOM;

    const lanes: PositionedLane[] = [];
    const positionedNodes: PositionedNode[] = [];
    const nodeMap = new Map<string, PositionedNode>();

    activeLanes.forEach((lane, laneIndex) => {
      const laneX = CANVAS_PAD + laneIndex * (LANE_W + LANE_GAP_X);
      const laneY = CANVAS_PAD;
      const laneNodes = [...(byLane.get(lane) ?? [])].sort((a, b) => {
        if (b.findingCount !== a.findingCount) return b.findingCount - a.findingCount;
        const degDiff = (degreeById.get(b.id) ?? 0) - (degreeById.get(a.id) ?? 0);
        if (degDiff !== 0) return degDiff;
        if (b.riskScore !== a.riskScore) return b.riskScore - a.riskScore;
        return a.label.localeCompare(b.label);
      });

      lanes.push({
        lane,
        x: laneX,
        y: laneY,
        width: LANE_W,
        height: columnHeight,
        count: laneNodes.length
      });

      laneNodes.forEach((node, rowIdx) => {
        const x = laneX + LANE_PAD_X;
        const y = laneY + LANE_HEADER_H + rowIdx * (NODE_H + NODE_GAP_Y);
        const placed: PositionedNode = {
          node,
          lane,
          laneIndex,
          x,
          y,
          cx: x + NODE_W / 2,
          cy: y + NODE_H / 2
        };
        positionedNodes.push(placed);
        nodeMap.set(node.id, placed);
      });
    });

    const visibleEdges = allEdges.filter(
      (e) => visibleIdSet.has(e.source) && visibleIdSet.has(e.target)
    );

    const width =
      CANVAS_PAD * 2 +
      activeLanes.length * LANE_W +
      Math.max(0, activeLanes.length - 1) * LANE_GAP_X;
    const height = CANVAS_PAD * 2 + columnHeight;

    return {
      lanes,
      nodes: positionedNodes,
      nodeMap,
      edges: visibleEdges,
      width: Math.max(360, width),
      height: Math.max(240, height),
      cappedCount
    };
  }, [bundle, allNodes, allEdges, degreeById]);

  const transformAnimRafRef = useRef<number>(0);

  const cancelTransformAnim = useCallback(() => {
    if (transformAnimRafRef.current) {
      window.cancelAnimationFrame(transformAnimRafRef.current);
      transformAnimRafRef.current = 0;
    }
  }, []);

  const animateTransformTo = useCallback(
    (target: { x: number; y: number; scale: number }, durationMs = 280) => {
      cancelTransformAnim();
      const reduced =
        typeof window !== 'undefined' &&
        window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      if (reduced || durationMs <= 0) {
        setTransform(target);
        return;
      }
      const startTransform = { ...transformRef.current };
      const startTime = performance.now();

      const step = (now: number) => {
        const t = Math.min(1, (now - startTime) / durationMs);
        const eased = 1 - Math.pow(1 - t, 3);
        setTransform({
          x: startTransform.x + (target.x - startTransform.x) * eased,
          y: startTransform.y + (target.y - startTransform.y) * eased,
          scale: Number(
            (startTransform.scale + (target.scale - startTransform.scale) * eased).toFixed(3)
          )
        });
        if (t < 1) {
          transformAnimRafRef.current = window.requestAnimationFrame(step);
        } else {
          transformAnimRafRef.current = 0;
          setTransform(target);
        }
      };

      transformAnimRafRef.current = window.requestAnimationFrame(step);
    },
    [cancelTransformAnim]
  );

  useEffect(() => () => cancelTransformAnim(), [cancelTransformAnim]);

  const fitToView = useCallback(
    (animated = false) => {
      const el = viewportRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;

      const pad = 16;
      const availW = Math.max(120, rect.width - pad * 2);
      const availH = Math.max(120, rect.height - pad * 2);
      const fitScale = clamp(
        Math.min(availW / graphLayout.width, availH / graphLayout.height, 1.05),
        MIN_SCALE,
        1.15
      );
      const scaledW = graphLayout.width * fitScale;
      const scaledH = graphLayout.height * fitScale;
      const x = scaledW < rect.width ? (rect.width - scaledW) / 2 : pad;
      const y = scaledH < rect.height ? (rect.height - scaledH) / 2 : pad;
      const target = { x, y, scale: Number(fitScale.toFixed(3)) };

      if (animated) {
        animateTransformTo(target, 300);
      } else {
        cancelTransformAnim();
        setTransform(target);
      }
    },
    [graphLayout.width, graphLayout.height, animateTransformTo, cancelTransformAnim]
  );

  // Auto-fit when graph dimensions change or switching back to graph mode
  useEffect(() => {
    if (viewMode !== 'graph' || !bundle) return;
    const raf = window.requestAnimationFrame(() => fitToView());
    return () => window.cancelAnimationFrame(raf);
  }, [viewMode, bundle, fitToView]);

  // Refit gently on container resize (orientation change / split view)
  useEffect(() => {
    const el = viewportRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    let timer: number | null = null;
    const observer = new ResizeObserver(() => {
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        fitToView();
      }, 120);
    });
    observer.observe(el);
    return () => {
      if (timer !== null) window.clearTimeout(timer);
      observer.disconnect();
    };
  }, [fitToView]);

  // Prevent Safari native pinch-zoom on the graph canvas
  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const preventPinch = (ev: Event) => {
      ev.preventDefault();
    };
    const preventMultiTouchScroll = (ev: TouchEvent) => {
      if (ev.touches.length >= 2) {
        ev.preventDefault();
      }
    };
    el.addEventListener('gesturestart', preventPinch, { passive: false });
    el.addEventListener('gesturechange', preventPinch, { passive: false });
    el.addEventListener('touchmove', preventMultiTouchScroll, { passive: false });
    return () => {
      el.removeEventListener('gesturestart', preventPinch);
      el.removeEventListener('gesturechange', preventPinch);
      el.removeEventListener('touchmove', preventMultiTouchScroll);
    };
  }, [viewMode, bundle]);

  const zoomAroundCenter = useCallback(
    (factor: number) => {
      const el = viewportRef.current;
      const rect = el?.getBoundingClientRect();
      const cx = rect ? rect.width / 2 : 200;
      const cy = rect ? rect.height / 2 : 200;
      const prev = transformRef.current;
      const nextScale = clamp(Number((prev.scale * factor).toFixed(3)), MIN_SCALE, MAX_SCALE);
      const ratio = nextScale / prev.scale;
      animateTransformTo(
        {
          x: cx - (cx - prev.x) * ratio,
          y: cy - (cy - prev.y) * ratio,
          scale: nextScale
        },
        220
      );
    },
    [animateTransformTo]
  );

  const focusNodeOnCanvas = useCallback(
    (nodeId: string) => {
      const placed = graphLayout.nodeMap.get(nodeId);
      const el = viewportRef.current;
      if (!placed || !el) return;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;

      const prev = transformRef.current;
      const nextScale = Math.max(prev.scale, 0.82);
      animateTransformTo(
        {
          x: rect.width / 2 - placed.cx * nextScale,
          y: rect.height / 2 - placed.cy * nextScale,
          scale: nextScale
        },
        300
      );
    },
    [graphLayout.nodeMap, animateTransformTo]
  );

  const selectNode = useCallback(
    (nodeId: string | null, shouldFocusCanvas = false) => {
      if (nodeId) {
        triggerHaptic('selection');
        setSelectedNodeId(nodeId);
        if (shouldFocusCanvas) {
          focusNodeOnCanvas(nodeId);
        }
      } else {
        setSelectedNodeId(null);
      }
    },
    [focusNodeOnCanvas]
  );

  // Unified 1-finger pan + 2-finger pinch-to-zoom handlers
  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    cancelTransformAnim();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // ignore if capture is unsupported
    }
    const targetEl = e.target as Element | null;
    const nodeEl = targetEl?.closest?.('[data-node-id]');
    const hitNodeId = nodeEl?.getAttribute('data-node-id') ?? null;

    pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (pointersRef.current.size === 1) {
      gestureRef.current = {
        startX: e.clientX,
        startY: e.clientY,
        lastX: e.clientX,
        lastY: e.clientY,
        moved: false,
        downNodeId: hitNodeId,
        pinchDist: 0,
        pinchMidX: 0,
        pinchMidY: 0
      };
    } else if (pointersRef.current.size === 2) {
      const pts = [...pointersRef.current.values()];
      const rect = viewportRef.current?.getBoundingClientRect();
      const ox = rect?.left ?? 0;
      const oy = rect?.top ?? 0;
      const dx = pts[1].x - pts[0].x;
      const dy = pts[1].y - pts[0].y;
      gestureRef.current.moved = true;
      gestureRef.current.downNodeId = null;
      gestureRef.current.pinchDist = Math.hypot(dx, dy);
      gestureRef.current.pinchMidX = (pts[0].x + pts[1].x) / 2 - ox;
      gestureRef.current.pinchMidY = (pts[0].y + pts[1].y) / 2 - oy;
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!pointersRef.current.has(e.pointerId)) return;
    pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (pointersRef.current.size === 1) {
      const g = gestureRef.current;
      const dx = e.clientX - g.lastX;
      const dy = e.clientY - g.lastY;
      const totalDist = Math.hypot(e.clientX - g.startX, e.clientY - g.startY);
      if (totalDist > 6) {
        g.moved = true;
      }
      g.lastX = e.clientX;
      g.lastY = e.clientY;
      if (g.moved) {
        setTransform((prev) => ({ ...prev, x: prev.x + dx, y: prev.y + dy }));
      }
      return;
    }

    if (pointersRef.current.size === 2) {
      const pts = [...pointersRef.current.values()];
      const rect = viewportRef.current?.getBoundingClientRect();
      const ox = rect?.left ?? 0;
      const oy = rect?.top ?? 0;
      const newDist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
      const midX = (pts[0].x + pts[1].x) / 2 - ox;
      const midY = (pts[0].y + pts[1].y) / 2 - oy;

      const g = gestureRef.current;
      if (g.pinchDist > 8 && newDist > 8) {
        const cur = transformRef.current;
        const ratioRaw = newDist / g.pinchDist;
        const nextScale = clamp(cur.scale * ratioRaw, MIN_SCALE, MAX_SCALE);
        const actualRatio = nextScale / cur.scale;
        const nextX = midX - (g.pinchMidX - cur.x) * actualRatio;
        const nextY = midY - (g.pinchMidY - cur.y) * actualRatio;

        setTransform({
          x: nextX,
          y: nextY,
          scale: Number(nextScale.toFixed(3))
        });
      }
      g.pinchDist = newDist;
      g.pinchMidX = midX;
      g.pinchMidY = midY;
      g.moved = true;
    }
  };

  const handlePointerEnd = (e: React.PointerEvent<HTMLDivElement>) => {
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // ignore
    }
    const wasTracked = pointersRef.current.has(e.pointerId);
    pointersRef.current.delete(e.pointerId);
    if (!wasTracked) return;

    // Smooth handoff from 2-finger pinch back to 1-finger pan without jump
    if (pointersRef.current.size === 1) {
      const remaining = [...pointersRef.current.values()][0];
      gestureRef.current.lastX = remaining.x;
      gestureRef.current.lastY = remaining.y;
      gestureRef.current.moved = true;
      return;
    }

    if (pointersRef.current.size === 0 && !gestureRef.current.moved) {
      const hitNodeId = gestureRef.current.downNodeId;
      if (hitNodeId) {
        selectNode(hitNodeId, false);
      } else if (selectedNodeId !== null) {
        selectNode(null);
      }
    }
  };

  const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    if (!e.ctrlKey && !e.metaKey) return;
    e.preventDefault();
    cancelTransformAnim();
    const rect = viewportRef.current?.getBoundingClientRect();
    const mx = rect ? e.clientX - rect.left : 200;
    const my = rect ? e.clientY - rect.top : 200;
    const factor = e.deltaY < 0 ? 1.12 : 0.9;
    setTransform((prev) => {
      const nextScale = clamp(Number((prev.scale * factor).toFixed(3)), MIN_SCALE, MAX_SCALE);
      const ratio = nextScale / prev.scale;
      return {
        x: mx - (mx - prev.x) * ratio,
        y: my - (my - prev.y) * ratio,
        scale: nextScale
      };
    });
  };

  // Connected neighbor sets & inspector data for selected node
  const selectedNode = selectedNodeId ? (nodeById.get(selectedNodeId) ?? null) : null;

  const { connectedNodeIds, incomingEdges, outgoingEdges } = useMemo(() => {
    const connected = new Set<string>();
    const incoming: ArchitectureGraphEdge[] = [];
    const outgoing: ArchitectureGraphEdge[] = [];
    if (!selectedNodeId) {
      return { connectedNodeIds: connected, incomingEdges: incoming, outgoingEdges: outgoing };
    }
    connected.add(selectedNodeId);
    for (const edge of allEdges) {
      if (edge.source === selectedNodeId) {
        outgoing.push(edge);
        connected.add(edge.target);
      }
      if (edge.target === selectedNodeId) {
        incoming.push(edge);
        connected.add(edge.source);
      }
    }
    return { connectedNodeIds: connected, incomingEdges: incoming, outgoingEdges: outgoing };
  }, [selectedNodeId, allEdges]);

  // Partition graph edges so highlighted / risk edges draw on top cleanly
  const orderedGraphEdges = useMemo(() => {
    const normal: ArchitectureGraphEdge[] = [];
    const highlighted: ArchitectureGraphEdge[] = [];
    for (const edge of graphLayout.edges) {
      const isConnected =
        selectedNodeId !== null &&
        (edge.source === selectedNodeId || edge.target === selectedNodeId);
      const isRisk =
        edge.kind === 'circular' ||
        edge.kind === 'blast-radius' ||
        edge.kind === 'cross-feature' ||
        Boolean(edge.contractDrift);
      if (isConnected || (!selectedNodeId && isRisk)) {
        highlighted.push(edge);
      } else {
        normal.push(edge);
      }
    }
    return [...normal, ...highlighted];
  }, [graphLayout.edges, selectedNodeId]);

  if (!run) {
    return (
      <div className="px-4 py-12 text-center text-sm text-[var(--text-muted)]">
        Chọn một phiên Review ở tab <strong>Inbox</strong> để xem Sơ đồ Kiến trúc &amp; Blast Radius.
      </div>
    );
  }

  if (loading && !bundle) {
    return (
      <div className="mx-auto max-w-5xl space-y-4 px-4 py-4">
        <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
          {[0, 1, 2, 3].map((i) => (
            <div
              key={i}
              className="space-y-2 rounded-2xl bg-[var(--bg-surface)] p-3 shadow-[var(--shadow-card)]"
            >
              <ShimmerBox className="h-3.5 w-20" />
              <ShimmerBox className="h-6 w-12" />
            </div>
          ))}
        </div>
        <div className="overflow-hidden rounded-2xl bg-[var(--bg-surface)] p-4 shadow-[var(--shadow-card)]">
          <div className="mb-3 flex items-center justify-between">
            <ShimmerBox className="h-5 w-44" />
            <ShimmerBox className="h-8 w-40" />
          </div>
          <ShimmerBox className="h-[340px] w-full rounded-2xl" />
        </div>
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

  const stats = bundle.architecture.stats as ExtendedArchStats;
  const totalExternalImpact = stats.totalExternalImpactCount ?? stats.externalImpactCount;
  const omittedExternalNodes = stats.omittedExternalNodes ?? 0;
  const brokenExternalCount = stats.brokenExternalCount ?? 0;
  const omittedPrUnits = stats.omittedPrUnits ?? 0;
  const visibleRiskEdges = showAllRiskEdges ? riskEdges : riskEdges.slice(0, 4);

  return (
    <div className="mx-auto max-w-5xl space-y-4 px-4 py-4">
      {/* Architecture Stats Strip with Stagger + Animated Counters */}
      <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
        <motion.div
          initial={{ opacity: 0, y: 10 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.24, delay: staggerDelay(0), ease: EASE_OUT_EXPO }}
          className="rounded-2xl bg-[var(--bg-surface)] p-3 shadow-[var(--shadow-card)]"
        >
          <div className="text-[11px] text-[var(--text-muted)]">Node trong PR</div>
          <AnimatedNumber
            value={stats.prNodeCount}
            className="mt-0.5 block font-mono text-lg font-bold text-[var(--text-primary)]"
          />
          {omittedPrUnits > 0 && (
            <div className="mt-0.5 text-[10px] text-[var(--text-muted)]">
              +{omittedPrUnits} unit thu gọn
            </div>
          )}
        </motion.div>
        <motion.div
          initial={{ opacity: 0, y: 10 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.24, delay: staggerDelay(1), ease: EASE_OUT_EXPO }}
          className="rounded-2xl bg-[var(--bg-surface)] p-3 shadow-[var(--shadow-card)]"
        >
          <div className="text-[11px] text-[var(--text-muted)]">Ảnh hưởng ngoài PR</div>
          <AnimatedNumber
            value={totalExternalImpact}
            className="mt-0.5 block font-mono text-lg font-bold text-amber-600 dark:text-amber-400"
          />
          {(omittedExternalNodes > 0 || brokenExternalCount > 0) && (
            <div className="mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[10px]">
              {omittedExternalNodes > 0 && (
                <span className="text-[var(--text-muted)]">
                  vẽ {stats.externalImpactCount} (+{omittedExternalNodes} ẩn)
                </span>
              )}
              {brokenExternalCount > 0 && (
                <span className="font-semibold text-rose-600 dark:text-rose-400">
                  {brokenExternalCount} vỡ tsc
                </span>
              )}
            </div>
          )}
        </motion.div>
        <motion.div
          initial={{ opacity: 0, y: 10 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.24, delay: staggerDelay(2), ease: EASE_OUT_EXPO }}
          className="rounded-2xl bg-[var(--bg-surface)] p-3 shadow-[var(--shadow-card)]"
        >
          <div className="text-[11px] text-[var(--text-muted)]">Vòng lặp Circular</div>
          <AnimatedNumber
            value={stats.circularEdgeCount}
            className="mt-0.5 block font-mono text-lg font-bold text-rose-600 dark:text-rose-400"
          />
        </motion.div>
        <motion.div
          initial={{ opacity: 0, y: 10 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.24, delay: staggerDelay(3), ease: EASE_OUT_EXPO }}
          className="rounded-2xl bg-[var(--bg-surface)] p-3 shadow-[var(--shadow-card)]"
        >
          <div className="text-[11px] text-[var(--text-muted)]">Cross-Feature</div>
          <AnimatedNumber
            value={stats.crossFeatureEdgeCount}
            className="mt-0.5 block font-mono text-lg font-bold text-violet-600 dark:text-violet-400"
          />
        </motion.div>
      </div>

      {/* Main Graph / Layers Card */}
      <div className="overflow-hidden rounded-2xl bg-[var(--bg-surface)] shadow-[var(--shadow-card)]">
        {/* Card Header + Gliding Segmented View Switcher */}
        <div className="flex flex-wrap items-center justify-between gap-2.5 bg-[var(--bg-elevated)]/70 px-3.5 py-2.5">
          <div className="flex min-w-0 items-center gap-2">
            <Network className="h-4 w-4 shrink-0 text-violet-500" />
            <div className="min-w-0">
              <div className="truncate text-xs font-bold text-[var(--text-primary)]">
                Kiến trúc phụ thuộc ({allNodes.length} module)
              </div>
              {viewMode === 'graph' && graphLayout.cappedCount > 0 && (
                <div className="text-[10px] text-[var(--text-muted)]">
                  Hiển thị {MAX_GRAPH_NODES}/{allNodes.length} module trọng tâm · xem đủ ở Danh sách tầng
                </div>
              )}
            </div>
          </div>

          <div className="flex items-center gap-2">
            {/* Segmented Switcher */}
            <div
              role="tablist"
              aria-label="Chế độ hiển thị kiến trúc"
              className="inline-flex items-center rounded-xl bg-[var(--bg-surface-2)] p-0.5"
            >
              <button
                type="button"
                role="tab"
                aria-selected={viewMode === 'graph'}
                onClick={() => {
                  if (viewMode !== 'graph') {
                    triggerHaptic('selection');
                    setViewMode('graph');
                  }
                }}
                className={`relative inline-flex items-center gap-1.5 rounded-[10px] px-2.5 py-1.5 text-[11px] font-semibold transition-colors ${
                  viewMode === 'graph' ? 'text-[var(--text-primary)]' : 'text-[var(--text-muted)]'
                }`}
              >
                {viewMode === 'graph' && (
                  <motion.span
                    layoutId="arch-view-pill"
                    transition={SPRING_SNAPPY}
                    aria-hidden="true"
                    className="absolute inset-0 rounded-[10px] bg-[var(--bg-surface)] shadow-[var(--shadow-card)]"
                  />
                )}
                <span className="relative z-10 inline-flex items-center gap-1.5">
                  <Network className="h-3.5 w-3.5" />
                  <span>Sơ đồ SVG</span>
                </span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={viewMode === 'layers'}
                onClick={() => {
                  if (viewMode !== 'layers') {
                    triggerHaptic('selection');
                    setViewMode('layers');
                  }
                }}
                className={`relative inline-flex items-center gap-1.5 rounded-[10px] px-2.5 py-1.5 text-[11px] font-semibold transition-colors ${
                  viewMode === 'layers' ? 'text-[var(--text-primary)]' : 'text-[var(--text-muted)]'
                }`}
              >
                {viewMode === 'layers' && (
                  <motion.span
                    layoutId="arch-view-pill"
                    transition={SPRING_SNAPPY}
                    aria-hidden="true"
                    className="absolute inset-0 rounded-[10px] bg-[var(--bg-surface)] shadow-[var(--shadow-card)]"
                  />
                )}
                <span className="relative z-10 inline-flex items-center gap-1.5">
                  <Layers className="h-3.5 w-3.5" />
                  <span>Danh sách tầng</span>
                </span>
              </button>
            </div>
          </div>
        </div>

        {/* Interactive SVG Node–Edge Graph */}
        {viewMode === 'graph' && (
          <motion.div
            key="arch-graph-view"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            transition={{ duration: 0.22, ease: EASE_OUT_EXPO }}
          >
            {/* Compact Legend & Zoom Controls */}
            <div className="flex flex-wrap items-center justify-between gap-2 bg-[var(--bg-surface)] px-3.5 py-2">
              <div className="flex flex-wrap items-center gap-2.5 text-[10.5px] text-[var(--text-muted)]">
                <span className="inline-flex items-center gap-1">
                  <span className="h-2 w-2 rounded-full bg-rose-500" />
                  Circular
                </span>
                <span className="inline-flex items-center gap-1">
                  <span className="h-2 w-2 rounded-full bg-amber-500" />
                  Blast Radius
                </span>
                <span className="inline-flex items-center gap-1">
                  <span className="h-2 w-2 rounded-full bg-violet-500" />
                  Cross-Feature
                </span>
                <span className="inline-flex items-center gap-1">
                  <span className="h-2 w-2 rounded-full bg-[var(--text-muted)]/60" />
                  Import
                </span>
              </div>

              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => {
                    triggerHaptic('light');
                    zoomAroundCenter(0.84);
                  }}
                  aria-label="Thu nhỏ"
                  className="inline-flex h-8 w-8 items-center justify-center rounded-lg bg-[var(--bg-surface-2)] text-[var(--text-secondary)] active:scale-95"
                >
                  <ZoomOut className="h-3.5 w-3.5" />
                </button>
                <span className="w-11 text-center font-mono text-[11px] font-medium text-[var(--text-muted)]">
                  {Math.round(transform.scale * 100)}%
                </span>
                <button
                  type="button"
                  onClick={() => {
                    triggerHaptic('light');
                    zoomAroundCenter(1.18);
                  }}
                  aria-label="Phóng to"
                  className="inline-flex h-8 w-8 items-center justify-center rounded-lg bg-[var(--bg-surface-2)] text-[var(--text-secondary)] active:scale-95"
                >
                  <ZoomIn className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => {
                    triggerHaptic('light');
                    fitToView(true);
                  }}
                  aria-label="Vừa khung"
                  className="inline-flex h-8 items-center gap-1 rounded-lg bg-[var(--bg-surface-2)] px-2 text-[11px] font-semibold text-[var(--text-secondary)] active:scale-95"
                >
                  <Maximize2 className="h-3 w-3" />
                  <span>Fit</span>
                </button>
              </div>
            </div>

            {graphLayout.nodes.length === 0 ? (
              <div className="px-4 py-12 text-center text-xs text-[var(--text-muted)]">
                Chưa có node phụ thuộc nào để hiển thị trên sơ đồ.
              </div>
            ) : (
              <div
                ref={viewportRef}
                onPointerDown={handlePointerDown}
                onPointerMove={handlePointerMove}
                onPointerUp={handlePointerEnd}
                onPointerCancel={handlePointerEnd}
                onWheel={handleWheel}
                style={{ touchAction: 'none' }}
                className="relative h-[380px] w-full cursor-grab overflow-hidden select-none bg-[var(--bg-elevated)]/60 active:cursor-grabbing sm:h-[440px] md:h-[500px]"
              >
                <svg
                  width="100%"
                  height="100%"
                  className="block h-full w-full"
                  role="img"
                  aria-label="Sơ đồ phụ thuộc kiến trúc"
                >
                  <defs>
                    <filter id="prism-node-shadow" x="-10%" y="-10%" width="120%" height="130%">
                      <feDropShadow
                        dx="0"
                        dy="2"
                        stdDeviation="3"
                        floodColor="#000000"
                        floodOpacity="0.16"
                      />
                    </filter>
                    <marker
                      id="arrow-circular"
                      viewBox="0 0 10 10"
                      refX="8"
                      refY="5"
                      markerWidth="6.5"
                      markerHeight="6.5"
                      orient="auto-start-reverse"
                    >
                      <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="#f43f5e" />
                    </marker>
                    <marker
                      id="arrow-blast-radius"
                      viewBox="0 0 10 10"
                      refX="8"
                      refY="5"
                      markerWidth="6.5"
                      markerHeight="6.5"
                      orient="auto-start-reverse"
                    >
                      <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="#f59e0b" />
                    </marker>
                    <marker
                      id="arrow-cross-feature"
                      viewBox="0 0 10 10"
                      refX="8"
                      refY="5"
                      markerWidth="6.5"
                      markerHeight="6.5"
                      orient="auto-start-reverse"
                    >
                      <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="#8b5cf6" />
                    </marker>
                    <marker
                      id="arrow-import"
                      viewBox="0 0 10 10"
                      refX="8"
                      refY="5"
                      markerWidth="6"
                      markerHeight="6"
                      orient="auto-start-reverse"
                    >
                      <path d="M 0 1.8 L 8.5 5 L 0 8.2 z" fill="var(--text-muted)" />
                    </marker>
                    <marker
                      id="arrow-import-active"
                      viewBox="0 0 10 10"
                      refX="8"
                      refY="5"
                      markerWidth="6.5"
                      markerHeight="6.5"
                      orient="auto-start-reverse"
                    >
                      <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="var(--accent)" />
                    </marker>
                  </defs>

                  <g
                    transform={`translate(${transform.x}, ${transform.y}) scale(${transform.scale})`}
                  >
                    {/* Swimlane Columns */}
                    {graphLayout.lanes.map((laneBox) => {
                      const meta = LANE_META[laneBox.lane];
                      return (
                        <g key={laneBox.lane}>
                          <rect
                            x={laneBox.x}
                            y={laneBox.y}
                            width={laneBox.width}
                            height={laneBox.height}
                            rx={16}
                            fill={meta.columnTintHex}
                          />
                          <rect
                            x={laneBox.x + 8}
                            y={laneBox.y + 8}
                            width={laneBox.width - 16}
                            height={26}
                            rx={9}
                            fill={meta.headerBgHex}
                          />
                          <circle
                            cx={laneBox.x + 21}
                            cy={laneBox.y + 21}
                            r={3.5}
                            fill={meta.accentHex}
                          />
                          <text
                            x={laneBox.x + 30}
                            y={laneBox.y + 24.5}
                            fontSize={10.5}
                            fontWeight={700}
                            fill="var(--text-primary)"
                          >
                            {truncateText(meta.title, 22)}
                          </text>
                          <text
                            x={laneBox.x + laneBox.width - 16}
                            y={laneBox.y + 24.5}
                            textAnchor="end"
                            fontSize={10}
                            fontWeight={700}
                            fontFamily="JetBrains Mono, ui-monospace, monospace"
                            fill={meta.accentHex}
                          >
                            {laneBox.count}
                          </text>
                        </g>
                      );
                    })}

                    {/* Cubic Bezier Edges */}
                    {orderedGraphEdges.map((edge, idx) => {
                      const src = graphLayout.nodeMap.get(edge.source);
                      const dst = graphLayout.nodeMap.get(edge.target);
                      if (!src || !dst) return null;

                      const isConnected =
                        selectedNodeId !== null &&
                        (edge.source === selectedNodeId || edge.target === selectedNodeId);
                      const isDimmed = selectedNodeId !== null && !isConnected;
                      const isRisk = edge.kind !== 'import' || Boolean(edge.contractDrift);

                      const strokeColor =
                        isConnected && edge.kind === 'import' && !edge.contractDrift
                          ? 'var(--accent)'
                          : edge.contractDrift && edge.kind === 'import'
                            ? '#f43f5e'
                            : EDGE_COLOR[edge.kind];

                      const markerId =
                        edge.kind === 'circular' || (edge.contractDrift && edge.kind === 'import')
                          ? 'url(#arrow-circular)'
                          : edge.kind === 'blast-radius'
                            ? 'url(#arrow-blast-radius)'
                            : edge.kind === 'cross-feature'
                              ? 'url(#arrow-cross-feature)'
                              : isConnected
                                ? 'url(#arrow-import-active)'
                                : 'url(#arrow-import)';

                      const d = buildEdgePath(src, dst, idx);

                      return (
                        <path
                          key={edge.id}
                          d={d}
                          fill="none"
                          stroke={strokeColor}
                          strokeWidth={isConnected ? 2.4 : isRisk ? 1.75 : 1.2}
                          strokeDasharray={
                            edge.kind === 'blast-radius' || edge.contractDrift
                              ? '5 4'
                              : undefined
                          }
                          strokeOpacity={
                            isDimmed ? 0.13 : isConnected ? 0.98 : isRisk ? 0.82 : 0.34
                          }
                          strokeLinecap="round"
                          markerEnd={markerId}
                          className={
                            edge.kind === 'blast-radius' || edge.contractDrift
                              ? 'prism-edge-flow'
                              : undefined
                          }
                          style={{
                            transition: 'stroke-opacity 220ms ease, stroke-width 220ms ease'
                          }}
                        />
                      );
                    })}

                    {/* Interactive Module Nodes */}
                    {graphLayout.nodes.map((placed) => {
                      const { node, lane, x, y } = placed;
                      const isSelected = selectedNodeId === node.id;
                      const isRelated =
                        selectedNodeId === null || connectedNodeIds.has(node.id);
                      const riskColor = RISK_HEX[node.riskTier];
                      const laneColor = LANE_META[lane].accentHex;

                      return (
                        <g
                          key={node.id}
                          data-node-id={node.id}
                          role="button"
                          tabIndex={0}
                          aria-label={`Module ${node.label}`}
                          onKeyDown={(ev) => {
                            if (ev.key === 'Enter' || ev.key === ' ') {
                              ev.preventDefault();
                              selectNode(node.id, false);
                            }
                          }}
                          opacity={isRelated ? 1 : 0.38}
                          style={{ cursor: 'pointer', transition: 'opacity 220ms ease' }}
                        >
                          <title>
                            {node.label} ({node.filePath || node.sublabel})
                          </title>

                          {/* Selected soft breathing halo */}
                          {isSelected && (
                            <rect
                              x={x - 3}
                              y={y - 3}
                              width={NODE_W + 6}
                              height={NODE_H + 6}
                              rx={15}
                              fill={laneColor}
                              fillOpacity={0.22}
                              className="prism-halo-pulse"
                            />
                          )}

                          {/* Borderless Tonal Node Card */}
                          <rect
                            x={x}
                            y={y}
                            width={NODE_W}
                            height={NODE_H}
                            rx={12}
                            fill={isSelected ? 'var(--bg-surface-2)' : 'var(--bg-surface)'}
                            filter="url(#prism-node-shadow)"
                          />

                          {/* Left Risk Accent Pill */}
                          <rect
                            x={x + 6}
                            y={y + 10}
                            width={4}
                            height={NODE_H - 20}
                            rx={2}
                            fill={riskColor}
                          />

                          {/* Module Label */}
                          <text
                            x={x + 18}
                            y={y + 24}
                            fontSize={11}
                            fontWeight={700}
                            fontFamily="JetBrains Mono, ui-monospace, monospace"
                            fill="var(--text-primary)"
                          >
                            {truncateText(node.label, node.findingCount > 0 ? 18 : 22)}
                          </text>

                          {/* Sublabel / Path Hint */}
                          <text
                            x={x + 18}
                            y={y + 42}
                            fontSize={9.5}
                            fill="var(--text-muted)"
                          >
                            {truncateText(node.sublabel || node.filePath || LANE_META[lane].shortTitle, 24)}
                          </text>

                          {/* Finding Count Pill */}
                          {node.findingCount > 0 && (
                            <g>
                              <rect
                                x={x + NODE_W - 34}
                                y={y + 10}
                                width={26}
                                height={18}
                                rx={9}
                                fill="rgba(244, 63, 94, 0.18)"
                              />
                              <text
                                x={x + NODE_W - 21}
                                y={y + 22.5}
                                textAnchor="middle"
                                fontSize={9.5}
                                fontWeight={700}
                                fontFamily="JetBrains Mono, ui-monospace, monospace"
                                fill="#f43f5e"
                              >
                                {node.findingCount > 99 ? '99+' : node.findingCount}
                              </text>
                            </g>
                          )}

                          {/* Circular / External micro-dot when no finding pill collides */}
                          {(node.hasCircular || node.compilerErrorCount > 0) && (
                            <circle
                              cx={x + NODE_W - 14}
                              cy={y + NODE_H - 14}
                              r={3.5}
                              fill={node.compilerErrorCount > 0 ? '#f43f5e' : '#f59e0b'}
                            />
                          )}
                        </g>
                      );
                    })}
                  </g>
                </svg>

                {/* Subtle Gesture Hint Overlay */}
                <div className="pointer-events-none absolute bottom-2.5 left-3 rounded-full bg-[var(--bg-surface)]/85 px-2.5 py-1 text-[10px] font-medium text-[var(--text-muted)] shadow-[var(--shadow-card)] backdrop-blur-md">
                  Kéo 1 ngón để di chuyển · Chụm 2 ngón để phóng to · Chạm node để kiểm tra
                </div>
              </div>
            )}
          </motion.div>
        )}

        {/* Layered List View */}
        {viewMode === 'layers' && (
          <motion.div
            key="arch-layers-view"
            initial={{ opacity: 0, x: 14 }}
            animate={{ opacity: 1, x: 0 }}
            transition={{ duration: 0.22, ease: EASE_OUT_EXPO }}
            className="p-3.5"
          >
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2 lg:grid-cols-3">
              {groupedByLayer.map(({ lane, nodes: layerNodes }, laneIdx) => {
                const meta = LANE_META[lane];
                const isExpanded = Boolean(expandedLayers[lane]);
                const shownNodes = isExpanded ? layerNodes : layerNodes.slice(0, 14);
                const hiddenCount = layerNodes.length - shownNodes.length;

                return (
                  <motion.div
                    key={lane}
                    initial={{ opacity: 0, y: 10 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={{
                      duration: 0.24,
                      delay: staggerDelay(laneIdx, 0.04, 0.2),
                      ease: EASE_OUT_EXPO
                    }}
                    className="rounded-xl bg-[var(--bg-elevated)] p-3"
                  >
                    <div className="mb-2.5 flex items-center justify-between gap-2">
                      <span
                        className={`inline-flex items-center gap-1.5 rounded-lg px-2 py-0.5 text-[10.5px] font-bold ${meta.pillClass}`}
                      >
                        <span
                          className="h-1.5 w-1.5 rounded-full"
                          style={{ backgroundColor: meta.accentHex }}
                        />
                        {meta.title}
                      </span>
                      <span className="rounded-full bg-[var(--bg-surface-2)] px-2 py-0.5 font-mono text-[10px] font-semibold text-[var(--text-muted)]">
                        {layerNodes.length}
                      </span>
                    </div>

                    <div className="space-y-1.5">
                      {shownNodes.map((node) => {
                        const isSelected = selectedNodeId === node.id;
                        return (
                          <button
                            key={node.id}
                            type="button"
                            onClick={() => selectNode(node.id, false)}
                            className={`flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-2 text-left text-xs transition-colors ${
                              isSelected
                                ? 'bg-[var(--bg-active)] text-[var(--text-primary)]'
                                : 'bg-[var(--bg-surface)] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]'
                            }`}
                          >
                            <span className="flex min-w-0 items-center gap-2">
                              <span
                                className="h-2.5 w-1 shrink-0 rounded-full"
                                style={{ backgroundColor: RISK_HEX[node.riskTier] }}
                              />
                              <GitBranch className="h-3 w-3 shrink-0 text-[var(--text-muted)]" />
                              <span className="truncate font-mono text-[11px] font-medium">
                                {node.label}
                              </span>
                            </span>
                            <span className="flex shrink-0 items-center gap-1">
                              {node.compilerErrorCount > 0 && (
                                <span className="rounded bg-rose-500/20 px-1.5 py-0.5 font-mono text-[9.5px] font-bold text-rose-600 dark:text-rose-300">
                                  tsc {node.compilerErrorCount}
                                </span>
                              )}
                              {node.findingCount > 0 && (
                                <span className="rounded-full bg-rose-500/15 px-1.5 py-0.5 font-mono text-[10px] font-bold text-rose-600 dark:text-rose-300">
                                  {node.findingCount}
                                </span>
                              )}
                            </span>
                          </button>
                        );
                      })}

                      {hiddenCount > 0 && (
                        <button
                          type="button"
                          onClick={() => {
                            triggerHaptic('light');
                            setExpandedLayers((prev) => ({ ...prev, [lane]: true }));
                          }}
                          className="w-full rounded-lg bg-[var(--bg-surface-2)]/70 py-1.5 text-[11px] font-semibold text-[var(--text-secondary)]"
                        >
                          Xem thêm {hiddenCount} module…
                        </button>
                      )}
                    </div>
                  </motion.div>
                );
              })}
            </div>
          </motion.div>
        )}
      </div>

      {/* Node Inspector Card (Spring Slide-Up Reveal when any SVG or Layer node is selected) */}
      <AnimatePresence mode="wait">
        {selectedNode && (
          <motion.div
            key={selectedNode.id}
            initial={{ opacity: 0, y: 14, scale: 0.985 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 10, scale: 0.985 }}
            transition={SPRING_GENTLE}
            className="space-y-3 rounded-2xl bg-[var(--bg-surface)] p-4 shadow-[var(--shadow-card)]"
          >
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-1.5">
                <span
                  className={`rounded-md px-2 py-0.5 text-[10px] font-bold ${
                    LANE_META[resolveNodeLane(selectedNode)].pillClass
                  }`}
                >
                  {LANE_META[resolveNodeLane(selectedNode)].title}
                </span>
                <span
                  className={`rounded-md px-2 py-0.5 text-[10px] font-bold ${
                    RISK_BADGE_CLASS[selectedNode.riskTier]
                  }`}
                >
                  Rủi ro: {RISK_LABEL_VI[selectedNode.riskTier]} ({selectedNode.riskScore})
                </span>
                {selectedNode.stackLayer && (
                  <span className="rounded-md bg-[var(--bg-surface-2)] px-2 py-0.5 font-mono text-[10px] font-semibold text-[var(--text-secondary)]">
                    {STACK_LABEL[selectedNode.stackLayer]}
                  </span>
                )}
              </div>

              <h3 className="mt-1.5 truncate font-mono text-sm font-bold text-[var(--text-primary)]">
                {selectedNode.label}
              </h3>
              {selectedNode.sublabel && (
                <p className="text-[11px] text-[var(--text-muted)]">{selectedNode.sublabel}</p>
              )}
            </div>

            <button
              type="button"
              onClick={() => {
                triggerHaptic('light');
                setSelectedNodeId(null);
              }}
              aria-label="Đóng chi tiết module"
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-[var(--bg-surface-2)] text-[var(--text-secondary)]"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          {selectedNode.filePath && (
            <div className="flex items-center gap-2 rounded-xl bg-[var(--bg-elevated)] px-3 py-2 font-mono text-[11px] text-[var(--text-secondary)]">
              <FileCode2 className="h-3.5 w-3.5 shrink-0 text-violet-500" />
              <span className="truncate">
                {selectedNode.filePath}
                {selectedNode.line ? `:${selectedNode.line}` : ''}
              </span>
            </div>
          )}

          {/* Metrics + Risk Flags */}
          <div className="flex flex-wrap items-center gap-2">
            <span className="rounded-xl bg-[var(--bg-elevated)] px-2.5 py-1 text-[11px] text-[var(--text-secondary)]">
              Lỗi phát hiện:{' '}
              <strong
                className={
                  selectedNode.findingCount > 0
                    ? 'font-mono text-rose-600 dark:text-rose-300'
                    : 'font-mono text-[var(--text-primary)]'
                }
              >
                {selectedNode.findingCount}
              </strong>
              {selectedNode.criticalCount > 0 && (
                <span className="ml-1 font-mono text-[10px] text-rose-600 dark:text-rose-300">
                  ({selectedNode.criticalCount} nghiêm trọng)
                </span>
              )}
            </span>

            {selectedNode.compilerErrorCount > 0 && (
              <span className="rounded-xl bg-rose-500/14 px-2.5 py-1 font-mono text-[11px] font-semibold text-rose-700 dark:text-rose-300">
                Lỗi biên dịch: {selectedNode.compilerErrorCount}
              </span>
            )}

            {selectedNode.hasCircular && (
              <span className="rounded-xl bg-rose-500/14 px-2.5 py-1 text-[11px] font-semibold text-rose-700 dark:text-rose-300">
                Vòng lặp Circular
              </span>
            )}
            {selectedNode.hasBlastRadius && (
              <span className="rounded-xl bg-amber-500/14 px-2.5 py-1 text-[11px] font-semibold text-amber-700 dark:text-amber-300">
                Ảnh hưởng Blast Radius
              </span>
            )}
            {selectedNode.hasCrossFeature && (
              <span className="rounded-xl bg-violet-500/14 px-2.5 py-1 text-[11px] font-semibold text-violet-700 dark:text-violet-300">
                Cross-Feature
              </span>
            )}
          </div>

          {/* Incoming & Outgoing Connections */}
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            <div className="rounded-xl bg-[var(--bg-elevated)] p-3">
              <div className="mb-1.5 flex items-center gap-1.5 text-[11px] font-semibold text-[var(--text-muted)]">
                <ArrowDownLeft className="h-3.5 w-3.5 text-sky-500" />
                <span>Được gọi bởi ({incomingEdges.length})</span>
              </div>
              {incomingEdges.length === 0 ? (
                <div className="text-[11px] text-[var(--text-muted)]">Không có kết nối vào.</div>
              ) : (
                <div className="flex flex-wrap gap-1.5">
                  {(showAllIncoming ? incomingEdges : incomingEdges.slice(0, 10)).map((edge) => {
                    const peer = nodeById.get(edge.source);
                    return (
                      <button
                        key={edge.id}
                        type="button"
                        onClick={() => selectNode(edge.source, viewMode === 'graph')}
                        className="inline-flex max-w-full items-center gap-1.5 rounded-lg bg-[var(--bg-surface)] px-2 py-1 font-mono text-[10.5px] text-[var(--text-primary)] active:scale-95"
                      >
                        <span
                          className="h-1.5 w-1.5 shrink-0 rounded-full"
                          style={{ backgroundColor: EDGE_COLOR[edge.kind] }}
                        />
                        <span className="truncate">{peer?.label ?? edge.source}</span>
                      </button>
                    );
                  })}
                  {incomingEdges.length > 10 && (
                    <button
                      type="button"
                      onClick={() => {
                        triggerHaptic('light');
                        setShowAllIncoming((v) => !v);
                      }}
                      className="rounded-lg bg-[var(--bg-surface-2)] px-2 py-1 text-[10.5px] font-semibold text-violet-600 dark:text-violet-300"
                    >
                      {showAllIncoming ? 'Thu gọn' : `+${incomingEdges.length - 10} kết nối`}
                    </button>
                  )}
                </div>
              )}
            </div>

            <div className="rounded-xl bg-[var(--bg-elevated)] p-3">
              <div className="mb-1.5 flex items-center gap-1.5 text-[11px] font-semibold text-[var(--text-muted)]">
                <ArrowUpRight className="h-3.5 w-3.5 text-violet-500" />
                <span>Phụ thuộc vào ({outgoingEdges.length})</span>
              </div>
              {outgoingEdges.length === 0 ? (
                <div className="text-[11px] text-[var(--text-muted)]">Không có kết nối ra.</div>
              ) : (
                <div className="flex flex-wrap gap-1.5">
                  {(showAllOutgoing ? outgoingEdges : outgoingEdges.slice(0, 10)).map((edge) => {
                    const peer = nodeById.get(edge.target);
                    return (
                      <button
                        key={edge.id}
                        type="button"
                        onClick={() => selectNode(edge.target, viewMode === 'graph')}
                        className="inline-flex max-w-full items-center gap-1.5 rounded-lg bg-[var(--bg-surface)] px-2 py-1 font-mono text-[10.5px] text-[var(--text-primary)] active:scale-95"
                      >
                        <span
                          className="h-1.5 w-1.5 shrink-0 rounded-full"
                          style={{ backgroundColor: EDGE_COLOR[edge.kind] }}
                        />
                        <span className="truncate">{peer?.label ?? edge.target}</span>
                      </button>
                    );
                  })}
                  {outgoingEdges.length > 10 && (
                    <button
                      type="button"
                      onClick={() => {
                        triggerHaptic('light');
                        setShowAllOutgoing((v) => !v);
                      }}
                      className="rounded-lg bg-[var(--bg-surface-2)] px-2 py-1 text-[10.5px] font-semibold text-violet-600 dark:text-violet-300"
                    >
                      {showAllOutgoing ? 'Thu gọn' : `+${outgoingEdges.length - 10} kết nối`}
                    </button>
                  )}
                </div>
              )}
            </div>
          </div>

          {/* Primary Actions */}
          <div className="flex flex-wrap items-center gap-2 pt-0.5">
            <button
              type="button"
              onClick={() => {
                triggerHaptic('medium');
                onFilterTriageByNode?.(
                  selectedNode.label,
                  selectedNode.filePath || undefined
                );
              }}
              className="inline-flex h-10 flex-1 items-center justify-center gap-1.5 rounded-xl bg-violet-600 px-3.5 text-xs font-semibold text-white active:scale-[0.98]"
            >
              <Filter className="h-3.5 w-3.5" />
              <span>Lọc lỗi module này</span>
            </button>

            {selectedNode.filePath && (() => {
              const inPrDiff = isNodeInPrDiff(selectedNode);
              return (
                <motion.button
                  type="button"
                  whileTap={TAP_PRESS}
                  transition={SPRING_SNAPPY}
                  onClick={() => {
                    if (!inPrDiff) {
                      triggerHaptic('warning');
                      onNotify?.(
                        'info',
                        'File này nằm ngoài PR diff (caller bị ảnh hưởng).'
                      );
                      return;
                    }
                    triggerHaptic('light');
                    onOpenFileInDiff?.(selectedNode.filePath);
                  }}
                  className={`inline-flex h-10 flex-1 items-center justify-center gap-1.5 rounded-xl px-3.5 text-xs font-semibold ${
                    inPrDiff
                      ? 'bg-[var(--bg-surface-2)] text-[var(--text-primary)]'
                      : 'bg-[var(--bg-surface-2)]/65 text-[var(--text-muted)]'
                  }`}
                >
                  <FileCode2 className="h-3.5 w-3.5" />
                  <span>{inPrDiff ? 'Mở Diff' : 'Mở Diff (Ngoài PR)'}</span>
                </motion.button>
              );
            })()}
          </div>
        </motion.div>
        )}
      </AnimatePresence>

      {/* Risk Edges Alert Card */}
      {riskEdges.length > 0 && (
        <div className="space-y-2.5 rounded-2xl bg-[var(--bg-surface)] p-4 shadow-[var(--shadow-card)]">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-xs font-bold text-rose-600 dark:text-rose-300">
              <AlertTriangle className="h-4 w-4 shrink-0" />
              <span>Cảnh báo phụ thuộc &amp; Blast Radius ({riskEdges.length})</span>
            </div>
            {riskEdges.length > 4 && (
              <motion.button
                type="button"
                whileTap={TAP_PRESS}
                onClick={() => {
                  triggerHaptic('light');
                  setShowAllRiskEdges((v) => !v);
                }}
                className="inline-flex items-center gap-1 rounded-lg bg-[var(--bg-surface-2)] px-2 py-1 text-[11px] font-semibold text-[var(--text-secondary)]"
              >
                <span>{showAllRiskEdges ? 'Thu gọn' : `Xem tất cả (${riskEdges.length})`}</span>
                <motion.span
                  animate={{ rotate: showAllRiskEdges ? 180 : 0 }}
                  transition={SPRING_SNAPPY}
                  className="inline-flex items-center"
                >
                  <ChevronDown className="h-3.5 w-3.5" />
                </motion.span>
              </motion.button>
            )}
          </div>

          <div className="space-y-1.5">
            {visibleRiskEdges.map((edge) => {
              const src = nodeById.get(edge.source);
              const dst = nodeById.get(edge.target);
              const isHighlighted =
                selectedNodeId === edge.source || selectedNodeId === edge.target;
              return (
                <motion.button
                  key={edge.id}
                  type="button"
                  whileTap={TAP_CARD}
                  transition={SPRING_SNAPPY}
                  onClick={() => selectNode(edge.source, viewMode === 'graph')}
                  className={`flex w-full flex-wrap items-center gap-1.5 rounded-xl px-3 py-2 text-left text-xs transition-colors ${
                    isHighlighted
                      ? 'bg-[var(--bg-active)]'
                      : 'bg-[var(--bg-elevated)] hover:bg-[var(--bg-hover)]'
                  }`}
                >
                  <span
                    className={`rounded px-1.5 py-0.5 font-mono text-[10px] font-bold uppercase ${
                      edge.kind === 'circular' || edge.contractDrift
                        ? 'bg-rose-500/18 text-rose-600 dark:text-rose-300'
                        : edge.kind === 'blast-radius'
                          ? 'bg-amber-500/18 text-amber-700 dark:text-amber-300'
                          : 'bg-violet-500/18 text-violet-700 dark:text-violet-300'
                    }`}
                  >
                    {edge.contractDrift ? 'Contract Drift' : EDGE_KIND_LABEL[edge.kind]}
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
                </motion.button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
};
