import { createRuleProject, type RuleProject, type RuleContext } from './rule-project.js';
import { createRequire } from 'node:module';
import type { Lang as SgLang, SgNode, parse as sgParse } from '@ast-grep/napi';
import type { Finding, ParsedFileDiff, RepoDNA, ReviewRule } from '@prism/shared';
import { matchesRuleGlobs, isLineIgnoredInRawLines } from '../rules/loader.js';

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
  focusLine?: number;
}

interface DetailedAstGrepMatch extends AstGrepMatch {
  startIndex: number;
  endIndex: number;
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

export function isSupportedAstGrepFile(filePath?: string): boolean {
  return !filePath || /\.(?:[cm]?[jt]sx?|html?|s?css|sass|less)$/i.test(filePath.trim());
}

export function inferAstGrepLanguageKey(
  explicit?: ReviewRule['astGrepLanguage'],
  filePath?: string,
): AstGrepLanguageKey {
  if (explicit === 'typescript' && /\.[jt]sx$/i.test(filePath ?? '')) return 'tsx';
  if (
    explicit === 'typescript' ||
    explicit === 'javascript' ||
    explicit === 'tsx' ||
    explicit === 'html' ||
    explicit === 'css'
  ) {
    return explicit;
  }
  const lower = (filePath ?? '').toLowerCase();
  if (lower.endsWith('.tsx') || lower.endsWith('.jsx')) return 'tsx';
  if (lower.endsWith('.js') || lower.endsWith('.mjs') || lower.endsWith('.cjs')) {
    return 'javascript';
  }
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
      case 'javascript':
        return sg.Lang.JavaScript;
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
    case 'javascript':
      return 'JavaScript' as SgLang;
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
  if (langKey !== 'typescript' && langKey !== 'javascript' && langKey !== 'tsx') return pattern;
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
    case 'javascript':
      return 'const __sample = 1;';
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

    if (
      (langKey === 'typescript' || langKey === 'javascript' || langKey === 'tsx') &&
      !hasBalancedDelimiters(part)
    ) {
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
  /^(?:window\.|globalThis\.)?(?:localStorage|sessionStorage|Reflect|document\.cookie)$|\b(?:Map|WeakMap|Set|WeakSet|URLSearchParams|HttpHeaders|FormData|Headers|Chart|Uint8Array|Uint16Array|Uint32Array|Int8Array|Int16Array|Int32Array|Float32Array|Float64Array|Uint8ClampedArray|BigInt64Array|BigUint64Array|FormControl|FormGroup|FormArray|DataView)\s*\(/i;

const NON_SIGNAL_VAR_SUFFIX_RE =
  /(?:^|\.)(?:headers|httpHeaders|params|searchParams|queryParams|formData|localStorage|sessionStorage|weakMap|cacheMap|map|set|weakSet|registry|chart|chartInstance|myChart|canvas|renderer|buf|buffer|typedArr|typedArray|bytes|uint8|uint8Array|uint16Array|uint32Array|int8Array|int16Array|int32Array|float32Array|float64Array|dataView|arrayBuffer|form|formGroup|formControl|control|cookie|cookies|storage|cache|editor|grid|gridApi|table|tooltip|popover|popper|viewport|scroller|controls|orbitControls|mixer|scene|camera)$/i;

const NON_SIGNAL_LITERAL_ARG_KINDS = new Set([
  'string',
  'template_string',
  'number',
  'true',
  'false',
  'null',
  'undefined',
  'object',
  'array',
]);

const NON_SIGNAL_DECL_NEW_RE =
  /\b(?:const|let|var|private|protected|public|readonly)\s+(?:readonly\s+)?([a-zA-Z_$][\w$]*)\s*(?::[^=;\n]+)?=\s*new\s+(?:Uint8Array|Uint16Array|Uint32Array|Int8Array|Int16Array|Int32Array|Float32Array|Float64Array|Uint8ClampedArray|BigInt64Array|BigUint64Array|Map|WeakMap|Set|WeakSet|Chart|FormControl|FormGroup|FormArray|HttpHeaders|URLSearchParams|FormData|Headers|DataView|ArrayBuffer|[A-Z]\w*Registry)\b/g;

const NON_SIGNAL_DECL_TYPE_RE =
  /\b(?:const|let|var|private|protected|public|readonly)\s+(?:readonly\s+)?([a-zA-Z_$][\w$]*)\s*:\s*(?:Uint8Array|Uint16Array|Uint32Array|Int8Array|Int16Array|Int32Array|Float32Array|Float64Array|Uint8ClampedArray|BigInt64Array|BigUint64Array|Map|WeakMap|Set|WeakSet|Chart|FormControl|FormGroup|FormArray|HttpHeaders|URLSearchParams|FormData|Headers|DataView|ArrayBuffer|[A-Z]\w*Registry)\b/g;

function collectNonSignalIdentifiers(content: string): Set<string> {
  const ids = new Set<string>();
  for (const re of [NON_SIGNAL_DECL_NEW_RE, NON_SIGNAL_DECL_TYPE_RE]) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(content)) !== null) {
      if (m[1]) ids.add(m[1]);
    }
  }
  return ids;
}

function isNonSignalReceiver(sigText: string, nonSignalIds?: Set<string>): boolean {
  const cleaned = sigText.trim().replace(/\?$/, '').trim();
  if (!cleaned) return true;
  if (NON_SIGNAL_RECEIVER_RE.test(cleaned)) return true;
  if (NON_SIGNAL_VAR_SUFFIX_RE.test(cleaned)) return true;
  if (nonSignalIds && nonSignalIds.size > 0) {
    const lastSegment = cleaned.split('.').pop()?.replace(/\?$/, '').trim() ?? '';
    if (lastSegment && nonSignalIds.has(lastSegment)) {
      return true;
    }
  }
  return false;
}

function getCallMethodName(callNode: SgNode): string | null {
  const fnNode = callNode.field('function');
  if (!fnNode) return null;
  const prop = fnNode.field('property');
  if (prop) return prop.text().trim();
  const text = fnNode.text().trim();
  const m = text.match(/(?:\?\.|\.)([a-zA-Z_$][\w$]*)$/);
  return m ? m[1] : null;
}

const EFFECT_SIDE_EFFECT_GUARD_RE =
  /\b(?:onCleanup|setTimeout|setInterval|clearTimeout|clearInterval|requestAnimationFrame|cancelAnimationFrame|addEventListener|removeEventListener)\s*\(|\bnew\s+(?:ResizeObserver|IntersectionObserver|MutationObserver|AbortController|WebSocket|EventSource)\b|\.(?:scrollIntoView|scrollTo|focus|blur|play|pause|showModal|animate)\s*\(/;

/**
 * Checks whether a matched `.set(...)` / `.update(...)` (including optional chaining `?.set` / `?.update`)
 * node inside an `effect(...)` is a TRUE synchronous signal write (not inside `untracked(...)` or a nested callback
 * like `setTimeout(() => ...)` / `onCleanup(() => ...)` / `ResizeObserver(() => ...)`),
 * NOT inside a genuine side-effect orchestrator effect (timers, cleanup hooks, observers, DOM animations),
 * and has a single valid argument (excluding 2-arg `Map.set(k, v)`, `HttpHeaders.set(k, v)`,
 * non-function `.update('none')` like Chart.js, and known non-signal receivers).
 */
function isValidSyncEffectSignalWrite(
  writeNode: SgNode,
  nonSignalIds?: Set<string>,
  angular?: ReturnType<RuleProject['angular']>,
): boolean {
  const receiver = angular?.receiver(writeNode.range().start.index);
  if (receiver === 'other') return false;
  const sigMatch = writeNode.getMatch('SIG');
  if (!receiver && sigMatch && isNonSignalReceiver(sigMatch.text(), nonSignalIds)) {
    return false;
  }

  // Enforce single-argument call (Angular WritableSignal.set(val) and .update(fn) always take 1 arg)
  const argsNode = writeNode.field('arguments');
  if (argsNode) {
    const namedArgs = argsNode.children().filter((c) => c.isNamed());
    if (namedArgs.length !== 1) return false;
    // Angular WritableSignal.update(fn) ALWAYS takes a callback function, never a literal like chart.update('none')
    const methodName = getCallMethodName(writeNode);
    if (methodName === 'update' && NON_SIGNAL_LITERAL_ARG_KINDS.has(String(namedArgs[0].kind()))) {
      return false;
    }
  }

  // Walk upward to the enclosing `effect(...)` call expression:
  // - Reject if inside `untracked(...)`
  // - Reject if more than 1 function boundary sits between writeNode and `effect(...)`
  //   (the 1 boundary is effect's own callback `effect(() => { ... })`; any inner arrow/fn is an async/cleanup callback).
  // - Reject if the enclosing `effect(...)` manages genuine async/DOM/observer/cleanup side-effects
  //   (e.g. `onCleanup`, `setInterval`, `setTimeout`, `requestAnimationFrame`, `ResizeObserver`) — those cannot be replaced by `computed()`.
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
      const fnName = angular?.binding(cur.range().start.index) ?? fnNode?.text().trim() ?? '';
      if (fnName === 'untracked' || fnName.endsWith('.untracked')) {
        return false;
      }
      if (fnName === 'effect' || fnName.endsWith('.effect')) {
        if (fnBoundaries > 1) return false;
        if (EFFECT_SIDE_EFFECT_GUARD_RE.test(cur.text())) {
          return false;
        }
        return true;
      }
    }
    cur = cur.parent();
  }
  return false;
}

export function matchAstGrepDetailed(
  content: string,
  pattern: string,
  lang: ReviewRule['astGrepLanguage'] = 'typescript',
  fixPattern?: string,
  warn?: (message: string) => void,
  roots?: Map<AstGrepLanguageKey, SgNode>,
  project?: RuleProject,
  filePath?: string,
): DetailedAstGrepMatch[] {
  const trimmed = (pattern ?? '').trim();
  if (!trimmed || !content) return [];

  const sg = getAstGrepModule();
  if (!sg) {
    warn?.('Thiếu @ast-grep/napi');
    return [];
  }

  const langKey = inferAstGrepLanguageKey(lang);
  const sgLang = resolveAstGrepLang(langKey);

  const { parts, hasEmptyBranch } = splitMultiPatterns(trimmed);
  if (hasEmptyBranch) return [];

  const isEffectRule =
    (langKey === 'typescript' || langKey === 'javascript' || langKey === 'tsx') &&
    isEffectSignalWriteRulePattern(parts);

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
    root = roots?.get(langKey) ?? sg.parse(sgLang, content).root();
    roots?.set(langKey, root);
  } catch {
    warn?.('Không đọc được AST');
    return [];
  }

