import { execFile as execFileCb, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  parseTemplate,
  TmplAstDeferredBlock,
  TmplAstElement,
  TmplAstForLoopBlock,
  TmplAstIfBlock,
  TmplAstRecursiveVisitor,
  TmplAstSwitchBlock,
  TmplAstTemplate,
} from '@angular/compiler';
import ts from 'typescript';
import type {
  AssetKind,
  FolderRule,
  GoldenPatternProfile,
  RepoAsset,
  RepoDNA,
} from '@prism/shared';

export interface ScanRepoDNAOptions {
  /** Optional git ref (e.g. PR baseRef like `main`) to scan baseline DNA from instead of the PR branch working tree */
  baseRef?: string;
  /** Optional normalized relative paths to exclude from baseline DNA */
  excludePaths?: Iterable<string>;
  /** Optional AbortSignal to stop DNA scanning immediately when the user cancels a run */
  signal?: AbortSignal;
}

function throwIfDnaAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new Error('Run cancelled by user');
  }
}

function yieldDnaEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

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
  'temp',
  '.cache',
  'e2e',
  'cypress',
  'playwright',
  '__tests__',
  '__mocks__',
  '__snapshots__',
  'snapshots',
  'fixtures',
  'docs',
  'doc',
  'work-items',
  'evidence',
  'archive',
  'archived',
  'archives',
  'logs',
  'vendor',
  'test-results',
  'playwright-report',
  'storybook-static',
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
  // Exclude docs/evidence/archive/test/fixture folders and feature-private folders (`features/*/models/`, `modules/*/constants/`, etc.)
  if (
    /(^|\/)(docs?|work-items|evidence|archives?|archived|snapshots|__snapshots__|e2e|cypress|playwright|__tests__|__mocks__|fixtures|logs|temp|vendor)(\/|$)/.test(
      norm,
    )
  ) {
    return false;
  }
  if (/(^|\/)(features|pages|modules)\/[^/]+\//.test(norm)) {
    return false;
  }
  if (/(^|\/)(shared|core|common)(\/|$)/.test(norm)) return true;
  // `src/app/models` serves everyone; `src/app/loans/models` belongs to loans.
  return /^(?:.*\/)?(?:src|app|lib|libs|packages)\/(constants|utils|helpers|models|types|pipes|directives)(\/|$)|^(constants|utils|helpers|models|types|pipes|directives)(\/|$)/.test(
    norm,
  );
}

const LEGACY_STRUCTURAL_ATTR_RE = /^ng(If|For|ForOf|Switch|SwitchCase|SwitchDefault)$/;
const MODERN_CF_BLOCK_RE =
  /(?<![\w$])@(?:if|for|switch)\s*\([^)]*\)\s*\{|(?<![\w$])@defer(?:\s*\([^)]*\))?\s*\{/g;
const LEGACY_TAG_ATTR_RE =
  /(?:^|\s)(?:\*ng(?:If|For|Switch|SwitchCase|SwitchDefault)|\[ngSwitch\])(?=\s|=|\/|>|$)/g;

/**
 * Quote- and tag-aware fallback scanner for malformed HTML templates where `@angular/compiler`
 * produces parse errors / zero AST nodes. Strictly matches `*ngIf`/`*ngFor`/`*ngSwitch`/`[ngSwitch]`
 * ONLY inside HTML opening tags (never in plain text or quoted attribute strings) and matches
 * `@if`/`@for`/`@switch`/`@defer` ONLY as real control-flow block headers outside tags/attributes.
 */
function scanControlFlowFallback(rawTemplate: string): {
  modernLines: number[];
  legacyLines: number[];
} {
  const modernLines: number[] = [];
  const legacyLines: number[] = [];

  // Strip HTML comments while preserving exact newlines
  const stripped = rawTemplate.replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\r\n]/g, ' '));
  const len = stripped.length;

  // Split into outside-tag text (with tag interiors blanked to spaces) vs opening-tag unquoted segments
  const outsideChars: string[] = [];
  let line = 1;
  let i = 0;

  while (i < len) {
    const ch = stripped[i];
    if (ch === '<' && i + 1 < len && /[a-zA-Z]/.test(stripped[i + 1])) {
      // Scan HTML opening tag `<tagName ...>` while ignoring quoted attribute values
      const tagStartLine = line;
      let tagUnquoted = '';
      let hasNonBindable = false;
      let quote: '"' | "'" | null = null;
      outsideChars.push(' ');
      i++;
      while (i < len) {
        const tc = stripped[i];
        if (tc === '\n') {
          line++;
          outsideChars.push('\n');
          if (!quote) tagUnquoted += '\n';
          i++;
          continue;
        }
        outsideChars.push(' ');
        if (quote) {
          if (tc === quote) {
            quote = null;
          }
          i++;
          continue;
        }
        if (tc === '"' || tc === "'") {
          quote = tc;
          tagUnquoted += ' ';
          i++;
          continue;
        }
        if (tc === '>') {
          i++;
          break;
        }
        tagUnquoted += tc;
        i++;
      }

      if (/\bngNonBindable\b/.test(tagUnquoted)) {
        hasNonBindable = true;
      }
      if (!hasNonBindable) {
        const tagLines = tagUnquoted.split('\n');
        for (let offset = 0; offset < tagLines.length; offset++) {
          LEGACY_TAG_ATTR_RE.lastIndex = 0;
          if (LEGACY_TAG_ATTR_RE.test(tagLines[offset])) {
            legacyLines.push(tagStartLine + offset);
          }
        }
      }
      continue;
    }

    if (ch === '\n') line++;
    outsideChars.push(ch);
    i++;
  }

  const outsideText = outsideChars.join('');
  // Precompute line starts for fast offset -> 1-based line conversion
  const lineStarts: number[] = [0];
  for (let k = 0; k < outsideText.length; k++) {
    if (outsideText.charCodeAt(k) === 10) lineStarts.push(k + 1);
  }
  const offsetToLine = (offset: number): number => {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      if (lineStarts[mid] <= offset) lo = mid + 1;
      else hi = mid - 1;
    }
    return Math.max(1, hi + 1);
  };

  MODERN_CF_BLOCK_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = MODERN_CF_BLOCK_RE.exec(outsideText)) !== null) {
    modernLines.push(offsetToLine(match.index));
  }

  return { modernLines, legacyLines };
}

