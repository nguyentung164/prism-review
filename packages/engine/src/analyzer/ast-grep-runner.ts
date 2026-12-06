import { createRequire } from 'node:module';
import type { Lang as SgLang, SgNode, parse as sgParse } from '@ast-grep/napi';
import type { Finding, ParsedFileDiff, ReviewRule } from '@prism/shared';
import { matchesRuleGlobs, stripInlineIgnoredFindings } from '../rules/loader.js';

interface AstGrepModule {
  parse: typeof sgParse;
  Lang: typeof SgLang;
}

export type AstGrepLanguageKey = NonNullable<ReviewRule['astGrepLanguage']>;

export interface AstGrepMatch {
  startLine: number;
  endLine: number;
  text: string;
  replacement?: string;
}

interface DetailedAstGrepMatch extends AstGrepMatch {
  startColumn: number;
  endColumn: number;
  /** For effect-signal-write matches, exact line of the inner .set()/.update() call */
  focusLine?: number;
}

const MAX_FINDINGS_PER_RULE_PER_FILE = 8;

let cachedSgModule: AstGrepModule | null | undefined;

function getAstGrepModule(): AstGrepModule | null {
  if (cachedSgModule !== undefined) {
    return cachedSgModule;
  }
  try {
    const require = createRequire(import.meta.url);
    const loaded = require('@ast-grep/napi') as Partial<AstGrepModule>;
    if (typeof loaded.parse === 'function' && loaded.Lang) {
      cachedSgModule = {
        parse: loaded.parse,
        Lang: loaded.Lang,
      };
      return cachedSgModule;
    }
    cachedSgModule = null;
    return null;
  } catch {
    cachedSgModule = null;
    return null;
  }
}

export function inferAstGrepLanguageKey(
  explicit?: ReviewRule['astGrepLanguage'],
  filePath?: string,
): AstGrepLanguageKey {
  if (explicit === 'typescript' || explicit === 'tsx' || explicit === 'html' || explicit === 'css') {
    return explicit;
  }
  const lower = (filePath ?? '').toLowerCase();
  if (lower.endsWith('.tsx') || lower.endsWith('.jsx')) return 'tsx';
  if (lower.endsWith('.html') || lower.endsWith('.htm')) return 'html';
  if (
    lower.endsWith('.scss') ||
    lower.endsWith('.sass') ||
    lower.endsWith('.css') ||
    lower.endsWith('.less')
  ) {
    return 'css';
  }
  return 'typescript';
}

export function resolveAstGrepLang(
  explicit?: ReviewRule['astGrepLanguage'],
  filePath?: string,
): SgLang {
  const sg = getAstGrepModule();
  const key = inferAstGrepLanguageKey(explicit, filePath);
  if (sg) {
    switch (key) {
      case 'tsx':
        return sg.Lang.Tsx;
      case 'html':
        return sg.Lang.Html;
      case 'css':
        return sg.Lang.Css;
      case 'typescript':
      default:
        return sg.Lang.TypeScript;
    }
  }
  switch (key) {
    case 'tsx':
      return 'Tsx' as SgLang;
    case 'html':
      return 'Html' as SgLang;
    case 'css':
      return 'Css' as SgLang;
    case 'typescript':
    default:
      return 'TypeScript' as SgLang;
  }
}

const DEGENERATE_META_ONLY_RE = /^[\s;]*(?:\$\$\$|\$)[A-Z0-9_]*[\s;]*$/;

function isDegenerateMetaOnly(pattern: string): boolean {
  return DEGENERATE_META_ONLY_RE.test(pattern.trim());
}

/**
 * Splits a multi-pattern expression separated by top-level `||` (outside strings and brackets)
 * so a single ast-grep rule can match multiple structural variants, e.g.:
 *   `new BehaviorSubject($$$ARGS) || new BehaviorSubject<$T>($$$ARGS)`
 * Keeps logical OR expressions like `$A || $B` intact when splitting would produce degenerate metavariables.
 */
