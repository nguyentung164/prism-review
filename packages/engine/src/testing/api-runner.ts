import crypto from 'node:crypto';
import ts from 'typescript';
import type {
  BackendApiTestCaseResult,
  BackendApiTestKind,
  BackendApiVerificationReport,
  FullStackMonorepoReport,
  ParsedFileDiff,
  ReviewRun,
} from '@prism/shared';
import { analyzeFullStackMonorepo, normalizeApiPath } from '../analyzer/fullstack-bridge.js';
import { normalizeFilePath } from '../analyzer/fullstack-rules.js';

// ============================================================================
// Public Interfaces & Constants
// ============================================================================

export interface RunBackendApiVerificationOptions {
  apiBaseUrl: string;
  cookieHeader?: string;
  bearerToken?: string;
  timeoutMs?: number;
  maxEndpoints?: number;
}

export type HttpApiMethod = BackendApiTestCaseResult['method'];

export interface DiscoveredApiEndpoint {
  method: HttpApiMethod;
  /** Original raw path before param materialization (e.g. "/api/orders/:id") */
  rawPath: string;
  /** Normalized dedupe path (e.g. "/orders/:param") */
  normalizedPath: string;
  /** Executable path with dynamic params materialized (e.g. "/api/orders/1") */
  materializedPath: string;
  /** True when one or more path params (e.g. :id, :slug, {id}) were materialized */
  hasDynamicParams: boolean;
  /** Expected JSON response DTO property names when statically detected */
  expectedFields: string[];
  /** Probable backend controller / router file path (falls back to FE caller) */
  probableFilePath?: string;
  /** True if controller/router explicitly declares auth guard or middleware */
  hasAuthGuard: boolean;
  /** Discovery source priority (higher wins for ordering & file attribution) */
  source: 'bridge' | 'backend' | 'frontend';
}

const DEFAULT_TIMEOUT_MS = 5_000;
const MIN_TIMEOUT_MS = 250;
const MAX_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_ENDPOINTS = 8;
const MAX_ALLOWED_ENDPOINTS = 50;
const RESPONSE_PREVIEW_MAX_CHARS = 240;
const MAX_RESPONSE_BODY_CHARS = 64 * 1024;

const PROTECTED_PATH_RE =
  /admin|auth|account|profile|orders|billing|payments|settings|users|me|private/i;

const STATIC_ASSET_EXT_RE =
  /\.(?:png|jpe?g|gif|webp|svg|ico|css|scss|less|js|mjs|cjs|map|woff2?|ttf|eot|html|htm|txt|md|pdf|zip)$/i;

const TEST_FILE_RE = /\.(?:spec|test)\.[a-z0-9]+$/i;
const TS_JS_EXT_RE = /\.(?:[cm]?[jt]sx?)$/i;

const BASE_URL_TEMPLATE_PREFIX_RE =
  /^\$\{(?:this\.(?:apiUrl|apiRoot|apiBase|apiBaseUrl|baseUrl|endpoint|host|origin)|API_URL|API_BASE|API_BASE_URL|BASE_URL|NEXT_PUBLIC_API_URL|process\.env\.[A-Z0-9_]+|import\.meta\.env\.[A-Z0-9_]+|environment\.[A-Za-z0-9_.]+)\}/i;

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

const RESPONSE_ENVELOPE_KEYS = ['data', 'items', 'results', 'result', 'records', 'payload'];

const ERROR_BODY_ONLY_KEYS = new Set([
  'error',
  'errors',
  'message',
  'statusCode',
  'status',
  'code',
  'stack',
  'detail',
  'details',
  'ok',
]);

// ============================================================================
// 1. SSRF Security Guard (Loopback + RFC1918 Private LAN + Tailscale CGNAT)
// ============================================================================

function parseStrictIpv4(host: string): [number, number, number, number] | null {
  const parts = host.split('.');
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    if (part.length > 1 && part.startsWith('0')) return null;
    const value = Number(part);
    if (!Number.isInteger(value) || value < 0 || value > 255) return null;
    octets.push(value);
  }
  return [octets[0], octets[1], octets[2], octets[3]];
}

export function isAllowedApiHostname(hostname: string): boolean {
  const raw = hostname.trim().toLowerCase();
  if (!raw) return false;

  // Handle IPv6 literals (Node URL.hostname wraps IPv6 in brackets, e.g. "[::1]")
  if (raw.startsWith('[') || raw.includes(':')) {
    const bare = raw.replace(/^\[|\]$/g, '');
    return bare === '::1' || bare === '0:0:0:0:0:0:0:1';
  }

  const normalized = raw.endsWith('.') ? raw.slice(0, -1) : raw;
  if (normalized === 'localhost' || normalized.endsWith('.localhost')) {
    return true;
  }

  const ipv4 = parseStrictIpv4(normalized);
  if (!ipv4) return false;

  const [a, b] = ipv4;
  // Loopback: 127.0.0.0/8
  if (a === 127) return true;
  // RFC1918 Private LAN: 10.0.0.0/8
  if (a === 10) return true;
  // RFC1918 Private LAN: 172.16.0.0/12 (172.16.x.x - 172.31.x.x)
  if (a === 172 && b >= 16 && b <= 31) return true;
  // RFC1918 Private LAN: 192.168.0.0/16
  if (a === 192 && b === 168) return true;
  // Tailscale / CGNAT (RFC 6598): 100.64.0.0/10 (100.64.x.x - 100.127.x.x)
  if (a === 100 && b >= 64 && b <= 127) return true;

  return false;
}

