#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  API_ROUTES,
  DEFAULT_ENGINE_PORT,
  type LaunchTarget,
  type ReviewProvider,
  type ReviewRun,
  type WorkingTreeMode
} from '@prism/shared';
import { generateFixPrompt } from './ai/fix-prompt.js';
import { buildArchifyBundle, scanRepoDNA } from './analyzer/index.js';
import { startPrismMcpStdioServer } from './mcp/mcp-server.js';
import { ReviewPipelineManager } from './pipeline.js';
import { startServer } from './server.js';
import { closeDb, getDb } from './storage/db.js';
import { runPrRuntimeVerification } from './testing/playwright-runner.js';
import { generatePrTestPlan } from './testing/pr-test-planner.js';
import { analyzePrSelfHealing } from './testing/self-healer.js';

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

function readCliVersion(): string {
  try {
    const { engineRoot } = getCliDirs();
    const pkgPath = path.join(engineRoot, 'package.json');
    if (fs.existsSync(pkgPath)) {
      const parsed = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: string };
      if (typeof parsed.version === 'string' && parsed.version.trim().length > 0) {
        return parsed.version.trim();
      }
    }
  } catch {
    // ignore and use fallback version
  }
  return '0.1.12';
}

function printHelp(): void {
  console.log(`PrismReview CLI v${readCliVersion()} — Local-first Angular PR Review Engine

Usage:
  prism --version | -v
      Print PrismReview CLI version.

  prism . [options]
  prism open [repoPath] [options]
      Open PrismReview Desktop directly into a repository, PR, or working tree.
      Options:
        --working-tree [mode]     Review uncommitted changes: all (default) | staged | unstaged
        --staged                  Shortcut for --working-tree=staged
        --unstaged                Shortcut for --working-tree=unstaged
        --pr <number>             Open a specific GitHub PR number
        --base <ref>              Base git ref (e.g. main)
        --head <ref>              Head git ref (e.g. HEAD)
        --port <port>             Engine port (default: ${DEFAULT_ENGINE_PORT})

  prism install-cli [--skill]
      Install the global \`prism\` wrapper at ~/.local/bin/prism (and Claude Code /prism-review skill).

  prism serve [--port ${DEFAULT_ENGINE_PORT}]
      Start the local HTTP + SSE API server.

  prism ci [repoPath] [--base main] [--head HEAD] [--pr <num>] [--fail-on critical|high|medium] [--verify-url <url>] [--prd <file>] [--api-url <url>] [--json]
      Run headless CI/CD PR review + optional PRD-driven E2E/API gate (exit code 0=pass, 1=fail).

  prism benchmark [repoPath] [--json]
      Run deterministic local verification benchmark measuring baseline vs healed pass rate.

  prism install-mcp <cursor|claude-code|codex|windsurf|vscode>
      One-click install PrismReview MCP Server into your IDE or AI coding CLI.

  prism mcp
      Start the PrismReview MCP Server over stdio (JSON-RPC 2.0) for Claude Code, Cursor & Codex.

  prism dna <repoPath>
      Scan repository DNA (shared constants, utils, models & Golden Patterns) and cache in SQLite.

  prism review <repoPath> [options]
      Run the full 4-stage review pipeline on a GitHub PR, local branch diff, or working tree.
      Options:
        --working-tree [mode]     Review uncommitted changes: all (default) | staged | unstaged
        --staged                  Shortcut for --working-tree=staged
        --unstaged                Shortcut for --working-tree=unstaged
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

const PURE_BOOLEAN_FLAGS = new Set([
  'help',
  'version',
  'staged',
  'unstaged',
  'fix-prompt',
  'force',
  'skill',
  'json'
]);

const VALUE_FLAGS = new Set([
  'pr',
  'base',
  'head',
  'port',
  'provider',
  'claude-model',
  'codex-model',
  'lang',
  'verify-url',
  'api-url',
  'prd',
  'prd-file',
  'fail-on'
]);

const QUICK_OPEN_FLAGS = new Set([
  'working-tree',
  'staged',
  'unstaged',
  'pr',
  'base',
  'head',
  'port'
]);

const WORKING_TREE_MODES = new Set<WorkingTreeMode>(['all', 'staged', 'unstaged']);

const KNOWN_COMMANDS = new Set([
  'serve',
  'mcp',
  'dna',
  'review',
  'demo',
  'open',
  'install-cli',
  'install-mcp',
  'benchmark',
  'ci'
]);

function matchesSpecGlob(filePath: string, glob: string): boolean {
  const normFile = filePath.replace(/\\/g, '/').replace(/^\.\//, '');
  const normGlob = glob.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (!normGlob) return true;
  if (!normGlob.includes('*') && !normGlob.includes('?')) {
    return (
      normFile === normGlob ||
      normFile.endsWith(`/${normGlob}`) ||
      normFile.includes(normGlob)
    );
  }

  let regexStr = '^';
  let i = 0;
  while (i < normGlob.length) {
    const ch = normGlob[i];
    if (ch === '*') {
      if (normGlob[i + 1] === '*') {
        if (normGlob[i + 2] === '/') {
          regexStr += '(?:.*/)?';
          i += 3;
          continue;
        }
        regexStr += '.*';
        i += 2;
        continue;
      }
      regexStr += '[^/]*';
      i += 1;
      continue;
    }
    if (ch === '?') {
      regexStr += '[^/]';
      i += 1;
      continue;
    }
    regexStr += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    i += 1;
  }
  regexStr += '$';
  const re = new RegExp(regexStr, 'i');
  if (re.test(normFile)) return true;
  if (!normGlob.includes('/')) {
    const base = path.posix.basename(normFile);
    return re.test(base);
  }
  return false;
}

function parseFlags(args: string[]): {
  positionals: string[];
  flags: Map<string, string | boolean>;
  unknownFlags: string[];
} {
  const positionals: string[] = [];
  const flags = new Map<string, string | boolean>();
  const unknownFlags: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (token === '--') {
      positionals.push(...args.slice(i + 1));
      break;
    }
    if (token.startsWith('--')) {
      const eqIdx = token.indexOf('=');
      if (eqIdx > 2) {
        const key = token.slice(2, eqIdx);
        const val = token.slice(eqIdx + 1);
        if (!PURE_BOOLEAN_FLAGS.has(key) && !VALUE_FLAGS.has(key) && key !== 'working-tree') {
          unknownFlags.push(`--${key}`);
        } else {
          flags.set(key, val);
        }
      } else {
        const key = token.slice(2);
        const next = args[i + 1];
        if (PURE_BOOLEAN_FLAGS.has(key)) {
          flags.set(key, true);
        } else if (key === 'working-tree') {
          if (next && WORKING_TREE_MODES.has(next as WorkingTreeMode)) {
            flags.set(key, next);
            i++;
          } else {
            flags.set(key, true);
          }
        } else if (VALUE_FLAGS.has(key)) {
          if (next && !next.startsWith('--')) {
            flags.set(key, next);
            i++;
          } else {
            throw new Error(`Flag --${key} requires a value.`);
          }
        } else {
          unknownFlags.push(`--${key}`);
        }
      }
    } else if (token === '-h') {
      flags.set('help', true);
    } else if (token === '-v' || token === '-V') {
      flags.set('version', true);
    } else if (token.startsWith('-') && token.length > 1) {
      unknownFlags.push(token);
    } else {
      positionals.push(token);
    }
  }

  return { positionals, flags, unknownFlags };
}

function parseProvider(value: string | boolean | undefined): ReviewProvider {
  if (value === undefined) return 'ast-only';
  if (value === 'claude-cli' || value === 'codex-cli' || value === 'both' || value === 'ast-only') {
    return value;
  }
  throw new Error(
    `Invalid --provider "${String(value)}". Valid options: ast-only, claude-cli, codex-cli, both.`
  );
}

function parseWorkingTreeMode(flags: Map<string, string | boolean>): WorkingTreeMode | undefined {
  if (flags.get('staged') === true) return 'staged';
  if (flags.get('unstaged') === true) return 'unstaged';
  const wt = flags.get('working-tree');
  if (wt === true) return 'all';
  if (typeof wt === 'string' && WORKING_TREE_MODES.has(wt as WorkingTreeMode)) {
    return wt as WorkingTreeMode;
  }
  return undefined;
}

function expandHome(inputPath: string): string {
  if (inputPath === '~') return os.homedir();
  if (inputPath.startsWith('~/')) return path.join(os.homedir(), inputPath.slice(2));
  return inputPath;
}

function getCliDirs(): { cliDir: string; engineRoot: string; monorepoRoot: string } {
  const cliFile = fileURLToPath(import.meta.url);
  const cliDir = path.dirname(cliFile);
  const base = path.basename(cliDir);
  const engineRoot = base === 'dist' || base === 'src' ? path.resolve(cliDir, '..') : cliDir;
  const monorepoRoot = path.resolve(engineRoot, '../..');
  return { cliDir, engineRoot, monorepoRoot };
}

function findPrismAppPath(): string | null {
  const { monorepoRoot } = getCliDirs();
  const candidates: string[] = [];

  if (process.env.PRISM_APP_PATH?.trim()) {
    candidates.push(path.resolve(expandHome(process.env.PRISM_APP_PATH.trim())));
  }

  candidates.push(
    '/Applications/PrismReview.app',
    path.join(os.homedir(), 'Applications', 'PrismReview.app'),
    path.join(
      monorepoRoot,
      'apps/desktop/src-tauri/target/release/bundle/macos/PrismReview.app'
    ),
    path.resolve(
      process.cwd(),
      'apps/desktop/src-tauri/target/release/bundle/macos/PrismReview.app'
    ),
    path.join(
      monorepoRoot,
      'apps/desktop/src-tauri/target/debug/bundle/macos/PrismReview.app'
    )
  );

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }

  return null;
}

async function pingEngine(engineUrl: string, timeoutMs = 800): Promise<boolean> {
  try {
    const res = await fetch(`${engineUrl}${API_ROUTES.PING}`, {
      method: 'GET',
      signal: AbortSignal.timeout(timeoutMs)
    });
    return res.ok;
  } catch {
    return false;
  }
}

async function waitForEngine(engineUrl: string, timeoutMs = 5000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await pingEngine(engineUrl, 500)) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return false;
}

function readLocalEngineSessionToken(port: number): string | undefined {
  const fromEnv = process.env.PRISM_ENGINE_TOKEN?.trim();
  if (fromEnv) return fromEnv;
  try {
    const sessionPath = path.join(os.homedir(), '.prism-review', 'engine-session.json');
    if (!fs.existsSync(sessionPath)) return undefined;
    const parsed = JSON.parse(fs.readFileSync(sessionPath, 'utf8')) as {
      port?: unknown;
      token?: unknown;
    };
    if (
      typeof parsed.token === 'string' &&
      parsed.token.trim().length > 0 &&
      (typeof parsed.port !== 'number' || parsed.port === port)
    ) {
      return parsed.token.trim();
    }
  } catch {
    // ignore unreadable session file
  }
  return undefined;
}

async function postLaunchTarget(
  engineUrl: string,
  target: LaunchTarget
): Promise<{ ok: boolean; status?: number; error?: string }> {
  try {
    let parsedPort = DEFAULT_ENGINE_PORT;
    try {
      const u = new URL(engineUrl);
      if (u.port) parsedPort = Number(u.port);
    } catch {
      // use default
    }
    const authToken = readLocalEngineSessionToken(parsedPort);
    const res = await fetch(`${engineUrl}${API_ROUTES.LAUNCH_TARGET}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(authToken ? { 'X-Prism-Token': authToken } : {})
      },
      body: JSON.stringify(target),
      signal: AbortSignal.timeout(2500)
    });
    if (res.ok) {
      return { ok: true, status: res.status };
    }
    let errorMsg: string | undefined;
    try {
      const payload = (await res.json()) as { error?: unknown };
      if (typeof payload?.error === 'string' && payload.error.trim().length > 0) {
        errorMsg = payload.error.trim();
      }
    } catch {
      // ignore non-JSON body
    }
    return { ok: false, status: res.status, error: errorMsg };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err)
    };
  }
}

