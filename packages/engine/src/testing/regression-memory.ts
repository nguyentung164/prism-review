import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  AngularUnit,
  Finding,
  PrRuntimeVerificationRun,
  PrTestCase,
  PrTestCaseAssertion,
  PrTestCaseCategory,
  PrTestCaseResult,
  PrTestCaseStep,
  PrTestPlan,
  RegressionMemoryEntry,
  ReviewRun,
} from '@prism/shared';

export interface RegressionMemoryOptions {
  memoryPath?: string;
}

interface RegressionMemoryStoreFile {
  version: 1;
  updatedAt: string;
  entries: RegressionMemoryEntry[];
}

const MAX_REGRESSION_MEMORY_ENTRIES = 150;
const MAX_MATCHED_REGRESSION_CASES = 4;

const VALID_CATEGORIES = new Set<PrTestCaseCategory>([
  'route-smoke',
  'component-interaction',
  'api-contract',
  'console-health',
  'visual-check',
]);

const GENERIC_TOKENS = new Set([
  '',
  'src',
  'app',
  'root',
  'shared',
  'core',
  'common',
  'utils',
  'util',
  'helpers',
  'helper',
  'constants',
  'constant',
  'const',
  'models',
  'model',
  'types',
  'type',
  'interfaces',
  'interface',
  'enums',
  'enum',
  'config',
  'styles',
  'style',
  'assets',
  'i18n',
  'testing',
  'tests',
  'test',
  'spec',
  'features',
  'feature',
  'modules',
  'module',
  'components',
  'component',
  'services',
  'service',
  'pages',
  'page',
  'views',
  'view',
  'routes',
  'route',
  'routing',
  'guards',
  'guard',
  'pipes',
  'pipe',
  'directives',
  'directive',
  'state',
  'store',
  'lib',
  'packages',
  'package',
  'client',
  'server',
  'web',
  'ui',
  'api',
  'data',
  'index',
  'main',
  'layout',
  'form',
  'list',
  'item',
  'card',
  'panel',
  'modal',
  'dialog',
  'button',
  'input',
  'ts',
  'tsx',
  'js',
  'jsx',
  'html',
  'css',
  'scss',
  'json',
]);

// ============================================================================
// Public API
// ============================================================================

/**
 * Lists persisted Regression Memory entries, optionally filtered to a single repository,
 * sorted by `timesCaught` descending then `lastCaughtAt` descending.
 */
export function listRegressionMemory(
  repoPath?: string,
  opts?: RegressionMemoryOptions,
): RegressionMemoryEntry[] {
  const entries = readStore(resolveMemoryPath(opts));
  const filtered =
    repoPath && repoPath.trim().length > 0
      ? entries.filter(
          (entry) => normalizeRepoPath(entry.repoPath) === normalizeRepoPath(repoPath),
        )
      : entries;

  return sortEntries(filtered).map(cloneEntry);
}

/**
 * Extracts failed (or healed-with-diagnostics) test cases from a runtime verification run,
 * matches their steps & assertions from the PrTestPlan, deduplicates by
 * (repoPath, routePath, title), increments timesCaught, updates lastCaughtAt,
 * caps the store at 150 entries, and returns the upserted entries.
 */
