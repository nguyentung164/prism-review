import path from 'node:path';
import ts from 'typescript';
import type {
  ConsistencyMetric,
  ConsistencyVariant,
  Finding,
  ParsedFileDiff,
  RepoDNA,
  ReviewRule,
} from '@prism/shared';
import { matchesRuleGlobs, stripInlineIgnoredFindings } from '../rules/loader.js';
import {
  findTemplateControlFlowLines,
  getOrParseSourceFile,
  isOnPushExpression,
  resolveTopLevelVarInitNode,
} from './repo-dna.js';

interface StyleOccurrence {
  filePath: string;
  line: number;
  snippet?: string;
  /** True when the same file mixes BOTH competing patterns (e.g. inject() + constructor DI) */
  isMixedInFile?: boolean;
  /** True when this HTTP occurrence is inside an @Component class (covered by ng-component-direct-http) */
  inComponentClass?: boolean;
  /** True when this control-flow occurrence comes from an inline `@Component({ template })` in a `.ts` file */
  isInlineTemplate?: boolean;
  /** True when the file/template belongs to a standalone Angular component or standalone feature zone */
  isStandaloneZone?: boolean;
  /** True when the class is an abstract base class (e.g. `abstract class ...Base`) */
  isAbstractBaseClass?: boolean;
  /** Optional target override for standalone files that mix modern + legacy in the same file */
  preferredTargetLabel?: string;
}

interface MixedPairOccurrence {
  filePath: string;
  aLine: number;
  bLine: number;
  aSnippet?: string;
  bSnippet?: string;
  isInlineTemplate?: boolean;
  isStandaloneZone?: boolean;
  isAbstractBaseClass?: boolean;
}

const GENERIC_NON_FEATURE_DIRS = new Set([
  '',
  '.',
  'src',
  'app',
  'shared',
  'core',
  'common',
  'modules',
  'features',
  'pages',
  'components',
  'services',
  'layout',
  'frontend',
  'client',
  'web',
]);

