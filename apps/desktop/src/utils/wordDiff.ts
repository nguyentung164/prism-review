// Word-level intra-line diff & similarity-aligned split-view pairing for DiffWorkspace.
// Designed for 60fps rendering with strict complexity caps on huge/minified lines.

import type { SyntaxToken } from './syntax';

export interface CharRange {
  start: number;
  end: number;
}

export interface WordDiffResult {
  oldRanges: CharRange[];
  newRanges: CharRange[];
  similarity: number;
}

const MAX_WORD_DIFF_LINE_LEN = 640;
const MAX_WORD_DIFF_TOKENS = 180;
const MIN_PAIR_SIMILARITY = 0.28;
const MAX_ALIGN_BLOCK_SIZE = 40;

interface DiffTokenSpan {
  text: string;
  start: number;
  end: number;
}

/**
 * Splits a code line into word / whitespace / punctuation tokens with exact character offsets.
 */
export function tokenizeDiffWords(line: string): DiffTokenSpan[] {
  const out: DiffTokenSpan[] = [];
  const len = line.length;
  let i = 0;
  while (i < len) {
    const c = line.charCodeAt(i);
    const start = i;
    if (
      (c >= 65 && c <= 90) ||
      (c >= 97 && c <= 122) ||
      (c >= 48 && c <= 57) ||
      c === 95 ||
      c === 36
    ) {
      i++;
      while (i < len) {
        const ch = line.charCodeAt(i);
        if (
          (ch >= 65 && ch <= 90) ||
          (ch >= 97 && ch <= 122) ||
          (ch >= 48 && ch <= 57) ||
          ch === 95 ||
          ch === 36
        ) {
          i++;
        } else {
          break;
        }
      }
    } else if (c === 32 || c === 9) {
      i++;
      while (i < len && (line.charCodeAt(i) === 32 || line.charCodeAt(i) === 9)) i++;
    } else {
      i++;
    }
    out.push({ text: line.slice(start, i), start, end: i });
  }
  return out;
}

function mergeAdjacentRanges(ranges: CharRange[]): CharRange[] {
  if (ranges.length <= 1) return ranges;
  const merged: CharRange[] = [{ ...ranges[0] }];
  for (let i = 1; i < ranges.length; i++) {
    const cur = ranges[i];
    const prev = merged[merged.length - 1];
    if (cur.start <= prev.end) {
      prev.end = Math.max(prev.end, cur.end);
    } else {
      merged.push({ ...cur });
    }
  }
  return merged;
}

/**
 * Fast token-overlap similarity in [0, 1] used to pair del/add lines in split view.
 */
export function computeLineSimilarity(oldLine: string, newLine: string): number {
  const a = oldLine.trim();
  const b = newLine.trim();
  if (!a && !b) return 1;
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (a.length > MAX_WORD_DIFF_LINE_LEN || b.length > MAX_WORD_DIFF_LINE_LEN) return 0;

  const ta = tokenizeDiffWords(a).filter((t) => t.text.trim().length > 0);
  const tb = tokenizeDiffWords(b).filter((t) => t.text.trim().length > 0);
  if (ta.length === 0 || tb.length === 0) return 0;

  const freq = new Map<string, number>();
  for (const t of ta) freq.set(t.text, (freq.get(t.text) ?? 0) + 1);
  let common = 0;
  for (const t of tb) {
    const count = freq.get(t.text) ?? 0;
    if (count > 0) {
      common++;
      freq.set(t.text, count - 1);
    }
  }
  return (2 * common) / (ta.length + tb.length);
}

/**
 * Computes word-level changed ranges between a deleted and added line using LCS on trimmed
 * common prefix/suffix tokens. Returns empty ranges if lines are too dissimilar or too long.
 */
