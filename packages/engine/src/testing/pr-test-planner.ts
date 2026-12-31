import { createHash } from 'node:crypto';
import type {
  AngularUnit,
  DetectedPrRoute,
  Finding,
  FindingSeverity,
  ParsedFileDiff,
  PrTestCase,
  PrTestCaseAssertion,
  PrTestCaseCategory,
  PrTestCaseStep,
  PrTestPlan,
  ReviewRun,
} from '@prism/shared';
import { readAngularTestRoutes } from './angular-test-routes.js';
import { API_ROUTE_PATTERN, STATIC_ASSET_PATTERN } from './api-observation.js';

export interface GeneratePrTestPlanOptions {
  baseUrl?: string;
}

type DetectedFramework = PrTestPlan['detectedFramework'];

interface FileEntry {
  unit: AngularUnit;
  file: ParsedFileDiff;
  content: string;
  addedContent: string;
}

interface EnrichedRoute extends DetectedPrRoute {
  unitId?: string;
  featureCluster?: string;
  hasGuardHint: boolean;
  isSensitivePath: boolean;
  score: number;
  findingIds: string[];
  componentUnitIds?: Set<string>;
  dependencyUnitIds?: Set<string>;
}

interface ExtractedElement {
  selector: string;
  playwrightLocator: string;
  kind: 'button' | 'input' | 'form' | 'link' | 'interactive' | 'display';
  actionHint: 'click' | 'fill' | 'assert';
  label: string;
  sampleValue?: string;
  priority: number;
  filePath: string;
  unitId: string;
  unitName: string;
  featureCluster: string;
}

interface ExtractedApiCall {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'REQUEST';
  endpoint: string;
  filePath: string;
  unitId: string;
  unitName: string;
  featureCluster: string;
}

interface ComponentCandidate {
  unit: AngularUnit;
  sourceFilePath: string;
  routePath: string;
  elements: ExtractedElement[];
  headings: string[];
  findingIds: string[];
  score: number;
}

const MAX_TEST_CASES = 10;
const MAX_ROUTE_SMOKE_CASES = 3;
const MAX_COMPONENT_CASES = 3;
const MAX_API_CASES = 2;

const SEVERITY_WEIGHT: Record<FindingSeverity, number> = {
  critical: 50,
  high: 30,
  medium: 15,
  low: 5,
  info: 1,
};

const HIGH_RISK_RULE_HINTS = [
  'ts-console-log',
  'ng-rxjs-subscribe-leak',
  'ng-nested-subscribe',
  'arch-blast-radius',
  'hygiene-circular-dependency',
  'arch-cross-feature',
  'xss',
  'innerhtml',
  'security',
  'guard',
  'admin',
  'sanitize',
  'compiler',
];

const GENERIC_CLUSTERS = new Set([
  '',
  'root',
  'app',
  'src',
  'shared',
  'core',
  'common',
  'utils',
  'helpers',
  'constants',
  'models',
  'types',
  'config',
  'styles',
  'assets',
  'i18n',
  'testing',
  'tests',
  'spec',
]);

const DEFAULT_BASE_URL: Record<DetectedFramework, string> = {
  angular: 'http://localhost:4200',
  vue: 'http://localhost:5173',
  vite: 'http://localhost:5173',
  react: 'http://localhost:3000',
  generic: 'http://localhost:3000',
};

const FRAMEWORK_ROOT_SELECTOR: Record<DetectedFramework, string> = {
  angular: 'app-root, main, [role="main"]',
  react: '#root, #__next, main, [role="main"]',
  vue: '#app, #__nuxt, main, [role="main"]',
  vite: '#app, #root, main, [role="main"]',
  generic: 'main, [role="main"], #app, #root, body',
};

// ============================================================================
// Public Entry Point
// ============================================================================

/**
 * Deterministically builds a PR-aware Playwright test plan from a PrismReview run.
 * Uses local source and requires no network or LLM calls.
 */
export function generatePrTestPlan(
  run: ReviewRun,
  opts?: GeneratePrTestPlanOptions,
): PrTestPlan {
  const fileEntries = collectFileEntries(run);
  const detectedFramework = detectFramework(run, fileEntries);
  const baseUrl = normalizeBaseUrl(opts?.baseUrl, detectedFramework);
  const findingsByUnit = indexFindingsByUnit(run.findings);
  const findingsByFile = indexFindingsByFile(run.findings);

  const enrichedRoutes = extractPrRoutes(
    run,
    fileEntries,
    detectedFramework,
    findingsByUnit,
    findingsByFile,
  );
  const detectedRoutes: DetectedPrRoute[] = enrichedRoutes.map((r) => ({
    path: r.path,
    ...(r.componentName ? { componentName: r.componentName } : {}),
    ...(r.componentSelector ? { componentSelector: r.componentSelector } : {}),
    filePath: r.filePath,
    changedInPr: r.changedInPr,
  }));

  const primaryRoute = enrichedRoutes[0];

  const componentCandidates = extractComponentCandidates(
    run,
    fileEntries,
    enrichedRoutes,
    findingsByUnit,
    findingsByFile,
  );

  const apiCalls = extractApiCalls(fileEntries);
  const serviceUnits = collectChangedServiceUnits(run, fileEntries, apiCalls, findingsByUnit);

  const testCases: PrTestCase[] = [];

  // 1. Route Smoke Tests (critical) — up to 3 top changed routes (diversified across features)
  const smokeRoutes = selectDiverseTopRoutes(enrichedRoutes, MAX_ROUTE_SMOKE_CASES);
  smokeRoutes.forEach((route, idx) => {
    const matchedComp = findComponentForRoute(route, componentCandidates);
    testCases.push(
      buildRouteSmokeTestCase({
        index: idx + 1,
        route,
        headingHint: matchedComp?.headings[0],
        framework: detectedFramework,
        baseUrl,
      }),
    );
  });

  // 2. Component Interaction Tests (high) — up to 3 top changed UI components
  const selectedComponents = componentCandidates.slice(0, MAX_COMPONENT_CASES);
  selectedComponents.forEach((candidate, idx) => {
    testCases.push(
      buildComponentInteractionTestCase({
        index: idx + 1,
        candidate,
        framework: detectedFramework,
        baseUrl,
      }),
    );
  });

  // 3. Observe browser API traffic on up to two PR routes.
  const apiTestCases = primaryRoute ? buildApiObservationTestCases({
    serviceUnits,
    routes: enrichedRoutes,
    primaryRouteUrl: materializeRoutePath(primaryRoute.path),
    findingsByUnit,
    findingsByFile,
    allFindings: run.findings,
    baseUrl,
  }) : [];
  for (const tc of apiTestCases) {
    if (testCases.length < MAX_TEST_CASES - 2) {
      testCases.push(tc);
    }
  }

  // 4. Console & Runtime Health Audit (medium) — 1 dedicated audit across primary PR routes
  if (smokeRoutes.length > 0 && testCases.length < MAX_TEST_CASES) {
    const auditRoutes = smokeRoutes.slice(0, 3);
    testCases.push(
      buildConsoleHealthTestCase({
        auditRoutes,
        framework: detectedFramework,
        allFindings: run.findings,
        baseUrl,
      }),
    );
  }

  // 5. Visual Regression Check (medium) — 1–2 primary PR route captures within cap
  if (testCases.length < MAX_TEST_CASES) {
    const visualRoutes =
      testCases.length <= MAX_TEST_CASES - 2 && smokeRoutes.length >= 2 && testCases.length < 7
        ? smokeRoutes.slice(0, 2)
        : smokeRoutes.slice(0, 1);

    visualRoutes.forEach((route, idx) => {
      if (testCases.length < MAX_TEST_CASES) {
        testCases.push(
          buildVisualCheckTestCase({
            index: idx + 1,
            route,
            framework: detectedFramework,
            baseUrl,
          }),
        );
      }
    });
  }

  const cappedTestCases = testCases.slice(0, MAX_TEST_CASES);
  const fullPlaywrightSpec = buildFullPlaywrightSpec({
    run,
    baseUrl,
    framework: detectedFramework,
    detectedRoutes,
    testCases: cappedTestCases,
  });

  const planHash = shortHash(
    `${run.id}|${run.repoPath}|${detectedFramework}|${baseUrl}|${cappedTestCases.map((t) => t.id).join(',')}`,
  );

  return {
    id: `pr-plan-${planHash}`,
    runId: run.id,
    repoPath: run.repoPath,
    generatedAt: new Date().toISOString(),
    baseUrl,
    detectedFramework,
    detectedRoutes,
    testCases: cappedTestCases,
    fullPlaywrightSpec,
  };
}

// ============================================================================
// File Collection & Framework Detection
// ============================================================================

function collectFileEntries(run: ReviewRun): FileEntry[] {
  const entries: FileEntry[] = [];
  for (const unit of run.units ?? []) {
    for (const file of unit.files ?? []) {
      if (file.isBinary || file.status === 'deleted') {
        continue;
      }
      entries.push({
        unit,
        file,
        content: getFileSourceText(file),
        addedContent: getAddedLinesText(file),
      });
    }
  }
  return entries;
}

function getFileSourceText(file: ParsedFileDiff): string {
  if (typeof file.newContent === 'string' && file.newContent.length > 0) {
    return file.newContent;
  }
  const lines: string[] = [];
  for (const hunk of file.hunks ?? []) {
    for (const line of hunk.lines ?? []) {
      if (line.type !== 'del') {
        lines.push(line.content);
      }
    }
  }
  return lines.join('\n');
}

function getAddedLinesText(file: ParsedFileDiff): string {
  const lines: string[] = [];
  for (const hunk of file.hunks ?? []) {
    for (const line of hunk.lines ?? []) {
      if (line.type === 'add') {
        lines.push(line.content);
      }
    }
  }
  return lines.join('\n');
}

