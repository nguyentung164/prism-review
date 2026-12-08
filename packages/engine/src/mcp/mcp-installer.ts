import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { McpClientId, McpInstallResponse, McpInstallTargetStatus } from '@prism/shared';
import { getMcpConfigSnippet } from './mcp-server.js';

// ============================================================================
// 1-Click MCP IDE / AI Agent Installer
// Supports Cursor, Claude Code, Codex CLI, Windsurf, and VS Code safely:
// - Never corrupts existing user servers or unrelated settings
// - Creates timestamped `<configPath>.prism-backup-*` before modifying files
// - Writes atomically via temp file in same directory + renameSync
// - Idempotent: returns `already-configured` when command & args already match
// ============================================================================

const PRISM_SERVER_KEY = 'prism-review';
const SUPPORTED_CLIENTS: readonly McpClientId[] = [
  'cursor',
  'claude-code',
  'codex',
  'windsurf',
  'vscode',
];

export interface McpInstallerOptions {
  homeDir?: string;
  platform?: NodeJS.Platform;
  cliScriptPath?: string;
}

interface McpServerSpec {
  command: string;
  args: string[];
}

interface ClientDescriptor {
  client: McpClientId;
  label: string;
  configPath: string;
  detectionPaths: string[];
  format: 'json-mcp-servers' | 'json-vscode-servers' | 'codex-toml';
}

// ============================================================================
// Client Path & Command Resolution
// ============================================================================

function resolveHomeDir(opts?: McpInstallerOptions): string {
  const raw = opts?.homeDir?.trim();
  return path.resolve(raw && raw.length > 0 ? raw : os.homedir());
}

function expandHomeWithBase(inputPath: string, homeDir: string): string {
  if (inputPath === '~') return homeDir;
  if (inputPath.startsWith('~/') || inputPath.startsWith('~\\')) {
    return path.join(homeDir, inputPath.slice(2));
  }
  return inputPath;
}

function resolveDefaultCliDistPath(): string {
  const currentFile = fileURLToPath(import.meta.url);
  const currentDir = path.dirname(currentFile);
  // Both src/mcp/mcp-installer.ts and dist/mcp/mcp-installer.js sit two levels below packages/engine
  const engineRoot = path.resolve(currentDir, '../..');
  return path.resolve(engineRoot, 'dist/cli.js');
}

/**
 * Resolves an absolute `node` executable path from `process.execPath` when running under
 * a real Node.js binary on the target platform so macOS GUI IDEs (Cursor, Windsurf, VS Code,
 * Claude Desktop) with stripped launchd `$PATH` launch `@prism/engine` MCP reliably.
 */
function resolveAbsoluteNodeCommand(platform: NodeJS.Platform): string {
  if (platform === process.platform) {
    const execPath = process.execPath?.trim();
    if (execPath && path.isAbsolute(execPath)) {
      const base = path.basename(execPath).toLowerCase();
      const isNodeBinary =
        platform === 'win32'
          ? base === 'node.exe' || base === 'node'
          : base === 'node' || /^node(?:[-.]?v?\d[\d.]*)?$/.test(base);
      if (isNodeBinary) {
        try {
          if (fs.statSync(execPath).isFile()) {
            return execPath;
          }
        } catch {
          // Fall back to bare 'node'
        }
      }
    }
  }
  return 'node';
}

function resolveMcpServerSpec(
  homeDir: string,
  platform: NodeJS.Platform,
  cliScriptPath?: string,
): McpServerSpec {
  const applyNodePath = (snippet: { command: string; args: string[] }): McpServerSpec => ({
    command: snippet.command === 'node' ? resolveAbsoluteNodeCommand(platform) : snippet.command,
    args: [...snippet.args],
  });

  const explicit = cliScriptPath?.trim();
  if (explicit) {
    const expanded = expandHomeWithBase(explicit, homeDir);
    const snippet = getMcpConfigSnippet(expanded);
    return applyNodePath(snippet);
  }

  const installedWrapper = path.join(homeDir, '.local', 'bin', 'prism');
  if (fs.existsSync(installedWrapper)) {
    const snippet = getMcpConfigSnippet(installedWrapper);
    return applyNodePath(snippet);
  }

  const snippet = getMcpConfigSnippet(resolveDefaultCliDistPath());
  return applyNodePath(snippet);
}

function resolveVscodeUserDir(homeDir: string, platform: NodeJS.Platform): string {
  if (platform === 'darwin') {
    return path.join(homeDir, 'Library', 'Application Support', 'Code', 'User');
  }
  if (platform === 'win32') {
    return path.join(homeDir, 'AppData', 'Roaming', 'Code', 'User');
  }
  return path.join(homeDir, '.config', 'Code', 'User');
}

