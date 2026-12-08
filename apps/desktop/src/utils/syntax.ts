// Lightweight, zero-dependency, 60fps syntax highlighter for TypeScript, Angular HTML & SCSS
// All RegExp instances are module-level static constants (zero per-line regex compilation).

export interface SyntaxToken {
  text: string;
  className?: string;
}

export type CodeLanguage = 'ts' | 'html' | 'scss' | 'json' | 'plain';

export function detectLanguage(filePath: string): CodeLanguage {
  const lower = filePath.toLowerCase();
  if (
    lower.endsWith('.ts') ||
    lower.endsWith('.tsx') ||
    lower.endsWith('.mts') ||
    lower.endsWith('.cts') ||
    lower.endsWith('.js') ||
    lower.endsWith('.jsx') ||
    lower.endsWith('.mjs') ||
    lower.endsWith('.cjs')
  ) {
    return 'ts';
  }
  if (lower.endsWith('.html') || lower.endsWith('.svg')) {
    return 'html';
  }
  if (lower.endsWith('.scss') || lower.endsWith('.css') || lower.endsWith('.less')) {
    return 'scss';
  }
  if (lower.endsWith('.json')) {
    return 'json';
  }
  return 'plain';
}

const TS_KEYWORDS = new Set([
  'import',
  'export',
  'from',
  'as',
  'const',
  'let',
  'var',
  'function',
  'return',
  'if',
  'else',
  'for',
  'of',
  'in',
  'while',
  'switch',
  'case',
  'default',
  'break',
  'continue',
  'class',
  'interface',
  'type',
  'enum',
  'extends',
  'implements',
  'new',
  'this',
  'super',
  'public',
  'private',
  'protected',
  'readonly',
  'static',
  'async',
  'await',
  'try',
  'catch',
  'finally',
  'throw',
  'true',
  'false',
  'null',
  'undefined',
  'void',
  'typeof',
  'keyof',
  'infer'
]);

const TS_TYPES = new Set([
  'string',
  'number',
  'boolean',
  'any',
  'unknown',
  'never',
  'object',
  'Observable',
  'Signal',
  'WritableSignal',
  'BehaviorSubject',
  'Subject',
  'Promise',
  'Record',
  'Partial',
  'Pick',
  'Omit',
  'Array',
  'HttpClient',
  'ChangeDetectionStrategy',
  'DestroyRef',
  'EventEmitter'
]);

const REGEX_PRECEDING_KEYWORDS = new Set([
  'return',
  'throw',
  'case',
  'in',
  'of',
  'typeof',
  'void',
  'delete',
  'new',
  'else',
  'await'
]);

const SCSS_REGEX =
  /(\/\/.*$|\/\*[\s\S]*?\*\/|#[0-9a-fA-F]{3,8}\b|\$[A-Za-z_-][\w-]*|--[A-Za-z_-][\w-]*|@[A-Za-z_-][\w-]*|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|\b\d+(?:\.\d+)?(?:px|rem|em|vh|vw|%|ms|s)?\b)/g;

const PASCAL_CASE_RE = /^[A-Z][A-Za-z0-9_]+$/;
const EMPTY_TOKENS: SyntaxToken[] = [{ text: '' }];

function isDigitChar(code: number): boolean {
  return code >= 48 && code <= 57;
}

function isIdentStart(code: number): boolean {
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95 /* _ */ ||
    code === 36 /* $ */
  );
}

function isIdentPart(code: number): boolean {
  return isIdentStart(code) || isDigitChar(code);
}

function isRegexPrecedingPunct(ch: string): boolean {
  // Exclude '<' and '>' so JSX/TSX closing tags like `</span></div>` or `<div> / </div>`
  // are never mis-tokenized as regex literals (.tok-str).
  return '([,{;:!=?&|^~+*%'.includes(ch) || ch === '-';
}