function shellDoubleQuote(value: string): string {
  return `"${value.replace(/(["\\$`])/g, '\\$1')}"`;
}

function describeLaunchTarget(target: LaunchTarget): string {
  const parts: string[] = [target.repoPath];
  if (target.workingTreeMode) parts.push(`working-tree=${target.workingTreeMode}`);
  if (target.prNumber !== undefined) parts.push(`PR #${target.prNumber}`);
  if (target.baseRef || target.headRef) {
    parts.push(`${target.baseRef ?? ''}..${target.headRef ?? ''}`);
  }
  return parts.join(' | ');
}

function isQuickOpenInvocation(argv: string[]): boolean {
  const first = argv[0];
  if (!first || KNOWN_COMMANDS.has(first)) return false;

  // Only treat whitelisted `open` flags as quick-open (never `--version` or unknown `--foo`)
  if (first.startsWith('--')) {
    const key = first.slice(2).split('=')[0];
    return QUICK_OPEN_FLAGS.has(key);
  }
  if (first.startsWith('-')) return false;

  // Explicit path syntax (`.`, `..`, `./...`, `../...`, `/...`, `~/...`)
  if (
    first === '.' ||
    first === '..' ||
    first.startsWith('./') ||
    first.startsWith('../') ||
    first.startsWith('/') ||
    first.startsWith('~/') ||
    first === '~'
  ) {
    return true;
  }

  // Existing directory/path relative to cwd (e.g. `prism my-repo`)
  const resolved = path.resolve(expandHome(first));
  return fs.existsSync(resolved);
}

