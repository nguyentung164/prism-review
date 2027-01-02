// ============================================================================
// PrismReview — Shared Contracts (Single Source of Truth)
// Used by @prism/engine, @prism/fixtures, and @prism/desktop (Tauri UI)
// ============================================================================

export type ReviewProvider = 'claude-cli' | 'codex-cli' | 'both' | 'ast-only';

export interface CliToolStatus {
  installed: boolean;
  path?: string;
  version?: string;
  authenticated?: boolean;
  account?: string;
}

export interface EnvironmentStatus {
  gh: CliToolStatus;
  claude: CliToolStatus;
  codex: CliToolStatus;
  ollama?: CliToolStatus;
  platform: string;
  arch: string;
  cpuModel?: string;
  memoryGb?: number;
}

// ----------------------------------------------------------------------------
// Git / GitHub PR & Diff Structures
// ----------------------------------------------------------------------------

export interface PrSummary {
  baseCommitSha?: string;
  /** What the author says the change does: the PR text, or the commit messages of a local range. */
  description?: string;
  id: string; // e.g., "pr-412", "local-HEAD~1..HEAD", or "working-tree-all"
  source: 'github-pr' | 'local-branch' | 'local-commit-range' | 'working-tree';
  number?: number;
  title: string;
  author: string;
  baseRef: string;
  headRef: string;
  url?: string;
  state?: 'OPEN' | 'CLOSED' | 'MERGED' | 'LOCAL';
  additions: number;
  deletions: number;
  changedFiles: number;
  updatedAt: string;
  labels?: string[];
}

export type WorkingTreeMode = 'all' | 'staged' | 'unstaged';

export interface WorkingTreeStatus {
  hasChanges: boolean;
  stagedFiles: number;
  unstagedFiles: number;
  untrackedFiles: number;
  totalFiles: number;
  sampleFiles: string[];
}

export type NoiseReason =
  | 'lockfile'
  | 'generated'
  | 'snapshot'
  | 'asset'
  | 'pure-rename'
  | 'format-only'
  | 'import-sort-only';

export interface DiffLine {
  type: 'context' | 'add' | 'del';
  content: string;
  oldLineNumber: number | null;
  newLineNumber: number | null;
}

export interface DiffHunk {
  header: string;
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  lines: DiffLine[];
}

export type FileChangeStatus = 'added' | 'modified' | 'deleted' | 'renamed';

export type AngularFileRole =
  | 'component-ts'
  | 'component-html'
  | 'component-scss'
  | 'spec'
  | 'service'
  | 'guard'
  | 'interceptor'
  | 'directive'
  | 'pipe'
  | 'constant'
  | 'model'
  | 'route'
  | 'state'
  | 'i18n'
  | 'config'
  | 'generated'
  | 'other';

export interface MovedCodeBlock {
  symbolName: string;
  kind: 'function' | 'method' | 'class' | 'const' | 'interface';
  oldStartLine: number;
  oldEndLine: number;
  newStartLine: number;
  newEndLine: number;
  lineCount: number;
  similarity: number;
}

export interface ParsedFileDiff {
  path: string;
  oldPath?: string;
  status: FileChangeStatus;
  role: AngularFileRole;
  additions: number;
  deletions: number;
  isBinary: boolean;
  isNoise: boolean;
  noiseReason?: NoiseReason;
  hunks: DiffHunk[];
  /** Semantic Diff: functions/methods/consts relocated within the file with no logic change */
  movedBlocks?: MovedCodeBlock[];
  /** Semantic Diff: 0-based hunk indices containing whitespace/formatting-only edits */
  formatOnlyHunkIndices?: number[];
  /** Full new file text if readable from workspace (for AST & context) */
  newContent?: string;
}

// ----------------------------------------------------------------------------
// Angular Triplet Grouping & Blast Radius
// ----------------------------------------------------------------------------

export type RiskTier = 'critical' | 'high' | 'medium' | 'low' | 'noise';

export interface BlastRadiusCaller {
  filePath: string;
  line: number;
  symbol: string;
  snippet: string;
  inPr: boolean;
  /** True when real tsc / ngc compiler check confirmed a build error at/near this caller */
  compilerBroken?: boolean;
  compilerTestError?: boolean;
  compilerCode?: string;
  compilerMessage?: string;
}

export type ReadingChapterId =
  | 'contracts'
  | 'core-services'
  | 'routing-auth'
  | 'ui-components'
  | 'config-tests';

/** One language, framework or library a project is built with. */
export interface StackEntry {
  /** Stable key rules refer to, e.g. `angular`, `spring`, `java`. */
  id: string;
  name: string;
  /** Installed version from the lockfile, else the lowest the manifest allows; missing when neither says. */
  version?: string;
  /** The file that says so. */
  source: string;
}

export interface ProjectProfile {
  /** Folder of the project, `.` for the repository root, empty when no manifest covers the file. */
  root: string;
  stack: StackEntry[];
}

export interface AngularUnit {
  id: string;
  /** The project this unit belongs to and what it is built with. */
  project?: ProjectProfile;
  name: string; // e.g., "OrderCheckoutComponent" or "order-status.const.ts"
  basePath: string; // e.g., "src/app/features/orders/components/order-checkout/order-checkout"
  featureCluster: string; // e.g., "orders", "auth", "shared/constants"
  kind: 'component-triplet' | 'service' | 'constant-file' | 'model-file' | 'routing-auth' | 'i18n' | 'config' | 'standalone';
  /** Guided Reading Order chapter (Contracts -> Core Services -> Routing -> UI -> Config/Tests) */
  readingChapter?: ReadingChapterId;
  readingOrder?: number;
  riskTier: RiskTier;
  riskScore: number; // 0-100
  riskReasons: string[];
  files: ParsedFileDiff[];
  totalAdditions: number;
  totalDeletions: number;
  blastRadius: BlastRadiusCaller[];
  findingCounts: {
    duplicate: number;
    structure: number;
    consistency: number;
    ast: number;
    ai: number;
    total: number;
  };
}

export interface FeatureCluster {
  id: string;
  name: string;
  unitIds: string[];
  fileCount: number;
  additions: number;
  deletions: number;
  maxRiskTier: RiskTier;
  findingCount: number;
}

// ----------------------------------------------------------------------------
// Repo DNA (Asset Registry, Folder Blueprint & Golden Patterns)
// ----------------------------------------------------------------------------

export type AssetKind =
  | 'constant'
  | 'enum'
  | 'interface'
  | 'type'
  | 'helper'
  | 'pipe'
  | 'directive'
  | 'component'
  | 'service';

export interface RepoAsset {
  id: string;
  name: string;
  kind: AssetKind;
  filePath: string;
  line: number;
  exported: boolean;
  isSharedLocation: boolean;
  /** Extracted literal string/number values for constants & enums, or property names for interfaces */
  tokens: string[];
  /** Raw values map for constants/enums so we catch renamed duplicates with identical values */
  literalValues: string[];
  signature?: string;
  /** Selector for Angular components/directives/pipes */
  angularSelector?: string;
}

export interface FolderRule {
  id: string;
  description: string;
  /** Which file roles or filename patterns this rule applies to */
  filePattern: string;
  /** Allowed glob paths where such files belong */
  allowedPaths: string[];
  /** Disallowed glob paths */
  disallowedPaths?: string[];
  /** Preferred shared location message */
  recommendedPath: string;
}

export interface GoldenPatternProfile {
  diStyle: 'inject' | 'constructor' | 'mixed';
  stateStyle: 'signals' | 'rxjs' | 'mixed';
  controlFlowStyle: 'modern-at' | 'structural-star' | 'mixed';
  changeDetectionDefault: 'OnPush' | 'Default' | 'mixed';
  componentStyle: 'standalone' | 'ngmodule' | 'mixed';
  /** Detected major version of @angular/core in root or sub-project package.json, if Angular */
  angularMajorVersion?: number;
  /** Fraction (0..1) of *ngFor directives in baseline templates that include trackBy (when >=10 exist) */
  ngForTrackByUsageRate?: number;
  baseApiServiceName?: string;
  sharedConstantsDirs: string[];
  sharedUtilsDirs: string[];
  sharedModelsDirs: string[];
  sharedComponentsDirs: string[];
  stats: {
    totalComponents: number;
    injectCount: number;
    constructorCount: number;
    signalsCount: number;
    behaviorSubjectCount: number;
    onPushCount: number;
    modernControlFlowCount: number;
    legacyControlFlowCount: number;
    standaloneCount: number;
  };
}

export interface RepoDNA {
  repoPath: string;
  repoName: string;
  scannedAt: string;
  commitSha?: string;
  totalFilesScanned: number;
  assets: RepoAsset[];
  folderRules: FolderRule[];
  goldenPatterns: GoldenPatternProfile;
}

// ----------------------------------------------------------------------------
// Consistency Drift & Duplicate Asset Matching
// ----------------------------------------------------------------------------

export interface DuplicateMatch {
  newSymbol: string;
  newKind: AssetKind;
  newFilePath: string;
  newLine: number;
  matchType: 'exact-name' | 'value-overlap' | 'structural' | 'semantic' | 'same-body';
  similarity: number; // 0..1
  overlappingValues: string[];
  existingAsset: RepoAsset;
}

export interface ConsistencyVariant {
  label: string;
  count: number;
  percentage: number;
  isCanonical: boolean;
  files: string[];
}

export interface ConsistencyMetric {
  id: string;
  name: string;
  description: string;
  canonicalLabel: string;
  repoBaseline: string;
  variants: ConsistencyVariant[];
  outlierFiles: string[];
  driftScore: number; // 0 = 100% consistent, 100 = completely chaotic
}

