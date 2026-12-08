import type { EnvironmentStatus } from '@prism/shared';
import {
  ENGINE_URL,
  getDesktopDiagnosticsReport,
  getLatestReleaseFromEngine,
  isTauri,
  openExternalUrl
} from '../api/client';

export const GITHUB_RELEASES_URL = 'https://github.com/nguyentung164/prism-review/releases';
export const CURRENT_APP_VERSION = '0.1.2';

export interface AppUpdateCheckResult {
  status: 'up-to-date' | 'available' | 'installed' | 'web-mode' | 'unconfigured' | 'error';
  version?: string;
  notes?: string;
  message: string;
  openReleaseUrl?: string;
  installAndRelaunch?: () => Promise<void>;
}

export function compareSemver(a: string, b: string): number {
  const parse = (v: string): { core: number[]; prerelease: string[] } => {
    const cleaned = v.trim().replace(/^v/i, '').split('+')[0] ?? '';
    const dashIdx = cleaned.indexOf('-');
    const coreStr = dashIdx >= 0 ? cleaned.slice(0, dashIdx) : cleaned;
    const preStr = dashIdx >= 0 ? cleaned.slice(dashIdx + 1) : '';
    const core = coreStr
      .split('.')
      .map((part) => Number.parseInt(part, 10) || 0);
    const prerelease = preStr
      ? preStr.split('.').filter((part) => part.length > 0)
      : [];
    return { core, prerelease };
  };

  const pa = parse(a);
  const pb = parse(b);
  const len = Math.max(pa.core.length, pb.core.length, 3);
  for (let i = 0; i < len; i += 1) {
    const diff = (pa.core[i] ?? 0) - (pb.core[i] ?? 0);
    if (diff !== 0) return diff;
  }

  // SemVer 2.0.0 §11.3: a release version has higher precedence than a pre-release (0.1.1-beta.1 < 0.1.1)
  if (pa.prerelease.length === 0 && pb.prerelease.length === 0) return 0;
  if (pa.prerelease.length === 0) return 1;
  if (pb.prerelease.length === 0) return -1;

  const preLen = Math.max(pa.prerelease.length, pb.prerelease.length);
  for (let i = 0; i < preLen; i += 1) {
    const idA = pa.prerelease[i];
    const idB = pb.prerelease[i];
    if (idA === undefined) return -1;
    if (idB === undefined) return 1;
    if (idA === idB) continue;

    const numA = /^\d+$/.test(idA);
    const numB = /^\d+$/.test(idB);
    if (numA && numB) {
      const diff = Number.parseInt(idA, 10) - Number.parseInt(idB, 10);
      if (diff !== 0) return diff;
    } else if (numA !== numB) {
      // SemVer 2.0.0 §11.4.3: numeric identifiers always have lower precedence than non-numeric
      return numA ? -1 : 1;
    } else {
      return idA < idB ? -1 : 1;
    }
  }
  return 0;
}

async function getCurrentDesktopVersion(): Promise<string> {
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
      message: 'Tự động cập nhật chỉ hoạt động trên ứng dụng Desktop PrismReview.'
    };
  }

  try {
    const { check } = await import('@tauri-apps/plugin-updater');
    const update = await check();
    if (!update) {
      return {
        status: 'up-to-date',
        message: 'Bạn đang dùng phiên bản mới nhất của PrismReview.'
      };
    }

    return {
      status: 'available',
      version: update.version,
      notes: update.body ?? undefined,
      message: `Đã có phiên bản mới v${update.version}. Bấm Cài đặt & Khởi động lại để cập nhật ngay.`,
      installAndRelaunch: async () => {
        await update.downloadAndInstall();
        const { relaunch } = await import('@tauri-apps/plugin-process');
        await relaunch();
      }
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
          return {
            status: 'available',
            version: latest.version,
            notes: latest.notes,
            openReleaseUrl: latest.htmlUrl || GITHUB_RELEASES_URL,
            message: `Đã có bản mới v${latest.version} trên GitHub Releases (repo Private — bấm "Mở Releases" để tải bản cài mới).`
          };
        }
        return {
          status: 'up-to-date',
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
