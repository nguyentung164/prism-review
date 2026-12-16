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
const CODE_FILE_EXT_RE = /\.(?:[cm]?[jt]sx?)$/i;
const TEST_CODE_FILE_RE = /\.(?:spec|test)\.(?:[cm]?[jt]sx?)$/i;

function isCodeSourceFile(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  return CODE_FILE_EXT_RE.test(lower) && !lower.endsWith('.d.ts');
}

function stripTsComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/[^\n]*/g, ' ');
}

function parseExportListNames(inner: string): string[] {
  const out: string[] = [];
  const cleaned = stripTsComments(inner);
  for (const item of cleaned.split(',')) {
    const trimmed = item.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(/\s+as\s+/);
    const name = (parts[1] ?? parts[0] ?? '').replace(/^type\s+/, '').trim();
    if (/^[A-Za-z_$][A-Za-z0-9_$]{2,}$/.test(name)) {
      out.push(name);
    }
  }
  return out;
}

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
    // Handle `export { Foo, Bar as Baz }`
    if (ts.isExportDeclaration(stmt) && stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
      for (const el of stmt.exportClause.elements) {
        const exported = el.name.text;
        if (exported.length >= 3) symbols.add(exported);
      }
      continue;
    }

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

/**
 * Extracts exported symbol names removed or renamed in diff hunks — including single-line
 * `export function/class/const/...` declarations AND multi-line `export { ... }` blocks
 * (both full-block and partial-item removals) so Blast Radius catches every broken caller.
 */
function extractDeletedExportedSymbols(
  hunks: AngularUnit['files'][number]['hunks'],
  newContent?: string,
  filePath?: string,
  sourceFileCache?: Map<string, ts.SourceFile>,
): string[] {
  const symbols = new Set<string>();
  const exportDeclRe =
    /\bexport\s+(?:default\s+)?(?:abstract\s+)?(?:declare\s+)?(?:async\s+)?(?:class|function|interface|type|enum|const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]{2,})\b/g;
  const exportListRe = /\bexport\s+(?:type\s+)?\{([\s\S]*?)\}/g;

  // Pre-compute line ranges of `export { ... }` declarations in the new file to handle partial
  // removals inside huge multi-line export blocks whose opening `export {` is outside hunk context.
  const newExportBlockRanges: Array<{ start: number; end: number }> = [];
  if (newContent && filePath) {
    try {
      const sf = getOrParseSourceFile(filePath, newContent, sourceFileCache);
      for (const stmt of sf.statements) {
        if (ts.isExportDeclaration(stmt) && stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
          const start = sf.getLineAndCharacterOfPosition(stmt.getStart(sf)).line + 1;
          const end = sf.getLineAndCharacterOfPosition(stmt.getEnd()).line + 1;
          newExportBlockRanges.push({ start, end });
        }
      }
    } catch {
      // ignore parse failures
    }
  }

  for (const h of hunks) {
    const oldLines: string[] = [];
    const newLines: string[] = [];
    let lastNewLine = h.newStart;

    for (const line of h.lines) {
      if (line.newLineNumber !== null) lastNewLine = line.newLineNumber;
      if (line.type === 'del') {
        oldLines.push(line.content);
        const trimmed = line.content.trim();
        if (!trimmed || isCommentLine(trimmed)) continue;

        exportDeclRe.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = exportDeclRe.exec(trimmed)) !== null) {
          symbols.add(m[1]);
        }

        // If this deleted line lies inside an existing multi-line `export { ... }` block in the new file,
        // parse exported item(s) directly from the deleted line!
        const insideNewExportBlock = newExportBlockRanges.some(
          (r) => lastNewLine >= r.start && lastNewLine <= r.end,
        );
        if (insideNewExportBlock) {
          for (const name of parseExportListNames(trimmed.replace(/^[{}]+|[{}]+;?$/g, ''))) {
            symbols.add(name);
          }
        }
      } else if (line.type === 'add') {
        newLines.push(line.content);
      } else {
        oldLines.push(line.content);
        newLines.push(line.content);
      }
    }

    // Reconstruct full old-side vs new-side hunk text to accurately diff multi-line `export { ... }` blocks!
    const oldText = stripTsComments(oldLines.join('\n'));
    const newText = stripTsComments(newLines.join('\n'));
    const oldBlockExports = new Set<string>();
    const newBlockExports = new Set<string>();

    exportListRe.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = exportListRe.exec(oldText)) !== null) {
      for (const name of parseExportListNames(m[1])) {
        oldBlockExports.add(name);
      }
    }
    exportListRe.lastIndex = 0;
    while ((m = exportListRe.exec(newText)) !== null) {
      for (const name of parseExportListNames(m[1])) {
        newBlockExports.add(name);
      }
    }

    for (const name of oldBlockExports) {
      if (!newBlockExports.has(name)) {
        symbols.add(name);
      }
    }
  }

  return Array.from(symbols);
}