export function recordVerificationRegressions(
  run: ReviewRun,
  plan: PrTestPlan,
  verification: PrRuntimeVerificationRun,
  opts?: RegressionMemoryOptions,
): RegressionMemoryEntry[] {
  const actionable = (verification.results ?? []).filter(
    (res) =>
      res.status === 'failed' ||
      (res.status === 'healed' && (res.diagnostics?.length ?? 0) > 0),
  );

  if (actionable.length === 0) {
    return [];
  }

  const memoryFile = resolveMemoryPath(opts);
  const existingEntries = readStore(memoryFile);
  const byDedupKey = new Map<string, RegressionMemoryEntry>();
  for (const entry of existingEntries) {
    byDedupKey.set(buildDedupKey(entry.repoPath, entry.routePath, entry.title), entry);
  }

  const casesById = new Map<string, PrTestCase>();
  const casesByRouteTitle = new Map<string, PrTestCase>();
  for (const tc of plan.testCases ?? []) {
    casesById.set(tc.id, tc);
    const rtKey = `${normalizeRoutePath(tc.routePath).toLowerCase()}|${stripRegressionPrefix(tc.title).toLowerCase()}`;
    casesByRouteTitle.set(rtKey, tc);
  }

  const normalizedRepo = normalizeRepoPath(run.repoPath || plan.repoPath || '');
  const nowIso = new Date().toISOString();
  const recordedIds = new Set<string>();
  const recorded: RegressionMemoryEntry[] = [];

  for (const result of actionable) {
    const fallbackRtKey = `${normalizeRoutePath(result.routePath || '/').toLowerCase()}|${stripRegressionPrefix(result.title || '').toLowerCase()}`;
    const matchedCase =
      casesById.get(result.testCaseId) ?? casesByRouteTitle.get(fallbackRtKey);

    const routePath = normalizeRoutePath(result.routePath || matchedCase?.routePath || '/');
    const cleanTitle =
      stripRegressionPrefix(result.title || matchedCase?.title || '') ||
      `Runtime regression on ${routePath}`;
    const category = resolveCategory(matchedCase?.category, result);
    const moduleKey = deriveModuleKey(run, matchedCase, result, routePath);
    const caughtBugSummary = buildCaughtBugSummary(result, routePath);
    const steps = extractStepsForEntry(matchedCase, result, routePath);
    const assertions = extractAssertionsForEntry(matchedCase, routePath);

    const key = buildDedupKey(normalizedRepo, routePath, cleanTitle);
    const existing = byDedupKey.get(key);

    if (existing) {
      existing.timesCaught = Math.max(1, existing.timesCaught) + 1;
      existing.lastCaughtAt = nowIso;
      existing.sourceRunId = run.id;
      if (caughtBugSummary) {
        existing.caughtBugSummary = caughtBugSummary;
      }
      if (steps.length > 0) {
        existing.steps = steps;
      }
      if (assertions.length > 0) {
        existing.assertions = assertions;
      }
      if (existing.moduleKey === 'root' && moduleKey !== 'root') {
        existing.moduleKey = moduleKey;
      }
      recordedIds.add(existing.id);
      upsertRecordedList(recorded, cloneEntry(existing));
    } else {
      const entry: RegressionMemoryEntry = {
        id: `reg-${shortHash(key)}`,
        repoPath: normalizedRepo,
        moduleKey,
        routePath,
        title: cleanTitle,
        category,
        caughtBugSummary,
        steps,
        assertions,
        timesCaught: 1,
        lastCaughtAt: nowIso,
        sourceRunId: run.id,
      };
      byDedupKey.set(key, entry);
      recordedIds.add(entry.id);
      upsertRecordedList(recorded, cloneEntry(entry));
    }
  }

  const allEntries = capEntries(Array.from(byDedupKey.values()), recordedIds);
  writeStore(memoryFile, allEntries);

  const retainedIds = new Set(allEntries.map((e) => e.id));
  return recorded.filter((e) => retainedIds.has(e.id));
}

/**
 * Matches persisted regression entries for `run.repoPath` whose `moduleKey` or
 * `routePath` overlaps any changed unit, file, or route in `run`, and converts
 * up to 4 highest-`timesCaught` entries into critical `PrTestCase` guards.
 */
export function matchRegressionCasesForRun(
  run: ReviewRun,
  opts?: RegressionMemoryOptions,
): PrTestCase[] {
  const repoEntries = listRegressionMemory(run.repoPath, opts);
  if (repoEntries.length === 0) {
    return [];
  }

  const changeCtx = buildRunChangeContext(run);
  if (
    changeCtx.modules.size === 0 &&
    changeCtx.routes.size === 0 &&
    changeCtx.tokens.size === 0 &&
    !changeCtx.touchesRoot
  ) {
    return [];
  }

  const matched = repoEntries.filter((entry) => doesEntryOverlapRun(entry, changeCtx));
  if (matched.length === 0) {
    return [];
  }

  const topMatched = sortEntries(matched).slice(0, MAX_MATCHED_REGRESSION_CASES);
  const defaultBaseUrl = inferDefaultBaseUrl(run);

  return topMatched.map((entry) =>
    convertEntryToTestCase(entry, run, changeCtx, defaultBaseUrl),
  );
}

/**
 * Deletes a single Regression Memory entry by ID. Returns `true` if deleted.
 */
export function deleteRegressionMemoryEntry(
  id: string,
  opts?: RegressionMemoryOptions,
): boolean {
  if (!id || !id.trim()) {
    return false;
  }

  const memoryFile = resolveMemoryPath(opts);
  const entries = readStore(memoryFile);
  const next = entries.filter((entry) => entry.id !== id);
  if (next.length === entries.length) {
    return false;
  }

  writeStore(memoryFile, next);
  return true;
}

// ============================================================================
// Persistence Helpers
// ============================================================================

function resolveMemoryPath(opts?: RegressionMemoryOptions): string {
  const custom = opts?.memoryPath?.trim();
  if (custom) {
    return path.resolve(custom);
  }
  return path.join(os.homedir(), '.prism-review', 'regression-memory.json');
}

function readStore(filePath: string): RegressionMemoryEntry[] {
  try {
    if (!fs.existsSync(filePath)) {
      return [];
    }
    const raw = fs.readFileSync(filePath, 'utf8').trim();
    if (!raw) {
      return [];
    }
    const parsed = JSON.parse(raw) as unknown;
    const rawList = Array.isArray(parsed)
      ? parsed
      : isRecord(parsed) && Array.isArray(parsed.entries)
        ? parsed.entries
        : [];

    const valid: RegressionMemoryEntry[] = [];
    for (const item of rawList) {
      const normalized = sanitizeEntry(item);
      if (normalized) {
        valid.push(normalized);
      }
    }
    return valid;
  } catch {
    return [];
  }
}