  const checkEffects = isEffectRule && /\b(?:set|update)\b/.test(content);
  const virtualPath = filePath ?? ('sample.' + (langKey === 'tsx' ? 'tsx' : 'ts'));
  const local = checkEffects && !project ? createRuleProject([{ path: virtualPath, newContent: content }]) : undefined;
  const angular = checkEffects ? (project ?? local)?.angular(virtualPath) : undefined;
  const nonSignalIds = isEffectRule ? collectNonSignalIdentifiers(content) : undefined;
  const effectWriteAnyPatterns = [
    { pattern: '$SIG.set($VAL)' },
    { pattern: '$SIG.update($VAL)' },
    { pattern: '$SIG?.set($VAL)' },
    { pattern: '$SIG?.update($VAL)' },
  ];

  const results: DetailedAstGrepMatch[] = [];
  const seenSpans = new Set<string>();
  const matchedWriteSpans = new Set<string>();

  const recordNode = (node: SgNode, allowFix: boolean, focusLine?: number): void => {
    const range = node.range();
    const startLine = range.start.line + 1;
    const endLine = range.end.line + 1;
    const spanKey = `${startLine}:${range.start.column}-${endLine}:${range.end.column}${focusLine !== undefined ? `@${focusLine}` : ''}`;
    if (seenSpans.has(spanKey)) return;
    seenSpans.add(spanKey);

    const replacement =
      allowFix && fixPattern?.trim()
        ? applyFixPattern(node, content, fixPattern)
        : undefined;

    results.push({
      startLine,
      endLine,
      startIndex: range.start.index,
      endIndex: range.end.index,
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
      warn?.('Không chạy được pattern');
      continue;
    }
    // An unbound variadic capture looks identical to a valid empty argument list.
    const captures = new Set(cand.match(/[$]{3}[A-Z_][A-Z0-9_]*/g));
    const allowFix = (fixPattern?.match(/[$]{3}[A-Z_][A-Z0-9_]*/g) ?? [])
      .every(name => captures.has(name));
    for (const node of nodes) {
      if (isEffectRule) {
        // Find ALL valid `.set()`/`.update()`/`?.set()`/`?.update()` writes inside this `effect(...)`
        // so adding a new `.set()` inside an existing `effect()` on a modified file is never masked!
        const innerWrites = node.findAll({
          rule: {
            any: effectWriteAnyPatterns,
          },
        });
        const validWrites = innerWrites.filter((w) =>
          isValidSyncEffectSignalWrite(w, nonSignalIds, angular),
        );
        if (validWrites.length === 0) continue;

        for (const w of validWrites) {
          const wr = w.range();
          const writeKey = `${wr.start.index}-${wr.end.index}`;
          if (matchedWriteSpans.has(writeKey)) continue;
          matchedWriteSpans.add(writeKey);
          recordNode(node, allowFix, wr.start.line + 1);
        }
        continue;
      }
      recordNode(node, allowFix);
    }
  }

  // Fallback for `ng-effect-signal-write` (nested blocks like `if (...) { sig.set(...) }`,
  // optional chaining `this.maybeSig?.set(...)`, or 2-arg `effect(..., opts)`)
  if (checkEffects) {
    try {
      const nestedWrites = root.findAll({
        rule: {
          any: effectWriteAnyPatterns,
        },
      });
      for (const writeNode of nestedWrites) {
        if (!isValidSyncEffectSignalWrite(writeNode, nonSignalIds, angular)) continue;
        const wr = writeNode.range();
        const writeKey = `${wr.start.index}-${wr.end.index}`;
        if (!matchedWriteSpans.has(writeKey)) {
          matchedWriteSpans.add(writeKey);
          recordNode(writeNode, false, wr.start.line + 1);
        }
      }
    } catch {
      warn?.('Không kiểm tra được Angular effect');
    }
  }

  local?.dispose();
  results.sort(
    (a, b) =>
      (a.focusLine ?? a.startLine) - (b.focusLine ?? b.startLine) ||
      a.startLine - b.startLine ||
      a.startColumn - b.startColumn,
  );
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
    ...(m.focusLine !== undefined ? { focusLine: m.focusLine } : {}),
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

export function astAnchor(match: AstGrepMatch, added: Set<number>, newFile: boolean): number | null {
  const focus = match.focusLine ?? match.startLine;
  if (newFile || added.has(focus)) return focus;
  if (match.focusLine !== undefined) return added.has(match.startLine) ? match.startLine : null;
  return firstAddedLineInRange(match.startLine, match.endLine, added);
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
  dna?: RepoDNA,
  warn: (message: string) => void = console.warn,
  context?: RuleContext,
): Promise<Finding[]> {
  const astGrepRules = rules.filter(
    (r) => r.enabled && r.engine === 'ast-grep',
  );
  if (astGrepRules.length === 0) return [];

  if (!getAstGrepModule()) {
    warn('Thiếu @ast-grep/napi, đã bỏ qua toàn bộ rule ast-grep.');
    return [];
  }
  const validRules = astGrepRules.filter(rule => {
    const result = validateAstGrepPattern(rule.pattern ?? '', rule.astGrepLanguage);
    if (!result.valid) warn(rule.id + ': ' + result.error);
    return result.valid;
  });

  const project = createRuleProject(files.filter(file => !file.isNoise && !file.isBinary && file.status !== 'deleted'), context, warn);
  const findings: Finding[] = [];
  const angularMajorVersion = dna?.goldenPatterns.angularMajorVersion;

  for (const file of files) {
    const normPath = file.path.replace(/\\/g, '/').replace(/^\.\//, '');

    if (file.isNoise || file.isBinary || file.status === 'deleted') continue;
    if (typeof file.newContent !== 'string') {
      if (file.additions && isSupportedAstGrepFile(normPath) &&
          validRules.some(r => matchesRuleGlobs(normPath, r.globs, r.excludeGlobs))) {
        warn(normPath + ' · Thiếu nội dung file để phân tích AST');
      }
      continue;
    }
    if (!file.newContent.length) continue;
    // Skip non-JS/TS/HTML/CSS files so Java/Python/Go/Dart/etc. are never mis-parsed as TypeScript
    if (!isSupportedAstGrepFile(normPath)) continue;

    const unitId = unitByFile.get(file.path) ?? unitByFile.get(normPath) ?? 'ungrouped';
    const addedLines = getAddedLineSet(file);
    const contentLines = file.newContent.split('\n').map((l) => l.replace(/\r$/, ''));

    const roots = new Map<AstGrepLanguageKey, SgNode>();
    for (const rule of validRules) {
      if (!matchesRuleGlobs(normPath, rule.globs ?? [], rule.excludeGlobs)) continue;

      const langKey = inferAstGrepLanguageKey(rule.astGrepLanguage, normPath);
      const matches = matchAstGrepDetailed(
        file.newContent,
        rule.pattern!,
        langKey,
        rule.fixPattern,
        message => warn(`${normPath} · ${rule.id} · ${message}`),
        roots,
        project,
        normPath,
      );

      let emittedForRule = 0;
      for (const match of matches) {
        if (emittedForRule >= MAX_FINDINGS_PER_RULE_PER_FILE) break;

        // Anchor multiline matches consistently on `focusLine` (both added & modified files)
        // so `// prism-ignore-next-line` directly above `.set()`/`.update()` works identically everywhere!
        const anchorLine = astAnchor(match, addedLines, file.status === 'added');
        if (anchorLine === null) continue;
        const anchorEndLine = match.focusLine !== undefined ||
          !isRangeInsideSingleHunk(file, match.startLine, match.endLine) ? anchorLine : match.endLine;

        const getLine = (line: number) => contentLines[line - 1];
        if (isLineIgnoredInRawLines(getLine, anchorLine, rule.id)) continue;
        if (match.focusLine && isLineIgnoredInRawLines(getLine, match.startLine, rule.id)) continue;

        // Check only findings on changed lines, after the per-file cap.
        if (match.replacement !== undefined) {
          try {
            if (!project.verify(normPath, match.startIndex, match.endIndex, match.replacement)) {
              match.replacement = undefined;
            }
          } catch {
            warn(normPath + ' · Không kiểm chứng được bản sửa tự động');
            match.replacement = undefined;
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

        // Calibrate `ng-effect-signal-write` messaging on Angular 19+ where `NG0600` was removed
        let message = rule.description;
        let effectiveSeverity = rule.severity;
        if (
          rule.id === 'ng-effect-signal-write' &&
          angularMajorVersion !== undefined &&
          angularMajorVersion >= 19
        ) {
          if (/NG0600|allowSignalWrites/i.test(message)) {
            message = `Ghi trực tiếp Signal (.set()/.update()) trong effect() trên Angular ${angularMajorVersion} không còn ném NG0600, nhưng nếu chỉ để đồng bộ trạng thái dẫn xuất nên thay bằng computed() hoặc linkedSignal() để mã nguồn khai báo rõ ràng và tránh chạy effect dư thừa.`;
          }
          if (effectiveSeverity === 'high') {
            effectiveSeverity = 'medium';
          }
        }

        findings.push({
          id: `ast-grep-${rule.id}-${runId}-${normPath}-${anchorLine}-${emittedForRule}`,
          runId,
          unitId,
          filePath: normPath,
          line: anchorLine,
          ...(anchorEndLine > anchorLine ? { endLine: anchorEndLine } : {}),
          side: 'RIGHT',
          category: rule.category,
          severity: effectiveSeverity,
          source: 'ast-100',
          ruleId: rule.id,
          ruleName: rule.name,
          title: rule.name,
          message,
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

  project.dispose();
  return findings;
}