interface UnitTarget {
  unit: AngularUnit;
  ownFiles: Set<string>;
  symbols: Set<string>;
  callerByFile: Map<string, { caller: BlastRadiusCaller; isImportOnly: boolean }>;
  externalCallers: BlastRadiusCaller[];
  inPrCallers: BlastRadiusCaller[];
}

function isCommentLine(trimmed: string): boolean {
  return (
    !trimmed ||
    trimmed.startsWith('//') ||
    trimmed.startsWith('/*') ||
    trimmed.startsWith('*') ||
    trimmed.startsWith('<!--')
  );
}

/**
 * Strips multi-line HTML comments `<!-- ... -->` while preserving newlines so line numbers stay exact.
 */
function stripMultiLineHtmlComments(html: string): string {
  return html.replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\r\n]/g, ' '));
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

function addCallerToTarget(
  target: UnitTarget,
  relPath: string,
  lineNum: number,
  symbol: string,
  snippet: string,
  inPr: boolean,
  isImportOnly: boolean,
): void {
  if (target.ownFiles.has(relPath)) return;

  const existing = target.callerByFile.get(relPath);
  if (existing) {
    if (existing.isImportOnly && !isImportOnly) {
      existing.caller.line = lineNum;
      existing.caller.symbol = symbol;
      existing.caller.snippet = snippet.slice(0, 160);
      existing.isImportOnly = false;
    }
    return;
  }

  if (!inPr && target.externalCallers.length >= MAX_CALLERS_PER_UNIT) return;
  if (inPr && target.inPrCallers.length >= MAX_CALLERS_PER_UNIT) return;

  const caller: BlastRadiusCaller = {
    filePath: relPath,
    line: lineNum,
    symbol,
    snippet: snippet.slice(0, 160),
    inPr,
  };
  target.callerByFile.set(relPath, { caller, isImportOnly });
  if (inPr) {
    target.inPrCallers.push(caller);
  } else {
    target.externalCallers.push(caller);
  }
}

