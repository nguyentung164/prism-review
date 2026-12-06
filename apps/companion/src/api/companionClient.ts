import type {
  ArchifyDiagramBundle,
  AutopilotEvent,
  AutopilotStatusResponse,
  CompanionDevicePlatform,
  CompanionPairResponse,
  CompanionPermissionMode,
  CompanionVerifyResponse,
  FileSliceResponse,
  Finding,
  FindingDecision,
  FixPromptResult,
  GitHubPublishResult,
  PrWalkthroughBundle,
  ReviewRun
} from '@prism/shared';

export interface CompanionHostProfile {
  id: string;
  hostUrl: string;
  hostName: string;
  token: string;
  deviceId: string;
  deviceName: string;
  platform: CompanionDevicePlatform;
  permissionMode: CompanionPermissionMode;
  pairedAt: string;
}

const PROFILES_KEY = 'prism-companion-hosts-v1';
const ACTIVE_HOST_KEY = 'prism-companion-active-host-v1';

export function isTauriMobile(): boolean {
  return (
    typeof window !== 'undefined' &&
    ('__TAURI_INTERNALS__' in window || '__TAURI__' in window)
  );
}

export function detectMobilePlatform(): CompanionDevicePlatform {
  if (typeof navigator === 'undefined') return 'web';
  const ua = navigator.userAgent || '';
  const platform = navigator.platform || '';
  const touchPoints = navigator.maxTouchPoints || 0;
  if (/iPad/i.test(ua) || (platform === 'MacIntel' && touchPoints > 1)) return 'ipados';
  if (/iPhone|iPod/i.test(ua)) return 'ios';
  if (/Android/i.test(ua)) return 'android';
  return 'web';
}

export function defaultDeviceName(): string {
  const plat = detectMobilePlatform();
  if (plat === 'ios') return 'iPhone PrismReview';
  if (plat === 'ipados') return 'iPad PrismReview';
  if (plat === 'android') return 'Android PrismReview';
  return 'Mobile Browser';
}

export function normalizeHostUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return `http://${trimmed}`;
}

export interface ParsedPairingPayload {
  hostUrl: string;
  nonce: string;
  code: string;
}

/**
 * Parses either a scanned Companion PWA URL (`http://192.168.1.5:47892/?pair=...&code=...`)
 * or a native deep link (`prismcompanion://pair?host=...&nonce=...&code=...`).
 */
export function parsePairingInput(raw: string): ParsedPairingPayload | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'prismcompanion:') {
      const host = normalizeHostUrl(parsed.searchParams.get('host') || '');
      const nonce = parsed.searchParams.get('nonce') || parsed.searchParams.get('pair') || '';
      const code = parsed.searchParams.get('code') || '';
      if (host && code) return { hostUrl: host, nonce, code };
      return null;
    }
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      const nonce = parsed.searchParams.get('pair') || parsed.searchParams.get('nonce') || '';
      const code = parsed.searchParams.get('code') || '';
      if (code) {
        return { hostUrl: `${parsed.protocol}//${parsed.host}`, nonce, code };
      }
    }
  } catch {
    return null;
  }
  return null;
}

export function loadHostProfiles(): CompanionHostProfile[] {
  try {
    const raw = localStorage.getItem(PROFILES_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as CompanionHostProfile[]) : [];
  } catch {
    return [];
  }
}

export function saveHostProfiles(profiles: CompanionHostProfile[]): void {
  try {
    localStorage.setItem(PROFILES_KEY, JSON.stringify(profiles));
  } catch {
    // ignore storage failures
  }
}

export function loadActiveHostId(): string | null {
  try {
    return localStorage.getItem(ACTIVE_HOST_KEY);
  } catch {
    return null;
  }
}

export function saveActiveHostId(id: string | null): void {
  try {
    if (id) localStorage.setItem(ACTIVE_HOST_KEY, id);
    else localStorage.removeItem(ACTIVE_HOST_KEY);
  } catch {
    // ignore
  }
}

