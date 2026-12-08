import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import type {
  DetectedTechStack,
  Finding,
  ParsedFileDiff,
  ReviewRule,
} from '@prism/shared';
import { matchesRuleGlobs, stripInlineIgnoredFindings } from '../rules/loader.js';

export interface FileTechProfile {
  primary: DetectedTechStack | null;
  isAngular: boolean;
  isReact: boolean;
  isNextJs: boolean;
  isNestJs: boolean;
  isExpress: boolean;
}

export interface FullStackAstRuleOptions {
  repoPath?: string;
  rules?: ReviewRule[];
}

const TEST_FILE_RE = /\.(?:spec|test)\.[a-z0-9]+$/i;
const TS_JS_FILE_RE = /\.(?:[cm]?[jt]sx?)$/i;
const JSX_FILE_RE = /\.[jt]sx$/i;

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

const BACKEND_DIR_RE =
  /(?:^|\/)(?:apps\/(?:api|backend|server)|packages\/(?:api|backend|server)|services\/|backend\/|server\/)/i;

const DB_HELPER_DIR_RE =
  /(?:^|\/)(?:db|database|sql|queries|repositories|repos|dal|dao|prisma|knex|typeorm|sequelize)\//i;

const DB_DRIVER_IMPORT_RE =
  /(?:from|require\s*\()\s*['"](?:@prisma\/client|prisma|pg|postgres|mysql|mysql2|better-sqlite3|sqlite3|knex|typeorm|sequelize|drizzle-orm|@nestjs\/typeorm|@nestjs\/sequelize|@nestjs\/mongoose|mongoose|kysely|@mikro-orm\/[^'"]+|mikro-orm|slonik|objection|tedious|mssql|oracledb)['"]/;

const NEXT_APP_CONVENTION_RE =
  /(?:^|\/)(?:src\/)?app\/(?:.*\/)?(?:page|layout|loading|error|not-found|template|route|global-error|default)\.(?:tsx|jsx|ts|js)$/i;

const NEXT_APP_DIR_TSX_RE = /(?:^|\/)(?:src\/)?app\/.*\.(?:tsx|jsx)$/i;
const NEXT_PAGES_ROUTER_RE = /(?:^|\/)(?:src\/)?pages\//i;
const NEXT_ROUTE_HANDLER_RE =
  /(?:^|\/)(?:src\/)?app\/(?:.*\/)?route\.[cm]?[jt]sx?$|(?:^|\/)(?:src\/)?pages\/api\/.*\.[cm]?[jt]sx?$/i;

const SERVER_ONLY_MODULE_EXACT = new Set([
  'fs',
  'node:fs',
  'fs/promises',
  'node:fs/promises',
  'path',
  'node:path',
  'child_process',
  'node:child_process',
  'crypto',
  'node:crypto',
  'net',
  'node:net',
  'tls',
  'node:tls',
  'dns',
  'node:dns',
  'os',
  'node:os',
  'worker_threads',
  'node:worker_threads',
  'server-only',
  'next/headers',
  'next/cookies',
  'prisma',
  '@prisma/client',
  'pg',
  'mysql2',
  'better-sqlite3',
  'sqlite3',
  'mongoose',
  'typeorm',
  'sequelize',
  'drizzle-orm',
  'ioredis',
  'redis',
]);

const CLIENT_ONLY_REACT_HOOKS = new Set([
  'useState',
  'useEffect',
  'useLayoutEffect',
  'useRef',
  'useReducer',
  'useContext',
  'useTransition',
  'useOptimistic',
  'useSyncExternalStore',
  'useImperativeHandle',
  'useInsertionEffect',
  'useActionState',
  'useFormStatus',
  'useMemo',
  'useCallback',
  'useDeferredValue',
  'useRouter',
  'usePathname',
  'useSearchParams',
  'useSelectedLayoutSegment',
  'useSelectedLayoutSegments',
  'useParams',
]);

const BROWSER_ONLY_GLOBALS = new Set([
  'window',
  'document',
  'localStorage',
  'sessionStorage',
  'navigator',
]);

// Narrow whitelist for genuinely public unauthenticated POST auth entrypoints ONLY.
// Deliberately EXCLUDES status, verify, public, auth, webhook, callbacks, and all DELETE/PUT/PATCH routes.
const PUBLIC_AUTH_POST_SEGMENTS = new Set([
  'login',
  'signin',
  'sign-in',
  'register',
  'signup',
  'sign-up',
  'refresh',
  'refresh-token',
  'forgot-password',
  'reset-password',
]);

const PUBLIC_AUTH_NAMESPACES = new Set([
  'auth',
  'oauth',
  'session',
  'sessions',
  'public',
  'identity',
  'sso',
]);

const PUBLIC_GET_INFRA_SEGMENTS = new Set([
  'health',
  'healthz',
  'ready',
  'readyz',
  'live',
  'livez',
  'ping',
  'metrics',
]);

const SENSITIVE_ROUTE_PREFIX_SEGMENTS = new Set([
  'admin',
  'internal',
  'system',
  'manage',
  'management',
  'backoffice',
  'staff',
  'ops',
  'superadmin',
  'users',
  'user',
  'accounts',
  'account',
  'devices',
  'device',
  'orders',
  'payments',
  'billing',
  'tenants',
  'orgs',
  'organizations',
  'roles',
  'permissions',
  'keys',
  'secrets',
  'config',
  'settings',
  'cache',
]);

const NEST_MUTATION_DECORATORS = new Set(['Post', 'Put', 'Patch', 'Delete', 'All']);

const NEST_PUBLIC_DECORATORS = new Set([
  'Public',
  'AllowAnonymous',
  'SkipAuth',
  'IsPublic',
  'NoAuth',
]);

// Bare metadata-only decorators like `@Roles('admin')` or `@Permissions(...)` are deliberately
// EXCLUDED — in NestJS they enforce ZERO access control unless paired with a real guard or
// composed via `applyDecorators(UseGuards(...))` (which is detected dynamically).
const NEST_AUTH_DECORATORS = new Set([
  'Auth',
  'RequireAuth',
  'Protected',
  'Authenticated',
  'JwtAuth',
  'ApiAuth',
  'UseAuth',
]);

const NON_AUTH_GUARD_RE =
  /(?:throttl|ratelimit|rate_limit|cors|csrf|cache|recaptcha|turnstile|captcha|feature|flag|maintenance|health|metric|telemetry|logger|logging|audit|timeout|circuit|breaker|deprecat|locale|i18n|honeypot|idempoten|dedup)/i;
const AUTH_GUARD_HINT_RE =
  /(?:auth|jwt|session|passport|role|permission|perm|acl|ability|casl|policy|policies|token|apikey|api_key|bearer|oauth|oidc|saml|admin|rbac|abac|cognito|firebase|supabase|clerk|keycloak|okta|auth0|login|logged|user|member|account|identity|iam|security|access|protect|verified|credential|hmac|signature|webhook|mtls|cert|basic|digest|local|owner)/i;

const SQL_QUERY_METHODS = new Set([
  'query',
  'execute',
  'raw',
  'whereRaw',
  'andWhereRaw',
  'orWhereRaw',
  'havingRaw',
  'orderByRaw',
  'selectRaw',
  'joinRaw',
  'where',
  'andWhere',
  'orWhere',
  'having',
  'andHaving',
  'orHaving',
  'orderBy',
  'addOrderBy',
  'literal',
  'unsafe',
  'prepare',
  'exec',
  'all',
  'run',
  'get',
]);
const SQL_WHERE_METHODS = new Set([
  'where',
  'andWhere',
  'orWhere',
  'having',
  'andHaving',
  'orHaving',
]);
const SQL_RAW_KNEX_METHODS = new Set([
  'whereRaw',
  'andWhereRaw',
  'orWhereRaw',
  'havingRaw',
  'orderByRaw',
  'selectRaw',
  'joinRaw',
]);
const SQL_ORDER_METHODS = new Set(['orderBy', 'addOrderBy']);
const SQL_SQLITE_METHODS = new Set(['all', 'run', 'get']);
const SQL_UNSAFE_METHODS = new Set(['$queryRawUnsafe', '$executeRawUnsafe']);
const SQL_KEYWORD_RE =
  /\b(?:SELECT|INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|TRUNCATE|WHERE|FROM|JOIN|VALUES|SET|ORDER\s+BY)\b/i;
const STRONG_SQL_STATEMENT_RE =
  /\b(?:SELECT\b[\s\S]*\bFROM\b|INSERT\s+INTO\b|UPDATE\s+\S+\s+SET\b|DELETE\s+FROM\b|DROP\s+(?:TABLE|INDEX|VIEW|DATABASE|SCHEMA)\b|ALTER\s+TABLE\b|CREATE\s+(?:TABLE|INDEX|VIEW)\b|TRUNCATE\s+(?:TABLE\s+)?\w+)/i;

const DB_RECEIVER_EXACT_RE =
  /^(?:prisma|knex|sequelize|pool|db|database|connection|conn|entityManager|queryRunner|qb|queryBuilder|repository|repo|manager|dataSource|sqlite|pgPool|pgClient|dbClient|sqlClient|mysql|mysqlPool|sql|em|tx|trx|ds|stmt|statement)$/i;

const DB_RECEIVER_SUFFIX_RE =
  /(?:Repo|Repository|Prisma|Db|Database|Pool|Connection|QueryBuilder|QueryRunner|DataSource|EntityManager|Manager|Sqlite|Knex|Sequelize|Sql|PgClient|DbClient|SqlClient|Mysql|Trx)$/;

const DB_TYPE_ANNOTATION_RE =
  /\b(?:DataSource|EntityManager|Repository|QueryRunner|SelectQueryBuilder|QueryBuilder|PrismaClient|PrismaService|Sequelize|Knex|Pool|PoolClient|Client|Database|Connection|MysqlConnection|SqliteDatabase|Drizzle|Model)\b/;

const NON_SQL_TYPE_ANNOTATION_RE =
  /\b(?:RegExp|CommandBus|QueryBus|EventBus|Redis|IORedis|SearchClient|ElasticsearchService|AlgoliaClient|MongoClient|Logger|LoggerService|AxiosInstance|HttpService)\b/;

const NON_SQL_RECEIVER_WORDS = new Set([
  'search',
  'elastic',
  'elasticsearch',
  'algolia',
  'meili',
  'meilisearch',
  'opensearch',
  'solr',
  'typesense',
  'firestore',
  'firebase',
  'mongo',
  'mongodb',
  'mongoose',
  'redis',
  'ioredis',
  'memcached',
  'job',
  'jobs',
  'worker',
  'queue',
  'workflow',
  'task',
  'command',
  'commands',
  'cmd',
  'bus',
  'event',
  'events',
  'log',
  'logger',
  'cache',
  'http',
  'axios',
  'fetch',
  'graph',
  'graphql',
  'gql',
  'apollo',
  'regex',
  'regexp',
  'rx',
  're',
  'pattern',
  'matcher',
  'shell',
  'process',
  'execa',
  'spawn',
  'router',
]);

const N_PLUS_ONE_EXACT_RECEIVER_RE =
  /^(?:em|db|qb|tx|trx|dao|repo|pool|prisma|knex|sequelize|axios|http|redis|mongo|model|drizzle|connection|database|manager|entitymanager|repository|collection|httpservice|apiclient|httpclient|datasource|queryrunner|sql)$/i;

const N_PLUS_ONE_SUFFIX_RECEIVER_RE =
  /(?:Repo|Repository|Prisma|Db|Database|EntityManager|Connection|Pool|Model|HttpService|ApiClient|HttpClient|Redis|Mongo|Collection|Knex|Drizzle|Dao|DataSource|QueryRunner|Sequelize|Sql)$/;

const N_PLUS_ONE_SERVICE_RECEIVER_RE = /Service$/;

const NON_DB_SERVICE_WORDS = new Set([
  'crypto',
  'hash',
  'bcrypt',
  'argon',
  'argon2',
  'jwt',
  'encrypt',
  'decrypt',
  'cipher',
  'signer',
  'log',
  'logger',
  'logging',
  'format',
  'formatter',
  'validate',
  'validator',
  'validation',
  'sanitize',
  'sanitizer',
  'parse',
  'parser',
  'serialize',
  'serializer',
  'transform',
  'transformer',
  'mapper',
  'convert',
  'converter',
  'calc',
  'calculator',
  'math',
  'date',
  'datetime',
  'time',
  'timer',
  'metric',
  'metrics',
  'telemetry',
  'i18n',
  'translate',
  'translator',
  'template',
  'render',
  'renderer',
  'widget',
  'plugin',
  'job',
  'jobs',
  'task',
  'command',
  'cmd',
  'event',
  'emitter',
  'bus',
  'file',
  'fs',
  'path',
  'storage',
  'bucket',
  'blob',
  'stream',
  'buffer',
  'zip',
  'pdf',
  'image',
  'img',
  'mailer',
  'email',
  'sms',
  'notification',
  'queue',
  'worker',
  'scheduler',
  'lock',
  'mutex',
  'semaphore',
]);

const N_PLUS_ONE_BATCH_METHODS = new Set([
  'createMany',
  'insertMany',
  'updateMany',
  'deleteMany',
  'bulkWrite',
  'upsertMany',
  'saveMany',
  'bulkCreate',
  'bulkInsert',
  'bulkUpdate',
  'bulkDelete',
  'batchWrite',
  'mget',
  'mset',
]);

const UNAMBIGUOUS_ORM_METHODS = new Set([
  'findOne',
  'findOneBy',
  'findOneOrFail',
  'findBy',
  'findMany',
  'findUnique',
  'findUniqueOrFail',
  'findFirst',
  'findFirstOrFail',
  'findById',
  'findByIdAndUpdate',
  'findByIdAndDelete',
  'findOneAndUpdate',
  'findOneAndDelete',
  'findAndCount',
  'findAndCountAll',
  'findByPk',
  'createQueryBuilder',
  '$queryRaw',
  '$executeRaw',
  '$queryRawUnsafe',
  '$executeRawUnsafe',
]);

const N_PLUS_ONE_METHODS = new Set([
  ...UNAMBIGUOUS_ORM_METHODS,
  'find',
  'findAll',
  'create',
  'save',
  'insert',
  'update',
  'upsert',
  'delete',
  'remove',
  'softDelete',
  'destroy',
  'count',
  'aggregate',
  'query',
  'execute',
  'select',
  'get',
  'post',
  'put',
  'patch',
  'fetch',
  'load',
  'getById',
  'fetchById',
]);

const CURSOR_PAGINATION_RE =
  /\b(?:cursor|nextCursor|afterCursor|endCursor|pageToken|nextPageToken|nextToken|hasMore|hasNext|nextPage|continuationToken|pageInfo)\b/i;

const EXPRESS_ROUTER_NAMES_RE =
  /^(?:app|router|fastify|apiRouter|v1Router|v2Router|express|[a-zA-Z_$][\w$]*Router)$/i;
const EXPRESS_MUTATION_METHODS = new Set(['post', 'put', 'patch', 'delete', 'all']);

const ERASED_UTILITY_TYPES = new Set([
  'Record',
  'Object',
  'any',
  'Partial',
  'Omit',
  'Pick',
  'Required',
  'Readonly',
  'NonNullable',
  'Exclude',
  'Extract',
  'Awaited',
]);

const COMMENT_STRIPPING_PRINTER = ts.createPrinter({ removeComments: true });

export function normalizeFilePath(filePath: string): string {
  return filePath.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
}

/**
 * Applies rule governance (`enabled`, `globs`, `excludeGlobs`, `severity`, `mode: 'shadow'`)
 * to emitted findings when a `ReviewRule[]` list is supplied by the pipeline or caller.
 */
export function applyFullStackRuleGovernance(
  findings: Finding[],
  rules?: ReviewRule[],
): Finding[] {
  if (!rules || rules.length === 0) return findings;
  const ruleById = new Map<string, ReviewRule>();
  for (const r of rules) {
    if (r && typeof r.id === 'string') {
      ruleById.set(r.id, r);
    }
  }

  const out: Finding[] = [];
  for (const f of findings) {
    const rule = ruleById.get(f.ruleId);
    if (!rule) {
      out.push(f);
      continue;
    }
    if (rule.enabled === false) continue;
    if (!matchesRuleGlobs(f.filePath, rule.globs ?? [], rule.excludeGlobs)) continue;
    const nextSeverity =
      f.ruleId === 'fullstack-api-contract-drift' &&
      f.severity === 'critical' &&
      rule.severity === 'high'
        ? 'critical'
        : (rule.severity ?? f.severity);
    out.push({
      ...f,
      severity: nextSeverity,
      ...(rule.mode === 'shadow' ? { shadow: true } : {}),
    });
  }
  return out;
}

/**
 * Reconstructs a 1:1 line-numbered source string for AST parsing when `file.newContent`
 * is not populated (e.g., raw unified diff parsed without disk access).
 */
export function reconstructSourceWithLineNumbers(file: ParsedFileDiff): string | null {
  if (typeof file.newContent === 'string' && file.newContent.length > 0) {
    return file.newContent;
  }
  let maxLine = 0;
  for (const hunk of file.hunks) {
    for (const line of hunk.lines) {
      if ((line.type === 'add' || line.type === 'context') && line.newLineNumber !== null) {
        if (line.newLineNumber > maxLine) maxLine = line.newLineNumber;
      }
    }
  }
  if (maxLine === 0) return null;
  const cappedMaxLine = Math.min(maxLine, 20_000);
  const lines = new Array<string>(cappedMaxLine).fill('');
  for (const hunk of file.hunks) {
    for (const line of hunk.lines) {
      if (
        (line.type === 'add' || line.type === 'context') &&
        line.newLineNumber !== null &&
        line.newLineNumber >= 1 &&
        line.newLineNumber <= cappedMaxLine
      ) {
        lines[line.newLineNumber - 1] = line.content;
      }
    }
  }
  return lines.join('\n');
}

export function getAddedLineSet(file: ParsedFileDiff, contentLineCount: number): Set<number> {
  const added = new Set<number>();
  for (const hunk of file.hunks) {
    for (const line of hunk.lines) {
      if (line.type === 'add' && line.newLineNumber !== null && line.newLineNumber > 0) {
        added.add(line.newLineNumber);
      }
    }
  }
  // Support synthetic unit-test fixtures that provide `status: 'added'` + `newContent` with empty hunks
  if (added.size === 0 && file.status === 'added' && contentLineCount > 0) {
    for (let ln = 1; ln <= contentLineCount; ln++) {
      added.add(ln);
    }
  }
  return added;
}

function rangeHasAddedLine(
  addedLines: Set<number>,
  startLine: number,
  endLine: number,
): boolean {
  for (let ln = startLine; ln <= endLine; ln++) {
    if (addedLines.has(ln)) return true;
  }
  return false;
}

function firstAddedLineInRange(
  addedLines: Set<number>,
  startLine: number,
  endLine: number,
): number {
  for (let ln = startLine; ln <= endLine; ln++) {
    if (addedLines.has(ln)) return ln;
  }
  return startLine;
}

function lineOfPos(sf: ts.SourceFile, pos: number): number {
  return sf.getLineAndCharacterOfPosition(pos).line + 1;
}

function nodeLineSpan(sf: ts.SourceFile, node: ts.Node): { start: number; end: number } {
  const start = lineOfPos(sf, node.getStart(sf));
  const endPos = Math.max(node.getStart(sf), node.getEnd() - 1);
  const end = lineOfPos(sf, endPos);
  return { start, end: Math.max(start, end) };
}

function snippetAt(contentLines: string[], line: number): string | undefined {
  return contentLines[line - 1]?.trim() || undefined;
}

function unwrapExpression(expr: ts.Expression): ts.Expression {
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
  const unwrapped = unwrapExpression(expr);
  if (ts.isIdentifier(unwrapped)) return unwrapped.text;
  if (ts.isPropertyAccessExpression(unwrapped)) return unwrapped.name.text;
  return null;
}

function getNodeDecorators(node: ts.Node): readonly ts.Decorator[] {
  if (!ts.canHaveDecorators(node)) return [];
  return ts.getDecorators(node) ?? [];
}

function getDecoratorInfo(
  decorator: ts.Decorator,
): { name: string; args: readonly ts.Expression[] } | null {
  const expr = decorator.expression;
  if (ts.isCallExpression(expr)) {
    const name = getCalleeName(expr.expression);
    return name ? { name, args: expr.arguments } : null;
  }
  const name = getCalleeName(expr);
  return name ? { name, args: [] } : null;
}

function extractFirstStringArg(args: readonly ts.Expression[]): string | undefined {
  const first = args[0];
  if (!first) return undefined;
  const unwrapped = unwrapExpression(first);
  if (ts.isStringLiteral(unwrapped) || ts.isNoSubstitutionTemplateLiteral(unwrapped)) {
    return unwrapped.text;
  }
  if (ts.isObjectLiteralExpression(unwrapped)) {
    for (const prop of unwrapped.properties) {
      if (
        ts.isPropertyAssignment(prop) &&
        ts.isIdentifier(prop.name) &&
        prop.name.text === 'path'
      ) {
        const val = unwrapExpression(prop.initializer);
        if (ts.isStringLiteral(val) || ts.isNoSubstitutionTemplateLiteral(val)) {
          return val.text;
        }
      }
    }
  }
  return undefined;
}

/**
 * Uses the TypeScript lexer to inspect ONLY the top-level directive prologue at the very start
 * of the file. Never matches `'use client'` or `'use server'` inside template literals,
 * comments, or nested functions.
 */
function detectTopLevelUseDirective(content: string): 'client' | 'server' | null {
  if (!content) return null;
  const scanner = ts.createScanner(
    ts.ScriptTarget.Latest,
    true,
    ts.LanguageVariant.Standard,
    content,
  );
  let token = scanner.scan();
  while (token === ts.SyntaxKind.StringLiteral || token === ts.SyntaxKind.SemicolonToken) {
    if (token === ts.SyntaxKind.StringLiteral) {
      const val = scanner.getTokenValue();
      if (val === 'use client') return 'client';
      if (val === 'use server') return 'server';
    }
    token = scanner.scan();
  }
  return null;
}

function printWithoutComments(node: ts.Expression, sf: ts.SourceFile): string {
  try {
    return COMMENT_STRIPPING_PRINTER.printNode(ts.EmitHint.Expression, node, sf);
  } catch {
    return stripCommentsFallback(node.getText(sf));
  }
}

function stripCommentsFallback(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:\\])\/\/.*$/gm, '$1');
}

function collectBindingNames(name: ts.BindingName, out: Set<string>): void {
  if (ts.isIdentifier(name)) {
    out.add(name.text);
  } else if (ts.isObjectBindingPattern(name)) {
    for (const el of name.elements) {
      collectBindingNames(el.name, out);
    }
  } else if (ts.isArrayBindingPattern(name)) {
    for (const el of name.elements) {
      if (ts.isBindingElement(el)) {
        collectBindingNames(el.name, out);
      }
    }
  }
}

