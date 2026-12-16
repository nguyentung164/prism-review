import React from 'react';
import {
  AlertTriangle,
  ArrowRight,
  BookOpenCheck,
  Check,
  CheckCheck,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Coins,
  Columns2,
  Command,
  Cpu,
  ExternalLink,
  EyeOff,
  FileCode2,
  Filter,
  FlaskConical,
  FolderOpen,
  GitBranch,
  HelpCircle,
  Layers,
  Map as MapIcon,
  Maximize2,
  MoreHorizontal,
  Network,
  PanelLeft,
  PanelRight,
  Play,
  Radar,
  Radio,
  RefreshCw,
  Scale,
  ScanEye,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  Wand2,
  WrapText,
  X,
  XCircle
} from 'lucide-react';

/**
 * Renders an authentic, live visual chip/button/icon preview matching the exact
 * PrismReview UI so users immediately recognize every badge, icon and control.
 */
export const UiGuideVisualPreview: React.FC<{ variant: string }> = ({ variant }) => {
  switch (variant) {
    case 'launchpad-repo-input':
      return (
        <span className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--bg-surface-2)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)]">
          <FolderOpen className="h-3.5 w-3.5 text-violet-600 dark:text-violet-300" />
          <span className="font-mono text-[10.5px] text-[var(--text-muted)]">/repo</span>
          <span className="rounded bg-violet-500/20 px-1.5 py-0.5 text-[10px] font-semibold text-violet-700 dark:text-violet-200">
            Nạp
          </span>
        </span>
      );
    case 'launchpad-demo-btn':
      return (
        <span className="inline-flex items-center gap-1.5 rounded-lg bg-violet-500/16 px-2.5 py-1 text-[11px] font-semibold text-violet-700 dark:text-violet-200">
          <Sparkles className="h-3.5 w-3.5" />
          <span>Mở PR mẫu</span>
        </span>
      );
    case 'launchpad-env-pills':
      return (
        <span className="inline-flex items-center gap-1 text-[10px] font-medium">
          <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/14 px-2 py-0.5 text-emerald-700 dark:text-emerald-300">
            <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" /> Git · gh
          </span>
          <span className="inline-flex items-center gap-1 rounded-full bg-violet-500/14 px-2 py-0.5 text-violet-700 dark:text-violet-300">
            <span className="h-1.5 w-1.5 rounded-full bg-violet-500" /> Claude · Codex
          </span>
        </span>
      );
    case 'launchpad-right-tabs':
      return (
        <span className="inline-flex items-center gap-1 rounded-lg bg-[var(--bg-surface-2)] p-0.5 text-[10px] font-medium">
          <span className="rounded-md bg-[var(--bg-surface)] px-1.5 py-0.5 text-[var(--text-primary)]">
            Lịch sử
          </span>
          <span className="px-1.5 py-0.5 text-[var(--text-muted)]">Inbox PR</span>
          <span className="px-1.5 py-0.5 text-[var(--text-muted)]">Thư mục PR</span>
        </span>
      );
    case 'launchpad-isolate-toggle':
      return (
        <span className="inline-flex items-center gap-1.5 rounded-lg bg-cyan-500/14 px-2.5 py-1 text-[11px] font-medium text-cyan-800 dark:text-cyan-200">
          <span className="inline-flex h-3.5 w-3.5 items-center justify-center rounded bg-cyan-600 text-white">
            <Check className="h-2.5 w-2.5 stroke-[3]" />
          </span>
          <span>Cô lập thư mục PR</span>
        </span>
      );
    case 'launchpad-local-badge':
      return (
        <span className="rounded bg-amber-500/18 px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase text-amber-800 dark:text-amber-300">
          LOCAL
        </span>
      );
    case 'launchpad-huge-diff-badge':
      return (
        <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/18 px-2 py-0.5 text-[10px] font-semibold text-amber-800 dark:text-amber-300">
          <AlertTriangle className="h-3 w-3" />
          <span>Nhánh lớn</span>
        </span>
      );
    case 'launchpad-diff-stats':
      return (
        <span className="inline-flex items-center gap-1.5 font-mono text-[10.5px] tabular-nums">
          <span className="rounded bg-[var(--bg-surface-2)] px-1.5 py-0.5 text-[var(--text-secondary)]">
            35 file
          </span>
          <span className="text-emerald-700 dark:text-emerald-400">+1.8K</span>
          <span className="text-rose-700 dark:text-rose-400">-40</span>
        </span>
      );
    case 'launchpad-pr-review-btn':
      return (
        <span className="inline-flex items-center gap-1 rounded-lg bg-violet-500/16 px-2.5 py-1 text-[11px] font-semibold text-violet-700 dark:text-violet-300">
          <span>Review</span>
          <ArrowRight className="h-3 w-3" />
        </span>
      );
    case 'launchpad-delete-branch-btn':
      return (
        <span className="inline-flex h-7 w-7 items-center justify-center rounded-lg bg-rose-500/12 text-rose-600 dark:text-rose-300">
          <Trash2 className="h-3.5 w-3.5" />
        </span>
      );
    case 'launchpad-working-tree-tab':
      return (
        <span className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-500/14 px-2.5 py-1 text-[11px] font-semibold text-emerald-700 dark:text-emerald-300">
          <GitBranch className="h-3.5 w-3.5" />
          <span>Chưa commit</span>
          <span className="rounded-full bg-emerald-500/20 px-1.5 font-mono text-[10px]">4</span>
        </span>
      );
    case 'titlebar-home':
      return (
        <span className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--bg-surface-2)] px-2.5 py-1 text-[11px] font-semibold text-[var(--text-primary)]">
          <span className="h-3.5 w-3.5 rounded-md bg-gradient-to-br from-violet-500 to-cyan-500" />
          <span>PrismReview</span>
        </span>
      );
    case 'titlebar-version-pill':
      return (
        <span className="inline-flex items-center gap-1 rounded-md bg-[var(--bg-surface-2)] px-2 py-0.5 font-mono text-[10px] font-medium text-[var(--text-secondary)]">
          <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
          <span>v0.1.10</span>
        </span>
      );
    case 'titlebar-page-review':
      return (
        <span className="inline-flex items-center gap-1.5 rounded-md bg-violet-500/16 px-2 py-1 text-[11px] font-semibold text-[var(--text-primary)]">
          <FileCode2 className="h-3.5 w-3.5 text-violet-700 dark:text-violet-300" />
          <span>Code Diff</span>
        </span>
      );
    case 'titlebar-page-briefing':
      return (
        <span className="inline-flex items-center gap-1.5 rounded-md bg-indigo-500/16 px-2 py-1 text-[11px] font-semibold text-indigo-800 dark:text-indigo-200">
          <Network className="h-3.5 w-3.5" />
          <span>Tổng quan</span>
          <span className="rounded-full bg-rose-500/20 px-1.5 font-mono text-[10px] text-rose-700 dark:text-rose-300">
            2
          </span>
        </span>
      );
    case 'titlebar-page-verification':
      return (
        <span className="inline-flex items-center gap-1.5 rounded-md bg-cyan-500/16 px-2 py-1 text-[11px] font-semibold text-cyan-800 dark:text-cyan-200">
          <FlaskConical className="h-3.5 w-3.5" />
          <span>Kiểm thử AI</span>
        </span>
      );
    case 'titlebar-ai-studio':
      return (
        <span className="inline-flex items-center gap-1.5 rounded-lg bg-violet-500/14 px-2.5 py-1 text-[11px] font-semibold text-violet-800 dark:text-violet-200">
          <Sparkles className="h-3.5 w-3.5" />
          <span>AI Studio</span>
          <ChevronDown className="h-3 w-3 opacity-75" />
        </span>
      );
    case 'titlebar-live-watch':
      return (
        <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-500/16 px-2.5 py-1 text-[11px] font-semibold text-emerald-700 dark:text-emerald-300">
          <Radio className="h-3.5 w-3.5" />
          <span>Live Watch</span>
        </span>
      );
    case 'titlebar-rescan':
      return (
        <span className="inline-flex h-7 w-7 items-center justify-center rounded-lg bg-[var(--bg-surface-2)] text-[var(--text-secondary)]">
          <RefreshCw className="h-3.5 w-3.5" />
        </span>
      );
    case 'titlebar-isolated-workspace':
      return (
        <span className="inline-flex items-center gap-1 rounded-full bg-cyan-500/14 px-2.5 py-1 text-[10.5px] font-semibold text-cyan-700 dark:text-cyan-300">
          <Layers className="h-3.5 w-3.5" />
          <span>PR cô lập</span>
        </span>
      );
    case 'titlebar-command-palette':
      return (
        <span className="inline-flex items-center gap-1 rounded-lg bg-[var(--bg-surface-2)] px-2 py-1 font-mono text-[11px] font-medium text-[var(--text-secondary)]">
          <Command className="h-3 w-3" />
          <span>K</span>
        </span>
      );
    case 'titlebar-export':
      return (
        <span className="prism-btn-glow inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-[11px] font-semibold">
          <Check className="h-3 w-3" />
          <span>Hoàn thành review</span>
        </span>
      );
    case 'titlebar-xray-toggle':
      return (
        <span className="inline-flex items-center gap-1 rounded-lg bg-violet-500/16 px-2 py-1 text-[11px] font-semibold text-violet-700 dark:text-violet-300">
          <ScanEye className="h-3.5 w-3.5" />
          <span>Soi UI</span>
        </span>
      );
    case 'titlebar-guide-hub':
      return (
        <span className="inline-flex h-7 w-7 items-center justify-center rounded-lg bg-[var(--bg-surface-2)] text-[var(--text-secondary)]">
          <HelpCircle className="h-3.5 w-3.5" />
        </span>
      );
    case 'titlebar-settings':
      return (
        <span className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--bg-surface-2)] px-2 py-1 text-[11px] font-medium text-[var(--text-secondary)]">
          <SlidersHorizontal className="h-3.5 w-3.5" />
          <span className="h-2 w-2 rounded-full bg-emerald-500" />
          <ChevronDown className="h-3 w-3 opacity-70" />
        </span>
      );
    case 'summary-sidebar-toggle':
      return (
        <span className="inline-flex h-7 w-7 items-center justify-center rounded-lg bg-[var(--bg-surface-2)] text-[var(--text-primary)]">
          <PanelLeft className="h-3.5 w-3.5" />
        </span>
      );
    case 'summary-health-gauge':
      return (
        <span className="inline-flex h-7 w-7 items-center justify-center rounded-full border-2 border-emerald-500 font-mono text-[10px] font-bold text-emerald-700 dark:text-emerald-300">
          88
        </span>
      );
    case 'summary-briefing-pill':
      return (
        <span className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--bg-surface)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--text-primary)] shadow-xs">
          <MapIcon className="h-3 w-3 text-[var(--text-secondary)]" />
          <span>Tổng quan</span>
        </span>
      );
    case 'summary-progress-pill':
      return (
        <span className="inline-flex items-center gap-1 rounded-lg bg-amber-500/10 px-2 py-0.5 text-[10.5px] font-semibold text-amber-800 dark:text-amber-300">
          Còn 3 nhóm cần xem
          <ChevronRight aria-hidden="true" className="h-3 w-3" />
        </span>
      );
    case 'summary-ai-cost-pill':
      return (
        <span className="inline-flex items-center gap-1 rounded-lg bg-[var(--bg-surface)] px-2 py-0.5 font-mono text-[10.5px] font-medium text-[var(--text-secondary)] shadow-xs">
          <Coins className="h-3 w-3" />
          <span>12k · $0.04</span>
        </span>
      );
    case 'summary-priority-pill':
      return (
        <span className="inline-flex items-center gap-1 rounded-full bg-rose-500/15 px-2.5 py-0.5 text-[10.5px] font-semibold text-rose-700 dark:text-rose-300">
          <AlertTriangle className="h-3 w-3" />
          <span>3 file ngoài PR ›</span>
        </span>
      );
    case 'summary-delta-pill':
      return (
        <span className="inline-flex items-center gap-1 rounded-full bg-[var(--bg-surface)] px-2 py-0.5 text-[10px] font-semibold">
          <span className="text-emerald-700 dark:text-emerald-300">Đã sửa 4</span>
          <span className="text-[var(--text-muted)]">·</span>
          <span className="text-amber-700 dark:text-amber-300">+1 mới</span>
        </span>
      );
    case 'summary-category-tabs':
      return (
        <span className="inline-flex items-center gap-1">
          <span className="rounded-md bg-cyan-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-cyan-800 dark:text-cyan-200">
            Lỗi cứng 6
          </span>
          <span className="inline-flex items-center gap-0.5 rounded-md bg-[var(--bg-surface-2)] px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)]">
            Trùng lặp
            <span className="inline-flex h-3.5 w-3.5 items-center justify-center rounded-full bg-emerald-500/18 text-emerald-700 dark:text-emerald-300">
              <Check className="h-2.5 w-2.5 stroke-[3]" />
            </span>
          </span>
        </span>
      );
    case 'summary-bulk-ast':
      return (
        <span className="inline-flex items-center gap-1 rounded-lg bg-emerald-500/14 px-2 py-1 text-[10.5px] font-semibold text-emerald-700 dark:text-emerald-300">
          <CheckCheck className="h-3.5 w-3.5" />
          <span>Chấp nhận lỗi tĩnh Crit/High (5)</span>
        </span>
      );
    case 'summary-bulk-accept-tab':
      return (
        <span className="inline-flex items-center gap-1 rounded-lg bg-emerald-500/14 px-2 py-1 text-[10.5px] font-semibold text-emerald-700 dark:text-emerald-300">
          <CheckCheck className="h-3.5 w-3.5" />
          <span>Chấp nhận hết (12)</span>
        </span>
      );
    case 'summary-bulk-dismiss-tab':
      return (
        <span className="inline-flex items-center gap-1 rounded-lg bg-[var(--bg-surface-2)] px-2 py-1 text-[10.5px] font-semibold text-[var(--text-secondary)]">
          <XCircle className="h-3.5 w-3.5 text-rose-500" />
          <span>Bỏ qua hết</span>
        </span>
      );
    case 'summary-zen-toggle':
      return (
        <span className="inline-flex h-7 w-7 items-center justify-center rounded-lg bg-violet-500/14 text-violet-700 dark:text-violet-300">
          <Maximize2 className="h-3.5 w-3.5" />
        </span>
      );
    case 'summary-inspector-toggle':
      return (
        <span className="relative inline-flex h-7 w-7 items-center justify-center rounded-lg bg-[var(--bg-surface-2)] text-[var(--text-primary)]">
          <PanelRight className="h-3.5 w-3.5" />
          <span className="absolute -right-0.5 -top-0.5 h-2 w-2 rounded-full bg-rose-500" />
        </span>
      );
    case 'diff-unit-stepper':
      return (
        <span className="inline-flex items-center gap-1 rounded-lg bg-[var(--bg-surface)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--text-secondary)] shadow-xs">
          <ChevronUp className="h-3 w-3" />
          <span>Nhóm 3/44</span>
          <ChevronDown className="h-3 w-3" />
        </span>
      );
    case 'diff-triplet-tabs':
      return (
        <span className="inline-flex items-center gap-1 font-mono text-[10px]">
          <span className="rounded bg-violet-500/16 px-1.5 py-0.5 font-semibold text-violet-700 dark:text-violet-200">
            .ts 12
          </span>
          <span className="rounded bg-[var(--bg-surface-2)] px-1.5 py-0.5 text-[var(--text-muted)]">
            .html 2
          </span>
          <span className="rounded bg-[var(--bg-surface-2)] px-1.5 py-0.5 text-[var(--text-muted)]">
            .scss
          </span>
        </span>
      );
    case 'diff-finding-stepper':
      return (
        <span className="inline-flex items-center gap-1 rounded-lg bg-[var(--bg-surface)] px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)] shadow-xs">
          <ChevronLeft className="h-3 w-3" />
          <span>Lỗi 1/12</span>
          <ChevronRight className="h-3 w-3" />
        </span>
      );
    case 'diff-file-bulk-accept':
      return (
        <span className="inline-flex items-stretch overflow-hidden rounded-md bg-emerald-500/14 text-[10.5px] font-semibold text-emerald-700 ring-1 ring-inset ring-emerald-600/20 dark:text-emerald-300 dark:ring-emerald-400/22">
          <span className="inline-flex items-center gap-1 py-0.5 pl-2 pr-1.5">
            <CheckCheck className="h-3 w-3" />
            <span>Chấp nhận 4</span>
          </span>
          <span className="w-px self-stretch bg-emerald-600/20 dark:bg-emerald-400/25" />
          <span className="inline-flex items-center px-1">
            <ChevronDown className="h-3 w-3" />
          </span>
        </span>
      );
    case 'diff-file-bulk-dismiss':
      return (
        <span className="inline-flex items-center gap-1 rounded-md bg-[var(--bg-surface-2)] px-2 py-0.5 text-[10.5px] font-semibold text-[var(--text-secondary)]">
          <XCircle className="h-3 w-3 text-rose-500" />
          <span>Bỏ qua cả 4 lỗi trong file</span>
        </span>
      );
    case 'diff-view-mode':
      return (
        <span className="inline-flex items-center gap-1 rounded-md bg-[var(--bg-surface-2)] px-2 py-1 text-[10.5px] font-medium text-[var(--text-secondary)]">
          <Columns2 className="h-3.5 w-3.5" />
          <span>Gộp · Song song · Chỉ lỗi</span>
        </span>
      );
    case 'diff-display-options':
      return (
        <span className="inline-flex items-center gap-1 rounded-md bg-violet-500/14 px-2 py-0.5 text-[10.5px] font-semibold text-violet-700 dark:text-violet-300">
          <SlidersHorizontal className="h-3 w-3" />
          <span>Hiển thị</span>
        </span>
      );
    case 'diff-wrap-toggle':
      return (
        <span className="inline-flex h-6 w-6 items-center justify-center rounded-md bg-[var(--bg-surface-2)] text-[var(--text-secondary)]">
          <WrapText className="h-3 w-3" />
        </span>
      );
    case 'diff-only-findings-filter':
      return (
        <span className="inline-flex h-6 w-6 items-center justify-center rounded-md bg-violet-500/14 text-violet-700 dark:text-violet-300">
          <Filter className="h-3 w-3" />
        </span>
      );
    case 'diff-focus-mode':
      return (
        <span className="inline-flex items-center gap-1 rounded-md bg-violet-500/14 px-2 py-0.5 text-[10.5px] font-semibold text-violet-700 dark:text-violet-300">
          <Layers className="h-3 w-3" />
          <span>Tập trung 1 thẻ</span>
        </span>
      );
    case 'diff-hide-cards':
      return (
        <span className="inline-flex items-center gap-1 rounded-md bg-[var(--bg-surface-2)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--text-secondary)]">
          <EyeOff className="h-3 w-3" />
          <span>Ẩn thẻ lỗi</span>
        </span>
      );
    case 'diff-open-editor':
      return (
        <span className="inline-flex items-center gap-1 rounded-md bg-sky-500/14 px-2 py-0.5 text-[10.5px] font-semibold text-sky-700 dark:text-sky-300">
          <ExternalLink className="h-3 w-3" />
          <span>Mở VS Code</span>
        </span>
      );
    case 'diff-mark-reviewed':
      return (
        <span className="inline-flex items-center gap-1 rounded-lg bg-emerald-500/15 px-2 py-1 text-[10.5px] font-semibold text-emerald-700 dark:text-emerald-300">
          <Check className="h-3 w-3 stroke-[2.5]" />
          <span>Đã xem &amp; Tiếp →</span>
        </span>
      );
    case 'diff-ai-unit-review':
      return (
        <span className="inline-flex items-center gap-1 rounded-lg bg-[var(--bg-surface)] px-2 py-1 text-[10.5px] font-medium text-violet-700 shadow-xs dark:text-violet-300">
          <Sparkles className="h-3 w-3" />
          <span>Soi AI</span>
        </span>
      );
    case 'finding-severity-badge':
      return (
        <span className="inline-flex items-center gap-1">
          <span className="rounded bg-rose-500/18 px-1.5 py-0.5 text-[9.5px] font-bold text-rose-700 dark:text-rose-300">
            Critical
          </span>
          <span className="rounded bg-orange-500/18 px-1.5 py-0.5 text-[9.5px] font-bold text-orange-700 dark:text-orange-300">
            High
          </span>
          <span className="rounded bg-amber-500/18 px-1.5 py-0.5 text-[9.5px] font-bold text-amber-800 dark:text-amber-300">
            Medium
          </span>
        </span>
      );
    case 'finding-source-badge':
      return (
        <span className="inline-flex items-center gap-1">
          <span className="inline-flex items-center gap-0.5 rounded bg-cyan-500/15 px-1.5 py-0.5 font-mono text-[9.5px] font-semibold text-cyan-800 dark:text-cyan-300">
            <Cpu className="h-2.5 w-2.5" /> AST 100%
          </span>
          <span className="rounded bg-violet-500/15 px-1.5 py-0.5 font-mono text-[9.5px] font-semibold text-violet-700 dark:text-violet-300">
            AI
          </span>
        </span>
      );
    case 'finding-accept-btn':
      return (
        <span className="inline-flex items-center gap-1 rounded-lg bg-emerald-500/15 px-2.5 py-1 text-[10.5px] font-semibold text-emerald-700 dark:text-emerald-300">
          <Check className="h-3 w-3 stroke-[2.5]" />
          <span>Chấp nhận</span>
        </span>
      );
    case 'finding-dismiss-btn':
      return (
        <span className="inline-flex items-center gap-1 rounded-lg bg-[var(--bg-surface-2)] px-2.5 py-1 text-[10.5px] font-semibold text-[var(--text-secondary)]">
          <X className="h-3 w-3" />
          <span>Bỏ qua</span>
        </span>
      );
    case 'finding-apply-fix-btn':
      return (
        <span className="inline-flex items-center gap-1 rounded-lg bg-emerald-500/15 px-2 py-1 text-[10.5px] font-semibold text-emerald-700 dark:text-emerald-300">
          <Wand2 className="h-3 w-3" />
          <span>Áp dụng sửa file</span>
        </span>
      );
    case 'finding-same-rule-accept':
      return (
        <span className="inline-flex items-stretch overflow-hidden rounded-lg bg-emerald-500/12 text-[10.5px] font-semibold text-emerald-800 ring-1 ring-inset ring-emerald-600/18 dark:text-emerald-300 dark:ring-emerald-400/22">
          <span className="inline-flex items-center gap-1 py-1 pl-2 pr-1.5">
            <Check className="h-3 w-3 stroke-[2.5]" />
            <span>Chấp nhận</span>
          </span>
          <span className="w-px self-stretch bg-emerald-600/20 dark:bg-emerald-400/25" />
          <span className="inline-flex items-center px-1.5">
            <ChevronDown className="h-3 w-3" />
          </span>
        </span>
      );
    case 'finding-same-rule-dismiss':
      return (
        <span className="inline-flex items-stretch overflow-hidden rounded-lg bg-slate-100 text-[10.5px] font-medium text-slate-700 ring-1 ring-inset ring-slate-900/[0.08] dark:bg-[var(--bg-surface-2)] dark:text-[var(--text-secondary)] dark:ring-white/[0.08]">
          <span className="inline-flex items-center gap-1 py-1 pl-2 pr-1.5">
            <XCircle className="h-3 w-3" />
            <span>Bỏ qua</span>
          </span>
          <span className="w-px self-stretch bg-slate-900/10 dark:bg-white/10" />
          <span className="inline-flex items-center px-1.5">
            <ChevronDown className="h-3 w-3" />
          </span>
        </span>
      );
    case 'finding-same-rule-list':
      return (
        <span className="inline-flex items-center gap-1 rounded-lg bg-violet-500/12 px-2 py-1 text-[10.5px] font-semibold text-violet-700 dark:text-violet-300">
          <Layers className="h-3 w-3" />
          <span>Xem 9 chỗ cùng rule &gt;</span>
        </span>
      );
    case 'finding-more-menu':
      return (
        <span className="inline-flex h-6 w-6 items-center justify-center rounded-md bg-[var(--bg-surface-2)] text-[var(--text-secondary)]">
          <MoreHorizontal className="h-3.5 w-3.5" />
        </span>
      );
    case 'finding-cross-exam-btn':
      return (
        <span className="inline-flex items-center gap-1 rounded-lg bg-violet-500/14 px-2 py-1 text-[10.5px] font-semibold text-violet-700 dark:text-violet-300">
          <Scale className="h-3 w-3" />
          <span>Thẩm phán AI</span>
        </span>
      );
    case 'finding-healer-btn':
      return (
        <span className="inline-flex items-center gap-1 rounded-lg bg-sky-500/14 px-2 py-1 text-[10.5px] font-semibold text-sky-700 dark:text-sky-300">
          <Wand2 className="h-3 w-3" />
          <span>Tự chữa PR</span>
        </span>
      );
    case 'sidebar-sort-tabs':
      return (
        <span className="inline-flex items-center gap-1 rounded-lg bg-[var(--bg-surface-2)] p-0.5 text-[10px] font-medium">
          <span className="rounded bg-[var(--bg-surface)] px-1.5 py-0.5 text-[var(--text-primary)]">
            Rủi ro
          </span>
          <span className="px-1.5 py-0.5 text-[var(--text-muted)]">Cluster</span>
          <span className="px-1.5 py-0.5 text-[var(--text-muted)]">Trình tự</span>
        </span>
      );
    case 'sidebar-quick-filters':
      return (
        <span className="inline-flex items-center gap-1 text-[10px] font-medium text-[var(--text-secondary)]">
          <span className="inline-flex items-center gap-1 rounded bg-violet-500/14 px-1.5 py-0.5 font-semibold text-violet-700 dark:text-violet-300">
            <Filter className="h-2.5 w-2.5" />
            <span className="font-mono text-[9.5px]">2</span>
          </span>
          <span className="rounded bg-emerald-500/14 px-1.5 py-0.5 text-emerald-700 dark:text-emerald-300">
            Lỗi cứng ×
          </span>
          <span className="rounded bg-rose-500/14 px-1.5 py-0.5 text-rose-700 dark:text-rose-300">
            Crit/High ×
          </span>
        </span>
      );
    case 'sidebar-risk-badge':
      return (
        <span className="inline-flex items-center gap-1">
          <span className="rounded bg-rose-500/16 px-1.5 py-0.5 text-[9.5px] font-semibold text-rose-700 dark:text-rose-300">
            Cao
          </span>
          <span className="rounded bg-amber-500/16 px-1.5 py-0.5 text-[9.5px] font-semibold text-amber-800 dark:text-amber-300">
            Vừa
          </span>
          <span className="rounded bg-slate-500/16 px-1.5 py-0.5 text-[9.5px] font-semibold text-slate-600 dark:text-slate-300">
            Nhiễu
          </span>
        </span>
      );
    case 'sidebar-noise-drawer':
      return (
        <span className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--bg-surface-2)] px-2 py-1 text-[10.5px] font-medium text-[var(--text-muted)]">
          <Layers className="h-3 w-3" />
          <span>Nhiễu đã thu gọn (48)</span>
        </span>
      );
    case 'inspector-tabs':
      return (
        <span className="inline-flex items-center gap-1 text-[10px] font-medium">
          <span className="rounded bg-violet-500/14 px-1.5 py-0.5 text-violet-700 dark:text-violet-300">
            Lệch chuẩn
          </span>
          <span className="rounded bg-[var(--bg-surface-2)] px-1.5 py-0.5 text-[var(--text-muted)]">
            Trùng lặp
          </span>
          <span className="rounded bg-[var(--bg-surface-2)] px-1.5 py-0.5 text-[var(--text-muted)]">
            Ảnh hưởng
          </span>
        </span>
      );
    case 'inspector-smart-cta':
      return (
        <span className="inline-flex items-center gap-1.5 rounded-lg bg-rose-500/14 px-2 py-1 text-[10.5px] font-semibold text-rose-700 dark:text-rose-300">
          <span>8 Critical · 4 vỡ build</span>
          <span className="rounded bg-rose-500/20 px-1.5 py-0.5 text-[10px]">Tự chữa →</span>
        </span>
      );
    case 'briefing-subtabs':
      return (
        <span className="inline-flex items-center gap-1 text-[10px] font-medium">
          <span className="rounded bg-violet-500/16 px-1.5 py-0.5 text-violet-700 dark:text-violet-200">
            Tổng quan PR
          </span>
          <span className="rounded bg-[var(--bg-surface-2)] px-1.5 py-0.5 text-[var(--text-secondary)]">
            Archify Studio
          </span>
        </span>
      );
    case 'archify-view-modes':
      return (
        <span className="inline-flex items-center gap-1 text-[10px] font-medium">
          <span className="rounded bg-indigo-500/16 px-1.5 py-0.5 text-indigo-700 dark:text-indigo-200">
            Kiến trúc &amp; Blast Radius
          </span>
          <span className="rounded bg-[var(--bg-surface-2)] px-1.5 py-0.5 text-[var(--text-secondary)]">
            Xuất PNG / HTML
          </span>
        </span>
      );
    case 'verification-tabs':
      return (
        <span className="inline-flex items-center gap-1 text-[10px] font-medium">
          <span className="rounded bg-cyan-500/16 px-1.5 py-0.5 text-cyan-800 dark:text-cyan-200">
            TestSprite E2E
          </span>
          <span className="rounded bg-[var(--bg-surface-2)] px-1.5 py-0.5 text-[var(--text-secondary)]">
            MCP Server
          </span>
          <span className="rounded bg-violet-500/14 px-1.5 py-0.5 text-violet-700 dark:text-violet-300">
            Labs (2)
          </span>
        </span>
      );
    case 'verification-run-btn':
      return (
        <span className="prism-btn-glow inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-[10.5px] font-semibold">
          <Play className="h-3 w-3 fill-current" />
          <span>Chạy kiểm chứng E2E</span>
        </span>
      );
    case 'rule-import-mode':
      return (
        <span className="inline-flex items-center gap-1">
          <span className="rounded-md bg-violet-500/20 px-2 py-0.5 text-[10px] font-semibold text-violet-800 dark:text-violet-200">
            Nhanh (&lt;1s)
          </span>
          <span className="rounded-md bg-[var(--bg-surface-2)] px-2 py-0.5 text-[10px] text-[var(--text-secondary)]">
            Codex AI
          </span>
        </span>
      );
    case 'rule-shadow-enforce':
      return (
        <span className="inline-flex items-center gap-1">
          <span className="inline-flex items-center gap-0.5 rounded bg-emerald-500/15 px-1.5 py-0.5 text-[9.5px] font-semibold text-emerald-700 dark:text-emerald-300">
            <ShieldCheck className="h-2.5 w-2.5" /> Bật thật
          </span>
          <span className="rounded bg-amber-500/16 px-1.5 py-0.5 text-[9.5px] font-semibold text-amber-800 dark:text-amber-300">
            Chỉ theo dõi
          </span>
        </span>
      );
    case 'export-publish-modes':
      return (
        <span className="inline-flex items-center gap-1 text-[10px] font-semibold">
          <span className="rounded bg-violet-500/16 px-1.5 py-0.5 text-violet-700 dark:text-violet-200">
            Draft
          </span>
          <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 text-emerald-700 dark:text-emerald-300">
            Approve
          </span>
          <span className="rounded bg-rose-500/15 px-1.5 py-0.5 text-rose-700 dark:text-rose-300">
            Request Changes
          </span>
        </span>
      );
    case 'studio-cross-exam-verdict':
      return (
        <span className="inline-flex items-center gap-1 font-mono text-[10px] font-semibold">
          <span className="rounded-full bg-emerald-500/16 px-1.5 py-0.5 text-emerald-700 dark:text-emerald-300">
            2/2
          </span>
          <span className="rounded-full bg-sky-500/16 px-1.5 py-0.5 text-sky-700 dark:text-sky-300">
            Tĩnh
          </span>
          <span className="rounded-full bg-rose-500/16 px-1.5 py-0.5 text-rose-700 dark:text-rose-300">
            Bác bỏ
          </span>
        </span>
      );
    case 'studio-slop-radar':
      return (
        <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/16 px-2 py-0.5 text-[10.5px] font-semibold text-amber-800 dark:text-amber-300">
          <Radar className="h-3 w-3" />
          <span>Slop 38</span>
        </span>
      );
    default:
      return (
        <span className="inline-flex items-center gap-1 rounded-lg bg-[var(--bg-surface-2)] px-2 py-1 text-[10.5px] font-medium text-[var(--text-secondary)]">
          <BookOpenCheck className="h-3.5 w-3.5 text-violet-600 dark:text-violet-300" />
          <span>PrismReview</span>
        </span>
      );
  }
};
