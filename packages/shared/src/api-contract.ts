// ============================================================================
// PrismReview — HTTP & SSE API Contract between @prism/engine & @prism/desktop
// Default local engine port: 47891
// ============================================================================

export const DEFAULT_ENGINE_PORT = 47891;
export const DEFAULT_ENGINE_URL = `http://127.0.0.1:${DEFAULT_ENGINE_PORT}`;
export const DEFAULT_COMPANION_PORT = 47892;

export const API_ROUTES = {
  /** GET -> { ok: true } sub-millisecond liveness ping for Tauri cold start */
  PING: '/api/ping',
  /** GET -> EnvironmentStatus (gh, claude, codex, mac hardware) */
  HEALTH: '/api/health',
  /** GET ?repoPath=... -> { repoName, currentBranch, prs: PrSummary[], branches: string[], hasDna: boolean } */
  REPO_INFO: '/api/repo/info',
  /** POST DeleteLocalBranchRequest -> DeleteLocalBranchResponse */
  REPO_DELETE_BRANCH: '/api/repo/delete-branch',
  /** GET ?repoPath=...&branch=... -> LocalBranchSafetyStatus */
  REPO_BRANCH_SAFETY: '/api/repo/branch-safety',
  /** POST { repoPath, force? } -> RepoDNA */
  REPO_DNA_SCAN: '/api/repo/dna',
  /** GET ?repoPath=... -> RepoDNA | null */
  REPO_DNA_GET: '/api/repo/dna',
  /** GET ?repoPath=... -> { rules: ReviewRule[], suppressions: FalsePositiveSuppression[] } */
  RULES_LIST: '/api/rules',
  /** POST { repoPath, rule: ReviewRule } -> { rules: ReviewRule[] } */
  RULES_SAVE: '/api/rules',
  /** DELETE /api/rules/:ruleId?repoPath=... -> { rules: ReviewRule[] } */
  RULES_DELETE: '/api/rules',
  /** POST CompileRuleRequest -> CompileRuleResponse */
  RULES_COMPILE: '/api/rules/compile',
  /** POST DryRunRuleRequest -> DryRunRuleResponse */
  RULES_DRY_RUN: '/api/rules/dry-run',
  /** GET ?repoPath=... -> DiscoverRepoInstructionsResponse (CLAUDE.md, REVIEW.md, AGENTS.md, .cursor/rules) */
  RULES_DISCOVER_REPO: '/api/rules/discover',
  /** POST ImportRepoRulesRequest -> ImportRepoRulesResponse */
  RULES_IMPORT_REPO: '/api/rules/import-repo',
  /** GET ?repoPaths=... -> InboxResponse (gh-dash style multi-PR inbox) */
  INBOX: '/api/inbox',
  /** POST LaunchTarget / GET -> LaunchTarget | null (prism CLI -> Desktop app handoff) */
  LAUNCH_TARGET: '/api/launch-target',
  /** POST { repoPath, suppression } -> { suppressions: FalsePositiveSuppression[] } */
  SUPPRESSIONS_ADD: '/api/suppressions',
  /** DELETE /api/suppressions/:id?repoPath=... -> { suppressions: FalsePositiveSuppression[] } */
  SUPPRESSIONS_DELETE: '/api/suppressions',
  /** GET ?repoPath=... -> ReviewRun[] (summaries/recent runs) */
  RUNS_LIST: '/api/runs',
  /** POST StartReviewRequest -> { runId: string } (starts async pipeline, stream via SSE) */
  RUNS_START: '/api/runs/start',
  /** POST { provider?, forceRegenerate? } -> { runId: string, repoPath: string } (generates & runs 110+ file Angular demo PR) */
  RUNS_DEMO: '/api/runs/demo',
  /** GET /api/runs/:runId -> ReviewRun | DELETE /api/runs/:runId -> { deleted: boolean } */
  RUN_DETAIL: '/api/runs',
  /** POST /api/runs/:runId/findings CreateManualFindingRequest -> CreateManualFindingResponse */
  MANUAL_FINDING: '/api/runs',
  /** POST /api/runs/:runId/units/:unitId/ai-review UnitAiReviewRequest -> UnitAiReviewResponse */
  UNIT_AI_REVIEW: '/api/runs',
  /** GET /api/runs/:runId/stream -> text/event-stream of ScanProgressEvent + final 'run-updated' */
  RUN_STREAM: '/api/runs',
  /** POST /api/runs/:runId/cancel -> { ok: boolean } */
  RUN_CANCEL: '/api/runs',
  /** PATCH /api/runs/:runId/findings/:findingId { decision?, editedMessage?, falsePositiveReason? } -> Finding */
  FINDING_UPDATE: '/api/runs',
  /** PATCH /api/runs/:runId/findings/batch BatchFindingUpdateRequest -> BatchFindingUpdateResponse */
  FINDINGS_BATCH: '/api/runs',
  /** GET /api/repo/file-slice?repoPath=...&filePath=...&line=...&radius=15 -> FileSliceResponse */
  REPO_FILE_SLICE: '/api/repo/file-slice',
  /** POST /api/runs/:runId/publish-github GitHubPublishRequest -> GitHubPublishResult */
  PUBLISH_GITHUB: '/api/runs',
  /** GET /api/runs/:runId/review-completion checks GitHub; POST records a review decision. */
  REVIEW_COMPLETION: '/api/runs',
  /** GET /api/runs/:runId/github-pending-review -> GitHubPendingReviewStatus; DELETE /api/runs/:runId/github-pending-review/:reviewId -> GitHubDeletePendingReviewResult */
  GITHUB_PENDING_REVIEW: '/api/runs',
  /** POST /api/runs/:runId/fix-prompt FixPromptOptions -> FixPromptResult */
  FIX_PROMPT: '/api/runs',
  /** POST /api/runs/:runId/findings/:findingId/apply-fix ApplyLocalFixRequest -> ApplyLocalFixResponse */
  APPLY_LOCAL_FIX: '/api/runs',
  /** POST /api/local-patches/:patchId/undo -> UndoLocalFixResponse */
  UNDO_LOCAL_PATCH: '/api/local-patches',
  /** GET /api/runs/:runId/architecture-graph -> ArchitectureGraph */
  ARCHITECTURE_GRAPH: '/api/runs',
  /** GET /api/editors -> EditorsResponse */
  EDITORS: '/api/editors',
  /** POST /api/open-in-editor OpenInEditorRequest -> OpenInEditorResponse */
  OPEN_IN_EDITOR: '/api/open-in-editor',
  /** GET /api/watch/working-tree?repoPath=... -> text/event-stream WorkingTreeWatchEvent */
  WATCH_WORKING_TREE: '/api/watch/working-tree',
  /** GET /api/runs/:runId/archify -> ArchifyDiagramBundle */
  ARCHIFY_BUNDLE: '/api/runs',
  /** GET /api/runs/:runId/archify/export-html -> ArchifyExportHtmlResponse */
  ARCHIFY_EXPORT_HTML: '/api/runs',
  /** POST /api/runs/:runId/test-plan -> PrTestPlan */
  TEST_PLAN: '/api/runs',
  /** POST /api/runs/:runId/verify-runtime RunPrVerificationRequest -> PrRuntimeVerificationRun */
  VERIFY_RUNTIME: '/api/runs',
  /** GET /api/runs/:runId/self-healing -> SelfHealingReport */
  SELF_HEALING: '/api/runs',
  /** POST /api/runs/:runId/self-healing/apply ApplySelfHealingRequest -> ApplySelfHealingResponse */
  SELF_HEALING_APPLY: '/api/runs',
  /** POST /api/runs/:runId/visual-diff VisualRegressionRequest -> VisualRegressionReport */
  VISUAL_DIFF: '/api/runs',
  /** GET /api/mcp/config -> McpConfigResponse */
  MCP_CONFIG: '/api/mcp/config',
  /** GET -> AiBudgetStatusResponse | PUT Partial<AiBudgetSettings> -> AiBudgetStatusResponse */
  AI_BUDGET: '/api/ai/budget',
  /** POST { scope?: 'month' | 'all' } -> AiBudgetStatusResponse */
  AI_BUDGET_RESET: '/api/ai/budget/reset',
  /** POST -> { clearedEntries: number } */
  AI_CACHE_CLEAR: '/api/ai/cache/clear',
  /** POST AiEstimateRequest -> AiEstimateResponse */
  AI_ESTIMATE: '/api/ai/estimate',
  /** GET -> CompanionStatusResponse (Desktop loopback only) */
  COMPANION_STATUS: '/api/companion/status',
  /** POST { port?, permissionMode? } -> CompanionStatusResponse (Desktop loopback only) */
  COMPANION_ENABLE: '/api/companion/enable',
  /** POST -> CompanionStatusResponse (Desktop loopback only) */
  COMPANION_DISABLE: '/api/companion/disable',
  /** POST { permissionMode?, ttlSeconds? } -> CompanionPairingOffer (Desktop loopback only) */
  COMPANION_PAIRING_CODE: '/api/companion/pairing-code',
  /** POST CompanionPairRequest -> CompanionPairResponse (Mobile pairing redemption) */
  COMPANION_PAIR: '/api/companion/pair',
  /** GET -> CompanionVerifyResponse (Mobile device token verification) */
  COMPANION_VERIFY: '/api/companion/verify',
  /** DELETE /api/companion/devices/:id or DELETE /api/companion/devices (Desktop loopback only) */
  COMPANION_DEVICES: '/api/companion/devices',
  /** POST RemoteRepoInspectRequest -> RemoteRepoInspectResponse */
  WORKSPACES_REMOTE_INSPECT: '/api/workspaces/remote/inspect',
  /** GET -> ListIsolatedWorkspacesResponse */
  WORKSPACES_LIST: '/api/workspaces',
  /** POST PrepareIsolatedWorkspaceRequest -> PrepareIsolatedWorkspaceResponse */
  WORKSPACES_PREPARE: '/api/workspaces/prepare',
  /** POST { includeMirrors?: boolean } -> CleanupWorkspacesResponse */
  WORKSPACES_CLEANUP: '/api/workspaces/cleanup',
  /** DELETE /api/workspaces/mirrors/:mirrorId -> CleanupWorkspacesResponse */
  WORKSPACES_MIRRORS: '/api/workspaces/mirrors'
} as const;
