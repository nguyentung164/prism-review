import { createRequire } from 'node:module';
import path from 'node:path';
import TreeSitter from '@vscode/tree-sitter-wasm';
import type { Language, Node, Parser as TreeParser } from '@vscode/tree-sitter-wasm';
import type { Finding, FindingSeverity, ParsedFileDiff, ReviewRule } from '@prism/shared';
import type { RepoReader } from '../git/repo-reader.js';
import { matchesRuleGlobs } from '../rules/loader.js';
import { scanSql, scanMapperXml } from './sql-rules.js';
import { createColumnChecker } from './sql-schema.js';

/**
 * Checks for languages the TypeScript compiler cannot judge. Every check here is a statement the
 * language definition itself makes wrong or pointless, provable from the syntax tree alone.
 */

export interface Hit {
  ruleId: string;
  line: number;
  title: string;
  message: string;
  severity: FindingSeverity;
  advisory?: boolean;
  /** What was matched, used to recognise a problem that already existed before the change. */
  text: string;
}

export type LanguageReadState = 'read' | 'partial' | 'failed';

const GRAMMAR_BY_EXT: Record<string, string> = {
  java: 'java',
  py: 'python',
  go: 'go',
  cs: 'c-sharp',
  php: 'php',
  rb: 'ruby',
  rs: 'rust',
  cpp: 'cpp',
  cc: 'cpp',
  cxx: 'cpp',
  hpp: 'cpp',
  c: 'cpp',
  h: 'cpp',
  ts: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  tsx: 'tsx',
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  jsx: 'javascript',
};

const TEST_PATH_RE =
  /(?:^|\/)(?:tests?|__tests__|specs?|testdata|fixtures)\/|(?:Tests?|IT|Spec)\.(?:java|cs|php)$|(?:^|\/)test_[^/]*\.py$|_test\.(?:py|go|rb)$|[._](?:spec|test)\.\w+$|_spec\.rb$/;

const extOf = (file: string): string => path.posix.extname(file).slice(1).toLowerCase();

export function grammarFor(filePath: string): string | undefined {
  return GRAMMAR_BY_EXT[extOf(filePath)];
}

let ready: Promise<string> | undefined;
const languages = new Map<string, Promise<Language>>();

async function loadLanguage(grammar: string): Promise<Language> {
  ready ??= (async () => {
    const dir = path.dirname(createRequire(import.meta.url).resolve('@vscode/tree-sitter-wasm'));
    await TreeSitter.Parser.init({ locateFile: (file) => path.join(dir, file) });
    return dir;
  })();
  const dir = await ready;
  let language = languages.get(grammar);
  if (!language) {
    language = TreeSitter.Language.load(path.join(dir, `tree-sitter-${grammar}.wasm`));
    languages.set(grammar, language);
  }
  return language;
}

// ── Syntax helpers ──────────────────────────────────────────────────────────

const flat = (node: Node | null | undefined): string => (node?.text ?? '').replace(/\s+/g, ' ').trim();
/** Same code apart from indentation; spaces inside a string still count. */
const sameText = (a: Node, b: Node): boolean => {
  const strip = (n: Node): string => n.text.replace(/^\{\s*|\s*\}$/g, '').replace(/\s*\n\s*/g, '\n').trim();
  return strip(a) === strip(b);
};
const lineOf = (node: Node): number => node.startPosition.row + 1;
const named = (node: Node): Node[] => node.namedChildren.filter((c): c is Node => c !== null);
const isComment = (node: Node): boolean => /comment/.test(node.type);
const operatorOf = (node: Node): string =>
  node.childForFieldName('operator')?.text ??
  node.children.find((c): c is Node => c !== null && !c.isNamed)?.text ??
  '';

function unparen(node: Node | null): Node | null {
  let cur = node;
  while (cur && /^(?:parenthesized_expression|condition_clause)$/.test(cur.type)) {
    const inner = named(cur).filter((c) => !isComment(c));
    if (inner.length !== 1) return cur;
    cur = inner[0];
  }
  return cur;
}

const PURE_CALL_RE = /^(?:equals|equalsIgnoreCase|isEmpty|isBlank|contains|containsKey|startsWith|endsWith|includes|length|size|(?:is|has|get)[A-Z]\w*|strings|len)$/;

