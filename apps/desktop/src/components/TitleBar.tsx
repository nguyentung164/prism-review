import React, { useEffect, useRef, useState } from 'react';
import {
  BookOpenCheck,
  ChevronDown,
  Command,
  GitPullRequest,
  HelpCircle,
  Loader2,
  Moon,
  PanelLeft,
  PanelRight,
  RefreshCw,
  Send,
  Sun
} from 'lucide-react';
import type { EnvironmentStatus, ReviewProvider, ReviewRun } from '@prism/shared';
import { isTauri } from '../api/client';
import { PROVIDER_META } from '../utils/format';

interface TitleBarProps {
  theme: 'dark' | 'light';
  onToggleTheme: () => void;
  provider: ReviewProvider;
  onChangeProvider: (provider: ReviewProvider) => void;
  envStatus: EnvironmentStatus | null;
  activeRun: ReviewRun | null;
  acceptedCount: number;
  backgroundScanning?: boolean;
  backgroundProgressPercent?: number;
  onShowScanProgress?: () => void;
  rescanning?: boolean;
  onRescanRun?: () => void;
  showSidebar: boolean;
  onToggleSidebar: () => void;
  showInspector: boolean;
  onToggleInspector: () => void;
  onGoHome: () => void;
  onOpenRuleStudio: () => void;
  onOpenCommandPalette: () => void;
  onOpenShortcutsHelp: () => void;
  onOpenExportModal: () => void;
}

const PROVIDERS: ReviewProvider[] = ['ast-only', 'claude-cli', 'codex-cli', 'both'];

export const PrismLogoMark: React.FC<{ size?: number; className?: string }> = ({
  size = 22,
  className = ''
}) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 32 32"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    className={className}
    aria-hidden="true"
  >
    <defs>
      <linearGradient id="prismGradA" x1="4" y1="4" x2="28" y2="28" gradientUnits="userSpaceOnUse">
        <stop offset="0%" stopColor="#A78BFA" />
        <stop offset="52%" stopColor="#6366F1" />
        <stop offset="100%" stopColor="#22D3EE" />
      </linearGradient>
      <linearGradient id="prismGradB" x1="16" y1="3" x2="27" y2="27" gradientUnits="userSpaceOnUse">
        <stop offset="0%" stopColor="#F472B6" stopOpacity="0.85" />
        <stop offset="100%" stopColor="#22D3EE" stopOpacity="0.95" />
      </linearGradient>
    </defs>
    <path
      d="M16 3.5L28 24.5C28.4 25.2 27.9 26 27.1 26H4.9C4.1 26 3.6 25.2 4 24.5L16 3.5Z"
      fill="url(#prismGradA)"
      fillOpacity="0.18"
      stroke="url(#prismGradA)"
      strokeWidth="1.8"
      strokeLinejoin="round"
    />
    <path
      d="M16 3.5L21.5 26H27.1C27.9 26 28.4 25.2 28 24.5L16 3.5Z"
      fill="url(#prismGradB)"
      fillOpacity="0.28"
    />
    <path
      d="M16 3.5V26M16 14.5L26.5 23.5M16 14.5L5.5 23.5"
      stroke="url(#prismGradA)"
      strokeWidth="1.25"
      strokeOpacity="0.7"
    />
  </svg>
);

