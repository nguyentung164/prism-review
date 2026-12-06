import crypto from 'node:crypto';
import { execFile as execFileCb } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import ts from 'typescript';
import type {
  Finding,
  ParsedFileDiff,
  RepoDNA,
  ReviewRule,
} from '@prism/shared';
import { matchesRuleGlobs, stripInlineIgnoredFindings } from '../rules/loader.js';
import { getOrParseSourceFile } from './repo-dna.js';

const execFile = promisify(execFileCb);

// ----------------------------------------------------------------------------
// Shared Constants & Helpers
// ----------------------------------------------------------------------------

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

// Unused export detector limits & exemptions
const UNUSED_SYMBOL_BATCH_SIZE = 40;
const UNUSED_GIT_GREP_TIMEOUT_MS = 10_000;
const UNUSED_GIT_GREP_MAX_BUFFER = 16 * 1024 * 1024;
const UNUSED_GIT_GREP_CONCURRENCY = 4;
const UNUSED_MAX_PER_FILE = 2;
const UNUSED_MAX_TOTAL = 15;
const FALLBACK_MAX_SCAN_FILES = 5000;
const FALLBACK_READ_CONCURRENCY = 16;

// Circular dependency detector limits
const MAX_GRAPH_DEPTH = 5;
const MAX_GRAPH_EXTERNAL_FILES = 200;
const MAX_CYCLE_LENGTH = 6;
const MAX_CYCLES_PER_PR = 15;
const MAX_DFS_STEPS_PER_START = 4000;

// Copy-paste block detector limits
const COPY_PASTE_WINDOW_LINES = 10;
const COPY_PASTE_MIN_EXEC_LINES = 2;
const COPY_PASTE_MIN_TOKENS = 30;
const COPY_PASTE_MAX_TOTAL = 6;

const IDENTIFIER_RE = /(?<![A-Za-z0-9_$])[A-Za-z_$][A-Za-z0-9_$]{2,}(?![A-Za-z0-9_$])/g;

const EXEMPT_ANGULAR_DECORATORS = new Set([
  'Component',
  'Directive',
  'Pipe',
  'NgModule',
]);

const EXEMPT_SYMBOL_SUFFIXES = [
  'Component',
  'Directive',
  'Pipe',
  'Guard',
  'Interceptor',
  'Module',
  'Routes',
];

const EXEMPT_CONST_SUFFIXES = [
  'Guard',
  'Interceptor',
  'Routes',
  'Config',
  'Resolver',
];

const EXECUTABLE_KEYWORDS = new Set([
  'if',
  'else',
  'for',
  'while',
  'do',
  'switch',
  'case',
  'return',
  'try',
  'catch',
  'finally',
  'throw',
  'await',
  'yield',
]);

const EXECUTABLE_MEMBER_METHODS = new Set([
  'pipe',
  'map',
  'filter',
  'reduce',
  'flatMap',
  'switchMap',
  'mergeMap',
  'concatMap',
  'exhaustMap',
  'tap',
  'subscribe',
  'forEach',
  'find',
  'some',
  'every',
  'sort',
  'slice',
  'splice',
  'push',
]);

const TRIVIAL_PUNCTUATION_ONLY_RE = /^[\s{}()[\];,]+$/;

function normalizePath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '');
}

function isExcludedRepoPath(relPath: string): boolean {
  const lower = relPath.toLowerCase();
  if (lower.endsWith('.d.ts') || lower.endsWith('.generated.ts') || lower.endsWith('.g.ts')) {
    return true;
  }
  const segments = lower.split('/');
  for (const seg of segments) {
    if (SKIP_DIRS.has(seg)) return true;
  }
  return false;
}

function isCommentLine(trimmed: string): boolean {
  return (
    !trimmed ||
    trimmed.startsWith('//') ||
    trimmed.startsWith('/*') ||
    trimmed.startsWith('*')
  );
}

function hasModifier(node: ts.Node, kind: ts.SyntaxKind): boolean {
  if (!ts.canHaveModifiers(node)) return false;
  return Boolean(ts.getModifiers(node)?.some((m) => m.kind === kind));
}

function getDecoratorExpressions(node: ts.Node): Array<{ name: string; call?: ts.CallExpression }> {
  if (!ts.canHaveDecorators(node)) return [];
  const decorators = ts.getDecorators(node);
  if (!decorators) return [];

  const result: Array<{ name: string; call?: ts.CallExpression }> = [];
  for (const dec of decorators) {
    const expr = dec.expression;
    if (ts.isCallExpression(expr)) {
      if (ts.isIdentifier(expr.expression)) {
        result.push({ name: expr.expression.text, call: expr });
      } else if (ts.isPropertyAccessExpression(expr.expression)) {
        result.push({ name: expr.expression.name.text, call: expr });
      }
    } else if (ts.isIdentifier(expr)) {
      result.push({ name: expr.text });
    }
  }
  return result;
}

function isProvidedInRootService(node: ts.ClassDeclaration): boolean {
  const decorators = getDecoratorExpressions(node);
  for (const dec of decorators) {
    if (dec.name !== 'Injectable' || !dec.call || dec.call.arguments.length === 0) continue;
    const firstArg = dec.call.arguments[0];
    if (!ts.isObjectLiteralExpression(firstArg)) continue;
    for (const prop of firstArg.properties) {
      if (!ts.isPropertyAssignment(prop)) continue;
      const propName = ts.isIdentifier(prop.name)
        ? prop.name.text
        : ts.isStringLiteral(prop.name)
          ? prop.name.text
          : '';
      if (propName === 'providedIn') {
        if (ts.isStringLiteral(prop.initializer) || ts.isNoSubstitutionTemplateLiteral(prop.initializer)) {
          const val = prop.initializer.text.trim();
          if (val === 'root' || val === 'any' || val === 'platform') {
            return true;
          }
        }
      }
    }
  }
  return false;
}

function resolveUnitId(
  file: ParsedFileDiff,
  normPath: string,
  unitByFile: Map<string, string>,
): string {
  return unitByFile.get(file.path) ?? unitByFile.get(normPath) ?? file.path;
}

// ----------------------------------------------------------------------------
// Check 1: hygiene-unused-export (knip-style Dead Code / Orphan Export Detector)
// ----------------------------------------------------------------------------

interface ExportCandidate {
  name: string;
  kind: 'function' | 'const' | 'enum' | 'interface' | 'type' | 'class';
  file: ParsedFileDiff;
  normPath: string;
  line: number;
  snippet: string;
  usedInternally: boolean;
}

function isExemptUnusedExportFile(normPath: string): boolean {
  const lower = normPath.toLowerCase();
  const base = path.posix.basename(lower);
  if (
    base === 'index.ts' ||
    base === 'main.ts' ||
    base === 'polyfills.ts' ||
    base === 'test.ts' ||
    base === 'environment.ts' ||
    /^environment\..+\.ts$/.test(base)
  ) {
    return true;
  }
  if (
    lower.endsWith('.routes.ts') ||
    lower.endsWith('.routing.ts') ||
    lower.endsWith('.spec.ts') ||
    lower.endsWith('.test.ts') ||
    lower.endsWith('.config.ts') ||
    lower.endsWith('.module.ts') ||
    lower.endsWith('.d.ts') ||
    lower.endsWith('.generated.ts') ||
    lower.endsWith('.g.ts')
  ) {
    return true;
  }
  return false;
}

function hasExemptSuffix(name: string, suffixes: string[]): boolean {
  return suffixes.some((suffix) => name.length > suffix.length && name.endsWith(suffix));
}

function countIdentifierOccurrencesInSource(content: string, symbol: string): number {
  let count = 0;
  IDENTIFIER_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = IDENTIFIER_RE.exec(content)) !== null) {
    if (m[0] === symbol) {
      count++;
      if (count >= 2) return count;
    }
  }
  return count;
}

