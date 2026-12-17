// Fast, zero-dependency, stateful multi-language syntax highlighter (60fps on 10k-line diffs).
// Carries multi-line state across lines (/* ... */, `template`, """docstring""", <!-- ... -->, HTML tags).

export interface SyntaxToken {
  text: string;
  className?: string;
}

export type CodeLanguage =
  | 'ts'
  | 'html'
  | 'scss'
  | 'json'
  | 'python'
  | 'go'
  | 'rust'
  | 'java'
  | 'sql'
  | 'yaml'
  | 'bash'
  | 'dockerfile'
  | 'markdown'
  | 'plain';

export interface LexerState {
  inBlockComment?: boolean;
  inTemplateString?: boolean;
  inTripleQuote?: "'''" | '"""' | null;
  inHtmlComment?: boolean;
  inHtmlTag?: boolean;
  inRawBacktick?: boolean;
}

export function detectLanguage(filePath: string): CodeLanguage {
  const normalized = filePath.replace(/\\/g, '/').toLowerCase();
  const base = normalized.split('/').pop() ?? normalized;

  if (base === 'dockerfile' || base.startsWith('dockerfile.') || base.endsWith('.dockerfile')) {
    return 'dockerfile';
  }
  if (base === 'makefile' || base.endsWith('.sh') || base.endsWith('.bash') || base.endsWith('.zsh')) {
    return 'bash';
  }
  if (
    base.endsWith('.ts') ||
    base.endsWith('.tsx') ||
    base.endsWith('.mts') ||
    base.endsWith('.cts') ||
    base.endsWith('.js') ||
    base.endsWith('.jsx') ||
    base.endsWith('.mjs') ||
    base.endsWith('.cjs')
  ) {
    return 'ts';
  }
  if (
    base.endsWith('.html') ||
    base.endsWith('.htm') ||
    base.endsWith('.svg') ||
    base.endsWith('.xml') ||
    base.endsWith('.vue') ||
    base.endsWith('.svelte')
  ) {
    return 'html';
  }
  if (base.endsWith('.scss') || base.endsWith('.css') || base.endsWith('.less') || base.endsWith('.sass')) {
    return 'scss';
  }
  if (base.endsWith('.json') || base.endsWith('.jsonc') || base.endsWith('.json5')) {
    return 'json';
  }
  if (base.endsWith('.py') || base.endsWith('.pyi')) {
    return 'python';
  }
  if (base.endsWith('.go')) {
    return 'go';
  }
  if (base.endsWith('.rs')) {
    return 'rust';
  }
  if (
    base.endsWith('.java') ||
    base.endsWith('.kt') ||
    base.endsWith('.kts') ||
    base.endsWith('.cs') ||
    base.endsWith('.swift') ||
    base.endsWith('.dart')
  ) {
    return 'java';
  }
  if (base.endsWith('.sql') || base.endsWith('.psql')) {
    return 'sql';
  }
  if (base.endsWith('.yml') || base.endsWith('.yaml') || base.endsWith('.toml')) {
    return 'yaml';
  }
  if (base.endsWith('.md') || base.endsWith('.mdx')) {
    return 'markdown';
  }
  return 'plain';
}

const TS_KEYWORDS = new Set([
  'import', 'export', 'from', 'as', 'const', 'let', 'var', 'function', 'return',
  'if', 'else', 'for', 'of', 'in', 'while', 'do', 'switch', 'case', 'default',
  'break', 'continue', 'class', 'interface', 'type', 'enum', 'extends', 'implements',
  'new', 'this', 'super', 'public', 'private', 'protected', 'readonly', 'static',
  'abstract', 'override', 'declare', 'namespace', 'module', 'async', 'await', 'yield',
  'try', 'catch', 'finally', 'throw', 'true', 'false', 'null', 'undefined', 'void',
  'typeof', 'keyof', 'infer', 'satisfies', 'instanceof', 'delete'
]);

const TS_TYPES = new Set([
  'string', 'number', 'boolean', 'any', 'unknown', 'never', 'object', 'symbol', 'bigint',
  'Observable', 'Signal', 'WritableSignal', 'BehaviorSubject', 'Subject', 'ReplaySubject',
  'Promise', 'Record', 'Partial', 'Required', 'Readonly', 'Pick', 'Omit', 'Array', 'Map', 'Set',
  'HttpClient', 'ChangeDetectionStrategy', 'DestroyRef', 'EventEmitter', 'React', 'FC'
]);

const PYTHON_KEYWORDS = new Set([
  'def', 'class', 'import', 'from', 'as', 'return', 'yield', 'if', 'elif', 'else',
  'for', 'while', 'break', 'continue', 'pass', 'try', 'except', 'finally', 'raise',
  'with', 'lambda', 'and', 'or', 'not', 'in', 'is', 'None', 'True', 'False', 'async',
  'await', 'global', 'nonlocal', 'assert', 'del', 'match', 'case'
]);

const PYTHON_TYPES = new Set([
  'int', 'str', 'float', 'bool', 'list', 'dict', 'set', 'tuple', 'bytes', 'object',
  'Any', 'Optional', 'Union', 'List', 'Dict', 'Set', 'Tuple', 'Callable', 'Sequence', 'Iterable'
]);