function writeStore(filePath: string, entries: RegressionMemoryEntry[]): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });

  const payload: RegressionMemoryStoreFile = {
    version: 1,
    updatedAt: new Date().toISOString(),
    entries,
  };
  const serialized = JSON.stringify(payload, null, 2);
  const tmpFile = `${filePath}.tmp.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}`;

  try {
    fs.writeFileSync(tmpFile, serialized, 'utf8');
    fs.renameSync(tmpFile, filePath);
  } catch {
    try {
      if (fs.existsSync(tmpFile)) {
        fs.unlinkSync(tmpFile);
      }
    } catch {
      // ignore temp cleanup failure
    }
    fs.writeFileSync(filePath, serialized, 'utf8');
  }
}

function sanitizeEntry(raw: unknown): RegressionMemoryEntry | null {
  if (!isRecord(raw)) return null;
  if (
    typeof raw.id !== 'string' ||
    typeof raw.repoPath !== 'string' ||
    typeof raw.routePath !== 'string' ||
    typeof raw.title !== 'string'
  ) {
    return null;
  }

  const category: PrTestCaseCategory =
    typeof raw.category === 'string' && VALID_CATEGORIES.has(raw.category as PrTestCaseCategory)
      ? (raw.category as PrTestCaseCategory)
      : 'route-smoke';

  const steps: PrTestCaseStep[] = Array.isArray(raw.steps)
    ? raw.steps.filter(isValidStep).map((s) => ({ ...s }))
    : [];
  const assertions: PrTestCaseAssertion[] = Array.isArray(raw.assertions)
    ? raw.assertions.filter(isValidAssertion).map((a) => ({ ...a }))
    : [];

  return {
    id: raw.id,
    repoPath: normalizeRepoPath(raw.repoPath),
    moduleKey:
      typeof raw.moduleKey === 'string' && raw.moduleKey.trim()
        ? raw.moduleKey.trim().toLowerCase()
        : 'root',
    routePath: normalizeRoutePath(raw.routePath),
    title: raw.title.trim(),
    category,
    caughtBugSummary:
      typeof raw.caughtBugSummary === 'string' ? raw.caughtBugSummary : '',
    steps,
    assertions,
    timesCaught:
      typeof raw.timesCaught === 'number' && Number.isFinite(raw.timesCaught) && raw.timesCaught > 0
        ? Math.floor(raw.timesCaught)
        : 1,
    lastCaughtAt:
      typeof raw.lastCaughtAt === 'string' && raw.lastCaughtAt
        ? raw.lastCaughtAt
        : new Date(0).toISOString(),
    sourceRunId: typeof raw.sourceRunId === 'string' ? raw.sourceRunId : 'unknown',
  };
}

function capEntries(
  entries: RegressionMemoryEntry[],
  priorityIds: Set<string>,
): RegressionMemoryEntry[] {
  if (entries.length <= MAX_REGRESSION_MEMORY_ENTRIES) {
    return sortEntries(entries);
  }

  const prioritized = sortEntries(entries.filter((e) => priorityIds.has(e.id)));
  if (prioritized.length >= MAX_REGRESSION_MEMORY_ENTRIES) {
    return prioritized.slice(0, MAX_REGRESSION_MEMORY_ENTRIES);
  }

  const remaining = sortEntries(entries.filter((e) => !priorityIds.has(e.id)));
  const combined = [
    ...prioritized,
    ...remaining.slice(0, MAX_REGRESSION_MEMORY_ENTRIES - prioritized.length),
  ];
  return sortEntries(combined);
}

function sortEntries(entries: RegressionMemoryEntry[]): RegressionMemoryEntry[] {
  return [...entries].sort((a, b) => {
    if (b.timesCaught !== a.timesCaught) {
      return b.timesCaught - a.timesCaught;
    }
    const timeDiff = Date.parse(b.lastCaughtAt) - Date.parse(a.lastCaughtAt);
    if (Number.isFinite(timeDiff) && timeDiff !== 0) {
      return timeDiff;
    }
    return a.id.localeCompare(b.id);
  });
}

function cloneEntry(entry: RegressionMemoryEntry): RegressionMemoryEntry {
  return {
    ...entry,
    steps: entry.steps.map((s) => ({ ...s })),
    assertions: entry.assertions.map((a) => ({ ...a })),
  };
}

function upsertRecordedList(
  list: RegressionMemoryEntry[],
  entry: RegressionMemoryEntry,
): void {
  const idx = list.findIndex((item) => item.id === entry.id);
  if (idx >= 0) {
    list[idx] = entry;
  } else {
    list.push(entry);
  }
}

// ============================================================================
// Extraction & Module Key Derivation
// ============================================================================

