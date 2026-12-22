import path from 'node:path';
import ts from 'typescript';
import type {
  AngularUnit,
  FeatureCluster,
  ParsedFileDiff,
  ReadingChapterId,
  RiskTier,
} from '@prism/shared';

const RISK_ORDER: Record<RiskTier, number> = {
  critical: 4,
  high: 3,
  medium: 2,
  low: 1,
  noise: 0,
};

const CHAPTER_WEIGHT: Record<ReadingChapterId, number> = {
  contracts: 100,
  'core-services': 200,
  'routing-auth': 300,
  'ui-components': 400,
  'config-tests': 500,
};

const CONTRACTS_PATH_RE = /(constants?|models?|types?|interfaces?|enums?|dtos?)\//i;
const CORE_SERVICES_PATH_RE =
  /(core\/|shared\/(services|utils|helpers|pipes|directives)\/|services\/|stores?\/|state\/|\.controller\.ts$)/i;
const ROUTING_AUTH_PATH_RE = /(routes?|routing|guard|interceptor|auth)\./i;
const UI_COMPONENT_FILE_RE = /(\.component\.|\.directive\.|\.pipe\.|\.(html|scss|sass|css|less|tsx|jsx)$)/i;
const TEST_FILE_RE = /\.(spec|test)\.[a-z0-9]+$/i;

function isTestOnlyUnit(unit: AngularUnit): boolean {
  if (unit.files.length > 0) {
    return unit.files.every((f) => f.role === 'spec' || TEST_FILE_RE.test(f.path));
  }
  return TEST_FILE_RE.test(unit.basePath);
}

function countExternalBlastRadius(unit: AngularUnit): number {
  if (!unit.blastRadius || unit.blastRadius.length === 0) return 0;
  let count = 0;
  for (const caller of unit.blastRadius) {
    if (!caller.inPr) count++;
  }
  return count;
}

export function classifyReadingChapter(unit: AngularUnit): ReadingChapterId {
  if (
    unit.riskTier === 'noise' ||
    (unit.files.length > 0 && unit.files.every((f) => f.isNoise)) ||
    unit.kind === 'config' ||
    unit.kind === 'i18n' ||
    isTestOnlyUnit(unit)
  ) {
    return 'config-tests';
  }

  if (unit.kind === 'constant-file' || unit.kind === 'model-file') {
    return 'contracts';
  }
  if (unit.kind === 'service') {
    return 'core-services';
  }
  if (unit.kind === 'routing-auth') {
    return 'routing-auth';
  }
  if (unit.kind === 'component-triplet') {
    return 'ui-components';
  }

  const normalizedPaths = [
    unit.basePath.replace(/\\/g, '/'),
    ...unit.files.map((f) => f.path.replace(/\\/g, '/')),
  ];

  if (normalizedPaths.some((p) => CONTRACTS_PATH_RE.test(p))) {
    return 'contracts';
  }
  if (normalizedPaths.some((p) => CORE_SERVICES_PATH_RE.test(p))) {
    return 'core-services';
  }
  if (normalizedPaths.some((p) => ROUTING_AUTH_PATH_RE.test(p))) {
    return 'routing-auth';
  }
  if (
    normalizedPaths.some((p) => UI_COMPONENT_FILE_RE.test(p)) ||
    unit.files.some((f) => {
      if (
        f.role === 'component-ts' ||
        f.role === 'component-html' ||
        f.role === 'component-scss' ||
        f.role === 'directive' ||
        f.role === 'pipe'
      ) {
        return true;
      }
      const dec = inspectAngularTsDecorators(f).primaryDecorator;
      return dec === 'Component' || dec === 'Directive' || dec === 'Pipe';
    })
  ) {
    return 'ui-components';
  }

  return 'config-tests';
}

export function assignReadingOrder(units: AngularUnit[]): void {
  const reviewable: AngularUnit[] = [];

  for (const unit of units) {
    unit.readingChapter = classifyReadingChapter(unit);
    if (unit.riskTier === 'noise') {
      unit.readingOrder = undefined;
    } else {
      reviewable.push(unit);
    }
  }

  reviewable.sort((a, b) => {
    const aWeight = CHAPTER_WEIGHT[a.readingChapter ?? 'config-tests'];
    const bWeight = CHAPTER_WEIGHT[b.readingChapter ?? 'config-tests'];
    if (aWeight !== bWeight) return aWeight - bWeight;

    const aBlast = countExternalBlastRadius(a);
    const bBlast = countExternalBlastRadius(b);
    if (aBlast !== bBlast) return bBlast - aBlast;

    if (a.riskScore !== b.riskScore) return b.riskScore - a.riskScore;
    if (a.totalAdditions !== b.totalAdditions) return b.totalAdditions - a.totalAdditions;

    return (
      a.name.localeCompare(b.name) ||
      a.basePath.localeCompare(b.basePath) ||
      a.id.localeCompare(b.id)
    );
  });

  for (let i = 0; i < reviewable.length; i++) {
    reviewable[i].readingOrder = i + 1;
  }
}

function toPascalCase(str: string): string {
  return str
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('');
}

function getComponentBasePath(filePath: string): string | null {
  const match = filePath.match(/^(.+)\.component\.(ts|html|scss|css|sass|less|(?:spec|test)\.ts)$/i);
  return match ? match[1] : null;
}

const NON_COMPONENT_ANGULAR_SUFFIX_RE =
  /\.(?:service|guard|interceptor|directive|pipe|routes|routing|module|spec|test|controller|dto|entity|model|models|interface|const|constants|enum|types|type|config|util|utils|helper|helpers|store|state|facade|d)\.ts$/i;

const NON_COMPONENT_STEM_NAMES = new Set([
  'index',
  'main',
  '404',
  '500',
  'error',
  'styles',
  'style',
  'theme',
  'themes',
  'variables',
  'vars',
  'tokens',
  'mixins',
  'reset',
  'normalize',
  'global',
  'globals',
  'base',
  'typography',
  'colors',
  'palette',
  'layout',
  'favicon',
]);