function tokenizeTsLine(line: string, allowRegex: boolean): SyntaxToken[] {
  const tokens: SyntaxToken[] = [];
  const len = line.length;
  let i = 0;
  let plainStart = 0;
  let canStartRegex = true;

  const flushPlain = (end: number) => {
    if (end > plainStart) {
      tokens.push({ text: line.slice(plainStart, end) });
    }
  };

  while (i < len) {
    const c = line.charCodeAt(i);

    // Slash: line comment, block comment, regex literal, or division operator
    if (c === 47 /* / */) {
      const next = i + 1 < len ? line.charCodeAt(i + 1) : 0;
      if (next === 47 /* / */) {
        flushPlain(i);
        tokens.push({ text: line.slice(i), className: 'tok-cmt' });
        plainStart = len;
        break;
      }
      if (next === 42 /* * */) {
        flushPlain(i);
        const closeIdx = line.indexOf('*/', i + 2);
        const end = closeIdx >= 0 ? closeIdx + 2 : len;
        tokens.push({ text: line.slice(i, end), className: 'tok-cmt' });
        i = end;
        plainStart = end;
        continue;
      }
      const isJsxClosingSlash = i > 0 && line.charCodeAt(i - 1) === 60 /* < */;
      const isJsxSelfClosingSlash = next === 62 /* > */;
      if (allowRegex && canStartRegex && !isJsxClosingSlash && !isJsxSelfClosingSlash) {
        let j = i + 1;
        let inClass = false;
        let closed = false;
        while (j < len) {
          const rc = line.charCodeAt(j);
          if (rc === 92 /* \ */) {
            j += 2;
            continue;
          }
          if (rc === 91 /* [ */) {
            inClass = true;
          } else if (rc === 93 /* ] */) {
            inClass = false;
          } else if (rc === 47 /* / */ && !inClass) {
            closed = true;
            j++;
            break;
          }
          j++;
        }
        if (closed) {
          while (j < len && /[dgimsuvy]/.test(line[j])) j++;
          flushPlain(i);
          tokens.push({ text: line.slice(i, j), className: 'tok-str' });
          i = j;
          plainStart = j;
          canStartRegex = false;
          continue;
        }
      }
      canStartRegex = true;
      i++;
      continue;
    }

    // String or template literal
    if (c === 39 /* ' */ || c === 34 /* " */ || c === 96 /* ` */) {
      flushPlain(i);
      let j = i + 1;
      while (j < len) {
        const sc = line.charCodeAt(j);
        if (sc === 92 /* \ */) {
          j += 2;
          continue;
        }
        if (sc === c) {
          j++;
          break;
        }
        j++;
      }
      tokens.push({ text: line.slice(i, j), className: 'tok-str' });
      i = j;
      plainStart = j;
      canStartRegex = false;
      continue;
    }

    // Decorator (@Component, @Injectable, ...)
    if (c === 64 /* @ */ && i + 1 < len && isIdentStart(line.charCodeAt(i + 1))) {
      flushPlain(i);
      let j = i + 2;
      while (j < len && isIdentPart(line.charCodeAt(j))) j++;
      tokens.push({ text: line.slice(i, j), className: 'tok-dec' });
      i = j;
      plainStart = j;
      canStartRegex = false;
      continue;
    }

    // Number literal
    if (isDigitChar(c) && (i === 0 || !isIdentPart(line.charCodeAt(i - 1)))) {
      flushPlain(i);
      let j = i + 1;
      while (j < len && isDigitChar(line.charCodeAt(j))) j++;
      if (j < len && line.charCodeAt(j) === 46 /* . */ && j + 1 < len && isDigitChar(line.charCodeAt(j + 1))) {
        j++;
        while (j < len && isDigitChar(line.charCodeAt(j))) j++;
      }
      tokens.push({ text: line.slice(i, j), className: 'tok-num' });
      i = j;
      plainStart = j;
      canStartRegex = false;
      continue;
    }

    // Identifier / Keyword / Type
    if (isIdentStart(c)) {
      let j = i + 1;
      while (j < len && isIdentPart(line.charCodeAt(j))) j++;
      const word = line.slice(i, j);
      let className: string | undefined;
      if (TS_KEYWORDS.has(word)) {
        className = 'tok-kw';
        canStartRegex = REGEX_PRECEDING_KEYWORDS.has(word);
      } else if (
        TS_TYPES.has(word) ||
        (c >= 65 && c <= 90 && PASCAL_CASE_RE.test(word) && word !== word.toUpperCase())
      ) {
        className = 'tok-typ';
        canStartRegex = false;
      } else {
        canStartRegex = false;
      }
      if (className) {
        flushPlain(i);
        tokens.push({ text: word, className });
        plainStart = j;
      }
      i = j;
      continue;
    }

    // Whitespace preserves canStartRegex; punctuation updates it
    if (c !== 32 && c !== 9 && c !== 13) {
      const ch = line[i];
      if (isRegexPrecedingPunct(ch)) {
        canStartRegex = true;
      } else if (ch === ')' || ch === ']' || ch === '}') {
        canStartRegex = false;
      }
    }
    i++;
  }

  flushPlain(len);
  return tokens;
}

