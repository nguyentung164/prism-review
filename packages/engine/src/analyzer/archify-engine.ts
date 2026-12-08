import crypto from 'node:crypto';
import path from 'node:path';
import ts from 'typescript';
import type {
  AngularUnit,
  ArchifyBeforeAfterItem,
  ArchifyDiagramBundle,
  ArchifyExportHtmlResponse,
  ArchifySequenceParticipant,
  ArchifySequenceStep,
  ArchifyValidationIssue,
  ArchitectureGraph,
  ArchitectureGraphEdge,
  ArchitectureGraphLane,
  ArchitectureGraphNode,
  BlastRadiusCaller,
  Finding,
  ParsedFileDiff,
  ReadingChapterId,
  ReviewRun,
  RiskTier,
} from '@prism/shared';
import { buildArchitectureGraph, type ArchitectureGraphStatsExtended } from './architecture-graph.js';
import { classifyReadingChapter } from './triplet-grouper.js';

// ============================================================================
// Constants & Deterministic Ordering Tables
// ============================================================================

const MAX_SEQUENCE_PARTICIPANTS = 8;
const MAX_SEQUENCE_STEPS = 16;
const MAX_BEFORE_AFTER_ITEMS = 24;
const MAX_BEFORE_AFTER_MERMAID_ITEMS = 14;
const HIGH_FANOUT_THRESHOLD = 6;
const MIN_NON_NOISE_THRESHOLD = 5;

const LANE_ORDER: readonly ArchitectureGraphLane[] = [
  'contracts',
  'core-services',
  'routing-auth',
  'ui-components',
  'config-tests',
  'external',
];

const RISK_ORDER: Record<RiskTier, number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
  noise: 4,
};

const SEQUENCE_ROLE_ORDER: Record<ArchifySequenceParticipant['role'], number> = {
  route: 0,
  ui: 1,
  service: 2,
  state: 3,
  api: 4,
  external: 5,
};

// Geometry constants aligned with ArchitectureGraphView for deterministic layout validation
const CANVAS_PAD_X = 24;
const CANVAS_PAD_Y = 20;
const LANE_W = 248;
const LANE_GAP = 56;
const LANE_HEADER_H = 44;
const LANE_PAD_X = 12;
const LANE_PAD_TOP = 12;
const NODE_W = 224;
const NODE_H = 74;
const NODE_GAP_Y = 14;

const COMPILER_CODE_RE = /\b(?:TS|NG)\d{4,5}\b/;
const CODE_EXT_RE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i;
const TS_EXT_RE = /\.(?:ts|tsx|mts|cts)$/i;
const HTML_EXT_RE = /\.html$/i;

// Supports up to 3 levels of nested generics, e.g. <PagedResponse<ApiResult<Order[]>>>
const NESTED_GENERIC_PAT = '<(?:[^<>]|<(?:[^<>]|<[^<>]*>)*>)*>';
const MEMBER_CALL_RE = new RegExp(`\\.([a-z_$][\\w$]*)\\s*(?:${NESTED_GENERIC_PAT})?\\s*\\(`);
const FN_CALL_RE = new RegExp(`\\b([a-z_$][\\w$]*)\\s*(?:${NESTED_GENERIC_PAT})?\\s*\\(`);
const HTTP_THIS_CALL_RE = new RegExp(
  `\\bthis\\.(\\w+)\\.(get|post|put|delete|patch|getPaged)\\s*(?:${NESTED_GENERIC_PAT})?\\s*\\(`,
);
const HTTP_CHAIN_CALL_RE = new RegExp(
  `^\\s*\\.(get|post|put|delete|patch|getPaged)\\s*(?:${NESTED_GENERIC_PAT})?\\s*\\(`,
);
const SIG_DECL_RE = new RegExp(
  `^\\s*(?:export\\s+)?(?:async\\s+)?(?:function\\s+)?(public\\s+|private\\s+|protected\\s+)?([a-zA-Z_$][\\w$]*)\\s*(?:${NESTED_GENERIC_PAT})?\\s*\\(`,
);

const SYNTHETIC_API_ID = 'seq-api-backend';
const SYNTHETIC_STATE_ID = 'seq-state-store';

type ExtendedCaller = BlastRadiusCaller & {
  diagnosticCode?: string;
  symbolName?: string;
};

export type ArchifyBeforeAfterItemWithLine = ArchifyBeforeAfterItem & {
  line?: number;
};

// ============================================================================
// Pure Utilities & Escaping Helpers
// ============================================================================

function normalizePath(rawPath: string): string {
  return rawPath
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/^\/+/, '');
}

function stripCodeExtension(normPath: string): string {
  return normPath.replace(CODE_EXT_RE, '');
}

function makeSlug(input: string, maxLen = 48): string {
  const slug = input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!slug) return 'report';
  return slug.length > maxLen ? slug.slice(0, maxLen).replace(/-+$/g, '') || 'report' : slug;
}

function shortPathHash(input: string): string {
  return crypto.createHash('sha1').update(input).digest('hex').slice(0, 8);
}

function isExcludedFinding(finding: Finding): boolean {
  return Boolean(
    finding.shadow ||
      finding.decision === 'dismissed' ||
      finding.decision === 'false-positive',
  );
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 1) return '…';
  return `${text.slice(0, maxChars - 1)}…`;
}

const MERMAID_SEQ_RESERVED_RE =
  /^(?:end|loop|alt|else|opt|par|and|critical|option|break|rect|note|box|activate|deactivate|autonumber|participant|actor)$/i;

