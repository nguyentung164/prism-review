import { describe, expect, it } from 'vitest';
import { DEFAULT_REVIEW_RULES, type Finding, type ParsedFileDiff, type RepoDNA } from '@prism/shared';
import { findCodeCopies, judgeHelperNamesByBody, withoutRepeatedCopies } from '../analyzer/code-copies.js';
import { listRepeats, settleConsistency } from '../analyzer/consistency-gate.js';
import { asAddedFile } from '../analyzer/finding-gate.js';
import { reviewPlacement } from '../analyzer/placement.js';
import { detectDuplicateAssets } from '../analyzer/duplicate-detector.js';
import { extractAssetsFromSource } from '../analyzer/repo-dna.js';
import type { RepoReader } from '../git/repo-reader.js';

function repo(files: Record<string, string>): RepoReader {
  return {
    files: () => Object.keys(files),
    read: (p) => files[p],
    readMany: (ps) => new Map(ps.filter((p) => files[p] !== undefined).map((p) => [p, files[p]])),
  };
}
/** The change that turns `before` into `after`; edited files count as fully rewritten. */
function change(before: Record<string, string>, after: Record<string, string>): ParsedFileDiff[] {
  return Object.keys(after)
    .filter((p) => before[p] !== after[p])
    .map((p) => ({ ...asAddedFile(p, after[p]), status: before[p] === undefined ? ('added' as const) : ('modified' as const) }));
}
function copies(before: Record<string, string>, edits: Record<string, string | null>): Finding[] {
  const after: Record<string, string> = { ...before };
  for (const [p, text] of Object.entries(edits)) {
    if (text === null) delete after[p];
    else after[p] = text;
  }
  return findCodeCopies({
    files: change(before, after), rules: DEFAULT_REVIEW_RULES, runId: 'r', unitByFile: new Map(), head: repo(after), base: repo(before),
  });
}

const PRICE = `export function formatPrice(amount: number, currency: string): string {
  if (amount === null || Number.isNaN(amount)) { return '-'; }
  const rounded = Math.round(amount * 100) / 100;
  return rounded.toLocaleString('vi-VN') + ' ' + currency.toUpperCase();
}`;
const RENAMED = `  showMoney(value, unit) {
    // same thing under another name
    if (value === null || Number.isNaN(value)) {
      return "-";
    }
    const total = Math.round(value * 100) / 100;
    return total.toLocaleString("vi-VN") + " " + unit.toUpperCase();
  }`;
const LOAD = (extra = '') => `  load(id: string) {
    this.loading = true;
    this.api.fetchOrder(id).subscribe({
      next: (order) => { this.order = order; this.total = order.lines.reduce((sum, line) => sum + line.price * line.count, 0);${extra} },
      error: () => { this.toast.show('order.load-failed'); },
    });
    this.loading = false;
  }`;
const cls = (name: string, body: string) => `export class ${name} {\n${body}\n}\n`;

