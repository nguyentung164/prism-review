import path from 'node:path';
import type {
  AngularUnit,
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
import { classifyReadingChapter } from './triplet-grouper.js';

const MAX_PR_NODES = 28;
const MIN_NODES_PER_LANE = 2;
const MAX_EXTERNAL_NODES = 14;
const MAX_IMPORT_EDGES = 48;
const MIN_NON_NOISE_THRESHOLD = 5;

const PR_LANES: readonly ReadingChapterId[] = [
  'contracts',
  'core-services',
  'routing-auth',
  'ui-components',
  'config-tests',
];

const ALL_LANES: readonly ArchitectureGraphLane[] = [...PR_LANES, 'external'];

const LANE_ORDER: Record<ArchitectureGraphLane, number> = {
  contracts: 0,
  'core-services': 1,
  'routing-auth': 2,
  'ui-components': 3,
  'config-tests': 4,
  external: 5,
};

const LANE_LABELS: Record<ArchitectureGraphLane, string> = {
  contracts: 'Contracts & Models',
  'core-services': 'Core Services',
  'routing-auth': 'Routing & Auth',
  'ui-components': 'UI Components',
  'config-tests': 'Config & Tests',
  external: 'External Blast Radius',
};

const LANE_SUBGRAPH_IDS: Record<ArchitectureGraphLane, string> = {
  contracts: 'lane_contracts',
  'core-services': 'lane_core_services',
  'routing-auth': 'lane_routing_auth',
  'ui-components': 'lane_ui_components',
  'config-tests': 'lane_config_tests',
  external: 'lane_external',
};

const TS_DIAGNOSTIC_RE = /\bTS\d{4,5}\b/;
const COMPILER_CODE_RE = /\b(?:TS|NG)\d{4,5}\b/;
const TS_FILE_EXT_RE = /\.(?:ts|tsx|mts|cts)$/i;
const CODE_EXT_RE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i;
const IMPORT_FROM_RE =
  /(?:^|[\n;])[ \t]*(?:import|export)[ \t]+(?:(type)[ \t]+)?(\*(?:[ \t]+as[ \t]+[A-Za-z_$][\w$]*)?|\{[^;{}]{0,600}\}|[A-Za-z_$][\w$]*(?:[ \t]*,[ \t]*(?:\*[ \t]+as[ \t]+[A-Za-z_$][\w$]*|\{[^;{}]{0,600}\}))?)[ \t]+from[ \t]+['"]([^'"\n]+)['"]/g;
const SIDE_EFFECT_IMPORT_RE = /(?:^|[\n;])[ \t]*import[ \t]+['"]([^'"\n]+)['"]/g;
const ARROW_CHAIN_RE =
  /([A-Za-z0-9_@./\\-]+\.[A-Za-z0-9]+(?:\s*(?:->|→)\s*[A-Za-z0-9_@./\\-]+\.[A-Za-z0-9]+)+)/g;
const BACKTICK_ARROW_CHAIN_RE = /`([^`\n]*(?:->|→)[^`\n]*)`/g;
const CROSS_FEATURE_NAME_RE =
  /(?:từ|thuộc|from|target)\s+feature\s+[`'"]?([A-Za-z0-9_-]+)[`'"]?/i;

type ExtendedCaller = BlastRadiusCaller & {
  diagnosticCode?: string;
  symbolName?: string;
};

type ExtendedUnit = AngularUnit & {
  compilerDiagnostics?: Array<{ code?: string; message?: string; filePath?: string; line?: number }>;
};

interface UnitSignals {
  unit: AngularUnit;
  lane: ReadingChapterId;
  primaryFilePath: string;
  primaryLine?: number;
  findingCount: number;
  criticalCount: number;
  hasCircular: boolean;
  hasCrossFeature: boolean;
  hasBlastRadius: boolean;
  hasDrift: boolean;
  compilerErrorCount: number;
  externalCallerCount: number;
  externalBrokenCount: number;
  importanceScore: number;
  sampleSymbol?: string;
  findings: Finding[];
}

interface ExternalCallerRef {
  unitId: string;
  line: number;
  symbol?: string;
  diagnosticCode?: string;
  isBroken: boolean;
}

interface ExternalCandidate {
  filePath: string;
  refs: ExternalCallerRef[];
  referencingUnitIds: Set<string>;
  selectedReferencingUnitIds: Set<string>;
  compilerErrorKeys: Set<string>;
  bestLine?: number;
  bestLineIsBroken: boolean;
  sampleSymbol?: string;
  bestDiagnosticCode?: string;
}

interface ExtractedImport {
  specifier: string;
  isTypeOnly: boolean;
}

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

function isNoiseUnit(unit: AngularUnit): boolean {
  if (unit.riskTier === 'noise') return true;
  return unit.files.length > 0 && unit.files.every((f) => f.isNoise);
}

function isCrossFeatureRule(ruleId: string): boolean {
  return ruleId === 'arch-cross-feature-import' || ruleId === 'struct-cross-feature-import';
}

function isDriftFinding(finding: Finding): boolean {
  const category = finding.category as string;
  return (
    category === 'consistency' ||
    category === 'consistency-drift' ||
    finding.ruleId.startsWith('drift-')
  );
}

function extractCompilerFindingCode(finding: Finding): string | undefined {
  const ruleLower = finding.ruleId.toLowerCase();
  if (ruleLower === 'hygiene-circular-dependency') return undefined;

  const isCompilerRule =
    ruleLower.includes('compiler') ||
    ruleLower.includes('tsc') ||
    ruleLower.includes('ngc') ||
    ruleLower.includes('blast-radius') ||
    ruleLower.startsWith('ts-error');

  if (isCompilerRule) {
    const match =
      finding.title.match(COMPILER_CODE_RE) ?? finding.message.match(COMPILER_CODE_RE);
    return match?.[0] ?? 'TSC';
  }

  const titleTsMatch = finding.title.match(TS_DIAGNOSTIC_RE);
  return titleTsMatch?.[0];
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
    const m = caller.compilerMessage.match(COMPILER_CODE_RE);
    if (m) return m[0];
  }
  return undefined;
}

function isCallerCompilerBroken(caller: BlastRadiusCaller): boolean {
  return Boolean(caller.compilerBroken || getCallerDiagnosticCode(caller));
}

function getPrimaryFilePath(unit: AngularUnit): string {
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
    (f) => TS_FILE_EXT_RE.test(f.path) && !/\.(?:spec|test)\.[a-z0-9]+$/i.test(f.path),
  );
  if (tsNonSpec) return normalizePath(tsNonSpec.path);

  if (unit.files[0]) return normalizePath(unit.files[0].path);
  return normalizePath(unit.basePath);
}

