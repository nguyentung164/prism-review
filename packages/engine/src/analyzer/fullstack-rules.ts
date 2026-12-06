import ts from 'typescript';
import type {
  DetectedTechStack,
  Finding,
  ParsedFileDiff,
} from '@prism/shared';
import { stripInlineIgnoredFindings } from '../rules/loader.js';

export interface FileTechProfile {
  primary: DetectedTechStack | null;
  isAngular: boolean;
  isReact: boolean;
  isNextJs: boolean;
  isNestJs: boolean;
  isExpress: boolean;
}

const TEST_FILE_RE = /\.(?:spec|test)\.[a-z0-9]+$/i;
const TS_JS_FILE_RE = /\.(?:[cm]?[jt]sx?)$/i;
const JSX_FILE_RE = /\.[jt]sx$/i;

const BACKEND_DIR_RE =
  /(?:^|\/)(?:apps\/(?:api|backend|server)|packages\/(?:api|backend|server)|services\/|backend\/|server\/)/i;

const NEXT_APP_CONVENTION_RE =
  /(?:^|\/)(?:src\/)?app\/(?:.*\/)?(?:page|layout|loading|error|not-found|template|route|global-error|default)\.(?:tsx|jsx|ts|js)$/i;

const NEXT_APP_DIR_TSX_RE = /(?:^|\/)(?:src\/)?app\/.*\.(?:tsx|jsx)$/i;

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
]);

const BROWSER_ONLY_GLOBALS = new Set([
  'window',
  'document',
  'localStorage',
  'sessionStorage',
  'navigator',
]);

const PUBLIC_AUTH_EXEMPT_RE =
  /(?:^|[^a-z0-9])(auth|login|signin|sign-in|signup|sign-up|register|logout|refresh|forgot|reset-password|verify|health|healthz|ready|live|ping|status|metrics|webhook|webhooks|public|oauth|callback)(?:[^a-z0-9]|$)/i;

const NEST_MUTATION_DECORATORS = new Set(['Post', 'Put', 'Patch', 'Delete']);
const NEST_AUTH_OR_PUBLIC_DECORATORS = new Set([
  'UseGuards',
  'Public',
  'AllowAnonymous',
  'SkipAuth',
  'Auth',
  'Roles',
]);

const SQL_QUERY_METHODS = new Set(['query', 'execute', 'raw', 'where', 'andWhere', 'orWhere']);
const SQL_UNSAFE_METHODS = new Set(['$queryRawUnsafe', '$executeRawUnsafe']);
const SQL_KEYWORD_RE =
  /\b(?:SELECT|INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|TRUNCATE|WHERE|FROM|JOIN|VALUES|SET|ORDER\s+BY)\b/i;

const N_PLUS_ONE_RECEIVER_RE =
  /(?:repo|repository|prisma|db|database|entitymanager|manager|connection|pool|client|model|service|http|httpservice|axios|store|cache|redis|mongo|collection|knex|drizzle|dao|em)$/i;

