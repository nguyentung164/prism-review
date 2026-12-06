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
} from '@prism/shared';
import {
  classifyFileTechStack,
  detectTechStacks,
  normalizeFilePath,
  reconstructSourceWithLineNumbers,
} from './fullstack-rules.js';

const TS_JS_EXT_RE = /\.(?:[cm]?[jt]sx?)$/i;
const JSX_EXT_RE = /\.[jt]sx$/i;
const TEST_FILE_RE = /\.(?:spec|test)\.[a-z0-9]+$/i;
const DTO_FILE_RE = /\.(?:dto|model|models|interface|interfaces|type|types|contract|contracts)\.ts$/i;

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

const EXPRESS_ROUTER_NAMES_RE = /^(?:app|router|apiRouter|v1Router|express|[a-zA-Z_$][\w$]*Router)$/i;
const HTTP_RECEIVER_RE =
  /^(?:http|httpClient|api|baseApi|apiClient|apiService|axios|client|restClient)$/i;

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
// DTO / Interface / Class Field Registry
// ============================================================================

interface DtoRegistry {
  fieldsByType: Map<string, Set<string>>;
  extendsByType: Map<string, string[]>;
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

function collectDtosFromSourceFile(sf: ts.SourceFile, registry: DtoRegistry): void {
  const addField = (typeName: string, fieldName: string): void => {
    let set = registry.fieldsByType.get(typeName);
    if (!set) {
      set = new Set<string>();
      registry.fieldsByType.set(typeName, set);
    }
    set.add(fieldName);
  };

  const addExtends = (typeName: string, baseName: string): void => {
    const list = registry.extendsByType.get(typeName) ?? [];
    if (!list.includes(baseName)) {
      list.push(baseName);
      registry.extendsByType.set(typeName, list);
    }
  };

  const visit = (node: ts.Node): void => {
    if (ts.isInterfaceDeclaration(node)) {
      const name = node.name.text;
      if (!registry.fieldsByType.has(name)) {
        registry.fieldsByType.set(name, new Set<string>());
      }
      for (const member of node.members) {
        if (ts.isPropertySignature(member)) {
          const prop = extractPropertyName(member.name);
          if (prop) addField(name, prop);
        }
      }
      if (node.heritageClauses) {
        for (const clause of node.heritageClauses) {
          for (const t of clause.types) {
            if (ts.isIdentifier(t.expression)) {
              addExtends(name, t.expression.text);
            }
          }
        }
      }
    } else if (ts.isClassDeclaration(node) && node.name) {
      const name = node.name.text;
      // Only register non-controller/non-service classes or classes with properties
      const decNames = getDecorators(node)
        .map(getDecoratorCall)
        .filter((d): d is NonNullable<typeof d> => d !== null)
        .map((d) => d.name);
      const isControllerOrModule = decNames.some(
        (d) => d === 'Controller' || d === 'Module' || d === 'Component' || d === 'NgModule',
      );
      if (!isControllerOrModule) {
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
            if (prop) addField(name, prop);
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
              }
            }
          }
        }
        if (node.heritageClauses) {
          for (const clause of node.heritageClauses) {
            for (const t of clause.types) {
              if (ts.isIdentifier(t.expression)) {
                addExtends(name, t.expression.text);
              }
            }
          }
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
          addExtends(name, t.typeName.text);
        }
      };
      collectTypeNode(node.type);
    }

    ts.forEachChild(node, visit);
  };

  visit(sf);
}

function resolveDtoFields(
  typeName: string,
  registry: DtoRegistry,
  visited = new Set<string>(),
): string[] {
  if (visited.has(typeName)) return [];
  visited.add(typeName);
  const out = new Set<string>(registry.fieldsByType.get(typeName) ?? []);
  for (const base of registry.extendsByType.get(typeName) ?? []) {
    for (const field of resolveDtoFields(base, registry, visited)) {
      out.add(field);
    }
  }
  return Array.from(out).sort();
}

