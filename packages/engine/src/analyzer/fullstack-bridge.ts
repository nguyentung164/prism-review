import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import type {
  Finding,
  FullStackApiCall,
  FullStackContractBridge,
  FullStackEndpoint,
  FullStackMonorepoReport,
  ParsedFileDiff,
  ReviewRule,
} from '@prism/shared';
import { stripInlineIgnoredFindings } from '../rules/loader.js';
import {
  applyFullStackRuleGovernance,
  classifyFileTechStack,
  detectTechStacks,
  getAddedLineSet,
  normalizeFilePath,
  reconstructSourceWithLineNumbers,
  type FileTechProfile,
} from './fullstack-rules.js';

export interface FullStackBridgeOptions {
  rules?: ReviewRule[];
}

const TS_JS_EXT_RE = /\.(?:[cm]?[jt]sx?)$/i;
const JSX_EXT_RE = /\.[jt]sx$/i;
const TEST_FILE_RE = /\.(?:spec|test)\.[a-z0-9]+$/i;
const DTO_FILE_RE = /\.(?:dto|model|models|interface|interfaces|type|types|contract|contracts)\.ts$/i;
const NEXT_ROUTE_HANDLER_RE = /(?:^|\/)(?:src\/)?app\/(.*)\/route\.[cm]?[jt]sx?$/i;

const BACKEND_PATH_RE =
  /^(?:(?:apps|packages|libs|services)\/[\w-]*(?:api|backend|server)[\w-]*\/|services\/|[\w-]*(?:api|backend|server)\/)/i;
const FRONTEND_PATH_RE =
  /^(?:(?:apps|packages|libs)\/[\w-]*(?:web|frontend|portal|client|admin|mobile|ui)[\w-]*\/|[\w-]*(?:frontend|web|client|portal|mobile)\/)/i;
const SHARED_PATH_RE =
  /(?:^|\/)(?:packages\/shared|libs\/shared|shared\/|common\/|contracts\/)/i;

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  '.next',
  '.nuxt',
  '.angular',
  'coverage',
  '.turbo',
  'target',
]);

const HTTP_NEST_DECORATORS: Record<string, FullStackEndpoint['method']> = {
  Get: 'GET',
  Post: 'POST',
  Put: 'PUT',
  Patch: 'PATCH',
  Delete: 'DELETE',
  All: 'ALL',
};

const HTTP_CLIENT_METHODS: Record<string, FullStackApiCall['method']> = {
  get: 'GET',
  getPaged: 'GET',
  post: 'POST',
  put: 'PUT',
  patch: 'PATCH',
  delete: 'DELETE',
  request: 'REQUEST',
};

const EXPRESS_ROUTER_NAMES_RE =
  /^(?:app|router|apiRouter|v1Router|v2Router|express|[a-zA-Z_$][\w$]*Router)$/i;

const HTTP_RECEIVER_EXACT_RE =
  /^(?:http|httpClient|api|baseApi|apiClient|apiService|axios|axiosInstance|client|restClient|fetcher|got|ky|superagent|httpService)$/i;

const HTTP_RECEIVER_SUFFIX_RE =
  /(?:HttpClient|ApiClient|RestClient|ApiService|HttpService|Axios|Fetcher|Api)$/;

const NON_HTTP_RECEIVER_RE =
  /^(?:map|set|cache|headers|searchParams|urlSearchParams|params|query|store|storage|localStorage|sessionStorage|cookies|cookie|formData|form|state|registry|dict|lookup|index|table|meta|config|env|ref|weakMap|weakSet)$|(?:Map|Set|Cache|Headers|SearchParams|Storage|FormData|Store|Dict|Registry)$/i;

const NON_HTTP_CONSTRUCTORS = new Set([
  'Map',
  'Set',
  'WeakMap',
  'WeakSet',
  'ReadonlyMap',
  'ReadonlySet',
  'Headers',
  'URLSearchParams',
  'FormData',
  'Storage',
]);

const KY_GOT_RECEIVER_RE = /^(?:ky|got)$|(?:^|[^a-z])(?:ky|got)(?:Client|Instance|Api)?$/i;

const GENERIC_WRAPPER_TYPES = new Set([
  'Promise',
  'Observable',
  'Array',
  'ReadonlyArray',
  'ApiResponse',
  'PagedResponse',
  'PaginatedResponse',
  'PageResponse',
  'HttpResponse',
  'AxiosResponse',
  'Response',
  'Partial',
  'Required',
  'Readonly',
  'DataResponse',
  'Result',
]);

const BASE_URL_EXPR_RE =
  /^(?:this\.)?(?:apiUrl|apiRoot|apiBase|apiBaseUrl|baseUrl|endpoint|host|origin)$|^(?:API_URL|API_BASE|API_BASE_URL|BASE_URL|NEXT_PUBLIC_API_URL)$|^process\.env\.|^import\.meta\.env\.|^environment\./i;

function unwrapExpr(expr: ts.Expression): ts.Expression {
  let cur = expr;
  while (
    ts.isParenthesizedExpression(cur) ||
    ts.isAsExpression(cur) ||
    ts.isSatisfiesExpression(cur) ||
    ts.isNonNullExpression(cur) ||
    ts.isTypeAssertionExpression(cur)
  ) {
    cur = cur.expression;
  }
  return cur;
}

function getCalleeName(expr: ts.Expression): string | null {
  const u = unwrapExpr(expr);
  if (ts.isIdentifier(u)) return u.text;
  if (ts.isPropertyAccessExpression(u)) return u.name.text;
  return null;
}