// ----------------------------------------------------------------------------
// Rules & Findings
// ----------------------------------------------------------------------------

export type FindingCategory =
  | 'duplicate'
  | 'structure'
  | 'consistency'
  | 'ast'
  | 'ai-logic'
  | 'security';

export type FindingSeverity = 'critical' | 'high' | 'medium' | 'low' | 'info';

export type FindingSource =
  | 'ast-100'
  | 'custom-rule'
  | 'repo-dna'
  | 'claude-cli'
  | 'codex-cli'
  | 'human';

export type FindingDecision = 'pending' | 'accepted' | 'dismissed' | 'false-positive';

export interface StaticCoverage {
  languages: Array<{
    language: string;
    files: number;
    /** `compiler`: type-checked; `syntax`: rules on the syntax tree; `pattern`: text patterns; `none`: not checked. */
    level: 'compiler' | 'syntax' | 'pattern' | 'none';
    /** Files that could only be read in part, or not at all. */
    incomplete?: number;
  }>;
  /** Projects the change touches and what each is built with. */
  projects?: ProjectProfile[];
  /** Files left out and why. */
  notes: string[];
}

export interface Finding {
  id: string;
  runId: string;
  unitId: string;
  filePath: string;
  line: number;
  endLine?: number;
  side: 'RIGHT' | 'LEFT';
  category: FindingCategory;
  severity: FindingSeverity;
  source: FindingSource;
  /** Optional rule engine that emitted this finding (distinguishes `ast-regex`/`structure` from verified AST) */
  ruleEngine?: RuleEngineKind;
  ruleId: string;
  ruleName: string;
  title: string;
  message: string;
  suggestion?: string;
  codeSnippet?: string;
  /** Populated when category === 'duplicate' */
  duplicateMatch?: DuplicateMatch;
  decision: FindingDecision;
  editedMessage?: string;
  verified: boolean;
  confidence: number; // 0..1 (AST rules = 1.0)
  /** True if emitted by a rule in shadow mode (excluded from health score & default GitHub export) */
  shadow?: boolean;
  /** Hidden only because the diff alone could not back it; shown once the proof pass confirms it. */
  needsProof?: boolean;
  /** A convention, performance or style remark: true as stated, but not evidence of a defect. */
  advisory?: boolean;
  /** Exact verbatim code snippet verified against the diff hunk */
  evidenceQuote?: string;
  issueKind?: 'boundary' | 'guard' | 'nullability' | 'other';
  contractQuote?: string;
  /** The deleted line that caused the problem, checked against the diff. */
  removedQuote?: string;
  evidenceOrigin?: 'added' | 'relocated' | 'context' | 'removed';
  /** Native GitHub ```suggestion replacement block for 1-click commit */
  githubSuggestion?: {
    startLine?: number;
    endLine: number;
    replacement: string;
  };
  /** Status for carried-over manual human comments across Incremental Re-Review rounds */
  carriedOverStatus?: 'line-changed' | 'unchanged';
  /** Feature #1: Claude <-> Codex Cross-Examination verdict attached to this finding */
  /** Span of the single changed token covered by grounded evidence. */
  changedEvidence?: string;
  conditionTest?: string;
  calibration?: {raw:number; accepted:number; falsePositives:number; dismissed:number};
  crossExam?: CrossExamVerdict;
  /** Feature #5: Historical PR citation from Team Review Memory (e.g. "PR #284") */
  teamMemoryCitation?: string;
}

export type RuleEngineKind =
  | 'ast-builtin'
  | 'ast-regex'
  | 'ast-grep'
  | 'structure'
  | 'duplicate'
  | 'consistency'
  | 'ai-scoped';

export interface ReviewRule {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
  engine: RuleEngineKind;
  category: FindingCategory;
  severity: FindingSeverity;
  globs: string[];
  /** Group shown in Rule Studio, usually the language or framework. */
  pack?: string;
  /** The rule only applies to projects using one of these; versions are major versions. */
  requires?: Array<{ stack: string; min?: number; max?: number }>;
  /** Optional exclude glob patterns (e.g. legacy folders or spec files) */
  excludeGlobs?: string[];
  /** 'enforce' (default) or 'shadow' (observe precision without impacting score/export) */
  mode?: 'enforce' | 'shadow';
  /** Optional regex or ast-grep structural pattern for custom deterministic rules */
  pattern?: string;
  /** Target language for engine === 'ast-grep' */
  astGrepLanguage?: 'typescript' | 'tsx' | 'javascript' | 'html' | 'css';
  /** Optional ast-grep rewrite template for automatic 1-click GitHub suggestions */
  fixPattern?: string;
  /** Deterministic path rules when engine === 'structure' */
  allowedPaths?: string[];
  disallowedPaths?: string[];
  /** Trigger keywords/imports to decide whether to invoke an AI-scoped rule */
  triggers?: string[];
  /** Focused instruction passed to Claude/Codex CLI when engine === 'ai-scoped' */
  promptInstruction?: string;
  goodExample?: string;
  badExample?: string;
  /** Unit-test samples validated before saving */
  mustMatch?: string[];
  mustNotMatch?: string[];
  requiresSampleValidation?: boolean;
  source: 'builtin' | 'project' | 'learned';
  createdAt?: string;
}

export type SuppressionScope = 'line' | 'file' | 'folder' | 'repo';

export interface FalsePositiveSuppression {
  id: string;
  ruleId: string;
  filePattern: string;
  symbolOrSnippet?: string;
  scope?: SuppressionScope;
  reason: string;
  createdAt: string;
}

export interface RulePrecisionStats {
  ruleId: string;
  accepted: number;
  dismissed: number;
  falsePositives: number;
  total: number;
  /** accepted / (accepted + falsePositives), null without labels */
  precision: number | null;
  /** True when labelled count >= 5 and precision < 0.60 */
  noisy: boolean;
  /** True when labelled count >= 10 and precision < 0.35 */
  suggestDisable: boolean;
}

export interface DryRunRuleRequest {
  repoPath: string;
  rule: ReviewRule;
  runId?: string;
  mustMatch?: string[];
  mustNotMatch?: string[];
}

export interface DryRunRuleTestResult {
  kind: 'must-match' | 'must-not-match';
  sample: string;
  passed: boolean;
  matchedSnippet?: string;
}

export interface DryRunRuleMatch {
  fixVerified?: boolean;
  verifiedReplacement?: string;
  filePath: string;
  line: number;
  snippet: string;
}

export interface DryRunRuleResponse {
  regexSafe: boolean;
  regexWarning?: string;
  testResults: DryRunRuleTestResult[];
  prMatchCount: number;
  prMatches: DryRunRuleMatch[];
  warning?: string;
}

export interface GitHubReviewComment {
  id: string;
  threadId?: string;
  filePath: string;
  line: number;
  side?: 'LEFT' | 'RIGHT';
  author: string;
  body: string;
  createdAt: string;
  isResolved: boolean;
  isOutdated?: boolean;
  url?: string;
  replies?: Array<{
    author: string;
    body: string;
    createdAt: string;
  }>;
}

export interface CompilerDiagnostic {
  filePath: string;
  line: number;
  column?: number;
  code: string;
  message: string;
  scope: 'application' | 'test';
}

export interface CompilerCheckSummary {
  unconfiguredJsFiles?: number;
  /** TypeScript files outside every tsconfig, so no compiler ever builds them. */
  unconfiguredTsFiles?: number;
  /** Installed packages whose major version differs from this commit; files importing them are not judged. */
  dependencyDrift?: string[];
  ran: boolean;
  tool: 'tsc' | 'ngc' | 'none';
  durationMs: number;
  totalErrors: number;
  diagnostics?: CompilerDiagnostic[];
  missingTslib?: boolean;
  testErrors?: number;
  blockTestErrors?: boolean;
  brokenExternalCallers: number;
  error?: string;
}

export interface MergeReadinessCheck {
  id: string;
  label: string;
  passed: boolean;
  blocking: boolean;
  detail: string;
  count: number;
}

export interface MergeReadinessGate {
  ready: boolean;
  blockingFailed: number;
  checks: MergeReadinessCheck[];
}

// ----------------------------------------------------------------------------
// Review Run, Checkpoints & Streaming Progress
// ----------------------------------------------------------------------------

export interface BatchCheckpoint {
  batchId: string;
  provider: 'claude-cli' | 'codex-cli';
  auditorName: string;
  unitIds: string[];
  status: 'pending' | 'running' | 'completed' | 'paused-rate-limit' | 'failed';
  findingsCount: number;
  durationMs?: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  costUsd?: number;
  cached?: boolean;
  error?: string;
  updatedAt: string;
}

export interface ReviewRunSummary {
  totalFiles: number;
  noiseFilesCollapsed: number;
  logicalUnits: number;
  highRiskUnits: number;
  totalAdditions: number;
  totalDeletions: number;
  healthScore: number; // 0..100
  countsByCategory: Record<FindingCategory, number>;
  countsBySeverity: Record<FindingSeverity, number>;
  countsByDecision: Record<FindingDecision, number>;
}

