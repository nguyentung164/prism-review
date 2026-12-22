#!/usr/bin/env node
/**
 * PrismReview Real-World Repository & Golden Ground-Truth Evaluation Harness
 *
 * Runs the real PrismReview pipeline against:
 *   - Built-in golden 128-file Angular benchmark repo (`--repo demo`) with automated
 *     Precision / Recall / F1 / False-Positive scoring against planted ground truth
 *   - Any real local Git repository (`--repo /path/to/repo`) with `--base`/`--head`,
 *     `--pr <number>`, or `--working-tree`, and optional real AI providers
 *     (`ast-only`, `claude-cli`, `codex-cli`, `dual`) + custom `--golden <spec.json>`
 *
 * Usage:
 *   node scripts/eval-real-repo.mjs --repo demo [--provider ast-only]
 *   node scripts/eval-real-repo.mjs --repo /path/to/repo --base dev --head HEAD --provider ast-only
 *   node scripts/eval-real-repo.mjs --repo /path/to/repo --pr 123 --provider claude-cli --claude-model sonnet
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

function parseArgs(argv) {
  const opts = {
    repo: 'demo',
    baseRef: undefined,
    headRef: undefined,
    prNumber: undefined,
    workingTree: false,
    provider: 'ast-only',
    claudeModel: undefined,
    codexModel: undefined,
    goldenPath: undefined,
    outDir: path.join(ROOT, '.prism-cache', 'perf-reports'),
    enforce: true,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => argv[++i];
    if (arg === '--benchmark-details') opts.details = true;
    else if (arg === '--smart-scope') opts.smartScope = true;
    else if (arg === '--repo') opts.repo = next();
    else if (arg.startsWith('--repo=')) opts.repo = arg.slice('--repo='.length);
    else if (arg === '--base') opts.baseRef = next();
    else if (arg.startsWith('--base=')) opts.baseRef = arg.slice('--base='.length);
    else if (arg === '--head') opts.headRef = next();
    else if (arg.startsWith('--head=')) opts.headRef = arg.slice('--head='.length);
    else if (arg === '--pr') opts.prNumber = Number(next());
    else if (arg.startsWith('--pr=')) opts.prNumber = Number(arg.slice('--pr='.length));
    else if (arg === '--working-tree') opts.workingTree = true;
    else if (arg === '--provider') opts.provider = next();
    else if (arg.startsWith('--provider=')) opts.provider = arg.slice('--provider='.length);
    else if (arg === '--claude-model') opts.claudeModel = next();
    else if (arg.startsWith('--claude-model=')) opts.claudeModel = arg.slice('--claude-model='.length);
    else if (arg === '--codex-model') opts.codexModel = next();
    else if (arg.startsWith('--codex-model=')) opts.codexModel = arg.slice('--codex-model='.length);
    else if (arg === '--golden') opts.goldenPath = path.resolve(next());
    else if (arg.startsWith('--golden=')) opts.goldenPath = path.resolve(arg.slice('--golden='.length));
    else if (arg === '--out-dir') opts.outDir = path.resolve(next());
    else if (arg.startsWith('--out-dir=')) opts.outDir = path.resolve(arg.slice('--out-dir='.length));
    else if (arg === '--no-enforce') opts.enforce = false;
  }
  return opts;
}

function round(n, digits = 2) {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

/**
 * Built-in Golden Ground-Truth spec for the 128-file Angular Demo PR.
 * Every `mustCatch` item represents a real planted defect; every `mustBeClean`
 * item represents a verified clean component/rule pair that must have 0 false positives.
 */
const DEMO_GOLDEN_SPEC = {
  name: 'PrismReview 128-file Angular Demo Golden Set',
  minRecall: 1.0,
  maxFalsePositivesOnClean: 0,
  mustCatch: [
    { id: 'scattered-constants', ruleId: 'struct-scattered-constants' },
    { id: 'cross-feature-import', ruleId: 'struct-cross-feature-import' },
    { id: 'rxjs-subscribe-leak', ruleId: 'ng-rxjs-subscribe-leak' },
    { id: 'nested-subscribe', ruleId: 'ng-nested-subscribe' },
    { id: 'missing-onpush', ruleId: 'ng-missing-onpush' },
    { id: 'component-direct-http', ruleId: 'ng-component-direct-http' },
    { id: 'template-method-call', ruleId: 'ng-template-method-call' },
    { id: 'for-missing-track', ruleId: 'ng-for-missing-track' },
    { id: 'xss-innerhtml', ruleId: 'ng-xss-innerhtml' },
    { id: 'ts-explicit-any', ruleId: 'ts-explicit-any-or-ignore' },
    { id: 'scss-hardcoded-hex', ruleId: 'scss-hardcoded-hex' },
    { id: 'effect-signal-write', ruleId: 'ng-effect-signal-write' },
    { id: 'unused-export', ruleId: 'hygiene-unused-export', titleIncludes: 'legacyUnusedCrmScore' },
    { id: 'circular-dependency', ruleId: 'hygiene-circular-dependency', fileIncludes: 'crm-' },
  ],
  mustBeClean: [
    {
      id: 'clean-billing-address-rxjs',
      fileIncludes: 'features/checkout/components/billing-address-form/',
      ruleId: 'ng-rxjs-subscribe-leak',
    },
    {
      id: 'clean-billing-address-xss',
      fileIncludes: 'features/checkout/components/billing-address-form/',
      ruleId: 'ng-xss-innerhtml',
    },
  ],
};

