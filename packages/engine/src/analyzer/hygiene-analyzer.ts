import crypto from 'node:crypto';
import { isTestOrGenerated } from './code-copies.js';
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
  'temp',
  '.cache',
  'docs',
  'work-items',
  'evidence',
  'archive',
  'archived',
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
const CODE_FILE_EXT_RE = /\.(?:[cm]?[jt]sx?)$/i;
const TEST_CODE_FILE_RE = /\.(?:spec|test)\.(?:[cm]?[jt]sx?)$/i;

function isCodeSourceFile(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  return CODE_FILE_EXT_RE.test(lower) && !lower.endsWith('.d.ts');
}

const EXEMPT_ANGULAR_DECORATORS = new Set([
  'Component',
  'Directive',
  'Pipe',
  'NgModule',
  'Controller',
  'Module',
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
    /^index\.[cm]?[jt]sx?$/.test(base) ||
    /^main\.[cm]?[jt]sx?$/.test(base) ||
    base === 'polyfills.ts' ||
    base === 'test.ts' ||
    base === 'environment.ts' ||
    /^environment\..+\.ts$/.test(base)
  ) {
    return true;
  }
  if (
    // Storybook and test runners read exports without importing them by name.
    isTestOrGenerated(normPath) ||
    lower.endsWith('.routes.ts') ||
    lower.endsWith('.routing.ts') ||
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

function stripCommentsAndStringsFromText(content: string, isHtml: boolean): string {
  if (isHtml) {
    return content.replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\r\n]/g, ' '));
  }
  let out = '';
  let i = 0;
  const len = content.length;
  let quote: '"' | "'" | '`' | null = null;
  let inLineComment = false;
  let inBlockComment = false;
  // Track nested `${ ... }` brace depths inside template literals so interpolated identifiers remain visible as code!
  const templateBraceStack: number[] = [];

  while (i < len) {
    const ch = content[i];
    const next = content[i + 1];

    if (inLineComment) {
      if (ch === '\n' || ch === '\r') {
        inLineComment = false;
        out += ch;
      }
      i++;
      continue;
    }

    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        out += ' ';
        i += 2;
      } else {
        if (ch === '\n' || ch === '\r') out += ch;
        i++;
      }
      continue;
    }

    if (quote) {
      if (ch === '\\' && i + 1 < len) {
        if (content[i + 1] === '\n') out += '\n';
        i += 2;
        continue;
      }
      if (quote === '`' && ch === '$' && next === '{') {
        quote = null;
        templateBraceStack.push(0);
        out += ' ';
        i += 2;
        continue;
      }
      if (ch === quote) {
        quote = null;
        out += ' ';
      } else if (ch === '\n' || ch === '\r') {
        out += ch;
      }
      i++;
      continue;
    }

    if (ch === '/' && next === '/') {
      inLineComment = true;
      i += 2;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      out += ' ';
      i++;
      continue;
    }

    if (templateBraceStack.length > 0) {
      if (ch === '{') {
        templateBraceStack[templateBraceStack.length - 1]++;
      } else if (ch === '}') {
        const top = templateBraceStack[templateBraceStack.length - 1];
        if (top === 0) {
          templateBraceStack.pop();
          quote = '`';
          out += ' ';
          i++;
          continue;
        } else {
          templateBraceStack[templateBraceStack.length - 1] = top - 1;
        }
      }
    }

    out += ch;
    i++;
  }

  return out;
}

function countIdentifierOccurrencesInSource(
  content: string,
  symbol: string,
  minCount = 2,
): number {
  const codeOnly = stripCommentsAndStringsFromText(content, false);
  let count = 0;
  IDENTIFIER_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = IDENTIFIER_RE.exec(codeOnly)) !== null) {
    if (m[0] === symbol) {
      count++;
      if (count >= minCount) return count;
    }
  }
  return count;
}

const TYPE_MODEL_FILE_RE =
  /(?:^|\/)(?:models?|types?|interfaces?|dtos?|contracts?|schemas?)\/|(?:^|\/|\.)(?:models?|types?|interfaces?|dtos?|contracts?|schemas?)\.[cm]?[jt]sx?$/i;

/**
 * Collects type names referenced anywhere in the public API surface of exported declarations
 * within the same file (function/method parameters & return types, non-private class fields,
 * heritage clauses, exported interfaces/type aliases, and generic type arguments on public fields).
 * Exporting a helper type referenced by a public signature is standard TypeScript (and required
 * under declaration emit / TS4023) — never flag it as an unused export.
 */
