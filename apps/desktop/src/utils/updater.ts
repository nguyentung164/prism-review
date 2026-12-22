import {
  AUTO_UPDATE_INITIAL_DELAY_MS,
  AUTO_UPDATE_INTERVAL_MS,
  GITHUB_RELEASES_URL,
  SKIPPED_VERSION_STORAGE_KEY,
  buildReleaseTagUrl,
  compareSemver,
  createDownloadProgressTracker,
  formatBytes,
  formatReleaseDateVi,
  isVersionSkipped,
  parseInlineMarkdown,
  parseReleaseNotes,
  type AppUpdatePhase,
  type AppUpdateProgress,
  type EnvironmentStatus,
  type ReleaseNoteBlock,
  type ReleaseNoteInlineSpan,
  type UpdaterDownloadEventLike
} from '@prism/shared';
import {
  ENGINE_URL,
  getDesktopDiagnosticsReport,
  getLatestReleaseFromEngine,
  isTauri,
  openExternalUrl
} from '../api/client';

export {
  AUTO_UPDATE_INITIAL_DELAY_MS,
  AUTO_UPDATE_INTERVAL_MS,
  GITHUB_RELEASES_URL,
  SKIPPED_VERSION_STORAGE_KEY,
  buildReleaseTagUrl,
  compareSemver,
  createDownloadProgressTracker,
  formatBytes,
  formatReleaseDateVi,
  isVersionSkipped,
  parseInlineMarkdown,
  parseReleaseNotes,
  type AppUpdatePhase,
  type AppUpdateProgress,
  type ReleaseNoteBlock,
  type ReleaseNoteInlineSpan,
  type UpdaterDownloadEventLike
};

export const CURRENT_APP_VERSION = '0.1.12';

export interface AppUpdateInfo {
  currentVersion: string;
  version: string;
  publishedAt?: string;
  notes?: string;
  openReleaseUrl: string;
  canAutoInstall: boolean;
  download?: (onProgress: (progress: AppUpdateProgress) => void) => Promise<void>;
  installAndRelaunch?: () => Promise<void>;
  dispose?: () => Promise<void>;
}

export interface AppUpdateBannerState {
  phase: AppUpdatePhase;
  update: AppUpdateInfo | null;
  progress: AppUpdateProgress | null;
  errorMessage?: string | null;
}

export interface AppUpdateCheckResult {
  status: 'up-to-date' | 'available' | 'installed' | 'web-mode' | 'unconfigured' | 'error';
  currentVersion?: string;
  version?: string;
  publishedAt?: string;
  notes?: string;
  message: string;
  openReleaseUrl?: string;
  update?: AppUpdateInfo;
  installAndRelaunch?: () => Promise<void>;
}

export function getSkippedUpdateVersion(
  storage?: Pick<Storage, 'getItem'> | null
): string | null {
  try {
    const store = storage ?? (typeof window !== 'undefined' ? window.localStorage : null);
    const raw = store?.getItem(SKIPPED_VERSION_STORAGE_KEY)?.trim();
    return raw ? raw : null;
  } catch {
    return null;
  }
}

export function setSkippedUpdateVersion(
  version: string | null,
  storage?: Pick<Storage, 'setItem' | 'removeItem'> | null
): void {
  try {
    const store = storage ?? (typeof window !== 'undefined' ? window.localStorage : null);
    if (!store) return;
    if (!version || !version.trim()) {
      store.removeItem(SKIPPED_VERSION_STORAGE_KEY);
    } else {
      store.setItem(SKIPPED_VERSION_STORAGE_KEY, version.trim().replace(/^v/i, ''));
    }
  } catch {
    // Ignore storage quota / privacy mode failures
  }
}

export async function getCurrentDesktopVersion(): Promise<string> {
  if (!isTauri()) return CURRENT_APP_VERSION;
  try {
    const { getVersion } = await import('@tauri-apps/api/app');
    return await getVersion();
  } catch {
    const diag = await getDesktopDiagnosticsReport();
    return diag?.appVersion ?? CURRENT_APP_VERSION;
  }
}

