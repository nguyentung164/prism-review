import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import type {
  AssetKind,
  DuplicateMatch,
  Finding,
  ParsedFileDiff,
  RepoAsset,
  RepoDNA,
  ReviewRule,
} from '@prism/shared';
import { matchesRuleGlobs, stripInlineIgnoredFindings } from '../rules/loader.js';
import { isTestOrGenerated } from './code-copies.js';
import {
  extractAssetsFromSource,
  getOrParseSourceFile,
  splitIdentifierTokens,
} from './repo-dna.js';

function normalizePath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '');
}

const DOMAIN_STATUS_LITERALS = new Set([
  'pending',
  'active',
  'inactive',
  'draft',
  'done',
  'open',
  'closed',
  'created',
  'updated',
  'deleted',
]);

const GENERIC_HELPER_TOKENS = new Set([
  'get',
  'set',
  'is',
  'has',
  'to',
  'from',
  'do',
  'on',
  'by',
  'of',
  'in',
  'for',
  'with',
  'and',
  'or',
  'util',
  'helper',
  'pipe',
  'fn',
  'func',
  'handle',
  'check',
  'create',
  'build',
  'make',
  'update',
  'delete',
  'remove',
  'add',
  'list',
  'item',
  'items',
  'data',
  'value',
  'values',
  'result',
  'input',
  'output',
]);

const HTTP_CODE_CONTEXT_RE = /\b(http|status|error|err|code|codes|api|response|auth)\b/i;

const TRIVIAL_LITERALS = new Set([
  '',
  '0',
  '1',
  '-1',
  'true',
  'false',
  'null',
  'undefined',
  'active',
  'inactive',
  'pending',
  'error',
  'success',
  'failed',
  'loading',
  'idle',
  'open',
  'closed',
  'enabled',
  'disabled',
  'yes',
  'no',
  'default',
  'none',
  'all',
  'other',
  'unknown',
  'draft',
  'done',
  'created',
  'updated',
  'deleted',
  'asc',
  'desc',
  'get',
  'post',
  'put',
  'patch',
  'delete',
  'ok',
  'id',
  'name',
  'status',
  'type',
  'label',
  'value',
  'title',
  'key',
  'text',
  'code',
  'na',
  'n/a',
  'xs',
  'sm',
  'md',
  'lg',
  'xl',
  'xxl',
  '2xl',
  'foo',
  'bar',
  'baz',
  'qux',
  'test',
  'demo',
  'sample',
  'temp',
  'tmp',
  'on',
  'off',
  'up',
  'down',
  'left',
  'right',
  'top',
  'bottom',
  'start',
  'end',
  'min',
  'max',
  'a',
  'b',
  'c',
  'x',
  'y',
  'z',
]);

function isDomainSpecificLiteral(raw: string): boolean {
  const trimmed = raw.trim();
  const lower = trimmed.toLowerCase();
  if (!trimmed || TRIVIAL_LITERALS.has(lower) || DOMAIN_STATUS_LITERALS.has(lower)) {
    return false;
  }
  // Multi-word / compound tokens (snake_case, kebab-case, paths, namespaces, spaces)
  if (/[_\-/.:\s]/.test(trimmed) && trimmed.length >= 5) return true;
  // Longer non-trivial domain enum words (e.g. CANCELLED, REFUNDED, SHIPPING)
  if (!/^-?\d+(?:\.\d+)?$/.test(trimmed) && trimmed.length >= 7) return true;
  return false;
}

function isHighEntropySingleLiteral(raw: string): boolean {
  const trimmed = raw.trim();
  const lower = trimmed.toLowerCase();
  if (!trimmed || TRIVIAL_LITERALS.has(lower) || DOMAIN_STATUS_LITERALS.has(lower)) {
    return false;
  }
  // Regex literal (`/.../`), URL (`https://...`), or compound domain string >= 12 chars
  if (trimmed.startsWith('/') && /\/[a-z]*$/.test(trimmed) && trimmed.length >= 8) return true;
  if (/^https?:\/\/\S{6,}$/i.test(trimmed)) return true;
  if (trimmed.length >= 12 && /[_\-/.:]/.test(trimmed) && !/^-?\d+(?:\.\d+)?$/.test(trimmed)) {
    return true;
  }
  return false;
}

const ANTONYM_VERB_GROUPS: ReadonlyArray<[ReadonlySet<string>, ReadonlySet<string>]> = [
  [new Set(['parse', 'read', 'load', 'import', 'decode', 'deserialize', 'unpack']), new Set(['format', 'write', 'save', 'export', 'encode', 'serialize', 'pack', 'stringify'])],
  [new Set(['encrypt', 'sign', 'hash']), new Set(['decrypt', 'verify'])],
  [new Set(['compress', 'zip']), new Set(['decompress', 'unzip', 'inflate'])],
  [new Set(['create', 'add', 'insert', 'open', 'start', 'enable', 'show', 'lock', 'mount', 'subscribe', 'login', 'allow']), new Set(['delete', 'remove', 'cancel', 'close', 'stop', 'disable', 'hide', 'unlock', 'unmount', 'unsubscribe', 'logout', 'deny', 'revoke'])],
  [new Set(['push', 'enqueue', 'append']), new Set(['pop', 'dequeue', 'shift'])],
];

function hasAntonymVerbConflict(aTokens: Set<string>, bTokens: Set<string>): boolean {
  for (const [left, right] of ANTONYM_VERB_GROUPS) {
    const aLeft = Array.from(aTokens).some((t) => left.has(t));
    const aRight = Array.from(aTokens).some((t) => right.has(t));
    const bLeft = Array.from(bTokens).some((t) => left.has(t));
    const bRight = Array.from(bTokens).some((t) => right.has(t));
    if ((aLeft && !aRight && bRight && !bLeft) || (aRight && !aLeft && bLeft && !bRight)) {
      return true;
    }
  }
  return false;
}

function isNumericLiteralString(raw: string): boolean {
  return /^-?\d+(?:\.\d+)?$/.test(raw.trim());
}

function hasHttpOrStatusContext(asset: RepoAsset): boolean {
  if (HTTP_CODE_CONTEXT_RE.test(asset.name)) return true;
  return asset.tokens.some((t) => HTTP_CODE_CONTEXT_RE.test(t));
}

function calibrateDuplicateConfidence(match: DuplicateMatch): number {
  switch (match.matchType) {
    case 'same-body':
    case 'exact-name':
      return 0.95;
    case 'value-overlap':
      return Number(Math.min(0.95, Math.max(0.72, match.similarity)).toFixed(2));
    case 'structural':
      return Number(Math.min(0.88, Math.max(0.70, match.similarity)).toFixed(2));
    case 'semantic':
      return Number(Math.min(0.85, match.similarity * 0.85).toFixed(2));
  }
}

const NOISE_PREFIX_RE = /^(my|local|temp|tmp|new|custom|app|feature|comp)_?/i;

