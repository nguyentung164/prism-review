import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_REVIEW_RULES, type Finding, type ReviewRun } from '@prism/shared';
import { buildReviewBatches } from '../ai/batch-reviewer.js';
import { runClaudeStructured } from '../ai/claude-cli.js';
import { enclosingLines, scopeOutsideHunk } from '../ai/enclosing-scope.js';
import { buildProofCalls, readProof, type ProofCall } from '../ai/proof.js';
import { asAddedFile } from '../analyzer/finding-gate.js';
import { runAngularAstRules } from '../analyzer/angular-ast-rules.js';
import { runLanguageRules } from '../analyzer/language-rules.js';
import { detectProjects } from '../analyzer/project-profile.js';
import { createColumnChecker, findUnknownColumns, readEntityTables } from '../analyzer/sql-schema.js';
import { groupIntoAngularUnits } from '../analyzer/triplet-grouper.js';
import { parseUnifiedDiff } from '../git/diff-parser.js';
import { getChangeDescription } from '../git/github.js';
import type { RepoReader } from '../git/repo-reader.js';
import { ReviewPipelineManager } from '../pipeline.js';
import { loadGuidelinesForChange } from '../rules/repo-guidelines.js';
import { PrismDatabase } from '../storage/db.js';

vi.mock('../ai/claude-cli.js', () => ({ runClaudeStructured: vi.fn() }));

const memoryRepo = (files: Record<string, string>): RepoReader => ({
  read: (f) => files[f],
  readMany: (list) => new Map(list.filter((f) => f in files).map((f) => [f, files[f]])),
  files: () => Object.keys(files),
  grep: (word) => Object.entries(files).flatMap(([file, text]) =>
    text.split('\n').flatMap((l, i) => (new RegExp(`\\b${word}\\b`).test(l) ? [{ file, line: i + 1 }] : []))),
});

const finding = (over: Partial<Finding> = {}): Finding => ({
  id: 'f1', runId: 'r', unitId: 'u', filePath: 'src/A.java', line: 4, side: 'RIGHT', category: 'ai-logic', severity: 'high',
  source: 'claude-cli', ruleId: 'ai-logic', ruleName: 'AI', title: 'Thiếu transaction', message: 'Không giữ khoá',
  decision: 'pending', verified: true, confidence: 0.6, ...over,
});

describe('long diffs', () => {
  const added = (file: string, lines: number) => [`diff --git a/${file} b/${file}`, 'new file mode 100644', '--- /dev/null', `+++ b/${file}`,
    `@@ -0,0 +1,${lines} @@`, ...Array.from({ length: lines }, (_, i) => `+    total = total + rate(${i}); // 日本語の説明 ${i}`)].join('\n');
  const sent = (diff: string) => {
    const batches = buildReviewBatches(groupIntoAngularUnits(parseUnifiedDiff(diff)).units, 'claude-cli', false);
    return batches.map((b) => b.units.flatMap((u) => u.files).flatMap((f) => f.hunks).flatMap((h) => h.lines).map((l) => l.newLineNumber));
  };

  it('sends every changed line of a source file exactly once', () => {
    const batches = sent(added('src/main/java/BillService.java', 1500));
    expect(batches.length).toBeGreaterThan(1);
    expect(batches.flat().sort((a, b) => a! - b!)).toEqual(Array.from({ length: 1500 }, (_, i) => i + 1));
  });

  it('reads code that only looks like a record', () => {
    for (const file of ['src/main/java/evidence/EvidenceService.java', 'docs/src/components/Search.tsx']) expect(sent(added(file, 1500)).flat()).toHaveLength(1500);
  });

  it('does not spend calls on long records', () => {
    expect(sent(added('docs/work-items/report.sql', 4000)).length).toBeLessThanOrEqual(1);
  });
});

