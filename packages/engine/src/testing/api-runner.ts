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
  /** Optional Playwright storageState cookies filtered per-endpoint via RFC 6265 domain/path/secure/expiry rules */
  storageStateCookies?: StorageStateCookieLike[];
  bearerToken?: string;
  /** Optional custom auth headers (e.g. Authorization, X-API-Key, X-Auth-Token, Cookie) — all values redacted from outputs */
  authHeaders?: Record<string, string>;
  timeoutMs?: number;
  maxEndpoints?: number;
}

export type HttpApiMethod = BackendApiTestCaseResult['method'];

export type ExpectedJsonFieldType = 'string' | 'number' | 'boolean' | 'array' | 'object';

export interface ExpectedFieldTypeSpec {
  type: ExpectedJsonFieldType;
  nullable?: boolean;
  optional?: boolean;
}

export interface StorageStateCookieLike {
  name: string;
  value: string;
  domain?: string;
  path?: string;
  expires?: number;
  secure?: boolean;
  httpOnly?: boolean;
  sameSite?: string;
}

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
  /** Optional statically detected primitive/composite types for DTO fields */
  expectedFieldTypes?: Record<string, ExpectedFieldTypeSpec>;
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
  /\b(?:admin|auth|account|accounts|profile|profiles|orders|billing|payments|settings|users|me|private)\b/i;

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

  const [a, b, c, d] = ipv4;
  // Loopback: 127.0.0.0/8
  if (a === 127) return true;
  // RFC1918 Private LAN: 10.0.0.0/8
  if (a === 10) return true;
  // RFC1918 Private LAN: 172.16.0.0/12 (172.16.x.x - 172.31.x.x)
  if (a === 172 && b >= 16 && b <= 31) return true;
  // RFC1918 Private LAN: 192.168.0.0/16
  if (a === 192 && b === 168) return true;
  // Explicitly block Alibaba Cloud IMDS IP inside CGNAT range
  if (a === 100 && b === 100 && c === 100 && d === 200) return false;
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

// ============================================================================
// 1b. RFC 6265 Cookie Filtering Helper (Prevents Cross-Domain & Secure Leaks)
// ============================================================================

function isIpAddressHost(host: string): boolean {
  if (host.includes(':')) return true;
  return parseStrictIpv4(host) !== null;
}

function cookieDomainMatchesHost(cookieDomain: string, reqHost: string): boolean {
  const raw = cookieDomain.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!raw) return false;

  const hasLeadingDot = raw.startsWith('.');
  const cleanDomain = hasLeadingDot ? raw.slice(1) : raw;
  if (!cleanDomain) return false;

  if (reqHost === cleanDomain) return true;

  // Subdomain suffix match only applies to non-IP hostnames and domain cookies (leading dot or explicit suffix)
  if (!hasLeadingDot) return false;
  if (isIpAddressHost(reqHost) || isIpAddressHost(cleanDomain)) return false;

  return reqHost.endsWith(`.${cleanDomain}`);
}

function cookiePathMatchesRequestPath(cookiePath: string | undefined, reqPath: string): boolean {
  const normCookiePath = cookiePath && cookiePath.startsWith('/') ? cookiePath : '/';
  const normReqPath = reqPath && reqPath.startsWith('/') ? reqPath : '/';
  if (normReqPath === normCookiePath) return true;
  if (!normReqPath.startsWith(normCookiePath)) return false;
  if (normCookiePath.endsWith('/')) return true;
  return normReqPath[normCookiePath.length] === '/';
}

/**
 * Filter Playwright `storageState.cookies` according to RFC 6265 rules for a target URL:
 * - domain must match host (exact or leading-dot suffix for non-IP hosts)
 * - path must match prefix boundary
 * - `secure: true` cookies are ONLY sent over `https:`
 * - expired cookies (`expires !== -1 && expires <= now`) are excluded
 */
export function filterStorageStateCookiesForUrl<T extends StorageStateCookieLike>(
  cookies: ReadonlyArray<T> | undefined | null,
  targetUrl: string | URL,
  nowEpochSec = Math.floor(Date.now() / 1000),
): T[] {
  if (!Array.isArray(cookies) || cookies.length === 0) return [];

  let parsed: URL;
  try {
    parsed = targetUrl instanceof URL ? targetUrl : new URL(targetUrl);
  } catch {
    return [];
  }

  const reqHost = parsed.hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  const reqPath = parsed.pathname || '/';
  const isHttps = parsed.protocol === 'https:';
  if (!reqHost) return [];

  const matched: T[] = [];
  for (const cookie of cookies) {
    if (!cookie || typeof cookie.name !== 'string' || !cookie.name.trim()) continue;
    if (typeof cookie.value !== 'string') continue;

    // RFC 6265 §5.4: never send Secure cookies over plaintext HTTP
    if (cookie.secure === true && !isHttps) continue;

    // Playwright uses expires = -1 (or undefined) for session cookies; any non-negative epoch <= now is expired
    if (
      typeof cookie.expires === 'number' &&
      Number.isFinite(cookie.expires) &&
      cookie.expires !== -1 &&
      cookie.expires <= nowEpochSec
    ) {
      continue;
    }

    if (typeof cookie.domain !== 'string' || !cookieDomainMatchesHost(cookie.domain, reqHost)) {
      continue;
    }

    if (!cookiePathMatchesRequestPath(cookie.path, reqPath)) {
      continue;
    }

    matched.push(cookie);
  }

  return matched;
}

