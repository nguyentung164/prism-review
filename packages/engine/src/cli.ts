#!/usr/bin/env node
import path from 'node:path';
import {
  DEFAULT_ENGINE_PORT,
  type ReviewProvider,
  type ReviewRun
} from '@prism/shared';
import { generateFixPrompt } from './ai/fix-prompt.js';
import { scanRepoDNA } from './analyzer/index.js';
import { ReviewPipelineManager } from './pipeline.js';
import { startServer } from './server.js';
import { closeDb, getDb } from './storage/db.js';

interface DemoRepoModule {
  ensureDemoAngularRepo: (opts?: { force?: boolean }) => Promise<{
    repoPath: string;
    baseRef: string;
    headRef: string;
    fileCount: number;
  }>;
}

async function loadDemoFixturesModule(): Promise<DemoRepoModule> {
  const candidates = [
    '@prism/fixtures',
    new URL('../../fixtures/dist/index.js', import.meta.url).href,
    new URL('../../fixtures/src/index.ts', import.meta.url).href
  ];

  let lastError: unknown;
  for (const specifier of candidates) {
    try {
      const mod = (await import(specifier)) as Partial<DemoRepoModule>;
      if (typeof mod.ensureDemoAngularRepo === 'function') {
        return mod as DemoRepoModule;
      }
    } catch (err) {
      lastError = err;
    }
  }

  throw new Error(
    `Could not load @prism/fixtures. Build @prism/fixtures first. (${
      lastError instanceof Error ? lastError.message : String(lastError)
    })`
  );
}

function printHelp(): void {
  console.log(`PrismReview CLI — Local-first Angular PR Review Engine

Usage:
  prism serve [--port ${DEFAULT_ENGINE_PORT}]
      Start the local HTTP + SSE API server.

  prism dna <repoPath>
      Scan repository DNA (shared constants, utils, models & Golden Patterns) and cache in SQLite.

  prism review <repoPath> [options]
      Run the full 4-stage review pipeline on a GitHub PR or local branch diff.
      Options:
        --pr <number>             GitHub PR number (uses gh CLI)
        --base <ref>              Base git ref (e.g. main)
        --head <ref>              Head git ref (e.g. HEAD)
        --provider <mode>         ast-only | claude-cli | codex-cli | both (default: ast-only)
        --claude-model <model>    Optional Claude CLI model override
        --codex-model <model>     Optional Codex CLI model override
        --fix-prompt              Print generated Markdown Fix Prompt at the end
        --lang <vi|en>            Language for Fix Prompt (default: vi)

  prism demo [options]
      Generate the 110+ file Angular demo PR and run PrismReview on it.
      Options:
        --provider <mode>         ast-only | claude-cli | codex-cli | both (default: ast-only)
        --force                   Force regenerate the demo repository
        --fix-prompt              Print generated Markdown Fix Prompt at the end
        --lang <vi|en>            Language for Fix Prompt (default: vi)
`);
}

function parseFlags(args: string[]): { positionals: string[]; flags: Map<string, string | boolean> } {
  const positionals: string[] = [];
  const flags = new Map<string, string | boolean>();

  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (token.startsWith('--')) {
      const eqIdx = token.indexOf('=');
      if (eqIdx > 2) {
        flags.set(token.slice(2, eqIdx), token.slice(eqIdx + 1));
      } else {
        const key = token.slice(2);
        const next = args[i + 1];
        if (next && !next.startsWith('--')) {
          flags.set(key, next);
          i++;
        } else {
          flags.set(key, true);
        }
      }
    } else if (token === '-h') {
      flags.set('help', true);
    } else {
      positionals.push(token);
    }
  }

  return { positionals, flags };
}

function parseProvider(value: string | boolean | undefined): ReviewProvider {
  if (value === 'claude-cli' || value === 'codex-cli' || value === 'both' || value === 'ast-only') {
    return value;
  }
  return 'ast-only';
}