function collectExportCandidates(
  file: ParsedFileDiff,
  normPath: string,
  sourceFileCache?: Map<string, ts.SourceFile>,
): ExportCandidate[] {
  if (!file.newContent) return [];
  const sf = getOrParseSourceFile(normPath, file.newContent, sourceFileCache);
  const lines = file.newContent.split('\n');
  const candidates: ExportCandidate[] = [];
  const seenNames = new Set<string>();

  const pushCandidate = (
    name: string,
    kind: ExportCandidate['kind'],
    node: ts.Node,
  ): void => {
    if (name.length < 3 || seenNames.has(name)) return;
    seenNames.add(name);
    const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
    const snippet = (lines[line - 1] ?? '').trim().slice(0, 180);
    // If identifier appears >= 2 times in its own file (declaration + at least 1 other usage)
    const usedInternally = countIdentifierOccurrencesInSource(file.newContent!, name) >= 2;
    candidates.push({
      name,
      kind,
      file,
      normPath,
      line,
      snippet,
      usedInternally,
    });
  };

  for (const stmt of sf.statements) {
    if (!hasModifier(stmt, ts.SyntaxKind.ExportKeyword)) continue;
    // Default exports can be imported under any arbitrary local identifier
    if (hasModifier(stmt, ts.SyntaxKind.DefaultKeyword)) continue;
    // Ambient declarations
    if (hasModifier(stmt, ts.SyntaxKind.DeclareKeyword)) continue;

    if (ts.isClassDeclaration(stmt) && stmt.name) {
      const name = stmt.name.text;
      const decorators = getDecoratorExpressions(stmt);
      if (decorators.some((d) => EXEMPT_ANGULAR_DECORATORS.has(d.name))) continue;
      if (isProvidedInRootService(stmt)) continue;
      if (hasExemptSuffix(name, EXEMPT_SYMBOL_SUFFIXES)) continue;
      pushCandidate(name, 'class', stmt);
    } else if (ts.isFunctionDeclaration(stmt) && stmt.name) {
      const name = stmt.name.text;
      if (hasExemptSuffix(name, EXEMPT_CONST_SUFFIXES)) continue;
      pushCandidate(name, 'function', stmt);
    } else if (ts.isEnumDeclaration(stmt)) {
      pushCandidate(stmt.name.text, 'enum', stmt);
    } else if (ts.isInterfaceDeclaration(stmt)) {
      pushCandidate(stmt.name.text, 'interface', stmt);
    } else if (ts.isTypeAliasDeclaration(stmt)) {
      pushCandidate(stmt.name.text, 'type', stmt);
    } else if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name)) continue;
        const name = decl.name.text;
        const lower = name.toLowerCase();
        if (lower === 'routes' || lower === 'appconfig') continue;
        if (hasExemptSuffix(name, EXEMPT_CONST_SUFFIXES)) continue;
        pushCandidate(name, 'const', decl);
      }
    }
  }

  return candidates;
}

function collectBarrelReExportedPaths(
  files: ParsedFileDiff[],
  sourceFileCache?: Map<string, ts.SourceFile>,
): Set<string> {
  const reExported = new Set<string>();
  for (const f of files) {
    if (f.status === 'deleted' || f.isBinary || !f.newContent) continue;
    const norm = normalizePath(f.path);
    if (!norm.endsWith('.ts')) continue;
    if (!f.newContent.includes('export *') && !f.newContent.includes('export*')) continue;
    const sf = getOrParseSourceFile(norm, f.newContent, sourceFileCache);
    const dir = path.posix.dirname(norm);
    for (const stmt of sf.statements) {
      if (
        ts.isExportDeclaration(stmt) &&
        !stmt.exportClause &&
        stmt.moduleSpecifier &&
        ts.isStringLiteral(stmt.moduleSpecifier)
      ) {
        const spec = stmt.moduleSpecifier.text;
        if (!spec.startsWith('./') && !spec.startsWith('../')) continue;
        const cleaned = spec.replace(/\.(?:js|mjs|cjs|ts)$/, '');
        const resolved = path.posix.normalize(path.posix.join(dir, cleaned));
        reExported.add(`${resolved}.ts`);
        reExported.add(`${resolved}/index.ts`);
      }
    }
  }
  return reExported;
}

async function isReExportedByDiskBarrel(
  resolvedRoot: string,
  normPath: string,
  barrelCache: Map<string, string | null>,
): Promise<boolean> {
  const dir = path.posix.dirname(normPath);
  const stem = path.posix.basename(normPath, '.ts');
  const escapedStem = stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const starRe = new RegExp(
    `export\\s*\\*\\s*(?:as\\s+[A-Za-z_$][\\w$]*\\s*)?from\\s*['"]\\.\\/${escapedStem}(?:\\.js|\\.ts)?['"]`,
  );

  for (const barrelName of ['index.ts', 'public-api.ts']) {
    const barrelRel = dir === '.' ? barrelName : `${dir}/${barrelName}`;
    if (barrelRel === normPath) continue;

    let barrelContent = barrelCache.get(barrelRel);
    if (barrelContent === undefined) {
      try {
        barrelContent = await fs.readFile(path.resolve(resolvedRoot, barrelRel), 'utf8');
      } catch {
        barrelContent = null;
      }
      barrelCache.set(barrelRel, barrelContent);
    }
    if (barrelContent && starRe.test(barrelContent)) {
      return true;
    }
  }
  return false;
}

function recordExternalSymbolHits(
  relPath: string,
  rawLine: string,
  watchedSymbols: Set<string>,
  symbolToDefiningFiles: Map<string, Set<string>>,
  usedSymbols: Set<string>,
): void {
  const trimmed = rawLine.trim();
  if (isCommentLine(trimmed)) return;

  IDENTIFIER_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = IDENTIFIER_RE.exec(trimmed)) !== null) {
    const ident = m[0];
    if (!watchedSymbols.has(ident) || usedSymbols.has(ident)) continue;
    const definingFiles = symbolToDefiningFiles.get(ident);
    if (!definingFiles) continue;
    // Referenced in any file other than the defining file -> used!
    if (!definingFiles.has(relPath)) {
      usedSymbols.add(ident);
    }
  }
}

async function runUnusedGitGrepBatches(
  resolvedRoot: string,
  symbols: string[],
  watchedSymbols: Set<string>,
  symbolToDefiningFiles: Map<string, Set<string>>,
  deletedPrFiles: Set<string>,
  usedSymbols: Set<string>,
): Promise<boolean> {
  const batches: string[][] = [];
  for (let i = 0; i < symbols.length; i += UNUSED_SYMBOL_BATCH_SIZE) {
    batches.push(symbols.slice(i, i + UNUSED_SYMBOL_BATCH_SIZE));
  }

  let gitFailed = false;
  let cursor = 0;
  const workerCount = Math.min(UNUSED_GIT_GREP_CONCURRENCY, batches.length);

  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < batches.length && !gitFailed) {
        const batch = batches[cursor++];
        const activeBatch = batch.filter((s) => !usedSymbols.has(s));
        if (activeBatch.length === 0) continue;

        const args = [
          '-c',
          'core.quotepath=false',
          'grep',
          '-n',
          '-I',
          '-F',
          '--no-color',
        ];
        for (const sym of activeBatch) {
          args.push('-e', sym);
        }
        args.push(
          '--',
          '*.ts',
          '*.html',
          ':(exclude,glob)**/node_modules/**',
          ':(exclude,glob)**/dist/**',
          ':(exclude,glob)**/.angular/**',
          ':(exclude,glob)**/coverage/**',
          ':(exclude,glob)**/build/**',
          ':(exclude,glob)**/out/**',
          ':(exclude,glob)**/generated/**',
          ':(exclude,glob)**/*.d.ts',
          ':(exclude,glob)**/*.generated.ts',
          ':(exclude,glob)**/*.g.ts',
        );

        try {
          const { stdout } = await execFile('git', args, {
            cwd: resolvedRoot,
            maxBuffer: UNUSED_GIT_GREP_MAX_BUFFER,
            timeout: UNUSED_GIT_GREP_TIMEOUT_MS,
          });
          if (!stdout) continue;

          const lines = stdout.split('\n');
          for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            if (!line) continue;
            const firstColon = line.indexOf(':');
            if (firstColon <= 0) continue;
            const secondColon = line.indexOf(':', firstColon + 1);
            if (secondColon <= firstColon + 1) continue;

            const relPath = normalizePath(line.slice(0, firstColon));
            if (isExcludedRepoPath(relPath) || deletedPrFiles.has(relPath)) continue;

            const text = line.slice(secondColon + 1);
            recordExternalSymbolHits(
              relPath,
              text,
              watchedSymbols,
              symbolToDefiningFiles,
              usedSymbols,
            );
          }
        } catch (err: unknown) {
          const e = err as { code?: number | string; status?: number };
          if (e?.code === 1 || e?.status === 1) {
            continue;
          }
          gitFailed = true;
          return;
        }
      }
    }),
  );

  return !gitFailed;
}