function deriveModuleKey(
  run: ReviewRun,
  matchedCase: PrTestCase | undefined,
  result: PrTestCaseResult,
  routePath: string,
): string {
  const matchedUnit = matchedCase?.sourceUnitId
    ? (run.units ?? []).find((u) => u.id === matchedCase.sourceUnitId)
    : undefined;

  if (matchedUnit?.featureCluster) {
    const clusterKey = normalizeModuleToken(matchedUnit.featureCluster);
    if (clusterKey) return clusterKey;
  }

  const candidatePaths = [
    matchedCase?.sourceFilePath,
    result.rootCause?.probableFilePath,
    matchedUnit?.basePath,
  ].filter((p): p is string => typeof p === 'string' && p.trim().length > 0);

  for (const filePath of candidatePaths) {
    const extracted = extractModuleFromFilePath(filePath);
    if (extracted) return extracted;
  }

  const routeSegments = extractRouteSegments(routePath);
  if (routeSegments.length > 0) {
    return routeSegments[0];
  }

  if (matchedUnit?.name) {
    const nameTokens = tokenizeIdentifier(matchedUnit.name);
    if (nameTokens.length > 0) {
      return nameTokens[0];
    }
  }

  return 'root';
}

function extractModuleFromFilePath(filePath: string): string | null {
  const normalized = filePath.replace(/\\/g, '/').replace(/^\/+/, '');
  const domainMatch = normalized.match(
    /(?:^|\/)(?:features|modules|pages|views|domains|routes|sections|areas)\/([a-zA-Z0-9_-]+)/i,
  );
  if (domainMatch) {
    const key = normalizeModuleToken(domainMatch[1]);
    if (key) return key;
  }

  const segments = normalized.split('/').filter(Boolean);
  for (let i = segments.length - 2; i >= 0; i--) {
    const candidate = normalizeModuleToken(segments[i]);
    if (candidate) return candidate;
  }

  const basename = segments[segments.length - 1] ?? '';
  const stem = basename.replace(/\.(component|service|guard|routes|routing|module|page|view|spec|test)?\.[a-z0-9]+$/i, '');
  return normalizeModuleToken(stem);
}

function buildCaughtBugSummary(result: PrTestCaseResult, routePath: string): string {
  if (result.rootCause?.summary && result.rootCause.summary.trim()) {
    return truncateText(result.rootCause.summary.trim(), 240);
  }

  const firstDiag = result.diagnostics?.[0];
  if (firstDiag) {
    const status = firstDiag.statusCode ? ` [HTTP ${firstDiag.statusCode}]` : '';
    return truncateText(`[${firstDiag.kind}]${status} ${firstDiag.message}`, 240);
  }

  const failedStep = result.steps?.find((s) => s.status === 'failed');
  if (failedStep) {
    return truncateText(
      `Step "${failedStep.label}" failed: ${failedStep.error ?? 'verification assertion failed'}`,
      240,
    );
  }

  return `Verification ${result.status} on ${routePath}`;
}

function extractStepsForEntry(
  matchedCase: PrTestCase | undefined,
  result: PrTestCaseResult,
  routePath: string,
): PrTestCaseStep[] {
  if (matchedCase && matchedCase.steps.length > 0) {
    return matchedCase.steps.map((step, index) => {
      const cloned: PrTestCaseStep = { ...step };
      const trace = result.steps?.find((s) => s.stepIndex === index);
      if (trace?.status === 'healed' && trace.healedSelector && cloned.selector) {
        cloned.selector = trace.healedSelector;
      }
      return cloned;
    });
  }

  return [
    {
      action: 'goto',
      value: routePath,
      label: `Navigate to ${routePath} to guard against previous regression`,
    },
    {
      action: 'wait',
      value: 'networkidle',
      label: 'Wait for page data and runtime hydration to settle',
    },
    {
      action: 'assert',
      label: 'Assert zero console errors, page errors, and HTTP 5xx failures',
    },
  ];
}

function extractAssertionsForEntry(
  matchedCase: PrTestCase | undefined,
  routePath: string,
): PrTestCaseAssertion[] {
  if (matchedCase && matchedCase.assertions.length > 0) {
    return matchedCase.assertions.map((a) => ({ ...a }));
  }

  return [
    {
      kind: 'url-matches',
      expected: routePath,
      description: `Route ${routePath} renders without redirecting to an error screen`,
    },
    {
      kind: 'no-console-error',
      description: 'Zero console.error logs during regression guard run',
    },
    {
      kind: 'no-page-error',
      description: 'Zero uncaught runtime page errors during regression guard run',
    },
    {
      kind: 'no-5xx',
      target: '/api/',
      expected: '< 500',
      description: 'Zero HTTP 5xx server failures during regression guard run',
    },
  ];
}

function resolveCategory(
  caseCategory: PrTestCaseCategory | undefined,
  result: PrTestCaseResult,
): PrTestCaseCategory {
  if (caseCategory && VALID_CATEGORIES.has(caseCategory)) {
    return caseCategory;
  }
  if (result.diagnostics?.some((d) => d.kind === 'network-error')) {
    return 'api-contract';
  }
  if (result.diagnostics?.some((d) => d.kind === 'selector-broken')) {
    return 'component-interaction';
  }
  if (result.diagnostics?.some((d) => d.kind === 'console-error' || d.kind === 'page-error')) {
    return 'console-health';
  }
  return 'route-smoke';
}

// ============================================================================
// Run Matching & PrTestCase Conversion
// ============================================================================

