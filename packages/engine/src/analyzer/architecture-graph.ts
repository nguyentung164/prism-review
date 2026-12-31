import crypto from 'node:crypto';
import fs from 'node:fs';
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
import { collectJavaGraphImports, isJavaTestPath } from './java-graph-imports.js';
import { classifyReadingChapter } from './triplet-grouper.js';

export const ARCHITECTURE_GRAPH_SCHEMA_VERSION = 2;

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

export type ArchitectureGraphEdgeExtended = ArchitectureGraphEdge & {
  compilerErrorCount?: number;
  callSiteCount?: number;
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
  compilerBaseKeys: Set<string>;
  bestLine?: number;
  bestLineIsBroken: boolean;
  sampleSymbol?: string;
  bestDiagnosticCode?: string;
}

interface TsconfigPathRule {
  aliasPrefix: string;
  aliasSuffix: string;
  isWildcard: boolean;
  baseDir: string;
  targets: string[];
}

interface TsconfigResolver {
  resolvedRoot: string;
  rules: TsconfigPathRule[];
  baseRelDirs: string[];
  resolveCandidates(specifier: string): string[];
}

interface BarrelReExportEntry {
  specifier: string;
  originalName: string;
  isTypeOnly: boolean;
}

interface BarrelWildcardEntry {
  specifier: string;
  isTypeOnly: boolean;
  namespaceName?: string;
}

interface ParsedBarrelInfo {
  namedReExports: Map<string, BarrelReExportEntry[]>;
  wildcardReExports: BarrelWildcardEntry[];
  localValueExports: Set<string>;
  localTypeExports: Set<string>;
}