function lineOfNode(sf: ts.SourceFile, node: ts.Node): number {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

function nodeLineSpan(sf: ts.SourceFile, node: ts.Node): { start: number; end: number } {
  const start = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
  const endPos = Math.max(node.getStart(sf), node.getEnd() - 1);
  const end = sf.getLineAndCharacterOfPosition(endPos).line + 1;
  return { start, end: Math.max(start, end) };
}

function rangeHasAddedLine(
  addedLines: Set<number> | undefined,
  startLine: number,
  endLine: number,
): boolean {
  if (!addedLines || addedLines.size === 0) return false;
  for (let ln = startLine; ln <= endLine; ln++) {
    if (addedLines.has(ln)) return true;
  }
  return false;
}

function getDecorators(node: ts.Node): readonly ts.Decorator[] {
  if (!ts.canHaveDecorators(node)) return [];
  return ts.getDecorators(node) ?? [];
}

function getDecoratorCall(
  dec: ts.Decorator,
): { name: string; args: readonly ts.Expression[] } | null {
  const expr = dec.expression;
  if (ts.isCallExpression(expr)) {
    const name = getCalleeName(expr.expression);
    return name ? { name, args: expr.arguments } : null;
  }
  const name = getCalleeName(expr);
  return name ? { name, args: [] } : null;
}

function extractStringLiteral(expr: ts.Expression | undefined): string | undefined {
  if (!expr) return undefined;
  const u = unwrapExpr(expr);
  if (ts.isStringLiteral(u) || ts.isNoSubstitutionTemplateLiteral(u)) {
    return u.text;
  }
  if (ts.isObjectLiteralExpression(u)) {
    for (const prop of u.properties) {
      if (
        ts.isPropertyAssignment(prop) &&
        ts.isIdentifier(prop.name) &&
        prop.name.text === 'path'
      ) {
        return extractStringLiteral(prop.initializer);
      }
    }
  }
  if (ts.isArrayLiteralExpression(u) && u.elements.length > 0) {
    return extractStringLiteral(u.elements[0]);
  }
  return undefined;
}

interface EndpointVersionInfo {
  versions: string[];
  isNeutral: boolean;
}

function normalizeVersionToken(raw: string | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw.trim().toLowerCase();
  if (!cleaned) return null;
  if (/^v\d+$/.test(cleaned)) return cleaned;
  if (/^\d+$/.test(cleaned)) return `v${cleaned}`;
  return null;
}

function extractVersionSpecFromExpr(expr: ts.Expression | undefined): EndpointVersionInfo {
  const versions: string[] = [];
  let isNeutral = false;
  if (!expr) return { versions, isNeutral };

  const collect = (e: ts.Expression): void => {
    const u = unwrapExpr(e);
    if (ts.isStringLiteral(u) || ts.isNoSubstitutionTemplateLiteral(u)) {
      const ver = normalizeVersionToken(u.text);
      if (ver && !versions.includes(ver)) versions.push(ver);
    } else if (ts.isNumericLiteral(u)) {
      const ver = normalizeVersionToken(u.text);
      if (ver && !versions.includes(ver)) versions.push(ver);
    } else if (ts.isIdentifier(u) && u.text === 'VERSION_NEUTRAL') {
      isNeutral = true;
    } else if (
      ts.isPropertyAccessExpression(u) &&
      u.name.text === 'VERSION_NEUTRAL'
    ) {
      isNeutral = true;
    } else if (ts.isArrayLiteralExpression(u)) {
      for (const el of u.elements) {
        collect(el);
      }
    }
  };

  collect(expr);
  return { versions, isNeutral };
}

function extractControllerVersions(
  ctrlDec: { name: string; args: readonly ts.Expression[] },
  allDecs: Array<{ name: string; args: readonly ts.Expression[] }>,
): EndpointVersionInfo {
  const versions: string[] = [];
  let isNeutral = false;
  const merge = (info: EndpointVersionInfo): void => {
    if (info.isNeutral) isNeutral = true;
    for (const v of info.versions) {
      if (!versions.includes(v)) versions.push(v);
    }
  };

  // Check `@Controller({ path: '...', version: '2' })` or `version: ['1', '2']` or `version: VERSION_NEUTRAL`
  const firstArg = ctrlDec.args[0] ? unwrapExpr(ctrlDec.args[0]) : undefined;
  if (firstArg && ts.isObjectLiteralExpression(firstArg)) {
    for (const prop of firstArg.properties) {
      if (
        ts.isPropertyAssignment(prop) &&
        ts.isIdentifier(prop.name) &&
        prop.name.text === 'version'
      ) {
        merge(extractVersionSpecFromExpr(prop.initializer));
      }
    }
  }
  // Check `@Version('2')` or `@Version(['1', '2'])` decorator on class
  const versionDec = allDecs.find((d) => d.name === 'Version');
  if (versionDec) {
    merge(extractVersionSpecFromExpr(versionDec.args[0]));
  }
  return { versions, isNeutral };
}

function isApiVersionCompatible(
  callVer: string | null,
  epVer: EndpointVersionInfo,
): boolean {
  if (epVer.isNeutral) return true;
  if (callVer && epVer.versions.length > 0) {
    return epVer.versions.includes(callVer);
  }
  // FE specifies v2+ while BE is unversioned -> real version mismatch (keep v1 compatible with unversioned BE global prefix)
  if (callVer && epVer.versions.length === 0) {
    const num = Number.parseInt(callVer.slice(1), 10);
    if (Number.isFinite(num) && num >= 2) {
      return false;
    }
    return true;
  }
  // FE is unversioned while BE explicitly exposes v2+ (without v1)
  if (!callVer && epVer.versions.length > 0) {
    return epVer.versions.includes('v1');
  }
  return true;
}

function extractUrlFromExpr(expr: ts.Expression | undefined, sf: ts.SourceFile): string | null {
  if (!expr) return null;
  const u = unwrapExpr(expr);

  if (ts.isStringLiteral(u) || ts.isNoSubstitutionTemplateLiteral(u)) {
    return u.text;
  }

  if (ts.isTemplateExpression(u)) {
    let raw = u.head.text;
    for (const span of u.templateSpans) {
      const exprText = span.expression.getText(sf).trim();
      if (raw.trim() === '' && BASE_URL_EXPR_RE.test(exprText)) {
        // Leading base URL variable like `${this.apiRoot}/orders` -> omit base var
        raw += span.literal.text;
      } else {
        raw += `:param${span.literal.text}`;
      }
    }
    return raw;
  }

  if (ts.isBinaryExpression(u) && u.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = extractUrlFromExpr(u.left, sf);
    const right = extractUrlFromExpr(u.right, sf);
    if (left !== null && right !== null) return `${left}${right}`;
    if (left !== null) {
      const rightText = u.right.getText(sf).trim();
      return BASE_URL_EXPR_RE.test(rightText) ? left : `${left}:param`;
    }
    if (right !== null) {
      const leftText = u.left.getText(sf).trim();
      return BASE_URL_EXPR_RE.test(leftText) ? right : `:param${right}`;
    }
  }

  return null;
}

export function extractApiVersion(raw: string): string | null {
  let cleaned = raw.trim();
  if (!cleaned) return null;
  cleaned = cleaned.replace(/^https?:\/\/[^/]+/i, '');
  cleaned = cleaned.replace(/[?#].*$/, '');
  cleaned = cleaned.replace(
    /^\$\{(?:this\.(?:apiUrl|apiRoot|apiBase|baseUrl)|API_URL|API_BASE_URL|BASE_URL|process\.env\.[A-Z0-9_]+|environment\.[A-Za-z0-9_]+)\}/i,
    '',
  );
  if (!cleaned.startsWith('/')) cleaned = `/${cleaned}`;
  cleaned = cleaned.replace(/\/{2,}/g, '/');
  const m = cleaned.match(/^\/(?:api\/)?(v\d+)(?=\/|$)/i);
  return m ? m[1].toLowerCase() : null;
}

export function normalizeApiPath(raw: string): string {
  let cleaned = raw.trim();
  if (!cleaned) return '/';

  // Strip scheme + host (e.g. https://api.example.com/api/v1/orders -> /api/v1/orders)
  cleaned = cleaned.replace(/^https?:\/\/[^/]+/i, '');
  // Strip query string and fragment
  cleaned = cleaned.replace(/[?#].*$/, '');
  // Strip leading base-url template placeholders if present in raw text
  cleaned = cleaned.replace(
    /^\$\{(?:this\.(?:apiUrl|apiRoot|apiBase|baseUrl)|API_URL|API_BASE_URL|BASE_URL|process\.env\.[A-Z0-9_]+|environment\.[A-Za-z0-9_]+)\}/i,
    '',
  );
  // Replace remaining template interpolations `${id}` with `:param`
  cleaned = cleaned.replace(/\$\{[^}]+\}/g, ':param');
  // Replace route parameters like `:id`, `:orderId`, `<id>`, `{id}` with `:param`
  cleaned = cleaned.replace(/:[a-zA-Z_][a-zA-Z0-9_-]*/g, ':param');
  cleaned = cleaned.replace(/\{[a-zA-Z_][a-zA-Z0-9_-]*\}/g, ':param');

  if (!cleaned.startsWith('/')) {
    cleaned = `/${cleaned}`;
  }
  cleaned = cleaned.replace(/\/{2,}/g, '/');

  // Normalize leading `/api/v1`, `/api`, or `/v1` prefix
  cleaned = cleaned.replace(/^\/(?:api(?:\/v\d+)?|v\d+)(?=\/|$)/i, '');
  if (!cleaned.startsWith('/')) {
    cleaned = `/${cleaned}`;
  }
  cleaned = cleaned.replace(/\/{2,}/g, '/');
  if (cleaned.length > 1 && cleaned.endsWith('/')) {
    cleaned = cleaned.slice(0, -1);
  }

  return cleaned.toLowerCase();
}

function joinRouteSegments(prefix: string, suffix: string): string {
  const p = prefix.trim().replace(/^\/+|\/+$/g, '');
  const s = suffix.trim().replace(/^\/+|\/+$/g, '');
  if (!p && !s) return '/';
  if (!p) return `/${s}`;
  if (!s) return `/${p}`;
  return `/${p}/${s}`;
}

function looksLikeApiUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  if (/^https?:\/\//i.test(trimmed)) return true;
  if (trimmed.startsWith('/')) return true;
  if (/^(?:api|v\d+)\//i.test(trimmed)) return true;
  return false;
}

// ============================================================================
// Scoped DTO / Interface / Class Field Registry (FE vs BE vs Shared)
// ============================================================================

type DtoSide = 'frontend' | 'backend' | 'shared';

interface DtoHeritageRef {
  baseName: string;
  kind: 'extends' | 'partial' | 'pick' | 'omit';
  keys?: string[];
}

interface DtoEntry {
  fields: Set<string>;
  heritage: DtoHeritageRef[];
}

interface DtoImportRef {
  targetBaseNoExt: string;
  importedName: string;
}

interface DtoRegistry {
  byFileAndType: Map<string, DtoEntry>;
  byBaseNoExtAndType: Map<string, DtoEntry>;
  byWorkspaceAndType: Map<string, DtoEntry>;
  bySideAndType: Map<string, DtoEntry>;
  sharedByType: Map<string, DtoEntry>;
  fileImports: Map<string, Map<string, DtoImportRef>>;
  barrelReExports: Map<string, string[]>;
}

interface DtoResolveContext {
  side: DtoSide;
  filePath: string;
  workspace?: string | null;
}

function extractWorkspaceBucket(normPath: string): string | null {
  const norm = normalizeFilePath(normPath);
  const wsMatch = norm.match(/^(apps|packages|libs|services)\/([^/]+)\//i);
  if (wsMatch) return `${wsMatch[1].toLowerCase()}/${wsMatch[2].toLowerCase()}`;
  const slashIdx = norm.indexOf('/');
  if (slashIdx > 0) {
    const top = norm.slice(0, slashIdx).toLowerCase();
    if (top !== 'src' && top !== 'app' && top !== 'lib') {
      return top;
    }
  }
  return null;
}

function stripTsJsExt(normPath: string): string {
  return normalizeFilePath(normPath).replace(/\.(?:[cm]?[jt]sx?)$/i, '');
}

function classifyDtoSide(
  normPath: string,
  profile?: FileTechProfile,
  workspaceSideMap?: Map<string, DtoSide>,
): DtoSide {
  if (NEXT_ROUTE_HANDLER_RE.test(normPath)) return 'backend';
  if (profile) {
    if (profile.isNestJs || profile.isExpress) return 'backend';
    if (profile.isAngular || profile.isReact || profile.isNextJs) return 'frontend';
  }
  if (SHARED_PATH_RE.test(normPath)) return 'shared';
  const ws = extractWorkspaceBucket(normPath);
  if (ws && workspaceSideMap?.has(ws)) {
    return workspaceSideMap.get(ws)!;
  }
  if (BACKEND_PATH_RE.test(normPath)) return 'backend';
  if (FRONTEND_PATH_RE.test(normPath)) return 'frontend';
  return 'shared';
}

function extractPropertyName(nameNode: ts.PropertyName | undefined): string | null {
  if (!nameNode) return null;
  if (ts.isIdentifier(nameNode)) return nameNode.text;
  if (ts.isStringLiteral(nameNode) || ts.isNumericLiteral(nameNode)) return nameNode.text;
  return null;
}

function extractInlineTypeLiteralFields(typeNode: ts.TypeLiteralNode): string[] {
  const fields: string[] = [];
  for (const member of typeNode.members) {
    if (ts.isPropertySignature(member)) {
      const prop = extractPropertyName(member.name);
      if (prop) fields.push(prop);
    }
  }
  return fields;
}

function extractStringArrayLiteral(expr: ts.Expression | undefined): string[] {
  if (!expr) return [];
  const u = unwrapExpr(expr);
  if (!ts.isArrayLiteralExpression(u)) return [];
  const keys: string[] = [];
  for (const el of u.elements) {
    const str = extractStringLiteral(el);
    if (str) keys.push(str);
  }
  return keys;
}

function extractStringKeysFromTypeNode(typeNode: ts.TypeNode | undefined): string[] {
  if (!typeNode) return [];
  if (ts.isLiteralTypeNode(typeNode) && ts.isStringLiteral(typeNode.literal)) {
    return [typeNode.literal.text];
  }
  if (ts.isUnionTypeNode(typeNode)) {
    const keys: string[] = [];
    for (const sub of typeNode.types) {
      keys.push(...extractStringKeysFromTypeNode(sub));
    }
    return keys;
  }
  return [];
}

function extractHeritageRefsFromExpr(expr: ts.Expression): DtoHeritageRef[] {
  const u = unwrapExpr(expr);
  if (ts.isIdentifier(u)) {
    return [{ baseName: u.text, kind: 'extends' }];
  }
  // Support `@nestjs/mapped-types`: PartialType(BaseDto), PickType(BaseDto, ['a']), OmitType(BaseDto, ['b']), IntersectionType(A, B)
  if (ts.isCallExpression(u)) {
    const helperName = getCalleeName(u.expression);
    if (
      (helperName === 'PartialType' || helperName === 'RequiredType') &&
      u.arguments.length >= 1
    ) {
      const inner = extractHeritageRefsFromExpr(u.arguments[0]);
      return inner.map((ref) => ({ ...ref, kind: ref.kind === 'extends' ? 'partial' : ref.kind }));
    }
    if (helperName === 'PickType' && u.arguments.length >= 2) {
      const inner = extractHeritageRefsFromExpr(u.arguments[0]);
      const keys = extractStringArrayLiteral(u.arguments[1]);
      return inner.map((ref) => ({ baseName: ref.baseName, kind: 'pick', keys }));
    }
    if (helperName === 'OmitType' && u.arguments.length >= 2) {
      const inner = extractHeritageRefsFromExpr(u.arguments[0]);
      const keys = extractStringArrayLiteral(u.arguments[1]);
      return inner.map((ref) => ({ baseName: ref.baseName, kind: 'omit', keys }));
    }
    if (helperName === 'IntersectionType' && u.arguments.length >= 1) {
      const all: DtoHeritageRef[] = [];
      for (const arg of u.arguments) {
        all.push(...extractHeritageRefsFromExpr(arg));
      }
      return all;
    }
  }
  return [];
}

function collectDtosFromSourceFile(
  sf: ts.SourceFile,
  normPath: string,
  side: DtoSide,
  registry: DtoRegistry,
): void {
  const localEntries = new Map<string, DtoEntry>();

  const getOrCreateEntry = (typeName: string): DtoEntry => {
    let entry = localEntries.get(typeName);
    if (!entry) {
      entry = { fields: new Set<string>(), heritage: [] };
      localEntries.set(typeName, entry);
    }
    return entry;
  };

  const addField = (typeName: string, fieldName: string): void => {
    getOrCreateEntry(typeName).fields.add(fieldName);
  };

  const addHeritage = (typeName: string, ref: DtoHeritageRef): void => {
    const entry = getOrCreateEntry(typeName);
    if (
      !entry.heritage.some(
        (h) =>
          h.baseName === ref.baseName &&
          h.kind === ref.kind &&
          (h.keys?.join(',') ?? '') === (ref.keys?.join(',') ?? ''),
      )
    ) {
      entry.heritage.push(ref);
    }
  };

  const visit = (node: ts.Node): void => {
    if (ts.isInterfaceDeclaration(node)) {
      const name = node.name.text;
      getOrCreateEntry(name);
      for (const member of node.members) {
        if (ts.isPropertySignature(member)) {
          const prop = extractPropertyName(member.name);
          if (prop) addField(name, prop);
        }
      }
      if (node.heritageClauses) {
        for (const clause of node.heritageClauses) {
          for (const t of clause.types) {
            for (const ref of extractHeritageRefsFromExpr(t.expression)) {
              addHeritage(name, ref);
            }
          }
        }
      }
    } else if (ts.isClassDeclaration(node) && node.name) {
      const name = node.name.text;
      const decNames = getDecorators(node)
        .map(getDecoratorCall)
        .filter((d): d is NonNullable<typeof d> => d !== null)
        .map((d) => d.name);
      const isControllerOrModule = decNames.some(
        (d) => d === 'Controller' || d === 'Module' || d === 'Component' || d === 'NgModule',
      );
      if (!isControllerOrModule) {
        let hasClassData = false;
        for (const member of node.members) {
          if (ts.isPropertyDeclaration(member)) {
            const mods = ts.canHaveModifiers(member) ? ts.getModifiers(member) ?? [] : [];
            const isPrivateOrStatic = mods.some(
              (m) =>
                m.kind === ts.SyntaxKind.PrivateKeyword ||
                m.kind === ts.SyntaxKind.StaticKeyword,
            );
            if (isPrivateOrStatic) continue;
            const prop = extractPropertyName(member.name);
            if (prop) {
              addField(name, prop);
              hasClassData = true;
            }
          } else if (ts.isConstructorDeclaration(member)) {
            for (const param of member.parameters) {
              const mods = ts.canHaveModifiers(param) ? ts.getModifiers(param) ?? [] : [];
              const isPublicParam = mods.some(
                (m) =>
                  m.kind === ts.SyntaxKind.PublicKeyword ||
                  m.kind === ts.SyntaxKind.ReadonlyKeyword,
              );
              if (isPublicParam && ts.isIdentifier(param.name)) {
                addField(name, param.name.text);
                hasClassData = true;
              }
            }
          }
        }
        if (node.heritageClauses) {
          for (const clause of node.heritageClauses) {
            for (const t of clause.types) {
              const refs = extractHeritageRefsFromExpr(t.expression);
              for (const ref of refs) {
                addHeritage(name, ref);
                hasClassData = true;
              }
            }
          }
        }
        if (hasClassData) {
          getOrCreateEntry(name);
        }
      }
    } else if (ts.isTypeAliasDeclaration(node)) {
      const name = node.name.text;
      const collectTypeNode = (t: ts.TypeNode): void => {
        if (ts.isTypeLiteralNode(t)) {
          for (const prop of extractInlineTypeLiteralFields(t)) {
            addField(name, prop);
          }
        } else if (ts.isIntersectionTypeNode(t)) {
          for (const sub of t.types) collectTypeNode(sub);
        } else if (ts.isTypeReferenceNode(t) && ts.isIdentifier(t.typeName)) {
          const refName = t.typeName.text;
          if (
            (refName === 'Partial' || refName === 'Required' || refName === 'Readonly') &&
            t.typeArguments &&
            t.typeArguments.length >= 1
          ) {
            collectTypeNode(t.typeArguments[0]);
          } else if (
            refName === 'Pick' &&
            t.typeArguments &&
            t.typeArguments.length >= 2 &&
            ts.isTypeReferenceNode(t.typeArguments[0]) &&
            ts.isIdentifier(t.typeArguments[0].typeName)
          ) {
            addHeritage(name, {
              baseName: t.typeArguments[0].typeName.text,
              kind: 'pick',
              keys: extractStringKeysFromTypeNode(t.typeArguments[1]),
            });
          } else if (
            refName === 'Omit' &&
            t.typeArguments &&
            t.typeArguments.length >= 2 &&
            ts.isTypeReferenceNode(t.typeArguments[0]) &&
            ts.isIdentifier(t.typeArguments[0].typeName)
          ) {
            addHeritage(name, {
              baseName: t.typeArguments[0].typeName.text,
              kind: 'omit',
              keys: extractStringKeysFromTypeNode(t.typeArguments[1]),
            });
          } else {
            addHeritage(name, { baseName: refName, kind: 'extends' });
          }
        }
      };
      collectTypeNode(node.type);
    }

    ts.forEachChild(node, visit);
  };

  visit(sf);

  // Record relative imports & barrel re-exports so same-name DTOs across ANY custom monorepo
  // folder names (e.g. `my-api/` vs `my-web/`) resolve directly to their imported source file!
  const baseNoExt = stripTsJsExt(normPath);
  const importsMap = new Map<string, DtoImportRef>();
  const reExportTargets: string[] = [];
  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier) && stmt.importClause) {
      const targetBase = resolveRelativeImportPath(normPath, stmt.moduleSpecifier.text);
      if (!targetBase) continue;
      if (stmt.importClause.name) {
        importsMap.set(stmt.importClause.name.text, {
          targetBaseNoExt: targetBase,
          importedName: stmt.importClause.name.text,
        });
      }
      const bindings = stmt.importClause.namedBindings;
      if (bindings && ts.isNamedImports(bindings)) {
        for (const el of bindings.elements) {
          importsMap.set(el.name.text, {
            targetBaseNoExt: targetBase,
            importedName: el.propertyName ? el.propertyName.text : el.name.text,
          });
        }
      }
    } else if (
      ts.isExportDeclaration(stmt) &&
      stmt.moduleSpecifier &&
      ts.isStringLiteral(stmt.moduleSpecifier)
    ) {
      const targetBase = resolveRelativeImportPath(normPath, stmt.moduleSpecifier.text);
      if (targetBase) {
        reExportTargets.push(targetBase);
      }
    }
  }
  if (importsMap.size > 0) {
    registry.fileImports.set(normPath, importsMap);
  }
  if (reExportTargets.length > 0) {
    registry.barrelReExports.set(baseNoExt, reExportTargets);
  }

  // Commit local entries strictly scoped by file, workspace bucket, and side (NEVER merge FE & BE!)
  const wsBucket = extractWorkspaceBucket(normPath);
  const isExplicitShared = SHARED_PATH_RE.test(normPath);
  for (const [typeName, entry] of localEntries.entries()) {
    registry.byFileAndType.set(`${normPath}::${typeName}`, entry);
    registry.byBaseNoExtAndType.set(`${baseNoExt}::${typeName}`, entry);
    if (wsBucket) {
      const wsKey = `${wsBucket}::${typeName}`;
      if (!registry.byWorkspaceAndType.has(wsKey) || DTO_FILE_RE.test(normPath)) {
        registry.byWorkspaceAndType.set(wsKey, entry);
      }
    }
    const sideKey = `${side}::${typeName}`;
    // Prefer dedicated DTO/type files over inline duplicates on the same side
    if (!registry.bySideAndType.has(sideKey) || DTO_FILE_RE.test(normPath)) {
      registry.bySideAndType.set(sideKey, entry);
    }
    // Only populate global `sharedByType` for genuine shared paths (or root non-workspace files),
    // preventing custom monorepo folders like `my-api/` from overwriting `my-web/`!
    if (side === 'shared' && (isExplicitShared || !wsBucket)) {
      if (!registry.sharedByType.has(typeName) || DTO_FILE_RE.test(normPath)) {
        registry.sharedByType.set(typeName, entry);
      }
    }
  }
}

function lookupDtoByBaseNoExt(
  baseNoExt: string,
  typeName: string,
  registry: DtoRegistry,
  depth = 0,
): DtoEntry | undefined {
  if (depth > 3) return undefined;
  const direct =
    registry.byBaseNoExtAndType.get(`${baseNoExt}::${typeName}`) ??
    registry.byBaseNoExtAndType.get(`${baseNoExt}/index::${typeName}`);
  if (direct) return direct;
  const barrels =
    registry.barrelReExports.get(baseNoExt) ?? registry.barrelReExports.get(`${baseNoExt}/index`);
  if (barrels) {
    for (const target of barrels) {
      const found = lookupDtoByBaseNoExt(target, typeName, registry, depth + 1);
      if (found) return found;
    }
  }
  return undefined;
}

function lookupScopedDtoEntry(
  typeName: string,
  registry: DtoRegistry,
  ctx: DtoResolveContext,
): DtoEntry | undefined {
  // 1. Exact file definition always wins
  const exact = registry.byFileAndType.get(`${ctx.filePath}::${typeName}`);
  if (exact) return exact;
  // 2. Follow explicit relative import from `ctx.filePath` (100% accurate under ANY folder naming!)
  const impRef = registry.fileImports.get(ctx.filePath)?.get(typeName);
  if (impRef) {
    const imported = lookupDtoByBaseNoExt(impRef.targetBaseNoExt, impRef.importedName, registry);
    if (imported) return imported;
  }
  // 3. Same workspace bucket (e.g. `my-web` stays isolated from `my-api` even if neither matches standard regexes)
  const wsBucket = ctx.workspace ?? extractWorkspaceBucket(ctx.filePath);
  if (wsBucket) {
    const sameWs = registry.byWorkspaceAndType.get(`${wsBucket}::${typeName}`);
    if (sameWs) return sameWs;
  }
  // 4. Same-side definition (FE looks up FE; BE looks up BE — NEVER cross-contaminate!)
  const sameSide = registry.bySideAndType.get(`${ctx.side}::${typeName}`);
  if (sameSide) return sameSide;
  // 5. Truly shared package definition
  return registry.sharedByType.get(typeName);
}

function resolveDtoFields(
  typeName: string,
  registry: DtoRegistry,
  ctx: DtoResolveContext,
  visited = new Set<string>(),
): string[] {
  const visitKey = `${ctx.side}::${ctx.filePath}::${typeName}`;
  if (visited.has(visitKey)) return [];
  visited.add(visitKey);

  const entry = lookupScopedDtoEntry(typeName, registry, ctx);
  if (!entry) return [];

  const out = new Set<string>(entry.fields);
  for (const ref of entry.heritage) {
    const baseFields = resolveDtoFields(ref.baseName, registry, ctx, visited);
    if (ref.kind === 'pick' && ref.keys && ref.keys.length > 0) {
      const pickSet = new Set(ref.keys);
      for (const field of baseFields) {
        if (pickSet.has(field)) out.add(field);
      }
    } else if (ref.kind === 'omit' && ref.keys && ref.keys.length > 0) {
      const omitSet = new Set(ref.keys);
      for (const field of baseFields) {
        if (!omitSet.has(field)) out.add(field);
      }
    } else {
      for (const field of baseFields) {
        out.add(field);
      }
    }
  }
  return Array.from(out).sort();
}

function resolveTypeNodeToDto(
  typeNode: ts.TypeNode | undefined,
  registry: DtoRegistry,
  ctx: DtoResolveContext,
): { typeName?: string; fields: string[] } {
  if (!typeNode) return { fields: [] };

  if (ts.isParenthesizedTypeNode(typeNode)) {
    return resolveTypeNodeToDto(typeNode.type, registry, ctx);
  }
  if (ts.isArrayTypeNode(typeNode)) {
    return resolveTypeNodeToDto(typeNode.elementType, registry, ctx);
  }
  if (ts.isTypeLiteralNode(typeNode)) {
    return { fields: Array.from(new Set(extractInlineTypeLiteralFields(typeNode))).sort() };
  }
  if (ts.isIntersectionTypeNode(typeNode)) {
    const merged = new Set<string>();
    let firstName: string | undefined;
    for (const sub of typeNode.types) {
      const resolved = resolveTypeNodeToDto(sub, registry, ctx);
      if (!firstName && resolved.typeName) firstName = resolved.typeName;
      for (const f of resolved.fields) merged.add(f);
    }
    return { typeName: firstName, fields: Array.from(merged).sort() };
  }
  if (ts.isUnionTypeNode(typeNode)) {
    const nonNullTypes = typeNode.types.filter(
      (t) =>
        t.kind !== ts.SyntaxKind.NullKeyword &&
        t.kind !== ts.SyntaxKind.UndefinedKeyword &&
        !(ts.isLiteralTypeNode(t) && t.literal.kind === ts.SyntaxKind.NullKeyword),
    );
    if (nonNullTypes.length === 1) {
      return resolveTypeNodeToDto(nonNullTypes[0], registry, ctx);
    }
  }
  if (ts.isTypeReferenceNode(typeNode)) {
    const typeName = ts.isIdentifier(typeNode.typeName)
      ? typeNode.typeName.text
      : typeNode.typeName.getText();
    if (
      typeName === 'Pick' &&
      typeNode.typeArguments &&
      typeNode.typeArguments.length >= 2
    ) {
      const base = resolveTypeNodeToDto(typeNode.typeArguments[0], registry, ctx);
      const keys = new Set(extractStringKeysFromTypeNode(typeNode.typeArguments[1]));
      return {
        typeName: base.typeName,
        fields: base.fields.filter((f) => keys.has(f)),
      };
    }
    if (
      typeName === 'Omit' &&
      typeNode.typeArguments &&
      typeNode.typeArguments.length >= 2
    ) {
      const base = resolveTypeNodeToDto(typeNode.typeArguments[0], registry, ctx);
      const keys = new Set(extractStringKeysFromTypeNode(typeNode.typeArguments[1]));
      return {
        typeName: base.typeName,
        fields: base.fields.filter((f) => !keys.has(f)),
      };
    }
    if (
      GENERIC_WRAPPER_TYPES.has(typeName) &&
      typeNode.typeArguments &&
      typeNode.typeArguments.length > 0
    ) {
      return resolveTypeNodeToDto(typeNode.typeArguments[0], registry, ctx);
    }
    const fields = resolveDtoFields(typeName, registry, ctx);
    return { typeName, fields };
  }

  return { fields: [] };
}

function scanRepoDtoFiles(
  repoPath: string,
  registry: DtoRegistry,
  alreadyParsed: Set<string>,
  workspaceSideMap?: Map<string, DtoSide>,
): void {
  if (!repoPath || !fs.existsSync(repoPath)) return;
  let scanned = 0;
  const MAX_DTO_FILES = 150;

  const walk = (dir: string, depth: number): void => {
    if (depth > 8 || scanned >= MAX_DTO_FILES) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (scanned >= MAX_DTO_FILES) return;
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
        walk(path.join(dir, entry.name), depth + 1);
      } else if (entry.isFile() && DTO_FILE_RE.test(entry.name)) {
        const abs = path.join(dir, entry.name);
        const rel = normalizeFilePath(path.relative(repoPath, abs));
        if (alreadyParsed.has(rel)) continue;
        scanned++;
        try {
          const stat = fs.statSync(abs);
          if (stat.size > 2 * 1024 * 1024) continue;
          const text = fs.readFileSync(abs, 'utf8');
          const sf = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
          const side = classifyDtoSide(rel, undefined, workspaceSideMap);
          collectDtosFromSourceFile(sf, rel, side, registry);
        } catch {
          // ignore unreadable files
        }
      }
    }
  };

  walk(repoPath, 0);
}

// ============================================================================
// Helper: Extract Return Fields / Object Keys / Destructured Fields / Request Fields
// ============================================================================

function extractObjectLiteralKeys(obj: ts.ObjectLiteralExpression): string[] {
  const keys: string[] = [];
  for (const prop of obj.properties) {
    if (ts.isPropertyAssignment(prop)) {
      const name = extractPropertyName(prop.name);
      if (name) keys.push(name);
    } else if (ts.isShorthandPropertyAssignment(prop)) {
      keys.push(prop.name.text);
    }
  }
  return Array.from(new Set(keys)).sort();
}

function collectClassInjectedTypes(cls: ts.ClassDeclaration): Map<string, string> {
  const propToClass = new Map<string, string>();
  for (const member of cls.members) {
    if (ts.isConstructorDeclaration(member)) {
      for (const param of member.parameters) {
        if (
          ts.isIdentifier(param.name) &&
          param.type &&
          ts.isTypeReferenceNode(param.type) &&
          ts.isIdentifier(param.type.typeName)
        ) {
          propToClass.set(param.name.text, param.type.typeName.text);
        }
      }
    } else if (ts.isPropertyDeclaration(member) && ts.isIdentifier(member.name)) {
      if (
        member.type &&
        ts.isTypeReferenceNode(member.type) &&
        ts.isIdentifier(member.type.typeName)
      ) {
        propToClass.set(member.name.text, member.type.typeName.text);
      }
    }
  }
  return propToClass;
}

function inferReturnFieldsFromBlock(
  body: ts.Block | undefined,
  registry: DtoRegistry,
  ctx: DtoResolveContext,
  serviceReturnByClassMethod: Map<string, { typeName?: string; fields: string[] }>,
  uniqueServiceReturnByMethod: Map<string, { typeName?: string; fields: string[] }>,
  controllerPropTypes: Map<string, string>,
): { typeName?: string; fields: string[] } {
  if (!body) return { fields: [] };
  let result: { typeName?: string; fields: string[] } = { fields: [] };

  const visit = (node: ts.Node): void => {
    if (result.fields.length > 0) return;
    if (ts.isReturnStatement(node) && node.expression) {
      let expr = node.expression;
      if (ts.isAwaitExpression(expr)) expr = expr.expression;
      if (ts.isAsExpression(expr)) {
        const resolved = resolveTypeNodeToDto(expr.type, registry, ctx);
        if (resolved.fields.length > 0 || resolved.typeName) {
          result = resolved;
          return;
        }
      }
      const u = unwrapExpr(expr);
      if (ts.isObjectLiteralExpression(u)) {
        const keys = extractObjectLiteralKeys(u);
        if (keys.length > 0) {
          result = { fields: keys };
          return;
        }
      } else if (ts.isNewExpression(u)) {
        const clsName = getCalleeName(u.expression);
        if (clsName) {
          const fields = resolveDtoFields(clsName, registry, ctx);
          if (fields.length > 0) {
            result = { typeName: clsName, fields };
            return;
          }
        }
      } else if (ts.isCallExpression(u)) {
        const callee = unwrapExpr(u.expression);
        const methodName = getCalleeName(callee);
        if (methodName) {
          // 1. Prefer exact `ClassName.methodName` lookup via injected service property type
          if (ts.isPropertyAccessExpression(callee)) {
            const recvPropName = getCalleeName(callee.expression);
            if (recvPropName) {
              const svcClassName = controllerPropTypes.get(recvPropName);
              if (svcClassName) {
                const exactMatch = serviceReturnByClassMethod.get(`${svcClassName}.${methodName}`);
                if (exactMatch) {
                  result = exactMatch;
                  return;
                }
              }
            }
          }
          // 2. Fallback to unqualified method name ONLY if unambiguous (defined in strictly 1 service class)
          if (uniqueServiceReturnByMethod.has(methodName)) {
            result = uniqueServiceReturnByMethod.get(methodName)!;
            return;
          }
        }
      }
    }
    if (node !== body && ts.isFunctionLike(node)) return;
    ts.forEachChild(node, visit);
  };

  ts.forEachChild(body, visit);
  return result;
}

function findEnclosingCallerName(node: ts.Node, fallbackFile: string): string {
  let cur: ts.Node | undefined = node.parent;
  while (cur) {
    if (ts.isClassDeclaration(cur) && cur.name) {
      return cur.name.text;
    }
    if (ts.isFunctionDeclaration(cur) && cur.name) {
      return cur.name.text;
    }
    if (ts.isVariableDeclaration(cur) && ts.isIdentifier(cur.name)) {
      if (
        cur.initializer &&
        (ts.isArrowFunction(cur.initializer) || ts.isFunctionExpression(cur.initializer))
      ) {
        return cur.name.text;
      }
    }
    cur = cur.parent;
  }
  return path.posix.basename(fallbackFile).replace(TS_JS_EXT_RE, '');
}

function findEnclosingFunctionNode(node: ts.Node): ts.FunctionLikeDeclaration | undefined {
  let cur: ts.Node | undefined = node.parent;
  while (cur) {
    if (
      ts.isFunctionDeclaration(cur) ||
      ts.isFunctionExpression(cur) ||
      ts.isArrowFunction(cur) ||
      ts.isMethodDeclaration(cur) ||
      ts.isConstructorDeclaration(cur) ||
      ts.isGetAccessorDeclaration(cur) ||
      ts.isSetAccessorDeclaration(cur)
    ) {
      return cur;
    }
    cur = cur.parent;
  }
  return undefined;
}

function findLocalVarDeclaration(
  identName: string,
  fromNode: ts.Node,
  sf: ts.SourceFile,
): ts.VariableDeclaration | ts.ParameterDeclaration | null {
  let cur: ts.Node | undefined = fromNode.parent;
  while (cur) {
    if (ts.isFunctionLike(cur)) {
      for (const p of cur.parameters) {
        if (ts.isIdentifier(p.name) && p.name.text === identName) return p;
      }
    }
    if (ts.isBlock(cur) || ts.isSourceFile(cur) || ts.isCaseClause(cur) || ts.isDefaultClause(cur)) {
      for (const stmt of cur.statements) {
        if (stmt.getStart(sf) >= fromNode.getStart(sf)) continue;
        if (ts.isVariableStatement(stmt)) {
          for (const decl of stmt.declarationList.declarations) {
            if (ts.isIdentifier(decl.name) && decl.name.text === identName) {
              return decl;
            }
          }
        }
      }
    }
    cur = cur.parent;
  }
  return null;
}

const IGNORED_ACCESSED_PROPS = new Set([
  // Promise / Fetch / RxJS
  'then',
  'catch',
  'finally',
  'ok',
  'status',
  'statusText',
  'headers',
  'json',
  'text',
  'blob',
  'arrayBuffer',
  'clone',
  'pipe',
  'subscribe',
  'data',
  // Array.prototype & Iterable methods/properties
  'length',
  'map',
  'flatMap',
  'flat',
  'filter',
  'forEach',
  'reduce',
  'reduceRight',
  'find',
  'findIndex',
  'findLast',
  'findLastIndex',
  'some',
  'every',
  'slice',
  'splice',
  'includes',
  'indexOf',
  'lastIndexOf',
  'push',
  'pop',
  'shift',
  'unshift',
  'join',
  'sort',
  'toSorted',
  'reverse',
  'toReversed',
  'concat',
  'at',
  'entries',
  'keys',
  'values',
  'fill',
  'copyWithin',
  // Object / Map / Set prototype
  'toString',
  'toLocaleString',
  'valueOf',
  'hasOwnProperty',
  'constructor',
  'size',
  'get',
  'set',
  'has',
  'delete',
  'clear',
]);

function collectAccessedPropsOnIdentifier(scope: ts.Node, varName: string): string[] {
  const props = new Set<string>();

  const visit = (n: ts.Node): void => {
    if (
      ts.isPropertyAccessExpression(n) &&
      ts.isIdentifier(n.expression) &&
      n.expression.text === varName
    ) {
      // Skip method invocations like `reports.find(...)` / `items.some(...)`: JSON DTOs only have data fields
      if (n.parent && ts.isCallExpression(n.parent) && n.parent.expression === n) {
        ts.forEachChild(n, visit);
        return;
      }
      const prop = n.name.text;
      if (!IGNORED_ACCESSED_PROPS.has(prop)) {
        props.add(prop);
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(scope);
  return Array.from(props).sort();
}

function inferFrontendExpectedType(
  callNode: ts.CallExpression,
  registry: DtoRegistry,
  ctx: DtoResolveContext,
  isFetch: boolean,
): { expectedType?: string; expectedFields: string[] } {
  // 1. Direct type argument on call: `this.http.post<OrderResponse>(...)` / `axios.post<OrderResponse>(...)`
  if (callNode.typeArguments && callNode.typeArguments.length > 0) {
    const resolved = resolveTypeNodeToDto(callNode.typeArguments[0], registry, ctx);
    if (resolved.fields.length > 0 || resolved.typeName) {
      return { expectedType: resolved.typeName, expectedFields: resolved.fields };
    }
  }

  // 2. Walk immediate expression wrapper (`await`, `as Type`, variable declaration, return statement)
  let exprRoot: ts.Node = callNode;
  while (exprRoot.parent) {
    const p = exprRoot.parent;
    if (ts.isAwaitExpression(p) || ts.isParenthesizedExpression(p)) {
      exprRoot = p;
      continue;
    }
    if (ts.isAsExpression(p)) {
      const resolved = resolveTypeNodeToDto(p.type, registry, ctx);
      if (resolved.fields.length > 0 || resolved.typeName) {
        return { expectedType: resolved.typeName, expectedFields: resolved.fields };
      }
      exprRoot = p;
      continue;
    }
    break;
  }

  const enclosingFn = findEnclosingFunctionNode(callNode);
  const enclosingBlock =
    enclosingFn && enclosingFn.body && ts.isBlock(enclosingFn.body)
      ? enclosingFn.body
      : enclosingFn;

  // 3. Variable declaration binding (`const res: OrderResponse = ...` or `const { totalPrice, status } = ...`)
  if (exprRoot.parent && ts.isVariableDeclaration(exprRoot.parent)) {
    const decl = exprRoot.parent;
    if (decl.type) {
      const resolved = resolveTypeNodeToDto(decl.type, registry, ctx);
      if (resolved.fields.length > 0 || resolved.typeName) {
        return { expectedType: resolved.typeName, expectedFields: resolved.fields };
      }
    }
    if (ts.isObjectBindingPattern(decl.name)) {
      const boundFields: string[] = [];
      for (const el of decl.name.elements) {
        const key = el.propertyName
          ? extractPropertyName(el.propertyName)
          : ts.isIdentifier(el.name)
            ? el.name.text
            : null;
        if (key && key !== 'data') boundFields.push(key);
        if (key === 'data' && ts.isObjectBindingPattern(el.name)) {
          for (const inner of el.name.elements) {
            const innerKey = inner.propertyName
              ? extractPropertyName(inner.propertyName)
              : ts.isIdentifier(inner.name)
                ? inner.name.text
                : null;
            if (innerKey) boundFields.push(innerKey);
          }
        }
      }
      if (boundFields.length > 0) {
        return { expectedFields: Array.from(new Set(boundFields)).sort() };
      }
    }
    // For `const res = await fetch(...)`, inspect subsequent `res.json()` statement in same block
    if (isFetch && ts.isIdentifier(decl.name) && enclosingBlock) {
      const resVarName = decl.name.text;
      let jsonInferred: { expectedType?: string; expectedFields: string[] } | null = null;
      const scanJson = (n: ts.Node): void => {
        if (jsonInferred) return;
        if (
          ts.isCallExpression(n) &&
          ts.isPropertyAccessExpression(n.expression) &&
          ts.isIdentifier(n.expression.expression) &&
          n.expression.expression.text === resVarName &&
          n.expression.name.text === 'json'
        ) {
          let cur: ts.Node = n;
          while (cur.parent) {
            const par = cur.parent;
            if (ts.isAwaitExpression(par) || ts.isParenthesizedExpression(par)) {
              cur = par;
              continue;
            }
            if (ts.isAsExpression(par)) {
              const resolved = resolveTypeNodeToDto(par.type, registry, ctx);
              if (resolved.fields.length > 0 || resolved.typeName) {
                jsonInferred = { expectedType: resolved.typeName, expectedFields: resolved.fields };
                return;
              }
              cur = par;
              continue;
            }
            break;
          }
          if (cur.parent && ts.isVariableDeclaration(cur.parent)) {
            const jsonDecl = cur.parent;
            if (jsonDecl.type) {
              const resolved = resolveTypeNodeToDto(jsonDecl.type, registry, ctx);
              if (resolved.fields.length > 0 || resolved.typeName) {
                jsonInferred = { expectedType: resolved.typeName, expectedFields: resolved.fields };
                return;
              }
            }
            if (ts.isObjectBindingPattern(jsonDecl.name)) {
              const fields: string[] = [];
              for (const el of jsonDecl.name.elements) {
                const key = el.propertyName
                  ? extractPropertyName(el.propertyName)
                  : ts.isIdentifier(el.name)
                    ? el.name.text
                    : null;
                if (key) fields.push(key);
              }
              if (fields.length > 0) {
                jsonInferred = { expectedFields: Array.from(new Set(fields)).sort() };
                return;
              }
            }
            if (ts.isIdentifier(jsonDecl.name)) {
              const accessed = collectAccessedPropsOnIdentifier(enclosingBlock, jsonDecl.name.text);
              if (accessed.length > 0) {
                jsonInferred = { expectedFields: accessed };
                return;
              }
            }
          }
        }
        ts.forEachChild(n, scanJson);
      };
      scanJson(enclosingBlock);
      if (jsonInferred) return jsonInferred;
    }

    // For `const res = await axios.post(...)`, check `res.data.<field>`
    if (!isFetch && ts.isIdentifier(decl.name) && enclosingBlock) {
      const varName = decl.name.text;
      const dataProps = new Set<string>();
      const scanData = (n: ts.Node): void => {
        if (
          ts.isPropertyAccessExpression(n) &&
          ts.isPropertyAccessExpression(n.expression) &&
          ts.isIdentifier(n.expression.expression) &&
          n.expression.expression.text === varName &&
          n.expression.name.text === 'data'
        ) {
          if (!(n.parent && ts.isCallExpression(n.parent) && n.parent.expression === n)) {
            if (!IGNORED_ACCESSED_PROPS.has(n.name.text)) {
              dataProps.add(n.name.text);
            }
          }
        }
        ts.forEachChild(n, scanData);
      };
      scanData(enclosingBlock);
      if (dataProps.size > 0) {
        return { expectedFields: Array.from(dataProps).sort() };
      }
    }
  }

  // 4. Enclosing function explicit return type
  if (enclosingFn?.type) {
    const resolved = resolveTypeNodeToDto(enclosingFn.type, registry, ctx);
    if (resolved.fields.length > 0 || resolved.typeName) {
      return { expectedType: resolved.typeName, expectedFields: resolved.fields };
    }
  }

  // 5. Chained `.subscribe((res) => ...)` or `.then((data) => ...)`
  let chainNode: ts.Node = callNode;
  while (
    chainNode.parent &&
    ts.isPropertyAccessExpression(chainNode.parent) &&
    chainNode.parent.parent &&
    ts.isCallExpression(chainNode.parent.parent)
  ) {
    const outerCall = chainNode.parent.parent;
    const outerMethod = chainNode.parent.name.text;
    if (outerMethod === 'subscribe' || outerMethod === 'then') {
      const cb = outerCall.arguments[0] ? unwrapExpr(outerCall.arguments[0]) : undefined;
      if (cb && (ts.isArrowFunction(cb) || ts.isFunctionExpression(cb)) && cb.parameters.length > 0) {
        const firstParam = cb.parameters[0];
        if (firstParam.type) {
          const resolved = resolveTypeNodeToDto(firstParam.type, registry, ctx);
          if (resolved.fields.length > 0 || resolved.typeName) {
            return { expectedType: resolved.typeName, expectedFields: resolved.fields };
          }
        }
        if (ts.isObjectBindingPattern(firstParam.name)) {
          const fields: string[] = [];
          for (const el of firstParam.name.elements) {
            const key = el.propertyName
              ? extractPropertyName(el.propertyName)
              : ts.isIdentifier(el.name)
                ? el.name.text
                : null;
            if (key) fields.push(key);
          }
          if (fields.length > 0) {
            return { expectedFields: Array.from(new Set(fields)).sort() };
          }
        } else if (ts.isIdentifier(firstParam.name)) {
          const accessed = collectAccessedPropsOnIdentifier(cb.body, firstParam.name.text);
          if (accessed.length > 0) {
            return { expectedFields: accessed };
          }
        }
      }
    }
    chainNode = outerCall;
  }

  return { expectedFields: [] };
}

function extractRequestBodyFieldsFromExpr(
  expr: ts.Expression | undefined,
  fromNode: ts.Node,
  sf: ts.SourceFile,
  registry: DtoRegistry,
  ctx: DtoResolveContext,
  depth = 0,
): string[] {
  if (!expr || depth > 3) return [];
  const u = unwrapExpr(expr);

  // `JSON.stringify(payload)`
  if (
    ts.isCallExpression(u) &&
    ts.isPropertyAccessExpression(unwrapExpr(u.expression)) &&
    (unwrapExpr(u.expression) as ts.PropertyAccessExpression).name.text === 'stringify' &&
    u.arguments.length >= 1
  ) {
    return extractRequestBodyFieldsFromExpr(u.arguments[0], fromNode, sf, registry, ctx, depth + 1);
  }

  if (ts.isObjectLiteralExpression(u)) {
    return extractObjectLiteralKeys(u);
  }

  if (ts.isIdentifier(u)) {
    const decl = findLocalVarDeclaration(u.text, fromNode, sf);
    if (decl) {
      if (decl.type) {
        const resolved = resolveTypeNodeToDto(decl.type, registry, ctx);
        if (resolved.fields.length > 0) return resolved.fields;
      }
      if (ts.isVariableDeclaration(decl) && decl.initializer) {
        return extractRequestBodyFieldsFromExpr(decl.initializer, decl, sf, registry, ctx, depth + 1);
      }
    }
  }

  return [];
}

function parseHttpMethodLiteral(raw: string | undefined): FullStackApiCall['method'] | null {
  const val = raw?.trim().toUpperCase();
  if (val === 'GET' || val === 'POST' || val === 'PUT' || val === 'PATCH' || val === 'DELETE') {
    return val;
  }
  return null;
}

function resolveStaticHttpMethodExpr(
  expr: ts.Expression,
  fromNode: ts.Node,
  sf: ts.SourceFile,
  depth = 0,
): FullStackApiCall['method'] | null {
  if (depth > 3) return null;
  const direct = parseHttpMethodLiteral(extractStringLiteral(expr));
  if (direct) return direct;
  const u = unwrapExpr(expr);
  if (ts.isIdentifier(u)) {
    const decl = findLocalVarDeclaration(u.text, fromNode, sf);
    if (decl && ts.isVariableDeclaration(decl) && decl.initializer) {
      // Only resolve const declarations to avoid stale values on reassigned `let method`
      const declList = decl.parent;
      const isConst =
        ts.isVariableDeclarationList(declList) &&
        Boolean(declList.flags & ts.NodeFlags.Const);
      if (isConst) {
        return resolveStaticHttpMethodExpr(decl.initializer, decl, sf, depth + 1);
      }
    }
  }
  return null;
}

function extractKyGotBodyFields(
  optionsArg: ts.Expression | undefined,
  fromNode: ts.Node,
  sf: ts.SourceFile,
  registry: DtoRegistry,
  ctx: DtoResolveContext,
  depth = 0,
): string[] {
  if (!optionsArg || depth > 3) return [];
  const u = unwrapExpr(optionsArg);
  if (ts.isObjectLiteralExpression(u)) {
    for (const prop of u.properties) {
      if (ts.isPropertyAssignment(prop) && ts.isIdentifier(prop.name)) {
        if (prop.name.text === 'json' || prop.name.text === 'body') {
          return extractRequestBodyFieldsFromExpr(prop.initializer, fromNode, sf, registry, ctx);
        }
      } else if (
        ts.isShorthandPropertyAssignment(prop) &&
        (prop.name.text === 'json' || prop.name.text === 'body')
      ) {
        return extractRequestBodyFieldsFromExpr(prop.name, fromNode, sf, registry, ctx);
      }
    }
    return [];
  }
  if (ts.isIdentifier(u)) {
    const decl = findLocalVarDeclaration(u.text, fromNode, sf);
    if (decl && ts.isVariableDeclaration(decl) && decl.initializer) {
      return extractKyGotBodyFields(decl.initializer, decl, sf, registry, ctx, depth + 1);
    }
  }
  return [];
}

function extractFetchOptions(
  optionsArg: ts.Expression | undefined,
  callNode: ts.CallExpression,
  sf: ts.SourceFile,
  registry: DtoRegistry,
  ctx: DtoResolveContext,
): { method: FullStackApiCall['method']; requestFields: string[] } {
  if (!optionsArg) return { method: 'GET', requestFields: [] };

  const resolveFromObj = (
    obj: ts.ObjectLiteralExpression,
    depth: number,
  ): {
    method: FullStackApiCall['method'] | null;
    hasDynamicMethod: boolean;
    requestFields: string[];
  } => {
    let method: FullStackApiCall['method'] | null = null;
    let hasDynamicMethod = false;
    let requestFields: string[] = [];

    for (const prop of obj.properties) {
      if (ts.isPropertyAssignment(prop) && ts.isIdentifier(prop.name)) {
        if (prop.name.text === 'method') {
          const resolvedVerb = resolveStaticHttpMethodExpr(prop.initializer, callNode, sf);
          if (resolvedVerb) {
            method = resolvedVerb;
            hasDynamicMethod = false;
          } else {
            // Dynamic `{ method: httpMethod }` / `{ method: HTTP_POST }` / ternary — NEVER force to 'GET'!
            method = null;
            hasDynamicMethod = true;
          }
        } else if (prop.name.text === 'body') {
          requestFields = extractRequestBodyFieldsFromExpr(
            prop.initializer,
            callNode,
            sf,
            registry,
            ctx,
          );
        }
      } else if (ts.isShorthandPropertyAssignment(prop)) {
        if (prop.name.text === 'method') {
          // Shorthand `{ method }` — resolve const if static, else treat as dynamic ('REQUEST')!
          const resolvedVerb = resolveStaticHttpMethodExpr(prop.name, callNode, sf);
          if (resolvedVerb) {
            method = resolvedVerb;
            hasDynamicMethod = false;
          } else {
            method = null;
            hasDynamicMethod = true;
          }
        } else if (prop.name.text === 'body') {
          requestFields = extractRequestBodyFieldsFromExpr(
            prop.name,
            callNode,
            sf,
            registry,
            ctx,
          );
        }
      } else if (ts.isSpreadAssignment(prop) && depth < 3) {
        const spreadResolved = resolveFromExpr(prop.expression, depth + 1);
        if (spreadResolved.method) {
          method = spreadResolved.method;
          hasDynamicMethod = false;
        } else if (spreadResolved.hasDynamicMethod) {
          hasDynamicMethod = true;
        }
        if (requestFields.length === 0 && spreadResolved.requestFields.length > 0) {
          requestFields = spreadResolved.requestFields;
        }
      }
    }
    return { method, hasDynamicMethod, requestFields };
  };

  const resolveFromExpr = (
    expr: ts.Expression,
    depth: number,
  ): {
    method: FullStackApiCall['method'] | null;
    hasDynamicMethod: boolean;
    requestFields: string[];
  } => {
    if (depth > 3) return { method: null, hasDynamicMethod: true, requestFields: [] };
    const u = unwrapExpr(expr);
    if (ts.isObjectLiteralExpression(u)) {
      return resolveFromObj(u, depth);
    }
    if (ts.isIdentifier(u)) {
      const decl = findLocalVarDeclaration(u.text, callNode, sf);
      if (decl && ts.isVariableDeclaration(decl) && decl.initializer) {
        const initRes = resolveFromExpr(decl.initializer, depth + 1);
        // Also check subsequent `reqInit.method = ...` assignments in enclosing block
        let cur: ts.Node | undefined = callNode.parent;
        while (cur && !ts.isBlock(cur) && !ts.isSourceFile(cur)) cur = cur.parent;
        if (cur && (ts.isBlock(cur) || ts.isSourceFile(cur))) {
          for (const stmt of cur.statements) {
            if (stmt.getStart(sf) >= callNode.getStart(sf)) break;
            if (
              ts.isExpressionStatement(stmt) &&
              ts.isBinaryExpression(stmt.expression) &&
              stmt.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
              ts.isPropertyAccessExpression(stmt.expression.left) &&
              ts.isIdentifier(stmt.expression.left.expression) &&
              stmt.expression.left.expression.text === u.text &&
              stmt.expression.left.name.text === 'method'
            ) {
              const resolvedVerb = resolveStaticHttpMethodExpr(stmt.expression.right, stmt, sf);
              if (resolvedVerb) {
                initRes.method = resolvedVerb;
                initRes.hasDynamicMethod = false;
              } else {
                initRes.method = null;
                initRes.hasDynamicMethod = true;
              }
            }
          }
        }
        return initRes;
      }
      // Parameter (`opts: RequestInit`) or external variable whose object cannot be statically resolved
      return { method: null, hasDynamicMethod: true, requestFields: [] };
    }
    return { method: null, hasDynamicMethod: true, requestFields: [] };
  };

  const resolved = resolveFromExpr(optionsArg, 0);
  if (resolved.method && !resolved.hasDynamicMethod) {
    return { method: resolved.method, requestFields: resolved.requestFields };
  }
  // If options/method was a variable, shorthand `{ method }`, dynamic expression, or opaque spread,
  // use 'REQUEST' so `method-mismatch` is skipped rather than falsely assuming 'GET'!
  return {
    method: resolved.hasDynamicMethod ? 'REQUEST' : 'GET',
    requestFields: resolved.requestFields,
  };
}

function isNonHttpTypeNode(typeNode: ts.TypeNode | undefined): boolean {
  if (!typeNode) return false;
  if (ts.isParenthesizedTypeNode(typeNode)) {
    return isNonHttpTypeNode(typeNode.type);
  }
  if (ts.isUnionTypeNode(typeNode)) {
    return typeNode.types.some((t) => isNonHttpTypeNode(t));
  }
  if (ts.isTypeReferenceNode(typeNode) && ts.isIdentifier(typeNode.typeName)) {
    return NON_HTTP_CONSTRUCTORS.has(typeNode.typeName.text);
  }
  return false;
}

function isNonHttpInitializerExpr(expr: ts.Expression | undefined): boolean {
  if (!expr) return false;
  const init = unwrapExpr(expr);
  if (ts.isNewExpression(init)) {
    const ctor = getCalleeName(init.expression);
    if (ctor && NON_HTTP_CONSTRUCTORS.has(ctor)) return true;
  }
  return false;
}

function collectNonHttpVarsInFile(sf: ts.SourceFile): Set<string> {
  const nonHttpVars = new Set<string>();
  const visit = (node: ts.Node): void => {
    // 1. Local / module variable declarations: `const client = new Map()` or `let api: Map<string, string>`
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
      if (isNonHttpInitializerExpr(node.initializer) || isNonHttpTypeNode(node.type)) {
        nonHttpVars.add(node.name.text);
      }
    }
    // 2. Class property declarations: `private readonly client = new Map()`, `private api: Map<string, string>`, `#client = new Map()`
    else if (
      ts.isPropertyDeclaration(node) &&
      (ts.isIdentifier(node.name) || ts.isPrivateIdentifier(node.name))
    ) {
      if (isNonHttpInitializerExpr(node.initializer) || isNonHttpTypeNode(node.type)) {
        nonHttpVars.add(node.name.text);
      }
    }
    // 3. Function / constructor parameters: `function evict(api: Map<string, string>)`, `constructor(private client = new Map())`
    else if (ts.isParameter(node) && ts.isIdentifier(node.name)) {
      if (isNonHttpInitializerExpr(node.initializer) || isNonHttpTypeNode(node.type)) {
        nonHttpVars.add(node.name.text);
      }
    }
    // 4. Assignments: `this.client = new Map()` or `client = new Set()`
    else if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      isNonHttpInitializerExpr(node.right)
    ) {
      const left = unwrapExpr(node.left);
      if (ts.isIdentifier(left)) {
        nonHttpVars.add(left.text);
      } else if (ts.isPropertyAccessExpression(left)) {
        nonHttpVars.add(left.name.text);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return nonHttpVars;
}

function isRealHttpReceiver(expr: ts.Expression, nonHttpVars: Set<string>): boolean {
  const u = unwrapExpr(expr);
  const receiverName = getCalleeName(u) ?? '';
  if (!receiverName) return false;
  if (nonHttpVars.has(receiverName)) return false;
  if (NON_HTTP_RECEIVER_RE.test(receiverName)) return false;

  // Reject `new Map().get(...)`, `req.headers.get(...)`, `url.searchParams.get(...)`
  if (ts.isNewExpression(u)) {
    const ctor = getCalleeName(u.expression);
    if (ctor && NON_HTTP_CONSTRUCTORS.has(ctor)) return false;
  }

  return (
    HTTP_RECEIVER_EXACT_RE.test(receiverName) || HTTP_RECEIVER_SUFFIX_RE.test(receiverName)
  );
}

// ============================================================================
// Express Router Mount Prefix Collector (`app.use('/api/prefix', router)`)
// ============================================================================

interface ExpressMountRegistry {
  byFileAndRouter: Map<string, string>;
  byTargetFile: Map<string, string>;
  byRouterName: Map<string, string>;
}

function resolveRelativeImportPath(fromFile: string, specifier: string): string | null {
  if (!specifier.startsWith('.')) return null;
  const dir = path.posix.dirname(fromFile);
  const joined = normalizeFilePath(path.posix.join(dir, specifier));
  return joined.replace(/\.(?:[cm]?[jt]sx?)$/i, '');
}

function collectExpressMountsFromSourceFile(
  sf: ts.SourceFile,
  normPath: string,
  mounts: ExpressMountRegistry,
): void {
  // Collect imports mapping local identifier -> normalized import path (without ext)
  const importedFromByIdent = new Map<string, string>();
  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier) && stmt.importClause) {
      const resolvedBase = resolveRelativeImportPath(normPath, stmt.moduleSpecifier.text);
      if (!resolvedBase) continue;
      if (stmt.importClause.name) {
        importedFromByIdent.set(stmt.importClause.name.text, resolvedBase);
      }
      const bindings = stmt.importClause.namedBindings;
      if (bindings && ts.isNamedImports(bindings)) {
        for (const el of bindings.elements) {
          importedFromByIdent.set(el.name.text, resolvedBase);
        }
      }
    }
  }

  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'use' &&
      node.arguments.length >= 2
    ) {
      const receiverName = getCalleeName(node.expression.expression) ?? '';
      if (EXPRESS_ROUTER_NAMES_RE.test(receiverName)) {
        const prefix = extractStringLiteral(node.arguments[0]);
        if (prefix && prefix.startsWith('/')) {
          // Last argument (or any router argument) may be the mounted sub-router
          for (let i = 1; i < node.arguments.length; i++) {
            const arg = unwrapExpr(node.arguments[i]);
            if (ts.isIdentifier(arg)) {
              const routerName = arg.text;
              mounts.byFileAndRouter.set(`${normPath}::${routerName}`, prefix);
              mounts.byRouterName.set(routerName, prefix);
              const importBase = importedFromByIdent.get(routerName);
              if (importBase) {
                mounts.byTargetFile.set(importBase, prefix);
              }
            }
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
}

function scanRepoExpressMounts(
  repoPath: string,
  mounts: ExpressMountRegistry,
  alreadyParsed: Set<string>,
): void {
  if (!repoPath || !fs.existsSync(repoPath)) return;
  let scanned = 0;
  const MAX_SCAN = 60;
  const EXPRESS_ENTRY_RE = /(?:app|server|index|main|routes|router)\.[cm]?[jt]s$/i;

  const walk = (dir: string, depth: number): void => {
    if (depth > 6 || scanned >= MAX_SCAN) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (scanned >= MAX_SCAN) return;
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
        walk(path.join(dir, entry.name), depth + 1);
      } else if (entry.isFile() && EXPRESS_ENTRY_RE.test(entry.name) && !TEST_FILE_RE.test(entry.name)) {
        const abs = path.join(dir, entry.name);
        const rel = normalizeFilePath(path.relative(repoPath, abs));
        if (alreadyParsed.has(rel)) continue;
        scanned++;
        try {
          const stat = fs.statSync(abs);
          if (stat.size > 1024 * 1024) continue;
          const text = fs.readFileSync(abs, 'utf8');
          if (text.includes('.use(')) {
            const sf = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
            collectExpressMountsFromSourceFile(sf, rel, mounts);
          }
        } catch {
          // ignore
        }
      }
    }
  };

  walk(repoPath, 0);
}

function lookupExpressMountPrefix(
  normPath: string,
  routerName: string,
  mounts: ExpressMountRegistry,
): string {
  const sameFile = mounts.byFileAndRouter.get(`${normPath}::${routerName}`);
  if (sameFile) return sameFile;
  const pathNoExt = normPath.replace(/\.(?:[cm]?[jt]sx?)$/i, '');
  const byFile = mounts.byTargetFile.get(pathNoExt);
  if (byFile) return byFile;
  // Also match index files (e.g. `foo/index.ts` imported as `foo`)
  if (pathNoExt.endsWith('/index')) {
    const byDir = mounts.byTargetFile.get(pathNoExt.slice(0, -'/index'.length));
    if (byDir) return byDir;
  }
  if (routerName !== 'app' && routerName !== 'router') {
    const byName = mounts.byRouterName.get(routerName);
    if (byName) return byName;
  }
  return '';
}

function extractNextRouteHandlerPath(normPath: string): string | null {
  const m = normPath.match(NEXT_ROUTE_HANDLER_RE);
  if (!m) return null;
  const relDir = m[1];
  const segments = relDir
    .split('/')
    .filter((s) => s.length > 0 && !(s.startsWith('(') && s.endsWith(')')))
    .map((s) => {
      if (s.startsWith('[') && s.endsWith(']')) {
        const paramName = s.slice(1, -1).replace(/^\.\.\./, '');
        return `:${paramName || 'param'}`;
      }
      return s;
    });
  return `/${segments.join('/')}`;
}

// ============================================================================
// Main Entrypoint: analyzeFullStackMonorepo
// ============================================================================

export function analyzeFullStackMonorepo(
  files: ParsedFileDiff[],
  runId: string,
  unitIdByFile: Map<string, string>,
  repoPath?: string,
  rulesOrOptions?: ReviewRule[] | FullStackBridgeOptions,
): { report: FullStackMonorepoReport; contractFindings: Finding[] } {
  const rules: ReviewRule[] | undefined = Array.isArray(rulesOrOptions)
    ? rulesOrOptions
    : rulesOrOptions?.rules;

  const { detectedStacks, isMonorepo, stackFileCounts } = detectTechStacks(files);

  const registry: DtoRegistry = {
    byFileAndType: new Map(),
    byBaseNoExtAndType: new Map(),
    byWorkspaceAndType: new Map(),
    bySideAndType: new Map(),
    sharedByType: new Map(),
    fileImports: new Map(),
    barrelReExports: new Map(),
  };

  interface RawParsedEntry {
    file: ParsedFileDiff;
    normPath: string;
    sf: ts.SourceFile;
    profile: ReturnType<typeof classifyFileTechStack>;
  }

  interface ParsedEntry extends RawParsedEntry {
    side: DtoSide;
    workspace: string | null;
  }

  const rawEntries: RawParsedEntry[] = [];
  const parsedPathSet = new Set<string>();
  const filesByPath = new Map<string, ParsedFileDiff>();
  const addedLinesByPath = new Map<string, Set<number>>();
  const workspaceSideMap = new Map<string, DtoSide>();

  for (const file of files) {
    const normPath = normalizeFilePath(file.path);
    filesByPath.set(normPath, file);
    filesByPath.set(file.path, file);

    if (file.status === 'deleted' || file.isNoise || file.isBinary) continue;
    if (!TS_JS_EXT_RE.test(normPath) || TEST_FILE_RE.test(normPath)) continue;

    const content = reconstructSourceWithLineNumbers(file);
    if (!content) continue;

    addedLinesByPath.set(normPath, getAddedLineSet(file, content.split('\n').length));

    const scriptKind = JSX_EXT_RE.test(normPath) ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
    const sf = ts.createSourceFile(normPath, content, ts.ScriptTarget.Latest, true, scriptKind);
    const profile = classifyFileTechStack(file);

    // Infer workspace side from files inside custom monorepo roots (e.g. `my-api/` vs `my-web/`)
    const ws = extractWorkspaceBucket(normPath);
    if (ws && !SHARED_PATH_RE.test(normPath)) {
      if (profile.isNestJs || profile.isExpress) {
        workspaceSideMap.set(ws, 'backend');
      } else if (
        (profile.isAngular || profile.isReact || profile.isNextJs) &&
        !NEXT_ROUTE_HANDLER_RE.test(normPath)
      ) {
        if (!workspaceSideMap.has(ws)) {
          workspaceSideMap.set(ws, 'frontend');
        }
      }
    }

    rawEntries.push({ file, normPath, sf, profile });
    parsedPathSet.add(normPath);
  }

  const parsedEntries: ParsedEntry[] = [];
  for (const raw of rawEntries) {
    const side = classifyDtoSide(raw.normPath, raw.profile, workspaceSideMap);
    const workspace = extractWorkspaceBucket(raw.normPath);
    collectDtosFromSourceFile(raw.sf, raw.normPath, side, registry);
    parsedEntries.push({ ...raw, side, workspace });
  }

  // Optionally supplement DTO definitions from repo disk when available
  if (repoPath) {
    scanRepoDtoFiles(repoPath, registry, parsedPathSet, workspaceSideMap);
  }

  // Build backend service method return-type maps keyed by `ClassName.methodName`
  const serviceReturnByClassMethod = new Map<string, { typeName?: string; fields: string[] }>();
  const methodReturnCandidates = new Map<string, Array<{ typeName?: string; fields: string[] }>>();

  for (const entry of parsedEntries) {
    if (!entry.profile.isNestJs && !entry.profile.isExpress) continue;
    const ctx: DtoResolveContext = {
      side: 'backend',
      filePath: entry.normPath,
      workspace: entry.workspace,
    };
    const visitSvc = (node: ts.Node): void => {
      if (ts.isClassDeclaration(node)) {
        const decs = getDecorators(node)
          .map(getDecoratorCall)
          .filter((d): d is NonNullable<typeof d> => d !== null);
        if (decs.some((d) => d.name === 'Controller')) return;
        const svcClassName = node.name?.text;
        for (const member of node.members) {
          if (ts.isMethodDeclaration(member) && ts.isIdentifier(member.name)) {
            const mName = member.name.text;
            const resolved = resolveTypeNodeToDto(member.type, registry, ctx);
            if (resolved.fields.length > 0 || resolved.typeName) {
              if (svcClassName) {
                serviceReturnByClassMethod.set(`${svcClassName}.${mName}`, resolved);
              }
              const list = methodReturnCandidates.get(mName) ?? [];
              list.push(resolved);
              methodReturnCandidates.set(mName, list);
            }
          }
        }
      }
      ts.forEachChild(node, visitSvc);
    };
    visitSvc(entry.sf);
  }

  // Only expose unqualified method fallback when unambiguous (1 service class defines that method)
  const uniqueServiceReturnByMethod = new Map<string, { typeName?: string; fields: string[] }>();
  for (const [mName, candidates] of methodReturnCandidates.entries()) {
    if (candidates.length === 1) {
      uniqueServiceReturnByMethod.set(mName, candidates[0]);
    }
  }

  // Collect Express router mount prefixes (`app.use('/api/prefix', subRouter)`)
  const expressMounts: ExpressMountRegistry = {
    byFileAndRouter: new Map(),
    byTargetFile: new Map(),
    byRouterName: new Map(),
  };
  for (const entry of parsedEntries) {
    if (entry.profile.isExpress || entry.profile.isNestJs || entry.side === 'backend') {
      collectExpressMountsFromSourceFile(entry.sf, entry.normPath, expressMounts);
    }
  }
  if (repoPath) {
    scanRepoExpressMounts(repoPath, expressMounts, parsedPathSet);
  }

  // Side metadata maps (keep shared `FullStackEndpoint` / `FullStackApiCall` interfaces 100% compatible)
  const endpointVersionsById = new Map<string, EndpointVersionInfo>();
  const endpointScopeSpanById = new Map<string, { start: number; end: number }>();
  const callVersionById = new Map<string, string | null>();
  const callRequestFieldsById = new Map<string, string[]>();
  const callLineSpanById = new Map<string, { start: number; end: number }>();

  const toVersionInfo = (ver: string | null): EndpointVersionInfo => ({
    versions: ver ? [ver] : [],
    isNeutral: false,
  });

  // 1. Extract Backend Endpoints (NestJS + Express + Next.js Route Handlers)
  const endpoints: FullStackEndpoint[] = [];
  let endpointSeq = 0;

  for (const entry of parsedEntries) {
    const { sf, normPath, profile, workspace } = entry;
    const nextRoutePath = extractNextRouteHandlerPath(normPath);
    const isBackendEntry = profile.isNestJs || profile.isExpress || nextRoutePath !== null;
    if (!isBackendEntry) continue;

    const beCtx: DtoResolveContext = { side: 'backend', filePath: normPath, workspace };

    // 1a. Next.js App Router Route Handlers (`app/api/**/route.ts`)
    if (nextRoutePath !== null) {
      const scanResponseJsonFields = (body: ts.Node): string[] => {
        let fields: string[] = [];
        const scan = (n: ts.Node): void => {
          if (fields.length > 0) return;
          if (
            ts.isCallExpression(n) &&
            ts.isPropertyAccessExpression(n.expression) &&
            n.expression.name.text === 'json' &&
            n.arguments.length > 0
          ) {
            const first = unwrapExpr(n.arguments[0]);
            if (ts.isObjectLiteralExpression(first)) {
              fields = extractObjectLiteralKeys(first);
            }
          }
          ts.forEachChild(n, scan);
        };
        scan(body);
        return fields;
      };

      const nextHttpMethods: Record<string, FullStackEndpoint['method']> = {
        GET: 'GET',
        POST: 'POST',
        PUT: 'PUT',
        PATCH: 'PATCH',
        DELETE: 'DELETE',
      };

      for (const stmt of sf.statements) {
        const mods = ts.canHaveModifiers(stmt) ? ts.getModifiers(stmt) ?? [] : [];
        const isExported = mods.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
        if (!isExported) continue;

        if (ts.isFunctionDeclaration(stmt) && stmt.name && stmt.name.text in nextHttpMethods) {
          const method = nextHttpMethods[stmt.name.text];
          const epId = `ep-${++endpointSeq}`;
          endpoints.push({
            id: epId,
            method,
            normalizedPath: normalizeApiPath(nextRoutePath),
            rawPath: nextRoutePath,
            framework: 'express',
            controllerName: 'NextRouteHandler',
            handlerName: stmt.name.text,
            filePath: normPath,
            line: lineOfNode(sf, stmt),
            requestFields: [],
            responseFields: stmt.body ? scanResponseJsonFields(stmt.body) : [],
            hasAuthGuard: false,
          });
          endpointVersionsById.set(epId, toVersionInfo(extractApiVersion(nextRoutePath)));
          endpointScopeSpanById.set(epId, nodeLineSpan(sf, stmt));
        } else if (ts.isVariableStatement(stmt)) {
          for (const decl of stmt.declarationList.declarations) {
            if (ts.isIdentifier(decl.name) && decl.name.text in nextHttpMethods && decl.initializer) {
              const init = unwrapExpr(decl.initializer);
              const method = nextHttpMethods[decl.name.text];
              const epId = `ep-${++endpointSeq}`;
              endpoints.push({
                id: epId,
                method,
                normalizedPath: normalizeApiPath(nextRoutePath),
                rawPath: nextRoutePath,
                framework: 'express',
                controllerName: 'NextRouteHandler',
                handlerName: decl.name.text,
                filePath: normPath,
                line: lineOfNode(sf, decl),
                requestFields: [],
                responseFields:
                  ts.isArrowFunction(init) || ts.isFunctionExpression(init)
                    ? scanResponseJsonFields(init.body)
                    : [],
                hasAuthGuard: false,
              });
              endpointVersionsById.set(epId, toVersionInfo(extractApiVersion(nextRoutePath)));
              endpointScopeSpanById.set(epId, nodeLineSpan(sf, decl));
            }
          }
        }
      }
      continue;
    }

    const visitBackend = (node: ts.Node): void => {
      // 1b. NestJS @Controller(...)
      if (ts.isClassDeclaration(node)) {
        const classDecs = getDecorators(node)
          .map(getDecoratorCall)
          .filter((d): d is NonNullable<typeof d> => d !== null);
        const ctrlDec = classDecs.find((d) => d.name === 'Controller');
        if (ctrlDec) {
          const controllerPrefix = extractStringLiteral(ctrlDec.args[0]) ?? '';
          const controllerVersionInfo = extractControllerVersions(ctrlDec, classDecs);
          const controllerName = node.name?.text ?? path.posix.basename(normPath);
          const controllerPropTypes = collectClassInjectedTypes(node);
          const controllerSpan = nodeLineSpan(sf, node);
          const classHasGuard = classDecs.some(
            (d) =>
              d.name === 'UseGuards' ||
              d.name === 'Auth' ||
              d.name === 'RequireAuth' ||
              d.name === 'Protected',
          );

          for (const member of node.members) {
            if (!ts.isMethodDeclaration(member)) continue;
            const methodDecs = getDecorators(member)
              .map((raw) => ({ raw, call: getDecoratorCall(raw) }))
              .filter(
                (
                  x,
                ): x is {
                  raw: ts.Decorator;
                  call: NonNullable<ReturnType<typeof getDecoratorCall>>;
                } => x.call !== null,
              );

            const httpDec = methodDecs.find((d) => d.call.name in HTTP_NEST_DECORATORS);
            if (!httpDec) continue;

            const method = HTTP_NEST_DECORATORS[httpDec.call.name];
            const routeSuffix = extractStringLiteral(httpDec.call.args[0]) ?? '';
            const rawPath = joinRouteSegments(controllerPrefix, routeSuffix);
            const normalizedPath = normalizeApiPath(rawPath);
            const methodVersionDec = methodDecs.find((d) => d.call.name === 'Version');
            const methodVersionInfo = methodVersionDec
              ? extractVersionSpecFromExpr(methodVersionDec.call.args[0])
              : { versions: [], isNeutral: false };
            const hasMethodVer =
              methodVersionInfo.isNeutral || methodVersionInfo.versions.length > 0;
            const hasControllerVer =
              controllerVersionInfo.isNeutral || controllerVersionInfo.versions.length > 0;
            const apiVersionInfo: EndpointVersionInfo = hasMethodVer
              ? methodVersionInfo
              : hasControllerVer
                ? controllerVersionInfo
                : toVersionInfo(extractApiVersion(rawPath));
            const handlerName = ts.isIdentifier(member.name) ? member.name.text : 'handler';
            const hasAuthGuard =
              classHasGuard ||
              methodDecs.some(
                (d) =>
                  d.call.name === 'UseGuards' ||
                  d.call.name === 'Auth' ||
                  d.call.name === 'RequireAuth' ||
                  d.call.name === 'Protected',
              );

            // Extract @Body() request DTO & fields
            let requestDto: string | undefined;
            let requestFields: string[] = [];
            for (const param of member.parameters) {
              const pDecs = getDecorators(param)
                .map(getDecoratorCall)
                .filter((d): d is NonNullable<typeof d> => d !== null);
              if (pDecs.some((d) => d.name === 'Body')) {
                const reqResolved = resolveTypeNodeToDto(param.type, registry, beCtx);
                requestDto = reqResolved.typeName;
                requestFields = reqResolved.fields;
                break;
              }
            }

            // Extract response DTO & fields
            let resResolved = resolveTypeNodeToDto(member.type, registry, beCtx);
            if (resResolved.fields.length === 0) {
              const bodyInferred = inferReturnFieldsFromBlock(
                member.body,
                registry,
                beCtx,
                serviceReturnByClassMethod,
                uniqueServiceReturnByMethod,
                controllerPropTypes,
              );
              if (bodyInferred.fields.length > 0 || bodyInferred.typeName) {
                resResolved = {
                  typeName: resResolved.typeName ?? bodyInferred.typeName,
                  fields: bodyInferred.fields,
                };
              }
            }

            const epId = `ep-${++endpointSeq}`;
            endpoints.push({
              id: epId,
              method,
              normalizedPath,
              rawPath,
              framework: 'nestjs',
              controllerName,
              handlerName,
              filePath: normPath,
              line: lineOfNode(sf, httpDec.raw),
              ...(requestDto ? { requestDto } : {}),
              ...(resResolved.typeName ? { responseDto: resResolved.typeName } : {}),
              requestFields,
              responseFields: resResolved.fields,
              hasAuthGuard,
            });
            endpointVersionsById.set(epId, apiVersionInfo);
            endpointScopeSpanById.set(epId, controllerSpan);
          }
        }
      }

      // 1c. Express: router.get('/...', ...) / app.post('/...', ...) with mount prefix resolution
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.arguments.length >= 2
      ) {
        const propName = node.expression.name.text.toLowerCase();
        const expressMethodMap: Record<string, FullStackEndpoint['method']> = {
          get: 'GET',
          post: 'POST',
          put: 'PUT',
          patch: 'PATCH',
          delete: 'DELETE',
          all: 'ALL',
        };
        const method = expressMethodMap[propName];
        const receiverName = getCalleeName(node.expression.expression) ?? '';
        if (method && EXPRESS_ROUTER_NAMES_RE.test(receiverName)) {
          const rawRoute = extractStringLiteral(node.arguments[0]);
          if (rawRoute && rawRoute.startsWith('/')) {
            const mountPrefix = lookupExpressMountPrefix(normPath, receiverName, expressMounts);
            const fullRawPath = mountPrefix
              ? joinRouteSegments(mountPrefix, rawRoute === '/' ? '' : rawRoute)
              : rawRoute;
            const hasAuthGuard = node.arguments.length >= 3;
            const handlerArg = unwrapExpr(node.arguments[node.arguments.length - 1]);
            let responseFields: string[] = [];
            if (ts.isArrowFunction(handlerArg) || ts.isFunctionExpression(handlerArg)) {
              const scanRes = (n: ts.Node): void => {
                if (responseFields.length > 0) return;
                if (
                  ts.isCallExpression(n) &&
                  ts.isPropertyAccessExpression(n.expression) &&
                  (n.expression.name.text === 'json' || n.expression.name.text === 'send') &&
                  n.arguments.length > 0
                ) {
                  const first = unwrapExpr(n.arguments[0]);
                  if (ts.isObjectLiteralExpression(first)) {
                    responseFields = extractObjectLiteralKeys(first);
                  }
                }
                ts.forEachChild(n, scanRes);
              };
              scanRes(handlerArg.body);
            }

            const epId = `ep-${++endpointSeq}`;
            endpoints.push({
              id: epId,
              method,
              normalizedPath: normalizeApiPath(fullRawPath),
              rawPath: fullRawPath,
              framework: 'express',
              controllerName: receiverName,
              handlerName: `${method} ${fullRawPath}`,
              filePath: normPath,
              line: lineOfNode(sf, node),
              requestFields: [],
              responseFields,
              hasAuthGuard,
            });
            endpointVersionsById.set(epId, toVersionInfo(extractApiVersion(fullRawPath)));
            endpointScopeSpanById.set(epId, nodeLineSpan(sf, node));
          }
        }
      }

      ts.forEachChild(node, visitBackend);
    };

    visitBackend(sf);
  }

  // Infer fallback frontend framework for plain `.ts`/`.js` API client files (e.g. `my-web/src/api/products.ts`)
  const defaultFrontendFramework: FullStackApiCall['framework'] = detectedStacks.includes('nextjs')
    ? 'nextjs'
    : detectedStacks.includes('angular') && !detectedStacks.includes('react')
      ? 'angular'
      : 'react';

  // 2. Extract Frontend API Calls (Angular + React + Next.js + plain client `.ts`/`.js` helpers)
  const frontendCalls: FullStackApiCall[] = [];
  let callSeq = 0;

  for (const entry of parsedEntries) {
    if (NEXT_ROUTE_HANDLER_RE.test(entry.normPath)) continue;
    const isExplicitFrontend =
      entry.profile.isAngular || entry.profile.isReact || entry.profile.isNextJs;
    const isBackendOnly =
      !isExplicitFrontend &&
      (entry.profile.isNestJs || entry.profile.isExpress || entry.side === 'backend');
    if (isBackendOnly) continue;

    const { sf, normPath, profile, workspace } = entry;
    const framework: FullStackApiCall['framework'] = profile.isAngular
      ? 'angular'
      : profile.isNextJs
        ? 'nextjs'
        : profile.isReact
          ? 'react'
          : defaultFrontendFramework;
    const feCtx: DtoResolveContext = { side: 'frontend', filePath: normPath, workspace };
    const nonHttpVars = collectNonHttpVarsInFile(sf);

    const visitFrontend = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        const callee = unwrapExpr(node.expression);

        // Case A: fetch(url, opts?)
        if (ts.isIdentifier(callee) && callee.text === 'fetch' && node.arguments.length >= 1) {
          const rawUrl = extractUrlFromExpr(node.arguments[0], sf);
          if (rawUrl && looksLikeApiUrl(rawUrl)) {
            const { method, requestFields } = extractFetchOptions(
              node.arguments[1],
              node,
              sf,
              registry,
              feCtx,
            );
            const expected = inferFrontendExpectedType(node, registry, feCtx, true);
            const callId = `call-${++callSeq}`;
            frontendCalls.push({
              id: callId,
              method,
              normalizedPath: normalizeApiPath(rawUrl),
              rawPath: rawUrl,
              framework,
              callerName: findEnclosingCallerName(node, normPath),
              filePath: normPath,
              line: lineOfNode(sf, node),
              ...(expected.expectedType ? { expectedType: expected.expectedType } : {}),
              expectedFields: expected.expectedFields,
            });
            callVersionById.set(callId, extractApiVersion(rawUrl));
            callLineSpanById.set(callId, nodeLineSpan(sf, node));
            if (requestFields.length > 0) {
              callRequestFieldsById.set(callId, requestFields);
            }
          }
        }

        // Case B: this.http.post<T>(url, ...) / axios.post<T>(url, ...) / ky.post(url, { json }) / apiClient.get<T>(url)
        // STRICT HTTP receiver guard: NEVER match Map.get('/...'), Set.delete('/...'), headers.get(...), etc.
        if (ts.isPropertyAccessExpression(callee) && node.arguments.length >= 1) {
          const methodKey = callee.name.text;
          const mappedMethod = HTTP_CLIENT_METHODS[methodKey];
          if (mappedMethod && isRealHttpReceiver(callee.expression, nonHttpVars)) {
            const receiverName = getCalleeName(callee.expression) ?? '';
            const isKyOrGot = KY_GOT_RECEIVER_RE.test(receiverName);
            let method = mappedMethod;
            let urlArg: ts.Expression | undefined = node.arguments[0];
            let bodyArg: ts.Expression | undefined =
              mappedMethod === 'POST' || mappedMethod === 'PUT' || mappedMethod === 'PATCH'
                ? node.arguments[1]
                : undefined;

            if (methodKey === 'request' && node.arguments.length >= 2) {
              const firstStr = extractStringLiteral(node.arguments[0])?.toUpperCase();
              if (
                firstStr === 'GET' ||
                firstStr === 'POST' ||
                firstStr === 'PUT' ||
                firstStr === 'PATCH' ||
                firstStr === 'DELETE'
              ) {
                method = firstStr;
                urlArg = node.arguments[1];
                bodyArg = node.arguments[2];
              }
            }

            const rawUrl = extractUrlFromExpr(urlArg, sf);
            if (rawUrl && looksLikeApiUrl(rawUrl)) {
              const expected = inferFrontendExpectedType(node, registry, feCtx, false);
              const requestFields = bodyArg
                ? isKyOrGot
                  ? extractKyGotBodyFields(bodyArg, node, sf, registry, feCtx)
                  : extractRequestBodyFieldsFromExpr(bodyArg, node, sf, registry, feCtx)
                : [];
              const callId = `call-${++callSeq}`;
              frontendCalls.push({
                id: callId,
                method,
                normalizedPath: normalizeApiPath(rawUrl),
                rawPath: rawUrl,
                framework,
                callerName: findEnclosingCallerName(node, normPath),
                filePath: normPath,
                line: lineOfNode(sf, node),
                ...(expected.expectedType ? { expectedType: expected.expectedType } : {}),
                expectedFields: expected.expectedFields,
              });
              callVersionById.set(callId, extractApiVersion(rawUrl));
              callLineSpanById.set(callId, nodeLineSpan(sf, node));
              if (requestFields.length > 0) {
                callRequestFieldsById.set(callId, requestFields);
              }
            }
          }
        }
      }

      ts.forEachChild(node, visitFrontend);
    };

    visitFrontend(sf);
  }

  // Helper: diff-line guard so untouched legacy lines don't emit findings unless EITHER
  // the FE call line OR the matched BE controller/endpoint changed in this PR!
  const isBridgeInPrDiffScope = (call: FullStackApiCall, endpoint?: FullStackEndpoint): boolean => {
    const feFile = filesByPath.get(call.filePath);
    if (!feFile || feFile.status !== 'modified') return true;
    const addedLines = addedLinesByPath.get(call.filePath);
    const span = callLineSpanById.get(call.id) ?? { start: call.line, end: call.line };
    if (rangeHasAddedLine(addedLines, span.start, span.end)) return true;

    // Also emit if the backend endpoint's file/controller was added or modified in this PR
    if (endpoint) {
      const beFile = filesByPath.get(endpoint.filePath);
      if (beFile) {
        if (beFile.status !== 'modified') return true;
        const beAdded = addedLinesByPath.get(endpoint.filePath);
        const epSpan = endpointScopeSpanById.get(endpoint.id) ?? {
          start: endpoint.line,
          end: endpoint.line,
        };
        if (rangeHasAddedLine(beAdded, epSpan.start, epSpan.end)) return true;
        // Check if backend controller deleted lines (e.g. removed `@Delete()` handler)
        for (const hunk of beFile.hunks) {
          for (const line of hunk.lines) {
            if (line.type === 'del') {
              const approxNew = hunk.newStart;
              if (approxNew >= epSpan.start - 5 && approxNew <= epSpan.end + 5) {
                return true;
              }
            }
          }
        }
      }
    }
    return false;
  };

  // 3. Match Frontend Calls <-> Backend Endpoints & Detect Contract Drift
  const bridges: FullStackContractBridge[] = [];
  const contractFindings: Finding[] = [];
  let bridgeSeq = 0;

  for (const call of frontendCalls) {
    const pathMatches = endpoints.filter((ep) => ep.normalizedPath === call.normalizedPath);

    if (pathMatches.length > 0) {
      const callVer = callVersionById.get(call.id) ?? extractApiVersion(call.rawPath);

      // Version check: preserve `/v1`, `/v2`, and NestJS `version: ['1', '2']` when comparing FE vs BE!
      const versionCompatible = pathMatches.filter((ep) => {
        const epVer =
          endpointVersionsById.get(ep.id) ?? toVersionInfo(extractApiVersion(ep.rawPath));
        return isApiVersionCompatible(callVer, epVer);
      });

      if (versionCompatible.length === 0) {
        // Explicit API version mismatch (e.g. FE calls /api/v1/products while BE only exposes /v2/products)
        const primaryEndpoint = pathMatches[0];
        const availableVersionsList = Array.from(
          new Set(
            pathMatches.flatMap((ep) => {
              const info =
                endpointVersionsById.get(ep.id) ?? toVersionInfo(extractApiVersion(ep.rawPath));
              return info.versions;
            }),
          ),
        );
        const availableVersions =
          availableVersionsList.length > 0 ? availableVersionsList.join(', ') : 'unversioned';
        const callVerLabel = callVer ?? 'unversioned';
        const detail = `API version mismatch: Frontend calls ${call.method} ${call.rawPath} (${callVerLabel}), but backend ${primaryEndpoint.controllerName} only exposes ${availableVersions} (${primaryEndpoint.rawPath}).`;

        const bridge: FullStackContractBridge = {
          id: `bridge-${++bridgeSeq}`,
          method: call.method,
          path: call.normalizedPath,
          frontendCall: call,
          backendEndpoint: primaryEndpoint,
          status: 'method-mismatch',
          driftDetails: [detail],
          severity: 'critical',
        };
        bridges.push(bridge);

        if (isBridgeInPrDiffScope(call, primaryEndpoint)) {
          const unitId =
            unitIdByFile.get(call.filePath) ??
            unitIdByFile.get(normalizeFilePath(call.filePath)) ??
            call.filePath;
          contractFindings.push({
            id: `fs-contract-version-${runId}-${bridge.id}`,
            runId,
            unitId,
            filePath: call.filePath,
            line: call.line,
            side: 'RIGHT',
            category: 'ast',
            severity: 'critical',
            source: 'ast-100',
            ruleId: 'fullstack-api-contract-drift',
            ruleName: 'Full-Stack FE↔BE API Contract Drift',
            title: `Lệch phiên bản API (${callVerLabel} ≠ ${availableVersions}) tại \`${call.method} ${call.normalizedPath}\``,
            message: `${detail} (Backend: \`${primaryEndpoint.filePath}:${primaryEndpoint.line}\`).`,
            suggestion: `Cập nhật version phía Frontend sang \`${availableVersions}\` hoặc bổ sung endpoint phiên bản \`${callVerLabel}\` trên \`${primaryEndpoint.controllerName}\`.`,
            codeSnippet: `${call.method} ${call.rawPath} ≠ ${primaryEndpoint.method} ${primaryEndpoint.rawPath}`,
            decision: 'pending',
            verified: true,
            confidence: 1.0,
          });
        }
        continue;
      }

      const methodMatch = versionCompatible.find(
        (ep) =>
          ep.method === call.method ||
          ep.method === 'ALL' ||
          call.method === 'REQUEST',
      );

      if (methodMatch) {
        // Exact path + version + method match -> verify Response DTO & Request Body DTO fields
        const driftDetails: string[] = [];
        let status: FullStackContractBridge['status'] = 'matched';
        let severity: FullStackContractBridge['severity'] = 'info';

        if (call.expectedFields.length > 0 && methodMatch.responseFields.length > 0) {
          const backendSet = new Set(methodMatch.responseFields);
          const missingFields = call.expectedFields.filter((f) => !backendSet.has(f));
          if (missingFields.length > 0) {
            status = 'dto-drift';
            severity = 'high';
            driftDetails.push(
              `Frontend expects field(s) [${missingFields.join(', ')}] on ${call.expectedType ?? 'response'}, missing from backend ${methodMatch.responseDto ?? `${methodMatch.controllerName}.${methodMatch.handlerName}()`} (returns [${methodMatch.responseFields.join(', ')}]).`,
            );
          }
        }

        // Request Body DTO comparison for POST/PUT/PATCH
        const feReqFields = callRequestFieldsById.get(call.id) ?? [];
        if (feReqFields.length > 0 && methodMatch.requestFields.length > 0) {
          const backendReqSet = new Set(methodMatch.requestFields);
          const unexpectedReqFields = feReqFields.filter((f) => !backendReqSet.has(f));
          if (unexpectedReqFields.length > 0) {
            status = 'dto-drift';
            severity = 'high';
            driftDetails.push(
              `Frontend sends request field(s) [${unexpectedReqFields.join(', ')}] not present in backend ${methodMatch.requestDto ?? `${methodMatch.controllerName}.${methodMatch.handlerName}() @Body()`} (expects [${methodMatch.requestFields.join(', ')}]).`,
            );
          }
        }

        const bridge: FullStackContractBridge = {
          id: `bridge-${++bridgeSeq}`,
          method: call.method,
          path: call.normalizedPath,
          frontendCall: call,
          backendEndpoint: methodMatch,
          status,
          driftDetails,
          severity,
        };
        bridges.push(bridge);

        if (status === 'dto-drift' && isBridgeInPrDiffScope(call, methodMatch)) {
          const unitId =
            unitIdByFile.get(call.filePath) ??
            unitIdByFile.get(normalizeFilePath(call.filePath)) ??
            call.filePath;
          contractFindings.push({
            id: `fs-contract-dto-${runId}-${bridge.id}`,
            runId,
            unitId,
            filePath: call.filePath,
            line: call.line,
            side: 'RIGHT',
            category: 'ast',
            severity: 'high',
            source: 'ast-100',
            ruleId: 'fullstack-api-contract-drift',
            ruleName: 'Full-Stack FE↔BE API Contract Drift',
            title: `Lệch DTO contract tại \`${call.method} ${call.normalizedPath}\``,
            message: `${driftDetails.join(' ')} (Backend: \`${methodMatch.filePath}:${methodMatch.line}\`).`,
            suggestion: `Đồng bộ lại tên field giữa Frontend (\`${call.expectedType ?? call.callerName}\`) và Backend DTO (\`${methodMatch.responseDto ?? methodMatch.requestDto ?? methodMatch.handlerName}\`) hoặc trích xuất shared contract interface vào package dùng chung.`,
            codeSnippet: `${call.method} ${call.rawPath} -> ${methodMatch.controllerName}.${methodMatch.handlerName}()`,
            decision: 'pending',
            verified: true,
            confidence: 1.0,
          });
        }
      } else {
        // Path & version match, but HTTP method mismatches
        const primaryEndpoint = versionCompatible[0];
        const availableMethods = Array.from(
          new Set(versionCompatible.map((e) => e.method)),
        ).join(', ');
        const detail = `Frontend calls ${call.method} ${call.normalizedPath}, but backend ${primaryEndpoint.controllerName} only exposes ${availableMethods} ${primaryEndpoint.normalizedPath}.`;

        const bridge: FullStackContractBridge = {
          id: `bridge-${++bridgeSeq}`,
          method: call.method,
          path: call.normalizedPath,
          frontendCall: call,
          backendEndpoint: primaryEndpoint,
          status: 'method-mismatch',
          driftDetails: [detail],
          severity: 'critical',
        };
        bridges.push(bridge);

        if (isBridgeInPrDiffScope(call, primaryEndpoint)) {
          const unitId =
            unitIdByFile.get(call.filePath) ??
            unitIdByFile.get(normalizeFilePath(call.filePath)) ??
            call.filePath;
          contractFindings.push({
            id: `fs-contract-method-${runId}-${bridge.id}`,
            runId,
            unitId,
            filePath: call.filePath,
            line: call.line,
            side: 'RIGHT',
            category: 'ast',
            severity: 'critical',
            source: 'ast-100',
            ruleId: 'fullstack-api-contract-drift',
            ruleName: 'Full-Stack FE↔BE API Contract Drift',
            title: `Sai HTTP Method tại \`${call.method} ${call.normalizedPath}\` (Backend chỉ có \`${availableMethods}\`)`,
            message: `${detail} (Backend: \`${primaryEndpoint.filePath}:${primaryEndpoint.line}\`).`,
            suggestion: `Đổi HTTP method phía Frontend sang \`${availableMethods}\` hoặc bổ sung handler \`@${call.method}\` tương ứng trên \`${primaryEndpoint.controllerName}\`.`,
            codeSnippet: `${call.method} ${call.rawPath} ≠ ${availableMethods} ${primaryEndpoint.rawPath}`,
            decision: 'pending',
            verified: true,
            confidence: 1.0,
          });
        }
      }
    } else if (endpoints.length > 0) {
      bridges.push({
        id: `bridge-${++bridgeSeq}`,
        method: call.method,
        path: call.normalizedPath,
        frontendCall: call,
        status: 'missing-backend',
        driftDetails: [
          `No matching backend endpoint found for ${call.method} ${call.normalizedPath} among ${endpoints.length} backend endpoint(s) in PR.`,
        ],
        severity: 'medium',
      });
    }
  }

  const contractDriftCount = bridges.filter(
    (b) => b.status === 'dto-drift' || b.status === 'method-mismatch',
  ).length;

  const stackLabel = detectedStacks.length > 0 ? detectedStacks.join(' + ') : 'none';
  const summary =
    bridges.length > 0
      ? `Detected ${stackLabel}${isMonorepo ? ' (Monorepo)' : ''}: ${frontendCalls.length} FE call(s), ${endpoints.length} BE endpoint(s), ${bridges.length} bridge(s), ${contractDriftCount} contract drift(s).`
      : `Detected ${stackLabel}${isMonorepo ? ' (Monorepo)' : ''}: ${frontendCalls.length} FE call(s), ${endpoints.length} BE endpoint(s).`;

  const report: FullStackMonorepoReport = {
    detectedStacks,
    isMonorepo,
    stackFileCounts,
    endpoints,
    frontendCalls,
    bridges,
    contractDriftCount,
    summary,
  };

  const governedFindings = applyFullStackRuleGovernance(
    stripInlineIgnoredFindings(contractFindings, filesByPath),
    rules,
  );

  return { report, contractFindings: governedFindings };
}