function getClientDescriptor(
  client: McpClientId,
  homeDir: string,
  platform: NodeJS.Platform,
): ClientDescriptor {
  switch (client) {
    case 'cursor': {
      const cursorDir = path.join(homeDir, '.cursor');
      return {
        client,
        label: 'Cursor',
        configPath: path.join(cursorDir, 'mcp.json'),
        detectionPaths: [cursorDir],
        format: 'json-mcp-servers',
      };
    }
    case 'claude-code': {
      const claudeDir = path.join(homeDir, '.claude');
      return {
        client,
        label: 'Claude Code (~/.claude.json)',
        configPath: path.join(homeDir, '.claude.json'),
        detectionPaths: [claudeDir],
        format: 'json-mcp-servers',
      };
    }
    case 'codex': {
      const codexDir = path.join(homeDir, '.codex');
      return {
        client,
        label: 'Codex CLI',
        configPath: path.join(codexDir, 'config.toml'),
        detectionPaths: [codexDir],
        format: 'codex-toml',
      };
    }
    case 'windsurf': {
      const windsurfDir = path.join(homeDir, '.codeium', 'windsurf');
      return {
        client,
        label: 'Windsurf',
        configPath: path.join(windsurfDir, 'mcp_config.json'),
        detectionPaths: [windsurfDir],
        format: 'json-mcp-servers',
      };
    }
    case 'vscode': {
      const userDir = resolveVscodeUserDir(homeDir, platform);
      return {
        client,
        label: 'VS Code',
        configPath: path.join(userDir, 'mcp.json'),
        detectionPaths: [userDir, path.dirname(userDir), path.join(homeDir, '.vscode')],
        format: 'json-vscode-servers',
      };
    }
  }
}

// ============================================================================
// Safe File I/O Helpers (Backup + Atomic Write)
// ============================================================================

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringArraysEqual(a: unknown, b: readonly string[]): boolean {
  if (!Array.isArray(a) || a.length !== b.length) return false;
  for (let i = 0; i < b.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function createTimestampedBackup(configPath: string): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  let backupPath = `${configPath}.prism-backup-${stamp}`;
  if (fs.existsSync(backupPath)) {
    backupPath = `${backupPath}-${crypto.randomBytes(3).toString('hex')}`;
  }
  const origMode = fs.statSync(configPath).mode & 0o777;
  fs.copyFileSync(configPath, backupPath);
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(backupPath, origMode);
    } catch {
      // ignore chmod failures on restricted filesystems
    }
  }
  return backupPath;
}

function resolveWritableTargetPath(filePath: string): string {
  try {
    const lstat = fs.lstatSync(filePath);
    if (lstat.isSymbolicLink()) {
      try {
        return fs.realpathSync(filePath);
      } catch {
        // Dangling symlink: preserve the symlink by writing to its resolved link target
        const linkTarget = fs.readlinkSync(filePath);
        return path.resolve(path.dirname(filePath), linkTarget);
      }
    }
  } catch {
    // Path does not exist yet
  }
  return filePath;
}

function writeFileAtomicSync(filePath: string, content: string): void {
  // Resolve symlinked dotfiles (e.g. ~/.claude.json -> ~/dotfiles/claude.json) so atomic rename
  // updates the symlink target in-place instead of destructively replacing the symlink with a regular file.
  const targetPath = resolveWritableTargetPath(filePath);
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });

  // Preserve original POSIX permissions (e.g. 0o600 on ~/.claude.json containing OAuth tokens)
  let existingMode: number | undefined;
  try {
    const stat = fs.statSync(targetPath);
    if (stat.isFile()) {
      existingMode = stat.mode & 0o777;
    }
  } catch {
    existingMode = undefined;
  }

  const tmpPath = path.join(
    dir,
    `.${path.basename(targetPath)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`,
  );
  try {
    fs.writeFileSync(
      tmpPath,
      content,
      existingMode !== undefined
        ? { encoding: 'utf8', mode: existingMode }
        : { encoding: 'utf8' },
    );
    if (existingMode !== undefined && process.platform !== 'win32') {
      fs.chmodSync(tmpPath, existingMode);
    }
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) {
        fs.unlinkSync(tmpPath);
      }
    } catch {
      // Ignore cleanup failure on rollback
    }
    throw err;
  }
}

// ============================================================================
// JSON Config Handling (Cursor, Claude Code, Windsurf, VS Code)
// ============================================================================

function getJsonRootKey(format: 'json-mcp-servers' | 'json-vscode-servers'): 'mcpServers' | 'servers' {
  return format === 'json-vscode-servers' ? 'servers' : 'mcpServers';
}

function readJsonConfigObject(
  configPath: string,
): { ok: true; data: Record<string, unknown> } | { ok: false; error: string } {
  const raw = fs.readFileSync(configPath, 'utf8');
  if (raw.trim().length === 0) {
    return { ok: true, data: {} };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return { ok: false, error: `Invalid JSON in ${configPath}: ${detail}` };
  }
  if (!isPlainObject(parsed)) {
    return { ok: false, error: `Expected top-level JSON object in ${configPath}.` };
  }
  return { ok: true, data: parsed };
}

