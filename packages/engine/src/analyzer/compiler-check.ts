import { execFile as execFileCb } from 'node:child_process';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import ts from 'typescript';
import type { AngularUnit, CompilerCheckSummary } from '@prism/shared';
import { sortBlastRadiusCallers } from './blast-radius.js';

const execFile = promisify(execFileCb);

const COMPILER_TIMEOUT_MS = 12_000;
const COMPILER_MAX_BUFFER = 8 * 1024 * 1024;
const DIAGNOSTIC_LINE_RE = /^(.+?)\((\d+),(\d+)\):\s+error\s+([A-Z]+\d+):\s+(.+)$/;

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
  code: string;
  message: string;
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

function findTsConfig(resolvedRoot: string): { fileName: string; fullPath: string } | null {
  for (const fileName of ['tsconfig.json', 'tsconfig.app.json']) {
    const fullPath = path.join(resolvedRoot, fileName);
    if (fs.existsSync(fullPath)) {
      return { fileName, fullPath };
    }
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
    const code = m[4];
    const message = m[5].trim();
    if (!filePath || !Number.isFinite(line) || line < 1) continue;
    diagnostics.push({ filePath, line, code, message });
  }

  return diagnostics;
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

  const rawDiagnostics = ts.getPreEmitDiagnostics(program);
  const diagnostics: ParsedDiagnostic[] = [];

  for (const d of rawDiagnostics) {
    if (d.category !== ts.DiagnosticCategory.Error || !d.file) continue;
    if (path.basename(d.file.fileName) === VIRTUAL_SHIM_BASENAME) continue;
    if (!hasNodeModules && MISSING_LIB_NOISE_CODES.has(d.code)) continue;

    const filePath = normalizeRelativePath(resolvedRoot, d.file.fileName);
    const line = d.file.getLineAndCharacterOfPosition(d.start ?? 0).line + 1;
    const code = `TS${d.code}`;
    const message = ts.flattenDiagnosticMessageText(d.messageText, ' ');
    diagnostics.push({ filePath, line, code, message });
  }

  return { ok: true, diagnostics };
}

async function readLineFromFile(
  resolvedRoot: string,
  relPath: string,
  lineNumber: number,
  cache: Map<string, string[] | null>,
): Promise<string | undefined> {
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
      const res = runStrategyBInProcess(resolvedRoot, tsconfig.fullPath);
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
    const brokenExternalFiles = new Set<string>();

    for (const unit of units) {
      if (!unit.blastRadius || unit.blastRadius.length === 0) continue;

      let unitMutated = false;
      for (const caller of unit.blastRadius) {
        if (caller.inPr) continue;
        const normPath = caller.filePath.replace(/\\/g, '/').replace(/^\.\//, '');
        const fileDiags = diagnosticsByFile.get(normPath);
        if (!fileDiags || fileDiags.length === 0) continue;

        const best = fileDiags[0];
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
