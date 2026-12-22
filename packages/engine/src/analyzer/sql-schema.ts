import type { RepoReader } from '../git/repo-reader.js';
import type { Hit } from './language-rules.js';
import { tokenize } from './sql-rules.js';

/**
 * Checks `alias.column` in SQL files against the entity class mapped to that table.
 * Anything that cannot be tied to one fully known table is left alone.
 */

export interface TableSchema {
  columns: Set<string>;
  /** Class names that describe the table, shown to the reader as the proof. */
  entities: string[];
}

const NOT_A_NAME =
  /^(?:select|from|where|and|or|not|on|as|join|left|right|inner|outer|full|cross|natural|lateral|using|set|into|values|update|delete|insert|group|order|by|having|limit|offset|fetch|union|all|distinct|exists|in|is|null|like|between|case|when|then|else|end|with|recursive|for|asc|desc|returning|partition|over|window|straight_join|force|use|ignore|index|key|if|table|only|except|intersect|minus|begin|do|go)$/i;
/** Columns the database itself adds to every table. */
const BUILT_IN = new Set(['rowid', 'rownum', 'ctid', 'xmin', 'xmax', 'tableoid', 'oid', 'ora_rowscn', '_rowid', '_rowid_']);
/** How often other SQL must use a table, always in line with its class, before the class counts as complete. */
const MIN_CONFIRMATIONS = 10;
const NAME = /^[A-Za-z_][\w$]*$/;
const REFERENCE = /^([A-Za-z_][\w$]*)\.([A-Za-z_][\w$]*)$/;

const snake = (name: string): string => name.replace(/([a-z\d])([A-Z])/g, '$1_$2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2').toLowerCase();
const stripComments = (text: string): string => text.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, ' ');

function columnsOf(body: string): Set<string> {
  const columns = new Set<string>();
  for (const m of body.matchAll(/@(?:Column|JoinColumn|DiscriminatorColumn|AttributeOverride)\s*\(([^)]*)\)/g)) {
    for (const s of m[1].matchAll(/"([^"]+)"/g)) columns.add(s[1].replace(/[`"\\]/g, '').toLowerCase());
  }
  // A field without an explicit column name gets one from a naming rule we cannot see: accept both forms.
  const field = /((?:@\w+(?:\s*\([^)]*\))?\s*)*)((?:(?:private|protected|public|final|static|transient)\s+)*)([\w.$]+(?:<[^;={}]*>)?(?:\[\])*)\s+(\w+)\s*[;=]/g;
  for (const m of body.matchAll(field)) {
    if (m[3] === 'return' || /@Column\s*\([^)]*\bname\s*=/.test(m[1])) continue;
    columns.add(m[4].toLowerCase());
    columns.add(snake(m[4]));
    // JPA names the column of a relation after the field plus the key it points to.
    if (/^[A-Z]/.test(m[3])) columns.add(`${snake(m[4])}_id`);
  }
  return columns;
}