function matchSpecifierAgainstTarget(
  fromRelPath: string,
  specifier: string,
  target: UnitTarget,
): 'direct' | 'barrel' | null {
  const cleanedSpec = specifier.replace(CODE_FILE_EXT_RE, '');
  if (!cleanedSpec) return null;

  if (cleanedSpec.startsWith('./') || cleanedSpec.startsWith('../')) {
    const base = path.posix.normalize(path.posix.join(path.posix.dirname(fromRelPath), cleanedSpec));
    if (
      target.ownFiles.has(`${base}.ts`) ||
      target.ownFiles.has(`${base}.tsx`) ||
      target.ownFiles.has(`${base}.js`) ||
      target.ownFiles.has(`${base}.jsx`) ||
      target.ownFiles.has(`${base}/index.ts`) ||
      target.ownFiles.has(`${base}/index.tsx`) ||
      target.ownFiles.has(`${base}/index.js`) ||
      target.ownFiles.has(`${base}/index.jsx`) ||
      target.ownFiles.has(base)
    ) {
      return 'direct';
    }
    // Check if specifier points to an ancestor barrel (e.g. `../shared` or `../core/services`)
    // Avoid matching root `.` or ultra-broad top-level containers (`src`, `app`, `modules`) across deep unrelated folders.
    if (base === '.' || base === '..' || base === '') return null;
    const baseClean = base.replace(/\/index$/, '');
    const dirPrefix = `${baseClean}/`;
    const lastSeg = baseClean.split('/').pop()?.toLowerCase() ?? '';
    const isUltraBroadContainer = /^(?:src|app|modules|features|pages)$/.test(lastSeg);
    for (const own of target.ownFiles) {
      if (own.startsWith(dirPrefix)) {
        const remainder = own.slice(dirPrefix.length);
        const depth = remainder.split('/').length;
        if (isUltraBroadContainer && depth > 1) continue;
        return 'barrel';
      }
    }
    return null;
  }

  // Support `@/` and `~/` root aliases (commonly mapped to `src/` or repo root)
  if (cleanedSpec.startsWith('@/') || cleanedSpec.startsWith('~/')) {
    const subPath = cleanedSpec.slice(2).replace(/^\/+/, '');
    if (!subPath) return null;
    const subLower = subPath.toLowerCase();
    const subClean = subLower.replace(/\/index$/, '');
    for (const own of target.ownFiles) {
      const ownLower = own.replace(CODE_FILE_EXT_RE, '').toLowerCase();
      if (
        ownLower === subLower ||
        ownLower === `src/${subLower}` ||
        ownLower.endsWith(`/src/${subLower}`) ||
        ownLower === `${subClean}/index` ||
        ownLower === `src/${subClean}/index` ||
        ownLower.endsWith(`/src/${subClean}/index`)
      ) {
        return 'direct';
      }
    }
    const lastSeg = subClean.split('/').pop() ?? '';
    const isUltraBroad = /^(?:src|app|modules|features|pages)$/.test(lastSeg);
    const dirPrefix = `${subClean}/`;
    const srcDirPrefix = `src/${subClean}/`;
    for (const own of target.ownFiles) {
      const ownLower = own.toLowerCase();
      let remainder: string | null = null;
      if (ownLower.startsWith(srcDirPrefix)) {
        remainder = ownLower.slice(srcDirPrefix.length);
      } else if (ownLower.startsWith(dirPrefix)) {
        remainder = ownLower.slice(dirPrefix.length);
      } else {
        const idx = ownLower.indexOf(`/${srcDirPrefix}`);
        if (idx >= 0) remainder = ownLower.slice(idx + 1 + srcDirPrefix.length);
      }
      if (remainder !== null) {
        if (isUltraBroad && remainder.split('/').length > 1) continue;
        return 'barrel';
      }
    }
    return null;
  }

  // Non-relative specifier: ignore bare external packages unless aliased (e.g. `@core/...`, `@shared/...`, `src/...`)
  if (!cleanedSpec.startsWith('@') && !cleanedSpec.startsWith('src/')) {
    return null;
  }
  // Ignore Angular / RxJS / standard npm scoped packages
  if (/^@(?:angular|ngrx|rxjs|types|nx|nestjs|testing-library)\//i.test(cleanedSpec)) {
    return null;
  }

  const aliasRootMatch = cleanedSpec.match(/^@([^/]+)(?:\/|$)/);
  const aliasRoot = aliasRootMatch?.[1]?.toLowerCase();
  const withoutAlias = cleanedSpec.replace(/^@[^/]+\/?/, '');
  const isKnownFolderAlias =
    aliasRoot !== undefined &&
    /^(?:shared|core|common|features|pages|modules|app|components|services|utils|models)$/.test(
      aliasRoot,
    );

  if (withoutAlias) {
    const withoutLower = withoutAlias.toLowerCase();
    const withoutCleanLower = withoutLower.replace(/\/index$/, '');
    const aliasWithSub = isKnownFolderAlias && aliasRoot ? `${aliasRoot}/${withoutCleanLower}` : null;
    for (const own of target.ownFiles) {
      const ownNoExt = own.replace(CODE_FILE_EXT_RE, '');
      const ownLower = ownNoExt.toLowerCase();
      if (aliasWithSub) {
        // Strict segment match: `@app/form-config` matches `src/app/form-config.ts`,
        // NEVER `src/app/modules/order/cart/form-config.ts`!
        if (
          ownLower === aliasWithSub ||
          ownLower.endsWith(`/${aliasWithSub}`) ||
          ownLower === `${aliasWithSub}/index` ||
          ownLower.endsWith(`/${aliasWithSub}/index`)
        ) {
          return 'direct';
        }
        continue;
      }
      if (
        ownNoExt === withoutAlias ||
        ownNoExt.endsWith(`/${withoutAlias}`) ||
        ownNoExt.endsWith(`/${withoutAlias}/index`)
      ) {
        // For non-folder org scopes (e.g. `@acme/utils`), require symbol check via `'barrel'`
        return !aliasRoot ? 'direct' : 'barrel';
      }
    }
    // Check barrel directory alias (e.g. `@shared/utils` or `@core/services`)
    const seg = `/${withoutAlias.replace(/\/index$/, '')}/`;
    const aliasDirPrefix = aliasWithSub ? `${aliasWithSub}/` : null;
    for (const own of target.ownFiles) {
      const ownLower = own.toLowerCase();
      if (aliasDirPrefix) {
        if (ownLower.startsWith(aliasDirPrefix) || ownLower.includes(`/${aliasDirPrefix}`)) {
          return 'barrel';
        }
        continue;
      }
      if (own.includes(seg) || own.startsWith(`${withoutAlias}/`)) {
        return 'barrel';
      }
    }
  } else {
    // Root alias barrel like `@shared`, `@core`, `@app`
    const aliasName = cleanedSpec.slice(1).toLowerCase();
    for (const own of target.ownFiles) {
      if (
        own.toLowerCase().includes(`/${aliasName}/`) ||
        own.toLowerCase().startsWith(`${aliasName}/`)
      ) {
        return 'barrel';
      }
    }
  }

  return null;
}

/**
 * Finds the first real AST usage line of any of `localNames` in a TypeScript SourceFile
 * (excluding comments, string/template literals, imports, and object property keys `{ Foo: 'v1' }`).
 */