const HTML_CONTROL_FLOW_RE = /^@(?:if|else|for|switch|case|default|defer|placeholder|loading|error|empty|let)\b/;
const HTML_BANANA_RE = /^\[\([\w.-]+\)\]/;
const HTML_BINDING_RE = /^(?:\[[\w.-]+\]|\([\w.-]+\))/;
const HTML_STRUCTURAL_RE = /^\*ng(?:If|For|Switch|SwitchCase|TemplateOutlet)\b/;
const HTML_TEMPLATE_REF_RE = /^#[A-Za-z_][\w-]*/;
const HTML_TAG_OPEN_RE = /^<\/?[A-Za-z][\w-]*/;

function tokenizeHtmlLine(line: string): SyntaxToken[] {
  const tokens: SyntaxToken[] = [];
  const len = line.length;
  let i = 0;
  let plainStart = 0;
  let inTag = false;
  let lastNonWsChar = '';

  const flushPlain = (end: number) => {
    if (end > plainStart) {
      tokens.push({ text: line.slice(plainStart, end) });
    }
  };

  while (i < len) {
    const rest = line.slice(i);
    const c = line.charCodeAt(i);

    // HTML comment <!-- ... -->
    if (c === 60 /* < */ && rest.startsWith('<!--')) {
      flushPlain(i);
      const closeIdx = line.indexOf('-->', i + 4);
      const end = closeIdx >= 0 ? closeIdx + 3 : len;
      tokens.push({ text: line.slice(i, end), className: 'tok-cmt' });
      i = end;
      plainStart = end;
      lastNonWsChar = '>';
      continue;
    }

    // Angular interpolation {{ ... }}
    if (c === 123 /* { */ && i + 1 < len && line.charCodeAt(i + 1) === 123) {
      const closeIdx = line.indexOf('}}', i + 2);
      if (closeIdx >= 0) {
        flushPlain(i);
        const end = closeIdx + 2;
        tokens.push({ text: line.slice(i, end), className: 'tok-ng' });
        i = end;
        plainStart = end;
        lastNonWsChar = '}';
        continue;
      }
    }

    // Angular @if / @for / @switch / @defer / @let control flow
    if (c === 64 /* @ */ && !inTag) {
      const m = HTML_CONTROL_FLOW_RE.exec(rest);
      if (m) {
        flushPlain(i);
        const end = i + m[0].length;
        tokens.push({ text: m[0], className: 'tok-ng' });
        i = end;
        plainStart = end;
        lastNonWsChar = m[0][m[0].length - 1];
        continue;
      }
    }

    // Opening or closing tag name (<div, </app-card)
    if (c === 60 /* < */) {
      const m = HTML_TAG_OPEN_RE.exec(rest);
      if (m) {
        flushPlain(i);
        const end = i + m[0].length;
        tokens.push({ text: m[0], className: 'tok-tag' });
        inTag = true;
        i = end;
        plainStart = end;
        lastNonWsChar = m[0][m[0].length - 1];
        continue;
      }
    }

    // Tag close > or />
    if (c === 62 /* > */ || (c === 47 /* / */ && i + 1 < len && line.charCodeAt(i + 1) === 62)) {
      const step = c === 47 ? 2 : 1;
      flushPlain(i);
      tokens.push({ text: line.slice(i, i + step), className: 'tok-tag' });
      inTag = false;
      i += step;
      plainStart = i;
      lastNonWsChar = '>';
      continue;
    }

    // Angular banana-in-a-box [(ngModel)], property [prop], event (click), *ngIf, #ref
    const prevIsBoundary = i === 0 || /\s/.test(line[i - 1]);
    if (inTag || prevIsBoundary) {
      if (c === 91 /* [ */) {
        const banana = HTML_BANANA_RE.exec(rest);
        if (banana) {
          flushPlain(i);
          const end = i + banana[0].length;
          tokens.push({ text: banana[0], className: 'tok-attr' });
          i = end;
          plainStart = end;
          lastNonWsChar = ']';
          continue;
        }
      }
      if (c === 91 /* [ */ || c === 40 /* ( */) {
        const binding = HTML_BINDING_RE.exec(rest);
        if (binding) {
          flushPlain(i);
          const end = i + binding[0].length;
          tokens.push({ text: binding[0], className: 'tok-attr' });
          i = end;
          plainStart = end;
          lastNonWsChar = binding[0][binding[0].length - 1];
          continue;
        }
      }
      if (c === 42 /* * */) {
        const structural = HTML_STRUCTURAL_RE.exec(rest);
        if (structural) {
          flushPlain(i);
          const end = i + structural[0].length;
          tokens.push({ text: structural[0], className: 'tok-ng' });
          i = end;
          plainStart = end;
          lastNonWsChar = structural[0][structural[0].length - 1];
          continue;
        }
      }
      if (c === 35 /* # */ && (inTag || prevIsBoundary)) {
        const refMatch = HTML_TEMPLATE_REF_RE.exec(rest);
        if (refMatch) {
          flushPlain(i);
          const end = i + refMatch[0].length;
          tokens.push({ text: refMatch[0], className: 'tok-attr' });
          i = end;
          plainStart = end;
          lastNonWsChar = refMatch[0][refMatch[0].length - 1];
          continue;
        }
      }
    }

    // Quoted attribute values ONLY inside a tag or immediately following '=' (never HTML text apostrophes like "Don't")
    if ((c === 34 /* " */ || c === 39 /* ' */) && (inTag || lastNonWsChar === '=')) {
      let j = i + 1;
      let closed = false;
      while (j < len) {
        const sc = line.charCodeAt(j);
        if (sc === 92 /* \ */) {
          j += 2;
          continue;
        }
        if (sc === c) {
          j++;
          closed = true;
          break;
        }
        j++;
      }
      if (closed) {
        flushPlain(i);
        tokens.push({ text: line.slice(i, j), className: 'tok-str' });
        i = j;
        plainStart = j;
        lastNonWsChar = line[j - 1];
        continue;
      }
    }

    if (c !== 32 && c !== 9 && c !== 13) {
      lastNonWsChar = line[i];
    }
    i++;
  }

  flushPlain(len);
  return tokens;
}