async function collectRepoSourceFilesFallback(
  rootDir: string,
  maxFiles: number,
): Promise<{ files: string[]; truncated: boolean }> {
  const results: string[] = [];
  let truncated = false;

  async function walk(dir: string): Promise<void> {
    if (results.length >= maxFiles) {
      truncated = true;
      return;
    }
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (results.length >= maxFiles) {
        truncated = true;
        return;
      }
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
        await walk(fullPath);
      } else if (entry.isFile()) {
        const lower = entry.name.toLowerCase();
        if (
          (lower.endsWith('.ts') || lower.endsWith('.html')) &&
          !lower.endsWith('.d.ts') &&
          !lower.endsWith('.generated.ts') &&
          !lower.endsWith('.g.ts')
        ) {
          results.push(fullPath);
        }
      }
    }
  }

  await walk(rootDir);
  return { files: results, truncated };
}

async function runUnusedFsFallbackScan(
  resolvedRoot: string,
  watchedSymbols: Set<string>,
  symbolToDefiningFiles: Map<string, Set<string>>,
  deletedPrFiles: Set<string>,
  usedSymbols: Set<string>,
): Promise<boolean> {
  const { files, truncated } = await collectRepoSourceFilesFallback(
    resolvedRoot,
    FALLBACK_MAX_SCAN_FILES,
  );
  if (truncated) {
    // Refuse to claim exports are unused if we could not scan the whole repo
    return false;
  }
  if (files.length === 0) return true;

  let cursor = 0;
  const workerCount = Math.min(FALLBACK_READ_CONCURRENCY, files.length);

  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < files.length) {
        const fullPath = files[cursor++];
        const relPath = normalizePath(path.relative(resolvedRoot, fullPath));
        if (deletedPrFiles.has(relPath)) continue;

        let content: string;
        try {
          content = await fs.readFile(fullPath, 'utf8');
        } catch {
          continue;
        }

        let anyHit = false;
        IDENTIFIER_RE.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = IDENTIFIER_RE.exec(content)) !== null) {
          if (watchedSymbols.has(m[0]) && !usedSymbols.has(m[0])) {
            anyHit = true;
            break;
          }
        }
        if (!anyHit) continue;

        const lines = content.split('\n');
        for (let idx = 0; idx < lines.length; idx++) {
          recordExternalSymbolHits(
            relPath,
            lines[idx],
            watchedSymbols,
            symbolToDefiningFiles,
            usedSymbols,
          );
        }
      }
    }),
  );

  return true;
}

async function detectUnusedExports(
  files: ParsedFileDiff[],
  rule: ReviewRule,
  runId: string,
  unitByFile: Map<string, string>,
  resolvedRoot: string,
  sourceFileCache?: Map<string, ts.SourceFile>,
): Promise<Finding[]> {
  const prBarrelReExported = collectBarrelReExportedPaths(files, sourceFileCache);
  const diskBarrelCache = new Map<string, string | null>();
  const allCandidates: ExportCandidate[] = [];

  for (const file of files) {
    if (file.status !== 'added' || file.isNoise || file.isBinary) continue;
    const normPath = normalizePath(file.path);
    if (!normPath.endsWith('.ts') || isExemptUnusedExportFile(normPath)) continue;
    if (!matchesRuleGlobs(normPath, rule.globs ?? [], rule.excludeGlobs)) continue;
    if (!file.newContent) continue;
    if (prBarrelReExported.has(normPath)) continue;
    if (await isReExportedByDiskBarrel(resolvedRoot, normPath, diskBarrelCache)) continue;

    const fileCandidates = collectExportCandidates(file, normPath, sourceFileCache);
    for (const cand of fileCandidates) {
      allCandidates.push(cand);
    }
  }

  if (allCandidates.length === 0) return [];

  const watchedSymbols = new Set<string>();
  const symbolToDefiningFiles = new Map<string, Set<string>>();
  for (const cand of allCandidates) {
    watchedSymbols.add(cand.name);
    let defSet = symbolToDefiningFiles.get(cand.name);
    if (!defSet) {
      defSet = new Set<string>();
      symbolToDefiningFiles.set(cand.name, defSet);
    }
    defSet.add(cand.normPath);
  }

  const usedSymbols = new Set<string>();
  const deletedPrFiles = new Set<string>();

  // Step 1: Fast in-memory check across ALL other PR files (TS & HTML)
  for (const other of files) {
    const otherNorm = normalizePath(other.path);
    if (other.status === 'deleted') {
      deletedPrFiles.add(otherNorm);
      continue;
    }
    if (other.isBinary || !other.newContent) continue;
    if (!otherNorm.endsWith('.ts') && !otherNorm.endsWith('.html')) continue;

    const lines = other.newContent.split('\n');
    for (let idx = 0; idx < lines.length; idx++) {
      recordExternalSymbolHits(
        otherNorm,
        lines[idx],
        watchedSymbols,
        symbolToDefiningFiles,
        usedSymbols,
      );
    }
  }

  // Step 2: Check remaining unresolved candidates across the whole repository
  const unresolvedSymbols = Array.from(watchedSymbols).filter((s) => !usedSymbols.has(s));
  if (unresolvedSymbols.length > 0) {
    const gitOk = await runUnusedGitGrepBatches(
      resolvedRoot,
      unresolvedSymbols,
      watchedSymbols,
      symbolToDefiningFiles,
      deletedPrFiles,
      usedSymbols,
    );

    if (!gitOk) {
      const fsOk = await runUnusedFsFallbackScan(
        resolvedRoot,
        watchedSymbols,
        symbolToDefiningFiles,
        deletedPrFiles,
        usedSymbols,
      );
      if (!fsOk) {
        // Unable to verify reliably across repo -> emit nothing to keep precision high
        return [];
      }
    }
  }

  // Step 3: Emit findings (capped per file and per PR)
  const findings: Finding[] = [];
  const perFileCount = new Map<string, number>();

  for (const cand of allCandidates) {
    if (findings.length >= UNUSED_MAX_TOTAL) break;
    if (usedSymbols.has(cand.name)) continue;

    const fileCount = perFileCount.get(cand.normPath) ?? 0;
    if (fileCount >= UNUSED_MAX_PER_FILE) continue;
    perFileCount.set(cand.normPath, fileCount + 1);

    const unitId = resolveUnitId(cand.file, cand.normPath, unitByFile);
    const suggestion = cand.usedInternally
      ? `Symbol \`${cand.name}\` chỉ được dùng nội bộ trong \`${path.posix.basename(cand.normPath)}\`. Hãy bỏ từ khóa \`export\` để giữ phạm vi private, hoặc import vào nơi dự định sử dụng.`
      : `Xóa khai báo thừa \`${cand.name}\` để tránh dead code, hoặc import và kết nối vào module/component cần dùng.`;

    findings.push({
      id: `hygiene-unused-${runId}-${cand.normPath}-${cand.line}-${cand.name}`,
      runId,
      unitId,
      filePath: cand.file.path,
      line: cand.line,
      side: 'RIGHT',
      category: 'structure',
      severity: rule.severity,
      source: 'ast-100',
      ruleId: 'hygiene-unused-export',
      ruleName: rule.name,
      title: `Export \`${cand.name}\` mới tạo nhưng chưa được sử dụng ở đâu`,
      message: `Khai báo \`export ${cand.kind} ${cand.name}\` trong file mới \`${cand.normPath}\` không có bất kỳ tham chiếu nào trong PR hay toàn bộ repository (thường sót lại sau các vòng chỉnh sửa AI).`,
      suggestion,
      codeSnippet: cand.snippet || undefined,
      decision: 'pending',
      verified: true,
      confidence: 0.9,
      ...(rule.mode === 'shadow' ? { shadow: true } : {}),
    });
  }

  return findings;
}

// ----------------------------------------------------------------------------
// Check 2: hygiene-circular-dependency (dependency-cruiser-style Cycle Detector)
// ----------------------------------------------------------------------------

interface PathAliasEntry {
  prefix: string;
  suffix: string;
  hasWildcard: boolean;
  targets: string[];
}

interface TsPathConfig {
  baseUrl: string;
  aliases: PathAliasEntry[];
}

interface ImportEdge {
  target: string;
  line: number;
  specifier: string;
  /** Present ONLY when the import/export uses exclusively named non-type-prefixed bindings (for implicit type-only filtering) */
  namedBindings?: string[];
}

