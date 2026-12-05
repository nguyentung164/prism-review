// Lightweight, zero-dependency, 60fps syntax highlighter for TypeScript, Angular HTML & SCSS
// All RegExp instances are module-level static constants (zero per-line regex compilation).

export interface SyntaxToken {
  text: string;
  className?: string;
}

export type CodeLanguage = 'ts' | 'html' | 'scss' | 'json' | 'plain';

export function detectLanguage(filePath: string): CodeLanguage {
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.ts') || lower.endsWith('.tsx') || lower.endsWith('.js') || lower.endsWith('.mjs')) {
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

// Pre-compiled module-level static regexes — reused with lastIndex = 0 (zero per-line allocation)
const TS_REGEX =
  /(\/\/.*$|\/\*[\s\S]*?\*\/|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`|@[A-Za-z_]\w*|\b\d+(?:\.\d+)?\b|\b[A-Za-z_]\w*\b)/g;

const HTML_REGEX =
  /(<!--[\s\S]*?-->|@(?:if|else|for|switch|case|default|defer|placeholder|loading|error|empty|let)\b|\{\{[\s\S]*?\}\}|\[[\w.-]+\]|\([\w.-]+\)|\*ng(?:If|For|Switch|SwitchCase|TemplateOutlet)\b|<\/?[A-Za-z][\w-]*|\/?>|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')/g;

const SCSS_REGEX =
  /(\/\/.*$|\/\*[\s\S]*?\*\/|#[0-9a-fA-F]{3,8}\b|\$[A-Za-z_-][\w-]*|--[A-Za-z_-][\w-]*|@[A-Za-z_-][\w-]*|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|\b\d+(?:\.\d+)?(?:px|rem|em|vh|vw|%|ms|s)?\b)/g;

const PASCAL_CASE_RE = /^[A-Z][A-Za-z0-9_]+$/;
const EMPTY_TOKENS: SyntaxToken[] = [{ text: '' }];

function isDigitChar(code: number): boolean {
  return code >= 48 && code <= 57;
}

export function tokenizeLine(line: string, lang: CodeLanguage): SyntaxToken[] {
  if (!line) return EMPTY_TOKENS;
  if (line.length > 1000) return [{ text: line }];
  if (lang === 'plain') return [{ text: line }];

  const isTs = lang === 'ts' || lang === 'json';
  const regex = isTs ? TS_REGEX : lang === 'html' ? HTML_REGEX : SCSS_REGEX;
  regex.lastIndex = 0;

  const tokens: SyntaxToken[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = regex.exec(line)) !== null) {
    const text = match[0];
    if (text.length === 0) {
      regex.lastIndex++;
      continue;
    }

    if (match.index > lastIndex) {
      tokens.push({ text: line.slice(lastIndex, match.index) });
    }

    const c0 = text.charCodeAt(0);
    let className: string | undefined;

    if (isTs) {
      if (c0 === 47 /* / */) {
        className = 'tok-cmt';
      } else if (c0 === 39 /* ' */ || c0 === 34 /* " */ || c0 === 96 /* ` */) {
        className = 'tok-str';
      } else if (c0 === 64 /* @ */) {
        className = 'tok-dec';
      } else if (isDigitChar(c0)) {
        className = 'tok-num';
      } else if (TS_KEYWORDS.has(text)) {
        className = 'tok-kw';
      } else if (
        TS_TYPES.has(text) ||
        (c0 >= 65 && c0 <= 90 && PASCAL_CASE_RE.test(text) && text !== text.toUpperCase())
      ) {
        className = 'tok-typ';
      }
    } else if (lang === 'html') {
      if (c0 === 60 /* < */ && text.startsWith('<!--')) {
        className = 'tok-cmt';
      } else if (c0 === 64 /* @ */ || c0 === 123 /* { */ || c0 === 42 /* * */) {
        className = 'tok-ng';
      } else if (c0 === 91 /* [ */ || c0 === 40 /* ( */) {
        className = 'tok-attr';
      } else if (c0 === 60 /* < */ || c0 === 62 /* > */ || c0 === 47 /* / */) {
        className = 'tok-tag';
      } else if (c0 === 34 /* " */ || c0 === 39 /* ' */) {
        className = 'tok-str';
      }
    } else {
      // scss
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
    }

    tokens.push(className ? { text, className } : { text });
    lastIndex = match.index + text.length;
  }

  if (lastIndex < line.length) {
    tokens.push({ text: line.slice(lastIndex) });
  }
  return tokens;
}