describe('code around a hunk', () => {
  const java = ['@Service', '@Transactional', 'public class HomeService {', '', '    private final Dao dao;', '', '    @Audit',
    '    public void markRead(', '        String id', '    ) {', '        if (id != null) {', '            dao.lock(id);', '        }', '    }', '}'];

  it('finds the method and the class with their annotations', () => {
    expect(enclosingLines(java, 12).map((l) => l.line)).toEqual([1, 2, 3, 7, 8, 11]);
  });

  it('names the tables of an SQL file even when FROM stands alone', () => {
    const sql = ['SELECT', '  itm.id', 'FROM', '  t_items itm', '  LEFT JOIN t_orders tor', '    ON tor.id = itm.order_id', 'WHERE', '  itm.plan = 1'];
    const [file] = parseUnifiedDiff(['diff --git a/q.sql b/q.sql', '--- a/q.sql', '+++ b/q.sql', '@@ -7 +7,2 @@', ' WHERE', '+  itm.plan = 1'].join('\n'));
    expect(scopeOutsideHunk({ ...file, newContent: sql.join('\n') }, 0).map((l) => l.line)).toEqual([4, 5]);
  });
});

describe('proof of AI findings', () => {
  const source = ['@Transactional', 'public class A {', '  void f(String id) {', '    dao.lock(id);', '  }', '}'].join('\n');
  const repo = memoryRepo({ 'src/A.java': source, 'src/B.java': 'class B {\n  void g() {\n    a.f("x");\n  }\n}' });
  const call = (f: Finding): ProofCall => buildProofCalls({ findings: [f], files: new Map(), head: repo, stackOf: () => [], intent: 'keep the lock' })[0];
  const judge = (f: Finding, verdict: string, quote = '', trigger = '') => {
    const c = call(f);
    return readProof(c, 'claude-cli', [{ id: '1', counterEvidence: '', trigger, reason: 'Lý do', quote, verdict }]).get(f.id);
  };

  it('shows the whole file, the callers and what the author wrote', () => {
    const { userPrompt } = call(finding());
    expect(userPrompt).toContain('L1 | @Transactional');
    expect(userPrompt).toContain('USE OF f IN src/B.java');
    expect(userPrompt).toContain('keep the lock');
  });

  it('hides a finding only when the quoted line really exists', () => {
    expect(judge(finding(), 'refuted', 'L1 | @Transactional')).toMatchObject({ shadow: true, severity: 'high' });
    expect(judge(finding(), 'refuted', '@Transactional(readOnly = true)')).toMatchObject({ shadow: false, advisory: true, severity: 'medium' });
  });

  it('keeps what has a trigger and turns the rest into advice', () => {
    const proven = judge(finding(), 'proven', '', 'id của đơn đã xoá');
    expect(proven).toMatchObject({ shadow: false, severity: 'high' });
    expect(proven?.advisory).toBeUndefined();
    expect(judge(finding(), 'proven')).toMatchObject({ advisory: true });
    expect(judge(finding(), 'convention')).toMatchObject({ advisory: true, severity: 'medium' });
  });

  it('brings back a finding that was hidden for lack of proof, and nothing else', () => {
    const hidden = finding({ shadow: true, needsProof: true });
    expect(judge(hidden, 'proven', '', 'tài khoản đã khoá')).toMatchObject({ shadow: false });
    expect(judge(hidden, 'unproven')).toMatchObject({ shadow: true });
    expect(judge(finding({ shadow: true }), 'proven', '', 'tài khoản đã khoá')).toMatchObject({ shadow: true });
  });

  it('looks up the function called on the line, even in a kebab-case file', () => {
    const page = 'export class Page {\n  load() {\n    this.done.settle(null);\n  }\n}';
    const head = memoryRepo({ 'src/page.ts': page, 'src/done.service.ts': `${'// x\n'.repeat(60)}export class DoneService {\n  settle(value: any) {\n    if (!this.pending.delete(value)) return;\n  }\n}`,
      'src/done.service.spec.ts': 'const settle = () => {\n};' });
    const [c] = buildProofCalls({ findings: [finding({ filePath: 'src/page.ts', line: 3, codeSnippet: 'this.done.settle(null);' })], files: new Map(), head, stackOf: () => [] });
    expect(c.userPrompt).toContain('BODY OF settle IN src/done.service.ts');
    expect(c.evidence).toContain('if (!this.pending.delete(value)) return;');
    expect(c.userPrompt).not.toContain('BODY OF settle IN src/done.service.spec.ts');
  });

  it('shows a function the claim names although the file is too long to show', () => {
    const filler = Array.from({ length: 1500 }, (_, i) => `  int unrelated${i} = ${i}; // filler`).join('\n');
    const dart = `class Page {\n  Widget _dateField(\n      String label) =>\n    showPopup(label);\n${filler}\n  Widget build() {\n    return _dateField('x');\n  }\n}`;
    const line = dart.split('\n').findIndex((l) => l.includes("return _dateField")) + 1;
    const [c] = buildProofCalls({ findings: [finding({ filePath: 'lib/page.dart', line, message: 'Key cố định trong `_dateField`', codeSnippet: "return _dateField('x');" })],
      files: new Map(), head: memoryRepo({ 'lib/page.dart': `${'// head\n'.repeat(80)}${dart}` }), stackOf: () => [] });
    expect(c.evidence).toContain('showPopup(label);');
    expect(c.userPrompt.length).toBeLessThan(40_000);
  });

  it('shows the class of the table the claim is about first', () => {
    const joins = Array.from({ length: 9 }, (_, i) => `JOIN t_other_${i} o${i} ON o${i}.id = tor.id`).join('\n');
    const others = Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`src/TOther${i}.java`, `class TOther${i} {}`]));
    const [c] = buildProofCalls({ findings: [finding({ filePath: 'q.sql', line: 2, message: 'Cột `tor.customerId` không tồn tại' })], files: new Map(), stackOf: () => [],
      head: memoryRepo({ ...others, 'src/zz/TOrders.java': 'class TOrders { String mCustomersId; }', 'q.sql': `SELECT 1\nFROM t_orders tor\n${joins}` }) });
    expect(c.evidence).toContain('mCustomersId');
  });

  it.each([
    ['go', 'svc/order.go', ['package svc', '', 'func (s *Service) Close(id string) error {', '\ts.store.Lock(id)', '\treturn nil', '}'], 4,
      { 'api/handler.go': 'package api\n\nfunc handle(s *Service) {\n\ts.Close("1")\n}', 'store/types.go': 'package store\n\ntype Other struct{}\n\ntype Locker struct {\n\tmode string\n}\n' }, 'USE OF Close IN api/handler.go', 'mode string', '`Locker` không khoá'],
    ['python', 'app/crud.py', ['def close(order_id):', '    session.lock(order_id)'], 2,
      { 'app/api.py': 'def route():\n    close(1)\n', 'app/models.py': 'class Other: ...\n\nclass OrderLock(Base):\n    __tablename__ = "locks"\n    mode = Column(String)\n' }, 'USE OF close IN app/api.py', 'mode = Column(String)', '`OrderLock` không khoá'],
    ['ruby', 'app/order.rb', ['class Order', '  def self.close(id)', '    lock(id)', '  end', 'end'], 3,
      { 'app/job.rb': 'Order.close(1)\n', 'lib/locks.rb': 'module Locks\n  def lock(id)\n    mutex.synchronize { id }\n  end\nend\n' }, 'USE OF close IN app/job.rb', 'mutex.synchronize', '`lock` không khoá'],
    ['c#', 'Api/OrderService.cs', ['public class OrderService {', '    public async Task CloseAsync(int id) {', '        await _db.LockAsync(id);', '    }', '}'], 3,
      { 'Api/OrderController.cs': 'class C {\n  void F() { _svc.CloseAsync(1); }\n}', 'Data/Models.cs': 'public record A;\n\npublic class RowLock {\n  public string Mode;\n}\n' }, 'USE OF CloseAsync IN Api/OrderController.cs', 'public string Mode;', '`RowLock` không khoá'],
  ])('finds callers and definitions in %s', (_name, file, source, line, others, use, definition, message) => {
    const head = memoryRepo({ [file]: source.join('\n'), ...others });
    const [c] = buildProofCalls({ findings: [finding({ filePath: file, line, message, codeSnippet: source[line - 1].trim() })], files: new Map(), head, stackOf: () => [] });
    expect(c.userPrompt).toContain(use);
    expect(c.evidence).toContain(definition);
  });

  it('finds the model behind a table however the framework names it', () => {
    const shown = (table: string, files: Record<string, string>) => buildProofCalls({ findings: [finding({ filePath: 'q.sql', line: 1, message: `Cột \`${table}.x\` sai` })], files: new Map(), stackOf: () => [],
      head: memoryRepo({ 'q.sql': `SELECT x FROM ${table}`, ...files }) })[0].evidence;
    expect(shown('orders', { 'a/PurchaseOrder.java': '@Table(name = "orders")\nclass PurchaseOrder { String note; }' })).toContain('String note');
    expect(shown('orders', { 'app/models.py': 'class Purchase(Base):\n    __tablename__ = "orders"\n    note = Column()' })).toContain('note = Column()');
    expect(shown('categories', { 'app/Models/Category.php': '<?php class Category extends Model { protected $casts = []; }' })).toContain('$casts');
    expect(shown('orders', { 'db/schema.ts': "export const orders = pgTable('orders', {\n  note: text(),\n});" })).toContain('note: text()');
  });

  it('ignores a verdict that is missing or given twice', () => {
    const v = { id: '1', reason: 'x', quote: '@Transactional', verdict: 'refuted', trigger: '' };
    expect(readProof(call(finding()), 'claude-cli', [v, v]).size).toBe(0);
    expect(readProof(call(finding()), 'claude-cli', undefined).size).toBe(0);
  });
});