function collectExportedSignatureTypeRefs(sf: ts.SourceFile): Set<string> {
  const refs = new Set<string>();
  const reExportedLocals = new Set<string>();
  for (const stmt of sf.statements) {
    if (
      ts.isExportDeclaration(stmt) &&
      !stmt.moduleSpecifier &&
      stmt.exportClause &&
      ts.isNamedExports(stmt.exportClause)
    ) {
      for (const el of stmt.exportClause.elements) {
        reExportedLocals.add((el.propertyName ?? el.name).text);
      }
    }
  }

  const collectTypeRefs = (node: ts.Node | undefined, selfName?: string): void => {
    if (!node) return;
    if (ts.isTypeReferenceNode(node)) {
      const tn = node.typeName;
      const rootName = ts.isIdentifier(tn)
        ? tn.text
        : ts.isQualifiedName(tn) && ts.isIdentifier(tn.left)
          ? tn.left.text
          : null;
      if (rootName && rootName !== selfName) {
        refs.add(rootName);
      }
    } else if (ts.isExpressionWithTypeArguments(node)) {
      if (ts.isIdentifier(node.expression) && node.expression.text !== selfName) {
        refs.add(node.expression.text);
      }
    }
    ts.forEachChild(node, (child) => collectTypeRefs(child, selfName));
  };

  const collectGenericCallTypeArgs = (expr: ts.Expression | undefined): void => {
    if (!expr) return;
    if (ts.isCallExpression(expr) || ts.isNewExpression(expr)) {
      if (expr.typeArguments) {
        for (const ta of expr.typeArguments) collectTypeRefs(ta);
      }
    }
  };

  const isStmtExported = (stmt: ts.Statement, name?: string): boolean =>
    hasModifier(stmt, ts.SyntaxKind.ExportKeyword) || Boolean(name && reExportedLocals.has(name));

  for (const stmt of sf.statements) {
    if (ts.isInterfaceDeclaration(stmt) && isStmtExported(stmt, stmt.name.text)) {
      collectTypeRefs(stmt, stmt.name.text);
    } else if (ts.isTypeAliasDeclaration(stmt) && isStmtExported(stmt, stmt.name.text)) {
      collectTypeRefs(stmt.type, stmt.name.text);
      if (stmt.typeParameters) {
        for (const tp of stmt.typeParameters) collectTypeRefs(tp, stmt.name.text);
      }
    } else if (ts.isFunctionDeclaration(stmt) && isStmtExported(stmt, stmt.name?.text)) {
      for (const p of stmt.parameters) collectTypeRefs(p.type);
      collectTypeRefs(stmt.type);
      if (stmt.typeParameters) {
        for (const tp of stmt.typeParameters) collectTypeRefs(tp);
      }
    } else if (ts.isClassDeclaration(stmt) && isStmtExported(stmt, stmt.name?.text)) {
      if (stmt.heritageClauses) {
        for (const hc of stmt.heritageClauses) collectTypeRefs(hc);
      }
      if (stmt.typeParameters) {
        for (const tp of stmt.typeParameters) collectTypeRefs(tp);
      }
      for (const member of stmt.members) {
        if (hasModifier(member, ts.SyntaxKind.PrivateKeyword)) continue;
        if ('name' in member && member.name && ts.isPrivateIdentifier(member.name)) continue;
        if (ts.isPropertyDeclaration(member)) {
          collectTypeRefs(member.type);
          collectGenericCallTypeArgs(member.initializer);
        } else if (
          ts.isMethodDeclaration(member) ||
          ts.isGetAccessorDeclaration(member) ||
          ts.isSetAccessorDeclaration(member) ||
          ts.isConstructorDeclaration(member)
        ) {
          for (const p of member.parameters) collectTypeRefs(p.type);
          if ('type' in member) collectTypeRefs(member.type);
        }
      }
    } else if (ts.isVariableStatement(stmt)) {
      const exportedStmt = hasModifier(stmt, ts.SyntaxKind.ExportKeyword);
      for (const decl of stmt.declarationList.declarations) {
        const name = ts.isIdentifier(decl.name) ? decl.name.text : undefined;
        if (!exportedStmt && !(name && reExportedLocals.has(name))) continue;
        collectTypeRefs(decl.type);
        collectGenericCallTypeArgs(decl.initializer);
        if (
          decl.initializer &&
          (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer))
        ) {
          for (const p of decl.initializer.parameters) collectTypeRefs(p.type);
          collectTypeRefs(decl.initializer.type);
        }
      }
    }
  }

  return refs;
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
  const exportedSigTypeRefs = collectExportedSignatureTypeRefs(sf);
  const isModelTypeFile = TYPE_MODEL_FILE_RE.test(normPath);

  // Index top-level local declarations so `export { localFn }` resolves accurate kind & exemptions
  const localDeclKind = new Map<
    string,
    { kind: ExportCandidate['kind']; exempt: boolean }
  >();
  for (const stmt of sf.statements) {
    if (ts.isClassDeclaration(stmt) && stmt.name) {
      const name = stmt.name.text;
      const decorators = getDecoratorExpressions(stmt);
      const exempt =
        decorators.some((d) => EXEMPT_ANGULAR_DECORATORS.has(d.name)) ||
        isProvidedInRootService(stmt) ||
        hasExemptSuffix(name, EXEMPT_SYMBOL_SUFFIXES);
      localDeclKind.set(name, { kind: 'class', exempt });
    } else if (ts.isFunctionDeclaration(stmt) && stmt.name) {
      localDeclKind.set(stmt.name.text, {
        kind: 'function',
        exempt: hasExemptSuffix(stmt.name.text, EXEMPT_CONST_SUFFIXES),
      });
    } else if (ts.isEnumDeclaration(stmt)) {
      localDeclKind.set(stmt.name.text, { kind: 'enum', exempt: false });
    } else if (ts.isInterfaceDeclaration(stmt)) {
      localDeclKind.set(stmt.name.text, { kind: 'interface', exempt: false });
    } else if (ts.isTypeAliasDeclaration(stmt)) {
      localDeclKind.set(stmt.name.text, { kind: 'type', exempt: false });
    } else if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name)) continue;
        const name = decl.name.text;
        const lower = name.toLowerCase();
        const exempt =
          lower === 'routes' ||
          lower === 'appconfig' ||
          hasExemptSuffix(name, EXEMPT_CONST_SUFFIXES);
        localDeclKind.set(name, { kind: 'const', exempt });
      }
    }
  }

  const pushCandidate = (
    name: string,
    kind: ExportCandidate['kind'],
    node: ts.Node,
    minOccurrencesForInternal = 2,
  ): void => {
    if (name.length < 3 || seenNames.has(name)) return;
    seenNames.add(name);
    const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
    const snippet = (lines[line - 1] ?? '').trim().slice(0, 180);
    // If identifier appears >= minOccurrencesForInternal times in its own file (declaration + real usage)
    const usedInternally =
      countIdentifierOccurrencesInSource(file.newContent!, name, minOccurrencesForInternal) >=
      minOccurrencesForInternal;
    // Public TypeScript model/signature types that ARE actively used by exported declarations in the same
    // file (or live in a dedicated `*.model.ts`/`*.types.ts`/`*.dto.ts` file and are used there) are part
    // of the module's public type contract — only flag truly dead (internally unused) types!
    if (
      (kind === 'interface' || kind === 'type') &&
      (isModelTypeFile || (usedInternally && exportedSigTypeRefs.has(name)))
    ) {
      return;
    }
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
    // Handle separate `export { foo, bar as baz }` statements (without `from '...'`)
    if (
      ts.isExportDeclaration(stmt) &&
      !stmt.moduleSpecifier &&
      stmt.exportClause &&
      ts.isNamedExports(stmt.exportClause)
    ) {
      for (const el of stmt.exportClause.elements) {
        const exportedName = el.name.text;
        const localName = (el.propertyName ?? el.name).text;
        if (exportedName === 'default') continue;
        const info = localDeclKind.get(localName);
        if (info?.exempt) continue;
        const lower = exportedName.toLowerCase();
        if (lower === 'routes' || lower === 'appconfig') continue;
        if (hasExemptSuffix(exportedName, EXEMPT_SYMBOL_SUFFIXES)) continue;
        if (hasExemptSuffix(exportedName, EXEMPT_CONST_SUFFIXES)) continue;
        pushCandidate(exportedName, info?.kind ?? 'const', el, 3);
      }
      continue;
    }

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

function parseExportListNames(inner: string): string[] {
  const out: string[] = [];
  const cleaned = inner.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/[^\n]*/g, ' ');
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

function extractDeletedExportNames(
  file: ParsedFileDiff,
  sourceFileCache?: Map<string, ts.SourceFile>,
): Set<string> {
  const names = new Set<string>();
  const declRe =
    /\bexport\s+(?:default\s+)?(?:abstract\s+)?(?:declare\s+)?(?:async\s+)?(?:class|function|interface|type|enum|const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]{2,})\b/g;
  const listRe = /\bexport\s+(?:type\s+)?\{([\s\S]*?)\}/g;

  const newExportBlockRanges: Array<{ start: number; end: number }> = [];
  if (file.newContent) {
    try {
      const sf = getOrParseSourceFile(normalizePath(file.path), file.newContent, sourceFileCache);
      for (const stmt of sf.statements) {
        if (ts.isExportDeclaration(stmt) && stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
          const start = sf.getLineAndCharacterOfPosition(stmt.getStart(sf)).line + 1;
          const end = sf.getLineAndCharacterOfPosition(stmt.getEnd()).line + 1;
          newExportBlockRanges.push({ start, end });
        }
      }
    } catch {
      // ignore
    }
  }

  for (const h of file.hunks) {
    const oldLines: string[] = [];
    const newLines: string[] = [];
    let lastNewLine = h.newStart;

    for (const l of h.lines) {
      if (l.newLineNumber !== null) lastNewLine = l.newLineNumber;
      if (l.type === 'del') {
        oldLines.push(l.content);
        const trimmed = l.content.trim();
        if (!trimmed || isCommentLine(trimmed)) continue;
        declRe.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = declRe.exec(trimmed)) !== null) {
          names.add(m[1]);
        }
        const insideNewExportBlock = newExportBlockRanges.some(
          (r) => lastNewLine >= r.start && lastNewLine <= r.end,
        );
        if (insideNewExportBlock) {
          for (const n of parseExportListNames(trimmed.replace(/^[{}]+|[{}]+;?$/g, ''))) {
            names.add(n);
          }
        }
      } else if (l.type === 'add') {
        newLines.push(l.content);
      } else {
        oldLines.push(l.content);
        newLines.push(l.content);
      }
    }

    const oldText = oldLines.join('\n').replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/[^\n]*/g, ' ');
    const newText = newLines.join('\n').replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/[^\n]*/g, ' ');
    const oldBlockExports = new Set<string>();
    const newBlockExports = new Set<string>();

    listRe.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = listRe.exec(oldText)) !== null) {
      for (const n of parseExportListNames(m[1])) oldBlockExports.add(n);
    }
    listRe.lastIndex = 0;
    while ((m = listRe.exec(newText)) !== null) {
      for (const n of parseExportListNames(m[1])) newBlockExports.add(n);
    }
    for (const n of oldBlockExports) {
      if (!newBlockExports.has(n)) names.add(n);
    }
  }
  return names;
}

