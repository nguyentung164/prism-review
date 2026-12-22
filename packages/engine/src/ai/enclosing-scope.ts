import type { ParsedFileDiff } from '@prism/shared';

const MAX_SCOPE_LINES = 14;
const MAX_LINE_CHARS = 200;

const indentOf = (line: string): number => line.length - line.trimStart().length;
const isComment = (line: string): boolean => /^\s*(?:\*|\/\*|\/\/|#(?!\[)|--|<!--)/.test(line);
const isAnnotation = (line: string): boolean => /^\s*(?:@\w|\[\w|#\[)/.test(line);
const isClosing = (line: string): boolean => /^\s*[)}\]]/.test(line);
const isOpeningBraceOnly = (line: string): boolean => /^\s*\{\s*$/.test(line);

export interface SourceLine {
  line: number;
  text: string;
}

/**
 * The declarations a line sits in, outermost first, with their annotations. A diff hunk rarely shows
 * them, and a reviewer who cannot see `@Transactional` on the class will report it as missing.
 * Works from indentation, so it needs no parser per language.
 */
export function enclosingLines(source: string[], line: number): SourceLine[] {
  let first = line;
  while (first <= source.length && !(source[first - 1] ?? '').trim()) first++;
  if (first > source.length) return [];
  let limit = indentOf(source[first - 1]);
  const found: SourceLine[] = [];
  const take = (n: number): void => {
    found.push({ line: n, text: source[n - 1].slice(0, MAX_LINE_CHARS) });
  };
  for (let n = first - 1; n >= 1 && limit > 0 && found.length < MAX_SCOPE_LINES; n--) {
    const text = source[n - 1];
    if (!text.trim() || isComment(text)) continue;
    const indent = indentOf(text);
    if (indent >= limit) continue;
    if (isClosing(text) || isOpeningBraceOnly(text)) {
      // `) {` and a brace on its own line belong to a declaration that starts further up at the same indent.
      limit = indent + 1;
      continue;
    }
    limit = indent;
    take(n);
    for (let a = n - 1; a >= 1 && found.length < MAX_SCOPE_LINES; a--) {
      const above = source[a - 1];
      if (isAnnotation(above) && indentOf(above) === indent) take(a);
      else if (!isComment(above)) break;
    }
  }
  return found.sort((a, b) => a.line - b.line);
}

const SQL_SOURCE_RE = /\b(?:from|join|update|into)\s+[\w.`"]+/i;
/** `FROM` alone on its line, with the table on the next one. */
const SQL_SOURCE_OPEN_RE = /\b(?:from|join|update|into)\s*$/i;

/** Lines outside the hunk that decide what its code means: enclosing declarations, or the tables behind SQL aliases. */
export function scopeOutsideHunk(file: ParsedFileDiff, hunkIndex: number): SourceLine[] {
  if (!file.newContent) return [];
  const shown = new Set(file.hunks.flatMap((h) => h.lines).map((l) => l.newLineNumber));
  const source = file.newContent.split(/\r?\n/);
  if (/\.sql$/i.test(file.path)) {
    if (hunkIndex > 0) return [];
    return source
      .map((text, i) => ({ line: i + 1, text: text.slice(0, MAX_LINE_CHARS) }))
      .filter((l) => (SQL_SOURCE_RE.test(l.text) || (/\w/.test(l.text) && SQL_SOURCE_OPEN_RE.test(source[l.line - 2] ?? ''))) && !isComment(l.text) && !shown.has(l.line))
      .slice(0, 30);
  }
  const start = file.hunks[hunkIndex].lines.find((l) => l.newLineNumber !== null)?.newLineNumber;
  return start ? enclosingLines(source, start).filter((l) => !shown.has(l.line)) : [];
}