export function buildCookieHeaderForUrl(
  cookies: ReadonlyArray<StorageStateCookieLike> | undefined | null,
  targetUrl: string | URL,
  nowEpochSec = Math.floor(Date.now() / 1000),
): string | undefined {
  const matched = filterStorageStateCookiesForUrl(cookies, targetUrl, nowEpochSec);
  if (matched.length === 0) return undefined;
  return matched
    .map((c) => `${c.name.replace(/[\r\n;=]/g, '').trim()}=${c.value.replace(/[\r\n;]/g, '')}`)
    .filter((pair) => !pair.startsWith('='))
    .join('; ') || undefined;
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

const PUBLIC_AUTH_ACTION_RE =
  /\/(?:login|log-in|signin|sign-in|register|signup|sign-up|forgot-password|reset-password|refresh|refresh-token)(?:\/|$)/i;

const PUBLIC_HEALTH_STATUS_RE =
  /^(?:\/(?:api(?:\/v\d+)?|v\d+))?\/(?:health|healthz|live|livez|ready|readyz|ping|status)(?:\/|$)/i;

function isPublicUnauthEndpoint(ep: DiscoveredApiEndpoint): boolean {
  return (
    PUBLIC_AUTH_ACTION_RE.test(ep.normalizedPath) ||
    PUBLIC_AUTH_ACTION_RE.test(ep.rawPath) ||
    PUBLIC_HEALTH_STATUS_RE.test(ep.normalizedPath) ||
    PUBLIC_HEALTH_STATUS_RE.test(ep.rawPath)
  );
}

function isProtectedEndpoint(ep: DiscoveredApiEndpoint): boolean {
  // Public auth entrypoints (/auth/login, /auth/register, /auth/refresh, etc.) and health/ping/status
  // endpoints are intentionally reachable without prior credentials and must NOT be false-flagged
  // as missing-auth failures even if validation/rate-limit middleware is attached.
  if (isPublicUnauthEndpoint(ep)) {
    return false;
  }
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

interface DtoShapeInfo {
  fields: string[];
  fieldTypes: Record<string, ExpectedFieldTypeSpec>;
}

function resolveTsTypeSpec(
  typeNode: ts.TypeNode | undefined,
  optional = false,
): ExpectedFieldTypeSpec | null {
  if (!typeNode) return null;

  if (ts.isParenthesizedTypeNode(typeNode)) {
    return resolveTsTypeSpec(typeNode.type, optional);
  }

  if (typeNode.kind === ts.SyntaxKind.StringKeyword) {
    return { type: 'string', ...(optional ? { optional: true } : {}) };
  }
  if (typeNode.kind === ts.SyntaxKind.NumberKeyword) {
    return { type: 'number', ...(optional ? { optional: true } : {}) };
  }
  if (typeNode.kind === ts.SyntaxKind.BooleanKeyword) {
    return { type: 'boolean', ...(optional ? { optional: true } : {}) };
  }

  if (ts.isLiteralTypeNode(typeNode)) {
    if (ts.isStringLiteral(typeNode.literal) || ts.isNoSubstitutionTemplateLiteral(typeNode.literal)) {
      return { type: 'string', ...(optional ? { optional: true } : {}) };
    }
    if (
      ts.isNumericLiteral(typeNode.literal) ||
      (ts.isPrefixUnaryExpression(typeNode.literal) && ts.isNumericLiteral(typeNode.literal.operand))
    ) {
      return { type: 'number', ...(optional ? { optional: true } : {}) };
    }
    if (
      typeNode.literal.kind === ts.SyntaxKind.TrueKeyword ||
      typeNode.literal.kind === ts.SyntaxKind.FalseKeyword
    ) {
      return { type: 'boolean', ...(optional ? { optional: true } : {}) };
    }
    return null;
  }

  if (ts.isArrayTypeNode(typeNode) || ts.isTupleTypeNode(typeNode)) {
    return { type: 'array', ...(optional ? { optional: true } : {}) };
  }

  if (ts.isTypeLiteralNode(typeNode)) {
    return { type: 'object', ...(optional ? { optional: true } : {}) };
  }

  if (ts.isTypeReferenceNode(typeNode) && ts.isIdentifier(typeNode.typeName)) {
    const name = typeNode.typeName.text;
    if (name === 'Array' || name === 'ReadonlyArray') {
      return { type: 'array', ...(optional ? { optional: true } : {}) };
    }
    if (name === 'Record') {
      return { type: 'object', ...(optional ? { optional: true } : {}) };
    }
    return null;
  }

  if (ts.isUnionTypeNode(typeNode)) {
    let nullable = false;
    const resolvedTypes = new Set<ExpectedJsonFieldType>();
    for (const member of typeNode.types) {
      if (
        member.kind === ts.SyntaxKind.NullKeyword ||
        member.kind === ts.SyntaxKind.UndefinedKeyword ||
        (ts.isLiteralTypeNode(member) && member.literal.kind === ts.SyntaxKind.NullKeyword)
      ) {
        nullable = true;
        continue;
      }
      const sub = resolveTsTypeSpec(member, optional);
      if (!sub) return null;
      resolvedTypes.add(sub.type);
      if (sub.nullable) nullable = true;
    }
    if (resolvedTypes.size === 1) {
      const [onlyType] = Array.from(resolvedTypes);
      return {
        type: onlyType,
        ...(nullable ? { nullable: true } : {}),
        ...(optional ? { optional: true } : {}),
      };
    }
  }

  return null;
}

function collectDtoFieldMap(files: ParsedFileDiff[]): Map<string, DtoShapeInfo> {
  const shapes = new Map<
    string,
    { fields: Set<string>; fieldTypes: Record<string, ExpectedFieldTypeSpec> }
  >();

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

      const addField = (
        typeName: string,
        prop: string | null,
        typeNode?: ts.TypeNode,
        optional = false,
      ): void => {
        if (!prop || prop.startsWith('_')) return;
        let entry = shapes.get(typeName);
        if (!entry) {
          entry = { fields: new Set<string>(), fieldTypes: {} };
          shapes.set(typeName, entry);
        }
        entry.fields.add(prop);
        const spec = resolveTsTypeSpec(typeNode, optional);
        if (spec) {
          entry.fieldTypes[prop] = spec;
        }
      };

      const visit = (node: ts.Node): void => {
        if (ts.isInterfaceDeclaration(node)) {
          const name = node.name.text;
          for (const member of node.members) {
            if (ts.isPropertySignature(member)) {
              addField(
                name,
                extractPropName(member.name),
                member.type,
                Boolean(member.questionToken),
              );
            }
          }
        } else if (ts.isTypeAliasDeclaration(node) && ts.isTypeLiteralNode(node.type)) {
          const name = node.name.text;
          for (const member of node.type.members) {
            if (ts.isPropertySignature(member)) {
              addField(
                name,
                extractPropName(member.name),
                member.type,
                Boolean(member.questionToken),
              );
            }
          }
        } else if (ts.isClassDeclaration(node) && node.name) {
          const name = node.name.text;
          for (const member of node.members) {
            if (ts.isPropertyDeclaration(member)) {
              addField(
                name,
                extractPropName(member.name),
                member.type,
                Boolean(member.questionToken),
              );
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

  const result = new Map<string, DtoShapeInfo>();
  for (const [k, v] of shapes.entries()) {
    if (v.fields.size > 0) {
      result.set(k, {
        fields: Array.from(v.fields),
        fieldTypes: v.fieldTypes,
      });
    }
  }
  return result;
}

function extractInlineTypeShape(typeExpr: string, dtoMap: Map<string, DtoShapeInfo>): DtoShapeInfo {
  const trimmed = typeExpr.trim();
  if (!trimmed) return { fields: [], fieldTypes: {} };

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
      const fieldTypes: Record<string, ExpectedFieldTypeSpec> = {};
      for (const stmt of sf.statements) {
        if (ts.isTypeAliasDeclaration(stmt) && ts.isTypeLiteralNode(stmt.type)) {
          for (const m of stmt.type.members) {
            if (ts.isPropertySignature(m)) {
              const prop = extractPropName(m.name);
              if (prop) {
                fields.push(prop);
                const spec = resolveTsTypeSpec(m.type, Boolean(m.questionToken));
                if (spec) fieldTypes[prop] = spec;
              }
            }
          }
        }
      }
      if (fields.length > 0) return { fields, fieldTypes };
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
      return extractInlineTypeShape(inner, dtoMap);
    }
    const outerShape = dtoMap.get(outer);
    if (outerShape && outerShape.fields.length > 0) return outerShape;
    return extractInlineTypeShape(inner, dtoMap);
  }

  const identMatch = unwrapped.match(/^([A-Za-z_][A-Za-z0-9_]*)$/);
  if (identMatch) {
    return dtoMap.get(identMatch[1]) ?? { fields: [], fieldTypes: {} };
  }

  return { fields: [], fieldTypes: {} };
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

function inferLiteralValueType(expr: ts.Expression): ExpectedJsonFieldType | null {
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr) || ts.isTemplateExpression(expr)) {
    return 'string';
  }
  if (
    ts.isNumericLiteral(expr) ||
    (ts.isPrefixUnaryExpression(expr) && ts.isNumericLiteral(expr.operand))
  ) {
    return 'number';
  }
  if (expr.kind === ts.SyntaxKind.TrueKeyword || expr.kind === ts.SyntaxKind.FalseKeyword) {
    return 'boolean';
  }
  if (ts.isArrayLiteralExpression(expr)) {
    return 'array';
  }
  if (ts.isObjectLiteralExpression(expr)) {
    return 'object';
  }
  return null;
}

function extractObjectLiteralShape(objLiteral: string): DtoShapeInfo {
  try {
    const sf = ts.createSourceFile(
      'obj.ts',
      `const _o = (${objLiteral});`,
      ts.ScriptTarget.Latest,
      false,
      ts.ScriptKind.TS,
    );
    const keys: string[] = [];
    const fieldTypes: Record<string, ExpectedFieldTypeSpec> = {};
    const visit = (node: ts.Node): void => {
      if (ts.isObjectLiteralExpression(node)) {
        for (const prop of node.properties) {
          if (ts.isPropertyAssignment(prop)) {
            const name = extractPropName(prop.name);
            if (name) {
              keys.push(name);
              const litType = inferLiteralValueType(prop.initializer);
              if (litType) {
                fieldTypes[name] = { type: litType };
              }
            }
          } else if (ts.isShorthandPropertyAssignment(prop)) {
            keys.push(prop.name.text);
          }
        }
        return; // Top-level keys only
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
    return { fields: keys, fieldTypes };
  } catch {
    return { fields: [], fieldTypes: {} };
  }
}

const NEXT_ROUTE_BOUNDARY_RE =
  /@(?:Get|Post|Put|Patch|Delete|All|Controller)\(|\b(?:app|router|apiRouter|v\d+Router|fastify|server|instance|[a-zA-Z_$][\w$]*Router)\.(?:get|post|put|patch|delete|route)\(/i;

function inferResponseShapeFromWindow(
  lines: string[],
  startLineIdx: number,
  dtoMap: Map<string, DtoShapeInfo>,
): DtoShapeInfo {
  const maxEnd = Math.min(lines.length, startLineIdx + 14);
  const windowLines: string[] = [];
  for (let i = startLineIdx; i < maxEnd; i += 1) {
    if (i > startLineIdx && NEXT_ROUTE_BOUNDARY_RE.test(lines[i])) {
      break;
    }
    windowLines.push(lines[i]);
  }
  const fields = new Set<string>();
  const fieldTypes: Record<string, ExpectedFieldTypeSpec> = {};

  // 1. Check method return type annotation in window (e.g. `findAll(): Promise<OrderDto[]>`)
  for (const line of windowLines.slice(0, 5)) {
    const retTypeMatch = line.match(/\)\s*:\s*([A-Za-z0-9_<>{}\s,:;?|[\]]+?)(?:\s*\{|$)/);
    if (retTypeMatch) {
      const shape = extractInlineTypeShape(retTypeMatch[1], dtoMap);
      for (const f of shape.fields) {
        fields.add(f);
      }
      Object.assign(fieldTypes, shape.fieldTypes);
    }
  }
  if (fields.size > 0) return { fields: Array.from(fields), fieldTypes };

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
    const shape = extractObjectLiteralShape(objLit);
    if (shape.fields.length === 0) continue;
    // Skip obvious error-only payloads (e.g. `{ error: 'Unauthorized' }`)
    const nonErrorKeys = shape.fields.filter((k) => !ERROR_BODY_ONLY_KEYS.has(k));
    if (nonErrorKeys.length === 0) continue;
    for (const k of shape.fields) {
      fields.add(k);
    }
    Object.assign(fieldTypes, shape.fieldTypes);
    break;
  }

  return { fields: Array.from(fields), fieldTypes };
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
    expectedFieldTypes?: Record<string, ExpectedFieldTypeSpec>;
    probableFilePath?: string;
    hasAuthGuard?: boolean;
    source: DiscoveredApiEndpoint['source'];
  }): void => {
    const cleanedRaw = cleanRawEndpointPath(candidate.rawPath);
    if (!cleanedRaw || cleanedRaw === '/' || isLikelyStaticAssetOrNoisePath(cleanedRaw)) {
      return;
    }

    // Reject orphan single-param paths without any resource/controller prefix (e.g. "/:id" -> "/1")
    if (/^\/(?::[a-zA-Z_][a-zA-Z0-9_-]*(?:\([^)]*\))?\??|\{[^}]+\}|\$\{[^}]+\}|<[^>]+>)$/.test(cleanedRaw)) {
      return;
    }

    const normalizedPath = normalizeApiPath(cleanedRaw);
    if (normalizedPath === '/:param' || normalizedPath === '/') {
      return;
    }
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
        ...(candidate.expectedFieldTypes && Object.keys(candidate.expectedFieldTypes).length > 0
          ? { expectedFieldTypes: { ...candidate.expectedFieldTypes } }
          : {}),
        ...(candidate.probableFilePath ? { probableFilePath: candidate.probableFilePath } : {}),
        hasAuthGuard: Boolean(candidate.hasAuthGuard),
        source: candidate.source,
      });
      return;
    }

    // Merge richer rawPath, fields, fieldTypes, auth guard, and prefer backend probableFilePath
    const mergedRaw = pickRicherRawPath(existing.rawPath, cleanedRaw);
    const { materializedPath, hasDynamicParams } = materializeEndpointPath(mergedRaw);
    const mergedFields = Array.from(
      new Set([...existing.expectedFields, ...(candidate.expectedFields ?? [])]),
    );
    const mergedFieldTypes: Record<string, ExpectedFieldTypeSpec> = {
      ...(existing.expectedFieldTypes ?? {}),
      ...(candidate.expectedFieldTypes ?? {}),
    };
    const incomingBetterSource =
      sourcePriority(candidate.source) > sourcePriority(existing.source);

    existing.rawPath = mergedRaw;
    existing.materializedPath = materializedPath;
    existing.hasDynamicParams = existing.hasDynamicParams || hasDynamicParams;
    existing.expectedFields = mergedFields;
    if (Object.keys(mergedFieldTypes).length > 0) {
      existing.expectedFieldTypes = mergedFieldTypes;
    }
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
        const explicitlyPublic = /@(?:Public|AllowAnonymous|SkipAuth|NoAuth)\b/.test(nearbyBefore);
        const hasAuthGuard =
          !explicitlyPublic &&
          (Boolean(classAuthGuardByLine[lineIdx]) || /@(?:UseGuards|Auth)\b/.test(nearbyBefore));
        const shape = inferResponseShapeFromWindow(fullLines, lineIdx, dtoMap);

        registerCandidate({
          method,
          rawPath: combined,
          expectedFields: shape.fields,
          expectedFieldTypes: shape.fieldTypes,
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

        // Strip quoted string literals before checking middleware identifiers so route paths like
        // '/api/auth/login' do not falsely trigger `hasAuthGuard` via the word "auth".
        const lineWithoutStrings = line.replace(/(['"`])(?:\\.|(?!\1).)*\1/g, '');
        const hasAuthGuard =
          /\b(?:auth|requireAuth|ensureAuth|authenticate|jwt|verifyToken|guard|protect|isAuthenticated|preHandler)\b/i.test(
            lineWithoutStrings,
          );
        const shape = inferResponseShapeFromWindow(fullLines, lineIdx, dtoMap);

        registerCandidate({
          method,
          rawPath: rawRoute,
          expectedFields: shape.fields,
          expectedFieldTypes: shape.fieldTypes,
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
            const blockWithoutStrings = block.replace(/(['"`])(?:\\.|(?!\1).)*\1/g, '');
            const hasAuthGuard = /\b(?:preHandler|onRequest|auth|verify|guard)\b/i.test(blockWithoutStrings);
            const shape = inferResponseShapeFromWindow(fullLines, lineIdx, dtoMap);
            registerCandidate({
              method,
              rawPath: uMatch[1],
              expectedFields: shape.fields,
              expectedFieldTypes: shape.fieldTypes,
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

        const shape = genericType
          ? extractInlineTypeShape(genericType, dtoMap)
          : { fields: [], fieldTypes: {} };
        registerCandidate({
          method,
          rawPath: rawUrl,
          expectedFields: shape.fields,
          expectedFieldTypes: shape.fieldTypes,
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

const VALID_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const BLOCKED_CUSTOM_AUTH_HEADERS = new Set([
  'host',
  'content-length',
  'transfer-encoding',
  'connection',
  'accept',
  'content-type',
]);

function sanitizeHeaderValue(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const cleaned = value.replace(/[\r\n]+/g, '').trim();
  return cleaned.length > 0 ? cleaned : undefined;
}

function addAuthTokenRedactions(map: Map<string, string>, rawValue: string): void {
  const rawSupplied = rawValue.trim();
  if (!rawSupplied) return;
  const schemeMatch = /^(bearer|basic|token|apikey|api-key)\s+/i.exec(rawSupplied);
  const strippedToken = rawSupplied.replace(/^(?:bearer|basic|token|apikey|api-key)\s+/i, '').trim();
  if (schemeMatch) {
    addSecretReplacement(map, rawSupplied, `${schemeMatch[1]} [REDACTED]`);
  } else if (rawSupplied.length >= 3) {
    addSecretVariants(map, rawSupplied, 3);
  }
  addSecretVariants(map, strippedToken, 3);
  if (strippedToken.length > 0 && strippedToken.length < 3) {
    addSecretReplacement(map, `Bearer ${strippedToken}`, 'Bearer [REDACTED]');
    addSecretReplacement(map, `Basic ${strippedToken}`, 'Basic [REDACTED]');
    addSecretReplacement(map, `"${strippedToken}"`, '"[REDACTED]"');
    addSecretReplacement(map, `'${strippedToken}'`, "'[REDACTED]'");
  }
}

function formatBearerHeader(token: string | undefined): string | undefined {
  const cleaned = sanitizeHeaderValue(token);
  if (!cleaned) return undefined;
  if (/^(?:bearer|basic)\s+/i.test(cleaned)) return cleaned;
  return `Bearer ${cleaned}`;
}

function stripAuthSchemePrefix(token: string): string {
  return token.replace(/^(?:bearer|basic)\s+/i, '').trim();
}

const SENSITIVE_QUERY_PARAM_RE =
  /([?&](?:api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|token|secret|auth|password|passwd|pwd|sig|signature|session(?:[_-]?id)?|jwt|cred(?:ential)?s?|bearer|cookie|key)=)([^&#\s"'`>]+)/gi;

function sanitizeUrlForDisplay(urlInput: string | URL): string {
  try {
    const parsed = urlInput instanceof URL ? new URL(urlInput.toString()) : new URL(urlInput);
    parsed.username = '';
    parsed.password = '';
    const baseWithoutSearch = `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '');
    if (!parsed.search) {
      return baseWithoutSearch;
    }
    const entries: string[] = [];
    for (const [k] of parsed.searchParams.entries()) {
      entries.push(`${encodeURIComponent(k)}=[REDACTED]`);
    }
    const pathPart = parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/+$/, '');
    return `${parsed.origin}${pathPart}?${entries.join('&')}`;
  } catch {
    return String(urlInput).replace(SENSITIVE_QUERY_PARAM_RE, '$1[REDACTED]');
  }
}

interface SecretReplacement {
  match: string;
  replacement: string;
}

function addSecretReplacement(
  map: Map<string, string>,
  match: string,
  replacement = '[REDACTED]',
): void {
  if (!match) return;
  if (!map.has(match)) {
    map.set(match, replacement);
  }
}

function addSecretVariants(map: Map<string, string>, raw: string | undefined, minLength = 3): void {
  if (!raw) return;
  const trimmed = raw.trim();
  if (!trimmed) return;
  if (trimmed.length >= minLength) {
    addSecretReplacement(map, trimmed, '[REDACTED]');
  }
  try {
    const decoded = decodeURIComponent(trimmed);
    if (decoded !== trimmed && decoded.length >= minLength) {
      addSecretReplacement(map, decoded, '[REDACTED]');
    }
  } catch {
    // ignore malformed percent encoding
  }
  try {
    const encoded = encodeURIComponent(trimmed);
    if (encoded !== trimmed && encoded.length >= minLength) {
      addSecretReplacement(map, encoded, '[REDACTED]');
    }
  } catch {
    // ignore encoding error
  }
}

function addCookieHeaderRedactions(
  map: Map<string, string>,
  cookieHeader: string | undefined,
): void {
  if (!cookieHeader) return;
  for (const part of cookieHeader.split(';')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx === -1) continue;
    const cookieName = trimmed.slice(0, eqIdx).trim();
    let rawVal = trimmed.slice(eqIdx + 1).trim();
    let quoteChar = '';
    if (
      (rawVal.startsWith('"') && rawVal.endsWith('"')) ||
      (rawVal.startsWith("'") && rawVal.endsWith("'"))
    ) {
      quoteChar = rawVal[0]!;
      rawVal = rawVal.slice(1, -1);
    }
    if (rawVal.length >= 1) {
      if (cookieName) {
        // Preserve non-secret cookie name while redacting even ultra-short cookie values
        addSecretReplacement(
          map,
          trimmed,
          quoteChar ? `${cookieName}=${quoteChar}[REDACTED]${quoteChar}` : `${cookieName}=[REDACTED]`,
        );
      }
      addSecretVariants(map, rawVal, 3);
    }
  }
}

function redactSecrets(input: string, secrets: SecretReplacement[]): string {
  if (!input) return input;
  let text = input;

  // Redact longest matches first so full headers/key=value pairs/tokens are scrubbed cleanly
  const orderedSecrets = [...secrets].sort((a, b) => b.match.length - a.match.length);
  for (const entry of orderedSecrets) {
    if (entry.match && entry.match.length > 0 && text.includes(entry.match)) {
      text = text.split(entry.match).join(entry.replacement);
    }
  }

  // Always redact sensitive URL query parameter values (e.g. ?api_key=..., ?token=...)
  text = text.replace(SENSITIVE_QUERY_PARAM_RE, '$1[REDACTED]');
  return text;
}

function truncateAndRedactPreview(
  rawBody: string,
  secrets: SecretReplacement[],
  maxChars = RESPONSE_PREVIEW_MAX_CHARS,
): string {
  let text = rawBody.replace(/\s+/g, ' ').trim();
  if (!text) return '';

  text = redactSecrets(text, secrets);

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

function isHtmlFallbackResponse(contentType: string, bodyText: string): boolean {
  const lower = contentType.toLowerCase();
  if (lower.includes('text/html') || lower.includes('application/xhtml')) {
    return true;
  }
  if (!isJsonContentType(contentType)) {
    const trimmed = bodyText.trimStart().toLowerCase();
    if (
      trimmed.startsWith('<!doctype html') ||
      trimmed.startsWith('<html') ||
      trimmed.startsWith('<app-root')
    ) {
      return true;
    }
  }
  return false;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function describeRuntimeJsonType(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function matchesExpectedFieldType(value: unknown, expected: ExpectedJsonFieldType): boolean {
  switch (expected) {
    case 'string':
      return typeof value === 'string';
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'array':
      return Array.isArray(value);
    case 'object':
      return isPlainObject(value);
  }
}

function checkRecordAgainstSchema(
  record: Record<string, unknown>,
  expectedFields: string[],
  expectedFieldTypes: Record<string, ExpectedFieldTypeSpec> | undefined,
  location: string,
): { missing: string[]; violations: string[] } {
  const missing: string[] = [];
  const violations: string[] = [];

  for (const field of expectedFields) {
    const typeSpec = expectedFieldTypes?.[field];
    if (!Object.prototype.hasOwnProperty.call(record, field)) {
      if (!typeSpec?.optional) {
        missing.push(field);
        violations.push(`Missing expected DTO field "${field}" in ${location}.`);
      }
      continue;
    }

    if (typeSpec) {
      const actualVal = record[field];
      if (actualVal === null || actualVal === undefined) {
        if (!typeSpec.nullable && !typeSpec.optional) {
          violations.push(
            `DTO field "${field}" type mismatch in ${location}: expected ${typeSpec.type}, got ${actualVal === null ? 'null' : 'undefined'}.`,
          );
        }
      } else if (!matchesExpectedFieldType(actualVal, typeSpec.type)) {
        violations.push(
          `DTO field "${field}" type mismatch in ${location}: expected ${typeSpec.type}, got ${describeRuntimeJsonType(actualVal)}.`,
        );
      }
    }
  }

  return { missing, violations };
}

function evaluateSchemaContract(
  parsedJson: unknown,
  expectedFields: string[],
  expectedFieldTypes?: Record<string, ExpectedFieldTypeSpec>,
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
    return checkRecordAgainstSchema(
      first,
      expectedFields,
      expectedFieldTypes,
      'response array item[0]',
    ).violations;
  }

  if (!isPlainObject(parsedJson)) {
    const actualType = parsedJson === null ? 'null' : typeof parsedJson;
    return [
      `Expected JSON object containing fields [${expectedFields.join(', ')}], got ${actualType}.`,
    ];
  }

  const topCheck = checkRecordAgainstSchema(
    parsedJson,
    expectedFields,
    expectedFieldTypes,
    'response object',
  );
  if (topCheck.missing.length === 0) {
    return topCheck.violations;
  }

  // Check common wrapper envelopes (e.g. { data: { ... } } or { items: [{ ... }] })
  let bestCheck = topCheck;

  for (const envKey of RESPONSE_ENVELOPE_KEYS) {
    if (expectedFields.includes(envKey)) continue;
    if (!Object.prototype.hasOwnProperty.call(parsedJson, envKey)) continue;
    const inner = parsedJson[envKey];
    if (Array.isArray(inner)) {
      if (inner.length === 0) return [];
      if (isPlainObject(inner[0])) {
        const innerCheck = checkRecordAgainstSchema(
          inner[0],
          expectedFields,
          expectedFieldTypes,
          `response.${envKey}[0]`,
        );
        if (innerCheck.missing.length < bestCheck.missing.length) {
          bestCheck = innerCheck;
        }
      }
    } else if (isPlainObject(inner)) {
      const innerCheck = checkRecordAgainstSchema(
        inner,
        expectedFields,
        expectedFieldTypes,
        `response.${envKey}`,
      );
      if (innerCheck.missing.length < bestCheck.missing.length) {
        bestCheck = innerCheck;
      }
    }
  }

  return bestCheck.violations;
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
  const safeDisplayBaseUrl = sanitizeUrlForDisplay(parsedBaseUrl);

  const startedMs = Date.now();
  const startedAt = new Date(startedMs).toISOString();
  const reportId = `api-verify-${crypto.randomBytes(6).toString('hex')}`;

  const timeoutMs = Math.max(
    MIN_TIMEOUT_MS,
    Math.min(MAX_TIMEOUT_MS, Math.floor(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS)),
  );
  const maxEndpoints = opts.maxEndpoints ?? DEFAULT_MAX_ENDPOINTS;

  const explicitBearerHeader = formatBearerHeader(opts.bearerToken);
  const explicitCookieHeader = sanitizeHeaderValue(opts.cookieHeader);
  const storageCookies = Array.isArray(opts.storageStateCookies) ? opts.storageStateCookies : [];

  // Normalize optional custom authHeaders (case-insensitive handling for Authorization & Cookie,
  // preserving custom API-key / JWT headers while redacting EVERY value).
  let customAuthHeaderFromMap: string | undefined;
  let customCookieHeaderFromMap: string | undefined;
  const extraAuthHeaders: Record<string, string> = {};
  const seenExtraHeaderLower = new Set<string>();

  if (opts.authHeaders && isPlainObject(opts.authHeaders)) {
    for (const [rawKey, rawVal] of Object.entries(opts.authHeaders)) {
      if (typeof rawVal !== 'string') continue;
      const cleanName = rawKey.trim();
      const cleanVal = sanitizeHeaderValue(rawVal);
      if (!cleanName || !cleanVal || !VALID_HEADER_NAME_RE.test(cleanName)) continue;
      const lowerName = cleanName.toLowerCase();
      if (BLOCKED_CUSTOM_AUTH_HEADERS.has(lowerName)) continue;

      if (lowerName === 'authorization') {
        if (!customAuthHeaderFromMap) {
          customAuthHeaderFromMap = cleanVal;
        }
      } else if (lowerName === 'cookie') {
        if (!customCookieHeaderFromMap) {
          customCookieHeaderFromMap = cleanVal;
        }
      } else if (!seenExtraHeaderLower.has(lowerName)) {
        seenExtraHeaderLower.add(lowerName);
        extraAuthHeaders[cleanName] = cleanVal;
      }
    }
  }

  const authHeader = explicitBearerHeader ?? customAuthHeaderFromMap;
  const effectiveCookieHeader = explicitCookieHeader ?? customCookieHeaderFromMap;
  const hasCustomExtraAuthHeaders = Object.keys(extraAuthHeaders).length > 0;

  const secretMap = new Map<string, string>();
  if (opts.bearerToken) {
    addAuthTokenRedactions(secretMap, opts.bearerToken);
  }
  if (authHeader) {
    const schemeMatch = /^(bearer|basic)\s+/i.exec(authHeader);
    addSecretReplacement(
      secretMap,
      authHeader,
      schemeMatch ? `${schemeMatch[1]} [REDACTED]` : '[REDACTED]',
    );
    addSecretVariants(secretMap, stripAuthSchemePrefix(authHeader), 3);
  }
  if (effectiveCookieHeader) {
    addCookieHeaderRedactions(secretMap, effectiveCookieHeader);
  }
  if (opts.authHeaders && isPlainObject(opts.authHeaders)) {
    for (const [rawKey, rawVal] of Object.entries(opts.authHeaders)) {
      if (typeof rawVal !== 'string') continue;
      const cleanName = rawKey.trim();
      const cleanVal = sanitizeHeaderValue(rawVal);
      if (!cleanVal) continue;
      const lowerName = cleanName.toLowerCase();
      if (lowerName === 'cookie') {
        addCookieHeaderRedactions(secretMap, cleanVal);
      } else {
        addAuthTokenRedactions(secretMap, cleanVal);
        if (cleanName) {
          addSecretReplacement(secretMap, `${cleanName}: ${cleanVal}`, `${cleanName}: [REDACTED]`);
          addSecretReplacement(secretMap, `${cleanName}=${cleanVal}`, `${cleanName}=[REDACTED]`);
        }
        if (cleanVal.length > 0 && cleanVal.length < 3) {
          addSecretReplacement(secretMap, `"${cleanVal}"`, '"[REDACTED]"');
          addSecretReplacement(secretMap, `'${cleanVal}'`, "'[REDACTED]'");
        }
      }
    }
  }
  for (const cookie of storageCookies) {
    if (typeof cookie.value === 'string' && cookie.value.trim().length > 0) {
      const cleanVal = cookie.value.trim();
      if (typeof cookie.name === 'string' && cookie.name.trim()) {
        const cleanName = cookie.name.trim();
        addSecretReplacement(secretMap, `${cleanName}=${cleanVal}`, `${cleanName}=[REDACTED]`);
      }
      addSecretVariants(secretMap, cleanVal, 3);
    }
  }
  for (const [qKey, qVal] of parsedBaseUrl.searchParams.entries()) {
    if (qVal.trim().length > 0) {
      addSecretReplacement(secretMap, `${qKey}=${qVal}`, `${qKey}=[REDACTED]`);
      addSecretVariants(secretMap, qVal, 3);
    }
  }
  const secretsToRedact: SecretReplacement[] = Array.from(secretMap.entries()).map(
    ([match, replacement]) => ({ match, replacement }),
  );

  const unauthHeaders: Record<string, string> = {
    Accept: 'application/json',
  };

  const endpoints = discoverApiEndpoints(run, maxEndpoints);
  const results: BackendApiTestCaseResult[] = [];
  let tcSeq = 0;

  for (const ep of endpoints) {
    const targetUrl = buildSafeEndpointUrl(parsedBaseUrl, ep.materializedPath);
    const displayTargetUrl = sanitizeUrlForDisplay(targetUrl);
    const displayEndpoint = ep.materializedPath;
    const endpointCookieHeader =
      effectiveCookieHeader ??
      (storageCookies.length > 0
        ? sanitizeHeaderValue(buildCookieHeaderForUrl(storageCookies, targetUrl))
        : undefined);
    const requestAuthHeaders: Record<string, string> = {
      Accept: 'application/json',
      ...extraAuthHeaders,
      ...(authHeader ? { Authorization: authHeader } : {}),
      ...(endpointCookieHeader ? { Cookie: endpointCookieHeader } : {}),
    };
    const hasProvidedAuth = Boolean(authHeader || endpointCookieHeader || hasCustomExtraAuthHeaders);

    // ----------------------------------------------------------------------
    // Mode 1 & 2: happy-path + schema-contract (for safe non-destructive GET)
    // ----------------------------------------------------------------------
    if (ep.method === 'GET') {
      const expectedStatuses = ep.hasDynamicParams ? [200, 201, 204, 404] : [200, 201, 204];
      const outcome = await executeHttpRequest({
        url: targetUrl,
        method: 'GET',
        headers: requestAuthHeaders,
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
          const rawParseErr = err instanceof Error ? err.message : String(err);
          jsonParseError = redactSecrets(rawParseErr, secretsToRedact);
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
        } else if (
          outcome.status !== 204 &&
          isHtmlFallbackResponse(outcome.contentType, outcome.bodyText)
        ) {
          happyStatus = 'failed';
          happyViolations.push(
            `Expected JSON API response, got HTML (${outcome.contentType || 'text/html'}) — likely an SPA index.html fallback or unregistered API route.`,
          );
          happyError = `GET ${displayEndpoint} returned HTTP ${outcome.status} HTML (${outcome.contentType || 'text/html'}) instead of JSON API payload (SPA fallback detected).`;
        } else {
          happyStatus = 'passed';
        }
      } else if (ep.hasDynamicParams && outcome.status === 404) {
        happyStatus = 'passed';
      } else {
        happyStatus = 'failed';
        happyError =
          outcome.status === 401 || outcome.status === 403
            ? `GET ${displayEndpoint} returned HTTP ${outcome.status} (${hasProvidedAuth ? 'provided credentials rejected' : 'provide bearerToken, cookieHeader, or authHeaders to test authenticated happy-path'}).`
            : `GET ${displayEndpoint} returned unexpected HTTP ${outcome.status} (expected ${expectedStatuses.join('/')}).`;
      }

      const redactedHappyViolations = happyViolations.map((v) => redactSecrets(v, secretsToRedact));
      const redactedHappyError = happyError ? redactSecrets(happyError, secretsToRedact) : undefined;

      results.push({
        id: makeTestCaseId(++tcSeq, 'GET', displayEndpoint, 'happy-path'),
        method: 'GET',
        endpoint: displayEndpoint,
        url: displayTargetUrl,
        kind: 'happy-path',
        title: `Happy path: GET ${displayEndpoint}`,
        expectedStatus: expectedStatuses,
        actualStatus: outcome.status,
        status: happyStatus,
        durationMs: outcome.durationMs,
        ...(preview ? { responsePreview: preview } : {}),
        schemaViolations: redactedHappyViolations,
        ...(redactedHappyError ? { error: redactedHappyError } : {}),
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
            const fieldErrors = evaluateSchemaContract(
              fallbackParsed,
              ep.expectedFields,
              ep.expectedFieldTypes,
            );
            if (fieldErrors.length > 0) {
              schemaStatus = 'failed';
              schemaViolations.push(...fieldErrors);
              schemaError = `Schema contract drift on GET ${displayEndpoint}: ${fieldErrors.join(' ')}`;
            }
          }
        } else {
          const fieldErrors = evaluateSchemaContract(
            parsedJson,
            ep.expectedFields,
            ep.expectedFieldTypes,
          );
          if (fieldErrors.length > 0) {
            schemaStatus = 'failed';
            schemaViolations.push(...fieldErrors);
            schemaError = `Schema contract drift on GET ${displayEndpoint}: ${fieldErrors.join(' ')}`;
          }
        }

        const redactedSchemaViolations = schemaViolations.map((v) =>
          redactSecrets(v, secretsToRedact),
        );
        const redactedSchemaError = schemaError
          ? redactSecrets(schemaError, secretsToRedact)
          : undefined;

        results.push({
          id: makeTestCaseId(++tcSeq, 'GET', displayEndpoint, 'schema-contract'),
          method: 'GET',
          endpoint: displayEndpoint,
          url: displayTargetUrl,
          kind: 'schema-contract',
          title: `Schema contract: GET ${displayEndpoint}${ep.expectedFields.length > 0 ? ` (${ep.expectedFields.join(', ')})` : ''}`,
          expectedStatus: [200],
          actualStatus: outcome.status,
          status: schemaStatus,
          durationMs: 0,
          ...(preview ? { responsePreview: preview } : {}),
          schemaViolations: redactedSchemaViolations,
          ...(redactedSchemaError ? { error: redactedSchemaError } : {}),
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

      const redactedAuthError = authError ? redactSecrets(authError, secretsToRedact) : undefined;

      results.push({
        id: makeTestCaseId(++tcSeq, ep.method, displayEndpoint, 'missing-auth'),
        method: ep.method,
        endpoint: displayEndpoint,
        url: displayTargetUrl,
        kind: 'missing-auth',
        title: `Auth guard check (missing-auth): ${ep.method} ${displayEndpoint}`,
        expectedStatus: expectedStatuses,
        actualStatus: outcome.status,
        status: authStatus,
        durationMs: outcome.durationMs,
        ...(preview ? { responsePreview: preview } : {}),
        schemaViolations: [],
        ...(redactedAuthError ? { error: redactedAuthError } : {}),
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
          ...requestAuthHeaders,
          'Content-Type': 'application/json',
        },
        body: '{}',
        timeoutMs,
      });

      const preview = truncateAndRedactPreview(outcome.bodyText, secretsToRedact);
      const expectedStatuses = [400, 422];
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
      } else if (outcome.status === 401 && isPublicUnauthEndpoint(ep)) {
        // Public auth endpoints (e.g. /auth/login, /auth/refresh) may validly return 401 on empty credentials `{}`
        payloadStatus = 'passed';
      } else if (outcome.status === 401 || outcome.status === 403) {
        if (!hasProvidedAuth) {
          payloadStatus = 'skipped';
          payloadError = `Skipped bad-payload check: ${ep.method} ${displayEndpoint} returned HTTP ${outcome.status} before reaching payload validation (provide bearerToken, cookieHeader, or authHeaders to test validation).`;
        } else {
          payloadStatus = 'failed';
          payloadError = `Auth rejected (HTTP ${outcome.status}) on bad-payload test for ${ep.method} ${displayEndpoint}: request did not reach payload validation (expected 400 or 422).`;
        }
      } else if (outcome.status >= 200 && outcome.status < 300) {
        payloadStatus = 'failed';
        payloadError = `Missing payload validation: ${ep.method} ${displayEndpoint} accepted empty '{}' payload with HTTP ${outcome.status} instead of rejecting with 400 or 422.`;
      } else {
        payloadStatus = 'failed';
        payloadError = `Unexpected HTTP ${outcome.status} on bad-payload test for ${ep.method} ${displayEndpoint} (expected 400 or 422).`;
      }

      const redactedPayloadError = payloadError
        ? redactSecrets(payloadError, secretsToRedact)
        : undefined;

      results.push({
        id: makeTestCaseId(++tcSeq, ep.method, displayEndpoint, 'bad-payload'),
        method: ep.method,
        endpoint: displayEndpoint,
        url: displayTargetUrl,
        kind: 'bad-payload',
        title: `Bad payload resilience: ${ep.method} ${displayEndpoint}`,
        expectedStatus: expectedStatuses,
        actualStatus: outcome.status,
        status: payloadStatus,
        durationMs: outcome.durationMs,
        ...(preview ? { responsePreview: preview } : {}),
        schemaViolations: [],
        ...(redactedPayloadError ? { error: redactedPayloadError } : {}),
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

  const rawAgentFeedbackPrompt = buildApiAgentFeedbackPrompt({
    apiBaseUrl: safeDisplayBaseUrl,
    status,
    totals,
    results,
  });
  const agentFeedbackPrompt = redactSecrets(rawAgentFeedbackPrompt, secretsToRedact);

  return {
    id: reportId,
    runId: run.id,
    apiBaseUrl: safeDisplayBaseUrl,
    startedAt,
    completedAt,
    durationMs: completedMs - startedMs,
    status,
    totals,
    results,
    agentFeedbackPrompt,
  };
}