export const TitleBar: React.FC<TitleBarProps> = React.memo(
  ({
    theme,
    onToggleTheme,
    provider,
    onChangeProvider,
    envStatus,
    activeRun,
    acceptedCount,
    backgroundScanning = false,
    backgroundProgressPercent,
    onShowScanProgress,
    rescanning = false,
    onRescanRun,
    showSidebar,
    onToggleSidebar,
    showInspector,
    onToggleInspector,
    onGoHome,
    onOpenRuleStudio,
    onOpenCommandPalette,
    onOpenShortcutsHelp,
    onOpenExportModal
  }) => {
    const [providerOpen, setProviderOpen] = useState(false);
    const dropdownRef = useRef<HTMLDivElement | null>(null);
    const inTauri = isTauri();

    useEffect(() => {
      if (!providerOpen) return;
      const onDocClick = (e: MouseEvent) => {
        if (dropdownRef.current && !dropdownRef.current.contains(e.target as Node)) {
          setProviderOpen(false);
        }
      };
      window.addEventListener('mousedown', onDocClick);
      return () => window.removeEventListener('mousedown', onDocClick);
    }, [providerOpen]);

    const currentProviderMeta = PROVIDER_META[provider];

    const isProviderReady = (p: ReviewProvider): boolean => {
      if (p === 'ast-only') return true;
      if (!envStatus) return false;
      if (p === 'claude-cli') return envStatus.claude.installed;
      if (p === 'codex-cli') return envStatus.codex.installed;
      return envStatus.claude.installed && envStatus.codex.installed;
    };

    const canRescan =
      Boolean(activeRun) &&
      Boolean(onRescanRun) &&
      !backgroundScanning &&
      (activeRun?.status === 'completed' || activeRun?.status === 'paused-rate-limit');

    return (
      <header
        data-tauri-drag-region
        className={`prism-glass relative z-30 flex h-11 shrink-0 items-center justify-between border-b border-[var(--border-hairline)] pr-3 select-none ${
          inTauri ? 'pl-[82px]' : 'pl-3.5'
        }`}
      >
        {/* Left: Brand & Clean Repo/PR Breadcrumb */}
        <div className="flex min-w-0 items-center gap-2">
          <button
            type="button"
            onClick={onGoHome}
            title="Về trang chủ Launchpad"
            className="group flex shrink-0 items-center gap-2 rounded-lg px-2 py-1 transition-colors hover:bg-[var(--bg-hover)]"
          >
            <PrismLogoMark size={19} className="transition-transform duration-200 group-hover:scale-105" />
            <span className="text-[13px] font-semibold tracking-tight text-[var(--text-primary)]">
              PrismReview
            </span>
          </button>

          {activeRun && (
            <>
              <span className="shrink-0 text-[var(--text-muted)]/60">/</span>
              <span
                className="max-w-[130px] truncate text-xs font-medium text-[var(--text-secondary)]"
                title={activeRun.repoPath || activeRun.repoName}
              >
                {activeRun.repoName}
              </span>
              <span className="shrink-0 text-[var(--text-muted)]/60">/</span>
              <div className="flex min-w-0 items-center gap-1.5 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-surface)]/80 px-2 py-0.5 text-xs">
                <GitPullRequest className="h-3.5 w-3.5 shrink-0 text-violet-700 dark:text-violet-300" />
                {activeRun.pr.number ? (
                  <span className="shrink-0 font-mono text-[11px] font-semibold text-violet-700 tabular-nums dark:text-violet-300">
                    #{activeRun.pr.number}
                  </span>
                ) : null}
                <span
                  className="max-w-[210px] truncate font-medium text-[var(--text-primary)]"
                  title={activeRun.pr.title}
                >
                  {activeRun.pr.title}
                </span>
              </div>

              {canRescan && (
                <button
                  type="button"
                  disabled={rescanning}
                  onClick={onRescanRun}
                  title="Quét lại PR (Incremental Re-Review — giữ nguyên trạng thái đã bỏ qua & so sánh delta)"
                  className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-2 text-[11px] font-medium text-[var(--text-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] disabled:opacity-50"
                >
                  <RefreshCw className={`h-3 w-3 ${rescanning ? 'animate-spin' : ''}`} />
                  <span className="hidden lg:inline">Quét lại</span>
                </button>
              )}

              {backgroundScanning && (
                <button
                  type="button"
                  onClick={onShowScanProgress}
                  title="AI đang tiếp tục chạy nền và tự động đổ thêm kết quả vào Cockpit"
                  className="inline-flex h-6 shrink-0 items-center gap-1.5 rounded-full border border-violet-500/35 bg-violet-500/12 px-2.5 text-[11px] font-medium text-violet-700 transition-colors hover:bg-violet-500/20 dark:text-violet-300"
                >
                  <Loader2 className="h-3 w-3 animate-spin" />
                  <span className="whitespace-nowrap font-mono tabular-nums">
                    AI đang quét...{' '}
                    {typeof backgroundProgressPercent === 'number'
                      ? `${Math.round(backgroundProgressPercent)}%`
                      : ''}
                  </span>
                </button>
              )}
            </>
          )}
        </div>

        {/* Right: Provider Pill + Quick Actions + Help + Pane Toggles + Export CTA */}
        <div className="flex shrink-0 items-center gap-1.5">
          {/* Provider Selector Pill */}
          <div className="relative" ref={dropdownRef} data-no-drag>
            <button
              type="button"
              onClick={() => setProviderOpen((v) => !v)}
              className="flex h-7 items-center gap-1.5 rounded-full border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-2.5 text-xs font-medium text-[var(--text-primary)] transition-colors hover:border-[var(--border-strong)] hover:bg-[var(--bg-surface-2)]"
              title="Chọn động cơ phân tích mặc định"
            >
              <span
                className={`h-2 w-2 rounded-full ${
                  isProviderReady(provider) ? currentProviderMeta.dotClass : 'bg-amber-500'
                }`}
              />
              <span className="whitespace-nowrap">{currentProviderMeta.shortLabel}</span>
              <ChevronDown className="h-3 w-3 text-[var(--text-muted)]" />
            </button>

            {providerOpen && (
              <div className="prism-modal animate-fade-slide-up absolute right-0 top-9 z-50 w-72 rounded-xl p-1.5">
                <div className="px-2.5 py-1.5 text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                  Động cơ phân tích mặc định
                </div>
                {PROVIDERS.map((p) => {
                  const meta = PROVIDER_META[p];
                  const ready = isProviderReady(p);
                  const selected = p === provider;
                  return (
                    <button
                      key={p}
                      type="button"
                      disabled={!ready}
                      title={!ready ? 'Chưa cài CLI trên máy — bấm vào badge trạng thái ở trang chủ để xem lệnh cài' : meta.description}
                      onClick={() => {
                        if (!ready) return;
                        onChangeProvider(p);
                        setProviderOpen(false);
                      }}
                      className={`flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors ${
                        !ready
                          ? 'cursor-not-allowed opacity-50'
                          : selected
                            ? 'bg-[var(--bg-active)] text-[var(--text-primary)]'
                            : 'hover:bg-[var(--bg-hover)]'
                      }`}
                    >
                      <span
                        className={`mt-1.5 h-2 w-2 shrink-0 rounded-full ${
                          ready ? meta.dotClass : 'bg-slate-400/60'
                        }`}
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-xs font-medium text-[var(--text-primary)]">
                            {meta.label}
                          </span>
                          {!ready && (
                            <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300">
                              Chưa cài CLI
                            </span>
                          )}
                        </div>
                        <p className="mt-0.5 text-[11px] leading-snug text-[var(--text-muted)]">
                          {meta.description}
                        </p>
                      </div>
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {/* Rule Studio */}
          <button
            type="button"
            onClick={onOpenRuleStudio}
            className="flex h-7 items-center gap-1.5 rounded-lg border border-transparent px-2 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:border-[var(--border-hairline)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            title="Quản lý & biên dịch Rule từ tiếng Việt"
          >
            <BookOpenCheck className="h-3.5 w-3.5 text-violet-700 dark:text-violet-300" />
            <span className="hidden sm:inline">Rule Studio</span>
          </button>

          {/* Command Palette Trigger */}
          <button
            type="button"
            onClick={onOpenCommandPalette}
            className="flex h-7 items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-2 text-[11px] font-medium text-[var(--text-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
            title="Mở bảng lệnh nhanh (⌘K) hoặc tìm trong Code Diff (⌘⇧F)"
          >
            <Command className="h-3 w-3" />
            <span className="font-mono">K</span>
          </button>

          {/* Keyboard Shortcuts & Glossary Help */}
          <button
            type="button"
            onClick={onOpenShortcutsHelp}
            className="flex h-7 w-7 items-center justify-center rounded-lg border border-transparent text-[var(--text-secondary)] transition-colors hover:border-[var(--border-hairline)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            title="Phím tắt & Giải thích thuật ngữ (Phím ?)"
          >
            <HelpCircle className="h-3.5 w-3.5" />
          </button>

          {/* Theme Toggle */}
          <button
            type="button"
            onClick={onToggleTheme}
            className="flex h-7 w-7 items-center justify-center rounded-lg border border-transparent text-[var(--text-secondary)] transition-colors hover:border-[var(--border-hairline)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            title={theme === 'dark' ? 'Chuyển sang Apple Daylight Light' : 'Chuyển sang macOS Obsidian Dark'}
          >
            {theme === 'dark' ? <Sun className="h-3.5 w-3.5" /> : <Moon className="h-3.5 w-3.5" />}
          </button>

          {/* Left Sidebar & Right Inspector Toggles */}
          {activeRun && (
            <>
              <button
                type="button"
                onClick={onToggleSidebar}
                className={`flex h-7 w-7 items-center justify-center rounded-lg border transition-colors ${
                  showSidebar
                    ? 'border-violet-500/35 bg-violet-500/12 text-violet-700 dark:text-violet-300'
                    : 'border-transparent text-[var(--text-secondary)] hover:border-[var(--border-hairline)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                }`}
                title={showSidebar ? 'Ẩn danh sách Unit bên trái (phím [)' : 'Mở danh sách Unit bên trái (phím [)'}
              >
                <PanelLeft className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={onToggleInspector}
                className={`flex h-7 w-7 items-center justify-center rounded-lg border transition-colors ${
                  showInspector
                    ? 'border-violet-500/35 bg-violet-500/12 text-violet-700 dark:text-violet-300'
                    : 'border-transparent text-[var(--text-secondary)] hover:border-[var(--border-hairline)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                }`}
                title={showInspector ? 'Thu gọn thanh Inspector bên phải (phím ])' : 'Mở thanh Inspector bên phải (phím ])'}
              >
                <PanelRight className="h-3.5 w-3.5" />
              </button>
            </>
          )}

          {/* Primary Export Review CTA (Single glowing CTA per Apple HIG) */}
          {activeRun && (
            <button
              type="button"
              onClick={onOpenExportModal}
              className="prism-btn-glow ml-1 flex h-7 items-center gap-1.5 rounded-lg px-3 text-xs font-semibold"
            >
              <Send className="h-3 w-3" />
              <span>Xuất Review</span>
              {acceptedCount > 0 && (
                <span className="rounded-full bg-white/22 px-1.5 py-0.2 font-mono text-[10px] font-bold tabular-nums">
                  {acceptedCount}
                </span>
              )}
            </button>
          )}
        </div>
      </header>
    );
  }
);

TitleBar.displayName = 'TitleBar';