function getPrimaryLine(unit: AngularUnit, primaryFilePath: string, unitFindings: Finding[]): number | undefined {
  const findingOnPrimary = unitFindings.find(
    (f) => normalizePath(f.filePath) === primaryFilePath && f.line > 0,
  );
  if (findingOnPrimary) return findingOnPrimary.line;

  const anyFinding = unitFindings.find((f) => f.line > 0);
  if (anyFinding) return anyFinding.line;

  const primaryFile = unit.files.find((f) => normalizePath(f.path) === primaryFilePath) ?? unit.files[0];
  if (primaryFile) {
    for (const hunk of primaryFile.hunks) {
      for (const line of hunk.lines) {
        if (line.type === 'add' && line.newLineNumber !== null && line.newLineNumber > 0) {
          return line.newLineNumber;
        }
      }
      if (hunk.newStart > 0) return hunk.newStart;
    }
  }

  return undefined;
}

function buildShortSublabel(filePath: string, fallbackCluster?: string): string {
  if (fallbackCluster && fallbackCluster.trim().length > 0) {
    return fallbackCluster.trim();
  }
  const norm = normalizePath(filePath);
  const dir = path.posix.dirname(norm);
  if (!dir || dir === '.') return 'root';
  const parts = dir.split('/').filter(Boolean);
  if (parts.length <= 3) return parts.join('/');
  return parts.slice(-3).join('/');
}

function makeSlug(input: string, maxLen = 40): string {
  const slug = input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!slug) return 'node';
  return slug.length > maxLen ? slug.slice(0, maxLen).replace(/-+$/g, '') : slug;
}

function stripBlockComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, ' '));
}

function isNamedTypeOnlyClause(clause: string): boolean {
  const match = clause.match(/^\{\s*([\s\S]*?)\s*\}$/);
  if (!match) return false;
  const specifiers = match[1]
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (specifiers.length === 0) return false;
  return specifiers.every((spec) => /^type\s+/.test(spec));
}

function extractImportsFromSource(source: string): ExtractedImport[] {
  const cleaned = stripBlockComments(source);
  const results: ExtractedImport[] = [];
  const seen = new Map<string, boolean>(); // specifier -> isTypeOnly (false wins over true)

  const record = (specifier: string, isTypeOnly: boolean): void => {
    const trimmed = specifier.trim();
    if (!trimmed) return;
    const prev = seen.get(trimmed);
    if (prev === undefined || (prev && !isTypeOnly)) {
      seen.set(trimmed, isTypeOnly);
    }
  };

  IMPORT_FROM_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = IMPORT_FROM_RE.exec(cleaned)) !== null) {
    const typeKeyword = match[1];
    const clause = (match[2] ?? '').trim();
    const specifier = (match[3] ?? '').trim();
    const isTypeOnly = Boolean(typeKeyword) || (clause.length > 0 && isNamedTypeOnlyClause(clause));
    record(specifier, isTypeOnly);
  }

  SIDE_EFFECT_IMPORT_RE.lastIndex = 0;
  while ((match = SIDE_EFFECT_IMPORT_RE.exec(cleaned)) !== null) {
    record(match[1] ?? '', false);
  }

  for (const [specifier, isTypeOnly] of seen.entries()) {
    results.push({ specifier, isTypeOnly });
  }
  return results;
}

function extractImportsFromFileDiff(file: ParsedFileDiff): ExtractedImport[] {
  if (file.status === 'deleted' || file.isBinary) return [];
  const norm = normalizePath(file.path);
  if (!TS_FILE_EXT_RE.test(norm)) return [];

  const combined = new Map<string, boolean>();
  const merge = (items: ExtractedImport[]): void => {
    for (const item of items) {
      const prev = combined.get(item.specifier);
      if (prev === undefined || (prev && !item.isTypeOnly)) {
        combined.set(item.specifier, item.isTypeOnly);
      }
    }
  };

  // Scan added and context lines in diff hunks
  const hunkBlocks: string[] = [];
  for (const hunk of file.hunks) {
    const visibleLines = hunk.lines
      .filter((line) => line.type === 'add' || line.type === 'context')
      .map((line) => line.content);
    if (visibleLines.length > 0) {
      hunkBlocks.push(visibleLines.join('\n'));
    }
  }
  if (hunkBlocks.length > 0) {
    merge(extractImportsFromSource(hunkBlocks.join('\n\n')));
  }

  // Also scan full in-memory newContent if already loaded (zero I/O)
  if (file.newContent) {
    merge(extractImportsFromSource(file.newContent));
  }

  return Array.from(combined.entries()).map(([specifier, isTypeOnly]) => ({
    specifier,
    isTypeOnly,
  }));
}

interface SelectedUnitIndex {
  byExactPath: Map<string, string>;
  byNoExtPath: Map<string, string>;
  byIndexDir: Map<string, string>;
  byBasename: Map<string, Set<string>>;
  byBasenameNoExt: Map<string, Set<string>>;
  allEntries: Array<{ noExtPath: string; nodeId: string }>;
  nodesByFeature: Map<string, string[]>;
}

function buildSelectedUnitIndex(
  selectedSignals: UnitSignals[],
  nodeIdByUnitId: Map<string, string>,
): SelectedUnitIndex {
  const byExactPath = new Map<string, string>();
  const byNoExtPath = new Map<string, string>();
  const byIndexDir = new Map<string, string>();
  const byBasename = new Map<string, Set<string>>();
  const byBasenameNoExt = new Map<string, Set<string>>();
  const allEntries: Array<{ noExtPath: string; nodeId: string }> = [];
  const seenEntries = new Set<string>();
  const nodesByFeature = new Map<string, string[]>();

  const addSet = (map: Map<string, Set<string>>, key: string, value: string): void => {
    const lower = key.toLowerCase();
    let set = map.get(lower);
    if (!set) {
      set = new Set<string>();
      map.set(lower, set);
    }
    set.add(value);
  };

  const registerPath = (rawPath: string, nodeId: string): void => {
    const norm = normalizePath(rawPath);
    if (!norm) return;
    const lower = norm.toLowerCase();
    const noExt = stripCodeExtension(lower);

    if (!byExactPath.has(lower)) byExactPath.set(lower, nodeId);
    if (!byNoExtPath.has(noExt)) byNoExtPath.set(noExt, nodeId);

    if (noExt.endsWith('/index')) {
      const dir = noExt.slice(0, -'/index'.length);
      if (dir && !byIndexDir.has(dir)) {
        byIndexDir.set(dir, nodeId);
      }
    }

    const base = path.posix.basename(lower);
    const baseNoExt = stripCodeExtension(base);
    if (base) addSet(byBasename, base, nodeId);
    if (baseNoExt && baseNoExt !== 'index') addSet(byBasenameNoExt, baseNoExt, nodeId);

    const entryKey = `${noExt}|${nodeId}`;
    if (!seenEntries.has(entryKey)) {
      seenEntries.add(entryKey);
      allEntries.push({ noExtPath: noExt, nodeId });
    }
  };

  for (const sig of selectedSignals) {
    const nodeId = nodeIdByUnitId.get(sig.unit.id);
    if (!nodeId) continue;

    registerPath(sig.primaryFilePath, nodeId);
    registerPath(sig.unit.basePath, nodeId);
    for (const file of sig.unit.files) {
      registerPath(file.path, nodeId);
    }

    const cluster = (sig.unit.featureCluster || '').trim().toLowerCase();
    if (cluster) {
      const keys = new Set<string>([cluster]);
      const lastSeg = cluster.split('/').pop();
      if (lastSeg) keys.add(lastSeg);
      for (const k of keys) {
        const list = nodesByFeature.get(k) ?? [];
        if (!list.includes(nodeId)) {
          list.push(nodeId);
          nodesByFeature.set(k, list);
        }
      }
    }
  }

  // Sort entries longest path first for deterministic suffix matching
  allEntries.sort((a, b) => b.noExtPath.length - a.noExtPath.length || a.noExtPath.localeCompare(b.noExtPath));

  return {
    byExactPath,
    byNoExtPath,
    byIndexDir,
    byBasename,
    byBasenameNoExt,
    allEntries,
    nodesByFeature,
  };
}