/**
 * Conventional per-feature / per-screen constant names that legitimately recur across
 * independent feature modules/modals/pages with screen-specific fields (e.g. Angular
 * `form-config.ts` exporting `FORM_CONTROL_KEY`, table `COLUMNS`, `ROUTES`, `INITIAL_STATE`).
 * Reusing the same architectural convention name in another feature is NOT a duplicate
 * constant unless the literal sets themselves are genuinely near-identical.
 */
const PER_FEATURE_CONVENTION_NAME_RE =
  /^(?:form_?control_?keys?|form_?control_?names?|form_?keys?|form_?config|form_?fields?|form_?schema|form_?defaults?|table_?columns?|displayed_?columns?|grid_?columns?|columns|column_?defs?|routes?|route_?paths?|initial_?state|initial_?values?|default_?values?|default_?filters?|default_?params?|default_?query|filter_?config|search_?config|tab_?keys?|tabs|breadcrumbs?|sort_?options?|page_?size_?options?|menu_?items?|step_?keys?|steps|validation_?messages?|error_?messages?)$/i;

function isPerFeatureConventionName(name: string): boolean {
  const compact = name.trim().replace(/[^a-zA-Z0-9_]/g, '');
  if (!compact) return false;
  return (
    PER_FEATURE_CONVENTION_NAME_RE.test(compact) ||
    PER_FEATURE_CONVENTION_NAME_RE.test(compact.replace(/_/g, ''))
  );
}

function normalizeSymbolName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, '');
}

function stripNoisePrefix(name: string): string {
  const stripped = name.replace(NOISE_PREFIX_RE, '');
  return stripped.length >= 4 ? normalizeSymbolName(stripped) : normalizeSymbolName(name);
}

function areKindsCompatible(a: AssetKind, b: AssetKind): boolean {
  if (a === b) return true;
  const constGroup = new Set<AssetKind>(['constant', 'enum']);
  const typeGroup = new Set<AssetKind>(['interface', 'type']);
  const fnGroup = new Set<AssetKind>(['helper', 'pipe']);
  if (constGroup.has(a) && constGroup.has(b)) return true;
  if (typeGroup.has(a) && typeGroup.has(b)) return true;
  if (fnGroup.has(a) && fnGroup.has(b)) return true;
  return false;
}

function trigrams(str: string): Set<string> {
  const clean = normalizeSymbolName(str);
  const set = new Set<string>();
  if (clean.length < 3) {
    if (clean) set.add(clean);
    return set;
  }
  for (let i = 0; i <= clean.length - 3; i++) {
    set.add(clean.slice(i, i + 3));
  }
  return set;
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const item of a) {
    if (b.has(item)) intersection++;
  }
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function meaningfulLiterals(values: string[], keepDomainStatusWords = false): Map<string, string> {
  const map = new Map<string, string>();
  let hasNonTrivial = false;
  const rescuedStatus: Array<[string, string]> = [];

  for (const raw of values) {
    const norm = raw.trim().toLowerCase();
    if (!norm) continue;
    if (TRIVIAL_LITERALS.has(norm)) {
      if (keepDomainStatusWords && DOMAIN_STATUS_LITERALS.has(norm)) {
        rescuedStatus.push([norm, raw]);
      }
      continue;
    }
    hasNonTrivial = true;
    map.set(norm, raw);
  }

  // Keep domain status words like `'pending'`/`'draft'` when they appear alongside at least one
  // non-trivial domain literal (e.g. `{ PENDING: 'PENDING', PAID: 'PAID' }` — S1-C4-13).
  if (keepDomainStatusWords && hasNonTrivial && rescuedStatus.length > 0) {
    for (const [norm, raw] of rescuedStatus) {
      if (!map.has(norm)) {
        map.set(norm, raw);
      }
    }
  }
  return map;
}

interface TsconfigPathMapping {
  aliasPrefix: string;
  aliasSuffix: string;
  targetPrefix: string;
  targetSuffix: string;
  isWildcard: boolean;
}

function loadTsconfigPathMappings(repoPath: string): TsconfigPathMapping[] {
  const mappings: TsconfigPathMapping[] = [];
  if (!repoPath) return mappings;
  const resolvedRoot = path.resolve(repoPath);

  const visitedConfigs = new Set<string>();
  const collectedPaths = new Map<string, { baseDir: string; targets: string[] }>();

  const readConfigChain = (configAbsPath: string, depth: number): void => {
    if (depth > 5) return;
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

    // Read base configs FIRST so child tsconfig overrides win
    const extendsList = Array.isArray(cfg.extends)
      ? cfg.extends
      : typeof cfg.extends === 'string'
        ? [cfg.extends]
        : [];
    for (const ext of extendsList) {
      if (!ext.startsWith('.')) continue;
      const extPath = ext.endsWith('.json')
        ? path.resolve(configDir, ext)
        : path.resolve(configDir, `${ext}.json`);
      readConfigChain(extPath, depth + 1);
    }

    const opts = cfg.compilerOptions;
    if (opts?.paths && typeof opts.paths === 'object') {
      const baseDir = opts.baseUrl ? path.resolve(configDir, opts.baseUrl) : configDir;
      for (const [aliasKey, targets] of Object.entries(opts.paths)) {
        if (Array.isArray(targets) && targets.length > 0) {
          collectedPaths.set(aliasKey, {
            baseDir,
            targets: targets.filter((t): t is string => typeof t === 'string'),
          });
        }
      }
    }
  };

  // Standard Angular / TS config order: tsconfig.base.json -> tsconfig.json -> tsconfig.app.json
  for (const name of ['tsconfig.base.json', 'tsconfig.json', 'tsconfig.app.json']) {
    readConfigChain(path.join(resolvedRoot, name), 0);
  }

  for (const [aliasKey, { baseDir, targets }] of collectedPaths.entries()) {
    const aliasStar = aliasKey.indexOf('*');
    for (const rawTarget of targets) {
      const targetStar = rawTarget.indexOf('*');
      const isWildcard = aliasStar !== -1 && targetStar !== -1;
      if (isWildcard) {
        const rawPrefix = rawTarget.slice(0, targetStar);
        const targetAbsPrefix = path.resolve(baseDir, rawPrefix);
        let relPrefix = path.relative(resolvedRoot, targetAbsPrefix).replace(/\\/g, '/');
        if (relPrefix.startsWith('..')) continue;
        relPrefix = relPrefix.replace(/^\.\//, '');
        if (relPrefix && !relPrefix.endsWith('/')) relPrefix += '/';
        const targetSuffix = rawTarget
          .slice(targetStar + 1)
          .replace(/\\/g, '/')
          .replace(/\.[cm]?[jt]sx?$/, '');
        mappings.push({
          aliasPrefix: aliasKey.slice(0, aliasStar),
          aliasSuffix: aliasKey.slice(aliasStar + 1),
          targetPrefix: relPrefix,
          targetSuffix,
          isWildcard: true,
        });
      } else if (aliasStar === -1 && targetStar === -1) {
        const targetAbs = path.resolve(baseDir, rawTarget);
        const relTarget = path
          .relative(resolvedRoot, targetAbs)
          .replace(/\\/g, '/')
          .replace(/^\.\//, '')
          .replace(/\.[cm]?[jt]sx?$/, '');
        if (relTarget.startsWith('..')) continue;
        mappings.push({
          aliasPrefix: aliasKey,
          aliasSuffix: '',
          targetPrefix: relTarget,
          targetSuffix: '',
          isWildcard: false,
        });
      }
    }
  }

  // Prefer more specific target prefixes first (e.g. `src/app/shared/` before `src/app/`)
  mappings.sort((a, b) => b.targetPrefix.length - a.targetPrefix.length);
  return mappings;
}

function computeImportPath(
  fromFile: string,
  targetFile: string,
  tsconfigMappings: TsconfigPathMapping[] = [],
): string {
  const normTarget = normalizePath(targetFile).replace(/\.[cm]?[jt]sx?$/, '');

  // Only emit path aliases that ACTUALLY exist in the repo's `tsconfig.json` `compilerOptions.paths`!
  for (const m of tsconfigMappings) {
    if (m.isWildcard) {
      if (
        normTarget.startsWith(m.targetPrefix) &&
        (!m.targetSuffix || normTarget.endsWith(m.targetSuffix))
      ) {
        const middle = m.targetSuffix
          ? normTarget.slice(m.targetPrefix.length, normTarget.length - m.targetSuffix.length)
          : normTarget.slice(m.targetPrefix.length);
        if (middle.length > 0) {
          return `${m.aliasPrefix}${middle}${m.aliasSuffix}`;
        }
      }
    } else if (normTarget === m.targetPrefix || `${normTarget}/index` === m.targetPrefix) {
      return m.aliasPrefix;
    }
  }

  const fromDir = path.posix.dirname(normalizePath(fromFile));
  let rel = path.posix.relative(fromDir, normTarget);
  if (!rel.startsWith('.')) rel = `./${rel}`;
  return rel;
}

const escapeRegex = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function getAddedLineSet(file: ParsedFileDiff): Set<number> {
  const set = new Set<number>();
  for (const h of file.hunks) {
    for (const l of h.lines) {
      if (l.type === 'add' && l.newLineNumber !== null) {
        set.add(l.newLineNumber);
      }
    }
  }
  return set;
}

function buildAssetEndLineMap(sf: ts.SourceFile): Map<number, number> {
  const endByStartLine = new Map<number, number>();
  const record = (node: ts.Node): void => {
    const startLn = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
    const endLn = sf.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
    const prev = endByStartLine.get(startLn) ?? startLn;
    if (endLn > prev) endByStartLine.set(startLn, endLn);
  };
  for (const stmt of sf.statements) {
    record(stmt);
    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        record(decl);
      }
    }
  }
  return endByStartLine;
}