interface ExtractedImport {
  specifier: string;
  isTypeOnly: boolean;
  /** Named imported identifiers (e.g. ['UserDTO', 'OrderType']) when no default/namespace/side-effect binding is present. */
  namedImports?: string[];
  /** True when the import is a pure side-effect import (`import './polyfill'`) or has default/namespace binding. */
  hasNonNamedBinding?: boolean;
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

/**
 * Loads `compilerOptions.paths` and `compilerOptions.baseUrl` from `tsconfig.base.json`,
 * `tsconfig.json`, and `tsconfig.app.json` (recursively following `extends` chains so child
 * configs override base configs) for accurate TypeScript path alias resolution (K5-08).
 */
function loadTsconfigResolver(repoPath?: string): TsconfigResolver {
  const empty: TsconfigResolver = {
    resolvedRoot: repoPath ? path.resolve(repoPath) : '',
    rules: [],
    baseRelDirs: [],
    resolveCandidates: () => [],
  };
  if (!repoPath) return empty;

  const resolvedRoot = path.resolve(repoPath);
  const visitedConfigs = new Set<string>();
  const collectedPaths = new Map<string, { baseDir: string; targets: string[] }>();
  const baseUrlList: string[] = [];

  const readConfigChain = (configAbsPath: string, depth: number): void => {
    if (depth > 6) return;
    const normCfg = path.resolve(configAbsPath);
    if (visitedConfigs.has(normCfg) || !fs.existsSync(normCfg)) return;
    visitedConfigs.add(normCfg);

    const readRes = ts.readConfigFile(normCfg, (p) => {
      try {
        return fs.readFileSync(p, 'utf8');
      } catch {
        return undefined;
      }
    });
    if (readRes.error || !readRes.config || typeof readRes.config !== 'object') return;
    const cfg = readRes.config as {
      extends?: string | string[];
      compilerOptions?: {
        baseUrl?: string;
        paths?: Record<string, string[]>;
      };
    };

    const configDir = path.dirname(normCfg);

    // Process extended base configs FIRST so child tsconfig entries override parent entries
    const extendsList = Array.isArray(cfg.extends)
      ? cfg.extends
      : typeof cfg.extends === 'string'
        ? [cfg.extends]
        : [];
    for (const ext of extendsList) {
      if (!ext.startsWith('.')) continue;
      const candidateExts = ext.endsWith('.json')
        ? [path.resolve(configDir, ext)]
        : [path.resolve(configDir, `${ext}.json`), path.resolve(configDir, ext, 'tsconfig.json')];
      for (const extPath of candidateExts) {
        if (fs.existsSync(extPath) && fs.statSync(extPath).isFile()) {
          readConfigChain(extPath, depth + 1);
          break;
        }
      }
    }

    const opts = cfg.compilerOptions;
    if (opts?.baseUrl && typeof opts.baseUrl === 'string') {
      const absBase = path.resolve(configDir, opts.baseUrl);
      const relBase = path.relative(resolvedRoot, absBase).replace(/\\/g, '/');
      if (!relBase.startsWith('..')) {
        const cleanBase = relBase === '.' ? '' : relBase.replace(/^\.\//, '').replace(/\/+$/, '');
        baseUrlList.push(cleanBase);
      }
    }

    if (opts?.paths && typeof opts.paths === 'object') {
      const baseDir = opts.baseUrl ? path.resolve(configDir, opts.baseUrl) : configDir;
      for (const [aliasKey, targets] of Object.entries(opts.paths)) {
        if (Array.isArray(targets) && targets.length > 0) {
          const validTargets = targets.filter((t): t is string => typeof t === 'string');
          if (validTargets.length > 0) {
            collectedPaths.set(aliasKey, { baseDir, targets: validTargets });
          }
        }
      }
    }
  };

  for (const name of ['tsconfig.base.json', 'tsconfig.json', 'tsconfig.app.json']) {
    readConfigChain(path.join(resolvedRoot, name), 0);
  }

  const rules: TsconfigPathRule[] = [];
  for (const [aliasKey, { baseDir, targets }] of collectedPaths.entries()) {
    const starIdx = aliasKey.indexOf('*');
    if (starIdx !== -1) {
      rules.push({
        aliasPrefix: aliasKey.slice(0, starIdx),
        aliasSuffix: aliasKey.slice(starIdx + 1),
        isWildcard: true,
        baseDir,
        targets,
      });
    } else {
      rules.push({
        aliasPrefix: aliasKey,
        aliasSuffix: '',
        isWildcard: false,
        baseDir,
        targets,
      });
    }
  }

  // Exact rules first, then longest aliasPrefix first for deterministic specificity
  rules.sort(
    (a, b) =>
      Number(a.isWildcard) - Number(b.isWildcard) ||
      b.aliasPrefix.length - a.aliasPrefix.length ||
      b.aliasSuffix.length - a.aliasSuffix.length ||
      a.aliasPrefix.localeCompare(b.aliasPrefix),
  );

  // Reverse baseUrlList so child-most baseUrl has highest priority
  const baseRelDirs: string[] = [];
  const seenBase = new Set<string>();
  for (let i = baseUrlList.length - 1; i >= 0; i--) {
    const b = baseUrlList[i];
    if (!seenBase.has(b)) {
      seenBase.add(b);
      baseRelDirs.push(b);
    }
  }

  const resolveCandidates = (rawSpec: string): string[] => {
    const spec = rawSpec
      .trim()
      .replace(/^['"`]+|['"`.,;:)]+$/g, '')
      .replace(/\\/g, '/');
    if (
      !spec ||
      spec === '.' ||
      spec === '..' ||
      spec.startsWith('./') ||
      spec.startsWith('../')
    ) {
      return [];
    }

    const out: string[] = [];
    const seen = new Set<string>();
    const pushAbs = (absPath: string): void => {
      const rel = path.relative(resolvedRoot, absPath).replace(/\\/g, '/');
      if (!rel || rel.startsWith('..')) return;
      const norm = normalizePath(rel);
      if (norm && !seen.has(norm)) {
        seen.add(norm);
        out.push(norm);
      }
    };

    for (const rule of rules) {
      if (!rule.isWildcard) {
        if (spec === rule.aliasPrefix) {
          for (const target of rule.targets) {
            pushAbs(path.resolve(rule.baseDir, target));
          }
        }
      } else if (
        spec.startsWith(rule.aliasPrefix) &&
        spec.endsWith(rule.aliasSuffix) &&
        spec.length >= rule.aliasPrefix.length + rule.aliasSuffix.length
      ) {
        const middle = spec.slice(
          rule.aliasPrefix.length,
          rule.aliasSuffix.length > 0 ? spec.length - rule.aliasSuffix.length : spec.length,
        );
        for (const target of rule.targets) {
          const expanded = target.includes('*') ? target.replace('*', middle) : target;
          pushAbs(path.resolve(rule.baseDir, expanded));
        }
      }
    }

    for (const baseRel of baseRelDirs) {
      const combined = baseRel ? `${baseRel}/${spec}` : spec;
      const norm = normalizePath(path.posix.normalize(combined));
      if (norm && !norm.startsWith('..') && !seen.has(norm)) {
        seen.add(norm);
        out.push(norm);
      }
    }

    return out;
  };

  return { resolvedRoot, rules, baseRelDirs, resolveCandidates };
}

function parseBarrelFileExports(source: string, filePath: string): ParsedBarrelInfo {
  const namedReExports = new Map<string, BarrelReExportEntry[]>();
  const wildcardReExports: BarrelWildcardEntry[] = [];
  const localValueExports = new Set<string>();
  const localTypeExports = new Set<string>();

  const hasExportMod = (node: ts.Node): boolean =>
    ts.canHaveModifiers(node) &&
    Boolean(ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
  const hasDefaultMod = (node: ts.Node): boolean =>
    ts.canHaveModifiers(node) &&
    Boolean(ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword));

  const addNamedReExport = (exportedName: string, entry: BarrelReExportEntry): void => {
    const list = namedReExports.get(exportedName) ?? [];
    list.push(entry);
    namedReExports.set(exportedName, list);
  };

  try {
    const sf = ts.createSourceFile(
      filePath,
      source,
      ts.ScriptTarget.Latest,
      false,
      getScriptKindForPath(filePath),
    );
    const localTypes = new Set<string>();
    const localValues = new Set<string>();

    for (const stmt of sf.statements) {
      if (
        ts.isExportDeclaration(stmt) &&
        stmt.moduleSpecifier &&
        ts.isStringLiteral(stmt.moduleSpecifier)
      ) {
        const spec = stmt.moduleSpecifier.text.trim();
        if (!spec) continue;
        if (!stmt.exportClause) {
          wildcardReExports.push({ specifier: spec, isTypeOnly: Boolean(stmt.isTypeOnly) });
        } else if (ts.isNamespaceExport(stmt.exportClause)) {
          wildcardReExports.push({
            specifier: spec,
            isTypeOnly: Boolean(stmt.isTypeOnly),
            namespaceName: stmt.exportClause.name.text,
          });
        } else if (ts.isNamedExports(stmt.exportClause)) {
          for (const el of stmt.exportClause.elements) {
            const origName = (el.propertyName ?? el.name).text;
            const expName = el.name.text;
            addNamedReExport(expName, {
              specifier: spec,
              originalName: origName,
              isTypeOnly: Boolean(stmt.isTypeOnly || el.isTypeOnly),
            });
          }
        }
        continue;
      }

      const exported = hasExportMod(stmt);
      if (ts.isInterfaceDeclaration(stmt)) {
        localTypes.add(stmt.name.text);
        if (exported) localTypeExports.add(stmt.name.text);
      } else if (ts.isTypeAliasDeclaration(stmt)) {
        localTypes.add(stmt.name.text);
        if (exported) localTypeExports.add(stmt.name.text);
      } else if (
        (ts.isClassDeclaration(stmt) ||
          ts.isFunctionDeclaration(stmt) ||
          ts.isEnumDeclaration(stmt)) &&
        stmt.name
      ) {
        localValues.add(stmt.name.text);
        if (exported) localValueExports.add(stmt.name.text);
      } else if (ts.isVariableStatement(stmt)) {
        for (const decl of stmt.declarationList.declarations) {
          if (ts.isIdentifier(decl.name)) {
            localValues.add(decl.name.text);
            if (exported) localValueExports.add(decl.name.text);
          }
        }
      } else if (
        ts.isExportDeclaration(stmt) &&
        !stmt.moduleSpecifier &&
        stmt.exportClause &&
        ts.isNamedExports(stmt.exportClause)
      ) {
        for (const el of stmt.exportClause.elements) {
          const origName = (el.propertyName ?? el.name).text;
          const expName = el.name.text;
          if (stmt.isTypeOnly || el.isTypeOnly) {
            localTypeExports.add(expName);
          } else if (localValues.has(origName)) {
            localValueExports.add(expName);
          } else if (localTypes.has(origName)) {
            localTypeExports.add(expName);
          } else {
            localValueExports.add(expName);
          }
        }
      }
    }
  } catch {
    // ignore unparseable barrel files
  }

  for (const val of localValueExports) {
    localTypeExports.delete(val);
  }

  return { namedReExports, wildcardReExports, localValueExports, localTypeExports };
}

function addDistinctCompilerSiteKey(
  siteKeys: Set<string>,
  baseKeys: Set<string>,
  baseKey: string,
  symbol?: string,
  message?: string,
): void {
  const discriminator =
    symbol || message
      ? `${(symbol ?? '').trim().toLowerCase()}|${message ? shortPathHash(message.trim()) : ''}`
      : '';
  const fullKey = discriminator ? `${baseKey}#${discriminator}` : baseKey;
  siteKeys.add(fullKey);
  baseKeys.add(baseKey);
}

function getScriptKindForPath(filePath: string): ts.ScriptKind {
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.tsx')) return ts.ScriptKind.TSX;
  if (lower.endsWith('.jsx')) return ts.ScriptKind.JSX;
  if (lower.endsWith('.js') || lower.endsWith('.mjs') || lower.endsWith('.cjs')) {
    return ts.ScriptKind.JS;
  }
  return ts.ScriptKind.TS;
}

function extractImportsFromSource(source: string, filePath = 'snippet.ts'): ExtractedImport[] {
  const results: ExtractedImport[] = [];
  interface AggregatedImport {
    isTypeOnly: boolean;
    namedImports: Set<string>;
    hasNonNamedBinding: boolean;
  }
  const seen = new Map<string, AggregatedImport>();

  const record = (
    specifier: string,
    isTypeOnly: boolean,
    namedImports?: string[],
    hasNonNamedBinding = false,
  ): void => {
    const trimmed = specifier.trim();
    if (!trimmed) return;
    const prev = seen.get(trimmed);
    if (!prev) {
      seen.set(trimmed, {
        isTypeOnly,
        namedImports: new Set(namedImports ?? []),
        hasNonNamedBinding,
      });
    } else {
      if (prev.isTypeOnly && !isTypeOnly) {
        prev.isTypeOnly = false;
      }
      if (hasNonNamedBinding) {
        prev.hasNonNamedBinding = true;
      }
      if (namedImports) {
        for (const n of namedImports) prev.namedImports.add(n);
      }
    }
  };

  const sf = ts.createSourceFile(
    filePath,
    source,
    ts.ScriptTarget.Latest,
    false,
    getScriptKindForPath(filePath),
  );

  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
      const specifier = stmt.moduleSpecifier.text;
      const clause = stmt.importClause;
      if (!clause) {
        // Side-effect import: `import './polyfill';`
        record(specifier, false, undefined, true);
        continue;
      }
      if (clause.isTypeOnly) {
        record(specifier, true);
        continue;
      }
      if (!clause.name && clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
        const elems = clause.namedBindings.elements;
        // `import {} from './x'` has 0 elements -> keep as runtime side-effect import
        if (elems.length === 0) {
          record(specifier, false, undefined, true);
          continue;
        }
        const runtimeElems = elems.filter((el) => !el.isTypeOnly);
        if (runtimeElems.length === 0) {
          record(specifier, true);
          continue;
        }
        const exportedNames = runtimeElems.map((el) => (el.propertyName ?? el.name).text);
        record(specifier, false, exportedNames, false);
        continue;
      }
      record(specifier, false, undefined, true);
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
        const runtimeElems = elems.filter((el) => !el.isTypeOnly);
        if (elems.length > 0 && runtimeElems.length === 0) {
          record(specifier, true);
          continue;
        }
        const exportedNames = runtimeElems.map((el) => (el.propertyName ?? el.name).text);
        record(specifier, false, exportedNames, elems.length === 0);
        continue;
      }
      record(specifier, false, undefined, true);
    }
  }

  for (const [specifier, info] of seen.entries()) {
    results.push({
      specifier,
      isTypeOnly: info.isTypeOnly,
      ...(info.namedImports.size > 0 ? { namedImports: Array.from(info.namedImports) } : {}),
      ...(info.hasNonNamedBinding ? { hasNonNamedBinding: true } : {}),
    });
  }
  return results;
}

interface UnitExportKinds {
  typeOnlyExports: Set<string>;
  valueExports: Set<string>;
}

/**
 * Classifies exported symbols in each PR unit as type-only (`interface`, `type` alias) vs
 * runtime values (`class`, `function`, `const`/`let`/`var`, `enum`, `namespace`) so implicit
 * type-only imports (`import { SomeInterface } from './b'` without the `type` keyword) are
 * ignored in Tarjan SCC runtime cycle detection!
 */
function buildUnitExportKindsMap(
  selectedSignals: UnitSignals[],
  nodeIdByUnitId: Map<string, string>,
): Map<string, UnitExportKinds> {
  const byNodeId = new Map<string, UnitExportKinds>();

  const hasExportMod = (node: ts.Node): boolean =>
    ts.canHaveModifiers(node) &&
    Boolean(ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
  const hasDefaultMod = (node: ts.Node): boolean =>
    ts.canHaveModifiers(node) &&
    Boolean(ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword));

  for (const sig of selectedSignals) {
    const nodeId = nodeIdByUnitId.get(sig.unit.id);
    if (!nodeId) continue;

    const typeOnlyExports = new Set<string>();
    const valueExports = new Set<string>();

    for (const file of sig.unit.files) {
      if (file.status === 'deleted' || file.isBinary) continue;
      const norm = normalizePath(file.path);
      if (!TS_FILE_EXT_RE.test(norm) || TEST_FILE_RE.test(norm)) continue;
      const source = file.newContent;
      if (!source) continue;

      try {
        const sf = ts.createSourceFile(
          norm,
          source,
          ts.ScriptTarget.Latest,
          false,
          getScriptKindForPath(norm),
        );
        const localTypes = new Set<string>();
        const localValues = new Set<string>();

        for (const stmt of sf.statements) {
          const exported = hasExportMod(stmt);
          if (exported && hasDefaultMod(stmt)) {
            valueExports.add('default');
          }
          if (ts.isExportAssignment(stmt)) {
            valueExports.add('default');
            continue;
          }
          if (ts.isInterfaceDeclaration(stmt)) {
            localTypes.add(stmt.name.text);
            if (exported) typeOnlyExports.add(stmt.name.text);
          } else if (ts.isTypeAliasDeclaration(stmt)) {
            localTypes.add(stmt.name.text);
            if (exported) typeOnlyExports.add(stmt.name.text);
          } else if (
            (ts.isClassDeclaration(stmt) ||
              ts.isFunctionDeclaration(stmt) ||
              ts.isEnumDeclaration(stmt)) &&
            stmt.name
          ) {
            localValues.add(stmt.name.text);
            if (exported) valueExports.add(stmt.name.text);
          } else if (ts.isVariableStatement(stmt)) {
            for (const decl of stmt.declarationList.declarations) {
              if (ts.isIdentifier(decl.name)) {
                localValues.add(decl.name.text);
                if (exported) valueExports.add(decl.name.text);
              }
            }
          } else if (ts.isModuleDeclaration(stmt) && ts.isIdentifier(stmt.name)) {
            localValues.add(stmt.name.text);
            if (exported) valueExports.add(stmt.name.text);
          }
        }

        // Also handle `export { Foo, Bar }` statements
        for (const stmt of sf.statements) {
          if (ts.isExportDeclaration(stmt) && !stmt.moduleSpecifier && stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
            for (const el of stmt.exportClause.elements) {
              const localName = (el.propertyName ?? el.name).text;
              const exportedName = el.name.text;
              if (stmt.isTypeOnly || el.isTypeOnly) {
                typeOnlyExports.add(exportedName);
              } else if (localValues.has(localName)) {
                valueExports.add(exportedName);
              } else if (localTypes.has(localName)) {
                typeOnlyExports.add(exportedName);
              } else {
                valueExports.add(exportedName);
              }
            }
          }
        }
      } catch {
        // skip unparseable snippets
      }
    }

    // If a symbol has declaration merging (both interface + value), value wins!
    for (const val of valueExports) {
      typeOnlyExports.delete(val);
    }

    byNodeId.set(nodeId, { typeOnlyExports, valueExports });
  }

  return byNodeId;
}

function isImplicitTypeOnlyImport(
  imp: ExtractedImport,
  targetNodeId: string,
  unitExportKinds: Map<string, UnitExportKinds>,
): boolean {
  if (imp.isTypeOnly) return true;
  if (imp.hasNonNamedBinding || !imp.namedImports || imp.namedImports.length === 0) {
    return false;
  }
  const targetExports = unitExportKinds.get(targetNodeId);
  if (!targetExports || targetExports.typeOnlyExports.size === 0) {
    return false;
  }
  return imp.namedImports.every(
    (sym) => targetExports.typeOnlyExports.has(sym) && !targetExports.valueExports.has(sym),
  );
}

function extractImportsFromFileDiff(file: ParsedFileDiff): ExtractedImport[] {
  if (file.status === 'deleted' || file.isBinary) return [];
  const norm = normalizePath(file.path);
  if (!TS_FILE_EXT_RE.test(norm) || TEST_FILE_RE.test(norm)) return [];

  // CRITICAL (K5-P2-03): When full in-memory newContent is available, parse ONLY newContent!
  // Never merge isolated diff hunk blocks on top of full newContent — otherwise an `import` line
  // inside a multi-line template literal or block comment (whose opener is outside the hunk)
  // gets parsed as a real top-level ImportDeclaration!
  if (file.newContent && file.newContent.trim().length > 0) {
    return extractImportsFromSource(file.newContent, norm);
  }

  // Fallback when newContent was stripped/unavailable: scan visible diff hunk lines
  // while skipping obvious template/comment continuation lines.
  const hunkBlocks: string[] = [];
  for (const hunk of file.hunks) {
    const visibleLines = hunk.lines
      .filter((line) => line.type === 'add' || line.type === 'context')
      .map((line) => line.content);
    if (visibleLines.length === 0) continue;
    const joined = visibleLines.join('\n');
    // Skip hunk fragments with unbalanced backticks (interior of multi-line template literal)
    let backtickCount = 0;
    for (let i = 0; i < joined.length; i++) {
      if (joined[i] === '\\') {
        i++;
        continue;
      }
      if (joined[i] === '`') backtickCount++;
    }
    if (backtickCount % 2 === 1) continue;
    hunkBlocks.push(joined);
  }
  if (hunkBlocks.length === 0) return [];
  return extractImportsFromSource(hunkBlocks.join('\n\n'), norm);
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
  tsconfig?: TsconfigResolver,
): string | null {
  const cleanedRaw = rawTarget
    .trim()
    .replace(/^['"`]+|['"`.,;:)]+$/g, '')
    .replace(/\\/g, '/');
  if (!cleanedRaw) return null;

  // Relative import resolution (including bare `.` and `..`):
  // CRITICAL (K5-03 / K5-P2-02): A relative import points to an exact file path relative to `fromFilePath`.
  // If that exact target is outside the PR / omitted, NEVER fall through to `byBasenameNoExt`
  // (would fabricate false import & circular edges like `alpha/./utils` -> `beta/utils.ts`!).
  const isRelative =
    cleanedRaw === '.' ||
    cleanedRaw === '..' ||
    cleanedRaw.startsWith('./') ||
    cleanedRaw.startsWith('../');
  if (isRelative) {
    if (!fromFilePath) return null;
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
    return null;
  }

  // 1. Resolve via actual repo `tsconfig.json` / `tsconfig.base.json` `paths` & `baseUrl` first (K5-08)
  if (tsconfig) {
    for (const cand of tsconfig.resolveCandidates(cleanedRaw)) {
      const lower = cand.toLowerCase();
      const noExt = stripCodeExtension(lower);
      const hit =
        index.byExactPath.get(lower) ??
        index.byNoExtPath.get(noExt) ??
        index.byIndexDir.get(noExt);
      if (hit && hit !== excludeNodeId) return hit;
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
    // Only use basenameNoExt fallback when the specifier clearly looks aliased/local-root/code-file-like
    // (NEVER for relative `./`/`../` imports, which already returned above, and never for bare npm packages).
    const isLocalAlias = LOCAL_ALIAS_PREFIX_RE.test(cleanedRaw);
    const isLocalRootPath = LOCAL_ROOT_PREFIX_RE.test(norm);
    const hasCodeFileExt = CODE_EXT_RE.test(base);
    const looksResolvable = isLocalAlias || isLocalRootPath || hasCodeFileExt;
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

    lines.push(`  subgraph ${LANE_SUBGRAPH_IDS[lane]}["${sanitizeMermaidLabel(LANE_LABELS[lane])}"]`);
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

function inferGraphLane(unit: AngularUnit, filePath: string): ReadingChapterId {
  const normalLane = unit.readingChapter ?? classifyReadingChapter(unit);
  if (!/\.java$/i.test(filePath) || isNoiseUnit(unit)) return normalLane;
  if (isJavaTestPath(filePath)) return 'config-tests';
  if (/(?:Dto|Entity|Model|Enum|Constants?)\.java$/i.test(filePath)) return 'contracts';
  if (/(?:Controller|Resource)\.java$/i.test(filePath)) return 'routing-auth';
  if (/\/(?:config|configuration)\//i.test(filePath) || /Config(?:uration)?\.java$/i.test(filePath)) return 'config-tests';
  return 'core-services';
}

function inferNodeStackLayer(
  unit: AngularUnit,
  primaryFilePath: string,
): ArchitectureGraphNode['stackLayer'] {
  if (/\.java$/i.test(primaryFilePath)) return 'java';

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
  const tsconfigResolver = loadTsconfigResolver(input.repoPath);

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

  const javaImports = collectJavaGraphImports(reviewableUnits);
  const javaImportEndpoints = new Set(javaImports.keys());
  for (const targets of javaImports.values()) {
    for (const target of targets) javaImportEndpoints.add(target);
  }

  // 2. Compute per-unit signals & visual importance scores
  const allUnitSignals: UnitSignals[] = reviewableUnits.map((unit) => {
    const primaryFilePath = getPrimaryFilePath(unit);
    const lane = inferGraphLane(unit, primaryFilePath);
    const unitFindings = findingsByUnitId.get(unit.id) ?? [];

    let criticalCount = 0;
    let hasCircular = circularUnitIdsFromChains.has(unit.id);
    let hasCrossFeature = false;
    let hasDrift = false;
    const compilerErrorKeys = new Set<string>();
    const compilerBaseKeys = new Set<string>();

    const callers = unit.blastRadius ?? [];
    const externalCallers = callers.filter((c) => !c.inPr);
    let externalBrokenCount = 0;
    let sampleSymbol: string | undefined;

    // Count distinct broken call sites first (supports multi-site errors in the same file/line — K5-P2-11)
    for (const caller of callers) {
      const isBroken = isCallerCompilerBroken(caller);
      const code = isBroken ? getCallerDiagnosticCode(caller) : undefined;
      const sym = getCallerSymbol(caller);
      if (isBroken) {
        const baseKey = `${normalizePath(caller.filePath).toLowerCase()}:${caller.line}:${code ?? 'BROKEN'}`;
        addDistinctCompilerSiteKey(
          compilerErrorKeys,
          compilerBaseKeys,
          baseKey,
          sym,
          caller.compilerMessage,
        );
        if (!caller.inPr) externalBrokenCount++;
      }
      if (!caller.inPr && !sampleSymbol) {
        sampleSymbol = sym;
      }
    }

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
        const baseKey = `${normalizePath(f.filePath).toLowerCase()}:${f.line}:${findingCompCode}`;
        if (!compilerBaseKeys.has(baseKey)) {
          addDistinctCompilerSiteKey(compilerErrorKeys, compilerBaseKeys, baseKey, undefined, f.message);
        }
      }
    }

    if (!hasDrift) {
      hasDrift =
        driftOutlierFiles.has(normalizePath(unit.basePath)) ||
        unit.files.some((f) => driftOutlierFiles.has(normalizePath(f.path)));
    }

    const runtimeCompilerDiags = (unit as ExtendedUnit).compilerDiagnostics ?? [];
    for (const diag of runtimeCompilerDiags) {
      const baseKey = `${normalizePath(diag.filePath ?? primaryFilePath).toLowerCase()}:${diag.line ?? 0}:${diag.code ?? 'DIAG'}`;
      if (!compilerBaseKeys.has(baseKey)) {
        addDistinctCompilerSiteKey(compilerErrorKeys, compilerBaseKeys, baseKey, undefined, diag.message);
      }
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
      (javaImportEndpoints.has(unit.id) ? 35 : 0) +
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
  // Deduplicate by canonical lowercase path so `Billing.ts` and `billing.ts` never create duplicate nodes.
  const externalMap = new Map<string, ExternalCandidate>();

  for (const sig of allUnitSignals) {
    const isSelected = selectedIds.has(sig.unit.id);
    for (const caller of sig.unit.blastRadius ?? []) {
      if (caller.inPr) continue;
      const normCallerPath = normalizePath(caller.filePath);
      if (!normCallerPath) continue;
      const canonicalExtKey = normCallerPath.toLowerCase();

      let candidate = externalMap.get(canonicalExtKey);
      if (!candidate) {
        candidate = {
          filePath: normCallerPath,
          refs: [],
          referencingUnitIds: new Set<string>(),
          selectedReferencingUnitIds: new Set<string>(),
          compilerErrorKeys: new Set<string>(),
          compilerBaseKeys: new Set<string>(),
          bestLineIsBroken: false,
        };
        externalMap.set(canonicalExtKey, candidate);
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
        const baseKey = `${caller.line}:${diagCode ?? 'BROKEN'}`;
        addDistinctCompilerSiteKey(
          candidate.compilerErrorKeys,
          candidate.compilerBaseKeys,
          baseKey,
          symbol,
          caller.compilerMessage,
        );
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

  // Also include multi-site compiler findings targeting external caller files (deduped against blastRadius sites — K5-P2-11)
  for (const finding of allFindings) {
    if (isExcludedFinding(finding)) continue;
    const compCode = extractCompilerFindingCode(finding);
    if (!compCode) continue;
    const extKey = normalizePath(finding.filePath).toLowerCase();
    const candidate = externalMap.get(extKey);
    if (!candidate) continue;
    const baseKey = `${finding.line}:${compCode}`;
    if (!candidate.compilerBaseKeys.has(baseKey)) {
      addDistinctCompilerSiteKey(
        candidate.compilerErrorKeys,
        candidate.compilerBaseKeys,
        baseKey,
        undefined,
        finding.message,
      );
      if (!candidate.bestDiagnosticCode) {
        candidate.bestDiagnosticCode = compCode;
      }
      if (finding.line > 0 && (candidate.bestLine === undefined || !candidate.bestLineIsBroken)) {
        candidate.bestLine = finding.line;
        candidate.bestLineIsBroken = true;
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
  // Exclude external candidates whose referencing PR units were ALL omitted so we never render orphan 0-edge nodes
  const selectedExternals = Array.from(externalMap.values())
    .filter((c) => c.selectedReferencingUnitIds.size > 0)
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
  const externalNodeIdByNoExt = new Map<string, string>();

  const registerExternalLookup = (extPath: string, nodeId: string): void => {
    const lower = normalizePath(extPath).toLowerCase();
    if (!lower) return;
    if (!externalNodeIdByPath.has(lower)) externalNodeIdByPath.set(lower, nodeId);
    const noExt = stripCodeExtension(lower);
    if (noExt && !externalNodeIdByNoExt.has(noExt)) externalNodeIdByNoExt.set(noExt, nodeId);
    if (noExt.endsWith('/index')) {
      const dir = noExt.slice(0, -'/index'.length);
      if (dir && !externalNodeIdByNoExt.has(dir)) externalNodeIdByNoExt.set(dir, nodeId);
    }
  };

  for (const ext of selectedExternals) {
    const id = uniqueNodeId(`ext-${makeSlug(ext.filePath, 36)}-${shortPathHash(ext.filePath.toLowerCase())}`);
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
    registerExternalLookup(ext.filePath, id);
  }

  // 6. Edge Extraction (blast-radius, circular, cross-feature, import)
  const unitIndex = buildSelectedUnitIndex(selectedSignals, nodeIdByUnitId);

  // Index ALL in-PR paths (including units omitted by MAX_PR_NODES=28) so an omitted in-PR unit
  // is NEVER pushed into `lane: 'external'` (`isExternal: true`)!
  const allInPrExactPaths = new Set<string>();
  const allInPrNoExtPaths = new Set<string>();
  const allInPrNoExtList: string[] = [];
  for (const unit of allUnits) {
    const addPrPath = (rawPath: string): void => {
      const lower = normalizePath(rawPath).toLowerCase();
      if (!lower) return;
      allInPrExactPaths.add(lower);
      const noExt = stripCodeExtension(lower);
      if (noExt && !allInPrNoExtPaths.has(noExt)) {
        allInPrNoExtPaths.add(noExt);
        allInPrNoExtList.push(noExt);
      }
      if (noExt.endsWith('/index')) {
        const dir = noExt.slice(0, -'/index'.length);
        if (dir) allInPrNoExtPaths.add(dir);
      }
    };
    addPrPath(unit.basePath);
    for (const f of unit.files) {
      addPrPath(f.path);
      if (f.oldPath) addPrPath(f.oldPath);
    }
  }

  const isInPrPath = (candidatePath: string): boolean => {
    const lower = normalizePath(candidatePath).toLowerCase();
    if (!lower) return false;
    const noExt = stripCodeExtension(lower);
    if (allInPrExactPaths.has(lower) || allInPrNoExtPaths.has(noExt)) return true;
    for (const tsCand of tsconfigResolver.resolveCandidates(candidatePath)) {
      const tsLower = tsCand.toLowerCase();
      const tsNoExt = stripCodeExtension(tsLower);
      if (allInPrExactPaths.has(tsLower) || allInPrNoExtPaths.has(tsNoExt)) return true;
    }
    // Also match path aliases like `@features/checkout/...` -> `features/checkout/...`
    const aliasStripped = noExt
      .replace(/^@(?:app|src|shared|core|features|modules|pages|env|libs?)\//, (prefix) => {
        const tag = prefix.slice(1, -1);
        if (tag === 'app' || tag === 'src') return '';
        return `${tag}/`;
      })
      .replace(/^(?:~\/|@\/)/, '');
    if (aliasStripped && aliasStripped.includes('/')) {
      const suffixSlash = `/${aliasStripped}`;
      const suffixIndex = `/${aliasStripped}/index`;
      for (const prNoExt of allInPrNoExtList) {
        if (prNoExt === aliasStripped || prNoExt.endsWith(suffixSlash) || prNoExt.endsWith(suffixIndex)) {
          return true;
        }
      }
    }
    return false;
  };

  // 6a. Blast-radius edges: selected PR unit -> selected external node (preserving multi-site compiler error counts — K5-P2-11)
  const blastEdgeMap = new Map<
    string,
    {
      source: string;
      target: string;
      targetFileLower: string;
      diagnosticCode?: string;
      symbol?: string;
      broken: boolean;
      brokenSiteKeys: Set<string>;
      brokenBaseKeys: Set<string>;
      callSiteKeys: Set<string>;
    }
  >();

  for (const sig of selectedSignals) {
    const sourceNodeId = nodeIdByUnitId.get(sig.unit.id);
    if (!sourceNodeId) continue;

    for (const caller of sig.unit.blastRadius ?? []) {
      if (caller.inPr) continue;
      const normCallerPath = normalizePath(caller.filePath);
      const targetFileLower = normCallerPath.toLowerCase();
      const targetNodeId = externalNodeIdByPath.get(targetFileLower);
      if (!targetNodeId) continue;

      const pairKey = `${sourceNodeId}->${targetNodeId}`;
      // Strictly per (unit, caller) pair — never bleed compiler diagnostic across units by file path!
      const broken = isCallerCompilerBroken(caller);
      const diagCode = broken ? getCallerDiagnosticCode(caller) ?? 'TSC' : undefined;
      const symbol = getCallerSymbol(caller);

      let entry = blastEdgeMap.get(pairKey);
      if (!entry) {
        entry = {
          source: sourceNodeId,
          target: targetNodeId,
          targetFileLower,
          diagnosticCode: diagCode,
          symbol,
          broken,
          brokenSiteKeys: new Set<string>(),
          brokenBaseKeys: new Set<string>(),
          callSiteKeys: new Set<string>(),
        };
        blastEdgeMap.set(pairKey, entry);
      } else {
        if (!entry.diagnosticCode && diagCode) entry.diagnosticCode = diagCode;
        if (!entry.symbol && symbol) entry.symbol = symbol;
        if (broken) entry.broken = true;
      }

      entry.callSiteKeys.add(`${caller.line}:${(symbol ?? '').toLowerCase()}`);
      if (broken) {
        addDistinctCompilerSiteKey(
          entry.brokenSiteKeys,
          entry.brokenBaseKeys,
          `${caller.line}:${diagCode ?? 'BROKEN'}`,
          symbol,
          caller.compilerMessage,
        );
      }
    }

    // Also include compiler findings scoped strictly to this PR unit (`sig.findings`) that hit the same external file
    for (const f of sig.findings) {
      const compCode = extractCompilerFindingCode(f);
      if (!compCode) continue;
      const fLower = normalizePath(f.filePath).toLowerCase();
      const targetNodeId = externalNodeIdByPath.get(fLower);
      if (!targetNodeId) continue;
      const pairKey = `${sourceNodeId}->${targetNodeId}`;
      const entry = blastEdgeMap.get(pairKey);
      if (!entry) continue;
      const baseKey = `${f.line}:${compCode}`;
      if (!entry.brokenBaseKeys.has(baseKey)) {
        addDistinctCompilerSiteKey(
          entry.brokenSiteKeys,
          entry.brokenBaseKeys,
          baseKey,
          undefined,
          f.message,
        );
        entry.broken = true;
        if (!entry.diagnosticCode) entry.diagnosticCode = compCode;
      }
    }
  }

  const blastRadiusEdges: ArchitectureGraphEdgeExtended[] = [];
  for (const entry of Array.from(blastEdgeMap.values()).sort(
    (a, b) => a.source.localeCompare(b.source) || a.target.localeCompare(b.target),
  )) {
    const errCount = entry.brokenSiteKeys.size;
    const callSiteCount = Math.max(entry.callSiteKeys.size, errCount);
    const label = entry.diagnosticCode
      ? errCount > 1
        ? `${entry.diagnosticCode} ×${errCount}`
        : entry.diagnosticCode
      : entry.symbol;
    blastRadiusEdges.push({
      id: `edge-blast-${entry.source}__${entry.target}`,
      source: entry.source,
      target: entry.target,
      kind: 'blast-radius',
      ...(label ? { label } : {}),
      ...(entry.diagnosticCode ? { diagnosticCode: entry.diagnosticCode } : {}),
      ...(errCount > 0 ? { compilerErrorCount: errCount } : {}),
      ...(callSiteCount > 1 ? { callSiteCount } : {}),
    });
    const srcNode = nodeById.get(entry.source);
    const dstNode = nodeById.get(entry.target);
    if (srcNode) srcNode.hasBlastRadius = true;
    if (dstNode) dstNode.hasBlastRadius = true;
  }

  // Pre-extract static imports between selected PR nodes (with tsconfig path aliases + barrel `index.ts` re-exports!).
  // Build target unit export-kind map so implicit type-only interface/type imports are ignored in Tarjan SCC!
  const unitExportKinds = buildUnitExportKindsMap(selectedSignals, nodeIdByUnitId);
  const prContentByLowerPath = new Map<string, string>();
  for (const unit of allUnits) {
    for (const f of unit.files) {
      if (f.status !== 'deleted' && !f.isBinary && f.newContent) {
        prContentByLowerPath.set(normalizePath(f.path).toLowerCase(), f.newContent);
      }
    }
  }

  const barrelCache = new Map<string, ParsedBarrelInfo | null>();
  const resolvedRoot = input.repoPath ? path.resolve(input.repoPath) : '';

  const readConcreteModuleFile = (
    rawRelPath: string,
  ): { normPath: string; source: string } | null => {
    const clean = normalizePath(rawRelPath);
    if (!clean || clean.startsWith('..')) return null;
    const trials = CODE_EXT_RE.test(clean)
      ? [clean]
      : [
          `${clean}.ts`,
          `${clean}.tsx`,
          `${clean}.mts`,
          `${clean}/index.ts`,
          `${clean}/index.tsx`,
          `${clean}/index.mts`,
          `${clean}.js`,
          `${clean}/index.js`,
        ];

    for (const trial of trials) {
      const lowerTrial = trial.toLowerCase();
      const fromPr = prContentByLowerPath.get(lowerTrial);
      if (fromPr !== undefined) {
        return { normPath: trial, source: fromPr };
      }
      if (resolvedRoot) {
        const abs = path.resolve(resolvedRoot, trial);
        if (abs.startsWith(resolvedRoot + path.sep) || abs === resolvedRoot) {
          try {
            if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
              return { normPath: trial, source: fs.readFileSync(abs, 'utf8') };
            }
          } catch {
            // ignore unreadable disk file
          }
        }
      }
    }
    return null;
  };

  const getParsedBarrel = (normPath: string, source: string): ParsedBarrelInfo => {
    const key = normPath.toLowerCase();
    const cached = barrelCache.get(key);
    if (cached) return cached;
    const parsed = parseBarrelFileExports(source, normPath);
    barrelCache.set(key, parsed);
    return parsed;
  };

  const expandSpecifierToCandidatePaths = (specifier: string, fromFilePath: string): string[] => {
    const cleaned = specifier
      .trim()
      .replace(/^['"`]+|['"`.,;:)]+$/g, '')
      .replace(/\\/g, '/');
    if (!cleaned) return [];
    const isRel =
      cleaned === '.' ||
      cleaned === '..' ||
      cleaned.startsWith('./') ||
      cleaned.startsWith('../');
    if (isRel) {
      const dir = path.posix.dirname(normalizePath(fromFilePath));
      const joined = normalizePath(path.posix.normalize(path.posix.join(dir, cleaned)));
      return joined && !joined.startsWith('..') ? [joined] : [];
    }

    const cands: string[] = [];
    const seen = new Set<string>();
    const add = (p: string): void => {
      const norm = normalizePath(p);
      if (norm && !seen.has(norm)) {
        seen.add(norm);
        cands.push(norm);
      }
    };

    for (const tsCand of tsconfigResolver.resolveCandidates(cleaned)) {
      add(tsCand);
    }

    // Fallback common Angular alias expansion when no tsconfig.json exists in mock/synthetic tests
    const aliasExpanded = cleaned
      .replace(/^@(?:app|src)\//, 'src/app/')
      .replace(/^@(shared|core|features|modules|pages|env)\//, 'src/app/$1/')
      .replace(/^(?:~\/|@\/)/, 'src/');
    if (aliasExpanded !== cleaned) {
      add(aliasExpanded);
    }
    if (LOCAL_ROOT_PREFIX_RE.test(cleaned)) {
      add(cleaned);
    }
    return cands;
  };

  const resolveImportTargetsViaBarrel = (
    imp: ExtractedImport,
    fromFilePath: string,
    excludeNodeId: string,
  ): Array<{ targetNodeId: string; isTypeOnly: boolean }> => {
    const directId = resolveCandidateToNodeId(
      imp.specifier,
      unitIndex,
      fromFilePath,
      excludeNodeId,
      tsconfigResolver,
    );
    if (directId && directId !== excludeNodeId) {
      return [
        {
          targetNodeId: directId,
          isTypeOnly: isImplicitTypeOnlyImport(imp, directId, unitExportKinds),
        },
      ];
    }

    // Resolve through intermediate barrel `index.ts` / `public-api.ts` re-exports (K5-09)
    const foundByNodeId = new Map<string, boolean>(); // nodeId -> isTypeOnly (false wins if any runtime path exists)
    const recordFound = (nodeId: string, isTypeOnly: boolean): void => {
      if (!nodeId || nodeId === excludeNodeId) return;
      const prev = foundByNodeId.get(nodeId);
      if (prev === undefined) {
        foundByNodeId.set(nodeId, isTypeOnly);
      } else if (prev && !isTypeOnly) {
        foundByNodeId.set(nodeId, false);
      }
    };

    const MAX_BARREL_DEPTH = 4;

    const traverseBarrel = (
      specifier: string,
      currentFromPath: string,
      wantedSymbols: string[] | null,
      inheritedTypeOnly: boolean,
      isWildcardHop: boolean,
      visited: Set<string>,
      depth: number,
    ): void => {
      if (depth > MAX_BARREL_DEPTH) return;
      const candidates = expandSpecifierToCandidatePaths(specifier, currentFromPath);
      for (const cand of candidates) {
        // First check if this candidate directly matches a selected PR node
        const lowerCand = cand.toLowerCase();
        const noExtCand = stripCodeExtension(lowerCand);
        const directNode =
          unitIndex.byExactPath.get(lowerCand) ??
          unitIndex.byNoExtPath.get(noExtCand) ??
          unitIndex.byIndexDir.get(noExtCand);

        if (directNode && directNode !== excludeNodeId) {
          if (wantedSymbols && wantedSymbols.length > 0) {
            const exportsInfo = unitExportKinds.get(directNode);
            const hasParsedExports = Boolean(
              exportsInfo &&
                (exportsInfo.valueExports.size > 0 || exportsInfo.typeOnlyExports.size > 0),
            );
            if (exportsInfo && hasParsedExports) {
              const matchingSyms = wantedSymbols.filter(
                (s) => exportsInfo.valueExports.has(s) || exportsInfo.typeOnlyExports.has(s),
              );
              if (matchingSyms.length > 0) {
                const allType = matchingSyms.every(
                  (s) => exportsInfo.typeOnlyExports.has(s) && !exportsInfo.valueExports.has(s),
                );
                recordFound(directNode, inheritedTypeOnly || allType);
              } else if (!isWildcardHop) {
                // Explicit named re-export (`export { Foo } from './foo'`) directly points here
                recordFound(directNode, inheritedTypeOnly);
              }
            } else if (!isWildcardHop) {
              recordFound(directNode, inheritedTypeOnly);
            }
          } else {
            recordFound(directNode, inheritedTypeOnly);
          }
          continue;
        }

        const modFile = readConcreteModuleFile(cand);
        if (!modFile) continue;
        const visitKey = `${modFile.normPath.toLowerCase()}::${wantedSymbols ? wantedSymbols.join(',') : '*'}`;
        if (visited.has(visitKey)) continue;
        visited.add(visitKey);

        const barrel = getParsedBarrel(modFile.normPath, modFile.source);
        if (barrel.namedReExports.size === 0 && barrel.wildcardReExports.length === 0) {
          continue;
        }

        if (wantedSymbols && wantedSymbols.length > 0) {
          const unresolvedSyms: string[] = [];
          for (const sym of wantedSymbols) {
            const namedHits = barrel.namedReExports.get(sym);
            if (namedHits && namedHits.length > 0) {
              for (const hit of namedHits) {
                traverseBarrel(
                  hit.specifier,
                  modFile.normPath,
                  [hit.originalName],
                  inheritedTypeOnly || hit.isTypeOnly,
                  false,
                  visited,
                  depth + 1,
                );
              }
            } else if (!barrel.localValueExports.has(sym) && !barrel.localTypeExports.has(sym)) {
              unresolvedSyms.push(sym);
            }
          }

          if (unresolvedSyms.length > 0 && barrel.wildcardReExports.length > 0) {
            for (const wc of barrel.wildcardReExports) {
              if (wc.namespaceName) {
                if (unresolvedSyms.includes(wc.namespaceName)) {
                  traverseBarrel(
                    wc.specifier,
                    modFile.normPath,
                    null,
                    inheritedTypeOnly || wc.isTypeOnly,
                    false,
                    visited,
                    depth + 1,
                  );
                }
              } else {
                traverseBarrel(
                  wc.specifier,
                  modFile.normPath,
                  unresolvedSyms,
                  inheritedTypeOnly || wc.isTypeOnly,
                  true,
                  visited,
                  depth + 1,
                );
              }
            }
          }
        } else {
          // Namespace / default / side-effect import from barrel -> follow all re-exports
          for (const entries of barrel.namedReExports.values()) {
            for (const hit of entries) {
              traverseBarrel(
                hit.specifier,
                modFile.normPath,
                [hit.originalName],
                inheritedTypeOnly || hit.isTypeOnly,
                false,
                visited,
                depth + 1,
              );
            }
          }
          for (const wc of barrel.wildcardReExports) {
            traverseBarrel(
              wc.specifier,
              modFile.normPath,
              null,
              inheritedTypeOnly || wc.isTypeOnly,
              false,
              visited,
              depth + 1,
            );
          }
        }
      }
    };

    const wanted =
      !imp.hasNonNamedBinding && imp.namedImports && imp.namedImports.length > 0
        ? imp.namedImports
        : null;
    traverseBarrel(imp.specifier, fromFilePath, wanted, imp.isTypeOnly, false, new Set<string>(), 0);

    return Array.from(foundByNodeId.entries()).map(([targetNodeId, isTypeOnly]) => ({
      targetNodeId,
      isTypeOnly,
    }));
  };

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
        const resolvedTargets = resolveImportTargetsViaBarrel(imp, fromPath, sourceNodeId);
        for (const { targetNodeId, isTypeOnly } of resolvedTargets) {
          if (!targetNodeId || targetNodeId === sourceNodeId) continue;
          allTargets.add(targetNodeId);
          if (!isTypeOnly) {
            runtimeTargets.add(targetNodeId);
          }
        }
      }
    }

    // Java imports describe source-level dependencies, independent of runtime initialization cycles.
    for (const targetUnitId of javaImports.get(sig.unit.id) ?? []) {
      const targetNodeId = nodeIdByUnitId.get(targetUnitId);
      if (targetNodeId) allTargets.add(targetNodeId);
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
        resolveCandidateToNodeId(token, unitIndex, finding.filePath, undefined, tsconfigResolver),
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

    const { specifiers, featureNames } = extractCrossFeatureTargets(finding);
    let targetNodeId: string | null = null;

    for (const spec of specifiers) {
      targetNodeId = resolveCandidateToNodeId(
        spec,
        unitIndex,
        normFindingFile,
        sourceNodeId,
        tsconfigResolver,
      );
      if (targetNodeId) break;
    }

    const srcNode = nodeById.get(sourceNodeId);
    if (srcNode) srcNode.hasCrossFeature = true;

    // Helper: lookup existing external node by exact lowercase path, tsconfig alias, extensionless path, or alias suffix
    const findExistingExternalNodeId = (candidatePath: string): string | undefined => {
      const lower = normalizePath(candidatePath).toLowerCase();
      if (!lower) return undefined;
      const noExt = stripCodeExtension(lower);
      const direct =
        externalNodeIdByPath.get(lower) ?? externalNodeIdByNoExt.get(noExt);
      if (direct) return direct;

      for (const tsCand of tsconfigResolver.resolveCandidates(candidatePath)) {
        const tsLower = tsCand.toLowerCase();
        const tsNoExt = stripCodeExtension(tsLower);
        const tsHit =
          externalNodeIdByPath.get(tsLower) ?? externalNodeIdByNoExt.get(tsNoExt);
        if (tsHit) return tsHit;
      }

      const aliasStripped = noExt
        .replace(/^@(?:app|src|shared|core|features|modules|pages|env|libs?)\//, (prefix) => {
          const tag = prefix.slice(1, -1);
          if (tag === 'app' || tag === 'src') return '';
          return `${tag}/`;
        })
        .replace(/^(?:~\/|@\/)/, '');
      if (aliasStripped && aliasStripped.includes('/')) {
        const suffixSlash = `/${aliasStripped}`;
        const suffixIndex = `/${aliasStripped}/index`;
        for (const extNode of externalNodes) {
          const extNoExt = stripCodeExtension(normalizePath(extNode.filePath).toLowerCase());
          if (
            extNoExt === aliasStripped ||
            extNoExt.endsWith(suffixSlash) ||
            extNoExt.endsWith(suffixIndex)
          ) {
            return extNode.id;
          }
        }
      }
      return undefined;
    };

    // Helper: canonicalize external path (preserve/resolve `.ts` extension via tsconfig paths so CodePeek succeeds instead of 404!)
    const canonicalizeExternalFilePath = (rawPath: string): string => {
      const norm = normalizePath(rawPath);
      if (!norm) return norm;
      if (CODE_EXT_RE.test(norm)) return norm;
      const tsCandidates = tsconfigResolver.resolveCandidates(rawPath);
      // Strip common alias prefixes into candidate repo-relative path if on disk
      const aliasExpanded = norm
        .replace(/^@(?:app|src)\//, 'src/app/')
        .replace(/^@(shared|core|features|modules|pages|env)\//, 'src/app/$1/')
        .replace(/^(?:~\/|@\/)/, 'src/');
      const basesToTry = Array.from(new Set([...tsCandidates, norm, aliasExpanded]));
      if (input.repoPath) {
        for (const base of basesToTry) {
          for (const trial of [`${base}.ts`, `${base}.tsx`, `${base}/index.ts`, `${base}.js`]) {
            try {
              const abs = path.resolve(input.repoPath, trial);
              if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
                return normalizePath(trial);
              }
            } catch {
              // ignore fs errors
            }
          }
        }
      }
      const preferredBase = tsCandidates[0] ?? aliasExpanded;
      // If it looks like a code module path (contains `/` and isn't a bare `features/<name>` fallback), append `.ts`
      const parts = norm.split('/').filter(Boolean);
      const looksLikeBareFeatureDir = parts.length === 2 && parts[0].toLowerCase() === 'features';
      if (parts.length >= 2 && !looksLikeBareFeatureDir && !path.posix.extname(preferredBase)) {
        return `${preferredBase}.ts`;
      }
      return preferredBase || norm;
    };

    // When the cross-feature import target is outside the PR diff, reuse or create a canonical external target node.
    // CRITICAL (K5-02 / K5-P2-04): NEVER push an omitted IN-PR unit into `lane: 'external'` (`isExternal: true`)!
    if (!targetNodeId) {
      let resolvedTargetPath: string | null = null;
      for (const spec of specifiers) {
        const cleanSpec = spec.trim();
        if (!cleanSpec) continue;
        if (cleanSpec.startsWith('.')) {
          const dir = path.posix.dirname(normFindingFile);
          resolvedTargetPath = normalizePath(path.posix.normalize(path.posix.join(dir, cleanSpec)));
        } else {
          resolvedTargetPath = normalizePath(cleanSpec);
        }
        if (resolvedTargetPath) break;
      }
      if (!resolvedTargetPath && featureNames.length > 0) {
        resolvedTargetPath = `features/${featureNames[0]}`;
      }

      if (resolvedTargetPath && !isInPrPath(resolvedTargetPath)) {
        const existingExtId = findExistingExternalNodeId(resolvedTargetPath);
        if (existingExtId) {
          targetNodeId = existingExtId;
        } else {
          const canonicalPath = canonicalizeExternalFilePath(resolvedTargetPath);
          const existingAfterCanon = findExistingExternalNodeId(canonicalPath);
          if (existingAfterCanon) {
            targetNodeId = existingAfterCanon;
          } else if (externalNodes.length < MAX_EXTERNAL_NODES && !isInPrPath(canonicalPath)) {
            const extId = uniqueNodeId(
              `ext-xfeat-${makeSlug(canonicalPath, 32)}-${shortPathHash(canonicalPath.toLowerCase())}`,
            );
            const extNode: ArchitectureGraphNode = {
              id: extId,
              label: path.posix.basename(canonicalPath) || canonicalPath,
              sublabel: buildShortSublabel(canonicalPath),
              lane: 'external',
              filePath: canonicalPath,
              riskTier: 'high',
              riskScore: 70,
              findingCount: 0,
              criticalCount: 0,
              fileCount: 1,
              isExternal: true,
              hasCircular: false,
              hasBlastRadius: false,
              hasCrossFeature: true,
              hasDrift: false,
              compilerErrorCount: 0,
              stackLayer: 'external',
            };
            externalNodes.push(extNode);
            nodeById.set(extId, extNode);
            registerExternalLookup(canonicalPath, extId);
            registerExternalLookup(resolvedTargetPath, extId);
            targetNodeId = extId;
          }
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
        resolveCandidateToNodeId(feNorm, unitIndex, undefined, undefined, tsconfigResolver);
      const beNodeId =
        (beUnitId ? nodeIdByUnitId.get(beUnitId) : undefined) ??
        resolveCandidateToNodeId(beNorm, unitIndex, undefined, undefined, tsconfigResolver);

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
    externalImpactCount: externalNodes.filter((n) => n.hasBlastRadius).length,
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
    schemaVersion: ARCHITECTURE_GRAPH_SCHEMA_VERSION,
    generatedAt: new Date().toISOString(),
    nodes,
    edges,
    mermaid,
    stats,
  };
}
