import React, { useMemo } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Download,
  ExternalLink,
  Loader2,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  X
} from 'lucide-react';
import { PrismLogoMark } from './TitleBar';
import { MotionModal } from './motion/PrismMotion';
import {
  formatBytes,
  formatReleaseDateVi,
  parseInlineMarkdown,
  parseReleaseNotes,
  type AppUpdateInfo,
  type AppUpdatePhase,
  type AppUpdateProgress
} from '../utils/updater';

export interface AppUpdateModalProps {
  isOpen: boolean;
  phase: AppUpdatePhase;
  update: AppUpdateInfo | null;
  progress: AppUpdateProgress | null;
  errorMessage?: string | null;
  onClose: () => void;
  onStartDownload: () => void;
  onInstallAndRelaunch: () => void;
  onSkipVersion: () => void;
  onOpenReleasePage: () => void;
}

function detectPlatformLabel(): string {
  if (typeof navigator === 'undefined') return 'Desktop';
  const ua = `${navigator.platform ?? ''} ${navigator.userAgent ?? ''}`.toLowerCase();
  if (ua.includes('mac')) return 'macOS';
  if (ua.includes('win')) return 'Windows';
  if (ua.includes('linux')) return 'Linux';
  return 'Desktop';
}

export const AppUpdateModal: React.FC<AppUpdateModalProps> = ({
  isOpen,
  phase,
  update,
  progress,
  errorMessage,
  onClose,
  onStartDownload,
  onInstallAndRelaunch,
  onSkipVersion,
  onOpenReleasePage
}) => {
  const noteBlocks = useMemo(() => {
    const parsed = parseReleaseNotes(update?.notes);
    if (
      parsed.length > 1 &&
      parsed[0]?.type === 'heading' &&
      /^(?:có\s+gì\s+mới|what'?s\s+(?:new|changed)|release\s+notes|changelog)/iu.test(
        parsed[0].text
      )
    ) {
      return parsed.slice(1);
    }
    return parsed;
  }, [update?.notes]);
  const publishedLabel = useMemo(
    () => formatReleaseDateVi(update?.publishedAt),
    [update?.publishedAt]
  );
  const platformLabel = useMemo(() => detectPlatformLabel(), []);

  if (!update) return null;

  const isDownloading = phase === 'downloading';
  const isReadyToRestart = phase === 'ready-to-restart';
  const isInstalling = phase === 'installing';
  const isError = phase === 'error';
  const showProgressCard = isDownloading || isReadyToRestart || isInstalling;

  const cleanCurrent = update.currentVersion.replace(/^v/i, '');
  const cleanTarget = update.version.replace(/^v/i, '');

  const modalHeading = isInstalling
    ? 'Đang cài đặt bản cập nhật…'
    : isReadyToRestart
      ? 'Sẵn sàng khởi động lại'
      : isDownloading
        ? 'Đang tải bản cập nhật…'
        : isError
          ? 'Tải bản cập nhật thất bại'
          : 'Bản cập nhật mới sẵn sàng';

  const progressLabel = isInstalling
    ? 'Đang cài đặt & chuẩn bị khởi động lại…'
    : isReadyToRestart
      ? 'Đã tải & xác thực chữ ký hoàn tất'
      : 'Đang tải gói cập nhật…';

  const progressMeta = (() => {
    if (!progress) return isReadyToRestart || isInstalling ? '100%' : 'Đang kết nối…';
    const pct = progress.percent;
    if (progress.totalBytes && progress.totalBytes > 0) {
      const pctStr = pct !== null ? `${pct}% · ` : '';
      return `${pctStr}${formatBytes(progress.downloadedBytes)} / ${formatBytes(progress.totalBytes)}`;
    }
    if (progress.downloadedBytes > 0) {
      return pct !== null
        ? `${pct}% · ${formatBytes(progress.downloadedBytes)}`
        : formatBytes(progress.downloadedBytes);
    }
    return pct !== null ? `${pct}%` : 'Đang kết nối…';
  })();

  const sizeSubtitle =
    progress?.totalBytes && progress.totalBytes > 0
      ? ` · ${formatBytes(progress.totalBytes)}`
      : '';

  const indeterminate =
    isDownloading && (progress === null || progress.percent === null || progress.totalBytes === null);
  const fillPercent = isReadyToRestart || isInstalling ? 100 : (progress?.percent ?? 0);

  return (
    <MotionModal
      open={isOpen}
      onClose={onClose}
      disableDismiss={isInstalling}
      zIndexClass="z-[85]"
      ariaLabelledBy="app-update-modal-title"
      overlayClassName="bg-black/55 p-4 backdrop-blur-sm"
      panelClassName="prism-modal flex max-h-[86vh] w-full max-w-[540px] flex-col overflow-hidden rounded-2xl shadow-2xl"
    >
        {/* Header */}
        <div className="flex items-start justify-between gap-3 bg-[var(--bg-elevated)]/70 px-5 py-4">
          <div className="flex min-w-0 items-center gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-violet-500/24 via-indigo-500/18 to-cyan-400/22">
              <PrismLogoMark size={22} />
            </div>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h2
                  id="app-update-modal-title"
                  className="text-sm font-semibold text-[var(--text-primary)]"
                >
                  {modalHeading}
                </h2>
                <span className="rounded-full bg-violet-500/16 px-2 py-0.5 font-mono text-[10.5px] font-semibold text-violet-700 dark:text-violet-300">
                  v{cleanCurrent} → v{cleanTarget}
                </span>
                {update.canAutoInstall ? (
                  <span
                    className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                      isReadyToRestart || isInstalling
                        ? 'bg-emerald-500/14 text-emerald-700 dark:text-emerald-300'
                        : 'bg-sky-500/14 text-sky-700 dark:text-sky-300'
                    }`}
                  >
                    <ShieldCheck className="h-3 w-3" />
                    {isReadyToRestart || isInstalling ? 'Đã xác thực chữ ký' : 'Sẽ xác thực chữ ký khi tải'}
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1 rounded-full bg-sky-500/14 px-2 py-0.5 text-[10px] font-semibold text-sky-700 dark:text-sky-300">
                    GitHub Releases
                  </span>
                )}
              </div>
              <p className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                {publishedLabel ? `Phát hành ${publishedLabel}` : 'Phiên bản chính thức'} ·{' '}
                {platformLabel}
                {sizeSubtitle}
              </p>
            </div>
          </div>

          <button
            type="button"
            disabled={isInstalling}
            onClick={onClose}
            aria-label="Đóng"
            className="rounded-lg p-1.5 text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:pointer-events-none disabled:opacity-40"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Body */}
        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-5 py-4">
          {/* Release Notes Tonal Card */}
          <div className="flex min-h-0 flex-col rounded-xl bg-[var(--bg-surface)] p-3.5">
            <div className="mb-2.5 flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 text-[10.5px] font-bold uppercase tracking-wider text-[var(--text-muted)]">
                <Sparkles className="h-3 w-3 text-violet-600 dark:text-violet-400" />
                Có gì mới trong v{cleanTarget}
              </span>
              <button
                type="button"
                onClick={onOpenReleasePage}
                className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <span>GitHub Releases</span>
                <ExternalLink className="h-3 w-3" />
              </button>
            </div>

            {noteBlocks.length > 0 ? (
              <div className="max-h-56 space-y-2 overflow-y-auto pr-1 text-[12px] leading-relaxed text-[var(--text-secondary)]">
                {noteBlocks.map((block, idx) => {
                  if (block.type === 'heading') {
                    return (
                      <div
                        key={idx}
                        className="pt-1 text-[11.5px] font-semibold text-[var(--text-primary)] first:pt-0"
                      >
                        {block.text}
                      </div>
                    );
                  }
                  const spans = parseInlineMarkdown(block.text);
                  const rendered = spans.map((span, sIdx) => {
                    if (span.kind === 'bold') {
                      return (
                        <strong key={sIdx} className="font-semibold text-[var(--text-primary)]">
                          {span.value}
                        </strong>
                      );
                    }
                    if (span.kind === 'code') {
                      return (
                        <code
                          key={sIdx}
                          className="rounded bg-[var(--bg-surface-2)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--text-primary)]"
                        >
                          {span.value}
                        </code>
                      );
                    }
                    return <React.Fragment key={sIdx}>{span.value}</React.Fragment>;
                  });

                  if (block.type === 'bullet') {
                    return (
                      <div key={idx} className="flex items-start gap-2">
                        <span
                          aria-hidden="true"
                          className="mt-[7px] h-1.5 w-1.5 shrink-0 rounded-full bg-violet-500"
                        />
                        <span className="min-w-0 flex-1">{rendered}</span>
                      </div>
                    );
                  }
                  return (
                    <p key={idx} className="text-[var(--text-secondary)]">
                      {rendered}
                    </p>
                  );
                })}
              </div>
            ) : (
              <p className="text-[12px] leading-relaxed text-[var(--text-secondary)]">
                Bản cập nhật <strong className="text-[var(--text-primary)]">v{cleanTarget}</strong>{' '}
                mang đến cải tiến hiệu năng, độ ổn định và bản vá mới nhất cho PrismReview Desktop.
              </p>
            )}
          </div>

          {/* Live Download & Install Progress Card */}
          {showProgressCard && (
            <div className="flex flex-col gap-2 rounded-xl bg-[var(--bg-surface)] p-3.5">
              <div className="flex items-center justify-between gap-2 text-[11.5px]">
                <span className="flex items-center gap-1.5 font-semibold text-[var(--text-primary)]">
                  {isReadyToRestart ? (
                    <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
                  ) : (
                    <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-violet-600 dark:text-violet-400" />
                  )}
                  <span>{progressLabel}</span>
                </span>
                <span className="shrink-0 font-mono text-[11px] text-[var(--text-secondary)] tabular-nums">
                  {progressMeta}
                </span>
              </div>

              <div
                role="progressbar"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={indeterminate ? undefined : fillPercent}
                className="h-2 w-full overflow-hidden rounded-full bg-[var(--bg-surface-2)]"
              >
                {indeterminate ? (
                  <div className="animate-prism-indeterminate h-full w-2/5 rounded-full bg-gradient-to-r from-violet-500 via-indigo-500 to-cyan-400" />
                ) : (
                  <div
                    className={`h-full rounded-full transition-[width] duration-200 ease-out ${
                      isReadyToRestart || isInstalling
                        ? 'bg-gradient-to-r from-emerald-500 to-teal-400'
                        : 'bg-gradient-to-r from-violet-500 via-indigo-500 to-cyan-400'
                    }`}
                    style={{ width: `${Math.max(4, Math.min(100, fillPercent))}%` }}
                  />
                )}
              </div>

              {isReadyToRestart && (
                <p className="text-[11px] leading-relaxed text-[var(--text-muted)]">
                  Các phiên review đã lưu được giữ nguyên hoàn toàn sau khi khởi động lại.
                </p>
              )}
            </div>
          )}

          {/* Error Notice Card */}
          {isError && errorMessage && (
            <div className="flex items-start gap-2.5 rounded-xl bg-rose-500/10 px-3.5 py-3 text-[11.5px] leading-relaxed text-rose-700 dark:text-rose-300">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
              <div className="min-w-0 flex-1 break-words">{errorMessage}</div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex flex-wrap items-center justify-between gap-2 bg-[var(--bg-elevated)]/65 px-5 py-3">
          <div>
            {!isInstalling && !isReadyToRestart && (
              <button
                type="button"
                disabled={isDownloading}
                onClick={onSkipVersion}
                className="rounded-lg px-2.5 py-1.5 text-[11.5px] font-medium text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:pointer-events-none disabled:opacity-40"
              >
                Bỏ qua bản này
              </button>
            )}
          </div>

          <div className="flex items-center gap-2">
            {isInstalling ? (
              <button
                type="button"
                disabled
                className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-emerald-600/80 px-3.5 text-xs font-semibold text-white opacity-85"
              >
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                <span>Đang cài đặt &amp; khởi động lại…</span>
              </button>
            ) : isReadyToRestart ? (
              <>
                <button
                  type="button"
                  onClick={onClose}
                  className="h-8 rounded-lg bg-[var(--bg-surface-2)] px-3 text-xs font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)]"
                >
                  Khởi động lại sau
                </button>
                <button
                  type="button"
                  onClick={onInstallAndRelaunch}
                  className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-gradient-to-r from-emerald-600 to-teal-500 px-3.5 text-xs font-semibold text-white shadow-[0_8px_20px_-6px_rgba(16,185,129,0.55)] transition-all hover:brightness-105 active:scale-[0.99]"
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  <span>Khởi động lại &amp; Cài ngay</span>
                </button>
              </>
            ) : isDownloading ? (
              <>
                <button
                  type="button"
                  onClick={onClose}
                  className="h-8 rounded-lg bg-[var(--bg-surface-2)] px-3 text-xs font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)]"
                >
                  Ẩn xuống nền
                </button>
                <button
                  type="button"
                  disabled
                  className="prism-btn-glow inline-flex h-8 items-center gap-1.5 rounded-lg px-3.5 text-xs font-semibold tabular-nums"
                >
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  <span>
                    {progress?.percent !== null && progress?.percent !== undefined
                      ? `Đang tải ${progress.percent}%…`
                      : 'Đang tải…'}
                  </span>
                </button>
              </>
            ) : isError ? (
              <>
                <button
                  type="button"
                  onClick={onOpenReleasePage}
                  className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-[var(--bg-surface-2)] px-3 text-xs font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)]"
                >
                  <ExternalLink className="h-3.5 w-3.5" />
                  <span>Mở Releases</span>
                </button>
                {update.canAutoInstall && (
                  <button
                    type="button"
                    onClick={onStartDownload}
                    className="prism-btn-glow inline-flex h-8 items-center gap-1.5 rounded-lg px-3.5 text-xs font-semibold"
                  >
                    <Download className="h-3.5 w-3.5" />
                    <span>Thử tải lại</span>
                  </button>
                )}
              </>
            ) : update.canAutoInstall ? (
              <>
                <button
                  type="button"
                  onClick={onClose}
                  className="h-8 rounded-lg bg-[var(--bg-surface-2)] px-3 text-xs font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)]"
                >
                  Nhắc lại sau
                </button>
                <button
                  type="button"
                  onClick={onStartDownload}
                  className="prism-btn-glow inline-flex h-8 items-center gap-1.5 rounded-lg px-3.5 text-xs font-semibold"
                >
                  <Download className="h-3.5 w-3.5" />
                  <span>Tải &amp; Cập nhật ngay</span>
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  onClick={onClose}
                  className="h-8 rounded-lg bg-[var(--bg-surface-2)] px-3 text-xs font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)]"
                >
                  Để sau
                </button>
                <button
                  type="button"
                  onClick={onOpenReleasePage}
                  className="prism-btn-glow inline-flex h-8 items-center gap-1.5 rounded-lg px-3.5 text-xs font-semibold"
                >
                  <ExternalLink className="h-3.5 w-3.5" />
                  <span>Mở GitHub Releases</span>
                </button>
              </>
            )}
          </div>
        </div>
    </MotionModal>
  );
};
