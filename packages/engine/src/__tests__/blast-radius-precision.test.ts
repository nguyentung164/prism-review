import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { AngularUnit } from '@prism/shared';
import { computeBlastRadius } from '../analyzer/blast-radius.js';

const tmpDirs: string[] = [];

async function makeTempRepo(files: Record<string, string>): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'prism-blast-precision-'));
  tmpDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, content, 'utf8');
  }
  return dir;
}

afterEach(async () => {
  while (tmpDirs.length > 0) {
    const d = tmpDirs.pop()!;
    await fs.rm(d, { recursive: true, force: true });
  }
});

function makeConfigUnit(id: string, filePath: string, content: string): AngularUnit {
  return {
    id,
    name: path.posix.basename(filePath),
    basePath: filePath.replace(/\.ts$/, ''),
    featureCluster: path.posix.dirname(filePath),
    kind: 'config',
    riskTier: 'medium',
    riskScore: 45,
    riskReasons: ['config modified'],
    totalAdditions: 2,
    totalDeletions: 1,
    files: [
      {
        path: filePath,
        role: 'config',
        status: 'modified',
        isBinary: false,
        isNoise: false,
        additions: 2,
        deletions: 1,
        newContent: content,
        hunks: []
      }
    ],
    blastRadius: [],
    findingCounts: {
      duplicate: 0,
      structure: 0,
      consistency: 0,
      ast: 0,
      ai: 0,
      total: 0
    }
  };
}