function isAssetTouchedInDiff(
  asset: RepoAsset,
  file: ParsedFileDiff,
  addedLines: Set<number>,
  assetEndLines?: Map<number, number>,
): boolean {
  if (file.status === 'added') return true;
  const endLine = assetEndLines?.get(asset.line) ?? asset.line + 6;
  for (let ln = asset.line; ln <= endLine; ln++) {
    if (addedLines.has(ln)) return true;
  }
  return false;
}

function matchPriority(matchType: DuplicateMatch['matchType']): number {
  switch (matchType) {
    case 'same-body':
      return 5;
    case 'exact-name':
      return 4;
    case 'value-overlap':
      return 3;
    case 'structural':
      return 2;
    case 'semantic':
      return 1;
  }
}

const MIN_IDENTICAL_FIELDS = 5;

/** All field names of a model as one key; undefined when there are too few to mean anything. */
function fieldSetKey(asset: RepoAsset): string | undefined {
  if ((asset.kind !== 'interface' && asset.kind !== 'type') || !asset.signature) return undefined;
  const fields = [...new Set(asset.tokens.map((t) => t.toLowerCase()))].sort();
  return fields.length >= MIN_IDENTICAL_FIELDS ? fields.join(',') : undefined;
}

/** Share of all listed names that both lists have, ignoring case. */
function overlapOf(a: string[], b: string[]): number {
  return jaccard(new Set(a.map((v) => v.trim().toLowerCase())), new Set(b.map((v) => v.trim().toLowerCase())));
}

/** The two declarations hold the same thing, not merely something alike. */
function sayTheSame(match: DuplicateMatch, newAsset: RepoAsset): boolean {
  const { existingAsset: old, matchType } = match;
  if (matchType === 'semantic') return false;
  if (newAsset.kind === 'pipe') return true;
  if (newAsset.literalValues.length > 0 || old.literalValues.length > 0) {
    // One value under another name may be a list that names it, or a coincidence.
    if (matchType === 'value-overlap' && newAsset.literalValues.length === 1) return false;
    return overlapOf(newAsset.literalValues, old.literalValues) === 1;
  }
  if (newAsset.kind === 'interface' || newAsset.kind === 'type') {
    return overlapOf(newAsset.tokens, old.tokens) === 1 && new Set(newAsset.tokens).size >= (matchType === 'exact-name' ? 1 : MIN_IDENTICAL_FIELDS);
  }
  return matchType === 'exact-name';
}

function sameFieldSet(a: RepoAsset, b: RepoAsset): boolean {
  const key = fieldSetKey(a);
  return key !== undefined && key === fieldSetKey(b);
}