async function readTsConfigRecursive(
  configAbsPath: string,
  depth = 0,
): Promise<{ baseUrl?: string; paths?: Record<string, string[]> }> {
  if (depth > 4) return {};
  let raw: string;
  try {
    raw = await fs.readFile(configAbsPath, 'utf8');
  } catch {
    return {};
  }

  const parsed = ts.parseConfigFileTextToJson(configAbsPath, raw);
  if (parsed.error || !parsed.config || typeof parsed.config !== 'object') {
    return {};
  }

  const config = parsed.config as {
    extends?: string | string[];
    compilerOptions?: {
      baseUrl?: string;
      paths?: Record<string, string[]>;
    };
  };

  let inheritedBaseUrl: string | undefined;
  let inheritedPaths: Record<string, string[]> = {};
  const extendsList = Array.isArray(config.extends)
    ? config.extends
    : typeof config.extends === 'string'
      ? [config.extends]
      : [];

  for (const ext of extendsList) {
    if (typeof ext !== 'string' || !ext.startsWith('.')) continue;
    const extPath = ext.endsWith('.json') ? ext : `${ext}.json`;
    const parentRes = await readTsConfigRecursive(
      path.resolve(path.dirname(configAbsPath), extPath),
      depth + 1,
    );
    if (parentRes.baseUrl) inheritedBaseUrl = parentRes.baseUrl;
    if (parentRes.paths) inheritedPaths = { ...inheritedPaths, ...parentRes.paths };
  }

  const ownBaseUrl = config.compilerOptions?.baseUrl;
  const ownPaths = config.compilerOptions?.paths;

  return {
    baseUrl: ownBaseUrl ?? inheritedBaseUrl,
    paths: ownPaths ? { ...inheritedPaths, ...ownPaths } : Object.keys(inheritedPaths).length > 0 ? inheritedPaths : undefined,
  };
}

async function loadTsPathConfig(resolvedRoot: string): Promise<TsPathConfig> {
  const candidates = ['tsconfig.json', 'tsconfig.app.json', 'tsconfig.base.json'];
  let mergedBaseUrl = '.';
  let mergedPaths: Record<string, string[]> = {};

  for (const name of candidates) {
    const res = await readTsConfigRecursive(path.join(resolvedRoot, name));
    if (res.baseUrl && mergedBaseUrl === '.') {
      mergedBaseUrl = res.baseUrl;
    }
    if (res.paths && Object.keys(res.paths).length > 0) {
      // Earlier candidates take precedence over later fallback configs, while merging ALL unique aliases (S1-C5-02)
      mergedPaths = { ...res.paths, ...mergedPaths };
    }
  }

  const aliases: PathAliasEntry[] = [];
  for (const [pattern, targets] of Object.entries(mergedPaths)) {
    if (!Array.isArray(targets) || targets.length === 0) continue;
    const starIdx = pattern.indexOf('*');
    if (starIdx >= 0) {
      aliases.push({
        prefix: pattern.slice(0, starIdx),
        suffix: pattern.slice(starIdx + 1),
        hasWildcard: true,
        targets,
      });
    } else {
      aliases.push({
        prefix: pattern,
        suffix: '',
        hasWildcard: false,
        targets,
      });
    }
  }

  // Match longest prefix first for specificity
  aliases.sort((a, b) => b.prefix.length - a.prefix.length);

  return {
    baseUrl: mergedBaseUrl.replace(/\\/g, '/').replace(/^\.\//, ''),
    aliases,
  };
}

function isTypeOnlyImportDeclaration(stmt: ts.ImportDeclaration): boolean {
  const clause = stmt.importClause;
  if (!clause) return false; // side-effect import: import './x'
  if (clause.isTypeOnly) return true;
  if (
    !clause.name &&
    clause.namedBindings &&
    ts.isNamedImports(clause.namedBindings) &&
    clause.namedBindings.elements.length > 0 &&
    clause.namedBindings.elements.every((el) => el.isTypeOnly)
  ) {
    return true;
  }
  return false;
}

function isTypeOnlyExportDeclaration(stmt: ts.ExportDeclaration): boolean {
  if (stmt.isTypeOnly) return true;
  if (
    stmt.exportClause &&
    ts.isNamedExports(stmt.exportClause) &&
    stmt.exportClause.elements.length > 0 &&
    stmt.exportClause.elements.every((el) => el.isTypeOnly)
  ) {
    return true;
  }
  return false;
}

function extractRuntimeImportSpecifiers(
  normPath: string,
  content: string,
  sourceFileCache?: Map<string, ts.SourceFile>,
): Array<{ specifier: string; line: number; namedBindings?: string[] }> {
  const sf = getOrParseSourceFile(normPath, content, sourceFileCache);
  const imports: Array<{ specifier: string; line: number; namedBindings?: string[] }> = [];

  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt)) {
      if (!ts.isStringLiteral(stmt.moduleSpecifier)) continue;
      if (isTypeOnlyImportDeclaration(stmt)) continue;
      const line = sf.getLineAndCharacterOfPosition(stmt.getStart(sf)).line + 1;
      const clause = stmt.importClause;
      let namedBindings: string[] | undefined;
      if (
        clause &&
        !clause.name &&
        clause.namedBindings &&
        ts.isNamedImports(clause.namedBindings) &&
        clause.namedBindings.elements.length > 0
      ) {
        namedBindings = clause.namedBindings.elements
          .filter((el) => !el.isTypeOnly)
          .map((el) => (el.propertyName ?? el.name).text);
      }
      imports.push({
        specifier: stmt.moduleSpecifier.text,
        line,
        ...(namedBindings ? { namedBindings } : {}),
      });
    } else if (ts.isExportDeclaration(stmt)) {
      if (!stmt.moduleSpecifier || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
      if (isTypeOnlyExportDeclaration(stmt)) continue;
      const line = sf.getLineAndCharacterOfPosition(stmt.getStart(sf)).line + 1;
      let namedBindings: string[] | undefined;
      if (
        stmt.exportClause &&
        ts.isNamedExports(stmt.exportClause) &&
        stmt.exportClause.elements.length > 0
      ) {
        namedBindings = stmt.exportClause.elements
          .filter((el) => !el.isTypeOnly)
          .map((el) => (el.propertyName ?? el.name).text);
      }
      imports.push({
        specifier: stmt.moduleSpecifier.text,
        line,
        ...(namedBindings ? { namedBindings } : {}),
      });
    }
  }

  return imports;
}

interface ExportKindMap {
  typeOnlyNames: Set<string>;
  valueNames: Set<string>;
}

function collectExportKindMap(
  normPath: string,
  content: string,
  sourceFileCache?: Map<string, ts.SourceFile>,
): ExportKindMap {
  const sf = getOrParseSourceFile(normPath, content, sourceFileCache);
  const typeOnlyNames = new Set<string>();
  const valueNames = new Set<string>();

  for (const stmt of sf.statements) {
    if (ts.isInterfaceDeclaration(stmt) && hasModifier(stmt, ts.SyntaxKind.ExportKeyword)) {
      typeOnlyNames.add(stmt.name.text);
    } else if (ts.isTypeAliasDeclaration(stmt) && hasModifier(stmt, ts.SyntaxKind.ExportKeyword)) {
      typeOnlyNames.add(stmt.name.text);
    } else if (
      (ts.isClassDeclaration(stmt) ||
        ts.isFunctionDeclaration(stmt) ||
        ts.isEnumDeclaration(stmt)) &&
      stmt.name &&
      hasModifier(stmt, ts.SyntaxKind.ExportKeyword)
    ) {
      valueNames.add(stmt.name.text);
    } else if (ts.isVariableStatement(stmt) && hasModifier(stmt, ts.SyntaxKind.ExportKeyword)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name)) valueNames.add(decl.name.text);
      }
    } else if (ts.isExportDeclaration(stmt) && stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
      for (const el of stmt.exportClause.elements) {
        if (stmt.isTypeOnly || el.isTypeOnly) {
          typeOnlyNames.add(el.name.text);
        } else {
          valueNames.add(el.name.text);
        }
      }
    }
  }

  return { typeOnlyNames, valueNames };
}

function computeTarjanSccs(adjacency: Map<string, ImportEdge[]>): Map<string, Set<string>> {
  let indexCounter = 0;
  const indexMap = new Map<string, number>();
  const lowLink = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const nodeToScc = new Map<string, Set<string>>();

  const strongConnect = (v: string): void => {
    indexMap.set(v, indexCounter);
    lowLink.set(v, indexCounter);
    indexCounter++;
    stack.push(v);
    onStack.add(v);

    for (const edge of adjacency.get(v) ?? []) {
      const w = edge.target;
      if (!adjacency.has(w)) continue;
      if (!indexMap.has(w)) {
        strongConnect(w);
        lowLink.set(v, Math.min(lowLink.get(v)!, lowLink.get(w)!));
      } else if (onStack.has(w)) {
        lowLink.set(v, Math.min(lowLink.get(v)!, indexMap.get(w)!));
      }
    }

    if (lowLink.get(v) === indexMap.get(v)) {
      const scc = new Set<string>();
      while (stack.length > 0) {
        const w = stack.pop()!;
        onStack.delete(w);
        scc.add(w);
        if (w === v) break;
      }
      // Keep only non-trivial SCCs (size >= 2) or self-loops
      const hasSelfLoop =
        scc.size === 1 && (adjacency.get(v)?.some((e) => e.target === v) ?? false);
      if (scc.size >= 2 || hasSelfLoop) {
        for (const member of scc) {
          nodeToScc.set(member, scc);
        }
      }
    }
  };

  for (const node of adjacency.keys()) {
    if (!indexMap.has(node)) {
      strongConnect(node);
    }
  }

  return nodeToScc;
}