export function validateApiBaseUrl(rawUrl: string): URL {
  const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!trimmed) {
    throw new Error('apiBaseUrl is required and must be a valid local/private http(s) URL.');
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid apiBaseUrl "${trimmed}": failed to parse URL.`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(
      `Blocked apiBaseUrl "${trimmed}": only http: and https: protocols are allowed (received "${parsed.protocol}").`,
    );
  }

  if (parsed.username || parsed.password) {
    throw new Error(
      `Blocked apiBaseUrl "${trimmed}": embedded URL credentials are not allowed; use bearerToken or cookieHeader options instead.`,
    );
  }

  if (!isAllowedApiHostname(parsed.hostname)) {
    throw new Error(
      `Blocked apiBaseUrl "${trimmed}": SSRF protection only permits loopback (localhost, 127.0.0.1, [::1]), RFC1918 private LAN (10.x, 172.16-31.x, 192.168.x), or Tailscale (100.64-127.x) hosts.`,
    );
  }

  return parsed;
}

export function isAllowedApiBaseUrl(rawUrl: string): boolean {
  try {
    validateApiBaseUrl(rawUrl);
    return true;
  } catch {
    return false;
  }
}

function buildSafeEndpointUrl(baseUrl: URL, materializedPath: string): string {
  const cleanEndpoint = `/${materializedPath.replace(/^\/+/, '')}`;
  const basePath = baseUrl.pathname.replace(/\/+$/, '');

  let combinedPath = cleanEndpoint;
  if (basePath && basePath !== '/') {
    const lowerBase = basePath.toLowerCase();
    const lowerEp = cleanEndpoint.toLowerCase();
    if (lowerEp === lowerBase || lowerEp.startsWith(`${lowerBase}/`)) {
      combinedPath = cleanEndpoint;
    } else {
      combinedPath = `${basePath}${cleanEndpoint}`;
    }
  }

  const finalUrl = new URL(combinedPath, baseUrl.origin);
  if (finalUrl.origin !== baseUrl.origin) {
    throw new Error(
      `Blocked endpoint "${materializedPath}": resolved origin "${finalUrl.origin}" escaped base origin "${baseUrl.origin}".`,
    );
  }
  return finalUrl.toString();
}

// ============================================================================
// 2. Path Normalization & Dynamic Parameter Materialization
// ============================================================================

function toHttpApiMethod(raw: string | undefined): HttpApiMethod | null {
  if (!raw) return null;
  const upper = raw.trim().toUpperCase();
  if (
    upper === 'GET' ||
    upper === 'POST' ||
    upper === 'PUT' ||
    upper === 'PATCH' ||
    upper === 'DELETE'
  ) {
    return upper;
  }
  if (upper === 'ALL' || upper === 'REQUEST') {
    return 'GET';
  }
  return null;
}

function cleanRawEndpointPath(raw: string): string {
  let cleaned = raw.trim();
  if (!cleaned) return '/';

  // Strip scheme + host (e.g. http://localhost:3000/api/orders -> /api/orders)
  cleaned = cleaned.replace(/^https?:\/\/[^/]+/i, '');
  // Strip query string and fragment
  cleaned = cleaned.replace(/[?#].*$/, '');
  // Strip leading base-URL template placeholder (e.g. ${this.apiUrl}/api/orders)
  cleaned = cleaned.replace(BASE_URL_TEMPLATE_PREFIX_RE, '');

  if (!cleaned.startsWith('/')) {
    cleaned = `/${cleaned}`;
  }
  cleaned = cleaned.replace(/\/{2,}/g, '/');
  if (cleaned.length > 1 && cleaned.endsWith('/')) {
    cleaned = cleaned.slice(0, -1);
  }
  return cleaned;
}

function joinPathSegments(prefix: string, suffix: string): string {
  const p = prefix.trim().replace(/^\/+|\/+$/g, '');
  const s = suffix.trim().replace(/^\/+|\/+$/g, '');
  if (!p && !s) return '/';
  if (!p) return `/${s}`;
  if (!s) return `/${p}`;
  return `/${p}/${s}`;
}

function sampleValueForParamName(paramName: string): string {
  const cleaned = paramName
    .trim()
    .replace(/^this\./, '')
    .replace(/\([^)]*\)$/, '')
    .split('.')
    .pop()
    ?.trim() ?? '';

  if (/^(?:uuid|guid)$|uuid$|guid$/i.test(cleaned)) {
    return '00000000-0000-4000-8000-000000000001';
  }
  if (/email/i.test(cleaned)) {
    return 'test@example.com';
  }
  if (/^(?:id|param|num|index|page|count|year|month|day)$|(?:^|_)id$|Id$/i.test(cleaned)) {
    return '1';
  }
  if (/slug|handle|code|key|name|username|tag|category|type|status/i.test(cleaned)) {
    return 'test-item';
  }
  return 'test-item';
}

export function materializeEndpointPath(rawPath: string): {
  materializedPath: string;
  hasDynamicParams: boolean;
} {
  let cleaned = cleanRawEndpointPath(rawPath);
  let hasDynamicParams = false;

  // Replace template interpolations `${orderId}` or `${order.id}`
  cleaned = cleaned.replace(/\$\{([^}]+)\}/g, (_match, expr: string) => {
    hasDynamicParams = true;
    return sampleValueForParamName(expr);
  });

  // Replace Express / NestJS / Fastify params `:id`, `:slug`, `:id(\d+)`, `:id?`
  cleaned = cleaned.replace(/:([a-zA-Z_][a-zA-Z0-9_-]*)(?:\([^)]*\))?\??/g, (_match, name: string) => {
    hasDynamicParams = true;
    return sampleValueForParamName(name);
  });

  // Replace OpenAPI / curly-brace params `{id}`, `{slug}`
  cleaned = cleaned.replace(/\{([a-zA-Z_][a-zA-Z0-9_-]*)\}/g, (_match, name: string) => {
    hasDynamicParams = true;
    return sampleValueForParamName(name);
  });

  // Replace angle-bracket params `<id>`
  cleaned = cleaned.replace(/<([a-zA-Z_][a-zA-Z0-9_-]*)>/g, (_match, name: string) => {
    hasDynamicParams = true;
    return sampleValueForParamName(name);
  });

  cleaned = cleaned.replace(/\/{2,}/g, '/');
  if (cleaned.length > 1 && cleaned.endsWith('/')) {
    cleaned = cleaned.slice(0, -1);
  }

  return { materializedPath: cleaned || '/', hasDynamicParams };
}

function isLikelyStaticAssetOrNoisePath(pathStr: string): boolean {
  const lower = pathStr.toLowerCase();
  if (lower === '/' || lower === '/api') return false;
  if (STATIC_ASSET_EXT_RE.test(lower)) return true;
  if (lower.includes('/assets/') || lower.includes('/i18n/') || lower.endsWith('.json')) {
    return true;
  }
  return false;
}

function isProtectedEndpoint(ep: DiscoveredApiEndpoint): boolean {
  if (ep.hasAuthGuard) return true;
  if (ep.method === 'POST' || ep.method === 'PUT' || ep.method === 'PATCH' || ep.method === 'DELETE') {
    return true;
  }
  return PROTECTED_PATH_RE.test(ep.rawPath) || PROTECTED_PATH_RE.test(ep.normalizedPath);
}

// ============================================================================
// 3. Lightweight DTO / Response Field Extractor
// ============================================================================

function getAllRunFiles(run: ReviewRun): {
  files: ParsedFileDiff[];
  unitIdByFile: Map<string, string>;
} {
  const files: ParsedFileDiff[] = [];
  const seenPaths = new Set<string>();
  const unitIdByFile = new Map<string, string>();

  for (const unit of run.units ?? []) {
    for (const file of unit.files ?? []) {
      const norm = normalizeFilePath(file.path);
      unitIdByFile.set(file.path, unit.id);
      unitIdByFile.set(norm, unit.id);
      if (!seenPaths.has(norm)) {
        seenPaths.add(norm);
        files.push(file);
      }
    }
  }

  return { files, unitIdByFile };
}

function getFileSourceText(file: ParsedFileDiff): string {
  if (file.newContent && file.newContent.trim().length > 0) {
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

function getFileLineModel(file: ParsedFileDiff): {
  fullLines: string[];
  addedLines: Array<{ text: string; index: number }>;
} {
  if (file.newContent && file.newContent.trim().length > 0) {
    const fullLines = file.newContent.split('\n');
    const addedLines: Array<{ text: string; index: number }> = [];

    if (file.hunks && file.hunks.length > 0) {
      for (const hunk of file.hunks) {
        for (const line of hunk.lines ?? []) {
          if (line.type !== 'add') continue;
          const idx =
            line.newLineNumber !== null &&
            line.newLineNumber >= 1 &&
            line.newLineNumber <= fullLines.length
              ? line.newLineNumber - 1
              : fullLines.indexOf(line.content);
          if (idx >= 0) {
            addedLines.push({ text: line.content, index: idx });
          }
        }
      }
      return { fullLines, addedLines };
    }

    for (let i = 0; i < fullLines.length; i += 1) {
      addedLines.push({ text: fullLines[i], index: i });
    }
    return { fullLines, addedLines };
  }

  const fullLines: string[] = [];
  const addedLines: Array<{ text: string; index: number }> = [];
  for (const hunk of file.hunks ?? []) {
    for (const line of hunk.lines ?? []) {
      if (line.type === 'del') continue;
      const idx = fullLines.length;
      fullLines.push(line.content);
      if (line.type === 'add') {
        addedLines.push({ text: line.content, index: idx });
      }
    }
  }
  return { fullLines, addedLines };
}

function extractPropName(nameNode: ts.PropertyName | undefined): string | null {
  if (!nameNode) return null;
  if (ts.isIdentifier(nameNode) || ts.isStringLiteral(nameNode) || ts.isNumericLiteral(nameNode)) {
    return nameNode.text;
  }
  return null;
}

function collectDtoFieldMap(files: ParsedFileDiff[]): Map<string, string[]> {
  const fieldSets = new Map<string, Set<string>>();

  for (const file of files) {
    if (file.status === 'deleted' || file.isNoise || file.isBinary) continue;
    const norm = normalizeFilePath(file.path);
    if (!TS_JS_EXT_RE.test(norm) || TEST_FILE_RE.test(norm)) continue;

    const text = getFileSourceText(file);
    if (!text) continue;

    try {
      const sf = ts.createSourceFile(
        norm,
        text,
        ts.ScriptTarget.Latest,
        false,
        norm.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
      );

      const addField = (typeName: string, prop: string | null): void => {
        if (!prop || prop.startsWith('_')) return;
        let set = fieldSets.get(typeName);
        if (!set) {
          set = new Set<string>();
          fieldSets.set(typeName, set);
        }
        set.add(prop);
      };

      const visit = (node: ts.Node): void => {
        if (ts.isInterfaceDeclaration(node)) {
          const name = node.name.text;
          for (const member of node.members) {
            if (ts.isPropertySignature(member)) {
              addField(name, extractPropName(member.name));
            }
          }
        } else if (ts.isTypeAliasDeclaration(node) && ts.isTypeLiteralNode(node.type)) {
          const name = node.name.text;
          for (const member of node.type.members) {
            if (ts.isPropertySignature(member)) {
              addField(name, extractPropName(member.name));
            }
          }
        } else if (ts.isClassDeclaration(node) && node.name) {
          const name = node.name.text;
          for (const member of node.members) {
            if (ts.isPropertyDeclaration(member)) {
              addField(name, extractPropName(member.name));
            }
          }
        }
        ts.forEachChild(node, visit);
      };

      visit(sf);
    } catch {
      // Ignore parse errors on partial hunks
    }
  }

  const result = new Map<string, string[]>();
  for (const [k, v] of fieldSets.entries()) {
    if (v.size > 0) {
      result.set(k, Array.from(v));
    }
  }
  return result;
}

function extractInlineTypeFields(typeExpr: string, dtoMap: Map<string, string[]>): string[] {
  const trimmed = typeExpr.trim();
  if (!trimmed) return [];

  // Inline object type: `{ id: string; total: number }` or `{ id: string; total: number }[]`
  const braceStart = trimmed.indexOf('{');
  const braceEnd = trimmed.lastIndexOf('}');
  if (braceStart !== -1 && braceEnd > braceStart) {
    const inner = trimmed.slice(braceStart + 1, braceEnd);
    try {
      const sf = ts.createSourceFile(
        'inline.ts',
        `type _Inline = { ${inner} };`,
        ts.ScriptTarget.Latest,
        false,
        ts.ScriptKind.TS,
      );
      const fields: string[] = [];
      for (const stmt of sf.statements) {
        if (ts.isTypeAliasDeclaration(stmt) && ts.isTypeLiteralNode(stmt.type)) {
          for (const m of stmt.type.members) {
            if (ts.isPropertySignature(m)) {
              const prop = extractPropName(m.name);
              if (prop) fields.push(prop);
            }
          }
        }
      }
      if (fields.length > 0) return fields;
    } catch {
      // Fall through to named type resolution
    }
  }

  // Named DTO type possibly wrapped in Promise<...>, Observable<...>, ApiResponse<...>, Array<...>, or T[]
  const unwrapped = trimmed.replace(/\[\]$/, '').trim();
  const wrapperMatch = unwrapped.match(/^([A-Za-z_][A-Za-z0-9_]*)<(.+)>$/);
  if (wrapperMatch) {
    const outer = wrapperMatch[1];
    const inner = wrapperMatch[2].trim();
    if (GENERIC_WRAPPER_TYPES.has(outer)) {
      return extractInlineTypeFields(inner, dtoMap);
    }
    const outerFields = dtoMap.get(outer);
    if (outerFields && outerFields.length > 0) return outerFields;
    return extractInlineTypeFields(inner, dtoMap);
  }

  const identMatch = unwrapped.match(/^([A-Za-z_][A-Za-z0-9_]*)$/);
  if (identMatch) {
    return dtoMap.get(identMatch[1]) ?? [];
  }

  return [];
}

function extractBalancedObjectLiteral(text: string, openBraceIndex: number): string | null {
  if (text[openBraceIndex] !== '{') return null;
  let depth = 0;
  let quote: '"' | "'" | '`' | null = null;
  let escaped = false;

  for (let i = openBraceIndex; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
    } else if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        return text.slice(openBraceIndex, i + 1);
      }
    }
  }
  return null;
}