describe('SQL columns', () => {
  const entity = (table: string, columns: string[], tail = '') =>
    `@Entity\n@Table(name = "${table}")\npublic class ${table.replace(/(?:^|_)(\w)/g, (_, c) => c.toUpperCase())}${tail} {\n${columns.map((c, i) => `  @Column(name = "${c}")\n  String f${i};`).join('\n')}\n}`;
  const orders = entity('t_orders', ['id', 'm_customers_id', 'delete_flag']);
  const items = entity('t_items', ['id', 'order_id', 'model_cd']);
  const unknown = (sql: string, ...sources: string[]) => findUnknownColumns(sql, readEntityTables(sources.length ? sources : [orders, items])).map((r) => `${r.alias}.${r.column}:${r.line}`);

  it('reports a column the mapped class does not have', () => {
    expect(unknown('SELECT o.id\nFROM\n  t_orders o\n  JOIN t_items AS i ON i.order_id = o.id\nWHERE\n  o.customerId = 1 AND i.MODEL_CD = 2')).toEqual(['o.customerId:6']);
  });

  it.each([
    ['a subquery with the same alias', 'SELECT o.total FROM (SELECT SUM(id) AS total FROM t_orders) o'],
    ['a common table expression', 'WITH t_orders AS (SELECT 1 AS total) SELECT t_orders.total FROM t_orders'],
    ['an alias used for two tables', 'SELECT (SELECT x.order_id FROM t_items x) FROM t_orders x'],
    ['an unknown table', 'SELECT z.total FROM t_other z'],
    ['schema.table and functions', 'SELECT o.id, app.total(o.id) FROM app.t_orders o'],
    ['comments and strings', "SELECT o.id -- o.total\nFROM t_orders o WHERE o.id = 'o.total' /* o.total */"],
  ])('leaves %s alone', (_name, sql) => {
    expect(unknown(sql)).toEqual([]);
  });

  it('reads inherited fields and gives up when the parent is missing', () => {
    const child = entity('t_child', ['a', 'b'], ' extends Base');
    const base = 'public class Base {\n  @Column(name = "created_at")\n  Date createdAt;\n  String updatedBy;\n}';
    expect(unknown('SELECT c.created_at, c.updated_by, c.nope FROM t_child c', child, base)).toEqual(['c.nope:1']);
    expect(unknown('SELECT c.nope FROM t_child c', child)).toEqual([]);
  });

  it('does not trust a class that running SQL already contradicts, or a column added in the same change', () => {
    const sql = 'SELECT o.total FROM t_orders o';
    const check = (files: Record<string, string>, changed: string[]) => createColumnChecker(memoryRepo({ 'src/TOrders.java': orders, 'a.sql': sql, ...files }), new Set(changed))(sql).length;
    expect(check({}, ['a.sql'])).toBe(1);
    expect(check({ 'old.sql': 'SELECT o.id FROM t_orders o' }, ['a.sql'])).toBe(1);
    expect(check({ 'old.sql': 'SELECT o.domain FROM t_orders o' }, ['a.sql'])).toBe(0);
    expect(check({ 'V2.sql': 'ALTER TABLE t_orders ADD COLUMN total INT;' }, ['a.sql', 'V2.sql'])).toBe(0);
  });

  it('runs with the other SQL rules', async () => {
    const sql = 'SELECT o.id\nFROM t_orders o\nWHERE o.customerId = 1\n';
    const report = async (files: Record<string, string>) => {
      const head = memoryRepo({ 'src/TOrders.java': orders, 'q.sql': sql, ...files });
      const result = await runLanguageRules([asAddedFile('q.sql', sql)], DEFAULT_REVIEW_RULES, 'r', new Map(), undefined, head);
      return result.findings.map((f) => `${f.ruleId}:${f.line}:${f.severity}:${f.advisory ?? false}`);
    };
    // With little other SQL the class may simply leave columns out, so it is only a hint.
    expect(await report({})).toEqual(['sql-unknown-column:3:medium:true']);
    const inUse = Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`s${i}.sql`, 'SELECT o.id FROM t_orders o WHERE o.delete_flag = 0']));
    expect(await report(inUse)).toEqual(['sql-unknown-column:3:high:false']);
  });

  it('understands how JPA names and spreads columns', () => {
    const jpa = (body: string, tail = '') => `@Entity\n@Table(name = "orders")\npublic class Order${tail} {\n  @Id\n  private Long id;\n${body}\n}`;
    expect(unknown('SELECT o.customer_id, o.nope FROM orders o', jpa('  @ManyToOne\n  private Customer customer;'))).toEqual(['o.nope:1']);
    expect(unknown('SELECT o.nope FROM orders o', jpa('  @Column(name = Names.TOTAL)\n  private int total;'))).toEqual([]);
    expect(unknown('SELECT o.nope FROM orders o', jpa('  @Column(nullable = false, name = Names.TOTAL)\n  private int total;'))).toEqual([]);
    expect(unknown('SELECT o.express_fee, o.dtype, o.nope FROM orders o', jpa(''), 'public class ExpressOrder extends Order {\n  private int expressFee;\n}')).toEqual(['o.nope:1']);
  });
});