export interface ReviewRun {
  id: string;
  repoPath: string;
  repoName: string;
  pr: PrSummary;
  provider: ReviewProvider;
  claudeModel?: string;
  codexModel?: string;
  status: 'running' | 'completed' | 'paused-rate-limit' | 'failed' | 'cancelled';
  startedAt: string;
  completedAt?: string;
  summary: ReviewRunSummary;
  units: AngularUnit[];
  clusters: FeatureCluster[];
  findings: Finding[];
  consistencyMetrics: ConsistencyMetric[];
  duplicates: DuplicateMatch[];
  repoDnaSummary?: {
    totalAssets: number;
    sharedConstantsCount: number;
    goldenPatterns: GoldenPatternProfile;
  };
  checkpoints: BatchCheckpoint[];
  /** Previous run id for the same repo + PR/branch (Incremental Re-Review) */
  previousRunId?: string;
  /** Head commit SHA when this run was scanned (for True Round-2 Diff) */
  headCommitSha?: string;
  /** The reviewer's explicit decision for this scanned snapshot. */
  reviewCompletion?: ReviewCompletion;
  /** File paths changed between previousRunId.headCommitSha and current headCommitSha */
  changedFilesSincePrevRun?: string[];
  /** Synced existing GitHub PR review comments & threads (anti-duplicate + read replies) */
  githubComments?: GitHubReviewComment[];
  /** Explicit flag indicating whether GitHub PR thread sync succeeded (prevents false-green "0 thread mở" on fetch failure) */
  githubCommentsSynced?: boolean;
  /** Error message when GitHub PR thread sync failed */
  githubCommentsError?: string;
  astWarnings?: string[];
  /** What static analysis really looked at, so an unchecked language is never read as a clean one. */
  staticCoverage?: StaticCoverage;
  /** Real tsc / ngc compiler ground-truth verification summary */
  compilerCheck?: CompilerCheckSummary;
  /** Interactive Blast Radius & Dependency Architecture Graph */
  architectureGraph?: ArchitectureGraph;
  /** Delta comparison against previousRunId */
  deltaSummary?: {
    fixed: number;
    persisted: number;
    added: number;
    carriedOverDismissed: number;
    carriedOverHuman?: number;
  };
  /** Token usage, USD cost equivalent & cache savings for AI batches in this run */
  aiUsage?: AiTokenUsage;
  /** Feature #1: Latest Claude <-> Codex Cross-Examination council report */
  crossExamReport?: CrossExamReport;
  /** Feature #6: Full-Stack Monorepo report (Angular + React/Next.js + NestJS FE<->BE bridges) */
  fullstackReport?: FullStackMonorepoReport;
  /** Feature #7: AI Slop Radar analysis for this PR */
  slopRadar?: AiSlopRadarReport;
  /** Feature #5: Historical Team Review Memory citations matched on this run */
  teamMemoryHints?: TeamMemoryMatchHint[];
  /** Isolated PR workspace metadata when this review runs inside a dedicated PR folder */
  isolatedWorkspace?: {
    id: string;
    workspacePath: string;
    kind: 'remote-pr' | 'local-pr';
    repoName?: string;
    remoteUrl?: string;
    sourceRepoPath?: string;
    prNumber?: number;
    baseRef: string;
    headRef: string;
  };
  error?: string;
}

export interface ScanProgressEvent {
  runId: string;
  stage:
    | 'fetching-pr'
    | 'parsing-diff'
    | 'scanning-dna'
    | 'running-ast'
    | 'checking-duplicates'
    | 'checking-consistency'
    | 'running-ai-batches'
    | 'verifying'
    | 'completed'
    | 'paused-rate-limit'
    | 'error';
  percent: number; // 0..100
  message: string;
  detail?: string;
  completedBatches?: number;
  totalBatches?: number;
  findingsSoFar?: number;
  diffStats?: { totalFiles: number; noiseFilesCollapsed: number };
  aiUsage?: AiTokenUsage;
  timestamp: string;
}

// ----------------------------------------------------------------------------
// API Request / Response Contracts (Engine HTTP Server <-> Tauri Desktop UI)
// ----------------------------------------------------------------------------

export interface StartReviewRequest {
  repoPath: string;
  /** Optional remote Git/GitHub repo or PR URL — automatically clones into isolated PR workspace */
  remoteUrl?: string;
  /** When true (or when remoteUrl is provided), creates a dedicated isolated folder for this PR */
  isolateWorkspace?: boolean;
  /** Optional pre-created isolated workspace id */
  workspaceId?: string;
  prNumber?: number;
  baseRef?: string;
  headRef?: string;
  provider: ReviewProvider;
  claudeModel?: string;
  codexModel?: string;
  /** Max concurrent CLI sub-processes (default 2 to protect sub quota) */
  concurrency?: number;
  /** Skip noise files & run AI only on critical/high/medium units */
  smartScope?: boolean;
  /** Review local uncommitted/staged working tree changes instead of committed refs */
  workingTreeMode?: WorkingTreeMode;
  /** Resume an existing paused run */
  resumeRunId?: string;
}

export interface CompileRuleRequest {
  repoPath: string;
  naturalLanguage: string;
  sampleCode?: string;
  provider: 'claude-cli' | 'codex-cli' | 'heuristic';
}

export interface CompileRuleResponse {
  rule: ReviewRule;
  explanation: string;
}

export type GitHubPublishMode = 'pending-draft' | 'comment' | 'request-changes' | 'approve';

export type ReviewCompletionMode = 'local' | 'approve' | 'request-changes';

export interface ReviewCompletion {
  mode: ReviewCompletionMode;
  completedAt: string;
  reviewUrl?: string;
  /** Reviewer's progress at the time of confirmation. Legacy receipts may omit it. */
  reviewProgress?: {
    reviewedUnitIds: string[];
    totalUnitCount: number;
  };
}

export interface ReviewCompletionTarget {
  status: 'ready' | 'local-only' | 'stale' | 'unavailable';
  message?: string;
}

export interface CompleteReviewRequest {
  mode: ReviewCompletionMode;
  reviewedUnitIds: string[];
  acceptedFindingIds: string[];
}

export type CompleteReviewResult =
  | { completion: ReviewCompletion }
  | { target?: ReviewCompletionTarget; error: string };

export interface GitHubPublishRequest {
  runId: string;
  mode: GitHubPublishMode;
  summaryBody?: string;
  findingIds?: string[]; // if omitted, publishes all 'accepted' findings
  /** Optional base64-encoded image for a top-level PR comment. */
  imageBase64?: string;
}

export interface GitHubPendingReviewInfo {
  id: number;
  htmlUrl: string;
  filesUrl: string;
  commitId?: string;
  commentCount?: number;
}

export interface GitHubPendingReviewStatus {
  hasPending: boolean;
  review?: GitHubPendingReviewInfo;
  error?: string;
}

export interface GitHubDeletePendingReviewResult {
  deleted: boolean;
  reviewId?: number;
  error?: string;
}

export interface GitHubPublishResult {
  success: boolean;
  reviewUrl?: string;
  /** Populated when GitHub rejects a new Pending Draft Review because one already exists on this PR. */
  existingPendingReviewUrl?: string;
  existingPendingReviewFilesUrl?: string;
  existingPendingReviewId?: number;
  postedComments: number;
  skippedComments: number;
  skippedDuplicates?: number;
  skippedOutOfDiff?: number;
  error?: string;
}

export interface FixPromptOptions {
  runId: string;
  findingIds?: string[]; // defaults to all accepted (or pending+accepted if none accepted yet)
  language: 'vi' | 'en';
  includeRepoBlueprint: boolean;
}

export interface FixPromptResult {
  markdown: string;
  findingCount: number;
  fileCount: number;
}

export interface BatchFindingUpdateItem {
  findingId: string;
  decision?: FindingDecision;
  editedMessage?: string;
  falsePositiveReason?: string;
  suppressionScope?: SuppressionScope;
}

export interface BatchFindingUpdateRequest {
  updates: BatchFindingUpdateItem[];
}

export interface BatchFindingUpdateResponse {
  updated: Finding[];
  summary: ReviewRunSummary;
}

export interface FileSliceLine {
  lineNumber: number;
  content: string;
  isHighlight: boolean;
}

export interface FileSliceResponse {
  filePath: string;
  absolutePath: string;
  startLine: number;
  endLine: number;
  totalLines: number;
  highlightLine: number;
  lines: FileSliceLine[];
}

export interface CreateManualFindingRequest {
  unitId: string;
  filePath: string;
  line: number;
  side?: 'RIGHT' | 'LEFT';
  severity: FindingSeverity;
  title?: string;
  message: string;
  suggestion?: string;
}

export interface CreateManualFindingResponse {
  finding: Finding;
  summary: ReviewRunSummary;
}

export interface DeleteManualFindingResponse {
  deletedId: string;
  summary: ReviewRunSummary;
}

export interface UnitAiReviewRequest {
  provider: 'claude-cli' | 'codex-cli' | 'both';
  claudeModel?: string;
  codexModel?: string;
  /** Optional 1-line Tech Lead focus instruction for this unit deep-dive */
  customFocus?: string;
}

export interface UnitAiReviewResponse {
  unitId: string;
  addedFindings: Finding[];
  findings: Finding[];
  summary: ReviewRunSummary;
  /** Token usage & USD cost of this specific unit deep-dive call */
  aiUsage?: AiTokenUsage;
  /** Cumulative AI usage across the entire review run */
  runAiUsage?: AiTokenUsage;
}

// ----------------------------------------------------------------------------
// Auto-Import Repo Guidelines (CLAUDE.md / REVIEW.md / AGENTS.md / .cursor / Lessons)
// ----------------------------------------------------------------------------

export type RepoInstructionKind =
  | 'claude'
  | 'review'
  | 'agents'
  | 'cursor-rule'
  | 'copilot'
  | 'lessons'
  | 'custom';