function detectJsonClientInstalled(
  descriptor: ClientDescriptor,
): { installed: boolean; error?: string } {
  if (!fs.existsSync(descriptor.configPath)) {
    return { installed: false };
  }
  try {
    const stat = fs.statSync(descriptor.configPath);
    if (!stat.isFile()) {
      return { installed: false, error: `Config path is not a file: ${descriptor.configPath}` };
    }
  } catch (err) {
    return {
      installed: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  const parsed = readJsonConfigObject(descriptor.configPath);
  if (!parsed.ok) {
    return { installed: false, error: parsed.error };
  }

  const rootKey = getJsonRootKey(
    descriptor.format as 'json-mcp-servers' | 'json-vscode-servers',
  );
  const serversNode = parsed.data[rootKey];
  if (!isPlainObject(serversNode)) {
    return { installed: false };
  }

  const entry = serversNode[PRISM_SERVER_KEY];
  if (!isPlainObject(entry)) {
    return { installed: false };
  }

  const hasValidCommand = typeof entry.command === 'string' && entry.command.trim().length > 0;
  const hasValidArgs =
    Array.isArray(entry.args) && entry.args.every((item) => typeof item === 'string');
  if (!hasValidCommand || !hasValidArgs) {
    return { installed: false };
  }
  if (descriptor.format === 'json-vscode-servers' && entry.type !== 'stdio') {
    return { installed: false };
  }

  return { installed: true };
}

function installJsonClient(
  descriptor: ClientDescriptor,
  spec: McpServerSpec,
): McpInstallResponse {
  const format = descriptor.format as 'json-mcp-servers' | 'json-vscode-servers';
  const rootKey = getJsonRootKey(format);
  const fileExists = fs.existsSync(descriptor.configPath);

  let rootData: Record<string, unknown> = {};
  if (fileExists) {
    const stat = fs.statSync(descriptor.configPath);
    if (!stat.isFile()) {
      return {
        ok: false,
        client: descriptor.client,
        configPath: descriptor.configPath,
        action: 'already-configured',
        message: `Refused to overwrite non-file path: ${descriptor.configPath}`,
      };
    }
    const readRes = readJsonConfigObject(descriptor.configPath);
    if (!readRes.ok) {
      return {
        ok: false,
        client: descriptor.client,
        configPath: descriptor.configPath,
        action: 'already-configured',
        message: `Refused to modify malformed config to avoid data loss. ${readRes.error}`,
      };
    }
    rootData = readRes.data;
  }

  const existingContainer = rootData[rootKey];
  if (existingContainer !== undefined && !isPlainObject(existingContainer)) {
    return {
      ok: false,
      client: descriptor.client,
      configPath: descriptor.configPath,
      action: 'already-configured',
      message: `Refused to modify ${descriptor.configPath}: "${rootKey}" is not a JSON object.`,
    };
  }

  const serversMap: Record<string, unknown> = existingContainer
    ? { ...existingContainer }
    : {};
  const existingEntry = serversMap[PRISM_SERVER_KEY];
  const hadExistingEntry = isPlainObject(existingEntry);

  const desiredEntry: Record<string, unknown> =
    format === 'json-vscode-servers'
      ? {
          ...(hadExistingEntry ? existingEntry : {}),
          type: 'stdio',
          command: spec.command,
          args: [...spec.args],
        }
      : {
          ...(hadExistingEntry ? existingEntry : {}),
          command: spec.command,
          args: [...spec.args],
        };

  if (hadExistingEntry) {
    const sameCommand = existingEntry.command === spec.command;
    const sameArgs = stringArraysEqual(existingEntry.args, spec.args);
    const sameType =
      format !== 'json-vscode-servers' || existingEntry.type === 'stdio';
    if (sameCommand && sameArgs && sameType) {
      return {
        ok: true,
        client: descriptor.client,
        configPath: descriptor.configPath,
        action: 'already-configured',
        message: `PrismReview MCP server is already configured for ${descriptor.label}.`,
      };
    }
  }

  serversMap[PRISM_SERVER_KEY] = desiredEntry;
  const updatedRoot: Record<string, unknown> = {
    ...rootData,
    [rootKey]: serversMap,
  };

  let backupPath: string | undefined;
  if (fileExists) {
    backupPath = createTimestampedBackup(descriptor.configPath);
  }

  writeFileAtomicSync(descriptor.configPath, `${JSON.stringify(updatedRoot, null, 2)}\n`);

  const action: McpInstallResponse['action'] = hadExistingEntry ? 'updated' : 'installed';
  return {
    ok: true,
    client: descriptor.client,
    configPath: descriptor.configPath,
    action,
    ...(backupPath ? { backupPath } : {}),
    message:
      action === 'updated'
        ? `Updated PrismReview MCP server configuration for ${descriptor.label}.`
        : `Installed PrismReview MCP server configuration for ${descriptor.label}.`,
  };
}

// ============================================================================
// Codex TOML Config Handling (`[mcp_servers.prism-review]`)
// Preserves all other sections, keys, and comments verbatim.
// ============================================================================

interface ParsedCodexSection {
  headerLineIndex: number;
  endLineIndex: number; // exclusive
  isInlineTable?: boolean;
  inlineLineIndex?: number;
  malformedArgs?: boolean;
  command?: string;
  commandLineIndex?: number;
  args?: string[];
  argsStartLineIndex?: number;
  argsEndLineIndex?: number; // inclusive
}

/**
 * Parses a TOML table header line such as `[mcp_servers.prism-review]`,
 * `[mcp_servers."prism-review"]`, `[[array_table]]`, or `[model] # comment`.
 * Returns the decoded key segments, or null if the line is not a table header.
 */
function parseTomlTableHeader(line: string): string[] | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith('[')) return null;

  const isArrayTable = trimmed.startsWith('[[');
  let idx = isArrayTable ? 2 : 1;
  const closeToken = isArrayTable ? ']]' : ']';

  const segments: string[] = [];

  while (idx < trimmed.length) {
    while (idx < trimmed.length && (trimmed[idx] === ' ' || trimmed[idx] === '\t')) idx++;

    let seg = '';
    const ch = trimmed[idx];
    if (ch === '"') {
      idx++;
      let closed = false;
      while (idx < trimmed.length) {
        const c = trimmed[idx];
        if (c === '\\' && idx + 1 < trimmed.length) {
          seg += trimmed[idx + 1];
          idx += 2;
          continue;
        }
        if (c === '"') {
          idx++;
          closed = true;
          break;
        }
        seg += c;
        idx++;
      }
      if (!closed) return null;
    } else if (ch === "'") {
      idx++;
      const endQuote = trimmed.indexOf("'", idx);
      if (endQuote === -1) return null;
      seg = trimmed.slice(idx, endQuote);
      idx = endQuote + 1;
    } else {
      const start = idx;
      while (idx < trimmed.length && /[A-Za-z0-9_-]/.test(trimmed[idx])) {
        idx++;
      }
      if (idx === start) return null;
      seg = trimmed.slice(start, idx);
    }

    segments.push(seg);

    while (idx < trimmed.length && (trimmed[idx] === ' ' || trimmed[idx] === '\t')) idx++;
    if (trimmed[idx] === '.') {
      idx++;
      continue;
    }
    if (trimmed.startsWith(closeToken, idx)) {
      idx += closeToken.length;
      const rest = trimmed.slice(idx).trim();
      if (rest.length === 0 || rest.startsWith('#')) {
        return segments;
      }
      return null;
    }
    return null;
  }

  return null;
}

