import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import type { ReviewRun } from '@prism/shared';

export interface AngularTestRoute {
  path: string;
  configFiles: string[];
  componentName: string;
  selector?: string;
  guarded: boolean;
  componentFiles: Set<string>;
  dependencyFiles: Set<string>;
}

type Value = string | number | boolean | Value[] | { [key: string]: Value | undefined };
interface Source {
  file: ts.SourceFile;
  imports: Map<string, { file: string; name: string }>;
  declarations: Map<string, ts.Node>;
}

const ROOT_CONFIGS = ['app-routing.module.ts', 'app.routes.ts', 'app-routing.ts', 'app.module.ts', 'app.config.ts'];
const MAX_SOURCES = 400;
const MAX_FILE_BYTES = 512 * 1024;

export function readAngularTestRoutes(run: ReviewRun, changedFiles: string[]): AngularTestRoute[] | undefined {
  const appRoots = new Set<string>();
  for (const file of changedFiles) {
    const root = file.match(/^(.*?\bsrc\/app)\//)?.[1];
    if (root) appRoots.add(root);
  }
  if (!run.repoPath || !appRoots.size) return undefined;

  const sourceReader = makeSourceReader(run);
  const changed = new Set(changedFiles);
  let foundRoot = false;
  const routes: AngularTestRoute[] = [];
  for (const appRoot of appRoots) {
    const project = new AngularRouteProject(appRoot, sourceReader);
    const rootConfigs = ROOT_CONFIGS.map((name) => project.source(`${appRoot}/${name}`))
      .filter((source): source is Source => Boolean(source));
    if (!rootConfigs.length) continue;
    foundRoot = true;
    routes.push(...project.routes(rootConfigs, changed));
  }
  return foundRoot ? routes : undefined;
}

function makeSourceReader(run: ReviewRun): (file: string) => string | undefined {
  let root: string;
  try { root = fs.realpathSync(run.repoPath); } catch { return () => undefined; }
  const sha = run.pr.source !== 'working-tree' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(run.headCommitSha ?? '')
    ? run.headCommitSha : undefined;
  function git(args: string[], maxBuffer = MAX_FILE_BYTES): string {
    return execFileSync('git', args, {
      cwd: root, encoding: 'utf8', maxBuffer, timeout: 1500, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore']
    });
  }
  let exactCheckout = false;
  let tracked = new Set<string>();
  if (sha) {
    try {
      exactCheckout = git(['rev-parse', 'HEAD']).trim() === sha &&
        !git(['diff', '--no-ext-diff', '--name-only', sha, '--']).length;
      if (exactCheckout) {
        tracked = new Set(git(['ls-files', '-z'], 8 * 1024 * 1024).split('\0'));
      }
    } catch {
      exactCheckout = false;
    }
  }
  const cache = new Map<string, string | undefined>();
  return (file) => {
    if (cache.has(file)) return cache.get(file);
    if (cache.size >= MAX_SOURCES * 4 || file.split('/').some((part) => part === '..' || part === '.git')) return undefined;
    let text: string | undefined;
    try {
      if (sha && !exactCheckout) {
        text = git(['show', `${sha}:${file}`]);
      } else if (!sha || tracked.has(file)) {
        const resolved = fs.realpathSync(path.resolve(root, file));
        const relative = path.relative(root, resolved);
        if (relative && !relative.startsWith(`..${path.sep}`) && relative !== '..' &&
            !path.isAbsolute(relative) && !relative.split(path.sep).includes('.git')) {
          const stat = fs.statSync(resolved);
          if (stat.isFile() && stat.size <= MAX_FILE_BYTES) text = fs.readFileSync(resolved, 'utf8');
        }
      }
    } catch {
      // An absent or unavailable source provides no route evidence.
    }
    cache.set(file, text);
    return text;
  };
}

function prop(object: ts.ObjectLiteralExpression, key: string): ts.Expression | undefined {
  for (const item of object.properties) {
    if (ts.isPropertyAssignment(item) && (ts.isIdentifier(item.name) || ts.isStringLiteral(item.name)) && item.name.text === key) {
      return item.initializer;
    }
  }
  return undefined;
}

function unwrap(node: ts.Expression): ts.Expression {
  while (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) node = node.expression;
  return node;
}

function visit(node: ts.Node, fn: (node: ts.Node) => void): void {
  fn(node);
  node.forEachChild((child) => visit(child, fn));
}

class AngularRouteProject {
  private readonly sources = new Map<string, Source>();

  constructor(private readonly appRoot: string, private readonly read: (file: string) => string | undefined) {}

  source(file: string): Source | undefined {
    const existing = this.sources.get(file);
    if (existing) return existing;
    if (this.sources.size >= MAX_SOURCES) return undefined;
    const text = this.read(file);
    if (text === undefined) return undefined;
    const parsed = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const source: Source = { file: parsed, imports: new Map(), declarations: new Map() };
    this.sources.set(file, source);
    for (const statement of parsed.statements) {
      if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)) {
        const bindings = statement.importClause?.namedBindings;
        const specifier = statement.moduleSpecifier.text;
        if (bindings && ts.isNamedImports(bindings)) {
          for (const element of bindings.elements) {
            source.imports.set(element.name.text, { file: specifier, name: element.propertyName?.text ?? element.name.text });
          }
        }
        if (statement.importClause?.name) source.imports.set(statement.importClause.name.text, { file: specifier, name: 'default' });
      } else if (ts.isVariableStatement(statement)) {
        for (const declaration of statement.declarationList.declarations) {
          if (ts.isIdentifier(declaration.name)) source.declarations.set(declaration.name.text, declaration);
        }
      } else if (ts.isClassDeclaration(statement) || ts.isFunctionDeclaration(statement)) {
        if (statement.name) source.declarations.set(statement.name.text, statement);
        if (statement.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.DefaultKeyword)) {
          source.declarations.set('default', statement);
        }
      } else if (ts.isExportAssignment(statement) && !statement.isExportEquals) {
        source.declarations.set('default', statement);
      }
    }
    return source;
  }

  private imported(source: Source, specifier: string): Source | undefined {
    const target = specifier.startsWith('.')
      ? path.posix.join(path.posix.dirname(source.file.fileName), specifier)
      : specifier.startsWith('src/') ? `${this.appRoot.slice(0, -'src/app'.length)}${specifier}` : undefined;
    if (!target) return undefined;
    const stem = target.replace(/\.[cm]?js$/, '');
    return this.source(stem.endsWith('.ts') ? stem : `${stem}.ts`) ?? this.source(`${stem}/index.ts`);
  }

  private symbol(source: Source, name: string): { source: Source; node: ts.Node } | undefined {
    const imported = source.imports.get(name);
    const target = imported ? this.imported(source, imported.file) : source;
    const node = target?.declarations.get(imported?.name ?? name);
    return target && node ? { source: target, node } : undefined;
  }

  // Interpret only simple path expressions. Never load or execute application modules.
  private value(source: Source, input: ts.Expression, depth = 0, locals = new Map<string, Value>()): Value | undefined {
    if (depth > 16) return undefined;
    const node = unwrap(input);
    const get = (child: ts.Expression) => this.value(source, child, depth + 1, locals);
    if (ts.isStringLiteralLike(node)) return node.text;
    if (ts.isNumericLiteral(node)) return Number(node.text);
    if (ts.isIdentifier(node)) {
      if (locals.has(node.text)) return locals.get(node.text);
      const symbol = this.symbol(source, node.text);
      if (symbol && ts.isVariableDeclaration(symbol.node) && symbol.node.initializer) {
        return this.value(symbol.source, symbol.node.initializer, depth + 1);
      }
    }
    if (ts.isObjectLiteralExpression(node)) {
      const object: { [key: string]: Value | undefined } = Object.create(null);
      for (const item of node.properties) {
        if (ts.isPropertyAssignment(item) && (ts.isIdentifier(item.name) || ts.isStringLiteral(item.name))) {
          object[item.name.text] = get(item.initializer);
        }
      }
      return object;
    }
    if (ts.isPropertyAccessExpression(node)) {
      const target = get(node.expression);
      if (Array.isArray(target) && node.name.text === 'length') return target.length;
      if (target && typeof target === 'object' && !Array.isArray(target)) return target[node.name.text];
    }
    if (ts.isElementAccessExpression(node)) {
      const target = get(node.expression);
      const index = get(node.argumentExpression);
      if (Array.isArray(target) && typeof index === 'number') return target[index];
    }
    if (ts.isConditionalExpression(node)) {
      const test = get(node.condition);
      if (typeof test === 'boolean') return get(test ? node.whenTrue : node.whenFalse);
    }
    if (ts.isBinaryExpression(node)) {
      const left = get(node.left);
      const right = get(node.right);
      if (node.operatorToken.kind === ts.SyntaxKind.GreaterThanToken && typeof left === 'number' && typeof right === 'number') return left > right;
      if (node.operatorToken.kind === ts.SyntaxKind.PlusToken && typeof left === 'string' && typeof right === 'string') return left + right;
    }
    if (ts.isCallExpression(node) && node.arguments.length === 1) {
      const argument = get(node.arguments[0]);
      if (typeof argument !== 'string') return undefined;
      if (ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'split') {
        const receiver = get(node.expression.expression);
        if (typeof receiver === 'string') return receiver.split(argument);
      }
      if (ts.isIdentifier(node.expression)) {
        const symbol = this.symbol(source, node.expression.text);
        if (!symbol || !ts.isFunctionDeclaration(symbol.node) || !symbol.node.body ||
            symbol.node.parameters.length !== 1 || !ts.isIdentifier(symbol.node.parameters[0].name)) return undefined;
        const scope = new Map<string, Value>([[symbol.node.parameters[0].name.text, argument]]);
        for (const statement of symbol.node.body.statements) {
          if (ts.isReturnStatement(statement) && statement.expression) {
            return this.value(symbol.source, statement.expression, depth + 1, scope);
          }
          if (!ts.isVariableStatement(statement)) return undefined;
          for (const declaration of statement.declarationList.declarations) {
            if (!ts.isIdentifier(declaration.name) || !declaration.initializer) return undefined;
            const value = this.value(symbol.source, declaration.initializer, depth + 1, scope);
            if (value === undefined) return undefined;
            scope.set(declaration.name.text, value);
          }
        }
      }
    }
    return undefined;
  }

  private lazy(source: Source, input: ts.Expression): { source: Source; name: string } | undefined {
    let imported: Source | undefined;
    let name = 'default';
    visit(input, (node) => {
      if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword &&
          node.arguments.length === 1 && ts.isStringLiteral(node.arguments[0])) {
        imported = this.imported(source, node.arguments[0].text);
      }
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
          node.expression.name.text === 'then' && node.arguments.length === 1) {
        const pick = node.arguments[0];
        if (ts.isArrowFunction(pick) && ts.isPropertyAccessExpression(pick.body) &&
            ts.isIdentifier(pick.body.expression) && pick.parameters[0]?.name.getText() === pick.body.expression.text) {
          name = pick.body.name.text;
        }
      }
    });
    return imported ? { source: imported, name } : undefined;
  }

  routes(roots: Source[], changed: Set<string>): AngularTestRoute[] {
    const results: AngularTestRoute[] = [];
    const walked = new Set<string>();
    const walkModule = (source: Source, prefix: string, configFiles: string[], guarded: boolean, name?: string) => {
      const file = source.file.fileName;
      const key = `${file}:${prefix}:${name ?? ''}`;
      if (walked.has(key) || configFiles.includes(file) || configFiles.length > 12) return;
      walked.add(key);
      const chain = [...configFiles, file];
      const exportValue = name ? source.declarations.get(name) : undefined;
      if (exportValue && ts.isVariableDeclaration(exportValue) && exportValue.initializer) {
        walkArray(source, exportValue.initializer, prefix, chain, guarded);
        return;
      }
      if (exportValue && ts.isExportAssignment(exportValue)) {
        walkArray(source, exportValue.expression, prefix, chain, guarded);
        return;
      }
      visit(source.file, (node) => {
        if (!ts.isCallExpression(node) || !node.arguments.length) return;
        const callee = node.expression;
        if (ts.isIdentifier(callee) && source.imports.get(callee.text)?.name === 'NgModule' &&
            ts.isObjectLiteralExpression(node.arguments[0])) {
          const imports = prop(node.arguments[0], 'imports');
          if (imports && ts.isArrayLiteralExpression(imports)) {
            for (const entry of imports.elements) {
              if (!ts.isIdentifier(entry)) continue;
              const ref = source.imports.get(entry.text);
              if (!ref || !/(?:routing|routes)(?:\.module)?(?:\.[cm]?[jt]s)?$/i.test(ref.file)) continue;
              const target = this.imported(source, ref.file);
              if (target) walkModule(target, prefix, chain, guarded, ref.name);
            }
          }
        }
        if ((ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) &&
              source.imports.get(callee.expression.text)?.name === 'RouterModule' &&
              ['forRoot', 'forChild'].includes(callee.name.text)) ||
            (ts.isIdentifier(callee) && source.imports.get(callee.text)?.name === 'provideRouter')) {
          walkArray(source, node.arguments[0], prefix, chain, guarded);
        }
      });
      if (!prefix && /\/app\.routes\.ts$/.test(file)) {
        for (const candidate of ['routes', 'appRoutes', 'APP_ROUTES', 'default']) {
          const entry = source.declarations.get(candidate);
          if (entry && ts.isVariableDeclaration(entry) && entry.initializer) walkArray(source, entry.initializer, prefix, chain, guarded);
          if (entry && ts.isExportAssignment(entry)) walkArray(source, entry.expression, prefix, chain, guarded);
        }
      }
    };
    const walkArray = (source: Source, input: ts.Expression, prefix: string, configFiles: string[], guarded: boolean, depth = 0) => {
      if (depth > 16) return;
      const array = unwrap(input);
      if (ts.isIdentifier(array)) {
        const symbol = this.symbol(source, array.text);
        if (symbol && ts.isVariableDeclaration(symbol.node) && symbol.node.initializer) {
          const file = symbol.source.file.fileName;
          walkArray(symbol.source, symbol.node.initializer, prefix, configFiles.includes(file) ? configFiles : [...configFiles, file], guarded, depth + 1);
        }
        return;
      }
      if (!ts.isArrayLiteralExpression(array)) return;
      for (const element of array.elements) {
        if (ts.isSpreadElement(element)) {
          walkArray(source, element.expression, prefix, configFiles, guarded, depth + 1);
          continue;
        }
        if (!ts.isObjectLiteralExpression(element) || prop(element, 'redirectTo') || prop(element, 'outlet')) continue;
        const expression = prop(element, 'path');
        const segment = expression && this.value(source, expression);
        if (typeof segment !== 'string' || !/^(?:[\w:.-]+(?:\/[\w:.-]+)*)?$/.test(segment) ||
            segment.split('/').some((part) => part === '..' || part === '.')) continue;
        const fullPath = prefix + (segment ? `/${segment}` : '');
        const hasGuard = guarded || ['canActivate', 'canActivateChild', 'canMatch'].some((key) => prop(element, key));
        const children = prop(element, 'children');
        const loadChildren = prop(element, 'loadChildren');
        if (children) walkArray(source, children, fullPath, configFiles, hasGuard, depth + 1);
        if (loadChildren) {
          const target = this.lazy(source, loadChildren);
          if (target) walkModule(target.source, fullPath, configFiles, hasGuard, target.name);
        }
        // A shell with child routes doesn't prove its own URL can render without a child.
        if (children || loadChildren) continue;
        const component = prop(element, 'component');
        const loadComponent = prop(element, 'loadComponent');
        const lazyComponent = loadComponent && this.lazy(source, loadComponent);
        const resolved = lazyComponent
          ? this.symbol(lazyComponent.source, lazyComponent.name)
          : component && ts.isIdentifier(component) ? this.symbol(source, component.text) : undefined;
        if (!resolved || !ts.isClassDeclaration(resolved.node)) continue;
        const info = this.componentEvidence(resolved.source, resolved.node, changed);
        if (info) results.push({ path: fullPath || '/', configFiles, guarded: hasGuard, ...info });
      }
    };
    for (const root of roots) walkModule(root, '', [], false);
    return results;
  }

  private componentEvidence(source: Source, entry: ts.ClassDeclaration, changed: Set<string>) {
    const metadata = (node: ts.ClassDeclaration) => ts.getDecorators(node)?.map((decorator) => decorator.expression)
      .find((expr): expr is ts.CallExpression => ts.isCallExpression(expr) && ts.isIdentifier(expr.expression) && expr.expression.text === 'Component')
      ?.arguments[0];
    const declaration = metadata(entry);
    if (!declaration || !ts.isObjectLiteralExpression(declaration) || !entry.name) return undefined;
    const componentFiles = new Set<string>();
    const dependencyFiles = new Set<string>();
    const directory = path.posix.dirname(source.file.fileName);
    const seen = new Set<string>();
    const inspect = (unit: Source, level: number) => {
      const file = unit.file.fileName;
      if (seen.has(file) || level > 4) return;
      seen.add(file);
      componentFiles.add(file);
      for (const member of unit.declarations.values()) {
        const info = ts.isClassDeclaration(member) && metadata(member);
        const template = info && ts.isObjectLiteralExpression(info) && prop(info, 'templateUrl');
        if (template && ts.isStringLiteral(template)) componentFiles.add(path.posix.join(path.posix.dirname(file), template.text));
      }
      for (const ref of unit.imports.values()) {
        const rel = path.posix.join(path.posix.dirname(file), ref.file);
        if (!ref.file.startsWith('.') || (!rel.startsWith(`${directory}/`) &&
            !changed.has(`${rel}.ts`))) continue;
        const imported = this.imported(unit, ref.file);
        if (!imported) continue;
        if (imported.file.fileName.startsWith(`${directory}/`) &&
            /\.component(?:[.-][\w-]+)*\.ts$/.test(imported.file.fileName)) {
          inspect(imported, level + 1);
        } else if (!/\.component(?:[.-][\w-]+)*\.ts$/.test(imported.file.fileName)) {
          dependencyFiles.add(imported.file.fileName);
        }
      }
    };
    inspect(source, 0);
    const selector = prop(declaration, 'selector');
    return {
      componentName: entry.name.text, componentFiles, dependencyFiles,
      selector: selector && ts.isStringLiteral(selector) && /^[a-z][\w-]*$/i.test(selector.text) ? selector.text : undefined,
    };
  }
}
