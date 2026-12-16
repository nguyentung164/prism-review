#!/usr/bin/env node
/**
 * PrismReview Engine, Large-PR Stress & SQLite Scale Performance Benchmark
 *
 * Benchmarks real production code (zero mocks):
 *   1. Engine cold-start time (spawn dist/server.js -> first 200 OK /api/ping)
 *   2. Large-PR AST/Static/Semantic/Graph/Walkthrough pipeline at 500 & 2,000 files
 *   3. SQLite 100-run history latency (p50/p95 for /api/runs, /api/runs/:id, batch triage, /api/ping)
 *
 * Usage:
 *   node scripts/bench-engine.mjs [--scales=500,2000] [--db-runs=100] [--cold-runs=3] [--quick] [--no-enforce]
 */
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

function parseArgs(argv) {
  const opts = {
    scales: [500, 2000],
    dbRuns: 100,
    coldRuns: 3,
    enforce: true,
    outPath: path.join(ROOT, '.prism-cache', 'perf-reports', 'engine-bench-latest.json'),
  };
  for (const arg of argv) {
    if (arg === '--quick') {
      opts.scales = [500];
      opts.dbRuns = 50;
      opts.coldRuns = 2;
    } else if (arg === '--no-enforce') {
      opts.enforce = false;
    } else if (arg.startsWith('--scales=')) {
      opts.scales = arg
        .slice('--scales='.length)
        .split(',')
        .map((v) => Number(v.trim()))
        .filter((n) => Number.isFinite(n) && n > 0);
    } else if (arg.startsWith('--db-runs=')) {
      const n = Number(arg.slice('--db-runs='.length));
      if (Number.isFinite(n) && n > 0) opts.dbRuns = n;
    } else if (arg.startsWith('--cold-runs=')) {
      const n = Number(arg.slice('--cold-runs='.length));
      if (Number.isFinite(n) && n > 0) opts.coldRuns = n;
    } else if (arg.startsWith('--out=')) {
      opts.outPath = path.resolve(arg.slice('--out='.length));
    }
  }
  return opts;
}

