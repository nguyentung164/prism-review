import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  AppliedLocalPatchSummary,
  DiffHunk,
  Finding,
  ParsedFileDiff,
  ReviewRun,
  SelfHealingProposal,
  SelfHealingReport,
  SelfHealingStrategy,
} from '@prism/shared';
import { applyFindingFixToLocalFile } from '../rules/local-patch.js';

// ============================================================================
// Autify-Style Multi-Signal Selector Self-Healing Engine
// ============================================================================

type AnchorKind =
  | 'data-testid'
  | 'data-cy'
  | 'data-test'
  | 'id'
  | 'aria-label'
  | 'placeholder'
  | 'class'
  | 'visible-text';

interface ExtractedAnchor {
  kind: AnchorKind;
  value: string;
  attrName?: string;
  tagName?: string;
  filePath: string;
  hunkIndex: number;
  lineIndexInHunk: number;
  lineNumber: number;
  rawLine: string;
}

interface AnchorRename {
  oldAnchor: ExtractedAnchor;
  newAnchor: ExtractedAnchor;
  strategy: SelfHealingStrategy;
  confidence: number;
  similarity: number;
  sameReplacementBlock: boolean;
  sameTag: boolean;
}

interface SpecFileContent {
  relativePath: string;
  content: string;
}

const MAX_SPEC_FILES = 200;
const MIN_LEXICAL_SIMILARITY = 0.30;

const DESTRUCTIVE_NEGATIVE_ACTION_TOKENS = new Set([
  'delete',
  'del',
  'remove',
  'destroy',
  'drop',
  'purge',
  'erase',
  'trash',
  'revoke',
  'ban',
  'block',
  'cancel',
  'abort',
  'close',
  'dismiss',
  'reject',
  'decline',
  'deny',
  'discard',
  'reset',
  'clear',
  'undo',
  'logout',
  'signout',
  'unsubscribe',
  'disable',
  'deactivate',
  'archive',
  'danger',
  'refund',
  'chargeback',
  'void',
  'unpublish',
  'revert',
]);

const CONSTRUCTIVE_POSITIVE_ACTION_TOKENS = new Set([
  'submit',
  'save',
  'confirm',
  'approve',
  'accept',
  'create',
  'add',
  'new',
  'insert',
  'apply',
  'send',
  'post',
  'publish',
  'place',
  'pay',
  'checkout',
  'purchase',
  'buy',
  'export',
  'download',
  'import',
  'upload',
  'print',
  'share',
  'copy',
  'edit',
  'update',
  'login',
  'signin',
  'signup',
  'register',
  'subscribe',
  'enable',
  'activate',
  'restore',
  'continue',
  'proceed',
  'next',
  'finish',
  'complete',
  'ok',
  'yes',
]);

const CONFLICTING_ACTION_GROUPS: ReadonlyArray<[ReadonlySet<string>, ReadonlySet<string>]> = [
  [new Set(['prev', 'previous', 'back']), new Set(['next', 'forward'])],
  [new Set(['import', 'upload']), new Set(['export', 'download'])],
  [new Set(['expand', 'open', 'show']), new Set(['collapse', 'close', 'hide'])],
  [new Set(['start', 'play', 'resume']), new Set(['stop', 'pause'])],
  [new Set(['lock']), new Set(['unlock'])],
  [new Set(['increment', 'increase', 'plus', 'up']), new Set(['decrement', 'decrease', 'minus', 'down'])],
  [new Set(['yes', 'true']), new Set(['no', 'false'])],
  [new Set(['approve', 'allow', 'accept']), new Set(['reject', 'deny', 'decline', 'block'])],
  [new Set(['login', 'signin']), new Set(['logout', 'signout'])],
  [new Set(['pay', 'charge', 'purchase', 'buy', 'checkout']), new Set(['refund', 'chargeback', 'void', 'cancel'])],
  [new Set(['export', 'download']), new Set(['edit', 'update', 'modify', 'delete', 'remove', 'create', 'add', 'print', 'share'])],
  [new Set(['edit', 'update', 'modify']), new Set(['delete', 'remove', 'copy', 'clone', 'duplicate', 'share', 'print'])],
  [new Set(['view', 'read', 'preview', 'inspect']), new Set(['edit', 'update', 'modify', 'delete', 'remove', 'create', 'export', 'download'])],
  [new Set(['publish']), new Set(['unpublish', 'draft', 'archive'])],
  [new Set(['create', 'add']), new Set(['edit', 'update', 'modify', 'delete', 'remove', 'export', 'download'])],
];

const STRUCTURAL_IDENTIFIER_STOPWORDS = new Set([
  'btn',
  'button',
  'link',
  'input',
  'field',
  'el',
  'element',
  'icon',
  'label',
  'action',
  'ctrl',
  'control',
  'wrapper',
  'container',
  'box',
  'card',
  'old',
  'new',
  'legacy',
  'primary',
  'secondary',
  'cta',
  'trigger',
]);

const KNOWN_SYNONYM_GROUPS: ReadonlyArray<ReadonlySet<string>> = [
  new Set(['submit', 'confirm', 'save', 'apply', 'ok', 'checkout', 'order', 'pay', 'purchase', 'place', 'complete', 'finish']),
  new Set(['login', 'signin', 'auth']),
  new Set(['logout', 'signout']),
  new Set(['search', 'find', 'query', 'lookup']),
  new Set(['delete', 'remove', 'trash', 'destroy', 'del']),
  new Set(['cancel', 'abort', 'dismiss', 'close']),
  new Set(['edit', 'modify', 'update', 'change']),
  new Set(['export', 'download']),
  new Set(['import', 'upload']),
  new Set(['create', 'add', 'insert']),
  new Set(['promo', 'coupon', 'voucher', 'discount']),
];

function extractNumericIndexSignatures(tokens: string[]): {
  standaloneDigits: Set<string>;
  indexedPrefixes: Map<string, Set<string>>;
} {
  const standaloneDigits = new Set<string>();
  const indexedPrefixes = new Map<string, Set<string>>();

  for (const tok of tokens) {
    if (/^\d+$/.test(tok)) {
      standaloneDigits.add(tok);
      continue;
    }
    // Match `tab1`, `step2`, `item3`, etc. while explicitly excluding version suffixes like `v1`/`v2`
    const m = tok.match(/^(?!v\d+$)([a-z]{2,})(\d+)$/);
    if (m) {
      const prefix = m[1];
      const num = m[2];
      let set = indexedPrefixes.get(prefix);
      if (!set) {
        set = new Set<string>();
        indexedPrefixes.set(prefix, set);
      }
      set.add(num);
    }
  }

  return { standaloneDigits, indexedPrefixes };
}

function hasNumberedIndexConflict(tokensAList: string[], tokensBList: string[]): boolean {
  const sigA = extractNumericIndexSignatures(tokensAList);
  const sigB = extractNumericIndexSignatures(tokensBList);

  if (sigA.standaloneDigits.size > 0 && sigB.standaloneDigits.size > 0) {
    if (sigA.standaloneDigits.size !== sigB.standaloneDigits.size) return true;
    for (const num of sigA.standaloneDigits) {
      if (!sigB.standaloneDigits.has(num)) return true;
    }
  }

  for (const [prefix, numsA] of sigA.indexedPrefixes) {
    const numsB = sigB.indexedPrefixes.get(prefix);
    if (!numsB) continue;
    if (numsA.size !== numsB.size) return true;
    for (const num of numsA) {
      if (!numsB.has(num)) return true;
    }
  }

  return false;
}

/**
 * Returns true when two selector identifiers / labels express conflicting user actions
 * (e.g. `delete-account-btn` vs `export-csv-btn`, `pay-btn` vs `refund-btn`, `export-btn` vs `edit-btn`,
 * `submit-order-btn` vs `cancel-order-btn`, or numbered sibling indices `tab-1` vs `tab-2`),
 * so self-healing will NEVER auto-match or auto-patch across opposite action semantics or sibling items.
 */
export function hasSemanticActionConflict(a: string, b: string): boolean {
  const tokensAList = tokenizeIdentifier(a);
  const tokensBList = tokenizeIdentifier(b);
  const tokensA = new Set(tokensAList);
  const tokensB = new Set(tokensBList);
  if (tokensA.size === 0 || tokensB.size === 0) return false;

  if (hasNumberedIndexConflict(tokensAList, tokensBList)) {
    return true;
  }

  const hasAny = (set: Set<string>, dict: ReadonlySet<string>): boolean => {
    for (const tok of set) {
      if (dict.has(tok)) return true;
    }
    return false;
  };

  const aNeg = hasAny(tokensA, DESTRUCTIVE_NEGATIVE_ACTION_TOKENS);
  const aPos = hasAny(tokensA, CONSTRUCTIVE_POSITIVE_ACTION_TOKENS);
  const bNeg = hasAny(tokensB, DESTRUCTIVE_NEGATIVE_ACTION_TOKENS);
  const bPos = hasAny(tokensB, CONSTRUCTIVE_POSITIVE_ACTION_TOKENS);

  if ((aNeg && !aPos && bPos && !bNeg) || (bNeg && !bPos && aPos && !aNeg)) {
    return true;
  }

  for (const [group1, group2] of CONFLICTING_ACTION_GROUPS) {
    const a1 = hasAny(tokensA, group1);
    const a2 = hasAny(tokensA, group2);
    const b1 = hasAny(tokensB, group1);
    const b2 = hasAny(tokensB, group2);
    if ((a1 && !a2 && b2 && !b1) || (b1 && !b2 && a2 && !a1)) {
      return true;
    }
  }

  return false;
}

const IGNORED_WALK_DIRS = new Set([
  'node_modules',
  'dist',
  'build',
  '.git',
  '.angular',
  '.nx',
  '.turbo',
  'coverage',
  '.next',
  '.nuxt',
  'target',
  'vendor',
  '.cache',
  'out',
]);

const TEMPLATE_UI_EXT_RE = /\.(?:html|tsx|jsx|vue|svelte)$/i;
const SPEC_FILE_RE =
  /(?:\.(?:spec|e2e|e2e-spec|cy|test|pw|playwright)\.(?:ts|tsx|js|jsx|mts|cts))$/i;