/** True when evaluating the text twice is certain to give the same answer. */
function isRepeatable(node: Node): boolean {
  const text = node.text;
  if (/\+\+|--|<-|\bawait\b|\byield\b|:=/.test(text)) return false;
  if (/(?<![=!<>])=(?![=~>])/.test(text.replace(/<=|>=|=>/g, ''))) return false;
  for (const call of text.matchAll(/([\w$]+)[!?]?\s*(?:<[^<>()]*>)?\(/g)) {
    if (!PURE_CALL_RE.test(call[1]) && !/^(?:if|and|or|not|in|return)$/.test(call[1])) return false;
  }
  return !/\bnew\b|\b(?:random|next|read|poll|pop|shift|now)\w*\b/i.test(text);
}

function enclosing(node: Node, types: RegExp, stop: RegExp): Node | null {
  for (let cur = node.parent; cur; cur = cur.parent) {
    if (types.test(cur.type)) return cur;
    if (stop.test(cur.type)) return null;
  }
  return null;
}

const FUNCTION_RE =
  /^(?:method_declaration|constructor_declaration|lambda_expression|lambda|function_definition|function_declaration|func_literal|function_item|closure_expression|arrow_function|function_expression|anonymous_function|method_definition|method|singleton_method|local_function_statement|anonymous_method_expression|class_body|class_declaration|class_definition|do_block)$/;

// ── Checks shared by every language ─────────────────────────────────────────

const BINARY_TYPES = ['binary_expression', 'binary', 'comparison_operator', 'boolean_operator'];
const IF_TYPES = ['if_statement', 'if_expression', 'if'];
const TERNARY_TYPES = ['ternary_expression', 'conditional_expression', 'conditional'];
const ASSIGN_TYPES = ['assignment_expression', 'assignment_statement', 'assignment'];

interface Branch {
  condition: Node | null;
  body: Node | null;
  /** The final `else`; a condition can also be missing because it cannot be compared. */
  isElse?: boolean;
}

/** `if / else if / else` as a flat list, however the grammar nests it. */
function branchesOf(node: Node): Branch[] {
  const bodyOf = (n: Node): Node | null =>
    n.childForFieldName('consequence') ?? n.childForFieldName('body');
  // `if v, ok := f(); ok` tests a fresh value each time, so its condition text means nothing alone.
  const conditionOf = (n: Node): Node | null =>
    n.childForFieldName('initializer') || n.childForFieldName('condition')?.childForFieldName('initializer')
      ? null
      : n.childForFieldName('condition');
  const result: Branch[] = [{ condition: conditionOf(node), body: bodyOf(node) }];
  const addAlternative = (alt: Node): void => {
    if (/^(?:elif_clause|else_if_clause|elsif)$/.test(alt.type)) {
      result.push({ condition: conditionOf(alt), body: bodyOf(alt) });
      alt.childrenForFieldName('alternative').forEach((c) => c && addAlternative(c));
    } else if (/^(?:else_clause|else)$/.test(alt.type)) {
      const inner = named(alt).filter((c) => !isComment(c));
      if (inner.length === 1 && IF_TYPES.includes(inner[0].type)) result.push(...branchesOf(inner[0]));
      else result.push({ isElse: true, condition: null, body: alt.childForFieldName('body') ?? (inner.length === 1 ? inner[0] : alt) });
    } else if (IF_TYPES.includes(alt.type)) {
      result.push(...branchesOf(alt));
    } else {
      result.push({ isElse: true, condition: null, body: alt });
    }
  };
  node.childrenForFieldName('alternative').forEach((c) => c && addAlternative(c));
  return result;
}

function isNestedElseIf(node: Node): boolean {
  const parent = node.parent;
  if (!parent) return false;
  if (/^(?:else_clause|else)$/.test(parent.type)) return named(parent).filter((c) => !isComment(c)).length === 1;
  return (
    IF_TYPES.includes(parent.type) &&
    parent.childrenForFieldName('alternative').some((alt) => alt?.id === node.id)
  );
}

function checkCommon(node: Node, grammar: string, hits: Hit[]): void {
  if (BINARY_TYPES.includes(node.type)) {
    const op = operatorOf(node);
    // `x != x`, `x == x` and `x - x` on a float are how NaN and infinity are detected.
    if (!/^(?:===|<|>|<=|>=|&&|\|\||and|or|\/|%|\^)$/.test(op) && !(op === '==' && grammar === 'java')) return;
    const operands = named(node).filter((c) => !isComment(c));
    if (operands.length !== 2) return;
    const [left, right] = operands.map((o) => unparen(o)!);
    if (/^(?:&&|\|\||and|or)$/.test(op)) {
      const negated = [left, right].map((o) => /^(?:!\s*|not\s+)\(?(\$?[\w.]+)\)?$/.exec(o.text)?.[1]);
      const isOpposite = (negated[0] && negated[0] === right.text) || (negated[1] && negated[1] === left.text);
      if (isOpposite) {
        const always = /^(?:&&|and)$/.test(op) ? 'luôn sai' : 'luôn đúng';
        hits.push({
          ruleId: 'lang-redundant-logic',
          line: lineOf(node),
          severity: 'high',
          title: `Điều kiện ${always}`,
          message: `\`${flat(node)}\` kiểm tra một giá trị cùng với phủ định của chính nó nên ${always}. Khả năng cao một vế phải là biến khác.`,
          text: flat(node),
        });
        return;
      }
    }
    if (flat(left) !== flat(right) || !isRepeatable(left)) return;
    if (/^(?:[-+]?[\d.]\w*|true|false|null|nil|none)$/i.test(flat(left)) || /literal|^string$/.test(left.type)) return;
    if (!sameText(left, right)) return;
    if (op === '==' && /\b(?:NaN|float|double|Float|Double)\b/.test(node.tree.rootNode.text)) return;
    hits.push({
      ruleId: 'lang-redundant-logic',
      line: lineOf(node),
      severity: 'high',
      title: 'Hai vế của phép tính giống hệt nhau',
      message: `\`${flat(node).slice(0, 120)}\` có hai vế giống nhau nên kết quả luôn cố định. Khả năng cao một vế bị gõ nhầm tên biến.`,
      text: flat(node),
    });
    return;
  }

  if (IF_TYPES.includes(node.type)) {
    if (isNestedElseIf(node)) return;
    const branches = branchesOf(node);
    const seen = new Map<string, Node>();
    for (const { condition } of branches) {
      if (!condition || /#\s*(?:if|else|endif)/.test(node.text)) continue;
      const key = flat(unparen(condition));
      const earlier = seen.get(key);
      if (!earlier) {
        seen.set(key, condition);
      } else if (isRepeatable(condition)) {
        hits.push({
          ruleId: 'lang-redundant-logic',
          line: lineOf(condition),
          severity: 'high',
          title: 'Điều kiện `else if` lặp lại, nhánh này không bao giờ chạy',
          message: `Điều kiện \`${key.slice(0, 120)}\` đã được kiểm tra ở dòng ${lineOf(earlier)}, nên khi tới đây nó luôn sai. Khả năng cao điều kiện này phải so với giá trị khác.`,
          text: `dup-cond ${key}`,
        });
      }
    }
    if (branches.length === 2 && branches[1].isElse && branches[0].body && branches[1].body) {
      pushSameBranches(node, branches[0].body, branches[1].body, hits);
    }
    return;
  }

  if (TERNARY_TYPES.includes(node.type)) {
    const parts = named(node).filter((c) => !isComment(c));
    if (parts.length !== 3) return;
    // Python writes `a if cond else b`; everything else writes `cond ? a : b`.
    const [a, b] = grammar === 'python' ? [parts[0], parts[2]] : [parts[1], parts[2]];
    pushSameBranches(node, a, b, hits);
    return;
  }

  if (ASSIGN_TYPES.includes(node.type)) {
    const left = node.childForFieldName('left');
    const right = node.childForFieldName('right');
    // Ruby code writes `x = x` to silence the unused-variable warning.
    if (!left || !right || flat(left) !== flat(right) || grammar === 'ruby') return;
    const op = node.childForFieldName('operator')?.text;
    if (op && op !== '=') return;
    // `new Dto { Name = Name }` copies a property; `else: x = x` spells out that nothing changes.
    if (node.parent?.type === 'initializer_expression' || enclosing(node, /^(?:else_clause|else)$/, FUNCTION_RE)) return;
    // Assigning a property to itself can run a setter; a plain name (or a Java field) cannot.
    if (!/^\$?\w+$/.test(flat(left)) && !(grammar === 'java' && /^this\.\w+$/.test(flat(left)))) return;
    if (!enclosing(node, FUNCTION_RE, /^$/) || (grammar === 'python' && enclosing(node, /^class_definition$/, /^function_definition$/))) return;
    hits.push({
      ruleId: 'lang-redundant-logic',
      line: lineOf(node),
      severity: 'high',
      title: 'Gán biến cho chính nó',
      message: `\`${flat(node)}\` không làm thay đổi gì. Nếu định gán tham số vào thuộc tính cùng tên thì đang thiếu \`this.\`/\`self.\` ở vế trái.`,
      text: flat(node),
    });
  }
}

function pushSameBranches(node: Node, a: Node, b: Node, hits: Hit[]): void {
  const body = (n: Node): string => flat(n).replace(/^(?:else|then)\s+/, '').replace(/^\{\s*|\s*\}$/g, '').trim();
  const text = body(a);
  if (!text || text !== body(b) || !sameText(a, b) || /^(?:pass|\.\.\.|;)$/.test(text) || /#\s*(?:if|else|endif)|\?>/.test(node.text)) return;
  // A comment on either branch means somebody kept them apart on purpose.
  if (node.descendantsOfType(['comment', 'line_comment', 'block_comment']).length > 0) return;
  hits.push({
    ruleId: 'lang-redundant-logic',
    line: lineOf(node),
    severity: 'medium',
    title: 'Hai nhánh của điều kiện làm giống hệt nhau',
    message: `Đúng hay sai thì đoạn này đều chạy \`${text.slice(0, 120)}\`, nên điều kiện không có tác dụng. Hãy kiểm tra xem một nhánh có bị chép nhầm không.`,
    text: `same-branch ${flat(node)}`,
  });
}

function checkUnreachable(block: Node, grammar: string, hits: Hit[]): void {
  const statements = named(block).filter((c) => !isComment(c));
  for (let i = 0; i < statements.length - 1; i++) {
    const cur = statements[i];
    if (!/^(?:return|raise|break|continue|throw)_statement$/.test(cur.type)) continue;
    const next = statements[i + 1];
    // Labels are jump targets, declarations are hoisted, and `return; yield` makes an empty generator.
    if (/label|function_definition|class_declaration|named_label|_tag$|^text/.test(next.type)) return;
    if (/\byield\b/.test(next.text) || next.type === 'pass_statement' || /^(?:panic|raise|throw|assert)\b/.test(next.text)) return;
    hits.push({
      ruleId: 'lang-redundant-logic',
      line: lineOf(next),
      severity: 'medium',
      title: 'Đoạn mã không bao giờ chạy tới',
      message: `Dòng ${lineOf(cur)} đã \`${flat(cur).slice(0, 60)}\`, nên \`${flat(next).slice(0, 80)}\` và phần sau trong khối này không bao giờ được thực thi.`,
      text: `unreachable ${flat(next)}`,
    });
    return;
  }
}

function checkFinallyReturn(node: Node, hits: Hit[]): void {
  if (!enclosing(node, /^finally_clause$/, FUNCTION_RE)) return;
  // `return  # resume the KeyboardInterrupt`: written down, so intended.
  const after = node.nextSibling;
  if (after && isComment(after) && after.startPosition.row === node.endPosition.row) return;
  hits.push({
    ruleId: 'lang-swallowed-error',
    line: lineOf(node),
    severity: 'high',
    title: '`return` trong `finally` làm mất exception',
    message: 'Khi `try`/`catch` đang ném lỗi, `return` trong `finally` sẽ hủy lỗi đó và hàm kết thúc như bình thường. Hãy đưa `return` ra ngoài `finally`.',
    text: `finally ${flat(node)}`,
  });
}

// ── SQL built from strings ──────────────────────────────────────────────────

type Piece = { literal: string } | { value: Node };

const LITERAL_TYPES =
  /^(?:string|string_literal|interpreted_string_literal|raw_string_literal|verbatim_string_literal|encapsed_string|interpolated_string_expression)$/;

const unquote = (text: string): string => text.replace(/^[a-zA-Z@$]*("""|'''|["'`])/, '').replace(/("""|'''|["'`])$/, '');

function sqlPieces(node: Node): Piece[] {
  const inner = unparen(node) ?? node;
  if (/^(?:binary_expression|binary_operator|binary)$/.test(inner.type)) {
    const op = operatorOf(inner);
    const [left, right] = named(inner).filter((c) => !isComment(c));
    if ((op === '+' || op === '.') && left && right) return [...sqlPieces(left), ...sqlPieces(right)];
    if (op === '%' && left && right && LITERAL_TYPES.test(left.type)) {
      const args = right.type === 'tuple' ? named(right) : [right];
      return formatPieces(unquote(left.text), args);
    }
    return [{ value: inner }];
  }
  if (LITERAL_TYPES.test(inner.type)) {
    const holes = named(inner).filter((c) => /^(?:interpolation|variable_name|member_access_expression|subscript_expression)$/.test(c.type));
    if (holes.length === 0) return [{ literal: unquote(inner.text) }];
    const pieces: Piece[] = [];
    let at = inner.startIndex;
    for (const hole of holes) {
      pieces.push({ literal: inner.text.slice(at - inner.startIndex, hole.startIndex - inner.startIndex) });
      pieces.push({ value: hole });
      at = hole.endIndex;
    }
    pieces.push({ literal: inner.text.slice(at - inner.startIndex) });
    const first = pieces[0] as { literal: string };
    first.literal = first.literal.replace(/^[a-zA-Z@$]*("""|'''|["'`])/, '');
    return pieces;
  }
  if (/^call(?:_expression)?$/.test(inner.type) && /(?:^|\.)Sprintf$/.test(inner.childForFieldName('function')?.text ?? '')) {
    const [format, ...args] = named(inner.childForFieldName('arguments') ?? inner);
    if (format && LITERAL_TYPES.test(format.type)) return formatPieces(unquote(format.text), args);
  }
  return [{ value: inner }];
}

function formatPieces(format: string, args: Node[]): Piece[] {
  const pieces: Piece[] = [];
  let next = 0;
  for (const part of format.split(/(%[-+ #0-9.]*[a-zA-Z])/)) {
    if (!/^%[-+ #0-9.]*[a-zA-Z]$/.test(part)) pieces.push({ literal: part });
    else {
      const arg = args[next++];
      // Numeric verbs cannot carry SQL text.
      if (arg && !/[dfxXeEgGtbcoU]$/.test(part)) pieces.push({ value: arg });
      else pieces.push({ literal: '0' });
    }
  }
  return pieces;
}

const SQL_START_RE = /^\s*(?:select\b[\s\S]*\bfrom\b|insert\s+into\b|update\s+\S+\s+set\b|delete\s+from\b)/i;
/** The hole sits where a value belongs, so a bind parameter would fit. */
const VALUE_POSITION_RE = /(?:[^?\s]\s*(?:=|<>|!=|<|>)|\blike|\bvalues\s*\([^)]*,?|\bbetween)\s*['"]?%?$/i;

const SINKS: Record<string, RegExp> = {
  java: /^(?:createQuery|createNativeQuery|executeQuery|executeUpdate|execute|prepareStatement|queryForObject|queryForList|queryForMap|query|update|batchUpdate|addBatch)$/,
  python: /^(?:execute|executemany|executescript|raw|read_sql|read_sql_query)$/,
  go: /^(?:Query|QueryRow|Exec|QueryContext|QueryRowContext|ExecContext|Prepare|PrepareContext|Raw)$/,
  'c-sharp': /^(?:ExecuteSqlRaw|ExecuteSqlRawAsync|FromSqlRaw|SqlQueryRaw|SqlCommand|NpgsqlCommand|MySqlCommand|SqliteCommand|OracleCommand|Query|QueryAsync|Execute|ExecuteAsync)$/,
  php: /^(?:query|exec|prepare|mysqli_query|mysql_query|pg_query|real_query)$/,
  ruby: /^(?:execute|exec_query|find_by_sql|select_all|select_value|where|exec|query)$/,
};
const CALL_TYPES = [
  'method_invocation',
  'object_creation_expression',
  'call',
  'call_expression',
  'invocation_expression',
  'function_call_expression',
  'member_call_expression',
];

interface FileFacts {
  /** Declarations per variable name, with the span in which each one is visible. */
  types: Map<string, Array<{ type: string; from: number; to: number }>>;
  /** Names only ever given a literal value. */
  constants: Set<string>;
  /** Everything each name is given in this file. */
  given: Map<string, string[]>;
}

/** The type from the innermost declaration visible at `at`. */
function typeOf(name: string, at: Node, facts: FileFacts): string | undefined {
  return facts.types
    .get(name.replace(/^this\./, ''))
    ?.filter((d) => d.from <= at.startIndex && at.endIndex <= d.to)
    .sort((a, b) => a.to - a.from - (b.to - b.from))[0]?.type;
}

function isFixedText(node: Node, facts: FileFacts): boolean {
  const text = flat(node).replace(/^[$#]?\{|\}$/g, '').replace(/^\$/, '');
  if (/^(?:\w+\.)*[A-Z][A-Z0-9_]*$/.test(text)) return true;
  if (/^[-+]?\d+$/.test(text) || facts.constants.has(text)) return true;
  const type = typeOf(text, node, facts);
  if (type && /^(?:int|long|short|byte|boolean|bool|Integer|Long|Short|Boolean|BigInteger|u?int(?:8|16|32|64)?|UUID|Guid|LocalDate(?:Time)?)$/.test(type)) return true;
  if (SAFE_SQL_TEXT_RE.test(text)) return true;
  const given = facts.given.get(text);
  return !!given && given.length > 0 && given.every((value) => SAFE_SQL_TEXT_RE.test(value));
}

/** Escaped, numeric, taken from the clock, or placeholders generated from a count (`",".join("?" * n)`). */
const SAFE_SQL_TEXT_RE =
  /["']\s*[?%][sd]?\s*["']|placeholder|\w*(?:quote|escape|esc_|sanitize|intval|absint|Number|parseInt|Identifier|date|time|now|count|len)\w*\s*\(|^\(int\)|^int\(/i;

/** Text that plainly arrives from a client. */
const CLIENT_INPUT_RE = /\$_(?:GET|POST|REQUEST|COOKIE)\b|\b(?:request|req)\.(?:args|form|query|params|body|GET|POST|getParameter|Query|Form)\b|\bparams\[/;

function checkSqlCall(node: Node, grammar: string, facts: FileFacts, hits: Hit[]): void {
  const callee =
    node.childForFieldName('name') ??
    node.childForFieldName('method') ??
    node.childForFieldName('type') ??
    node.childForFieldName('function');
  const name = callee?.text.split(/[.>:]/).at(-1)?.replace(/<.*$/, '') ?? '';
  if (!SINKS[grammar]?.test(name)) return;
  const args = node.childForFieldName('arguments') ?? named(node).find((c) => /argument/.test(c.type));
  if (!args) return;
  for (const raw of named(args).slice(0, 2)) {
    const arg = raw.type === 'argument' ? (named(raw).at(-1) ?? raw) : raw;
    const pieces = sqlPieces(arg);
    if (pieces.length < 2) continue;
    const skeleton = pieces.map((p) => ('literal' in p ? p.literal : ' ? ')).join('');
    if (!SQL_START_RE.test(skeleton)) continue;
    let before = '';
    let hole: Node | undefined;
    for (const [i, piece] of pieces.entries()) {
      if ('literal' in piece) {
        before += piece.literal;
        continue;
      }
      const after = pieces[i + 1];
      // `= {table}.id` names a column and `= {" OR ".join(...)}` builds a condition; neither is a value.
      const isValue =
        VALUE_POSITION_RE.test(before) &&
        !(after && 'literal' in after && /^\.\w/.test(after.literal)) &&
        !/\b(?:implode|join)\s*\(/.test(piece.value.text);
      before += '?';
      if (isFixedText(piece.value, facts)) continue;
      if (isValue || CLIENT_INPUT_RE.test(piece.value.text)) {
        hole = piece.value;
        break;
      }
    }
    if (!hole) continue;
    const shown = flat(hole).replace(/^[$#]?\{|\}$/g, '').slice(0, 80);
    hits.push({
      ruleId: 'lang-sql-concat',
      line: lineOf(hole),
      severity: 'high',
      title: 'Giá trị được nối thẳng vào câu SQL',
      message: `\`${shown}\` được nối vào câu SQL thay vì đi qua tham số. Dữ liệu có dấu nháy sẽ làm hỏng câu lệnh, và nếu nó đến từ người dùng thì đây là SQL injection. Hãy dùng tham số (\`?\`, \`:name\`, \`%s\` của driver).`,
      text: `sql ${flat(arg)}`,
    });
    return;
  }
}

// ── Java ────────────────────────────────────────────────────────────────────

function collectFacts(root: Node, grammar: string): FileFacts {
  const types: FileFacts['types'] = new Map();
  const constants = new Set<string>();
  const variable = new Set<string>();
  const given = new Map<string, string[]>();
  if (!SINKS[grammar]) return { types, constants, given };
  const addType = (name: string | undefined, type: string | undefined, at: Node): void => {
    if (!name || !type) return;
    // A parameter is visible in its function, everything else in the block that holds it.
    const scope = /parameter/.test(at.type) ? at.parent?.parent : at.parent;
    types.set(name, [...(types.get(name) ?? []), { type, from: scope?.startIndex ?? 0, to: scope?.endIndex ?? Infinity }]);
  };
  for (const node of root.descendantsOfType(['local_variable_declaration', 'field_declaration', 'formal_parameter', 'parameter', 'parameter_declaration', 'variable_declaration'])) {
    if (!node) continue;
    const type = node.childForFieldName('type')?.text;
    const single = node.childForFieldName('name');
    if (single) {
      addType(single.text, type, node);
      variable.add(single.text);
    }
    for (const declarator of named(node).filter((c) => c.type === 'variable_declarator')) {
      addType((declarator.childForFieldName('name') ?? named(declarator)[0])?.text, type, node);
    }
  }
  for (const node of root.descendantsOfType(['variable_declarator', 'assignment', 'assignment_expression', 'short_var_declaration', 'const_spec', 'augmented_assignment', 'augmented_assignment_expression', 'for_statement', 'for_in_clause'])) {
    if (!node) continue;
    const name = flat(node.childForFieldName('name') ?? node.childForFieldName('left') ?? named(node)[0]).replace(/^\$/, '');
    const value = unparen(node.childForFieldName('value') ?? node.childForFieldName('right') ?? named(node).at(-1) ?? null);
    const single = value?.type === 'expression_list' && named(value).length === 1 ? named(value)[0] : value;
    if (single && !/^for_/.test(node.type)) given.set(name, [...(given.get(name) ?? []), flat(single)]);
    const isLiteral =
      !!single &&
      !/^augmented|^for_/.test(node.type) &&
      (/^(?:decimal_integer_literal|integer|int_literal)$/.test(single.type) ||
        sqlPieces(single).every((p) => 'literal' in p || /^(?:\w+\.)*[A-Z][A-Z0-9_]*$/.test(flat(p.value))));
    if (isLiteral) constants.add(name);
    else if (single) variable.add(name);
  }
  // A name that is a parameter or receives anything else somewhere is not a constant.
  for (const name of variable) constants.delete(name);
  return { types, constants, given };
}

const SPRING_PROXY_RE = /^@(?:[\w.]+\.)?(Transactional|Async|Cacheable|CacheEvict|CachePut|Retryable)\b/;
const IGNORED_RESULT_RE = /^(?:trim|strip|toUpperCase|toLowerCase|substring|concat|replace|replaceAll|replaceFirst)$/;

function checkJava(node: Node, facts: FileFacts, hits: Hit[]): void {
  switch (node.type) {
    case 'binary_expression': {
      const op = operatorOf(node);
      if (op !== '==' && op !== '!=') return;
      const sides = named(node).filter((c) => !isComment(c)).map((c) => unparen(c)!);
      const literal = sides.find((s) => s.type === 'string_literal');
      const other = sides.find((s) => s !== literal);
      if (!literal || !other || /^(?:string_literal|null_literal)$/.test(other.type)) return;
      hits.push({
        ruleId: 'java-string-equality',
        line: lineOf(node),
        severity: 'high',
        title: `So sánh chuỗi bằng \`${op}\``,
        message: `Trong Java \`${op}\` so sánh hai đối tượng chứ không so nội dung, nên \`${flat(node).slice(0, 120)}\` có thể sai dù chữ giống nhau. Hãy dùng \`${op === '!=' ? '!' : ''}${literal.text.slice(0, 40)}.equals(${flat(other).slice(0, 60)})\`.`,
        text: flat(node),
      });
      return;
    }
    case 'method_invocation': {
      const name = node.childForFieldName('name')?.text ?? '';
      const args = named(node.childForFieldName('arguments') ?? node);
      if (name === 'equals' && args.length === 1 && /^(?:BigDecimal\.)(?:ZERO|ONE|TEN)$/.test(flat(args[0]))) {
        hits.push({
          ruleId: 'java-bigdecimal',
          line: lineOf(node),
          severity: 'medium',
          // Often only a shortcut that is skipped, with the same result computed the long way.
          advisory: true,
          title: '`BigDecimal.equals` so cả số chữ số thập phân',
          message: `\`0.00\` và \`0\` bị coi là khác nhau khi dùng \`equals\`, nên \`${flat(node).slice(0, 120)}\` trả \`false\` với giá trị \`0.00\`. Nếu kết quả này quyết định nhánh xử lý thì đây là lỗi; hãy dùng \`compareTo(...) == 0\`.`,
          text: flat(node),
        });
      }
      const receiver = flat(node.childForFieldName('object'));
      if (
        node.parent?.type === 'expression_statement' &&
        IGNORED_RESULT_RE.test(name) &&
        typeOf(receiver, node, facts) === 'String'
      ) {
        hits.push({
          ruleId: 'java-ignored-result',
          line: lineOf(node),
          severity: 'high',
          title: `Bỏ quên kết quả của \`${name}()\``,
          message: `\`String\` không thay đổi được: \`${flat(node).slice(0, 120)}\` trả về chuỗi mới, còn \`${receiver}\` vẫn giữ nguyên. Hãy gán lại \`${receiver} = ${flat(node).slice(0, 80)}\`.`,
          text: flat(node),
        });
      }
      return;
    }
    case 'object_creation_expression': {
      if (flat(node.childForFieldName('type')) !== 'BigDecimal') return;
      const args = named(node.childForFieldName('arguments') ?? node);
      if (args.length === 0 || args[0].type !== 'decimal_floating_point_literal') return;
      // 0.5 or 1.0 are exact in binary, 0.1 is not.
      const value = Number(args[0].text.replace(/[_fFdD]/g, ''));
      if (!Number.isFinite(value) || Number.isInteger(value * 1024)) return;
      hits.push({
        ruleId: 'java-bigdecimal',
        line: lineOf(node),
        severity: 'high',
        title: '`new BigDecimal(double)` cho giá trị bị lệch',
        message: `\`${flat(node)}\` nhận số nhị phân gần đúng, không phải \`${args[0].text}\` chính xác. Hãy dùng \`new BigDecimal("${args[0].text}")\`.`,
        text: flat(node),
      });
      return;
    }
    case 'method_declaration': {
      const modifiers = named(node).find((c) => c.type === 'modifiers');
      if (!modifiers || !/(?:^|\s)private(?:\s|$)/.test(modifiers.text)) return;
      const annotation = named(modifiers).find((c) => SPRING_PROXY_RE.test(c.text));
      if (!annotation) return;
      const shown = `@${SPRING_PROXY_RE.exec(annotation.text)![1]}`;
      hits.push({
        ruleId: 'spring-proxy-private',
        line: lineOf(annotation),
        severity: 'medium',
        title: `\`${shown}\` trên method \`private\` không có tác dụng`,
        message: `Spring xử lý \`${shown}\` qua proxy, mà proxy không chặn được method \`private\`. \`${node.childForFieldName('name')?.text}()\` sẽ chạy như method thường.`,
        text: `tx ${node.childForFieldName('name')?.text}`,
      });
      return;
    }
    case 'catch_clause': {
      const body = node.childForFieldName('body');
      const caught = flat(named(node).find((c) => c.type === 'catch_formal_parameter'));
      if (!body || named(body).length > 0 || /\b(?:ignore[ds]?|expected|InterruptedException)\b/i.test(caught)) return;
      hits.push(emptyHandler(node, 'catch'));
    }
  }
}

function emptyHandler(node: Node, word: string): Hit {
  return {
    ruleId: 'lang-swallowed-error',
    line: lineOf(node),
    severity: 'low',
    advisory: true,
    title: `Khối \`${word}\` rỗng, lỗi bị bỏ qua không để lại dấu vết`,
    message: 'Nếu bỏ qua lỗi là chủ ý thì nên ghi một dòng chú thích lý do; nếu không, hãy ghi log hoặc ném tiếp.',
    text: `empty ${flat(node)}`,
  };
}

// ── Python ──────────────────────────────────────────────────────────────────

function checkPython(node: Node, hits: Hit[]): void {
  switch (node.type) {
    case 'comparison_operator': {
      const op = node.children.filter((c): c is Node => c !== null && !c.isNamed).map((c) => c.text).join(' ');
      const operands = named(node).filter((c) => !isComment(c));
      if (!/^is(?: not)?$/.test(op) || operands.length !== 2) return;
      const literal = operands.find((o) => /^(?:string|integer|float)$/.test(o.type));
      if (!literal) return;
      hits.push({
        ruleId: 'python-identity-comparison',
        line: lineOf(node),
        severity: 'high',
        title: `So sánh giá trị bằng \`${op}\``,
        message: `\`${op}\` kiểm tra có phải cùng một đối tượng hay không, nên \`${flat(node).slice(0, 120)}\` cho kết quả tùy phiên bản Python. Hãy dùng \`${op === 'is' ? '==' : '!='}\`.`,
        text: flat(node),
      });
      return;
    }
    case 'assert_statement': {
      const [subject, ...rest] = named(node).filter((c) => !isComment(c));
      if (rest.length > 0 || subject?.type !== 'tuple' || named(subject).length < 2) return;
      hits.push({
        ruleId: 'python-assert-tuple',
        line: lineOf(node),
        severity: 'high',
        title: '`assert (điều kiện, "thông báo")` luôn đúng',
        message: 'Dấu ngoặc biến cả cụm thành một tuple khác rỗng nên `assert` không bao giờ báo lỗi. Hãy bỏ ngoặc: `assert điều kiện, "thông báo"`.',
        text: flat(node),
      });
      return;
    }
    case 'except_clause': {
      const body = named(node).find((c) => c.type === 'block');
      const caught = named(node).filter((c) => c.type !== 'block' && !isComment(c));
      if (!body || flat(body) !== 'pass' || (caught.length > 0 && flat(caught[0]) !== 'Exception' && flat(caught[0]) !== 'BaseException')) return;
      if (/#/.test(node.text)) return;
      hits.push(emptyHandler(node, 'except'));
      return;
    }
    case 'function_definition': {
      const body = flatLines(node.childForFieldName('body'));
      for (const param of named(node.childForFieldName('parameters') ?? node)) {
        if (!/^(?:default_parameter|typed_default_parameter)$/.test(param.type)) continue;
        const value = param.childForFieldName('value');
        const name = param.childForFieldName('name')?.text ?? '';
        if (!value || !/^(?:list|dictionary|set)$/.test(value.type) || /cache|memo|^_/i.test(name)) continue;
        // Only a default that the function itself changes leaks from one call into the next.
        if (new RegExp(`(?:^|\\n)\\s*${name}\\s*=(?!=)`).test(body)) continue;
        const change = new RegExp(
          `(?<![\\w.])${name}(?:\\.(?:append|extend|insert|add|update|setdefault|pop|clear|remove)\\(|\\[[^\\]\\n]*\\]\\s*=(?!=)|\\s*\\+=)`,
        ).exec(body);
        if (!change) continue;
        hits.push({
          ruleId: 'python-shared-default',
          line: lineOf(param),
          severity: 'high',
          title: `Giá trị mặc định \`${flat(param)}\` bị dùng chung giữa các lần gọi`,
          message: `Python chỉ tạo giá trị mặc định một lần. Hàm này sửa nó (\`${change[0].trim()}…\`), nên dữ liệu của lần gọi trước còn sót sang lần sau. Hãy để mặc định là \`None\` rồi tạo mới trong hàm.`,
          text: `default ${flat(param)}`,
        });
      }
    }
  }
}

const flatLines = (node: Node | null): string => node?.text ?? '';

function checkCSharp(node: Node, hits: Hit[]): void {
  if (node.type !== 'throw_statement') return;
  const thrown = named(node)[0];
  const handler = enclosing(node, /^catch_clause$/, FUNCTION_RE);
  const caught = handler && named(handler).find((c) => c.type === 'catch_declaration')?.childForFieldName('name')?.text;
  if (!thrown || thrown.type !== 'identifier' || thrown.text !== caught) return;
  if (new RegExp(`\\b${caught}\\s*=(?!=)`).test(handler!.text)) return;
  hits.push({
    ruleId: 'lang-swallowed-error',
    line: lineOf(node),
    severity: 'medium',
    title: `\`throw ${caught};\` làm mất stack trace gốc`,
    message: `Ném lại bằng \`throw ${caught};\` ghi đè nơi phát sinh lỗi thành dòng này. Hãy viết \`throw;\` để giữ nguyên.`,
    text: `rethrow ${flat(handler).slice(0, 200)}`,
  });
}

// ── Entry points ────────────────────────────────────────────────────────────

const LANGUAGE_NODES: Record<string, string[]> = {
  java: ['binary_expression', 'method_invocation', 'object_creation_expression', 'method_declaration', 'catch_clause'],
  python: ['comparison_operator', 'assert_statement', 'except_clause', 'function_definition'],
  'c-sharp': ['throw_statement'],
};

const isTouched = (node: Node, lines: Set<number> | undefined): boolean => {
  if (!lines) return true;
  for (let l = node.startPosition.row + 1; l <= node.endPosition.row + 1; l++) if (lines.has(l)) return true;
  return false;
};

/** Checks shared by several languages belong to the rule pack of the language they were found in. */
const PACK_KEY: Record<string, string> = {
  java: 'java', python: 'python', go: 'go', 'c-sharp': 'csharp', php: 'php', ruby: 'ruby', rust: 'rust', cpp: 'cpp',
  typescript: 'ts', tsx: 'ts', javascript: 'ts',
};

/** Runs every check on one file. `onlyLines` limits the work to what the change touched. */
export async function scanSource(
  filePath: string,
  content: string,
  onlyLines?: Set<number>,
): Promise<{ hits: Hit[]; state: LanguageReadState }> {
  const ext = extOf(filePath);
  if (ext === 'sql') return { hits: scanSql(content), state: 'read' };
  if (ext === 'xml') return { hits: scanMapperXml(content), state: 'read' };
  const grammar = GRAMMAR_BY_EXT[ext];
  if (!grammar) return { hits: [], state: 'failed' };

  const language = await loadLanguage(grammar);
  const parser: TreeParser = new TreeSitter.Parser();
  parser.setLanguage(language);
  const tree = parser.parse(content);
  if (!tree) {
    parser.delete();
    return { hits: [], state: 'failed' };
  }
  try {
    const root = tree.rootNode;
    const hits: Hit[] = [];
    const known = new Set(LANGUAGE_NODES[grammar] ?? []);
    const wanted = [
      ...new Set([
        ...BINARY_TYPES, ...IF_TYPES, ...TERNARY_TYPES, ...ASSIGN_TYPES, ...known,
        ...(SINKS[grammar] ? CALL_TYPES : []),
        'return_statement',
        ...(/^(?:python|php|go)$/.test(grammar) ? ['block', 'statement_list', 'compound_statement'] : []),
      ]),
    ];
    let facts: FileFacts | undefined;
    for (const node of root.descendantsOfType(wanted)) {
      // A node the grammar could not fully read proves nothing.
      if (!node || !node.isNamed || !isTouched(node, onlyLines) || node.hasError) continue;
      if (BINARY_TYPES.includes(node.type) || IF_TYPES.includes(node.type) || TERNARY_TYPES.includes(node.type) || ASSIGN_TYPES.includes(node.type)) {
        checkCommon(node, grammar, hits);
      }
      if (/^(?:block|statement_list|compound_statement)$/.test(node.type)) checkUnreachable(node, grammar, hits);
      if (node.type === 'return_statement') checkFinallyReturn(node, hits);
      if (SINKS[grammar] && CALL_TYPES.includes(node.type)) {
        checkSqlCall(node, grammar, (facts ??= collectFacts(root, grammar)), hits);
      }
      if (!known.has(node.type)) continue;
      if (grammar === 'java') checkJava(node, (facts ??= collectFacts(root, grammar)), hits);
      else if (grammar === 'python') checkPython(node, hits);
      else if (grammar === 'c-sharp') checkCSharp(node, hits);
    }
    for (const hit of hits) hit.ruleId = hit.ruleId.replace(/^lang-/, `${PACK_KEY[grammar]}-`);
    return { hits, state: root.hasError ? 'partial' : 'read' };
  } finally {
    tree.delete();
    parser.delete();
  }
}

export interface LanguageRulesResult {
  findings: Finding[];
  /** How far each file could be read; a file missing here was not looked at. */
  states: Map<string, LanguageReadState>;
}

export async function runLanguageRules(
  files: ParsedFileDiff[],
  rules: ReviewRule[],
  runId: string,
  unitByFile: Map<string, string>,
  base?: RepoReader,
  head?: RepoReader,
): Promise<LanguageRulesResult> {
  const findings: Finding[] = [];
  const states = new Map<string, LanguageReadState>();
  const active = new Map(rules.filter((r) => r.enabled).map((r) => [r.id, r]));
  const checkColumns = head && createColumnChecker(head, new Set(files.map((f) => f.path)));

  for (const file of files) {
    const filePath = file.path.replace(/\\/g, '/').replace(/^\.\//, '');
    if (file.status === 'deleted' || file.isBinary || file.isNoise || !file.newContent) continue;
    const isMapper = /\.xml$/i.test(filePath) && /<mapper\s+namespace/.test(file.newContent);
    if (!grammarFor(filePath) && !/\.sql$/i.test(filePath) && !isMapper) continue;

    const added = new Set(
      file.hunks.flatMap((h) => h.lines.filter((l) => l.type === 'add' && l.newLineNumber !== null).map((l) => l.newLineNumber!)),
    );
    let scan: Awaited<ReturnType<typeof scanSource>>;
    try {
      scan = await scanSource(filePath, file.newContent, added);
    } catch {
      states.set(filePath, 'failed');
      continue;
    }
    states.set(filePath, scan.state);
    if (checkColumns && active.has('sql-unknown-column') && /\.sql$/i.test(filePath)) scan.hits.push(...checkColumns(file.newContent));
    // Tests compare a value with itself or swallow errors on purpose.
    if (TEST_PATH_RE.test(filePath)) continue;
    const lines = file.newContent.split('\n');
    // Generated or minified code is not written by hand.
    let hits = scan.hits.filter((h) => added.has(h.line) && (lines[h.line - 1]?.length ?? 0) < 500);
    if (hits.length === 0) continue;

    // Moved or re-indented code shows up as added; the same problem before the change is not new.
    const before = file.status === 'added' ? undefined : base?.read(file.oldPath ?? filePath);
    if (before !== undefined) {
      const old = new Map<string, number>();
      const previous = await scanSource(filePath, before).catch(() => undefined);
      for (const h of previous?.hits ?? []) old.set(`${h.ruleId}|${h.text}`, (old.get(`${h.ruleId}|${h.text}`) ?? 0) + 1);
      const untouched = scan.hits.filter((h) => !added.has(h.line));
      for (const h of untouched) old.set(`${h.ruleId}|${h.text}`, (old.get(`${h.ruleId}|${h.text}`) ?? 0) - 1);
      hits = hits.filter((h) => {
        const key = `${h.ruleId}|${h.text}`;
        const left = old.get(key) ?? 0;
        if (left <= 0) return true;
        old.set(key, left - 1);
        return false;
      });
    }

    const seen = new Set<string>();
    for (const hit of hits) {
      const rule = active.get(hit.ruleId);
      if (!rule || !matchesRuleGlobs(filePath, rule.globs ?? [], rule.excludeGlobs)) continue;
      const id = `lang-${runId}-${hit.ruleId}-${filePath}-${hit.line}`;
      if (seen.has(id)) continue;
      seen.add(id);
      findings.push({
        id,
        runId,
        unitId: unitByFile.get(file.path) ?? unitByFile.get(filePath) ?? filePath,
        filePath,
        line: hit.line,
        side: 'RIGHT',
        category: rule.category,
        severity: hit.severity,
        source: 'ast-100',
        ruleEngine: 'ast-builtin',
        ruleId: hit.ruleId,
        ruleName: rule.name,
        title: hit.title,
        message: hit.message,
        codeSnippet: lines[hit.line - 1]?.trim(),
        decision: 'pending',
        verified: true,
        confidence: 1,
        ...(hit.advisory ? { advisory: true } : {}),
        ...(rule.mode === 'shadow' ? { shadow: true } : {}),
      });
    }
  }
  return { findings, states };
}