describe('code that was copied', () => {
  const base = { 'src/app/shared/utils/price.util.ts': PRICE };

  it('finds a renamed copy inside a class and points at the original', () => {
    const [f, ...rest] = copies(base, { 'src/app/orders/orders.component.ts': cls('Orders', RENAMED) });
    expect(rest).toEqual([]);
    expect(f).toMatchObject({ ruleId: 'dna-copied-code', filePath: 'src/app/orders/orders.component.ts', line: 2 });
    expect(f.message).toContain('src/app/shared/utils/price.util.ts:1');
    expect(f.advisory).toBeUndefined();
  });

  it('is advice when the original cannot simply be imported', () => {
    const [f] = copies({ 'src/app/a.component.ts': cls('A', LOAD()) }, { 'src/app/b.component.ts': cls('B', LOAD()) });
    expect(f).toMatchObject({ ruleId: 'dna-copied-code', advisory: true });
  });

  it('recognises a long copy with one statement added', () => {
    const [f] = copies({ 'src/app/a.component.ts': cls('A', LOAD()) }, { 'src/app/b.component.ts': cls('B', LOAD(' this.ready = true;')) });
    expect(f?.title).toContain('gần như chép lại');
  });

  it('stays quiet about moved code, saved snapshots, tests and different values', () => {
    const moved = { 'src/app/shared/utils/price.util.ts': null, 'src/app/core/money.util.ts': PRICE };
    expect(copies(base, moved)).toEqual([]);
    expect(copies(base, { 'docs/evidence/src/app/shared/utils/price.util.ts': PRICE })).toEqual([]);
    expect(copies(base, { 'src/app/shared/price.spec.ts': PRICE })).toEqual([]);
    const other = PRICE.replace('formatPrice', 'formatRate').replace(/100/g, '1000').replace("'vi-VN'", "'ja-JP'").replace('toUpperCase', 'trim');
    expect(copies(base, { 'src/app/rate.util.ts': other })).toEqual([]);
  });

  it('puts several functions of one file into one remark and reports two new copies once', () => {
    const two = `${LOAD()}\n${RENAMED}`;
    const found = copies({ 'src/app/a.component.ts': cls('A', two) }, { 'src/app/b.component.ts': cls('B', two) });
    expect(found.map((f) => f.title)).toEqual(['2 hàm chép từ `a.component.ts`']);
    const both = copies({ 'src/app/z.ts': '' }, { 'src/app/a.component.ts': cls('A', LOAD()), 'src/app/b.component.ts': cls('B', LOAD()) });
    expect(both.map((f) => f.filePath)).toEqual(['src/app/b.component.ts']);
  });

  it('tells when only one of two identical functions was changed, and not after both were', () => {
    const before = { 'src/app/a.component.ts': cls('A', LOAD()), 'src/app/b.component.ts': cls('B', LOAD()) };
    const fixed = LOAD(' this.ready = true;');
    const [f, ...rest] = copies(before, { 'src/app/a.component.ts': cls('A', fixed) });
    expect(rest).toEqual([]);
    expect(f).toMatchObject({ ruleId: 'dna-copy-drift', advisory: true, severity: 'low', filePath: 'src/app/a.component.ts' });
    expect(copies(before, { 'src/app/a.component.ts': cls('A', fixed), 'src/app/b.component.ts': cls('B', fixed) })).toEqual([]);
  });

  it('judges a repeated helper name by what the function does', () => {
    const file = asAddedFile('src/app/orders/label.ts', 'export function toLabel(order: Order) { return order.customer.lastName.trim(); }');
    const head = repo({ 'src/app/shared/utils/label.util.ts': "export function toLabel(key: string) { return translate.instant('label.' + key); }" });
    const asset = { id: 'x', name: 'toLabel', kind: 'helper' as const, filePath: 'src/app/shared/utils/label.util.ts', line: 1, exported: true, isSharedLocation: true, tokens: [], literalValues: [] };
    const base = { id: 'd', runId: 'r', filePath: file.path, line: 1, severity: 'high', ruleId: 'dna-duplicate-helper', title: 'Trùng lặp', message: '' };
    const finding = (matchType: 'exact-name' | 'semantic') =>
      ({ ...base, duplicateMatch: { newSymbol: 'toLabel', newKind: 'helper', newFilePath: file.path, newLine: 1, matchType, similarity: 1, overlappingValues: [], existingAsset: asset } }) as unknown as Finding;
    const [named] = judgeHelperNamesByBody([finding('exact-name')], [], [file], head);
    expect(named).toMatchObject({ advisory: true, severity: 'medium' });
    expect(named.title).toContain('nội dung khác');
    expect(judgeHelperNamesByBody([finding('semantic')], [], [file], head)).toEqual([]);
  });
});

describe('declarations that were repeated', () => {
  function duplicates(before: Record<string, string>, edits: Record<string, string>): Finding[] {
    const dna = {
      repoPath: '/none', assets: Object.entries(before).flatMap(([p, text]) => extractAssetsFromSource(p, text)),
      goldenPatterns: { sharedConstantsDirs: [], sharedUtilsDirs: [], sharedModelsDirs: [] },
    } as unknown as RepoDNA;
    return detectDuplicateAssets(change(before, { ...before, ...edits }), dna, 'r', new Map(), undefined, DEFAULT_REVIEW_RULES).findings;
  }
  const ROLES = "export const ROLES = { ADMIN: 'ROLE_ADMIN', BUYER: 'ROLE_BUYER', SELLER: 'ROLE_SELLER', AUDITOR: 'ROLE_AUDITOR', GUEST: 'ROLE_GUEST' };";
  const shared = { 'src/app/shared/constants/roles.ts': ROLES };

  it('is wrong only when the same thing is already shared', () => {
    const [same] = duplicates(shared, { 'src/app/orders/roles.ts': ROLES.replace('ROLES', 'ORDER_ROLES') });
    expect(same.advisory).toBeUndefined();
    const [partly] = duplicates(shared, { 'src/app/orders/roles.ts': ROLES.replace('ROLES', 'ORDER_ROLES').replace('ROLE_GUEST', 'ROLE_PARTNER') });
    expect(partly.advisory).toBe(true);
    const [elsewhere] = duplicates({ 'src/app/users/models/roles.ts': ROLES }, { 'src/app/orders/roles.ts': ROLES.replace('ROLES', 'ORDER_ROLES') });
    expect(elsewhere.advisory).toBe(true);
  });

  it('does not report a constant this change moved', () => {
    const before = { 'src/app/orders/board.model.ts': 'export const A = 1;', 'src/app/orders/dashboard.model.ts': ROLES };
    const moved = { 'src/app/orders/board.model.ts': `export const A = 1;\n${ROLES}`, 'src/app/orders/dashboard.model.ts': "export { ROLES } from './board.model';" };
    expect(duplicates(before, moved)).toEqual([]);
  });

  it('compares models by their fields, not by a common name', () => {
    const model = (name: string, fields: string) => `export interface ${name} { ${fields} }`;
    const address = 'street: string; city: string; country: string; postcode: string; phone: string;';
    const base = { 'src/app/users/user.component.ts': model('Address', address), 'src/app/shared/models/t.ts': model('Template', 'subject: string; body: string; sender: string;') };
    const [f] = duplicates(base, { 'src/app/orders/order.component.ts': model('DeliveryPlace', address) });
    expect(f).toMatchObject({ advisory: true, ruleId: 'dna-duplicate-helper' });
    expect(duplicates(base, { 'src/app/pdf/t.ts': model('Template', 'width: number; height: number; margins: number;') })).toEqual([]);
  });

  it('keeps one remark when two checks find the same copied function', () => {
    const at = (ruleId: string, message: string) => ({ ruleId, filePath: 'a.ts', line: 3, title: '`load` chép lại `load`', message }) as Finding;
    const hygiene = [at('hygiene-copy-paste-block', 'dòng 4–20 trong `load()` lặp lại'), at('hygiene-copy-paste-block', 'dòng 40–60 trong `save()` lặp lại')];
    expect(withoutRepeatedCopies(hygiene, [at('dna-copied-code', '')])).toEqual([hygiene[1]]);
  });
});