/** Common layout/utility CSS class tokens that are too generic to treat as unique test selectors. */
const GENERIC_CSS_TOKENS = new Set([
  'flex',
  'grid',
  'block',
  'inline',
  'inline-block',
  'inline-flex',
  'hidden',
  'relative',
  'absolute',
  'fixed',
  'sticky',
  'container',
  'wrapper',
  'row',
  'col',
  'active',
  'disabled',
  'selected',
  'open',
  'closed',
  'visible',
  'collapsed',
  'expanded',
  'loading',
  'error',
  'success',
  'warning',
  'info',
  'primary',
  'secondary',
  'small',
  'medium',
  'large',
  'btn',
  'card',
  'icon',
  'text',
  'title',
  'label',
  'item',
  'list',
  'header',
  'footer',
  'body',
  'content',
  'left',
  'right',
  'center',
  'top',
  'bottom',
]);

const UTILITY_CLASS_RE =
  /^(?:[mp][xytrbl]?|gap|space-[xy]|w|h|min-[wh]|max-[wh]|text|font|leading|tracking|bg|border|rounded|shadow|opacity|z|inset|top|right|bottom|left|col-span|row-span|grid-cols|items|justify|self|place|overflow|cursor|select|transition|duration|ease|scale|rotate|translate|ring|outline|fill|stroke|sr-only)-?[a-z0-9/[\].%]*$/i;

const PRIORITY_TEST_DIRS = new Set([
  'e2e',
  'tests',
  'test',
  'playwright',
  'cypress',
  '__tests__',
  'spec',
  'specs',
]);

const SELECTOR_CALL_CONTEXT_RE =
  /(?:\b(?:locator|querySelector|querySelectorAll|By\.css|get|find|closest|matches|\$\$?)\s*\(|\b(?:selector|css)\s*:)/;

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function escapeJsString(value: string, quote: string): string {
  let out = value.replace(/\\/g, '\\\\').replace(/\r?\n/g, ' ');
  if (quote === "'") {
    out = out.replace(/'/g, "\\'");
  } else if (quote === '"') {
    out = out.replace(/"/g, '\\"');
  } else if (quote === '`') {
    out = out.replace(/`/g, '\\`').replace(/\$\{/g, '\\${');
  }
  return out;
}

function escapeRegexBody(value: string): string {
  return escapeRegex(value).replace(/\//g, '\\/');
}

function globToRegExp(glob: string): RegExp {
  const normalized = glob.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  let regexStr = '^';
  let i = 0;
  while (i < normalized.length) {
    const ch = normalized[i];
    if (ch === '*') {
      if (normalized[i + 1] === '*') {
        if (normalized[i + 2] === '/') {
          regexStr += '(?:.*/)?';
          i += 3;
          continue;
        }
        regexStr += '.*';
        i += 2;
        continue;
      }
      regexStr += '[^/]*';
      i++;
      continue;
    }
    if (ch === '?') {
      regexStr += '[^/]';
      i++;
      continue;
    }
    regexStr += escapeRegex(ch);
    i++;
  }
  regexStr += '$';
  return new RegExp(regexStr, 'i');
}

function toPosixPath(p: string): string {
  return p.split(path.sep).join('/');
}

function shortHash(input: string): string {
  return crypto.createHash('sha1').update(input, 'utf8').digest('hex').slice(0, 12);
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function roundConfidence(value: number): number {
  return Number(clamp(value, 0.40, 0.99).toFixed(2));
}

function isKnownSynonymTokenPair(tokA: string, tokB: string): boolean {
  for (const group of KNOWN_SYNONYM_GROUPS) {
    if (group.has(tokA) && group.has(tokB)) return true;
  }
  return false;
}

function extractCoreSemanticTokens(raw: string): string[] {
  return tokenizeIdentifier(raw).filter(
    (tok) => !STRUCTURAL_IDENTIFIER_STOPWORDS.has(tok) && !/^v\d+$/i.test(tok),
  );
}

/**
 * Detects when two same-tag identifiers merely share a structural/module wrapper
 * (e.g. `user-billing-btn` vs `user-profile-btn`) while swapping an unrelated core domain noun.
 * Such swaps must NEVER receive 0.99 confidence or `canAutoPatch: true`.
 */
function hasUnrelatedCoreTokenSwap(oldVal: string, newVal: string): boolean {
  const coreA = new Set(extractCoreSemanticTokens(oldVal));
  const coreB = new Set(extractCoreSemanticTokens(newVal));
  if (coreA.size === 0 || coreB.size === 0) return false;

  const onlyA = Array.from(coreA).filter((t) => !coreB.has(t));
  const onlyB = Array.from(coreB).filter((t) => !coreA.has(t));
  if (onlyA.length === 0 || onlyB.length === 0) return false;

  for (const a of onlyA) {
    for (const b of onlyB) {
      if (isKnownSynonymTokenPair(a, b)) return false;
      if (a.includes(b) || b.includes(a)) return false;
      if (normalizedLevenshteinSimilarity(a, b) >= 0.55) return false;
    }
  }
  return true;
}

function extractInlineVisibleTextFromRawLine(rawLine: string): string | null {
  const m = rawLine.match(
    /<(?:button|a|h[1-6]|label|th|summary|mat-button|p-button)\b[^>]*>([^<>{}]+)<\/(?:button|a|h[1-6]|label|th|summary|mat-button|p-button)>/i,
  );
  if (!m) return null;
  const text = m[1].trim().replace(/\s+/g, ' ');
  return text.length >= 2 ? text : null;
}

function extractSecondaryElementIdentity(rawLine: string): {
  visibleText?: string;
  placeholder?: string;
  ariaLabel?: string;
  controlName?: string;
} {
  const visibleText = extractInlineVisibleTextFromRawLine(rawLine)?.toLowerCase();
  const placeholderMatch = rawLine.match(/(?<![\w-])placeholder\s*=\s*(?:"([^"]+)"|'([^']+)')/i);
  const ariaMatch = rawLine.match(/\baria-label\s*=\s*(?:"([^"]+)"|'([^']+)')/i);
  const nameMatch = rawLine.match(/\b(?:formControlName|name)\s*=\s*(?:"([^"]+)"|'([^']+)')/i);
  return {
    ...(visibleText ? { visibleText } : {}),
    ...(placeholderMatch ? { placeholder: (placeholderMatch[1] ?? placeholderMatch[2] ?? '').trim().toLowerCase() } : {}),
    ...(ariaMatch ? { ariaLabel: (ariaMatch[1] ?? ariaMatch[2] ?? '').trim().toLowerCase() } : {}),
    ...(nameMatch ? { controlName: (nameMatch[1] ?? nameMatch[2] ?? '').trim().toLowerCase() } : {}),
  };
}

function hasPreservedElementLabel(oldRawLine: string, newRawLine: string): boolean {
  const oldId = extractSecondaryElementIdentity(oldRawLine);
  const newId = extractSecondaryElementIdentity(newRawLine);
  if (oldId.visibleText && newId.visibleText && oldId.visibleText === newId.visibleText) {
    return true;
  }
  if (oldId.placeholder && newId.placeholder && oldId.placeholder === newId.placeholder) {
    return true;
  }
  if (oldId.ariaLabel && newId.ariaLabel && oldId.ariaLabel === newId.ariaLabel) {
    return true;
  }
  if (oldId.controlName && newId.controlName && oldId.controlName === newId.controlName) {
    return true;
  }
  return false;
}

function isPenalizedUnrelatedSwap(oldAnchor: ExtractedAnchor, newAnchor: ExtractedAnchor): boolean {
  if (!hasUnrelatedCoreTokenSwap(oldAnchor.value, newAnchor.value)) {
    return false;
  }
  // If the exact same visible text / placeholder / aria-label / controlName stayed unchanged on the element,
  // it's a genuine rename of the same control rather than an unrelated button swap.
  if (hasPreservedElementLabel(oldAnchor.rawLine, newAnchor.rawLine)) {
    return false;
  }
  return true;
}

function isDynamicExpression(value: string): boolean {
  return (
    value.includes('{{') ||
    value.includes('}}') ||
    value.includes('${') ||
    value.includes('{') ||
    value.includes('}')
  );
}

function isMeaningfulClassToken(token: string): boolean {
  const trimmed = token.trim();
  if (trimmed.length < 3 || trimmed.length > 80) return false;
  if (!/^[a-zA-Z_-][a-zA-Z0-9_-]*$/.test(trimmed)) return false;
  const lower = trimmed.toLowerCase();
  if (GENERIC_CSS_TOKENS.has(lower)) return false;
  if (UTILITY_CLASS_RE.test(lower)) return false;
  return true;
}

function tokenizeIdentifier(raw: string): string[] {
  const expanded = raw
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2');
  return expanded
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length > 0);
}

function levenshteinDistance(a: string, b: string): number {
  const s = a.toLowerCase();
  const t = b.toLowerCase();
  if (s === t) return 0;
  const m = s.length;
  const n = t.length;
  if (m === 0) return n;
  if (n === 0) return m;

  let prev = new Array<number>(n + 1);
  let curr = new Array<number>(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;

  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    const sc = s.charCodeAt(i - 1);
    for (let j = 1; j <= n; j++) {
      const cost = sc === t.charCodeAt(j - 1) ? 0 : 1;
      const del = prev[j] + 1;
      const ins = curr[j - 1] + 1;
      const sub = prev[j - 1] + cost;
      curr[j] = del < ins ? (del < sub ? del : sub) : ins < sub ? ins : sub;
    }
    const swap = prev;
    prev = curr;
    curr = swap;
  }
  return prev[n];
}

function normalizedLevenshteinSimilarity(a: string, b: string): number {
  const maxLen = Math.max(a.length, b.length);
  if (maxLen === 0) return 1;
  return 1 - levenshteinDistance(a, b) / maxLen;
}

function tokenJaccardSimilarity(a: string, b: string): number {
  const tokensA = new Set(tokenizeIdentifier(a));
  const tokensB = new Set(tokenizeIdentifier(b));
  if (tokensA.size === 0 && tokensB.size === 0) return 1;
  if (tokensA.size === 0 || tokensB.size === 0) return 0;

  let intersection = 0;
  for (const tok of tokensA) {
    if (tokensB.has(tok)) intersection++;
  }
  const union = tokensA.size + tokensB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function computeLexicalSimilarity(a: string, b: string): number {
  const lev = normalizedLevenshteinSimilarity(a, b);
  const jac = tokenJaccardSimilarity(a, b);
  return 0.55 * lev + 0.45 * jac;
}

function extractLeadingTagName(line: string): string | undefined {
  const m = line.match(/<\s*([a-zA-Z][a-zA-Z0-9-]*)\b/);
  return m ? m[1].toLowerCase() : undefined;
}

function isTestIdKind(kind: AnchorKind): boolean {
  return kind === 'data-testid' || kind === 'data-cy' || kind === 'data-test';
}

function extractAnchorsFromLine(
  line: string,
  filePath: string,
  hunkIndex: number,
  lineIndexInHunk: number,
  lineNumber: number,
  fallbackTagName?: string,
): ExtractedAnchor[] {
  const anchors: ExtractedAnchor[] = [];
  const seen = new Set<string>();
  const tagName = extractLeadingTagName(line) ?? fallbackTagName;

  const pushAnchor = (
    kind: AnchorKind,
    rawValue: string,
    opts?: { attrName?: string; overrideTag?: string },
  ): void => {
    const value = rawValue.trim().replace(/\s+/g, ' ');
    if (value.length === 0 || isDynamicExpression(value)) return;
    const dedupeKey = `${kind}::${value}`;
    if (seen.has(dedupeKey)) return;
    seen.add(dedupeKey);
    anchors.push({
      kind,
      value,
      attrName: opts?.attrName,
      tagName: opts?.overrideTag ?? tagName,
      filePath,
      hunkIndex,
      lineIndexInHunk,
      lineNumber,
      rawLine: line,
    });
  };

  // 1. data-testid / data-cy / data-test (HTML, JSX string/expression, Angular [attr.*])
  const testIdPatterns = [
    /\b(data-testid|data-cy|data-test)\s*=\s*(?:"([^"]+)"|'([^']+)')/g,
    /\b(data-testid|data-cy|data-test)\s*=\s*\{\s*(?:"([^"]+)"|'([^']+)')\s*\}/g,
    /\[\s*attr\.(data-testid|data-cy|data-test)\s*\]\s*=\s*(?:"'([^']+)'"|'"([^"]+)"')/g,
  ];
  for (const re of testIdPatterns) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(line)) !== null) {
      const attrName = m[1] as 'data-testid' | 'data-cy' | 'data-test';
      const val = m[2] ?? m[3] ?? '';
      pushAnchor(attrName, val, { attrName });
    }
  }

  // 2. id="..."
  const idPatterns = [
    /(?<![\w-])id\s*=\s*(?:"([^"]+)"|'([^']+)')/g,
    /(?<![\w-])id\s*=\s*\{\s*(?:"([^"]+)"|'([^']+)')\s*\}/g,
  ];
  for (const re of idPatterns) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(line)) !== null) {
      const val = (m[1] ?? m[2] ?? '').trim();
      if (val.length >= 2 && /^[a-zA-Z0-9_:-]+$/.test(val)) {
        pushAnchor('id', val, { attrName: 'id' });
      }
    }
  }

  // 3. aria-label="..."
  const ariaPatterns = [
    /\baria-label\s*=\s*(?:"([^"]+)"|'([^']+)')/g,
    /\[\s*attr\.aria-label\s*\]\s*=\s*(?:"'([^']+)'"|'"([^"]+)"')/g,
  ];
  for (const re of ariaPatterns) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(line)) !== null) {
      const val = m[1] ?? m[2] ?? '';
      if (val.trim().length >= 2) {
        pushAnchor('aria-label', val, { attrName: 'aria-label' });
      }
    }
  }

  // 3b. placeholder="..."
  const placeholderPatterns = [
    /(?<![\w-])placeholder\s*=\s*(?:"([^"]+)"|'([^']+)')/g,
    /\[\s*(?:attr\.)?placeholder\s*\]\s*=\s*(?:"'([^']+)'"|'"([^"]+)"')/g,
  ];
  for (const re of placeholderPatterns) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(line)) !== null) {
      const val = m[1] ?? m[2] ?? '';
      if (val.trim().length >= 2) {
        pushAnchor('placeholder', val, { attrName: 'placeholder' });
      }
    }
  }

  // 4. CSS class tokens: class="...", className="...", [class.foo]="..."
  const classAttrRe = /(?<![\w-])(?:class|className)\s*=\s*(?:"([^"]+)"|'([^']+)')/g;
  let cm: RegExpExecArray | null;
  while ((cm = classAttrRe.exec(line)) !== null) {
    const classList = cm[1] ?? cm[2] ?? '';
    if (isDynamicExpression(classList)) continue;
    for (const token of classList.split(/\s+/)) {
      if (isMeaningfulClassToken(token)) {
        pushAnchor('class', token);
      }
    }
  }
  const ngClassBindingRe = /\[\s*class\.([a-zA-Z_-][a-zA-Z0-9_-]*)\s*\]/g;
  let ncm: RegExpExecArray | null;
  while ((ncm = ngClassBindingRe.exec(line)) !== null) {
    const token = ncm[1];
    if (isMeaningfulClassToken(token)) {
      pushAnchor('class', token);
    }
  }

  // 5. Button / heading / link / label visible text
  const visibleTextRe =
    /<(button|a|h[1-6]|label|th|summary|mat-button|p-button)\b[^>]*>([^<>{}]+)<\/\1>/gi;
  let vm: RegExpExecArray | null;
  while ((vm = visibleTextRe.exec(line)) !== null) {
    const matchedTag = vm[1].toLowerCase();
    const rawText = vm[2].trim().replace(/\s+/g, ' ');
    if (rawText.length >= 2 && rawText.length <= 64 && /[a-zA-Z\u00C0-\u024F\u1E00-\u1EFF]/.test(rawText)) {
      pushAnchor('visible-text', rawText, { overrideTag: matchedTag });
    }
  }

  return anchors;
}