interface RunChangeContext {
  modules: Set<string>;
  tokens: Set<string>;
  routes: Set<string>;
  touchesRoot: boolean;
  unitsByToken: Map<string, AngularUnit>;
  findingsByUnit: Map<string, Finding[]>;
}

function buildRunChangeContext(run: ReviewRun): RunChangeContext {
  const modules = new Set<string>();
  const tokens = new Set<string>();
  const routes = new Set<string>();
  const unitsByToken = new Map<string, AngularUnit>();
  const findingsByUnit = new Map<string, Finding[]>();
  let touchesRoot = false;

  for (const finding of run.findings ?? []) {
    const list = findingsByUnit.get(finding.unitId) ?? [];
    list.push(finding);
    findingsByUnit.set(finding.unitId, list);
  }

  const registerToken = (raw: string, unit?: AngularUnit) => {
    for (const tok of expandModuleTokens(raw)) {
      tokens.add(tok);
      if (unit && !unitsByToken.has(tok)) {
        unitsByToken.set(tok, unit);
      }
    }
  };

  for (const unit of run.units ?? []) {
    if (unit.featureCluster) {
      const cluster = normalizeModuleToken(unit.featureCluster);
      if (cluster) {
        modules.add(cluster);
        registerToken(cluster, unit);
      }
    }

    for (const nameTok of tokenizeIdentifier(unit.name)) {
      registerToken(nameTok, unit);
    }

    const baseMod = extractModuleFromFilePath(unit.basePath);
    if (baseMod) {
      modules.add(baseMod);
      registerToken(baseMod, unit);
    }

    for (const file of unit.files ?? []) {
      const normPath = file.path.replace(/\\/g, '/');
      if (/(?:^|\/)(?:app\.routes|app-routing|app\.component|main\.|index\.|home\.)/i.test(normPath)) {
        touchesRoot = true;
      }

      const fileMod = extractModuleFromFilePath(normPath);
      if (fileMod) {
        modules.add(fileMod);
        registerToken(fileMod, unit);
      }

      for (const seg of normPath.split('/')) {
        const cleanSeg = seg.replace(/\.[a-z0-9]+$/i, '');
        for (const t of tokenizeIdentifier(cleanSeg)) {
          registerToken(t, unit);
        }
      }

      const textSources: string[] = [];
      if (typeof file.newContent === 'string' && file.newContent.length > 0) {
        textSources.push(file.newContent);
      } else {
        for (const hunk of file.hunks ?? []) {
          for (const line of hunk.lines ?? []) {
            if (line.type !== 'del') textSources.push(line.content);
          }
        }
      }
      for (const foundRoute of extractRoutesFromCodeSnippet(textSources.join('\n'))) {
        routes.add(foundRoute);
        for (const seg of extractRouteSegments(foundRoute)) {
          registerToken(seg, unit);
        }
      }
    }
  }

  for (const changedPath of run.changedFilesSincePrevRun ?? []) {
    const fileMod = extractModuleFromFilePath(changedPath);
    if (fileMod) {
      modules.add(fileMod);
      registerToken(fileMod);
    }
    for (const seg of changedPath.replace(/\\/g, '/').split('/')) {
      registerToken(seg.replace(/\.[a-z0-9]+$/i, ''));
    }
  }

  for (const finding of run.findings ?? []) {
    const fileMod = extractModuleFromFilePath(finding.filePath);
    if (fileMod) {
      modules.add(fileMod);
      registerToken(fileMod);
    }
  }

  return {
    modules,
    tokens,
    routes,
    touchesRoot,
    unitsByToken,
    findingsByUnit,
  };
}

function doesEntryOverlapRun(
  entry: RegressionMemoryEntry,
  ctx: RunChangeContext,
): boolean {
  const entryRoute = normalizeRoutePath(entry.routePath).toLowerCase();

  // 1. Direct route overlap
  if (entryRoute === '/') {
    if (ctx.touchesRoot && entry.moduleKey === 'root') {
      return true;
    }
  } else {
    for (const changedRoute of ctx.routes) {
      const normChanged = normalizeRoutePath(changedRoute).toLowerCase();
      if (
        normChanged === entryRoute ||
        normChanged.startsWith(`${entryRoute}/`) ||
        entryRoute.startsWith(`${normChanged}/`)
      ) {
        return true;
      }
    }
  }

  // 2. Module key overlap
  if (entry.moduleKey && entry.moduleKey !== 'root') {
    const entryModTokens = expandModuleTokens(entry.moduleKey);
    for (const tok of entryModTokens) {
      if (ctx.modules.has(tok) || ctx.tokens.has(tok)) {
        return true;
      }
    }
  }

  // 3. Route segment overlap with changed modules/files/units
  for (const seg of extractRouteSegments(entry.routePath)) {
    for (const tok of expandModuleTokens(seg)) {
      if (ctx.modules.has(tok) || ctx.tokens.has(tok)) {
        return true;
      }
    }
  }

  return false;
}