function collectBarrelReExportedPaths(
  files: ParsedFileDiff[],
  sourceFileCache?: Map<string, ts.SourceFile>,
): Set<string> {
  const reExported = new Set<string>();
  for (const f of files) {
    if (f.status === 'deleted' || f.isBinary || !f.newContent) continue;
    const norm = normalizePath(f.path);
    if (!isCodeSourceFile(norm)) continue;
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
        const cleaned = spec.replace(CODE_FILE_EXT_RE, '');
        const resolved = path.posix.normalize(path.posix.join(dir, cleaned));
        for (const ext of ['.ts', '.tsx', '.js', '.jsx']) {
          reExported.add(`${resolved}${ext}`);
          reExported.add(`${resolved}/index${ext}`);
        }
      }
    }
  }
  return reExported;
}

async function isReExportedByDiskBarrel(
  resolvedRoot: string,
  normPath: string,
  barrelCache: Map<string, string | null>,
  headRef?: string,
): Promise<boolean> {
  // Walk up from the file's directory through parent directories (up to 4 levels)
  // so parent barrels like `kit/index.ts` (`export * from './sub/kit-helper'`) and
  // `shared/index.ts` (`export * from './utils/parent-barreled.util'`) are recognized!
  const fileNoExt = normPath.replace(CODE_FILE_EXT_RE, '');
  let curDir = path.posix.dirname(normPath);

  for (let depth = 0; depth < 5; depth++) {
    const relFromDir =
      curDir === '.' ? fileNoExt : path.posix.relative(curDir, fileNoExt);
    if (!relFromDir || relFromDir.startsWith('..')) break;

    const escapedRel = relFromDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const starRe = new RegExp(
      `export\\s*\\*\\s*(?:as\\s+[A-Za-z_$][\\w$]*\\s*)?from\\s*['"]\\.\\/${escapedRel}(?:\\.[cm]?[jt]sx?)?['"]`,
    );

    for (const barrelName of ['index.ts', 'index.tsx', 'index.js', 'index.jsx', 'public-api.ts']) {
      const barrelRel = curDir === '.' ? barrelName : `${curDir}/${barrelName}`;
      if (barrelRel === normPath) continue;

      let barrelContent = barrelCache.get(barrelRel);
      if (barrelContent === undefined) {
        barrelContent = await readExternalRepoFile(resolvedRoot, barrelRel, headRef);
        barrelCache.set(barrelRel, barrelContent);
      }
      if (barrelContent && starRe.test(barrelContent)) {
        return true;
      }
    }

    if (curDir === '.' || curDir === '' || curDir === 'src') break;
    const parentDir = path.posix.dirname(curDir);
    if (parentDir === curDir) break;
    curDir = parentDir;
  }

  return false;
}