function splitMultiPatterns(rawPattern: string): { parts: string[]; hasEmptyBranch: boolean } {
  const segments: string[] = [];
  let current = '';
  let depthParen = 0;
  let depthBracket = 0;
  let depthBrace = 0;
  let quote: '"' | "'" | '`' | null = null;

  for (let i = 0; i < rawPattern.length; i++) {
    const ch = rawPattern[i];
    const next = rawPattern[i + 1];

    if (quote) {
      current += ch;
      if (ch === '\\' && i + 1 < rawPattern.length) {
        current += next;
        i++;
        continue;
      }
      if (ch === quote) {
        quote = null;
      }
      continue;
    }

    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      current += ch;
      continue;
    }

    if (ch === '(') depthParen++;
    else if (ch === ')' && depthParen > 0) depthParen--;
    else if (ch === '[') depthBracket++;
    else if (ch === ']' && depthBracket > 0) depthBracket--;
    else if (ch === '{') depthBrace++;
    else if (ch === '}' && depthBrace > 0) depthBrace--;

    if (
      depthParen === 0 &&
      depthBracket === 0 &&
      depthBrace === 0 &&
      ch === '|' &&
      next === '|'
    ) {
      segments.push(current.trim());
      current = '';
      i++; // skip second '|'
      continue;
    }

    current += ch;
  }
  segments.push(current.trim());

  if (segments.length <= 1) {
    return { parts: [rawPattern.trim()], hasEmptyBranch: false };
  }

  if (segments.some((s) => s.length === 0)) {
    return { parts: segments, hasEmptyBranch: true };
  }

  // If splitting produced degenerate metavariable-only halves (e.g. `$A || $B`), treat as one JS logical-OR pattern.
  if (segments.some((s) => isDegenerateMetaOnly(s))) {
    return { parts: [rawPattern.trim()], hasEmptyBranch: false };
  }

  return { parts: segments, hasEmptyBranch: false };
}

/**
 * Tree-sitter TypeScript cannot parse multiple statements separated only by spaces inside `{ ... }`
 * (e.g. `effect(() => { $$$BEFORE $SIG.set($$$VAL) $$$AFTER })`).
 * Inserting newlines around block-level `$$$` metavariables makes tree-sitter parse them as valid statements.
 */
function normalizeBlockMetaVars(pattern: string, langKey: AstGrepLanguageKey): string {
  if (langKey !== 'typescript' && langKey !== 'tsx') return pattern;
  if (!pattern.includes('$$$') || !pattern.includes('{')) return pattern;
  return pattern
    .replace(/\{\s*(\$\$\$[A-Z0-9_]*)\s+/g, '{\n$1\n')
    .replace(/\s+(\$\$\$[A-Z0-9_]*)\s*\}/g, '\n$1\n}')
    .replace(/(\$\$\$[A-Z0-9_]*)\s+(?=\$[A-Z0-9_]|\w)/g, '$1\n');
}

function hasBalancedDelimiters(source: string): boolean {
  const stack: string[] = [];
  let quote: '"' | "'" | '`' | null = null;
  const pairs: Record<string, string> = { ')': '(', ']': '[', '}': '{' };

  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (quote) {
      if (ch === '\\' && i + 1 < source.length) {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '(' || ch === '[' || ch === '{') {
      stack.push(ch);
    } else if (ch === ')' || ch === ']' || ch === '}') {
      if (stack.length === 0 || stack[stack.length - 1] !== pairs[ch]) {
        return false;
      }
      stack.pop();
    }
  }
  return quote === null && stack.length === 0;
}

function sampleSourceForLang(langKey: AstGrepLanguageKey): string {
  switch (langKey) {
    case 'html':
      return '<div><span>sample</span></div>';
    case 'css':
      return '.sample { color: red; }';
    case 'tsx':
      return 'export const Sample = () => <div>ok</div>;';
    case 'typescript':
    default:
      return 'const __sample = 1;';
  }
}

export function validateAstGrepPattern(
  pattern: string,
  lang?: ReviewRule['astGrepLanguage'],
): { valid: boolean; error?: string } {
  const trimmed = (pattern ?? '').trim();
  if (!trimmed) {
    return { valid: false, error: 'ast-grep pattern is empty.' };
  }

  const sg = getAstGrepModule();
  if (!sg) {
    return {
      valid: false,
      error: 'Native @ast-grep/napi engine is unavailable in this environment.',
    };
  }

  const { parts, hasEmptyBranch } = splitMultiPatterns(trimmed);
  if (hasEmptyBranch) {
    return {
      valid: false,
      error: 'ast-grep multi-pattern list contains an empty `||` branch.',
    };
  }

  const langKey = inferAstGrepLanguageKey(lang);
  const sgLang = resolveAstGrepLang(langKey);
  const sampleRoot = sg.parse(sgLang, sampleSourceForLang(langKey)).root();

  for (const part of parts) {
    if (!part || isDegenerateMetaOnly(part)) {
      return {
        valid: false,
        error:
          'Pattern cannot be a standalone metavariable catch-all (e.g. `$A` or `$$$`). Include concrete syntax around metavariables.',
      };
    }

    if ((langKey === 'typescript' || langKey === 'tsx') && !hasBalancedDelimiters(part)) {
      return {
        valid: false,
        error: `ast-grep pattern has unbalanced quotes or delimiters: \`${part}\`.`,
      };
    }

    const normalized = normalizeBlockMetaVars(part, langKey);
    try {
      sampleRoot.find(normalized);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { valid: false, error: `Invalid ast-grep pattern: ${msg}` };
    }
  }

  return { valid: true };
}