function findFirstRealIdentifierUsage(
  sf: ts.SourceFile,
  localNames: Map<string, string>,
): { line: number; exportedSymbol: string } | null {
  let best: { line: number; exportedSymbol: string } | null = null;

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) return;
    if (ts.isIdentifier(node)) {
      const exported = localNames.get(node.text);
      if (exported) {
        const parent = node.parent;
        // Skip object literal property key `{ PaymentService: 'v1' }` (non-shorthand)
        if (parent && ts.isPropertyAssignment(parent) && parent.name === node) {
          return;
        }
        // Skip property access member name `obj.reset()` unless `node` is the left-hand receiver
        if (parent && ts.isPropertyAccessExpression(parent) && parent.name === node) {
          return;
        }
        // Skip local declaration name shadowing the imported name
        if (
          parent &&
          ((ts.isVariableDeclaration(parent) && parent.name === node) ||
            (ts.isParameter(parent) && parent.name === node) ||
            (ts.isFunctionDeclaration(parent) && parent.name === node) ||
            (ts.isClassDeclaration(parent) && parent.name === node) ||
            (ts.isInterfaceDeclaration(parent) && parent.name === node) ||
            (ts.isTypeAliasDeclaration(parent) && parent.name === node) ||
            (ts.isPropertyDeclaration(parent) && parent.name === node) ||
            (ts.isMethodDeclaration(parent) && parent.name === node))
        ) {
          return;
        }
        const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
        if (!best || line < best.line) {
          best = { line, exportedSymbol: exported };
        }
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  return best;
}

function verifyTsCandidateFile(
  relPath: string,
  content: string,
  inPr: boolean,
  targets: UnitTarget[],
  sourceFileCache?: Map<string, ts.SourceFile>,
): boolean {
  let sf: ts.SourceFile;
  try {
    sf = getOrParseSourceFile(relPath, content, sourceFileCache);
  } catch {
    return false;
  }

  const lines = content.split('\n');
  // target -> { importLine, importSymbol, localToExported }
  const matchedByTarget = new Map<
    UnitTarget,
    { importLine: number; importSymbol: string; localToExported: Map<string, string> }
  >();

  const recordMatch = (
    target: UnitTarget,
    importLine: number,
    exportedSym: string,
    localName?: string,
  ): void => {
    if (target.ownFiles.has(relPath)) return;
    let entry = matchedByTarget.get(target);
    if (!entry) {
      entry = {
        importLine,
        importSymbol: exportedSym,
        localToExported: new Map<string, string>(),
      };
      matchedByTarget.set(target, entry);
    }
    if (localName) {
      entry.localToExported.set(localName, exportedSym);
    }
  };

  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
      const spec = stmt.moduleSpecifier.text;
      const importLine = sf.getLineAndCharacterOfPosition(stmt.getStart(sf)).line + 1;
      const clause = stmt.importClause;

      for (const target of targets) {
        if (target.ownFiles.has(relPath)) continue;
        const kind = matchSpecifierAgainstTarget(relPath, spec, target);
        if (!kind) continue;

        if (!clause) {
          if (kind === 'direct') {
            recordMatch(target, importLine, Array.from(target.symbols)[0] ?? target.unit.name);
          }
          continue;
        }

        if (clause.name) {
          const defName = clause.name.text;
          if (kind === 'direct' || target.symbols.has(defName)) {
            recordMatch(target, importLine, defName, defName);
          }
        }

        if (clause.namedBindings) {
          if (ts.isNamespaceImport(clause.namedBindings)) {
            if (kind === 'direct') {
              const ns = clause.namedBindings.name.text;
              recordMatch(target, importLine, Array.from(target.symbols)[0] ?? ns, ns);
            }
          } else if (ts.isNamedImports(clause.namedBindings)) {
            for (const el of clause.namedBindings.elements) {
              const exportedName = (el.propertyName ?? el.name).text;
              const localName = el.name.text;
              if (kind === 'direct' || target.symbols.has(exportedName)) {
                recordMatch(target, importLine, exportedName, localName);
              }
            }
          }
        }
      }
    } else if (
      ts.isExportDeclaration(stmt) &&
      stmt.moduleSpecifier &&
      ts.isStringLiteral(stmt.moduleSpecifier)
    ) {
      const spec = stmt.moduleSpecifier.text;
      const exportLine = sf.getLineAndCharacterOfPosition(stmt.getStart(sf)).line + 1;
      for (const target of targets) {
        if (target.ownFiles.has(relPath)) continue;
        const kind = matchSpecifierAgainstTarget(relPath, spec, target);
        if (!kind) continue;

        if (!stmt.exportClause) {
          if (kind === 'direct') {
            recordMatch(target, exportLine, Array.from(target.symbols)[0] ?? target.unit.name);
          }
        } else if (ts.isNamedExports(stmt.exportClause)) {
          for (const el of stmt.exportClause.elements) {
            const exportedName = (el.propertyName ?? el.name).text;
            if (kind === 'direct' || target.symbols.has(exportedName)) {
              recordMatch(target, exportLine, exportedName);
            }
          }
        }
      }
    }
  }

  for (const [target, info] of matchedByTarget.entries()) {
    const usage =
      info.localToExported.size > 0
        ? findFirstRealIdentifierUsage(sf, info.localToExported)
        : null;
    const chosenLine = usage ? usage.line : info.importLine;
    const chosenSym = usage ? usage.exportedSymbol : info.importSymbol;
    const snippet = (lines[chosenLine - 1] ?? '').trim();
    addCallerToTarget(target, relPath, chosenLine, chosenSym, snippet, inPr, !usage);
  }
  return matchedByTarget.size > 0;
}

