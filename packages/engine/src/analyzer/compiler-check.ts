import { execFile as execFileCb } from 'node:child_process';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import ts from 'typescript';
import type { AngularUnit, CompilerCheckSummary } from '@prism/shared';
import { sortBlastRadiusCallers } from './blast-radius.js';

const execFile = promisify(execFileCb);

const COMPILER_TIMEOUT_MS = 25_000;
const COMPILER_MAX_BUFFER = 8 * 1024 * 1024;
const DIAGNOSTIC_LINE_RE = /^(.+?)\((\d+),(\d+)\):\s+error\s+([A-Z]+\d+):\s+(.+)$/;

const CALL_SIGNATURE_TS_CODES = new Set(['TS2554', 'TS2555', 'TS2769']);
const IMPORT_MEMBER_TS_CODES = new Set(['TS2305', 'TS2614', 'TS2724']);
const PROPERTY_MISSING_TS_CODES = new Set(['TS2339', 'TS2551']);
const TYPE_ASSIGN_TS_CODES = new Set(['TS2345', 'TS2322', 'TS2741', 'TS2353']);

const HIGH_PRIORITY_TS_CODES = new Set([
  'TS2554',
  'TS2555',
  'TS2345',
  'TS2339',
  'TS2305',
]);

const MEDIUM_PRIORITY_TS_CODES = new Set([
  'TS2322',
  'TS2769',
  'TS2741',
  'TS2614',
  'TS2724',
]);

/** Ignored ONLY when local node_modules is absent (Strategy B synthetic/lightweight check). */
const MISSING_LIB_NOISE_CODES = new Set([2307, 2304, 2503]);

const VIRTUAL_SHIM_BASENAME = '__prism_angular_shims__.d.ts';
const VIRTUAL_ANGULAR_SHIM_CONTENT = `
declare module '@angular/core' {
  export type ProviderToken<T> = abstract new (...args: any[]) => T;
  export function inject<T>(token: ProviderToken<T>, options?: any): T;
  export function inject<T = any>(token: any, options?: any): T;
  export function Injectable(meta?: any): ClassDecorator;
  export function Component(meta?: any): ClassDecorator;
  export function Directive(meta?: any): ClassDecorator;
  export function Pipe(meta?: any): ClassDecorator;
  export function Input(alias?: any): PropertyDecorator;
  export function Output(alias?: any): PropertyDecorator;
  export function signal<T>(initialValue: T): {
    (): T;
    set(value: T): void;
    update(updateFn: (value: T) => T): void;
  };
  export function computed<T>(computation: () => T): () => T;
  export function input<T = any>(initialValue?: T): () => T;
  export enum ChangeDetectionStrategy {
    OnPush = 0,
    Default = 1,
  }
  export class DestroyRef {
    onDestroy(callback: () => void): () => void;
  }
  export interface OnInit {
    ngOnInit(): void;
  }
  export interface OnDestroy {
    ngOnDestroy(): void;
  }
  export interface PipeTransform {
    transform(value: any, ...args: any[]): any;
  }
}

declare module '@angular/common' {
  export class CommonModule {}
}

declare module '@angular/common/http' {
  export class HttpClient {
    get<T = any>(url: string, options?: any): any;
    post<T = any>(url: string, body: any, options?: any): any;
    put<T = any>(url: string, body: any, options?: any): any;
    patch<T = any>(url: string, body: any, options?: any): any;
    delete<T = any>(url: string, options?: any): any;
  }
  export class HttpParams {
    set(param: string, value: string): HttpParams;
    append(param: string, value: string): HttpParams;
  }
}

declare module '@angular/router' {
  export class Router {
    navigate(commands: any[], extras?: any): Promise<boolean>;
    createUrlTree(commands: any[], extras?: any): any;
  }
  export type Routes = any[];
  export type CanActivateFn = (route: any, state: any) => any;
}

declare module '@angular/core/rxjs-interop' {
  export function takeUntilDestroyed(destroyRef?: any): any;
}

declare module 'rxjs' {
  export class Observable<T = any> {
    pipe(...operations: any[]): Observable<any>;
    subscribe(observerOrNext?: any, error?: any, complete?: any): any;
  }
  export class Subject<T = any> extends Observable<T> {
    next(value?: T): void;
    complete(): void;
  }
  export class BehaviorSubject<T = any> extends Subject<T> {
    constructor(value: T);
    getValue(): T;
  }
}
`;