export function tokenizeLine(line: string, lang: CodeLanguage): SyntaxToken[] {
  if (!line) return EMPTY_TOKENS;
  if (line.length > 1000) return [{ text: line }];
  if (lang === 'plain') return [{ text: line }];

  if (lang === 'ts' || lang === 'json') {
    return tokenizeTsLine(line, lang === 'ts');
  }
  if (lang === 'html') {
    return tokenizeHtmlLine(line);
  }

  // scss
  SCSS_REGEX.lastIndex = 0;
  const tokens: SyntaxToken[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = SCSS_REGEX.exec(line)) !== null) {
    const text = match[0];
    if (text.length === 0) {
      SCSS_REGEX.lastIndex++;
      continue;
    }

    if (match.index > lastIndex) {
      tokens.push({ text: line.slice(lastIndex, match.index) });
    }

    const c0 = text.charCodeAt(0);
    let className: string | undefined;

    if (c0 === 47 /* / */) {
      className = 'tok-cmt';
    } else if (c0 === 35 /* # */) {
      className = 'tok-num';
    } else if (c0 === 36 /* $ */ || c0 === 45 /* - */) {
      className = 'tok-typ';
    } else if (c0 === 64 /* @ */) {
      className = 'tok-kw';
    } else if (c0 === 34 /* " */ || c0 === 39 /* ' */) {
      className = 'tok-str';
    } else if (isDigitChar(c0)) {
      className = 'tok-num';
    }

    tokens.push(className ? { text, className } : { text });
    lastIndex = match.index + text.length;
  }

  if (lastIndex < line.length) {
    tokens.push({ text: line.slice(lastIndex) });
  }
  return tokens;
}