function isInSameReplacementBlock(
  hunk: DiffHunk,
  delIndex: number,
  addIndex: number,
): boolean {
  const low = Math.min(delIndex, addIndex);
  const high = Math.max(delIndex, addIndex);
  for (let i = low; i <= high; i++) {
    if (hunk.lines[i]?.type === 'context') {
      return false;
    }
  }
  return true;
}

function stillExistsInNewFileContent(anchor: ExtractedAnchor, newContent: string): boolean {
  const escaped = escapeRegex(anchor.value);
  switch (anchor.kind) {
    case 'data-testid':
    case 'data-cy':
    case 'data-test': {
      const attr = escapeRegex(anchor.attrName ?? anchor.kind);
      const re = new RegExp(
        `(?:${attr}\\s*=\\s*(?:["']${escaped}["']|\\{\\s*["']${escaped}["']\\s*\\})|\\[\\s*attr\\.${attr}\\s*\\]\\s*=\\s*(?:"'${escaped}'"|'"${escaped}"'))`,
      );
      return re.test(newContent);
    }
    case 'id': {
      const re = new RegExp(`(?<![\\w-])id\\s*=\\s*(?:["']${escaped}["']|\\{\\s*["']${escaped}["']\\s*\\})`);
      return re.test(newContent);
    }
    case 'aria-label': {
      const re = new RegExp(
        `(?:aria-label\\s*=\\s*["']${escaped}["']|\\[\\s*attr\\.aria-label\\s*\\]\\s*=\\s*(?:"'${escaped}'"|'"${escaped}"'))`,
      );
      return re.test(newContent);
    }
    case 'placeholder': {
      const re = new RegExp(
        `(?:(?<![\\w-])placeholder\\s*=\\s*["']${escaped}["']|\\[\\s*(?:attr\\.)?placeholder\\s*\\]\\s*=\\s*(?:"'${escaped}'"|'"${escaped}"'))`,
      );
      return re.test(newContent);
    }
    case 'class': {
      const re = new RegExp(
        `(?:(?:class|className)\\s*=\\s*["'][^"']*(?<![\\w-])${escaped}(?![\\w-])[^"']*["']|\\[\\s*class\\.${escaped}\\s*\\])`,
      );
      return re.test(newContent);
    }
    case 'visible-text': {
      const re = new RegExp(`>\\s*${escaped}\\s*<`, 'i');
      return re.test(newContent);
    }
  }
}

function inferStrategyAndConfidence(
  oldAnchor: ExtractedAnchor,
  newAnchor: ExtractedAnchor,
  lexSim: number,
  sameReplacementBlock: boolean,
  sameTag: boolean,
): { strategy: SelfHealingStrategy; confidence: number } {
  const blockBonus = sameReplacementBlock ? 0.10 : 0;
  const tagBonus = sameTag ? 0.05 : 0;
  const unrelatedSwap = isPenalizedUnrelatedSwap(oldAnchor, newAnchor);
  const swapMaxConfidence = unrelatedSwap ? 0.72 : 0.99;

  if (isTestIdKind(newAnchor.kind)) {
    const strategy: SelfHealingStrategy = isTestIdKind(oldAnchor.kind)
      ? 'data-testid'
      : 'pr-diff-rename';
    const raw = unrelatedSwap
      ? 0.52 + lexSim * 0.18 + (sameReplacementBlock ? 0.05 : 0)
      : 0.78 + lexSim * 0.14 + blockBonus + tagBonus;
    return {
      strategy,
      confidence: roundConfidence(clamp(raw, unrelatedSwap ? 0.50 : 0.80, swapMaxConfidence)),
    };
  }

  if (newAnchor.kind === 'aria-label' || newAnchor.kind === 'placeholder') {
    const raw = unrelatedSwap
      ? 0.50 + lexSim * 0.18
      : 0.74 + lexSim * 0.14 + blockBonus + tagBonus;
    return {
      strategy: 'aria-role',
      confidence: roundConfidence(clamp(raw, unrelatedSwap ? 0.48 : 0.75, Math.min(0.95, swapMaxConfidence))),
    };
  }

  if (newAnchor.kind === 'visible-text') {
    const raw = unrelatedSwap
      ? 0.48 + lexSim * 0.18
      : 0.70 + lexSim * 0.14 + blockBonus + tagBonus;
    return {
      strategy: 'label-text',
      confidence: roundConfidence(clamp(raw, unrelatedSwap ? 0.46 : 0.70, Math.min(0.92, swapMaxConfidence))),
    };
  }

  if (newAnchor.kind === 'id') {
    const raw = unrelatedSwap
      ? 0.50 + lexSim * 0.18
      : 0.76 + lexSim * 0.14 + blockBonus + tagBonus;
    return {
      strategy: 'pr-diff-rename',
      confidence: roundConfidence(clamp(raw, unrelatedSwap ? 0.48 : 0.76, Math.min(0.96, swapMaxConfidence))),
    };
  }

  // class
  const raw = unrelatedSwap
    ? 0.46 + lexSim * 0.18
    : 0.65 + lexSim * 0.18 + blockBonus + tagBonus;
  return {
    strategy: 'css-similarity',
    confidence: roundConfidence(clamp(raw, unrelatedSwap ? 0.44 : 0.65, Math.min(0.91, swapMaxConfidence))),
  };
}

