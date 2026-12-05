import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  BookOpenCheck,
  CheckCheck,
  Columns2,
  FileCode2,
  Filter,
  Home,
  Moon,
  PanelLeft,
  PanelRight,
  Search,
  Send,
  Sparkles,
  Sun
} from 'lucide-react';
import type { ReviewRun } from '@prism/shared';
import { RISK_META, type ReviewFilterTab } from '../utils/format';

interface CommandItem {
  id: string;
  group: string;
  label: string;
  hint?: string;
  icon: React.ReactNode;
  run: () => void;
}

interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
  run: ReviewRun | null;
  theme: 'dark' | 'light';
  onSelectUnit: (unitId: string) => void;
  onSelectTab: (tab: ReviewFilterTab) => void;
  onAcceptAllAstHigh: () => void;
  onOpenRuleStudio: () => void;
  onOpenExport: (tab: 'github' | 'prompt') => void;
  onToggleTheme: () => void;
  onToggleSidebar: () => void;
  onToggleInspector: () => void;
  onToggleDiffViewMode: () => void;
  onToggleFocusMode: () => void;
  onGoHome: () => void;
}

export const CommandPalette: React.FC<CommandPaletteProps> = ({
  open,
  onClose,
  run,
  theme,
  onSelectUnit,
  onSelectTab,
  onAcceptAllAstHigh,
  onOpenRuleStudio,
  onOpenExport,
  onToggleTheme,
  onToggleSidebar,
  onToggleInspector,
  onToggleDiffViewMode,
  onToggleFocusMode,
  onGoHome
}) => {
  const [query, setQuery] = useState('');
  const [selectedIdx, setSelectedIdx] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (open) {
      setQuery('');
      setSelectedIdx(0);
      window.setTimeout(() => inputRef.current?.focus(), 20);
    }
  }, [open]);

  const items = useMemo<CommandItem[]>(() => {
    const actions: CommandItem[] = [
      {
        id: 'act-rule-studio',
        group: 'Hành động nhanh',
        label: 'Mở Rule Studio — Biên dịch Rule Tiếng Việt',
        hint: '.review-rules/',
        icon: <BookOpenCheck className="h-3.5 w-3.5 text-violet-700 dark:text-violet-300" />,
        run: onOpenRuleStudio
      },
      {
        id: 'act-theme',
        group: 'Hành động nhanh',
        label:
          theme === 'dark'
            ? 'Chuyển sang giao diện Apple Daylight Light'
            : 'Chuyển sang giao diện macOS Obsidian Dark',
        hint: 'Theme',
        icon:
          theme === 'dark' ? (
            <Sun className="h-3.5 w-3.5 text-amber-700 dark:text-amber-300" />
          ) : (
            <Moon className="h-3.5 w-3.5 text-violet-700 dark:text-violet-300" />
          ),
        run: onToggleTheme
      },
      {
        id: 'act-home',
        group: 'Hành động nhanh',
        label: 'Về Launchpad (Đổi Repository / PR)',
        icon: <Home className="h-3.5 w-3.5 text-[var(--text-secondary)]" />,
        run: onGoHome
      }
    ];

    if (run) {
      actions.unshift(
        {
          id: 'act-accept-ast',
          group: 'Hành động nhanh',
          label: 'Chấp nhận toàn bộ lỗi cứng AST 100% Critical/High',
          hint: 'Bulk',
          icon: <CheckCheck className="h-3.5 w-3.5 text-emerald-700 dark:text-emerald-300" />,
          run: onAcceptAllAstHigh
        },
        {
          id: 'act-export-prompt',
          group: 'Hành động nhanh',
          label: 'Xuất Fix Prompt cho Member',
          hint: 'Markdown',
          icon: <Sparkles className="h-3.5 w-3.5 text-cyan-700 dark:text-cyan-300" />,
          run: () => onOpenExport('prompt')
        },
        {
          id: 'act-export-gh',
          group: 'Hành động nhanh',
          label: 'Đẩy Review đã chốt lên GitHub PR',
          hint: 'Draft Review',
          icon: <Send className="h-3.5 w-3.5 text-violet-700 dark:text-violet-300" />,
          run: () => onOpenExport('github')
        },
        {
          id: 'act-split-diff',
          group: 'Hành động nhanh',
          label: 'Chuyển đổi chế độ Unified / Split Diff',
          hint: 'View',
          icon: <Columns2 className="h-3.5 w-3.5 text-[var(--text-secondary)]" />,
          run: onToggleDiffViewMode
        },
        {
          id: 'act-focus-mode',
          group: 'Hành động nhanh',
          label: 'Bật / Tắt Chế độ tập trung (Chỉ hiện lỗi)',
          hint: 'Focus',
          icon: <Filter className="h-3.5 w-3.5 text-violet-700 dark:text-violet-300" />,
          run: onToggleFocusMode
        },
        {
          id: 'act-sidebar',
          group: 'Hành động nhanh',
          label: 'Đóng / Mở danh sách Unit bên trái',
          hint: 'Phím [',
          icon: <PanelLeft className="h-3.5 w-3.5 text-[var(--text-secondary)]" />,
          run: onToggleSidebar
        },
        {
          id: 'act-inspector',
          group: 'Hành động nhanh',
          label: 'Đóng / Mở thanh Inspector bên phải',
          hint: 'Phím ]',
          icon: <PanelRight className="h-3.5 w-3.5 text-[var(--text-secondary)]" />,
          run: onToggleInspector
        }
      );

      // Filter tabs
      const filterTabs: Array<[ReviewFilterTab, string, string]> = [
        ['all', 'Lọc: Tất cả vấn đề', '1'],
        ['duplicate', 'Lọc: Trùng lặp & Đẻ thừa', '2'],
        ['structure-drift', 'Lọc: Cấu trúc & Lệch chuẩn', '3'],
        ['ast', 'Lọc: Lỗi cứng AST 100%', '4'],
        ['ai-security', 'Lọc: Logic & Bảo mật AI', '5']
      ];
      for (const [tabId, label, key] of filterTabs) {
        actions.push({
          id: `tab-${tabId}`,
          group: 'Bộ lọc Review',
          label,
          hint: `Phím ${key}`,
          icon: <Filter className="h-3.5 w-3.5 text-violet-700 dark:text-violet-300" />,
          run: () => onSelectTab(tabId)
        });
      }

      // Angular units
      for (const u of run.units) {
        if (u.riskTier === 'noise') continue;
        actions.push({
          id: `unit-${u.id}`,
          group: 'Nhảy tới Angular Unit',
          label: u.name,
          hint: `${u.featureCluster} · ${RISK_META[u.riskTier].label} · ${u.findingCounts.total} lỗi`,
          icon: <FileCode2 className="h-3.5 w-3.5 text-sky-700 dark:text-sky-300" />,
          run: () => onSelectUnit(u.id)
        });
      }
    }

    const q = query.trim().toLowerCase();
    if (!q) return actions.slice(0, 26);

    return actions
      .filter(
        (item) =>
          item.label.toLowerCase().includes(q) ||
          (item.hint?.toLowerCase().includes(q) ?? false) ||
          item.group.toLowerCase().includes(q)
      )
      .slice(0, 30);
  }, [
    run,
    query,
    theme,
    onSelectUnit,
    onSelectTab,
    onAcceptAllAstHigh,
    onOpenRuleStudio,
    onOpenExport,
    onToggleTheme,
    onToggleSidebar,
    onToggleInspector,
    onToggleDiffViewMode,
    onToggleFocusMode,
    onGoHome
  ]);

  useEffect(() => {
    setSelectedIdx(0);
  }, [query]);

  if (!open) return null;

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setSelectedIdx((i) => Math.min(items.length - 1, i + 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setSelectedIdx((i) => Math.max(0, i - 1));
    } else if (e.key === 'Enter' && items[selectedIdx]) {
      e.preventDefault();
      items[selectedIdx].run();
      onClose();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/55 pt-[12vh] backdrop-blur-sm"
      onClick={onClose}
    >
      <div
        className="prism-modal animate-fade-slide-up w-full max-w-xl overflow-hidden rounded-2xl"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={handleKeyDown}
      >
        <div className="flex items-center gap-2.5 border-b border-[var(--border-hairline)] px-4 py-3">
          <Search className="h-4 w-4 shrink-0 text-violet-700 dark:text-violet-300" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Tìm Angular unit, hành động, bộ lọc..."
            className="flex-1 bg-transparent text-sm text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"
          />
          <kbd className="rounded border border-[var(--border-hairline)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
            ESC
          </kbd>
        </div>

        <div className="max-h-[380px] overflow-y-auto p-2">
          {items.length === 0 ? (
            <div className="py-10 text-center text-xs text-[var(--text-muted)]">
              Không tìm thấy lệnh hoặc unit nào khớp “{query}”.
            </div>
          ) : (
            items.map((item, idx) => {
              const showGroupHeader = idx === 0 || items[idx - 1].group !== item.group;
              const active = idx === selectedIdx;
              return (
                <React.Fragment key={item.id}>
                  {showGroupHeader && (
                    <div className="px-2.5 pb-1 pt-2 text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                      {item.group}
                    </div>
                  )}
                  <button
                    type="button"
                    onMouseEnter={() => setSelectedIdx(idx)}
                    onClick={() => {
                      item.run();
                      onClose();
                    }}
                    className={`flex w-full items-center justify-between gap-3 rounded-xl px-3 py-2 text-left text-xs transition-colors ${
                      active
                        ? 'bg-[var(--bg-active)] text-[var(--text-primary)]'
                        : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]'
                    }`}
                  >
                    <div className="flex min-w-0 items-center gap-2.5">
                      {item.icon}
                      <span className="truncate font-medium">{item.label}</span>
                    </div>
                    {item.hint && (
                      <span className="shrink-0 font-mono text-[10px] text-[var(--text-muted)]">
                        {item.hint}
                      </span>
                    )}
                  </button>
                </React.Fragment>
              );
            })
          )}
        </div>

        <div className="flex items-center justify-between border-t border-[var(--border-hairline)] bg-[var(--bg-canvas)]/55 px-4 py-2 text-[10px] text-[var(--text-muted)]">
          <span>↑↓ di chuyển · Enter để thực thi</span>
          <span className="font-mono">PrismReview ⌘K</span>
        </div>
      </div>
    </div>
  );
};