function convertEntryToTestCase(
  entry: RegressionMemoryEntry,
  run: ReviewRun,
  ctx: RunChangeContext,
  baseUrl: string,
): PrTestCase {
  const matchedUnit = findBestUnitForEntry(entry, ctx, run);
  const relatedFindings = matchedUnit ? ctx.findingsByUnit.get(matchedUnit.id) ?? [] : [];
  const relatedFindingIds = relatedFindings.slice(0, 6).map((f) => f.id);
  const routeUrl = normalizeRoutePath(entry.routePath);
  const cleanTitle = stripRegressionPrefix(entry.title);
  const title = `Regression guard: ${cleanTitle}`;

  const steps: PrTestCaseStep[] =
    entry.steps.length > 0
      ? entry.steps.map((s) => ({ ...s }))
      : [
          {
            action: 'goto',
            value: routeUrl,
            label: `Navigate to ${routeUrl} for regression guard`,
          },
          {
            action: 'wait',
            value: 'networkidle',
            label: 'Wait for page hydration and API responses',
          },
          {
            action: 'assert',
            label: 'Assert zero console errors, uncaught runtime exceptions, and 5xx failures',
          },
        ];

  const assertions: PrTestCaseAssertion[] =
    entry.assertions.length > 0
      ? entry.assertions.map((a) => ({ ...a }))
      : [
          {
            kind: 'no-console-error',
            description: 'Zero console.error entries',
          },
          {
            kind: 'no-page-error',
            description: 'Zero uncaught runtime errors',
          },
          {
            kind: 'no-5xx',
            target: '/api/',
            expected: '< 500',
            description: 'Zero HTTP 5xx server failures',
          },
        ];

  const sourceFilePath =
    matchedUnit?.files[0]?.path ?? `regression-memory/${entry.moduleKey || 'root'}`;

  const description = [
    `Auto-promoted from Regression Memory (caught ${entry.timesCaught}x on module "${entry.moduleKey}", route "${routeUrl}", last seen in run ${entry.sourceRunId}).`,
    entry.caughtBugSummary ? `Previous failure: ${entry.caughtBugSummary}` : '',
  ]
    .filter(Boolean)
    .join(' ');

  const playwrightCode = buildRegressionPlaywrightCode({
    title,
    baseUrl,
    routeUrl,
    steps,
    assertions,
    timesCaught: entry.timesCaught,
    caughtBugSummary: entry.caughtBugSummary,
  });

  return {
    id: `tc-regression-${shortHash(entry.id)}`,
    title,
    description,
    category: entry.category,
    priority: 'critical',
    routePath: routeUrl,
    ...(matchedUnit ? { sourceUnitId: matchedUnit.id } : {}),
    sourceFilePath,
    relatedFindingIds,
    steps,
    assertions,
    playwrightCode,
  };
}

function findBestUnitForEntry(
  entry: RegressionMemoryEntry,
  ctx: RunChangeContext,
  run: ReviewRun,
): AngularUnit | undefined {
  for (const tok of expandModuleTokens(entry.moduleKey)) {
    const unit = ctx.unitsByToken.get(tok);
    if (unit) return unit;
  }
  for (const seg of extractRouteSegments(entry.routePath)) {
    for (const tok of expandModuleTokens(seg)) {
      const unit = ctx.unitsByToken.get(tok);
      if (unit) return unit;
    }
  }
  return run.units?.[0];
}

