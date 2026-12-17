import { execFile as execFileCb, spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type {
  RunWorkspaceCommandRequest,
  WorkspaceCommandKind,
  WorkspaceCommandPreset,
  WorkspaceProcessInfo,
} from '@prism/shared';

const execFile = promisify(execFileCb);

const MAX_LOG_LINES = 500;
const MAX_LINE_CHARS = 2000;
const MAX_PROCESSES_PER_WORKSPACE = 12;
const STOP_GRACE_MS = 2500;

const IGNORED_SCAN_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  'target',
  '.next',
  '.nuxt',
  '.angular',
  '.svelte-kit',
  '.venv',
  'venv',
  '__pycache__',
  'coverage',
  '.turbo',
  '.cache',
  'out',
  'Pods',
  '.gradle',
  'work-items',
]);

// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_RE = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;

function stripAnsi(input: string): string {
  return input.replace(ANSI_ESCAPE_RE, '').replace(/\r/g, '');
}

function isContainedPath(candidate: string, root: string): boolean {
  const normRoot = process.platform === 'win32' ? root.toLowerCase() : root;
  const normCandidate = process.platform === 'win32' ? candidate.toLowerCase() : candidate;
  const rel = path.relative(normRoot, normCandidate);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function normalizeRelCwd(raw?: string): string {
  const trimmed = (raw ?? '.').trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!trimmed || trimmed === '.') return '.';
  return trimmed;
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function detectNodePackageManager(dir: string, rootDir: string): Promise<'pnpm' | 'yarn' | 'bun' | 'npm'> {
  const dirsToCheck = dir === rootDir ? [dir] : [dir, rootDir];
  for (const d of dirsToCheck) {
    if (await fileExists(path.join(d, 'pnpm-lock.yaml'))) return 'pnpm';
    if (await fileExists(path.join(d, 'pnpm-workspace.yaml'))) return 'pnpm';
    if (await fileExists(path.join(d, 'yarn.lock'))) return 'yarn';
    if ((await fileExists(path.join(d, 'bun.lock'))) || (await fileExists(path.join(d, 'bun.lockb')))) {
      return 'bun';
    }
    if (await fileExists(path.join(d, 'package-lock.json'))) return 'npm';
  }
  return 'npm';
}

function formatRunScript(pm: 'pnpm' | 'yarn' | 'bun' | 'npm', scriptName: string): string {
  if (pm === 'yarn') return `yarn ${scriptName}`;
  if (pm === 'pnpm') return `pnpm run ${scriptName}`;
  if (pm === 'bun') return `bun run ${scriptName}`;
  return `npm run ${scriptName}`;
}

function formatInstallCmd(pm: 'pnpm' | 'yarn' | 'bun' | 'npm'): string {
  if (pm === 'yarn') return 'yarn install';
  if (pm === 'pnpm') return 'pnpm install';
  if (pm === 'bun') return 'bun install';
  return 'npm install';
}

function makePresetId(cwdRel: string, kind: WorkspaceCommandKind, key: string): string {
  const slug = `${cwdRel === '.' ? 'root' : cwdRel}-${kind}-${key}`
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug || `preset-${crypto.randomBytes(3).toString('hex')}`;
}

function formatScopePrefix(cwdRel: string): string {
  if (cwdRel === '.') return '';
  const parts = cwdRel.split('/').filter(Boolean);
  const label = parts[parts.length - 1] ?? cwdRel;
  return `[${label}] `;
}

async function collectNodePresetsForDir(
  absDir: string,
  cwdRel: string,
  workspaceRoot: string,
): Promise<WorkspaceCommandPreset[]> {
  const pkgPath = path.join(absDir, 'package.json');
  if (!(await fileExists(pkgPath))) return [];

  let pkg: { name?: string; scripts?: Record<string, unknown> };
  try {
    const raw = await fs.readFile(pkgPath, 'utf8');
    pkg = JSON.parse(raw) as { name?: string; scripts?: Record<string, unknown> };
  } catch {
    return [];
  }

  const pm = await detectNodePackageManager(absDir, workspaceRoot);
  const prefix = formatScopePrefix(cwdRel);
  const presets: WorkspaceCommandPreset[] = [];
  const scripts = pkg.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {};
  const scriptNames = Object.keys(scripts).filter((k) => typeof scripts[k] === 'string' && String(scripts[k]).trim().length > 0);

  // Install preset (always helpful for freshly created isolated PR folders)
  presets.push({
    id: makePresetId(cwdRel, 'install', 'deps'),
    label: `${prefix}Cài dependencies (${pm})`,
    kind: 'install',
    cwdRelative: cwdRel,
    command: formatInstallCmd(pm),
    ecosystem: pm,
    description: cwdRel === '.' ? 'Cài đặt thư viện trong thư mục PR cô lập' : `Cài đặt thư viện cho ${cwdRel}`,
  });

  // Dev server candidates (ordered by popularity)
  const devCandidates = ['dev', 'start:dev', 'start', 'serve', 'dev:web', 'preview'];
  const pickedDev = devCandidates.find((name) => scriptNames.includes(name));
  if (pickedDev) {
    presets.push({
      id: makePresetId(cwdRel, 'dev', pickedDev),
      label: `${prefix}Chạy Dev Server (${pickedDev})`,
      kind: 'dev',
      cwdRelative: cwdRel,
      command: formatRunScript(pm, pickedDev),
      ecosystem: pm,
      description: String(scripts[pickedDev]).slice(0, 90),
    });
  }

  // Test candidates
  const testCandidates = ['test', 'test:unit', 'test:ci', 'test:e2e', 'e2e'];
  let addedTests = 0;
  for (const name of testCandidates) {
    if (!scriptNames.includes(name)) continue;
    presets.push({
      id: makePresetId(cwdRel, 'test', name),
      label: `${prefix}Chạy Test (${name})`,
      kind: 'test',
      cwdRelative: cwdRel,
      command: formatRunScript(pm, name),
      ecosystem: pm,
      description: String(scripts[name]).slice(0, 90),
    });
    addedTests++;
    if (addedTests >= 2) break;
  }

  // Typecheck & Build candidates
  for (const name of ['typecheck', 'build']) {
    if (!scriptNames.includes(name)) continue;
    presets.push({
      id: makePresetId(cwdRel, 'build', name),
      label: `${prefix}${name === 'typecheck' ? 'Kiểm tra Typecheck' : 'Chạy Build'}`,
      kind: 'build',
      cwdRelative: cwdRel,
      command: formatRunScript(pm, name),
      ecosystem: pm,
      description: String(scripts[name]).slice(0, 90),
    });
  }

  // Lint candidate
  if (scriptNames.includes('lint')) {
    presets.push({
      id: makePresetId(cwdRel, 'lint', 'lint'),
      label: `${prefix}Chạy Lint`,
      kind: 'lint',
      cwdRelative: cwdRel,
      command: formatRunScript(pm, 'lint'),
      ecosystem: pm,
      description: String(scripts.lint).slice(0, 90),
    });
  }

  return presets;
}

async function collectNonNodePresetsForDir(
  absDir: string,
  cwdRel: string,
): Promise<WorkspaceCommandPreset[]> {
  const presets: WorkspaceCommandPreset[] = [];
  const prefix = formatScopePrefix(cwdRel);

  // Maven (Java / Spring Boot)
  if (await fileExists(path.join(absDir, 'pom.xml'))) {
    const hasMvnw = await fileExists(path.join(absDir, process.platform === 'win32' ? 'mvnw.cmd' : 'mvnw'));
    const mvn = hasMvnw ? (process.platform === 'win32' ? 'mvnw.cmd' : './mvnw') : 'mvn';
    presets.push(
      {
        id: makePresetId(cwdRel, 'test', 'mvn-test'),
        label: `${prefix}Maven Test`,
        kind: 'test',
        cwdRelative: cwdRel,
        command: `${mvn} test`,
        ecosystem: 'maven',
        description: 'Chạy unit test Java bằng Maven',
      },
      {
        id: makePresetId(cwdRel, 'dev', 'mvn-run'),
        label: `${prefix}Spring Boot Run`,
        kind: 'dev',
        cwdRelative: cwdRel,
        command: `${mvn} spring-boot:run`,
        ecosystem: 'maven',
        description: 'Khởi chạy backend Spring Boot trên local',
      },
    );
  }

  // Gradle (Java / Kotlin)
  if (
    (await fileExists(path.join(absDir, 'build.gradle'))) ||
    (await fileExists(path.join(absDir, 'build.gradle.kts')))
  ) {
    const hasGradlew = await fileExists(
      path.join(absDir, process.platform === 'win32' ? 'gradlew.bat' : 'gradlew'),
    );
    const gradle = hasGradlew ? (process.platform === 'win32' ? 'gradlew.bat' : './gradlew') : 'gradle';
    presets.push(
      {
        id: makePresetId(cwdRel, 'test', 'gradle-test'),
        label: `${prefix}Gradle Test`,
        kind: 'test',
        cwdRelative: cwdRel,
        command: `${gradle} test`,
        ecosystem: 'gradle',
        description: 'Chạy test bằng Gradle',
      },
      {
        id: makePresetId(cwdRel, 'dev', 'gradle-bootrun'),
        label: `${prefix}Gradle bootRun`,
        kind: 'dev',
        cwdRelative: cwdRel,
        command: `${gradle} bootRun`,
        ecosystem: 'gradle',
        description: 'Khởi chạy service bằng Gradle',
      },
    );
  }

  // Flutter / Dart
  if (await fileExists(path.join(absDir, 'pubspec.yaml'))) {
    presets.push(
      {
        id: makePresetId(cwdRel, 'install', 'flutter-pub-get'),
        label: `${prefix}Flutter Pub Get`,
        kind: 'install',
        cwdRelative: cwdRel,
        command: 'flutter pub get',
        ecosystem: 'flutter',
        description: 'Tải dependencies Flutter/Dart',
      },
      {
        id: makePresetId(cwdRel, 'test', 'flutter-test'),
        label: `${prefix}Flutter Test`,
        kind: 'test',
        cwdRelative: cwdRel,
        command: 'flutter test',
        ecosystem: 'flutter',
        description: 'Chạy test Flutter',
      },
    );
  }

  // Rust
  if (await fileExists(path.join(absDir, 'Cargo.toml'))) {
    presets.push(
      {
        id: makePresetId(cwdRel, 'test', 'cargo-test'),
        label: `${prefix}Cargo Test`,
        kind: 'test',
        cwdRelative: cwdRel,
        command: 'cargo test',
        ecosystem: 'cargo',
        description: 'Chạy Rust test suite',
      },
      {
        id: makePresetId(cwdRel, 'build', 'cargo-check'),
        label: `${prefix}Cargo Check`,
        kind: 'build',
        cwdRelative: cwdRel,
        command: 'cargo check',
        ecosystem: 'cargo',
        description: 'Kiểm tra biên dịch Rust',
      },
    );
  }

  // Go
  if (await fileExists(path.join(absDir, 'go.mod'))) {
    presets.push({
      id: makePresetId(cwdRel, 'test', 'go-test'),
      label: `${prefix}Go Test`,
      kind: 'test',
      cwdRelative: cwdRel,
      command: 'go test ./...',
      ecosystem: 'go',
      description: 'Chạy toàn bộ Go unit tests',
    });
  }

  // Python
  if (
    (await fileExists(path.join(absDir, 'pyproject.toml'))) ||
    (await fileExists(path.join(absDir, 'pytest.ini'))) ||
    (await fileExists(path.join(absDir, 'requirements.txt')))
  ) {
    presets.push({
      id: makePresetId(cwdRel, 'test', 'pytest'),
      label: `${prefix}Pytest`,
      kind: 'test',
      cwdRelative: cwdRel,
      command: 'pytest',
      ecosystem: 'python',
      description: 'Chạy Python test suite',
    });
  }

  return presets;
}

/**
 * Auto-detect runnable install/dev/test/build/lint commands in an isolated PR workspace
 * (scans root and up to 2 levels of monorepo subfolders).
 */
export async function detectWorkspaceCommandPresets(
  workspacePath: string,
): Promise<WorkspaceCommandPreset[]> {
  const presets: WorkspaceCommandPreset[] = [];
  const seenIds = new Set<string>();

  const pushUnique = (items: WorkspaceCommandPreset[]) => {
    for (const item of items) {
      if (seenIds.has(item.id)) continue;
      seenIds.add(item.id);
      presets.push(item);
    }
  };

  // Scan candidate directories: root (depth 0), depth 1, depth 2
  const candidateDirs: Array<{ abs: string; rel: string }> = [{ abs: workspacePath, rel: '.' }];

  const scanChildren = async (parentAbs: string, parentRel: string, depth: number) => {
    if (depth > 2) return;
    let entries;
    try {
      entries = await fs.readdir(parentAbs, { withFileTypes: true });
    } catch {
      return;
    }
    const subdirs = entries
      .filter((e) => e.isDirectory() && !e.name.startsWith('.') && !IGNORED_SCAN_DIRS.has(e.name))
      .sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of subdirs) {
      if (candidateDirs.length >= 28) break;
      const abs = path.join(parentAbs, entry.name);
      const rel = parentRel === '.' ? entry.name : `${parentRel}/${entry.name}`;
      candidateDirs.push({ abs, rel });
      if (depth < 2) {
        await scanChildren(abs, rel, depth + 1);
      }
    }
  };

  await scanChildren(workspacePath, '.', 1);

  for (const dir of candidateDirs) {
    if (presets.length >= 24) break;
    const nodePresets = await collectNodePresetsForDir(dir.abs, dir.rel, workspacePath);
    pushUnique(nodePresets);
    const otherPresets = await collectNonNodePresetsForDir(dir.abs, dir.rel);
    pushUnique(otherPresets);
  }

  return presets.slice(0, 24);
}