const NON_COMPONENT_DIR_RE = /(?:^|\/)(?:public|assets|docs|e2e|styles|themes|tokens|storybook|stories)\//i;
const ANGULAR_APP_DIR_RE = /(?:^|\/)(?:src\/app|features|components|pages|shared|views)\//i;
const ANGULAR_TEMPLATE_SYNTAX_RE = /(?:\{\{[\s\S]*?\}\}|@(?:if|for|switch|defer|let)\s*\(|\*ng(?:If|For|Switch)\b|\[\(?[a-zA-Z0-9_.-]+\)?\]="|\([a-zA-Z0-9_.-]+\)=")/;
const FUNCTIONAL_ROUTING_AUTH_RE = /\b(?:CanActivateFn|CanActivateChildFn|CanDeactivateFn|CanMatchFn|CanLoadFn|ResolveFn|HttpInterceptorFn)\b/;

interface AngularTsDecoratorInfo {
  primaryDecorator: 'Component' | 'Injectable' | 'Directive' | 'Pipe' | 'NgModule' | null;
  companionRelPaths: string[];
  isFunctionalRoutingAuth: boolean;
}

function inspectAngularTsDecorators(file: ParsedFileDiff): AngularTsDecoratorInfo {
  const empty: AngularTsDecoratorInfo = {
    primaryDecorator: null,
    companionRelPaths: [],
    isFunctionalRoutingAuth: false,
  };
  const norm = file.path.replace(/\\/g, '/');
  if (!norm.endsWith('.ts') || TEST_FILE_RE.test(norm) || !file.newContent) return empty;

  const content = file.newContent;
  const hasPossibleDecorator = /@(?:Component|Injectable|Directive|Pipe|NgModule)\s*\(/.test(content);
  const hasPossibleFunctionalAuth = FUNCTIONAL_ROUTING_AUTH_RE.test(content);
  if (!hasPossibleDecorator && !hasPossibleFunctionalAuth) return empty;

  try {
    const sf = ts.createSourceFile(norm, content, ts.ScriptTarget.Latest, true);
    const dir = path.posix.dirname(norm);
    let primaryDecorator: AngularTsDecoratorInfo['primaryDecorator'] = null;
    const companionRelPaths: string[] = [];
    let isFunctionalRoutingAuth = false;

    const addRelUrl = (rawUrl: string): void => {
      const cleaned = rawUrl.trim();
      if (!cleaned) return;
      const joined =
        dir === '.'
          ? path.posix.normalize(cleaned)
          : path.posix.normalize(path.posix.join(dir, cleaned));
      companionRelPaths.push(joined);
    };

    for (const stmt of sf.statements) {
      if (ts.isClassDeclaration(stmt) && ts.canHaveDecorators(stmt)) {
        for (const dec of ts.getDecorators(stmt) ?? []) {
          if (!ts.isCallExpression(dec.expression)) continue;
          const expr = dec.expression.expression;
          const decName = ts.isIdentifier(expr)
            ? expr.text
            : ts.isPropertyAccessExpression(expr)
              ? expr.name.text
              : null;
          if (
            decName === 'Component' ||
            decName === 'Injectable' ||
            decName === 'Directive' ||
            decName === 'Pipe' ||
            decName === 'NgModule'
          ) {
            // Prioritize Component > Injectable > Directive > Pipe > NgModule
            if (!primaryDecorator || decName === 'Component') {
              primaryDecorator = decName;
            }
            if (decName === 'Component') {
              const arg = dec.expression.arguments[0];
              if (arg && ts.isObjectLiteralExpression(arg)) {
                for (const prop of arg.properties) {
                  if (!ts.isPropertyAssignment(prop)) continue;
                  const key = prop.name.getText(sf).replace(/^['"]|['"]$/g, '');
                  if (key === 'templateUrl' || key === 'styleUrl') {
                    if (
                      ts.isStringLiteral(prop.initializer) ||
                      ts.isNoSubstitutionTemplateLiteral(prop.initializer)
                    ) {
                      addRelUrl(prop.initializer.text);
                    }
                  } else if (key === 'styleUrls' && ts.isArrayLiteralExpression(prop.initializer)) {
                    for (const el of prop.initializer.elements) {
                      if (ts.isStringLiteral(el) || ts.isNoSubstitutionTemplateLiteral(el)) {
                        addRelUrl(el.text);
                      }
                    }
                  }
                }
              }
            }
          }
        }
      } else if (ts.isVariableStatement(stmt)) {
        for (const decl of stmt.declarationList.declarations) {
          if (decl.type && FUNCTIONAL_ROUTING_AUTH_RE.test(decl.type.getText(sf))) {
            isFunctionalRoutingAuth = true;
          }
        }
      }
    }

    return { primaryDecorator, companionRelPaths, isFunctionalRoutingAuth };
  } catch {
    return empty;
  }
}

function isModernAngularComponentTs(file: ParsedFileDiff): boolean {
  const norm = file.path.replace(/\\/g, '/');
  if (!norm.endsWith('.ts')) return false;
  if (getComponentBasePath(norm)) return false;
  if (NON_COMPONENT_ANGULAR_SUFFIX_RE.test(norm)) return false;
  if (!file.newContent) return false;
  return inspectAngularTsDecorators(file).primaryDecorator === 'Component';
}

function isComponentTsFile(file: ParsedFileDiff): boolean {
  if (file.role === 'component-ts') return true;
  const lower = file.path.toLowerCase();
  return lower.endsWith('.ts') && !TEST_FILE_RE.test(lower);
}

function isComponentHtmlFile(file: ParsedFileDiff): boolean {
  return file.role === 'component-html' || file.path.toLowerCase().endsWith('.html');
}

function isComponentStyleFile(file: ParsedFileDiff): boolean {
  if (file.role === 'component-scss') return true;
  return /\.(?:scss|css|sass|less)$/i.test(file.path);
}

function getReactComponentAnchorBase(filePath: string): string | null {
  const norm = filePath.replace(/\\/g, '/');
  if (TEST_FILE_RE.test(norm)) return null;
  const match = norm.match(/^(.+)\.(tsx|jsx)$/i);
  return match ? match[1] : null;
}

function getNestControllerBasePath(file: ParsedFileDiff): string | null {
  const norm = file.path.replace(/\\/g, '/');
  if (TEST_FILE_RE.test(norm)) return null;
  const match = norm.match(/^(.+)\.controller\.ts$/i);
  if (!match) return null;
  if (file.newContent && /from\s+['"]@angular\//.test(file.newContent)) return null;
  return match[1];
}

function extractReactComponentName(content?: string): string | undefined {
  if (!content) return undefined;
  const fnMatch = content.match(
    /export\s+(?:default\s+)?(?:async\s+)?function\s+([A-Z][A-Za-z0-9_$]*)/,
  );
  if (fnMatch?.[1]) return fnMatch[1];
  const constMatch = content.match(
    /export\s+(?:const|let)\s+([A-Z][A-Za-z0-9_$]*)\s*(?::[^=]+)?=\s*(?:React\.memo\s*\(|memo\s*\(|forwardRef\s*\()?\s*(?:\(|async\s*\(|function)/,
  );
  if (constMatch?.[1]) return constMatch[1];
  const clsMatch = content.match(/export\s+(?:default\s+)?class\s+([A-Z][A-Za-z0-9_$]*)/);
  return clsMatch?.[1];
}

function extractNestClassName(content?: string): string | undefined {
  if (!content) return undefined;
  const decoratedMatch = content.match(
    /@(?:Controller|Injectable|Module)\s*\([\s\S]*?\)\s*export\s+(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z0-9_$]+)/,
  );
  if (decoratedMatch?.[1]) return decoratedMatch[1];
  return extractClassNameFromTs(content);
}

function inferFeatureCluster(filePath: string): string {
  const norm = filePath.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
  const dir = path.posix.dirname(norm);
  // Root-level files (e.g. package-lock.json, angular.json, README.md) always group under 'root' (S1-C2-13)
  if (dir === '.' || dir === '') return 'root';

  // Require trailing `/` after subfolder name so direct files inside core/shared/features/pages/modules
  // never become individual filename clusters (S1-C2-13).
  const featMatch = norm.match(/(?:^|\/)features\/([^/]+)\//i);
  if (featMatch?.[1]) return `features/${featMatch[1]}`;
  if (/(?:^|\/)features\//i.test(norm)) return 'features';

  const pagesMatch = norm.match(/(?:^|\/)pages\/([^/]+)\//i);
  if (pagesMatch?.[1]) return `pages/${pagesMatch[1]}`;
  if (/(?:^|\/)pages\//i.test(norm)) return 'pages';

  const modulesMatch = norm.match(/(?:^|\/)modules\/([^/]+)\//i);
  if (modulesMatch?.[1]) return `modules/${modulesMatch[1]}`;
  if (/(?:^|\/)modules\//i.test(norm)) return 'modules';

  const sharedMatch = norm.match(/(?:^|\/)shared\/([^/]+)\//i);
  if (sharedMatch?.[1]) return `shared/${sharedMatch[1]}`;
  if (/(^|\/)shared(\/|$)/i.test(norm)) return 'shared';

  const coreMatch = norm.match(/(?:^|\/)core\/([^/]+)\//i);
  if (coreMatch?.[1]) return `core/${coreMatch[1]}`;
  if (/(^|\/)core(\/|$)/i.test(norm)) return 'core';

  if (/(^|\/)(i18n|locales)(\/|$)/i.test(norm)) return 'i18n';

  const appSubMatch = norm.match(/(?:^|\/)src\/app\/([^/]+)\//i);
  if (appSubMatch?.[1] && !appSubMatch[1].includes('.')) {
    return appSubMatch[1];
  }

  return dir.split('/').slice(0, 2).join('/');
}

function extractClassNameFromTs(content?: string): string | undefined {
  if (!content) return undefined;
  // Prefer the Angular-decorated class rather than an earlier helper class (S1-C2-21)
  const decoratedMatch = content.match(
    /@(?:Component|Injectable|Directive|Pipe|NgModule)\s*\([\s\S]*?\)\s*export\s+(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z0-9_$]+)/,
  );
  if (decoratedMatch?.[1]) return decoratedMatch[1];

  const match = content.match(
    /export\s+(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z0-9_$]+)/,
  );
  return match?.[1];
}

function mapFileToUnitKind(file: ParsedFileDiff): AngularUnit['kind'] {
  switch (file.role) {
    case 'service':
    case 'state':
      return 'service';
    case 'constant':
      return 'constant-file';
    case 'model':
      return 'model-file';
    case 'route':
    case 'guard':
    case 'interceptor':
      return 'routing-auth';
    case 'i18n':
      return 'i18n';
    case 'config':
      return 'config';
    default: {
      // Angular 19/20 suffix-less services (`@Injectable()` cart-api.ts) and functional guards/interceptors
      const info = inspectAngularTsDecorators(file);
      if (info.primaryDecorator === 'Injectable') return 'service';
      if (info.isFunctionalRoutingAuth) return 'routing-auth';
      return 'standalone';
    }
  }
}

const SERVER_CODE_RE = /\.(?:java|kts?|groovy|scala|py|go|cs|php|rb|rs|dart|swift|c|cc|cpp|cxx|h|hpp|vue|svelte|tsx|jsx|mjs|cjs)$/i;
const NON_TS_TEST_RE =
  /(?:^|\/)(?:src\/test|src\/androidTest|tests?|__tests__|spec|integration_test)\/|(?:Tests?|TestCase|Spec|IT)\.(?:java|kt|groovy|scala|cs|php|swift)$|_test\.(?:go|py|dart|exs?)$|_spec\.rb$|(?:^|\/)(?:test_[^/]*|conftest)\.py$/;
/** Notes, logs, saved output and whatever supports them: long, but none of it ships. A documentation site does ship. */
export const RECORD_FILE_RE = /\.(?:md|txt|log|jsonl|ndjson|csv|tsv|patch|diff)$|^docs?\/(?!(?:[^/]+\/)*(?:src|app|lib|components|pages|\.vitepress|\.vuepress)\/)|(?:^|\/)docs?\/(?:[^/]+\/)*evidence\/|(?:^|\/)(?:docs?|reports?|audit)\/.*\.(?:json|html|xml)$/i;

/** Source whose every changed line is worth reading, however long the diff. Tests, data and records are sampled. */
export function deservesFullReview(file: ParsedFileDiff): boolean {
  if (file.role === 'spec' || NON_TS_TEST_RE.test(file.path) || RECORD_FILE_RE.test(file.path)) return false;
  return SERVER_CODE_RE.test(file.path) || /\.(?:[cm]?[jt]sx?|vue|svelte|html|sql|swift|dart|cs|php|rb|rs|go|cpp|cc|c|h|hpp)$/i.test(file.path)
    || (/\.xml$/i.test(file.path) && /mapper|mybatis|sqlmap/i.test(file.path));
}
const ENTRY_LAYER_RE = /(?:controller|resource|endpoint|handler|router|middleware|filter|interceptor|webhook|listener|consumer|resolver|views?\.py|routes?|page|layout|route)s?\.\w+$|\/(?:controllers?|handlers?|endpoints?|routers?|middlewares?|api)\//i;
const LOGIC_LAYER_RE = /(?:service|serviceimpl|usecase|interactor|manager|repository|repositoryimpl|dao|mapper|provider|bloc|cubit|notifier|viewmodel|store|job|batch|tasklet|processor|reader|writer|scheduler|worker|validator|calculator|policy|config|configuration)s?\.\w+$|\/(?:services?|usecases?|domain|repositor(?:y|ies)|daos?|hooks|jobs?|logic|stores?)\//i;
/** A statement that decides or changes something, as opposed to a declaration. */
const LOGIC_LINE_RE = /\b(?:if|else|elif|for|foreach|while|switch|when|case|match|catch|except|rescue|throw|raise|return|await|yield|defer|go|unless)\b|&&|\|\||[\w)\]]\s*\(.*\)\s*[;{:]?\s*$/;
const DECLARATION_LINE_RE = /^\s*(?:import|package|using|namespace|from|@|#|\/\/|\/?\*|"""|--)/;

const SERVER_SIGNALS: Array<[RegExp, string]> = [
  [/@Transactional|\bbeginTransaction\b|\btransaction\.atomic\b|\bBeginTx\b|\brunTransaction\b/, 'Transaction'],
  [/\bpermitAll\b|csrf\(\)?.{0,20}disable|@PreAuthorize|\bcsrf_exempt\b|\[AllowAnonymous\]|\bSecurityFilterChain\b/, 'Phân quyền'],
  [/\bRuntime\.getRuntime\(\)|\bProcessBuilder\b|\bsubprocess\.|\bos\.system\(|\beval\(|\bexec\(|\bpickle\.loads?\(|\bunserialize\(/, 'Thực thi lệnh / deserialize'],
  [/\bsynchronized\b|\bCompletableFuture\b|@Async\b|\bgo\s+func\b|\bsync\.Mutex\b|\basyncio\.(?:gather|create_task)\b/, 'Xử lý đồng thời'],
  [/\bcreateNativeQuery\b|\bJdbcTemplate\b|\bprepareStatement\b|\bcursor\.execute\(|\bDB::raw\b|\bFromSqlRaw\b/, 'SQL thô'],
  [/\bdangerouslySetInnerHTML\b|\bv-html\b/, 'HTML thô'],
];

/** How much a file outside the Angular naming scheme matters, from its layer and what the change does. */
function scoreOtherStack(files: ParsedFileDiff[]): { score: number; reason?: string; lowOnly?: boolean; signals: string[] } {
  let best: { score: number; reason?: string } = { score: 0 };
  const signals = new Set<string>();
  const live = files.filter((f) => !f.isNoise);
  const isInert = (f: ParsedFileDiff) => NON_TS_TEST_RE.test(f.path) || RECORD_FILE_RE.test(f.path);
  const raise = (score: number, reason: string) => {
    if (score > best.score) best = { score, reason };
  };
  for (const file of live) {
    if (isInert(file)) continue;
    const lines = file.hunks.flatMap((h) => h.lines).filter((l) => l.type === 'add' || l.type === 'del');
    if (/\.sql$/i.test(file.path)) {
      const sql = lines.map((l) => l.content.replace(/--.*$/, '')).join('\n');
      if (/\b(?:DROP|TRUNCATE)\b|\bALTER\s+TABLE\b/i.test(sql)) raise(35, 'Thay đổi cấu trúc hoặc xoá dữ liệu trong database');
      else if (/\b(?:CREATE\s+(?:OR\s+REPLACE\s+)?(?:FUNCTION|PROCEDURE|TRIGGER|VIEW)|SELECT|UPDATE|DELETE|MERGE|WHERE|JOIN)\b/i.test(sql)) raise(20, 'Thay đổi câu truy vấn SQL');
      else if (/\bINSERT\b/i.test(sql) && /\/\*|[:@#$]\{?\w/.test(sql)) raise(20, 'Thay đổi câu ghi dữ liệu SQL');
      else if (/\bCREATE\b/i.test(sql)) raise(15, 'Thêm cấu trúc database');
      else if (!/\bINSERT\b/i.test(sql) && lines.some((l) => l.content.trim())) raise(15, 'Thay đổi một phần câu SQL');
      continue;
    }
    if (/\.xml$/i.test(file.path)) {
      if (lines.some((l) => /<(?:select|update|delete|insert|if|where|foreach)\b|\$\{|#\{/.test(l.content)) && /mapper|mybatis|sqlmap/i.test(file.path))
        raise(20, 'Thay đổi mapper SQL');
      continue;
    }
    if (!SERVER_CODE_RE.test(file.path)) continue;
    const code = lines.filter((l) => !DECLARATION_LINE_RE.test(l.content));
    const logic = code.filter((l) => LOGIC_LINE_RE.test(l.content)).length;
    const text = lines.filter((l) => l.type === 'add').map((l) => l.content).join('\n');
    for (const [re, label] of SERVER_SIGNALS) if (re.test(text)) signals.add(label);
    if (logic === 0) continue;
    if (ENTRY_LAYER_RE.test(file.path)) raise(28, 'Thay đổi logic ở điểm nhận request / sự kiện');
    else if (LOGIC_LAYER_RE.test(file.path)) raise(28, 'Thay đổi logic nghiệp vụ hoặc truy cập dữ liệu');
    else if (logic >= 3) raise(18, 'Thay đổi logic trong mã nguồn');
  }
  return { ...best, signals: [...signals], lowOnly: live.length > 0 && live.every(isInert) };
}

function computeRisk(
  kind: AngularUnit['kind'],
  files: ParsedFileDiff[],
  basePath: string,
): { riskScore: number; riskTier: RiskTier; riskReasons: string[] } {
  if (files.every((f) => f.isNoise)) {
    const reasons = Array.from(
      new Set(
        files
          .map((f) => f.noiseReason)
          .filter(Boolean)
          .map((r) => `File nhiễu (${r})`),
      ),
    );
    return {
      riskScore: 0,
      riskTier: 'noise',
      riskReasons: reasons.length > 0 ? reasons : ['File nhiễu không cần review sâu'],
    };
  }

  let score = 10;
  const reasons: string[] = [];
  const lowerPath = basePath.toLowerCase();

  const totalAdditions = files.reduce((s, f) => s + f.additions, 0);
  const totalDeletions = files.reduce((s, f) => s + f.deletions, 0);
  const totalChurn = totalAdditions + totalDeletions;

  if (kind === 'routing-auth') {
    score += 45;
    reasons.push('Thay đổi Routing / Guard / Interceptor ảnh hưởng bảo mật & điều hướng');
  } else if (/(auth|security|payment|checkout|billing|permission|token|role)/i.test(lowerPath)) {
    score += 30;
    reasons.push('Thuộc luồng nghiệp vụ nhạy cảm (auth / payment / checkout / security)');
  }

  if (kind === 'service') {
    score += 28;
    reasons.push('Thay đổi Service / State quản lý logic và dữ liệu dùng chung');
  }

  if (kind === 'component-triplet') {
    const hasTs = files.some((f) => isComponentTsFile(f));
    const hasHtml = files.some((f) => isComponentHtmlFile(f));
    if (hasTs && hasHtml) {
      score += 22;
      reasons.push('Thay đổi đồng thời logic (.ts) và giao diện (.html) của Component');
    } else if (hasTs) {
      score += 18;
      reasons.push('Thay đổi logic Component (.ts)');
    } else if (hasHtml) {
      score += 14;
      reasons.push('Thay đổi template HTML của Component');
    }
  }

  if (kind === 'constant-file') {
    const isSharedConst = /(^|\/)(shared|core|common)\/constants\//i.test(lowerPath);
    if (!isSharedConst && files.some((f) => f.status === 'added')) {
      score += 28;
      reasons.push('Tạo file constant mới ngoài thư mục shared/constants chuẩn');
    } else {
      score += 15;
      reasons.push('Thay đổi file constants dùng chung');
    }
  }

  if (kind === 'model-file') {
    score += 20;
    reasons.push('Thay đổi Model / Interface / DTO có thể ảnh hưởng contract nhiều nơi');
  }

  const other = scoreOtherStack(files);
  // Files already ranked by their Angular role keep that rank.
  if (kind === 'standalone' || kind === 'config') {
    if (other.reason) {
      score += other.score;
      reasons.push(other.reason);
    }
  }

  if (/(^|\/)(shared|core)\//i.test(lowerPath)) {
    score += 15;
    reasons.push('Nằm trong thư mục dùng chung (shared / core), phạm vi ảnh hưởng rộng');
  }

  // Inspect added lines for risky patterns
  const addedCode = files
    .flatMap((f) => f.hunks)
    .flatMap((h) => h.lines)
    .filter((l) => l.type === 'add')
    .map((l) => l.content)
    .join('\n');

  const riskySignals: string[] = other.lowOnly ? [] : [...other.signals];
  if (/\.subscribe\s*\(/.test(addedCode)) riskySignals.push('RxJS .subscribe()');
  if (/\[innerHTML\]|bypassSecurityTrust/i.test(addedCode)) riskySignals.push('innerHTML / DOM');
  if (/\bHttpClient\b/.test(addedCode)) riskySignals.push('HttpClient');
  if (/\b(localStorage|sessionStorage)\b/.test(addedCode)) riskySignals.push('Web Storage');
  if (/\bas\s+any\b|:\s*any\b|@ts-ignore/.test(addedCode)) riskySignals.push('any / @ts-ignore');

  if (riskySignals.length > 0) {
    score += Math.min(25, 10 + riskySignals.length * 5);
    reasons.push(`Phát hiện mẫu nhạy cảm: ${riskySignals.join(', ')}`);
  }

  if (totalChurn >= 250) {
    score += 22;
    reasons.push(`Khối lượng thay đổi rất lớn (+${totalAdditions}/-${totalDeletions} dòng)`);
  } else if (totalChurn >= 100) {
    score += 12;
    reasons.push(`Khối lượng thay đổi đáng kể (+${totalAdditions}/-${totalDeletions} dòng)`);
  }

  // Lower priority for pure i18n / config / spec / style-only units,
  // EXCEPT sensitive CI/CD, Dockerfile, package.json, or proxy config files (S1-C2-15)
  const SENSITIVE_CONFIG_RE =
    /(?:^|\/)(?:\.github\/workflows\/|dockerfile(?:\.|$)|package\.json$|proxy\.conf\.)/i;
  const hasSensitiveConfig = files.some((f) => SENSITIVE_CONFIG_RE.test(f.path.replace(/\\/g, '/')));
  // A report about authentication is still a report: words in its path or text do not make it risky.
  const onlyRecords = files.every((f) => f.isNoise || RECORD_FILE_RE.test(f.path));
  const onlyLowRiskFiles = onlyRecords ||
    !hasSensitiveConfig &&
    riskySignals.length === 0 &&
    (other.lowOnly || files.every(
      (f) =>
        f.role === 'spec' ||
        f.role === 'i18n' ||
        f.role === 'component-scss' ||
        f.role === 'config',
    )) &&
    !other.reason;
  if (onlyLowRiskFiles) {
    score = Math.min(score, totalChurn >= 150 && !onlyRecords ? 35 : 22);
    if (reasons.length === 0) {
      reasons.push('Chỉ thay đổi test / style / i18n / cấu hình');
    }
  }

  const riskScore = Math.max(1, Math.min(100, score));
  let riskTier: RiskTier;
  if (riskScore >= 75) riskTier = 'critical';
  else if (riskScore >= 50) riskTier = 'high';
  else if (riskScore >= 25) riskTier = 'medium';
  else riskTier = 'low';

  if (reasons.length === 0) {
    reasons.push(`Thay đổi ${totalAdditions + totalDeletions} dòng`);
  }

  return { riskScore, riskTier, riskReasons: reasons };
}

function makeUnitId(kind: string, basePath: string): string {
  const slug = basePath
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return `unit-${kind}-${slug || 'root'}`;
}

export function groupIntoAngularUnits(files: ParsedFileDiff[]): {
  units: AngularUnit[];
  clusters: FeatureCluster[];
} {
  const componentGroups = new Map<string, ParsedFileDiff[]>();
  const standaloneFiles: ParsedFileDiff[] = [];

  for (const file of files) {
    const compBase = getComponentBasePath(file.path);
    if (compBase) {
      const existing = componentGroups.get(compBase) ?? [];
      existing.push(file);
      componentGroups.set(compBase, existing);
    } else {
      standaloneFiles.push(file);
    }
  }

  // Track React `.tsx`/`.jsx` anchors upfront so Pass 0b never steals React companion stylesheets/tests
  const reactAnchorBaseSet = new Set<string>();
  for (const file of standaloneFiles) {
    const reactBase = getReactComponentAnchorBase(file.path);
    if (reactBase) reactAnchorBaseSet.add(reactBase);
  }

  // Pass 0a: Angular 19.2+/20 suffix-less components anchored by a real AST `@Component(...)` `.ts` file
  // (`foo.ts` + `foo.html` + `foo.scss` + `foo.spec.ts` / `foo.test.ts` + explicit `templateUrl`/`styleUrl(s)`)
  const modernAngularAnchors = new Map<string, { file: ParsedFileDiff; explicitCompanions: Set<string> }>();
  for (const file of standaloneFiles) {
    if (isModernAngularComponentTs(file)) {
      const norm = file.path.replace(/\\/g, '/');
      const base = norm.slice(0, -3); // strip `.ts`
      if (!componentGroups.has(base)) {
        const info = inspectAngularTsDecorators(file);
        modernAngularAnchors.set(base, {
          file,
          explicitCompanions: new Set(info.companionRelPaths),
        });
      }
    }
  }

  const consumedModernAngular = new Set<ParsedFileDiff>();
  if (modernAngularAnchors.size > 0) {
    const explicitCompanionToBase = new Map<string, string>();
    for (const [base, entry] of modernAngularAnchors.entries()) {
      componentGroups.set(base, [entry.file]);
      consumedModernAngular.add(entry.file);
      for (const compRel of entry.explicitCompanions) {
        explicitCompanionToBase.set(compRel, base);
      }
    }

    for (const file of standaloneFiles) {
      if (consumedModernAngular.has(file)) continue;
      const norm = file.path.replace(/\\/g, '/').replace(/^\.\//, '');
      const explicitBase = explicitCompanionToBase.get(norm);
      if (explicitBase && componentGroups.has(explicitBase)) {
        componentGroups.get(explicitBase)!.push(file);
        consumedModernAngular.add(file);
        continue;
      }
      const companionMatch = norm.match(/^(.+)\.(html|scss|css|sass|less|spec\.ts|test\.ts)$/i);
      if (!companionMatch) continue;
      const candBase = companionMatch[1];
      if (modernAngularAnchors.has(candBase)) {
        componentGroups.get(candBase)!.push(file);
        consumedModernAngular.add(file);
      }
    }
  }

  // Pass 0b: Angular 19/20 suffix-less template/style-only component edits (when `foo.ts` was NOT modified in the PR,
  // e.g. `order-card.html` + `order-card.scss`, `order-card.html` alone, or `order-card/order-card.scss`!)
  const suffixlessAssetCandidates = new Map<string, ParsedFileDiff[]>();
  for (const file of standaloneFiles) {
    if (consumedModernAngular.has(file)) continue;
    const norm = file.path.replace(/\\/g, '/').replace(/^\.\//, '');
    if (NON_COMPONENT_DIR_RE.test(norm)) continue;
    const m = norm.match(/^(.+)\.(html|scss|css|sass|less|spec\.ts|test\.ts)$/i);
    if (!m) continue;
    const candBase = m[1];
    // Never group files that belong to a `.component.*` or React `.tsx`/`.jsx` or non-component suffix (e.g. `order.service.spec.ts`)
    if (
      componentGroups.has(candBase) ||
      reactAnchorBaseSet.has(candBase) ||
      /\.component$/i.test(candBase) ||
      NON_COMPONENT_ANGULAR_SUFFIX_RE.test(`${candBase}.ts`)
    ) {
      continue;
    }
    const stemLower = path.posix.basename(candBase).toLowerCase();
    if (NON_COMPONENT_STEM_NAMES.has(stemLower)) continue;
    // Skip CSS Modules (`*.module.scss` / `*.module.css`) which are React/Next.js stylesheets
    if (stemLower.endsWith('.module')) continue;

    const list = suffixlessAssetCandidates.get(candBase) ?? [];
    list.push(file);
    suffixlessAssetCandidates.set(candBase, list);
  }

  for (const [candBase, groupFiles] of suffixlessAssetCandidates.entries()) {
    const htmlFile = groupFiles.find((f) => isComponentHtmlFile(f));
    const styleFile = groupFiles.find((f) => isComponentStyleFile(f));
    const hasTestFile = groupFiles.some((f) => f.role === 'spec' || TEST_FILE_RE.test(f.path));

    const stemLower = path.posix.basename(candBase).toLowerCase();
    const parentDirLower = path.posix.basename(path.posix.dirname(candBase)).toLowerCase();
    const inAngularAppDir = ANGULAR_APP_DIR_RE.test(candBase);

    const isSuffixlessComponentTemplateEdit =
      Boolean(htmlFile) &&
      (groupFiles.length >= 2 ||
        inAngularAppDir ||
        Boolean(htmlFile?.newContent && ANGULAR_TEMPLATE_SYNTAX_RE.test(htmlFile.newContent)));

    const isSuffixlessComponentStyleEdit =
      Boolean(styleFile) &&
      (hasTestFile ||
        (inAngularAppDir && stemLower === parentDirLower) ||
        Boolean(styleFile?.newContent && /:host\b/.test(styleFile.newContent)));

    if (isSuffixlessComponentTemplateEdit || isSuffixlessComponentStyleEdit) {
      componentGroups.set(candBase, groupFiles);
      for (const f of groupFiles) consumedModernAngular.add(f);
    }
  }

  if (consumedModernAngular.size > 0) {
    let writeIdx = 0;
    for (let i = 0; i < standaloneFiles.length; i++) {
      if (!consumedModernAngular.has(standaloneFiles[i])) {
        standaloneFiles[writeIdx++] = standaloneFiles[i];
      }
    }
    standaloneFiles.length = writeIdx;
  }

  const units: AngularUnit[] = [];
  const usedIds = new Set<string>();

  const uniqueId = (candidate: string): string => {
    let id = candidate;
    let n = 2;
    while (usedIds.has(id)) {
      id = `${candidate}-${n++}`;
    }
    usedIds.add(id);
    return id;
  };

  // Build component-triplet units
  for (const [basePath, groupFiles] of componentGroups.entries()) {
    // Sort triplet files cleanly: .ts, .html, .scss/.css, .spec.ts (supports both .component.* and Angular 19.2+/20 suffix-less)
    const tripletOrder = (f: ParsedFileDiff): number => {
      if (isComponentTsFile(f)) return 0;
      if (isComponentHtmlFile(f)) return 1;
      if (isComponentStyleFile(f)) return 2;
      if (f.role === 'spec' || TEST_FILE_RE.test(f.path)) return 3;
      return 9;
    };
    groupFiles.sort((a, b) => tripletOrder(a) - tripletOrder(b));

    const tsFile = groupFiles.find((f) => isComponentTsFile(f));
    const derivedName =
      extractClassNameFromTs(tsFile?.newContent) ??
      `${toPascalCase(path.posix.basename(basePath))}Component`;

    const featureCluster = inferFeatureCluster(basePath);
    const { riskScore, riskTier, riskReasons } = computeRisk(
      'component-triplet',
      groupFiles,
      basePath,
    );

    units.push({
      id: uniqueId(makeUnitId('comp', basePath)),
      name: derivedName,
      basePath,
      featureCluster,
      kind: 'component-triplet',
      riskTier,
      riskScore,
      riskReasons,
      files: groupFiles,
      totalAdditions: groupFiles.reduce((s, f) => s + f.additions, 0),
      totalDeletions: groupFiles.reduce((s, f) => s + f.deletions, 0),
      blastRadius: [],
      findingCounts: {
        duplicate: 0,
        structure: 0,
        consistency: 0,
        ast: 0,
        ai: 0,
        total: 0,
      },
    });
  }

  // Group React/Next.js triplets (Component.tsx + hook + css/scss + test) and NestJS modules
  // strictly gated on presence of .tsx/.jsx or .controller.ts so Angular repos remain 100% identical.
  const reactGroups = new Map<string, ParsedFileDiff[]>();
  const nestGroups = new Map<string, ParsedFileDiff[]>();
  const consumedForFullStack = new Set<ParsedFileDiff>();

  // Pass 1: React / Next.js triplets
  const reactAnchors = new Map<
    string,
    { basePath: string; dir: string; stemLower: string; pascalLower: string; file: ParsedFileDiff }
  >();
  for (const file of standaloneFiles) {
    const base = getReactComponentAnchorBase(file.path);
    if (!base) continue;
    const norm = file.path.replace(/\\/g, '/');
    const dir = path.posix.dirname(norm);
    const stem = path.posix.basename(base);
    reactAnchors.set(base, {
      basePath: base,
      dir,
      stemLower: stem.toLowerCase(),
      pascalLower: toPascalCase(stem).toLowerCase(),
      file,
    });
  }

  if (reactAnchors.size > 0) {
    const reactCompanions = new Map<string, ParsedFileDiff[]>();
    for (const [base, anchor] of reactAnchors.entries()) {
      reactCompanions.set(base, [anchor.file]);
    }

    for (const file of standaloneFiles) {
      if (getReactComponentAnchorBase(file.path)) continue;
      const norm = file.path.replace(/\\/g, '/');
      const dir = path.posix.dirname(norm);
      const baseName = path.posix.basename(norm);
      const baseLower = baseName.toLowerCase();

      for (const [anchorBase, anchor] of reactAnchors.entries()) {
        if (anchor.dir !== dir) continue;
        const matchesStyle =
          baseLower === `${anchor.stemLower}.module.css` ||
          baseLower === `${anchor.stemLower}.module.scss` ||
          baseLower === `${anchor.stemLower}.module.sass` ||
          baseLower === `${anchor.stemLower}.module.less` ||
          baseLower === `${anchor.stemLower}.css` ||
          baseLower === `${anchor.stemLower}.scss` ||
          baseLower === `${anchor.stemLower}.sass` ||
          baseLower === `${anchor.stemLower}.less`;
        const matchesTest =
          baseLower === `${anchor.stemLower}.test.tsx` ||
          baseLower === `${anchor.stemLower}.test.ts` ||
          baseLower === `${anchor.stemLower}.test.jsx` ||
          baseLower === `${anchor.stemLower}.test.js` ||
          baseLower === `${anchor.stemLower}.spec.tsx` ||
          baseLower === `${anchor.stemLower}.spec.ts` ||
          baseLower === `${anchor.stemLower}.spec.jsx` ||
          baseLower === `${anchor.stemLower}.spec.js`;
        const hookStem = baseLower.replace(/\.(?:tsx|ts|jsx|js)$/, '');
        const matchesHook =
          /\.(?:tsx|ts|jsx|js)$/.test(baseLower) &&
          (hookStem === `use${anchor.pascalLower}` ||
            hookStem === `use-${anchor.stemLower}` ||
            hookStem === `${anchor.stemLower}.hook` ||
            hookStem === `${anchor.stemLower}.hooks`);

        if (matchesStyle || matchesTest || matchesHook) {
          reactCompanions.get(anchorBase)!.push(file);
          consumedForFullStack.add(file);
          break;
        }
      }
    }

    for (const [anchorBase, groupFiles] of reactCompanions.entries()) {
      if (groupFiles.length >= 2) {
        reactGroups.set(anchorBase, groupFiles);
        for (const f of groupFiles) consumedForFullStack.add(f);
      }
    }
  }

  // Pass 2: NestJS feature modules (<name>.controller.ts + service + dto + module + spec)
  const nestAnchors = new Map<
    string,
    { basePath: string; dir: string; stemLower: string; file: ParsedFileDiff }
  >();
  const nestControllerCountByDir = new Map<string, number>();

  for (const file of standaloneFiles) {
    if (consumedForFullStack.has(file)) continue;
    const base = getNestControllerBasePath(file);
    if (!base) continue;
    const norm = file.path.replace(/\\/g, '/');
    const dir = path.posix.dirname(norm);
    const stem = path.posix.basename(base);
    nestAnchors.set(base, {
      basePath: base,
      dir,
      stemLower: stem.toLowerCase(),
      file,
    });
    nestControllerCountByDir.set(dir, (nestControllerCountByDir.get(dir) ?? 0) + 1);
  }

  if (nestAnchors.size > 0) {
    for (const [base, anchor] of nestAnchors.entries()) {
      nestGroups.set(base, [anchor.file]);
      consumedForFullStack.add(anchor.file);
    }

    const NEST_COMPANION_SUFFIX_RE =
      /\.(?:service|dto|module|entity|repository|guard|interceptor|pipe|gateway|resolver|controller\.spec|service\.spec|spec)\.ts$/i;

    for (const file of standaloneFiles) {
      if (consumedForFullStack.has(file)) continue;
      if (file.newContent && /from\s+['"]@angular\//.test(file.newContent)) continue;
      const norm = file.path.replace(/\\/g, '/');
      const dir = path.posix.dirname(norm);
      const baseName = path.posix.basename(norm);
      const baseLower = baseName.toLowerCase();

      for (const [anchorBase, anchor] of nestAnchors.entries()) {
        const sameDirStemMatch =
          dir === anchor.dir &&
          baseLower.startsWith(`${anchor.stemLower}.`) &&
          NEST_COMPANION_SUFFIX_RE.test(baseLower);
        const nestedDtoMatch =
          (nestControllerCountByDir.get(anchor.dir) ?? 0) === 1 &&
          (dir === `${anchor.dir}/dto` || dir === `${anchor.dir}/dtos`) &&
          /\.dto\.ts$/i.test(baseLower);

        if (sameDirStemMatch || nestedDtoMatch) {
          nestGroups.get(anchorBase)!.push(file);
          consumedForFullStack.add(file);
          break;
        }
      }
    }
  }

  const remainingStandaloneFiles = standaloneFiles.filter((f) => !consumedForFullStack.has(f));

  // Build React/Next.js component-triplet units
  for (const [basePath, groupFiles] of reactGroups.entries()) {
    const reactFileOrder = (f: ParsedFileDiff): number => {
      const lower = f.path.toLowerCase();
      if (/\.(?:tsx|jsx)$/.test(lower) && !TEST_FILE_RE.test(lower)) return 0;
      if (/\.hook|\buse[a-z]/i.test(path.posix.basename(lower))) return 1;
      if (/\.(?:css|scss|sass|less)$/.test(lower)) return 2;
      if (TEST_FILE_RE.test(lower)) return 3;
      return 4;
    };
    groupFiles.sort((a, b) => reactFileOrder(a) - reactFileOrder(b));

    const tsxFile = groupFiles.find((f) => /\.(?:tsx|jsx)$/i.test(f.path) && !TEST_FILE_RE.test(f.path));
    const derivedName =
      extractReactComponentName(tsxFile?.newContent) ??
      toPascalCase(path.posix.basename(basePath));
    const featureCluster = inferFeatureCluster(basePath);
    const { riskScore, riskTier, riskReasons } = computeRisk(
      'component-triplet',
      groupFiles,
      basePath,
    );

    units.push({
      id: uniqueId(makeUnitId('comp', basePath)),
      name: derivedName,
      basePath,
      featureCluster,
      kind: 'component-triplet',
      riskTier,
      riskScore,
      riskReasons,
      files: groupFiles,
      totalAdditions: groupFiles.reduce((s, f) => s + f.additions, 0),
      totalDeletions: groupFiles.reduce((s, f) => s + f.deletions, 0),
      blastRadius: [],
      findingCounts: {
        duplicate: 0,
        structure: 0,
        consistency: 0,
        ast: 0,
        ai: 0,
        total: 0,
      },
    });
  }

  // Build NestJS module units (controller + service + dto + module)
  for (const [basePath, groupFiles] of nestGroups.entries()) {
    const nestFileOrder = (f: ParsedFileDiff): number => {
      const lower = f.path.toLowerCase();
      if (lower.endsWith('.controller.ts')) return 0;
      if (lower.endsWith('.service.ts')) return 1;
      if (lower.endsWith('.dto.ts')) return 2;
      if (lower.endsWith('.module.ts')) return 3;
      if (TEST_FILE_RE.test(lower)) return 5;
      return 4;
    };
    groupFiles.sort((a, b) => nestFileOrder(a) - nestFileOrder(b));

    const ctrlFile = groupFiles.find((f) => f.path.toLowerCase().endsWith('.controller.ts'));
    const derivedName =
      extractNestClassName(ctrlFile?.newContent) ??
      `${toPascalCase(path.posix.basename(basePath))}Controller`;
    const featureCluster = inferFeatureCluster(basePath);
    const { riskScore, riskTier, riskReasons } = computeRisk('service', groupFiles, basePath);

    units.push({
      id: uniqueId(makeUnitId('service', basePath)),
      name: derivedName,
      basePath,
      featureCluster,
      kind: 'service',
      riskTier,
      riskScore,
      riskReasons,
      files: groupFiles,
      totalAdditions: groupFiles.reduce((s, f) => s + f.additions, 0),
      totalDeletions: groupFiles.reduce((s, f) => s + f.deletions, 0),
      blastRadius: [],
      findingCounts: {
        duplicate: 0,
        structure: 0,
        consistency: 0,
        ast: 0,
        ai: 0,
        total: 0,
      },
    });
  }

  // Build non-triplet units
  for (const file of remainingStandaloneFiles) {
    const kind = mapFileToUnitKind(file);
    const featureCluster = inferFeatureCluster(file.path);
    const { riskScore, riskTier, riskReasons } = computeRisk(kind, [file], file.path);

    const tsClass =
      kind === 'service' || kind === 'routing-auth'
        ? extractClassNameFromTs(file.newContent)
        : /\.(?:tsx|jsx)$/i.test(file.path) && !TEST_FILE_RE.test(file.path)
          ? extractReactComponentName(file.newContent)
          : undefined;
    const displayName = tsClass ?? path.posix.basename(file.path);

    units.push({
      id: uniqueId(makeUnitId(kind, file.path)),
      name: displayName,
      basePath: file.path,
      featureCluster,
      kind,
      riskTier,
      riskScore,
      riskReasons,
      files: [file],
      totalAdditions: file.additions,
      totalDeletions: file.deletions,
      blastRadius: [],
      findingCounts: {
        duplicate: 0,
        structure: 0,
        consistency: 0,
        ast: 0,
        ai: 0,
        total: 0,
      },
    });
  }

  // Sort units by riskScore desc, then name asc
  units.sort((a, b) => b.riskScore - a.riskScore || a.name.localeCompare(b.name));

  // Classify every unit into its architectural chapter and assign sequential readingOrder (1..N)
  assignReadingOrder(units);

  // Build FeatureCluster summary
  const clusterMap = new Map<string, AngularUnit[]>();
  for (const unit of units) {
    const list = clusterMap.get(unit.featureCluster) ?? [];
    list.push(unit);
    clusterMap.set(unit.featureCluster, list);
  }

  const clusters: FeatureCluster[] = [];
  for (const [clusterName, clusterUnits] of clusterMap.entries()) {
    let maxRiskTier: RiskTier = 'noise';
    let fileCount = 0;
    let additions = 0;
    let deletions = 0;

    for (const u of clusterUnits) {
      fileCount += u.files.length;
      additions += u.totalAdditions;
      deletions += u.totalDeletions;
      if (RISK_ORDER[u.riskTier] > RISK_ORDER[maxRiskTier]) {
        maxRiskTier = u.riskTier;
      }
    }

    clusters.push({
      id: clusterName,
      name: clusterName,
      unitIds: clusterUnits.map((u) => u.id),
      fileCount,
      additions,
      deletions,
      maxRiskTier,
      findingCount: 0,
    });
  }

  clusters.sort(
    (a, b) =>
      RISK_ORDER[b.maxRiskTier] - RISK_ORDER[a.maxRiskTier] ||
      b.fileCount - a.fileCount ||
      a.name.localeCompare(b.name),
  );

  return { units, clusters };
}