function evaluateCandidate(
  newAsset: RepoAsset,
  existing: RepoAsset,
): DuplicateMatch | null {
  if (!areKindsCompatible(newAsset.kind, existing.kind)) return null;

  // 0. Exact or normalized colliding Angular `@Pipe({ name })` selector (e.g. two pipes registering `name: 'currencyVnd'` or `'currency-vnd'`)
  if (
    newAsset.kind === 'pipe' &&
    existing.kind === 'pipe' &&
    newAsset.angularSelector &&
    existing.angularSelector
  ) {
    const newSelLower = newAsset.angularSelector.trim().toLowerCase();
    const existingSelLower = existing.angularSelector.trim().toLowerCase();
    const normNewSel = normalizeSymbolName(newAsset.angularSelector);
    const normExistingSel = normalizeSymbolName(existing.angularSelector);
    const isExactSel = newSelLower.length > 0 && newSelLower === existingSelLower;
    const isNormalizedSel = normNewSel.length >= 3 && normNewSel === normExistingSel;
    if (isExactSel || isNormalizedSel) {
      return {
        newSymbol: newAsset.name,
        newKind: newAsset.kind,
        newFilePath: newAsset.filePath,
        newLine: newAsset.line,
        matchType: 'exact-name',
        similarity: isExactSel ? 0.98 : 0.94,
        overlappingValues: [newAsset.angularSelector],
        existingAsset: existing,
      };
    }
  }

  // 1. Exact or normalized name match (prefer shared location, or exact match for constants/enums/helpers)
  const normNew = normalizeSymbolName(newAsset.name);
  const normExisting = normalizeSymbolName(existing.name);
  const strippedNew = stripNoisePrefix(newAsset.name);
  const strippedExisting = stripNoisePrefix(existing.name);

  if (
    normNew.length >= 3 &&
    (normNew === normExisting || (strippedNew === strippedExisting && existing.isSharedLocation))
  ) {
    // Guard against false HIGH `exact-name` collisions on opposite-value, weakly-overlapping,
    // trivial, or per-feature convention constants/enums (e.g. `FORM_CONTROL_KEY` per modal/screen,
    // `ENABLED = false` vs `FEATURE_ENABLED = true`, `DEFAULT_TIMEOUT_MS = 5000` vs `30000`,
    // or screen-specific `COLUMNS` / `ROUTES` / `INITIAL_STATE` configs).
    const isConstOrEnum = newAsset.kind === 'constant' || newAsset.kind === 'enum';
    const isPerFeatureConvention = isConstOrEnum && isPerFeatureConventionName(newAsset.name);
    let valueCompatible = true;
    let exactNameOverlapValues: string[] = [];

    if (isConstOrEnum && newAsset.literalValues.length > 0 && existing.literalValues.length > 0) {
      const newNormMap = new Map<string, string>();
      for (const v of newAsset.literalValues) {
        const norm = v.trim().toLowerCase();
        if (norm) newNormMap.set(norm, v);
      }
      const existingNormSet = new Set(
        existing.literalValues.map((v) => v.trim().toLowerCase()).filter(Boolean),
      );
      for (const [norm, raw] of newNormMap.entries()) {
        if (existingNormSet.has(norm)) {
          exactNameOverlapValues.push(raw);
        }
      }
      const literalOverlap = exactNameOverlapValues.length;
      const newNormSet = new Set(newNormMap.keys());
      const overlapJaccard = jaccard(newNormSet, existingNormSet);
      const newCoverage = newNormSet.size > 0 ? literalOverlap / newNormSet.size : 0;

      // Disjoint/opposite values (even for single-literal constants!) are NEVER duplicates!
      if (literalOverlap === 0) {
        valueCompatible = false;
      } else if (isPerFeatureConvention) {
        // Screen-local convention names (`FORM_CONTROL_KEY`, `COLUMNS`, `ROUTES`, ...) legitimately
        // share 1-2 generic field names (`categoryName`, `accountCode`, ...) across unrelated screens.
        // Only flag if their literal sets are genuinely near-identical.
        if (literalOverlap < 2 || overlapJaccard < 0.75) {
          valueCompatible = false;
        }
      } else if (newNormSet.size >= 2 && existingNormSet.size >= 2) {
        if (existing.isSharedLocation) {
          if (overlapJaccard < 0.35 && newCoverage < 0.5) {
            valueCompatible = false;
          }
        } else {
          // Two sibling feature-private files: require substantial value overlap before flagging
          if (literalOverlap < 2 || (overlapJaccard < 0.5 && newCoverage < 0.65)) {
            valueCompatible = false;
          }
        }
      } else if (!existing.isSharedLocation && literalOverlap === 1) {
        // Single-literal constant across two non-shared sibling features must be high-entropy
        const onlyVal = exactNameOverlapValues[0]?.trim() ?? '';
        if (!isHighEntropySingleLiteral(onlyVal)) {
          valueCompatible = false;
        }
      }
    } else if (isConstOrEnum) {
      // One or both sides have no extractable literal values:
      // Never flag per-feature convention names or sibling feature-private constants on name alone!
      if (isPerFeatureConvention || !existing.isSharedLocation) {
        valueCompatible = false;
      }
    }

    // Never flag trivial single-literal constants (`0`, `1`, `""`, `true`, `false`, `'id'`, `'name'`, `'status'`,
    // `'active'`, `'inactive'`, `'pending'`, `'default'`, etc.) or all-trivial unexported/non-shared local objects!
    if (valueCompatible && isConstOrEnum && newAsset.literalValues.length > 0) {
      const allNewTrivial = newAsset.literalValues.every((v) =>
        TRIVIAL_LITERALS.has(v.trim().toLowerCase()),
      );
      if (
        allNewTrivial &&
        (newAsset.literalValues.length === 1 || !existing.isSharedLocation || !newAsset.exported)
      ) {
        valueCompatible = false;
      }
    }

    // Never flag an unexported local variable against a non-shared feature file unless they share actual values
    if (!newAsset.exported && !existing.isSharedLocation && (!isConstOrEnum || newAsset.literalValues.length === 0)) {
      valueCompatible = false;
    }

    // Two models that only share a name (`Template`, `Status`) describe different things.
    const areModels = (newAsset.kind === 'interface' || newAsset.kind === 'type') && existing.tokens.length > 0;
    if (areModels && newAsset.literalValues.length === 0 && overlapOf(newAsset.tokens, existing.tokens) < 0.5) {
      valueCompatible = false;
    }

    // Avoid trivial component/service collisions unless actually shared or identical
    if (
      valueCompatible &&
      (existing.isSharedLocation ||
        newAsset.kind === 'constant' ||
        newAsset.kind === 'enum' ||
        newAsset.kind === 'helper' ||
        newAsset.kind === 'pipe')
    ) {
      return {
        newSymbol: newAsset.name,
        newKind: newAsset.kind,
        newFilePath: newAsset.filePath,
        newLine: newAsset.line,
        matchType: 'exact-name',
        similarity: normNew === normExisting ? 1.0 : 0.95,
        overlappingValues: exactNameOverlapValues,
        existingAsset: existing,
      };
    }
  }

  // 2a. Single high-entropy literal duplicate (e.g. identical regex, API URL, or compound domain key under a new name)
  if (
    newAsset.literalValues.length === 1 &&
    existing.literalValues.length === 1 &&
    (newAsset.kind === 'constant' || newAsset.kind === 'type')
  ) {
    const newLit = newAsset.literalValues[0].trim();
    const existingLit = existing.literalValues[0].trim();
    if (
      newLit.toLowerCase() === existingLit.toLowerCase() &&
      isHighEntropySingleLiteral(newLit)
    ) {
      return {
        newSymbol: newAsset.name,
        newKind: newAsset.kind,
        newFilePath: newAsset.filePath,
        newLine: newAsset.line,
        matchType: 'value-overlap',
        similarity: 0.96,
        overlappingValues: [newLit],
        existingAsset: existing,
      };
    }
  }

  // 2b. Multi-value overlap for constants / enums / string-union types (catches renamed duplicates!)
  if (
    newAsset.literalValues.length >= 2 &&
    existing.literalValues.length >= 2 &&
    (newAsset.kind === 'constant' || newAsset.kind === 'enum' || newAsset.kind === 'type')
  ) {
    const isStatusContext =
      /(status|state|stage|phase|order|payment)/i.test(newAsset.name) ||
      /(status|state|stage|phase|order|payment)/i.test(existing.name);
    const newVals = meaningfulLiterals(newAsset.literalValues, isStatusContext);
    const existingVals = meaningfulLiterals(existing.literalValues, isStatusContext);
    if (newVals.size >= 2 && existingVals.size >= 2) {
      const overlap: string[] = [];
      for (const [normVal, rawVal] of newVals.entries()) {
        if (existingVals.has(normVal)) {
          overlap.push(rawVal);
        }
      }
      // Require at least one overlapping value that is NOT a generic status word (`active`, `pending`, etc.)
      const hasNonGenericOverlap = overlap.some((v) => {
        const l = v.trim().toLowerCase();
        return !TRIVIAL_LITERALS.has(l) && !DOMAIN_STATUS_LITERALS.has(l);
      });
      if (overlap.length >= 2 && hasNonGenericOverlap) {
        const unionSize = newVals.size + existingVals.size - overlap.length;
        const jaccardRatio = unionSize > 0 ? overlap.length / unionSize : 0;
        const coverageOfNew = overlap.length / newVals.size;
        const coverageOfExisting = overlap.length / existingVals.size;
        const sizeRatio =
          Math.max(newVals.size, existingVals.size) / Math.min(newVals.size, existingVals.size);

        // Guard (S1-C4-15): numeric-only arrays/objects (e.g. [10, 20, 50, 100] or [300, 400])
        // must NOT match unrelated numeric constants unless they share HTTP/status context or key overlap!
        const allNumericOverlap = overlap.every((v) => isNumericLiteralString(v));
        const sharedKeyTokens = newAsset.tokens.filter((t) =>
          existing.tokens.some((et) => et.toLowerCase() === t.toLowerCase()),
        );
        const numericContextOk =
          !allNumericOverlap ||
          (hasHttpOrStatusContext(newAsset) && hasHttpOrStatusContext(existing)) ||
          sharedKeyTokens.length >= 2;

        // Guard (S2-C4-NEW-06 & K3-P1-19/K3-P2-19): require symmetric Jaccard + coverageOfNew +
        // reasonable size ratio + at least one non-ultra-short literal (>= 4 chars) or 3-digit HTTP status code,
        // so short generic literal sets like `['sm','md','lg']`, `{ OK:'OK', ID:'ID', NA:'NA' }`, `{ A:'foo', B:'bar' }`
        // NEVER trigger false HIGH duplicates!
        const hasNonUltraShortLiteral = overlap.some((v) => v.trim().length >= 4);
        const isHttpCodeOverlap =
          allNumericOverlap &&
          hasHttpOrStatusContext(newAsset) &&
          hasHttpOrStatusContext(existing) &&
          overlap.every((v) => /^[1-5]\d{2}$/.test(v.trim()));

        // A handful of equal words is chance; equal lists are not.
        const isWholeList = jaccardRatio === 1;
        const isLargePart = overlap.length >= 4 && jaccardRatio >= 0.6;

        const hasStrongThreePlus =
          (isWholeList || isLargePart) &&
          overlap.length >= 3 &&
          numericContextOk &&
          coverageOfNew >= 0.5 &&
          jaccardRatio >= 0.45 &&
          sizeRatio <= 3.0 &&
          (hasNonUltraShortLiteral || isHttpCodeOverlap);
        const hasDomainSpecificTwo =
          (isWholeList || isLargePart || (existing.isSharedLocation && (coverageOfNew === 1 || jaccardRatio >= 0.6))) &&
          overlap.length >= 2 &&
          numericContextOk &&
          coverageOfNew >= 0.65 &&
          jaccardRatio >= 0.4 &&
          sizeRatio <= 2.5 &&
          (overlap.some((v) => isDomainSpecificLiteral(v)) ||
            (isStatusContext && overlap.length >= 2 && coverageOfNew >= 0.8 && hasNonUltraShortLiteral) ||
            isHttpCodeOverlap);

        const isPerFeaturePair =
          !existing.isSharedLocation &&
          // `routes` listing the same keys as a `reports` table uses that data, it does not repeat it.
          (isPerFeatureConventionName(newAsset.name) || isPerFeatureConventionName(existing.name));

        // A long list that is the same from end to end needs no other sign, e.g. country codes.
        const isLongTwin = isWholeList && overlap.length >= 8 && !allNumericOverlap;

        if ((isLongTwin || hasStrongThreePlus || hasDomainSpecificTwo) && (!isPerFeaturePair || jaccardRatio >= 0.75)) {
          const symmetricSim = Math.max(
            jaccardRatio,
            (coverageOfNew + coverageOfExisting) / 2,
          );
          const similarity = Number(Math.min(0.99, symmetricSim).toFixed(2));
          return {
            newSymbol: newAsset.name,
            newKind: newAsset.kind,
            newFilePath: newAsset.filePath,
            newLine: newAsset.line,
            matchType: 'value-overlap',
            similarity,
            overlappingValues: overlap,
            existingAsset: existing,
          };
        }
      }
    }
  }

  // 3. Structural field overlap for interfaces / object types (>= 70% field overlap against shared models)
  if (
    (existing.isSharedLocation || sameFieldSet(newAsset, existing)) &&
    (newAsset.kind === 'interface' || newAsset.kind === 'type') &&
    (existing.kind === 'interface' || existing.kind === 'type') &&
    newAsset.tokens.length >= 3 &&
    existing.tokens.length >= 3
  ) {
    const newFields = new Set(newAsset.tokens.map((t) => t.toLowerCase()));
    const existingFields = new Set(existing.tokens.map((t) => t.toLowerCase()));
    const sharedFields = Array.from(newFields).filter((f) => existingFields.has(f));
    const ratio = sharedFields.length / Math.max(newFields.size, existingFields.size);
    const newCoverage = sharedFields.length / newFields.size;
    if (ratio === 1 || (sharedFields.length >= 5 && ratio >= 0.7)) {
      return {
        newSymbol: newAsset.name,
        newKind: newAsset.kind,
        newFilePath: newAsset.filePath,
        newLine: newAsset.line,
        matchType: 'structural',
        similarity: Number(Math.max(ratio, newCoverage).toFixed(2)),
        overlappingValues: sharedFields,
        existingAsset: existing,
      };
    }
  }

  // 4. Semantic token / trigram similarity (>= 0.65) against shared helpers and pipes
  if (
    existing.isSharedLocation &&
    !newAsset.isSharedLocation &&
    // Constants are compared by value above; a similar name adds nothing to that.
    (newAsset.kind === 'helper' || newAsset.kind === 'pipe')
  ) {
    const newNameTokens = new Set(splitIdentifierTokens(newAsset.name));
    const existingNameTokens = new Set(splitIdentifierTokens(existing.name));
    // Never flag antonym/inverse sibling helpers (`parseOrderDate` vs `formatOrderDate`, `encode` vs `decode`, `create` vs `cancel`)
    if (
      (newAsset.kind === 'helper' || newAsset.kind === 'pipe') &&
      hasAntonymVerbConflict(newNameTokens, existingNameTokens)
    ) {
      return null;
    }
    const nameTokenSim = jaccard(newNameTokens, existingNameTokens);
    const sharedNameTokens = Array.from(newNameTokens).filter((t) => existingNameTokens.has(t));
    // Dice coefficient on helper/pipe names catches `formatVndPrice` vs `formatCurrencyVnd` (S1-C4-13)
    const nameDiceSim =
      newNameTokens.size > 0 && existingNameTokens.size > 0
        ? (2 * sharedNameTokens.length) / (newNameTokens.size + existingNameTokens.size)
        : 0;
    const hasSpecificHelperToken = sharedNameTokens.some((t) => !GENERIC_HELPER_TOKENS.has(t));

    const allNewTokens = new Set(newAsset.tokens.map((t) => t.toLowerCase()));
    const allExistingTokens = new Set(existing.tokens.map((t) => t.toLowerCase()));
    const fullTokenSim = jaccard(allNewTokens, allExistingTokens);

    const trigramSim = jaccard(trigrams(newAsset.name), trigrams(existing.name));
    const helperTokenBoost = sharedNameTokens.length >= 2 && hasSpecificHelperToken ? nameDiceSim : 0;
    const bestSim = Math.max(nameTokenSim, fullTokenSim, trigramSim, helperTokenBoost);

    const sharedTokens = Array.from(allNewTokens).filter((t) => allExistingTokens.has(t));
    if (bestSim >= 0.65 && (sharedTokens.length >= 2 || trigramSim >= 0.7)) {
      return {
        newSymbol: newAsset.name,
        newKind: newAsset.kind,
        newFilePath: newAsset.filePath,
        newLine: newAsset.line,
        matchType: 'semantic',
        similarity: Number(bestSim.toFixed(2)),
        overlappingValues: sharedTokens,
        existingAsset: existing,
      };
    }
  }

  return null;
}

