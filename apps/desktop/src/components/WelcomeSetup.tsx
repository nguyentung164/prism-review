import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Check,
  CheckCircle2,
  Copy,
  Cpu,
  Dna,
  FolderOpen,
  GitBranch,
  GitPullRequest,
  History,
  Loader2,
  Play,
  RefreshCw,
  RotateCcw,
  Search,
  Sparkles,
  Terminal,
  Trash2,
  X,
  Zap
} from 'lucide-react';
import type {
  EnvironmentStatus,
  PrSummary,
  ReviewProvider,
  ReviewRun
} from '@prism/shared';
import {
  ENGINE_URL,
  pickDirectoryNative,
  type RepoInfoResponse
} from '../api/client';
import {
  formatRelativeTime,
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
  onOpenRun: (runId: string) => void;
  onResumeRun: (run: ReviewRun) => void;
  onDeleteRun: (runId: string) => void;
  onNotify: (kind: 'success' | 'error' | 'info', title: string, description?: string) => void;
  starting: boolean;
}

const LAUNCHPAD_PROVIDERS: ReviewProvider[] = ['ast-only', 'claude-cli', 'codex-cli', 'both'];

const CLI_SETUP_COMMANDS: Record<
  'gh' | 'claude' | 'codex',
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
  }
};

function sumRecordValues(obj?: Record<string, number>): number {
  if (!obj) return 0;
  let total = 0;
  for (const val of Object.values(obj)) {
    if (typeof val === 'number' && Number.isFinite(val)) total += val;
  }
  return total;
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
  onOpenRun,
  onResumeRun,
  onDeleteRun,
  onNotify,
  starting
}) => {
  const [pathInput, setPathInput] = useState(repoPath);
  const [selectedPr, setSelectedPr] = useState<PrSummary | null>(null);
  const [sourceTab, setSourceTab] = useState<'prs' | 'branches'>('prs');
  const [baseBranch, setBaseBranch] = useState('main');
  const [headBranch, setHeadBranch] = useState('');
  const [prSearch, setPrSearch] = useState('');
  const [runSearch, setRunSearch] = useState('');
  const [runScope, setRunScope] = useState<'all' | 'repo'>('all');
  const [browseHint, setBrowseHint] = useState<string | null>(null);
  const [setupPopover, setSetupPopover] = useState<'gh' | 'claude' | 'codex' | null>(null);
  const [copiedCmd, setCopiedCmd] = useState(false);

  const pathInputRef = useRef<HTMLInputElement | null>(null);
  const setupPopoverRef = useRef<HTMLDivElement | null>(null);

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
    window.addEventListener('mousedown', onDocClick);
    return () => window.removeEventListener('mousedown', onDocClick);
  }, [setupPopover]);

  useEffect(() => {
    if (!repoInfo) return;
    setSelectedPr(repoInfo.prs[0] ?? null);
    setPrSearch('');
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
    }
    if (repoInfo.prs.length === 0 && repoInfo.branches.length > 0) {
      setSourceTab('branches');
    } else if (repoInfo.prs.length > 0) {
      setSourceTab('prs');
    }
  }, [repoInfo]);

  const handleBrowseFolder = async () => {
    setBrowseHint(null);
    const picked = await pickDirectoryNative();
    if (picked) {
      setPathInput(picked);
      onLoadRepo(picked);
      return;
    }
    // Outside Tauri (browser preview) or cancelled dialog
    pathInputRef.current?.focus();
    const hint = 'Trình duyệt web không hỗ trợ chọn thư mục hệ thống — hãy dán đường dẫn repo trực tiếp vào ô bên cạnh rồi bấm Nạp.';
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

  const isProviderReady = (p: ReviewProvider): boolean => {
    if (p === 'ast-only') return true;
    if (!envStatus) return false;
    if (p === 'claude-cli') return envStatus.claude.installed;
    if (p === 'codex-cli') return envStatus.codex.installed;
    return envStatus.claude.installed && envStatus.codex.installed;
  };

  const hardwareLabel = useMemo(() => {
    if (!envStatus) return null;
    const isArm = envStatus.arch === 'arm64' || envStatus.cpuModel?.includes('Apple');
    const cpu = isArm ? 'Apple Silicon' : envStatus.arch.toUpperCase();
    return envStatus.memoryGb ? `${cpu} · ${envStatus.memoryGb}GB` : cpu;
  }, [envStatus]);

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

  const filteredRuns = useMemo(() => {
    const q = runSearch.trim().toLowerCase();
    return recentRuns.filter((r) => {
      if (runScope === 'repo' && repoPath && r.repoPath !== repoPath) {
        return false;
      }
      if (!q) return true;
      return (
        r.pr.title.toLowerCase().includes(q) ||
        r.repoName.toLowerCase().includes(q) ||
        (r.pr.number ? `#${r.pr.number}`.includes(q) || String(r.pr.number).includes(q) : false)
      );
    });
  }, [recentRuns, runSearch, runScope, repoPath]);

  const handleCopyCliCmd = async (cmd: string) => {
    await navigator.clipboard.writeText(cmd);
    setCopiedCmd(true);
    onNotify('success', 'Đã copy lệnh cài đặt vào Clipboard');
    window.setTimeout(() => setCopiedCmd(false), 1800);
  };

  return (
    <div className="prism-aura relative flex-1 overflow-y-auto px-6 py-8">
      <div className="mx-auto flex max-w-5xl flex-col gap-6 pb-10">
        {/* Offline Engine Warning */}
        {engineOffline && (
          <div className="flex items-center justify-between gap-4 rounded-xl border border-amber-500/30 bg-amber-500/10 px-4 py-3">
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
              className="flex shrink-0 items-center gap-1.5 rounded-lg border border-amber-500/30 bg-amber-500/15 px-3 py-1.5 text-xs font-medium text-amber-700 transition-colors hover:bg-amber-500/25 dark:text-amber-200"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              Thử lại
            </button>
          </div>
        )}

        {/* Hero Header */}
        <section className="flex flex-col items-center pt-2 text-center">
          <div className="mb-4 flex items-center justify-center rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-surface)]/80 p-3 shadow-[0_0_40px_-10px_rgba(139,92,246,0.4)]">
            <PrismLogoMark size={34} />
          </div>
          <h1 className="text-3xl font-bold tracking-tight text-[var(--text-primary)] dark:bg-gradient-to-b dark:from-[var(--text-primary)] dark:to-[var(--text-secondary)] dark:bg-clip-text dark:text-transparent sm:text-4xl">
            Review PR 300+ file Angular trong vài phút
          </h1>
          <p className="mt-2.5 max-w-2xl text-sm leading-relaxed text-[var(--text-secondary)]">
            Tự động lọc nhiễu, gom cụm <span className="font-mono text-xs text-[var(--text-primary)]">.ts / .html / .scss</span>, bắt trùng lặp constant & lệch chuẩn bằng{' '}
            <span className="font-medium text-[var(--text-primary)]">Repo DNA + AST 100%</span> rồi dùng chính gói Claude / Codex của bạn để soi sâu logic nghiệp vụ.
          </p>

          {/* Clickable Environment Readiness Pills + Setup Popover */}
          <div className="relative mt-5 flex flex-wrap items-center justify-center gap-2" ref={setupPopoverRef}>
            <EnvPill
              icon={<Terminal className="h-3 w-3" />}
              label="gh CLI"
              ready={Boolean(envStatus?.gh.installed && envStatus?.gh.authenticated)}
              sub={envStatus?.gh.authenticated ? 'Đã đăng nhập' : envStatus?.gh.installed ? 'Chưa login' : 'Chưa cài'}
              onClick={() => setSetupPopover((v) => (v === 'gh' ? null : 'gh'))}
            />
            <EnvPill
              icon={<Sparkles className="h-3 w-3" />}
              label="Claude Sub"
              ready={Boolean(envStatus?.claude.installed)}
              sub={envStatus?.claude.installed ? 'Sẵn sàng' : 'Chưa cài'}
              onClick={() => setSetupPopover((v) => (v === 'claude' ? null : 'claude'))}
            />
            <EnvPill
              icon={<Zap className="h-3 w-3" />}
              label="Codex Sub"
              ready={Boolean(envStatus?.codex.installed)}
              sub={envStatus?.codex.installed ? 'Sẵn sàng' : 'Chưa cài'}
              onClick={() => setSetupPopover((v) => (v === 'codex' ? null : 'codex'))}
            />
            {hardwareLabel && (
              <EnvPill
                icon={<Cpu className="h-3 w-3" />}
                label={hardwareLabel}
                ready={true}
              />
            )}

            {setupPopover && (
              <div className="prism-modal animate-fade-slide-up absolute top-10 z-40 w-[380px] max-w-[92vw] rounded-xl p-3.5 text-left">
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
                <div className="mt-2 flex items-center justify-between gap-2 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-code)] px-2.5 py-2">
                  <code className="truncate font-mono text-[11px] text-emerald-700 dark:text-emerald-300">
                    {CLI_SETUP_COMMANDS[setupPopover].command}
                  </code>
                  <button
                    type="button"
                    onClick={() => void handleCopyCliCmd(CLI_SETUP_COMMANDS[setupPopover].command)}
                    className="inline-flex shrink-0 items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-2 py-1 text-[10.5px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                  >
                    {copiedCmd ? <Check className="h-3 w-3 text-emerald-500" /> : <Copy className="h-3 w-3" />}
                    Copy
                  </button>
                </div>
                <p className="mt-2 text-[11px] leading-relaxed text-[var(--text-muted)]">
                  {CLI_SETUP_COMMANDS[setupPopover].note}
                </p>
              </div>
            )}
          </div>

          {/* Inline Provider Segmented Selector */}
          <div className="mt-4 inline-flex flex-wrap items-center justify-center gap-1 rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-surface)]/90 p-1 shadow-sm">
            {LAUNCHPAD_PROVIDERS.map((p) => {
              const meta = PROVIDER_META[p];
              const ready = isProviderReady(p);
              const selected = provider === p;
              return (
                <button
                  key={p}
                  type="button"
                  disabled={!ready}
                  onClick={() => onChangeProvider(p)}
                  title={!ready ? 'Chưa cài CLI — bấm vào badge trạng thái phía trên để xem lệnh cài' : meta.description}
                  className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-all ${
                    !ready
                      ? 'cursor-not-allowed text-[var(--text-muted)]/60'
                      : selected
                        ? 'bg-[var(--bg-active)] text-[var(--text-primary)] shadow-sm ring-1 ring-violet-500/35'
                        : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  <span className={`h-2 w-2 rounded-full ${ready ? meta.dotClass : 'bg-slate-400/50'}`} />
                  <span>{meta.shortLabel}</span>
                  {!ready && (
                    <span className="rounded bg-[var(--bg-surface-2)] px-1 py-0 text-[9px] text-[var(--text-muted)]">
                      Chưa cài
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </section>

        {/* Big Prominent Demo CTA Card */}
        <section className="relative overflow-hidden rounded-2xl border border-violet-500/30 bg-gradient-to-br from-violet-500/[0.11] via-[var(--bg-surface)] to-cyan-500/[0.08] p-5 shadow-[0_16px_48px_-20px_rgba(124,58,237,0.35)]">
          <div className="pointer-events-none absolute -right-12 -top-12 h-44 w-44 rounded-full bg-violet-500/15 blur-3xl" />
          <div className="relative flex flex-col justify-between gap-5 lg:flex-row lg:items-center">
            <div className="max-w-xl">
              <div className="inline-flex items-center gap-1.5 rounded-full border border-violet-500/30 bg-violet-500/12 px-2.5 py-0.5 text-[11px] font-semibold text-violet-700 dark:text-violet-300">
                <Sparkles className="h-3 w-3" />
                Trải nghiệm ngay trong 3 giây · Không cần cấu hình
              </div>
              <h2 className="mt-2.5 text-lg font-semibold tracking-tight text-[var(--text-primary)]">
                Chạy thử ngay: Demo PR Angular 120+ file
              </h2>
              <p className="mt-1 text-xs leading-relaxed text-[var(--text-secondary)]">
                Mô phỏng 1 PR thực tế nhiều phiên AI code: chứa file constant đẻ thừa trùng repo chung, lệch chuẩn <code className="font-mono">inject()</code> vs <code className="font-mono">constructor</code>, RxJS memory leak, và 50+ file nhiễu tự động thu gọn.
              </p>
            </div>

            <div className="flex flex-col items-stretch gap-2 sm:items-end">
              <button
                type="button"
                disabled={starting || engineOffline}
                onClick={() => onStartDemo(provider)}
                className="prism-btn-glow inline-flex items-center justify-center gap-2 rounded-xl px-5 py-2.5 text-sm font-semibold"
              >
                {starting ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Play className="h-4 w-4 fill-current" />
                )}
                <span>Khởi chạy Demo PR 120+ file</span>
                <ArrowRight className="h-4 w-4" />
              </button>
            </div>
          </div>
        </section>

        {/* Bottom 2-column grid: Real Repo Picker & Recent Runs */}
        <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
          {/* Real Repo Picker (7 cols) */}
          <section className="prism-card flex flex-col rounded-2xl p-5 lg:col-span-7">
            <div className="flex items-center justify-between gap-2">
              <div>
                <h3 className="text-sm font-semibold text-[var(--text-primary)]">
                  Mở Git Repository thực tế
                </h3>
                <p className="mt-0.5 text-xs text-[var(--text-muted)]">
                  Chọn thư mục project trên máy để tự động nạp danh sách GitHub PR hoặc so sánh nhánh local.
                </p>
              </div>
              {repoInfo && (
                <button
                  type="button"
                  disabled={scanningDna}
                  onClick={() => onScanDna(repoPath)}
                  className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-surface-2)] px-2.5 py-1.5 text-[11px] font-medium text-[var(--text-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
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
            <form onSubmit={handleLoadSubmit} className="mt-3.5 flex gap-2">
              <button
                type="button"
                onClick={() => void handleBrowseFolder()}
                className="flex shrink-0 items-center gap-1.5 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface-2)] px-3 py-2 text-xs font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)]"
                title="Chọn thư mục bằng macOS Finder"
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
                className="min-w-0 flex-1 rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-3 py-2 font-mono text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-violet-500/60 focus:outline-none"
              />
              <button
                type="submit"
                disabled={loadingRepo || !pathInput.trim() || engineOffline}
                className="shrink-0 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface-2)] px-3.5 py-2 text-xs font-semibold text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-45"
              >
                {loadingRepo ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : 'Nạp'}
              </button>
            </form>

            {browseHint && (
              <div className="mt-2 rounded-lg border border-sky-500/25 bg-sky-500/10 px-3 py-1.5 text-[11px] text-sky-700 dark:text-sky-300">
                {browseHint}
              </div>
            )}

            {/* Recent repos chips */}
            {recentRepos.length > 0 && (
              <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                <span className="text-[11px] text-[var(--text-muted)]">Gần đây:</span>
                {recentRepos.slice(0, 4).map((rp) => {
                  const name = rp.split('/').filter(Boolean).pop() || rp;
                  const active = rp === repoPath;
                  return (
                    <button
                      key={rp}
                      type="button"
                      onClick={() => {
                        setPathInput(rp);
                        onLoadRepo(rp);
                      }}
                      className={`rounded-md border px-2 py-0.5 font-mono text-[11px] transition-colors ${
                        active
                          ? 'border-violet-500/40 bg-violet-500/12 text-violet-700 dark:text-violet-300'
                          : 'border-[var(--border-hairline)] bg-[var(--bg-canvas)]/60 text-[var(--text-secondary)] hover:border-[var(--border-strong)]'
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
              <div className="mt-3 rounded-lg border border-rose-500/25 bg-rose-500/10 px-3 py-2 text-xs text-rose-700 dark:text-rose-300">
                {repoError}
              </div>
            )}

            {/* Loaded Repo PRs & Branches */}
            {repoInfo ? (
              <div className="mt-4 flex flex-1 flex-col">
                <div className="flex items-center justify-between border-b border-[var(--border-hairline)] pb-2.5">
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => setSourceTab('prs')}
                      className={`flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-medium transition-colors ${
                        sourceTab === 'prs'
                          ? 'bg-[var(--bg-active)] text-[var(--text-primary)]'
                          : 'text-[var(--text-muted)] hover:text-[var(--text-secondary)]'
                      }`}
                    >
                      <GitPullRequest className="h-3.5 w-3.5" />
                      GitHub PRs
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
                          : 'text-[var(--text-muted)] hover:text-[var(--text-secondary)]'
                      }`}
                    >
                      <GitBranch className="h-3.5 w-3.5" />
                      So sánh nhánh Local
                    </button>
                  </div>

                  {repoInfo.hasDna && (
                    <span className="inline-flex items-center gap-1 rounded-full border border-emerald-500/25 bg-emerald-500/10 px-2 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-300">
                      <CheckCircle2 className="h-3 w-3" />
                      Repo DNA sẵn sàng
                    </span>
                  )}
                </div>

                {sourceTab === 'prs' ? (
                  repoInfo.prs.length > 0 ? (
                    <div className="mt-2.5 flex flex-col gap-2">
                      {/* PR Search Input */}
                      <div className="relative">
                        <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
                        <input
                          type="text"
                          value={prSearch}
                          onChange={(e) => setPrSearch(e.target.value)}
                          placeholder="Tìm theo #PR, tiêu đề, tác giả, nhánh..."
                          className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-canvas)] py-1.5 pl-8 pr-7 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-violet-500/60 focus:outline-none"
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

                      <div className="flex max-h-52 flex-col gap-1.5 overflow-y-auto pr-1">
                        {filteredPrs.length === 0 ? (
                          <div className="py-6 text-center text-xs text-[var(--text-muted)]">
                            Không có PR nào khớp “{prSearch}”.
                          </div>
                        ) : (
                          filteredPrs.map((pr) => {
                            const isSelected = selectedPr?.id === pr.id;
                            return (
                              <button
                                key={pr.id}
                                type="button"
                                onClick={() => setSelectedPr(pr)}
                                className={`flex items-start justify-between gap-3 rounded-xl border p-3 text-left transition-all ${
                                  isSelected
                                    ? 'border-violet-500/45 bg-[var(--bg-active)]'
                                    : 'border-[var(--border-hairline)] bg-[var(--bg-canvas)]/50 hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)]'
                                }`}
                              >
                                <div className="min-w-0 flex-1">
                                  <div className="flex items-center gap-2">
                                    {pr.number ? (
                                      <span className="font-mono text-xs font-semibold text-violet-700 tabular-nums dark:text-violet-300">
                                        #{pr.number}
                                      </span>
                                    ) : null}
                                    <span className="truncate text-xs font-semibold text-[var(--text-primary)]">
                                      {pr.title}
                                    </span>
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
                                <div className="flex shrink-0 flex-col items-end gap-1 font-mono text-[11px] tabular-nums">
                                  <span className="rounded bg-[var(--bg-surface-2)] px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)]">
                                    {pr.changedFiles} files
                                  </span>
                                  <div>
                                    <span className="text-emerald-700 dark:text-emerald-400">
                                      +{pr.additions}
                                    </span>{' '}
                                    <span className="text-rose-700 dark:text-rose-400">
                                      -{pr.deletions}
                                    </span>
                                  </div>
                                </div>
                              </button>
                            );
                          })
                        )}
                      </div>
                    </div>
                  ) : (
                    <div className="mt-4 rounded-xl border border-dashed border-[var(--border-hairline)] p-5 text-center text-xs text-[var(--text-muted)]">
                      Không tìm thấy GitHub PR đang mở. Bạn có thể chuyển sang tab{' '}
                      <button
                        type="button"
                        onClick={() => setSourceTab('branches')}
                        className="font-medium text-violet-700 underline-offset-2 hover:underline dark:text-violet-300"
                      >
                        So sánh nhánh Local
                      </button>{' '}
                      để review trực tiếp từ Git!
                    </div>
                  )
                ) : (
                  <div className="mt-3 grid grid-cols-2 gap-3">
                    <div>
                      <label className="block text-[11px] font-medium text-[var(--text-muted)]">
                        Nhánh gốc (Base)
                      </label>
                      <select
                        value={baseBranch}
                        onChange={(e) => setBaseBranch(e.target.value)}
                        className="mt-1 w-full rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-3 py-2 font-mono text-xs text-[var(--text-primary)] focus:border-violet-500/60 focus:outline-none"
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
                        className="mt-1 w-full rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-3 py-2 font-mono text-xs text-[var(--text-primary)] focus:border-violet-500/60 focus:outline-none"
                      >
                        {repoInfo.branches.map((b) => (
                          <option key={b} value={b}>
                            {b}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>
                )}

                {/* Start Review Action Bar */}
                <div className="mt-4 flex items-center justify-between gap-3 border-t border-[var(--border-hairline)] pt-3.5">
                  <div className="text-[11px] text-[var(--text-muted)]">
                    Động cơ:{' '}
                    <span className="font-medium text-[var(--text-primary)]">
                      {PROVIDER_META[provider].label}
                    </span>
                  </div>
                  <button
                    type="button"
                    disabled={
                      starting ||
                      (sourceTab === 'prs' ? !selectedPr : !baseBranch || !headBranch)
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
                      } else {
                        onStartPrReview({
                          repoPath,
                          baseRef: baseBranch,
                          headRef: headBranch,
                          provider
                        });
                      }
                    }}
                    className="prism-btn-glow inline-flex items-center gap-1.5 rounded-xl px-4 py-2 text-xs font-semibold"
                  >
                    {starting ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Play className="h-3.5 w-3.5 fill-current" />
                    )}
                    Bắt đầu Review
                  </button>
                </div>
              </div>
            ) : (
              <div className="mt-4 flex flex-1 flex-col items-center justify-center rounded-xl border border-dashed border-[var(--border-hairline)] bg-[var(--bg-canvas)]/35 px-4 py-8 text-center">
                <FolderOpen className="h-7 w-7 text-[var(--text-muted)]/60" />
                <p className="mt-2 text-xs font-medium text-[var(--text-secondary)]">
                  Chưa chọn thư mục repository
                </p>
                <p className="mt-1 max-w-xs text-[11px] text-[var(--text-muted)]">
                  Dán đường dẫn dự án Angular/TypeScript hoặc bấm “Chọn thư mục” để tự động phát hiện PR đang mở.
                </p>
              </div>
            )}
          </section>

          {/* Recent Runs History (5 cols) */}
          <section className="prism-card flex flex-col rounded-2xl p-5 lg:col-span-5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <History className="h-4 w-4 text-violet-700 dark:text-violet-300" />
                <h3 className="text-sm font-semibold text-[var(--text-primary)]">
                  Phiên Review gần đây
                </h3>
              </div>
              {repoPath ? (
                <div className="inline-flex rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-canvas)] p-0.5 text-[10.5px]">
                  <button
                    type="button"
                    onClick={() => setRunScope('all')}
                    className={`rounded-md px-2 py-0.5 font-medium transition-colors ${
                      runScope === 'all'
                        ? 'bg-[var(--bg-surface-2)] text-[var(--text-primary)]'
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
                        ? 'bg-[var(--bg-surface-2)] text-[var(--text-primary)]'
                        : 'text-[var(--text-muted)] hover:text-[var(--text-secondary)]'
                    }`}
                  >
                    Repo này
                  </button>
                </div>
              ) : (
                <span className="font-mono text-[11px] text-[var(--text-muted)] tabular-nums">
                  {recentRuns.length} phiên
                </span>
              )}
            </div>

            {recentRuns.length > 0 && (
              <div className="relative mt-2.5">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
                <input
                  type="text"
                  value={runSearch}
                  onChange={(e) => setRunSearch(e.target.value)}
                  placeholder="Tìm lịch sử theo repo, #PR, tiêu đề..."
                  className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-canvas)] py-1.5 pl-8 pr-7 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-violet-500/60 focus:outline-none"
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
              <div className="mt-4 flex flex-1 flex-col items-center justify-center rounded-xl border border-dashed border-[var(--border-hairline)] bg-[var(--bg-canvas)]/35 p-6 text-center">
                <Sparkles className="h-6 w-6 text-[var(--text-muted)]/60" />
                <p className="mt-2 text-xs font-medium text-[var(--text-secondary)]">
                  Chưa có lịch sử review
                </p>
                <p className="mt-1 text-[11px] text-[var(--text-muted)]">
                  Bấm nút chạy Demo ở trên để xem toàn bộ Cockpit hoạt động ngay lập tức.
                </p>
              </div>
            ) : filteredRuns.length === 0 ? (
              <div className="mt-4 flex flex-1 flex-col items-center justify-center rounded-xl border border-dashed border-[var(--border-hairline)] bg-[var(--bg-canvas)]/35 p-6 text-center">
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
              <div className="mt-3 flex max-h-[340px] flex-col gap-2 overflow-y-auto pr-1">
                {filteredRuns.map((run) => {
                  const score = run.summary?.healthScore ?? 0;
                  const scoreMeta = healthScoreColor(score);
                  const isPaused = run.status === 'paused-rate-limit';
                  const totalFindings =
                    run.findings.length ||
                    sumRecordValues(run.summary?.countsBySeverity) ||
                    sumRecordValues(run.summary?.countsByCategory) ||
                    sumRecordValues(run.summary?.countsByDecision);
                  const circumference = 2 * Math.PI * 14;
                  const dashOffset = circumference * (1 - Math.max(0, Math.min(100, score)) / 100);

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
                      className="group flex cursor-pointer items-center gap-3 rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-canvas)]/50 p-3 transition-all hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)]"
                    >
                      {/* Mini SVG Health Ring */}
                      <div className="relative flex h-9 w-9 shrink-0 items-center justify-center">
                        <svg className="h-9 w-9 -rotate-90" viewBox="0 0 36 36">
                          <circle
                            cx="18"
                            cy="18"
                            r="14"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="3"
                            className="text-[var(--border-hairline)]"
                          />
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
                        </svg>
                        <span className="absolute font-mono text-[10px] font-bold tabular-nums text-[var(--text-primary)]">
                          {score}
                        </span>
                      </div>

                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate text-xs font-semibold text-[var(--text-primary)]">
                            {run.pr.number ? `#${run.pr.number} ` : ''}
                            {run.pr.title}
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
                            onClick={(e) => {
                              e.stopPropagation();
                              onResumeRun(run);
                            }}
                            className="inline-flex items-center gap-1 rounded-lg border border-amber-500/35 bg-amber-500/15 px-2 py-1 text-[10px] font-semibold text-amber-700 transition-colors hover:bg-amber-500/25 dark:text-amber-300"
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
          </section>
        </div>
      </div>
    </div>
  );
};

const EnvPill: React.FC<{
  icon: React.ReactNode;
  label: string;
  ready: boolean;
  sub?: string;
  onClick?: () => void;
}> = ({ icon, label, ready, sub, onClick }) => {
  const cls = `inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-medium transition-colors ${
    ready
      ? 'border-emerald-500/25 bg-emerald-500/[0.08] text-[var(--text-primary)]'
      : 'border-[var(--border-hairline)] bg-[var(--bg-surface)]/80 text-[var(--text-muted)]'
  } ${onClick ? 'cursor-pointer hover:border-violet-500/40 hover:bg-[var(--bg-surface-2)]' : ''}`;

  const content = (
    <>
      <span className={ready ? 'text-emerald-700 dark:text-emerald-400' : 'text-[var(--text-muted)]'}>
        {icon}
      </span>
      <span>{label}</span>
      {sub ? (
        <span
          className={`text-[10px] ${
            ready ? 'text-emerald-700 dark:text-emerald-400' : 'text-[var(--text-muted)]'
          }`}
        >
          {ready ? '✓' : '·'} {sub}
        </span>
      ) : (
        <span className="text-[10px] text-emerald-700 dark:text-emerald-400">✓</span>
      )}
    </>
  );

  if (onClick) {
    return (
      <button
        type="button"
        onClick={onClick}
        title="Bấm để xem hướng dẫn cài đặt CLI"
        className={cls}
      >
        {content}
      </button>
    );
  }
  return <div className={cls}>{content}</div>;
};
