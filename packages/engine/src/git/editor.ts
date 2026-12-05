import { spawn } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type {
  DetectedEditor,
  EditorId,
  EditorsResponse,
  OpenInEditorRequest,
  OpenInEditorResponse,
} from '@prism/shared';

interface EditorDefinition {
  id: Exclude<EditorId, 'default'>;
  label: string;
  cliNames: string[];
  bundleCliPaths: string[];
  macAppPaths: string[];
  macAppName: string;
  uriScheme?: string;
}

interface ResolvedEditor extends DetectedEditor {
  cliPath?: string;
  appPath?: string;
}

const DEFAULT_EDITOR_LABEL = 'Hệ thống mặc định';

const EDITOR_PRIORITY: EditorId[] = [
  'cursor',
  'vscode',
  'zed',
  'antigravity',
  'webstorm',
  'default',
];

const EDITOR_LABELS: Record<EditorId, string> = {
  cursor: 'Cursor',
  vscode: 'VS Code',
  zed: 'Zed',
  antigravity: 'Antigravity',
  webstorm: 'WebStorm',
  default: DEFAULT_EDITOR_LABEL,
};

function getEditorDefinitions(): EditorDefinition[] {
  const home = os.homedir();
  const userApps = path.join(home, 'Applications');

  return [
    {
      id: 'cursor',
      label: 'Cursor',
      cliNames: ['cursor'],
      bundleCliPaths: [
        '/Applications/Cursor.app/Contents/Resources/app/bin/cursor',
        path.join(userApps, 'Cursor.app/Contents/Resources/app/bin/cursor'),
      ],
      macAppPaths: ['/Applications/Cursor.app', path.join(userApps, 'Cursor.app')],
      macAppName: 'Cursor',
      uriScheme: 'cursor',
    },
    {
      id: 'vscode',
      label: 'VS Code',
      cliNames: ['code'],
      bundleCliPaths: [
        '/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code',
        path.join(userApps, 'Visual Studio Code.app/Contents/Resources/app/bin/code'),
      ],
      macAppPaths: [
        '/Applications/Visual Studio Code.app',
        path.join(userApps, 'Visual Studio Code.app'),
      ],
      macAppName: 'Visual Studio Code',
      uriScheme: 'vscode',
    },
    {
      id: 'zed',
      label: 'Zed',
      cliNames: ['zed'],
      bundleCliPaths: [
        '/Applications/Zed.app/Contents/MacOS/cli',
        path.join(userApps, 'Zed.app/Contents/MacOS/cli'),
      ],
      macAppPaths: ['/Applications/Zed.app', path.join(userApps, 'Zed.app')],
      macAppName: 'Zed',
    },
    {
      id: 'antigravity',
      label: 'Antigravity',
      cliNames: ['agy', 'antigravity'],
      bundleCliPaths: [
        '/Applications/Antigravity.app/Contents/Resources/app/bin/agy',
        '/Applications/Antigravity.app/Contents/Resources/app/bin/antigravity',
        path.join(userApps, 'Antigravity.app/Contents/Resources/app/bin/agy'),
        path.join(userApps, 'Antigravity.app/Contents/Resources/app/bin/antigravity'),
      ],
      macAppPaths: ['/Applications/Antigravity.app', path.join(userApps, 'Antigravity.app')],
      macAppName: 'Antigravity',
    },
    {
      id: 'webstorm',
      label: 'WebStorm',
      cliNames: ['webstorm'],
      bundleCliPaths: [
        '/Applications/WebStorm.app/Contents/MacOS/webstorm',
        path.join(userApps, 'WebStorm.app/Contents/MacOS/webstorm'),
      ],
      macAppPaths: ['/Applications/WebStorm.app', path.join(userApps, 'WebStorm.app')],
      macAppName: 'WebStorm',
    },
  ];
}