function buildDuplicateFinding(
  match: DuplicateMatch,
  runId: string,
  unitId: string,
  contentLines: string[],
  tsconfigMappings: TsconfigPathMapping[],
  rule?: ReviewRule,
  recommendedSharedDir?: string,
  isSame = true,
): Finding {
  const isConstOrEnum = match.newKind === 'constant' || match.newKind === 'enum';
  const ruleId = isConstOrEnum ? 'dna-duplicate-constant' : 'dna-duplicate-helper';
  const ruleName =
    rule?.name ??
    (isConstOrEnum
      ? 'Trùng file/biến Constant đã có trong repo chung'
      : 'Tự viết lại Helper / Pipe / Model đã có sẵn');

  const importPath = computeImportPath(
    match.newFilePath,
    match.existingAsset.filePath,
    tsconfigMappings,
  );
  const pct = Math.round(match.similarity * 100);

  let reasonVi: string;
  switch (match.matchType) {
    case 'same-body':
      reasonVi = `Nội dung giống hệt \`${match.existingAsset.name}\` tại \`${match.existingAsset.filePath}:${match.existingAsset.line}\`.`;
      break;
    case 'exact-name':
      reasonVi =
        match.newKind === 'pipe' && match.overlappingValues.length > 0
          ? `Trùng tên Angular Pipe \`@Pipe({ name: '${match.overlappingValues[0]}' })\` với \`${match.existingAsset.name}\` đã có tại \`${match.existingAsset.filePath}:${match.existingAsset.line}\`.`
          : `Trùng tên trực tiếp với \`${match.existingAsset.name}\` đã có tại \`${match.existingAsset.filePath}:${match.existingAsset.line}\`.`;
      break;
    case 'value-overlap':
      reasonVi = `Trùng ${pct}% giá trị literal (${match.overlappingValues.slice(0, 6).map((v) => `'${v}'`).join(', ')}) với \`${match.existingAsset.name}\` tại \`${match.existingAsset.filePath}:${match.existingAsset.line}\` (dù đã đổi tên).`;
      break;
    case 'structural':
      reasonVi = `Trùng ${pct}% cấu trúc trường (${match.overlappingValues.slice(0, 6).join(', ')}) với \`${match.existingAsset.name}\` tại \`${match.existingAsset.filePath}:${match.existingAsset.line}\`.`;
      break;
    case 'semantic':
      reasonVi = `Tên gần giống (${match.overlappingValues.slice(0, 5).join(', ')}) với \`${match.existingAsset.name}\` tại \`${match.existingAsset.filePath}:${match.existingAsset.line}\`.`;
      break;
  }

  const snippet = contentLines[match.newLine - 1]?.trim();

  const sharedHint = recommendedSharedDir ? `\`${recommendedSharedDir}/\`` : '`shared/` hoặc `core/`';
  const suggestion = match.existingAsset.isSharedLocation
    ? `Xóa khai báo \`${match.newSymbol}\` và import lại từ repo chung:\n\`\`\`ts\nimport { ${match.existingAsset.name} } from '${importPath}';\n\`\`\``
    : `\`${match.existingAsset.filePath}\` nằm trong thư mục feature riêng (không thuộc \`shared/\` / \`core/\`) — **không nên import chéo trực tiếp giữa 2 feature**. Nếu muốn tái sử dụng, hãy tách \`${match.existingAsset.name}\` lên ${sharedHint} để cả 2 nơi cùng import; nếu phạm vi chỉ dùng nội bộ, giữ tách biệt cũng hợp lý.`;

  const baseSeverity = rule?.severity ?? (isConstOrEnum ? 'high' : 'medium');
  // Cross-feature duplicate against a private feature file is architectural refactoring, not a High-severity shared-asset violation
  const effectiveSeverity =
    !match.existingAsset.isSharedLocation && (baseSeverity === 'critical' || baseSeverity === 'high')
      ? 'medium'
      : baseSeverity;

  // Names that sound alike are a reason to look, not proof that two functions do the same.
  const isGuess = match.matchType === 'semantic';
  // Two features can own equal code on purpose; only a shared one is there to be reused.
  const isChoice = !match.existingAsset.isSharedLocation || !isSame;

  return {
    id: `dup-${runId}-${match.newFilePath}-${match.newLine}-${match.newSymbol}`,
    runId,
    unitId,
    filePath: match.newFilePath,
    line: match.newLine,
    side: 'RIGHT',
    category: 'duplicate',
    severity: isGuess && effectiveSeverity !== 'low' ? 'medium' : effectiveSeverity,
    ...(isGuess || isChoice ? { advisory: true } : {}),
    source: 'repo-dna',
    ruleId,
    ruleName,
    title: `${isGuess ? 'Có thể trùng' : 'Trùng lặp'} ${match.newKind} \`${match.newSymbol}\` với \`${match.existingAsset.name}\``,
    message: match.existingAsset.isSharedLocation
      ? `${reasonVi} ${isGuess ? 'Hãy xem hai hàm có làm cùng một việc không trước khi gộp.' : 'Hãy tái sử dụng code có sẵn thay vì khai báo trùng lặp.'}`
      : `${reasonVi} Lưu ý: bản hiện có nằm trong feature riêng — cân nhắc đưa lên thư mục dùng chung thay vì import chéo giữa các feature.`,
    suggestion,
    codeSnippet: snippet,
    duplicateMatch: match,
    decision: 'pending',
    verified: true,
    confidence: calibrateDuplicateConfidence(match),
    ...(rule?.mode === 'shadow' ? { shadow: true } : {}),
  };
}