function isPrismCodexHeader(segments: string[]): boolean {
  return (
    segments.length === 2 &&
    segments[0] === 'mcp_servers' &&
    segments[1] === PRISM_SERVER_KEY
  );
}

/**
 * Strips trailing `# comment` outside quoted strings and decodes a single TOML string token.
 */
function parseTomlStringValue(rawExpr: string): string | null {
  const trimmed = rawExpr.trim();
  if (trimmed.length < 2) return null;

  if (trimmed[0] === '"') {
    let idx = 1;
    while (idx < trimmed.length) {
      const c = trimmed[idx];
      if (c === '\\') {
        idx += 2;
        continue;
      }
      if (c === '"') {
        const jsonSlice = trimmed.slice(0, idx + 1);
        const trailing = trimmed.slice(idx + 1).trim();
        if (trailing.length > 0 && !trailing.startsWith('#')) {
          return null;
        }
        try {
          const decoded = JSON.parse(jsonSlice);
          return typeof decoded === 'string' ? decoded : null;
        } catch {
          return null;
        }
      }
      idx++;
    }
    return null;
  }

  if (trimmed[0] === "'") {
    const endQuote = trimmed.indexOf("'", 1);
    if (endQuote === -1) return null;
    const trailing = trimmed.slice(endQuote + 1).trim();
    if (trailing.length > 0 && !trailing.startsWith('#')) {
      return null;
    }
    return trimmed.slice(1, endQuote);
  }

  return null;
}

/**
 * Parses a TOML string array starting at `rawFirstRest` (text after `args =`) across one or more lines.
 */