export function computeWordDiff(oldLine: string, newLine: string): WordDiffResult {
  if (
    oldLine === newLine ||
    oldLine.length > MAX_WORD_DIFF_LINE_LEN ||
    newLine.length > MAX_WORD_DIFF_LINE_LEN
  ) {
    return { oldRanges: [], newRanges: [], similarity: oldLine === newLine ? 1 : 0 };
  }

  const oldTokens = tokenizeDiffWords(oldLine);
  const newTokens = tokenizeDiffWords(newLine);
  if (
    oldTokens.length === 0 ||
    newTokens.length === 0 ||
    oldTokens.length > MAX_WORD_DIFF_TOKENS ||
    newTokens.length > MAX_WORD_DIFF_TOKENS
  ) {
    return { oldRanges: [], newRanges: [], similarity: 0 };
  }

  // Trim identical prefix & suffix tokens for O(k) fast path
  let prefix = 0;
  const minLen = Math.min(oldTokens.length, newTokens.length);
  while (prefix < minLen && oldTokens[prefix].text === newTokens[prefix].text) {
    prefix++;
  }

  let oldEnd = oldTokens.length;
  let newEnd = newTokens.length;
  while (
    oldEnd > prefix &&
    newEnd > prefix &&
    oldTokens[oldEnd - 1].text === newTokens[newEnd - 1].text
  ) {
    oldEnd--;
    newEnd--;
  }

  const aSlice = oldTokens.slice(prefix, oldEnd);
  const bSlice = newTokens.slice(prefix, newEnd);
  const m = aSlice.length;
  const n = bSlice.length;

  // DP LCS on the changed middle slice
  const dp = new Uint16Array((m + 1) * (n + 1));
  const stride = n + 1;
  for (let i = m - 1; i >= 0; i--) {
    const row = i * stride;
    const nextRow = (i + 1) * stride;
    for (let j = n - 1; j >= 0; j--) {
      if (aSlice[i].text === bSlice[j].text) {
        dp[row + j] = dp[nextRow + j + 1] + 1;
      } else {
        const down = dp[nextRow + j];
        const right = dp[row + j + 1];
        dp[row + j] = down >= right ? down : right;
      }
    }
  }

  const lcsCount = prefix + (oldTokens.length - oldEnd) + dp[0];
  const similarity = (2 * lcsCount) / (oldTokens.length + newTokens.length);
  if (similarity < MIN_PAIR_SIMILARITY) {
    return { oldRanges: [], newRanges: [], similarity };
  }

  const oldRanges: CharRange[] = [];
  const newRanges: CharRange[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (aSlice[i].text === bSlice[j].text) {
      i++;
      j++;
    } else if (dp[(i + 1) * stride + j] >= dp[i * stride + j + 1]) {
      oldRanges.push({ start: aSlice[i].start, end: aSlice[i].end });
      i++;
    } else {
      newRanges.push({ start: bSlice[j].start, end: bSlice[j].end });
      j++;
    }
  }
  while (i < m) {
    oldRanges.push({ start: aSlice[i].start, end: aSlice[i].end });
    i++;
  }
  while (j < n) {
    newRanges.push({ start: bSlice[j].start, end: bSlice[j].end });
    j++;
  }

  return {
    oldRanges: mergeAdjacentRanges(oldRanges),
    newRanges: mergeAdjacentRanges(newRanges),
    similarity
  };
}

export interface AlignedPair {
  delIdx: number | null;
  addIdx: number | null;
  oldRanges: CharRange[];
  newRanges: CharRange[];
}

/**
 * Aligns a contiguous del[] + add[] block by token similarity (Needleman-Wunsch style DP)
 * so split view pairs genuinely edited lines together instead of blind index pairing,
 * and computes word-level diff ranges for each paired line.
 */