function sanitizeMermaidLabel(raw: string, maxLen = 46): string {
  const cleaned = raw
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/&(?:#?\w+);/g, ' ')
    .replace(/%%/g, ' ')
    .replace(/["`\\]/g, "'")
    .replace(/[\[\](){}<>]/g, ' ')
    .replace(/[;|#]/g, ' ')
    .replace(/&/g, ' and ')
    .replace(/\s+\//g, '/')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return 'Node';
  return truncateText(cleaned, maxLen);
}

function sanitizeMermaidSequenceParticipant(raw: string, maxLen = 38): string {
  const cleaned = raw
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/&(?:#?\w+);/g, ' ')
    .replace(/%%/g, ' ')
    .replace(/["`\\]/g, '')
    .replace(/[\[\](){}<>]/g, ' ')
    .replace(/[;|#:]/g, ' ')
    .replace(/&/g, ' and ')
    .replace(/-+>/g, ' ')
    .replace(/\s+\//g, '/')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return 'Participant';
  const safe = MERMAID_SEQ_RESERVED_RE.test(cleaned) ? `${cleaned}_node` : cleaned;
  return truncateText(safe, maxLen);
}

function sanitizeMermaidSequenceText(raw: string, maxLen = 60): string {
  const cleaned = raw
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/&(?:#?\w+);/g, ' ')
    .replace(/%%/g, ' ')
    .replace(/["`\\]/g, "'")
    .replace(/[\[\](){}<>]/g, ' ')
    .replace(/[;|#]/g, ' ')
    .replace(/:/g, ' ·')
    .replace(/&/g, ' and ')
    .replace(/-+>/g, ' ')
    .replace(/\s+\//g, '/')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return 'call';
  return truncateText(cleaned, maxLen);
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeJsonForScript(data: unknown): string {
  return JSON.stringify(data)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function isNoiseUnit(unit: AngularUnit): boolean {
  if (unit.riskTier === 'noise') return true;
  return unit.files.length > 0 && unit.files.every((f) => f.isNoise);
}

function getPrimaryFilePath(unit: AngularUnit): string {
  const controllerFile = unit.files.find(
    (f) => /\.controller\.ts$/i.test(f.path) && !/\.(?:spec|test)\.[a-z0-9]+$/i.test(f.path),
  );
  if (controllerFile) return normalizePath(controllerFile.path);

  const tsxFile = unit.files.find(
    (f) => /\.(?:tsx|jsx)$/i.test(f.path) && !/\.(?:spec|test)\.[a-z0-9]+$/i.test(f.path),
  );
  if (tsxFile) return normalizePath(tsxFile.path);

  const preferredRoles: Array<ParsedFileDiff['role']> = [
    'component-ts',
    'service',
    'state',
    'guard',
    'interceptor',
    'route',
    'model',
    'constant',
    'directive',
    'pipe',
  ];
  for (const role of preferredRoles) {
    const found = unit.files.find((f) => f.role === role);
    if (found) return normalizePath(found.path);
  }
  const tsNonSpec = unit.files.find(
    (f) => TS_EXT_RE.test(f.path) && !/\.(?:spec|test)\.[a-z0-9]+$/i.test(f.path),
  );
  if (tsNonSpec) return normalizePath(tsNonSpec.path);
  if (unit.files[0]) return normalizePath(unit.files[0].path);
  return normalizePath(unit.basePath);
}

function getCallerSymbol(caller: BlastRadiusCaller): string | undefined {
  const ext = caller as ExtendedCaller;
  const raw = (caller.symbol || ext.symbolName || '').trim();
  return raw || undefined;
}

function getCallerDiagnosticCode(caller: BlastRadiusCaller): string | undefined {
  const ext = caller as ExtendedCaller;
  const direct = (caller.compilerCode || ext.diagnosticCode || '').trim();
  if (direct) return direct;
  if (caller.compilerMessage) {
    const match = caller.compilerMessage.match(COMPILER_CODE_RE);
    if (match) return match[0];
  }
  return undefined;
}

function isCallerBroken(caller: BlastRadiusCaller): boolean {
  if (typeof caller.compilerBroken === 'boolean') {
    return caller.compilerBroken;
  }
  return Boolean(getCallerDiagnosticCode(caller));
}

function buildShortSublabel(filePath: string, fallbackCluster?: string): string {
  if (fallbackCluster && fallbackCluster.trim().length > 0) {
    return fallbackCluster.trim();
  }
  const norm = normalizePath(filePath);
  const dir = path.posix.dirname(norm);
  if (!dir || dir === '.') return 'root';
  const parts = dir.split('/').filter(Boolean);
  return parts.length <= 3 ? parts.join('/') : parts.slice(-3).join('/');
}

function isCrossFeatureRule(ruleId: string): boolean {
  return ruleId === 'arch-cross-feature-import' || ruleId === 'struct-cross-feature-import';
}

// ============================================================================
// 1. Deterministic Layout Validator
// ============================================================================

interface ValidatedNodePos {
  node: ArchitectureGraphNode;
  laneIndex: number;
  rowIndex: number;
  x: number;
  y: number;
  centerY: number;
}

interface CrossLaneEdgeSegment {
  edge: ArchitectureGraphEdge;
  leftLane: number;
  rightLane: number;
  leftRow: number;
  rightRow: number;
  leftX: number;
  leftY: number;
  rightX: number;
  rightY: number;
}

interface SameLaneEdgeSpan {
  edge: ArchitectureGraphEdge;
  laneIndex: number;
  minRow: number;
  maxRow: number;
}

interface PillBox {
  edgeId: string;
  x: number;
  y: number;
  w: number;
  h: number;
  isGutterPlaced: boolean;
  spansMultipleLanes: boolean;
  minLane: number;
  maxLane: number;
}

export function validateDiagramLayout(
  graph: ArchitectureGraph,
): ArchifyDiagramBundle['validation'] {
  const nodes = graph.nodes ?? [];
  const edges = graph.edges ?? [];
  const issues: ArchifyValidationIssue[] = [];

  if (nodes.length === 0) {
    issues.push({
      code: 'EMPTY_GRAPH',
      severity: 'info',
      message: 'Không có đơn vị kiến trúc nào cần hiển thị trong PR này.',
    });
    return {
      valid: true,
      score: 100,
      edgeCrossingsEstimate: 0,
      labelOverlapCount: 0,
      issues,
    };
  }

  // 1. Reconstruct deterministic swimlane layout matching ArchitectureGraphView
  const grouped = new Map<ArchitectureGraphLane, ArchitectureGraphNode[]>();
  for (const lane of LANE_ORDER) {
    grouped.set(lane, []);
  }
  for (const node of nodes) {
    const bucket = grouped.get(node.lane) ?? grouped.get('config-tests')!;
    bucket.push(node);
  }

  const activeLanes = LANE_ORDER.filter((lane) => (grouped.get(lane)?.length ?? 0) > 0);
  const posByNodeId = new Map<string, ValidatedNodePos>();
  const nodesByLaneIndex = new Map<number, ValidatedNodePos[]>();

  activeLanes.forEach((lane, laneIndex) => {
    const laneNodes = [...(grouped.get(lane) ?? [])].sort(
      (a, b) =>
        b.compilerErrorCount - a.compilerErrorCount ||
        Number(b.hasCircular) - Number(a.hasCircular) ||
        Number(b.hasBlastRadius) - Number(a.hasBlastRadius) ||
        RISK_ORDER[a.riskTier] - RISK_ORDER[b.riskTier] ||
        b.riskScore - a.riskScore ||
        b.findingCount - a.findingCount ||
        a.label.localeCompare(b.label) ||
        a.id.localeCompare(b.id),
    );

    const laneX = CANVAS_PAD_X + laneIndex * (LANE_W + LANE_GAP);
    const positioned: ValidatedNodePos[] = laneNodes.map((node, rowIndex) => {
      const x = laneX + LANE_PAD_X;
      const y = CANVAS_PAD_Y + LANE_HEADER_H + LANE_PAD_TOP + rowIndex * (NODE_H + NODE_GAP_Y);
      const pos: ValidatedNodePos = {
        node,
        laneIndex,
        rowIndex,
        x,
        y,
        centerY: y + NODE_H / 2,
      };
      posByNodeId.set(node.id, pos);
      return pos;
    });
    nodesByLaneIndex.set(laneIndex, positioned);
  });

  // 2. Analyze edges: fan-out, crossings, pill boxes, cross-lane blast-radius
  const outDegree = new Map<string, number>();
  const pairCounts = new Map<string, number>();
  const pairSeen = new Map<string, number>();
  for (const edge of edges) {
    if (!posByNodeId.has(edge.source) || !posByNodeId.has(edge.target)) continue;
    outDegree.set(edge.source, (outDegree.get(edge.source) ?? 0) + 1);
    if (edge.bidirectional) {
      outDegree.set(edge.target, (outDegree.get(edge.target) ?? 0) + 1);
    }
    const pairKey = [edge.source, edge.target].sort().join('|');
    pairCounts.set(pairKey, (pairCounts.get(pairKey) ?? 0) + 1);
  }

  const crossLaneSegments: CrossLaneEdgeSegment[] = [];
  const sameLaneSpans: SameLaneEdgeSpan[] = [];
  const pillBoxes: PillBox[] = [];
  let crossLaneBlastCount = 0;

  // Deduplicate left-to-right blast-radius gutter pills per (target, pillText) to mirror renderer exactly
  const gutterBucketsByTarget = new Map<
    string,
    Map<string, { text: string; count: number; maxLane: number; minLane: number; spansMulti: boolean }>
  >();

  for (const edge of edges) {
    const src = posByNodeId.get(edge.source);
    const tgt = posByNodeId.get(edge.target);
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
      y1 = src.centerY + spreadOffset;
      x2 = tgt.x + NODE_W;
      y2 = tgt.centerY + spreadOffset;
      const vDist = Math.abs(y2 - y1);
      const bulge = 32 + Math.min(34, vDist * 0.14) + Math.abs(spreadOffset);
      cx1 = x1 + bulge;
      cy1 = y1;
      cx2 = x2 + bulge;
      cy2 = y2;

      if (src.rowIndex !== tgt.rowIndex) {
        sameLaneSpans.push({
          edge,
          laneIndex: src.laneIndex,
          minRow: Math.min(src.rowIndex, tgt.rowIndex),
          maxRow: Math.max(src.rowIndex, tgt.rowIndex),
        });
      }
    } else if (src.laneIndex < tgt.laneIndex) {
      x1 = src.x + NODE_W;
      y1 = src.centerY + spreadOffset;
      x2 = tgt.x;
      y2 = tgt.centerY + spreadOffset;
      const dx = Math.max(42, (x2 - x1) * 0.42);
      const laneSpan = tgt.laneIndex - src.laneIndex;
      const arcLift = laneSpan > 1 ? -Math.min(34, (laneSpan - 1) * 16) : 0;
      cx1 = x1 + dx;
      cy1 = y1 + arcLift;
      cx2 = x2 - dx;
      cy2 = y2 + arcLift;

      crossLaneSegments.push({
        edge,
        leftLane: src.laneIndex,
        rightLane: tgt.laneIndex,
        leftRow: src.rowIndex,
        rightRow: tgt.rowIndex,
        leftX: x1,
        leftY: y1,
        rightX: x2,
        rightY: y2,
      });
    } else {
      x1 = src.x;
      y1 = src.centerY + spreadOffset;
      x2 = tgt.x + NODE_W;
      y2 = tgt.centerY + spreadOffset;
      const dx = Math.max(42, (x1 - x2) * 0.42);
      const laneSpan = src.laneIndex - tgt.laneIndex;
      const arcDrop = laneSpan > 1 ? Math.min(34, (laneSpan - 1) * 16) : 10;
      cx1 = x1 - dx;
      cy1 = y1 + arcDrop;
      cx2 = x2 + dx;
      cy2 = y2 + arcDrop;

      crossLaneSegments.push({
        edge,
        leftLane: tgt.laneIndex,
        rightLane: src.laneIndex,
        leftRow: tgt.rowIndex,
        rightRow: src.rowIndex,
        leftX: x2,
        leftY: y2,
        rightX: x1,
        rightY: y1,
      });
    }

    const spansMultipleLanes = Math.abs(tgt.laneIndex - src.laneIndex) > 1;
    const isGutterPlaced = edge.kind === 'blast-radius' && src.laneIndex < tgt.laneIndex;
    if (isGutterPlaced && spansMultipleLanes) {
      crossLaneBlastCount++;
    }

    let pillText: string | null = null;
    if (edge.kind === 'circular') {
      pillText = 'Circular ↻';
    } else if (edge.kind === 'blast-radius') {
      pillText = edge.diagnosticCode ?? (edge.label ? truncateText(edge.label, 9) : null);
    }

    if (pillText) {
      if (isGutterPlaced) {
        let tgtBuckets = gutterBucketsByTarget.get(edge.target);
        if (!tgtBuckets) {
          tgtBuckets = new Map();
          gutterBucketsByTarget.set(edge.target, tgtBuckets);
        }
        const existing = tgtBuckets.get(pillText);
        if (existing) {
          existing.count += 1;
          existing.spansMulti = existing.spansMulti || spansMultipleLanes;
        } else {
          tgtBuckets.set(pillText, {
            text: pillText,
            count: 1,
            minLane: Math.min(src.laneIndex, tgt.laneIndex),
            maxLane: Math.max(src.laneIndex, tgt.laneIndex),
            spansMulti: spansMultipleLanes,
          });
        }
        continue;
      }

      const t = 0.5;
      const mt = 1 - t;
      const bezierX =
        mt * mt * mt * x1 + 3 * mt * mt * t * cx1 + 3 * mt * t * t * cx2 + t * t * t * x2;
      const bezierY =
        mt * mt * mt * y1 + 3 * mt * mt * t * cy1 + 3 * mt * t * t * cy2 + t * t * t * y2;
      const pillW = Math.max(46, pillText.length * 5.8 + 14);
      const pillH = 18;

      pillBoxes.push({
        edgeId: edge.id,
        x: bezierX,
        y: bezierY,
        w: pillW,
        h: pillH,
        isGutterPlaced: false,
        spansMultipleLanes,
        minLane: Math.min(src.laneIndex, tgt.laneIndex),
        maxLane: Math.max(src.laneIndex, tgt.laneIndex),
      });
    }
  }

  for (const [targetId, bucketMap] of gutterBucketsByTarget.entries()) {
    const tgt = posByNodeId.get(targetId);
    if (!tgt) continue;
    const buckets = Array.from(bucketMap.values());
    buckets.forEach((b, idx) => {
      const displayText = b.count > 1 ? `${truncateText(b.text, 7)} ×${b.count}` : truncateText(b.text, 9);
      const pillW = Math.min(68, Math.max(44, displayText.length * 5.6 + 12));
      const pillH = 18;
      const staggerY = buckets.length > 1 ? (idx - (buckets.length - 1) / 2) * 20 : 0;
      const labelX = tgt.x - pillW / 2 - 10;
      const labelY = tgt.centerY + staggerY;
      pillBoxes.push({
        edgeId: `gutter-${targetId}-${idx}`,
        x: labelX,
        y: labelY,
        w: pillW,
        h: pillH,
        isGutterPlaced: true,
        spansMultipleLanes: b.spansMulti,
        minLane: b.minLane,
        maxLane: b.maxLane,
      });
    });
  }

  // 3. Deterministic edge crossing estimate via bipartite inversions + overlapping multi-lane corridors
  let edgeCrossingsEstimate = 0;

  for (let i = 0; i < crossLaneSegments.length; i++) {
    const a = crossLaneSegments[i];
    for (let j = i + 1; j < crossLaneSegments.length; j++) {
      const b = crossLaneSegments[j];

      if (a.leftLane === b.leftLane && a.rightLane === b.rightLane) {
        // Exact Sugiyama bipartite inversion count
        const leftDiff = a.leftRow - b.leftRow;
        const rightDiff = a.rightRow - b.rightRow;
        if (leftDiff * rightDiff < 0) {
          edgeCrossingsEstimate++;
        }
        continue;
      }

      // Non-adjacent / overlapping corridor check using linear interpolation across shared horizontal span
      const sharedLeftLane = Math.max(a.leftLane, b.leftLane);
      const sharedRightLane = Math.min(a.rightLane, b.rightLane);
      if (sharedLeftLane >= sharedRightLane) continue;

      const xA = Math.max(a.leftX, b.leftX);
      const xB = Math.min(a.rightX, b.rightX);
      if (xB <= xA) continue;

      const interpY = (seg: CrossLaneEdgeSegment, x: number): number => {
        const span = seg.rightX - seg.leftX;
        if (span <= 0) return seg.leftY;
        const frac = (x - seg.leftX) / span;
        return seg.leftY + (seg.rightY - seg.leftY) * frac;
      };

      const dA = interpY(a, xA) - interpY(b, xA);
      const dB = interpY(a, xB) - interpY(b, xB);
      if (dA * dB < 0) {
        edgeCrossingsEstimate++;
      }
    }
  }

  // Same-lane arc interleaving crossings
  for (let i = 0; i < sameLaneSpans.length; i++) {
    const a = sameLaneSpans[i];
    for (let j = i + 1; j < sameLaneSpans.length; j++) {
      const b = sameLaneSpans[j];
      if (a.laneIndex !== b.laneIndex) continue;
      if (
        (a.minRow < b.minRow && b.minRow < a.maxRow && a.maxRow < b.maxRow) ||
        (b.minRow < a.minRow && a.minRow < b.maxRow && b.maxRow < a.maxRow)
      ) {
        edgeCrossingsEstimate++;
      }
    }
  }

  // 4. Pill label overlap detection (pill-to-pill + non-gutter pill-to-intermediate-card)
  let labelOverlapCount = 0;

  for (let i = 0; i < pillBoxes.length; i++) {
    const p1 = pillBoxes[i];
    for (let j = i + 1; j < pillBoxes.length; j++) {
      const p2 = pillBoxes[j];
      const dx = Math.abs(p1.x - p2.x);
      const dy = Math.abs(p1.y - p2.y);
      if (dx < (p1.w + p2.w) / 2 + 4 && dy < (p1.h + p2.h) / 2 + 2) {
        labelOverlapCount++;
      }
    }

    // Check pill-to-card overlap (including gutter pills against adjacent/target lane cards!)
    let hitsCard = false;
    const laneStart = p1.isGutterPlaced ? Math.max(0, p1.maxLane - 1) : p1.minLane + 1;
    const laneEnd = p1.isGutterPlaced ? p1.maxLane : p1.maxLane - 1;
    if (p1.isGutterPlaced || p1.spansMultipleLanes) {
      for (let laneIdx = laneStart; laneIdx <= laneEnd; laneIdx++) {
        const laneNodes = nodesByLaneIndex.get(laneIdx) ?? [];
        for (const nPos of laneNodes) {
          const overlapsX = p1.x + p1.w / 2 > nPos.x && p1.x - p1.w / 2 < nPos.x + NODE_W;
          const overlapsY = p1.y + p1.h / 2 > nPos.y && p1.y - p1.h / 2 < nPos.y + NODE_H;
          if (overlapsX && overlapsY) {
            hitsCard = true;
            break;
          }
        }
        if (hitsCard) break;
      }
      if (hitsCard) {
        labelOverlapCount++;
      }
    }
  }

  // 5. Emit deterministic diagnostic issues
  const nodeById = new Map<string, ArchitectureGraphNode>(nodes.map((n) => [n.id, n]));

  const circularEdges = edges.filter((e) => e.kind === 'circular');
  const extStats = graph.stats as ArchitectureGraphStatsExtended;
  const circularCycleTotal =
    extStats.circularCycleCount ?? graph.stats.circularEdgeCount ?? circularEdges.length;
  if (circularEdges.length > 0 || circularCycleTotal > 0) {
    const samplePairs = circularEdges
      .slice(0, 3)
      .map((e) => {
        const s = nodeById.get(e.source)?.label ?? e.source;
        const t = nodeById.get(e.target)?.label ?? e.target;
        return `${s} ${e.bidirectional ? '⇄' : '→'} ${t}`;
      })
      .join(', ');
    issues.push({
      code: 'CIRCULAR_DEPENDENCY',
      severity: 'warning',
      message: `Phát hiện ${circularCycleTotal} vòng lặp phụ thuộc (Circular)${samplePairs ? `: ${samplePairs}${circularEdges.length > 3 ? '…' : ''}` : ''}.`,
    });
  }

  const hubNodes = nodes
    .map((node) => ({ node, out: outDegree.get(node.id) ?? 0 }))
    .filter((entry) => entry.out > HIGH_FANOUT_THRESHOLD)
    .sort((a, b) => b.out - a.out || a.node.label.localeCompare(b.node.label));

  for (const hub of hubNodes.slice(0, 4)) {
    issues.push({
      code: 'HIGH_FANOUT_HUB',
      severity: 'warning',
      message: `Node hub "${hub.node.label}" có ${hub.out} cạnh đi ra (> ${HIGH_FANOUT_THRESHOLD}) — dễ tạo nút thắt phụ thuộc; nên bật bộ lọc hoặc tách trách nhiệm.`,
    });
  }

  if (graph.stats.crossFeatureEdgeCount > 0) {
    issues.push({
      code: 'CROSS_FEATURE_COUPLING',
      severity: 'warning',
      message: `Có ${graph.stats.crossFeatureEdgeCount} cạnh import chéo giữa các feature — nên đưa contract dùng chung về shared/.`,
    });
  }

  if (crossLaneBlastCount > 0) {
    issues.push({
      code: 'CROSS_LANE_BLAST_RADIUS',
      severity: 'info',
      message: `Có ${crossLaneBlastCount} cạnh Blast Radius vượt nhiều làn; pill nhãn đã được neo vào rãnh trống sát đích để tránh đè lên thẻ trung gian.`,
      resolvedByLayout: true,
    });
  }

  if (graph.stats.omittedPrUnits > 0) {
    issues.push({
      code: 'OMITTED_LOW_RISK_UNITS',
      severity: 'info',
      message: `Đã tự động ẩn ${graph.stats.omittedPrUnits} đơn vị rủi ro thấp (giữ lại top ${graph.stats.prNodeCount} node) để đảm bảo sơ đồ rõ nét.`,
      resolvedByLayout: true,
    });
  }

  const renderedExternalNodes = nodes.filter((n) => n.isExternal).length;
  const totalExternalNodes =
    extStats.totalExternalImpactCount ?? graph.stats.externalImpactCount;
  const omittedExternals =
    extStats.omittedExternalNodes ??
    Math.max(0, totalExternalNodes - renderedExternalNodes);
  if (omittedExternals > 0) {
    issues.push({
      code: 'OMITTED_EXTERNAL_NODES',
      severity: 'info',
      message: `Hiển thị top ${renderedExternalNodes}/${totalExternalNodes} file ngoài PR (ẩn ${omittedExternals} caller ít ưu tiên hơn) để giữ sơ đồ gọn gàng.`,
      resolvedByLayout: true,
    });
  }

  // 6. Compute deterministic 0..100 Diagram Layout Clarity score
  // Architectural PR insights (CIRCULAR_DEPENDENCY, CROSS_FEATURE_COUPLING, HIGH_FANOUT_HUB)
  // are preserved in `issues` for reviewer visibility, but do NOT penalize diagram layout clarity.
  // Resolved-by-layout items (`resolvedByLayout: true`) also incur zero penalty.
  const extremeCrossingExcess = Math.max(
    0,
    edgeCrossingsEstimate - Math.max(35, Math.round(edges.length * 1.4)),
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
    });
  }

  if (labelOverlapCount > 0) {
    issues.push({
      code: 'LABEL_OVERLAP',
      severity: 'warning',
      message: `Phát hiện ${labelOverlapCount} vị trí nhãn cạnh đứng sát nhau ở làn đích; có thể dùng bộ lọc loại cạnh để tách nhãn.`,
    });
  }

  const overlapPenalty = Math.min(28, labelOverlapCount * 7);
  const densityPenalty = Math.min(6, Math.max(0, Math.floor((nodes.length - 44) / 2)));
  const rawScore = 100 - crossingPenalty - overlapPenalty - densityPenalty;

  const score = Math.max(0, Math.min(100, Math.round(rawScore)));

  return {
    valid: score >= 70,
    score,
    edgeCrossingsEstimate,
    labelOverlapCount,
    issues,
  };
}

// ============================================================================
// 2. Sequence / Data Flow Diagram Extractor
// ============================================================================

interface NumberedCodeLine {
  line: number;
  text: string;
  isAdded: boolean;
}

interface CandidateSequenceStep {
  fromId: string;
  toId: string;
  label: string;
  detail?: string;
  kind: ArchifySequenceStep['kind'];
  filePath?: string;
  line?: number;
  diagnosticCode?: string;
  priority: number;
  phase: number;
}

function collectNumberedLines(file: ParsedFileDiff): {
  changedLines: NumberedCodeLine[];
  allLines: NumberedCodeLine[];
} {
  const changedLines: NumberedCodeLine[] = [];
  const seenHunkLine = new Set<number>();

  for (const hunk of file.hunks) {
    for (const line of hunk.lines) {
      if ((line.type === 'add' || line.type === 'context') && line.newLineNumber !== null && line.newLineNumber > 0) {
        if (!seenHunkLine.has(line.newLineNumber)) {
          seenHunkLine.add(line.newLineNumber);
          changedLines.push({
            line: line.newLineNumber,
            text: line.content,
            isAdded: line.type === 'add',
          });
        }
      }
    }
  }

  if (file.newContent) {
    const split = file.newContent.split(/\r?\n/);
    const allLines: NumberedCodeLine[] = split.map((text, idx) => ({
      line: idx + 1,
      text,
      isAdded: seenHunkLine.has(idx + 1),
    }));
    return {
      changedLines: changedLines.length > 0 ? changedLines : allLines,
      allLines,
    };
  }

  return { changedLines, allLines: changedLines };
}

function extractFieldTypeMap(lines: NumberedCodeLine[]): Map<string, string> {
  const map = new Map<string, string>();
  const fullText = lines.map((l) => l.text).join('\n');

  const recordType = (field: string, typeName: string | undefined): void => {
    const cleanField = field.trim();
    const cleanType = typeName?.trim();
    if (!cleanField || !cleanType) return;
    if (!map.has(cleanField)) {
      map.set(cleanField, cleanType);
    }
  };

  // 1. AST-based extraction for complete TypeScript files / class declarations
  try {
    const sf = ts.createSourceFile('snippet.ts', fullText, ts.ScriptTarget.Latest, false, ts.ScriptKind.TS);
    const visit = (node: ts.Node): void => {
      if (ts.isPropertyDeclaration(node) && ts.isIdentifier(node.name)) {
        const fieldName = node.name.text;
        // e.g. `private api = inject(BaseApiService)` / `inject(Router, { optional: true })` / `inject<ApiConfig>(API_CONFIG)`
        if (node.initializer && ts.isCallExpression(node.initializer)) {
          const expr = node.initializer.expression;
          if (ts.isIdentifier(expr) && expr.text === 'inject') {
            const firstArg = node.initializer.arguments[0];
            const firstArgName = firstArg && ts.isIdentifier(firstArg) ? firstArg.text : undefined;
            const typeArg = node.initializer.typeArguments?.[0];
            const typeArgName =
              typeArg && ts.isTypeReferenceNode(typeArg) && ts.isIdentifier(typeArg.typeName)
                ? typeArg.typeName.text
                : undefined;
            const explicitTypeName =
              node.type && ts.isTypeReferenceNode(node.type) && ts.isIdentifier(node.type.typeName)
                ? node.type.typeName.text
                : undefined;
            // Prefer explicit class name (not ALL_CAPS InjectionToken) when available
            const chosen =
              firstArgName && !/^[A-Z0-9_]+$/.test(firstArgName)
                ? firstArgName
                : (explicitTypeName ?? typeArgName ?? firstArgName);
            recordType(fieldName, chosen);
          }
        }
        if (node.type && ts.isTypeReferenceNode(node.type) && ts.isIdentifier(node.type.typeName)) {
          recordType(fieldName, node.type.typeName.text);
        }
      } else if (ts.isParameter(node) && ts.isIdentifier(node.name)) {
        if (node.type && ts.isTypeReferenceNode(node.type) && ts.isIdentifier(node.type.typeName)) {
          recordType(node.name.text, node.type.typeName.text);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  } catch {
    // Fall through to resilient regex fallback for partial diff hunks
  }

  // 2. Regex fallback for partial diff hunks missing enclosing class wrapper
  // Supports `inject(Svc)`, `inject(Svc, { optional: true })`, `inject<T>(TOKEN)`, `inject<T>(Svc, opts)`
  const injectRe = new RegExp(
    `(?:private|public|protected|readonly|\\s)+(\\w+)\\s*(?::\\s*([A-Z][\\w$]*)\\s*)?=\\s*inject\\s*(?:${NESTED_GENERIC_PAT})?\\s*\\(\\s*([A-Z][\\w$]*)`,
    'g',
  );
  let m: RegExpExecArray | null;
  while ((m = injectRe.exec(fullText)) !== null) {
    const fieldName = m[1];
    const explicitType = m[2];
    const tokenArg = m[3];
    const chosen =
      tokenArg && !/^[A-Z0-9_]+$/.test(tokenArg) ? tokenArg : (explicitType ?? tokenArg);
    recordType(fieldName, chosen);
  }

  // Also capture `inject<MyType>(TOKEN)` generic argument when token is ALL_CAPS
  const injectGenericRe =
    /(?:private|public|protected|readonly|\s)+(\w+)\s*=\s*inject\s*<\s*([A-Z][\w$]*)[^<>]*>\s*\(/g;
  while ((m = injectGenericRe.exec(fullText)) !== null) {
    recordType(m[1], m[2]);
  }

  // Constructor parameters with visibility or @Inject(...) decorator (even without private/public/protected)
  const ctorParamRe =
    /(?:@Inject\s*\([^)]*\)\s*(?:(?:private|public|protected)\s+)?|(?:private|public|protected)\s+)(?:readonly\s+)?(\w+)\s*:\s*([A-Z][\w$]*)/g;
  while ((m = ctorParamRe.exec(fullText)) !== null) {
    recordType(m[1], m[2]);
  }

  return map;
}

function inferSequenceRole(unit: AngularUnit, primaryFilePath: string): ArchifySequenceParticipant['role'] {
  const lowerPath = primaryFilePath.toLowerCase();
  const lowerName = unit.name.toLowerCase();

  if (
    unit.kind === 'routing-auth' ||
    unit.files.some((f) => f.role === 'route' || f.role === 'guard' || f.role === 'interceptor') ||
    /(?:\.routes?\.|\.guard\.|\.interceptor\.)/i.test(lowerPath) ||
    /(?:routes?|guard|interceptor)$/i.test(lowerName)
  ) {
    return 'route';
  }

  if (
    unit.kind === 'component-triplet' ||
    unit.files.some((f) => f.role === 'component-ts' || f.role === 'component-html' || f.role === 'directive') ||
    /\.component\./i.test(lowerPath) ||
    /\.(?:tsx|jsx)$/i.test(lowerPath)
  ) {
    return 'ui';
  }

  if (
    unit.files.some((f) => f.role === 'state') ||
    /(?:\.store\.|\.state\.|\/store\/|\/state\/)/i.test(lowerPath) ||
    /(?:store|state)$/i.test(lowerName)
  ) {
    return 'state';
  }

  if (
    /(?:base[-_]?api|api[-_]?client|api[-_]?gateway|http[-_]?client)/i.test(lowerName) ||
    /(?:base-api|api-client|api-gateway)\.service/i.test(lowerPath) ||
    /\.controller\.ts$/i.test(lowerPath) ||
    /controller$/i.test(lowerName) ||
    unit.files.some((f) => /\.controller\.ts$/i.test(f.path))
  ) {
    return 'api';
  }

  if (
    unit.kind === 'service' ||
    unit.files.some((f) => f.role === 'service') ||
    /\.service\./i.test(lowerPath) ||
    /service$/i.test(lowerName)
  ) {
    return 'service';
  }

  return 'service';
}

function extractCalledMethodFromCaller(caller: BlastRadiusCaller, unitName: string): string | undefined {
  if (caller.snippet) {
    const memberCall = caller.snippet.match(MEMBER_CALL_RE);
    if (memberCall?.[1]) return memberCall[1];
    const fnCall = caller.snippet.match(FN_CALL_RE);
    if (fnCall?.[1] && !/^(?:if|for|while|switch|return|new|super|catch)$/.test(fnCall[1])) {
      return fnCall[1];
    }
  }
  const sym = getCallerSymbol(caller);
  if (sym && sym !== unitName) return sym;
  return undefined;
}

function summarizeArgs(rawArgs: string, maxLen = 24): string {
  const cleaned = rawArgs.replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  return truncateText(cleaned, maxLen);
}

function buildSequenceMermaid(
  participants: ArchifySequenceParticipant[],
  steps: ArchifySequenceStep[],
): string {
  if (participants.length === 0) {
    return 'sequenceDiagram\n  Note over App: No execution flows detected';
  }

  const lines: string[] = ['sequenceDiagram'];
  const aliasById = new Map<string, string>();
  const usedAliases = new Set<string>();

  for (const participant of participants) {
    const base = `p_${makeSlug(participant.label || participant.id, 24).replace(/-/g, '_')}`;
    let alias = base;
    let counter = 2;
    while (usedAliases.has(alias)) {
      alias = `${base}_${counter++}`;
    }
    usedAliases.add(alias);
    aliasById.set(participant.id, alias);
    lines.push(`  participant ${alias} as ${sanitizeMermaidSequenceParticipant(participant.label, 38)}`);
  }

  if (steps.length === 0) {
    const firstAlias = aliasById.get(participants[0].id)!;
    lines.push(
      `  Note over ${firstAlias}: ${sanitizeMermaidSequenceText('Structural change only · no direct runtime call in diff', 64)}`,
    );
    return lines.join('\n');
  }

  for (const step of steps) {
    const fromAlias = aliasById.get(step.fromId);
    const toAlias = aliasById.get(step.toId);
    if (!fromAlias || !toAlias) continue;

    const arrow =
      step.kind === 'broken' || step.kind === 'circular'
        ? '-x'
        : step.kind === 'signal'
          ? '-->>'
          : '->>';

    const labelBase =
      step.diagnosticCode && !step.label.includes(step.diagnosticCode)
        ? `${step.label} · ${step.diagnosticCode}`
        : step.label;
    const safeMsg = sanitizeMermaidSequenceText(labelBase, 64);
    lines.push(`  ${fromAlias}${arrow}${toAlias}: ${safeMsg}`);
  }

  return lines.join('\n');
}

function buildSequenceDiagram(
  run: ReviewRun,
  graph: ArchitectureGraph,
): ArchifyDiagramBundle['sequence'] {
  const allUnits = run.units ?? [];
  const nonNoiseUnits = allUnits.filter((u) => !isNoiseUnit(u));
  const reviewableUnits =
    nonNoiseUnits.length >= MIN_NON_NOISE_THRESHOLD ? nonNoiseUnits : allUnits;

  const participantCatalog = new Map<string, ArchifySequenceParticipant>();
  const unitByParticipantId = new Map<string, AngularUnit>();
  const participantIdByUnitId = new Map<string, string>();
  const participantIdByClassName = new Map<string, string>();
  const participantIdByGraphNodeId = new Map<string, string>();
  const participantIdByPath = new Map<string, string>();

  // 1. Register PR units in participant catalog
  for (const unit of reviewableUnits) {
    const primaryFilePath = getPrimaryFilePath(unit);
    const pid = `seq-unit-${unit.id}`;
    const role = inferSequenceRole(unit, primaryFilePath);
    const participant: ArchifySequenceParticipant = {
      id: pid,
      label: unit.name,
      sublabel: buildShortSublabel(primaryFilePath, unit.featureCluster),
      role,
      filePath: primaryFilePath,
      unitId: unit.id,
      riskTier: unit.riskTier,
    };

    participantCatalog.set(pid, participant);
    unitByParticipantId.set(pid, unit);
    participantIdByUnitId.set(unit.id, pid);
    participantIdByClassName.set(unit.name.toLowerCase(), pid);

    for (const file of unit.files) {
      const norm = normalizePath(file.path).toLowerCase();
      participantIdByPath.set(norm, pid);
      participantIdByPath.set(stripCodeExtension(norm), pid);
      const base = stripCodeExtension(path.posix.basename(norm));
      if (base && !participantIdByPath.has(base)) {
        participantIdByPath.set(base, pid);
      }
      // Also index exported class names declared inside the file
      const { allLines } = collectNumberedLines(file);
      for (const l of allLines) {
        const clsMatch = l.text.match(/\bexport\s+class\s+([A-Z][\w$]*)\b/);
        if (clsMatch?.[1]) {
          participantIdByClassName.set(clsMatch[1].toLowerCase(), pid);
        }
      }
    }
  }

  // Link architecture graph nodes (including external nodes) to participant IDs
  const externalParticipantByPath = new Map<string, string>();
  for (const node of graph.nodes) {
    if (!node.isExternal && node.unitId && participantIdByUnitId.has(node.unitId)) {
      participantIdByGraphNodeId.set(node.id, participantIdByUnitId.get(node.unitId)!);
    } else if (node.isExternal) {
      const norm = normalizePath(node.filePath);
      const extPid = `seq-ext-${makeSlug(norm, 28)}-${shortPathHash(norm)}`;
      if (!participantCatalog.has(extPid)) {
        participantCatalog.set(extPid, {
          id: extPid,
          label: node.label,
          sublabel: node.sublabel,
          role: 'external',
          filePath: norm,
          riskTier: node.riskTier,
        });
      }
      externalParticipantByPath.set(norm, extPid);
      participantIdByGraphNodeId.set(node.id, extPid);
    }
  }

  // Pre-build circular pair lookup from architecture graph (respect directed vs bidirectional!)
  const circularPairKeys = new Set<string>();
  const circularEdges: Array<{ aId: string; bId: string; edge: ArchitectureGraphEdge }> = [];
  for (const edge of graph.edges) {
    if (edge.kind !== 'circular') continue;
    const aId = participantIdByGraphNodeId.get(edge.source);
    const bId = participantIdByGraphNodeId.get(edge.target);
    if (!aId || !bId || aId === bId) continue;
    circularPairKeys.add(`${aId}->${bId}`);
    if (edge.bidirectional) {
      circularPairKeys.add(`${bId}->${aId}`);
    }
    circularEdges.push({ aId, bId, edge });
  }

  // Synthetic participants (only materialized if actually referenced by a selected step)
  const ensureSyntheticApi = (endpointHint?: string): string => {
    if (!participantCatalog.has(SYNTHETIC_API_ID)) {
      participantCatalog.set(SYNTHETIC_API_ID, {
        id: SYNTHETIC_API_ID,
        label: 'Backend REST API',
        sublabel: endpointHint ? endpointHint : '/api/v1/*',
        role: 'api',
        riskTier: 'medium',
      });
    }
    return SYNTHETIC_API_ID;
  };

  const ensureSyntheticState = (hasRiskyWrite: boolean): string => {
    const existing = participantCatalog.get(SYNTHETIC_STATE_ID);
    if (!existing) {
      participantCatalog.set(SYNTHETIC_STATE_ID, {
        id: SYNTHETIC_STATE_ID,
        label: 'Reactive State',
        sublabel: 'Signals · BehaviorSubject',
        role: 'state',
        riskTier: hasRiskyWrite ? 'high' : 'low',
      });
    } else if (hasRiskyWrite && RISK_ORDER.high < RISK_ORDER[existing.riskTier]) {
      existing.riskTier = 'high';
    }
    return SYNTHETIC_STATE_ID;
  };

  // Only treat true route-definition units (not guards/interceptors) as primaryRoutePid for router.navigate()
  const primaryRoutePid = Array.from(participantCatalog.values())
    .filter((p) => {
      if (p.role !== 'route') return false;
      const unit = unitByParticipantId.get(p.id);
      if (unit && unit.files.some((f) => f.role === 'route')) return true;
      return Boolean(p.filePath && /\.routes?\./i.test(p.filePath));
    })
    .sort((a, b) => RISK_ORDER[a.riskTier] - RISK_ORDER[b.riskTier] || a.label.localeCompare(b.label))[0]
    ?.id;

  // Map unit importance from graph nodes for deterministic scoring
  const nodeScoreByPid = new Map<string, number>();
  for (const node of graph.nodes) {
    const pid = participantIdByGraphNodeId.get(node.id);
    if (!pid) continue;
    const score =
      node.riskScore +
      node.compilerErrorCount * 35 +
      (node.hasCircular ? 60 : 0) +
      (node.hasBlastRadius ? 45 : 0) +
      node.criticalCount * 20;
    nodeScoreByPid.set(pid, Math.max(nodeScoreByPid.get(pid) ?? 0, score));
  }

  const candidates: CandidateSequenceStep[] = [];
  const emittedCircularDirected = new Set<string>();

  const pushCandidate = (step: CandidateSequenceStep): void => {
    if (!participantCatalog.has(step.fromId) || !participantCatalog.has(step.toId)) return;
    candidates.push(step);
  };

  // 2. Scan code hunks & content across reviewable units for real execution steps
  const sortedUnitsForScan = [...reviewableUnits].sort(
    (a, b) =>
      b.riskScore - a.riskScore ||
      b.findingCounts.total - a.findingCounts.total ||
      a.id.localeCompare(b.id),
  );

  for (const unit of sortedUnitsForScan) {
    const fromPid = participantIdByUnitId.get(unit.id);
    if (!fromPid) continue;
    const fromParticipant = participantCatalog.get(fromPid)!;
    const unitBonus = Math.min(80, Math.round((nodeScoreByPid.get(fromPid) ?? unit.riskScore) * 0.4));
    const isDataContractUnit = unit.kind === 'constant-file' || unit.kind === 'model-file';

    // 2a. Broken / affected external blast-radius callers targeting this unit (strictly per unit-caller pair!)
    const externalCallers = (unit.blastRadius ?? [])
      .filter((c) => !c.inPr)
      .sort(
        (a, b) =>
          Number(isCallerBroken(b)) - Number(isCallerBroken(a)) ||
          a.filePath.localeCompare(b.filePath) ||
          a.line - b.line,
      );

    for (const caller of externalCallers) {
      const normCaller = normalizePath(caller.filePath);
      if (!normCaller) continue;

      let extPid = externalParticipantByPath.get(normCaller);
      const broken = isCallerBroken(caller);
      const diagCode = broken ? getCallerDiagnosticCode(caller) : undefined;

      if (!extPid) {
        extPid = `seq-ext-${makeSlug(normCaller, 28)}-${shortPathHash(normCaller)}`;
        if (!participantCatalog.has(extPid)) {
          participantCatalog.set(extPid, {
            id: extPid,
            label: path.posix.basename(normCaller) || normCaller,
            sublabel: buildShortSublabel(normCaller),
            role: 'external',
            filePath: normCaller,
            riskTier: broken ? 'critical' : 'high',
          });
        }
        externalParticipantByPath.set(normCaller, extPid);
      }

      const calledMethod = extractCalledMethodFromCaller(caller, unit.name);
      const sym = getCallerSymbol(caller);
      const callLabel = isDataContractUnit
        ? `imports ${sym || unit.name}`
        : calledMethod
          ? `${calledMethod}()`
          : `${sym || 'call'}()`;
      pushCandidate({
        fromId: extPid,
        toId: fromPid,
        label: broken
          ? `${callLabel}${diagCode ? ` · ${diagCode}` : ' · TS Error'}`
          : `uses ${callLabel}`,
        detail: caller.compilerMessage || caller.snippet || undefined,
        kind: broken ? 'broken' : 'call',
        filePath: normCaller,
        line: caller.line > 0 ? caller.line : undefined,
        diagnosticCode: diagCode,
        priority: broken ? (isDataContractUnit ? 720 : 960) + unitBonus : 620 + unitBonus,
        phase: broken ? 4 : 3,
      });
    }

    // 2b. Scan .ts and .html files in this unit
    for (const file of unit.files) {
      if (file.status === 'deleted' || file.isBinary) continue;
      const normFile = normalizePath(file.path);

      if (TS_EXT_RE.test(normFile)) {
        const { changedLines, allLines } = collectNumberedLines(file);
        const fieldTypeMap = extractFieldTypeMap(allLines);
        const lineTextByNumber = new Map<number, string>(allLines.map((l) => [l.line, l.text]));

        // Route file parsing: path -> canActivate -> component
        if (fromParticipant.role === 'route') {
          let pendingPath: string | null = null;
          let pendingGuards: string | null = null;

          for (const entry of changedLines) {
            const pathMatch = entry.text.match(/\bpath\s*:\s*['"]([^'"]*)['"]/);
            if (pathMatch) {
              pendingPath = pathMatch[1];
              pendingGuards = null;
            }
            const guardMatch = entry.text.match(/\bcanActivate\s*:\s*\[([^\]]*)\]/);
            if (guardMatch) {
              pendingGuards = guardMatch[1].replace(/\s+/g, ' ').trim();
            }
            const compMatch =
              entry.text.match(/\bcomponent\s*:\s*([A-Z][\w$]*)/) ??
              entry.text.match(/then\(\s*\(?\w+\)?\s*=>\s*\w+\.([A-Z][\w$]*)\s*\)/);

            if (compMatch?.[1]) {
              const targetPid = participantIdByClassName.get(compMatch[1].toLowerCase());
              if (targetPid && targetPid !== fromPid) {
                const routeSeg = pendingPath !== null ? `/${pendingPath}` : '/';
                const isUnprotectedAdmin =
                  /admin/i.test(routeSeg) && (!pendingGuards || pendingGuards.length === 0);
                const label = isUnprotectedAdmin
                  ? `route ${routeSeg} [thiếu guard!]`
                  : pendingGuards
                    ? `route ${routeSeg} [${truncateText(pendingGuards, 18)}]`
                    : `activate ${routeSeg}`;
                pushCandidate({
                  fromId: fromPid,
                  toId: targetPid,
                  label,
                  detail: isUnprotectedAdmin
                    ? `Route nhạy cảm ${routeSeg} chưa có canActivate guard bảo vệ`
                    : `Kích hoạt ${compMatch[1]} qua đường dẫn ${routeSeg}`,
                  kind: isUnprotectedAdmin ? 'broken' : 'call',
                  filePath: normFile,
                  line: entry.line,
                  priority: (isUnprotectedAdmin ? 900 : 770) + (entry.isAdded ? 20 : 0),
                  phase: 0,
                });
              }
              pendingPath = null;
              pendingGuards = null;
            }
          }
        }

        // Line-by-line scan for HTTP, Signals/Subjects, and Service Calls
        for (const entry of changedLines) {
          const text = entry.text;
          const trimmed = text.trim();
          if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('import ')) {
            continue;
          }

          // Check multiline HTTP call pattern (e.g., `this.http\n  .post<any>(\n  '/api/v1/crm/sync'`)
          const prevLine1 = lineTextByNumber.get(entry.line - 1) ?? '';
          const prevLine2 = lineTextByNumber.get(entry.line - 2) ?? '';
          const nextLine1 = lineTextByNumber.get(entry.line + 1) ?? '';
          const nextLine2 = lineTextByNumber.get(entry.line + 2) ?? '';
          const localWindow = `${trimmed} ${nextLine1.trim()} ${nextLine2.trim()}`;

          // 1) Direct HttpClient / API service calls: http.get/post/put/delete/patch or api.getPaged
          const httpMethodMatch =
            text.match(HTTP_THIS_CALL_RE) ??
            (/\bthis\.(http|api)\b/.test(prevLine1) ? text.match(HTTP_CHAIN_CALL_RE) : null);

          if (httpMethodMatch) {
            const receiver =
              httpMethodMatch.length === 3
                ? httpMethodMatch[1]
                : prevLine1.match(/\bthis\.(\w+)\b/)?.[1] ?? 'http';
            const method = httpMethodMatch.length === 3 ? httpMethodMatch[2] : httpMethodMatch[1];
            const receiverType = fieldTypeMap.get(receiver);
            const resolvedServicePid = receiverType
              ? participantIdByClassName.get(receiverType.toLowerCase())
              : undefined;

            const endpointMatch = localWindow.match(
              /\(\s*(?:['"]([^'"\n]+)['"]|`([^`\n]+)`)/,
            );
            const rawEndpoint = (endpointMatch?.[1] ?? endpointMatch?.[2] ?? '').trim();
            const cleanEndpoint = rawEndpoint
              ? rawEndpoint
                  .replace(/\$\{this\.apiRoot\}/g, '/api/v1')
                  .replace(/\$\{[^}]+\}/g, '/*')
                  .replace(/\/{2,}/g, '/')
              : '';

            const isDirectHttp =
              receiver === 'http' ||
              receiver === 'httpClient' ||
              receiverType === 'HttpClient';
            const resolvedParticipant = resolvedServicePid
              ? participantCatalog.get(resolvedServicePid)
              : undefined;
            const looksLikeApiEndpoint =
              cleanEndpoint.startsWith('/api') || /^https?:\/\//i.test(cleanEndpoint);

            if (resolvedServicePid && resolvedServicePid !== fromPid && !isDirectHttp) {
              const isHttpServiceCall =
                resolvedParticipant?.role === 'api' ||
                looksLikeApiEndpoint ||
                method === 'getPaged';
              const label =
                method === 'getPaged'
                  ? `getPaged(${truncateText(cleanEndpoint || 'options', 24)})`
                  : isHttpServiceCall
                    ? `${method.toUpperCase()} ${truncateText(cleanEndpoint || receiver, 28)}`
                    : `${method}(${truncateText(cleanEndpoint, 20)})`;
              pushCandidate({
                fromId: fromPid,
                toId: resolvedServicePid,
                label,
                detail: trimmed,
                kind: isHttpServiceCall ? 'http' : 'call',
                filePath: normFile,
                line: entry.line,
                priority: (method === 'getPaged' ? 860 : isHttpServiceCall ? 810 : 740) + unitBonus + (entry.isAdded ? 15 : 0),
                phase: fromParticipant.role === 'ui' ? 1 : 2,
              });
            } else if (isDirectHttp || looksLikeApiEndpoint || method === 'getPaged') {
              const apiPid = ensureSyntheticApi(
                cleanEndpoint.startsWith('/api/v1') ? '/api/v1/*' : undefined,
              );
              const verb = method === 'getPaged' ? 'GET (paged)' : method.toUpperCase();
              const label = cleanEndpoint
                ? `${verb} ${truncateText(cleanEndpoint, 32)}`
                : `${verb} endpoint`;
              pushCandidate({
                fromId: fromPid,
                toId: apiPid,
                label,
                detail: trimmed,
                kind: 'http',
                filePath: normFile,
                line: entry.line,
                priority:
                  (fromParticipant.role === 'api' ? 790 : 825) +
                  unitBonus +
                  (entry.isAdded ? 15 : 0),
                phase: fromParticipant.role === 'ui' ? 1 : 2,
              });
            }
            continue;
          }

          // 2) Signal / RxJS Subject writes: .set(, .update(, .mutate(, .next(
          const signalMatch = text.match(
            /\bthis\.(\w+)\.(set|update|mutate|next)\s*\(([^)\n]{0,60})\)/,
          );
          if (signalMatch) {
            const propName = signalMatch[1];
            const op = signalMatch[2];
            const propType = fieldTypeMap.get(propName);
            // Ignore non-reactive JS Map / Set / HttpHeaders / HttpParams / FormControl writes
            if (
              propType &&
              /^(?:Map|WeakMap|Set|WeakSet|Headers|HttpHeaders|HttpParams|URLSearchParams|FormControl|FormGroup)$/i.test(
                propType,
              )
            ) {
              continue;
            }
            if (
              op === 'set' &&
              /(?:map|cache|headers|params|dict|lookup|registry|storage|cookies?)$/i.test(propName)
            ) {
              continue;
            }
            const argSnippet = summarizeArgs(signalMatch[3], 18);
            const insideEffect =
              /\beffect\s*\(/.test(text) ||
              /\beffect\s*\(/.test(prevLine1) ||
              /\beffect\s*\(/.test(prevLine2);
            // Only wire to an actual PR store unit when propName is explicitly typed as that store!
            const resolvedPropPid = propType
              ? participantIdByClassName.get(propType.toLowerCase())
              : undefined;
            const targetStatePid: string =
              resolvedPropPid &&
              resolvedPropPid !== fromPid &&
              participantCatalog.get(resolvedPropPid)?.role === 'state'
                ? resolvedPropPid
                : ensureSyntheticState(insideEffect);
            if (targetStatePid !== fromPid) {
              const label = `${propName}.${op}(${argSnippet})${insideEffect ? ' [effect!]' : ''}`;
              pushCandidate({
                fromId: fromPid,
                toId: targetStatePid,
                label,
                detail: insideEffect
                  ? 'Ghi Angular Signal bên trong effect() — nguy cơ vòng lặp re-render'
                  : trimmed,
                kind: 'signal',
                filePath: normFile,
                line: entry.line,
                priority: (insideEffect ? 870 : 745) + unitBonus + (entry.isAdded ? 15 : 0),
                phase: fromParticipant.role === 'ui' ? 1 : 2,
              });
            }
            continue;
          }

          // 3) Service / Router method calls: this.xxxService.yyy(
          const callMatch = text.match(/\bthis\.(\w+)\.(\w+)\s*\(([^)\n]{0,60})/);
          if (callMatch) {
            const fieldName = callMatch[1];
            const methodName = callMatch[2];
            const argsPreview = summarizeArgs(callMatch[3], 18);
            if (
              fieldName === 'destroyRef' ||
              fieldName === 'cdr' ||
              fieldName === 'elementRef' ||
              methodName === 'subscribe' ||
              methodName === 'pipe'
            ) {
              continue;
            }

            const fieldType = fieldTypeMap.get(fieldName);
            if ((fieldType === 'Router' || fieldName === 'router') && /^navigate/i.test(methodName)) {
              if (primaryRoutePid && primaryRoutePid !== fromPid) {
                pushCandidate({
                  fromId: fromPid,
                  toId: primaryRoutePid,
                  label: `router.${methodName}(${argsPreview})`,
                  detail: trimmed,
                  kind: 'call',
                  filePath: normFile,
                  line: entry.line,
                  priority: 710 + unitBonus,
                  phase: 1,
                });
              }
              continue;
            }

            const targetPid =
              (fieldType ? participantIdByClassName.get(fieldType.toLowerCase()) : undefined) ??
              participantIdByClassName.get(fieldName.toLowerCase());

            if (targetPid && targetPid !== fromPid) {
              const isCirc = circularPairKeys.has(`${fromPid}->${targetPid}`);
              if (isCirc) {
                emittedCircularDirected.add(`${fromPid}->${targetPid}`);
              }
              pushCandidate({
                fromId: fromPid,
                toId: targetPid,
                label: isCirc
                  ? `${methodName}(${argsPreview}) ↻`
                  : `${methodName}(${argsPreview})`,
                detail: isCirc
                  ? `Gọi vòng lặp circular giữa ${fromParticipant.label} và ${participantCatalog.get(targetPid)?.label ?? ''}`
                  : trimmed,
                kind: isCirc ? 'circular' : 'call',
                filePath: normFile,
                line: entry.line,
                priority: (isCirc ? 1000 : 750) + unitBonus + (entry.isAdded ? 15 : 0),
                phase: isCirc ? 3 : fromParticipant.role === 'ui' ? 1 : 2,
              });
            }
          }
        }
      } else if (HTML_EXT_RE.test(normFile)) {
        // Scan HTML template for explicit route navigation bindings (routerLink / navigate* / goTo*)
        const { changedLines } = collectNumberedLines(file);
        for (const entry of changedLines) {
          const eventMatch = entry.text.match(/\((click|ngSubmit|submit)\)="(\w+)\(([^")]{0,40})\)"/);
          if (eventMatch) {
            const handlerName = eventMatch[2];
            if (/^(?:navigate|goTo)/i.test(handlerName) && primaryRoutePid && primaryRoutePid !== fromPid) {
              pushCandidate({
                fromId: fromPid,
                toId: primaryRoutePid,
                label: `(${eventMatch[1]}) → ${handlerName}()`,
                detail: entry.text.trim(),
                kind: 'call',
                filePath: normFile,
                line: entry.line,
                priority: 660 + unitBonus,
                phase: 1,
              });
            }
            continue;
          }
          const routerLinkMatch = entry.text.match(/\brouterLink\s*=\s*['"]([^'"]+)['"]/);
          if (routerLinkMatch?.[1] && primaryRoutePid && primaryRoutePid !== fromPid) {
            pushCandidate({
              fromId: fromPid,
              toId: primaryRoutePid,
              label: `routerLink ${truncateText(routerLinkMatch[1], 24)}`,
              detail: entry.text.trim(),
              kind: 'call',
              filePath: normFile,
              line: entry.line,
              priority: 665 + unitBonus,
              phase: 1,
            });
          }
        }
      }
    }
  }

  // 3. Ensure every circular edge in architecture graph has explicit circular sequence steps
  // Only emit reverse step when edge.bidirectional === true (never fabricate reverse arrows for 3+ node cycles!)
  for (const circ of circularEdges) {
    const aUnit = unitByParticipantId.get(circ.aId);
    const bUnit = unitByParticipantId.get(circ.bId);
    if (!emittedCircularDirected.has(`${circ.aId}->${circ.bId}`)) {
      pushCandidate({
        fromId: circ.aId,
        toId: circ.bId,
        label: 'Circular import ↻',
        detail: 'Phụ thuộc vòng lặp giữa các module trong PR',
        kind: 'circular',
        filePath: aUnit ? getPrimaryFilePath(aUnit) : undefined,
        priority: 990,
        phase: 3,
      });
    }
    if (circ.edge.bidirectional && !emittedCircularDirected.has(`${circ.bId}->${circ.aId}`)) {
      pushCandidate({
        fromId: circ.bId,
        toId: circ.aId,
        label: 'Circular import ↻',
        detail: 'Phụ thuộc vòng lặp ngược lại hoàn thành chu trình',
        kind: 'circular',
        filePath: bUnit ? getPrimaryFilePath(bUnit) : undefined,
        priority: 985,
        phase: 3,
      });
    }
  }

  // 3b. Feature #6: FE <-> BE Full-Stack API Contract Bridge steps
  const fullstackBridges = run.fullstackReport?.bridges ?? [];
  const emittedBridgePairs = new Set<string>();
  const resolvePidByFilePath = (rawPath: string): string | undefined => {
    const norm = normalizePath(rawPath).toLowerCase();
    return (
      participantIdByPath.get(norm) ??
      participantIdByPath.get(stripCodeExtension(norm)) ??
      participantIdByPath.get(stripCodeExtension(path.posix.basename(norm)))
    );
  };

  for (const bridge of fullstackBridges) {
    const feNorm = normalizePath(bridge.frontendCall.filePath);
    const fromPid = resolvePidByFilePath(feNorm);
    const toPid = bridge.backendEndpoint
      ? resolvePidByFilePath(bridge.backendEndpoint.filePath)
      : bridge.status === 'missing-backend'
        ? ensureSyntheticApi(bridge.path)
        : undefined;

    if (!fromPid || !toPid || fromPid === toPid) continue;

    const isDrift =
      bridge.status === 'dto-drift' ||
      bridge.status === 'method-mismatch' ||
      bridge.status === 'missing-backend';
    const statusSuffix =
      bridge.status === 'dto-drift'
        ? ' [DTO Drift!]'
        : bridge.status === 'method-mismatch'
          ? ' [Method Mismatch!]'
          : bridge.status === 'missing-backend'
            ? ' [No BE Endpoint]'
            : '';
    const diagCode =
      bridge.status === 'method-mismatch'
        ? 'HTTP_METHOD'
        : bridge.status === 'dto-drift'
          ? 'DTO_DRIFT'
          : bridge.status === 'missing-backend'
            ? 'NO_ENDPOINT'
            : undefined;

    emittedBridgePairs.add(`${fromPid}->${toPid}`);
    pushCandidate({
      fromId: fromPid,
      toId: toPid,
      label: `${bridge.method} ${truncateText(bridge.path, 26)}${statusSuffix}`,
      detail:
        bridge.driftDetails.join(' · ') ||
        `${bridge.frontendCall.callerName} → ${bridge.backendEndpoint?.controllerName ?? 'Backend API'} (${bridge.method} ${bridge.path})`,
      kind: isDrift ? 'broken' : 'http',
      filePath: feNorm,
      line: bridge.frontendCall.line > 0 ? bridge.frontendCall.line : undefined,
      diagnosticCode: diagCode,
      priority: isDrift ? 975 : 880,
      phase: 2,
    });
  }

  // 4. Fallback edges from ArchitectureGraph so diagrams with low code-hunk density stay rich
  const graphNodeById = new Map<string, ArchitectureGraphNode>(graph.nodes.map((n) => [n.id, n]));
  const codeExtractedPairs = new Set<string>(candidates.map((c) => `${c.fromId}->${c.toId}`));
  for (const edge of graph.edges) {
    if (edge.kind === 'circular') continue;
    const fromPid = participantIdByGraphNodeId.get(edge.source);
    const toPid = participantIdByGraphNodeId.get(edge.target);
    if (!fromPid || !toPid || fromPid === toPid) continue;

    if (edge.isApiContractBridge) {
      if (emittedBridgePairs.has(`${fromPid}->${toPid}`)) continue;
      pushCandidate({
        fromId: fromPid,
        toId: toPid,
        label: edge.label || 'API Contract',
        detail: edge.contractDrift
          ? `FE↔BE API Contract Drift: ${edge.label ?? ''}`
          : `FE↔BE API Contract: ${edge.label ?? ''}`,
        kind: edge.contractDrift ? 'broken' : 'http',
        filePath: participantCatalog.get(fromPid)?.filePath,
        diagnosticCode: edge.contractDrift ? 'DTO_DRIFT' : undefined,
        priority: edge.contractDrift ? 965 : 870,
        phase: 2,
      });
      continue;
    }

    if (edge.kind === 'blast-radius') {
      if (codeExtractedPairs.has(`${toPid}->${fromPid}`)) continue;
      const extGraphNode = graphNodeById.get(edge.target);
      const prUnit = unitByParticipantId.get(fromPid);
      const extFilePath = participantCatalog.get(toPid)?.filePath ?? extGraphNode?.filePath;
      const matchingCaller =
        prUnit && extFilePath
          ? (prUnit.blastRadius ?? []).find(
              (c) => !c.inPr && normalizePath(c.filePath) === normalizePath(extFilePath) && isCallerBroken(c),
            ) ??
            (prUnit.blastRadius ?? []).find(
              (c) => !c.inPr && normalizePath(c.filePath) === normalizePath(extFilePath),
            )
          : undefined;
      const broken = matchingCaller ? isCallerBroken(matchingCaller) : Boolean(edge.diagnosticCode);
      const diagCode = broken ? (matchingCaller ? getCallerDiagnosticCode(matchingCaller) : edge.diagnosticCode) : undefined;
      const exactLine =
        matchingCaller && matchingCaller.line > 0
          ? matchingCaller.line
          : extGraphNode?.line && extGraphNode.line > 0
            ? extGraphNode.line
            : undefined;
      pushCandidate({
        fromId: toPid, // external caller calls PR unit
        toId: fromPid,
        label: broken
          ? `${edge.label || 'call'} · ${diagCode ?? 'TS Error'}`
          : `imports ${edge.label || 'symbol'}`,
        detail: matchingCaller?.compilerMessage || matchingCaller?.snippet || undefined,
        kind: broken ? 'broken' : 'call',
        filePath: extFilePath,
        line: exactLine,
        diagnosticCode: diagCode,
        priority: broken ? 910 : 560,
        phase: broken ? 4 : 3,
      });
    } else if (edge.kind === 'cross-feature') {
      if (codeExtractedPairs.has(`${fromPid}->${toPid}`)) continue;
      pushCandidate({
        fromId: fromPid,
        toId: toPid,
        label: 'Import chéo feature',
        kind: 'call',
        filePath: participantCatalog.get(fromPid)?.filePath,
        priority: 690,
        phase: 2,
      });
    } else {
      if (codeExtractedPairs.has(`${fromPid}->${toPid}`)) continue;
      pushCandidate({
        fromId: fromPid,
        toId: toPid,
        label: 'imports',
        kind: 'call',
        filePath: participantCatalog.get(fromPid)?.filePath,
        priority: 480,
        phase: 2,
      });
    }
  }

  // 5. Deduplicate candidates & select up to 8 participants + up to 16 crisp steps
  const dedupedMap = new Map<string, CandidateSequenceStep>();
  for (const step of candidates) {
    const key = `${step.fromId}|${step.toId}|${step.kind}|${step.label.toLowerCase()}`;
    const existing = dedupedMap.get(key);
    if (!existing || step.priority > existing.priority || (step.line && !existing.line)) {
      dedupedMap.set(key, step);
    }
  }

  const rankedCandidates = Array.from(dedupedMap.values()).sort(
    (a, b) =>
      b.priority - a.priority ||
      a.phase - b.phase ||
      a.fromId.localeCompare(b.fromId) ||
      a.toId.localeCompare(b.toId) ||
      (a.line ?? 0) - (b.line ?? 0) ||
      a.label.localeCompare(b.label),
  );

  const selectedParticipantIds = new Set<string>();
  const selectedSteps: CandidateSequenceStep[] = [];
  const selectedStepKeys = new Set<string>();
  const pairKindCounts = new Map<string, number>();

  const countExternalSelected = (): number => {
    let count = 0;
    for (const id of selectedParticipantIds) {
      if (participantCatalog.get(id)?.role === 'external') count++;
    }
    return count;
  };

  const trySelectStep = (step: CandidateSequenceStep, maxExternalCap: number): boolean => {
    if (selectedSteps.length >= MAX_SEQUENCE_STEPS) return false;
    const stepKey = `${step.fromId}|${step.toId}|${step.kind}|${step.label}`;
    if (selectedStepKeys.has(stepKey)) return false;

    const pairKindKey = `${step.fromId}->${step.toId}:${step.kind}`;
    const maxPerPairKind = step.kind === 'broken' ? 1 : 2;
    if ((pairKindCounts.get(pairKindKey) ?? 0) >= maxPerPairKind) return false;

    const newParticipants: string[] = [];
    if (!selectedParticipantIds.has(step.fromId)) newParticipants.push(step.fromId);
    if (!selectedParticipantIds.has(step.toId) && step.toId !== step.fromId) {
      newParticipants.push(step.toId);
    }

    if (selectedParticipantIds.size + newParticipants.length > MAX_SEQUENCE_PARTICIPANTS) {
      return false;
    }

    const newExternals = newParticipants.filter(
      (id) => participantCatalog.get(id)?.role === 'external',
    ).length;
    if (newExternals > 0 && countExternalSelected() + newExternals > maxExternalCap) {
      return false;
    }

    for (const pid of newParticipants) {
      selectedParticipantIds.add(pid);
    }
    selectedStepKeys.add(stepKey);
    pairKindCounts.set(pairKindKey, (pairKindCounts.get(pairKindKey) ?? 0) + 1);
    selectedSteps.push(step);
    return true;
  };

  // Pass 0: Seed architectural diversity so the 8 participants tell the full end-to-end story
  // (circular pair + top broken external + route->UI + HTTP API + reactive signal/subject)
  const topCircularPair = rankedCandidates.find((s) => s.kind === 'circular');
  if (topCircularPair) {
    trySelectStep(topCircularPair, 2);
    const reverseCirc = rankedCandidates.find(
      (s) =>
        s.kind === 'circular' &&
        s.fromId === topCircularPair.toId &&
        s.toId === topCircularPair.fromId,
    );
    if (reverseCirc) trySelectStep(reverseCirc, 2);
  }

  const topBrokenExternal = rankedCandidates.find(
    (s) => s.kind === 'broken' && participantCatalog.get(s.fromId)?.role === 'external',
  );
  if (topBrokenExternal) trySelectStep(topBrokenExternal, 1);

  const topBrokenBridge = rankedCandidates.find(
    (s) =>
      s.kind === 'broken' &&
      (s.diagnosticCode === 'DTO_DRIFT' ||
        s.diagnosticCode === 'HTTP_METHOD' ||
        s.diagnosticCode === 'NO_ENDPOINT'),
  );
  if (topBrokenBridge) trySelectStep(topBrokenBridge, 1);

  const topRouteStep = rankedCandidates.find(
    (s) => participantCatalog.get(s.fromId)?.role === 'route',
  );
  if (topRouteStep) trySelectStep(topRouteStep, 1);

  // Prefer HTTP & Signal steps originating from already-seeded participants (only +1 synthetic slot each)
  const topHttpFromSelected =
    rankedCandidates.find((s) => s.kind === 'http' && selectedParticipantIds.has(s.fromId)) ??
    rankedCandidates.find((s) => s.kind === 'http');
  if (topHttpFromSelected) trySelectStep(topHttpFromSelected, 1);

  const topSignalFromSelected =
    rankedCandidates.find((s) => s.kind === 'signal' && selectedParticipantIds.has(s.fromId)) ??
    rankedCandidates.find((s) => s.kind === 'signal');
  if (topSignalFromSelected) trySelectStep(topSignalFromSelected, 1);

  // Pass 1: Add rich connecting steps whose BOTH endpoints are already in the active participant set (0 extra slots!)
  for (const step of rankedCandidates) {
    if (selectedSteps.length >= MAX_SEQUENCE_STEPS) break;
    if (selectedParticipantIds.has(step.fromId) && selectedParticipantIds.has(step.toId)) {
      trySelectStep(step, 2);
    }
  }

  // Pass 2: Admit remaining highest-signal flows while keeping external callers <= 2
  for (const step of rankedCandidates) {
    if (selectedSteps.length >= MAX_SEQUENCE_STEPS) break;
    trySelectStep(step, 2);
  }

  // Pass 3: If participant budget still has open slots, relax external cap
  if (selectedParticipantIds.size < MAX_SEQUENCE_PARTICIPANTS && selectedSteps.length < MAX_SEQUENCE_STEPS) {
    for (const step of rankedCandidates) {
      if (selectedSteps.length >= MAX_SEQUENCE_STEPS) break;
      trySelectStep(step, 4);
    }
  }

  // Pass 3: if no steps were discovered at all, include up to 8 top architecture nodes as participants
  if (selectedParticipantIds.size === 0) {
    const fallbackNodes = [...graph.nodes]
      .sort(
        (a, b) =>
          RISK_ORDER[a.riskTier] - RISK_ORDER[b.riskTier] ||
          b.riskScore - a.riskScore ||
          a.label.localeCompare(b.label),
      )
      .slice(0, MAX_SEQUENCE_PARTICIPANTS);
    for (const node of fallbackNodes) {
      const pid = participantIdByGraphNodeId.get(node.id);
      if (pid && participantCatalog.has(pid)) {
        selectedParticipantIds.add(pid);
      }
    }
  }

  // 6. Order participants strictly left-to-right: route -> ui -> service -> state -> api -> external
  const participants: ArchifySequenceParticipant[] = Array.from(selectedParticipantIds)
    .map((id) => participantCatalog.get(id)!)
    .sort(
      (a, b) =>
        SEQUENCE_ROLE_ORDER[a.role] - SEQUENCE_ROLE_ORDER[b.role] ||
        RISK_ORDER[a.riskTier] - RISK_ORDER[b.riskTier] ||
        a.label.localeCompare(b.label) ||
        a.id.localeCompare(b.id),
    );

  // Order steps into clean narrative sequence
  const participantIndexById = new Map<string, number>(participants.map((p, idx) => [p.id, idx]));
  selectedSteps.sort(
    (a, b) =>
      a.phase - b.phase ||
      (participantIndexById.get(a.fromId) ?? 99) - (participantIndexById.get(b.fromId) ?? 99) ||
      b.priority - a.priority ||
      (a.line ?? Number.MAX_SAFE_INTEGER) - (b.line ?? Number.MAX_SAFE_INTEGER) ||
      a.label.localeCompare(b.label),
  );

  const steps: ArchifySequenceStep[] = selectedSteps.map((step, index) => ({
    id: `seq-step-${index + 1}`,
    order: index + 1,
    fromId: step.fromId,
    toId: step.toId,
    label: step.label,
    ...(step.detail ? { detail: step.detail } : {}),
    kind: step.kind,
    ...(step.filePath ? { filePath: step.filePath } : {}),
    ...(step.line !== undefined ? { line: step.line } : {}),
    ...(step.diagnosticCode ? { diagnosticCode: step.diagnosticCode } : {}),
  }));

  const mermaid = buildSequenceMermaid(participants, steps);

  return {
    participants,
    steps,
    mermaid,
  };
}

// ============================================================================
// 3. Before vs After Structural Diff
// ============================================================================

interface CandidateBeforeAfter {
  item: ArchifyBeforeAfterItem;
  priority: number;
  groupOrder: number;
}

function detectChangedSignatureSymbol(unit: AngularUnit): string | undefined {
  let fallbackPrivate: string | undefined;
  for (const file of unit.files) {
    if (!TS_EXT_RE.test(file.path)) continue;
    for (const hunk of file.hunks) {
      let deletedSigName: string | undefined;
      let addedSigName: string | undefined;
      for (const line of hunk.lines) {
        const match = line.content.match(SIG_DECL_RE);
        if (!match?.[2] || /^(?:if|for|while|switch|catch|constructor|return)$/.test(match[2])) {
          continue;
        }
        const isPrivate = Boolean(match[1] && match[1].trim() === 'private');
        if (isPrivate) {
          if (!fallbackPrivate && line.type === 'del') fallbackPrivate = match[2];
          continue;
        }
        if (line.type === 'del' && !deletedSigName) deletedSigName = match[2];
        if (line.type === 'add' && !addedSigName) addedSigName = match[2];
        if (deletedSigName && addedSigName && deletedSigName === addedSigName) {
          return deletedSigName;
        }
      }
      if (deletedSigName) return deletedSigName;
    }
  }
  return fallbackPrivate;
}

function buildBeforeAfterMermaid(items: ArchifyBeforeAfterItem[]): string {
  if (items.length === 0) {
    return 'flowchart LR\n  empty["No structural changes"]';
  }

  const topItems = items.slice(0, MAX_BEFORE_AFTER_MERMAID_ITEMS);
  const lines: string[] = ['flowchart LR'];
  const beforeNodes: string[] = [];
  const afterNodes: string[] = [];
  const edgeLines: string[] = [];
  const usedIds = new Set<string>();

  const uniqueSlug = (base: string): string => {
    const clean = makeSlug(base, 26).replace(/-/g, '_');
    let candidate = clean;
    let n = 2;
    while (usedIds.has(candidate)) {
      candidate = `${clean}_${n++}`;
    }
    usedIds.add(candidate);
    return candidate;
  };

  let hasAddedNode = false;
  let hasRemovedNode = false;

  for (const item of topItems) {
    const slug = uniqueSlug(item.id || item.label);
    const shortLabel = sanitizeMermaidLabel(item.label, 30);

    if (item.status === 'added') {
      hasAddedNode = true;
      const aId = `after_${slug}`;
      afterNodes.push(`    ${aId}["${sanitizeMermaidLabel(`+ ${shortLabel}`, 34)}"]`);
      edgeLines.push(`  before_new_origin -->|"${sanitizeMermaidLabel('Thêm mới', 22)}"| ${aId}`);
    } else if (item.status === 'removed') {
      hasRemovedNode = true;
      const bId = `before_${slug}`;
      beforeNodes.push(`    ${bId}["${shortLabel}"]`);
      edgeLines.push(`  ${bId} -.->|"${sanitizeMermaidLabel('Đã xoá', 22)}"| after_removed_sink`);
    } else if (item.status === 'broken-external') {
      const bId = `before_${slug}`;
      const aId = `after_${slug}`;
      const diagMatch = item.afterSummary.match(COMPILER_CODE_RE);
      const isCompileBroken = item.findingCount > 0 || Boolean(diagMatch);
      const edgeLabel = diagMatch ? diagMatch[0] : 'Blast Radius';
      beforeNodes.push(`    ${bId}["${sanitizeMermaidLabel(`${shortLabel} · OK`, 36)}"]`);
      afterNodes.push(
        `    ${aId}["${sanitizeMermaidLabel(`${shortLabel} · ${isCompileBroken ? 'Vỡ' : 'Ảnh hưởng'}`, 42)}"]`,
      );
      edgeLines.push(`  ${bId} -.->|"${sanitizeMermaidLabel(edgeLabel, 22)}"| ${aId}`);
    } else if (item.status === 'circular') {
      const isNew = item.beforeSummary.toLowerCase().includes('chưa tồn tại');
      const aId = `after_${slug}`;
      afterNodes.push(`    ${aId}["${sanitizeMermaidLabel(`${shortLabel} · Circular`, 42)}"]`);
      if (isNew) {
        hasAddedNode = true;
        edgeLines.push(`  before_new_origin ==>|"${sanitizeMermaidLabel('Circular', 22)}"| ${aId}`);
      } else {
        const bId = `before_${slug}`;
        beforeNodes.push(`    ${bId}["${shortLabel}"]`);
        edgeLines.push(`  ${bId} ==>|"${sanitizeMermaidLabel('Circular', 22)}"| ${aId}`);
      }
    } else {
      const bId = `before_${slug}`;
      const aId = `after_${slug}`;
      const deltaTag = `+${item.deltaLines.added}/-${item.deltaLines.removed}`;
      beforeNodes.push(`    ${bId}["${shortLabel}"]`);
      afterNodes.push(`    ${aId}["${sanitizeMermaidLabel(`${shortLabel} · ${deltaTag}`, 44)}"]`);
      edgeLines.push(`  ${bId} -->|"${sanitizeMermaidLabel('Sửa đổi', 22)}"| ${aId}`);
    }
  }

  if (hasAddedNode) {
    beforeNodes.unshift(`    before_new_origin["${sanitizeMermaidLabel('Chưa tồn tại trước PR', 36)}"]`);
  }
  if (hasRemovedNode) {
    afterNodes.push(`    after_removed_sink["${sanitizeMermaidLabel('Đã xoá trong PR', 36)}"]`);
  }

  lines.push(`  subgraph before_pr["${sanitizeMermaidLabel('Trước PR · Baseline', 46)}"]`);
  lines.push(...beforeNodes);
  lines.push('  end');
  lines.push(`  subgraph after_pr["${sanitizeMermaidLabel('Sau PR · Head and Blast Radius', 46)}"]`);
  lines.push(...afterNodes);
  lines.push('  end');
  lines.push(...edgeLines);

  return lines.join('\n');
}

function buildBeforeAfterDiff(
  run: ReviewRun,
  graph: ArchitectureGraph,
): ArchifyDiagramBundle['beforeAfter'] {
  const allUnits = run.units ?? [];
  const allFindings = run.findings ?? [];
  const nonNoiseUnits = allUnits.filter((u) => !isNoiseUnit(u));
  const reviewableUnits =
    nonNoiseUnits.length >= MIN_NON_NOISE_THRESHOLD ? nonNoiseUnits : allUnits;

  const graphNodeByUnitId = new Map<string, ArchitectureGraphNode>();
  for (const node of graph.nodes) {
    if (node.unitId) {
      graphNodeByUnitId.set(node.unitId, node);
    }
  }

  const findingsByUnitId = new Map<string, Finding[]>();
  for (const finding of allFindings) {
    if (isExcludedFinding(finding)) continue;
    const list = findingsByUnitId.get(finding.unitId) ?? [];
    list.push(finding);
    findingsByUnitId.set(finding.unitId, list);
  }

  // Feature #6: Index FE<->BE API contract bridges/drifts per normalized file path
  const bridgesByFilePath = new Map<
    string,
    NonNullable<ReviewRun['fullstackReport']>['bridges']
  >();
  for (const bridge of run.fullstackReport?.bridges ?? []) {
    const feKey = normalizePath(bridge.frontendCall.filePath);
    const feList = bridgesByFilePath.get(feKey) ?? [];
    feList.push(bridge);
    bridgesByFilePath.set(feKey, feList);
    if (bridge.backendEndpoint) {
      const beKey = normalizePath(bridge.backendEndpoint.filePath);
      const beList = bridgesByFilePath.get(beKey) ?? [];
      beList.push(bridge);
      bridgesByFilePath.set(beKey, beList);
    }
  }

  const candidates: CandidateBeforeAfter[] = [];

  // 1. PR units
  for (const unit of reviewableUnits) {
    const graphNode = graphNodeByUnitId.get(unit.id);
    const primaryFilePath = graphNode?.filePath ?? getPrimaryFilePath(unit);
    const chapter: ReadingChapterId = unit.readingChapter ?? classifyReadingChapter(unit);
    const unitFindings = findingsByUnitId.get(unit.id) ?? [];

    const hasCircular =
      Boolean(graphNode?.hasCircular) ||
      unitFindings.some((f) => f.ruleId === 'hygiene-circular-dependency');
    const hasCrossFeature =
      Boolean(graphNode?.hasCrossFeature) ||
      unitFindings.some((f) => isCrossFeatureRule(f.ruleId));

    const isAllAdded = unit.files.length > 0 && unit.files.every((f) => f.status === 'added');
    const isAllDeleted = unit.files.length > 0 && unit.files.every((f) => f.status === 'deleted');
    const isRenamed = unit.files.some((f) => f.status === 'renamed');
    const movedBlockCount = unit.files.reduce((sum, f) => sum + (f.movedBlocks?.length ?? 0), 0);

    const extCallers = (unit.blastRadius ?? []).filter((c) => !c.inPr);
    const extBroken = extCallers.filter(isCallerBroken);
    const topDiagCode =
      extBroken.map((c) => getCallerDiagnosticCode(c)).find(Boolean) ?? undefined;
    const isConstantOrModel = unit.kind === 'constant-file' || unit.kind === 'model-file';
    const changedMethodSymbol = detectChangedSignatureSymbol(unit);
    const callerMethodSymbol =
      extBroken.map((c) => extractCalledMethodFromCaller(c, unit.name)).find(Boolean) ??
      extCallers.map((c) => extractCalledMethodFromCaller(c, unit.name)).find(Boolean);
    const sampleSymbol = isConstantOrModel
      ? extBroken.map((c) => getCallerSymbol(c)).find(Boolean) ??
        extCallers.map((c) => getCallerSymbol(c)).find(Boolean)
      : callerMethodSymbol ?? changedMethodSymbol;

    const status: ArchifyBeforeAfterItem['status'] = hasCircular
      ? 'circular'
      : isAllAdded
        ? 'added'
        : isAllDeleted
          ? 'removed'
          : 'modified';

    const astCount = unitFindings.filter((f) => f.category === 'ast' || f.category === 'security').length;
    const dupCount = unitFindings.filter((f) => f.category === 'duplicate').length;
    const findingCount = unitFindings.length;
    const criticalCount = unitFindings.filter(
      (f) => f.severity === 'critical' || f.severity === 'high',
    ).length;

    let beforeSummary: string;
    let afterSummary: string;

    if (isAllAdded) {
      beforeSummary = 'Chưa tồn tại trước PR';
      const parts: string[] = [`Thêm mới +${unit.totalAdditions} dòng`];
      if (astCount > 0) parts.push(`${astCount} lỗi AST`);
      else if (findingCount > 0) parts.push(`${findingCount} cảnh báo`);
      if (hasCircular) parts.push('Circular');
      if (hasCrossFeature) parts.push('Import chéo');
      if (dupCount > 0) parts.push(`${dupCount} trùng lặp DNA`);
      if (unit.findingCounts.consistency > 0 && parts.length < 4) parts.push('Drift style');
      if (parts.length === 1) parts.push('Đạt chuẩn Repo DNA');
      afterSummary = parts.join(' · ');
    } else if (isAllDeleted) {
      beforeSummary = `Tồn tại trước PR (${unit.files.length} file · ${unit.totalDeletions} dòng)`;
      afterSummary = `Đã xoá -${unit.totalDeletions} dòng${
        extBroken.length > 0
          ? ` · Vỡ ${extBroken.length} caller ngoài PR${topDiagCode ? ` (${topDiagCode})` : ''}`
          : ''
      }`;
    } else {
      if (extBroken.length > 0) {
        beforeSummary = sampleSymbol
          ? isConstantOrModel
            ? `Hằng số ${sampleSymbol} ổn định trước PR`
            : `Chữ ký cũ ${unit.name}.${sampleSymbol}() ổn định`
          : `Chữ ký cũ ${unit.name} ổn định trước PR`;
        afterSummary = isConstantOrModel
          ? `Cập nhật contract (+${unit.totalAdditions}/-${unit.totalDeletions}) · Liên quan ${extBroken.length} caller ngoài PR${
              topDiagCode ? ` (${topDiagCode})` : ''
            }`
          : `Đổi signature (+${unit.totalAdditions}/-${unit.totalDeletions}) · Vỡ ${extBroken.length} caller ngoài PR${
              topDiagCode ? ` (${topDiagCode})` : ''
            }`;
      } else if (extCallers.length > 0) {
        beforeSummary = sampleSymbol
          ? isConstantOrModel
            ? `Contract ${sampleSymbol} ổn định trước PR`
            : `API cũ ${unit.name}.${sampleSymbol}() ổn định`
          : `Phiên bản trước PR ổn định (${unit.files.length} file)`;
        afterSummary = `Cập nhật (+${unit.totalAdditions}/-${unit.totalDeletions}) · Ảnh hưởng ${extCallers.length} caller ngoài PR`;
      } else {
        beforeSummary =
          movedBlockCount > 0
            ? `Cấu trúc cũ ổn định (${movedBlockCount} block được dời vị trí)`
            : isRenamed
              ? 'Đường dẫn cũ trước khi đổi tên'
              : `Phiên bản trước PR ổn định (${unit.files.length} file)`;

        const parts: string[] = [`Cập nhật (+${unit.totalAdditions}/-${unit.totalDeletions})`];
        if (astCount > 0) parts.push(`${astCount} lỗi AST`);
        else if (findingCount > 0) parts.push(`${findingCount} phát hiện`);
        if (hasCircular) parts.push('Circular');
        if (hasCrossFeature) parts.push('Import chéo');
        if (parts.length === 1) parts.push('Không phát sinh vỡ tương thích');
        afterSummary = parts.join(' · ');
      }
    }

    const unitBridges = unit.files.flatMap((f) => bridgesByFilePath.get(normalizePath(f.path)) ?? []);
    const driftedBridges = unitBridges.filter(
      (b) => b.status === 'dto-drift' || b.status === 'method-mismatch',
    );
    if (driftedBridges.length > 0) {
      const firstDrift = driftedBridges[0];
      const driftTag =
        firstDrift.status === 'method-mismatch' ? 'Method Mismatch' : 'DTO Drift';
      afterSummary = `${afterSummary} · FE↔BE ${driftTag} (${firstDrift.method} ${firstDrift.path})`;
    } else if (unitBridges.length > 0) {
      const firstMatched = unitBridges[0];
      afterSummary = `${afterSummary} · API Contract ${firstMatched.method} ${firstMatched.path}`;
    }

    const priority =
      (hasCircular ? 1000 : 0) +
      (driftedBridges.length > 0 ? 940 + driftedBridges.length * 35 : 0) +
      (extBroken.length > 0 ? 950 + extBroken.length * 40 : 0) +
      (extCallers.length > 0 ? 700 + extCallers.length * 15 : 0) +
      (hasCrossFeature ? 450 : 0) +
      criticalCount * 90 +
      findingCount * 22 +
      (status === 'removed' ? 180 : status === 'modified' ? 120 : 60) +
      unit.riskScore;

    const groupOrder =
      status === 'circular'
        ? 0
        : status === 'modified' && extBroken.length > 0
          ? 1
          : status === 'modified'
            ? 3
            : status === 'added'
              ? 4
              : 5;

    const prItem: ArchifyBeforeAfterItemWithLine = {
      id: `ba-unit-${unit.id}`,
      label: unit.name,
      sublabel: buildShortSublabel(primaryFilePath, unit.featureCluster),
      status,
      chapter,
      filePath: primaryFilePath,
      ...(graphNode?.line && graphNode.line > 0 ? { line: graphNode.line } : {}),
      unitId: unit.id,
      beforeSummary,
      afterSummary,
      deltaLines: { added: unit.totalAdditions, removed: unit.totalDeletions },
      findingCount,
    };

    candidates.push({
      item: prItem,
      priority,
      groupOrder,
    });
  }

  // 2. External Blast Radius callers (deduped by normalized filePath + unique line:code error keys)
  interface ExternalSummaryAgg {
    filePath: string;
    label: string;
    sublabel: string;
    brokenKeys: Set<string>;
    totalRefs: number;
    bestLine?: number;
    bestLineIsBroken: boolean;
    bestDiagCode?: string;
    sampleSymbol?: string;
  }

  const externalAggMap = new Map<string, ExternalSummaryAgg>();
  for (const unit of reviewableUnits) {
    for (const caller of unit.blastRadius ?? []) {
      if (caller.inPr) continue;
      const norm = normalizePath(caller.filePath);
      if (!norm) continue;
      const broken = isCallerBroken(caller);
      const diagCode = broken ? getCallerDiagnosticCode(caller) : undefined;
      const sym = extractCalledMethodFromCaller(caller, unit.name) ?? getCallerSymbol(caller);

      let agg = externalAggMap.get(norm);
      if (!agg) {
        agg = {
          filePath: norm,
          label: path.posix.basename(norm) || norm,
          sublabel: buildShortSublabel(norm),
          brokenKeys: new Set<string>(),
          totalRefs: 0,
          bestLineIsBroken: false,
        };
        externalAggMap.set(norm, agg);
      }

      agg.totalRefs++;
      if (broken) {
        agg.brokenKeys.add(`${caller.line}:${diagCode ?? 'BROKEN'}`);
        if (!agg.bestDiagCode && diagCode) agg.bestDiagCode = diagCode;
      }
      if (caller.line > 0) {
        if (
          agg.bestLine === undefined ||
          (broken && !agg.bestLineIsBroken) ||
          (broken === agg.bestLineIsBroken && caller.line < agg.bestLine)
        ) {
          agg.bestLine = caller.line;
          agg.bestLineIsBroken = broken;
        }
      }
      if (sym && (!agg.sampleSymbol || broken)) {
        agg.sampleSymbol = sym;
      }
    }
  }

  // Also capture any external nodes already present in graph (e.g., if run.architectureGraph was pre-seeded)
  for (const node of graph.nodes) {
    if (!node.isExternal) continue;
    const norm = normalizePath(node.filePath);
    if (!norm || externalAggMap.has(norm)) continue;
    const matchingEdge = graph.edges.find(
      (e) => e.kind === 'blast-radius' && e.target === node.id,
    );
    const brokenKeys = new Set<string>();
    for (let i = 0; i < node.compilerErrorCount; i++) {
      brokenKeys.add(`${node.line ?? 0}:${matchingEdge?.diagnosticCode ?? 'ERR'}:${i}`);
    }
    externalAggMap.set(norm, {
      filePath: norm,
      label: node.label,
      sublabel: node.sublabel,
      brokenKeys,
      totalRefs: 1,
      bestLine: node.line,
      bestLineIsBroken: node.compilerErrorCount > 0,
      bestDiagCode: node.compilerErrorCount > 0 ? matchingEdge?.diagnosticCode : undefined,
      sampleSymbol: node.sampleSymbol ?? matchingEdge?.label,
    });
  }

  // ONLY tag external callers with actual compilerBroken === true as 'broken-external' (never clean callers!)
  const externalCandidates: CandidateBeforeAfter[] = [];
  for (const agg of externalAggMap.values()) {
    const brokenCount = agg.brokenKeys.size;
    const isBroken = brokenCount > 0;
    if (!isBroken) continue;

    const diagText = agg.bestDiagCode ?? 'TS Error';
    const lineSuffix = agg.bestLine ? ` tại dòng ${agg.bestLine}` : '';
    const extraSuffix = brokenCount > 1 ? ` (+${brokenCount - 1} lỗi)` : '';

    const beforeSummary = 'Caller ngoài PR compile bình thường';
    const afterSummary = `Vỡ compile ${diagText}${lineSuffix}${extraSuffix}`;

    const extItem: ArchifyBeforeAfterItemWithLine = {
      id: `ba-ext-${makeSlug(agg.filePath, 32)}-${shortPathHash(agg.filePath)}`,
      label: agg.label,
      sublabel: agg.sublabel,
      status: 'broken-external',
      chapter: 'external',
      filePath: agg.filePath,
      ...(agg.bestLine !== undefined && agg.bestLine > 0 ? { line: agg.bestLine } : {}),
      beforeSummary,
      afterSummary,
      deltaLines: { added: 0, removed: 0 },
      findingCount: brokenCount,
      isExternal: true,
    };

    externalCandidates.push({
      item: extItem,
      priority: 920 + brokenCount * 45,
      groupOrder: 2,
    });
  }

  externalCandidates.sort(
    (a, b) => b.priority - a.priority || a.item.label.localeCompare(b.item.label),
  );
  for (const extCand of externalCandidates) {
    candidates.push(extCand);
  }

  // 3. Pick top 24 highest-signal items, then sort cleanly by narrative group
  candidates.sort(
    (a, b) =>
      b.priority - a.priority ||
      a.groupOrder - b.groupOrder ||
      a.item.label.localeCompare(b.item.label) ||
      a.item.id.localeCompare(b.item.id),
  );

  const selected = candidates.slice(0, MAX_BEFORE_AFTER_ITEMS);
  selected.sort(
    (a, b) =>
      a.groupOrder - b.groupOrder ||
      b.priority - a.priority ||
      b.item.findingCount - a.item.findingCount ||
      a.item.label.localeCompare(b.item.label) ||
      a.item.id.localeCompare(b.item.id),
  );

  const items = selected.map((s) => s.item);

  const circularItemCount = items.filter((i) => i.status === 'circular').length;
  const baGraphStats = graph.stats as ArchitectureGraph['stats'] & {
    circularCycleCount?: number;
  };
  const baCircularCount =
    baGraphStats.circularCycleCount ?? graph.stats.circularEdgeCount;
  const summary = {
    added: items.filter((i) => i.status === 'added').length,
    modified: items.filter((i) => i.status === 'modified').length,
    removed: items.filter((i) => i.status === 'removed').length,
    brokenExternal: items.filter((i) => i.status === 'broken-external').length,
    circularPairs:
      baCircularCount > 0 ? baCircularCount : Math.ceil(circularItemCount / 2),
  };

  const mermaid = buildBeforeAfterMermaid(items);

  return {
    items,
    summary,
    mermaid,
  };
}

// ============================================================================
// 4. Primary Public Builder: buildArchifyBundle
// ============================================================================

export function buildArchifyBundle(run: ReviewRun): ArchifyDiagramBundle {
  const architecture = run.architectureGraph ?? buildArchitectureGraph(run);
  const validation = validateDiagramLayout(architecture);
  const sequence = buildSequenceDiagram(run, architecture);
  const beforeAfter = buildBeforeAfterDiff(run, architecture);

  return {
    generatedAt: new Date().toISOString(),
    runId: run.id,
    prTitle: run.pr?.title || run.pr?.headRef || run.id,
    repoName: run.repoName || path.basename(run.repoPath || '') || 'prism-repo',
    architecture,
    sequence,
    beforeAfter,
    validation,
  };
}

// ============================================================================
// 5. Self-Contained Interactive Standalone HTML Exporter
// ============================================================================

export function exportArchifyStandaloneHtml(
  bundle: ArchifyDiagramBundle,
): ArchifyExportHtmlResponse {
  const safeRepoSlug = makeSlug(bundle.repoName || bundle.runId || 'report', 64);
  const filename = `prism-archify-${safeRepoSlug}.html`;
  const pageTitle = escapeHtml(`${bundle.repoName} · ${bundle.prTitle} — PrismReview Archify Pro`);
  const safeRepoLabel = escapeHtml(bundle.repoName);
  const safePrTitle = escapeHtml(bundle.prTitle);
  const embeddedJson = safeJsonForScript(bundle);
  const score = bundle.validation.score;
  const scoreClass = score >= 80 ? 'pill-ok' : score >= 60 ? 'pill-warn' : 'pill-err';

  const html = `<!DOCTYPE html>
<html lang="vi" class="dark">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${pageTitle}</title>
  <style>
    /* PrismReview Archify Pro — 100% Borderless Tonal Surface (Obsidian Dark × Apple Daylight Light) */
    :root, html.dark {
      color-scheme: dark;
      --bg-canvas: #08090d;
      --bg-elevated: #0e1017;
      --bg-surface: #151822;
      --bg-surface-2: #1d2130;
      --bg-hover: rgba(255, 255, 255, 0.06);
      --bg-active: rgba(139, 92, 246, 0.18);
      --bg-glass: rgba(14, 16, 23, 0.88);
      --bg-code: #0b0d13;
      --text-primary: #f1f3f9;
      --text-secondary: #a1a8be;
      --text-muted: #7b849e;
      --accent: #8b5cf6;
      --accent-soft: rgba(139, 92, 246, 0.16);
      --accent-cyan: #22d3ee;
      --rose: #fb7185;
      --rose-soft: rgba(244, 63, 94, 0.16);
      --amber: #fbbf24;
      --amber-soft: rgba(245, 158, 11, 0.16);
      --emerald: #34d399;
      --emerald-soft: rgba(16, 185, 129, 0.15);
      --sky: #38bdf8;
      --sky-soft: rgba(14, 165, 233, 0.15);
      --shadow-card: 0 4px 18px -4px rgba(0, 0, 0, 0.45);
      --shadow-float: 0 18px 48px -12px rgba(0, 0, 0, 0.72);
      --svg-card-fill: #151822;
      --svg-card-ext-fill: #1c131c;
      --svg-pill-fill: #1d2130;
      --svg-pill-err-fill: #2d1320;
      --svg-pill-amber-fill: #2b2112;
      --svg-rose-fg: #fb7185;
      --svg-amber-fg: #fbbf24;
      --svg-purple-fg: #c084fc;
      --svg-cyan-fg: #22d3ee;
      --svg-emerald-fg: #34d399;
      --svg-sky-fg: #38bdf8;
      --svg-edge-import: rgba(148, 163, 184, 0.42);
      --svg-lifeline: rgba(148, 163, 184, 0.25);
      --scrollbar-thumb: rgba(255, 255, 255, 0.14);
      --font-sans: -apple-system, BlinkMacSystemFont, 'SF Pro Text', 'Inter', 'Segoe UI', Roboto, sans-serif;
      --font-mono: 'SF Mono', 'JetBrains Mono', ui-monospace, Menlo, Consolas, monospace;
    }

    html.light {
      color-scheme: light;
      --bg-canvas: #f1f3f8;
      --bg-elevated: #e7eaf2;
      --bg-surface: #ffffff;
      --bg-surface-2: #e4e8f2;
      --bg-hover: rgba(15, 23, 42, 0.055);
      --bg-active: rgba(124, 58, 237, 0.12);
      --bg-glass: rgba(241, 243, 248, 0.9);
      --bg-code: #eef1f8;
      --text-primary: #0f172a;
      --text-secondary: #475569;
      --text-muted: #64748b;
      --accent: #7c3aed;
      --accent-soft: rgba(124, 58, 237, 0.12);
      --accent-cyan: #0891b2;
      --rose: #e11d48;
      --rose-soft: rgba(244, 63, 94, 0.12);
      --amber: #d97706;
      --amber-soft: rgba(245, 158, 11, 0.13);
      --emerald: #059669;
      --emerald-soft: rgba(16, 185, 129, 0.12);
      --sky: #0284c7;
      --sky-soft: rgba(14, 165, 233, 0.12);
      --shadow-card: 0 1px 2px rgba(15, 23, 42, 0.05), 0 6px 18px -6px rgba(15, 23, 42, 0.08);
      --shadow-float: 0 20px 52px -14px rgba(15, 23, 42, 0.22);
      --svg-card-fill: #ffffff;
      --svg-card-ext-fill: #fff5f7;
      --svg-pill-fill: #eef1f8;
      --svg-pill-err-fill: #ffe4e6;
      --svg-pill-amber-fill: #fef3c7;
      --svg-rose-fg: #be123c;
      --svg-amber-fg: #b45309;
      --svg-purple-fg: #7e22ce;
      --svg-cyan-fg: #0e7490;
      --svg-emerald-fg: #047857;
      --svg-sky-fg: #0369a1;
      --svg-edge-import: rgba(71, 85, 105, 0.36);
      --svg-lifeline: rgba(100, 116, 139, 0.28);
      --scrollbar-thumb: rgba(15, 23, 42, 0.16);
    }

    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      min-height: 100%;
      background: var(--bg-canvas);
      color: var(--text-primary);
      font-family: var(--font-sans);
      -webkit-font-smoothing: antialiased;
    }

    .app-shell {
      min-height: 100vh;
      display: flex;
      flex-direction: column;
      background-image:
        radial-gradient(680px 260px at 50% 0%, rgba(139, 92, 246, 0.14), transparent 72%),
        radial-gradient(420px 200px at 18% 6%, rgba(34, 211, 238, 0.08), transparent 70%);
    }

    .topbar {
      position: sticky;
      top: 0;
      z-index: 30;
      background: var(--bg-glass);
      backdrop-filter: blur(18px) saturate(160%);
      -webkit-backdrop-filter: blur(18px) saturate(160%);
      padding: 12px 20px;
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 12px;
      box-shadow: var(--shadow-card);
    }

    .brand {
      display: flex;
      align-items: center;
      gap: 10px;
      min-width: 0;
      flex: 1 1 260px;
    }

    .brand-icon {
      width: 34px;
      height: 34px;
      border-radius: 10px;
      background: linear-gradient(135deg, #7c3aed 0%, #6366f1 55%, #06b6d4 100%);
      display: grid;
      place-items: center;
      flex-shrink: 0;
      box-shadow: 0 6px 16px -4px rgba(124, 58, 237, 0.55);
    }

    .brand-meta { min-width: 0; }
    .brand-title {
      font-size: 13.5px;
      font-weight: 650;
      letter-spacing: -0.01em;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .brand-sub {
      font-size: 11.5px;
      color: var(--text-secondary);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .tabs {
      display: inline-flex;
      background: var(--bg-elevated);
      padding: 4px;
      border-radius: 12px;
      gap: 4px;
    }

    .tab-btn {
      border: 0;
      background: transparent;
      color: var(--text-secondary);
      font-family: inherit;
      font-size: 12.5px;
      font-weight: 600;
      padding: 7px 13px;
      border-radius: 9px;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 7px;
      transition: background 140ms ease, color 140ms ease, transform 120ms ease;
    }
    .tab-btn:hover { background: var(--bg-hover); color: var(--text-primary); }
    .tab-btn.active {
      background: var(--bg-surface);
      color: var(--text-primary);
      box-shadow: var(--shadow-card);
    }
    .tab-badge {
      font-size: 11px;
      font-variant-numeric: tabular-nums;
      padding: 1px 6px;
      border-radius: 999px;
      background: var(--bg-surface-2);
      color: var(--text-secondary);
    }
    .tab-btn.active .tab-badge {
      background: var(--accent-soft);
      color: var(--accent);
    }

    .controls {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }

    .search-wrap {
      position: relative;
      display: flex;
      align-items: center;
    }
    .search-input {
      width: 210px;
      border: 0;
      outline: none;
      background: var(--bg-elevated);
      color: var(--text-primary);
      font-family: inherit;
      font-size: 12.5px;
      padding: 7px 62px 7px 30px;
      border-radius: 10px;
      transition: background 140ms ease, box-shadow 140ms ease;
    }
    .search-input::placeholder { color: var(--text-muted); }
    .search-input:focus {
      background: var(--bg-surface);
      box-shadow: 0 0 0 2px var(--accent-soft);
    }
    .search-icon {
      position: absolute;
      left: 9px;
      color: var(--text-muted);
      pointer-events: none;
    }
    .search-count {
      position: absolute;
      right: 8px;
      font-size: 10.5px;
      font-weight: 600;
      padding: 2px 6px;
      border-radius: 999px;
      background: var(--accent-soft);
      color: var(--accent);
      display: none;
    }

    .btn {
      border: 0;
      background: var(--bg-elevated);
      color: var(--text-primary);
      font-family: inherit;
      font-size: 12px;
      font-weight: 600;
      padding: 7px 12px;
      border-radius: 10px;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      transition: background 140ms ease, transform 120ms ease, filter 140ms ease;
    }
    .btn:hover { background: var(--bg-surface-2); }
    .btn:active { transform: scale(0.98); }
    .btn-primary {
      background: linear-gradient(135deg, #7c3aed 0%, #6366f1 55%, #06b6d4 100%);
      color: #ffffff;
      box-shadow: 0 4px 14px -4px rgba(124, 58, 237, 0.55);
    }
    .btn-primary:hover { filter: brightness(1.08); background: linear-gradient(135deg, #7c3aed 0%, #6366f1 55%, #06b6d4 100%); }

    .pill {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      font-size: 11.5px;
      font-weight: 650;
      padding: 5px 10px;
      border-radius: 999px;
      border: 0;
      cursor: pointer;
      font-family: inherit;
    }
    .pill-ok { background: var(--emerald-soft); color: var(--emerald); }
    .pill-warn { background: var(--amber-soft); color: var(--amber); }
    .pill-err { background: var(--rose-soft); color: var(--rose); }
    .pill-sky { background: var(--sky-soft); color: var(--sky); }
    .pill-accent { background: var(--accent-soft); color: var(--accent); }

    .validation-drawer {
      display: none;
      margin: 12px 20px 0;
      padding: 14px 16px;
      border-radius: 14px;
      background: var(--bg-surface);
      box-shadow: var(--shadow-card);
    }
    .validation-drawer.open { display: block; }
    .val-grid {
      display: flex;
      flex-wrap: wrap;
      gap: 10px;
      margin-bottom: 10px;
      align-items: center;
      justify-content: space-between;
    }
    .val-metrics { display: flex; gap: 14px; flex-wrap: wrap; font-size: 12px; color: var(--text-secondary); }
    .val-metrics strong { color: var(--text-primary); font-variant-numeric: tabular-nums; }
    .val-list { display: grid; gap: 6px; }
    .val-item {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 8px 11px;
      border-radius: 10px;
      background: var(--bg-elevated);
      font-size: 12px;
      color: var(--text-secondary);
    }
    .val-item-code {
      font-family: var(--font-mono);
      font-size: 10.5px;
      font-weight: 600;
      padding: 2px 6px;
      border-radius: 6px;
      flex-shrink: 0;
    }
    .val-resolved {
      margin-left: auto;
      font-size: 10.5px;
      font-weight: 600;
      padding: 2px 8px;
      border-radius: 999px;
      background: var(--emerald-soft);
      color: var(--emerald);
      flex-shrink: 0;
    }

    .workspace {
      flex: 1;
      display: flex;
      flex-direction: column;
      padding: 14px 20px 24px;
      gap: 14px;
    }

    .panel { display: none; flex-direction: column; gap: 14px; }
    .panel.active { display: flex; }

    .subbar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 10px;
    }
    .filter-group {
      display: inline-flex;
      flex-wrap: wrap;
      gap: 6px;
      background: var(--bg-elevated);
      padding: 4px;
      border-radius: 11px;
    }
    .chip {
      border: 0;
      background: transparent;
      color: var(--text-secondary);
      font-family: inherit;
      font-size: 11.5px;
      font-weight: 600;
      padding: 5px 10px;
      border-radius: 8px;
      cursor: pointer;
    }
    .chip:hover { background: var(--bg-hover); color: var(--text-primary); }
    .chip.active {
      background: var(--bg-surface);
      color: var(--text-primary);
      box-shadow: var(--shadow-card);
    }

    .canvas-stage {
      position: relative;
      display: grid;
      grid-template-columns: 1fr;
      gap: 14px;
    }
    .canvas-stage.has-inspector {
      grid-template-columns: minmax(0, 1fr) 310px;
    }
    @media (max-width: 980px) {
      .canvas-stage.has-inspector { grid-template-columns: 1fr; }
    }

    .svg-viewport {
      background: var(--bg-elevated);
      border-radius: 16px;
      overflow: auto;
      min-height: 460px;
      max-height: 74vh;
      cursor: grab;
      padding: 8px;
      box-shadow: inset 0 1px 0 rgba(255,255,255,0.03);
    }
    .svg-viewport.panning { cursor: grabbing; user-select: none; }
    .svg-viewport svg { display: block; margin: 0 auto; }

    .inspector {
      background: var(--bg-surface);
      border-radius: 16px;
      padding: 16px;
      box-shadow: var(--shadow-card);
      display: none;
      flex-direction: column;
      gap: 12px;
      align-self: start;
      max-height: 74vh;
      overflow-y: auto;
    }
    .inspector.open { display: flex; }
    .insp-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 8px; }
    .insp-title { font-size: 14px; font-weight: 700; word-break: break-word; }
    .insp-path {
      font-family: var(--font-mono);
      font-size: 11px;
      color: var(--text-muted);
      word-break: break-all;
      background: var(--bg-code);
      padding: 6px 8px;
      border-radius: 8px;
    }
    .insp-section-title {
      font-size: 11px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      color: var(--text-muted);
      margin-bottom: 6px;
    }
    .insp-rel-list { display: flex; flex-direction: column; gap: 5px; }
    .insp-rel-btn {
      border: 0;
      background: var(--bg-elevated);
      color: var(--text-primary);
      text-align: left;
      padding: 7px 9px;
      border-radius: 9px;
      font-family: inherit;
      font-size: 12px;
      cursor: pointer;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }
    .insp-rel-btn:hover { background: var(--bg-surface-2); }

    .seq-steps-grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(280px, 1fr));
      gap: 10px;
    }
    .seq-step-card {
      background: var(--bg-surface);
      border-radius: 12px;
      padding: 11px 13px;
      box-shadow: var(--shadow-card);
      cursor: pointer;
      transition: transform 120ms ease, background 140ms ease;
    }
    .seq-step-card:hover { background: var(--bg-surface-2); transform: translateY(-1px); }
    .seq-step-card.active { box-shadow: 0 0 0 2px var(--accent), var(--shadow-card); }
    .seq-step-top { display: flex; align-items: center; gap: 7px; margin-bottom: 5px; }
    .seq-num {
      width: 20px; height: 20px; border-radius: 999px;
      display: grid; place-items: center;
      font-size: 11px; font-weight: 700;
      background: var(--bg-surface-2); color: var(--text-primary);
      flex-shrink: 0;
    }
    .seq-label { font-size: 12.5px; font-weight: 650; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .seq-meta { font-size: 11px; color: var(--text-secondary); font-family: var(--font-mono); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

    .kpi-strip {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
      gap: 10px;
    }
    .kpi-card {
      border: 0;
      text-align: left;
      font-family: inherit;
      background: var(--bg-surface);
      border-radius: 14px;
      padding: 13px 15px;
      box-shadow: var(--shadow-card);
      cursor: pointer;
      transition: transform 120ms ease, box-shadow 140ms ease;
    }
    .kpi-card:hover { transform: translateY(-1px); }
    .kpi-card.active { box-shadow: 0 0 0 2px var(--accent), var(--shadow-card); }
    .kpi-num { font-size: 22px; font-weight: 750; font-variant-numeric: tabular-nums; line-height: 1.15; }
    .kpi-label { font-size: 11.5px; color: var(--text-secondary); margin-top: 3px; font-weight: 600; }

    .ba-list { display: grid; gap: 10px; }
    .ba-card {
      background: var(--bg-surface);
      border-radius: 14px;
      padding: 14px 16px;
      box-shadow: var(--shadow-card);
      display: grid;
      gap: 10px;
    }
    .ba-head { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 8px; }
    .ba-title-wrap { display: flex; align-items: center; gap: 9px; min-width: 0; }
    .ba-title { font-size: 13.5px; font-weight: 700; }
    .ba-sub { font-size: 11.5px; color: var(--text-muted); font-family: var(--font-mono); }
    .ba-cols {
      display: grid;
      grid-template-columns: 1fr 24px 1fr;
      gap: 10px;
      align-items: stretch;
    }
    @media (max-width: 720px) {
      .ba-cols { grid-template-columns: 1fr; }
      .ba-arrow { display: none; }
    }
    .ba-box {
      background: var(--bg-elevated);
      border-radius: 10px;
      padding: 10px 12px;
      font-size: 12.5px;
      line-height: 1.45;
    }
    .ba-box-label {
      font-size: 10px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.06em;
      color: var(--text-muted);
      margin-bottom: 4px;
    }
    .ba-box-after-err { background: var(--rose-soft); }
    .ba-box-after-ok { background: var(--emerald-soft); }
    .ba-box-after-warn { background: var(--amber-soft); }
    .ba-arrow {
      display: grid;
      place-items: center;
      color: var(--text-muted);
      font-weight: 700;
    }

    .toast {
      position: fixed;
      bottom: 20px;
      right: 20px;
      z-index: 60;
      padding: 10px 16px;
      border-radius: 12px;
      background: var(--bg-surface);
      color: var(--text-primary);
      font-size: 12.5px;
      font-weight: 600;
      box-shadow: var(--shadow-float);
      opacity: 0;
      transform: translateY(10px);
      pointer-events: none;
      transition: opacity 180ms ease, transform 180ms ease;
    }
    .toast.show { opacity: 1; transform: translateY(0); }

    .empty-state {
      padding: 48px 20px;
      text-align: center;
      color: var(--text-secondary);
      font-size: 13px;
    }

    .svg-node { cursor: pointer; transition: opacity 160ms ease; }
    .svg-edge { transition: opacity 160ms ease; }
    .svg-seq-step { cursor: pointer; transition: opacity 150ms ease; }

    ::-webkit-scrollbar { width: 7px; height: 7px; }
    ::-webkit-scrollbar-track { background: transparent; }
    ::-webkit-scrollbar-thumb { background: var(--scrollbar-thumb); border-radius: 999px; }
  </style>
</head>
<body>
  <div class="app-shell">
    <header class="topbar">
      <div class="brand">
        <div class="brand-icon" aria-hidden="true">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round">
            <polygon points="12 2 2 19 22 19 12 2"></polygon>
            <line x1="12" y1="2" x2="12" y2="19"></line>
          </svg>
        </div>
        <div class="brand-meta">
          <div class="brand-title">PrismReview Archify Pro · ${safeRepoLabel}</div>
          <div class="brand-sub">${safePrTitle}</div>
        </div>
      </div>

      <nav class="tabs" role="tablist" aria-label="Archify Diagram Views">
        <button class="tab-btn active" data-tab="architecture" role="tab" aria-selected="true">
          Kiến trúc &amp; Blast Radius <span class="tab-badge" id="badge-arch">0</span>
        </button>
        <button class="tab-btn" data-tab="sequence" role="tab" aria-selected="false">
          Luồng Sequence <span class="tab-badge" id="badge-seq">0</span>
        </button>
        <button class="tab-btn" data-tab="before-after" role="tab" aria-selected="false">
          Trước ↔ Sau PR <span class="tab-badge" id="badge-ba">0</span>
        </button>
      </nav>

      <div class="controls">
        <div class="search-wrap">
          <svg class="search-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2">
            <circle cx="11" cy="11" r="8"></circle><line x1="21" y1="21" x2="16.65" y2="16.65"></line>
          </svg>
          <input id="search-input" class="search-input" type="search" placeholder="Tìm node, file... (/)" autocomplete="off" />
          <span id="search-count" class="search-count"></span>
        </div>

        <button id="btn-validation" class="pill ${scoreClass}" title="Xem báo cáo Layout Validator">
          Clarity ${score}/100
        </button>
        <button id="btn-download-svg" class="btn btn-primary" title="Tải xuống SVG chất lượng cao">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2">
            <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="7 10 12 15 17 10"></polyline><line x1="12" y1="15" x2="12" y2="3"></line>
          </svg>
          Download SVG
        </button>
        <button id="btn-copy-mermaid" class="btn" title="Sao chép mã Mermaid của tab hiện tại">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1">
            <rect x="9" y="9" width="13" height="13" rx="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path>
          </svg>
          Copy Mermaid
        </button>
        <button id="btn-theme" class="btn" title="Đổi giao diện Dark Obsidian / Apple Daylight Light">
          <span id="theme-label">Daylight</span>
        </button>
      </div>
    </header>

    <section id="validation-drawer" class="validation-drawer" aria-label="Layout Validation Report"></section>

    <main class="workspace">
      <section id="panel-architecture" class="panel active">
        <div class="subbar">
          <div class="filter-group" id="arch-filters">
            <button class="chip active" data-filter="all">Tất cả</button>
            <button class="chip" data-filter="risk-focus">Tiêu điểm rủi ro</button>
            <button class="chip" data-filter="circular">Circular</button>
            <button class="chip" data-filter="blast-radius">Blast Radius</button>
            <button class="chip" data-filter="cross-feature">Import chéo</button>
          </div>
          <div class="controls">
            <span id="trace-pill" class="pill pill-accent" style="display:none"></span>
            <div class="filter-group" id="zoom-controls">
              <button class="chip active" data-zoom="fit">Fit</button>
              <button class="chip" data-zoom="75">75%</button>
              <button class="chip" data-zoom="100">100%</button>
              <button class="chip" data-zoom="125">125%</button>
            </div>
          </div>
        </div>
        <div id="arch-stage" class="canvas-stage">
          <div id="arch-viewport" class="svg-viewport"></div>
          <aside id="arch-inspector" class="inspector" aria-label="Node Trace Inspector"></aside>
        </div>
      </section>

      <section id="panel-sequence" class="panel">
        <div class="subbar">
          <div style="font-size:12.5px;color:var(--text-secondary)">
            Luồng thực thi trích xuất trực tiếp từ diff PR · Nhấn vào participant hoặc bước để tô sáng chi tiết.
          </div>
          <button id="btn-seq-reset" class="btn" style="display:none">Bỏ chọn luồng</button>
        </div>
        <div id="seq-viewport" class="svg-viewport" style="max-height:56vh"></div>
        <div id="seq-steps-list" class="seq-steps-grid"></div>
      </section>

      <section id="panel-before-after" class="panel">
        <div id="ba-kpis" class="kpi-strip"></div>
        <div id="ba-svg-viewport" class="svg-viewport" style="min-height:240px;max-height:42vh"></div>
        <div id="ba-list" class="ba-list"></div>
      </section>
    </main>
  </div>

  <div id="toast" class="toast" role="status" aria-live="polite"></div>

  <script id="archify-data" type="application/json">${embeddedJson}</script>
  <script>
    (function () {
      'use strict';

      var DATA = JSON.parse(document.getElementById('archify-data').textContent || '{}');
      var SVG_NS = 'http://www.w3.org/2000/svg';

      var LANE_ORDER = ['contracts', 'core-services', 'routing-auth', 'ui-components', 'config-tests', 'external'];
      var LANE_META = {
        'contracts': { title: '1. Contracts & Models', accent: '#0ea5e9', headerBg: 'rgba(14,165,233,0.16)', colTint: 'rgba(14,165,233,0.055)' },
        'core-services': { title: '2. Core Services', accent: '#8b5cf6', headerBg: 'rgba(139,92,246,0.16)', colTint: 'rgba(139,92,246,0.055)' },
        'routing-auth': { title: '3. Routing & Bảo mật', accent: '#f59e0b', headerBg: 'rgba(245,158,11,0.16)', colTint: 'rgba(245,158,11,0.055)' },
        'ui-components': { title: '4. UI Components', accent: '#10b981', headerBg: 'rgba(16,185,129,0.16)', colTint: 'rgba(16,185,129,0.055)' },
        'config-tests': { title: '5. Config & Tests', accent: '#64748b', headerBg: 'rgba(100,116,139,0.16)', colTint: 'rgba(100,116,139,0.055)' },
        'external': { title: 'Ngoài PR (Blast Radius)', accent: '#f43f5e', headerBg: 'rgba(244,63,94,0.18)', colTint: 'rgba(244,63,94,0.07)' }
      };
      var RISK_ORDER = { critical: 0, high: 1, medium: 2, low: 3, noise: 4 };
      var RISK_HEX = { critical: '#f43f5e', high: '#f59e0b', medium: '#8b5cf6', low: '#10b981', noise: '#64748b' };
      var ROLE_META = {
        route: { label: 'Route', accent: '#f59e0b', bg: 'rgba(245,158,11,0.16)' },
        ui: { label: 'UI', accent: '#10b981', bg: 'rgba(16,185,129,0.16)' },
        service: { label: 'Service', accent: '#8b5cf6', bg: 'rgba(139,92,246,0.16)' },
        state: { label: 'State', accent: '#06b6d4', bg: 'rgba(6,182,212,0.16)' },
        api: { label: 'API', accent: '#0ea5e9', bg: 'rgba(14,165,233,0.16)' },
        external: { label: 'External', accent: '#f43f5e', bg: 'rgba(244,63,94,0.18)' }
      };
      var STATUS_META = {
        'broken-external': { label: 'Vỡ ngoài PR', cls: 'pill-err', color: '#f43f5e' },
        'circular': { label: 'Circular ↻', cls: 'pill-err', color: '#f43f5e' },
        'modified': { label: 'Cập nhật', cls: 'pill-warn', color: '#f59e0b' },
        'added': { label: 'Thêm mới', cls: 'pill-ok', color: '#10b981' },
        'removed': { label: 'Đã xoá', cls: 'pill-sky', color: '#64748b' }
      };

      var state = {
        tab: 'architecture',
        archFilter: 'all',
        zoom: 'fit',
        search: '',
        tracedNodeId: null,
        seqSelectedParticipantId: null,
        seqSelectedStepId: null,
        baFilter: 'all',
        theme: 'dark'
      };

      function esc(str) {
        return String(str == null ? '' : str)
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')
          .replace(/"/g, '&quot;')
          .replace(/'/g, '&#39;');
      }

      function trunc(str, max) {
        var s = String(str == null ? '' : str);
        return s.length <= max ? s : s.slice(0, max - 1) + '…';
      }

      function cssVar(name) {
        return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
      }

      function svgEl(tag, attrs, text) {
        var el = document.createElementNS(SVG_NS, tag);
        if (attrs) {
          Object.keys(attrs).forEach(function (k) {
            if (attrs[k] !== undefined && attrs[k] !== null) {
              el.setAttribute(k, String(attrs[k]));
            }
          });
        }
        if (text !== undefined) el.textContent = String(text);
        return el;
      }

      var toastTimer = null;
      function showToast(msg) {
        var el = document.getElementById('toast');
        el.textContent = msg;
        el.classList.add('show');
        clearTimeout(toastTimer);
        toastTimer = setTimeout(function () { el.classList.remove('show'); }, 2200);
      }

      // Theme initialization & toggle
      function applyTheme(theme) {
        state.theme = theme === 'light' ? 'light' : 'dark';
        document.documentElement.classList.remove('dark', 'light');
        document.documentElement.classList.add(state.theme);
        document.getElementById('theme-label').textContent = state.theme === 'dark' ? 'Daylight' : 'Obsidian';
        try { localStorage.setItem('prism-archify-theme', state.theme); } catch (_) {}
        renderActive();
      }

      try {
        var saved = localStorage.getItem('prism-archify-theme');
        if (saved === 'light' || saved === 'dark') state.theme = saved;
      } catch (_) {}

      // Badges
      document.getElementById('badge-arch').textContent = String((DATA.architecture && DATA.architecture.nodes ? DATA.architecture.nodes.length : 0));
      document.getElementById('badge-seq').textContent = String((DATA.sequence && DATA.sequence.steps ? DATA.sequence.steps.length : 0));
      document.getElementById('badge-ba').textContent = String((DATA.beforeAfter && DATA.beforeAfter.items ? DATA.beforeAfter.items.length : 0));

      // Validation Drawer
      function renderValidationDrawer() {
        var v = DATA.validation || { score: 100, valid: true, edgeCrossingsEstimate: 0, labelOverlapCount: 0, issues: [] };
        var drawer = document.getElementById('validation-drawer');
        var issuesHtml = (v.issues || []).length === 0
          ? '<div class="val-item">Không phát hiện cảnh báo bố cục nào. Sơ đồ đạt độ rõ nét tối ưu.</div>'
          : v.issues.map(function (iss) {
              var badgeCls = iss.severity === 'warning' ? 'pill-warn' : 'pill-sky';
              var resolved = iss.resolvedByLayout ? '<span class="val-resolved">Đã tự xử lý bởi layout</span>' : '';
              return '<div class="val-item"><span class="val-item-code ' + badgeCls + '">' + esc(iss.code) + '</span><span>' + esc(iss.message) + '</span>' + resolved + '</div>';
            }).join('');

        drawer.innerHTML =
          '<div class="val-grid">' +
            '<div class="val-metrics">' +
              '<span>Điểm rõ nét: <strong>' + esc(v.score) + '/100</strong> (' + (v.valid ? 'Đạt chuẩn' : 'Cần lọc bớt') + ')</span>' +
              '<span>Giao cắt ước tính: <strong>' + esc(v.edgeCrossingsEstimate) + '</strong></span>' +
              '<span>Nhãn sát nhau: <strong>' + esc(v.labelOverlapCount) + '</strong></span>' +
            '</div>' +
            '<button class="btn" id="btn-close-val">Đóng</button>' +
          '</div>' +
          '<div class="val-list">' + issuesHtml + '</div>';

        var closeBtn = document.getElementById('btn-close-val');
        if (closeBtn) closeBtn.onclick = function () { drawer.classList.remove('open'); };
      }
      renderValidationDrawer();

      // ======================================================================
      // Tab 1: Interactive Architecture & Blast Radius SVG + Click-to-Trace
      // ======================================================================

      function getFilteredArch() {
        var graph = DATA.architecture || { nodes: [], edges: [] };
        var nodes = graph.nodes || [];
        var edges = graph.edges || [];
        var mode = state.archFilter;

        if (mode === 'all') return { nodes: nodes, edges: edges };
        var ids = new Set();
        if (mode === 'circular') {
          var cEdges = edges.filter(function (e) { return e.kind === 'circular'; });
          cEdges.forEach(function (e) { ids.add(e.source); ids.add(e.target); });
          nodes.forEach(function (n) { if (n.hasCircular) ids.add(n.id); });
          return { nodes: nodes.filter(function (n) { return ids.has(n.id); }), edges: cEdges };
        }
        if (mode === 'blast-radius') {
          edges.filter(function (e) { return e.kind === 'blast-radius'; }).forEach(function (e) { ids.add(e.source); ids.add(e.target); });
          nodes.forEach(function (n) { if (n.isExternal || n.hasBlastRadius || n.compilerErrorCount > 0) ids.add(n.id); });
          return {
            nodes: nodes.filter(function (n) { return ids.has(n.id); }),
            edges: edges.filter(function (e) { return e.kind === 'blast-radius' || (ids.has(e.source) && ids.has(e.target)); })
          };
        }
        if (mode === 'cross-feature') {
          var cfEdges = edges.filter(function (e) { return e.kind === 'cross-feature'; });
          cfEdges.forEach(function (e) { ids.add(e.source); ids.add(e.target); });
          nodes.forEach(function (n) { if (n.hasCrossFeature) ids.add(n.id); });
          return { nodes: nodes.filter(function (n) { return ids.has(n.id); }), edges: cfEdges };
        }
        // risk-focus
        var seeds = new Set();
        nodes.forEach(function (n) {
          if (n.hasCircular || n.hasBlastRadius || n.hasCrossFeature || n.isExternal || n.criticalCount > 0 || n.compilerErrorCount > 0 || n.riskTier === 'critical') {
            seeds.add(n.id);
          }
        });
        seeds.forEach(function (id) { ids.add(id); });
        edges.forEach(function (e) {
          if (e.kind !== 'import' || seeds.has(e.source) || seeds.has(e.target)) {
            ids.add(e.source);
            ids.add(e.target);
          }
        });
        return {
          nodes: nodes.filter(function (n) { return ids.has(n.id); }),
          edges: edges.filter(function (e) { return ids.has(e.source) && ids.has(e.target); })
        };
      }

      function computeFullTrace(nodeId, edges) {
        if (!nodeId) return null;
        var outAdj = new Map();
        var inAdj = new Map();
        edges.forEach(function (e) {
          if (!outAdj.has(e.source)) outAdj.set(e.source, []);
          outAdj.get(e.source).push(e);
          if (!inAdj.has(e.target)) inAdj.set(e.target, []);
          inAdj.get(e.target).push(e);
          if (e.bidirectional) {
            if (!outAdj.has(e.target)) outAdj.set(e.target, []);
            outAdj.get(e.target).push(e);
            if (!inAdj.has(e.source)) inAdj.set(e.source, []);
            inAdj.get(e.source).push(e);
          }
        });

        var tracedNodes = new Set([nodeId]);
        var tracedEdges = new Set();

        // BFS downstream
        var qDown = [nodeId];
        var visDown = new Set([nodeId]);
        while (qDown.length) {
          var cur = qDown.shift();
          (outAdj.get(cur) || []).forEach(function (e) {
            var next = e.source === cur ? e.target : e.source;
            tracedEdges.add(e.id);
            tracedNodes.add(next);
            if (!visDown.has(next)) { visDown.add(next); qDown.push(next); }
          });
        }
        // BFS upstream
        var qUp = [nodeId];
        var visUp = new Set([nodeId]);
        while (qUp.length) {
          var curU = qUp.shift();
          (inAdj.get(curU) || []).forEach(function (e) {
            var prev = e.target === curU ? e.source : e.target;
            tracedEdges.add(e.id);
            tracedNodes.add(prev);
            if (!visUp.has(prev)) { visUp.add(prev); qUp.push(prev); }
          });
        }
        return { nodeIds: tracedNodes, edgeIds: tracedEdges };
      }

      function renderArchitecture() {
        var viewport = document.getElementById('arch-viewport');
        var inspector = document.getElementById('arch-inspector');
        var stage = document.getElementById('arch-stage');
        var tracePill = document.getElementById('trace-pill');

        var filtered = getFilteredArch();
        var nodes = filtered.nodes;
        var edges = filtered.edges;

        var query = state.search.trim().toLowerCase();
        var matchedIds = new Set();
        if (query) {
          nodes.forEach(function (n) {
            var hay = (n.label + ' ' + n.sublabel + ' ' + n.filePath + ' ' + (n.sampleSymbol || '')).toLowerCase();
            if (hay.indexOf(query) !== -1) matchedIds.add(n.id);
          });
        }
        updateSearchBadge(query ? matchedIds.size : null);

        if (state.tracedNodeId && !nodes.some(function (n) { return n.id === state.tracedNodeId; })) {
          state.tracedNodeId = null;
        }

        if (nodes.length === 0) {
          viewport.innerHTML = '<div class="empty-state">Không có node nào phù hợp bộ lọc hiện tại.</div>';
          inspector.classList.remove('open');
          stage.classList.remove('has-inspector');
          tracePill.style.display = 'none';
          return;
        }

        var hasInspector = Boolean(state.tracedNodeId && nodes.some(function (n) { return n.id === state.tracedNodeId; }));
        // Toggle inspector layout classes BEFORE measuring viewport.clientWidth so Fit zoom never overflows!
        stage.classList.toggle('has-inspector', hasInspector);
        inspector.classList.toggle('open', hasInspector);

        var PAD_X = 24, PAD_Y = 20, LANE_W = 248, LANE_GAP = 56, HDR_H = 42, LPAD_X = 12, LPAD_TOP = 12, LPAD_BOT = 18, NW = 224, NH = 74, NGAP = 14;
        var grouped = {};
        LANE_ORDER.forEach(function (l) { grouped[l] = []; });
        nodes.forEach(function (n) { (grouped[n.lane] || grouped['config-tests']).push(n); });
        var activeLanes = LANE_ORDER.filter(function (l) { return grouped[l].length > 0; });

        var maxInLane = 0;
        activeLanes.forEach(function (l) {
          grouped[l].sort(function (a, b) {
            var rA = RISK_ORDER[a.riskTier] !== undefined ? RISK_ORDER[a.riskTier] : 4;
            var rB = RISK_ORDER[b.riskTier] !== undefined ? RISK_ORDER[b.riskTier] : 4;
            return (b.compilerErrorCount - a.compilerErrorCount) ||
              (Number(b.hasCircular) - Number(a.hasCircular)) ||
              (Number(b.hasBlastRadius) - Number(a.hasBlastRadius)) ||
              (rA - rB) ||
              (b.riskScore - a.riskScore) ||
              a.label.localeCompare(b.label);
          });
          if (grouped[l].length > maxInLane) maxInLane = grouped[l].length;
        });

        var laneH = Math.max(250, HDR_H + LPAD_TOP + Math.max(1, maxInLane) * NH + Math.max(0, maxInLane - 1) * NGAP + LPAD_BOT);
        var totalW = Math.max(560, PAD_X * 2 + activeLanes.length * LANE_W + Math.max(0, activeLanes.length - 1) * LANE_GAP + 36);
        var totalH = PAD_Y * 2 + laneH;

        var posMap = new Map();
        var nodeMap = new Map();
        nodes.forEach(function (n) { nodeMap.set(n.id, n); });

        var trace = computeFullTrace(state.tracedNodeId, edges);
        var textPrimary = cssVar('--text-primary');
        var textSecondary = cssVar('--text-secondary');
        var cardFill = cssVar('--svg-card-fill');
        var extCardFill = cssVar('--svg-card-ext-fill');
        var pillFill = cssVar('--svg-pill-fill');
        var pillErrFill = cssVar('--svg-pill-err-fill');
        var pillAmberFill = cssVar('--svg-pill-amber-fill') || pillFill;
        var roseFg = cssVar('--svg-rose-fg') || '#fb7185';
        var amberFg = cssVar('--svg-amber-fg') || '#fbbf24';
        var purpleFg = cssVar('--svg-purple-fg') || '#c084fc';
        var importStroke = cssVar('--svg-edge-import');

        var svg = svgEl('svg', {
          id: 'active-svg-architecture',
          viewBox: '0 0 ' + totalW + ' ' + totalH,
          width: totalW,
          height: totalH,
          xmlns: SVG_NS
        });

        if (state.zoom === 'fit') {
          var availW = Math.max(280, viewport.clientWidth - 20);
          var scale = Math.min(1, availW / totalW);
          svg.style.width = Math.round(totalW * scale) + 'px';
          svg.style.height = Math.round(totalH * scale) + 'px';
        } else {
          var pct = Number(state.zoom) / 100;
          svg.style.width = Math.round(totalW * pct) + 'px';
          svg.style.height = Math.round(totalH * pct) + 'px';
        }

        // Defs (markers)
        var defs = svgEl('defs');
        [
          { id: 'arrow-import', color: importStroke },
          { id: 'arrow-blast', color: '#f43f5e' },
          { id: 'arrow-blast-clean', color: '#f59e0b' },
          { id: 'arrow-circ', color: '#f43f5e' },
          { id: 'arrow-cross', color: purpleFg }
        ].forEach(function (mk) {
          var marker = svgEl('marker', { id: mk.id, viewBox: '0 0 10 10', refX: 8, refY: 5, markerWidth: 6, markerHeight: 6, orient: 'auto-start-reverse' });
          marker.appendChild(svgEl('path', { d: 'M 0 1.5 L 8.5 5 L 0 8.5 z', fill: mk.color }));
          defs.appendChild(marker);
        });
        svg.appendChild(defs);

        // Background click clears trace (ignore drag-pan releases!)
        var bgRect = svgEl('rect', { x: 0, y: 0, width: totalW, height: totalH, fill: 'transparent' });
        bgRect.addEventListener('click', function () {
          if (viewport.dataset.panMoved === '1') {
            viewport.dataset.panMoved = '0';
            return;
          }
          if (state.tracedNodeId) { state.tracedNodeId = null; renderArchitecture(); }
        });
        svg.appendChild(bgRect);

        // Swimlanes
        activeLanes.forEach(function (laneId, lIdx) {
          var meta = LANE_META[laneId];
          var lx = PAD_X + lIdx * (LANE_W + LANE_GAP);
          var ly = PAD_Y;
          var laneG = svgEl('g');
          laneG.appendChild(svgEl('rect', { x: lx, y: ly, width: LANE_W, height: laneH, rx: 14, fill: meta.colTint }));
          laneG.appendChild(svgEl('rect', { x: lx, y: ly, width: LANE_W, height: HDR_H, rx: 14, fill: meta.headerBg }));
          laneG.appendChild(svgEl('circle', { cx: lx + 16, cy: ly + HDR_H / 2, r: 4, fill: meta.accent }));
          laneG.appendChild(svgEl('text', { x: lx + 28, y: ly + HDR_H / 2 + 4, fill: textPrimary, 'font-size': 12, 'font-weight': 700, 'font-family': 'var(--font-sans)' }, meta.title));
          laneG.appendChild(svgEl('text', { x: lx + LANE_W - 14, y: ly + HDR_H / 2 + 4, fill: textSecondary, 'font-size': 11, 'font-weight': 600, 'text-anchor': 'end', 'font-family': 'var(--font-sans)' }, String(grouped[laneId].length)));
          svg.appendChild(laneG);

          grouped[laneId].forEach(function (node, rIdx) {
            posMap.set(node.id, {
              node: node,
              laneIndex: lIdx,
              x: lx + LPAD_X,
              y: ly + HDR_H + LPAD_TOP + rIdx * (NH + NGAP)
            });
          });
        });

        // Edges layer
        var edgesLayer = svgEl('g');
        var pillsLayer = svgEl('g');
        var pairCounts = {};
        var pairSeen = {};
        var gutterBucketsByTarget = new Map();
        edges.forEach(function (e) {
          var k = [e.source, e.target].sort().join('|');
          pairCounts[k] = (pairCounts[k] || 0) + 1;
        });

        var sortedEdges = edges.slice().sort(function (a, b) {
          var p = { 'import': 0, 'cross-feature': 1, 'blast-radius': 2, 'circular': 3 };
          return (p[a.kind] || 0) - (p[b.kind] || 0);
        });

        sortedEdges.forEach(function (edge) {
          var src = posMap.get(edge.source);
          var tgt = posMap.get(edge.target);
          if (!src || !tgt) return;
          var k = [edge.source, edge.target].sort().join('|');
          var idx = pairSeen[k] || 0;
          pairSeen[k] = idx + 1;
          var spread = pairCounts[k] > 1 ? (idx - (pairCounts[k] - 1) / 2) * 10 : 0;

          var x1, y1, cx1, cy1, cx2, cy2, x2, y2;
          if (src.laneIndex === tgt.laneIndex) {
            x1 = src.x + NW; y1 = src.y + NH / 2 + spread;
            x2 = tgt.x + NW; y2 = tgt.y + NH / 2 + spread;
            var bulge = 32 + Math.min(34, Math.abs(y2 - y1) * 0.14) + Math.abs(spread);
            cx1 = x1 + bulge; cy1 = y1; cx2 = x2 + bulge; cy2 = y2;
          } else if (src.laneIndex < tgt.laneIndex) {
            x1 = src.x + NW; y1 = src.y + NH / 2 + spread;
            x2 = tgt.x; y2 = tgt.y + NH / 2 + spread;
            var dx = Math.max(42, (x2 - x1) * 0.42);
            var span = tgt.laneIndex - src.laneIndex;
            var lift = span > 1 ? -Math.min(34, (span - 1) * 16) : 0;
            cx1 = x1 + dx; cy1 = y1 + lift; cx2 = x2 - dx; cy2 = y2 + lift;
          } else {
            x1 = src.x; y1 = src.y + NH / 2 + spread;
            x2 = tgt.x + NW; y2 = tgt.y + NH / 2 + spread;
            var dxR = Math.max(42, (x1 - x2) * 0.42);
            var spanR = src.laneIndex - tgt.laneIndex;
            var drop = spanR > 1 ? Math.min(34, (spanR - 1) * 16) : 10;
            cx1 = x1 - dxR; cy1 = y1 + drop; cx2 = x2 + dxR; cy2 = y2 + drop;
          }

          var d = 'M ' + x1.toFixed(1) + ' ' + y1.toFixed(1) + ' C ' + cx1.toFixed(1) + ' ' + cy1.toFixed(1) + ', ' + cx2.toFixed(1) + ' ' + cy2.toFixed(1) + ', ' + x2.toFixed(1) + ' ' + y2.toFixed(1);
          var isTraced = !trace || trace.edgeIds.has(edge.id);
          var isBrokenBlast = edge.kind === 'blast-radius' && Boolean(edge.diagnosticCode);
          var stroke = edge.kind === 'circular' || isBrokenBlast
            ? '#f43f5e'
            : edge.kind === 'blast-radius'
              ? '#f59e0b'
              : edge.kind === 'cross-feature'
                ? purpleFg
                : importStroke;
          var sw = edge.kind === 'circular' ? 2.4 : isBrokenBlast ? 2.1 : edge.kind === 'blast-radius' ? 1.85 : edge.kind === 'cross-feature' ? 1.8 : 1.35;
          var dash = edge.kind === 'blast-radius' ? '6 4' : edge.kind === 'cross-feature' ? '4 3' : undefined;
          var markerEnd = edge.kind === 'circular'
            ? 'url(#arrow-circ)'
            : isBrokenBlast
              ? 'url(#arrow-blast)'
              : edge.kind === 'blast-radius'
                ? 'url(#arrow-blast-clean)'
                : edge.kind === 'cross-feature'
                  ? 'url(#arrow-cross)'
                  : 'url(#arrow-import)';
          var op = isTraced ? (edge.kind === 'import' ? 0.72 : 0.94) : 0.09;

          edgesLayer.appendChild(svgEl('path', {
            class: 'svg-edge',
            d: d,
            fill: 'none',
            stroke: stroke,
            'stroke-width': isTraced && trace ? sw + 0.6 : sw,
            'stroke-dasharray': dash,
            'marker-end': markerEnd,
            'marker-start': edge.bidirectional ? 'url(#arrow-circ)' : undefined,
            opacity: op
          }));

          var pillText = null;
          if (edge.kind === 'circular') pillText = 'Circular ↻';
          else if (edge.kind === 'blast-radius') pillText = edge.diagnosticCode || (edge.label ? trunc(edge.label, 9) : null);
          else if (edge.kind === 'cross-feature' && (state.archFilter === 'cross-feature' || (trace && trace.edgeIds.has(edge.id)))) pillText = 'Import chéo';

          if (pillText) {
            var isGutter = edge.kind === 'blast-radius' && src.laneIndex < tgt.laneIndex;
            if (isGutter) {
              if (!gutterBucketsByTarget.has(edge.target)) gutterBucketsByTarget.set(edge.target, new Map());
              var tMap = gutterBucketsByTarget.get(edge.target);
              var bKey = pillText;
              var curB = tMap.get(bKey);
              if (curB) {
                curB.count += 1;
                curB.isBroken = curB.isBroken || isBrokenBlast;
                curB.anyTraced = curB.anyTraced || isTraced;
              } else {
                tMap.set(bKey, { text: pillText, count: 1, isBroken: isBrokenBlast, anyTraced: isTraced });
              }
            } else {
              var t = 0.5;
              var mt = 1 - t;
              var bx = mt*mt*mt*x1 + 3*mt*mt*t*cx1 + 3*mt*t*t*cx2 + t*t*t*x2;
              var by = mt*mt*mt*y1 + 3*mt*mt*t*cy1 + 3*mt*t*t*cy2 + t*t*t*y2;
              var pw = Math.max(46, pillText.length * 6.0 + 12);
              var pg = svgEl('g', { opacity: isTraced ? 0.96 : 0.1 });
              var isErrPill = edge.kind === 'circular' || isBrokenBlast;
              var isAmberPill = edge.kind === 'blast-radius' && !isBrokenBlast;
              pg.appendChild(svgEl('rect', { x: bx - pw / 2, y: by - 9, width: pw, height: 18, rx: 9, fill: isErrPill ? pillErrFill : isAmberPill ? pillAmberFill : pillFill }));
              pg.appendChild(svgEl('text', { x: bx, y: by + 3.5, fill: isErrPill ? roseFg : isAmberPill ? amberFg : purpleFg, 'font-size': 10, 'font-weight': 700, 'text-anchor': 'middle', 'font-family': 'var(--font-mono)' }, pillText));
              pillsLayer.appendChild(pg);
            }
          }
        });

        // Render deduplicated gutter pills cleanly inside the 80px left gutter of each target card
        gutterBucketsByTarget.forEach(function (tMap, targetId) {
          var tgtPos = posMap.get(targetId);
          if (!tgtPos) return;
          var list = Array.from(tMap.values());
          list.sort(function (a, b) {
            return (Number(b.anyTraced) - Number(a.anyTraced)) || (Number(b.isBroken) - Number(a.isBroken)) || a.text.localeCompare(b.text);
          });
          var baseCenterY = tgtPos.y + NH / 2;
          list.forEach(function (b, idx) {
            var disp = b.count > 1 ? (trunc(b.text, 7) + ' ×' + b.count) : trunc(b.text, 9);
            var pw = Math.min(68, Math.max(44, disp.length * 5.6 + 12));
            var lx = tgtPos.x - pw / 2 - 10;
            var shift = list.length > 1 ? (idx - (list.length - 1) / 2) * 20 : 0;
            var ly = baseCenterY + shift;
            var pg = svgEl('g', { opacity: b.anyTraced ? 0.96 : 0.12 });
            pg.appendChild(svgEl('rect', { x: lx - pw / 2, y: ly - 9, width: pw, height: 18, rx: 9, fill: b.isBroken ? pillErrFill : pillAmberFill }));
            pg.appendChild(svgEl('text', { x: lx, y: ly + 3.5, fill: b.isBroken ? roseFg : amberFg, 'font-size': 9.5, 'font-weight': 700, 'text-anchor': 'middle', 'font-family': 'var(--font-mono)' }, disp));
            pillsLayer.appendChild(pg);
          });
        });
        svg.appendChild(edgesLayer);

        // Nodes layer
        var nodesLayer = svgEl('g');
        posMap.forEach(function (pos) {
          var n = pos.node;
          var inTrace = !trace || trace.nodeIds.has(n.id);
          var inSearch = !query || matchedIds.has(n.id);
          var dimmed = !inTrace || !inSearch;
          var isSelected = state.tracedNodeId === n.id;
          var riskHex = RISK_HEX[n.riskTier] || '#64748b';

          var g = svgEl('g', { class: 'svg-node', opacity: dimmed ? 0.22 : 1 });
          g.addEventListener('click', function (ev) {
            ev.stopPropagation();
            state.tracedNodeId = state.tracedNodeId === n.id ? null : n.id;
            renderArchitecture();
          });

          if (isSelected || (query && matchedIds.has(n.id))) {
            g.appendChild(svgEl('rect', {
              x: pos.x - 3, y: pos.y - 3, width: NW + 6, height: NH + 6, rx: 14,
              fill: 'none', stroke: isSelected ? '#8b5cf6' : '#22d3ee', 'stroke-width': 2.2
            }));
          }

          g.appendChild(svgEl('rect', {
            x: pos.x, y: pos.y, width: NW, height: NH, rx: 11,
            fill: n.isExternal ? extCardFill : cardFill
          }));
          g.appendChild(svgEl('rect', { x: pos.x, y: pos.y + 8, width: 4, height: NH - 16, rx: 2, fill: riskHex }));
          g.appendChild(svgEl('text', { x: pos.x + 12, y: pos.y + 22, fill: textPrimary, 'font-size': 12.2, 'font-weight': 700, 'font-family': 'var(--font-sans)' }, trunc(n.label, 25)));
          g.appendChild(svgEl('text', { x: pos.x + 12, y: pos.y + 38, fill: textSecondary, 'font-size': 10.5, 'font-family': 'var(--font-mono)' }, trunc(n.sublabel || n.filePath, 28)));

          // Compact tonal badges (WCAG AA compliant in both Dark & Light Mode)
          var badges = [];
          if (n.compilerErrorCount > 0) badges.push({ t: 'TS ×' + n.compilerErrorCount, bg: 'rgba(244,63,94,0.18)', fg: roseFg });
          if (n.hasCircular) badges.push({ t: 'Circular ↻', bg: 'rgba(244,63,94,0.16)', fg: roseFg });
          if (n.findingCount > 0 && !n.isExternal) badges.push({ t: n.findingCount + ' lỗi', bg: n.criticalCount > 0 ? 'rgba(244,63,94,0.16)' : 'rgba(245,158,11,0.16)', fg: n.criticalCount > 0 ? roseFg : amberFg });
          if (n.isExternal) badges.push({ t: n.line ? 'Blast · L' + n.line : 'Blast', bg: n.compilerErrorCount > 0 ? 'rgba(244,63,94,0.16)' : 'rgba(245,158,11,0.16)', fg: n.compilerErrorCount > 0 ? roseFg : amberFg });
          else if (n.hasBlastRadius) badges.push({ t: 'Blast', bg: 'rgba(245,158,11,0.16)', fg: amberFg });

          var bx = pos.x + 12;
          badges.slice(0, 3).forEach(function (b) {
            var bw = Math.max(40, b.t.length * 6 + 11);
            if (bx + bw > pos.x + NW - 8) return;
            g.appendChild(svgEl('rect', { x: bx, y: pos.y + 48, width: bw, height: 17, rx: 6, fill: b.bg }));
            g.appendChild(svgEl('text', { x: bx + bw / 2, y: pos.y + 60, fill: b.fg, 'font-size': 9.8, 'font-weight': 700, 'text-anchor': 'middle', 'font-family': 'var(--font-sans)' }, b.t));
            bx += bw + 5;
          });

          nodesLayer.appendChild(g);
        });
        svg.appendChild(nodesLayer);
        svg.appendChild(pillsLayer);

        viewport.innerHTML = '';
        viewport.appendChild(svg);

        // Inspector for traced node
        if (state.tracedNodeId && nodeMap.has(state.tracedNodeId)) {
          var sel = nodeMap.get(state.tracedNodeId);
          tracePill.style.display = 'inline-flex';
          tracePill.textContent = 'Trace: ' + trunc(sel.label, 22) + ' (' + trace.nodeIds.size + ' nodes) ×';
          stage.classList.add('has-inspector');
          inspector.classList.add('open');

          var upstream = [];
          var downstream = [];
          edges.forEach(function (e) {
            if (e.target === sel.id && nodeMap.has(e.source)) {
              if (!upstream.some(function (x) { return x.node.id === e.source && x.edge.id === e.id; })) {
                upstream.push({ node: nodeMap.get(e.source), edge: e });
              }
              if (e.bidirectional && !downstream.some(function (x) { return x.node.id === e.source && x.edge.id === e.id; })) {
                downstream.push({ node: nodeMap.get(e.source), edge: e });
              }
            }
            if (e.source === sel.id && nodeMap.has(e.target)) {
              if (!downstream.some(function (x) { return x.node.id === e.target && x.edge.id === e.id; })) {
                downstream.push({ node: nodeMap.get(e.target), edge: e });
              }
              if (e.bidirectional && !upstream.some(function (x) { return x.node.id === e.target && x.edge.id === e.id; })) {
                upstream.push({ node: nodeMap.get(e.target), edge: e });
              }
            }
          });

          var renderRelList = function (items) {
            if (!items.length) return '<div style="font-size:11.5px;color:var(--text-muted)">Không có liên kết trực tiếp</div>';
            return items.map(function (it) {
              var tag = it.edge.diagnosticCode || it.edge.label || it.edge.kind;
              return '<button class="insp-rel-btn" data-jump-node="' + esc(it.node.id) + '"><span>' + esc(trunc(it.node.label, 24)) + '</span><span style="font-size:10.5px;color:var(--text-muted)">' + esc(trunc(tag, 14)) + '</span></button>';
            }).join('');
          };

          inspector.innerHTML =
            '<div class="insp-head">' +
              '<div><div class="insp-title">' + esc(sel.label) + '</div><div style="font-size:11.5px;color:var(--text-secondary)">' + esc((LANE_META[sel.lane] && LANE_META[sel.lane].title) || sel.lane) + ' · Risk ' + esc(sel.riskScore) + '</div></div>' +
              '<button class="btn" id="btn-close-insp" style="padding:4px 8px">✕</button>' +
            '</div>' +
            '<div class="insp-path">' + esc(sel.filePath + (sel.line ? ':' + sel.line : '')) + '</div>' +
            '<div style="display:flex;flex-wrap:wrap;gap:6px">' +
              '<span class="pill ' + (sel.riskTier === 'critical' ? 'pill-err' : sel.riskTier === 'high' ? 'pill-warn' : 'pill-sky') + '">' + esc(sel.riskTier.toUpperCase()) + '</span>' +
              (sel.compilerErrorCount > 0 ? '<span class="pill pill-err">TS ×' + esc(sel.compilerErrorCount) + '</span>' : '') +
              (sel.hasCircular ? '<span class="pill pill-err">Circular ↻</span>' : '') +
              (sel.findingCount > 0 ? '<span class="pill pill-warn">' + esc(sel.findingCount) + ' lỗi</span>' : '') +
            '</div>' +
            '<div><div class="insp-section-title">Upstream (' + upstream.length + ')</div><div class="insp-rel-list">' + renderRelList(upstream) + '</div></div>' +
            '<div><div class="insp-section-title">Downstream (' + downstream.length + ')</div><div class="insp-rel-list">' + renderRelList(downstream) + '</div></div>';

          document.getElementById('btn-close-insp').onclick = function () {
            state.tracedNodeId = null;
            renderArchitecture();
          };
          inspector.querySelectorAll('[data-jump-node]').forEach(function (btn) {
            btn.onclick = function () {
              state.tracedNodeId = btn.getAttribute('data-jump-node');
              renderArchitecture();
            };
          });
        } else {
          tracePill.style.display = 'none';
          inspector.classList.remove('open');
          stage.classList.remove('has-inspector');
        }
      }

      // ======================================================================
      // Tab 2: Interactive Sequence / Data Flow Diagram
      // ======================================================================

      function renderSequence() {
        var viewport = document.getElementById('seq-viewport');
        var listEl = document.getElementById('seq-steps-list');
        var resetBtn = document.getElementById('btn-seq-reset');

        var seq = DATA.sequence || { participants: [], steps: [] };
        var participants = seq.participants || [];
        var steps = seq.steps || [];
        var query = state.search.trim().toLowerCase();

        var matchCount = 0;
        var matchedPids = new Set();
        var matchedSids = new Set();
        if (query) {
          participants.forEach(function (p) {
            if ((p.label + ' ' + p.sublabel + ' ' + (p.filePath || '') + ' ' + p.role).toLowerCase().indexOf(query) !== -1) {
              matchedPids.add(p.id);
              matchCount++;
            }
          });
          steps.forEach(function (s) {
            if ((s.label + ' ' + (s.detail || '') + ' ' + (s.filePath || '') + ' ' + (s.diagnosticCode || '')).toLowerCase().indexOf(query) !== -1) {
              matchedSids.add(s.id);
              matchCount++;
            }
          });
        }
        updateSearchBadge(query ? matchCount : null);

        resetBtn.style.display = (state.seqSelectedParticipantId || state.seqSelectedStepId) ? 'inline-flex' : 'none';

        if (participants.length === 0) {
          viewport.innerHTML = '<div class="empty-state">Không phát hiện luồng thực thi runtime nào trong diff của PR này.</div>';
          listEl.innerHTML = '';
          return;
        }

        var COL_W = 166;
        var COL_GAP = 16;
        var PAD_X = 24;
        var TOP_Y = 20;
        var HDR_H = 56;
        var ROW_H = 50;
        var lastParticipantId = participants.length > 0 ? participants[participants.length - 1].id : null;
        var hasRightSelfCall = Boolean(lastParticipantId && steps.some(function (s) { return s.fromId === lastParticipantId && s.toId === lastParticipantId; }));
        var extraRightPad = hasRightSelfCall ? 150 : 0;
        var totalW = Math.max(580, PAD_X * 2 + participants.length * COL_W + Math.max(0, participants.length - 1) * COL_GAP + extraRightPad);
        var totalH = Math.max(240, TOP_Y + HDR_H + 34 + Math.max(1, steps.length) * ROW_H + 30);

        var textPrimary = cssVar('--text-primary');
        var textSecondary = cssVar('--text-secondary');
        var cardFill = cssVar('--svg-card-fill');
        var pillFill = cssVar('--svg-pill-fill');
        var pillErrFill = cssVar('--svg-pill-err-fill');
        var lifelineStroke = cssVar('--svg-lifeline');
        var roseFg = cssVar('--svg-rose-fg') || '#fb7185';
        var roleTextMap = {
          route: cssVar('--svg-amber-fg') || '#f59e0b',
          ui: cssVar('--svg-emerald-fg') || '#10b981',
          service: cssVar('--svg-purple-fg') || '#8b5cf6',
          state: cssVar('--svg-cyan-fg') || '#06b6d4',
          api: cssVar('--svg-sky-fg') || '#0ea5e9',
          external: roseFg
        };

        var svg = svgEl('svg', {
          id: 'active-svg-sequence',
          viewBox: '0 0 ' + totalW + ' ' + totalH,
          width: totalW,
          height: totalH,
          xmlns: SVG_NS
        });

        var defs = svgEl('defs');
        [
          { id: 'seq-arr-call', color: '#8b5cf6' },
          { id: 'seq-arr-http', color: '#0ea5e9' },
          { id: 'seq-arr-signal', color: '#10b981' },
          { id: 'seq-arr-err', color: '#f43f5e' }
        ].forEach(function (mk) {
          var m = svgEl('marker', { id: mk.id, viewBox: '0 0 10 10', refX: 8.5, refY: 5, markerWidth: 6.5, markerHeight: 6.5, orient: 'auto' });
          m.appendChild(svgEl('path', { d: 'M 0 1.5 L 9 5 L 0 8.5 z', fill: mk.color }));
          defs.appendChild(m);
        });
        svg.appendChild(defs);

        var colCenterX = {};
        var pById = {};
        participants.forEach(function (p, i) {
          var cx = PAD_X + i * (COL_W + COL_GAP) + COL_W / 2;
          colCenterX[p.id] = cx;
          pById[p.id] = p;
        });

        // Lifelines & headers
        participants.forEach(function (p) {
          var cx = colCenterX[p.id];
          var x = cx - COL_W / 2;
          var rm = ROLE_META[p.role] || ROLE_META.service;
          var activeP =
            (!state.seqSelectedParticipantId && !state.seqSelectedStepId) ||
            state.seqSelectedParticipantId === p.id ||
            (state.seqSelectedStepId && steps.some(function (s) { return s.id === state.seqSelectedStepId && (s.fromId === p.id || s.toId === p.id); }));
          var searchDim = query && !matchedPids.has(p.id) && !steps.some(function (s) { return matchedSids.has(s.id) && (s.fromId === p.id || s.toId === p.id); });

          svg.appendChild(svgEl('line', {
            x1: cx, y1: TOP_Y + HDR_H, x2: cx, y2: totalH - 18,
            stroke: lifelineStroke, 'stroke-width': 1.5, 'stroke-dasharray': '5 5',
            opacity: activeP && !searchDim ? 1 : 0.25
          }));

          var pg = svgEl('g', { class: 'svg-node', opacity: activeP && !searchDim ? 1 : 0.3 });
          pg.addEventListener('click', function () {
            state.seqSelectedStepId = null;
            state.seqSelectedParticipantId = state.seqSelectedParticipantId === p.id ? null : p.id;
            renderSequence();
          });

          if (state.seqSelectedParticipantId === p.id || (query && matchedPids.has(p.id))) {
            pg.appendChild(svgEl('rect', { x: x - 2.5, y: TOP_Y - 2.5, width: COL_W + 5, height: HDR_H + 5, rx: 14, fill: 'none', stroke: rm.accent, 'stroke-width': 2 }));
          }
          pg.appendChild(svgEl('rect', { x: x, y: TOP_Y, width: COL_W, height: HDR_H, rx: 12, fill: cardFill }));
          pg.appendChild(svgEl('rect', { x: x + 10, y: TOP_Y + 8, width: 52, height: 15, rx: 6, fill: rm.bg }));
          pg.appendChild(svgEl('text', { x: x + 36, y: TOP_Y + 18.5, fill: roleTextMap[p.role] || rm.accent, 'font-size': 9.5, 'font-weight': 700, 'text-anchor': 'middle', 'font-family': 'var(--font-sans)' }, rm.label.toUpperCase()));
          pg.appendChild(svgEl('text', { x: x + 10, y: TOP_Y + 37, fill: textPrimary, 'font-size': 11.5, 'font-weight': 700, 'font-family': 'var(--font-sans)' }, trunc(p.label, 20)));
          pg.appendChild(svgEl('text', { x: x + 10, y: TOP_Y + 50, fill: textSecondary, 'font-size': 9.8, 'font-family': 'var(--font-mono)' }, trunc(p.sublabel, 23)));
          svg.appendChild(pg);
        });

        // Sequence Steps
        steps.forEach(function (step, idx) {
          var x1 = colCenterX[step.fromId];
          var x2 = colCenterX[step.toId];
          if (x1 === undefined || x2 === undefined) return;
          var y = TOP_Y + HDR_H + 38 + idx * ROW_H;

          var isHighlighted =
            (!state.seqSelectedParticipantId && !state.seqSelectedStepId) ||
            state.seqSelectedStepId === step.id ||
            (state.seqSelectedParticipantId && (step.fromId === state.seqSelectedParticipantId || step.toId === state.seqSelectedParticipantId));
          var searchDim = query && !matchedSids.has(step.id) && !matchedPids.has(step.fromId) && !matchedPids.has(step.toId);

          var color = step.kind === 'broken' || step.kind === 'circular' ? '#f43f5e' : step.kind === 'http' ? '#0ea5e9' : step.kind === 'signal' ? '#10b981' : '#8b5cf6';
          var marker = step.kind === 'broken' || step.kind === 'circular' ? 'url(#seq-arr-err)' : step.kind === 'http' ? 'url(#seq-arr-http)' : step.kind === 'signal' ? 'url(#seq-arr-signal)' : 'url(#seq-arr-call)';
          var dash = step.kind === 'signal' ? '5 4' : step.kind === 'broken' ? '6 3' : undefined;

          var sg = svgEl('g', { class: 'svg-seq-step', opacity: isHighlighted && !searchDim ? 1 : 0.2 });
          sg.addEventListener('click', function () {
            state.seqSelectedParticipantId = null;
            state.seqSelectedStepId = state.seqSelectedStepId === step.id ? null : step.id;
            renderSequence();
          });

          if (x1 === x2) {
            sg.appendChild(svgEl('path', {
              d: 'M ' + x1 + ' ' + y + ' C ' + (x1 + 48) + ' ' + y + ', ' + (x1 + 48) + ' ' + (y + 22) + ', ' + (x1 + 6) + ' ' + (y + 22),
              fill: 'none', stroke: color, 'stroke-width': 2, 'stroke-dasharray': dash, 'marker-end': marker
            }));
          } else {
            var dir = x2 > x1 ? 1 : -1;
            sg.appendChild(svgEl('line', {
              x1: x1, y1: y, x2: x2 - dir * 5, y2: y,
              stroke: color, 'stroke-width': state.seqSelectedStepId === step.id ? 2.8 : 2, 'stroke-dasharray': dash, 'marker-end': marker
            }));
            if (step.kind === 'broken') {
              var cx = x2 - dir * 14;
              sg.appendChild(svgEl('line', { x1: cx - 4, y1: y - 4, x2: cx + 4, y2: y + 4, stroke: '#f43f5e', 'stroke-width': 2 }));
              sg.appendChild(svgEl('line', { x1: cx - 4, y1: y + 4, x2: cx + 4, y2: y - 4, stroke: '#f43f5e', 'stroke-width': 2 }));
            }
          }

          var midX = x1 === x2 ? x1 + 62 : (x1 + x2) / 2;
          var spanPx = x1 === x2 ? 155 : Math.max(150, Math.abs(x2 - x1) - 18);
          var maxChars = Math.max(16, Math.min(34, Math.floor((spanPx - 20) / 6.1)));
          var pillTxt = '#' + step.order + ' ' + trunc(step.label, maxChars);
          var pw = Math.min(spanPx, Math.max(76, pillTxt.length * 6.1 + 16));
          var isErr = step.kind === 'broken' || step.kind === 'circular';
          sg.appendChild(svgEl('rect', { x: midX - pw / 2, y: y - 22, width: pw, height: 19, rx: 9.5, fill: isErr ? pillErrFill : pillFill }));
          sg.appendChild(svgEl('text', { x: midX, y: y - 9, fill: isErr ? roseFg : textPrimary, 'font-size': 10.5, 'font-weight': 650, 'text-anchor': 'middle', 'font-family': 'var(--font-mono)' }, pillTxt));

          svg.appendChild(sg);
        });

        viewport.innerHTML = '';
        viewport.appendChild(svg);

        // Step cards below
        listEl.innerHTML = steps.map(function (s) {
          var fromP = pById[s.fromId];
          var toP = pById[s.toId];
          var isSel = state.seqSelectedStepId === s.id;
          var kindCls = s.kind === 'broken' || s.kind === 'circular' ? 'pill-err' : s.kind === 'http' ? 'pill-sky' : s.kind === 'signal' ? 'pill-ok' : 'pill-accent';
          return '<div class="seq-step-card' + (isSel ? ' active' : '') + '" data-seq-step="' + esc(s.id) + '">' +
            '<div class="seq-step-top">' +
              '<span class="seq-num">' + esc(s.order) + '</span>' +
              '<span class="pill ' + kindCls + '" style="padding:2px 7px;font-size:10px">' + esc(s.kind.toUpperCase()) + '</span>' +
              '<span class="seq-label" title="' + esc(s.label) + '">' + esc(s.label) + '</span>' +
            '</div>' +
            '<div class="seq-meta">' + esc((fromP ? fromP.label : s.fromId) + ' → ' + (toP ? toP.label : s.toId)) + '</div>' +
            (s.filePath ? '<div class="seq-meta" style="color:var(--text-muted);margin-top:3px">' + esc(s.filePath + (s.line ? ':' + s.line : '')) + '</div>' : '') +
          '</div>';
        }).join('');

        listEl.querySelectorAll('[data-seq-step]').forEach(function (card) {
          card.onclick = function () {
            var id = card.getAttribute('data-seq-step');
            state.seqSelectedParticipantId = null;
            state.seqSelectedStepId = state.seqSelectedStepId === id ? null : id;
            renderSequence();
          };
        });
      }

      // ======================================================================
      // Tab 3: Before ↔ After Structural Diff + SVG Overview
      // ======================================================================

      function renderBeforeAfter() {
        var ba = DATA.beforeAfter || { items: [], summary: { added: 0, modified: 0, removed: 0, brokenExternal: 0, circularPairs: 0 } };
        var sum = ba.summary;
        var kpisEl = document.getElementById('ba-kpis');
        var svgVp = document.getElementById('ba-svg-viewport');
        var listEl = document.getElementById('ba-list');

        var kpis = [
          { key: 'all', num: ba.items.length, label: 'Tất cả thay đổi', color: 'var(--text-primary)' },
          { key: 'broken-external', num: sum.brokenExternal, label: 'Vỡ ngoài PR', color: 'var(--rose)' },
          { key: 'circular', num: sum.circularPairs, label: 'Vòng lặp Circular', color: 'var(--rose)' },
          { key: 'modified', num: sum.modified, label: 'Cập nhật', color: 'var(--amber)' },
          { key: 'added', num: sum.added, label: 'Thêm mới', color: 'var(--emerald)' },
          { key: 'removed', num: sum.removed, label: 'Đã xoá', color: 'var(--text-secondary)' }
        ];

        kpisEl.innerHTML = kpis.map(function (k) {
          return '<button class="kpi-card' + (state.baFilter === k.key ? ' active' : '') + '" data-ba-filter="' + esc(k.key) + '">' +
            '<div class="kpi-num" style="color:' + k.color + '">' + esc(k.num) + '</div>' +
            '<div class="kpi-label">' + esc(k.label) + '</div>' +
          '</button>';
        }).join('');

        kpisEl.querySelectorAll('[data-ba-filter]').forEach(function (btn) {
          btn.onclick = function () {
            state.baFilter = btn.getAttribute('data-ba-filter');
            renderBeforeAfter();
          };
        });

        var query = state.search.trim().toLowerCase();
        var items = (ba.items || []).filter(function (it) {
          if (state.baFilter !== 'all' && it.status !== state.baFilter) return false;
          if (!query) return true;
          return (it.label + ' ' + it.sublabel + ' ' + it.filePath + ' ' + it.beforeSummary + ' ' + it.afterSummary).toLowerCase().indexOf(query) !== -1;
        });
        updateSearchBadge(query ? items.length : null);

        // Render publication-ready Before ↔ After SVG overview
        var svgItems = items.slice(0, 12);
        if (svgItems.length === 0) {
          svgVp.innerHTML = '<div class="empty-state">Không có mục Trước ↔ Sau phù hợp.</div>';
          listEl.innerHTML = '';
          return;
        }

        var W = 920, COL_W = 350, LEFT_X = 24, RIGHT_X = W - 24 - COL_W, ROW_H = 52, TOP = 54;
        var H = TOP + svgItems.length * ROW_H + 18;
        var textPrimary = cssVar('--text-primary');
        var textSecondary = cssVar('--text-secondary');
        var cardFill = cssVar('--svg-card-fill');
        var extCardFill = cssVar('--svg-card-ext-fill');
        var roseFgBa = cssVar('--svg-rose-fg') || '#fb7185';
        var baColorMap = {
          'broken-external': roseFgBa,
          'circular': roseFgBa,
          'modified': cssVar('--svg-amber-fg') || '#f59e0b',
          'added': cssVar('--svg-emerald-fg') || '#10b981',
          'removed': textSecondary
        };

        var svg = svgEl('svg', { id: 'active-svg-before-after', viewBox: '0 0 ' + W + ' ' + H, width: W, height: H, xmlns: SVG_NS });
        svg.appendChild(svgEl('text', { x: LEFT_X + 6, y: 30, fill: textSecondary, 'font-size': 12, 'font-weight': 700, 'font-family': 'var(--font-sans)' }, 'TRƯỚC PR (BASELINE)'));
        svg.appendChild(svgEl('text', { x: RIGHT_X + 6, y: 30, fill: textPrimary, 'font-size': 12, 'font-weight': 700, 'font-family': 'var(--font-sans)' }, 'SAU PR (HEAD & BLAST RADIUS)'));

        svgItems.forEach(function (it, idx) {
          var y = TOP + idx * ROW_H;
          var sm = STATUS_META[it.status] || STATUS_META.modified;
          var isErr = it.status === 'broken-external' || it.status === 'circular';

          svg.appendChild(svgEl('rect', { x: LEFT_X, y: y, width: COL_W, height: 42, rx: 10, fill: cardFill }));
          svg.appendChild(svgEl('text', { x: LEFT_X + 12, y: y + 17, fill: textPrimary, 'font-size': 11.5, 'font-weight': 700, 'font-family': 'var(--font-sans)' }, trunc(it.label, 38)));
          svg.appendChild(svgEl('text', { x: LEFT_X + 12, y: y + 33, fill: textSecondary, 'font-size': 10.2, 'font-family': 'var(--font-sans)' }, trunc(it.beforeSummary, 48)));

          svg.appendChild(svgEl('rect', { x: RIGHT_X, y: y, width: COL_W, height: 42, rx: 10, fill: isErr ? extCardFill : cardFill }));
          svg.appendChild(svgEl('rect', { x: RIGHT_X, y: y + 6, width: 4, height: 30, rx: 2, fill: sm.color }));
          svg.appendChild(svgEl('text', { x: RIGHT_X + 12, y: y + 17, fill: textPrimary, 'font-size': 11.5, 'font-weight': 700, 'font-family': 'var(--font-sans)' }, trunc(it.label, 38)));
          svg.appendChild(svgEl('text', { x: RIGHT_X + 12, y: y + 33, fill: isErr ? roseFgBa : textSecondary, 'font-size': 10.2, 'font-family': 'var(--font-sans)' }, trunc(it.afterSummary, 48)));

          var mx1 = LEFT_X + COL_W + 8, mx2 = RIGHT_X - 8, cy = y + 21;
          svg.appendChild(svgEl('line', { x1: mx1, y1: cy, x2: mx2, y2: cy, stroke: sm.color, 'stroke-width': 1.8, 'stroke-dasharray': isErr ? '5 3' : undefined }));
          var bw = Math.max(66, sm.label.length * 6.5 + 14);
          var cx = (mx1 + mx2) / 2;
          svg.appendChild(svgEl('rect', { x: cx - bw / 2, y: cy - 9, width: bw, height: 18, rx: 9, fill: cssVar('--svg-pill-fill') }));
          svg.appendChild(svgEl('text', { x: cx, y: cy + 3.5, fill: baColorMap[it.status] || sm.color, 'font-size': 9.8, 'font-weight': 700, 'text-anchor': 'middle', 'font-family': 'var(--font-sans)' }, sm.label));
        });

        svgVp.innerHTML = '';
        svgVp.appendChild(svg);

        // Detailed cards
        listEl.innerHTML = items.map(function (it) {
          var sm = STATUS_META[it.status] || STATUS_META.modified;
          var afterBoxCls = it.status === 'broken-external' || it.status === 'circular'
            ? 'ba-box ba-box-after-err'
            : it.status === 'added'
              ? 'ba-box ba-box-after-ok'
              : it.status === 'modified' && it.findingCount > 0
                ? 'ba-box ba-box-after-warn'
                : 'ba-box';
          var deltaHtml = (it.deltaLines.added > 0 || it.deltaLines.removed > 0)
            ? '<span class="pill" style="background:var(--bg-elevated);color:var(--text-secondary);font-family:var(--font-mono);cursor:default">+' + esc(it.deltaLines.added) + ' / -' + esc(it.deltaLines.removed) + '</span>'
            : '';
          var findHtml = it.findingCount > 0
            ? '<span class="pill pill-err" style="cursor:default">' + esc(it.findingCount) + ' lỗi</span>'
            : '';

          return '<article class="ba-card">' +
            '<div class="ba-head">' +
              '<div class="ba-title-wrap">' +
                '<span class="pill ' + sm.cls + '" style="cursor:default">' + esc(sm.label) + '</span>' +
                '<div><div class="ba-title">' + esc(it.label) + '</div><div class="ba-sub">' + esc(it.filePath) + '</div></div>' +
              '</div>' +
              '<div style="display:flex;gap:6px;align-items:center">' + deltaHtml + findHtml + '</div>' +
            '</div>' +
            '<div class="ba-cols">' +
              '<div class="ba-box"><div class="ba-box-label">Trước PR</div>' + esc(it.beforeSummary) + '</div>' +
              '<div class="ba-arrow">→</div>' +
              '<div class="' + afterBoxCls + '"><div class="ba-box-label">Sau PR</div>' + esc(it.afterSummary) + '</div>' +
            '</div>' +
          '</article>';
        }).join('');
      }

      function updateSearchBadge(count) {
        var el = document.getElementById('search-count');
        if (count === null) {
          el.style.display = 'none';
          return;
        }
        el.style.display = 'inline-block';
        el.textContent = count + ' khớp';
      }

      function renderActive() {
        if (state.tab === 'architecture') renderArchitecture();
        else if (state.tab === 'sequence') renderSequence();
        else renderBeforeAfter();
      }

      // Tabs
      document.querySelectorAll('.tab-btn').forEach(function (btn) {
        btn.addEventListener('click', function () {
          var nextTab = btn.getAttribute('data-tab');
          if (!nextTab || nextTab === state.tab) return;
          state.tab = nextTab;
          document.querySelectorAll('.tab-btn').forEach(function (b) {
            var active = b.getAttribute('data-tab') === nextTab;
            b.classList.toggle('active', active);
            b.setAttribute('aria-selected', active ? 'true' : 'false');
          });
          document.querySelectorAll('.panel').forEach(function (p) {
            p.classList.toggle('active', p.id === 'panel-' + nextTab);
          });
          renderActive();
        });
      });

      // Architecture filters & zoom
      document.getElementById('arch-filters').addEventListener('click', function (ev) {
        var btn = ev.target.closest('[data-filter]');
        if (!btn) return;
        state.archFilter = btn.getAttribute('data-filter');
        document.querySelectorAll('#arch-filters .chip').forEach(function (c) { c.classList.toggle('active', c === btn); });
        renderArchitecture();
      });

      document.getElementById('zoom-controls').addEventListener('click', function (ev) {
        var btn = ev.target.closest('[data-zoom]');
        if (!btn) return;
        state.zoom = btn.getAttribute('data-zoom');
        document.querySelectorAll('#zoom-controls .chip').forEach(function (c) { c.classList.toggle('active', c === btn); });
        renderArchitecture();
      });

      document.getElementById('trace-pill').addEventListener('click', function () {
        state.tracedNodeId = null;
        renderArchitecture();
      });

      document.getElementById('btn-seq-reset').addEventListener('click', function () {
        state.seqSelectedParticipantId = null;
        state.seqSelectedStepId = null;
        renderSequence();
      });

      // Validation toggle
      document.getElementById('btn-validation').addEventListener('click', function () {
        document.getElementById('validation-drawer').classList.toggle('open');
      });

      // Theme toggle
      document.getElementById('btn-theme').addEventListener('click', function () {
        applyTheme(state.theme === 'dark' ? 'light' : 'dark');
      });

      // Search input & keyboard shortcuts
      var searchInput = document.getElementById('search-input');
      searchInput.addEventListener('input', function () {
        state.search = searchInput.value;
        renderActive();
      });
      searchInput.addEventListener('keydown', function (ev) {
        if (ev.key === 'Enter' && state.tab === 'architecture' && state.search.trim()) {
          var q = state.search.trim().toLowerCase();
          var first = getFilteredArch().nodes.find(function (n) {
            return (n.label + ' ' + n.sublabel + ' ' + n.filePath + ' ' + (n.sampleSymbol || '')).toLowerCase().indexOf(q) !== -1;
          });
          if (first) {
            state.tracedNodeId = first.id;
            renderArchitecture();
          }
        }
      });

      window.addEventListener('keydown', function (ev) {
        if (ev.key === '/' && document.activeElement !== searchInput) {
          ev.preventDefault();
          searchInput.focus();
        } else if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === 'k') {
          ev.preventDefault();
          searchInput.focus();
        } else if (ev.key === 'Escape') {
          if (document.activeElement === searchInput) {
            searchInput.blur();
            return;
          }
          var valDrawer = document.getElementById('validation-drawer');
          if (valDrawer && valDrawer.classList.contains('open')) {
            valDrawer.classList.remove('open');
            return;
          }
          if (state.tab === 'architecture' && state.tracedNodeId) {
            state.tracedNodeId = null;
            renderArchitecture();
          } else if (state.tab === 'sequence' && (state.seqSelectedParticipantId || state.seqSelectedStepId)) {
            state.seqSelectedParticipantId = null;
            state.seqSelectedStepId = null;
            renderSequence();
          }
        }
      });

      // Drag-to-pan on SVG viewports (tracks pan.moved so drag release never clears Trace)
      ['arch-viewport', 'seq-viewport', 'ba-svg-viewport'].forEach(function (vpId) {
        var el = document.getElementById(vpId);
        var pan = { active: false, sx: 0, sy: 0, sl: 0, st: 0, moved: false };
        el.addEventListener('mousedown', function (ev) {
          if (ev.button !== 0 || ev.target.closest('.svg-node, .svg-seq-step')) return;
          pan.active = true; pan.moved = false; pan.sx = ev.clientX; pan.sy = ev.clientY; pan.sl = el.scrollLeft; pan.st = el.scrollTop;
          el.dataset.panMoved = '0';
          el.classList.add('panning');
        });
        window.addEventListener('mousemove', function (ev) {
          if (!pan.active) return;
          var dx = ev.clientX - pan.sx;
          var dy = ev.clientY - pan.sy;
          if (Math.abs(dx) > 3 || Math.abs(dy) > 3) {
            pan.moved = true;
            el.dataset.panMoved = '1';
          }
          el.scrollLeft = pan.sl - dx;
          el.scrollTop = pan.st - dy;
        });
        window.addEventListener('mouseup', function () {
          if (!pan.active) return;
          pan.active = false;
          el.classList.remove('panning');
          if (pan.moved) {
            setTimeout(function () { el.dataset.panMoved = '0'; }, 0);
          }
        });
      });

      // Copy Mermaid button (with file:// fallback)
      document.getElementById('btn-copy-mermaid').addEventListener('click', function () {
        var mermaidText = state.tab === 'architecture'
          ? (DATA.architecture && DATA.architecture.mermaid) || ''
          : state.tab === 'sequence'
            ? (DATA.sequence && DATA.sequence.mermaid) || ''
            : (DATA.beforeAfter && DATA.beforeAfter.mermaid) || '';

        if (!mermaidText) { showToast('Không có mã Mermaid để sao chép.'); return; }

        var fallbackCopy = function () {
          var ta = document.createElement('textarea');
          ta.value = mermaidText;
          ta.style.position = 'fixed';
          ta.style.opacity = '0';
          document.body.appendChild(ta);
          ta.focus();
          ta.select();
          try {
            document.execCommand('copy');
            showToast('Đã sao chép Mermaid (' + state.tab + ')!');
          } catch (_) {
            showToast('Trình duyệt chặn sao chép tự động.');
          }
          document.body.removeChild(ta);
        };

        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(mermaidText).then(
            function () { showToast('Đã sao chép Mermaid (' + state.tab + ')!'); },
            fallbackCopy
          );
        } else {
          fallbackCopy();
        }
      });

      // Download SVG button (inlines theme background + fonts for standalone SVG files)
      document.getElementById('btn-download-svg').addEventListener('click', function () {
        var svgId = state.tab === 'architecture'
          ? 'active-svg-architecture'
          : state.tab === 'sequence'
            ? 'active-svg-sequence'
            : 'active-svg-before-after';
        var origSvg = document.getElementById(svgId);
        if (!origSvg) { showToast('Không tìm thấy SVG ở tab hiện tại.'); return; }

        var clone = origSvg.cloneNode(true);
        var vb = (clone.getAttribute('viewBox') || '0 0 960 540').split(/\\s+/);
        var bg = svgEl('rect', { x: 0, y: 0, width: vb[2] || 960, height: vb[3] || 540, fill: cssVar('--bg-elevated') || '#0e1017' });
        clone.insertBefore(bg, clone.firstChild);
        clone.removeAttribute('style');
        clone.setAttribute('xmlns', SVG_NS);

        var fontSans = cssVar('--font-sans') || 'sans-serif';
        var fontMono = cssVar('--font-mono') || 'monospace';
        clone.querySelectorAll('[font-family]').forEach(function (el) {
          var ff = el.getAttribute('font-family') || '';
          if (ff.indexOf('var(--font-sans)') !== -1) el.setAttribute('font-family', ff.replace(/var\\(--font-sans\\)/g, fontSans));
          if (ff.indexOf('var(--font-mono)') !== -1) el.setAttribute('font-family', ff.replace(/var\\(--font-mono\\)/g, fontMono));
        });
        var serialized = new XMLSerializer().serializeToString(clone);

        var blob = new Blob(['<?xml version="1.0" encoding="UTF-8"?>\\n' + serialized], { type: 'image/svg+xml;charset=utf-8' });
        var url = URL.createObjectURL(blob);
        var a = document.createElement('a');
        a.href = url;
        a.download = 'prism-archify-' + (DATA.repoName || 'report').toLowerCase().replace(/[^a-z0-9]+/g, '-') + '-' + state.tab + '.svg';
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
        showToast('Đã tải xuống SVG (' + state.tab + ')!');
      });

      var resizeTimer = null;
      window.addEventListener('resize', function () {
        if (state.tab !== 'architecture' || state.zoom !== 'fit') return;
        clearTimeout(resizeTimer);
        resizeTimer = setTimeout(function () { renderArchitecture(); }, 100);
      });

      applyTheme(state.theme);
    })();
  </script>
</body>
</html>`;

  return {
    html,
    filename,
    sizeBytes: Buffer.byteLength(html, 'utf8'),
  };
}
