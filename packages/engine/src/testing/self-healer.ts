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

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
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
  return Number(clamp(value, 0.65, 0.99).toFixed(2));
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
): ExtractedAnchor[] {
  const anchors: ExtractedAnchor[] = [];
  const seen = new Set<string>();
  const tagName = extractLeadingTagName(line);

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
    case 'class': {
      const re = new RegExp(
        `(?:(?:class|className)\\s*=\\s*["'][^"']*\\b${escaped}\\b[^"']*["']|\\[\\s*class\\.${escaped}\\s*\\])`,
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

  if (isTestIdKind(newAnchor.kind)) {
    const strategy: SelfHealingStrategy = isTestIdKind(oldAnchor.kind)
      ? 'data-testid'
      : 'pr-diff-rename';
    const raw = 0.78 + lexSim * 0.14 + blockBonus + tagBonus;
    return { strategy, confidence: roundConfidence(clamp(raw, 0.80, 0.99)) };
  }

  if (newAnchor.kind === 'aria-label') {
    const raw = 0.74 + lexSim * 0.14 + blockBonus + tagBonus;
    return { strategy: 'aria-role', confidence: roundConfidence(clamp(raw, 0.75, 0.95)) };
  }

  if (newAnchor.kind === 'visible-text') {
    const raw = 0.70 + lexSim * 0.14 + blockBonus + tagBonus;
    return { strategy: 'label-text', confidence: roundConfidence(clamp(raw, 0.70, 0.92)) };
  }

  if (newAnchor.kind === 'id') {
    const raw = 0.76 + lexSim * 0.14 + blockBonus + tagBonus;
    return { strategy: 'pr-diff-rename', confidence: roundConfidence(clamp(raw, 0.76, 0.96)) };
  }

  // class
  const raw = 0.65 + lexSim * 0.18 + blockBonus + tagBonus;
  return { strategy: 'css-similarity', confidence: roundConfidence(clamp(raw, 0.65, 0.91)) };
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
        hunk.lines.forEach((line, lineIndexInHunk) => {
          if (line.type === 'del') {
            const lineNum = line.oldLineNumber ?? hunk.oldStart;
            deletedAnchors.push(
              ...extractAnchorsFromLine(line.content, file.path, hunkIndex, lineIndexInHunk, lineNum),
            );
          } else if (line.type === 'add') {
            const lineNum = line.newLineNumber ?? hunk.newStart;
            addedAnchors.push(
              ...extractAnchorsFromLine(line.content, file.path, hunkIndex, lineIndexInHunk, lineNum),
            );
          }
        });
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

          const lexSim = computeLexicalSimilarity(rem.value, add.value);

          const meetsThreshold =
            (sameKindFamily && lexSim >= MIN_LEXICAL_SIMILARITY) ||
            (sameKindFamily && sameReplacementBlock && (sameTag || lineGap <= 3)) ||
            (!sameKindFamily && sameReplacementBlock && sameTag && (lexSim >= 0.20 || lineGap <= 2));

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

async function walkSpecFiles(repoPath: string, limit: number): Promise<string[]> {
  const discovered: string[] = [];

  let rootReal: string;
  try {
    rootReal = await fs.realpath(repoPath);
    const stat = await fs.stat(rootReal);
    if (!stat.isDirectory()) return [];
  } catch {
    return [];
  }

  const queue: string[] = [rootReal];
  while (queue.length > 0 && discovered.length < limit) {
    const currentDir = queue.shift();
    if (!currentDir) break;

    let entries;
    try {
      entries = await fs.readdir(currentDir, { withFileTypes: true });
    } catch {
      continue;
    }

    // Sort deterministically so results are reproducible
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (discovered.length >= limit) break;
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
        discovered.push(rel);
      }
    }
  }

  return discovered;
}

async function collectSpecFilesToScan(run: ReviewRun): Promise<SpecFileContent[]> {
  const specMap = new Map<string, SpecFileContent>();

  // 1. Recursively scan local repository spec/test files
  if (run.repoPath && run.repoPath.trim().length > 0) {
    const repoSpecPaths = await walkSpecFiles(run.repoPath, MAX_SPEC_FILES);
    for (const relPath of repoSpecPaths) {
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

  return Array.from(specMap.values());
}

// ============================================================================
// Step C & D: Spec Selector Matching & Self-Healing Proposal Construction
// ============================================================================

interface LineSelectorMatch {
  originalSelector: string;
  healedSelector: string;
  afterSpecLine: string;
}

function formatCssSelectorForAnchor(anchor: ExtractedAnchor): string {
  switch (anchor.kind) {
    case 'data-testid':
    case 'data-cy':
    case 'data-test':
      return `[${anchor.attrName ?? anchor.kind}="${anchor.value}"]`;
    case 'id':
      return `#${anchor.value}`;
    case 'aria-label':
      return `[aria-label="${anchor.value}"]`;
    case 'class':
      return `.${anchor.value}`;
    case 'visible-text':
      return `text=${anchor.value}`;
  }
}

function matchAndHealSpecLine(line: string, rename: AnchorRename): LineSelectorMatch | null {
  const { oldAnchor, newAnchor } = rename;
  const oldEsc = escapeRegex(oldAnchor.value);
  const newVal = newAnchor.value;
  const newCss = formatCssSelectorForAnchor(newAnchor);

  // 1. data-testid / data-cy / data-test references
  if (isTestIdKind(oldAnchor.kind)) {
    const oldAttr = oldAnchor.attrName ?? oldAnchor.kind;
    const oldAttrEsc = escapeRegex(oldAttr);

    // 1a. getByTestId('old') / findByTestId('old') / queryByTestId('old')
    const getByTestIdRe = new RegExp(
      `\\b((?:get|find|query)(?:All)?ByTestId)\\(\\s*(['"\`])${oldEsc}\\2\\s*\\)`,
      'g',
    );
    if (getByTestIdRe.test(line)) {
      let healedSelector: string;
      let afterSpecLine: string;
      if (isTestIdKind(newAnchor.kind)) {
        healedSelector = `getByTestId('${newVal}')`;
        afterSpecLine = line.replace(
          getByTestIdRe,
          (_m, fnName: string, quote: string) => `${fnName}(${quote}${newVal}${quote})`,
        );
      } else if (newAnchor.kind === 'aria-label') {
        healedSelector = `getByLabel('${newVal}')`;
        afterSpecLine = line.replace(
          getByTestIdRe,
          (_m, _fnName: string, quote: string) => `getByLabel(${quote}${newVal}${quote})`,
        );
      } else {
        healedSelector = `locator('${newCss}')`;
        afterSpecLine = line.replace(
          getByTestIdRe,
          () => `locator('${newCss.replace(/'/g, "\\'")}')`,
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
      const afterSpecLine = line.replace(attrSelectorRe, (_m, innerQuote: string) => {
        if (isTestIdKind(newAnchor.kind)) {
          const targetAttr = newAnchor.attrName ?? newAnchor.kind;
          const q = innerQuote || '"';
          return `[${targetAttr}=${q}${newVal}${q}]`;
        }
        return newCss;
      });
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
        (_m, quote: string) => `getElementById(${quote}${newVal}${quote})`,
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
      const afterSpecLine = line.replace(idAttrRe, (_m, q: string) =>
        newAnchor.kind === 'id' ? `[id=${q || '"'}${newVal}${q || '"'}]` : newCss,
      );
      if (afterSpecLine !== line) {
        return {
          originalSelector: `[id="${oldAnchor.value}"]`,
          healedSelector: newCss,
          afterSpecLine,
        };
      }
    }

    // #old-id inside selector calls or quoted CSS strings
    const hashIdRe = new RegExp(
      `(['"\`][^'"\`]*?)(?<![\\w-])#${oldEsc}(?![\\w-])([^'"\`]*?\\1)`,
      'g',
    );
    if (hashIdRe.test(line)) {
      const afterSpecLine = line.replace(
        hashIdRe,
        (_m, prefix: string, suffix: string) => `${prefix}${newCss}${suffix}`,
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

  // 3. CSS class references: .old-class inside locator/querySelector/By.css/cy.get/$ or toHaveClass/classList
  if (oldAnchor.kind === 'class') {
    const dotClassRe = new RegExp(
      `(['"\`][^'"\`]*?)(?<![\\w-])\\.${oldEsc}(?![\\w-])([^'"\`]*?\\1)`,
      'g',
    );
    if (dotClassRe.test(line)) {
      // Avoid rewriting file paths/imports (e.g. './foo.old-class.ts' or import statements)
      if (!/^\s*import\s+/.test(line) && !/\brequire\s*\(/.test(line)) {
        const afterSpecLine = line.replace(dotClassRe, (full, prefix: string, suffix: string) => {
          // Ensure outer quote doesn't collide with quotes inside newCss (e.g. [data-testid="..."])
          const outerQuote = prefix[0];
          let safeReplacement = newCss;
          if (outerQuote === '"' && safeReplacement.includes('"')) {
            safeReplacement = safeReplacement.replace(/"/g, "'");
          } else if (outerQuote === "'" && safeReplacement.includes("'")) {
            safeReplacement = safeReplacement.replace(/'/g, '"');
          }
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
          (_m, method: string, quote: string) => `${method}(${quote}${newVal}${quote})`,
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

  // 4. aria-label references: getByLabel('old'), getByRole(..., { name: 'old' }), [aria-label="old"]
  if (oldAnchor.kind === 'aria-label') {
    const getByLabelRe = new RegExp(
      `\\b((?:get|find|query)(?:All)?ByLabel(?:Text)?)\\(\\s*(['"\`])${oldEsc}\\2`,
      'g',
    );
    if (getByLabelRe.test(line)) {
      const afterSpecLine = line.replace(
        getByLabelRe,
        (_m, fnName: string, quote: string) => `${fnName}(${quote}${newVal}${quote}`,
      );
      if (afterSpecLine !== line) {
        return {
          originalSelector: `getByLabel('${oldAnchor.value}')`,
          healedSelector: `getByLabel('${newVal}')`,
          afterSpecLine,
        };
      }
    }

    const roleNameRe = new RegExp(
      `\\b((?:get|find|query)(?:All)?ByRole\\([^)]*\\bname\\s*:\\s*)(['"\`])${oldEsc}\\2`,
      'g',
    );
    if (roleNameRe.test(line)) {
      const afterSpecLine = line.replace(
        roleNameRe,
        (_m, prefix: string, quote: string) => `${prefix}${quote}${newVal}${quote}`,
      );
      if (afterSpecLine !== line) {
        return {
          originalSelector: `getByRole(..., { name: '${oldAnchor.value}' })`,
          healedSelector: `getByRole(..., { name: '${newVal}' })`,
          afterSpecLine,
        };
      }
    }

    const ariaAttrRe = new RegExp(
      `\\[\\s*aria-label\\s*=\\s*(["']?)${oldEsc}\\1\\s*\\]`,
      'g',
    );
    if (ariaAttrRe.test(line)) {
      const afterSpecLine = line.replace(ariaAttrRe, (_m, q: string) =>
        newAnchor.kind === 'aria-label'
          ? `[aria-label=${q || '"'}${newVal}${q || '"'}]`
          : newCss,
      );
      if (afterSpecLine !== line) {
        return {
          originalSelector: `[aria-label="${oldAnchor.value}"]`,
          healedSelector: newCss,
          afterSpecLine,
        };
      }
    }
  }

  // 5. visible-text references: getByRole(..., { name: 'old' }), getByText('old'), contains('old'), text=old
  if (oldAnchor.kind === 'visible-text') {
    const roleNameRe = new RegExp(
      `\\b((?:get|find|query)(?:All)?ByRole\\([^)]*\\bname\\s*:\\s*)(['"\`])${oldEsc}\\2`,
      'g',
    );
    if (roleNameRe.test(line)) {
      const afterSpecLine = line.replace(
        roleNameRe,
        (_m, prefix: string, quote: string) => `${prefix}${quote}${newVal}${quote}`,
      );
      if (afterSpecLine !== line) {
        return {
          originalSelector: `getByRole(..., { name: '${oldAnchor.value}' })`,
          healedSelector: `getByRole(..., { name: '${newVal}' })`,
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
        (_m, fnName: string, quote: string) => `${fnName}(${quote}${newVal}${quote}`,
      );
      if (afterSpecLine !== line) {
        return {
          originalSelector: `text="${oldAnchor.value}"`,
          healedSelector: `text="${newVal}"`,
          afterSpecLine,
        };
      }
    }

    const pwTextLocatorRe = new RegExp(`(['"\`])text=${oldEsc}\\1`, 'g');
    if (pwTextLocatorRe.test(line)) {
      const afterSpecLine = line.replace(
        pwTextLocatorRe,
        (_m, quote: string) => `${quote}text=${newVal}${quote}`,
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

export async function analyzePrSelfHealing(run: ReviewRun): Promise<SelfHealingReport> {
  const anchorRenames = extractAnchorRenamesFromPr(run);
  const specFiles = await collectSpecFilesToScan(run);

  const proposals: SelfHealingProposal[] = [];
  const seenProposalKeys = new Set<string>();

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
        const line = lines[i];
        const trimmed = line.trim();
        if (
          trimmed.length === 0 ||
          trimmed.startsWith('//') ||
          trimmed.startsWith('/*') ||
          trimmed.startsWith('*')
        ) {
          continue;
        }

        const specLine = i + 1;

        for (const rename of rankedRenames) {
          const matched = matchAndHealSpecLine(line, rename);
          if (!matched) continue;

          const dedupeKey = `${spec.relativePath}:${specLine}:${matched.originalSelector}`;
          if (seenProposalKeys.has(dedupeKey)) continue;
          seenProposalKeys.add(dedupeKey);

          const proximityBoost = pathProximityBonus(spec.relativePath, rename.oldAnchor.filePath);
          const finalConfidence = roundConfidence(rename.confidence + proximityBoost);
          const id = `heal-${shortHash(
            `${run.id}:${spec.relativePath}:${specLine}:${matched.originalSelector}->${matched.healedSelector}`,
          )}`;

          proposals.push({
            id,
            specFilePath: spec.relativePath,
            specLine,
            specEndLine: specLine,
            originalSelector: matched.originalSelector,
            healedSelector: matched.healedSelector,
            strategy: rename.strategy,
            confidence: finalConfidence,
            reason: buildVietnameseReason(rename),
            sourceTemplateFile: rename.newAnchor.filePath,
            sourceTemplateLine: rename.newAnchor.lineNumber,
            beforeSpecLine: line,
            afterSpecLine: matched.afterSpecLine,
            canAutoPatch: true,
          });
        }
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
  };
}

// ============================================================================
// Safe Atomic Patch & Undo Delegation (reuses ../rules/local-patch.js)
// ============================================================================

export async function applySelfHealingProposal(
  repoPath: string,
  proposal: SelfHealingProposal,
): Promise<AppliedLocalPatchSummary> {
  if (!proposal || !proposal.specFilePath || !Number.isFinite(proposal.specLine)) {
    throw new Error('Invalid SelfHealingProposal: specFilePath and specLine are required.');
  }
  if (!proposal.canAutoPatch) {
    throw new Error(`Proposal "${proposal.id}" is marked as non-auto-patchable.`);
  }
  if (typeof proposal.afterSpecLine !== 'string' || proposal.afterSpecLine.trim().length === 0) {
    throw new Error(`Proposal "${proposal.id}" is missing a valid replacement spec line.`);
  }

  const endLine = proposal.specEndLine ?? proposal.specLine;
  const syntheticFinding: Finding = {
    id: `self-heal:${proposal.id}`,
    runId: 'self-healing',
    unitId: 'self-healing',
    filePath: proposal.specFilePath,
    line: proposal.specLine,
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
