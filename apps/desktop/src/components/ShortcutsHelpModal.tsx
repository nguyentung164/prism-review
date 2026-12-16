import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  BookOpen,
  BookOpenCheck,
  Check,
  Compass,
  Cpu,
  Dna,
  Eye,
  FlaskConical,
  GitBranch,
  GitPullRequest,
  HelpCircle,
  Keyboard,
  Layers,
  Lightbulb,
  Network,
  Play,
  Plug,
  Radio,
  ScanEye,
  Search,
  ShieldCheck,
  Sparkles,
  Terminal,
  Wallet,
  Wand2,
  X,
  Zap
} from 'lucide-react';
import {
  UI_GUIDE_CATALOG,
  UI_GUIDE_IMPACT_META,
  UI_GUIDE_KIND_META,
  UI_GUIDE_SCREEN_META,
  type UiGuideKind,
  type UiGuideScreen
} from '../data/uiGuideCatalog';
import { UiGuideVisualPreview } from './UiGuideVisualPreview';
import type { VerificationStudioTab } from './VerificationStudioModal';

export type GuideHubTab = 'quickstart' | 'dictionary' | 'features' | 'shortcuts';

export type GuideHubDemoTarget =
  | 'archify'
  | 'verification-e2e'
  | 'verification-heal'
  | 'verification-visual'
  | 'export';

export interface ShortcutsHelpModalProps {
  open: boolean;
  onClose: () => void;
  initialTab?: GuideHubTab;
  initialDictionaryQuery?: string;
  hasActiveRun?: boolean;
  detailedHintsEnabled?: boolean;
  onToggleDetailedHints?: () => void;
  onStartXRay?: () => void;
  onStartTour?: () => void;
  onStartDemo?: (openAfterDemo?: GuideHubDemoTarget) => void;
  onGoHome?: () => void;
  onOpenCommandPalette?: () => void;
  onOpenArchitectureGraph?: () => void;
  onOpenVerificationStudio?: (tab?: VerificationStudioTab) => void;
  onOpenRuleStudio?: () => void;
  onOpenAiBudget?: () => void;
  onOpenExportModal?: () => void;
}

interface QuickStepItem {
  id: string;
  stepNo: string;
  title: string;
  shortLabel: string;
  summary: string;
  highlights: string[];
  tip: string;
  keys?: string[];
  accentBg: string;
  accentText: string;
  icon: React.ReactNode;
  actionId: 'demo-or-home' | 'tour-cockpit' | 'palette' | 'archify' | 'verification' | 'rules';
}

type EngineModeId = 'ast' | 'single-ai' | 'dual-ai';

const ENGINE_MODES: Array<{
  id: EngineModeId;
  label: string;
  badge: string;
  dotClass: string;
  activeClass: string;
  detail: string;
}> = [
  {
    id: 'ast',
    label: 'AST Only',
    badge: '~0.5s · 0 token',
    dotClass: 'bg-emerald-500',
    activeClass:
      'bg-emerald-500/12 text-emerald-800 ring-1 ring-emerald-500/30 dark:bg-emerald-500/14 dark:text-emerald-300 dark:ring-emerald-400/35',
    detail:
      'Dùng mặc định cho mọi PR: quét AST, Rust ast-grep, tsc, Repo DNA trùng lặp, Drift và Archify chính xác 100%, không cần mạng.'
  },
  {
    id: 'single-ai',
    label: 'Claude / Codex Sub',
    badge: 'Soi sâu logic',
    dotClass: 'bg-amber-500',
    activeClass:
      'bg-amber-500/12 text-amber-800 ring-1 ring-amber-500/30 dark:bg-amber-500/14 dark:text-amber-300 dark:ring-amber-400/35',
    detail:
      'Tận dụng chính gói CLI sẵn trên máy. Khuyên chạy AST trước rồi bấm “Soi AI từng Unit” cho các component rủi ro cao.'
  },
  {
    id: 'dual-ai',
    label: 'Cả 2 AI',
    badge: 'Đối chiếu chéo',
    dotClass: 'bg-violet-500',
    activeClass:
      'bg-violet-500/12 text-violet-800 ring-1 ring-violet-500/30 dark:bg-violet-500/14 dark:text-violet-300 dark:ring-violet-400/35',
    detail:
      'Dành cho PR thanh toán, bảo mật hoặc refactor lõi — Claude và Codex đối chiếu chéo, tự gộp lỗi trùng thành 1 danh sách gọn.'
  }
];

