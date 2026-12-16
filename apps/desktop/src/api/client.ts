import {
  API_ROUTES,
  DEFAULT_ENGINE_URL,
  type AiBudgetSettings,
  type AiBudgetStatusResponse,
  type AiEstimateRequest,
  type AiEstimateResponse,
  type AiSlopRadarReport,
  type AppliedLocalPatchSummary,
  type ApplyHealerPatchResponse,
  type ApplyLocalFixRequest,
  type ApplyLocalFixResponse,
  type ApplySelfHealingRequest,
  type ApplySelfHealingResponse,
  type ArchifyDiagramBundle,
  type ArchifyExportHtmlResponse,
  type ArchitectureGraph,
  type AutopilotConfig,
  type AutopilotEvent,
  type AutopilotStatusResponse,
  type BackendApiVerificationReport,
  type BatchFindingUpdateItem,
  type BatchFindingUpdateResponse,
  type CaptureAuthProfileRequest,
  type CleanupWorkspacesResponse,
  type CompanionPairingOffer,
  type CompanionPermissionMode,
  type CompanionRealtimeEvent,
  type CompanionStatusResponse,
  type CompileRuleRequest,
  type CompileRuleResponse,
  type CreateManualFindingRequest,
  type CreateManualFindingResponse,
  type CrossExamReport,
  type CrossExamRequest,
  type DeleteIsolatedWorkspaceResponse,
  type DeleteLocalBranchRequest,
  type DeleteLocalBranchResponse,
  type DeleteManualFindingResponse,
  type DetectedDevServer,
  type DiscoverRepoInstructionsResponse,
  type DryRunRuleRequest,
  type DryRunRuleResponse,
  type EditorsResponse,
  type EnvironmentStatus,
  type ExportPlaywrightSpecRequest,
  type ExportPlaywrightSpecResponse,
  type FalsePositiveSuppression,
  type FileSliceResponse,
  type Finding,
  type FindingDecision,
  type FixPromptOptions,
  type FixPromptResult,
  type FullStackMonorepoReport,
  type GenerateIntentTestPlanRequest,
  type GitHubDeletePendingReviewResult,
  type GitHubPendingReviewStatus,
  type GitHubPublishRequest,
  type GitHubPublishResult,
  type CompleteReviewRequest,
  type CompleteReviewResult,
  type ReviewCompletionTarget,
  type ImportRepoRulesRequest,
  type ImportRepoRulesResponse,
  type InboxResponse,
  type IsolatedPrWorkspace,
  type LaunchTarget,
  type ListIsolatedWorkspacesResponse,
  type LocalBranchSafetyStatus,
  type McpClientId,
  type McpConfigResponse,
  type McpInstallResponse,
  type McpInstallTargetStatus,
  type OpenInEditorRequest,
  type OpenInEditorResponse,
  type PrHealerRequest,
  type PrHealerSession,
  type PrepareIsolatedWorkspaceRequest,
  type PrepareIsolatedWorkspaceResponse,
  type PrRuntimeVerificationRun,
  type PrSummary,
  type PrTestPlan,
  type PrWalkthroughBundle,
  type RegressionMemoryEntry,
  type RemoteRepoInspectResponse,
  type RepoDNA,
  type ReviewProvider,
  type ReviewRule,
  type ReviewRun,
  type ReviewRunSummary,
  type RulePrecisionStats,
  type RunPrVerificationRequest,
  type RunWorkspaceCommandRequest,
  type ScanProgressEvent,
  type SelfHealingReport,
  type StartReviewRequest,
  type SuppressionScope,
  type TeamMemoryLearnRequest,
  type TeamMemoryProfile,
  type UndoLocalFixResponse,
  type UnitAiReviewRequest,
  type UnitAiReviewResponse,
  type VerificationAuthProfile,
  type VerificationBenchmarkReport,
  type VerificationHealLoopRequest,
  type VerificationHealLoopResult,
  type VisualRegressionReport,
  type VisualRegressionRequest,
  type WorkingTreeStatus,
  type WorkingTreeWatchEvent,
  type WorkspaceProcessInfo
} from '@prism/shared';

// Lightweight client-side prefetch & dedupe caches for instant modal opens
const archifyBundleCache = new Map<string, ArchifyDiagramBundle>();
const archifyInFlight = new Map<string, Promise<ArchifyDiagramBundle>>();

const testPlanCache = new Map<string, PrTestPlan>();
const testPlanInFlight = new Map<string, Promise<PrTestPlan>>();

const selfHealingCache = new Map<string, SelfHealingReport>();
const selfHealingInFlight = new Map<string, Promise<SelfHealingReport>>();

let mcpConfigCache: McpConfigResponse | null = null;
let mcpConfigInFlight: Promise<McpConfigResponse> | null = null;

function testPlanCacheKey(runId: string, baseUrl?: string): string {
  return `${runId}::${baseUrl?.trim() ?? ''}`;
}

export function isTauri(): boolean {
  return (
    typeof window !== 'undefined' &&
    ('__TAURI_INTERNALS__' in window || '__TAURI__' in window)
  );
}

export const ENGINE_URL: string =
  (import.meta.env.VITE_ENGINE_URL as string | undefined)?.replace(/\/+$/, '') ||
  DEFAULT_ENGINE_URL;

export interface TauriEngineStatus {
  source: string;
  authenticated: boolean;
  trusted: boolean;
}

let cachedEngineStatus: TauriEngineStatus | null = null;
let engineStatusPromise: Promise<TauriEngineStatus | null> | null = null;

export async function getTauriEngineStatus(): Promise<TauriEngineStatus | null> {
  if (!isTauri()) return null;
  if (cachedEngineStatus && cachedEngineStatus.source !== 'initializing') {
    return cachedEngineStatus;
  }
  if (!engineStatusPromise) {
    engineStatusPromise = import('@tauri-apps/api/core')
      .then(({ invoke }) => invoke<TauriEngineStatus>('get_engine_status'))
      .then((status) => {
        if (status && typeof status.source === 'string') {
          if (status.source !== 'initializing') {
            cachedEngineStatus = status;
          }
          return status;
        }
        return { source: 'unknown', authenticated: false, trusted: false };
      })
      .catch(() => ({ source: 'unavailable', authenticated: false, trusted: false }))
      .finally(() => {
        engineStatusPromise = null;
      });
  }
  return engineStatusPromise;
}

async function assertTauriEngineTrusted(): Promise<void> {
  if (!isTauri()) return;
  const status = await getTauriEngineStatus();
  if (!status || !status.trusted) {
    const reason =
      status?.source === 'port-conflict'
        ? 'Cổng 47891 đang bị tiến trình khác không xác thực chiếm dụng — PrismReview từ chối kết nối để bảo vệ dữ liệu local.'
        : status?.source === 'spawn-failed'
          ? 'Không thể khởi động PrismReview Engine cục bộ.'
          : 'PrismReview Engine chưa sẵn sàng xác thực an toàn.';
    throw new ApiError(reason, 503, true);
  }
}

let cachedEngineAuthToken: string | null | undefined = undefined;
let engineAuthTokenPromise: Promise<string | null> | null = null;

export async function ensureTauriEngineRunning(): Promise<boolean> {
  if (!isTauri()) return false;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    await invoke('resume_engine_after_update_cancel');
    cachedEngineStatus = null;
    cachedEngineAuthToken = undefined;
    return true;
  } catch {
    return false;
  }
}

export async function getEngineAuthToken(): Promise<string | null> {
  if (cachedEngineAuthToken !== undefined) return cachedEngineAuthToken;
  if (!isTauri()) {
    cachedEngineAuthToken = null;
    return null;
  }
  if (!engineAuthTokenPromise) {
    engineAuthTokenPromise = import('@tauri-apps/api/core')
      .then(({ invoke }) => invoke<string | null>('get_engine_auth_token'))
      .then((tok) => {
        const clean = typeof tok === 'string' && tok.trim().length > 0 ? tok.trim() : null;
        if (clean) {
          cachedEngineAuthToken = clean;
        }
        return clean;
      })
      .catch(() => null)
      .finally(() => {
        engineAuthTokenPromise = null;
      });
  }
  return engineAuthTokenPromise;
}

export interface DesktopDiagnosticsReport {
  appVersion: string;
  platform: string;
  arch: string;
  engineUrl: string;
  engineReachable: boolean;
  engineSource: string;
  engineChildState?: string;
  logPath: string;
  logTail: string;
}