function extractObjectLiteralKeys(objLiteral: string): string[] {
  try {
    const sf = ts.createSourceFile(
      'obj.ts',
      `const _o = (${objLiteral});`,
      ts.ScriptTarget.Latest,
      false,
      ts.ScriptKind.TS,
    );
    const keys: string[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isObjectLiteralExpression(node)) {
        for (const prop of node.properties) {
          if (ts.isPropertyAssignment(prop)) {
            const name = extractPropName(prop.name);
            if (name) keys.push(name);
          } else if (ts.isShorthandPropertyAssignment(prop)) {
            keys.push(prop.name.text);
          }
        }
        return; // Top-level keys only
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
    return keys;
  } catch {
    return [];
  }
}

const NEXT_ROUTE_BOUNDARY_RE =
  /@(?:Get|Post|Put|Patch|Delete|All|Controller)\(|\b(?:app|router|apiRouter|v\d+Router|fastify|server|instance|[a-zA-Z_$][\w$]*Router)\.(?:get|post|put|patch|delete|route)\(/i;

function inferResponseFieldsFromWindow(
  lines: string[],
  startLineIdx: number,
  dtoMap: Map<string, string[]>,
): string[] {
  const maxEnd = Math.min(lines.length, startLineIdx + 14);
  const windowLines: string[] = [];
  for (let i = startLineIdx; i < maxEnd; i += 1) {
    if (i > startLineIdx && NEXT_ROUTE_BOUNDARY_RE.test(lines[i])) {
      break;
    }
    windowLines.push(lines[i]);
  }
  const fields = new Set<string>();

  // 1. Check method return type annotation in window (e.g. `findAll(): Promise<OrderDto[]>`)
  for (const line of windowLines.slice(0, 5)) {
    const retTypeMatch = line.match(/\)\s*:\s*([A-Za-z0-9_<>{}\s,:;?|[\]]+?)(?:\s*\{|$)/);
    if (retTypeMatch) {
      for (const f of extractInlineTypeFields(retTypeMatch[1], dtoMap)) {
        fields.add(f);
      }
    }
  }
  if (fields.size > 0) return Array.from(fields);

  // 2. Scan handler window for happy-path `res.json({ ... })`, `reply.send({ ... })`, or `return { ... }`
  //    Explicitly skipping error branches like `res.status(401).json({ error: ... })`.
  const joined = windowLines.join('\n');
  const sendPattern =
    /(?:\.\s*(?:status|code)\(\s*(\d{3})\s*\)\s*)?\.\s*(?:json|send)\(\s*(\[?\s*\{)|(?:\breturn\s+(\[?\s*\{))/g;
  let match: RegExpExecArray | null;
  while ((match = sendPattern.exec(joined)) !== null) {
    const explicitStatus = match[1] ? Number(match[1]) : null;
    if (explicitStatus !== null && explicitStatus >= 400) {
      continue;
    }
    const bracePos = joined.indexOf('{', match.index);
    if (bracePos === -1) continue;
    const objLit = extractBalancedObjectLiteral(joined, bracePos);
    if (!objLit) continue;
    const keys = extractObjectLiteralKeys(objLit);
    if (keys.length === 0) continue;
    // Skip obvious error-only payloads (e.g. `{ error: 'Unauthorized' }`)
    const nonErrorKeys = keys.filter((k) => !ERROR_BODY_ONLY_KEYS.has(k));
    if (nonErrorKeys.length === 0) continue;
    for (const k of keys) {
      fields.add(k);
    }
    break;
  }

  return Array.from(fields);
}

// ============================================================================
// 4. Endpoint Discovery (FullStackMonorepoReport + Regex Diff Scanner)
// ============================================================================

function pickRicherRawPath(existing: string, incoming: string): string {
  const exClean = cleanRawEndpointPath(existing);
  const inClean = cleanRawEndpointPath(incoming);

  const exHasApi = /^\/(?:api(?:\/v\d+)?|v\d+)(?:\/|$)/i.test(exClean);
  const inHasApi = /^\/(?:api(?:\/v\d+)?|v\d+)(?:\/|$)/i.test(inClean);

  if (inHasApi && !exHasApi) return inClean;
  if (exHasApi && !inHasApi) return exClean;

  // Prefer specific param names (e.g. :id, :slug) over generic :param
  const exGeneric = exClean.includes(':param');
  const inGeneric = inClean.includes(':param');
  if (exGeneric && !inGeneric) return inClean;

  return exClean;
}

function sourcePriority(source: DiscoveredApiEndpoint['source']): number {
  if (source === 'bridge') return 3;
  if (source === 'backend') return 2;
  return 1;
}

export function discoverApiEndpoints(
  run: ReviewRun,
  maxEndpoints = DEFAULT_MAX_ENDPOINTS,
): DiscoveredApiEndpoint[] {
  const { files, unitIdByFile } = getAllRunFiles(run);
  const dtoMap = collectDtoFieldMap(files);

  // 1. Obtain FullStackMonorepoReport (reuse run.fullstackReport or analyze on demand)
  let fullstackReport: FullStackMonorepoReport | undefined = run.fullstackReport;
  if (!fullstackReport && files.length > 0) {
    try {
      const analyzed = analyzeFullStackMonorepo(files, run.id, unitIdByFile, run.repoPath);
      fullstackReport = analyzed.report;
    } catch {
      fullstackReport = undefined;
    }
  }

  const byKey = new Map<string, DiscoveredApiEndpoint>();

  const registerCandidate = (candidate: {
    method: HttpApiMethod;
    rawPath: string;
    expectedFields?: string[];
    probableFilePath?: string;
    hasAuthGuard?: boolean;
    source: DiscoveredApiEndpoint['source'];
  }): void => {
    const cleanedRaw = cleanRawEndpointPath(candidate.rawPath);
    if (!cleanedRaw || cleanedRaw === '/' || isLikelyStaticAssetOrNoisePath(cleanedRaw)) {
      return;
    }

    const normalizedPath = normalizeApiPath(cleanedRaw);
    const dedupeKey = `${candidate.method} ${normalizedPath}`;
    const existing = byKey.get(dedupeKey);

    if (!existing) {
      const { materializedPath, hasDynamicParams } = materializeEndpointPath(cleanedRaw);
      byKey.set(dedupeKey, {
        method: candidate.method,
        rawPath: cleanedRaw,
        normalizedPath,
        materializedPath,
        hasDynamicParams,
        expectedFields: Array.from(new Set(candidate.expectedFields ?? [])),
        ...(candidate.probableFilePath ? { probableFilePath: candidate.probableFilePath } : {}),
        hasAuthGuard: Boolean(candidate.hasAuthGuard),
        source: candidate.source,
      });
      return;
    }

    // Merge richer rawPath, fields, auth guard, and prefer backend probableFilePath
    const mergedRaw = pickRicherRawPath(existing.rawPath, cleanedRaw);
    const { materializedPath, hasDynamicParams } = materializeEndpointPath(mergedRaw);
    const mergedFields = Array.from(
      new Set([...existing.expectedFields, ...(candidate.expectedFields ?? [])]),
    );
    const incomingBetterSource =
      sourcePriority(candidate.source) > sourcePriority(existing.source);

    existing.rawPath = mergedRaw;
    existing.materializedPath = materializedPath;
    existing.hasDynamicParams = existing.hasDynamicParams || hasDynamicParams;
    existing.expectedFields = mergedFields;
    existing.hasAuthGuard = existing.hasAuthGuard || Boolean(candidate.hasAuthGuard);

    if (incomingBetterSource) {
      existing.source = candidate.source;
      if (candidate.probableFilePath) {
        existing.probableFilePath = candidate.probableFilePath;
      }
    } else if (!existing.probableFilePath && candidate.probableFilePath) {
      existing.probableFilePath = candidate.probableFilePath;
    }
  };

  // 2. Import endpoints from FullStackMonorepoReport (bridges, backend endpoints, frontend calls)
  if (fullstackReport) {
    for (const bridge of fullstackReport.bridges ?? []) {
      const preferredMethod =
        bridge.method === 'REQUEST' || bridge.method === 'ALL'
          ? bridge.backendEndpoint?.method ?? bridge.method
          : bridge.method;
      const method = toHttpApiMethod(preferredMethod);
      if (!method) continue;

      const rawPath = bridge.backendEndpoint?.rawPath
        ? pickRicherRawPath(bridge.backendEndpoint.rawPath, bridge.frontendCall.rawPath)
        : bridge.frontendCall.rawPath || bridge.path;

      const expectedFields = Array.from(
        new Set([
          ...(bridge.frontendCall.expectedFields ?? []),
          ...(bridge.backendEndpoint?.responseFields ?? []),
        ]),
      );

      registerCandidate({
        method,
        rawPath,
        expectedFields,
        probableFilePath: bridge.backendEndpoint?.filePath ?? bridge.frontendCall.filePath,
        hasAuthGuard: Boolean(bridge.backendEndpoint?.hasAuthGuard),
        source: 'bridge',
      });
    }

    for (const ep of fullstackReport.endpoints ?? []) {
      const method = toHttpApiMethod(ep.method);
      if (!method) continue;
      registerCandidate({
        method,
        rawPath: ep.rawPath || ep.normalizedPath,
        expectedFields: ep.responseFields ?? [],
        probableFilePath: ep.filePath,
        hasAuthGuard: Boolean(ep.hasAuthGuard),
        source: 'backend',
      });
    }

    for (const call of fullstackReport.frontendCalls ?? []) {
      const method = toHttpApiMethod(call.method);
      if (!method) continue;
      registerCandidate({
        method,
        rawPath: call.rawPath || call.normalizedPath,
        expectedFields: call.expectedFields ?? [],
        probableFilePath: call.filePath,
        hasAuthGuard: false,
        source: 'frontend',
      });
    }
  }

  // 3. Regex scan run.units added/modified lines for NestJS, Express, Fastify, Angular HttpClient
  const nestControllerRe =
    /@Controller\(\s*(?:['"`]([^'"`]*)['"`]|\{\s*path\s*:\s*['"`]([^'"`]*)['"`][^}]*\})?\s*\)/;
  const nestMethodRe = /@(Get|Post|Put|Patch|Delete)\(\s*(?:['"`]([^'"`]*)['"`])?\s*\)/g;
  const expressFastifyRe =
    /\b(?:app|router|apiRouter|v\d+Router|fastify|server|instance|[a-zA-Z_$][\w$]*Router)\.(get|post|put|patch|delete)\(\s*(['"`])([^'"`]+)\2/gi;
  const httpClientRe =
    /\b(?:this\.)?(?:http|httpClient|api|baseApi|apiClient|apiService|axios|restClient)\.(get|post|put|patch|delete)(?:<([^<>]+(?:<[^<>]+>[^<>]*)*)>)?\(\s*(['"`])([^'"`]+)\3/gi;
  const fetchCallRe = /\bfetch\(\s*(['"`])([^'"`]+)\1(?:\s*,\s*\{([^}]*)\})?/g;
  const fastifyRouteStartRe = /\b(?:fastify|server|app|instance)\.route\(/i;

  for (const file of files) {
    if (file.status === 'deleted' || file.isNoise || file.isBinary) continue;
    const normPath = normalizeFilePath(file.path);
    if (!TS_JS_EXT_RE.test(normPath) || TEST_FILE_RE.test(normPath)) continue;

    const { fullLines, addedLines } = getFileLineModel(file);
    if (addedLines.length === 0) continue;

    // Precompute active @Controller prefix and class-level @UseGuards per line index
    const controllerPrefixByLine: string[] = [];
    const classAuthGuardByLine: boolean[] = [];
    let currentControllerPrefix = '';
    let currentClassAuth = false;
    let pendingAuthGuard = false;

    for (let i = 0; i < fullLines.length; i += 1) {
      const line = fullLines[i];
      if (/@(?:UseGuards|Auth)\b/.test(line)) {
        pendingAuthGuard = true;
      }
      const ctrlMatch = line.match(nestControllerRe);
      if (ctrlMatch) {
        currentControllerPrefix = ctrlMatch[1] ?? ctrlMatch[2] ?? '';
        currentClassAuth = pendingAuthGuard;
        pendingAuthGuard = false;
      } else if (/^\s*(?:export\s+)?class\s+/.test(line)) {
        if (pendingAuthGuard) {
          currentClassAuth = true;
          pendingAuthGuard = false;
        }
      } else if (/@(?:Get|Post|Put|Patch|Delete)\(/.test(line)) {
        // Method-level guard handled below
        pendingAuthGuard = false;
      }
      controllerPrefixByLine[i] = currentControllerPrefix;
      classAuthGuardByLine[i] = currentClassAuth;
    }

    for (const { text: line, index: lineIdx } of addedLines) {
      // 3a. NestJS @Get/@Post/@Put/@Patch/@Delete
      nestMethodRe.lastIndex = 0;
      let nestMatch: RegExpExecArray | null;
      while ((nestMatch = nestMethodRe.exec(line)) !== null) {
        const method = toHttpApiMethod(nestMatch[1]);
        if (!method) continue;
        const routeSuffix = nestMatch[2] ?? '';
        const prefix = controllerPrefixByLine[lineIdx] ?? '';
        const combined = joinPathSegments(prefix, routeSuffix);

        const nearbyBefore = fullLines.slice(Math.max(0, lineIdx - 3), lineIdx + 3).join('\n');
        const hasAuthGuard =
          Boolean(classAuthGuardByLine[lineIdx]) || /@(?:UseGuards|Auth)\b/.test(nearbyBefore);
        const expectedFields = inferResponseFieldsFromWindow(fullLines, lineIdx, dtoMap);

        registerCandidate({
          method,
          rawPath: combined,
          expectedFields,
          probableFilePath: normPath,
          hasAuthGuard,
          source: 'backend',
        });
      }

      // 3b. Express / Fastify shorthand routes
      expressFastifyRe.lastIndex = 0;
      let expMatch: RegExpExecArray | null;
      while ((expMatch = expressFastifyRe.exec(line)) !== null) {
        const method = toHttpApiMethod(expMatch[1]);
        const rawRoute = expMatch[3];
        if (!method || !rawRoute || !rawRoute.startsWith('/')) continue;

        const hasAuthGuard =
          /\b(?:auth|requireAuth|ensureAuth|authenticate|jwt|verifyToken|guard|protect|isAuthenticated|preHandler)\b/i.test(
            line,
          );
        const expectedFields = inferResponseFieldsFromWindow(fullLines, lineIdx, dtoMap);

        registerCandidate({
          method,
          rawPath: rawRoute,
          expectedFields,
          probableFilePath: normPath,
          hasAuthGuard,
          source: 'backend',
        });
      }

      // 3c. Fastify `.route({ method: 'GET', url: '/api/...' })`
      if (fastifyRouteStartRe.test(line)) {
        const block = fullLines.slice(lineIdx, Math.min(fullLines.length, lineIdx + 8)).join('\n');
        const mMatch = block.match(/\bmethod\s*:\s*['"`](GET|POST|PUT|PATCH|DELETE)['"`]/i);
        const uMatch = block.match(/\burl\s*:\s*['"`]([^'"`]+)['"`]/i);
        if (mMatch && uMatch && uMatch[1].startsWith('/')) {
          const method = toHttpApiMethod(mMatch[1]);
          if (method) {
            const hasAuthGuard = /\b(?:preHandler|onRequest|auth|verify|guard)\b/i.test(block);
            const expectedFields = inferResponseFieldsFromWindow(fullLines, lineIdx, dtoMap);
            registerCandidate({
              method,
              rawPath: uMatch[1],
              expectedFields,
              probableFilePath: normPath,
              hasAuthGuard,
              source: 'backend',
            });
          }
        }
      }

      // 3d. Angular HttpClient / Axios / API service calls
      httpClientRe.lastIndex = 0;
      let httpMatch: RegExpExecArray | null;
      while ((httpMatch = httpClientRe.exec(line)) !== null) {
        const method = toHttpApiMethod(httpMatch[1]);
        const genericType = httpMatch[2];
        const rawUrl = httpMatch[4];
        if (!method || !rawUrl) continue;

        const cleaned = cleanRawEndpointPath(rawUrl);
        const looksApi =
          /^\/(?:api|v\d+)(?:\/|$)/i.test(cleaned) ||
          rawUrl.startsWith('/') ||
          /^https?:\/\//i.test(rawUrl) ||
          BASE_URL_TEMPLATE_PREFIX_RE.test(rawUrl.trim());
        if (!looksApi) continue;

        const expectedFields = genericType ? extractInlineTypeFields(genericType, dtoMap) : [];
        registerCandidate({
          method,
          rawPath: rawUrl,
          expectedFields,
          probableFilePath: normPath,
          hasAuthGuard: false,
          source: 'frontend',
        });
      }

      // 3e. fetch('/api/...') calls
      fetchCallRe.lastIndex = 0;
      let fetchMatch: RegExpExecArray | null;
      while ((fetchMatch = fetchCallRe.exec(line)) !== null) {
        const rawUrl = fetchMatch[2];
        const optsSnippet = fetchMatch[3] ?? '';
        const cleaned = cleanRawEndpointPath(rawUrl);
        if (!/^\/(?:api|v\d+)(?:\/|$)/i.test(cleaned)) continue;

        const mOpt = optsSnippet.match(/\bmethod\s*:\s*['"`](GET|POST|PUT|PATCH|DELETE)['"`]/i);
        const method = toHttpApiMethod(mOpt ? mOpt[1] : 'GET');
        if (!method) continue;

        registerCandidate({
          method,
          rawPath: rawUrl,
          expectedFields: [],
          probableFilePath: normPath,
          hasAuthGuard: false,
          source: 'frontend',
        });
      }
    }
  }

  // 4. Deterministic prioritization & cap at maxEndpoints
  const cap = Math.max(1, Math.min(MAX_ALLOWED_ENDPOINTS, Math.floor(maxEndpoints)));
  const discovered = Array.from(byKey.values());

  discovered.sort((a, b) => {
    const srcDiff = sourcePriority(b.source) - sourcePriority(a.source);
    if (srcDiff !== 0) return srcDiff;
    const protDiff = Number(isProtectedEndpoint(b)) - Number(isProtectedEndpoint(a));
    if (protDiff !== 0) return protDiff;
    const fieldDiff = Number(b.expectedFields.length > 0) - Number(a.expectedFields.length > 0);
    if (fieldDiff !== 0) return fieldDiff;
    return 0;
  });

  return discovered.slice(0, cap);
}

// ============================================================================
// 5. HTTP Execution, Response Preview Sanitization & Schema Validation
// ============================================================================

function sanitizeHeaderValue(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const cleaned = value.replace(/[\r\n]+/g, '').trim();
  return cleaned.length > 0 ? cleaned : undefined;
}

function formatBearerHeader(token: string | undefined): string | undefined {
  const cleaned = sanitizeHeaderValue(token);
  if (!cleaned) return undefined;
  if (/^bearer\s+/i.test(cleaned)) return cleaned;
  return `Bearer ${cleaned}`;
}

function truncateAndRedactPreview(
  rawBody: string,
  secrets: string[],
  maxChars = RESPONSE_PREVIEW_MAX_CHARS,
): string {
  let text = rawBody.replace(/\s+/g, ' ').trim();
  if (!text) return '';

  for (const secret of secrets) {
    if (secret && secret.length >= 8 && text.includes(secret)) {
      text = text.split(secret).join('[REDACTED]');
    }
  }

  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(0, maxChars - 1))}…`;
}

interface HttpCallOutcome {
  status: number | null;
  contentType: string;
  bodyText: string;
  durationMs: number;
  networkError?: string;
}

async function executeHttpRequest(params: {
  url: string;
  method: HttpApiMethod;
  headers: Record<string, string>;
  body?: string;
  timeoutMs: number;
}): Promise<HttpCallOutcome> {
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), params.timeoutMs);

  try {
    const response = await fetch(params.url, {
      method: params.method,
      headers: params.headers,
      ...(params.body !== undefined ? { body: params.body } : {}),
      redirect: 'manual',
      signal: controller.signal,
    });

    const contentType = response.headers.get('content-type') ?? '';
    let bodyText = '';
    try {
      const raw = await response.text();
      bodyText =
        raw.length > MAX_RESPONSE_BODY_CHARS ? raw.slice(0, MAX_RESPONSE_BODY_CHARS) : raw;
    } catch {
      bodyText = '';
    }

    return {
      status: response.status,
      contentType,
      bodyText,
      durationMs: Date.now() - started,
    };
  } catch (err) {
    const isAbort = err instanceof Error && err.name === 'AbortError';
    const message = isAbort
      ? `Request timed out after ${params.timeoutMs}ms`
      : err instanceof Error
        ? err.message
        : String(err);
    return {
      status: null,
      contentType: '',
      bodyText: '',
      durationMs: Date.now() - started,
      networkError: message,
    };
  } finally {
    clearTimeout(timer);
  }
}

function isJsonContentType(contentType: string): boolean {
  const lower = contentType.toLowerCase();
  return lower.includes('application/json') || lower.includes('+json');
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function checkMissingFieldsOnRecord(
  record: Record<string, unknown>,
  expectedFields: string[],
): string[] {
  return expectedFields.filter((field) => !Object.prototype.hasOwnProperty.call(record, field));
}

function evaluateSchemaContract(
  parsedJson: unknown,
  expectedFields: string[],
): string[] {
  if (expectedFields.length === 0) return [];

  if (Array.isArray(parsedJson)) {
    if (parsedJson.length === 0) {
      // Empty collection cannot assert item fields
      return [];
    }
    const first = parsedJson[0];
    if (!isPlainObject(first)) {
      return [
        `Expected array of JSON objects with fields [${expectedFields.join(', ')}], got array of ${typeof first}.`,
      ];
    }
    const missing = checkMissingFieldsOnRecord(first, expectedFields);
    return missing.map((f) => `Missing expected DTO field "${f}" in response array item[0].`);
  }

  if (!isPlainObject(parsedJson)) {
    const actualType = parsedJson === null ? 'null' : typeof parsedJson;
    return [
      `Expected JSON object containing fields [${expectedFields.join(', ')}], got ${actualType}.`,
    ];
  }

  const topMissing = checkMissingFieldsOnRecord(parsedJson, expectedFields);
  if (topMissing.length === 0) return [];

  // Check common wrapper envelopes (e.g. { data: { ... } } or { items: [{ ... }] })
  let bestMissing = topMissing;
  let bestLocation = 'response object';

  for (const envKey of RESPONSE_ENVELOPE_KEYS) {
    if (expectedFields.includes(envKey)) continue;
    if (!Object.prototype.hasOwnProperty.call(parsedJson, envKey)) continue;
    const inner = parsedJson[envKey];
    if (Array.isArray(inner)) {
      if (inner.length === 0) return [];
      if (isPlainObject(inner[0])) {
        const innerMissing = checkMissingFieldsOnRecord(inner[0], expectedFields);
        if (innerMissing.length < bestMissing.length) {
          bestMissing = innerMissing;
          bestLocation = `response.${envKey}[0]`;
        }
      }
    } else if (isPlainObject(inner)) {
      const innerMissing = checkMissingFieldsOnRecord(inner, expectedFields);
      if (innerMissing.length < bestMissing.length) {
        bestMissing = innerMissing;
        bestLocation = `response.${envKey}`;
      }
    }
  }

  return bestMissing.map((f) => `Missing expected DTO field "${f}" in ${bestLocation}.`);
}

function makeTestCaseId(
  index: number,
  method: HttpApiMethod,
  endpoint: string,
  kind: BackendApiTestKind,
): string {
  const slug = endpoint
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32) || 'root';
  return `api-tc-${index}-${method.toLowerCase()}-${slug}-${kind}`;
}

// ============================================================================
// 6. Compressed Agent Feedback Prompt Builder (Failed Cases Only)
// ============================================================================

export function buildApiAgentFeedbackPrompt(params: {
  apiBaseUrl: string;
  status: BackendApiVerificationReport['status'];
  totals: BackendApiVerificationReport['totals'];
  results: BackendApiTestCaseResult[];
}): string {
  const failed = params.results.filter((r) => r.status === 'failed');

  if (params.status === 'skipped' && params.totals.total === 0) {
    return [
      '# Backend API Verification — Skipped',
      '',
      `- **Target**: \`${params.apiBaseUrl}\``,
      '- **Result**: No backend API endpoints were discovered in this PR diff.',
    ].join('\n');
  }

  if (failed.length === 0) {
    return [
      '# Backend API Verification — Passed',
      '',
      `- **Target**: \`${params.apiBaseUrl}\``,
      `- **Summary**: ${params.totals.passed}/${params.totals.total} check(s) passed (${params.totals.skipped} skipped, 0 failed).`,
    ].join('\n');
  }

  const lines: string[] = [
    `# Backend API Verification — ${failed.length} Failed Check(s)`,
    '',
    `- **Target**: \`${params.apiBaseUrl}\``,
    `- **Summary**: ${params.totals.passed} passed, ${params.totals.failed} failed, ${params.totals.skipped} skipped (total ${params.totals.total})`,
    '',
    'Fix ONLY the failed backend API test cases below, then re-run verification:',
    '',
  ];

  failed.forEach((tc, idx) => {
    const preview = tc.responsePreview
      ? tc.responsePreview.slice(0, RESPONSE_PREVIEW_MAX_CHARS)
      : '(empty)';
    const violations =
      tc.schemaViolations.length > 0 ? tc.schemaViolations.join('; ') : 'none';

    lines.push(`### ${idx + 1}. [${tc.kind}] \`${tc.method} ${tc.endpoint}\``);
    lines.push(`- **method**: \`${tc.method}\``);
    lines.push(`- **endpoint**: \`${tc.endpoint}\``);
    lines.push(`- **kind**: \`${tc.kind}\``);
    lines.push(`- **expectedStatus**: \`[${tc.expectedStatus.join(', ')}]\``);
    lines.push(
      `- **actualStatus**: \`${tc.actualStatus !== null ? String(tc.actualStatus) : 'NETWORK_ERROR'}\``,
    );
    lines.push(`- **probableFilePath**: \`${tc.probableFilePath ?? 'unknown'}\``);
    lines.push(`- **schemaViolations**: ${violations}`);
    if (tc.error) {
      lines.push(`- **error**: ${tc.error}`);
    }
    lines.push(`- **responsePreview**: \`${preview.replace(/`/g, "'")}\``);
    lines.push('');
  });

  return lines.join('\n').trim();
}

// ============================================================================
// 7. Main Entrypoint: runBackendApiVerification
// ============================================================================

export async function runBackendApiVerification(
  run: ReviewRun,
  opts: RunBackendApiVerificationOptions,
): Promise<BackendApiVerificationReport> {
  // Security Guard FIRST — reject public / non-local / invalid URLs before any work or network I/O
  const parsedBaseUrl = validateApiBaseUrl(opts.apiBaseUrl);
  const normalizedBaseUrl = parsedBaseUrl.toString().replace(/\/+$/, '');

  const startedMs = Date.now();
  const startedAt = new Date(startedMs).toISOString();
  const reportId = `api-verify-${crypto.randomBytes(6).toString('hex')}`;

  const timeoutMs = Math.max(
    MIN_TIMEOUT_MS,
    Math.min(MAX_TIMEOUT_MS, Math.floor(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS)),
  );
  const maxEndpoints = opts.maxEndpoints ?? DEFAULT_MAX_ENDPOINTS;

  const authHeader = formatBearerHeader(opts.bearerToken);
  const cookieHeader = sanitizeHeaderValue(opts.cookieHeader);
  const secretsToRedact = [
    opts.bearerToken?.trim() ?? '',
    authHeader ?? '',
    cookieHeader ?? '',
  ].filter((s) => s.length >= 8);

  const authHeaders: Record<string, string> = {
    Accept: 'application/json',
    ...(authHeader ? { Authorization: authHeader } : {}),
    ...(cookieHeader ? { Cookie: cookieHeader } : {}),
  };

  const unauthHeaders: Record<string, string> = {
    Accept: 'application/json',
  };

  const endpoints = discoverApiEndpoints(run, maxEndpoints);
  const results: BackendApiTestCaseResult[] = [];
  let tcSeq = 0;

  for (const ep of endpoints) {
    const targetUrl = buildSafeEndpointUrl(parsedBaseUrl, ep.materializedPath);
    const displayEndpoint = ep.materializedPath;

    // ----------------------------------------------------------------------
    // Mode 1 & 2: happy-path + schema-contract (for safe non-destructive GET)
    // ----------------------------------------------------------------------
    if (ep.method === 'GET') {
      const expectedStatuses = ep.hasDynamicParams ? [200, 201, 204, 404] : [200, 201, 204];
      const outcome = await executeHttpRequest({
        url: targetUrl,
        method: 'GET',
        headers: authHeaders,
        timeoutMs,
      });

      const preview = truncateAndRedactPreview(outcome.bodyText, secretsToRedact);
      const jsonDeclared = isJsonContentType(outcome.contentType);

      let parsedJson: unknown = undefined;
      let jsonParseError: string | undefined;
      if (
        outcome.status !== null &&
        outcome.status >= 200 &&
        outcome.status < 300 &&
        outcome.status !== 204 &&
        jsonDeclared
      ) {
        try {
          parsedJson = JSON.parse(outcome.bodyText);
        } catch (err) {
          jsonParseError = err instanceof Error ? err.message : String(err);
        }
      }

      const happyViolations: string[] = [];
      let happyStatus: BackendApiTestCaseResult['status'] = 'passed';
      let happyError: string | undefined;

      if (outcome.status === null) {
        happyStatus = 'failed';
        happyError = `Network error on GET ${displayEndpoint}: ${outcome.networkError ?? 'request failed'}`;
      } else if (outcome.status >= 500) {
        happyStatus = 'failed';
        happyError = `Server crashed with HTTP ${outcome.status} on GET ${displayEndpoint}.`;
      } else if (outcome.status >= 200 && outcome.status < 300) {
        if (jsonParseError) {
          happyStatus = 'failed';
          happyViolations.push(`Invalid JSON body for content-type "${outcome.contentType}": ${jsonParseError}`);
          happyError = `GET ${displayEndpoint} returned content-type "${outcome.contentType}" with malformed JSON: ${jsonParseError}`;
        } else {
          happyStatus = 'passed';
        }
      } else if (ep.hasDynamicParams && outcome.status === 404) {
        happyStatus = 'passed';
      } else {
        happyStatus = 'failed';
        happyError =
          outcome.status === 401 || outcome.status === 403
            ? `GET ${displayEndpoint} returned HTTP ${outcome.status} (${authHeader || cookieHeader ? 'provided credentials rejected' : 'provide bearerToken or cookieHeader to test authenticated happy-path'}).`
            : `GET ${displayEndpoint} returned unexpected HTTP ${outcome.status} (expected ${expectedStatuses.join('/')}).`;
      }

      results.push({
        id: makeTestCaseId(++tcSeq, 'GET', displayEndpoint, 'happy-path'),
        method: 'GET',
        endpoint: displayEndpoint,
        url: targetUrl,
        kind: 'happy-path',
        title: `Happy path: GET ${displayEndpoint}`,
        expectedStatus: expectedStatuses,
        actualStatus: outcome.status,
        status: happyStatus,
        durationMs: outcome.durationMs,
        ...(preview ? { responsePreview: preview } : {}),
        schemaViolations: happyViolations,
        ...(happyError ? { error: happyError } : {}),
        ...(ep.probableFilePath ? { probableFilePath: ep.probableFilePath } : {}),
      });

      // Mode 2: schema-contract validation when expected DTO fields exist or JSON parse failed
      if (ep.expectedFields.length > 0 || jsonParseError) {
        const schemaViolations: string[] = [];
        let schemaStatus: BackendApiTestCaseResult['status'] = 'passed';
        let schemaError: string | undefined;

        if (outcome.status === null || outcome.status < 200 || outcome.status >= 300) {
          schemaStatus = 'skipped';
        } else if (outcome.status === 204 && ep.expectedFields.length > 0) {
          schemaStatus = 'failed';
          schemaViolations.push(
            `Expected JSON payload with fields [${ep.expectedFields.join(', ')}], but received 204 No Content.`,
          );
          schemaError = `Schema contract violation on GET ${displayEndpoint}: 204 No Content returned when DTO fields [${ep.expectedFields.join(', ')}] were expected.`;
        } else if (jsonParseError) {
          schemaStatus = 'failed';
          schemaViolations.push(`Invalid JSON response body: ${jsonParseError}`);
          schemaError = `Schema contract violation on GET ${displayEndpoint}: invalid JSON syntax (${jsonParseError}).`;
        } else if (!jsonDeclared) {
          // Try parsing body as JSON fallback in case server omitted Content-Type header
          let fallbackParsed: unknown = undefined;
          let fallbackOk = false;
          try {
            fallbackParsed = JSON.parse(outcome.bodyText);
            fallbackOk = true;
          } catch {
            fallbackOk = false;
          }

          if (!fallbackOk) {
            schemaStatus = 'failed';
            schemaViolations.push(
              `Expected application/json response for DTO fields [${ep.expectedFields.join(', ')}], received content-type "${outcome.contentType || 'none'}".`,
            );
            schemaError = `Schema contract violation on GET ${displayEndpoint}: non-JSON response.`;
          } else {
            const fieldErrors = evaluateSchemaContract(fallbackParsed, ep.expectedFields);
            if (fieldErrors.length > 0) {
              schemaStatus = 'failed';
              schemaViolations.push(...fieldErrors);
              schemaError = `Schema contract drift on GET ${displayEndpoint}: ${fieldErrors.join(' ')}`;
            }
          }
        } else {
          const fieldErrors = evaluateSchemaContract(parsedJson, ep.expectedFields);
          if (fieldErrors.length > 0) {
            schemaStatus = 'failed';
            schemaViolations.push(...fieldErrors);
            schemaError = `Schema contract drift on GET ${displayEndpoint}: ${fieldErrors.join(' ')}`;
          }
        }

        results.push({
          id: makeTestCaseId(++tcSeq, 'GET', displayEndpoint, 'schema-contract'),
          method: 'GET',
          endpoint: displayEndpoint,
          url: targetUrl,
          kind: 'schema-contract',
          title: `Schema contract: GET ${displayEndpoint}${ep.expectedFields.length > 0 ? ` (${ep.expectedFields.join(', ')})` : ''}`,
          expectedStatus: [200],
          actualStatus: outcome.status,
          status: schemaStatus,
          durationMs: 0,
          ...(preview ? { responsePreview: preview } : {}),
          schemaViolations,
          ...(schemaError ? { error: schemaError } : {}),
          ...(ep.probableFilePath ? { probableFilePath: ep.probableFilePath } : {}),
        });
      }
    }

    // ----------------------------------------------------------------------
    // Mode 3: missing-auth (protected routes & all mutations WITHOUT auth)
    // ----------------------------------------------------------------------
    if (isProtectedEndpoint(ep)) {
      const isMutationWithBody =
        ep.method === 'POST' || ep.method === 'PUT' || ep.method === 'PATCH';
      const outcome = await executeHttpRequest({
        url: targetUrl,
        method: ep.method,
        headers: isMutationWithBody
          ? { ...unauthHeaders, 'Content-Type': 'application/json' }
          : unauthHeaders,
        ...(isMutationWithBody ? { body: '{}' } : {}),
        timeoutMs,
      });

      const preview = truncateAndRedactPreview(outcome.bodyText, secretsToRedact);
      const expectedStatuses = [401, 403];
      let authStatus: BackendApiTestCaseResult['status'] = 'failed';
      let authError: string | undefined;

      if (outcome.status === null) {
        authStatus = 'failed';
        authError = `Network error on unauthenticated ${ep.method} ${displayEndpoint}: ${outcome.networkError ?? 'request failed'}`;
      } else if (outcome.status === 401 || outcome.status === 403) {
        authStatus = 'passed';
      } else if (outcome.status >= 200 && outcome.status < 300) {
        authStatus = 'failed';
        authError = `SECURITY VULNERABILITY (Missing Auth / Broken Access Control): ${ep.method} ${displayEndpoint} returned HTTP ${outcome.status} WITHOUT Authorization or Cookie headers. Protected endpoints must reject unauthenticated callers with 401 or 403.`;
      } else if (outcome.status >= 500) {
        authStatus = 'failed';
        authError = `Server crashed with HTTP ${outcome.status} on unauthenticated ${ep.method} ${displayEndpoint} instead of rejecting with 401/403.`;
      } else {
        authStatus = 'failed';
        authError = `Protected endpoint ${ep.method} ${displayEndpoint} returned HTTP ${outcome.status} without auth (expected 401 or 403).`;
      }

      results.push({
        id: makeTestCaseId(++tcSeq, ep.method, displayEndpoint, 'missing-auth'),
        method: ep.method,
        endpoint: displayEndpoint,
        url: targetUrl,
        kind: 'missing-auth',
        title: `Auth guard check (missing-auth): ${ep.method} ${displayEndpoint}`,
        expectedStatus: expectedStatuses,
        actualStatus: outcome.status,
        status: authStatus,
        durationMs: outcome.durationMs,
        ...(preview ? { responsePreview: preview } : {}),
        schemaViolations: [],
        ...(authError ? { error: authError } : {}),
        ...(ep.probableFilePath ? { probableFilePath: ep.probableFilePath } : {}),
      });
    }

    // ----------------------------------------------------------------------
    // Mode 4: bad-payload (for POST/PUT/PATCH WITH auth, sending empty `{}`)
    // ----------------------------------------------------------------------
    if (ep.method === 'POST' || ep.method === 'PUT' || ep.method === 'PATCH') {
      const outcome = await executeHttpRequest({
        url: targetUrl,
        method: ep.method,
        headers: {
          ...authHeaders,
          'Content-Type': 'application/json',
        },
        body: '{}',
        timeoutMs,
      });

      const preview = truncateAndRedactPreview(outcome.bodyText, secretsToRedact);
      const expectedStatuses = [400, 422, 401, 403];
      let payloadStatus: BackendApiTestCaseResult['status'] = 'failed';
      let payloadError: string | undefined;

      if (outcome.status === null) {
        payloadStatus = 'failed';
        payloadError = `Network error on bad-payload ${ep.method} ${displayEndpoint}: ${outcome.networkError ?? 'request failed'}`;
      } else if (outcome.status >= 500) {
        payloadStatus = 'failed';
        payloadError = `SERVER CRASH (HTTP ${outcome.status}): ${ep.method} ${displayEndpoint} crashed on empty/invalid JSON payload '{}' instead of returning graceful validation error (400/422).`;
      } else if (expectedStatuses.includes(outcome.status)) {
        payloadStatus = 'passed';
      } else if (outcome.status >= 200 && outcome.status < 300) {
        payloadStatus = 'failed';
        payloadError = `Missing payload validation: ${ep.method} ${displayEndpoint} accepted empty '{}' payload with HTTP ${outcome.status} instead of rejecting with 400 or 422.`;
      } else {
        payloadStatus = 'failed';
        payloadError = `Unexpected HTTP ${outcome.status} on bad-payload test for ${ep.method} ${displayEndpoint} (expected 400, 422, 401, or 403).`;
      }

      results.push({
        id: makeTestCaseId(++tcSeq, ep.method, displayEndpoint, 'bad-payload'),
        method: ep.method,
        endpoint: displayEndpoint,
        url: targetUrl,
        kind: 'bad-payload',
        title: `Bad payload resilience: ${ep.method} ${displayEndpoint}`,
        expectedStatus: expectedStatuses,
        actualStatus: outcome.status,
        status: payloadStatus,
        durationMs: outcome.durationMs,
        ...(preview ? { responsePreview: preview } : {}),
        schemaViolations: [],
        ...(payloadError ? { error: payloadError } : {}),
        ...(ep.probableFilePath ? { probableFilePath: ep.probableFilePath } : {}),
      });
    }
  }

  const completedMs = Date.now();
  const completedAt = new Date(completedMs).toISOString();
  const totals = {
    total: results.length,
    passed: results.filter((r) => r.status === 'passed').length,
    failed: results.filter((r) => r.status === 'failed').length,
    skipped: results.filter((r) => r.status === 'skipped').length,
  };

  const status: BackendApiVerificationReport['status'] =
    totals.failed > 0 ? 'failed' : totals.passed > 0 ? 'passed' : 'skipped';

  const agentFeedbackPrompt = buildApiAgentFeedbackPrompt({
    apiBaseUrl: normalizedBaseUrl,
    status,
    totals,
    results,
  });

  return {
    id: reportId,
    runId: run.id,
    apiBaseUrl: normalizedBaseUrl,
    startedAt,
    completedAt,
    durationMs: completedMs - startedMs,
    status,
    totals,
    results,
    agentFeedbackPrompt,
  };
}