const N_PLUS_ONE_METHODS = new Set([
  'find',
  'findOne',
  'findOneBy',
  'findOneOrFail',
  'findBy',
  'findMany',
  'findUnique',
  'findUniqueOrFail',
  'findFirst',
  'findFirstOrFail',
  'findAll',
  'findAndCount',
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

export function normalizeFilePath(filePath: string): string {
  return filePath.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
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

function getAddedLineSet(file: ParsedFileDiff, contentLineCount: number): Set<number> {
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

function getDecoratorInfo(decorator: ts.Decorator): { name: string; args: readonly ts.Expression[] } | null {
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

export function classifyFileTechStack(file: ParsedFileDiff): FileTechProfile {
  const normPath = normalizeFilePath(file.path);
  const lower = normPath.toLowerCase();
  const content = reconstructSourceWithLineNumbers(file) ?? '';

  const hasAngularImport =
    /(?:from|require\s*\()\s*['"]@angular\//.test(content);
  const hasNestImport =
    /(?:from|require\s*\()\s*['"]@nestjs\//.test(content);
  const hasExpressImport =
    /(?:from|require\s*\()\s*['"]express['"]/.test(content);
  const hasNextImport =
    /(?:from|require\s*\()\s*['"]next(?:\/|['"])/.test(content);
  const hasReactImport =
    /(?:from|require\s*\()\s*['"]react(?:-dom|\/|['"])/.test(content) ||
    /\bimport\s+React\b/.test(content);
  const hasUseDirective = /^\s*['"]use (?:client|server)['"]\s*;?/m.test(content);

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
    /@(?:Controller|UseGuards|Get|Post|Put|Patch|Delete|Body|Param|Query)\s*\(/.test(content) ||
    (/@Module\s*\(/.test(content) && !/@NgModule\s*\(/.test(content));
  const isNestPath =
    /\.(?:controller|resolver|gateway)(?:\.spec)?\.ts$/i.test(lower) ||
    (/\.module\.ts$/i.test(lower) && !/@NgModule\s*\(/.test(content) && (hasNestImport || /@Module\s*\(/.test(content) || BACKEND_DIR_RE.test(lower))) ||
    (BACKEND_DIR_RE.test(lower) &&
      /\.(?:service|dto|guard|interceptor|pipe|filter|entity|repository)\.ts$/i.test(lower));

  const isNestJs =
    !isAngular && !isJsx && (hasNestImport || hasNestDecorator || isNestPath);

  const hasExpressRoute =
    /\b(?:app|router)\.(?:get|post|put|patch|delete|all)\s*\(\s*['"`]\//.test(content) ||
    /\bexpress\s*\(\s*\)|\bexpress\.Router\s*\(/.test(content);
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
// React / Next.js AST Checks
// ============================================================================

function hasUseClientDirective(sf: ts.SourceFile): boolean {
  for (const stmt of sf.statements) {
    if (
      ts.isExpressionStatement(stmt) &&
      ts.isStringLiteral(stmt.expression)
    ) {
      if (stmt.expression.text === 'use client') return true;
      continue;
    }
    break;
  }
  return false;
}

function isServerOnlySpecifier(specifier: string): boolean {
  const cleaned = specifier.trim();
  if (SERVER_ONLY_MODULE_EXACT.has(cleaned)) return true;
  if (/^node:(?:fs|path|child_process|crypto|net|tls|dns|os|http|https|worker_threads)(?:\/|$)/.test(cleaned)) {
    return true;
  }
  if (/(?:^|\/)(?:prisma|db)(?:\.server)?$/i.test(cleaned)) return true;
  if (/\.server(?:\.[cm]?[jt]sx?)?$/i.test(cleaned)) return true;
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

  // If arrow function has concise expression body: `useEffect(() => setInterval(...), [])`
  if (!ts.isBlock(callback.body)) {
    const expr = unwrapExpression(callback.body);
    if (ts.isArrowFunction(expr) || ts.isFunctionExpression(expr)) {
      return null;
    }
    const text = expr.getText(sf);
    if (/\baddEventListener\s*\(/.test(text)) {
      return { resourceName: 'addEventListener', resourceLine };
    }
    if (/\bsetInterval\s*\(/.test(text)) {
      return { resourceName: 'setInterval', resourceLine };
    }
    if (/\bsetTimeout\s*\(/.test(text)) {
      return { resourceName: 'setTimeout', resourceLine };
    }
    if (/\bnew\s+(?:WebSocket|EventSource)\s*\(/.test(text)) {
      return { resourceName: 'WebSocket', resourceLine };
    }
    if (/\.subscribe\s*\(/.test(text)) {
      return { resourceName: '.subscribe()', resourceLine };
    }
    return null;
  }

  const recordResource = (name: string, node: ts.Node): void => {
    if (!resourceName) {
      resourceName = name;
      resourceLine = lineOfPos(sf, node.getStart(sf));
    }
  };

  // Scan top-level statements & nested expressions for cleanup returns (direct to callback) and resource setups
  const visit = (node: ts.Node, insideNestedFn: boolean): void => {
    if (!insideNestedFn && ts.isReturnStatement(node) && node.expression) {
      const retExpr = unwrapExpression(node.expression);
      // A cleanup return is a function, identifier referencing a cleanup fn, or call returning a disposer
      if (
        ts.isArrowFunction(retExpr) ||
        ts.isFunctionExpression(retExpr) ||
        ts.isIdentifier(retExpr) ||
        ts.isPropertyAccessExpression(retExpr) ||
        ts.isCallExpression(retExpr)
      ) {
        hasCleanupReturn = true;
      }
    }

    if (ts.isCallExpression(node)) {
      const callee = unwrapExpression(node.expression);
      if (ts.isIdentifier(callee)) {
        if (callee.text === 'setInterval') recordResource('setInterval', node);
        else if (callee.text === 'setTimeout') recordResource('setTimeout', node);
      } else if (ts.isPropertyAccessExpression(callee)) {
        const method = callee.name.text;
        if (method === 'addEventListener') recordResource('addEventListener', node);
        else if (method === 'setInterval') recordResource('setInterval', node);
        else if (method === 'setTimeout') recordResource('setTimeout', node);
        else if (method === 'subscribe') recordResource('.subscribe()', node);
      }
    } else if (ts.isNewExpression(node)) {
      const ctorName = getCalleeName(node.expression);
      if (ctorName === 'WebSocket' || ctorName === 'EventSource') {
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

function isSanitizedHtmlExpr(exprText: string): boolean {
  return /\b(?:DOMPurify|domPurify|purify)\s*\.\s*sanitize\s*\(|\bsanitize(?:Html|HTML|Markup|Content|RichText)?\s*\(|\bxss\s*\(/i.test(
    exprText,
  );
}

function isTypeofGuardForIdentifier(node: ts.Identifier): boolean {
  const parent = node.parent;
  if (!parent) return false;
  if (ts.isTypeOfExpression(parent)) return true;
  // Walk up to check enclosing `if (typeof window !== 'undefined')` guard
  let cur: ts.Node | undefined = parent;
  while (cur) {
    if (ts.isIfStatement(cur)) {
      const condText = cur.expression.getText();
      if (new RegExp(`typeof\\s+${node.text}\\s*!==?\\s*['"]undefined['"]`).test(condText)) {
        return true;
      }
    }
    if (ts.isConditionalExpression(cur)) {
      const condText = cur.condition.getText();
      if (new RegExp(`typeof\\s+${node.text}\\s*!==?\\s*['"]undefined['"]`).test(condText)) {
        return true;
      }
    }
    cur = cur.parent;
  }
  return false;
}

function isRuntimeGlobalIdentifierUse(node: ts.Identifier): boolean {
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
  if (ts.isImportSpecifier(parent) || ts.isImportClause(parent) || ts.isNamespaceImport(parent)) {
    return false;
  }
  if (ts.isExportSpecifier(parent)) return false;
  if (ts.isTypeReferenceNode(parent) || ts.isTypeQueryNode(parent)) return false;
  if (ts.isJsxAttribute(parent) && parent.name === node) return false;
  if (isTypeofGuardForIdentifier(node)) return false;
  return true;
}

function isExpressionPureIndexKey(expr: ts.Expression, indexName: string): boolean {
  const unwrapped = unwrapExpression(expr);
  if (ts.isIdentifier(unwrapped)) {
    return unwrapped.text === indexName;
  }
  if (ts.isTemplateExpression(unwrapped)) {
    if (unwrapped.templateSpans.length === 0) return false;
    return unwrapped.templateSpans.every((span) => {
      const inner = unwrapExpression(span.expression);
      return ts.isIdentifier(inner) && inner.text === indexName;
    });
  }
  if (
    ts.isBinaryExpression(unwrapped) &&
    unwrapped.operatorToken.kind === ts.SyntaxKind.PlusToken
  ) {
    const left = unwrapExpression(unwrapped.left);
    const right = unwrapExpression(unwrapped.right);
    const leftIsIdx = ts.isIdentifier(left) && left.text === indexName;
    const rightIsIdx = ts.isIdentifier(right) && right.text === indexName;
    const leftIsLit = ts.isStringLiteral(left) || ts.isNumericLiteral(left);
    const rightIsLit = ts.isStringLiteral(right) || ts.isNumericLiteral(right);
    return (leftIsIdx && rightIsLit) || (rightIsIdx && leftIsLit);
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
  findings: Finding[];
}): void {
  const { sf, normPath, unitId, runId, contentLines, addedLines, profile, findings } = opts;
  const hasUseClient = hasUseClientDirective(sf);
  const isNextServerComponent =
    !hasUseClient &&
    (profile.isNextJs || NEXT_APP_DIR_TSX_RE.test(normPath));

  const seenFindingKeys = new Set<string>();
  const pushUnique = (finding: Finding): void => {
    const key = `${finding.ruleId}|${finding.filePath}|${finding.line}`;
    if (seenFindingKeys.has(key)) return;
    seenFindingKeys.add(key);
    findings.push(finding);
  };

  const activeMapIndexParams: string[] = [];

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
          const span = nodeLineSpan(sf, node);
          if (rangeHasAddedLine(addedLines, span.start, span.end)) {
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
          }
        }
      }
    }

    // 2. react-useeffect-missing-cleanup & nextjs-client-server-boundary (hooks)
    if (ts.isCallExpression(node)) {
      const calleeName = getCalleeName(node.expression);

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

      // Check `.map((item, idx) => ...)` for react-index-as-key
      if (
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === 'map' &&
        node.arguments.length >= 1
      ) {
        const cb = unwrapExpression(node.arguments[0]);
        if (
          (ts.isArrowFunction(cb) || ts.isFunctionExpression(cb)) &&
          cb.parameters.length >= 2 &&
          ts.isIdentifier(cb.parameters[1].name)
        ) {
          const idxParam = cb.parameters[1].name.text;
          activeMapIndexParams.push(idxParam);
          ts.forEachChild(cb.body, visit);
          activeMapIndexParams.pop();
          // Also visit receiver & remaining arguments outside the callback
          visit(node.expression.expression);
          for (let i = 1; i < node.arguments.length; i++) {
            visit(node.arguments[i]);
          }
          return;
        }
      }
    }

    // 3. nextjs-client-server-boundary: Server Component accessing browser globals (window/document)
    if (
      isNextServerComponent &&
      ts.isIdentifier(node) &&
      BROWSER_ONLY_GLOBALS.has(node.text) &&
      isRuntimeGlobalIdentifierUse(node)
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

    // 4. react-dangerously-set-innerhtml & react-index-as-key
    if (ts.isJsxAttribute(node)) {
      const attrName = node.name.getText(sf);

      if (attrName === 'dangerouslySetInnerHTML') {
        const span = nodeLineSpan(sf, node);
        if (rangeHasAddedLine(addedLines, span.start, span.end)) {
          const initText = node.initializer ? node.initializer.getText(sf) : '';
          if (!isSanitizedHtmlExpr(initText)) {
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
              title: 'Sử dụng `dangerouslySetInnerHTML` không qua bộ lọc XSS (DOMPurify)',
              message:
                'Chèn HTML thô qua `dangerouslySetInnerHTML` mà không sanitize có thể dẫn đến lỗ hổng Cross-Site Scripting (XSS) nghiêm trọng.',
              suggestion:
                'Làm sạch HTML bằng `DOMPurify.sanitize(html)` trước khi truyền vào `dangerouslySetInnerHTML`, hoặc render bằng JSX an toàn.',
              codeSnippet: snippetAt(contentLines, ln),
              decision: 'pending',
              verified: true,
              confidence: 1.0,
            });
          }
        }
      } else if (
        attrName === 'key' &&
        activeMapIndexParams.length > 0 &&
        node.initializer &&
        ts.isJsxExpression(node.initializer) &&
        node.initializer.expression
      ) {
        const matchedIdx = activeMapIndexParams.find((idxName) =>
          isExpressionPureIndexKey(node.initializer && ts.isJsxExpression(node.initializer) ? node.initializer.expression! : ({} as ts.Expression), idxName),
        );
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
              suggestion: 'Thay bằng khóa định danh duy nhất và ổn định từ dữ liệu (ví dụ: `key={item.id}`).',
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
// NestJS / Express Backend AST Checks
// ============================================================================

function findEnclosingLoopKind(node: ts.Node): string | null {
  let cur: ts.Node | undefined = node.parent;
  while (cur) {
    if (
      ts.isForStatement(cur) ||
      ts.isForOfStatement(cur) ||
      ts.isForInStatement(cur)
    ) {
      return 'for';
    }
    if (ts.isWhileStatement(cur) || ts.isDoStatement(cur)) {
      return 'while';
    }
    if (ts.isArrowFunction(cur) || ts.isFunctionExpression(cur)) {
      const parent = cur.parent;
      if (
        parent &&
        ts.isCallExpression(parent) &&
        ts.isPropertyAccessExpression(parent.expression) &&
        parent.expression.name.text === 'forEach' &&
        parent.arguments[0] === cur
      ) {
        return '.forEach()';
      }
      // Do not cross unrelated function boundaries
      return null;
    }
    if (ts.isMethodDeclaration(cur) || ts.isFunctionDeclaration(cur) || ts.isConstructorDeclaration(cur)) {
      return null;
    }
    cur = cur.parent;
  }
  return null;
}

function isDbOrHttpCallExpression(expr: ts.Expression): boolean {
  const unwrapped = unwrapExpression(expr);
  if (!ts.isCallExpression(unwrapped)) return false;

  const callee = unwrapExpression(unwrapped.expression);
  if (ts.isIdentifier(callee)) {
    return callee.text === 'fetch' || callee.text === 'axios';
  }
  if (ts.isPropertyAccessExpression(callee)) {
    const methodName = callee.name.text;
    const receiver = unwrapExpression(callee.expression);
    const receiverName = getCalleeName(receiver) ?? '';

    if (N_PLUS_ONE_RECEIVER_RE.test(receiverName)) {
      return true;
    }
    // Nested prisma delegate: `this.prisma.order.findUnique(...)`
    if (ts.isPropertyAccessExpression(receiver)) {
      const outerName = getCalleeName(receiver.expression) ?? '';
      if (N_PLUS_ONE_RECEIVER_RE.test(outerName)) {
        return true;
      }
    }
    if (N_PLUS_ONE_METHODS.has(methodName)) {
      return true;
    }
  }
  return false;
}

function isUnvalidatedBodyType(typeNode: ts.TypeNode | undefined): boolean {
  if (!typeNode) return true;
  if (
    typeNode.kind === ts.SyntaxKind.AnyKeyword ||
    typeNode.kind === ts.SyntaxKind.UnknownKeyword ||
    typeNode.kind === ts.SyntaxKind.ObjectKeyword
  ) {
    return true;
  }
  if (ts.isTypeLiteralNode(typeNode)) {
    return true;
  }
  if (ts.isTypeReferenceNode(typeNode) && ts.isIdentifier(typeNode.typeName)) {
    const name = typeNode.typeName.text;
    if (name === 'Record' || name === 'Object' || name === 'any') {
      return true;
    }
  }
  return false;
}

function isSqlConcatExpression(expr: ts.Expression, sf: ts.SourceFile): boolean {
  const unwrapped = unwrapExpression(expr);
  if (ts.isTemplateExpression(unwrapped)) {
    return unwrapped.templateSpans.length > 0;
  }
  if (
    ts.isBinaryExpression(unwrapped) &&
    unwrapped.operatorToken.kind === ts.SyntaxKind.PlusToken
  ) {
    const text = unwrapped.getText(sf);
    return SQL_KEYWORD_RE.test(text);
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
  findings: Finding[];
}): void {
  const { sf, normPath, unitId, runId, contentLines, addedLines, findings } = opts;

  const seenFindingKeys = new Set<string>();
  const pushUnique = (finding: Finding): void => {
    const key = `${finding.ruleId}|${finding.filePath}|${finding.line}`;
    if (seenFindingKeys.has(key)) return;
    seenFindingKeys.add(key);
    findings.push(finding);
  };

  const visit = (node: ts.Node): void => {
    // 1. nestjs-missing-auth-guard & nestjs-unvalidated-body on @Controller classes
    if (ts.isClassDeclaration(node)) {
      const classDecs = getNodeDecorators(node)
        .map(getDecoratorInfo)
        .filter((d): d is NonNullable<typeof d> => d !== null);

      const controllerDec = classDecs.find((d) => d.name === 'Controller');
      if (controllerDec) {
        const controllerPrefix = extractFirstStringArg(controllerDec.args) ?? '';
        const controllerName = node.name?.text ?? '';
        const classProtectedOrExempt =
          classDecs.some((d) => NEST_AUTH_OR_PUBLIC_DECORATORS.has(d.name)) ||
          PUBLIC_AUTH_EXEMPT_RE.test(controllerPrefix) ||
          PUBLIC_AUTH_EXEMPT_RE.test(controllerName) ||
          PUBLIC_AUTH_EXEMPT_RE.test(normPath);

        for (const member of node.members) {
          if (!ts.isMethodDeclaration(member)) continue;
          const methodDecs = getNodeDecorators(member);
          const parsedMethodDecs = methodDecs
            .map((raw) => ({ raw, info: getDecoratorInfo(raw) }))
            .filter((x): x is { raw: ts.Decorator; info: NonNullable<ReturnType<typeof getDecoratorInfo>> } =>
              x.info !== null,
            );

          const mutationDec = parsedMethodDecs.find((d) =>
            NEST_MUTATION_DECORATORS.has(d.info.name),
          );

          if (mutationDec && !classProtectedOrExempt) {
            const methodRoute = extractFirstStringArg(mutationDec.info.args) ?? '';
            const methodName = ts.isIdentifier(member.name) ? member.name.text : '';
            const methodProtectedOrExempt =
              parsedMethodDecs.some((d) => NEST_AUTH_OR_PUBLIC_DECORATORS.has(d.info.name)) ||
              PUBLIC_AUTH_EXEMPT_RE.test(methodRoute) ||
              PUBLIC_AUTH_EXEMPT_RE.test(methodName);

            if (!methodProtectedOrExempt) {
              const span = nodeLineSpan(sf, member);
              if (rangeHasAddedLine(addedLines, span.start, span.end)) {
                const decLine = lineOfPos(sf, mutationDec.raw.getStart(sf));
                const ln = addedLines.has(decLine)
                  ? decLine
                  : firstAddedLineInRange(addedLines, span.start, span.end);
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
                  title: `Endpoint \`@${mutationDec.info.name}(${methodRoute ? `'${methodRoute}'` : ''})\` thiếu \`@UseGuards(...)\``,
                  message: `Route thay đổi dữ liệu \`${controllerName || 'Controller'}.${methodName || 'handler'}()\` không có \`@UseGuards(...)\` ở cấp class hoặc method và không được đánh dấu \`@Public()\`.`,
                  suggestion:
                    'Bổ sung `@UseGuards(JwtAuthGuard)` lên controller/method hoặc đánh dấu `@Public()` nếu endpoint cố tình mở công khai.',
                  codeSnippet: snippetAt(contentLines, ln),
                  decision: 'pending',
                  verified: true,
                  confidence: 1.0,
                });
              }
            }
          }

          // nestjs-unvalidated-body on @Body() parameters
          for (const param of member.parameters) {
            const paramDecs = getNodeDecorators(param)
              .map((raw) => ({ raw, info: getDecoratorInfo(raw) }))
              .filter((x): x is { raw: ts.Decorator; info: NonNullable<ReturnType<typeof getDecoratorInfo>> } =>
                x.info !== null,
              );
            const bodyDec = paramDecs.find((d) => d.info.name === 'Body');
            if (!bodyDec) continue;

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

            if (isUnvalidatedBodyType(param.type)) {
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
                  message: `\`@Body() ${paramName}\` đang khai báo kiểu \`${param.type ? param.type.getText(sf) : 'untyped'}\` nên NestJS \`ValidationPipe\` không thể validate payload tại runtime.`,
                  suggestion:
                    'Định nghĩa DTO class kèm decorator `class-validator` (ví dụ `CreateOrderDto`) và gắn kiểu cho `@Body() dto: CreateOrderDto`.',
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

    // 2. nestjs-raw-sql-interpolation
    if (ts.isCallExpression(node)) {
      const calleeName = getCalleeName(node.expression);
      const isUnsafePrisma = calleeName !== null && SQL_UNSAFE_METHODS.has(calleeName);
      const isQueryMethod = calleeName !== null && SQL_QUERY_METHODS.has(calleeName);

      if (isUnsafePrisma || isQueryMethod) {
        const firstArg = node.arguments[0];
        const hasInterpolation =
          isUnsafePrisma || (firstArg !== undefined && isSqlConcatExpression(firstArg, sf));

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
                ? `Dùng \`${calleeName}()\` có nguy cơ SQL Injection`
                : `Nội suy chuỗi trực tiếp trong \`${calleeName}()\` có nguy cơ SQL Injection`,
              message:
                'Truy vấn SQL ghép chuỗi trực tiếp bằng template literal `${...}` hoặc phép cộng `+` (hoặc `$queryRawUnsafe`) khiến ứng dụng dễ bị tấn công SQL Injection.',
              suggestion:
                'Sử dụng parameterized query (`$1, $2` với mảng params) hoặc Prisma tagged template `prisma.$queryRaw\\`...\\``.',
              codeSnippet: snippetAt(contentLines, ln),
              decision: 'pending',
              verified: true,
              confidence: 1.0,
            });
          }
        }
      }
    }

    // 3. nestjs-n-plus-one-loop
    if (ts.isAwaitExpression(node)) {
      const loopKind = findEnclosingLoopKind(node);
      if (loopKind && isDbOrHttpCallExpression(node.expression)) {
        const span = nodeLineSpan(sf, node);
        if (rangeHasAddedLine(addedLines, span.start, span.end)) {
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
            title: `\`await\` gọi DB/API tuần tự bên trong vòng lặp \`${loopKind}\` (N+1 risk)`,
            message: `Thực hiện \`await\` truy vấn DB/repository/HTTP bên trong vòng lặp \`${loopKind}\` gây bài toán N+1 query, tăng độ trễ và dễ làm cạn connection pool.`,
            suggestion:
              'Gom batch query bằng `WHERE id IN (...)` / `findBy({ id: In(ids) })` hoặc thực thi song song có giới hạn concurrency với `Promise.all`.',
            codeSnippet: snippetAt(contentLines, ln),
            decision: 'pending',
            verified: true,
            confidence: 1.0,
          });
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
): Finding[] {
  const findings: Finding[] = [];
  const filesByPath = new Map<string, ParsedFileDiff>();

  for (const file of files) {
    const normPath = normalizeFilePath(file.path);
    filesByPath.set(normPath, file);
    filesByPath.set(file.path, file);

    if (file.status === 'deleted' || file.isNoise || file.isBinary) continue;
    if (!TS_JS_FILE_RE.test(normPath) || TEST_FILE_RE.test(normPath)) continue;

    const profile = classifyFileTechStack(file);
    // Never run React/Next.js or NestJS rules on Angular files
    if (profile.isAngular) continue;
    if (!profile.isReact && !profile.isNextJs && !profile.isNestJs && !profile.isExpress) {
      continue;
    }

    const content = reconstructSourceWithLineNumbers(file);
    if (!content) continue;
    const contentLines = content.split('\n');
    const addedLines = getAddedLineSet(file, contentLines.length);
    if (addedLines.size === 0) continue;

    const scriptKind = JSX_FILE_RE.test(normPath) ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
    const sf = ts.createSourceFile(normPath, content, ts.ScriptTarget.Latest, true, scriptKind);
    const unitId = unitIdByFile.get(file.path) ?? unitIdByFile.get(normPath) ?? normPath;

    if (profile.isReact || profile.isNextJs) {
      runReactNextRulesOnFile({
        sf,
        normPath,
        unitId,
        runId,
        contentLines,
        addedLines,
        profile,
        findings,
      });
    } else if (profile.isNestJs || profile.isExpress) {
      runBackendRulesOnFile({
        sf,
        normPath,
        unitId,
        runId,
        contentLines,
        addedLines,
        findings,
      });
    }
  }

  return stripInlineIgnoredFindings(findings, filesByPath);
}