export interface LatestReleaseInfo {
  ok: boolean;
  tagName?: string;
  version?: string;
  name?: string;
  htmlUrl?: string;
  notes?: string;
  publishedAt?: string;
  reason?: string;
  source?: string;
}

export async function getLatestReleaseFromEngine(): Promise<LatestReleaseInfo | null> {
  try {
    return await request<LatestReleaseInfo>('/api/app/latest-release');
  } catch {
    return null;
  }
}

export async function getDesktopDiagnosticsReport(): Promise<DesktopDiagnosticsReport | null> {
  if (!isTauri()) return null;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    return await invoke<DesktopDiagnosticsReport>('get_diagnostics_report');
  } catch {
    return null;
  }
}

export type AutopilotStatusWithError = AutopilotStatusResponse & {
  lastError?: string;
};

export interface RepoInfoResponse {
  repoName: string;
  repoPath?: string;
  currentBranch: string;
  prs: PrSummary[];
  branches: string[];
  hasDna: boolean;
  workingTree?: WorkingTreeStatus;
}

export type RepoInfo = RepoInfoResponse;

export interface RulesListResponse {
  rules: ReviewRule[];
  suppressions: FalsePositiveSuppression[];
  stats?: Record<string, RulePrecisionStats>;
}

export class ApiError extends Error {
  readonly status: number;
  readonly isNetworkError: boolean;
  readonly code?: string;
  readonly payload?: Record<string, unknown>;

  constructor(
    message: string,
    status = 0,
    isNetworkError = false,
    code?: string,
    payload?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.isNetworkError = isNetworkError;
    this.code = code;
    this.payload = payload;
  }
}

export function isAbortError(err: unknown): boolean {
  return (
    (err instanceof DOMException && err.name === 'AbortError') ||
    (err instanceof Error && err.name === 'AbortError')
  );
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  await assertTauriEngineTrusted();
  const token = await getEngineAuthToken();
  let response: Response;
  try {
    response = await fetch(`${ENGINE_URL}${path}`, {
      ...init,
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { 'X-Prism-Token': token } : {}),
        ...(init?.headers ?? {})
      }
    });
  } catch (err) {
    if (isAbortError(err) || init?.signal?.aborted) {
      const abortErr = new Error('Request aborted');
      abortErr.name = 'AbortError';
      throw abortErr;
    }
    throw new ApiError(
      err instanceof Error
        ? `Không thể kết nối tới PrismReview Engine (${ENGINE_URL}): ${err.message}`
        : `Không thể kết nối tới PrismReview Engine (${ENGINE_URL})`,
      0,
      true
    );
  }

  if (!response.ok) {
    let errorMsg = `Engine trả về lỗi HTTP ${response.status}`;
    let errorCode: string | undefined;
    let errorPayload: Record<string, unknown> | undefined;
    try {
      const data = (await response.json()) as Record<string, unknown>;
      errorPayload = data;
      if (typeof data.code === 'string') {
        errorCode = data.code;
      }
      if (typeof data.error === 'string' || typeof data.message === 'string') {
        errorMsg =
          (typeof data.error === 'string' ? data.error : undefined) ??
          (typeof data.message === 'string' ? data.message : undefined) ??
          errorMsg;
      }
    } catch {
      try {
        const text = await response.text();
        if (text) errorMsg = text;
      } catch {
        // ignore
      }
    }
    throw new ApiError(errorMsg, response.status, false, errorCode, errorPayload);
  }

  if (response.status === 204) {
    return undefined as T;
  }
  return (await response.json()) as T;
}

function encodeQuery(params: Record<string, string | undefined>): string {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== '') {
      sp.set(k, v);
    }
  }
  const q = sp.toString();
  return q ? `?${q}` : '';
}

