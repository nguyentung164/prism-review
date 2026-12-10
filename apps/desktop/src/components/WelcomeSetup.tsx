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
  Globe,
  HardDrive,
  History,
  Inbox,
  Layers,
  Loader2,
  Play,
  RefreshCw,
  RotateCcw,
  Search,
  Sparkles,
  Terminal,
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
  IsolatedPrWorkspace,
  ListIsolatedWorkspacesResponse,
  LocalBranchSafetyStatus,
  PrSummary,
  RemoteRepoInspectResponse,
  ReviewProvider,
  ReviewRun,
  WorkingTreeMode
} from '@prism/shared';
import {
  apiClient,
  ENGINE_URL,
  isTauri,
  looksLikeRemoteRepoUrl,
  openExternalUrl,
  pickDirectoryNative,
  type RepoInfoResponse
} from '../api/client';
import {
  formatCompactDiffStat,
  formatCompactTokens,
  formatDiskBytes,
  formatRelativeTime,
  formatUsd,
  formatVnd,
  healthScoreColor,
  PROVIDER_META
} from '../utils/format';
import { PrismLogoMark } from './TitleBar';
import { ActionConfirmModal } from './ActionConfirmModal';
import { PrismTooltip, SlidingTabIndicator } from './motion/PrismMotion';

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
    remoteUrl?: string;
    isolateWorkspace?: boolean;
    workspaceId?: string;
    prNumber?: number;
    baseRef?: string;
    headRef?: string;
    provider: ReviewProvider;
    progressMessage?: string;
  }) => void;
  onStartWorkingTreeReview?: (repoPath: string, mode: WorkingTreeMode) => void;
  onStartInboxPrReview?: (item: InboxPrItem) => void;
  onOpenWorkspaceSandbox?: (workspaceId: string) => void;
  onWorkspaceDeleted?: (workspaceId: string, deletedRunIds: string[]) => void;
  onLocalBranchDeleted?: (branch: string, switchedToBranch?: string) => void;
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
  onOpenWorkspaceSandbox,
  onWorkspaceDeleted,
  onLocalBranchDeleted,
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
  const [branchDeleteModal, setBranchDeleteModal] = useState<{
    pr: PrSummary;
    forceStage: boolean;
    errorNote?: string;
    switchedToBranch?: string;
  } | null>(null);
  const [branchSafety, setBranchSafety] = useState<LocalBranchSafetyStatus | null>(null);
  const [branchSafetyFailed, setBranchSafetyFailed] = useState(false);
  const [checkingBranchSafety, setCheckingBranchSafety] = useState(false);
  const [deletingBranch, setDeletingBranch] = useState(false);

  const deleteTargetBranch = branchDeleteModal?.pr.headRef ?? null;
  useEffect(() => {
    if (!deleteTargetBranch) {
      setBranchSafety(null);
      setBranchSafetyFailed(false);
      setCheckingBranchSafety(false);
      return;
    }
    const targetRepo = (repoInfo?.repoPath || repoPath).trim();
    if (!targetRepo) return;
    let cancelled = false;
    setBranchSafety(null);
    setBranchSafetyFailed(false);
    setCheckingBranchSafety(true);
    void apiClient
      .getLocalBranchSafety(targetRepo, deleteTargetBranch)
      .then((status) => {
        if (!cancelled) {
          setBranchSafety(status);
          setBranchSafetyFailed(false);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setBranchSafety(null);
          setBranchSafetyFailed(true);
        }
      })
      .finally(() => {
        if (!cancelled) setCheckingBranchSafety(false);
      });
    return () => {
      cancelled = true;
    };
  }, [deleteTargetBranch, repoInfo?.repoPath, repoPath]);
  const [runSearch, setRunSearch] = useState('');
  const [runScope, setRunScope] = useState<'all' | 'repo'>('all');
  const [rightTab, setRightTab] = useState<'recent' | 'inbox' | 'workspaces'>('recent');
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

  // Remote Repo URL & Isolated PR Workspaces state
  const [remoteRepoInfo, setRemoteRepoInfo] = useState<RemoteRepoInspectResponse | null>(null);
  const [loadingRemoteRepo, setLoadingRemoteRepo] = useState(false);
  const [remoteRepoError, setRemoteRepoError] = useState<string | null>(null);
  const [remoteSourceTab, setRemoteSourceTab] = useState<'prs' | 'branches'>('prs');
  const [selectedRemotePr, setSelectedRemotePr] = useState<PrSummary | null>(null);
  const [remoteBaseBranch, setRemoteBaseBranch] = useState('main');
  const [remoteHeadBranch, setRemoteHeadBranch] = useState('');
  const [remotePrSearch, setRemotePrSearch] = useState('');
  const [isolateLocalPr, setIsolateLocalPr] = useState(true);
  const [recentRemoteUrls, setRecentRemoteUrls] = useState<string[]>(() => {
    try {
      const raw = localStorage.getItem('prism.recentRemoteRepos.v1');
      const parsed = raw ? (JSON.parse(raw) as unknown) : [];
      return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string').slice(0, 6) : [];
    } catch {
      return [];
    }
  });
  const [workspacesData, setWorkspacesData] = useState<ListIsolatedWorkspacesResponse | null>(null);
  const [loadingWorkspaces, setLoadingWorkspaces] = useState(false);
  const [deletingWorkspaceId, setDeletingWorkspaceId] = useState<string | null>(null);
  const [cleaningAllWorkspaces, setCleaningAllWorkspaces] = useState(false);
  const [confirmCleanAll, setConfirmCleanAll] = useState(false);

  const pathInputRef = useRef<HTMLInputElement | null>(null);
  const setupPopoverRef = useRef<HTMLDivElement | null>(null);
  const providerMenuRef = useRef<HTMLDivElement | null>(null);
  const inboxReqSeqRef = useRef(0);
  const remoteReqSeqRef = useRef(0);
  const workspacesReqSeqRef = useRef(0);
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

  const fetchWorkspaces = useCallback(async () => {
    if (engineOffline) return;
    const seq = ++workspacesReqSeqRef.current;
    setLoadingWorkspaces(true);
    try {
      const res = await apiClient.listIsolatedWorkspaces(true);
      if (seq === workspacesReqSeqRef.current) {
        setWorkspacesData(res);
      }
    } catch {
      // Non-fatal: keep previous workspace list
    } finally {
      if (seq === workspacesReqSeqRef.current) {
        setLoadingWorkspaces(false);
      }
    }
  }, [engineOffline]);

  // Fetch isolated workspaces on launchpad mount and when tab is switched
  useEffect(() => {
    if (!engineOffline) {
      void fetchWorkspaces();
    }
  }, [engineOffline, fetchWorkspaces]);

  useEffect(() => {
    if (rightTab === 'workspaces' && !engineOffline) {
      void fetchWorkspaces();
    }
  }, [rightTab, engineOffline, fetchWorkspaces]);

  // Auto-refresh Inbox when user is on Inbox tab and Engine comes online or local repos change (S1-C1-16, S2-C1-NEW-09)
  useEffect(() => {
    if (rightTab === 'inbox' && !engineOffline) {
      void fetchInbox();
    }
  }, [rightTab, engineOffline, fetchInbox]);

  const handleSelectRightTab = (next: 'recent' | 'inbox' | 'workspaces') => {
    setRightTab(next);
    setConfirmCleanAll(false);
  };

  const handleInspectRemoteUrl = useCallback(
    async (rawUrl: string) => {
      const trimmed = rawUrl.trim();
      if (!trimmed || engineOffline) return;
      const seq = ++remoteReqSeqRef.current;
      setLoadingRemoteRepo(true);
      setRemoteRepoError(null);
      setBrowseHint(null);
      try {
        const res = await apiClient.inspectRemoteRepo(trimmed);
        if (seq !== remoteReqSeqRef.current) return;
        setRemoteRepoInfo(res);
        setRemotePrSearch('');
        const targetPr =
          typeof res.requestedPrNumber === 'number'
            ? (res.prs.find((p) => p.number === res.requestedPrNumber) ?? res.prs[0] ?? null)
            : (res.prs[0] ?? null);
        setSelectedRemotePr(targetPr);
        setRemoteBaseBranch(res.defaultBranch || res.branches[0] || 'main');
        const nextHead =
          res.branches.find((b) => b !== (res.defaultBranch || 'main')) ?? res.branches[0] ?? '';
        setRemoteHeadBranch(nextHead);
        setRemoteSourceTab(res.prs.length > 0 ? 'prs' : 'branches');

        const displayKey = res.githubSlug || res.remoteUrl;
        setRecentRemoteUrls((prev) => {
          const next = [displayKey, ...prev.filter((u) => u.toLowerCase() !== displayKey.toLowerCase())].slice(0, 6);
          try {
            localStorage.setItem('prism.recentRemoteRepos.v1', JSON.stringify(next));
          } catch {
            // ignore storage errors
          }
          return next;
        });
      } catch (err) {
        if (seq !== remoteReqSeqRef.current) return;
        setRemoteRepoInfo(null);
        setRemoteRepoError(
          err instanceof Error ? err.message : 'Không thể đọc thông tin repository từ URL này.'
        );
      } finally {
        if (seq === remoteReqSeqRef.current) {
          setLoadingRemoteRepo(false);
        }
      }
    },
    [engineOffline]
  );

  const handleDeleteWorkspace = useCallback(
    async (ws: IsolatedPrWorkspace, deleteRuns = false) => {
      setDeletingWorkspaceId(ws.id);
      try {
        const res = await apiClient.deleteIsolatedWorkspace(ws.id, deleteRuns);
        onNotify(
          'success',
          `Đã xóa thư mục cô lập ${ws.prNumber ? `PR #${ws.prNumber}` : ws.headRef}`,
          `Giải phóng ${formatDiskBytes(res.freedBytes)}${res.stoppedProcesses > 0 ? ` · Đã dừng ${res.stoppedProcesses} tiến trình` : ''}.`
        );
        onWorkspaceDeleted?.(ws.id, res.deletedRunIds);
        await fetchWorkspaces();
        if (remoteRepoInfo) {
          setRemoteRepoInfo((prev) =>
            prev
              ? {
                  ...prev,
                  existingWorkspaces: prev.existingWorkspaces.filter((w) => w.id !== ws.id)
                }
              : prev
          );
        }
      } catch (err) {
        onNotify(
          'error',
          'Không thể xóa thư mục PR',
          err instanceof Error ? err.message : undefined
        );
      } finally {
        setDeletingWorkspaceId(null);
      }
    },
    [fetchWorkspaces, onNotify, onWorkspaceDeleted, remoteRepoInfo]
  );

  const handleDeleteMirror = useCallback(
    async (mirrorId: string, repoName: string) => {
      setDeletingWorkspaceId(`mirror:${mirrorId}`);
      try {
        const res = await apiClient.deleteWorkspaceMirror(mirrorId);
        onNotify(
          'success',
          `Đã xóa cache mirror ${repoName}`,
          `Giải phóng ${formatDiskBytes(res.freedBytes)}.`
        );
        await fetchWorkspaces();
      } catch (err) {
        onNotify(
          'error',
          'Không thể xóa cache mirror',
          err instanceof Error ? err.message : undefined
        );
      } finally {
        setDeletingWorkspaceId(null);
      }
    },
    [fetchWorkspaces, onNotify]
  );

  const handleCleanupAllWorkspaces = useCallback(
    async (includeMirrors = false) => {
      setCleaningAllWorkspaces(true);
      try {
        const res = await apiClient.cleanupIsolatedWorkspaces(includeMirrors);
        setConfirmCleanAll(false);
        onNotify(
          'success',
          includeMirrors ? 'Đã dọn sạch toàn bộ thư mục PR & cache mirror' : 'Đã xóa tất cả thư mục PR cô lập',
          `Đã xóa ${res.deletedWorkspaceIds.length} thư mục · Giải phóng ${formatDiskBytes(res.freedBytes)}.`
        );
        await fetchWorkspaces();
        if (remoteRepoInfo) {
          setRemoteRepoInfo((prev) =>
            prev
              ? {
                  ...prev,
                  mirrorCached: includeMirrors ? false : prev.mirrorCached,
                  existingWorkspaces: []
                }
              : prev
          );
        }
      } catch (err) {
        onNotify(
          'error',
          'Không thể dọn thư mục PR',
          err instanceof Error ? err.message : undefined
        );
      } finally {
        setCleaningAllWorkspaces(false);
      }
    },
    [fetchWorkspaces, onNotify, remoteRepoInfo]
  );

  const handleConfirmDeleteLocalBranch = useCallback(async () => {
    if (!branchDeleteModal || deletingBranch || !repoPath.trim()) return;
    const { pr, forceStage } = branchDeleteModal;
    const branch = pr.headRef;
    const isCheckedOut =
      repoInfo?.currentBranch === branch && !branchDeleteModal.switchedToBranch;
    const targetCheckoutBase =
      isCheckedOut && pr.baseRef && pr.baseRef !== branch ? pr.baseRef : undefined;

    setDeletingBranch(true);
    try {
      const res = await apiClient.deleteLocalBranch({
        repoPath: repoInfo?.repoPath || repoPath.trim(),
        branch,
        force: forceStage,
        ...(targetCheckoutBase ? { checkoutBase: targetCheckoutBase } : {})
      });
      if (res.deleted) {
        if (selectedPr?.id === pr.id) {
          setSelectedPr(null);
        }
        setBranchDeleteModal(null);
        onLocalBranchDeleted?.(branch, res.switchedToBranch);
        onNotify(
          'success',
          `Đã xóa nhánh local "${branch}"`,
          res.switchedToBranch
            ? `Đã chuyển sang nhánh ${res.switchedToBranch} và xóa ${branch}${res.forced ? ' (force -D)' : ''}.`
            : res.forced
              ? 'Đã xóa bằng git branch -D (chỉ xóa ở local, không ảnh hưởng remote).'
              : 'Đã xóa an toàn bằng git branch -d (chỉ xóa ở local, không ảnh hưởng remote).'
        );
        return;
      }

      if (res.unmerged || res.code === 'BRANCH_NOT_MERGED') {
        if (res.switchedToBranch) {
          onLocalBranchDeleted?.('', res.switchedToBranch);
        }
        setBranchDeleteModal({
          pr,
          forceStage: true,
          switchedToBranch: res.switchedToBranch ?? branchDeleteModal.switchedToBranch,
          errorNote: res.error
        });
        return;
      }

      setBranchDeleteModal((cur) =>
        cur
          ? {
              ...cur,
              switchedToBranch: res.switchedToBranch ?? cur.switchedToBranch,
              errorNote: res.error || `Không thể xóa nhánh local "${branch}".`
            }
          : null
      );
      onNotify('error', `Chưa thể xóa nhánh "${branch}"`, res.error);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Lỗi không xác định khi xóa nhánh local.';
      setBranchDeleteModal((cur) => (cur ? { ...cur, errorNote: msg } : null));
      onNotify('error', `Không thể xóa nhánh "${branch}"`, msg);
    } finally {
      setDeletingBranch(false);
    }
  }, [
    branchDeleteModal,
    deletingBranch,
    onLocalBranchDeleted,
    onNotify,
    repoInfo?.currentBranch,
    repoInfo?.repoPath,
    repoPath,
    selectedPr?.id
  ]);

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
    } else if (item.repoFullName) {
      onStartPrReview({
        repoPath: '',
        remoteUrl: `https://github.com/${item.repoFullName}.git`,
        isolateWorkspace: true,
        prNumber: item.number,
        baseRef: item.baseRef || undefined,
        headRef: item.headRef || undefined,
        provider,
        progressMessage: `Đang tạo thư mục cô lập cho PR #${item.number} (${item.repoFullName})...`
      });
    }
  };

  const handleBrowseFolder = async () => {
    setBrowseHint(null);
    const picked = await pickDirectoryNative();
    if (picked) {
      setRemoteRepoInfo(null);
      setRemoteRepoError(null);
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
      'Trình duyệt web không hỗ trợ chọn thư mục hệ thống — hãy dán đường dẫn repo hoặc link GitHub/Git repo vào ô bên cạnh rồi bấm Nạp.';
    setBrowseHint(hint);
    onNotify('info', 'Dán đường dẫn hoặc Link Git Repository', hint);
  };

  const inputLooksRemote = useMemo(() => looksLikeRemoteRepoUrl(pathInput), [pathInput]);

  const handleLoadSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = pathInput.trim();
    if (!trimmed) return;
    setBrowseHint(null);
    if (looksLikeRemoteRepoUrl(trimmed)) {
      void handleInspectRemoteUrl(trimmed);
    } else {
      setRemoteRepoInfo(null);
      setRemoteRepoError(null);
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

  const filteredRemotePrs = useMemo(() => {
    if (!remoteRepoInfo) return [];
    const q = remotePrSearch.trim().toLowerCase();
    if (!q) return remoteRepoInfo.prs;
    return remoteRepoInfo.prs.filter(
      (pr) =>
        pr.title.toLowerCase().includes(q) ||
        pr.author.toLowerCase().includes(q) ||
        pr.headRef.toLowerCase().includes(q) ||
        (pr.number ? `#${pr.number}`.includes(q) || String(pr.number).includes(q) : false)
    );
  }, [remoteRepoInfo, remotePrSearch]);

  const activeWorkspacesCount = useMemo(
    () => (workspacesData?.workspaces ?? []).filter((w) => w.existsOnDisk).length,
    [workspacesData]
  );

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
    <div className="prism-aura relative flex min-h-0 flex-1 flex-col overflow-y-auto px-3.5 py-3 sm:px-5 sm:py-4 lg:overflow-hidden">
      <div className="flex w-full flex-col gap-3 sm:gap-4 lg:min-h-0 lg:flex-1">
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
            <CliStatusGroupPill
              items={[
                {
                  key: 'gh',
                  label: 'gh',
                  ready: ghReady,
                  active: setupPopover === 'gh',
                  title: `gh CLI — ${
                    envStatus?.gh.authenticated
                      ? 'Đã đăng nhập (bấm xem lệnh)'
                      : envStatus?.gh.installed
                        ? 'Chưa đăng nhập (bấm xem lệnh)'
                        : 'Chưa cài đặt (bấm xem lệnh)'
                  }`,
                  onClick: () => setSetupPopover((v) => (v === 'gh' ? null : 'gh'))
                },
                {
                  key: 'claude',
                  label: 'Claude',
                  ready: claudeReady,
                  active: setupPopover === 'claude',
                  title: `Claude Code CLI — ${
                    claudeReady ? 'Sẵn sàng (bấm xem lệnh)' : 'Chưa cài đặt (bấm xem lệnh)'
                  }`,
                  onClick: () => setSetupPopover((v) => (v === 'claude' ? null : 'claude'))
                },
                {
                  key: 'codex',
                  label: 'Codex',
                  ready: codexReady,
                  active: setupPopover === 'codex',
                  title: `OpenAI Codex CLI — ${
                    codexReady ? 'Sẵn sàng (bấm xem lệnh)' : 'Chưa cài đặt (bấm xem lệnh)'
                  }`,
                  onClick: () => setSetupPopover((v) => (v === 'codex' ? null : 'codex'))
                }
              ]}
            />
            {hardwareLabel && (
              <div
                title={hardwareTooltip}
                className="hidden h-7 items-center gap-1.5 rounded-full bg-[var(--bg-surface)] px-2.5 text-[11px] font-medium text-[var(--text-secondary)] shadow-[var(--shadow-card)] xl:inline-flex"
              >
                <Cpu className="h-3 w-3 shrink-0 text-[var(--text-muted)]" />
                <span className="whitespace-nowrap">{hardwareLabel}</span>
              </div>
            )}
            <button
              type="button"
              onClick={() => setSetupPopover((v) => (v === 'prism-cli' ? null : 'prism-cli'))}
              title="Cài đặt Terminal CLI (prism .) & Skill Claude Code /prism-review"
              className={`hidden h-7 cursor-pointer items-center gap-1.5 rounded-full px-2.5 font-mono text-[11px] font-medium transition-colors lg:inline-flex ${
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
          <div className="flex shrink-0 items-center justify-between gap-2.5 rounded-2xl bg-[var(--bg-surface)] px-3.5 py-2 shadow-[var(--shadow-card)] sm:px-4 sm:py-2.5">
            <div className="flex min-w-0 flex-1 items-center gap-2.5">
              <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-violet-500/20 via-indigo-500/18 to-cyan-500/20 text-violet-700 dark:text-violet-300">
                <Sparkles className="h-3.5 w-3.5" />
              </div>
              <div className="min-w-0 truncate text-xs">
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
                <span className="whitespace-nowrap">Bắt đầu Tour 6 bước</span>
              </button>
              {onOpenGuideHub && (
                <button
                  type="button"
                  onClick={onOpenGuideHub}
                  className="hidden h-7 items-center gap-1 rounded-full bg-[var(--bg-surface-2)] px-2.5 text-[11.5px] font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] md:inline-flex"
                >
                  <span className="whitespace-nowrap">Xem Cẩm nang</span>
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

        {/* Primary 2-Column Fluid Workspace (fills full viewport height at >=lg, stacks cleanly without overlap below lg) */}
        <div className="flex flex-col lg:min-h-0 lg:flex-1">
        <div className="grid w-full grid-cols-1 items-start gap-3 sm:gap-4 lg:h-full lg:min-h-0 lg:max-h-full lg:flex-1 lg:grid-cols-[minmax(0,1fr)_clamp(320px,31%,450px)] lg:grid-rows-[minmax(0,1fr)] lg:items-stretch">
          {/* Left Column: Mở Git Repository */}
          <section
            data-tour="launchpad-repo"
            className="prism-card flex flex-col rounded-2xl p-3.5 sm:p-4 lg:h-full lg:min-h-0 lg:max-h-full lg:overflow-y-auto"
          >
            <div className="flex shrink-0 items-center justify-between gap-2">
              <div className="min-w-0">
                <h2 className="text-[14px] font-semibold tracking-tight text-[var(--text-primary)]">
                  Mở Git Repository hoặc Link Repo / PR
                </h2>
                <p className="mt-0.5 text-xs text-[var(--text-muted)]">
                  Chọn thư mục trên máy hoặc dán link GitHub/Git repo (hoặc link PR) — mỗi PR có thể tạo thư mục cô lập riêng để chạy &amp; test cục bộ.
                </p>
              </div>
              {repoInfo && !remoteRepoInfo && (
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
                  if (remoteRepoError) setRemoteRepoError(null);
                }}
                placeholder="/Users/you/projects/app  hoặc  https://github.com/org/repo(/pull/123)"
                className="min-w-0 flex-1 rounded-xl bg-[var(--bg-surface-2)]/75 px-3 py-2 font-mono text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] transition-colors focus:bg-[var(--bg-surface-2)] focus:outline-none"
              />
              <button
                type="submit"
                disabled={loadingRepo || loadingRemoteRepo || !pathInput.trim() || engineOffline}
                className={`inline-flex shrink-0 items-center gap-1.5 rounded-xl px-3.5 py-2 text-xs font-semibold transition-colors disabled:opacity-45 ${
                  inputLooksRemote
                    ? 'bg-violet-500/18 text-violet-700 hover:bg-violet-500/26 dark:text-violet-200'
                    : 'bg-[var(--bg-surface-2)] text-[var(--text-primary)] hover:brightness-105'
                }`}
              >
                {loadingRepo || loadingRemoteRepo ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : inputLooksRemote ? (
                  <>
                    <Globe className="h-3.5 w-3.5" />
                    <span>Nạp Link</span>
                  </>
                ) : (
                  'Nạp'
                )}
              </button>
            </form>

            {browseHint && (
              <div className="mt-2 shrink-0 rounded-lg bg-sky-500/12 px-3 py-1.5 text-[11px] text-sky-700 dark:text-sky-300">
                {browseHint}
              </div>
            )}

            {/* Recent local & remote repos chips */}
            {(recentRepos.length > 0 || recentRemoteUrls.length > 0) && (
              <div className="mt-2.5 flex shrink-0 flex-wrap items-center gap-1.5">
                <span className="text-[11px] text-[var(--text-muted)]">Gần đây:</span>
                {recentRemoteUrls.slice(0, 3).map((ru) => {
                  const active =
                    Boolean(remoteRepoInfo) &&
                    (remoteRepoInfo?.githubSlug?.toLowerCase() === ru.toLowerCase() ||
                      remoteRepoInfo?.remoteUrl.toLowerCase() === ru.toLowerCase());
                  return (
                    <button
                      key={`remote:${ru}`}
                      type="button"
                      disabled={loadingRemoteRepo || engineOffline}
                      onClick={() => {
                        setPathInput(ru);
                        void handleInspectRemoteUrl(ru);
                      }}
                      className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 font-mono text-[11px] transition-colors disabled:cursor-not-allowed disabled:opacity-45 ${
                        active
                          ? 'bg-cyan-500/18 text-cyan-700 dark:text-cyan-300'
                          : 'bg-cyan-500/10 text-cyan-700 hover:bg-cyan-500/18 dark:text-cyan-300'
                      }`}
                      title={`Remote Repo: ${ru}`}
                    >
                      <Globe className="h-2.5 w-2.5 shrink-0" />
                      <span>{ru}</span>
                    </button>
                  );
                })}
                {recentRepos.slice(0, 4).map((rp) => {
                  const name = repoBasename(rp);
                  const active = !remoteRepoInfo && normalizeRepoPathKey(rp) === normalizedRepoPath;
                  return (
                    <button
                      key={rp}
                      type="button"
                      disabled={loadingRepo || engineOffline}
                      onClick={() => {
                        setRemoteRepoInfo(null);
                        setRemoteRepoError(null);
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

            {(remoteRepoError || (!remoteRepoInfo && repoError)) && (
              <div className="mt-3 shrink-0 rounded-lg bg-rose-500/12 px-3 py-2 text-xs text-rose-700 dark:text-rose-300">
                {remoteRepoError || repoError}
              </div>
            )}

            {/* Remote Repo Inspector (Paste Repo URL or PR URL -> Isolated PR Folder) */}
            {loadingRemoteRepo ? (
              <div className="mt-4 flex min-h-0 flex-1 flex-col items-center justify-center overflow-y-auto rounded-xl bg-[var(--bg-surface-2)]/45 px-5 py-10 text-center">
                <div className="flex h-11 w-11 items-center justify-center rounded-2xl bg-[var(--bg-surface)] shadow-[var(--shadow-card)]">
                  <Loader2 className="h-5 w-5 animate-spin text-cyan-600 dark:text-cyan-400" />
                </div>
                <p className="mt-3 text-xs font-semibold text-[var(--text-primary)]">
                  Đang quét danh sách PR &amp; nhánh từ Remote Repository...
                </p>
                <p className="mt-1 max-w-md truncate rounded-md bg-[var(--bg-surface)] px-2.5 py-1 font-mono text-[11px] text-[var(--text-muted)]">
                  {pathInput.trim()}
                </p>
              </div>
            ) : remoteRepoInfo ? (
              <div className="mt-3.5 flex min-h-0 flex-1 flex-col">
                <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 pb-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="inline-flex items-center gap-1 rounded-full bg-cyan-500/14 px-2.5 py-1 text-[11px] font-semibold text-cyan-700 dark:text-cyan-300">
                      <Globe className="h-3 w-3" />
                      <span>{remoteRepoInfo.repoName}</span>
                    </span>
                    <button
                      type="button"
                      onClick={() => setRemoteSourceTab('prs')}
                      className={`relative flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-medium transition-colors ${
                        remoteSourceTab === 'prs'
                          ? 'text-[var(--text-primary)]'
                          : 'text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-secondary)]'
                      }`}
                    >
                      {remoteSourceTab === 'prs' && (
                        <SlidingTabIndicator
                          layoutId="launchpad-remote-tab"
                          className="rounded-lg bg-[var(--bg-active)]"
                        />
                      )}
                      <GitPullRequest className="relative z-10 h-3.5 w-3.5" />
                      <span className="relative z-10">Pull Requests</span>
                      <span className="relative z-10 rounded-full bg-[var(--bg-surface-2)] px-1.5 font-mono text-[10px] tabular-nums">
                        {remoteRepoInfo.prs.length}
                      </span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setRemoteSourceTab('branches')}
                      className={`relative flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-medium transition-colors ${
                        remoteSourceTab === 'branches'
                          ? 'text-[var(--text-primary)]'
                          : 'text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-secondary)]'
                      }`}
                    >
                      {remoteSourceTab === 'branches' && (
                        <SlidingTabIndicator
                          layoutId="launchpad-remote-tab"
                          className="rounded-lg bg-[var(--bg-active)]"
                        />
                      )}
                      <GitBranch className="relative z-10 h-3.5 w-3.5" />
                      <span className="relative z-10">Nhánh Remote</span>
                      <span className="relative z-10 rounded-full bg-[var(--bg-surface-2)] px-1.5 font-mono text-[10px] tabular-nums">
                        {remoteRepoInfo.branches.length}
                      </span>
                    </button>
                  </div>
                  <div className="flex items-center gap-1.5">
                    {remoteRepoInfo.mirrorCached && (
                      <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/12 px-2 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-300">
                        <CheckCircle2 className="h-3 w-3" />
                        Mirror cache sẵn sàng
                      </span>
                    )}
                    <button
                      type="button"
                      onClick={() => {
                        setRemoteRepoInfo(null);
                        setRemoteRepoError(null);
                      }}
                      title="Đóng chế độ Remote URL"
                      className="rounded-lg bg-[var(--bg-surface-2)] p-1 text-[var(--text-muted)] transition-colors hover:text-[var(--text-primary)]"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>

                {remoteRepoInfo.warning && (
                  <div className="mb-2.5 shrink-0 rounded-xl bg-amber-500/12 px-3 py-2 text-[11px] text-amber-800 dark:text-amber-200">
                    {remoteRepoInfo.warning}
                  </div>
                )}

                {remoteSourceTab === 'prs' ? (
                  <div className="flex min-h-0 flex-1 flex-col gap-2">
                    {remoteRepoInfo.prs.length > 5 && (
                      <div className="relative shrink-0">
                        <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
                        <input
                          type="text"
                          value={remotePrSearch}
                          onChange={(e) => setRemotePrSearch(e.target.value)}
                          placeholder="Tìm PR theo #số, tiêu đề, tác giả hoặc nhánh..."
                          className="w-full rounded-lg bg-[var(--bg-surface-2)]/75 py-1.5 pl-8 pr-7 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:bg-[var(--bg-surface-2)] focus:outline-none"
                        />
                      </div>
                    )}

                    {filteredRemotePrs.length === 0 ? (
                      <div className="rounded-xl bg-[var(--bg-surface-2)]/45 p-5 text-center text-xs text-[var(--text-muted)]">
                        Không có Pull Request đang mở. Hãy chuyển sang tab{' '}
                        <button
                          type="button"
                          onClick={() => setRemoteSourceTab('branches')}
                          className="font-semibold text-violet-700 hover:underline dark:text-violet-300"
                        >
                          Nhánh Remote
                        </button>{' '}
                        để tạo thư mục cô lập theo nhánh.
                      </div>
                    ) : (
                      <div className="flex max-h-[280px] min-h-0 flex-1 flex-col gap-1.5 overflow-y-auto pr-1 lg:max-h-none">
                        {filteredRemotePrs.map((pr) => {
                          const isSelected = selectedRemotePr?.id === pr.id;
                          const existingWs = remoteRepoInfo.existingWorkspaces.find(
                            (w) =>
                              (typeof pr.number === 'number' && w.prNumber === pr.number) ||
                              (!pr.number && w.headRef === pr.headRef)
                          );
                          return (
                            <button
                              key={pr.id}
                              type="button"
                              onClick={() => setSelectedRemotePr(pr)}
                              className={`flex items-start justify-between gap-3 rounded-xl px-3 py-2.5 text-left transition-colors ${
                                isSelected
                                  ? 'bg-violet-500/14 text-[var(--text-primary)]'
                                  : 'bg-[var(--bg-surface-2)]/55 text-[var(--text-primary)] hover:bg-[var(--bg-surface-2)]'
                              }`}
                            >
                              <div className="min-w-0 flex-1">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  {typeof pr.number === 'number' && (
                                    <span className="rounded bg-violet-500/18 px-1.5 py-0.5 font-mono text-[10.5px] font-semibold text-violet-700 dark:text-violet-300">
                                      #{pr.number}
                                    </span>
                                  )}
                                  <span className="truncate text-xs font-semibold">
                                    {pr.title}
                                  </span>
                                  {existingWs && (
                                    <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-300">
                                      <Layers className="h-2.5 w-2.5" />
                                      Đã có thư mục cô lập
                                    </span>
                                  )}
                                </div>
                                <div className="mt-1 flex flex-wrap items-center gap-2 text-[11px] text-[var(--text-muted)]">
                                  <span className="font-mono text-[10.5px] text-[var(--text-secondary)]">
                                    {pr.baseRef} ← {pr.headRef}
                                  </span>
                                  <span>· {pr.author}</span>
                                  {pr.changedFiles > 0 && (
                                    <span className="font-mono text-[10.5px]">
                                      <span className="text-emerald-700 dark:text-emerald-400">
                                        +{formatCompactDiffStat(pr.additions)}
                                      </span>{' '}
                                      <span className="text-rose-700 dark:text-rose-400">
                                        -{formatCompactDiffStat(pr.deletions)}
                                      </span>{' '}
                                      · {pr.changedFiles}f
                                    </span>
                                  )}
                                </div>
                              </div>
                              {isSelected && (
                                <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-violet-700 dark:text-violet-300" />
                              )}
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="grid grid-cols-1 gap-2.5 rounded-xl bg-[var(--bg-surface-2)]/45 p-3 sm:grid-cols-2">
                    <div>
                      <label className="text-[10.5px] font-medium text-[var(--text-muted)]">
                        Nhánh gốc (Base)
                      </label>
                      <select
                        value={remoteBaseBranch}
                        onChange={(e) => setRemoteBaseBranch(e.target.value)}
                        className="mt-1 w-full rounded-lg bg-[var(--bg-surface)] px-2.5 py-1.5 font-mono text-xs text-[var(--text-primary)] focus:outline-none"
                      >
                        {remoteRepoInfo.branches.map((b) => (
                          <option key={b} value={b}>
                            {b}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label className="text-[10.5px] font-medium text-[var(--text-muted)]">
                        Nhánh PR cần review (Head)
                      </label>
                      <select
                        value={remoteHeadBranch}
                        onChange={(e) => setRemoteHeadBranch(e.target.value)}
                        className="mt-1 w-full rounded-lg bg-[var(--bg-surface)] px-2.5 py-1.5 font-mono text-xs text-[var(--text-primary)] focus:outline-none"
                      >
                        {remoteRepoInfo.branches.map((b) => (
                          <option key={b} value={b}>
                            {b}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>
                )}

                {/* Isolated PR Workspace Notice + Action Bar */}
                <div className="mt-auto shrink-0 pt-3">
                  <div className="flex flex-col gap-2.5 rounded-xl bg-[var(--bg-surface-2)]/50 p-3">
                  <div className="flex items-start gap-2 text-[11px] text-[var(--text-secondary)]">
                    <Layers className="mt-0.5 h-3.5 w-3.5 shrink-0 text-cyan-600 dark:text-cyan-400" />
                    <span>
                      Sẽ tự động tạo <strong>thư mục cô lập riêng</strong> cho PR này tại{' '}
                      <code className="rounded bg-[var(--bg-surface)] px-1 py-0.5 font-mono text-[10px]">
                        ~/.prism-review/workspaces/prs/
                      </code>{' '}
                      để cài đặt, chạy dev server &amp; test ngay trên local, và có thể xóa sạch sau khi review xong.
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={() => {
                          const order: ReviewProvider[] = ['ast-only', 'claude-cli', 'codex-cli', 'both'];
                          const available = order.filter((p) => {
                            if (p === 'claude-cli') return !envStatus || claudeReady;
                            if (p === 'codex-cli') return !envStatus || codexReady;
                            if (p === 'both') return !envStatus || (claudeReady && codexReady);
                            return true;
                          });
                          const idx = available.indexOf(provider);
                          const next = available[(idx + 1) % available.length] ?? 'ast-only';
                          onChangeProvider(next);
                        }}
                        title="Bấm để đổi nhanh động cơ phân tích AI"
                        className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--bg-surface)] px-2.5 py-1.5 text-[11px] text-[var(--text-muted)] transition-colors hover:text-[var(--text-primary)] hover:brightness-105"
                      >
                        <span className={`h-2 w-2 rounded-full ${PROVIDER_META[provider].dotClass}`} />
                        <span>Động cơ:</span>
                        <span className="font-semibold text-[var(--text-primary)]">
                          {PROVIDER_META[provider].label}
                        </span>
                      </button>
                      {remoteSourceTab === 'branches' &&
                        remoteBaseBranch &&
                        remoteHeadBranch &&
                        remoteBaseBranch === remoteHeadBranch && (
                          <span className="text-[11px] text-amber-700 dark:text-amber-300">
                            Chọn 2 nhánh khác nhau để so sánh
                          </span>
                        )}
                    </div>
                    <button
                      type="button"
                      disabled={
                        starting ||
                        engineOffline ||
                        (remoteSourceTab === 'prs'
                          ? !selectedRemotePr
                          : !remoteBaseBranch ||
                            !remoteHeadBranch ||
                            remoteBaseBranch === remoteHeadBranch)
                      }
                      onClick={() => {
                        if (remoteSourceTab === 'prs' && selectedRemotePr) {
                          onStartPrReview({
                            repoPath: '',
                            remoteUrl: remoteRepoInfo.remoteUrl,
                            isolateWorkspace: true,
                            prNumber: selectedRemotePr.number,
                            baseRef: selectedRemotePr.baseRef,
                            headRef: selectedRemotePr.headRef,
                            provider,
                            progressMessage: `Đang tạo thư mục cô lập & nạp ${selectedRemotePr.number ? `PR #${selectedRemotePr.number}` : selectedRemotePr.headRef} (${remoteRepoInfo.repoName})...`
                          });
                        } else if (remoteBaseBranch && remoteHeadBranch && remoteBaseBranch !== remoteHeadBranch) {
                          onStartPrReview({
                            repoPath: '',
                            remoteUrl: remoteRepoInfo.remoteUrl,
                            isolateWorkspace: true,
                            baseRef: remoteBaseBranch,
                            headRef: remoteHeadBranch,
                            provider,
                            progressMessage: `Đang tạo thư mục cô lập cho nhánh ${remoteHeadBranch} (${remoteRepoInfo.repoName})...`
                          });
                        }
                      }}
                      className="prism-btn-glow inline-flex shrink-0 items-center gap-1.5 rounded-xl px-4 py-2 text-xs font-semibold"
                    >
                      {starting ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Layers className="h-3.5 w-3.5" />
                      )}
                      <span>Tạo thư mục cô lập &amp; Review</span>
                      <ArrowRight className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
                </div>
              </div>
            ) : repoInfo ? (
              <div className="mt-3.5 flex min-h-0 flex-1 flex-col">
                <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 pb-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => setSourceTab('prs')}
                      className={`relative flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-medium transition-colors ${
                        sourceTab === 'prs'
                          ? 'text-[var(--text-primary)]'
                          : 'text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-secondary)]'
                      }`}
                    >
                      {sourceTab === 'prs' && (
                        <SlidingTabIndicator
                          layoutId="launchpad-local-tab"
                          className="rounded-lg bg-[var(--bg-active)]"
                        />
                      )}
                      <GitPullRequest className="relative z-10 h-3.5 w-3.5" />
                      <span className="relative z-10">{prTabLabel}</span>
                      <span className="relative z-10 rounded-full bg-[var(--bg-surface-2)] px-1.5 font-mono text-[10px] tabular-nums">
                        {repoInfo.prs.length}
                      </span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setSourceTab('branches')}
                      className={`relative flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-medium transition-colors ${
                        sourceTab === 'branches'
                          ? 'text-[var(--text-primary)]'
                          : 'text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-secondary)]'
                      }`}
                    >
                      {sourceTab === 'branches' && (
                        <SlidingTabIndicator
                          layoutId="launchpad-local-tab"
                          className="rounded-lg bg-[var(--bg-active)]"
                        />
                      )}
                      <GitBranch className="relative z-10 h-3.5 w-3.5" />
                      <span className="relative z-10">So sánh nhánh Local</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setSourceTab('working-tree')}
                      className={`relative flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-medium transition-colors ${
                        sourceTab === 'working-tree'
                          ? 'text-[var(--text-primary)]'
                          : 'text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-secondary)]'
                      }`}
                    >
                      {sourceTab === 'working-tree' && (
                        <SlidingTabIndicator
                          layoutId="launchpad-local-tab"
                          className="rounded-lg bg-[var(--bg-active)]"
                        />
                      )}
                      <FileDiff className="relative z-10 h-3.5 w-3.5" />
                      <span className="relative z-10">Chưa commit</span>
                      <span
                        className={`relative z-10 rounded-full px-1.5 font-mono text-[10px] tabular-nums ${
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
                    <div className="mt-1 flex min-h-0 flex-1 flex-col gap-2">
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

                      <div className="flex max-h-[340px] min-h-0 flex-1 flex-col gap-1.5 overflow-y-auto pr-1 lg:max-h-none">
                        {filteredPrs.length === 0 ? (
                          <div className="py-6 text-center text-xs text-[var(--text-muted)]">
                            Không có PR nào khớp “{prSearch}”.
                          </div>
                        ) : (
                          filteredPrs.map((pr) => {
                            const isSelected = selectedPr?.id === pr.id;
                            const isLocalBranchPr = pr.source !== 'github-pr';
                            const canDeleteLocalBranch =
                              pr.source === 'local-branch' &&
                              Boolean(pr.headRef) &&
                              !['main', 'master', 'dev', 'develop', 'HEAD'].includes(pr.headRef);
                            const totalDiffLines = pr.additions + pr.deletions;
                            const isHugeDiff = totalDiffLines >= 50_000;
                            const triggerDirectReview = () => {
                              if (starting || engineOffline) return;
                              setSelectedPr(pr);
                              onStartPrReview({
                                repoPath,
                                isolateWorkspace: isolateLocalPr,
                                prNumber: pr.number,
                                baseRef: pr.baseRef,
                                headRef: pr.headRef,
                                provider,
                                ...(isolateLocalPr
                                  ? {
                                      progressMessage: `Đang tạo thư mục cô lập cho ${pr.number ? `PR #${pr.number}` : pr.headRef}...`
                                    }
                                  : {})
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
                                title={
                                  isolateLocalPr
                                    ? 'Bấm để chọn · Nhấn đúp để tạo thư mục cô lập & Review ngay'
                                    : 'Bấm để chọn · Nhấn đúp để bắt đầu Review trực tiếp'
                                }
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
                                      {pr.changedFiles} file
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

                                  <div className="flex shrink-0 items-center gap-1.5">
                                    {canDeleteLocalBranch && (
                                      <PrismTooltip
                                        label="Xóa nhánh local"
                                        description={`Xóa nhánh "${pr.headRef}" khỏi Git local (có hộp thoại xác nhận)`}
                                      >
                                        <button
                                          type="button"
                                          disabled={starting || engineOffline || deletingBranch}
                                          onClick={(e) => {
                                            e.stopPropagation();
                                            setBranchDeleteModal({ pr, forceStage: false });
                                          }}
                                          onDoubleClick={(e) => e.stopPropagation()}
                                          aria-label={`Xóa nhánh local ${pr.headRef}`}
                                          className={`inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-rose-500/10 text-rose-600 transition-all hover:bg-rose-500/20 hover:text-rose-700 disabled:opacity-45 dark:text-rose-300 dark:hover:text-rose-200 ${
                                            isSelected
                                              ? 'opacity-100'
                                              : 'opacity-0 group-hover:opacity-100 focus-visible:opacity-100'
                                          }`}
                                        >
                                          <Trash2 className="h-3.5 w-3.5" />
                                        </button>
                                      </PrismTooltip>
                                    )}

                                    <button
                                      type="button"
                                      disabled={starting || engineOffline}
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        triggerDirectReview();
                                      }}
                                      onDoubleClick={(e) => e.stopPropagation()}
                                      title={
                                        isolateLocalPr
                                          ? 'Tạo thư mục cô lập & Review ngay (nhấn đúp)'
                                          : 'Bắt đầu Review trực tiếp (nhấn đúp)'
                                      }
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
                  <div className="mt-1 flex min-h-0 flex-1 flex-col gap-2.5">
                    {/* Unified interactive Working Tree filter strip + quiet Untracked & branch indicator */}
                    <div className="flex shrink-0 flex-wrap items-center justify-between gap-2">
                      <div
                        role="group"
                        aria-label="Lọc phạm vi thay đổi chưa commit"
                        className="inline-flex flex-wrap items-center gap-1 rounded-xl bg-[var(--bg-surface-2)]/80 p-1"
                      >
                        {(
                          [
                            ['all', 'Tất cả', workingTree.totalFiles, 'Toàn bộ thay đổi chưa commit'],
                            ['staged', 'Staged', workingTree.stagedFiles, 'Chỉ review các thay đổi đã git add (Staged)'],
                            [
                              'unstaged',
                              'Unstaged',
                              workingTree.unstagedFiles + workingTree.untrackedFiles,
                              workingTree.untrackedFiles > 0
                                ? `Bao gồm ${workingTree.unstagedFiles} file sửa đổi và ${workingTree.untrackedFiles} file mới (Untracked)`
                                : 'Chỉ review các thay đổi chưa stage'
                            ]
                          ] as const
                        ).map(([mode, label, count, tooltip]) => {
                          const active = workingTreeMode === mode;
                          return (
                            <button
                              key={mode}
                              type="button"
                              title={tooltip}
                              aria-pressed={active}
                              onClick={() => setWorkingTreeMode(mode)}
                              className={`inline-flex cursor-pointer items-center gap-1 rounded-lg px-2.5 py-1 text-[11px] font-medium transition-colors ${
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

                      <div className="flex min-w-0 items-center gap-2">
                        <span
                          title="Số file mới chưa được git track (được gộp trong phạm vi Tất cả & Unstaged)"
                          className={`inline-flex shrink-0 items-center rounded-full px-2 py-0.5 text-[10.5px] font-medium tabular-nums ${
                            workingTree.untrackedFiles > 0
                              ? 'bg-sky-500/12 text-sky-700 dark:text-sky-300'
                              : 'bg-[var(--bg-surface-2)]/65 text-[var(--text-muted)]'
                          }`}
                        >
                          Untracked ({workingTree.untrackedFiles})
                        </span>
                        <span
                          className="max-w-[260px] truncate font-mono text-[10.5px] text-[var(--text-muted)]"
                          title={repoInfo.currentBranch}
                        >
                          {repoInfo.currentBranch}
                        </span>
                      </div>
                    </div>

                    {workingTreeModeCount === 0 && (
                      <p className="shrink-0 text-[11px] text-amber-700 dark:text-amber-300">
                        Không có thay đổi nào ở phạm vi này — hãy chọn “Tất cả” hoặc stage file trước.
                      </p>
                    )}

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

                  <div className="flex flex-wrap items-center justify-between gap-2">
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
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        aria-pressed={isolateLocalPr}
                        onClick={() => setIsolateLocalPr((v) => !v)}
                        title="Tạo thư mục Git Worktree riêng trong ~/.prism-review/workspaces/prs/ để chạy & test PR mà không đổi nhánh trên thư mục gốc"
                        className={`inline-flex shrink-0 items-center gap-1.5 rounded-xl px-2.5 py-2 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500/45 ${
                          isolateLocalPr
                            ? 'bg-cyan-500/16 text-cyan-700 hover:bg-cyan-500/22 dark:text-cyan-300 dark:hover:bg-cyan-500/24'
                            : 'bg-[var(--bg-surface-2)]/75 text-[var(--text-muted)] hover:bg-[var(--bg-surface-2)] hover:text-[var(--text-primary)]'
                        }`}
                      >
                        <span
                          aria-hidden="true"
                          className={`inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-[4px] transition-colors ${
                            isolateLocalPr
                              ? 'bg-cyan-600 text-white dark:bg-cyan-400 dark:text-slate-950'
                              : 'bg-[var(--text-muted)]/25'
                          }`}
                        >
                          {isolateLocalPr && <Check className="h-2.5 w-2.5 stroke-[3]" />}
                        </span>
                        <Layers className="h-3.5 w-3.5 shrink-0" />
                        <span>Cô lập thư mục PR</span>
                      </button>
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
                              isolateWorkspace: isolateLocalPr,
                              prNumber: selectedPr.number,
                              baseRef: selectedPr.baseRef,
                              headRef: selectedPr.headRef,
                              provider,
                              ...(isolateLocalPr
                                ? {
                                    progressMessage: `Đang tạo thư mục cô lập cho ${selectedPr.number ? `PR #${selectedPr.number}` : selectedPr.headRef}...`
                                  }
                                : {})
                            });
                          } else if (!sameBranches) {
                            onStartPrReview({
                              repoPath,
                              isolateWorkspace: isolateLocalPr,
                              baseRef: baseBranch,
                              headRef: headBranch,
                              provider,
                              ...(isolateLocalPr
                                ? {
                                    progressMessage: `Đang tạo thư mục cô lập cho nhánh ${headBranch}...`
                                  }
                                : {})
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
                        {isolateLocalPr ? 'Cô lập & Review' : 'Bắt đầu Review'}
                      </button>
                    </div>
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
              <div className="mt-4 flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto rounded-xl bg-[var(--bg-surface-2)]/35 p-4">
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
                  Dán đường dẫn thư mục, link GitHub/Git repo (hoặc link PR) hoặc bấm “Chọn thư mục” để tự động phát hiện PR đang mở.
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

          {/* Right Column: Phiên gần đây & Inbox PR */}
          <section className="prism-card flex flex-col rounded-2xl p-3.5 sm:p-4 lg:h-full lg:min-h-0 lg:max-h-full">
            <div className="flex shrink-0 flex-wrap items-center justify-between gap-2">
              <div className="inline-flex min-w-0 items-center gap-0.5 rounded-xl bg-[var(--bg-surface-2)]/85 p-1">
                <button
                  type="button"
                  onClick={() => handleSelectRightTab('recent')}
                  className={`relative inline-flex items-center gap-1 rounded-lg px-1.5 py-1 text-[11px] font-semibold whitespace-nowrap transition-colors xl:px-2 ${
                    rightTab === 'recent'
                      ? 'text-[var(--text-primary)]'
                      : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  {rightTab === 'recent' && (
                    <SlidingTabIndicator
                      layoutId="launchpad-right-tab"
                      className="rounded-lg bg-[var(--bg-surface)] shadow-sm"
                    />
                  )}
                  <History className="relative z-10 h-3 w-3 shrink-0 text-violet-700 dark:text-violet-300" />
                  <span className="relative z-10">Gần đây</span>
                  <span className="relative z-10 rounded-full bg-[var(--bg-surface-2)] px-1 font-mono text-[10px] tabular-nums">
                    {recentRuns.length}
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => handleSelectRightTab('inbox')}
                  className={`relative inline-flex items-center gap-1 rounded-lg px-1.5 py-1 text-[11px] font-semibold whitespace-nowrap transition-colors xl:px-2 ${
                    rightTab === 'inbox'
                      ? 'text-[var(--text-primary)]'
                      : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  {rightTab === 'inbox' && (
                    <SlidingTabIndicator
                      layoutId="launchpad-right-tab"
                      className="rounded-lg bg-[var(--bg-surface)] shadow-sm"
                    />
                  )}
                  <Inbox className="relative z-10 h-3 w-3 shrink-0 text-cyan-700 dark:text-cyan-300" />
                  <span className="relative z-10">Inbox</span>
                  {inboxData !== null && (
                    <span
                      className={`relative z-10 rounded-full px-1 font-mono text-[10px] tabular-nums ${
                        inboxData.items.length > 0
                          ? 'bg-violet-500/18 text-violet-700 dark:text-violet-300'
                          : 'bg-[var(--bg-surface-2)] text-[var(--text-muted)]'
                      }`}
                    >
                      {inboxData.items.length}
                    </span>
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => handleSelectRightTab('workspaces')}
                  className={`relative inline-flex items-center gap-1 rounded-lg px-1.5 py-1 text-[11px] font-semibold whitespace-nowrap transition-colors xl:px-2 ${
                    rightTab === 'workspaces'
                      ? 'text-[var(--text-primary)]'
                      : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                  }`}
                  title="Quản lý các thư mục PR cô lập đã tạo trên máy để chạy test & dọn dẹp"
                >
                  {rightTab === 'workspaces' && (
                    <SlidingTabIndicator
                      layoutId="launchpad-right-tab"
                      className="rounded-lg bg-[var(--bg-surface)] shadow-sm"
                    />
                  )}
                  <Layers className="relative z-10 h-3 w-3 shrink-0 text-emerald-700 dark:text-emerald-300" />
                  <span className="relative z-10">Thư mục PR</span>
                  {activeWorkspacesCount > 0 && (
                    <span className="relative z-10 rounded-full bg-emerald-500/18 px-1 font-mono text-[10px] font-semibold text-emerald-700 tabular-nums dark:text-emerald-300">
                      {activeWorkspacesCount}
                    </span>
                  )}
                </button>
              </div>

              {rightTab === 'recent' ? (
                repoPath ? (
                  <div className="ml-auto inline-flex shrink-0 rounded-lg bg-[var(--bg-surface-2)] p-0.5 text-[10.5px]">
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
              ) : rightTab === 'inbox' ? (
                <button
                  type="button"
                  disabled={loadingInbox || engineOffline}
                  onClick={() => void fetchInbox()}
                  title="Làm mới danh sách PR từ GitHub & repo local"
                  className="inline-flex items-center gap-1 rounded-lg bg-[var(--bg-surface-2)] px-2 py-1 text-[11px] font-medium text-[var(--text-secondary)] transition-colors hover:text-[var(--text-primary)] hover:brightness-105 disabled:opacity-45"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${loadingInbox ? 'animate-spin' : ''}`} />
                </button>
              ) : (
                <button
                  type="button"
                  disabled={loadingWorkspaces || engineOffline}
                  onClick={() => void fetchWorkspaces()}
                  title="Làm mới danh sách thư mục PR cô lập"
                  className="inline-flex items-center gap-1 rounded-lg bg-[var(--bg-surface-2)] px-2 py-1 text-[11px] font-medium text-[var(--text-secondary)] transition-colors hover:text-[var(--text-primary)] hover:brightness-105 disabled:opacity-45"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${loadingWorkspaces ? 'animate-spin' : ''}`} />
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
                  <div className="mt-3 flex max-h-[420px] min-h-0 flex-1 flex-col gap-2 overflow-y-auto pr-1 lg:max-h-none">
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
            ) : rightTab === 'inbox' ? (
              <div className="mt-2.5 flex min-h-0 flex-1 flex-col">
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
                  <div className="flex max-h-[420px] min-h-0 flex-1 flex-col gap-2 overflow-y-auto pr-1 lg:max-h-none">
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
                              <div className="flex shrink-0 items-center gap-1">
                                <button
                                  type="button"
                                  disabled={starting || engineOffline}
                                  onClick={() => handleReviewInboxItem(item)}
                                  title={`Tự tạo thư mục cô lập cho PR #${item.number} (${item.repoFullName}) để review & test cục bộ`}
                                  className="inline-flex items-center gap-1 rounded-lg bg-cyan-500/16 px-2.5 py-1 text-[11px] font-semibold text-cyan-700 transition-colors hover:bg-cyan-500/25 disabled:opacity-45 dark:text-cyan-300"
                                >
                                  <Layers className="h-3 w-3" />
                                  <span>Review cô lập</span>
                                </button>
                                <button
                                  type="button"
                                  onClick={() => void openExternalUrl(item.url)}
                                  title="Mở PR trên GitHub"
                                  className="inline-flex h-6 w-6 items-center justify-center rounded-lg bg-[var(--bg-surface)] text-[var(--text-secondary)] transition-colors hover:text-[var(--text-primary)] hover:brightness-105"
                                >
                                  <ExternalLink className="h-3 w-3" />
                                </button>
                              </div>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            ) : (
              /* Tab 3: Thư mục PR cô lập (Isolated PR Workspaces & Cleanup) */
              <div className="mt-3 flex min-h-0 flex-1 flex-col gap-2.5">
                {workspacesData && (
                  <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 rounded-xl bg-[var(--bg-surface-2)]/55 px-3 py-2 text-[11px]">
                    <div className="flex items-center gap-1.5 text-[var(--text-secondary)]">
                      <HardDrive className="h-3.5 w-3.5 text-emerald-700 dark:text-emerald-300" />
                      <span>
                        PR:{' '}
                        <strong className="font-mono text-[var(--text-primary)]">
                          {formatDiskBytes(workspacesData.totalWorkspaceBytes)}
                        </strong>
                      </span>
                      {workspacesData.totalMirrorBytes > 0 && (
                        <>
                          <span>·</span>
                          <span>
                            Mirror:{' '}
                            <strong className="font-mono text-[var(--text-primary)]">
                              {formatDiskBytes(workspacesData.totalMirrorBytes)}
                            </strong>
                          </span>
                        </>
                      )}
                    </div>
                    {activeWorkspacesCount > 0 &&
                      (confirmCleanAll ? (
                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            disabled={cleaningAllWorkspaces}
                            onClick={() => void handleCleanupAllWorkspaces(false)}
                            className="inline-flex items-center gap-1 rounded-md bg-rose-500/18 px-2 py-0.5 text-[10.5px] font-semibold text-rose-700 hover:bg-rose-500/26 dark:text-rose-300"
                          >
                            {cleaningAllWorkspaces && <Loader2 className="h-3 w-3 animate-spin" />}
                            Xác nhận xóa hết
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmCleanAll(false)}
                            className="rounded-md bg-[var(--bg-surface)] px-1.5 py-0.5 text-[10.5px] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                          >
                            Hủy
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setConfirmCleanAll(true)}
                          className="inline-flex items-center gap-1 rounded-md bg-rose-500/12 px-2 py-0.5 text-[10.5px] font-medium text-rose-700 transition-colors hover:bg-rose-500/20 dark:text-rose-300"
                        >
                          <Trash2 className="h-3 w-3" />
                          <span>Xóa hết PR</span>
                        </button>
                      ))}
                  </div>
                )}

                {loadingWorkspaces && !workspacesData ? (
                  <div className="flex flex-1 flex-col items-center justify-center rounded-xl bg-[var(--bg-surface-2)]/45 p-6 text-center">
                    <Loader2 className="h-5 w-5 animate-spin text-emerald-600 dark:text-emerald-400" />
                    <p className="mt-2 text-xs text-[var(--text-secondary)]">
                      Đang quét các thư mục PR cô lập...
                    </p>
                  </div>
                ) : activeWorkspacesCount === 0 ? (
                  <div className="flex flex-1 flex-col items-center justify-center rounded-xl bg-[var(--bg-surface-2)]/45 p-6 text-center">
                    <Layers className="h-6 w-6 text-[var(--text-muted)]/60" />
                    <p className="mt-2 text-xs font-medium text-[var(--text-secondary)]">
                      Chưa có thư mục PR cô lập nào trên đĩa
                    </p>
                    <p className="mt-1 max-w-xs text-[11px] leading-relaxed text-[var(--text-muted)]">
                      Dán link GitHub/Git repo bên trái hoặc bật “Cô lập thư mục PR” khi review — mỗi PR sẽ có thư mục riêng để chạy test và xóa gọn sau khi xong.
                    </p>
                  </div>
                ) : (
                  <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto pr-1">
                    {(workspacesData?.workspaces ?? [])
                      .filter((w) => w.existsOnDisk)
                      .map((ws) => {
                        const runningProcs = (ws.processes ?? []).filter((p) => p.status === 'running');
                        const liveUrl = runningProcs.flatMap((p) => p.detectedUrls)[0];
                        const latestRunId = ws.runIds.find((rid) => recentRuns.some((r) => r.id === rid));
                        const isDeleting = deletingWorkspaceId === ws.id;
                        return (
                          <div
                            key={ws.id}
                            className="flex flex-col gap-2 rounded-xl bg-[var(--bg-surface-2)]/55 p-3 transition-colors hover:bg-[var(--bg-surface-2)]/85"
                          >
                            <div className="flex items-start justify-between gap-2">
                              <div className="min-w-0 flex-1">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <span className="rounded bg-cyan-500/16 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-cyan-700 dark:text-cyan-300">
                                    {ws.prNumber ? `PR #${ws.prNumber}` : ws.headRef}
                                  </span>
                                  <span className="truncate text-xs font-semibold text-[var(--text-primary)]">
                                    {ws.repoName}
                                  </span>
                                </div>
                                {ws.prTitle && (
                                  <p className="mt-0.5 truncate text-[11px] text-[var(--text-secondary)]">
                                    {ws.prTitle}
                                  </p>
                                )}
                                <div className="mt-1 flex flex-wrap items-center gap-1.5 font-mono text-[10px] text-[var(--text-muted)]">
                                  <span>{formatDiskBytes(ws.sizeBytes)}</span>
                                  <span>·</span>
                                  <span>{formatRelativeTime(ws.lastUsedAt)}</span>
                                  {runningProcs.length > 0 && (
                                    <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/16 px-1.5 py-0.5 text-[9.5px] font-semibold text-emerald-700 dark:text-emerald-300">
                                      <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-500" />
                                      {liveUrl ? liveUrl.replace(/^https?:\/\//, '') : `${runningProcs.length} đang chạy`}
                                    </span>
                                  )}
                                </div>
                              </div>
                            </div>

                            <div className="flex flex-wrap items-center gap-1.5">
                              {latestRunId ? (
                                <button
                                  type="button"
                                  onClick={() => onOpenRun(latestRunId)}
                                  className="inline-flex items-center gap-1 rounded-lg bg-violet-500/16 px-2 py-1 text-[10.5px] font-semibold text-violet-700 hover:bg-violet-500/24 dark:text-violet-300"
                                >
                                  <ArrowRight className="h-3 w-3" />
                                  <span>Mở Review</span>
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  disabled={starting || engineOffline}
                                  onClick={() =>
                                    onStartPrReview({
                                      repoPath: ws.workspacePath,
                                      workspaceId: ws.id,
                                      prNumber: ws.prNumber,
                                      baseRef: ws.baseRef,
                                      headRef: ws.headRef,
                                      provider
                                    })
                                  }
                                  className="inline-flex items-center gap-1 rounded-lg bg-violet-500/16 px-2 py-1 text-[10.5px] font-semibold text-violet-700 hover:bg-violet-500/24 disabled:opacity-45 dark:text-violet-300"
                                >
                                  <Play className="h-3 w-3" />
                                  <span>Review</span>
                                </button>
                              )}
                              {onOpenWorkspaceSandbox && (
                                <button
                                  type="button"
                                  onClick={() => onOpenWorkspaceSandbox(ws.id)}
                                  className="inline-flex items-center gap-1 rounded-lg bg-emerald-500/14 px-2 py-1 text-[10.5px] font-semibold text-emerald-700 hover:bg-emerald-500/22 dark:text-emerald-300"
                                >
                                  <Terminal className="h-3 w-3" />
                                  <span>Chạy &amp; Test</span>
                                </button>
                              )}
                              <button
                                type="button"
                                onClick={() => void apiClient.openWorkspaceFolder(ws.id)}
                                title={ws.workspacePath}
                                className="inline-flex items-center gap-1 rounded-lg bg-[var(--bg-surface)] px-2 py-1 text-[10.5px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                              >
                                <FolderOpen className="h-3 w-3" />
                                <span>Mở</span>
                              </button>
                              <button
                                type="button"
                                disabled={isDeleting}
                                onClick={() => void handleDeleteWorkspace(ws, false)}
                                title="Dừng tiến trình & xóa sạch thư mục PR này khỏi máy"
                                className="ml-auto inline-flex items-center gap-1 rounded-lg bg-rose-500/12 px-2 py-1 text-[10.5px] font-semibold text-rose-700 hover:bg-rose-500/22 disabled:opacity-45 dark:text-rose-300"
                              >
                                {isDeleting ? (
                                  <Loader2 className="h-3 w-3 animate-spin" />
                                ) : (
                                  <Trash2 className="h-3 w-3" />
                                )}
                                <span>Xóa</span>
                              </button>
                            </div>
                          </div>
                        );
                      })}
                  </div>
                )}

                {/* Mirror Caches Strip (reclaim space when done with a remote repo) */}
                {(workspacesData?.mirrors ?? []).length > 0 && (
                  <div className="mt-auto shrink-0 rounded-xl bg-[var(--bg-surface-2)]/40 p-2.5">
                    <div className="mb-1.5 flex items-center justify-between text-[10.5px] text-[var(--text-muted)]">
                      <span className="font-semibold text-[var(--text-secondary)]">
                        Cache Git Mirror ({workspacesData!.mirrors.length})
                      </span>
                      <span>Tăng tốc tạo thư mục PR lần sau</span>
                    </div>
                    <div className="flex flex-col gap-1">
                      {workspacesData!.mirrors.slice(0, 4).map((m) => (
                        <div
                          key={m.id}
                          className="flex items-center justify-between gap-2 rounded-lg bg-[var(--bg-surface)] px-2 py-1 text-[10.5px]"
                        >
                          <div className="flex min-w-0 items-center gap-1.5">
                            <Globe className="h-3 w-3 shrink-0 text-cyan-600 dark:text-cyan-400" />
                            <span className="truncate font-mono text-[var(--text-primary)]">
                              {m.repoName}
                            </span>
                            <span className="shrink-0 font-mono text-[10px] text-[var(--text-muted)]">
                              {formatDiskBytes(m.sizeBytes)}
                            </span>
                          </div>
                          <button
                            type="button"
                            disabled={deletingWorkspaceId === `mirror:${m.id}`}
                            onClick={() => void handleDeleteMirror(m.id, m.repoName)}
                            title="Xóa cache mirror (và các thư mục PR gắn với repo này)"
                            className="shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium text-rose-700 hover:bg-rose-500/14 dark:text-rose-300"
                          >
                            Xóa cache
                          </button>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}
          </section>
        </div>
        </div>
      </div>

      {/* Confirmation Dialog for Deleting a Local Git Branch */}
      {(() => {
        const targetPr = branchDeleteModal?.pr ?? null;
        const isForce = Boolean(branchDeleteModal?.forceStage);
        const isCheckedOut = Boolean(
          targetPr &&
            repoInfo?.currentBranch === targetPr.headRef &&
            !branchDeleteModal?.switchedToBranch
        );
        const dirtyFiles = repoInfo?.workingTree?.totalFiles ?? 0;
        const baseRef = branchSafety?.defaultBranch || targetPr?.baseRef || 'main';
        const branchName = targetPr?.headRef || '';
        const hasDataLossRisk = Boolean(branchSafety?.riskOfDataLoss);
        const modalTone = isForce || hasDataLossRisk ? 'rose' : 'amber';

        const remoteBanner = targetPr ? (
          checkingBranchSafety ? (
            <div className="flex items-center gap-2.5 rounded-xl bg-[var(--bg-surface)]/80 px-3 py-2.5 text-xs text-[var(--text-secondary)]">
              <Loader2 className="h-4 w-4 shrink-0 animate-spin text-violet-500" />
              <span>Đang kiểm tra nhánh trên remote &amp; đối chiếu số commit chưa push...</span>
            </div>
          ) : branchSafety ? (
            <div
              className={`flex flex-col gap-1.5 rounded-xl px-3 py-2.5 text-xs ${
                branchSafety.riskOfDataLoss
                  ? 'bg-rose-500/12 text-rose-800 dark:text-rose-200'
                  : 'bg-emerald-500/12 text-emerald-800 dark:text-emerald-200'
              }`}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 font-semibold">
                  {branchSafety.riskOfDataLoss ? (
                    <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-rose-600 dark:text-rose-400" />
                  ) : (
                    <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
                  )}
                  <span>
                    {branchSafety.remoteState === 'synced-remote'
                      ? 'Đã có trên remote (đồng bộ 100%)'
                      : branchSafety.remoteState === 'ahead-of-remote'
                        ? `Có trên remote · còn ${branchSafety.unpushedCommits} commit chưa push`
                        : branchSafety.remoteState === 'local-only-merged'
                          ? `Không còn trên remote · đã merge vào ${branchSafety.defaultBranch}`
                          : `CHƯA có trên remote · còn ${branchSafety.unpushedCommits || branchSafety.commitsAheadOfDefault} commit chỉ ở local`}
                  </span>
                </div>
                <span className="rounded-md bg-black/10 px-1.5 py-0.5 font-mono text-[10px] font-medium dark:bg-white/10">
                  {branchSafety.remoteCheckSource === 'live-remote'
                    ? 'Live remote'
                    : branchSafety.remoteCheckSource === 'local-tracking-ref'
                      ? 'Local tracking'
                      : 'Chưa gắn remote'}
                </span>
              </div>
              <p className="text-[11.5px] leading-relaxed opacity-90">{branchSafety.summary}</p>
            </div>
          ) : branchSafetyFailed ? (
            <div className="flex items-start gap-2 rounded-xl bg-amber-500/14 px-3 py-2.5 text-xs text-amber-800 dark:text-amber-200">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
              <span className="leading-relaxed">
                Không thể kiểm tra trạng thái nhánh trên remote lúc này — hãy đảm bảo source code cần giữ đã được <code className="font-mono">git push</code> trước khi xóa.
              </span>
            </div>
          ) : null
        ) : null;

        return (
          <ActionConfirmModal
            open={Boolean(targetPr)}
            tone={modalTone}
            icon={
              isForce || hasDataLossRisk ? (
                <AlertTriangle className="h-5 w-5" />
              ) : (
                <Trash2 className="h-5 w-5" />
              )
            }
            title={
              isForce
                ? `Xóa bắt buộc nhánh "${branchName}"?`
                : `Xóa nhánh local "${branchName}"?`
            }
            subtitle={
              targetPr
                ? `${repoInfo?.repoName ?? 'Local repo'} · ${branchName} → ${baseRef} (${targetPr.changedFiles} file)`
                : undefined
            }
            summary={
              isForce
                ? `Git từ chối xóa an toàn (git branch -d) vì nhánh "${branchName}" còn commit chưa được merge vào ${baseRef} (hoặc PR đã squash-merge trên GitHub).`
                : isCheckedOut
                  ? `Bạn đang checkout nhánh "${branchName}". PrismReview sẽ tự chuyển sang nhánh "${baseRef}" (chỉ khi Working Tree sạch) rồi xóa nhánh "${branchName}" trên máy local.`
                  : `Nhánh Git local "${branchName}" sẽ được xóa khỏi máy của bạn bằng lệnh an toàn git branch -d và biến mất khỏi danh sách này.`
            }
            banner={remoteBanner}
            bullets={
              isForce
                ? [
                    {
                      label: 'Lệnh thực thi',
                      detail: `Chạy git branch -D "${branchName}" — xóa ngay cả khi còn commit chưa merge tại local.`
                    },
                    {
                      label: 'Remote GitHub an toàn',
                      detail: 'Chỉ xóa nhánh trên máy local, không động tới nhánh hoặc PR trên GitHub.'
                    },
                    {
                      label: 'Lưu ý nguồn code',
                      detail: hasDataLossRisk
                        ? 'Nhánh còn code chưa có trên remote — nếu cần giữ lại hãy chạy git push trước khi xóa bắt buộc.'
                        : 'Source code đã được lưu trên remote hoặc đã merge nên có thể xóa local an toàn.'
                    }
                  ]
                : [
                    {
                      label: 'Chế độ an toàn (git branch -d)',
                      detail:
                        'Nếu nhánh còn commit chưa merge, Git sẽ dừng lại để hỏi bạn có muốn xóa bắt buộc (-D) không.'
                    },
                    ...(isCheckedOut
                      ? [
                          {
                            label: `Tự chuyển sang ${baseRef}`,
                            detail:
                              dirtyFiles > 0
                                ? `Working Tree đang có ${dirtyFiles} file chưa commit — cần commit hoặc stash trước khi chuyển nhánh.`
                                : `Working Tree đang sạch, an toàn để chuyển sang "${baseRef}" trước khi xóa.`
                          }
                        ]
                      : []),
                    {
                      label: 'Không ảnh hưởng GitHub',
                      detail: 'Chỉ xóa nhánh ở máy local, toàn bộ commit/nhánh đã push lên remote vẫn giữ nguyên.'
                    }
                  ]
            }
            note={
              branchDeleteModal?.errorNote ??
              (isCheckedOut && dirtyFiles > 0
                ? `Phát hiện ${dirtyFiles} file đang sửa dở trong Working Tree — hệ thống sẽ chặn chuyển nhánh để bảo vệ code của bạn.`
                : undefined)
            }
            confirmLabel={
              isForce
                ? 'Xóa bắt buộc (git branch -D)'
                : isCheckedOut
                  ? `Chuyển sang ${baseRef} & xóa`
                  : 'Xóa nhánh local'
            }
            busy={deletingBranch}
            confirmDisabled={checkingBranchSafety}
            onConfirm={() => void handleConfirmDeleteLocalBranch()}
            onCancel={() => {
              if (!deletingBranch) setBranchDeleteModal(null);
            }}
          />
        );
      })()}
    </div>
  );
};

interface CliStatusItem {
  key: 'gh' | 'claude' | 'codex';
  label: string;
  ready: boolean;
  active: boolean;
  title: string;
  onClick: () => void;
}

const CliStatusGroupPill: React.FC<{ items: CliStatusItem[] }> = ({ items }) => (
  <div
    role="group"
    aria-label="Trạng thái công cụ CLI"
    className="inline-flex h-7 items-center gap-0.5 rounded-full bg-[var(--bg-surface)] px-1 text-[11px] font-medium shadow-[var(--shadow-card)]"
  >
    {items.map((item, idx) => (
      <React.Fragment key={item.key}>
        {idx > 0 && (
          <span
            aria-hidden="true"
            className="select-none text-[10px] text-[var(--text-muted)]/40"
          >
            ·
          </span>
        )}
        <button
          type="button"
          onClick={item.onClick}
          title={item.title}
          aria-pressed={item.active}
          className={`inline-flex h-[22px] cursor-pointer items-center gap-1 rounded-full px-2 transition-colors ${
            item.active
              ? 'bg-[var(--bg-active)] text-violet-700 dark:text-violet-200'
              : item.ready
                ? 'text-[var(--text-primary)] hover:bg-[var(--bg-surface-2)]'
                : 'text-[var(--text-muted)] hover:bg-[var(--bg-surface-2)] hover:text-[var(--text-secondary)]'
          }`}
        >
          <span className="whitespace-nowrap">{item.label}</span>
          {item.ready ? (
            <span className="text-[10.5px] font-semibold text-emerald-600 dark:text-emerald-400">
              ✓
            </span>
          ) : (
            <span
              aria-hidden="true"
              className="inline-block h-1.5 w-1.5 rounded-full bg-[var(--text-muted)]/45"
            />
          )}
        </button>
      </React.Fragment>
    ))}
  </div>
);
