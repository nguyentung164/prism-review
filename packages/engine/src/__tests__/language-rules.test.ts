import { describe, expect, it } from 'vitest';
import { DEFAULT_REVIEW_RULES } from '@prism/shared';
import { asAddedFile } from '../analyzer/finding-gate.js';
import { runLanguageRules, scanSource } from '../analyzer/language-rules.js';

const found = async (file: string, code: string): Promise<string[]> =>
  (await scanSource(file, code)).hits.map((h) => `${h.advisory ? '~' : ''}${h.ruleId}:${h.line}`);

const java = (body: string): string => `class A {\n${body}\n}\n`;

describe('language rules: planted mistakes are found', () => {
  it.each<[string, string, string, string[]]>([
    ['java string ==', 'A.java', java('boolean f(String s) { return s == "x"; }'), ['java-string-equality:2']],
    ['java BigDecimal double', 'A.java', java('Object f() { return new BigDecimal(0.1); }'), ['java-bigdecimal:2']],
    ['java BigDecimal equals', 'A.java', java('boolean f(BigDecimal v) { return v.equals(BigDecimal.ZERO); }'), ['~java-bigdecimal:2']],
    ['java ignored trim', 'A.java', java('void f(String s) {\n s.trim();\n}'), ['java-ignored-result:3']],
    ['java return in finally', 'A.java', java('int f() { try { g(); } finally {\n return 1;\n } }'), ['java-swallowed-error:3']],
    ['java private transaction', 'A.java', java('@Transactional\nprivate void f() {}'), ['spring-proxy-private:2']],
    ['java self assignment', 'A.java', java('A(String name) {\n name = name;\n}'), ['java-redundant-logic:3']],
    ['java sql value', 'A.java', java('void f(String id) { em.createNativeQuery("SELECT a FROM t WHERE id = \'" + id + "\'"); }'), ['java-sql-concat:2']],
    ['java empty catch', 'A.java', java('void f() { try { g(); } catch (Exception e) { } }'), ['~java-swallowed-error:2']],
    ['python is literal', 'a.py', 'def f(a):\n  return a is "x"\n', ['python-identity-comparison:2']],
    ['python assert tuple', 'a.py', 'def f(a):\n  assert (a, "must be set")\n', ['python-assert-tuple:2']],
    ['python shared default', 'a.py', 'def f(a, out=[]):\n  out.append(a)\n  return out\n', ['python-shared-default:1']],
    ['python f-string sql', 'a.py', `def f(c, n):\n  c.execute(f"SELECT a FROM t WHERE n = '{n}'")\n`, ['python-sql-concat:2']],
    ['python unreachable', 'a.py', 'def f(a):\n  return a\n  a.close()\n', ['python-redundant-logic:3']],
    ['go sprintf sql', 'a.go', 'package a\nfunc f(n string) {\n db.Query(fmt.Sprintf("SELECT a FROM t WHERE n = \'%s\'", n))\n}\n', ['go-sql-concat:3']],
    ['go repeated condition', 'a.go', 'package a\nfunc f(a int) int {\n if a == 1 {\n  return 1\n } else if a == 1 {\n  return 2\n }\n return 3\n}\n', ['go-redundant-logic:5']],
    ['c# lost stack trace', 'A.cs', 'class A { void F() { try { G(); } catch (Exception ex) {\n Log(ex);\n throw ex; } } }', ['csharp-swallowed-error:3']],
    ['php sql value', 'a.php', '<?php\nfunction f($db, $id) {\n $db->query("SELECT a FROM t WHERE id = \'$id\'");\n}\n', ['php-sql-concat:3']],
    ['php contradiction', 'a.php', '<?php\nif ( ! $a && $a ) { f(); }\n', ['php-redundant-logic:2']],
    ['ruby same operands', 'a.rb', 'def f(a, b)\n  g if a.x && a.x\nend\n', ['ruby-redundant-logic:2']],
    ['rust same branches', 'a.rs', 'fn f(a: bool) -> i32 {\n  if a { one() } else { one() }\n}\n', ['rust-redundant-logic:2']],
    ['c++ repeated condition', 'a.cpp', 'int f(int a) {\n if (a > 1) { return 1; }\n else if (a > 1) { return 2; }\n return 3;\n}\n', ['cpp-redundant-logic:3']],
    ['ts same operands', 'a.ts', 'export const f = (a: { x: number }) => a.x === a.x;\n', ['ts-redundant-logic:1']],
    ['sql = null', 'a.sql', 'SELECT a FROM t\nWHERE b = NULL AND c <> NULL', ['sql-null-comparison:2', 'sql-null-comparison:2']],
    ['sql after case', 'a.sql', "SELECT a FROM t WHERE CASE WHEN x = 1 THEN 1 ELSE 2 END = 1\nAND b = NULL", ['sql-null-comparison:2']],
    ['sql unbounded', 'a.sql', 'UPDATE users SET active = 0;\nDELETE FROM logs;', ['~sql-unbounded-write:1', '~sql-unbounded-write:2']],
    ['doma embed', 'a.sql', 'SELECT a FROM t ORDER BY /*# dto.order */', ['~doma-raw-embed:1']],
    ['mybatis embed', 'M.xml', '<mapper namespace="a">\n<select id="b">select ${col} from t where id = #{id}</select>\n</mapper>', ['~mybatis-raw-embed:2']],
  ])('%s', async (_name, file, code, expected) => {
    expect(await found(file, code)).toEqual(expected);
  });
});

