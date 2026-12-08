import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Check,
  CheckCircle2,
  ChevronDown,
  Coins,
  Copy,
  Cpu,
  Dna,
  ExternalLink,
  FileDiff,
  FolderGit2,
  FolderOpen,
  GitBranch,
  GitPullRequest,
  History,
  Inbox,
  Loader2,
  Play,
  RefreshCw,
  RotateCcw,
  Search,
  Sparkles,
  Trash2,
  Wallet,
  X
} from 'lucide-react';
import type {
  AiBudgetStatusResponse,
  AiEstimateResponse,
  EnvironmentStatus,
  InboxPrItem,
  InboxResponse,
  PrSummary,
  ReviewProvider,
  ReviewRun,
  WorkingTreeMode
} from '@prism/shared';
import {
  apiClient,
  ENGINE_URL,
  isTauri,
  openExternalUrl,
  pickDirectoryNative,
  type RepoInfoResponse
} from '../api/client';
import {
  formatCompactDiffStat,
  formatCompactTokens,
  formatRelativeTime,
  formatUsd,
  formatVnd,
  healthScoreColor,
  PROVIDER_META
} from '../utils/format';
import { PrismLogoMark } from './TitleBar';

interface WelcomeSetupProps {
  envStatus: EnvironmentStatus | null;
  engineOffline: boolean;
  onRetryHealth: () => void;
  provider: ReviewProvider;
  onChangeProvider: (provider: ReviewProvider) => void;
  repoPath: string;
  recentRepos: string[];
  repoInfo: RepoInfoResponse | null;
  loadingRepo: boolean;
  repoError: string | null;
  onLoadRepo: (path: string) => void;
  onScanDna: (path: string) => Promise<void>;
  scanningDna: boolean;
  recentRuns: ReviewRun[];
  onStartDemo: (provider: ReviewProvider) => void;
  onStartPrReview: (opts: {
    repoPath: string;
    prNumber?: number;
    baseRef?: string;
    headRef?: string;
    provider: ReviewProvider;
  }) => void;
  onStartWorkingTreeReview?: (repoPath: string, mode: WorkingTreeMode) => void;
  onStartInboxPrReview?: (item: InboxPrItem) => void;
  onOpenRun: (runId: string) => void;
  onResumeRun: (run: ReviewRun) => void;
  onDeleteRun: (runId: string) => void;
  onNotify: (kind: 'success' | 'error' | 'info', title: string, description?: string) => void;
  starting: boolean;
  showOnboardingBanner?: boolean;
  onStartTour?: () => void;
  onOpenGuideHub?: () => void;
  onDismissOnboarding?: () => void;
  aiBudgetStatus?: AiBudgetStatusResponse | null;
  onOpenAiBudget?: () => void;
  autopilotEnabled?: boolean;
  autopilotUnread?: number;
  onOpenAutopilot?: () => void;
  onOpenTeamMemory?: () => void;
}

const CLI_SETUP_COMMANDS: Record<
  'gh' | 'claude' | 'codex' | 'prism-cli',
  { title: string; command: string; note: string }
> = {
  gh: {
    title: 'Cài đặt & đăng nhập GitHub CLI',
    command: 'brew install gh && gh auth login',
    note: 'Cần thiết để tự động nạp danh sách PR và đẩy nhận xét trực tiếp lên GitHub.'
  },
  claude: {
    title: 'Cài đặt Claude Code CLI (dùng gói Claude Sub của bạn)',
    command: 'npm i -g @anthropic-ai/claude-code',
    note: 'Chạy `claude` lần đầu để đăng nhập bằng tài khoản Claude Pro/Max hiện có.'
  },
  codex: {
    title: 'Cài đặt OpenAI Codex CLI (dùng gói ChatGPT/Codex Sub của bạn)',
    command: 'npm i -g @openai/codex',
    note: 'Chạy `codex` lần đầu để đăng nhập bằng tài khoản ChatGPT Plus/Pro.'
  },
  'prism-cli': {
    title: 'Cài đặt Terminal CLI (prism .) & Skill Claude Code (/prism-review)',
    command: 'node packages/engine/dist/cli.js install-cli',
    note: 'Chạy từ thư mục PrismReview để cài lệnh `prism .`, `prism . --pr <số>` vào PATH và đăng ký skill `/prism-review` cho Claude Code.'
  }
};

const INBOX_ROLE_PRIORITY: Record<InboxPrItem['role'], number> = {
  'review-requested': 0,
  authored: 1,
  'local-repo': 2
};

function sumRecordValues(obj?: Record<string, number>): number {
  if (!obj) return 0;
  let total = 0;
  for (const val of Object.values(obj)) {
    if (typeof val === 'number' && Number.isFinite(val)) total += val;
  }
  return total;
}

function normalizeRepoPathKey(p?: string): string {
  return (p ?? '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
}

function repoBasename(p: string): string {
  return p.replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean).pop() || p;
}

function getRunModeBadge(run: ReviewRun): { label: string; cls: string; title: string } {
  const isWorkingTree =
    run.pr.source === 'working-tree' || run.pr.headRef === 'WORKING_TREE';

  if (isWorkingTree) {
    return {
      label: 'Working Tree',
      cls: 'bg-amber-500/14 text-amber-700 dark:text-amber-300',
      title: `Working Tree · ${PROVIDER_META[run.provider].label}`
    };
  }

  switch (run.provider) {
    case 'ast-only':
      return {
        label: 'AST',
        cls: 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300',
        title: PROVIDER_META['ast-only'].label
      };
    case 'claude-cli':
      return {
        label: 'Claude',
        cls: 'bg-orange-500/12 text-orange-700 dark:text-orange-300',
        title: PROVIDER_META['claude-cli'].label
      };
    case 'codex-cli':
      return {
        label: 'Codex',
        cls: 'bg-sky-500/12 text-sky-700 dark:text-sky-300',
        title: PROVIDER_META['codex-cli'].label
      };
    case 'both':
      return {
        label: 'Both',
        cls: 'bg-violet-500/14 text-violet-700 dark:text-violet-300',
        title: PROVIDER_META.both.label
      };
  }
}