function buildRegressionPlaywrightCode(params: {
  title: string;
  baseUrl: string;
  routeUrl: string;
  steps: PrTestCaseStep[];
  assertions: PrTestCaseAssertion[];
  timesCaught: number;
  caughtBugSummary: string;
}): string {
  const { title, baseUrl, routeUrl, steps, assertions, timesCaught, caughtBugSummary } = params;
  const lines: string[] = [
    `test('${escapeSingleQuoted(title)}', async ({ page }) => {`,
    `  // Regression Memory guard (caught ${timesCaught}x): ${sanitizeSingleLine(caughtBugSummary || title)}`,
    `  const baseUrl = process.env.PRISM_BASE_URL ?? '${escapeSingleQuoted(baseUrl)}';`,
    `  const consoleErrors: string[] = [];`,
    `  const pageErrors: string[] = [];`,
    `  const serverErrors: string[] = [];`,
    ``,
    `  page.on('console', (msg) => {`,
    `    if (msg.type() === 'error') consoleErrors.push(msg.text());`,
    `  });`,
    `  page.on('pageerror', (err) => pageErrors.push(err.message));`,
    `  page.on('response', (res) => {`,
    `    if (res.status() >= 500) serverErrors.push(\`\${res.status()} \${res.request().method()} \${res.url()}\`);`,
    `  });`,
    ``,
  ];

  const hasGoto = steps.some((s) => s.action === 'goto');
  if (!hasGoto) {
    lines.push(
      `  await page.goto(\`\${baseUrl}${escapeTemplateLiteral(routeUrl)}\`, { waitUntil: 'domcontentloaded' });`,
    );
  }

  let elemIdx = 0;
  for (const step of steps) {
    if (step.action === 'goto') {
      const target = normalizeRoutePath(step.value || routeUrl);
      lines.push(
        `  await page.goto(\`\${baseUrl}${escapeTemplateLiteral(target)}\`, { waitUntil: 'domcontentloaded' });`,
      );
    } else if (step.action === 'wait') {
      if (step.selector) {
        lines.push(
          `  await page.locator('${escapeSingleQuoted(step.selector)}').first().waitFor({ state: 'visible' });`,
        );
      } else {
        lines.push(`  await page.waitForLoadState('networkidle').catch(() => {});`);
      }
    } else if (step.action === 'fill' && step.selector) {
      elemIdx += 1;
      const val = step.value ?? 'prism-regression-sample';
      lines.push(
        `  const regEl${elemIdx} = page.locator('${escapeSingleQuoted(step.selector)}').first();`,
        `  await expect(regEl${elemIdx}).toBeVisible();`,
        `  await regEl${elemIdx}.fill('${escapeSingleQuoted(val)}');`,
      );
    } else if (step.action === 'click' && step.selector) {
      elemIdx += 1;
      lines.push(
        `  const regEl${elemIdx} = page.locator('${escapeSingleQuoted(step.selector)}').first();`,
        `  await expect(regEl${elemIdx}).toBeVisible();`,
        `  await regEl${elemIdx}.click();`,
      );
    } else if (step.action === 'assert' && step.selector) {
      if (step.value) {
        lines.push(
          `  await expect(page.locator('${escapeSingleQuoted(step.selector)}').first()).toContainText('${escapeSingleQuoted(step.value)}');`,
        );
      } else {
        lines.push(
          `  await expect(page.locator('${escapeSingleQuoted(step.selector)}').first()).toBeVisible();`,
        );
      }
    } else if (step.action === 'screenshot') {
      const shotPath = step.value || 'test-results/prism-regression.png';
      lines.push(
        `  await page.screenshot({ path: '${escapeSingleQuoted(shotPath)}', fullPage: true });`,
      );
    }
  }

  const wantsConsoleCheck =
    assertions.length === 0 || assertions.some((a) => a.kind === 'no-console-error');
  const wantsPageCheck =
    assertions.length === 0 || assertions.some((a) => a.kind === 'no-page-error');
  const wants5xxCheck =
    assertions.length === 0 || assertions.some((a) => a.kind === 'no-5xx');

  lines.push(``);
  if (wants5xxCheck) {
    lines.push(
      `  expect(serverErrors, 'Expected zero HTTP 5xx server failures').toEqual([]);`,
    );
  }
  if (wantsConsoleCheck) {
    lines.push(
      `  expect(consoleErrors, 'Expected zero console.error logs').toEqual([]);`,
    );
  }
  if (wantsPageCheck) {
    lines.push(
      `  expect(pageErrors, 'Expected zero uncaught page errors').toEqual([]);`,
    );
  }
  lines.push(`});`);

  return lines.join('\n');
}

// ============================================================================
// Normalization & Utility Helpers
// ============================================================================

function canonicalizeRepoPathBestEffort(rawPath: string): string {
  try {
    return fs.realpathSync(rawPath);
  } catch {
    if (!path.isAbsolute(rawPath)) {
      return rawPath;
    }
    // Walk up to nearest existing ancestor so macOS symlink prefixes (/tmp -> /private/tmp,
    // /var -> /private/var) still resolve consistently even if the leaf directory doesn't exist yet.
    const tail: string[] = [];
    let cursor = rawPath;
    while (cursor !== path.dirname(cursor)) {
      tail.unshift(path.basename(cursor));
      cursor = path.dirname(cursor);
      try {
        const ancestorReal = fs.realpathSync(cursor);
        return path.join(ancestorReal, ...tail);
      } catch {
        // continue walking up
      }
    }
    return rawPath;
  }
}

function normalizeRepoPath(repoPath: string): string {
  const trimmed = repoPath.trim();
  if (!trimmed) return '';
  const canonical = canonicalizeRepoPathBestEffort(trimmed).replace(/\\/g, '/');
  if (canonical === '/') return '/';
  return canonical.replace(/\/+$/, '');
}

function normalizeRoutePath(routePath: string): string {
  const trimmed = routePath.trim();
  if (!trimmed) return '/';
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      return normalizeRoutePath(parsed.pathname || '/');
    } catch {
      return '/';
    }
  }
  const withoutQuery = trimmed.split(/[?#]/)[0] ?? '/';
  const collapsed = `/${withoutQuery}`.replace(/\/+/g, '/');
  return collapsed.length > 1 ? collapsed.replace(/\/+$/, '') : '/';
}

function stripRegressionPrefix(title: string): string {
  return title
    .trim()
    .replace(/^(?:\[?\s*regression(?:\s+guard)?\s*\]?\s*[:\-–—]*\s*)+/i, '')
    .trim();
}

function buildDedupKey(repoPath: string, routePath: string, title: string): string {
  return [
    normalizeRepoPath(repoPath).toLowerCase(),
    normalizeRoutePath(routePath).toLowerCase(),
    stripRegressionPrefix(title).toLowerCase(),
  ].join('|');
}

function normalizeModuleToken(raw: string): string | null {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/^\/+|\/+$/g, '')
    .replace(/[^a-z0-9_-]+/g, '-');
  if (!cleaned || cleaned.length < 2 || GENERIC_TOKENS.has(cleaned)) {
    return null;
  }
  return cleaned;
}