/**
 * Parses an Angular HTML template via `@angular/compiler` to find exact 1-based line numbers
 * of real built-in control flow (`@if`/`@for`/`@switch`/`@defer`) and legacy structural directives
 * (`*ngIf`/`*ngFor`/`*ngSwitch`), cleanly ignoring HTML comments, plain text, and attribute values.
 */
export function findTemplateControlFlowLines(rawTemplate: string): {
  modernLines: number[];
  legacyLines: number[];
} {
  const modernLines: number[] = [];
  const legacyLines: number[] = [];
  if (!rawTemplate.trim()) return { modernLines, legacyLines };

  // Quick bailout if template contains neither `@` nor `ng`
  if (!rawTemplate.includes('@') && !rawTemplate.includes('ng')) {
    return { modernLines, legacyLines };
  }

  try {
    const parsed = parseTemplate(rawTemplate, 'template.html', {
      preserveWhitespaces: false,
    });

    // If `@angular/compiler` rejected the template with parse errors and produced 0 AST nodes
    // (e.g. an unescaped `@` in plain text elsewhere in the file), fall back to the tag/quote-aware scanner.
    if (parsed.nodes.length === 0 && parsed.errors && parsed.errors.length > 0) {
      return scanControlFlowFallback(rawTemplate);
    }

    class ControlFlowVisitor extends TmplAstRecursiveVisitor {
      override visitElement(element: TmplAstElement): void {
        if (element.attributes.some((a) => a.name === 'ngNonBindable')) {
          return;
        }
        const ngSwitchInput = element.inputs.find((inp) => LEGACY_STRUCTURAL_ATTR_RE.test(inp.name));
        if (ngSwitchInput) {
          legacyLines.push(ngSwitchInput.sourceSpan.start.line + 1);
        }
        super.visitElement(element);
      }

      override visitIfBlock(block: TmplAstIfBlock): void {
        modernLines.push(block.sourceSpan.start.line + 1);
        super.visitIfBlock(block);
      }

      override visitForLoopBlock(block: TmplAstForLoopBlock): void {
        modernLines.push(block.sourceSpan.start.line + 1);
        super.visitForLoopBlock(block);
      }

      override visitSwitchBlock(block: TmplAstSwitchBlock): void {
        modernLines.push(block.sourceSpan.start.line + 1);
        super.visitSwitchBlock(block);
      }

      override visitDeferredBlock(deferred: TmplAstDeferredBlock): void {
        modernLines.push(deferred.sourceSpan.start.line + 1);
        super.visitDeferredBlock(deferred);
      }

      override visitTemplate(template: TmplAstTemplate): void {
        const matchedAttr =
          template.templateAttrs.find((a) => LEGACY_STRUCTURAL_ATTR_RE.test(a.name)) ??
          template.inputs.find((a) => LEGACY_STRUCTURAL_ATTR_RE.test(a.name));
        if (matchedAttr) {
          legacyLines.push(matchedAttr.sourceSpan.start.line + 1);
        }
        super.visitTemplate(template);
      }
    }

    const visitor = new ControlFlowVisitor();
    for (const node of parsed.nodes) {
      node.visit(visitor);
    }
  } catch {
    return scanControlFlowFallback(rawTemplate);
  }

  return { modernLines, legacyLines };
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
    if (val.length <= 120) {
      literalValues.add(val);
    }
    return;
  }

  if (
    unwrapped.kind === ts.SyntaxKind.TrueKeyword ||
    unwrapped.kind === ts.SyntaxKind.FalseKeyword
  ) {
    literalValues.add(unwrapped.kind === ts.SyntaxKind.TrueKeyword ? 'true' : 'false');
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

export function resolveTopLevelVarInitNode(
  sf: ts.SourceFile | undefined,
  varName: string,
): ts.Expression | undefined {
  if (!sf) return undefined;
  for (const stmt of sf.statements) {
    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.name.text === varName && decl.initializer) {
          return decl.initializer;
        }
      }
    }
  }
  return undefined;
}