function applyFixPattern(
  node: SgNode,
  content: string,
  fixPattern: string,
): string | undefined {
  let missingSingleMeta = false;

  const replaced = fixPattern.replace(
    /\$\$\$([A-Z_][A-Z0-9_]*)|\$([A-Z_][A-Z0-9_]*)/g,
    (_full, multiName?: string, singleName?: string) => {
      if (multiName) {
        const nodes = node.getMultipleMatches(multiName);
        if (!nodes || nodes.length === 0) return '';
        const firstIdx = nodes[0].range().start.index;
        const lastIdx = nodes[nodes.length - 1].range().end.index;
        if (firstIdx >= 0 && lastIdx >= firstIdx && lastIdx <= content.length) {
          return content.slice(firstIdx, lastIdx);
        }
        return nodes.map((n) => n.text()).join(' ');
      }
      if (singleName) {
        const matched = node.getMatch(singleName);
        if (!matched) {
          missingSingleMeta = true;
          return '';
        }
        return matched.text();
      }
      return '';
    },
  );

  if (missingSingleMeta) {
    return undefined;
  }
  return replaced;
}

function isEffectSignalSetPattern(subPattern: string): boolean {
  return /\beffect\s*\(/.test(subPattern) && /\.set\s*\(/.test(subPattern);
}

function isEffectSignalWriteRulePattern(parts: string[]): boolean {
  return parts.some(
    (p) => /\beffect\s*\(/.test(p) && /\.(?:set|update)\s*\(/.test(p),
  );
}

const NON_SIGNAL_RECEIVER_RE =
  /^(?:window\.|globalThis\.)?(?:localStorage|sessionStorage|Reflect|document\.cookie)$|\b(?:Map|WeakMap|URLSearchParams|HttpHeaders|FormData|Headers)\s*\(/i;

const NON_SIGNAL_VAR_SUFFIX_RE =
  /(?:^|\.)(?:headers|httpHeaders|params|searchParams|queryParams|formData|localStorage|sessionStorage|weakMap|cacheMap|map)$/i;

function isNonSignalReceiver(sigText: string): boolean {
  const cleaned = sigText.trim();
  if (!cleaned) return true;
  if (NON_SIGNAL_RECEIVER_RE.test(cleaned)) return true;
  if (NON_SIGNAL_VAR_SUFFIX_RE.test(cleaned)) return true;
  return false;
}

/**
 * Checks whether a matched `.set(...)` / `.update(...)` node inside an `effect(...)`
 * is a TRUE synchronous signal write (not inside `untracked(...)` or a nested callback
 * like `setTimeout(() => ...)` / `onCleanup(() => ...)` / `ResizeObserver(() => ...)`),
 * and has a single argument (excluding 2-arg `Map.set(k, v)`, `HttpHeaders.set(k, v)`, etc.).
 */
function isValidSyncEffectSignalWrite(writeNode: SgNode): boolean {
  const sigMatch = writeNode.getMatch('SIG');
  if (sigMatch && isNonSignalReceiver(sigMatch.text())) {
    return false;
  }

  // Enforce single-argument call (Angular WritableSignal.set(val) and .update(fn) always take 1 arg)
  const argsNode = writeNode.field('arguments');
  if (argsNode) {
    const namedArgs = argsNode.children().filter((c) => c.isNamed());
    if (namedArgs.length !== 1) return false;
  }

  // Walk upward to the enclosing `effect(...)` call expression:
  // - Reject if inside `untracked(...)`
  // - Reject if more than 1 function boundary sits between writeNode and `effect(...)`
  //   (the 1 boundary is effect's own callback `effect(() => { ... })`; any inner arrow/fn is an async/cleanup callback).
  let fnBoundaries = 0;
  let cur: SgNode | null = writeNode.parent();
  while (cur) {
    const kind = cur.kind();
    if (
      kind === 'arrow_function' ||
      kind === 'function_expression' ||
      kind === 'function_declaration' ||
      kind === 'method_definition'
    ) {
      fnBoundaries++;
    } else if (kind === 'call_expression') {
      const fnNode = cur.field('function');
      const fnName = fnNode?.text().trim() ?? '';
      if (fnName === 'untracked' || fnName.endsWith('.untracked')) {
        return false;
      }
      if (fnName === 'effect' || fnName.endsWith('.effect')) {
        return fnBoundaries <= 1;
      }
    }
    cur = cur.parent();
  }
  return false;
}

function matchAstGrepDetailed(
  content: string,
  pattern: string,
  lang: ReviewRule['astGrepLanguage'] = 'typescript',
  fixPattern?: string,
): DetailedAstGrepMatch[] {
  const trimmed = (pattern ?? '').trim();
  if (!trimmed || !content) return [];

  const sg = getAstGrepModule();
  if (!sg) return [];

  const langKey = inferAstGrepLanguageKey(lang);
  const sgLang = resolveAstGrepLang(langKey);

  const { parts, hasEmptyBranch } = splitMultiPatterns(trimmed);
  if (hasEmptyBranch) return [];

  const isEffectRule =
    (langKey === 'typescript' || langKey === 'tsx') && isEffectSignalWriteRulePattern(parts);

  const candidatePatterns: string[] = [];
  const seenCandidates = new Set<string>();
  const addCandidate = (p: string): void => {
    if (!p || isDegenerateMetaOnly(p) || seenCandidates.has(p)) return;
    seenCandidates.add(p);
    candidatePatterns.push(p);
  };

  const hasExplicitUpdate = parts.some((p) => /\.update\s*\(/.test(p));

  for (const part of parts) {
    if (isDegenerateMetaOnly(part)) continue;
    // For ng-effect-signal-write, tighten variadic `.set($$$VAL)` to 1-arg `.set($VAL)` so
    // 2-arg `Map.set(k, v)`, `HttpHeaders.set(k, v)`, `URLSearchParams.set(k, v)`, `FormData.set(k, v)` never match!
    const tightenedPart = isEffectRule
      ? part.replace(/\.(set|update)\s*\(\s*\$\$\$([A-Z0-9_]*)\s*\)/g, '.$1($$$2)')
      : part;
    const normalized = normalizeBlockMetaVars(tightenedPart, langKey);
    addCandidate(normalized);
    if (normalized !== tightenedPart) {
      addCandidate(tightenedPart);
    }
    // Automatically catch `.update(` sibling writes inside `effect(() => { ... })` when pattern checks `.set(`
    if (isEffectSignalSetPattern(tightenedPart) && !hasExplicitUpdate) {
      const updateVariant = normalized.replace(/\.set\s*\(/g, '.update(');
      addCandidate(updateVariant);
    }
  }

  if (candidatePatterns.length === 0) return [];

  let root: SgNode;
  try {
    root = sg.parse(sgLang, content).root();
  } catch {
    return [];
  }

  const results: DetailedAstGrepMatch[] = [];
  const seenSpans = new Set<string>();
  const matchedEffectRanges: Array<{ start: number; end: number }> = [];

  const recordNode = (node: SgNode, allowFix: boolean, focusLine?: number): void => {
    const range = node.range();
    const startLine = range.start.line + 1;
    const endLine = range.end.line + 1;
    const spanKey = `${startLine}:${range.start.column}-${endLine}:${range.end.column}`;
    if (seenSpans.has(spanKey)) return;
    seenSpans.add(spanKey);

    const replacement =
      allowFix && fixPattern?.trim()
        ? applyFixPattern(node, content, fixPattern)
        : undefined;

    results.push({
      startLine,
      endLine,
      startColumn: range.start.column,
      endColumn: range.end.column,
      text: node.text(),
      ...(replacement !== undefined ? { replacement } : {}),
      ...(focusLine !== undefined ? { focusLine } : {}),
    });
  };

  for (const cand of candidatePatterns) {
    let nodes: SgNode[];
    try {
      nodes = root.findAll(cand);
    } catch {
      continue;
    }
    for (const node of nodes) {
      let focusLine: number | undefined;
      if (isEffectRule) {
        const sigMatch = node.getMatch('SIG');
        if (sigMatch) {
          if (isNonSignalReceiver(sigMatch.text())) continue;
          // Find the exact `.set()`/`.update()` call node inside this matched `effect(...)`
          const innerWrites = node.findAll({
            rule: {
              any: [{ pattern: '$SIG.set($VAL)' }, { pattern: '$SIG.update($VAL)' }],
            },
          });
          const validInner = innerWrites.find((w) => isValidSyncEffectSignalWrite(w));
          if (!validInner) continue;
          focusLine = validInner.range().start.line + 1;
        }
        const r = node.range();
        matchedEffectRanges.push({ start: r.start.index, end: r.end.index });
      }
      recordNode(node, true, focusLine);
    }
  }

  // Fallback for `ng-effect-signal-write` (nested blocks like `if (...) { sig.set(...) }` or 2-arg `effect(..., opts)`)
  if (isEffectRule) {
    try {
      const nestedWrites = root.findAll({
        rule: {
          any: [{ pattern: '$SIG.set($VAL)' }, { pattern: '$SIG.update($VAL)' }],
          inside: {
            pattern: 'effect($$$ARGS)',
            stopBy: 'end',
          },
        },
      });
      for (const writeNode of nestedWrites) {
        if (!isValidSyncEffectSignalWrite(writeNode)) continue;
        const wr = writeNode.range();
        const alreadyCovered = matchedEffectRanges.some(
          (er) => wr.start.index >= er.start && wr.end.index <= er.end,
        );
        if (!alreadyCovered) {
          recordNode(writeNode, false, wr.start.line + 1);
        }
      }
    } catch {
      // ignore relational fallback error
    }
  }

  results.sort((a, b) => a.startLine - b.startLine || a.startColumn - b.startColumn);
  return results;
}

export function matchAstGrepInContent(
  content: string,
  pattern: string,
  lang: ReviewRule['astGrepLanguage'] = 'typescript',
  fixPattern?: string,
): AstGrepMatch[] {
  return matchAstGrepDetailed(content, pattern, lang, fixPattern).map((m) => ({
    startLine: m.startLine,
    endLine: m.endLine,
    text: m.text,
    ...(m.replacement !== undefined ? { replacement: m.replacement } : {}),
  }));
}

function getAddedLineSet(file: ParsedFileDiff): Set<number> {
  const lines = new Set<number>();
  for (const hunk of file.hunks) {
    for (const dl of hunk.lines) {
      if (dl.type === 'add' && dl.newLineNumber !== null) {
        lines.add(dl.newLineNumber);
      }
    }
  }
  return lines;
}

function firstAddedLineInRange(
  startLine: number,
  endLine: number,
  addedLines: Set<number>,
): number | null {
  for (let ln = startLine; ln <= endLine; ln++) {
    if (addedLines.has(ln)) return ln;
  }
  return null;
}

function isRangeInsideSingleHunk(
  file: ParsedFileDiff,
  startLine: number,
  endLine: number,
): boolean {
  if (file.status === 'added') return true;
  for (const hunk of file.hunks) {
    let minNew = Infinity;
    let maxNew = -Infinity;
    for (const dl of hunk.lines) {
      if (dl.newLineNumber !== null) {
        if (dl.newLineNumber < minNew) minNew = dl.newLineNumber;
        if (dl.newLineNumber > maxNew) maxNew = dl.newLineNumber;
      }
    }
    if (startLine >= minNew && endLine <= maxNew) {
      return true;
    }
  }
  return false;
}

function buildFullLinesReplacement(
  contentLines: string[],
  match: DetailedAstGrepMatch,
): string | undefined {
  if (match.replacement === undefined) return undefined;
  const startRaw = contentLines[match.startLine - 1];
  const endRaw = contentLines[match.endLine - 1];
  if (startRaw === undefined || endRaw === undefined) return undefined;
  const prefix = startRaw.slice(0, match.startColumn);
  const suffix = endRaw.slice(match.endColumn);
  return `${prefix}${match.replacement}${suffix}`;
}

export async function runAstGrepRules(
  files: ParsedFileDiff[],
  rules: ReviewRule[],
  runId: string,
  unitByFile: Map<string, string>,
): Promise<Finding[]> {
  const astGrepRules = rules.filter(
    (r) => r.enabled && r.engine === 'ast-grep' && Boolean(r.pattern?.trim()),
  );
  if (astGrepRules.length === 0) return [];

  if (!getAstGrepModule()) return [];

  const findings: Finding[] = [];
  const filesByPath = new Map<string, ParsedFileDiff>();

  for (const file of files) {
    const normPath = file.path.replace(/\\/g, '/').replace(/^\.\//, '');
    filesByPath.set(normPath, file);
    filesByPath.set(file.path, file);

    if (file.isNoise || file.isBinary || file.status === 'deleted') continue;
    if (typeof file.newContent !== 'string' || file.newContent.length === 0) continue;

    const unitId = unitByFile.get(file.path) ?? unitByFile.get(normPath) ?? 'ungrouped';
    const addedLines = getAddedLineSet(file);
    const contentLines = file.newContent.split('\n').map((l) => l.replace(/\r$/, ''));

    for (const rule of astGrepRules) {
      if (!matchesRuleGlobs(normPath, rule.globs ?? [], rule.excludeGlobs)) continue;

      const langKey = inferAstGrepLanguageKey(rule.astGrepLanguage, normPath);
      const matches = matchAstGrepDetailed(
        file.newContent,
        rule.pattern!,
        langKey,
        rule.fixPattern,
      );

      let emittedForRule = 0;
      for (const match of matches) {
        if (emittedForRule >= MAX_FINDINGS_PER_RULE_PER_FILE) break;

        // Anchor multiline matches strictly inside the file's diff hunks on modified files (S2-C4-NEW-08)
        let anchorLine = match.startLine;
        let anchorEndLine = match.endLine;

        if (file.status !== 'added') {
          if (match.focusLine !== undefined) {
            if (!addedLines.has(match.focusLine) && !addedLines.has(match.startLine)) {
              continue;
            }
            anchorLine = addedLines.has(match.focusLine) ? match.focusLine : match.startLine;
            anchorEndLine = anchorLine;
          } else {
            const firstAdded = firstAddedLineInRange(match.startLine, match.endLine, addedLines);
            if (firstAdded === null) continue;
            if (!addedLines.has(match.startLine)) {
              anchorLine = firstAdded;
              if (!isRangeInsideSingleHunk(file, match.startLine, match.endLine)) {
                anchorEndLine = firstAdded;
              }
            }
          }
        }

        const fullLinesReplacement = isRangeInsideSingleHunk(file, match.startLine, match.endLine)
          ? buildFullLinesReplacement(contentLines, match)
          : undefined;
        const githubSuggestion: Finding['githubSuggestion'] | undefined =
          fullLinesReplacement !== undefined
            ? {
                startLine: match.startLine,
                endLine: match.endLine,
                replacement: fullLinesReplacement,
              }
            : undefined;

        const rawSnippet = match.text.trim();
        const codeSnippet =
          rawSnippet.length > 320 ? `${rawSnippet.slice(0, 317)}...` : rawSnippet;
        const firstLineEvidence =
          rawSnippet
            .split('\n')
            .map((l) => l.trim())
            .find((l) => l.length > 0) ?? codeSnippet;

        const suggestion =
          match.replacement !== undefined
            ? `Gợi ý thay thế tự động:\n\`\`\`\n${match.replacement}\n\`\`\``
            : rule.goodExample
              ? `Gợi ý sửa theo chuẩn:\n\`\`\`\n${rule.goodExample}\n\`\`\``
              : undefined;

        findings.push({
          id: `ast-grep-${rule.id}-${runId}-${normPath}-${anchorLine}-${emittedForRule}`,
          runId,
          unitId,
          filePath: normPath,
          line: anchorLine,
          ...(anchorEndLine > anchorLine ? { endLine: anchorEndLine } : {}),
          side: 'RIGHT',
          category: rule.category,
          severity: rule.severity,
          source: 'ast-100',
          ruleId: rule.id,
          ruleName: rule.name,
          title: rule.name,
          message: rule.description,
          ...(suggestion ? { suggestion } : {}),
          codeSnippet,
          evidenceQuote: firstLineEvidence,
          decision: 'pending',
          verified: true,
          confidence: 1.0,
          ...(rule.mode === 'shadow' ? { shadow: true } : {}),
          ...(githubSuggestion ? { githubSuggestion } : {}),
        });

        emittedForRule++;
      }
    }
  }

  return stripInlineIgnoredFindings(findings, filesByPath);
}
