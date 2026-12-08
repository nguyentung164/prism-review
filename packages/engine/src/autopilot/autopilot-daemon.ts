import { execFile as execFileCb, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type {
  AutopilotConfig,
  AutopilotEvent,
  AutopilotStatusResponse,
  AutopilotWatchedRepo,
  InboxPrItem,
  InboxResponse,
  ReviewRun,
  StartReviewRequest
} from '@prism/shared';
import { fetchMultiPrInbox, getHeadCommitSha, getRepoName } from '../git/index.js';
import type { ReviewPipelineManager } from '../pipeline.js';
import type { PrismDatabase } from '../storage/db.js';

const execFile = promisify(execFileCb);

export const MIN_POLL_INTERVAL_SECONDS = 30;
export const MAX_POLL_INTERVAL_SECONDS = 3600;
export const DEFAULT_POLL_INTERVAL_SECONDS = 180;
const DEFAULT_MAX_EVENTS = 100;
const OSASCRIPT_TIMEOUT_MS = 5_000;
const DEFAULT_PRESCAN_TIMEOUT_MS = 120_000;

export interface AutopilotPreScanResult {
  runId: string;
  healthScore?: number;
  brokenExternalCallers?: number;
  brokenSelectors?: number;
  criticalCount?: number;
  prTitle?: string;
  prNumber?: number;
}

export interface AutopilotDaemonOptions {
  /** Custom path to autopilot.json (defaults to ~/.prism-review/autopilot.json) */
  configPath?: string;
  /** Injected $0 AST-only pre-scan runner */
  startPreScan?: (req: StartReviewRequest) => Promise<AutopilotPreScanResult | null>;
  /** Injectable GitHub multi-PR inbox fetcher (defaults to fetchMultiPrInbox) */
  fetchInbox?: (localRepoPaths: string[]) => Promise<InboxResponse>;
  /** Injectable local git HEAD SHA reader (defaults to getHeadCommitSha) */
  getHeadSha?: (repoPath: string) => Promise<string | undefined>;
  /** Injectable repository display name resolver (defaults to getRepoName) */
  resolveRepoName?: (repoPath: string) => Promise<string>;
  /** Enable macOS native notifications via osascript (default false so tests stay silent) */
  enableOsNotifications?: boolean;
  /** Injectable OS notification sender (defaults to sendMacOsNotification) */
  sendNotification?: (title: string, subtitle: string) => Promise<boolean>;
  /** Maximum number of events kept in the in-memory feed (default 100) */
  maxEvents?: number;
  /** Optional custom directory existence validator */
  validateRepoPath?: (repoPath: string) => boolean;
}

function getDefaultConfigPath(): string {
  return path.join(os.homedir(), '.prism-review', 'autopilot.json');
}

export function clampPollIntervalSeconds(value: unknown, fallback = DEFAULT_POLL_INTERVAL_SECONDS): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.min(MAX_POLL_INTERVAL_SECONDS, Math.max(MIN_POLL_INTERVAL_SECONDS, Math.round(value)));
}

export function createDefaultAutopilotConfig(): AutopilotConfig {
  return {
    enabled: false,
    pollIntervalSeconds: DEFAULT_POLL_INTERVAL_SECONDS,
    notifyOnNewPr: true,
    notifyOnBrokenBuild: true,
    notifyOnLocalCommit: true,
    preScanAstOnly: true,
    repos: [],
    updatedAt: new Date().toISOString()
  };
}

function isDirectorySync(repoPath: string): boolean {
  try {
    return fs.statSync(repoPath).isDirectory();
  } catch {
    return false;
  }
}

function isValidGitRepoSync(repoPath: string): boolean {
  if (!isDirectorySync(repoPath)) return false;
  try {
    const real = fs.realpathSync(repoPath);
    if (real === path.parse(real).root) return false;
    const out = execFileSync('git', ['rev-parse', '--is-inside-work-tree'], {
      cwd: real,
      timeout: 4_000,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true
    });
    return out.toString('utf8').trim() === 'true';
  } catch {
    return false;
  }
}

function createValidationError(message: string, statusCode = 400): Error & { statusCode: number } {
  const err = new Error(message) as Error & { statusCode: number };
  err.statusCode = statusCode;
  return err;
}

const MAX_TRACKED_SCAN_KEYS = 500;

function recordBoundedKey(set: Set<string>, key: string): void {
  if (set.has(key)) return;
  if (set.size >= MAX_TRACKED_SCAN_KEYS) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) {
      set.delete(oldest);
    }
  }
  set.add(key);
}

async function execGitShort(repoPath: string, args: string[]): Promise<string | null> {
  try {
    const { stdout } = await execFile('git', args, {
      cwd: repoPath,
      timeout: 5_000,
      maxBuffer: 256 * 1024
    });
    const trimmed = stdout.trim();
    return trimmed.length > 0 ? trimmed : null;
  } catch {
    return null;
  }
}