export interface RepoInstructionFile {
  relativePath: string;
  kind: RepoInstructionKind;
  sizeBytes: number;
  preview: string;
  estimatedRuleCount: number;
  /** Auto-derived path scope globs from nested directory or frontmatter (e.g. ['program-code/frontend/**']) */
  scopeGlobs?: string[];
  /** Human-friendly group label (e.g. 'Chung', 'FE', 'BE', 'Batch', 'Mobile', 'Lessons') */
  scopeLabel?: string;
}

export interface DiscoverRepoInstructionsResponse {
  files: RepoInstructionFile[];
  combinedPreview: string;
}

export interface ImportRepoRulesRequest {
  repoPath: string;
  filePaths?: string[];
  /** Optional additional repo-relative markdown paths manually added by the user */
  extraFilePaths?: string[];
  provider?: 'heuristic' | 'claude-cli' | 'codex-cli';
  save?: boolean;
  /** Max rules extracted per file (default 12, capped at 25) */
  maxRulesPerFile?: number;
}

export interface ImportRepoRulesResponse {
  files: RepoInstructionFile[];
  importedRules: ReviewRule[];
  savedCount: number;
}

// ----------------------------------------------------------------------------
// Multi-PR Inbox (gh-dash style) & CLI / Deep-Link Launcher
// ----------------------------------------------------------------------------

export interface InboxPrItem {
  id: string;
  number: number;
  title: string;
  author: string;
  repoFullName: string;
  localRepoPath?: string;
  headRef: string;
  baseRef: string;
  url: string;
  updatedAt: string;
  additions: number;
  deletions: number;
  changedFiles: number;
  isDraft: boolean;
  ciStatus: 'passing' | 'failing' | 'pending' | 'unknown';
  reviewDecision?: string;
  role: 'review-requested' | 'authored' | 'local-repo';
}

export interface InboxResponse {
  items: InboxPrItem[];
  fetchedAt: string;
  ghAuthenticated: boolean;
  error?: string;
}

export interface LaunchTarget {
  repoPath: string;
  prNumber?: number;
  workingTreeMode?: WorkingTreeMode;
  baseRef?: string;
  headRef?: string;
  createdAt: string;
}

// ----------------------------------------------------------------------------
// WOW #1: 1-Click Apply Local File Fix & Safe Undo
// ----------------------------------------------------------------------------

export interface ApplyLocalFixRequest {
  /** Optional custom replacement override (defaults to finding.suggestedCode) */
  suggestedCode?: string;
  /** If true, also mark finding decision as 'accepted' */
  markAccepted?: boolean;
}

export interface AppliedLocalPatchSummary {
  patchId: string;
  findingId: string;
  filePath: string;
  line: number;
  endLine: number;
  strategy: 'ast-grep' | 'line-replace';
  beforeSnippet: string;
  afterSnippet: string;
  bytesWritten: number;
  appliedAt: string;
  canUndo: boolean;
}

export interface ApplyLocalFixResponse {
  patch: AppliedLocalPatchSummary;
  finding?: Finding;
  summary?: ReviewRunSummary;
}

export interface UndoLocalFixResponse {
  patchId: string;
  findingId: string;
  filePath: string;
  restored: boolean;
  revertedAt: string;
}

// ----------------------------------------------------------------------------
// WOW #2: Interactive Blast Radius & Dependency Architecture Graph
// ----------------------------------------------------------------------------

export type ArchitectureGraphLane = ReadingChapterId | 'external';

export interface ArchitectureGraphNode {
  id: string;
  label: string;
  sublabel: string;
  lane: ArchitectureGraphLane;
  unitId?: string;
  filePath: string;
  line?: number;
  riskTier: RiskTier;
  riskScore: number;
  findingCount: number;
  criticalCount: number;
  fileCount: number;
  isExternal: boolean;
  hasCircular: boolean;
  hasBlastRadius: boolean;
  hasCrossFeature: boolean;
  hasDrift: boolean;
  compilerErrorCount: number;
  sampleSymbol?: string;
  /** Feature #6: Full-stack technology layer badge for monorepo Archify view */
  stackLayer?: 'angular' | 'react-nextjs' | 'nestjs-api' | 'java' | 'shared-contract' | 'external';
}

export type ArchitectureGraphEdgeKind =
  | 'import'
  | 'circular'
  | 'blast-radius'
  | 'cross-feature';

export interface ArchitectureGraphEdge {
  id: string;
  source: string;
  target: string;
  kind: ArchitectureGraphEdgeKind;
  label?: string;
  diagnosticCode?: string;
  bidirectional?: boolean;
  /** Feature #6: True when this edge represents a Frontend HTTP call -> Backend Controller contract bridge */
  isApiContractBridge?: boolean;
  /** Feature #6: True when FE/BE DTO or HTTP method drift was detected across this bridge */
  contractDrift?: boolean;
}

export interface ArchitectureGraph {
  schemaVersion?: number;
  generatedAt: string;
  nodes: ArchitectureGraphNode[];
  edges: ArchitectureGraphEdge[];
  mermaid: string;
  stats: {
    totalNodes: number;
    prNodeCount: number;
    externalImpactCount: number;
    importEdgeCount: number;
    circularEdgeCount: number;
    blastRadiusEdgeCount: number;
    crossFeatureEdgeCount: number;
    omittedPrUnits: number;
  };
}

// ----------------------------------------------------------------------------
// WOW #3: Open in Editor (Cursor / VS Code / Zed) & Live Watch Working Tree
// ----------------------------------------------------------------------------

export type EditorId = 'cursor' | 'vscode' | 'zed' | 'antigravity' | 'webstorm' | 'default';

export interface DetectedEditor {
  id: EditorId;
  label: string;
  installed: boolean;
  command?: string;
}

export interface EditorsResponse {
  editors: DetectedEditor[];
  defaultEditor: EditorId;
}

export interface OpenInEditorRequest {
  repoPath: string;
  filePath: string;
  line?: number;
  column?: number;
  editor?: EditorId;
}

export interface OpenInEditorResponse {
  opened: boolean;
  editor: EditorId;
  editorLabel: string;
  absolutePath: string;
  line: number;
  error?: string;
}

export interface WorkingTreeWatchEvent {
  type: 'ready' | 'changed' | 'error';
  repoPath: string;
  fingerprint: string;
  changedFiles: string[];
  workingTree: WorkingTreeStatus;
  /** Current local HEAD commit SHA (`UNBORN` if repository has no commits yet) */
  headSha?: string;
  /** Current checked-out branch name (or `HEAD` when detached) */
  currentBranch?: string;
  /** True when HEAD SHA or checked-out branch changed since the previous snapshot */
  headChanged?: boolean;
  timestamp: string;
  error?: string;
}

// ----------------------------------------------------------------------------
// GROUP A — Archify Pro (Deterministic JSON-IR Multi-Diagram & HTML Export)
// ----------------------------------------------------------------------------

export type ArchifyDiagramKind = 'architecture' | 'sequence' | 'before-after';

export interface ArchifyValidationIssue {
  code: string;
  severity: 'warning' | 'info';
  message: string;
  resolvedByLayout?: boolean;
}

export interface ArchifySequenceParticipant {
  id: string;
  label: string;
  sublabel: string;
  role: 'ui' | 'route' | 'service' | 'api' | 'state' | 'external';
  filePath?: string;
  unitId?: string;
  riskTier: RiskTier;
}

export interface ArchifySequenceStep {
  id: string;
  order: number;
  fromId: string;
  toId: string;
  label: string;
  detail?: string;
  kind: 'call' | 'http' | 'signal' | 'broken' | 'circular';
  filePath?: string;
  line?: number;
  diagnosticCode?: string;
}

export interface ArchifyBeforeAfterItem {
  id: string;
  label: string;
  sublabel: string;
  status: 'added' | 'modified' | 'removed' | 'broken-external' | 'circular';
  chapter: ArchitectureGraphLane;
  filePath: string;
  unitId?: string;
  beforeSummary: string;
  afterSummary: string;
  deltaLines: { added: number; removed: number };
  findingCount: number;
  isExternal?: boolean;
}

export interface ArchifyDiagramBundle {
  generatedAt: string;
  runId: string;
  prTitle: string;
  repoName: string;
  architecture: ArchitectureGraph;
  sequence: {
    participants: ArchifySequenceParticipant[];
    steps: ArchifySequenceStep[];
    mermaid: string;
  };
  beforeAfter: {
    items: ArchifyBeforeAfterItem[];
    summary: {
      added: number;
      modified: number;
      removed: number;
      brokenExternal: number;
      circularPairs: number;
    };
    mermaid: string;
  };
  validation: {
    valid: boolean;
    score: number;
    edgeCrossingsEstimate: number;
    labelOverlapCount: number;
    issues: ArchifyValidationIssue[];
  };
}

export interface ArchifyExportHtmlResponse {
  html: string;
  filename: string;
  sizeBytes: number;
}

// ----------------------------------------------------------------------------
// GROUP B — Local TestSprite (PR Test Planner, Playwright Verifier & MCP)
// ----------------------------------------------------------------------------

export type PrTestCaseCategory =
  | 'route-smoke'
  | 'component-interaction'
  | 'api-contract'
  | 'console-health'
  | 'visual-check';

export interface PrTestCaseAssertion {
  kind:
    | 'visible'
    | 'text'
    | 'no-console-error'
    | 'no-page-error'
    | 'no-5xx'
    | 'selector-exists'
    | 'url-matches';
  target?: string;
  expected?: string;
  description: string;
}

export interface PrTestCaseStep {
  action: 'goto' | 'click' | 'fill' | 'wait' | 'assert' | 'screenshot';
  selector?: string;
  value?: string;
  label: string;
}