function resolveTypeNodeToDto(
  typeNode: ts.TypeNode | undefined,
  registry: DtoRegistry,
): { typeName?: string; fields: string[] } {
  if (!typeNode) return { fields: [] };

  if (ts.isParenthesizedTypeNode(typeNode)) {
    return resolveTypeNodeToDto(typeNode.type, registry);
  }
  if (ts.isArrayTypeNode(typeNode)) {
    return resolveTypeNodeToDto(typeNode.elementType, registry);
  }
  if (ts.isTypeLiteralNode(typeNode)) {
    return { fields: Array.from(new Set(extractInlineTypeLiteralFields(typeNode))).sort() };
  }
  if (ts.isIntersectionTypeNode(typeNode)) {
    const merged = new Set<string>();
    let firstName: string | undefined;
    for (const sub of typeNode.types) {
      const resolved = resolveTypeNodeToDto(sub, registry);
      if (!firstName && resolved.typeName) firstName = resolved.typeName;
      for (const f of resolved.fields) merged.add(f);
    }
    return { typeName: firstName, fields: Array.from(merged).sort() };
  }
  if (ts.isUnionTypeNode(typeNode)) {
    // Unwrap `OrderDto | null | undefined`
    const nonNullTypes = typeNode.types.filter(
      (t) =>
        t.kind !== ts.SyntaxKind.NullKeyword &&
        t.kind !== ts.SyntaxKind.UndefinedKeyword &&
        !(ts.isLiteralTypeNode(t) && t.literal.kind === ts.SyntaxKind.NullKeyword),
    );
    if (nonNullTypes.length === 1) {
      return resolveTypeNodeToDto(nonNullTypes[0], registry);
    }
  }
  if (ts.isTypeReferenceNode(typeNode)) {
    const typeName = ts.isIdentifier(typeNode.typeName)
      ? typeNode.typeName.text
      : typeNode.typeName.getText();
    if (GENERIC_WRAPPER_TYPES.has(typeName) && typeNode.typeArguments && typeNode.typeArguments.length > 0) {
      return resolveTypeNodeToDto(typeNode.typeArguments[0], registry);
    }
    const fields = resolveDtoFields(typeName, registry);
    return { typeName, fields };
  }

  return { fields: [] };
}

function scanRepoDtoFiles(repoPath: string, registry: DtoRegistry, alreadyParsed: Set<string>): void {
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
          collectDtosFromSourceFile(sf, registry);
        } catch {
          // ignore unreadable files
        }
      }
    }
  };

  walk(repoPath, 0);
}

// ============================================================================
// Helper: Extract Return Fields / Object Keys / Destructured Fields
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