function collectReferencedTargets(
  node: ts.Node,
  importedTargets: Map<string, Set<UnitTarget>>,
): Set<UnitTarget> {
  const found = new Set<UnitTarget>();
  const visit = (cur: ts.Node): void => {
    if (ts.isIdentifier(cur)) {
      const parent = cur.parent;
      if (parent && ts.isPropertyAssignment(parent) && parent.name === cur) return;
      if (parent && ts.isPropertyAccessExpression(parent) && parent.name === cur) return;
      const targetsForIdent = importedTargets.get(cur.text);
      if (targetsForIdent) {
        for (const t of targetsForIdent) found.add(t);
      }
      return;
    }
    ts.forEachChild(cur, visit);
  };
  visit(node);
  return found;
}

function extractCompanionTargetBindings(
  compTsRel: string,
  compTsContent: string,
  targets: UnitTarget[],
  sourceFileCache?: Map<string, ts.SourceFile>,
): Map<string, Set<UnitTarget>> | null {
  let compSf: ts.SourceFile;
  try {
    compSf = getOrParseSourceFile(compTsRel, compTsContent, sourceFileCache);
  } catch {
    return null;
  }

  const symbolTargets = new Map<string, Set<UnitTarget>>();
  const bind = (ident: string, target: UnitTarget): void => {
    let set = symbolTargets.get(ident);
    if (!set) {
      set = new Set<UnitTarget>();
      symbolTargets.set(ident, set);
    }
    set.add(target);
  };

  for (const stmt of compSf.statements) {
    if (!ts.isImportDeclaration(stmt) || !stmt.importClause || !ts.isStringLiteral(stmt.moduleSpecifier)) {
      continue;
    }
    const spec = stmt.moduleSpecifier.text;
    const clause = stmt.importClause;

    for (const target of targets) {
      if (target.ownFiles.has(compTsRel)) continue;
      const kind = matchSpecifierAgainstTarget(compTsRel, spec, target);
      if (!kind) continue;

      if (clause.name) {
        const defName = clause.name.text;
        if (kind === 'direct' || target.symbols.has(defName)) {
          bind(defName, target);
        }
      }
      if (clause.namedBindings) {
        if (ts.isNamespaceImport(clause.namedBindings) && kind === 'direct') {
          bind(clause.namedBindings.name.text, target);
        } else if (ts.isNamedImports(clause.namedBindings)) {
          for (const el of clause.namedBindings.elements) {
            const exportedName = (el.propertyName ?? el.name).text;
            const localName = el.name.text;
            if (kind === 'direct' || target.symbols.has(exportedName)) {
              // Bind localName only so aliased imports (`import { A as B }`) do not leak `A`
              bind(localName, target);
            }
          }
        }
      }
    }
  }

  // Forward Angular component class properties & getters that expose imported symbols to the HTML template
  // e.g. `readonly cfg = FORM_CONFIG;`, `readonly cfg = signal(FORM_CONFIG);`, `get cfg() { return FORM_CONFIG; }`
  if (symbolTargets.size > 0) {
    const importedSnapshot = new Map(symbolTargets);
    for (const stmt of compSf.statements) {
      if (!ts.isClassDeclaration(stmt)) continue;
      for (const member of stmt.members) {
        if (ts.isPropertyDeclaration(member) && ts.isIdentifier(member.name) && member.initializer) {
          const forwarded = collectReferencedTargets(member.initializer, importedSnapshot);
          for (const t of forwarded) {
            bind(member.name.text, t);
          }
        } else if (ts.isGetAccessorDeclaration(member) && ts.isIdentifier(member.name) && member.body) {
          const forwarded = collectReferencedTargets(member.body, importedSnapshot);
          for (const t of forwarded) {
            bind(member.name.text, t);
          }
        }
      }
    }
  }

  return symbolTargets;
}