interface DnaAssetIndexes {
  byNormName: Map<string, number[]>;
  byStrippedName: Map<string, number[]>;
  byLiteralValue: Map<string, number[]>;
  byPipeSelector: Map<string, number[]>;
  byToken: Map<string, number[]>;
  byTrigram: Map<string, number[]>;
  /** Models with exactly these fields, wherever they live. */
  byFieldSet: Map<string, number[]>;
}

function addToIndex(map: Map<string, number[]>, key: string, idx: number): void {
  if (!key) return;
  let list = map.get(key);
  if (!list) {
    list = [];
    map.set(key, list);
  }
  if (list[list.length - 1] !== idx) {
    list.push(idx);
  }
}

function buildDnaAssetIndexes(dnaAssets: RepoAsset[]): DnaAssetIndexes {
  const byNormName = new Map<string, number[]>();
  const byStrippedName = new Map<string, number[]>();
  const byLiteralValue = new Map<string, number[]>();
  const byPipeSelector = new Map<string, number[]>();
  const byToken = new Map<string, number[]>();
  const byTrigram = new Map<string, number[]>();
  const byFieldSet = new Map<string, number[]>();

  for (let i = 0; i < dnaAssets.length; i++) {
    const asset = dnaAssets[i];
    const norm = normalizeSymbolName(asset.name);
    if (norm.length >= 3) {
      addToIndex(byNormName, norm, i);
    }

    if (asset.isSharedLocation) {
      const stripped = stripNoisePrefix(asset.name);
      if (stripped.length >= 3) {
        addToIndex(byStrippedName, stripped, i);
      }
    }

    const fieldSet = fieldSetKey(asset);
    if (fieldSet) addToIndex(byFieldSet, fieldSet, i);

    if (asset.kind === 'pipe' && asset.angularSelector) {
      const selLower = asset.angularSelector.trim().toLowerCase();
      addToIndex(byPipeSelector, selLower, i);
      const normSel = normalizeSymbolName(asset.angularSelector);
      if (normSel.length >= 3 && normSel !== selLower) {
        addToIndex(byPipeSelector, normSel, i);
      }
    }

    if (
      asset.literalValues.length >= 2 &&
      (asset.kind === 'constant' || asset.kind === 'enum' || asset.kind === 'type')
    ) {
      for (const normVal of meaningfulLiterals(asset.literalValues, true).keys()) {
        addToIndex(byLiteralValue, normVal, i);
      }
    } else if (
      asset.literalValues.length === 1 &&
      (asset.kind === 'constant' || asset.kind === 'type') &&
      isHighEntropySingleLiteral(asset.literalValues[0])
    ) {
      addToIndex(byLiteralValue, asset.literalValues[0].trim().toLowerCase(), i);
    }

    if (asset.isSharedLocation) {
      for (const tok of asset.tokens) {
        addToIndex(byToken, tok.toLowerCase(), i);
      }
      for (const tok of splitIdentifierTokens(asset.name)) {
        addToIndex(byToken, tok.toLowerCase(), i);
      }
      if (
        asset.kind === 'helper' ||
        asset.kind === 'pipe' ||
        asset.kind === 'constant' ||
        asset.kind === 'enum'
      ) {
        for (const tri of trigrams(asset.name)) {
          addToIndex(byTrigram, tri, i);
        }
      }
    }
  }

  return { byNormName, byStrippedName, byLiteralValue, byPipeSelector, byToken, byTrigram, byFieldSet };
}