function detectFramework(run: ReviewRun, entries: FileEntry[]): DetectedFramework {
  let angularScore = 0;
  let reactScore = 0;
  let vueScore = 0;
  let viteScore = 0;
  let nextScore = 0;

  if ((run.repoDnaSummary?.goldenPatterns?.stats?.totalComponents ?? 0) > 0) {
    angularScore += 4;
  }

  for (const unit of run.units ?? []) {
    if (unit.kind === 'component-triplet') {
      angularScore += 3;
    }
  }

  for (const { file, content } of entries) {
    const p = file.path.toLowerCase();

    // Angular signals
    if (
      p.endsWith('.component.ts') ||
      p.endsWith('.component.html') ||
      p.endsWith('.service.ts') ||
      p.endsWith('.routes.ts') ||
      p.endsWith('-routing.module.ts') ||
      p.endsWith('.module.ts') ||
      p.endsWith('.guard.ts') ||
      p.endsWith('.pipe.ts') ||
      p.endsWith('.directive.ts') ||
      p.endsWith('angular.json')
    ) {
      angularScore += 4;
    }
    if (
      /@angular\/(?:core|router|common|forms)/.test(content) ||
      /@Component\s*\(/.test(content) ||
      /@Injectable\s*\(/.test(content) ||
      /\brouterLink\b|\(click\)=|\*ngFor|\*ngIf/.test(content)
    ) {
      angularScore += 5;
    }

    // Vue signals
    if (p.endsWith('.vue') || p.includes('nuxt.config.')) {
      vueScore += 6;
    }
    if (
      /from\s+['"](?:vue|vue-router|pinia|nuxt)['"]/.test(content) ||
      /<script\s+setup\b/.test(content) ||
      /\bdefineComponent\s*\(/.test(content) ||
      /@click=/.test(content)
    ) {
      vueScore += 4;
    }

    // React / Next.js signals
    if (p.endsWith('.tsx') || p.endsWith('.jsx')) {
      reactScore += 4;
    }
    if (
      p.includes('next.config.') ||
      /(?:^|\/)app\/(?:.+\/)?page\.[tj]sx?$/.test(p) ||
      /(?:^|\/)pages\/.+\.[tj]sx?$/.test(p)
    ) {
      nextScore += 5;
      reactScore += 4;
    }
    if (
      /from\s+['"](?:react|react-dom|react-router|react-router-dom|next\/[^'"]+)['"]/.test(
        content,
      ) ||
      /<Route\b/.test(content) ||
      /\bonClick=\{/.test(content) ||
      /\buseState\s*\(/.test(content)
    ) {
      reactScore += 5;
    }

    // Vite signals
    if (/(?:^|\/)vite\.config\.[cm]?[tj]s$/.test(p)) {
      viteScore += 6;
    }
    if (/\bimport\.meta\.(?:env|hot)\b/.test(content) || /@vitejs\/plugin-/.test(content)) {
      viteScore += 3;
    }
  }

  if (angularScore > 0 && angularScore >= reactScore && angularScore >= vueScore) {
    return 'angular';
  }
  if (vueScore > 0 && vueScore >= reactScore) {
    return 'vue';
  }
  if (reactScore > 0) {
    if (nextScore === 0 && viteScore >= 6 && reactScore < 6) {
      return 'vite';
    }
    return 'react';
  }
  if (viteScore > 0) {
    return 'vite';
  }
  return 'generic';
}

function normalizeBaseUrl(raw: string | undefined, framework: DetectedFramework): string {
  const trimmed = raw?.trim();
  if (!trimmed) {
    return DEFAULT_BASE_URL[framework];
  }
  const withoutTrailing = trimmed.replace(/\/+$/, '');
  if (/^https?:\/\//i.test(withoutTrailing)) {
    return withoutTrailing;
  }
  return `http://${withoutTrailing}`;
}

// ============================================================================
// Findings Indexing
// ============================================================================

function indexFindingsByUnit(findings: Finding[]): Map<string, Finding[]> {
  const map = new Map<string, Finding[]>();
  for (const f of findings ?? []) {
    if (!f.unitId) continue;
    const list = map.get(f.unitId) ?? [];
    list.push(f);
    map.set(f.unitId, list);
  }
  for (const list of map.values()) {
    list.sort(compareFindingsByRisk);
  }
  return map;
}

function indexFindingsByFile(findings: Finding[]): Map<string, Finding[]> {
  const map = new Map<string, Finding[]>();
  for (const f of findings ?? []) {
    if (!f.filePath) continue;
    const list = map.get(f.filePath) ?? [];
    list.push(f);
    map.set(f.filePath, list);
  }
  for (const list of map.values()) {
    list.sort(compareFindingsByRisk);
  }
  return map;
}

function compareFindingsByRisk(a: Finding, b: Finding): number {
  const diff = SEVERITY_WEIGHT[b.severity] - SEVERITY_WEIGHT[a.severity];
  if (diff !== 0) return diff;
  return a.id.localeCompare(b.id);
}

function isHighRiskFinding(f: Finding): boolean {
  if (f.severity === 'critical' || f.severity === 'high' || f.category === 'security') {
    return true;
  }
  const combined = `${f.ruleId} ${f.ruleName} ${f.title}`.toLowerCase();
  return HIGH_RISK_RULE_HINTS.some((hint) => combined.includes(hint));
}

function collectFindingIds(findings: Finding[], limit = 8): string[] {
  const seen = new Set<string>();
  const sorted = [...findings].sort(compareFindingsByRisk);
  const ids: string[] = [];
  for (const f of sorted) {
    if (seen.has(f.id)) continue;
    seen.add(f.id);
    ids.push(f.id);
    if (ids.length >= limit) break;
  }
  return ids;
}

// ============================================================================
// Route Extraction (Angular / React / Vue / Next.js + Fallback Inference)
// ============================================================================

interface RawObjectRoute {
  rawPath: string;
  componentName?: string;
  hasRedirectOnly: boolean;
  hasGuardHint: boolean;
}

function extractPrRoutes(
  run: ReviewRun,
  entries: FileEntry[],
  framework: DetectedFramework,
  findingsByUnit: Map<string, Finding[]>,
  findingsByFile: Map<string, Finding[]>,
): EnrichedRoute[] {
  const routeMap = new Map<string, EnrichedRoute>();

  const registerRoute = (candidate: {
    path: string;
    componentName?: string;
    componentSelector?: string;
    filePath: string;
    unitId?: string;
    featureCluster?: string;
    changedInPr: boolean;
    hasGuardHint?: boolean;
    explicit?: boolean;
    componentUnitIds?: Set<string>;
    dependencyUnitIds?: Set<string>;
    relevance?: number;
  }): void => {
    const normalized = normalizeRoutePath(candidate.path);
    if (!normalized) return;

    const unitFindings = candidate.unitId ? (findingsByUnit.get(candidate.unitId) ?? []) : [];
    const fileFindings = findingsByFile.get(candidate.filePath) ?? [];
    const mergedFindings = [...unitFindings, ...fileFindings];
    const findingIds = collectFindingIds(mergedFindings, 6);

    const isSensitivePath = /\/(?:admin|billing|checkout|payment|auth|settings|delete|override)/i.test(
      normalized,
    );
    const hasSecurityFinding = mergedFindings.some(
      (f) => f.category === 'security' || /guard|admin|auth|xss/i.test(`${f.ruleId} ${f.title}`),
    );
    const riskBoost = mergedFindings.reduce((acc, f) => acc + SEVERITY_WEIGHT[f.severity], 0);
    const score =
      (candidate.explicit ? 40 : 15) +
      (hasSecurityFinding ? 45 : 0) +
      (isSensitivePath ? 20 : 0) +
      (!candidate.hasGuardHint && isSensitivePath ? 15 : 0) +
      (candidate.relevance ?? 0) +
      Math.min(60, riskBoost) +
      (normalized.includes(':') ? -5 : 5);

    const existing = routeMap.get(normalized);
    if (!existing) {
      routeMap.set(normalized, {
        path: normalized,
        ...(candidate.componentName ? { componentName: candidate.componentName } : {}),
        ...(candidate.componentSelector ? { componentSelector: candidate.componentSelector } : {}),
        filePath: candidate.filePath,
        changedInPr: candidate.changedInPr,
        unitId: candidate.unitId,
        featureCluster: candidate.featureCluster,
        hasGuardHint: Boolean(candidate.hasGuardHint),
        isSensitivePath,
        score,
        findingIds,
        componentUnitIds: candidate.componentUnitIds,
        dependencyUnitIds: candidate.dependencyUnitIds,
      });
    } else {
      if (!existing.componentName && candidate.componentName) {
        existing.componentName = candidate.componentName;
      }
      if (score > existing.score) {
        existing.score = score;
        existing.filePath = candidate.filePath;
        existing.unitId = candidate.unitId ?? existing.unitId;
      }
      const combinedIds = new Set([...existing.findingIds, ...findingIds]);
      existing.findingIds = Array.from(combinedIds).slice(0, 6);
      for (const id of candidate.componentUnitIds ?? []) existing.componentUnitIds?.add(id);
      for (const id of candidate.dependencyUnitIds ?? []) existing.dependencyUnitIds?.add(id);
    }
  };

  const angularRoutes = framework === 'angular' ? readAngularTestRoutes(run, entries.map((entry) => entry.file.path)) : undefined;
  if (angularRoutes) {
    const matched = angularRoutes.map((route) => ({
      route,
      components: entries.filter(({ file }) => route.componentFiles.has(file.path)),
      dependencies: entries.filter(({ file }) => route.dependencyFiles.has(file.path)),
      config: entries.find(({ file }) => route.configFiles.includes(file.path)),
    }));
    const directlyAffected = matched.filter(({ components, config }) => components.length || config);
    const covered = new Set(directlyAffected.flatMap(({ dependencies }) => dependencies.map(({ unit }) => unit.id)));
    for (const { route, components, dependencies, config } of matched) {
      if (!components.length && !config && !dependencies.some(({ unit }) => !covered.has(unit.id))) continue;
      const owner = components[0] ?? config ?? dependencies[0];
      registerRoute({
        path: route.path, componentName: route.componentName, filePath: route.configFiles.at(-1)!,
        componentSelector: route.selector,
        unitId: owner?.unit.id, featureCluster: owner?.unit.featureCluster,
        changedInPr: Boolean(config), hasGuardHint: route.guarded, explicit: true,
        componentUnitIds: new Set(components.map(({ unit }) => unit.id)),
        dependencyUnitIds: new Set(dependencies.map(({ unit }) => unit.id)),
        relevance: components.length ? 30 : config ? 15 : 0,
      });
    }
    return [...routeMap.values()].sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
  }

  for (const { unit, file, content } of entries) {
    const p = file.path;
    const lower = p.toLowerCase();

    // 1. Angular route files (*.routes.ts, *routing*.ts, or files declaring Routes)
    const isAngularRouteFile =
      file.role === 'route' ||
      /\.routes\.[cm]?[tj]s$/i.test(p) ||
      /routing[^/]*\.[cm]?[tj]s$/i.test(p) ||
      (/\bRoutes\b/.test(content) && /@angular\/router/.test(content));

    if (isAngularRouteFile) {
      const featurePrefix = inferFeaturePrefixFromRouteFile(p);
      const parsedRoutes = parseObjectRoutes(content);
      for (const r of parsedRoutes) {
        if (r.hasRedirectOnly || r.rawPath === '**' || r.rawPath.includes('**')) {
          continue;
        }
        const fullPath = joinRoutePrefix(featurePrefix, r.rawPath);
        registerRoute({
          path: fullPath,
          componentName: r.componentName,
          filePath: p,
          unitId: unit.id,
          featureCluster: unit.featureCluster,
          changedInPr: true,
          hasGuardHint: r.hasGuardHint,
          explicit: true,
        });
      }
      continue;
    }

    // 2. Next.js App Router: app/**/page.tsx
    const nextAppMatch = p.match(/(?:^|\/)app\/(?:(.+)\/)?page\.(?:tsx|jsx|ts|js)$/i);
    if (nextAppMatch) {
      const rawSeg = nextAppMatch[1] ?? '';
      const routePath = normalizeFileBasedRoute(rawSeg);
      registerRoute({
        path: routePath,
        componentName: extractDefaultExportComponentName(content) ?? inferComponentNameFromPath(p),
        filePath: p,
        unitId: unit.id,
        featureCluster: unit.featureCluster,
        changedInPr: true,
        explicit: true,
      });
      continue;
    }

    // 3. Next.js / Nuxt Pages Router: pages/**/*.tsx|jsx|vue
    const pagesMatch = p.match(/(?:^|\/)pages\/(.+)\.(?:tsx|jsx|ts|js|vue)$/i);
    if (pagesMatch) {
      const rel = pagesMatch[1];
      if (!/^(?:api\/|_app|_document|_error|404|500)/i.test(rel)) {
        const routePath = normalizeFileBasedRoute(rel.replace(/(?:^|\/)index$/i, ''));
        registerRoute({
          path: routePath,
          componentName: extractDefaultExportComponentName(content) ?? inferComponentNameFromPath(p),
          filePath: p,
          unitId: unit.id,
          featureCluster: unit.featureCluster,
          changedInPr: true,
          explicit: true,
        });
      }
      continue;
    }

    // 4. React Router JSX <Route path="..." />
    if (/<Route\b/.test(content)) {
      const jsxRouteRe = /<Route\b([^>]{1,400})\/?>/g;
      let match: RegExpExecArray | null;
      while ((match = jsxRouteRe.exec(content)) !== null) {
        const attrs = match[1];
        const pathMatch = attrs.match(/\bpath\s*=\s*(?:\{\s*)?['"`]([^'"`]+)['"`]/);
        if (!pathMatch) continue;
        const rawPath = pathMatch[1].trim();
        if (!rawPath || rawPath === '*' || rawPath === '/*') continue;
        const compMatch =
          attrs.match(/\belement\s*=\s*\{\s*<([A-Z][A-Za-z0-9_]*)/) ??
          attrs.match(/\b(?:Component|component)\s*=\s*\{\s*([A-Z][A-Za-z0-9_]*)/);
        registerRoute({
          path: rawPath,
          componentName: compMatch?.[1],
          filePath: p,
          unitId: unit.id,
          featureCluster: unit.featureCluster,
          changedInPr: true,
          explicit: true,
        });
      }
    }

    // 5. React Router / Vue Router object configs
    const isJsRouterFile =
      /(?:router|routes)\.[cm]?[tj]sx?$/i.test(lower) ||
      /from\s+['"](?:vue-router|react-router|react-router-dom)['"]/.test(content);
    if (isJsRouterFile) {
      const parsedRoutes = parseObjectRoutes(content);
      for (const r of parsedRoutes) {
        if (r.hasRedirectOnly || r.rawPath === '*' || r.rawPath.includes('**')) {
          continue;
        }
        if (r.rawPath.startsWith('/') || framework === 'vue' || framework === 'react') {
          registerRoute({
            path: r.rawPath,
            componentName: r.componentName,
            filePath: p,
            unitId: unit.id,
            featureCluster: unit.featureCluster,
            changedInPr: true,
            hasGuardHint: r.hasGuardHint,
            explicit: true,
          });
        }
      }
    }
  }

  // Fallback inference when no explicit router definitions changed in PR
  if (routeMap.size === 0) {
    for (const unit of run.units ?? []) {
      const nonNoiseFile = unit.files.find((f) => !f.isNoise && !f.isBinary) ?? unit.files[0];
      if (!nonNoiseFile) continue;

      const inferred = inferFeatureRouteFromPath(nonNoiseFile.path, unit.featureCluster);
      if (inferred) {
        registerRoute({
          path: inferred,
          componentName: unit.kind === 'component-triplet' ? unit.name : undefined,
          filePath: nonNoiseFile.path,
          unitId: unit.id,
          featureCluster: unit.featureCluster,
          changedInPr: true,
          explicit: false,
        });
      }
    }
  }

  // Secondary fallback: infer from routerLink or router.navigate calls in changed files
  if (routeMap.size === 0) {
    for (const { unit, file, content } of entries) {
      const linkRe =
        /(?:routerLink\s*=\s*['"](\/[a-zA-Z0-9/_:-]+)['"]|navigate\(\s*\[\s*['"](\/[a-zA-Z0-9/_:-]+)['"])/g;
      let match: RegExpExecArray | null;
      while ((match = linkRe.exec(content)) !== null) {
        const targetPath = match[1] ?? match[2];
        if (targetPath && targetPath !== '/login' && targetPath !== '/forbidden') {
          registerRoute({
            path: targetPath,
            filePath: file.path,
            unitId: unit.id,
            featureCluster: unit.featureCluster,
            changedInPr: true,
            explicit: false,
          });
        }
      }
    }
  }

  // Final fallback: root '/'
  if (routeMap.size === 0) {
    const fallback = createFallbackRoute(entries);
    routeMap.set(fallback.path, fallback);
  }

  // Enrich routes with unit findings matching componentName or featureCluster
  const routes = Array.from(routeMap.values());
  for (const route of routes) {
    const seg = route.path.split('/').filter(Boolean)[0]?.toLowerCase();
    for (const unit of run.units ?? []) {
      const matchesComponent =
        route.componentName &&
        unit.name.toLowerCase() === route.componentName.toLowerCase();
      const matchesFeature =
        seg && unit.featureCluster?.toLowerCase().split('/').includes(seg);
      if (matchesComponent || matchesFeature) {
        const uFindings = findingsByUnit.get(unit.id) ?? [];
        if (uFindings.length > 0) {
          const merged = new Set([
            ...route.findingIds,
            ...collectFindingIds(uFindings, 4),
          ]);
          route.findingIds = Array.from(merged).slice(0, 6);
          if (matchesComponent) {
            route.score += Math.min(25, unit.riskScore / 4);
          }
        }
      }
    }
  }

  routes.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.path.localeCompare(b.path);
  });

  return routes;
}

function createFallbackRoute(entries: FileEntry[]): EnrichedRoute {
  const first = entries[0];
  return {
    path: '/',
    filePath: first?.file.path ?? 'src/app/app.routes.ts',
    unitId: first?.unit.id,
    featureCluster: first?.unit.featureCluster,
    changedInPr: Boolean(first),
    hasGuardHint: false,
    isSensitivePath: false,
    score: 10,
    findingIds: [],
  };
}

/**
 * Linear-time brace-aware scanner for JS/TS route configuration objects ({ path: '...', component: ... }).
 * Handles nested `children: [...]` without backtracking regexes.
 */
function parseObjectRoutes(source: string): RawObjectRoute[] {
  const results: RawObjectRoute[] = [];
  const cleaned = stripCommentsPreservingStrings(source);
  const len = cleaned.length;

  interface Frame {
    start: number;
    parentPath: string;
    ownPath?: string;
  }

  const stack: Frame[] = [];
  let quote: string | null = null;

  for (let i = 0; i < len; i++) {
    const ch = cleaned[i];

    if (quote) {
      if (ch === '\\' && i + 1 < len) {
        i++;
        continue;
      }
      if (ch === quote) {
        quote = null;
      }
      continue;
    }

    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      continue;
    }

    if (ch === '{') {
      const parent = stack[stack.length - 1];
      const parentPath = parent?.ownPath
        ? joinRawPath(parent.parentPath, parent.ownPath)
        : (parent?.parentPath ?? '');
      // Scan shallow top-level properties of this object (skipping nested {} blocks)
      // so properties like `data: { ... }` or `providers: [...]` before `path:` do not hide `ownPath`.
      const ownPath = extractShallowOwnPath(cleaned, i);
      stack.push({
        start: i,
        parentPath,
        ownPath,
      });
    } else if (ch === '}' && stack.length > 0) {
      const frame = stack.pop()!;
      const block = cleaned.slice(frame.start, i + 1);
      const shallowBlock = maskNestedBraces(block);

      const pathMatch = shallowBlock.match(/\bpath\s*:\s*['"]([^'"]*)['"]/);
      if (!pathMatch) continue;

      const localPath = pathMatch[1].trim();
      const combinedPath = joinRawPath(frame.parentPath, localPath);

      const hasComponent =
        /\bcomponent\s*:/.test(shallowBlock) ||
        /\bloadComponent\s*:/.test(shallowBlock) ||
        /\bloadChildren\s*:/.test(shallowBlock) ||
        /\belement\s*:/.test(shallowBlock) ||
        /\bComponent\s*:/.test(shallowBlock);
      const hasRedirectOnly = /\bredirectTo\s*:/.test(shallowBlock) && !hasComponent;
      const hasGuardHint = /\b(?:canActivate|canMatch|canActivateChild|beforeEnter)\s*:/.test(
        shallowBlock,
      );

      let componentName: string | undefined;
      const directComp = shallowBlock.match(/\b(?:component|Component)\s*:\s*([A-Z][A-Za-z0-9_]*)/);
      if (directComp) {
        componentName = directComp[1];
      } else {
        const elementComp = shallowBlock.match(/\belement\s*:\s*<([A-Z][A-Za-z0-9_]*)/);
        if (elementComp) {
          componentName = elementComp[1];
        } else {
          const lazyDot = block.match(/\bloadComponent\s*:[^,}]*?\.([A-Z][A-Za-z0-9_]*)/);
          if (lazyDot) {
            componentName = lazyDot[1];
          } else {
            const lazyImport = block.match(
              /\b(?:loadComponent|component)\s*:[^,}]*?import\s*\(\s*['"]([^'"]+)['"]\s*\)/,
            );
            if (lazyImport) {
              componentName = inferComponentNameFromPath(lazyImport[1]);
            }
          }
        }
      }

      results.push({
        rawPath: combinedPath,
        componentName,
        hasRedirectOnly,
        hasGuardHint,
      });
    }
  }

  return results;
}

/**
 * Extracts top-level `path: '...'` from the object literal starting at `openBraceIndex`,
 * skipping nested `{...}` blocks and properly handling escaped characters inside strings.
 */
function extractShallowOwnPath(source: string, openBraceIndex: number): string | undefined {
  const len = source.length;
  let braceDepth = 0;
  let quote: string | null = null;
  let shallow = '';

  for (let i = openBraceIndex; i < len; i++) {
    const ch = source[i];
    if (quote) {
      if (ch === '\\' && i + 1 < len) {
        if (braceDepth === 1) {
          shallow += ch + source[i + 1];
        }
        i++;
        continue;
      }
      if (braceDepth === 1) shallow += ch;
      if (ch === quote) quote = null;
      continue;
    }

    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      if (braceDepth === 1) shallow += ch;
      continue;
    }

    if (ch === '{') {
      braceDepth++;
      if (braceDepth === 1) shallow += '{';
      else shallow += ' ';
      continue;
    }

    if (ch === '}') {
      if (braceDepth === 1) {
        shallow += '}';
        break;
      }
      braceDepth = Math.max(0, braceDepth - 1);
      shallow += ' ';
      continue;
    }

    if (braceDepth === 1) {
      shallow += ch;
    }
  }

  const m = shallow.match(/\bpath\s*:\s*['"]([^'"]*)['"]/);
  return m?.[1];
}

function stripCommentsPreservingStrings(source: string): string {
  let out = '';
  let i = 0;
  const len = source.length;
  let quote: string | null = null;

  while (i < len) {
    const ch = source[i];
    const next = i + 1 < len ? source[i + 1] : '';

    if (quote) {
      out += ch;
      if (ch === '\\' && i + 1 < len) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === quote) {
        quote = null;
      }
      i++;
      continue;
    }

    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      out += ch;
      i++;
      continue;
    }

    if (ch === '/' && next === '/') {
      i += 2;
      while (i < len && source[i] !== '\n') i++;
      continue;
    }

    if (ch === '/' && next === '*') {
      i += 2;
      while (i + 1 < len && !(source[i] === '*' && source[i + 1] === '/')) i++;
      i += 2;
      continue;
    }

    out += ch;
    i++;
  }

  return out;
}

/** Replaces inner `{...}` and `[...]` contents (depth > 1) with spaces so property regexes only match top-level keys of the object. */
function maskNestedBraces(objectText: string): string {
  let out = '';
  let braceDepth = 0;
  let quote: string | null = null;

  for (let i = 0; i < objectText.length; i++) {
    const ch = objectText[i];

    if (quote) {
      if (ch === '\\' && i + 1 < objectText.length) {
        if (braceDepth === 1) out += ch + objectText[i + 1];
        else out += '  ';
        i++;
        continue;
      }
      if (braceDepth === 1) out += ch;
      else out += ' ';
      if (ch === quote) quote = null;
      continue;
    }

    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      out += braceDepth === 1 ? ch : ' ';
      continue;
    }

    if (ch === '{') {
      braceDepth++;
      out += braceDepth === 1 ? '{' : ' ';
      continue;
    }
    if (ch === '}') {
      out += braceDepth === 1 ? '}' : ' ';
      braceDepth = Math.max(0, braceDepth - 1);
      continue;
    }

    out += braceDepth === 1 ? ch : ' ';
  }

  return out;
}

function inferFeaturePrefixFromRouteFile(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/');
  const fileName = normalized.split('/').pop()?.toLowerCase() ?? '';
  if (
    fileName === 'app.routes.ts' ||
    fileName === 'app-routing.module.ts' ||
    fileName === 'routes.ts' ||
    fileName === 'router.ts'
  ) {
    return '';
  }

  const featureDirMatch = normalized.match(
    /(?:^|\/)(?:features|modules|pages|views|domains|sections)\/([a-z0-9-]+)(?:\/|$)/i,
  );
  if (featureDirMatch && !GENERIC_CLUSTERS.has(featureDirMatch[1].toLowerCase())) {
    return featureDirMatch[1].toLowerCase();
  }

  const stemMatch = fileName.match(/^([a-z0-9-]+)(?:\.routes|-routing\.module)\.[cm]?[tj]s$/i);
  if (stemMatch && stemMatch[1] !== 'app' && stemMatch[1] !== 'root' && stemMatch[1] !== 'main') {
    return stemMatch[1].toLowerCase();
  }

  return '';
}

function inferFeatureRouteFromPath(filePath: string, featureCluster?: string): string | null {
  const normalized = filePath.replace(/\\/g, '/');

  const dirMatch = normalized.match(
    /(?:^|\/)(?:features|pages|views|modules|screens|routes)\/([a-z0-9-]+)(?:\/|$)/i,
  );
  if (dirMatch && !GENERIC_CLUSTERS.has(dirMatch[1].toLowerCase())) {
    return `/${dirMatch[1].toLowerCase()}`;
  }

  if (featureCluster) {
    const firstSeg = featureCluster.split('/')[0]?.trim().toLowerCase();
    if (firstSeg && !GENERIC_CLUSTERS.has(firstSeg) && /^[a-z0-9-]+$/.test(firstSeg)) {
      return `/${firstSeg}`;
    }
  }

  const compMatch = normalized.match(/\/([a-z0-9-]+)\.component\.(?:ts|html)$/i);
  if (compMatch && !GENERIC_CLUSTERS.has(compMatch[1].toLowerCase())) {
    return `/${compMatch[1].toLowerCase()}`;
  }

  return null;
}

function joinRawPath(parent: string, child: string): string {
  const p = parent.replace(/^\/+|\/+$/g, '');
  const c = child.replace(/^\/+|\/+$/g, '');
  if (!p) return c;
  if (!c) return p;
  if (c === p || c.startsWith(`${p}/`)) return c;
  return `${p}/${c}`;
}

function joinRoutePrefix(prefix: string, rawPath: string): string {
  const cleanPrefix = prefix.replace(/^\/+|\/+$/g, '');
  const cleanRaw = rawPath.replace(/^\/+|\/+$/g, '');
  if (!cleanPrefix) {
    return cleanRaw ? `/${cleanRaw}` : '/';
  }
  if (!cleanRaw) {
    return `/${cleanPrefix}`;
  }
  if (cleanRaw === cleanPrefix || cleanRaw.startsWith(`${cleanPrefix}/`)) {
    return `/${cleanRaw}`;
  }
  return `/${cleanPrefix}/${cleanRaw}`;
}

function normalizeFileBasedRoute(segmentPath: string): string {
  const segments = segmentPath
    .split('/')
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && !/^\(.+\)$/.test(s) && !s.startsWith('@'))
    .map((s) => {
      const catchAll = s.match(/^\[\[\.\.\.(.+)\]\]$/) ?? s.match(/^\[\.\.\.(.+)\]$/);
      if (catchAll) return `:${catchAll[1]}`;
      const dynamic = s.match(/^\[(.+)\]$/);
      if (dynamic) return `:${dynamic[1]}`;
      return s;
    });

  return segments.length === 0 ? '/' : `/${segments.join('/')}`;
}

function normalizeRoutePath(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === '*' || trimmed.includes('**')) {
    return null;
  }
  const withSlash = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  const collapsed = withSlash.replace(/\/{2,}/g, '/');
  return collapsed.length > 1 ? collapsed.replace(/\/+$/, '') : collapsed;
}

function materializeRoutePath(routePath: string): string {
  return routePath
    .replace(/:([a-zA-Z0-9_]+)/g, (_m, param: string) => {
      if (/id$/i.test(param)) return '1001';
      if (/slug|code|key/i.test(param)) return 'demo-item';
      return `sample-${param.toLowerCase()}`;
    })
    .replace(/\[(?:\.\.\.)?([a-zA-Z0-9_]+)\]/g, (_m, param: string) =>
      /id$/i.test(param) ? '1001' : `sample-${param.toLowerCase()}`,
    );
}

function extractDefaultExportComponentName(content: string): string | undefined {
  const fnMatch = content.match(/export\s+default\s+(?:async\s+)?function\s+([A-Z][A-Za-z0-9_]*)/);
  if (fnMatch) return fnMatch[1];
  const clsMatch = content.match(/export\s+default\s+class\s+([A-Z][A-Za-z0-9_]*)/);
  if (clsMatch) return clsMatch[1];
  const refMatch = content.match(/export\s+default\s+([A-Z][A-Za-z0-9_]*)\s*;?/);
  return refMatch?.[1];
}

function inferComponentNameFromPath(filePath: string): string | undefined {
  const base = filePath
    .replace(/\\/g, '/')
    .split('/')
    .pop()
    ?.replace(/\.(?:component|page|view)\.[a-z]+$/i, '')
    .replace(/\.[a-z]+$/i, '');
  if (!base || base === 'index' || base === 'page') return undefined;
  const pascal = base
    .split(/[-_.]/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('');
  return pascal ? `${pascal}Component` : undefined;
}

// ============================================================================
// Template & Interactive Element Extraction
// ============================================================================

function extractComponentCandidates(
  run: ReviewRun,
  entries: FileEntry[],
  routes: EnrichedRoute[],
  findingsByUnit: Map<string, Finding[]>,
  findingsByFile: Map<string, Finding[]>,
): ComponentCandidate[] {
  const entriesByUnit = new Map<string, FileEntry[]>();
  for (const entry of entries) {
    const list = entriesByUnit.get(entry.unit.id) ?? [];
    list.push(entry);
    entriesByUnit.set(entry.unit.id, list);
  }

  const candidates: ComponentCandidate[] = [];

  for (const unit of run.units ?? []) {
    const unitEntries = entriesByUnit.get(unit.id) ?? [];
    if (unitEntries.length === 0) continue;

    const templateEntries = unitEntries.filter((e) => isTemplateBearingFile(e.file, e.content));
    if (templateEntries.length === 0 && unit.kind !== 'component-triplet') {
      continue;
    }

    const elements: ExtractedElement[] = [];
    const headings: string[] = [];
    let primarySourcePath =
      templateEntries[0]?.file.path ??
      unitEntries.find((e) => e.file.role === 'component-ts')?.file.path ??
      unitEntries[0].file.path;

    for (const te of templateEntries) {
      const markup = extractMarkupFromEntry(te);
      if (!markup) continue;
      if (te.file.path.endsWith('.html') || te.file.path.endsWith('.vue') || te.file.path.endsWith('.tsx')) {
        primarySourcePath = te.file.path;
      }
      elements.push(...extractInteractiveElementsFromMarkup(markup, te));
      headings.push(...extractHeadingsFromMarkup(markup));
    }

    const dedupedElements = deduplicateElements(elements);
    const dedupedHeadings = Array.from(new Set(headings)).slice(0, 3);
    if (routes.some((route) => route.componentSelector && route.componentUnitIds?.has(unit.id)) &&
        !dedupedElements.length && !dedupedHeadings.length) continue;

    const routePath = resolveRouteForUnit(unit, routes, 'component');
    if (!routePath) continue;
    const unitFindings = [
      ...(findingsByUnit.get(unit.id) ?? []),
      ...(findingsByFile.get(primarySourcePath) ?? []),
    ];
    const findingIds = collectFindingIds(unitFindings, 6);

    const interactiveCount = dedupedElements.filter((el) => el.kind !== 'display').length;
    const hasTestId = dedupedElements.some(
      (el) =>
        el.selector.includes('data-testid') ||
        el.selector.includes('data-test-id') ||
        el.selector.includes('data-cy') ||
        el.selector.includes('data-test'),
    );
    const findingWeight = unitFindings.reduce((acc, f) => acc + SEVERITY_WEIGHT[f.severity], 0);

    const score =
      unit.riskScore +
      interactiveCount * 14 +
      (hasTestId ? 25 : 0) +
      (dedupedHeadings.length > 0 ? 8 : 0) +
      Math.min(60, findingWeight);

    // Keep candidates that have either interactive controls, headings/display selectors, or high risk
    if (dedupedElements.length > 0 || dedupedHeadings.length > 0 || unit.kind === 'component-triplet') {
      candidates.push({
        unit,
        sourceFilePath: primarySourcePath,
        routePath,
        elements: dedupedElements,
        headings: dedupedHeadings,
        findingIds,
        score,
      });
    }
  }

  candidates.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.sourceFilePath.localeCompare(b.sourceFilePath);
  });

  return candidates;
}

function isTemplateBearingFile(file: ParsedFileDiff, content: string): boolean {
  const lower = file.path.toLowerCase();
  if (
    lower.endsWith('.html') ||
    lower.endsWith('.tsx') ||
    lower.endsWith('.jsx') ||
    lower.endsWith('.vue')
  ) {
    return true;
  }
  if (
    (file.role === 'component-ts' || lower.endsWith('.component.ts')) &&
    /\btemplate\s*:\s*`/.test(content)
  ) {
    return true;
  }
  return false;
}

function extractMarkupFromEntry(entry: FileEntry): string {
  const lower = entry.file.path.toLowerCase();
  if (lower.endsWith('.html') || lower.endsWith('.tsx') || lower.endsWith('.jsx')) {
    return entry.content;
  }
  if (lower.endsWith('.vue')) {
    const tplMatch = entry.content.match(/<template\b[^>]*>([\s\S]*?)<\/template>/i);
    return tplMatch ? tplMatch[1] : entry.content;
  }
  const inlineMatch = entry.content.match(/\btemplate\s*:\s*`([\s\S]*?)`/);
  return inlineMatch ? inlineMatch[1] : '';
}

function extractInteractiveElementsFromMarkup(
  markup: string,
  entry: FileEntry,
): ExtractedElement[] {
  const elements: ExtractedElement[] = [];
  const tagRe =
    /<(button|input|textarea|select|form|a|div|span|li|section|aside|table)\b([^>]{0,600})>/gi;

  let match: RegExpExecArray | null;
  while ((match = tagRe.exec(markup)) !== null) {
    const tag = match[1].toLowerCase();
    const attrs = match[2];
    const tagEndIndex = match.index + match[0].length;

    const testIdMatch = extractTestIdAttr(attrs);
    const id = extractStaticAttr(attrs, 'id');
    const ariaLabel = extractStaticAttr(attrs, 'aria-label');
    const formControlNameAttr = extractStaticAttr(attrs, 'formControlName');
    const nameAttr = extractStaticAttr(attrs, 'name');
    const fieldNameHint = formControlNameAttr ?? nameAttr;
    const placeholder = extractStaticAttr(attrs, 'placeholder');
    const inputType = extractStaticAttr(attrs, 'type')?.toLowerCase();
    const className = extractPrimaryClassName(attrs);
    const hasClickHandler =
      /\(click\)\s*=/.test(attrs) || /\bonClick\s*=/.test(attrs) || /@click\s*=/.test(attrs);
    const hasSubmitHandler =
      /\(ngSubmit\)\s*=/.test(attrs) || /\bonSubmit\s*=/.test(attrs) || /@submit\s*=/.test(attrs);
    const routerLink = extractRouterLinkAttr(attrs);
    const href = extractStaticAttr(attrs, 'href');
    const innerText =
      tag === 'button' || tag === 'a' || hasClickHandler
        ? extractClosingTagText(markup, tag, tagEndIndex)
        : undefined;

    // 1. data-testid / data-test-id / data-cy / data-test (highest stability)
    if (testIdMatch) {
      const isInput = tag === 'input' || tag === 'textarea' || tag === 'select';
      const isForm = tag === 'form';
      const isClickable =
        tag === 'button' || tag === 'a' || hasClickHandler || Boolean(routerLink || href);

      const actionHint: ExtractedElement['actionHint'] = isInput
        ? 'fill'
        : isClickable
          ? 'click'
          : 'assert';

      const selector = `[${testIdMatch.attr}="${escapeCssAttrValue(testIdMatch.value)}"]`;
      const playwrightLocator =
        testIdMatch.attr === 'data-testid'
          ? `page.getByTestId('${escapeSingleQuoted(testIdMatch.value)}')`
          : `page.locator('${escapeSingleQuoted(selector)}')`;

      elements.push({
        selector,
        playwrightLocator,
        kind: isInput
          ? 'input'
          : isForm
            ? 'form'
            : tag === 'button'
              ? 'button'
              : tag === 'a' || routerLink
                ? 'link'
                : isClickable
                  ? 'interactive'
                  : 'display',
        actionHint,
        label: innerText || ariaLabel || testIdMatch.value,
        ...(isInput
          ? { sampleValue: inferSampleInputValue(inputType, fieldNameHint ?? testIdMatch.value, placeholder) }
          : {}),
        priority: isClickable || isInput ? 100 : 88,
        filePath: entry.file.path,
        unitId: entry.unit.id,
        unitName: entry.unit.name,
        featureCluster: entry.unit.featureCluster,
      });
      continue;
    }

    // 2. Inputs / textareas / selects
    if (tag === 'input' || tag === 'textarea' || tag === 'select') {
      if (inputType === 'hidden') continue;

      let selector: string;
      let playwrightLocator: string;
      let priority = 70;

      if (id) {
        selector = `#${id}`;
        playwrightLocator = `page.locator('#${escapeSingleQuoted(id)}')`;
        priority = 85;
      } else if (formControlNameAttr) {
        selector = `${tag}[formControlName="${escapeCssAttrValue(formControlNameAttr)}"]`;
        playwrightLocator = `page.locator('${escapeSingleQuoted(selector)}')`;
        priority = 78;
      } else if (nameAttr) {
        selector = `${tag}[name="${escapeCssAttrValue(nameAttr)}"]`;
        playwrightLocator = `page.locator('${escapeSingleQuoted(selector)}')`;
        priority = 78;
      } else if (placeholder) {
        selector = `${tag}[placeholder="${escapeCssAttrValue(placeholder)}"]`;
        playwrightLocator = `page.getByPlaceholder('${escapeSingleQuoted(placeholder)}')`;
        priority = 75;
      } else if (ariaLabel) {
        selector = `${tag}[aria-label="${escapeCssAttrValue(ariaLabel)}"]`;
        playwrightLocator = `page.getByLabel('${escapeSingleQuoted(ariaLabel)}')`;
        priority = 76;
      } else {
        selector = inputType ? `${tag}[type="${escapeCssAttrValue(inputType)}"]` : tag;
        playwrightLocator = `page.locator('${escapeSingleQuoted(selector)}')`;
        priority = 62;
      }

      const isCheckable = inputType === 'checkbox' || inputType === 'radio';
      elements.push({
        selector,
        playwrightLocator,
        kind: 'input',
        actionHint: isCheckable || tag === 'select' ? 'click' : 'fill',
        label: ariaLabel || placeholder || fieldNameHint || id || `${inputType ?? tag} input`,
        ...(isCheckable || tag === 'select'
          ? {}
          : { sampleValue: inferSampleInputValue(inputType, fieldNameHint ?? id, placeholder) }),
        priority,
        filePath: entry.file.path,
        unitId: entry.unit.id,
        unitName: entry.unit.name,
        featureCluster: entry.unit.featureCluster,
      });
      continue;
    }

    // 3. Buttons
    if (tag === 'button') {
      let selector: string;
      let playwrightLocator: string;
      let priority = 68;

      if (id) {
        selector = `#${id}`;
        playwrightLocator = `page.locator('#${escapeSingleQuoted(id)}')`;
        priority = 86;
      } else if (ariaLabel) {
        selector = `button[aria-label="${escapeCssAttrValue(ariaLabel)}"]`;
        playwrightLocator = `page.getByRole('button', { name: '${escapeSingleQuoted(ariaLabel)}' })`;
        priority = 82;
      } else if (innerText) {
        selector = `button:has-text("${escapeCssAttrValue(innerText)}")`;
        playwrightLocator = `page.getByRole('button', { name: '${escapeSingleQuoted(innerText)}' })`;
        priority = 80;
      } else if (inputType === 'submit') {
        selector = 'button[type="submit"]';
        playwrightLocator = `page.locator('button[type="submit"]')`;
        priority = 72;
      } else if (className) {
        selector = `button.${className}`;
        playwrightLocator = `page.locator('button.${escapeSingleQuoted(className)}')`;
        priority = 65;
      } else {
        selector = 'button';
        playwrightLocator = `page.getByRole('button')`;
        priority = 58;
      }

      elements.push({
        selector,
        playwrightLocator,
        kind: 'button',
        actionHint: 'click',
        label: ariaLabel || innerText || (inputType === 'submit' ? 'Submit button' : 'Primary button'),
        priority,
        filePath: entry.file.path,
        unitId: entry.unit.id,
        unitName: entry.unit.name,
        featureCluster: entry.unit.featureCluster,
      });
      continue;
    }

    // 4. Forms
    if (tag === 'form') {
      const selector = id ? `form#${id}` : className ? `form.${className}` : 'form';
      elements.push({
        selector,
        playwrightLocator: `page.locator('${escapeSingleQuoted(selector)}')`,
        kind: 'form',
        actionHint: 'assert',
        label: id || (hasSubmitHandler ? 'PR form submission container' : 'Form container'),
        priority: hasSubmitHandler ? 72 : 64,
        filePath: entry.file.path,
        unitId: entry.unit.id,
        unitName: entry.unit.name,
        featureCluster: entry.unit.featureCluster,
      });
      continue;
    }

    // 5. Links (routerLink or href)
    if (tag === 'a' || routerLink) {
      const linkTarget = routerLink ?? href;
      if (!linkTarget && !hasClickHandler) continue;
      let selector: string;
      let playwrightLocator: string;

      if (id) {
        selector = `#${id}`;
        playwrightLocator = `page.locator('#${escapeSingleQuoted(id)}')`;
      } else if (innerText && tag === 'a') {
        selector = `a:has-text("${escapeCssAttrValue(innerText)}")`;
        playwrightLocator = `page.getByRole('link', { name: '${escapeSingleQuoted(innerText)}' })`;
      } else if (linkTarget && !linkTarget.startsWith('#') && !linkTarget.startsWith('javascript:')) {
        selector = `a[href*="${escapeCssAttrValue(linkTarget)}"]`;
        playwrightLocator = `page.locator('${escapeSingleQuoted(selector)}')`;
      } else {
        selector = className ? `${tag}.${className}` : tag;
        playwrightLocator = `page.locator('${escapeSingleQuoted(selector)}')`;
      }

      elements.push({
        selector,
        playwrightLocator,
        kind: 'link',
        actionHint: 'click',
        label: innerText || linkTarget || 'Navigation link',
        priority: 60,
        filePath: entry.file.path,
        unitId: entry.unit.id,
        unitName: entry.unit.name,
        featureCluster: entry.unit.featureCluster,
      });
      continue;
    }

    // 6. Non-button clickable elements ((click), onClick, @click)
    if (hasClickHandler) {
      const selector = id
        ? `#${id}`
        : ariaLabel
          ? `${tag}[aria-label="${escapeCssAttrValue(ariaLabel)}"]`
          : innerText
            ? `${tag}:has-text("${escapeCssAttrValue(innerText)}")`
            : className
              ? `${tag}.${className}`
              : tag;

      elements.push({
        selector,
        playwrightLocator: `page.locator('${escapeSingleQuoted(selector)}')`,
        kind: 'interactive',
        actionHint: 'click',
        label: ariaLabel || innerText || className || `Interactive ${tag}`,
        priority: id ? 76 : innerText ? 66 : 52,
        filePath: entry.file.path,
        unitId: entry.unit.id,
        unitName: entry.unit.name,
        featureCluster: entry.unit.featureCluster,
      });
      continue;
    }

    // 7. Semantic structural containers (table, aside, section with clear class/id) as low-priority fallback
    if ((tag === 'table' || tag === 'aside' || tag === 'section') && (id || className)) {
      const selector = id ? `#${id}` : `${tag}.${className}`;
      elements.push({
        selector,
        playwrightLocator: `page.locator('${escapeSingleQuoted(selector)}')`,
        kind: 'display',
        actionHint: 'assert',
        label: `${tag} (${id ?? className})`,
        priority: 30,
        filePath: entry.file.path,
        unitId: entry.unit.id,
        unitName: entry.unit.name,
        featureCluster: entry.unit.featureCluster,
      });
    }
  }

  return elements;
}

function extractHeadingsFromMarkup(markup: string): string[] {
  const headings: string[] = [];
  const headingRe = /<h[1-3]\b[^>]*>([\s\S]{1,120}?)<\/h[1-3]>/gi;
  let match: RegExpExecArray | null;
  while ((match = headingRe.exec(markup)) !== null) {
    const cleaned = cleanTemplateText(match[1]);
    if (cleaned && cleaned.length >= 2) {
      headings.push(cleaned);
    }
  }
  return headings;
}

function extractTestIdAttr(
  attrs: string,
): { attr: 'data-testid' | 'data-test-id' | 'data-cy' | 'data-test'; value: string } | undefined {
  const candidates: Array<{
    attr: 'data-testid' | 'data-test-id' | 'data-cy' | 'data-test';
    match: RegExpMatchArray | null;
  }> = [
    {
      attr: 'data-testid',
      match:
        attrs.match(/\bdata-testid\s*=\s*["']([a-zA-Z0-9_.:-]+)["']/) ??
        attrs.match(/\[attr\.data-testid\]\s*=\s*["']'([a-zA-Z0-9_.:-]+)'["']/),
    },
    {
      attr: 'data-test-id',
      match:
        attrs.match(/\bdata-test-id\s*=\s*["']([a-zA-Z0-9_.:-]+)["']/) ??
        attrs.match(/\[attr\.data-test-id\]\s*=\s*["']'([a-zA-Z0-9_.:-]+)'["']/),
    },
    {
      attr: 'data-cy',
      match:
        attrs.match(/\bdata-cy\s*=\s*["']([a-zA-Z0-9_.:-]+)["']/) ??
        attrs.match(/\[attr\.data-cy\]\s*=\s*["']'([a-zA-Z0-9_.:-]+)'["']/),
    },
    {
      attr: 'data-test',
      match:
        attrs.match(/\bdata-test\s*=\s*["']([a-zA-Z0-9_.:-]+)["']/) ??
        attrs.match(/\[attr\.data-test\]\s*=\s*["']'([a-zA-Z0-9_.:-]+)'["']/),
    },
  ];
  for (const item of candidates) {
    if (item.match?.[1]) {
      return { attr: item.attr, value: item.match[1] };
    }
  }
  return undefined;
}

function extractStaticAttr(attrs: string, name: string): string | undefined {
  const re = new RegExp(`(?:^|\\s)${name}\\s*=\\s*["']([^"'{}]+)["']`, 'i');
  const m = attrs.match(re);
  const val = m?.[1]?.trim();
  if (!val || val.includes('{{')) return undefined;
  return val;
}

function extractRouterLinkAttr(attrs: string): string | undefined {
  const direct = attrs.match(/\brouterLink\s*=\s*["']([^"'{}]+)["']/);
  if (direct?.[1]) return direct[1].trim();
  const bound = attrs.match(/\[routerLink\]\s*=\s*["']\[\s*'([^']+)'/);
  return bound?.[1]?.trim();
}

function extractPrimaryClassName(attrs: string): string | undefined {
  const raw =
    extractStaticAttr(attrs, 'class') ?? extractStaticAttr(attrs, 'className');
  if (!raw) return undefined;
  const tokens = raw.split(/\s+/).filter((t) => /^[a-zA-Z][a-zA-Z0-9_-]{2,}$/.test(t));
  // Prefer semantic BEM/component classes over utility classes like flex/p-4/text-sm
  const semantic = tokens.find(
    (t) =>
      !/^(?:flex|grid|block|inline|hidden|relative|absolute|fixed|w-|h-|p-|px-|py-|m-|mx-|my-|text-|bg-|border|rounded|shadow|gap-|items-|justify-)/.test(
        t,
      ),
  );
  return semantic ?? tokens[0];
}

function extractClosingTagText(markup: string, tag: string, startIndex: number): string | undefined {
  const slice = markup.slice(startIndex, Math.min(markup.length, startIndex + 200));
  const closeIdx = slice.toLowerCase().indexOf(`</${tag}>`);
  if (closeIdx === -1) return undefined;
  return cleanTemplateText(slice.slice(0, closeIdx));
}

function stripEmptyBrackets(raw: string): string {
  return raw
    .replace(/\(\s*\)/g, '')
    .replace(/\[\s*\]/g, '')
    .replace(/\{\s*\}/g, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/^[\s·•—–|:/-]+|[\s·•—–|:/-]+$/g, '')
    .trim();
}

function cleanTemplateText(raw: string): string | undefined {
  const stripped = stripEmptyBrackets(
    raw
      .replace(/<[^>]+>/g, ' ')
      .replace(/\{\{[\s\S]*?\}\}/g, ' ')
      .replace(/\{[\s\S]*?\}/g, ' ')
      .replace(/\s+/g, ' ')
      .trim(),
  );
  if (!stripped || stripped.length < 2 || stripped.length > 60) {
    return undefined;
  }
  return stripped;
}

function inferSampleInputValue(
  inputType?: string,
  nameHint?: string,
  placeholder?: string,
): string {
  const hint = `${inputType ?? ''} ${nameHint ?? ''} ${placeholder ?? ''}`.toLowerCase();
  if (hint.includes('email')) return 'qa@prismreview.local';
  if (hint.includes('password')) return 'PrismTest#2026';
  if (hint.includes('phone') || hint.includes('tel')) return '0901234567';
  if (hint.includes('url') || hint.includes('website')) return 'https://example.com';
  if (hint.includes('date')) return '2026-12-06';
  if (
    hint.includes('number') ||
    hint.includes('qty') ||
    hint.includes('quantity') ||
    hint.includes('amount') ||
    hint.includes('price')
  ) {
    return '42';
  }
  if (hint.includes('search') || hint.includes('query') || hint.includes('filter')) {
    return 'enterprise';
  }
  return 'Prism QA Sample';
}

function deduplicateElements(elements: ExtractedElement[]): ExtractedElement[] {
  const bySelector = new Map<string, ExtractedElement>();
  for (const el of elements) {
    const existing = bySelector.get(el.selector);
    if (!existing || el.priority > existing.priority) {
      bySelector.set(el.selector, el);
    }
  }
  return Array.from(bySelector.values()).sort((a, b) => {
    if (b.priority !== a.priority) return b.priority - a.priority;
    return a.selector.localeCompare(b.selector);
  });
}

function selectDiverseTopRoutes(routes: EnrichedRoute[], limit: number): EnrichedRoute[] {
  if (routes.length <= limit) return [...routes];

  const chosen: EnrichedRoute[] = [];
  const seenPrefixes = new Set<string>();

  // Pass 1: pick highest-scoring route per distinct top-level feature segment
  for (const route of routes) {
    const prefix = route.path.split('/').filter(Boolean)[0]?.toLowerCase() ?? '/';
    if (seenPrefixes.has(prefix)) continue;
    seenPrefixes.add(prefix);
    chosen.push(route);
    if (chosen.length >= limit) return chosen;
  }

  // Pass 2: fill remaining slots by overall score
  for (const route of routes) {
    if (chosen.includes(route)) continue;
    chosen.push(route);
    if (chosen.length >= limit) break;
  }

  return chosen;
}

function resolveRouteForUnit(unit: AngularUnit, routes: EnrichedRoute[], kind: 'component' | 'dependency'): string | undefined {
  if (!routes.length) return undefined;
  if (routes.some((route) => route.componentUnitIds)) {
    const verified = routes.find((route) =>
      (kind === 'component' ? route.componentUnitIds : route.dependencyUnitIds)?.has(unit.id),
    );
    return verified && materializeRoutePath(verified.path);
  }
  // 1. Exact component match
  const exact = routes.find(
    (r) => r.componentName && r.componentName.toLowerCase() === unit.name.toLowerCase(),
  );
  if (exact) return materializeRoutePath(exact.path);

  // 2. Feature cluster match (prefer feature root route e.g. /crm before deeper sub-routes)
  const clusterSeg = unit.featureCluster?.split('/')[0]?.toLowerCase();
  if (clusterSeg && !GENERIC_CLUSTERS.has(clusterSeg)) {
    const exactFeatureRoot = routes.find((r) => r.path.toLowerCase() === `/${clusterSeg}`);
    if (exactFeatureRoot) return materializeRoutePath(exactFeatureRoot.path);
    const byCluster = routes.find((r) => r.path.toLowerCase().startsWith(`/${clusterSeg}/`));
    if (byCluster) return materializeRoutePath(byCluster.path);
  }

  // 3. Fallback to highest-priority route
  return materializeRoutePath(routes[0]?.path ?? '/');
}

function findComponentForRoute(
  route: EnrichedRoute,
  components: ComponentCandidate[],
): ComponentCandidate | undefined {
  if (route.componentName) {
    const direct = components.find(
      (c) => c.unit.name.toLowerCase() === route.componentName?.toLowerCase(),
    );
    if (direct) return direct;
  }
  const routeUrl = materializeRoutePath(route.path);
  return components.find((c) => c.routePath === routeUrl);
}

// ============================================================================
// API Call & Service Extraction
// ============================================================================

function extractApiCalls(entries: FileEntry[]): ExtractedApiCall[] {
  const calls: ExtractedApiCall[] = [];
  const seen = new Set<string>();

  const addCall = (call: ExtractedApiCall): void => {
    const key = `${call.unitId}:${call.method}:${call.endpoint}`;
    if (seen.has(key)) return;
    seen.add(key);
    calls.push(call);
  };

  for (const { unit, file, content } of entries) {
    if (!content) continue;
    const lower = file.path.toLowerCase();
    if (lower.endsWith('.spec.ts') || lower.endsWith('.test.ts') || lower.endsWith('.scss') || lower.endsWith('.css')) {
      continue;
    }

    // 1. Angular HttpClient / Axios / BaseApiService: http.get('/api/...'), api.post(`/api/...`)
    const httpRe =
      /\b(?:http|httpClient|axios|api|baseApi)\.(get|post|put|patch|delete|getPaged)(?:<[^>\n]{1,120}>)?\(\s*(['"`])([^'"`\n]{1,180})\2/gi;
    let match: RegExpExecArray | null;
    while ((match = httpRe.exec(content)) !== null) {
      const rawMethod = match[1].toUpperCase();
      const method: ExtractedApiCall['method'] =
        rawMethod === 'GETPAGED' ? 'GET' : (rawMethod as ExtractedApiCall['method']);
      const endpoint = sanitizeEndpointTemplate(match[3]);
      if (endpoint) {
        addCall({
          method,
          endpoint,
          filePath: file.path,
          unitId: unit.id,
          unitName: unit.name,
          featureCluster: unit.featureCluster,
        });
      }
    }

    // 2. Native fetch('/api/...')
    const fetchRe = /\bfetch\(\s*(['"`])([^'"`\n]{1,180})\1/g;
    while ((match = fetchRe.exec(content)) !== null) {
      const endpoint = sanitizeEndpointTemplate(match[2]);
      if (endpoint) {
        addCall({
          method: 'REQUEST',
          endpoint,
          filePath: file.path,
          unitId: unit.id,
          unitName: unit.name,
          featureCluster: unit.featureCluster,
        });
      }
    }

    // 3. Explicit /api/... string literals in services/stores
    if (unit.kind === 'service' || file.role === 'service' || file.role === 'state') {
      const apiPathRe = /['"`](\/api\/[a-zA-Z0-9_/:.-]+)['"`]/g;
      while ((match = apiPathRe.exec(content)) !== null) {
        const endpoint = sanitizeEndpointTemplate(match[1]);
        if (endpoint) {
          addCall({
            method: 'REQUEST',
            endpoint,
            filePath: file.path,
            unitId: unit.id,
            unitName: unit.name,
            featureCluster: unit.featureCluster,
          });
        }
      }
    }
  }

  return calls;
}

function sanitizeEndpointTemplate(raw: string): string | null {
  const cleaned = raw
    .replace(/\$\{[^}]+\}/g, '*')
    .trim();
  if (!cleaned) return null;
  if (
    cleaned.startsWith('/api') ||
    cleaned.startsWith('http://') ||
    cleaned.startsWith('https://') ||
    cleaned.startsWith('/') ||
    cleaned.startsWith('*')
  ) {
    return cleaned.replace(/^\*+(?=\/)/, '');
  }
  return null;
}

function collectChangedServiceUnits(
  run: ReviewRun,
  entries: FileEntry[],
  apiCalls: ExtractedApiCall[],
  findingsByUnit: Map<string, Finding[]>,
): Array<{ unit: AngularUnit; filePath: string; calls: ExtractedApiCall[]; score: number }> {
  const callsByUnit = new Map<string, ExtractedApiCall[]>();
  for (const call of apiCalls) {
    const list = callsByUnit.get(call.unitId) ?? [];
    list.push(call);
    callsByUnit.set(call.unitId, list);
  }

  const results: Array<{
    unit: AngularUnit;
    filePath: string;
    calls: ExtractedApiCall[];
    score: number;
  }> = [];

  for (const unit of run.units ?? []) {
    const unitCalls = callsByUnit.get(unit.id) ?? [];
    const serviceEntry = entries.find(
      (e) => e.unit.id === unit.id && (e.file.role === 'service' || e.file.role === 'interceptor'),
    );
    if (unit.kind !== 'service' && !serviceEntry && unitCalls.length === 0) {
      continue;
    }

    const filePath =
      serviceEntry?.file.path ??
      unitCalls[0]?.filePath ??
      unit.files[0]?.path ??
      'src/app/core/services/api.service.ts';
    const findings = findingsByUnit.get(unit.id) ?? [];
    const findingWeight = findings.reduce((acc, f) => acc + SEVERITY_WEIGHT[f.severity], 0);
    const hasMutatingCall = unitCalls.some(
      (c) => c.method === 'POST' || c.method === 'PUT' || c.method === 'DELETE',
    );

    const score =
      unit.riskScore +
      unitCalls.length * 15 +
      (hasMutatingCall ? 15 : 0) +
      unit.blastRadius.length * 10 +
      Math.min(50, findingWeight);

    results.push({ unit, filePath, calls: unitCalls, score });
  }

  results.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.filePath.localeCompare(b.filePath);
  });

  return results;
}

// ============================================================================
// Test Case Builders (5 Categories)
// ============================================================================

function buildRouteSmokeTestCase(params: {
  index: number;
  route: EnrichedRoute;
  headingHint?: string;
  framework: DetectedFramework;
  baseUrl: string;
}): PrTestCase {
  const { index, route, headingHint, framework, baseUrl } = params;
  const routeUrl = materializeRoutePath(route.path);
  const rootSelector = route.componentSelector ?? FRAMEWORK_ROOT_SELECTOR[framework];
  const compSuffix = route.componentName ? ` (${route.componentName})` : '';
  const title = `Route smoke: ${route.path}${compSuffix} mounts cleanly`;
  const description = [
    `Navigate to PR-affected route "${route.path}" defined in ${route.filePath}.`,
    `Verify root application view mounts with visible content, zero console errors, and zero uncaught page exceptions.`,
    route.isSensitivePath && !route.hasGuardHint
      ? `Note: Sensitive path detected without an explicit route guard hint in diff — verify access control behavior.`
      : undefined,
  ]
    .filter(Boolean)
    .join(' ');

  const steps: PrTestCaseStep[] = [
    {
      action: 'goto',
      value: routeUrl,
      label: `Navigate to ${routeUrl}`,
    },
    {
      action: 'wait',
      value: 'networkidle',
      label: 'Wait for route bundle and initial requests to settle',
    },
    {
      action: 'assert',
      selector: rootSelector,
      label: 'Assert root application container is visible with rendered content',
    },
    {
      action: 'assert',
      label: 'Assert zero console errors and zero uncaught page errors',
    },
  ];

  const assertions: PrTestCaseAssertion[] = [
    {
      kind: 'url-matches',
      expected: routeUrl,
      description: `Page URL resolves cleanly for route ${routeUrl}`,
    },
    {
      kind: 'visible',
      target: rootSelector,
      description: 'Primary application root container is visible after route navigation',
    },
    ...(headingHint
      ? [
          {
            kind: 'text' as const,
            target: 'body',
            expected: headingHint,
            description: `Rendered view includes expected heading "${headingHint}"`,
          },
        ]
      : []),
    {
      kind: 'no-console-error',
      description: 'Zero console.error messages emitted during route mount',
    },
    {
      kind: 'no-page-error',
      description: 'Zero uncaught runtime page errors during route mount',
    },
  ];

  const escapedTitle = escapeSingleQuoted(title);
  const escapedBaseUrl = escapeSingleQuoted(baseUrl);
  const escapedRoute = escapeTemplateLiteral(routeUrl);
  const escapedRoot = escapeSingleQuoted(rootSelector);

  const headingAssertLine = headingHint
    ? `  await expect(page.locator('body')).toContainText('${escapeSingleQuoted(headingHint)}');\n`
    : '';

  const playwrightCode = [
    `test('${escapedTitle}', async ({ page }) => {`,
    `  const baseUrl = process.env.PRISM_BASE_URL ?? '${escapedBaseUrl}';`,
    `  const consoleErrors: string[] = [];`,
    `  const pageErrors: string[] = [];`,
    ``,
    `  page.on('console', (msg) => {`,
    `    if (msg.type() === 'error') consoleErrors.push(msg.text());`,
    `  });`,
    `  page.on('pageerror', (err) => {`,
    `    pageErrors.push(err.message);`,
    `  });`,
    ``,
    `  const response = await page.goto(\`\${baseUrl}${escapedRoute}\`, { waitUntil: 'domcontentloaded' });`,
    `  await page.waitForLoadState('networkidle').catch(() => {});`,
    `  expect(response?.status() ?? 200).toBeLessThan(500);`,
    ``,
    `  const root = page.locator('${escapedRoot}').first();`,
    `  await expect(root).toBeVisible();`,
    `  await expect(page.locator('body')).not.toBeEmpty();`,
    headingAssertLine ? headingAssertLine.trimEnd() : null,
    `  expect(consoleErrors, 'Expected zero console.error logs').toEqual([]);`,
    `  expect(pageErrors, 'Expected zero uncaught page errors').toEqual([]);`,
    `});`,
  ]
    .filter((line): line is string => line !== null)
    .join('\n');

  return {
    id: `tc-route-smoke-${index}-${shortHash(route.path)}`,
    title,
    description,
    category: 'route-smoke',
    priority: 'critical',
    routePath: routeUrl,
    ...(route.unitId ? { sourceUnitId: route.unitId } : {}),
    sourceFilePath: route.filePath,
    relatedFindingIds: route.findingIds,
    steps,
    assertions,
    playwrightCode,
  };
}

function buildComponentInteractionTestCase(params: {
  index: number;
  candidate: ComponentCandidate;
  framework: DetectedFramework;
  baseUrl: string;
}): PrTestCase {
  const { index, candidate, framework, baseUrl } = params;
  const routeUrl = candidate.routePath;
  const primaryElements = selectInteractionElements(candidate.elements);
  const heading = candidate.headings[0];
  const rootSelector = FRAMEWORK_ROOT_SELECTOR[framework];

  const hasInteractiveControls = primaryElements.some((el) => el.actionHint !== 'assert');
  const title = hasInteractiveControls
    ? `Component interaction: ${candidate.unit.name} controls respond without errors`
    : `Component render check: ${candidate.unit.name} displays bound view cleanly`;

  const elementSummary =
    primaryElements.length > 0
      ? primaryElements.map((e) => e.selector).join(', ')
      : heading
        ? `heading "${heading}"`
        : 'primary view container';

  const description = `Verify changed UI component ${candidate.unit.name} (${candidate.sourceFilePath}) on route "${routeUrl}" targeting ${elementSummary} with zero runtime crashes or broken bindings.`;

  const steps: PrTestCaseStep[] = [
    {
      action: 'goto',
      value: routeUrl,
      label: `Open ${routeUrl} hosting ${candidate.unit.name}`,
    },
    {
      action: 'wait',
      value: 'networkidle',
      label: 'Wait for component hydration and data bindings',
    },
  ];

  const assertions: PrTestCaseAssertion[] = [];
  const interactionLines: string[] = [];

  if (primaryElements.length > 0) {
    for (const el of primaryElements) {
      const varName = `el_${interactionLines.length + 1}`;
      if (el.actionHint === 'fill') {
        const sampleVal = el.sampleValue ?? 'Prism QA Sample';
        steps.push({
          action: 'fill',
          selector: el.selector,
          value: sampleVal,
          label: `Fill "${el.label}" (${el.selector})`,
        });
        assertions.push({
          kind: 'selector-exists',
          target: el.selector,
          description: `Interactive input ${el.selector} is present and editable`,
        });
        interactionLines.push(
          `  const ${varName} = ${el.playwrightLocator}.first();`,
          `  await expect(${varName}).toBeVisible();`,
          `  await ${varName}.fill('${escapeSingleQuoted(sampleVal)}');`,
        );
      } else if (el.actionHint === 'click') {
        steps.push({
          action: 'click',
          selector: el.selector,
          label: `Click "${el.label}" (${el.selector})`,
        });
        assertions.push({
          kind: 'visible',
          target: el.selector,
          description: `Interactive control ${el.selector} is visible and clickable`,
        });
        interactionLines.push(
          `  const ${varName} = ${el.playwrightLocator}.first();`,
          `  await expect(${varName}).toBeVisible();`,
          `  await ${varName}.click();`,
        );
      } else {
        steps.push({
          action: 'assert',
          selector: el.selector,
          label: `Assert "${el.label}" (${el.selector}) renders visibly`,
        });
        assertions.push({
          kind: 'visible',
          target: el.selector,
          description: `Component element ${el.selector} is visible without broken bindings`,
        });
        interactionLines.push(
          `  const ${varName} = ${el.playwrightLocator}.first();`,
          `  await expect(${varName}).toBeVisible();`,
        );
      }
    }
  } else if (heading) {
    steps.push({
      action: 'assert',
      selector: 'body',
      value: heading,
      label: `Assert component heading "${heading}" is rendered`,
    });
    assertions.push({
      kind: 'text',
      target: 'body',
      expected: heading,
      description: `Component heading "${heading}" renders cleanly`,
    });
    interactionLines.push(
      `  await expect(page.getByText('${escapeSingleQuoted(heading)}').first()).toBeVisible();`,
    );
  } else {
    steps.push({
      action: 'assert',
      selector: rootSelector,
      label: `Assert ${candidate.unit.name} mounts inside root container`,
    });
    assertions.push({
      kind: 'visible',
      target: rootSelector,
      description: `Root view containing ${candidate.unit.name} renders cleanly`,
    });
    interactionLines.push(
      `  await expect(page.locator('${escapeSingleQuoted(rootSelector)}').first()).toBeVisible();`,
    );
  }

  steps.push({
    action: 'assert',
    label: 'Verify zero uncaught page errors or console errors after interaction',
  });
  assertions.push(
    {
      kind: 'no-console-error',
      description: 'No console.error emitted during component interaction',
    },
    {
      kind: 'no-page-error',
      description: 'No uncaught runtime exception thrown during component interaction',
    },
  );

  const playwrightCode = [
    `test('${escapeSingleQuoted(title)}', async ({ page }) => {`,
    `  const baseUrl = process.env.PRISM_BASE_URL ?? '${escapeSingleQuoted(baseUrl)}';`,
    `  const consoleErrors: string[] = [];`,
    `  const pageErrors: string[] = [];`,
    ``,
    `  page.on('console', (msg) => {`,
    `    if (msg.type() === 'error') consoleErrors.push(msg.text());`,
    `  });`,
    `  page.on('pageerror', (err) => pageErrors.push(err.message));`,
    ``,
    `  await page.goto(\`\${baseUrl}${escapeTemplateLiteral(routeUrl)}\`, { waitUntil: 'domcontentloaded' });`,
    `  await page.waitForLoadState('networkidle').catch(() => {});`,
    ``,
    ...interactionLines,
    ``,
    `  expect(consoleErrors, 'Expected zero console errors during component interaction').toEqual([]);`,
    `  expect(pageErrors, 'Expected zero uncaught runtime errors during component interaction').toEqual([]);`,
    `});`,
  ].join('\n');

  return {
    id: `tc-component-interaction-${index}-${shortHash(candidate.unit.id)}`,
    title,
    description,
    category: 'component-interaction',
    priority: 'high',
    routePath: routeUrl,
    sourceUnitId: candidate.unit.id,
    sourceFilePath: candidate.sourceFilePath,
    relatedFindingIds: candidate.findingIds,
    steps,
    assertions,
    playwrightCode,
  };
}

function selectInteractionElements(elements: ExtractedElement[]): ExtractedElement[] {
  const chosen: ExtractedElement[] = [];
  const fillEl = elements.find((e) => e.actionHint === 'fill');
  if (fillEl) chosen.push(fillEl);

  const clickEl = elements.find(
    (e) => e.actionHint === 'click' && e.selector !== fillEl?.selector,
  );
  if (clickEl) chosen.push(clickEl);

  if (chosen.length === 0) {
    const first = elements[0];
    if (first) chosen.push(first);
  } else if (chosen.length < 2) {
    const secondary = elements.find(
      (e) => e.actionHint !== 'assert' && !chosen.some((c) => c.selector === e.selector),
    );
    if (secondary) chosen.push(secondary);
  }

  return chosen.slice(0, 2);
}

function buildApiObservationTestCases(params: {
  serviceUnits: Array<{
    unit: AngularUnit;
    filePath: string;
    calls: ExtractedApiCall[];
  }>;
  routes: EnrichedRoute[];
  primaryRouteUrl: string;
  findingsByUnit: Map<string, Finding[]>;
  findingsByFile: Map<string, Finding[]>;
  allFindings: Finding[];
  baseUrl: string;
}): PrTestCase[] {
  const { serviceUnits, routes, primaryRouteUrl, findingsByUnit, findingsByFile, allFindings, baseUrl } = params;
  const servicesByRoute = new Map<string, typeof serviceUnits>();
  for (const svc of serviceUnits) {
    const routeUrl = resolveRouteForUnit(svc.unit, routes, 'dependency');
    if (!routeUrl) continue;
    const grouped = servicesByRoute.get(routeUrl) ?? [];
    grouped.push(svc);
    servicesByRoute.set(routeUrl, grouped);
  }
  if (!servicesByRoute.size) servicesByRoute.set(primaryRouteUrl, []);

  return Array.from(servicesByRoute).slice(0, MAX_API_CASES).map(([routeUrl, services]) => {
    const discoveryBase = 'http://prism.local';
    const candidatePaths = Array.from(new Set(services.flatMap((svc) =>
      svc.calls.flatMap(({ endpoint }) => {
        const url = URL.canParse(endpoint, discoveryBase) ? new URL(endpoint, discoveryBase) : undefined;
        return url?.pathname && url.pathname !== '/' ? [url.pathname] : [];
      })
    )));
    const unitId = services[0]?.unit.id ?? routes[0]?.unitId;
    const sourceFilePath = services[0]?.filePath ?? routes[0]?.filePath ?? 'src/app/app.routes.ts';
    const findings = services.length > 0
      ? services.flatMap(({ unit, filePath }) => [
          ...(findingsByUnit.get(unit.id) ?? []),
          ...(findingsByFile.get(filePath) ?? []),
        ])
      : allFindings.filter(isHighRiskFinding);
    const title = `Route API traffic: ${routeUrl}`;
    return {
      id: `tc-api-traffic-${shortHash(routeUrl)}`,
      title,
      description: `Check for HTTP 5xx and runtime errors while opening "${routeUrl}". Report API responses seen by the browser and endpoints from source that still need a test action.`,
      category: 'api-contract',
      priority: 'high',
      routePath: routeUrl,
      ...(unitId ? { sourceUnitId: unitId } : {}),
      sourceFilePath,
      relatedFindingIds: collectFindingIds(findings, 6),
      apiObservation: { candidatePaths },
      steps: [
        { action: 'goto', value: routeUrl, label: `Open ${routeUrl} and monitor browser traffic` },
        { action: 'wait', value: 'networkidle', label: 'Allow requests triggered by page load to settle' },
        { action: 'assert', label: 'Check for HTTP 5xx and uncaught runtime errors' },
      ],
      assertions: [
        { kind: 'no-5xx', description: 'No HTTP 5xx from the observed requests' },
        { kind: 'no-page-error', description: 'No uncaught runtime errors during page load' },
      ],
      playwrightCode: buildApiObservationPlaywrightCode(title, baseUrl, routeUrl, candidatePaths),
    };
  });
}

function buildApiObservationPlaywrightCode(
  title: string,
  baseUrl: string,
  routeUrl: string,
  candidatePaths: string[],
): string {
  return [
    `test('${escapeSingleQuoted(title)}', async ({ page }) => {`,
    `  const baseUrl = process.env.PRISM_BASE_URL ?? '${escapeSingleQuoted(baseUrl)}';`,
    `  const candidatePaths: string[] = ${JSON.stringify(candidatePaths)};`,
    `  const observedPaths = new Set<string>();`,
    `  const serverErrors: string[] = [];`,
    `  const pageErrors: string[] = [];`,
    `  page.on('response', (res) => {`,
    `    const resource = res.request().resourceType();`,
    `    const path = new URL(res.url()).pathname;`,
    `    if (res.status() >= 500) serverErrors.push(res.status() + ' ' + path);`,
    `    const explicitApi = ${API_ROUTE_PATTERN}.test(path) || candidatePaths.some((endpoint) => path.endsWith(endpoint));`,
    `    const dynamicFetch = (resource === 'fetch' || resource === 'xhr') && !${STATIC_ASSET_PATTERN}.test(path);`,
    `    if (resource !== 'document' && res.request().method() !== 'OPTIONS' && (explicitApi || dynamicFetch)) {`,
    `      observedPaths.add(path);`,
    `    }`,
    `  });`,
    `  page.on('pageerror', (err) => pageErrors.push(err.message));`,
    `  const target = new URL('${escapeSingleQuoted(routeUrl)}', baseUrl);`,
    `  const document = await page.goto(target.href, { waitUntil: 'domcontentloaded' });`,
    `  expect(document?.ok(), 'Expected the target page to load').toBe(true);`,
    `  await page.waitForLoadState('networkidle', { timeout: 1000 }).catch(() => {});`,
    `  const actual = new URL(page.url());`,
    `  const expectedPath = target.pathname.replace(/\\/+$/, '') || '/';`,
    `  const actualPath = actual.pathname.replace(/\\/+$/, '') || '/';`,
    `  expect(actual.origin).toBe(target.origin);`,
    `  expect(actualPath === expectedPath || (expectedPath !== '/' && actualPath.startsWith(expectedPath + '/')), 'Expected to remain on the target route').toBe(true);`,
    `  expect(serverErrors, 'Expected zero HTTP 5xx responses').toEqual([]);`,
    `  expect(pageErrors, 'Expected zero uncaught page errors').toEqual([]);`,
    `  for (const path of candidatePaths) {`,
    `    if (![...observedPaths].some((actualPath) => actualPath.endsWith(path))) {`,
    `      test.info().annotations.push({ type: 'API not observed', description: path });`,
    `    }`,
    `  }`,
    `  test.skip(observedPaths.size === 0, 'No API responses observed during page load');`,
    `});`,
  ].join('\n');
}

function buildConsoleHealthTestCase(params: {
  auditRoutes: EnrichedRoute[];
  framework: DetectedFramework;
  allFindings: Finding[];
  baseUrl: string;
}): PrTestCase {
  const { auditRoutes, framework, allFindings, baseUrl } = params;
  const primaryRoute = auditRoutes[0];
  const primaryRouteUrl = materializeRoutePath(primaryRoute?.path ?? '/');
  const routeUrls = Array.from(new Set(auditRoutes.map((r) => materializeRoutePath(r.path))));

  const runtimeFindings = allFindings.filter(isHighRiskFinding);
  const relatedFindingIds = collectFindingIds(runtimeFindings, 8);

  const isAngular = framework === 'angular';
  const title = isAngular
    ? 'Console health: zero console.error, NG0xxx exceptions & uncaught errors across PR routes'
    : 'Console health: zero console.error & uncaught runtime exceptions across PR routes';

  const description = `Dedicated runtime health audit across ${routeUrls.length} primary PR route(s) (${routeUrls.join(', ')}). Verifies zero console.error messages${isAngular ? ', zero Angular NG0xxx runtime exceptions' : ''}, and zero uncaught page errors.`;

  const steps: PrTestCaseStep[] = [
    ...routeUrls.map((url) => ({
      action: 'goto' as const,
      value: url,
      label: `Audit runtime console on ${url}`,
    })),
    {
      action: 'wait',
      value: 'networkidle',
      label: 'Allow async timers, observables, and effects to settle',
    },
    {
      action: 'assert',
      label: isAngular
        ? 'Assert zero console.error, zero NG0xxx codes, and zero uncaught page errors'
        : 'Assert zero console.error and zero uncaught page errors',
    },
  ];

  const assertions: PrTestCaseAssertion[] = [
    {
      kind: 'no-console-error',
      description: isAngular
        ? 'Zero console.error logs and zero Angular NG0xxx runtime error codes'
        : 'Zero console.error logs across primary PR routes',
    },
    {
      kind: 'no-page-error',
      description: 'Zero uncaught pageerror exceptions across primary PR routes',
    },
  ];

  const routesLiteral = routeUrls.map((r) => `'${escapeSingleQuoted(r)}'`).join(', ');
  const ngCheckLines = isAngular
    ? [
        `  const angularRuntimeErrors = [...consoleErrors, ...pageErrors].filter((entry) =>`,
        `    /\\bNG0\\d{3,4}\\b/.test(entry),`,
        `  );`,
        `  expect(angularRuntimeErrors, 'Expected zero Angular NG0xxx runtime exceptions').toEqual([]);`,
      ]
    : [];

  const playwrightCode = [
    `test('${escapeSingleQuoted(title)}', async ({ page }) => {`,
    `  const baseUrl = process.env.PRISM_BASE_URL ?? '${escapeSingleQuoted(baseUrl)}';`,
    `  const routes = [${routesLiteral}];`,
    `  const consoleErrors: string[] = [];`,
    `  const pageErrors: string[] = [];`,
    ``,
    `  page.on('console', (msg) => {`,
    `    if (msg.type() === 'error') consoleErrors.push(msg.text());`,
    `  });`,
    `  page.on('pageerror', (err) => pageErrors.push(err.message));`,
    ``,
    `  for (const route of routes) {`,
    `    await page.goto(\`\${baseUrl}\${route}\`, { waitUntil: 'domcontentloaded' });`,
    `    await page.waitForLoadState('networkidle').catch(() => {});`,
    `  }`,
    ``,
    ...ngCheckLines,
    `  expect(consoleErrors, 'Expected zero console.error entries across PR routes').toEqual([]);`,
    `  expect(pageErrors, 'Expected zero uncaught page errors across PR routes').toEqual([]);`,
    `});`,
  ].join('\n');

  return {
    id: `tc-console-health-1-${shortHash(routeUrls.join('|'))}`,
    title,
    description,
    category: 'console-health',
    priority: 'medium',
    routePath: primaryRouteUrl,
    ...(primaryRoute?.unitId ? { sourceUnitId: primaryRoute.unitId } : {}),
    sourceFilePath: primaryRoute?.filePath ?? 'src/app/app.routes.ts',
    relatedFindingIds,
    steps,
    assertions,
    playwrightCode,
  };
}

function buildVisualCheckTestCase(params: {
  index: number;
  route: EnrichedRoute;
  framework: DetectedFramework;
  baseUrl: string;
}): PrTestCase {
  const { index, route, framework, baseUrl } = params;
  const routeUrl = materializeRoutePath(route.path);
  const rootSelector = route.componentSelector ?? FRAMEWORK_ROOT_SELECTOR[framework];
  const slug = routeUrl === '/' ? 'home' : routeUrl.replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-|-$/g, '');
  const screenshotPath = `test-results/prism-visual-${slug || 'route'}.png`;

  const title = `Visual check: capture full-page viewport baseline for ${route.path}`;
  const description = `Capture a deterministic 1280x760 full-page screenshot of PR-affected route "${route.path}" (${route.filePath}) for before/after visual regression review.`;

  const steps: PrTestCaseStep[] = [
    {
      action: 'goto',
      value: routeUrl,
      label: `Navigate to ${routeUrl} at 1280x760 desktop viewport`,
    },
    {
      action: 'wait',
      value: 'networkidle',
      label: 'Wait for fonts, images, and layout to stabilize',
    },
    {
      action: 'assert',
      selector: rootSelector,
      label: 'Confirm primary page container is visible before capture',
    },
    {
      action: 'screenshot',
      value: screenshotPath,
      label: `Capture full-page screenshot (${screenshotPath})`,
    },
  ];

  const assertions: PrTestCaseAssertion[] = [
    {
      kind: 'visible',
      target: rootSelector,
      description: 'Page layout container is visible prior to visual capture',
    },
    {
      kind: 'no-page-error',
      description: 'Zero runtime errors before visual capture',
    },
  ];

  const playwrightCode = [
    `test('${escapeSingleQuoted(title)}', async ({ page }) => {`,
    `  const baseUrl = process.env.PRISM_BASE_URL ?? '${escapeSingleQuoted(baseUrl)}';`,
    `  const pageErrors: string[] = [];`,
    `  page.on('pageerror', (err) => pageErrors.push(err.message));`,
    ``,
    `  await page.setViewportSize({ width: 1280, height: 760 });`,
    `  await page.goto(\`\${baseUrl}${escapeTemplateLiteral(routeUrl)}\`, { waitUntil: 'domcontentloaded' });`,
    `  await page.waitForLoadState('networkidle').catch(() => {});`,
    `  await expect(page.locator('${escapeSingleQuoted(rootSelector)}').first()).toBeVisible();`,
    ``,
    `  await page.screenshot({ path: '${escapeSingleQuoted(screenshotPath)}', fullPage: true });`,
    `  expect(pageErrors, 'Expected zero uncaught runtime errors during visual capture').toEqual([]);`,
    `});`,
  ].join('\n');

  return {
    id: `tc-visual-check-${index}-${shortHash(route.path)}`,
    title,
    description,
    category: 'visual-check',
    priority: 'medium',
    routePath: routeUrl,
    ...(route.unitId ? { sourceUnitId: route.unitId } : {}),
    sourceFilePath: route.filePath,
    relatedFindingIds: route.findingIds,
    steps,
    assertions,
    playwrightCode,
  };
}

// ============================================================================
// Full Playwright Spec Assembly
// ============================================================================

function buildFullPlaywrightSpec(params: {
  run: ReviewRun;
  baseUrl: string;
  framework: DetectedFramework;
  detectedRoutes: DetectedPrRoute[];
  testCases: PrTestCase[];
}): string {
  const { run, baseUrl, framework, detectedRoutes, testCases } = params;
  const prTitle = run.pr?.title || run.repoName || 'PR Verification';
  const describeName = `PrismReview PR Verification — ${prTitle}`;
  const routesSummary = detectedRoutes
    .slice(0, 8)
    .map((r) => r.path)
    .join(', ');

  const categoryCounts = testCases.reduce<Record<PrTestCaseCategory, number>>(
    (acc, tc) => {
      acc[tc.category] = (acc[tc.category] ?? 0) + 1;
      return acc;
    },
    {
      'route-smoke': 0,
      'component-interaction': 0,
      'api-contract': 0,
      'console-health': 0,
      'visual-check': 0,
    },
  );

  const indentedTests = testCases
    .map((tc) => {
      const metaComment = `  // [${tc.category.toUpperCase()} | ${tc.priority}] Source: ${tc.sourceFilePath}`;
      const body = tc.playwrightCode
        .split('\n')
        .map((line) => (line.length > 0 ? `  ${line}` : ''))
        .join('\n');
      return `${metaComment}\n${body}`;
    })
    .join('\n\n');

  return [
    `/**`,
    ` * Auto-generated by PrismReview Local TestSprite PR Test Planner`,
    ` * Run ID: ${sanitizeJsDoc(run.id)}`,
    ` * PR: ${sanitizeJsDoc(prTitle)}`,
    ` * Framework: ${framework} | Default Base URL: ${sanitizeJsDoc(baseUrl)}`,
    ` * Detected Routes (${detectedRoutes.length}): ${sanitizeJsDoc(routesSummary || '/')}`,
    ` * Coverage: ${categoryCounts['route-smoke']} smoke, ${categoryCounts['component-interaction']} interaction, ${categoryCounts['api-contract']} api, ${categoryCounts['console-health']} console-health, ${categoryCounts['visual-check']} visual`,
    ` *`,
    ` * Run locally:`,
    ` *   PRISM_BASE_URL=${sanitizeJsDoc(baseUrl)} npx playwright test`,
    ` */`,
    `import { test, expect } from '@playwright/test';`,
    ``,
    `test.describe('${escapeSingleQuoted(describeName)}', () => {`,
    indentedTests,
    `});`,
    ``,
  ].join('\n');
}

// ============================================================================
// Utilities
// ============================================================================

function shortHash(input: string): string {
  return createHash('sha256').update(input).digest('hex').slice(0, 8);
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

function sanitizeJsDoc(value: string): string {
  return value.replace(/\*\//g, '* /').replace(/\r?\n/g, ' ');
}

function escapeCssAttrValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}