export interface PrTestCase {
  id: string;
  title: string;
  description: string;
  category: PrTestCaseCategory;
  priority: 'critical' | 'high' | 'medium';
  routePath: string;
  sourceUnitId?: string;
  sourceFilePath: string;
  relatedFindingIds: string[];
  steps: PrTestCaseStep[];
  assertions: PrTestCaseAssertion[];
  playwrightCode: string;
  /** Source-discovered endpoints to report against actual browser traffic. */
  apiObservation?: { candidatePaths: string[] };
}

export interface DetectedPrRoute {
  path: string;
  componentName?: string;
  componentSelector?: string;
  filePath: string;
  changedInPr: boolean;
}

export interface PrTestPlan {
  id: string;
  runId: string;
  repoPath: string;
  generatedAt: string;
  baseUrl: string;
  detectedFramework: 'angular' | 'react' | 'vue' | 'vite' | 'generic';
  detectedRoutes: DetectedPrRoute[];
  testCases: PrTestCase[];
  fullPlaywrightSpec: string;
  /** Optional PRD/Intent specification synthesized before business-flow test generation */
  standardizedPrd?: StandardizedPrd;
  /** Number of test cases promoted automatically from Regression Memory */
  regressionCaseCount?: number;
}

export interface RuntimeStepTrace {
  stepIndex: number;
  label: string;
  status: 'passed' | 'failed' | 'healed';
  durationMs: number;
  error?: string;
  healedSelector?: string;
  screenshotDataUrl?: string;
}

export interface RuntimeDiagnosticEvent {
  kind:
    | 'console-error'
    | 'page-error'
    | 'network-error'
    | 'assertion-failed'
    | 'selector-broken';
  message: string;
  url?: string;
  statusCode?: number;
  selector?: string;
  filePath?: string;
  line?: number;
}

export interface PrTestCaseResult {
  testCaseId: string;
  title: string;
  routePath: string;
  status: 'passed' | 'failed' | 'healed' | 'skipped';
  durationMs: number;
  steps: RuntimeStepTrace[];
  diagnostics: RuntimeDiagnosticEvent[];
  rootCause?: {
    layer: 'ui-dom' | 'client-runtime' | 'api-network' | 'selector-drift' | 'unknown';
    summary: string;
    suggestedFix: string;
    probableFilePath?: string;
  };
  finalScreenshotDataUrl?: string;
  healedSelectors: SelfHealingProposal[];
  apiObservation?: {
    responses: Array<{ method: string; path: string; statusCode: number }>;
    unobservedPaths: string[];
    skipReason?: 'sandbox' | 'no-api-responses';
  };
}

export interface RunPrVerificationRequest {
  /** Optional live local dev server URL (e.g. http://localhost:4200). If omitted, runs PR Sandbox in real headless Chromium. */
  baseUrl?: string;
  /** Optional subset of testCaseIds from PrTestPlan */
  testCaseIds?: string[];
  /** Enable Autify-style automatic selector healing during execution (default true) */
  enableSelfHealing?: boolean;
  /** Viewport preset width x height */
  viewport?: { width: number; height: number };
  /** Optional saved encrypted Playwright storageState profile ID for authenticated testing */
  authProfileId?: string;
  /** Optional user-provided PRD / acceptance criteria markdown for intent-driven verification */
  prdMarkdown?: string;
  /** Also execute real Backend API functional, auth & negative payload checks */
  includeBackendApi?: boolean;
  /** Optional separate backend API base URL (defaults to baseUrl when omitted) */
  apiBaseUrl?: string;
  /** Optional Bearer token override for Backend API happy-path checks */
  bearerToken?: string;
}

export interface PrRuntimeVerificationRun {
  id: string;
  runId: string;
  planId: string;
  baseUrl: string;
  startedAt: string;
  completedAt: string;
  durationMs: number;
  browserInfo: {
    name: string;
    executablePath?: string;
    mode: 'chromium-live' | 'chromium-sandbox';
  };
  status: 'passed' | 'failed' | 'healed' | 'skipped' | 'error';
  totals: {
    total: number;
    passed: number;
    healed: number;
    failed: number;
    consoleErrors: number;
    networkErrors: number;
  };
  results: PrTestCaseResult[];
  agentFeedbackPrompt: string;
  error?: string;
  /** Optional Backend API functional & security check report executed alongside FE E2E */
  apiReport?: BackendApiVerificationReport;
  /** Authenticated profile metadata if verification ran with saved storageState */
  authProfileUsed?: {
    id: string;
    name: string;
    role?: string;
  };
}

export interface McpToolInfo {
  name: string;
  description: string;
  category: 'review' | 'archify' | 'testsprite' | 'autify';
}

export interface McpConfigResponse {
  serverName: string;
  command: string;
  args: string[];
  claudeCodeJson: string;
  cursorJson: string;
  codexToml: string;
  tools: McpToolInfo[];
}

// ----------------------------------------------------------------------------
// GROUP C — Autify Self-Healing Locators & Visual Regression Before/After
// ----------------------------------------------------------------------------

export type SelfHealingStrategy =
  | 'data-testid'
  | 'aria-role'
  | 'label-text'
  | 'css-similarity'
  | 'pr-diff-rename';

export interface SelfHealingProposal {
  id: string;
  specFilePath: string;
  specLine: number;
  specEndLine?: number;
  originalSelector: string;
  healedSelector: string;
  strategy: SelfHealingStrategy;
  confidence: number;
  reason: string;
  sourceTemplateFile?: string;
  sourceTemplateLine?: number;
  beforeSpecLine: string;
  afterSpecLine: string;
  canAutoPatch: boolean;
  appliedPatchId?: string;
}

export interface SelfHealingReport {
  generatedAt: string;
  runId: string;
  scannedSpecFiles: number;
  brokenSelectorsFound: number;
  proposals: SelfHealingProposal[];
  truncated?: boolean;
}

export interface ApplySelfHealingRequest {
  proposal: SelfHealingProposal;
}

export interface ApplySelfHealingResponse {
  patch: AppliedLocalPatchSummary;
  proposalId: string;
}

export interface VisualRegressionRequest {
  /** Optional base (before) live URL */
  baseUrl?: string;
  /** Optional head (after) live URL */
  headUrl?: string;
  /** Routes to capture (defaults to PR detected routes) */
  routes?: string[];
  /** Theme to render in sandbox mode */
  theme?: 'dark' | 'light';
  /** Viewport dimensions (default 1280x760) */
  viewport?: { width: number; height: number };
}

export interface VisualDiffRegion {
  x: number;
  y: number;
  width: number;
  height: number;
  label: string;
}

export interface VisualDiffEntry {
  id: string;
  label: string;
  routePath: string;
  viewport: { width: number; height: number };
  theme: 'dark' | 'light';
  beforeDataUrl: string;
  afterDataUrl: string;
  diffDataUrl: string;
  diffPixels: number;
  totalPixels: number;
  diffPercent: number;
  status: 'identical' | 'minor-shift' | 'regression-alert';
  sourceFilePath?: string;
  changedRegions: VisualDiffRegion[];
}

export interface VisualRegressionReport {
  id: string;
  runId: string;
  generatedAt: string;
  mode: 'live-url' | 'chromium-sandbox';
  baseUrl?: string;
  headUrl?: string;
  entries: VisualDiffEntry[];
  summary: {
    totalViews: number;
    identical: number;
    minorShift: number;
    regressionAlerts: number;
    maxDiffPercent: number;
  };
}

// ----------------------------------------------------------------------------
// AI Token Usage, Cost Estimation & Account Quota / Budget Management
// ----------------------------------------------------------------------------

export type AiAccountBillingMode = 'subscription' | 'api';
export type AiBudgetLimitAction = 'warn' | 'fallback-ast' | 'block';

export interface AiProviderUsageBreakdown {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  costUsd: number;
  batches: number;
}

export interface AiTokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  savedInputTokens: number;
  costUsd: number;
  savedCostUsd: number;
  totalBatches: number;
  liveBatches: number;
  cachedUnits: number;
  estimatedOnly?: boolean;
  budgetNotice?: string;
  byProvider: {
    claude: AiProviderUsageBreakdown;
    codex: AiProviderUsageBreakdown;
  };
}

export interface AiAccountQuotaConfig {
  billingMode: AiAccountBillingMode;
  planLabel: string;
  /** Empty or absent keeps the CLI's default model. */
  defaultModel?: string;
  inputPricePer1M: number;
  outputPricePer1M: number;
  monthlyLimitUsd: number; // 0 = unlimited
  dailyTokenLimit: number; // 0 = unlimited
}

export interface AiOptimizationSettings {
  leanCliFlags: boolean;
  unitDiffCache: boolean;
  stripSemanticNoise: boolean;
  tieredEffort: boolean;
}

export interface AiBudgetSettings {
  monthlyLimitUsd: number; // 0 = unlimited
  dailyTokenLimit: number; // 0 = unlimited
  maxPerRunUsd: number; // 0 = unlimited
  usdToVndRate: number;
  onLimitAction: AiBudgetLimitAction;
  optimizations: AiOptimizationSettings;
  accounts: {
    claude: AiAccountQuotaConfig;
    codex: AiAccountQuotaConfig;
  };
  updatedAt: string;
}

export interface AiUsageLogEntry {
  id: string;
  runId: string;
  batchId: string;
  repoName: string;
  provider: 'claude-cli' | 'codex-cli';
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  savedInputTokens: number;
  costUsd: number;
  savedCostUsd: number;
  cached: boolean;
  createdAt: string;
}