function collectCandidateIndices(
  newAsset: RepoAsset,
  indexes: DnaAssetIndexes,
): number[] {
  const candidates = new Set<number>();
  const addList = (list?: number[]) => {
    if (!list) return;
    for (const idx of list) candidates.add(idx);
  };

  const fieldSet = fieldSetKey(newAsset);
  if (fieldSet) addList(indexes.byFieldSet.get(fieldSet));

  const normNew = normalizeSymbolName(newAsset.name);
  if (normNew.length >= 3) {
    addList(indexes.byNormName.get(normNew));
    addList(indexes.byStrippedName.get(stripNoisePrefix(newAsset.name)));
  }

  if (newAsset.kind === 'pipe' && newAsset.angularSelector) {
    const selLower = newAsset.angularSelector.trim().toLowerCase();
    addList(indexes.byPipeSelector.get(selLower));
    const normSel = normalizeSymbolName(newAsset.angularSelector);
    if (normSel.length >= 3 && normSel !== selLower) {
      addList(indexes.byPipeSelector.get(normSel));
    }
  }

  if (
    newAsset.literalValues.length >= 2 &&
    (newAsset.kind === 'constant' || newAsset.kind === 'enum' || newAsset.kind === 'type')
  ) {
    for (const normVal of meaningfulLiterals(newAsset.literalValues, true).keys()) {
      addList(indexes.byLiteralValue.get(normVal));
    }
  } else if (
    newAsset.literalValues.length === 1 &&
    (newAsset.kind === 'constant' || newAsset.kind === 'type') &&
    isHighEntropySingleLiteral(newAsset.literalValues[0])
  ) {
    addList(indexes.byLiteralValue.get(newAsset.literalValues[0].trim().toLowerCase()));
  }

  if (
    newAsset.kind === 'interface' ||
    newAsset.kind === 'type' ||
    newAsset.kind === 'helper' ||
    newAsset.kind === 'pipe' ||
    newAsset.kind === 'constant' ||
    newAsset.kind === 'enum'
  ) {
    for (const tok of newAsset.tokens) {
      addList(indexes.byToken.get(tok.toLowerCase()));
    }
    for (const tok of splitIdentifierTokens(newAsset.name)) {
      addList(indexes.byToken.get(tok.toLowerCase()));
    }
  }

  if (
    newAsset.kind === 'helper' ||
    newAsset.kind === 'pipe' ||
    newAsset.kind === 'constant' ||
    newAsset.kind === 'enum'
  ) {
    for (const tri of trigrams(newAsset.name)) {
      addList(indexes.byTrigram.get(tri));
    }
  }

  if (candidates.size <= 1) {
    return Array.from(candidates);
  }
  return Array.from(candidates).sort((a, b) => a - b);
}