interface ParsedDiagnostic {
  filePath: string;
  line: number;
  column?: number;
  code: string;
  message: string;
  /** PR file paths that TypeChecker or AST attribution identified as the root cause of this diagnostic */
  causedByPrFiles?: Set<string>;
  /** Exported symbol names directly referenced at the diagnostic expression */
  causedBySymbols?: Set<string>;
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeRelativePath(resolvedRoot: string, rawFilePath: string): string {
  const cleaned = rawFilePath.trim();
  const rel = path.isAbsolute(cleaned) ? path.relative(resolvedRoot, cleaned) : cleaned;
  return rel.replace(/\\/g, '/').replace(/^\.\//, '');
}

function diagnosticPriority(code: string): number {
  if (HIGH_PRIORITY_TS_CODES.has(code) || code.startsWith('NG')) {
    return 0;
  }
  if (MEDIUM_PRIORITY_TS_CODES.has(code)) {
    return 1;
  }
  return 2;
}

function isSolutionStyleTsConfig(fullPath: string): { isSolution: boolean; refPaths: string[] } {
  try {
    const read = ts.readConfigFile(fullPath, ts.sys.readFile);
    if (read.error || !read.config || typeof read.config !== 'object') {
      return { isSolution: false, refPaths: [] };
    }
    const cfg = read.config as {
      files?: unknown;
      references?: Array<{ path?: string }>;
    };
    const hasEmptyFiles = Array.isArray(cfg.files) && cfg.files.length === 0;
    const refs = Array.isArray(cfg.references)
      ? cfg.references
          .map((r) => (typeof r?.path === 'string' ? r.path.trim() : ''))
          .filter(Boolean)
      : [];
    return {
      isSolution: hasEmptyFiles && refs.length > 0,
      refPaths: refs,
    };
  } catch {
    return { isSolution: false, refPaths: [] };
  }
}

function findTsConfig(resolvedRoot: string): { fileName: string; fullPath: string } | null {
  const rootConfig = path.join(resolvedRoot, 'tsconfig.json');
  const appConfig = path.join(resolvedRoot, 'tsconfig.app.json');

  if (fs.existsSync(rootConfig)) {
    const { isSolution, refPaths } = isSolutionStyleTsConfig(rootConfig);
    if (isSolution) {
      // Standard Angular 17-19 solution tsconfig ("files": [], "references": [...]):
      // prefer tsconfig.app.json so tsc compiles real app files instead of 0 files.
      if (fs.existsSync(appConfig)) {
        return { fileName: 'tsconfig.app.json', fullPath: appConfig };
      }
      // Otherwise choose first non-spec referenced tsconfig file that exists
      const candidates: Array<{ fileName: string; fullPath: string }> = [];
      for (const ref of refPaths) {
        const cleaned = ref.replace(/\\/g, '/').replace(/^\.\//, '');
        const resolved = path.resolve(resolvedRoot, cleaned);
        const fileCandidate = resolved.endsWith('.json')
          ? resolved
          : path.join(resolved, 'tsconfig.json');
        if (fs.existsSync(fileCandidate)) {
          const relName = path.relative(resolvedRoot, fileCandidate).replace(/\\/g, '/');
          candidates.push({ fileName: relName, fullPath: fileCandidate });
        }
      }
      const nonSpec = candidates.find((c) => !/\.spec\.json$/i.test(c.fileName));
      if (nonSpec) return nonSpec;
      if (candidates.length > 0) return candidates[0];
    }
    return { fileName: 'tsconfig.json', fullPath: rootConfig };
  }

  if (fs.existsSync(appConfig)) {
    return { fileName: 'tsconfig.app.json', fullPath: appConfig };
  }

  return null;
}

function findLocalCompilerBin(resolvedRoot: string): { bin: string; tool: 'ngc' | 'tsc' } | null {
  const ext = process.platform === 'win32' ? '.cmd' : '';
  const ngcBin = path.join(resolvedRoot, 'node_modules', '.bin', `ngc${ext}`);
  if (fs.existsSync(ngcBin)) {
    return { bin: ngcBin, tool: 'ngc' };
  }
  const tscBin = path.join(resolvedRoot, 'node_modules', '.bin', `tsc${ext}`);
  if (fs.existsSync(tscBin)) {
    return { bin: tscBin, tool: 'tsc' };
  }
  return null;
}

function parseCliDiagnostics(output: string, resolvedRoot: string): ParsedDiagnostic[] {
  const diagnostics: ParsedDiagnostic[] = [];
  const lines = output.split(/\r?\n/);

  for (const rawLine of lines) {
    const m = DIAGNOSTIC_LINE_RE.exec(rawLine.trim());
    if (!m) continue;
    const filePath = normalizeRelativePath(resolvedRoot, m[1]);
    const line = Number.parseInt(m[2], 10);
    const column = Number.parseInt(m[3], 10);
    const code = m[4];
    const message = m[5].trim();
    if (!filePath || !Number.isFinite(line) || line < 1) continue;
    diagnostics.push({
      filePath,
      line,
      ...(Number.isFinite(column) && column >= 1 ? { column } : {}),
      code,
      message,
    });
  }

  return diagnostics;
}

function findDeepestNodeAtPosition(sf: ts.SourceFile, pos: number): ts.Node | undefined {
  let found: ts.Node | undefined;
  const visit = (node: ts.Node): void => {
    const start = node.getStart(sf);
    const end = node.getEnd();
    if (pos >= start && pos <= end) {
      found = node;
      ts.forEachChild(node, visit);
    }
  };
  visit(sf);
  return found;
}

function resolveRelativeModuleToPrFile(
  fromRelPath: string,
  specifier: string,
  prFilePaths: Set<string>,
): string | null {
  if (!specifier.startsWith('.')) return null;
  const cleaned = specifier.replace(/\.(?:js|mjs|cjs|ts)$/, '');
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(fromRelPath), cleaned));
  for (const trial of [`${base}.ts`, `${base}/index.ts`, base]) {
    const norm = trial.replace(/\\/g, '/').replace(/^\.\//, '');
    if (prFilePaths.has(norm)) return norm;
  }
  return null;
}

function collectSymbolPrAttribution(
  sym: ts.Symbol | undefined,
  checker: ts.TypeChecker,
  resolvedRoot: string,
  prFilePaths: Set<string>,
  outFiles: Set<string>,
  outSymbols: Set<string>,
): void {
  if (!sym) return;
  let target = sym;
  if (target.flags & ts.SymbolFlags.Alias) {
    try {
      const aliased = checker.getAliasedSymbol(target);
      if (aliased) target = aliased;
    } catch {
      // keep original symbol
    }
  }

  const decls = target.getDeclarations() ?? [];
  for (const decl of decls) {
    const sf = decl.getSourceFile();
    if (!sf) continue;
    const rel = normalizeRelativePath(resolvedRoot, sf.fileName);
    if (prFilePaths.has(rel)) {
      outFiles.add(rel);
      if (target.name) outSymbols.add(target.name);
      // Also add enclosing class/interface/enum name if member declaration
      const parent = decl.parent;
      if (
        parent &&
        (ts.isClassDeclaration(parent) ||
          ts.isInterfaceDeclaration(parent) ||
          ts.isEnumDeclaration(parent)) &&
        parent.name
      ) {
        outSymbols.add(parent.name.text);
      }
    }
  }
}

function collectTypePrAttribution(
  type: ts.Type | undefined,
  checker: ts.TypeChecker,
  resolvedRoot: string,
  prFilePaths: Set<string>,
  outFiles: Set<string>,
  outSymbols: Set<string>,
  depth = 0,
): void {
  if (!type || depth > 2) return;
  collectSymbolPrAttribution(
    type.getSymbol(),
    checker,
    resolvedRoot,
    prFilePaths,
    outFiles,
    outSymbols,
  );
  if (type.aliasSymbol) {
    collectSymbolPrAttribution(
      type.aliasSymbol,
      checker,
      resolvedRoot,
      prFilePaths,
      outFiles,
      outSymbols,
    );
  }
  if (type.isUnionOrIntersection()) {
    for (const member of type.types) {
      collectTypePrAttribution(
        member,
        checker,
        resolvedRoot,
        prFilePaths,
        outFiles,
        outSymbols,
        depth + 1,
      );
    }
  }
}

function attributeDiagnosticWithTypeChecker(
  d: ts.Diagnostic,
  checker: ts.TypeChecker,
  resolvedRoot: string,
  prFilePaths: Set<string>,
): { files: Set<string>; symbols: Set<string> } {
  const outFiles = new Set<string>();
  const outSymbols = new Set<string>();
  if (!d.file || d.start === undefined || prFilePaths.size === 0) {
    return { files: outFiles, symbols: outSymbols };
  }

  const sf = d.file;
  const diagRelPath = normalizeRelativePath(resolvedRoot, sf.fileName);
  const node = findDeepestNodeAtPosition(sf, d.start);
  if (!node) return { files: outFiles, symbols: outSymbols };

  let enclosingCall: ts.CallExpression | ts.NewExpression | undefined;
  let enclosingPropAccess: ts.PropertyAccessExpression | undefined;
  let enclosingImport: ts.ImportDeclaration | ts.ExportDeclaration | undefined;
  let enclosingTypeRef: ts.TypeReferenceNode | undefined;
  let enclosingVarOrAssign: ts.VariableDeclaration | ts.BinaryExpression | undefined;

  let cur: ts.Node | undefined = node;
  while (cur && !ts.isSourceFile(cur)) {
    if (!enclosingCall && (ts.isCallExpression(cur) || ts.isNewExpression(cur))) {
      enclosingCall = cur;
    }
    if (!enclosingPropAccess && ts.isPropertyAccessExpression(cur)) {
      enclosingPropAccess = cur;
    }
    if (!enclosingImport && (ts.isImportDeclaration(cur) || ts.isExportDeclaration(cur))) {
      enclosingImport = cur;
    }
    if (!enclosingTypeRef && ts.isTypeReferenceNode(cur)) {
      enclosingTypeRef = cur;
    }
    if (!enclosingVarOrAssign && (ts.isVariableDeclaration(cur) || ts.isBinaryExpression(cur))) {
      enclosingVarOrAssign = cur;
    }
    cur = cur.parent;
  }

  const code = `TS${d.code}`;

  const inspectCallCallee = (call: ts.CallExpression | ts.NewExpression): void => {
    const callee = call.expression;
    collectSymbolPrAttribution(
      checker.getSymbolAtLocation(callee),
      checker,
      resolvedRoot,
      prFilePaths,
      outFiles,
      outSymbols,
    );
    collectTypePrAttribution(
      checker.getTypeAtLocation(callee),
      checker,
      resolvedRoot,
      prFilePaths,
      outFiles,
      outSymbols,
    );
    if (ts.isPropertyAccessExpression(callee)) {
      collectSymbolPrAttribution(
        checker.getSymbolAtLocation(callee.name),
        checker,
        resolvedRoot,
        prFilePaths,
        outFiles,
        outSymbols,
      );
      collectTypePrAttribution(
        checker.getTypeAtLocation(callee.expression),
        checker,
        resolvedRoot,
        prFilePaths,
        outFiles,
        outSymbols,
      );
    }
  };

  // 1. Call-signature / arg-count mismatch (TS2554, TS2555, TS2769):
  // Attribute STRICTLY to the call's callee/receiver (NEVER to unrelated arguments like ORDER_STATUS.DELIVERED!).
  if (CALL_SIGNATURE_TS_CODES.has(code) && enclosingCall) {
    inspectCallCallee(enclosingCall);
    if (outFiles.size > 0) {
      return { files: outFiles, symbols: outSymbols };
    }
  }

  // 2. Missing exported member on import/export (TS2305, TS2614, TS2724):
  if (IMPORT_MEMBER_TS_CODES.has(code) && enclosingImport?.moduleSpecifier) {
    collectSymbolPrAttribution(
      checker.getSymbolAtLocation(enclosingImport.moduleSpecifier),
      checker,
      resolvedRoot,
      prFilePaths,
      outFiles,
      outSymbols,
    );
    if (ts.isStringLiteral(enclosingImport.moduleSpecifier)) {
      const resolved = resolveRelativeModuleToPrFile(
        diagRelPath,
        enclosingImport.moduleSpecifier.text,
        prFilePaths,
      );
      if (resolved) outFiles.add(resolved);
    }
    if (outFiles.size > 0) {
      return { files: outFiles, symbols: outSymbols };
    }
  }

  // 3. Property does not exist on type (TS2339, TS2551):
  if (PROPERTY_MISSING_TS_CODES.has(code) && enclosingPropAccess) {
    collectTypePrAttribution(
      checker.getTypeAtLocation(enclosingPropAccess.expression),
      checker,
      resolvedRoot,
      prFilePaths,
      outFiles,
      outSymbols,
    );
    collectSymbolPrAttribution(
      checker.getSymbolAtLocation(enclosingPropAccess.expression),
      checker,
      resolvedRoot,
      prFilePaths,
      outFiles,
      outSymbols,
    );
    if (outFiles.size > 0) {
      return { files: outFiles, symbols: outSymbols };
    }
  }

  // 4. Type assignability / argument type mismatch (TS2345, TS2322, TS2741, TS2353):
  if (TYPE_ASSIGN_TS_CODES.has(code)) {
    collectSymbolPrAttribution(
      checker.getSymbolAtLocation(node),
      checker,
      resolvedRoot,
      prFilePaths,
      outFiles,
      outSymbols,
    );
    collectTypePrAttribution(
      checker.getTypeAtLocation(node),
      checker,
      resolvedRoot,
      prFilePaths,
      outFiles,
      outSymbols,
    );
    if (enclosingCall) {
      inspectCallCallee(enclosingCall);
    }
    if (enclosingVarOrAssign) {
      const lhs = ts.isVariableDeclaration(enclosingVarOrAssign)
        ? enclosingVarOrAssign.type ?? enclosingVarOrAssign.name
        : enclosingVarOrAssign.left;
      collectTypePrAttribution(
        checker.getTypeAtLocation(lhs),
        checker,
        resolvedRoot,
        prFilePaths,
        outFiles,
        outSymbols,
      );
    }
    if (outFiles.size > 0) {
      return { files: outFiles, symbols: outSymbols };
    }
  }

  // 5. General fallback across immediate AST context
  collectSymbolPrAttribution(
    checker.getSymbolAtLocation(node),
    checker,
    resolvedRoot,
    prFilePaths,
    outFiles,
    outSymbols,
  );
  collectTypePrAttribution(
    checker.getTypeAtLocation(node),
    checker,
    resolvedRoot,
    prFilePaths,
    outFiles,
    outSymbols,
  );
  if (enclosingTypeRef) {
    collectSymbolPrAttribution(
      checker.getSymbolAtLocation(enclosingTypeRef.typeName),
      checker,
      resolvedRoot,
      prFilePaths,
      outFiles,
      outSymbols,
    );
  }
  if (enclosingPropAccess) {
    collectTypePrAttribution(
      checker.getTypeAtLocation(enclosingPropAccess.expression),
      checker,
      resolvedRoot,
      prFilePaths,
      outFiles,
      outSymbols,
    );
  }
  if (enclosingCall) {
    inspectCallCallee(enclosingCall);
  }
  if (enclosingImport?.moduleSpecifier && ts.isStringLiteral(enclosingImport.moduleSpecifier)) {
    const resolved = resolveRelativeModuleToPrFile(
      diagRelPath,
      enclosingImport.moduleSpecifier.text,
      prFilePaths,
    );
    if (resolved) outFiles.add(resolved);
  }

  return { files: outFiles, symbols: outSymbols };
}

async function runStrategyACli(
  resolvedRoot: string,
  bin: string,
  configFileName: string,
): Promise<{ ok: boolean; diagnostics: ParsedDiagnostic[]; error?: string }> {
  const args =
    configFileName === 'tsconfig.json'
      ? ['--noEmit', '--pretty', 'false']
      : ['-p', configFileName, '--noEmit', '--pretty', 'false'];

  try {
    const { stdout, stderr } = await execFile(bin, args, {
      cwd: resolvedRoot,
      timeout: COMPILER_TIMEOUT_MS,
      maxBuffer: COMPILER_MAX_BUFFER,
      env: process.env,
      windowsHide: true,
      shell: process.platform === 'win32' && /\.(cmd|bat)$/i.test(bin),
    });
    const combined = `${stdout ?? ''}\n${stderr ?? ''}`;
    return { ok: true, diagnostics: parseCliDiagnostics(combined, resolvedRoot) };
  } catch (err: unknown) {
    const e = err as {
      stdout?: string;
      stderr?: string;
      killed?: boolean;
      code?: string | number;
      signal?: string;
      message?: string;
    };
    if (e?.killed || e?.code === 'ETIMEDOUT' || e?.code === 'ENOENT') {
      return {
        ok: false,
        diagnostics: [],
        error: e?.message || `Compiler check timed out or binary unavailable (${String(e?.code ?? e?.signal)})`,
      };
    }
    const combined = `${typeof e?.stdout === 'string' ? e.stdout : ''}\n${typeof e?.stderr === 'string' ? e.stderr : ''}`;
    const diagnostics = parseCliDiagnostics(combined, resolvedRoot);
    return { ok: true, diagnostics };
  }
}

function runStrategyBInProcess(
  resolvedRoot: string,
  configPath: string,
  prFilePaths: Set<string>,
): { ok: boolean; diagnostics: ParsedDiagnostic[]; error?: string } {
  const configFile = ts.readConfigFile(configPath, ts.sys.readFile);
  if (configFile.error) {
    return {
      ok: false,
      diagnostics: [],
      error: ts.flattenDiagnosticMessageText(configFile.error.messageText, ' '),
    };
  }

  const parsed = ts.parseJsonConfigFileContent(configFile.config, ts.sys, resolvedRoot);
  const compilerOptions: ts.CompilerOptions = {
    ...parsed.options,
    noEmit: true,
    skipLibCheck: true,
  };

  const hasNodeModules = fs.existsSync(path.join(resolvedRoot, 'node_modules'));
  const hasAngularCore = fs.existsSync(path.join(resolvedRoot, 'node_modules', '@angular', 'core'));

  let rootNames = parsed.fileNames;
  let host: ts.CompilerHost | undefined;

  if (!hasAngularCore) {
    const virtualShimPath = path.join(resolvedRoot, VIRTUAL_SHIM_BASENAME);
    const normVirtual = path.resolve(virtualShimPath);
    const baseHost = ts.createCompilerHost(compilerOptions);
    const origGetSourceFile = baseHost.getSourceFile.bind(baseHost);
    const origFileExists = baseHost.fileExists.bind(baseHost);
    const origReadFile = baseHost.readFile.bind(baseHost);

    baseHost.getSourceFile = (fileName, languageVersion, onError, shouldCreateNew) => {
      if (path.resolve(fileName) === normVirtual) {
        return ts.createSourceFile(fileName, VIRTUAL_ANGULAR_SHIM_CONTENT, languageVersion, true);
      }
      return origGetSourceFile(fileName, languageVersion, onError, shouldCreateNew);
    };
    baseHost.fileExists = (fileName) => {
      if (path.resolve(fileName) === normVirtual) return true;
      return origFileExists(fileName);
    };
    baseHost.readFile = (fileName) => {
      if (path.resolve(fileName) === normVirtual) return VIRTUAL_ANGULAR_SHIM_CONTENT;
      return origReadFile(fileName);
    };

    host = baseHost;
    rootNames = [...parsed.fileNames, virtualShimPath];
  }

  const program = ts.createProgram({
    rootNames,
    options: compilerOptions,
    host,
  });

  const checker = program.getTypeChecker();
  const rawDiagnostics = ts.getPreEmitDiagnostics(program);
  const diagnostics: ParsedDiagnostic[] = [];

  for (const d of rawDiagnostics) {
    if (d.category !== ts.DiagnosticCategory.Error || !d.file) continue;
    if (path.basename(d.file.fileName) === VIRTUAL_SHIM_BASENAME) continue;
    if (!hasNodeModules && MISSING_LIB_NOISE_CODES.has(d.code)) continue;

    const filePath = normalizeRelativePath(resolvedRoot, d.file.fileName);
    const pos = d.file.getLineAndCharacterOfPosition(d.start ?? 0);
    const line = pos.line + 1;
    const column = pos.character + 1;
    const code = `TS${d.code}`;
    const message = ts.flattenDiagnosticMessageText(d.messageText, ' ');

    const attributed = attributeDiagnosticWithTypeChecker(d, checker, resolvedRoot, prFilePaths);
    diagnostics.push({
      filePath,
      line,
      column,
      code,
      message,
      ...(attributed.files.size > 0 ? { causedByPrFiles: attributed.files } : {}),
      ...(attributed.symbols.size > 0 ? { causedBySymbols: attributed.symbols } : {}),
    });
  }

  return { ok: true, diagnostics };
}

interface PrUnitSymbolIndex {
  prFilePaths: Set<string>;
  unitOwnFiles: Map<string, Set<string>>;
  unitExportedSymbols: Map<string, Set<string>>;
  symbolToPrFiles: Map<string, Set<string>>;
  memberToPrFiles: Map<string, Set<string>>;
}

function buildPrUnitSymbolIndex(units: AngularUnit[]): PrUnitSymbolIndex {
  const prFilePaths = new Set<string>();
  const unitOwnFiles = new Map<string, Set<string>>();
  const unitExportedSymbols = new Map<string, Set<string>>();
  const symbolToPrFiles = new Map<string, Set<string>>();
  const memberToPrFiles = new Map<string, Set<string>>();

  const recordSymbol = (sym: string, filePath: string, unitSymSet: Set<string>): void => {
    if (!sym || sym.length < 2) return;
    unitSymSet.add(sym);
    let set = symbolToPrFiles.get(sym);
    if (!set) {
      set = new Set<string>();
      symbolToPrFiles.set(sym, set);
    }
    set.add(filePath);
  };

  const recordMember = (member: string, filePath: string): void => {
    if (!member || member.length < 2) return;
    let set = memberToPrFiles.get(member);
    if (!set) {
      set = new Set<string>();
      memberToPrFiles.set(member, set);
    }
    set.add(filePath);
  };

  for (const unit of units) {
    const ownFiles = new Set<string>();
    const unitSyms = new Set<string>();
    unitOwnFiles.set(unit.id, ownFiles);
    unitExportedSymbols.set(unit.id, unitSyms);

    for (const f of unit.files) {
      const norm = f.path.replace(/\\/g, '/').replace(/^\.\//, '');
      ownFiles.add(norm);
      prFilePaths.add(norm);

      if (!norm.endsWith('.ts') || !f.newContent) continue;
      try {
        const sf = ts.createSourceFile(norm, f.newContent, ts.ScriptTarget.Latest, true);
        for (const stmt of sf.statements) {
          const isExported =
            ts.canHaveModifiers(stmt) &&
            Boolean(ts.getModifiers(stmt)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
          if (!isExported) continue;

          if (ts.isClassDeclaration(stmt) && stmt.name) {
            recordSymbol(stmt.name.text, norm, unitSyms);
            for (const m of stmt.members) {
              if (
                (ts.isMethodDeclaration(m) ||
                  ts.isPropertyDeclaration(m) ||
                  ts.isGetAccessorDeclaration(m) ||
                  ts.isSetAccessorDeclaration(m)) &&
                m.name &&
                ts.isIdentifier(m.name)
              ) {
                recordMember(m.name.text, norm);
              }
            }
          } else if (ts.isInterfaceDeclaration(stmt)) {
            recordSymbol(stmt.name.text, norm, unitSyms);
            for (const m of stmt.members) {
              if (
                (ts.isPropertySignature(m) || ts.isMethodSignature(m)) &&
                m.name &&
                ts.isIdentifier(m.name)
              ) {
                recordMember(m.name.text, norm);
              }
            }
          } else if (
            (ts.isFunctionDeclaration(stmt) ||
              ts.isTypeAliasDeclaration(stmt) ||
              ts.isEnumDeclaration(stmt)) &&
            stmt.name
          ) {
            recordSymbol(stmt.name.text, norm, unitSyms);
          } else if (ts.isVariableStatement(stmt)) {
            for (const decl of stmt.declarationList.declarations) {
              if (ts.isIdentifier(decl.name)) {
                recordSymbol(decl.name.text, norm, unitSyms);
              }
            }
          }
        }
      } catch {
        // ignore parse errors on partial content
      }
    }
  }

  return {
    prFilePaths,
    unitOwnFiles,
    unitExportedSymbols,
    symbolToPrFiles,
    memberToPrFiles,
  };
}

interface ParsedExternalFileBindings {
  sf: ts.SourceFile;
  /** Local imported identifier -> resolved PR file path (if imported from a PR file) */
  importedPrFileByIdent: Map<string, string>;
  /** Class field / constructor param / local variable -> type/token identifier name (e.g. api -> BaseApiService) */
  bindingTypeByVar: Map<string, string>;
}

function parseExternalFileBindings(
  relPath: string,
  content: string,
  index: PrUnitSymbolIndex,
): ParsedExternalFileBindings {
  const sf = ts.createSourceFile(relPath, content, ts.ScriptTarget.Latest, true);
  const importedPrFileByIdent = new Map<string, string>();
  const bindingTypeByVar = new Map<string, string>();

  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    const spec = stmt.moduleSpecifier.text;
    const resolvedPr = resolveRelativeModuleToPrFile(relPath, spec, index.prFilePaths);
    const clause = stmt.importClause;
    if (!clause) continue;

    const bindIdent = (localName: string, exportedName: string): void => {
      if (resolvedPr) {
        importedPrFileByIdent.set(localName, resolvedPr);
        return;
      }
      // Fallback: match aliased import (e.g. `@core/services/base-api.service`) by exported symbol name
      const bySym = index.symbolToPrFiles.get(exportedName);
      if (bySym && bySym.size === 1) {
        importedPrFileByIdent.set(localName, Array.from(bySym)[0]);
      } else if (bySym && bySym.size > 1) {
        const cleanSpec = spec.replace(/\.(?:js|mjs|cjs|ts)$/, '');
        for (const candidate of bySym) {
          if (candidate.replace(/\.ts$/, '').endsWith(cleanSpec.replace(/^@[^/]+\//, ''))) {
            importedPrFileByIdent.set(localName, candidate);
            break;
          }
        }
      }
    };

    if (clause.name) {
      bindIdent(clause.name.text, clause.name.text);
    }
    if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
      for (const el of clause.namedBindings.elements) {
        const exportedName = (el.propertyName ?? el.name).text;
        bindIdent(el.name.text, exportedName);
      }
    }
  }

  const visit = (node: ts.Node): void => {
    // Field or local initialized with `inject(Token)` or `new ClassName(...)`
    if (
      (ts.isPropertyDeclaration(node) || ts.isVariableDeclaration(node)) &&
      ts.isIdentifier(node.name)
    ) {
      const varName = node.name.text;
      if (node.type && ts.isTypeReferenceNode(node.type) && ts.isIdentifier(node.type.typeName)) {
        bindingTypeByVar.set(varName, node.type.typeName.text);
      } else if (node.initializer) {
        let init: ts.Expression = node.initializer;
        while (
          ts.isAsExpression(init) ||
          ts.isParenthesizedExpression(init) ||
          ts.isNonNullExpression(init)
        ) {
          init = init.expression;
        }
        if (
          ts.isCallExpression(init) &&
          ts.isIdentifier(init.expression) &&
          init.expression.text === 'inject' &&
          init.arguments[0] &&
          ts.isIdentifier(init.arguments[0])
        ) {
          bindingTypeByVar.set(varName, init.arguments[0].text);
        } else if (ts.isNewExpression(init) && ts.isIdentifier(init.expression)) {
          bindingTypeByVar.set(varName, init.expression.text);
        }
      }
    }

    // Constructor parameter DI: `constructor(private api: BaseApiService)`
    if (ts.isParameter(node) && ts.isIdentifier(node.name) && node.type) {
      if (ts.isTypeReferenceNode(node.type) && ts.isIdentifier(node.type.typeName)) {
        bindingTypeByVar.set(node.name.text, node.type.typeName.text);
      }
    }

    ts.forEachChild(node, visit);
  };
  visit(sf);

  return { sf, importedPrFileByIdent, bindingTypeByVar };
}

function attributeCliDiagnosticWithAst(
  diag: ParsedDiagnostic,
  bindings: ParsedExternalFileBindings,
  index: PrUnitSymbolIndex,
): void {
  const { sf, importedPrFileByIdent, bindingTypeByVar } = bindings;
  const outFiles = new Set<string>(diag.causedByPrFiles ?? []);
  const outSymbols = new Set<string>(diag.causedBySymbols ?? []);

  const lineIndex = Math.max(0, Math.min(diag.line - 1, sf.getLineStarts().length - 1));
  const lineStart = sf.getLineStarts()[lineIndex] ?? 0;
  const lineEnd =
    lineIndex + 1 < sf.getLineStarts().length ? sf.getLineStarts()[lineIndex + 1] - 1 : sf.text.length;
  const targetOffset = Math.min(
    Math.max(lineStart, lineStart + Math.max(0, (diag.column ?? 1) - 1)),
    Math.max(lineStart, lineEnd),
  );

  const node = findDeepestNodeAtPosition(sf, targetOffset);

  const mapIdentOrFieldToPr = (ident: string): void => {
    const directPr = importedPrFileByIdent.get(ident);
    if (directPr) {
      outFiles.add(directPr);
      outSymbols.add(ident);
    }
    const boundType = bindingTypeByVar.get(ident);
    if (boundType) {
      const boundPr = importedPrFileByIdent.get(boundType);
      if (boundPr) {
        outFiles.add(boundPr);
        outSymbols.add(boundType);
      }
    }
  };

  const inspectReceiverExpr = (expr: ts.Expression): void => {
    if (ts.isIdentifier(expr)) {
      mapIdentOrFieldToPr(expr.text);
    } else if (ts.isPropertyAccessExpression(expr)) {
      if (expr.expression.kind === ts.SyntaxKind.ThisKeyword) {
        mapIdentOrFieldToPr(expr.name.text);
      } else {
        inspectReceiverExpr(expr.expression);
        mapIdentOrFieldToPr(expr.name.text);
      }
    }
  };

  if (node) {
    let enclosingCall: ts.CallExpression | ts.NewExpression | undefined;
    let enclosingPropAccess: ts.PropertyAccessExpression | undefined;
    let enclosingImport: ts.ImportDeclaration | ts.ExportDeclaration | undefined;
    let enclosingStmt: ts.Node | undefined;

    let cur: ts.Node | undefined = node;
    while (cur && !ts.isSourceFile(cur)) {
      if (!enclosingCall && (ts.isCallExpression(cur) || ts.isNewExpression(cur))) {
        enclosingCall = cur;
      }
      if (!enclosingPropAccess && ts.isPropertyAccessExpression(cur)) {
        enclosingPropAccess = cur;
      }
      if (!enclosingImport && (ts.isImportDeclaration(cur) || ts.isExportDeclaration(cur))) {
        enclosingImport = cur;
      }
      if (!enclosingStmt && ts.isStatement(cur)) {
        enclosingStmt = cur;
      }
      cur = cur.parent;
    }

    // 1. Call signature errors (TS2554, TS2555, TS2769): inspect ONLY the callee!
    if (CALL_SIGNATURE_TS_CODES.has(diag.code) && enclosingCall) {
      const callee = enclosingCall.expression;
      if (ts.isPropertyAccessExpression(callee)) {
        inspectReceiverExpr(callee.expression);
        const memberName = callee.name.text;
        const memberPrFiles = index.memberToPrFiles.get(memberName);
        if (outFiles.size === 0 && memberPrFiles && memberPrFiles.size === 1) {
          outFiles.add(Array.from(memberPrFiles)[0]);
        }
      } else {
        inspectReceiverExpr(callee);
      }
      if (outFiles.size > 0) {
        diag.causedByPrFiles = outFiles;
        diag.causedBySymbols = outSymbols;
        return;
      }
    }

    // 2. Import member errors (TS2305, TS2614, TS2724):
    if (
      IMPORT_MEMBER_TS_CODES.has(diag.code) &&
      enclosingImport?.moduleSpecifier &&
      ts.isStringLiteral(enclosingImport.moduleSpecifier)
    ) {
      const resolved = resolveRelativeModuleToPrFile(
        diag.filePath,
        enclosingImport.moduleSpecifier.text,
        index.prFilePaths,
      );
      if (resolved) {
        outFiles.add(resolved);
        diag.causedByPrFiles = outFiles;
        return;
      }
    }

    // 3. Property missing (TS2339, TS2551):
    if (PROPERTY_MISSING_TS_CODES.has(diag.code) && enclosingPropAccess) {
      inspectReceiverExpr(enclosingPropAccess.expression);
      if (outFiles.size > 0) {
        diag.causedByPrFiles = outFiles;
        diag.causedBySymbols = outSymbols;
        return;
      }
    }

    // 4. General enclosing statement / expression identifier matching (never whole file!)
    const scopeRoot = enclosingCall ?? enclosingPropAccess ?? enclosingStmt ?? node;
    const scanNode = (n: ts.Node): void => {
      if (ts.isIdentifier(n)) {
        mapIdentOrFieldToPr(n.text);
      }
      ts.forEachChild(n, scanNode);
    };
    scanNode(scopeRoot);
  }

  // 5. Quoted symbol names in diagnostic message (e.g. `Property 'x' does not exist on type 'BaseApiService'`)
  const quotedRe = /['"`]([A-Za-z_$][A-Za-z0-9_$]{2,})['"`]/g;
  let qm: RegExpExecArray | null;
  while ((qm = quotedRe.exec(diag.message)) !== null) {
    const sym = qm[1];
    const prFiles = index.symbolToPrFiles.get(sym);
    if (prFiles) {
      for (const f of prFiles) outFiles.add(f);
      outSymbols.add(sym);
    }
  }

  if (outFiles.size > 0) diag.causedByPrFiles = outFiles;
  if (outSymbols.size > 0) diag.causedBySymbols = outSymbols;
}

async function readFileLinesCached(
  resolvedRoot: string,
  relPath: string,
  cache: Map<string, string[] | null>,
): Promise<string[] | null> {
  let lines = cache.get(relPath);
  if (lines === undefined) {
    try {
      const content = await fsPromises.readFile(path.join(resolvedRoot, relPath), 'utf8');
      lines = content.split(/\r?\n/);
    } catch {
      lines = null;
    }
    cache.set(relPath, lines);
  }
  return lines;
}

async function readLineFromFile(
  resolvedRoot: string,
  relPath: string,
  lineNumber: number,
  cache: Map<string, string[] | null>,
): Promise<string | undefined> {
  const lines = await readFileLinesCached(resolvedRoot, relPath, cache);
  if (!lines || lineNumber < 1 || lineNumber > lines.length) return undefined;
  const trimmed = lines[lineNumber - 1]?.trim();
  return trimmed ? trimmed.slice(0, 160) : undefined;
}

export async function runCompilerCheck(
  repoPath: string,
  units: AngularUnit[],
): Promise<CompilerCheckSummary> {
  const startMs = performance.now();
  const elapsed = () => Math.max(0, Math.round(performance.now() - startMs));

  try {
    const resolvedRoot = path.resolve(repoPath);
    const tsconfig = findTsConfig(resolvedRoot);
    if (!tsconfig) {
      return {
        ran: false,
        tool: 'none',
        durationMs: 0,
        totalErrors: 0,
        brokenExternalCallers: 0,
      };
    }

    const prIndex = buildPrUnitSymbolIndex(units);
    const localBin = findLocalCompilerBin(resolvedRoot);
    let tool: 'ngc' | 'tsc' = 'tsc';
    let diagnostics: ParsedDiagnostic[] = [];

    if (localBin) {
      tool = localBin.tool;
      const res = await runStrategyACli(resolvedRoot, localBin.bin, tsconfig.fileName);
      if (!res.ok) {
        return {
          ran: false,
          tool: 'none',
          durationMs: elapsed(),
          totalErrors: 0,
          brokenExternalCallers: 0,
          ...(res.error ? { error: res.error } : {}),
        };
      }
      diagnostics = res.diagnostics;
    } else {
      tool = 'tsc';
      const res = runStrategyBInProcess(resolvedRoot, tsconfig.fullPath, prIndex.prFilePaths);
      if (!res.ok) {
        return {
          ran: false,
          tool: 'none',
          durationMs: elapsed(),
          totalErrors: 0,
          brokenExternalCallers: 0,
          ...(res.error ? { error: res.error } : {}),
        };
      }
      diagnostics = res.diagnostics;
    }

    // Group diagnostics by normalized relative POSIX path and sort by priority then line
    const diagnosticsByFile = new Map<string, ParsedDiagnostic[]>();
    for (const diag of diagnostics) {
      let list = diagnosticsByFile.get(diag.filePath);
      if (!list) {
        list = [];
        diagnosticsByFile.set(diag.filePath, list);
      }
      list.push(diag);
    }
    for (const list of diagnosticsByFile.values()) {
      list.sort((a, b) => diagnosticPriority(a.code) - diagnosticPriority(b.code) || a.line - b.line);
    }

    const fileLinesCache = new Map<string, string[] | null>();
    const externalBindingsCache = new Map<string, ParsedExternalFileBindings | null>();
    const brokenExternalFiles = new Set<string>();

    const ensureAstAttributionForFile = async (
      normPath: string,
      fileDiags: ParsedDiagnostic[],
    ): Promise<void> => {
      const needsFallback = fileDiags.some(
        (d) => !d.causedByPrFiles || d.causedByPrFiles.size === 0,
      );
      if (!needsFallback) return;

      let bindings = externalBindingsCache.get(normPath);
      if (bindings === undefined) {
        const lines = await readFileLinesCached(resolvedRoot, normPath, fileLinesCache);
        if (lines) {
          try {
            bindings = parseExternalFileBindings(normPath, lines.join('\n'), prIndex);
          } catch {
            bindings = null;
          }
        } else {
          bindings = null;
        }
        externalBindingsCache.set(normPath, bindings);
      }
      if (!bindings) return;

      for (const diag of fileDiags) {
        if (!diag.causedByPrFiles || diag.causedByPrFiles.size === 0) {
          attributeCliDiagnosticWithAst(diag, bindings, prIndex);
        }
      }
    };

    for (const unit of units) {
      if (!unit.blastRadius || unit.blastRadius.length === 0) continue;

      const unitFiles = prIndex.unitOwnFiles.get(unit.id) ?? new Set<string>();
      const unitSymbols = prIndex.unitExportedSymbols.get(unit.id) ?? new Set<string>();

      let unitMutated = false;
      for (const caller of unit.blastRadius) {
        if (caller.inPr) continue;
        const normPath = caller.filePath.replace(/\\/g, '/').replace(/^\.\//, '');
        const fileDiags = diagnosticsByFile.get(normPath);
        if (!fileDiags || fileDiags.length === 0) continue;

        await ensureAstAttributionForFile(normPath, fileDiags);

        // Strictly match ONLY diagnostics attributed to THIS unit's files/symbols (fixes EXT-01 / S2-C4-NEW-01)
        const matchingDiags = fileDiags.filter((diag) => {
          if (diag.causedByPrFiles && diag.causedByPrFiles.size > 0) {
            for (const prFile of diag.causedByPrFiles) {
              if (unitFiles.has(prFile)) return true;
            }
            return false;
          }
          if (diag.causedBySymbols && diag.causedBySymbols.size > 0) {
            for (const sym of diag.causedBySymbols) {
              if (unitSymbols.has(sym)) return true;
            }
            return false;
          }
          if (
            caller.symbol &&
            new RegExp(`['"\`]${escapeRegExp(caller.symbol)}['"\`]`).test(diag.message)
          ) {
            return true;
          }
          return false;
        });

        if (matchingDiags.length === 0) continue;

        const best = matchingDiags[0];
        caller.compilerBroken = true;
        caller.compilerCode = best.code;
        caller.compilerMessage = best.message;
        caller.line = best.line;

        const refreshedSnippet = await readLineFromFile(
          resolvedRoot,
          normPath,
          best.line,
          fileLinesCache,
        );
        if (refreshedSnippet) {
          caller.snippet = refreshedSnippet;
        }

        brokenExternalFiles.add(normPath);
        unitMutated = true;
      }

      if (unitMutated) {
        unit.blastRadius = sortBlastRadiusCallers(unit.blastRadius);
      }
    }

    return {
      ran: true,
      tool,
      durationMs: elapsed(),
      totalErrors: diagnostics.length,
      brokenExternalCallers: brokenExternalFiles.size,
    };
  } catch (err: unknown) {
    return {
      ran: false,
      tool: 'none',
      durationMs: elapsed(),
      totalErrors: 0,
      brokenExternalCallers: 0,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
