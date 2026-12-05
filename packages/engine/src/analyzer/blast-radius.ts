import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import type { AngularUnit, BlastRadiusCaller } from '@prism/shared';

const MAX_SCAN_FILES = 3000;
const MAX_CALLERS_PER_UNIT = 25;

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

function hasExportModifier(node: ts.Node): boolean {
  if (!ts.canHaveModifiers(node)) return false;
  return Boolean(ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
}

function extractExportedSymbols(filePath: string, content: string): string[] {
  const sf = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true);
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

function collectTsFilesSync(rootDir: string, maxFiles: number): string[] {
  const results: string[] = [];

  function walk(dir: string): void {
    if (results.length >= maxFiles) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (results.length >= maxFiles) return;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
        walk(fullPath);
      } else if (entry.isFile()) {
        const lower = entry.name.toLowerCase();
        if (
          lower.endsWith('.ts') &&
          !lower.endsWith('.d.ts') &&
          !lower.endsWith('.generated.ts') &&
          !lower.endsWith('.g.ts')
        ) {
          results.push(fullPath);
        }
      }
    }
  }

  walk(rootDir);
  return results;
}

const IDENTIFIER_RE = /\b[A-Za-z_$][A-Za-z0-9_$]{2,}\b/g;

export function computeBlastRadius(
  repoPath: string,
  units: AngularUnit[],
): Map<string, BlastRadiusCaller[]> {
  const result = new Map<string, BlastRadiusCaller[]>();
  const resolvedRoot = path.resolve(repoPath);

  const allPrFiles = new Set<string>();
  for (const unit of units) {
    for (const f of unit.files) {
      allPrFiles.add(f.path.replace(/\\/g, '/'));
    }
  }

  // Filter eligible units (critical / high / medium) and extract their exported symbols
  interface UnitTarget {
    unit: AngularUnit;
    ownFiles: Set<string>;
    callers: BlastRadiusCaller[];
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
        for (const sym of extractExportedSymbols(norm, f.newContent)) {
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
      callers: [],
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

  const repoTsFiles = collectTsFilesSync(resolvedRoot, MAX_SCAN_FILES);
  let remainingActiveTargets = targets.length;

  for (const fullPath of repoTsFiles) {
    if (remainingActiveTargets <= 0) break;

    const relPath = path.relative(resolvedRoot, fullPath).replace(/\\/g, '/');
    const inPr = allPrFiles.has(relPath);

    let content: string;
    try {
      content = fs.readFileSync(fullPath, 'utf8');
    } catch {
      continue;
    }

    // Single-pass identifier scan across file content against the watched symbol Set
    const matchedTargets = new Map<UnitTarget, Set<string>>();
    IDENTIFIER_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = IDENTIFIER_RE.exec(content)) !== null) {
      const ident = m[0];
      if (!allWatchedSymbols.has(ident)) continue;
      const owners = symbolToTargets.get(ident);
      if (!owners) continue;
      for (const target of owners) {
        if (target.ownFiles.has(relPath)) continue;
        if (target.callers.length >= MAX_CALLERS_PER_UNIT) continue;
        let syms = matchedTargets.get(target);
        if (!syms) {
          syms = new Set<string>();
          matchedTargets.set(target, syms);
        }
        syms.add(ident);
      }
    }

    if (matchedTargets.size === 0) continue;

    // Split lines only for files that actually matched at least one watched symbol
    const lines = content.split('\n');
    const pendingTargets = new Map(matchedTargets);

    for (let idx = 0; idx < lines.length && pendingTargets.size > 0; idx++) {
      const trimmed = lines[idx].trim();
      if (
        !trimmed ||
        trimmed.startsWith('//') ||
        trimmed.startsWith('/*') ||
        trimmed.startsWith('*')
      ) {
        continue;
      }

      IDENTIFIER_RE.lastIndex = 0;
      let lm: RegExpExecArray | null;
      while ((lm = IDENTIFIER_RE.exec(trimmed)) !== null && pendingTargets.size > 0) {
        const ident = lm[0];
        if (!allWatchedSymbols.has(ident)) continue;
        const owners = symbolToTargets.get(ident);
        if (!owners) continue;

        for (const target of owners) {
          const syms = pendingTargets.get(target);
          if (!syms || !syms.has(ident)) continue;

          target.callers.push({
            filePath: relPath,
            line: idx + 1,
            symbol: ident,
            snippet: trimmed.slice(0, 160),
            inPr,
          });
          if (target.callers.length >= MAX_CALLERS_PER_UNIT) {
            remainingActiveTargets--;
          }
          // Only record once per (callerFile, unit) to keep blast radius concise
          pendingTargets.delete(target);
        }
      }
    }
  }

  for (const target of targets) {
    // Prioritize external non-PR callers first, then sort by path
    target.callers.sort(
      (a, b) => Number(a.inPr) - Number(b.inPr) || a.filePath.localeCompare(b.filePath),
    );
    target.unit.blastRadius = target.callers;
    result.set(target.unit.id, target.callers);
  }

  return result;
}
