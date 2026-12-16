import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  BookOpenCheck,
  Brain,
  CheckCheck,
  Code2,
  Columns2,
  ExternalLink,
  FileCode2,
  Filter,
  FlaskConical,
  HelpCircle,
  Home,
  Map as MapIcon,
  Maximize2,
  Minimize2,
  Moon,
  Network,
  PanelLeft,
  PanelRight,
  Play,
  Plug,
  Radio,
  Scale,
  ScanEye,
  Search,
  Send,
  Sparkles,
  Sun,
  Wallet,
  Wand2,
  Wrench,
  XCircle
} from 'lucide-react';
import type { ReviewRun } from '@prism/shared';
import {
  fileBasename,
  formatCategorySelectionLabel,
  RISK_META,
  type ReviewCategoryFilter,
  type ReviewFilterTab
} from '../utils/format';
import { AiBadge } from './AiBadge';
import { MotionModal, SlidingTabIndicator } from './motion/PrismMotion';
import type { VerificationStudioTab } from './VerificationStudioModal';

interface CommandItem {
  id: string;
  group: string;
  label: string;
  hint?: string;
  usesAi?: boolean;
  searchText?: string;
  snippet?: string;
  lineType?: 'add' | 'del' | 'context';
  icon: React.ReactNode;
  run: () => void;
}

export type CommandPaletteMode = 'all' | 'diff';

interface CommandPaletteProps {
  open: boolean;
  initialMode?: CommandPaletteMode;
  onClose: () => void;
  run: ReviewRun | null;
  theme: 'dark' | 'light';
  onSelectUnit: (unitId: string) => void;
  onJumpToDiffLine: (unitId: string, filePath: string, line: number, side?: 'LEFT' | 'RIGHT') => void;
  onSelectTab: (tab: ReviewFilterTab) => void;
  onAcceptAllAstHigh: () => void;
  selectedCategories?: ReviewCategoryFilter[];
  activeTabPendingCount?: number;
  onDismissTabPending?: (categories: ReviewCategoryFilter[]) => void;
  onOpenBriefing: () => void;
  onOpenShortcutsHelp: () => void;
  onOpenUiDictionary?: () => void;
  uiXRayActive?: boolean;
  onToggleUiXRay?: () => void;
  onStartTour?: () => void;
  onOpenRuleStudio: () => void;
  onOpenAiBudget?: () => void;
  onOpenExport: (tab: 'github' | 'prompt') => void;
  onToggleTheme: () => void;
  onToggleSidebar: () => void;
  onToggleInspector: () => void;
  onToggleDiffViewMode: () => void;
  onToggleFocusMode: () => void;
  zenMode?: boolean;
  onToggleZenMode?: () => void;
  onGoHome: () => void;
  onOpenArchitectureGraph?: () => void;
  onOpenVerificationStudio?: (tab?: VerificationStudioTab) => void;
  onToggleLiveWatch?: () => void;
  liveWatchActive?: boolean;
  onOpenCurrentInEditor?: () => void;
  editorLabel?: string;
  onOpenCrossExam?: () => void;
  onOpenPrHealer?: () => void;
  onOpenAutopilot?: () => void;
  onOpenTeamMemory?: () => void;
  onOpenWalkthrough?: () => void;
}

function renderHighlightedSnippet(snippet: string, query: string): React.ReactNode {
  const trimmed = snippet.trim();
  if (!query) return trimmed;
  const idx = trimmed.toLowerCase().indexOf(query.toLowerCase());
  if (idx < 0) return trimmed;
  const before = trimmed.slice(Math.max(0, idx - 32), idx);
  const match = trimmed.slice(idx, idx + query.length);
  const after = trimmed.slice(idx + query.length, idx + query.length + 64);
  return (
    <>
      {idx > 32 ? '…' : ''}
      {before}
      <mark className="rounded bg-amber-400/35 px-0.5 text-[var(--text-primary)]">{match}</mark>
      {after}
    </>
  );
}