function buildSearchPathDirs(): string[] {
  const home = os.homedir();
  const envPaths = (process.env.PATH ?? '')
    .split(path.delimiter)
    .map((segment) => segment.trim())
    .filter(Boolean);

  const extraDirs =
    process.platform === 'win32'
      ? []
      : ['/opt/homebrew/bin', '/usr/local/bin', path.join(home, '.local/bin')];

  const seen = new Set<string>();
  const merged: string[] = [];
  for (const dir of [...envPaths, ...extraDirs]) {
    if (!seen.has(dir)) {
      seen.add(dir);
      merged.push(dir);
    }
  }
  return merged;
}

function buildAugmentedEnv(): NodeJS.ProcessEnv {
  const dirs = buildSearchPathDirs();
  return {
    ...process.env,
    PATH: dirs.join(path.delimiter),
  };
}

async function isExecutableFile(candidatePath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(candidatePath);
    if (!stat.isFile()) return false;
    if (process.platform === 'win32') return true;
    await fs.access(candidatePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function pathExists(candidatePath: string): Promise<boolean> {
  try {
    await fs.access(candidatePath, fsConstants.F_OK);
    return true;
  } catch {
    return false;
  }
}

async function findCliBinary(
  cliNames: string[],
  bundleCliPaths: string[],
  pathDirs: string[],
): Promise<string | undefined> {
  const winExts = process.platform === 'win32' ? ['.cmd', '.exe', '.bat', ''] : [''];

  for (const cliName of cliNames) {
    for (const dir of pathDirs) {
      for (const ext of winExts) {
        const candidate = path.join(dir, `${cliName}${ext}`);
        if (await isExecutableFile(candidate)) {
          return candidate;
        }
      }
    }
  }

  for (const bundlePath of bundleCliPaths) {
    if (await isExecutableFile(bundlePath)) {
      return bundlePath;
    }
  }

  return undefined;
}

async function findMacAppBundle(appPaths: string[]): Promise<string | undefined> {
  if (process.platform !== 'darwin') return undefined;
  for (const appPath of appPaths) {
    if (await pathExists(appPath)) {
      return appPath;
    }
  }
  return undefined;
}

async function detectEditorEntry(
  def: EditorDefinition,
  pathDirs: string[],
): Promise<ResolvedEditor> {
  const [cliPath, appPath] = await Promise.all([
    findCliBinary(def.cliNames, def.bundleCliPaths, pathDirs),
    findMacAppBundle(def.macAppPaths),
  ]);

  const installed = Boolean(cliPath || appPath);
  return {
    id: def.id,
    label: def.label,
    installed,
    command: cliPath ?? appPath,
    cliPath,
    appPath,
  };
}

function getDefaultSystemCommand(): string {
  if (process.platform === 'darwin') return 'open';
  if (process.platform === 'win32') return 'cmd';
  return 'xdg-open';
}

async function detectEditorsInternal(): Promise<{
  editors: ResolvedEditor[];
  defaultEditor: EditorId;
}> {
  const pathDirs = buildSearchPathDirs();
  const defs = getEditorDefinitions();

  const detected = await Promise.all(defs.map((def) => detectEditorEntry(def, pathDirs)));
  const defaultEntry: ResolvedEditor = {
    id: 'default',
    label: DEFAULT_EDITOR_LABEL,
    installed: true,
    command: getDefaultSystemCommand(),
  };

  const editors: ResolvedEditor[] = [...detected, defaultEntry];
  const byId = new Map<EditorId, ResolvedEditor>(editors.map((ed) => [ed.id, ed]));
  const defaultEditor =
    EDITOR_PRIORITY.find((id) => byId.get(id)?.installed === true) ?? 'default';

  return { editors, defaultEditor };
}

export async function detectInstalledEditors(): Promise<EditorsResponse> {
  const { editors, defaultEditor } = await detectEditorsInternal();
  return {
    editors: editors.map(({ id, label, installed, command }) => ({
      id,
      label,
      installed,
      ...(command ? { command } : {}),
    })),
    defaultEditor,
  };
}

function isContainedInDir(rootDir: string, candidatePath: string): boolean {
  const prefix = rootDir.endsWith(path.sep) ? rootDir : `${rootDir}${path.sep}`;
  return candidatePath.startsWith(prefix);
}

async function verifyTargetPathSecurity(
  repoPath: string,
  filePath: string,
): Promise<{ ok: true; absolutePath: string } | { ok: false; error: string }> {
  if (typeof repoPath !== 'string' || repoPath.trim().length === 0 || repoPath.includes('\0')) {
    return { ok: false, error: 'Đường dẫn repository không hợp lệ.' };
  }
  if (typeof filePath !== 'string' || filePath.trim().length === 0 || filePath.includes('\0')) {
    return { ok: false, error: 'Đường dẫn file không hợp lệ.' };
  }

  let repoReal: string;
  try {
    repoReal = await fs.realpath(repoPath);
    const repoStat = await fs.stat(repoReal);
    if (!repoStat.isDirectory()) {
      return { ok: false, error: 'Đường dẫn repository không phải là thư mục.' };
    }
  } catch {
    return { ok: false, error: 'Không tìm thấy thư mục repository.' };
  }

  const targetPath = path.resolve(repoReal, filePath);
  if (!isContainedInDir(repoReal, targetPath)) {
    return { ok: false, error: 'Đường dẫn file vượt ra ngoài phạm vi repository.' };
  }

  try {
    const targetReal = await fs.realpath(targetPath);
    if (!isContainedInDir(repoReal, targetReal)) {
      return { ok: false, error: 'Symlink file vượt ra ngoài phạm vi repository.' };
    }
    return { ok: true, absolutePath: targetReal };
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code !== 'ENOENT') {
      return { ok: false, error: 'Không thể kiểm tra đường dẫn file.' };
    }

    // File does not exist yet: verify closest existing ancestor stays inside repoReal
    let ancestor = path.dirname(targetPath);
    while (ancestor.length >= repoReal.length) {
      try {
        const ancestorReal = await fs.realpath(ancestor);
        if (ancestorReal !== repoReal && !isContainedInDir(repoReal, ancestorReal)) {
          return { ok: false, error: 'Thư mục cha chứa symlink vượt ra ngoài repository.' };
        }
        break;
      } catch {
        const parent = path.dirname(ancestor);
        if (parent === ancestor) break;
        ancestor = parent;
      }
    }

    return { ok: true, absolutePath: targetPath };
  }
}

function encodeFileUriPath(absolutePath: string): string {
  return encodeURI(absolutePath).replace(/#/g, '%23').replace(/\?/g, '%3F');
}

interface LaunchAttempt {
  command: string;
  args: string[];
}

function buildLaunchAttempts(
  editor: ResolvedEditor,
  targetPath: string,
  line: number,
  column: number,
): LaunchAttempt[] {
  const attempts: LaunchAttempt[] = [];
  const location = `${targetPath}:${line}:${column}`;

  switch (editor.id) {
    case 'cursor':
      if (editor.cliPath) {
        attempts.push({ command: editor.cliPath, args: ['--goto', location] });
      }
      if (process.platform === 'darwin') {
        attempts.push({
          command: 'open',
          args: [`cursor://file${encodeFileUriPath(targetPath)}:${line}:${column}`],
        });
      }
      break;

    case 'vscode':
      if (editor.cliPath) {
        attempts.push({ command: editor.cliPath, args: ['--goto', location] });
      }
      if (process.platform === 'darwin') {
        attempts.push({
          command: 'open',
          args: [`vscode://file${encodeFileUriPath(targetPath)}:${line}:${column}`],
        });
      }
      break;

    case 'zed':
      if (editor.cliPath) {
        attempts.push({ command: editor.cliPath, args: [location] });
      }
      if (process.platform === 'darwin') {
        attempts.push({
          command: 'open',
          args: ['-a', editor.appPath ?? 'Zed', targetPath],
        });
      }
      break;

    case 'antigravity':
      if (editor.cliPath) {
        attempts.push({ command: editor.cliPath, args: ['--goto', location] });
      }
      if (process.platform === 'darwin') {
        attempts.push({
          command: 'open',
          args: ['-a', editor.appPath ?? 'Antigravity', targetPath],
        });
      }
      break;

    case 'webstorm':
      if (editor.cliPath) {
        attempts.push({
          command: editor.cliPath,
          args: ['--line', String(line), targetPath],
        });
      }
      if (process.platform === 'darwin') {
        attempts.push({
          command: 'open',
          args: ['-a', editor.appPath ?? 'WebStorm', targetPath],
        });
      }
      break;

    case 'default':
    default:
      if (process.platform === 'darwin') {
        attempts.push({ command: 'open', args: [targetPath] });
      } else if (process.platform === 'win32') {
        attempts.push({ command: 'cmd', args: ['/c', 'start', '', targetPath] });
      } else {
        attempts.push({ command: 'xdg-open', args: [targetPath] });
      }
      break;
  }

  return attempts;
}

function spawnDetached(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<{ ok: boolean; error?: string }> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: { ok: boolean; error?: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, args, {
        detached: true,
        stdio: 'ignore',
        env,
      });
    } catch (err: unknown) {
      finish({ ok: false, error: err instanceof Error ? err.message : String(err) });
      return;
    }

    const timer = setTimeout(() => {
      try {
        child.unref();
      } catch {
        // Ignore unref errors
      }
      finish({ ok: true });
    }, 1500);

    // Always attach an error listener so Node never throws an uncaught 'error' event
    child.on('error', (err) => {
      finish({ ok: false, error: err.message });
    });

    child.once('spawn', () => {
      try {
        child.unref();
      } catch {
        // Ignore unref errors
      }
      finish({ ok: true });
    });
  });
}