export function classifyFileTechStack(file: ParsedFileDiff): FileTechProfile {
  const normPath = normalizeFilePath(file.path);
  const lower = normPath.toLowerCase();
  const content = reconstructSourceWithLineNumbers(file) ?? '';

  const hasAngularImport = /(?:from|require\s*\()\s*['"]@angular\//.test(content);
  const hasNestImport = /(?:from|require\s*\()\s*['"]@nestjs\//.test(content);
  const hasExpressImport = /(?:from|require\s*\()\s*['"](?:express|fastify)['"]/.test(content);
  const hasNextImport = /(?:from|require\s*\()\s*['"]next(?:\/|['"])/.test(content);
  const hasReactImport =
    /(?:from|require\s*\()\s*['"]react(?:-dom|\/|['"])/.test(content) ||
    /\bimport\s+React\b/.test(content);
  const topDirective = TS_JS_FILE_RE.test(lower) ? detectTopLevelUseDirective(content) : null;
  const hasUseDirective = topDirective !== null;

  const isJsx = JSX_FILE_RE.test(lower);
  const isNextAppConvention =
    NEXT_APP_CONVENTION_RE.test(lower) ||
    /(?:^|\/)next\.config\.(?:js|mjs|cjs|ts)$/i.test(lower);

  const hasAngularDecorator = /@(?:Component|Directive|NgModule)\s*\(/.test(content);
  const isAngularPath =
    /\.component\.(?:ts|html|scss|css|sass|less|spec\.ts)$/i.test(lower) ||
    /\.directive\.ts$/i.test(lower) ||
    (!hasNestImport &&
      !BACKEND_DIR_RE.test(lower) &&
      /\.(?:pipe|guard|interceptor)\.ts$/i.test(lower));

  const isAngular =
    !hasNestImport &&
    !isJsx &&
    (hasAngularImport || hasAngularDecorator || isAngularPath);

  const hasNestDecorator =
    /@(?:Controller|UseGuards|Get|Post|Put|Patch|Delete|All|Body|Param|Query)\s*\(/.test(content) ||
    (/@Module\s*\(/.test(content) && !/@NgModule\s*\(/.test(content));
  const isNestPath =
    /\.(?:controller|resolver|gateway)(?:\.spec)?\.ts$/i.test(lower) ||
    (/\.module\.ts$/i.test(lower) &&
      !/@NgModule\s*\(/.test(content) &&
      (hasNestImport || /@Module\s*\(/.test(content) || BACKEND_DIR_RE.test(lower))) ||
    (BACKEND_DIR_RE.test(lower) &&
      /\.(?:service|dto|guard|interceptor|pipe|filter|entity|repository)\.ts$/i.test(lower));

  const isNestJs =
    !isAngular && !isJsx && (hasNestImport || hasNestDecorator || isNestPath);

  const hasExpressRoute =
    /\b(?:app|router|fastify|[a-zA-Z_$][\w$]*Router)\.(?:get|post|put|patch|delete|all)\s*\(\s*['"`]\//.test(
      content,
    ) || /\bexpress\s*\(\s*\)|\bexpress\.Router\s*\(|\bfastify\s*\(/.test(content);
  const isExpress =
    !isAngular &&
    !isNestJs &&
    !isJsx &&
    !hasReactImport &&
    !hasNextImport &&
    (hasExpressImport || hasExpressRoute);

  const isNextJs =
    !isAngular &&
    !isNestJs &&
    !isExpress &&
    (hasNextImport || hasUseDirective || isNextAppConvention);

  const isReact =
    !isAngular &&
    !isNestJs &&
    !isExpress &&
    (isNextJs || isJsx || hasReactImport);

  let primary: DetectedTechStack | null = null;
  if (isAngular) primary = 'angular';
  else if (isNestJs) primary = 'nestjs';
  else if (isExpress) primary = 'express';
  else if (isNextJs) primary = 'nextjs';
  else if (isReact) primary = 'react';
  else if (/\.(?:ts|tsx|mts|cts)$/i.test(lower)) primary = 'typescript';

  return {
    primary,
    isAngular,
    isReact,
    isNextJs,
    isNestJs,
    isExpress,
  };
}

function extractWorkspaceRoot(filePath: string): string | null {
  const norm = normalizeFilePath(filePath);
  const wsMatch = norm.match(/^(apps|packages|libs|services)\/([^/]+)\//i);
  if (wsMatch) return `${wsMatch[1].toLowerCase()}/${wsMatch[2].toLowerCase()}`;
  const topMatch = norm.match(/^(frontend|backend|web|api|client|server|portal|mobile)\//i);
  if (topMatch) return topMatch[1].toLowerCase();
  return null;
}

function extractTopDir(filePath: string): string | null {
  const norm = normalizeFilePath(filePath);
  const slashIdx = norm.indexOf('/');
  if (slashIdx <= 0) return null;
  const first = norm.slice(0, slashIdx).toLowerCase();
  if (first === 'src' || first === 'app' || first === 'lib') return null;
  return first;
}

export function detectTechStacks(files: ParsedFileDiff[]): {
  detectedStacks: DetectedTechStack[];
  isMonorepo: boolean;
  stackFileCounts: Partial<Record<DetectedTechStack, number>>;
} {
  const stackFileCounts: Partial<Record<DetectedTechStack, number>> = {};
  const workspaceRoots = new Set<string>();
  let hasAngular = false;
  let hasReact = false;
  let hasNextJs = false;
  let hasNestJs = false;
  let hasExpress = false;

  for (const file of files) {
    if (file.status === 'deleted' || file.isNoise || file.isBinary) continue;
    const profile = classifyFileTechStack(file);
    if (profile.primary) {
      stackFileCounts[profile.primary] = (stackFileCounts[profile.primary] ?? 0) + 1;
    }
    if (profile.isAngular) hasAngular = true;
    if (profile.isNextJs) hasNextJs = true;
    if (profile.isReact && !profile.isNextJs) hasReact = true;
    if (profile.isNestJs) hasNestJs = true;
    if (profile.isExpress) hasExpress = true;

    const wsRoot = extractWorkspaceRoot(file.path);
    if (wsRoot) workspaceRoots.add(wsRoot);
  }

  const orderedStacks: DetectedTechStack[] = [
    'angular',
    'nextjs',
    'react',
    'nestjs',
    'express',
    'typescript',
  ];
  const detectedStacks = orderedStacks.filter((s) => (stackFileCounts[s] ?? 0) > 0);

  const hasFrontend = hasAngular || hasReact || hasNextJs;
  const hasBackend = hasNestJs || hasExpress;
  const hasMultiFrontend = hasAngular && (hasReact || hasNextJs);

  const isMonorepo =
    (hasFrontend && hasBackend) ||
    hasMultiFrontend ||
    (workspaceRoots.size >= 2 && (hasFrontend || hasBackend));

  return {
    detectedStacks,
    isMonorepo,
    stackFileCounts,
  };
}

// ============================================================================
// Project-Level Stack-Aware Gating & NestJS Context Detection
// ============================================================================

type StackFlagKey = 'react' | 'nextjs' | 'nestjs' | 'express' | 'sqlOrOrm' | 'angular';

interface RepoStackContext {
  hasPackageJsonManifest: boolean;
  workspacesByStack: Record<StackFlagKey, Set<string>>;
  packageNameToWorkspace: Map<string, string>;
  workspaceDependencies: Map<string, Set<string>>;
  nextWorkspaces: Set<string>;
}

const SQL_ORM_PACKAGE_NAMES = new Set([
  'typeorm',
  '@nestjs/typeorm',
  'prisma',
  '@prisma/client',
  'sequelize',
  '@nestjs/sequelize',
  'knex',
  'pg',
  'postgres',
  'mysql',
  'mysql2',
  'sqlite3',
  'better-sqlite3',
  'drizzle-orm',
  'mongoose',
  '@nestjs/mongoose',
  'kysely',
  'mikro-orm',
  '@mikro-orm/core',
  'objection',
  'slonik',
  'tedious',
  'mssql',
  'oracledb',
]);

const EXPRESS_LIKE_PACKAGE_NAMES = new Set([
  'express',
  'fastify',
  'koa',
  'hono',
  '@hapi/hapi',
]);

function ingestPackageJsonObject(
  parsed: {
    name?: unknown;
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
    peerDependencies?: Record<string, string>;
    optionalDependencies?: Record<string, string>;
  },
  workspaceKey: string,
  ctx: RepoStackContext,
): void {
  ctx.hasPackageJsonManifest = true;
  if (typeof parsed.name === 'string' && parsed.name.trim()) {
    ctx.packageNameToWorkspace.set(parsed.name.trim(), workspaceKey);
  }
  const depNames = new Set<string>([
    ...Object.keys(parsed.dependencies ?? {}),
    ...Object.keys(parsed.devDependencies ?? {}),
    ...Object.keys(parsed.peerDependencies ?? {}),
    ...Object.keys(parsed.optionalDependencies ?? {}),
  ]);
  if (depNames.size > 0) {
    let wsDeps = ctx.workspaceDependencies.get(workspaceKey);
    if (!wsDeps) {
      wsDeps = new Set<string>();
      ctx.workspaceDependencies.set(workspaceKey, wsDeps);
    }
    for (const dep of depNames) {
      wsDeps.add(dep);
    }
  }

  for (const dep of depNames) {
    if (dep === 'next') {
      ctx.workspacesByStack.nextjs.add(workspaceKey);
      ctx.workspacesByStack.react.add(workspaceKey);
      ctx.nextWorkspaces.add(workspaceKey);
    } else if (dep === 'react' || dep === 'react-dom') {
      ctx.workspacesByStack.react.add(workspaceKey);
    } else if (dep.startsWith('@nestjs/')) {
      ctx.workspacesByStack.nestjs.add(workspaceKey);
    } else if (EXPRESS_LIKE_PACKAGE_NAMES.has(dep)) {
      ctx.workspacesByStack.express.add(workspaceKey);
    } else if (dep.startsWith('@angular/')) {
      ctx.workspacesByStack.angular.add(workspaceKey);
    }
    if (SQL_ORM_PACKAGE_NAMES.has(dep) || dep.startsWith('@mikro-orm/')) {
      ctx.workspacesByStack.sqlOrOrm.add(workspaceKey);
    }
  }
}

function ingestPackageJsonFile(pkgPath: string, workspaceKey: string, ctx: RepoStackContext): void {
  try {
    if (!fs.existsSync(pkgPath)) return;
    const raw = fs.readFileSync(pkgPath, 'utf8');
    const parsed = JSON.parse(raw) as {
      name?: unknown;
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
      peerDependencies?: Record<string, string>;
      optionalDependencies?: Record<string, string>;
    };
    ingestPackageJsonObject(parsed, workspaceKey, ctx);
  } catch {
    // ignore invalid package.json
  }
}

function dirHasNextConfig(dirPath: string): boolean {
  for (const name of ['next.config.js', 'next.config.mjs', 'next.config.cjs', 'next.config.ts']) {
    if (fs.existsSync(path.join(dirPath, name))) return true;
  }
  return false;
}

/**
 * Inspects `package.json` manifests (root + monorepo `apps/*`, `packages/*`, `libs/*`, `services/*`,
 * and custom top-level workspace directories) alongside PR diff files so stack-specific rules
 * (NestJS, TypeORM/Prisma/SQL, React, Next.js, Express/Fastify) ONLY fire on stacks actually present.
 */
function detectRepoStackContext(
  files: ParsedFileDiff[],
  profilesByPath: Map<string, FileTechProfile>,
  repoPath?: string,
): RepoStackContext {
  const ctx: RepoStackContext = {
    hasPackageJsonManifest: false,
    workspacesByStack: {
      react: new Set(),
      nextjs: new Set(),
      nestjs: new Set(),
      express: new Set(),
      sqlOrOrm: new Set(),
      angular: new Set(),
    },
    packageNameToWorkspace: new Map(),
    workspaceDependencies: new Map(),
    nextWorkspaces: new Set(),
  };

  for (const file of files) {
    if (file.status === 'deleted' || file.isNoise || file.isBinary) continue;
    const normPath = normalizeFilePath(file.path);
    const lower = normPath.toLowerCase();
    const ws = extractWorkspaceRoot(normPath) ?? extractTopDir(normPath) ?? '*';

    if (lower === 'package.json' || lower.endsWith('/package.json')) {
      const content = reconstructSourceWithLineNumbers(file) ?? '';
      const pkgWs = lower === 'package.json' ? '*' : ws;
      try {
        const parsed = JSON.parse(content) as {
          name?: unknown;
          dependencies?: Record<string, string>;
          devDependencies?: Record<string, string>;
          peerDependencies?: Record<string, string>;
          optionalDependencies?: Record<string, string>;
        };
        ingestPackageJsonObject(parsed, pkgWs, ctx);
      } catch {
        if (/"next"\s*:/.test(content)) {
          ctx.workspacesByStack.nextjs.add(pkgWs);
          ctx.workspacesByStack.react.add(pkgWs);
          ctx.nextWorkspaces.add(pkgWs);
        }
      }
      continue;
    }

    const profile = profilesByPath.get(normPath);
    if (profile?.isNextJs) {
      ctx.nextWorkspaces.add(ws);
      ctx.workspacesByStack.nextjs.add(ws);
    }
  }

  if (repoPath && fs.existsSync(repoPath)) {
    ingestPackageJsonFile(path.join(repoPath, 'package.json'), '*', ctx);
    if (dirHasNextConfig(repoPath)) {
      ctx.nextWorkspaces.add('*');
      ctx.workspacesByStack.nextjs.add('*');
      ctx.workspacesByStack.react.add('*');
    }

    for (const parentDir of ['apps', 'packages', 'libs', 'services']) {
      const absParent = path.join(repoPath, parentDir);
      if (!fs.existsSync(absParent)) continue;
      try {
        for (const entry of fs.readdirSync(absParent, { withFileTypes: true })) {
          if (!entry.isDirectory() || SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) {
            continue;
          }
          const wsAbs = path.join(absParent, entry.name);
          const wsKey = `${parentDir}/${entry.name.toLowerCase()}`;
          ingestPackageJsonFile(path.join(wsAbs, 'package.json'), wsKey, ctx);
          if (dirHasNextConfig(wsAbs)) {
            ctx.nextWorkspaces.add(wsKey);
            ctx.workspacesByStack.nextjs.add(wsKey);
            ctx.workspacesByStack.react.add(wsKey);
          }
        }
      } catch {
        // ignore unreadable dir
      }
    }

    // Also inspect direct top-level workspace directories (e.g. `my-api/`, `my-web/`, `backend/`, `frontend/`)
    try {
      for (const entry of fs.readdirSync(repoPath, { withFileTypes: true })) {
        if (
          !entry.isDirectory() ||
          SKIP_DIRS.has(entry.name) ||
          entry.name.startsWith('.') ||
          entry.name === 'apps' ||
          entry.name === 'packages' ||
          entry.name === 'libs' ||
          entry.name === 'services' ||
          entry.name === 'src'
        ) {
          continue;
        }
        const wsAbs = path.join(repoPath, entry.name);
        const wsKey = entry.name.toLowerCase();
        ingestPackageJsonFile(path.join(wsAbs, 'package.json'), wsKey, ctx);
        if (dirHasNextConfig(wsAbs)) {
          ctx.nextWorkspaces.add(wsKey);
          ctx.workspacesByStack.nextjs.add(wsKey);
          ctx.workspacesByStack.react.add(wsKey);
        }
      }
    } catch {
      // ignore unreadable root dir
    }
  }

  return ctx;
}

function isStackDeclaredForFile(
  normPath: string,
  stack: StackFlagKey,
  ctx: RepoStackContext,
): boolean {
  const set = ctx.workspacesByStack[stack];
  if (set.size === 0) return false;
  if (set.has('*')) return true;
  const ws = extractWorkspaceRoot(normPath);
  if (ws && set.has(ws)) return true;
  const topDir = extractTopDir(normPath);
  if (topDir && set.has(topDir)) return true;
  return false;
}

function isNextJsActiveForFile(normPath: string, ctx: RepoStackContext): boolean {
  if (ctx.nextWorkspaces.size === 0) return false;
  if (ctx.nextWorkspaces.has('*')) return true;
  const ws = extractWorkspaceRoot(normPath);
  if (ws && ctx.nextWorkspaces.has(ws)) return true;
  const topDir = extractTopDir(normPath);
  if (topDir && ctx.nextWorkspaces.has(topDir)) return true;
  return false;
}

function isAuthGuardArgText(argText: string): boolean {
  const trimmed = argText.trim();
  if (!trimmed) return false;
  if (NON_AUTH_GUARD_RE.test(trimmed) && !AUTH_GUARD_HINT_RE.test(trimmed)) {
    return false;
  }
  return AUTH_GUARD_HINT_RE.test(trimmed);
}

function isAuthUseGuardsCall(args: readonly ts.Expression[], sf: ts.SourceFile): boolean {
  if (args.length === 0) return false;
  return args.some((arg) => isAuthGuardArgText(arg.getText(sf)));
}

function collectRootIdentifiersFromExpr(expr: ts.Expression, out: Set<string>): void {
  const u = unwrapExpression(expr);
  if (ts.isIdentifier(u)) {
    out.add(u.text);
  } else if (ts.isCallExpression(u)) {
    collectRootIdentifiersFromExpr(u.expression, out);
  } else if (ts.isPropertyAccessExpression(u)) {
    collectRootIdentifiersFromExpr(u.expression, out);
  } else if (ts.isArrayLiteralExpression(u)) {
    for (const el of u.elements) {
      if (ts.isSpreadElement(el)) {
        collectRootIdentifiersFromExpr(el.expression, out);
      } else {
        collectRootIdentifiersFromExpr(el, out);
      }
    }
  }
}

interface NestSecurityScanAccumulator {
  globalAuthGuardWorkspaces: Set<string>;
  authGuardModuleNames: Map<string, string>;
  workspaceImportedSymbols: Map<string, Set<string>>;
  workspaceImportSpecifiers: Map<string, Set<string>>;
  customAuthDecorators: Set<string>;
}

function addToWorkspaceSet(map: Map<string, Set<string>>, ws: string, value: string): void {
  let set = map.get(ws);
  if (!set) {
    set = new Set<string>();
    map.set(ws, set);
  }
  set.add(value);
}

function scanSourceForGlobalAuthGuardAndDecorators(
  sf: ts.SourceFile,
  normPath: string,
  acc: NestSecurityScanAccumulator,
): void {
  const ws = extractWorkspaceRoot(normPath) ?? extractTopDir(normPath) ?? '*';

  // Track module-level imports so sibling-package APP_GUARD modules (e.g. `packages/auth-core`)
  // imported by `apps/api/src/app.module.ts` are accurately propagated to `apps/api`.
  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
      const spec = stmt.moduleSpecifier.text;
      addToWorkspaceSet(acc.workspaceImportSpecifiers, ws, spec);
      const clause = stmt.importClause;
      if (clause?.name) {
        addToWorkspaceSet(acc.workspaceImportedSymbols, ws, clause.name.text);
      }
      if (clause?.namedBindings) {
        if (ts.isNamedImports(clause.namedBindings)) {
          for (const el of clause.namedBindings.elements) {
            addToWorkspaceSet(acc.workspaceImportedSymbols, ws, el.name.text);
            if (el.propertyName) {
              addToWorkspaceSet(acc.workspaceImportedSymbols, ws, el.propertyName.text);
            }
          }
        } else if (ts.isNamespaceImport(clause.namedBindings)) {
          addToWorkspaceSet(acc.workspaceImportedSymbols, ws, clause.namedBindings.name.text);
        }
      }
    }
  }

  const isAuthAppGuardObject = (obj: ts.ObjectLiteralExpression): boolean => {
    let isAppGuardProvider = false;
    let providerImplText = '';
    for (const prop of obj.properties) {
      if (!ts.isPropertyAssignment(prop)) continue;
      const propName = ts.isIdentifier(prop.name)
        ? prop.name.text
        : ts.isStringLiteral(prop.name)
          ? prop.name.text
          : '';
      if (propName === 'provide') {
        const valText = prop.initializer.getText(sf).trim();
        if (valText === 'APP_GUARD' || valText.endsWith('.APP_GUARD')) {
          isAppGuardProvider = true;
        }
      } else if (
        propName === 'useClass' ||
        propName === 'useExisting' ||
        propName === 'useValue' ||
        propName === 'useFactory'
      ) {
        providerImplText = prop.initializer.getText(sf).trim();
      }
    }
    return isAppGuardProvider && Boolean(providerImplText) && isAuthGuardArgText(providerImplText);
  };

  const visit = (node: ts.Node): void => {
    // 0. Track `@Module({ imports: [...], providers: [...] })` class declarations
    if (ts.isClassDeclaration(node)) {
      const className = node.name?.text;
      const decs = getNodeDecorators(node)
        .map(getDecoratorInfo)
        .filter((d): d is NonNullable<typeof d> => d !== null);
      const moduleDec = decs.find((d) => d.name === 'Module');
      if (moduleDec && moduleDec.args.length > 0) {
        const arg0 = unwrapExpression(moduleDec.args[0]);
        if (ts.isObjectLiteralExpression(arg0)) {
          let moduleRegistersAuthAppGuard = false;
          for (const prop of arg0.properties) {
            if (!ts.isPropertyAssignment(prop) || !ts.isIdentifier(prop.name)) continue;
            if (prop.name.text === 'imports') {
              const importedIds = new Set<string>();
              collectRootIdentifiersFromExpr(prop.initializer, importedIds);
              for (const id of importedIds) {
                addToWorkspaceSet(acc.workspaceImportedSymbols, ws, id);
              }
            } else if (prop.name.text === 'providers') {
              const scanProviders = (n: ts.Node): void => {
                if (ts.isObjectLiteralExpression(n) && isAuthAppGuardObject(n)) {
                  moduleRegistersAuthAppGuard = true;
                }
                ts.forEachChild(n, scanProviders);
              };
              scanProviders(prop.initializer);
            }
          }
          if (moduleRegistersAuthAppGuard) {
            acc.globalAuthGuardWorkspaces.add(ws);
            if (className) {
              acc.authGuardModuleNames.set(className, ws);
            }
          }
        }
      }
    }

    // 1. Detect `{ provide: APP_GUARD, useClass: JwtAuthGuard }` (also handles dynamic modules / factories)
    if (ts.isObjectLiteralExpression(node) && isAuthAppGuardObject(node)) {
      acc.globalAuthGuardWorkspaces.add(ws);
      // If inside a class (e.g. `static forRoot()`), associate with that class name
      let cur: ts.Node | undefined = node.parent;
      while (cur) {
        if (ts.isClassDeclaration(cur) && cur.name) {
          acc.authGuardModuleNames.set(cur.name.text, ws);
          break;
        }
        cur = cur.parent;
      }
    }

    // 2. Detect `app.useGlobalGuards(new JwtAuthGuard())`
    if (ts.isCallExpression(node)) {
      const calleeName = getCalleeName(node.expression);
      if (calleeName === 'useGlobalGuards' && isAuthUseGuardsCall(node.arguments, sf)) {
        acc.globalAuthGuardWorkspaces.add(ws);
      }
    }

    // 3. Detect custom composed auth decorators using `applyDecorators(UseGuards(...))`
    const checkDecoratorBody = (name: string, bodyNode: ts.Node): void => {
      let hasAuthComposition = false;
      const scanBody = (n: ts.Node): void => {
        if (hasAuthComposition) return;
        if (ts.isCallExpression(n)) {
          const fnName = getCalleeName(n.expression);
          if (fnName === 'UseGuards' && isAuthUseGuardsCall(n.arguments, sf)) {
            hasAuthComposition = true;
            return;
          }
          if (fnName && (NEST_AUTH_DECORATORS.has(fnName) || NEST_PUBLIC_DECORATORS.has(fnName))) {
            hasAuthComposition = true;
            return;
          }
        }
        ts.forEachChild(n, scanBody);
      };
      scanBody(bodyNode);
      if (hasAuthComposition) {
        acc.customAuthDecorators.add(name);
      }
    };

    if (ts.isFunctionDeclaration(node) && node.name && node.body) {
      if (node.body.getText(sf).includes('applyDecorators')) {
        checkDecoratorBody(node.name.text, node.body);
      }
    } else if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
    ) {
      if (node.initializer.body.getText(sf).includes('applyDecorators')) {
        checkDecoratorBody(node.name.text, node.initializer.body);
      }
    }

    ts.forEachChild(node, visit);
  };

  visit(sf);
}

function resolveExistingTsFileOnDisk(baseAbsNoExt: string): string | null {
  const candidates = [
    baseAbsNoExt,
    `${baseAbsNoExt}.ts`,
    `${baseAbsNoExt}.mts`,
    `${baseAbsNoExt}.cts`,
    `${baseAbsNoExt}.js`,
    `${baseAbsNoExt}.mjs`,
    `${baseAbsNoExt}.cjs`,
    path.join(baseAbsNoExt, 'index.ts'),
    path.join(baseAbsNoExt, 'index.js'),
  ];
  for (const cand of candidates) {
    try {
      if (fs.existsSync(cand) && fs.statSync(cand).isFile()) {
        return cand;
      }
    } catch {
      // ignore
    }
  }
  return null;
}

function collectNestJsGlobalSecurityContext(
  files: ParsedFileDiff[],
  stackCtx: RepoStackContext,
  repoPath?: string,
): { globalAuthGuardWorkspaces: Set<string>; customAuthDecorators: Set<string> } {
  const acc: NestSecurityScanAccumulator = {
    globalAuthGuardWorkspaces: new Set<string>(),
    authGuardModuleNames: new Map<string, string>(),
    workspaceImportedSymbols: new Map<string, Set<string>>(),
    workspaceImportSpecifiers: new Map<string, Set<string>>(),
    customAuthDecorators: new Set<string>(),
  };
  const scannedPaths = new Set<string>();
  const controllerRelativeImportsToInspect: Array<{ fromFile: string; specifier: string }> = [];

  for (const file of files) {
    const normPath = normalizeFilePath(file.path);
    // Always mark PR paths (including deleted / renamed-from paths!) as scanned so disk walker
    // NEVER reads a stale `APP_GUARD` module that this PR just deleted!
    scannedPaths.add(normPath);
    if (file.oldPath) {
      scannedPaths.add(normalizeFilePath(file.oldPath));
    }

    if (file.status === 'deleted' || file.isNoise || file.isBinary) continue;
    if (!TS_JS_FILE_RE.test(normPath) || TEST_FILE_RE.test(normPath)) continue;
    const content = reconstructSourceWithLineNumbers(file);
    if (!content) continue;
    if (
      content.includes('APP_GUARD') ||
      content.includes('useGlobalGuards') ||
      content.includes('applyDecorators') ||
      content.includes('@Module')
    ) {
      const sf = ts.createSourceFile(normPath, content, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
      scanSourceForGlobalAuthGuardAndDecorators(sf, normPath, acc);
    }
    if (repoPath && content.includes('@Controller')) {
      const importRe = /from\s+['"](\.[^'"]+)['"]/g;
      let m: RegExpExecArray | null;
      while ((m = importRe.exec(content)) !== null) {
        controllerRelativeImportsToInspect.push({ fromFile: normPath, specifier: m[1] });
      }
    }
  }

  if (repoPath && fs.existsSync(repoPath)) {
    const scanDiskFile = (abs: string): void => {
      const rel = normalizeFilePath(path.relative(repoPath, abs));
      if (scannedPaths.has(rel) || TEST_FILE_RE.test(rel)) return;
      scannedPaths.add(rel);
      try {
        const stat = fs.statSync(abs);
        if (stat.size > 1024 * 1024) return;
        const text = fs.readFileSync(abs, 'utf8');
        if (
          text.includes('APP_GUARD') ||
          text.includes('useGlobalGuards') ||
          text.includes('applyDecorators') ||
          text.includes('@Module')
        ) {
          const sf = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
          scanSourceForGlobalAuthGuardAndDecorators(sf, rel, acc);
        }
      } catch {
        // ignore unreadable files
      }
    };

    // 1. Follow relative imports from PR controller files so custom composed auth decorators
    //    (e.g. `apps/api/src/iam/session.ts`) are found regardless of filename.
    for (const imp of controllerRelativeImportsToInspect) {
      const fromDir = path.dirname(path.join(repoPath, imp.fromFile));
      const cleanSpec = imp.specifier.replace(/\.(?:[cm]?js)$/i, '');
      const resolved = resolveExistingTsFileOnDisk(path.resolve(fromDir, cleanSpec));
      if (resolved) {
        scanDiskFile(resolved);
      }
    }

    // 2. Walk repo for modules, main entrypoints, guards, and custom auth decorators
    let scanned = 0;
    const MAX_SCAN = 250;
    const TARGET_FILE_RE =
      /(?:module|main|app|bootstrap|decorator|decorators|auth|guard|guards|iam|security|session|rbac|acl|policy|protect)\.[cm]?[jt]s$/i;

    const walk = (dir: string, depth: number): void => {
      if (depth > 7 || scanned >= MAX_SCAN) return;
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
        } else if (entry.isFile() && TARGET_FILE_RE.test(entry.name) && !TEST_FILE_RE.test(entry.name)) {
          const abs = path.join(dir, entry.name);
          const rel = normalizeFilePath(path.relative(repoPath, abs));
          if (scannedPaths.has(rel)) continue;
          scanned++;
          scanDiskFile(abs);
        }
      }
    };
    walk(repoPath, 0);
  }

  // Propagate `APP_GUARD` from monorepo sibling/shared packages (e.g. `packages/auth-core`)
  // into app workspaces (e.g. `apps/api`) that import that module or package.
  if (acc.globalAuthGuardWorkspaces.size > 0) {
    const guardPackageNames = new Set<string>();
    const guardDirNames = new Set<string>();
    for (const [pkgName, wsKey] of stackCtx.packageNameToWorkspace.entries()) {
      if (acc.globalAuthGuardWorkspaces.has(wsKey)) {
        guardPackageNames.add(pkgName);
      }
    }
    for (const wsKey of acc.globalAuthGuardWorkspaces) {
      if (wsKey !== '*') {
        const lastSeg = wsKey.split('/').pop();
        if (lastSeg) guardDirNames.add(lastSeg);
      }
    }

    const allCandidateWorkspaces = new Set<string>([
      ...acc.workspaceImportedSymbols.keys(),
      ...acc.workspaceImportSpecifiers.keys(),
      ...stackCtx.workspaceDependencies.keys(),
    ]);

    for (const targetWs of allCandidateWorkspaces) {
      if (acc.globalAuthGuardWorkspaces.has(targetWs)) continue;

      const importedSyms = acc.workspaceImportedSymbols.get(targetWs);
      let linked = false;
      if (importedSyms) {
        for (const modName of acc.authGuardModuleNames.keys()) {
          if (importedSyms.has(modName)) {
            linked = true;
            break;
          }
        }
      }

      if (!linked) {
        const specs = acc.workspaceImportSpecifiers.get(targetWs);
        if (specs) {
          for (const spec of specs) {
            for (const pkgName of guardPackageNames) {
              if (spec === pkgName || spec.startsWith(`${pkgName}/`)) {
                linked = true;
                break;
              }
            }
            if (linked) break;
            for (const dirName of guardDirNames) {
              const escaped = dirName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
              if (new RegExp(`(?:^|/|@[^/]+/)${escaped}(?:/|$)`).test(spec)) {
                linked = true;
                break;
              }
            }
            if (linked) break;
          }
        }
      }

      if (linked) {
        acc.globalAuthGuardWorkspaces.add(targetWs);
      }
    }
  }

  return {
    globalAuthGuardWorkspaces: acc.globalAuthGuardWorkspaces,
    customAuthDecorators: acc.customAuthDecorators,
  };
}

function hasGlobalAuthGuardForFile(
  normPath: string,
  globalAuthGuardWorkspaces: Set<string>,
): boolean {
  if (globalAuthGuardWorkspaces.size === 0) return false;
  if (globalAuthGuardWorkspaces.has('*')) return true;
  const ws = extractWorkspaceRoot(normPath);
  if (ws && globalAuthGuardWorkspaces.has(ws)) return true;
  const topDir = extractTopDir(normPath);
  if (topDir && globalAuthGuardWorkspaces.has(topDir)) return true;
  return false;
}

// ============================================================================
// React / Next.js AST Checks
// ============================================================================

function hasUseClientDirective(sf: ts.SourceFile): boolean {
  for (const stmt of sf.statements) {
    if (ts.isExpressionStatement(stmt) && ts.isStringLiteral(stmt.expression)) {
      if (stmt.expression.text === 'use client') return true;
      continue;
    }
    break;
  }
  return false;
}

function hasUseServerDirective(sf: ts.SourceFile): boolean {
  for (const stmt of sf.statements) {
    if (ts.isExpressionStatement(stmt) && ts.isStringLiteral(stmt.expression)) {
      if (stmt.expression.text === 'use server') return true;
      continue;
    }
    break;
  }
  return false;
}

function isServerOnlySpecifier(specifier: string): boolean {
  const cleaned = specifier.trim();
  if (SERVER_ONLY_MODULE_EXACT.has(cleaned)) return true;
  if (
    /^node:(?:fs|path|child_process|crypto|net|tls|dns|os|http|https|worker_threads)(?:\/|$)/.test(
      cleaned,
    )
  ) {
    return true;
  }
  // Only treat explicit `prisma` or `.server` files as server-only;
  // do NOT block client-side Dexie/IndexedDB wrappers like `../lib/db`.
  if (/(?:^|\/)prisma(?:\.server)?$/i.test(cleaned)) return true;
  if (/\.server(?:\.[cm]?[jt]sx?)?$/i.test(cleaned)) return true;
  return false;
}

function hasOnceTrueOption(call: ts.CallExpression): boolean {
  const optArg = call.arguments[2];
  if (!optArg) return false;
  const u = unwrapExpression(optArg);
  if (!ts.isObjectLiteralExpression(u)) return false;
  for (const prop of u.properties) {
    if (
      ts.isPropertyAssignment(prop) &&
      ts.isIdentifier(prop.name) &&
      prop.name.text === 'once' &&
      unwrapExpression(prop.initializer).kind === ts.SyntaxKind.TrueKeyword
    ) {
      return true;
    }
  }
  return false;
}

function isInsidePromiseSleepExecutor(node: ts.CallExpression): boolean {
  let cur: ts.Node | undefined = node.parent;
  while (cur) {
    if (ts.isArrowFunction(cur) || ts.isFunctionExpression(cur)) {
      const parent = cur.parent;
      if (
        parent &&
        ts.isNewExpression(parent) &&
        getCalleeName(parent.expression) === 'Promise'
      ) {
        return true;
      }
      return false;
    }
    cur = cur.parent;
  }
  return false;
}

function isValidCleanupReturnExpr(
  expr: ts.Expression,
  subscriptionVarNames: Set<string>,
): boolean {
  const retExpr = unwrapExpression(expr);
  if (ts.isArrowFunction(retExpr) || ts.isFunctionExpression(retExpr)) {
    return true;
  }
  if (ts.isIdentifier(retExpr)) {
    // `undefined` is parsed as Identifier in TS AST — NEVER treat `return undefined;` as cleanup!
    if (retExpr.text === 'undefined') return false;
    // Returning an RxJS Subscription object (not a function) is NOT a valid React cleanup fn
    if (subscriptionVarNames.has(retExpr.text)) return false;
    return true;
  }
  if (ts.isPropertyAccessExpression(retExpr)) {
    return true;
  }
  if (ts.isCallExpression(retExpr)) {
    return true;
  }
  if (ts.isConditionalExpression(retExpr)) {
    return (
      isValidCleanupReturnExpr(retExpr.whenTrue, subscriptionVarNames) ||
      isValidCleanupReturnExpr(retExpr.whenFalse, subscriptionVarNames)
    );
  }
  if (
    ts.isBinaryExpression(retExpr) &&
    (retExpr.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
      retExpr.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
      retExpr.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)
  ) {
    return (
      isValidCleanupReturnExpr(retExpr.left, subscriptionVarNames) ||
      isValidCleanupReturnExpr(retExpr.right, subscriptionVarNames)
    );
  }
  return false;
}

function inspectUseEffectBody(
  callback: ts.ArrowFunction | ts.FunctionExpression,
  sf: ts.SourceFile,
): { resourceName: string; resourceLine: number } | null {
  let resourceName: string | null = null;
  let resourceLine = lineOfPos(sf, callback.getStart(sf));
  let hasCleanupReturn = false;

  const isDirectFunctionBoundary = (node: ts.Node): boolean =>
    node !== callback &&
    (ts.isFunctionLike(node) || ts.isClassDeclaration(node) || ts.isClassExpression(node));

  // Concise expression body: `useEffect(() => ..., [])`
  if (!ts.isBlock(callback.body)) {
    const expr = unwrapExpression(callback.body);
    if (ts.isArrowFunction(expr) || ts.isFunctionExpression(expr)) {
      return null;
    }
    // Concise `useEffect(() => store.subscribe(...), [])` returns the unsubscribe disposer directly!
    if (
      ts.isCallExpression(expr) &&
      ts.isPropertyAccessExpression(unwrapExpression(expr.expression)) &&
      (unwrapExpression(expr.expression) as ts.PropertyAccessExpression).name.text === 'subscribe'
    ) {
      return null;
    }
    if (ts.isCallExpression(expr)) {
      const callee = unwrapExpression(expr.expression);
      const name = getCalleeName(callee);
      if (name === 'addEventListener') {
        if (hasOnceTrueOption(expr)) return null;
        return { resourceName: 'addEventListener', resourceLine };
      }
      if (name === 'setInterval') return { resourceName: 'setInterval', resourceLine };
      if (name === 'setTimeout') return { resourceName: 'setTimeout', resourceLine };
      if (name === 'requestAnimationFrame') {
        return { resourceName: 'requestAnimationFrame', resourceLine };
      }
    }
    if (ts.isNewExpression(expr)) {
      const ctorName = getCalleeName(expr.expression);
      if (
        ctorName === 'WebSocket' ||
        ctorName === 'EventSource' ||
        ctorName === 'ResizeObserver' ||
        ctorName === 'IntersectionObserver' ||
        ctorName === 'MutationObserver'
      ) {
        return { resourceName: `new ${ctorName}()`, resourceLine };
      }
    }
    return null;
  }

  // Track variables explicitly typed as RxJS `Subscription` (returning them is NOT a cleanup fn)
  const subscriptionVarNames = new Set<string>();
  const collectSubVars = (n: ts.Node): void => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name)) {
      const typeText = n.type?.getText(sf) ?? '';
      if (/\bSubscription\b/.test(typeText)) {
        subscriptionVarNames.add(n.name.text);
      }
    }
    ts.forEachChild(n, collectSubVars);
  };
  ts.forEachChild(callback.body, collectSubVars);

  const recordResource = (name: string, node: ts.Node): void => {
    if (!resourceName) {
      resourceName = name;
      resourceLine = lineOfPos(sf, node.getStart(sf));
    }
  };

  // Scan statements & expressions for cleanup returns (direct to callback) and resource setups
  const visit = (node: ts.Node, insideNestedFn: boolean): void => {
    if (!insideNestedFn && ts.isReturnStatement(node) && node.expression) {
      if (isValidCleanupReturnExpr(node.expression, subscriptionVarNames)) {
        hasCleanupReturn = true;
      }
    }

    if (ts.isCallExpression(node)) {
      const callee = unwrapExpression(node.expression);
      if (ts.isIdentifier(callee)) {
        if (callee.text === 'setInterval') {
          recordResource('setInterval', node);
        } else if (callee.text === 'setTimeout') {
          if (!isInsidePromiseSleepExecutor(node)) {
            recordResource('setTimeout', node);
          }
        } else if (callee.text === 'requestAnimationFrame') {
          recordResource('requestAnimationFrame', node);
        }
      } else if (ts.isPropertyAccessExpression(callee)) {
        const method = callee.name.text;
        if (method === 'addEventListener') {
          if (!hasOnceTrueOption(node)) {
            recordResource('addEventListener', node);
          }
        } else if (method === 'setInterval') {
          recordResource('setInterval', node);
        } else if (method === 'setTimeout') {
          if (!isInsidePromiseSleepExecutor(node)) {
            recordResource('setTimeout', node);
          }
        } else if (method === 'requestAnimationFrame') {
          recordResource('requestAnimationFrame', node);
        } else if (method === 'subscribe') {
          recordResource('.subscribe()', node);
        }
      }
    } else if (ts.isNewExpression(node)) {
      const ctorName = getCalleeName(node.expression);
      if (
        ctorName === 'WebSocket' ||
        ctorName === 'EventSource' ||
        ctorName === 'ResizeObserver' ||
        ctorName === 'IntersectionObserver' ||
        ctorName === 'MutationObserver'
      ) {
        recordResource(`new ${ctorName}()`, node);
      }
    }

    const nextInsideNested = insideNestedFn || isDirectFunctionBoundary(node);
    ts.forEachChild(node, (child) => visit(child, nextInsideNested));
  };

  ts.forEachChild(callback.body, (child) => visit(child, false));

  if (resourceName && !hasCleanupReturn) {
    return { resourceName, resourceLine };
  }
  return null;
}

const TRUSTED_SANITIZER_PACKAGES = new Set([
  'dompurify',
  'isomorphic-dompurify',
  'sanitize-html',
  'xss',
  'insane',
  'bleach',
]);

const TRUSTED_JSON_ESCAPE_PACKAGES = new Set([
  'serialize-javascript',
  'htmlescape',
  'jsesc',
]);

const SANITIZER_RECEIVER_RE = /^(?:DOMPurify|domPurify|purify|isomorphicDompurify|sanitizer)$/i;
const EXPLICIT_SANITIZE_HTML_FN_RE =
  /^(?:sanitizeHtml|sanitizeHTML|sanitizeMarkup|sanitizeRichText|purifyHtml|purifyHTML|domPurifySanitize|xss)$/i;

interface FileImportBinding {
  moduleSpecifier: string;
  importedName: string;
}

function collectFileImports(sf: ts.SourceFile): Map<string, FileImportBinding> {
  const imports = new Map<string, FileImportBinding>();
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    const spec = stmt.moduleSpecifier.text;
    const clause = stmt.importClause;
    if (!clause) continue;
    if (clause.name) {
      imports.set(clause.name.text, { moduleSpecifier: spec, importedName: 'default' });
    }
    if (clause.namedBindings) {
      if (ts.isNamespaceImport(clause.namedBindings)) {
        imports.set(clause.namedBindings.name.text, { moduleSpecifier: spec, importedName: '*' });
      } else if (ts.isNamedImports(clause.namedBindings)) {
        for (const el of clause.namedBindings.elements) {
          imports.set(el.name.text, {
            moduleSpecifier: spec,
            importedName: el.propertyName ? el.propertyName.text : el.name.text,
          });
        }
      }
    }
  }
  return imports;
}

function findLocalVarInitializer(
  identName: string,
  fromNode: ts.Node,
  sf: ts.SourceFile,
): ts.Expression | null {
  let cur: ts.Node | undefined = fromNode.parent;
  while (cur) {
    if (ts.isBlock(cur) || ts.isSourceFile(cur) || ts.isCaseClause(cur) || ts.isDefaultClause(cur)) {
      for (const stmt of cur.statements) {
        if (stmt.getStart(sf) >= fromNode.getStart(sf)) continue;
        if (ts.isVariableStatement(stmt)) {
          for (const decl of stmt.declarationList.declarations) {
            if (ts.isIdentifier(decl.name) && decl.name.text === identName && decl.initializer) {
              return unwrapExpression(decl.initializer);
            }
          }
        }
      }
    }
    cur = cur.parent;
  }
  return null;
}

function findLocalVarDeclAndAssignments(
  identName: string,
  fromNode: ts.Node,
  sf: ts.SourceFile,
): { decl: ts.VariableDeclaration | null; reassignments: ts.Expression[] } {
  let decl: ts.VariableDeclaration | null = null;
  let scopeNode: ts.Node | null = null;
  let cur: ts.Node | undefined = fromNode.parent;

  while (cur) {
    if (ts.isBlock(cur) || ts.isSourceFile(cur) || ts.isCaseClause(cur) || ts.isDefaultClause(cur)) {
      for (const stmt of cur.statements) {
        if (stmt.getStart(sf) >= fromNode.getStart(sf)) continue;
        if (ts.isVariableStatement(stmt)) {
          for (const d of stmt.declarationList.declarations) {
            if (ts.isIdentifier(d.name) && d.name.text === identName) {
              decl = d;
              scopeNode = cur;
              break;
            }
          }
        }
        if (decl) break;
      }
    }
    if (decl) break;
    cur = cur.parent;
  }

  const reassignments: ts.Expression[] = [];
  if (decl && scopeNode) {
    const declEnd = decl.getEnd();
    const limitPos = fromNode.getStart(sf);
    const scan = (n: ts.Node): void => {
      if (n.getStart(sf) >= limitPos) return;
      if (
        ts.isBinaryExpression(n) &&
        (n.operatorToken.kind === ts.SyntaxKind.EqualsToken ||
          n.operatorToken.kind === ts.SyntaxKind.PlusEqualsToken) &&
        ts.isIdentifier(n.left) &&
        n.left.text === identName &&
        n.getStart(sf) >= declEnd
      ) {
        reassignments.push(unwrapExpression(n.right));
      }
      if (n !== scopeNode && ts.isFunctionLike(n)) return;
      ts.forEachChild(n, scan);
    };
    ts.forEachChild(scopeNode, scan);
  }

  return { decl, reassignments };
}

function findLocalFunctionNode(
  fnName: string,
  sf: ts.SourceFile,
): ts.FunctionDeclaration | ts.ArrowFunction | ts.FunctionExpression | null {
  let found: ts.FunctionDeclaration | ts.ArrowFunction | ts.FunctionExpression | null = null;
  const scan = (n: ts.Node): void => {
    if (found) return;
    if (ts.isFunctionDeclaration(n) && n.name?.text === fnName && n.body) {
      found = n;
      return;
    }
    if (
      ts.isVariableDeclaration(n) &&
      ts.isIdentifier(n.name) &&
      n.name.text === fnName &&
      n.initializer
    ) {
      const init = unwrapExpression(n.initializer);
      if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
        found = init;
        return;
      }
    }
    ts.forEachChild(n, scan);
  };
  scan(sf);
  return found;
}

function collectDirectReturnExpressions(
  fnNode: ts.FunctionDeclaration | ts.ArrowFunction | ts.FunctionExpression,
): ts.Expression[] | null {
  if (!fnNode.body) return null;
  if (!ts.isBlock(fnNode.body)) {
    return [unwrapExpression(fnNode.body)];
  }
  const returns: ts.Expression[] = [];
  let hasBareReturn = false;
  const scan = (n: ts.Node): void => {
    if (ts.isReturnStatement(n)) {
      if (n.expression) {
        returns.push(unwrapExpression(n.expression));
      } else {
        hasBareReturn = true;
      }
      return;
    }
    if (n !== fnNode.body && ts.isFunctionLike(n)) return;
    ts.forEachChild(n, scan);
  };
  ts.forEachChild(fnNode.body, scan);
  if (returns.length === 0 || hasBareReturn) return null;
  return returns;
}

function isCreateDomPurifyReceiver(
  expr: ts.Expression,
  sf: ts.SourceFile,
  fromNode: ts.Node,
  imports: Map<string, FileImportBinding>,
  depth = 0,
): boolean {
  if (depth > 3) return false;
  const u = unwrapExpression(expr);
  if (ts.isIdentifier(u)) {
    if (SANITIZER_RECEIVER_RE.test(u.text)) return true;
    const imp = imports.get(u.text);
    if (imp && TRUSTED_SANITIZER_PACKAGES.has(imp.moduleSpecifier.toLowerCase())) {
      return true;
    }
    const init = findLocalVarInitializer(u.text, fromNode, sf);
    if (init) {
      return isCreateDomPurifyReceiver(init, sf, init, imports, depth + 1);
    }
    return false;
  }
  if (ts.isCallExpression(u)) {
    const calleeName = getCalleeName(u.expression) ?? '';
    if (/^(?:createDOMPurify|dompurify|DOMPurify)$/i.test(calleeName)) return true;
    if (ts.isIdentifier(unwrapExpression(u.expression))) {
      const imp = imports.get((unwrapExpression(u.expression) as ts.Identifier).text);
      if (imp && TRUSTED_SANITIZER_PACKAGES.has(imp.moduleSpecifier.toLowerCase())) {
        return true;
      }
    }
  }
  if (ts.isPropertyAccessExpression(u)) {
    if (SANITIZER_RECEIVER_RE.test(u.name.text)) return true;
    return isCreateDomPurifyReceiver(u.expression, sf, fromNode, imports, depth + 1);
  }
  return false;
}

function isSanitizedHtmlAstExpr(
  expr: ts.Expression,
  sf: ts.SourceFile,
  fromNode: ts.Node,
  imports: Map<string, FileImportBinding>,
  allowStatic: boolean,
  depth = 0,
): boolean {
  if (depth > 6) return false;
  const u = unwrapExpression(expr);

  if (ts.isStringLiteral(u) || ts.isNoSubstitutionTemplateLiteral(u)) {
    return allowStatic;
  }

  if (ts.isTemplateExpression(u)) {
    if (u.templateSpans.length === 0) return allowStatic;
    // EVERY interpolated span must be sanitized (or static) — rejects `${DOMPurify.sanitize(a)}${raw}`!
    return u.templateSpans.every((span) =>
      isSanitizedHtmlAstExpr(span.expression, sf, fromNode, imports, true, depth + 1),
    );
  }

  if (ts.isBinaryExpression(u)) {
    const op = u.operatorToken.kind;
    if (op === ts.SyntaxKind.PlusToken) {
      // BOTH sides must be sanitized or static — rejects `DOMPurify.sanitize(a) + raw`!
      return (
        isSanitizedHtmlAstExpr(u.left, sf, fromNode, imports, true, depth + 1) &&
        isSanitizedHtmlAstExpr(u.right, sf, fromNode, imports, true, depth + 1)
      );
    }
    if (op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.QuestionQuestionToken) {
      // BOTH sides must be sanitized or static — rejects `raw || 'DOMPurify.sanitize()'`!
      return (
        isSanitizedHtmlAstExpr(u.left, sf, fromNode, imports, true, depth + 1) &&
        isSanitizedHtmlAstExpr(u.right, sf, fromNode, imports, true, depth + 1)
      );
    }
    if (op === ts.SyntaxKind.AmpersandAmpersandToken) {
      return isSanitizedHtmlAstExpr(u.right, sf, fromNode, imports, allowStatic, depth + 1);
    }
    return false;
  }

  if (ts.isConditionalExpression(u)) {
    return (
      isSanitizedHtmlAstExpr(u.whenTrue, sf, fromNode, imports, true, depth + 1) &&
      isSanitizedHtmlAstExpr(u.whenFalse, sf, fromNode, imports, true, depth + 1)
    );
  }

  if (ts.isCallExpression(u)) {
    const callee = unwrapExpression(u.expression);
    const calleeName = getCalleeName(callee);

    // `useMemo(() => DOMPurify.sanitize(html), [html])` — MUST verify returned expression,
    // NOT merely that DOMPurify appears as a dead statement inside the callback!
    if (calleeName === 'useMemo' && u.arguments.length >= 1) {
      const cb = unwrapExpression(u.arguments[0]);
      if (ts.isArrowFunction(cb) || ts.isFunctionExpression(cb)) {
        const returns = collectDirectReturnExpressions(cb);
        if (!returns) return false;
        return returns.every((retExpr) =>
          isSanitizedHtmlAstExpr(retExpr, sf, retExpr, imports, true, depth + 1),
        );
      }
      return false;
    }

    // Method call: `DOMPurify.sanitize(...)`, `dp.sanitize(...)`, `DOMPurify.sanitize(x).trim()`
    if (ts.isPropertyAccessExpression(callee)) {
      const mName = callee.name.text;
      if (mName === 'sanitize' || mName === 'sanitizeHtml' || mName === 'sanitizeHTML') {
        if (isCreateDomPurifyReceiver(callee.expression, sf, fromNode, imports)) {
          return true;
        }
      }
      if (mName === 'trim' || mName === 'trimStart' || mName === 'trimEnd' || mName === 'toString') {
        return isSanitizedHtmlAstExpr(callee.expression, sf, fromNode, imports, allowStatic, depth + 1);
      }
      return false;
    }

    // Direct function call: `renderSafeMarkdown(md)`, `sanitizeHtml(html)`, `xss(html)`
    if (ts.isIdentifier(callee)) {
      const fnName = callee.text;
      // 1. Check local function/const-arrow wrapper in the same file (catches fake `sanitize = s => s.trim()`,
      //    and keeps clean custom `function renderSafeMarkdown(md) { return DOMPurify.sanitize(md); }` FP-free!)
      const localFn = findLocalFunctionNode(fnName, sf);
      if (localFn) {
        const returns = collectDirectReturnExpressions(localFn);
        if (!returns) return false;
        return returns.every((retExpr) =>
          isSanitizedHtmlAstExpr(retExpr, sf, retExpr, imports, true, depth + 1),
        );
      }
      // 2. Check imported sanitizer library or sanitizer helper module
      const imp = imports.get(fnName);
      if (imp) {
        if (TRUSTED_SANITIZER_PACKAGES.has(imp.moduleSpecifier.toLowerCase())) {
          return true;
        }
        if (
          /(?:sanitiz|purify|dompurify|xss)/i.test(imp.moduleSpecifier) &&
          /(?:sanitiz|purify|clean|safe|xss)/i.test(fnName)
        ) {
          return true;
        }
      }
      // 3. Explicit well-known sanitizer function name (NOT bare `sanitize()`)
      if (EXPLICIT_SANITIZE_HTML_FN_RE.test(fnName)) {
        return true;
      }
      return false;
    }

    return false;
  }

  if (ts.isIdentifier(u)) {
    const { decl, reassignments } = findLocalVarDeclAndAssignments(u.text, fromNode, sf);
    // Reject if ANY prior reassignment writes an unsanitized expression (`let html = DOMPurify.sanitize(...); html = raw;`)
    if (reassignments.length > 0) {
      const allReassignmentsSafe = reassignments.every((rhs) =>
        isSanitizedHtmlAstExpr(rhs, sf, rhs, imports, true, depth + 1),
      );
      if (!allReassignmentsSafe) return false;
      // If initial value was static empty string `''` and all reassignments are safe, allow it!
      if (decl?.initializer) {
        return isSanitizedHtmlAstExpr(
          unwrapExpression(decl.initializer),
          sf,
          decl,
          imports,
          true,
          depth + 1,
        );
      }
      return true;
    }
    if (decl?.initializer) {
      return isSanitizedHtmlAstExpr(
        unwrapExpression(decl.initializer),
        sf,
        decl,
        imports,
        allowStatic,
        depth + 1,
      );
    }
    return false;
  }

  if (ts.isObjectLiteralExpression(u)) {
    const inner = extractHtmlPropFromObjectLiteral(u);
    if (inner) {
      return isSanitizedHtmlAstExpr(inner, sf, fromNode, imports, allowStatic, depth + 1);
    }
  }

  return false;
}

function isJsonStringifyCall(
  expr: ts.Expression,
  sf: ts.SourceFile,
  fromNode: ts.Node,
  depth = 0,
): boolean {
  if (depth > 4) return false;
  const u = unwrapExpression(expr);
  if (ts.isCallExpression(u)) {
    const callee = unwrapExpression(u.expression);
    if (
      ts.isPropertyAccessExpression(callee) &&
      ts.isIdentifier(unwrapExpression(callee.expression)) &&
      (unwrapExpression(callee.expression) as ts.Identifier).text === 'JSON' &&
      callee.name.text === 'stringify'
    ) {
      return true;
    }
    // Chained `.replace(...)` / `.replaceAll(...)` on `JSON.stringify(...)`
    if (
      ts.isPropertyAccessExpression(callee) &&
      (callee.name.text === 'replace' || callee.name.text === 'replaceAll')
    ) {
      return isJsonStringifyCall(callee.expression, sf, fromNode, depth + 1);
    }
  }
  if (ts.isIdentifier(u)) {
    const { decl, reassignments } = findLocalVarDeclAndAssignments(u.text, fromNode, sf);
    if (reassignments.length > 0) return false;
    if (decl?.initializer) {
      return isJsonStringifyCall(unwrapExpression(decl.initializer), sf, decl, depth + 1);
    }
  }
  return false;
}

function isHtmlLessThanEscapeReplace(call: ts.CallExpression): boolean {
  const callee = unwrapExpression(call.expression);
  if (!ts.isPropertyAccessExpression(callee) || call.arguments.length < 2) return false;
  const mName = callee.name.text;
  if (mName !== 'replace' && mName !== 'replaceAll') return false;

  const pat = unwrapExpression(call.arguments[0]);
  const rep = unwrapExpression(call.arguments[1]);

  let matchesLessThanGlobally = false;
  if (ts.isRegularExpressionLiteral(pat)) {
    const rawText = pat.text; // e.g. `/</g` or `/[<>&]/g` or `/<\/script/gi`
    const lastSlash = rawText.lastIndexOf('/');
    if (lastSlash > 0) {
      const body = rawText.slice(1, lastSlash);
      const flags = rawText.slice(lastSlash + 1);
      if (flags.includes('g') && (body.includes('<') || body.includes('\\u003c') || body.includes('\\x3c'))) {
        matchesLessThanGlobally = true;
      }
    }
  } else if (
    mName === 'replaceAll' &&
    (ts.isStringLiteral(pat) || ts.isNoSubstitutionTemplateLiteral(pat)) &&
    pat.text === '<'
  ) {
    matchesLessThanGlobally = true;
  }

  if (!matchesLessThanGlobally) return false;

  // Verify the replacement string does NOT evaluate to literal `<` (e.g. `'\u003c'` evaluates to `'<'`!)
  if (ts.isStringLiteral(rep) || ts.isNoSubstitutionTemplateLiteral(rep)) {
    return rep.text.length > 0 && !rep.text.includes('<');
  }
  if (ts.isArrowFunction(rep) || ts.isFunctionExpression(rep)) {
    return true;
  }
  return false;
}

function isEscapedJsonLdExpr(
  expr: ts.Expression,
  sf: ts.SourceFile,
  fromNode: ts.Node,
  imports: Map<string, FileImportBinding>,
  depth = 0,
): boolean {
  if (depth > 5) return false;
  const u = unwrapExpression(expr);

  if (ts.isIdentifier(u)) {
    const { decl, reassignments } = findLocalVarDeclAndAssignments(u.text, fromNode, sf);
    if (reassignments.length > 0) {
      return reassignments.every((rhs) => isEscapedJsonLdExpr(rhs, sf, rhs, imports, depth + 1));
    }
    if (decl?.initializer) {
      return isEscapedJsonLdExpr(unwrapExpression(decl.initializer), sf, decl, imports, depth + 1);
    }
    return false;
  }

  if (ts.isObjectLiteralExpression(u)) {
    const inner = extractHtmlPropFromObjectLiteral(u);
    if (inner) return isEscapedJsonLdExpr(inner, sf, fromNode, imports, depth + 1);
    return false;
  }

  if (ts.isCallExpression(u)) {
    const callee = unwrapExpression(u.expression);
    const calleeName = getCalleeName(callee);

    if (calleeName === 'useMemo' && u.arguments.length >= 1) {
      const cb = unwrapExpression(u.arguments[0]);
      if (ts.isArrowFunction(cb) || ts.isFunctionExpression(cb)) {
        const returns = collectDirectReturnExpressions(cb);
        if (!returns) return false;
        return returns.every((retExpr) => isEscapedJsonLdExpr(retExpr, sf, retExpr, imports, depth + 1));
      }
      return false;
    }

    if (ts.isPropertyAccessExpression(callee)) {
      const mName = callee.name.text;
      if (mName === 'replace' || mName === 'replaceAll') {
        if (isEscapedJsonLdExpr(callee.expression, sf, fromNode, imports, depth + 1)) {
          return true;
        }
        if (isHtmlLessThanEscapeReplace(u) && isJsonStringifyCall(callee.expression, sf, fromNode)) {
          return true;
        }
      }
      return false;
    }

    if (ts.isIdentifier(callee)) {
      const fnName = callee.text;
      const localFn = findLocalFunctionNode(fnName, sf);
      if (localFn) {
        const returns = collectDirectReturnExpressions(localFn);
        if (!returns) return false;
        return returns.every((retExpr) => isEscapedJsonLdExpr(retExpr, sf, retExpr, imports, depth + 1));
      }
      const imp = imports.get(fnName);
      if (imp && TRUSTED_JSON_ESCAPE_PACKAGES.has(imp.moduleSpecifier.toLowerCase())) {
        return true;
      }
    }
  }

  return false;
}

function extractHtmlPropFromObjectLiteral(obj: ts.ObjectLiteralExpression): ts.Expression | null {
  for (const prop of obj.properties) {
    if (ts.isPropertyAssignment(prop)) {
      const name = ts.isIdentifier(prop.name)
        ? prop.name.text
        : ts.isStringLiteral(prop.name)
          ? prop.name.text
          : '';
      if (name === '__html') return unwrapExpression(prop.initializer);
    } else if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === '__html') {
      return prop.name;
    }
  }
  return null;
}

function extractDangerouslyHtmlValueExpr(attr: ts.JsxAttribute): ts.Expression | null {
  if (!attr.initializer || !ts.isJsxExpression(attr.initializer) || !attr.initializer.expression) {
    return null;
  }
  const outer = unwrapExpression(attr.initializer.expression);
  if (ts.isObjectLiteralExpression(outer)) {
    return extractHtmlPropFromObjectLiteral(outer);
  }
  return outer;
}

function isStaticStyleLiteralExpr(expr: ts.Expression, sf: ts.SourceFile, fromNode: ts.Node, depth = 0): boolean {
  if (depth > 3) return false;
  const u = unwrapExpression(expr);
  if (ts.isStringLiteral(u) || ts.isNoSubstitutionTemplateLiteral(u)) return true;
  if (ts.isObjectLiteralExpression(u)) {
    const inner = extractHtmlPropFromObjectLiteral(u);
    return inner ? isStaticStyleLiteralExpr(inner, sf, fromNode, depth + 1) : false;
  }
  if (ts.isIdentifier(u)) {
    const { decl, reassignments } = findLocalVarDeclAndAssignments(u.text, fromNode, sf);
    if (reassignments.length > 0 || !decl?.initializer) return false;
    return isStaticStyleLiteralExpr(unwrapExpression(decl.initializer), sf, decl, depth + 1);
  }
  return false;
}

function isSafeDangerouslyHtmlValue(
  htmlExpr: ts.Expression,
  fromNode: ts.Node,
  sf: ts.SourceFile,
  imports: Map<string, FileImportBinding>,
  elementContext: { tagName?: string; isJsonLd?: boolean },
): boolean {
  // 1. Check AST-verified XSS sanitization (rejects partial `+ raw`, template `${...}${raw}`,
  //    `raw || 'DOMPurify.sanitize()'`, comment bypasses, dead `useMemo` calls, fake `sanitize`,
  //    and unsafe reassignments; allows clean `useMemo`, 2-hop `{ __html: clean }`, and custom DOMPurify wrappers!)
  if (isSanitizedHtmlAstExpr(htmlExpr, sf, fromNode, imports, false)) {
    return true;
  }

  // 2. Next.js JSON-LD `<script type="application/ld+json">` MUST escape `<` (e.g. `.replace(/</g, '\\u003c')`
  //    or `serialize-javascript`) to prevent `</script><script>` breakout XSS!
  if (elementContext.tagName === 'script' && elementContext.isJsonLd) {
    if (isEscapedJsonLdExpr(htmlExpr, sf, fromNode, imports)) {
      return true;
    }
  }

  // 3. Static literal `<style dangerouslySetInnerHTML={{ __html: '.card { ... }' }} />`
  if (elementContext.tagName === 'style') {
    if (isStaticStyleLiteralExpr(htmlExpr, sf, fromNode)) {
      return true;
    }
  }

  return false;
}

function getJsxElementContext(
  openingEl: ts.JsxOpeningLikeElement | undefined,
  sf: ts.SourceFile,
): { tagName?: string; isJsonLd: boolean } {
  if (!openingEl) return { isJsonLd: false };
  const tagName = openingEl.tagName.getText(sf).toLowerCase();
  let isJsonLd = false;
  if (tagName === 'script') {
    for (const prop of openingEl.attributes.properties) {
      if (ts.isJsxAttribute(prop) && prop.name.getText(sf) === 'type' && prop.initializer) {
        if (ts.isStringLiteral(prop.initializer)) {
          if (prop.initializer.text.toLowerCase() === 'application/ld+json') {
            isJsonLd = true;
          }
        } else if (ts.isJsxExpression(prop.initializer) && prop.initializer.expression) {
          const typeExpr = unwrapExpression(prop.initializer.expression);
          if (
            (ts.isStringLiteral(typeExpr) || ts.isNoSubstitutionTemplateLiteral(typeExpr)) &&
            typeExpr.text.toLowerCase() === 'application/ld+json'
          ) {
            isJsonLd = true;
          }
        }
      }
    }
  }
  return { tagName, isJsonLd };
}

function isSafeDangerouslySetInnerHtml(
  attr: ts.JsxAttribute,
  sf: ts.SourceFile,
  imports: Map<string, FileImportBinding>,
): boolean {
  const htmlExpr = extractDangerouslyHtmlValueExpr(attr);
  if (!htmlExpr) return false;
  const jsxAttrs = attr.parent;
  const openingEl = jsxAttrs?.parent;
  const elCtx =
    openingEl && (ts.isJsxOpeningElement(openingEl) || ts.isJsxSelfClosingElement(openingEl))
      ? getJsxElementContext(openingEl, sf)
      : { isJsonLd: false };
  return isSafeDangerouslyHtmlValue(htmlExpr, attr, sf, imports, elCtx);
}

function getTypeofGuardPolarity(
  cond: ts.Expression,
  identName: string,
  sf: ts.SourceFile,
): 'positive' | 'negative' | null {
  const condText = printWithoutComments(cond, sf);
  const targets = identName === 'window' ? 'window' : `(?:window|${identName})`;
  const positiveForward = new RegExp(`typeof\\s+${targets}\\s*!==?\\s*['"]undefined['"]`);
  const positiveYoda = new RegExp(`['"]undefined['"]\\s*!==?\\s*typeof\\s+${targets}\\b`);
  if (positiveForward.test(condText) || positiveYoda.test(condText)) {
    return 'positive';
  }
  const negativeForward = new RegExp(`typeof\\s+${targets}\\s*===?\\s*['"]undefined['"]`);
  const negativeYoda = new RegExp(`['"]undefined['"]\\s*===?\\s*typeof\\s+${targets}\\b`);
  if (negativeForward.test(condText) || negativeYoda.test(condText)) {
    return 'negative';
  }
  return null;
}

function statementAlwaysExits(stmt: ts.Statement): boolean {
  if (
    ts.isReturnStatement(stmt) ||
    ts.isThrowStatement(stmt) ||
    ts.isContinueStatement(stmt) ||
    ts.isBreakStatement(stmt)
  ) {
    return true;
  }
  if (ts.isBlock(stmt)) {
    return stmt.statements.some((s) => statementAlwaysExits(s));
  }
  return false;
}

function nodeIsInside(node: ts.Node, ancestor: ts.Node): boolean {
  let cur: ts.Node | undefined = node;
  while (cur) {
    if (cur === ancestor) return true;
    cur = cur.parent;
  }
  return false;
}

function isTypeofGuardForIdentifier(node: ts.Identifier, sf: ts.SourceFile): boolean {
  const parent = node.parent;
  if (!parent) return false;
  if (ts.isTypeOfExpression(parent)) return true;

  const identName = node.text;
  let cur: ts.Node | undefined = parent;
  let child: ts.Node = node;

  while (cur) {
    if (ts.isIfStatement(cur)) {
      const polarity = getTypeofGuardPolarity(cur.expression, identName, sf);
      if (polarity === 'positive' && nodeIsInside(node, cur.thenStatement)) {
        return true;
      }
      if (
        polarity === 'negative' &&
        cur.elseStatement &&
        nodeIsInside(node, cur.elseStatement)
      ) {
        return true;
      }
    }

    if (ts.isConditionalExpression(cur)) {
      const polarity = getTypeofGuardPolarity(cur.condition, identName, sf);
      if (polarity === 'positive' && nodeIsInside(node, cur.whenTrue)) {
        return true;
      }
      if (polarity === 'negative' && nodeIsInside(node, cur.whenFalse)) {
        return true;
      }
    }

    if (ts.isBinaryExpression(cur)) {
      if (
        cur.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken &&
        nodeIsInside(node, cur.right)
      ) {
        if (getTypeofGuardPolarity(cur.left, identName, sf) === 'positive') {
          return true;
        }
      }
      if (
        cur.operatorToken.kind === ts.SyntaxKind.BarBarToken &&
        nodeIsInside(node, cur.right)
      ) {
        if (getTypeofGuardPolarity(cur.left, identName, sf) === 'negative') {
          return true;
        }
      }
    }

    // Early-return SSR guard in enclosing Block:
    // `if (typeof window === 'undefined') return ...; window.scrollTo(0, 0);`
    if (ts.isBlock(cur) || ts.isSourceFile(cur) || ts.isCaseClause(cur) || ts.isDefaultClause(cur)) {
      const stmts = cur.statements;
      const idx = stmts.indexOf(child as ts.Statement);
      if (idx > 0) {
        for (let i = 0; i < idx; i++) {
          const prev = stmts[i];
          if (
            ts.isIfStatement(prev) &&
            !prev.elseStatement &&
            getTypeofGuardPolarity(prev.expression, identName, sf) === 'negative' &&
            statementAlwaysExits(prev.thenStatement)
          ) {
            return true;
          }
        }
      }
    }

    child = cur;
    cur = cur.parent;
  }

  return false;
}

function isIdentifierLocallyBound(node: ts.Identifier): boolean {
  const target = node.text;
  const bound = new Set<string>();
  let cur: ts.Node | undefined = node.parent;

  while (cur) {
    if (ts.isFunctionLike(cur)) {
      for (const param of cur.parameters) {
        collectBindingNames(param.name, bound);
        if (bound.has(target)) return true;
      }
      if ((ts.isFunctionDeclaration(cur) || ts.isFunctionExpression(cur)) && cur.name?.text === target) {
        return true;
      }
    } else if (ts.isCatchClause(cur) && cur.variableDeclaration) {
      collectBindingNames(cur.variableDeclaration.name, bound);
      if (bound.has(target)) return true;
    } else if (ts.isForStatement(cur) && cur.initializer && ts.isVariableDeclarationList(cur.initializer)) {
      for (const decl of cur.initializer.declarations) {
        collectBindingNames(decl.name, bound);
        if (bound.has(target)) return true;
      }
    } else if (
      (ts.isForOfStatement(cur) || ts.isForInStatement(cur)) &&
      ts.isVariableDeclarationList(cur.initializer)
    ) {
      for (const decl of cur.initializer.declarations) {
        collectBindingNames(decl.name, bound);
        if (bound.has(target)) return true;
      }
    } else if (
      ts.isBlock(cur) ||
      ts.isSourceFile(cur) ||
      ts.isCaseClause(cur) ||
      ts.isDefaultClause(cur)
    ) {
      for (const stmt of cur.statements) {
        if (ts.isVariableStatement(stmt)) {
          for (const decl of stmt.declarationList.declarations) {
            collectBindingNames(decl.name, bound);
            if (bound.has(target)) return true;
          }
        } else if (ts.isFunctionDeclaration(stmt) && stmt.name?.text === target) {
          return true;
        } else if (ts.isClassDeclaration(stmt) && stmt.name?.text === target) {
          return true;
        } else if (ts.isImportDeclaration(stmt) && stmt.importClause) {
          const ic = stmt.importClause;
          if (ic.name?.text === target) return true;
          if (ic.namedBindings) {
            if (ts.isNamespaceImport(ic.namedBindings) && ic.namedBindings.name.text === target) {
              return true;
            }
            if (ts.isNamedImports(ic.namedBindings)) {
              for (const el of ic.namedBindings.elements) {
                if (el.name.text === target) return true;
              }
            }
          }
        }
      }
    }
    cur = cur.parent;
  }

  return false;
}

function isRuntimeGlobalIdentifierUse(node: ts.Identifier, sf: ts.SourceFile): boolean {
  const parent = node.parent;
  if (!parent) return false;
  // Skip property access member names (`obj.window` or `obj.document`), property assignments (`{ document: 1 }`)
  if (ts.isPropertyAccessExpression(parent) && parent.name === node) return false;
  if (ts.isPropertyAssignment(parent) && parent.name === node) return false;
  if (ts.isShorthandPropertyAssignment(parent) && parent.name === node) return false;
  if (ts.isPropertyDeclaration(parent) && parent.name === node) return false;
  if (ts.isPropertySignature(parent) && parent.name === node) return false;
  if (ts.isMethodDeclaration(parent) && parent.name === node) return false;
  if (ts.isVariableDeclaration(parent) && parent.name === node) return false;
  if (ts.isParameter(parent) && parent.name === node) return false;
  if (ts.isBindingElement(parent) && (parent.name === node || parent.propertyName === node)) {
    return false;
  }
  if (ts.isImportSpecifier(parent) || ts.isImportClause(parent) || ts.isNamespaceImport(parent)) {
    return false;
  }
  if (ts.isExportSpecifier(parent)) return false;
  if (ts.isTypeReferenceNode(parent) || ts.isTypeQueryNode(parent)) return false;
  if (ts.isJsxAttribute(parent) && parent.name === node) return false;
  if (isIdentifierLocallyBound(node)) return false;
  if (isTypeofGuardForIdentifier(node, sf)) return false;
  return true;
}

function isStaticSkeletonCollection(expr: ts.Expression): boolean {
  const u = unwrapExpression(expr);

  // `Array.from({ length: 5 })`
  if (ts.isCallExpression(u)) {
    const callee = unwrapExpression(u.expression);
    if (
      ts.isPropertyAccessExpression(callee) &&
      ts.isIdentifier(callee.expression) &&
      callee.expression.text === 'Array' &&
      callee.name.text === 'from' &&
      u.arguments.length >= 1
    ) {
      const arg0 = unwrapExpression(u.arguments[0]);
      if (ts.isObjectLiteralExpression(arg0)) {
        return arg0.properties.some(
          (p) =>
            (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) &&
            ts.isIdentifier(p.name) &&
            p.name.text === 'length',
        );
      }
    }

    // `new Array(5).fill(0)` or `Array(5).fill(null)`
    if (
      ts.isPropertyAccessExpression(callee) &&
      callee.name.text === 'fill'
    ) {
      const target = unwrapExpression(callee.expression);
      if (
        (ts.isNewExpression(target) || ts.isCallExpression(target)) &&
        getCalleeName(target.expression) === 'Array'
      ) {
        return true;
      }
    }
  }

  // `[...Array(5)]` or `[...new Array(5)]`
  if (ts.isArrayLiteralExpression(u) && u.elements.length === 1) {
    const el = u.elements[0];
    if (ts.isSpreadElement(el)) {
      const target = unwrapExpression(el.expression);
      if (
        (ts.isNewExpression(target) || ts.isCallExpression(target)) &&
        getCalleeName(target.expression) === 'Array'
      ) {
        return true;
      }
    }
  }

  return false;
}

function isExpressionPureIndexKey(expr: ts.Expression, indexName: string): boolean {
  const unwrapped = unwrapExpression(expr);
  if (ts.isIdentifier(unwrapped)) {
    return unwrapped.text === indexName;
  }
  if (ts.isTemplateExpression(unwrapped)) {
    if (unwrapped.templateSpans.length === 0) return false;
    return unwrapped.templateSpans.every((span) =>
      isExpressionPureIndexKey(span.expression, indexName),
    );
  }
  if (
    ts.isBinaryExpression(unwrapped) &&
    (unwrapped.operatorToken.kind === ts.SyntaxKind.PlusToken ||
      unwrapped.operatorToken.kind === ts.SyntaxKind.MinusToken ||
      unwrapped.operatorToken.kind === ts.SyntaxKind.AsteriskToken)
  ) {
    const left = unwrapExpression(unwrapped.left);
    const right = unwrapExpression(unwrapped.right);
    const leftIsIdx = isExpressionPureIndexKey(left, indexName);
    const rightIsIdx = isExpressionPureIndexKey(right, indexName);
    const leftIsLit = ts.isStringLiteral(left) || ts.isNumericLiteral(left);
    const rightIsLit = ts.isStringLiteral(right) || ts.isNumericLiteral(right);
    return (leftIsIdx && (rightIsLit || rightIsIdx)) || (rightIsIdx && leftIsLit);
  }
  if (ts.isCallExpression(unwrapped)) {
    const callee = unwrapExpression(unwrapped.expression);
    // `String(idx)` / `Number(idx)`
    if (
      ts.isIdentifier(callee) &&
      (callee.text === 'String' || callee.text === 'Number') &&
      unwrapped.arguments.length >= 1
    ) {
      return isExpressionPureIndexKey(unwrapped.arguments[0], indexName);
    }
    // `idx.toString()`
    if (
      ts.isPropertyAccessExpression(callee) &&
      callee.name.text === 'toString' &&
      isExpressionPureIndexKey(callee.expression, indexName)
    ) {
      return true;
    }
  }
  return false;
}

function runReactNextRulesOnFile(opts: {
  sf: ts.SourceFile;
  normPath: string;
  unitId: string;
  runId: string;
  contentLines: string[];
  addedLines: Set<number>;
  profile: FileTechProfile;
  isNextActive: boolean;
  findings: Finding[];
}): void {
  const {
    sf,
    normPath,
    unitId,
    runId,
    contentLines,
    addedLines,
    profile,
    isNextActive,
    findings,
  } = opts;
  const hasUseClient = hasUseClientDirective(sf);
  const hasUseServer = hasUseServerDirective(sf);
  const isPagesRouter = NEXT_PAGES_ROUTER_RE.test(normPath);
  const isRouteHandler = NEXT_ROUTE_HANDLER_RE.test(normPath);

  // Only treat as Next.js App Router Server Component when:
  // 1. Project actually uses Next.js (`isNextActive`)
  // 2. File is NOT a Client Component (`'use client'`), NOT `'use server'`,
  //    NOT Pages Router (`pages/**`), and NOT a Route Handler (`route.ts`)
  // 3. File is explicitly a Next.js file or inside Next.js `app/` directory
  const isNextServerComponent =
    isNextActive &&
    !hasUseClient &&
    !hasUseServer &&
    !isPagesRouter &&
    !isRouteHandler &&
    (profile.isNextJs ||
      NEXT_APP_CONVENTION_RE.test(normPath) ||
      NEXT_APP_DIR_TSX_RE.test(normPath));

  const seenFindingKeys = new Set<string>();
  const pushUnique = (finding: Finding): void => {
    const key = `${finding.ruleId}|${finding.filePath}|${finding.line}`;
    if (seenFindingKeys.has(key)) return;
    seenFindingKeys.add(key);
    findings.push(finding);
  };

  const emitServerImportInClientFinding = (node: ts.Node, spec: string): void => {
    const span = nodeLineSpan(sf, node);
    if (!rangeHasAddedLine(addedLines, span.start, span.end)) return;
    const ln = firstAddedLineInRange(addedLines, span.start, span.end);
    pushUnique({
      id: `fs-next-boundary-import-${runId}-${normPath}-${ln}`,
      runId,
      unitId,
      filePath: normPath,
      line: ln,
      side: 'RIGHT',
      category: 'ast',
      severity: 'high',
      source: 'ast-100',
      ruleId: 'nextjs-client-server-boundary',
      ruleName: 'Next.js Client/Server Boundary Violation',
      title: `Client Component ('use client') import module chỉ chạy trên server: \`${spec}\``,
      message: `File có directive \`'use client'\` đang import module server-only \`${spec}\`, sẽ làm vỡ build Next.js hoặc rò rỉ logic backend xuống browser bundle.`,
      suggestion: `Di chuyển logic dùng \`${spec}\` sang Server Component, Route Handler (\`route.ts\`), hoặc Server Action (\`'use server'\`).`,
      codeSnippet: snippetAt(contentLines, ln),
      decision: 'pending',
      verified: true,
      confidence: 1.0,
    });
  };

  const sanitizerImports = collectFileImports(sf);
  let activeMapIndexParams = new Set<string>();

  const emitDangerousHtmlFinding = (targetNode: ts.Node, isUnescapedJsonLd = false): void => {
    const span = nodeLineSpan(sf, targetNode);
    if (!rangeHasAddedLine(addedLines, span.start, span.end)) return;
    const ln = firstAddedLineInRange(addedLines, span.start, span.end);
    pushUnique({
      id: `fs-react-danger-html-${runId}-${normPath}-${ln}`,
      runId,
      unitId,
      filePath: normPath,
      line: ln,
      side: 'RIGHT',
      category: 'security',
      severity: 'critical',
      source: 'ast-100',
      ruleId: 'react-dangerously-set-innerhtml',
      ruleName: 'React dangerouslySetInnerHTML XSS Risk',
      title: isUnescapedJsonLd
        ? 'JSON-LD `<script type="application/ld+json">` dùng `JSON.stringify` chưa escape `<` (`\\u003c`)'
        : 'Sử dụng `dangerouslySetInnerHTML` không qua bộ lọc XSS (DOMPurify)',
      message: isUnescapedJsonLd
        ? 'Chèn `JSON.stringify(...)` vào `<script type="application/ld+json">` mà không escape ký tự `<` (`.replace(/</g, \'\\\\u003c\')`) có thể bị breakout `</script><script>` gây XSS.'
        : 'Chèn HTML thô qua `dangerouslySetInnerHTML` mà không sanitize toàn bộ biểu thức có thể dẫn đến lỗ hổng Cross-Site Scripting (XSS) nghiêm trọng.',
      suggestion: isUnescapedJsonLd
        ? "Escape `<` trước khi nhúng JSON-LD: `JSON.stringify(data).replace(/</g, '\\\\u003c')` hoặc dùng `serialize-javascript`."
        : 'Làm sạch toàn bộ HTML bằng `DOMPurify.sanitize(html)` trước khi truyền vào `dangerouslySetInnerHTML`, hoặc render bằng JSX an toàn.',
      codeSnippet: snippetAt(contentLines, ln),
      decision: 'pending',
      verified: true,
      confidence: 1.0,
    });
  };

  const visit = (node: ts.Node): void => {
    // 1. nextjs-client-server-boundary: 'use client' importing server-only modules
    if (hasUseClient && ts.isImportDeclaration(node)) {
      const clause = node.importClause;
      const isTypeOnly =
        Boolean(clause?.isTypeOnly) ||
        Boolean(
          clause &&
            !clause.name &&
            clause.namedBindings &&
            ts.isNamedImports(clause.namedBindings) &&
            clause.namedBindings.elements.length > 0 &&
            clause.namedBindings.elements.every((el) => el.isTypeOnly),
        );

      if (!isTypeOnly && ts.isStringLiteral(node.moduleSpecifier)) {
        const spec = node.moduleSpecifier.text;
        if (isServerOnlySpecifier(spec)) {
          emitServerImportInClientFinding(node, spec);
        }
      }
    }

    // 2. react-useeffect-missing-cleanup, nextjs-client-server-boundary (hooks / require / dynamic import),
    //    and react-index-as-key (.map / .flatMap / Array.from)
    if (ts.isCallExpression(node)) {
      // Dynamic `import('node:fs')` or `require('node:fs')` in `'use client'`
      if (hasUseClient && node.arguments.length >= 1) {
        const firstArg = unwrapExpression(node.arguments[0]);
        if (ts.isStringLiteral(firstArg) || ts.isNoSubstitutionTemplateLiteral(firstArg)) {
          const isDynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
          const isRequire =
            ts.isIdentifier(unwrapExpression(node.expression)) &&
            (unwrapExpression(node.expression) as ts.Identifier).text === 'require';
          if ((isDynamicImport || isRequire) && isServerOnlySpecifier(firstArg.text)) {
            emitServerImportInClientFinding(node, firstArg.text);
          }
        }
      }

      const calleeName = getCalleeName(node.expression);

      // `React.createElement('div', { dangerouslySetInnerHTML: { __html: raw } })`
      if (
        (calleeName === 'createElement' || calleeName === 'jsx' || calleeName === 'jsxs') &&
        node.arguments.length >= 2
      ) {
        const propsArg = unwrapExpression(node.arguments[1]);
        const propsObj = ts.isObjectLiteralExpression(propsArg)
          ? propsArg
          : ts.isIdentifier(propsArg)
            ? (() => {
                const init = findLocalVarInitializer(propsArg.text, node, sf);
                return init && ts.isObjectLiteralExpression(init) ? init : null;
              })()
            : null;
        if (propsObj) {
          let tagName: string | undefined;
          const tagArg = unwrapExpression(node.arguments[0]);
          if (ts.isStringLiteral(tagArg) || ts.isNoSubstitutionTemplateLiteral(tagArg)) {
            tagName = tagArg.text.toLowerCase();
          }
          let isJsonLd = false;
          let dangerPropExpr: ts.Expression | null = null;
          let dangerPropNode: ts.Node = node;
          for (const prop of propsObj.properties) {
            if (ts.isPropertyAssignment(prop)) {
              const pName = ts.isIdentifier(prop.name)
                ? prop.name.text
                : ts.isStringLiteral(prop.name)
                  ? prop.name.text
                  : '';
              if (pName === 'type' && tagName === 'script') {
                const typeVal = unwrapExpression(prop.initializer);
                if (
                  (ts.isStringLiteral(typeVal) || ts.isNoSubstitutionTemplateLiteral(typeVal)) &&
                  typeVal.text.toLowerCase() === 'application/ld+json'
                ) {
                  isJsonLd = true;
                }
              } else if (pName === 'dangerouslySetInnerHTML') {
                dangerPropExpr = unwrapExpression(prop.initializer);
                dangerPropNode = prop;
              }
            } else if (
              ts.isShorthandPropertyAssignment(prop) &&
              prop.name.text === 'dangerouslySetInnerHTML'
            ) {
              dangerPropExpr = prop.name;
              dangerPropNode = prop;
            }
          }
          if (dangerPropExpr) {
            const htmlVal = ts.isObjectLiteralExpression(dangerPropExpr)
              ? extractHtmlPropFromObjectLiteral(dangerPropExpr)
              : dangerPropExpr;
            if (
              !htmlVal ||
              !isSafeDangerouslyHtmlValue(htmlVal, dangerPropNode, sf, sanitizerImports, {
                tagName,
                isJsonLd,
              })
            ) {
              emitDangerousHtmlFinding(dangerPropNode, Boolean(tagName === 'script' && isJsonLd));
            }
          }
        }
      }

      if (calleeName === 'useEffect' || calleeName === 'useLayoutEffect') {
        const firstArg = node.arguments[0] ? unwrapExpression(node.arguments[0]) : undefined;
        if (firstArg && (ts.isArrowFunction(firstArg) || ts.isFunctionExpression(firstArg))) {
          const span = nodeLineSpan(sf, node);
          if (rangeHasAddedLine(addedLines, span.start, span.end)) {
            const leak = inspectUseEffectBody(firstArg, sf);
            if (leak) {
              const ln = addedLines.has(leak.resourceLine)
                ? leak.resourceLine
                : firstAddedLineInRange(addedLines, span.start, span.end);
              pushUnique({
                id: `fs-react-effect-cleanup-${runId}-${normPath}-${ln}`,
                runId,
                unitId,
                filePath: normPath,
                line: ln,
                side: 'RIGHT',
                category: 'ast',
                severity: 'high',
                source: 'ast-100',
                ruleId: 'react-useeffect-missing-cleanup',
                ruleName: 'React useEffect Missing Cleanup',
                title: `\`${calleeName}\` khởi tạo \`${leak.resourceName}\` nhưng thiếu hàm cleanup`,
                message: `\`${calleeName}\` đăng ký \`${leak.resourceName}\` mà không trả về hàm cleanup (\`return () => { ... }\`), dễ gây memory leak và gọi trùng lặp trong React StrictMode.`,
                suggestion: `Trả về hàm dọn dẹp tài nguyên trong \`${calleeName}\` (ví dụ: \`removeEventListener\`, \`clearInterval\`, \`clearTimeout\`, \`ws.close()\`, hoặc \`sub.unsubscribe()\`).`,
                codeSnippet: snippetAt(contentLines, ln),
                decision: 'pending',
                verified: true,
                confidence: 1.0,
              });
            }
          }
        }
      }

      if (isNextServerComponent && calleeName && CLIENT_ONLY_REACT_HOOKS.has(calleeName)) {
        const span = nodeLineSpan(sf, node);
        if (rangeHasAddedLine(addedLines, span.start, span.end)) {
          const ln = firstAddedLineInRange(addedLines, span.start, span.end);
          pushUnique({
            id: `fs-next-rsc-hook-${runId}-${normPath}-${ln}`,
            runId,
            unitId,
            filePath: normPath,
            line: ln,
            side: 'RIGHT',
            category: 'ast',
            severity: 'high',
            source: 'ast-100',
            ruleId: 'nextjs-client-server-boundary',
            ruleName: 'Next.js Client/Server Boundary Violation',
            title: `Server Component gọi client hook \`${calleeName}()\` mà thiếu \`'use client'\``,
            message: `File Next.js Server Component (không có directive \`'use client'\`) đang gọi \`${calleeName}()\`, sẽ gây lỗi build/runtime trong Next.js App Router.`,
            suggestion: `Thêm \`'use client';\` ở dòng đầu file hoặc tách phần tương tác dùng \`${calleeName}\` sang một Client Component con.`,
            codeSnippet: snippetAt(contentLines, ln),
            decision: 'pending',
            verified: true,
            confidence: 1.0,
          });
        }
      }

      // Check `.map((item, idx) => ...)`, `.flatMap((item, idx) => ...)`, and `Array.from(items, (item, idx) => ...)`
      let mapCallback: ts.ArrowFunction | ts.FunctionExpression | null = null;
      let isStaticSkeleton = false;
      let cbArgIndex = -1;

      if (
        ts.isPropertyAccessExpression(node.expression) &&
        (node.expression.name.text === 'map' || node.expression.name.text === 'flatMap') &&
        node.arguments.length >= 1
      ) {
        const cb = unwrapExpression(node.arguments[0]);
        if (ts.isArrowFunction(cb) || ts.isFunctionExpression(cb)) {
          mapCallback = cb;
          cbArgIndex = 0;
          isStaticSkeleton = isStaticSkeletonCollection(node.expression.expression);
        }
      } else if (
        ts.isPropertyAccessExpression(node.expression) &&
        ts.isIdentifier(node.expression.expression) &&
        node.expression.expression.text === 'Array' &&
        node.expression.name.text === 'from' &&
        node.arguments.length >= 2
      ) {
        const cb = unwrapExpression(node.arguments[1]);
        if (ts.isArrowFunction(cb) || ts.isFunctionExpression(cb)) {
          mapCallback = cb;
          cbArgIndex = 1;
          const arg0 = unwrapExpression(node.arguments[0]);
          isStaticSkeleton =
            ts.isObjectLiteralExpression(arg0) &&
            arg0.properties.some(
              (p) =>
                (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) &&
                ts.isIdentifier(p.name) &&
                p.name.text === 'length',
            );
        }
      }

      if (mapCallback) {
        const prevActive = new Set(activeMapIndexParams);
        const nextActive = new Set(activeMapIndexParams);

        // Handle lexical shadowing: parameter 0 (item value) shadows any outer index param of same name!
        if (mapCallback.parameters.length >= 1) {
          const shadowed = new Set<string>();
          collectBindingNames(mapCallback.parameters[0].name, shadowed);
          for (const s of shadowed) nextActive.delete(s);
        }
        // Any 3rd parameter (array) also shadows
        if (mapCallback.parameters.length >= 3) {
          const shadowed = new Set<string>();
          collectBindingNames(mapCallback.parameters[2].name, shadowed);
          for (const s of shadowed) nextActive.delete(s);
        }

        // Register 2nd parameter as active index param (unless static skeleton)
        if (
          mapCallback.parameters.length >= 2 &&
          ts.isIdentifier(mapCallback.parameters[1].name)
        ) {
          const idxParam = mapCallback.parameters[1].name.text;
          if (isStaticSkeleton) {
            nextActive.delete(idxParam);
          } else {
            nextActive.add(idxParam);
          }
        }

        activeMapIndexParams = nextActive;
        ts.forEachChild(mapCallback.body, visit);
        activeMapIndexParams = prevActive;

        // Visit receiver & non-callback arguments outside the callback scope
        if (ts.isPropertyAccessExpression(node.expression)) {
          visit(node.expression.expression);
        }
        for (let i = 0; i < node.arguments.length; i++) {
          if (i !== cbArgIndex) visit(node.arguments[i]);
        }
        return;
      }
    }

    // 3. nextjs-client-server-boundary: Server Component accessing browser globals (window/document/etc.)
    if (
      isNextServerComponent &&
      ts.isIdentifier(node) &&
      BROWSER_ONLY_GLOBALS.has(node.text) &&
      isRuntimeGlobalIdentifierUse(node, sf)
    ) {
      const span = nodeLineSpan(sf, node);
      if (rangeHasAddedLine(addedLines, span.start, span.end)) {
        const ln = firstAddedLineInRange(addedLines, span.start, span.end);
        pushUnique({
          id: `fs-next-rsc-browser-${runId}-${normPath}-${ln}`,
          runId,
          unitId,
          filePath: normPath,
          line: ln,
          side: 'RIGHT',
          category: 'ast',
          severity: 'high',
          source: 'ast-100',
          ruleId: 'nextjs-client-server-boundary',
          ruleName: 'Next.js Client/Server Boundary Violation',
          title: `Server Component truy cập browser global \`${node.text}\` mà thiếu \`'use client'\``,
          message: `Biến trình duyệt \`${node.text}\` không tồn tại trên Node.js server trong Next.js Server Component và sẽ gây \`ReferenceError\`.`,
          suggestion: `Chuyển đoạn code dùng \`${node.text}\` vào Client Component có \`'use client'\` bên trong \`useEffect\`.`,
          codeSnippet: snippetAt(contentLines, ln),
          decision: 'pending',
          verified: true,
          confidence: 1.0,
        });
      }
    }

    // 4. react-dangerously-set-innerhtml (attribute & JSX spread) & react-index-as-key
    if (ts.isJsxSpreadAttribute(node)) {
      const spreadExpr = unwrapExpression(node.expression);
      const spreadObj = ts.isObjectLiteralExpression(spreadExpr)
        ? spreadExpr
        : ts.isIdentifier(spreadExpr)
          ? (() => {
              const init = findLocalVarInitializer(spreadExpr.text, node, sf);
              return init && ts.isObjectLiteralExpression(init) ? init : null;
            })()
          : null;
      if (spreadObj) {
        for (const prop of spreadObj.properties) {
          let dangerExpr: ts.Expression | null = null;
          if (ts.isPropertyAssignment(prop)) {
            const pName = ts.isIdentifier(prop.name)
              ? prop.name.text
              : ts.isStringLiteral(prop.name)
                ? prop.name.text
                : '';
            if (pName === 'dangerouslySetInnerHTML') {
              dangerExpr = unwrapExpression(prop.initializer);
            }
          } else if (
            ts.isShorthandPropertyAssignment(prop) &&
            prop.name.text === 'dangerouslySetInnerHTML'
          ) {
            dangerExpr = prop.name;
          }
          if (dangerExpr) {
            const openingEl = node.parent?.parent;
            const elCtx =
              openingEl &&
              (ts.isJsxOpeningElement(openingEl) || ts.isJsxSelfClosingElement(openingEl))
                ? getJsxElementContext(openingEl, sf)
                : { isJsonLd: false };
            const htmlVal = ts.isObjectLiteralExpression(dangerExpr)
              ? extractHtmlPropFromObjectLiteral(dangerExpr)
              : dangerExpr;
            if (
              !htmlVal ||
              !isSafeDangerouslyHtmlValue(htmlVal, node, sf, sanitizerImports, elCtx)
            ) {
              emitDangerousHtmlFinding(node, Boolean(elCtx.tagName === 'script' && elCtx.isJsonLd));
            }
          }
        }
      }
    }

    if (ts.isJsxAttribute(node)) {
      const attrName = node.name.getText(sf);

      if (attrName === 'dangerouslySetInnerHTML') {
        if (!isSafeDangerouslySetInnerHtml(node, sf, sanitizerImports)) {
          const openingEl = node.parent?.parent;
          const elCtx =
            openingEl &&
            (ts.isJsxOpeningElement(openingEl) || ts.isJsxSelfClosingElement(openingEl))
              ? getJsxElementContext(openingEl, sf)
              : { isJsonLd: false };
          emitDangerousHtmlFinding(node, Boolean(elCtx.tagName === 'script' && elCtx.isJsonLd));
        }
      } else if (
        attrName === 'key' &&
        activeMapIndexParams.size > 0 &&
        node.initializer &&
        ts.isJsxExpression(node.initializer) &&
        node.initializer.expression
      ) {
        const keyExpr = node.initializer.expression;
        let matchedIdx: string | undefined;
        for (const idxName of activeMapIndexParams) {
          if (isExpressionPureIndexKey(keyExpr, idxName)) {
            matchedIdx = idxName;
            break;
          }
        }
        if (matchedIdx) {
          const span = nodeLineSpan(sf, node);
          if (rangeHasAddedLine(addedLines, span.start, span.end)) {
            const ln = firstAddedLineInRange(addedLines, span.start, span.end);
            pushUnique({
              id: `fs-react-index-key-${runId}-${normPath}-${ln}`,
              runId,
              unitId,
              filePath: normPath,
              line: ln,
              side: 'RIGHT',
              category: 'ast',
              severity: 'medium',
              source: 'ast-100',
              ruleId: 'react-index-as-key',
              ruleName: 'React Array Index as JSX Key',
              title: `Dùng chỉ số mảng \`${matchedIdx}\` làm React \`key\``,
              message: `Sử dụng array index \`${matchedIdx}\` cho prop \`key\` trong \`.map()\` gây sai lệch state và re-render DOM không ổn định khi danh sách thay đổi thứ tự hoặc thêm/xóa phần tử.`,
              suggestion:
                'Thay bằng khóa định danh duy nhất và ổn định từ dữ liệu (ví dụ: `key={item.id}`).',
              codeSnippet: snippetAt(contentLines, ln),
              decision: 'pending',
              verified: true,
              confidence: 1.0,
            });
          }
        }
      }
    }

    ts.forEachChild(node, visit);
  };

  visit(sf);
}

// ============================================================================
// NestJS / Express / Server Backend AST Checks
// ============================================================================

function splitIdentifierWords(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean)
    .map((w) => w.toLowerCase());
}

function hasAnyWord(name: string, wordSet: Set<string>): boolean {
  if (!name) return false;
  return splitIdentifierWords(name).some((w) => wordSet.has(w));
}

function collectIdentifierTypeHints(sf: ts.SourceFile): {
  dbTypedNames: Set<string>;
  nonSqlTypedNames: Set<string>;
} {
  const dbTypedNames = new Set<string>();
  const nonSqlTypedNames = new Set<string>();

  const recordType = (name: string, typeText: string): void => {
    if (!name || !typeText) return;
    if (NON_SQL_TYPE_ANNOTATION_RE.test(typeText)) {
      nonSqlTypedNames.add(name);
      return;
    }
    if (DB_TYPE_ANNOTATION_RE.test(typeText)) {
      dbTypedNames.add(name);
    }
  };

  const visit = (node: ts.Node): void => {
    if (ts.isParameter(node) && ts.isIdentifier(node.name) && node.type) {
      recordType(node.name.text, node.type.getText(sf));
    } else if (ts.isPropertyDeclaration(node) && ts.isIdentifier(node.name)) {
      if (node.type) {
        recordType(node.name.text, node.type.getText(sf));
      } else if (node.initializer) {
        const init = unwrapExpression(node.initializer);
        if (ts.isRegularExpressionLiteral(init)) {
          nonSqlTypedNames.add(node.name.text);
        } else if (ts.isNewExpression(init)) {
          const ctor = getCalleeName(init.expression) ?? '';
          recordType(node.name.text, ctor);
        }
      }
    } else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
      if (node.type) {
        recordType(node.name.text, node.type.getText(sf));
      } else if (node.initializer) {
        const init = unwrapExpression(node.initializer);
        if (ts.isRegularExpressionLiteral(init)) {
          nonSqlTypedNames.add(node.name.text);
        } else if (ts.isNewExpression(init)) {
          const ctor = getCalleeName(init.expression) ?? '';
          recordType(node.name.text, ctor);
        }
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  return { dbTypedNames, nonSqlTypedNames };
}

function isFunctionParamInScope(identName: string, fromNode: ts.Node): boolean {
  let cur: ts.Node | undefined = fromNode.parent;
  while (cur) {
    if (ts.isFunctionLike(cur)) {
      const bound = new Set<string>();
      for (const param of cur.parameters) {
        collectBindingNames(param.name, bound);
      }
      if (bound.has(identName)) return true;
    }
    cur = cur.parent;
  }
  return false;
}

function findEnclosingLoopInfo(node: ts.Node): { kind: string; loopNode: ts.Node } | null {
  let cur: ts.Node | undefined = node.parent;
  while (cur) {
    if (
      ts.isForStatement(cur) ||
      ts.isForOfStatement(cur) ||
      ts.isForInStatement(cur)
    ) {
      return { kind: 'for', loopNode: cur };
    }
    if (ts.isWhileStatement(cur) || ts.isDoStatement(cur)) {
      return { kind: 'while', loopNode: cur };
    }
    if (ts.isArrowFunction(cur) || ts.isFunctionExpression(cur)) {
      const parent = cur.parent;
      if (
        parent &&
        ts.isCallExpression(parent) &&
        ts.isPropertyAccessExpression(parent.expression) &&
        (parent.expression.name.text === 'forEach' ||
          parent.expression.name.text === 'reduce') &&
        parent.arguments[0] === cur
      ) {
        return { kind: `.${parent.expression.name.text}()`, loopNode: parent };
      }
      // Do not cross unrelated function boundaries
      return null;
    }
    if (
      ts.isMethodDeclaration(cur) ||
      ts.isFunctionDeclaration(cur) ||
      ts.isConstructorDeclaration(cur)
    ) {
      return null;
    }
    cur = cur.parent;
  }
  return null;
}

const RETRY_LOOP_HINT_RE = /\b(?:attempt|attempts|retry|retries|tries|maxRetries|maxAttempts|backoff)\b/i;

function statementExitsLoop(stmt: ts.Statement): boolean {
  if (ts.isBreakStatement(stmt) || ts.isReturnStatement(stmt)) {
    return true;
  }
  if (ts.isBlock(stmt)) {
    return stmt.statements.some((s) => statementExitsLoop(s));
  }
  return false;
}

function isRetryLoopAwait(
  awaitNode: ts.AwaitExpression,
  loopInfo: { kind: string; loopNode: ts.Node },
  sf: ts.SourceFile,
): boolean {
  if (loopInfo.kind !== 'for' && loopInfo.kind !== 'while') return false;

  // 1. Direct `return await ...` inside loop
  let cur: ts.Node = awaitNode;
  while (cur.parent && ts.isParenthesizedExpression(cur.parent)) {
    cur = cur.parent;
  }
  if (cur.parent && ts.isReturnStatement(cur.parent)) {
    return true;
  }

  // 2. `break`-style retry loop:
  //    `for (let attempt = 0; attempt < 3; attempt++) { try { res = await repo.findOneBy({ id }); break; } catch {} }`
  //    or `res = await repo.findOneBy({ id }); if (res) break;`
  let stmtNode: ts.Node | undefined = awaitNode;
  while (stmtNode && stmtNode !== loopInfo.loopNode && !ts.isStatement(stmtNode)) {
    stmtNode = stmtNode.parent;
  }
  if (stmtNode && stmtNode.parent && ts.isBlock(stmtNode.parent)) {
    const siblings = stmtNode.parent.statements;
    const idx = siblings.indexOf(stmtNode as ts.Statement);
    if (idx >= 0) {
      for (let i = idx + 1; i < siblings.length; i++) {
        const nextStmt = siblings[i];
        if (ts.isBreakStatement(nextStmt) || ts.isReturnStatement(nextStmt)) {
          return true;
        }
        if (
          ts.isIfStatement(nextStmt) &&
          statementExitsLoop(nextStmt.thenStatement) &&
          RETRY_LOOP_HINT_RE.test(stripCommentsFallback(loopInfo.loopNode.getText(sf)))
        ) {
          return true;
        }
      }
    }
  }

  // 3. Inside a `try { ... } catch { ... }` retry loop that exits via `break` / `return` in its `try` block
  let walk: ts.Node | undefined = awaitNode.parent;
  while (walk && walk !== loopInfo.loopNode) {
    if (ts.isTryStatement(walk) && nodeIsInside(awaitNode, walk.tryBlock)) {
      const hasTryLoopExit = walk.tryBlock.statements.some(
        (s) =>
          ts.isBreakStatement(s) ||
          ts.isReturnStatement(s) ||
          (ts.isIfStatement(s) && statementExitsLoop(s.thenStatement)),
      );
      if (hasTryLoopExit) return true;
    }
    walk = walk.parent;
  }

  return false;
}

function isCursorPaginationWhileLoop(loopNode: ts.Node, sf: ts.SourceFile): boolean {
  if (!ts.isWhileStatement(loopNode) && !ts.isDoStatement(loopNode)) return false;
  // Strip comments so `// load order after checking index` NEVER triggers pagination exemption!
  const codeOnly = stripCommentsFallback(loopNode.getText(sf));
  return CURSOR_PAGINATION_RE.test(codeOnly);
}

function callHasBatchInOperator(callNode: ts.CallExpression, sf: ts.SourceFile): boolean {
  if (callNode.arguments.length === 0) return false;
  const argsText = callNode.arguments.map((a) => printWithoutComments(a, sf)).join(' ');
  // TypeORM `In(chunk)` / `Any(chunk)`, Prisma `{ in: chunk }`, Mongoose `{ $in: chunk }`,
  // Sequelize `[Op.in]: chunk`, SQL `IN (...)`
  return /\b(?:In|Any)\s*\(|\b(?:in|\$in)\s*:|Op\.in\b|\bWHERE\b[\s\S]*\bIN\s*\(/i.test(argsText);
}

function isDbOrHttpCallExpression(
  expr: ts.Expression,
  sf: ts.SourceFile,
  typeHints?: { dbTypedNames: Set<string>; nonSqlTypedNames: Set<string> },
  dbHelperFnNames?: Set<string>,
): boolean {
  const unwrapped = unwrapExpression(expr);
  if (!ts.isCallExpression(unwrapped)) return false;

  const callee = unwrapExpression(unwrapped.expression);
  if (ts.isIdentifier(callee)) {
    if (callee.text === 'fetch' || callee.text === 'axios') return true;
    if (dbHelperFnNames && dbHelperFnNames.has(callee.text)) return true;
    return false;
  }

  if (ts.isPropertyAccessExpression(callee)) {
    const methodName = callee.name.text;

    // Never flag batch operations (createMany, insertMany, updateMany, bulkWrite, etc.) or chunked `In(chunk)` queries!
    if (N_PLUS_ONE_BATCH_METHODS.has(methodName) || methodName === 'whereIn') {
      return false;
    }
    if (callHasBatchInOperator(unwrapped, sf)) {
      return false;
    }

    const receiver = unwrapExpression(callee.expression);
    const receiverName = getCalleeName(receiver) ?? '';

    // 1. Check EXPLICIT DB/ORM/HTTP suffixes FIRST so `catalogRepo`, `tokenRepo`, `candidateRepo`,
    //    `assignmentRepo`, `auditLogRepo`, `orderModel` are NEVER wrongly exempted by non-DB words!
    if (
      N_PLUS_ONE_EXACT_RECEIVER_RE.test(receiverName) ||
      N_PLUS_ONE_SUFFIX_RECEIVER_RE.test(receiverName) ||
      (typeHints && typeHints.dbTypedNames.has(receiverName))
    ) {
      if (typeHints?.nonSqlTypedNames.has(receiverName)) return false;
      return N_PLUS_ONE_METHODS.has(methodName);
    }

    // 2. Nested Prisma / TypeORM / Knex delegate: `this.prisma.order.findUnique(...)`
    if (ts.isPropertyAccessExpression(receiver)) {
      const outerName = getCalleeName(receiver.expression) ?? '';
      if (
        N_PLUS_ONE_EXACT_RECEIVER_RE.test(outerName) ||
        N_PLUS_ONE_SUFFIX_RECEIVER_RE.test(outerName) ||
        (typeHints && typeHints.dbTypedNames.has(outerName))
      ) {
        if (typeHints?.nonSqlTypedNames.has(outerName)) return false;
        return N_PLUS_ONE_METHODS.has(methodName);
      }
    }

    // 3. Chained `this.knex('orders').where(...)` or `repo.createQueryBuilder(...).getOne()`
    if (ts.isCallExpression(receiver)) {
      const innerName = getCalleeName(receiver.expression) ?? '';
      if (
        innerName === 'createQueryBuilder' ||
        N_PLUS_ONE_EXACT_RECEIVER_RE.test(innerName) ||
        N_PLUS_ONE_SUFFIX_RECEIVER_RE.test(innerName)
      ) {
        return true;
      }
    }

    // 4. Exempt non-DB services & objects using proper word/camelCase boundaries!
    if (
      hasAnyWord(receiverName, NON_DB_SERVICE_WORDS) ||
      (typeHints && typeHints.nonSqlTypedNames.has(receiverName))
    ) {
      return false;
    }

    // 5. Generic `*Service` (non-excluded) counts as N+1 when calling a DB/HTTP-like method
    if (N_PLUS_ONE_SERVICE_RECEIVER_RE.test(receiverName)) {
      return N_PLUS_ONE_METHODS.has(methodName);
    }

    // 6. Calls to local class helper wrapping DB query (`this.loadOne(id)`)
    if (
      receiver.kind === ts.SyntaxKind.ThisKeyword &&
      dbHelperFnNames &&
      dbHelperFnNames.has(methodName)
    ) {
      return true;
    }

    // 7. Unknown receiver: ONLY flag unambiguous ORM methods (`findOneBy`, `findUnique`, `findById`, etc.),
    //    NEVER generic non-DB verbs like `widget.update()`, `plugin.load()`, `storage.remove()`, `job.execute()`!
    if (UNAMBIGUOUS_ORM_METHODS.has(methodName)) {
      return true;
    }
  }
  return false;
}

function collectLocalDbHelperFunctions(
  sf: ts.SourceFile,
  typeHints: { dbTypedNames: Set<string>; nonSqlTypedNames: Set<string> },
): Set<string> {
  const helpers = new Set<string>();
  const bodyHasDbCall = (body: ts.Node): boolean => {
    let found = false;
    const scan = (n: ts.Node): void => {
      if (found) return;
      if (ts.isCallExpression(n) && isDbOrHttpCallExpression(n, sf, typeHints)) {
        found = true;
        return;
      }
      ts.forEachChild(n, scan);
    };
    scan(body);
    return found;
  };

  const visit = (node: ts.Node): void => {
    if (ts.isFunctionDeclaration(node) && node.name && node.body) {
      if (bodyHasDbCall(node.body)) helpers.add(node.name.text);
    } else if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
    ) {
      if (bodyHasDbCall(node.initializer.body)) helpers.add(node.name.text);
    } else if (ts.isMethodDeclaration(node) && ts.isIdentifier(node.name) && node.body) {
      if (bodyHasDbCall(node.body)) helpers.add(node.name.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return helpers;
}

function hasValidationPipeDecoratorArg(args: readonly ts.Expression[], sf: ts.SourceFile): boolean {
  for (const arg of args) {
    const u = unwrapExpression(arg);
    if (ts.isNewExpression(u)) {
      const ctorName = getCalleeName(u.expression) ?? '';
      if (/pipe$/i.test(ctorName) || /(?:zod|joi|yup|valibot|schema|validat)/i.test(ctorName)) {
        return true;
      }
    } else if (ts.isIdentifier(u) || ts.isPropertyAccessExpression(u)) {
      const name = u.getText(sf);
      if (/pipe$/i.test(name) || /(?:zod|joi|yup|valibot|schema)/i.test(name)) {
        return true;
      }
    }
  }
  return false;
}

function hasSchemaValidationUsePipes(
  decs: Array<{ name: string; args: readonly ts.Expression[] }>,
  sf: ts.SourceFile,
): boolean {
  for (const dec of decs) {
    if (dec.name !== 'UsePipes') continue;
    for (const arg of dec.args) {
      const text = arg.getText(sf);
      if (/(?:zod|joi|yup|valibot|schema)/i.test(text)) {
        return true;
      }
    }
  }
  return false;
}

function isUnvalidatedBodyType(
  typeNode: ts.TypeNode | undefined,
  localNonClassTypes: Set<string>,
  typeOnlyImports: Set<string>,
): boolean {
  if (!typeNode) return true;

  if (ts.isParenthesizedTypeNode(typeNode)) {
    return isUnvalidatedBodyType(typeNode.type, localNonClassTypes, typeOnlyImports);
  }

  if (
    typeNode.kind === ts.SyntaxKind.AnyKeyword ||
    typeNode.kind === ts.SyntaxKind.UnknownKeyword ||
    typeNode.kind === ts.SyntaxKind.ObjectKeyword
  ) {
    return true;
  }

  if (ts.isTypeLiteralNode(typeNode) || ts.isIntersectionTypeNode(typeNode)) {
    return true;
  }

  if (ts.isArrayTypeNode(typeNode)) {
    return isUnvalidatedBodyType(typeNode.elementType, localNonClassTypes, typeOnlyImports);
  }

  if (ts.isUnionTypeNode(typeNode)) {
    const nonNull = typeNode.types.filter(
      (t) =>
        t.kind !== ts.SyntaxKind.NullKeyword &&
        t.kind !== ts.SyntaxKind.UndefinedKeyword &&
        !(ts.isLiteralTypeNode(t) && t.literal.kind === ts.SyntaxKind.NullKeyword),
    );
    // TypeScript erases union types to `Object` at runtime in `design:paramtypes`
    if (nonNull.length !== 1) return true;
    return isUnvalidatedBodyType(nonNull[0], localNonClassTypes, typeOnlyImports);
  }

  if (ts.isTypeReferenceNode(typeNode) && ts.isIdentifier(typeNode.typeName)) {
    const name = typeNode.typeName.text;
    if (ERASED_UTILITY_TYPES.has(name)) {
      return true;
    }
    if (localNonClassTypes.has(name) || typeOnlyImports.has(name)) {
      return true;
    }
    if (
      (name === 'Array' || name === 'ReadonlyArray') &&
      typeNode.typeArguments &&
      typeNode.typeArguments.length > 0
    ) {
      return isUnvalidatedBodyType(
        typeNode.typeArguments[0],
        localNonClassTypes,
        typeOnlyImports,
      );
    }
  }

  return false;
}

function isExplicitNonSqlReceiverExpr(
  recvExpr: ts.Expression,
  typeHints: { dbTypedNames: Set<string>; nonSqlTypedNames: Set<string> },
): boolean {
  const u = unwrapExpression(recvExpr);
  if (ts.isRegularExpressionLiteral(u)) return true;
  if (ts.isNewExpression(u) && getCalleeName(u.expression) === 'RegExp') return true;
  const recvName = getCalleeName(u) ?? '';
  if (!recvName) return false;
  if (typeHints.nonSqlTypedNames.has(recvName)) return true;
  // Explicit DB suffix (e.g. `auditLogRepo`, `searchRepo`, `eventDb`) is a DB receiver, not non-SQL!
  if (DB_RECEIVER_SUFFIX_RE.test(recvName) || DB_RECEIVER_EXACT_RE.test(recvName)) {
    return false;
  }
  return hasAnyWord(recvName, NON_SQL_RECEIVER_WORDS);
}

function isDbCallReceiver(
  callNode: ts.CallExpression,
  sf: ts.SourceFile,
  typeHints: { dbTypedNames: Set<string>; nonSqlTypedNames: Set<string> },
  fileImports: Map<string, FileImportBinding>,
): boolean {
  const callee = unwrapExpression(callNode.expression);

  // Standalone imported `literal(...)` from `'sequelize'` or `raw(...)` from `'knex'` / `'@prisma/client'`
  if (ts.isIdentifier(callee)) {
    const imp = fileImports.get(callee.text);
    if (
      imp &&
      /^(?:sequelize|@nestjs\/sequelize|knex|prisma|@prisma\/client|drizzle-orm|kysely)$/i.test(
        imp.moduleSpecifier,
      )
    ) {
      return true;
    }
    return false;
  }

  if (!ts.isPropertyAccessExpression(callee)) return false;

  const receiverExpr = unwrapExpression(callee.expression);
  if (isExplicitNonSqlReceiverExpr(receiverExpr, typeHints)) return false;

  const receiverName = getCalleeName(receiverExpr) ?? '';
  if (
    DB_RECEIVER_EXACT_RE.test(receiverName) ||
    DB_RECEIVER_SUFFIX_RE.test(receiverName) ||
    typeHints.dbTypedNames.has(receiverName)
  ) {
    return true;
  }

  // `client.query(...)` / `this.client.query(...)` ONLY when `client` isn't a non-SQL client AND
  // either file imports a SQL driver or argument contains a strong SQL statement (`SELECT ... FROM`)
  if (/^client$/i.test(receiverName)) {
    const hasSqlDriverImport = Array.from(fileImports.values()).some((imp) =>
      /^(?:pg|postgres|mysql|mysql2|sqlite3|better-sqlite3|knex|typeorm|sequelize|@prisma\/client|prisma|drizzle-orm|kysely)$/i.test(
        imp.moduleSpecifier,
      ),
    );
    if (hasSqlDriverImport) return true;
    const arg0 = callNode.arguments[0];
    if (arg0 && STRONG_SQL_STATEMENT_RE.test(printWithoutComments(arg0, sf))) {
      return true;
    }
  }

  // Knex table builder call: `this.knex('users').whereRaw(...)` / `knex('users').whereRaw(...)` / `db('users').whereRaw(...)`
  if (ts.isCallExpression(receiverExpr)) {
    const fnName = getCalleeName(receiverExpr.expression) ?? '';
    if (
      DB_RECEIVER_EXACT_RE.test(fnName) ||
      DB_RECEIVER_SUFFIX_RE.test(fnName) ||
      typeHints.dbTypedNames.has(fnName)
    ) {
      return true;
    }
  }

  // Chained QueryBuilder calls: `repo.createQueryBuilder('o').where(...).andWhere(...).orderBy(...)`
  const receiverText = receiverExpr.getText(sf);
  if (
    /\b(?:createQueryBuilder|queryBuilder|getRepository|getManager|entityManager|dataSource|queryRunner)\b/i.test(
      receiverText,
    )
  ) {
    return true;
  }

  // Walk chained `.where(...).andWhere(...).orderBy(...)` / `knex('users').select(...).whereRaw(...)`
  let cur: ts.Expression = receiverExpr;
  let hops = 0;
  while (ts.isCallExpression(cur) && hops < 6) {
    hops++;
    const innerCallee = unwrapExpression(cur.expression);
    if (ts.isPropertyAccessExpression(innerCallee)) {
      const m = innerCallee.name.text;
      if (
        m === 'createQueryBuilder' ||
        m === 'where' ||
        m === 'andWhere' ||
        m === 'orWhere' ||
        m === 'having' ||
        m === 'andHaving' ||
        m === 'orHaving' ||
        m === 'orderBy' ||
        m === 'addOrderBy' ||
        m === 'select' ||
        m === 'addSelect' ||
        m === 'from' ||
        m === 'table' ||
        m === 'join' ||
        m === 'leftJoin' ||
        m === 'innerJoin' ||
        m === 'whereRaw' ||
        m === 'knex'
      ) {
        if (!isExplicitNonSqlReceiverExpr(innerCallee.expression, typeHints)) {
          const rootName = getCalleeName(innerCallee.expression) ?? '';
          if (
            m === 'createQueryBuilder' ||
            DB_RECEIVER_EXACT_RE.test(rootName) ||
            DB_RECEIVER_SUFFIX_RE.test(rootName) ||
            typeHints.dbTypedNames.has(rootName)
          ) {
            return true;
          }
        }
      }
      cur = unwrapExpression(innerCallee.expression);
    } else if (ts.isIdentifier(innerCallee)) {
      if (
        DB_RECEIVER_EXACT_RE.test(innerCallee.text) ||
        DB_RECEIVER_SUFFIX_RE.test(innerCallee.text) ||
        typeHints.dbTypedNames.has(innerCallee.text)
      ) {
        return true;
      }
      break;
    } else {
      break;
    }
  }

  return false;
}

function isStaticConstantAliasExpr(
  expr: ts.Expression,
  fromNode: ts.Node,
  sf: ts.SourceFile,
): boolean {
  const u = unwrapExpression(expr);
  if (ts.isStringLiteral(u) || ts.isNoSubstitutionTemplateLiteral(u)) return true;

  // TypeORM idiomatic `qb.alias` or `this.alias` property access
  if (ts.isPropertyAccessExpression(u) && u.name.text === 'alias') {
    const obj = unwrapExpression(u.expression);
    if (obj.kind === ts.SyntaxKind.ThisKeyword) return true;
    const objName = getCalleeName(obj) ?? '';
    if (DB_RECEIVER_EXACT_RE.test(objName) || DB_RECEIVER_SUFFIX_RE.test(objName)) {
      return true;
    }
  }

  if (!ts.isIdentifier(u)) return false;
  const name = u.text;

  // NEVER trust function parameters — even if ALL_CAPS (`USER_COL`) or named `tableAlias`!
  if (isFunctionParamInScope(name, fromNode)) {
    return false;
  }

  // Local const initialized to a static string literal like `const alias = 'ord'` (with no dynamic reassignment)
  const { decl, reassignments } = findLocalVarDeclAndAssignments(name, fromNode, sf);
  if (decl) {
    if (reassignments.length > 0 || !decl.initializer) return false;
    const init = unwrapExpression(decl.initializer);
    return ts.isStringLiteral(init) || ts.isNoSubstitutionTemplateLiteral(init);
  }

  // Module-level or imported ALL_CAPS constant like `ORDER_ALIAS`
  if (/^[A-Z][A-Z0-9_]*$/.test(name)) return true;

  return false;
}

function isSafeDynamicParamPlaceholder(
  spanExpr: ts.Expression,
  prevChunk: string,
  secondArg: ts.Expression,
  callNode: ts.CallExpression,
  sf: ts.SourceFile,
): boolean {
  // Recognizes `const key = \`id_${idx}\`; qb.orWhere(\`o.id = :${key}\`, { [key]: id })`
  if (!prevChunk.trimEnd().endsWith(':')) return false;
  const u = unwrapExpression(spanExpr);
  if (!ts.isIdentifier(u)) return false;
  const keyName = u.text;
  if (isFunctionParamInScope(keyName, callNode)) return false;

  // Check if `secondArg` binds `[keyName]` as a computed property name
  if (ts.isObjectLiteralExpression(secondArg)) {
    for (const prop of secondArg.properties) {
      if (
        ts.isPropertyAssignment(prop) &&
        ts.isComputedPropertyName(prop.name) &&
        ts.isIdentifier(unwrapExpression(prop.name.expression)) &&
        (unwrapExpression(prop.name.expression) as ts.Identifier).text === keyName
      ) {
        return true;
      }
    }
  }
  return false;
}

function isSafeTypeOrmParameterizedWhere(
  callNode: ts.CallExpression,
  templateExpr: ts.TemplateExpression,
  sf: ts.SourceFile,
): boolean {
  // TypeORM `.where(sql, params)` / `.andWhere(sql, params)` / `.orWhere(sql, params)`
  if (callNode.arguments.length < 2) return false;
  const secondArg = unwrapExpression(callNode.arguments[1]);
  // Expect a parameters object (object literal or identifier)
  if (!ts.isObjectLiteralExpression(secondArg) && !ts.isIdentifier(secondArg)) {
    return false;
  }

  let prevChunk = templateExpr.head.text;
  let hasDynamicPlaceholder = false;
  for (const span of templateExpr.templateSpans) {
    const trimmedPrev = prevChunk.trimEnd();
    const nextChunk = span.literal.text;
    // If interpolated inside SQL single quotes `'${...}'` -> UNSAFE!
    if (trimmedPrev.endsWith("'") || nextChunk.trimStart().startsWith("'")) {
      return false;
    }
    if (isSafeDynamicParamPlaceholder(span.expression, prevChunk, secondArg, callNode, sf)) {
      hasDynamicPlaceholder = true;
      prevChunk = nextChunk;
      continue;
    }
    const isAlias = isStaticConstantAliasExpr(span.expression, callNode, sf);
    if (!isAlias) {
      return false;
    }
    prevChunk = nextChunk;
  }

  // Ensure the clause uses parameterized placeholders (`:param`) or safe unary checks (`IS NULL` / `IS NOT NULL`)
  const fullText = templateExpr.getText(sf);
  if (hasDynamicPlaceholder || /:\w+|\$\d+|\?|\bIS\s+(?:NOT\s+)?NULL\b/i.test(fullText)) {
    return true;
  }
  return false;
}

function isStaticStringOrLiteralExpr(expr: ts.Expression): boolean {
  const u = unwrapExpression(expr);
  if (ts.isStringLiteral(u) || ts.isNoSubstitutionTemplateLiteral(u) || ts.isNumericLiteral(u)) {
    return true;
  }
  if (ts.isBinaryExpression(u) && u.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    return isStaticStringOrLiteralExpr(u.left) && isStaticStringOrLiteralExpr(u.right);
  }
  return false;
}

function hasDynamicBinaryOperand(expr: ts.BinaryExpression): boolean {
  return !isStaticStringOrLiteralExpr(expr.left) || !isStaticStringOrLiteralExpr(expr.right);
}

function isUnsafePrismaRawCall(callNode: ts.CallExpression, sf: ts.SourceFile): boolean {
  const firstArg = callNode.arguments[0];
  if (!firstArg) return false;
  const u = unwrapExpression(firstArg);
  // Static parameterized `prisma.$queryRawUnsafe('SELECT * FROM users WHERE id = $1', id)` is SAFE!
  if (isStaticStringOrLiteralExpr(u)) return false;
  if (ts.isIdentifier(u)) {
    const { decl, reassignments } = findLocalVarDeclAndAssignments(u.text, callNode, sf);
    if (
      decl?.initializer &&
      reassignments.length === 0 &&
      isStaticStringOrLiteralExpr(unwrapExpression(decl.initializer))
    ) {
      return false;
    }
  }
  return true;
}

function isSqlConcatExpression(
  expr: ts.Expression,
  callNode: ts.CallExpression,
  calleeName: string,
  hasDbReceiver: boolean,
  sf: ts.SourceFile,
  depth = 0,
): boolean {
  // CRITICAL FP GUARD: ALWAYS require a verified SQL/DB receiver!
  // Eliminates FPs on `searchClient.query(...)`, `commandBus.execute(...)`, `redis.raw(...)`,
  // `re.exec(...)`, `jobRunner.execute(...)`, etc.
  if (!hasDbReceiver || depth > 4) return false;
  const unwrapped = unwrapExpression(expr);

  // 1. Template literal: `` `SELECT ... ${id}` ``
  if (ts.isTemplateExpression(unwrapped)) {
    if (unwrapped.templateSpans.length === 0) return false;
    const text = printWithoutComments(unwrapped, sf);

    // TypeORM `.where`/`.andWhere`/`.orWhere`/`.having`
    if (SQL_WHERE_METHODS.has(calleeName)) {
      if (isSafeTypeOrmParameterizedWhere(callNode, unwrapped, sf)) return false;
      return true;
    }

    // TypeORM `.orderBy(\`u.${sortCol}\`, 'DESC')` / `.addOrderBy(...)`
    if (SQL_ORDER_METHODS.has(calleeName)) {
      const allSafeAliases = unwrapped.templateSpans.every((span) =>
        isStaticConstantAliasExpr(span.expression, callNode, sf),
      );
      return !allSafeAliases;
    }

    // Explicit raw SQL sinks (`whereRaw`, `literal`, `unsafe`, `raw`) on verified DB receiver
    if (
      SQL_RAW_KNEX_METHODS.has(calleeName) ||
      calleeName === 'literal' ||
      calleeName === 'unsafe' ||
      calleeName === 'raw'
    ) {
      return true;
    }

    // SQLite `.all`/`.run`/`.get` require strong SQL statement syntax to avoid FPs on non-SQL `.get()`
    if (SQL_SQLITE_METHODS.has(calleeName)) {
      return STRONG_SQL_STATEMENT_RE.test(text);
    }

    // For `prepare` / `exec` / `query` / `execute` on verified DB receiver:
    if (SQL_KEYWORD_RE.test(text)) return true;
    if (/(?:=|>|<|\bIN\b|\bLIKE\b|\bLIMIT\b|\bOFFSET\b)/i.test(text)) {
      return true;
    }
    return false;
  }

  // 2. String concatenation with `+`
  if (
    ts.isBinaryExpression(unwrapped) &&
    unwrapped.operatorToken.kind === ts.SyntaxKind.PlusToken
  ) {
    if (!hasDynamicBinaryOperand(unwrapped)) return false;
    const text = printWithoutComments(unwrapped, sf);
    if (
      SQL_WHERE_METHODS.has(calleeName) ||
      SQL_RAW_KNEX_METHODS.has(calleeName) ||
      SQL_ORDER_METHODS.has(calleeName) ||
      calleeName === 'literal' ||
      calleeName === 'unsafe' ||
      calleeName === 'raw'
    ) {
      return true;
    }
    if (SQL_SQLITE_METHODS.has(calleeName)) {
      return STRONG_SQL_STATEMENT_RE.test(text);
    }
    return SQL_KEYWORD_RE.test(text);
  }

  // 3. String `.concat(...)`
  if (
    ts.isCallExpression(unwrapped) &&
    ts.isPropertyAccessExpression(unwrapExpression(unwrapped.expression)) &&
    (unwrapExpression(unwrapped.expression) as ts.PropertyAccessExpression).name.text === 'concat' &&
    unwrapped.arguments.length > 0
  ) {
    const hasDynamicArg = unwrapped.arguments.some((a) => !isStaticStringOrLiteralExpr(a));
    if (hasDynamicArg) {
      const text = printWithoutComments(unwrapped, sf);
      if (
        SQL_WHERE_METHODS.has(calleeName) ||
        SQL_RAW_KNEX_METHODS.has(calleeName) ||
        calleeName === 'literal' ||
        calleeName === 'unsafe' ||
        SQL_KEYWORD_RE.test(text)
      ) {
        return true;
      }
    }
  }

  // 4. `pg` query config object: `pool.query({ text: \`SELECT ... ${id}\`, values: [...] })`
  if (ts.isObjectLiteralExpression(unwrapped)) {
    for (const prop of unwrapped.properties) {
      if (ts.isPropertyAssignment(prop)) {
        const pName = ts.isIdentifier(prop.name)
          ? prop.name.text
          : ts.isStringLiteral(prop.name)
            ? prop.name.text
            : '';
        if (pName === 'text' || pName === 'sql' || pName === 'query') {
          if (
            isSqlConcatExpression(
              prop.initializer,
              callNode,
              calleeName,
              hasDbReceiver,
              sf,
              depth + 1,
            )
          ) {
            return true;
          }
        }
      }
    }
    return false;
  }

  // 5. Local variable holding interpolated or conditionally appended SQL:
  //    `let sql = 'SELECT * FROM orders WHERE 1=1'; if (filter) { sql += \` AND name = '${filter}'\`; } db.query(sql);`
  if (ts.isIdentifier(unwrapped)) {
    const { decl, reassignments } = findLocalVarDeclAndAssignments(unwrapped.text, callNode, sf);
    const localInit = decl?.initializer ? unwrapExpression(decl.initializer) : null;
    if (
      localInit &&
      isSqlConcatExpression(localInit, callNode, calleeName, hasDbReceiver, sf, depth + 1)
    ) {
      return true;
    }

    if (reassignments.length > 0) {
      let sawSqlInit = Boolean(
        localInit &&
          (SQL_KEYWORD_RE.test(printWithoutComments(localInit, sf)) ||
            SQL_WHERE_METHODS.has(calleeName) ||
            SQL_RAW_KNEX_METHODS.has(calleeName) ||
            calleeName === 'literal' ||
            calleeName === 'unsafe'),
      );
      let sawDynamicAppend = false;
      for (const rhs of reassignments) {
        if (!isStaticStringOrLiteralExpr(rhs)) {
          sawDynamicAppend = true;
        }
        if (SQL_KEYWORD_RE.test(printWithoutComments(rhs, sf))) {
          sawSqlInit = true;
        }
      }
      if (sawSqlInit && sawDynamicAppend) return true;
    }
  }

  return false;
}

function isPublicRouteExempt(
  controllerPrefix: string,
  methodRoute: string,
  httpMethod: string,
): boolean {
  const normalizedMethod = httpMethod.trim().toUpperCase();
  const cleanPrefix = controllerPrefix.trim().replace(/^\/+|\/+$/g, '').toLowerCase();
  const cleanMethod = methodRoute.trim().replace(/^\/+|\/+$/g, '').toLowerCase();

  const combined = [cleanPrefix, cleanMethod].filter(Boolean).join('/');
  const rawSegments = combined.split('/').filter(Boolean);

  // Strip leading `api` / `v1` / `v2` prefixes only
  let startIdx = 0;
  while (
    startIdx < rawSegments.length &&
    (rawSegments[startIdx] === 'api' || /^v\d+$/i.test(rawSegments[startIdx]))
  ) {
    startIdx++;
  }
  const pathSegments = rawSegments.slice(startIdx);
  if (pathSegments.length === 0) return false;

  // NEVER exempt sensitive/admin/resource prefixes (`admin/metrics`, `users/:id/reset-password`, `devices/:id/register`, etc.)
  if (pathSegments.some((s) => SENSITIVE_ROUTE_PREFIX_SEGMENTS.has(s))) {
    return false;
  }

  // NEVER exempt parameterized mutation routes (`@Delete('login/:userId')`, `@Delete(':id/refresh')`, `@Patch(':id/status')`, etc.)
  if (pathSegments.some((s) => s.startsWith(':') || s.startsWith('*'))) {
    return false;
  }

  // GET infra health endpoints (`@Get('health')`, `@Get('readyz')`, etc.)
  if (normalizedMethod === 'GET') {
    if (pathSegments.length === 1 && PUBLIC_GET_INFRA_SEGMENTS.has(pathSegments[0])) {
      return true;
    }
    return false;
  }

  // NEVER exempt DELETE, PUT, PATCH, or ALL mutation routes unless explicitly marked `@Public()`!
  if (normalizedMethod !== 'POST') {
    return false;
  }

  // For POST routes ONLY: exempt genuine unauthenticated auth entrypoints such as
  // `@Post('login')`, `@Post('signin')`, `@Post('register')`, `@Controller('auth') @Post('login')`.
  if (pathSegments.length === 1) {
    return PUBLIC_AUTH_POST_SEGMENTS.has(pathSegments[0]);
  }
  if (pathSegments.length === 2) {
    return (
      PUBLIC_AUTH_NAMESPACES.has(pathSegments[0]) &&
      PUBLIC_AUTH_POST_SEGMENTS.has(pathSegments[1])
    );
  }

  return false;
}

function runBackendRulesOnFile(opts: {
  sf: ts.SourceFile;
  normPath: string;
  unitId: string;
  runId: string;
  contentLines: string[];
  addedLines: Set<number>;
  profile: FileTechProfile;
  allowNestRules: boolean;
  allowExpressRules: boolean;
  allowSqlAndNPlusOne: boolean;
  hasGlobalAuthGuard: boolean;
  customAuthDecorators: Set<string>;
  findings: Finding[];
}): void {
  const {
    sf,
    normPath,
    unitId,
    runId,
    contentLines,
    addedLines,
    allowNestRules,
    allowExpressRules,
    allowSqlAndNPlusOne,
    hasGlobalAuthGuard,
    customAuthDecorators,
    findings,
  } = opts;

  const seenFindingKeys = new Set<string>();
  const pushUnique = (finding: Finding): void => {
    const key = `${finding.ruleId}|${finding.filePath}|${finding.line}`;
    if (seenFindingKeys.has(key)) return;
    seenFindingKeys.add(key);
    findings.push(finding);
  };

  const fileImports = collectFileImports(sf);
  const typeHints = collectIdentifierTypeHints(sf);

  // Pre-collect local `interface` / `type` aliases & `import type` symbols for `nestjs-unvalidated-body`
  const localNonClassTypes = new Set<string>();
  const typeOnlyImports = new Set<string>();
  for (const stmt of sf.statements) {
    if (ts.isInterfaceDeclaration(stmt)) {
      localNonClassTypes.add(stmt.name.text);
    } else if (ts.isTypeAliasDeclaration(stmt)) {
      localNonClassTypes.add(stmt.name.text);
    } else if (ts.isImportDeclaration(stmt) && stmt.importClause) {
      const clause = stmt.importClause;
      if (clause.isTypeOnly) {
        if (clause.name) typeOnlyImports.add(clause.name.text);
        if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
          for (const el of clause.namedBindings.elements) {
            typeOnlyImports.add(el.name.text);
          }
        }
      } else if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
        for (const el of clause.namedBindings.elements) {
          if (el.isTypeOnly) typeOnlyImports.add(el.name.text);
        }
      }
    }
  }

  // Pre-collect local helper functions that wrap DB/HTTP calls for N+1 detection
  const dbHelperFnNames = allowSqlAndNPlusOne ? collectLocalDbHelperFunctions(sf, typeHints) : new Set<string>();

  // Check if an Express/Fastify file registers router-level auth middleware (`router.use(requireAuth)` / `fastify.addHook('preHandler', requireAuth)`)
  const expressRoutersWithAuthUse = new Set<string>();
  if (allowExpressRules) {
    const scanExpressUse = (n: ts.Node): void => {
      if (
        ts.isCallExpression(n) &&
        ts.isPropertyAccessExpression(n.expression) &&
        (n.expression.name.text === 'use' || n.expression.name.text === 'addHook')
      ) {
        const recv = getCalleeName(n.expression.expression) ?? '';
        if (EXPRESS_ROUTER_NAMES_RE.test(recv)) {
          const argsText = n.arguments.map((a) => a.getText(sf)).join(' ');
          if (AUTH_GUARD_HINT_RE.test(argsText)) {
            expressRoutersWithAuthUse.add(recv);
          }
        }
      }
      ts.forEachChild(n, scanExpressUse);
    };
    scanExpressUse(sf);
  }

  const isAuthOrPublicDecorator = (dec: { name: string; args: readonly ts.Expression[] }): boolean => {
    if (NEST_PUBLIC_DECORATORS.has(dec.name)) return true;
    if (NEST_AUTH_DECORATORS.has(dec.name)) return true;
    if (customAuthDecorators.has(dec.name)) return true;
    if (dec.name === 'UseGuards') {
      return isAuthUseGuardsCall(dec.args, sf);
    }
    return false;
  };

  const emitNPlusOneFinding = (targetNode: ts.Node, loopLabel: string, isPromiseAllMap = false): void => {
    const span = nodeLineSpan(sf, targetNode);
    if (!rangeHasAddedLine(addedLines, span.start, span.end)) return;
    const ln = firstAddedLineInRange(addedLines, span.start, span.end);
    pushUnique({
      id: `fs-nest-n-plus-one-${runId}-${normPath}-${ln}`,
      runId,
      unitId,
      filePath: normPath,
      line: ln,
      side: 'RIGHT',
      category: 'ast',
      severity: 'high',
      source: 'ast-100',
      ruleId: 'nestjs-n-plus-one-loop',
      ruleName: 'Backend N+1 Query / Await Inside Loop',
      title: isPromiseAllMap
        ? `\`${loopLabel}\` phát sinh N truy vấn DB/API song song không gom batch (N+1 risk)`
        : `\`await\` gọi DB/API tuần tự bên trong vòng lặp \`${loopLabel}\` (N+1 risk)`,
      message: isPromiseAllMap
        ? `Dùng \`${loopLabel}\` để gọi truy vấn DB/repository từng phần tử một vẫn gây bài toán N+1 query và dễ làm cạn connection pool khi danh sách lớn.`
        : `Thực hiện \`await\` truy vấn DB/repository/HTTP bên trong vòng lặp \`${loopLabel}\` gây bài toán N+1 query, tăng độ trễ và dễ làm cạn connection pool.`,
      suggestion:
        'Gom batch query bằng `WHERE id IN (...)` / `findBy({ id: In(ids) })` / `createMany` thay vì truy vấn từng bản ghi một.',
      codeSnippet: snippetAt(contentLines, ln),
      decision: 'pending',
      verified: true,
      confidence: 1.0,
    });
  };

  const visit = (node: ts.Node): void => {
    // 1. nestjs-missing-auth-guard & nestjs-unvalidated-body on @Controller classes
    if (allowNestRules && ts.isClassDeclaration(node)) {
      const classDecs = getNodeDecorators(node)
        .map(getDecoratorInfo)
        .filter((d): d is NonNullable<typeof d> => d !== null);

      const controllerDec = classDecs.find((d) => d.name === 'Controller');
      if (controllerDec) {
        const controllerPrefix = extractFirstStringArg(controllerDec.args) ?? '';
        const controllerName = node.name?.text ?? '';
        const classProtectedOrExempt =
          hasGlobalAuthGuard || classDecs.some((d) => isAuthOrPublicDecorator(d));
        const classHasSchemaPipe = hasSchemaValidationUsePipes(classDecs, sf);

        for (const member of node.members) {
          if (!ts.isMethodDeclaration(member)) continue;
          const methodDecs = getNodeDecorators(member);
          const parsedMethodDecs = methodDecs
            .map((raw) => ({ raw, info: getDecoratorInfo(raw) }))
            .filter(
              (
                x,
              ): x is {
                raw: ts.Decorator;
                info: NonNullable<ReturnType<typeof getDecoratorInfo>>;
              } => x.info !== null,
            );

          const mutationDec = parsedMethodDecs.find((d) =>
            NEST_MUTATION_DECORATORS.has(d.info.name),
          );

          if (mutationDec && !classProtectedOrExempt) {
            const methodRoute = extractFirstStringArg(mutationDec.info.args) ?? '';
            const methodName = ts.isIdentifier(member.name) ? member.name.text : '';
            const httpVerb = mutationDec.info.name.toUpperCase();
            const methodProtectedOrExempt =
              parsedMethodDecs.some((d) => isAuthOrPublicDecorator(d.info)) ||
              isPublicRouteExempt(controllerPrefix, methodRoute, httpVerb);

            if (!methodProtectedOrExempt) {
              const span = nodeLineSpan(sf, member);
              if (rangeHasAddedLine(addedLines, span.start, span.end)) {
                const decLine = lineOfPos(sf, mutationDec.raw.getStart(sf));
                const ln = addedLines.has(decLine)
                  ? decLine
                  : firstAddedLineInRange(addedLines, span.start, span.end);
                const hasNonAuthGuardOnly =
                  parsedMethodDecs.some((d) => d.info.name === 'UseGuards') ||
                  classDecs.some((d) => d.name === 'UseGuards');
                pushUnique({
                  id: `fs-nest-auth-guard-${runId}-${normPath}-${ln}`,
                  runId,
                  unitId,
                  filePath: normPath,
                  line: ln,
                  side: 'RIGHT',
                  category: 'security',
                  severity: 'critical',
                  source: 'ast-100',
                  ruleId: 'nestjs-missing-auth-guard',
                  ruleName: 'NestJS Mutation Route Missing Auth Guard',
                  title: hasNonAuthGuardOnly
                    ? `Endpoint \`@${mutationDec.info.name}(${methodRoute ? `'${methodRoute}'` : ''})\` chỉ có guard không phải xác thực (thiếu Auth Guard)`
                    : `Endpoint \`@${mutationDec.info.name}(${methodRoute ? `'${methodRoute}'` : ''})\` thiếu \`@UseGuards(...)\``,
                  message: `Route thay đổi dữ liệu \`${controllerName || 'Controller'}.${methodName || 'handler'}()\` không có Auth Guard (hoặc global \`APP_GUARD\`) ở cấp class hoặc method và không được đánh dấu \`@Public()\`.`,
                  suggestion:
                    'Bổ sung `@UseGuards(JwtAuthGuard)` lên controller/method, đăng ký `APP_GUARD` toàn cục, hoặc đánh dấu `@Public()` nếu endpoint cố tình mở công khai.',
                  codeSnippet: snippetAt(contentLines, ln),
                  decision: 'pending',
                  verified: true,
                  confidence: 1.0,
                });
              }
            }
          }

          // nestjs-unvalidated-body on @Body() parameters
          const methodHasSchemaPipe =
            classHasSchemaPipe ||
            hasSchemaValidationUsePipes(
              parsedMethodDecs.map((d) => d.info),
              sf,
            );

          for (const param of member.parameters) {
            const paramDecs = getNodeDecorators(param)
              .map((raw) => ({ raw, info: getDecoratorInfo(raw) }))
              .filter(
                (
                  x,
                ): x is {
                  raw: ts.Decorator;
                  info: NonNullable<ReturnType<typeof getDecoratorInfo>>;
                } => x.info !== null,
              );
            const bodyDec = paramDecs.find((d) => d.info.name === 'Body');
            if (!bodyDec) continue;

            // Exempt explicit validation pipe passed to `@Body(new ZodValidationPipe(...))` or `@UsePipes(Zod...)`
            if (
              methodHasSchemaPipe ||
              hasValidationPipeDecoratorArg(bodyDec.info.args, sf)
            ) {
              continue;
            }

            // `@Body('field') field: string` with explicit field key + primitive type is acceptable
            const hasFieldKeyArg =
              bodyDec.info.args.length > 0 &&
              ts.isStringLiteral(unwrapExpression(bodyDec.info.args[0]));
            if (
              hasFieldKeyArg &&
              param.type &&
              (param.type.kind === ts.SyntaxKind.StringKeyword ||
                param.type.kind === ts.SyntaxKind.NumberKeyword ||
                param.type.kind === ts.SyntaxKind.BooleanKeyword)
            ) {
              continue;
            }

            if (isUnvalidatedBodyType(param.type, localNonClassTypes, typeOnlyImports)) {
              const span = nodeLineSpan(sf, param);
              if (rangeHasAddedLine(addedLines, span.start, span.end)) {
                const ln = firstAddedLineInRange(addedLines, span.start, span.end);
                const paramName = ts.isIdentifier(param.name) ? param.name.text : 'body';
                pushUnique({
                  id: `fs-nest-unvalidated-body-${runId}-${normPath}-${ln}`,
                  runId,
                  unitId,
                  filePath: normPath,
                  line: ln,
                  side: 'RIGHT',
                  category: 'ast',
                  severity: 'medium',
                  source: 'ast-100',
                  ruleId: 'nestjs-unvalidated-body',
                  ruleName: 'NestJS Unvalidated @Body() Payload',
                  title: `Tham số \`@Body() ${paramName}\` không dùng DTO class để validate`,
                  message: `\`@Body() ${paramName}\` đang khai báo kiểu \`${param.type ? param.type.getText(sf) : 'untyped'}\` bị xóa metadata lúc runtime nên NestJS \`ValidationPipe\` không thể validate payload.`,
                  suggestion:
                    'Định nghĩa DTO `class` kèm decorator `class-validator` (dùng `PartialType`/`OmitType` của `@nestjs/mapped-types` nếu cần kế thừa) hoặc truyền `new ZodValidationPipe(schema)` vào `@Body(...)`.',
                  codeSnippet: snippetAt(contentLines, ln),
                  decision: 'pending',
                  verified: true,
                  confidence: 1.0,
                });
              }
            }
          }
        }
      }
    }

    // 1b. Express / Fastify mutation routes missing auth middleware: `router.delete('/api/admin/users/:id', handler)`
    if (
      allowExpressRules &&
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.arguments.length === 2
    ) {
      const propName = node.expression.name.text.toLowerCase();
      const recvName = getCalleeName(node.expression.expression) ?? '';
      if (
        EXPRESS_MUTATION_METHODS.has(propName) &&
        EXPRESS_ROUTER_NAMES_RE.test(recvName) &&
        !expressRoutersWithAuthUse.has(recvName)
      ) {
        const rawRoute = extractFirstStringArg(node.arguments);
        const handlerArg = unwrapExpression(node.arguments[1]);
        const isHandlerExpr =
          ts.isArrowFunction(handlerArg) ||
          ts.isFunctionExpression(handlerArg) ||
          ts.isIdentifier(handlerArg) ||
          ts.isPropertyAccessExpression(handlerArg);
        if (
          rawRoute &&
          rawRoute.startsWith('/') &&
          isHandlerExpr &&
          !isPublicRouteExempt('', rawRoute, propName.toUpperCase())
        ) {
          const span = nodeLineSpan(sf, node);
          if (rangeHasAddedLine(addedLines, span.start, span.end)) {
            const ln = firstAddedLineInRange(addedLines, span.start, span.end);
            pushUnique({
              id: `fs-express-auth-guard-${runId}-${normPath}-${ln}`,
              runId,
              unitId,
              filePath: normPath,
              line: ln,
              side: 'RIGHT',
              category: 'security',
              severity: 'critical',
              source: 'ast-100',
              ruleId: 'nestjs-missing-auth-guard',
              ruleName: 'Backend Mutation Route Missing Auth Guard',
              title: `Express/Fastify route \`${propName.toUpperCase()} ${rawRoute}\` thiếu auth middleware`,
              message: `Route thay đổi dữ liệu \`${recvName}.${propName}('${rawRoute}', ...)\` không truyền auth middleware trước handler.`,
              suggestion:
                'Bổ sung middleware xác thực (ví dụ `requireAuth`) vào route hoặc gắn `router.use(requireAuth)` ở cấp router.',
              codeSnippet: snippetAt(contentLines, ln),
              decision: 'pending',
              verified: true,
              confidence: 1.0,
            });
          }
        }
      }
    }

    // 2. nestjs-raw-sql-interpolation
    if (allowSqlAndNPlusOne && ts.isCallExpression(node)) {
      const calleeName = getCalleeName(node.expression);
      const isUnsafePrisma = calleeName !== null && SQL_UNSAFE_METHODS.has(calleeName);
      const isQueryMethod = calleeName !== null && SQL_QUERY_METHODS.has(calleeName);

      if (isUnsafePrisma || isQueryMethod) {
        const firstArg = node.arguments[0];
        const hasDbReceiver = isDbCallReceiver(node, sf, typeHints, fileImports);
        const hasInterpolation = isUnsafePrisma
          ? hasDbReceiver && isUnsafePrismaRawCall(node, sf)
          : firstArg !== undefined &&
            calleeName !== null &&
            isSqlConcatExpression(firstArg, node, calleeName, hasDbReceiver, sf);

        if (hasInterpolation) {
          const span = nodeLineSpan(sf, node);
          if (rangeHasAddedLine(addedLines, span.start, span.end)) {
            const ln = firstAddedLineInRange(addedLines, span.start, span.end);
            pushUnique({
              id: `fs-nest-raw-sql-${runId}-${normPath}-${ln}`,
              runId,
              unitId,
              filePath: normPath,
              line: ln,
              side: 'RIGHT',
              category: 'security',
              severity: 'critical',
              source: 'ast-100',
              ruleId: 'nestjs-raw-sql-interpolation',
              ruleName: 'Backend Raw SQL Interpolation (SQL Injection)',
              title: isUnsafePrisma
                ? `Dùng \`${calleeName}()\` với chuỗi SQL động có nguy cơ SQL Injection`
                : `Nội suy chuỗi trực tiếp trong \`${calleeName}()\` có nguy cơ SQL Injection`,
              message:
                'Truy vấn SQL ghép chuỗi trực tiếp bằng template literal `${...}`, phép cộng `+`, hoặc `.concat()` (hoặc `$queryRawUnsafe`) khiến ứng dụng dễ bị tấn công SQL Injection.',
              suggestion:
                'Sử dụng parameterized query (`$1, $2` hoặc `:param` với params object/array) hoặc Prisma tagged template `prisma.$queryRaw\\`...\\``.',
              codeSnippet: snippetAt(contentLines, ln),
              decision: 'pending',
              verified: true,
              confidence: 1.0,
            });
          }
        }
      }
    }

    // 3a. nestjs-n-plus-one-loop via `Promise.all(ids.map(async id => repo.findOne(...)))`
    if (
      allowSqlAndNPlusOne &&
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(unwrapExpression(node.expression)) &&
      node.arguments.length >= 1
    ) {
      const pCallee = unwrapExpression(node.expression) as ts.PropertyAccessExpression;
      const pObj = unwrapExpression(pCallee.expression);
      const pMethod = pCallee.name.text;
      if (
        ts.isIdentifier(pObj) &&
        pObj.text === 'Promise' &&
        (pMethod === 'all' || pMethod === 'allSettled')
      ) {
        let arg0 = unwrapExpression(node.arguments[0]);
        if (ts.isIdentifier(arg0)) {
          const localInit = findLocalVarInitializer(arg0.text, node, sf);
          if (localInit) arg0 = localInit;
        }
        if (
          ts.isCallExpression(arg0) &&
          ts.isPropertyAccessExpression(unwrapExpression(arg0.expression)) &&
          (unwrapExpression(arg0.expression) as ts.PropertyAccessExpression).name.text === 'map' &&
          arg0.arguments.length >= 1
        ) {
          const cb = unwrapExpression(arg0.arguments[0]);
          if (ts.isArrowFunction(cb) || ts.isFunctionExpression(cb)) {
            let dbCallInMap: ts.CallExpression | null = null;
            const scanMapCb = (n: ts.Node): void => {
              if (dbCallInMap) return;
              if (
                ts.isCallExpression(n) &&
                isDbOrHttpCallExpression(n, sf, typeHints, dbHelperFnNames)
              ) {
                dbCallInMap = n;
                return;
              }
              if (n !== cb && ts.isFunctionLike(n)) return;
              ts.forEachChild(n, scanMapCb);
            };
            scanMapCb(cb.body);
            if (dbCallInMap) {
              emitNPlusOneFinding(dbCallInMap, `Promise.${pMethod}(...map(...))`, true);
            }
          }
        }
      }
    }

    // 3b. nestjs-n-plus-one-loop via `await` inside `for`/`while`/`.forEach`/`.reduce`
    if (allowSqlAndNPlusOne && ts.isAwaitExpression(node)) {
      const loopInfo = findEnclosingLoopInfo(node);
      if (
        loopInfo &&
        !isRetryLoopAwait(node, loopInfo, sf) &&
        !isCursorPaginationWhileLoop(loopInfo.loopNode, sf)
      ) {
        let isDbAwait = isDbOrHttpCallExpression(node.expression, sf, typeHints, dbHelperFnNames);

        // Support deferred await: `const p = repo.findOne(id); await p;` inside same loop
        if (!isDbAwait) {
          const awaited = unwrapExpression(node.expression);
          if (ts.isIdentifier(awaited)) {
            const init = findLocalVarInitializer(awaited.text, node, sf);
            if (
              init &&
              nodeIsInside(init, loopInfo.loopNode) &&
              isDbOrHttpCallExpression(init, sf, typeHints, dbHelperFnNames)
            ) {
              isDbAwait = true;
            }
          }
        }

        if (isDbAwait) {
          emitNPlusOneFinding(node, loopInfo.kind, false);
        }
      }
    }

    ts.forEachChild(node, visit);
  };

  visit(sf);
}

// ============================================================================
// Public Entrypoint: runFullStackAstRules
// ============================================================================

export function runFullStackAstRules(
  files: ParsedFileDiff[],
  runId: string,
  unitIdByFile: Map<string, string>,
  rulesOrOptions?: ReviewRule[] | FullStackAstRuleOptions | string,
  maybeRepoPath?: string,
): Finding[] {
  let rules: ReviewRule[] | undefined;
  let repoPath: string | undefined = maybeRepoPath;

  if (Array.isArray(rulesOrOptions)) {
    rules = rulesOrOptions;
  } else if (typeof rulesOrOptions === 'string') {
    repoPath = rulesOrOptions;
  } else if (rulesOrOptions && typeof rulesOrOptions === 'object') {
    rules = rulesOrOptions.rules;
    repoPath = rulesOrOptions.repoPath ?? repoPath;
  }

  const findings: Finding[] = [];
  const filesByPath = new Map<string, ParsedFileDiff>();
  const profilesByPath = new Map<string, FileTechProfile>();

  for (const file of files) {
    const normPath = normalizeFilePath(file.path);
    filesByPath.set(normPath, file);
    filesByPath.set(file.path, file);
    if (file.status !== 'deleted' && !file.isNoise && !file.isBinary) {
      profilesByPath.set(normPath, classifyFileTechStack(file));
    }
  }

  const stackCtx = detectRepoStackContext(files, profilesByPath, repoPath);
  const nestSecurityCtx = collectNestJsGlobalSecurityContext(files, stackCtx, repoPath);

  for (const file of files) {
    const normPath = normalizeFilePath(file.path);
    if (file.status === 'deleted' || file.isNoise || file.isBinary) continue;
    if (!TS_JS_FILE_RE.test(normPath) || TEST_FILE_RE.test(normPath)) continue;

    const profile = profilesByPath.get(normPath) ?? classifyFileTechStack(file);
    // Never run React/Next.js or NestJS rules on Angular files
    if (profile.isAngular) continue;

    const content = reconstructSourceWithLineNumbers(file);
    if (!content) continue;

    const lower = normPath.toLowerCase();
    const isJsx = JSX_FILE_RE.test(lower);
    const topDirective = detectTopLevelUseDirective(content);
    const isNextServerExecutionFile =
      NEXT_ROUTE_HANDLER_RE.test(normPath) || topDirective === 'server';
    const hasDbDriverImport = DB_DRIVER_IMPORT_RE.test(content);
    const hasNestImport = /(?:from|require\s*\()\s*['"]@nestjs\//.test(content);
    const hasExpressImport = /(?:from|require\s*\()\s*['"](?:express|fastify)['"]/.test(content);
    const hasReactImport =
      /(?:from|require\s*\()\s*['"](?:react(?:-dom|\/|['"])|next(?:\/|['"]))/.test(content) ||
      /\bimport\s+React\b/.test(content);

    // Stack-aware gating: when `package.json` manifest(s) exist in repo/PR, only run stack rules
    // for stacks actually declared in the repo/workspace OR explicitly imported by this file.
    const reactStackPresent =
      !stackCtx.hasPackageJsonManifest ||
      hasReactImport ||
      isStackDeclaredForFile(normPath, 'react', stackCtx) ||
      isStackDeclaredForFile(normPath, 'nextjs', stackCtx);

    const nestStackPresent =
      !stackCtx.hasPackageJsonManifest ||
      hasNestImport ||
      isStackDeclaredForFile(normPath, 'nestjs', stackCtx);

    const expressStackPresent =
      !stackCtx.hasPackageJsonManifest ||
      hasExpressImport ||
      isStackDeclaredForFile(normPath, 'express', stackCtx);

    const backendOrDbStackPresent =
      !stackCtx.hasPackageJsonManifest ||
      hasDbDriverImport ||
      hasNestImport ||
      hasExpressImport ||
      isNextServerExecutionFile ||
      isStackDeclaredForFile(normPath, 'sqlOrOrm', stackCtx) ||
      isStackDeclaredForFile(normPath, 'nestjs', stackCtx) ||
      isStackDeclaredForFile(normPath, 'express', stackCtx) ||
      (stackCtx.workspacesByStack.sqlOrOrm.size > 0 &&
        (BACKEND_DIR_RE.test(lower) || DB_HELPER_DIR_RE.test(lower)));

    const isClientOnlyReactFile =
      (isJsx || hasReactImport) && !isNextServerExecutionFile && !hasDbDriverImport;

    const shouldRunReactNext = (profile.isReact || profile.isNextJs) && reactStackPresent;
    const allowNestRules = profile.isNestJs && nestStackPresent;
    const allowExpressRules = profile.isExpress && expressStackPresent;
    const allowSqlAndNPlusOne =
      backendOrDbStackPresent &&
      !isClientOnlyReactFile &&
      (profile.isNestJs ||
        profile.isExpress ||
        isNextServerExecutionFile ||
        hasDbDriverImport ||
        BACKEND_DIR_RE.test(lower) ||
        DB_HELPER_DIR_RE.test(lower) ||
        !isJsx);

    const shouldRunBackend = allowNestRules || allowExpressRules || allowSqlAndNPlusOne;

    if (!shouldRunReactNext && !shouldRunBackend) {
      continue;
    }

    const contentLines = content.split('\n');
    const addedLines = getAddedLineSet(file, contentLines.length);
    if (addedLines.size === 0) continue;

    const scriptKind = isJsx ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
    const sf = ts.createSourceFile(normPath, content, ts.ScriptTarget.Latest, true, scriptKind);
    const unitId = unitIdByFile.get(file.path) ?? unitIdByFile.get(normPath) ?? normPath;

    if (shouldRunReactNext) {
      runReactNextRulesOnFile({
        sf,
        normPath,
        unitId,
        runId,
        contentLines,
        addedLines,
        profile,
        isNextActive: isNextJsActiveForFile(normPath, stackCtx),
        findings,
      });
    }

    if (shouldRunBackend) {
      runBackendRulesOnFile({
        sf,
        normPath,
        unitId,
        runId,
        contentLines,
        addedLines,
        profile,
        allowNestRules,
        allowExpressRules,
        allowSqlAndNPlusOne,
        hasGlobalAuthGuard: hasGlobalAuthGuardForFile(
          normPath,
          nestSecurityCtx.globalAuthGuardWorkspaces,
        ),
        customAuthDecorators: nestSecurityCtx.customAuthDecorators,
        findings,
      });
    }
  }

  const afterInlineIgnore = stripInlineIgnoredFindings(findings, filesByPath);
  return applyFullStackRuleGovernance(afterInlineIgnore, rules);
}