/**
 * Strictly checks via TypeScript AST whether an expression evaluates to `ChangeDetectionStrategy.OnPush`.
 * Resolves local top-level `const` bindings (e.g. `const changeDetection = ChangeDetectionStrategy.OnPush`)
 * while NEVER misclassifying unknown/imported shorthand `{ changeDetection }`, comments containing `OnPush`,
 * or conditional expressions as `OnPush`.
 */
export function isOnPushExpression(
  expr: ts.Expression,
  sf?: ts.SourceFile,
  depth = 0,
): boolean {
  if (depth > 3) return false;
  const unwrapped = unwrapExpression(expr);
  if (ts.isPropertyAccessExpression(unwrapped)) {
    return unwrapped.name.text === 'OnPush';
  }
  if (ts.isIdentifier(unwrapped)) {
    if (unwrapped.text === 'OnPush') return true;
    const localInit = resolveTopLevelVarInitNode(sf, unwrapped.text);
    if (localInit) {
      return isOnPushExpression(localInit, sf, depth + 1);
    }
    return false;
  }
  return false;
}

function getDecoratorMeta(
  cls: ts.ClassDeclaration,
  isAngular19Plus = true,
  sf?: ts.SourceFile,
): {
  kind: AssetKind | null;
  selector?: string;
  onPush: boolean;
  standalone: boolean;
  inlineTemplate?: string;
} {
  if (!ts.canHaveDecorators(cls)) {
    return { kind: null, onPush: false, standalone: false };
  }
  const decorators = ts.getDecorators(cls) ?? [];
  for (const dec of decorators) {
    if (!ts.isCallExpression(dec.expression)) continue;
    const decExpr = dec.expression.expression;
    const decName = ts.isIdentifier(decExpr)
      ? decExpr.text
      : ts.isPropertyAccessExpression(decExpr)
        ? decExpr.name.text
        : decExpr.getText(sf);
    const arg = dec.expression.arguments[0];
    const argObj = arg && ts.isObjectLiteralExpression(arg) ? arg : undefined;

    const extractStringFromExpr = (expr: ts.Expression, depth = 0): string | undefined => {
      if (depth > 3) return undefined;
      const val = unwrapExpression(expr);
      if (ts.isStringLiteral(val) || ts.isNoSubstitutionTemplateLiteral(val)) {
        return val.text;
      }
      if (ts.isIdentifier(val)) {
        const localInit = resolveTopLevelVarInitNode(sf, val.text);
        if (localInit) return extractStringFromExpr(localInit, depth + 1);
      }
      return undefined;
    };

    const getStringProp = (propName: string): string | undefined => {
      if (!argObj) return undefined;
      for (const p of argObj.properties) {
        if (
          ts.isPropertyAssignment(p) &&
          p.name.getText(sf).replace(/^['"]|['"]$/g, '') === propName
        ) {
          return extractStringFromExpr(p.initializer);
        }
        if (ts.isShorthandPropertyAssignment(p) && p.name.text === propName) {
          const localInit = resolveTopLevelVarInitNode(sf, propName);
          if (localInit) return extractStringFromExpr(localInit);
        }
      }
      return undefined;
    };

    const getPropInitNode = (propName: string): ts.Expression | undefined => {
      if (!argObj) return undefined;
      for (const p of argObj.properties) {
        if (
          ts.isPropertyAssignment(p) &&
          p.name.getText(sf).replace(/^['"]|['"]$/g, '') === propName
        ) {
          return p.initializer;
        }
        if (ts.isShorthandPropertyAssignment(p) && p.name.text === propName) {
          return resolveTopLevelVarInitNode(sf, propName);
        }
      }
      return undefined;
    };

    if (decName === 'Component') {
      const cdInit = getPropInitNode('changeDetection');
      let onPush = cdInit ? isOnPushExpression(cdInit, sf) : false;
      // Also support local spread metadata `@Component({ ...BASE_CONFIG })` when changeDetection is not set directly
      if (!cdInit && argObj) {
        for (const p of argObj.properties) {
          if (ts.isSpreadAssignment(p) && ts.isIdentifier(p.expression)) {
            const spreadInit = resolveTopLevelVarInitNode(sf, p.expression.text);
            const unwrappedSpread = spreadInit ? unwrapExpression(spreadInit) : undefined;
            if (unwrappedSpread && ts.isObjectLiteralExpression(unwrappedSpread)) {
              const spreadCd = unwrappedSpread.properties.find(
                (sp) =>
                  (ts.isPropertyAssignment(sp) &&
                    sp.name.getText(sf).replace(/^['"]|['"]$/g, '') === 'changeDetection') ||
                  (ts.isShorthandPropertyAssignment(sp) && sp.name.text === 'changeDetection'),
              );
              if (spreadCd) {
                const spreadCdInit = ts.isPropertyAssignment(spreadCd)
                  ? spreadCd.initializer
                  : resolveTopLevelVarInitNode(sf, 'changeDetection');
                if (spreadCdInit && isOnPushExpression(spreadCdInit, sf)) {
                  onPush = true;
                  break;
                }
              }
            }
          }
        }
      }
      const standaloneInit = getPropInitNode('standalone');
      const standaloneText = standaloneInit ? unwrapExpression(standaloneInit).getText(sf) : undefined;
      const hasImports = Boolean(getPropInitNode('imports'));
      // In Angular 19+, every @Component without `standalone: false` is standalone by default
      // (even dumb components with no `imports` array — fixes S1-C4-12).
      const standalone = isAngular19Plus
        ? standaloneText !== 'false'
        : standaloneText === 'true' || (standaloneText !== 'false' && hasImports);
      return {
        kind: 'component',
        selector: getStringProp('selector'),
        onPush,
        standalone,
        inlineTemplate: getStringProp('template'),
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
      if (ts.isFunctionDeclaration(stmt) && stmt.name) {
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
          exported: false,
          isSharedLocation: shared,
          tokens: Array.from(new Set([...splitIdentifierTokens(name), ...paramTokens])),
          literalValues: [],
          signature: `${name}${sig}`,
        });
      } else if (ts.isVariableStatement(stmt)) {
        for (const decl of stmt.declarationList.declarations) {
          if (!ts.isIdentifier(decl.name) || !decl.initializer) continue;
          const name = decl.name.text;
          const line = getLine(decl);
          const init = unwrapExpression(decl.initializer);
          if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
            const sig = formatParamsSignature(init.parameters);
            const paramTokens = init.parameters.flatMap((p) => splitIdentifierTokens(p.name.getText()));
            assets.push({
              id: `${normPath}:${name}:${line}`,
              name,
              kind: 'helper',
              filePath: normPath,
              line,
              exported: false,
              isSharedLocation: shared,
              tokens: Array.from(new Set([...splitIdentifierTokens(name), ...paramTokens])),
              literalValues: [],
              signature: `${name}${sig}`,
            });
          } else if (ts.isStringLiteral(init) || ts.isNoSubstitutionTemplateLiteral(init)) {
            const val = init.text.trim();
            if (val.length >= 5 && val.length <= 160) {
              assets.push({
                id: `${normPath}:${name}:${line}`,
                name,
                kind: 'constant',
                filePath: normPath,
                line,
                exported: false,
                isSharedLocation: shared,
                tokens: Array.from(new Set(splitIdentifierTokens(name))),
                literalValues: [val],
              });
            }
          } else if (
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
      } else if (ts.isClassDeclaration(stmt) && stmt.name) {
        const meta = getDecoratorMeta(stmt, true, sf);
        if (meta.kind === 'pipe') {
          const name = stmt.name.text;
          const line = getLine(stmt);
          const extraTokens = meta.selector ? splitIdentifierTokens(meta.selector) : [];
          assets.push({
            id: `${normPath}:${name}:${line}`,
            name,
            kind: 'pipe',
            filePath: normPath,
            line,
            exported: false,
            isSharedLocation: shared,
            tokens: Array.from(new Set([...splitIdentifierTokens(name), ...extraTokens])),
            literalValues: [],
            angularSelector: meta.selector,
          });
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
      const meta = getDecoratorMeta(stmt, true, sf);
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
        if (SKIP_DIRS.has(entry.name.toLowerCase()) || entry.name.startsWith('.')) continue;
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

const MIN_DOMINANT_SAMPLE_FILES = 5;
const DOMINANT_RATIO_THRESHOLD = 0.75;

function classifyDominant<A extends string, B extends string>(
  aCount: number,
  bCount: number,
  aLabel: A,
  bLabel: B,
): A | B | 'mixed' {
  const total = aCount + bCount;
  // Require at least 5 valid sample files AND >= 75% dominance before asserting a repo-wide convention (Q-04)
  if (total < MIN_DOMINANT_SAMPLE_FILES) return 'mixed';
  if (aCount / total >= DOMINANT_RATIO_THRESHOLD) return aLabel;
  if (bCount / total >= DOMINANT_RATIO_THRESHOLD) return bLabel;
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
  const queue: Array<{ dir: string; depth: number }> = [{ dir: resolvedRoot, depth: 0 }];
  while (queue.length > 0) {
    const { dir, depth } = queue.shift()!;
    try {
      const raw = await fs.readFile(path.join(dir, 'package.json'), 'utf8');
      const parsed = parseAngularMajorFromPackageJson(raw);
      if (parsed !== null) return parsed;
    } catch {
      // ignore missing/unreadable package.json at this level
    }
    if (depth >= 3) continue;
    try {
      const entries = await fs.readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        if (entry.name.startsWith('.') || SKIP_DIRS.has(entry.name.toLowerCase())) continue;
        queue.push({ dir: path.join(dir, entry.name), depth: depth + 1 });
      }
    } catch {
      // ignore unreadable directory
    }
  }
  return null;
}

function countNgForTrackByUsage(rawTemplate: string): { total: number; withTrackBy: number } {
  if (!rawTemplate.includes('ngFor')) return { total: 0, withTrackBy: 0 };
  const stripped = rawTemplate.replace(/<!--[\s\S]*?-->/g, ' ');
  let total = 0;
  let withTrackBy = 0;
  const re = /\*ngFor\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(stripped)) !== null) {
    const expr = m[1] ?? m[2] ?? '';
    total++;
    if (/\btrackBy\s*:/.test(expr)) {
      withTrackBy++;
    }
  }
  return { total, withTrackBy };
}

const EXCLUDED_SHARED_CONSTANTS_DIR_RE =
  /(^|\/)(e2e|cypress|playwright|features|pages|modules|__tests__|__mocks__|fixtures)(\/|$)/i;
const EXCLUDED_SHARED_UTILS_DIR_RE =
  /(^|\/)(e2e|cypress|playwright|guards|features|pages|modules|interceptors|routes|services|constants?|models?|types|dtos|__tests__|__mocks__|fixtures)(\/|$)/i;
const EXCLUDED_SHARED_MODELS_DIR_RE =
  /(^|\/)(e2e|cypress|playwright|services|constants?|guards|interceptors|utils|helpers|pipes|features|pages|modules|__tests__|__mocks__|fixtures)(\/|$)/i;

const BASE_API_WRAPPER_NAME_RE =
  /(^base(?:api|http|rest)|^(?:api|rest|http)(?:base|core|common|wrapper|helper|client|api)?(?:service|client|wrapper)$|^(?:core|shared|common)(?:api|http)(?:service|client|wrapper)$)/i;

const TRUNK_BRANCH_NAMES = new Set(['main', 'master', 'develop', 'dev', 'trunk']);

function isSafeRefForGit(ref?: string): string | undefined {
  if (!ref) return undefined;
  const trimmed = ref.trim();
  if (!trimmed || trimmed.startsWith('-') || trimmed.startsWith(':')) return undefined;
  if (/[\s\x00-\x1f\x7f]/.test(trimmed) || trimmed.includes('..')) return undefined;
  return trimmed;
}

async function gitRevParse(resolvedRoot: string, ref: string): Promise<string | undefined> {
  try {
    const { stdout } = await execFile('git', ['rev-parse', '--verify', '--quiet', ref], {
      cwd: resolvedRoot,
      timeout: 5000,
    });
    return stdout.trim() || undefined;
  } catch {
    return undefined;
  }
}

async function resolveBaselineRefForDna(
  resolvedRoot: string,
  explicitBaseRef?: string,
): Promise<{ headSha?: string; baselineRef?: string }> {
  const headSha = await gitRevParse(resolvedRoot, 'HEAD');
  if (!headSha) return {};

  const safeBase = isSafeRefForGit(explicitBaseRef);
  if (safeBase) {
    const candidates = safeBase.startsWith('origin/')
      ? [safeBase]
      : [safeBase, `origin/${safeBase}`];
    for (const cand of candidates) {
      const sha = await gitRevParse(resolvedRoot, cand);
      if (sha) {
        return { headSha, baselineRef: sha };
      }
    }
  }

  // If checked out on a feature/PR branch (not main/master/develop), automatically resolve
  // the merge-base against the repo's trunk branch so PR additions/modifications NEVER
  // contaminate or invert the Repo DNA baseline (fixes K3-P1-05, K3-P1-21, K3-P2-03, K3-P2-12)!
  let currentBranch: string | undefined;
  try {
    const { stdout } = await execFile('git', ['symbolic-ref', '--short', 'HEAD'], {
      cwd: resolvedRoot,
      timeout: 3000,
    });
    currentBranch = stdout.trim() || undefined;
  } catch {
    currentBranch = undefined;
  }

  if (!currentBranch || !TRUNK_BRANCH_NAMES.has(currentBranch.toLowerCase())) {
    const trunkCandidates = ['main', 'master', 'origin/main', 'origin/master', 'develop', 'origin/develop'];
    for (const trunk of trunkCandidates) {
      const trunkSha = await gitRevParse(resolvedRoot, trunk);
      if (!trunkSha) continue;
      try {
        const { stdout } = await execFile('git', ['merge-base', trunk, 'HEAD'], {
          cwd: resolvedRoot,
          timeout: 4000,
        });
        const mergeBase = stdout.trim();
        if (mergeBase && mergeBase !== headSha) {
          return { headSha, baselineRef: mergeBase };
        }
      } catch {
        // try next trunk candidate
      }
    }
  }

  // Even when checked out directly on a trunk branch (`main`/`master`/`develop`), read committed `HEAD`
  // via git instead of dirty working-tree files on disk so uncommitted working-tree changes NEVER
  // contaminate or invert the Repo DNA baseline (only when `resolvedRoot` is the git repo root).
  try {
    const { stdout: prefix } = await execFile('git', ['rev-parse', '--show-prefix'], {
      cwd: resolvedRoot,
      timeout: 3000,
    });
    if (prefix.trim() === '') {
      return { headSha, baselineRef: headSha };
    }
  } catch {
    // fallback
  }

  return { headSha };
}

function isIncludedDnaPath(relPath: string, excludeSet?: Set<string>): 'ts' | 'html' | null {
  const norm = relPath.replace(/\\/g, '/').replace(/^\.\//, '');
  if (excludeSet?.has(norm)) return null;
  const segments = norm.split('/');
  for (let i = 0; i < segments.length - 1; i++) {
    const seg = segments[i];
    if (SKIP_DIRS.has(seg.toLowerCase()) || seg.startsWith('.')) return null;
  }
  const lower = (segments[segments.length - 1] ?? '').toLowerCase();
  if (
    lower.endsWith('.spec.ts') ||
    lower.endsWith('.test.ts') ||
    lower.endsWith('.d.ts') ||
    lower.endsWith('.generated.ts') ||
    lower.endsWith('.g.ts')
  ) {
    return null;
  }
  if (lower.endsWith('.ts')) return 'ts';
  if (lower.endsWith('.html')) return 'html';
  return null;
}

async function readGitBlobsBatch(
  resolvedRoot: string,
  entries: Array<{ relPath: string; sha: string }>,
  signal?: AbortSignal,
): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  if (entries.length === 0) return result;
  throwIfDnaAborted(signal);

  const stdoutBuf = await new Promise<Buffer | null>((resolve) => {
    const child = spawn('git', ['cat-file', '--batch'], {
      cwd: resolvedRoot,
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
    });
    const chunks: Buffer[] = [];
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      if (!settled) {
        settled = true;
        cleanup();
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
        resolve(null);
      }
    };
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        cleanup();
        child.kill();
        resolve(null);
      }
    }, 15_000);

    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.on('error', () => {
      if (!settled) {
        settled = true;
        cleanup();
        resolve(null);
      }
    });
    child.on('close', (code) => {
      if (!settled) {
        settled = true;
        cleanup();
        resolve(code === 0 ? Buffer.concat(chunks) : null);
      }
    });

    const input = entries.map((e) => e.sha).join('\n') + '\n';
    child.stdin.end(input, 'utf8');
  });

  throwIfDnaAborted(signal);

  if (!stdoutBuf) return result;

  let offset = 0;
  let idx = 0;
  while (offset < stdoutBuf.length && idx < entries.length) {
    const nl = stdoutBuf.indexOf(0x0a, offset);
    if (nl === -1) break;
    const header = stdoutBuf.subarray(offset, nl).toString('utf8');
    offset = nl + 1;
    const entry = entries[idx++];

    if (header.endsWith(' missing')) {
      continue;
    }
    const parts = header.split(' ');
    const size = Number.parseInt(parts[2] ?? '', 10);
    if (!Number.isFinite(size) || size < 0 || offset + size > stdoutBuf.length) {
      break;
    }
    const content = stdoutBuf.subarray(offset, offset + size).toString('utf8');
    result.set(entry.relPath, content);
    offset += size + 1; // skip trailing LF after blob payload
  }

  return result;
}

async function loadDnaFilesFromGitRef(
  resolvedRoot: string,
  gitRef: string,
  maxFiles: number,
  excludeSet?: Set<string>,
  signal?: AbortSignal,
): Promise<{
  tsEntries: Array<{ relPath: string; content: string }>;
  htmlEntries: Array<{ relPath: string; content: string }>;
  packageJsonContents: string[];
} | null> {
  throwIfDnaAborted(signal);
  let treeRaw: string;
  try {
    const { stdout } = await execFile('git', ['ls-tree', '-r', '-z', gitRef], {
      cwd: resolvedRoot,
      maxBuffer: 16 * 1024 * 1024,
      timeout: 10_000,
      signal,
    });
    treeRaw = stdout;
  } catch {
    throwIfDnaAborted(signal);
    return null;
  }

  const tsMeta: Array<{ relPath: string; sha: string }> = [];
  const htmlMeta: Array<{ relPath: string; sha: string }> = [];
  const pkgMetas: Array<{ relPath: string; sha: string; depth: number }> = [];
  let total = 0;

  for (const record of treeRaw.split('\0')) {
    if (!record) continue;
    const tabIdx = record.indexOf('\t');
    if (tabIdx === -1) continue;
    const meta = record.slice(0, tabIdx).split(' ');
    const type = meta[1];
    const sha = meta[2];
    const relPath = record.slice(tabIdx + 1).replace(/\\/g, '/');
    if (type !== 'blob' || !sha) continue;

    if (relPath === 'package.json' || relPath.endsWith('/package.json')) {
      const segs = relPath.split('/');
      const depth = segs.length - 1;
      const skipped = segs
        .slice(0, -1)
        .some((seg) => seg.startsWith('.') || SKIP_DIRS.has(seg.toLowerCase()));
      if (!skipped && depth <= 3 && pkgMetas.length < 16) {
        pkgMetas.push({ relPath, sha, depth });
      }
      continue;
    }
    if (total >= maxFiles) continue;
    const kind = isIncludedDnaPath(relPath, excludeSet);
    if (kind === 'ts') {
      tsMeta.push({ relPath, sha });
      total++;
    } else if (kind === 'html') {
      htmlMeta.push({ relPath, sha });
      total++;
    }
  }

  pkgMetas.sort((a, b) => a.depth - b.depth || a.relPath.localeCompare(b.relPath));
  const allToRead = [...tsMeta, ...htmlMeta, ...pkgMetas];
  const contentMap = await readGitBlobsBatch(resolvedRoot, allToRead, signal);
  throwIfDnaAborted(signal);

  // Fallback to `git show <gitRef>:<relPath>` if batch cat-file failed
  if (contentMap.size === 0 && allToRead.length > 0) {
    let cursor = 0;
    const workers = Math.min(DNA_READ_CONCURRENCY, allToRead.length);
    await Promise.all(
      Array.from({ length: workers }, async () => {
        while (cursor < allToRead.length) {
          if (signal?.aborted) return;
          const item = allToRead[cursor++];
          try {
            const { stdout } = await execFile('git', ['show', `${gitRef}:${item.relPath}`], {
              cwd: resolvedRoot,
              signal,
              maxBuffer: 4 * 1024 * 1024,
              timeout: 5000,
            });
            contentMap.set(item.relPath, stdout);
          } catch {
            // ignore unreadable blob
          }
        }
      }),
    );
  }

  const tsEntries: Array<{ relPath: string; content: string }> = [];
  for (const m of tsMeta) {
    const content = contentMap.get(m.relPath);
    if (content !== undefined) tsEntries.push({ relPath: m.relPath, content });
  }
  const htmlEntries: Array<{ relPath: string; content: string }> = [];
  for (const m of htmlMeta) {
    const content = contentMap.get(m.relPath);
    if (content !== undefined) htmlEntries.push({ relPath: m.relPath, content });
  }
  const packageJsonContents: string[] = [];
  for (const m of pkgMetas) {
    const content = contentMap.get(m.relPath);
    if (content !== undefined) packageJsonContents.push(content);
  }

  return {
    tsEntries,
    htmlEntries,
    packageJsonContents,
  };
}

function parseAngularMajorFromPackageJson(raw?: string): number | null {
  if (!raw) return null;
  try {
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
    // ignore
  }
  return null;
}

export async function scanRepoDNA(
  repoPath: string,
  options?: ScanRepoDNAOptions,
): Promise<RepoDNA> {
  const resolvedRoot = path.resolve(repoPath);
  const excludeSet = options?.excludePaths
    ? new Set(
        Array.from(options.excludePaths).map((p) => p.replace(/\\/g, '/').replace(/^\.\//, '')),
      )
    : undefined;

  const signal = options?.signal;
  throwIfDnaAborted(signal);
  const { headSha, baselineRef } = await resolveBaselineRefForDna(resolvedRoot, options?.baseRef);
  throwIfDnaAborted(signal);
  const commitSha = baselineRef ?? headSha;

  let tsEntries: Array<{ relPath: string; content: string }> = [];
  let htmlEntries: Array<{ relPath: string; content: string }> = [];
  let angularMajor: number | null = null;

  const fromGit = baselineRef
    ? await loadDnaFilesFromGitRef(resolvedRoot, baselineRef, MAX_SCAN_FILES, excludeSet, signal)
    : null;
  throwIfDnaAborted(signal);

  if (fromGit) {
    tsEntries = fromGit.tsEntries;
    htmlEntries = fromGit.htmlEntries;
    for (const pkgRaw of fromGit.packageJsonContents) {
      const major = parseAngularMajorFromPackageJson(pkgRaw);
      if (major !== null) {
        angularMajor = major;
        break;
      }
    }
    if (angularMajor === null) {
      angularMajor = await detectAngularMajorVersion(resolvedRoot);
    }
  } else {
    const [{ tsFiles, htmlFiles }, diskAngularMajor] = await Promise.all([
      walkRepoFiles(resolvedRoot, MAX_SCAN_FILES),
      detectAngularMajorVersion(resolvedRoot),
    ]);
    angularMajor = diskAngularMajor;

    const readDiskEntries = async (
      fullPaths: string[],
    ): Promise<Array<{ relPath: string; content: string }>> => {
      const out = new Array<{ relPath: string; content: string } | null>(fullPaths.length).fill(null);
      if (fullPaths.length === 0) return [];
      let cursor = 0;
      const workers = Math.min(DNA_READ_CONCURRENCY, fullPaths.length);
      await Promise.all(
        Array.from({ length: workers }, async () => {
          while (cursor < fullPaths.length) {
            const idx = cursor++;
            const fullPath = fullPaths[idx];
            const relPath = path.relative(resolvedRoot, fullPath).replace(/\\/g, '/');
            if (excludeSet?.has(relPath)) continue;
            try {
              const content = await fs.readFile(fullPath, 'utf8');
              out[idx] = { relPath, content };
            } catch {
              // ignore unreadable file
            }
          }
        }),
      );
      return out.filter((e): e is { relPath: string; content: string } => e !== null);
    };

    [tsEntries, htmlEntries] = await Promise.all([
      readDiskEntries(tsFiles),
      readDiskEntries(htmlFiles),
    ]);
  }

  const isAngular19Plus = angularMajor === null || angularMajor >= 19;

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
  let ngForTotalCount = 0;
  let ngForWithTrackByCount = 0;

  const baseApiCandidates = new Map<string, number>();

  let lastYieldTs = Date.now();
  for (let entryIdx = 0; entryIdx < tsEntries.length; entryIdx++) {
    if (entryIdx > 0 && (entryIdx % 25 === 0 || Date.now() - lastYieldTs >= 18)) {
      throwIfDnaAborted(signal);
      await yieldDnaEventLoop();
      throwIfDnaAborted(signal);
      lastYieldTs = Date.now();
    }
    const { relPath, content } = tsEntries[entryIdx];
    const dir = path.posix.dirname(relPath);
    // Parse TS AST ONCE per file and reuse across asset extraction + golden pattern profiling
    const sf = ts.createSourceFile(relPath, content, ts.ScriptTarget.Latest, true);
    const fileAssets = extractAssetsFromSource(relPath, content, sf);

    assets.push(...fileAssets);

    for (const a of fileAssets) {
      if (a.isSharedLocation) {
        if (a.kind === 'constant' || a.kind === 'enum') {
          if (
            !EXCLUDED_SHARED_CONSTANTS_DIR_RE.test(dir) &&
            (/(^|\/)constants?(\/|$)/i.test(dir) || /(const|enum)\.ts$/i.test(relPath))
          ) {
            sharedConstantsDirSet.add(dir);
          }
        } else if (a.kind === 'helper' || a.kind === 'pipe') {
          // Keep sharedUtilsDirs clean: exclude guards/features/services/constants/models/e2e (UI-15, Q-04)
          if (!EXCLUDED_SHARED_UTILS_DIR_RE.test(dir)) {
            sharedUtilsDirSet.add(dir);
          }
        } else if (a.kind === 'interface' || a.kind === 'type') {
          // Keep sharedModelsDirs clean: exclude services/constants/guards/utils/features/e2e (UI-15, Q-04)
          if (!EXCLUDED_SHARED_MODELS_DIR_RE.test(dir)) {
            sharedModelsDirSet.add(dir);
          }
        } else if (a.kind === 'component') {
          sharedComponentsDirSet.add(dir);
        }
      }
    }

    let fileUsesInject = false;
    let fileUsesCtorDi = false;
    let fileUsesSignals = false;
    let fileUsesBehaviorSubject = false;
    let fileInlineModernCf = false;
    let fileInlineLegacyCf = false;
    let fileHasAngularContext = sf.statements.some(
      (s) =>
        ts.isImportDeclaration(s) &&
        ts.isStringLiteral(s.moduleSpecifier) &&
        s.moduleSpecifier.text.startsWith('@angular/'),
    );

    const visit = (node: ts.Node): void => {
      if (ts.isClassDeclaration(node)) {
        const meta = getDecoratorMeta(node, isAngular19Plus, sf);
        if (meta.kind !== null) fileHasAngularContext = true;
        const isAbstract =
          ts.canHaveModifiers(node) &&
          Boolean(ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.AbstractKeyword));
        if (meta.kind === 'component') {
          totalComponents++;
          if (meta.onPush) onPushCount++;
          if (meta.standalone) standaloneCount++;
          if (meta.inlineTemplate) {
            const cfLines = findTemplateControlFlowLines(meta.inlineTemplate);
            if (cfLines.modernLines.length > 0) fileInlineModernCf = true;
            if (cfLines.legacyLines.length > 0) fileInlineLegacyCf = true;
            const trackStats = countNgForTrackByUsage(meta.inlineTemplate);
            ngForTotalCount += trackStats.total;
            ngForWithTrackByCount += trackStats.withTrackBy;
          }
        } else if ((meta.kind === 'service' || isAbstract) && node.name) {
          const clsName = node.name.text;
          const clsText = node.getText(sf);
          if (/\bHttpClient\b/.test(clsText) && BASE_API_WRAPPER_NAME_RE.test(clsName)) {
            baseApiCandidates.set(clsName, (baseApiCandidates.get(clsName) ?? 0) + 1);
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
          if (fileHasAngularContext) {
            fileUsesInject = true;
          }
        } else if (
          fileHasAngularContext &&
          (callee === 'signal' ||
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
            callee === 'httpResource')
        ) {
          fileUsesSignals = true;
        }
      }

      if (ts.isNewExpression(node)) {
        const exprText = node.expression.getText(sf);
        // Only count BehaviorSubject / ReplaySubject as stateful RxJS (not event-trigger Subject — S1-C4-19)
        if (exprText === 'BehaviorSubject' || exprText === 'ReplaySubject') {
          fileUsesBehaviorSubject = true;
        }
      }

      ts.forEachChild(node, visit);
    };

    visit(sf);

    if (fileUsesInject) injectCount++;
    if (fileUsesCtorDi) constructorCount++;
    if (fileUsesSignals) signalsCount++;
    if (fileUsesBehaviorSubject) behaviorSubjectCount++;
    if (fileInlineModernCf) modernControlFlowCount++;
    if (fileInlineLegacyCf) legacyControlFlowCount++;
  }

  // Scan HTML templates for control flow style via `@angular/compiler` (ignores comments, attributes, plain text!)
  for (let htmlIdx = 0; htmlIdx < htmlEntries.length; htmlIdx++) {
    if (htmlIdx > 0 && (htmlIdx % 25 === 0 || Date.now() - lastYieldTs >= 18)) {
      throwIfDnaAborted(signal);
      await yieldDnaEventLoop();
      throwIfDnaAborted(signal);
      lastYieldTs = Date.now();
    }
    const { content } = htmlEntries[htmlIdx];
    const cfLines = findTemplateControlFlowLines(content);
    if (cfLines.modernLines.length > 0) modernControlFlowCount++;
    if (cfLines.legacyLines.length > 0) legacyControlFlowCount++;
    const trackStats = countNgForTrackByUsage(content);
    ngForTotalCount += trackStats.total;
    ngForWithTrackByCount += trackStats.withTrackBy;
  }
  throwIfDnaAborted(signal);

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
    ...(angularMajor !== null ? { angularMajorVersion: angularMajor } : {}),
    ...(ngForTotalCount >= 10
      ? { ngForTrackByUsageRate: Number((ngForWithTrackByCount / ngForTotalCount).toFixed(3)) }
      : {}),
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
    totalFilesScanned: tsEntries.length + htmlEntries.length,
    assets,
    folderRules: buildFolderRules(sharedConstantsDirs, sharedUtilsDirs, sharedModelsDirs),
    goldenPatterns,
  };
}