function resolveCandidateToNodeId(
  rawTarget: string,
  index: SelectedUnitIndex,
  fromFilePath?: string,
  excludeNodeId?: string,
): string | null {
  const cleanedRaw = rawTarget
    .trim()
    .replace(/^['"`]+|['"`.,;:)]+$/g, '')
    .replace(/\\/g, '/');
  if (!cleanedRaw) return null;

  // Relative import resolution
  if ((cleanedRaw.startsWith('./') || cleanedRaw.startsWith('../')) && fromFilePath) {
    const fromDir = path.posix.dirname(normalizePath(fromFilePath));
    const joined = normalizePath(path.posix.normalize(path.posix.join(fromDir, cleanedRaw)));
    if (!joined.startsWith('../') && joined !== '..') {
      const lower = joined.toLowerCase();
      const noExt = stripCodeExtension(lower);
      const exact =
        index.byExactPath.get(lower) ??
        index.byNoExtPath.get(noExt) ??
        index.byIndexDir.get(noExt);
      if (exact && exact !== excludeNodeId) return exact;
    }
  }

  const norm = normalizePath(cleanedRaw);
  const lower = norm.toLowerCase();
  const noExt = stripCodeExtension(lower);

  const direct =
    index.byExactPath.get(lower) ??
    index.byNoExtPath.get(noExt) ??
    index.byIndexDir.get(noExt);
  if (direct && direct !== excludeNodeId) return direct;

  // Handle TypeScript path aliases (e.g., @app/..., @shared/..., @core/..., @features/..., ~/...)
  const aliasStripped = noExt
    .replace(/^@(?:app|src|shared|core|features|modules|pages|env|libs?)\//, (prefix) => {
      const tag = prefix.slice(1, -1);
      if (tag === 'app' || tag === 'src') return '';
      return `${tag}/`;
    })
    .replace(/^(?:~\/|@\/)/, '');

  const suffixTargets = Array.from(new Set([noExt, aliasStripped])).filter(
    (t) => t.length >= 3 && t.includes('/'),
  );

  for (const suffix of suffixTargets) {
    const matches = new Set<string>();
    const suffixSlash = `/${suffix}`;
    const suffixIndex = `/${suffix}/index`;
    for (const entry of index.allEntries) {
      if (
        entry.noExtPath === suffix ||
        entry.noExtPath.endsWith(suffixSlash) ||
        entry.noExtPath.endsWith(suffixIndex)
      ) {
        if (entry.nodeId !== excludeNodeId) {
          matches.add(entry.nodeId);
        }
      }
    }
    if (matches.size === 1) {
      return Array.from(matches)[0];
    }
  }

  // Fallback to unique basename match (useful for circular chains like "a.service.ts -> b.service.ts" or aliases)
  const base = path.posix.basename(lower);
  const baseNoExt = stripCodeExtension(base);

  if (base && base.includes('.')) {
    const exactBaseSet = index.byBasename.get(base);
    if (exactBaseSet) {
      const candidates = Array.from(exactBaseSet).filter((id) => id !== excludeNodeId);
      if (candidates.length === 1) return candidates[0];
    }
  }

  if (baseNoExt && baseNoExt !== 'index' && baseNoExt.length >= 3) {
    // Only use basenameNoExt fallback when the specifier looks local/aliased/file-like, not bare npm packages like "rxjs"
    const looksResolvable =
      cleanedRaw.startsWith('.') ||
      cleanedRaw.startsWith('@') ||
      cleanedRaw.includes('/') ||
      base.includes('.');
    if (looksResolvable) {
      const baseSet = index.byBasenameNoExt.get(baseNoExt);
      if (baseSet) {
        const candidates = Array.from(baseSet).filter((id) => id !== excludeNodeId);
        if (candidates.length === 1) return candidates[0];
      }
    }
  }

  return null;
}

function extractArrowChains(finding: Finding): string[][] {
  const sources = [finding.message, finding.title, finding.codeSnippet ?? ''];
  const chains: string[][] = [];
  const seen = new Set<string>();

  const pushParts = (rawChain: string): void => {
    const parts = rawChain
      .split(/\s*(?:->|→)\s*/)
      .map((p) => p.trim())
      .filter(Boolean);
    if (parts.length >= 2) {
      const key = parts.join('->');
      if (!seen.has(key)) {
        seen.add(key);
        chains.push(parts);
      }
    }
  };

  for (const text of sources) {
    if (!text) continue;
    BACKTICK_ARROW_CHAIN_RE.lastIndex = 0;
    let bm: RegExpExecArray | null;
    while ((bm = BACKTICK_ARROW_CHAIN_RE.exec(text)) !== null) {
      pushParts(bm[1]);
    }

    ARROW_CHAIN_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = ARROW_CHAIN_RE.exec(text)) !== null) {
      pushParts(m[1]);
    }
  }

  return chains;
}

