import React, { useEffect, useRef, useState } from 'react';
import {
  BookOpenCheck,
  Check,
  ChevronDown,
  Code2,
  Command,
  FlaskConical,
  GitPullRequest,
  HelpCircle,
  Loader2,
  Moon,
  Network,
  PanelLeft,
  PanelRight,
  RefreshCw,
  Send,
  Sun
} from 'lucide-react';
import type {
  DetectedEditor,
  EditorId,
  EnvironmentStatus,
  ReviewProvider,
  ReviewRun
} from '@prism/shared';
import { isTauri } from '../api/client';
import { PROVIDER_META } from '../utils/format';
import type { VerificationStudioTab } from './VerificationStudioModal';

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
  onOpenArchitectureGraph?: () => void;
  graphAlertCount?: number;
  onOpenVerificationStudio?: (tab?: VerificationStudioTab) => void;
  brokenSelectorCount?: number;
  liveWatchAvailable?: boolean;
  liveWatchActive?: boolean;
  liveWatchRefreshing?: boolean;
  liveWatchResolvedDelta?: number;
  onToggleLiveWatch?: () => void;
  editors?: DetectedEditor[];
  selectedEditor?: EditorId;
  onSelectEditor?: (editor: EditorId) => void;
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
    onOpenExportModal,
    onOpenArchitectureGraph,
    graphAlertCount = 0,
    onOpenVerificationStudio,
    brokenSelectorCount = 0,
    liveWatchAvailable = false,
    liveWatchActive = false,
    liveWatchRefreshing = false,
    liveWatchResolvedDelta = 0,
    onToggleLiveWatch,
    editors,
    selectedEditor,
    onSelectEditor
  }) => {
    const [providerOpen, setProviderOpen] = useState(false);
    const [editorOpen, setEditorOpen] = useState(false);
    const dropdownRef = useRef<HTMLDivElement | null>(null);
    const editorDropdownRef = useRef<HTMLDivElement | null>(null);
    const inTauri = isTauri();

    useEffect(() => {
      if (!providerOpen && !editorOpen) return;
      const onDocClick = (e: MouseEvent) => {
        const target = e.target as Node;
        if (providerOpen && dropdownRef.current && !dropdownRef.current.contains(target)) {
          setProviderOpen(false);
        }
        if (editorOpen && editorDropdownRef.current && !editorDropdownRef.current.contains(target)) {
          setEditorOpen(false);
        }
      };
      window.addEventListener('mousedown', onDocClick);
      return () => window.removeEventListener('mousedown', onDocClick);
    }, [providerOpen, editorOpen]);

    const installedEditors = editors ? editors.filter((e) => e.installed) : [];
    const showEditorSelector = installedEditors.length > 1 && Boolean(onSelectEditor);
    const currentEditorLabel =
      installedEditors.find((e) => e.id === selectedEditor)?.label ??
      installedEditors[0]?.label ??
      'Editor';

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
        className={`prism-glass relative z-30 flex h-11 shrink-0 items-center justify-between pr-3 select-none ${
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
              <div className="flex min-w-0 items-center gap-1.5 rounded-lg bg-[var(--bg-surface)] px-2.5 py-1 text-xs shadow-xs">
                <GitPullRequest className="h-3.5 w-3.5 shrink-0 text-violet-700 dark:text-violet-300" />
                {activeRun.pr.number ? (
                  <span className="shrink-0 font-mono text-[11px] font-semibold text-violet-700 tabular-nums dark:text-violet-300">
                    #{activeRun.pr.number}
                  </span>
                ) : null}
                <span
                  className="max-w-[165px] truncate font-medium text-[var(--text-primary)] xl:max-w-[210px]"
                  title={activeRun.pr.title}
                >
                  {activeRun.pr.title}
                </span>
              </div>

              {onOpenArchitectureGraph && (
                <button
                  type="button"
                  onClick={onOpenArchitectureGraph}
                  title="Sơ đồ Kiến trúc & Blast Radius (phím G)"
                  className="inline-flex h-6 shrink-0 items-center gap-1 rounded-lg bg-[var(--bg-surface)] px-2 text-[11px] font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-surface-2)] hover:text-[var(--text-primary)]"
                >
                  <Network className="h-3 w-3 text-violet-700 dark:text-violet-300" />
                  <span className="hidden md:inline">Sơ đồ</span>
                  {graphAlertCount > 0 && (
                    <span className="rounded-full bg-rose-500/16 px-1.5 py-0.2 font-mono text-[10px] font-semibold tabular-nums text-rose-700 dark:text-rose-300">
                      {graphAlertCount}
                    </span>
                  )}
                </button>
              )}

              {onOpenVerificationStudio && (
                <button
                  type="button"
                  onClick={() => onOpenVerificationStudio('e2e')}
                  title="Trung tâm Xác minh E2E, Tự chữa Selector, Visual Diff & MCP (phím T)"
                  className="inline-flex h-6 shrink-0 items-center gap-1 rounded-lg bg-cyan-500/12 px-2 text-[11px] font-medium text-cyan-800 transition-colors hover:bg-cyan-500/20 dark:bg-cyan-500/15 dark:text-cyan-200 dark:hover:bg-cyan-500/24"
                >
                  <FlaskConical className="h-3 w-3 shrink-0 text-cyan-700 dark:text-cyan-300" />
                  <span className="hidden whitespace-nowrap md:inline">
                    Kiểm thử<span className="hidden xl:inline"> AI</span>
                  </span>
                  {brokenSelectorCount > 0 && (
                    <span
                      className="h-1.5 w-1.5 shrink-0 rounded-full bg-rose-500 dark:bg-amber-400"
                      aria-label={`${brokenSelectorCount} selector bị gãy`}
                    />
                  )}
                </button>
              )}

              {liveWatchAvailable && onToggleLiveWatch && (
                <button
                  type="button"
                  onClick={onToggleLiveWatch}
                  title={
                    liveWatchActive
                      ? 'Live Watch đang bật — tự động quét lại Working Tree khi lưu file (bấm để tắt)'
                      : 'Bật Live Watch — tự động quét lại Working Tree theo thời gian thực khi lưu file'
                  }
                  className={`inline-flex h-6 shrink-0 items-center gap-1.5 rounded-full px-2.5 text-[11px] font-medium transition-colors ${
                    liveWatchActive
                      ? 'bg-emerald-500/15 text-emerald-700 hover:bg-emerald-500/22 dark:text-emerald-300'
                      : 'bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:bg-[var(--bg-surface-2)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  {liveWatchActive && liveWatchRefreshing ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : liveWatchActive ? (
                    <span className="relative flex h-2 w-2 shrink-0">
                      <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-75" />
                      <span className="relative inline-flex h-2 w-2 rounded-full bg-emerald-500" />
                    </span>
                  ) : (
                    <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--text-muted)]/60" />
                  )}
                  <span className="whitespace-nowrap">Live Watch</span>
                  {liveWatchActive && liveWatchResolvedDelta > 0 && (
                    <span className="rounded-full bg-emerald-500/22 px-1.5 py-0.2 font-mono text-[10px] font-bold tabular-nums text-emerald-800 dark:text-emerald-200">
                      -{liveWatchResolvedDelta} lỗi
                    </span>
                  )}
                </button>
              )}

              {canRescan && (
                <button
                  type="button"
                  disabled={rescanning}
                  onClick={onRescanRun}
                  title="Quét lại PR (Incremental Re-Review — giữ nguyên trạng thái đã bỏ qua & so sánh delta)"
                  className="inline-flex h-6 shrink-0 items-center gap-1 rounded-lg bg-[var(--bg-surface)] px-2 text-[11px] font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-surface-2)] hover:text-[var(--text-primary)] disabled:opacity-50"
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
                  className="inline-flex h-6 shrink-0 items-center gap-1.5 rounded-full bg-violet-500/14 px-2.5 text-[11px] font-medium text-violet-700 transition-colors hover:bg-violet-500/22 dark:text-violet-300"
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
              className="flex h-7 items-center gap-1.5 rounded-full bg-[var(--bg-surface)] px-2.5 text-xs font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-surface-2)]"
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
            className="flex h-7 items-center gap-1.5 rounded-lg bg-[var(--bg-surface)] px-2.5 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-surface-2)] hover:text-[var(--text-primary)]"
            title="Quản lý & biên dịch Rule từ tiếng Việt"
          >
            <BookOpenCheck className="h-3.5 w-3.5 text-violet-700 dark:text-violet-300" />
            <span className="hidden sm:inline">Rule Studio</span>
          </button>

          {/* Command Palette Trigger */}
          <button
            type="button"
            onClick={onOpenCommandPalette}
            className="flex h-7 items-center gap-1 rounded-lg bg-[var(--bg-surface)] px-2 text-[11px] font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-surface-2)] hover:text-[var(--text-primary)]"
            title="Mở bảng lệnh nhanh (⌘K) hoặc tìm trong Code Diff (⌘⇧F)"
          >
            <Command className="h-3 w-3" />
            <span className="font-mono">K</span>
          </button>

          {/* Keyboard Shortcuts & Glossary Help */}
          <button
            type="button"
            onClick={onOpenShortcutsHelp}
            className="flex h-7 w-7 items-center justify-center rounded-lg text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            title="Phím tắt & Giải thích thuật ngữ (Phím ?)"
          >
            <HelpCircle className="h-3.5 w-3.5" />
          </button>

          {/* Compact Preferred Editor Selector (when multiple editors installed) */}
          {showEditorSelector && onSelectEditor && (
            <div className="relative" ref={editorDropdownRef} data-no-drag>
              <button
                type="button"
                onClick={() => setEditorOpen((v) => !v)}
                className="flex h-7 items-center gap-1 rounded-lg bg-[var(--bg-surface)] px-2 text-[11px] font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-surface-2)] hover:text-[var(--text-primary)]"
                title={`Editor mặc định khi mở file (phím O): ${currentEditorLabel}`}
              >
                <Code2 className="h-3.5 w-3.5 text-cyan-700 dark:text-cyan-300" />
                <span className="hidden xl:inline whitespace-nowrap">{currentEditorLabel}</span>
                <ChevronDown className="h-2.5 w-2.5 text-[var(--text-muted)]" />
              </button>

              {editorOpen && (
                <div className="prism-modal animate-fade-slide-up absolute right-0 top-9 z-50 w-52 rounded-xl p-1.5">
                  <div className="px-2.5 py-1.5 text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                    Mở code bằng Editor (O)
                  </div>
                  {installedEditors.map((ed) => {
                    const isSelected = ed.id === selectedEditor;
                    return (
                      <button
                        key={ed.id}
                        type="button"
                        onClick={() => {
                          onSelectEditor(ed.id);
                          setEditorOpen(false);
                        }}
                        className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors ${
                          isSelected
                            ? 'bg-[var(--bg-active)] font-medium text-[var(--text-primary)]'
                            : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                        }`}
                      >
                        <span className="truncate">{ed.label}</span>
                        {isSelected && (
                          <Check className="h-3.5 w-3.5 shrink-0 text-violet-700 dark:text-violet-300" />
                        )}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {/* Theme Toggle */}
          <button
            type="button"
            onClick={onToggleTheme}
            className="flex h-7 w-7 items-center justify-center rounded-lg text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            title={theme === 'dark' ? 'Chuyển sang Apple Porcelain Light' : 'Chuyển sang Obsidian Dark'}
          >
            {theme === 'dark' ? <Sun className="h-3.5 w-3.5" /> : <Moon className="h-3.5 w-3.5" />}
          </button>

          {/* Left Sidebar & Right Inspector Toggles */}
          {activeRun && (
            <>
              <button
                type="button"
                onClick={onToggleSidebar}
                className={`flex h-7 w-7 items-center justify-center rounded-lg transition-colors ${
                  showSidebar
                    ? 'bg-violet-500/15 text-violet-700 dark:text-violet-300'
                    : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                }`}
                title={showSidebar ? 'Ẩn danh sách Unit bên trái (phím [)' : 'Mở danh sách Unit bên trái (phím [)'}
              >
                <PanelLeft className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={onToggleInspector}
                className={`flex h-7 w-7 items-center justify-center rounded-lg transition-colors ${
                  showInspector
                    ? 'bg-violet-500/15 text-violet-700 dark:text-violet-300'
                    : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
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