describe('computeBlastRadius precision for sibling basenames & HTML templates', () => {
  it('attributes callers only to the exact imported sibling file, never cross-polluting identical basenames/symbols', async () => {
    const masterConfigPath = 'src/app/modules/master/items/form-config.ts';
    const orderConfigPath = 'src/app/modules/order/cart/form-config.ts';
    const configSource = `export const FORM_CONFIG = { title: 'x' };\n`;

    const repoDir = await makeTempRepo({
      [masterConfigPath]: configSource,
      [orderConfigPath]: configSource,
      // Unrelated sibling module with its OWN local form-config.ts exporting the same symbol FORM_CONFIG
      'src/app/modules/billing/form-config.ts': configSource,
      'src/app/modules/billing/billing.component.ts': [
        `import { FORM_CONFIG } from './form-config';`,
        `export class BillingComponent { cfg = FORM_CONFIG; }`
      ].join('\n'),
      'src/app/modules/billing/billing.component.html': `<div>{{ FORM_CONFIG.title }}</div>\n`,
      // Real external caller importing ONLY order/cart/form-config
      'src/app/modules/order/checkout/checkout.component.ts': [
        `import { FORM_CONFIG } from '../cart/form-config';`,
        `export class CheckoutComponent { cfg = FORM_CONFIG; }`
      ].join('\n'),
      'src/app/modules/order/checkout/checkout.component.html': `<p>{{ FORM_CONFIG.title }}</p>\n`,
      // Broad ancestor import should not wildcard-match deep unrelated modules
      'src/app/modules/dashboard/dash.ts': [
        `import { FORM_CONFIG } from '..';`,
        `export const x = FORM_CONFIG;`
      ].join('\n')
    });

    const masterUnit = makeConfigUnit('unit-master', masterConfigPath, configSource);
    const orderUnit = makeConfigUnit('unit-order', orderConfigPath, configSource);

    const map = await computeBlastRadius(repoDir, [masterUnit, orderUnit]);

    const masterCallers = (map.get('unit-master') ?? []).map((c) => c.filePath);
    const orderCallers = (map.get('unit-order') ?? []).map((c) => c.filePath);

    // Master config has ZERO real external callers — billing and dashboard must NOT pollute it
    expect(masterCallers).toEqual([]);

    // Order config has ONLY checkout (.ts and .html) — NOT billing or dashboard
    expect(orderCallers).toContain('src/app/modules/order/checkout/checkout.component.ts');
    expect(orderCallers).toContain('src/app/modules/order/checkout/checkout.component.html');
    expect(orderCallers).not.toContain('src/app/modules/billing/billing.component.ts');
    expect(orderCallers).not.toContain('src/app/modules/billing/billing.component.html');
    expect(orderCallers).not.toContain('src/app/modules/dashboard/dash.ts');
  });

  it('loads companion .ts from disk for in-PR HTML-only edits to prevent cross-pollution', async () => {
    const masterConfigPath = 'src/app/modules/master/items/form-config.ts';
    const orderConfigPath = 'src/app/modules/order/cart/form-config.ts';
    const configSource = `export const FORM_CONFIG = { title: 'x' };\n`;

    const repoDir = await makeTempRepo({
      [masterConfigPath]: configSource,
      [orderConfigPath]: configSource,
      // Companion .ts is NOT modified in PR, only exists on disk, and imports ONLY order/cart/form-config
      'src/app/modules/order/summary/summary.component.ts': [
        `import { FORM_CONFIG } from '../cart/form-config';`,
        `export class SummaryComponent { readonly cfg = FORM_CONFIG; }`
      ].join('\n'),
      'src/app/modules/order/summary/summary.component.html': `<h1>{{ cfg.title }}</h1>\n`
    });

    const masterUnit = makeConfigUnit('unit-master', masterConfigPath, configSource);
    const orderUnit = makeConfigUnit('unit-order', orderConfigPath, configSource);
    // In-PR HTML-only unit (no companion .ts inside unit.files!)
    const htmlOnlyUnit: AngularUnit = {
      ...makeConfigUnit(
        'unit-summary-html',
        'src/app/modules/order/summary/summary.component.html',
        `<h1>{{ cfg.title }}</h1>\n`
      ),
      kind: 'component-triplet',
      files: [
        {
          path: 'src/app/modules/order/summary/summary.component.html',
          role: 'component-html',
          status: 'modified',
          isBinary: false,
          isNoise: false,
          additions: 1,
          deletions: 0,
          newContent: `<h1>{{ cfg.title }}</h1>\n`,
          hunks: []
        }
      ]
    };

    const map = await computeBlastRadius(repoDir, [masterUnit, orderUnit, htmlOnlyUnit]);
    const masterCallers = (map.get('unit-master') ?? []).map((c) => c.filePath);
    const orderCallers = (map.get('unit-order') ?? []).map((c) => c.filePath);

    expect(masterCallers).toEqual([]);
    expect(orderCallers).toContain('src/app/modules/order/summary/summary.component.html');
    expect(orderCallers).toContain('src/app/modules/order/summary/summary.component.ts');
  });

  it('enforces exact folder alias segments (@app/*) and supports @/ root alias + Angular getter/aliased forwarding', async () => {
    const rootAppConfigPath = 'src/app/form-config.ts';
    const orderConfigPath = 'src/app/modules/order/cart/form-config.ts';
    const configSource = `export const FORM_CONFIG = { title: 'x' };\n`;

    const repoDir = await makeTempRepo({
      [rootAppConfigPath]: configSource,
      [orderConfigPath]: configSource,
      // Imports `@app/form-config` -> must ONLY match `src/app/form-config.ts`, NEVER nested `modules/order/cart/form-config.ts`
      'src/app/features/home/home.component.ts': [
        `import { FORM_CONFIG as APP_CFG } from '@app/form-config';`,
        `export class HomeComponent {`,
        `  get viewCfg() { return APP_CFG; }`,
        `}`
      ].join('\n'),
      'src/app/features/home/home.component.html': `<div>{{ viewCfg.title }}</div>\n`,
      // Uses `@/` root alias pointing directly to nested order form-config
      'src/app/features/review/review.component.ts': [
        `import { FORM_CONFIG } from '@/app/modules/order/cart/form-config';`,
        `export class ReviewComponent { readonly orderCfg = FORM_CONFIG; }`
      ].join('\n'),
      'src/app/features/review/review.component.html': `<span>{{ orderCfg.title }}</span>\n`
    });

    const rootAppUnit = makeConfigUnit('unit-app-root', rootAppConfigPath, configSource);
    const orderUnit = makeConfigUnit('unit-order', orderConfigPath, configSource);

    const map = await computeBlastRadius(repoDir, [rootAppUnit, orderUnit]);
    const rootAppCallers = (map.get('unit-app-root') ?? []).map((c) => c.filePath);
    const orderCallers = (map.get('unit-order') ?? []).map((c) => c.filePath);

    expect(rootAppCallers).toContain('src/app/features/home/home.component.ts');
    expect(rootAppCallers).toContain('src/app/features/home/home.component.html');
    expect(rootAppCallers).not.toContain('src/app/features/review/review.component.ts');

    expect(orderCallers).toContain('src/app/features/review/review.component.ts');
    expect(orderCallers).toContain('src/app/features/review/review.component.html');
    expect(orderCallers).not.toContain('src/app/features/home/home.component.ts');
    expect(orderCallers).not.toContain('src/app/features/home/home.component.html');
  });
});
