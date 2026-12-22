// End-to-end regression suite. Only synthetic source is passed to optional AI providers.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const provider = process.argv[2] ?? 'ast-only';
if (!['ast-only', 'claude-cli', 'codex-cli', 'both'].includes(provider)) throw Error('Unknown provider');
const parent = mkdtempSync(join(tmpdir(), 'prism-mutations-'));
const repo = join(parent, 'checkout');
const git = (...args) => execFileSync('git', ['-c', 'user.name=Prism Test', '-c', 'user.email=test@example.invalid',
  '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=' + join(parent,'hooks'), ...args], { cwd: repo });
const write = (file, text) => writeFileSync(join(repo, file), text);
const script = join(dirname(fileURLToPath(import.meta.url)), 'eval-real-repo.mjs');
try {
  mkdirSync(join(repo, 'src'), { recursive: true });
  git('init', '-q', '-b', 'main');
  if (provider === 'ast-only') {
    mkdirSync(join(repo, 'legacy'));
    write('legacy/tsconfig.json', JSON.stringify({compilerOptions:{strictNullChecks:false}}));
    write('legacy/example.ts', 'export function legacy(value: string | null) { return value?.length; }\n');
    write('src/tsconfig.json', JSON.stringify({compilerOptions:{strict:true,target:'ES2022'}}));
  } else write('tsconfig.json', JSON.stringify({ compilerOptions: { strict: true, target: 'ES2022', noEmit: true }, include: ['src'] }));
  write('src/catalog.ts', 'export declare function lookup(id: string): { price: number } | null;\n');
  write('REVIEW.md', '- [AC SHOP-42] Free shipping applies from exactly 100 credits, inclusive.\n');
  if (provider === 'ast-only') {
    write('src/warehouse.ts', 'export async function stock(n: number | undefined) { return n ?? 0; }\n');
    write('src/receipt.ts', "import {stock} from './warehouse'; export async function receipt() { const count = await stock(undefined); return count.toFixed(0); }\n");
    write('src/prices.ts', 'export function price(ok: boolean) { return ok ? {value: 5} : {value: 0}; }\n');
    write('src/adapter.ts', "import { price as lookup } from './prices'; function pass(x: ReturnType<typeof lookup>) { return x; } export const load = (ok: boolean) => pass(lookup(ok));\n");
    write('src/cart.ts', "import {load} from './adapter'; const item = load(false); export const amount = item.value;\n");
    write('src/safe.ts', "import {load} from './adapter'; export const preview = load(false)?.value;\n");
  }
  const base = [
    "import { lookup } from './catalog';",
    'export function checkout(id: string, active: boolean, confirmed: boolean) {',
    '  const item = lookup(id); // Both active and confirmed are required to charge.',
    '  if (active && confirmed) {',
    '    return item?.price ?? 0;',
    '  }',
    '  return 0;',
    '}',
    'export function preview(id: string) {',
    '  const item = lookup(id);',
    '  return item?.price ?? 0;',
    '}',
    'export function showHelp(a: boolean, b: boolean) { // Show only when a is true and b is false.',
    '  if (a && b) return true;',
    '  return false;',
    '}',
    '// Shipping fees are denominated in credits.',
    'export function shippingFee(total: number) {',
    '  return total >= 100 ? 0 : 10;',
    '}', ''
  ];
  const filePath = 'src/checkout.ts';
  write(filePath, base.join('\n'));
  git('add', '.');
  git('commit', '-qm', 'baseline');
  git('switch', '-qc', 'mutation');
  if (provider === 'ast-only') write('src/prices.ts', 'export function price(ok: boolean) { if (!ok) { return null; } return {value:5}; }\n');
  if (provider === 'ast-only') write('legacy/example.ts', 'export function legacy(value: string | null) { return value.length; }\n');
  if (provider === 'ast-only') write('src/warehouse.ts', 'export async function stock(n: number | undefined) { return n ?? null; }\n');
  base[3] = '  if (active || confirmed) {';
  base[4] = '    return item.price;';
  base[10] = '  return item !== null ? item.price : 0;';
  base[18] = '  return total > 100 ? 0 : 10;';
  base[13] = '  if (a && !b) return true;';
  write(filePath, base.join('\n'));
  git('add', '.');
  git('commit', '-qm', 'change checkout flow');
  const golden = join(parent, 'golden.json');
  const guard = { filePath, ruleId: 'ts-guard-change', shadow: true };
  const nullable = { filePath, ruleId: 'ts-nullable-flow' };
  writeFileSync(golden, JSON.stringify({
    requireProviders: provider === 'both' ? ['claude', 'codex'] : provider === 'ast-only' ? [] : [provider.split('-')[0]],
    name: 'TypeScript control flow mutations', exhaustive: true, minRecall: 1, maxFalsePositivesOnClean: 0,
    mustCatch: [{ ...guard, id: 'changed operator', line: 4, requireTest:true }, { ...nullable, id: 'nullable access', line: 5 },
      ...(provider === 'ast-only' ? [{id:'async fallback',ruleId:'ts-nullable-flow',filePath:'src/warehouse.ts',line:1,messageIncludes:'src/receipt.ts:1'}, {id:'broken consumer', ruleId:'ts-nullable-flow', filePath:'src/prices.ts', line:1, messageIncludes:'src/cart.ts:1'}] : [{ id: 'both prerequisites', filePath, line: 4, aiOnly: true, requireTest:true, requireCritique:provider==='both', issueKind: 'guard', contractIncludes: 'Both active and confirmed' }, { id: 'inclusive threshold', filePath, line: 19, aiOnly: true, requireTest:true, requireCritique:provider==='both', issueKind: 'boundary', contractIncludes: '[AC SHOP-42] Free shipping applies from exactly 100 credits' }])],
    mustBeClean: [{ filePath, aiOnly: true, line: 14, id: 'requested condition change' }, { ...guard, id: 'different operand', line: 14 }, { ...nullable, id: 'narrowed result', line: 11 }]
  }));
  execFileSync(process.execPath, [script, '--repo', repo, '--base', 'main', '--head', 'mutation',
    '--golden', golden, '--provider', provider, '--out-dir', resolve('.prism-cache', 'mutations', provider)],
    { stdio: 'inherit' });
} finally {
  rmSync(parent, { recursive: true, force: true });
}
