import crypto from 'node:crypto';
import path from 'node:path';
import ts from 'typescript';
import type {
  AngularUnit,
  ArchitectureGraph,
  ArchitectureGraphEdge,
  ArchitectureGraphLane,
  ArchitectureGraphNode,
  BlastRadiusCaller,
  Finding,
  FullStackContractBridge,
  ParsedFileDiff,
  ReadingChapterId,
  ReviewRun,
  RiskTier,
} from '@prism/shared';
import { classifyFileTechStack } from './fullstack-rules.js';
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
const TEST_FILE_RE = /\.(?:spec|test)\.[a-z0-9]+$/i;
const CODE_EXT_RE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i;
const LOCAL_ALIAS_PREFIX_RE =
  /^(?:@(?:app|src|shared|core|features|modules|pages|env|libs?)\/|~\/|@\/)/;
const LOCAL_ROOT_PREFIX_RE = /^(?:src|app|apps|packages|libs)\//i;
const ARROW_CHAIN_RE =
  /([A-Za-z0-9_@./\\-]+\.[A-Za-z0-9]+(?:\s*(?:->|→)\s*[A-Za-z0-9_@./\\-]+\.[A-Za-z0-9]+)+)/g;
const BACKTICK_ARROW_CHAIN_RE = /`([^`\n]*(?:->|→)[^`\n]*)`/g;
const CROSS_FEATURE_NAME_RE =
  /(?:từ|thuộc|from|target)\s+feature\s+[`'"]?([A-Za-z0-9_-]+)[`'"]?/i;

export type ArchitectureGraphStatsExtended = ArchitectureGraph['stats'] & {
  totalExternalImpactCount?: number;
  omittedExternalNodes?: number;
  brokenExternalCount?: number;
  circularCycleCount?: number;
};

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

function isExcludedFinding(finding: Finding): boolean {
  return Boolean(
    finding.shadow ||
      finding.decision === 'dismissed' ||
      finding.decision === 'false-positive',
  );
}

function isCallerCompilerBroken(caller: BlastRadiusCaller): boolean {
  if (typeof caller.compilerBroken === 'boolean') {
    return caller.compilerBroken;
  }
  return Boolean(getCallerDiagnosticCode(caller));
}

function getPrimaryFilePath(unit: AngularUnit): string {
  // Prefer NestJS controller or React/Next.js TSX/JSX entrypoint when grouped in a multi-file unit
  const controllerFile = unit.files.find(
    (f) => /\.controller\.ts$/i.test(f.path) && !TEST_FILE_RE.test(f.path),
  );
  if (controllerFile) return normalizePath(controllerFile.path);

  const tsxFile = unit.files.find(
    (f) => /\.(?:tsx|jsx)$/i.test(f.path) && !TEST_FILE_RE.test(f.path),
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

function shortPathHash(input: string): string {
  return crypto.createHash('sha1').update(input).digest('hex').slice(0, 8);
}

function extractImportsFromSource(source: string): ExtractedImport[] {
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

  const sf = ts.createSourceFile('snippet.ts', source, ts.ScriptTarget.Latest, false, ts.ScriptKind.TS);

  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
      const specifier = stmt.moduleSpecifier.text;
      const clause = stmt.importClause;
      if (!clause) {
        // Side-effect import: `import './polyfill';`
        record(specifier, false);
        continue;
      }
      if (clause.isTypeOnly) {
        record(specifier, true);
        continue;
      }
      if (!clause.name && clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
        const elems = clause.namedBindings.elements;
        // `import {} from './x'` has 0 elements -> keep as runtime side-effect import
        const allTypeOnly = elems.length > 0 && elems.every((el) => el.isTypeOnly);
        record(specifier, allTypeOnly);
        continue;
      }
      record(specifier, false);
    } else if (
      ts.isExportDeclaration(stmt) &&
      stmt.moduleSpecifier &&
      ts.isStringLiteral(stmt.moduleSpecifier)
    ) {
      const specifier = stmt.moduleSpecifier.text;
      if (stmt.isTypeOnly) {
        record(specifier, true);
        continue;
      }
      if (stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
        const elems = stmt.exportClause.elements;
        const allTypeOnly = elems.length > 0 && elems.every((el) => el.isTypeOnly);
        record(specifier, allTypeOnly);
        continue;
      }
      record(specifier, false);
    }
  }

  for (const [specifier, isTypeOnly] of seen.entries()) {
    results.push({ specifier, isTypeOnly });
  }
  return results;
}

function extractImportsFromFileDiff(file: ParsedFileDiff): ExtractedImport[] {
  if (file.status === 'deleted' || file.isBinary) return [];
  const norm = normalizePath(file.path);
  if (!TS_FILE_EXT_RE.test(norm) || TEST_FILE_RE.test(norm)) return [];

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

  if (base && CODE_EXT_RE.test(base)) {
    const exactBaseSet = index.byBasename.get(base);
    if (exactBaseSet) {
      const candidates = Array.from(exactBaseSet).filter((id) => id !== excludeNodeId);
      if (candidates.length === 1) return candidates[0];
    }
  }

  if (baseNoExt && baseNoExt !== 'index' && baseNoExt.length >= 3) {
    // Only use basenameNoExt fallback when the specifier clearly looks local/aliased/code-file-like.
    // Explicitly skip bare and scoped/subpath npm packages (e.g., "rxjs", "rxjs/operators", "@angular/common/http").
    const isRelative = cleanedRaw.startsWith('./') || cleanedRaw.startsWith('../');
    const isLocalAlias = LOCAL_ALIAS_PREFIX_RE.test(cleanedRaw);
    const isLocalRootPath = LOCAL_ROOT_PREFIX_RE.test(norm);
    const hasCodeFileExt = CODE_EXT_RE.test(base);
    const looksResolvable = isRelative || isLocalAlias || isLocalRootPath || hasCodeFileExt;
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

function canonicalizeCycleKey(nodes: string[]): string | null {
  if (nodes.length < 2) return null;
  let minIdx = 0;
  for (let i = 1; i < nodes.length; i++) {
    if (nodes[i] < nodes[minIdx]) {
      minIdx = i;
    }
  }
  const rotated = [...nodes.slice(minIdx), ...nodes.slice(0, minIdx)];
  return rotated.join('->');
}

function findStronglyConnectedComponents(
  nodeIds: string[],
  adj: Map<string, Set<string>>,
): string[][] {
  let indexCounter = 0;
  const indices = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const sccs: string[][] = [];

  const strongConnect = (v: string): void => {
    indices.set(v, indexCounter);
    lowlink.set(v, indexCounter);
    indexCounter++;
    stack.push(v);
    onStack.add(v);

    const neighbors = adj.get(v);
    if (neighbors) {
      for (const w of Array.from(neighbors).sort()) {
        if (!indices.has(w)) {
          strongConnect(w);
          lowlink.set(v, Math.min(lowlink.get(v)!, lowlink.get(w)!));
        } else if (onStack.has(w)) {
          lowlink.set(v, Math.min(lowlink.get(v)!, indices.get(w)!));
        }
      }
    }

    if (lowlink.get(v) === indices.get(v)) {
      const scc: string[] = [];
      let w: string;
      do {
        w = stack.pop()!;
        onStack.delete(w);
        scc.push(w);
      } while (w !== v);
      if (scc.length >= 2) {
        sccs.push(scc.sort());
      }
    }
  };

  for (const id of nodeIds) {
    if (!indices.has(id)) {
      strongConnect(id);
    }
  }

  return sccs;
}

function findElementaryCyclesInScc(
  scc: string[],
  adj: Map<string, Set<string>>,
  maxCycles = 32,
  maxDepth = 8,
): string[][] {
  const sccSet = new Set<string>(scc);
  const cycles: string[][] = [];
  const seenKeys = new Set<string>();

  for (let startIdx = 0; startIdx < scc.length && cycles.length < maxCycles; startIdx++) {
    const start = scc[startIdx];
    const allowed = new Set<string>(scc.slice(startIdx));
    const pathStack: string[] = [start];
    const visited = new Set<string>([start]);
    let steps = 0;
    const MAX_STEPS = 500;

    const dfs = (curr: string): void => {
      if (cycles.length >= maxCycles || steps >= MAX_STEPS) return;
      steps++;
      const neighbors = adj.get(curr);
      if (!neighbors) return;
      for (const next of Array.from(neighbors).sort()) {
        if (!sccSet.has(next) || !allowed.has(next)) continue;
        if (next === start && pathStack.length >= 2) {
          const key = canonicalizeCycleKey(pathStack);
          if (key && !seenKeys.has(key)) {
            seenKeys.add(key);
            cycles.push([...pathStack]);
          }
        } else if (!visited.has(next) && pathStack.length < maxDepth) {
          visited.add(next);
          pathStack.push(next);
          dfs(next);
          pathStack.pop();
          visited.delete(next);
        }
      }
    };

    dfs(start);
  }

  return cycles;
}

function inferNodeStackLayer(
  unit: AngularUnit,
  primaryFilePath: string,
): ArchitectureGraphNode['stackLayer'] {
  let hasNest = false;
  let hasReactNext = false;
  let hasAngular = false;

  for (const file of unit.files) {
    const profile = classifyFileTechStack(file);
    if (profile.isNestJs || profile.isExpress) hasNest = true;
    else if (profile.isReact || profile.isNextJs) hasReactNext = true;
    else if (profile.isAngular) hasAngular = true;
  }

  if (hasNest) return 'nestjs-api';
  if (hasReactNext) return 'react-nextjs';
  if (hasAngular) return 'angular';
  if (
    unit.kind === 'model-file' ||
    unit.kind === 'constant-file' ||
    /(?:^|\/)(?:packages\/shared|libs\/shared|shared\/(?:models|types|contracts|constants)|contracts|dtos?)\//i.test(
      primaryFilePath,
    )
  ) {
    return 'shared-contract';
  }
  if (/(?:^|\/)src\/app\//i.test(primaryFilePath)) {
    return 'angular';
  }
  return 'shared-contract';
}

export function buildArchitectureGraph(
  input: Pick<ReviewRun, 'units' | 'findings' | 'consistencyMetrics' | 'repoPath'> & {
    fullstackReport?: ReviewRun['fullstackReport'];
  },
): ArchitectureGraph {
  const allUnits = input.units ?? [];
  const allFindings = input.findings ?? [];
  const consistencyMetrics = input.consistencyMetrics ?? [];
  const fullstackBridges: FullStackContractBridge[] = input.fullstackReport?.bridges ?? [];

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

  // Group active findings by reviewable unit ID (excluding shadow/dismissed/false-positive)
  const findingsByUnitId = new Map<string, Finding[]>();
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
    if (isExcludedFinding(finding)) continue;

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
  }

  // Identify units participating in FE<->BE API contract bridges so they are prioritized in selection
  const bridgeUnitIds = new Set<string>();
  for (const bridge of fullstackBridges) {
    const feUnit = unitIdByFilePath.get(normalizePath(bridge.frontendCall.filePath));
    if (feUnit) bridgeUnitIds.add(feUnit);
    if (bridge.backendEndpoint) {
      const beUnit = unitIdByFilePath.get(normalizePath(bridge.backendEndpoint.filePath));
      if (beUnit) bridgeUnitIds.add(beUnit);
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
      const isBroken = isCallerCompilerBroken(caller);
      const code = isBroken ? getCallerDiagnosticCode(caller) : undefined;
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
      (bridgeUnitIds.has(unit.id) ? 95 : 0) +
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
      stackLayer: inferNodeStackLayer(sig.unit, sig.primaryFilePath),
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

      // Strictly read compilerBroken/compilerCode per (unit, caller) pair — never bleed across units by file path!
      const isBroken = isCallerCompilerBroken(caller);
      const diagCode = isBroken ? getCallerDiagnosticCode(caller) : undefined;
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

  const totalExternalImpactCount = externalMap.size;
  const brokenExternalCount = Array.from(externalMap.values()).filter(
    (c) => c.compilerErrorKeys.size > 0,
  ).length;
  const selectedExternals = Array.from(externalMap.values())
    .sort(
      (a, b) =>
        externalScore(b) - externalScore(a) ||
        b.compilerErrorKeys.size - a.compilerErrorKeys.size ||
        b.selectedReferencingUnitIds.size - a.selectedReferencingUnitIds.size ||
        a.filePath.localeCompare(b.filePath),
    )
    .slice(0, MAX_EXTERNAL_NODES);
  const omittedExternalNodes = Math.max(0, totalExternalImpactCount - selectedExternals.length);

  const externalNodes: ArchitectureGraphNode[] = [];
  const externalNodeIdByPath = new Map<string, string>();

  for (const ext of selectedExternals) {
    const id = uniqueNodeId(`ext-${makeSlug(ext.filePath, 36)}-${shortPathHash(ext.filePath)}`);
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
      stackLayer: 'external',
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
      // Strictly per (unit, caller) pair — never bleed compiler diagnostic across units by file path!
      const broken = isCallerCompilerBroken(caller);
      const diagCode = broken ? getCallerDiagnosticCode(caller) : undefined;
      const symbol = getCallerSymbol(caller);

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

  // 6b. Circular edges: from hygiene-circular-dependency findings + Tarjan SCC on runtime imports
  const circularDirected = new Set<string>();
  const distinctCycles = new Set<string>();
  const addCircularDirected = (source: string, target: string): void => {
    if (source === target || !nodeById.has(source) || !nodeById.has(target)) return;
    circularDirected.add(`${source}->${target}`);
  };

  for (const finding of allFindings) {
    if (isExcludedFinding(finding)) continue;
    if (finding.ruleId !== 'hygiene-circular-dependency') continue;
    const chains = extractArrowChains(finding);
    for (const chain of chains) {
      // Preserve null slots for unresolved/external/omitted nodes so we NEVER fabricate shortcut edges!
      const mapped = chain.map((token) =>
        resolveCandidateToNodeId(token, unitIndex, finding.filePath),
      );
      for (let i = 0; i < mapped.length - 1; i++) {
        const fromId = mapped[i];
        const toId = mapped[i + 1];
        if (fromId && toId && fromId !== toId) {
          addCircularDirected(fromId, toId);
        }
      }

      // Canonicalize the full cycle (including external/omitted nodes by normalized token) for distinct cycle count
      const normalizedTokens = chain.map((token, idx) => {
        if (mapped[idx]) return mapped[idx]!;
        const clean = normalizePath(token.replace(/^['"`]+|['"`.,;:)]+$/g, '')).toLowerCase();
        return `ext:${stripCodeExtension(path.posix.basename(clean) || clean)}`;
      });
      if (
        normalizedTokens.length >= 3 &&
        normalizedTokens[0] === normalizedTokens[normalizedTokens.length - 1]
      ) {
        normalizedTokens.pop();
      }
      const dedupedSeq: string[] = [];
      for (const tok of normalizedTokens) {
        if (dedupedSeq[dedupedSeq.length - 1] !== tok) {
          dedupedSeq.push(tok);
        }
      }
      const cycleKey = canonicalizeCycleKey(dedupedSeq);
      if (cycleKey) {
        distinctCycles.add(cycleKey);
      }
    }
  }

  // Detect ALL runtime import cycles (2-node and 3+ node) between selected PR nodes via Tarjan SCC
  const prNodeIdsSorted = prNodes.map((n) => n.id).sort();
  const sccs = findStronglyConnectedComponents(prNodeIdsSorted, runtimeImportAdj);
  for (const scc of sccs) {
    const sccSet = new Set<string>(scc);
    for (const u of scc) {
      const targets = runtimeImportAdj.get(u);
      if (!targets) continue;
      for (const v of targets) {
        if (u !== v && sccSet.has(v)) {
          addCircularDirected(u, v);
        }
      }
    }
    const elementaryCycles = findElementaryCyclesInScc(scc, runtimeImportAdj);
    if (elementaryCycles.length > 0) {
      for (const cycle of elementaryCycles) {
        const key = canonicalizeCycleKey(cycle);
        if (key) distinctCycles.add(key);
      }
    } else {
      const fallbackKey = canonicalizeCycleKey(scc);
      if (fallbackKey) distinctCycles.add(fallbackKey);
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
    if (isExcludedFinding(finding)) continue;
    if (!isCrossFeatureRule(finding.ruleId)) continue;

    const normFindingFile = normalizePath(finding.filePath);
    const sourceUnitId = unitById.has(finding.unitId)
      ? finding.unitId
      : unitIdByFilePath.get(normFindingFile);
    if (!sourceUnitId) continue;

    const sourceNodeId = nodeIdByUnitId.get(sourceUnitId);
    if (!sourceNodeId) continue;

    const { specifiers } = extractCrossFeatureTargets(finding);
    let targetNodeId: string | null = null;

    for (const spec of specifiers) {
      targetNodeId = resolveCandidateToNodeId(spec, unitIndex, normFindingFile, sourceNodeId);
      if (targetNodeId) break;
    }

    // Do NOT fabricate a cross-feature edge to an arbitrary node in nodesByFeature if target isn't in PR
    const srcNode = nodeById.get(sourceNodeId);
    if (srcNode) srcNode.hasCrossFeature = true;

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

    const dstNode = nodeById.get(targetNodeId);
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

  // 6e. Feature #6: FE <-> BE API Contract Bridge edges (counted inside importEdges to preserve edge sum invariant)
  if (fullstackBridges.length > 0) {
    const bridgeRank = (status: FullStackContractBridge['status']): number =>
      status === 'method-mismatch' ? 3 : status === 'dto-drift' ? 2 : status === 'matched' ? 1 : 0;

    const bestBridgeByPair = new Map<string, { source: string; target: string; bridge: FullStackContractBridge }>();

    for (const bridge of fullstackBridges) {
      if (!bridge.backendEndpoint) continue;
      const feNorm = normalizePath(bridge.frontendCall.filePath);
      const beNorm = normalizePath(bridge.backendEndpoint.filePath);
      const feUnitId = unitIdByFilePath.get(feNorm);
      const beUnitId = unitIdByFilePath.get(beNorm);

      const feNodeId =
        (feUnitId ? nodeIdByUnitId.get(feUnitId) : undefined) ??
        resolveCandidateToNodeId(feNorm, unitIndex);
      const beNodeId =
        (beUnitId ? nodeIdByUnitId.get(beUnitId) : undefined) ??
        resolveCandidateToNodeId(beNorm, unitIndex);

      if (!feNodeId || !beNodeId || feNodeId === beNodeId) continue;

      const pairKey = `${feNodeId}->${beNodeId}`;
      const existing = bestBridgeByPair.get(pairKey);
      if (!existing || bridgeRank(bridge.status) > bridgeRank(existing.bridge.status)) {
        bestBridgeByPair.set(pairKey, { source: feNodeId, target: beNodeId, bridge });
      }
    }

    const importEdgeIdxByPair = new Map<string, number>();
    importEdges.forEach((edge, idx) => {
      importEdgeIdxByPair.set(`${edge.source}->${edge.target}`, idx);
    });

    for (const [pairKey, entry] of Array.from(bestBridgeByPair.entries()).sort((a, b) =>
      a[0].localeCompare(b[0]),
    )) {
      const { source, target, bridge } = entry;
      const contractDrift =
        bridge.status === 'dto-drift' || bridge.status === 'method-mismatch';
      const driftTag =
        bridge.status === 'method-mismatch'
          ? ' (Method Mismatch!)'
          : bridge.status === 'dto-drift'
            ? ' (DTO Drift!)'
            : '';
      const label = `${bridge.method} ${bridge.path}${driftTag}`;

      const bridgeEdge: ArchitectureGraphEdge = {
        id: `edge-bridge-${source}__${target}`,
        source,
        target,
        kind: 'import',
        label,
        isApiContractBridge: true,
        contractDrift,
      };

      const existingIdx = importEdgeIdxByPair.get(pairKey);
      if (existingIdx !== undefined) {
        importEdges[existingIdx] = bridgeEdge;
      } else {
        importEdges.push(bridgeEdge);
      }

      if (contractDrift) {
        const srcNode = nodeById.get(source);
        const dstNode = nodeById.get(target);
        if (srcNode) srcNode.hasDrift = true;
        if (dstNode) dstNode.hasDrift = true;
      }
    }
  }

  // 7. Assemble final nodes, edges, Mermaid export, and stats
  const nodes: ArchitectureGraphNode[] = [...prNodes, ...externalNodes];
  const edges: ArchitectureGraphEdge[] = [
    ...circularEdges,
    ...crossFeatureEdges,
    ...blastRadiusEdges,
    ...importEdges,
  ];

  const mermaid = buildMermaidDiagram(nodes, edges);

  const circularCycleCount =
    distinctCycles.size > 0
      ? distinctCycles.size
      : circularEdges.length > 0
        ? circularEdges.filter((e) => e.bidirectional).length +
          (circularEdges.some((e) => !e.bidirectional) ? 1 : 0)
        : 0;

  const stats: ArchitectureGraphStatsExtended = {
    totalNodes: nodes.length,
    prNodeCount: prNodes.length,
    externalImpactCount: externalNodes.length,
    totalExternalImpactCount,
    omittedExternalNodes,
    brokenExternalCount,
    importEdgeCount: importEdges.length,
    circularEdgeCount: circularEdges.length,
    circularCycleCount,
    blastRadiusEdgeCount: blastRadiusEdges.length,
    crossFeatureEdgeCount: crossFeatureEdges.length,
    omittedPrUnits,
  };

  return {
    generatedAt: new Date().toISOString(),
    nodes,
    edges,
    mermaid,
    stats,
  };
}
