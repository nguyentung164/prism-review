import React, { useEffect } from 'react';
import { Keyboard, X } from 'lucide-react';
import type { VerificationStudioTab } from './VerificationStudioModal';

export type GuideHubTab = 'shortcuts';
export type GuideHubDemoTarget = 'archify' | 'verification-e2e' | 'verification-heal' | 'export';

export interface ShortcutsHelpModalProps {
  open: boolean;
  onClose: () => void;
  hasActiveRun?: boolean;
  onStartDemo?: (openAfterDemo?: GuideHubDemoTarget) => void;
  onOpenCommandPalette?: () => void;
  onOpenArchitectureGraph?: () => void;
  onOpenVerificationStudio?: (tab?: VerificationStudioTab) => void;
  onOpenRuleStudio?: () => void;
  onOpenAiBudget?: () => void;
  onOpenExportModal?: () => void;
}

const SHORTCUT_GROUPS: Array<{
  title: string;
  items: Array<{ keys: string[]; desc: string }>;
}> = [
  {
    title: 'Điều hướng & Review',
    items: [
      { keys: ['⌘', 'K'], desc: 'Mở Command Palette (tìm nhanh lệnh, file, nhóm)' },
      { keys: ['⌘', '⇧', 'F'], desc: 'Tìm nội dung trong toàn bộ diff PR' },
      { keys: ['J', 'K'], desc: 'Chuyển nhóm logic tiếp theo / trước đó' },
      { keys: ['N', 'P'], desc: 'Nhảy sang lỗi chưa xử lý tiếp theo / trước đó' },
      { keys: ['V'], desc: 'Đánh dấu nhóm hiện tại đã xem' },
      { keys: ['U'], desc: 'Bật / tắt bộ lọc Chỉ hiện lỗi chưa xử lý' }
    ]
  },
  {
    title: 'Chế độ xem Diff',
    items: [
      { keys: ['D'], desc: 'Chuyển nhanh giữa Unified Diff và Split Diff' },
      { keys: ['F'], desc: 'Bật / tắt Focus Mode (gấp gọn hunk không có lỗi)' },
      { keys: ['C'], desc: 'Thu gọn / mở rộng thẻ lỗi inline' },
      { keys: ['Z'], desc: 'Bật / tắt Zen Mode (ẩn 2 thanh bên)' }
    ]
  },
  {
    title: 'Triage nhanh',
    items: [
      { keys: ['A'], desc: 'Chấp nhận lỗi đang chọn để xuất lên GitHub' },
      { keys: ['X'], desc: 'Bỏ qua (Dismiss) lỗi đang chọn' },
      { keys: ['?'], desc: 'Mở / đóng bảng phím tắt này' },
      { keys: ['ESC'], desc: 'Đóng hộp thoại hoặc popover đang mở' }
    ]
  }
];

export const ShortcutsHelpModal: React.FC<ShortcutsHelpModalProps> = React.memo(
  ({ open, onClose }) => {
    useEffect(() => {
      if (!open) return;
      const onKeyDown = (e: KeyboardEvent) => {
        if (e.isComposing) return;
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          onClose();
        }
      };
      window.addEventListener('keydown', onKeyDown, true);
      return () => window.removeEventListener('keydown', onKeyDown, true);
    }, [open, onClose]);

    if (!open) return null;

    return (
      <div
        className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
        onClick={onClose}
      >
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Phím tắt bàn phím"
          className="prism-modal animate-fade-slide-up flex max-h-[85vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="flex items-center justify-between gap-3 bg-[var(--bg-elevated)]/70 px-5 py-3.5">
            <div className="flex items-center gap-2.5">
              <div className="flex h-8 w-8 items-center justify-center rounded-xl bg-violet-500/15 text-violet-700 dark:text-violet-300">
                <Keyboard className="h-4 w-4" />
              </div>
              <div>
                <h2 className="text-sm font-semibold text-[var(--text-primary)]">
                  Phím tắt PrismReview
                </h2>
                <p className="text-[11px] text-[var(--text-muted)]">
                  Review &amp; triage toàn bộ PR nhanh bằng bàn phím
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label="Đóng"
              className="rounded-lg p-1.5 text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          <div className="grid grid-cols-1 gap-4 overflow-y-auto p-5 md:grid-cols-2">
            {SHORTCUT_GROUPS.map((group) => (
              <section
                key={group.title}
                className="rounded-xl bg-[var(--bg-surface)] p-3.5"
              >
                <h3 className="mb-2.5 text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                  {group.title}
                </h3>
                <div className="space-y-2">
                  {group.items.map((item) => (
                    <div
                      key={item.desc}
                      className="flex items-center justify-between gap-3 text-xs"
                    >
                      <span className="text-[var(--text-secondary)]">{item.desc}</span>
                      <span className="flex shrink-0 items-center gap-1">
                        {item.keys.map((k) => (
                          <kbd
                            key={k}
                            className="rounded-md bg-[var(--bg-surface-2)] px-1.5 py-0.5 font-mono text-[10.5px] font-semibold text-[var(--text-primary)]"
                          >
                            {k}
                          </kbd>
                        ))}
                      </span>
                    </div>
                  ))}
                </div>
              </section>
            ))}
          </div>
        </div>
      </div>
    );
  }
);

ShortcutsHelpModal.displayName = 'ShortcutsHelpModal';