const GO_KEYWORDS = new Set([
  'package', 'import', 'func', 'return', 'var', 'const', 'type', 'struct', 'interface',
  'map', 'chan', 'if', 'else', 'for', 'range', 'switch', 'case', 'default', 'select',
  'go', 'defer', 'break', 'continue', 'fallthrough', 'goto', 'true', 'false', 'nil', 'iota'
]);

const GO_TYPES = new Set([
  'string', 'bool', 'byte', 'rune', 'error', 'any', 'int', 'int8', 'int16', 'int32', 'int64',
  'uint', 'uint8', 'uint16', 'uint32', 'uint64', 'uintptr', 'float32', 'float64', 'context'
]);

const RUST_KEYWORDS = new Set([
  'fn', 'let', 'mut', 'const', 'static', 'pub', 'use', 'mod', 'crate', 'super', 'self', 'Self',
  'struct', 'enum', 'trait', 'impl', 'type', 'where', 'for', 'in', 'while', 'loop', 'if', 'else',
  'match', 'return', 'break', 'continue', 'async', 'await', 'move', 'ref', 'as', 'unsafe',
  'extern', 'dyn', 'true', 'false'
]);

const RUST_TYPES = new Set([
  'String', 'str', 'Vec', 'Option', 'Result', 'Box', 'Arc', 'Rc', 'Mutex', 'HashMap', 'HashSet',
  'BTreeMap', 'Path', 'PathBuf', 'bool', 'char', 'usize', 'isize', 'u8', 'u16', 'u32', 'u64',
  'i8', 'i16', 'i32', 'i64', 'f32', 'f64', 'Some', 'None', 'Ok', 'Err'
]);

const JAVA_KEYWORDS = new Set([
  'package', 'import', 'public', 'private', 'protected', 'class', 'interface', 'enum', 'record',
  'extends', 'implements', 'abstract', 'final', 'static', 'void', 'return', 'new', 'this', 'super',
  'if', 'else', 'for', 'while', 'do', 'switch', 'case', 'default', 'break', 'continue',
  'try', 'catch', 'finally', 'throw', 'throws', 'synchronized', 'volatile', 'transient',
  'true', 'false', 'null', 'var', 'val', 'fun', 'override', 'async', 'await', 'using', 'namespace'
]);

const JAVA_TYPES = new Set([
  'String', 'Integer', 'Long', 'Double', 'Float', 'Boolean', 'Object', 'List', 'Map', 'Set',
  'Optional', 'Stream', 'CompletableFuture', 'int', 'long', 'double', 'float', 'boolean', 'byte', 'char'
]);

const SQL_KEYWORDS = new Set([
  'SELECT', 'FROM', 'WHERE', 'JOIN', 'LEFT', 'RIGHT', 'INNER', 'OUTER', 'FULL', 'CROSS', 'ON',
  'GROUP', 'BY', 'HAVING', 'ORDER', 'ASC', 'DESC', 'LIMIT', 'OFFSET', 'INSERT', 'INTO', 'VALUES',
  'UPDATE', 'SET', 'DELETE', 'CREATE', 'ALTER', 'DROP', 'TABLE', 'INDEX', 'VIEW', 'TRIGGER',
  'PRIMARY', 'KEY', 'FOREIGN', 'REFERENCES', 'UNIQUE', 'NOT', 'NULL', 'DEFAULT', 'CHECK',
  'AND', 'OR', 'IN', 'IS', 'LIKE', 'ILIKE', 'BETWEEN', 'EXISTS', 'CASE', 'WHEN', 'THEN', 'ELSE',
  'END', 'AS', 'DISTINCT', 'UNION', 'ALL', 'WITH', 'RECURSIVE', 'RETURNING', 'BEGIN', 'COMMIT',
  'ROLLBACK', 'TRANSACTION', 'PRAGMA', 'IF', 'CASCADE', 'CONSTRAINT', 'TRUE', 'FALSE'
]);

const SQL_TYPES = new Set([
  'INT', 'INTEGER', 'BIGINT', 'SMALLINT', 'TEXT', 'VARCHAR', 'CHAR', 'BOOLEAN', 'BOOL',
  'TIMESTAMP', 'TIMESTAMPTZ', 'DATE', 'NUMERIC', 'DECIMAL', 'REAL', 'FLOAT', 'DOUBLE', 'JSON', 'JSONB', 'UUID', 'BLOB'
]);

const BASH_KEYWORDS = new Set([
  'if', 'then', 'else', 'elif', 'fi', 'for', 'while', 'until', 'do', 'done', 'case', 'esac',
  'in', 'function', 'return', 'exit', 'export', 'local', 'readonly', 'set', 'unset', 'shift',
  'source', 'echo', 'printf', 'cd', 'pwd', 'true', 'false'
]);

const DOCKERFILE_KEYWORDS = new Set([
  'FROM', 'RUN', 'CMD', 'LABEL', 'EXPOSE', 'ENV', 'ADD', 'COPY', 'ENTRYPOINT', 'VOLUME',
  'USER', 'WORKDIR', 'ARG', 'ONBUILD', 'STOPSIGNAL', 'HEALTHCHECK', 'SHELL', 'AS'
]);