async function handleOpenCommand(
  positionals: string[],
  flags: Map<string, string | boolean>
): Promise<void> {
  const repoPath = path.resolve(expandHome(positionals[0] || '.'));
  if (!fs.existsSync(repoPath)) {
    console.error(`[PrismReview] Error: repository path does not exist: ${repoPath}`);
    process.exitCode = 1;
    return;
  }
  const prFlag = flags.get('pr');
  const parsedPr = typeof prFlag === 'string' ? Number(prFlag) : undefined;
  const prNumber = parsedPr !== undefined && Number.isFinite(parsedPr) ? parsedPr : undefined;
  const workingTreeMode = parseWorkingTreeMode(flags);
  const baseRef = typeof flags.get('base') === 'string' ? String(flags.get('base')) : undefined;
  const headRef = typeof flags.get('head') === 'string' ? String(flags.get('head')) : undefined;

  const portFlag = flags.get('port');
  const port =
    typeof portFlag === 'string' && Number.isFinite(Number(portFlag))
      ? Number(portFlag)
      : Number(process.env.PRISM_PORT || DEFAULT_ENGINE_PORT);
  const engineUrl = `http://127.0.0.1:${port}`;

  const launchTarget: LaunchTarget = {
    repoPath,
    ...(prNumber !== undefined ? { prNumber } : {}),
    ...(workingTreeMode ? { workingTreeMode } : {}),
    ...(baseRef ? { baseRef } : {}),
    ...(headRef ? { headRef } : {}),
    createdAt: new Date().toISOString()
  };

  const appPath = findPrismAppPath();
  const engineReachable = await pingEngine(engineUrl);

  if (engineReachable) {
    const posted = await postLaunchTarget(engineUrl, launchTarget);
    if (!posted.ok) {
      if (posted.status === 401) {
        console.error(
          `[PrismReview] Error: Engine at ${engineUrl} rejected ${API_ROUTES.LAUNCH_TARGET} with HTTP 401 Unauthorized (auth token required). Set PRISM_ENGINE_TOKEN or open the repository directly in PrismReview Desktop.`
        );
      } else {
        console.error(
          `[PrismReview] Error: Engine at ${engineUrl} rejected ${API_ROUTES.LAUNCH_TARGET}${posted.status ? ` (HTTP ${posted.status})` : ''}${posted.error ? `: ${posted.error}` : ''}.`
        );
      }
      process.exitCode = 1;
      return;
    }

    if (process.platform === 'darwin') {
      const targetApp = appPath ?? 'PrismReview';
      const result = spawnSync('open', ['-a', targetApp], { stdio: 'ignore' });
      if (result.status !== 0 && appPath) {
        console.warn(`[PrismReview] Could not focus ${appPath}.`);
      }
    }

    console.log(`[PrismReview] Opened in desktop app: ${describeLaunchTarget(launchTarget)}`);
    return;
  }

  if (process.platform !== 'darwin') {
    console.error(
      `[PrismReview] Engine is not reachable at ${engineUrl}. Start it with \`prism serve\` or launch the desktop app.`
    );
    process.exitCode = 1;
    return;
  }

  if (!appPath) {
    console.error(
      '[PrismReview] Could not locate PrismReview.app. Checked PRISM_APP_PATH, /Applications/PrismReview.app, ~/Applications/PrismReview.app, and apps/desktop/src-tauri/target/release/bundle/macos/PrismReview.app.'
    );
    console.error('Set PRISM_APP_PATH=/path/to/PrismReview.app or build the desktop app first.');
    process.exitCode = 1;
    return;
  }

  const appArgs: string[] = ['--repo', launchTarget.repoPath];
  if (launchTarget.prNumber !== undefined) {
    appArgs.push('--pr', String(launchTarget.prNumber));
  }
  if (launchTarget.workingTreeMode) {
    appArgs.push('--working-tree', launchTarget.workingTreeMode);
  }
  if (launchTarget.baseRef) {
    appArgs.push('--base', launchTarget.baseRef);
  }
  if (launchTarget.headRef) {
    appArgs.push('--head', launchTarget.headRef);
  }

  const launchEnv: NodeJS.ProcessEnv = {
    ...process.env,
    PRISM_LAUNCH_REPO: launchTarget.repoPath,
    ...(launchTarget.prNumber !== undefined
      ? { PRISM_LAUNCH_PR: String(launchTarget.prNumber) }
      : {}),
    ...(launchTarget.workingTreeMode
      ? { PRISM_LAUNCH_WORKING_TREE: launchTarget.workingTreeMode }
      : {}),
    ...(launchTarget.baseRef ? { PRISM_LAUNCH_BASE: launchTarget.baseRef } : {}),
    ...(launchTarget.headRef ? { PRISM_LAUNCH_HEAD: launchTarget.headRef } : {})
  };

  console.log(`[PrismReview] Launching ${appPath}...`);
  const launchResult = spawnSync('open', ['-a', appPath, '--args', ...appArgs], {
    env: launchEnv,
    stdio: 'inherit'
  });

  if (launchResult.status !== 0) {
    console.error(`[PrismReview] Failed to launch ${appPath} (exit ${launchResult.status ?? 1}).`);
    process.exitCode = 1;
    return;
  }

  const becameReachable = await waitForEngine(engineUrl, 5000);
  if (becameReachable) {
    console.log(`[PrismReview] Desktop app ready: ${describeLaunchTarget(launchTarget)}`);
  } else {
    console.log(
      `[PrismReview] Launched desktop app with target args (${describeLaunchTarget(launchTarget)}). Engine is still starting up.`
    );
  }
}