describe('style drift', () => {
  const drift = (filePath: string, ruleId: string, title: string): Finding =>
    ({ id: `${filePath}${title}`, filePath, line: 1, ruleId, title, message: 'm', severity: 'medium' }) as Finding;
  const DI = 'Lệch chuẩn Kiểu Dependency Injection: dùng inject() thay vì constructor DI';
  const edited = (p: string) => ({ ...asAddedFile(p, ''), status: 'modified' as const });

  it('ignores a style the file already had, tests, and giving up OnPush', () => {
    const base = repo({ 'a.service.ts': 'private http = inject(Http);', 'b.service.ts': 'constructor(private http: Http) {}' });
    const files = [edited('a.service.ts'), edited('b.service.ts'), asAddedFile('c.component.ts', ''), asAddedFile('d.stories.ts', '')];
    const kept = settleConsistency(
      [
        drift('a.service.ts', 'drift-di-style', DI),
        drift('b.service.ts', 'drift-di-style', DI),
        drift('c.component.ts', 'drift-change-detection', 'Lệch chuẩn Change Detection Strategy: dùng OnPush thay vì Default'),
        drift('d.stories.ts', 'drift-di-style', DI),
      ],
      files,
      base,
    );
    expect(kept.map((f) => f.filePath)).toEqual(['b.service.ts']);
  });

  it('folds many equal remarks into one that lists the files', () => {
    const many = Array.from({ length: 14 }, (_, i) => drift(`f${i}.service.ts`, 'drift-di-style', DI));
    const [one, ...rest] = listRepeats(many);
    expect(rest).toEqual([]);
    expect(one.title).toContain('(14 file)');
    expect(one.message).toContain('f11.service.ts:1');
    expect(one.message).toContain('và 2 chỗ khác');
    expect(listRepeats(many.slice(0, 3))).toHaveLength(3);
  });
});

describe('placement learned from the repository', () => {
  const place = (before: Record<string, string>, added: Record<string, string>) =>
    reviewPlacement({ files: change(before, { ...before, ...added }), rules: DEFAULT_REVIEW_RULES, runId: 'r', unitByFile: new Map(), base: repo(before) });
  const many = (n: number, path: (i: number) => string, text = '') => Object.fromEntries(Array.from({ length: n }, (_, i) => [path(i), text]));
  const app = many(40, (i) => `src/app/modules/m${i}/m${i}.component.ts`);

  it('speaks up only when nearly all files of that kind live elsewhere', () => {
    const settled = { ...app, ...many(12, (i) => `src/app/shared/pipes/p${i}.pipe.ts`) };
    const [f] = place(settled, { 'src/app/modules/m1/money.pipe.ts': 'export class MoneyPipe {}' });
    expect(f).toMatchObject({ ruleId: 'struct-unusual-folder', advisory: true });
    expect(f.message).toContain('12/12');
    expect(place(settled, { 'src/app/shared/pipes/money.pipe.ts': 'x' })).toEqual([]);
    const scattered = { ...app, ...many(12, (i) => `src/app/modules/m${i}/p${i}.pipe.ts`) };
    expect(place(scattered, { 'src/app/other/money.pipe.ts': 'x' })).toEqual([]);
    expect(place({ ...app, ...many(4, (i) => `src/app/shared/pipes/p${i}.pipe.ts`) }, { 'src/app/other/money.pipe.ts': 'x' })).toEqual([]);
  });

  it('remarks on reaching into another feature only where nobody does', () => {
    const text = "import { X } from '../m2/internal/x.service';\n";
    const [f] = place(app, { 'src/app/modules/m1/new.component.ts': text });
    expect(f).toMatchObject({ ruleId: 'struct-unusual-import', line: 1, advisory: true });
    expect(place(app, { 'src/app/modules/m1/new.component.ts': "import { X } from '../m2';\nimport { Y } from './y';\n" })).toEqual([]);
    const tangled = { ...app, ...many(10, (i) => `src/app/modules/t${i}/t.component.ts`, "import { X } from '../m2/internal/x.service';") };
    expect(place(tangled, { 'src/app/modules/m1/new.component.ts': text })).toEqual([]);
  });
});