const REGEX_PRECEDING_KEYWORDS = new Set([
  'return', 'throw', 'case', 'in', 'of', 'typeof', 'void', 'delete', 'new', 'yield', 'await'
]);

const REGEX_PRECEDING_CHARS = new Set([
  '(', '[', '{', ',', ';', ':', '=', '!', '?', '&', '|', '+', '-', '*', '%', '^', '~', '<', '>'
]);

const EMPTY_TOKENS: SyntaxToken[] = [];
const SCSS_REGEX =
  /(\/\*[\s\S]*?\*\/|\/\/.*$|#[0-9a-fA-F]{3,8}\b|\$[a-zA-Z_-][\w-]*|--[a-zA-Z_-][\w-]*|@[a-zA-Z-]+|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\b\d+(?:\.\d+)?(?:px|rem|em|vh|vw|%|ms|s)?\b)/gm;

function isWordStart(code: number): boolean {
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95 ||
    code === 36
  );
}

function isWordChar(code: number): boolean {
  return isWordStart(code) || (code >= 48 && code <= 57);
}

function isDigitChar(code: number): boolean {
  return code >= 48 && code <= 57;
}

function isHexChar(code: number): boolean {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 70) ||
    (code >= 97 && code <= 102) ||
    code === 95
  );
}

interface CStyleProfile {
  keywords: Set<string>;
  types: Set<string>;
  allowDecorators: boolean;
  allowTemplateStrings: boolean;
  allowRawBacktick: boolean;
  allowRegexLiteral: boolean;
  allowSingleQuoteString: boolean;
  allowHashComment?: boolean;
  caseInsensitiveKeywords?: boolean;
}

const TS_PROFILE: CStyleProfile = {
  keywords: TS_KEYWORDS,
  types: TS_TYPES,
  allowDecorators: true,
  allowTemplateStrings: true,
  allowRawBacktick: false,
  allowRegexLiteral: true,
  allowSingleQuoteString: true
};

const JSON_PROFILE: CStyleProfile = {
  keywords: new Set(['true', 'false', 'null']),
  types: new Set(),
  allowDecorators: false,
  allowTemplateStrings: false,
  allowRawBacktick: false,
  allowRegexLiteral: false,
  allowSingleQuoteString: false
};

const GO_PROFILE: CStyleProfile = {
  keywords: GO_KEYWORDS,
  types: GO_TYPES,
  allowDecorators: false,
  allowTemplateStrings: false,
  allowRawBacktick: true,
  allowRegexLiteral: false,
  allowSingleQuoteString: true
};

const RUST_PROFILE: CStyleProfile = {
  keywords: RUST_KEYWORDS,
  types: RUST_TYPES,
  allowDecorators: false,
  allowTemplateStrings: false,
  allowRawBacktick: false,
  allowRegexLiteral: false,
  allowSingleQuoteString: false // Rust lifetimes 'a should not open strings!
};

const JAVA_PROFILE: CStyleProfile = {
  keywords: JAVA_KEYWORDS,
  types: JAVA_TYPES,
  allowDecorators: true,
  allowTemplateStrings: false,
  allowRawBacktick: false,
  allowRegexLiteral: false,
  allowSingleQuoteString: true
};

