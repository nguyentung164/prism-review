import React, {
  Suspense,
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState
} from 'react';
import { CheckCircle2, Layers, Minimize2, Radio, RefreshCw, Sparkles } from 'lucide-react';
import { evaluateMergeReadiness, isReviewableUnit, requiresManualReview } from '@prism/shared';
import { AnimatePresence, motion } from 'motion/react';
import {
  EASE_OUT_EXPO,
  SPRING_POPOVER,
  useStickyMount
} from './components/motion/PrismMotion';
import type {
  AiBudgetStatusResponse,
  AiSlopRadarReport,
  AngularUnit,
  ApplyHealerPatchResponse,
  AppliedLocalPatchSummary,
  AutopilotConfig,
  BatchFindingUpdateItem,
  CompanionPairedDevice,
  CompanionStatusResponse,
  CreateManualFindingRequest,
  CrossExamReport,
  CrossExamRequest,
  DetectedEditor,
  EditorId,
  EnvironmentStatus,
  Finding,
  FindingDecision,
  FindingSeverity,
  InboxPrItem,
  LaunchTarget,
  PrHealerRequest,
  PrHealerSession,
  PrWalkthroughBundle,
  ReadingChapterId,
  ReviewCompletionMode,
  ReviewCompletionTarget,
  ReviewProvider,
  ReviewRun,
  ReviewRunSummary,
  ScanProgressEvent,
  SuppressionScope,
  TeamMemoryLearnRequest,
  TeamMemoryProfile,
  UnitAiReviewResponse,
  WorkingTreeMode
} from '@prism/shared';
import {
  ApiError,
  apiClient,
  ensureTauriEngineRunning,
  isFullReviewRun,
  isTauri,
  openExternalUrl,
  subscribeRunStream,
  takeTauriLaunchArgs,
  updateTauriTrayBadge,
  type AutopilotStatusWithError,
  type RepoInfoResponse,
  type RunUpdatePayload
} from './api/client';
import {
  classifyFindingTab,
  compareUnitsByRisk,
  fileBasename,
  formatCompactTokens,
  formatUsd,
  inferUnitChapter,
  isReviewCategoryFilter,
  isVerifiedAst100Finding,
  matchesFilterTab,
  matchesSelectedSeverities,
  normalizeCategorySelection,
  PROVIDER_META,
  READING_CHAPTER_ORDER,
  sortFindingsDeterministic,
  type ReviewCategoryFilter,
  type ReviewCategorySelection,
  type ReviewFilterTab
} from './utils/format';
import {
  AUTO_UPDATE_INITIAL_DELAY_MS,
  AUTO_UPDATE_INTERVAL_MS,
  CURRENT_APP_VERSION,
  checkForAppUpdate,
  copyDiagnosticsReport,
  getCurrentDesktopVersion,
  getSkippedUpdateVersion,
  isVersionSkipped,
  openGitHubReleases,
  setSkippedUpdateVersion,
  type AppUpdateBannerState
} from './utils/updater';
import {
  TitleBar,
  type RepoUpdateNotice,
  type ReviewToolbarAction,
  type WorkspacePage
} from './components/TitleBar';
import { WelcomeSetup } from './components/WelcomeSetup';
import { ScanProgressOverlay, type PendingScanMeta } from './components/ScanProgressOverlay';
import { ReviewSummaryBar } from './components/ReviewSummaryBar';
import {
  matchesSidebarStatuses,
  normalizeSidebarStatuses,
  UnitSidebar,
  WITH_FINDINGS_STATUS_PRESET,
  type SidebarGroupMode,
  type SidebarStatusKey
} from './components/UnitSidebar';
import { DiffWorkspace } from './components/DiffWorkspace';
import { InspectorDrawer, type InspectorTab } from './components/InspectorDrawer';
import { ToastHost, type ToastAction, type ToastItem } from './components/ToastHost';
import { UiGuideOverlay } from './components/UiGuideOverlay';
import { ActionConfirmModal, type ActionConfirmModalProps } from './components/ActionConfirmModal';
import type { CommandPaletteMode } from './components/CommandPalette';
import type { GuideHubDemoTarget, GuideHubTab } from './components/ShortcutsHelpModal';
import type { VerificationStudioTab } from './components/VerificationStudioModal';

// Code-split modals with zero-Suspense-throttle idle preloading:
// Keeps the initial Launchpad bundle lean while bypassing React 19's 300ms Suspense
// commit throttle on first modal open once idle preloading has resolved the module.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function createPrefetchableLazy<T extends React.ComponentType<any>>(
  loader: () => Promise<{ default: T }>
) {
  let Resolved: T | null = null;
  let inFlight: Promise<{ default: T }> | null = null;
  const preload = () => {
    if (!inFlight) {
      inFlight = loader().then((mod) => {
        Resolved = mod.default;
        return mod;
      });
    }
    return inFlight;
  };
  const LazyComp = React.lazy(preload);
  const Component: React.FC<React.ComponentProps<T>> = (props) => {
    if (Resolved) {
      return React.createElement(Resolved, props);
    }
    return React.createElement(LazyComp, props);
  };
  return { Component, preload };
}

const ruleStudioLazy = createPrefetchableLazy(() =>
  import('./components/RuleStudioModal').then((m) => ({ default: m.RuleStudioModal }))
);
const exportActionLazy = createPrefetchableLazy(() =>
  import('./components/ExportActionModal').then((m) => ({ default: m.ExportActionModal }))
);
const commandPaletteLazy = createPrefetchableLazy(() =>
  import('./components/CommandPalette').then((m) => ({ default: m.CommandPalette }))
);
const codePeekLazy = createPrefetchableLazy(() =>
  import('./components/CodePeekModal').then((m) => ({ default: m.CodePeekModal }))
);
const prBriefingLazy = createPrefetchableLazy(() =>
  import('./components/PrBriefingModal').then((m) => ({ default: m.PrBriefingModal }))
);
const shortcutsHelpLazy = createPrefetchableLazy(() =>
  import('./components/ShortcutsHelpModal').then((m) => ({ default: m.ShortcutsHelpModal }))
);
const interactiveTourLazy = createPrefetchableLazy(() =>
  import('./components/InteractiveTourOverlay').then((m) => ({
    default: m.InteractiveTourOverlay
  }))
);
const verificationStudioLazy = createPrefetchableLazy(() =>
  import('./components/VerificationStudioModal').then((m) => ({
    default: m.VerificationStudioModal
  }))
);
const aiBudgetLazy = createPrefetchableLazy(() =>
  import('./components/AiBudgetModal').then((m) => ({
    default: m.AiBudgetModal
  }))
);
const crossExamLazy = createPrefetchableLazy(() =>
  import('./components/CrossExamModal').then((m) => ({
    default: m.CrossExamModal
  }))
);
const prHealerLazy = createPrefetchableLazy(() =>
  import('./components/PrHealerModal').then((m) => ({
    default: m.PrHealerModal
  }))
);
const autopilotLazy = createPrefetchableLazy(() =>
  import('./components/AutopilotModal').then((m) => ({
    default: m.AutopilotModal
  }))
);
const teamMemoryLazy = createPrefetchableLazy(() =>
  import('./components/TeamMemoryModal').then((m) => ({
    default: m.TeamMemoryModal
  }))
);
const prWalkthroughLazy = createPrefetchableLazy(() =>
  import('./components/PrWalkthroughModal').then((m) => ({
    default: m.PrWalkthroughModal
  }))
);
const companionPairingLazy = createPrefetchableLazy(() =>
  import('./components/CompanionPairingModal').then((m) => ({
    default: m.CompanionPairingModal
  }))
);
const appUpdateModalLazy = createPrefetchableLazy(() =>
  import('./components/AppUpdateModal').then((m) => ({
    default: m.AppUpdateModal
  }))
);
const isolatedWorkspaceModalLazy = createPrefetchableLazy(() =>
  import('./components/IsolatedWorkspaceModal').then((m) => ({
    default: m.IsolatedWorkspaceModal
  }))
);

const RuleStudioModal = ruleStudioLazy.Component;
const ExportActionModal = exportActionLazy.Component;
const CommandPalette = commandPaletteLazy.Component;
const CodePeekModal = codePeekLazy.Component;
const PrBriefingModal = prBriefingLazy.Component;
const ShortcutsHelpModal = shortcutsHelpLazy.Component;
const InteractiveTourOverlay = interactiveTourLazy.Component;
const VerificationStudioModal = verificationStudioLazy.Component;
const AiBudgetModal = aiBudgetLazy.Component;
const CrossExamModal = crossExamLazy.Component;
const PrHealerModal = prHealerLazy.Component;
const AutopilotModal = autopilotLazy.Component;
const TeamMemoryModal = teamMemoryLazy.Component;
const PrWalkthroughModal = prWalkthroughLazy.Component;
const CompanionPairingModal = companionPairingLazy.Component;
const AppUpdateModal = appUpdateModalLazy.Component;
const IsolatedWorkspaceModal = isolatedWorkspaceModalLazy.Component;

const RECENT_REPOS_KEY = 'prism-recent-repos';
const ACTIVE_RUN_ID_KEY = 'prism-active-run-id';
const SIDEBAR_WIDTH_KEY = 'prism-sidebar-width';
const INSPECTOR_WIDTH_KEY = 'prism-inspector-width';
const EDITOR_PREF_KEY = 'prism.editor';
const PROVIDER_PREF_KEY = 'prism.provider';
const ONBOARDING_STATUS_KEY = 'prism-onboarding-v1';

function isReviewProvider(value: unknown): value is ReviewProvider {
  return (
    value === 'ast-only' ||
    value === 'claude-cli' ||
    value === 'codex-cli' ||
    value === 'both'
  );
}

function extractRepoBasename(pathValue: string): string {
  return pathValue.replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean).pop() || pathValue;
}

interface PersistedRunState {
  selectedUnitId: string | null;
  selectedFilePath: string | null;
  selectedCategories?: ReviewCategoryFilter[];
  activeTab?: ReviewFilterTab;
  reviewedUnitIds: string[];
  diffViewMode: 'unified' | 'split' | 'cards';
  focusMode: boolean;
  groupMode?: SidebarGroupMode;
}

function isSidebarGroupMode(value: unknown): value is SidebarGroupMode {
  return value === 'risk' || value === 'cluster' || value === 'chapters';
}

function isReviewFilterTab(value: unknown): value is ReviewFilterTab {
  return (
    value === 'all' ||
    value === 'duplicate' ||
    value === 'structure-drift' ||
    value === 'ast' ||
    value === 'ai-security'
  );
}

function normalizeFilePath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '');
}

function recomputeRunSummaryLocal(
  prevSummary: ReviewRunSummary,
  findings: Finding[],
  reviewableUnitsCount: number
): ReviewRunSummary {
  const countsByDecision: ReviewRunSummary['countsByDecision'] = {
    pending: 0,
    accepted: 0,
    dismissed: 0,
    'false-positive': 0
  };
  let weightedPenalty = 0;

  for (const f of findings) {
    if (f.shadow === true) continue;
    countsByDecision[f.decision] = (countsByDecision[f.decision] ?? 0) + 1;
    if (f.decision === 'dismissed' || f.decision === 'false-positive') continue;
    if (f.severity === 'critical') weightedPenalty += 9;
    else if (f.severity === 'high') weightedPenalty += 4.5;
    else if (f.severity === 'medium') weightedPenalty += 1.0;
    else if (f.severity === 'low') weightedPenalty += 0.25;
  }

  let healthScore = 100;
  if (weightedPenalty > 0) {
    const norm = Math.max(8, Math.max(1, reviewableUnitsCount) * 4.2);
    const raw = Math.round(100 / (1 + Math.pow(weightedPenalty / norm, 1.15)));
    healthScore = Math.max(5, Math.min(100, raw));
  }

  return {
    ...prevSummary,
    countsByDecision,
    healthScore
  };
}

function inferWorkingTreeMode(pr: ReviewRun['pr']): WorkingTreeMode | undefined {
  if (pr.source === 'github-pr' || pr.source === 'local-branch' || pr.number !== undefined) {
    return undefined;
  }
  if (pr.source === 'working-tree') {
    if (pr.id === 'working-tree-staged') return 'staged';
    if (pr.id === 'working-tree-unstaged') return 'unstaged';
    return 'all';
  }
  if (pr.baseRef === 'HEAD' || pr.headRef === 'WORKING_TREE') {
    if (pr.id === 'working-tree-staged') return 'staged';
    if (pr.id === 'working-tree-unstaged') return 'unstaged';
    return 'all';
  }
  return undefined;
}

function isLocalBranchReview(pr: ReviewRun['pr']): boolean {
  return pr.source === 'local-branch' || pr.source === 'local-commit-range';
}

function isBuiltInDemoRepo(repoPath?: string, repoName?: string): boolean {
  if (repoName === 'demo-angular-repo') return true;
  const normalized = (repoPath ?? '').replace(/\\/g, '/').replace(/\/+$/, '');
  return normalized.endsWith('/demo-angular-repo');
}