export const apiClient = {
  ping(): Promise<{ ok: boolean; ts: number }> {
    return request<{ ok: boolean; ts: number }>(API_ROUTES.PING);
  },

  getHealth(refresh = false): Promise<EnvironmentStatus> {
    return request<EnvironmentStatus>(
      `${API_ROUTES.HEALTH}${encodeQuery({ refresh: refresh ? '1' : undefined })}`
    );
  },

  getRepoInfo(repoPath: string, opts?: { localOnly?: boolean }): Promise<RepoInfoResponse> {
    return request<RepoInfoResponse>(
      `${API_ROUTES.REPO_INFO}${encodeQuery({
        repoPath,
        localOnly: opts?.localOnly ? '1' : undefined
      })}`
    );
  },

  async deleteLocalBranch(body: DeleteLocalBranchRequest): Promise<DeleteLocalBranchResponse> {
    try {
      return await request<DeleteLocalBranchResponse>(API_ROUTES.REPO_DELETE_BRANCH, {
        method: 'POST',
        body: JSON.stringify(body)
      });
    } catch (err) {
      if (err instanceof ApiError && err.payload && typeof err.payload.deleted === 'boolean') {
        return err.payload as unknown as DeleteLocalBranchResponse;
      }
      throw err;
    }
  },

  getLocalBranchSafety(repoPath: string, branch: string): Promise<LocalBranchSafetyStatus> {
    return request<LocalBranchSafetyStatus>(
      `${API_ROUTES.REPO_BRANCH_SAFETY}${encodeQuery({ repoPath, branch })}`
    );
  },

  getFileSlice(
    repoPath: string,
    filePath: string,
    line: number,
    radius = 15,
    opts?: { runId?: string; headRef?: string }
  ): Promise<FileSliceResponse> {
    return request<FileSliceResponse>(
      `${API_ROUTES.REPO_FILE_SLICE}${encodeQuery({
        repoPath,
        filePath,
        line: String(line),
        radius: String(radius),
        runId: opts?.runId,
        headRef: opts?.headRef
      })}`
    );
  },

  getRepoDna(repoPath: string): Promise<RepoDNA | null> {
    return request<RepoDNA | null>(
      `${API_ROUTES.REPO_DNA_GET}${encodeQuery({ repoPath })}`
    );
  },

  scanRepoDna(repoPath: string, force = false): Promise<RepoDNA> {
    return request<RepoDNA>(API_ROUTES.REPO_DNA_SCAN, {
      method: 'POST',
      body: JSON.stringify({ repoPath, force })
    });
  },

  listRules(repoPath: string): Promise<RulesListResponse> {
    return request<RulesListResponse>(
      `${API_ROUTES.RULES_LIST}${encodeQuery({ repoPath })}`
    );
  },

  getRules(repoPath: string): Promise<RulesListResponse> {
    return request<RulesListResponse>(
      `${API_ROUTES.RULES_LIST}${encodeQuery({ repoPath })}`
    );
  },

  dryRunRule(payload: DryRunRuleRequest): Promise<DryRunRuleResponse> {
    return request<DryRunRuleResponse>(API_ROUTES.RULES_DRY_RUN, {
      method: 'POST',
      body: JSON.stringify(payload)
    });
  },

  saveRule(repoPath: string, rule: ReviewRule): Promise<{ rules: ReviewRule[] }> {
    return request<{ rules: ReviewRule[] }>(API_ROUTES.RULES_SAVE, {
      method: 'POST',
      body: JSON.stringify({ repoPath, rule })
    });
  },

  deleteRule(repoPath: string, ruleId: string): Promise<{ rules: ReviewRule[] }> {
    return request<{ rules: ReviewRule[] }>(
      `${API_ROUTES.RULES_DELETE}/${encodeURIComponent(ruleId)}${encodeQuery({ repoPath })}`,
      { method: 'DELETE' }
    );
  },

  compileRule(payload: CompileRuleRequest, signal?: AbortSignal): Promise<CompileRuleResponse> {
    return request<CompileRuleResponse>(API_ROUTES.RULES_COMPILE, {
      method: 'POST',
      body: JSON.stringify(payload),
      signal
    });
  },

  discoverRepoInstructions(
    repoPath: string,
    extraFilePaths?: string[]
  ): Promise<DiscoverRepoInstructionsResponse> {
    const params = new URLSearchParams();
    params.set('repoPath', repoPath);
    for (const extra of extraFilePaths ?? []) {
      const cleaned = extra.trim();
      if (cleaned) params.append('extraFile', cleaned);
    }
    return request<DiscoverRepoInstructionsResponse>(
      `${API_ROUTES.RULES_DISCOVER_REPO}?${params.toString()}`
    );
  },

  importRepoRules(
    req: ImportRepoRulesRequest,
    signal?: AbortSignal
  ): Promise<ImportRepoRulesResponse> {
    return request<ImportRepoRulesResponse>(API_ROUTES.RULES_IMPORT_REPO, {
      method: 'POST',
      body: JSON.stringify(req),
      signal
    });
  },

  getInbox(repoPaths: string[] = []): Promise<InboxResponse> {
    const cleanPaths = repoPaths.map((p) => p.trim()).filter(Boolean);
    const params = new URLSearchParams();
    for (const p of cleanPaths) {
      params.append('repoPath', p);
    }
    const qs = params.toString();
    return request<InboxResponse>(`${API_ROUTES.INBOX}${qs ? `?${qs}` : ''}`);
  },

  async consumeLaunchTarget(): Promise<LaunchTarget | null> {
    const target = await request<LaunchTarget | null>(API_ROUTES.LAUNCH_TARGET);
    return target ?? null;
  },

  addSuppression(
    repoPath: string,
    suppression: Omit<FalsePositiveSuppression, 'id' | 'createdAt'> & {
      id?: string;
      createdAt?: string;
    }
  ): Promise<{ suppressions: FalsePositiveSuppression[] }> {
    return request<{ suppressions: FalsePositiveSuppression[] }>(
      API_ROUTES.SUPPRESSIONS_ADD,
      {
        method: 'POST',
        body: JSON.stringify({ repoPath, suppression })
      }
    );
  },

  deleteSuppression(
    repoPath: string,
    id: string
  ): Promise<{ suppressions: FalsePositiveSuppression[] }> {
    return request<{ suppressions: FalsePositiveSuppression[] }>(
      `${API_ROUTES.SUPPRESSIONS_DELETE}/${encodeURIComponent(id)}${encodeQuery({ repoPath })}`,
      { method: 'DELETE' }
    );
  },

  listRuns(repoPath?: string): Promise<ReviewRun[]> {
    return request<ReviewRun[]>(`${API_ROUTES.RUNS_LIST}${encodeQuery({ repoPath })}`);
  },

  startReview(
    payload: StartReviewRequest
  ): Promise<{ runId: string; repoPath?: string; workspace?: IsolatedPrWorkspace }> {
    return request<{ runId: string; repoPath?: string; workspace?: IsolatedPrWorkspace }>(
      API_ROUTES.RUNS_START,
      {
        method: 'POST',
        body: JSON.stringify(payload)
      }
    );
  },

  startDemoReview(options?: {
    provider?: ReviewProvider;
    forceRegenerate?: boolean;
  }): Promise<{ runId: string; repoPath: string }> {
    return request<{ runId: string; repoPath: string }>(API_ROUTES.RUNS_DEMO, {
      method: 'POST',
      body: JSON.stringify(options ?? {})
    });
  },

  getRun(runId: string): Promise<ReviewRun> {
    return request<ReviewRun>(`${API_ROUTES.RUN_DETAIL}/${encodeURIComponent(runId)}`);
  },

  deleteRun(runId: string): Promise<{ deleted: boolean }> {
    return request<{ deleted: boolean }>(
      `${API_ROUTES.RUN_DETAIL}/${encodeURIComponent(runId)}`,
      { method: 'DELETE' }
    );
  },

  cancelRun(runId: string): Promise<{ ok: boolean }> {
    return request<{ ok: boolean }>(
      `${API_ROUTES.RUN_CANCEL}/${encodeURIComponent(runId)}/cancel`,
      { method: 'POST' }
    );
  },

  createManualFinding(
    runId: string,
    payload: CreateManualFindingRequest
  ): Promise<CreateManualFindingResponse> {
    return request<CreateManualFindingResponse>(
      `${API_ROUTES.MANUAL_FINDING}/${encodeURIComponent(runId)}/findings`,
      {
        method: 'POST',
        body: JSON.stringify(payload)
      }
    );
  },

  deleteManualFinding(
    runId: string,
    findingId: string
  ): Promise<DeleteManualFindingResponse> {
    return request<DeleteManualFindingResponse>(
      `${API_ROUTES.MANUAL_FINDING}/${encodeURIComponent(runId)}/findings/${encodeURIComponent(findingId)}`,
      { method: 'DELETE' }
    );
  },

  reviewUnitWithAi(
    runId: string,
    unitId: string,
    payload: UnitAiReviewRequest
  ): Promise<UnitAiReviewResponse> {
    return request<UnitAiReviewResponse>(
      `${API_ROUTES.UNIT_AI_REVIEW}/${encodeURIComponent(runId)}/units/${encodeURIComponent(unitId)}/ai-review`,
      {
        method: 'POST',
        body: JSON.stringify(payload)
      }
    );
  },

  async updateFinding(
    runId: string,
    findingId: string,
    patch: {
      decision?: FindingDecision;
      editedMessage?: string;
      falsePositiveReason?: string;
      suppressionScope?: SuppressionScope;
    }
  ): Promise<Finding & { summary?: ReviewRunSummary }> {
    const raw = await request<
      (Finding & { summary?: ReviewRunSummary }) | { finding: Finding; summary?: ReviewRunSummary }
    >(
      `${API_ROUTES.FINDING_UPDATE}/${encodeURIComponent(runId)}/findings/${encodeURIComponent(findingId)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(patch)
      }
    );
    if (raw && typeof raw === 'object' && 'finding' in raw && raw.finding) {
      return { ...raw.finding, summary: raw.summary };
    }
    return raw as Finding & { summary?: ReviewRunSummary };
  },

  batchUpdateFindings(
    runId: string,
    updates: BatchFindingUpdateItem[]
  ): Promise<BatchFindingUpdateResponse> {
    return request<BatchFindingUpdateResponse>(
      `${API_ROUTES.FINDINGS_BATCH}/${encodeURIComponent(runId)}/findings/batch`,
      {
        method: 'PATCH',
        body: JSON.stringify({ updates })
      }
    );
  },

  publishGitHub(
    runId: string,
    payload: Omit<GitHubPublishRequest, 'runId'>
  ): Promise<GitHubPublishResult> {
    return request<GitHubPublishResult>(
      `${API_ROUTES.PUBLISH_GITHUB}/${encodeURIComponent(runId)}/publish-github`,
      {
        method: 'POST',
        body: JSON.stringify({ ...payload, runId })
      }
    );
  },

  getReviewCompletionTarget(runId: string): Promise<ReviewCompletionTarget> {
    return request<ReviewCompletionTarget>(
      `${API_ROUTES.REVIEW_COMPLETION}/${encodeURIComponent(runId)}/review-completion`
    );
  },

  completeReview(runId: string, payload: CompleteReviewRequest): Promise<CompleteReviewResult> {
    return request<CompleteReviewResult>(
      `${API_ROUTES.REVIEW_COMPLETION}/${encodeURIComponent(runId)}/review-completion`,
      { method: 'POST', body: JSON.stringify(payload) }
    );
  },

  getGitHubPendingReview(runId: string): Promise<GitHubPendingReviewStatus> {
    return request<GitHubPendingReviewStatus>(
      `${API_ROUTES.GITHUB_PENDING_REVIEW}/${encodeURIComponent(runId)}/github-pending-review`,
      { method: 'GET' }
    );
  },

  deleteGitHubPendingReview(
    runId: string,
    reviewId: number
  ): Promise<GitHubDeletePendingReviewResult> {
    return request<GitHubDeletePendingReviewResult>(
      `${API_ROUTES.GITHUB_PENDING_REVIEW}/${encodeURIComponent(runId)}/github-pending-review/${encodeURIComponent(String(reviewId))}`,
      { method: 'DELETE' }
    );
  },

  generateFixPrompt(
    runId: string,
    payload: Omit<FixPromptOptions, 'runId'>
  ): Promise<FixPromptResult> {
    return request<FixPromptResult>(
      `${API_ROUTES.FIX_PROMPT}/${encodeURIComponent(runId)}/fix-prompt`,
      {
        method: 'POST',
        body: JSON.stringify({ ...payload, runId })
      }
    );
  },

  applyLocalFix(
    runId: string,
    findingId: string,
    req?: ApplyLocalFixRequest
  ): Promise<ApplyLocalFixResponse> {
    return request<ApplyLocalFixResponse>(
      `${API_ROUTES.APPLY_LOCAL_FIX}/${encodeURIComponent(runId)}/findings/${encodeURIComponent(findingId)}/apply-fix`,
      {
        method: 'POST',
        body: JSON.stringify(req ?? {})
      }
    );
  },

  listLocalPatches(runId: string): Promise<{ patches: AppliedLocalPatchSummary[] }> {
    return request<{ patches: AppliedLocalPatchSummary[] }>(
      `${API_ROUTES.UNDO_LOCAL_PATCH}${encodeQuery({ runId })}`
    );
  },

  undoLocalPatch(
    patchId: string,
    opts?: { force?: boolean }
  ): Promise<UndoLocalFixResponse> {
    selfHealingCache.clear();
    return request<UndoLocalFixResponse>(
      `${API_ROUTES.UNDO_LOCAL_PATCH}/${encodeURIComponent(patchId)}/undo`,
      {
        method: 'POST',
        body: JSON.stringify(opts ?? {})
      }
    );
  },

  peekArchifyBundle(runId: string): ArchifyDiagramBundle | null {
    return archifyBundleCache.get(runId) ?? null;
  },

  peekTestPlan(runId: string, baseUrl?: string): PrTestPlan | null {
    return testPlanCache.get(testPlanCacheKey(runId, baseUrl)) ?? null;
  },

  peekSelfHealing(runId: string): SelfHealingReport | null {
    return selfHealingCache.get(runId) ?? null;
  },

  peekMcpConfig(): McpConfigResponse | null {
    return mcpConfigCache;
  },

  invalidateRunCaches(runId: string): void {
    archifyBundleCache.delete(runId);
    selfHealingCache.delete(runId);
    for (const key of Array.from(testPlanCache.keys())) {
      if (key.startsWith(`${runId}::`)) {
        testPlanCache.delete(key);
      }
    }
  },

  getArchitectureGraph(runId: string): Promise<ArchitectureGraph> {
    return request<ArchitectureGraph>(
      `${API_ROUTES.ARCHITECTURE_GRAPH}/${encodeURIComponent(runId)}/architecture-graph`
    );
  },

  getArchifyBundle(runId: string, opts?: { force?: boolean }): Promise<ArchifyDiagramBundle> {
    if (!opts?.force) {
      const cached = archifyBundleCache.get(runId);
      if (cached) return Promise.resolve(cached);
      const pending = archifyInFlight.get(runId);
      if (pending) return pending;
    }
    const promise = request<ArchifyDiagramBundle>(
      `${API_ROUTES.ARCHIFY_BUNDLE}/${encodeURIComponent(runId)}/archify`
    )
      .then((bundle) => {
        archifyBundleCache.set(runId, bundle);
        return bundle;
      })
      .finally(() => {
        archifyInFlight.delete(runId);
      });
    archifyInFlight.set(runId, promise);
    return promise;
  },

  exportArchifyHtml(runId: string): Promise<ArchifyExportHtmlResponse> {
    return request<ArchifyExportHtmlResponse>(
      `${API_ROUTES.ARCHIFY_EXPORT_HTML}/${encodeURIComponent(runId)}/archify/export-html`
    );
  },

  generateTestPlan(
    runId: string,
    opts?: { baseUrl?: string; force?: boolean }
  ): Promise<PrTestPlan> {
    const key = testPlanCacheKey(runId, opts?.baseUrl);
    if (!opts?.force) {
      const cached = testPlanCache.get(key);
      if (cached) return Promise.resolve(cached);
      const pending = testPlanInFlight.get(key);
      if (pending) return pending;
    }
    const bodyPayload = opts?.baseUrl ? { baseUrl: opts.baseUrl } : {};
    const promise = request<PrTestPlan>(
      `${API_ROUTES.TEST_PLAN}/${encodeURIComponent(runId)}/test-plan`,
      {
        method: 'POST',
        body: JSON.stringify(bodyPayload)
      }
    )
      .then((plan) => {
        testPlanCache.set(key, plan);
        return plan;
      })
      .finally(() => {
        testPlanInFlight.delete(key);
      });
    testPlanInFlight.set(key, promise);
    return promise;
  },

  runRuntimeVerification(
    runId: string,
    req?: RunPrVerificationRequest
  ): Promise<PrRuntimeVerificationRun> {
    return request<PrRuntimeVerificationRun>(
      `${API_ROUTES.VERIFY_RUNTIME}/${encodeURIComponent(runId)}/verify-runtime`,
      {
        method: 'POST',
        body: JSON.stringify(req ?? {})
      }
    );
  },

  analyzeSelfHealing(runId: string, opts?: { force?: boolean }): Promise<SelfHealingReport> {
    if (!opts?.force) {
      const cached = selfHealingCache.get(runId);
      if (cached) return Promise.resolve(cached);
      const pending = selfHealingInFlight.get(runId);
      if (pending) return pending;
    }
    const promise = request<SelfHealingReport>(
      `${API_ROUTES.SELF_HEALING}/${encodeURIComponent(runId)}/self-healing`
    )
      .then((report) => {
        selfHealingCache.set(runId, report);
        return report;
      })
      .finally(() => {
        selfHealingInFlight.delete(runId);
      });
    selfHealingInFlight.set(runId, promise);
    return promise;
  },

  applySelfHealing(
    runId: string,
    req: ApplySelfHealingRequest
  ): Promise<ApplySelfHealingResponse> {
    selfHealingCache.delete(runId);
    return request<ApplySelfHealingResponse>(
      `${API_ROUTES.SELF_HEALING_APPLY}/${encodeURIComponent(runId)}/self-healing/apply`,
      {
        method: 'POST',
        body: JSON.stringify(req)
      }
    );
  },

  runVisualRegression(
    runId: string,
    req?: VisualRegressionRequest
  ): Promise<VisualRegressionReport> {
    return request<VisualRegressionReport>(
      `${API_ROUTES.VISUAL_DIFF}/${encodeURIComponent(runId)}/visual-diff`,
      {
        method: 'POST',
        body: JSON.stringify(req ?? {})
      }
    );
  },

  getAiBudgetStatus(): Promise<AiBudgetStatusResponse> {
    return request<AiBudgetStatusResponse>(API_ROUTES.AI_BUDGET);
  },

  updateAiBudgetSettings(settings: Partial<AiBudgetSettings>): Promise<AiBudgetStatusResponse> {
    return request<AiBudgetStatusResponse>(API_ROUTES.AI_BUDGET, {
      method: 'PUT',
      body: JSON.stringify(settings)
    });
  },

  resetAiUsage(
    scope: 'month' | 'all' = 'month'
  ): Promise<{ deletedRows: number; status: AiBudgetStatusResponse }> {
    return request<{ deletedRows: number; status: AiBudgetStatusResponse }>(
      API_ROUTES.AI_BUDGET_RESET,
      {
        method: 'POST',
        body: JSON.stringify({ scope })
      }
    );
  },

  clearAiCache(): Promise<{ clearedEntries: number; status: AiBudgetStatusResponse }> {
    return request<{ clearedEntries: number; status: AiBudgetStatusResponse }>(
      API_ROUTES.AI_CACHE_CLEAR,
      {
        method: 'POST'
      }
    );
  },

  estimateAiCost(
    req: AiEstimateRequest & { customFocus?: string; disableCache?: boolean }
  ): Promise<AiEstimateResponse> {
    return request<AiEstimateResponse>(API_ROUTES.AI_ESTIMATE, {
      method: 'POST',
      body: JSON.stringify(req)
    });
  },

  getMcpConfig(): Promise<McpConfigResponse> {
    if (mcpConfigCache) return Promise.resolve(mcpConfigCache);
    if (mcpConfigInFlight) return mcpConfigInFlight;
    mcpConfigInFlight = request<McpConfigResponse>(API_ROUTES.MCP_CONFIG)
      .then((cfg) => {
        mcpConfigCache = cfg;
        return cfg;
      })
      .finally(() => {
        mcpConfigInFlight = null;
      });
    return mcpConfigInFlight;
  },

  getEditors(): Promise<EditorsResponse> {
    return request<EditorsResponse>(API_ROUTES.EDITORS);
  },

  openInEditor(req: OpenInEditorRequest): Promise<OpenInEditorResponse> {
    return request<OpenInEditorResponse>(API_ROUTES.OPEN_IN_EDITOR, {
      method: 'POST',
      body: JSON.stringify(req)
    });
  },

  // Feature #1 — Multi-Model Cross-Examination Council (Claude <-> Codex)
  runCrossExam(
    runId: string,
    req: CrossExamRequest
  ): Promise<{ report: CrossExamReport; run: ReviewRun }> {
    return request<{ report: CrossExamReport; run: ReviewRun }>(
      `/api/runs/${encodeURIComponent(runId)}/cross-exam`,
      {
        method: 'POST',
        body: JSON.stringify(req)
      }
    );
  },

  getCrossExam(runId: string): Promise<{ report: CrossExamReport | null }> {
    return request<{ report: CrossExamReport | null }>(
      `/api/runs/${encodeURIComponent(runId)}/cross-exam`
    );
  },

  // Feature #2 — Autonomous PR Healer (Isolated Git Worktree)
  startPrHealer(runId: string, req: PrHealerRequest): Promise<PrHealerSession> {
    return request<PrHealerSession>(
      `/api/runs/${encodeURIComponent(runId)}/healer/start`,
      {
        method: 'POST',
        body: JSON.stringify(req)
      }
    );
  },

  listPrHealerSessions(runId: string): Promise<{ sessions: PrHealerSession[] }> {
    return request<{ sessions: PrHealerSession[] }>(
      `/api/runs/${encodeURIComponent(runId)}/healer/sessions`
    );
  },

  applyHealerSession(sessionId: string): Promise<ApplyHealerPatchResponse> {
    return request<ApplyHealerPatchResponse>(
      `/api/healer/sessions/${encodeURIComponent(sessionId)}/apply`,
      {
        method: 'POST',
        body: JSON.stringify({})
      }
    );
  },

  undoHealerPatch(
    backupId: string
  ): Promise<{ backupId: string; restoredFiles: string[]; revertedAt: string }> {
    return request<{ backupId: string; restoredFiles: string[]; revertedAt: string }>(
      `/api/healer/backups/${encodeURIComponent(backupId)}/undo`,
      {
        method: 'POST',
        body: JSON.stringify({})
      }
    );
  },

  discardHealerSession(
    sessionId: string
  ): Promise<{ discarded: boolean; session: PrHealerSession | null }> {
    return request<{ discarded: boolean; session: PrHealerSession | null }>(
      `/api/healer/sessions/${encodeURIComponent(sessionId)}/discard`,
      {
        method: 'POST',
        body: JSON.stringify({})
      }
    );
  },

  // Feature #4 — macOS Menu Bar Autopilot
  getAutopilotStatus(): Promise<AutopilotStatusWithError> {
    return request<AutopilotStatusWithError>('/api/autopilot/status');
  },

  updateAutopilotConfig(patch: Partial<AutopilotConfig>): Promise<AutopilotStatusWithError> {
    return request<AutopilotStatusWithError>('/api/autopilot/config', {
      method: 'PUT',
      body: JSON.stringify(patch)
    });
  },

  addAutopilotRepo(repoPath: string): Promise<AutopilotStatusWithError> {
    return request<AutopilotStatusWithError>('/api/autopilot/repos', {
      method: 'POST',
      body: JSON.stringify({ repoPath })
    });
  },

  removeAutopilotRepo(repoPath: string): Promise<AutopilotStatusWithError> {
    return request<AutopilotStatusWithError>(
      `/api/autopilot/repos?repoPath=${encodeURIComponent(repoPath)}`,
      { method: 'DELETE' }
    );
  },

  pollAutopilotNow(): Promise<{ newEvents: AutopilotEvent[]; status: AutopilotStatusWithError }> {
    return request<{ newEvents: AutopilotEvent[]; status: AutopilotStatusWithError }>(
      '/api/autopilot/poll',
      {
        method: 'POST',
        body: JSON.stringify({})
      }
    );
  },

  markAllAutopilotEventsRead(): Promise<AutopilotStatusWithError> {
    return request<AutopilotStatusWithError>('/api/autopilot/events/read-all', {
      method: 'POST',
      body: JSON.stringify({})
    });
  },

  markAutopilotEventRead(eventId: string): Promise<AutopilotStatusWithError> {
    return request<AutopilotStatusWithError>(
      `/api/autopilot/events/${encodeURIComponent(eventId)}/read`,
      {
        method: 'POST',
        body: JSON.stringify({})
      }
    );
  },

  // Remote Companion Bridge (iOS / iPadOS / Android PWA & Native Thin Client)
  getCompanionStatus(): Promise<CompanionStatusResponse> {
    return request<CompanionStatusResponse>('/api/companion/status');
  },

  enableCompanion(opts?: {
    port?: number;
    permissionMode?: CompanionPermissionMode;
  }): Promise<CompanionStatusResponse> {
    return request<CompanionStatusResponse>('/api/companion/enable', {
      method: 'POST',
      body: JSON.stringify(opts ?? {})
    });
  },

  disableCompanion(): Promise<CompanionStatusResponse> {
    return request<CompanionStatusResponse>('/api/companion/disable', {
      method: 'POST',
      body: JSON.stringify({})
    });
  },

  createCompanionPairingCode(opts?: {
    permissionMode?: CompanionPermissionMode;
    ttlSeconds?: number;
  }): Promise<CompanionPairingOffer> {
    return request<CompanionPairingOffer>('/api/companion/pairing-code', {
      method: 'POST',
      body: JSON.stringify(opts ?? {})
    });
  },

  revokeCompanionDevice(
    deviceId: string
  ): Promise<{ revoked: boolean; status: CompanionStatusResponse }> {
    return request<{ revoked: boolean; status: CompanionStatusResponse }>(
      `/api/companion/devices/${encodeURIComponent(deviceId)}`,
      { method: 'DELETE' }
    );
  },

  revokeAllCompanionDevices(): Promise<{
    revokedCount: number;
    status: CompanionStatusResponse;
  }> {
    return request<{ revokedCount: number; status: CompanionStatusResponse }>(
      '/api/companion/devices',
      { method: 'DELETE' }
    );
  },

  // Feature #5 — Team Review Memory
  getTeamMemory(repoPath: string): Promise<{ profile: TeamMemoryProfile | null }> {
    return request<{ profile: TeamMemoryProfile | null }>(
      `/api/team-memory?repoPath=${encodeURIComponent(repoPath)}`
    );
  },

  learnTeamMemory(req: TeamMemoryLearnRequest): Promise<TeamMemoryProfile> {
    return request<TeamMemoryProfile>('/api/team-memory/learn', {
      method: 'POST',
      body: JSON.stringify(req)
    });
  },

  saveTeamMemoryRules(
    repoPath: string,
    patternIds: string[],
    boundaryIds?: string[]
  ): Promise<{
    savedRulesCount: number;
    savedBoundariesCount: number;
    rulesFilePath: string;
    profile: TeamMemoryProfile | null;
  }> {
    return request<{
      savedRulesCount: number;
      savedBoundariesCount: number;
      rulesFilePath: string;
      profile: TeamMemoryProfile | null;
    }>('/api/team-memory/save-rules', {
      method: 'POST',
      body: JSON.stringify({
        repoPath,
        patternIds,
        ...(boundaryIds !== undefined ? { boundaryIds } : {})
      })
    });
  },

  // Feature #6 & #7 — Full-Stack Monorepo, 60s PR Walkthrough & AI Slop Radar
  getFullStackReport(runId: string): Promise<FullStackMonorepoReport> {
    return request<FullStackMonorepoReport>(
      `/api/runs/${encodeURIComponent(runId)}/fullstack`
    );
  },

  getPrWalkthrough(
    runId: string,
    forceRefresh = false
  ): Promise<{ walkthrough: PrWalkthroughBundle; slopRadar: AiSlopRadarReport }> {
    return request<{ walkthrough: PrWalkthroughBundle; slopRadar: AiSlopRadarReport }>(
      `/api/runs/${encodeURIComponent(runId)}/walkthrough${encodeQuery({
        refresh: forceRefresh ? '1' : undefined
      })}`
    );
  },

  getAiSlopRadar(runId: string): Promise<AiSlopRadarReport> {
    return request<AiSlopRadarReport>(
      `/api/runs/${encodeURIComponent(runId)}/slop-radar`
    );
  },

  subscribeWorkingTreeWatch(
    repoPath: string,
    onEvent: (event: WorkingTreeWatchEvent) => void,
    onError?: () => void
  ): () => void {
    return subscribeWorkingTreeWatch(repoPath, onEvent, onError);
  },

  inspectRemoteRepo(url: string): Promise<RemoteRepoInspectResponse> {
    return request<RemoteRepoInspectResponse>(API_ROUTES.WORKSPACES_REMOTE_INSPECT, {
      method: 'POST',
      body: JSON.stringify({ url })
    });
  },

  listIsolatedWorkspaces(includeSize = true): Promise<ListIsolatedWorkspacesResponse> {
    return request<ListIsolatedWorkspacesResponse>(
      `${API_ROUTES.WORKSPACES_LIST}${encodeQuery({ includeSize: includeSize ? '1' : '0' })}`
    );
  },

  getIsolatedWorkspace(workspaceId: string): Promise<IsolatedPrWorkspace> {
    return request<IsolatedPrWorkspace>(
      `${API_ROUTES.WORKSPACES_LIST}/${encodeURIComponent(workspaceId)}`
    );
  },

  prepareIsolatedWorkspace(
    payload: PrepareIsolatedWorkspaceRequest
  ): Promise<PrepareIsolatedWorkspaceResponse> {
    return request<PrepareIsolatedWorkspaceResponse>(API_ROUTES.WORKSPACES_PREPARE, {
      method: 'POST',
      body: JSON.stringify(payload)
    });
  },

  deleteIsolatedWorkspace(
    workspaceId: string,
    deleteRuns = false
  ): Promise<DeleteIsolatedWorkspaceResponse> {
    return request<DeleteIsolatedWorkspaceResponse>(
      `${API_ROUTES.WORKSPACES_LIST}/${encodeURIComponent(workspaceId)}${encodeQuery({
        deleteRuns: deleteRuns ? '1' : undefined
      })}`,
      { method: 'DELETE' }
    );
  },

  deleteWorkspaceMirror(mirrorId: string): Promise<CleanupWorkspacesResponse> {
    return request<CleanupWorkspacesResponse>(
      `${API_ROUTES.WORKSPACES_MIRRORS}/${encodeURIComponent(mirrorId)}`,
      { method: 'DELETE' }
    );
  },

  cleanupIsolatedWorkspaces(includeMirrors = false): Promise<CleanupWorkspacesResponse> {
    return request<CleanupWorkspacesResponse>(API_ROUTES.WORKSPACES_CLEANUP, {
      method: 'POST',
      body: JSON.stringify({ includeMirrors })
    });
  },

  runWorkspaceCommand(
    workspaceId: string,
    payload: RunWorkspaceCommandRequest
  ): Promise<WorkspaceProcessInfo> {
    return request<WorkspaceProcessInfo>(
      `${API_ROUTES.WORKSPACES_LIST}/${encodeURIComponent(workspaceId)}/run`,
      {
        method: 'POST',
        body: JSON.stringify(payload)
      }
    );
  },

  listWorkspaceProcesses(workspaceId: string): Promise<{ processes: WorkspaceProcessInfo[] }> {
    return request<{ processes: WorkspaceProcessInfo[] }>(
      `${API_ROUTES.WORKSPACES_LIST}/${encodeURIComponent(workspaceId)}/processes`
    );
  },

  stopWorkspaceProcess(
    workspaceId: string,
    processId: string
  ): Promise<WorkspaceProcessInfo> {
    return request<WorkspaceProcessInfo>(
      `${API_ROUTES.WORKSPACES_LIST}/${encodeURIComponent(workspaceId)}/processes/${encodeURIComponent(processId)}/stop`,
      { method: 'POST' }
    );
  },

  openWorkspaceFolder(workspaceId: string): Promise<{ ok: boolean; error?: string }> {
    return request<{ ok: boolean; error?: string }>(
      `${API_ROUTES.WORKSPACES_LIST}/${encodeURIComponent(workspaceId)}/open-folder`,
      { method: 'POST' }
    );
  },

  subscribeWorkspaceStream(
    workspaceId: string,
    handlers: WorkspaceStreamHandlers
  ): () => void {
    return subscribeWorkspaceStream(workspaceId, handlers);
  },

  subscribeCompanionEvents(onEvent: (event: CompanionRealtimeEvent) => void): () => void {
    return subscribeCompanionEvents(onEvent);
  },

  // Verification Engine v2 — Auth Profiles, Dev Servers, PRD Intent Plan, Backend API, Heal Loop, Export & 1-Click MCP
  detectDevServers(): Promise<{ servers: DetectedDevServer[] }> {
    return request<{ servers: DetectedDevServer[] }>('/api/verification/dev-servers');
  },

  listAuthProfiles(repoPath: string): Promise<{ profiles: VerificationAuthProfile[] }> {
    return request<{ profiles: VerificationAuthProfile[] }>(
      `/api/verification/auth-profiles?repoPath=${encodeURIComponent(repoPath)}`
    );
  },

  captureAuthProfile(
    payload: CaptureAuthProfileRequest
  ): Promise<{ profile: VerificationAuthProfile }> {
    return request<{ profile: VerificationAuthProfile }>('/api/verification/auth-profiles/capture', {
      method: 'POST',
      body: JSON.stringify(payload)
    });
  },

  deleteAuthProfile(profileId: string): Promise<{ deleted: boolean }> {
    return request<{ deleted: boolean }>(
      `/api/verification/auth-profiles/${encodeURIComponent(profileId)}`,
      { method: 'DELETE' }
    );
  },

  generateIntentTestPlan(
    runId: string,
    payload: GenerateIntentTestPlanRequest
  ): Promise<PrTestPlan> {
    return request<PrTestPlan>(`/api/runs/${encodeURIComponent(runId)}/prd-plan`, {
      method: 'POST',
      body: JSON.stringify(payload)
    });
  },

  runBackendApiVerification(
    runId: string,
    payload: { apiBaseUrl: string; authProfileId?: string; bearerToken?: string }
  ): Promise<BackendApiVerificationReport> {
    return request<BackendApiVerificationReport>(
      `/api/runs/${encodeURIComponent(runId)}/api-verify`,
      {
        method: 'POST',
        body: JSON.stringify(payload)
      }
    );
  },

  runVerificationHealLoop(
    runId: string,
    payload: VerificationHealLoopRequest
  ): Promise<VerificationHealLoopResult> {
    return request<VerificationHealLoopResult>(
      `/api/runs/${encodeURIComponent(runId)}/heal-loop`,
      {
        method: 'POST',
        body: JSON.stringify(payload)
      }
    );
  },

  applyVerificationHealPatches(
    loopId: string
  ): Promise<{ appliedFiles: string[]; backupId: string }> {
    return request<{ appliedFiles: string[]; backupId: string }>(
      `/api/verification/heal-loop/${encodeURIComponent(loopId)}/apply`,
      { method: 'POST', body: JSON.stringify({}) }
    );
  },

  undoVerificationHealBackup(
    backupId: string,
    opts?: { forceUndo?: boolean }
  ): Promise<{ backupId: string; restoredFiles: string[]; revertedAt: string }> {
    return request<{ backupId: string; restoredFiles: string[]; revertedAt: string }>(
      `/api/verification/heal-loop/backups/${encodeURIComponent(backupId)}/undo`,
      { method: 'POST', body: JSON.stringify(opts ?? {}) }
    );
  },

  exportPlaywrightSpec(
    runId: string,
    payload: ExportPlaywrightSpecRequest & {
      baseUrl?: string;
      prdMarkdown?: string;
    }
  ): Promise<ExportPlaywrightSpecResponse> {
    return request<ExportPlaywrightSpecResponse>(
      `/api/runs/${encodeURIComponent(runId)}/export-spec`,
      {
        method: 'POST',
        body: JSON.stringify(payload)
      }
    );
  },

  listRegressionMemory(repoPath: string): Promise<{ entries: RegressionMemoryEntry[] }> {
    return request<{ entries: RegressionMemoryEntry[] }>(
      `/api/verification/regression-memory?repoPath=${encodeURIComponent(repoPath)}`
    );
  },

  deleteRegressionMemoryEntry(id: string): Promise<{ deleted: boolean; id: string }> {
    return request<{ deleted: boolean; id: string }>(
      `/api/verification/regression-memory/${encodeURIComponent(id)}`,
      { method: 'DELETE' }
    );
  },

  runVerificationBenchmark(repoPath: string): Promise<VerificationBenchmarkReport> {
    return request<VerificationBenchmarkReport>('/api/verification/benchmark', {
      method: 'POST',
      body: JSON.stringify({ repoPath })
    });
  },

  getMcpInstallStatuses(): Promise<{ targets: McpInstallTargetStatus[] }> {
    return request<{ targets: McpInstallTargetStatus[] }>('/api/mcp/status');
  },

  installMcpClient(client: McpClientId): Promise<McpInstallResponse> {
    return request<McpInstallResponse>('/api/mcp/install', {
      method: 'POST',
      body: JSON.stringify({ client })
    });
  }
};

export interface LightweightRunUpdate {
  runId: string;
  status: ReviewRun['status'];
  summary?: ReviewRunSummary;
  partial?: boolean;
}

export type RunUpdatePayload = ReviewRun | LightweightRunUpdate;

export function isFullReviewRun(payload: RunUpdatePayload): payload is ReviewRun {
  return (
    typeof payload === 'object' &&
    payload !== null &&
    'units' in payload &&
    Array.isArray(payload.units) &&
    'findings' in payload &&
    Array.isArray(payload.findings)
  );
}

export interface StreamHandlers {
  onProgress: (event: ScanProgressEvent) => void;
  onRunUpdated: (payload: RunUpdatePayload) => void;
  onError?: (err: Error) => void;
}

/**
 * Subscribe to SSE stream `/api/runs/:runId/stream` with graceful handling for
 * both full `ReviewRun` payloads and lightweight `{ runId, status, summary, partial? }`
 * notifications (letting the caller fetch full gzipped `getRun(runId)` without double-fetching).
 */
export function subscribeRunStream(runId: string, handlers: StreamHandlers): () => void {
  const url = `${ENGINE_URL}${API_ROUTES.RUN_STREAM}/${encodeURIComponent(runId)}/stream`;
  let closed = false;
  let source: EventSource | null = null;
  let pollTimer: number | null = null;
  let terminalFallbackTimer: number | null = null;
  let receivedTerminalUpdate = false;
  let pollAttempts = 0;
  let lastPollSig = '';
  const MAX_POLL_ATTEMPTS = 120;

  const stopPolling = () => {
    if (pollTimer !== null) {
      window.clearInterval(pollTimer);
      pollTimer = null;
    }
    if (terminalFallbackTimer !== null) {
      window.clearTimeout(terminalFallbackTimer);
      terminalFallbackTimer = null;
    }
  };

  const fetchLatestRun = async () => {
    if (closed) return;
    pollAttempts += 1;
    if (pollAttempts > MAX_POLL_ATTEMPTS) {
      stopPolling();
      return;
    }
    try {
      const run = await apiClient.getRun(runId);
      if (!closed) {
        const isTerminal = run.status !== 'running';
        if (isTerminal) {
          receivedTerminalUpdate = true;
        }
        const sig = `${run.status}|${run.findings.length}|${run.completedAt ?? ''}|${run.checkpoints?.length ?? 0}`;
        if (isTerminal || sig !== lastPollSig) {
          lastPollSig = sig;
          handlers.onRunUpdated(run);
        }
        if (isTerminal) {
          cleanup();
        }
      }
    } catch (err) {
      if (err instanceof ApiError && (err.status === 404 || err.status === 410)) {
        cleanup();
      }
      // ignore transient errors during poll
    }
  };

  const handlePayload = (raw: string, eventType?: string) => {
    if (closed || !raw) return;
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const isFull = Array.isArray(parsed.units) && Array.isArray(parsed.findings);
      const isLightweightRunUpdate =
        eventType === 'run-updated' ||
        (!isFull && 'status' in parsed && ('runId' in parsed || 'id' in parsed) && !('stage' in parsed));

      if (isFull || isLightweightRunUpdate) {
        const status = parsed.status as ReviewRun['status'] | undefined;
        const isTerminal = status !== undefined && status !== 'running';
        if (isTerminal) {
          receivedTerminalUpdate = true;
          if (terminalFallbackTimer !== null) {
            window.clearTimeout(terminalFallbackTimer);
            terminalFallbackTimer = null;
          }
        }

        if (isFull) {
          handlers.onRunUpdated(parsed as unknown as ReviewRun);
        } else {
          const light: LightweightRunUpdate = {
            runId: String(parsed.runId ?? parsed.id ?? runId),
            status: status ?? 'running',
            summary: parsed.summary as ReviewRunSummary | undefined,
            partial: Boolean(parsed.partial)
          };
          handlers.onRunUpdated(light);
        }

        if (isTerminal) {
          cleanup();
        }
        return;
      }

      if ('stage' in parsed && 'percent' in parsed) {
        const ev = parsed as unknown as ScanProgressEvent;
        handlers.onProgress(ev);
        if (
          (ev.stage === 'completed' ||
            ev.stage === 'paused-rate-limit' ||
            ev.stage === 'error') &&
          !receivedTerminalUpdate &&
          terminalFallbackTimer === null
        ) {
          // Wait briefly for the server's `run-updated` SSE payload before falling back to GET
          terminalFallbackTimer = window.setTimeout(() => {
            terminalFallbackTimer = null;
            if (!closed && !receivedTerminalUpdate) {
              void fetchLatestRun();
            }
          }, 500);
        }
      }
    } catch {
      // ignore malformed keepalive payloads
    }
  };

  const cleanup = () => {
    closed = true;
    stopPolling();
    if (source) {
      source.close();
      source = null;
    }
  };

  const openEventSource = async () => {
    try {
      await assertTauriEngineTrusted();
    } catch {
      return;
    }
    const token = await getEngineAuthToken();
    if (closed) return;
    const authedUrl = token ? `${url}?token=${encodeURIComponent(token)}` : url;
    try {
      source = new EventSource(authedUrl);

      source.onopen = () => {
        if (closed) return;
        pollAttempts = 0;
        stopPolling();
      };

      source.addEventListener('progress', (ev) => {
        stopPolling();
        handlePayload((ev as MessageEvent<string>).data, 'progress');
      });

      source.addEventListener('run-updated', (ev) => {
        stopPolling();
        handlePayload((ev as MessageEvent<string>).data, 'run-updated');
      });

      source.onmessage = (ev) => {
        stopPolling();
        handlePayload(ev.data as string);
      };

      source.onerror = () => {
        if (closed || receivedTerminalUpdate) return;
        // Fallback lightweight poll while SSE reconnects or finishes (capped by MAX_POLL_ATTEMPTS)
        if (pollTimer === null && pollAttempts < MAX_POLL_ATTEMPTS) {
          pollTimer = window.setInterval(() => {
            void fetchLatestRun();
          }, 1800);
        }
        handlers.onError?.(new Error('SSE stream tạm gián đoạn, đang đồng bộ lại...'));
      };
    } catch (err) {
      handlers.onError?.(err instanceof Error ? err : new Error('Không mở được SSE stream'));
      pollTimer = window.setInterval(() => {
        void fetchLatestRun();
      }, 1500);
    }
  };

  void openEventSource();

  return cleanup;
}

/**
 * Subscribe to SSE stream `/api/watch/working-tree?repoPath=...` for real-time local working-tree changes.
 */
export function subscribeWorkingTreeWatch(
  repoPath: string,
  onEvent: (event: WorkingTreeWatchEvent) => void,
  onError?: () => void
): () => void {
  const url = `${ENGINE_URL}${API_ROUTES.WATCH_WORKING_TREE}?repoPath=${encodeURIComponent(repoPath)}`;
  let closed = false;
  let es: EventSource | null = null;

  const parseAndEmit = (ev: Event): boolean => {
    if (closed) return true;
    const raw = (ev as MessageEvent<string>).data;
    if (typeof raw !== 'string' || !raw) return false;
    try {
      const parsed = JSON.parse(raw) as WorkingTreeWatchEvent;
      if (parsed && typeof parsed === 'object' && 'type' in parsed) {
        onEvent(parsed);
        return true;
      }
    } catch {
      // ignore malformed payloads
    }
    return false;
  };

  const openWatch = async () => {
    try {
      await assertTauriEngineTrusted();
    } catch {
      onError?.();
      return;
    }
    const token = await getEngineAuthToken();
    if (closed) return;
    const authedUrl = token ? `${url}&token=${encodeURIComponent(token)}` : url;
    try {
      es = new EventSource(authedUrl);
      es.addEventListener('ready', (ev) => {
        parseAndEmit(ev);
      });
      es.addEventListener('changed', (ev) => {
        parseAndEmit(ev);
      });
      es.addEventListener('error', (ev) => {
        if (closed) return;
        if (!parseAndEmit(ev)) {
          onError?.();
        }
      });
      es.onmessage = (ev) => {
        parseAndEmit(ev);
      };
    } catch {
      onError?.();
    }
  };

  void openWatch();

  return () => {
    closed = true;
    if (es) {
      es.close();
      es = null;
    }
  };
}

/**
 * Subscribe to real-time Remote Companion SSE stream `/api/companion/stream`
 * for instant device pairing notifications, live device list updates, and mobile triage sync.
 */
export function subscribeCompanionEvents(
  onEvent: (event: CompanionRealtimeEvent) => void
): () => void {
  let closed = false;
  let es: EventSource | null = null;
  let retryTimer: number | null = null;
  let retryDelayMs = 1500;

  const parseAndEmit = (ev: Event) => {
    if (closed) return;
    const raw = (ev as MessageEvent<string>).data;
    if (typeof raw !== 'string' || !raw) return;
    try {
      const parsed = JSON.parse(raw) as CompanionRealtimeEvent;
      if (parsed && typeof parsed === 'object' && 'type' in parsed) {
        onEvent(parsed);
      }
    } catch {
      // ignore malformed payloads
    }
  };

  const scheduleReconnect = () => {
    if (closed || retryTimer !== null) return;
    retryTimer = window.setTimeout(() => {
      retryTimer = null;
      retryDelayMs = Math.min(retryDelayMs * 1.5, 10_000);
      void openStream();
    }, retryDelayMs);
  };

  const openStream = async () => {
    if (closed) return;
    try {
      await assertTauriEngineTrusted();
    } catch {
      return;
    }
    const token = await getEngineAuthToken();
    if (closed) return;
    const base = `${ENGINE_URL}/api/companion/stream`;
    const authedUrl = token ? `${base}?token=${encodeURIComponent(token)}` : base;
    try {
      es?.close();
      es = new EventSource(authedUrl);
      es.onopen = () => {
        retryDelayMs = 1500;
      };
      for (const name of [
        'snapshot',
        'device_paired',
        'device_revoked',
        'device_activity',
        'status_changed'
      ]) {
        es.addEventListener(name, parseAndEmit);
      }
      es.onmessage = parseAndEmit;
      es.onerror = () => {
        if (closed) return;
        es?.close();
        es = null;
        scheduleReconnect();
      };
    } catch {
      scheduleReconnect();
    }
  };

  void openStream();

  return () => {
    closed = true;
    if (retryTimer !== null) {
      window.clearTimeout(retryTimer);
      retryTimer = null;
    }
    if (es) {
      es.close();
      es = null;
    }
  };
}

/**
 * Native macOS directory picker via Tauri plugin-dialog, gracefully returning null in browser.
 */
export async function pickDirectoryNative(): Promise<string | null> {
  if (!isTauri()) {
    return null;
  }
  try {
    const dialog = await import('@tauri-apps/plugin-dialog');
    const selected = await dialog.open({
      directory: true,
      multiple: false,
      title: 'Chọn thư mục Git repository để review'
    });
    if (typeof selected === 'string') return selected;
    if (Array.isArray(selected) && typeof selected[0] === 'string') return selected[0];
    return null;
  } catch {
    return null;
  }
}

const ALLOWED_EXTERNAL_PROTOCOLS = new Set(['http:', 'https:', 'vscode:', 'cursor:', 'zed:']);

export function isAllowedExternalUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return ALLOWED_EXTERNAL_PROTOCOLS.has(parsed.protocol.toLowerCase());
  } catch {
    return false;
  }
}

export async function openExternalUrl(url: string): Promise<void> {
  if (!isAllowedExternalUrl(url)) {
    return;
  }
  if (isTauri()) {
    try {
      const opener = await import('@tauri-apps/plugin-opener');
      await opener.openUrl(url);
      return;
    } catch {
      // fallback to window.open
    }
  }
  window.open(url, '_blank', 'noopener,noreferrer');
}

/**
 * Reads and clears pending CLI launch arguments passed to the Tauri desktop app
 * (e.g. `prism .` or `prism pr 412`), gracefully returning null outside Tauri.
 */
export async function takeTauriLaunchArgs(): Promise<LaunchTarget | null> {
  if (!isTauri()) {
    return null;
  }
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    const target = await invoke<LaunchTarget | null>('take_launch_args');
    return target ?? null;
  } catch {
    return null;
  }
}

/**
 * Detect whether a user-entered input string is a remote Git/GitHub repo or PR URL (or `owner/repo` shorthand)
 * instead of a local filesystem path.
 */
export function looksLikeRemoteRepoUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (/^(?:https?|ssh):\/\//i.test(trimmed)) return true;
  if (/^git@[^:\s]+:[^\s]+$/i.test(trimmed)) return true;
  if (
    trimmed.startsWith('/') ||
    trimmed.startsWith('./') ||
    trimmed.startsWith('../') ||
    trimmed.startsWith('~') ||
    trimmed.startsWith('\\') ||
    /^[A-Za-z]:[\\/]/.test(trimmed)
  ) {
    return false;
  }
  return /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+(?:#\d+)?$/.test(trimmed);
}

export interface WorkspaceStreamHandlers {
  onSnapshot?: (processes: WorkspaceProcessInfo[]) => void;
  onProcessUpdate?: (process: WorkspaceProcessInfo) => void;
  onProcessLog?: (payload: {
    workspaceId: string;
    processId: string;
    line: string;
    detectedUrls: string[];
  }) => void;
  onError?: () => void;
}

export function subscribeWorkspaceStream(
  workspaceId: string,
  handlers: WorkspaceStreamHandlers
): () => void {
  const baseUrl = `${ENGINE_URL}${API_ROUTES.WORKSPACES_LIST}/${encodeURIComponent(workspaceId)}/stream`;
  let closed = false;
  let es: EventSource | null = null;

  const openStream = async () => {
    try {
      await assertTauriEngineTrusted();
    } catch {
      handlers.onError?.();
      return;
    }
    const token = await getEngineAuthToken();
    if (closed) return;
    const authedUrl = token ? `${baseUrl}?token=${encodeURIComponent(token)}` : baseUrl;
    try {
      es = new EventSource(authedUrl);
      es.addEventListener('snapshot', (ev) => {
        if (closed) return;
        try {
          const parsed = JSON.parse((ev as MessageEvent<string>).data) as {
            processes?: WorkspaceProcessInfo[];
          };
          if (Array.isArray(parsed.processes)) {
            handlers.onSnapshot?.(parsed.processes);
          }
        } catch {
          // ignore
        }
      });
      es.addEventListener('process-update', (ev) => {
        if (closed) return;
        try {
          const parsed = JSON.parse((ev as MessageEvent<string>).data) as {
            process?: WorkspaceProcessInfo;
          };
          if (parsed.process) {
            handlers.onProcessUpdate?.(parsed.process);
          }
        } catch {
          // ignore
        }
      });
      es.addEventListener('process-log', (ev) => {
        if (closed) return;
        try {
          const parsed = JSON.parse((ev as MessageEvent<string>).data) as {
            workspaceId: string;
            processId: string;
            line: string;
            detectedUrls: string[];
          };
          if (parsed && typeof parsed.processId === 'string') {
            handlers.onProcessLog?.(parsed);
          }
        } catch {
          // ignore
        }
      });
      es.onerror = () => {
        if (!closed) {
          handlers.onError?.();
        }
      };
    } catch {
      handlers.onError?.();
    }
  };

  void openStream();

  return () => {
    closed = true;
    if (es) {
      es.close();
      es = null;
    }
  };
}

/**
 * Updates the macOS Menu Bar tray badge count & summary tooltip safely in Tauri, no-op in browser.
 */
export async function updateTauriTrayBadge(summary: string, badge: number): Promise<void> {
  if (!isTauri()) {
    return;
  }
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    await invoke('update_tray_badge', {
      summary,
      badge: Math.max(0, Math.floor(badge))
    });
  } catch {
    // Gracefully ignore in browser or older builds
  }
}