function evaluateGolden(run, spec) {
  const mustCatch = spec.mustCatch ?? [];
  const mustBeClean = spec.mustBeClean ?? [];
  const matches = (item, f) =>
    (item.shadow ?? false) === Boolean(f.shadow) &&
    (!item.ruleId || item.ruleId === f.ruleId) &&
    (!item.source || item.source === f.source) &&
    (!item.requireCritique || !!f.crossExam) &&
    (!item.requireTest || !!f.conditionTest) &&
    (!item.issueKind || item.issueKind === f.issueKind) &&
    (!item.contractIncludes || f.contractQuote?.includes(item.contractIncludes)) &&
    (!item.aiOnly || ['claude-cli', 'codex-cli'].includes(f.source)) &&
    (!item.filePath || item.filePath === f.filePath) &&
    (!item.fileIncludes || f.filePath.includes(item.fileIncludes)) &&
    (!item.messageIncludes || f.message.includes(item.messageIncludes)) &&
    (!item.titleIncludes || f.title.includes(item.titleIncludes)) &&
    (item.line == null || f.line === item.line);

  // Each finding can support at most one expected defect, even for overlapping labels.
  const owners = new Map();
  function assign(item, visited) {
    for (const f of run.findings) {
      if (visited.has(f) || !matches(item, f)) continue;
      visited.add(f);
      if (!owners.has(f) || assign(owners.get(f), visited)) {
        owners.set(f, item);
        return true;
      }
    }
    return false;
  }
  const missed = mustCatch.filter(item => !assign(item, new Set()));
  const matched = [...owners.values()];
  const falsePositives = [];
  for (const f of run.findings) {
    const clean = mustBeClean.find(item => matches(item, f));
    if (clean || (spec.exhaustive && !owners.has(f))) falsePositives.push({ checkId: clean?.id ?? 'unexpected', ruleId: f.ruleId, filePath: f.filePath,
      line: f.line, title: f.title });
  }

  const tp = matched.length;
  const fn = missed.length;
  const fp = falsePositives.length;
  const recall = tp + fn > 0 ? round(tp / (tp + fn), 4) : 1;
  const precisionOnChecked = tp + fp > 0 ? round(tp / (tp + fp), 4) : (fn ? 0 : 1);
  const f1 =
    precisionOnChecked + recall > 0
      ? round((2 * precisionOnChecked * recall) / (precisionOnChecked + recall), 4)
      : 0;

  const missingProviders = (spec.requireProviders ?? []).filter(provider =>
    !(run.aiUsage?.byProvider?.[provider]?.batches > 0));
  const missingControls = mustBeClean.filter(item => item.filePath && item.line != null &&
    !run.units.some(unit => unit.files.some(file => file.path === item.filePath && !file.isNoise &&
      file.hunks.some(h => h.lines.some(line => line.type === 'add' && line.newLineNumber === item.line)))));
  const passed =
    !missingControls.length &&
    !run.compilerCheck?.error &&
    !missingProviders.length &&
    (run.aiUsage?.liveBatches ?? 0) >= (spec.requireProviders?.length ?? 0) &&
    !run.astWarnings?.length &&
    recall >= (spec.minRecall ?? 0.9) &&
    fp <= (spec.maxFalsePositivesOnClean ?? 0);

  return {
    specName: spec.name ?? 'Custom Golden Spec',
    missingProviders,
    missingControls,
    totalMustCatch: mustCatch.length,
    totalCleanChecks: mustBeClean.length,
    unscoredFindings: run.findings.length - tp - fp,
    matchedCount: tp,
    missed,
    falsePositiveCount: fp,
    falsePositives,
    recall: tp + fn ? recall : null,
    precisionOnChecked: tp + fp ? precisionOnChecked : null,
    f1: tp + fn && tp + fp ? f1 : null,
    passed,
  };
}