async function readExternalRepoFile(
  resolvedRoot: string,
  relPath: string,
  headRef?: string,
): Promise<string | null> {
  if (headRef) {
    try {
      const { stdout } = await execFile('git', ['show', `${headRef}:${relPath}`], {
        cwd: resolvedRoot,
        maxBuffer: UNUSED_GIT_GREP_MAX_BUFFER,
        timeout: 5000,
      });
      return stdout;
    } catch {
      // fall back to disk
    }
  }
  try {
    return await fs.readFile(path.resolve(resolvedRoot, relPath), 'utf8');
  } catch {
    return null;
  }
}

function recordExternalSymbolHits(
  relPath: string,
  rawLine: string,
  watchedSymbols: Set<string>,
  symbolToDefiningFiles: Map<string, Set<string>>,
  usedSymbols: Set<string>,
  alreadyStripped = false,
): void {
  const trimmed = rawLine.trim();
  if (!trimmed || (!alreadyStripped && isCommentLine(trimmed))) return;

  const isHtml = relPath.toLowerCase().endsWith('.html');
  const codeOnly = alreadyStripped ? trimmed : stripCommentsAndStringsFromText(trimmed, isHtml);
  if (!codeOnly.trim()) return;

  IDENTIFIER_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = IDENTIFIER_RE.exec(codeOnly)) !== null) {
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
  prFilesToSkip: Set<string>,
  usedSymbols: Set<string>,
  headRef?: string,
): Promise<boolean> {
  const batches: string[][] = [];
  for (let i = 0; i < symbols.length; i += UNUSED_SYMBOL_BATCH_SIZE) {
    batches.push(symbols.slice(i, i + UNUSED_SYMBOL_BATCH_SIZE));
  }

  let gitFailed = false;
  let cursor = 0;
  const workerCount = Math.min(UNUSED_GIT_GREP_CONCURRENCY, batches.length);
  const safeRef =
    headRef && !headRef.startsWith('-') && !headRef.includes('..') && !/\s/.test(headRef)
      ? headRef.trim()
      : undefined;

  // Phase A: Use `git grep -l` to collect candidate external files (fast, avoids single-line comment blindness!)
  const candidateFiles = new Set<string>();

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
          '-l',
          '-I',
          '-F',
          '--no-color',
        ];
        for (const sym of activeBatch) {
          args.push('-e', sym);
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
            maxBuffer: UNUSED_GIT_GREP_MAX_BUFFER,
            timeout: UNUSED_GIT_GREP_TIMEOUT_MS,
          });
          if (!stdout) continue;

          for (const rawLine of stdout.split('\n')) {
            const trimmed = rawLine.trim();
            if (!trimmed) continue;
            const relRaw =
              safeRef && trimmed.startsWith(`${safeRef}:`)
                ? trimmed.slice(safeRef.length + 1)
                : trimmed;
            const relPath = normalizePath(relRaw);
            if (isExcludedRepoPath(relPath) || prFilesToSkip.has(relPath)) continue;
            candidateFiles.add(relPath);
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

  if (gitFailed) return false;

  // Phase B: Read each candidate file IN FULL and strip multi-line comments (`/* */`, `<!-- -->`) & strings/templates!
  const fileList = Array.from(candidateFiles);
  if (fileList.length > 0) {
    let fCursor = 0;
    const readWorkers = Math.min(FALLBACK_READ_CONCURRENCY, fileList.length);
    await Promise.all(
      Array.from({ length: readWorkers }, async () => {
        while (fCursor < fileList.length) {
          const relPath = fileList[fCursor++];
          const content = await readExternalRepoFile(resolvedRoot, relPath, safeRef);
          if (content === null) continue;
          const strippedContent = stripCommentsAndStringsFromText(
            content,
            relPath.toLowerCase().endsWith('.html'),
          );
          const lines = strippedContent.split('\n');
          for (let idx = 0; idx < lines.length; idx++) {
            recordExternalSymbolHits(
              relPath,
              lines[idx],
              watchedSymbols,
              symbolToDefiningFiles,
              usedSymbols,
              true,
            );
          }
        }
      }),
    );
  }

  return true;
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
  return { files: results, truncated };
}