/**
 * Extract local preview URLs (Vite, Angular, Next.js, NestJS, Spring Boot, Express, etc.)
 * from stdout/stderr log lines.
 */
export function extractLocalUrlsFromLogLine(rawLine: string): string[] {
  const line = stripAnsi(rawLine);
  const found = new Set<string>();

  // Explicit http(s)://localhost:PORT, 127.0.0.1:PORT, [::1]:PORT, 0.0.0.0:PORT
  const urlRe = /https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)(?::(\d{2,5}))(?:\/[^\s"'<>)]*)?/gi;
  for (const match of line.matchAll(urlRe)) {
    const raw = match[0].replace(/[.,;:\])}]+$/, '');
    const normalized = raw.replace('://0.0.0.0:', '://localhost:').replace('://[::1]:', '://localhost:');
    try {
      const parsed = new URL(normalized);
      const portNum = Number(parsed.port);
      if (portNum >= 80 && portNum <= 65535) {
        found.add(`${parsed.protocol}//${parsed.hostname}:${portNum}${parsed.pathname === '/' ? '' : parsed.pathname}`);
      }
    } catch {
      // ignore malformed URL
    }
  }

  // Spring Boot / Tomcat / Netty / Express log style: "started on port(s): 8080" or "Listening on port 3000"
  const portHintRe =
    /(?:tomcat|netty|jetty|undertow|server|app)\s+(?:started|listening|running)\s+on\s+port(?:\(s\))?[:\s]+(\d{2,5})\b/i;
  const portMatch = line.match(portHintRe);
  if (portMatch?.[1]) {
    const portNum = Number(portMatch[1]);
    if (portNum >= 80 && portNum <= 65535) {
      found.add(`http://localhost:${portNum}`);
    }
  }

  return Array.from(found);
}