function detectStandaloneInfoForSourceFile(
  sf: ts.SourceFile,
  filePath: string,
  angular19DefaultStandalone: boolean,
): {
  status: 'standalone' | 'ngmodule' | null;
  templateUrls: string[];
} {
  let hasStandalone = false;
  let hasNgModule = false;
  const templateUrls: string[] = [];
  const normDir = path.posix.dirname(filePath.replace(/\\/g, '/').replace(/^\.\//, ''));

  const inspect = (node: ts.Node): void => {
    if (ts.isClassDeclaration(node) && ts.canHaveDecorators(node)) {
      for (const dec of ts.getDecorators(node) ?? []) {
        if (!ts.isCallExpression(dec.expression)) continue;
        const decExpr = dec.expression.expression;
        const decName = ts.isIdentifier(decExpr)
          ? decExpr.text
          : ts.isPropertyAccessExpression(decExpr)
            ? decExpr.name.text
            : decExpr.getText(sf);
        if (decName !== 'Component' && decName !== 'Directive' && decName !== 'Pipe') continue;
        const arg = dec.expression.arguments[0];
        if (!arg || !ts.isObjectLiteralExpression(arg)) continue;

        let explicitStandalone: boolean | null = null;
        let hasImportsProp = false;
        for (const prop of arg.properties) {
          const propName =
            ts.isPropertyAssignment(prop)
              ? prop.name.getText(sf).replace(/^['"]|['"]$/g, '')
              : ts.isShorthandPropertyAssignment(prop)
                ? prop.name.text
                : '';
          if (propName === 'standalone' && ts.isPropertyAssignment(prop)) {
            const init = unwrapTsExpr(prop.initializer);
            if (init.kind === ts.SyntaxKind.TrueKeyword) explicitStandalone = true;
            else if (init.kind === ts.SyntaxKind.FalseKeyword) explicitStandalone = false;
          } else if (propName === 'imports') {
            hasImportsProp = true;
          } else if (
            decName === 'Component' &&
            propName === 'templateUrl' &&
            ts.isPropertyAssignment(prop)
          ) {
            const init = unwrapTsExpr(prop.initializer);
            if (ts.isStringLiteral(init) || ts.isNoSubstitutionTemplateLiteral(init)) {
              const resolved = path.posix.normalize(
                normDir === '.' ? init.text : path.posix.join(normDir, init.text),
              );
              templateUrls.push(resolved);
            }
          }
        }

        const isStandalone =
          explicitStandalone !== null
            ? explicitStandalone
            : hasImportsProp || angular19DefaultStandalone;
        if (isStandalone) hasStandalone = true;
        else hasNgModule = true;
      }
    }
    ts.forEachChild(node, inspect);
  };
  inspect(sf);

  const status = hasStandalone && !hasNgModule ? 'standalone' : hasNgModule ? 'ngmodule' : null;
  return { status, templateUrls };
}

const ANGULAR_CLASS_DECORATORS = new Set(['Component', 'Injectable', 'Directive', 'Pipe']);
const HTTP_WRAPPER_NAME_RE =
  /(^base(?:api|http|rest)|^(?:api|rest|http)(?:base|core|common|wrapper|helper|client|api)?(?:service|client|wrapper)$|^(?:core|shared|common)(?:api|http)(?:service|client|wrapper)$)/i;
const ANGULAR_FUNCTIONAL_DI_TYPE_RE =
  /\b(HttpInterceptorFn|CanActivateFn|CanActivateChildFn|CanDeactivateFn|CanMatchFn|CanLoadFn|ResolveFn)\b/;
const HTTP_INTERCEPTOR_FN_TYPE_RE = /\b(HttpInterceptorFn|HttpHandlerFn)\b/;
const HTTP_REQUEST_TYPE_RE = /\bHttpRequest\b/;
const HTTP_HANDLER_OR_EVENT_RE = /\b(HttpHandlerFn|HttpHandler|HttpEvent)\b/;

function isHttpInterceptorCallable(
  params: ts.NodeArray<ts.ParameterDeclaration>,
  returnType: ts.TypeNode | undefined,
  sf: ts.SourceFile,
): boolean {
  if (returnType && HTTP_INTERCEPTOR_FN_TYPE_RE.test(returnType.getText(sf))) return true;
  if (params.some((p) => p.type && HTTP_INTERCEPTOR_FN_TYPE_RE.test(p.type.getText(sf)))) {
    return true;
  }
  const hasHttpRequestParam = params.some(
    (p) => p.type && HTTP_REQUEST_TYPE_RE.test(p.type.getText(sf)),
  );
  if (hasHttpRequestParam) {
    const hasHandlerOrNext =
      params.some(
        (p) =>
          (p.type && HTTP_HANDLER_OR_EVENT_RE.test(p.type.getText(sf))) ||
          (ts.isIdentifier(p.name) && p.name.text === 'next'),
      ) || Boolean(returnType && HTTP_HANDLER_OR_EVENT_RE.test(returnType.getText(sf)));
    if (hasHandlerOrNext) return true;
  }
  return false;
}

function unwrapTsExpr(expr: ts.Expression): ts.Expression {
  let cur = expr;
  while (
    ts.isAsExpression(cur) ||
    ts.isSatisfiesExpression(cur) ||
    ts.isParenthesizedExpression(cur) ||
    ts.isNonNullExpression(cur) ||
    ts.isTypeAssertionExpression(cur)
  ) {
    cur = cur.expression;
  }
  return cur;
}

function isInsideFunctionalAngularDi(node: ts.Node, sf: ts.SourceFile): boolean {
  let cur: ts.Node | undefined = node.parent;
  let foundClass = false;
  while (cur) {
    if (ts.isClassDeclaration(cur)) {
      foundClass = true;
      break;
    }
    if (
      (ts.isVariableDeclaration(cur) ||
        ts.isPropertyDeclaration(cur) ||
        ts.isParameter(cur)) &&
      cur.type
    ) {
      if (ANGULAR_FUNCTIONAL_DI_TYPE_RE.test(cur.type.getText(sf))) return true;
    }
    if (
      (ts.isAsExpression(cur) ||
        ts.isSatisfiesExpression(cur) ||
        ts.isTypeAssertionExpression(cur)) &&
      ANGULAR_FUNCTIONAL_DI_TYPE_RE.test(cur.type.getText(sf))
    ) {
      return true;
    }
    if (
      ts.isFunctionDeclaration(cur) ||
      ts.isArrowFunction(cur) ||
      ts.isFunctionExpression(cur) ||
      ts.isMethodDeclaration(cur)
    ) {
      if (cur.type && ANGULAR_FUNCTIONAL_DI_TYPE_RE.test(cur.type.getText(sf))) return true;
      if (isHttpInterceptorCallable(cur.parameters, cur.type, sf)) {
        return true;
      }
    }
    cur = cur.parent;
  }
  // Constructor DI is syntactically impossible outside a class (e.g. functional guards/resolvers/interceptors/providers)
  return !foundClass;
}

function fileHasDeletedChangeDetection(file: ParsedFileDiff): boolean {
  for (const h of file.hunks) {
    for (const l of h.lines) {
      if (l.type === 'del' && /\bchangeDetection\b/.test(l.content)) {
        return true;
      }
    }
  }
  return false;
}

function getAngularDecoratorNames(cls: ts.ClassDeclaration, sf: ts.SourceFile): Set<string> {
  const names = new Set<string>();
  if (!ts.canHaveDecorators(cls)) return names;
  for (const dec of ts.getDecorators(cls) ?? []) {
    if (ts.isCallExpression(dec.expression)) {
      const expr = dec.expression.expression;
      const name = ts.isIdentifier(expr)
        ? expr.text
        : ts.isPropertyAccessExpression(expr)
          ? expr.name.text
          : expr.getText(sf);
      if (ANGULAR_CLASS_DECORATORS.has(name)) {
        names.add(name);
      }
    }
  }
  return names;
}

function getLine(sf: ts.SourceFile, node: ts.Node): number {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

function getNodeLineRange(sf: ts.SourceFile, node: ts.Node): { start: number; end: number } {
  const start = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
  const end = sf.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
  return { start, end };
}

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

function findFirstTouchedLineInRange(
  file: ParsedFileDiff,
  addedLines: Set<number>,
  startLine: number,
  endLine = startLine,
): number | null {
  if (file.status === 'added') return startLine;
  if (addedLines.has(startLine)) return startLine;
  for (let ln = startLine; ln <= endLine; ln++) {
    if (addedLines.has(ln)) return ln;
  }
  return null;
}

function findFirstTouchedCodeLineInRange(
  file: ParsedFileDiff,
  addedLines: Set<number>,
  contentLines: string[],
  startLine: number,
  endLine = startLine,
): number | null {
  if (file.status === 'added') return startLine;
  for (let ln = startLine; ln <= endLine; ln++) {
    if (!addedLines.has(ln)) continue;
    const trimmed = (contentLines[ln - 1] ?? '').trim();
    if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*')) {
      continue;
    }
    return ln;
  }
  return null;
}

function classExtendsHttpWrapper(
  cls: ts.ClassDeclaration,
  sf: ts.SourceFile,
  baseApiName?: string,
): boolean {
  if (!cls.heritageClauses) return false;
  for (const clause of cls.heritageClauses) {
    if (clause.token !== ts.SyntaxKind.ExtendsKeyword) continue;
    for (const exprWithArgs of clause.types) {
      const parentTypeName = exprWithArgs.expression.getText(sf);
      if (
        (baseApiName && parentTypeName === baseApiName) ||
        HTTP_WRAPPER_NAME_RE.test(parentTypeName)
      ) {
        return true;
      }
    }
  }
  return false;
}

function getSnippet(contentLines: string[], line: number): string | undefined {
  return contentLines[line - 1]?.trim();
}

function buildVariants(
  aLabel: string,
  aFiles: StyleOccurrence[],
  bLabel: string,
  bFiles: StyleOccurrence[],
  canonicalLabel: string,
): ConsistencyVariant[] {
  const total = aFiles.length + bFiles.length;
  const variants: ConsistencyVariant[] = [];
  if (aFiles.length > 0 && bFiles.length > 0) {
    // Guarantee exact 100% sum (never 13% + 88% = 101% — fixes S1-C4-17)
    const aPct = Math.round((aFiles.length / total) * 100);
    const bPct = 100 - aPct;
    variants.push({
      label: aLabel,
      count: aFiles.length,
      percentage: aPct,
      isCanonical: canonicalLabel === aLabel,
      files: aFiles.map((f) => f.filePath),
    });
    variants.push({
      label: bLabel,
      count: bFiles.length,
      percentage: bPct,
      isCanonical: canonicalLabel === bLabel,
      files: bFiles.map((f) => f.filePath),
    });
    return variants;
  }
  if (aFiles.length > 0) {
    variants.push({
      label: aLabel,
      count: aFiles.length,
      percentage: 100,
      isCanonical: canonicalLabel === aLabel,
      files: aFiles.map((f) => f.filePath),
    });
  }
  if (bFiles.length > 0) {
    variants.push({
      label: bLabel,
      count: bFiles.length,
      percentage: 100,
      isCanonical: canonicalLabel === bLabel,
      files: bFiles.map((f) => f.filePath),
    });
  }
  return variants;
}

function createDriftMetricAndFindings(opts: {
  id: string;
  ruleId: string;
  ruleName: string;
  name: string;
  description: string;
  aLabel: string;
  aOccurrences: StyleOccurrence[];
  bLabel: string;
  bOccurrences: StyleOccurrence[];
  canonicalLabel: string;
  hasClearRepoBaseline: boolean;
  /** True when the repo has >=5 baseline samples AND genuinely uses both styles (mixed baseline) */
  isEstablishedMixedRepo?: boolean;
  /** Optional filter to exempt valid cross-zone occurrences (e.g. modern standalone inside an NgModule repo) */
  isExemptOutlier?: (occ: StyleOccurrence) => boolean;
  repoBaseline: string;
  suggestionTemplate: (outlierLabel: string, canonicalLabel: string) => string;
  runId: string;
  unitByFile: Map<string, string>;
  filesByPath: Map<string, ParsedFileDiff>;
  rule?: ReviewRule;
  /** Optional predicate: returns true if a dedicated AST rule already emits a finding on this exact occurrence */
  isCoveredByAstRule?: (occ: StyleOccurrence) => boolean;
}): { metric: ConsistencyMetric | null; findings: Finding[] } {
  const matchesOccurrenceGlob = (o: StyleOccurrence): boolean => {
    if (!opts.rule) return true;
    const globs = opts.rule.globs ?? [];
    // Inline `@Component({ template })` in `.component.ts` / `.ts` must match `drift-template-control-flow`
    // consistently between `consistencyMetrics` and emitted `findings` even when default rule globs list `**/*.html`!
    const effectiveGlobs =
      o.isInlineTemplate &&
      opts.ruleId === 'drift-template-control-flow' &&
      globs.some((g) => g.toLowerCase().endsWith('.html'))
        ? Array.from(
            new Set([
              ...globs,
              ...globs
                .filter((g) => g.toLowerCase().endsWith('.html'))
                .flatMap((g) => [
                  g.replace(/\.html$/i, '.component.ts'),
                  g.replace(/\.html$/i, '.ts'),
                ]),
            ]),
          )
        : globs;
    return matchesRuleGlobs(o.filePath, effectiveGlobs, opts.rule.excludeGlobs);
  };

  // Scope BOTH variants and outliers consistently by rule globs so chart percentages and driftScore never contradict!
  const scopedA = opts.rule ? opts.aOccurrences.filter(matchesOccurrenceGlob) : opts.aOccurrences;
  const scopedB = opts.rule ? opts.bOccurrences.filter(matchesOccurrenceGlob) : opts.bOccurrences;
  const total = scopedA.length + scopedB.length;
  if (total === 0) return { metric: null, findings: [] };

  const variants = buildVariants(
    opts.aLabel,
    scopedA,
    opts.bLabel,
    scopedB,
    opts.canonicalLabel,
  );

  const rawOutliers = opts.canonicalLabel === opts.aLabel ? scopedB : scopedA;
  const outliers = opts.isExemptOutlier
    ? rawOutliers.filter((o) => o.isMixedInFile || !opts.isExemptOutlier!(o))
    : rawOutliers;
  const outlierLabel = opts.canonicalLabel === opts.aLabel ? opts.bLabel : opts.aLabel;

  // Include intra-file mixed occurrences as outliers even when repo baseline is `'mixed'` (S1-C4-18)
  const mixedInCanonical = (opts.canonicalLabel === opts.aLabel ? scopedA : scopedB).filter(
    (o) => o.isMixedInFile,
  );
  const mixedInOutliers = outliers.filter((o) => o.isMixedInFile);

  const hasIntraPrSplit = scopedA.length > 0 && scopedB.length > 0;
  // When a repo has an ESTABLISHED mixed baseline (>=5 samples with neither style dominant),
  // only flag files that mix both styles within the SAME file — never invent a mandatory single style!
  const effectiveOutliers =
    opts.hasClearRepoBaseline || (hasIntraPrSplit && !opts.isEstablishedMixedRepo)
      ? [...outliers, ...mixedInCanonical]
      : [...mixedInOutliers, ...mixedInCanonical];

  if (opts.rule && !opts.rule.enabled) {
    return {
      metric: {
        id: opts.id,
        name: opts.name,
        description: opts.description,
        canonicalLabel: opts.canonicalLabel,
        repoBaseline: opts.repoBaseline,
        variants,
        outlierFiles: [],
        driftScore: 0,
      },
      findings: [],
    };
  }

  const buildFindingForOccurrence = (o: StyleOccurrence): Finding => {
    const targetLabel = o.preferredTargetLabel ?? opts.canonicalLabel;
    return {
      id: `drift-${opts.id}-${opts.runId}-${o.filePath}-${o.line}`,
      runId: opts.runId,
      unitId: opts.unitByFile.get(o.filePath) ?? o.filePath,
      filePath: o.filePath,
      line: o.line,
      side: 'RIGHT',
      category: 'consistency',
      severity: opts.rule?.severity ?? 'medium',
      source: 'ast-100',
      ruleId: opts.ruleId,
      ruleName: opts.rule?.name ?? opts.ruleName,
      title: o.isMixedInFile
        ? `Lệch chuẩn ${opts.name}: trộn cả hai phong cách trong cùng một file`
        : `Lệch chuẩn ${opts.name}: dùng ${outlierLabel} thay vì ${targetLabel}`,
      message: o.isMixedInFile
        ? o.preferredTargetLabel && o.preferredTargetLabel !== opts.canonicalLabel
          ? `File thuộc vùng standalone nhưng đang trộn lẫn cả \`${opts.aLabel}\` và \`${opts.bLabel}\` trong cùng một file. Nên đồng nhất về \`${targetLabel}\` trong vùng standalone.`
          : `File đang trộn lẫn cả \`${opts.aLabel}\` và \`${opts.bLabel}\` trong cùng một file (Repo baseline: ${opts.repoBaseline}). Nên chuẩn hóa về một phong cách \`${targetLabel}\`.`
        : `File đang dùng \`${outlierLabel}\` trong khi chuẩn của dự án/PR là \`${targetLabel}\` (Repo baseline: ${opts.repoBaseline}). Sự thiếu đồng nhất này thường xuất hiện khi code qua nhiều phiên làm việc khác nhau.`,
      suggestion: opts.suggestionTemplate(outlierLabel, targetLabel),
      codeSnippet: o.snippet,
      decision: 'pending',
      verified: true,
      confidence: 1.0,
      ...(opts.rule?.mode === 'shadow' ? { shadow: true } : {}),
    };
  };

  // Reconcile inline ignores (`prism-ignore-next-line` / `prism-ignore-file`) BEFORE computing
  // `metric.outlierFiles` and `metric.driftScore` so ignored lines never inflate drift metrics!
  const probeFindings = effectiveOutliers.map(buildFindingForOccurrence);
  const nonIgnoredProbes = stripInlineIgnoredFindings(probeFindings, opts.filesByPath);
  const nonIgnoredKeys = new Set(nonIgnoredProbes.map((f) => `${f.filePath}\0${f.line}`));
  const activeOutliers = effectiveOutliers.filter((o) =>
    nonIgnoredKeys.has(`${o.filePath}\0${o.line}`),
  );

  const isShadow = opts.rule?.mode === 'shadow';
  const driftScore =
    !isShadow && total > 0 ? Math.min(100, Math.round((activeOutliers.length / total) * 100)) : 0;

  const metric: ConsistencyMetric = {
    id: opts.id,
    name: opts.name,
    description: opts.description,
    canonicalLabel: opts.canonicalLabel,
    repoBaseline: opts.repoBaseline,
    variants,
    outlierFiles: isShadow ? [] : activeOutliers.map((o) => o.filePath),
    driftScore,
  };

  // Avoid emitting a duplicate drift finding when an ENFORCED dedicated AST rule already covers the exact same line (S2-C3-NEW-05)
  const emittedOutliers = opts.isCoveredByAstRule
    ? activeOutliers.filter((o) => !opts.isCoveredByAstRule!(o))
    : activeOutliers;

  const findings: Finding[] = emittedOutliers.map(buildFindingForOccurrence);

  return { metric, findings };
}

export function analyzeConsistencyDrift(
  files: ParsedFileDiff[],
  dna: RepoDNA,
  runId: string,
  unitByFile: Map<string, string>,
  sourceFileCache?: Map<string, ts.SourceFile>,
  rules?: ReviewRule[],
): { metrics: ConsistencyMetric[]; findings: Finding[] } {
  const gp = dna.goldenPatterns;
  const stats = gp.stats;
  const ruleById = new Map<string, ReviewRule>((rules ?? []).map((r) => [r.id, r]));
  const filesByPath = new Map<string, ParsedFileDiff>();
  for (const f of files) {
    filesByPath.set(f.path.replace(/\\/g, '/').replace(/^\.\//, ''), f);
  }

  // Buckets (pure A, pure B, and intra-file mixed pairs — mixed pairs are assigned to non-canonical bucket!)
  const diInject: StyleOccurrence[] = [];
  const diCtor: StyleOccurrence[] = [];
  const diMixed: MixedPairOccurrence[] = [];

  const stateSignals: StyleOccurrence[] = [];
  const stateRxjs: StyleOccurrence[] = [];
  const stateMixed: MixedPairOccurrence[] = [];

  const cfModern: StyleOccurrence[] = [];
  const cfLegacy: StyleOccurrence[] = [];
  const cfMixed: MixedPairOccurrence[] = [];

  const cdOnPush: StyleOccurrence[] = [];
  const cdDefault: StyleOccurrence[] = [];

  const httpWrapper: StyleOccurrence[] = [];
  const httpDirect: StyleOccurrence[] = [];

  const baseApiName = gp.baseApiServiceName;
  const angular19DefaultStandalone =
    gp.angularMajorVersion !== undefined && gp.angularMajorVersion >= 19;

  // Pre-pass: detect standalone vs NgModule components, their paired HTML templates, and standalone subtrees
  // purely from source structure (works for ANY Angular project without hardcoding folder names!).
  const fileStandaloneStatus = new Map<string, 'standalone' | 'ngmodule'>();
  const templateStandaloneStatus = new Map<string, 'standalone' | 'ngmodule'>();
  const standaloneDirCounts = new Map<string, number>();
  const ngModuleDirSet = new Set<string>();

  const recordDirStatus = (filePath: string, status: 'standalone' | 'ngmodule'): void => {
    const dir = path.posix.dirname(filePath);
    const parts = dir.split('/').filter(Boolean);
    // Record the component's directory and up to 2 ancestor feature directories (excluding generic roots)
    for (let len = parts.length; len >= Math.max(1, parts.length - 2); len--) {
      const candidate = parts.slice(0, len).join('/');
      const leaf = parts[len - 1]?.toLowerCase() ?? '';
      if (GENERIC_NON_FEATURE_DIRS.has(leaf)) continue;
      if (status === 'standalone') {
        standaloneDirCounts.set(candidate, (standaloneDirCounts.get(candidate) ?? 0) + 1);
      } else {
        ngModuleDirSet.add(candidate);
      }
    }
  };

  for (const file of files) {
    if (file.status === 'deleted' || file.isNoise || file.isBinary || !file.newContent) continue;
    const norm = file.path.replace(/\\/g, '/').replace(/^\.\//, '');
    if (!norm.endsWith('.ts') || norm.endsWith('.spec.ts') || norm.endsWith('.test.ts')) continue;
    const sf = getOrParseSourceFile(file.path, file.newContent, sourceFileCache);
    const info = detectStandaloneInfoForSourceFile(sf, norm, angular19DefaultStandalone);
    if (info.status) {
      fileStandaloneStatus.set(norm, info.status);
      recordDirStatus(norm, info.status);
      for (const tplPath of info.templateUrls) {
        templateStandaloneStatus.set(tplPath, info.status);
      }
      if (norm.endsWith('.component.ts')) {
        const siblingHtml = norm.replace(/\.component\.ts$/i, '.component.html');
        if (!templateStandaloneStatus.has(siblingHtml)) {
          templateStandaloneStatus.set(siblingHtml, info.status);
        }
      }
    }
  }

  const standaloneSubtrees = new Set<string>();
  for (const [dir, count] of standaloneDirCounts.entries()) {
    if (count >= 2 && !ngModuleDirSet.has(dir)) {
      standaloneSubtrees.add(dir);
    }
  }

  const isPathInStandaloneZone = (rawPath: string): boolean => {
    const norm = rawPath.replace(/\\/g, '/').replace(/^\.\//, '');
    const explicit = fileStandaloneStatus.get(norm) ?? templateStandaloneStatus.get(norm);
    if (explicit === 'standalone') return true;
    if (explicit === 'ngmodule') return false;
    for (const root of standaloneSubtrees) {
      if (norm === root || norm.startsWith(`${root}/`)) {
        return true;
      }
    }
    return false;
  };

  const findTouchedControlFlowInTemplate = (
    file: ParsedFileDiff,
    addedLines: Set<number>,
    rawTemplate: string,
    baseLineOffset = 0,
  ): { modernLine: number | null; legacyLine: number | null } => {
    const { modernLines, legacyLines } = findTemplateControlFlowLines(rawTemplate);
    let modernLine: number | null = null;
    let legacyLine: number | null = null;

    for (const relLine of modernLines) {
      const lineNum = relLine + baseLineOffset;
      if (findFirstTouchedLineInRange(file, addedLines, lineNum) !== null) {
        modernLine = lineNum;
        break;
      }
    }
    for (const relLine of legacyLines) {
      const lineNum = relLine + baseLineOffset;
      if (findFirstTouchedLineInRange(file, addedLines, lineNum) !== null) {
        legacyLine = lineNum;
        break;
      }
    }
    return { modernLine, legacyLine };
  };

  const recordControlFlowForFile = (
    filePath: string,
    rawContentLines: string[],
    modernLine: number | null,
    legacyLine: number | null,
    isInlineTemplate = false,
    isStandaloneZone = false,
  ): void => {
    if (legacyLine !== null && modernLine !== null) {
      cfMixed.push({
        filePath,
        aLine: modernLine,
        bLine: legacyLine,
        aSnippet: getSnippet(rawContentLines, modernLine),
        bSnippet: getSnippet(rawContentLines, legacyLine),
        ...(isInlineTemplate ? { isInlineTemplate: true } : {}),
        ...(isStandaloneZone ? { isStandaloneZone: true } : {}),
      });
    } else if (legacyLine !== null) {
      cfLegacy.push({
        filePath,
        line: legacyLine,
        snippet: getSnippet(rawContentLines, legacyLine),
        ...(isInlineTemplate ? { isInlineTemplate: true } : {}),
        ...(isStandaloneZone ? { isStandaloneZone: true } : {}),
      });
    } else if (modernLine !== null) {
      cfModern.push({
        filePath,
        line: modernLine,
        snippet: getSnippet(rawContentLines, modernLine),
        ...(isInlineTemplate ? { isInlineTemplate: true } : {}),
        ...(isStandaloneZone ? { isStandaloneZone: true } : {}),
      });
    }
  };

  for (const file of files) {
    if (file.status === 'deleted' || file.isNoise || file.isBinary) continue;
    if (!file.newContent) continue;

    const addedLines = getAddedLineSet(file);
    const fileInStandaloneZone = isPathInStandaloneZone(file.path);

    // HTML templates -> control flow drift via `@angular/compiler` (ignores comments, text, attributes!)
    if (file.path.endsWith('.html')) {
      const rawLines = file.newContent.split('\n');
      const { modernLine, legacyLine } = findTouchedControlFlowInTemplate(
        file,
        addedLines,
        file.newContent,
        0,
      );
      recordControlFlowForFile(
        file.path,
        rawLines,
        modernLine,
        legacyLine,
        false,
        fileInStandaloneZone,
      );
      continue;
    }

    // TypeScript files (skip specs)
    if (
      !file.path.endsWith('.ts') ||
      file.path.endsWith('.spec.ts') ||
      file.path.endsWith('.test.ts')
    ) {
      continue;
    }

    const content = file.newContent;
    const contentLines = content.split('\n');
    const sf = getOrParseSourceFile(file.path, content, sourceFileCache);
    const hasDeletedCd = file.status === 'modified' && fileHasDeletedChangeDetection(file);

    let injectLine: number | null = null;
    let ctorDiLine: number | null = null;
    let signalLine: number | null = null;
    let subjectLine: number | null = null;
    let onPushLine: number | null = null;
    let defaultCdLine: number | null = null;
    let baseApiLine: number | null = null;
    let directHttpLine: number | null = null;
    let directHttpInComponent = false;
    let isBaseApiOrInterceptor = /\.interceptor\.ts$/i.test(file.path);
    let fileHasAbstractBaseClass = /\.base\.ts$/i.test(file.path);
    let fileHasComponentClass = false;
    let inlineModernLine: number | null = null;
    let inlineLegacyLine: number | null = null;
    let fileHasAngularContext = sf.statements.some(
      (s) =>
        ts.isImportDeclaration(s) &&
        ts.isStringLiteral(s.moduleSpecifier) &&
        s.moduleSpecifier.text.startsWith('@angular/'),
    );

    const visit = (node: ts.Node): void => {
      // Recognize Angular 15–20 functional HttpInterceptorFn declarations (type annotations, satisfies/as, param signatures)
      if (
        ((ts.isVariableDeclaration(node) ||
          ts.isPropertyDeclaration(node) ||
          ts.isParameter(node)) &&
          node.type &&
          HTTP_INTERCEPTOR_FN_TYPE_RE.test(node.type.getText(sf))) ||
        ((ts.isAsExpression(node) ||
          ts.isSatisfiesExpression(node) ||
          ts.isTypeAssertionExpression(node)) &&
          HTTP_INTERCEPTOR_FN_TYPE_RE.test(node.type.getText(sf))) ||
        ((ts.isFunctionDeclaration(node) ||
          ts.isArrowFunction(node) ||
          ts.isFunctionExpression(node) ||
          ts.isMethodDeclaration(node)) &&
          isHttpInterceptorCallable(node.parameters, node.type, sf))
      ) {
        isBaseApiOrInterceptor = true;
      }

      if (ts.isClassDeclaration(node)) {
        const clsName = node.name?.text ?? '';
        const angularDecorators = getAngularDecoratorNames(node, sf);
        const isAngularClass = angularDecorators.size > 0;
        if (isAngularClass) fileHasAngularContext = true;
        const isComponent = angularDecorators.has('Component');
        if (isComponent) fileHasComponentClass = true;
        const isAbstract =
          ts.canHaveModifiers(node) &&
          Boolean(ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.AbstractKeyword));
        if (isAbstract) fileHasAbstractBaseClass = true;

        if (
          (baseApiName && clsName === baseApiName) ||
          ((isAngularClass || isAbstract) && HTTP_WRAPPER_NAME_RE.test(clsName))
        ) {
          isBaseApiOrInterceptor = true;
        }

        // Duck-typed Angular HttpInterceptor class (e.g. extending a base interceptor without explicit `implements HttpInterceptor`)
        for (const member of node.members) {
          if (
            ts.isMethodDeclaration(member) &&
            ts.isIdentifier(member.name) &&
            member.name.text === 'intercept' &&
            isHttpInterceptorCallable(member.parameters, member.type, sf)
          ) {
            isBaseApiOrInterceptor = true;
          }
        }

        // Inspect heritageClauses: `extends BaseApiService`, `extends *Interceptor`, and `implements HttpInterceptor` (S1-C4-20, K4-P2-18)
        let extendsHttpWrapper = false;
        if (node.heritageClauses) {
          for (const clause of node.heritageClauses) {
            for (const exprWithArgs of clause.types) {
              const parentTypeName = exprWithArgs.expression.getText(sf);
              if (clause.token === ts.SyntaxKind.ExtendsKeyword) {
                if (/Interceptor$/i.test(parentTypeName)) {
                  isBaseApiOrInterceptor = true;
                } else if (
                  (baseApiName && parentTypeName === baseApiName) ||
                  HTTP_WRAPPER_NAME_RE.test(parentTypeName)
                ) {
                  extendsHttpWrapper = true;
                  const hRange = getNodeLineRange(sf, exprWithArgs);
                  const touched = findFirstTouchedLineInRange(
                    file,
                    addedLines,
                    hRange.start,
                    hRange.end,
                  );
                  if (touched !== null) {
                    baseApiLine ??= touched;
                  }
                }
              } else if (clause.token === ts.SyntaxKind.ImplementsKeyword) {
                if (/HttpInterceptor/i.test(parentTypeName)) {
                  isBaseApiOrInterceptor = true;
                }
              }
            }
          }
        }

        // Check @Component changeDetection & inline template (only touched decorator/CD on modified files)
        if (ts.canHaveDecorators(node)) {
          const decs = ts.getDecorators(node) ?? [];
          for (const dec of decs) {
            if (!ts.isCallExpression(dec.expression)) continue;
            const decExpr = dec.expression.expression;
            const decName = ts.isIdentifier(decExpr)
              ? decExpr.text
              : ts.isPropertyAccessExpression(decExpr)
                ? decExpr.name.text
                : decExpr.getText(sf);
            if (decName !== 'Component') continue;
            const range = getNodeLineRange(sf, dec);
            const arg = dec.expression.arguments[0];
            if (arg && ts.isObjectLiteralExpression(arg)) {
              // Inline template control-flow drift check (aggregated once per file!)
              const tplProp = arg.properties.find(
                (p) =>
                  (ts.isPropertyAssignment(p) &&
                    p.name.getText(sf).replace(/^['"]|['"]$/g, '') === 'template') ||
                  (ts.isShorthandPropertyAssignment(p) && p.name.text === 'template'),
              );
              if (tplProp) {
                let tplExpr: ts.Expression | undefined = ts.isPropertyAssignment(tplProp)
                  ? unwrapTsExpr(tplProp.initializer)
                  : resolveTopLevelVarInitNode(sf, 'template');
                if (tplExpr && ts.isIdentifier(tplExpr)) {
                  tplExpr = resolveTopLevelVarInitNode(sf, tplExpr.text);
                }
                if (tplExpr) {
                  tplExpr = unwrapTsExpr(tplExpr);
                }
                if (
                  tplExpr &&
                  (ts.isNoSubstitutionTemplateLiteral(tplExpr) || ts.isStringLiteral(tplExpr))
                ) {
                  const tplStart = sf.getLineAndCharacterOfPosition(tplExpr.getStart(sf)).line + 1;
                  const cf = findTouchedControlFlowInTemplate(
                    file,
                    addedLines,
                    tplExpr.text,
                    tplStart - 1,
                  );
                  if (inlineModernLine === null && cf.modernLine !== null) {
                    inlineModernLine = cf.modernLine;
                  }
                  if (inlineLegacyLine === null && cf.legacyLine !== null) {
                    inlineLegacyLine = cf.legacyLine;
                  }
                }
              }

              const cdProp = arg.properties.find(
                (p) =>
                  (ts.isPropertyAssignment(p) &&
                    p.name.getText(sf).replace(/^['"]|['"]$/g, '') === 'changeDetection') ||
                  (ts.isShorthandPropertyAssignment(p) && p.name.text === 'changeDetection'),
              );

              // On modified files, only report CD if `@Component` itself was newly added,
              // `changeDetection` property was edited, or `changeDetection` was deleted (don't blame untouched Default CD when editing only `imports`!)
              let cdReportLine: number | null = null;
              if (file.status === 'added') {
                cdReportLine = cdProp ? getLine(sf, cdProp) : range.start;
              } else if (cdProp) {
                const cdRange = getNodeLineRange(sf, cdProp);
                cdReportLine = findFirstTouchedCodeLineInRange(
                  file,
                  addedLines,
                  contentLines,
                  cdRange.start,
                  cdRange.end,
                );
              } else if (addedLines.has(range.start) || hasDeletedCd) {
                cdReportLine = findFirstTouchedCodeLineInRange(
                  file,
                  addedLines,
                  contentLines,
                  range.start,
                  range.end,
                );
              }

              if (cdReportLine !== null) {
                let isOnPush = false;
                if (cdProp) {
                  if (ts.isPropertyAssignment(cdProp)) {
                    isOnPush = isOnPushExpression(cdProp.initializer, sf);
                  } else if (ts.isShorthandPropertyAssignment(cdProp)) {
                    const resolvedInit = resolveTopLevelVarInitNode(sf, 'changeDetection');
                    isOnPush = resolvedInit ? isOnPushExpression(resolvedInit, sf) : false;
                  }
                }
                if (isOnPush) {
                  onPushLine ??= cdReportLine;
                } else {
                  defaultCdLine ??= cdReportLine;
                }
              }
            }
          }
        }

        // Check constructor DI ONLY on Angular-decorated classes (never plain TS utility/DTO/Error classes — S1-C4-19)
        if (isAngularClass) {
          for (const member of node.members) {
            if (ts.isConstructorDeclaration(member) && member.parameters.length > 0) {
              const ctorLine = getLine(sf, member);
              const lastParamEnd = getNodeLineRange(
                sf,
                member.parameters[member.parameters.length - 1],
              ).end;
              const hasDiParam = member.parameters.some(
                (p) =>
                  p.type !== undefined ||
                  (ts.canHaveModifiers(p) &&
                    ts.getModifiers(p)?.some(
                      (m) =>
                        m.kind === ts.SyntaxKind.PrivateKeyword ||
                        m.kind === ts.SyntaxKind.PublicKeyword ||
                        m.kind === ts.SyntaxKind.ProtectedKeyword ||
                        m.kind === ts.SyntaxKind.ReadonlyKeyword,
                    )),
              );
              const touchedCtorLine = findFirstTouchedLineInRange(
                file,
                addedLines,
                ctorLine,
                lastParamEnd,
              );
              if (hasDiParam && touchedCtorLine !== null) {
                ctorDiLine ??= touchedCtorLine;
              }
              for (const p of member.parameters) {
                const pRange = getNodeLineRange(sf, p);
                const touchedParamLine = findFirstTouchedLineInRange(
                  file,
                  addedLines,
                  pRange.start,
                  pRange.end,
                );
                if (touchedParamLine === null) continue;
                const typeText = p.type?.getText(sf) ?? '';
                if (typeText === 'HttpClient') {
                  // Do NOT flag `constructor(http: HttpClient) { super(http); }` when class `extends BaseApiService` (S1-C4-20)
                  if (!extendsHttpWrapper) {
                    if (directHttpLine === null) {
                      directHttpLine = touchedParamLine;
                      directHttpInComponent = isComponent;
                    }
                  }
                } else if (
                  (baseApiName && typeText === baseApiName) ||
                  HTTP_WRAPPER_NAME_RE.test(typeText)
                ) {
                  baseApiLine ??= touchedParamLine;
                }
              }
            }
          }
        }
      }

      if (ts.isCallExpression(node)) {
        const range = getNodeLineRange(sf, node);
        const touchedLine = findFirstTouchedLineInRange(file, addedLines, range.start, range.end);
        if (touchedLine !== null) {
          const callee = node.expression.getText(sf);
          if (callee === 'inject' && fileHasAngularContext) {
            // Skip `inject()` inside functional guards/interceptors/resolvers (`CanActivateFn`, `HttpInterceptorFn`, etc.)
            // where constructor DI is syntactically impossible!
            const inFunctionalDi = isInsideFunctionalAngularDi(node, sf);
            if (!inFunctionalDi) {
              injectLine ??= touchedLine;
            }
            const firstArg = node.arguments[0]?.getText(sf) ?? '';
            if (firstArg === 'HttpClient') {
              // Check whether enclosing class extends BaseApiService / HTTP wrapper (symmetrical with constructor DI)
              let anc: ts.Node | undefined = node.parent;
              while (anc && !ts.isClassDeclaration(anc)) anc = anc.parent;
              const ancExtendsHttpWrapper = Boolean(
                anc && classExtendsHttpWrapper(anc, sf, baseApiName),
              );
              if (ancExtendsHttpWrapper) {
                baseApiLine ??= touchedLine;
              } else if (!inFunctionalDi && directHttpLine === null) {
                directHttpLine = touchedLine;
                directHttpInComponent = Boolean(
                  anc && getAngularDecoratorNames(anc, sf).has('Component'),
                );
              }
            } else if (
              (baseApiName && firstArg === baseApiName) ||
              HTTP_WRAPPER_NAME_RE.test(firstArg)
            ) {
              baseApiLine ??= touchedLine;
            }
          } else if (
            fileHasAngularContext &&
            (callee === 'signal' ||
              callee === 'computed' ||
              callee === 'input' ||
              callee === 'input.required' ||
              callee === 'output' ||
              callee === 'model' ||
              callee === 'model.required' ||
              callee === 'linkedSignal' ||
              callee === 'toSignal' ||
              callee === 'resource' ||
              callee === 'rxResource' ||
              callee === 'httpResource')
          ) {
            signalLine ??= touchedLine;
          }
        }
      }

      if (ts.isNewExpression(node)) {
        const range = getNodeLineRange(sf, node);
        const touchedLine = findFirstTouchedLineInRange(file, addedLines, range.start, range.end);
        if (touchedLine !== null) {
          const exprText = node.expression.getText(sf);
          // Flag BehaviorSubject as stateful RxJS drift; only flag ReplaySubject inside @Component classes
          // (in services, ReplaySubject is typically an async multicast/dedupe stream that signal() cannot replace!).
          if (exprText === 'BehaviorSubject') {
            subjectLine ??= touchedLine;
          } else if (exprText === 'ReplaySubject' && fileHasComponentClass) {
            subjectLine ??= touchedLine;
          }
        }
      }

      ts.forEachChild(node, visit);
    };

    visit(sf);

    // Record inline template control-flow ONCE per TS file (prevents duplicate entries for multi-component files!)
    if (inlineModernLine !== null || inlineLegacyLine !== null) {
      recordControlFlowForFile(
        file.path,
        contentLines,
        inlineModernLine,
        inlineLegacyLine,
        true,
        fileInStandaloneZone,
      );
    }

    // Record DI style
    if (ctorDiLine !== null && injectLine === null) {
      diCtor.push({
        filePath: file.path,
        line: ctorDiLine,
        snippet: getSnippet(contentLines, ctorDiLine),
        ...(fileInStandaloneZone ? { isStandaloneZone: true } : {}),
        ...(fileHasAbstractBaseClass ? { isAbstractBaseClass: true } : {}),
      });
    } else if (injectLine !== null && ctorDiLine === null) {
      diInject.push({
        filePath: file.path,
        line: injectLine,
        snippet: getSnippet(contentLines, injectLine),
        ...(fileInStandaloneZone ? { isStandaloneZone: true } : {}),
        ...(fileHasAbstractBaseClass ? { isAbstractBaseClass: true } : {}),
      });
    } else if (injectLine !== null && ctorDiLine !== null) {
      diMixed.push({
        filePath: file.path,
        aLine: injectLine,
        bLine: ctorDiLine,
        aSnippet: getSnippet(contentLines, injectLine),
        bSnippet: getSnippet(contentLines, ctorDiLine),
        ...(fileInStandaloneZone ? { isStandaloneZone: true } : {}),
        ...(fileHasAbstractBaseClass ? { isAbstractBaseClass: true } : {}),
      });
    }

    // Record State style
    if (subjectLine !== null && signalLine === null) {
      stateRxjs.push({ filePath: file.path, line: subjectLine, snippet: getSnippet(contentLines, subjectLine) });
    } else if (signalLine !== null && subjectLine === null) {
      stateSignals.push({ filePath: file.path, line: signalLine, snippet: getSnippet(contentLines, signalLine) });
    } else if (signalLine !== null && subjectLine !== null) {
      stateMixed.push({
        filePath: file.path,
        aLine: signalLine,
        bLine: subjectLine,
        aSnippet: getSnippet(contentLines, signalLine),
        bSnippet: getSnippet(contentLines, subjectLine),
      });
    }

    // Record Change Detection
    if (defaultCdLine !== null) {
      cdDefault.push({
        filePath: file.path,
        line: defaultCdLine,
        snippet: getSnippet(contentLines, defaultCdLine),
        ...(fileInStandaloneZone ? { isStandaloneZone: true } : {}),
      });
    } else if (onPushLine !== null) {
      cdOnPush.push({
        filePath: file.path,
        line: onPushLine,
        snippet: getSnippet(contentLines, onPushLine),
        ...(fileInStandaloneZone ? { isStandaloneZone: true } : {}),
      });
    }

    // Record HTTP Layer (exclude BaseApiService / HttpInterceptor / HttpInterceptorFn definitions themselves)
    if (!isBaseApiOrInterceptor) {
      if (directHttpLine !== null) {
        httpDirect.push({
          filePath: file.path,
          line: directHttpLine,
          snippet: getSnippet(contentLines, directHttpLine),
          inComponentClass: directHttpInComponent,
        });
      } else if (baseApiLine !== null) {
        httpWrapper.push({
          filePath: file.path,
          line: baseApiLine,
          snippet: getSnippet(contentLines, baseApiLine),
        });
      }
    }
  }

  const metrics: ConsistencyMetric[] = [];
  const findings: Finding[] = [];

  const astOnPushRule = ruleById.get('ng-missing-onpush');
  const astDirectHttpRule = ruleById.get('ng-component-direct-http');

  // Helper to place intra-file mixed occurrences into the NON-canonical bucket so variants & driftScore never contradict!
  // For standalone files inside a legacy repo, align mixed files toward the modern pattern (`aLabel`) instead of downgrading.
  const assignMixedToNonCanonical = (
    mixedList: MixedPairOccurrence[],
    canonicalIsA: boolean,
    aBucket: StyleOccurrence[],
    bBucket: StyleOccurrence[],
    standalonePrefersA?: string,
  ): void => {
    for (const m of mixedList) {
      const targetIsA = canonicalIsA || Boolean(standalonePrefersA && m.isStandaloneZone);
      const preferredTargetLabel =
        standalonePrefersA && m.isStandaloneZone && !canonicalIsA ? standalonePrefersA : undefined;
      if (targetIsA) {
        bBucket.push({
          filePath: m.filePath,
          line: m.bLine,
          snippet: m.bSnippet,
          isMixedInFile: true,
          ...(m.isInlineTemplate ? { isInlineTemplate: true } : {}),
          ...(m.isStandaloneZone ? { isStandaloneZone: true } : {}),
          ...(m.isAbstractBaseClass ? { isAbstractBaseClass: true } : {}),
          ...(preferredTargetLabel ? { preferredTargetLabel } : {}),
        });
      } else {
        aBucket.push({
          filePath: m.filePath,
          line: m.aLine,
          snippet: m.aSnippet,
          isMixedInFile: true,
          ...(m.isInlineTemplate ? { isInlineTemplate: true } : {}),
          ...(m.isStandaloneZone ? { isStandaloneZone: true } : {}),
          ...(m.isAbstractBaseClass ? { isAbstractBaseClass: true } : {}),
        });
      }
    }
  };

  // 1. DI style
  const diCanonical =
    gp.diStyle === 'inject'
      ? 'inject()'
      : gp.diStyle === 'constructor'
        ? 'constructor DI'
        : diInject.length >= diCtor.length
          ? 'inject()'
          : 'constructor DI';
  assignMixedToNonCanonical(diMixed, diCanonical === 'inject()', diInject, diCtor, 'inject()');
  const diBaselineTotal = stats.injectCount + stats.constructorCount;
  const diResult = createDriftMetricAndFindings({
    id: 'di-style',
    ruleId: 'drift-di-style',
    ruleName: 'Không đồng nhất kiểu Dependency Injection (inject() vs constructor)',
    name: 'Kiểu Dependency Injection',
    description: 'So sánh việc dùng inject() hiện đại với constructor injection truyền thống.',
    aLabel: 'inject()',
    aOccurrences: diInject,
    bLabel: 'constructor DI',
    bOccurrences: diCtor,
    canonicalLabel: diCanonical,
    hasClearRepoBaseline: gp.diStyle !== 'mixed',
    isEstablishedMixedRepo: gp.diStyle === 'mixed' && diBaselineTotal >= 5,
    // In a legacy constructor-DI repo, pure `inject()` inside standalone components/zones or abstract base classes is valid!
    isExemptOutlier:
      diCanonical === 'constructor DI'
        ? (occ) => Boolean(occ.isStandaloneZone || occ.isAbstractBaseClass)
        : undefined,
    repoBaseline:
      gp.diStyle === 'mixed'
        ? diBaselineTotal < 5
          ? `Chưa đủ mẫu baseline (${stats.injectCount} inject / ${stats.constructorCount} constructor)`
          : `Hỗn hợp (${stats.injectCount} inject vs ${stats.constructorCount} constructor)`
        : `${gp.diStyle === 'inject' ? 'inject()' : 'constructor DI'} (${stats.injectCount} inject / ${stats.constructorCount} constructor)`,
    suggestionTemplate: (_outlier, canonical) =>
      canonical === 'inject()'
        ? 'Chuyển các dependency trong `constructor(...)` sang hàm `private readonly svc = inject(MyService);` để đồng nhất.'
        : 'Chuyển các lời gọi `inject(...)` sang `constructor(private readonly svc: MyService)` để đồng nhất với repo.',
    runId,
    unitByFile,
    filesByPath,
    rule: ruleById.get('drift-di-style'),
  });
  if (diResult.metric) metrics.push(diResult.metric);
  findings.push(...diResult.findings);

  // 2. State management style
  const stateCanonical =
    gp.stateStyle === 'signals'
      ? 'Signals'
      : gp.stateStyle === 'rxjs'
        ? 'BehaviorSubject / Subject'
        : stateSignals.length >= stateRxjs.length
          ? 'Signals'
          : 'BehaviorSubject / Subject';
  assignMixedToNonCanonical(stateMixed, stateCanonical === 'Signals', stateSignals, stateRxjs);
  const stateBaselineTotal = stats.signalsCount + stats.behaviorSubjectCount;
  const stateResult = createDriftMetricAndFindings({
    id: 'state-style',
    ruleId: 'drift-state-style',
    ruleName: 'Không đồng nhất quản lý state (Signals vs BehaviorSubject)',
    name: 'Quản lý State',
    description: 'So sánh việc quản lý state bằng Angular Signals với RxJS BehaviorSubject.',
    aLabel: 'Signals',
    aOccurrences: stateSignals,
    bLabel: 'BehaviorSubject / Subject',
    bOccurrences: stateRxjs,
    canonicalLabel: stateCanonical,
    hasClearRepoBaseline: gp.stateStyle !== 'mixed',
    isEstablishedMixedRepo: gp.stateStyle === 'mixed' && stateBaselineTotal >= 5,
    repoBaseline:
      gp.stateStyle === 'mixed'
        ? stateBaselineTotal < 5
          ? `Chưa đủ mẫu baseline (${stats.signalsCount} Signals / ${stats.behaviorSubjectCount} Subject)`
          : `Hỗn hợp (${stats.signalsCount} Signals vs ${stats.behaviorSubjectCount} Subject)`
        : `${gp.stateStyle === 'signals' ? 'Signals' : 'RxJS Subject'} (${stats.signalsCount} Signals / ${stats.behaviorSubjectCount} Subject)`,
    suggestionTemplate: (_outlier, canonical) =>
      canonical === 'Signals'
        ? 'Chuyển state cục bộ từ `BehaviorSubject` sang `signal()` và `computed()` để đồng nhất với kiến trúc Signals của dự án.'
        : 'Cân nhắc đồng nhất cách quản lý state theo chuẩn RxJS của dự án.',
    runId,
    unitByFile,
    filesByPath,
    rule: ruleById.get('drift-state-style'),
  });
  if (stateResult.metric) metrics.push(stateResult.metric);
  findings.push(...stateResult.findings);

  // 3. Control flow style
  const cfCanonical =
    gp.controlFlowStyle === 'modern-at'
      ? '@if / @for'
      : gp.controlFlowStyle === 'structural-star'
        ? '*ngIf / *ngFor'
        : cfModern.length >= cfLegacy.length
          ? '@if / @for'
          : '*ngIf / *ngFor';
  assignMixedToNonCanonical(cfMixed, cfCanonical === '@if / @for', cfModern, cfLegacy, '@if / @for');
  const cfBaselineTotal = stats.modernControlFlowCount + stats.legacyControlFlowCount;
  const cfResult = createDriftMetricAndFindings({
    id: 'control-flow',
    ruleId: 'drift-template-control-flow',
    ruleName: 'Trộn lẫn cú pháp template (@if/@for vs *ngIf/*ngFor)',
    name: 'Cú pháp Control Flow Template',
    description: 'So sánh cú pháp built-in control flow (@if/@for) với structural directives cũ (*ngIf/*ngFor).',
    aLabel: '@if / @for',
    aOccurrences: cfModern,
    bLabel: '*ngIf / *ngFor',
    bOccurrences: cfLegacy,
    canonicalLabel: cfCanonical,
    hasClearRepoBaseline: gp.controlFlowStyle !== 'mixed',
    isEstablishedMixedRepo: gp.controlFlowStyle === 'mixed' && cfBaselineTotal >= 5,
    // Standalone templates consistently using modern @if/@for/@switch should not be forced back to *ngIf/*ngFor!
    isExemptOutlier:
      cfCanonical === '*ngIf / *ngFor' ? (occ) => Boolean(occ.isStandaloneZone) : undefined,
    repoBaseline:
      gp.controlFlowStyle === 'mixed'
        ? cfBaselineTotal < 5
          ? `Chưa đủ mẫu baseline (${stats.modernControlFlowCount} @if/@for / ${stats.legacyControlFlowCount} *ngIf/*ngFor)`
          : `Hỗn hợp (${stats.modernControlFlowCount} @if/@for vs ${stats.legacyControlFlowCount} *ngIf/*ngFor)`
        : `${gp.controlFlowStyle === 'modern-at' ? '@if / @for' : '*ngIf / *ngFor'} (${stats.modernControlFlowCount} modern / ${stats.legacyControlFlowCount} legacy)`,
    suggestionTemplate: (_outlier, canonical) =>
      canonical === '@if / @for'
        ? 'Chuyển `*ngIf` / `*ngFor` sang cú pháp Angular mới `@if (...) { ... }` và `@for (item of items; track item.id) { ... }`.'
        : 'Đồng nhất cú pháp template với chuẩn `*ngIf` / `*ngFor` đang dùng trong dự án.',
    runId,
    unitByFile,
    filesByPath,
    rule: ruleById.get('drift-template-control-flow'),
  });
  if (cfResult.metric) metrics.push(cfResult.metric);
  findings.push(...cfResult.findings);

  // 4. Change Detection strategy (keep metric, skip duplicate finding ONLY when enforced ng-missing-onpush covers same line)
  const cdCanonical =
    gp.changeDetectionDefault === 'OnPush'
      ? 'OnPush'
      : gp.changeDetectionDefault === 'Default'
        ? 'Default'
        : cdOnPush.length >= cdDefault.length
          ? 'OnPush'
          : 'Default';
  const cdResult = createDriftMetricAndFindings({
    id: 'change-detection',
    ruleId: 'drift-change-detection',
    ruleName: 'Không đồng nhất ChangeDetectionStrategy (OnPush vs Default)',
    name: 'Change Detection Strategy',
    description: 'So sánh tỷ lệ Component khai báo ChangeDetectionStrategy.OnPush và Default.',
    aLabel: 'OnPush',
    aOccurrences: cdOnPush,
    bLabel: 'Default',
    bOccurrences: cdDefault,
    canonicalLabel: cdCanonical,
    hasClearRepoBaseline: gp.changeDetectionDefault !== 'mixed',
    isEstablishedMixedRepo: gp.changeDetectionDefault === 'mixed' && stats.totalComponents >= 5,
    // Standalone components adopting OnPush inside a legacy Default repo are an intentional improvement, not drift!
    isExemptOutlier:
      cdCanonical === 'Default' ? (occ) => Boolean(occ.isStandaloneZone) : undefined,
    repoBaseline:
      stats.totalComponents >= 5
        ? `${stats.onPushCount}/${stats.totalComponents} component dùng OnPush`
        : stats.totalComponents > 0
          ? `Chưa đủ mẫu baseline (${stats.onPushCount}/${stats.totalComponents} component dùng OnPush)`
          : 'Chưa đủ dữ liệu component',
    suggestionTemplate: (_outlier, canonical) =>
      canonical === 'OnPush'
        ? 'Thêm `changeDetection: ChangeDetectionStrategy.OnPush` vào decorator `@Component({...})` để đồng nhất và tối ưu hiệu năng.'
        : 'Đồng nhất chiến lược Change Detection theo chuẩn `ChangeDetectionStrategy.Default` của dự án (hoặc thống nhất toàn repo trước khi bật riêng lẻ).',
    runId,
    unitByFile,
    filesByPath,
    rule: ruleById.get('drift-change-detection'),
    isCoveredByAstRule:
      cdCanonical === 'OnPush' && astOnPushRule?.enabled && astOnPushRule.mode !== 'shadow'
        ? (occ) =>
            matchesRuleGlobs(
              occ.filePath.replace(/\\/g, '/').replace(/^\.\//, ''),
              astOnPushRule.globs ?? [],
              astOnPushRule.excludeGlobs,
            )
        : undefined,
  });
  if (cdResult.metric) metrics.push(cdResult.metric);
  findings.push(...cdResult.findings);

  // 5. HTTP layer (BaseApiService vs direct HttpClient; keep metric, skip duplicate finding ONLY when enforced ng-component-direct-http covers it)
  if (baseApiName || (httpWrapper.length > 0 && httpDirect.length > 0)) {
    const wrapperLabel = baseApiName ?? 'BaseApiService';
    const httpResult = createDriftMetricAndFindings({
      id: 'http-layer',
      ruleId: 'drift-http-layer',
      ruleName: `Không đồng nhất tầng gọi HTTP (${wrapperLabel} vs HttpClient trực tiếp)`,
      name: 'Tầng gọi HTTP API',
      description: `So sánh gọi API qua ${wrapperLabel} chuẩn của dự án với inject HttpClient trực tiếp.`,
      aLabel: wrapperLabel,
      aOccurrences: httpWrapper,
      bLabel: 'HttpClient trực tiếp',
      bOccurrences: httpDirect,
      canonicalLabel: wrapperLabel,
      hasClearRepoBaseline: Boolean(baseApiName),
      repoBaseline: baseApiName
        ? `Chuẩn hóa qua ${baseApiName}`
        : 'Gọi qua Service wrapper',
      suggestionTemplate: () =>
        `Inject và sử dụng \`${wrapperLabel}\` thay vì gọi \`HttpClient\` trực tiếp để đảm bảo logging, error handling và auth headers thống nhất.`,
      runId,
      unitByFile,
      filesByPath,
      rule: ruleById.get('drift-http-layer'),
      isCoveredByAstRule:
        astDirectHttpRule?.enabled && astDirectHttpRule.mode !== 'shadow'
          ? (occ) =>
              Boolean(occ.inComponentClass) &&
              matchesRuleGlobs(
                occ.filePath.replace(/\\/g, '/').replace(/^\.\//, ''),
                astDirectHttpRule.globs ?? [],
                astDirectHttpRule.excludeGlobs,
              )
          : undefined,
    });
    if (httpResult.metric) metrics.push(httpResult.metric);
    findings.push(...httpResult.findings);
  }

  return { metrics, findings };
}