function renderMarkdownSummary(report) {
  const lines = [
    `# PrismReview Real-World Evaluation Report`,
    ``,
    `- **Repository**: \`${report.repoName}\` (\`${report.repoPath}\`)`,
    `- **Scope**: \`${report.scopeLabel}\``,
    `- **Provider**: \`${report.provider}\``,
    `- **Duration**: **${report.durationMs}ms** (${report.filesPerSec} files/s) | **Peak RSS**: ${report.peakRssMb} MB`,
    `- **Files / Units / Noise collapsed**: ${report.summary.totalFiles} files -> ${report.summary.logicalUnits} reviewable units (${report.summary.noiseFilesCollapsed} noise collapsed)`,
    `- **Findings**: ${report.findingsTotal} total (Critical: ${report.summary.countsBySeverity.critical}, High: ${report.summary.countsBySeverity.high}, Medium: ${report.summary.countsBySeverity.medium}, Low: ${report.summary.countsBySeverity.low})`,
    `- **Findings by source**: ${Object.entries(report.findingsBySource).map(([k, v]) => `${k}=${v}`).join(', ') || 'none'}`,
  ];

  if (report.aiUsage?.liveBatches > 0) {
    lines.push(
      `- **AI Usage**: ${report.aiUsage.liveBatches} calls | ${report.aiUsage.inputTokens} in / ${report.aiUsage.outputTokens} out / ${report.aiUsage.cacheReadTokens} cache-read | Est. cost: $${report.aiUsage.costUsd}`,
    );
  }

  if (report.astWarnings?.length) lines.push('Incomplete static analysis', ...report.astWarnings);
  if (report.golden) {
    const percent = value => value == null ? "N/A" : (value * 100).toFixed(1) + "%";
    lines.push(
      ``,
      `## Golden Ground-Truth Score (${report.golden.passed ? 'PASS' : 'FAIL'})`,
      `- **Recall**: ${percent(report.golden.recall)} (${report.golden.matchedCount}/${report.golden.totalMustCatch})`,
      `- **Precision (on checked targets)**: ${percent(report.golden.precisionOnChecked)}`,
      `- **F1**: ${percent(report.golden.f1)}`,
      `- **Unexpected findings on checked targets**: ${report.golden.falsePositiveCount}`,
    );
    if (report.golden.unscoredFindings > 0) lines.push(`- **Outside labeled checks**: ${report.golden.unscoredFindings} findings`);
    if (report.golden.missed.length > 0) {
      lines.push(`- **Missed**: ${report.golden.missed.map((m) => m.id).join(', ')}`);
    }
  }

  lines.push(
    ``,
    `## Stage Timings (ms)`,
    ...Object.entries(report.stageTimingsMs).map(([stage, ms]) => `- \`${stage}\`: ${ms}ms`),
    ``,
  );
  return lines.join('\n');
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const engineMod = await import(pathToFileURL(path.join(ROOT, 'packages/engine/dist/index.js')).href);
  const { PrismDatabase, ReviewPipelineManager } = engineMod;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prism-eval-real-'));
  let repoPath = opts.repo;
  let baseRef = opts.baseRef;
  let headRef = opts.headRef;
  let goldenSpec = opts.goldenPath
    ? JSON.parse(fs.readFileSync(opts.goldenPath, 'utf-8'))
    : null;

  try {
    if (opts.repo === 'demo') {
      const fixturesMod = await import(pathToFileURL(path.join(ROOT, 'packages/fixtures/dist/index.js')).href);
      const demo = await fixturesMod.ensureDemoAngularRepo({
        targetDir: path.join(tmpDir, 'demo-angular-repo'),
      });
      repoPath = demo.repoPath;
      baseRef = demo.baseRef;
      headRef = demo.headRef;
      if (!goldenSpec) goldenSpec = DEMO_GOLDEN_SPEC;
    } else {
      repoPath = path.resolve(opts.repo);
      if (!fs.existsSync(repoPath)) {
        throw new Error(`Repository path does not exist: ${repoPath}`);
      }
    }

    const dbPath = path.join(tmpDir, 'eval.db');
    const db = new PrismDatabase(dbPath);
    const pipeline = new ReviewPipelineManager(db, Boolean(opts.goldenPath));

    const stageTimingsMs = {};
    let lastStage = 'init';
    let lastStageAt = performance.now();
    pipeline.on('progress', (evt) => {
      const now = performance.now();
      if (evt.stage && evt.stage !== lastStage) {
        stageTimingsMs[lastStage] = round((stageTimingsMs[lastStage] ?? 0) + (now - lastStageAt), 1);
        lastStage = evt.stage;
        lastStageAt = now;
      }
    });

    const memBefore = process.memoryUsage();
    let peakRssBytes = memBefore.rss;
    const memTimer = setInterval(() => {
      const rss = process.memoryUsage().rss;
      if (rss > peakRssBytes) peakRssBytes = rss;
    }, 50);

    const req = {
      repoPath,
      provider: opts.provider,
      smartScope: opts.smartScope ?? !opts.details,
      ...(opts.workingTree
        ? { workingTreeMode: 'all' }
        : typeof opts.prNumber === 'number' && Number.isFinite(opts.prNumber)
          ? { prNumber: opts.prNumber }
          : { baseRef: baseRef || 'main', headRef: headRef || 'HEAD' }),
      ...(opts.claudeModel ? { claudeModel: opts.claudeModel } : {}),
      ...(opts.codexModel ? { codexModel: opts.codexModel } : {}),
    };

    const scopeLabel = opts.workingTree
      ? 'working-tree'
      : typeof opts.prNumber === 'number' && Number.isFinite(opts.prNumber)
        ? `PR #${opts.prNumber}`
        : `${req.baseRef}..${req.headRef}`;

    console.log(`\n[eval-real] Evaluating "${repoPath}" (${scopeLabel}) with provider=${opts.provider}...`);
    const start = performance.now();
    const { runId } = await pipeline.startReview(req);

    const completedRun = await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Evaluation timed out after 10 minutes')), 600_000);
      const poll = () => {
        const r = db.getRun(runId);
        if (r && (r.status === 'completed' || r.status === 'failed')) {
          clearTimeout(timeout);
          resolve(r);
        } else {
          setTimeout(poll, 100);
        }
      };
      poll();
    });

    const durationMs = round(performance.now() - start, 1);
    stageTimingsMs[lastStage] = round((stageTimingsMs[lastStage] ?? 0) + (performance.now() - lastStageAt), 1);
    clearInterval(memTimer);
    db.close();

    if (completedRun.status !== 'completed') {
      throw new Error(`Evaluation run failed: ${completedRun.error ?? 'unknown error'}`);
    }

    const findingsBySource = {};
    const topRules = {};
    for (const f of completedRun.findings) {
      findingsBySource[f.source] = (findingsBySource[f.source] ?? 0) + 1;
      topRules[f.ruleId] = (topRules[f.ruleId] ?? 0) + 1;
    }

    const golden = goldenSpec ? evaluateGolden(completedRun, goldenSpec) : null;
    const report = {
      timestamp: new Date().toISOString(),
      repoName: completedRun.repoName,
      repoPath,
      scopeLabel,
      provider: opts.provider,
      durationMs,
      filesPerSec: round((completedRun.summary.totalFiles / Math.max(1, durationMs)) * 1000, 1),
      peakRssMb: round(peakRssBytes / 1024 ** 2, 1),
      summary: completedRun.summary,
      findingsTotal: completedRun.findings.length,
      findingsBySource,
      topRules: Object.entries(topRules)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 15)
        .map(([ruleId, count]) => ({ ruleId, count })),
      aiUsage: completedRun.aiUsage ?? null,
      compilerCheck: completedRun.compilerCheck ?? null,
      astWarnings: completedRun.astWarnings ?? [],
      staticCoverage: completedRun.staticCoverage ?? null,
      ...(opts.details ? {
        reviewedLines: completedRun.units.flatMap(u=>u.files.filter(f=>!f.isNoise).flatMap(f=>f.hunks.flatMap(h=>
          h.lines.filter(l=>l.type==='add').map(l=>f.path+':'+l.newLineNumber)))),
        failedBatches:completedRun.checkpoints.filter(c=>c.status!=='completed').map(c=>c.batchId)
      } : {}),
      locations: completedRun.findings.map(({ title, message, severity, confidence, calibration, category, filePath, line, ruleId, source, shadow, advisory, evidenceOrigin, issueKind, contractQuote, crossExam, conditionTest }) =>
        ({ ...(opts.details ? { title,message,category,confidence,rawConfidence:calibration?.raw ?? confidence } : {}), filePath, line, ruleId, severity, source, shadow, advisory, evidenceOrigin, issueKind, critique:crossExam?.status, hasConditionTest:Boolean(conditionTest), hasContractQuote: Boolean(contractQuote) })),
      stageTimingsMs,
      golden,
    };

    const slug = (opts.repo === 'demo' ? 'demo' : path.basename(repoPath))
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, '-');
    fs.mkdirSync(opts.outDir, { recursive: true });
    const jsonPath = path.join(opts.outDir, `eval-${slug}-latest.json`);
    const mdPath = path.join(opts.outDir, `eval-${slug}-latest.md`);
    fs.writeFileSync(jsonPath, `${JSON.stringify(report, null, 2)}\n`, 'utf-8');
    fs.writeFileSync(mdPath, renderMarkdownSummary(report), 'utf-8');

    console.log(renderMarkdownSummary(report));
    console.log(`[eval-real] Reports written to:\n  - ${jsonPath}\n  - ${mdPath}`);

    if (opts.enforce && golden && !golden.passed) {
      process.exitCode = 1;
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('[eval-real] FATAL:', err);
  process.exit(1);
});
