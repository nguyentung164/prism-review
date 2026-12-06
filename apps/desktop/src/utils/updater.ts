import type { EnvironmentStatus } from '@prism/shared';
import {
  ENGINE_URL,
  getDesktopDiagnosticsReport,
  isTauri,
  openExternalUrl
} from '../api/client';

export const GITHUB_RELEASES_URL = 'https://github.com/nguyentung164/prism-review/releases';

export interface AppUpdateCheckResult {
  status: 'up-to-date' | 'available' | 'installed' | 'web-mode' | 'unconfigured' | 'error';
  version?: string;
  notes?: string;
  message: string;
  installAndRelaunch?: () => Promise<void>;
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
    if (lower.includes('pubkey') || lower.includes('public key') || lower.includes('404')) {
      return {
        status: 'unconfigured',
        message: 'Chưa có bản phát hành Auto-Update mới trên GitHub Releases.'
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
    `- App Version: ${desktop?.appVersion ?? '0.1.0'}`,
    `- Platform / Arch: ${desktop ? `${desktop.platform}/${desktop.arch}` : navigator.platform}`,
    `- Engine URL: ${desktop?.engineUrl ?? ENGINE_URL}`,
    `- Engine Reachable: ${desktop ? String(desktop.engineReachable) : 'unknown'}`,
    `- Engine Source: ${desktop?.engineSource ?? 'browser-session'}`,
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