interface ActiveProcessRecord {
  info: WorkspaceProcessInfo;
  child: ChildProcess | null;
  killRequested: boolean;
}

export type WorkspaceProcessEvent =
  | { type: 'process-update'; process: WorkspaceProcessInfo }
  | { type: 'process-log'; workspaceId: string; processId: string; line: string; detectedUrls: string[] };

export class WorkspaceRunnerManager {
  private readonly processes = new Map<string, ActiveProcessRecord>();
  private readonly workspaceProcessIds = new Map<string, string[]>();
  private readonly listeners = new Map<string, Set<(ev: WorkspaceProcessEvent) => void>>();

  listProcesses(workspaceId: string): WorkspaceProcessInfo[] {
    const ids = this.workspaceProcessIds.get(workspaceId) ?? [];
    const result: WorkspaceProcessInfo[] = [];
    for (const id of ids) {
      const rec = this.processes.get(id);
      if (rec) {
        result.push(this.cloneInfo(rec.info));
      }
    }
    return result;
  }

  getProcess(processId: string): WorkspaceProcessInfo | null {
    const rec = this.processes.get(processId);
    return rec ? this.cloneInfo(rec.info) : null;
  }

  hasRunningProcesses(workspaceId: string): boolean {
    const ids = this.workspaceProcessIds.get(workspaceId) ?? [];
    return ids.some((id) => this.processes.get(id)?.info.status === 'running');
  }