function normalizeBranchRefName(ref?: string): string {
  return (ref ?? '')
    .trim()
    .replace(/^refs\/heads\//, '')
    .replace(/^origin\//, '');
}

interface WatchHeadSnapshot {
  repoPath: string;
  headSha?: string;
  currentBranch?: string;
  workingTreeFiles: number;
  timestamp: string;
}

function computeStaleNoticeFromSnapshot(
  run: ReviewRun | null,
  snap: WatchHeadSnapshot | null
): RepoUpdateNotice | null {
  if (!run || !snap || run.repoPath !== snap.repoPath) return null;
  if (!run.headCommitSha || !snap.headSha || snap.headSha === 'UNBORN') return null;
  if (snap.headSha === run.headCommitSha) return null;

  if (inferWorkingTreeMode(run.pr)) {
    return {
      kind: 'committed',
      headSha: snap.headSha,
      branch: snap.currentBranch,
      workingTreeFiles: snap.workingTreeFiles,
      detectedAt: snap.timestamp
    };
  }

  const runHeadBranch = normalizeBranchRefName(run.pr.headRef);
  const localBranch = normalizeBranchRefName(snap.currentBranch);

  if (isLocalBranchReview(run.pr)) {
    if (
      runHeadBranch === 'HEAD' ||
      run.pr.source === 'local-commit-range' ||
      (Boolean(localBranch) && Boolean(runHeadBranch) && localBranch === runHeadBranch)
    ) {
      return {
        kind: 'new-commit',
        headSha: snap.headSha,
        branch: snap.currentBranch,
        workingTreeFiles: snap.workingTreeFiles,
        detectedAt: snap.timestamp
      };
    }
    return null;
  }

  if (
    run.pr.source === 'github-pr' &&
    Boolean(localBranch) &&
    Boolean(runHeadBranch) &&
    localBranch === runHeadBranch
  ) {
    return {
      kind: 'pr-local-commit',
      headSha: snap.headSha,
      branch: snap.currentBranch,
      workingTreeFiles: snap.workingTreeFiles,
      detectedAt: snap.timestamp
    };
  }

  return null;
}

function loadSavedRepos(): string[] {
  try {
    const raw = localStorage.getItem(RECENT_REPOS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function saveRecentRepo(repoPath: string, current: string[]): string[] {
  const next = [repoPath, ...current.filter((p) => p !== repoPath)].slice(0, 6);
  try {
    localStorage.setItem(RECENT_REPOS_KEY, JSON.stringify(next));
  } catch {
    // ignore storage errors
  }
  return next;
}

function loadNumberSetting(key: string, fallback: number, min: number, max: number): number {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    const n = Number(raw);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, Math.round(n)));
  } catch {
    return fallback;
  }
}

function loadRunState(runId: string): Partial<PersistedRunState> | null {
  try {
    const raw = localStorage.getItem(`prism-run-state:${runId}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const obj = parsed as Record<string, unknown>;
    const clean: Partial<PersistedRunState> = {};
    if (typeof obj.selectedUnitId === 'string' || obj.selectedUnitId === null) {
      clean.selectedUnitId = obj.selectedUnitId;
    }
    if (typeof obj.selectedFilePath === 'string' || obj.selectedFilePath === null) {
      clean.selectedFilePath = obj.selectedFilePath;
    }
    if (Array.isArray(obj.selectedCategories)) {
      clean.selectedCategories = normalizeCategorySelection(
        obj.selectedCategories.filter(isReviewCategoryFilter)
      );
    } else if (isReviewFilterTab(obj.activeTab)) {
      clean.selectedCategories = obj.activeTab === 'all' ? [] : [obj.activeTab];
    }
    if (Array.isArray(obj.reviewedUnitIds)) {
      clean.reviewedUnitIds = obj.reviewedUnitIds.filter((x): x is string => typeof x === 'string');
    }
    if (
      obj.diffViewMode === 'unified' ||
      obj.diffViewMode === 'split' ||
      obj.diffViewMode === 'cards'
    ) {
      clean.diffViewMode = obj.diffViewMode;
    }
    if (typeof obj.focusMode === 'boolean') {
      clean.focusMode = obj.focusMode;
    }
    if (isSidebarGroupMode(obj.groupMode)) {
      clean.groupMode = obj.groupMode;
    }
    return clean;
  } catch {
    return null;
  }
}

const MAX_PERSISTED_RUN_STATES = 40;

function saveRunState(runId: string, state: PersistedRunState): void {
  try {
    const key = `prism-run-state:${runId}`;
    localStorage.setItem(key, JSON.stringify({ ...state, _savedAt: Date.now() }));
    // Lightweight LRU pruning to prevent unbounded growth across Live Watch runs
    const runKeys: Array<{ key: string; savedAt: number }> = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith('prism-run-state:')) {
        let savedAt = 0;
        try {
          const item = JSON.parse(localStorage.getItem(k) || '{}') as { _savedAt?: number };
          if (typeof item._savedAt === 'number') savedAt = item._savedAt;
        } catch {
          // ignore
        }
        runKeys.push({ key: k, savedAt });
      }
    }
    if (runKeys.length > MAX_PERSISTED_RUN_STATES) {
      runKeys.sort((a, b) => a.savedAt - b.savedAt);
      for (const old of runKeys.slice(0, runKeys.length - MAX_PERSISTED_RUN_STATES)) {
        if (old.key !== key) localStorage.removeItem(old.key);
      }
    }
  } catch {
    // ignore
  }
}

function getDefaultSidebarStatusFilters(
  run: ReviewRun | null | undefined,
  preferredUnitId?: string | null
): SidebarStatusKey[] {
  if (!run) return WITH_FINDINGS_STATUS_PRESET;
  const activeFindings = run.findings.filter((f) => !f.shadow);
  if (activeFindings.length === 0) return [];
  if (preferredUnitId && !activeFindings.some((f) => f.unitId === preferredUnitId)) {
    return [];
  }
  return WITH_FINDINGS_STATUS_PRESET;
}

function matchesSeverityFilter(
  finding: Finding,
  selectedSeverities: FindingSeverity[]
): boolean {
  return matchesSelectedSeverities(finding, selectedSeverities);
}

function pickSmartFileForUnit(
  unit: AngularUnit | undefined | null,
  findings: Finding[],
  tab: ReviewCategorySelection,
  selectedSeverities: FindingSeverity[] = [],
  changedFilesSet?: Set<string> | null
): string | null {
  if (!unit || unit.files.length === 0) return null;
  const candidateFiles =
    changedFilesSet && changedFilesSet.size > 0
      ? (() => {
          const filtered = unit.files.filter((f) => changedFilesSet.has(f.path));
          return filtered.length > 0 ? filtered : unit.files;
        })()
      : unit.files;
  const matching = findings.filter(
    (f) =>
      f.unitId === unit.id &&
      matchesFilterTab(f, tab) &&
      matchesSeverityFilter(f, selectedSeverities)
  );
  for (const file of candidateFiles) {
    if (matching.some((f) => f.filePath === file.path && f.decision === 'pending')) {
      return file.path;
    }
  }
  for (const file of candidateFiles) {
    if (matching.some((f) => f.filePath === file.path)) {
      return file.path;
    }
  }
  const firstNonNoise = candidateFiles.find((f) => !f.isNoise);
  return firstNonNoise?.path ?? candidateFiles[0]?.path ?? null;
}

type CockpitViewportTier = 'wide' | 'compact' | 'narrow';

function getCockpitViewportTier(width: number): CockpitViewportTier {
  if (width >= 1260) return 'wide';
  if (width >= 920) return 'compact';
  return 'narrow';
}

export const App: React.FC = () => {
  // Theme state
  const [theme, setTheme] = useState<'dark' | 'light'>(() => {
    try {
      return localStorage.getItem('prism-theme') === 'light' ? 'light' : 'dark';
    } catch {
      return 'dark';
    }
  });

  // Environment & Engine state
  const [envStatus, setEnvStatus] = useState<EnvironmentStatus | null>(null);
  const [engineConnected, setEngineConnected] = useState(false);
  const [engineOffline, setEngineOffline] = useState(false);
  const [provider, setProvider] = useState<ReviewProvider>(() => {
    try {
      const saved = localStorage.getItem(PROVIDER_PREF_KEY);
      if (isReviewProvider(saved)) return saved;
    } catch {
      // ignore storage errors
    }
    return 'ast-only';
  });
  const providerRef = useRef<ReviewProvider>(provider);
  providerRef.current = provider;

  // Repo explorer state
  const [repoPath, setRepoPath] = useState<string>('');
  const [recentRepos, setRecentRepos] = useState<string[]>(() => loadSavedRepos());
  const [repoInfo, setRepoInfo] = useState<RepoInfoResponse | null>(null);
  const [loadingRepo, setLoadingRepo] = useState(false);
  const [repoError, setRepoError] = useState<string | null>(null);
  const [scanningDna, setScanningDna] = useState(false);

  // Runs & live scan state
  const [recentRuns, setRecentRuns] = useState<ReviewRun[]>([]);
  const [activeRun, setActiveRun] = useState<ReviewRun | null>(null);
  const [launchpadInbox, setLaunchpadInbox] = useState(false);
  const [scanProgress, setScanProgress] = useState<ScanProgressEvent | null>(null);
  const [pendingScanMeta, setPendingScanMeta] = useState<PendingScanMeta | null>(null);
  const [startingRun, setStartingRun] = useState(false);
  const [openingRunId, setOpeningRunId] = useState<string | null>(null);
  const [rescanning, setRescanning] = useState(false);
  const [viewPartialPaused, setViewPartialPaused] = useState(false);
  const [dismissedRunningOverlay, setDismissedRunningOverlay] = useState(false);
  const [aiReviewingTarget, setAiReviewingTarget] = useState<{
    runId: string;
    unitId: string;
  } | null>(null);

  // Isolated PR Workspace Sandbox & Local Runner state
  const [workspaceSandboxId, setWorkspaceSandboxId] = useState<string | null>(null);
  const lastWorkspaceSandboxIdRef = useRef<string | null>(null);
  if (workspaceSandboxId) {
    lastWorkspaceSandboxIdRef.current = workspaceSandboxId;
  }
  const [isolatingActiveRun, setIsolatingActiveRun] = useState(false);
  const [activeWorkspaceLiveUrl, setActiveWorkspaceLiveUrl] = useState<string | null>(null);
  const [verificationInitialLiveUrl, setVerificationInitialLiveUrl] = useState<string | null>(null);
  const [pendingTaskConfirm, setPendingTaskConfirm] = useState<
    'rescan' | 'isolate-workspace' | 'enable-live-watch' | 'resume-ai' | null
  >(null);

  const streamUnsubRef = useRef<(() => void) | null>(null);
  const restoredRunRef = useRef(false);
  const checkingLaunchTargetRef = useRef(false);
  const lastHandledLaunchRef = useRef<{ signature: string; at: number } | null>(null);
  const prevEngineConnectedRef = useRef(false);
  const bootingRef = useRef(false);
  const repoLoadSeqRef = useRef(0);
  const repoInfoPathRef = useRef<string | null>(null);
  const runSessionSeqRef = useRef(0);
  const startOpSeqRef = useRef(0);
  const rescanOpSeqRef = useRef(0);
  const inFlightRunFetchRef = useRef<string | null>(null);
  const pendingRunRefetchRef = useRef<string | null>(null);
  const dismissedRunningOverlayRef = useRef(false);
  const activeRunIdRef = useRef<string | null>(null);
  const findingMutationSeqRef = useRef<Map<string, number>>(new Map());
  const findingMutationQueueRef = useRef<Map<string, Promise<void>>>(new Map());
  const runMutationEpochRef = useRef(0);
  const lastFpMetaRef = useRef<
    Map<string, { scope?: SuppressionScope; reason?: string }>
  >(new Map());
  const resizeCleanupRef = useRef<(() => void) | null>(null);
  const pendingGuideModalRef = useRef<GuideHubDemoTarget | null>(null);

  // Keep refs synced for async SSE callbacks
  dismissedRunningOverlayRef.current = dismissedRunningOverlay;
  activeRunIdRef.current = activeRun?.id ?? null;

  // Cockpit UI state
  const [selectedCategories, setSelectedCategories] = useState<ReviewCategoryFilter[]>([]);
  const [selectedUnitId, setSelectedUnitId] = useState<string | null>(null);
  const [selectedFilePath, setSelectedFilePath] = useState<string | null>(null);
  const [focusedFindingId, setFocusedFindingId] = useState<string | null>(null);
  const [groupMode, setGroupMode] = useState<SidebarGroupMode>('risk');
  const [sidebarSearch, setSidebarSearch] = useState('');
  const deferredSidebarSearch = useDeferredValue(sidebarSearch);
  const [selectedStatuses, setSelectedStatuses] = useState<SidebarStatusKey[]>(
    WITH_FINDINGS_STATUS_PRESET
  );
  const [selectedSeverities, setSelectedSeverities] = useState<FindingSeverity[]>([]);
  const [hideReviewed, setHideReviewed] = useState(false);
  const [onlyChangedSincePrevRun, setOnlyChangedSincePrevRun] = useState(false);
  const [reviewedUnitIds, setReviewedUnitIds] = useState<Set<string>>(() => new Set());
  const [showReviewQueue, setShowReviewQueue] = useState(false);
  const bulkViewedUndoRef = useRef<Set<string> | null>(null);
  const [diffViewMode, setDiffViewMode] = useState<'unified' | 'split' | 'cards'>('unified');
  const [focusMode, setFocusMode] = useState(true);
  const [cardsCollapsed, setCardsCollapsed] = useState(false);
  const [highlightLineRequest, setHighlightLineRequest] = useState<{
    filePath: string;
    line: number;
    side?: 'LEFT' | 'RIGHT';
    seq: number;
  } | null>(null);

  // Collapsible & Drag-Resizable Panes
  const [showSidebar, setShowSidebar] = useState(true);
  const [showInspector, setShowInspector] = useState(true);
  const [cockpitTier, setCockpitTier] = useState<CockpitViewportTier>(() =>
    getCockpitViewportTier(typeof window !== 'undefined' ? window.innerWidth : 1440)
  );
  const [overlayPane, setOverlayPane] = useState<'none' | 'sidebar' | 'inspector'>('none');
  const [zenMode, setZenMode] = useState(false);
  const preZenPanesRef = useRef<{ sidebar: boolean; inspector: boolean }>({
    sidebar: true,
    inspector: true
  });
  const zenModeRef = useRef(false);
  zenModeRef.current = zenMode;
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>('drift');
  const [sidebarWidth, setSidebarWidth] = useState<number>(() =>
    loadNumberSetting(SIDEBAR_WIDTH_KEY, 296, 220, 460)
  );
  const [inspectorWidth, setInspectorWidth] = useState<number>(() =>
    loadNumberSetting(INSPECTOR_WIDTH_KEY, 348, 280, 520)
  );
  const [draggingPane, setDraggingPane] = useState<'left' | 'right' | null>(null);
  const [batchBusy, setBatchBusy] = useState(false);

  // Modals & Toasts
  const [ruleStudioOpen, setRuleStudioOpen] = useState(false);
  const [ruleStudioDraft, setRuleStudioDraft] = useState<{
    prompt?: string;
    sample?: string;
  }>({});
  const [exportModal, setExportModal] = useState<{
    open: boolean;
    tab: 'github' | 'prompt';
  }>({ open: false, tab: 'github' });
  const [completionTarget, setCompletionTarget] = useState<{
    runId: string;
    target: ReviewCompletionTarget;
  } | null>(null);
  const completionTargetRequest = useRef<symbol | null>(null);
  const [completionDialog, setCompletionDialog] = useState<string | null>(null);
  const [completionError, setCompletionError] = useState<string | null>(null);
  const [completingRunId, setCompletingRunId] = useState<string | null>(null);
  const completionInFlight = useRef(false);
  const [openingNextPr, setOpeningNextPr] = useState(false);
  const [codePeek, setCodePeek] = useState<{
    open: boolean;
    filePath: string | null;
    line: number;
    title?: string;
    subtitle?: string;
  }>({ open: false, filePath: null, line: 1 });
  const [commandState, setCommandState] = useState<{
    open: boolean;
    mode: CommandPaletteMode;
  }>({ open: false, mode: 'all' });
  const [workspacePage, setWorkspacePage] = useState<WorkspacePage>('review');
  const briefingOpen = workspacePage === 'briefing';
  const verificationOpen = workspacePage === 'verification';
  const [briefingInitialTab, setBriefingInitialTab] = useState<'overview' | 'graph'>('overview');
  const [verificationInitialTab, setVerificationInitialTab] =
    useState<VerificationStudioTab>('e2e');
  const [verificationTabRequestSeq, setVerificationTabRequestSeq] = useState(0);
  const [verificationMounted, setVerificationMounted] = useState(false);
  const [brokenSelectorCount, setBrokenSelectorCount] = useState(0);
  const [selfHealingSyncSeq, setSelfHealingSyncSeq] = useState(0);
  const prevVerificationOpenRef = useRef(false);
  const lastSelfHealingRunIdRef = useRef<string | null>(null);
  const [shortcutsHelpOpen, setShortcutsHelpOpen] = useState(false);
  const [guideHubTab, setGuideHubTab] = useState<GuideHubTab>('quickstart');
  const [guideHubQuery, setGuideHubQuery] = useState('');
  const [uiXRayActive, setUiXRayActive] = useState(false);
  const [detailedHintsEnabled, setDetailedHintsEnabled] = useState<boolean>(() => {
    try {
      return localStorage.getItem('prism-detailed-hints') !== '0';
    } catch {
      return true;
    }
  });
  const [aiBudgetOpen, setAiBudgetOpen] = useState(false);
  const [aiBudgetInitialTab, setAiBudgetInitialTab] = useState<'overview' | 'accounts'>('overview');
  const [aiBudgetStatus, setAiBudgetStatus] = useState<AiBudgetStatusResponse | null>(null);

  // Next-Gen WOW Suite Modals (Features #1, #2, #4, #5, #7)
  const [crossExamOpen, setCrossExamOpen] = useState(false);
  const [crossExamReport, setCrossExamReport] = useState<CrossExamReport | null>(null);
  const [crossExamRunning, setCrossExamRunning] = useState(false);
  const [crossExamError, setCrossExamError] = useState<string | null>(null);

  const [prHealerOpen, setPrHealerOpen] = useState(false);
  const [prHealerSession, setPrHealerSession] = useState<PrHealerSession | null>(null);
  const [prHealerRunning, setPrHealerRunning] = useState(false);
  const [prHealerApplying, setPrHealerApplying] = useState(false);
  const [prHealerError, setPrHealerError] = useState<string | null>(null);
  const [prHealerAppliedBackup, setPrHealerAppliedBackup] =
    useState<ApplyHealerPatchResponse | null>(null);

  const [autopilotOpen, setAutopilotOpen] = useState(false);
  const [autopilotStatus, setAutopilotStatus] = useState<AutopilotStatusWithError | null>(null);
  const [autopilotLoading, setAutopilotLoading] = useState(false);
  const [autopilotPolling, setAutopilotPolling] = useState(false);

  const [teamMemoryOpen, setTeamMemoryOpen] = useState(false);
  const [teamMemoryProfile, setTeamMemoryProfile] = useState<TeamMemoryProfile | null>(null);
  const teamMemoryLoadSeqRef = useRef(0);
  const [teamMemoryLearning, setTeamMemoryLearning] = useState(false);
  const [teamMemorySaving, setTeamMemorySaving] = useState(false);
  const [teamMemoryError, setTeamMemoryError] = useState<string | null>(null);

  const [walkthroughOpen, setWalkthroughOpen] = useState(false);
  const [walkthroughBundle, setWalkthroughBundle] = useState<PrWalkthroughBundle | null>(null);
  const [walkthroughSlopRadar, setWalkthroughSlopRadar] = useState<AiSlopRadarReport | null>(null);
  const [walkthroughLoading, setWalkthroughLoading] = useState(false);
  const [walkthroughError, setWalkthroughError] = useState<string | null>(null);
  const [tourOpen, setTourOpen] = useState(false);
  const [tourStepIndex, setTourStepIndex] = useState(0);
  const [onboardingDismissed, setOnboardingDismissed] = useState<boolean>(() => {
    try {
      return Boolean(localStorage.getItem(ONBOARDING_STATUS_KEY));
    } catch {
      return false;
    }
  });
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const [appVersion, setAppVersion] = useState<string>(CURRENT_APP_VERSION);
  const [updateState, setUpdateState] = useState<AppUpdateBannerState>({
    phase: 'idle',
    update: null,
    progress: null,
    errorMessage: null
  });
  const [updateModalOpen, setUpdateModalOpen] = useState(false);
  const updateStateRef = useRef<AppUpdateBannerState>(updateState);
  updateStateRef.current = updateState;
  const updateModalOpenRef = useRef(false);
  updateModalOpenRef.current = updateModalOpen;
  const stickyRuleStudioMounted = useStickyMount(ruleStudioOpen);
  const stickyExportMounted = useStickyMount(exportModal.open);
  const stickyCommandMounted = useStickyMount(commandState.open);
  const stickyWorkspaceSandboxMounted = useStickyMount(Boolean(workspaceSandboxId));
  const stickyUpdateModalMounted = useStickyMount(updateModalOpen && Boolean(updateState.update));
  const updateCheckInFlightRef = useRef(false);
  const checkingUpdate = updateState.phase === 'checking';
  const [companionPairingOpen, setCompanionPairingOpen] = useState(false);
  const [companionStatus, setCompanionStatus] = useState<CompanionStatusResponse | null>(null);
  const [recentlyPairedDevice, setRecentlyPairedDevice] = useState<CompanionPairedDevice | null>(
    null
  );
  const companionPairingOpenRef = useRef(false);
  companionPairingOpenRef.current = companionPairingOpen;

  // WOW #1: Apply Local Fix & Safe Undo state
  const [appliedPatches, setAppliedPatches] = useState<Record<string, AppliedLocalPatchSummary>>({});
  const [applyingFindingId, setApplyingFindingId] = useState<string | null>(null);
  const [undoingPatchId, setUndoingPatchId] = useState<string | null>(null);
  const prevActiveRepoPathRef = useRef<string | null>(null);

  // WOW #3A: Detected Editors & Preferred Editor persistence
  const [editors, setEditors] = useState<DetectedEditor[]>([]);
  const [selectedEditor, setSelectedEditor] = useState<EditorId>('default');
  const loadedEditorsRef = useRef(false);

  // WOW #3B: Live Watch (Working Tree + Local Git Commit) auto-refresh & stale detection state
  const [liveWatchActive, setLiveWatchActive] = useState(false);
  const [liveWatchRefreshing, setLiveWatchRefreshing] = useState(false);
  const [liveWatchResolvedDelta, setLiveWatchResolvedDelta] = useState(0);
  const [repoUpdateNotice, setRepoUpdateNotice] = useState<RepoUpdateNotice | null>(null);
  const liveWatchBaselineFindingsRef = useRef<number | null>(null);
  const liveWatchActiveRef = useRef(false);
  const liveWatchRefreshingRef = useRef(false);
  const rescanningRef = useRef(false);
  const liveWatchScanUnsubRef = useRef<(() => void) | null>(null);
  const liveWatchDebounceRef = useRef<number | null>(null);
  const lastSilentRepoRefreshAtRef = useRef(0);
  const lastFullRepoRefreshAtRef = useRef(0);
  const lastWatchSnapshotRef = useRef<WatchHeadSnapshot | null>(null);
  const selectedUnitIdRef = useRef<string | null>(null);
  const selectedFilePathRef = useRef<string | null>(null);
  const focusedFindingIdRef = useRef<string | null>(null);
  const activeFileFindingsRef = useRef<Finding[]>([]);
  const activeRunRef = useRef<ReviewRun | null>(null);
  const selectedCategoriesRef = useRef<ReviewCategoryFilter[]>(selectedCategories);
  const selectedSeveritiesRef = useRef<FindingSeverity[]>(selectedSeverities);
  const tourOpenRef = useRef(tourOpen);
  const tourStepIndexRef = useRef(tourStepIndex);

  liveWatchActiveRef.current = liveWatchActive;
  liveWatchRefreshingRef.current = liveWatchRefreshing;
  rescanningRef.current = rescanning;
  selectedUnitIdRef.current = selectedUnitId;
  selectedFilePathRef.current = selectedFilePath;
  focusedFindingIdRef.current = focusedFindingId;
  activeRunRef.current = activeRun;
  selectedCategoriesRef.current = selectedCategories;
  selectedSeveritiesRef.current = selectedSeverities;
  tourOpenRef.current = tourOpen;
  tourStepIndexRef.current = tourStepIndex;

  const syncRepoPath = useCallback((nextPath: string) => {
    const trimmed = nextPath.trim();
    if (!trimmed) return;
    setRepoPath(trimmed);
    if (repoInfoPathRef.current !== null && repoInfoPathRef.current !== trimmed) {
      repoInfoPathRef.current = null;
      setRepoInfo(null);
      setRepoError(null);
    }
  }, []);

  const handleOpenAiBudget = useCallback(() => {
    setAiBudgetInitialTab('overview');
    setAiBudgetOpen(true);
  }, []);

  const handleOpenAiModels = useCallback(() => {
    setAiBudgetInitialTab('accounts');
    setAiBudgetOpen(true);
  }, []);

  const editorLabel = useMemo(
    () => editors.find((e) => e.id === selectedEditor)?.label ?? 'Editor',
    [editors, selectedEditor]
  );

  const handleSelectEditor = useCallback((editor: EditorId) => {
    setSelectedEditor(editor);
    try {
      localStorage.setItem(EDITOR_PREF_KEY, editor);
    } catch {
      // ignore
    }
  }, []);

  const handleChangeProvider = useCallback((p: ReviewProvider) => {
    setProvider(p);
    try {
      localStorage.setItem(PROVIDER_PREF_KEY, p);
    } catch {
      // ignore storage errors
    }
  }, []);

  // Apply theme class to html element (disable transitions for 1 frame on user switch to prevent gray flash)
  const themeMountedRef = useRef(false);
  useEffect(() => {
    const html = document.documentElement;
    const isSwitch = themeMountedRef.current;
    themeMountedRef.current = true;
    let rafId: number | null = null;
    if (isSwitch) {
      html.classList.add('theme-switching');
    }
    html.classList.toggle('dark', theme === 'dark');
    html.classList.toggle('light', theme === 'light');
    html.dataset.theme = theme;
    if (isSwitch) {
      // Force synchronous style recalc before restoring transitions on the next animation frame
      void html.offsetHeight;
      rafId = window.requestAnimationFrame(() => {
        html.classList.remove('theme-switching');
      });
    }
    try {
      localStorage.setItem('prism-theme', theme);
    } catch {
      // ignore
    }
    return () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      html.classList.remove('theme-switching');
    };
  }, [theme]);

  const toastTimersRef = useRef<Map<string, number>>(new Map());

  const notify = useCallback(
    (
      kind: 'success' | 'error' | 'info',
      title: string,
      description?: string,
      options?: { action?: ToastAction; durationMs?: number; replaceKey?: string }
    ) => {
      const id = options?.replaceKey
        ? `key:${options.replaceKey}`
        : `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      const prevTimer = toastTimersRef.current.get(id);
      if (prevTimer !== undefined) {
        window.clearTimeout(prevTimer);
      }
      const duration = options?.durationMs ?? (options?.action ? 6000 : 4200);
      setToasts((prev) => [
        ...prev.filter((t) => t.id !== id).slice(-2),
        { id, kind, title, description, action: options?.action }
      ]);
      const timerId = window.setTimeout(() => {
        toastTimersRef.current.delete(id);
        setToasts((prev) => prev.filter((t) => t.id !== id));
      }, duration);
      toastTimersRef.current.set(id, timerId);
    },
    []
  );

  const dismissToast = useCallback((id: string) => {
    const timer = toastTimersRef.current.get(id);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      toastTimersRef.current.delete(id);
    }
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  // Subscribe to real-time Remote Companion Bridge events (pairing notifications + live mobile triage sync)
  useEffect(() => {
    let active = true;

    void apiClient
      .getCompanionStatus()
      .then((initial) => {
        if (active) setCompanionStatus(initial);
      })
      .catch(() => {});

    const formatDecisionVerb = (decision?: FindingDecision) => {
      if (decision === 'accepted') return 'đã chấp nhận 1 lỗi';
      if (decision === 'dismissed') return 'đã bỏ qua 1 lỗi';
      if (decision === 'false-positive') return 'đã đánh dấu dương tính giả 1 lỗi';
      if (decision === 'pending') return 'đã đặt lại trạng thái 1 lỗi';
      return 'đã cập nhật 1 lỗi';
    };

    const unsub = apiClient.subscribeCompanionEvents((ev) => {
      if (!active) return;
      setCompanionStatus(ev.status);

      if (ev.type === 'device_paired') {
        setRecentlyPairedDevice(ev.device);
        const modeLabel =
          ev.device.permissionMode === 'triage-only' ? 'Chỉ Triage' : 'Toàn quyền';
        const ipPart = ev.device.remoteIp ? ` · ${ev.device.remoteIp}` : '';
        notify(
          'success',
          `Đã ghép đôi ${ev.device.deviceName}!`,
          `${ev.device.platform.toUpperCase()}${ipPart} · Chế độ ${modeLabel}`,
          {
            durationMs: 6500,
            action: !companionPairingOpenRef.current
              ? {
                  label: 'Quản lý',
                  onClick: () => setCompanionPairingOpen(true)
                }
              : undefined
          }
        );
      } else if (ev.type === 'device_activity') {
        const desc =
          ev.action === 'finding_updated'
            ? `${ev.device.deviceName} ${formatDecisionVerb(ev.decision)}`
            : ev.action === 'findings_batch_updated'
              ? `${ev.device.deviceName} đã cập nhật ${ev.count ?? 1} lỗi`
              : ev.action === 'finding_created'
                ? `${ev.device.deviceName} vừa thêm một nhận xét mới`
                : `${ev.device.deviceName} vừa xuất Draft Review lên GitHub`;
        notify('info', 'Đồng bộ từ Mobile Companion', desc, { durationMs: 3600 });

        if (ev.runId && activeRunRef.current?.id === ev.runId) {
          void apiClient
            .getRun(ev.runId)
            .then((freshRun) => {
              if (!active || activeRunRef.current?.id !== ev.runId) return;
              apiClient.invalidateRunCaches(ev.runId!);
              setWalkthroughBundle(null);
              setActiveRun(freshRun);
            })
            .catch(() => {});
        }
      }
    });

    return () => {
      active = false;
      unsub();
    };
  }, [notify]);

  useEffect(() => {
    let active = true;
    void getCurrentDesktopVersion().then((version) => {
      if (active && version) setAppVersion(version);
    });
    return () => {
      active = false;
      void updateStateRef.current.update?.dispose?.();
    };
  }, []);

  const runUpdateCheck = useCallback(
    async ({ silent }: { silent: boolean }) => {
      if (updateCheckInFlightRef.current) return;
      const current = updateStateRef.current;

      if (
        current.update &&
        (current.phase === 'downloading' ||
          current.phase === 'ready-to-restart' ||
          current.phase === 'installing')
      ) {
        if (!silent) {
          setUpdateModalOpen(true);
        }
        return;
      }

      updateCheckInFlightRef.current = true;
      if (!silent) {
        setUpdateState((prev) => ({ ...prev, phase: 'checking', errorMessage: null }));
      }

      try {
        const result = await checkForAppUpdate();
        if (result.currentVersion) {
          setAppVersion(result.currentVersion);
        }

        if (result.status === 'available' && result.update) {
          const nextUpdate = result.update;
          const skipped = getSkippedUpdateVersion();

          if (silent && isVersionSkipped(nextUpdate.version, skipped)) {
            void nextUpdate.dispose?.();
            return;
          }

          if (!silent && isVersionSkipped(nextUpdate.version, skipped)) {
            setSkippedUpdateVersion(null);
          }

          const prevUpdate = updateStateRef.current.update;
          if (prevUpdate && prevUpdate !== nextUpdate) {
            void prevUpdate.dispose?.();
          }

          void appUpdateModalLazy.preload().catch(() => {});
          setUpdateState({
            phase: 'available',
            update: nextUpdate,
            progress: null,
            errorMessage: null
          });

          if (!silent) {
            setUpdateModalOpen(true);
          }
          return;
        }

        if (result.status === 'up-to-date') {
          const prevUpdate = updateStateRef.current.update;
          if (prevUpdate) {
            void prevUpdate.dispose?.();
          }
          setUpdateState({
            phase: 'idle',
            update: null,
            progress: null,
            errorMessage: null
          });
          if (!silent) {
            notify('success', 'Đã là phiên bản mới nhất', result.message);
          }
          return;
        }

        if (!silent) {
          setUpdateState((prev) => ({
            ...prev,
            phase: prev.update ? 'available' : 'idle',
            errorMessage: null
          }));
          if (result.status === 'unconfigured' || result.status === 'web-mode') {
            notify('info', 'Kiểm tra cập nhật', result.message, {
              durationMs: 7000,
              action: {
                label: 'Mở Releases',
                onClick: () => {
                  void openGitHubReleases();
                }
              }
            });
          } else {
            notify(
              'error',
              'Kiểm tra cập nhật thất bại',
              result.message,
              result.openReleaseUrl
                ? {
                    durationMs: 9000,
                    action: {
                      label: 'Mở Releases',
                      onClick: () => {
                        void openExternalUrl(result.openReleaseUrl!);
                      }
                    }
                  }
                : undefined
            );
          }
        }
      } finally {
        updateCheckInFlightRef.current = false;
      }
    },
    [notify]
  );

  // Auto-Update v2: silent check 5s after startup + periodic re-check every 6 hours (Desktop Tauri only)
  useEffect(() => {
    if (!isTauri()) return;
    const initialTimer = window.setTimeout(() => {
      void runUpdateCheck({ silent: true });
    }, AUTO_UPDATE_INITIAL_DELAY_MS);
    const intervalTimer = window.setInterval(() => {
      void runUpdateCheck({ silent: true });
    }, AUTO_UPDATE_INTERVAL_MS);
    return () => {
      window.clearTimeout(initialTimer);
      window.clearInterval(intervalTimer);
    };
  }, [runUpdateCheck]);

  const handleCheckUpdate = useCallback(async () => {
    await runUpdateCheck({ silent: false });
  }, [runUpdateCheck]);

  const handleOpenUpdateModal = useCallback(() => {
    if (updateStateRef.current.update) {
      void appUpdateModalLazy.preload().catch(() => {});
      setUpdateModalOpen(true);
    } else {
      void runUpdateCheck({ silent: false });
    }
  }, [runUpdateCheck]);

  const handleInstallAndRelaunchUpdate = useCallback(async () => {
    const activeUpdate = updateStateRef.current.update;
    if (!activeUpdate) return;
    if (!activeUpdate.installAndRelaunch) {
      void openExternalUrl(activeUpdate.openReleaseUrl);
      return;
    }

    setUpdateState((prev) => ({
      ...prev,
      phase: 'installing',
      errorMessage: null
    }));

    try {
      await activeUpdate.installAndRelaunch();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setUpdateState((prev) => ({
        ...prev,
        phase: 'error',
        errorMessage: `Không thể cài đặt bản cập nhật: ${msg}`
      }));
      notify('error', 'Cài đặt cập nhật thất bại', msg);
    }
  }, [notify]);

  const handleStartUpdateDownload = useCallback(async () => {
    const activeUpdate = updateStateRef.current.update;
    if (!activeUpdate) return;
    if (
      updateStateRef.current.phase === 'downloading' ||
      updateStateRef.current.phase === 'installing'
    ) {
      return;
    }
    if (!activeUpdate.canAutoInstall || !activeUpdate.download) {
      void openExternalUrl(activeUpdate.openReleaseUrl);
      return;
    }

    setUpdateState({
      phase: 'downloading',
      update: activeUpdate,
      progress: { downloadedBytes: 0, totalBytes: null, percent: 0 },
      errorMessage: null
    });

    try {
      await activeUpdate.download((progress) => {
        setUpdateState((prev) =>
          prev.update === activeUpdate ? { ...prev, phase: 'downloading', progress } : prev
        );
      });

      setUpdateState((prev) => {
        if (prev.update !== activeUpdate) return prev;
        const total = prev.progress?.totalBytes ?? prev.progress?.downloadedBytes ?? null;
        return {
          ...prev,
          phase: 'ready-to-restart',
          progress: {
            downloadedBytes: total ?? prev.progress?.downloadedBytes ?? 0,
            totalBytes: total,
            percent: 100
          },
          errorMessage: null
        };
      });

      if (!updateModalOpenRef.current) {
        const cleanVer = activeUpdate.version.replace(/^v/i, '');
        notify(
          'success',
          `PrismReview v${cleanVer} đã tải xong`,
          'Bản cập nhật đã được xác thực chữ ký và sẵn sàng cài đặt.',
          {
            durationMs: 10000,
            action: {
              label: 'Khởi động lại ngay',
              onClick: () => {
                setUpdateModalOpen(true);
                void handleInstallAndRelaunchUpdate();
              }
            }
          }
        );
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setUpdateState((prev) =>
        prev.update === activeUpdate
          ? {
              ...prev,
              phase: 'error',
              errorMessage: `Tải gói cập nhật bị gián đoạn: ${msg}`
            }
          : prev
      );
      if (!updateModalOpenRef.current) {
        notify('error', 'Tải bản cập nhật thất bại', msg, {
          durationMs: 8000,
          action: {
            label: 'Xem chi tiết',
            onClick: () => setUpdateModalOpen(true)
          }
        });
      }
    }
  }, [handleInstallAndRelaunchUpdate, notify]);

  const handleSkipUpdateVersion = useCallback(() => {
    const activeUpdate = updateStateRef.current.update;
    if (activeUpdate) {
      const cleanVer = activeUpdate.version.replace(/^v/i, '');
      setSkippedUpdateVersion(cleanVer);
      void activeUpdate.dispose?.();
      notify(
        'info',
        `Đã bỏ qua bản v${cleanVer}`,
        'PrismReview sẽ tự thông báo lại khi có phiên bản mới hơn.'
      );
    }
    setUpdateModalOpen(false);
    setUpdateState({
      phase: 'idle',
      update: null,
      progress: null,
      errorMessage: null
    });
  }, [notify]);

  const handleCopyDiagnostics = useCallback(async () => {
    const res = await copyDiagnosticsReport(envStatus);
    if (res.ok) {
      notify(
        'success',
        'Đã sao chép báo cáo chẩn đoán',
        res.logPath
          ? `Đã copy Markdown + 120 dòng cuối từ ${res.logPath} (đã ẩn token/API key).`
          : 'Đã copy thông tin hệ thống vào clipboard (đã ẩn token/API key).'
      );
    } else {
      notify(
        'error',
        'Không thể sao chép báo cáo lỗi',
        res.logPath ? `Bạn có thể mở trực tiếp file log tại ${res.logPath}.` : 'Clipboard không khả dụng.'
      );
    }
  }, [envStatus, notify]);

  const refreshRuns = useCallback(async () => {
    try {
      const list = await apiClient.listRuns();
      setRecentRuns(list);
    } catch {
      // ignore if engine offline
    }
  }, []);

  const refreshAiBudgetStatus = useCallback(async () => {
    try {
      const status = await apiClient.getAiBudgetStatus();
      setAiBudgetStatus(status);
    } catch {
      // ignore if engine offline
    }
  }, []);

  const refreshAutopilotStatus = useCallback(async () => {
    setAutopilotLoading(true);
    try {
      const status = await apiClient.getAutopilotStatus();
      setAutopilotStatus(status);
    } catch {
      // ignore if engine offline
    } finally {
      setAutopilotLoading(false);
    }
  }, []);

  // Initialize or restore cockpit state for a loaded run
  const initializeRunCockpit = useCallback((run: ReviewRun) => {
    const saved = loadRunState(run.id);
    const restoredCategories: ReviewCategoryFilter[] = saved?.selectedCategories ?? [];
    setSelectedCategories(restoredCategories);
    setReviewedUnitIds(new Set(saved?.reviewedUnitIds ?? run.reviewCompletion?.reviewProgress?.reviewedUnitIds ?? []));
    setDiffViewMode(saved?.diffViewMode ?? 'unified');
    setFocusMode(saved?.focusMode ?? true);
    if (isSidebarGroupMode(saved?.groupMode)) {
      setGroupMode(saved.groupMode);
    }
    setCardsCollapsed(false);
    setSidebarSearch('');
    const restoredUnitId =
      saved?.selectedUnitId && run.units.some((u) => u.id === saved.selectedUnitId)
        ? saved.selectedUnitId
        : null;
    setSelectedStatuses(getDefaultSidebarStatusFilters(run, restoredUnitId));
    setSelectedSeverities([]);
    setHideReviewed(false);
    setOnlyChangedSincePrevRun(false);
    setWorkspacePage('review');

    if (saved?.selectedUnitId && run.units.some((u) => u.id === saved.selectedUnitId)) {
      const unit = run.units.find((u) => u.id === saved.selectedUnitId)!;
      setSelectedUnitId(unit.id);
      const validFile =
        saved.selectedFilePath && unit.files.some((f) => f.path === saved.selectedFilePath)
          ? saved.selectedFilePath
          : pickSmartFileForUnit(unit, run.findings, restoredCategories);
      setSelectedFilePath(validFile);
      setFocusedFindingId(null);
      return;
    }

    // Sort consistently with visibleOrderedUnits: units with findings first, then risk tier
    const findingCountByUnit = new Map<string, number>();
    for (const f of run.findings) {
      if (f.shadow) continue;
      if (!matchesFilterTab(f, restoredCategories)) continue;
      findingCountByUnit.set(f.unitId, (findingCountByUnit.get(f.unitId) ?? 0) + 1);
    }
    const sorted = run.units
      .filter((u) => u.riskTier !== 'noise' && !u.files.every((f) => f.isNoise))
      .sort((a, b) => compareUnitsByRisk(a, b, findingCountByUnit));
    const first = sorted[0] ?? run.units[0] ?? null;
    setSelectedUnitId(first?.id ?? null);
    setSelectedFilePath(pickSmartFileForUnit(first, run.findings, restoredCategories));
    setFocusedFindingId(null);
  }, []);

  // Apply a full ReviewRun snapshot smoothly (preserving live-review selection if already reviewing!)
  const applyRunSnapshot = useCallback(
    (updatedRun: ReviewRun, fromStream: boolean) => {
      const wasLiveReviewingSameRun =
        dismissedRunningOverlayRef.current && activeRunIdRef.current === updatedRun.id;

      apiClient.invalidateRunCaches(updatedRun.id);
      setActiveRun(updatedRun);
      try {
        if (updatedRun.status !== 'failed' && updatedRun.status !== 'cancelled') {
          localStorage.setItem(ACTIVE_RUN_ID_KEY, updatedRun.id);
        } else {
          localStorage.removeItem(ACTIVE_RUN_ID_KEY);
        }
      } catch {
        // ignore
      }
      if (
        updatedRun.repoPath &&
        !updatedRun.isolatedWorkspace &&
        !isBuiltInDemoRepo(updatedRun.repoPath, updatedRun.repoName)
      ) {
        syncRepoPath(updatedRun.repoPath);
      } else if (updatedRun.isolatedWorkspace?.sourceRepoPath) {
        syncRepoPath(updatedRun.isolatedWorkspace.sourceRepoPath);
      }

      if (updatedRun.status === 'completed') {
        setScanProgress(null);
        setPendingScanMeta(null);
        setDismissedRunningOverlay(false);
        if (!wasLiveReviewingSameRun) {
          initializeRunCockpit(updatedRun);
        }
        void refreshRuns();
        void refreshAiBudgetStatus();

        const pendingModal = pendingGuideModalRef.current;
        if (pendingModal) {
          pendingGuideModalRef.current = null;
          if (pendingModal === 'archify') {
            setBriefingInitialTab('graph');
            setWorkspacePage('briefing');
          } else if (pendingModal === 'verification-e2e') {
            setVerificationMounted(true);
            setVerificationInitialTab('e2e');
            setWorkspacePage('verification');
          } else if (pendingModal === 'verification-heal') {
            setVerificationMounted(true);
            setVerificationInitialTab('self-healing');
            setWorkspacePage('verification');
          } else if (pendingModal === 'verification-visual') {
            setVerificationMounted(true);
            setVerificationInitialTab('visual-diff');
            setWorkspacePage('verification');
          } else if (pendingModal === 'export') {
            setExportModal({ open: true, tab: 'github' });
          }
        }

        if (fromStream) {
          if (updatedRun.aiUsage?.budgetNotice) {
            notify(
              'info',
              'Hoàn tất phân tích PR (Đã dừng AI theo Hạn mức)',
              updatedRun.aiUsage.budgetNotice
            );
          } else {
            const visibleFindingCount = updatedRun.findings.filter((f) => !f.shadow).length;
            notify(
              'success',
              wasLiveReviewingSameRun
                ? 'AI chạy nền đã hoàn tất!'
                : 'Hoàn tất phân tích PR!',
              `Tổng cộng ${visibleFindingCount} vấn đề trên ${updatedRun.summary.logicalUnits} nhóm.`
            );
          }
        }
      } else if (updatedRun.status === 'paused-rate-limit') {
        setPendingScanMeta(null);
        setDismissedRunningOverlay(false);
        void refreshRuns();
        void refreshAiBudgetStatus();
        if (fromStream) {
          notify(
            'info',
            'Tạm dừng tại Checkpoint (Rate Limit)',
            'Kết quả các batch đã xong đều đã được lưu an toàn.'
          );
        }
      } else if (updatedRun.status === 'cancelled') {
        setScanProgress(null);
        setPendingScanMeta(null);
        setDismissedRunningOverlay(false);
        pendingGuideModalRef.current = null;
        if (tourOpenRef.current) {
          setTourOpen(false);
        }
        void refreshRuns();
        if (fromStream) {
          setActiveRun(null);
          notify('info', 'Đã hủy phiên review', 'Tiến trình phân tích đã được dừng sạch.');
        }
      } else if (updatedRun.status === 'failed') {
        setPendingScanMeta(null);
        setDismissedRunningOverlay(false);
        pendingGuideModalRef.current = null;
        if (tourOpenRef.current) {
          setTourOpen(false);
        }
        if (fromStream) {
          notify('error', 'Phiên review thất bại', updatedRun.error);
        }
      }
    },
    [initializeRunCockpit, notify, refreshAiBudgetStatus, refreshRuns, syncRepoPath]
  );

  // Deduplicated full-run fetcher for lightweight SSE `run-updated` notifications
  const fetchFullRunDeduplicated = useCallback(
    async (targetRunId: string, sessionSeq: number) => {
      if (inFlightRunFetchRef.current === targetRunId) {
        pendingRunRefetchRef.current = targetRunId;
        return;
      }
      inFlightRunFetchRef.current = targetRunId;
      try {
        const full = await apiClient.getRun(targetRunId);
        if (sessionSeq !== runSessionSeqRef.current) return;
        applyRunSnapshot(full, true);
      } catch {
        // ignore transient errors
      } finally {
        inFlightRunFetchRef.current = null;
        if (
          pendingRunRefetchRef.current === targetRunId &&
          sessionSeq === runSessionSeqRef.current
        ) {
          pendingRunRefetchRef.current = null;
          void fetchFullRunDeduplicated(targetRunId, sessionSeq);
        }
      }
    },
    [applyRunSnapshot]
  );

  const pendingRunStateSaveRef = useRef<{
    runId: string;
    state: PersistedRunState;
    timer: number;
  } | null>(null);

  const flushPendingRunState = useCallback(() => {
    const pending = pendingRunStateSaveRef.current;
    if (!pending) return;
    window.clearTimeout(pending.timer);
    pendingRunStateSaveRef.current = null;
    saveRunState(pending.runId, pending.state);
  }, []);

  const attachToRun = useCallback(
    async (runId: string, silentIfMissing = false) => {
      flushPendingRunState();
      const sessionSeq = ++runSessionSeqRef.current;
      streamUnsubRef.current?.();
      streamUnsubRef.current = null;
      setViewPartialPaused(false);
      setDismissedRunningOverlay(false);
      if (!silentIfMissing) {
        setOpeningRunId(runId);
      }

      const fetchRunWithRecovery = async (): Promise<ReviewRun> => {
        try {
          return await apiClient.getRun(runId);
        } catch (err) {
          if (err instanceof ApiError && err.isNetworkError && isTauri()) {
            const recovered = await ensureTauriEngineRunning();
            if (recovered) {
              const pingDelays = [180, 280, 420, 600, 900, 1200];
              for (let i = 0; i < pingDelays.length; i++) {
                if (sessionSeq !== runSessionSeqRef.current) throw err;
                await new Promise((r) => window.setTimeout(r, pingDelays[i]));
                try {
                  await apiClient.ping();
                  setEngineOffline(false);
                  setEngineConnected(true);
                  return await apiClient.getRun(runId);
                } catch {
                  // keep waiting for freshly spawned engine
                }
              }
            }
          }
          throw err;
        }
      };

      try {
        const initial = await fetchRunWithRecovery();
        if (sessionSeq !== runSessionSeqRef.current) return;
        if (
          silentIfMissing &&
          (initial.status === 'failed' || initial.status === 'cancelled')
        ) {
          try {
            localStorage.removeItem(ACTIVE_RUN_ID_KEY);
          } catch {
            // ignore
          }
          return;
        }
        if (initial.status === 'cancelled' && initial.units.length === 0) {
          setActiveRun(null);
          setScanProgress(null);
          try {
            localStorage.removeItem(ACTIVE_RUN_ID_KEY);
          } catch {
            // ignore
          }
          notify(
            'info',
            'Phiên review này đã bị hủy trước khi có kết quả',
            'Bạn có thể chạy quét lại từ Launchpad hoặc xóa phiên này khỏi lịch sử.'
          );
          return;
        }
        apiClient.invalidateRunCaches(initial.id);
        setActiveRun(initial);
        try {
          if (initial.status !== 'failed' && initial.status !== 'cancelled') {
            localStorage.setItem(ACTIVE_RUN_ID_KEY, initial.id);
          } else {
            localStorage.removeItem(ACTIVE_RUN_ID_KEY);
          }
        } catch {
          // ignore
        }
        if (
          initial.repoPath &&
          !initial.isolatedWorkspace &&
          !isBuiltInDemoRepo(initial.repoPath, initial.repoName)
        ) {
          syncRepoPath(initial.repoPath);
        } else if (initial.isolatedWorkspace?.sourceRepoPath) {
          syncRepoPath(initial.isolatedWorkspace.sourceRepoPath);
        }
        if (initial.status !== 'running') {
          setScanProgress(null);
          setPendingScanMeta(null);
          initializeRunCockpit(initial);
          if (initial.status === 'cancelled') {
            notify(
              'info',
              'Đang xem phiên review đã bị hủy',
              'Chỉ hiển thị các kết quả đã kịp lưu trước thời điểm dừng.'
            );
          }
          return;
        }
      } catch (err) {
        if (sessionSeq !== runSessionSeqRef.current) return;
        if (silentIfMissing) {
          try {
            localStorage.removeItem(ACTIVE_RUN_ID_KEY);
          } catch {
            // ignore
          }
          return;
        }
        if (err instanceof ApiError && err.isNetworkError) {
          setEngineConnected(false);
          setEngineOffline(true);
          notify(
            'error',
            'Không thể kết nối tới PrismReview Engine',
            'Engine cục bộ đã dừng hoặc chưa phản hồi. Hãy bấm “Thử kết nối lại” rồi mở lại phiên này.'
          );
          return;
        }
        if (err instanceof ApiError && err.status === 404) {
          notify(
            'info',
            'Không tìm thấy phiên review này',
            'Phiên có thể đã bị xóa khỏi cơ sở dữ liệu — đang làm mới danh sách.'
          );
          void refreshRuns();
          return;
        }
        notify(
          'error',
          'Không thể mở phiên review',
          err instanceof Error ? err.message : String(err)
        );
        return;
      } finally {
        if (sessionSeq === runSessionSeqRef.current) {
          setOpeningRunId(null);
        }
      }

      if (sessionSeq !== runSessionSeqRef.current) return;
      streamUnsubRef.current = subscribeRunStream(runId, {
        onProgress: (ev) => {
          if (sessionSeq !== runSessionSeqRef.current) return;
          setScanProgress(ev);
        },
        onRunUpdated: (payload: RunUpdatePayload) => {
          if (sessionSeq !== runSessionSeqRef.current) return;
          if (isFullReviewRun(payload)) {
            applyRunSnapshot(payload, true);
          } else {
            // Lightweight `{ runId, status, summary, partial? }` -> fetch gzipped full run cleanly
            void fetchFullRunDeduplicated(payload.runId || runId, sessionSeq);
          }
        }
      });
    },
    [
      applyRunSnapshot,
      fetchFullRunDeduplicated,
      flushPendingRunState,
      initializeRunCockpit,
      notify,
      refreshRuns,
      syncRepoPath
    ]
  );

  // Fast Cold Start: ping `/api/ping` with exponential backoff (150ms -> 300ms -> 600ms -> 1500ms),
  // then load `/api/health` in the background!
  const loadHealthBackground = useCallback(async () => {
    try {
      const status = await apiClient.getHealth();
      setEnvStatus(status);
      // Keep user's explicit/default 'ast-only' choice intact (K1-D01-04):
      // NEVER auto-override 'ast-only' to paid Claude/Codex on boot.
      // Only fall back to 'ast-only' if a previously persisted AI CLI is unavailable.
      const current = providerRef.current;
      const currentUnavailable =
        (current === 'claude-cli' && !status.claude.installed) ||
        (current === 'codex-cli' && !status.codex.installed) ||
        (current === 'both' && (!status.claude.installed || !status.codex.installed));
      if (currentUnavailable) {
        setProvider('ast-only');
        try {
          localStorage.setItem(PROVIDER_PREF_KEY, 'ast-only');
        } catch {
          // ignore storage errors
        }
      }
    } catch {
      // ignore background health errors if ping succeeded
    }
  }, []);

  const bootEngine = useCallback(async () => {
    if (bootingRef.current) return;
    bootingRef.current = true;
    try {
      const delays = [150, 300, 600, 1500];
      let connected = false;
      let triedTauriRecovery = false;
      for (let attempt = 0; attempt <= delays.length; attempt++) {
        try {
          await apiClient.ping();
          connected = true;
          break;
        } catch {
          if (!triedTauriRecovery && isTauri()) {
            triedTauriRecovery = true;
            await ensureTauriEngineRunning();
          }
          if (attempt < delays.length) {
            await new Promise((r) => window.setTimeout(r, delays[attempt]));
          }
        }
      }

      if (!connected) {
        setEngineConnected(false);
        setEngineOffline(true);
        return;
      }

      setEngineOffline(false);
      setEngineConnected(true);
      // Fire runs + health + AI budget + Autopilot status in parallel immediately after sub-1ms ping!
      void loadHealthBackground();
      void refreshRuns();
      void refreshAiBudgetStatus();
      void refreshAutopilotStatus();
    } finally {
      bootingRef.current = false;
    }
  }, [loadHealthBackground, refreshAiBudgetStatus, refreshAutopilotStatus, refreshRuns]);

  useEffect(() => {
    void bootEngine();
  }, [bootEngine]);

  // Auto-retry ping while offline
  useEffect(() => {
    if (!engineOffline) return;
    const timer = window.setInterval(() => {
      void bootEngine();
    }, 2500);
    return () => window.clearInterval(timer);
  }, [engineOffline, bootEngine]);

  // Load available editors once when engine connects
  useEffect(() => {
    if (!engineConnected || loadedEditorsRef.current) return;
    loadedEditorsRef.current = true;
    void apiClient
      .getEditors()
      .then((res) => {
        setEditors(res.editors);
        let saved: EditorId | null = null;
        try {
          const raw = localStorage.getItem(EDITOR_PREF_KEY);
          if (raw) saved = raw as EditorId;
        } catch {
          // ignore
        }
        const savedInstalled =
          saved !== null && res.editors.some((e) => e.id === saved && e.installed);
        setSelectedEditor(savedInstalled ? saved! : res.defaultEditor);
      })
      .catch(() => {
        loadedEditorsRef.current = false;
      });
  }, [engineConnected]);

  // Hydrate applied local patches from Engine on load/reload & clear when switching repositories
  useEffect(() => {
    const nextRepo = activeRun?.repoPath ?? null;
    if (prevActiveRepoPathRef.current && nextRepo !== prevActiveRepoPathRef.current) {
      setAppliedPatches({});
    }
    prevActiveRepoPathRef.current = nextRepo;

    const runId = activeRun?.id;
    if (!engineConnected || !runId) {
      if (!runId) setAppliedPatches({});
      return;
    }
    let cancelled = false;
    void apiClient
      .listLocalPatches(runId)
      .then((res) => {
        if (cancelled || activeRunIdRef.current !== runId) return;
        const hydrated: Record<string, AppliedLocalPatchSummary> = {};
        for (const patch of res.patches ?? []) {
          if (patch.findingId && patch.canUndo !== false) {
            hydrated[patch.findingId] = patch;
          }
        }
        setAppliedPatches(hydrated);
      })
      .catch(() => {
        // Ignore if run is still initializing or engine restarted
      });
    return () => {
      cancelled = true;
    };
  }, [activeRun?.id, activeRun?.repoPath, engineConnected]);

  // Sync macOS Menu Bar tray badge whenever Autopilot status changes
  useEffect(() => {
    if (!autopilotStatus) return;
    void updateTauriTrayBadge(autopilotStatus.traySummary, autopilotStatus.badgeCount);
  }, [autopilotStatus]);

  // Listen for macOS Menu Bar tray event "prism://open-autopilot" safely in Tauri (no-op in browser)
  useEffect(() => {
    if (!isTauri()) return;
    let unlisten: (() => void) | null = null;
    let disposed = false;

    void (async () => {
      try {
        const { listen } = await import('@tauri-apps/api/event');
        const stop = await listen('prism://open-autopilot', () => {
          setAutopilotOpen(true);
          void refreshAutopilotStatus();
        });
        if (disposed) {
          stop();
        } else {
          unlisten = stop;
        }
      } catch {
        // Safely ignore if Tauri event API is unavailable
      }
    })();

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [refreshAutopilotStatus]);

  // Reset run-scoped Next-Gen WOW Suite state & per-run sidebar search/filter states when switching runs
  const prevScopedRunIdRef = useRef<string | null>(null);
  useEffect(() => {
    const nextRunId = activeRun?.id ?? null;
    if (prevScopedRunIdRef.current !== nextRunId) {
      prevScopedRunIdRef.current = nextRunId;
      setSidebarSearch('');
      setShowReviewQueue(false);
      bulkViewedUndoRef.current = null;
      const savedUnitId = activeRun ? loadRunState(activeRun.id)?.selectedUnitId ?? null : null;
      const validSavedUnitId =
        savedUnitId && activeRun?.units.some((u) => u.id === savedUnitId) ? savedUnitId : null;
      setSelectedStatuses(getDefaultSidebarStatusFilters(activeRun, validSavedUnitId));
      setSelectedSeverities([]);
      setHideReviewed(false);
      setOnlyChangedSincePrevRun(false);
      setHighlightLineRequest(null);
      setRepoUpdateNotice(null);
    }
    setCrossExamReport(activeRun?.crossExamReport ?? null);
    setCrossExamError(null);
    setPrHealerSession(null);
    setPrHealerError(null);
    setPrHealerAppliedBackup(null);
    setWalkthroughBundle(null);
    setWalkthroughSlopRadar(activeRun?.slopRadar ?? null);
    setWalkthroughError(null);
  }, [activeRun?.id]);

  // Cleanup SSE, Live Watch streams, and active pane resize listeners on unmount
  useEffect(() => {
    return () => {
      resizeCleanupRef.current?.();
      resizeCleanupRef.current = null;
      streamUnsubRef.current?.();
      streamUnsubRef.current = null;
      liveWatchScanUnsubRef.current?.();
      liveWatchScanUnsubRef.current = null;
      if (liveWatchDebounceRef.current !== null) {
        window.clearTimeout(liveWatchDebounceRef.current);
        liveWatchDebounceRef.current = null;
      }
    };
  }, []);

  // Debounced (300ms) localStorage persistence keyed on activeRunId — NEVER triggered by finding updates!
  const activeRunId = activeRun?.id ?? null;
  const activeRunStatus = activeRun?.status ?? null;
  const activeRunReadyForSelfHealing = Boolean(
    activeRun &&
      (activeRun.status === 'completed' ||
        activeRun.status === 'paused-rate-limit' ||
        activeRun.units.length > 0)
  );

  // Re-sync proactive self-healing badge when Verification Studio closes (e.g., after patching selectors)
  useEffect(() => {
    if (prevVerificationOpenRef.current && !verificationOpen) {
      setSelfHealingSyncSeq((s) => s + 1);
    }
    prevVerificationOpenRef.current = verificationOpen;
  }, [verificationOpen]);

  // Proactive background self-healing detection for broken E2E selectors
  useEffect(() => {
    if (!activeRunId) {
      lastSelfHealingRunIdRef.current = null;
      setBrokenSelectorCount(0);
      return;
    }
    if (lastSelfHealingRunIdRef.current !== activeRunId) {
      lastSelfHealingRunIdRef.current = activeRunId;
      setBrokenSelectorCount(0);
    }
    if (!activeRunReadyForSelfHealing) return;

    let cancelled = false;
    void apiClient
      .analyzeSelfHealing(activeRunId, { force: selfHealingSyncSeq > 0 })
      .then((res) => {
        if (cancelled) return;
        const nextCount =
          typeof res.brokenSelectorsFound === 'number'
            ? res.brokenSelectorsFound
            : res.proposals.length;
        setBrokenSelectorCount(Math.max(0, nextCount));
      })
      .catch(() => {
        // Silent background check — never show error toast
      });

    return () => {
      cancelled = true;
    };
  }, [activeRunId, activeRunStatus, activeRunReadyForSelfHealing, selfHealingSyncSeq]);

  // Idle prefetch lazy modal chunks & lightweight API payloads once a PR Cockpit is active
  // so pressing G (Archify), T (Verification Studio), ⌘K, or Rule Studio paints on frame 1 (< 60ms)
  useEffect(() => {
    if (!activeRunId || activeRunStatus === 'running') return;
    let cancelled = false;
    const warmCockpitModals = () => {
      if (cancelled) return;
      void prBriefingLazy.preload().catch(() => {});
      void verificationStudioLazy.preload().catch(() => {});
      void ruleStudioLazy.preload().catch(() => {});
      void commandPaletteLazy.preload().catch(() => {});
      void exportActionLazy.preload().catch(() => {});
      void codePeekLazy.preload().catch(() => {});
      void shortcutsHelpLazy.preload().catch(() => {});
      void interactiveTourLazy.preload().catch(() => {});
      void aiBudgetLazy.preload().catch(() => {});
      void crossExamLazy.preload().catch(() => {});
      void prHealerLazy.preload().catch(() => {});
      void autopilotLazy.preload().catch(() => {});
      void teamMemoryLazy.preload().catch(() => {});
      void prWalkthroughLazy.preload().catch(() => {});
      void apiClient.getArchifyBundle(activeRunId).catch(() => {});
      void apiClient.generateTestPlan(activeRunId).catch(() => {});
      void apiClient.getMcpConfig().catch(() => {});
    };

    const win = window as Window & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
      cancelIdleCallback?: (id: number) => void;
    };
    if (typeof win.requestIdleCallback === 'function') {
      const idleId = win.requestIdleCallback(warmCockpitModals, { timeout: 600 });
      return () => {
        cancelled = true;
        win.cancelIdleCallback?.(idleId);
      };
    }
    const timer = window.setTimeout(warmCockpitModals, 140);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [activeRunId, activeRunStatus]);

  useEffect(() => {
    if (!activeRunId || activeRunStatus === 'running') return;
    const state: PersistedRunState = {
      selectedUnitId,
      selectedFilePath,
      selectedCategories,
      reviewedUnitIds: Array.from(reviewedUnitIds),
      diffViewMode,
      focusMode,
      groupMode
    };
    if (pendingRunStateSaveRef.current) {
      if (pendingRunStateSaveRef.current.runId !== activeRunId) {
        const prev = pendingRunStateSaveRef.current;
        window.clearTimeout(prev.timer);
        saveRunState(prev.runId, prev.state);
      } else {
        window.clearTimeout(pendingRunStateSaveRef.current.timer);
      }
      pendingRunStateSaveRef.current = null;
    }
    const timer = window.setTimeout(() => {
      pendingRunStateSaveRef.current = null;
      saveRunState(activeRunId, state);
    }, 300);
    pendingRunStateSaveRef.current = { runId: activeRunId, state, timer };
  }, [
    activeRunId,
    activeRunStatus,
    selectedUnitId,
    selectedFilePath,
    selectedCategories,
    reviewedUnitIds,
    diffViewMode,
    focusMode,
    groupMode
  ]);

  useEffect(() => {
    const onBeforeUnload = () => flushPendingRunState();
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload);
      flushPendingRunState();
    };
  }, [flushPendingRunState]);

  // Freeze inner CSS transitions while the OS window is actively drag-resizing or zooming/reverting
  // so every pane and card stays locked 1:1 to the native window bounds without rubber-band lag.
  const windowResizeTimerRef = useRef<number | null>(null);
  const markWindowResizing = useCallback(() => {
    const root = document.documentElement;
    if (!root.classList.contains('window-resizing')) {
      root.classList.add('window-resizing');
    }
    if (windowResizeTimerRef.current !== null) {
      window.clearTimeout(windowResizeTimerRef.current);
    }
    windowResizeTimerRef.current = window.setTimeout(() => {
      windowResizeTimerRef.current = null;
      root.classList.remove('window-resizing');
    }, 140);
  }, []);

  useEffect(() => {
    const onResize = () => {
      markWindowResizing();
      const nextTier = getCockpitViewportTier(window.innerWidth);
      setCockpitTier((prev) => (prev === nextTier ? prev : nextTier));
    };
    window.addEventListener('resize', onResize, { passive: true });
    return () => {
      window.removeEventListener('resize', onResize);
      if (windowResizeTimerRef.current !== null) {
        window.clearTimeout(windowResizeTimerRef.current);
        windowResizeTimerRef.current = null;
      }
      document.documentElement.classList.remove('window-resizing');
    };
  }, [markWindowResizing]);

  // Dismiss transient overlay drawers automatically when the window widens back to inline panes
  useEffect(() => {
    if (cockpitTier === 'wide') {
      setOverlayPane((prev) => (prev === 'none' ? prev : 'none'));
    } else if (cockpitTier === 'compact') {
      setOverlayPane((prev) => (prev === 'sidebar' ? 'none' : prev));
    }
  }, [cockpitTier]);

  // Pane drag-resize handlers (with rAF coalescing, blur + unmount cleanup & minimum diff width clamp)
  const startPaneResize = useCallback(
    (side: 'left' | 'right', e: React.MouseEvent) => {
      e.preventDefault();
      resizeCleanupRef.current?.();
      setDraggingPane(side);
      const startX = e.clientX;
      const startWidth = side === 'left' ? sidebarWidth : inspectorWidth;
      document.body.style.cursor = 'col-resize';
      document.body.style.userSelect = 'none';
      document.documentElement.classList.add('window-resizing');

      const MIN_DIFF_WIDTH = 380;
      let latestWidth = startWidth;
      let pendingClientX = startX;
      let rafId: number | null = null;
      let cleaned = false;

      const applyMove = () => {
        rafId = null;
        if (cleaned) return;
        const delta = pendingClientX - startX;
        const vw = window.innerWidth;
        if (side === 'left') {
          const otherWidth = showInspector && cockpitTier === 'wide' ? inspectorWidth : 0;
          const maxAllowed = Math.max(220, Math.min(460, vw - otherWidth - MIN_DIFF_WIDTH));
          latestWidth = Math.max(220, Math.min(maxAllowed, startWidth + delta));
          setSidebarWidth(latestWidth);
        } else {
          const otherWidth = showSidebar && cockpitTier !== 'narrow' ? sidebarWidth : 0;
          const maxAllowed = Math.max(280, Math.min(520, vw - otherWidth - MIN_DIFF_WIDTH));
          latestWidth = Math.max(280, Math.min(maxAllowed, startWidth - delta));
          setInspectorWidth(latestWidth);
        }
      };

      const onMove = (ev: MouseEvent) => {
        pendingClientX = ev.clientX;
        if (rafId === null) {
          rafId = window.requestAnimationFrame(applyMove);
        }
      };

      const finish = (persist: boolean) => {
        if (cleaned) return;
        cleaned = true;
        if (rafId !== null) {
          window.cancelAnimationFrame(rafId);
          rafId = null;
        }
        setDraggingPane(null);
        document.body.style.cursor = '';
        document.body.style.userSelect = '';
        document.documentElement.classList.remove('window-resizing');
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
        window.removeEventListener('blur', onBlur);
        if (resizeCleanupRef.current === cleanup) {
          resizeCleanupRef.current = null;
        }
        if (persist) {
          try {
            localStorage.setItem(
              side === 'left' ? SIDEBAR_WIDTH_KEY : INSPECTOR_WIDTH_KEY,
              String(Math.round(latestWidth))
            );
          } catch {
            // ignore
          }
        }
      };

      const onUp = () => finish(true);
      const onBlur = () => finish(true);
      const cleanup = () => finish(false);
      resizeCleanupRef.current = cleanup;

      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
      window.addEventListener('blur', onBlur);
    },
    [sidebarWidth, inspectorWidth, showSidebar, showInspector, cockpitTier]
  );

  const handleLoadRepo = useCallback(
    async (path: string) => {
      const trimmed = path.trim();
      if (!trimmed) return;
      const reqSeq = ++repoLoadSeqRef.current;
      repoInfoPathRef.current = null;
      setRepoInfo(null);
      setLoadingRepo(true);
      setRepoError(null);
      try {
        const info = await apiClient.getRepoInfo(trimmed);
        if (reqSeq !== repoLoadSeqRef.current) return;
        const resolvedPath = info.repoPath?.trim() || trimmed;
        repoInfoPathRef.current = resolvedPath;
        lastFullRepoRefreshAtRef.current = Date.now();
        setRepoPath(resolvedPath);
        setRepoInfo(info);
        setRecentRepos((prev) => saveRecentRepo(resolvedPath, prev));
        void refreshRuns();
      } catch (err) {
        if (reqSeq !== repoLoadSeqRef.current) return;
        repoInfoPathRef.current = null;
        setRepoInfo(null);
        setRepoError(
          err instanceof Error ? err.message : 'Không thể đọc thông tin Git repository'
        );
      } finally {
        if (reqSeq === repoLoadSeqRef.current) {
          setLoadingRepo(false);
        }
      }
    },
    [refreshRuns]
  );

  // Silent background refresh for Launchpad repoInfo (preserves selection & avoids gh network spam)
  const refreshRepoInfoSilent = useCallback(
    async (pathValue: string, opts?: { localOnly?: boolean }) => {
      const trimmed = pathValue.trim();
      if (!trimmed) return;
      const reqSeq = repoLoadSeqRef.current;
      try {
        const info = await apiClient.getRepoInfo(trimmed, { localOnly: opts?.localOnly });
        if (reqSeq !== repoLoadSeqRef.current) return;
        const resolvedPath = info.repoPath?.trim() || trimmed;
        if (repoInfoPathRef.current && repoInfoPathRef.current !== resolvedPath) return;
        repoInfoPathRef.current = resolvedPath;
        if (!opts?.localOnly) {
          lastFullRepoRefreshAtRef.current = Date.now();
          setRepoInfo(info);
          return;
        }
        setRepoInfo((prev) => {
          if (!prev || prev.repoPath !== resolvedPath) return info;
          const keptGhPrs = prev.prs.filter((p) => p.source === 'github-pr');
          const ghHeadBranches = new Set(keptGhPrs.map((p) => p.headRef));
          const mergedPrs = [
            ...keptGhPrs,
            ...info.prs.filter((p) => p.source !== 'github-pr' && !ghHeadBranches.has(p.headRef))
          ];
          return { ...info, prs: mergedPrs };
        });
      } catch {
        // Never wipe valid Launchpad state on a transient background refresh error
      }
    },
    []
  );

  const handleScanDna = useCallback(
    async (path: string) => {
      if (!path) return;
      setScanningDna(true);
      try {
        const dna = await apiClient.scanRepoDna(path, true);
        setRepoInfo((prev) => (prev ? { ...prev, hasDna: true } : prev));
        notify(
          'success',
          'Quét Repo DNA hoàn tất!',
          `Đã lập chỉ mục ${dna.assets.length} symbol dùng chung từ ${dna.totalFilesScanned} file.`
        );
      } catch (err) {
        notify(
          'error',
          'Quét Repo DNA thất bại',
          err instanceof Error ? err.message : undefined
        );
      } finally {
        setScanningDna(false);
      }
    },
    [notify]
  );

  const handleStartDemo = useCallback(
    async (chosenProvider: ReviewProvider) => {
      const startSeq = ++runSessionSeqRef.current;
      const opSeq = ++startOpSeqRef.current;
      streamUnsubRef.current?.();
      streamUnsubRef.current = null;
      setStartingRun(true);
      setDismissedRunningOverlay(false);
      setViewPartialPaused(false);
      setLiveWatchActive(false);
      setLiveWatchResolvedDelta(0);
      liveWatchBaselineFindingsRef.current = null;
      setPendingScanMeta({
        repoName: 'demo-angular-enterprise',
        targetLabel: 'Demo PR Angular 120+ file',
        provider: chosenProvider
      });
      setScanProgress({
        runId: 'pending',
        stage: 'fetching-pr',
        percent: 5,
        message: 'Đang khởi tạo Demo PR Angular 120+ file...',
        timestamp: new Date().toISOString()
      });
      try {
        const { runId } = await apiClient.startDemoReview({
          provider: chosenProvider
        });
        if (startSeq !== runSessionSeqRef.current) {
          void apiClient.cancelRun(runId).catch(() => {});
          return;
        }
        // Keep the user's real repository intact on Launchpad instead of overwriting repoPath with the built-in demo fixture.
        setSelectedCategories([]);
        await attachToRun(runId);
      } catch (err) {
        if (startSeq !== runSessionSeqRef.current) return;
        setScanProgress(null);
        setPendingScanMeta(null);
        pendingGuideModalRef.current = null;
        if (tourOpenRef.current) {
          setTourOpen(false);
        }
        notify(
          'error',
          'Không thể chạy Demo PR',
          err instanceof Error ? err.message : 'Kiểm tra kết nối PrismReview Engine'
        );
      } finally {
        if (opSeq === startOpSeqRef.current) {
          setStartingRun(false);
        }
      }
    },
    [attachToRun, notify]
  );

  const handleStartPrReview = useCallback(
    async (opts: {
      repoPath: string;
      remoteUrl?: string;
      isolateWorkspace?: boolean;
      workspaceId?: string;
      prNumber?: number;
      baseRef?: string;
      headRef?: string;
      workingTreeMode?: WorkingTreeMode;
      provider: ReviewProvider;
      progressMessage?: string;
    }) => {
      const startSeq = ++runSessionSeqRef.current;
      const opSeq = ++startOpSeqRef.current;
      streamUnsubRef.current?.();
      streamUnsubRef.current = null;
      const trimmedRepo = opts.repoPath.trim();
      const trimmedRemote = opts.remoteUrl?.trim() || undefined;
      const isIsolatedRequest = Boolean(
        trimmedRemote || opts.workspaceId || (opts.isolateWorkspace && !opts.workingTreeMode)
      );
      setStartingRun(true);
      setDismissedRunningOverlay(false);
      setViewPartialPaused(false);
      setLiveWatchActive(
        Boolean(opts.workingTreeMode || (!opts.prNumber && !isIsolatedRequest && opts.baseRef && opts.headRef))
      );
      setLiveWatchResolvedDelta(0);
      setRepoUpdateNotice(null);
      liveWatchBaselineFindingsRef.current = null;
      if (trimmedRepo && !isIsolatedRequest) {
        syncRepoPath(trimmedRepo);
        setRecentRepos((prev) => saveRecentRepo(trimmedRepo, prev));
      }
      const pendingRepoName = trimmedRemote
        ? extractRepoBasename(trimmedRemote.replace(/\.git$/i, ''))
        : trimmedRepo
          ? extractRepoBasename(trimmedRepo)
          : 'Repository';
      const pendingTargetLabel = opts.prNumber
        ? `PR #${opts.prNumber}`
        : opts.workingTreeMode
          ? opts.workingTreeMode === 'staged'
            ? 'Working Tree (Staged)'
            : opts.workingTreeMode === 'unstaged'
              ? 'Working Tree (Unstaged)'
              : 'Working Tree (Tất cả chưa commit)'
          : opts.headRef && opts.baseRef
            ? `${opts.headRef} → ${opts.baseRef}`
            : 'Pull Request';
      setPendingScanMeta({
        repoName: pendingRepoName,
        targetLabel: isIsolatedRequest ? `${pendingTargetLabel} · Cô lập` : pendingTargetLabel,
        provider: opts.provider
      });
      setScanProgress({
        runId: 'pending',
        stage: 'fetching-pr',
        percent: 6,
        message:
          opts.progressMessage ??
          (isIsolatedRequest
            ? 'Đang tạo thư mục PR cô lập & kéo diff phân tích...'
            : opts.workingTreeMode
              ? 'Đang quét thay đổi Working Tree chưa commit...'
              : 'Đang kéo diff và khởi chạy pipeline phân tích...'),
        timestamp: new Date().toISOString()
      });
      try {
        const res = await apiClient.startReview({
          repoPath: trimmedRepo,
          ...(trimmedRemote ? { remoteUrl: trimmedRemote } : {}),
          ...(opts.isolateWorkspace ? { isolateWorkspace: true } : {}),
          ...(opts.workspaceId ? { workspaceId: opts.workspaceId } : {}),
          prNumber: opts.prNumber,
          baseRef: opts.baseRef,
          headRef: opts.headRef,
          workingTreeMode: opts.workingTreeMode,
          provider: opts.provider,
          smartScope: true
        });
        if (startSeq !== runSessionSeqRef.current) {
          void apiClient.cancelRun(res.runId).catch(() => {});
          return;
        }
        setSelectedCategories([]);
        await attachToRun(res.runId);
      } catch (err) {
        if (startSeq !== runSessionSeqRef.current) return;
        setScanProgress(null);
        setPendingScanMeta(null);
        notify(
          'error',
          'Không thể bắt đầu Review',
          err instanceof Error ? err.message : undefined
        );
      } finally {
        if (opSeq === startOpSeqRef.current) {
          setStartingRun(false);
        }
      }
    },
    [attachToRun, notify, syncRepoPath]
  );

  const handleStartWorkingTreeReview = useCallback(
    async (targetRepoPath: string, mode: WorkingTreeMode) => {
      const modeLabel =
        mode === 'staged'
          ? 'Staged changes'
          : mode === 'unstaged'
            ? 'Unstaged changes'
            : 'toàn bộ Working Tree';
      await handleStartPrReview({
        repoPath: targetRepoPath,
        workingTreeMode: mode,
        provider,
        progressMessage: `Đang quét ${modeLabel} chưa commit...`
      });
    },
    [handleStartPrReview, provider]
  );

  const handleStartInboxPrReview = useCallback(
    async (item: InboxPrItem) => {
      if (item.localRepoPath) {
        await handleStartPrReview({
          repoPath: item.localRepoPath,
          prNumber: item.number,
          provider,
          progressMessage: `Đang nạp PR #${item.number} (${item.repoFullName})...`
        });
        return;
      }
      if (item.repoFullName) {
        await handleStartPrReview({
          repoPath: '',
          remoteUrl: `https://github.com/${item.repoFullName}.git`,
          isolateWorkspace: true,
          prNumber: item.number,
          baseRef: item.baseRef || undefined,
          headRef: item.headRef || undefined,
          provider,
          progressMessage: `Đang tạo thư mục cô lập cho PR #${item.number} (${item.repoFullName})...`
        });
        return;
      }
      if (item.url) {
        void openExternalUrl(item.url);
      }
    },
    [handleStartPrReview, provider]
  );

  // Track live local dev server URL for the active run's isolated PR workspace (shown on TitleBar pill)
  useEffect(() => {
    const wsId = activeRun?.isolatedWorkspace?.id;
    if (!wsId || !engineConnected) {
      setActiveWorkspaceLiveUrl(null);
      return;
    }
    const unsub = apiClient.subscribeWorkspaceStream(wsId, {
      onSnapshot: (procs) => {
        const live = procs.filter((p) => p.status === 'running').flatMap((p) => p.detectedUrls)[0] ?? null;
        setActiveWorkspaceLiveUrl(live);
      },
      onProcessUpdate: (proc) => {
        if (proc.status === 'running' && proc.detectedUrls[0]) {
          setActiveWorkspaceLiveUrl(proc.detectedUrls[0]);
        } else {
          void apiClient
            .listWorkspaceProcesses(wsId)
            .then(({ processes }) => {
              const live =
                processes.filter((p) => p.status === 'running').flatMap((p) => p.detectedUrls)[0] ?? null;
              setActiveWorkspaceLiveUrl(live);
            })
            .catch(() => {});
        }
      },
      onProcessLog: ({ detectedUrls }) => {
        if (detectedUrls[0]) {
          setActiveWorkspaceLiveUrl(detectedUrls[0]);
        }
      }
    });
    return () => {
      unsub();
    };
  }, [activeRun?.isolatedWorkspace?.id, engineConnected]);

  const handleOpenActiveRunIsolatedWorkspace = useCallback(async () => {
    if (!activeRun) return;
    if (activeRun.isolatedWorkspace?.id) {
      setWorkspaceSandboxId(activeRun.isolatedWorkspace.id);
      return;
    }
    if (activeRun.pr.source === 'working-tree' || isolatingActiveRun) return;
    setIsolatingActiveRun(true);
    try {
      const prepared = await apiClient.prepareIsolatedWorkspace({
        sourceRepoPath: activeRun.repoPath,
        prNumber: activeRun.pr.number,
        prTitle: activeRun.pr.title,
        baseRef: activeRun.pr.baseRef,
        headRef: activeRun.pr.headRef,
        linkRunId: activeRun.id
      });
      const ws = prepared.workspace;
      setActiveRun((prev) =>
        prev && prev.id === activeRun.id
          ? {
              ...prev,
              isolatedWorkspace: {
                id: ws.id,
                workspacePath: ws.workspacePath,
                kind: ws.kind,
                repoName: ws.repoName,
                ...(ws.remoteUrl ? { remoteUrl: ws.remoteUrl } : {}),
                ...(ws.sourceRepoPath ? { sourceRepoPath: ws.sourceRepoPath } : {}),
                ...(typeof ws.prNumber === 'number' ? { prNumber: ws.prNumber } : {}),
                baseRef: ws.baseRef,
                headRef: ws.headRef
              }
            }
          : prev
      );
      setWorkspaceSandboxId(ws.id);
      notify(
        'success',
        `Đã tạo thư mục cô lập cho ${ws.prNumber ? `PR #${ws.prNumber}` : ws.headRef}`,
        ws.workspacePath
      );
    } catch (err) {
      notify(
        'error',
        'Không thể tạo thư mục PR cô lập',
        err instanceof Error ? err.message : undefined
      );
    } finally {
      setIsolatingActiveRun(false);
    }
  }, [activeRun, isolatingActiveRun, notify]);

  const handleIsolatedWorkspaceDeleted = useCallback(
    (deletedWorkspaceId: string, deletedRunIds: string[]) => {
      if (deletedRunIds.length > 0) {
        setRecentRuns((prev) => prev.filter((r) => !deletedRunIds.includes(r.id)));
      }
      if (activeRun?.isolatedWorkspace?.id === deletedWorkspaceId) {
        const fallbackLocal = activeRun.isolatedWorkspace.sourceRepoPath || '';
        const deletedPath = activeRun.isolatedWorkspace.workspacePath;
        setActiveWorkspaceLiveUrl(null);
        setVerificationInitialLiveUrl(null);
        if (repoPath === deletedPath) {
          syncRepoPath(fallbackLocal);
          setRepoInfo(null);
        }
        if (deletedRunIds.includes(activeRun.id)) {
          setActiveRun(null);
          setWorkspacePage('review');
          try {
            localStorage.removeItem(ACTIVE_RUN_ID_KEY);
          } catch {
            // ignore
          }
        } else {
          setActiveRun((prev) => (prev ? { ...prev, isolatedWorkspace: undefined } : prev));
        }
      }
    },
    [activeRun, repoPath, syncRepoPath]
  );

  const handleDeleteIsolatedWorkspaceById = useCallback(
    async (workspaceId: string) => {
      try {
        const res = await apiClient.deleteIsolatedWorkspace(workspaceId, false);
        handleIsolatedWorkspaceDeleted(workspaceId, res.deletedRunIds);
        notify(
          'success',
          'Đã xóa sạch thư mục PR cô lập',
          `Đã dừng ${res.stoppedProcesses} tiến trình và dọn sạch thư mục trên đĩa.`
        );
      } catch (err) {
        notify(
          'error',
          'Không thể xóa thư mục PR cô lập',
          err instanceof Error ? err.message : undefined
        );
      }
    },
    [handleIsolatedWorkspaceDeleted, notify]
  );

  // CLI `prism .` & Tauri Deep-Link LaunchTarget handoff (concurrent-safe)
  const checkPendingLaunchTarget = useCallback(async (): Promise<boolean> => {
    if (!engineConnected || checkingLaunchTargetRef.current) return false;
    checkingLaunchTargetRef.current = true;
    try {
      let target: LaunchTarget | null = null;
      try {
        target = await takeTauriLaunchArgs();
      } catch {
        target = null;
      }
      if (!target) {
        try {
          target = await apiClient.consumeLaunchTarget();
        } catch {
          target = null;
        }
      }
      if (!target?.repoPath) {
        return false;
      }

      const normalizedRepo = target.repoPath.trim();
      if (!normalizedRepo) {
        return false;
      }

      const signature = JSON.stringify({
        repoPath: normalizedRepo,
        prNumber: target.prNumber ?? null,
        workingTreeMode: target.workingTreeMode ?? null,
        baseRef: target.baseRef ?? null,
        headRef: target.headRef ?? null
      });
      const prev = lastHandledLaunchRef.current;
      if (prev && prev.signature === signature && Date.now() - prev.at < 8000) {
        return false;
      }
      lastHandledLaunchRef.current = { signature, at: Date.now() };

      syncRepoPath(normalizedRepo);
      setRecentRepos((current) => saveRecentRepo(normalizedRepo, current));
      const repoLabel = extractRepoBasename(normalizedRepo);
      notify('info', `Mở từ CLI: ${repoLabel}`);

      await handleStartPrReview({
        repoPath: normalizedRepo,
        prNumber: target.prNumber,
        workingTreeMode: target.workingTreeMode,
        baseRef: target.baseRef,
        headRef: target.headRef,
        provider: providerRef.current
      });
      return true;
    } finally {
      checkingLaunchTargetRef.current = false;
    }
  }, [engineConnected, handleStartPrReview, notify]);

  // Run pending CLI LaunchTarget handoff once when engine connects; otherwise restore last active run
  useEffect(() => {
    const wasConnected = prevEngineConnectedRef.current;
    prevEngineConnectedRef.current = engineConnected;
    if (!engineConnected || wasConnected) return;

    void (async () => {
      const launched = await checkPendingLaunchTarget();
      if (launched) {
        restoredRunRef.current = true;
        return;
      }
      if (!restoredRunRef.current) {
        restoredRunRef.current = true;
        try {
          const savedRunId = localStorage.getItem(ACTIVE_RUN_ID_KEY);
          if (savedRunId) {
            void attachToRun(savedRunId, true);
          }
        } catch {
          // ignore
        }
      }
    })();
  }, [engineConnected, checkPendingLaunchTarget, attachToRun]);

  // Check for new CLI LaunchTarget & refresh Launchpad git state whenever window regains focus
  useEffect(() => {
    if (!engineConnected) return;
    const onFocus = () => {
      void checkPendingLaunchTarget();
      const loadedRepo = repoInfoPathRef.current;
      const now = Date.now();
      if (
        !activeRunRef.current &&
        loadedRepo &&
        now - lastSilentRepoRefreshAtRef.current > 3000
      ) {
        lastSilentRepoRefreshAtRef.current = now;
        const shouldRefreshRemotePrs = now - lastFullRepoRefreshAtRef.current > 60_000;
        void refreshRepoInfoSilent(loadedRepo, { localOnly: !shouldRefreshRemotePrs });
      }
    };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [engineConnected, checkPendingLaunchTarget, refreshRepoInfoSilent]);

  const handleRescanRun = useCallback(async () => {
    if (!activeRun || rescanning) return;
    const prevRun = activeRun;
    const startSeq = ++runSessionSeqRef.current;
    const rescanSeq = ++rescanOpSeqRef.current;
    const workingTreeMode = inferWorkingTreeMode(prevRun.pr);
    streamUnsubRef.current?.();
    streamUnsubRef.current = null;
    setRescanning(true);
    setRepoUpdateNotice(null);
    setLiveWatchResolvedDelta(0);
    liveWatchBaselineFindingsRef.current = null;
    setViewPartialPaused(false);
    setDismissedRunningOverlay(false);
    setActiveRun(null);
    setPendingScanMeta({
      repoName: prevRun.repoName,
      targetLabel: `${prevRun.pr.number ? `#${prevRun.pr.number} ` : ''}${prevRun.pr.title}`,
      provider
    });
    setScanProgress({
      runId: 'pending',
      stage: 'fetching-pr',
      percent: 6,
      message: workingTreeMode
        ? 'Đang quét lại Working Tree & đối chiếu Delta với phiên trước...'
        : 'Đang quét lại PR & đối chiếu Delta với phiên trước...',
      timestamp: new Date().toISOString()
    });
    try {
      const { runId } = await apiClient.startReview({
        repoPath: prevRun.repoPath,
        prNumber: workingTreeMode ? undefined : prevRun.pr.number,
        baseRef: workingTreeMode ? undefined : prevRun.pr.baseRef,
        headRef: workingTreeMode ? undefined : prevRun.pr.headRef,
        workingTreeMode,
        provider,
        smartScope: true
      });
      if (startSeq !== runSessionSeqRef.current) {
        void apiClient.cancelRun(runId).catch(() => {});
        return;
      }
      await attachToRun(runId);
    } catch (err) {
      if (startSeq !== runSessionSeqRef.current) return;
      setActiveRun(prevRun);
      setScanProgress(null);
      setPendingScanMeta(null);
      notify(
        'error',
        'Không thể quét lại PR',
        err instanceof Error ? err.message : undefined
      );
    } finally {
      if (rescanSeq === rescanOpSeqRef.current) {
        setRescanning(false);
      }
    }
  }, [activeRun, rescanning, provider, attachToRun, notify]);

  const handleResumeRun = useCallback(
    async (run: ReviewRun) => {
      if (startingRun) return;
      const prevRun = activeRunRef.current;
      const startSeq = ++runSessionSeqRef.current;
      const opSeq = ++startOpSeqRef.current;
      const workingTreeMode = inferWorkingTreeMode(run.pr);
      streamUnsubRef.current?.();
      streamUnsubRef.current = null;
      setStartingRun(true);
      setViewPartialPaused(false);
      setDismissedRunningOverlay(false);
      setActiveRun(null);
      const totalCp = run.checkpoints.length;
      const doneCp = run.checkpoints.filter((c) => c.status === 'completed').length;
      const resumeBaselinePercent =
        totalCp > 0 ? Math.min(95, Math.round(55 + (doneCp / totalCp) * 35)) : 65;
      setPendingScanMeta({
        repoName: run.repoName,
        targetLabel: `${run.pr.number ? `#${run.pr.number} ` : ''}${run.pr.title}`,
        provider: run.provider,
        isResume: true,
        baselinePercent: resumeBaselinePercent,
        completedBatches: totalCp > 0 ? doneCp : undefined,
        totalBatches: totalCp > 0 ? totalCp : undefined
      });
      setScanProgress({
        runId: run.id,
        stage: 'running-ai-batches',
        percent: resumeBaselinePercent,
        completedBatches: totalCp > 0 ? doneCp : undefined,
        totalBatches: totalCp > 0 ? totalCp : undefined,
        message: 'Đang tiếp tục các batch AI từ Checkpoint...',
        timestamp: new Date().toISOString()
      });
      try {
        const { runId } = await apiClient.startReview({
          repoPath: run.repoPath,
          prNumber: workingTreeMode ? undefined : run.pr.number,
          baseRef: workingTreeMode ? undefined : run.pr.baseRef,
          headRef: workingTreeMode ? undefined : run.pr.headRef,
          workingTreeMode,
          provider: run.provider,
          resumeRunId: run.id,
          smartScope: true
        });
        if (startSeq !== runSessionSeqRef.current) {
          void apiClient.cancelRun(runId).catch(() => {});
          return;
        }
        await attachToRun(runId);
      } catch (err) {
        if (startSeq !== runSessionSeqRef.current) return;
        setActiveRun(prevRun);
        setScanProgress(null);
        setPendingScanMeta(null);
        notify(
          'error',
          'Không thể tiếp tục từ Checkpoint',
          err instanceof Error ? err.message : undefined
        );
      } finally {
        if (opSeq === startOpSeqRef.current) {
          setStartingRun(false);
        }
      }
    },
    [startingRun, attachToRun, notify]
  );

  const handleDeleteRun = useCallback(
    async (runId: string) => {
      try {
        await apiClient.deleteRun(runId);
        apiClient.invalidateRunCaches(runId);
        setRecentRuns((prev) => prev.filter((r) => r.id !== runId));
        try {
          if (localStorage.getItem(ACTIVE_RUN_ID_KEY) === runId) {
            localStorage.removeItem(ACTIVE_RUN_ID_KEY);
          }
          localStorage.removeItem(`prism-run-state:${runId}`);
        } catch {
          // ignore
        }
        notify('info', 'Đã xóa phiên review khỏi lịch sử');
      } catch (err) {
        notify(
          'error',
          'Không thể xóa phiên review',
          err instanceof Error ? err.message : undefined
        );
      }
    },
    [notify]
  );

  const handleCancelScan = useCallback(() => {
    runSessionSeqRef.current += 1;
    startOpSeqRef.current += 1;
    rescanOpSeqRef.current += 1;
    streamUnsubRef.current?.();
    streamUnsubRef.current = null;
    liveWatchScanUnsubRef.current?.();
    liveWatchScanUnsubRef.current = null;
    if (liveWatchDebounceRef.current !== null) {
      window.clearTimeout(liveWatchDebounceRef.current);
      liveWatchDebounceRef.current = null;
    }
    const cancelTargetId =
      activeRun?.status === 'running' ? activeRun.id : scanProgress?.runId ?? null;

    // Optimistic instant UI teardown: never freeze the scan overlay waiting for a busy engine
    pendingGuideModalRef.current = null;
    setStartingRun(false);
    setRescanning(false);
    setPendingTaskConfirm(null);
    setActiveRun(null);
    setScanProgress(null);
    setPendingScanMeta(null);
    setDismissedRunningOverlay(false);
    setWorkspacePage('review');
    setCrossExamOpen(false);
    setPrHealerOpen(false);
    setWalkthroughOpen(false);
    setBrokenSelectorCount(0);
    lastSelfHealingRunIdRef.current = null;
    if (zenModeRef.current) {
      const prev = preZenPanesRef.current;
      setShowSidebar(prev.sidebar || !prev.inspector);
      setShowInspector(prev.inspector);
    }
    setZenMode(false);
    setLiveWatchActive(false);
    setLiveWatchRefreshing(false);
    setLiveWatchResolvedDelta(0);
    setRepoUpdateNotice(null);
    liveWatchBaselineFindingsRef.current = null;
    setAppliedPatches({});
    try {
      localStorage.removeItem(ACTIVE_RUN_ID_KEY);
    } catch {
      // ignore
    }
    notify('info', 'Đã hủy phiên phân tích');

    if (cancelTargetId && cancelTargetId !== 'pending') {
      void apiClient
        .cancelRun(cancelTargetId)
        .catch(() => {})
        .finally(() => {
          void refreshRuns();
        });
    } else {
      void refreshRuns();
    }
  }, [activeRun, scanProgress, refreshRuns, notify]);

  const handleEnterLiveReview = useCallback(async () => {
    const targetId = activeRun?.id || scanProgress?.runId;
    const sessionSeq = runSessionSeqRef.current;
    if (targetId && targetId !== 'pending') {
      try {
        const latest = await apiClient.getRun(targetId);
        if (sessionSeq !== runSessionSeqRef.current) return;
        setActiveRun(latest);
        if (!selectedUnitId || !latest.units.some((u) => u.id === selectedUnitId)) {
          initializeRunCockpit(latest);
        }
      } catch {
        if (sessionSeq !== runSessionSeqRef.current) return;
        if (activeRun && !selectedUnitId) {
          initializeRunCockpit(activeRun);
        }
      }
    } else if (activeRun && !selectedUnitId) {
      initializeRunCockpit(activeRun);
    }
    if (sessionSeq !== runSessionSeqRef.current) return;
    setDismissedRunningOverlay(true);
    notify(
      'info',
      'Đã vào Cockpit với kết quả AST + Repo DNA',
      'AI vẫn đang chạy nền và sẽ tự động đổ thêm nhận xét khi hoàn tất.'
    );
  }, [activeRun, scanProgress, selectedUnitId, initializeRunCockpit, notify]);

  const handleGoHome = useCallback(() => {
    flushPendingRunState();
    runSessionSeqRef.current += 1;
    startOpSeqRef.current += 1;
    rescanOpSeqRef.current += 1;
    streamUnsubRef.current?.();
    streamUnsubRef.current = null;
    liveWatchScanUnsubRef.current?.();
    liveWatchScanUnsubRef.current = null;
    if (liveWatchDebounceRef.current !== null) {
      window.clearTimeout(liveWatchDebounceRef.current);
      liveWatchDebounceRef.current = null;
    }
    pendingGuideModalRef.current = null;
    setLaunchpadInbox(false);
    setCompletionDialog(null);
    setStartingRun(false);
    setRescanning(false);
    setPendingTaskConfirm(null);
    setActiveRun(null);
    setScanProgress(null);
    setPendingScanMeta(null);
    setDismissedRunningOverlay(false);
    setWorkspacePage('review');
    setCrossExamOpen(false);
    setPrHealerOpen(false);
    setWalkthroughOpen(false);
    setBrokenSelectorCount(0);
    lastSelfHealingRunIdRef.current = null;
    setSidebarSearch('');
    setSelectedCategories([]);
    setSelectedStatuses(WITH_FINDINGS_STATUS_PRESET);
    setSelectedSeverities([]);
    setHideReviewed(false);
    setOnlyChangedSincePrevRun(false);
    if (zenModeRef.current) {
      const prev = preZenPanesRef.current;
      setShowSidebar(prev.sidebar || !prev.inspector);
      setShowInspector(prev.inspector);
    }
    setZenMode(false);
    setLiveWatchActive(false);
    setLiveWatchRefreshing(false);
    setLiveWatchResolvedDelta(0);
    setRepoUpdateNotice(null);
    liveWatchBaselineFindingsRef.current = null;
    setAppliedPatches({});
    try {
      localStorage.removeItem(ACTIVE_RUN_ID_KEY);
    } catch {
      // ignore
    }
    void refreshRuns();
  }, [flushPendingRunState, refreshRuns]);

  // Derived cockpit values (excluding shadow findings from enforce/triage KPIs)
  const nonShadowFindings = useMemo(
    () => (activeRun ? activeRun.findings.filter((f) => !f.shadow) : []),
    [activeRun]
  );

  const changedFilesSincePrevSet = useMemo(
    () => new Set(activeRun?.changedFilesSincePrevRun ?? []),
    [activeRun?.changedFilesSincePrevRun]
  );

  const reviewableUnits = useMemo(
    () => activeRun?.units.filter(isReviewableUnit) ?? [],
    [activeRun]
  );

  const pendingReviewFindings = useMemo(
    () => nonShadowFindings.filter((finding) => finding.decision === 'pending'),
    [nonShadowFindings]
  );
  const pendingReviewFinding = pendingReviewFindings[0];
  const pendingReviewUnitIds = useMemo(() => {
    const unitIds = new Set(activeRun?.units.map((unit) => unit.id));
    const ids = new Set<string>();
    for (const finding of pendingReviewFindings) {
      if (unitIds.has(finding.unitId)) {
        ids.add(finding.unitId);
      } else {
        const filePath = normalizeFilePath(finding.filePath);
        const unit = activeRun?.units.find((candidate) =>
          candidate.files.some((file) => normalizeFilePath(file.path) === filePath)
        );
        if (unit) ids.add(unit.id);
      }
    }
    return ids;
  }, [activeRun, pendingReviewFindings]);
  const requiredReviewUnits = useMemo(
    () => reviewableUnits.filter(requiresManualReview),
    [reviewableUnits]
  );
  const reviewQueueUnits = useMemo(
    () => activeRun?.units.filter((unit) =>
      pendingReviewUnitIds.has(unit.id) ||
      (requiresManualReview(unit) && !reviewedUnitIds.has(unit.id))
    ) ?? [],
    [activeRun, pendingReviewUnitIds, reviewedUnitIds]
  );
  const needsReview = reviewQueueUnits.length > 0 || Boolean(pendingReviewFinding);
  const unitsInSidebarScope = showReviewQueue ? reviewQueueUnits : reviewableUnits;

  // Unit IDs currently visible after reviewable / search / hideReviewed / delta filters (for exact bulk triage scoping)
  const bulkVisibleUnitIds = useMemo(() => {
    if (!activeRun || (!showReviewQueue && unitsInSidebarScope.length === 0)) return null;
    const q = sidebarSearch.trim().toLowerCase();
    const ids = new Set<string>();
    for (const u of unitsInSidebarScope) {
      if (hideReviewed && reviewedUnitIds.has(u.id)) continue;
      if (
        onlyChangedSincePrevRun &&
        changedFilesSincePrevSet.size > 0 &&
        !u.files.some((f) => changedFilesSincePrevSet.has(f.path))
      ) {
        continue;
      }
      if (
        q &&
        !(
          u.name.toLowerCase().includes(q) ||
          u.featureCluster.toLowerCase().includes(q) ||
          u.files.some((f) => f.path.toLowerCase().includes(q))
        )
      ) {
        continue;
      }
      ids.add(u.id);
    }
    return ids;
  }, [
    activeRun,
    showReviewQueue,
    unitsInSidebarScope,
    sidebarSearch,
    hideReviewed,
    reviewedUnitIds,
    onlyChangedSincePrevRun,
    changedFilesSincePrevSet
  ]);

  const {
    acceptedCount,
    pendingAstCritHighCount,
    activeTabBulkPendingCount
  } = useMemo(() => {
    if (!activeRun) {
      return {
        acceptedCount: 0,
        pendingAstCritHighCount: 0,
        activeTabBulkPendingCount: 0
      };
    }
    let accepted = 0;
    let astCritHigh = 0;
    let tabBulkPending = 0;
    for (const f of nonShadowFindings) {
      if (f.decision === 'accepted') accepted++;
      if (f.decision !== 'pending') continue;
      const matchesPrevDelta =
        !onlyChangedSincePrevRun ||
        changedFilesSincePrevSet.size === 0 ||
        changedFilesSincePrevSet.has(f.filePath);
      const isAstHardRule =
        isVerifiedAst100Finding(f) &&
        (classifyFindingTab(f) === 'ast' || f.category === 'security');
      if (
        isAstHardRule &&
        (f.severity === 'critical' || f.severity === 'high') &&
        matchesPrevDelta
      ) {
        astCritHigh++;
      }
      if (
        (selectedCategories.length > 0 || selectedSeverities.length > 0) &&
        matchesFilterTab(f, selectedCategories) &&
        matchesSeverityFilter(f, selectedSeverities) &&
        matchesPrevDelta &&
        (!bulkVisibleUnitIds || bulkVisibleUnitIds.has(f.unitId))
      ) {
        tabBulkPending++;
      }
    }
    return {
      acceptedCount: accepted,
      pendingAstCritHighCount: astCritHigh,
      activeTabBulkPendingCount: tabBulkPending
    };
  }, [
    activeRun,
    nonShadowFindings,
    selectedCategories,
    selectedSeverities,
    onlyChangedSincePrevRun,
    changedFilesSincePrevSet,
    bulkVisibleUnitIds
  ]);

  const reviewedCount = useMemo(() => {
    if (reviewableUnits.length === 0) return 0;
    let count = 0;
    for (const u of reviewableUnits) {
      if (reviewedUnitIds.has(u.id)) count++;
    }
    return count;
  }, [reviewableUnits, reviewedUnitIds]);

  const selectedUnit = useMemo(
    () => activeRun?.units.find((u) => u.id === selectedUnitId) ?? null,
    [activeRun, selectedUnitId]
  );

  const effectiveSelectedUnit = useMemo(() => {
    if (!selectedUnit) return null;
    if (!onlyChangedSincePrevRun || changedFilesSincePrevSet.size === 0) {
      return selectedUnit;
    }
    const filteredFiles = selectedUnit.files.filter((f) => changedFilesSincePrevSet.has(f.path));
    if (filteredFiles.length === 0) return selectedUnit;
    return {
      ...selectedUnit,
      files: filteredFiles
    };
  }, [selectedUnit, onlyChangedSincePrevRun, changedFilesSincePrevSet]);

  const effectiveFilePath = useMemo(() => {
    if (!effectiveSelectedUnit || effectiveSelectedUnit.files.length === 0) return null;
    if (selectedFilePath && effectiveSelectedUnit.files.some((f) => f.path === selectedFilePath)) {
      return selectedFilePath;
    }
    return effectiveSelectedUnit.files[0]?.path ?? null;
  }, [effectiveSelectedUnit, selectedFilePath]);

  // Exact visible ordered units matching UnitSidebar (with useDeferredValue for zero-lag typing!)
  const visibleOrderedUnits = useMemo(() => {
    if (!activeRun) return [];
    const findingsMap = new Map<string, number>();
    const pendingFindingsMap = new Map<string, number>();
    for (const f of activeRun.findings) {
      if (f.shadow) continue;
      if (!matchesFilterTab(f, selectedCategories)) continue;
      if (!matchesSeverityFilter(f, selectedSeverities)) continue;
      if (
        onlyChangedSincePrevRun &&
        changedFilesSincePrevSet.size > 0 &&
        !changedFilesSincePrevSet.has(f.filePath)
      ) {
        continue;
      }
      findingsMap.set(f.unitId, (findingsMap.get(f.unitId) ?? 0) + 1);
      if (f.decision === 'pending') {
        pendingFindingsMap.set(f.unitId, (pendingFindingsMap.get(f.unitId) ?? 0) + 1);
      }
    }
    const q = deferredSidebarSearch.trim().toLowerCase();
    const includesClean = selectedStatuses.includes('clean');
    const baseSorted = unitsInSidebarScope
      .filter((u) => {
        const count = findingsMap.get(u.id) ?? 0;
        const pendingCount = pendingFindingsMap.get(u.id) ?? 0;
        if (
          !includesClean &&
          (selectedSeverities.length > 0 || selectedCategories.length > 0) &&
          count === 0
        ) {
          return false;
        }
        if (!matchesSidebarStatuses(count, pendingCount, selectedStatuses)) return false;
        if (hideReviewed && reviewedUnitIds.has(u.id)) return false;
        if (
          onlyChangedSincePrevRun &&
          changedFilesSincePrevSet.size > 0 &&
          !u.files.some((f) => changedFilesSincePrevSet.has(f.path))
        ) {
          return false;
        }
        if (!q) return true;
        return (
          u.name.toLowerCase().includes(q) ||
          u.featureCluster.toLowerCase().includes(q) ||
          u.files.some((f) => f.path.toLowerCase().includes(q))
        );
      })
      .sort((a, b) => compareUnitsByRisk(a, b, findingsMap));

    if (groupMode === 'chapters') {
      const buckets = new Map<ReadingChapterId, AngularUnit[]>();
      for (const u of baseSorted) {
        const chapterId = inferUnitChapter(u);
        const arr = buckets.get(chapterId) ?? [];
        arr.push(u);
        buckets.set(chapterId, arr);
      }
      return READING_CHAPTER_ORDER.flatMap((chapterId) => {
        const chapterUnits = buckets.get(chapterId);
        if (!chapterUnits || chapterUnits.length === 0) return [];
        return [...chapterUnits].sort((a, b) => {
          const orderA = a.readingOrder ?? Number.MAX_SAFE_INTEGER;
          const orderB = b.readingOrder ?? Number.MAX_SAFE_INTEGER;
          if (orderA !== orderB) return orderA - orderB;
          return b.riskScore - a.riskScore || a.name.localeCompare(b.name);
        });
      });
    }

    if (groupMode !== 'cluster') {
      return baseSorted;
    }

    const map = new Map<string, AngularUnit[]>();
    for (const u of baseSorted) {
      const key = u.featureCluster || 'other';
      const arr = map.get(key) ?? [];
      arr.push(u);
      map.set(key, arr);
    }
    const clusterOrder = new Map(activeRun.clusters.map((c, idx) => [c.name, idx]));
    return Array.from(map.entries())
      .sort((a, b) => (clusterOrder.get(a[0]) ?? 999) - (clusterOrder.get(b[0]) ?? 999))
      .flatMap(([, list]) => list);
  }, [
    activeRun,
    unitsInSidebarScope,
    selectedCategories,
    deferredSidebarSearch,
    selectedStatuses,
    selectedSeverities,
    hideReviewed,
    onlyChangedSincePrevRun,
    changedFilesSincePrevSet,
    reviewedUnitIds,
    groupMode
  ]);

  // Deterministic sorted findings for active file (excludes shadow findings from auto-focus & n/p/a/d hotkeys)
  const activeFileFindings = useMemo(() => {
    if (!activeRun || !selectedUnitId || !effectiveFilePath) return [];
    return activeRun.findings
      .filter(
        (f) =>
          !f.shadow &&
          f.unitId === selectedUnitId &&
          f.filePath === effectiveFilePath &&
          matchesFilterTab(f, selectedCategories) &&
          matchesSeverityFilter(f, selectedSeverities)
      )
      .sort(sortFindingsDeterministic);
  }, [activeRun, selectedUnitId, effectiveFilePath, selectedCategories, selectedSeverities]);
  activeFileFindingsRef.current = activeFileFindings;

  // Auto-fallback to first visible unit when selected unit is missing or filtered out
  // (while preserving explicit Noise Drawer selections!).
  useEffect(() => {
    if (!activeRun) return;
    if (selectedUnitId) {
      const currentUnit = activeRun.units.find((u) => u.id === selectedUnitId);
      if (currentUnit) {
        const isNoiseUnit =
          currentUnit.riskTier === 'noise' || currentUnit.files.every((f) => f.isNoise);
        const isVisible = visibleOrderedUnits.some((u) => u.id === selectedUnitId);
        if (isVisible || isNoiseUnit || visibleOrderedUnits.length === 0) {
          return;
        }
      }
    }
    if (visibleOrderedUnits.length === 0) {
      if (selectedUnitId !== null) {
        setSelectedUnitId(null);
        setSelectedFilePath(null);
        setFocusedFindingId(null);
      }
      return;
    }
    const nextUnit = visibleOrderedUnits[0];
    setSelectedUnitId(nextUnit.id);
    setSelectedFilePath(
      pickSmartFileForUnit(
        nextUnit,
        activeRun.findings,
        selectedCategories,
        selectedSeverities,
        onlyChangedSincePrevRun ? changedFilesSincePrevSet : null
      )
    );
    setFocusedFindingId(null);
  }, [
    activeRun,
    visibleOrderedUnits,
    selectedUnitId,
    selectedCategories,
    selectedSeverities,
    onlyChangedSincePrevRun,
    changedFilesSincePrevSet
  ]);

  // Auto-focus first pending finding in active file whenever file/unit/tab changes
  useEffect(() => {
    if (activeFileFindings.length === 0) {
      setFocusedFindingId(null);
      return;
    }
    setFocusedFindingId((prev) => {
      if (prev && activeFileFindings.some((f) => f.id === prev)) return prev;
      const firstPending = activeFileFindings.find((f) => f.decision === 'pending');
      return firstPending?.id ?? activeFileFindings[0].id;
    });
  }, [activeFileFindings]);

  const handleChangeSelectedCategories = useCallback(
    (nextCategories: ReviewCategoryFilter[]) => {
      const normalized = normalizeCategorySelection(nextCategories);
      setSelectedCategories(normalized);
      if (normalized.length > 0) {
        setSelectedStatuses((cur) =>
          cur.length === 1 && cur[0] === 'clean' ? WITH_FINDINGS_STATUS_PRESET : cur
        );
      }
      if (activeRun && selectedUnit) {
        const smartFile = pickSmartFileForUnit(
          selectedUnit,
          activeRun.findings,
          normalized,
          selectedSeverities,
          onlyChangedSincePrevRun ? changedFilesSincePrevSet : null
        );
        if (smartFile) setSelectedFilePath(smartFile);
      }
      setFocusedFindingId(null);
    },
    [activeRun, selectedUnit, selectedSeverities, onlyChangedSincePrevRun, changedFilesSincePrevSet]
  );

  const handleChangeTab = useCallback(
    (nextTab: ReviewFilterTab) => {
      handleChangeSelectedCategories(nextTab === 'all' ? [] : [nextTab]);
    },
    [handleChangeSelectedCategories]
  );

  const handleSelectUnit = useCallback(
    (unitId: string, filePath?: string) => {
      setSelectedUnitId(unitId);
      if (filePath) {
        setSelectedFilePath(filePath);
      } else if (activeRun) {
        const unit = activeRun.units.find((u) => u.id === unitId);
        setSelectedFilePath(
          pickSmartFileForUnit(
            unit,
            activeRun.findings,
            selectedCategories,
            selectedSeverities,
            onlyChangedSincePrevRun ? changedFilesSincePrevSet : null
          )
        );
      }
      setFocusedFindingId(null);
      setOverlayPane((prev) => (prev === 'none' ? prev : 'none'));
    },
    [
      activeRun,
      selectedCategories,
      selectedSeverities,
      onlyChangedSincePrevRun,
      changedFilesSincePrevSet
    ]
  );

  // Explicit navigation from CommandPalette / PrBriefingModal / ArchitectureGraphView:
  // relaxes conflicting Sidebar filters so the jumped-to unit is visible and never snapped away.
  const handleNavigateToUnit = useCallback(
    (unitId: string, filePath?: string) => {
      if (activeRun) {
        const target = activeRun.units.find((u) => u.id === unitId);
        const isReviewable = target && isReviewableUnit(target);
        if (isReviewable && !visibleOrderedUnits.some((u) => u.id === unitId)) {
          if (showReviewQueue && !reviewQueueUnits.some((unit) => unit.id === unitId)) {
            setShowReviewQueue(false);
          }
          if (sidebarSearch.trim()) setSidebarSearch('');
          if (hideReviewed && reviewedUnitIds.has(unitId)) setHideReviewed(false);
          if (selectedStatuses.length > 0) setSelectedStatuses([]);
          if (selectedSeverities.length > 0) setSelectedSeverities([]);
          if (selectedCategories.length > 0) setSelectedCategories([]);
          if (
            onlyChangedSincePrevRun &&
            changedFilesSincePrevSet.size > 0 &&
            !target.files.some((f) => changedFilesSincePrevSet.has(f.path))
          ) {
            setOnlyChangedSincePrevRun(false);
          }
        }
      }
      setWorkspacePage('review');
      handleSelectUnit(unitId, filePath);
    },
    [
      activeRun,
      visibleOrderedUnits,
      showReviewQueue,
      reviewQueueUnits,
      sidebarSearch,
      hideReviewed,
      reviewedUnitIds,
      selectedStatuses,
      selectedSeverities,
      selectedCategories,
      onlyChangedSincePrevRun,
      changedFilesSincePrevSet,
      handleSelectUnit
    ]
  );

  const selectedUnitIndex = useMemo(
    () => visibleOrderedUnits.findIndex((u) => u.id === selectedUnitId),
    [visibleOrderedUnits, selectedUnitId]
  );

  const handleStepUnit = useCallback(
    (direction: 1 | -1) => {
      if (visibleOrderedUnits.length === 0) return;
      const nextIdx =
        selectedUnitIndex === -1
          ? direction === 1
            ? 0
            : visibleOrderedUnits.length - 1
          : Math.max(0, Math.min(visibleOrderedUnits.length - 1, selectedUnitIndex + direction));
      const target = visibleOrderedUnits[nextIdx];
      if (target && target.id !== selectedUnitId) {
        handleSelectUnit(target.id);
      }
    },
    [visibleOrderedUnits, selectedUnitIndex, selectedUnitId, handleSelectUnit]
  );

  const handleToggleUnitReviewed = useCallback(
    (unitId: string) => {
      bulkViewedUndoRef.current?.delete(unitId);
      const wasReviewed = reviewedUnitIds.has(unitId);
      const nextReviewed = new Set(reviewedUnitIds);
      if (wasReviewed) nextReviewed.delete(unitId);
      else nextReviewed.add(unitId);
      setReviewedUnitIds(nextReviewed);

      // When "Ẩn xem" is active and user just marked the current unit reviewed, advance to next unreviewed unit
      if (!wasReviewed && hideReviewed && unitId === selectedUnitId) {
        const curIdx = visibleOrderedUnits.findIndex((u) => u.id === unitId);
        const nextUnreviewed =
          (curIdx >= 0
            ? visibleOrderedUnits.slice(curIdx + 1).find((u) => !nextReviewed.has(u.id))
            : undefined) ??
          visibleOrderedUnits.slice(0, Math.max(0, curIdx)).find((u) => !nextReviewed.has(u.id));
        if (nextUnreviewed) {
          handleSelectUnit(nextUnreviewed.id);
        }
      }
    },
    [reviewedUnitIds, hideReviewed, selectedUnitId, visibleOrderedUnits, handleSelectUnit]
  );

  const handleMarkReviewedAndNext = useCallback(
    (unitId: string) => {
      const nextReviewed = new Set(reviewedUnitIds);
      nextReviewed.add(unitId);
      setReviewedUnitIds(nextReviewed);

      const curIdx = visibleOrderedUnits.findIndex((u) => u.id === unitId);
      const shouldVisit = (unit: AngularUnit) =>
        unit.id !== unitId && (showReviewQueue || !nextReviewed.has(unit.id));
      const nextUnreviewed =
        (curIdx >= 0
          ? visibleOrderedUnits.slice(curIdx + 1).find(shouldVisit)
          : undefined) ??
        visibleOrderedUnits.slice(0, curIdx >= 0 ? curIdx : undefined).find(shouldVisit);

      if (nextUnreviewed) {
        handleSelectUnit(nextUnreviewed.id);
      } else if (!pendingReviewFinding && requiredReviewUnits.every((unit) => nextReviewed.has(unit.id))) {
        notify('success', 'Đã xử lý hết', 'Dùng nút trên thanh tiêu đề để chốt kết quả review.');
      }
    },
    [reviewedUnitIds, visibleOrderedUnits, showReviewQueue, pendingReviewFinding, requiredReviewUnits, handleSelectUnit, notify]
  );

  // Cross-file & Cross-unit `n` / `p` finding navigation!
  const handleStepFinding = useCallback(
    (direction: 1 | -1) => {
      if (!activeRun || !selectedUnit) return;

      const curIdx = activeFileFindings.findIndex((f) => f.id === focusedFindingId);
      const nextInFileIdx = curIdx + direction;

      // 1. Stay inside current file if within bounds
      if (
        activeFileFindings.length > 0 &&
        curIdx >= 0 &&
        nextInFileIdx >= 0 &&
        nextInFileIdx < activeFileFindings.length
      ) {
        setFocusedFindingId(activeFileFindings[nextInFileIdx].id);
        return;
      }

      // 2. If no finding focused yet in current file, focus first/last
      if (activeFileFindings.length > 0 && curIdx < 0) {
        setFocusedFindingId(
          direction === 1
            ? activeFileFindings[0].id
            : activeFileFindings[activeFileFindings.length - 1].id
        );
        return;
      }

      // 3. Jump to next/previous file with matching findings inside the SAME unit
      const activeUnitFiles = effectiveSelectedUnit?.files ?? selectedUnit.files;
      const curFileIdx = activeUnitFiles.findIndex((f) => f.path === effectiveFilePath);
      const fileCount = activeUnitFiles.length;
      if (fileCount > 1 && curFileIdx >= 0) {
        const candidateFiles =
          direction === 1
            ? activeUnitFiles.slice(curFileIdx + 1)
            : [...activeUnitFiles.slice(0, curFileIdx)].reverse();

        for (const file of candidateFiles) {
          const matches = activeRun.findings
            .filter(
              (f) =>
                !f.shadow &&
                f.unitId === selectedUnit.id &&
                f.filePath === file.path &&
                matchesFilterTab(f, selectedCategories) &&
                matchesSeverityFilter(f, selectedSeverities)
            )
            .sort(sortFindingsDeterministic);
          if (matches.length > 0) {
            setSelectedFilePath(file.path);
            setFocusedFindingId(direction === 1 ? matches[0].id : matches[matches.length - 1].id);
            return;
          }
        }
      }

      // 4. Jump to next/previous unit in visibleOrderedUnits with findings (preferring pending)
      if (visibleOrderedUnits.length > 1 && selectedUnitIndex >= 0) {
        const orderedCandidates =
          direction === 1
            ? [
                ...visibleOrderedUnits.slice(selectedUnitIndex + 1),
                ...visibleOrderedUnits.slice(0, selectedUnitIndex)
              ]
            : [
                ...[...visibleOrderedUnits.slice(0, selectedUnitIndex)].reverse(),
                ...[...visibleOrderedUnits.slice(selectedUnitIndex + 1)].reverse()
              ];

        const activeChangedSet =
          onlyChangedSincePrevRun && changedFilesSincePrevSet.size > 0
            ? changedFilesSincePrevSet
            : null;

        const findUnitTarget = (requirePending: boolean) => {
          for (const candidateUnit of orderedCandidates) {
            const unitMatches = activeRun.findings.filter(
              (f) =>
                !f.shadow &&
                f.unitId === candidateUnit.id &&
                (!activeChangedSet || activeChangedSet.has(f.filePath)) &&
                matchesFilterTab(f, selectedCategories) &&
                matchesSeverityFilter(f, selectedSeverities) &&
                (!requirePending || f.decision === 'pending')
            );
            if (unitMatches.length === 0) continue;
            const smartFile =
              pickSmartFileForUnit(
                candidateUnit,
                activeRun.findings,
                selectedCategories,
                selectedSeverities,
                activeChangedSet
              ) ?? unitMatches[0].filePath;
            const fileMatches = activeRun.findings
              .filter(
                (f) =>
                  !f.shadow &&
                  f.unitId === candidateUnit.id &&
                  f.filePath === smartFile &&
                  matchesFilterTab(f, selectedCategories) &&
                  matchesSeverityFilter(f, selectedSeverities)
              )
              .sort(sortFindingsDeterministic);
            const chosen =
              (requirePending ? fileMatches.find((f) => f.decision === 'pending') : undefined) ??
              (direction === 1 ? fileMatches[0] : fileMatches[fileMatches.length - 1]);
            if (chosen) {
              setSelectedUnitId(candidateUnit.id);
              setSelectedFilePath(smartFile);
              setFocusedFindingId(chosen.id);
              notify('info', `Chuyển sang ${candidateUnit.name}`, smartFile, { durationMs: 2200 });
              return true;
            }
          }
          return false;
        };

        if (findUnitTarget(true) || findUnitTarget(false)) {
          return;
        }
      }

      // 5. Fallback wrap inside current file
      if (activeFileFindings.length > 0) {
        const wrapped =
          (curIdx + direction + activeFileFindings.length) % activeFileFindings.length;
        setFocusedFindingId(activeFileFindings[wrapped].id);
      }
    },
    [
      activeRun,
      selectedUnit,
      effectiveSelectedUnit,
      activeFileFindings,
      focusedFindingId,
      effectiveFilePath,
      selectedCategories,
      selectedSeverities,
      onlyChangedSincePrevRun,
      changedFilesSincePrevSet,
      visibleOrderedUnits,
      selectedUnitIndex,
      notify
    ]
  );

  // Single Finding Update with Per-Finding Queue, Out-of-Order Seq Guard, Live Health Score & Safe Undo Toast
  const handleUpdateFindingRef = useRef<
    (
      findingId: string,
      patch: {
        decision?: FindingDecision;
        editedMessage?: string;
        falsePositiveReason?: string;
        suppressionScope?: SuppressionScope;
      },
      options?: { silentUndo?: boolean }
    ) => Promise<void>
  >(async () => {});

  const handleUpdateFinding = useCallback(
    async (
      findingId: string,
      patch: {
        decision?: FindingDecision;
        editedMessage?: string;
        falsePositiveReason?: string;
        suppressionScope?: SuppressionScope;
      },
      options?: { silentUndo?: boolean }
    ) => {
      const currentRun = activeRunRef.current;
      if (!currentRun) return;
      const runId = currentRun.id;
      const existing = currentRun.findings.find((f) => f.id === findingId);
      const prevDecision = existing?.decision;

      // Increment per-finding & run-wide monotonic mutation counters so out-of-order HTTP responses
      // never overwrite newer triage decisions or desync healthScore/summary across concurrent edits.
      const seq = (findingMutationSeqRef.current.get(findingId) ?? 0) + 1;
      findingMutationSeqRef.current.set(findingId, seq);
      const mutationEpoch = ++runMutationEpochRef.current;

      if (patch.decision === 'false-positive') {
        lastFpMetaRef.current.set(findingId, {
          scope: patch.suppressionScope ?? 'repo',
          reason: patch.falsePositiveReason
        });
      }

      // Auto-advance focus to next pending finding when triaging a finding out of 'pending'
      if (patch.decision && patch.decision !== 'pending') {
        const curFindings = activeFileFindingsRef.current;
        const curIdx = curFindings.findIndex((f) => f.id === findingId);
        if (curIdx >= 0) {
          const nextPending =
            curFindings.slice(curIdx + 1).find((f) => f.decision === 'pending') ??
            curFindings.slice(0, curIdx).find((f) => f.decision === 'pending');
          if (nextPending) {
            focusedFindingIdRef.current = nextPending.id;
            setFocusedFindingId(nextPending.id);
          }
        }
      }

      // Optimistic update (including live Health Score recalculation!)
      setActiveRun((prev) => {
        if (!prev || prev.id !== runId) return prev;
        const nextFindings = prev.findings.map((f) =>
          f.id === findingId
            ? {
                ...f,
                decision: patch.decision ?? f.decision,
                editedMessage:
                  patch.editedMessage !== undefined ? patch.editedMessage : f.editedMessage
              }
            : f
        );
        const revCount = prev.units.filter(
          (u) => !(u.riskTier === 'noise' || u.files.every((file) => file.isNoise))
        ).length;
        return {
          ...prev,
          summary: recomputeRunSummaryLocal(prev.summary, nextFindings, revCount),
          findings: nextFindings
        };
      });

      const buildUndoPatch = (
        targetDecision: FindingDecision
      ): {
        decision: FindingDecision;
        suppressionScope?: SuppressionScope;
        falsePositiveReason?: string;
      } => {
        if (targetDecision === 'false-positive') {
          const savedMeta = lastFpMetaRef.current.get(findingId);
          return {
            decision: 'false-positive',
            suppressionScope: savedMeta?.scope ?? 'repo',
            ...(savedMeta?.reason ? { falsePositiveReason: savedMeta.reason } : {})
          };
        }
        return { decision: targetDecision };
      };

      // 5-second Undo toast for single-card Accept / Dismiss triage (preserves scope: "repo" on FP rollback!)
      if (
        !options?.silentUndo &&
        prevDecision &&
        patch.decision &&
        patch.decision !== prevDecision &&
        (patch.decision === 'accepted' || patch.decision === 'dismissed')
      ) {
        notify(
          'info',
          patch.decision === 'accepted' ? 'Đã chấp nhận nhận xét' : 'Đã bỏ qua nhận xét',
          existing?.title,
          {
            durationMs: 5000,
            replaceKey: 'triage-decision',
            action: {
              label: 'Hoàn tác',
              onClick: () => {
                if (activeRunRef.current?.id !== runId) return;
                void handleUpdateFindingRef.current(
                  findingId,
                  buildUndoPatch(prevDecision),
                  { silentUndo: true }
                );
              }
            }
          }
        );
      }

      // Serialize server PATCHes per findingId so rapid a/d cannot commit out-of-order in SQLite
      const prevTail = findingMutationQueueRef.current.get(findingId) ?? Promise.resolve();
      const task = prevTail
        .catch(() => {})
        .then(async () => {
          try {
            const rawUpdated = await apiClient.updateFinding(runId, findingId, patch);
            const { summary: returnedSummary, ...updatedFinding } = rawUpdated;
            apiClient.invalidateRunCaches(runId);
            setWalkthroughBundle(null);

            // Out-of-order guard: ignore stale response if user already triggered a newer mutation
            if (findingMutationSeqRef.current.get(findingId) !== seq) return;

            setActiveRun((prev) => {
              if (!prev || prev.id !== runId) return prev;
              const nextFindings = prev.findings.map((f) =>
                f.id === findingId ? (updatedFinding as Finding) : f
              );
              const revCount = prev.units.filter(
                (u) => !(u.riskTier === 'noise' || u.files.every((file) => file.isNoise))
              ).length;
              const summaryIsFresh = runMutationEpochRef.current === mutationEpoch;
              return {
                ...prev,
                summary:
                  summaryIsFresh && returnedSummary
                    ? returnedSummary
                    : recomputeRunSummaryLocal(prev.summary, nextFindings, revCount),
                findings: nextFindings
              };
            });
            if (patch.decision === 'false-positive' && !options?.silentUndo) {
              const isFolderSuppression = patch.suppressionScope === 'folder';
              const suppressedRuleLabel = existing?.ruleId?.trim();
              notify(
                'info',
                isFolderSuppression
                  ? suppressedRuleLabel
                    ? `Đã tắt rule “${suppressedRuleLabel}” cho thư mục`
                    : 'Đã tắt rule cho thư mục'
                  : 'Đã ghi nhận Báo sai (False Positive)',
                isFolderSuppression
                  ? 'PrismReview sẽ bỏ qua rule này trong thư mục của file từ các lần quét sau.'
                  : 'PrismReview sẽ lọc bỏ mẫu tương tự trong các lần quét sau.',
                prevDecision && prevDecision !== 'false-positive'
                  ? {
                      durationMs: 6000,
                      action: {
                        label: 'Hoàn tác',
                        onClick: () => {
                          if (activeRunRef.current?.id !== runId) return;
                          void handleUpdateFindingRef.current(
                            findingId,
                            buildUndoPatch(prevDecision),
                            { silentUndo: true }
                          );
                        }
                      }
                    }
                  : undefined
              );
            }
          } catch (err) {
            if (findingMutationSeqRef.current.get(findingId) === seq && existing) {
              setActiveRun((prev) => {
                if (!prev || prev.id !== runId) return prev;
                const nextFindings = prev.findings.map((f) =>
                  f.id === findingId ? existing : f
                );
                const revCount = prev.units.filter(
                  (u) => !(u.riskTier === 'noise' || u.files.every((file) => file.isNoise))
                ).length;
                return {
                  ...prev,
                  summary: recomputeRunSummaryLocal(prev.summary, nextFindings, revCount),
                  findings: nextFindings
                };
              });
            }
            notify(
              'error',
              'Không thể lưu trạng thái nhận xét',
              err instanceof Error ? err.message : undefined
            );
          }
        });

      findingMutationQueueRef.current.set(findingId, task);
      await task;
    },
    [notify]
  );
  handleUpdateFindingRef.current = handleUpdateFinding;

  // FEATURE 1: Create & Delete Manual Human Inline Comments
  const handleCreateManualFinding = useCallback(
    async (req: CreateManualFindingRequest) => {
      if (!activeRun) return;
      const runId = activeRun.id;
      try {
        const mutationEpoch = ++runMutationEpochRef.current;
        const res = await apiClient.createManualFinding(runId, req);
        apiClient.invalidateRunCaches(runId);
        setWalkthroughBundle(null);
        setActiveRun((prev) => {
          if (!prev || prev.id !== runId) return prev;
          const targetUnit = prev.units.find((u) => u.id === req.unitId);
          const nextUnits = prev.units.map((u) =>
            u.id === req.unitId
              ? {
                  ...u,
                  findingCounts: {
                    ...u.findingCounts,
                    ai: u.findingCounts.ai + 1,
                    total: u.findingCounts.total + 1
                  }
                }
              : u
          );
          const nextClusters = targetUnit
            ? prev.clusters.map((c) =>
                c.name === targetUnit.featureCluster
                  ? { ...c, findingCount: c.findingCount + 1 }
                  : c
              )
            : prev.clusters;
          const nextFindings = [...prev.findings, res.finding];
          const revCount = nextUnits.filter(
            (u) => !(u.riskTier === 'noise' || u.files.every((file) => file.isNoise))
          ).length;
          return {
            ...prev,
            summary:
              runMutationEpochRef.current === mutationEpoch
                ? res.summary
                : recomputeRunSummaryLocal(prev.summary, nextFindings, revCount),
            units: nextUnits,
            clusters: nextClusters,
            findings: nextFindings
          };
        });
        if (activeRunIdRef.current === runId) {
          setFocusedFindingId(res.finding.id);
        }
        notify('success', 'Đã thêm nhận xét thủ công (Đã chấp nhận)', `${req.filePath}:${req.line}`);
      } catch (err) {
        notify(
          'error',
          'Không thể lưu nhận xét thủ công',
          err instanceof Error ? err.message : undefined
        );
        throw err;
      }
    },
    [activeRun, notify]
  );

  const handleDeleteManualFinding = useCallback(
    async (findingId: string) => {
      if (!activeRun) return;
      const runId = activeRun.id;
      const target = activeRun.findings.find((f) => f.id === findingId);
      try {
        const mutationEpoch = ++runMutationEpochRef.current;
        const res = await apiClient.deleteManualFinding(runId, findingId);
        apiClient.invalidateRunCaches(runId);
        setWalkthroughBundle(null);
        setActiveRun((prev) => {
          if (!prev || prev.id !== runId) return prev;
          const targetUnit = target ? prev.units.find((u) => u.id === target.unitId) : undefined;
          const nextUnits = target
            ? prev.units.map((u) =>
                u.id === target.unitId
                  ? {
                      ...u,
                      findingCounts: {
                        ...u.findingCounts,
                        ai: Math.max(0, u.findingCounts.ai - 1),
                        total: Math.max(0, u.findingCounts.total - 1)
                      }
                    }
                  : u
              )
            : prev.units;
          const nextClusters = targetUnit
            ? prev.clusters.map((c) =>
                c.name === targetUnit.featureCluster
                  ? { ...c, findingCount: Math.max(0, c.findingCount - 1) }
                  : c
              )
            : prev.clusters;
          const nextFindings = prev.findings.filter((f) => f.id !== findingId);
          const revCount = nextUnits.filter(
            (u) => !(u.riskTier === 'noise' || u.files.every((file) => file.isNoise))
          ).length;
          return {
            ...prev,
            summary:
              runMutationEpochRef.current === mutationEpoch
                ? res.summary
                : recomputeRunSummaryLocal(prev.summary, nextFindings, revCount),
            units: nextUnits,
            clusters: nextClusters,
            findings: nextFindings
          };
        });
        notify('info', 'Đã xóa nhận xét thủ công');
      } catch (err) {
        notify(
          'error',
          'Không thể xóa nhận xét',
          err instanceof Error ? err.message : undefined
        );
      }
    },
    [activeRun, notify]
  );

  // FEATURE 2: On-Demand AI Deep-Dive per Unit (`✨ Soi AI`)
  const handleReviewUnitWithAi = useCallback(
    async (
      unitId: string,
      chosenProvider: 'claude-cli' | 'codex-cli' | 'both',
      customFocus?: string
    ) => {
      if (!activeRun || aiReviewingTarget) return;
      const runId = activeRun.id;
      const targetUnit = activeRun.units.find((u) => u.id === unitId);
      const startEpoch = runMutationEpochRef.current;
      const seqSnapshot = new Map(findingMutationSeqRef.current);
      setAiReviewingTarget({ runId, unitId });
      try {
        const res = (await apiClient.reviewUnitWithAi(runId, unitId, {
          provider: chosenProvider,
          customFocus: customFocus?.trim() || undefined
        })) as UnitAiReviewResponse & {
          status?: 'completed' | 'partial' | 'failed' | 'paused-rate-limit';
          errors?: string[];
          rateLimitError?: string;
          failedBatches?: number;
        };
        apiClient.invalidateRunCaches(runId);
        setWalkthroughBundle(null);
        setActiveRun((prev) => {
          if (!prev || prev.id !== runId) return prev;
          const addedCount = res.addedFindings.filter((f) => !f.shadow).length;
          const prevById = new Map(prev.findings.map((f) => [f.id, f]));
          const resIds = new Set<string>();
          let preservedLocalTriage = false;
          const mergedFindings = res.findings.map((rf) => {
            resIds.add(rf.id);
            const prevFinding = prevById.get(rf.id);
            if (
              prevFinding &&
              findingMutationSeqRef.current.get(rf.id) !== seqSnapshot.get(rf.id)
            ) {
              preservedLocalTriage = true;
              return prevFinding;
            }
            return rf;
          });
          // Preserve any manual comments added while Unit AI review was in flight
          for (const pf of prev.findings) {
            if (!resIds.has(pf.id) && pf.source === 'human') {
              preservedLocalTriage = true;
              mergedFindings.push(pf);
            }
          }
          const nextUnits = prev.units.map((u) =>
            u.id === unitId
              ? {
                  ...u,
                  findingCounts: {
                    ...u.findingCounts,
                    ai: u.findingCounts.ai + addedCount,
                    total: u.findingCounts.total + addedCount
                  }
                }
              : u
          );
          const nextClusters =
            targetUnit && addedCount > 0
              ? prev.clusters.map((c) =>
                  c.name === targetUnit.featureCluster
                    ? { ...c, findingCount: c.findingCount + addedCount }
                    : c
                )
              : prev.clusters;
          const revCount = nextUnits.filter(
            (u) => !(u.riskTier === 'noise' || u.files.every((file) => file.isNoise))
          ).length;
          const summaryIsFresh =
            !preservedLocalTriage && runMutationEpochRef.current === startEpoch;
          return {
            ...prev,
            summary: summaryIsFresh
              ? res.summary
              : recomputeRunSummaryLocal(res.summary, mergedFindings, revCount),
            units: nextUnits,
            clusters: nextClusters,
            findings: mergedFindings,
            ...(res.runAiUsage ? { aiUsage: res.runAiUsage } : {})
          };
        });
        void refreshAiBudgetStatus();

        const usageTag = res.aiUsage
          ? res.aiUsage.cachedUnits > 0 && res.aiUsage.inputTokens + res.aiUsage.outputTokens === 0
            ? ' · Cache Hit (0 tok)'
            : ` · ${formatCompactTokens(res.aiUsage.inputTokens + res.aiUsage.outputTokens)} tok (${formatUsd(res.aiUsage.costUsd)})`
          : '';

        const aiFailureReason =
          res.rateLimitError ||
          (Array.isArray(res.errors) && res.errors.length > 0 ? res.errors[0] : undefined);
        const aiFailedCompletely =
          res.status === 'failed' ||
          res.status === 'paused-rate-limit' ||
          Boolean(res.rateLimitError) ||
          (typeof res.failedBatches === 'number' &&
            res.failedBatches > 0 &&
            res.addedFindings.length === 0 &&
            (res.aiUsage?.cachedUnits ?? 0) === 0);

        if (res.aiUsage?.budgetNotice) {
          notify(
            'info',
            `Soi AI dừng do Hạn mức trên ${targetUnit?.name ?? 'Unit'}`,
            res.aiUsage.budgetNotice
          );
        } else if (aiFailedCompletely) {
          notify(
            'error',
            res.status === 'paused-rate-limit' || res.rateLimitError
              ? `Soi AI chạm giới hạn (Rate Limit) trên ${targetUnit?.name ?? 'Unit'}`
              : `Soi AI gặp lỗi trên ${targetUnit?.name ?? 'Unit'}`,
            aiFailureReason ?? 'CLI AI thoát lỗi hoặc timeout. Vui lòng kiểm tra trạng thái đăng nhập CLI.'
          );
        } else if (res.addedFindings.length > 0) {
          const firstAdded = res.addedFindings[0];
          // Do not hijack file/focus if user already switched run or navigated away to another unit
          if (activeRunIdRef.current === runId && selectedUnitIdRef.current === unitId) {
            setSelectedFilePath(firstAdded.filePath);
            setFocusedFindingId(firstAdded.id);
          }
          notify(
            'success',
            `Soi AI hoàn tất trên ${targetUnit?.name ?? 'Unit'}`,
            `Phát hiện thêm ${res.addedFindings.length} vấn đề mới${usageTag}.`
          );
        } else {
          notify(
            'info',
            `Soi AI hoàn tất trên ${targetUnit?.name ?? 'Unit'}`,
            `Không phát hiện thêm vấn đề logic hay bảo mật mới${usageTag}.`
          );
        }
      } catch (err) {
        notify(
          'error',
          'Soi AI trên Unit thất bại',
          err instanceof Error ? err.message : undefined
        );
      } finally {
        setAiReviewingTarget(null);
      }
    },
    [activeRun, aiReviewingTarget, notify, refreshAiBudgetStatus]
  );

  // Unified Single-Request Bulk Triage with Seq Guard + 6-Second Safe Undo Toast
  const runBatchDecision = useCallback(
    async (
      targets: Finding[],
      decision: FindingDecision,
      successTitle: string,
      successDescription?: string
    ) => {
      if (!activeRun || targets.length === 0) return;
      const runId = activeRun.id;
      const undoSnapshot: BatchFindingUpdateItem[] = targets.map((t) => ({
        findingId: t.id,
        decision: t.decision
      }));
      const updates: BatchFindingUpdateItem[] = targets.map((t) => ({
        findingId: t.id,
        decision
      }));
      const targetIds = new Set(targets.map((t) => t.id));

      // Bump findingMutationSeqRef & runMutationEpochRef so in-flight single PATCHes cannot overwrite batch
      const batchSeqById = new Map<string, number>();
      for (const id of targetIds) {
        const nextSeq = (findingMutationSeqRef.current.get(id) ?? 0) + 1;
        findingMutationSeqRef.current.set(id, nextSeq);
        batchSeqById.set(id, nextSeq);
      }
      const mutationEpoch = ++runMutationEpochRef.current;

      setBatchBusy(true);
      setActiveRun((prev) => {
        if (!prev || prev.id !== runId) return prev;
        const nextFindings = prev.findings.map((f) =>
          targetIds.has(f.id) ? { ...f, decision } : f
        );
        const revCount = prev.units.filter(
          (u) => !(u.riskTier === 'noise' || u.files.every((file) => file.isNoise))
        ).length;
        return {
          ...prev,
          summary: recomputeRunSummaryLocal(prev.summary, nextFindings, revCount),
          findings: nextFindings
        };
      });

      if (decision !== 'pending' && focusedFindingId && targetIds.has(focusedFindingId)) {
        const curIdx = activeFileFindings.findIndex((f) => f.id === focusedFindingId);
        const nextPending =
          (curIdx >= 0
            ? activeFileFindings
                .slice(curIdx + 1)
                .find((f) => !targetIds.has(f.id) && f.decision === 'pending')
            : undefined) ??
          activeFileFindings.find((f) => !targetIds.has(f.id) && f.decision === 'pending');
        if (nextPending) {
          setFocusedFindingId(nextPending.id);
        }
      }

      try {
        const res = await apiClient.batchUpdateFindings(runId, updates);
        apiClient.invalidateRunCaches(runId);
        setWalkthroughBundle(null);
        const updatedMap = new Map(res.updated.map((u) => [u.id, u]));
        setActiveRun((prev) => {
          if (!prev || prev.id !== runId) return prev;
          let skippedAny = false;
          const nextFindings = prev.findings.map((f) => {
            const expectedSeq = batchSeqById.get(f.id);
            if (expectedSeq !== undefined && findingMutationSeqRef.current.get(f.id) !== expectedSeq) {
              skippedAny = true;
              return f;
            }
            return updatedMap.get(f.id) ?? f;
          });
          const revCount = prev.units.filter(
            (u) => !(u.riskTier === 'noise' || u.files.every((file) => file.isNoise))
          ).length;
          return {
            ...prev,
            summary:
              skippedAny || runMutationEpochRef.current !== mutationEpoch
                ? recomputeRunSummaryLocal(res.summary, nextFindings, revCount)
                : res.summary,
            findings: nextFindings
          };
        });

        notify('success', successTitle, successDescription, {
          durationMs: 6000,
          action: {
            label: 'Hoàn tác',
            onClick: () => {
              if (activeRunRef.current?.id !== runId) return;
              void (async () => {
                // Bump seq & run epoch for every reverted findingId as well
                const undoSeqById = new Map<string, number>();
                for (const item of undoSnapshot) {
                  const nextSeq = (findingMutationSeqRef.current.get(item.findingId) ?? 0) + 1;
                  findingMutationSeqRef.current.set(item.findingId, nextSeq);
                  undoSeqById.set(item.findingId, nextSeq);
                }
                const undoEpoch = ++runMutationEpochRef.current;
                setBatchBusy(true);
                try {
                  const undoRes = await apiClient.batchUpdateFindings(runId, undoSnapshot);
                  apiClient.invalidateRunCaches(runId);
                  setWalkthroughBundle(null);
                  const revertedMap = new Map(undoRes.updated.map((u) => [u.id, u]));
                  setActiveRun((prev) => {
                    if (!prev || prev.id !== runId) return prev;
                    let skippedUndo = false;
                    const nextFindings = prev.findings.map((f) => {
                      const exp = undoSeqById.get(f.id);
                      if (exp !== undefined && findingMutationSeqRef.current.get(f.id) !== exp) {
                        skippedUndo = true;
                        return f;
                      }
                      return revertedMap.get(f.id) ?? f;
                    });
                    const revCount = prev.units.filter(
                      (u) => !(u.riskTier === 'noise' || u.files.every((file) => file.isNoise))
                    ).length;
                    return {
                      ...prev,
                      summary:
                        skippedUndo || runMutationEpochRef.current !== undoEpoch
                          ? recomputeRunSummaryLocal(undoRes.summary, nextFindings, revCount)
                          : undoRes.summary,
                      findings: nextFindings
                    };
                  });
                  notify('info', `Đã hoàn tác ${undoSnapshot.length} nhận xét`);
                } catch (undoErr) {
                  notify(
                    'error',
                    'Hoàn tác thất bại',
                    undoErr instanceof Error ? undoErr.message : undefined
                  );
                } finally {
                  setBatchBusy(false);
                }
              })();
            }
          }
        });
      } catch (err) {
        const revertMap = new Map(undoSnapshot.map((u) => [u.findingId, u.decision!]));
        setActiveRun((prev) => {
          if (!prev || prev.id !== runId) return prev;
          const nextFindings = prev.findings.map((f) => {
            const expectedSeq = batchSeqById.get(f.id);
            if (expectedSeq !== undefined && findingMutationSeqRef.current.get(f.id) !== expectedSeq) {
              return f;
            }
            return revertMap.has(f.id) ? { ...f, decision: revertMap.get(f.id)! } : f;
          });
          const revCount = prev.units.filter(
            (u) => !(u.riskTier === 'noise' || u.files.every((file) => file.isNoise))
          ).length;
          return {
            ...prev,
            summary: recomputeRunSummaryLocal(prev.summary, nextFindings, revCount),
            findings: nextFindings
          };
        });
        notify(
          'error',
          'Cập nhật hàng loạt thất bại',
          err instanceof Error ? err.message : undefined
        );
      } finally {
        setBatchBusy(false);
      }
    },
    [activeRun, activeFileFindings, focusedFindingId, notify]
  );

  const handleAcceptAllAstHigh = useCallback(() => {
    if (!activeRun) return;
    const targets = activeRun.findings.filter(
      (f) =>
        !f.shadow &&
        f.decision === 'pending' &&
        isVerifiedAst100Finding(f) &&
        (classifyFindingTab(f) === 'ast' || f.category === 'security') &&
        (f.severity === 'critical' || f.severity === 'high') &&
        (!onlyChangedSincePrevRun ||
          changedFilesSincePrevSet.size === 0 ||
          changedFilesSincePrevSet.has(f.filePath))
    );
    if (targets.length === 0) {
      notify('info', 'Không còn lỗi AST 100% Critical/High nào đang chờ chấp nhận.');
      return;
    }
    void runBatchDecision(
      targets,
      'accepted',
      `Đã chấp nhận nhanh ${targets.length} lỗi cứng AST 100%`,
      'Sẵn sàng đẩy lên GitHub hoặc xuất Fix Prompt.'
    );
  }, [activeRun, onlyChangedSincePrevRun, changedFilesSincePrevSet, notify, runBatchDecision]);

  const handleAcceptTabPending = useCallback(
    (categories: ReviewCategoryFilter[]) => {
      if (!activeRun || (categories.length === 0 && selectedSeverities.length === 0)) return;
      const targets = activeRun.findings.filter(
        (f) =>
          !f.shadow &&
          f.decision === 'pending' &&
          matchesFilterTab(f, categories) &&
          matchesSeverityFilter(f, selectedSeverities) &&
          (!onlyChangedSincePrevRun ||
            changedFilesSincePrevSet.size === 0 ||
            changedFilesSincePrevSet.has(f.filePath)) &&
          (!bulkVisibleUnitIds || bulkVisibleUnitIds.has(f.unitId))
      );
      if (targets.length === 0) return;
      void runBatchDecision(
        targets,
        'accepted',
        `Đã chấp nhận ${targets.length} lỗi đang chờ theo bộ lọc`,
        'Bấm Hoàn tác nếu cần khôi phục lại trạng thái trước đó.'
      );
    },
    [
      activeRun,
      selectedSeverities,
      onlyChangedSincePrevRun,
      changedFilesSincePrevSet,
      bulkVisibleUnitIds,
      runBatchDecision
    ]
  );

  const handleDismissTabPending = useCallback(
    (categories: ReviewCategoryFilter[]) => {
      if (!activeRun || (categories.length === 0 && selectedSeverities.length === 0)) return;
      const targets = activeRun.findings.filter(
        (f) =>
          !f.shadow &&
          f.decision === 'pending' &&
          matchesFilterTab(f, categories) &&
          matchesSeverityFilter(f, selectedSeverities) &&
          (!onlyChangedSincePrevRun ||
            changedFilesSincePrevSet.size === 0 ||
            changedFilesSincePrevSet.has(f.filePath)) &&
          (!bulkVisibleUnitIds || bulkVisibleUnitIds.has(f.unitId))
      );
      if (targets.length === 0) return;
      void runBatchDecision(
        targets,
        'dismissed',
        `Đã bỏ qua ${targets.length} lỗi đang chờ theo bộ lọc`,
        'Bấm Hoàn tác nếu cần khôi phục lại trạng thái trước đó.'
      );
    },
    [
      activeRun,
      selectedSeverities,
      onlyChangedSincePrevRun,
      changedFilesSincePrevSet,
      bulkVisibleUnitIds,
      runBatchDecision
    ]
  );

  const handleAcceptFilePending = useCallback(
    (filePath: string) => {
      if (!activeRun) return;
      const targets = activeRun.findings.filter(
        (f) =>
          !f.shadow &&
          f.filePath === filePath &&
          f.decision === 'pending' &&
          matchesFilterTab(f, selectedCategories) &&
          matchesSeverityFilter(f, selectedSeverities)
      );
      if (targets.length === 0) return;
      void runBatchDecision(
        targets,
        'accepted',
        `Đã chấp nhận ${targets.length} lỗi trong file`,
        filePath
      );
    },
    [activeRun, selectedCategories, selectedSeverities, runBatchDecision]
  );

  const handleDismissFilePending = useCallback(
    (filePath: string) => {
      if (!activeRun) return;
      const targets = activeRun.findings.filter(
        (f) =>
          !f.shadow &&
          f.filePath === filePath &&
          f.decision === 'pending' &&
          matchesFilterTab(f, selectedCategories) &&
          matchesSeverityFilter(f, selectedSeverities)
      );
      if (targets.length === 0) return;
      void runBatchDecision(
        targets,
        'dismissed',
        `Đã bỏ qua ${targets.length} lỗi trong file`,
        filePath
      );
    },
    [activeRun, selectedCategories, selectedSeverities, runBatchDecision]
  );

  const handleBatchUpdateRule = useCallback(
    (ruleId: string, decision: FindingDecision) => {
      if (!activeRun) return;
      const targets = activeRun.findings.filter(
        (f) => !f.shadow && f.ruleId === ruleId && f.decision === 'pending'
      );
      if (targets.length === 0) return;
      const verb = decision === 'accepted' ? 'Đã chấp nhận' : 'Đã bỏ qua';
      void runBatchDecision(
        targets,
        decision,
        `${verb} ${targets.length} lỗi rule ${ruleId}`,
        'Áp dụng cho toàn bộ PR trong 1 thao tác.'
      );
    },
    [activeRun, runBatchDecision]
  );

  const handleJumpToFile = useCallback(
    (filePath: string, findingId?: string, line?: number) => {
      if (!activeRun) return;
      const normTarget = normalizeFilePath(filePath);
      const targetUnit = activeRun.units.find((u) =>
        u.files.some((f) => normalizeFilePath(f.path) === normTarget)
      );
      if (!targetUnit) return;
      const exactFile =
        targetUnit.files.find((f) => normalizeFilePath(f.path) === normTarget)?.path ?? filePath;

      if (findingId) {
        const targetFinding = activeRun.findings.find((f) => f.id === findingId);
        if (targetFinding) {
          if (!matchesFilterTab(targetFinding, selectedCategories)) {
            setSelectedCategories([]);
          }
          if (!matchesSeverityFilter(targetFinding, selectedSeverities)) {
            setSelectedSeverities([]);
          }
        }
      }

      handleNavigateToUnit(targetUnit.id, exactFile);
      if (findingId) {
        // Set AFTER handleNavigateToUnit (whose handleSelectUnit clears focusedFindingId)
        setFocusedFindingId(findingId);
      }
      if (
        onlyChangedSincePrevRun &&
        changedFilesSincePrevSet.size > 0 &&
        !changedFilesSincePrevSet.has(exactFile)
      ) {
        setOnlyChangedSincePrevRun(false);
      }

      if (line && line > 0) {
        setHighlightLineRequest({ filePath: exactFile, line, seq: Date.now() });
      }
    },
    [
      activeRun,
      selectedCategories,
      selectedSeverities,
      onlyChangedSincePrevRun,
      changedFilesSincePrevSet,
      handleNavigateToUnit
    ]
  );

  const handleJumpToDiffLine = useCallback(
    (unitId: string, filePath: string, line: number, side?: 'LEFT' | 'RIGHT') => {
      handleNavigateToUnit(unitId, filePath);
      setFocusMode(false);
      setHighlightLineRequest({ filePath, line: Math.max(1, line), side, seq: Date.now() });
    },
    [handleNavigateToUnit]
  );

  const handleSelectClusterFromBriefing = useCallback(
    (clusterName: string) => {
      setWorkspacePage('review');
      if (cockpitTier === 'narrow') {
        setOverlayPane('sidebar');
      } else {
        setShowSidebar(true);
      }
      setGroupMode('cluster');
      setSidebarSearch(clusterName);
    },
    [cockpitTier]
  );

  const handlePeekFile = useCallback(
    (filePath: string, line: number, title?: string, subtitle?: string) => {
      setCodePeek({ open: true, filePath, line: Math.max(1, line), title, subtitle });
    },
    []
  );

  const handleOpenBlastRadius = useCallback(() => {
    setInspectorTab('blast');
    if (cockpitTier === 'wide') {
      setShowInspector(true);
    } else {
      setOverlayPane('inspector');
    }
  }, [cockpitTier]);

  const handleCreateRuleFromFinding = useCallback((finding: Finding) => {
    setRuleStudioDraft({
      prompt: `Phát hiện và cảnh báo: ${finding.title}. ${finding.message}`,
      sample: finding.codeSnippet ?? finding.suggestion ?? ''
    });
    setRuleStudioOpen(true);
  }, []);

  const handleCopySuccess = useCallback(
    (label: string) => {
      notify('success', label);
    },
    [notify]
  );

  const handleUnacceptFinding = useCallback(
    (id: string) => {
      void handleUpdateFinding(id, { decision: 'pending' }, { silentUndo: true });
    },
    [handleUpdateFinding]
  );

  const handleOpenExport = useCallback((tab: 'github' | 'prompt') => {
    setExportModal({ open: true, tab });
  }, []);

  const handleToggleTheme = useCallback(() => {
    setTheme((t) => (t === 'dark' ? 'light' : 'dark'));
  }, []);

  const handleToggleSidebar = useCallback(() => {
    if (cockpitTier === 'narrow') {
      setOverlayPane((prev) => (prev === 'sidebar' ? 'none' : 'sidebar'));
      return;
    }
    setShowSidebar((v) => !v);
  }, [cockpitTier]);

  const handleToggleInspector = useCallback(() => {
    if (cockpitTier !== 'wide') {
      setOverlayPane((prev) => (prev === 'inspector' ? 'none' : 'inspector'));
      return;
    }
    setShowInspector((v) => !v);
  }, [cockpitTier]);

  const handleToggleZenMode = useCallback(() => {
    if (!zenMode) {
      preZenPanesRef.current = {
        sidebar: showSidebar,
        inspector: showInspector
      };
      setShowSidebar(false);
      setShowInspector(false);
      setOverlayPane('none');
      setZenMode(true);
    } else {
      const prev = preZenPanesRef.current;
      setShowSidebar(prev.sidebar || !prev.inspector);
      setShowInspector(prev.inspector);
      setZenMode(false);
    }
  }, [zenMode, showSidebar, showInspector]);

  // Auto-exit Zen mode when the user manually re-opens Sidebar or Inspector
  useEffect(() => {
    if (zenMode && (showSidebar || showInspector || overlayPane !== 'none')) {
      setZenMode(false);
    }
  }, [zenMode, showSidebar, showInspector, overlayPane]);

  const handleChangeSelectedStatuses = useCallback((next: SidebarStatusKey[]) => {
    const normalized = normalizeSidebarStatuses(next);
    setShowReviewQueue(false);
    setSelectedStatuses(normalized);
    if (normalized.length === 1 && normalized[0] === 'clean') {
      setSelectedSeverities([]);
      setSelectedCategories([]);
    }
  }, []);

  const handleChangeSelectedSeverities = useCallback((next: FindingSeverity[]) => {
    setSelectedSeverities(next);
    if (next.length > 0) {
      setSelectedStatuses((cur) =>
        cur.length === 1 && cur[0] === 'clean' ? WITH_FINDINGS_STATUS_PRESET : cur
      );
    }
  }, []);

  const handleToggleHideReviewed = useCallback(() => {
    setShowReviewQueue(false);
    setHideReviewed((v) => !v);
  }, []);

  const handleResetSidebarFilters = useCallback(() => {
    setShowReviewQueue(false);
    setSidebarSearch('');
    setSelectedCategories([]);
    setSelectedStatuses([]);
    setSelectedSeverities([]);
    setHideReviewed(false);
    setOnlyChangedSincePrevRun(false);
  }, []);

  const handleToggleReviewQueue = useCallback(() => {
    handleResetSidebarFilters();
    if (showReviewQueue) return;
    setShowReviewQueue(true);
    if (cockpitTier === 'narrow') setOverlayPane('sidebar');
    else setShowSidebar(true);
  }, [showReviewQueue, cockpitTier, handleResetSidebarFilters]);

  const handleToggleOnlyChangedSincePrevRun = useCallback(() => {
    setOnlyChangedSincePrevRun((v) => !v);
  }, []);

  const handleToggleFocusMode = useCallback(() => {
    setFocusMode((v) => !v);
  }, []);

  const handleToggleCardsCollapsed = useCallback(() => {
    setCardsCollapsed((v) => !v);
  }, []);

  const handleToggleDiffViewMode = useCallback(() => {
    setDiffViewMode((m) => (m === 'unified' ? 'split' : 'unified'));
  }, []);

  const handleSelectWorkspacePage = useCallback((page: WorkspacePage) => {
    if (page === 'verification') {
      setVerificationMounted(true);
    }
    setWorkspacePage(page);
  }, []);

  const handleOpenBriefingOverview = useCallback(() => {
    setBriefingInitialTab('overview');
    setWorkspacePage('briefing');
  }, []);

  const completionRunId = activeRun?.id;
  const githubCompletion = activeRun?.pr.source === 'github-pr' && Boolean(activeRun.pr.number);
  const checkedTarget = completionTarget?.runId === completionRunId ? completionTarget?.target : null;
  const remoteChanged = checkedTarget?.status === 'stale';
  const hasNewReviewChanges = remoteChanged || Boolean(
    repoUpdateNotice && (!githubCompletion || repoUpdateNotice.kind === 'new-commit')
  );
  const unreviewedCount = reviewableUnits.length - reviewedCount;
  const completionReceipt = activeRun?.reviewCompletion;
  const readyToConclude = activeRun?.status === 'completed' && !needsReview;
  const approvalBlocker = useMemo(
    () => activeRun && readyToConclude && acceptedCount === 0 && !completionReceipt
      ? evaluateMergeReadiness(activeRun).checks.find((check) => check.blocking && !check.passed)
      : undefined,
    [activeRun, readyToConclude, acceptedCount, completionReceipt]
  );
  const canCompleteLocally = !githubCompletion || checkedTarget?.status === 'local-only';
  const completionMode: ReviewCompletionMode = canCompleteLocally
    ? 'local'
    : acceptedCount > 0 ? 'request-changes' : 'approve';
  const blockedApproval = completionMode === 'approve' && approvalBlocker;
  const completionBusy = completingRunId === completionRunId && Boolean(completionRunId);
  const completionOpen = Boolean(
    activeRun && completionDialog === completionRunId && !completionReceipt && !hasNewReviewChanges
  );
  const completionActionLabel = completionMode === 'approve' ? 'Duyệt trên GitHub'
    : completionMode === 'request-changes' ? 'Gửi lên GitHub' : 'Lưu kết quả';

  const handleMarkAllViewed = () => {
    if (!activeRun || completionInFlight.current) return;
    const ids = new Set(reviewableUnits.filter((unit) => !reviewedUnitIds.has(unit.id)).map((unit) => unit.id));
    if (ids.size === 0) return;
    const runId = activeRun.id;
    const session = runSessionSeqRef.current;
    bulkViewedUndoRef.current = ids;
    setReviewedUnitIds((current) => new Set([...current, ...ids]));
    notify('success', `Đã đánh dấu xem tất cả (${ids.size} nhóm)`, undefined, {
      replaceKey: 'bulk-mark-viewed',
      action: {
        label: 'Hoàn tác',
        onClick: () => {
          if (completionInFlight.current || activeRunIdRef.current !== runId || runSessionSeqRef.current !== session ||
              bulkViewedUndoRef.current !== ids) return;
          bulkViewedUndoRef.current = null;
          setReviewedUnitIds((current) => new Set([...current].filter((id) => !ids.has(id))));
        }
      }
    });
  };

  const refreshCompletionTarget = useCallback(async (runId: string) => {
    const request = Symbol();
    completionTargetRequest.current = request;
    let target: ReviewCompletionTarget;
    try {
      target = await apiClient.getReviewCompletionTarget(runId);
    } catch {
      target = { status: 'unavailable', message: 'Chưa kiểm tra được trạng thái GitHub. Hãy thử lại.' };
    }
    if (completionTargetRequest.current === request && activeRunIdRef.current === runId) {
      setCompletionTarget({ runId, target });
      if (target.status === 'stale') setCompletionDialog(null);
    }
  }, []);

  const monitoredHead = activeRun?.headCommitSha;
  const monitorGithub = githubCompletion && activeRun?.status === 'completed' && engineConnected;
  useEffect(() => {
    if (!completionRunId || !monitorGithub) return;
    const refresh = () => {
      if (document.visibilityState === 'visible') void refreshCompletionTarget(completionRunId);
    };
    refresh();
    const timer = window.setInterval(refresh, 60_000);
    window.addEventListener('focus', refresh);
    return () => {
      completionTargetRequest.current = null;
      window.clearInterval(timer);
      window.removeEventListener('focus', refresh);
    };
  }, [completionRunId, monitoredHead, monitorGithub, refreshCompletionTarget]);

  const handleCompleteReview = async () => {
    if (!activeRun || !readyToConclude || hasNewReviewChanges || completionInFlight.current ||
        (completionMode !== 'local' && checkedTarget?.status !== 'ready') ||
        (completionMode === 'approve' && approvalBlocker)) return;
    const runId = activeRun.id;
    completionInFlight.current = true;
    setCompletingRunId(runId);
    setCompletionError(null);
    try {
      const result = await apiClient.completeReview(runId, {
        mode: completionMode,
        reviewedUnitIds: Array.from(reviewedUnitIds),
        acceptedFindingIds: nonShadowFindings
          .filter((finding) => finding.decision === 'accepted')
          .map((finding) => finding.id)
      });
      if ('completion' in result) {
        if (activeRunIdRef.current === runId) bulkViewedUndoRef.current = null;
        setActiveRun((run) => run?.id === runId ? { ...run, reviewCompletion: result.completion } : run);
        setCompletionDialog((openRunId) => openRunId === runId ? null : openRunId);
        const title = result.completion.mode === 'approve'
          ? `Đã duyệt PR #${activeRun.pr.number}`
          : result.completion.mode === 'request-changes'
            ? 'Đã gửi yêu cầu sửa trên GitHub'
            : 'Đã lưu kết quả review';
        notify('success', title);
        void refreshRuns();
      } else if (activeRunIdRef.current === runId) {
        if (result.target) {
          completionTargetRequest.current = null;
          setCompletionTarget({ runId, target: result.target });
          if (result.target.status === 'stale') {
            setCompletionDialog(null);
            notify('info', 'PR có thay đổi mới', result.error);
          }
        }
        setCompletionError(result.error);
      }
    } catch (err) {
      if (activeRunIdRef.current === runId) {
        const missingRoute = err instanceof ApiError && err.status === 404 && err.message.startsWith('Route not found:');
        setCompletionError(missingRoute
          ? 'Engine chưa hỗ trợ lưu kết quả review. Hãy khởi động lại PrismReview rồi thử lại.'
          : err instanceof Error ? err.message : 'Không thể hoàn thành review. Hãy thử lại.');
      }
    } finally {
      completionInFlight.current = false;
      setCompletingRunId(null);
    }
  };

  const handleReviewNextPr = async () => {
    if (!activeRun || openingNextPr) return;
    const run = activeRun;
    const session = runSessionSeqRef.current;
    setOpeningNextPr(true);
    try {
      const inbox = await apiClient.getInbox([run.repoPath, ...recentRepos]);
      if (session !== runSessionSeqRef.current) return;
      const normalizePrUrl = (url?: string) => url?.replace(/\/+$/, '').toLowerCase();
      const next = inbox.items.find((item) => {
        if (item.role !== 'review-requested' || item.isDraft) return false;
        const url = normalizePrUrl(item.url);
        return url !== normalizePrUrl(run.pr.url) && !recentRuns.some((recent) =>
          normalizePrUrl(recent.pr.url) === url && recent.reviewCompletion &&
          Date.parse(item.updatedAt) <= Date.parse(recent.reviewCompletion.completedAt)
        );
      });
      if (next) {
        await handleStartInboxPrReview(next);
        return;
      }
    } catch {
      if (session !== runSessionSeqRef.current) return;
    } finally {
      setOpeningNextPr(false);
    }
    if (session === runSessionSeqRef.current) {
      handleGoHome();
      setLaunchpadInbox(true);
    }
  };

  let reviewToolbarAction: ReviewToolbarAction | undefined;
  if (activeRun && hasNewReviewChanges) {
    reviewToolbarAction = {
      kind: 'refresh',
      label: 'Xem thay đổi mới',
      onClick: () => void handleRescanRun()
    };
  } else if (activeRun && completionReceipt) {
    if (completionReceipt.mode !== 'local') {
      reviewToolbarAction = {
        kind: 'next', label: 'Review PR tiếp theo', busy: openingNextPr,
        onClick: () => void handleReviewNextPr()
      };
    } else if (!githubCompletion && acceptedCount > 0) {
      reviewToolbarAction = {
        kind: 'refresh', label: 'Quét lại', onClick: () => void handleRescanRun()
      };
    } else {
      reviewToolbarAction = {
        kind: 'next',
        label: githubCompletion ? 'Về danh sách PR' : 'Về Launchpad',
        onClick: () => {
          handleGoHome();
          if (githubCompletion) setLaunchpadInbox(true);
        }
      };
    }
  } else if (activeRun && !readyToConclude) {
    reviewToolbarAction = {
      kind: 'continue',
      label: 'Tiếp tục review',
      disabled: !needsReview,
      onClick: () => {
        if (pendingReviewFinding) {
          handleJumpToFile(pendingReviewFinding.filePath, pendingReviewFinding.id, pendingReviewFinding.line);
        } else if (reviewQueueUnits[0]) {
          handleNavigateToUnit(reviewQueueUnits[0].id);
        }
      }
    };
  } else if (activeRun) {
    const blocked = blockedApproval && checkedTarget?.status === 'ready';
    reviewToolbarAction = {
      kind: blocked ? 'continue' : completionMode === 'request-changes' ? 'send' : 'complete',
      label: blocked ? 'Xem chốt chặn' : completionMode === 'request-changes' ? 'Gửi yêu cầu sửa' : 'Hoàn thành review',
      onClick: () => {
        if (blocked) {
          handleOpenBriefingOverview();
          return;
        }
        setCompletionError(null);
        setCompletionDialog(activeRun.id);
        if (githubCompletion) void refreshCompletionTarget(activeRun.id);
      }
    };
  }

  const completedReviewLabel = completionReceipt?.mode === 'approve'
    ? `Đã duyệt PR #${activeRun?.pr.number}`
    : completionReceipt?.mode === 'request-changes'
      ? 'Đã gửi yêu cầu sửa'
      : 'Đã lưu kết quả review';
  const savedReviewProgress = completionReceipt?.reviewProgress;
  const completedReviewDetail = savedReviewProgress
    ? `Đã xem ${savedReviewProgress.reviewedUnitIds.length}/${savedReviewProgress.totalUnitCount} nhóm khi chốt review.`
    : completionReceipt?.mode === 'local' ? 'Kết quả đã lưu trong PrismReview.' : 'Kết quả đã gửi lên GitHub.';
  const completionNotice = activeRun && reviewToolbarAction && (
    hasNewReviewChanges || completionReceipt || readyToConclude
  ) ? {
    title: hasNewReviewChanges
      ? 'Có thay đổi mới cần xem'
      : completionReceipt ? completedReviewLabel : blockedApproval ? 'Cần xử lý chốt chặn' : 'Sẵn sàng chốt review',
    detail: hasNewReviewChanges
      ? checkedTarget?.message ?? 'Quét lại để review bản thay đổi hiện tại.'
      : completionReceipt
        ? completedReviewDetail
        : (blockedApproval ? blockedApproval.detail : undefined) ??
          (acceptedCount > 0 ? `${acceptedCount} góp ý cần sửa` : 'Không có góp ý cần sửa'),
    action: reviewToolbarAction,
    onOpenReview: !hasNewReviewChanges && completionReceipt?.reviewUrl
      ? () => void openExternalUrl(completionReceipt.reviewUrl!)
      : undefined
  } : undefined;

  const handleOpenArchitectureGraph = useCallback(() => {
    setBriefingInitialTab('graph');
    setWorkspacePage('briefing');
  }, []);

  const handleOpenVerificationStudio = useCallback((tab: VerificationStudioTab = 'e2e') => {
    setVerificationMounted(true);
    setVerificationInitialTab(tab);
    setVerificationTabRequestSeq((seq) => seq + 1);
    setWorkspacePage('verification');
  }, []);

  // Next-Gen WOW Suite Modal Openers & Handlers (Features #1, #2, #4, #5, #7)
  const effectiveTeamMemoryRepoPath = activeRun?.repoPath || repoPath || recentRepos[0] || '';

  const handleOpenCrossExam = useCallback(() => {
    const currentRun = activeRunRef.current;
    if (!currentRun) return;
    setCrossExamError(null);
    setCrossExamOpen(true);
    if (!crossExamReport && !currentRun.crossExamReport) {
      void apiClient
        .getCrossExam(currentRun.id)
        .then((res) => {
          if (activeRunIdRef.current === currentRun.id && res.report) {
            setCrossExamReport(res.report);
          }
        })
        .catch(() => {
          // ignore if no saved report exists yet
        });
    }
  }, [crossExamReport]);

  const handleRunCrossExam = useCallback(
    async (req: CrossExamRequest) => {
      const currentRun = activeRunRef.current;
      if (!currentRun || crossExamRunning) return;
      setCrossExamRunning(true);
      setCrossExamError(null);
      try {
        const res = await apiClient.runCrossExam(currentRun.id, req);
        if (activeRunIdRef.current === currentRun.id) {
          setCrossExamReport(res.report);
          if (res.run) {
            apiClient.invalidateRunCaches(res.run.id);
            setActiveRun(res.run);
          }
        }
        void refreshAiBudgetStatus();
        notify(
          'success',
          'Hoàn tất Phản biện chéo AI (Claude ↔ Codex)',
          `Xác thực kép ${res.report.summary.consensus} · Tranh luận ${res.report.summary.disputed} · Bác bỏ ${res.report.summary.refuted}`
        );
      } catch (err) {
        const msg =
          err instanceof Error ? err.message : 'Không thể chạy phiên phản biện chéo AI';
        setCrossExamError(msg);
        notify('error', 'Phản biện chéo AI thất bại', msg);
      } finally {
        setCrossExamRunning(false);
      }
    },
    [crossExamRunning, notify, refreshAiBudgetStatus]
  );

  const handleCrossExamApplyDecision = useCallback(
    async (findingId: string, decision: FindingDecision) => {
      await handleUpdateFinding(findingId, { decision });
    },
    [handleUpdateFinding]
  );

  const handleJumpToFindingFromCard = useCallback(
    (finding: Finding) => {
      handleJumpToFile(finding.filePath, finding.id, finding.line);
    },
    [handleJumpToFile]
  );

  const handleCrossExamJumpToFinding = useCallback(
    (finding: Finding) => {
      setCrossExamOpen(false);
      handleJumpToFile(finding.filePath, finding.id, finding.line);
    },
    [handleJumpToFile]
  );

  const handleOpenPrHealer = useCallback(() => {
    const currentRun = activeRunRef.current;
    if (!currentRun) return;
    setPrHealerError(null);
    setPrHealerOpen(true);
    void apiClient
      .listPrHealerSessions(currentRun.id)
      .then((res) => {
        if (activeRunIdRef.current === currentRun.id && res.sessions.length > 0) {
          setPrHealerSession((prev) => prev ?? res.sessions[0]);
        }
      })
      .catch(() => {
        // ignore if no previous sessions
      });
  }, []);

  const handleStartPrHealer = useCallback(
    async (req: PrHealerRequest) => {
      const currentRun = activeRunRef.current;
      if (!currentRun || prHealerRunning) return;
      setPrHealerRunning(true);
      setPrHealerError(null);
      setPrHealerAppliedBackup(null);
      try {
        const session = await apiClient.startPrHealer(currentRun.id, req);
        if (activeRunIdRef.current === currentRun.id) {
          setPrHealerSession(session);
        }
        if (session.status === 'verified-ready' || session.status === 'partial') {
          notify(
            'success',
            'PR Healer đã tạo bản vá trong Worktree cô lập',
            `Đã vá ${session.resolvedFindingIds.length} lỗi trên ${session.filePatches.length} file. Kiểm tra diff trước khi Áp dụng.`
          );
        } else if (session.status === 'failed') {
          notify('error', 'PR Healer chưa tạo được bản vá', session.error || session.summary);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Không thể chạy Autonomous PR Healer';
        setPrHealerError(msg);
        notify('error', 'Chạy Autonomous PR Healer thất bại', msg);
      } finally {
        setPrHealerRunning(false);
      }
    },
    [prHealerRunning, notify]
  );

  const handleApplyHealerPatch = useCallback(
    async (sessionId: string) => {
      if (prHealerApplying) return;
      setPrHealerApplying(true);
      setPrHealerError(null);
      try {
        const res = await apiClient.applyHealerSession(sessionId);
        setPrHealerAppliedBackup(res);
        setPrHealerSession((prev) =>
          prev && prev.id === sessionId ? { ...prev, status: 'applied' } : prev
        );
        notify(
          'success',
          `Đã áp dụng bản vá vào ${res.appliedFiles.length} file`,
          'Có thể bấm Hoàn tác ngay trong PR Healer nếu cần khôi phục.'
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Không thể áp dụng bản vá PR Healer';
        setPrHealerError(msg);
        notify('error', 'Áp dụng bản vá thất bại', msg);
      } finally {
        setPrHealerApplying(false);
      }
    },
    [prHealerApplying, notify]
  );

  const handleUndoHealerPatch = useCallback(
    async (backupId: string) => {
      if (prHealerApplying) return;
      setPrHealerApplying(true);
      setPrHealerError(null);
      try {
        const res = await apiClient.undoHealerPatch(backupId);
        setPrHealerAppliedBackup(null);
        const currentRunId = activeRunIdRef.current;
        let refreshedSession: PrHealerSession | null = null;
        if (currentRunId) {
          try {
            const list = await apiClient.listPrHealerSessions(currentRunId);
            refreshedSession = list.sessions[0] ?? null;
          } catch {
            // fallback to optimistic status below
          }
        }
        setPrHealerSession((prev) =>
          refreshedSession ??
          (prev && prev.status === 'applied' ? { ...prev, status: 'verified-ready' } : prev)
        );
        notify(
          'info',
          `Đã hoàn tác ${res.restoredFiles.length} file từ bản sao lưu`,
          'Mã nguồn đã được khôi phục nguyên trạng.'
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Không thể hoàn tác bản vá PR Healer';
        setPrHealerError(msg);
        notify('error', 'Hoàn tác bản vá thất bại', msg);
      } finally {
        setPrHealerApplying(false);
      }
    },
    [prHealerApplying, notify]
  );

  const handleDiscardHealerSession = useCallback(
    async (sessionId: string) => {
      if (prHealerApplying) return;
      setPrHealerApplying(true);
      setPrHealerError(null);
      try {
        const res = await apiClient.discardHealerSession(sessionId);
        setPrHealerSession(res.session);
        setPrHealerAppliedBackup(null);
        notify('info', 'Đã hủy phiên bản vá PR Healer');
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Không thể hủy phiên PR Healer';
        setPrHealerError(msg);
        notify('error', 'Hủy phiên PR Healer thất bại', msg);
      } finally {
        setPrHealerApplying(false);
      }
    },
    [prHealerApplying, notify]
  );

  const handleOpenAutopilot = useCallback(() => {
    setAutopilotOpen(true);
    void refreshAutopilotStatus();
  }, [refreshAutopilotStatus]);

  const handleUpdateAutopilotConfig = useCallback(
    async (patch: Partial<AutopilotConfig>) => {
      try {
        const status = await apiClient.updateAutopilotConfig(patch);
        setAutopilotStatus(status);
        if (typeof patch.enabled === 'boolean') {
          notify(
            'success',
            patch.enabled
              ? 'Đã bật macOS Menu Bar Autopilot (Quét nền 0đ)'
              : 'Đã tạm dừng Menu Bar Autopilot'
          );
        }
      } catch (err) {
        notify(
          'error',
          'Không thể cập nhật cài đặt Autopilot',
          err instanceof Error ? err.message : undefined
        );
      }
    },
    [notify]
  );

  const handleAddAutopilotRepo = useCallback(
    async (targetPath: string): Promise<boolean> => {
      try {
        const status = await apiClient.addAutopilotRepo(targetPath);
        setAutopilotStatus(status);
        notify('success', 'Đã thêm repository vào danh sách theo dõi Autopilot', targetPath);
        return true;
      } catch (err) {
        notify(
          'error',
          'Không thể thêm repository vào Autopilot',
          err instanceof Error ? err.message : undefined
        );
        return false;
      }
    },
    [notify]
  );

  const handleRemoveAutopilotRepo = useCallback(
    async (targetPath: string) => {
      try {
        const status = await apiClient.removeAutopilotRepo(targetPath);
        setAutopilotStatus(status);
        notify('info', 'Đã gỡ repository khỏi Autopilot', targetPath);
      } catch (err) {
        notify(
          'error',
          'Không thể gỡ repository khỏi Autopilot',
          err instanceof Error ? err.message : undefined
        );
      }
    },
    [notify]
  );

  const handlePollAutopilotNow = useCallback(async () => {
    if (autopilotPolling) return;
    setAutopilotPolling(true);
    try {
      const res = await apiClient.pollAutopilotNow();
      setAutopilotStatus(res.status);
      if (res.newEvents.length > 0) {
        notify(
          'success',
          `Autopilot quét xong — phát hiện ${res.newEvents.length} sự kiện mới`,
          res.newEvents[0]?.title
        );
      } else {
        notify('info', 'Autopilot đã quét xong — chưa có PR hoặc commit mới');
      }
    } catch (err) {
      notify(
        'error',
        'Quét nền Autopilot thất bại',
        err instanceof Error ? err.message : undefined
      );
    } finally {
      setAutopilotPolling(false);
    }
  }, [autopilotPolling, notify]);

  const handleMarkAllAutopilotRead = useCallback(async () => {
    try {
      const status = await apiClient.markAllAutopilotEventsRead();
      setAutopilotStatus(status);
    } catch (err) {
      notify(
        'error',
        'Không thể đánh dấu đã đọc',
        err instanceof Error ? err.message : undefined
      );
    }
  }, [notify]);

  const handleOpenRunFromAutopilot = useCallback(
    (runId: string) => {
      setAutopilotOpen(false);
      const matchingUnread = autopilotStatus?.events.filter(
        (ev) => ev.runId === runId && !ev.read
      );
      if (matchingUnread && matchingUnread.length > 0) {
        void Promise.all(matchingUnread.map((ev) => apiClient.markAutopilotEventRead(ev.id)))
          .then((results) => {
            const latest = results[results.length - 1];
            if (latest) setAutopilotStatus(latest);
          })
          .catch(() => {
            // ignore non-critical badge update error
          });
      }
      void attachToRun(runId);
    },
    [attachToRun, autopilotStatus?.events]
  );

  const handleOpenTeamMemory = useCallback(() => {
    const targetPath = activeRunRef.current?.repoPath || repoPath || recentRepos[0] || '';
    const seq = ++teamMemoryLoadSeqRef.current;
    setTeamMemoryError(null);
    setTeamMemoryOpen(true);
    if (!targetPath) {
      setTeamMemoryProfile(null);
      return;
    }
    setTeamMemoryProfile((prev) => (prev?.repoPath === targetPath ? prev : null));
    void apiClient
      .getTeamMemory(targetPath)
      .then((res) => {
        if (seq !== teamMemoryLoadSeqRef.current) return;
        setTeamMemoryProfile(res.profile);
      })
      .catch(() => {
        if (seq !== teamMemoryLoadSeqRef.current) return;
        setTeamMemoryProfile(null);
      });
  }, [repoPath, recentRepos]);

  const handleLearnTeamMemory = useCallback(
    async (req: TeamMemoryLearnRequest) => {
      if (teamMemoryLearning) return;
      const seq = ++teamMemoryLoadSeqRef.current;
      setTeamMemoryLearning(true);
      setTeamMemoryError(null);
      try {
        const profile = await apiClient.learnTeamMemory(req);
        if (seq === teamMemoryLoadSeqRef.current) {
          setTeamMemoryProfile(profile);
        }
        notify(
          'success',
          'Đã học xong Bộ nhớ Review của Team',
          `Quét ${profile.scannedPrCount} PR · tìm thấy ${profile.patterns.length} mẫu lặp lại & ${profile.boundaries.length} biên giới kiến trúc.`
        );
      } catch (err) {
        const msg =
          err instanceof Error ? err.message : 'Không thể học lịch sử PR của repository này';
        setTeamMemoryError(msg);
        notify('error', 'Quét Team Review Memory thất bại', msg);
      } finally {
        setTeamMemoryLearning(false);
      }
    },
    [teamMemoryLearning, notify]
  );

  const handleSaveTeamMemory = useCallback(
    async (patternIds: string[], boundaryIds: string[]) => {
      const targetPath = effectiveTeamMemoryRepoPath || teamMemoryProfile?.repoPath || '';
      if (!targetPath || teamMemorySaving) return;
      setTeamMemorySaving(true);
      setTeamMemoryError(null);
      try {
        const res = await apiClient.saveTeamMemoryRules(targetPath, patternIds, boundaryIds);
        if (res.profile) {
          setTeamMemoryProfile(res.profile);
        }
        notify(
          'success',
          `Đã lưu ${res.savedRulesCount} rule & ${res.savedBoundariesCount} biên giới kiến trúc`,
          res.rulesFilePath
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Không thể lưu quy tắc Team Memory';
        setTeamMemoryError(msg);
        notify('error', 'Lưu quy tắc Team Memory thất bại', msg);
      } finally {
        setTeamMemorySaving(false);
      }
    },
    [effectiveTeamMemoryRepoPath, teamMemoryProfile?.repoPath, teamMemorySaving, notify]
  );

  const fetchPrWalkthrough = useCallback(
    async (runId: string, forceRefresh = false) => {
      setWalkthroughLoading(true);
      setWalkthroughError(null);
      try {
        const res = await apiClient.getPrWalkthrough(runId, forceRefresh);
        if (activeRunIdRef.current === runId) {
          setWalkthroughBundle(res.walkthrough);
          setWalkthroughSlopRadar(res.slopRadar);
          setActiveRun((prev) =>
            prev && prev.id === runId ? { ...prev, slopRadar: res.slopRadar } : prev
          );
        }
      } catch (err) {
        const msg =
          err instanceof Error ? err.message : 'Không thể tổng hợp PR Walkthrough 60s & AI Slop Radar';
        if (activeRunIdRef.current === runId) {
          setWalkthroughError(msg);
        }
        notify('error', 'Tải PR Walkthrough 60s thất bại', msg);
      } finally {
        setWalkthroughLoading(false);
      }
    },
    [notify]
  );

  const handleOpenWalkthrough = useCallback(() => {
    const currentRun = activeRunRef.current;
    if (!currentRun) return;
    setWalkthroughError(null);
    setWalkthroughOpen(true);
    if (!walkthroughBundle || walkthroughBundle.runId !== currentRun.id) {
      void fetchPrWalkthrough(currentRun.id);
    }
  }, [walkthroughBundle, fetchPrWalkthrough]);

  const handleRefreshWalkthrough = useCallback(() => {
    const currentRun = activeRunRef.current;
    if (!currentRun) return;
    void fetchPrWalkthrough(currentRun.id, true);
  }, [fetchPrWalkthrough]);

  const handleOpenGuideHub = useCallback(
    (tab: GuideHubTab = 'quickstart', searchQuery = '') => {
      setUiXRayActive(false);
      setGuideHubTab(tab);
      setGuideHubQuery(searchQuery);
      setShortcutsHelpOpen(true);
    },
    []
  );

  const handleToggleUiXRay = useCallback(() => {
    setUiXRayActive((prev) => {
      const next = !prev;
      if (next) {
        setShortcutsHelpOpen(false);
        setCommandState((c) => (c.open ? { ...c, open: false } : c));
      }
      return next;
    });
  }, []);

  const handleToggleDetailedHints = useCallback(() => {
    setDetailedHintsEnabled((prev) => {
      const next = !prev;
      try {
        localStorage.setItem('prism-detailed-hints', next ? '1' : '0');
      } catch {
        // ignore storage errors
      }
      return next;
    });
  }, []);

  useEffect(() => {
    document.documentElement.classList.toggle('prism-xray-active', uiXRayActive);
    return () => {
      document.documentElement.classList.remove('prism-xray-active');
    };
  }, [uiXRayActive]);

  useEffect(() => {
    document.documentElement.classList.toggle('prism-detailed-hints', detailedHintsEnabled);
    return () => {
      document.documentElement.classList.remove('prism-detailed-hints');
    };
  }, [detailedHintsEnabled]);

  const handleDismissOnboarding = useCallback(() => {
    setOnboardingDismissed(true);
    try {
      localStorage.setItem(ONBOARDING_STATUS_KEY, 'dismissed');
    } catch {
      // ignore storage errors
    }
  }, []);

  const handleStartTour = useCallback((startStep = 0) => {
    // Close any open modal so the spotlight tour has a clean stage
    setShortcutsHelpOpen(false);
    setAiBudgetOpen(false);
    setCrossExamOpen(false);
    setPrHealerOpen(false);
    setAutopilotOpen(false);
    setTeamMemoryOpen(false);
    setWalkthroughOpen(false);
    setCommandState((prev) => (prev.open ? { ...prev, open: false } : prev));
    setWorkspacePage('review');
    setRuleStudioOpen(false);
    setExportModal((prev) => (prev.open ? { ...prev, open: false } : prev));
    setCodePeek((prev) => (prev.open ? { ...prev, open: false } : prev));
    void interactiveTourLazy.preload().catch(() => {});
    setTourStepIndex(startStep);
    setTourOpen(true);
  }, []);

  const handleCloseTour = useCallback(
    (completed: boolean) => {
      setTourOpen(false);
      setOnboardingDismissed(true);
      try {
        localStorage.setItem(ONBOARDING_STATUS_KEY, completed ? 'completed' : 'dismissed');
      } catch {
        // ignore storage errors
      }
      if (completed) {
        notify(
          'success',
          'Đã hoàn tất Tour hướng dẫn 6 bước',
          'Bạn luôn có thể mở lại Trung tâm Hướng dẫn hoặc Tour từ nút ? trên thanh tiêu đề.'
        );
      }
    },
    [notify]
  );

  const handleStartDemoForTour = useCallback(() => {
    if (tourStepIndexRef.current < 1) {
      setTourStepIndex(1);
    }
    void handleStartDemo('ast-only');
  }, [handleStartDemo]);

  const handleEnsureCockpitPanesVisible = useCallback(() => {
    setZenMode(false);
    setShowSidebar(true);
  }, []);

  const handleVerificationNotify = useCallback(
    (toast: {
      kind: 'success' | 'error' | 'info';
      title: string;
      description?: string;
      action?: { label: string; onClick: () => void };
    }) => {
      notify(
        toast.kind,
        toast.title,
        toast.description,
        toast.action ? { action: toast.action } : undefined
      );
    },
    [notify]
  );

  const { externalBlastCount, circularCount, graphAlertCount } = useMemo(() => {
    if (!activeRun) {
      return { externalBlastCount: 0, circularCount: 0, graphAlertCount: 0 };
    }
    // Deduplicated external callers across ALL units (informational) vs compiler-broken callers (real alerts)
    const extFiles = new Set<string>();
    const brokenExtFiles = new Set<string>();
    for (const u of activeRun.units) {
      for (const c of u.blastRadius) {
        if (!c.inPr && c.filePath) {
          const norm = normalizeFilePath(c.filePath);
          extFiles.add(norm);
          if (c.compilerBroken) {
            brokenExtFiles.add(norm);
          }
        }
      }
    }
    const extCount = extFiles.size;
    const brokenExtCount = brokenExtFiles.size;

    const allCircularFindings = activeRun.findings.filter(
      (f) => f.ruleId === 'hygiene-circular-dependency' && !f.shadow
    );
    const circularFindingsCount = allCircularFindings.filter(
      (f) => f.decision !== 'dismissed' && f.decision !== 'false-positive'
    ).length;
    const graphStats = activeRun.architectureGraph?.stats as
      | { circularCycleCount?: number; circularEdgeCount: number }
      | undefined;
    const graphCirc = graphStats?.circularCycleCount ?? graphStats?.circularEdgeCount ?? 0;
    const circCount = allCircularFindings.length > 0 ? circularFindingsCount : graphCirc;

    return {
      externalBlastCount: extCount,
      circularCount: circCount,
      graphAlertCount: brokenExtCount + circCount
    };
  }, [activeRun]);

  // WOW #1: Safe Undo for applied local file patches
  const handleUndoLocalPatch = useCallback(
    async (patchId: string, findingId: string) => {
      if (undoingPatchId) return;
      setUndoingPatchId(patchId);
      try {
        await apiClient.undoLocalPatch(patchId);
        setAppliedPatches((prev) => {
          if (!(findingId in prev)) return prev;
          const next = { ...prev };
          delete next[findingId];
          return next;
        });
        notify('info', 'Đã hoàn tác file về nguyên trạng');
      } catch (err) {
        notify(
          'error',
          'Không thể hoàn tác bản sửa',
          err instanceof Error ? err.message : undefined
        );
      } finally {
        setUndoingPatchId(null);
      }
    },
    [undoingPatchId, notify]
  );

  // WOW #1: 1-Click Apply Local Fix directly to repository file + Undo toast
  const handleApplyLocalFix = useCallback(
    async (finding: Finding) => {
      if (!activeRun || applyingFindingId) return;
      const runId = activeRun.id;
      setApplyingFindingId(finding.id);
      try {
        const mutationEpoch = ++runMutationEpochRef.current;
        const res = await apiClient.applyLocalFix(runId, finding.id, { markAccepted: true });
        setWalkthroughBundle(null);
        if (activeRunIdRef.current === runId) {
          setAppliedPatches((prev) => ({ ...prev, [finding.id]: res.patch }));
        }
        if (res.finding || res.summary) {
          setActiveRun((prev) => {
            if (!prev || prev.id !== runId) return prev;
            const nextFindings = res.finding
              ? prev.findings.map((f) => (f.id === finding.id ? res.finding! : f))
              : prev.findings;
            const revCount = prev.units.filter(
              (u) => !(u.riskTier === 'noise' || u.files.every((file) => file.isNoise))
            ).length;
            return {
              ...prev,
              summary:
                runMutationEpochRef.current === mutationEpoch && res.summary
                  ? res.summary
                  : recomputeRunSummaryLocal(prev.summary, nextFindings, revCount),
              findings: nextFindings
            };
          });
        }
        notify(
          'success',
          `Đã ghi bản sửa vào ${fileBasename(finding.filePath)}:${finding.line}`,
          'Bấm Hoàn tác (Undo) nếu muốn khôi phục file về nguyên trạng.',
          {
            durationMs: 7000,
            action: {
              label: 'Hoàn tác (Undo)',
              onClick: () => {
                void handleUndoLocalPatch(res.patch.patchId, finding.id);
              }
            }
          }
        );
      } catch (err) {
        notify(
          'error',
          'Không thể ghi bản sửa vào file local',
          err instanceof Error ? err.message : undefined
        );
      } finally {
        setApplyingFindingId(null);
      }
    },
    [activeRun, applyingFindingId, handleUndoLocalPatch, notify]
  );

  // WOW #3A: Open file/line in detected preferred Editor (Cursor / VS Code / Zed / ...)
  const handleOpenInEditor = useCallback(
    async (filePath: string, line?: number) => {
      const targetRepo = activeRun?.repoPath || repoPath;
      if (!targetRepo || !filePath) return;
      try {
        const res = await apiClient.openInEditor({
          repoPath: targetRepo,
          filePath,
          line: Math.max(1, line ?? 1),
          editor: selectedEditor
        });
        if (!res.opened) {
          notify('error', `Không thể mở trong ${res.editorLabel || editorLabel}`, res.error);
          return;
        }
        notify(
          'info',
          `Đã mở trong ${res.editorLabel || editorLabel}`,
          `${fileBasename(filePath)}:${res.line}`,
          { durationMs: 2200 }
        );
      } catch (err) {
        notify(
          'error',
          `Không thể mở trong ${editorLabel}`,
          err instanceof Error ? err.message : undefined
        );
      }
    },
    [activeRun?.repoPath, repoPath, selectedEditor, editorLabel, notify]
  );

  const handleOpenCurrentInEditor = useCallback(() => {
    if (!activeRun) return;
    const targetFile = effectiveFilePath ?? selectedUnit?.files[0]?.path;
    const focused = focusedFindingId
      ? activeRun.findings.find((f) => f.id === focusedFindingId)
      : undefined;
    if (focused && (!targetFile || focused.filePath === targetFile)) {
      void handleOpenInEditor(focused.filePath, focused.line);
      return;
    }
    if (targetFile) {
      const fileFinding =
        activeRun.findings.find(
          (f) => f.filePath === targetFile && f.decision === 'pending'
        ) ?? activeRun.findings.find((f) => f.filePath === targetFile);
      const firstHunkLine = selectedUnit?.files.find((f) => f.path === targetFile)?.hunks[0]?.newStart;
      void handleOpenInEditor(targetFile, fileFinding?.line ?? firstHunkLine ?? 1);
    }
  }, [activeRun, focusedFindingId, selectedUnit, effectiveFilePath, handleOpenInEditor]);

  const isWorkingTreeRun = Boolean(activeRun && inferWorkingTreeMode(activeRun.pr));
  const isLocalBranchRun = Boolean(activeRun && isLocalBranchReview(activeRun.pr));
  const isLiveWatchSupported =
    !activeRun?.isolatedWorkspace && (isWorkingTreeRun || isLocalBranchRun);

  // WOW #3B: Live Watch toggle (Working Tree + Local Branch CLI commit real-time auto-refresh)
  const handleToggleLiveWatch = useCallback(() => {
    if (
      !activeRun?.repoPath ||
      (!inferWorkingTreeMode(activeRun.pr) && !isLocalBranchReview(activeRun.pr))
    ) {
      return;
    }
    const wtMode = inferWorkingTreeMode(activeRun.pr);
    if (liveWatchActive) {
      setLiveWatchActive(false);
      setLiveWatchRefreshing(false);
      setLiveWatchResolvedDelta(0);
      liveWatchBaselineFindingsRef.current = null;
      liveWatchScanUnsubRef.current?.();
      liveWatchScanUnsubRef.current = null;
      if (liveWatchDebounceRef.current !== null) {
        window.clearTimeout(liveWatchDebounceRef.current);
        liveWatchDebounceRef.current = null;
      }
      notify('info', 'Đã tắt Live Watch', undefined, { durationMs: 2200 });
      return;
    }
    liveWatchBaselineFindingsRef.current = activeRun.findings.filter(
      (f) => !f.shadow && f.decision === 'pending'
    ).length;
    setLiveWatchResolvedDelta(0);
    setLiveWatchActive(true);
    notify(
      'info',
      'Live Watch đã bật',
      wtMode
        ? 'Tự động quét lại Working Tree theo thời gian thực khi lưu file hoặc git commit.'
        : 'Tự động quét lại nhánh local khi bạn commit mới qua CLI.',
      { durationMs: 2800 }
    );
  }, [activeRun, liveWatchActive, notify]);

  const backgroundScanning = Boolean(
    activeRun && activeRun.status === 'running' && dismissedRunningOverlay
  );

  // Launchpad Live Repo Watch: automatically reflects CLI `git commit`, `git add`, `git checkout`
  const launchpadWatchRepoPath =
    engineConnected && !activeRun && !startingRun && !rescanning && repoInfo?.repoPath
      ? repoInfo.repoPath
      : null;

  useEffect(() => {
    if (!launchpadWatchRepoPath) return;
    let unmounted = false;
    let refreshTimer: number | null = null;

    const unsub = apiClient.subscribeWorkingTreeWatch(launchpadWatchRepoPath, (ev) => {
      if (unmounted) return;
      if (ev.type !== 'ready' && ev.type !== 'changed') return;

      setRepoInfo((prev) => {
        if (!prev) return prev;
        const nextBranch =
          ev.currentBranch && ev.currentBranch !== 'HEAD' ? ev.currentBranch : prev.currentBranch;
        return {
          ...prev,
          workingTree: ev.workingTree,
          currentBranch: nextBranch
        };
      });

      if (ev.type === 'changed' && ev.headChanged) {
        if (refreshTimer !== null) {
          window.clearTimeout(refreshTimer);
        }
        refreshTimer = window.setTimeout(() => {
          refreshTimer = null;
          if (!unmounted) {
            void refreshRepoInfoSilent(launchpadWatchRepoPath, { localOnly: true });
          }
        }, 300);
      }
    });

    return () => {
      unmounted = true;
      unsub();
      if (refreshTimer !== null) {
        window.clearTimeout(refreshTimer);
        refreshTimer = null;
      }
    };
  }, [launchpadWatchRepoPath, refreshRepoInfoSilent]);

  // Active Run Unified Git Watcher:
  // - Always-on passive detection for CLI `git commit`, `git add`, `git checkout`, and file edits
  // - Auto-refreshes silently when Live Watch is ON for AST-only Working Tree & Local Branch runs
  // - Lights up the 1-click TitleBar update pill when Live Watch is OFF or AI findings are protected
  const watchRepoPath =
    engineConnected &&
    activeRun?.repoPath &&
    activeRun.repoName !== 'demo-angular-enterprise' &&
    !backgroundScanning &&
    activeRunStatus !== 'running'
      ? activeRun.repoPath
      : null;

  useEffect(() => {
    if (!watchRepoPath) return;

    if (liveWatchBaselineFindingsRef.current === null && activeRunRef.current) {
      liveWatchBaselineFindingsRef.current = activeRunRef.current.findings.filter(
        (f) => !f.shadow && f.decision === 'pending'
      ).length;
    }

    let unmounted = false;
    let pendingRefresh = false;
    let notifiedAiOverwriteRunId: string | null = null;
    let lastChangeMeta: {
      headChanged: boolean;
      headSha?: string;
      branch?: string;
      workingTreeFiles?: number;
    } | null = null;

    const schedulePendingRefresh = () => {
      if (unmounted || !pendingRefresh) return;
      pendingRefresh = false;
      if (liveWatchDebounceRef.current !== null) {
        window.clearTimeout(liveWatchDebounceRef.current);
      }
      liveWatchDebounceRef.current = window.setTimeout(() => {
        liveWatchDebounceRef.current = null;
        void triggerSilentRefresh();
      }, 200);
    };

    const triggerSilentRefresh = async () => {
      if (unmounted) return;
      if (liveWatchRefreshingRef.current || rescanningRef.current) {
        pendingRefresh = true;
        return;
      }
      const currentRun = activeRunRef.current;
      if (!currentRun || currentRun.repoPath !== watchRepoPath) return;
      const mode = inferWorkingTreeMode(currentRun.pr);
      const runIsLocalBranch = isLocalBranchReview(currentRun.pr);
      if (!mode && !runIsLocalBranch) return;

      // Never silently overwrite a Claude/Codex AI run with an ast-only refresh!
      const isAiAnalyzedRun =
        currentRun.provider !== 'ast-only' ||
        currentRun.findings.some((f) => f.source === 'claude-cli' || f.source === 'codex-cli');
      if (isAiAnalyzedRun) {
        if (notifiedAiOverwriteRunId !== currentRun.id) {
          notifiedAiOverwriteRunId = currentRun.id;
          notify(
            'info',
            lastChangeMeta?.headChanged
              ? 'Phát hiện commit mới qua CLI (giữ nguyên kết quả AI)'
              : 'Live Watch phát hiện file thay đổi (giữ nguyên kết quả AI)',
            'Phiên hiện tại đang có nhận xét AI (Claude/Codex) nên không tự ghi đè bằng AST-only. Bấm nút Cập nhật trên thanh tiêu đề khi sẵn sàng.',
            { durationMs: 6000 }
          );
        }
        return;
      }

      const changeMeta = lastChangeMeta;
      liveWatchRefreshingRef.current = true;
      setLiveWatchRefreshing(true);

      try {
        const { runId } = mode
          ? await apiClient.startReview({
              repoPath: watchRepoPath,
              workingTreeMode: mode,
              provider: 'ast-only',
              smartScope: true
            })
          : await apiClient.startReview({
              repoPath: watchRepoPath,
              baseRef: currentRun.pr.baseRef,
              headRef: currentRun.pr.headRef,
              provider: 'ast-only',
              smartScope: true
            });
        if (unmounted) {
          liveWatchRefreshingRef.current = false;
          setLiveWatchRefreshing(false);
          return;
        }

        let handledTerminal = false;
        const finishRefresh = (nextRun: ReviewRun | null) => {
          if (handledTerminal) return;
          handledTerminal = true;
          liveWatchScanUnsubRef.current?.();
          liveWatchScanUnsubRef.current = null;
          liveWatchRefreshingRef.current = false;
          if (!unmounted) {
            setLiveWatchRefreshing(false);
          }
          if (unmounted) return;
          if (!nextRun || nextRun.status !== 'completed') {
            schedulePendingRefresh();
            return;
          }

          const prevUnitId = selectedUnitIdRef.current;
          const prevFilePath = selectedFilePathRef.current;

          apiClient.invalidateRunCaches(nextRun.id);
          setRepoUpdateNotice(null);
          setActiveRun(nextRun);
          try {
            localStorage.setItem(ACTIVE_RUN_ID_KEY, nextRun.id);
          } catch {
            // ignore
          }

          // Preserve current unit / matching file path smoothly across live refreshes
          const unitMatchingFile = prevFilePath
            ? nextRun.units.find((u) => u.files.some((f) => f.path === prevFilePath))
            : undefined;
          const unitMatchingId = prevUnitId
            ? nextRun.units.find((u) => u.id === prevUnitId)
            : undefined;

          if (unitMatchingFile && prevFilePath) {
            setSelectedUnitId(unitMatchingFile.id);
            setSelectedFilePath(prevFilePath);
          } else if (unitMatchingId) {
            setSelectedUnitId(unitMatchingId.id);
            setSelectedFilePath(
              pickSmartFileForUnit(
                unitMatchingId,
                nextRun.findings,
                selectedCategoriesRef.current,
                selectedSeveritiesRef.current
              )
            );
          } else {
            const firstUnit =
              nextRun.units.find(
                (u) => u.riskTier !== 'noise' && !u.files.every((f) => f.isNoise)
              ) ?? nextRun.units[0] ?? null;
            setSelectedUnitId(firstUnit?.id ?? null);
            setSelectedFilePath(
              pickSmartFileForUnit(
                firstUnit,
                nextRun.findings,
                selectedCategoriesRef.current,
                selectedSeveritiesRef.current
              )
            );
          }

          const newPendingCount = nextRun.findings.filter(
            (f) => !f.shadow && f.decision === 'pending'
          ).length;
          if (liveWatchBaselineFindingsRef.current === null) {
            liveWatchBaselineFindingsRef.current = newPendingCount;
          }
          const delta = liveWatchBaselineFindingsRef.current - newPendingCount;
          const shortSha =
            changeMeta?.headSha && changeMeta.headSha !== 'UNBORN'
              ? changeMeta.headSha.slice(0, 7)
              : '';

          if (mode && changeMeta?.headChanged && nextRun.units.length === 0) {
            setLiveWatchResolvedDelta(Math.max(0, delta));
            notify(
              'success',
              `Live Watch: Đã commit${shortSha ? ` (${shortSha})` : ''} — Working Tree sạch!`,
              'Tất cả thay đổi chưa commit đã được commit.',
              { durationMs: 4200 }
            );
          } else if (delta > 0) {
            setLiveWatchResolvedDelta(delta);
            notify(
              'success',
              changeMeta?.headChanged && !mode
                ? `Live Watch: Commit mới${shortSha ? ` (${shortSha})` : ''} · Giảm ${delta} lỗi!`
                : `Live Watch: Đã cập nhật diff · Giảm ${delta} lỗi!`,
              `Còn ${newPendingCount} lỗi đang chờ xử lý trên ${nextRun.summary.logicalUnits} nhóm.`,
              { durationMs: 4200 }
            );
          } else {
            setLiveWatchResolvedDelta(0);
            const nextVisibleCount = nextRun.findings.filter((f) => !f.shadow).length;
            notify(
              'info',
              changeMeta?.headChanged && !mode
                ? `Live Watch: Đã cập nhật theo commit mới${shortSha ? ` (${shortSha})` : ''}`
                : 'Live Watch: Đã cập nhật diff',
              `${nextVisibleCount} vấn đề trên ${nextRun.summary.logicalUnits} nhóm.`,
              { durationMs: 2800 }
            );
          }
          void refreshRuns();
          schedulePendingRefresh();
        };

        liveWatchScanUnsubRef.current?.();
        liveWatchScanUnsubRef.current = subscribeRunStream(runId, {
          onProgress: () => {
            // Silent incremental refresh in background
          },
          onRunUpdated: (payload: RunUpdatePayload) => {
            if (handledTerminal) return;
            if (isFullReviewRun(payload)) {
              if (payload.status !== 'running') {
                finishRefresh(payload);
              }
            } else if (payload.status !== 'running') {
              void apiClient
                .getRun(payload.runId || runId)
                .then((full) => finishRefresh(full))
                .catch(() => finishRefresh(null));
            }
          },
          onError: () => {
            // Stream fallback polling handles transient errors automatically
          }
        });
      } catch {
        liveWatchRefreshingRef.current = false;
        if (!unmounted) {
          setLiveWatchRefreshing(false);
        }
        schedulePendingRefresh();
      }
    };

    let lastWatchStatus: {
      stagedFiles: number;
      unstagedFiles: number;
      untrackedFiles: number;
    } | null = null;
    let lastWatchHeadSha: string | undefined;
    let lastWatchBranch = '';

    const unsubWatch = apiClient.subscribeWorkingTreeWatch(watchRepoPath, (ev) => {
      if (unmounted) return;
      if (ev.type === 'ready') {
        lastWatchStatus = {
          stagedFiles: ev.workingTree.stagedFiles,
          unstagedFiles: ev.workingTree.unstagedFiles,
          untrackedFiles: ev.workingTree.untrackedFiles
        };
        lastWatchHeadSha = ev.headSha;
        lastWatchBranch = normalizeBranchRefName(ev.currentBranch);
        const snap: WatchHeadSnapshot = {
          repoPath: watchRepoPath,
          headSha: ev.headSha,
          currentBranch: ev.currentBranch,
          workingTreeFiles: ev.workingTree.totalFiles,
          timestamp: ev.timestamp
        };
        lastWatchSnapshotRef.current = snap;
        // Immediately flag if an opened Working Tree, local-branch, or PR run is already behind local HEAD
        const stale = computeStaleNoticeFromSnapshot(activeRunRef.current, snap);
        if (stale) {
          setRepoUpdateNotice(stale);
        }
        return;
      }
      if (ev.type !== 'changed') return;

      const prevStatus = lastWatchStatus;
      const prevHeadSha = lastWatchHeadSha;
      const prevBranch = lastWatchBranch;
      lastWatchStatus = {
        stagedFiles: ev.workingTree.stagedFiles,
        unstagedFiles: ev.workingTree.unstagedFiles,
        untrackedFiles: ev.workingTree.untrackedFiles
      };
      lastWatchHeadSha = ev.headSha;
      lastWatchBranch = normalizeBranchRefName(ev.currentBranch);
      lastWatchSnapshotRef.current = {
        repoPath: watchRepoPath,
        headSha: ev.headSha,
        currentBranch: ev.currentBranch,
        workingTreeFiles: ev.workingTree.totalFiles,
        timestamp: ev.timestamp
      };

      const currentRun = activeRunRef.current;
      if (!currentRun || currentRun.repoPath !== watchRepoPath) return;

      const wtMode = inferWorkingTreeMode(currentRun.pr);
      const runIsLocalBranch = isLocalBranchReview(currentRun.pr);
      const isAiAnalyzedRun =
        currentRun.provider !== 'ast-only' ||
        currentRun.findings.some((f) => f.source === 'claude-cli' || f.source === 'codex-cli');

      if (wtMode) {
        if (wtMode === 'staged' && prevStatus) {
          const stagedCountChanged = ev.workingTree.stagedFiles !== prevStatus.stagedFiles;
          const unstagedDropped = ev.workingTree.unstagedFiles < prevStatus.unstagedFiles;
          const indexTouched = ev.changedFiles.some(
            (f) => f === '.git/index' || f === '.git/HEAD' || f.endsWith('/.git/index')
          );
          if (!stagedCountChanged && !unstagedDropped && !indexTouched && !ev.headChanged) {
            return;
          }
        }

        lastChangeMeta = {
          headChanged: Boolean(ev.headChanged),
          headSha: ev.headSha,
          branch: ev.currentBranch,
          workingTreeFiles: ev.workingTree.totalFiles
        };

        if (liveWatchActiveRef.current && !isAiAnalyzedRun) {
          if (liveWatchDebounceRef.current !== null) {
            window.clearTimeout(liveWatchDebounceRef.current);
          }
          liveWatchDebounceRef.current = window.setTimeout(() => {
            liveWatchDebounceRef.current = null;
            void triggerSilentRefresh();
          }, 350);
          return;
        }

        setRepoUpdateNotice({
          kind: ev.headChanged ? 'committed' : 'working-tree-changed',
          headSha: ev.headSha,
          branch: ev.currentBranch,
          workingTreeFiles: ev.workingTree.totalFiles,
          detectedAt: ev.timestamp
        });

        if (liveWatchActiveRef.current && isAiAnalyzedRun) {
          void triggerSilentRefresh();
        }
        return;
      }

      // Non-working-tree runs (Local Branch / Commit Range / GitHub PR) only care about HEAD / branch changes
      if (!ev.headChanged) return;

      const runHeadBranch = normalizeBranchRefName(currentRun.pr.headRef);
      const runBaseBranch = normalizeBranchRefName(currentRun.pr.baseRef);
      const localBranch = normalizeBranchRefName(ev.currentBranch);

      if (runIsLocalBranch) {
        const isHeadBranchUpdate =
          runHeadBranch === 'HEAD' ||
          currentRun.pr.source === 'local-commit-range' ||
          (Boolean(localBranch) && Boolean(runHeadBranch) && localBranch === runHeadBranch);
        // Only treat baseRef changes as a new commit when ALREADY on baseRef and its SHA advanced
        // (avoids falsely alerting "Commit mới" when merely running `git checkout main`).
        const isBaseBranchCommit =
          Boolean(localBranch) &&
          Boolean(runBaseBranch) &&
          localBranch === runBaseBranch &&
          prevBranch === runBaseBranch &&
          Boolean(prevHeadSha) &&
          Boolean(ev.headSha) &&
          ev.headSha !== prevHeadSha;

        if (!isHeadBranchUpdate && !isBaseBranchCommit) return;

        if (
          isHeadBranchUpdate &&
          currentRun.headCommitSha &&
          ev.headSha &&
          ev.headSha === currentRun.headCommitSha
        ) {
          setRepoUpdateNotice(null);
          return;
        }

        lastChangeMeta = {
          headChanged: true,
          headSha: ev.headSha,
          branch: ev.currentBranch,
          workingTreeFiles: ev.workingTree.totalFiles
        };

        if (liveWatchActiveRef.current && !isAiAnalyzedRun) {
          if (liveWatchDebounceRef.current !== null) {
            window.clearTimeout(liveWatchDebounceRef.current);
          }
          liveWatchDebounceRef.current = window.setTimeout(() => {
            liveWatchDebounceRef.current = null;
            void triggerSilentRefresh();
          }, 350);
          return;
        }

        setRepoUpdateNotice({
          kind: 'new-commit',
          headSha: ev.headSha,
          branch: ev.currentBranch,
          workingTreeFiles: ev.workingTree.totalFiles,
          detectedAt: ev.timestamp
        });

        if (liveWatchActiveRef.current && isAiAnalyzedRun) {
          void triggerSilentRefresh();
        }
        return;
      }

      if (currentRun.pr.source === 'github-pr') {
        if (
          ev.headSha &&
          ev.headSha !== 'UNBORN' &&
          ev.headSha !== currentRun.headCommitSha &&
          Boolean(localBranch) &&
          Boolean(runHeadBranch) &&
          localBranch === runHeadBranch
        ) {
          setRepoUpdateNotice({
            kind: 'pr-local-commit',
            headSha: ev.headSha,
            branch: ev.currentBranch,
            workingTreeFiles: ev.workingTree.totalFiles,
            detectedAt: ev.timestamp
          });
        }
      }
    });

    return () => {
      unmounted = true;
      unsubWatch();
      if (lastWatchSnapshotRef.current?.repoPath === watchRepoPath) {
        lastWatchSnapshotRef.current = null;
      }
      if (liveWatchDebounceRef.current !== null) {
        window.clearTimeout(liveWatchDebounceRef.current);
        liveWatchDebounceRef.current = null;
      }
      liveWatchScanUnsubRef.current?.();
      liveWatchScanUnsubRef.current = null;
      liveWatchRefreshingRef.current = false;
      setLiveWatchRefreshing(false);
    };
  }, [watchRepoPath, notify, refreshRuns]);

  // Re-evaluate cached watch HEAD snapshot immediately when switching to another run of the SAME repo
  useEffect(() => {
    if (!activeRun || !watchRepoPath) return;
    const stale = computeStaleNoticeFromSnapshot(activeRun, lastWatchSnapshotRef.current);
    if (stale) {
      setRepoUpdateNotice(stale);
    }
  }, [activeRun?.id, activeRun?.headCommitSha, watchRepoPath]);

  const showScanOverlay =
    (!dismissedRunningOverlay && (Boolean(scanProgress) || activeRun?.status === 'running')) ||
    (activeRun?.status === 'paused-rate-limit' && !viewPartialPaused) ||
    activeRun?.status === 'failed';

  // Ensure CommandPalette never lingers above ScanProgressOverlay
  useEffect(() => {
    if (showScanOverlay) {
      setCommandState((prev) => (prev.open ? { ...prev, open: false } : prev));
    }
  }, [showScanOverlay]);

  // Global keyboard shortcuts (⌘K, ⌘⇧F, ?, 1-5, j/k, n/p, a/d, v, c, g, t, o, z, [, ], Esc)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      // Vietnamese Telex / IME composition safety
      if (e.isComposing || e.keyCode === 229) return;

      const tourBlocking = tourOpen && !showScanOverlay;

      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        const hasBlockingDialog =
          Boolean(pendingTaskConfirm) ||
          Boolean(workspaceSandboxId) ||
          Boolean(
            !commandState.open && document.querySelector('[role="dialog"][aria-modal="true"]')
          );
        if (tourBlocking || showScanOverlay || hasBlockingDialog) return;
        e.preventDefault();
        setCommandState((prev) => {
          if (prev.open) return { ...prev, open: false };
          setShortcutsHelpOpen(false);
          setCompanionPairingOpen(false);
          setAiBudgetOpen(false);
          setCrossExamOpen(false);
          setPrHealerOpen(false);
          setAutopilotOpen(false);
          setTeamMemoryOpen(false);
          setWalkthroughOpen(false);
          setRuleStudioOpen(false);
          setExportModal((m) => (m.open ? { ...m, open: false } : m));
          setCodePeek((m) => (m.open ? { ...m, open: false } : m));
          return { open: true, mode: 'all' };
        });
        return;
      }

      if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === 'f') {
        const hasBlockingDialog =
          Boolean(pendingTaskConfirm) ||
          Boolean(workspaceSandboxId) ||
          Boolean(
            !commandState.open && document.querySelector('[role="dialog"][aria-modal="true"]')
          );
        if (tourBlocking || showScanOverlay || !activeRun || hasBlockingDialog) return;
        e.preventDefault();
        setCommandState((prev) => {
          if (prev.open && prev.mode === 'diff') return { ...prev, open: false };
          setShortcutsHelpOpen(false);
          setCompanionPairingOpen(false);
          setAiBudgetOpen(false);
          setCrossExamOpen(false);
          setPrHealerOpen(false);
          setAutopilotOpen(false);
          setTeamMemoryOpen(false);
          setWalkthroughOpen(false);
          setRuleStudioOpen(false);
          setExportModal((m) => (m.open ? { ...m, open: false } : m));
          setCodePeek((m) => (m.open ? { ...m, open: false } : m));
          return { open: true, mode: 'diff' };
        });
        return;
      }

      if ((e.metaKey || e.ctrlKey) && e.shiftKey && (e.key === '?' || e.key === '/')) {
        if (tourBlocking || showScanOverlay) return;
        e.preventDefault();
        handleToggleUiXRay();
        return;
      }

      if (e.key === 'Escape') {
        if (e.defaultPrevented) return;
        let handled = true;
        if (uiXRayActive) setUiXRayActive(false);
        else if (tourBlocking) handleCloseTour(false);
        else if (pendingTaskConfirm) setPendingTaskConfirm(null);
        else if (workspaceSandboxId) setWorkspaceSandboxId(null);
        else if (updateModalOpen) {
          if (updateStateRef.current.phase !== 'installing') {
            setUpdateModalOpen(false);
          }
        } else if (companionPairingOpen) {
          setCompanionPairingOpen(false);
          setRecentlyPairedDevice(null);
        } else if (codePeek.open) setCodePeek((prev) => ({ ...prev, open: false }));
        else if (teamMemoryOpen) setTeamMemoryOpen(false);
        else if (crossExamOpen) setCrossExamOpen(false);
        else if (prHealerOpen) setPrHealerOpen(false);
        else if (autopilotOpen) setAutopilotOpen(false);
        else if (walkthroughOpen) setWalkthroughOpen(false);
        else if (aiBudgetOpen) setAiBudgetOpen(false);
        else if (shortcutsHelpOpen) setShortcutsHelpOpen(false);
        else if (commandState.open) setCommandState((prev) => ({ ...prev, open: false }));
        else if (ruleStudioOpen) {
          setRuleStudioOpen(false);
          setRuleStudioDraft({});
        } else if (exportModal.open) setExportModal((prev) => ({ ...prev, open: false }));
        else if (overlayPane !== 'none') setOverlayPane('none');
        else if (verificationOpen || briefingOpen) setWorkspacePage('review');
        else handled = false;
        if (handled) e.preventDefault();
        return;
      }

      if (tourBlocking) return;

      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const tag = (e.target as HTMLElement | null)?.tagName;
      const isTyping =
        tag === 'INPUT' ||
        tag === 'TEXTAREA' ||
        tag === 'SELECT' ||
        (e.target as HTMLElement | null)?.isContentEditable;
      if (isTyping) return;

      const hasFloatingModal =
        showScanOverlay ||
        Boolean(pendingTaskConfirm) ||
        Boolean(workspaceSandboxId) ||
        updateModalOpen ||
        companionPairingOpen ||
        commandState.open ||
        ruleStudioOpen ||
        exportModal.open ||
        codePeek.open ||
        aiBudgetOpen ||
        crossExamOpen ||
        prHealerOpen ||
        autopilotOpen ||
        teamMemoryOpen ||
        walkthroughOpen ||
        Boolean(document.querySelector('[role="dialog"][aria-modal="true"]'));

      // `?` opens Guide Hub anywhere (when no floating overlay modal or scan overlay is open)
      if (e.key === '?' && !hasFloatingModal) {
        e.preventDefault();
        if (shortcutsHelpOpen) {
          setShortcutsHelpOpen(false);
        } else {
          handleOpenGuideHub(activeRun ? 'shortcuts' : 'quickstart');
        }
        return;
      }

      if (hasFloatingModal || shortcutsHelpOpen || !activeRun) {
        return;
      }

      if (document.querySelector('[data-prism-popover="true"]')) {
        return;
      }

      const k = e.key.toLowerCase();

      // Workspace page switcher shortcuts work across all 3 active-run pages
      if (k === 'g') {
        e.preventDefault();
        handleOpenArchitectureGraph();
        return;
      }

      if (k === 't') {
        e.preventDefault();
        handleOpenVerificationStudio('e2e');
        return;
      }

      // Code Diff triage shortcuts only apply on the Code Diff page
      if (briefingOpen || verificationOpen) {
        return;
      }

      const digitMatch =
        e.key >= '1' && e.key <= '5'
          ? Number(e.key)
          : !e.shiftKey && e.code >= 'Digit1' && e.code <= 'Digit5'
            ? Number(e.code.slice(5))
            : 0;
      if (digitMatch >= 1 && digitMatch <= 5) {
        const map: ReviewFilterTab[] = [
          'all',
          'duplicate',
          'structure-drift',
          'ast',
          'ai-security'
        ];
        handleChangeTab(map[digitMatch - 1]);
        return;
      }

      if (k === 'j') {
        e.preventDefault();
        handleStepUnit(1);
        return;
      }

      if (k === 'k') {
        e.preventDefault();
        handleStepUnit(-1);
        return;
      }

      if (k === 'n') {
        e.preventDefault();
        handleStepFinding(1);
        return;
      }

      if (k === 'p') {
        e.preventDefault();
        handleStepFinding(-1);
        return;
      }

      if (k === 'v' && selectedUnitId) {
        e.preventDefault();
        handleToggleUnitReviewed(selectedUnitId);
        return;
      }

      if (k === 'c') {
        e.preventDefault();
        setCardsCollapsed((v) => !v);
        return;
      }

      if (k === 'o') {
        e.preventDefault();
        handleOpenCurrentInEditor();
        return;
      }

      if (k === 'z') {
        e.preventDefault();
        handleToggleZenMode();
        return;
      }

      if (e.key === '[' || e.code === 'BracketLeft') {
        e.preventDefault();
        handleToggleSidebar();
        return;
      }

      if (e.key === ']' || e.code === 'BracketRight') {
        e.preventDefault();
        handleToggleInspector();
        return;
      }

      if (k === 'a' || k === 'd') {
        if (e.repeat) return;
        const curFindings = activeFileFindingsRef.current;
        const curFocusedId = focusedFindingIdRef.current;
        const target =
          curFindings.find((f) => f.id === curFocusedId) ??
          curFindings.find((f) => f.decision === 'pending') ??
          curFindings[0];
        if (target) {
          e.preventDefault();
          const decision: FindingDecision = k === 'a' ? 'accepted' : 'dismissed';
          void handleUpdateFinding(target.id, { decision });
        }
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    activeRun,
    aiBudgetOpen,
    autopilotOpen,
    briefingOpen,
    codePeek.open,
    commandState.open,
    companionPairingOpen,
    crossExamOpen,
    exportModal.open,
    handleChangeTab,
    pendingTaskConfirm,
    workspaceSandboxId,
    uiXRayActive,
    handleToggleUiXRay,
    handleCloseTour,
    handleOpenArchitectureGraph,
    handleOpenCurrentInEditor,
    handleOpenGuideHub,
    handleOpenVerificationStudio,
    handleStepFinding,
    handleStepUnit,
    handleToggleInspector,
    handleToggleSidebar,
    handleToggleUnitReviewed,
    handleToggleZenMode,
    handleUpdateFinding,
    overlayPane,
    prHealerOpen,
    ruleStudioOpen,
    selectedUnitId,
    shortcutsHelpOpen,
    showScanOverlay,
    teamMemoryOpen,
    updateModalOpen,
    tourOpen,
    verificationOpen,
    walkthroughOpen
  ]);

  const effectiveCrossExamReport = crossExamReport ?? activeRun?.crossExamReport ?? null;
  const effectiveSlopScore =
    walkthroughSlopRadar?.overallSlopScore ?? activeRun?.slopRadar?.overallSlopScore ?? null;
  const autopilotEnabled = Boolean(autopilotStatus?.config?.enabled);
  const autopilotUnread = autopilotStatus?.unreadCount ?? 0;

  const inDesktopShell = isTauri();
  const desktopPlatform =
    inDesktopShell && typeof navigator !== 'undefined'
      ? /mac/i.test(`${navigator.platform ?? ''} ${navigator.userAgent ?? ''}`)
        ? 'macos'
        : /win/i.test(`${navigator.platform ?? ''} ${navigator.userAgent ?? ''}`)
          ? 'windows'
          : 'linux'
      : 'web';
  const framelessRadiusClass =
    desktopPlatform === 'windows'
      ? 'rounded-[8px]'
      : desktopPlatform === 'linux'
        ? 'rounded-[12px]'
        : 'rounded-[14px]';
  const [desktopWindowMaximized, setDesktopWindowMaximized] = useState(false);

  useEffect(() => {
    if (!inDesktopShell) return;
    document.documentElement.classList.add('tauri-frameless');
    let unlisten: (() => void) | undefined;
    let syncTimer: number | null = null;
    void import('@tauri-apps/api/window')
      .then(async ({ getCurrentWindow }) => {
        const win = getCurrentWindow();
        const sync = async () => {
          try {
            const [max, full] = await Promise.all([win.isMaximized(), win.isFullscreen()]);
            setDesktopWindowMaximized((prev) => (prev === (max || full) ? prev : max || full));
          } catch {
            // ignore
          }
        };
        await sync();
        unlisten = await win.onResized(() => {
          markWindowResizing();
          if (syncTimer !== null) window.clearTimeout(syncTimer);
          syncTimer = window.setTimeout(() => {
            syncTimer = null;
            void sync();
          }, 140);
        });
      })
      .catch(() => {});
    return () => {
      if (syncTimer !== null) window.clearTimeout(syncTimer);
      if (unlisten) unlisten();
    };
  }, [inDesktopShell, markWindowResizing]);

  const inlineSidebarVisible = showSidebar && cockpitTier !== 'narrow';
  const inlineInspectorVisible = showInspector && cockpitTier === 'wide';
  const overlaySidebarVisible = cockpitTier === 'narrow' && overlayPane === 'sidebar';
  const overlayInspectorVisible = cockpitTier !== 'wide' && overlayPane === 'inspector';
  const effectiveSidebarOpen = inlineSidebarVisible || overlaySidebarVisible;
  const effectiveInspectorOpen = inlineInspectorVisible || overlayInspectorVisible;
  const inspectorAlertCount = useMemo(() => {
    if (!activeRun) return 0;
    const broken = activeRun.compilerCheck?.brokenExternalCallers ?? 0;
    const pendingCrit = activeRun.findings.filter(
      (f) => !f.shadow && f.decision === 'pending' && f.severity === 'critical'
    ).length;
    return broken + pendingCrit;
  }, [activeRun]);

  return (
    <div
      className={`flex h-full w-full flex-col overflow-hidden bg-[var(--bg-canvas)] text-[var(--text-primary)] ${
        inDesktopShell && !desktopWindowMaximized ? framelessRadiusClass : ''
      }`}
    >
      {/* macOS Native Traffic-Light Safe TitleBar */}
      <TitleBar
        theme={theme}
        onToggleTheme={handleToggleTheme}
        provider={provider}
        onChangeProvider={handleChangeProvider}
        envStatus={envStatus}
        activeRun={showScanOverlay ? null : activeRun}
        reviewAction={reviewToolbarAction}
        markAllViewedCount={!completionBusy ? unreviewedCount : 0}
        onMarkAllViewed={handleMarkAllViewed}
        backgroundScanning={backgroundScanning}
        backgroundProgressPercent={scanProgress?.percent}
        onShowScanProgress={() => setDismissedRunningOverlay(false)}
        rescanning={rescanning}
        onRescanRun={() => setPendingTaskConfirm('rescan')}
        onResumeRun={activeRun ? () => setPendingTaskConfirm('resume-ai') : undefined}
        onGoHome={handleGoHome}
        onOpenRuleStudio={() => {
          setRuleStudioDraft({});
          setRuleStudioOpen(true);
        }}
        onOpenCommandPalette={() => {
          if (!showScanOverlay) setCommandState({ open: true, mode: 'all' });
        }}
        onOpenShortcutsHelp={() => handleOpenGuideHub('quickstart')}
        onOpenUiDictionary={() => handleOpenGuideHub('dictionary')}
        uiXRayActive={uiXRayActive}
        onToggleUiXRay={handleToggleUiXRay}
        detailedHintsEnabled={detailedHintsEnabled}
        onToggleDetailedHints={handleToggleDetailedHints}
        onStartTour={() => handleStartTour(0)}
        onOpenExportModal={() => handleOpenExport('github')}
        onOpenFixPrompt={() => handleOpenExport('prompt')}
        activeWorkspacePage={workspacePage}
        onSelectWorkspacePage={handleSelectWorkspacePage}
        onOpenArchitectureGraph={handleOpenArchitectureGraph}
        graphAlertCount={graphAlertCount}
        onOpenVerificationStudio={handleOpenVerificationStudio}
        brokenSelectorCount={brokenSelectorCount}
        zenMode={zenMode}
        onToggleZenMode={handleToggleZenMode}
        liveWatchAvailable={isLiveWatchSupported}
        liveWatchActive={liveWatchActive}
        liveWatchRefreshing={liveWatchRefreshing}
        liveWatchResolvedDelta={liveWatchResolvedDelta}
        repoUpdateNotice={repoUpdateNotice}
        onToggleLiveWatch={() => {
          if (liveWatchActive) {
            handleToggleLiveWatch();
          } else {
            setPendingTaskConfirm('enable-live-watch');
          }
        }}
        editors={editors}
        selectedEditor={selectedEditor}
        onSelectEditor={handleSelectEditor}
        aiBudgetStatus={aiBudgetStatus}
        onOpenAiBudget={handleOpenAiBudget}
        onOpenAiModels={handleOpenAiModels}
        onOpenCrossExam={handleOpenCrossExam}
        crossExamConsensusCount={effectiveCrossExamReport?.summary.consensus ?? 0}
        crossExamMode={
          !effectiveCrossExamReport
            ? null
            : effectiveCrossExamReport.mode === 'deterministic-fallback' ||
                effectiveCrossExamReport.defenseProvider === 'deterministic'
              ? 'deterministic-fallback'
              : effectiveCrossExamReport.verdicts.length > 0 &&
                  effectiveCrossExamReport.verdicts.every(
                    (v) =>
                      v.status === 'single-model' || v.prosecutorProvider === v.defenseProvider
                  )
                ? 'single-model'
                : 'live-cli'
        }
        onOpenPrHealer={handleOpenPrHealer}
        onOpenWalkthrough={handleOpenWalkthrough}
        slopScore={effectiveSlopScore}
        onOpenTeamMemory={handleOpenTeamMemory}
        onOpenAutopilot={handleOpenAutopilot}
        autopilotEnabled={autopilotEnabled}
        autopilotUnread={autopilotUnread}
        onCheckUpdate={() => void handleCheckUpdate()}
        checkingUpdate={checkingUpdate}
        updateState={updateState}
        onOpenUpdateModal={handleOpenUpdateModal}
        appVersion={appVersion}
        onCopyDiagnostics={() => void handleCopyDiagnostics()}
        onOpenCompanionPairing={() => setCompanionPairingOpen(true)}
        companionRunning={Boolean(companionStatus?.running)}
        companionDeviceCount={companionStatus?.devices.length ?? 0}
        companionDeviceSummary={
          companionStatus && companionStatus.devices.length > 0
            ? `Mobile Companion (${companionStatus.devices.length}): ${companionStatus.devices
                .map((d) => `${d.deviceName}${d.remoteIp ? ` (${d.remoteIp})` : ''}`)
                .join(', ')}`
            : undefined
        }
        onOpenIsolatedWorkspace={() => {
          if (activeRun?.isolatedWorkspace?.id) {
            void handleOpenActiveRunIsolatedWorkspace();
          } else {
            setPendingTaskConfirm('isolate-workspace');
          }
        }}
        isolatedWorkspaceLiveUrl={activeWorkspaceLiveUrl}
        isolatingActiveRun={isolatingActiveRun}
        windowMaximized={desktopWindowMaximized}
        onBeforeWindowResize={markWindowResizing}
      />

      {/* Main Content Stage: Launchpad | Scan Progress | 3-Pane Cockpit */}
      <AnimatePresence mode="wait" initial={false}>
      {showScanOverlay ? (
        <motion.div
          key="stage-scan"
          initial={{ opacity: 0, y: 6 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0, y: -4 }}
          transition={{ duration: 0.16, ease: EASE_OUT_EXPO }}
          className="flex min-h-0 flex-1 flex-col overflow-hidden"
        >
        <ScanProgressOverlay
          run={activeRun}
          progress={scanProgress}
          pendingMeta={pendingScanMeta}
          onCancel={() => void handleCancelScan()}
          onResume={() => {
            if (activeRun) void handleResumeRun(activeRun);
          }}
          onViewPartial={() => {
            setViewPartialPaused(true);
            setScanProgress(null);
            setPendingScanMeta(null);
            if (activeRun) initializeRunCockpit(activeRun);
          }}
          onEnterLiveReview={() => void handleEnterLiveReview()}
          resuming={startingRun}
        />
        </motion.div>
      ) : !activeRun ? (
        <motion.div
          key="stage-launchpad"
          initial={{ opacity: 0, y: 6 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0, y: -4 }}
          transition={{ duration: 0.16, ease: EASE_OUT_EXPO }}
          className="flex min-h-0 flex-1 flex-col overflow-hidden"
        >
        <WelcomeSetup
          initialRightTab={launchpadInbox ? 'inbox' : 'recent'}
          envStatus={envStatus}
          engineOffline={engineOffline}
          onRetryHealth={() => void bootEngine()}
          provider={provider}
          onChangeProvider={handleChangeProvider}
          repoPath={repoPath}
          recentRepos={recentRepos}
          repoInfo={repoInfo}
          loadingRepo={loadingRepo}
          repoError={repoError}
          onLoadRepo={(p) => void handleLoadRepo(p)}
          onScanDna={handleScanDna}
          scanningDna={scanningDna}
          recentRuns={recentRuns}
          onStartDemo={(p) => void handleStartDemo(p)}
          onStartPrReview={(opts) => void handleStartPrReview(opts)}
          onStartWorkingTreeReview={(path, mode) => void handleStartWorkingTreeReview(path, mode)}
          onStartInboxPrReview={(item) => void handleStartInboxPrReview(item)}
          onOpenWorkspaceSandbox={(wsId) => setWorkspaceSandboxId(wsId)}
          onWorkspaceDeleted={(wsId, deletedRunIds) =>
            handleIsolatedWorkspaceDeleted(wsId, deletedRunIds)
          }
          onLocalBranchDeleted={(deletedBranch, switchedToBranch) => {
            setRepoInfo((prev) => {
              if (!prev) return prev;
              return {
                ...prev,
                ...(switchedToBranch ? { currentBranch: switchedToBranch } : {}),
                ...(deletedBranch
                  ? {
                      branches: prev.branches.filter((b) => b !== deletedBranch),
                      prs: prev.prs.filter(
                        (p) => !(p.source === 'local-branch' && p.headRef === deletedBranch)
                      )
                    }
                  : {})
              };
            });
            const targetPath = repoInfo?.repoPath || repoPath;
            if (targetPath) {
              void refreshRepoInfoSilent(targetPath, { localOnly: true });
            }
          }}
          onOpenRun={(id) => void attachToRun(id)}
          openingRunId={openingRunId}
          onResumeRun={(run) => void handleResumeRun(run)}
          onDeleteRun={(id) => void handleDeleteRun(id)}
          onNotify={notify}
          starting={startingRun}
          showOnboardingBanner={!onboardingDismissed}
          onStartTour={() => handleStartTour(0)}
          onOpenGuideHub={() => handleOpenGuideHub('quickstart')}
          onDismissOnboarding={handleDismissOnboarding}
          aiBudgetStatus={aiBudgetStatus}
          onOpenAiBudget={handleOpenAiBudget}
          autopilotEnabled={autopilotEnabled}
          autopilotUnread={autopilotUnread}
          onOpenAutopilot={handleOpenAutopilot}
          onOpenTeamMemory={handleOpenTeamMemory}
        />
        </motion.div>
      ) : (
        <motion.div
          key={`stage-cockpit-${activeRun.id}`}
          initial={{ opacity: 0, y: 5 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0, y: -4 }}
          transition={{ duration: 0.16, ease: EASE_OUT_EXPO }}
          className="flex min-h-0 flex-1 flex-col overflow-hidden"
        >
          {/* Workspace Page 1: Code Diff 3-Pane Cockpit (kept mounted to preserve diff scroll & filter state) */}
          <div
            className={
              workspacePage === 'review'
                ? 'flex min-h-0 flex-1 flex-col overflow-hidden'
                : 'hidden'
            }
          >
            {/* Single-Row Executive Triage Summary Bar */}
            <ReviewSummaryBar
            run={activeRun}
            selectedCategories={selectedCategories}
            selectedSeverities={selectedSeverities}
            activeTabBulkCount={activeTabBulkPendingCount}
            pendingAstCritHighCount={pendingAstCritHighCount}
            reviewedCount={reviewedCount}
            totalReviewableUnits={reviewableUnits.length}
            reviewQueueCount={reviewQueueUnits.length}
            hasPendingFindings={Boolean(pendingReviewFinding)}
            reviewQueueActive={showReviewQueue}
            onToggleReviewQueue={handleToggleReviewQueue}
            onOpenBriefing={handleOpenBriefingOverview}
            onAcceptAllAstHigh={handleAcceptAllAstHigh}
            onAcceptTabPending={handleAcceptTabPending}
            onDismissTabPending={handleDismissTabPending}
            batchBusy={batchBusy}
            zenMode={zenMode}
            onToggleZenMode={handleToggleZenMode}
            showSidebar={effectiveSidebarOpen}
            onToggleSidebar={handleToggleSidebar}
            showInspector={effectiveInspectorOpen}
            onToggleInspector={handleToggleInspector}
            inspectorAlertCount={inspectorAlertCount}
            acceptedCount={acceptedCount}
            onOpenArchitectureGraph={handleOpenArchitectureGraph}
            onOpenVerificationStudio={handleOpenVerificationStudio}
            externalBlastCount={externalBlastCount}
            circularCount={circularCount}
            brokenSelectorCount={brokenSelectorCount}
            usdToVndRate={aiBudgetStatus?.settings.usdToVndRate}
            onOpenAiBudget={handleOpenAiBudget}
            onOpenWalkthrough={handleOpenWalkthrough}
            onOpenCrossExam={handleOpenCrossExam}
            onOpenPrHealer={handleOpenPrHealer}
          />

          {/* 3-Pane Responsive Review Cockpit (auto-collapses to Overlay Drawers at <1260px / <920px) */}
          <div className="relative flex min-h-0 flex-1 overflow-hidden">
            {/* Left Pane: Angular Units + Noise Drawer (Inline on wide & compact tiers) */}
            {inlineSidebarVisible && (
              <>
                <UnitSidebar
                  runId={activeRun.id}
                  width={
                    inlineInspectorVisible
                      ? `min(${sidebarWidth}px, max(200px, calc((100vw - 440px) * 0.46)))`
                      : cockpitTier === 'compact'
                        ? `min(${sidebarWidth}px, clamp(220px, 24vw, 272px))`
                        : `min(${sidebarWidth}px, max(200px, calc(100vw - 440px)))`
                  }
                  units={activeRun.units}
                  orderedUnits={visibleOrderedUnits}
                  clusters={activeRun.clusters}
                  findings={activeRun.findings}
                  selectedCategories={selectedCategories}
                  onChangeSelectedCategories={handleChangeSelectedCategories}
                  selectedUnitId={selectedUnitId}
                  selectedFilePath={effectiveFilePath}
                  groupMode={groupMode}
                  onChangeGroupMode={setGroupMode}
                  search={sidebarSearch}
                  onChangeSearch={setSidebarSearch}
                  selectedStatuses={selectedStatuses}
                  onChangeSelectedStatuses={handleChangeSelectedStatuses}
                  selectedSeverities={selectedSeverities}
                  onChangeSelectedSeverities={handleChangeSelectedSeverities}
                  hideReviewed={hideReviewed}
                  onToggleHideReviewed={handleToggleHideReviewed}
                  changedFilesCount={changedFilesSincePrevSet.size}
                  changedFilesSet={changedFilesSincePrevSet}
                  onlyChangedSincePrevRun={onlyChangedSincePrevRun}
                  onToggleOnlyChangedSincePrevRun={handleToggleOnlyChangedSincePrevRun}
                  reviewedUnitIds={reviewedUnitIds}
                  unreviewedCount={!completionBusy ? unreviewedCount : 0}
                  onMarkAllViewed={handleMarkAllViewed}
                  reviewQueueCount={showReviewQueue ? reviewQueueUnits.length : undefined}
                  onSelectUnit={handleSelectUnit}
                  onResetFilters={handleResetSidebarFilters}
                />
                <div
                  role="separator"
                  aria-orientation="vertical"
                  data-dragging={draggingPane === 'left'}
                  onMouseDown={(e) => startPaneResize('left', e)}
                  className="pane-resize-handle -ml-0.5"
                  title="Kéo để thay đổi độ rộng danh sách Unit"
                />
              </>
            )}

            {/* Center Pane: Triplet File Tabs + Unified/Split Diff + Inline Finding Cards */}
            <DiffWorkspace
              runId={activeRun.id}
              repoPath={activeRun.repoPath}
              unit={effectiveSelectedUnit}
              selectedFilePath={effectiveFilePath}
              onSelectFilePath={setSelectedFilePath}
              findings={activeRun.findings}
              githubComments={activeRun.githubComments}
              activeTab={selectedCategories}
              selectedSeverities={selectedSeverities}
              focusedFindingId={focusedFindingId}
              onFocusFinding={setFocusedFindingId}
              onJumpToFinding={handleJumpToFindingFromCard}
              onStepFinding={handleStepFinding}
              onStepUnit={handleStepUnit}
              currentUnitPosition={selectedUnitIndex >= 0 ? selectedUnitIndex + 1 : undefined}
              totalUnitsCount={visibleOrderedUnits.length}
              canStepPrevUnit={
                visibleOrderedUnits.length > 0 &&
                (selectedUnitIndex === -1 || selectedUnitIndex > 0)
              }
              canStepNextUnit={
                visibleOrderedUnits.length > 0 &&
                (selectedUnitIndex === -1 || selectedUnitIndex < visibleOrderedUnits.length - 1)
              }
              isUnitReviewed={Boolean(selectedUnit && reviewedUnitIds.has(selectedUnit.id))}
              reviewQueueActive={showReviewQueue}
              onToggleUnitReviewed={handleToggleUnitReviewed}
              onMarkReviewedAndNext={handleMarkReviewedAndNext}
              provider={provider}
              envStatus={envStatus}
              aiReviewingUnitId={
                aiReviewingTarget?.runId === activeRun.id ? aiReviewingTarget.unitId : null
              }
              onReviewUnitWithAi={handleReviewUnitWithAi}
              diffViewMode={diffViewMode}
              onChangeDiffViewMode={setDiffViewMode}
              allUnits={activeRun.units}
              focusMode={focusMode}
              onToggleFocusMode={handleToggleFocusMode}
              cardsCollapsed={cardsCollapsed}
              onToggleCardsCollapsed={handleToggleCardsCollapsed}
              highlightLineRequest={highlightLineRequest}
              onOpenBlastRadius={handleOpenBlastRadius}
              onPeekFile={handlePeekFile}
              onUpdateFinding={handleUpdateFinding}
              onCreateManualFinding={handleCreateManualFinding}
              onDeleteManualFinding={handleDeleteManualFinding}
              onBatchUpdateRule={handleBatchUpdateRule}
              onAcceptFilePending={handleAcceptFilePending}
              onDismissFilePending={handleDismissFilePending}
              onCreateRuleFromFinding={handleCreateRuleFromFinding}
              onCopySuccess={handleCopySuccess}
              batchBusy={batchBusy}
              appliedPatches={appliedPatches}
              applyingFindingId={applyingFindingId}
              undoingPatchId={undoingPatchId}
              onApplyLocalFix={handleApplyLocalFix}
              onUndoLocalPatch={handleUndoLocalPatch}
              onOpenInEditor={handleOpenInEditor}
              editorLabel={editorLabel}
              onOpenAiBudget={handleOpenAiBudget}
              onOpenCrossExam={handleOpenCrossExam}
              onOpenPrHealer={handleOpenPrHealer}
              completionNotice={completionNotice}
            />

            {/* Right Pane: Drag-Resizable Collapsible Contextual Inspector (Inline on wide tier) */}
            {inlineInspectorVisible && (
              <>
                <div
                  role="separator"
                  aria-orientation="vertical"
                  data-dragging={draggingPane === 'right'}
                  onMouseDown={(e) => startPaneResize('right', e)}
                  className="pane-resize-handle -mr-0.5"
                  title="Kéo để thay đổi độ rộng Inspector"
                />
                <InspectorDrawer
                  width={
                    inlineSidebarVisible
                      ? `min(${inspectorWidth}px, max(260px, calc((100vw - 440px) * 0.54)))`
                      : `min(${inspectorWidth}px, max(260px, calc(100vw - 440px)))`
                  }
                  run={activeRun}
                  selectedUnit={selectedUnit}
                  activeTab={inspectorTab}
                  onChangeTab={setInspectorTab}
                  onJumpToFile={handleJumpToFile}
                  onPeekFile={handlePeekFile}
                  onUnacceptFinding={handleUnacceptFinding}
                  onDeleteManualFinding={handleDeleteManualFinding}
                  onOpenExport={(tab) => handleOpenExport(tab ?? 'github')}
                  appliedPatches={appliedPatches}
                  applyingFindingId={applyingFindingId}
                  undoingPatchId={undoingPatchId}
                  onApplyLocalFix={handleApplyLocalFix}
                  onUndoLocalPatch={handleUndoLocalPatch}
                  onOpenInEditor={handleOpenInEditor}
                  editorLabel={editorLabel}
                  onOpenCrossExam={handleOpenCrossExam}
                  onOpenPrHealer={handleOpenPrHealer}
                />
              </>
            )}

            {/* Responsive Overlay Drawers on Compact (<1260px) & Narrow (<920px) Viewports */}
            {(overlaySidebarVisible || overlayInspectorVisible) && (
              <div
                aria-hidden="true"
                onClick={() => setOverlayPane('none')}
                className="absolute inset-0 z-30 bg-black/35 backdrop-blur-[1px] transition-opacity"
              />
            )}

            {overlaySidebarVisible && (
              <div className="absolute inset-y-0 left-0 z-40 flex h-full max-w-[calc(100%-40px)]">
                <UnitSidebar
                  isOverlay
                  onCloseOverlay={() => setOverlayPane('none')}
                  runId={activeRun.id}
                  width={`min(${Math.max(264, Math.min(320, sidebarWidth))}px, calc(100vw - 40px))`}
                  units={activeRun.units}
                  orderedUnits={visibleOrderedUnits}
                  clusters={activeRun.clusters}
                  findings={activeRun.findings}
                  selectedCategories={selectedCategories}
                  onChangeSelectedCategories={handleChangeSelectedCategories}
                  selectedUnitId={selectedUnitId}
                  selectedFilePath={effectiveFilePath}
                  groupMode={groupMode}
                  onChangeGroupMode={setGroupMode}
                  search={sidebarSearch}
                  onChangeSearch={setSidebarSearch}
                  selectedStatuses={selectedStatuses}
                  onChangeSelectedStatuses={handleChangeSelectedStatuses}
                  selectedSeverities={selectedSeverities}
                  onChangeSelectedSeverities={handleChangeSelectedSeverities}
                  hideReviewed={hideReviewed}
                  onToggleHideReviewed={handleToggleHideReviewed}
                  changedFilesCount={changedFilesSincePrevSet.size}
                  changedFilesSet={changedFilesSincePrevSet}
                  onlyChangedSincePrevRun={onlyChangedSincePrevRun}
                  onToggleOnlyChangedSincePrevRun={handleToggleOnlyChangedSincePrevRun}
                  reviewedUnitIds={reviewedUnitIds}
                  unreviewedCount={!completionBusy ? unreviewedCount : 0}
                  onMarkAllViewed={handleMarkAllViewed}
                  reviewQueueCount={showReviewQueue ? reviewQueueUnits.length : undefined}
                  onSelectUnit={handleSelectUnit}
                  onResetFilters={handleResetSidebarFilters}
                />
              </div>
            )}

            {overlayInspectorVisible && (
              <div className="absolute inset-y-0 right-0 z-40 flex h-full max-w-[calc(100%-40px)]">
                <InspectorDrawer
                  isOverlay
                  onCloseOverlay={() => setOverlayPane('none')}
                  width={`min(${Math.max(320, Math.min(400, inspectorWidth))}px, calc(100vw - 40px))`}
                  run={activeRun}
                  selectedUnit={selectedUnit}
                  activeTab={inspectorTab}
                  onChangeTab={setInspectorTab}
                  onJumpToFile={handleJumpToFile}
                  onPeekFile={handlePeekFile}
                  onUnacceptFinding={handleUnacceptFinding}
                  onDeleteManualFinding={handleDeleteManualFinding}
                  onOpenExport={(tab) => handleOpenExport(tab ?? 'github')}
                  appliedPatches={appliedPatches}
                  applyingFindingId={applyingFindingId}
                  undoingPatchId={undoingPatchId}
                  onApplyLocalFix={handleApplyLocalFix}
                  onUndoLocalPatch={handleUndoLocalPatch}
                  onOpenInEditor={handleOpenInEditor}
                  editorLabel={editorLabel}
                  onOpenCrossExam={handleOpenCrossExam}
                  onOpenPrHealer={handleOpenPrHealer}
                />
              </div>
            )}
          </div>

          {/* Floating Borderless Zen Mode Exit Pill — bottom-right so it never overlaps left-aligned code */}
          <AnimatePresence>
            {zenMode && (
              <motion.button
                key="zen-exit-pill"
                type="button"
                initial={{ opacity: 0, y: 12, scale: 0.94 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                exit={{ opacity: 0, y: 10, scale: 0.95 }}
                transition={SPRING_POPOVER}
                onClick={handleToggleZenMode}
                className="prism-pressable fixed right-4 bottom-3 z-30 flex items-center gap-1.5 rounded-full bg-[var(--bg-elevated)]/92 px-3 py-1.5 text-[11px] font-medium text-[var(--text-secondary)] shadow-md backdrop-blur-md transition-colors hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)]"
                title="Khôi phục Sidebar & Inspector (Phím Z)"
              >
                <Minimize2 className="h-3 w-3 shrink-0" />
                <span>Thoát chế độ Zen (Z)</span>
              </motion.button>
            )}
          </AnimatePresence>
          </div>

          {/* Workspace Page 2: Sơ đồ Kiến trúc & Bản đồ PR (Full-Bleed Workspace Page) */}
          {briefingOpen && (
            <Suspense
              fallback={
                <div className="flex min-h-0 flex-1 items-center justify-center bg-[var(--bg-canvas)] text-xs text-[var(--text-muted)]">
                  Đang mở trang Sơ đồ Kiến trúc...
                </div>
              }
            >
              <PrBriefingModal
                open={briefingOpen}
                embedded
                run={activeRun}
                initialTab={briefingInitialTab}
                onClose={() => setWorkspacePage('review')}
                onSelectCluster={handleSelectClusterFromBriefing}
                onSelectUnit={(id) => handleNavigateToUnit(id)}
                onJumpToFile={(fp, line) => handleJumpToFile(fp, undefined, line)}
                onPeekExternalFile={handlePeekFile}
                onOpenInEditor={handleOpenInEditor}
                editorLabel={editorLabel}
              />
            </Suspense>
          )}

          {/* Workspace Page 3: Kiểm thử AI / Verification Studio (Full-Bleed Page, kept mounted once visited) */}
          {verificationMounted && (
            <Suspense
              fallback={
                verificationOpen ? (
                  <div className="flex min-h-0 flex-1 items-center justify-center bg-[var(--bg-canvas)] text-xs text-[var(--text-muted)]">
                    Đang mở trang Kiểm thử AI...
                  </div>
                ) : null
              }
            >
              <VerificationStudioModal
                open={verificationOpen}
                embedded
                run={activeRun}
                theme={theme}
                initialTab={verificationInitialTab}
                tabRequestSeq={verificationTabRequestSeq}
                initialLiveUrl={verificationInitialLiveUrl ?? activeWorkspaceLiveUrl}
                editorLabel={editorLabel}
                onClose={() => setWorkspacePage('review')}
                onOpenInEditor={handleOpenInEditor}
                onJumpToFile={(filePath) => {
                  setWorkspacePage('review');
                  handleJumpToFile(filePath);
                }}
                onSelfHealingChanged={(remaining) => setBrokenSelectorCount(remaining)}
                onNotify={handleVerificationNotify}
              />
            </Suspense>
          )}
        </motion.div>
      )}
      </AnimatePresence>

      {/* Lazy-Loaded Modals */}
      <Suspense fallback={null}>
        {codePeek.open && (
          <CodePeekModal
            open={codePeek.open}
            repoPath={activeRun?.repoPath || repoPath || ''}
            runId={activeRun?.id}
            headRef={
              activeRun && activeRun.pr.source !== 'working-tree'
                ? activeRun.headCommitSha || activeRun.pr.headRef || undefined
                : undefined
            }
            filePath={codePeek.filePath}
            line={codePeek.line}
            title={codePeek.title}
            subtitle={codePeek.subtitle}
            onClose={() => setCodePeek((prev) => ({ ...prev, open: false }))}
            onCopySuccess={handleCopySuccess}
            onOpenInEditor={handleOpenInEditor}
            editorLabel={editorLabel}
          />
        )}

        {stickyRuleStudioMounted && (
          <RuleStudioModal
            open={ruleStudioOpen}
            repoPath={activeRun?.repoPath || repoPath || ''}
            activeRunId={activeRun?.id}
            initialPrompt={ruleStudioDraft.prompt}
            initialSampleCode={ruleStudioDraft.sample}
            onClose={() => {
              setRuleStudioOpen(false);
              setRuleStudioDraft({});
            }}
            onNotify={notify}
            onAiUsageUpdated={() => void refreshAiBudgetStatus()}
          />
        )}

        {stickyExportMounted && (
          <ExportActionModal
            open={exportModal.open}
            initialTab={exportModal.tab}
            run={activeRun}
            onClose={() => setExportModal((prev) => ({ ...prev, open: false }))}
            onNotify={notify}
            onDeleteIsolatedWorkspace={(wsId) => handleDeleteIsolatedWorkspaceById(wsId)}
            onEditFindingMessage={(findingId, editedMessage) =>
              handleUpdateFinding(findingId, { editedMessage }, { silentUndo: true })
            }
          />
        )}

        {stickyCommandMounted && (
          <CommandPalette
            open={commandState.open}
            initialMode={commandState.mode}
            onClose={() => setCommandState((prev) => ({ ...prev, open: false }))}
            run={showScanOverlay ? null : activeRun}
            theme={theme}
            onSelectUnit={(id) => handleNavigateToUnit(id)}
            onJumpToDiffLine={handleJumpToDiffLine}
            onSelectTab={handleChangeTab}
            onAcceptAllAstHigh={handleAcceptAllAstHigh}
            selectedCategories={selectedCategories}
            activeTabPendingCount={activeTabBulkPendingCount}
            onDismissTabPending={handleDismissTabPending}
            onOpenBriefing={handleOpenBriefingOverview}
            onOpenArchitectureGraph={handleOpenArchitectureGraph}
            onOpenVerificationStudio={handleOpenVerificationStudio}
            onOpenCrossExam={handleOpenCrossExam}
            onOpenPrHealer={handleOpenPrHealer}
            onOpenAutopilot={handleOpenAutopilot}
            onOpenTeamMemory={handleOpenTeamMemory}
            onOpenWalkthrough={handleOpenWalkthrough}
            onToggleLiveWatch={isLiveWatchSupported ? handleToggleLiveWatch : undefined}
            liveWatchActive={liveWatchActive}
            onOpenCurrentInEditor={handleOpenCurrentInEditor}
            editorLabel={editorLabel}
            onOpenShortcutsHelp={() => handleOpenGuideHub('quickstart')}
            onOpenUiDictionary={() => handleOpenGuideHub('dictionary')}
            uiXRayActive={uiXRayActive}
            onToggleUiXRay={handleToggleUiXRay}
            onStartTour={() => handleStartTour(0)}
            onOpenRuleStudio={() => {
              setRuleStudioDraft({});
              setRuleStudioOpen(true);
            }}
            onOpenAiBudget={handleOpenAiBudget}
            onOpenExport={handleOpenExport}
            onToggleTheme={handleToggleTheme}
            onToggleSidebar={handleToggleSidebar}
            onToggleInspector={handleToggleInspector}
            onToggleDiffViewMode={handleToggleDiffViewMode}
            onToggleFocusMode={handleToggleFocusMode}
            zenMode={zenMode}
            onToggleZenMode={handleToggleZenMode}
            onGoHome={handleGoHome}
          />
        )}

        {shortcutsHelpOpen && (
          <ShortcutsHelpModal
            open={shortcutsHelpOpen}
            initialTab={guideHubTab}
            initialDictionaryQuery={guideHubQuery}
            hasActiveRun={Boolean(activeRun)}
            detailedHintsEnabled={detailedHintsEnabled}
            onToggleDetailedHints={handleToggleDetailedHints}
            onStartXRay={() => setUiXRayActive(true)}
            onClose={() => setShortcutsHelpOpen(false)}
            onStartTour={() => handleStartTour(0)}
            onStartDemo={(openAfterDemo) => {
              pendingGuideModalRef.current = openAfterDemo ?? null;
              void handleStartDemo('ast-only');
            }}
            onGoHome={handleGoHome}
            onOpenCommandPalette={() => {
          if (!showScanOverlay) setCommandState({ open: true, mode: 'all' });
        }}
            onOpenArchitectureGraph={handleOpenArchitectureGraph}
            onOpenVerificationStudio={handleOpenVerificationStudio}
            onOpenRuleStudio={() => {
              setRuleStudioDraft({});
              setRuleStudioOpen(true);
            }}
            onOpenAiBudget={handleOpenAiBudget}
            onOpenExportModal={() => setExportModal({ open: true, tab: 'github' })}
          />
        )}

        {tourOpen && !showScanOverlay && (
          <InteractiveTourOverlay
            open={tourOpen}
            stepIndex={tourStepIndex}
            onChangeStep={setTourStepIndex}
            onClose={handleCloseTour}
            hasActiveRun={Boolean(activeRun)}
            startingDemo={startingRun}
            onStartDemoForTour={handleStartDemoForTour}
            onEnsureCockpitPanesVisible={handleEnsureCockpitPanesVisible}
            onOpenGuideHub={handleOpenGuideHub}
            onOpenArchitectureGraph={handleOpenArchitectureGraph}
            onOpenVerificationStudio={handleOpenVerificationStudio}
            onOpenRuleStudio={() => {
              setRuleStudioDraft({});
              setRuleStudioOpen(true);
            }}
          />
        )}

        {aiBudgetOpen && (
          <AiBudgetModal
            open={aiBudgetOpen}
            initialTab={aiBudgetInitialTab}
            initialStatus={aiBudgetStatus}
            onClose={() => setAiBudgetOpen(false)}
            onStatusChange={setAiBudgetStatus}
            onNotify={notify}
          />
        )}

        {(!activeRun || showScanOverlay) && verificationMounted && (
          <VerificationStudioModal
            open={verificationOpen}
            run={activeRun}
            theme={theme}
            initialTab={verificationInitialTab}
            tabRequestSeq={verificationTabRequestSeq}
            initialLiveUrl={verificationInitialLiveUrl ?? activeWorkspaceLiveUrl}
            editorLabel={editorLabel}
            onClose={() => setWorkspacePage('review')}
            onOpenInEditor={handleOpenInEditor}
            onJumpToFile={(filePath) => {
              setWorkspacePage('review');
              handleJumpToFile(filePath);
            }}
            onSelfHealingChanged={(remaining) => setBrokenSelectorCount(remaining)}
            onNotify={handleVerificationNotify}
          />
        )}

        {crossExamOpen && activeRun && (
          <CrossExamModal
            isOpen={crossExamOpen}
            run={activeRun}
            report={effectiveCrossExamReport}
            running={crossExamRunning}
            error={crossExamError}
            onClose={() => setCrossExamOpen(false)}
            onRunCrossExam={handleRunCrossExam}
            onApplyDecision={handleCrossExamApplyDecision}
            onJumpToFinding={handleCrossExamJumpToFinding}
          />
        )}

        {prHealerOpen && activeRun && (
          <PrHealerModal
            isOpen={prHealerOpen}
            run={activeRun}
            session={prHealerSession}
            running={prHealerRunning}
            applying={prHealerApplying}
            error={prHealerError}
            appliedBackup={prHealerAppliedBackup}
            onClose={() => setPrHealerOpen(false)}
            onStartHealing={handleStartPrHealer}
            onApplyPatch={handleApplyHealerPatch}
            onUndoPatch={handleUndoHealerPatch}
            onDiscardSession={handleDiscardHealerSession}
          />
        )}

        {autopilotOpen && (
          <AutopilotModal
            isOpen={autopilotOpen}
            status={autopilotStatus}
            loading={autopilotLoading}
            polling={autopilotPolling}
            currentRepoPath={activeRun?.repoPath || repoPath || undefined}
            onClose={() => setAutopilotOpen(false)}
            onStatusChange={setAutopilotStatus}
            onUpdateConfig={handleUpdateAutopilotConfig}
            onAddRepo={handleAddAutopilotRepo}
            onRemoveRepo={handleRemoveAutopilotRepo}
            onPollNow={handlePollAutopilotNow}
            onMarkAllRead={handleMarkAllAutopilotRead}
            onOpenRun={handleOpenRunFromAutopilot}
          />
        )}

        {teamMemoryOpen && (
          <TeamMemoryModal
            isOpen={teamMemoryOpen}
            repoPath={effectiveTeamMemoryRepoPath}
            profile={teamMemoryProfile}
            learning={teamMemoryLearning}
            saving={teamMemorySaving}
            error={teamMemoryError}
            onClose={() => setTeamMemoryOpen(false)}
            onLearnMemory={handleLearnTeamMemory}
            onSaveSelected={handleSaveTeamMemory}
          />
        )}

        {walkthroughOpen && activeRun && (
          <PrWalkthroughModal
            isOpen={walkthroughOpen}
            run={activeRun}
            bundle={walkthroughBundle}
            slopRadar={walkthroughSlopRadar ?? activeRun.slopRadar ?? null}
            loading={walkthroughLoading}
            error={walkthroughError}
            onClose={() => setWalkthroughOpen(false)}
            onRefresh={handleRefreshWalkthrough}
            onJumpToUnit={(unitId) => handleNavigateToUnit(unitId)}
            onJumpToFile={(filePath, line) => handleJumpToFile(filePath, undefined, line)}
            onPeekExternalFile={handlePeekFile}
          />
        )}

        {companionPairingOpen && (
          <CompanionPairingModal
            isOpen={companionPairingOpen}
            onClose={() => {
              setCompanionPairingOpen(false);
              setRecentlyPairedDevice(null);
            }}
            liveStatus={companionStatus}
            recentlyPairedDevice={recentlyPairedDevice}
            onStatusChange={setCompanionStatus}
            onNotify={notify}
          />
        )}

        {stickyWorkspaceSandboxMounted && lastWorkspaceSandboxIdRef.current && (
          <IsolatedWorkspaceModal
            open={Boolean(workspaceSandboxId)}
            workspaceId={workspaceSandboxId ?? lastWorkspaceSandboxIdRef.current}
            editorLabel={editorLabel}
            onClose={() => setWorkspaceSandboxId(null)}
            onWorkspaceDeleted={(wsId, deletedRunIds) =>
              handleIsolatedWorkspaceDeleted(wsId, deletedRunIds)
            }
            onUseLiveUrlInVerification={
              activeRun
                ? (liveUrl) => {
                    setVerificationInitialLiveUrl(liveUrl);
                    handleOpenVerificationStudio('e2e');
                  }
                : undefined
            }
            onNotify={notify}
          />
        )}

        {stickyUpdateModalMounted && updateState.update && (
          <AppUpdateModal
            isOpen={updateModalOpen}
            phase={updateState.phase}
            update={updateState.update}
            progress={updateState.progress}
            errorMessage={updateState.errorMessage}
            onClose={() => {
              if (updateState.phase !== 'installing') {
                setUpdateModalOpen(false);
              }
            }}
            onStartDownload={() => void handleStartUpdateDownload()}
            onInstallAndRelaunch={() => void handleInstallAndRelaunchUpdate()}
            onSkipVersion={handleSkipUpdateVersion}
            onOpenReleasePage={() => {
              const url = updateState.update?.openReleaseUrl;
              if (url) {
                void openExternalUrl(url);
              } else {
                void openGitHubReleases();
              }
            }}
          />
        )}
      </Suspense>

      <ActionConfirmModal
        open={completionOpen}
        tone={completionMode === 'request-changes' ? 'amber' : 'emerald'}
        icon={<CheckCircle2 className="h-5 w-5" />}
        title={`${completionMode === 'request-changes' ? 'Gửi yêu cầu sửa' : 'Hoàn thành review'}${activeRun?.pr.number ? ` PR #${activeRun.pr.number}` : ''}`}
        subtitle={activeRun?.pr.title}
        summary={acceptedCount ? `${acceptedCount} góp ý cần sửa` : 'Không có góp ý cần sửa'}
        bullets={[]}
        banner={
          <>
            {completionOpen && completionMode === 'request-changes' && (
              <ul aria-label="Góp ý sẽ gửi" className="max-h-52 space-y-2 overflow-auto rounded-xl bg-[var(--bg-surface)] p-3 text-xs">
                {nonShadowFindings.filter((finding) => finding.decision === 'accepted').map((finding) => (
                  <li key={finding.id} className="break-words">
                    <p className="mb-0.5 font-medium text-[var(--text-muted)]">{finding.filePath}:{finding.line}</p>
                    <p>{finding.editedMessage || finding.message}</p>
                  </li>
                ))}
              </ul>
            )}
            {completionError && <p role="alert" className="text-xs text-rose-600 dark:text-rose-300">{completionError}</p>}
            {checkedTarget?.status === 'unavailable' && activeRun && (
              <button
                type="button"
                onClick={() => void refreshCompletionTarget(activeRun.id)}
                className="self-start text-xs font-medium text-[var(--text-primary)] underline"
              >
                Kiểm tra lại GitHub
              </button>
            )}
          </>
        }
        note={
          blockedApproval
            ? blockedApproval.detail
            : checkedTarget?.message ?? (!githubCompletion
              ? 'Kết quả được lưu trong PrismReview.'
              : !checkedTarget ? 'Đang kiểm tra commit và tài khoản trên GitHub…'
                : completionMode === 'approve'
                  ? 'Xác nhận sẽ gửi phê duyệt lên GitHub.'
                  : 'Xác nhận sẽ gửi yêu cầu sửa lên GitHub.')
        }
        confirmLabel={completionActionLabel}
        confirmDisabled={!readyToConclude || (!canCompleteLocally && checkedTarget?.status !== 'ready') ||
          Boolean(blockedApproval)}
        busy={completionBusy}
        onConfirm={() => void handleCompleteReview()}
        onCancel={() => setCompletionDialog(null)}
      />

      {/* Topbar Task Confirmation Dialog — Clear explanation before executing tasks */}
      {(() => {
        const prLabel = activeRun
          ? `${activeRun.pr.number ? `#${activeRun.pr.number} ` : ''}${activeRun.pr.title}`
          : '';
        const providerMeta = PROVIDER_META[provider];
        const isWt = Boolean(activeRun && inferWorkingTreeMode(activeRun.pr));
        const modalConfig: Omit<ActionConfirmModalProps, 'open' | 'onCancel'> | null =
          pendingTaskConfirm === 'rescan' && activeRun
            ? {
                tone: 'violet',
                icon: <RefreshCw className="h-5 w-5" />,
                title: isWt
                  ? 'Quét lại Working Tree?'
                  : 'Quét lại PR (Incremental Re-Review)?',
                subtitle: `${activeRun.repoName} · ${prLabel}`,
                summary:
                  'PrismReview sẽ kéo diff mới nhất và đối chiếu Delta với phiên hiện tại để phát hiện lỗi mới hoặc đánh dấu các lỗi bạn vừa sửa.',
                bullets: [
                  {
                    label: 'Bảo toàn quyết định cũ',
                    detail:
                      'Các nhận xét đã Accept/Dismiss ở vùng code không đổi vẫn được giữ nguyên.'
                  },
                  {
                    label: 'Động cơ phân tích',
                    detail:
                      provider === 'ast-only'
                        ? `${providerMeta.label} — chạy 100% local, chi phí 0đ.`
                        : `${providerMeta.label} — chạy AST + AI cho các phần thay đổi mới.`
                  },
                  {
                    label: 'An toàn với Git',
                    detail: 'Chỉ đọc diff & cây code, không sửa file hoặc commit trong repo của bạn.'
                  }
                ],
                note:
                  repoUpdateNotice
                    ? 'Phát hiện repo vừa có thay đổi mới — nên quét lại để đồng bộ kết quả review.'
                    : 'Bạn có thể hủy phiên bất cứ lúc nào nếu không cần chờ quét xong.',
                confirmLabel: 'Bắt đầu quét lại',
                busy: rescanning,
                onConfirm: () => {
                  setPendingTaskConfirm(null);
                  void handleRescanRun();
                }
              }
            : pendingTaskConfirm === 'isolate-workspace' && activeRun
              ? {
                  tone: 'cyan',
                  icon: <Layers className="h-5 w-5" />,
                  title: 'Tạo thư mục cô lập riêng cho PR này?',
                  subtitle: `${activeRun.repoName} · ${prLabel}`,
                  summary:
                    'Tạo một bản checkout độc lập hoàn toàn cho PR này để bạn cài dependencies, chạy dev server và test trực tiếp trên máy local.',
                  bullets: [
                    {
                      label: 'Thư mục tách biệt',
                      detail:
                        'Được tạo riêng trong `~/.prism-review/workspaces/prs/` bằng Git worktree/clone, không đụng tới nhánh đang code dở.'
                    },
                    {
                      label: 'Chạy & Test ngay trên local',
                      detail:
                        'Tự nhận diện lệnh install / dev / test, cấp cổng riêng tránh trùng port và xem log realtime.'
                    },
                    {
                      label: 'Dọn dẹp 1 chạm',
                      detail:
                        'Sau khi review xong bạn có thể bấm nút xóa để gỡ sạch thư mục & giải phóng dung lượng.'
                    }
                  ],
                  note: 'Quá trình chuẩn bị thường mất vài giây tùy kích thước repo; không tốn token AI.',
                  confirmLabel: 'Tạo thư mục cô lập',
                  busy: isolatingActiveRun,
                  onConfirm: () => {
                    setPendingTaskConfirm(null);
                    void handleOpenActiveRunIsolatedWorkspace();
                  }
                }
              : pendingTaskConfirm === 'enable-live-watch' && activeRun
                ? {
                    tone: 'emerald',
                    icon: <Radio className="h-5 w-5" />,
                    title: 'Bật Live Watch tự động theo dõi?',
                    subtitle: `${activeRun.repoName} · ${isWt ? 'Working Tree' : activeRun.pr.headRef}`,
                    summary: isWt
                      ? 'Tự động phát hiện khi bạn lưu file, git add hoặc git commit và quét lại ngay để cập nhật số lỗi đã khắc phục.'
                      : 'Tự động phát hiện commit mới trên nhánh local và quét lại Delta ngay sau mỗi lần commit qua CLI.',
                    bullets: [
                      {
                        label: 'Quét nền siêu nhẹ (0đ)',
                        detail:
                          'Chạy phân tích AST cục bộ tự động, không gọi AI trả phí và không làm gián đoạn màn hình đang xem.'
                      },
                      {
                        label: 'Cập nhật Delta trực tiếp',
                        detail:
                          'Hiển thị ngay số lỗi vừa giảm (-N lỗi) trên thanh Topbar khi bạn fix code.'
                      },
                      {
                        label: 'Tắt dễ dàng',
                        detail: 'Bấm lại vào biểu tượng Live Watch bất cứ lúc nào để dừng theo dõi.'
                      }
                    ],
                    confirmLabel: 'Bật Live Watch',
                    onConfirm: () => {
                      setPendingTaskConfirm(null);
                      handleToggleLiveWatch();
                    }
                  }
                : pendingTaskConfirm === 'resume-ai' && activeRun
                  ? {
                      tone: 'amber',
                      icon: <Sparkles className="h-5 w-5" />,
                      title: 'Tiếp tục chạy các batch AI từ Checkpoint?',
                      subtitle: `${activeRun.repoName} · ${prLabel}`,
                      summary:
                        'Phiên review trước tạm dừng do giới hạn tốc độ (rate-limit). PrismReview sẽ tiếp tục chạy nốt các batch còn lại từ điểm đã lưu.',
                      bullets: [
                        {
                          label: 'Không chạy lại phần đã xong',
                          detail:
                            'Toàn bộ nhận xét & checkpoint đã hoàn thành trước đó được tái sử dụng nguyên vẹn.'
                        },
                        {
                          label: 'Động cơ AI',
                          detail: `Tiếp tục với ${PROVIDER_META[activeRun.provider].label}.`
                        }
                      ],
                      confirmLabel: 'Tiếp tục quét AI',
                      busy: startingRun,
                      onConfirm: () => {
                        setPendingTaskConfirm(null);
                        void handleResumeRun(activeRun);
                      }
                    }
                  : null;

        return (
          <ActionConfirmModal
            open={Boolean(modalConfig)}
            tone={modalConfig?.tone ?? 'violet'}
            icon={modalConfig?.icon ?? <RefreshCw className="h-5 w-5" />}
            title={modalConfig?.title ?? ''}
            subtitle={modalConfig?.subtitle}
            summary={modalConfig?.summary ?? ''}
            bullets={modalConfig?.bullets ?? []}
            note={modalConfig?.note}
            confirmLabel={modalConfig?.confirmLabel ?? 'Xác nhận'}
            busy={modalConfig?.busy}
            onConfirm={modalConfig?.onConfirm ?? (() => setPendingTaskConfirm(null))}
            onCancel={() => setPendingTaskConfirm(null)}
          />
        );
      })()}

      {/* Interactive UI X-Ray Mode + Global Rich Hover Hints */}
      <UiGuideOverlay
        xrayActive={uiXRayActive}
        detailedHintsEnabled={detailedHintsEnabled}
        onExitXRay={() => setUiXRayActive(false)}
        onOpenDictionary={(q) => handleOpenGuideHub('dictionary', q ?? '')}
      />

      {/* Bottom-Right macOS HUD Toasts (with Undo Action Support) */}
      <ToastHost toasts={toasts} onDismiss={dismissToast} />
    </div>
  );
};