function parseTomlStringArray(
  lines: string[],
  startLine: number,
  endLineExclusive: number,
  rawFirstRest: string,
): { values: string[]; endLineInclusive: number } | null {
  const firstTrimmed = rawFirstRest.trimStart();
  if (!firstTrimmed.startsWith('[')) return null;

  const chunks: string[] = [];
  let bracketDepth = 0;
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  let foundClosing = false;
  let endLineInclusive = startLine;

  for (let ln = startLine; ln < endLineExclusive; ln++) {
    const text = ln === startLine ? firstTrimmed : lines[ln];
    let out = '';

    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (inDouble) {
        out += c;
        if (escaped) {
          escaped = false;
        } else if (c === '\\') {
          escaped = true;
        } else if (c === '"') {
          inDouble = false;
        }
        continue;
      }
      if (inSingle) {
        out += c;
        if (c === "'") {
          inSingle = false;
        }
        continue;
      }

      if (c === '#') {
        // Rest of line is a TOML comment
        break;
      }
      if (c === '"') {
        inDouble = true;
        out += c;
        continue;
      }
      if (c === "'") {
        inSingle = true;
        out += c;
        continue;
      }
      if (c === '[') {
        bracketDepth++;
        out += c;
        continue;
      }
      if (c === ']') {
        bracketDepth--;
        out += c;
        if (bracketDepth === 0) {
          endLineInclusive = ln;
          foundClosing = true;
          break;
        }
        continue;
      }
      out += c;
    }

    chunks.push(out);
    if (foundClosing) break;
  }

  if (!foundClosing) return null;

  const combined = chunks.join('\n').trim();
  if (!combined.startsWith('[') || !combined.endsWith(']')) return null;

  const inner = combined.slice(1, -1);
  const values: string[] = [];
  let pos = 0;

  while (pos < inner.length) {
    while (pos < inner.length && /[\s,]/.test(inner[pos])) pos++;
    if (pos >= inner.length) break;

    const quote = inner[pos];
    if (quote === '"') {
      let end = pos + 1;
      let esc = false;
      while (end < inner.length) {
        const c = inner[end];
        if (esc) {
          esc = false;
        } else if (c === '\\') {
          esc = true;
        } else if (c === '"') {
          break;
        }
        end++;
      }
      if (end >= inner.length || inner[end] !== '"') return null;
      try {
        const parsed = JSON.parse(inner.slice(pos, end + 1));
        if (typeof parsed !== 'string') return null;
        values.push(parsed);
      } catch {
        return null;
      }
      pos = end + 1;
    } else if (quote === "'") {
      const end = inner.indexOf("'", pos + 1);
      if (end === -1) return null;
      values.push(inner.slice(pos + 1, end));
      pos = end + 1;
    } else {
      return null;
    }

    while (pos < inner.length && /\s/.test(inner[pos])) pos++;
    if (pos < inner.length && inner[pos] !== ',') {
      return null;
    }
  }

  return { values, endLineInclusive };
}

interface ParsedInlineTomlEntry {
  raw: string;
  key: string;
  rawValue: string;
}

interface ParsedInlineCodexTable {
  prefix: string;
  suffix: string;
  entries: ParsedInlineTomlEntry[];
  command?: string;
  args?: string[];
  malformedArgs?: boolean;
}