function tokenizeCStyleLine(
  line: string,
  profile: CStyleProfile,
  state: LexerState
): SyntaxToken[] {
  const tokens: SyntaxToken[] = [];
  const len = line.length;
  let i = 0;
  let plainStart = 0;
  let lastNonWsChar = '';
  let lastWord = '';

  const flushPlain = (end: number) => {
    if (end > plainStart) {
      tokens.push({ text: line.slice(plainStart, end) });
    }
  };

  // Continue open multi-line block comment /* ... */
  if (state.inBlockComment) {
    const closeIdx = line.indexOf('*/');
    if (closeIdx === -1) {
      return [{ text: line, className: 'tok-cmt' }];
    }
    const end = closeIdx + 2;
    tokens.push({ text: line.slice(0, end), className: 'tok-cmt' });
    state.inBlockComment = false;
    i = end;
    plainStart = end;
  }

  // Continue open multi-line template string `...` or Go raw backtick string
  if (state.inTemplateString || state.inRawBacktick) {
    let j = i;
    while (j < len) {
      if (state.inTemplateString && line.charCodeAt(j) === 92 /* \ */) {
        j += 2;
        continue;
      }
      if (line.charCodeAt(j) === 96 /* ` */) {
        j++;
        state.inTemplateString = false;
        state.inRawBacktick = false;
        break;
      }
      j++;
    }
    tokens.push({ text: line.slice(i, j), className: 'tok-str' });
    i = j;
    plainStart = j;
    if (i >= len) return tokens;
  }

  while (i < len) {
    const c = line.charCodeAt(i);

    // Line comment //
    if (c === 47 && i + 1 < len && line.charCodeAt(i + 1) === 47) {
      flushPlain(i);
      tokens.push({ text: line.slice(i), className: 'tok-cmt' });
      return tokens;
    }

    // Block comment /* ... */ (stateful across lines!)
    if (c === 47 && i + 1 < len && line.charCodeAt(i + 1) === 42) {
      flushPlain(i);
      const closeIdx = line.indexOf('*/', i + 2);
      if (closeIdx === -1) {
        state.inBlockComment = true;
        tokens.push({ text: line.slice(i), className: 'tok-cmt' });
        return tokens;
      }
      const end = closeIdx + 2;
      tokens.push({ text: line.slice(i, end), className: 'tok-cmt' });
      i = end;
      plainStart = end;
      continue;
    }

    // Rust attributes #[...] / #![...]
    if (profile === RUST_PROFILE && c === 35 /* # */ && (line[i + 1] === '[' || (line[i + 1] === '!' && line[i + 2] === '['))) {
      flushPlain(i);
      const closeIdx = line.indexOf(']', i + 2);
      const end = closeIdx === -1 ? len : closeIdx + 1;
      tokens.push({ text: line.slice(i, end), className: 'tok-dec' });
      i = end;
      plainStart = end;
      continue;
    }

    // Strings: ", ', `
    if (
      c === 34 ||
      (c === 39 && profile.allowSingleQuoteString) ||
      (c === 96 && (profile.allowTemplateStrings || profile.allowRawBacktick))
    ) {
      flushPlain(i);
      let j = i + 1;
      let closed = false;
      while (j < len) {
        const ch = line.charCodeAt(j);
        if (ch === 92 && !profile.allowRawBacktick) {
          j += 2;
          continue;
        }
        if (ch === c) {
          j++;
          closed = true;
          break;
        }
        j++;
      }
      if (!closed && c === 96) {
        if (profile.allowTemplateStrings) state.inTemplateString = true;
        if (profile.allowRawBacktick) state.inRawBacktick = true;
      }
      const isJsonKey =
        profile === JSON_PROFILE &&
        c === 34 &&
        closed &&
        /^\s*:/.test(line.slice(j));
      tokens.push({
        text: line.slice(i, j),
        className: isJsonKey ? 'tok-attr' : 'tok-str'
      });
      i = j;
      plainStart = j;
      lastNonWsChar = line[j - 1] ?? '';
      lastWord = '';
      continue;
    }

    // Rust char literal 'x' or '\n' (without mistaking lifetime 'a)
    if (profile === RUST_PROFILE && c === 39 /* ' */) {
      const m = line.slice(i).match(/^'(?:\\.|[^'\\])'/);
      if (m) {
        flushPlain(i);
        tokens.push({ text: m[0], className: 'tok-str' });
        i += m[0].length;
        plainStart = i;
        continue;
      }
      const lt = line.slice(i).match(/^'[a-zA-Z_]\w*/);
      if (lt) {
        flushPlain(i);
        tokens.push({ text: lt[0], className: 'tok-dec' });
        i += lt[0].length;
        plainStart = i;
        continue;
      }
    }

    // Regex literal (TS/JS)
    if (
      profile.allowRegexLiteral &&
      c === 47 &&
      i + 1 < len &&
      line.charCodeAt(i + 1) !== 47 &&
      line.charCodeAt(i + 1) !== 42 &&
      (lastNonWsChar === '' ||
        REGEX_PRECEDING_CHARS.has(lastNonWsChar) ||
        REGEX_PRECEDING_KEYWORDS.has(lastWord))
    ) {
      let j = i + 1;
      let inClass = false;
      let closed = false;
      while (j < len) {
        const ch = line.charCodeAt(j);
        if (ch === 92) {
          j += 2;
          continue;
        }
        if (ch === 91) inClass = true;
        else if (ch === 93) inClass = false;
        else if (ch === 47 && !inClass) {
          j++;
          while (j < len && isWordStart(line.charCodeAt(j))) j++;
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
        lastNonWsChar = '/';
        lastWord = '';
        continue;
      }
    }

    // Decorators / Annotations (@Component, @Override)
    if (profile.allowDecorators && c === 64 && i + 1 < len && isWordStart(line.charCodeAt(i + 1))) {
      flushPlain(i);
      let j = i + 2;
      while (j < len && isWordChar(line.charCodeAt(j))) j++;
      tokens.push({ text: line.slice(i, j), className: 'tok-dec' });
      i = j;
      plainStart = j;
      lastNonWsChar = line[j - 1] ?? '';
      lastWord = '';
      continue;
    }

    // Numbers
    if (isDigitChar(c) && (i === 0 || !isWordChar(line.charCodeAt(i - 1)))) {
      flushPlain(i);
      let j = i + 1;
      if (c === 48 && j < len && (line[j] === 'x' || line[j] === 'X')) {
        j++;
        while (j < len && isHexChar(line.charCodeAt(j))) j++;
      } else {
        while (j < len && (isDigitChar(line.charCodeAt(j)) || line[j] === '.' || line[j] === '_')) {
          j++;
        }
      }
      tokens.push({ text: line.slice(i, j), className: 'tok-num' });
      i = j;
      plainStart = j;
      lastNonWsChar = line[j - 1] ?? '';
      lastWord = '';
      continue;
    }

    // Identifiers / Keywords / Types
    if (isWordStart(c)) {
      let j = i + 1;
      while (j < len && isWordChar(line.charCodeAt(j))) j++;
      const word = line.slice(i, j);
      const lookup = profile.caseInsensitiveKeywords ? word.toUpperCase() : word;
      let cls: string | undefined;
      if (profile.keywords.has(lookup)) {
        cls = 'tok-kw';
      } else if (profile.types.has(lookup)) {
        cls = 'tok-typ';
      } else if (profile === RUST_PROFILE && j < len && line[j] === '!') {
        cls = 'tok-dec';
        j++;
      } else if (
        profile !== JSON_PROFILE &&
        word.length >= 2 &&
        word.charCodeAt(0) >= 65 &&
        word.charCodeAt(0) <= 90 &&
        /[a-z]/.test(word)
      ) {
        cls = 'tok-typ';
      }
      if (cls) {
        flushPlain(i);
        tokens.push({ text: line.slice(i, j), className: cls });
        plainStart = j;
      }
      i = j;
      lastNonWsChar = line[j - 1] ?? '';
      lastWord = word;
      continue;
    }

    if (c !== 32 && c !== 9 && c !== 13) {
      lastNonWsChar = line[i];
      lastWord = '';
    }
    i++;
  }

  flushPlain(len);
  return tokens;
}

function tokenizePythonLine(line: string, state: LexerState): SyntaxToken[] {
  const tokens: SyntaxToken[] = [];
  const len = line.length;
  let i = 0;
  let plainStart = 0;

  const flushPlain = (end: number) => {
    if (end > plainStart) tokens.push({ text: line.slice(plainStart, end) });
  };

  if (state.inTripleQuote) {
    const closeIdx = line.indexOf(state.inTripleQuote);
    if (closeIdx === -1) {
      return [{ text: line, className: 'tok-str' }];
    }
    const end = closeIdx + 3;
    tokens.push({ text: line.slice(0, end), className: 'tok-str' });
    state.inTripleQuote = null;
    i = end;
    plainStart = end;
  }

  while (i < len) {
    const c = line.charCodeAt(i);
    if (c === 35 /* # */) {
      flushPlain(i);
      tokens.push({ text: line.slice(i), className: 'tok-cmt' });
      return tokens;
    }
    if (c === 64 /* @ */ && i + 1 < len && isWordStart(line.charCodeAt(i + 1))) {
      flushPlain(i);
      let j = i + 1;
      while (j < len && (isWordChar(line.charCodeAt(j)) || line[j] === '.')) j++;
      tokens.push({ text: line.slice(i, j), className: 'tok-dec' });
      i = j;
      plainStart = j;
      continue;
    }
    if (line.startsWith('"""', i) || line.startsWith("'''", i)) {
      const delim = line.slice(i, i + 3) as '"""' | "'''";
      flushPlain(i);
      const closeIdx = line.indexOf(delim, i + 3);
      if (closeIdx === -1) {
        state.inTripleQuote = delim;
        tokens.push({ text: line.slice(i), className: 'tok-str' });
        return tokens;
      }
      const end = closeIdx + 3;
      tokens.push({ text: line.slice(i, end), className: 'tok-str' });
      i = end;
      plainStart = end;
      continue;
    }
    if (c === 34 || c === 39) {
      flushPlain(i);
      let j = i + 1;
      while (j < len) {
        if (line.charCodeAt(j) === 92) {
          j += 2;
          continue;
        }
        if (line.charCodeAt(j) === c) {
          j++;
          break;
        }
        j++;
      }
      tokens.push({ text: line.slice(i, j), className: 'tok-str' });
      i = j;
      plainStart = j;
      continue;
    }
    if (isDigitChar(c) && (i === 0 || !isWordChar(line.charCodeAt(i - 1)))) {
      flushPlain(i);
      let j = i + 1;
      while (j < len && (isDigitChar(line.charCodeAt(j)) || line[j] === '.' || line[j] === '_')) j++;
      tokens.push({ text: line.slice(i, j), className: 'tok-num' });
      i = j;
      plainStart = j;
      continue;
    }
    if (isWordStart(c)) {
      let j = i + 1;
      while (j < len && isWordChar(line.charCodeAt(j))) j++;
      const word = line.slice(i, j);
      const cls = PYTHON_KEYWORDS.has(word)
        ? 'tok-kw'
        : PYTHON_TYPES.has(word)
          ? 'tok-typ'
          : undefined;
      if (cls) {
        flushPlain(i);
        tokens.push({ text: word, className: cls });
        plainStart = j;
      }
      i = j;
      continue;
    }
    i++;
  }
  flushPlain(len);
  return tokens;
}

function tokenizeHtmlLine(line: string, state: LexerState): SyntaxToken[] {
  const tokens: SyntaxToken[] = [];
  const len = line.length;
  let i = 0;
  let plainStart = 0;

  const flushPlain = (end: number) => {
    if (end > plainStart) tokens.push({ text: line.slice(plainStart, end) });
  };

  if (state.inHtmlComment) {
    const closeIdx = line.indexOf('-->');
    if (closeIdx === -1) {
      return [{ text: line, className: 'tok-cmt' }];
    }
    const end = closeIdx + 3;
    tokens.push({ text: line.slice(0, end), className: 'tok-cmt' });
    state.inHtmlComment = false;
    i = end;
    plainStart = end;
  }

  while (i < len) {
    if (state.inHtmlTag) {
      const c = line.charCodeAt(i);
      if (c === 62 /* > */) {
        flushPlain(i);
        tokens.push({ text: '>', className: 'tok-tag' });
        state.inHtmlTag = false;
        i++;
        plainStart = i;
        continue;
      }
      if (c === 47 && line[i + 1] === '>') {
        flushPlain(i);
        tokens.push({ text: '/>', className: 'tok-tag' });
        state.inHtmlTag = false;
        i += 2;
        plainStart = i;
        continue;
      }
      if (c === 34 || c === 39) {
        flushPlain(i);
        let j = i + 1;
        while (j < len && line.charCodeAt(j) !== c) {
          if (line.charCodeAt(j) === 92) j++;
          j++;
        }
        if (j < len) j++;
        tokens.push({ text: line.slice(i, j), className: 'tok-str' });
        i = j;
        plainStart = j;
        continue;
      }
      // Angular / Vue / HTML attribute name
      const attrMatch = line.slice(i).match(/^(\[\([\w.-]+\)\]|\[[\w.-]+\]|\([\w.-]+\)|\*[\w-]+|[@#:][\w.-]+|[a-zA-Z_][\w:.-]*)(?=\s*=|\s|>|\/|$)/);
      if (attrMatch) {
        flushPlain(i);
        const attr = attrMatch[0];
        const isFrameworkBinding =
          attr.startsWith('[') || attr.startsWith('(') || attr.startsWith('*') || attr.startsWith('@') || attr.startsWith('#') || attr.startsWith(':');
        tokens.push({ text: attr, className: isFrameworkBinding ? 'tok-dec' : 'tok-attr' });
        i += attr.length;
        plainStart = i;
        continue;
      }
      i++;
      continue;
    }

    // HTML comment <!-- ... -->
    if (line.startsWith('<!--', i)) {
      flushPlain(i);
      const closeIdx = line.indexOf('-->', i + 4);
      if (closeIdx === -1) {
        state.inHtmlComment = true;
        tokens.push({ text: line.slice(i), className: 'tok-cmt' });
        return tokens;
      }
      const end = closeIdx + 3;
      tokens.push({ text: line.slice(i, end), className: 'tok-cmt' });
      i = end;
      plainStart = end;
      continue;
    }

    // Angular 17+ control flow (@if, @for, @switch, @defer, @empty, @else, @case, @default)
    if (line.charCodeAt(i) === 64 /* @ */) {
      const m = line.slice(i).match(/^@(?:if|else|for|empty|switch|case|default|defer|placeholder|loading|error|let)\b/);
      if (m) {
        flushPlain(i);
        tokens.push({ text: m[0], className: 'tok-kw' });
        i += m[0].length;
        plainStart = i;
        continue;
      }
    }

    // Interpolation {{ ... }}
    if (line.startsWith('{{', i)) {
      const closeIdx = line.indexOf('}}', i + 2);
      if (closeIdx !== -1) {
        flushPlain(i);
        tokens.push({ text: line.slice(i, closeIdx + 2), className: 'tok-typ' });
        i = closeIdx + 2;
        plainStart = i;
        continue;
      }
    }

    // Opening / Closing HTML tag
    if (line.charCodeAt(i) === 60 /* < */) {
      const m = line.slice(i).match(/^<\/?[a-zA-Z][\w:-]*/);
      if (m) {
        flushPlain(i);
        tokens.push({ text: m[0], className: 'tok-tag' });
        state.inHtmlTag = true;
        i += m[0].length;
        plainStart = i;
        continue;
      }
    }

    i++;
  }

  flushPlain(len);
  return tokens;
}

function tokenizeScssLine(line: string, state: LexerState): SyntaxToken[] {
  const tokens: SyntaxToken[] = [];
  let startOffset = 0;

  if (state.inBlockComment) {
    const closeIdx = line.indexOf('*/');
    if (closeIdx === -1) return [{ text: line, className: 'tok-cmt' }];
    startOffset = closeIdx + 2;
    tokens.push({ text: line.slice(0, startOffset), className: 'tok-cmt' });
    state.inBlockComment = false;
  }

  const rest = startOffset > 0 ? line.slice(startOffset) : line;
  const openBlock = rest.indexOf('/*');
  if (openBlock !== -1 && rest.indexOf('*/', openBlock + 2) === -1) {
    const before = rest.slice(0, openBlock);
    if (before) tokens.push(...tokenizeScssLine(before, {}));
    state.inBlockComment = true;
    tokens.push({ text: rest.slice(openBlock), className: 'tok-cmt' });
    return tokens;
  }

  SCSS_REGEX.lastIndex = 0;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = SCSS_REGEX.exec(rest)) !== null) {
    const text = match[0];
    if (text.length === 0) {
      SCSS_REGEX.lastIndex++;
      continue;
    }
    if (match.index > lastIndex) {
      tokens.push({ text: rest.slice(lastIndex, match.index) });
    }
    const c0 = text.charCodeAt(0);
    let className: string | undefined;
    if (c0 === 47) className = 'tok-cmt';
    else if (c0 === 35) className = 'tok-num';
    else if (c0 === 36 || c0 === 45) className = 'tok-typ';
    else if (c0 === 64) className = 'tok-kw';
    else if (c0 === 34 || c0 === 39) className = 'tok-str';
    else if (isDigitChar(c0)) className = 'tok-num';
    tokens.push(className ? { text, className } : { text });
    lastIndex = match.index + text.length;
  }
  if (lastIndex < rest.length) tokens.push({ text: rest.slice(lastIndex) });
  return tokens;
}

function tokenizeSqlLine(line: string, state: LexerState): SyntaxToken[] {
  const tokens: SyntaxToken[] = [];
  const len = line.length;
  let i = 0;
  let plainStart = 0;
  const flushPlain = (end: number) => {
    if (end > plainStart) tokens.push({ text: line.slice(plainStart, end) });
  };

  if (state.inBlockComment) {
    const closeIdx = line.indexOf('*/');
    if (closeIdx === -1) return [{ text: line, className: 'tok-cmt' }];
    tokens.push({ text: line.slice(0, closeIdx + 2), className: 'tok-cmt' });
    state.inBlockComment = false;
    i = closeIdx + 2;
    plainStart = i;
  }

  while (i < len) {
    if (line.startsWith('--', i)) {
      flushPlain(i);
      tokens.push({ text: line.slice(i), className: 'tok-cmt' });
      return tokens;
    }
    if (line.startsWith('/*', i)) {
      flushPlain(i);
      const closeIdx = line.indexOf('*/', i + 2);
      if (closeIdx === -1) {
        state.inBlockComment = true;
        tokens.push({ text: line.slice(i), className: 'tok-cmt' });
        return tokens;
      }
      tokens.push({ text: line.slice(i, closeIdx + 2), className: 'tok-cmt' });
      i = closeIdx + 2;
      plainStart = i;
      continue;
    }
    const c = line.charCodeAt(i);
    if (c === 39 || c === 34) {
      flushPlain(i);
      let j = i + 1;
      while (j < len) {
        if (line.charCodeAt(j) === c) {
          if (line.charCodeAt(j + 1) === c) {
            j += 2;
            continue;
          }
          j++;
          break;
        }
        j++;
      }
      tokens.push({ text: line.slice(i, j), className: 'tok-str' });
      i = j;
      plainStart = j;
      continue;
    }
    if (isDigitChar(c) && (i === 0 || !isWordChar(line.charCodeAt(i - 1)))) {
      flushPlain(i);
      let j = i + 1;
      while (j < len && (isDigitChar(line.charCodeAt(j)) || line[j] === '.')) j++;
      tokens.push({ text: line.slice(i, j), className: 'tok-num' });
      i = j;
      plainStart = j;
      continue;
    }
    if (isWordStart(c)) {
      let j = i + 1;
      while (j < len && isWordChar(line.charCodeAt(j))) j++;
      const word = line.slice(i, j);
      const upper = word.toUpperCase();
      const cls = SQL_KEYWORDS.has(upper) ? 'tok-kw' : SQL_TYPES.has(upper) ? 'tok-typ' : undefined;
      if (cls) {
        flushPlain(i);
        tokens.push({ text: word, className: cls });
        plainStart = j;
      }
      i = j;
      continue;
    }
    i++;
  }
  flushPlain(len);
  return tokens;
}

function tokenizeYamlLine(line: string): SyntaxToken[] {
  const trimmed = line.trimStart();
  if (trimmed.startsWith('#')) return [{ text: line, className: 'tok-cmt' }];
  const tokens: SyntaxToken[] = [];
  const kv = line.match(/^(\s*-?\s*)([a-zA-Z0-9_.-]+)(\s*[:=]\s*)(.*)$/);
  if (kv) {
    if (kv[1]) tokens.push({ text: kv[1] });
    tokens.push({ text: kv[2], className: 'tok-attr' });
    tokens.push({ text: kv[3] });
    const val = kv[4];
    if (val) {
      const valTrim = val.trim();
      if (valTrim.startsWith('#')) tokens.push({ text: val, className: 'tok-cmt' });
      else if (/^(?:true|false|null|~)$/i.test(valTrim)) tokens.push({ text: val, className: 'tok-kw' });
      else if (/^-?\d+(?:\.\d+)?$/.test(valTrim)) tokens.push({ text: val, className: 'tok-num' });
      else if (/^["'].*["']$/.test(valTrim)) tokens.push({ text: val, className: 'tok-str' });
      else tokens.push({ text: val });
    }
    return tokens;
  }
  if (/^\s*\[.+\]\s*$/.test(line)) {
    return [{ text: line, className: 'tok-kw' }];
  }
  return [{ text: line }];
}

function tokenizeBashOrDockerLine(line: string, isDocker: boolean): SyntaxToken[] {
  const trimmed = line.trimStart();
  if (trimmed.startsWith('#')) return [{ text: line, className: 'tok-cmt' }];
  const tokens: SyntaxToken[] = [];
  const len = line.length;
  let i = 0;
  let plainStart = 0;
  const flushPlain = (end: number) => {
    if (end > plainStart) tokens.push({ text: line.slice(plainStart, end) });
  };

  while (i < len) {
    const c = line.charCodeAt(i);
    if (c === 35 && (i === 0 || line[i - 1] === ' ' || line[i - 1] === '\t')) {
      flushPlain(i);
      tokens.push({ text: line.slice(i), className: 'tok-cmt' });
      return tokens;
    }
    if (c === 34 || c === 39) {
      flushPlain(i);
      let j = i + 1;
      while (j < len) {
        if (line.charCodeAt(j) === 92 && c === 34) {
          j += 2;
          continue;
        }
        if (line.charCodeAt(j) === c) {
          j++;
          break;
        }
        j++;
      }
      tokens.push({ text: line.slice(i, j), className: 'tok-str' });
      i = j;
      plainStart = j;
      continue;
    }
    if (c === 36 /* $ */) {
      const m = line.slice(i).match(/^\$(?:\{[^}]+\}|[a-zA-Z_]\w*)/);
      if (m) {
        flushPlain(i);
        tokens.push({ text: m[0], className: 'tok-typ' });
        i += m[0].length;
        plainStart = i;
        continue;
      }
    }
    if (isWordStart(c)) {
      let j = i + 1;
      while (j < len && isWordChar(line.charCodeAt(j))) j++;
      const word = line.slice(i, j);
      const isKw = isDocker
        ? DOCKERFILE_KEYWORDS.has(word.toUpperCase())
        : BASH_KEYWORDS.has(word);
      if (isKw) {
        flushPlain(i);
        tokens.push({ text: word, className: 'tok-kw' });
        plainStart = j;
      }
      i = j;
      continue;
    }
    i++;
  }
  flushPlain(len);
  return tokens;
}

function tokenizeMarkdownLine(line: string): SyntaxToken[] {
  if (/^\s*#{1,6}\s/.test(line)) return [{ text: line, className: 'tok-kw' }];
  if (/^\s*```/.test(line)) return [{ text: line, className: 'tok-dec' }];
  if (/^\s*>/.test(line)) return [{ text: line, className: 'tok-cmt' }];
  if (!line.includes('`')) return [{ text: line }];
  const tokens: SyntaxToken[] = [];
  const parts = line.split(/(`[^`]+`)/g);
  for (const part of parts) {
    if (!part) continue;
    if (part.startsWith('`') && part.endsWith('`') && part.length >= 2) {
      tokens.push({ text: part, className: 'tok-str' });
    } else {
      tokens.push({ text: part });
    }
  }
  return tokens;
}

function tokenizeLineWithState(line: string, lang: CodeLanguage, state: LexerState): SyntaxToken[] {
  if (!line) return EMPTY_TOKENS;
  if (line.length > 1600) return [{ text: line }];
  if (lang === 'plain') return [{ text: line }];

  switch (lang) {
    case 'ts':
      return tokenizeCStyleLine(line, TS_PROFILE, state);
    case 'json':
      return tokenizeCStyleLine(line, JSON_PROFILE, state);
    case 'go':
      return tokenizeCStyleLine(line, GO_PROFILE, state);
    case 'rust':
      return tokenizeCStyleLine(line, RUST_PROFILE, state);
    case 'java':
      return tokenizeCStyleLine(line, JAVA_PROFILE, state);
    case 'python':
      return tokenizePythonLine(line, state);
    case 'html':
      return tokenizeHtmlLine(line, state);
    case 'scss':
      return tokenizeScssLine(line, state);
    case 'sql':
      return tokenizeSqlLine(line, state);
    case 'yaml':
      return tokenizeYamlLine(line);
    case 'bash':
      return tokenizeBashOrDockerLine(line, false);
    case 'dockerfile':
      return tokenizeBashOrDockerLine(line, true);
    case 'markdown':
      return tokenizeMarkdownLine(line);
    default:
      return [{ text: line }];
  }
}

/**
 * Tokenize a single line without prior cross-line state (backwards-compatible helper).
 */
export function tokenizeLine(line: string, lang: CodeLanguage): SyntaxToken[] {
  return tokenizeLineWithState(line, lang, {});
}

/**
 * Stateful multi-line tokenizer: carries block comment, template literal, docstring,
 * and multi-line HTML tag/comment state accurately across consecutive lines.
 */
export function tokenizeLines(lines: string[], lang: CodeLanguage): SyntaxToken[][] {
  const state: LexerState = {};
  return lines.map((line) => tokenizeLineWithState(line, lang, state));
}

/**
 * Stateful tokenizer for diff hunks: tracks separate old-side and new-side lexer states
 * so deleted lines never corrupt multi-line comment/string state of added lines and vice versa.
 */
export function tokenizeDiffHunkLines(
  lines: ReadonlyArray<{ type: 'add' | 'del' | 'context'; content: string }>,
  lang: CodeLanguage
): SyntaxToken[][] {
  if (lang === 'plain') {
    return lines.map((l) => (l.content ? [{ text: l.content }] : EMPTY_TOKENS));
  }
  const oldState: LexerState = {};
  const newState: LexerState = {};
  return lines.map((line) => {
    if (line.type === 'del') {
      return tokenizeLineWithState(line.content, lang, oldState);
    }
    if (line.type === 'add') {
      return tokenizeLineWithState(line.content, lang, newState);
    }
    // Context line advances both sides in lockstep (using newState as canonical display tokens)
    const tokens = tokenizeLineWithState(line.content, lang, newState);
    oldState.inBlockComment = newState.inBlockComment;
    oldState.inTemplateString = newState.inTemplateString;
    oldState.inTripleQuote = newState.inTripleQuote;
    oldState.inHtmlComment = newState.inHtmlComment;
    oldState.inHtmlTag = newState.inHtmlTag;
    oldState.inRawBacktick = newState.inRawBacktick;
    return tokens;
  });
}