export interface AiBudgetAlert {
  level: 'ok' | 'warning' | 'exceeded';
  scope: 'monthly' | 'daily' | 'claude' | 'codex';
  message: string;
  percent: number;
}

export interface AiBudgetStatusResponse {
  settings: AiBudgetSettings;
  period: {
    monthKey: string;
    dayKey: string;
  };
  monthUsage: {
    inputTokens: number;
    outputTokens: number;
    /** Server-side prompt cache read tokens (billed at ~0.1x, tracked separately from fresh totalTokens) */
    cacheReadTokens?: number;
    /** Fresh billable tokens (`inputTokens + outputTokens`), excluding prompt cache reads */
    totalTokens: number;
    costUsd: number;
    savedTokens: number;
    savedCostUsd: number;
    runsCount: number;
    batchesCount: number;
    cacheHits: number;
    claudeCostUsd: number;
    claudeTokens: number;
    claudeCacheReadTokens?: number;
    codexCostUsd: number;
    codexTokens: number;
    codexCacheReadTokens?: number;
  };
  todayUsage: {
    inputTokens: number;
    outputTokens: number;
    /** Server-side prompt cache read tokens today (tracked separately from daily fresh token caps) */
    cacheReadTokens?: number;
    /** Fresh billable tokens today (`inputTokens + outputTokens`), enforced against dailyTokenLimit */
    totalTokens: number;
    costUsd: number;
    savedTokens: number;
    savedCostUsd: number;
    batchesCount: number;
    cacheHits: number;
    claudeTokens: number;
    claudeCacheReadTokens?: number;
    codexTokens: number;
    codexCacheReadTokens?: number;
  };
  cacheStats: {
    cachedEntries: number;
    totalSavedTokens: number;
    totalSavedCostUsd: number;
  };
  alerts: AiBudgetAlert[];
  recentLogs: AiUsageLogEntry[];
}

export interface AiEstimateRequest {
  provider: ReviewProvider;
  mode?: 'demo' | 'pr' | 'branches' | 'working-tree' | 'unit';
  repoPath?: string;
  runId?: string;
  unitId?: string;
  changedFiles?: number;
  additions?: number;
  deletions?: number;
  claudeModel?: string;
  codexModel?: string;
  smartScope?: boolean;
}

export interface AiEstimateResponse {
  provider: ReviewProvider;
  estimatedBatches: number;
  scopedUnits: number;
  cachedUnits: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  costUsd: number;
  costVnd: number;
  unoptimizedInputTokens: number;
  savedTokens: number;
  savedCostUsd: number;
  savingsPercent: number;
  exceedsPerRunLimit: boolean;
  exceedsDailyLimit: boolean;
  exceedsMonthlyLimit: boolean;
  wouldBlock: boolean;
  warningMessage?: string;
  note: string;
}

// ----------------------------------------------------------------------------
// NEXT-GEN WOW SUITE (Features #1, #2, #4, #5, #6, #7)
// ----------------------------------------------------------------------------

// Feature #1 — Multi-Model Cross-Examination Council (Claude <-> Codex)
export type CrossExamStatus = 'verified-consensus' | 'disputed' | 'refuted' | 'single-model';

export interface CrossExamVerdict {
  findingId: string;
  status: CrossExamStatus;
  prosecutorProvider: 'claude-cli' | 'codex-cli' | 'ast-100' | 'custom-rule' | 'repo-dna' | 'human';
  defenseProvider: 'claude-cli' | 'codex-cli' | 'deterministic';
  prosecutorSummary: string;
  defenseArgument: string;
  judgeVerdict: string;
  confidenceAfter: number; // 0..1
  recommendedAction: 'keep' | 'review-human' | 'dismiss';
  examinedAt: string;
  tokensUsed?: number;
  costUsd?: number;
}

export interface CrossExamRequest {
  findingIds?: string[];
  defenseProvider?: 'claude-cli' | 'codex-cli' | 'auto';
  maxFindings?: number;
  claudeModel?: string;
  codexModel?: string;
}

export interface CrossExamReport {
  id: string;
  runId: string;
  generatedAt: string;
  durationMs: number;
  defenseProvider: 'claude-cli' | 'codex-cli' | 'deterministic';
  mode: 'live-cli' | 'deterministic-fallback';
  summary: {
    totalExamined: number;
    consensus: number;
    disputed: number;
    refuted: number;
  };
  verdicts: CrossExamVerdict[];
  tokensUsed: number;
  costUsd: number;
  warning?: string;
}

// Feature #2 — Autonomous PR Healer (Isolated Git Worktree Fix -> Re-tsc -> Re-Playwright)
export type HealerStepKind =
  | 'create-worktree'
  | 'apply-fixes'
  | 'compiler-check'
  | 'playwright-verify'
  | 'generate-patch'
  | 'cleanup-worktree';

export interface HealerStepTrace {
  kind: HealerStepKind;
  label: string;
  status: 'pending' | 'running' | 'passed' | 'failed' | 'skipped';
  durationMs: number;
  detail: string;
}

export interface HealerFilePatch {
  filePath: string;
  additions: number;
  deletions: number;
  unifiedDiff: string;
  fixedFindingIds: string[];
}

export interface PrHealerRequest {
  findingIds?: string[];
  includeBrokenExternalCallers?: boolean;
  provider?: 'auto' | 'claude-cli' | 'codex-cli' | 'deterministic-only';
  runCompilerCheck?: boolean;
  runPlaywrightVerify?: boolean;
  devServerUrl?: string;
  maxIterations?: number;
}

export interface PrHealerSession {
  id: string;
  runId: string;
  repoPath: string;
  status: 'running' | 'verified-ready' | 'partial' | 'failed' | 'applied' | 'discarded';
  startedAt: string;
  completedAt?: string;
  durationMs: number;
  branchBaseRef: string;
  worktreeCleaned: boolean;
  targetFindingIds: string[];
  resolvedFindingIds: string[];
  remainingFindingIds: string[];
  steps: HealerStepTrace[];
  compilerBefore?: { totalErrors: number; brokenExternalCallers: number };
  compilerAfter?: { totalErrors: number; brokenExternalCallers: number };
  playwrightAfter?: { ran: boolean; passed: number; failed: number; healed: number };
  filePatches: HealerFilePatch[];
  combinedPatch: string;
  summary: string;
  error?: string;
}

export interface ApplyHealerPatchResponse {
  sessionId: string;
  appliedFiles: string[];
  backupId: string;
  canUndo: boolean;
  appliedAt: string;
}

// Feature #4 — macOS Menu Bar Autopilot (Background Watcher + 0đ Pre-Scan)
export interface AutopilotWatchedRepo {
  repoPath: string;
  repoName: string;
  enabled: boolean;
  autoScanInboxPrs: boolean;
  autoScanLocalCommits: boolean;
  lastCheckedAt?: string;
  lastHeadSha?: string;
}

export interface AutopilotConfig {
  enabled: boolean;
  pollIntervalSeconds: number;
  notifyOnNewPr: boolean;
  notifyOnBrokenBuild: boolean;
  notifyOnLocalCommit: boolean;
  preScanAstOnly: boolean;
  repos: AutopilotWatchedRepo[];
  updatedAt: string;
}

export interface AutopilotEvent {
  id: string;
  kind:
    | 'new-pr-prescanned'
    | 'local-commit-prescanned'
    | 'broken-build-alert'
    | 'selector-broken-alert'
    | 'info';
  repoPath: string;
  repoName: string;
  title: string;
  subtitle: string;
  runId?: string;
  prNumber?: number;
  healthScore?: number;
  brokenExternalCallers?: number;
  brokenSelectors?: number;
  criticalCount?: number;
  createdAt: string;
  read: boolean;
}

export interface AutopilotStatusResponse {
  running: boolean;
  config: AutopilotConfig;
  lastPollAt?: string;
  nextPollAt?: string;
  unreadCount: number;
  badgeCount: number;
  events: AutopilotEvent[];
  traySummary: string;
}

// Feature #5 — Team Review Memory (Learn from Merged GitHub PRs + Boundary Matrix)
export interface TeamMemoryPattern {
  id: string;
  title: string;
  category: FindingCategory;
  severity: FindingSeverity;
  occurrences: number;
  examplePrNumbers: number[];
  exampleComments: Array<{
    prNumber: number;
    author: string;
    path: string;
    body: string;
    url?: string;
  }>;
  suggestedRule: ReviewRule;
  approved: boolean;
}

export interface ArchitecturalBoundaryRule {
  id: string;
  fromCluster: string;
  forbiddenTarget: string;
  reason: string;
  severity: 'critical' | 'high' | 'medium';
  examplePrNumbers: number[];
  enabled: boolean;
}

export interface TeamMemoryProfile {
  id: string;
  repoPath: string;
  repoName: string;
  generatedAt: string;
  scannedPrCount: number;
  totalCommentsAnalyzed: number;
  topReviewers: Array<{ login: string; commentCount: number }>;
  patterns: TeamMemoryPattern[];
  boundaries: ArchitecturalBoundaryRule[];
  savedFilePath?: string;
  warning?: string;
}

export interface TeamMemoryLearnRequest {
  repoPath: string;
  maxPrs?: number;
  includeLocalHistoryFallback?: boolean;
}

export interface TeamMemoryMatchHint {
  findingId: string;
  patternId: string;
  patternTitle: string;
  historicalPrNumbers: number[];
  citation: string;
}

