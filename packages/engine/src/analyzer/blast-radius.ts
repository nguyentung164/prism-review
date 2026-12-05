import { execFile as execFileCb } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import ts from 'typescript';
import type { AngularUnit, BlastRadiusCaller } from '@prism/shared';
import { getOrParseSourceFile } from './repo-dna.js';

const execFile = promisify(execFileCb);

const MAX_CALLERS_PER_UNIT = 25;
const SYMBOL_BATCH_SIZE = 40;
const GIT_GREP_MAX_BUFFER = 16 * 1024 * 1024;
const GIT_GREP_CONCURRENCY = 4;
const FALLBACK_MAX_SCAN_FILES = 5000;
const FALLBACK_READ_CONCURRENCY = 16;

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
]);

const IDENTIFIER_RE = /\b[A-Za-z_$][A-Za-z0-9_$]{2,}\b/g;

function hasExportModifier(node: ts.Node): boolean {
  if (!ts.canHaveModifiers(node)) return false;
  return Boolean(ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
}

function extractExportedSymbols(
  filePath: string,
  content: string,
  sourceFileCache?: Map<string, ts.SourceFile>,
): string[] {
  const sf = getOrParseSourceFile(filePath, content, sourceFileCache);
  const symbols = new Set<string>();

  for (const stmt of sf.statements) {
    if (!hasExportModifier(stmt)) continue;

    if (
      (ts.isClassDeclaration(stmt) ||
        ts.isFunctionDeclaration(stmt) ||
        ts.isInterfaceDeclaration(stmt) ||
        ts.isTypeAliasDeclaration(stmt) ||
        ts.isEnumDeclaration(stmt)) &&
      stmt.name
    ) {
      if (stmt.name.text.length >= 3) {
        symbols.add(stmt.name.text);
      }
    } else if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.name.text.length >= 3) {
          symbols.add(decl.name.text);
        }
      }
    }
  }

  return Array.from(symbols);
}

interface UnitTarget {
  unit: AngularUnit;
  ownFiles: Set<string>;
  seenFiles: Set<string>;
  externalCallers: BlastRadiusCaller[];
  inPrCallers: BlastRadiusCaller[];
}

function isCommentLine(trimmed: string): boolean {
  return (
    !trimmed ||
    trimmed.startsWith('//') ||
    trimmed.startsWith('/*') ||
    trimmed.startsWith('*')
  );
}

function isExcludedPath(relPath: string): boolean {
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

function recordLineMatches(
  relPath: string,
  lineNum: number,
  rawLine: string,
  inPr: boolean,
  allWatchedSymbols: Set<string>,
  symbolToTargets: Map<string, UnitTarget[]>,
): void {
  const trimmed = rawLine.trim();
  if (isCommentLine(trimmed)) return;

  IDENTIFIER_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = IDENTIFIER_RE.exec(trimmed)) !== null) {
    const ident = match[0];
    if (!allWatchedSymbols.has(ident)) continue;
    const owners = symbolToTargets.get(ident);
    if (!owners) continue;

    for (const target of owners) {
      if (target.ownFiles.has(relPath) || target.seenFiles.has(relPath)) continue;
      if (!inPr && target.externalCallers.length >= MAX_CALLERS_PER_UNIT) continue;
      if (inPr && target.inPrCallers.length >= MAX_CALLERS_PER_UNIT) continue;

      target.seenFiles.add(relPath);
      const caller: BlastRadiusCaller = {
        filePath: relPath,
        line: lineNum,
        symbol: ident,
        snippet: trimmed.slice(0, 160),
        inPr,
      };
      if (inPr) {
        target.inPrCallers.push(caller);
      } else {
        target.externalCallers.push(caller);
      }
    }
  }
}

async function runGitGrepBatches(
  resolvedRoot: string,
  symbols: string[],
  allPrFiles: Set<string>,
  allWatchedSymbols: Set<string>,
  symbolToTargets: Map<string, UnitTarget[]>,
): Promise<boolean> {
  const batches: string[][] = [];
  for (let i = 0; i < symbols.length; i += SYMBOL_BATCH_SIZE) {
    batches.push(symbols.slice(i, i + SYMBOL_BATCH_SIZE));
  }

  let gitFailed = false;
  let cursor = 0;
  const workerCount = Math.min(GIT_GREP_CONCURRENCY, batches.length);

  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < batches.length && !gitFailed) {
        const batch = batches[cursor++];
        const args = [
          '-c',
          'core.quotepath=false',
          'grep',
          '-n',
          '-I',
          '-F',
          '--no-color',
        ];
        for (const sym of batch) {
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
            maxBuffer: GIT_GREP_MAX_BUFFER,
            timeout: 15_000,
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

            const relPath = line.slice(0, firstColon).replace(/\\/g, '/');
            if (isExcludedPath(relPath)) continue;
            const lineNum = Number.parseInt(line.slice(firstColon + 1, secondColon), 10);
            if (!Number.isFinite(lineNum) || lineNum < 1) continue;
            const text = line.slice(secondColon + 1);
            recordLineMatches(
              relPath,
              lineNum,
              text,
              allPrFiles.has(relPath),
              allWatchedSymbols,
              symbolToTargets,
            );
          }
        } catch (err: unknown) {
          const e = err as { code?: number | string; status?: number };
          // Exit code 1 simply means zero matches for this batch (valid git repo)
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

async function collectFilesFallback(rootDir: string, maxFiles: number): Promise<string[]> {
  const results: string[] = [];

  async function walk(dir: string): Promise<void> {
    if (results.length >= maxFiles) return;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (results.length >= maxFiles) return;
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
  return results;
}

async function runFsFallbackScan(
  resolvedRoot: string,
  allPrFiles: Set<string>,
  allWatchedSymbols: Set<string>,
  symbolToTargets: Map<string, UnitTarget[]>,
): Promise<void> {
  const files = await collectFilesFallback(resolvedRoot, FALLBACK_MAX_SCAN_FILES);
  if (files.length === 0) return;

  let cursor = 0;
  const workerCount = Math.min(FALLBACK_READ_CONCURRENCY, files.length);

  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < files.length) {
        const fullPath = files[cursor++];
        const relPath = path.relative(resolvedRoot, fullPath).replace(/\\/g, '/');
        const inPr = allPrFiles.has(relPath);

        let content: string;
        try {
          content = await fs.readFile(fullPath, 'utf8');
        } catch {
          continue;
        }

        // Quick whole-file identifier pre-check before splitting into lines
        let anyHit = false;
        IDENTIFIER_RE.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = IDENTIFIER_RE.exec(content)) !== null) {
          if (allWatchedSymbols.has(m[0])) {
            anyHit = true;
            break;
          }
        }
        if (!anyHit) continue;

        const lines = content.split('\n');
        for (let idx = 0; idx < lines.length; idx++) {
          recordLineMatches(
            relPath,
            idx + 1,
            lines[idx],
            inPr,
            allWatchedSymbols,
            symbolToTargets,
          );
        }
      }
    }),
  );
}