export async function checkForAppUpdate(): Promise<AppUpdateCheckResult> {
  if (!isTauri()) {
    return {
      status: 'web-mode',
      currentVersion: CURRENT_APP_VERSION,
      message: 'Tự động cập nhật chỉ hoạt động trên ứng dụng Desktop PrismReview.'
    };
  }

  try {
    const { check } = await import('@tauri-apps/plugin-updater');
    const update = await check();
    if (!update) {
      const currentVersion = await getCurrentDesktopVersion();
      return {
        status: 'up-to-date',
        currentVersion,
        version: currentVersion,
        message: `Bạn đang dùng phiên bản mới nhất của PrismReview (v${currentVersion}).`
      };
    }

    const currentVersion = update.currentVersion || (await getCurrentDesktopVersion());
    const releaseUrl = buildReleaseTagUrl(update.version);
    let downloaded = false;
    let disposed = false;

    const download = async (onProgress: (progress: AppUpdateProgress) => void) => {
      const handleEvent = createDownloadProgressTracker(onProgress);
      await update.download((ev) => handleEvent(ev));
      downloaded = true;
    };

    const installAndRelaunch = async () => {
      if (!downloaded) {
        await update.download(() => {});
        downloaded = true;
      }

      // Stop the bundled Node.js sidecar before replacing files so Windows NSIS
      // never hits "Can't write: ...\engine\bin\node.exe".
      try {
        const { invoke } = await import('@tauri-apps/api/core');
        await invoke('prepare_for_update');
      } catch {
        // Ignore if running in an older shell that does not expose prepare_for_update
      }

      try {
        await update.install();
      } catch (installErr) {
        try {
          const { invoke } = await import('@tauri-apps/api/core');
          await invoke('resume_engine_after_update_cancel');
        } catch {
          // Best-effort recovery if the user cancelled or the installer failed
        }
        throw installErr;
      }

      const { relaunch } = await import('@tauri-apps/plugin-process');
      await relaunch();
    };

    const dispose = async () => {
      if (disposed) return;
      disposed = true;
      try {
        await update.close();
      } catch {
        // Ignore already-closed resource errors
      }
    };

    const updateInfo: AppUpdateInfo = {
      currentVersion,
      version: update.version,
      publishedAt: update.date ?? undefined,
      notes: update.body ?? undefined,
      openReleaseUrl: releaseUrl,
      canAutoInstall: true,
      download,
      installAndRelaunch,
      dispose
    };

    return {
      status: 'available',
      currentVersion,
      version: update.version,
      publishedAt: update.date ?? undefined,
      notes: update.body ?? undefined,
      openReleaseUrl: releaseUrl,
      update: updateInfo,
      message: `Đã có phiên bản mới v${update.version}. Bấm Tải & Cập nhật ngay để nâng cấp.`,
      installAndRelaunch
    };
  } catch (err) {
    const raw = err instanceof Error ? err.message : String(err);
    const lower = raw.toLowerCase();

    const isNetworkOrOfflineError =
      lower.includes('error sending request') ||
      lower.includes('network') ||
      lower.includes('dns') ||
      lower.includes('enotfound') ||
      lower.includes('econnrefused') ||
      lower.includes('econnreset') ||
      lower.includes('timed out') ||
      lower.includes('timeout') ||
      lower.includes('offline') ||
      lower.includes('failed to fetch') ||
      lower.includes('connection') ||
      lower.includes('tls') ||
      lower.includes('ssl');

    if (isNetworkOrOfflineError) {
      return {
        status: 'error',
        message: `Không thể kết nối máy chủ cập nhật (kiểm tra kết nối mạng / proxy / VPN rồi thử lại): ${raw}`
      };
    }

    const isSignatureOrPubkeyError =
      lower.includes('signature') ||
      lower.includes('pubkey') ||
      lower.includes('public key') ||
      lower.includes('minisign') ||
      lower.includes('invalid sig') ||
      lower.includes('verify');

    if (isSignatureOrPubkeyError) {
      return {
        status: 'error',
        openReleaseUrl: GITHUB_RELEASES_URL,
        message: `Lỗi xác thực chữ ký hoặc khóa công khai (pubkey) của bản cập nhật: ${raw}`
      };
    }

    const isPrivateOrMissingReleaseJson =
      lower.includes('valid release json') ||
      lower.includes('release json') ||
      lower.includes('404') ||
      lower.includes('401') ||
      lower.includes('403') ||
      lower.includes('not found');

    if (isPrivateOrMissingReleaseJson) {
      // Fallback for Private GitHub repos: query latest release via local authenticated `gh` CLI
      const [currentVersion, latest] = await Promise.all([
        getCurrentDesktopVersion(),
        getLatestReleaseFromEngine()
      ]);
      if (latest?.ok && latest.version) {
        if (compareSemver(latest.version, currentVersion) > 0) {
          const releaseUrl = latest.htmlUrl || buildReleaseTagUrl(latest.version);
          const updateInfo: AppUpdateInfo = {
            currentVersion,
            version: latest.version,
            publishedAt: latest.publishedAt,
            notes: latest.notes,
            openReleaseUrl: releaseUrl,
            canAutoInstall: false
          };
          return {
            status: 'available',
            currentVersion,
            version: latest.version,
            publishedAt: latest.publishedAt,
            notes: latest.notes,
            openReleaseUrl: releaseUrl,
            update: updateInfo,
            message: `Đã có bản mới v${latest.version} trên GitHub Releases (repo Private — bấm "Mở Releases" để tải bản cài mới).`
          };
        }
        return {
          status: 'up-to-date',
          currentVersion,
          version: currentVersion,
          message: `Bạn đang dùng phiên bản mới nhất của PrismReview (v${currentVersion}).`
        };
      }
      return {
        status: 'unconfigured',
        openReleaseUrl: GITHUB_RELEASES_URL,
        message:
          'Kho phát hành đang ở chế độ Private nên không thể tải tự động — bấm "Mở Releases" để kiểm tra bản mới trên GitHub.'
      };
    }
    return {
      status: 'error',
      message: `Không thể kiểm tra cập nhật: ${raw}`
    };
  }
}