  subscribe(workspaceId: string, listener: (ev: WorkspaceProcessEvent) => void): () => void {
    let set = this.listeners.get(workspaceId);
    if (!set) {
      set = new Set();
      this.listeners.set(workspaceId, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
      if (set && set.size === 0) {
        this.listeners.delete(workspaceId);
      }
    };
  }

  private emit(workspaceId: string, ev: WorkspaceProcessEvent): void {
    const set = this.listeners.get(workspaceId);
    if (!set) return;
    for (const fn of set) {
      try {
        fn(ev);
      } catch {
        // ignore broken subscriber
      }
    }
  }

  private cloneInfo(info: WorkspaceProcessInfo): WorkspaceProcessInfo {
    return {
      ...info,
      detectedUrls: [...info.detectedUrls],
      logs: [...info.logs],
    };
  }

  async startCommand(
    workspaceId: string,
    workspacePath: string,
    req: RunWorkspaceCommandRequest,
  ): Promise<WorkspaceProcessInfo> {
    const command = (req.command ?? '').trim();
    if (!command) {
      throw new Error('Command is required');
    }
    if (command.length > 2000) {
      throw new Error('Command is too long (max 2000 characters)');
    }
    if (/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(command)) {
      throw new Error('Command contains invalid control characters');
    }

    const cwdRelative = normalizeRelCwd(req.cwdRelative);
    const rootReal = await fs.realpath(workspacePath);
    const targetCwd = cwdRelative === '.' ? rootReal : path.resolve(rootReal, cwdRelative);
    if (!isContainedPath(targetCwd, rootReal)) {
      throw new Error(`Working directory "${cwdRelative}" escapes the isolated workspace.`);
    }
    const targetReal = await fs.realpath(targetCwd);
    if (!isContainedPath(targetReal, rootReal)) {
      throw new Error(`Working directory symlink "${cwdRelative}" escapes the isolated workspace.`);
    }
    const stat = await fs.stat(targetReal);
    if (!stat.isDirectory()) {
      throw new Error(`Working directory "${cwdRelative}" is not a directory.`);
    }

    const kind: WorkspaceCommandKind = req.kind ?? 'custom';
    const id = `wproc-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
    const label = (req.label ?? command).trim().slice(0, 120);

    const info: WorkspaceProcessInfo = {
      id,
      workspaceId,
      ...(req.presetId ? { presetId: req.presetId } : {}),
      label,
      kind,
      cwdRelative,
      command,
      status: 'running',
      startedAt: new Date().toISOString(),
      detectedUrls: [],
      logs: [`$ ${command}  (cwd: ${cwdRelative})`],
      totalLogLines: 1,
    };

    // Prevent duplicate concurrent execution of the exact same preset in the same workspace
    if (req.presetId) {
      const existingIds = this.workspaceProcessIds.get(workspaceId) ?? [];
      for (const existingId of existingIds) {
        const existing = this.processes.get(existingId);
        if (existing && existing.info.status === 'running' && existing.info.presetId === req.presetId) {
          return this.cloneInfo(existing.info);
        }
      }
    }

    const child = spawn(command, {
      cwd: targetReal,
      shell: true,
      detached: process.platform !== 'win32',
      windowsHide: true,
      env: {
        ...process.env,
        FORCE_COLOR: '0',
        NO_COLOR: '1',
        ...(kind === 'test' ? { CI: process.env.CI ?? 'true' } : {}),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    info.pid = child.pid;
    const record: ActiveProcessRecord = {
      info,
      child,
      killRequested: false,
    };
    this.processes.set(id, record);

    // Track per workspace and prune oldest finished entries beyond cap
    const wsIds = this.workspaceProcessIds.get(workspaceId) ?? [];
    wsIds.unshift(id);
    while (wsIds.length > MAX_PROCESSES_PER_WORKSPACE) {
      const oldestIdx = [...wsIds].reverse().findIndex((pid) => this.processes.get(pid)?.info.status !== 'running');
      if (oldestIdx === -1) break;
      const actualIdx = wsIds.length - 1 - oldestIdx;
      const [removedId] = wsIds.splice(actualIdx, 1);
      if (removedId) this.processes.delete(removedId);
    }
    this.workspaceProcessIds.set(workspaceId, wsIds);

    let stdoutRemainder = '';
    let stderrRemainder = '';
    const emitSingleLine = (rawLine: string, prefix = '') => {
      const line = rawLine.replace(/\r$/, '').slice(0, MAX_LINE_CHARS);
      if (line.length === 0) return;
      const formatted = prefix ? `${prefix}${line}` : line;
      info.logs.push(formatted);
      info.totalLogLines += 1;
      if (info.logs.length > MAX_LOG_LINES) {
        info.logs.splice(0, info.logs.length - MAX_LOG_LINES);
      }
      const urls = extractLocalUrlsFromLogLine(line);
      for (const u of urls) {
        if (!info.detectedUrls.includes(u)) {
          info.detectedUrls.push(u);
        }
      }
      this.emit(workspaceId, {
        type: 'process-log',
        workspaceId,
        processId: id,
        line: formatted,
        detectedUrls: [...info.detectedUrls],
      });
    };

    const appendChunk = (chunk: Buffer, isStderr: boolean) => {
      const cleaned = stripAnsi(chunk.toString('utf8'));
      const combined = (isStderr ? stderrRemainder : stdoutRemainder) + cleaned;
      const parts = combined.split('\n');
      const trailing = parts.pop() ?? '';
      if (isStderr) {
        stderrRemainder = trailing.slice(0, MAX_LINE_CHARS * 2);
      } else {
        stdoutRemainder = trailing.slice(0, MAX_LINE_CHARS * 2);
      }
      for (const rawLine of parts) {
        emitSingleLine(rawLine);
      }
    };

    child.stdout?.on('data', (buf: Buffer) => appendChunk(buf, false));
    child.stderr?.on('data', (buf: Buffer) => appendChunk(buf, true));

    child.on('error', (err) => {
      info.status = 'error';
      info.completedAt = new Date().toISOString();
      info.logs.push(`[error] ${err.message}`);
      info.totalLogLines += 1;
      record.child = null;
      this.emit(workspaceId, { type: 'process-update', process: this.cloneInfo(info) });
    });

    child.on('close', (code) => {
      if (stdoutRemainder) {
        emitSingleLine(stdoutRemainder);
        stdoutRemainder = '';
      }
      if (stderrRemainder) {
        emitSingleLine(stderrRemainder);
        stderrRemainder = '';
      }
      info.exitCode = code;
      info.completedAt = new Date().toISOString();
      if (record.killRequested) {
        info.status = 'stopped';
        info.logs.push('[stopped] Tiến trình đã được dừng.');
      } else {
        info.status = code === 0 ? 'exited' : 'error';
        info.logs.push(`[exit ${code ?? 'null'}] Tiến trình kết thúc.`);
      }
      info.totalLogLines += 1;
      if (info.logs.length > MAX_LOG_LINES) {
        info.logs.splice(0, info.logs.length - MAX_LOG_LINES);
      }
      record.child = null;
      this.emit(workspaceId, { type: 'process-update', process: this.cloneInfo(info) });
    });

    this.emit(workspaceId, { type: 'process-update', process: this.cloneInfo(info) });
    return this.cloneInfo(info);
  }

  async stopProcess(processId: string): Promise<WorkspaceProcessInfo | null> {
    const record = this.processes.get(processId);
    if (!record) return null;
    if (record.info.status !== 'running' || !record.child) {
      return this.cloneInfo(record.info);
    }

    record.killRequested = true;
    const child = record.child;
    const pid = child.pid;

    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(forceTimer);
        clearTimeout(safetyTimer);
        resolve();
      };

      child.once('close', done);

      const forceKill = () => {
        if (!pid) return;
        if (process.platform === 'win32') {
          void execFile('taskkill', ['/T', '/F', '/PID', String(pid)], {
            windowsHide: true,
            timeout: 4000,
          }).catch(() => {});
        } else {
          try {
            process.kill(-pid, 'SIGKILL');
          } catch {
            try {
              child.kill('SIGKILL');
            } catch {
              // already dead
            }
          }
        }
      };

      // First try clean tree termination
      if (pid) {
        if (process.platform === 'win32') {
          void execFile('taskkill', ['/T', '/F', '/PID', String(pid)], {
            windowsHide: true,
            timeout: 4000,
          }).catch(() => {
            try {
              child.kill();
            } catch {
              // ignore
            }
          });
        } else {
          try {
            process.kill(-pid, 'SIGTERM');
          } catch {
            try {
              child.kill('SIGTERM');
            } catch {
              // ignore
            }
          }
        }
      }

      const forceTimer = setTimeout(forceKill, STOP_GRACE_MS);
      const safetyTimer = setTimeout(done, STOP_GRACE_MS + 1500);
    });

    if (record.info.status === 'running') {
      record.info.status = 'stopped';
      record.info.completedAt = new Date().toISOString();
      record.child = null;
      this.emit(record.info.workspaceId, {
        type: 'process-update',
        process: this.cloneInfo(record.info),
      });
    }
    return this.cloneInfo(record.info);
  }

  async stopAllForWorkspace(workspaceId: string): Promise<number> {
    const ids = [...(this.workspaceProcessIds.get(workspaceId) ?? [])];
    let stoppedCount = 0;
    await Promise.all(
      ids.map(async (id) => {
        const rec = this.processes.get(id);
        if (rec?.info.status === 'running') {
          await this.stopProcess(id);
          stoppedCount++;
        }
      }),
    );
    return stoppedCount;
  }

  clearWorkspaceHistory(workspaceId: string): void {
    const ids = this.workspaceProcessIds.get(workspaceId) ?? [];
    for (const id of ids) {
      this.processes.delete(id);
    }
    this.workspaceProcessIds.delete(workspaceId);
  }

  async stopAll(): Promise<number> {
    let total = 0;
    const allIds = Array.from(this.processes.keys());
    await Promise.all(
      allIds.map(async (id) => {
        const rec = this.processes.get(id);
        if (rec?.info.status === 'running') {
          await this.stopProcess(id);
          total++;
        }
      }),
    );
    return total;
  }
}

/**
 * Reveal/open an isolated workspace folder in macOS Finder, Windows Explorer, or Linux file manager.
 */
export async function openFolderInOsExplorer(folderPath: string): Promise<{ ok: boolean; error?: string }> {
  try {
    const stat = await fs.stat(folderPath);
    if (!stat.isDirectory()) {
      return { ok: false, error: 'Đường dẫn thư mục không còn tồn tại.' };
    }
  } catch {
    return { ok: false, error: 'Thư mục không còn tồn tại trên đĩa.' };
  }

  try {
    if (process.platform === 'darwin') {
      const child = spawn('open', [folderPath], { detached: true, stdio: 'ignore' });
      child.unref();
      return { ok: true };
    }
    if (process.platform === 'win32') {
      const child = spawn('explorer.exe', [folderPath], { detached: true, stdio: 'ignore', windowsHide: true });
      child.unref();
      return { ok: true };
    }
    const child = spawn('xdg-open', [folderPath], { detached: true, stdio: 'ignore' });
    child.unref();
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