function handleInstallCliCommand(flags: Map<string, string | boolean>): void {
  const { engineRoot, monorepoRoot } = getCliDirs();
  const distCliPath = path.resolve(engineRoot, 'dist/cli.js');
  const binDir = path.join(os.homedir(), '.local', 'bin');
  const wrapperPath = path.join(binDir, 'prism');

  fs.mkdirSync(binDir, { recursive: true });

  const script = [
    '#!/usr/bin/env sh',
    `exec ${shellDoubleQuote(process.execPath)} ${shellDoubleQuote(distCliPath)} "$@"`,
    ''
  ].join('\n');

  fs.writeFileSync(wrapperPath, script, 'utf8');
  fs.chmodSync(wrapperPath, 0o755);

  console.log(`[PrismReview] Installed CLI wrapper -> ${wrapperPath}`);
  console.log(`              Target binary        -> ${distCliPath}`);

  if (!fs.existsSync(distCliPath)) {
    console.warn(
      '[PrismReview] Note: dist/cli.js does not exist yet. Run `pnpm --filter @prism/engine build` before invoking `prism`.'
    );
  }

  // Install Claude Code `/prism-review` slash command when `--skill` is passed or `~/.claude` exists
  const claudeDir = path.join(os.homedir(), '.claude');
  const shouldInstallSkill = flags.get('skill') === true || fs.existsSync(claudeDir);
  let installedSkillPath: string | null = null;

  if (shouldInstallSkill) {
    const skillCandidates = [
      path.join(monorepoRoot, '.claude/commands/prism-review.md'),
      path.resolve(process.cwd(), '.claude/commands/prism-review.md')
    ];
    const sourceSkill = skillCandidates.find((p) => fs.existsSync(p));
    if (sourceSkill) {
      const targetCommandsDir = path.join(claudeDir, 'commands');
      const targetSkill = path.join(targetCommandsDir, 'prism-review.md');
      fs.mkdirSync(targetCommandsDir, { recursive: true });
      fs.copyFileSync(sourceSkill, targetSkill);
      installedSkillPath = targetSkill;
      console.log(`[PrismReview] Installed Claude Code skill -> ${targetSkill}`);
    } else if (flags.get('skill') === true) {
      console.warn(
        '[PrismReview] Could not locate .claude/commands/prism-review.md in the workspace.'
      );
    }
  }

  const pathEntries = (process.env.PATH ?? '').split(path.delimiter);
  const binInPath = pathEntries.some(
    (entry) => entry.trim().length > 0 && path.resolve(expandHome(entry.trim())) === binDir
  );

  console.log('');
  if (!binInPath) {
    console.log('Add ~/.local/bin to your PATH (add to ~/.zshrc or ~/.bashrc):');
    console.log('  export PATH="$HOME/.local/bin:$PATH"');
    console.log('');
  }

  console.log('Quick usage from any repository:');
  console.log('  prism .                    Open current repo in PrismReview Desktop');
  console.log('  prism . --working-tree     Review uncommitted changes in Desktop');
  console.log('  prism . --pr 42            Open GitHub PR #42 in Desktop');
  console.log('  prism review . --working-tree --fix-prompt');
  if (installedSkillPath) {
    console.log('  /prism-review              Invoke inside Claude Code');
  } else {
    console.log('  prism install-cli --skill  Also install Claude Code /prism-review skill');
  }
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
  const rawArgv = process.argv.slice(2);
  const argv = rawArgv[0] === '--' ? rawArgv.slice(1) : rawArgv;
  if (argv.length === 0 || argv.includes('--help') || argv.includes('-h')) {
    printHelp();
    return;
  }

  if (argv[0] === '--version' || argv[0] === '-v' || argv[0] === '-V') {
    console.log(`prism-review v${readCliVersion()}`);
    return;
  }

  if (isQuickOpenInvocation(argv)) {
    const { positionals, flags, unknownFlags } = parseFlags(argv);
    if (unknownFlags.length > 0) {
      console.error(`Error: unknown option(s): ${unknownFlags.join(', ')}`);
      process.exitCode = 1;
      return;
    }
    await handleOpenCommand(positionals, flags);
    return;
  }

  const command = argv[0];
  const { positionals, flags, unknownFlags } = parseFlags(argv.slice(1));
  if (unknownFlags.length > 0) {
    console.error(`Error: unknown option(s): ${unknownFlags.join(', ')}`);
    process.exitCode = 1;
    return;
  }

  if (command === 'open') {
    await handleOpenCommand(positionals, flags);
    return;
  }

  if (command === 'install-cli') {
    handleInstallCliCommand(flags);
    return;
  }

  if (command === 'ci') {
    const repoPath = path.resolve(expandHome(positionals[0] || process.cwd()));
    const prRaw = flags.get('pr');
    const prNumber = typeof prRaw === 'string' && Number.isFinite(Number(prRaw)) ? Number(prRaw) : undefined;
    const baseRef = typeof flags.get('base') === 'string' ? (flags.get('base') as string) : undefined;
    const headRef = typeof flags.get('head') === 'string' ? (flags.get('head') as string) : undefined;
    const rawProvider = flags.get('provider');
    const ALLOWED_CI_PROVIDERS = new Set<ReviewProvider>([
      'ast-only',
      'claude-cli',
      'codex-cli',
      'both'
    ]);
    if (
      typeof rawProvider === 'string' &&
      !ALLOWED_CI_PROVIDERS.has(rawProvider as ReviewProvider)
    ) {
      console.error(
        `[PrismReview CI] Invalid --provider "${rawProvider}". Allowed: ast-only, claude-cli, codex-cli, both.`
      );
      process.exitCode = 1;
      return;
    }
    const provider: ReviewProvider =
      typeof rawProvider === 'string' ? (rawProvider as ReviewProvider) : 'ast-only';

    const rawFailOn = flags.get('fail-on');
    const ALLOWED_FAIL_ON = new Set(['critical', 'high', 'medium']);
    if (typeof rawFailOn === 'string' && !ALLOWED_FAIL_ON.has(rawFailOn)) {
      console.error(
        `[PrismReview CI] Invalid --fail-on "${rawFailOn}". Allowed: critical, high, medium.`
      );
      process.exitCode = 1;
      return;
    }
    const failOn =
      typeof rawFailOn === 'string'
        ? (rawFailOn as 'critical' | 'high' | 'medium')
        : 'critical';
    const verifyUrl =
      typeof flags.get('verify-url') === 'string' ? (flags.get('verify-url') as string) : undefined;
    const apiUrl =
      typeof flags.get('api-url') === 'string' ? (flags.get('api-url') as string) : undefined;
    const prdFile =
      typeof flags.get('prd') === 'string'
        ? (flags.get('prd') as string)
        : typeof flags.get('prd-file') === 'string'
          ? (flags.get('prd-file') as string)
          : undefined;
    let prdMarkdown: string | undefined;
    if (prdFile) {
      const resolvedPrd = path.resolve(expandHome(prdFile));
      if (!fs.existsSync(resolvedPrd)) {
        console.error(`[PrismReview CI] Error: --prd file not found: ${resolvedPrd}`);
        process.exitCode = 1;
        return;
      }
      prdMarkdown = fs.readFileSync(resolvedPrd, 'utf8');
    }

    const detectDefaultBaseRef = (): string => {
      try {
        const sym = spawnSync('git', ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], {
          cwd: repoPath,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore']
        });
        if (sym.status === 0 && sym.stdout.trim()) {
          return sym.stdout.trim().replace(/^origin\//, '');
        }
        for (const candidate of ['main', 'master']) {
          const check = spawnSync('git', ['rev-parse', '--verify', candidate], {
            cwd: repoPath,
            stdio: 'ignore'
          });
          if (check.status === 0) return candidate;
        }
      } catch {
        // fallback below
      }
      return 'main';
    };

    const db = getDb();
    try {
      const pipeline = new ReviewPipelineManager(db);
      const { runId } = await pipeline.startReview({
        repoPath,
        prNumber,
        baseRef: prNumber ? undefined : baseRef ?? detectDefaultBaseRef(),
        headRef: prNumber ? undefined : headRef ?? 'HEAD',
        provider
      });
      await new Promise<void>((resolve) => {
        const unsub = pipeline.subscribe(runId, (ev) => {
          if (ev.stage === 'completed' || ev.stage === 'error' || ev.stage === 'paused-rate-limit') {
            unsub();
            resolve();
          }
        });
        const snap = db.getRun(runId);
        if (
          snap &&
          (snap.status === 'completed' ||
            snap.status === 'failed' ||
            snap.status === 'cancelled' ||
            snap.status === 'paused-rate-limit')
        ) {
          unsub();
          resolve();
        }
      });

      const run = db.getRun(runId);
      if (!run) {
        console.error(`Error: CI review run ${runId} failed to produce results.`);
        process.exitCode = 1;
        return;
      }
      if (run.status !== 'completed') {
        const reason = run.error || `Run ended with status "${run.status}"`;
        if (flags.get('json') === true) {
          console.log(
            JSON.stringify(
              {
                passed: false,
                runId: run.id,
                status: run.status,
                error: reason
              },
              null,
              2
            )
          );
        } else {
          console.error(`[PrismReview CI] FAIL · Review run did not complete (${run.status}): ${reason}`);
        }
        process.exitCode = 1;
        return;
      }

      let verification: Awaited<ReturnType<typeof runPrRuntimeVerification>> | undefined;
      if (verifyUrl) {
        const plan = generatePrTestPlan(run, {
          baseUrl: verifyUrl
        });
        verification = await runPrRuntimeVerification(run, plan, {
          baseUrl: verifyUrl,
          prdMarkdown
        });
      }

      const counts = run.summary?.countsBySeverity ?? { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
      const violatedFindings =
        failOn === 'medium'
          ? counts.critical + counts.high + counts.medium
          : failOn === 'high'
            ? counts.critical + counts.high
            : counts.critical;
      const runtimeFailed = verification?.status === 'failed' || verification?.status === 'error';
      const passed = violatedFindings === 0 && !runtimeFailed;

      if (flags.get('json') === true) {
        console.log(
          JSON.stringify(
            {
              passed,
              runId: run.id,
              healthScore: run.summary?.healthScore ?? 100,
              countsBySeverity: counts,
              failOn,
              verification: verification
                ? { status: verification.status, totals: verification.totals, apiReport: verification.apiReport }
                : undefined
            },
            null,
            2
          )
        );
      } else {
        console.log(
          `\n[PrismReview CI] ${passed ? 'PASS' : 'FAIL'} · Health ${run.summary?.healthScore ?? 100}/100 · Critical=${counts.critical} High=${counts.high} Medium=${counts.medium}`
        );
        if (verification) {
          console.log(
            `[PrismReview CI] Runtime E2E: ${verification.status.toUpperCase()} (${verification.totals.passed}/${verification.totals.total} passed, ${verification.totals.healed} healed, ${verification.totals.failed} failed)`
          );
        }
      }
      process.exitCode = passed ? 0 : 1;
    } finally {
      closeDb();
    }
    return;
  }

  if (command === 'mcp') {
    startPrismMcpStdioServer({
      buildArchifyBundle,
      generatePrTestPlan,
      runPrRuntimeVerification: (run, request, plan) => {
        const effectivePlan =
          plan ?? generatePrTestPlan(run, { baseUrl: request?.baseUrl });
        return runPrRuntimeVerification(run, effectivePlan, request);
      },
      analyzeSelfHealing: async (run, opts) => {
        const analyze = analyzePrSelfHealing as (
          targetRun: ReviewRun,
          options?: { specGlob?: string }
        ) => ReturnType<typeof analyzePrSelfHealing>;
        const report = await analyze(run, opts);
        const glob = opts?.specGlob?.trim();
        if (!glob) return report;
        const filtered = report.proposals.filter((p) => matchesSpecGlob(p.specFilePath, glob));
        return {
          ...report,
          brokenSelectorsFound: filtered.length,
          proposals: filtered
        };
      }
    });
    return;
  }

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
    const resolved = path.resolve(expandHome(repoPath));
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
    const workingTreeMode = parseWorkingTreeMode(flags);
    const baseRef = typeof flags.get('base') === 'string' ? String(flags.get('base')) : undefined;
    const headRef = typeof flags.get('head') === 'string' ? String(flags.get('head')) : undefined;
    const provider = parseProvider(flags.get('provider'));
    const claudeModel =
      typeof flags.get('claude-model') === 'string' ? String(flags.get('claude-model')) : undefined;
    const codexModel =
      typeof flags.get('codex-model') === 'string' ? String(flags.get('codex-model')) : undefined;

    const run = await pipeline.runReviewAndWait(
      {
        repoPath: path.resolve(expandHome(repoPath)),
        prNumber: Number.isFinite(prNumber) ? prNumber : undefined,
        workingTreeMode,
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
    if (run.status !== 'completed') {
      if (run.error) {
        console.error(`[PrismReview] Run finished with status "${run.status}": ${run.error}`);
      }
      process.exitCode = 1;
    }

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
    if (run.status !== 'completed') {
      if (run.error) {
        console.error(`[PrismReview] Demo run finished with status "${run.status}": ${run.error}`);
      }
      process.exitCode = 1;
    }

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