function verifyHtmlCandidateFile(
  relPath: string,
  content: string,
  inPr: boolean,
  allWatchedSymbols: Set<string>,
  symbolToTargets: Map<string, UnitTarget[]>,
  companionSymbolTargets?: Map<string, Set<UnitTarget>> | null,
): void {
  // If a companion `.ts` component exists and was parsed, only attribute HTML symbol usage to the
  // exact UnitTarget(s) that the companion `.ts` actually imported from! This prevents sibling files
  // with identical exported names (e.g. `form-config.ts` across different modules) from polluting each other.
  if (companionSymbolTargets && companionSymbolTargets.size === 0) {
    return;
  }

  const stripped = stripMultiLineHtmlComments(content);
  const rawLines = content.split('\n');
  const strippedLines = stripped.split('\n');

  for (let idx = 0; idx < strippedLines.length; idx++) {
    const lineText = strippedLines[idx];
    if (!lineText.trim()) continue;

    // Only consider Angular template interpolation / binding expressions (`{{ ... }}`, `[attr]="..."`, `(ev)="..."`, `@if (...)`)
    const exprMatches = lineText.matchAll(/\{\{([^}]+)\}\}|\[[^\]]+\]="([^"]+)"|\([^)]+\)="([^"]+)"|\*ng\w+="([^"]+)"|@(?:if|for|switch)\s*\(([^)]+)\)/g);
    for (const em of exprMatches) {
      const expr = em[1] ?? em[2] ?? em[3] ?? em[4] ?? em[5] ?? '';
      if (!expr) continue;
      IDENTIFIER_RE.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = IDENTIFIER_RE.exec(expr)) !== null) {
        const ident = m[0];
        let owners: Iterable<UnitTarget> | undefined;
        if (companionSymbolTargets) {
          owners = companionSymbolTargets.get(ident);
          if (!owners) continue;
        } else {
          if (!allWatchedSymbols.has(ident)) continue;
          const fallbackOwners = symbolToTargets.get(ident);
          // Without a companion `.ts`, only attribute unambiguous symbols (avoid cross-polluting sibling files)
          if (!fallbackOwners || fallbackOwners.length !== 1) continue;
          owners = fallbackOwners;
        }
        const snippet = (rawLines[idx] ?? '').trim();
        for (const target of owners) {
          addCallerToTarget(target, relPath, idx + 1, ident, snippet, inPr, false);
        }
      }
    }
  }
}

async function discoverCandidateFilesViaGitGrep(
  resolvedRoot: string,
  searchTerms: string[],
  headRef?: string,
): Promise<{ ok: boolean; files: Set<string> }> {
  const files = new Set<string>();
  const batches: string[][] = [];
  for (let i = 0; i < searchTerms.length; i += SYMBOL_BATCH_SIZE) {
    batches.push(searchTerms.slice(i, i + SYMBOL_BATCH_SIZE));
  }

  let gitFailed = false;
  let cursor = 0;
  const workerCount = Math.min(GIT_GREP_CONCURRENCY, batches.length);
  const safeRef =
    headRef && !headRef.startsWith('-') && !headRef.includes('..') && !/\s/.test(headRef)
      ? headRef.trim()
      : undefined;

  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < batches.length && !gitFailed) {
        const batch = batches[cursor++];
        const args = [
          '-c',
          'core.quotepath=false',
          'grep',
          '-l',
          '-I',
          '-F',
          '--no-color',
        ];
        for (const term of batch) {
          args.push('-e', term);
        }
        if (safeRef) {
          args.push(safeRef);
        }
        args.push(
          '--',
          '*.ts',
          '*.tsx',
          '*.js',
          '*.jsx',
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

          for (const rawLine of stdout.split('\n')) {
            const trimmed = rawLine.trim();
            if (!trimmed) continue;
            // When grepping a git ref, output lines are prefixed with `<ref>:<path>`
            const relRaw =
              safeRef && trimmed.startsWith(`${safeRef}:`)
                ? trimmed.slice(safeRef.length + 1)
                : trimmed;
            const relPath = relRaw.replace(/\\/g, '/').replace(/^\.\//, '');
            if (!isExcludedPath(relPath)) {
              files.add(relPath);
            }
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

  return { ok: !gitFailed, files };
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
          (isCodeSourceFile(lower) || lower.endsWith('.html')) &&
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

async function discoverCandidateFilesFallback(
  resolvedRoot: string,
  searchTerms: Set<string>,
): Promise<Set<string>> {
  const files = await collectFilesFallback(resolvedRoot, FALLBACK_MAX_SCAN_FILES);
  const matched = new Set<string>();
  if (files.length === 0) return matched;

  let cursor = 0;
  const workerCount = Math.min(FALLBACK_READ_CONCURRENCY, files.length);

  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < files.length) {
        const fullPath = files[cursor++];
        const relPath = path.relative(resolvedRoot, fullPath).replace(/\\/g, '/');

        let content: string;
        try {
          content = await fs.readFile(fullPath, 'utf8');
        } catch {
          continue;
        }

        for (const term of searchTerms) {
          if (content.includes(term)) {
            matched.add(relPath);
            break;
          }
        }
      }
    }),
  );

  return matched;
}