export function alignDiffBlock(dels: string[], adds: string[]): AlignedPair[] {
  const m = dels.length;
  const n = adds.length;
  if (m === 0) {
    return adds.map((_, idx) => ({ delIdx: null, addIdx: idx, oldRanges: [], newRanges: [] }));
  }
  if (n === 0) {
    return dels.map((_, idx) => ({ delIdx: idx, addIdx: null, oldRanges: [], newRanges: [] }));
  }

  // Large blocks fall back to O(N) index pairing with word diff to stay 60fps
  if (m > MAX_ALIGN_BLOCK_SIZE || n > MAX_ALIGN_BLOCK_SIZE) {
    const count = Math.max(m, n);
    const out: AlignedPair[] = [];
    for (let k = 0; k < count; k++) {
      const hasL = k < m;
      const hasR = k < n;
      if (hasL && hasR) {
        const wd = computeWordDiff(dels[k], adds[k]);
        out.push({
          delIdx: k,
          addIdx: k,
          oldRanges: wd.oldRanges,
          newRanges: wd.newRanges
        });
      } else {
        out.push({
          delIdx: hasL ? k : null,
          addIdx: hasR ? k : null,
          oldRanges: [],
          newRanges: []
        });
      }
    }
    return out;
  }

  // Precompute pairwise similarity scores
  const sim = new Float32Array(m * n);
  for (let i = 0; i < m; i++) {
    for (let j = 0; j < n; j++) {
      const s = computeLineSimilarity(dels[i], adds[j]);
      sim[i * n + j] = s >= MIN_PAIR_SIMILARITY ? s : -1;
    }
  }

  // DP to maximize matched similarity while preserving line order
  const stride = n + 1;
  const dp = new Float32Array((m + 1) * stride);
  const choice = new Uint8Array((m + 1) * stride); // 1 = pair, 2 = del only, 3 = add only

  for (let i = m; i >= 0; i--) {
    for (let j = n; j >= 0; j--) {
      if (i === m && j === n) continue;
      let best = -1e9;
      let bestChoice = 2;

      if (i < m && j < n) {
        const pairSim = sim[i * n + j];
        if (pairSim >= 0) {
          const score = pairSim + 0.05 + dp[(i + 1) * stride + j + 1];
          if (score > best) {
            best = score;
            bestChoice = 1;
          }
        }
      }
      if (i < m) {
        const score = dp[(i + 1) * stride + j];
        if (score > best) {
          best = score;
          bestChoice = 2;
        }
      }
      if (j < n) {
        const score = dp[i * stride + j + 1];
        if (score > best) {
          best = score;
          bestChoice = 3;
        }
      }
      dp[i * stride + j] = best;
      choice[i * stride + j] = bestChoice;
    }
  }

  const pairs: AlignedPair[] = [];
  let i = 0;
  let j = 0;
  while (i < m || j < n) {
    const c = choice[i * stride + j];
    if (c === 1 && i < m && j < n) {
      const wd = computeWordDiff(dels[i], adds[j]);
      pairs.push({
        delIdx: i,
        addIdx: j,
        oldRanges: wd.oldRanges,
        newRanges: wd.newRanges
      });
      i++;
      j++;
    } else if (c === 2 && i < m) {
      pairs.push({ delIdx: i, addIdx: null, oldRanges: [], newRanges: [] });
      i++;
    } else if (j < n) {
      pairs.push({ delIdx: null, addIdx: j, oldRanges: [], newRanges: [] });
      j++;
    } else {
      break;
    }
  }

  // Compact adjacent pure-del + pure-add unmatched rows side-by-side (like GitHub split view)
  // without applying false word-diff highlights between unrelated lines.
  const compacted: AlignedPair[] = [];
  let idx = 0;
  while (idx < pairs.length) {
    if (pairs[idx].delIdx !== null && pairs[idx].addIdx !== null) {
      compacted.push(pairs[idx]);
      idx++;
      continue;
    }
    const delOnly: number[] = [];
    const addOnly: number[] = [];
    while (idx < pairs.length && (pairs[idx].delIdx === null || pairs[idx].addIdx === null)) {
      if (pairs[idx].delIdx !== null) delOnly.push(pairs[idx].delIdx!);
      if (pairs[idx].addIdx !== null) addOnly.push(pairs[idx].addIdx!);
      idx++;
    }
    const maxUnmatched = Math.max(delOnly.length, addOnly.length);
    for (let k = 0; k < maxUnmatched; k++) {
      compacted.push({
        delIdx: delOnly[k] ?? null,
        addIdx: addOnly[k] ?? null,
        oldRanges: [],
        newRanges: []
      });
    }
  }

  return compacted;
}

/**
 * Overlays word-diff highlight CSS classes onto already syntax-highlighted tokens,
 * splitting tokens cleanly at character range boundaries so syntax colors stay intact!
 */
export function overlayHighlightRanges(
  tokens: SyntaxToken[],
  ranges: CharRange[],
  highlightClass: string
): SyntaxToken[] {
  if (!ranges || ranges.length === 0 || tokens.length === 0) return tokens;

  const out: SyntaxToken[] = [];
  let pos = 0;
  let rIdx = 0;

  for (const tok of tokens) {
    const tokStart = pos;
    const tokEnd = pos + tok.text.length;
    pos = tokEnd;

    while (rIdx < ranges.length && ranges[rIdx].end <= tokStart) {
      rIdx++;
    }

    if (rIdx >= ranges.length || ranges[rIdx].start >= tokEnd) {
      out.push(tok);
      continue;
    }

    let cursor = tokStart;
    let curR = rIdx;
    while (cursor < tokEnd && curR < ranges.length) {
      const range = ranges[curR];
      if (range.start >= tokEnd) break;

      if (range.start > cursor) {
        out.push({
          text: tok.text.slice(cursor - tokStart, range.start - tokStart),
          ...(tok.className ? { className: tok.className } : {})
        });
        cursor = range.start;
      }

      const hiEnd = Math.min(tokEnd, range.end);
      if (hiEnd > cursor) {
        out.push({
          text: tok.text.slice(cursor - tokStart, hiEnd - tokStart),
          className: tok.className ? `${tok.className} ${highlightClass}` : highlightClass
        });
        cursor = hiEnd;
      }

      if (range.end <= tokEnd) {
        curR++;
      } else {
        break;
      }
    }

    if (cursor < tokEnd) {
      out.push({
        text: tok.text.slice(cursor - tokStart),
        ...(tok.className ? { className: tok.className } : {})
      });
    }
  }

  return out;
}