export async function openInEditor(req: OpenInEditorRequest): Promise<OpenInEditorResponse> {
  const line = Math.max(1, Math.floor(Number.isFinite(req.line) ? (req.line as number) : 1));
  const column = Math.max(
    1,
    Math.floor(Number.isFinite(req.column) ? (req.column as number) : 1),
  );

  const requestedId: EditorId = req.editor && req.editor in EDITOR_LABELS ? req.editor : 'default';

  const security = await verifyTargetPathSecurity(req.repoPath, req.filePath);
  if (!security.ok) {
    return {
      opened: false,
      editor: requestedId,
      editorLabel: EDITOR_LABELS[requestedId],
      absolutePath: '',
      line,
      error: security.error,
    };
  }

  const { editors, defaultEditor } = await detectEditorsInternal();
  const byId = new Map<EditorId, ResolvedEditor>(editors.map((ed) => [ed.id, ed]));

  const requestedEditor = req.editor ? byId.get(req.editor) : undefined;
  const chosenEditor =
    requestedEditor && requestedEditor.installed
      ? requestedEditor
      : (byId.get(defaultEditor) ??
        byId.get('default') ?? {
          id: 'default' as const,
          label: DEFAULT_EDITOR_LABEL,
          installed: true,
        });

  const attempts = buildLaunchAttempts(chosenEditor, security.absolutePath, line, column);
  if (attempts.length === 0) {
    return {
      opened: false,
      editor: chosenEditor.id,
      editorLabel: chosenEditor.label,
      absolutePath: security.absolutePath,
      line,
      error: `Không tìm thấy lệnh mở editor "${chosenEditor.label}".`,
    };
  }

  const env = buildAugmentedEnv();
  let lastError: string | undefined;

  for (const attempt of attempts) {
    const result = await spawnDetached(attempt.command, attempt.args, env);
    if (result.ok) {
      return {
        opened: true,
        editor: chosenEditor.id,
        editorLabel: chosenEditor.label,
        absolutePath: security.absolutePath,
        line,
      };
    }
    lastError = result.error;
  }

  return {
    opened: false,
    editor: chosenEditor.id,
    editorLabel: chosenEditor.label,
    absolutePath: security.absolutePath,
    line,
    error: lastError ?? `Không thể mở file bằng ${chosenEditor.label}.`,
  };
}