async function resolveDefaultBranchCommitBaseRef(
  repoPath: string,
  currentSha: string
): Promise<string | undefined> {
  const currentBranch = await execGitShort(repoPath, ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (!currentBranch) return undefined;

  let defaultBranch: string | null = null;
  const originHead = await execGitShort(repoPath, [
    'symbolic-ref',
    '--short',
    'refs/remotes/origin/HEAD'
  ]);
  if (originHead) {
    defaultBranch = originHead.replace(/^origin\//, '').trim() || null;
  }
  if (!defaultBranch) {
    for (const candidate of ['main', 'master']) {
      const refSha = await execGitShort(repoPath, [
        'rev-parse',
        '--verify',
        `refs/heads/${candidate}`
      ]);
      if (refSha) {
        defaultBranch = candidate;
        break;
      }
    }
  }

  let isOnDefaultBranch =
    currentBranch === 'main' ||
    currentBranch === 'master' ||
    (defaultBranch !== null && currentBranch === defaultBranch);

  if (!isOnDefaultBranch && currentBranch === 'HEAD' && defaultBranch) {
    const defaultTip = await execGitShort(repoPath, [
      'rev-parse',
      '--verify',
      `refs/heads/${defaultBranch}`
    ]);
    if (defaultTip && defaultTip === currentSha) {
      isOnDefaultBranch = true;
    }
  }

  if (!isOnDefaultBranch) {
    return undefined;
  }

  const parentSha = await execGitShort(repoPath, ['rev-parse', '--verify', `${currentSha}~1`]);
  if (!parentSha) {
    return undefined;
  }
  return `${currentSha}~1`;
}

function sanitizeNotificationText(raw: string): string {
  return raw
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[\x00-\x1f\x7f]/g, '')
    .trim()
    .slice(0, 240);
}

/**
 * Safely triggers a macOS Notification Center alert via `execFile('osascript', ...)`
 * passing title & subtitle strictly via `on run argv` (zero string interpolation or shell).
 */
export async function sendMacOsNotification(title: string, subtitle: string): Promise<boolean> {
  if (process.platform !== 'darwin') {
    return false;
  }
  const safeTitle = sanitizeNotificationText(title || 'PrismReview') || 'PrismReview';
  const safeSubtitle = sanitizeNotificationText(subtitle || '');
  try {
    await execFile(
      'osascript',
      [
        '-e',
        'on run argv',
        '-e',
        'display notification (item 1 of argv) with title (item 2 of argv)',
        '-e',
        'end run',
        '--',
        safeSubtitle,
        safeTitle
      ],
      {
        timeout: OSASCRIPT_TIMEOUT_MS,
        maxBuffer: 256 * 1024
      }
    );
    return true;
  } catch {
    return false;
  }
}

function extractBrokenExternalCallers(run: ReviewRun): number {
  const compilerBroken = run.compilerCheck?.brokenExternalCallers ?? 0;
  const callerSet = new Set<string>();
  for (const unit of run.units) {
    for (const caller of unit.blastRadius) {
      if (!caller.inPr && caller.compilerBroken) {
        callerSet.add(`${caller.filePath}:${caller.line}`);
      }
    }
  }
  return Math.max(compilerBroken, callerSet.size);
}

/**
 * Helper adapter connecting `AutopilotDaemon` to a live `ReviewPipelineManager` + `PrismDatabase`.
 * Always runs a $0 AST-only pre-scan (`provider: 'ast-only', smartScope: true`) and awaits completion.
 */
export function createPipelinePreScanner(
  pipeline: ReviewPipelineManager,
  db: PrismDatabase,
  timeoutMs: number = DEFAULT_PRESCAN_TIMEOUT_MS
): (req: StartReviewRequest) => Promise<AutopilotPreScanResult | null> {
  return async (req: StartReviewRequest): Promise<AutopilotPreScanResult | null> => {
    const started = await pipeline.startReview({
      ...req,
      provider: req.provider ?? 'ast-only',
      smartScope: req.smartScope ?? true
    });
    const runId = started.runId;

    const toResult = (run: ReviewRun): AutopilotPreScanResult => ({
      runId: run.id,
      healthScore: run.summary.healthScore,
      brokenExternalCallers: extractBrokenExternalCallers(run),
      criticalCount: run.summary.countsBySeverity.critical ?? 0,
      prTitle: run.pr.title,
      prNumber: run.pr.number
    });

    const immediate = db.getRun(runId);
    if (immediate && immediate.status !== 'running') {
      return immediate.status === 'completed' ? toResult(immediate) : null;
    }

    return new Promise<AutopilotPreScanResult | null>((resolve) => {
      let settled = false;
      let unsubscribe: (() => void) | null = null;

      const finish = (res: AutopilotPreScanResult | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (unsubscribe) {
          unsubscribe();
          unsubscribe = null;
        }
        resolve(res);
      };

      const timer = setTimeout(() => {
        const latest = db.getRun(runId);
        if (latest && latest.status === 'completed') {
          finish(toResult(latest));
        } else {
          finish({ runId });
        }
      }, timeoutMs);
      timer.unref();

      unsubscribe = pipeline.subscribe(
        runId,
        (ev) => {
          if (ev.stage === 'completed' || ev.stage === 'error') {
            const latest = db.getRun(runId);
            if (latest && latest.status === 'completed') {
              finish(toResult(latest));
            } else if (ev.stage === 'error') {
              finish(null);
            }
          }
        },
        (updatedRun) => {
          if (updatedRun.status !== 'running') {
            finish(updatedRun.status === 'completed' ? toResult(updatedRun) : null);
          }
        }
      );

      // Re-check after subscribing to close any race window
      const afterSubscribe = db.getRun(runId);
      if (afterSubscribe && afterSubscribe.status !== 'running') {
        finish(afterSubscribe.status === 'completed' ? toResult(afterSubscribe) : null);
      }
    });
  };
}

function cloneRepo(repo: AutopilotWatchedRepo): AutopilotWatchedRepo {
  return { ...repo };
}

function cloneConfig(config: AutopilotConfig): AutopilotConfig {
  return {
    ...config,
    repos: config.repos.map(cloneRepo)
  };
}

function cloneEvent(event: AutopilotEvent): AutopilotEvent {
  return { ...event };
}

function sanitizeWatchedRepo(raw: Partial<AutopilotWatchedRepo>): AutopilotWatchedRepo | null {
  if (typeof raw.repoPath !== 'string' || !raw.repoPath.trim()) {
    return null;
  }
  const resolved = path.resolve(raw.repoPath.trim());
  const repoName =
    typeof raw.repoName === 'string' && raw.repoName.trim()
      ? raw.repoName.trim()
      : path.basename(resolved);
  return {
    repoPath: resolved,
    repoName,
    enabled: raw.enabled !== false,
    autoScanInboxPrs: raw.autoScanInboxPrs !== false,
    autoScanLocalCommits: raw.autoScanLocalCommits !== false,
    ...(typeof raw.lastCheckedAt === 'string' && raw.lastCheckedAt ? { lastCheckedAt: raw.lastCheckedAt } : {}),
    ...(typeof raw.lastHeadSha === 'string' && raw.lastHeadSha ? { lastHeadSha: raw.lastHeadSha } : {})
  };
}

function computeTraySummary(events: AutopilotEvent[]): {
  unreadCount: number;
  badgeCount: number;
  traySummary: string;
} {
  const unreadEvents = events.filter((e) => !e.read);
  const unreadCount = unreadEvents.length;
  const badgeCount = unreadCount;

  if (unreadCount === 0) {
    return {
      unreadCount: 0,
      badgeCount: 0,
      traySummary: 'PrismReview · Sẵn sàng'
    };
  }

  let prCount = 0;
  let brokenBuildTotal = 0;
  let brokenBuildAlertCount = 0;
  let localCommitCount = 0;
  let brokenSelectorTotal = 0;

  for (const ev of unreadEvents) {
    if (ev.kind === 'new-pr-prescanned') {
      prCount++;
    } else if (ev.kind === 'local-commit-prescanned') {
      localCommitCount++;
    } else if (ev.kind === 'broken-build-alert') {
      brokenBuildAlertCount++;
    }

    if (typeof ev.brokenExternalCallers === 'number' && ev.brokenExternalCallers > 0) {
      brokenBuildTotal += ev.brokenExternalCallers;
    }
    if (typeof ev.brokenSelectors === 'number' && ev.brokenSelectors > 0) {
      brokenSelectorTotal += ev.brokenSelectors;
    }
  }

  const parts: string[] = [];
  if (prCount > 0) {
    parts.push(`${prCount} PR chờ`);
  }
  if (brokenBuildTotal > 0) {
    parts.push(`${brokenBuildTotal} vỡ build`);
  } else if (brokenBuildAlertCount > 0) {
    parts.push(`${brokenBuildAlertCount} vỡ build`);
  }
  if (brokenSelectorTotal > 0) {
    parts.push(`${brokenSelectorTotal} selector vỡ`);
  }
  if (localCommitCount > 0) {
    parts.push(`${localCommitCount} commit mới`);
  }
  if (parts.length === 0) {
    parts.push(`${unreadCount} thông báo`);
  }

  return {
    unreadCount,
    badgeCount,
    traySummary: `PrismReview · ${parts.join(' · ')}`
  };
}

export class AutopilotDaemon extends EventEmitter {
  private readonly configPath: string;
  private readonly statePath: string;
  private readonly startPreScan?: (req: StartReviewRequest) => Promise<AutopilotPreScanResult | null>;
  private readonly fetchInbox: (localRepoPaths: string[]) => Promise<InboxResponse>;
  private readonly getHeadSha: (repoPath: string) => Promise<string | undefined>;
  private readonly resolveRepoName: (repoPath: string) => Promise<string>;
  private readonly enableOsNotifications: boolean;
  private readonly sendNotification: (title: string, subtitle: string) => Promise<boolean>;
  private readonly maxEvents: number;
  private readonly validateRepoPath: (repoPath: string) => boolean;

  private config: AutopilotConfig;
  private events: AutopilotEvent[] = [];
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private lastPollAt?: string;
  private nextPollAt?: string;
  private lastError?: string;
  private activePollPromise: Promise<AutopilotEvent[]> | null = null;
  private readonly scannedPrKeys = new Set<string>();
  private readonly scannedLocalKeys = new Set<string>();

  constructor(options: AutopilotDaemonOptions = {}) {
    super();
    this.configPath = options.configPath ? path.resolve(options.configPath) : getDefaultConfigPath();
    this.statePath = `${this.configPath}.state.json`;
    this.startPreScan = options.startPreScan;
    this.fetchInbox = options.fetchInbox ?? fetchMultiPrInbox;
    this.getHeadSha = options.getHeadSha ?? ((repoPath) => getHeadCommitSha(repoPath));
    this.resolveRepoName = options.resolveRepoName ?? getRepoName;
    this.enableOsNotifications = options.enableOsNotifications ?? false;
    this.sendNotification = options.sendNotification ?? sendMacOsNotification;
    this.maxEvents = Math.max(10, options.maxEvents ?? DEFAULT_MAX_EVENTS);
    // Enforce real Git repository validation by default; when unit tests inject a mocked `getHeadSha`
    // without a custom `validateRepoPath`, fall back to directory existence so synthetic temp dirs work.
    this.validateRepoPath =
      options.validateRepoPath ?? (options.getHeadSha ? isDirectorySync : isValidGitRepoSync);

    this.config = this.loadConfigFromDisk();
    this.loadRuntimeStateFromDisk();
    if (this.config.enabled) {
      this.start();
    }
  }

  private loadConfigFromDisk(): AutopilotConfig {
    const defaults = createDefaultAutopilotConfig();
    try {
      if (!fs.existsSync(this.configPath)) {
        return defaults;
      }
      const rawText = fs.readFileSync(this.configPath, 'utf8');
      if (!rawText.trim()) {
        return defaults;
      }
      const parsed = JSON.parse(rawText) as Partial<AutopilotConfig>;
      const seenPaths = new Set<string>();
      const repos: AutopilotWatchedRepo[] = [];
      if (Array.isArray(parsed.repos)) {
        for (const item of parsed.repos) {
          if (!item || typeof item !== 'object') continue;
          const clean = sanitizeWatchedRepo(item);
          if (clean && !seenPaths.has(clean.repoPath)) {
            seenPaths.add(clean.repoPath);
            repos.push(clean);
          }
        }
      }

      return {
        enabled: typeof parsed.enabled === 'boolean' ? parsed.enabled : defaults.enabled,
        pollIntervalSeconds: clampPollIntervalSeconds(parsed.pollIntervalSeconds, defaults.pollIntervalSeconds),
        notifyOnNewPr:
          typeof parsed.notifyOnNewPr === 'boolean' ? parsed.notifyOnNewPr : defaults.notifyOnNewPr,
        notifyOnBrokenBuild:
          typeof parsed.notifyOnBrokenBuild === 'boolean'
            ? parsed.notifyOnBrokenBuild
            : defaults.notifyOnBrokenBuild,
        notifyOnLocalCommit:
          typeof parsed.notifyOnLocalCommit === 'boolean'
            ? parsed.notifyOnLocalCommit
            : defaults.notifyOnLocalCommit,
        preScanAstOnly:
          typeof parsed.preScanAstOnly === 'boolean' ? parsed.preScanAstOnly : defaults.preScanAstOnly,
        repos,
        updatedAt:
          typeof parsed.updatedAt === 'string' && parsed.updatedAt ? parsed.updatedAt : defaults.updatedAt
      };
    } catch {
      return defaults;
    }
  }

  private loadRuntimeStateFromDisk(): void {
    try {
      if (!fs.existsSync(this.statePath)) return;
      const rawText = fs.readFileSync(this.statePath, 'utf8');
      if (!rawText.trim()) return;
      const parsed = JSON.parse(rawText) as {
        events?: unknown;
        scannedPrKeys?: unknown;
        scannedLocalKeys?: unknown;
      };
      if (Array.isArray(parsed.events)) {
        const restored: AutopilotEvent[] = [];
        for (const item of parsed.events) {
          if (
            item &&
            typeof item === 'object' &&
            typeof (item as AutopilotEvent).id === 'string' &&
            typeof (item as AutopilotEvent).kind === 'string' &&
            typeof (item as AutopilotEvent).title === 'string'
          ) {
            restored.push(cloneEvent(item as AutopilotEvent));
            if (restored.length >= this.maxEvents) break;
          }
        }
        this.events = restored;
      }
      if (Array.isArray(parsed.scannedPrKeys)) {
        for (const k of parsed.scannedPrKeys) {
          if (typeof k === 'string' && k.length > 0) {
            recordBoundedKey(this.scannedPrKeys, k);
          }
        }
      }
      if (Array.isArray(parsed.scannedLocalKeys)) {
        for (const k of parsed.scannedLocalKeys) {
          if (typeof k === 'string' && k.length > 0) {
            recordBoundedKey(this.scannedLocalKeys, k);
          }
        }
      }
    } catch {
      // Non-fatal if persisted runtime state is missing or corrupted
    }
  }

  private saveRuntimeStateToDisk(): void {
    const dir = path.dirname(this.statePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmpPath = `${this.statePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    const payload = {
      events: this.events.slice(0, this.maxEvents),
      scannedPrKeys: Array.from(this.scannedPrKeys),
      scannedLocalKeys: Array.from(this.scannedLocalKeys)
    };
    const serialized = `${JSON.stringify(payload, null, 2)}\n`;
    try {
      fs.writeFileSync(tmpPath, serialized, 'utf8');
      fs.renameSync(tmpPath, this.statePath);
    } catch {
      try {
        if (fs.existsSync(tmpPath)) {
          fs.unlinkSync(tmpPath);
        }
      } catch {
        // ignore temp cleanup errors
      }
    }
  }

  private saveConfigToDisk(): void {
    const dir = path.dirname(this.configPath);
    fs.mkdirSync(dir, { recursive: true });
    const tmpPath = `${this.configPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    const serialized = `${JSON.stringify(this.config, null, 2)}\n`;
    try {
      fs.writeFileSync(tmpPath, serialized, 'utf8');
      fs.renameSync(tmpPath, this.configPath);
    } catch (err) {
      try {
        if (fs.existsSync(tmpPath)) {
          fs.unlinkSync(tmpPath);
        }
      } catch {
        // ignore temp cleanup errors
      }
      throw err;
    }
  }

  public getStatus(): AutopilotStatusResponse & { lastError?: string } {
    const summary = computeTraySummary(this.events);
    return {
      running: this.running,
      config: cloneConfig(this.config),
      ...(this.lastPollAt ? { lastPollAt: this.lastPollAt } : {}),
      ...(this.nextPollAt ? { nextPollAt: this.nextPollAt } : {}),
      ...(this.lastError ? { lastError: this.lastError } : {}),
      unreadCount: summary.unreadCount,
      badgeCount: summary.badgeCount,
      events: this.events.map(cloneEvent),
      traySummary: summary.traySummary
    };
  }

  public updateConfig(patch: Partial<AutopilotConfig>): AutopilotConfig {
    let nextRepos = this.config.repos;
    if (Array.isArray(patch.repos)) {
      const existingRepoPaths = new Set(this.config.repos.map((r) => path.resolve(r.repoPath)));
      const deduped: AutopilotWatchedRepo[] = [];
      const seen = new Set<string>();
      for (const rawRepo of patch.repos) {
        const clean = sanitizeWatchedRepo(rawRepo);
        if (!clean) {
          throw createValidationError('Đường dẫn repository không hợp lệ (invalid repository path).', 400);
        }
        if (!this.validateRepoPath(clean.repoPath)) {
          // Safely skip previously watched repos that were deleted from disk so config updates are never locked out
          if (!isDirectorySync(clean.repoPath) && existingRepoPaths.has(clean.repoPath)) {
            continue;
          }
          if (!isDirectorySync(clean.repoPath)) {
            throw createValidationError(
              `Thư mục repository không tồn tại (directory does not exist): ${clean.repoPath}`,
              400
            );
          }
          throw createValidationError(
            `Thư mục không phải là Git repository hợp lệ (not a valid Git repository): ${clean.repoPath}`,
            400
          );
        }
        if (!seen.has(clean.repoPath)) {
          seen.add(clean.repoPath);
          deduped.push(clean);
        }
      }
      nextRepos = deduped;
    }

    const nextInterval =
      patch.pollIntervalSeconds !== undefined
        ? clampPollIntervalSeconds(patch.pollIntervalSeconds, this.config.pollIntervalSeconds)
        : this.config.pollIntervalSeconds;

    const prevEnabled = this.config.enabled;
    const prevInterval = this.config.pollIntervalSeconds;

    this.config = {
      enabled: typeof patch.enabled === 'boolean' ? patch.enabled : this.config.enabled,
      pollIntervalSeconds: nextInterval,
      notifyOnNewPr:
        typeof patch.notifyOnNewPr === 'boolean' ? patch.notifyOnNewPr : this.config.notifyOnNewPr,
      notifyOnBrokenBuild:
        typeof patch.notifyOnBrokenBuild === 'boolean'
          ? patch.notifyOnBrokenBuild
          : this.config.notifyOnBrokenBuild,
      notifyOnLocalCommit:
        typeof patch.notifyOnLocalCommit === 'boolean'
          ? patch.notifyOnLocalCommit
          : this.config.notifyOnLocalCommit,
      preScanAstOnly:
        typeof patch.preScanAstOnly === 'boolean' ? patch.preScanAstOnly : this.config.preScanAstOnly,
      repos: nextRepos,
      updatedAt: new Date().toISOString()
    };

    this.saveConfigToDisk();

    if (this.config.enabled) {
      if (!this.running || prevInterval !== this.config.pollIntervalSeconds || !prevEnabled) {
        this.start();
      }
    } else {
      this.stop();
    }

    const snapshot = cloneConfig(this.config);
    this.emit('config-updated', snapshot);
    return snapshot;
  }

  public async addRepo(
    repoPath: string,
    opts: Partial<AutopilotWatchedRepo> = {}
  ): Promise<AutopilotConfig> {
    if (typeof repoPath !== 'string' || !repoPath.trim()) {
      throw createValidationError('Vui lòng cung cấp đường dẫn repository hợp lệ (repoPath is required).', 400);
    }
    const resolved = path.resolve(repoPath.trim());
    if (!this.validateRepoPath(resolved)) {
      if (!isDirectorySync(resolved)) {
        throw createValidationError(
          `Thư mục repository không tồn tại (directory does not exist): ${resolved}`,
          400
        );
      }
      throw createValidationError(
        `Thư mục không phải là Git repository hợp lệ (not a valid Git repository): ${resolved}`,
        400
      );
    }

    const existingIdx = this.config.repos.findIndex((r) => path.resolve(r.repoPath) === resolved);
    const existing = existingIdx >= 0 ? this.config.repos[existingIdx] : undefined;

    let resolvedName = opts.repoName?.trim() || existing?.repoName;
    if (!resolvedName) {
      try {
        resolvedName = (await this.resolveRepoName(resolved)) || path.basename(resolved);
      } catch {
        resolvedName = path.basename(resolved);
      }
    }

    let initialHeadSha = opts.lastHeadSha ?? existing?.lastHeadSha;
    if (initialHeadSha === undefined) {
      try {
        initialHeadSha = await this.getHeadSha(resolved);
      } catch {
        initialHeadSha = undefined;
      }
    }

    const entry: AutopilotWatchedRepo = {
      repoPath: resolved,
      repoName: resolvedName,
      enabled: opts.enabled ?? existing?.enabled ?? true,
      autoScanInboxPrs: opts.autoScanInboxPrs ?? existing?.autoScanInboxPrs ?? true,
      autoScanLocalCommits: opts.autoScanLocalCommits ?? existing?.autoScanLocalCommits ?? true,
      ...(opts.lastCheckedAt ?? existing?.lastCheckedAt
        ? { lastCheckedAt: opts.lastCheckedAt ?? existing?.lastCheckedAt }
        : {}),
      ...(initialHeadSha ? { lastHeadSha: initialHeadSha } : {})
    };

    const nextRepos = [...this.config.repos];
    if (existingIdx >= 0) {
      nextRepos[existingIdx] = entry;
    } else {
      nextRepos.push(entry);
    }

    this.config = {
      ...this.config,
      repos: nextRepos,
      updatedAt: new Date().toISOString()
    };

    this.saveConfigToDisk();
    const snapshot = cloneConfig(this.config);
    this.emit('config-updated', snapshot);
    return snapshot;
  }

  public removeRepo(repoPath: string): AutopilotConfig {
    const resolved = path.resolve(repoPath.trim());
    const nextRepos = this.config.repos.filter((r) => path.resolve(r.repoPath) !== resolved);
    if (nextRepos.length !== this.config.repos.length) {
      this.config = {
        ...this.config,
        repos: nextRepos,
        updatedAt: new Date().toISOString()
      };
      this.saveConfigToDisk();
      this.emit('config-updated', cloneConfig(this.config));
    }
    return cloneConfig(this.config);
  }

  public start(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    const intervalMs = clampPollIntervalSeconds(this.config.pollIntervalSeconds) * 1000;
    this.running = true;
    this.nextPollAt = new Date(Date.now() + intervalMs).toISOString();

    const handle = setInterval(() => {
      if (!this.running) return;
      this.nextPollAt = new Date(Date.now() + intervalMs).toISOString();
      void this.runPoll(false).catch(() => {
        // Background poll errors are swallowed safely to keep daemon alive
      });
    }, intervalMs);
    handle.unref();
    this.timer = handle;
  }

  public stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.running = false;
    this.nextPollAt = undefined;
  }

  public markEventRead(eventId: string): boolean {
    const target = this.events.find((e) => e.id === eventId);
    if (!target) return false;
    if (!target.read) {
      target.read = true;
      this.saveRuntimeStateToDisk();
      this.emit('status-changed', this.getStatus());
    }
    return true;
  }

  public markAllRead(): number {
    let marked = 0;
    for (const ev of this.events) {
      if (!ev.read) {
        ev.read = true;
        marked++;
      }
    }
    if (marked > 0) {
      this.saveRuntimeStateToDisk();
      this.emit('status-changed', this.getStatus());
    }
    return marked;
  }

  public pollNow(): Promise<AutopilotEvent[]> {
    return this.runPoll(true);
  }

  private runPoll(explicit: boolean): Promise<AutopilotEvent[]> {
    if (this.activePollPromise) {
      return this.activePollPromise;
    }

    const promise = this.executePoll(explicit).finally(() => {
      if (this.activePollPromise === promise) {
        this.activePollPromise = null;
      }
    });
    this.activePollPromise = promise;
    return promise;
  }

  private pushEvent(event: AutopilotEvent): void {
    this.events.unshift(event);
    if (this.events.length > this.maxEvents) {
      this.events.length = this.maxEvents;
    }
    this.emit('event', cloneEvent(event));
  }

  private async maybeNotify(event: AutopilotEvent): Promise<void> {
    if (!this.enableOsNotifications) return;

    const shouldNotify =
      (event.kind === 'broken-build-alert' && this.config.notifyOnBrokenBuild) ||
      (event.kind === 'new-pr-prescanned' &&
        (this.config.notifyOnNewPr ||
          ((event.brokenExternalCallers ?? 0) > 0 && this.config.notifyOnBrokenBuild))) ||
      (event.kind === 'local-commit-prescanned' && this.config.notifyOnLocalCommit) ||
      (event.kind === 'selector-broken-alert' && this.config.notifyOnBrokenBuild);

    if (!shouldNotify) return;

    try {
      await this.sendNotification(event.title, event.subtitle);
    } catch {
      // Never let OS notification errors interrupt polling
    }
  }

  private findMatchingWatchedRepo(
    item: InboxPrItem,
    inboxRepos: AutopilotWatchedRepo[]
  ): AutopilotWatchedRepo | undefined {
    if (item.localRepoPath) {
      const resolvedItemPath = path.resolve(item.localRepoPath);
      const exact = inboxRepos.find((r) => path.resolve(r.repoPath) === resolvedItemPath);
      if (exact) return exact;
    }
    const slugLower = item.repoFullName.trim().toLowerCase();
    if (slugLower) {
      return inboxRepos.find(
        (r) =>
          r.repoName.trim().toLowerCase() === slugLower ||
          path.basename(r.repoPath).toLowerCase() === slugLower.split('/').pop()
      );
    }
    return undefined;
  }

  private async executePoll(explicit: boolean): Promise<AutopilotEvent[]> {
    const pollTimestamp = new Date().toISOString();
    const enabledRepos = this.config.repos.filter((r) => r.enabled);
    const emitted: AutopilotEvent[] = [];
    const pollErrors: string[] = [];
    const prevLastError = this.lastError;
    let configDirty = false;
    let stateDirty = false;
    const preScanProvider: StartReviewRequest['provider'] = this.config.preScanAstOnly
      ? 'ast-only'
      : 'claude-cli';
    const modeTag = this.config.preScanAstOnly ? '0đ AST' : 'AI + AST';

    // 1. Check local commit HEAD changes on watched repos
    for (const repo of enabledRepos) {
      if (!repo.autoScanLocalCommits) continue;
      if (!this.validateRepoPath(repo.repoPath)) {
        pollErrors.push(`Không tìm thấy thư mục repo: ${repo.repoName}`);
        continue;
      }

      let currentSha: string | undefined;
      try {
        currentSha = await this.getHeadSha(repo.repoPath);
      } catch (err) {
        currentSha = undefined;
        const msg = err instanceof Error ? err.message : String(err);
        if (msg) pollErrors.push(`[${repo.repoName}] git HEAD: ${msg}`);
      }

      repo.lastCheckedAt = pollTimestamp;
      configDirty = true;

      if (!currentSha) continue;

      const localKey = `${repo.repoPath}::${currentSha}`;
      const shaChanged = repo.lastHeadSha !== undefined && repo.lastHeadSha !== currentSha;
      const alreadyScanned = this.scannedLocalKeys.has(localKey);
      const unreviewedOnExplicitPoll =
        explicit && repo.lastHeadSha === undefined && !alreadyScanned;

      if ((shaChanged && !alreadyScanned) || unreviewedOnExplicitPoll) {
        recordBoundedKey(this.scannedLocalKeys, localKey);
        stateDirty = true;
        repo.lastHeadSha = currentSha;
        configDirty = true;

        if (this.startPreScan) {
          try {
            const defaultBranchBaseRef = await resolveDefaultBranchCommitBaseRef(
              repo.repoPath,
              currentSha
            );
            const scanResult = await this.startPreScan({
              repoPath: repo.repoPath,
              ...(defaultBranchBaseRef ? { baseRef: defaultBranchBaseRef } : {}),
              headRef: currentSha,
              provider: preScanProvider,
              smartScope: true
            });

            if (scanResult) {
              const broken = scanResult.brokenExternalCallers ?? 0;
              const critical = scanResult.criticalCount ?? 0;
              const shortSha = currentSha.slice(0, 7);
              const kind: AutopilotEvent['kind'] =
                broken > 0 ? 'broken-build-alert' : 'local-commit-prescanned';

              const detailParts: string[] = [];
              if (typeof scanResult.healthScore === 'number') {
                detailParts.push(`Health ${scanResult.healthScore}/100`);
              }
              if (broken > 0) {
                detailParts.push(`${broken} caller vỡ build`);
              }
              if (critical > 0) {
                detailParts.push(`${critical} lỗi Critical`);
              }

              const event: AutopilotEvent = {
                id: `ap-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`,
                kind,
                repoPath: repo.repoPath,
                repoName: repo.repoName,
                title:
                  broken > 0
                    ? `Vỡ build trên ${repo.repoName} (${shortSha})`
                    : `Quét sẵn commit ${shortSha} · ${repo.repoName}`,
                subtitle:
                  detailParts.length > 0
                    ? `${detailParts.join(' · ')} (${modeTag})`
                    : `Đã quét sẵn ${modeTag} cho commit ${shortSha}`,
                runId: scanResult.runId,
                ...(typeof scanResult.healthScore === 'number'
                  ? { healthScore: scanResult.healthScore }
                  : {}),
                brokenExternalCallers: broken,
                ...(typeof scanResult.brokenSelectors === 'number'
                  ? { brokenSelectors: scanResult.brokenSelectors }
                  : {}),
                criticalCount: critical,
                createdAt: new Date().toISOString(),
                read: false
              };

              this.pushEvent(event);
              stateDirty = true;
              emitted.push(event);
              await this.maybeNotify(event);
            }
          } catch (err) {
            // Isolate per-repo scan failure so other repos continue polling, while surfacing lastError
            const msg = err instanceof Error ? err.message : String(err);
            pollErrors.push(`[${repo.repoName}] pre-scan thất bại: ${msg}`);
          }
        }
      } else if (shaChanged || repo.lastHeadSha === undefined) {
        // Update lastHeadSha on branch switch back to an already-scanned commit or initial baseline without re-scanning
        repo.lastHeadSha = currentSha;
        configDirty = true;
      }
    }

    // 2. Check open GitHub Inbox PRs for repos with autoScanInboxPrs enabled
    const inboxRepos = enabledRepos.filter(
      (r) => r.autoScanInboxPrs && this.validateRepoPath(r.repoPath)
    );
    if (inboxRepos.length > 0) {
      try {
        const inbox = await this.fetchInbox(inboxRepos.map((r) => r.repoPath));
        for (const repo of inboxRepos) {
          repo.lastCheckedAt = pollTimestamp;
          configDirty = true;
        }

        if (inbox?.error && inbox.error.trim().length > 0) {
          pollErrors.push(`GitHub Inbox: ${inbox.error.trim()}`);
        } else if (inbox && inbox.ghAuthenticated === false) {
          pollErrors.push('GitHub CLI (gh) chưa đăng nhập hoặc không thể truy cập GitHub Inbox.');
        }

        const items = Array.isArray(inbox?.items) ? inbox.items : [];
        for (const item of items) {
          if (item.isDraft || item.role === 'authored') continue;

          const matchedRepo = this.findMatchingWatchedRepo(item, inboxRepos);
          if (!matchedRepo) continue;

          const itemWithOid = item as InboxPrItem & { headRefOid?: string };
          const revision =
            itemWithOid.headRefOid?.trim() ||
            item.updatedAt?.trim() ||
            item.headRef?.trim() ||
            'v1';
          const prKey = `${matchedRepo.repoPath}::pr#${item.number}::${revision}`;

          if (this.scannedPrKeys.has(prKey)) {
            continue;
          }

          if (!this.startPreScan) {
            recordBoundedKey(this.scannedPrKeys, prKey);
            stateDirty = true;
            continue;
          }

          try {
            const scanResult = await this.startPreScan({
              repoPath: matchedRepo.repoPath,
              prNumber: item.number,
              ...(item.baseRef ? { baseRef: item.baseRef } : {}),
              ...(item.headRef ? { headRef: item.headRef } : {}),
              provider: preScanProvider,
              smartScope: true
            });

            if (scanResult) {
              recordBoundedKey(this.scannedPrKeys, prKey);
              stateDirty = true;
              const broken = scanResult.brokenExternalCallers ?? 0;
              const critical = scanResult.criticalCount ?? 0;
              const detailParts: string[] = [];
              if (typeof scanResult.healthScore === 'number') {
                detailParts.push(`Health ${scanResult.healthScore}/100`);
              }
              if (broken > 0) {
                detailParts.push(`${broken} vỡ build`);
              }
              if (critical > 0) {
                detailParts.push(`${critical} Critical`);
              }

              const event: AutopilotEvent = {
                id: `ap-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`,
                kind: 'new-pr-prescanned',
                repoPath: matchedRepo.repoPath,
                repoName: matchedRepo.repoName,
                title: `PR #${item.number}: ${item.title || scanResult.prTitle || `PR #${item.number}`}`,
                subtitle:
                  detailParts.length > 0
                    ? `${matchedRepo.repoName} · ${detailParts.join(' · ')} (${modeTag})`
                    : `${matchedRepo.repoName} · Đã quét sẵn ${modeTag}`,
                runId: scanResult.runId,
                prNumber: item.number,
                ...(typeof scanResult.healthScore === 'number'
                  ? { healthScore: scanResult.healthScore }
                  : {}),
                brokenExternalCallers: broken,
                ...(typeof scanResult.brokenSelectors === 'number'
                  ? { brokenSelectors: scanResult.brokenSelectors }
                  : {}),
                criticalCount: critical,
                createdAt: new Date().toISOString(),
                read: false
              };

              this.pushEvent(event);
              emitted.push(event);
              await this.maybeNotify(event);
            }
          } catch (err) {
            // Isolate per-PR scan failure while recording error visibility
            const msg = err instanceof Error ? err.message : String(err);
            pollErrors.push(`[${matchedRepo.repoName} PR #${item.number}] ${msg}`);
          }
        }
      } catch (err) {
        // Isolate inbox fetch failure (e.g. offline or gh unauthenticated) while surfacing lastError
        const msg = err instanceof Error ? err.message : String(err);
        pollErrors.push(`GitHub Inbox (gh): ${msg || 'Lỗi không xác định khi gọi gh CLI'}`);
      }
    }

    this.lastPollAt = pollTimestamp;
    this.lastError =
      pollErrors.length > 0 ? Array.from(new Set(pollErrors)).join(' | ').slice(0, 500) : undefined;
    if (this.running) {
      const intervalMs = clampPollIntervalSeconds(this.config.pollIntervalSeconds) * 1000;
      this.nextPollAt = new Date(Date.now() + intervalMs).toISOString();
    }

    if (configDirty) {
      try {
        this.saveConfigToDisk();
      } catch {
        // Non-fatal if disk write fails transiently during background poll
      }
    }

    if (stateDirty) {
      try {
        this.saveRuntimeStateToDisk();
      } catch {
        // Non-fatal if state write fails transiently during background poll
      }
    }

    if (emitted.length > 0 || this.lastError !== prevLastError) {
      this.emit('status-changed', this.getStatus());
    }

    return emitted.map(cloneEvent);
  }
}