it('calls a stream after takeUntil a leak only when it never ends', () => {
  const report = (inner: string) => runAngularAstRules([asAddedFile('src/app/a.component.ts', [
    "import { Component, DestroyRef, inject } from '@angular/core';", "import { takeUntilDestroyed } from '@angular/core/rxjs-interop';",
    "import { Observable, concatMap, interval, of } from 'rxjs';", "@Component({ selector: 'app-a', template: '' })", 'export class AComponent {',
    '  private destroyRef = inject(DestroyRef);', '  load(a$: Observable<number>) {',
    `    a$.pipe(takeUntilDestroyed(this.destroyRef), concatMap(() => ${inner})).subscribe(() => {});`, '  }', '}'].join('\n'))],
  DEFAULT_REVIEW_RULES, { repoPath: '/x', assets: [], goldenPatterns: {} } as never, 'r', new Map(), undefined, '/x', () => {})
    .filter((f) => f.ruleId === 'ng-rxjs-subscribe-leak').map((f) => Boolean(f.advisory));
  expect(report('interval(1000)')).toEqual([false]);
  expect(report('this.feed.levels$')).toEqual([false]);
  expect(report('{ if (a$) return of(1); return interval(5); }')).toEqual([false]);
  expect(report('of(1)')).toEqual([true]);
  expect(report('interval(5).pipe(first())')).toEqual([true]);
});

