import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_REVIEW_RULES, type Finding, type RepoAsset, type RepoDNA, type ReviewRule } from '@prism/shared';
import { runAngularAstRules } from '../analyzer/angular-ast-rules.js';
import { runCompilerCheck } from '../analyzer/compiler-check.js';
import { detectDuplicateAssets } from '../analyzer/duplicate-detector.js';
import { asAddedFile, gateFindings } from '../analyzer/finding-gate.js';
import { buildStaticCoverage } from '../analyzer/static-coverage.js';
import { groupIntoAngularUnits } from '../analyzer/triplet-grouper.js';
import { parseUnifiedDiff } from '../git/diff-parser.js';
import { createRepoReader, type RepoReader } from '../git/repo-reader.js';

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

function repo(): { root: string; git: (...a: string[]) => string; write: (files: Record<string, string>) => void } {
  const root = mkdtempSync(path.join(tmpdir(), 'prism-gate-'));
  dirs.push(root);
  const git = (...a: string[]): string =>
    execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...a], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  const write = (files: Record<string, string>): void => {
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      writeFileSync(path.join(root, file), text);
    }
  };
  git('init', '-q', '-b', 'main');
  return { root, git, write };
}

const memory = (files: Record<string, string>): RepoReader => ({
  read: (f) => files[f],
  readMany: (list) => new Map(list.filter((f) => f in files).map((f) => [f, files[f]])),
  files: () => Object.keys(files),
});

const finding = (ruleId: string, filePath: string, over: Partial<Finding> = {}): Finding =>
  ({
    id: `${ruleId}-${filePath}-${over.line ?? 1}`, runId: 'r', unitId: 'u', filePath, line: 1, side: 'RIGHT', category: 'ast',
    severity: 'high', source: 'ast-100', ruleId, ruleName: ruleId, title: 'T', message: 'M', decision: 'pending',
    verified: true, confidence: 1, ...over,
  }) as Finding;

const gate = (
  findings: Finding[],
  head: Record<string, string>,
  base?: Record<string, string>,
  offending: (file: string) => boolean = () => false,
  rules: ReviewRule[] = DEFAULT_REVIEW_RULES,
) =>
  gateFindings({
    findings,
    files: findings.map((f) => asAddedFile(f.filePath, 'x')),
    rules,
    head: memory(head),
    base: base && memory(base),
    runRules: async (sample, only) => sample.filter((f) => offending(f.path)).map((f) => finding(only[0].id, f.path, { advisory: true })),
  });

describe('gateFindings', () => {
  it('labels a preference as advice and never shows it as a high-severity defect', async () => {
    const { findings } = await gate([finding('ng-missing-onpush', 'web/a.ts'), finding('ts-swallowed-error', 'web/b.ts')], {});
    expect(findings.map((f) => [f.severity, !!f.advisory])).toEqual([['medium', true], ['high', false]]);
  });

  it('keeps the severity a team chose', async () => {
    const rules = DEFAULT_REVIEW_RULES.map((r) => (r.id === 'ng-missing-onpush' ? { ...r, severity: 'critical' as const } : r));
    const base = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`web/p${i}.component.ts`, '@Component({})']));
    const { findings } = await gate([finding('ng-missing-onpush', 'web/a.component.ts', { severity: 'critical' })], {}, base, () => true, rules);
    expect(findings).toMatchObject([{ severity: 'critical', message: 'M' }]);
  });

  it('turns a repository habit into one remark, but not a rare slip or a defect', async () => {
    const base = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`web/p${i}.component.ts`, '@Component({})']));
    const hits = [
      finding('ng-missing-onpush', 'web/a.component.ts'),
      finding('ng-missing-onpush', 'web/b.component.ts', { line: 7 }),
      finding('ng-rxjs-subscribe-leak', 'web/a.component.ts', { severity: 'critical' }),
    ];
    const habit = await gate(hits, {}, base, (f) => /p[0-4]/.test(f));
    expect(habit.findings.map((f) => [f.ruleId, f.severity])).toEqual([['ng-missing-onpush', 'low'], ['ng-rxjs-subscribe-leak', 'critical']]);
    expect(habit.findings[0].message).toContain('5/10');
    expect(habit.findings[0].message).toContain('web/b.component.ts:7');
    expect((await gate(hits, {}, base, (f) => /p0/.test(f))).findings).toHaveLength(3);
    const few = Object.fromEntries(Object.entries(base).slice(0, 4));
    expect((await gate(hits, {}, few, () => true)).findings).toHaveLength(3);
  });

  it('drops saved copies outside every project and still reports real defects in loose files', async () => {
    const head = { 'web/package.json': '{}', 'web/src/a.ts': '', 'docs/evidence/a.ts': '', 'tools/sync.py': '' };
    const { findings, notes } = await gate(
      [finding('ts-swallowed-error', 'docs/evidence/a.ts'), finding('python-sql-concat', 'tools/sync.py'),
        finding('ts-console-log', 'tools/run.js'), finding('ts-swallowed-error', 'web/src/a.ts')],
      head,
    );
    expect(findings.map((f) => f.filePath)).toEqual(['tools/sync.py', 'web/src/a.ts']);
    expect(notes).toHaveLength(2);
    // With a manifest at the root everything belongs to a project.
    expect((await gate([finding('ts-swallowed-error', 'docs/evidence/a.ts')], { ...head, 'package.json': '{}' })).findings).toHaveLength(1);
  });
});