function extractCrossFeatureTargets(finding: Finding): {
  specifiers: string[];
  featureNames: string[];
} {
  const specifiers: string[] = [];
  const seenSpecs = new Set<string>();
  const addSpec = (s: string): void => {
    const trimmed = s.trim();
    if (trimmed && !seenSpecs.has(trimmed)) {
      seenSpecs.add(trimmed);
      specifiers.push(trimmed);
    }
  };

  // 1. Parse static import specifiers from codeSnippet
  if (finding.codeSnippet) {
    for (const imp of extractImportsFromSource(finding.codeSnippet)) {
      addSpec(imp.specifier);
    }
    const quotedMatch = finding.codeSnippet.match(/from\s+['"]([^'"]+)['"]/);
    if (quotedMatch?.[1]) addSpec(quotedMatch[1]);
  }

  // 2. Parse backticked or quoted paths in message/title
  const combinedText = `${finding.message}\n${finding.title}`;
  const backtickRe = /`([^`\n]+)`/g;
  let m: RegExpExecArray | null;
  while ((m = backtickRe.exec(combinedText)) !== null) {
    const token = m[1].trim();
    if (token.includes('/') || token.startsWith('.') || token.startsWith('@') || /\.[a-z]{2,4}$/i.test(token)) {
      addSpec(token);
    }
  }
  const fromInMsg = combinedText.match(/from\s+['"]([^'"]+)['"]/);
  if (fromInMsg?.[1]) addSpec(fromInMsg[1]);

  // 3. Extract target feature name fallback
  const featureNames: string[] = [];
  const seenFeat = new Set<string>();
  const addFeature = (name: string): void => {
    const lower = name.trim().toLowerCase();
    if (lower && !seenFeat.has(lower)) {
      seenFeat.add(lower);
      featureNames.push(lower);
    }
  };

  for (const text of [finding.message, finding.title]) {
    const fm = text.match(CROSS_FEATURE_NAME_RE);
    if (fm?.[1]) addFeature(fm[1]);
  }
  for (const spec of specifiers) {
    const featPath = spec.match(/(?:^|\/|@)features\/([^/'"]+)/i);
    if (featPath?.[1]) addFeature(featPath[1]);
  }

  return { specifiers, featureNames };
}

function sanitizeMermaidLabel(raw: string, maxLen = 48): string {
  const cleaned = raw
    .replace(/["`]/g, "'")
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[<>]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return 'Node';
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

function buildMermaidDiagram(
  nodes: ArchitectureGraphNode[],
  edges: ArchitectureGraphEdge[],
): string {
  if (nodes.length === 0) {
    return 'flowchart LR\n  empty["No reviewable units"]';
  }

  const lines: string[] = ['flowchart LR'];
  const mermaidIdByNodeId = new Map<string, string>();
  const usedMermaidIds = new Set<string>();

  for (const node of nodes) {
    const prefix = node.isExternal ? 'ext_' : 'pr_';
    const baseSlug = makeSlug(node.id, 32).replace(/-/g, '_');
    let candidate = `${prefix}${baseSlug}`;
    let counter = 2;
    while (usedMermaidIds.has(candidate)) {
      candidate = `${prefix}${baseSlug}_${counter++}`;
    }
    usedMermaidIds.add(candidate);
    mermaidIdByNodeId.set(node.id, candidate);
  }

  // Group nodes by lane in fixed architectural order
  const nodesByLane = new Map<ArchitectureGraphLane, ArchitectureGraphNode[]>();
  for (const lane of ALL_LANES) {
    nodesByLane.set(lane, []);
  }
  for (const node of nodes) {
    nodesByLane.get(node.lane)?.push(node);
  }

  for (const lane of ALL_LANES) {
    const laneNodes = nodesByLane.get(lane) ?? [];
    if (laneNodes.length === 0) continue;

    lines.push(`  subgraph ${LANE_SUBGRAPH_IDS[lane]}["${LANE_LABELS[lane]}"]`);
    for (const node of laneNodes) {
      const mId = mermaidIdByNodeId.get(node.id)!;
      const label = sanitizeMermaidLabel(node.label);
      lines.push(`    ${mId}["${label}"]`);
    }
    lines.push('  end');
  }

  for (const edge of edges) {
    const src = mermaidIdByNodeId.get(edge.source);
    const dst = mermaidIdByNodeId.get(edge.target);
    if (!src || !dst) continue;

    const edgeLabel = edge.label ? sanitizeMermaidLabel(edge.label, 28) : undefined;

    if (edge.kind === 'blast-radius') {
      if (edgeLabel) {
        lines.push(`  ${src} -.->|"${edgeLabel}"| ${dst}`);
      } else {
        lines.push(`  ${src} -.-> ${dst}`);
      }
    } else if (edge.kind === 'circular') {
      const arrow = edge.bidirectional ? '<==>' : '==>';
      if (edgeLabel) {
        lines.push(`  ${src} ${arrow}|"${edgeLabel}"| ${dst}`);
      } else {
        lines.push(`  ${src} ${arrow} ${dst}`);
      }
    } else if (edge.kind === 'cross-feature') {
      const labelText = edgeLabel ?? 'Import chéo';
      lines.push(`  ${src} -->|"${labelText}"| ${dst}`);
    } else {
      if (edgeLabel) {
        lines.push(`  ${src} -->|"${edgeLabel}"| ${dst}`);
      } else {
        lines.push(`  ${src} --> ${dst}`);
      }
    }
  }

  return lines.join('\n');
}