export function detectDuplicateAssets(
  files: ParsedFileDiff[],
  dna: RepoDNA,
  runId: string,
  unitByFile: Map<string, string>,
  sourceFileCache?: Map<string, ts.SourceFile>,
  rules?: ReviewRule[],
): { matches: DuplicateMatch[]; findings: Finding[] } {
  const matches: DuplicateMatch[] = [];
  const findings: Finding[] = [];
  const ruleById = new Map<string, ReviewRule>((rules ?? []).map((r) => [r.id, r]));
  // A name that several features each declare for themselves is a convention, e.g. one
  // `FORM_CONTROL_KEY` per screen. Reusing another feature's copy would be the mistake.
  const privateHomes = new Map<string, Set<string>>();
  for (const a of dna.assets) {
    if (!a.isSharedLocation) privateHomes.set(a.name, (privateHomes.get(a.name) ?? new Set()).add(a.filePath));
  }
  const isRepoConvention = (name: string, match: DuplicateMatch): boolean =>
    !match.existingAsset.isSharedLocation &&
    match.existingAsset.name === name &&
    (privateHomes.get(name)?.size ?? 0) >= 3;

  const filesByPath = new Map<string, ParsedFileDiff>();
  for (const f of files) {
    filesByPath.set(f.path.replace(/\\/g, '/').replace(/^\.\//, ''), f);
  }

  // Exclude added, deleted, and renamed (both oldPath & newPath) files from RepoDNA
  // so moving/refactoring/renaming a constant NEVER self-flags as 100% duplicate (S2-C4-NEW-07).
  // Also exclude newly added symbols inside `modified` files so two modified PR files adding the
  // same new constant never cross-contaminate each other as "already in repo" (K3-P2-19).
  const excludedDnaPaths = new Set<string>();
  const newlyAddedModifiedSymbols = new Set<string>();
  const declaredNow = new Map<string, Set<string>>();
  for (const f of files) {
    const normP = normalizePath(f.path);
    if (f.status === 'added' || f.status === 'deleted' || f.status === 'renamed') {
      excludedDnaPaths.add(normP);
    }
    if (f.status === 'renamed' && f.oldPath) {
      excludedDnaPaths.add(normalizePath(f.oldPath));
    }
    if (
      f.status === 'modified' &&
      !f.isNoise &&
      !f.isBinary &&
      normP.endsWith('.ts') &&
      f.newContent
    ) {
      const addedLines = getAddedLineSet(f);
      const deletedText = f.hunks
        .flatMap((h) => h.lines)
        .filter((l) => l.type === 'del')
        .map((l) => l.content)
        .join('\n');
      const sf = getOrParseSourceFile(normP, f.newContent, sourceFileCache);
      const fileAssets = extractAssetsFromSource(normP, f.newContent, sf, {
        includeTopLevelLocals: true,
      });
      const declared = new Set<string>();
      declaredNow.set(normP, declared);
      for (const a of fileAssets) {
        declared.add(a.name);
        if (addedLines.has(a.line) && !new RegExp(`\\b${a.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(deletedText)) {
          newlyAddedModifiedSymbols.add(`${normP}::${a.name}`);
        }
      }
    }
  }
  const dnaAssets = dna.assets.filter((a) => {
    const normA = normalizePath(a.filePath);
    if (excludedDnaPaths.has(normA)) return false;
    if (newlyAddedModifiedSymbols.has(`${normA}::${a.name}`)) return false;
    // Moved out of its file by this very change.
    const left = declaredNow.get(normA);
    return !left || left.has(a.name);
  });
  if (dnaAssets.length === 0) {
    return { matches, findings };
  }

  const indexes = buildDnaAssetIndexes(dnaAssets);
  const tsconfigMappings = loadTsconfigPathMappings(dna.repoPath);

  for (const file of files) {
    if (file.status === 'deleted' || file.isNoise || file.isBinary) continue;
    const normFilePath = normalizePath(file.path);
    if (
      !normFilePath.endsWith('.ts') ||
      isTestOrGenerated(normFilePath)
    ) {
      continue;
    }
    if (!file.newContent) continue;

    const addedLines = getAddedLineSet(file);
    const sf = getOrParseSourceFile(normFilePath, file.newContent, sourceFileCache);
    const assetEndLines = buildAssetEndLineMap(sf);
    const prAssets = extractAssetsFromSource(normFilePath, file.newContent, sf, {
      includeTopLevelLocals: true,
    }).filter((a) => isAssetTouchedInDiff(a, file, addedLines, assetEndLines));
    if (prAssets.length === 0) continue;

    const contentLines = file.newContent.split('\n');
    const unitId = unitByFile.get(file.path) ?? unitByFile.get(normFilePath) ?? normFilePath;
    const removedText =
      file.status === 'added'
        ? ''
        : file.hunks.flatMap((h) => h.lines.filter((l) => l.type === 'del').map((l) => l.content)).join('\n');

    for (const newAsset of prAssets) {
      // Skip Angular components/services/directives unless exact duplicate in shared location
      if (
        newAsset.kind === 'component' ||
        newAsset.kind === 'service' ||
        newAsset.kind === 'directive'
      ) {
        continue;
      }

      const candidateIndices = collectCandidateIndices(newAsset, indexes);
      let bestMatch: DuplicateMatch | null = null;

      for (const idx of candidateIndices) {
        const existing = dnaAssets[idx];
        if (normalizePath(existing.filePath) === normFilePath) continue;
        // Skip comparing shared-to-shared unless exact same symbol name in another file
        const candidate = evaluateCandidate(newAsset, existing);
        if (!candidate) continue;

        if (!bestMatch) {
          bestMatch = candidate;
          continue;
        }

        const candShared = candidate.existingAsset.isSharedLocation ? 1 : 0;
        const bestShared = bestMatch.existingAsset.isSharedLocation ? 1 : 0;
        const candPrio = matchPriority(candidate.matchType);
        const bestPrio = matchPriority(bestMatch.matchType);

        if (
          candShared > bestShared ||
          (candShared === bestShared &&
            (candPrio > bestPrio ||
              (candPrio === bestPrio && candidate.similarity > bestMatch.similarity)))
        ) {
          bestMatch = candidate;
        }
      }

      if (bestMatch && isRepoConvention(newAsset.name, bestMatch)) continue;
      // Editing inside a declaration that was already there does not introduce its name again.
      if (
        bestMatch?.matchType === 'exact-name' &&
        file.status !== 'added' &&
        (!addedLines.has(newAsset.line) || new RegExp(`\\b${escapeRegex(newAsset.name)}\\b`).test(removedText))
      ) {
        continue;
      }

      if (bestMatch) {
        const isConstOrEnum = bestMatch.newKind === 'constant' || bestMatch.newKind === 'enum';
        const dupRuleId = isConstOrEnum ? 'dna-duplicate-constant' : 'dna-duplicate-helper';
        const dupRule = ruleById.get(dupRuleId);
        if (dupRule) {
          if (!dupRule.enabled) continue;
          if (!matchesRuleGlobs(normFilePath, dupRule.globs ?? [], dupRule.excludeGlobs)) continue;
        }
        matches.push(bestMatch);
        const recommendedSharedDir = isConstOrEnum
          ? dna.goldenPatterns.sharedConstantsDirs[0]
          : bestMatch.newKind === 'interface' || bestMatch.newKind === 'type'
            ? dna.goldenPatterns.sharedModelsDirs[0]
            : dna.goldenPatterns.sharedUtilsDirs[0];
        findings.push(
          buildDuplicateFinding(
            bestMatch,
            runId,
            unitId,
            contentLines,
            tsconfigMappings,
            dupRule,
            recommendedSharedDir,
            sayTheSame(bestMatch, newAsset),
          ),
        );
      }
    }
  }

  const keptFindings = stripInlineIgnoredFindings(findings, filesByPath);
  const keptMatches =
    keptFindings.length === findings.length
      ? matches
      : keptFindings
          .map((f) => f.duplicateMatch)
          .filter((m): m is DuplicateMatch => Boolean(m));
  return { matches: keptMatches, findings: keptFindings };
}