async function resolveImportTarget(
  fromNormPath: string,
  specifier: string,
  tsConfig: TsPathConfig,
  resolvedRoot: string,
  filesByPath: Map<string, ParsedFileDiff>,
  existsCache: Map<string, boolean>,
): Promise<string | null> {
  const candidateBases: string[] = [];

  if (specifier.startsWith('./') || specifier.startsWith('../')) {
    const cleaned = specifier.replace(/\.(?:js|mjs|cjs)$/, '');
    const fromDir = path.posix.dirname(fromNormPath);
    const joined = path.posix.normalize(path.posix.join(fromDir, cleaned));
    if (!joined.startsWith('../') && joined !== '..') {
      candidateBases.push(joined);
    }
  } else {
    for (const alias of tsConfig.aliases) {
      if (alias.hasWildcard) {
        if (
          specifier.startsWith(alias.prefix) &&
          specifier.endsWith(alias.suffix) &&
          specifier.length >= alias.prefix.length + alias.suffix.length
        ) {
          const captured = specifier.slice(
            alias.prefix.length,
            specifier.length - alias.suffix.length,
          );
          for (const targetPattern of alias.targets) {
            const replaced = targetPattern.replace('*', captured).replace(/\.(?:js|mjs|cjs)$/, '');
            const joined =
              tsConfig.baseUrl && tsConfig.baseUrl !== '.'
                ? path.posix.normalize(path.posix.join(tsConfig.baseUrl, replaced))
                : path.posix.normalize(replaced);
            if (!joined.startsWith('../') && joined !== '..') {
              candidateBases.push(joined);
            }
          }
          break;
        }
      } else if (specifier === alias.prefix) {
        for (const targetPattern of alias.targets) {
          const cleaned = targetPattern.replace(/\.(?:js|mjs|cjs)$/, '');
          const joined =
            tsConfig.baseUrl && tsConfig.baseUrl !== '.'
              ? path.posix.normalize(path.posix.join(tsConfig.baseUrl, cleaned))
              : path.posix.normalize(cleaned);
          if (!joined.startsWith('../') && joined !== '..') {
            candidateBases.push(joined);
          }
        }
        break;
      }
    }
  }

  if (candidateBases.length === 0) return null;

  const checkExists = async (rel: string): Promise<boolean> => {
    const norm = normalizePath(rel);
    if (!norm.endsWith('.ts') || isExcludedRepoPath(norm)) return false;

    const prFile = filesByPath.get(norm);
    if (prFile) {
      return prFile.status !== 'deleted';
    }

    const cached = existsCache.get(norm);
    if (cached !== undefined) return cached;

    const abs = path.resolve(resolvedRoot, norm);
    if (!abs.startsWith(resolvedRoot + path.sep) && abs !== resolvedRoot) {
      existsCache.set(norm, false);
      return false;
    }

    try {
      const st = await fs.stat(abs);
      const ok = st.isFile();
      existsCache.set(norm, ok);
      return ok;
    } catch {
      existsCache.set(norm, false);
      return false;
    }
  };

  for (const base of candidateBases) {
    const trials: string[] = [];
    if (base.endsWith('.ts')) {
      trials.push(base);
    } else {
      trials.push(`${base}.ts`, `${base}/index.ts`);
    }
    for (const trial of trials) {
      if (await checkExists(trial)) {
        return normalizePath(trial);
      }
    }
  }

  return null;
}

function canonicalizeCycle(cycle: string[]): { key: string; rotated: string[] } {
  if (cycle.length <= 1) {
    return { key: cycle[0] ?? '', rotated: [...cycle] };
  }
  let minIdx = 0;
  for (let i = 1; i < cycle.length; i++) {
    if (cycle[i] < cycle[minIdx]) {
      minIdx = i;
    }
  }
  const rotated = [...cycle.slice(minIdx), ...cycle.slice(0, minIdx)];
  return { key: rotated.join(' -> '), rotated };
}

function getAddedLineSet(file: ParsedFileDiff): Set<number> {
  const set = new Set<number>();
  for (const h of file.hunks) {
    for (const l of h.lines) {
      if (l.type === 'add' && l.newLineNumber !== null) {
        set.add(l.newLineNumber);
      }
    }
  }
  return set;
}