export function buildArchitectureGraph(
  input: Pick<ReviewRun, 'units' | 'findings' | 'consistencyMetrics' | 'repoPath'>,
): ArchitectureGraph {
  const allUnits = input.units ?? [];
  const allFindings = input.findings ?? [];
  const consistencyMetrics = input.consistencyMetrics ?? [];

  // 1. Filter noise units unless fewer than 5 non-noise units exist
  const nonNoiseUnits = allUnits.filter((u) => !isNoiseUnit(u));
  const reviewableUnits =
    nonNoiseUnits.length >= MIN_NON_NOISE_THRESHOLD ? nonNoiseUnits : allUnits;

  // Build drift outlier set from consistencyMetrics
  const driftOutlierFiles = new Set<string>();
  for (const metric of consistencyMetrics) {
    for (const outlier of metric.outlierFiles ?? []) {
      driftOutlierFiles.add(normalizePath(outlier));
    }
  }

  // Index reviewable units by ID and by normalized file path
  const unitById = new Map<string, AngularUnit>();
  const unitIdByFilePath = new Map<string, string>();
  for (const unit of reviewableUnits) {
    unitById.set(unit.id, unit);
    for (const file of unit.files) {
      const norm = normalizePath(file.path);
      if (norm && !unitIdByFilePath.has(norm)) {
        unitIdByFilePath.set(norm, unit.id);
      }
    }
    const baseNorm = normalizePath(unit.basePath);
    if (baseNorm && !unitIdByFilePath.has(baseNorm)) {
      unitIdByFilePath.set(baseNorm, unit.id);
    }
  }

  // Group findings by reviewable unit ID and collect compiler codes by file
  const findingsByUnitId = new Map<string, Finding[]>();
  const compilerCodeByFile = new Map<string, string>();
  const circularUnitIdsFromChains = new Set<string>();

  // Lightweight path/basename index across all reviewable units so cycle partners also get hasCircular priority
  const allUnitIdByNoExt = new Map<string, string>();
  const allUnitIdsByBase = new Map<string, Set<string>>();
  for (const unit of reviewableUnits) {
    const reg = (rawPath: string): void => {
      const norm = normalizePath(rawPath).toLowerCase();
      if (!norm) return;
      const noExt = stripCodeExtension(norm);
      if (!allUnitIdByNoExt.has(noExt)) allUnitIdByNoExt.set(noExt, unit.id);
      const base = path.posix.basename(norm);
      if (base) {
        let set = allUnitIdsByBase.get(base);
        if (!set) {
          set = new Set<string>();
          allUnitIdsByBase.set(base, set);
        }
        set.add(unit.id);
      }
    };
    reg(unit.basePath);
    for (const f of unit.files) reg(f.path);
  }

  for (const finding of allFindings) {
    const normPath = normalizePath(finding.filePath);
    const resolvedUnitId = unitById.has(finding.unitId)
      ? finding.unitId
      : unitIdByFilePath.get(normPath);

    if (resolvedUnitId) {
      const list = findingsByUnitId.get(resolvedUnitId) ?? [];
      list.push(finding);
      findingsByUnitId.set(resolvedUnitId, list);
    }

    if (finding.ruleId === 'hygiene-circular-dependency') {
      if (resolvedUnitId) circularUnitIdsFromChains.add(resolvedUnitId);
      for (const chain of extractArrowChains(finding)) {
        for (const token of chain) {
          const cleanToken = normalizePath(token.replace(/^['"`]+|['"`.,;:)]+$/g, '')).toLowerCase();
          const noExt = stripCodeExtension(cleanToken);
          const direct = allUnitIdByNoExt.get(noExt);
          if (direct) {
            circularUnitIdsFromChains.add(direct);
          } else {
            const base = path.posix.basename(cleanToken);
            const matches = allUnitIdsByBase.get(base);
            if (matches && matches.size === 1) {
              circularUnitIdsFromChains.add(Array.from(matches)[0]);
            }
          }
        }
      }
    }

    const compCode = extractCompilerFindingCode(finding);
    if (compCode && normPath && !compilerCodeByFile.has(normPath)) {
      compilerCodeByFile.set(normPath, compCode);
    }
  }

  // 2. Compute per-unit signals & visual importance scores
  const allUnitSignals: UnitSignals[] = reviewableUnits.map((unit) => {
    const lane: ReadingChapterId = unit.readingChapter ?? classifyReadingChapter(unit);
    const primaryFilePath = getPrimaryFilePath(unit);
    const unitFindings = findingsByUnitId.get(unit.id) ?? [];

    let criticalCount = 0;
    let hasCircular = circularUnitIdsFromChains.has(unit.id);
    let hasCrossFeature = false;
    let hasDrift = false;
    const compilerErrorKeys = new Set<string>();

    for (const f of unitFindings) {
      if (f.severity === 'critical' || f.severity === 'high') {
        criticalCount++;
      }
      if (f.ruleId === 'hygiene-circular-dependency') {
        hasCircular = true;
      }
      if (isCrossFeatureRule(f.ruleId)) {
        hasCrossFeature = true;
      }
      if (isDriftFinding(f)) {
        hasDrift = true;
      }
      const findingCompCode = extractCompilerFindingCode(f);
      if (findingCompCode) {
        compilerErrorKeys.add(`${normalizePath(f.filePath)}:${f.line}:${findingCompCode}`);
      }
    }

    if (!hasDrift) {
      hasDrift =
        driftOutlierFiles.has(normalizePath(unit.basePath)) ||
        unit.files.some((f) => driftOutlierFiles.has(normalizePath(f.path)));
    }

    const callers = unit.blastRadius ?? [];
    const externalCallers = callers.filter((c) => !c.inPr);
    let externalBrokenCount = 0;
    let sampleSymbol: string | undefined;

    for (const caller of callers) {
      const code = getCallerDiagnosticCode(caller);
      const isBroken = isCallerCompilerBroken(caller);
      if (isBroken) {
        compilerErrorKeys.add(
          `${normalizePath(caller.filePath)}:${caller.line}:${code ?? 'BROKEN'}`,
        );
        if (!caller.inPr) externalBrokenCount++;
      }
      if (!caller.inPr && !sampleSymbol) {
        sampleSymbol = getCallerSymbol(caller);
      }
    }

    const runtimeCompilerDiags = (unit as ExtendedUnit).compilerDiagnostics ?? [];
    for (const diag of runtimeCompilerDiags) {
      compilerErrorKeys.add(
        `${normalizePath(diag.filePath ?? primaryFilePath)}:${diag.line ?? 0}:${diag.code ?? 'DIAG'}`,
      );
    }

    const compilerErrorCount = compilerErrorKeys.size;
    const hasBlastRadius = externalCallers.length > 0 || runtimeCompilerDiags.length > 0;
    const findingCount = unitFindings.length;

    const importanceScore =
      (hasCircular ? 120 : 0) +
      (externalCallers.length > 0 ? 100 : 0) +
      (hasCrossFeature ? 80 : 0) +
      (compilerErrorCount > 0 ? 90 : 0) +
      criticalCount * 20 +
      findingCount * 5 +
      unit.riskScore;

    return {
      unit,
      lane,
      primaryFilePath,
      primaryLine: getPrimaryLine(unit, primaryFilePath, unitFindings),
      findingCount,
      criticalCount,
      hasCircular,
      hasCrossFeature,
      hasBlastRadius,
      hasDrift,
      compilerErrorCount,
      externalCallerCount: externalCallers.length,
      externalBrokenCount,
      importanceScore,
      sampleSymbol,
      findings: unitFindings,
    };
  });

  // 3. Select up to 28 PR unit nodes (top 2 per non-empty lane, then external blast radius priority, then importance)
  const compareUnitSignals = (a: UnitSignals, b: UnitSignals): number =>
    b.importanceScore - a.importanceScore ||
    b.externalBrokenCount - a.externalBrokenCount ||
    b.externalCallerCount - a.externalCallerCount ||
    b.unit.riskScore - a.unit.riskScore ||
    a.unit.name.localeCompare(b.unit.name) ||
    a.unit.id.localeCompare(b.unit.id);

  const selectedIds = new Set<string>();
  const selectedSignals: UnitSignals[] = [];

  const selectSignal = (sig: UnitSignals): void => {
    if (selectedIds.has(sig.unit.id) || selectedSignals.length >= MAX_PR_NODES) return;
    selectedIds.add(sig.unit.id);
    selectedSignals.push(sig);
  };

  // Pass A: Guarantee top 2 from each non-empty lane
  for (const lane of PR_LANES) {
    const laneUnits = allUnitSignals
      .filter((s) => s.lane === lane)
      .sort(compareUnitSignals);
    for (const sig of laneUnits.slice(0, MIN_NODES_PER_LANE)) {
      selectSignal(sig);
    }
  }

  // Pass B: Prioritize any remaining units that have external blast-radius callers
  const remainingWithExternal = allUnitSignals
    .filter((s) => !selectedIds.has(s.unit.id) && s.externalCallerCount > 0)
    .sort(
      (a, b) =>
        b.externalBrokenCount - a.externalBrokenCount ||
        b.importanceScore - a.importanceScore ||
        b.externalCallerCount - a.externalCallerCount ||
        a.unit.id.localeCompare(b.unit.id),
    );
  for (const sig of remainingWithExternal) {
    if (selectedSignals.length >= MAX_PR_NODES) break;
    selectSignal(sig);
  }

  // Pass C: Fill remaining slots by overall visual importance score
  const remainingAll = allUnitSignals
    .filter((s) => !selectedIds.has(s.unit.id))
    .sort(compareUnitSignals);
  for (const sig of remainingAll) {
    if (selectedSignals.length >= MAX_PR_NODES) break;
    selectSignal(sig);
  }

  const omittedPrUnits = Math.max(0, reviewableUnits.length - selectedSignals.length);

  // Order selected PR nodes cleanly by lane, then importance/readingOrder
  selectedSignals.sort(
    (a, b) =>
      LANE_ORDER[a.lane] - LANE_ORDER[b.lane] ||
      b.importanceScore - a.importanceScore ||
      (a.unit.readingOrder ?? Number.MAX_SAFE_INTEGER) -
        (b.unit.readingOrder ?? Number.MAX_SAFE_INTEGER) ||
      a.unit.name.localeCompare(b.unit.name) ||
      a.unit.id.localeCompare(b.unit.id),
  );

  // 4. Construct PR ArchitectureGraphNodes
  const usedNodeIds = new Set<string>();
  const uniqueNodeId = (preferred: string): string => {
    let id = preferred;
    let n = 2;
    while (usedNodeIds.has(id)) {
      id = `${preferred}-${n++}`;
    }
    usedNodeIds.add(id);
    return id;
  };

  const prNodes: ArchitectureGraphNode[] = [];
  const nodeById = new Map<string, ArchitectureGraphNode>();
  const nodeIdByUnitId = new Map<string, string>();
  const signalByNodeId = new Map<string, UnitSignals>();

  for (const sig of selectedSignals) {
    const id = uniqueNodeId(sig.unit.id);
    const node: ArchitectureGraphNode = {
      id,
      label: sig.unit.name,
      sublabel: buildShortSublabel(sig.primaryFilePath, sig.unit.featureCluster),
      lane: sig.lane,
      unitId: sig.unit.id,
      filePath: sig.primaryFilePath,
      ...(sig.primaryLine !== undefined ? { line: sig.primaryLine } : {}),
      riskTier: sig.unit.riskTier,
      riskScore: sig.unit.riskScore,
      findingCount: sig.findingCount,
      criticalCount: sig.criticalCount,
      fileCount: sig.unit.files.length,
      isExternal: false,
      hasCircular: sig.hasCircular,
      hasBlastRadius: sig.hasBlastRadius,
      hasCrossFeature: sig.hasCrossFeature,
      hasDrift: sig.hasDrift,
      compilerErrorCount: sig.compilerErrorCount,
      ...(sig.sampleSymbol ? { sampleSymbol: sig.sampleSymbol } : {}),
    };
    prNodes.push(node);
    nodeById.set(id, node);
    nodeIdByUnitId.set(sig.unit.id, id);
    signalByNodeId.set(id, sig);
  }

  // 5. Extract & prioritize External Impact nodes across ALL reviewable units (cap at 14)
  const externalMap = new Map<string, ExternalCandidate>();

  for (const sig of allUnitSignals) {
    const isSelected = selectedIds.has(sig.unit.id);
    for (const caller of sig.unit.blastRadius ?? []) {
      if (caller.inPr) continue;
      const normCallerPath = normalizePath(caller.filePath);
      if (!normCallerPath) continue;

      let candidate = externalMap.get(normCallerPath);
      if (!candidate) {
        candidate = {
          filePath: normCallerPath,
          refs: [],
          referencingUnitIds: new Set<string>(),
          selectedReferencingUnitIds: new Set<string>(),
          compilerErrorKeys: new Set<string>(),
          bestLineIsBroken: false,
        };
        externalMap.set(normCallerPath, candidate);
      }

      const diagCode = getCallerDiagnosticCode(caller) ?? compilerCodeByFile.get(normCallerPath);
      const isBroken = Boolean(caller.compilerBroken || diagCode);
      const symbol = getCallerSymbol(caller);

      candidate.refs.push({
        unitId: sig.unit.id,
        line: caller.line,
        symbol,
        diagnosticCode: diagCode,
        isBroken,
      });
      candidate.referencingUnitIds.add(sig.unit.id);
      if (isSelected) {
        candidate.selectedReferencingUnitIds.add(sig.unit.id);
      }
      if (isBroken) {
        candidate.compilerErrorKeys.add(`${caller.line}:${diagCode ?? 'BROKEN'}`);
        if (!candidate.bestDiagnosticCode && diagCode) {
          candidate.bestDiagnosticCode = diagCode;
        }
      }
      if (caller.line > 0) {
        if (
          candidate.bestLine === undefined ||
          (isBroken && !candidate.bestLineIsBroken) ||
          (isBroken === candidate.bestLineIsBroken && caller.line < candidate.bestLine)
        ) {
          candidate.bestLine = caller.line;
          candidate.bestLineIsBroken = isBroken;
        }
      }
      if (symbol && (!candidate.sampleSymbol || isBroken)) {
        candidate.sampleSymbol = symbol;
      }
    }
  }

  const externalScore = (c: ExternalCandidate): number =>
    (c.compilerErrorKeys.size > 0 ? 1000 : 0) +
    (c.selectedReferencingUnitIds.size > 0 ? 500 : 0) +
    c.compilerErrorKeys.size * 100 +
    c.selectedReferencingUnitIds.size * 25 +
    c.referencingUnitIds.size * 5;

  const selectedExternals = Array.from(externalMap.values())
    .sort(
      (a, b) =>
        externalScore(b) - externalScore(a) ||
        b.compilerErrorKeys.size - a.compilerErrorKeys.size ||
        b.selectedReferencingUnitIds.size - a.selectedReferencingUnitIds.size ||
        a.filePath.localeCompare(b.filePath),
    )
    .slice(0, MAX_EXTERNAL_NODES);

  const externalNodes: ArchitectureGraphNode[] = [];
  const externalNodeIdByPath = new Map<string, string>();

  for (const ext of selectedExternals) {
    const id = uniqueNodeId(`ext-${makeSlug(ext.filePath, 44)}`);
    const errCount = ext.compilerErrorKeys.size;
    const refCount = Math.max(ext.selectedReferencingUnitIds.size, ext.referencingUnitIds.size);
    const riskTier: RiskTier =
      errCount > 0 ? 'critical' : refCount >= 2 ? 'high' : 'medium';
    const riskScore =
      errCount > 0
        ? Math.min(100, 85 + errCount * 5)
        : Math.min(75, 45 + refCount * 10);

    const node: ArchitectureGraphNode = {
      id,
      label: path.posix.basename(ext.filePath) || ext.filePath,
      sublabel: buildShortSublabel(ext.filePath),
      lane: 'external',
      filePath: ext.filePath,
      ...(ext.bestLine !== undefined && ext.bestLine > 0 ? { line: ext.bestLine } : {}),
      riskTier,
      riskScore,
      findingCount: errCount,
      criticalCount: errCount,
      fileCount: 1,
      isExternal: true,
      hasCircular: false,
      hasBlastRadius: true,
      hasCrossFeature: false,
      hasDrift: driftOutlierFiles.has(ext.filePath),
      compilerErrorCount: errCount,
      ...(ext.sampleSymbol ? { sampleSymbol: ext.sampleSymbol } : {}),
    };

    externalNodes.push(node);
    nodeById.set(id, node);
    externalNodeIdByPath.set(ext.filePath, id);
  }

  // 6. Edge Extraction (blast-radius, circular, cross-feature, import)
  const unitIndex = buildSelectedUnitIndex(selectedSignals, nodeIdByUnitId);

  // 6a. Blast-radius edges: selected PR unit -> selected external node
  const blastEdgeMap = new Map<
    string,
    { source: string; target: string; diagnosticCode?: string; symbol?: string; broken: boolean }
  >();

  for (const sig of selectedSignals) {
    const sourceNodeId = nodeIdByUnitId.get(sig.unit.id);
    if (!sourceNodeId) continue;

    for (const caller of sig.unit.blastRadius ?? []) {
      if (caller.inPr) continue;
      const normCallerPath = normalizePath(caller.filePath);
      const targetNodeId = externalNodeIdByPath.get(normCallerPath);
      if (!targetNodeId) continue;

      const pairKey = `${sourceNodeId}->${targetNodeId}`;
      const diagCode = getCallerDiagnosticCode(caller) ?? compilerCodeByFile.get(normCallerPath);
      const symbol = getCallerSymbol(caller);
      const broken = Boolean(caller.compilerBroken || diagCode);

      const existing = blastEdgeMap.get(pairKey);
      if (!existing) {
        blastEdgeMap.set(pairKey, {
          source: sourceNodeId,
          target: targetNodeId,
          diagnosticCode: diagCode,
          symbol,
          broken,
        });
      } else {
        if (!existing.diagnosticCode && diagCode) existing.diagnosticCode = diagCode;
        if (!existing.symbol && symbol) existing.symbol = symbol;
        if (broken) existing.broken = true;
      }
    }
  }

  const blastRadiusEdges: ArchitectureGraphEdge[] = [];
  for (const entry of Array.from(blastEdgeMap.values()).sort(
    (a, b) => a.source.localeCompare(b.source) || a.target.localeCompare(b.target),
  )) {
    const label = entry.diagnosticCode ?? entry.symbol;
    blastRadiusEdges.push({
      id: `edge-blast-${entry.source}__${entry.target}`,
      source: entry.source,
      target: entry.target,
      kind: 'blast-radius',
      ...(label ? { label } : {}),
      ...(entry.diagnosticCode ? { diagnosticCode: entry.diagnosticCode } : {}),
    });
    const srcNode = nodeById.get(entry.source);
    const dstNode = nodeById.get(entry.target);
    if (srcNode) srcNode.hasBlastRadius = true;
    if (dstNode) dstNode.hasBlastRadius = true;
  }

  // Pre-extract static imports between selected PR nodes (used for mutual-import circular + normal import edges)
  const runtimeImportAdj = new Map<string, Set<string>>();
  const allStaticImportAdj = new Map<string, Set<string>>();

  for (const sig of selectedSignals) {
    const sourceNodeId = nodeIdByUnitId.get(sig.unit.id);
    if (!sourceNodeId) continue;

    const runtimeTargets = new Set<string>();
    const allTargets = new Set<string>();

    for (const file of sig.unit.files) {
      const fromPath = normalizePath(file.path);
      const imports = extractImportsFromFileDiff(file);
      for (const imp of imports) {
        const targetNodeId = resolveCandidateToNodeId(
          imp.specifier,
          unitIndex,
          fromPath,
          sourceNodeId,
        );
        if (!targetNodeId || targetNodeId === sourceNodeId) continue;
        allTargets.add(targetNodeId);
        if (!imp.isTypeOnly) {
          runtimeTargets.add(targetNodeId);
        }
      }
    }

    if (runtimeTargets.size > 0) runtimeImportAdj.set(sourceNodeId, runtimeTargets);
    if (allTargets.size > 0) allStaticImportAdj.set(sourceNodeId, allTargets);
  }

  // 6b. Circular edges: from hygiene-circular-dependency findings + mutual static imports
  const circularDirected = new Set<string>();
  const addCircularDirected = (source: string, target: string): void => {
    if (source === target || !nodeById.has(source) || !nodeById.has(target)) return;
    circularDirected.add(`${source}->${target}`);
  };

  for (const finding of allFindings) {
    if (finding.ruleId !== 'hygiene-circular-dependency') continue;
    const chains = extractArrowChains(finding);
    for (const chain of chains) {
      const resolvedNodes: string[] = [];
      for (const token of chain) {
        const nodeId = resolveCandidateToNodeId(token, unitIndex, finding.filePath);
        if (nodeId) {
          if (resolvedNodes[resolvedNodes.length - 1] !== nodeId) {
            resolvedNodes.push(nodeId);
          }
        }
      }
      if (resolvedNodes.length >= 2) {
        for (let i = 0; i < resolvedNodes.length - 1; i++) {
          addCircularDirected(resolvedNodes[i], resolvedNodes[i + 1]);
        }
      }
    }
  }

  // Detect mutual runtime static imports between any two selected PR nodes
  const prNodeIdsSorted = prNodes.map((n) => n.id).sort();
  for (const nodeA of prNodeIdsSorted) {
    const targetsA = runtimeImportAdj.get(nodeA);
    if (!targetsA) continue;
    for (const nodeB of targetsA) {
      if (nodeA >= nodeB) continue;
      if (runtimeImportAdj.get(nodeB)?.has(nodeA)) {
        addCircularDirected(nodeA, nodeB);
        addCircularDirected(nodeB, nodeA);
      }
    }
  }

  // Collapse opposite circular pairs into bidirectional circular edges
  const circularEdges: ArchitectureGraphEdge[] = [];
  const circularBlockedPairs = new Set<string>();
  const handledCircularPairs = new Set<string>();

  for (const pairKey of Array.from(circularDirected).sort()) {
    const [source, target] = pairKey.split('->');
    const reverseKey = `${target}->${source}`;
    const canonicalUndirected = source < target ? `${source}<->${target}` : `${target}<->${source}`;

    if (circularDirected.has(reverseKey)) {
      if (handledCircularPairs.has(canonicalUndirected)) continue;
      handledCircularPairs.add(canonicalUndirected);

      const first = source < target ? source : target;
      const second = source < target ? target : source;
      circularEdges.push({
        id: `edge-circular-${first}__${second}`,
        source: first,
        target: second,
        kind: 'circular',
        label: 'Circular',
        bidirectional: true,
      });
      circularBlockedPairs.add(`${first}->${second}`);
      circularBlockedPairs.add(`${second}->${first}`);
    } else {
      circularEdges.push({
        id: `edge-circular-${source}__${target}`,
        source,
        target,
        kind: 'circular',
        label: 'Circular',
      });
      circularBlockedPairs.add(`${source}->${target}`);
    }

    const srcNode = nodeById.get(source);
    const dstNode = nodeById.get(target);
    if (srcNode) srcNode.hasCircular = true;
    if (dstNode) dstNode.hasCircular = true;
  }

  // 6c. Cross-feature edges: from arch-cross-feature-import / struct-cross-feature-import findings
  const crossFeaturePairSet = new Set<string>();
  const crossFeatureEdges: ArchitectureGraphEdge[] = [];

  for (const finding of allFindings) {
    if (!isCrossFeatureRule(finding.ruleId)) continue;

    const normFindingFile = normalizePath(finding.filePath);
    const sourceUnitId = unitById.has(finding.unitId)
      ? finding.unitId
      : unitIdByFilePath.get(normFindingFile);
    if (!sourceUnitId) continue;

    const sourceNodeId = nodeIdByUnitId.get(sourceUnitId);
    if (!sourceNodeId) continue;

    const { specifiers, featureNames } = extractCrossFeatureTargets(finding);
    let targetNodeId: string | null = null;

    for (const spec of specifiers) {
      targetNodeId = resolveCandidateToNodeId(spec, unitIndex, normFindingFile, sourceNodeId);
      if (targetNodeId) break;
    }

    if (!targetNodeId) {
      for (const featName of featureNames) {
        const featureNodes = unitIndex.nodesByFeature.get(featName);
        if (!featureNodes) continue;
        const candidate = featureNodes.find((id) => id !== sourceNodeId);
        if (candidate) {
          targetNodeId = candidate;
          break;
        }
      }
    }

    if (!targetNodeId || targetNodeId === sourceNodeId) continue;
    const pairKey = `${sourceNodeId}->${targetNodeId}`;
    if (crossFeaturePairSet.has(pairKey)) continue;
    crossFeaturePairSet.add(pairKey);

    crossFeatureEdges.push({
      id: `edge-cross-${sourceNodeId}__${targetNodeId}`,
      source: sourceNodeId,
      target: targetNodeId,
      kind: 'cross-feature',
      label: 'Import chéo',
    });

    const srcNode = nodeById.get(sourceNodeId);
    const dstNode = nodeById.get(targetNodeId);
    if (srcNode) srcNode.hasCrossFeature = true;
    if (dstNode) dstNode.hasCrossFeature = true;
  }

  crossFeatureEdges.sort(
    (a, b) => a.source.localeCompare(b.source) || a.target.localeCompare(b.target),
  );

  // 6d. Normal static import edges (skip self-edges, circular, cross-feature; cap at 48 by risk)
  const importCandidates: Array<{ source: string; target: string; priority: number }> = [];
  const seenImportPairs = new Set<string>();

  for (const sourceNodeId of prNodeIdsSorted) {
    const targets = allStaticImportAdj.get(sourceNodeId);
    if (!targets) continue;

    const srcNode = nodeById.get(sourceNodeId);
    if (!srcNode) continue;

    for (const targetNodeId of Array.from(targets).sort()) {
      if (sourceNodeId === targetNodeId) continue;
      const pairKey = `${sourceNodeId}->${targetNodeId}`;
      if (
        seenImportPairs.has(pairKey) ||
        circularBlockedPairs.has(pairKey) ||
        crossFeaturePairSet.has(pairKey)
      ) {
        continue;
      }
      seenImportPairs.add(pairKey);

      const dstNode = nodeById.get(targetNodeId);
      if (!dstNode) continue;

      const srcSig = signalByNodeId.get(sourceNodeId);
      const dstSig = signalByNodeId.get(targetNodeId);
      const priority =
        srcNode.riskScore +
        dstNode.riskScore +
        (srcNode.criticalCount + dstNode.criticalCount) * 20 +
        ((srcSig?.importanceScore ?? 0) + (dstSig?.importanceScore ?? 0)) * 0.25 +
        (srcNode.lane !== dstNode.lane ? 15 : 0);

      importCandidates.push({
        source: sourceNodeId,
        target: targetNodeId,
        priority,
      });
    }
  }

  importCandidates.sort(
    (a, b) =>
      b.priority - a.priority ||
      a.source.localeCompare(b.source) ||
      a.target.localeCompare(b.target),
  );

  const importEdges: ArchitectureGraphEdge[] = importCandidates
    .slice(0, MAX_IMPORT_EDGES)
    .map((entry) => ({
      id: `edge-import-${entry.source}__${entry.target}`,
      source: entry.source,
      target: entry.target,
      kind: 'import',
    }));

  // 7. Assemble final nodes, edges, Mermaid export, and stats
  const nodes: ArchitectureGraphNode[] = [...prNodes, ...externalNodes];
  const edges: ArchitectureGraphEdge[] = [
    ...circularEdges,
    ...crossFeatureEdges,
    ...blastRadiusEdges,
    ...importEdges,
  ];

  const mermaid = buildMermaidDiagram(nodes, edges);

  return {
    generatedAt: new Date().toISOString(),
    nodes,
    edges,
    mermaid,
    stats: {
      totalNodes: nodes.length,
      prNodeCount: prNodes.length,
      externalImpactCount: externalNodes.length,
      importEdgeCount: importEdges.length,
      circularEdgeCount: circularEdges.length,
      blastRadiusEdgeCount: blastRadiusEdges.length,
      crossFeatureEdgeCount: crossFeatureEdges.length,
      omittedPrUnits,
    },
  };
}