/** Column names held in constants, or fields spread over an embedded class, cannot be read from this text. */
const isUnreadable = (body: string): boolean =>
  /@Embedded(?:Id)?\b/.test(body) || /@(?:Column|JoinColumn)\s*\((?:[^)]*,)?\s*name\s*=\s*[^"\s]/.test(body);

/** Tables whose entity class can be read in full, inherited fields included. */
export function readEntityTables(sources: Iterable<string>): Map<string, TableSchema> {
  const classes = new Map<string, { parent?: string; body: string; table?: string }[]>();
  for (const source of sources) {
    const text = stripComments(source);
    const decl = /\b(?:class|record)\s+(\w+)(?:\s*<[^{>]*>)?(?:\s+extends\s+([\w.]+))?/.exec(text);
    if (!decl) continue;
    const table = /@Table\s*\([^)]*\bname\s*=\s*"([^"]+)"/.exec(text.slice(0, decl.index))?.[1];
    const entry = { parent: decl[2]?.split('.').pop(), body: text.slice(decl.index), table };
    classes.set(decl[1], [...(classes.get(decl[1]) ?? []), entry]);
  }

  const tables = new Map<string, TableSchema>();
  const unreadable = new Set<string>();
  for (const [name, entries] of classes) {
    for (const entry of entries) {
      if (!entry.table) continue;
      const table = entry.table.replace(/[`"\\]/g, '').split('.').pop()!.toLowerCase();
      const columns = columnsOf(entry.body);
      let complete = !isUnreadable(entry.body);
      const seen = new Set([name]);
      for (let parent = entry.parent; parent && complete; ) {
        const found = classes.get(parent);
        if (!found || seen.has(parent)) {
          complete = false;
          break;
        }
        seen.add(parent);
        for (const f of found) for (const c of columnsOf(f.body)) columns.add(c);
        if (found.some((f) => isUnreadable(f.body))) complete = false;
        parent = found[0].parent;
      }
      // Subclasses may keep their fields in the same table.
      const family = [name];
      for (const member of family) {
        for (const [child, versions] of classes) {
          if (family.includes(child) || !versions.some((v) => v.parent === member)) continue;
          family.push(child);
          for (const v of versions) {
            for (const c of columnsOf(v.body)) columns.add(c);
            if (isUnreadable(v.body)) complete = false;
          }
        }
      }
      if (family.length > 1) columns.add('dtype');
      if (!complete || columns.size < 2) {
        unreadable.add(table);
        continue;
      }
      const known = tables.get(table) ?? { columns: new Set<string>(), entities: [] };
      for (const c of columns) known.columns.add(c);
      known.entities.push(name);
      tables.set(table, known);
    }
  }
  for (const table of unreadable) tables.delete(table);
  return tables;
}

interface Reference {
  alias: string;
  column: string;
  line: number;
  tables: string[];
}

/** Every `alias.column` whose alias can only mean known tables. */
function references(sql: string, tables: Map<string, TableSchema>): Reference[] {
  const { tokens } = tokenize(sql);
  const bound = new Map<string, Set<string>>();
  const opaque = new Set<string>();
  const bind = (alias: string, table: string) => bound.set(alias, (bound.get(alias) ?? new Set()).add(table));

  tokens.forEach((token, i) => {
    const alias = token.text.replace(/^[`"[]|[`"\]]$/g, '').toLowerCase();
    if (!NAME.test(alias) || NOT_A_NAME.test(alias)) return;
    // `WITH name AS (...)` and `name (cols) AS (...)` define a result, not a table.
    const next = tokens[i + 1]?.text.toLowerCase();
    if (next === 'as' && tokens[i + 2]?.text === '(') return void opaque.add(alias);
    let before = tokens[i - 1]?.text.toLowerCase() ?? '';
    const explicit = before === 'as';
    if (explicit) before = tokens[i - 2]?.text.toLowerCase() ?? '';
    const table = before.replace(/[`"[\]]/g, '').split('.').pop() ?? '';
    if (tables.has(table)) bind(alias, table);
    else if (explicit || before === ')' || (/^[`"[\w]/.test(before) && !NOT_A_NAME.test(before))) opaque.add(alias);
    else if (/^(?:from|join|update|into|,)$/.test(before) && tables.has(alias)) bind(alias, alias);
  });

  const out: Reference[] = [];
  tokens.forEach((token, i) => {
    const m = REFERENCE.exec(token.text);
    if (!m || tokens[i + 1]?.text === '(' || tokens[i - 1]?.text === ':') return;
    // After FROM/JOIN the pair is schema.table, not alias.column.
    if (/^(?:from|join|update|into|table)$/i.test(tokens[i - 1]?.text ?? '')) return;
    const alias = m[1].toLowerCase();
    const known = bound.get(alias);
    if (!known || opaque.has(alias)) return;
    out.push({ alias: m[1], column: m[2], line: token.line, tables: [...known] });
  });
  return out;
}

export function findUnknownColumns(sql: string, tables: Map<string, TableSchema>): Array<Reference> {
  return references(sql, tables).filter(
    (r) => !BUILT_IN.has(r.column.toLowerCase()) && r.tables.every((t) => !tables.get(t)!.columns.has(r.column.toLowerCase())),
  );
}

/** Reads the entity classes of the snapshot once, on the first SQL file that needs them. */
export function createColumnChecker(head: RepoReader, changed: ReadonlySet<string>): (sql: string) => Hit[] {
  let tables: Map<string, TableSchema> | undefined;
  let outdated: Set<string> | undefined;
  const confirmed = new Map<string, number>();
  return (sql) => {
    tables ??= readEntityTables(head.readMany(head.files().filter((f) => /\.java$/i.test(f) && !/(?:^|\/)(?:test|docs)\//.test(f))).values());
    if (tables.size === 0) return [];
    const unknown = findUnknownColumns(sql, tables);
    if (unknown.length === 0) return [];

    // An entity can lag behind the database. When SQL already in use contradicts it, it proves nothing.
    if (!outdated) {
      const others = head.readMany(head.files().filter((f) => /\.sql$/i.test(f) && !changed.has(f))).values();
      outdated = new Set();
      for (const text of others) {
        for (const r of findUnknownColumns(text, tables)) for (const t of r.tables) outdated.add(t);
        for (const r of references(text, tables)) for (const t of r.tables) confirmed.set(t, (confirmed.get(t) ?? 0) + 1);
      }
    }
    const schemaChanges = head.readMany([...changed].filter((f) => /\.sql$/i.test(f)));
    return unknown
      .filter((r) => !r.tables.some((t) => outdated!.has(t)))
      .filter((r) => ![...schemaChanges.values()].some((text) => definesColumn(text, r)))
      // A class may leave out columns nobody maps. Only SQL that agrees with it shows that it is complete.
      .map((r) => ({ r, isProven: r.tables.every((t) => (confirmed.get(t) ?? 0) >= MIN_CONFIRMATIONS) }))
      .map(({ r, isProven }) => ({
        ruleId: 'sql-unknown-column',
        line: r.line,
        severity: isProven ? 'high' as const : 'medium' as const,
        ...(isProven ? {} : { advisory: true }),
        title: `Bảng \`${r.tables[0]}\` không có cột \`${r.column}\``,
        message: `\`${r.alias}\` là bảng \`${r.tables[0]}\`, nhưng class \`${tables!.get(r.tables[0])!.entities[0]}\` ánh xạ bảng này không khai báo cột \`${r.column}\`. ${isProven
          ? 'Các câu SQL khác trong repo đều khớp với class đó, nên câu này nhiều khả năng sẽ báo lỗi khi chạy. Nếu cột vừa được thêm vào database thì hãy cập nhật class.'
          : 'Repo có quá ít câu SQL khác dùng bảng này để biết class có khai báo đủ cột hay không, nên hãy kiểm tra lại tên cột trong database.'}`,
        text: `${r.tables[0]}.${r.column.toLowerCase()}`,
      }));
  };
}

/** A schema script in the same change adds the column before the entity knows it. */
function definesColumn(text: string, ref: Reference): boolean {
  const column = ref.column.replace(/\$/g, '\\$');
  return new RegExp(`\\b(?:create|alter)\\s+table\\b[^;]*\\b(?:${ref.tables.join('|')})\\b[^;]*\\b${column}\\b`, 'i').test(text);
}