export const WelcomeSetup: React.FC<WelcomeSetupProps> = ({
  envStatus,
  engineOffline,
  onRetryHealth,
  provider,
  onChangeProvider,
  repoPath,
  recentRepos,
  repoInfo,
  loadingRepo,
  repoError,
  onLoadRepo,
  onScanDna,
  scanningDna,
  recentRuns,
  onStartDemo,
  onStartPrReview,
  onStartWorkingTreeReview,
  onStartInboxPrReview,
  onOpenRun,
  onResumeRun,
  onDeleteRun,
  onNotify,
  starting,
  showOnboardingBanner = false,
  onStartTour,
  onOpenGuideHub,
  onDismissOnboarding,
  aiBudgetStatus,
  onOpenAiBudget
}) => {
  const [pathInput, setPathInput] = useState(repoPath);
  const [selectedPr, setSelectedPr] = useState<PrSummary | null>(null);
  const [sourceTab, setSourceTab] = useState<'prs' | 'branches' | 'working-tree'>('prs');
  const [workingTreeMode, setWorkingTreeMode] = useState<WorkingTreeMode>('all');
  const [baseBranch, setBaseBranch] = useState('main');
  const [headBranch, setHeadBranch] = useState('');
  const [prSearch, setPrSearch] = useState('');
  const [runSearch, setRunSearch] = useState('');
  const [runScope, setRunScope] = useState<'all' | 'repo'>('all');
  const [rightTab, setRightTab] = useState<'recent' | 'inbox'>('recent');
  const [inboxData, setInboxData] = useState<InboxResponse | null>(null);
  const [loadingInbox, setLoadingInbox] = useState(false);
  const [inboxError, setInboxError] = useState<string | null>(null);
  const [inboxSearch, setInboxSearch] = useState('');
  const [browseHint, setBrowseHint] = useState<string | null>(null);
  const [setupPopover, setSetupPopover] = useState<'gh' | 'claude' | 'codex' | 'prism-cli' | null>(null);
  const [providerMenuOpen, setProviderMenuOpen] = useState(false);
  const [copiedCmdKey, setCopiedCmdKey] = useState<string | null>(null);
  const [costEstimate, setCostEstimate] = useState<AiEstimateResponse | null>(null);
  const [loadingEstimate, setLoadingEstimate] = useState(false);

  const pathInputRef = useRef<HTMLInputElement | null>(null);
  const setupPopoverRef = useRef<HTMLDivElement | null>(null);
  const providerMenuRef = useRef<HTMLDivElement | null>(null);
  const inboxReqSeqRef = useRef(0);
  const estimateSeqRef = useRef(0);
  const loadedRepoKeyRef = useRef<string | null>(null);

  useEffect(() => {
    setPathInput(repoPath);
  }, [repoPath]);

  useEffect(() => {
    if (!setupPopover) return;
    const onDocClick = (e: MouseEvent) => {
      if (setupPopoverRef.current && !setupPopoverRef.current.contains(e.target as Node)) {
        setSetupPopover(null);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setSetupPopover(null);
      }
    };
    window.addEventListener('mousedown', onDocClick);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('mousedown', onDocClick);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [setupPopover]);

  useEffect(() => {
    if (!providerMenuOpen) return;
    const onDocClick = (e: MouseEvent) => {
      if (providerMenuRef.current && !providerMenuRef.current.contains(e.target as Node)) {
        setProviderMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setProviderMenuOpen(false);
      }
    };
    window.addEventListener('mousedown', onDocClick);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('mousedown', onDocClick);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [providerMenuOpen]);

  // Reset PR/branch selection ONLY when switching to a different repository (NOT on Repo DNA refresh — S1-C1-15)
  useEffect(() => {
    if (!repoInfo) {
      loadedRepoKeyRef.current = null;
      setBaseBranch('');
      setHeadBranch('');
      return;
    }
    const nextRepoKey = `${normalizeRepoPathKey(repoPath)}::${repoInfo.repoName}`;
    if (loadedRepoKeyRef.current === nextRepoKey) {
      // Keep current tab/selection intact; only reconcile selectedPr if it vanished
      setSelectedPr((prev) =>
        prev && repoInfo.prs.some((p) => p.id === prev.id) ? prev : (repoInfo.prs[0] ?? null)
      );
      if (repoInfo.branches.length === 0) {
        setBaseBranch('');
        setHeadBranch('');
      }
      return;
    }
    loadedRepoKeyRef.current = nextRepoKey;
    setSelectedPr(repoInfo.prs[0] ?? null);
    setPrSearch('');
    setWorkingTreeMode('all');
    if (repoInfo.branches.length > 0) {
      const preferredBase =
        repoInfo.branches.find((b) => b === 'main' || b === 'master' || b === 'develop') ??
        repoInfo.branches[0];
      setBaseBranch(preferredBase);
      setHeadBranch(
        repoInfo.currentBranch && repoInfo.currentBranch !== preferredBase
          ? repoInfo.currentBranch
          : repoInfo.branches.find((b) => b !== preferredBase) ?? repoInfo.currentBranch ?? preferredBase
      );
    } else {
      setBaseBranch('');
      setHeadBranch('');
    }
    if (repoInfo.prs.length > 0) {
      setSourceTab('prs');
    } else if ((repoInfo.workingTree?.totalFiles ?? 0) > 0) {
      setSourceTab('working-tree');
    } else if (repoInfo.branches.length > 0) {
      setSourceTab('branches');
    }
  }, [repoInfo, repoPath]);

  const fetchInbox = useCallback(async () => {
    if (engineOffline) return;
    const seq = ++inboxReqSeqRef.current;
    setLoadingInbox(true);
    setInboxError(null);
    try {
      const uniquePaths = Array.from(
        new Set([...(repoPath ? [repoPath] : []), ...recentRepos].filter(Boolean))
      );
      const res = await apiClient.getInbox(uniquePaths);
      if (seq === inboxReqSeqRef.current) {
        setInboxData(res);
      }
    } catch (err) {
      if (seq === inboxReqSeqRef.current) {
        setInboxError(
          err instanceof Error ? err.message : 'Không thể tải danh sách PR Inbox từ Engine.'
        );
      }
    } finally {
      if (seq === inboxReqSeqRef.current) {
        setLoadingInbox(false);
      }
    }
  }, [engineOffline, recentRepos, repoPath]);

  // Auto-refresh Inbox when user is on Inbox tab and Engine comes online or local repos change (S1-C1-16, S2-C1-NEW-09)
  useEffect(() => {
    if (rightTab === 'inbox' && !engineOffline) {
      void fetchInbox();
    }
  }, [rightTab, engineOffline, fetchInbox]);

  const handleSelectRightTab = (next: 'recent' | 'inbox') => {
    setRightTab(next);
  };

  const handleReviewInboxItem = (item: InboxPrItem) => {
    if (onStartInboxPrReview) {
      onStartInboxPrReview(item);
      return;
    }
    if (item.localRepoPath) {
      onStartPrReview({
        repoPath: item.localRepoPath,
        prNumber: item.number,
        baseRef: item.baseRef,
        headRef: item.headRef,
        provider
      });
    }
  };

  const handleBrowseFolder = async () => {
    setBrowseHint(null);
    const picked = await pickDirectoryNative();
    if (picked) {
      setPathInput(picked);
      onLoadRepo(picked);
      return;
    }
    // In Tauri desktop, null simply means user pressed Cancel in native Finder dialog (S1-C1-24)
    if (isTauri()) {
      return;
    }
    pathInputRef.current?.focus();
    const hint =
      'Trình duyệt web không hỗ trợ chọn thư mục hệ thống — hãy dán đường dẫn repo trực tiếp vào ô bên cạnh rồi bấm Nạp.';
    setBrowseHint(hint);
    onNotify('info', 'Dán đường dẫn Git Repository', hint);
  };

  const handleLoadSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = pathInput.trim();
    if (trimmed) {
      setBrowseHint(null);
      onLoadRepo(trimmed);
    }
  };

  const hardwareLabel = useMemo(() => {
    if (!envStatus) return null;
    const isArm = envStatus.arch === 'arm64' || envStatus.cpuModel?.includes('Apple');
    return isArm ? 'Apple Silicon' : envStatus.arch.toUpperCase();
  }, [envStatus]);

  const hardwareTooltip = useMemo(() => {
    if (!hardwareLabel) return undefined;
    return envStatus?.memoryGb ? `${hardwareLabel} · ${envStatus.memoryGb}GB RAM` : hardwareLabel;
  }, [envStatus?.memoryGb, hardwareLabel]);

  const filteredPrs = useMemo(() => {
    if (!repoInfo) return [];
    const q = prSearch.trim().toLowerCase();
    if (!q) return repoInfo.prs;
    return repoInfo.prs.filter(
      (pr) =>
        pr.title.toLowerCase().includes(q) ||
        pr.author.toLowerCase().includes(q) ||
        pr.headRef.toLowerCase().includes(q) ||
        (pr.number ? `#${pr.number}`.includes(q) || String(pr.number).includes(q) : false)
    );
  }, [repoInfo, prSearch]);

  const normalizedRepoPath = normalizeRepoPathKey(repoPath);

  const filteredRuns = useMemo(() => {
    const q = runSearch.trim().toLowerCase();
    return recentRuns.filter((r) => {
      if (
        runScope === 'repo' &&
        normalizedRepoPath &&
        normalizeRepoPathKey(r.repoPath) !== normalizedRepoPath
      ) {
        return false;
      }
      if (!q) return true;
      return (
        r.pr.title.toLowerCase().includes(q) ||
        r.repoName.toLowerCase().includes(q) ||
        (r.pr.number ? `#${r.pr.number}`.includes(q) || String(r.pr.number).includes(q) : false)
      );
    });
  }, [recentRuns, runSearch, runScope, normalizedRepoPath]);

  const filteredInboxItems = useMemo(() => {
    const items = inboxData?.items ?? [];
    const sorted = [...items].sort((a, b) => {
      const roleDiff = INBOX_ROLE_PRIORITY[a.role] - INBOX_ROLE_PRIORITY[b.role];
      if (roleDiff !== 0) return roleDiff;
      return Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
    });
    const q = inboxSearch.trim().toLowerCase();
    if (!q) return sorted;
    return sorted.filter(
      (item) =>
        item.title.toLowerCase().includes(q) ||
        item.repoFullName.toLowerCase().includes(q) ||
        item.author.toLowerCase().includes(q) ||
        item.headRef.toLowerCase().includes(q) ||
        `#${item.number}`.includes(q) ||
        String(item.number).includes(q)
    );
  }, [inboxData, inboxSearch]);

  const workingTree = repoInfo?.workingTree;
  const workingTreeTotal = workingTree?.totalFiles ?? 0;
  const workingTreeModeCount = useMemo(() => {
    if (!workingTree) return 0;
    if (workingTreeMode === 'staged') return workingTree.stagedFiles;
    if (workingTreeMode === 'unstaged') {
      return workingTree.unstagedFiles + workingTree.untrackedFiles;
    }
    return workingTree.totalFiles;
  }, [workingTree, workingTreeMode]);

  const sameBranches = Boolean(
    sourceTab === 'branches' && baseBranch && headBranch && baseBranch === headBranch
  );

  // Live pre-scan AI token & USD/VND cost estimator (updates whenever provider, target, or budget/cache state changes)
  useEffect(() => {
    if (engineOffline) {
      estimateSeqRef.current++;
      setLoadingEstimate(false);
      setCostEstimate(null);
      return;
    }
    // Don't display a misleading estimate when the selected tab has nothing to review
    if (
      repoInfo &&
      ((sourceTab === 'prs' && !selectedPr) ||
        (sourceTab === 'working-tree' && workingTreeModeCount === 0) ||
        (sourceTab === 'branches' && (!baseBranch || !headBranch || baseBranch === headBranch)))
    ) {
      estimateSeqRef.current++;
      setLoadingEstimate(false);
      setCostEstimate(null);
      return;
    }

    const seq = ++estimateSeqRef.current;
    const timer = window.setTimeout(() => {
      setLoadingEstimate(true);
      const req = repoInfo
        ? sourceTab === 'prs' && selectedPr
          ? {
              provider,
              mode: 'pr' as const,
              repoPath,
              changedFiles: selectedPr.changedFiles,
              additions: selectedPr.additions,
              deletions: selectedPr.deletions,
              smartScope: true
            }
          : sourceTab === 'working-tree'
            ? {
                provider,
                mode: 'working-tree' as const,
                repoPath,
                changedFiles: workingTreeModeCount,
                smartScope: true
              }
            : {
                provider,
                mode: 'branches' as const,
                repoPath,
                changedFiles: 18,
                smartScope: true
              }
        : {
            provider,
            mode: 'demo' as const,
            smartScope: true
          };

      void apiClient
        .estimateAiCost(req)
        .then((res) => {
          if (seq === estimateSeqRef.current) {
            setCostEstimate(res);
          }
        })
        .catch(() => {
          if (seq === estimateSeqRef.current) {
            setCostEstimate(null);
          }
        })
        .finally(() => {
          if (seq === estimateSeqRef.current) {
            setLoadingEstimate(false);
          }
        });
    }, 120);

    return () => window.clearTimeout(timer);
  }, [
    engineOffline,
    provider,
    repoInfo,
    repoPath,
    sourceTab,
    selectedPr,
    workingTreeModeCount,
    baseBranch,
    headBranch,
    aiBudgetStatus?.settings.updatedAt,
    aiBudgetStatus?.cacheStats.cachedEntries,
    aiBudgetStatus?.monthUsage.costUsd
  ]);

  const budgetAlertLevel = useMemo(() => {
    if (!aiBudgetStatus) return 'ok';
    if (aiBudgetStatus.alerts.some((a) => a.level === 'exceeded')) return 'exceeded';
    if (aiBudgetStatus.alerts.some((a) => a.level === 'warning')) return 'warning';
    return 'ok';
  }, [aiBudgetStatus]);

  const readyPathToLoad = pathInput.trim() || repoPath.trim();
  const hasPendingRepoPath = repoPath.trim().length > 0 || pathInput.trim().length > 0;

  const ghReady = Boolean(envStatus?.gh.installed && envStatus?.gh.authenticated);
  const claudeReady = Boolean(envStatus?.claude.installed);
  const codexReady = Boolean(envStatus?.codex.installed);

  const handleCopyCliCmd = async (key: string, cmd: string) => {
    try {
      await navigator.clipboard.writeText(cmd);
      setCopiedCmdKey(key);
      onNotify('success', 'Đã copy lệnh cài đặt vào Clipboard');
      window.setTimeout(() => {
        setCopiedCmdKey((prev) => (prev === key ? null : prev));
      }, 1800);
    } catch {
      onNotify('error', 'Không thể copy vào Clipboard', cmd);
    }
  };

  const hasRealGitHubPrs = Boolean(repoInfo?.prs.some((p) => p.source === 'github-pr'));
  const prTabLabel =
    repoInfo && repoInfo.prs.length > 0 && !hasRealGitHubPrs ? 'Nhánh PR Local' : 'GitHub PRs';

  return (
    <div className="prism-aura relative flex min-h-0 flex-1 flex-col overflow-y-auto px-4 py-4 sm:px-6 lg:overflow-hidden">
      <div className="flex min-h-0 w-full flex-1 flex-col gap-4">
        {/* Offline Engine Warning */}
        {engineOffline && (
          <div className="flex shrink-0 items-center justify-between gap-4 rounded-xl bg-amber-500/12 px-4 py-2.5">
            <div className="flex items-center gap-3">
              <AlertTriangle className="h-4 w-4 shrink-0 text-amber-700 dark:text-amber-400" />
              <div className="text-xs">
                <span className="font-semibold text-amber-700 dark:text-amber-300">
                  PrismReview Engine chưa sẵn sàng
                </span>
                <span className="ml-2 text-[var(--text-secondary)]">
                  Đang chờ server local tại <code className="font-mono">{ENGINE_URL}</code> khởi động...
                </span>
              </div>
            </div>
            <button
              type="button"
              onClick={onRetryHealth}
              className="flex shrink-0 items-center gap-1.5 rounded-lg bg-amber-500/18 px-3 py-1.5 text-xs font-medium text-amber-700 transition-colors hover:bg-amber-500/26 dark:text-amber-200"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              Thử lại
            </button>
          </div>
        )}

        {/* Compact macOS Native Workspace Header (~56px, single row on desktop) */}
        <header className="flex min-h-[52px] shrink-0 flex-wrap items-center justify-between gap-3 py-0.5">
          {/* Left: Subtle Prism Logo Tile + Workspace Title & Technical Subtitle */}
          <div className="flex min-w-0 items-center gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-[var(--bg-surface)] shadow-[var(--shadow-card)]">
              <PrismLogoMark size={28} />
            </div>
            <div className="min-w-0">
              <h1 className="truncate text-[17px] font-semibold leading-tight tracking-tight text-[var(--text-primary)]">
                Không gian làm việc
              </h1>
              <p className="mt-0.5 truncate text-[11.5px] leading-tight text-[var(--text-muted)]">
                Code Review · Archify · E2E Runtime · Local-first
              </p>
            </div>
          </div>

          {/* Right: Compact Telemetry Status Pills + CLI Install Pill + Understated Demo Pill */}
          <div
            className="relative flex flex-wrap items-center justify-end gap-1.5"
            ref={setupPopoverRef}
          >
            <EnvPill
              label="gh"
              ready={ghReady}
              active={setupPopover === 'gh'}
              title={`gh CLI — ${
                envStatus?.gh.authenticated
                  ? 'Đã đăng nhập (bấm xem lệnh)'
                  : envStatus?.gh.installed
                    ? 'Chưa đăng nhập (bấm xem lệnh)'
                    : 'Chưa cài đặt (bấm xem lệnh)'
              }`}
              onClick={() => setSetupPopover((v) => (v === 'gh' ? null : 'gh'))}
            />
            <EnvPill
              label="Claude"
              ready={claudeReady}
              active={setupPopover === 'claude'}
              title={`Claude Code CLI — ${
                claudeReady ? 'Sẵn sàng (bấm xem lệnh)' : 'Chưa cài đặt (bấm xem lệnh)'
              }`}
              onClick={() => setSetupPopover((v) => (v === 'claude' ? null : 'claude'))}
            />
            <EnvPill
              label="Codex"
              ready={codexReady}
              active={setupPopover === 'codex'}
              title={`OpenAI Codex CLI — ${
                codexReady ? 'Sẵn sàng (bấm xem lệnh)' : 'Chưa cài đặt (bấm xem lệnh)'
              }`}
              onClick={() => setSetupPopover((v) => (v === 'codex' ? null : 'codex'))}
            />
            {hardwareLabel && (
              <div
                title={hardwareTooltip}
                className="inline-flex h-7 items-center gap-1.5 rounded-full bg-[var(--bg-surface)] px-2.5 text-[11px] font-medium text-[var(--text-secondary)] shadow-[var(--shadow-card)]"
              >
                <Cpu className="h-3 w-3 shrink-0 text-[var(--text-muted)]" />
                <span className="whitespace-nowrap">{hardwareLabel}</span>
              </div>
            )}
            <button
              type="button"
              onClick={() => setSetupPopover((v) => (v === 'prism-cli' ? null : 'prism-cli'))}
              title="Cài đặt Terminal CLI (prism .) & Skill Claude Code /prism-review"
              className={`inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-full px-2.5 font-mono text-[11px] font-medium transition-colors ${
                setupPopover === 'prism-cli'
                  ? 'bg-[var(--bg-active)] text-violet-700 dark:text-violet-200'
                  : 'bg-[var(--bg-surface)] text-[var(--text-secondary)] shadow-[var(--shadow-card)] hover:bg-[var(--bg-surface-2)] hover:text-[var(--text-primary)]'
              }`}
            >
              <span className="font-bold opacity-75">&gt;_</span>
              <span className="whitespace-nowrap">prism .</span>
            </button>

            {onOpenAiBudget && (
              <button
                type="button"
                onClick={onOpenAiBudget}
                title={
                  aiBudgetStatus
                    ? `Quản lý Hạn mức AI — Tháng này: ${formatUsd(aiBudgetStatus.monthUsage.costUsd)}${
                        aiBudgetStatus.settings.monthlyLimitUsd > 0
                          ? ` / ${formatUsd(aiBudgetStatus.settings.monthlyLimitUsd)}`
                          : ''
                      } · Hôm nay: ${formatCompactTokens(aiBudgetStatus.todayUsage.totalTokens)} tok`
                    : 'Mở Quản lý Hạn mức & Chi phí AI'
                }
                className={`inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-full px-2.5 font-mono text-[11px] font-medium transition-colors ${
                  budgetAlertLevel === 'exceeded'
                    ? 'bg-rose-500/16 text-rose-700 hover:bg-rose-500/24 dark:text-rose-300'
                    : budgetAlertLevel === 'warning'
                      ? 'bg-amber-500/16 text-amber-800 hover:bg-amber-500/24 dark:text-amber-300'
                      : 'bg-[var(--bg-surface)] text-[var(--text-secondary)] shadow-[var(--shadow-card)] hover:bg-[var(--bg-surface-2)] hover:text-[var(--text-primary)]'
                }`}
              >
                <Wallet className="h-3 w-3 shrink-0 text-violet-700 dark:text-violet-300" />
                <span className="whitespace-nowrap tabular-nums">
                  {aiBudgetStatus
                    ? aiBudgetStatus.settings.monthlyLimitUsd > 0
                      ? `${formatUsd(aiBudgetStatus.monthUsage.costUsd)}/${formatUsd(aiBudgetStatus.settings.monthlyLimitUsd)}`
                      : `${formatUsd(aiBudgetStatus.monthUsage.costUsd)} AI`
                    : 'Hạn mức AI'}
                </span>
              </button>
            )}

            <button
              type="button"
              data-tour="launchpad-demo"
              disabled={starting || engineOffline}
              onClick={() => onStartDemo(provider)}
              title={
                !repoInfo && costEstimate && provider !== 'ast-only'
                  ? `Mở PR mẫu Angular 120+ file · Dự kiến ~${formatCompactTokens(costEstimate.totalTokens)} tok (${formatUsd(costEstimate.costUsd)} ≈ ${formatVnd(costEstimate.costVnd)})`
                  : 'Mở nhanh PR mẫu Angular 120+ file để trải nghiệm Cockpit'
              }
              className="ml-1 inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-full bg-violet-500/14 px-3 text-[11.5px] font-semibold text-violet-700 transition-colors hover:bg-violet-500/22 disabled:cursor-not-allowed disabled:opacity-45 dark:text-violet-300"
            >
              {starting ? (
                <Loader2 className="h-3 w-3 animate-spin" />
              ) : (
                <Play className="h-3 w-3 fill-current" />
              )}
              <span className="whitespace-nowrap">Mở PR mẫu</span>
            </button>

            {setupPopover && (
              <div className="prism-modal animate-fade-slide-up absolute right-0 top-9 z-40 w-[380px] max-w-[92vw] rounded-xl p-3.5 text-left">
                <div className="flex items-start justify-between gap-2">
                  <div className="text-xs font-semibold text-[var(--text-primary)]">
                    {CLI_SETUP_COMMANDS[setupPopover].title}
                  </div>
                  <button
                    type="button"
                    onClick={() => setSetupPopover(null)}
                    className="rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
                <div className="mt-2 flex items-center justify-between gap-2 rounded-lg bg-[var(--bg-code)] px-2.5 py-2">
                  <code className="truncate font-mono text-[11px] text-emerald-700 dark:text-emerald-300">
                    {CLI_SETUP_COMMANDS[setupPopover].command}
                  </code>
                  <button
                    type="button"
                    onClick={() =>
                      void handleCopyCliCmd(setupPopover, CLI_SETUP_COMMANDS[setupPopover].command)
                    }
                    className="inline-flex shrink-0 items-center gap-1 rounded-md bg-[var(--bg-surface-2)] px-2 py-1 text-[10.5px] font-medium text-[var(--text-secondary)] transition-colors hover:text-[var(--text-primary)]"
                  >
                    {copiedCmdKey === setupPopover ? (
                      <Check className="h-3 w-3 text-emerald-500" />
                    ) : (
                      <Copy className="h-3 w-3" />
                    )}
                    Copy
                  </button>
                </div>
                <p className="mt-2 text-[11px] leading-relaxed text-[var(--text-muted)]">
                  {CLI_SETUP_COMMANDS[setupPopover].note}
                </p>
              </div>
            )}
          </div>
        </header>

        {/* Subtle First-Run Onboarding Strip (dismissible, ~42px tall, zero modal takeover) */}
        {showOnboardingBanner && onStartTour && (
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-2.5 rounded-2xl bg-[var(--bg-surface)] px-4 py-2.5 shadow-[var(--shadow-card)]">
            <div className="flex min-w-0 items-center gap-2.5">
              <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-violet-500/20 via-indigo-500/18 to-cyan-500/20 text-violet-700 dark:text-violet-300">
                <Sparkles className="h-3.5 w-3.5" />
              </div>
              <div className="min-w-0 text-xs">
                <span className="font-semibold text-[var(--text-primary)]">
                  Mới dùng PrismReview?
                </span>{' '}
                <span className="text-[var(--text-secondary)]">
                  Khám phá trọn vẹn quy trình review PR 129 file, Archify &amp; TestSprite trong 60 giây.
                </span>
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              <button
                type="button"
                onClick={onStartTour}
                className="inline-flex h-7 items-center gap-1.5 rounded-full bg-violet-500/16 px-3 text-[11.5px] font-semibold text-violet-700 transition-colors hover:bg-violet-500/24 dark:text-violet-200"
              >
                <Play className="h-3 w-3 fill-current" />
                <span>Bắt đầu Tour 6 bước</span>
              </button>
              {onOpenGuideHub && (
                <button
                  type="button"
                  onClick={onOpenGuideHub}
                  className="inline-flex h-7 items-center gap-1 rounded-full bg-[var(--bg-surface-2)] px-2.5 text-[11.5px] font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  <span>Xem Cẩm nang</span>
                </button>
              )}
              {onDismissOnboarding && (
                <button
                  type="button"
                  onClick={onDismissOnboarding}
                  aria-label="Ẩn gợi ý hướng dẫn"
                  title="Ẩn gợi ý này (luôn mở lại được từ nút ?)"
                  className="flex h-7 w-7 items-center justify-center rounded-full text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          </div>
        )}

        {/* Primary 2-Column Full-Width Workspace */}
        <div className="grid min-h-0 flex-1 grid-cols-1 items-start gap-4 lg:grid-cols-12 lg:grid-rows-[minmax(0,1fr)]">
          {/* Left Column (7/8 cols): Mở Git Repository */}
          <section
            data-tour="launchpad-repo"
            className="prism-card flex min-h-0 flex-col overflow-y-auto rounded-2xl p-4 lg:col-span-7 lg:max-h-full xl:col-span-8"
          >
            <div className="flex shrink-0 items-center justify-between gap-2">
              <div className="min-w-0">
                <h2 className="text-[14px] font-semibold tracking-tight text-[var(--text-primary)]">
                  Mở Git Repository
                </h2>
                <p className="mt-0.5 text-xs text-[var(--text-muted)]">
                  Chọn thư mục project trên máy để tự động nạp GitHub PR, nhánh local hoặc thay đổi Working Tree.
                </p>
              </div>
              {repoInfo && (
                <button
                  type="button"
                  disabled={scanningDna}
                  onClick={() => onScanDna(repoPath)}
                  className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-[var(--bg-surface-2)] px-2.5 py-1.5 text-[11px] font-medium text-[var(--text-secondary)] transition-colors hover:text-[var(--text-primary)] hover:brightness-105"
                >
                  {scanningDna ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-violet-700 dark:text-violet-300" />
                  ) : (
                    <Dna className="h-3.5 w-3.5 text-amber-700 dark:text-amber-300" />
                  )}
                  {repoInfo.hasDna ? 'Cập nhật Repo DNA' : 'Quét Repo DNA'}
                </button>
              )}
            </div>

            {/* Folder Picker + Path Input */}
            <form onSubmit={handleLoadSubmit} className="mt-3.5 flex shrink-0 gap-2">
              <button
                type="button"
                onClick={() => void handleBrowseFolder()}
                className="flex shrink-0 items-center gap-1.5 rounded-xl bg-[var(--bg-surface-2)] px-3 py-2 text-xs font-medium text-[var(--text-primary)] transition-colors hover:brightness-105"
                title="Chọn thư mục dự án trên máy"
              >
                <FolderOpen className="h-3.5 w-3.5 text-violet-700 dark:text-violet-300" />
                Chọn thư mục
              </button>
              <input
                ref={pathInputRef}
                type="text"
                value={pathInput}
                onChange={(e) => {
                  setPathInput(e.target.value);
                  if (browseHint) setBrowseHint(null);
                }}
                placeholder="/Users/you/projects/angular-app"
                className="min-w-0 flex-1 rounded-xl bg-[var(--bg-surface-2)]/75 px-3 py-2 font-mono text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] transition-colors focus:bg-[var(--bg-surface-2)] focus:outline-none"
              />
              <button
                type="submit"
                disabled={loadingRepo || !pathInput.trim() || engineOffline}
                className="shrink-0 rounded-xl bg-[var(--bg-surface-2)] px-3.5 py-2 text-xs font-semibold text-[var(--text-primary)] transition-colors hover:brightness-105 disabled:opacity-45"
              >
                {loadingRepo ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : 'Nạp'}
              </button>
            </form>

            {browseHint && (
              <div className="mt-2 shrink-0 rounded-lg bg-sky-500/12 px-3 py-1.5 text-[11px] text-sky-700 dark:text-sky-300">
                {browseHint}
              </div>
            )}

            {/* Recent repos chips */}
            {recentRepos.length > 0 && (
              <div className="mt-2.5 flex shrink-0 flex-wrap items-center gap-1.5">
                <span className="text-[11px] text-[var(--text-muted)]">Gần đây:</span>
                {recentRepos.slice(0, 4).map((rp) => {
                  const name = repoBasename(rp);
                  const active = normalizeRepoPathKey(rp) === normalizedRepoPath;
                  return (
                    <button
                      key={rp}
                      type="button"
                      disabled={loadingRepo || engineOffline}
                      onClick={() => {
                        setPathInput(rp);
                        onLoadRepo(rp);
                      }}
                      className={`rounded-md px-2 py-0.5 font-mono text-[11px] transition-colors disabled:cursor-not-allowed disabled:opacity-45 ${
                        active
                          ? 'bg-violet-500/15 text-violet-700 dark:text-violet-300'
                          : 'bg-[var(--bg-surface-2)]/75 text-[var(--text-secondary)] hover:bg-[var(--bg-surface-2)] hover:text-[var(--text-primary)]'
                      }`}
                      title={rp}
                    >
                      {name}
                    </button>
                  );
                })}
              </div>
            )}

            {repoError && (
              <div className="mt-3 shrink-0 rounded-lg bg-rose-500/12 px-3 py-2 text-xs text-rose-700 dark:text-rose-300">
                {repoError}
              </div>
            )}

            {/* Loaded Repo PRs, Branches & Working Tree */}
            {repoInfo ? (
              <div className="mt-3.5 flex min-h-0 flex-initial flex-col">
                <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 pb-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => setSourceTab('prs')}
                      className={`flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-medium transition-colors ${
                        sourceTab === 'prs'
                          ? 'bg-[var(--bg-active)] text-[var(--text-primary)]'
                          : 'text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-secondary)]'
                      }`}
                    >
                      <GitPullRequest className="h-3.5 w-3.5" />
                      {prTabLabel}
                      <span className="rounded-full bg-[var(--bg-surface-2)] px-1.5 font-mono text-[10px] tabular-nums">
                        {repoInfo.prs.length}
                      </span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setSourceTab('branches')}
                      className={`flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-medium transition-colors ${
                        sourceTab === 'branches'
                          ? 'bg-[var(--bg-active)] text-[var(--text-primary)]'
                          : 'text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-secondary)]'
                      }`}
                    >
                      <GitBranch className="h-3.5 w-3.5" />
                      So sánh nhánh Local
                    </button>
                    <button
                      type="button"
                      onClick={() => setSourceTab('working-tree')}
                      className={`flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-medium transition-colors ${
                        sourceTab === 'working-tree'
                          ? 'bg-[var(--bg-active)] text-[var(--text-primary)]'
                          : 'text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-secondary)]'
                      }`}
                    >
                      <FileDiff className="h-3.5 w-3.5" />
                      Chưa commit
                      <span
                        className={`rounded-full px-1.5 font-mono text-[10px] tabular-nums ${
                          workingTreeTotal > 0
                            ? 'bg-amber-500/18 font-semibold text-amber-700 dark:text-amber-300'
                            : 'bg-[var(--bg-surface-2)] text-[var(--text-muted)]'
                        }`}
                      >
                        {workingTreeTotal}
                      </span>
                    </button>
                  </div>

                  {repoInfo.hasDna && (
                    <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/12 px-2 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-300">
                      <CheckCircle2 className="h-3 w-3" />
                      Repo DNA sẵn sàng
                    </span>
                  )}
                </div>

                {/* Subtle Working Tree quick-jump banner when uncommitted changes exist on another tab */}
                {workingTreeTotal > 0 && sourceTab !== 'working-tree' && (
                  <div className="mb-2.5 flex shrink-0 items-center justify-between gap-2 rounded-xl bg-amber-500/10 px-3 py-2 text-[11.5px]">
                    <div className="flex min-w-0 items-center gap-2 text-amber-800 dark:text-amber-200">
                      <FileDiff className="h-3.5 w-3.5 shrink-0 text-amber-700 dark:text-amber-300" />
                      <span className="truncate">
                        Đang có <strong className="font-semibold tabular-nums">{workingTreeTotal}</strong> file chưa commit trên nhánh{' '}
                        <code className="font-mono text-[11px]">{repoInfo.currentBranch}</code>
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() => setSourceTab('working-tree')}
                      className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-amber-500/16 px-2.5 py-1 text-[11px] font-semibold text-amber-800 transition-colors hover:bg-amber-500/24 dark:text-amber-200"
                    >
                      <span>Review ngay</span>
                      <ArrowRight className="h-3 w-3" />
                    </button>
                  </div>
                )}

                {sourceTab === 'prs' ? (
                  repoInfo.prs.length > 0 ? (
                    <div className="mt-1 flex min-h-0 flex-initial flex-col gap-2">
                      {/* PR Search Input */}
                      {repoInfo.prs.length > 1 && (
                        <div className="relative shrink-0">
                          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
                          <input
                            type="text"
                            value={prSearch}
                            onChange={(e) => setPrSearch(e.target.value)}
                            placeholder="Tìm theo #PR, tiêu đề, tác giả, nhánh..."
                            className="w-full rounded-lg bg-[var(--bg-surface-2)]/75 py-1.5 pl-8 pr-7 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] transition-colors focus:bg-[var(--bg-surface-2)] focus:outline-none"
                          />
                          {prSearch.length > 0 && (
                            <button
                              type="button"
                              onClick={() => setPrSearch('')}
                              className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-0.5 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                            >
                              <X className="h-3 w-3" />
                            </button>
                          )}
                        </div>
                      )}

                      <div className="flex max-h-[340px] min-h-0 flex-initial flex-col gap-1.5 overflow-y-auto pr-1 lg:max-h-none">
                        {filteredPrs.length === 0 ? (
                          <div className="py-6 text-center text-xs text-[var(--text-muted)]">
                            Không có PR nào khớp “{prSearch}”.
                          </div>
                        ) : (
                          filteredPrs.map((pr) => {
                            const isSelected = selectedPr?.id === pr.id;
                            const isLocalBranchPr = pr.source !== 'github-pr';
                            const totalDiffLines = pr.additions + pr.deletions;
                            const isHugeDiff = totalDiffLines >= 50_000;
                            const triggerDirectReview = () => {
                              if (starting || engineOffline) return;
                              setSelectedPr(pr);
                              onStartPrReview({
                                repoPath,
                                prNumber: pr.number,
                                baseRef: pr.baseRef,
                                headRef: pr.headRef,
                                provider
                              });
                            };
                            return (
                              <div
                                key={pr.id}
                                role="button"
                                tabIndex={0}
                                onClick={() => setSelectedPr(pr)}
                                onDoubleClick={triggerDirectReview}
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                                    e.preventDefault();
                                    triggerDirectReview();
                                  } else if (e.key === 'Enter' || e.key === ' ') {
                                    e.preventDefault();
                                    setSelectedPr(pr);
                                  }
                                }}
                                title="Bấm để chọn · Nhấn đúp để bắt đầu Review ngay"
                                className={`group flex cursor-pointer items-center justify-between gap-3 rounded-xl p-3 text-left transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500/50 ${
                                  isSelected
                                    ? 'bg-[var(--bg-active)]'
                                    : 'bg-[var(--bg-surface-2)]/55 hover:bg-[var(--bg-surface-2)]'
                                }`}
                              >
                                <div className="min-w-0 flex-1">
                                  <div className="flex items-center gap-1.5">
                                    {pr.number ? (
                                      <span className="font-mono text-xs font-semibold text-violet-700 tabular-nums dark:text-violet-300">
                                        #{pr.number}
                                      </span>
                                    ) : isLocalBranchPr ? (
                                      <span className="shrink-0 rounded bg-amber-500/16 px-1.5 py-0.5 font-mono text-[9.5px] font-semibold uppercase text-amber-800 dark:text-amber-300">
                                        LOCAL
                                      </span>
                                    ) : null}
                                    <span className="truncate text-xs font-semibold text-[var(--text-primary)]">
                                      {pr.title}
                                    </span>
                                    {isHugeDiff && (
                                      <span
                                        className="inline-flex shrink-0 items-center gap-0.5 rounded-full bg-amber-500/16 px-1.5 py-0.5 text-[9.5px] font-semibold text-amber-800 dark:text-amber-300"
                                        title={`Diff rất lớn (+${pr.additions.toLocaleString('en-US')} / -${pr.deletions.toLocaleString('en-US')} dòng) — kiểm tra có dính thư mục build/dist/vendor không`}
                                      >
                                        <AlertTriangle className="h-2.5 w-2.5" />
                                        <span>Nhánh lớn</span>
                                      </span>
                                    )}
                                  </div>
                                  <div className="mt-1 flex flex-nowrap items-center gap-1.5 overflow-hidden text-[11px] text-[var(--text-muted)]">
                                    <span className="shrink-0">@{pr.author}</span>
                                    <span className="shrink-0">·</span>
                                    <span className="min-w-0 truncate font-mono text-[10px]">
                                      {pr.headRef} → {pr.baseRef}
                                    </span>
                                    <span className="shrink-0">·</span>
                                    <span className="shrink-0 whitespace-nowrap">
                                      {formatRelativeTime(pr.updatedAt)}
                                    </span>
                                  </div>
                                </div>
                                <div className="flex shrink-0 items-center gap-2.5">
                                  <div
                                    className="flex flex-col items-end gap-1 font-mono text-[11px] tabular-nums"
                                    title={`+${pr.additions.toLocaleString('en-US')} / -${pr.deletions.toLocaleString('en-US')} dòng · ${pr.changedFiles} file`}
                                  >
                                    <span className="rounded bg-[var(--bg-surface-2)] px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)]">
                                      {pr.changedFiles} files
                                    </span>
                                    <div>
                                      <span className="text-emerald-700 dark:text-emerald-400">
                                        +{formatCompactDiffStat(pr.additions)}
                                      </span>{' '}
                                      <span className="text-rose-700 dark:text-rose-400">
                                        -{formatCompactDiffStat(pr.deletions)}
                                      </span>
                                    </div>
                                  </div>

                                  <button
                                    type="button"
                                    disabled={starting || engineOffline}
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      triggerDirectReview();
                                    }}
                                    title="Mở Review ngay cho PR/nhánh này"
                                    className={`inline-flex shrink-0 items-center gap-1 rounded-lg bg-violet-500/16 px-2.5 py-1.5 text-[11px] font-semibold text-violet-700 transition-all hover:bg-violet-500/26 disabled:opacity-45 dark:text-violet-300 ${
                                      isSelected
                                        ? 'opacity-100'
                                        : 'opacity-0 group-hover:opacity-100 focus-visible:opacity-100'
                                    }`}
                                  >
                                    <span>Review</span>
                                    <ArrowRight className="h-3 w-3" />
                                  </button>
                                </div>
                              </div>
                            );
                          })
                        )}
                      </div>
                    </div>
                  ) : (
                    <div className="mt-2 flex flex-1 flex-col items-center justify-center rounded-xl bg-[var(--bg-surface-2)]/55 p-6 text-center text-xs text-[var(--text-muted)]">
                      <p>
                        Không tìm thấy GitHub PR đang mở. Bạn có thể chuyển sang tab{' '}
                        <button
                          type="button"
                          onClick={() => setSourceTab('branches')}
                          className="font-medium text-violet-700 underline-offset-2 hover:underline dark:text-violet-300"
                        >
                          So sánh nhánh Local
                        </button>{' '}
                        để review trực tiếp từ Git.
                      </p>
                    </div>
                  )
                ) : sourceTab === 'branches' ? (
                  <div className="mt-2 flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto">
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      <div>
                        <label className="block text-[11px] font-medium text-[var(--text-muted)]">
                          Nhánh gốc (Base)
                        </label>
                        <select
                          value={baseBranch}
                          onChange={(e) => setBaseBranch(e.target.value)}
                          className="mt-1 w-full rounded-xl bg-[var(--bg-surface-2)] px-3 py-2 font-mono text-xs text-[var(--text-primary)] focus:brightness-105 focus:outline-none"
                        >
                          {repoInfo.branches.map((b) => (
                            <option key={b} value={b}>
                              {b}
                            </option>
                          ))}
                        </select>
                      </div>
                      <div>
                        <label className="block text-[11px] font-medium text-[var(--text-muted)]">
                          Nhánh cần review (Head)
                        </label>
                        <select
                          value={headBranch}
                          onChange={(e) => setHeadBranch(e.target.value)}
                          className="mt-1 w-full rounded-xl bg-[var(--bg-surface-2)] px-3 py-2 font-mono text-xs text-[var(--text-primary)] focus:brightness-105 focus:outline-none"
                        >
                          {repoInfo.branches.map((b) => (
                            <option key={b} value={b}>
                              {b}
                            </option>
                          ))}
                        </select>
                      </div>
                    </div>
                    {sameBranches ? (
                      <div className="flex items-center gap-2 rounded-xl bg-amber-500/12 px-3.5 py-2.5 text-[11.5px] text-amber-800 dark:text-amber-300">
                        <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                        <span>
                          Nhánh gốc (Base) và nhánh cần review (Head) đang trùng nhau (
                          <code className="font-mono">{baseBranch}</code>) — hãy chọn 2 nhánh khác nhau.
                        </span>
                      </div>
                    ) : (
                      <div className="rounded-xl bg-[var(--bg-surface-2)]/45 px-3.5 py-2.5 text-[11.5px] text-[var(--text-muted)]">
                        So sánh trực tiếp diff cục bộ giữa{' '}
                        <code className="font-mono text-[var(--text-primary)]">{baseBranch || 'main'}</code>{' '}
                        →{' '}
                        <code className="font-mono text-[var(--text-primary)]">{headBranch || 'HEAD'}</code>{' '}
                        không cần đẩy nhánh lên GitHub.
                      </div>
                    )}
                  </div>
                ) : workingTreeTotal === 0 || !workingTree ? (
                  <div className="mt-2 flex flex-1 flex-col items-center justify-center rounded-xl bg-[var(--bg-surface-2)]/55 px-4 py-8 text-center">
                    <CheckCircle2 className="h-6 w-6 text-emerald-600/80 dark:text-emerald-400/80" />
                    <p className="mt-2 text-xs font-medium text-[var(--text-secondary)]">
                      Working tree sạch — chưa có thay đổi local nào.
                    </p>
                    <p className="mt-1 max-w-sm text-[11px] text-[var(--text-muted)]">
                      Mọi chỉnh sửa chưa commit trên nhánh{' '}
                      <code className="font-mono text-[var(--text-secondary)]">
                        {repoInfo.currentBranch}
                      </code>{' '}
                      sẽ hiện ngay tại đây để bạn review trước khi commit/push.
                    </p>
                  </div>
                ) : (
                  <div className="mt-1 flex min-h-0 flex-initial flex-col gap-3">
                    {/* Breakdown chips */}
                    <div className="flex shrink-0 flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span
                          className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-medium tabular-nums ${
                            workingTree.stagedFiles > 0
                              ? 'bg-emerald-500/14 text-emerald-700 dark:text-emerald-300'
                              : 'bg-[var(--bg-surface-2)]/75 text-[var(--text-muted)]'
                          }`}
                        >
                          Staged ({workingTree.stagedFiles})
                        </span>
                        <span
                          className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-medium tabular-nums ${
                            workingTree.unstagedFiles > 0
                              ? 'bg-amber-500/14 text-amber-700 dark:text-amber-300'
                              : 'bg-[var(--bg-surface-2)]/75 text-[var(--text-muted)]'
                          }`}
                        >
                          Unstaged ({workingTree.unstagedFiles})
                        </span>
                        <span
                          className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-medium tabular-nums ${
                            workingTree.untrackedFiles > 0
                              ? 'bg-sky-500/14 text-sky-700 dark:text-sky-300'
                              : 'bg-[var(--bg-surface-2)]/75 text-[var(--text-muted)]'
                          }`}
                        >
                          Untracked ({workingTree.untrackedFiles})
                        </span>
                      </div>
                      <span className="truncate font-mono text-[10.5px] text-[var(--text-muted)]">
                        {repoInfo.currentBranch}
                      </span>
                    </div>

                    {/* Sample changed files list */}
                    {workingTree.sampleFiles.length > 0 && (
                      <div className="max-h-52 min-h-0 flex-initial overflow-y-auto rounded-xl bg-[var(--bg-surface-2)]/55 p-2.5 lg:max-h-none">
                        <div className="flex flex-col gap-1">
                          {workingTree.sampleFiles.map((fp) => (
                            <div
                              key={fp}
                              className="flex items-center gap-2 rounded-md px-1.5 py-0.5 font-mono text-[11px] text-[var(--text-secondary)]"
                              title={fp}
                            >
                              <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-500/80" />
                              <span className="min-w-0 truncate">{fp}</span>
                            </div>
                          ))}
                          {workingTree.totalFiles > workingTree.sampleFiles.length && (
                            <div className="px-1.5 pt-1 text-[10.5px] text-[var(--text-muted)]">
                              + {workingTree.totalFiles - workingTree.sampleFiles.length} file khác đang thay đổi...
                            </div>
                          )}
                        </div>
                      </div>
                    )}

                    {/* Segmented Working Tree Mode Picker */}
                    <div className="flex shrink-0 flex-col gap-1.5">
                      <div className="inline-flex flex-wrap items-center gap-1 self-start rounded-xl bg-[var(--bg-surface-2)]/80 p-1">
                        {(
                          [
                            ['all', 'Tất cả chưa commit', workingTree.totalFiles],
                            ['staged', 'Chỉ Staged', workingTree.stagedFiles],
                            [
                              'unstaged',
                              'Chỉ Unstaged',
                              workingTree.unstagedFiles + workingTree.untrackedFiles
                            ]
                          ] as const
                        ).map(([mode, label, count]) => {
                          const active = workingTreeMode === mode;
                          return (
                            <button
                              key={mode}
                              type="button"
                              onClick={() => setWorkingTreeMode(mode)}
                              className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-[11px] font-medium transition-colors ${
                                active
                                  ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-sm'
                                  : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                              }`}
                            >
                              <span>{label}</span>
                              <span className="font-mono text-[10px] opacity-75 tabular-nums">
                                ({count})
                              </span>
                            </button>
                          );
                        })}
                      </div>
                      {workingTreeModeCount === 0 && (
                        <p className="text-[11px] text-amber-700 dark:text-amber-300">
                          Không có thay đổi nào ở phạm vi này — hãy chọn “Tất cả chưa commit” hoặc stage file trước.
                        </p>
                      )}
                    </div>
                  </div>
                )}

                {/* Start Review Action Bar + Live Pre-Scan Token & Cost Estimate */}
                <div className="mt-3 flex shrink-0 flex-col gap-2 pt-2">
                  {/* Live Token & USD/VND Projection Strip */}
                  {costEstimate && (
                    <button
                      type="button"
                      onClick={() => onOpenAiBudget?.()}
                      title={`${costEstimate.note}${
                        sourceTab === 'branches'
                          ? ' · Ước tính sơ bộ (chưa nạp thống kê diff thực tế giữa 2 nhánh)'
                          : ''
                      }${
                        costEstimate.warningMessage ? ` · ${costEstimate.warningMessage}` : ''
                      } — Bấm để điều chỉnh hạn mức & tối ưu token`}
                      className={`flex w-full flex-wrap items-center justify-between gap-2 rounded-xl px-3 py-2 text-left text-[11px] transition-colors ${
                        costEstimate.wouldBlock || costEstimate.exceedsMonthlyLimit || costEstimate.exceedsPerRunLimit
                          ? 'bg-rose-500/12 text-rose-700 hover:bg-rose-500/18 dark:text-rose-300'
                          : costEstimate.exceedsDailyLimit
                            ? 'bg-amber-500/12 text-amber-800 hover:bg-amber-500/18 dark:text-amber-300'
                            : provider === 'ast-only'
                              ? 'bg-emerald-500/10 text-emerald-700 hover:bg-emerald-500/16 dark:text-emerald-300'
                              : 'bg-[var(--bg-surface-2)]/70 text-[var(--text-secondary)] hover:bg-[var(--bg-surface-2)]'
                      }`}
                    >
                      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                        <Coins className="h-3.5 w-3.5 shrink-0 text-violet-700 dark:text-violet-300" />
                        <span className="font-semibold text-[var(--text-primary)]">Dự kiến:</span>
                        {sourceTab === 'branches' && (
                          <span
                            className="rounded-full bg-amber-500/14 px-1.5 py-0.5 text-[9.5px] font-semibold text-amber-800 dark:text-amber-300"
                            title="Chưa tải diff thực tế giữa 2 nhánh — con số mang tính tham khảo trước khi quét"
                          >
                            ~ước tính sơ bộ
                          </span>
                        )}
                        {provider === 'ast-only' ? (
                          <span className="font-mono font-semibold text-emerald-700 dark:text-emerald-300">
                            0 tok · $0.00 (AST + Repo DNA cục bộ)
                          </span>
                        ) : (
                          <>
                            <span className="font-mono font-semibold tabular-nums text-[var(--text-primary)]">
                              ~{formatCompactTokens(costEstimate.totalTokens)} tok
                            </span>
                            <span className="text-[var(--text-muted)]">·</span>
                            <span className="font-mono font-semibold tabular-nums text-violet-700 dark:text-violet-300">
                              {formatUsd(costEstimate.costUsd)}
                            </span>
                            <span className="font-mono text-[10.5px] tabular-nums text-[var(--text-muted)]">
                              (≈ {formatVnd(costEstimate.costVnd)})
                            </span>
                            {costEstimate.savingsPercent > 0 && (
                              <span className="rounded-full bg-emerald-500/15 px-1.5 py-0.5 font-mono text-[9.5px] font-semibold text-emerald-700 dark:text-emerald-300">
                                -{costEstimate.savingsPercent}% tối ưu
                              </span>
                            )}
                            {costEstimate.cachedUnits > 0 && (
                              <span className="rounded-full bg-cyan-500/15 px-1.5 py-0.5 font-mono text-[9.5px] font-semibold text-cyan-700 dark:text-cyan-300">
                                {costEstimate.cachedUnits} cache
                              </span>
                            )}
                          </>
                        )}
                      </div>
                      <span className="shrink-0 font-mono text-[10px] text-[var(--text-muted)]">
                        {costEstimate.warningMessage
                          ? '⚠ Vượt hạn mức'
                          : provider === 'ast-only'
                            ? 'Hạn mức AI →'
                            : `${costEstimate.estimatedBatches} batch · Hạn mức →`}
                      </span>
                    </button>
                  )}

                  <div className="flex items-center justify-between gap-3">
                    {/* Inline Clickable AI Engine Switcher */}
                    <div className="relative min-w-0" ref={providerMenuRef}>
                      <button
                        type="button"
                        aria-haspopup="menu"
                        aria-expanded={providerMenuOpen}
                        onClick={() => setProviderMenuOpen((v) => !v)}
                        title="Bấm để đổi nhanh động cơ phân tích AI ngay tại đây"
                        className="inline-flex max-w-full items-center gap-1.5 rounded-lg bg-[var(--bg-surface-2)]/75 px-2.5 py-1.5 text-[11px] text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-surface-2)] hover:text-[var(--text-primary)]"
                      >
                        <span
                          className={`h-2 w-2 shrink-0 rounded-full ${PROVIDER_META[provider].dotClass}`}
                        />
                        <span className="shrink-0">Động cơ:</span>
                        <span className="truncate font-semibold text-[var(--text-primary)]">
                          {PROVIDER_META[provider].label}
                        </span>
                        {loadingEstimate ? (
                          <Loader2 className="h-3 w-3 shrink-0 animate-spin text-[var(--text-muted)]" />
                        ) : (
                          <ChevronDown
                            className={`h-3 w-3 shrink-0 text-[var(--text-muted)] transition-transform ${
                              providerMenuOpen ? 'rotate-180' : ''
                            }`}
                          />
                        )}
                      </button>

                      {providerMenuOpen && (
                        <div
                          role="menu"
                          className="prism-modal animate-fade-slide-up absolute bottom-full left-0 z-40 mb-1.5 w-72 rounded-xl p-1.5"
                        >
                          <div className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                            Chọn động cơ phân tích
                          </div>
                          {(['ast-only', 'claude-cli', 'codex-cli', 'both'] as ReviewProvider[]).map(
                            (p) => {
                              const meta = PROVIDER_META[p];
                              const active = provider === p;
                              const unavailable =
                                (p === 'claude-cli' && envStatus && !claudeReady) ||
                                (p === 'codex-cli' && envStatus && !codexReady) ||
                                (p === 'both' && envStatus && (!claudeReady || !codexReady));
                              return (
                                <button
                                  key={p}
                                  type="button"
                                  role="menuitemradio"
                                  aria-checked={active}
                                  disabled={Boolean(unavailable)}
                                  onClick={() => {
                                    onChangeProvider(p);
                                    setProviderMenuOpen(false);
                                  }}
                                  className={`flex w-full items-start justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left transition-colors ${
                                    unavailable
                                      ? 'cursor-not-allowed opacity-50'
                                      : active
                                        ? 'bg-violet-500/14 text-violet-700 dark:text-violet-300'
                                        : 'text-[var(--text-primary)] hover:bg-[var(--bg-hover)]'
                                  }`}
                                >
                                  <div className="flex min-w-0 items-start gap-2">
                                    <span
                                      className={`mt-1.5 h-2 w-2 shrink-0 rounded-full ${meta.dotClass}`}
                                    />
                                    <div className="min-w-0">
                                      <div className="truncate text-[11.5px] font-semibold">
                                        {meta.label}
                                      </div>
                                      <div className="truncate text-[10px] text-[var(--text-muted)]">
                                        {meta.description}
                                      </div>
                                    </div>
                                  </div>
                                  {unavailable ? (
                                    <span className="shrink-0 rounded bg-amber-500/15 px-1.5 py-0.5 text-[9.5px] font-medium text-amber-700 dark:text-amber-300">
                                      Chưa cài
                                    </span>
                                  ) : active ? (
                                    <Check className="mt-0.5 h-3.5 w-3.5 shrink-0 text-violet-700 dark:text-violet-300" />
                                  ) : null}
                                </button>
                              );
                            }
                          )}
                        </div>
                      )}
                    </div>
                  {sourceTab === 'working-tree' ? (
                    <button
                      type="button"
                      disabled={starting || engineOffline || workingTreeModeCount === 0}
                      onClick={() => {
                        onStartWorkingTreeReview?.(repoPath, workingTreeMode);
                      }}
                      className="prism-btn-glow inline-flex shrink-0 items-center gap-1.5 rounded-xl px-4 py-2 text-xs font-semibold"
                    >
                      {starting ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <FileDiff className="h-3.5 w-3.5" />
                      )}
                      <span>Review thay đổi chưa commit</span>
                      <ArrowRight className="h-3.5 w-3.5" />
                    </button>
                  ) : (
                    <button
                      type="button"
                      disabled={
                        starting ||
                        engineOffline ||
                        (sourceTab === 'prs'
                          ? !selectedPr
                          : !baseBranch || !headBranch || sameBranches)
                      }
                      onClick={() => {
                        if (sourceTab === 'prs' && selectedPr) {
                          onStartPrReview({
                            repoPath,
                            prNumber: selectedPr.number,
                            baseRef: selectedPr.baseRef,
                            headRef: selectedPr.headRef,
                            provider
                          });
                        } else if (!sameBranches) {
                          onStartPrReview({
                            repoPath,
                            baseRef: baseBranch,
                            headRef: headBranch,
                            provider
                          });
                        }
                      }}
                      className="prism-btn-glow inline-flex shrink-0 items-center gap-1.5 rounded-xl px-4 py-2 text-xs font-semibold"
                    >
                      {starting ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Play className="h-3.5 w-3.5 fill-current" />
                      )}
                      Bắt đầu Review
                    </button>
                  )}
                  </div>
                </div>
              </div>
            ) : loadingRepo ? (
              <div className="mt-4 flex min-h-0 flex-1 flex-col items-center justify-center overflow-y-auto rounded-xl bg-[var(--bg-surface-2)]/45 px-5 py-10 text-center">
                <div className="flex h-11 w-11 items-center justify-center rounded-2xl bg-[var(--bg-surface)] shadow-[var(--shadow-card)]">
                  <Loader2 className="h-5 w-5 animate-spin text-violet-600 dark:text-violet-400" />
                </div>
                <p className="mt-3 text-xs font-semibold text-[var(--text-primary)]">
                  Đang nạp repository...
                </p>
                {readyPathToLoad && (
                  <p
                    className="mt-1.5 max-w-md truncate rounded-md bg-[var(--bg-surface)] px-2.5 py-1 font-mono text-[11px] text-[var(--text-muted)]"
                    title={readyPathToLoad}
                  >
                    {readyPathToLoad}
                  </p>
                )}
              </div>
            ) : hasPendingRepoPath ? (
              <div className="mt-4 flex min-h-0 flex-1 flex-col items-center justify-center overflow-y-auto rounded-xl bg-[var(--bg-surface-2)]/45 px-5 py-10 text-center">
                <div className="flex h-11 w-11 items-center justify-center rounded-2xl bg-violet-500/12 text-violet-700 dark:text-violet-300">
                  <GitBranch className="h-5 w-5" />
                </div>
                <p className="mt-3 text-[13px] font-semibold text-[var(--text-primary)]">
                  Sẵn sàng nạp repository
                </p>
                <p className="mt-1 max-w-sm text-xs leading-relaxed text-[var(--text-muted)]">
                  Bấm &apos;Nạp&apos; để tự động quét GitHub PR, nhánh local và thay đổi Working Tree
                </p>
                <div
                  className="mt-2.5 max-w-full truncate rounded-lg bg-[var(--bg-surface)] px-2.5 py-1 font-mono text-[11px] text-[var(--text-secondary)]"
                  title={readyPathToLoad}
                >
                  {readyPathToLoad}
                </div>
                <button
                  type="button"
                  disabled={engineOffline}
                  onClick={() => {
                    setBrowseHint(null);
                    setPathInput(readyPathToLoad);
                    onLoadRepo(readyPathToLoad);
                  }}
                  className="mt-4 inline-flex items-center gap-1.5 rounded-xl bg-violet-500/16 px-4 py-2 text-xs font-semibold text-violet-700 transition-colors hover:bg-violet-500/24 disabled:cursor-not-allowed disabled:opacity-45 dark:text-violet-300"
                >
                  <span>Nạp ngay</span>
                  <ArrowRight className="h-3.5 w-3.5" />
                </button>
              </div>
            ) : recentRepos.length > 0 ? (
              <div className="mt-4 flex min-h-0 flex-initial flex-col gap-3 overflow-y-auto rounded-xl bg-[var(--bg-surface-2)]/35 p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
                    <FolderGit2 className="h-3.5 w-3.5 text-violet-700 dark:text-violet-300" />
                    <span>Repo gần đây</span>
                    <span className="rounded-md bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)] tabular-nums">
                      {recentRepos.length}
                    </span>
                  </div>
                  <span className="text-[11px] text-[var(--text-muted)]">
                    Bấm một thẻ để nạp ngay PR, nhánh &amp; thay đổi chưa commit
                  </span>
                </div>

                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                  {recentRepos.slice(0, 6).map((rp) => {
                    const key = normalizeRepoPathKey(rp);
                    const name = repoBasename(rp);
                    const latestRun = recentRuns.find(
                      (r) => normalizeRepoPathKey(r.repoPath) === key
                    );
                    const openInboxPrCount =
                      inboxData?.items.filter(
                        (it) => it.localRepoPath && normalizeRepoPathKey(it.localRepoPath) === key
                      ).length ?? 0;

                    return (
                      <button
                        key={rp}
                        type="button"
                        disabled={loadingRepo || engineOffline}
                        onClick={() => {
                          setBrowseHint(null);
                          setPathInput(rp);
                          onLoadRepo(rp);
                        }}
                        className="group flex flex-col gap-1.5 rounded-xl bg-[var(--bg-surface)] p-3 text-left shadow-[var(--shadow-card)] transition-all hover:bg-[var(--bg-surface-2)]/85 disabled:cursor-not-allowed disabled:opacity-45"
                        title={rp}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex min-w-0 items-center gap-1.5">
                            <FolderGit2 className="h-3.5 w-3.5 shrink-0 text-violet-700 dark:text-violet-300" />
                            <span className="truncate text-xs font-semibold text-[var(--text-primary)]">
                              {name}
                            </span>
                          </div>
                          {openInboxPrCount > 0 ? (
                            <span className="shrink-0 rounded-full bg-violet-500/15 px-2 py-0.5 font-mono text-[10px] font-semibold text-violet-700 tabular-nums dark:text-violet-300">
                              {openInboxPrCount} PR mở
                            </span>
                          ) : latestRun ? (
                            <span className="shrink-0 rounded-full bg-emerald-500/12 px-2 py-0.5 font-mono text-[10px] font-semibold text-emerald-700 tabular-nums dark:text-emerald-300">
                              {latestRun.summary.totalFiles} file
                            </span>
                          ) : (
                            <ArrowRight className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)] transition-transform group-hover:translate-x-0.5 group-hover:text-violet-700 dark:group-hover:text-violet-300" />
                          )}
                        </div>
                        <div className="truncate font-mono text-[10px] text-[var(--text-muted)]">
                          {rp}
                        </div>
                        <div className="flex items-center justify-between gap-2 text-[10.5px] text-[var(--text-secondary)]">
                          {latestRun ? (
                            <>
                              <span className="inline-flex min-w-0 items-center gap-1 truncate font-mono text-[10px]">
                                <GitBranch className="h-3 w-3 shrink-0 text-[var(--text-muted)]" />
                                <span className="truncate">{latestRun.pr.headRef}</span>
                              </span>
                              <span className="shrink-0 whitespace-nowrap text-[10px] text-[var(--text-muted)]">
                                {formatRelativeTime(latestRun.completedAt || latestRun.startedAt)}
                              </span>
                            </>
                          ) : (
                            <span className="text-[10px] text-[var(--text-muted)]">
                              Chưa có phiên gần đây · Bấm để mở
                            </span>
                          )}
                        </div>
                      </button>
                    );
                  })}
                </div>

                {costEstimate && (
                  <button
                    type="button"
                    onClick={() => onOpenAiBudget?.()}
                    className="mt-auto inline-flex flex-wrap items-center justify-between gap-1.5 rounded-xl bg-[var(--bg-surface)] px-3 py-2 text-[11px] text-[var(--text-secondary)] shadow-[var(--shadow-card)] transition-colors hover:bg-[var(--bg-surface-2)] hover:text-[var(--text-primary)]"
                    title={costEstimate.note}
                  >
                    <span className="inline-flex items-center gap-1.5">
                      <Coins className="h-3.5 w-3.5 shrink-0 text-violet-700 dark:text-violet-300" />
                      <span>Dự kiến PR mẫu ({PROVIDER_META[provider].shortLabel}):</span>
                    </span>
                    <span className="font-mono font-semibold tabular-nums text-[var(--text-primary)]">
                      {provider === 'ast-only'
                        ? '0 tok · $0.00'
                        : `~${formatCompactTokens(costEstimate.totalTokens)} tok · ${formatUsd(costEstimate.costUsd)} (≈ ${formatVnd(costEstimate.costVnd)})`}
                    </span>
                  </button>
                )}
              </div>
            ) : (
              <div className="mt-4 flex min-h-0 flex-1 flex-col items-center justify-center overflow-y-auto rounded-xl bg-[var(--bg-surface-2)]/45 px-5 py-10 text-center">
                <div className="flex h-11 w-11 items-center justify-center rounded-2xl bg-[var(--bg-surface)] text-[var(--text-muted)] shadow-[var(--shadow-card)]">
                  <FolderOpen className="h-5 w-5" />
                </div>
                <p className="mt-3 text-[13px] font-semibold text-[var(--text-secondary)]">
                  Chưa chọn thư mục repository
                </p>
                <p className="mt-1 max-w-xs text-xs leading-relaxed text-[var(--text-muted)]">
                  Dán đường dẫn dự án Angular/TypeScript hoặc bấm “Chọn thư mục” để tự động phát hiện PR đang mở.
                </p>
                {costEstimate && (
                  <button
                    type="button"
                    onClick={() => onOpenAiBudget?.()}
                    className="mt-4 inline-flex flex-wrap items-center justify-center gap-1.5 rounded-xl bg-[var(--bg-surface)] px-3 py-1.5 text-[11px] text-[var(--text-secondary)] shadow-[var(--shadow-card)] transition-colors hover:bg-[var(--bg-surface-2)] hover:text-[var(--text-primary)]"
                    title={costEstimate.note}
                  >
                    <Coins className="h-3.5 w-3.5 shrink-0 text-violet-700 dark:text-violet-300" />
                    <span>Dự kiến PR mẫu ({PROVIDER_META[provider].shortLabel}):</span>
                    <span className="font-mono font-semibold tabular-nums text-[var(--text-primary)]">
                      {provider === 'ast-only'
                        ? '0 tok · $0.00'
                        : `~${formatCompactTokens(costEstimate.totalTokens)} tok · ${formatUsd(costEstimate.costUsd)} (≈ ${formatVnd(costEstimate.costVnd)})`}
                    </span>
                    {provider !== 'ast-only' && costEstimate.savingsPercent > 0 && (
                      <span className="rounded-full bg-emerald-500/14 px-1.5 py-0.5 font-mono text-[9.5px] font-semibold text-emerald-700 dark:text-emerald-300">
                        -{costEstimate.savingsPercent}%
                      </span>
                    )}
                  </button>
                )}
              </div>
            )}
          </section>

          {/* Right Column (5/4 cols): Phiên gần đây & Inbox PR */}
          <section className="prism-card flex min-h-0 flex-col rounded-2xl p-4 lg:col-span-5 lg:max-h-full xl:col-span-4">
            <div className="flex shrink-0 flex-wrap items-center justify-between gap-2">
              <div className="inline-flex items-center gap-1 rounded-xl bg-[var(--bg-surface-2)]/85 p-1">
                <button
                  type="button"
                  onClick={() => handleSelectRightTab('recent')}
                  className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-semibold transition-colors ${
                    rightTab === 'recent'
                      ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-sm'
                      : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  <History className="h-3.5 w-3.5 text-violet-700 dark:text-violet-300" />
                  <span>Phiên gần đây</span>
                  <span className="rounded-full bg-[var(--bg-surface-2)] px-1.5 font-mono text-[10px] tabular-nums">
                    {recentRuns.length}
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => handleSelectRightTab('inbox')}
                  className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-semibold transition-colors ${
                    rightTab === 'inbox'
                      ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-sm'
                      : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  <Inbox className="h-3.5 w-3.5 text-cyan-700 dark:text-cyan-300" />
                  <span>Inbox PR</span>
                  {inboxData !== null && (
                    <span
                      className={`rounded-full px-1.5 font-mono text-[10px] tabular-nums ${
                        inboxData.items.length > 0
                          ? 'bg-violet-500/18 text-violet-700 dark:text-violet-300'
                          : 'bg-[var(--bg-surface-2)] text-[var(--text-muted)]'
                      }`}
                    >
                      {inboxData.items.length}
                    </span>
                  )}
                </button>
              </div>

              {rightTab === 'recent' ? (
                repoPath ? (
                  <div className="inline-flex rounded-lg bg-[var(--bg-surface-2)] p-0.5 text-[10.5px]">
                    <button
                      type="button"
                      onClick={() => setRunScope('all')}
                      className={`rounded-md px-2 py-0.5 font-medium transition-colors ${
                        runScope === 'all'
                          ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-sm'
                          : 'text-[var(--text-muted)] hover:text-[var(--text-secondary)]'
                      }`}
                    >
                      Tất cả
                    </button>
                    <button
                      type="button"
                      onClick={() => setRunScope('repo')}
                      className={`rounded-md px-2 py-0.5 font-medium transition-colors ${
                        runScope === 'repo'
                          ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-sm'
                          : 'text-[var(--text-muted)] hover:text-[var(--text-secondary)]'
                      }`}
                    >
                      Repo này
                    </button>
                  </div>
                ) : null
              ) : (
                <button
                  type="button"
                  disabled={loadingInbox || engineOffline}
                  onClick={() => void fetchInbox()}
                  title="Làm mới danh sách PR từ GitHub & repo local"
                  className="inline-flex items-center gap-1 rounded-lg bg-[var(--bg-surface-2)] px-2 py-1 text-[11px] font-medium text-[var(--text-secondary)] transition-colors hover:text-[var(--text-primary)] hover:brightness-105 disabled:opacity-45"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${loadingInbox ? 'animate-spin' : ''}`} />
                </button>
              )}
            </div>

            {rightTab === 'recent' ? (
              <>
                {recentRuns.length > 0 && (
                  <div className="relative mt-2.5 shrink-0">
                    <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
                    <input
                      type="text"
                      value={runSearch}
                      onChange={(e) => setRunSearch(e.target.value)}
                      placeholder="Tìm lịch sử theo repo, #PR, tiêu đề..."
                      className="w-full rounded-lg bg-[var(--bg-surface-2)]/75 py-1.5 pl-8 pr-7 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] transition-colors focus:bg-[var(--bg-surface-2)] focus:outline-none"
                    />
                    {runSearch.length > 0 && (
                      <button
                        type="button"
                        onClick={() => setRunSearch('')}
                        className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-0.5 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    )}
                  </div>
                )}

                {recentRuns.length === 0 ? (
                  <div className="mt-4 flex flex-1 flex-col items-center justify-center rounded-xl bg-[var(--bg-surface-2)]/45 p-6 text-center">
                    <Sparkles className="h-6 w-6 text-[var(--text-muted)]/60" />
                    <p className="mt-2 text-xs font-medium text-[var(--text-secondary)]">
                      Chưa có lịch sử review
                    </p>
                    <p className="mt-1 max-w-xs text-[11px] text-[var(--text-muted)]">
                      Nạp một Git Repository bên trái hoặc bấm “Mở PR mẫu” ở góc trên để trải nghiệm Cockpit.
                    </p>
                  </div>
                ) : filteredRuns.length === 0 ? (
                  <div className="mt-4 flex flex-1 flex-col items-center justify-center rounded-xl bg-[var(--bg-surface-2)]/45 p-6 text-center">
                    <p className="text-xs font-medium text-[var(--text-secondary)]">
                      Không có phiên review khớp bộ lọc
                    </p>
                    {runScope === 'repo' && (
                      <button
                        type="button"
                        onClick={() => setRunScope('all')}
                        className="mt-1.5 text-[11px] font-medium text-violet-700 hover:underline dark:text-violet-300"
                      >
                        Xem tất cả repo ({recentRuns.length})
                      </button>
                    )}
                  </div>
                ) : (
                  <div className="mt-3 flex max-h-[420px] min-h-0 flex-initial flex-col gap-2 overflow-y-auto pr-1 lg:max-h-none">
                    {filteredRuns.map((run) => {
                      const hasValidScore =
                        run.status === 'completed' || run.status === 'paused-rate-limit';
                      const score = hasValidScore ? (run.summary?.healthScore ?? 0) : 0;
                      const scoreMeta = healthScoreColor(score);
                      const isPaused = run.status === 'paused-rate-limit';
                      const modeBadge = getRunModeBadge(run);
                      const totalFindings =
                        run.findings.length ||
                        sumRecordValues(run.summary?.countsBySeverity) ||
                        sumRecordValues(run.summary?.countsByCategory) ||
                        sumRecordValues(run.summary?.countsByDecision);
                      const circumference = 2 * Math.PI * 14;
                      const dashOffset =
                        circumference * (1 - Math.max(0, Math.min(100, score)) / 100);

                      return (
                        <div
                          key={run.id}
                          onClick={() => onOpenRun(run.id)}
                          role="button"
                          tabIndex={0}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault();
                              onOpenRun(run.id);
                            }
                          }}
                          className="group flex cursor-pointer items-center gap-3 rounded-xl bg-[var(--bg-surface-2)]/55 p-3 transition-all hover:bg-[var(--bg-surface-2)]"
                        >
                          {/* Mini SVG Health Gauge */}
                          <div className="relative flex h-9 w-9 shrink-0 items-center justify-center">
                            <svg className="h-9 w-9 -rotate-90" viewBox="0 0 36 36">
                              <circle
                                cx="18"
                                cy="18"
                                r="14"
                                fill="none"
                                stroke="currentColor"
                                strokeWidth="3"
                                className="text-[var(--bg-surface)]"
                              />
                              {hasValidScore && (
                                <circle
                                  cx="18"
                                  cy="18"
                                  r="14"
                                  fill="none"
                                  stroke={scoreMeta.stroke}
                                  strokeWidth="3"
                                  strokeDasharray={circumference}
                                  strokeDashoffset={dashOffset}
                                  strokeLinecap="round"
                                />
                              )}
                            </svg>
                            <span className="absolute font-mono text-[10px] font-bold tabular-nums text-[var(--text-primary)]">
                              {hasValidScore ? score : '—'}
                            </span>
                          </div>

                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5">
                              <span className="min-w-0 truncate text-xs font-semibold text-[var(--text-primary)]">
                                {run.pr.number ? `#${run.pr.number} ` : ''}
                                {run.pr.title}
                              </span>
                              <span
                                title={modeBadge.title}
                                className={`shrink-0 whitespace-nowrap rounded px-1.5 py-0.5 text-[9.5px] font-semibold leading-none ${modeBadge.cls}`}
                              >
                                {modeBadge.label}
                              </span>
                            </div>
                            {/* Single-line metadata — zero orphan dot wrapping */}
                            <div className="mt-1 flex flex-nowrap items-center gap-1 overflow-hidden text-[10px] text-[var(--text-muted)]">
                              <span className="min-w-0 truncate font-mono" title={run.repoName}>
                                {run.repoName}
                              </span>
                              <span className="shrink-0">·</span>
                              <span className="shrink-0 whitespace-nowrap tabular-nums">
                                {run.summary.totalFiles}f
                              </span>
                              <span className="shrink-0">·</span>
                              <span className="shrink-0 whitespace-nowrap tabular-nums">
                                {totalFindings} lỗi
                              </span>
                              {run.aiUsage && (run.aiUsage.costUsd > 0 || run.aiUsage.cachedUnits > 0) && (
                                <>
                                  <span className="shrink-0">·</span>
                                  <span
                                    className="shrink-0 whitespace-nowrap font-mono tabular-nums text-violet-700 dark:text-violet-300"
                                    title={`AI: ${formatCompactTokens(run.aiUsage.inputTokens + run.aiUsage.outputTokens)} tok · ${formatUsd(run.aiUsage.costUsd)}`}
                                  >
                                    {run.aiUsage.costUsd > 0
                                      ? formatUsd(run.aiUsage.costUsd)
                                      : `${run.aiUsage.cachedUnits} cache`}
                                  </span>
                                </>
                              )}
                              <span className="shrink-0">·</span>
                              <span className="shrink-0 whitespace-nowrap">
                                {formatRelativeTime(run.startedAt)}
                              </span>
                            </div>
                          </div>

                          <div className="flex shrink-0 items-center gap-1.5">
                            {isPaused ? (
                              <button
                                type="button"
                                disabled={starting || engineOffline}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  onResumeRun(run);
                                }}
                                className="inline-flex items-center gap-1 rounded-lg bg-amber-500/16 px-2 py-1 text-[10px] font-semibold text-amber-700 transition-colors hover:bg-amber-500/25 disabled:cursor-not-allowed disabled:opacity-45 dark:text-amber-300"
                              >
                                <RotateCcw className="h-3 w-3" />
                                Tiếp tục
                              </button>
                            ) : (
                              <span
                                className={`whitespace-nowrap rounded-full px-2 py-0.5 text-[10px] font-medium ${
                                  run.status === 'completed'
                                    ? 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                                    : run.status === 'running'
                                      ? 'bg-violet-500/15 text-violet-700 dark:text-violet-300'
                                      : 'bg-rose-500/12 text-rose-700 dark:text-rose-300'
                                }`}
                              >
                                {run.status === 'completed'
                                  ? 'Hoàn tất'
                                  : run.status === 'running'
                                    ? 'Đang chạy'
                                    : run.status === 'cancelled'
                                      ? 'Đã hủy'
                                      : 'Lỗi'}
                              </span>
                            )}

                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                onDeleteRun(run.id);
                              }}
                              title="Xóa phiên review khỏi lịch sử"
                              className="rounded-lg p-1 text-[var(--text-muted)] opacity-0 transition-all hover:bg-rose-500/15 hover:text-rose-700 group-hover:opacity-100 focus:opacity-100 dark:hover:text-rose-300"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </>
            ) : (
              <div className="mt-2.5 flex min-h-0 flex-initial flex-col">
                {inboxData && inboxData.items.length > 0 && (
                  <div className="relative mb-2.5 shrink-0">
                    <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
                    <input
                      type="text"
                      value={inboxSearch}
                      onChange={(e) => setInboxSearch(e.target.value)}
                      placeholder="Lọc Inbox theo repo, #PR, tác giả..."
                      className="w-full rounded-lg bg-[var(--bg-surface-2)]/75 py-1.5 pl-8 pr-7 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] transition-colors focus:bg-[var(--bg-surface-2)] focus:outline-none"
                    />
                    {inboxSearch.length > 0 && (
                      <button
                        type="button"
                        onClick={() => setInboxSearch('')}
                        className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-0.5 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    )}
                  </div>
                )}

                {inboxData && !inboxData.ghAuthenticated && (
                  <div className="mb-2.5 flex shrink-0 items-center justify-between gap-2 rounded-xl bg-amber-500/12 px-3 py-2 text-[11px] text-amber-700 dark:text-amber-300">
                    <span>
                      GitHub CLI (<code className="font-mono">gh</code>) chưa đăng nhập — đăng nhập để gom toàn bộ PR chờ bạn review.
                    </span>
                    <button
                      type="button"
                      onClick={() => setSetupPopover('gh')}
                      className="shrink-0 rounded-md bg-amber-500/20 px-2 py-0.5 text-[10.5px] font-semibold hover:bg-amber-500/30"
                    >
                      Hướng dẫn
                    </button>
                  </div>
                )}

                {(inboxError || inboxData?.error) && (
                  <div className="mb-2.5 flex shrink-0 items-center justify-between gap-2 rounded-xl bg-rose-500/12 px-3 py-2 text-[11px] text-rose-700 dark:text-rose-300">
                    <span className="min-w-0 flex-1">{inboxError || inboxData?.error}</span>
                    <button
                      type="button"
                      onClick={() => void fetchInbox()}
                      className="shrink-0 rounded-md bg-rose-500/18 px-2 py-0.5 text-[10.5px] font-semibold hover:bg-rose-500/28"
                    >
                      Thử lại
                    </button>
                  </div>
                )}

                {loadingInbox && !inboxData ? (
                  <div className="flex flex-1 flex-col items-center justify-center rounded-xl bg-[var(--bg-surface-2)]/45 p-6 text-center">
                    <Loader2 className="h-5 w-5 animate-spin text-violet-600 dark:text-violet-400" />
                    <p className="mt-2 text-xs font-medium text-[var(--text-secondary)]">
                      Đang gom Inbox PR từ GitHub &amp; các repo gần đây...
                    </p>
                  </div>
                ) : filteredInboxItems.length === 0 ? (
                  <div className="flex flex-1 flex-col items-center justify-center rounded-xl bg-[var(--bg-surface-2)]/45 p-6 text-center">
                    <Inbox className="h-6 w-6 text-[var(--text-muted)]/60" />
                    <p className="mt-2 text-xs font-medium text-[var(--text-secondary)]">
                      {inboxSearch.trim()
                        ? `Không có PR nào khớp “${inboxSearch}”`
                        : 'Inbox PR hiện đang trống'}
                    </p>
                    <p className="mt-1 text-[11px] text-[var(--text-muted)]">
                      {inboxSearch.trim()
                        ? 'Thử xóa từ khóa tìm kiếm để xem toàn bộ PR.'
                        : 'Các PR chờ bạn review hoặc PR mở trên các repo gần đây sẽ xuất hiện tại đây.'}
                    </p>
                  </div>
                ) : (
                  <div className="flex max-h-[420px] min-h-0 flex-initial flex-col gap-2 overflow-y-auto pr-1 lg:max-h-none">
                    {filteredInboxItems.map((item) => {
                      const ciMeta =
                        item.ciStatus === 'passing'
                          ? {
                              label: '✓ CI xanh',
                              cls: 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                            }
                          : item.ciStatus === 'failing'
                            ? {
                                label: '✕ CI lỗi',
                                cls: 'bg-rose-500/12 text-rose-700 dark:text-rose-300'
                              }
                            : item.ciStatus === 'pending'
                              ? {
                                  label: '● Đang chạy',
                                  cls: 'bg-amber-500/12 text-amber-700 dark:text-amber-300'
                                }
                              : null;

                      return (
                        <div
                          key={item.id}
                          className="flex flex-col gap-2 rounded-xl bg-[var(--bg-surface-2)]/55 p-3 transition-all hover:bg-[var(--bg-surface-2)]"
                        >
                          {/* Top row: Role badge + Repo slug + #PR */}
                          <div className="flex items-center justify-between gap-2">
                            <div className="flex min-w-0 items-center gap-1.5">
                              {item.role === 'review-requested' ? (
                                <span className="shrink-0 rounded-full bg-violet-500/16 px-2 py-0.5 text-[10px] font-semibold text-violet-700 dark:text-violet-300">
                                  Chờ bạn review
                                </span>
                              ) : item.role === 'authored' ? (
                                <span className="shrink-0 rounded-full bg-sky-500/14 px-2 py-0.5 text-[10px] font-medium text-sky-700 dark:text-sky-300">
                                  PR của bạn
                                </span>
                              ) : (
                                <span className="shrink-0 rounded-full bg-[var(--bg-surface)] px-2 py-0.5 text-[10px] font-medium text-[var(--text-secondary)]">
                                  Repo local
                                </span>
                              )}
                              {item.isDraft && (
                                <span className="shrink-0 rounded-full bg-slate-500/15 px-1.5 py-0.5 text-[9.5px] font-medium text-slate-600 dark:text-slate-300">
                                  Draft
                                </span>
                              )}
                              <span
                                className="min-w-0 truncate font-mono text-[10.5px] text-[var(--text-muted)]"
                                title={item.repoFullName}
                              >
                                {item.repoFullName}
                              </span>
                            </div>
                            <span className="shrink-0 font-mono text-[11px] font-semibold tabular-nums text-violet-700 dark:text-violet-300">
                              #{item.number}
                            </span>
                          </div>

                          {/* Title */}
                          <div
                            className="truncate text-xs font-semibold text-[var(--text-primary)]"
                            title={item.title}
                          >
                            {item.title}
                          </div>

                          {/* Bottom metadata + 1-click CTA */}
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-[10.5px] text-[var(--text-muted)]">
                              <span className="truncate">@{item.author}</span>
                              {ciMeta && (
                                <span
                                  className={`whitespace-nowrap rounded-full px-1.5 py-0 text-[10px] font-medium ${ciMeta.cls}`}
                                >
                                  {ciMeta.label}
                                </span>
                              )}
                              {(item.additions > 0 ||
                                item.deletions > 0 ||
                                item.changedFiles > 0) && (
                                <span
                                  className="whitespace-nowrap font-mono text-[10px] tabular-nums"
                                  title={`+${item.additions.toLocaleString('en-US')} / -${item.deletions.toLocaleString('en-US')} dòng · ${item.changedFiles} file`}
                                >
                                  <span className="text-emerald-700 dark:text-emerald-400">
                                    +{formatCompactDiffStat(item.additions)}
                                  </span>{' '}
                                  <span className="text-rose-700 dark:text-rose-400">
                                    -{formatCompactDiffStat(item.deletions)}
                                  </span>
                                  <span className="ml-1 text-[var(--text-secondary)]">
                                    {item.changedFiles}f
                                  </span>
                                </span>
                              )}
                            </div>

                            {item.localRepoPath ? (
                              <button
                                type="button"
                                disabled={starting || engineOffline}
                                onClick={() => handleReviewInboxItem(item)}
                                title={`Mở review trực tiếp từ ${item.localRepoPath}`}
                                className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-violet-500/16 px-2.5 py-1 text-[11px] font-semibold text-violet-700 transition-colors hover:bg-violet-500/26 disabled:opacity-45 dark:text-violet-300"
                              >
                                <span>Review ngay</span>
                                <ArrowRight className="h-3 w-3" />
                              </button>
                            ) : (
                              <button
                                type="button"
                                onClick={() => void openExternalUrl(item.url)}
                                title="Repo chưa thêm trên máy — mở trên GitHub"
                                className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-secondary)] transition-colors hover:text-[var(--text-primary)] hover:brightness-105"
                              >
                                <span>Mở trên GitHub</span>
                                <ExternalLink className="h-3 w-3" />
                              </button>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
          </section>
        </div>
      </div>
    </div>
  );
};

const EnvPill: React.FC<{
  label: string;
  ready: boolean;
  active?: boolean;
  title?: string;
  onClick: () => void;
}> = ({ label, ready, active = false, title, onClick }) => (
  <button
    type="button"
    onClick={onClick}
    title={title ?? 'Bấm để xem hướng dẫn cài đặt CLI'}
    className={`inline-flex h-7 cursor-pointer items-center gap-1 rounded-full px-2.5 text-[11px] font-medium transition-colors ${
      active
        ? 'bg-[var(--bg-active)] text-violet-700 dark:text-violet-200'
        : ready
          ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-[var(--shadow-card)] hover:bg-[var(--bg-surface-2)]'
          : 'bg-[var(--bg-surface)]/80 text-[var(--text-muted)] shadow-[var(--shadow-card)] hover:bg-[var(--bg-surface-2)] hover:text-[var(--text-secondary)]'
    }`}
  >
    <span className="whitespace-nowrap">{label}</span>
    <span
      className={`text-[10.5px] font-semibold ${
        ready ? 'text-emerald-600 dark:text-emerald-400' : 'text-[var(--text-muted)]'
      }`}
    >
      {ready ? '✓' : '·'}
    </span>
  </button>
);