export async function openGitHubReleases(): Promise<void> {
  await openExternalUrl(GITHUB_RELEASES_URL);
}

export function redactPathsAndSecrets(text: string): string {
  return (
    text
      // Query params: ?token=, &companionToken=, ?pair=, &code=, &deviceToken=, &api_key=
      .replace(
        /([?&](?:token|companionToken|deviceToken|pair|code|api_key|apiKey|access_token)=)[^&\s"'`<>]+/gi,
        '$1[REDACTED]'
      )
      // Credentialed URLs: https://user:pass@host
      .replace(/(https?:\/\/)([^/\s:@"'`]+):([^@\s"'`]+)@/gi, '$1[REDACTED]:[REDACTED]@')
      // JSON key-value secrets: "X-Prism-Token", "token", "deviceToken", "authorization", "X-API-Key", "cookie", etc.
      .replace(
        /("(?:x-prism-(?:companion-)?token|x-api-key|authorization|token|deviceToken|companionToken|accessToken|refreshToken|apiKey|cookie|set-cookie)"\s*:\s*")([^"\\]*(?:\\.[^"\\]*)*)(")/gi,
        '$1[REDACTED]$3'
      )
      // HTTP Cookie / Set-Cookie headers
      .replace(/((?:Set-)?Cookie\s*:\s*)[^\r\n"']+/gi, '$1[REDACTED]')
      // HTTP Authorization headers (Bearer, Basic, Token, Digest)
      .replace(
        /(Authorization\s*:\s*(?:Bearer|Basic|Token|Digest)\s+)[^\s"'`,}]+/gi,
        '$1[REDACTED]'
      )
      // Header & environment-variable secrets (X-Prism-Token, X-API-Key, PRISM_ENGINE_TOKEN, PRISM_COMPANION_TOKEN, GH_TOKEN, GITHUB_TOKEN, ANTHROPIC_API_KEY, OPENAI_API_KEY)
      .replace(
        /((?:X-Prism-(?:Companion-)?Token|X-API-Key|PRISM_ENGINE_TOKEN|PRISM_COMPANION_TOKEN|GH_TOKEN|GITHUB_TOKEN|ANTHROPIC_API_KEY|OPENAI_API_KEY)\s*[:=]\s*["']?)[^\s"'`,}]+/gi,
        '$1[REDACTED]'
      )
      // GitHub tokens (ghp_, gho_, ghu_, ghs_, ghr_, github_pat_) & AI provider API keys (sk-ant-, sk-)
      .replace(/(gh[psour]_)[A-Za-z0-9_]+/g, '$1[REDACTED]')
      .replace(/(github_pat_|sk-ant-|sk-)[A-Za-z0-9_-]{10,}/g, '$1[REDACTED]')
      // Standalone JWTs (eyJ...)
      .replace(/\beyJ[A-Za-z0-9_-]{6,}\.eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\b/g, '[REDACTED_JWT]')
      // Home directory paths (subpaths with optional spaces in username + bare paths)
      .replace(/\/Users\/([^\s/\r\n"'`:;,]+(?: [^\s/\r\n"'`:;,]+){0,2})\//g, '/Users/<user>/')
      .replace(/\/Users\/([^\s/\r\n"'`:;,]+)/g, '/Users/<user>')
      .replace(/\/home\/([^\s/\r\n"'`:;,]+(?: [^\s/\r\n"'`:;,]+){0,2})\//g, '/home/<user>/')
      .replace(/\/home\/([^\s/\r\n"'`:;,]+)/g, '/home/<user>')
      .replace(
        /([A-Za-z]:\\Users\\)([^\s\\\r\n"'`:;,<>|*?]+(?: [^\s\\\r\n"'`:;,<>|*?]+){0,2})\\/gi,
        '$1<user>\\'
      )
      .replace(/([A-Za-z]:\\Users\\)([^\s\\\r\n"'`:;,<>|*?]+)/gi, '$1<user>')
  );
}

export async function buildDiagnosticsMarkdown(
  envStatus: EnvironmentStatus | null,
  preloadedDesktop?: Awaited<ReturnType<typeof getDesktopDiagnosticsReport>>
): Promise<string> {
  const desktop =
    preloadedDesktop !== undefined ? preloadedDesktop : await getDesktopDiagnosticsReport();
  const lines: string[] = [
    '## PrismReview Diagnostics Report',
    `- Timestamp: ${new Date().toISOString()}`,
    `- Runtime: ${isTauri() ? `Tauri Desktop (${desktop?.platform ?? navigator.platform})` : 'Browser Web'}`,
    `- App Version: ${desktop?.appVersion ?? CURRENT_APP_VERSION}`,
    `- Platform / Arch: ${desktop ? `${desktop.platform}/${desktop.arch}` : navigator.platform}`,
    `- Engine URL: ${desktop?.engineUrl ?? ENGINE_URL}`,
    `- Engine Reachable: ${desktop ? String(desktop.engineReachable) : 'unknown'}`,
    `- Engine Source: ${desktop?.engineSource ?? 'browser-session'}`,
    ...(desktop?.engineChildState ? [`- Engine Child State: ${desktop.engineChildState}`] : []),
    `- Log File: ${desktop?.logPath ? redactPathsAndSecrets(desktop.logPath) : 'N/A'}`
  ];

  if (envStatus) {
    const ghAuthStatus =
      envStatus.gh.authenticated === undefined
        ? 'Chưa xác định'
        : String(envStatus.gh.authenticated);
    lines.push(
      `- CLI gh: ${envStatus.gh.installed ? `installed (auth=${ghAuthStatus})` : 'missing'}`,
      `- CLI claude: ${envStatus.claude.installed ? 'installed' : 'missing'}`,
      `- CLI codex: ${envStatus.codex.installed ? 'installed' : 'missing'}`,
      `- Hardware: ${envStatus.platform} ${envStatus.arch}${envStatus.cpuModel ? ` (${envStatus.cpuModel})` : ''} · ${envStatus.memoryGb ?? '?'}GB RAM`
    );
  }

  if (desktop?.logTail?.trim()) {
    lines.push(
      '',
      '### Engine Log (last 120 lines)',
      '```text',
      redactPathsAndSecrets(desktop.logTail.trim()),
      '```'
    );
  }

  return lines.join('\n');
}

export async function copyDiagnosticsReport(
  envStatus: EnvironmentStatus | null
): Promise<{ ok: boolean; logPath?: string }> {
  const desktop = await getDesktopDiagnosticsReport();
  const markdown = await buildDiagnosticsMarkdown(envStatus, desktop);
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(markdown);
      return { ok: true, logPath: desktop?.logPath };
    }
  } catch {
    // Fallback below
  }
  try {
    const textarea = document.createElement('textarea');
    textarea.value = markdown;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.top = '-9999px';
    document.body.appendChild(textarea);
    textarea.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(textarea);
    return { ok, logPath: desktop?.logPath };
  } catch {
    return { ok: false, logPath: desktop?.logPath };
  }
}
