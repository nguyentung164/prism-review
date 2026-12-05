import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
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
  Sparkles,
  Terminal,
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
  starting: boolean;
}

export const WelcomeSetup: React.FC<WelcomeSetupProps> = ({
  envStatus,
  engineOffline,
  onRetryHealth,
  provider,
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
  starting
}) => {
  const [pathInput, setPathInput] = useState(repoPath);
  const [selectedPr, setSelectedPr] = useState<PrSummary | null>(null);
  const [sourceTab, setSourceTab] = useState<'prs' | 'branches'>('prs');
  const [baseBranch, setBaseBranch] = useState('main');
  const [headBranch, setHeadBranch] = useState('');

  React.useEffect(() => {
    setPathInput(repoPath);
  }, [repoPath]);

  React.useEffect(() => {
    if (!repoInfo) return;
    setSelectedPr(repoInfo.prs[0] ?? null);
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
    const picked = await pickDirectoryNative();
    if (picked) {
      setPathInput(picked);
      onLoadRepo(picked);
    }
  };

  const handleLoadSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = pathInput.trim();
    if (trimmed) onLoadRepo(trimmed);
  };

  const hardwareLabel = useMemo(() => {
    if (!envStatus) return null;
    const isArm = envStatus.arch === 'arm64' || envStatus.cpuModel?.includes('Apple');
    const cpu = isArm ? 'Apple Silicon' : envStatus.arch.toUpperCase();
    return envStatus.memoryGb ? `${cpu} · ${envStatus.memoryGb}GB` : cpu;
  }, [envStatus]);

  const activeProviderMeta = PROVIDER_META[provider];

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
          <h1 className="bg-gradient-to-b from-[var(--text-primary)] to-[var(--text-secondary)] bg-clip-text text-3xl font-bold tracking-tight text-transparent sm:text-4xl">
            Review PR 300+ file Angular trong vài phút
          </h1>
          <p className="mt-2.5 max-w-2xl text-sm leading-relaxed text-[var(--text-secondary)]">
            Tự động lọc nhiễu, gom cụm <span className="font-mono text-xs text-[var(--text-primary)]">.ts / .html / .scss</span>, bắt trùng lặp constant & lệch chuẩn bằng{' '}
            <span className="font-medium text-[var(--text-primary)]">Repo DNA + AST 100%</span> rồi dùng chính gói Claude / Codex của bạn để soi sâu logic nghiệp vụ.
          </p>

          {/* Environment Readiness Pills */}
          <div className="mt-5 flex flex-wrap items-center justify-center gap-2">
            <EnvPill
              icon={<Terminal className="h-3 w-3" />}
              label="gh CLI"
              ready={Boolean(envStatus?.gh.installed)}
              sub={envStatus?.gh.authenticated ? 'Đã đăng nhập' : envStatus?.gh.installed ? 'Chưa login' : 'Chưa cài'}
            />
            <EnvPill
              icon={<Sparkles className="h-3 w-3" />}
              label="Claude Sub"
              ready={Boolean(envStatus?.claude.installed)}
              sub={envStatus?.claude.installed ? 'Sẵn sàng' : 'Chưa cài'}
            />
            <EnvPill
              icon={<Zap className="h-3 w-3" />}
              label="Codex Sub"
              ready={Boolean(envStatus?.codex.installed)}
              sub={envStatus?.codex.installed ? 'Sẵn sàng' : 'Chưa cài'}
            />
            {hardwareLabel && (
              <EnvPill
                icon={<Cpu className="h-3 w-3" />}
                label={hardwareLabel}
                ready={true}
              />
            )}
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

            <div className="flex flex-col items-stretch gap-2.5 sm:items-end">
              {/* Crisp synced status pill pointing to topbar engine selector */}
              <div
                className="inline-flex items-center gap-1.5 rounded-full border border-[var(--border-hairline)] bg-[var(--bg-surface)]/85 px-2.5 py-1 text-[11px] text-[var(--text-secondary)]"
                title="Đổi động cơ phân tích bằng nút chọn ở góc trên bên phải"
              >
                <span className={`h-2 w-2 rounded-full ${activeProviderMeta.dotClass}`} />
                <span>Động cơ:</span>
                <span className="font-semibold text-[var(--text-primary)]">
                  {activeProviderMeta.shortLabel}
                </span>
                <span className="text-[10px] text-[var(--text-muted)]">· Đổi ở thanh trên</span>
              </div>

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
                onClick={handleBrowseFolder}
                className="flex shrink-0 items-center gap-1.5 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface-2)] px-3 py-2 text-xs font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)]"
                title="Chọn thư mục bằng macOS Finder"
              >
                <FolderOpen className="h-3.5 w-3.5 text-violet-700 dark:text-violet-300" />
                Chọn thư mục
              </button>
              <input
                type="text"
                value={pathInput}
                onChange={(e) => setPathInput(e.target.value)}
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
                    <div className="mt-2.5 flex max-h-56 flex-col gap-1.5 overflow-y-auto pr-1">
                      {repoInfo.prs.map((pr) => {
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
                      })}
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
                      {activeProviderMeta.label}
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
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <History className="h-4 w-4 text-violet-700 dark:text-violet-300" />
                <h3 className="text-sm font-semibold text-[var(--text-primary)]">
                  Phiên Review gần đây
                </h3>
              </div>
              <span className="font-mono text-[11px] text-[var(--text-muted)] tabular-nums">
                {recentRuns.length} phiên
              </span>
            </div>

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
            ) : (
              <div className="mt-3.5 flex max-h-[340px] flex-col gap-2 overflow-y-auto pr-1">
                {recentRuns.map((run) => {
                  const score = run.summary?.healthScore ?? 0;
                  const scoreMeta = healthScoreColor(score);
                  const isPaused = run.status === 'paused-rate-limit';
                  const totalFindings =
                    run.findings.length > 0
                      ? run.findings.length
                      : Object.values(run.summary?.countsBySeverity ?? {}).reduce(
                          (acc, n) => acc + n,
                          0
                        );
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

                      <div className="flex shrink-0 flex-col items-end gap-1">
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
}> = ({ icon, label, ready, sub }) => (
  <div
    className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-medium ${
      ready
        ? 'border-emerald-500/25 bg-emerald-500/[0.08] text-[var(--text-primary)]'
        : 'border-[var(--border-hairline)] bg-[var(--bg-surface)]/80 text-[var(--text-muted)]'
    }`}
  >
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
  </div>
);
