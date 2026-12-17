import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type {
  DryRunRuleMatch,
  DryRunRuleRequest,
  DryRunRuleResponse,
  DryRunRuleTestResult,
  ParsedFileDiff,
  ReviewRule,
  ReviewRun,
} from '@prism/shared';
import {
  matchesAnyPathPattern,
  stripTsCommentsAndStrings,
} from '../analyzer/angular-ast-rules.js';
import {
  inferAstGrepLanguageKey,
  isSupportedAstGrepFile,
  matchAstGrepInContent,
  validateAstGrepPattern,
} from '../analyzer/ast-grep-runner.js';
import { matchesRuleGlobs } from './loader.js';

const OVERLY_BROAD_PATTERNS = new Set([
  '.*',
  '.+',
  '^.*$',
  '^.+$',
  '^.$',
  '.',
  '\\w+',
  '\\w*',
  '^\\w+$',
  '\\S+',
  '\\s*',
  '[\\s\\S]+',
  '[\\s\\S]*',
]);

const MAX_DRY_RUN_AST_GREP_MATCHES_PER_FILE = 8;
const TS_JS_FILE_RE = /\.[cm]?[jt]sx?$/i;

interface BranchAtom {
  raw: string;
  charSet: Set<number>;
  isRepeating: boolean;
  isOptional: boolean;
}

interface GroupFrame {
  hasQuantifier: boolean;
  hasOptional: boolean;
  hasAlternation: boolean;
  isLookaround: boolean;
  branches: string[];
  currentBranch: string;
  branchAtomLists: BranchAtom[][];
  currentAtoms: BranchAtom[];
}

function readQuantifierAt(
  pattern: string,
  idx: number
): { isRepeating: boolean; isOptional: boolean; nextIdx: number } | null {
  const ch = pattern[idx];
  if (ch === '*') {
    const lazy = pattern[idx + 1] === '?' ? 1 : 0;
    return { isRepeating: true, isOptional: true, nextIdx: idx + 1 + lazy };
  }
  if (ch === '+') {
    const lazy = pattern[idx + 1] === '?' ? 1 : 0;
    return { isRepeating: true, isOptional: false, nextIdx: idx + 1 + lazy };
  }
  if (ch === '?') {
    const lazy = pattern[idx + 1] === '?' ? 1 : 0;
    return { isRepeating: false, isOptional: true, nextIdx: idx + 1 + lazy };
  }
  if (ch === '{') {
    const m = pattern.slice(idx).match(/^\{(\d+)(?:,(\d*))?\}(\??)/);
    if (m) {
      const min = Number(m[1]);
      const maxStr = m[2];
      const isRepeating = maxStr === '' || (maxStr !== undefined ? Number(maxStr) > 1 : min > 1);
      const isOptional = min === 0;
      return { isRepeating, isOptional, nextIdx: idx + m[0].length };
    }
  }
  return null;
}