async function runUnusedFsFallbackScan(
  resolvedRoot: string,
  watchedSymbols: Set<string>,
  symbolToDefiningFiles: Map<string, Set<string>>,
  prFilesToSkip: Set<string>,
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
        if (prFilesToSkip.has(relPath)) continue;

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

        const strippedContent = stripCommentsAndStringsFromText(
          content,
          relPath.toLowerCase().endsWith('.html'),
        );
        const lines = strippedContent.split('\n');
        for (let idx = 0; idx < lines.length; idx++) {
          recordExternalSymbolHits(
            relPath,
            lines[idx],
            watchedSymbols,
            symbolToDefiningFiles,
            usedSymbols,
            true,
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
  headRef?: string,
): Promise<Finding[]> {
  const prBarrelReExported = collectBarrelReExportedPaths(files, sourceFileCache);
  const diskBarrelCache = new Map<string, string | null>();
  const allCandidates: ExportCandidate[] = [];

  for (const file of files) {
    if (
      (file.status !== 'added' && file.status !== 'modified' && file.status !== 'renamed') ||
      file.isNoise ||
      file.isBinary
    ) {
      continue;
    }
    const normPath = normalizePath(file.path);
    if (!isCodeSourceFile(normPath) || isExemptUnusedExportFile(normPath)) continue;
    if (!matchesRuleGlobs(normPath, rule.globs ?? [], rule.excludeGlobs)) continue;
    if (!file.newContent) continue;
    if (prBarrelReExported.has(normPath)) continue;
    if (await isReExportedByDiskBarrel(resolvedRoot, normPath, diskBarrelCache, headRef)) continue;

    const fileCandidates = collectExportCandidates(file, normPath, sourceFileCache);
    if (file.status === 'added') {
      for (const cand of fileCandidates) {
        allCandidates.push(cand);
      }
    } else {
      // For modified / renamed files, ONLY inspect exports newly introduced on added diff lines
      // (and not already present in deleted diff lines) so existing touched exports aren't falsely flagged!
      const addedLines = getAddedLineSet(file);
      const deletedExportNames = extractDeletedExportNames(file, sourceFileCache);
      for (const cand of fileCandidates) {
        if (addedLines.has(cand.line) && !deletedExportNames.has(cand.name)) {
          allCandidates.push(cand);
        }
      }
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
  const prFilesToSkipOnDisk = new Set<string>();

  // Step 1: Fast in-memory check across ALL other PR files (TS/TSX/JS/JSX & HTML), stripping comments & strings first!
  for (const other of files) {
    const otherNorm = normalizePath(other.path);
    // Exclude ALL PR files (deleted, modified, added, renamed) from Step 2 disk grep since Step 1 scans
    // their authoritative PR `newContent` in memory (prevents stale `main` references when disk != headRef!).
    prFilesToSkipOnDisk.add(otherNorm);
    if (other.oldPath) {
      prFilesToSkipOnDisk.add(normalizePath(other.oldPath));
    }
    if (other.status === 'deleted') {
      continue;
    }
    if (other.isBinary || !other.newContent) continue;
    if (!isCodeSourceFile(otherNorm) && !otherNorm.endsWith('.html')) continue;

    const strippedOther = stripCommentsAndStringsFromText(
      other.newContent,
      otherNorm.toLowerCase().endsWith('.html'),
    );
    const lines = strippedOther.split('\n');
    for (let idx = 0; idx < lines.length; idx++) {
      recordExternalSymbolHits(
        otherNorm,
        lines[idx],
        watchedSymbols,
        symbolToDefiningFiles,
        usedSymbols,
        true,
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
      prFilesToSkipOnDisk,
      usedSymbols,
      headRef,
    );

    if (!gitOk) {
      const fsOk = await runUnusedFsFallbackScan(
        resolvedRoot,
        watchedSymbols,
        symbolToDefiningFiles,
        prFilesToSkipOnDisk,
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
    const fileLabel =
      cand.file.status === 'added'
        ? `trong file mới \`${cand.normPath}\``
        : `trong file \`${cand.normPath}\``;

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
      message: `Khai báo \`export ${cand.kind} ${cand.name}\` ${fileLabel} không có bất kỳ tham chiếu nào trong PR hay toàn bộ repository (thường sót lại sau các vòng chỉnh sửa AI).`,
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
  starReExports: Array<{ specifier: string; isTypeOnly: boolean }>;
  namedReExports: Array<{
    specifier: string;
    isTypeOnly: boolean;
    elements: Array<{ origName: string; exportedName: string; isTypeOnly: boolean }>;
  }>;
}

function collectExportKindMap(
  normPath: string,
  content: string,
  sourceFileCache?: Map<string, ts.SourceFile>,
): ExportKindMap {
  const sf = getOrParseSourceFile(normPath, content, sourceFileCache);
  const typeOnlyNames = new Set<string>();
  const valueNames = new Set<string>();
  const starReExports: ExportKindMap['starReExports'] = [];
  const namedReExports: ExportKindMap['namedReExports'] = [];

  // Track local non-exported declaration kinds so `export { LocalInterface }` is classified accurately
  const localTypes = new Set<string>();
  const localValues = new Set<string>();

  for (const stmt of sf.statements) {
    if (ts.isInterfaceDeclaration(stmt)) {
      localTypes.add(stmt.name.text);
      if (hasModifier(stmt, ts.SyntaxKind.ExportKeyword)) {
        typeOnlyNames.add(stmt.name.text);
      }
    } else if (ts.isTypeAliasDeclaration(stmt)) {
      localTypes.add(stmt.name.text);
      if (hasModifier(stmt, ts.SyntaxKind.ExportKeyword)) {
        typeOnlyNames.add(stmt.name.text);
      }
    } else if (
      (ts.isClassDeclaration(stmt) ||
        ts.isFunctionDeclaration(stmt) ||
        ts.isEnumDeclaration(stmt)) &&
      stmt.name
    ) {
      localValues.add(stmt.name.text);
      if (hasModifier(stmt, ts.SyntaxKind.ExportKeyword)) {
        valueNames.add(stmt.name.text);
      }
    } else if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name)) {
          localValues.add(decl.name.text);
          if (hasModifier(stmt, ts.SyntaxKind.ExportKeyword)) {
            valueNames.add(decl.name.text);
          }
        }
      }
    } else if (ts.isExportDeclaration(stmt)) {
      const modSpec =
        stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)
          ? stmt.moduleSpecifier.text
          : undefined;
      if (!stmt.exportClause && modSpec) {
        // `export * from './models'` (barrel star re-export)
        starReExports.push({ specifier: modSpec, isTypeOnly: stmt.isTypeOnly });
      } else if (stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
        if (modSpec) {
          // `export { OrderItem, Foo as Bar } from '../orders/models'`
          namedReExports.push({
            specifier: modSpec,
            isTypeOnly: stmt.isTypeOnly,
            elements: stmt.exportClause.elements.map((el) => ({
              origName: (el.propertyName ?? el.name).text,
              exportedName: el.name.text,
              isTypeOnly: el.isTypeOnly,
            })),
          });
        } else {
          // Local `export { A, B as C }`
          for (const el of stmt.exportClause.elements) {
            const localName = (el.propertyName ?? el.name).text;
            const exportedName = el.name.text;
            if (
              stmt.isTypeOnly ||
              el.isTypeOnly ||
              (localTypes.has(localName) && !localValues.has(localName))
            ) {
              typeOnlyNames.add(exportedName);
            } else {
              valueNames.add(exportedName);
            }
          }
        }
      }
    }
  }

  return { typeOnlyNames, valueNames, starReExports, namedReExports };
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
    if (!isCodeSourceFile(norm) || isExcludedRepoPath(norm)) return false;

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
    if (isCodeSourceFile(base)) {
      trials.push(base);
    } else {
      trials.push(
        `${base}.ts`,
        `${base}.tsx`,
        `${base}.js`,
        `${base}.jsx`,
        `${base}/index.ts`,
        `${base}/index.tsx`,
        `${base}/index.js`,
        `${base}/index.jsx`,
      );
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
    if (!isCodeSourceFile(norm) || isExcludedRepoPath(norm)) continue;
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

  // Filter out IMPLICIT TypeScript type-only imports (including through `export *` barrels and
  // named re-exports `export { SomeInterface } from './models'`), where 100% of imported names
  // resolve to pure `interface`/`type` declarations erased at compile time!
  const resolvedKindsCache = new Map<
    string,
    { typeOnlyNames: Set<string>; valueNames: Set<string> } | null
  >();

  const resolveExportKindsRecursive = async (
    targetPath: string,
    visiting: Set<string>,
    depth = 0,
  ): Promise<{ typeOnlyNames: Set<string>; valueNames: Set<string> } | null> => {
    if (resolvedKindsCache.has(targetPath)) {
      return resolvedKindsCache.get(targetPath)!;
    }
    if (visiting.has(targetPath) || depth > 5) {
      return null;
    }
    const content = await getFileContent(targetPath);
    if (content === null) {
      resolvedKindsCache.set(targetPath, null);
      return null;
    }

    visiting.add(targetPath);
    const rawMap = collectExportKindMap(targetPath, content, sourceFileCache);
    const typeOnlyNames = new Set<string>(rawMap.typeOnlyNames);
    const valueNames = new Set<string>(rawMap.valueNames);

    // Follow `export * from '...'` barrel chains
    for (const star of rawMap.starReExports) {
      const subTarget = await resolveImportTarget(
        targetPath,
        star.specifier,
        tsConfig,
        resolvedRoot,
        filesByPath,
        existsCache,
      );
      if (!subTarget) continue;
      const subKinds = await resolveExportKindsRecursive(subTarget, visiting, depth + 1);
      if (!subKinds) continue;
      if (star.isTypeOnly) {
        for (const n of subKinds.typeOnlyNames) typeOnlyNames.add(n);
        for (const n of subKinds.valueNames) typeOnlyNames.add(n);
      } else {
        for (const n of subKinds.typeOnlyNames) typeOnlyNames.add(n);
        for (const n of subKinds.valueNames) valueNames.add(n);
      }
    }

    // Follow named re-exports `export { OrderItem } from '../orders/models'`
    for (const re of rawMap.namedReExports) {
      if (re.isTypeOnly) {
        for (const el of re.elements) typeOnlyNames.add(el.exportedName);
        continue;
      }
      const subTarget = await resolveImportTarget(
        targetPath,
        re.specifier,
        tsConfig,
        resolvedRoot,
        filesByPath,
        existsCache,
      );
      const subKinds = subTarget
        ? await resolveExportKindsRecursive(subTarget, visiting, depth + 1)
        : null;
      for (const el of re.elements) {
        if (
          el.isTypeOnly ||
          (subKinds &&
            subKinds.typeOnlyNames.has(el.origName) &&
            !subKinds.valueNames.has(el.origName))
        ) {
          typeOnlyNames.add(el.exportedName);
        } else {
          valueNames.add(el.exportedName);
        }
      }
    }

    visiting.delete(targetPath);
    const resolved = { typeOnlyNames, valueNames };
    // Only cache when not truncated by an active recursion cycle
    if (visiting.size === 0) {
      resolvedKindsCache.set(targetPath, resolved);
    }
    return resolved;
  };

  for (const [srcPath, edges] of adjacency.entries()) {
    const runtimeEdges: ImportEdge[] = [];
    for (const edge of edges) {
      if (edge.namedBindings && edge.namedBindings.length > 0) {
        const targetKinds = await resolveExportKindsRecursive(edge.target, new Set<string>());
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
  rawIdentifiers: string[];
}

const COPY_PASTE_BOILERPLATE_IDENTIFIERS = new Set([
  'loading',
  'isLoading',
  'error',
  'err',
  'errorMessage',
  'message',
  'msg',
  'set',
  'get',
  'data',
  'res',
  'response',
  'result',
  'value',
  'val',
  'status',
  'state',
  'ok',
  'Error',
  'unknown',
  'any',
  'void',
  'string',
  'number',
  'boolean',
  'console',
  'log',
  'warn',
  'trim',
  'length',
  'push',
  'pop',
  'keys',
  'values',
  'entries',
  'Object',
  'Array',
  'String',
  'Number',
  'Boolean',
  'Math',
  'JSON',
  'Promise',
  'Date',
  'Map',
  'Set',
  'RegExp',
  'toString',
  'includes',
  'indexOf',
]);

function isPureSwitchLookupSlice(lines: NormalizedLine[], offset: number, len: number): boolean {
  let switchLookupLines = 0;
  for (let i = 0; i < len; i++) {
    const norm = lines[offset + i].norm;
    if (
      /^case\s+\$LIT\s*:/.test(norm) ||
      /^case\s+\$ID(?:\s*\.\s*\$ID)*\s*:/.test(norm) ||
      /^default\s*:/.test(norm) ||
      /^return\s+\$LIT\s*;?$/.test(norm) ||
      /^break\s*;?$/.test(norm) ||
      /^switch\s*\(/.test(norm)
    ) {
      switchLookupLines++;
    }
  }
  return switchLookupLines / len >= 0.6;
}

function hasSufficientCopyPasteIdentifierOverlap(
  blockA: ExtractedBlock,
  offsetA: number,
  blockB: ExtractedBlock,
  offsetB: number,
  len: number,
): boolean {
  const idsA = new Set<string>();
  const idsB = new Set<string>();
  for (let i = 0; i < len; i++) {
    for (const id of blockA.lines[offsetA + i].rawIdentifiers) idsA.add(id);
    for (const id of blockB.lines[offsetB + i].rawIdentifiers) idsB.add(id);
  }
  if (idsA.size === 0 || idsB.size === 0) return false;

  let sharedTotal = 0;
  let sharedSpecific = 0;
  for (const id of idsA) {
    if (idsB.has(id)) {
      sharedTotal++;
      if (id.length >= 3 && !COPY_PASTE_BOILERPLATE_IDENTIFIERS.has(id)) {
        sharedSpecific++;
      }
    }
  }
  const unionSize = idsA.size + idsB.size - sharedTotal;
  const rawJaccard = unionSize > 0 ? sharedTotal / unionSize : 0;

  // Reject unrelated domain functions that merely share control-flow skeleton (e.g. validator vs sanitizer)
  // and generic CRUD try/catch/finally loading wrappers with < 3 shared domain/API identifiers
  if (rawJaccard < 0.35) return false;
  if (sharedSpecific < 3 && !(len >= 18 && rawJaccard >= 0.65)) return false;
  return true;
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
    { tokens: string[]; rawIdentifiers: string[]; hasExec: boolean; startsWithImport: boolean }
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
      entry = { tokens: [], rawIdentifiers: [], hasExec: false, startsWithImport: false };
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
      entry.rawIdentifiers.push(raw);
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
      rawIdentifiers: entry.rawIdentifiers,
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
    if (
      (file.status !== 'added' && file.status !== 'modified' && file.status !== 'renamed') ||
      file.isNoise ||
      file.isBinary
    ) {
      continue;
    }
    const normPath = normalizePath(file.path);
    if (
      !isCodeSourceFile(normPath) ||
      TEST_CODE_FILE_RE.test(normPath) ||
      isExcludedRepoPath(normPath)
    ) {
      continue;
    }
    if (!matchesRuleGlobs(normPath, rule.globs ?? [], rule.excludeGlobs)) continue;
    if (!file.newContent) continue;

    const fileBlocks = extractFunctionBlocks(file, normPath, sourceFileCache);
    if (file.status === 'added') {
      for (const b of fileBlocks) {
        allBlocks.push(b);
      }
    } else {
      // On modified/renamed files, only scan function blocks predominantly introduced in this PR
      const addedLines = getAddedLineSet(file);
      for (const b of fileBlocks) {
        let addedCount = 0;
        for (const nl of b.lines) {
          if (addedLines.has(nl.sourceLine)) addedCount++;
        }
        if (addedCount >= COPY_PASTE_WINDOW_LINES || addedCount / b.lines.length >= 0.5) {
          allBlocks.push(b);
        }
      }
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
        if (occA.blockIdx === occB.blockIdx) continue;
        const blockA = allBlocks[occA.blockIdx];
        const blockB = allBlocks[occB.blockIdx];

        // Extend match forward while normalized lines continue to match
        let len = COPY_PASTE_WINDOW_LINES;
        while (
          occA.offset + len < blockA.lines.length &&
          occB.offset + len < blockB.lines.length &&
          blockA.lines[occA.offset + len].norm === blockB.lines[occB.offset + len].norm
        ) {
          len++;
        }

        // Reject pure switch-lookup mapping tables and unrelated domain / generic CRUD boilerplate
        if (isPureSwitchLookupSlice(blockA.lines, occA.offset, len)) continue;
        if (!hasSufficientCopyPasteIdentifierOverlap(blockA, occA.offset, blockB, occB.offset, len)) {
          continue;
        }

        // Order deterministically: if one is in shared/, keep shared/ as twin and flag the non-shared copy
        const aIsShared = /(?:^|\/)(?:shared|core|common|utils|helpers)\//.test(blockA.normPath);
        const bIsShared = /(?:^|\/)(?:shared|core|common|utils|helpers)\//.test(blockB.normPath);
        let anchorBlock: ExtractedBlock;
        let anchorOffset: number;
        let twinBlock: ExtractedBlock;
        let twinOffset: number;

        if (blockA.normPath === blockB.normPath) {
          // Same-file duplicate: anchor on the later function and reference the earlier function as twin
          if (blockA.startLine <= blockB.startLine) {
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
        } else if (aIsShared && !bIsShared) {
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

        const blockKeyA = `${blockA.normPath}#${blockA.startLine}`;
        const blockKeyB = `${blockB.normPath}#${blockB.startLine}`;
        const pairKey =
          blockA.normPath === blockB.normPath
            ? blockKeyA < blockKeyB
              ? `${blockKeyA}||${blockKeyB}`
              : `${blockKeyB}||${blockKeyA}`
            : blockA.normPath < blockB.normPath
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

  // Deduplicate by unique anchor `(anchorFile, anchorStartLine)` BEFORE applying `COPY_PASTE_MAX_TOTAL`
  // so multiple pairs sharing the same anchor never waste cap slots (fixes K3-P1-09)!
  const sortedAll = Array.from(bestByFilePair.values()).sort((a, b) => {
    if (b.matchedNormLines !== a.matchedNormLines) {
      return b.matchedNormLines - a.matchedNormLines;
    }
    return (
      a.anchorBlock.normPath.localeCompare(b.anchorBlock.normPath) ||
      a.anchorStartLine - b.anchorStartLine
    );
  });

  const ranked: CopyPasteMatch[] = [];
  const seenAnchors = new Set<string>();
  for (const m of sortedAll) {
    if (ranked.length >= COPY_PASTE_MAX_TOTAL) break;
    const anchorKey = `${m.anchorBlock.normPath}:${m.anchorStartLine}`;
    if (seenAnchors.has(anchorKey)) continue;
    seenAnchors.add(anchorKey);
    ranked.push(m);
  }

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
  headRef?: string,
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
          headRef,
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