function inferReturnFieldsFromBlock(
  body: ts.Block | undefined,
  registry: DtoRegistry,
  serviceReturnByMethod: Map<string, { typeName?: string; fields: string[] }>,
): { typeName?: string; fields: string[] } {
  if (!body) return { fields: [] };
  let result: { typeName?: string; fields: string[] } = { fields: [] };

  const visit = (node: ts.Node): void => {
    if (result.fields.length > 0) return;
    if (ts.isReturnStatement(node) && node.expression) {
      let expr = node.expression;
      if (ts.isAwaitExpression(expr)) expr = expr.expression;
      if (ts.isAsExpression(expr)) {
        const resolved = resolveTypeNodeToDto(expr.type, registry);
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
          const fields = resolveDtoFields(clsName, registry);
          if (fields.length > 0) {
            result = { typeName: clsName, fields };
            return;
          }
        }
      } else if (ts.isCallExpression(u)) {
        const methodName = getCalleeName(u.expression);
        if (methodName && serviceReturnByMethod.has(methodName)) {
          result = serviceReturnByMethod.get(methodName)!;
          return;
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

function collectAccessedPropsOnIdentifier(scope: ts.Node, varName: string): string[] {
  const props = new Set<string>();
  const ignoredProps = new Set([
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
    'pipe',
    'subscribe',
    'map',
    'filter',
    'forEach',
    'length',
    'toString',
    'valueOf',
    'data',
  ]);

  const visit = (n: ts.Node): void => {
    if (
      ts.isPropertyAccessExpression(n) &&
      ts.isIdentifier(n.expression) &&
      n.expression.text === varName
    ) {
      const prop = n.name.text;
      if (!ignoredProps.has(prop)) {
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
  isFetch: boolean,
): { expectedType?: string; expectedFields: string[] } {
  // 1. Direct type argument on call: `this.http.post<OrderResponse>(...)` / `axios.post<OrderResponse>(...)`
  if (callNode.typeArguments && callNode.typeArguments.length > 0) {
    const resolved = resolveTypeNodeToDto(callNode.typeArguments[0], registry);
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
      const resolved = resolveTypeNodeToDto(p.type, registry);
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
      const resolved = resolveTypeNodeToDto(decl.type, registry);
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
        // Handle `const { data: { totalPrice, status } } = await axios.post(...)`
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
    // For `const res = await fetch(...)`, inspect subsequent `res.json()` statement in same block!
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
          // Check `(await res.json()) as OrderResponse` or `const data: OrderResponse = await res.json()`
          let cur: ts.Node = n;
          while (cur.parent) {
            const par = cur.parent;
            if (ts.isAwaitExpression(par) || ts.isParenthesizedExpression(par)) {
              cur = par;
              continue;
            }
            if (ts.isAsExpression(par)) {
              const resolved = resolveTypeNodeToDto(par.type, registry);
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
              const resolved = resolveTypeNodeToDto(jsonDecl.type, registry);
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

    // For `const res = await axios.post(...)`, check `res.data.<field>` or `const { ... } = res.data`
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
          dataProps.add(n.name.text);
        }
        ts.forEachChild(n, scanData);
      };
      scanData(enclosingBlock);
      if (dataProps.size > 0) {
        return { expectedFields: Array.from(dataProps).sort() };
      }
    }
  }

  // 4. Enclosing function explicit return type (`createOrder(): Observable<OrderResponse>` / `Promise<OrderResponse>`)
  if (enclosingFn?.type) {
    const resolved = resolveTypeNodeToDto(enclosingFn.type, registry);
    if (resolved.fields.length > 0 || resolved.typeName) {
      return { expectedType: resolved.typeName, expectedFields: resolved.fields };
    }
  }

  // 5. Chained `.subscribe((res) => { res.totalPrice ... })` or `.then((data) => { ... })`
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
          const resolved = resolveTypeNodeToDto(firstParam.type, registry);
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

function extractFetchMethod(optionsArg: ts.Expression | undefined): FullStackApiCall['method'] {
  if (!optionsArg) return 'GET';
  const u = unwrapExpr(optionsArg);
  if (!ts.isObjectLiteralExpression(u)) return 'GET';
  for (const prop of u.properties) {
    if (
      ts.isPropertyAssignment(prop) &&
      ts.isIdentifier(prop.name) &&
      prop.name.text === 'method'
    ) {
      const val = extractStringLiteral(prop.initializer)?.toUpperCase();
      if (val === 'GET' || val === 'POST' || val === 'PUT' || val === 'PATCH' || val === 'DELETE') {
        return val;
      }
    }
  }
  return 'GET';
}

// ============================================================================
// Main Entrypoint: analyzeFullStackMonorepo
// ============================================================================

export function analyzeFullStackMonorepo(
  files: ParsedFileDiff[],
  runId: string,
  unitIdByFile: Map<string, string>,
  repoPath?: string,
): { report: FullStackMonorepoReport; contractFindings: Finding[] } {
  const { detectedStacks, isMonorepo, stackFileCounts } = detectTechStacks(files);

  const registry: DtoRegistry = {
    fieldsByType: new Map(),
    extendsByType: new Map(),
  };

  interface ParsedEntry {
    file: ParsedFileDiff;
    normPath: string;
    sf: ts.SourceFile;
    profile: ReturnType<typeof classifyFileTechStack>;
  }

  const parsedEntries: ParsedEntry[] = [];
  const parsedPathSet = new Set<string>();

  for (const file of files) {
    if (file.status === 'deleted' || file.isNoise || file.isBinary) continue;
    const normPath = normalizeFilePath(file.path);
    if (!TS_JS_EXT_RE.test(normPath) || TEST_FILE_RE.test(normPath)) continue;

    const content = reconstructSourceWithLineNumbers(file);
    if (!content) continue;

    const scriptKind = JSX_EXT_RE.test(normPath) ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
    const sf = ts.createSourceFile(normPath, content, ts.ScriptTarget.Latest, true, scriptKind);
    const profile = classifyFileTechStack(file);

    collectDtosFromSourceFile(sf, registry);
    parsedEntries.push({ file, normPath, sf, profile });
    parsedPathSet.add(normPath);
  }

  // Optionally supplement DTO definitions from repo disk when available
  if (repoPath) {
    scanRepoDtoFiles(repoPath, registry, parsedPathSet);
  }

  // Build lightweight backend service method return-type map for controller delegation
  const serviceReturnByMethod = new Map<string, { typeName?: string; fields: string[] }>();
  for (const entry of parsedEntries) {
    if (!entry.profile.isNestJs && !entry.profile.isExpress) continue;
    const visitSvc = (node: ts.Node): void => {
      if (ts.isClassDeclaration(node)) {
        const decs = getDecorators(node)
          .map(getDecoratorCall)
          .filter((d): d is NonNullable<typeof d> => d !== null);
        if (decs.some((d) => d.name === 'Controller')) return;
        for (const member of node.members) {
          if (ts.isMethodDeclaration(member) && ts.isIdentifier(member.name)) {
            const mName = member.name.text;
            const resolved = resolveTypeNodeToDto(member.type, registry);
            if (resolved.fields.length > 0 || resolved.typeName) {
              serviceReturnByMethod.set(mName, resolved);
            }
          }
        }
      }
      ts.forEachChild(node, visitSvc);
    };
    visitSvc(entry.sf);
  }

  // 1. Extract Backend Endpoints (NestJS + Express)
  const endpoints: FullStackEndpoint[] = [];
  let endpointSeq = 0;

  for (const entry of parsedEntries) {
    if (!entry.profile.isNestJs && !entry.profile.isExpress) continue;
    const { sf, normPath } = entry;

    const visitBackend = (node: ts.Node): void => {
      // NestJS @Controller(...)
      if (ts.isClassDeclaration(node)) {
        const classDecs = getDecorators(node)
          .map(getDecoratorCall)
          .filter((d): d is NonNullable<typeof d> => d !== null);
        const ctrlDec = classDecs.find((d) => d.name === 'Controller');
        if (ctrlDec) {
          const controllerPrefix = extractStringLiteral(ctrlDec.args[0]) ?? '';
          const controllerName = node.name?.text ?? path.posix.basename(normPath);
          const classHasGuard = classDecs.some(
            (d) => d.name === 'UseGuards' || d.name === 'Auth',
          );

          for (const member of node.members) {
            if (!ts.isMethodDeclaration(member)) continue;
            const methodDecs = getDecorators(member)
              .map((raw) => ({ raw, call: getDecoratorCall(raw) }))
              .filter(
                (x): x is { raw: ts.Decorator; call: NonNullable<ReturnType<typeof getDecoratorCall>> } =>
                  x.call !== null,
              );

            const httpDec = methodDecs.find((d) => d.call.name in HTTP_NEST_DECORATORS);
            if (!httpDec) continue;

            const method = HTTP_NEST_DECORATORS[httpDec.call.name];
            const routeSuffix = extractStringLiteral(httpDec.call.args[0]) ?? '';
            const rawPath = joinRouteSegments(controllerPrefix, routeSuffix);
            const normalizedPath = normalizeApiPath(rawPath);
            const handlerName = ts.isIdentifier(member.name) ? member.name.text : 'handler';
            const hasAuthGuard =
              classHasGuard ||
              methodDecs.some((d) => d.call.name === 'UseGuards' || d.call.name === 'Auth');

            // Extract @Body() request DTO & fields
            let requestDto: string | undefined;
            let requestFields: string[] = [];
            for (const param of member.parameters) {
              const pDecs = getDecorators(param)
                .map(getDecoratorCall)
                .filter((d): d is NonNullable<typeof d> => d !== null);
              if (pDecs.some((d) => d.name === 'Body')) {
                const reqResolved = resolveTypeNodeToDto(param.type, registry);
                requestDto = reqResolved.typeName;
                requestFields = reqResolved.fields;
                break;
              }
            }

            // Extract response DTO & fields
            let resResolved = resolveTypeNodeToDto(member.type, registry);
            if (resResolved.fields.length === 0) {
              const bodyInferred = inferReturnFieldsFromBlock(
                member.body,
                registry,
                serviceReturnByMethod,
              );
              if (bodyInferred.fields.length > 0 || bodyInferred.typeName) {
                resResolved = {
                  typeName: resResolved.typeName ?? bodyInferred.typeName,
                  fields: bodyInferred.fields,
                };
              }
            }

            endpoints.push({
              id: `ep-${++endpointSeq}`,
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
          }
        }
      }

      // Express: router.get('/api/orders', ...) / app.post('/api/orders', ...)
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
            const hasAuthGuard = node.arguments.length >= 3;
            const handlerArg = unwrapExpr(node.arguments[node.arguments.length - 1]);
            let responseFields: string[] = [];
            if (ts.isArrowFunction(handlerArg) || ts.isFunctionExpression(handlerArg)) {
              // Scan handler for `res.json({ ... })` or `res.status(200).json({ ... })`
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

            endpoints.push({
              id: `ep-${++endpointSeq}`,
              method,
              normalizedPath: normalizeApiPath(rawRoute),
              rawPath: rawRoute,
              framework: 'express',
              controllerName: receiverName,
              handlerName: `${method} ${rawRoute}`,
              filePath: normPath,
              line: lineOfNode(sf, node),
              requestFields: [],
              responseFields,
              hasAuthGuard,
            });
          }
        }
      }

      ts.forEachChild(node, visitBackend);
    };

    visitBackend(sf);
  }

  // 2. Extract Frontend API Calls (Angular + React + Next.js)
  const frontendCalls: FullStackApiCall[] = [];
  let callSeq = 0;

  for (const entry of parsedEntries) {
    if (!entry.profile.isAngular && !entry.profile.isReact && !entry.profile.isNextJs) {
      continue;
    }
    const { sf, normPath, profile } = entry;
    const framework: FullStackApiCall['framework'] = profile.isAngular
      ? 'angular'
      : profile.isNextJs
        ? 'nextjs'
        : 'react';

    const visitFrontend = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        const callee = unwrapExpr(node.expression);

        // Case A: fetch(url, opts?)
        if (ts.isIdentifier(callee) && callee.text === 'fetch' && node.arguments.length >= 1) {
          const rawUrl = extractUrlFromExpr(node.arguments[0], sf);
          if (rawUrl && looksLikeApiUrl(rawUrl)) {
            const method = extractFetchMethod(node.arguments[1]);
            const expected = inferFrontendExpectedType(node, registry, true);
            frontendCalls.push({
              id: `call-${++callSeq}`,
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
          }
        }

        // Case B: this.http.post<T>(url, ...) / axios.post<T>(url, ...) / this.api.getPaged<T>(url)
        if (ts.isPropertyAccessExpression(callee) && node.arguments.length >= 1) {
          const methodKey = callee.name.text;
          const mappedMethod = HTTP_CLIENT_METHODS[methodKey];
          if (mappedMethod) {
            const receiverName = getCalleeName(callee.expression) ?? '';
            let method = mappedMethod;
            let urlArg: ts.Expression | undefined = node.arguments[0];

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
              }
            }

            const rawUrl = extractUrlFromExpr(urlArg, sf);
            if (rawUrl && (HTTP_RECEIVER_RE.test(receiverName) || looksLikeApiUrl(rawUrl))) {
              if (looksLikeApiUrl(rawUrl) || HTTP_RECEIVER_RE.test(receiverName)) {
                const expected = inferFrontendExpectedType(node, registry, false);
                frontendCalls.push({
                  id: `call-${++callSeq}`,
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
              }
            }
          }
        }
      }

      ts.forEachChild(node, visitFrontend);
    };

    visitFrontend(sf);
  }

  // 3. Match Frontend Calls <-> Backend Endpoints & Detect Contract Drift
  const bridges: FullStackContractBridge[] = [];
  const contractFindings: Finding[] = [];
  let bridgeSeq = 0;

  for (const call of frontendCalls) {
    const pathMatches = endpoints.filter((ep) => ep.normalizedPath === call.normalizedPath);

    if (pathMatches.length > 0) {
      const methodMatch = pathMatches.find(
        (ep) =>
          ep.method === call.method ||
          ep.method === 'ALL' ||
          call.method === 'REQUEST',
      );

      if (methodMatch) {
        // Exact path + method match -> verify DTO fields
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

        if (status === 'dto-drift') {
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
            suggestion: `Đồng bộ lại tên field giữa Frontend (\`${call.expectedType ?? call.callerName}\`) và Backend DTO (\`${methodMatch.responseDto ?? methodMatch.handlerName}\`) hoặc trích xuất shared contract interface vào package dùng chung.`,
            codeSnippet: `${call.method} ${call.rawPath} -> ${methodMatch.controllerName}.${methodMatch.handlerName}()`,
            decision: 'pending',
            verified: true,
            confidence: 1.0,
          });
        }
      } else {
        // Path matches but HTTP method mismatches!
        const primaryEndpoint = pathMatches[0];
        const availableMethods = Array.from(new Set(pathMatches.map((e) => e.method))).join(', ');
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
    } else if (endpoints.length > 0) {
      // Only flag missing-backend when backend controllers actually exist in the same monorepo/PR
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

  return { report, contractFindings };
}