function renderInlineCode(text: string): React.ReactNode {
  const parts = text.split(/(`[^`]+`)/g);
  if (parts.length === 1) return text;
  return parts.map((part, idx) => {
    if (part.startsWith('`') && part.endsWith('`') && part.length > 2) {
      return (
        <code
          key={idx}
          className="mx-0.5 rounded-md bg-[var(--bg-surface-2)] px-1.5 py-0.5 font-mono text-[11px] font-semibold text-[var(--text-primary)]"
        >
          {part.slice(1, -1)}
        </code>
      );
    }
    return <React.Fragment key={idx}>{part}</React.Fragment>;
  });
}

type FeatureCategory = 'all' | 'analysis' | 'architecture' | 'testing' | 'automation';

interface FeatureGuideItem {
  id: string;
  category: Exclude<FeatureCategory, 'all'>;
  title: string;
  tag: string;
  accentBg: string;
  accentText: string;
  icon: React.ReactNode;
  problem: string;
  howTo: string;
  shortcutOrCmd?: string;
  actionLabel?: string;
  actionId?:
    | 'archify'
    | 'verification-e2e'
    | 'verification-heal'
    | 'verification-visual'
    | 'verification-mcp'
    | 'rules'
    | 'ai-budget'
    | 'export'
    | 'palette'
    | 'tour';
}

const SHORTCUTS: Array<{ keys: string[]; label: string; group: 'nav' | 'triage' | 'studio' }> = [
  { keys: ['j', 'k'], label: 'Chuyển nhanh sang Nhóm (Unit) tiếp theo / trước đó', group: 'nav' },
  {
    keys: ['n', 'p'],
    label: 'Nhảy tới lỗi tiếp theo / trước đó (tự chuyển file/nhóm)',
    group: 'nav'
  },
  {
    keys: ['a', 'd'],
    label: 'Chấp nhận / Bỏ qua thẻ lỗi đang chọn (có Hoàn tác 5s)',
    group: 'triage'
  },
  {
    keys: ['v'],
    label: 'Đánh dấu hoặc bỏ đánh dấu “Đã xem” cho nhóm hiện tại',
    group: 'triage'
  },
  { keys: ['c'], label: 'Ẩn / Hiện nhanh toàn bộ thẻ lỗi để đọc code thuần', group: 'triage' },
  { keys: ['1', '–', '5'], label: 'Lọc nhanh theo Loại lỗi (Tất cả → AI & Bảo mật)', group: 'triage' },
  { keys: ['G'], label: 'Mở Sơ đồ Kiến trúc & Blast Radius (Archify Pro)', group: 'studio' },
  {
    keys: ['T'],
    label: 'Mở Trung tâm Xác minh Runtime (TestSprite, Autify, Visual Diff & MCP)',
    group: 'studio'
  },
  {
    keys: ['Phím O'],
    label: 'Mở lỗi / file hiện tại trực tiếp trong Editor (Cursor / VS Code / Zed)',
    group: 'studio'
  },
  { keys: ['[', ']'], label: 'Thu gọn / Mở rộng Sidebar trái & Inspector phải', group: 'nav' },
  { keys: ['Z'], label: 'Bật / tắt Chế độ tập trung Zen (đọc diff toàn màn hình)', group: 'nav' },
  { keys: ['⌘', 'K'], label: 'Mở bảng lệnh nhanh & nhảy tới bất kỳ Unit nào', group: 'nav' },
  {
    keys: ['⌘', '⇧', 'F'],
    label: 'Tìm kiếm trực tiếp nội dung code trong toàn bộ Diff PR',
    group: 'nav'
  },
  { keys: ['?'], label: 'Mở Trung tâm Hướng dẫn, Từ điển UI & Phím tắt này', group: 'studio' },
  {
    keys: ['⌘', '⇧', '/'],
    label: 'Bật / tắt Chế độ Soi giao diện (UI X-Ray) để giải thích mọi nút/badge tại chỗ',
    group: 'studio'
  },
  { keys: ['Esc'], label: 'Đóng hộp thoại / thoát chế độ Soi giao diện hoặc bỏ chọn hiện tại', group: 'nav' }
];

const GLOSSARY: Array<{ term: string; badge: string; explanation: string }> = [
  {
    term: 'Nhóm / Triplet',
    badge: 'Cockpit',
    explanation:
      'Gom tự động các file cùng 1 component Angular (.ts, .html, .scss, .spec) thành 1 đơn vị review duy nhất thay vì nhảy rời rạc giữa 100+ file.'
  },
  {
    term: 'Lỗi cứng (AST 100%)',
    badge: 'Tĩnh · 0ms AI',
    explanation:
      'Lỗi phát hiện bằng trình phân tích cú pháp TypeScript/Angular, Rust ast-grep và tsc (như thiếu takeUntilDestroyed, lồng subscribe, sai chữ ký hàm TS2554) — chính xác 100%.'
  },
  {
    term: 'Trùng lặp (Repo DNA)',
    badge: 'Chống trùng lặp',
    explanation:
      'Đối chiếu constant, enum, interface, pipe, validator mới tạo trong PR với toàn bộ code dùng chung sẵn có trong repo để chống AI viết lại cái đã có.'
  },
  {
    term: 'Lệch chuẩn (Drift)',
    badge: 'Golden Pattern',
    explanation:
      'Phát hiện code trong PR trộn lẫn phong cách (ví dụ vừa inject() vừa constructor(), hoặc vừa *ngIf vừa @if) so với chuẩn chủ đạo của dự án.'
  },
  {
    term: 'Blast Radius ngoài PR',
    badge: 'Archify Pro',
    explanation:
      'Tìm mọi file nằm NGOÀI PR nhưng đang import hoặc gọi trực tiếp symbol vừa bị sửa, chỉ rõ vị trí có nguy cơ gãy build hoặc lỗi runtime liên đới.'
  },
  {
    term: 'TestSprite & Autify Self-Healing',
    badge: 'Chromium thật',
    explanation:
      'Tự sinh kịch bản E2E từ diff, chạy song song bằng Chromium trên máy kèm ảnh chụp, đồng thời dò selector .spec bị gãy do đổi data-testid và đề xuất vá 1-click.'
  },
  {
    term: 'Chỉ theo dõi (Rule Studio)',
    badge: 'Thử luật an toàn',
    explanation:
      'Cho rule mới chạy ngầm để đo độ chính xác trước khi Bật thật — không trừ điểm PR và không tự đẩy bình luận lên GitHub.'
  },
  {
    term: 'Live Watch & MCP Server',
    badge: 'Vòng lặp AI',
    explanation:
      'Live Watch tự quét lại Working Tree và nhánh local ngay khi AI/bạn lưu file hoặc commit qua CLI để đếm lỗi giảm real-time; MCP Server cấp 9 tool gốc để Claude Code / Cursor / Codex tự hỏi PrismReview.'
  }
];

const QUICK_STEPS: QuickStepItem[] = [
  {
    id: 'step-1',
    stepNo: '01',
    title: 'Nạp PR, nhánh local hoặc Working Tree',
    shortLabel: 'Nạp PR / Nhánh',
    summary:
      'Quét GitHub PR, so sánh nhánh local hoặc thay đổi chưa commit ngay trên máy.',
    highlights: [
      'Chọn bất kỳ thư mục Git nào — xử lý 100% local, không gửi source code ra ngoài',
      'Mở nhanh PR mẫu tích hợp sẵn để trải nghiệm đầy đủ tính năng trong ~0.5 giây',
      'Tự nhận diện file mới sửa so với vòng review trước (Incremental Re-Review)'
    ],
    tip: 'Đứng trong thư mục dự án ở Terminal, gõ `prism .` để bật thẳng app vào đúng repo.',
    accentBg: 'bg-violet-500/14',
    accentText: 'text-violet-700 dark:text-violet-300',
    icon: <GitPullRequest className="h-4 w-4" />,
    actionId: 'demo-or-home'
  },
  {
    id: 'step-2',
    stepNo: '02',
    title: 'Đọc theo Triplet & Bộ lọc hợp nhất',
    shortLabel: 'Đọc theo Triplet',
    summary:
      'Tự gom file cùng component (.ts, .html, .scss, .spec) thành 1 nhóm logic và thu gọn file nhiễu.',
    highlights: [
      'Lockfile, snapshot và file sinh tự động được gập gọn vào ngăn Nhiễu ở đáy Sidebar',
      'Bấm 1 nút Bộ lọc trên Sidebar để kết hợp Loại lỗi, Mức độ (Crit/High...), Trạng thái và Ẩn đã xem',
      'Dùng phím 1–5 lọc nhanh Loại lỗi và phím j/k để chuyển mượt giữa các nhóm'
    ],
    tip: 'Đổi chế độ Sidebar sang “Trình tự” để đọc theo mạch kiến trúc: Model → Service → UI.',
    keys: ['j', 'k', '1–5'],
    accentBg: 'bg-sky-500/14',
    accentText: 'text-sky-700 dark:text-sky-300',
    icon: <Layers className="h-4 w-4" />,
    actionId: 'tour-cockpit'
  },
  {
    id: 'step-3',
    stepNo: '03',
    title: 'Chấp nhận nhanh a/d, Auto-fix & Soi AI từng Unit',
    shortLabel: 'Chấp nhận & Sửa AI',
    summary:
      'Duyệt thẻ lỗi ngay dưới dòng diff bằng bàn phím, ghi bản vá trực tiếp hoặc gọi AI soi riêng từng Unit.',
    highlights: [
      'Bấm `a` để chấp nhận, `d` để bỏ qua — mọi thao tác đều có Hoàn tác trong 5 giây',
      'Bấm “Áp dụng sửa file” để ghi bản sửa thẳng vào file local kèm nút Hoàn tác 1-click',
      'Gọi Claude/Codex soi sâu riêng 1 Unit rủi ro cao thay vì tốn token quét cả PR'
    ],
    tip: 'Bấm phím `Z` bật Zen Mode đọc code toàn màn hình; bấm `O` nhảy thẳng sang Cursor / VS Code.',
    keys: ['a', 'd', 'Z'],
    accentBg: 'bg-emerald-500/14',
    accentText: 'text-emerald-700 dark:text-emerald-300',
    icon: <ShieldCheck className="h-4 w-4" />,
    actionId: 'palette'
  },
  {
    id: 'step-4',
    stepNo: '04',
    title: 'Soi Sơ đồ Kiến trúc & Blast Radius',
    shortLabel: 'Sơ đồ Kiến trúc',
    summary:
      'Nhìn toàn cảnh luồng phụ thuộc giữa các module và bắt ngay caller ngoài PR bị vỡ chữ ký.',
    highlights: [
      '6 swimlane kiến trúc với mũi tên đỏ cảnh báo caller gãy build (TS2554) và vòng lặp Circular',
      'Lọc nhanh theo Chỉ lỗi, Circular, Blast Radius ngoài PR hoặc Import chéo',
      'Xuất sơ đồ ra ảnh PNG hoặc HTML offline để đính kèm thảo luận cùng team'
    ],
    tip: 'Bấm trực tiếp vào bất kỳ node nào (vd: `BaseApiService`) để spotlight toàn bộ nhánh ảnh hưởng.',
    keys: ['G'],
    accentBg: 'bg-indigo-500/14',
    accentText: 'text-indigo-700 dark:text-indigo-300',
    icon: <Network className="h-4 w-4" />,
    actionId: 'archify'
  },
  {
    id: 'step-5',
    stepNo: '05',
    title: 'Xác minh Runtime: E2E · Autify · Visual Diff',
    shortLabel: 'Xác minh Runtime',
    summary:
      'Kiểm chứng hành vi thực tế bằng Chromium thật trên máy thay vì chỉ đọc diff tĩnh.',
    highlights: [
      'TestSprite tự sinh và chạy song song kịch bản E2E bằng Chrome sẵn có kèm ảnh chụp kết quả',
      'Autify tự tìm selector `.spec` bị gãy khi đổi `data-testid` và đề xuất vá 1-click',
      'Kéo thanh trượt Visual Diff so sánh pixel Trước ↔ Sau và lấy nhanh cấu hình MCP Server'
    ],
    tip: 'Dùng chế độ Chromium Sandbox khi chưa bật dev server — hoặc dán URL localhost để test live.',
    keys: ['T'],
    accentBg: 'bg-cyan-500/14',
    accentText: 'text-cyan-700 dark:text-cyan-300',
    icon: <FlaskConical className="h-4 w-4" />,
    actionId: 'verification'
  },
  {
    id: 'step-6',
    stepNo: '06',
    title: 'Rule Studio, Xuất Review & Live Watch',
    shortLabel: 'Rule & Xuất PR',
    summary:
      'Biến quy ước của team thành rule kiểm tra tự động, xuất review và theo dõi lỗi giảm real-time.',
    highlights: [
      'Nhập quy ước từ `CLAUDE.md` / `REVIEW.md` hoặc mô tả tiếng Việt biên dịch ra Rust ast-grep',
      'Xác nhận kết quả review bằng nút chính. Menu ⋯ có Xuất Review và Copy Fix Prompt.',
      'Bật Live Watch để tự quét lại mỗi khi lưu file và theo dõi số lỗi giảm tức thì'
    ],
    tip: 'Rule mới luôn nên để Chỉ theo dõi trước để kiểm chứng độ chính xác trên PR thật.',
    keys: ['⌘', 'K'],
    accentBg: 'bg-amber-500/14',
    accentText: 'text-amber-700 dark:text-amber-300',
    icon: <BookOpenCheck className="h-4 w-4" />,
    actionId: 'rules'
  }
];

const FEATURE_GUIDE: FeatureGuideItem[] = [
  {
    id: 'repo-dna',
    category: 'analysis',
    title: 'Repo DNA & Chống trùng lặp',
    tag: 'Tab 2 · Deterministic',
    accentBg: 'bg-violet-500/14',
    accentText: 'text-violet-700 dark:text-violet-300',
    icon: <Dna className="h-4 w-4" />,
    problem: 'Code AI sinh ra hay tạo trùng constant, enum, pipe hoặc helper đã có sẵn trong repo.',
    howTo: 'Chuyển nhanh sang Tab 2 (phím 2) để xem đối chiếu song song symbol mới với file gốc sẵn có.',
    shortcutOrCmd: 'Phím 2'
  },
  {
    id: 'drift-ast',
    category: 'analysis',
    title: 'Lỗi cứng AST 100% & Lệch chuẩn Drift',
    tag: 'Tab 3–4 · TypeScript + ast-grep',
    accentBg: 'bg-rose-500/14',
    accentText: 'text-rose-700 dark:text-rose-300',
    icon: <ShieldCheck className="h-4 w-4" />,
    problem: 'Bắt ngay rò rỉ RxJS, lỗi biên dịch tsc, trộn inject()/constructor() không cần tốn token AI.',
    howTo: 'Bấm “Chấp nhận lỗi tĩnh Crit/High” ở thanh tóm tắt trên cùng để duyệt loạt lỗi chắc chắn 100%.',
    shortcutOrCmd: 'Phím 3 / 4'
  },
  {
    id: 'semantic-diff',
    category: 'analysis',
    title: 'Semantic Diff, Focus & Zen Mode',
    tag: 'Đọc code tốc độ cao',
    accentBg: 'bg-sky-500/14',
    accentText: 'text-sky-700 dark:text-sky-300',
    icon: <Eye className="h-4 w-4" />,
    problem: 'PR lớn trộn lẫn thay đổi format/di chuyển hàm làm loãng lỗi logic thật sự.',
    howTo: 'Tự gộp block di chuyển & hunk chỉ đổi format; bật Focus để ẩn hunk sạch, bấm Z cho Zen Mode.',
    shortcutOrCmd: 'Phím Z · c'
  },
  {
    id: 'archify-pro',
    category: 'architecture',
    title: 'Archify Studio · Kiến trúc & Blast Radius',
    tag: '6 Swimlane · Blast Radius · PNG/HTML',
    accentBg: 'bg-indigo-500/14',
    accentText: 'text-indigo-700 dark:text-indigo-300',
    icon: <Network className="h-4 w-4" />,
    problem: 'Đọc từng file khó thấy tác động dây chuyền sang các module ngoài PR và vòng lặp phụ thuộc.',
    howTo: 'Bấm phím G, chọn node để spotlight đường đi upstream/downstream, xuất ảnh PNG hoặc HTML offline.',
    shortcutOrCmd: 'Phím G',
    actionLabel: 'Mở Archify',
    actionId: 'archify'
  },
  {
    id: 'testsprite-e2e',
    category: 'testing',
    title: 'TestSprite · Kiểm thử E2E Chromium thật',
    tag: 'Song song 4 luồng · Zero-download',
    accentBg: 'bg-emerald-500/14',
    accentText: 'text-emerald-700 dark:text-emerald-300',
    icon: <FlaskConical className="h-4 w-4" />,
    problem: 'Code sạch kiểm tra tĩnh nhưng chạy lên trình duyệt vẫn có thể lỗi runtime, vỡ API contract hoặc console error.',
    howTo: 'Bấm T → bấm “Chạy kiểm thử” (dùng luôn Chrome có sẵn trên máy) để xem ảnh chụp + phân tích nguyên nhân gốc.',
    shortcutOrCmd: 'Phím T',
    actionLabel: 'Mở TestSprite',
    actionId: 'verification-e2e'
  },
  {
    id: 'autify-heal',
    category: 'testing',
    title: 'Autify Self-Healing Selector',
    tag: 'Vá .spec.ts 1-click có Undo',
    accentBg: 'bg-amber-500/14',
    accentText: 'text-amber-700 dark:text-amber-300',
    icon: <Wand2 className="h-4 w-4" />,
    problem: 'PR đổi data-testid hoặc text nút bấm làm hỏng hàng loạt file kiểm thử E2E mà reviewer dễ bỏ sót.',
    howTo: 'Badge đỏ trên nút “Kiểm thử AI” và nút “Labs (2)” báo ngay số selector gãy; mở Tự chữa Selector để áp dụng vá tự động.',
    shortcutOrCmd: 'Phím T → Labs (2)',
    actionLabel: 'Mở Tự chữa',
    actionId: 'verification-heal'
  },
  {
    id: 'visual-diff',
    category: 'testing',
    title: 'Visual Diff · So sánh Pixel Trước ↔ Sau',
    tag: 'Pixelmatch 60 FPS Split-Slider',
    accentBg: 'bg-fuchsia-500/14',
    accentText: 'text-fuchsia-700 dark:text-fuchsia-300',
    icon: <Zap className="h-4 w-4" />,
    problem: 'Thay đổi CSS/layout nhỏ dễ làm lệch giao diện mà đọc diff code thuần không thể hình dung.',
    howTo: 'Mở tab Visual Diff trong mục Labs (2) của Trung tâm Xác minh, kéo thanh trượt giữa hoặc bật bản đồ nhiệt Pixel Diff.',
    shortcutOrCmd: 'Phím T → Labs (2)',
    actionLabel: 'Mở Visual Diff',
    actionId: 'verification-visual'
  },
  {
    id: 'rule-studio',
    category: 'automation',
    title: 'Rule Studio · Tiếng Việt → Rust ast-grep',
    tag: 'Auto-Discover CLAUDE.md / REVIEW.md',
    accentBg: 'bg-violet-500/14',
    accentText: 'text-violet-700 dark:text-violet-300',
    icon: <BookOpenCheck className="h-4 w-4" />,
    problem: 'Mỗi team có quy ước riêng nhưng viết rule ESLint/AST thủ công quá mất công và dễ sinh false positive.',
    howTo: 'Bấm Import từ CLAUDE.md/REVIEW.md, hoặc gõ mô tả tiếng Việt → Chạy thử trên PR hiện tại → lưu ở chế độ Chỉ theo dõi.',
    shortcutOrCmd: 'Menu ⚙ → Rule Studio',
    actionLabel: 'Mở Rule Studio',
    actionId: 'rules'
  },
  {
    id: 'live-watch',
    category: 'automation',
    title: 'Live Watch & Xuất Review (GitHub / AI Prompt)',
    tag: 'Vòng lặp khép kín cùng AI Agent',
    accentBg: 'bg-emerald-500/14',
    accentText: 'text-emerald-700 dark:text-emerald-300',
    icon: <Radio className="h-4 w-4" />,
    problem: 'Sau khi giao AI sửa lỗi, reviewer phải tự quét lại thủ công từng vòng để biết lỗi nào đã hết.',
    howTo: 'Xuất Fix Prompt cho Claude/Codex hoặc đẩy lên GitHub PR, sau đó bật Live Watch trên TitleBar để theo dõi tự động.',
    shortcutOrCmd: 'TitleBar → Live Watch',
    actionLabel: 'Mở Xuất Review',
    actionId: 'export'
  },
  {
    id: 'mcp-cli',
    category: 'automation',
    title: 'MCP Server (9 Tools) & Terminal CLI',
    tag: 'Claude Code · Cursor · Codex',
    accentBg: 'bg-cyan-500/14',
    accentText: 'text-cyan-700 dark:text-cyan-300',
    icon: <Plug className="h-4 w-4" />,
    problem: 'Muốn AI Agent trong IDE tự chạy PrismReview trước khi báo xong việc hoặc tự kiểm tra Blast Radius.',
    howTo: 'Vào tab MCP Server copy JSON cấu hình dán vào Claude/Cursor/Codex, hoặc dùng CLI `prism .` từ terminal.',
    shortcutOrCmd: 'prism . · prism mcp',
    actionLabel: 'Lấy Config MCP',
    actionId: 'verification-mcp'
  },
  {
    id: 'ai-budget',
    category: 'automation',
    title: 'Quản lý Hạn mức & Tối ưu Chi phí AI (4 lớp)',
    tag: 'Token · USD/VNĐ · SQLite Unit Cache',
    accentBg: 'bg-emerald-500/14',
    accentText: 'text-emerald-700 dark:text-emerald-300',
    icon: <Wallet className="h-4 w-4" />,
    problem: 'Chạy AI review liên tục trên PR lớn dễ đốt token ngoài kiểm soát hoặc lặp lại chi phí khi re-scan.',
    howTo: 'Đặt trần tháng/PR/ngày, chọn hành động tự chuyển AST Only khi chạm ngưỡng và bật 4 lớp tối ưu tiết kiệm 60–85% token.',
    shortcutOrCmd: 'TitleBar → Hạn mức AI',
    actionLabel: 'Mở Hạn mức AI',
    actionId: 'ai-budget'
  }
];

const FEATURE_CATEGORIES: Array<{ id: FeatureCategory; label: string }> = [
  { id: 'all', label: `Tất cả (${FEATURE_GUIDE.length})` },
  { id: 'analysis', label: 'Phân tích & Diff' },
  { id: 'architecture', label: 'Kiến trúc' },
  { id: 'testing', label: 'Kiểm thử & Visual' },
  { id: 'automation', label: 'Rule · Watch · AI · MCP' }
];

export const ShortcutsHelpModal: React.FC<ShortcutsHelpModalProps> = ({
  open,
  onClose,
  initialTab = 'quickstart',
  initialDictionaryQuery = '',
  hasActiveRun = false,
  detailedHintsEnabled = true,
  onToggleDetailedHints,
  onStartXRay,
  onStartTour,
  onStartDemo,
  onGoHome,
  onOpenCommandPalette,
  onOpenArchitectureGraph,
  onOpenVerificationStudio,
  onOpenRuleStudio,
  onOpenAiBudget,
  onOpenExportModal
}) => {
  const [activeTab, setActiveTab] = useState<GuideHubTab>(initialTab);
  const [selectedStepId, setSelectedStepId] = useState<string>('step-1');
  const [selectedEngine, setSelectedEngine] = useState<EngineModeId>('ast');
  const [featureCat, setFeatureCat] = useState<FeatureCategory>('all');
  const [shortcutQuery, setShortcutQuery] = useState('');
  const [dictQuery, setDictQuery] = useState(initialDictionaryQuery);
  const [dictScreen, setDictScreen] = useState<'all' | UiGuideScreen>('all');
  const [dictKind, setDictKind] = useState<'all' | UiGuideKind>('all');
  const [canScrollGlossaryDown, setCanScrollGlossaryDown] = useState(false);
  const glossaryListRef = useRef<HTMLDivElement | null>(null);

  const syncGlossaryScrollFade = useCallback(() => {
    const el = glossaryListRef.current;
    if (!el) {
      setCanScrollGlossaryDown(false);
      return;
    }
    const remaining = el.scrollHeight - el.scrollTop - el.clientHeight;
    setCanScrollGlossaryDown(remaining > 6);
  }, []);

  useEffect(() => {
    if (open) {
      setActiveTab(initialTab);
      setShortcutQuery('');
      setDictQuery(initialDictionaryQuery);
      setDictScreen('all');
      setDictKind('all');
    }
  }, [open, initialTab, initialDictionaryQuery]);

  // Keyboard navigation on Lộ trình tab (←/→/↑/↓ and 1-6)
  useEffect(() => {
    if (!open || activeTab !== 'quickstart') return;
    const handleKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;

      const curIdx = QUICK_STEPS.findIndex((s) => s.id === selectedStepId);
      if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
        event.preventDefault();
        const nextIdx = (curIdx + 1) % QUICK_STEPS.length;
        setSelectedStepId(QUICK_STEPS[nextIdx].id);
      } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
        event.preventDefault();
        const prevIdx = (curIdx - 1 + QUICK_STEPS.length) % QUICK_STEPS.length;
        setSelectedStepId(QUICK_STEPS[prevIdx].id);
      } else if (event.key >= '1' && event.key <= '6') {
        const idx = Number(event.key) - 1;
        if (QUICK_STEPS[idx]) {
          event.preventDefault();
          setSelectedStepId(QUICK_STEPS[idx].id);
        }
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [open, activeTab, selectedStepId]);

  const filteredDictionary = useMemo(() => {
    const q = dictQuery.trim().toLowerCase();
    const matched = UI_GUIDE_CATALOG.filter((entry) => {
      if (dictScreen !== 'all' && entry.screen !== dictScreen) return false;
      if (dictKind !== 'all' && entry.kind !== dictKind) return false;
      if (!q) return true;
      return (
        entry.title.toLowerCase().includes(q) ||
        entry.meaning.toLowerCase().includes(q) ||
        entry.onClickResult.toLowerCase().includes(q) ||
        (entry.shortcut?.toLowerCase().includes(q) ?? false) ||
        (entry.keywords?.some((kw) => kw.toLowerCase().includes(q)) ?? false) ||
        UI_GUIDE_SCREEN_META[entry.screen].label.toLowerCase().includes(q)
      );
    });
    if (!q) return matched;
    const score = (entry: (typeof UI_GUIDE_CATALOG)[number]) => {
      let s = 0;
      if (entry.title.toLowerCase().includes(q)) s += 100;
      if (entry.keywords?.some((kw) => kw.toLowerCase().includes(q))) s += 45;
      if (entry.shortcut?.toLowerCase().includes(q)) s += 30;
      if (entry.meaning.toLowerCase().includes(q)) s += 12;
      if (entry.onClickResult.toLowerCase().includes(q)) s += 8;
      return s;
    };
    return [...matched].sort((a, b) => score(b) - score(a));
  }, [dictQuery, dictScreen, dictKind]);

  const filteredFeatures = useMemo(() => {
    if (featureCat === 'all') return FEATURE_GUIDE;
    return FEATURE_GUIDE.filter((item) => item.category === featureCat);
  }, [featureCat]);

  const filteredShortcuts = useMemo(() => {
    const q = shortcutQuery.trim().toLowerCase();
    if (!q) return SHORTCUTS;
    return SHORTCUTS.filter(
      (sc) =>
        sc.label.toLowerCase().includes(q) || sc.keys.some((k) => k.toLowerCase().includes(q))
    );
  }, [shortcutQuery]);

  const filteredGlossary = useMemo(() => {
    const q = shortcutQuery.trim().toLowerCase();
    if (!q) return GLOSSARY;
    return GLOSSARY.filter(
      (g) =>
        g.term.toLowerCase().includes(q) ||
        g.explanation.toLowerCase().includes(q) ||
        g.badge.toLowerCase().includes(q)
    );
  }, [shortcutQuery]);

  useEffect(() => {
    if (!open || activeTab !== 'shortcuts') {
      setCanScrollGlossaryDown(false);
      return;
    }
    const raf = window.requestAnimationFrame(syncGlossaryScrollFade);
    const el = glossaryListRef.current;
    let ro: ResizeObserver | null = null;
    if (el && typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(syncGlossaryScrollFade);
      ro.observe(el);
    }
    window.addEventListener('resize', syncGlossaryScrollFade);
    return () => {
      window.cancelAnimationFrame(raf);
      ro?.disconnect();
      window.removeEventListener('resize', syncGlossaryScrollFade);
    };
  }, [open, activeTab, filteredGlossary.length, syncGlossaryScrollFade]);

  if (!open) return null;

  const runQuickAction = (actionId: QuickStepItem['actionId']) => {
    onClose();
    if (actionId === 'demo-or-home') {
      if (hasActiveRun) onGoHome?.();
      else onStartDemo?.();
      return;
    }
    if (actionId === 'tour-cockpit') {
      onStartTour?.();
      return;
    }
    if (actionId === 'palette') {
      onOpenCommandPalette?.();
      return;
    }
    if (actionId === 'archify') {
      if (hasActiveRun) onOpenArchitectureGraph?.();
      else onStartDemo?.('archify');
      return;
    }
    if (actionId === 'verification') {
      if (hasActiveRun) onOpenVerificationStudio?.('e2e');
      else onStartDemo?.('verification-e2e');
      return;
    }
    if (actionId === 'rules') {
      onOpenRuleStudio?.();
    }
  };

  const runFeatureAction = (actionId?: FeatureGuideItem['actionId']) => {
    if (!actionId) return;
    onClose();
    switch (actionId) {
      case 'archify':
        if (hasActiveRun) onOpenArchitectureGraph?.();
        else onStartDemo?.('archify');
        break;
      case 'verification-e2e':
        if (hasActiveRun) onOpenVerificationStudio?.('e2e');
        else onStartDemo?.('verification-e2e');
        break;
      case 'verification-heal':
        if (hasActiveRun) onOpenVerificationStudio?.('self-healing');
        else onStartDemo?.('verification-heal');
        break;
      case 'verification-visual':
        if (hasActiveRun) onOpenVerificationStudio?.('visual-diff');
        else onStartDemo?.('verification-visual');
        break;
      case 'verification-mcp':
        onOpenVerificationStudio?.('mcp');
        break;
      case 'rules':
        onOpenRuleStudio?.();
        break;
      case 'ai-budget':
        onOpenAiBudget?.();
        break;
      case 'export':
        if (hasActiveRun) onOpenExportModal?.();
        else onStartDemo?.('export');
        break;
      case 'palette':
        onOpenCommandPalette?.();
        break;
      case 'tour':
        onStartTour?.();
        break;
    }
  };

  const getFeatureActionLabel = (feat: FeatureGuideItem) => {
    if (!feat.actionLabel) return '';
    if (hasActiveRun) return feat.actionLabel;
    switch (feat.actionId) {
      case 'archify':
        return 'Mở PR mẫu → Archify';
      case 'verification-e2e':
        return 'Mở PR mẫu → TestSprite';
      case 'verification-heal':
        return 'Mở PR mẫu → Tự chữa';
      case 'verification-visual':
        return 'Mở PR mẫu → Visual Diff';
      case 'export':
        return 'Mở PR mẫu → Xuất Review';
      default:
        return feat.actionLabel;
    }
  };

  const getQuickActionLabel = (actionId: QuickStepItem['actionId']) => {
    switch (actionId) {
      case 'demo-or-home':
        return hasActiveRun ? 'Về màn hình chính' : 'Mở PR mẫu';
      case 'tour-cockpit':
        return 'Chạy Tour 6 bước';
      case 'palette':
        return 'Mở bảng lệnh ⌘K';
      case 'archify':
        return hasActiveRun ? 'Mở Sơ đồ Archify' : 'Xem Archify trên PR mẫu';
      case 'verification':
        return hasActiveRun ? 'Mở Trung tâm Kiểm thử' : 'Thử Kiểm thử trên PR mẫu';
      case 'rules':
        return 'Mở Rule Studio';
    }
  };

  const selectedStepIndex = Math.max(
    0,
    QUICK_STEPS.findIndex((s) => s.id === selectedStepId)
  );
  const activeStep = QUICK_STEPS[selectedStepIndex] ?? QUICK_STEPS[0];
  const activeEngine = ENGINE_MODES.find((e) => e.id === selectedEngine) ?? ENGINE_MODES[0];

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
      onClick={onClose}
    >
      <div
        className="prism-modal animate-fade-slide-up flex h-[84vh] max-h-[760px] w-full max-w-[960px] flex-col overflow-hidden rounded-2xl"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label="Trung tâm Hướng dẫn PrismReview"
      >
        {/* Clean Minimal Header */}
        <div className="flex flex-wrap items-center justify-between gap-2.5 bg-[var(--bg-elevated)]/80 px-5 py-3">
          <div className="flex min-w-0 items-center gap-2.5">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-violet-500/20 via-indigo-500/18 to-cyan-500/20 text-violet-700 dark:text-violet-300">
              <Compass className="h-4 w-4" />
            </div>
            <h2 className="truncate text-[14px] font-semibold tracking-tight text-[var(--text-primary)]">
              Hướng dẫn PrismReview
            </h2>
          </div>

          {/* 4-Tab Tonal Segmented Pill */}
          <div className="flex shrink-0 flex-wrap items-center gap-0.5 rounded-xl bg-[var(--bg-canvas)]/75 p-1">
            {(
              [
                {
                  id: 'quickstart' as const,
                  label: 'Lộ trình',
                  icon: <Sparkles className="h-3.5 w-3.5" />
                },
                {
                  id: 'dictionary' as const,
                  label: 'Từ điển UI',
                  icon: <ScanEye className="h-3.5 w-3.5" />
                },
                {
                  id: 'features' as const,
                  label: 'Tính năng',
                  icon: <BookOpen className="h-3.5 w-3.5" />
                },
                {
                  id: 'shortcuts' as const,
                  label: 'Phím tắt',
                  icon: <Keyboard className="h-3.5 w-3.5" />
                }
              ] as const
            ).map((tab) => {
              const active = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setActiveTab(tab.id)}
                  className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[11.5px] font-medium transition-colors ${
                    active
                      ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs'
                      : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  <span className={active ? 'text-violet-700 dark:text-violet-300' : 'opacity-70'}>
                    {tab.icon}
                  </span>
                  <span className="whitespace-nowrap">{tab.label}</span>
                </button>
              );
            })}
          </div>

          {/* Right: Launch Interactive Tour CTA + Close */}
          <div className="flex shrink-0 items-center gap-1.5">
            {onStartTour && (
              <button
                type="button"
                onClick={() => {
                  onClose();
                  onStartTour();
                }}
                className="inline-flex h-8 items-center gap-1.5 rounded-xl bg-violet-500/16 px-3 text-[11.5px] font-semibold text-violet-700 transition-colors hover:bg-violet-500/24 dark:text-violet-200"
              >
                <Play className="h-3 w-3 fill-current" />
                <span className="whitespace-nowrap">Tour 6 bước</span>
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              aria-label="Đóng hướng dẫn"
              className="flex h-8 w-8 items-center justify-center rounded-lg text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Body Content */}
        <div
          className={`min-h-0 flex-1 px-5 py-4 ${
            activeTab === 'shortcuts' || activeTab === 'quickstart'
              ? 'flex flex-col overflow-y-auto md:overflow-hidden'
              : 'overflow-y-auto'
          }`}
        >
          {/* TAB 1: Interactive 6-Step Spotlight Workflow */}
          {activeTab === 'quickstart' && (
            <div className="flex min-h-0 flex-1 flex-col gap-3.5">
              {/* Main Master-Detail Area */}
              <div className="grid min-h-0 flex-1 grid-cols-1 gap-4 md:grid-cols-[260px_minmax(0,1fr)]">
                {/* Left Column: Clean 6-Step Journey Rail */}
                <nav
                  aria-label="Các bước quy trình review"
                  className="flex flex-col gap-1 overflow-y-auto rounded-2xl bg-[var(--bg-canvas)]/55 p-2"
                >
                  <div className="flex items-center justify-between px-2 pb-1.5 pt-0.5">
                    <span className="text-[10.5px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                      Quy trình 6 bước
                    </span>
                    <span className="font-mono text-[10px] text-[var(--text-muted)] tabular-nums">
                      {selectedStepIndex + 1}/6
                    </span>
                  </div>
                  {QUICK_STEPS.map((st, idx) => {
                    const isSelected = st.id === activeStep.id;
                    return (
                      <button
                        key={st.id}
                        type="button"
                        aria-current={isSelected ? 'step' : undefined}
                        onClick={() => setSelectedStepId(st.id)}
                        className={`group flex w-full items-center justify-between gap-2.5 rounded-xl px-2.5 py-2.5 text-left transition-all duration-150 ${
                          isSelected
                            ? 'bg-white ring-1 ring-inset ring-indigo-500/35 shadow-[0_6px_18px_-8px_rgba(79,70,229,0.22),0_1px_4px_-1px_rgba(15,23,42,0.06)] dark:bg-[#191d2c] dark:ring-indigo-400/40 dark:shadow-[0_8px_22px_-8px_rgba(0,0,0,0.65)]'
                            : 'hover:bg-[var(--bg-hover)]'
                        }`}
                      >
                        <div className="flex min-w-0 items-center gap-2.5">
                          <span
                            className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-lg font-mono text-[11px] font-bold transition-colors ${
                              isSelected
                                ? 'bg-violet-600 text-white shadow-xs dark:bg-violet-500'
                                : `${st.accentBg} ${st.accentText}`
                            }`}
                          >
                            {st.stepNo}
                          </span>
                          <div className="min-w-0">
                            <div
                              className={`truncate text-[12px] leading-snug ${
                                isSelected
                                  ? 'font-semibold text-[var(--text-primary)]'
                                  : 'font-medium text-[var(--text-secondary)] group-hover:text-[var(--text-primary)]'
                              }`}
                            >
                              {st.shortLabel}
                            </div>
                            <div className="text-[10px] text-[var(--text-muted)]">
                              Bước {idx + 1}
                            </div>
                          </div>
                        </div>

                        {st.keys && (
                          <kbd
                            className={`shrink-0 rounded-md px-1.5 py-0.5 font-mono text-[9.5px] font-semibold ${
                              isSelected
                                ? 'bg-violet-500/14 text-violet-700 dark:text-violet-300'
                                : 'bg-[var(--bg-surface-2)]/80 text-[var(--text-muted)]'
                            }`}
                          >
                            {st.keys[0]}
                          </kbd>
                        )}
                      </button>
                    );
                  })}
                </nav>

                {/* Right Column: Focused Step Spotlight Stage */}
                <div className="flex min-h-0 flex-col justify-between gap-4 overflow-y-auto rounded-2xl bg-[var(--bg-surface)] p-5 ring-1 ring-slate-900/[0.06] shadow-[0_2px_10px_-4px_rgba(15,23,42,0.08)] dark:bg-[#141724] dark:ring-white/[0.06]">
                  <div className="flex flex-col gap-4">
                    {/* Top Meta + Keys */}
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2.5">
                        <span
                          className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-xl ${activeStep.accentBg} ${activeStep.accentText}`}
                        >
                          {activeStep.icon}
                        </span>
                        <span className="inline-flex items-center rounded-full bg-[var(--bg-surface-2)] px-2.5 py-0.5 font-mono text-[10.5px] font-semibold text-[var(--text-secondary)]">
                          BƯỚC {activeStep.stepNo} / 06
                        </span>
                      </div>

                      {activeStep.keys && (
                        <div className="flex items-center gap-1.5">
                          <span className="text-[10.5px] text-[var(--text-muted)]">Phím nhanh:</span>
                          {activeStep.keys.map((k) => (
                            <kbd
                              key={k}
                              className="rounded-md bg-[var(--bg-surface-2)] px-2 py-0.5 font-mono text-[10.5px] font-semibold text-[var(--text-primary)]"
                            >
                              {k}
                            </kbd>
                          ))}
                        </div>
                      )}
                    </div>

                    {/* Title & Crisp 1-Sentence Summary */}
                    <div>
                      <h3 className="text-[17px] font-semibold tracking-tight text-[var(--text-primary)]">
                        {activeStep.title}
                      </h3>
                      <p className="mt-1.5 text-[13px] leading-relaxed text-[var(--text-secondary)]">
                        {activeStep.summary}
                      </p>
                    </div>

                    {/* 3 Scannable Highlights */}
                    <ul className="flex flex-col gap-2.5">
                      {activeStep.highlights.map((item, idx) => (
                        <li
                          key={idx}
                          className="flex items-start gap-2.5 text-[12.5px] leading-relaxed text-[var(--text-primary)]"
                        >
                          <span
                            className={`mt-1 flex h-4 w-4 shrink-0 items-center justify-center rounded-full ${activeStep.accentBg} ${activeStep.accentText}`}
                          >
                            <Check className="h-2.5 w-2.5 stroke-[3]" />
                          </span>
                          <span className="text-[var(--text-secondary)]">
                            {renderInlineCode(item)}
                          </span>
                        </li>
                      ))}
                    </ul>

                    {/* Clean Pro Tip Callout */}
                    <div className="flex items-start gap-2.5 rounded-xl bg-[var(--bg-canvas)]/70 px-3.5 py-2.5 text-[12px] leading-relaxed text-[var(--text-secondary)]">
                      <Lightbulb className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
                      <div>
                        <span className="font-semibold text-[var(--text-primary)]">Mẹo nhanh: </span>
                        {renderInlineCode(activeStep.tip)}
                      </div>
                    </div>
                  </div>

                  {/* Step Action Bar & Prev/Next Controls */}
                  <div className="flex flex-wrap items-center justify-between gap-2 pt-2">
                    <button
                      type="button"
                      onClick={() => runQuickAction(activeStep.actionId)}
                      className="prism-btn-glow inline-flex items-center gap-2 rounded-xl px-4 py-2 text-[12px] font-semibold"
                    >
                      <span>{getQuickActionLabel(activeStep.actionId)}</span>
                      <ArrowRight className="h-3.5 w-3.5" />
                    </button>

                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        disabled={selectedStepIndex === 0}
                        onClick={() =>
                          setSelectedStepId(QUICK_STEPS[Math.max(0, selectedStepIndex - 1)].id)
                        }
                        className="inline-flex items-center gap-1 rounded-xl bg-[var(--bg-surface-2)]/80 px-3 py-1.5 text-[11.5px] font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-surface-2)] hover:text-[var(--text-primary)] disabled:pointer-events-none disabled:opacity-40"
                      >
                        <ArrowLeft className="h-3.5 w-3.5" />
                        <span>Trước</span>
                      </button>
                      <button
                        type="button"
                        disabled={selectedStepIndex === QUICK_STEPS.length - 1}
                        onClick={() =>
                          setSelectedStepId(
                            QUICK_STEPS[Math.min(QUICK_STEPS.length - 1, selectedStepIndex + 1)].id
                          )
                        }
                        className="inline-flex items-center gap-1 rounded-xl bg-[var(--bg-surface-2)]/80 px-3 py-1.5 text-[11.5px] font-medium text-[var(--text-primary)] transition-colors hover:bg-violet-500/16 hover:text-violet-700 disabled:pointer-events-none disabled:opacity-40 dark:hover:text-violet-200"
                      >
                        <span>Tiếp theo</span>
                        <ArrowRight className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                </div>
              </div>

              {/* Compact Interactive Engine Selector Strip */}
              <div className="shrink-0 rounded-2xl bg-[var(--bg-canvas)]/55 px-3.5 py-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 text-[11.5px] font-semibold text-[var(--text-primary)]">
                    <Cpu className="h-3.5 w-3.5 text-cyan-700 dark:text-cyan-300" />
                    <span>Chọn động cơ quét:</span>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {ENGINE_MODES.map((eng) => {
                      const active = eng.id === activeEngine.id;
                      return (
                        <button
                          key={eng.id}
                          type="button"
                          onClick={() => setSelectedEngine(eng.id)}
                          className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-[11px] font-medium transition-all ${
                            active
                              ? eng.activeClass
                              : 'bg-[var(--bg-surface)]/70 text-[var(--text-secondary)] hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)]'
                          }`}
                        >
                          <span className={`h-1.5 w-1.5 rounded-full ${eng.dotClass}`} />
                          <span className="font-semibold">{eng.label}</span>
                          <span className="hidden opacity-75 sm:inline">· {eng.badge}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
                <p className="mt-1.5 text-[11.5px] leading-relaxed text-[var(--text-secondary)]">
                  {activeEngine.detail}
                </p>
              </div>
            </div>
          )}

          {/* TAB 2: Visual UI Dictionary — Buttons, Badges & Icons */}
          {activeTab === 'dictionary' && (
            <div className="flex flex-col gap-3.5">
              {/* Top Interactive Helper Bar: UI X-Ray CTA + Detailed Hover Hints Toggle */}
              <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-2xl bg-violet-500/10 px-4 py-3">
                <div className="flex min-w-0 items-center gap-2.5">
                  <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-violet-500/18 text-violet-700 dark:text-violet-300">
                    <ScanEye className="h-4 w-4" />
                  </div>
                  <div className="min-w-0">
                    <div className="text-xs font-semibold text-[var(--text-primary)]">
                      Muốn xem giải thích trực tiếp ngay trên màn hình đang mở?
                    </div>
                    <p className="text-[11px] text-[var(--text-muted)]">
                      Bật chế độ Soi giao diện để rê chuột hoặc bấm vào bất kỳ nút/badge nào mà không sợ bấm nhầm.
                    </p>
                  </div>
                </div>
                <div className="flex shrink-0 flex-wrap items-center gap-2">
                  {onToggleDetailedHints && (
                    <button
                      type="button"
                      onClick={onToggleDetailedHints}
                      className={`inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-[11px] font-semibold transition-colors ${
                        detailedHintsEnabled
                          ? 'bg-emerald-500/16 text-emerald-800 hover:bg-emerald-500/24 dark:text-emerald-200'
                          : 'bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                      }`}
                    >
                      <span
                        className={`h-1.5 w-1.5 rounded-full ${
                          detailedHintsEnabled ? 'bg-emerald-500' : 'bg-[var(--text-muted)]'
                        }`}
                      />
                      <span>
                        Gợi ý khi rê chuột: {detailedHintsEnabled ? 'Đang bật' : 'Đang tắt'}
                      </span>
                    </button>
                  )}
                  {onStartXRay && (
                    <button
                      type="button"
                      onClick={() => {
                        onClose();
                        onStartXRay();
                      }}
                      className="prism-btn-glow inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-[11px] font-semibold"
                    >
                      <ScanEye className="h-3.5 w-3.5" />
                      <span>Bật Soi giao diện</span>
                      <kbd className="rounded bg-white/15 px-1 py-0 font-mono text-[10px]">
                        ⌘⇧/
                      </kbd>
                    </button>
                  )}
                </div>
              </div>

              {/* Search + Screen & Kind Filters */}
              <div className="flex flex-col gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <div className="relative min-w-[220px] flex-1">
                    <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
                    <input
                      type="text"
                      value={dictQuery}
                      onChange={(e) => setDictQuery(e.target.value)}
                      placeholder="Tìm nút, badge, icon hoặc tác dụng (vd: nhánh lớn, bỏ qua, cô lập, 2/2, shadow, zen)..."
                      className="w-full rounded-xl bg-[var(--bg-surface-2)]/80 py-2 pl-8 pr-8 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:bg-[var(--bg-surface-2)] focus:outline-none"
                    />
                    {dictQuery && (
                      <button
                        type="button"
                        onClick={() => setDictQuery('')}
                        aria-label="Xóa từ khóa tìm kiếm"
                        className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    )}
                  </div>

                  {/* Kind Filter Pills */}
                  <div className="inline-flex items-center gap-1 rounded-xl bg-[var(--bg-canvas)]/70 p-1">
                    {(
                      [
                        ['all', `Tất cả (${UI_GUIDE_CATALOG.length})`],
                        ['button', 'Nút bấm'],
                        ['badge', 'Badge'],
                        ['icon', 'Icon']
                      ] as const
                    ).map(([id, label]) => (
                      <button
                        key={id}
                        type="button"
                        onClick={() => setDictKind(id)}
                        className={`rounded-lg px-2.5 py-1 text-[11px] font-medium transition-colors ${
                          dictKind === id
                            ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs'
                            : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                        }`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>

                {/* Screen Filter Strip */}
                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => setDictScreen('all')}
                    className={`rounded-full px-2.5 py-1 text-[11px] font-medium transition-colors ${
                      dictScreen === 'all'
                        ? 'bg-violet-500/18 text-violet-700 dark:text-violet-200'
                        : 'bg-[var(--bg-surface-2)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    Mọi màn hình
                  </button>
                  {(Object.keys(UI_GUIDE_SCREEN_META) as UiGuideScreen[]).map((screenId) => {
                    const active = dictScreen === screenId;
                    const count = UI_GUIDE_CATALOG.filter((e) => e.screen === screenId).length;
                    return (
                      <button
                        key={screenId}
                        type="button"
                        onClick={() => setDictScreen(screenId)}
                        className={`rounded-full px-2.5 py-1 text-[11px] font-medium transition-colors ${
                          active
                            ? 'bg-violet-500/18 text-violet-700 dark:text-violet-200'
                            : 'bg-[var(--bg-surface-2)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                        }`}
                      >
                        {UI_GUIDE_SCREEN_META[screenId].shortLabel}{' '}
                        <span className="font-mono text-[10px] opacity-75">({count})</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Impact Legend Strip */}
              <div className="flex flex-wrap items-center gap-1.5 rounded-xl bg-[var(--bg-canvas)]/55 px-3 py-2 text-[10.5px] text-[var(--text-muted)]">
                <span className="font-semibold text-[var(--text-secondary)]">Ký hiệu độ an toàn:</span>
                {(
                  [
                    'safe-read',
                    'undoable',
                    'writes-disk',
                    'uses-ai',
                    'github-confirm',
                    'destructive-confirm'
                  ] as const
                ).map((imp) => {
                  const meta = UI_GUIDE_IMPACT_META[imp];
                  return (
                    <span
                      key={imp}
                      title={meta.tooltip}
                      className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${meta.badgeClass}`}
                    >
                      {meta.label}
                    </span>
                  );
                })}
              </div>

              {/* Visual Dictionary Cards Grid */}
              {filteredDictionary.length === 0 ? (
                <div className="rounded-2xl bg-[var(--bg-canvas)]/60 py-10 text-center text-xs text-[var(--text-muted)]">
                  Không tìm thấy nút, badge hoặc icon nào khớp “{dictQuery}”.
                </div>
              ) : (
                <div className="grid grid-cols-1 gap-2.5 md:grid-cols-2">
                  {filteredDictionary.map((entry) => (
                    <div
                      key={entry.id}
                      className="flex flex-col justify-between gap-2 rounded-2xl bg-[var(--bg-canvas)]/70 p-3.5 transition-colors hover:bg-[var(--bg-surface-2)]/70"
                    >
                      <div>
                        {/* Visual live preview + screen + shortcut */}
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <UiGuideVisualPreview variant={entry.previewVariant} />
                          <div className="flex items-center gap-1.5">
                            <span className="rounded-md bg-[var(--bg-surface)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--text-muted)]">
                              {UI_GUIDE_SCREEN_META[entry.screen].shortLabel}
                            </span>
                            {entry.shortcut && (
                              <kbd className="rounded-md bg-[var(--bg-surface-2)] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[var(--text-secondary)]">
                                {entry.shortcut}
                              </kbd>
                            )}
                          </div>
                        </div>

                        <h3 className="mt-2 text-xs font-semibold text-[var(--text-primary)]">
                          {entry.title}
                        </h3>

                        <p className="mt-1 text-[11px] leading-relaxed text-[var(--text-secondary)]">
                          {entry.meaning}
                        </p>

                        <p className="mt-1.5 rounded-xl bg-[var(--bg-surface)]/80 px-2.5 py-1.5 text-[11px] leading-relaxed text-[var(--text-secondary)]">
                          <strong className="font-semibold text-violet-700 dark:text-violet-300">
                            {entry.kind === 'badge' ? '→ Tác dụng: ' : '→ Khi bấm: '}
                          </strong>
                          {entry.onClickResult}
                        </p>
                      </div>

                      <div className="flex flex-wrap items-center justify-between gap-1.5 pt-0.5">
                        <div className="flex flex-wrap items-center gap-1">
                          {entry.impacts.map((imp) => {
                            const meta = UI_GUIDE_IMPACT_META[imp];
                            return (
                              <span
                                key={imp}
                                title={meta.tooltip}
                                className={`rounded-full px-2 py-0.5 text-[9.5px] font-semibold ${meta.badgeClass}`}
                              >
                                {meta.label}
                              </span>
                            );
                          })}
                        </div>
                        <span
                          className={`rounded-md px-1.5 py-0.5 text-[9.5px] font-semibold ${
                            UI_GUIDE_KIND_META[entry.kind].badgeClass
                          }`}
                        >
                          {UI_GUIDE_KIND_META[entry.kind].label}
                        </span>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* TAB 3: Complete Feature Handbook */}
          {activeTab === 'features' && (
            <div className="flex flex-col gap-3.5">
              {/* Category Filter Pills + Terminal Quick Tip */}
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1.5">
                  {FEATURE_CATEGORIES.map((cat) => {
                    const active = featureCat === cat.id;
                    return (
                      <button
                        key={cat.id}
                        type="button"
                        onClick={() => setFeatureCat(cat.id)}
                        className={`rounded-full px-3 py-1 text-xs font-medium transition-colors ${
                          active
                            ? 'bg-violet-500/18 text-violet-700 dark:text-violet-200'
                            : 'bg-[var(--bg-canvas)]/70 text-[var(--text-secondary)] hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)]'
                        }`}
                      >
                        {cat.label}
                      </button>
                    );
                  })}
                </div>
                <div className="inline-flex items-center gap-1.5 rounded-full bg-[var(--bg-canvas)]/70 px-3 py-1 font-mono text-[10.5px] text-[var(--text-muted)]">
                  <Terminal className="h-3 w-3 text-emerald-600 dark:text-emerald-400" />
                  <span>100% Local-first · Không gửi source code lên máy chủ ngoài</span>
                </div>
              </div>

              {/* 2-Column Rich Feature Cards */}
              <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                {filteredFeatures.map((feat) => (
                  <div
                    key={feat.id}
                    className="flex flex-col justify-between gap-2.5 rounded-2xl bg-[var(--bg-canvas)]/65 p-4 transition-colors hover:bg-[var(--bg-surface)]/90"
                  >
                    <div className="flex flex-col gap-2">
                      <div className="flex items-start justify-between gap-2">
                        <div className="flex min-w-0 items-center gap-2.5">
                          <div
                            className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-xl ${feat.accentBg} ${feat.accentText}`}
                          >
                            {feat.icon}
                          </div>
                          <div className="min-w-0">
                            <h3 className="truncate text-[13px] font-semibold text-[var(--text-primary)]">
                              {feat.title}
                            </h3>
                            <div className="truncate font-mono text-[10px] text-[var(--text-muted)]">
                              {feat.tag}
                            </div>
                          </div>
                        </div>

                        {feat.shortcutOrCmd && (
                          <span className="shrink-0 rounded-lg bg-[var(--bg-surface-2)] px-2 py-0.5 font-mono text-[10px] font-semibold text-[var(--text-secondary)]">
                            {feat.shortcutOrCmd}
                          </span>
                        )}
                      </div>

                      <div className="space-y-1.5 text-[11.5px] leading-relaxed">
                        <p className="text-[var(--text-secondary)]">
                          <span className="font-semibold text-[var(--text-primary)]">
                            Giải quyết:{' '}
                          </span>
                          {feat.problem}
                        </p>
                        <p className="text-[var(--text-secondary)]">
                          <span className="font-semibold text-emerald-700 dark:text-emerald-300">
                            Cách dùng:{' '}
                          </span>
                          {renderInlineCode(feat.howTo)}
                        </p>
                      </div>
                    </div>

                    {feat.actionLabel && feat.actionId && (
                      <div className="flex justify-end pt-0.5">
                        <button
                          type="button"
                          onClick={() => runFeatureAction(feat.actionId)}
                          className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] font-semibold text-[var(--text-primary)] shadow-xs transition-colors hover:bg-violet-500/16 hover:text-violet-700 dark:hover:text-violet-200"
                        >
                          <span>{getFeatureActionLabel(feat)}</span>
                          <ArrowRight className="h-3 w-3" />
                        </button>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* TAB 3: Keyboard Shortcuts & Glossary */}
          {activeTab === 'shortcuts' && (
            <div className="flex min-h-0 flex-1 flex-col gap-4">
              {/* Quick Search Filter */}
              <div className="flex shrink-0 items-center gap-2 rounded-xl bg-[var(--bg-canvas)]/70 px-3 py-2">
                <Search className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                <input
                  type="text"
                  value={shortcutQuery}
                  onChange={(e) => setShortcutQuery(e.target.value)}
                  placeholder="Tìm nhanh phím tắt hoặc thuật ngữ (ví dụ: Zen, Archify, Shadow, AST...)"
                  className="w-full bg-transparent text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"
                />
                {shortcutQuery && (
                  <button
                    type="button"
                    onClick={() => setShortcutQuery('')}
                    className="rounded px-1.5 py-0.5 text-[10.5px] text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  >
                    Xóa
                  </button>
                )}
              </div>

              <div className="grid min-h-0 flex-1 grid-cols-1 gap-5 md:grid-cols-2">
                {/* Left Column: Keyboard Shortcuts */}
                <section className="flex min-h-0 flex-col gap-2.5">
                  <div className="flex shrink-0 items-center justify-between">
                    <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
                      <Keyboard className="h-3.5 w-3.5 text-violet-700 dark:text-violet-300" />
                      <span>Phím tắt tăng tốc ({filteredShortcuts.length})</span>
                    </div>
                    <span className="text-[10.5px] text-[var(--text-muted)]">
                      Hỗ trợ toàn Cockpit
                    </span>
                  </div>
                  <div className="min-h-0 flex-1 overflow-y-auto pr-0.5">
                    <div className="flex flex-col gap-0.5 rounded-2xl bg-[var(--bg-canvas)]/60 p-1.5">
                      {filteredShortcuts.length === 0 ? (
                        <div className="px-3 py-6 text-center text-xs text-[var(--text-muted)]">
                          Không có phím tắt nào khớp “{shortcutQuery}”
                        </div>
                      ) : (
                        filteredShortcuts.map((sc, idx) => (
                          <div
                            key={idx}
                            className="flex items-center justify-between gap-3 rounded-xl px-2.5 py-2 text-xs transition-colors hover:bg-[var(--bg-hover)]"
                          >
                            <span className="text-[var(--text-secondary)]">{sc.label}</span>
                            <div className="flex shrink-0 items-center gap-1">
                              {sc.keys.map((k, kIdx) => {
                                const isProportionalPill = k === 'Phím O';
                                return (
                                  <kbd
                                    key={kIdx}
                                    className={`rounded-md bg-[var(--bg-surface-2)] py-0.5 text-[10.5px] font-semibold text-[var(--text-primary)] ${
                                      isProportionalPill
                                        ? 'px-2 font-sans tracking-tight'
                                        : 'px-1.5 font-mono'
                                    }`}
                                  >
                                    {k}
                                  </kbd>
                                );
                              })}
                            </div>
                          </div>
                        ))
                      )}
                    </div>
                  </div>
                </section>

                {/* Right Column: Plain-Vietnamese Glossary */}
                <section className="flex min-h-0 flex-col gap-2.5">
                  <div className="flex shrink-0 items-center justify-between">
                    <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
                      <BookOpen className="h-3.5 w-3.5 text-cyan-700 dark:text-cyan-300" />
                      <span>Thuật ngữ PrismReview ({filteredGlossary.length})</span>
                    </div>
                    <span className="text-[10.5px] text-[var(--text-muted)]">
                      Giải thích dễ hiểu
                    </span>
                  </div>
                  <div className="relative min-h-0 flex-1">
                    <div
                      ref={glossaryListRef}
                      onScroll={syncGlossaryScrollFade}
                      className="flex h-full max-h-[460px] flex-col gap-2 overflow-y-auto pb-7 pr-0.5 md:max-h-none"
                    >
                      {filteredGlossary.length === 0 ? (
                        <div className="rounded-2xl bg-[var(--bg-canvas)]/60 px-3 py-6 text-center text-xs text-[var(--text-muted)]">
                          Không có thuật ngữ nào khớp “{shortcutQuery}”
                        </div>
                      ) : (
                        filteredGlossary.map((item) => (
                          <div
                            key={item.term}
                            className="rounded-2xl bg-[var(--bg-canvas)]/60 px-3.5 py-2.5"
                          >
                            <div className="flex items-center justify-between gap-2">
                              <span className="text-xs font-semibold text-[var(--text-primary)]">
                                {item.term}
                              </span>
                              <span className="rounded-full bg-[var(--bg-surface-2)] px-2 py-0.5 font-mono text-[9.5px] font-medium text-[var(--text-muted)]">
                                {item.badge}
                              </span>
                            </div>
                            <p className="mt-1 text-[11px] leading-relaxed text-[var(--text-secondary)]">
                              {item.explanation}
                            </p>
                          </div>
                        ))
                      )}
                    </div>
                    <div
                      aria-hidden="true"
                      className={`pointer-events-none absolute inset-x-0 bottom-0 h-10 transition-opacity duration-150 ${
                        canScrollGlossaryDown ? 'opacity-100' : 'opacity-0'
                      }`}
                      style={{
                        background:
                          'linear-gradient(to top, var(--bg-glass-strong) 20%, transparent 100%)'
                      }}
                    />
                  </div>
                </section>
              </div>
            </div>
          )}
        </div>

        {/* Clean Minimal Footer Bar */}
        <div className="flex flex-wrap items-center justify-between gap-2 bg-[var(--bg-elevated)]/65 px-5 py-2.5 text-[11px] text-[var(--text-muted)]">
          <div className="flex flex-wrap items-center gap-2">
            <HelpCircle className="h-3.5 w-3.5 text-violet-700 dark:text-violet-300" />
            <span>
              Nhấn{' '}
              <kbd className="rounded bg-[var(--bg-surface-2)] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[var(--text-primary)]">
                ?
              </kbd>{' '}
              để mở lại hướng dẫn
            </span>
            {activeTab === 'quickstart' && (
              <>
                <span className="opacity-40">·</span>
                <span>
                  Dùng{' '}
                  <kbd className="rounded bg-[var(--bg-surface-2)] px-1 py-0.5 font-mono text-[10px] font-semibold text-[var(--text-primary)]">
                    ←
                  </kbd>{' '}
                  <kbd className="rounded bg-[var(--bg-surface-2)] px-1 py-0.5 font-mono text-[10px] font-semibold text-[var(--text-primary)]">
                    →
                  </kbd>{' '}
                  hoặc{' '}
                  <kbd className="rounded bg-[var(--bg-surface-2)] px-1 py-0.5 font-mono text-[10px] font-semibold text-[var(--text-primary)]">
                    1–6
                  </kbd>{' '}
                  để chuyển bước
                </span>
              </>
            )}
          </div>
          <div className="flex items-center gap-2">
            {!hasActiveRun && onStartDemo && activeTab !== 'quickstart' && (
              <button
                type="button"
                onClick={() => {
                  onClose();
                  onStartDemo();
                }}
                className="inline-flex items-center gap-1 rounded-lg bg-violet-500/16 px-2.5 py-1 text-[11px] font-semibold text-violet-700 transition-colors hover:bg-violet-500/24 dark:text-violet-200"
              >
                <GitBranch className="h-3 w-3" />
                Mở PR mẫu
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              className="inline-flex items-center rounded-lg bg-[var(--bg-surface)] px-3 py-1 text-[11px] font-semibold text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-surface-2)]"
            >
              Đóng
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