describe('language rules: correct code stays quiet', () => {
  it.each<[string, string, string]>([
    ['java null and equals', 'A.java', java('boolean f(String s) { return s == null || "x".equals(s) || s.length() == 1; }')],
    ['java exact double', 'A.java', java('Object f() { return new BigDecimal(0.5); }')],
    ['java trim on another type', 'A.java', java('void f(Buffer s) { s.trim(); }\nvoid g(String s) { s = s.trim(); }')],
    ['java constant sql', 'A.java', java('static final String T = "users";\nvoid f(int id) { em.createQuery("SELECT a FROM " + T + " WHERE id = " + id); }')],
    ['java setter', 'A.java', java('void setName(String name) { this.name = name; }')],
    ['java iterator', 'A.java', java('boolean f(Iterator i) { return i.next() == 1 && i.next() == 1; }')],
    ['nan check', 'a.ts', 'export const isNaN2 = (x: number) => x !== x;\n'],
    ['go init condition', 'a.go', 'package a\nfunc f(n any) {\n if a, ok := n.(A); ok {\n  g(a)\n } else if b, ok := n.(B); ok {\n  g(b)\n }\n}\n'],
    ['go infinity check', 'a.go', 'package a\nfunc f(x float64) bool { return !isNaN(x - x) }\n'],
    ['python none', 'a.py', 'def f(a=None, b=[]):\n  return a is None or a is not True or len(b)\n'],
    ['python generator', 'a.py', 'def f():\n  return\n  yield\n'],
    ['python bound sql', 'a.py', 'def f(c, n):\n  c.execute("SELECT a FROM t WHERE n = %s", [n])\n'],
    ['python placeholders', 'a.py', 'def f(c, ids):\n  marks = ",".join("?" * len(ids))\n  c.execute(f"SELECT a FROM t WHERE id IN ({marks})", ids)\n'],
    ['c# rethrow and initializer', 'A.cs', 'class A { object F() { try { G(); } catch (Exception ex) { Log(ex); throw; } return new B { Name = Name }; } }'],
    ['php table name', 'a.php', '<?php $db->query("SELECT a FROM $db->users WHERE id = 1");'],
    ['ruby unused variable', 'a.rb', 'def f(a)\n  a = a\nend\n'],
    ['rust offset table', 'a.rs', "const A: u8 = b'A' - b'A';\n"],
    ['strings differ by spaces', 'a.rs', 'fn f(a: bool) { if a { p("  ") } else { p("    ") } }\n'],
    ['explained branches', 'a.ts', 'export function f(a: boolean) {\n if (a) { g(); } else {\n  // Legacy clients\n  g();\n }\n}\n'],
    ['sql null assignment', 'a.sql', 'UPDATE t SET a = NULL, b = NULL WHERE id = 1'],
    ['doma sample value', 'a.sql', 'SELECT a FROM t WHERE b = /* dto.b */NULL'],
    ['sql text and comments', 'a.sql', "-- WHERE a = NULL\nSELECT 'b = NULL' FROM t WHERE a IS NULL"],
    ['sql upsert', 'a.sql', 'INSERT INTO t (a) VALUES (1) ON DUPLICATE KEY UPDATE a = NULL'],
    ['xml that is not a mapper', 'pom.xml', '<project><version>${jwt.version}</version></project>'],
    ['unreadable code', 'A.java', java('void f( { if (a == == "x") @@ }')],
  ])('%s', async (_name, file, code) => {
    expect(await found(file, code)).toEqual([]);
  });
});

describe('runLanguageRules', () => {
  const before = 'class A {\n  boolean f(String s) { return s == "x"; }\n}\n';
  const reader = (text: string) => ({
    read: () => text,
    readMany: () => new Map<string, string>(),
    files: () => [],
  });

  it('does not blame a change for a problem that only moved', async () => {
    const file = { ...asAddedFile('src/A.java', `class A {\n  int x;\n\n    boolean f(String s) { return s == "x"; }\n}\n`), status: 'modified' as const };
    const moved = await runLanguageRules([file], DEFAULT_REVIEW_RULES, 'r', new Map(), reader(before));
    expect(moved.findings).toEqual([]);
    const fresh = await runLanguageRules([file], DEFAULT_REVIEW_RULES, 'r', new Map(), reader('class A {}\n'));
    expect(fresh.findings.map((f) => `${f.ruleId}:${f.line}`)).toEqual(['java-string-equality:4']);
  });

  it('honours disabled rules, skips tests and records what was read', async () => {
    const files = [asAddedFile('src/A.java', before), asAddedFile('src/test/java/ATest.java', before), asAddedFile('a.kt', 'fun f() {}')];
    const off = DEFAULT_REVIEW_RULES.map((r) => (r.id === 'java-string-equality' ? { ...r, enabled: false } : r));
    expect((await runLanguageRules(files, off, 'r', new Map())).findings).toEqual([]);
    const on = await runLanguageRules(files, DEFAULT_REVIEW_RULES, 'r', new Map());
    expect(on.findings.map((f) => f.filePath)).toEqual(['src/A.java']);
    expect([...on.states]).toEqual([['src/A.java', 'read'], ['src/test/java/ATest.java', 'read']]);
  });
});