async function detectCircularDependencies(
  files: ParsedFileDiff[],
  rule: ReviewRule,
  runId: string,
  unitByFile: Map<string, string>,
  resolvedRoot: string,
  filesByPath: Map<string, ParsedFileDiff>,
  sourceFileCache?: Map<string, ts.SourceFile>,
): Promise<Finding[]> {
  const prSeedFiles: ParsedFileDiff[] = [];
  const prSeedPaths = new Set<string>();

  for (const file of files) {
    if (file.status === 'deleted' || file.isNoise || file.isBinary) continue;
    const norm = normalizePath(file.path);
    if (!norm.endsWith('.ts') || isExcludedRepoPath(norm)) continue;
    if (!matchesRuleGlobs(norm, rule.globs ?? [], rule.excludeGlobs)) continue;
    if (!file.newContent) continue;
    prSeedFiles.push(file);
    prSeedPaths.add(norm);
  }

  if (prSeedFiles.length === 0) return [];

  const tsConfig = await loadTsPathConfig(resolvedRoot);
  const existsCache = new Map<string, boolean>();
  const diskContentCache = new Map<string, string | null>();
  const adjacency = new Map<string, ImportEdge[]>();

  let externalFilesRead = 0;

  const getFileContent = async (normPath: string): Promise<string | null> => {
    const prFile = filesByPath.get(normPath);
    if (prFile) {
      if (prFile.status === 'deleted') return null;
      if (prFile.newContent !== undefined) return prFile.newContent;
    }
    const cached = diskContentCache.get(normPath);
    if (cached !== undefined) return cached;
    if (externalFilesRead >= MAX_GRAPH_EXTERNAL_FILES) return null;

    externalFilesRead++;
    const abs = path.resolve(resolvedRoot, normPath);
    if (!abs.startsWith(resolvedRoot + path.sep)) {
      diskContentCache.set(normPath, null);
      return null;
    }
    try {
      const content = await fs.readFile(abs, 'utf8');
      diskContentCache.set(normPath, content);
      return content;
    } catch {
      diskContentCache.set(normPath, null);
      return null;
    }
  };

  // BFS outward up to MAX_GRAPH_DEPTH
  const visited = new Set<string>();
  let frontier: string[] = Array.from(prSeedPaths);
  for (const p of frontier) visited.add(p);

  for (let depth = 0; depth <= MAX_GRAPH_DEPTH && frontier.length > 0; depth++) {
    const nextFrontier: string[] = [];

    for (const currPath of frontier) {
      const content = await getFileContent(currPath);
      if (content === null) continue;

      const rawImports = extractRuntimeImportSpecifiers(currPath, content, sourceFileCache);
      const edges: ImportEdge[] = [];
      const edgeByTarget = new Map<string, ImportEdge>();

      for (const imp of rawImports) {
        const target = await resolveImportTarget(
          currPath,
          imp.specifier,
          tsConfig,
          resolvedRoot,
          filesByPath,
          existsCache,
        );
        if (!target) continue;

        const existingEdge = edgeByTarget.get(target);
        if (existingEdge) {
          // If a second import from the same file is non-named (e.g. default/side-effect), clear namedBindings
          if (!imp.namedBindings) {
            existingEdge.namedBindings = undefined;
          } else if (existingEdge.namedBindings) {
            existingEdge.namedBindings.push(...imp.namedBindings);
          }
          continue;
        }

        const edge: ImportEdge = {
          target,
          line: imp.line,
          specifier: imp.specifier,
          ...(imp.namedBindings ? { namedBindings: [...imp.namedBindings] } : {}),
        };
        edgeByTarget.set(target, edge);
        edges.push(edge);

        if (depth < MAX_GRAPH_DEPTH && !visited.has(target)) {
          visited.add(target);
          nextFrontier.push(target);
        }
      }

      adjacency.set(currPath, edges);
    }

    frontier = nextFrontier;
  }

  // Filter out IMPLICIT TypeScript type-only imports (e.g. `import { SomeInterface } from './b'`)
  // where 100% of imported names are `interface`/`type` in the target file (S2-C4-NEW-10).
  const exportKindsCache = new Map<string, ExportKindMap | null>();
  const getExportKindsForTarget = async (targetPath: string): Promise<ExportKindMap | null> => {
    if (exportKindsCache.has(targetPath)) return exportKindsCache.get(targetPath)!;
    const content = await getFileContent(targetPath);
    if (content === null) {
      exportKindsCache.set(targetPath, null);
      return null;
    }
    const map = collectExportKindMap(targetPath, content, sourceFileCache);
    exportKindsCache.set(targetPath, map);
    return map;
  };

  for (const [srcPath, edges] of adjacency.entries()) {
    const runtimeEdges: ImportEdge[] = [];
    for (const edge of edges) {
      if (edge.namedBindings && edge.namedBindings.length > 0) {
        const targetKinds = await getExportKindsForTarget(edge.target);
        if (
          targetKinds &&
          edge.namedBindings.every(
            (name) => targetKinds.typeOnlyNames.has(name) && !targetKinds.valueNames.has(name),
          )
        ) {
          // Pure implicit type-only import -> erased by TypeScript at compile time (0 runtime cycle!)
          continue;
        }
      }
      runtimeEdges.push(edge);
    }
    adjacency.set(srcPath, runtimeEdges);
  }

  // Tarjan SCC pruning (O(V+E)): completely eliminate dense acyclic DAG nodes before elementary cycle search (S1-C5-02)
  const nodeToScc = computeTarjanSccs(adjacency);

  // Bounded DFS scoped strictly inside each PR seed's non-trivial SCC
  const uniqueCycles = new Map<string, string[]>();
  const sortedSeeds = Array.from(prSeedPaths).sort();

  for (const startNode of sortedSeeds) {
    if (uniqueCycles.size >= MAX_CYCLES_PER_PR) break;
    const scc = nodeToScc.get(startNode);
    if (!scc) continue;

    const pathStack: string[] = [startNode];
    const onStack = new Set<string>([startNode]);
    let steps = 0;

    const dfs = (curr: string): void => {
      if (uniqueCycles.size >= MAX_CYCLES_PER_PR || steps >= MAX_DFS_STEPS_PER_START) {
        return;
      }
      const edges = adjacency.get(curr);
      if (!edges) return;

      for (const edge of edges) {
        if (uniqueCycles.size >= MAX_CYCLES_PER_PR || steps >= MAX_DFS_STEPS_PER_START) {
          return;
        }
        const next = edge.target;
        if (!scc.has(next)) continue; // Never leave the SCC!
        steps++;

        if (next === startNode) {
          const { key, rotated } = canonicalizeCycle(pathStack);
          if (!uniqueCycles.has(key)) {
            uniqueCycles.set(key, rotated);
          }
          continue;
        }

        if (onStack.has(next)) continue;
        if (pathStack.length >= MAX_CYCLE_LENGTH) continue;
        if (!adjacency.has(next)) continue;

        onStack.add(next);
        pathStack.push(next);
        dfs(next);
        pathStack.pop();
        onStack.delete(next);
      }
    };

    dfs(startNode);
  }

  if (uniqueCycles.size === 0) return [];

  // Precompute added line sets for PR files to prefer anchoring on newly added import lines
  const addedLinesByPath = new Map<string, Set<number>>();
  for (const f of prSeedFiles) {
    addedLinesByPath.set(normalizePath(f.path), getAddedLineSet(f));
  }

  const findings: Finding[] = [];

  for (const [canonicalKey, cycleNodes] of uniqueCycles.entries()) {
    // Choose the best PR file in the cycle as the anchor
    let anchorIdx = -1;
    let anchorOnAddedLine = false;
    let anyNodeAddedInPr = false;

    for (let i = 0; i < cycleNodes.length; i++) {
      const node = cycleNodes[i];
      if (!prSeedPaths.has(node)) continue;

      const f = filesByPath.get(node);
      if (f?.status === 'added') anyNodeAddedInPr = true;

      const nextNode = cycleNodes[(i + 1) % cycleNodes.length];
      const edge = adjacency.get(node)?.find((e) => e.target === nextNode);
      const isAddedLine = edge ? Boolean(addedLinesByPath.get(node)?.has(edge.line)) : false;

      if (anchorIdx === -1 || (isAddedLine && !anchorOnAddedLine)) {
        anchorIdx = i;
        anchorOnAddedLine = isAddedLine;
      }
    }

    if (anchorIdx === -1) continue;
    // Skip untouched pre-existing cycles on modified files so we don't flag old imports outside diff hunks (S1-C4-27)
    if (!anchorOnAddedLine && !anyNodeAddedInPr) continue;

    // Rotate cycle to start at anchor
    const ordered = [
      ...cycleNodes.slice(anchorIdx),
      ...cycleNodes.slice(0, anchorIdx),
    ];
    const anchorNorm = ordered[0];
    const nextNorm = ordered[1 % ordered.length];
    const anchorFile = filesByPath.get(anchorNorm);
    if (!anchorFile) continue;

    const anchorEdge = adjacency.get(anchorNorm)?.find((e) => e.target === nextNorm);
    const line = anchorEdge?.line ?? 1;
    const contentLines = (anchorFile.newContent ?? '').split('\n');
    const snippet = (contentLines[line - 1] ?? '').trim().slice(0, 180);

    const closedChain = [...ordered, anchorNorm];
    const shortChain = closedChain.map((p) => path.posix.basename(p)).join(' → ');
    const fullChain = closedChain.join(' → ');
    const shortHash = crypto.createHash('sha1').update(canonicalKey).digest('hex').slice(0, 8);
    const unitId = resolveUnitId(anchorFile, anchorNorm, unitByFile);

    findings.push({
      id: `hygiene-cycle-${runId}-${anchorNorm}-${line}-${shortHash}`,
      runId,
      unitId,
      filePath: anchorFile.path,
      line,
      side: 'RIGHT',
      category: 'structure',
      severity: rule.severity,
      source: 'ast-100',
      ruleId: 'hygiene-circular-dependency',
      ruleName: rule.name,
      title: `Phát sinh vòng lặp import: ${shortChain}`,
      message: `Phát hiện chuỗi import vòng tròn ở runtime: \`${fullChain}\`. Circular dependency có thể gây lỗi Angular DI (NG0200), \`undefined\` khi khởi tạo module hoặc phá vỡ tree-shaking.`,
      suggestion:
        'Tách các interface/model, constant hoặc state dùng chung sang thư mục `shared/` để phá vỡ vòng phụ thuộc; nếu chỉ cần kiểu dữ liệu, đổi sang `import type { ... }` để TypeScript xóa lúc compile.',
      codeSnippet: snippet || undefined,
      decision: 'pending',
      verified: true,
      confidence: 1.0,
      ...(rule.mode === 'shadow' ? { shadow: true } : {}),
    });
  }

  return findings;
}

// ----------------------------------------------------------------------------
// Check 3: hygiene-copy-paste-block (jscpd-style Intra-PR Duplicate Logic Block)
// ----------------------------------------------------------------------------

interface NormalizedLine {
  sourceLine: number;
  norm: string;
  tokenCount: number;
  hasExecSignal: boolean;
}

interface ExtractedBlock {
  file: ParsedFileDiff;
  normPath: string;
  name: string;
  startLine: number;
  lines: NormalizedLine[];
}

function isKeywordToken(kind: ts.SyntaxKind): boolean {
  return (
    kind >= ts.SyntaxKind.FirstKeyword &&
    kind <= ts.SyntaxKind.LastKeyword
  );
}

function isLiteralToken(kind: ts.SyntaxKind): boolean {
  return (
    kind === ts.SyntaxKind.StringLiteral ||
    kind === ts.SyntaxKind.NoSubstitutionTemplateLiteral ||
    kind === ts.SyntaxKind.TemplateHead ||
    kind === ts.SyntaxKind.TemplateMiddle ||
    kind === ts.SyntaxKind.TemplateTail ||
    kind === ts.SyntaxKind.NumericLiteral ||
    kind === ts.SyntaxKind.BigIntLiteral ||
    kind === ts.SyntaxKind.RegularExpressionLiteral
  );
}

function countNewlines(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) count++;
  }
  return count;
}