describe('subscribe findings need proof of a leak', () => {
  const dna = { repoPath: '', assets: [], folderRules: [], goldenPatterns: {} } as unknown as RepoDNA;
  const leaks = (body: string) =>
    runAngularAstRules(
      [asAddedFile('src/app/a.component.ts', `import { Component } from '@angular/core';
@Component({ selector: 'a', template: '' })
export class AComponent {
  form = this.fb.group({});
  constructor(private route: ActivatedRoute, private fb: FormBuilder, private items: ItemService, private store: Store) {}
  ngOnInit() {
    ${body}
  }
}
`)], DEFAULT_REVIEW_RULES, dna, 'r', new Map(),
    ).filter((f) => f.ruleId === 'ng-rxjs-subscribe-leak' || f.ruleId === 'ng-nested-subscribe')
      .map((f) => `${f.ruleId}:${f.severity}${f.advisory ? '~' : ''}`);

  it.each([
    ['timer that never stops', 'interval(10).subscribe(() => this.x());', 'ng-rxjs-subscribe-leak:critical'],
    ['store query', 'this.store.select(orders).subscribe((v) => this.x(v));', 'ng-rxjs-subscribe-leak:critical'],
    ['router stream', 'this.route.queryParamMap.subscribe((v) => this.x(v));', 'ng-rxjs-subscribe-leak:medium~'],
    ['own form', 'this.form.valueChanges.subscribe((v) => this.x(v));', 'ng-rxjs-subscribe-leak:medium~'],
    ['repository read named select', 'this.items.selectUnitPrice(1).subscribe((v) => this.x(v));', 'ng-rxjs-subscribe-leak:medium~'],
  ])('%s', (_name, body, expected) => {
    expect(leaks(body)).toEqual([expected]);
  });
});

describe('duplicate assets', () => {
  const asset = (filePath: string, isSharedLocation: boolean): RepoAsset => ({
    id: filePath, name: 'FORM_CONTROL_KEY', kind: 'constant', filePath, line: 1, exported: true, isSharedLocation,
    tokens: ['form', 'control', 'key'], literalValues: ['itemCode', 'priceRange', 'deliveryWindow'],
  });
  const code = "export const FORM_CONTROL_KEY = {\n  A: 'itemCode',\n  B: 'priceRange',\n  C: 'deliveryWindow',\n} as const;\n";
  const names = (assets: RepoAsset[], file = asAddedFile('src/app/new/form-config.ts', code)) =>
    detectDuplicateAssets([file], { repoPath: '/none', assets, folderRules: [], goldenPatterns: { sharedConstantsDirs: [], sharedModelsDirs: [], sharedUtilsDirs: [] } } as unknown as RepoDNA, 'r', new Map())
      .findings.map((f) => f.duplicateMatch?.existingAsset.filePath);

  it('accepts one constant per screen as a convention, but not a copy of the shared one', () => {
    const perScreen = ['a', 'b', 'c'].map((d) => asset(`src/app/${d}/form-config.ts`, false));
    expect(names(perScreen)).toEqual([]);
    expect(names(perScreen.slice(0, 1))).toEqual(['src/app/a/form-config.ts']);
    expect(names([...perScreen, asset('src/app/shared/form-config.ts', true)])).toEqual(['src/app/shared/form-config.ts']);
  });
});