function addShorthandClassToSet(escChar: string, target: Set<number>): void {
  const addRange = (from: number, to: number) => {
    for (let c = from; c <= to; c++) target.add(c);
  };
  switch (escChar) {
    case 'd':
      addRange(48, 57); // 0-9
      break;
    case 'D':
      for (let c = 0; c < 128; c++) {
        if (c < 48 || c > 57) target.add(c);
      }
      break;
    case 'w':
      addRange(48, 57);
      addRange(65, 90);
      addRange(97, 122);
      target.add(95); // _
      break;
    case 'W':
      for (let c = 0; c < 128; c++) {
        const isWord =
          (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
        if (!isWord) target.add(c);
      }
      break;
    case 's':
      for (const c of [9, 10, 11, 12, 13, 32]) target.add(c);
      break;
    case 'S':
      for (let c = 0; c < 128; c++) {
        if (![9, 10, 11, 12, 13, 32].includes(c)) target.add(c);
      }
      break;
    case 'n':
      target.add(10);
      break;
    case 'r':
      target.add(13);
      break;
    case 't':
      target.add(9);
      break;
    case 'f':
      target.add(12);
      break;
    case 'v':
      target.add(11);
      break;
    default:
      target.add(escChar.charCodeAt(0));
      break;
  }
}

function parseAtomCharSet(atom: string): Set<number> {
  const result = new Set<number>();
  if (!atom) return result;

  if (atom === '.') {
    for (let c = 0; c < 128; c++) {
      if (c !== 10 && c !== 13) result.add(c);
    }
    return result;
  }

  if (atom.startsWith('\\') && atom.length >= 2) {
    addShorthandClassToSet(atom[1], result);
    return result;
  }

  if (atom.startsWith('[') && atom.endsWith(']') && atom.length >= 2) {
    const inner = atom.slice(1, -1);
    let idx = 0;
    const negated = inner[0] === '^';
    if (negated) idx = 1;

    const positive = new Set<number>();
    const readCharCode = (pos: number): { code: number | null; nextPos: number; isClass?: boolean } => {
      if (pos >= inner.length) return { code: null, nextPos: pos };
      if (inner[pos] === '\\' && pos + 1 < inner.length) {
        const esc = inner[pos + 1];
        if ('dDwWsS'.includes(esc)) {
          addShorthandClassToSet(esc, positive);
          return { code: null, nextPos: pos + 2, isClass: true };
        }
        const temp = new Set<number>();
        addShorthandClassToSet(esc, temp);
        const first = temp.values().next().value;
        return { code: typeof first === 'number' ? first : esc.charCodeAt(0), nextPos: pos + 2 };
      }
      return { code: inner.charCodeAt(pos), nextPos: pos + 1 };
    };

    while (idx < inner.length) {
      const startTok = readCharCode(idx);
      idx = startTok.nextPos;
      if (startTok.isClass) continue;
      if (startTok.code === null) break;

      if (inner[idx] === '-' && idx + 1 < inner.length) {
        const endTok = readCharCode(idx + 1);
        if (!endTok.isClass && endTok.code !== null && endTok.code >= startTok.code) {
          const lo = Math.max(0, startTok.code);
          const hi = Math.min(127, endTok.code);
          for (let c = lo; c <= hi; c++) positive.add(c);
          idx = endTok.nextPos;
          continue;
        }
      }
      positive.add(startTok.code);
    }

    if (negated) {
      for (let c = 0; c < 128; c++) {
        if (!positive.has(c)) result.add(c);
      }
    } else {
      for (const c of positive) result.add(c);
    }
    return result;
  }

  result.add(atom.charCodeAt(0));
  return result;
}

function tokenizeBranch(branch: string): string[] {
  const tokens: string[] = [];
  let i = 0;
  while (i < branch.length) {
    const ch = branch[i];
    if (ch === '\\' && i + 1 < branch.length) {
      const esc = branch.slice(i, i + 2);
      // Ignore zero-width boundary anchors (\b, \B)
      if (esc !== '\\b' && esc !== '\\B') {
        tokens.push(esc);
      }
      i += 2;
      continue;
    }
    if (ch === '[') {
      let j = i + 1;
      if (branch[j] === '^') j++;
      if (branch[j] === ']') j++;
      while (j < branch.length) {
        if (branch[j] === '\\' && j + 1 < branch.length) {
          j += 2;
          continue;
        }
        if (branch[j] === ']') {
          j++;
          break;
        }
        j++;
      }
      tokens.push(branch.slice(i, j));
      i = j;
      continue;
    }
    if (ch === '^' || ch === '$') {
      i++;
      continue;
    }
    tokens.push(ch);
    i++;
  }
  return tokens;
}

function charSetsIntersect(a: Set<number>, b: Set<number>): boolean {
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  for (const code of small) {
    if (large.has(code)) return true;
  }
  return false;
}

function branchesOverlap(branches: string[]): boolean {
  const cleaned = branches.map((b) => b.trim()).filter((b) => b.length > 0);
  if (cleaned.length < 2) return false;

  const tokenized = cleaned.map((b) => tokenizeBranch(b));
  const charSets = tokenized.map((toks) => toks.map((t) => parseAtomCharSet(t)));

  for (let i = 0; i < cleaned.length; i++) {
    for (let j = i + 1; j < cleaned.length; j++) {
      if (cleaned[i] === cleaned[j]) return true;
      const toksA = charSets[i];
      const toksB = charSets[j];
      const minLen = Math.min(toksA.length, toksB.length);
      if (minLen === 0) continue;

      let allPositionsOverlap = true;
      for (let k = 0; k < minLen; k++) {
        if (!charSetsIntersect(toksA[k], toksB[k])) {
          allPositionsOverlap = false;
          break;
        }
      }
      if (allPositionsOverlap) {
        return true;
      }
    }
  }
  return false;
}

function expandOptionalAtomVariants(atoms: BranchAtom[], maxVariants = 16): Array<Set<number>[]> {
  let variants: Array<Set<number>[]> = [[]];
  for (const atom of atoms) {
    if (atom.charSet.size === 0) continue;
    if (atom.isOptional) {
      const next: Array<Set<number>[]> = [];
      for (const v of variants) {
        next.push(v);
        if (next.length < maxVariants) {
          next.push([...v, atom.charSet]);
        }
        if (next.length >= maxVariants) break;
      }
      variants = next;
    } else {
      variants = variants.map((v) => [...v, atom.charSet]);
    }
  }
  return variants;
}

function branchHasOptionalOverlap(atoms: BranchAtom[]): boolean {
  const meaningful = atoms.filter((a) => a.charSet.size > 0);
  if (meaningful.length === 0) return false;
  // If every atom in the repeated branch is optional (can match empty), repetition is ambiguous
  if (meaningful.every((a) => a.isOptional)) {
    return true;
  }
  // Check whether any optional atom overlaps with another atom in the same repeated branch
  // (catches (a?a)+, (a?a?a)+, (.?.)+, (a{0,1}a)+, etc.)
  for (let i = 0; i < meaningful.length; i++) {
    if (!meaningful[i].isOptional) continue;
    for (let j = 0; j < meaningful.length; j++) {
      if (i === j) continue;
      if (charSetsIntersect(meaningful[i].charSet, meaningful[j].charSet)) {
        return true;
      }
    }
  }
  return false;
}

function atomBranchesOverlap(branchAtomLists: BranchAtom[][]): boolean {
  const nonEmpty = branchAtomLists.filter((list) => list.length > 0);
  if (nonEmpty.length < 2) return false;

  const variantLists = nonEmpty.map((atoms) => expandOptionalAtomVariants(atoms));
  for (let i = 0; i < variantLists.length; i++) {
    for (let j = i + 1; j < variantLists.length; j++) {
      for (const vA of variantLists[i]) {
        for (const vB of variantLists[j]) {
          const minLen = Math.min(vA.length, vB.length);
          if (minLen === 0) return true;
          let allOverlap = true;
          for (let k = 0; k < minLen; k++) {
            if (!charSetsIntersect(vA[k], vB[k])) {
              allOverlap = false;
              break;
            }
          }
          if (allOverlap) return true;
        }
      }
    }
  }
  return false;
}

function hasAdjacentOverlappingRepeatingAtoms(atoms: BranchAtom[]): boolean {
  for (let i = 0; i < atoms.length - 1; i++) {
    const cur = atoms[i];
    if (!cur.isRepeating || cur.charSet.size === 0) continue;
    // Check immediate next atom OR next atom after optional whitespace separator
    const next = atoms[i + 1];
    if (next.isRepeating && next.charSet.size > 0 && charSetsIntersect(cur.charSet, next.charSet)) {
      return true;
    }
    if (
      i + 2 < atoms.length &&
      (next.raw === '\\s' || next.raw === ' ') &&
      next.isOptional &&
      atoms[i + 2].isRepeating &&
      charSetsIntersect(cur.charSet, atoms[i + 2].charSet)
    ) {
      return true;
    }
  }
  return false;
}

function detectCatastrophicBacktracking(pattern: string): string | null {
  const stack: GroupFrame[] = [
    {
      hasQuantifier: false,
      hasOptional: false,
      hasAlternation: false,
      isLookaround: false,
      branches: [],
      currentBranch: '',
      branchAtomLists: [],
      currentAtoms: [],
    },
  ];

  let inCharClass = false;
  let charClassBuf = '';
  let i = 0;
  let justClosedGroup: GroupFrame | null = null;

  const pushAtom = (raw: string): void => {
    const top = stack[stack.length - 1];
    const isAnchor = raw === '^' || raw === '$' || raw === '\\b' || raw === '\\B';
    top.currentAtoms.push({
      raw,
      charSet: isAnchor ? new Set<number>() : parseAtomCharSet(raw),
      isRepeating: false,
      isOptional: false,
    });
  };

  while (i < pattern.length) {
    const ch = pattern[i];

    // Escaped sequence
    if (ch === '\\') {
      const esc = pattern.slice(i, i + 2);
      if (inCharClass) {
        charClassBuf += esc;
      } else {
        // Handle named backreference \k<name> as a single token
        if (esc === '\\k' && pattern[i + 2] === '<') {
          const closeAngle = pattern.indexOf('>', i + 3);
          if (closeAngle !== -1) {
            const fullBackref = pattern.slice(i, closeAngle + 1);
            stack[stack.length - 1].currentBranch += fullBackref;
            pushAtom('.');
            justClosedGroup = null;
            i = closeAngle + 1;
            continue;
          }
        }
        stack[stack.length - 1].currentBranch += esc;
        pushAtom(esc);
      }
      justClosedGroup = null;
      i += 2;
      continue;
    }

    if (inCharClass) {
      charClassBuf += ch;
      if (ch === ']') {
        inCharClass = false;
        stack[stack.length - 1].currentBranch += charClassBuf;
        pushAtom(charClassBuf);
        charClassBuf = '';
      }
      i++;
      continue;
    }

    if (ch === '[') {
      inCharClass = true;
      charClassBuf = '[';
      justClosedGroup = null;
      i++;
      // Handle leading ^ and literal ] at start of character class e.g. [^]a] or []a]
      if (pattern[i] === '^') {
        charClassBuf += '^';
        i++;
      }
      if (pattern[i] === ']') {
        charClassBuf += ']';
        i++;
      }
      continue;
    }

    if (ch === '(') {
      let advance = 1;
      let isLookaround = false;
      // Skip non-capturing / lookahead / named capture group prefixes: (?:, (?=, (?!, (?<=, (?<!, (?<name>
      if (pattern[i + 1] === '?') {
        const prefix = pattern.slice(i, i + 4);
        if (prefix.startsWith('(?<=') || prefix.startsWith('(?<!')) {
          advance = 4;
          isLookaround = true;
        } else if (pattern[i + 2] === '<') {
          const closeAngle = pattern.indexOf('>', i + 3);
          if (closeAngle !== -1) {
            advance = closeAngle - i + 1;
          }
        } else if (prefix.startsWith('(?=') || prefix.startsWith('(?!')) {
          advance = 3;
          isLookaround = true;
        } else if (prefix.startsWith('(?:')) {
          advance = 3;
        }
      }
      stack.push({
        hasQuantifier: false,
        hasOptional: false,
        hasAlternation: false,
        isLookaround,
        branches: [],
        currentBranch: '',
        branchAtomLists: [],
        currentAtoms: [],
      });
      justClosedGroup = null;
      i += advance;
      continue;
    }

    if (ch === '|') {
      const top = stack[stack.length - 1];
      top.hasAlternation = true;
      top.branches.push(top.currentBranch);
      top.currentBranch = '';
      top.branchAtomLists.push(top.currentAtoms);
      top.currentAtoms = [];
      justClosedGroup = null;
      i++;
      continue;
    }

    if (ch === ')') {
      if (stack.length > 1) {
        const closed = stack.pop()!;
        closed.branches.push(closed.currentBranch);
        closed.branchAtomLists.push(closed.currentAtoms);
        for (const atomList of closed.branchAtomLists) {
          if (hasAdjacentOverlappingRepeatingAtoms(atomList)) {
            return 'Adjacent overlapping unbounded quantifiers detected (polynomial ReDoS risk).';
          }
        }
        const parent = stack[stack.length - 1];
        // Propagate inner quantifier & optional presence upward (including lookarounds to match isCustomRegexSafe!)
        if (closed.hasQuantifier) {
          parent.hasQuantifier = true;
        }
        if (closed.hasOptional && !closed.isLookaround) {
          parent.hasOptional = true;
        }
        // Propagate nested group content into parent branch so e.g. (([a-z])|a)+ or ((a|b)|a)+ is detected
        if (!closed.isLookaround) {
          if (closed.branches.length === 1) {
            parent.currentBranch += closed.branches[0];
            parent.currentAtoms.push(...closed.branchAtomLists[0]);
          } else if (closed.hasAlternation) {
            parent.hasAlternation = true;
            const prefix = parent.currentBranch;
            for (let bi = 0; bi < closed.branches.length - 1; bi++) {
              parent.branches.push(prefix + closed.branches[bi]);
            }
            parent.currentBranch = prefix + closed.branches[closed.branches.length - 1];

            // Also push a union atom summary into parent.currentAtoms for adjacent quantifier analysis
            const unionSet = new Set<number>();
            for (const list of closed.branchAtomLists) {
              for (const a of list) {
                for (const code of a.charSet) unionSet.add(code);
              }
            }
            parent.currentAtoms.push({
              raw: `(${closed.branches.join('|')})`,
              charSet: unionSet,
              isRepeating: false,
              isOptional: false,
            });
          }
        }
        justClosedGroup = closed;
      }
      i++;
      continue;
    }

    const quant = readQuantifierAt(pattern, i);
    if (quant) {
      const top = stack[stack.length - 1];
      const lastAtom = top.currentAtoms[top.currentAtoms.length - 1];
      if (lastAtom) {
        if (quant.isRepeating) lastAtom.isRepeating = true;
        if (quant.isOptional) lastAtom.isOptional = true;
      }

      if (quant.isOptional) {
        top.hasOptional = true;
      }

      if (quant.isRepeating) {
        if (justClosedGroup) {
          if (justClosedGroup.hasQuantifier) {
            return 'Nested quantifiers detected (catastrophic backtracking / ReDoS risk), e.g. (\\w+)+ or (.*)+.';
          }
          if (
            justClosedGroup.hasAlternation &&
            (branchesOverlap(justClosedGroup.branches) ||
              atomBranchesOverlap(justClosedGroup.branchAtomLists))
          ) {
            return 'Overlapping alternation inside a repeated group detected (ReDoS risk), e.g. (a|aa)+ or (x?a|a)+.';
          }
          if (
            justClosedGroup.hasOptional &&
            justClosedGroup.branchAtomLists.some((atoms) => branchHasOptionalOverlap(atoms))
          ) {
            return 'Optional overlapping quantifier inside a repeated group detected (exponential ReDoS risk), e.g. (a?a)+ or (a{0,1}a)+.';
          }
        }
        top.hasQuantifier = true;
      }
      justClosedGroup = null;
      i = quant.nextIdx;
      continue;
    }

    stack[stack.length - 1].currentBranch += ch;
    pushAtom(ch);
    justClosedGroup = null;
    i++;
  }

  // Finalize root frame and check adjacent overlapping repeating atoms (e.g. [a-z]+[a-z]+[a-z]+!$)
  const rootFrame = stack[0];
  rootFrame.branchAtomLists.push(rootFrame.currentAtoms);
  for (const atomList of rootFrame.branchAtomLists) {
    if (hasAdjacentOverlappingRepeatingAtoms(atomList)) {
      return 'Adjacent overlapping unbounded quantifiers detected (polynomial ReDoS risk), e.g. [a-z]+[a-z]+ or .*.*.';
    }
  }

  // Detect quantified numeric AND named backreferences e.g. (\w+)\1+ or (?<a>a+)\k<a>+
  if (/\\(?:[1-9]|k<[^>]+>)(?:[+*]|\{\s*\d+\s*,\s*\d*\s*\})/.test(pattern)) {
    return 'Quantified backreference detected (catastrophic backtracking / ReDoS risk).';
  }
  // Exact parity with isCustomRegexSafe: reject adjacent or whitespace-separated unbounded wildcards
  if (/(?:\.\*|\.\+|\\w\+|\\S\+)\s*(?:\.\*|\.\+|\\w\+|\\S\+)/.test(pattern)) {
    return 'Adjacent overlapping unbounded wildcards detected (polynomial ReDoS risk), e.g. .*.* or \\S+ .*.';
  }
  if (/(?:^|[^\\])(?:\.[+*]\??\.[+*]|\\w[+*]\??\\w[+*]|\\d[+*]\??\\d[+*]|\\s[+*]\??\\s[+*]|\\S[+*]\??\\S[+*])/.test(pattern)) {
    return 'Adjacent overlapping unbounded quantifiers detected (polynomial ReDoS risk), e.g. .*.* or \\w+\\w+.';
  }

  return null;
}

export function checkRegexSafety(pattern: string): { safe: boolean; warning?: string } {
  const trimmed = (pattern ?? '').trim();
  if (!trimmed) {
    return { safe: false, warning: 'Regex pattern is empty.' };
  }

  let compiled: RegExp;
  try {
    compiled = new RegExp(trimmed);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { safe: false, warning: `Invalid RegExp syntax: ${msg}` };
  }

  if (OVERLY_BROAD_PATTERNS.has(trimmed)) {
    return {
      safe: false,
      warning: `Pattern \`${trimmed}\` is overly broad and would match almost every line.`,
    };
  }

  if (compiled.test('')) {
    return {
      safe: false,
      warning: 'Pattern matches empty strings and would cause excessive false positives.',
    };
  }

  const redosWarning = detectCatastrophicBacktracking(trimmed);
  if (redosWarning) {
    return { safe: false, warning: redosWarning };
  }

  return { safe: true };
}

function isNonTsOnlyRule(globs: string[]): boolean {
  if (!globs || globs.length === 0) return false;
  const positives = globs.filter((g) => !g.startsWith('!'));
  if (positives.length === 0) return false;
  return positives.every((g) => /\.(html|scss|css|sass|json|md)$/i.test(g));
}

function stripSampleForRule(sample: string, rule: ReviewRule): string {
  if (isNonTsOnlyRule(rule.globs)) {
    return sample
      .replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\r\n]/g, ' '))
      .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\r\n]/g, ' '))
      .replace(/\/\/[^\r\n]*/g, (m) => ' '.repeat(m.length));
  }
  return stripTsCommentsAndStrings(sample);
}