function tokenizeIdentifier(input: string): string[] {
  if (!input) return [];
  const spaced = input
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .replace(/[^a-zA-Z0-9]+/g, '-')
    .toLowerCase();
  const parts = spaced.split('-').filter(Boolean);
  const result: string[] = [];
  for (const part of parts) {
    if (part.length >= 3 && !GENERIC_TOKENS.has(part)) {
      result.push(part);
    }
  }
  return result;
}

function expandModuleTokens(raw: string): string[] {
  const out = new Set<string>();
  const norm = normalizeModuleToken(raw);
  if (norm) {
    out.add(norm);
    const stem = simpleSingularStem(norm);
    if (stem) out.add(stem);
  }
  for (const tok of tokenizeIdentifier(raw)) {
    out.add(tok);
    const stem = simpleSingularStem(tok);
    if (stem) out.add(stem);
  }
  return Array.from(out);
}

function simpleSingularStem(token: string): string | null {
  if (token.length < 4) return null;
  if (token.endsWith('ies') && token.length > 4) {
    return `${token.slice(0, -3)}y`;
  }
  if (token.endsWith('s') && !token.endsWith('ss')) {
    const singular = token.slice(0, -1);
    return !GENERIC_TOKENS.has(singular) && singular.length >= 3 ? singular : null;
  }
  return null;
}

function extractRouteSegments(routePath: string): string[] {
  const norm = normalizeRoutePath(routePath);
  const result: string[] = [];
  for (const rawSeg of norm.split('/').filter(Boolean)) {
    if (rawSeg.startsWith(':') || /^\[.*\]$/.test(rawSeg) || /^\d+$/.test(rawSeg)) {
      continue;
    }
    const clean = normalizeModuleToken(rawSeg);
    if (clean) result.push(clean);
  }
  return result;
}

function extractRoutesFromCodeSnippet(source: string): string[] {
  if (!source) return [];
  const found = new Set<string>();
  const routePatterns = [
    /\bpath\s*:\s*['"`]([^'"`\n]+)['"`]/g,
    /\b(?:routerLink|href|to)\s*=\s*['"`](\/[a-zA-Z0-9/_:-]+)['"`]/g,
    /navigate(?:ByUrl)?\s*\(\s*\[?\s*['"`](\/[a-zA-Z0-9/_:-]+)['"`]/g,
  ];
  for (const regex of routePatterns) {
    let match: RegExpExecArray | null;
    while ((match = regex.exec(source)) !== null) {
      const candidate = match[1]?.trim();
      if (!candidate || candidate === '**' || candidate.startsWith('/api/')) continue;
      if (/\.(?:ts|tsx|js|jsx|html|css|scss|png|svg|json)$/i.test(candidate)) continue;
      found.add(normalizeRoutePath(candidate));
    }
  }
  return Array.from(found);
}

function inferDefaultBaseUrl(run: ReviewRun): string {
  const files = (run.units ?? []).flatMap((u) => u.files ?? []);
  const hasAngular =
    (run.repoDnaSummary?.goldenPatterns?.stats?.totalComponents ?? 0) > 0 ||
    files.some((f) => /\.component\.(ts|html)$/i.test(f.path));
  if (hasAngular) return 'http://localhost:4200';
  const hasViteOrVue = files.some((f) => /\.(vue|vite\.config)/i.test(f.path));
  if (hasViteOrVue) return 'http://localhost:5173';
  return 'http://localhost:3000';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isValidStep(value: unknown): value is PrTestCaseStep {
  if (!isRecord(value)) return false;
  return (
    typeof value.action === 'string' &&
    ['goto', 'click', 'fill', 'wait', 'assert', 'screenshot'].includes(value.action) &&
    typeof value.label === 'string'
  );
}

function isValidAssertion(value: unknown): value is PrTestCaseAssertion {
  if (!isRecord(value)) return false;
  return (
    typeof value.kind === 'string' &&
    [
      'visible',
      'text',
      'no-console-error',
      'no-page-error',
      'no-5xx',
      'selector-exists',
      'url-matches',
    ].includes(value.kind) &&
    typeof value.description === 'string'
  );
}

function shortHash(input: string): string {
  return createHash('sha256').update(input).digest('hex').slice(0, 8);
}

function truncateText(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  return `${text.slice(0, maxLen - 1).trimEnd()}…`;
}

function sanitizeSingleLine(value: string): string {
  return value.replace(/\r?\n/g, ' ').replace(/\*\//g, '* /').trim();
}

function escapeSingleQuoted(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'")
    .replace(/\r?\n/g, ' ');
}

function escapeTemplateLiteral(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/`/g, '\\`')
    .replace(/\$\{/g, '\\${')
    .replace(/\r?\n/g, ' ');
}