function tokenizeBlockToNormalizedLines(
  blockText: string,
  baseLine: number,
): NormalizedLine[] {
  const scanner = ts.createScanner(
    ts.ScriptTarget.Latest,
    /* skipTrivia */ false,
    ts.LanguageVariant.Standard,
    blockText,
  );

  const lineTokens = new Map<
    number,
    { tokens: string[]; hasExec: boolean; startsWithImport: boolean }
  >();

  let currentLine = baseLine;
  let prevNonTriviaKind: ts.SyntaxKind | null = null;

  let kind = scanner.scan();
  while (kind !== ts.SyntaxKind.EndOfFileToken) {
    // Re-scan regex literal after expression-starting tokens so `/don't/` doesn't break tokenization (S2-C4-NEW-10)
    if (
      (kind === ts.SyntaxKind.SlashToken || kind === ts.SyntaxKind.SlashEqualsToken) &&
      (prevNonTriviaKind === null ||
        prevNonTriviaKind === ts.SyntaxKind.OpenParenToken ||
        prevNonTriviaKind === ts.SyntaxKind.OpenBracketToken ||
        prevNonTriviaKind === ts.SyntaxKind.OpenBraceToken ||
        prevNonTriviaKind === ts.SyntaxKind.CommaToken ||
        prevNonTriviaKind === ts.SyntaxKind.SemicolonToken ||
        prevNonTriviaKind === ts.SyntaxKind.ColonToken ||
        prevNonTriviaKind === ts.SyntaxKind.QuestionToken ||
        prevNonTriviaKind === ts.SyntaxKind.EqualsToken ||
        prevNonTriviaKind === ts.SyntaxKind.EqualsGreaterThanToken ||
        prevNonTriviaKind === ts.SyntaxKind.ExclamationToken ||
        prevNonTriviaKind === ts.SyntaxKind.AmpersandAmpersandToken ||
        prevNonTriviaKind === ts.SyntaxKind.BarBarToken ||
        prevNonTriviaKind === ts.SyntaxKind.QuestionQuestionToken ||
        prevNonTriviaKind === ts.SyntaxKind.ReturnKeyword ||
        prevNonTriviaKind === ts.SyntaxKind.CaseKeyword ||
        prevNonTriviaKind === ts.SyntaxKind.ThrowKeyword ||
        prevNonTriviaKind === ts.SyntaxKind.InKeyword ||
        prevNonTriviaKind === ts.SyntaxKind.OfKeyword)
    ) {
      kind = scanner.reScanSlashToken();
    }

    const raw = scanner.getTokenText();

    if (
      kind === ts.SyntaxKind.NewLineTrivia ||
      kind === ts.SyntaxKind.WhitespaceTrivia ||
      kind === ts.SyntaxKind.SingleLineCommentTrivia ||
      kind === ts.SyntaxKind.MultiLineCommentTrivia
    ) {
      currentLine += countNewlines(raw);
      kind = scanner.scan();
      continue;
    }

    let entry = lineTokens.get(currentLine);
    if (!entry) {
      entry = { tokens: [], hasExec: false, startsWithImport: false };
      lineTokens.set(currentLine, entry);
    }

    if (entry.tokens.length === 0 && kind === ts.SyntaxKind.ImportKeyword) {
      entry.startsWithImport = true;
    }

    if (kind === ts.SyntaxKind.Identifier) {
      if (
        prevNonTriviaKind === ts.SyntaxKind.DotToken &&
        EXECUTABLE_MEMBER_METHODS.has(raw)
      ) {
        entry.hasExec = true;
      }
      entry.tokens.push('$ID');
    } else if (isLiteralToken(kind)) {
      entry.tokens.push('$LIT');
    } else if (isKeywordToken(kind)) {
      if (EXECUTABLE_KEYWORDS.has(raw)) {
        entry.hasExec = true;
      }
      entry.tokens.push(raw);
    } else {
      entry.tokens.push(raw);
    }

    prevNonTriviaKind = kind;
    // Template literals or multi-line tokens may span lines
    currentLine += countNewlines(raw);
    kind = scanner.scan();
  }

  const normalizedLines: NormalizedLine[] = [];
  const sortedLineNums = Array.from(lineTokens.keys()).sort((a, b) => a - b);

  for (const ln of sortedLineNums) {
    const entry = lineTokens.get(ln)!;
    if (entry.startsWithImport) continue;
    const joined = entry.tokens.join(' ');
    // Skip lines that only contain structural braces/punctuation (e.g. "}", "});")
    if (TRIVIAL_PUNCTUATION_ONLY_RE.test(joined)) continue;
    // Skip trivial inject() field lines if any appear
    if (joined === 'const $ID = $ID ( $ID ) ;' || joined === 'readonly $ID = $ID ( $ID ) ;') {
      continue;
    }

    normalizedLines.push({
      sourceLine: ln,
      norm: joined,
      tokenCount: entry.tokens.length,
      hasExecSignal: entry.hasExec,
    });
  }

  return normalizedLines;
}

function getFunctionLikeName(node: ts.Node): string {
  if (
    (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) &&
    node.name
  ) {
    return node.name.getText();
  }
  if (
    (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) &&
    node.parent
  ) {
    if (ts.isVariableDeclaration(node.parent) && ts.isIdentifier(node.parent.name)) {
      return node.parent.name.text;
    }
    if (ts.isPropertyDeclaration(node.parent) && node.parent.name) {
      return node.parent.name.getText();
    }
    if (ts.isPropertyAssignment(node.parent) && node.parent.name) {
      return node.parent.name.getText();
    }
  }
  return 'anonymous';
}

function extractFunctionBlocks(
  file: ParsedFileDiff,
  normPath: string,
  sourceFileCache?: Map<string, ts.SourceFile>,
): ExtractedBlock[] {
  if (!file.newContent) return [];
  const content = file.newContent;
  const sf = getOrParseSourceFile(normPath, content, sourceFileCache);
  const blocks: ExtractedBlock[] = [];

  const visit = (node: ts.Node): void => {
    // Skip constructors completely (often trivial inject() / field assignments)
    if (ts.isConstructorDeclaration(node)) {
      return;
    }

    if (
      (ts.isFunctionDeclaration(node) ||
        ts.isMethodDeclaration(node) ||
        ts.isArrowFunction(node) ||
        ts.isFunctionExpression(node)) &&
      node.body &&
      ts.isBlock(node.body)
    ) {
      const blockStart = node.body.getStart(sf);
      const blockEnd = node.body.getEnd();
      const baseLine = sf.getLineAndCharacterOfPosition(blockStart).line + 1;
      const blockText = content.slice(blockStart, blockEnd);
      const normLines = tokenizeBlockToNormalizedLines(blockText, baseLine);

      if (normLines.length >= COPY_PASTE_WINDOW_LINES) {
        blocks.push({
          file,
          normPath,
          name: getFunctionLikeName(node),
          startLine: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
          lines: normLines,
        });
      }
      // Do not recurse into nested callbacks inside an already-captured function body
      return;
    }

    ts.forEachChild(node, visit);
  };

  ts.forEachChild(sf, visit);
  return blocks;
}

interface CopyPasteMatch {
  anchorBlock: ExtractedBlock;
  twinBlock: ExtractedBlock;
  anchorStartLine: number;
  anchorEndLine: number;
  twinStartLine: number;
  twinEndLine: number;
  matchedNormLines: number;
  blockLines: number;
}