async function readExternalFileContent(
  resolvedRoot: string,
  relPath: string,
  headRef?: string,
): Promise<string | null> {
  if (headRef) {
    try {
      const { stdout } = await execFile('git', ['show', `${headRef}:${relPath}`], {
        cwd: resolvedRoot,
        maxBuffer: GIT_GREP_MAX_BUFFER,
        timeout: 5000,
      });
      return stdout;
    } catch {
      // fall through to disk
    }
  }
  try {
    return await fs.readFile(path.join(resolvedRoot, relPath), 'utf8');
  } catch {
    return null;
  }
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
  headRef?: string,
): Promise<Map<string, BlastRadiusCaller[]>> {
  const result = new Map<string, BlastRadiusCaller[]>();
  const resolvedRoot = path.resolve(repoPath);

  const allPrFiles = new Set<string>();
  const prContentByPath = new Map<string, string>();
  for (const unit of units) {
    for (const f of unit.files) {
      const norm = f.path.replace(/\\/g, '/').replace(/^\.\//, '');
      allPrFiles.add(norm);
      if (f.status !== 'deleted' && f.newContent !== undefined) {
        prContentByPath.set(norm, f.newContent);
      }
      if (f.oldPath) {
        allPrFiles.add(f.oldPath.replace(/\\/g, '/').replace(/^\.\//, ''));
      }
    }
  }

  const targets: UnitTarget[] = [];
  const allWatchedSymbols = new Set<string>();
  const allSearchTerms = new Set<string>();
  const symbolToTargets = new Map<string, UnitTarget[]>();

  for (const unit of units) {
    // Scan critical, high, medium, PLUS `low`-risk units that modify exported symbols or delete/rename files,
    // AND pure-rename/deleted `.ts` units so breaking signature or path changes are NEVER silently skipped!
    const hasRelevantLowOrRenameTs = unit.files.some((f) => {
      const norm = f.path.replace(/\\/g, '/');
      if (TEST_CODE_FILE_RE.test(norm)) return false;
      if (f.status === 'deleted' || f.status === 'renamed') return isCodeSourceFile(norm);
      return unit.riskTier === 'low' && isCodeSourceFile(norm);
    });

    const shouldScan =
      unit.riskTier === 'critical' ||
      unit.riskTier === 'high' ||
      unit.riskTier === 'medium' ||
      hasRelevantLowOrRenameTs;

    if (!shouldScan) {
      result.set(unit.id, []);
      unit.blastRadius = [];
      continue;
    }

    const ownFiles = new Set<string>();
    const symbolSet = new Set<string>();

    for (const f of unit.files) {
      const norm = f.path.replace(/\\/g, '/').replace(/^\.\//, '');
      ownFiles.add(norm);
      const stem = path.posix.basename(norm).replace(CODE_FILE_EXT_RE, '');

      if (f.oldPath) {
        const oldNorm = f.oldPath.replace(/\\/g, '/').replace(/^\.\//, '');
        ownFiles.add(oldNorm);
        const oldStem = path.posix.basename(oldNorm).replace(CODE_FILE_EXT_RE, '');
        if (oldStem.length >= 3) {
          allSearchTerms.add(oldStem);
        }
      }

      if (isCodeSourceFile(norm) && !TEST_CODE_FILE_RE.test(norm)) {
        if (f.status === 'deleted' && stem.length >= 3) {
          allSearchTerms.add(stem);
        }
        let contentForSymbols = f.newContent;
        // For pure-rename `R100` where diff-parser omitted newContent, read disk/oldPath to get exported symbols
        if (!contentForSymbols && f.status === 'renamed') {
          contentForSymbols =
            (await readExternalFileContent(resolvedRoot, norm, headRef)) ??
            (f.oldPath ? await readExternalFileContent(resolvedRoot, f.oldPath, headRef) : null) ??
            undefined;
        }
        if (contentForSymbols) {
          for (const sym of extractExportedSymbols(norm, contentForSymbols, sourceFileCache)) {
            symbolSet.add(sym);
            allWatchedSymbols.add(sym);
            allSearchTerms.add(sym);
          }
        }
        // Also extract symbols from deleted diff lines & multi-line `export { ... }` blocks (S1-C4-22, DESK-H03!)
        if (f.hunks && f.hunks.length > 0) {
          for (const sym of extractDeletedExportedSymbols(
            f.hunks,
            contentForSymbols,
            norm,
            sourceFileCache,
          )) {
            symbolSet.add(sym);
            allWatchedSymbols.add(sym);
            allSearchTerms.add(sym);
          }
        }
      }
    }

    if (symbolSet.size === 0 && !unit.files.some((f) => f.status === 'deleted' || f.status === 'renamed')) {
      result.set(unit.id, []);
      unit.blastRadius = [];
      continue;
    }

    const target: UnitTarget = {
      unit,
      ownFiles,
      symbols: symbolSet,
      callerByFile: new Map<string, { caller: BlastRadiusCaller; isImportOnly: boolean }>(),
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

  if (targets.length === 0 || allSearchTerms.size === 0) {
    return result;
  }

  // Phase 1: Scan all in-PR files directly from in-memory `f.newContent` (accurate even when disk is on `main`!)
  for (const [relPath, content] of prContentByPath.entries()) {
    if (isExcludedPath(relPath)) continue;
    if (isCodeSourceFile(relPath)) {
      verifyTsCandidateFile(relPath, content, true, targets, sourceFileCache);
    } else if (relPath.endsWith('.html')) {
      const compTsRel = relPath.replace(/\.html$/i, '.ts');
      const compTsContent =
        prContentByPath.get(compTsRel) ??
        (await readExternalFileContent(resolvedRoot, compTsRel, headRef));
      const companionBindings = compTsContent
        ? extractCompanionTargetBindings(compTsRel, compTsContent, targets, sourceFileCache)
        : null;
      verifyHtmlCandidateFile(relPath, content, true, allWatchedSymbols, symbolToTargets, companionBindings);
    }
  }

  // Phase 2: Discover external candidate files via fast `git grep -l` (or FS fallback)
  const searchTermsList = Array.from(allSearchTerms);
  const gitRes = await discoverCandidateFilesViaGitGrep(resolvedRoot, searchTermsList, headRef);
  let candidateFiles: Set<string>;
  if (gitRes.ok) {
    candidateFiles = gitRes.files;
  } else {
    candidateFiles = await discoverCandidateFilesFallback(resolvedRoot, allSearchTerms);
  }

  // Filter to external non-PR files (PR files were already verified from in-memory `f.newContent`)
  const externalCandidates = Array.from(candidateFiles)
    .filter((relPath) => !allPrFiles.has(relPath) && !isExcludedPath(relPath))
    .sort();

  // Phase 3: Whole-file AST/comment-stripped verification on each external candidate file
  if (externalCandidates.length > 0) {
    const verifiedHtmlFiles = new Set<string>();
    let cursor = 0;
    const workerCount = Math.min(FALLBACK_READ_CONCURRENCY, externalCandidates.length);
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (cursor < externalCandidates.length) {
          const relPath = externalCandidates[cursor++];
          const content = await readExternalFileContent(resolvedRoot, relPath, headRef);
          if (content === null) continue;

          if (isCodeSourceFile(relPath)) {
            const matched = verifyTsCandidateFile(relPath, content, false, targets, sourceFileCache);
            // If an external Angular component `.ts` matched a target, also inspect its sibling `.html`
            // even if the template only references forwarded class properties/getters (not the raw symbol name).
            if (matched && relPath.endsWith('.ts')) {
              const siblingHtmlRel = relPath.replace(/\.ts$/i, '.html');
              if (
                !allPrFiles.has(siblingHtmlRel) &&
                !verifiedHtmlFiles.has(siblingHtmlRel) &&
                !isExcludedPath(siblingHtmlRel)
              ) {
                verifiedHtmlFiles.add(siblingHtmlRel);
                const htmlContent = await readExternalFileContent(resolvedRoot, siblingHtmlRel, headRef);
                if (htmlContent !== null) {
                  const companionBindings = extractCompanionTargetBindings(
                    relPath,
                    content,
                    targets,
                    sourceFileCache,
                  );
                  verifyHtmlCandidateFile(
                    siblingHtmlRel,
                    htmlContent,
                    false,
                    allWatchedSymbols,
                    symbolToTargets,
                    companionBindings,
                  );
                }
              }
            }
          } else if (relPath.endsWith('.html')) {
            if (verifiedHtmlFiles.has(relPath)) continue;
            verifiedHtmlFiles.add(relPath);
            // Load companion .ts file if present so HTML matches bind ONLY to the exact UnitTarget(s)
            // imported by the component's `.ts` file (prevents sibling basename/symbol cross-pollution).
            const compTsRel = relPath.replace(/\.html$/i, '.ts');
            const compTsContent =
              prContentByPath.get(compTsRel) ??
              (await readExternalFileContent(resolvedRoot, compTsRel, headRef));
            const companionBindings = compTsContent
              ? extractCompanionTargetBindings(compTsRel, compTsContent, targets, sourceFileCache)
              : null;
            verifyHtmlCandidateFile(
              relPath,
              content,
              false,
              allWatchedSymbols,
              symbolToTargets,
              companionBindings,
            );
          }
        }
      }),
    );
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