function isTemplateOrUiFile(file: ParsedFileDiff): boolean {
  if (file.isBinary || file.isNoise) return false;
  if (file.role === 'component-html') return true;
  if (TEMPLATE_UI_EXT_RE.test(file.path)) return true;
  // Also support Angular inline template changes inside .component.ts
  if (file.role === 'component-ts') {
    return file.hunks.some((h) =>
      h.lines.some(
        (l) =>
          (l.type === 'del' || l.type === 'add') &&
          /(?:data-testid|data-cy|data-test|aria-label|<button|<h[1-6]|class=)/.test(l.content),
      ),
    );
  }
  return false;
}

const MULTILINE_TEXT_TAGS = new Set([
  'button',
  'a',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'label',
  'th',
  'summary',
  'mat-button',
  'p-button',
]);

/**
 * Walks one side ('old' = context+del, 'new' = context+add) of a diff hunk so
 * multiline HTML opening tags propagate their `tagName` to attributes on subsequent
 * lines and multiline button/heading text nodes are extracted accurately.
 */
function extractAnchorsFromHunkSide(
  hunk: DiffHunk,
  hunkIndex: number,
  filePath: string,
  side: 'old' | 'new',
): ExtractedAnchor[] {
  const anchors: ExtractedAnchor[] = [];
  const targetType = side === 'old' ? 'del' : 'add';

  let openOpeningTag: string | undefined;
  let enclosingTextTag: string | undefined;

  hunk.lines.forEach((line, lineIndexInHunk) => {
    if (line.type !== 'context' && line.type !== targetType) return;

    const text = line.content;
    const trimmed = text.trim();

    if (line.type === targetType) {
      const lineNum =
        side === 'old'
          ? (line.oldLineNumber ?? hunk.oldStart)
          : (line.newLineNumber ?? hunk.newStart);

      const lineAnchors = extractAnchorsFromLine(
        text,
        filePath,
        hunkIndex,
        lineIndexInHunk,
        lineNum,
        openOpeningTag,
      );
      anchors.push(...lineAnchors);

      // Multiline visible text line inside an already-opened <button>/<h1>/<a>/<label>
      if (
        enclosingTextTag &&
        !trimmed.includes('<') &&
        !trimmed.includes('>') &&
        !isDynamicExpression(trimmed)
      ) {
        const cleanText = trimmed.replace(/\s+/g, ' ');
        if (
          cleanText.length >= 2 &&
          cleanText.length <= 64 &&
          /[a-zA-Z\u00C0-\u024F\u1E00-\u1EFF]/.test(cleanText)
        ) {
          anchors.push({
            kind: 'visible-text',
            value: cleanText,
            tagName: enclosingTextTag,
            filePath,
            hunkIndex,
            lineIndexInHunk,
            lineNumber: lineNum,
            rawLine: text,
          });
        }
      }
    }

    // Update multiline tag state for subsequent lines
    const openMatch = text.match(/<\s*([a-zA-Z][a-zA-Z0-9-]*)\b[^>]*$/);
    if (openMatch) {
      openOpeningTag = openMatch[1].toLowerCase();
    } else if (openOpeningTag && text.includes('>')) {
      const completedTag = openOpeningTag;
      openOpeningTag = undefined;
      if (
        MULTILINE_TEXT_TAGS.has(completedTag) &&
        !text.includes('/>') &&
        !new RegExp(`</\\s*${completedTag}\\s*>`, 'i').test(text)
      ) {
        enclosingTextTag = completedTag;
      }
    }

    // Also detect single-line opening tag whose closing tag is on a later line
    const fullOpenMatch = text.match(/<\s*(button|a|h[1-6]|label|th|summary|mat-button|p-button)\b[^>]*>/gi);
    if (fullOpenMatch) {
      const lastOpen = fullOpenMatch[fullOpenMatch.length - 1];
      const tagMatch = lastOpen.match(/<\s*([a-zA-Z][a-zA-Z0-9-]*)/);
      const tag = tagMatch?.[1]?.toLowerCase();
      if (
        tag &&
        !lastOpen.endsWith('/>') &&
        !new RegExp(`</\\s*${tag}\\s*>`, 'i').test(text.slice(text.lastIndexOf(lastOpen)))
      ) {
        enclosingTextTag = tag;
      }
    }

    if (enclosingTextTag && new RegExp(`</\\s*${enclosingTextTag}\\s*>`, 'i').test(text)) {
      enclosingTextTag = undefined;
    }
  });

  return anchors;
}

function extractAnchorRenamesFromPr(run: ReviewRun): AnchorRename[] {
  const renames: AnchorRename[] = [];
  const seenFiles = new Set<string>();

  for (const unit of run.units) {
    for (const file of unit.files) {
      if (seenFiles.has(file.path)) continue;
      seenFiles.add(file.path);
      if (!isTemplateOrUiFile(file)) continue;

      const deletedAnchors: ExtractedAnchor[] = [];
      const addedAnchors: ExtractedAnchor[] = [];

      file.hunks.forEach((hunk, hunkIndex) => {
        deletedAnchors.push(...extractAnchorsFromHunkSide(hunk, hunkIndex, file.path, 'old'));
        addedAnchors.push(...extractAnchorsFromHunkSide(hunk, hunkIndex, file.path, 'new'));
      });

      if (deletedAnchors.length === 0 || addedAnchors.length === 0) continue;

      const addedKeySet = new Set(addedAnchors.map((a) => `${a.kind}::${a.value}`));
      const deletedKeySet = new Set(deletedAnchors.map((a) => `${a.kind}::${a.value}`));

      // Filter to anchors truly removed and truly added
      const removedOnly = deletedAnchors.filter((a) => {
        if (addedKeySet.has(`${a.kind}::${a.value}`)) return false;
        if (file.newContent && stillExistsInNewFileContent(a, file.newContent)) return false;
        return true;
      });
      const addedOnly = addedAnchors.filter((a) => !deletedKeySet.has(`${a.kind}::${a.value}`));

      if (removedOnly.length === 0 || addedOnly.length === 0) continue;

      interface ScoredCandidate {
        remIdx: number;
        addIdx: number;
        score: number;
        lexSim: number;
        sameReplacementBlock: boolean;
        sameTag: boolean;
      }

      const candidates: ScoredCandidate[] = [];

      for (let i = 0; i < removedOnly.length; i++) {
        const rem = removedOnly[i];
        for (let j = 0; j < addedOnly.length; j++) {
          const add = addedOnly[j];
          if (rem.value === add.value && rem.kind === add.kind) continue;

          const exactSameKind = rem.kind === add.kind;
          const compatibleTestId = isTestIdKind(rem.kind) && isTestIdKind(add.kind);
          const sameKindFamily = exactSameKind || compatibleTestId;
          const sameHunk = rem.hunkIndex === add.hunkIndex;
          const hunk = file.hunks[rem.hunkIndex];
          const sameReplacementBlock =
            sameHunk &&
            Boolean(hunk) &&
            isInSameReplacementBlock(hunk, rem.lineIndexInHunk, add.lineIndexInHunk);
          const lineGap = sameHunk
            ? Math.abs(rem.lineIndexInHunk - add.lineIndexInHunk)
            : Number.POSITIVE_INFINITY;
          const sameTag = Boolean(rem.tagName && add.tagName && rem.tagName === add.tagName);

          // Cross-kind pairing is only allowed when tightly colocated in the same replacement block
          // (e.g., brittle .class or #id upgraded to data-testid / aria-label on the same element).
          if (!sameKindFamily) {
            const isUpgradeToStrongAnchor =
              (rem.kind === 'class' || rem.kind === 'id') &&
              (isTestIdKind(add.kind) || add.kind === 'aria-label');
            const isStrongSwap =
              (isTestIdKind(rem.kind) || rem.kind === 'id' || rem.kind === 'aria-label') &&
              (isTestIdKind(add.kind) || add.kind === 'id' || add.kind === 'aria-label');
            if (!sameReplacementBlock || (!isUpgradeToStrongAnchor && !isStrongSwap)) {
              continue;
            }
            if (!sameTag && lineGap > 2) continue;
          }

          // Reject opposite/conflicting action semantics (e.g. delete vs export, pay vs refund, tab-1 vs tab-2)
          if (hasSemanticActionConflict(rem.value, add.value)) {
            continue;
          }
          const remVisText = extractInlineVisibleTextFromRawLine(rem.rawLine);
          const addVisText = extractInlineVisibleTextFromRawLine(add.rawLine);
          if (remVisText && addVisText && hasSemanticActionConflict(remVisText, addVisText)) {
            continue;
          }

          const lexSim = computeLexicalSimilarity(rem.value, add.value);

          // Never bypass MIN_LEXICAL_SIMILARITY solely because two elements share a hunk/tag
          const meetsThreshold =
            (sameKindFamily && lexSim >= MIN_LEXICAL_SIMILARITY) ||
            (!sameKindFamily && sameReplacementBlock && sameTag && lexSim >= 0.25);

          if (!meetsThreshold) continue;

          let score = lexSim;
          if (exactSameKind) score += 0.25;
          else if (compatibleTestId) score += 0.20;
          if (sameReplacementBlock) score += 0.26;
          else if (sameHunk && lineGap <= 6) score += 0.10;
          if (sameTag) score += 0.14;
          if (sameHunk && Number.isFinite(lineGap)) {
            score += Math.max(0, 0.08 - lineGap * 0.01);
          }

          candidates.push({
            remIdx: i,
            addIdx: j,
            score,
            lexSim,
            sameReplacementBlock,
            sameTag,
          });
        }
      }

      // Greedy 1-to-1 best pairing sorted by composite score descending
      candidates.sort((a, b) => b.score - a.score || b.lexSim - a.lexSim);
      const usedRem = new Set<number>();
      const usedAdd = new Set<number>();

      for (const cand of candidates) {
        if (usedRem.has(cand.remIdx) || usedAdd.has(cand.addIdx)) continue;
        usedRem.add(cand.remIdx);
        usedAdd.add(cand.addIdx);

        const oldAnchor = removedOnly[cand.remIdx];
        const newAnchor = addedOnly[cand.addIdx];
        const { strategy, confidence } = inferStrategyAndConfidence(
          oldAnchor,
          newAnchor,
          cand.lexSim,
          cand.sameReplacementBlock,
          cand.sameTag,
        );

        renames.push({
          oldAnchor,
          newAnchor,
          strategy,
          confidence,
          similarity: cand.lexSim,
          sameReplacementBlock: cand.sameReplacementBlock,
          sameTag: cand.sameTag,
        });
      }
    }
  }

  return renames;
}