function extractPathFromStructureSample(sample: string): string | null {
  const lines = sample
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return null;

  // Single-line bare path like "src/app/features/orders/foo.const.ts"
  const first = lines[0];
  if (
    lines.length === 1 &&
    !first.includes(' ') &&
    (first.includes('/') || /\.[a-z0-9]+$/i.test(first))
  ) {
    return first.replace(/\\/g, '/').replace(/^\.\//, '');
  }

  // Comment header like "// features/orders/foo.const.ts"
  const commentPath = first.match(/^\/\/\s*([a-zA-Z0-9_@./-]+\.[a-zA-Z0-9]+)\s*$/);
  if (commentPath?.[1]) {
    return commentPath[1].replace(/\\/g, '/').replace(/^\.\//, '');
  }

  return null;
}

function inferRuleAstGrepLanguage(rule: ReviewRule): NonNullable<ReviewRule['astGrepLanguage']> {
  if (rule.astGrepLanguage) {
    return rule.astGrepLanguage;
  }
  const positives = (rule.globs ?? []).filter((g) => !g.startsWith('!'));
  if (positives.length > 0) {
    if (positives.every((g) => /\.(html|htm)$/i.test(g))) return 'html';
    if (positives.every((g) => /\.(scss|sass|css|less)$/i.test(g))) return 'css';
    if (positives.every((g) => /\.(tsx|jsx)$/i.test(g))) return 'tsx';
    if (positives.every((g) => /\.(js|mjs|cjs)$/i.test(g))) return 'javascript';
  }
  return 'typescript';
}

function rangeOverlapsLineSet(startLine: number, endLine: number, lineSet: Set<number>): boolean {
  for (let ln = startLine; ln <= endLine; ln++) {
    if (lineSet.has(ln)) return true;
  }
  return false;
}

function parseIgnoreDirectiveForDryRun(
  lineText: string,
  directive: 'prism-ignore-file' | 'prism-ignore-next-line' | 'prism-ignore-line',
  ruleId?: string,
): boolean {
  const re = new RegExp(`(?:\\/\\/|\\/\\*|<!--|#)\\s*${directive}(?=$|[\\s:,(\\[])([^\\r\\n]*)`, 'i');
  const m = lineText.match(re);
  if (!m) return false;

  const tail = (m[1] ?? '')
    .replace(/-->.*$/, '')
    .replace(/\*\/.*$/, '')
    .replace(/\}?\s*$/, '')
    .replace(/\s+--\s.*$/, '')
    .replace(/^\s*:/, '')
    .trim();

  if (!tail) return true;
  const tokens = tail
    .split(/[\s,]+/)
    .map((t) => t.trim().replace(/^[(\[]+|[)\]]+$/g, ''))
    .filter((t) => t.length > 0);

  if (tokens.length === 0) return false;
  if (tokens.includes('*') || tokens.some((t) => t.toLowerCase() === 'all')) return true;
  if (!ruleId) return false;
  return tokens.includes(ruleId);
}

function isLineIgnoredInRawLines(
  getLine: (line1Based: number) => string | undefined,
  line1Based: number,
  ruleId?: string,
): boolean {
  // 1. Top 5 lines for prism-ignore-file
  for (let ln = 1; ln <= 5; ln++) {
    const text = getLine(ln);
    if (text && /prism-ignore-file/i.test(text)) {
      if (parseIgnoreDirectiveForDryRun(text, 'prism-ignore-file', ruleId)) {
        return true;
      }
    }
  }
  // 2. Target line for prism-ignore-line ONLY
  const target = getLine(line1Based);
  if (target && /prism-ignore-line\b/i.test(target)) {
    if (parseIgnoreDirectiveForDryRun(target, 'prism-ignore-line', ruleId)) {
      return true;
    }
  }
  // 3. Preceding line for prism-ignore-next-line
  if (line1Based > 1) {
    const prev = getLine(line1Based - 1);
    if (prev && /prism-ignore-next-line\b/i.test(prev)) {
      if (parseIgnoreDirectiveForDryRun(prev, 'prism-ignore-next-line', ruleId)) {
        return true;
      }
    }
  }
  return false;
}

function testRuleAgainstSample(
  sample: string,
  rule: ReviewRule,
  regex: RegExp | null,
): { matched: boolean; matchedSnippet?: string } {
  const sampleRawLines = sample.split('\n');
  const getSampleLine = (ln: number): string | undefined => sampleRawLines[ln - 1];

  if (rule.engine === 'ast-grep') {
    if (!rule.pattern?.trim()) {
      return { matched: false };
    }
    const matches = matchAstGrepInContent(
      sample,
      rule.pattern,
      inferRuleAstGrepLanguage(rule),
      rule.fixPattern,
    ).filter((m) => !isLineIgnoredInRawLines(getSampleLine, m.startLine, rule.id));
    if (matches.length > 0) {
      return { matched: true, matchedSnippet: matches[0].text.trim() };
    }
    return { matched: false };
  }

  if (rule.engine === 'structure') {
    const candidatePath = extractPathFromStructureSample(sample);
    if (!candidatePath) {
      return { matched: false };
    }
    if (!matchesRuleGlobs(candidatePath, rule.globs ?? [], rule.excludeGlobs)) {
      return { matched: false };
    }
    const hitsDisallowed =
      Boolean(rule.disallowedPaths?.length) &&
      matchesAnyPathPattern(candidatePath, rule.disallowedPaths);
    const outsideAllowed =
      Boolean(rule.allowedPaths?.length) &&
      !matchesAnyPathPattern(candidatePath, rule.allowedPaths);

    if (!hitsDisallowed && !outsideAllowed) {
      return { matched: false };
    }

    if (regex) {
      const stripped = stripSampleForRule(sample, rule);
      const rawLines = sampleRawLines;
      const strippedLines = stripped.split('\n');
      for (let i = 0; i < strippedLines.length; i++) {
        if (isLineIgnoredInRawLines(getSampleLine, i + 1, rule.id)) continue;
        if (regex.test(strippedLines[i] ?? '')) {
          return { matched: true, matchedSnippet: (rawLines[i] ?? '').trim() || candidatePath };
        }
      }
      return { matched: false };
    }

    return { matched: true, matchedSnippet: candidatePath };
  }

  if (regex) {
    const stripped = stripSampleForRule(sample, rule);
    const rawLines = sampleRawLines;
    const strippedLines = stripped.split('\n');
    for (let i = 0; i < strippedLines.length; i++) {
      if (isLineIgnoredInRawLines(getSampleLine, i + 1, rule.id)) continue;
      if (regex.test(strippedLines[i] ?? '')) {
        return { matched: true, matchedSnippet: (rawLines[i] ?? '').trim() };
      }
    }
    return { matched: false };
  }

  if (rule.engine === 'ai-scoped' && rule.triggers && rule.triggers.length > 0) {
    for (let i = 0; i < sampleRawLines.length; i++) {
      if (isLineIgnoredInRawLines(getSampleLine, i + 1, rule.id)) continue;
      const rawLine = sampleRawLines[i];
      const lowerLine = rawLine.toLowerCase();
      if (rule.triggers.some((t) => t.trim().length > 0 && lowerLine.includes(t.toLowerCase()))) {
        return { matched: true, matchedSnippet: rawLine.trim() };
      }
    }
    return { matched: false };
  }

  return { matched: false };
}

function isSafeGitRefForDryRun(ref: string | undefined): string | null {
  if (!ref || typeof ref !== 'string') return null;
  const trimmed = ref.trim();
  if (
    !trimmed ||
    trimmed.startsWith('-') ||
    trimmed === 'WORKING_TREE' ||
    trimmed.includes('\0') ||
    trimmed.includes('..') ||
    /[\s~^:?*[\]\\]/.test(trimmed)
  ) {
    return null;
  }
  return trimmed;
}

function readGitShowFileForDryRun(
  repoReal: string,
  gitRef: string,
  normPath: string,
): { found: boolean; refValid: boolean; content: string | null } {
  try {
    const content = execFileSync('git', ['show', `${gitRef}:${normPath}`], {
      cwd: repoReal,
      encoding: 'utf8',
      maxBuffer: 8 * 1024 * 1024,
      timeout: 5_000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return { found: true, refValid: true, content };
  } catch {
    try {
      execFileSync('git', ['rev-parse', '--verify', `${gitRef}^{commit}`], {
        cwd: repoReal,
        encoding: 'utf8',
        timeout: 3_000,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      return { found: false, refValid: true, content: null };
    } catch {
      return { found: false, refValid: false, content: null };
    }
  }
}

function getFileContentForDryRun(
  file: ParsedFileDiff,
  repoPath: string,
  run?: ReviewRun | null,
): string | null {
  if (typeof file.newContent === 'string') {
    return file.newContent;
  }
  if (!repoPath) return null;

  let repoReal: string;
  try {
    repoReal = fs.realpathSync(repoPath);
  } catch {
    return null;
  }

  const normPath = file.path.replace(/\\/g, '/').replace(/^\.\//, '');
  if (!normPath || normPath.includes('\0')) return null;

  // On persisted non-working-tree runs (where SQLite stripped file.newContent), read the exact
  // PR headRef commit via `git show <ref>:<path>` instead of dirty/wrong-branch working-tree disk!
  const isWorkingTreeRun = run?.pr?.source === 'working-tree';
  if (run && !isWorkingTreeRun) {
    const candidateRefs = Array.from(
      new Set(
        [
          isSafeGitRefForDryRun(run.headCommitSha),
          isSafeGitRefForDryRun(run.pr?.headRef),
        ].filter((r): r is string => Boolean(r)),
      ),
    );
    let anyValidRef = false;
    for (const ref of candidateRefs) {
      const gitRes = readGitShowFileForDryRun(repoReal, ref, normPath);
      if (gitRes.found && gitRes.content !== null) {
        return gitRes.content;
      }
      if (gitRes.refValid) {
        anyValidRef = true;
      }
    }
    // If the commit ref exists in git but the file wasn't in it, never fall back to wrong-branch disk
    if (anyValidRef) {
      return null;
    }
  }

  try {
    const abs = path.resolve(repoReal, normPath);
    const targetReal = fs.realpathSync(abs);
    const rel = path.relative(repoReal, targetReal);
    if (rel === '' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      return null;
    }
    if (fs.statSync(targetReal).isFile()) {
      return fs.readFileSync(targetReal, 'utf8');
    }
  } catch {
    // fall back to hunk lines
  }
  return null;
}

function getAddedEntriesFromFile(file: ParsedFileDiff): Array<{ line: number; content: string }> {
  const entries: Array<{ line: number; content: string }> = [];
  const seen = new Set<number>();
  for (const hunk of file.hunks) {
    for (const dl of hunk.lines) {
      if (dl.type === 'add' && dl.newLineNumber !== null && !seen.has(dl.newLineNumber)) {
        seen.add(dl.newLineNumber);
        entries.push({ line: dl.newLineNumber, content: dl.content });
      }
    }
  }
  return entries;
}

export function dryRunRule(req: DryRunRuleRequest, run?: ReviewRun | null): DryRunRuleResponse {
  const { rule } = req;

  let regexSafe = true;
  let regexWarning: string | undefined;
  let compiledRegex: RegExp | null = null;

  const isBuiltInNonPatternEngine =
    rule.engine === 'ast-builtin' || rule.engine === 'duplicate' || rule.engine === 'consistency';

  if (rule.engine === 'ast-grep') {
    const validation = validateAstGrepPattern(rule.pattern ?? '', inferRuleAstGrepLanguage(rule));
    regexSafe = validation.valid;
    regexWarning = validation.error;
  } else if (
    rule.engine === 'ast-regex' ||
    (rule.engine === 'structure' && Boolean(rule.pattern && rule.pattern.trim().length > 0))
  ) {
    const safety = checkRegexSafety(rule.pattern ?? '');
    regexSafe = safety.safe;
    regexWarning = safety.warning;
    if (regexSafe && rule.pattern) {
      compiledRegex = new RegExp(rule.pattern);
    }
  }

  // 1. Evaluate mustMatch / mustNotMatch testbench samples (skip synthetic fails for dedicated built-in engines)
  const mustMatchSamples = isBuiltInNonPatternEngine
    ? []
    : (
        req.mustMatch && req.mustMatch.length > 0
          ? req.mustMatch
          : rule.mustMatch && rule.mustMatch.length > 0
            ? rule.mustMatch
            : rule.badExample
              ? [rule.badExample]
              : []
      )
        .map((s) => s.trim())
        .filter((s) => s.length > 0);

  const mustNotMatchSamples = isBuiltInNonPatternEngine
    ? []
    : (
        req.mustNotMatch && req.mustNotMatch.length > 0
          ? req.mustNotMatch
          : rule.mustNotMatch && rule.mustNotMatch.length > 0
            ? rule.mustNotMatch
            : rule.goodExample
              ? [rule.goodExample]
              : []
      )
        .map((s) => s.trim())
        .filter((s) => s.length > 0);

  const testResults: DryRunRuleTestResult[] = [];

  const patternEngineFailed =
    !regexSafe && (rule.engine === 'ast-regex' || rule.engine === 'ast-grep');

  for (const sample of mustMatchSamples) {
    const res = patternEngineFailed
      ? { matched: false }
      : testRuleAgainstSample(sample, rule, compiledRegex);
    testResults.push({
      kind: 'must-match',
      sample,
      passed: res.matched,
      ...(res.matchedSnippet ? { matchedSnippet: res.matchedSnippet } : {}),
    });
  }

  for (const sample of mustNotMatchSamples) {
    const res = patternEngineFailed
      ? { matched: false }
      : testRuleAgainstSample(sample, rule, compiledRegex);
    testResults.push({
      kind: 'must-not-match',
      sample,
      passed: !res.matched,
      ...(res.matchedSnippet ? { matchedSnippet: res.matchedSnippet } : {}),
    });
  }

  // 2. Dry-run against non-noise files in the active PR run
  const allPrMatches: DryRunRuleMatch[] = [];

  if (run && run.units && !patternEngineFailed) {
    const seenFilePaths = new Set<string>();
    for (const unit of run.units) {
      if (unit.riskTier === 'noise') continue;
      for (const file of unit.files) {
        if (file.isNoise || file.isBinary || file.status === 'deleted') continue;
        const normPath = file.path.replace(/\\/g, '/').replace(/^\.\//, '');
        if (seenFilePaths.has(normPath)) continue;
        seenFilePaths.add(normPath);

        if (!matchesRuleGlobs(normPath, rule.globs ?? [], rule.excludeGlobs)) continue;

        const addedEntries = getAddedEntriesFromFile(file);
        const hunkLineMap = new Map<number, string>();
        for (const hunk of file.hunks) {
          for (const dl of hunk.lines) {
            if (dl.type !== 'del' && dl.newLineNumber !== null) {
              hunkLineMap.set(dl.newLineNumber, dl.content);
            }
          }
        }
        const buildLineLookup = (rawLines: string[] | null) => (ln: number): string | undefined =>
          rawLines ? rawLines[ln - 1] : hunkLineMap.get(ln);

        if (rule.engine === 'structure') {
          if (!compiledRegex && file.status !== 'added' && file.status !== 'renamed') continue;
          const hitsDisallowed =
            Boolean(rule.disallowedPaths?.length) &&
            matchesAnyPathPattern(normPath, rule.disallowedPaths);
          const outsideAllowed =
            Boolean(rule.allowedPaths?.length) &&
            !matchesAnyPathPattern(normPath, rule.allowedPaths);
          if (!hitsDisallowed && !outsideAllowed) continue;

          if (compiledRegex) {
            const fullContent = getFileContentForDryRun(file, req.repoPath, run);
            let matchedEntry: { line: number; snippet: string } | null = null;
            if (fullContent !== null) {
              const rawLines = fullContent.split('\n');
              const getLine = buildLineLookup(rawLines);
              const strippedLines = (
                TS_JS_FILE_RE.test(normPath)
                  ? stripTsCommentsAndStrings(fullContent)
                  : fullContent
              ).split('\n');
              for (const entry of addedEntries) {
                if (isLineIgnoredInRawLines(getLine, entry.line, rule.id)) continue;
                if (compiledRegex.test(strippedLines[entry.line - 1] ?? '')) {
                  matchedEntry = {
                    line: entry.line,
                    snippet: (rawLines[entry.line - 1] ?? entry.content).trim(),
                  };
                  break;
                }
              }
            } else {
              const getLine = buildLineLookup(null);
              for (const entry of addedEntries) {
                if (isLineIgnoredInRawLines(getLine, entry.line, rule.id)) continue;
                const scan = TS_JS_FILE_RE.test(normPath)
                  ? stripTsCommentsAndStrings(entry.content)
                  : entry.content;
                if (compiledRegex.test(scan)) {
                  matchedEntry = { line: entry.line, snippet: entry.content.trim() };
                  break;
                }
              }
            }
            if (!matchedEntry) continue;
            allPrMatches.push({
              filePath: normPath,
              line: matchedEntry.line,
              snippet: matchedEntry.snippet,
            });
          } else {
            const fullContent = getFileContentForDryRun(file, req.repoPath, run);
            const rawLines = fullContent !== null ? fullContent.split('\n') : null;
            const getLine = buildLineLookup(rawLines);
            const first = addedEntries[0];
            const checkLine = first?.line ?? 1;
            if (isLineIgnoredInRawLines(getLine, checkLine, rule.id)) continue;
            allPrMatches.push({
              filePath: normPath,
              line: checkLine,
              snippet: first?.content.trim() || normPath,
            });
          }
          continue;
        }

        if (rule.engine === 'ast-regex' && compiledRegex) {
          const fullContent = getFileContentForDryRun(file, req.repoPath, run);
          if (fullContent !== null) {
            const rawLines = fullContent.split('\n');
            const getLine = buildLineLookup(rawLines);
            const stripped = TS_JS_FILE_RE.test(normPath)
              ? stripTsCommentsAndStrings(fullContent)
              : fullContent
                  .replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\r\n]/g, ' '))
                  .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\r\n]/g, ' '))
                  .replace(/\/\/[^\r\n]*/g, (m) => ' '.repeat(m.length));
            const strippedLines = stripped.split('\n');
            for (const entry of addedEntries) {
              if (isLineIgnoredInRawLines(getLine, entry.line, rule.id)) continue;
              if (compiledRegex.test(strippedLines[entry.line - 1] ?? '')) {
                allPrMatches.push({
                  filePath: normPath,
                  line: entry.line,
                  snippet: (rawLines[entry.line - 1] ?? entry.content).trim(),
                });
              }
            }
          } else {
            const getLine = buildLineLookup(null);
            for (const entry of addedEntries) {
              if (isLineIgnoredInRawLines(getLine, entry.line, rule.id)) continue;
              const scan = TS_JS_FILE_RE.test(normPath)
                ? stripTsCommentsAndStrings(entry.content)
                : entry.content;
              if (compiledRegex.test(scan)) {
                allPrMatches.push({
                  filePath: normPath,
                  line: entry.line,
                  snippet: entry.content.trim(),
                });
              }
            }
          }
          continue;
        }

        if (rule.engine === 'ast-grep' && rule.pattern) {
          if (!isSupportedAstGrepFile(normPath)) continue;
          const fileLang = inferAstGrepLanguageKey(rule.astGrepLanguage, normPath);
          const fullContent = getFileContentForDryRun(file, req.repoPath, run);
          const addedLineSet = new Set(addedEntries.map((e) => e.line));

          if (fullContent !== null) {
            const rawLines = fullContent.split('\n');
            const getLine = buildLineLookup(rawLines);
            const matches = matchAstGrepInContent(
              fullContent,
              rule.pattern,
              fileLang,
              rule.fixPattern,
            );
            let fileHits = 0;
            for (const m of matches) {
              if (fileHits >= MAX_DRY_RUN_AST_GREP_MATCHES_PER_FILE) break;
              if (isLineIgnoredInRawLines(getLine, m.startLine, rule.id)) continue;
              const overlaps =
                file.status === 'added' ||
                rangeOverlapsLineSet(m.startLine, m.endLine, addedLineSet);
              if (!overlaps) continue;
              const snippet =
                m.text
                  .trim()
                  .split('\n')
                  .map((l) => l.trim())
                  .find((l) => l.length > 0) ?? (rawLines[m.startLine - 1] ?? '').trim();
              allPrMatches.push({
                filePath: normPath,
                line: m.startLine,
                snippet: snippet.slice(0, 240),
              });
              fileHits++;
            }
          } else if (addedEntries.length > 0) {
            const getLine = buildLineLookup(null);
            let fileHits = 0;
            for (const hunk of file.hunks) {
              if (fileHits >= MAX_DRY_RUN_AST_GREP_MATCHES_PER_FILE) break;
              const hunkLines: Array<{ line: number; content: string; isAdd: boolean }> = [];
              for (const dl of hunk.lines) {
                if (dl.type !== 'del' && dl.newLineNumber !== null) {
                  hunkLines.push({
                    line: dl.newLineNumber,
                    content: dl.content,
                    isAdd: dl.type === 'add',
                  });
                }
              }
              if (hunkLines.length === 0) continue;
              const hunkText = hunkLines.map((l) => l.content).join('\n');
              const matches = matchAstGrepInContent(
                hunkText,
                rule.pattern,
                fileLang,
                rule.fixPattern,
              );
              for (const m of matches) {
                if (fileHits >= MAX_DRY_RUN_AST_GREP_MATCHES_PER_FILE) break;
                const startIdx = Math.max(0, m.startLine - 1);
                const endIdx = Math.min(hunkLines.length - 1, m.endLine - 1);
                let touchesAdd = file.status === 'added';
                for (let idx = startIdx; idx <= endIdx; idx++) {
                  if (hunkLines[idx]?.isAdd) {
                    touchesAdd = true;
                    break;
                  }
                }
                if (!touchesAdd) continue;
                const mappedLine = hunkLines[startIdx]?.line ?? 1;
                if (isLineIgnoredInRawLines(getLine, mappedLine, rule.id)) continue;
                const snippet =
                  m.text
                    .trim()
                    .split('\n')
                    .map((l) => l.trim())
                    .find((l) => l.length > 0) ?? (hunkLines[startIdx]?.content ?? '').trim();
                allPrMatches.push({
                  filePath: normPath,
                  line: mappedLine,
                  snippet: snippet.slice(0, 240),
                });
                fileHits++;
              }
            }
          }
          continue;
        }

        if (rule.engine === 'ai-scoped') {
          const getLine = buildLineLookup(null);
          const triggers = (rule.triggers ?? []).map((t) => t.trim().toLowerCase()).filter(Boolean);
          if (triggers.length > 0) {
            for (const entry of addedEntries) {
              if (isLineIgnoredInRawLines(getLine, entry.line, rule.id)) continue;
              const lower = entry.content.toLowerCase();
              if (triggers.some((t) => lower.includes(t))) {
                allPrMatches.push({
                  filePath: normPath,
                  line: entry.line,
                  snippet: entry.content.trim(),
                });
              }
            }
          } else if (addedEntries.length > 0) {
            const firstNonIgnored = addedEntries.find(
              (entry) => !isLineIgnoredInRawLines(getLine, entry.line, rule.id),
            );
            if (firstNonIgnored) {
              allPrMatches.push({
                filePath: normPath,
                line: firstNonIgnored.line,
                snippet: firstNonIgnored.content.trim() || normPath,
              });
            }
          }
        }
      }
    }
  }

  const warnings: string[] = [];
  if (isBuiltInNonPatternEngine) {
    warnings.push(
      `Rule engine "${rule.engine}" runs via the dedicated TypeScript AST / Repo DNA / Consistency analyzer during full PR scans (pattern dry-run is not applicable).`,
    );
  }
  if (!regexSafe && regexWarning) {
    warnings.push(regexWarning);
  }
  const failedMustNotMatch = testResults.filter((r) => r.kind === 'must-not-match' && !r.passed);
  if (failedMustNotMatch.length > 0) {
    warnings.push(
      `Rule matched ${failedMustNotMatch.length} must-not-match (good) sample(s) — high false-positive risk!`,
    );
  }
  const failedMustMatch = testResults.filter((r) => r.kind === 'must-match' && !r.passed);
  if (failedMustMatch.length > 0) {
    warnings.push(`Rule failed to match ${failedMustMatch.length} must-match (bad) sample(s).`);
  }
  if (allPrMatches.length > 20) {
    warnings.push(
      `Noisy rule alert: matched ${allPrMatches.length} places in this PR (> 20). Consider narrowing globs, adding excludeGlobs, or starting in shadow mode.`,
    );
  }

  return {
    regexSafe,
    ...(regexWarning ? { regexWarning } : {}),
    testResults,
    prMatchCount: allPrMatches.length,
    prMatches: allPrMatches.slice(0, 25),
    ...(warnings.length > 0 ? { warning: warnings.join(' ') } : {}),
  };
}