// Feature #6 — Full-Stack Monorepo Mode (Angular + React/Next.js + NestJS + FE<->BE Contract Drift)
export type DetectedTechStack =
  | 'angular'
  | 'react'
  | 'nextjs'
  | 'nestjs'
  | 'express'
  | 'typescript';

export interface FullStackEndpoint {
  id: string;
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'ALL';
  normalizedPath: string;
  rawPath: string;
  framework: 'nestjs' | 'express';
  controllerName: string;
  handlerName: string;
  filePath: string;
  line: number;
  requestDto?: string;
  responseDto?: string;
  requestFields: string[];
  responseFields: string[];
  hasAuthGuard: boolean;
}

export interface FullStackApiCall {
  id: string;
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'REQUEST';
  normalizedPath: string;
  rawPath: string;
  framework: 'angular' | 'react' | 'nextjs';
  callerName: string;
  filePath: string;
  line: number;
  expectedType?: string;
  expectedFields: string[];
}

export interface FullStackContractBridge {
  id: string;
  method: string;
  path: string;
  frontendCall: FullStackApiCall;
  backendEndpoint?: FullStackEndpoint;
  status: 'matched' | 'missing-backend' | 'dto-drift' | 'method-mismatch';
  driftDetails: string[];
  severity: 'info' | 'medium' | 'high' | 'critical';
}

export interface FullStackMonorepoReport {
  detectedStacks: DetectedTechStack[];
  isMonorepo: boolean;
  stackFileCounts: Partial<Record<DetectedTechStack, number>>;
  endpoints: FullStackEndpoint[];
  frontendCalls: FullStackApiCall[];
  bridges: FullStackContractBridge[];
  contractDriftCount: number;
  summary: string;
}

// Feature #7 — AI Slop Radar & 60s PR Walkthrough
export type AiSlopSignalKind =
  | 'high-churn-rewrite'
  | 'unused-abstraction'
  | 'silent-catch-swallow'
  | 'ai-verbose-comment'
  | 'deleted-test-assertion'
  | 'duplicate-boilerplate'
  | 'untyped-escape-hatch';

export interface AiSlopSignal {
  id: string;
  kind: AiSlopSignalKind;
  severity: 'high' | 'medium' | 'low';
  filePath: string;
  line?: number;
  unitId?: string;
  title: string;
  detail: string;
  scoreImpact: number;
}

export interface AiSlopUnitScore {
  unitId: string;
  unitName: string;
  slopScore: number; // 0..100
  riskLevel: 'clean' | 'watch' | 'high-slop';
  signalsCount: number;
  commitTouchCount: number;
  topReason: string;
}

export interface AiSlopRadarReport {
  generatedAt: string;
  overallSlopScore: number; // 0..100
  verdict: 'human-clean' | 'mixed-ai' | 'high-ai-slop';
  summary: string;
  signals: AiSlopSignal[];
  unitScores: AiSlopUnitScore[];
  stats: {
    silentCatches: number;
    verboseAiComments: number;
    deletedTests: number;
    singleUseAbstractions: number;
    highChurnFiles: number;
  };
}

export interface PrWalkthroughChapter {
  id: string;
  index: number;
  durationSeconds: number;
  kind: 'executive-impact' | 'architecture-flow' | 'critical-risks' | 'visual-e2e' | 'qa-checklist';
  title: string;
  subtitle: string;
  narration: string;
  metrics: Array<{ label: string; value: string; tone: 'neutral' | 'good' | 'warn' | 'danger' }>;
  highlights: Array<{
    title: string;
    detail: string;
    filePath?: string;
    line?: number;
    unitId?: string;
    badge?: string;
  }>;
  focusNodeIds?: string[];
}

export interface PrWalkthroughBundle {
  id: string;
  runId: string;
  generatedAt: string;
  prTitle: string;
  repoName: string;
  totalDurationSeconds: number;
  mergeRecommendation: 'ready' | 'review-carefully' | 'block';
  executiveSummary: string;
  chapters: PrWalkthroughChapter[];
  qaChecklist: Array<{
    id: string;
    label: string;
    priority: 'must' | 'should';
    routePath?: string;
    filePath?: string;
  }>;
  slackMarkdown: string;
  standaloneHtml: string;
}

// ============================================================================
// Remote Companion (iOS / iPadOS / Android PWA & Native Thin Client)
// ============================================================================

export type CompanionPermissionMode = 'triage-only' | 'full';

export type CompanionDevicePlatform = 'ios' | 'ipados' | 'android' | 'web' | 'unknown';

export interface CompanionNetworkAddress {
  label: string;
  ip: string;
  kind: 'tailscale' | 'lan' | 'loopback';
  url: string;
  deepLinkBase: string;
}

export interface CompanionPairedDevice {
  id: string;
  deviceName: string;
  platform: CompanionDevicePlatform;
  permissionMode: CompanionPermissionMode;
  pairedAt: string;
  lastSeenAt: string;
  remoteIp?: string;
}

export interface CompanionPairingOffer {
  nonce: string;
  code: string;
  expiresAt: string;
  permissionMode: CompanionPermissionMode;
  primaryUrl: string;
  primaryDeepLink: string;
  qrSvg: string;
  addresses: CompanionNetworkAddress[];
}

export interface CompanionStatusResponse {
  enabled: boolean;
  running: boolean;
  port: number;
  permissionMode: CompanionPermissionMode;
  hostName: string;
  addresses: CompanionNetworkAddress[];
  devices: CompanionPairedDevice[];
  activePairing: CompanionPairingOffer | null;
  pwaAssetsAvailable: boolean;
}

export interface CompanionPairRequest {
  nonce: string;
  code: string;
  deviceName?: string;
  platform?: CompanionDevicePlatform;
}

export interface CompanionPairResponse {
  ok: true;
  token: string;
  device: CompanionPairedDevice;
  hostName: string;
  engineVersion: string;
}

export interface CompanionVerifyResponse {
  ok: true;
  hostName: string;
  device: CompanionPairedDevice;
  engineVersion: string;
}

export type CompanionRealtimeEvent =
  | {
      type: 'snapshot';
      status: CompanionStatusResponse;
    }
  | {
      type: 'device_paired';
      device: CompanionPairedDevice;
      status: CompanionStatusResponse;
    }
  | {
      type: 'device_revoked';
      deviceId?: string;
      revokedCount: number;
      status: CompanionStatusResponse;
    }
  | {
      type: 'device_activity';
      device: CompanionPairedDevice;
      action:
        | 'finding_updated'
        | 'findings_batch_updated'
        | 'finding_created'
        | 'github_published';
      runId?: string;
      findingId?: string;
      decision?: FindingDecision;
      count?: number;
      status: CompanionStatusResponse;
    }
  | {
      type: 'status_changed';
      status: CompanionStatusResponse;
    };

export type CompanionMobileSyncEvent =
  | {
      type: 'connected';
      ts: number;
      hostName: string;
    }
  | {
      type: 'runs_changed';
      runId?: string;
      ts: number;
    }
  | {
      type: 'finding_updated';
      runId: string;
      findingId?: string;
      decision?: FindingDecision;
      ts: number;
    }
  | {
      type: 'autopilot_updated';
      unreadCount: number;
      ts: number;
    };

// ============================================================================
// Verification Engine v2 — Auth Profiles, PRD Intent Planner, Backend API
// Runner, Closed-Loop Verify-Heal, 1-Click MCP Installer, Export & CI/Benchmark
// ============================================================================