export async function pairWithHost(params: {
  hostUrl: string;
  nonce?: string;
  code: string;
  deviceName?: string;
}): Promise<CompanionHostProfile> {
  const hostUrl = normalizeHostUrl(params.hostUrl);
  if (!hostUrl) {
    throw new Error('Vui lòng nhập địa chỉ máy chủ Desktop (ví dụ: http://192.168.1.10:47892).');
  }
  const platform = detectMobilePlatform();
  const res = await fetch(`${hostUrl}/api/companion/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      nonce: params.nonce ?? '',
      code: params.code.replace(/\s+/g, '').trim(),
      deviceName: params.deviceName?.trim() || defaultDeviceName(),
      platform
    })
  });
  const text = await res.text();
  let json: unknown = {};
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    // non-json
  }
  if (!res.ok) {
    const msg =
      typeof json === 'object' && json && 'error' in json
        ? String((json as { error: unknown }).error)
        : `HTTP ${res.status}`;
    throw new Error(msg);
  }
  const data = json as CompanionPairResponse;
  return {
    id: `${hostUrl}::${data.device.id}`,
    hostUrl,
    hostName: data.hostName,
    token: data.token,
    deviceId: data.device.id,
    deviceName: data.device.deviceName,
    platform: data.device.platform,
    permissionMode: data.device.permissionMode,
    pairedAt: data.device.pairedAt
  };
}

export class CompanionApiClient {
  constructor(private readonly profile: CompanionHostProfile) {}

  private async request<T>(pathname: string, init?: RequestInit): Promise<T> {
    const headers = new Headers(init?.headers ?? {});
    headers.set('X-Prism-Companion-Token', this.profile.token);
    if (init?.body && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }
    const res = await fetch(`${this.profile.hostUrl}${pathname}`, {
      ...init,
      headers
    });
    const text = await res.text();
    let json: unknown = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      // ignore non-JSON
    }
    if (!res.ok) {
      const errMsg =
        typeof json === 'object' && json && 'error' in json
          ? String((json as { error: unknown }).error)
          : `HTTP ${res.status} ${res.statusText}`;
      const error = new Error(errMsg) as Error & { status?: number };
      error.status = res.status;
      throw error;
    }
    return json as T;
  }

  verify(): Promise<CompanionVerifyResponse> {
    return this.request<CompanionVerifyResponse>('/api/companion/verify');
  }

  listRuns(): Promise<ReviewRun[]> {
    return this.request<ReviewRun[]>('/api/runs');
  }

  getRun(runId: string): Promise<ReviewRun> {
    return this.request<ReviewRun>(`/api/runs/${encodeURIComponent(runId)}`);
  }

  getAutopilotStatus(): Promise<AutopilotStatusResponse> {
    return this.request<AutopilotStatusResponse>('/api/autopilot/status');
  }

  pollAutopilotNow(): Promise<{ newEvents: AutopilotEvent[]; status: AutopilotStatusResponse }> {
    return this.request('/api/autopilot/poll', {
      method: 'POST',
      body: JSON.stringify({})
    });
  }

  async getWalkthrough(runId: string): Promise<PrWalkthroughBundle> {
    const res = await this.request<{ walkthrough: PrWalkthroughBundle }>(
      `/api/runs/${encodeURIComponent(runId)}/walkthrough`
    );
    return res.walkthrough;
  }

  getArchify(runId: string): Promise<ArchifyDiagramBundle> {
    return this.request<ArchifyDiagramBundle>(`/api/runs/${encodeURIComponent(runId)}/archify`);
  }

  getFileSlice(
    repoPath: string,
    filePath: string,
    line: number,
    radius = 8
  ): Promise<FileSliceResponse> {
    const q = new URLSearchParams({
      repoPath,
      filePath,
      line: String(line),
      radius: String(radius)
    });
    return this.request<FileSliceResponse>(`/api/repo/file-slice?${q.toString()}`);
  }

  updateFinding(
    runId: string,
    findingId: string,
    patch: { decision?: FindingDecision; editedMessage?: string; falsePositiveReason?: string }
  ): Promise<Finding> {
    return this.request<Finding>(
      `/api/runs/${encodeURIComponent(runId)}/findings/${encodeURIComponent(findingId)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(patch)
      }
    );
  }

  generateFixPrompt(runId: string): Promise<FixPromptResult> {
    return this.request<FixPromptResult>(
      `/api/runs/${encodeURIComponent(runId)}/fix-prompt`,
      {
        method: 'POST',
        body: JSON.stringify({ runId, language: 'vi', includeRepoBlueprint: true })
      }
    );
  }

  publishGitHubDraft(runId: string): Promise<GitHubPublishResult> {
    return this.request<GitHubPublishResult>(
      `/api/runs/${encodeURIComponent(runId)}/publish-github`,
      {
        method: 'POST',
        body: JSON.stringify({ event: 'COMMENT', onlyAccepted: true, dryRun: false })
      }
    );
  }
}
