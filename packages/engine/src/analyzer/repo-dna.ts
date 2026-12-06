import { execFile as execFileCb } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import ts from 'typescript';
import type {
  AssetKind,
  FolderRule,
  GoldenPatternProfile,
  RepoAsset,
  RepoDNA,
} from '@prism/shared';

const execFile = promisify(execFileCb);

const MAX_SCAN_FILES = 3000;
const SKIP_DIRS = new Set([
  'node_modules',
  'dist',
  '.git',
  '.angular',
  '.nx',
  'coverage',
  'build',
  'out',
  'generated',
  'tmp',
  '.cache',
]);

export function splitIdentifierTokens(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[^a-zA-Z0-9]+/)
    .map((t) => t.toLowerCase())
    .filter((t) => t.length > 1);
}

export function isSharedPath(relPath: string): boolean {
  const norm = relPath.replace(/\\/g, '/').toLowerCase();
  return /(^|\/)(shared|core|common|constants|utils|helpers|models|types|pipes|directives)(\/|$)/.test(
    norm,
  );
}

function hasExportModifier(node: ts.Node): boolean {
  if (!ts.canHaveModifiers(node)) return false;
  const mods = ts.getModifiers(node);
  return Boolean(mods?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
}

function unwrapExpression(expr: ts.Expression): ts.Expression {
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
  // Unwrap Object.freeze(...)
  if (
    ts.isCallExpression(cur) &&
    ts.isPropertyAccessExpression(cur.expression) &&
    cur.expression.name.text === 'freeze' &&
    cur.arguments.length === 1
  ) {
    return unwrapExpression(cur.arguments[0]);
  }
  return cur;
}

function extractLiteralsAndKeys(
  expr: ts.Expression,
  literalValues: Set<string>,
  keys: Set<string>,
  depth = 0,
): void {
  if (depth > 5) return;
  const unwrapped = unwrapExpression(expr);

  if (ts.isStringLiteral(unwrapped) || ts.isNoSubstitutionTemplateLiteral(unwrapped)) {
    const val = unwrapped.text.trim();
    if (val.length > 0 && val.length <= 120) {
      literalValues.add(val);
    }
    return;
  }

  if (ts.isRegularExpressionLiteral(unwrapped)) {
    const val = unwrapped.text.trim();
    if (val.length >= 4 && val.length <= 160) {
      literalValues.add(val);
    }
    return;
  }

  if (ts.isNumericLiteral(unwrapped)) {
    literalValues.add(unwrapped.text);
    return;
  }

  if (
    ts.isPrefixUnaryExpression(unwrapped) &&
    unwrapped.operator === ts.SyntaxKind.MinusToken &&
    ts.isNumericLiteral(unwrapped.operand)
  ) {
    literalValues.add(`-${unwrapped.operand.text}`);
    return;
  }

  if (ts.isArrayLiteralExpression(unwrapped)) {
    for (const el of unwrapped.elements) {
      if (ts.isExpression(el)) {
        extractLiteralsAndKeys(el, literalValues, keys, depth + 1);
      }
    }
    return;
  }

  if (ts.isObjectLiteralExpression(unwrapped)) {
    for (const prop of unwrapped.properties) {
      if (ts.isPropertyAssignment(prop)) {
        const keyText = prop.name.getText().replace(/^['"`]|['"`]$/g, '');
        if (keyText) keys.add(keyText);
        extractLiteralsAndKeys(prop.initializer, literalValues, keys, depth + 1);
      } else if (ts.isShorthandPropertyAssignment(prop)) {
        keys.add(prop.name.text);
      }
    }
  }
}

function extractUnionStringLiterals(typeNode: ts.TypeNode, literalValues: Set<string>): void {
  if (ts.isLiteralTypeNode(typeNode)) {
    if (ts.isStringLiteral(typeNode.literal) || ts.isNoSubstitutionTemplateLiteral(typeNode.literal)) {
      const val = typeNode.literal.text.trim();
      if (val) literalValues.add(val);
    } else if (ts.isNumericLiteral(typeNode.literal)) {
      literalValues.add(typeNode.literal.text);
    }
  } else if (ts.isUnionTypeNode(typeNode)) {
    for (const t of typeNode.types) {
      extractUnionStringLiterals(t, literalValues);
    }
  } else if (ts.isParenthesizedTypeNode(typeNode)) {
    extractUnionStringLiterals(typeNode.type, literalValues);
  }
}

function extractTypeMemberNames(typeNode: ts.TypeNode, keys: Set<string>): void {
  if (ts.isTypeLiteralNode(typeNode)) {
    for (const member of typeNode.members) {
      if ((ts.isPropertySignature(member) || ts.isMethodSignature(member)) && member.name) {
        keys.add(member.name.getText().replace(/^['"`]|['"`]$/g, ''));
      }
    }
  } else if (ts.isIntersectionTypeNode(typeNode)) {
    for (const t of typeNode.types) {
      extractTypeMemberNames(t, keys);
    }
  }
}

function getDecoratorMeta(
  cls: ts.ClassDeclaration,
  isAngular19Plus = true,
): {
  kind: AssetKind | null;
  selector?: string;
  onPush: boolean;
  standalone: boolean;
} {
  if (!ts.canHaveDecorators(cls)) {
    return { kind: null, onPush: false, standalone: false };
  }
  const decorators = ts.getDecorators(cls) ?? [];
  for (const dec of decorators) {
    if (!ts.isCallExpression(dec.expression)) continue;
    const decName = dec.expression.expression.getText();
    const arg = dec.expression.arguments[0];
    const argObj = arg && ts.isObjectLiteralExpression(arg) ? arg : undefined;

    const getStringProp = (propName: string): string | undefined => {
      if (!argObj) return undefined;
      for (const p of argObj.properties) {
        if (ts.isPropertyAssignment(p) && p.name.getText().replace(/^['"]|['"]$/g, '') === propName) {
          const val = unwrapExpression(p.initializer);
          if (ts.isStringLiteral(val) || ts.isNoSubstitutionTemplateLiteral(val)) {
            return val.text;
          }
        }
      }
      return undefined;
    };

    const getPropInitText = (propName: string): string | undefined => {
      if (!argObj) return undefined;
      for (const p of argObj.properties) {
        if (ts.isPropertyAssignment(p) && p.name.getText().replace(/^['"]|['"]$/g, '') === propName) {
          return p.initializer.getText();
        }
      }
      return undefined;
    };

    if (decName === 'Component') {
      const cd = getPropInitText('changeDetection') ?? '';
      const standaloneText = getPropInitText('standalone');
      const hasImports = Boolean(getPropInitText('imports'));
      // In Angular 19+, every @Component without `standalone: false` is standalone by default
      // (even dumb components with no `imports` array — fixes S1-C4-12).
      const standalone = isAngular19Plus
        ? standaloneText !== 'false'
        : standaloneText === 'true' || (standaloneText !== 'false' && hasImports);
      return {
        kind: 'component',
        selector: getStringProp('selector'),
        onPush: cd.includes('OnPush'),
        standalone,
      };
    }
    if (decName === 'Injectable') {
      return { kind: 'service', onPush: false, standalone: false };
    }
    if (decName === 'Pipe') {
      return { kind: 'pipe', selector: getStringProp('name'), onPush: false, standalone: false };
    }
    if (decName === 'Directive') {
      return {
        kind: 'directive',
        selector: getStringProp('selector'),
        onPush: false,
        standalone: false,
      };
    }
  }
  return { kind: null, onPush: false, standalone: false };
}

function formatParamsSignature(params: ts.NodeArray<ts.ParameterDeclaration>): string {
  return `(${params
    .map((p) => {
      const name = p.name.getText();
      const typeText = p.type ? `: ${p.type.getText()}` : '';
      return `${name}${typeText}`;
    })
    .join(', ')})`;
}

const DNA_READ_CONCURRENCY = 16;

export function getOrParseSourceFile(
  filePath: string,
  content: string,
  cache?: Map<string, ts.SourceFile>,
): ts.SourceFile {
  const normPath = filePath.replace(/\\/g, '/');
  if (cache) {
    const cached = cache.get(normPath);
    if (cached) return cached;
  }
  const sf = ts.createSourceFile(normPath, content, ts.ScriptTarget.Latest, true);
  cache?.set(normPath, sf);
  return sf;
}

export function extractAssetsFromSource(
  filePath: string,
  content: string,
  sourceFile?: ts.SourceFile,
  opts?: { includeTopLevelLocals?: boolean },
): RepoAsset[] {
  const normPath = filePath.replace(/\\/g, '/').replace(/^\.\//, '');
  const shared = isSharedPath(normPath);
  const sf = sourceFile ?? ts.createSourceFile(normPath, content, ts.ScriptTarget.Latest, true);
  const assets: RepoAsset[] = [];

  const getLine = (node: ts.Node): number =>
    sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;

  for (const stmt of sf.statements) {
    const isExported = hasExportModifier(stmt);
    if (!isExported) {
      // Optional top-level local const/function extraction for PR files (catches unexported duplicate constants/helpers)
      if (!opts?.includeTopLevelLocals) continue;
      if (ts.isVariableStatement(stmt)) {
        for (const decl of stmt.declarationList.declarations) {
          if (!ts.isIdentifier(decl.name) || !decl.initializer) continue;
          const name = decl.name.text;
          const line = getLine(decl);
          const init = unwrapExpression(decl.initializer);
          if (
            ts.isObjectLiteralExpression(init) ||
            ts.isArrayLiteralExpression(init) ||
            ts.isRegularExpressionLiteral(init)
          ) {
            const literals = new Set<string>();
            const keys = new Set<string>();
            extractLiteralsAndKeys(init, literals, keys);
            if (literals.size > 0) {
              const tokens = Array.from(
                new Set([
                  ...splitIdentifierTokens(name),
                  ...Array.from(keys).flatMap((k) => splitIdentifierTokens(k)),
                ]),
              );
              assets.push({
                id: `${normPath}:${name}:${line}`,
                name,
                kind: 'constant',
                filePath: normPath,
                line,
                exported: false,
                isSharedLocation: shared,
                tokens,
                literalValues: Array.from(literals),
              });
            }
          }
        }
      }
      continue;
    }

    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name)) continue;
        const name = decl.name.text;
        const line = getLine(decl);
        const init = decl.initializer ? unwrapExpression(decl.initializer) : undefined;

        if (init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init))) {
          const sig = formatParamsSignature(init.parameters);
          const paramTokens = init.parameters.flatMap((p) => splitIdentifierTokens(p.name.getText()));
          assets.push({
            id: `${normPath}:${name}:${line}`,
            name,
            kind: 'helper',
            filePath: normPath,
            line,
            exported: true,
            isSharedLocation: shared,
            tokens: Array.from(new Set([...splitIdentifierTokens(name), ...paramTokens])),
            literalValues: [],
            signature: `${name}${sig}`,
          });
        } else {
          const literals = new Set<string>();
          const keys = new Set<string>();
          if (init) {
            extractLiteralsAndKeys(init, literals, keys);
          }
          const tokens = Array.from(
            new Set([
              ...splitIdentifierTokens(name),
              ...Array.from(keys).flatMap((k) => splitIdentifierTokens(k)),
            ]),
          );
          assets.push({
            id: `${normPath}:${name}:${line}`,
            name,
            kind: 'constant',
            filePath: normPath,
            line,
            exported: true,
            isSharedLocation: shared,
            tokens,
            literalValues: Array.from(literals),
          });
        }
      }
    } else if (ts.isEnumDeclaration(stmt)) {
      const name = stmt.name.text;
      const line = getLine(stmt);
      const literals = new Set<string>();
      const memberKeys: string[] = [];

      for (const member of stmt.members) {
        const mName = member.name.getText().replace(/^['"`]|['"`]$/g, '');
        memberKeys.push(mName);
        if (member.initializer) {
          const init = unwrapExpression(member.initializer);
          if (ts.isStringLiteral(init) || ts.isNoSubstitutionTemplateLiteral(init)) {
            literals.add(init.text.trim());
          } else if (ts.isNumericLiteral(init)) {
            literals.add(init.text);
          } else {
            literals.add(mName);
          }
        } else {
          literals.add(mName);
        }
      }

      assets.push({
        id: `${normPath}:${name}:${line}`,
        name,
        kind: 'enum',
        filePath: normPath,
        line,
        exported: true,
        isSharedLocation: shared,
        tokens: Array.from(
          new Set([
            ...splitIdentifierTokens(name),
            ...memberKeys.flatMap((k) => splitIdentifierTokens(k)),
          ]),
        ),
        literalValues: Array.from(literals),
      });
    } else if (ts.isInterfaceDeclaration(stmt)) {
      const name = stmt.name.text;
      const line = getLine(stmt);
      const fields: string[] = [];
      for (const member of stmt.members) {
        if ((ts.isPropertySignature(member) || ts.isMethodSignature(member)) && member.name) {
          fields.push(member.name.getText().replace(/^['"`]|['"`]$/g, ''));
        }
      }
      assets.push({
        id: `${normPath}:${name}:${line}`,
        name,
        kind: 'interface',
        filePath: normPath,
        line,
        exported: true,
        isSharedLocation: shared,
        tokens: Array.from(new Set(fields)),
        literalValues: [],
        signature: fields.length > 0 ? `{ ${fields.slice(0, 12).join(', ')} }` : undefined,
      });
    } else if (ts.isTypeAliasDeclaration(stmt)) {
      const name = stmt.name.text;
      const line = getLine(stmt);
      const literals = new Set<string>();
      const fields = new Set<string>();
      extractUnionStringLiterals(stmt.type, literals);
      extractTypeMemberNames(stmt.type, fields);
      const tokens =
        fields.size > 0
          ? Array.from(fields)
          : Array.from(new Set(splitIdentifierTokens(name)));
      assets.push({
        id: `${normPath}:${name}:${line}`,
        name,
        kind: 'type',
        filePath: normPath,
        line,
        exported: true,
        isSharedLocation: shared,
        tokens,
        literalValues: Array.from(literals),
        signature: fields.size > 0 ? `{ ${Array.from(fields).slice(0, 12).join(', ')} }` : undefined,
      });
    } else if (ts.isFunctionDeclaration(stmt) && stmt.name) {
      const name = stmt.name.text;
      const line = getLine(stmt);
      const sig = formatParamsSignature(stmt.parameters);
      const paramTokens = stmt.parameters.flatMap((p) => splitIdentifierTokens(p.name.getText()));
      assets.push({
        id: `${normPath}:${name}:${line}`,
        name,
        kind: 'helper',
        filePath: normPath,
        line,
        exported: true,
        isSharedLocation: shared,
        tokens: Array.from(new Set([...splitIdentifierTokens(name), ...paramTokens])),
        literalValues: [],
        signature: `${name}${sig}`,
      });
    } else if (ts.isClassDeclaration(stmt) && stmt.name) {
      const name = stmt.name.text;
      const line = getLine(stmt);
      const meta = getDecoratorMeta(stmt);
      if (meta.kind) {
        const extraTokens = meta.selector ? splitIdentifierTokens(meta.selector) : [];
        assets.push({
          id: `${normPath}:${name}:${line}`,
          name,
          kind: meta.kind,
          filePath: normPath,
          line,
          exported: true,
          isSharedLocation: shared,
          tokens: Array.from(new Set([...splitIdentifierTokens(name), ...extraTokens])),
          literalValues: [],
          angularSelector: meta.selector,
        });
      }
    }
  }

  return assets;
}

async function walkRepoFiles(
  rootDir: string,
  maxFiles: number,
): Promise<{ tsFiles: string[]; htmlFiles: string[] }> {
  const tsFiles: string[] = [];
  const htmlFiles: string[] = [];
  let total = 0;

  async function walk(dir: string): Promise<void> {
    if (total >= maxFiles) return;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (total >= maxFiles) return;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
        await walk(fullPath);
      } else if (entry.isFile()) {
        const lower = entry.name.toLowerCase();
        if (
          lower.endsWith('.spec.ts') ||
          lower.endsWith('.test.ts') ||
          lower.endsWith('.d.ts') ||
          lower.endsWith('.generated.ts') ||
          lower.endsWith('.g.ts')
        ) {
          continue;
        }
        if (lower.endsWith('.ts')) {
          tsFiles.push(fullPath);
          total++;
        } else if (lower.endsWith('.html')) {
          htmlFiles.push(fullPath);
          total++;
        }
      }
    }
  }

  await walk(rootDir);
  return { tsFiles, htmlFiles };
}

function classifyDominant<A extends string, B extends string>(
  aCount: number,
  bCount: number,
  aLabel: A,
  bLabel: B,
): A | B | 'mixed' {
  const total = aCount + bCount;
  if (total === 0) return 'mixed';
  if (aCount / total >= 0.65) return aLabel;
  if (bCount / total >= 0.65) return bLabel;
  return 'mixed';
}

function buildFolderRules(
  sharedConstantsDirs: string[],
  sharedUtilsDirs: string[],
  sharedModelsDirs: string[],
): FolderRule[] {
  const rules: FolderRule[] = [];

  const constDirs =
    sharedConstantsDirs.length > 0 ? sharedConstantsDirs : ['src/app/shared/constants'];
  rules.push({
    id: 'folder-constants',
    description: 'Các file constant dùng chung phải đặt trong thư mục constants chuẩn của dự án.',
    filePattern: '**/*.const.ts, **/*.constants.ts, **/constants.ts',
    allowedPaths: constDirs.map((d) => `${d}/**`),
    disallowedPaths: ['src/app/features/**/components/**'],
    recommendedPath: constDirs[0],
  });

  const utilDirs = sharedUtilsDirs.length > 0 ? sharedUtilsDirs : ['src/app/shared/utils'];
  rules.push({
    id: 'folder-utils',
    description: 'Các hàm tiện ích dùng chung nên đặt trong thư mục utils/helpers chung.',
    filePattern: '**/*.util.ts, **/*.utils.ts, **/*.helper.ts',
    allowedPaths: utilDirs.map((d) => `${d}/**`),
    recommendedPath: utilDirs[0],
  });

  const modelDirs = sharedModelsDirs.length > 0 ? sharedModelsDirs : ['src/app/shared/models'];
  rules.push({
    id: 'folder-models',
    description: 'Các file model / interface / DTO nên đặt trong models/ hoặc types/, không để trong components/.',
    filePattern: '**/*.model.ts, **/*.interface.ts, **/*.dto.ts',
    allowedPaths: [...modelDirs.map((d) => `${d}/**`), 'src/app/features/**/models/**'],
    disallowedPaths: ['**/components/**'],
    recommendedPath: modelDirs[0],
  });

  return rules;
}

async function detectAngularMajorVersion(resolvedRoot: string): Promise<number | null> {
  try {
    const raw = await fs.readFile(path.join(resolvedRoot, 'package.json'), 'utf8');
    const pkg = JSON.parse(raw) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const ver = pkg.dependencies?.['@angular/core'] ?? pkg.devDependencies?.['@angular/core'];
    if (typeof ver === 'string') {
      const m = ver.match(/(\d+)/);
      if (m) return Number.parseInt(m[1], 10);
    }
  } catch {
    // ignore unreadable package.json
  }
  return null;
}

const EXCLUDED_SHARED_UTILS_DIR_RE =
  /(^|\/)(guards|features|interceptors|routes|services|constants?|models?|types|dtos)(\/|$)/i;
const EXCLUDED_SHARED_MODELS_DIR_RE =
  /(^|\/)(services|constants?|guards|interceptors|utils|helpers|pipes|features)(\/|$)/i;

export async function scanRepoDNA(repoPath: string): Promise<RepoDNA> {
  const resolvedRoot = path.resolve(repoPath);
  const [{ tsFiles, htmlFiles }, angularMajor] = await Promise.all([
    walkRepoFiles(resolvedRoot, MAX_SCAN_FILES),
    detectAngularMajorVersion(resolvedRoot),
  ]);
  const isAngular19Plus = angularMajor === null || angularMajor >= 19;

  let commitSha: string | undefined;
  try {
    const { stdout } = await execFile('git', ['rev-parse', 'HEAD'], {
      cwd: resolvedRoot,
      timeout: 5000,
    });
    commitSha = stdout.trim() || undefined;
  } catch {
    commitSha = undefined;
  }

  const assets: RepoAsset[] = [];
  const sharedConstantsDirSet = new Set<string>();
  const sharedUtilsDirSet = new Set<string>();
  const sharedModelsDirSet = new Set<string>();
  const sharedComponentsDirSet = new Set<string>();

  let totalComponents = 0;
  let injectCount = 0;
  let constructorCount = 0;
  let signalsCount = 0;
  let behaviorSubjectCount = 0;
  let onPushCount = 0;
  let modernControlFlowCount = 0;
  let legacyControlFlowCount = 0;
  let standaloneCount = 0;

  const baseApiCandidates = new Map<string, number>();

  interface TsFileScanResult {
    assets: RepoAsset[];
    sharedConstantsDirs: string[];
    sharedUtilsDirs: string[];
    sharedModelsDirs: string[];
    sharedComponentsDirs: string[];
    components: number;
    onPush: number;
    standalone: number;
    usesInject: boolean;
    usesCtorDi: boolean;
    usesSignals: boolean;
    usesBehaviorSubject: boolean;
    baseApiCandidates: string[];
  }

  const tsResults = new Array<TsFileScanResult | null>(tsFiles.length).fill(null);
  if (tsFiles.length > 0) {
    let tsCursor = 0;
    const tsWorkers = Math.min(DNA_READ_CONCURRENCY, tsFiles.length);
    await Promise.all(
      Array.from({ length: tsWorkers }, async () => {
        while (tsCursor < tsFiles.length) {
          const idx = tsCursor++;
          const fullPath = tsFiles[idx];
          let content: string;
          try {
            content = await fs.readFile(fullPath, 'utf8');
          } catch {
            continue;
          }

          const relPath = path.relative(resolvedRoot, fullPath).replace(/\\/g, '/');
          const dir = path.posix.dirname(relPath);
          // Parse TS AST ONCE per file and reuse across asset extraction + golden pattern profiling
          const sf = ts.createSourceFile(relPath, content, ts.ScriptTarget.Latest, true);
          const fileAssets = extractAssetsFromSource(relPath, content, sf);

          const fileConstDirs: string[] = [];
          const fileUtilDirs: string[] = [];
          const fileModelDirs: string[] = [];
          const fileCompDirs: string[] = [];

          for (const a of fileAssets) {
            if (a.isSharedLocation) {
              if (a.kind === 'constant' || a.kind === 'enum') {
                if (/(^|\/)constants?(\/|$)/i.test(dir) || /(const|enum)\.ts$/i.test(relPath)) {
                  fileConstDirs.push(dir);
                }
              } else if (a.kind === 'helper' || a.kind === 'pipe') {
                // Keep sharedUtilsDirs clean: exclude guards/features/services/constants/models (UI-15)
                if (!EXCLUDED_SHARED_UTILS_DIR_RE.test(dir)) {
                  fileUtilDirs.push(dir);
                }
              } else if (a.kind === 'interface' || a.kind === 'type') {
                // Keep sharedModelsDirs clean: exclude services/constants/guards/utils/features (UI-15)
                if (!EXCLUDED_SHARED_MODELS_DIR_RE.test(dir)) {
                  fileModelDirs.push(dir);
                }
              } else if (a.kind === 'component') {
                fileCompDirs.push(dir);
              }
            }
          }

          let fileComponents = 0;
          let fileOnPush = 0;
          let fileStandalone = 0;
          let fileUsesInject = false;
          let fileUsesCtorDi = false;
          let fileUsesSignals = false;
          let fileUsesBehaviorSubject = false;
          const fileBaseApiCandidates: string[] = [];

          const visit = (node: ts.Node): void => {
            if (ts.isClassDeclaration(node)) {
              const meta = getDecoratorMeta(node, isAngular19Plus);
              const isAbstract =
                ts.canHaveModifiers(node) &&
                Boolean(ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.AbstractKeyword));
              if (meta.kind === 'component') {
                fileComponents++;
                if (meta.onPush) fileOnPush++;
                if (meta.standalone) fileStandalone++;
              } else if ((meta.kind === 'service' || isAbstract) && node.name) {
                const clsName = node.name.text;
                const clsText = node.getText(sf);
                if (
                  /\bHttpClient\b/.test(clsText) &&
                  /(^base.*api|^api.*(?:service|client)|^rest.*client|http.*(?:service|wrapper|client))/i.test(clsName)
                ) {
                  fileBaseApiCandidates.push(clsName);
                }
              }

              // Only count constructor DI on Angular-decorated classes (not plain TS DTO/Helper/Error classes — S1-C4-19)
              if (meta.kind !== null) {
                for (const member of node.members) {
                  if (ts.isConstructorDeclaration(member) && member.parameters.length > 0) {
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
                    if (hasDiParam) fileUsesCtorDi = true;
                  }
                }
              }
            }

            if (ts.isCallExpression(node)) {
              const callee = node.expression.getText(sf);
              if (callee === 'inject') {
                fileUsesInject = true;
              } else if (
                callee === 'signal' ||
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
                callee === 'httpResource'
              ) {
                fileUsesSignals = true;
              }
            }

            if (ts.isNewExpression(node)) {
              const exprText = node.expression.getText(sf);
              // Only count BehaviorSubject / ReplaySubject as stateful RxJS (not event-trigger Subject — S1-C4-19)
              if (
                exprText === 'BehaviorSubject' ||
                exprText === 'ReplaySubject'
              ) {
                fileUsesBehaviorSubject = true;
              }
            }

            ts.forEachChild(node, visit);
          };

          visit(sf);

          tsResults[idx] = {
            assets: fileAssets,
            sharedConstantsDirs: fileConstDirs,
            sharedUtilsDirs: fileUtilDirs,
            sharedModelsDirs: fileModelDirs,
            sharedComponentsDirs: fileCompDirs,
            components: fileComponents,
            onPush: fileOnPush,
            standalone: fileStandalone,
            usesInject: fileUsesInject,
            usesCtorDi: fileUsesCtorDi,
            usesSignals: fileUsesSignals,
            usesBehaviorSubject: fileUsesBehaviorSubject,
            baseApiCandidates: fileBaseApiCandidates,
          };
        }
      }),
    );
  }

  for (const r of tsResults) {
    if (!r) continue;
    assets.push(...r.assets);
    for (const d of r.sharedConstantsDirs) sharedConstantsDirSet.add(d);
    for (const d of r.sharedUtilsDirs) sharedUtilsDirSet.add(d);
    for (const d of r.sharedModelsDirs) sharedModelsDirSet.add(d);
    for (const d of r.sharedComponentsDirs) sharedComponentsDirSet.add(d);
    totalComponents += r.components;
    onPushCount += r.onPush;
    standaloneCount += r.standalone;
    if (r.usesInject) injectCount++;
    if (r.usesCtorDi) constructorCount++;
    if (r.usesSignals) signalsCount++;
    if (r.usesBehaviorSubject) behaviorSubjectCount++;
    for (const clsName of r.baseApiCandidates) {
      baseApiCandidates.set(clsName, (baseApiCandidates.get(clsName) ?? 0) + 1);
    }
  }

  // Scan HTML templates concurrently for control flow style
  if (htmlFiles.length > 0) {
    let htmlCursor = 0;
    const htmlWorkers = Math.min(DNA_READ_CONCURRENCY, htmlFiles.length);
    await Promise.all(
      Array.from({ length: htmlWorkers }, async () => {
        while (htmlCursor < htmlFiles.length) {
          const idx = htmlCursor++;
          const fullPath = htmlFiles[idx];
          let content: string;
          try {
            content = await fs.readFile(fullPath, 'utf8');
          } catch {
            continue;
          }

          const hasModern = /@(if|for|switch|defer)\s*\(/.test(content);
          const hasLegacy = /\*ng(If|For|Switch)\b/.test(content);
          if (hasModern) modernControlFlowCount++;
          if (hasLegacy) legacyControlFlowCount++;
        }
      }),
    );
  }

  // Determine dominant BaseApiService if any (count references across repo files)
  let baseApiServiceName: string | undefined;
  if (baseApiCandidates.size === 1) {
    baseApiServiceName = Array.from(baseApiCandidates.keys())[0];
  } else if (baseApiCandidates.size > 1) {
    baseApiServiceName = Array.from(baseApiCandidates.keys()).sort((a, b) => {
      const aBase = /base/i.test(a) ? 1 : 0;
      const bBase = /base/i.test(b) ? 1 : 0;
      return bBase - aBase || a.localeCompare(b);
    })[0];
  }

  const sharedConstantsDirs = Array.from(sharedConstantsDirSet).sort();
  const sharedUtilsDirs = Array.from(sharedUtilsDirSet).sort();
  const sharedModelsDirs = Array.from(sharedModelsDirSet).sort();
  const sharedComponentsDirs = Array.from(sharedComponentsDirSet).sort();

  const goldenPatterns: GoldenPatternProfile = {
    diStyle: classifyDominant(injectCount, constructorCount, 'inject', 'constructor'),
    stateStyle: classifyDominant(signalsCount, behaviorSubjectCount, 'signals', 'rxjs'),
    controlFlowStyle: classifyDominant(
      modernControlFlowCount,
      legacyControlFlowCount,
      'modern-at',
      'structural-star',
    ),
    changeDetectionDefault: classifyDominant(
      onPushCount,
      Math.max(0, totalComponents - onPushCount),
      'OnPush',
      'Default',
    ),
    componentStyle: classifyDominant(
      standaloneCount,
      Math.max(0, totalComponents - standaloneCount),
      'standalone',
      'ngmodule',
    ),
    baseApiServiceName,
    sharedConstantsDirs,
    sharedUtilsDirs,
    sharedModelsDirs,
    sharedComponentsDirs,
    stats: {
      totalComponents,
      injectCount,
      constructorCount,
      signalsCount,
      behaviorSubjectCount,
      onPushCount,
      modernControlFlowCount,
      legacyControlFlowCount,
      standaloneCount,
    },
  };

  return {
    repoPath: resolvedRoot,
    repoName: path.basename(resolvedRoot),
    scannedAt: new Date().toISOString(),
    commitSha,
    totalFilesScanned: tsFiles.length + htmlFiles.length,
    assets,
    folderRules: buildFolderRules(sharedConstantsDirs, sharedUtilsDirs, sharedModelsDirs),
    goldenPatterns,
  };
}