export interface VerificationAuthProfile {
  id: string;
  repoPath: string;
  name: string;
  role: string;
  baseUrl: string;
  cookieCount: number;
  originCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface CaptureAuthProfileRequest {
  repoPath: string;
  name: string;
  role?: string;
  loginUrl: string;
  timeoutSeconds?: number;
}

export interface DetectedDevServer {
  url: string;
  port: number;
  framework?: 'angular' | 'react' | 'vue' | 'vite' | 'next' | 'node' | 'generic';
  statusCode: number;
  title?: string;
  responsiveMs: number;
}

export interface StandardizedPrdFeature {
  id: string;
  title: string;
  userGoal: string;
  acceptanceCriteria: string[];
  edgeCases: string[];
  relatedRoutes: string[];
  relatedEndpoints: string[];
  priority: 'p0' | 'p1' | 'p2';
}

export interface StandardizedPrd {
  id: string;
  runId: string;
  generatedAt: string;
  source: 'user-prd' | 'inferred-code' | 'hybrid';
  providerUsed: 'deterministic' | 'claude-cli' | 'codex-cli';
  productSummary: string;
  features: StandardizedPrdFeature[];
  rawPrdMarkdown?: string;
}

export interface GenerateIntentTestPlanRequest {
  baseUrl?: string;
  prdMarkdown?: string;
  useAi?: boolean;
  provider?: 'claude-cli' | 'codex-cli';
  includeRegressionMemory?: boolean;
}

export type BackendApiTestKind =
  | 'happy-path'
  | 'missing-auth'
  | 'invalid-role'
  | 'bad-payload'
  | 'schema-contract';

export interface BackendApiTestCaseResult {
  id: string;
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  endpoint: string;
  url: string;
  kind: BackendApiTestKind;
  title: string;
  expectedStatus: number[];
  actualStatus: number | null;
  status: 'passed' | 'failed' | 'skipped';
  durationMs: number;
  responsePreview?: string;
  schemaViolations: string[];
  error?: string;
  probableFilePath?: string;
}

export interface BackendApiVerificationReport {
  id: string;
  runId: string;
  apiBaseUrl: string;
  startedAt: string;
  completedAt: string;
  durationMs: number;
  status: 'passed' | 'failed' | 'skipped';
  totals: {
    total: number;
    passed: number;
    failed: number;
    skipped: number;
  };
  results: BackendApiTestCaseResult[];
  agentFeedbackPrompt: string;
}

export interface VerificationHealIteration {
  iteration: number;
  startedAt: string;
  completedAt: string;
  failedBefore: number;
  failedAfter: number;
  tscPassed: boolean;
  fixedTestIds: string[];
  remainingTestIds: string[];
  changedFiles: string[];
  summary: string;
}

export interface VerificationHealLoopRequest {
  baseUrl?: string;
  authProfileId?: string;
  prdMarkdown?: string;
  includeBackendApi?: boolean;
  apiBaseUrl?: string;
  bearerToken?: string;
  provider?: 'claude-cli' | 'codex-cli' | 'auto';
  maxIterations?: number;
}

export interface VerificationHealLoopResult {
  id: string;
  runId: string;
  sessionId?: string;
  status: 'converged' | 'improved' | 'no-change' | 'failed';
  startedAt: string;
  completedAt: string;
  durationMs: number;
  baselinePassRate: number;
  finalPassRate: number;
  iterations: VerificationHealIteration[];
  filePatches: HealerFilePatch[];
  finalVerification?: PrRuntimeVerificationRun;
  summary: string;
  error?: string;
}

export type McpClientId = 'cursor' | 'claude-code' | 'codex' | 'windsurf' | 'vscode';

export interface McpInstallTargetStatus {
  client: McpClientId;
  label: string;
  configPath: string;
  detected: boolean;
  installed: boolean;
  error?: string;
}

export interface McpInstallResponse {
  ok: boolean;
  client: McpClientId;
  configPath: string;
  action: 'installed' | 'updated' | 'already-configured';
  backupPath?: string;
  message: string;
}

export interface ExportPlaywrightSpecRequest {
  outputPath?: string;
  overwrite?: boolean;
  includeApiTests?: boolean;
  onlyPassedOrHealed?: boolean;
}

export interface ExportPlaywrightSpecResponse {
  ok: boolean;
  relativePath: string;
  absolutePath: string;
  testCount: number;
  bytesWritten: number;
}

export interface RegressionMemoryEntry {
  id: string;
  repoPath: string;
  moduleKey: string;
  routePath: string;
  title: string;
  category: PrTestCaseCategory;
  caughtBugSummary: string;
  steps: PrTestCaseStep[];
  assertions: PrTestCaseAssertion[];
  timesCaught: number;
  lastCaughtAt: string;
  sourceRunId: string;
}

export interface VerificationBenchmarkCase {
  id: string;
  name: string;
  baselinePassRate: number;
  finalPassRate: number;
  healedCount: number;
  durationMs: number;
  passed: boolean;
}

export interface VerificationBenchmarkReport {
  generatedAt: string;
  repoPath: string;
  cases: VerificationBenchmarkCase[];
  avgBaselinePassRate: number;
  avgFinalPassRate: number;
  deltaPct: number;
  avgDurationMs: number;
}

// ----------------------------------------------------------------------------
// Remote Repo & Isolated PR Workspaces (Per-PR Folder + Local Run/Test + Cleanup)
// ----------------------------------------------------------------------------

export type WorkspaceCommandKind = 'install' | 'dev' | 'test' | 'build' | 'lint' | 'custom';

export interface WorkspaceCommandPreset {
  id: string;
  label: string;
  kind: WorkspaceCommandKind;
  /** Relative folder inside the isolated workspace (e.g., '.' or 'program-code/frontend') */
  cwdRelative: string;
  /** Shell command to execute when triggered by the user */
  command: string;
  /** Ecosystem badge (pnpm, npm, yarn, bun, maven, gradle, flutter, cargo, python, make) */
  ecosystem: string;
  description?: string;
}

export interface WorkspaceProcessInfo {
  id: string;
  workspaceId: string;
  presetId?: string;
  label: string;
  kind: WorkspaceCommandKind;
  cwdRelative: string;
  command: string;
  status: 'running' | 'exited' | 'stopped' | 'error';
  pid?: number;
  exitCode?: number | null;
  startedAt: string;
  completedAt?: string;
  /** Localhost / LAN preview URLs auto-detected from process stdout/stderr */
  detectedUrls: string[];
  /** Bounded tail of combined stdout/stderr lines */
  logs: string[];
  totalLogLines: number;
}

export interface IsolatedPrWorkspace {
  id: string;
  kind: 'remote-pr' | 'local-pr';
  repoName: string;
  remoteUrl?: string;
  githubSlug?: string;
  sourceRepoPath?: string;
  mirrorPath?: string;
  workspacePath: string;
  prNumber?: number;
  prTitle?: string;
  baseRef: string;
  headRef: string;
  headCommitSha?: string;
  createdAt: string;
  lastUsedAt: string;
  runIds: string[];
  existsOnDisk: boolean;
  sizeBytes?: number;
  commandPresets?: WorkspaceCommandPreset[];
  processes?: WorkspaceProcessInfo[];
}

export interface RemoteRepoInspectRequest {
  url: string;
}

export interface RemoteRepoInspectResponse {
  repoName: string;
  remoteUrl: string;
  githubSlug?: string;
  host: string;
  defaultBranch: string;
  requestedPrNumber?: number;
  prs: PrSummary[];
  branches: string[];
  mirrorCached: boolean;
  mirrorPath?: string;
  existingWorkspaces: IsolatedPrWorkspace[];
  warning?: string;
}

export interface PrepareIsolatedWorkspaceRequest {
  remoteUrl?: string;
  sourceRepoPath?: string;
  prNumber?: number;
  prTitle?: string;
  baseRef?: string;
  headRef?: string;
  forceRefresh?: boolean;
  /** Optional existing review run ID to bind this isolated workspace to (on-demand isolation from Cockpit). */
  linkRunId?: string;
}

export interface PrepareIsolatedWorkspaceResponse {
  workspace: IsolatedPrWorkspace;
  reused: boolean;
}

export interface WorkspaceMirrorSummary {
  id: string;
  repoName: string;
  remoteUrl: string;
  githubSlug?: string;
  mirrorPath: string;
  sizeBytes: number;
  activeWorkspaceCount: number;
  updatedAt: string;
}

export interface ListIsolatedWorkspacesResponse {
  rootDir: string;
  workspaces: IsolatedPrWorkspace[];
  mirrors: WorkspaceMirrorSummary[];
  totalWorkspaceBytes: number;
  totalMirrorBytes: number;
}

export interface RunWorkspaceCommandRequest {
  presetId?: string;
  label?: string;
  kind?: WorkspaceCommandKind;
  cwdRelative?: string;
  command: string;
}

export interface DeleteIsolatedWorkspaceResponse {
  ok: boolean;
  workspaceId: string;
  workspacePath: string;
  stoppedProcesses: number;
  freedBytes: number;
  deletedRunIds: string[];
}

export interface CleanupWorkspacesResponse {
  ok: boolean;
  deletedWorkspaceIds: string[];
  deletedMirrorIds: string[];
  stoppedProcesses: number;
  freedBytes: number;
}

export type DeleteLocalBranchErrorCode =
  | 'INVALID_BRANCH'
  | 'PROTECTED_BRANCH'
  | 'NOT_FOUND'
  | 'CHECKED_OUT'
  | 'DIRTY_WORKING_TREE'
  | 'WORKTREE_IN_USE'
  | 'BRANCH_NOT_MERGED'
  | 'GIT_ERROR';

export interface DeleteLocalBranchRequest {
  repoPath: string;
  branch: string;
  /** When true, runs `git branch -D` instead of safe `git branch -d`. */
  force?: boolean;
  /**
   * Optional target base branch to switch to first when `branch` is currently
   * checked out. Only succeeds if the working tree has zero uncommitted edits.
   */
  checkoutBase?: string;
}

export interface DeleteLocalBranchResponse {
  deleted: boolean;
  branch: string;
  forced: boolean;
  switchedToBranch?: string;
  unmerged?: boolean;
  code?: DeleteLocalBranchErrorCode;
  error?: string;
}

export type LocalBranchRemoteState =
  | 'synced-remote'
  | 'ahead-of-remote'
  | 'local-only-merged'
  | 'local-only-unmerged'
  | 'unknown';

export interface LocalBranchSafetyStatus {
  branch: string;
  defaultBranch: string;
  isCurrentBranch: boolean;
  hasRemoteOrigin: boolean;
  /** Whether a matching branch ref currently exists on remote (`origin` or upstream). */
  existsOnRemote: boolean;
  /** Remote ref label if matched (e.g. `origin/feature/ai-agent`). */
  remoteRef?: string;
  /** Whether existence was confirmed live against the remote server (`git ls-remote`) vs local tracking refs. */
  remoteCheckSource: 'live-remote' | 'local-tracking-ref' | 'no-remote';
  /** Number of local commits on `branch` not present on the remote branch (or vs `defaultBranch` if no remote branch). */
  unpushedCommits: number;
  /** True when `branch` tip is an ancestor of `defaultBranch` (`git merge-base --is-ancestor`). */
  mergedIntoDefault: boolean;
  /** Number of commits ahead of `defaultBranch`. */
  commitsAheadOfDefault: number;
  /** Summary classification for UI badges & warnings. */
  remoteState: LocalBranchRemoteState;
  /** True when deleting with `-D` risks losing commits that exist neither on remote nor in `defaultBranch`. */
  riskOfDataLoss: boolean;
  /** Human-readable Vietnamese summary explaining whether source code is backed up on remote. */
  summary: string;
}