function normalizeInlineTomlKey(rawKey: string): string {
  const trimmed = rawKey.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const decoded = JSON.parse(trimmed);
      if (typeof decoded === 'string') return decoded;
    } catch {
      // fallback to stripped
    }
    return trimmed.slice(1, -1);
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function splitTopLevelInlineTomlEntries(inner: string): string[] | null {
  const parts: string[] = [];
  let start = 0;
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  let braceDepth = 0;
  let bracketDepth = 0;

  for (let i = 0; i < inner.length; i++) {
    const c = inner[i];
    if (inDouble) {
      if (escaped) escaped = false;
      else if (c === '\\') escaped = true;
      else if (c === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      if (c === "'") inSingle = false;
      continue;
    }
    if (c === '"') {
      inDouble = true;
    } else if (c === "'") {
      inSingle = true;
    } else if (c === '{') {
      braceDepth++;
    } else if (c === '}') {
      braceDepth--;
      if (braceDepth < 0) return null;
    } else if (c === '[') {
      bracketDepth++;
    } else if (c === ']') {
      bracketDepth--;
      if (bracketDepth < 0) return null;
    } else if (c === ',' && braceDepth === 0 && bracketDepth === 0) {
      const segment = inner.slice(start, i).trim();
      if (segment.length > 0) parts.push(segment);
      start = i + 1;
    }
  }

  if (inDouble || inSingle || braceDepth !== 0 || bracketDepth !== 0) {
    return null;
  }

  const tail = inner.slice(start).trim();
  if (tail.length > 0) parts.push(tail);
  return parts;
}

function findTopLevelEqualsIndex(segment: string): number {
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  for (let i = 0; i < segment.length; i++) {
    const c = segment[i];
    if (inDouble) {
      if (escaped) escaped = false;
      else if (c === '\\') escaped = true;
      else if (c === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      if (c === "'") inSingle = false;
      continue;
    }
    if (c === '"') inDouble = true;
    else if (c === "'") inSingle = true;
    else if (c === '=') return i;
  }
  return -1;
}

function parseInlineCodexEntry(line: string): ParsedInlineCodexTable | null {
  const braceStart = line.indexOf('{');
  if (braceStart === -1) return null;

  // Locate the matching closing `}` outside quotes and nested inline tables (e.g. `env = { ... }`)
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  let braceDepth = 0;
  let braceEnd = -1;

  for (let i = braceStart; i < line.length; i++) {
    const c = line[i];
    if (inDouble) {
      if (escaped) escaped = false;
      else if (c === '\\') escaped = true;
      else if (c === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      if (c === "'") inSingle = false;
      continue;
    }
    if (c === '"') inDouble = true;
    else if (c === "'") inSingle = true;
    else if (c === '{') braceDepth++;
    else if (c === '}') {
      braceDepth--;
      if (braceDepth === 0) {
        braceEnd = i;
        break;
      }
    }
  }

  if (braceEnd <= braceStart) return null;

  const prefix = line.slice(0, braceStart);
  const inner = line.slice(braceStart + 1, braceEnd);
  const suffix = line.slice(braceEnd + 1);

  const rawSegments = splitTopLevelInlineTomlEntries(inner);
  if (!rawSegments) {
    return { prefix, suffix, entries: [], malformedArgs: true };
  }

  const entries: ParsedInlineTomlEntry[] = [];
  let command: string | undefined;
  let args: string[] | undefined;
  let malformedArgs = false;

  for (const rawSeg of rawSegments) {
    const eqIdx = findTopLevelEqualsIndex(rawSeg);
    if (eqIdx === -1) {
      return { prefix, suffix, entries: [], malformedArgs: true };
    }
    const key = normalizeInlineTomlKey(rawSeg.slice(0, eqIdx));
    const rawValue = rawSeg.slice(eqIdx + 1).trim();
    entries.push({ raw: rawSeg, key, rawValue });

    if (key === 'command') {
      const parsedCmd = parseTomlStringValue(rawValue);
      if (parsedCmd !== null) command = parsedCmd;
    } else if (key === 'args') {
      const parsedArgs = parseTomlStringArray([rawValue], 0, 1, rawValue);
      if (parsedArgs) {
        args = parsedArgs.values;
      } else {
        malformedArgs = true;
      }
    }
  }

  return { prefix, suffix, entries, command, args, ...(malformedArgs ? { malformedArgs: true } : {}) };
}

function findPrismCodexSection(content: string): ParsedCodexSection | null {
  const lines = content.split(/\r?\n/);

  let headerLineIndex = -1;
  let endLineIndex = lines.length;
  let currentTable: string[] | null = null;
  let inlineMatch: ParsedCodexSection | null = null;
  let inMultilineQuote: '"""' | "'''" | null = null;
  let bracketDepth = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    // Skip lines inside multiline strings or multiline arrays when scanning for table headers
    if (!inMultilineQuote && bracketDepth === 0) {
      const header = parseTomlTableHeader(line);
      if (header) {
        currentTable = header;
        if (headerLineIndex === -1) {
          if (isPrismCodexHeader(header)) {
            headerLineIndex = i;
          }
        } else {
          endLineIndex = i;
          break;
        }
      } else if (
        headerLineIndex === -1 &&
        !inlineMatch &&
        currentTable &&
        currentTable.length === 1 &&
        currentTable[0] === 'mcp_servers'
      ) {
        // Detect inline table: `prism-review = { command = "...", args = [...] }`
        const inlineRe = new RegExp(
          `^\\s*(?:${PRISM_SERVER_KEY}|["']${PRISM_SERVER_KEY}["'])\\s*=\\s*\\{`,
        );
        if (inlineRe.test(line)) {
          const parsedInline = parseInlineCodexEntry(line);
          inlineMatch = {
            headerLineIndex: i,
            endLineIndex: i + 1,
            isInlineTable: true,
            inlineLineIndex: i,
            ...(!parsedInline || parsedInline.malformedArgs ? { malformedArgs: true } : {}),
            ...(parsedInline?.command !== undefined ? { command: parsedInline.command } : {}),
            ...(parsedInline?.args !== undefined ? { args: parsedInline.args } : {}),
          };
        }
      }
    }

    // Track basic multiline quote / array nesting state
    let inDouble = false;
    let inSingle = false;
    let escaped = false;
    for (let j = 0; j < line.length; j++) {
      if (inMultilineQuote) {
        if (inMultilineQuote === '"""' && line[j] === '\\') {
          j++;
          continue;
        }
        if (line.startsWith(inMultilineQuote, j)) {
          inMultilineQuote = null;
          j += 2;
        }
        continue;
      }
      const c = line[j];
      if (inDouble) {
        if (escaped) escaped = false;
        else if (c === '\\') escaped = true;
        else if (c === '"') inDouble = false;
        continue;
      }
      if (inSingle) {
        if (c === "'") inSingle = false;
        continue;
      }
      if (c === '#') break;
      if (line.startsWith('"""', j)) {
        inMultilineQuote = '"""';
        j += 2;
        continue;
      }
      if (line.startsWith("'''", j)) {
        inMultilineQuote = "'''";
        j += 2;
        continue;
      }
      if (c === '"') inDouble = true;
      else if (c === "'") inSingle = true;
      else if (c === '[') bracketDepth++;
      else if (c === ']' && bracketDepth > 0) bracketDepth--;
    }
  }

  if (headerLineIndex === -1) {
    return inlineMatch;
  }

  const section: ParsedCodexSection = {
    headerLineIndex,
    endLineIndex,
  };

  for (let i = headerLineIndex + 1; i < endLineIndex; i++) {
    const line = lines[i];
    const cmdMatch = line.match(/^\s*command\s*=\s*(.+)$/);
    if (cmdMatch) {
      const parsedCmd = parseTomlStringValue(cmdMatch[1]);
      if (parsedCmd !== null) {
        section.command = parsedCmd;
      }
      section.commandLineIndex = i;
      continue;
    }

    const argsMatch = line.match(/^\s*args\s*=\s*(.*)$/);
    if (argsMatch) {
      const parsedArgs = parseTomlStringArray(lines, i, endLineIndex, argsMatch[1]);
      if (parsedArgs) {
        section.args = parsedArgs.values;
        section.argsStartLineIndex = i;
        section.argsEndLineIndex = parsedArgs.endLineInclusive;
        i = parsedArgs.endLineInclusive;
      } else {
        section.malformedArgs = true;
        section.argsStartLineIndex = i;
        section.argsEndLineIndex = i;
      }
    }
  }

  return section;
}

function formatCodexTomlAssignments(spec: McpServerSpec): {
  commandLine: string;
  argsLine: string;
} {
  return {
    commandLine: `command = ${JSON.stringify(spec.command)}`,
    argsLine: `args = [${spec.args.map((a) => JSON.stringify(a)).join(', ')}]`,
  };
}

function buildCodexSectionBlock(spec: McpServerSpec, eol: string): string {
  const { commandLine, argsLine } = formatCodexTomlAssignments(spec);
  return [`[mcp_servers.${PRISM_SERVER_KEY}]`, commandLine, argsLine].join(eol);
}

function detectCodexClientInstalled(
  descriptor: ClientDescriptor,
): { installed: boolean; error?: string } {
  if (!fs.existsSync(descriptor.configPath)) {
    return { installed: false };
  }
  try {
    const stat = fs.statSync(descriptor.configPath);
    if (!stat.isFile()) {
      return { installed: false, error: `Config path is not a file: ${descriptor.configPath}` };
    }
    const raw = fs.readFileSync(descriptor.configPath, 'utf8');
    const section = findPrismCodexSection(raw);
    if (!section) return { installed: false };
    const installed =
      typeof section.command === 'string' &&
      section.command.trim().length > 0 &&
      Array.isArray(section.args);
    return { installed };
  } catch (err) {
    return {
      installed: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function installCodexClient(
  descriptor: ClientDescriptor,
  spec: McpServerSpec,
): McpInstallResponse {
  const fileExists = fs.existsSync(descriptor.configPath);
  if (fileExists) {
    const stat = fs.statSync(descriptor.configPath);
    if (!stat.isFile()) {
      return {
        ok: false,
        client: descriptor.client,
        configPath: descriptor.configPath,
        action: 'already-configured',
        message: `Refused to overwrite non-file path: ${descriptor.configPath}`,
      };
    }
  }

  const existingContent = fileExists ? fs.readFileSync(descriptor.configPath, 'utf8') : '';
  const eol = existingContent.includes('\r\n') ? '\r\n' : '\n';
  const existingSection = existingContent ? findPrismCodexSection(existingContent) : null;

  if (existingSection) {
    if (existingSection.malformedArgs) {
      return {
        ok: false,
        client: descriptor.client,
        configPath: descriptor.configPath,
        action: 'already-configured',
        message: `Refused to modify malformed Codex TOML (unclosed or invalid args array in [mcp_servers.${PRISM_SERVER_KEY}]). Please fix ${descriptor.configPath} manually first.`,
      };
    }

    const sameCommand = existingSection.command === spec.command;
    const sameArgs = stringArraysEqual(existingSection.args, spec.args);
    if (sameCommand && sameArgs) {
      return {
        ok: true,
        client: descriptor.client,
        configPath: descriptor.configPath,
        action: 'already-configured',
        message: `PrismReview MCP server is already configured for ${descriptor.label}.`,
      };
    }

    // Handle inline table `[mcp_servers]\nprism-review = { ... }` by updating ONLY command & args in-place,
    // preserving all extra user keys (e.g. `env = { ... }`, `startup_timeout_sec = 45`) and trailing comments.
    if (existingSection.isInlineTable && existingSection.inlineLineIndex !== undefined) {
      const lines = existingContent.split(/\r?\n/);
      const originalLine = lines[existingSection.inlineLineIndex];
      const parsedInline = parseInlineCodexEntry(originalLine);
      const { commandLine, argsLine } = formatCodexTomlAssignments(spec);

      let inlineReplacement: string;
      if (parsedInline && !parsedInline.malformedArgs) {
        const updatedEntries: string[] = [];
        let replacedCommand = false;
        let replacedArgs = false;

        for (const entry of parsedInline.entries) {
          if (entry.key === 'command') {
            updatedEntries.push(commandLine);
            replacedCommand = true;
          } else if (entry.key === 'args') {
            updatedEntries.push(argsLine);
            replacedArgs = true;
          } else {
            updatedEntries.push(entry.raw);
          }
        }

        if (!replacedCommand) {
          updatedEntries.unshift(commandLine);
        }
        if (!replacedArgs) {
          const cmdIdx = updatedEntries.indexOf(commandLine);
          updatedEntries.splice(cmdIdx >= 0 ? cmdIdx + 1 : 0, 0, argsLine);
        }

        inlineReplacement = `${parsedInline.prefix}{ ${updatedEntries.join(', ')} }${parsedInline.suffix}`;
      } else {
        inlineReplacement = `${PRISM_SERVER_KEY} = { ${commandLine}, ${argsLine} }`;
      }

      lines[existingSection.inlineLineIndex] = inlineReplacement;
      let updatedContent = lines.join(eol);
      if (!updatedContent.endsWith(eol)) {
        updatedContent += eol;
      }
      const backupPath = createTimestampedBackup(descriptor.configPath);
      writeFileAtomicSync(descriptor.configPath, updatedContent);
      return {
        ok: true,
        client: descriptor.client,
        configPath: descriptor.configPath,
        action: 'updated',
        backupPath,
        message: `Updated inline PrismReview MCP server configuration for ${descriptor.label}.`,
      };
    }

    // Update ONLY command & args inside [mcp_servers.prism-review], preserving everything else verbatim
    const lines = existingContent.split(/\r?\n/);
    const { commandLine, argsLine } = formatCodexTomlAssignments(spec);

    const beforeSection = lines.slice(0, existingSection.headerLineIndex);
    const afterSection = lines.slice(existingSection.endLineIndex);

    const sectionBody: string[] = [];
    let replacedCommand = false;
    let replacedArgs = false;

    for (let i = existingSection.headerLineIndex + 1; i < existingSection.endLineIndex; i++) {
      if (i === existingSection.commandLineIndex) {
        sectionBody.push(commandLine);
        replacedCommand = true;
        continue;
      }
      if (
        existingSection.argsStartLineIndex !== undefined &&
        existingSection.argsEndLineIndex !== undefined &&
        i >= existingSection.argsStartLineIndex &&
        i <= existingSection.argsEndLineIndex
      ) {
        if (i === existingSection.argsStartLineIndex) {
          sectionBody.push(argsLine);
          replacedArgs = true;
        }
        continue;
      }
      sectionBody.push(lines[i]);
    }

    if (!replacedCommand) {
      sectionBody.unshift(commandLine);
    }
    if (!replacedArgs) {
      const cmdIdx = sectionBody.indexOf(commandLine);
      sectionBody.splice(cmdIdx >= 0 ? cmdIdx + 1 : 0, 0, argsLine);
    }

    const updatedLines = [
      ...beforeSection,
      `[mcp_servers.${PRISM_SERVER_KEY}]`,
      ...sectionBody,
      ...afterSection,
    ];
    let updatedContent = updatedLines.join(eol);
    if (!updatedContent.endsWith(eol)) {
      updatedContent += eol;
    }

    const backupPath = createTimestampedBackup(descriptor.configPath);
    writeFileAtomicSync(descriptor.configPath, updatedContent);

    return {
      ok: true,
      client: descriptor.client,
      configPath: descriptor.configPath,
      action: 'updated',
      backupPath,
      message: `Updated PrismReview MCP server configuration for ${descriptor.label}.`,
    };
  }

  // Insert new [mcp_servers.prism-review] section at EOF, preserving all existing content verbatim
  const sectionBlock = buildCodexSectionBlock(spec, eol);
  let nextContent: string;
  if (existingContent.trim().length === 0) {
    nextContent = `${sectionBlock}${eol}`;
  } else {
    const separator = existingContent.endsWith(`${eol}${eol}`)
      ? ''
      : existingContent.endsWith(eol)
        ? eol
        : `${eol}${eol}`;
    nextContent = `${existingContent}${separator}${sectionBlock}${eol}`;
  }

  let backupPath: string | undefined;
  if (fileExists) {
    backupPath = createTimestampedBackup(descriptor.configPath);
  }
  writeFileAtomicSync(descriptor.configPath, nextContent);

  return {
    ok: true,
    client: descriptor.client,
    configPath: descriptor.configPath,
    action: 'installed',
    ...(backupPath ? { backupPath } : {}),
    message: `Installed PrismReview MCP server configuration for ${descriptor.label}.`,
  };
}

// ============================================================================
// Public API
// ============================================================================

export function detectMcpClientStatuses(opts?: McpInstallerOptions): McpInstallTargetStatus[] {
  const homeDir = resolveHomeDir(opts);
  const platform = opts?.platform ?? process.platform;

  return SUPPORTED_CLIENTS.map((client) => {
    const descriptor = getClientDescriptor(client, homeDir, platform);
    const configExists = fs.existsSync(descriptor.configPath);
    const detected =
      configExists || descriptor.detectionPaths.some((candidate) => fs.existsSync(candidate));

    const check =
      descriptor.format === 'codex-toml'
        ? detectCodexClientInstalled(descriptor)
        : detectJsonClientInstalled(descriptor);

    return {
      client: descriptor.client,
      label: descriptor.label,
      configPath: descriptor.configPath,
      detected,
      installed: check.installed,
      ...(check.error ? { error: check.error } : {}),
    };
  });
}

export function installMcpForClient(
  client: McpClientId,
  opts?: McpInstallerOptions,
): McpInstallResponse {
  if (!SUPPORTED_CLIENTS.includes(client)) {
    return {
      ok: false,
      client,
      configPath: '',
      action: 'already-configured',
      message: `Unsupported MCP client: "${String(client)}".`,
    };
  }

  const homeDir = resolveHomeDir(opts);
  const platform = opts?.platform ?? process.platform;
  const descriptor = getClientDescriptor(client, homeDir, platform);
  const spec = resolveMcpServerSpec(homeDir, platform, opts?.cliScriptPath);

  if (descriptor.format === 'codex-toml') {
    return installCodexClient(descriptor, spec);
  }
  return installJsonClient(descriptor, spec);
}