// ============================================================================
// Step B: Recursive Spec File Discovery (Local Repo + PR Changed Spec Files)
// ============================================================================

async function walkSpecFiles(
  repoPath: string,
  limit: number,
  specGlob?: string,
): Promise<{ paths: string[]; truncated: boolean }> {
  const discovered: string[] = [];
  let truncated = false;
  const globRe = specGlob && specGlob.trim().length > 0 ? globToRegExp(specGlob) : null;

  let rootReal: string;
  try {
    rootReal = await fs.realpath(repoPath);
    const stat = await fs.stat(rootReal);
    if (!stat.isDirectory()) return { paths: [], truncated: false };
  } catch {
    return { paths: [], truncated: false };
  }

  const queue: string[] = [rootReal];
  while (queue.length > 0) {
    if (discovered.length >= limit) {
      truncated = true;
      break;
    }
    const currentDir = queue.shift();
    if (!currentDir) break;

    let entries;
    try {
      entries = await fs.readdir(currentDir, { withFileTypes: true });
    } catch {
      continue;
    }

    // Prioritize e2e / tests / playwright directories before regular folders, deterministically sorted
    entries.sort((a, b) => {
      const aPrio = a.isDirectory() && PRIORITY_TEST_DIRS.has(a.name.toLowerCase()) ? 0 : 1;
      const bPrio = b.isDirectory() && PRIORITY_TEST_DIRS.has(b.name.toLowerCase()) ? 0 : 1;
      if (aPrio !== bPrio) return aPrio - bPrio;
      return a.name.localeCompare(b.name);
    });

    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;

      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        if (!IGNORED_WALK_DIRS.has(entry.name) && !entry.name.startsWith('.')) {
          queue.push(fullPath);
        }
        continue;
      }

      if (entry.isFile() && SPEC_FILE_RE.test(entry.name)) {
        const rel = toPosixPath(path.relative(rootReal, fullPath));
        if (globRe && !globRe.test(rel)) continue;
        if (discovered.length >= limit) {
          truncated = true;
          break;
        }
        discovered.push(rel);
      }
    }
  }

  return { paths: discovered, truncated };
}

/**
 * Reusable repo-wide spec file search for runtime self-healing (e.g. Playwright runner)
 * to locate real 1-based line numbers in `e2e/*.spec.ts` files outside the PR diff.
 */
export async function findSpecFileMatchForSelector(
  repoPath: string,
  selector: string,
): Promise<{ specFilePath: string; specLine: number; beforeSpecLine: string } | null> {
  if (!repoPath || !repoPath.trim() || !selector || !selector.trim()) return null;
  const { paths } = await walkSpecFiles(repoPath, MAX_SPEC_FILES);
  for (const relPath of paths) {
    try {
      const content = await fs.readFile(path.resolve(repoPath, relPath), 'utf8');
      if (!content.includes(selector)) continue;
      const lines = content.split(/\r?\n/);
      const idx = lines.findIndex((l) => l.includes(selector));
      if (idx >= 0) {
        return {
          specFilePath: relPath,
          specLine: idx + 1,
          beforeSpecLine: lines[idx],
        };
      }
    } catch {
      // Ignore unreadable files
    }
  }
  return null;
}

async function collectSpecFilesToScan(
  run: ReviewRun,
  specGlob?: string,
): Promise<{ files: SpecFileContent[]; truncated: boolean }> {
  const specMap = new Map<string, SpecFileContent>();
  let truncated = false;
  const globRe = specGlob && specGlob.trim().length > 0 ? globToRegExp(specGlob) : null;

  // 1. Recursively scan local repository spec/test files
  if (run.repoPath && run.repoPath.trim().length > 0) {
    const walked = await walkSpecFiles(run.repoPath, MAX_SPEC_FILES, specGlob);
    truncated = walked.truncated;
    for (const relPath of walked.paths) {
      try {
        const fullPath = path.resolve(run.repoPath, relPath);
        const content = await fs.readFile(fullPath, 'utf8');
        specMap.set(relPath, { relativePath: relPath, content });
      } catch {
        // Ignore unreadable files
      }
    }
  }

  // 2. Also include any changed spec/test files present in the PR diff
  for (const unit of run.units) {
    for (const file of unit.files) {
      if (file.isBinary || file.isNoise || file.status === 'deleted') continue;
      if (file.role !== 'spec' && !SPEC_FILE_RE.test(file.path)) continue;

      const normalizedPath = toPosixPath(file.path);
      if (globRe && !globRe.test(normalizedPath)) continue;
      if (specMap.has(normalizedPath)) continue;

      let content: string | undefined;
      if (run.repoPath && run.repoPath.trim().length > 0) {
        try {
          content = await fs.readFile(path.resolve(run.repoPath, normalizedPath), 'utf8');
        } catch {
          content = undefined;
        }
      }
      if (content === undefined && typeof file.newContent === 'string') {
        content = file.newContent;
      }
      if (content !== undefined) {
        specMap.set(normalizedPath, { relativePath: normalizedPath, content });
      }
    }
  }

  return { files: Array.from(specMap.values()), truncated };
}

// ============================================================================
// Step C & D: Spec Selector Matching & Self-Healing Proposal Construction
// ============================================================================

interface LineSelectorMatch {
  originalSelector: string;
  healedSelector: string;
  afterSpecLine: string;
}

function formatCssSelectorForAnchor(anchor: ExtractedAnchor, outerQuote?: string): string {
  const innerQuote = outerQuote === '"' ? "'" : '"';
  const safeVal = escapeJsString(anchor.value, innerQuote);
  switch (anchor.kind) {
    case 'data-testid':
    case 'data-cy':
    case 'data-test':
      return `[${anchor.attrName ?? anchor.kind}=${innerQuote}${safeVal}${innerQuote}]`;
    case 'id':
      return `#${anchor.value}`;
    case 'aria-label':
      return `[aria-label=${innerQuote}${safeVal}${innerQuote}]`;
    case 'placeholder':
      return `[placeholder=${innerQuote}${safeVal}${innerQuote}]`;
    case 'class':
      return `.${anchor.value}`;
    case 'visible-text':
      return `text=${anchor.value}`;
  }
}

/**
 * Finds the JS string literal quote character (`'`, `"`, or `` ` ``) enclosing `offset` in `line`,
 * if any, so CSS attribute replacements never introduce colliding unescaped quotes.
 */
function findEnclosingJsQuote(line: string, offset: number): "'" | '"' | '`' | null {
  let quote: "'" | '"' | '`' | null = null;
  for (let i = 0; i < offset && i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
    } else if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
    }
  }
  return quote;
}