function printRunSummary(run: ReviewRun): void {
  console.log('');
  console.log('====================================================================');
  console.log(`PrismReview Result: ${run.repoName} — ${run.pr.title}`);
  console.log(`Run ID: ${run.id} | Status: ${run.status} | Provider: ${run.provider}`);
  console.log(`Health Score: ${run.summary.healthScore}/100`);
  console.log(
    `Files: ${run.summary.totalFiles} (${run.summary.noiseFilesCollapsed} noise collapsed) | Logical Units: ${run.summary.logicalUnits} (${run.summary.highRiskUnits} high-risk)`
  );
  console.log(
    `Severity: critical=${run.summary.countsBySeverity.critical}, high=${run.summary.countsBySeverity.high}, medium=${run.summary.countsBySeverity.medium}, low=${run.summary.countsBySeverity.low}`
  );
  console.log(
    `Category: duplicate=${run.summary.countsByCategory.duplicate}, structure=${run.summary.countsByCategory.structure}, consistency=${run.summary.countsByCategory.consistency}, ast=${run.summary.countsByCategory.ast}, ai-logic=${run.summary.countsByCategory['ai-logic']}, security=${run.summary.countsByCategory.security}`
  );
  console.log('====================================================================');

  if (run.findings.length > 0) {
    console.log(`\nTop findings (showing up to 15 of ${run.findings.length}):`);
    for (const f of run.findings.slice(0, 15)) {
      console.log(
        `  [${f.severity.toUpperCase()}] (${f.category}/${f.source}) ${f.filePath}:${f.line} — ${f.title}`
      );
    }
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.length === 0 || argv.includes('--help') || argv.includes('-h')) {
    printHelp();
    return;
  }

  const command = argv[0];
  const { positionals, flags } = parseFlags(argv.slice(1));

  if (command === 'serve') {
    const portFlag = flags.get('port');
    const port =
      typeof portFlag === 'string' && Number.isFinite(Number(portFlag))
        ? Number(portFlag)
        : Number(process.env.PRISM_PORT || DEFAULT_ENGINE_PORT);
    await startServer(port);
    return;
  }

  if (command === 'dna') {
    const repoPath = positionals[0];
    if (!repoPath) {
      console.error('Error: missing <repoPath>. Usage: prism dna <repoPath>');
      process.exitCode = 1;
      return;
    }
    const resolved = path.resolve(repoPath);
    console.log(`[PrismReview] Scanning Repo DNA at ${resolved}...`);
    const dna = await scanRepoDNA(resolved);
    const db = getDb();
    db.saveRepoDNA(dna);
    console.log(`Scanned ${dna.totalFilesScanned} files, indexed ${dna.assets.length} assets.`);
    console.log('Golden Patterns:', JSON.stringify(dna.goldenPatterns, null, 2));
    closeDb();
    return;
  }

  if (command === 'review') {
    const repoPath = positionals[0];
    if (!repoPath) {
      console.error('Error: missing <repoPath>. Usage: prism review <repoPath> [options]');
      process.exitCode = 1;
      return;
    }

    const db = getDb();
    const pipeline = new ReviewPipelineManager(db);
    const prFlag = flags.get('pr');
    const prNumber = typeof prFlag === 'string' ? Number(prFlag) : undefined;
    const baseRef = typeof flags.get('base') === 'string' ? String(flags.get('base')) : undefined;
    const headRef = typeof flags.get('head') === 'string' ? String(flags.get('head')) : undefined;
    const provider = parseProvider(flags.get('provider'));
    const claudeModel =
      typeof flags.get('claude-model') === 'string' ? String(flags.get('claude-model')) : undefined;
    const codexModel =
      typeof flags.get('codex-model') === 'string' ? String(flags.get('codex-model')) : undefined;

    const run = await pipeline.runReviewAndWait(
      {
        repoPath: path.resolve(repoPath),
        prNumber: Number.isFinite(prNumber) ? prNumber : undefined,
        baseRef,
        headRef,
        provider,
        claudeModel,
        codexModel,
        smartScope: true
      },
      (ev) => {
        console.log(`[${String(ev.percent).padStart(3)}%] (${ev.stage}) ${ev.message}`);
      }
    );

    printRunSummary(run);

    if (flags.get('fix-prompt') === true) {
      const lang = flags.get('lang') === 'en' ? 'en' : 'vi';
      const prompt = generateFixPrompt(run, {
        runId: run.id,
        language: lang,
        includeRepoBlueprint: true
      });
      console.log('\n--- GENERATED FIX PROMPT ---\n');
      console.log(prompt.markdown);
    }

    closeDb();
    return;
  }

  if (command === 'demo') {
    const fixtures = await loadDemoFixturesModule();
    const force = flags.get('force') === true;
    const provider = parseProvider(flags.get('provider'));

    console.log('[PrismReview] Preparing 110+ file Angular demo repository...');
    const demo = await fixtures.ensureDemoAngularRepo({ force });
    console.log(
      `[PrismReview] Demo repo ready at ${demo.repoPath} (${demo.fileCount} files, ${demo.baseRef}..${demo.headRef})`
    );

    const db = getDb();
    const pipeline = new ReviewPipelineManager(db);
    const run = await pipeline.runReviewAndWait(
      {
        repoPath: demo.repoPath,
        baseRef: demo.baseRef,
        headRef: demo.headRef,
        provider,
        smartScope: true
      },
      (ev) => {
        console.log(`[${String(ev.percent).padStart(3)}%] (${ev.stage}) ${ev.message}`);
      }
    );

    printRunSummary(run);

    if (flags.get('fix-prompt') === true) {
      const lang = flags.get('lang') === 'en' ? 'en' : 'vi';
      const prompt = generateFixPrompt(run, {
        runId: run.id,
        language: lang,
        includeRepoBlueprint: true
      });
      console.log('\n--- GENERATED FIX PROMPT ---\n');
      console.log(prompt.markdown);
    }

    closeDb();
    return;
  }

  console.error(`Unknown command: ${command}`);
  printHelp();
  process.exitCode = 1;
}

main().catch((err) => {
  console.error('[PrismReview CLI] Error:', err instanceof Error ? err.message : err);
  closeDb();
  process.exitCode = 1;
});
