import type {
  AiBudgetStatusResponse,
  AiSlopRadarReport,
  ArchifyDiagramBundle,
  AutopilotEvent,
  AutopilotStatusResponse,
  BatchFindingUpdateItem,
  BatchFindingUpdateResponse,
  CompanionDevicePlatform,
  CompanionMobileSyncEvent,
  CompanionPairResponse,
  CompanionPermissionMode,
  CompanionVerifyResponse,
  CreateManualFindingRequest,
  CreateManualFindingResponse,
  CrossExamReport,
  FileSliceResponse,
  Finding,
  FindingDecision,
  FixPromptResult,
  FullStackMonorepoReport,
  GitHubPublishRequest,
  GitHubPublishResult,
  InboxPrItem,
  InboxResponse,
  PrWalkthroughBundle,
  ReviewRun,
  ScanProgressEvent,
  StartReviewRequest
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
  revoked?: boolean;
}

export type ExtendedMobileSyncEvent =
  | CompanionMobileSyncEvent
  | { type: 'run_deleted'; runId: string; ts: number }
  | { type: 'finding_deleted'; runId: string; findingId?: string; ts: number };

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
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  try {
    const parsed = new URL(withScheme);
    const cleanPath = parsed.pathname.replace(/\/+$/, '');
    return `${parsed.protocol}//${parsed.host}${cleanPath}`;
  } catch {
    return withScheme.replace(/[?#].*$/, '').replace(/\/+$/, '');
  }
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

  async pingLatency(): Promise<number> {
    const start = performance.now();
    await fetch(`${this.profile.hostUrl}/api/ping`, { cache: 'no-store' });
    return Math.max(1, Math.round(performance.now() - start));
  }

  getProfile(): CompanionHostProfile {
    return this.profile;
  }

  listRuns(): Promise<ReviewRun[]> {
    return this.request<ReviewRun[]>('/api/runs');
  }

  getRun(runId: string): Promise<ReviewRun> {
    return this.request<ReviewRun>(`/api/runs/${encodeURIComponent(runId)}`);
  }

  getGitHubInbox(repoPaths: string[]): Promise<InboxResponse | InboxPrItem[]> {
    const q = new URLSearchParams();
    for (const p of repoPaths) {
      if (p.trim()) q.append('repoPath', p.trim());
    }
    const suffix = q.toString() ? `?${q.toString()}` : '';
    return this.request<InboxResponse | InboxPrItem[]>(`/api/inbox${suffix}`);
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

  markAllAutopilotRead(): Promise<AutopilotStatusResponse> {
    return this.request<AutopilotStatusResponse>('/api/autopilot/events/read-all', {
      method: 'POST',
      body: JSON.stringify({})
    });
  }

  markAutopilotEventRead(eventId: string): Promise<AutopilotStatusResponse> {
    return this.request<AutopilotStatusResponse>(
      `/api/autopilot/events/${encodeURIComponent(eventId)}/read`,
      {
        method: 'POST',
        body: JSON.stringify({})
      }
    );
  }

  getAiBudget(): Promise<AiBudgetStatusResponse> {
    return this.request<AiBudgetStatusResponse>('/api/ai/budget');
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

  getSlopRadar(runId: string): Promise<AiSlopRadarReport> {
    return this.request<AiSlopRadarReport>(`/api/runs/${encodeURIComponent(runId)}/slop-radar`);
  }

  getCrossExam(runId: string): Promise<{ report: CrossExamReport | null }> {
    return this.request<{ report: CrossExamReport | null }>(
      `/api/runs/${encodeURIComponent(runId)}/cross-exam`
    );
  }

  runCrossExam(runId: string): Promise<{ report: CrossExamReport; run: ReviewRun }> {
    return this.request<{ report: CrossExamReport; run: ReviewRun }>(
      `/api/runs/${encodeURIComponent(runId)}/cross-exam`,
      {
        method: 'POST',
        body: JSON.stringify({ defenseProvider: 'auto' })
      }
    );
  }

  getFullStack(runId: string): Promise<FullStackMonorepoReport> {
    return this.request<FullStackMonorepoReport>(
      `/api/runs/${encodeURIComponent(runId)}/fullstack`
    );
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

  batchUpdateFindings(
    runId: string,
    updates: BatchFindingUpdateItem[]
  ): Promise<BatchFindingUpdateResponse> {
    return this.request<BatchFindingUpdateResponse>(
      `/api/runs/${encodeURIComponent(runId)}/findings/batch`,
      {
        method: 'PATCH',
        body: JSON.stringify({ updates })
      }
    );
  }

  createManualFinding(
    runId: string,
    payload: CreateManualFindingRequest
  ): Promise<CreateManualFindingResponse> {
    return this.request<CreateManualFindingResponse>(
      `/api/runs/${encodeURIComponent(runId)}/findings`,
      {
        method: 'POST',
        body: JSON.stringify(payload)
      }
    );
  }

  startRemoteScan(payload: StartReviewRequest): Promise<{ runId: string; status: string }> {
    return this.request<{ runId: string; status: string }>('/api/runs/start', {
      method: 'POST',
      body: JSON.stringify(payload)
    });
  }

  subscribeRunStream(
    runId: string,
    onEvent: (ev: ScanProgressEvent) => void,
    onDone?: () => void
  ): () => void {
    const url = `${this.profile.hostUrl}/api/runs/${encodeURIComponent(runId)}/stream?companionToken=${encodeURIComponent(this.profile.token)}`;
    let closed = false;
    const es = new EventSource(url);
    const handle = (rawEvent: Event) => {
      if (closed) return;
      const data = (rawEvent as MessageEvent<string>).data;
      if (!data) return;
      try {
        const parsed = JSON.parse(data) as ScanProgressEvent;
        onEvent(parsed);
        if (
          parsed.stage === 'completed' ||
          parsed.stage === 'error' ||
          parsed.stage === 'paused-rate-limit'
        ) {
          closed = true;
          es.close();
          onDone?.();
        }
      } catch {
        // ignore malformed frames
      }
    };
    for (const evName of ['progress', 'run-updated', 'completed', 'error', 'done']) {
      es.addEventListener(evName, handle);
    }
    es.onmessage = handle;
    es.onerror = () => {
      if (closed) return;
      closed = true;
      es.close();
      onDone?.();
    };
    return () => {
      closed = true;
      es.close();
    };
  }

  subscribeMobileSync(
    onEvent: (ev: ExtendedMobileSyncEvent) => void,
    callbacks?: {
      onDisconnect?: () => void;
      onUnauthorized?: () => void;
      onForegroundResume?: (awayMs: number) => void;
    }
  ): () => void {
    let closed = false;
    let es: EventSource | null = null;
    let retryTimer: number | null = null;
    let delay = 2000;
    let checkingAuth = false;
    let hiddenAtMs: number | null = null;

    const clearRetryTimer = () => {
      if (retryTimer !== null) {
        window.clearTimeout(retryTimer);
        retryTimer = null;
      }
    };

    const scheduleReconnect = () => {
      if (closed || retryTimer !== null) return;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      retryTimer = window.setTimeout(() => {
        retryTimer = null;
        delay = Math.min(delay * 1.5, 12_000);
        connect();
      }, delay);
    };

    const handle = (rawEvent: Event) => {
      if (closed) return;
      const data = (rawEvent as MessageEvent<string>).data;
      if (!data) return;
      try {
        const parsed = JSON.parse(data) as ExtendedMobileSyncEvent;
        if (parsed && typeof parsed === 'object' && 'type' in parsed) {
          if (parsed.type === 'connected') {
            delay = 2000;
          }
          onEvent(parsed);
        }
      } catch {
        // ignore
      }
    };

    const connect = () => {
      if (closed) return;
      const url = `${this.profile.hostUrl}/api/companion/live?companionToken=${encodeURIComponent(this.profile.token)}`;
      try {
        es?.close();
        es = new EventSource(url);
        es.onopen = () => {
          delay = 2000;
        };
        for (const name of [
          'connected',
          'runs_changed',
          'run_deleted',
          'finding_updated',
          'finding_deleted',
          'autopilot_updated'
        ]) {
          es.addEventListener(name, handle);
        }
        es.onmessage = handle;
        es.onerror = () => {
          if (closed) return;
          es?.close();
          es = null;
          callbacks?.onDisconnect?.();

          if (checkingAuth) {
            scheduleReconnect();
            return;
          }
          checkingAuth = true;
          void this.verify()
            .then(() => {
              checkingAuth = false;
              scheduleReconnect();
            })
            .catch((err: unknown) => {
              checkingAuth = false;
              if (closed) return;
              const status = (err as { status?: number })?.status;
              if (status === 401) {
                closed = true;
                clearRetryTimer();
                callbacks?.onUnauthorized?.();
                return;
              }
              scheduleReconnect();
            });
        };
      } catch {
        callbacks?.onDisconnect?.();
        scheduleReconnect();
      }
    };

    const handleVisibilityChange = () => {
      if (closed || typeof document === 'undefined') return;
      if (document.visibilityState === 'hidden') {
        hiddenAtMs = Date.now();
        clearRetryTimer();
        return;
      }
      if (document.visibilityState === 'visible') {
        const awayMs = hiddenAtMs !== null ? Date.now() - hiddenAtMs : 0;
        hiddenAtMs = null;
        delay = 2000;
        clearRetryTimer();

        const socketDisconnected = !es || es.readyState !== EventSource.OPEN;
        // iOS Safari / WKWebView often leaves SSE TCP sockets half-open after sleep/lock
        if (socketDisconnected || awayMs >= 15_000) {
          connect();
        }
        if (awayMs >= 3_000 || socketDisconnected) {
          callbacks?.onForegroundResume?.(awayMs);
        }
      }
    };

    const handleOnlineOrPageShow = (ev?: Event) => {
      if (closed) return;
      if (ev?.type === 'pageshow' && !(ev as PageTransitionEvent).persisted) return;
      delay = 2000;
      clearRetryTimer();
      const socketDisconnected = !es || es.readyState !== EventSource.OPEN;
      if (socketDisconnected || ev?.type === 'pageshow') {
        connect();
      }
      callbacks?.onForegroundResume?.(0);
    };

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibilityChange);
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('online', handleOnlineOrPageShow);
      window.addEventListener('pageshow', handleOnlineOrPageShow);
    }

    connect();
    return () => {
      closed = true;
      clearRetryTimer();
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibilityChange);
      }
      if (typeof window !== 'undefined') {
        window.removeEventListener('online', handleOnlineOrPageShow);
        window.removeEventListener('pageshow', handleOnlineOrPageShow);
      }
      es?.close();
      es = null;
    };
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

  publishGitHubDraft(
    runId: string,
    options?: { findingIds?: string[]; summaryBody?: string }
  ): Promise<GitHubPublishResult> {
    const payload: GitHubPublishRequest = {
      runId,
      mode: 'pending-draft',
      ...(options?.findingIds ? { findingIds: options.findingIds } : {}),
      ...(options?.summaryBody ? { summaryBody: options.summaryBody } : {})
    };
    return this.request<GitHubPublishResult>(
      `/api/runs/${encodeURIComponent(runId)}/publish-github`,
      {
        method: 'POST',
        body: JSON.stringify(payload)
      }
    );
  }
}