export const CommandPalette: React.FC<CommandPaletteProps> = ({
  open,
  initialMode = 'all',
  onClose,
  run,
  theme,
  onSelectUnit,
  onJumpToDiffLine,
  onSelectTab,
  onAcceptAllAstHigh,
  selectedCategories = [],
  activeTabPendingCount = 0,
  onDismissTabPending,
  onOpenBriefing,
  onOpenShortcutsHelp,
  onOpenUiDictionary,
  uiXRayActive = false,
  onToggleUiXRay,
  onStartTour,
  onOpenRuleStudio,
  onOpenAiBudget,
  onOpenExport,
  onToggleTheme,
  onToggleSidebar,
  onToggleInspector,
  onToggleDiffViewMode,
  onToggleFocusMode,
  zenMode = false,
  onToggleZenMode,
  onGoHome,
  onOpenArchitectureGraph,
  onOpenVerificationStudio,
  onToggleLiveWatch,
  liveWatchActive = false,
  onOpenCurrentInEditor,
  editorLabel,
  onOpenCrossExam,
  onOpenPrHealer,
  onOpenAutopilot,
  onOpenTeamMemory,
  onOpenWalkthrough
}) => {
  const [mode, setMode] = useState<CommandPaletteMode>(initialMode);
  const [query, setQuery] = useState('');
  const [selectedIdx, setSelectedIdx] = useState(0);
  const [canScrollDown, setCanScrollDown] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const resultsListRef = useRef<HTMLDivElement | null>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const prevOpenRef = useRef(false);
  const prevInitialModeRef = useRef<CommandPaletteMode>(initialMode);

  const syncResultsScrollFade = () => {
    const el = resultsListRef.current;
    if (!el) {
      setCanScrollDown(false);
      return;
    }
    const remaining = el.scrollHeight - el.scrollTop - el.clientHeight;
    setCanScrollDown(remaining > 6);
  };

  // Only reset query on open/close transitions so background `run` updates never wipe typed input
  useEffect(() => {
    const wasOpen = prevOpenRef.current;
    const prevMode = prevInitialModeRef.current;
    prevOpenRef.current = open;
    prevInitialModeRef.current = initialMode;

    if (open && !wasOpen) {
      setMode(run ? initialMode : 'all');
      setQuery('');
      setSelectedIdx(0);
      window.setTimeout(() => inputRef.current?.focus(), 20);
    } else if (!open && wasOpen) {
      setQuery('');
      setSelectedIdx(0);
    } else if (open) {
      if (initialMode !== prevMode) {
        setMode(run ? initialMode : 'all');
      } else if (!run && mode === 'diff') {
        setMode('all');
      }
    }
  }, [open, initialMode, run, mode]);

  const items = useMemo<CommandItem[]>(() => {
    const q = query.trim().toLowerCase();

    // FEATURE 4: In-PR Diff Content Search (<10ms across all diff hunks)
    if (mode === 'diff' && run) {
      if (q.length < 2) return [];
      const matches: CommandItem[] = [];
      const MAX_RESULTS = 50;

      outer: for (const unit of run.units) {
        if (unit.riskTier === 'noise') continue;
        for (const file of unit.files) {
          if (file.isBinary || file.isNoise) continue;
          for (const hunk of file.hunks) {
            for (const line of hunk.lines) {
              if (line.content.toLowerCase().includes(q)) {
                const lineNum = line.newLineNumber ?? line.oldLineNumber ?? 1;
                const side: 'LEFT' | 'RIGHT' =
                  line.type === 'del' && line.newLineNumber === null ? 'LEFT' : 'RIGHT';
                matches.push({
                  id: `diff-${unit.id}-${file.path}-${side}-${lineNum}-${matches.length}`,
                  group: `Khớp trong Code Diff`,
                  label: `${fileBasename(file.path)}:${lineNum}${side === 'LEFT' ? ' (đã xóa)' : ''}`,
                  hint: unit.name,
                  snippet: line.content,
                  lineType: line.type,
                  icon: <Code2 className="h-3.5 w-3.5 shrink-0 text-cyan-700 dark:text-cyan-300" />,
                  run: () => onJumpToDiffLine(unit.id, file.path, lineNum, side)
                });
                if (matches.length >= MAX_RESULTS) break outer;
              }
            }
          }
        }
      }
      return matches;
    }

    const actions: CommandItem[] = [
      {
        id: 'act-rule-studio',
        group: 'Hành động nhanh',
        label: 'Rule Studio — Quản lý & Biên dịch Rule Tiếng Việt',
        hint: 'Quy tắc',
        searchText: 'rule studio .review-rules ast-grep agents.md claude.md',
        icon: <BookOpenCheck className="h-3.5 w-3.5 text-violet-700 dark:text-violet-300" />,
        run: onOpenRuleStudio
      },
      ...(onOpenAutopilot
        ? [
            {
              id: 'act-autopilot',
              group: 'Hành động nhanh',
              label: 'Menu Bar Autopilot — Quét nền 0đ',
              hint: 'Autopilot',
              searchText: 'macos menu bar autopilot quet nen',
              icon: <Radio className="h-3.5 w-3.5 text-emerald-700 dark:text-emerald-300" />,
              run: onOpenAutopilot
            }
          ]
        : []),
      ...(onOpenTeamMemory
        ? [
            {
              id: 'act-team-memory',
              group: 'Hành động nhanh',
              label: 'Team Review Memory — Học từ lịch sử PR',
              hint: 'Bộ nhớ',
              searchText: 'team dna memory lich su pr 100 pr',
              icon: <Brain className="h-3.5 w-3.5 text-violet-700 dark:text-violet-300" />,
              run: onOpenTeamMemory
            }
          ]
        : []),
      ...(onOpenAiBudget
        ? [
            {
              id: 'act-ai-budget',
              group: 'Hành động nhanh',
              label: 'Hạn mức & Chi phí AI (Token · USD/VNĐ · Cache)',
              hint: 'Hạn mức AI',
              searchText: 'quota ai budget chi phi token han muc',
              icon: <Wallet className="h-3.5 w-3.5 text-emerald-700 dark:text-emerald-300" />,
              run: onOpenAiBudget
            }
          ]
        : []),
      {
        id: 'act-help',
        group: 'Hành động nhanh',
        label: 'Trung tâm Hướng dẫn, Lộ trình & Phím tắt',
        hint: 'Phím ?',
        searchText: 'help shortcuts guide hub huong dan phim tat',
        icon: <HelpCircle className="h-3.5 w-3.5 text-sky-700 dark:text-sky-300" />,
        run: onOpenShortcutsHelp
      },
      ...(onOpenUiDictionary
        ? [
            {
              id: 'act-ui-dictionary',
              group: 'Hành động nhanh',
              label: 'Từ điển Nút bấm, Badge & Icon',
              hint: 'Từ điển',
              searchText: 'badge icon button y nghia giai thich tu dien nut bam',
              icon: <ScanEye className="h-3.5 w-3.5 text-cyan-700 dark:text-cyan-300" />,
              run: onOpenUiDictionary
            }
          ]
        : []),
      ...(onToggleUiXRay
        ? [
            {
              id: 'act-ui-xray',
              group: 'Hành động nhanh',
              label: uiXRayActive
                ? 'Tắt chế độ Soi giao diện'
                : 'Bật chế độ Soi giao diện trực tiếp trên màn hình',
              hint: '⌘⇧/',
              searchText: 'xray ui x-ray soi giao dien inspect whats this giai thich nut',
              icon: <ScanEye className="h-3.5 w-3.5 text-violet-700 dark:text-violet-300" />,
              run: onToggleUiXRay
            }
          ]
        : []),
      ...(onStartTour
        ? [
            {
              id: 'act-tour',
              group: 'Hành động nhanh',
              label: 'Chạy Tour hướng dẫn tương tác (6 bước)',
              hint: '60 giây',
              searchText: 'tour onboarding huong dan',
              icon: <Sparkles className="h-3.5 w-3.5 text-violet-700 dark:text-violet-300" />,
              run: onStartTour
            }
          ]
        : []),
      {
        id: 'act-theme',
        group: 'Hành động nhanh',
        label:
          theme === 'dark'
            ? 'Chuyển sang giao diện Sáng (Light)'
            : 'Chuyển sang giao diện Tối (Dark)',
        hint: 'Giao diện',
        searchText: 'theme dark light obsidian daylight giao dien sang toi',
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
        label: 'Về trang chủ Launchpad (Đổi Repository / PR)',
        hint: 'Trang chủ',
        searchText: 'home launchpad repo',
        icon: <Home className="h-3.5 w-3.5 text-[var(--text-secondary)]" />,
        run: onGoHome
      }
    ];

    if (run) {
      const runActions: CommandItem[] = [
        {
          id: 'act-briefing',
          group: 'Hành động nhanh',
          label: 'Tổng quan PR — Bản đồ 10 giây & Điểm nóng',
          hint: 'Tổng quan',
          searchText: 'briefing hotspots ban do pr tong quan',
          icon: <MapIcon className="h-3.5 w-3.5 text-cyan-700 dark:text-cyan-300" />,
          run: onOpenBriefing
        }
      ];

      if (onOpenCrossExam) {
        runActions.push({
          id: 'act-cross-exam',
          group: 'Hành động nhanh',
          label: 'Hội đồng Thẩm phán AI (Claude ↔ Codex)',
          hint: 'Thẩm phán',
          usesAi: true,
          searchText: 'cross-exam cross exam judge tham phan ai',
          icon: <Scale className="h-3.5 w-3.5 text-violet-700 dark:text-violet-300" />,
          run: onOpenCrossExam
        });
      }

      if (onOpenPrHealer) {
        runActions.push({
          id: 'act-pr-healer',
          group: 'Hành động nhanh',
          label: 'Tự chữa lành PR (PR Healer)',
          hint: 'Tự chữa',
          usesAi: true,
          searchText: 'worktree healer tu chua lanh pr patch',
          icon: <Wrench className="h-3.5 w-3.5 text-cyan-700 dark:text-cyan-300" />,
          run: onOpenPrHealer
        });
      }

      if (onOpenWalkthrough) {
        runActions.push({
          id: 'act-pr-walkthrough',
          group: 'Hành động nhanh',
          label: 'Trình chiếu PR 60s & AI Slop Radar',
          hint: 'Trình chiếu',
          searchText: 'walkthrough 60s slop radar trinh chieu',
          icon: <Play className="h-3.5 w-3.5 text-amber-700 dark:text-amber-300" />,
          run: onOpenWalkthrough
        });
      }

      if (onOpenArchitectureGraph) {
        runActions.push({
          id: 'act-architecture-graph',
          group: 'Hành động nhanh',
          label: 'Archify Studio · Sơ đồ Kiến trúc & Blast Radius',
          hint: 'Phím G',
          searchText: 'archify graph so do kien truc blast radius',
          icon: <Network className="h-3.5 w-3.5 text-violet-700 dark:text-violet-300" />,
          run: onOpenArchitectureGraph
        });
      }

      if (onOpenVerificationStudio) {
        runActions.push(
          {
            id: 'act-verification-e2e',
            group: 'Hành động nhanh',
            label: 'TestSprite · Chạy kiểm thử Chromium E2E',
            hint: 'Phím T',
            usesAi: true,
            searchText: 'testsprite e2e chromium kiem thu playwright',
            icon: <FlaskConical className="h-3.5 w-3.5 text-cyan-700 dark:text-cyan-300" />,
            run: () => onOpenVerificationStudio('e2e')
          },
          {
            id: 'act-verification-self-healing',
            group: 'Hành động nhanh',
            label: 'Autify · Tự chữa Selector bị gãy',
            hint: 'Tự chữa',
            searchText: 'autify self-healing selector spec',
            icon: <Wand2 className="h-3.5 w-3.5 text-amber-700 dark:text-amber-300" />,
            run: () => onOpenVerificationStudio('self-healing')
          },
          {
            id: 'act-verification-visual-diff',
            group: 'Hành động nhanh',
            label: 'Visual Diff · So sánh giao diện Trước ↔ Sau',
            hint: 'Visual',
            searchText: 'visual diff screenshot truoc sau pixel',
            icon: <ScanEye className="h-3.5 w-3.5 text-violet-700 dark:text-violet-300" />,
            run: () => onOpenVerificationStudio('visual-diff')
          },
          {
            id: 'act-verification-mcp',
            group: 'Hành động nhanh',
            label: 'MCP Server · Cấu hình Claude Code / Cursor / Codex',
            hint: 'MCP',
            searchText: 'mcp server claude cursor codex',
            icon: <Plug className="h-3.5 w-3.5 text-emerald-700 dark:text-emerald-300" />,
            run: () => onOpenVerificationStudio('mcp')
          }
        );
      }

      if (onToggleLiveWatch) {
        runActions.push({
          id: 'act-live-watch',
          group: 'Hành động nhanh',
          label: 'Bật / Tắt Live Watch (Working Tree & Git Commit)',
          hint: liveWatchActive ? 'Đang bật' : 'Đang tắt',
          searchText: 'live watch theo doi tu dong quet',
          icon: (
            <Radio
              className={`h-3.5 w-3.5 ${
                liveWatchActive
                  ? 'text-emerald-700 dark:text-emerald-300'
                  : 'text-[var(--text-secondary)]'
              }`}
            />
          ),
          run: onToggleLiveWatch
        });
      }

      if (onOpenCurrentInEditor) {
        runActions.push({
          id: 'act-open-in-editor',
          group: 'Hành động nhanh',
          label: `Mở file / lỗi hiện tại trong ${editorLabel || 'Editor'}`,
          hint: 'Phím O',
          searchText: 'open editor vscode cursor mo file',
          icon: <ExternalLink className="h-3.5 w-3.5 text-cyan-700 dark:text-cyan-300" />,
          run: onOpenCurrentInEditor
        });
      }

      if (activeTabPendingCount > 0 && onDismissTabPending) {
        const scopeLabel =
          selectedCategories.length > 0
            ? formatCategorySelectionLabel(selectedCategories)
            : 'bộ lọc hiện tại';
        runActions.push({
          id: 'act-dismiss-tab-pending',
          group: 'Hành động nhanh',
          label: `Bỏ qua toàn bộ ${activeTabPendingCount} lỗi chờ (${scopeLabel})`,
          hint: 'Hàng loạt',
          searchText: 'bulk dismiss ignore bo qua tat ca category bo loc filter',
          icon: <XCircle className="h-3.5 w-3.5 text-rose-600 dark:text-rose-400" />,
          run: () => onDismissTabPending(selectedCategories)
        });
      }

      runActions.push(
        {
          id: 'act-accept-ast',
          group: 'Hành động nhanh',
          label: 'Chấp nhận toàn bộ lỗi cứng AST 100% Nghiêm trọng / Cao',
          hint: 'Hàng loạt',
          searchText: 'bulk accept ast critical high chot tat ca',
          icon: <CheckCheck className="h-3.5 w-3.5 text-emerald-700 dark:text-emerald-300" />,
          run: onAcceptAllAstHigh
        },
        {
          id: 'act-export-prompt',
          group: 'Hành động nhanh',
          label: 'Xuất Fix Prompt cho Member',
          hint: 'Fix Prompt',
          searchText: 'export markdown prompt copy',
          icon: <Sparkles className="h-3.5 w-3.5 text-cyan-700 dark:text-cyan-300" />,
          run: () => onOpenExport('prompt')
        },
        {
          id: 'act-export-gh',
          group: 'Hành động nhanh',
          label: 'Đẩy Review đã chấp nhận lên GitHub PR',
          hint: 'GitHub',
          searchText: 'export github draft review approve',
          icon: <Send className="h-3.5 w-3.5 text-violet-700 dark:text-violet-300" />,
          run: () => onOpenExport('github')
        },
        {
          id: 'act-split-diff',
          group: 'Hành động nhanh',
          label: 'Chuyển chế độ hiển thị Diff (Unified / Split)',
          hint: 'Hiển thị',
          searchText: 'view split unified diff',
          icon: <Columns2 className="h-3.5 w-3.5 text-[var(--text-secondary)]" />,
          run: onToggleDiffViewMode
        },
        {
          id: 'act-focus-mode',
          group: 'Hành động nhanh',
          label: 'Bật / Tắt Chế độ tập trung lỗi (ẩn đoạn code sạch)',
          hint: 'Tập trung',
          searchText: 'focus mode chi hien loi',
          icon: <Filter className="h-3.5 w-3.5 text-violet-700 dark:text-violet-300" />,
          run: onToggleFocusMode
        },
        ...(onToggleZenMode
          ? [
              {
                id: 'act-zen-mode',
                group: 'Hành động nhanh',
                label: 'Bật / Tắt Chế độ Zen (phóng rộng khung code)',
                hint: zenMode ? 'Đang bật · Phím Z' : 'Phím Z',
                searchText: 'zen mode full width',
                icon: zenMode ? (
                  <Minimize2 className="h-3.5 w-3.5 text-emerald-700 dark:text-emerald-300" />
                ) : (
                  <Maximize2 className="h-3.5 w-3.5 text-violet-700 dark:text-violet-300" />
                ),
                run: onToggleZenMode
              }
            ]
          : []),
        {
          id: 'act-sidebar',
          group: 'Hành động nhanh',
          label: 'Đóng / Mở danh sách nhóm bên trái',
          hint: 'Phím [',
          searchText: 'sidebar unit trai',
          icon: <PanelLeft className="h-3.5 w-3.5 text-[var(--text-secondary)]" />,
          run: onToggleSidebar
        },
        {
          id: 'act-inspector',
          group: 'Hành động nhanh',
          label: 'Đóng / Mở cột Inspector bên phải',
          hint: 'Phím ]',
          searchText: 'inspector phai',
          icon: <PanelRight className="h-3.5 w-3.5 text-[var(--text-secondary)]" />,
          run: onToggleInspector
        }
      );

      actions.unshift(...runActions);

      // Filter tabs
      const filterTabs: Array<[ReviewFilterTab, string, string]> = [
        ['all', 'Lọc: Tất cả vấn đề', '1'],
        ['duplicate', 'Lọc: Trùng lặp (Repo DNA)', '2'],
        ['structure-drift', 'Lọc: Lệch chuẩn (Drift)', '3'],
        ['ast', 'Lọc: Lỗi cứng (AST 100%)', '4'],
        ['ai-security', 'Lọc: AI & Bảo mật', '5']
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

      // Angular units (sorted by priority: findings first, then risk tier & score)
      const RISK_ORDER: Record<string, number> = {
        critical: 0,
        high: 1,
        medium: 2,
        low: 3,
        noise: 4
      };
      const unitItems: CommandItem[] = run.units
        .filter((u) => u.riskTier !== 'noise' && !u.files.every((f) => f.isNoise))
        .slice()
        .sort((a, b) => {
          const aHas = a.findingCounts.total > 0 ? 1 : 0;
          const bHas = b.findingCounts.total > 0 ? 1 : 0;
          if (bHas !== aHas) return bHas - aHas;
          const tierDiff = (RISK_ORDER[a.riskTier] ?? 4) - (RISK_ORDER[b.riskTier] ?? 4);
          if (tierDiff !== 0) return tierDiff;
          if (b.findingCounts.total !== a.findingCounts.total) {
            return b.findingCounts.total - a.findingCounts.total;
          }
          return b.riskScore - a.riskScore;
        })
        .map((u) => ({
          id: `unit-${u.id}`,
          group: 'Nhảy tới Nhóm code',
          label: u.name,
          hint: `${u.featureCluster} · ${RISK_META[u.riskTier].label} · ${u.findingCounts.total} lỗi`,
          searchText: [u.basePath, ...u.files.map((f) => f.path)].filter(Boolean).join(' '),
          icon: <FileCode2 className="h-3.5 w-3.5 text-sky-700 dark:text-sky-300" />,
          run: () => onSelectUnit(u.id)
        }));

      if (!q) {
        // Balanced empty-query view: top quick actions + filter tabs + top priority Units
        const quickActions = actions.filter((a) => a.group === 'Hành động nhanh').slice(0, 14);
        const tabItems = actions.filter((a) => a.group === 'Bộ lọc Review');
        return [...quickActions, ...tabItems, ...unitItems.slice(0, 10)];
      }

      actions.push(...unitItems);
    }

    if (!q) return actions.slice(0, 26);

    return actions
      .filter(
        (item) =>
          item.label.toLowerCase().includes(q) ||
          (item.hint?.toLowerCase().includes(q) ?? false) ||
          (item.searchText?.toLowerCase().includes(q) ?? false) ||
          item.group.toLowerCase().includes(q)
      )
      .slice(0, 30);
  }, [
    mode,
    run,
    query,
    theme,
    onSelectUnit,
    onJumpToDiffLine,
    onSelectTab,
    onAcceptAllAstHigh,
    selectedCategories,
    activeTabPendingCount,
    onDismissTabPending,
    onOpenBriefing,
    onOpenShortcutsHelp,
    onOpenUiDictionary,
    uiXRayActive,
    onToggleUiXRay,
    onStartTour,
    onOpenRuleStudio,
    onOpenAiBudget,
    onOpenExport,
    onToggleTheme,
    onToggleSidebar,
    onToggleInspector,
    onToggleDiffViewMode,
    onToggleFocusMode,
    zenMode,
    onToggleZenMode,
    onGoHome,
    onOpenArchitectureGraph,
    onOpenVerificationStudio,
    onToggleLiveWatch,
    liveWatchActive,
    onOpenCurrentInEditor,
    editorLabel,
    onOpenCrossExam,
    onOpenPrHealer,
    onOpenAutopilot,
    onOpenTeamMemory,
    onOpenWalkthrough
  ]);

  useEffect(() => {
    setSelectedIdx(0);
  }, [query, mode]);

  useEffect(() => {
    if (!open) return;
    const activeBtn = itemRefs.current[selectedIdx];
    activeBtn?.scrollIntoView({ block: 'nearest' });
    const raf = window.requestAnimationFrame(syncResultsScrollFade);
    return () => window.cancelAnimationFrame(raf);
  }, [selectedIdx, open, items.length, mode]);

  // Global capture-phase Escape listener so Escape ALWAYS closes CommandPalette
  // even when focus leaves the dialog or another popover listener is mounted.
  useEffect(() => {
    if (!open) return;
    const onWindowKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onWindowKeyDown, true);
    return () => window.removeEventListener('keydown', onWindowKeyDown, true);
  }, [open, onClose]);

  const switchMode = (nextMode: CommandPaletteMode) => {
    setMode(nextMode);
    window.requestAnimationFrame(() => inputRef.current?.focus());
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setSelectedIdx((i) => Math.min(Math.max(0, items.length - 1), i + 1));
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
    } else if (e.key === 'Tab' && run) {
      e.preventDefault();
      switchMode(mode === 'all' ? 'diff' : 'all');
    }
  };

  return (
    <MotionModal
      open={open}
      onClose={onClose}
      zIndexClass="z-[60]"
      alignClassName="items-start justify-center pt-[11vh]"
      overlayClassName="bg-black/55 px-4 backdrop-blur-sm"
      ariaLabel={mode === 'diff' ? 'Tìm trong Code Diff' : 'Command Palette'}
      panelClassName="prism-modal w-full max-w-2xl overflow-hidden rounded-2xl"
      onPanelKeyDown={handleKeyDown}
    >
        {/* Mode Switcher + Search Input */}
        <div className="flex flex-col bg-[var(--bg-elevated)]/55">
          {run && (
            <div className="flex items-center justify-between bg-[var(--bg-canvas)]/45 px-3.5 py-1.5">
              <div className="inline-flex rounded-lg bg-[var(--bg-surface-2)] p-0.5 text-[11px]">
                <button
                  type="button"
                  onClick={() => switchMode('all')}
                  className={`relative rounded-md px-2.5 py-0.5 font-medium transition-colors ${
                    mode === 'all'
                      ? 'text-[var(--text-primary)]'
                      : 'text-[var(--text-muted)] hover:text-[var(--text-secondary)]'
                  }`}
                >
                  {mode === 'all' && <SlidingTabIndicator layoutId="cmd-palette-mode" />}
                  <span className="relative z-10">Tất cả</span>
                </button>
                <button
                  type="button"
                  onClick={() => switchMode('diff')}
                  className={`relative inline-flex items-center gap-1 rounded-md px-2.5 py-0.5 font-medium transition-colors ${
                    mode === 'diff'
                      ? 'text-[var(--text-primary)]'
                      : 'text-[var(--text-muted)] hover:text-[var(--text-secondary)]'
                  }`}
                >
                  {mode === 'diff' && <SlidingTabIndicator layoutId="cmd-palette-mode" />}
                  <Code2 className="relative z-10 h-3 w-3 text-cyan-700 dark:text-cyan-300" />
                  <span className="relative z-10">Tìm trong Code Diff</span>
                </button>
              </div>
              <span className="flex items-center gap-1.5 text-[10.5px] text-[var(--text-muted)]">
                <kbd className="rounded bg-[var(--bg-surface-2)] px-1 py-0.5 font-mono text-[9.5px]">
                  Tab
                </kbd>
                <span>để đổi chế độ</span>
                <span>·</span>
                <kbd className="rounded bg-[var(--bg-surface-2)] px-1 py-0.5 font-mono text-[9.5px]">
                  ⌘⇧F
                </kbd>
              </span>
            </div>
          )}

          <div className="flex items-center gap-2.5 px-4 py-3">
            <Search className="h-4 w-4 shrink-0 text-violet-700 dark:text-violet-300" />
            <input
              ref={inputRef}
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={
                mode === 'diff'
                  ? 'Gõ từ khóa tìm trong toàn bộ code diff PR (vd: HttpClient, subscribe, orderStatus)...'
                  : 'Tìm nhóm code, hành động, Tổng quan PR, bộ lọc...'
              }
              className="flex-1 bg-transparent text-sm text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"
            />
            <kbd className="rounded bg-[var(--bg-surface-2)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
              ESC
            </kbd>
          </div>
        </div>

        {/* Results */}
        <div className="relative">
          <div
            ref={resultsListRef}
            onScroll={syncResultsScrollFade}
            className="max-h-[400px] scroll-pb-7 overflow-y-auto px-2 pb-5 pt-2"
          >
            {mode === 'diff' && query.trim().length < 2 ? (
            <div className="py-10 text-center text-xs text-[var(--text-muted)]">
              <p>Nhập ít nhất 2 ký tự để tìm tức thì trên toàn bộ các dòng code diff trong PR này.</p>
              <p className="mt-1 text-[11px] opacity-80">
                Lưu ý: Các file nhiễu (lockfile, generated, format-only, binary) được bỏ qua khỏi kết quả Diff Search.
              </p>
            </div>
          ) : items.length === 0 ? (
            <div className="py-10 text-center text-xs text-[var(--text-muted)]">
              {mode === 'diff'
                ? `Không tìm thấy dòng code diff nào chứa “${query}” (các file nhiễu/lockfile được loại trừ).`
                : `Không tìm thấy lệnh hoặc unit nào khớp “${query}”.`}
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
                      {mode === 'diff' ? ` (${items.length}${items.length === 50 ? '+' : ''})` : ''}
                    </div>
                  )}
                  <button
                    ref={(el) => {
                      itemRefs.current[idx] = el;
                    }}
                    type="button"
                    onMouseEnter={() => setSelectedIdx(idx)}
                    onClick={() => {
                      item.run();
                      onClose();
                    }}
                    className={`flex w-full flex-col gap-1 rounded-xl px-3 py-2 text-left text-xs transition-colors ${
                      active
                        ? 'bg-[var(--bg-active)] text-[var(--text-primary)]'
                        : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]'
                    }`}
                  >
                    <div className="flex w-full items-center justify-between gap-3">
                      <div className="flex min-w-0 items-center gap-2.5">
                        {item.icon}
                        <span
                          className={`truncate font-medium ${
                            mode === 'diff' ? 'font-mono text-[12px]' : 'font-sans text-[12.5px]'
                          }`}
                        >
                          {item.label}
                        </span>
                        {item.usesAi && <AiBadge size="xs" />}
                      </div>
                      {item.hint && (
                        <span className="shrink-0 font-sans text-[11px] font-medium text-[var(--text-muted)]">
                          {item.hint}
                        </span>
                      )}
                    </div>
                    {item.snippet !== undefined && (
                      <div
                        className={`ml-5.5 truncate rounded px-2 py-0.5 font-mono text-[11px] ${
                          item.lineType === 'add'
                            ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                            : item.lineType === 'del'
                              ? 'bg-rose-500/10 text-rose-700 dark:text-rose-300'
                              : 'bg-[var(--bg-code)] text-[var(--text-secondary)]'
                        }`}
                      >
                        {item.lineType === 'add' ? '+ ' : item.lineType === 'del' ? '- ' : '  '}
                        {renderHighlightedSnippet(item.snippet, query.trim())}
                      </div>
                    )}
                  </button>
                </React.Fragment>
              );
            })
          )}
          </div>
          <div
            aria-hidden="true"
            className={`pointer-events-none absolute inset-x-0 bottom-0 h-8 transition-opacity duration-150 ${
              canScrollDown ? 'opacity-100' : 'opacity-0'
            }`}
            style={{
              background:
                'linear-gradient(to top, var(--bg-glass-strong) 18%, transparent 100%)'
            }}
          />
        </div>

        <div className="flex items-center justify-between bg-[var(--bg-elevated)]/65 px-4 py-2 text-[10.5px] text-[var(--text-muted)]">
          <span className="flex items-center gap-1.5">
            <kbd className="rounded bg-[var(--bg-surface-2)] px-1 font-mono text-[9.5px]">↑↓</kbd>
            <span>di chuyển</span>
            <span>·</span>
            <kbd className="rounded bg-[var(--bg-surface-2)] px-1 font-mono text-[9.5px]">Enter</kbd>
            <span>để chọn</span>
            <span>·</span>
            <kbd className="rounded bg-[var(--bg-surface-2)] px-1 font-mono text-[9.5px]">Tab</kbd>
            <span>đổi chế độ</span>
          </span>
          <span className="inline-flex items-center gap-1 font-medium">
            <span>PrismReview</span>
            <kbd className="rounded bg-[var(--bg-surface-2)] px-1 font-mono text-[9.5px]">
              {mode === 'diff' ? '⌘⇧F' : '⌘K'}
            </kbd>
          </span>
        </div>
    </MotionModal>
  );
};