function makeCssSafeForOuterQuote(css: string, outerQuote: string | null): string {
  if (!outerQuote) return css;
  if (outerQuote === '"') {
    return css.replace(/"/g, "'");
  }
  if (outerQuote === "'") {
    return css.replace(/'/g, "\\'");
  }
  if (outerQuote === '`') {
    return css.replace(/`/g, '\\`').replace(/\$\{/g, '\\${');
  }
  return css;
}

function matchAndHealSpecLine(line: string, rename: AnchorRename): LineSelectorMatch | null {
  const { oldAnchor, newAnchor } = rename;
  const oldEsc = escapeRegex(oldAnchor.value);
  const newVal = newAnchor.value;
  const newCss = formatCssSelectorForAnchor(newAnchor);
  const isTestingLibrary = /\b(?:screen|within\([^)]*\))\./.test(line);

  // 1. data-testid / data-cy / data-test references
  if (isTestIdKind(oldAnchor.kind)) {
    const oldAttr = oldAnchor.attrName ?? oldAnchor.kind;
    const oldAttrEsc = escapeRegex(oldAttr);

    // 1a. getByTestId('old') / findByTestId('old') / queryByTestId('old')
    const getByTestIdRe = new RegExp(
      `\\b((?:get|find|query)(?:All)?)ByTestId\\(\\s*(['"\`])${oldEsc}\\2\\s*\\)`,
      'g',
    );
    if (getByTestIdRe.test(line)) {
      let healedSelector: string;
      let afterSpecLine: string;
      if (newAnchor.kind === 'data-testid') {
        healedSelector = `getByTestId('${escapeJsString(newVal, "'")}')`;
        afterSpecLine = line.replace(
          getByTestIdRe,
          (_m, prefix: string, quote: string) =>
            `${prefix}ByTestId(${quote}${escapeJsString(newVal, quote)}${quote})`,
        );
      } else if (newAnchor.kind === 'aria-label') {
        const labelSuffix = isTestingLibrary ? 'ByLabelText' : 'ByLabel';
        healedSelector = `${isTestingLibrary ? 'getByLabelText' : 'getByLabel'}('${escapeJsString(newVal, "'")}')`;
        afterSpecLine = line.replace(
          getByTestIdRe,
          (_m, prefix: string, quote: string) =>
            `${prefix}${labelSuffix}(${quote}${escapeJsString(newVal, quote)}${quote})`,
        );
      } else {
        // data-cy / data-test / id / class: Playwright getByTestId only matches data-testid
        if (isTestingLibrary) return null;
        const cssForSingle = formatCssSelectorForAnchor(newAnchor, "'");
        healedSelector = `locator('${escapeJsString(cssForSingle, "'")}')`;
        afterSpecLine = line.replace(
          getByTestIdRe,
          () => `locator('${escapeJsString(cssForSingle, "'")}')`,
        );
      }
      if (afterSpecLine !== line) {
        return {
          originalSelector: `getByTestId('${oldAnchor.value}')`,
          healedSelector,
          afterSpecLine,
        };
      }
    }

    // 1b. [data-testid="old"] / [data-cy='old'] / [data-test="old"]
    const attrSelectorRe = new RegExp(
      `\\[\\s*${oldAttrEsc}\\s*=\\s*(["']?)${oldEsc}\\1\\s*\\]`,
      'g',
    );
    if (attrSelectorRe.test(line)) {
      const afterSpecLine = line.replace(
        attrSelectorRe,
        (_m, innerQuote: string, offset: number) => {
          const outerQuote = findEnclosingJsQuote(line, offset);
          if (isTestIdKind(newAnchor.kind)) {
            const targetAttr = newAnchor.attrName ?? newAnchor.kind;
            const q = innerQuote || (outerQuote === '"' ? "'" : '"');
            const safeVal = escapeJsString(newVal, q);
            const rawAttr = `[${targetAttr}=${q}${safeVal}${q}]`;
            return makeCssSafeForOuterQuote(rawAttr, outerQuote);
          }
          return formatCssSelectorForAnchor(newAnchor, outerQuote ?? undefined);
        },
      );
      if (afterSpecLine !== line) {
        return {
          originalSelector: `[${oldAttr}="${oldAnchor.value}"]`,
          healedSelector: newCss,
          afterSpecLine,
        };
      }
    }
  }

  // 2. id references: #old-id, [id="old-id"], getElementById('old-id')
  if (oldAnchor.kind === 'id') {
    const getByIdRe = new RegExp(
      `\\bgetElementById\\(\\s*(['"\`])${oldEsc}\\1\\s*\\)`,
      'g',
    );
    if (getByIdRe.test(line) && newAnchor.kind === 'id') {
      const afterSpecLine = line.replace(
        getByIdRe,
        (_m, quote: string) => `getElementById(${quote}${escapeJsString(newVal, quote)}${quote})`,
      );
      if (afterSpecLine !== line) {
        return {
          originalSelector: `#${oldAnchor.value}`,
          healedSelector: `#${newVal}`,
          afterSpecLine,
        };
      }
    }

    const idAttrRe = new RegExp(`\\[\\s*id\\s*=\\s*(["']?)${oldEsc}\\1\\s*\\]`, 'g');
    if (idAttrRe.test(line)) {
      const afterSpecLine = line.replace(idAttrRe, (_m, q: string, offset: number) => {
        const outerQuote = findEnclosingJsQuote(line, offset);
        if (newAnchor.kind === 'id') {
          const attrQ = q || (outerQuote === '"' ? "'" : '"');
          return makeCssSafeForOuterQuote(
            `[id=${attrQ}${escapeJsString(newVal, attrQ)}${attrQ}]`,
            outerQuote,
          );
        }
        return formatCssSelectorForAnchor(newAnchor, outerQuote ?? undefined);
      });
      if (afterSpecLine !== line) {
        return {
          originalSelector: `[id="${oldAnchor.value}"]`,
          healedSelector: newCss,
          afterSpecLine,
        };
      }
    }

    // #old-id inside selector calls only (avoid rewriting test names/descriptions)
    if (SELECTOR_CALL_CONTEXT_RE.test(line) && !/^\s*import\s+/.test(line) && !/\brequire\s*\(/.test(line)) {
      const hashIdRe = new RegExp(
        `(['"\`][^'"\`]*?)(?<![\\w-])#${oldEsc}(?![\\w-])([^'"\`]*?\\1)`,
        'g',
      );
      if (hashIdRe.test(line)) {
        const afterSpecLine = line.replace(
          hashIdRe,
          (_m, prefix: string, suffix: string) => {
            const outerQuote = prefix[0];
            const safeReplacement = formatCssSelectorForAnchor(newAnchor, outerQuote);
            return `${prefix}${safeReplacement}${suffix}`;
          },
        );
        if (afterSpecLine !== line) {
          return {
            originalSelector: `#${oldAnchor.value}`,
            healedSelector: newCss,
            afterSpecLine,
          };
        }
      }
    }
  }

  // 3. CSS class references: .old-class inside locator/querySelector/By.css/cy.get/$ or toHaveClass/classList
  if (oldAnchor.kind === 'class') {
    if (
      SELECTOR_CALL_CONTEXT_RE.test(line) &&
      !/^\s*import\s+/.test(line) &&
      !/\brequire\s*\(/.test(line)
    ) {
      const dotClassRe = new RegExp(
        `(['"\`][^'"\`]*?)(?<![\\w-])\\.${oldEsc}(?![\\w-])([^'"\`]*?\\1)`,
        'g',
      );
      if (dotClassRe.test(line)) {
        const afterSpecLine = line.replace(dotClassRe, (_full, prefix: string, suffix: string) => {
          const outerQuote = prefix[0];
          const safeReplacement = formatCssSelectorForAnchor(newAnchor, outerQuote);
          return `${prefix}${safeReplacement}${suffix}`;
        });
        if (afterSpecLine !== line) {
          return {
            originalSelector: `.${oldAnchor.value}`,
            healedSelector: newCss,
            afterSpecLine,
          };
        }
      }
    }

    if (newAnchor.kind === 'class') {
      const classMethodRe = new RegExp(
        `\\b(toHaveClass|hasClass|classList\\.contains|getElementsByClassName)\\(\\s*(['"\`])${oldEsc}\\2\\s*\\)`,
        'g',
      );
      if (classMethodRe.test(line)) {
        const afterSpecLine = line.replace(
          classMethodRe,
          (_m, method: string, quote: string) =>
            `${method}(${quote}${escapeJsString(newVal, quote)}${quote})`,
        );
        if (afterSpecLine !== line) {
          return {
            originalSelector: `.${oldAnchor.value}`,
            healedSelector: `.${newVal}`,
            afterSpecLine,
          };
        }
      }
    }
  }

  // 4. aria-label references: getByLabel('old'), getByRole(..., { name: 'old' | /old/i }), [aria-label="old"]
  if (oldAnchor.kind === 'aria-label') {
    const getByLabelRe = new RegExp(
      `\\b((?:get|find|query)(?:All)?)(ByLabel(?:Text)?)\\(\\s*(['"\`])${oldEsc}\\3(\\s*\\))`,
      'g',
    );
    if (getByLabelRe.test(line)) {
      let healedSelector: string;
      let afterSpecLine: string;
      if (newAnchor.kind === 'aria-label') {
        healedSelector = `${isTestingLibrary ? 'getByLabelText' : 'getByLabel'}('${escapeJsString(newVal, "'")}')`;
        afterSpecLine = line.replace(
          getByLabelRe,
          (_m, prefix: string, suffix: string, quote: string, closeParen: string) =>
            `${prefix}${suffix}(${quote}${escapeJsString(newVal, quote)}${quote}${closeParen}`,
        );
      } else if (newAnchor.kind === 'data-testid') {
        // Never put a data-testid inside getByLabel! Switch cleanly to *ByTestId(...)
        healedSelector = `getByTestId('${escapeJsString(newVal, "'")}')`;
        afterSpecLine = line.replace(
          getByLabelRe,
          (_m, prefix: string, _suffix: string, quote: string, closeParen: string) =>
            `${prefix}ByTestId(${quote}${escapeJsString(newVal, quote)}${quote}${closeParen}`,
        );
      } else {
        if (isTestingLibrary) return null;
        const cssForSingle = formatCssSelectorForAnchor(newAnchor, "'");
        healedSelector = `locator('${escapeJsString(cssForSingle, "'")}')`;
        afterSpecLine = line.replace(
          getByLabelRe,
          () => `locator('${escapeJsString(cssForSingle, "'")}')`,
        );
      }
      if (afterSpecLine !== line) {
        return {
          originalSelector: `getByLabel('${oldAnchor.value}')`,
          healedSelector,
          afterSpecLine,
        };
      }
    }

    // Only keep getByRole(..., { name: ... }) when the replacement is an accessible name (aria-label / visible-text)
    if (newAnchor.kind === 'aria-label' || newAnchor.kind === 'visible-text') {
      const roleNameStrRe = new RegExp(
        `\\b((?:get|find|query)(?:All)?ByRole\\([^)]*\\bname\\s*:\\s*)(['"\`])${oldEsc}\\2`,
        'g',
      );
      if (roleNameStrRe.test(line)) {
        const afterSpecLine = line.replace(
          roleNameStrRe,
          (_m, prefix: string, quote: string) =>
            `${prefix}${quote}${escapeJsString(newVal, quote)}${quote}`,
        );
        if (afterSpecLine !== line) {
          return {
            originalSelector: `getByRole(..., { name: '${oldAnchor.value}' })`,
            healedSelector: `getByRole(..., { name: '${escapeJsString(newVal, "'")}' })`,
            afterSpecLine,
          };
        }
      }

      const roleNameRegexRe = new RegExp(
        `\\b((?:get|find|query)(?:All)?ByRole\\([^)]*\\bname\\s*:\\s*)\\/(\\^?)${oldEsc}(\\$?)\\/([gimsuy]*)`,
        'g',
      );
      if (roleNameRegexRe.test(line)) {
        const afterSpecLine = line.replace(
          roleNameRegexRe,
          (_m, prefix: string, caret: string, dollar: string, flags: string) =>
            `${prefix}/${caret}${escapeRegexBody(newVal)}${dollar}/${flags}`,
        );
        if (afterSpecLine !== line) {
          return {
            originalSelector: `getByRole(..., { name: /${oldAnchor.value}/ })`,
            healedSelector: `getByRole(..., { name: /${escapeRegexBody(newVal)}/ })`,
            afterSpecLine,
          };
        }
      }
    }

    const ariaAttrRe = new RegExp(
      `\\[\\s*aria-label\\s*=\\s*(["']?)${oldEsc}\\1\\s*\\]`,
      'g',
    );
    if (ariaAttrRe.test(line)) {
      const afterSpecLine = line.replace(ariaAttrRe, (_m, q: string, offset: number) => {
        const outerQuote = findEnclosingJsQuote(line, offset);
        if (newAnchor.kind === 'aria-label') {
          const attrQ = q || (outerQuote === '"' ? "'" : '"');
          return makeCssSafeForOuterQuote(
            `[aria-label=${attrQ}${escapeJsString(newVal, attrQ)}${attrQ}]`,
            outerQuote,
          );
        }
        return formatCssSelectorForAnchor(newAnchor, outerQuote ?? undefined);
      });
      if (afterSpecLine !== line) {
        return {
          originalSelector: `[aria-label="${oldAnchor.value}"]`,
          healedSelector: newCss,
          afterSpecLine,
        };
      }
    }
  }

  // 4b. placeholder references: getByPlaceholder('old'), [placeholder="old"]
  if (oldAnchor.kind === 'placeholder') {
    const getByPlaceholderRe = new RegExp(
      `\\b((?:get|find|query)(?:All)?ByPlaceholder(?:Text)?)\\(\\s*(['"\`])${oldEsc}\\2`,
      'g',
    );
    if (getByPlaceholderRe.test(line) && newAnchor.kind === 'placeholder') {
      const afterSpecLine = line.replace(
        getByPlaceholderRe,
        (_m, fnName: string, quote: string) =>
          `${fnName}(${quote}${escapeJsString(newVal, quote)}${quote}`,
      );
      if (afterSpecLine !== line) {
        return {
          originalSelector: `getByPlaceholder('${oldAnchor.value}')`,
          healedSelector: `getByPlaceholder('${escapeJsString(newVal, "'")}')`,
          afterSpecLine,
        };
      }
    }

    const placeholderAttrRe = new RegExp(
      `\\[\\s*placeholder\\s*=\\s*(["']?)${oldEsc}\\1\\s*\\]`,
      'g',
    );
    if (placeholderAttrRe.test(line)) {
      const afterSpecLine = line.replace(placeholderAttrRe, (_m, q: string, offset: number) => {
        const outerQuote = findEnclosingJsQuote(line, offset);
        if (newAnchor.kind === 'placeholder') {
          const attrQ = q || (outerQuote === '"' ? "'" : '"');
          return makeCssSafeForOuterQuote(
            `[placeholder=${attrQ}${escapeJsString(newVal, attrQ)}${attrQ}]`,
            outerQuote,
          );
        }
        return formatCssSelectorForAnchor(newAnchor, outerQuote ?? undefined);
      });
      if (afterSpecLine !== line) {
        return {
          originalSelector: `[placeholder="${oldAnchor.value}"]`,
          healedSelector: newCss,
          afterSpecLine,
        };
      }
    }
  }

  // 5. visible-text references: getByRole(..., { name: 'old' | /old/i }), getByText('old' | /old/i), :has-text("old"), { hasText: 'old' }, text=old
  if (oldAnchor.kind === 'visible-text' && (newAnchor.kind === 'visible-text' || newAnchor.kind === 'aria-label')) {
    const roleNameStrRe = new RegExp(
      `\\b((?:get|find|query)(?:All)?ByRole\\([^)]*\\bname\\s*:\\s*)(['"\`])${oldEsc}\\2`,
      'g',
    );
    if (roleNameStrRe.test(line)) {
      const afterSpecLine = line.replace(
        roleNameStrRe,
        (_m, prefix: string, quote: string) =>
          `${prefix}${quote}${escapeJsString(newVal, quote)}${quote}`,
      );
      if (afterSpecLine !== line) {
        return {
          originalSelector: `getByRole(..., { name: '${oldAnchor.value}' })`,
          healedSelector: `getByRole(..., { name: '${escapeJsString(newVal, "'")}' })`,
          afterSpecLine,
        };
      }
    }

    const roleNameRegexRe = new RegExp(
      `\\b((?:get|find|query)(?:All)?ByRole\\([^)]*\\bname\\s*:\\s*)\\/(\\^?)${oldEsc}(\\$?)\\/([gimsuy]*)`,
      'g',
    );
    if (roleNameRegexRe.test(line)) {
      const afterSpecLine = line.replace(
        roleNameRegexRe,
        (_m, prefix: string, caret: string, dollar: string, flags: string) =>
          `${prefix}/${caret}${escapeRegexBody(newVal)}${dollar}/${flags}`,
      );
      if (afterSpecLine !== line) {
        return {
          originalSelector: `getByRole(..., { name: /${oldAnchor.value}/ })`,
          healedSelector: `getByRole(..., { name: /${escapeRegexBody(newVal)}/ })`,
          afterSpecLine,
        };
      }
    }

    const textQueryRe = new RegExp(
      `\\b((?:get|find|query)(?:All)?ByText|contains|toHaveText)\\(\\s*(['"\`])${oldEsc}\\2`,
      'g',
    );
    if (textQueryRe.test(line)) {
      const afterSpecLine = line.replace(
        textQueryRe,
        (_m, fnName: string, quote: string) =>
          `${fnName}(${quote}${escapeJsString(newVal, quote)}${quote}`,
      );
      if (afterSpecLine !== line) {
        return {
          originalSelector: `text="${oldAnchor.value}"`,
          healedSelector: `text="${newVal}"`,
          afterSpecLine,
        };
      }
    }

    const textQueryRegexRe = new RegExp(
      `\\b((?:get|find|query)(?:All)?ByText|toHaveText)\\(\\s*\\/(\\^?)${oldEsc}(\\$?)\\/([gimsuy]*)`,
      'g',
    );
    if (textQueryRegexRe.test(line)) {
      const afterSpecLine = line.replace(
        textQueryRegexRe,
        (_m, fnName: string, caret: string, dollar: string, flags: string) =>
          `${fnName}(/${caret}${escapeRegexBody(newVal)}${dollar}/${flags}`,
      );
      if (afterSpecLine !== line) {
        return {
          originalSelector: `text=/${oldAnchor.value}/`,
          healedSelector: `text=/${escapeRegexBody(newVal)}/`,
          afterSpecLine,
        };
      }
    }

    // Playwright :has-text("old") / :has-text('old')
    const hasTextPseudoRe = new RegExp(
      `:has-text\\(\\s*(["'])${oldEsc}\\1\\s*\\)`,
      'g',
    );
    if (hasTextPseudoRe.test(line)) {
      const afterSpecLine = line.replace(
        hasTextPseudoRe,
        (_m, q: string, offset: number) => {
          const outerQuote = findEnclosingJsQuote(line, offset);
          const safeVal = escapeJsString(newVal, q);
          return makeCssSafeForOuterQuote(`:has-text(${q}${safeVal}${q})`, outerQuote);
        },
      );
      if (afterSpecLine !== line) {
        return {
          originalSelector: `:has-text("${oldAnchor.value}")`,
          healedSelector: `:has-text("${newVal}")`,
          afterSpecLine,
        };
      }
    }

    // Playwright locator(..., { hasText: 'old' | /old/i })
    const hasTextOptionStrRe = new RegExp(
      `(\\bhasText\\s*:\\s*)(['"\`])${oldEsc}\\2`,
      'g',
    );
    if (hasTextOptionStrRe.test(line)) {
      const afterSpecLine = line.replace(
        hasTextOptionStrRe,
        (_m, prefix: string, quote: string) =>
          `${prefix}${quote}${escapeJsString(newVal, quote)}${quote}`,
      );
      if (afterSpecLine !== line) {
        return {
          originalSelector: `{ hasText: '${oldAnchor.value}' }`,
          healedSelector: `{ hasText: '${escapeJsString(newVal, "'")}' }`,
          afterSpecLine,
        };
      }
    }

    const hasTextOptionRegexRe = new RegExp(
      `(\\bhasText\\s*:\\s*)\\/(\\^?)${oldEsc}(\\$?)\\/([gimsuy]*)`,
      'g',
    );
    if (hasTextOptionRegexRe.test(line)) {
      const afterSpecLine = line.replace(
        hasTextOptionRegexRe,
        (_m, prefix: string, caret: string, dollar: string, flags: string) =>
          `${prefix}/${caret}${escapeRegexBody(newVal)}${dollar}/${flags}`,
      );
      if (afterSpecLine !== line) {
        return {
          originalSelector: `{ hasText: /${oldAnchor.value}/ }`,
          healedSelector: `{ hasText: /${escapeRegexBody(newVal)}/ }`,
          afterSpecLine,
        };
      }
    }

    const pwTextLocatorRe = new RegExp(`(['"\`])text=${oldEsc}\\1`, 'g');
    if (pwTextLocatorRe.test(line)) {
      const afterSpecLine = line.replace(
        pwTextLocatorRe,
        (_m, quote: string) => `${quote}text=${escapeJsString(newVal, quote)}${quote}`,
      );
      if (afterSpecLine !== line) {
        return {
          originalSelector: `text=${oldAnchor.value}`,
          healedSelector: `text=${newVal}`,
          afterSpecLine,
        };
      }
    }
  }

  return null;
}

function buildVietnameseReason(rename: AnchorRename): string {
  const { oldAnchor, newAnchor, sameTag } = rename;
  const baseFile = path.basename(oldAnchor.filePath);
  const linePart = `dòng ${newAnchor.lineNumber}`;
  const tagNote = sameTag && newAnchor.tagName ? ` trên thẻ <${newAnchor.tagName}>` : '';

  if (isTestIdKind(oldAnchor.kind) && isTestIdKind(newAnchor.kind)) {
    const oldAttr = oldAnchor.attrName ?? oldAnchor.kind;
    const newAttr = newAnchor.attrName ?? newAnchor.kind;
    if (oldAttr === newAttr) {
      return `Template ${baseFile} (${linePart}) đổi ${oldAttr}="${oldAnchor.value}" → "${newAnchor.value}"${tagNote}`;
    }
    return `Template ${baseFile} (${linePart}) đổi ${oldAttr}="${oldAnchor.value}" → ${newAttr}="${newAnchor.value}"${tagNote}`;
  }

  if (oldAnchor.kind === 'class' && newAnchor.kind === 'class') {
    return `Template ${baseFile} (${linePart}) đổi CSS class .${oldAnchor.value} → .${newAnchor.value}${tagNote}`;
  }

  if (oldAnchor.kind === 'id' && newAnchor.kind === 'id') {
    return `Template ${baseFile} (${linePart}) đổi id="${oldAnchor.value}" → "${newAnchor.value}"${tagNote}`;
  }

  if (oldAnchor.kind === 'aria-label' && newAnchor.kind === 'aria-label') {
    return `Template ${baseFile} (${linePart}) đổi aria-label="${oldAnchor.value}" → "${newAnchor.value}"${tagNote}`;
  }

  if (oldAnchor.kind === 'visible-text' && newAnchor.kind === 'visible-text') {
    return `Template ${baseFile} (${linePart}) đổi văn bản hiển thị "${oldAnchor.value}" → "${newAnchor.value}"${tagNote}`;
  }

  return `Template ${baseFile} (${linePart}) thay selector ${formatCssSelectorForAnchor(oldAnchor)} → ${formatCssSelectorForAnchor(newAnchor)}${tagNote}`;
}

function pathProximityBonus(specFilePath: string, templateFilePath: string): number {
  const specDir = path.posix.dirname(specFilePath);
  const tmplDir = path.posix.dirname(templateFilePath);
  if (specDir === tmplDir) return 0.04;
  const specParts = specDir.split('/');
  const tmplParts = tmplDir.split('/');
  let shared = 0;
  for (let i = 0; i < Math.min(specParts.length, tmplParts.length); i++) {
    if (specParts[i] === tmplParts[i]) shared++;
    else break;
  }
  return shared >= 3 ? 0.02 : 0;
}

export async function analyzePrSelfHealing(
  run: ReviewRun,
  options?: { specGlob?: string },
): Promise<SelfHealingReport & { truncated?: boolean }> {
  const anchorRenames = extractAnchorRenamesFromPr(run);
  const { files: specFiles, truncated } = await collectSpecFilesToScan(run, options?.specGlob);

  const proposals: SelfHealingProposal[] = [];

  if (anchorRenames.length > 0 && specFiles.length > 0) {
    for (const spec of specFiles) {
      const lines = spec.content.split(/\r?\n/);

      // Rank renames closest to this spec file first so local component matches win ties
      const rankedRenames = [...anchorRenames].sort((a, b) => {
        const proxA = pathProximityBonus(spec.relativePath, a.oldAnchor.filePath);
        const proxB = pathProximityBonus(spec.relativePath, b.oldAnchor.filePath);
        return b.confidence + proxB - (a.confidence + proxA);
      });

      for (let i = 0; i < lines.length; i++) {
        const originalLine = lines[i];
        const trimmed = originalLine.trim();
        if (
          trimmed.length === 0 ||
          trimmed.startsWith('//') ||
          trimmed.startsWith('/*') ||
          trimmed.startsWith('*')
        ) {
          continue;
        }

        const specLine = i + 1;

        // Sequentially apply all matching renames on this single line so 2 selectors on
        // the same line produce 1 non-conflicting combined patch instead of clobbering each other.
        let workingLine = originalLine;
        const matchedEntries: Array<{
          rename: AnchorRename;
          match: LineSelectorMatch;
          confidence: number;
        }> = [];
        const seenOriginalOnLine = new Set<string>();

        for (const rename of rankedRenames) {
          const matched = matchAndHealSpecLine(workingLine, rename);
          if (!matched) continue;
          if (seenOriginalOnLine.has(matched.originalSelector)) continue;
          seenOriginalOnLine.add(matched.originalSelector);

          workingLine = matched.afterSpecLine;
          const proximityBoost = isPenalizedUnrelatedSwap(
            rename.oldAnchor,
            rename.newAnchor,
          )
            ? 0
            : pathProximityBonus(spec.relativePath, rename.oldAnchor.filePath);
          const finalConfidence = roundConfidence(rename.confidence + proximityBoost);
          matchedEntries.push({ rename, match: matched, confidence: finalConfidence });
        }

        if (matchedEntries.length === 0 || workingLine === originalLine) continue;

        const primary = matchedEntries[0];
        const originalSelector = matchedEntries.map((e) => e.match.originalSelector).join(' & ');
        const healedSelector = matchedEntries.map((e) => e.match.healedSelector).join(' & ');
        const combinedReason =
          matchedEntries.length === 1
            ? buildVietnameseReason(primary.rename)
            : matchedEntries.map((e) => buildVietnameseReason(e.rename)).join(' · ');
        const minConfidence = Math.min(...matchedEntries.map((e) => e.confidence));
        const id = `heal-${shortHash(
          `${run.id}:${spec.relativePath}:${specLine}:${originalSelector}->${healedSelector}`,
        )}`;

        proposals.push({
          id,
          specFilePath: spec.relativePath,
          specLine,
          specEndLine: specLine,
          originalSelector,
          healedSelector,
          strategy: primary.rename.strategy,
          confidence: minConfidence,
          reason: combinedReason,
          sourceTemplateFile: primary.rename.newAnchor.filePath,
          sourceTemplateLine: primary.rename.newAnchor.lineNumber,
          beforeSpecLine: originalLine,
          afterSpecLine: workingLine,
          canAutoPatch: minConfidence >= 0.85,
        });
      }
    }
  }

  proposals.sort(
    (a, b) =>
      b.confidence - a.confidence ||
      a.specFilePath.localeCompare(b.specFilePath) ||
      a.specLine - b.specLine,
  );

  return {
    generatedAt: new Date().toISOString(),
    runId: run.id,
    scannedSpecFiles: specFiles.length,
    brokenSelectorsFound: proposals.length,
    proposals,
    ...(truncated ? { truncated: true } : {}),
  };
}

// ============================================================================
// Safe Atomic Patch & Undo Delegation (reuses ../rules/local-patch.js)
// ============================================================================

export async function applySelfHealingProposal(
  repoPath: string,
  proposal: SelfHealingProposal,
): Promise<AppliedLocalPatchSummary> {
  if (!proposal || !proposal.specFilePath || !Number.isInteger(proposal.specLine) || proposal.specLine < 1) {
    throw new Error('Invalid SelfHealingProposal: valid specFilePath and positive integer specLine are required.');
  }
  const normalizedSpecPath = proposal.specFilePath.replace(/\\/g, '/').replace(/^\.\//, '');
  if (
    !SPEC_FILE_RE.test(normalizedSpecPath) ||
    normalizedSpecPath.startsWith('/') ||
    normalizedSpecPath.split('/').some((seg) => seg === '..' || seg.toLowerCase() === '.git')
  ) {
    throw new Error(`Rejected unsafe or non-spec target path "${proposal.specFilePath}".`);
  }
  if (!proposal.canAutoPatch) {
    throw new Error(`Proposal "${proposal.id}" is marked as non-auto-patchable.`);
  }
  if (typeof proposal.afterSpecLine !== 'string' || proposal.afterSpecLine.trim().length === 0) {
    throw new Error(`Proposal "${proposal.id}" is missing a valid replacement spec line.`);
  }

  // Verify the target spec line on disk matches proposal.beforeSpecLine before patching
  let effectiveLine = proposal.specLine;
  const repoReal = await fs.realpath(repoPath);
  const fullTargetPath = path.resolve(repoReal, normalizedSpecPath);
  const targetReal = await fs.realpath(fullTargetPath);
  const relFromRepo = path.relative(repoReal, targetReal);
  const relFromRepoPosix = toPosixPath(relFromRepo);
  if (
    !relFromRepoPosix ||
    relFromRepoPosix === '..' ||
    relFromRepoPosix.startsWith('../') ||
    path.isAbsolute(relFromRepo) ||
    relFromRepoPosix.split('/').some((seg) => seg.toLowerCase() === '.git')
  ) {
    throw new Error(
      `Rejected unsafe target path outside repository or inside ".git/": "${proposal.specFilePath}".`,
    );
  }
  // Re-validate SPEC_FILE_RE AFTER fs.realpath so in-repo symlinks like `e2e/evil.spec.ts -> ../package.json`
  // can NEVER overwrite non-spec files even when applySelfHealingProposal is called directly.
  if (!SPEC_FILE_RE.test(relFromRepoPosix)) {
    throw new Error(
      `Rejected non-spec resolved target "${relFromRepoPosix}" for "${proposal.specFilePath}": only .spec/.test/.e2e files may be patched.`,
    );
  }
  const currentContent = await fs.readFile(targetReal, 'utf8');
  const diskLines = currentContent.split(/\r?\n/);

  if (typeof proposal.beforeSpecLine === 'string' && proposal.beforeSpecLine.length > 0) {
    const lineAtSpec =
      effectiveLine >= 1 && effectiveLine <= diskLines.length
        ? diskLines[effectiveLine - 1]
        : undefined;

    if (lineAtSpec !== proposal.beforeSpecLine) {
      // Attempt safe unique relocation within ±20 lines
      const searchStart = Math.max(0, effectiveLine - 21);
      const searchEnd = Math.min(diskLines.length - 1, effectiveLine + 19);
      const matchingLines: number[] = [];
      for (let idx = searchStart; idx <= searchEnd; idx++) {
        if (diskLines[idx] === proposal.beforeSpecLine) {
          matchingLines.push(idx + 1);
        }
      }
      if (matchingLines.length === 1) {
        effectiveLine = matchingLines[0];
      } else {
        throw new Error(
          `409 Conflict: Dòng ${proposal.specLine} trong ${normalizedSpecPath} đã thay đổi so với lúc quét. Vui lòng bấm "Quét lại" trước khi vá.`,
        );
      }
    }
  } else if (effectiveLine > diskLines.length) {
    throw new Error(
      `409 Conflict: Dòng ${proposal.specLine} vượt quá độ dài file ${normalizedSpecPath} (${diskLines.length} dòng).`,
    );
  }

  const lineSpan = Math.max(0, (proposal.specEndLine ?? proposal.specLine) - proposal.specLine);
  const endLine = effectiveLine + lineSpan;
  const syntheticFinding: Finding = {
    id: `self-heal:${proposal.id}`,
    runId: 'self-healing',
    unitId: 'self-healing',
    filePath: relFromRepoPosix,
    line: effectiveLine,
    endLine,
    side: 'RIGHT',
    category: 'consistency',
    severity: 'medium',
    source: 'ast-100',
    ruleId: `autify-self-heal/${proposal.strategy}`,
    ruleName: 'Autify Self-Healing Locator',
    title: `Self-heal selector: ${proposal.originalSelector} → ${proposal.healedSelector}`,
    message: proposal.reason,
    suggestion: proposal.afterSpecLine,
    codeSnippet: proposal.beforeSpecLine,
    decision: 'accepted',
    verified: true,
    confidence: proposal.confidence,
  };

  return applyFindingFixToLocalFile({
    repoPath,
    finding: syntheticFinding,
    suggestedCodeOverride: proposal.afterSpecLine,
  });
}