function round(n, digits = 1) {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

function percentile(values, p) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function summarizeLatencies(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const avg = samples.reduce((s, v) => s + v, 0) / Math.max(1, samples.length);
  return {
    count: samples.length,
    minMs: round(sorted[0] ?? 0, 2),
    p50Ms: round(percentile(sorted, 50), 2),
    p95Ms: round(percentile(sorted, 95), 2),
    maxMs: round(sorted[sorted.length - 1] ?? 0, 2),
    avgMs: round(avg, 2),
  };
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function git(cwd, args) {
  execFileSync('git', ['-c', 'core.longpaths=true', ...args], {
    cwd,
    stdio: 'ignore',
  });
}

function createSyntheticMonorepo(repoDir, targetFiles) {
  fs.mkdirSync(repoDir, { recursive: true });
  git(repoDir, ['init', '-b', 'main']);
  git(repoDir, ['config', 'user.name', 'Prism Bench']);
  git(repoDir, ['config', 'user.email', 'bench@prism.local']);

  // Seed baseline repo files (Angular + NestJS monorepo skeleton)
  fs.writeFileSync(
    path.join(repoDir, 'package.json'),
    JSON.stringify(
      {
        name: `prism-bench-${targetFiles}`,
        private: true,
        dependencies: {
          '@angular/core': '^19.0.0',
          rxjs: '^7.8.0',
          '@nestjs/common': '^10.0.0',
        },
      },
      null,
      2,
    ),
  );
  fs.mkdirSync(path.join(repoDir, 'src', 'shared', 'services'), { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, 'src', 'shared', 'services', 'api-client.service.ts'),
    [
      `import { Injectable } from '@angular/core';`,
      `import { Observable, of } from 'rxjs';`,
      `@Injectable({ providedIn: 'root' })`,
      `export class ApiClientService {`,
      `  get<T>(url: string): Observable<T> { return of({} as T); }`,
      `  post<T>(url: string, body: unknown): Observable<T> { return of(body as T); }`,
      `}`,
      '',
    ].join('\n'),
  );
  fs.mkdirSync(path.join(repoDir, 'src', 'shared', 'constants'), { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, 'src', 'shared', 'constants', 'order-status.const.ts'),
    `export const ORDER_STATUSES = ['DRAFT', 'PENDING', 'PAID', 'CANCELLED'] as const;\n`,
  );

  git(repoDir, ['add', '.']);
  git(repoDir, ['commit', '-m', 'chore: initial baseline']);
  git(repoDir, ['checkout', '-b', 'feat/mega-pr']);

  const features = ['orders', 'billing', 'inventory', 'customers', 'shipping', 'analytics', 'admin', 'catalog'];
  let created = 0;
  let idx = 0;

  while (created < targetFiles) {
    const feature = features[idx % features.length];
    const modIndex = Math.floor(idx / features.length);
    const compName = `${feature}-item-${modIndex}`;
    const className = `${feature[0].toUpperCase()}${feature.slice(1)}Item${modIndex}Component`;
    const isBuggy = idx % 10 === 0;
    const isBackend = idx % 7 === 0;

    if (isBackend) {
      const beDir = path.join(repoDir, 'backend', 'src', feature);
      fs.mkdirSync(beDir, { recursive: true });
      const filePath = path.join(beDir, `${compName}.controller.ts`);
      const body = isBuggy
        ? [
            `import { Controller, Post, Body } from '@nestjs/common';`,
            `@Controller('${feature}/${modIndex}')`,
            `export class ${className}Controller {`,
            `  @Post()`,
            `  create(@Body() payload: any) {`,
            `    return { ok: true, id: payload.id };`,
            `  }`,
            `}`,
            '',
          ].join('\n')
        : [
            `import { Controller, Get, Param } from '@nestjs/common';`,
            `@Controller('${feature}/${modIndex}')`,
            `export class ${className}Controller {`,
            `  @Get(':id')`,
            `  findOne(@Param('id') id: string) {`,
            `    return { ok: true, id };`,
            `  }`,
            `}`,
            '',
          ].join('\n');
      fs.writeFileSync(filePath, body);
      created += 1;
      idx += 1;
      continue;
    }

    const compDir = path.join(repoDir, 'src', 'app', 'features', feature, 'components', compName);
    fs.mkdirSync(compDir, { recursive: true });

    // 1. Component .ts
    const tsContent = isBuggy
      ? [
          `import { Component, OnInit, inject } from '@angular/core';`,
          `import { ApiClientService } from '../../../../shared/services/api-client.service';`,
          `@Component({ selector: 'app-${compName}', templateUrl: './${compName}.component.html' })`,
          `export class ${className} implements OnInit {`,
          `  private readonly api = inject(ApiClientService);`,
          `  data: any = null;`,
          `  items: Array<{ id: string; label: string }> = [];`,
          `  ngOnInit(): void {`,
          `    this.api.get('/api/${feature}/${modIndex}').subscribe((res: any) => {`,
          `      this.data = res;`,
          `    });`,
          `  }`,
          `  formatLabel(item: { label: string }): string { return item.label.toUpperCase(); }`,
          `}`,
          '',
        ].join('\n')
      : [
          `import { ChangeDetectionStrategy, Component, DestroyRef, OnInit, inject, signal } from '@angular/core';`,
          `import { takeUntilDestroyed } from '@angular/core/rxjs-interop';`,
          `import { ApiClientService } from '../../../../shared/services/api-client.service';`,
          `@Component({`,
          `  selector: 'app-${compName}',`,
          `  standalone: true,`,
          `  changeDetection: ChangeDetectionStrategy.OnPush,`,
          `  templateUrl: './${compName}.component.html',`,
          `})`,
          `export class ${className} implements OnInit {`,
          `  private readonly api = inject(ApiClientService);`,
          `  private readonly destroyRef = inject(DestroyRef);`,
          `  readonly items = signal<Array<{ id: string; label: string }>>([]);`,
          `  ngOnInit(): void {`,
          `    this.api.get<Array<{ id: string; label: string }>>('/api/${feature}/${modIndex}')`,
          `      .pipe(takeUntilDestroyed(this.destroyRef))`,
          `      .subscribe((res) => this.items.set(res));`,
          `  }`,
          `}`,
          '',
        ].join('\n');
    fs.writeFileSync(path.join(compDir, `${compName}.component.ts`), tsContent);
    created += 1;

    // 2. Component .html
    if (created < targetFiles) {
      const htmlContent = isBuggy
        ? `<section>\n  <div [innerHTML]="data?.html"></div>\n  @for (item of items; track $index) {\n    <span>{{ formatLabel(item) }}</span>\n  }\n</section>\n`
        : `<section class="card">\n  @for (item of items(); track item.id) {\n    <span>{{ item.label }}</span>\n  }\n</section>\n`;
      fs.writeFileSync(path.join(compDir, `${compName}.component.html`), htmlContent);
      created += 1;
    }

    // 3. Companion spec or style (noise mix)
    if (created < targetFiles && idx % 2 === 0) {
      fs.writeFileSync(
        path.join(compDir, `${compName}.component.spec.ts`),
        `describe('${className}', () => {\n  it('creates', () => { expect(true).toBe(true); });\n});\n`,
      );
      created += 1;
    } else if (created < targetFiles && idx % 3 === 0) {
      fs.writeFileSync(
        path.join(compDir, `${compName}.component.scss`),
        isBuggy ? `.card { color: #ff0044; padding: 12px; }\n` : `.card { color: var(--text-primary); padding: 12px; }\n`,
      );
      created += 1;
    }

    idx += 1;
  }

  git(repoDir, ['add', '.']);
  git(repoDir, ['commit', '-m', `feat: mega PR with ${created} files`]);
  return created;
}

async function benchmarkColdStart(runs, tmpRoot) {
  const serverEntry = path.join(ROOT, 'packages', 'engine', 'dist', 'server.js');
  if (!fs.existsSync(serverEntry)) {
    throw new Error(`Engine dist missing at ${serverEntry}. Run "pnpm build" first.`);
  }

  const samples = [];
  for (let i = 0; i < runs; i++) {
    const port = await getFreePort();
    const dbPath = path.join(tmpRoot, `cold-${i}.db`);
    const token = `bench-cold-${i}`;
    const start = performance.now();
    const child = spawn(process.execPath, [serverEntry], {
      cwd: tmpRoot,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        NODE_NO_WARNINGS: '1',
        PRISM_PORT: String(port),
        PRISM_DB_PATH: dbPath,
        PRISM_ENGINE_TOKEN: token,
      },
    });

    try {
      const deadline = Date.now() + 15_000;
      let ready = false;
      while (Date.now() < deadline) {
        try {
          const res = await fetch(`http://127.0.0.1:${port}/api/ping`);
          if (res.ok) {
            ready = true;
            break;
          }
        } catch {
          // still booting
        }
        await new Promise((r) => setTimeout(r, 15));
      }
      if (!ready) {
        throw new Error(`Engine cold-start #${i + 1} timed out after 15s`);
      }
      samples.push(performance.now() - start);
    } finally {
      child.kill('SIGTERM');
      await new Promise((resolve) => {
        const t = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            // ignore
          }
          resolve();
        }, 3000);
        child.once('exit', () => {
          clearTimeout(t);
          resolve();
        });
      });
    }
  }
  return summarizeLatencies(samples);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const engineMod = await import(pathToFileURL(path.join(ROOT, 'packages', 'engine', 'dist', 'index.js')).href);
  const { PrismDatabase, ReviewPipelineManager, startServer } = engineMod;

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'prism-engine-bench-'));
  const report = {
    timestamp: new Date().toISOString(),
    nodeVersion: process.version,
    platform: `${process.platform}-${process.arch}`,
    cpus: os.cpus().length,
    totalMemGb: round(os.totalmem() / 1024 ** 3, 1),
    coldStart: null,
    pipelineScales: [],
    sqliteScale: null,
    budgets: [],
    passed: true,
  };

  console.log(`\n[bench-engine] PrismReview Performance & Stress Benchmark (${report.platform}, ${report.cpus} CPUs, Node ${report.nodeVersion})`);
  console.log(`[bench-engine] Scales: ${opts.scales.join(', ')} files | SQLite history: ${opts.dbRuns} runs | Cold starts: ${opts.coldRuns}\n`);

  try {
    // 1. Cold-Start Benchmark
    console.log('[bench-engine] 1/3 Measuring engine cold-start latency...');
    report.coldStart = await benchmarkColdStart(opts.coldRuns, tmpRoot);
    console.log(
      `  -> Cold start: p50=${report.coldStart.p50Ms}ms, max=${report.coldStart.maxMs}ms (${report.coldStart.count} runs)`,
    );

    // 2. Large-PR Pipeline Stress Benchmarks
    console.log('\n[bench-engine] 2/3 Running Large-PR pipeline stress benchmarks...');
    let seedRunForSqlite = null;

    for (const targetFiles of opts.scales) {
      const repoDir = path.join(tmpRoot, `repo-${targetFiles}`);
      const genStart = performance.now();
      const actualFiles = createSyntheticMonorepo(repoDir, targetFiles);
      const genMs = round(performance.now() - genStart, 1);

      const dbPath = path.join(tmpRoot, `bench-${targetFiles}.db`);
      const db = new PrismDatabase(dbPath);
      const pipeline = new ReviewPipelineManager(db);

      const stageTimings = {};
      let lastStage = 'init';
      let lastStageAt = performance.now();

      pipeline.on('progress', (evt) => {
        const now = performance.now();
        if (evt.stage && evt.stage !== lastStage) {
          stageTimings[lastStage] = round((stageTimings[lastStage] ?? 0) + (now - lastStageAt), 1);
          lastStage = evt.stage;
          lastStageAt = now;
        }
      });

      const memBefore = process.memoryUsage();
      let peakRssBytes = memBefore.rss;
      let peakHeapBytes = memBefore.heapUsed;
      const memTimer = setInterval(() => {
        const m = process.memoryUsage();
        if (m.rss > peakRssBytes) peakRssBytes = m.rss;
        if (m.heapUsed > peakHeapBytes) peakHeapBytes = m.heapUsed;
      }, 40);

      const scanStart = performance.now();
      const { runId } = await pipeline.startReview({
        repoPath: repoDir,
        baseRef: 'main',
        headRef: 'feat/mega-pr',
        provider: 'ast-only',
        smartScope: true,
      });

      const completedRun = await new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error(`Scan ${targetFiles} files timed out after 180s`)), 180_000);
        const check = () => {
          const r = db.getRun(runId);
          if (r && (r.status === 'completed' || r.status === 'failed')) {
            clearTimeout(timeout);
            resolve(r);
          } else {
            setTimeout(check, 50);
          }
        };
        check();
      });

      const totalPipelineMs = round(performance.now() - scanStart, 1);
      stageTimings[lastStage] = round((stageTimings[lastStage] ?? 0) + (performance.now() - lastStageAt), 1);
      clearInterval(memTimer);

      if (completedRun.status !== 'completed') {
        throw new Error(`Pipeline failed at ${targetFiles} files: ${completedRun.error ?? 'unknown error'}`);
      }

      // Measure HTTP GET /api/runs/:id latency & payload size
      const token = `bench-scale-${targetFiles}`;
      const srv = await startServer(0, db, { authToken: token });
      let httpGetRunMs = 0;
      let httpGetRunPayloadKb = 0;
      try {
        const t0 = performance.now();
        const res = await fetch(`${srv.url}/api/runs/${encodeURIComponent(runId)}`, {
          headers: { 'X-Prism-Token': token },
        });
        const text = await res.text();
        httpGetRunMs = round(performance.now() - t0, 2);
        httpGetRunPayloadKb = round(Buffer.byteLength(text, 'utf8') / 1024, 1);
      } finally {
        await srv.close();
      }

      const dbStat = fs.existsSync(dbPath) ? fs.statSync(dbPath) : { size: 0 };
      const scaleResult = {
        targetFiles,
        actualFiles,
        repoGenMs: genMs,
        totalPipelineMs,
        filesPerSec: round((actualFiles / totalPipelineMs) * 1000, 1),
        logicalUnits: completedRun.summary.logicalUnits,
        noiseFilesCollapsed: completedRun.summary.noiseFilesCollapsed,
        findingsCount: completedRun.findings.length,
        peakRssMb: round(peakRssBytes / 1024 ** 2, 1),
        peakHeapMb: round(peakHeapBytes / 1024 ** 2, 1),
        rssDeltaMb: round((peakRssBytes - memBefore.rss) / 1024 ** 2, 1),
        httpGetRunMs,
        httpGetRunPayloadKb,
        dbSizeMb: round(dbStat.size / 1024 ** 2, 2),
        stageTimingsMs: stageTimings,
      };
      report.pipelineScales.push(scaleResult);

      console.log(
        `  -> ${actualFiles} files: ${totalPipelineMs}ms (${scaleResult.filesPerSec} files/s) | units=${scaleResult.logicalUnits} | findings=${scaleResult.findingsCount} | peakRSS=${scaleResult.peakRssMb}MB | HTTP=${httpGetRunMs}ms (${httpGetRunPayloadKb}KB)`,
      );

      if (!seedRunForSqlite) {
        seedRunForSqlite = structuredClone(completedRun);
      }
      db.close();
    }

    // 3. SQLite Scale Benchmark (100 persisted runs)
    console.log(`\n[bench-engine] 3/3 Seeding SQLite with ${opts.dbRuns} persisted runs & measuring query SLAs...`);
    const sqliteDbPath = path.join(tmpRoot, 'sqlite-scale.db');
    const scaleDb = new PrismDatabase(sqliteDbPath);
    const seedStart = performance.now();
    const seededIds = [];
    for (let i = 0; i < opts.dbRuns; i++) {
      const id = `run-bench-${String(i).padStart(4, '0')}`;
      const cloned = {
        ...seedRunForSqlite,
        id,
        startedAt: new Date(Date.now() - (opts.dbRuns - i) * 60_000).toISOString(),
        completedAt: new Date(Date.now() - (opts.dbRuns - i) * 60_000 + 4_000).toISOString(),
        findings: seedRunForSqlite.findings.map((f, fi) => ({
          ...f,
          id: `${id}-f-${fi}`,
          runId: id,
        })),
      };
      scaleDb.saveRun(cloned);
      seededIds.push(id);
    }
    const seedMs = round(performance.now() - seedStart, 1);

    const scaleToken = 'bench-sqlite-token';
    const srv = await startServer(0, scaleDb, { authToken: scaleToken });
    const headers = { 'X-Prism-Token': scaleToken, 'Content-Type': 'application/json' };

    const pingSamples = [];
    const listRunsSamples = [];
    const getRunSamples = [];
    const batchTriageSamples = [];
    let listRunsPayloadKb = 0;

    try {
      // Warmup
      await fetch(`${srv.url}/api/ping`);
      await fetch(`${srv.url}/api/runs`, { headers });

      const iterations = 20;
      for (let i = 0; i < iterations; i++) {
        const tPing = performance.now();
        const rPing = await fetch(`${srv.url}/api/ping`);
        if (!rPing.ok) throw new Error(`/api/ping failed: ${rPing.status}`);
        await rPing.text();
        pingSamples.push(performance.now() - tPing);

        const tList = performance.now();
        const rList = await fetch(`${srv.url}/api/runs`, { headers });
        if (!rList.ok) throw new Error(`/api/runs failed: ${rList.status}`);
        const listTxt = await rList.text();
        listRunsSamples.push(performance.now() - tList);
        if (i === 0) listRunsPayloadKb = round(Buffer.byteLength(listTxt, 'utf8') / 1024, 1);

        const targetId = seededIds[(i * 7) % seededIds.length];
        const tGet = performance.now();
        const rGet = await fetch(`${srv.url}/api/runs/${encodeURIComponent(targetId)}`, { headers });
        if (!rGet.ok) throw new Error(`/api/runs/${targetId} failed: ${rGet.status}`);
        await rGet.text();
        getRunSamples.push(performance.now() - tGet);

        const targetRun = scaleDb.getRun(targetId);
        const batchFindings = targetRun.findings.slice(0, 25).map((f) => ({
          findingId: f.id,
          decision: i % 2 === 0 ? 'accepted' : 'dismissed',
        }));
        const tBatch = performance.now();
        const rBatch = await fetch(`${srv.url}/api/runs/${encodeURIComponent(targetId)}/findings/batch`, {
          method: 'PATCH',
          headers,
          body: JSON.stringify({ updates: batchFindings }),
        });
        if (!rBatch.ok) throw new Error(`batch triage failed: ${rBatch.status}`);
        await rBatch.text();
        batchTriageSamples.push(performance.now() - tBatch);
      }
    } finally {
      await srv.close();
    }

    const dbBytes = fs.existsSync(sqliteDbPath) ? fs.statSync(sqliteDbPath).size : 0;
    const walBytes = fs.existsSync(`${sqliteDbPath}-wal`) ? fs.statSync(`${sqliteDbPath}-wal`).size : 0;
    scaleDb.close();

    report.sqliteScale = {
      runsCount: opts.dbRuns,
      seedMs,
      dbSizeMb: round((dbBytes + walBytes) / 1024 ** 2, 2),
      listRunsPayloadKb,
      ping: summarizeLatencies(pingSamples),
      listRuns: summarizeLatencies(listRunsSamples),
      getRun: summarizeLatencies(getRunSamples),
      batchTriage25: summarizeLatencies(batchTriageSamples),
    };

    console.log(
      `  -> DB size=${report.sqliteScale.dbSizeMb}MB (seeded ${opts.dbRuns} runs in ${seedMs}ms)`,
    );
    console.log(
      `  -> /api/ping p95=${report.sqliteScale.ping.p95Ms}ms | /api/runs p95=${report.sqliteScale.listRuns.p95Ms}ms (${listRunsPayloadKb}KB) | /api/runs/:id p95=${report.sqliteScale.getRun.p95Ms}ms | batch-25 p95=${report.sqliteScale.batchTriage25.p95Ms}ms`,
    );

    // 4. Evaluate SLA Performance Budgets
    const checkBudget = (name, actual, limit, unit) => {
      const ok = actual <= limit;
      if (!ok) report.passed = false;
      report.budgets.push({ name, actual, limit, unit, ok });
    };

    checkBudget('Engine cold-start p50', report.coldStart.p50Ms, 2500, 'ms');
    const scale500 = report.pipelineScales.find((s) => s.targetFiles === 500);
    if (scale500) {
      checkBudget('500-file PR pipeline time', scale500.totalPipelineMs, 25_000, 'ms');
      checkBudget('500-file PR peak RSS', scale500.peakRssMb, 1200, 'MB');
    }
    const scale2000 = report.pipelineScales.find((s) => s.targetFiles === 2000);
    if (scale2000) {
      checkBudget('2000-file PR pipeline time', scale2000.totalPipelineMs, 90_000, 'ms');
      checkBudget('2000-file PR peak RSS', scale2000.peakRssMb, 1800, 'MB');
    }
    checkBudget('SQLite 100-run /api/ping p95', report.sqliteScale.ping.p95Ms, 50, 'ms');
    checkBudget('SQLite 100-run /api/runs p95', report.sqliteScale.listRuns.p95Ms, 150, 'ms');
    checkBudget('SQLite 100-run /api/runs/:id p95', report.sqliteScale.getRun.p95Ms, 200, 'ms');
    checkBudget('SQLite 100-run batch triage (25) p95', report.sqliteScale.batchTriage25.p95Ms, 200, 'ms');

    console.log('\n[bench-engine] SLA Budget Summary:');
    for (const b of report.budgets) {
      console.log(`  ${b.ok ? 'PASS' : 'FAIL'}  ${b.name}: ${b.actual}${b.unit} (budget <= ${b.limit}${b.unit})`);
    }

    fs.mkdirSync(path.dirname(opts.outPath), { recursive: true });
    fs.writeFileSync(opts.outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf-8');
    console.log(`\n[bench-engine] Report written to ${opts.outPath}`);

    if (opts.enforce && !report.passed) {
      process.exitCode = 1;
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('[bench-engine] FATAL:', err);
  process.exit(1);
});