describe('compiler check on a nested project', () => {
  const tsconfig = JSON.stringify({ compilerOptions: { strict: true, target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', skipLibCheck: true }, include: ['src'] });
  const lib = (body: string, version = '1.0.0') => ({
    'web/node_modules/tiny/package.json': JSON.stringify({ name: 'tiny', version, types: 'index.d.ts' }),
    'web/node_modules/tiny/index.d.ts': body,
  });
  const check = async (r: ReturnType<typeof repo>) => {
    const diff = parseUnifiedDiff(r.git('diff', 'main...review'), r.root);
    return runCompilerCheck(r.root, groupIntoAngularUnits(diff).units, { headRef: 'review', baseRef: 'main' });
  };
  const start = (declared = '^1.0.0', installed = '1.0.0') => {
    const r = repo();
    r.write({
      '.gitignore': 'node_modules\n',
      'web/package.json': JSON.stringify({ dependencies: { tiny: declared } }),
      'web/tsconfig.json': tsconfig,
      'web/src/a.ts': "import { size } from 'tiny';\nexport const a: number = size('x');\n",
      ...lib('export declare function size(text: string): number;', installed),
    });
    r.git('add', '.');
    r.git('commit', '-qm', 'base');
    r.git('switch', '-qc', 'review');
    return r;
  };
  const commit = (r: ReturnType<typeof repo>, files: Record<string, string>): void => {
    r.write(files);
    r.git('add', '.');
    r.git('commit', '-qm', 'change');
  };

  it('uses packages installed next to the project and still catches a real mistake', async () => {
    const good = start();
    commit(good, { 'web/src/b.ts': "import { size } from 'tiny';\nexport const b: number = size('y');\n" });
    expect(await check(good)).toMatchObject({ ran: true, totalErrors: 0 });

    const bad = start();
    commit(bad, { 'web/src/b.ts': "import { size } from 'tiny';\nexport const b: string = size('y');\n" });
    expect(await check(bad)).toMatchObject({ ran: true, totalErrors: 1 });
  });

  it('preserves the exact location, message and scope of each compiler error', async () => {
    const r = start();
    commit(r, {
      'web/src/b.ts': 'export const value: string = 123;\n',
      'web/src/b.spec.ts': 'export const expected: number = "wrong";\n',
    });
    const report = await check(r);
    expect(report).toMatchObject({ totalErrors: 2, testErrors: 1 });
    expect(report.diagnostics).toEqual(expect.arrayContaining([
      expect.objectContaining({
        filePath: 'web/src/b.ts', line: 1, code: 'TS2322', scope: 'application',
        message: "Type 'number' is not assignable to type 'string'.",
      }),
      expect.objectContaining({
        filePath: 'web/src/b.spec.ts', line: 1, code: 'TS2322', scope: 'test',
        message: "Type 'string' is not assignable to type 'number'.",
      }),
    ]));
    expect(report.diagnostics).toHaveLength(report.totalErrors);
  });

  it('judges the commit even when another branch is checked out', async () => {
    const r = start();
    commit(r, { 'web/src/a.ts': "import { size } from 'tiny';\nexport const a: string = size('x');\n" });
    r.git('switch', '-q', 'main');
    expect(await check(r)).toMatchObject({ totalErrors: 1 });
    expect(createRepoReader(r.root, 'review').read('web/src/a.ts')).toContain('a: string');
    expect(createRepoReader(r.root).read('web/src/a.ts')).toContain('a: number');
  });

  it('does not judge code against a different major version, and says so', async () => {
    const r = start('^2.0.0', '1.0.0');
    commit(r, { 'web/src/b.ts': "import { width } from 'tiny';\nexport const b = width('y');\n" });
    const result = await check(r);
    expect(result.totalErrors).toBe(0);
    expect(result.dependencyDrift?.join()).toContain('tiny');
  });

  it('counts files outside every tsconfig instead of failing the merge', async () => {
    const r = start();
    commit(r, { 'docs/evidence/old.ts': 'export const x: string = 1;\n', 'web/src/b.ts': 'export const b = 1;\n' });
    const result = await check(r);
    expect(result).toMatchObject({ totalErrors: 0, unconfiguredTsFiles: 1 });
    expect(result.error).toBeUndefined();
  });
});

describe('static coverage', () => {
  it('names languages nobody checked and files read only in part', () => {
    const files = ['a.ts', 'b.ts', 'A.java', 'B.java', 'q.sql', 'x.kt', 'readme.md'].map((f) => asAddedFile(f, 'x'));
    const states = new Map([['A.java', 'read'], ['B.java', 'partial'], ['q.sql', 'read']] as const);
    const coverage = buildStaticCoverage(files, { ran: true, tool: 'tsc', durationMs: 1, totalErrors: 0, brokenExternalCallers: 0, unconfiguredTsFiles: 1 }, new Map(states), []);
    expect(coverage.languages.map((l) => `${l.language} ${l.level} ${l.files} ${l.incomplete ?? 0}`).sort()).toEqual(
      ['Java syntax 2 1', 'Kotlin none 1 0', 'SQL pattern 1 0', 'TypeScript compiler 1 0', 'TypeScript syntax 1 0'],
    );
  });
});