it('knows the database from its driver', () => {
  const profile = detectProjects(memoryRepo({ 'pom.xml': '<project><dependencies><dependency><groupId>com.mysql</groupId><artifactId>mysql-connector-j</artifactId><version>9.1.0</version></dependency></dependencies></project>', 'src/main/java/A.java': 'class A {}' }));
  const mysql = profile.stackOf('src/main/java/A.java').stack.find((s) => s.id === 'mysql');
  expect(mysql).toBeDefined();
  expect(mysql?.version).toBeUndefined();
});

describe('a review in a real repository', () => {
  let dir: string;
  let repo: string;
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@prism.local', ...args], { cwd: repo, encoding: 'utf8' }).trim();
  const write = (file: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    fs.writeFileSync(path.join(repo, file), text);
  };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prism-proof-'));
    repo = path.join(dir, 'repo');
    fs.mkdirSync(repo);
    git('init', '-q', '-b', 'main');
  });
  afterEach(() => {
    vi.mocked(runClaudeStructured).mockReset();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('judges a change by the guidelines and description it was written with', async () => {
    write('AGENTS.md', '# Rules\n- Always use services for database access in this project.\n');
    git('add', '.');
    git('commit', '-qm', 'base');
    const base = git('rev-parse', 'HEAD');
    write('a.ts', 'export const a = 1;\n');
    git('add', '.');
    git('commit', '-qm', 'Keep flags on purpose\n\nCo-authored-by: X <x@y.z>');
    const head = git('rev-parse', 'HEAD');
    write('AGENTS.md', '# Rules\n- Controllers must never call logic classes in this project.\n');
    git('add', '.');
    git('commit', '-qm', 'newer rule');

    const text = (await loadGuidelinesForChange(repo, { source: 'branch', baseCommitSha: base, headCommitSha: head })).resolveForFiles(['a.ts']);
    expect(text).toContain('Always use services');
    expect(text).not.toContain('Controllers must never');
    expect(await getChangeDescription(repo, base, head)).toBe('Keep flags on purpose');
  });

  it.each([
    ['answers at once', 0, ['NPE khi id null:shown:Đã đối chiếu với toàn bộ file', 'Thiếu transaction:hidden:Bị bác bỏ khi đọc toàn bộ file']],
    ['fails once', 1, ['NPE khi id null:shown:Đã đối chiếu với toàn bộ file', 'Thiếu transaction:hidden:Bị bác bỏ khi đọc toàn bộ file']],
    ['never answers', 9, ['NPE khi id null:shown:Chưa kiểm chứng', 'Thiếu transaction:shown:Chưa kiểm chứng']],
  ])('settles every finding when the proof %s', async (_name, failures, expected) => {
    let proofCalls = 0;
    write('src/main/java/HomeService.java', '@Transactional\npublic class HomeService {\n    void read(String id) {\n        dao.find(id);\n    }\n}\n');
    git('add', '.');
    git('commit', '-qm', 'base');
    git('checkout', '-qb', 'feature');
    write('src/main/java/HomeService.java', '@Transactional\npublic class HomeService {\n    void read(String id) {\n        dao.find(id);\n        dao.lock(id);\n        dao.save(id.trim());\n    }\n}\n');
    git('commit', '-qam', 'lock');

    const raw = (line: number, quote: string, title: string) => ({
      filePath: 'src/main/java/HomeService.java', line, evidenceQuote: quote, ruleId: 'ai-logic', category: 'ai-logic', severity: 'high', title, message: `${title} trong read()`, confidence: 0.7,
    });
    vi.mocked(runClaudeStructured).mockImplementation(async (opts) => {
      const isProof = opts.userPrompt.includes('### CLAIMS ABOUT');
      if (isProof && proofCalls++ < failures) throw new Error('CLI crashed');
      const verdicts = [...opts.userPrompt.matchAll(/^\{"id":"(\d+)".*$/gm)].map((m) => /transaction/i.test(m[0].split('"claim"')[1])
        ? { id: m[1], counterEvidence: '', trigger: '', reason: 'Class đã có', quote: '@Transactional', verdict: 'refuted' }
        : { id: m[1], counterEvidence: '', trigger: 'id là null', reason: 'Không ai chặn', quote: '', verdict: 'proven' });
      return {
        data: isProof ? { verdicts } : { findings: [raw(5, 'dao.lock(id);', 'Thiếu transaction'), raw(6, 'dao.save(id.trim());', 'NPE khi id null')] },
        rawText: '{}', durationMs: 1, provider: 'claude-cli', usage: { inputTokens: 10, outputTokens: 10, cacheReadTokens: 0 },
      } as never;
    });

    const db = new PrismDatabase(path.join(dir, 'test.db'));
    try {
      const run: ReviewRun = await new ReviewPipelineManager(db).runReviewAndWait({ repoPath: repo, baseRef: 'main', headRef: 'feature', provider: 'claude-cli', smartScope: false });
      expect(run.status).toBe('completed');
      const ai = run.findings.filter((f) => f.source === 'claude-cli').map((f) => `${f.title}:${f.shadow ? 'hidden' : 'shown'}:${f.crossExam?.judgeVerdict}`).sort();
      expect(ai).toEqual(expected);
    } finally {
      db.close();
    }
  });
});