function detectCopyPasteBlocks(
  files: ParsedFileDiff[],
  rule: ReviewRule,
  runId: string,
  unitByFile: Map<string, string>,
  sourceFileCache?: Map<string, ts.SourceFile>,
): Finding[] {
  const allBlocks: ExtractedBlock[] = [];

  for (const file of files) {
    if (file.status !== 'added' || file.isNoise || file.isBinary) continue;
    const normPath = normalizePath(file.path);
    if (
      !normPath.endsWith('.ts') ||
      normPath.endsWith('.spec.ts') ||
      normPath.endsWith('.test.ts') ||
      isExcludedRepoPath(normPath)
    ) {
      continue;
    }
    if (!matchesRuleGlobs(normPath, rule.globs ?? [], rule.excludeGlobs)) continue;
    if (!file.newContent) continue;

    const fileBlocks = extractFunctionBlocks(file, normPath, sourceFileCache);
    for (const b of fileBlocks) {
      allBlocks.push(b);
    }
  }

  if (allBlocks.length < 2) return [];

  // Build hash index of sliding windows of COPY_PASTE_WINDOW_LINES normalized lines
  interface WindowOcc {
    blockIdx: number;
    offset: number;
  }

  const buckets = new Map<string, WindowOcc[]>();

  for (let bIdx = 0; bIdx < allBlocks.length; bIdx++) {
    const block = allBlocks[bIdx];
    const lines = block.lines;
    for (let i = 0; i <= lines.length - COPY_PASTE_WINDOW_LINES; i++) {
      let execCount = 0;
      let tokenSum = 0;
      const windowParts: string[] = [];

      for (let j = 0; j < COPY_PASTE_WINDOW_LINES; j++) {
        const nl = lines[i + j];
        if (nl.hasExecSignal) execCount++;
        tokenSum += nl.tokenCount;
        windowParts.push(nl.norm);
      }

      if (execCount < COPY_PASTE_MIN_EXEC_LINES || tokenSum < COPY_PASTE_MIN_TOKENS) {
        continue;
      }

      const hash = crypto
        .createHash('sha1')
        .update(windowParts.join('\n'))
        .digest('hex');

      let occs = buckets.get(hash);
      if (!occs) {
        occs = [];
        buckets.set(hash, occs);
      }
      // Guard against huge boilerplate buckets
      if (occs.length < 20) {
        occs.push({ blockIdx: bIdx, offset: i });
      }
    }
  }

  // Keep best (longest) match per unordered pair of distinct files
  const bestByFilePair = new Map<string, CopyPasteMatch>();

  for (const occs of buckets.values()) {
    if (occs.length < 2) continue;

    for (let a = 0; a < occs.length; a++) {
      for (let b = a + 1; b < occs.length; b++) {
        const occA = occs[a];
        const occB = occs[b];
        const blockA = allBlocks[occA.blockIdx];
        const blockB = allBlocks[occB.blockIdx];

        if (blockA.normPath === blockB.normPath) continue;

        // Extend match forward while normalized lines continue to match
        let len = COPY_PASTE_WINDOW_LINES;
        while (
          occA.offset + len < blockA.lines.length &&
          occB.offset + len < blockB.lines.length &&
          blockA.lines[occA.offset + len].norm === blockB.lines[occB.offset + len].norm
        ) {
          len++;
        }

        // Order deterministically: if one is in shared/, keep shared/ as twin and flag the non-shared copy
        const aIsShared = /(?:^|\/)(?:shared|core|common|utils|helpers)\//.test(blockA.normPath);
        const bIsShared = /(?:^|\/)(?:shared|core|common|utils|helpers)\//.test(blockB.normPath);
        let anchorBlock: ExtractedBlock;
        let anchorOffset: number;
        let twinBlock: ExtractedBlock;
        let twinOffset: number;

        if (aIsShared && !bIsShared) {
          anchorBlock = blockB;
          anchorOffset = occB.offset;
          twinBlock = blockA;
          twinOffset = occA.offset;
        } else if (bIsShared && !aIsShared) {
          anchorBlock = blockA;
          anchorOffset = occA.offset;
          twinBlock = blockB;
          twinOffset = occB.offset;
        } else if (blockA.normPath < blockB.normPath) {
          anchorBlock = blockB;
          anchorOffset = occB.offset;
          twinBlock = blockA;
          twinOffset = occA.offset;
        } else {
          anchorBlock = blockA;
          anchorOffset = occA.offset;
          twinBlock = blockB;
          twinOffset = occB.offset;
        }

        const anchorStartLine = anchorBlock.lines[anchorOffset].sourceLine;
        const anchorEndLine = anchorBlock.lines[anchorOffset + len - 1].sourceLine;
        const twinStartLine = twinBlock.lines[twinOffset].sourceLine;
        const twinEndLine = twinBlock.lines[twinOffset + len - 1].sourceLine;
        const blockLines = Math.max(len, anchorEndLine - anchorStartLine + 1);

        const pairKey =
          blockA.normPath < blockB.normPath
            ? `${blockA.normPath}||${blockB.normPath}`
            : `${blockB.normPath}||${blockA.normPath}`;

        const existing = bestByFilePair.get(pairKey);
        if (!existing || len > existing.matchedNormLines) {
          bestByFilePair.set(pairKey, {
            anchorBlock,
            twinBlock,
            anchorStartLine,
            anchorEndLine,
            twinStartLine,
            twinEndLine,
            matchedNormLines: len,
            blockLines,
          });
        }
      }
    }
  }

  if (bestByFilePair.size === 0) return [];

  const ranked = Array.from(bestByFilePair.values())
    .sort((a, b) => {
      if (b.matchedNormLines !== a.matchedNormLines) {
        return b.matchedNormLines - a.matchedNormLines;
      }
      return a.anchorBlock.normPath.localeCompare(b.anchorBlock.normPath);
    })
    .slice(0, COPY_PASTE_MAX_TOTAL);

  const findings: Finding[] = [];

  for (const m of ranked) {
    const twinBasename = path.posix.basename(m.twinBlock.normPath);
    const contentLines = (m.anchorBlock.file.newContent ?? '').split('\n');
    const snippet = (contentLines[m.anchorStartLine - 1] ?? '').trim().slice(0, 180);
    const unitId = resolveUnitId(m.anchorBlock.file, m.anchorBlock.normPath, unitByFile);
    const fnLabel =
      m.anchorBlock.name !== 'anonymous' ? ` trong \`${m.anchorBlock.name}()\`` : '';

    findings.push({
      id: `hygiene-copypaste-${runId}-${m.anchorBlock.normPath}-${m.anchorStartLine}-${twinBasename}-${m.twinStartLine}`,
      runId,
      unitId,
      filePath: m.anchorBlock.file.path,
      line: m.anchorStartLine,
      endLine: m.anchorEndLine,
      side: 'RIGHT',
      category: 'duplicate',
      severity: rule.severity,
      source: 'repo-dna',
      ruleId: 'hygiene-copy-paste-block',
      ruleName: rule.name,
      title: `Khối logic ${m.blockLines} dòng bị copy-paste trùng với \`${twinBasename}:${m.twinStartLine}\``,
      message: `Đoạn code từ dòng ${m.anchorStartLine}–${m.anchorEndLine}${fnLabel} lặp lại cấu trúc logic (${m.matchedNormLines} dòng thực thi chuẩn hóa) giống hệt với \`${m.twinBlock.normPath}:${m.twinStartLine}–${m.twinEndLine}\` trong cùng PR.`,
      suggestion: `Tách khối logic dùng chung giữa \`${path.posix.basename(m.anchorBlock.normPath)}\` và \`${twinBasename}\` thành một helper function hoặc shared service (ví dụ trong \`shared/utils/\`) để tránh phải sửa 2 nơi khi logic thay đổi.`,
      codeSnippet: snippet || undefined,
      decision: 'pending',
      verified: true,
      confidence: 0.88,
      ...(rule.mode === 'shadow' ? { shadow: true } : {}),
    });
  }

  return findings;
}

// ----------------------------------------------------------------------------
// Public Entrypoint
// ----------------------------------------------------------------------------

export async function runHygieneAnalysis(
  files: ParsedFileDiff[],
  _dna: RepoDNA,
  rules: ReviewRule[],
  runId: string,
  unitByFile: Map<string, string>,
  repoPath: string,
  sourceFileCache?: Map<string, ts.SourceFile>,
): Promise<Finding[]> {
  const ruleById = new Map<string, ReviewRule>(rules.map((r) => [r.id, r]));
  const unusedRule = ruleById.get('hygiene-unused-export');
  const cycleRule = ruleById.get('hygiene-circular-dependency');
  const copyPasteRule = ruleById.get('hygiene-copy-paste-block');

  const runUnused = Boolean(unusedRule?.enabled);
  const runCycle = Boolean(cycleRule?.enabled);
  const runCopyPaste = Boolean(copyPasteRule?.enabled);

  if (!runUnused && !runCycle && !runCopyPaste) {
    return [];
  }

  const resolvedRoot = path.resolve(repoPath);
  const filesByPath = new Map<string, ParsedFileDiff>();
  for (const f of files) {
    filesByPath.set(normalizePath(f.path), f);
  }

  const [unusedFindings, cycleFindings, copyPasteFindings] = await Promise.all([
    runUnused && unusedRule
      ? detectUnusedExports(
          files,
          unusedRule,
          runId,
          unitByFile,
          resolvedRoot,
          sourceFileCache,
        )
      : Promise.resolve<Finding[]>([]),
    runCycle && cycleRule
      ? detectCircularDependencies(
          files,
          cycleRule,
          runId,
          unitByFile,
          resolvedRoot,
          filesByPath,
          sourceFileCache,
        )
      : Promise.resolve<Finding[]>([]),
    runCopyPaste && copyPasteRule
      ? Promise.resolve(
          detectCopyPasteBlocks(
            files,
            copyPasteRule,
            runId,
            unitByFile,
            sourceFileCache,
          ),
        )
      : Promise.resolve<Finding[]>([]),
  ]);

  const combined = [...unusedFindings, ...cycleFindings, ...copyPasteFindings];
  return stripInlineIgnoredFindings(combined, filesByPath);
}