export function sortBlastRadiusCallers(callers: BlastRadiusCaller[]): BlastRadiusCaller[] {
  return [...callers].sort((a, b) => {
    const aBrokenExt = !a.inPr && Boolean(a.compilerBroken) ? 0 : !a.inPr ? 1 : 2;
    const bBrokenExt = !b.inPr && Boolean(b.compilerBroken) ? 0 : !b.inPr ? 1 : 2;
    if (aBrokenExt !== bBrokenExt) return aBrokenExt - bBrokenExt;
    return a.filePath.localeCompare(b.filePath);
  });
}

export async function computeBlastRadius(
  repoPath: string,
  units: AngularUnit[],
  sourceFileCache?: Map<string, ts.SourceFile>,
): Promise<Map<string, BlastRadiusCaller[]>> {
  const result = new Map<string, BlastRadiusCaller[]>();
  const resolvedRoot = path.resolve(repoPath);

  const allPrFiles = new Set<string>();
  for (const unit of units) {
    for (const f of unit.files) {
      allPrFiles.add(f.path.replace(/\\/g, '/'));
    }
  }

  const targets: UnitTarget[] = [];
  const allWatchedSymbols = new Set<string>();
  const symbolToTargets = new Map<string, UnitTarget[]>();

  for (const unit of units) {
    if (
      unit.riskTier !== 'critical' &&
      unit.riskTier !== 'high' &&
      unit.riskTier !== 'medium'
    ) {
      result.set(unit.id, []);
      unit.blastRadius = [];
      continue;
    }

    const ownFiles = new Set<string>();
    const symbolSet = new Set<string>();

    for (const f of unit.files) {
      const norm = f.path.replace(/\\/g, '/');
      ownFiles.add(norm);
      if (norm.endsWith('.ts') && !norm.endsWith('.spec.ts') && f.newContent) {
        for (const sym of extractExportedSymbols(norm, f.newContent, sourceFileCache)) {
          symbolSet.add(sym);
          allWatchedSymbols.add(sym);
        }
      }
    }

    if (symbolSet.size === 0) {
      result.set(unit.id, []);
      unit.blastRadius = [];
      continue;
    }

    const target: UnitTarget = {
      unit,
      ownFiles,
      seenFiles: new Set<string>(),
      externalCallers: [],
      inPrCallers: [],
    };
    targets.push(target);

    for (const sym of symbolSet) {
      let list = symbolToTargets.get(sym);
      if (!list) {
        list = [];
        symbolToTargets.set(sym, list);
      }
      list.push(target);
    }
  }

  if (targets.length === 0 || allWatchedSymbols.size === 0) {
    return result;
  }

  const symbolsList = Array.from(allWatchedSymbols);
  const gitOk = await runGitGrepBatches(
    resolvedRoot,
    symbolsList,
    allPrFiles,
    allWatchedSymbols,
    symbolToTargets,
  );

  if (!gitOk) {
    // Clear any partial results from failed git invocation and run async fs fallback
    for (const target of targets) {
      target.seenFiles.clear();
      target.externalCallers.length = 0;
      target.inPrCallers.length = 0;
    }
    await runFsFallbackScan(resolvedRoot, allPrFiles, allWatchedSymbols, symbolToTargets);
  }

  for (const target of targets) {
    target.externalCallers.sort((a, b) => a.filePath.localeCompare(b.filePath));
    target.inPrCallers.sort((a, b) => a.filePath.localeCompare(b.filePath));
    // Prioritize external non-PR callers first, capped at MAX_CALLERS_PER_UNIT
    const merged = [...target.externalCallers, ...target.inPrCallers].slice(
      0,
      MAX_CALLERS_PER_UNIT,
    );
    target.unit.blastRadius = merged;
    result.set(target.unit.id, merged);
  }

  return result;
}
