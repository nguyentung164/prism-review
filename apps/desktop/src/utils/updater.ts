import type { EnvironmentStatus } from '@prism/shared';
import {
  ENGINE_URL,
  getDesktopDiagnosticsReport,
  getLatestReleaseFromEngine,
  isTauri,
  openExternalUrl
} from '../api/client';

export const GITHUB_RELEASES_URL = 'https://github.com/nguyentung164/prism-review/releases';

export interface AppUpdateCheckResult {
  status: 'up-to-date' | 'available' | 'installed' | 'web-mode' | 'unconfigured' | 'error';
  version?: string;
  notes?: string;
  message: string;
  openReleaseUrl?: string;
  installAndRelaunch?: () => Promise<void>;
}

function compareSemver(a: string, b: string): number {
  const parse = (v: string) =>
    v
      .trim()
      .replace(/^v/i, '')
      .split(/[-+]/)[0]
      .split('.')
      .map((part) => Number.parseInt(part, 10) || 0);
  const pa = parse(a);
  const pb = parse(b);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i += 1) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

async function getCurrentDesktopVersion(): Promise<string> {
  try {
    const { getVersion } = await import('@tauri-apps/api/app');
    return await getVersion();
  } catch {
    const diag = await getDesktopDiagnosticsReport();
    return diag?.appVersion ?? '0.1.1';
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
    const isPrivateOrMissingReleaseJson =
      lower.includes('valid release json') ||
      lower.includes('release json') ||
      lower.includes('pubkey') ||
      lower.includes('public key') ||
      lower.includes('404');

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

function redactPathsAndSecrets(text: string): string {
  return text
    .replace(/(ghp_|gho_|ghu_|github_pat_|sk-ant-|sk-)[A-Za-z0-9_-]{10,}/g, '$1[REDACTED]')
    .replace(/(X-Prism-Token:\s*)[A-Za-z0-9_-]+/gi, '$1[REDACTED]');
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
    `- App Version: ${desktop?.appVersion ?? '0.1.1'}`,
    `- Platform / Arch: ${desktop ? `${desktop.platform}/${desktop.arch}` : navigator.platform}`,
    `- Engine URL: ${desktop?.engineUrl ?? ENGINE_URL}`,
    `- Engine Reachable: ${desktop ? String(desktop.engineReachable) : 'unknown'}`,
    `- Engine Source: ${desktop?.engineSource ?? 'browser-session'}`,
    ...(desktop?.engineChildState ? [`- Engine Child State: ${desktop.engineChildState}`] : []),
    `- Log File: ${desktop?.logPath ?? 'N/A'}`
  ];

  if (envStatus) {
    lines.push(
      `- CLI gh: ${envStatus.gh.installed ? `installed (auth=${envStatus.gh.authenticated})` : 'missing'}`,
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
