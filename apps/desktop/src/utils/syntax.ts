// Lightweight, zero-dependency, 60fps syntax highlighter for TypeScript, Angular HTML & SCSS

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

const TS_REGEX =
  /(\/\/.*$|\/\*[\s\S]*?\*\/|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`|@[A-Za-z_]\w*|\b\d+(?:\.\d+)?\b|\b[A-Za-z_]\w*\b)/g;

const HTML_REGEX =
  /(<!--[\s\S]*?-->|@(?:if|else|for|switch|case|default|defer|placeholder|loading|error|empty|let)\b|\{\{[\s\S]*?\}\}|\[[\w.-]+\]|\([\w.-]+\)|\*ng(?:If|For|Switch|SwitchCase|TemplateOutlet)\b|<\/?[A-Za-z][\w-]*|\/?>|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')/g;

const SCSS_REGEX =
  /(\/\/.*$|\/\*[\s\S]*?\*\/|#[0-9a-fA-F]{3,8}\b|\$[A-Za-z_-][\w-]*|--[A-Za-z_-][\w-]*|@[A-Za-z_-][\w-]*|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|\b\d+(?:\.\d+)?(?:px|rem|em|vh|vw|%|ms|s)?\b)/g;

export function tokenizeLine(line: string, lang: CodeLanguage): SyntaxToken[] {
  if (!line) return [{ text: '' }];
  if (lang === 'plain') return [{ text: line }];

  const regex =
    lang === 'ts' || lang === 'json'
      ? new RegExp(TS_REGEX.source, 'g')
      : lang === 'html'
        ? new RegExp(HTML_REGEX.source, 'g')
        : new RegExp(SCSS_REGEX.source, 'g');

  const tokens: SyntaxToken[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = regex.exec(line)) !== null) {
    if (match.index > lastIndex) {
      tokens.push({ text: line.slice(lastIndex, match.index) });
    }
    const text = match[0];
    let className: string | undefined;

    if (lang === 'ts' || lang === 'json') {
      if (text.startsWith('//') || text.startsWith('/*')) {
        className = 'tok-cmt';
      } else if (text.startsWith("'") || text.startsWith('"') || text.startsWith('`')) {
        className = 'tok-str';
      } else if (text.startsWith('@')) {
        className = 'tok-dec';
      } else if (/^\d/.test(text)) {
        className = 'tok-num';
      } else if (TS_KEYWORDS.has(text)) {
        className = 'tok-kw';
      } else if (TS_TYPES.has(text) || (/^[A-Z][A-Za-z0-9_]+$/.test(text) && text !== text.toUpperCase())) {
        className = 'tok-typ';
      }
    } else if (lang === 'html') {
      if (text.startsWith('<!--')) {
        className = 'tok-cmt';
      } else if (
        text.startsWith('@') ||
        text.startsWith('{{') ||
        text.startsWith('*ng')
      ) {
        className = 'tok-ng';
      } else if (text.startsWith('[') || text.startsWith('(')) {
        className = 'tok-attr';
      } else if (text.startsWith('<') || text === '>' || text === '/>') {
        className = 'tok-tag';
      } else if (text.startsWith('"') || text.startsWith("'")) {
        className = 'tok-str';
      }
    } else if (lang === 'scss') {
      if (text.startsWith('//') || text.startsWith('/*')) {
        className = 'tok-cmt';
      } else if (text.startsWith('#')) {
        className = 'tok-num';
      } else if (text.startsWith('$') || text.startsWith('--')) {
        className = 'tok-typ';
      } else if (text.startsWith('@')) {
        className = 'tok-kw';
      } else if (text.startsWith('"') || text.startsWith("'")) {
        className = 'tok-str';
      } else if (/^\d/.test(text)) {
        className = 'tok-num';
      }
    }

    tokens.push({ text, className });
    lastIndex = match.index + text.length;
  }

  if (lastIndex < line.length) {
    tokens.push({ text: line.slice(lastIndex) });
  }
  return tokens;
}
