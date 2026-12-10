import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowRight,
  BookOpen,
  BookOpenCheck,
  CheckCircle2,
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
  Network,
  Play,
  Plug,
  Radio,
  Search,
  ShieldCheck,
  Sparkles,
  Terminal,
  Wallet,
  Wand2,
  X,
  Zap
} from 'lucide-react';
import type { VerificationStudioTab } from './VerificationStudioModal';

export type GuideHubTab = 'quickstart' | 'features' | 'shortcuts';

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
  hasActiveRun?: boolean;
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
  tip: string;
  keys?: string[];
  accentBg: string;
  accentText: string;
  icon: React.ReactNode;
  actionId: 'demo-or-home' | 'tour-cockpit' | 'palette' | 'archify' | 'verification' | 'rules';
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
  { keys: ['1', '–', '5'], label: 'Chuyển nhanh 5 tab lọc (Tất cả → AI & Thủ công)', group: 'triage' },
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
  { keys: ['?'], label: 'Mở Trung tâm Hướng dẫn, Phím tắt & Thuật ngữ này', group: 'studio' },
  { keys: ['Esc'], label: 'Đóng hộp thoại / popover đang mở hoặc bỏ chọn hiện tại', group: 'nav' }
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
      'Đối chiếu constant, enum, interface, pipe, validator mới tạo trong PR với toàn bộ tài sản dùng chung sẵn có trong repo để chống AI viết lại cái đã có.'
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
    term: 'Shadow Mode (Rule Studio)',
    badge: 'Thử luật an toàn',
    explanation:
      'Chạy thử rule mới viết (tiếng Việt hoặc ast-grep) để đo độ chính xác trước khi bật Enforce — không trừ điểm PR và không tự đẩy bình luận lên GitHub.'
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
    shortLabel: 'Nạp PR',
    summary:
      'Chọn thư mục Git bất kỳ để quét GitHub PR, so sánh nhánh local, thay đổi chưa commit — hoặc mở ngay PR mẫu 129 file chạy xong trong ~0.5 giây.',
    tip: 'Đứng trong thư mục dự án ở Terminal, gõ `prism .` để bật thẳng app vào đúng repo.',
    accentBg: 'bg-violet-500/14',
    accentText: 'text-violet-700 dark:text-violet-300',
    icon: <GitPullRequest className="h-4 w-4" />,
    actionId: 'demo-or-home'
  },
  {
    id: 'step-2',
    stepNo: '02',
    title: 'Đọc theo Triplet & Lọc 5 tab ưu tiên',
    shortLabel: 'Cockpit 3 cột',
    summary:
      '129 file tự thu gọn thành 41 nhóm logic (48 file nhiễu lock/snap tự gập lại). Dùng phím 1–5 lọc theo Trùng lặp, Lệch chuẩn, Lỗi cứng và chuyển nhóm bằng j/k.',
    tip: 'Đổi chế độ nhóm Sidebar sang “Trình tự đọc” để đi từ Kiến trúc → Service → Component.',
    keys: ['j', 'k', '1–5'],
    accentBg: 'bg-sky-500/14',
    accentText: 'text-sky-700 dark:text-sky-300',
    icon: <Layers className="h-4 w-4" />,
    actionId: 'tour-cockpit'
  },
  {
    id: 'step-3',
    stepNo: '03',
    title: 'Chốt nhanh a/d, Auto-fix & Soi AI từng Unit',
    shortLabel: 'Chốt & Sửa',
    summary:
      'Thẻ lỗi nằm ngay dưới dòng diff: bấm a chấp nhận, d bỏ qua (Hoàn tác 5s), bấm “Sửa trực tiếp” để ghi thẳng file local (có Undo) hoặc gọi Claude/Codex soi riêng 1 Unit.',
    tip: 'Bấm phím Z bật Zen Mode để đọc code toàn màn hình; bấm O nhảy thẳng sang Cursor/VS Code.',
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
    shortLabel: 'Archify Pro',
    summary:
      'Nhìn toàn bộ 6 swimlane kiến trúc, các mũi tên đỏ báo caller ngoài PR bị vỡ chữ ký (TS2554) hoặc vòng lặp Circular, xem Luồng Sequence và đối chiếu Trước ↔ Sau PR.',
    tip: 'Bấm trực tiếp vào 1 node (như BaseApiService) để spotlight toàn bộ nhánh ảnh hưởng.',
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
    shortLabel: 'Kiểm thử AI',
    summary:
      'Chạy 6 kịch bản E2E song song bằng Chromium thật (~2 giây), Autify tự tìm & vá selector .spec bị gãy, kéo thanh Visual Diff so sánh pixel và lấy cấu hình MCP Server.',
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
      'Tự nhập quy ước từ CLAUDE.md/REVIEW.md hoặc gõ tiếng Việt biên dịch ra Rust ast-grep. Xuất comment lên GitHub PR, copy Fix Prompt cho AI và bật Live Watch xem lỗi giảm real-time.',
    tip: 'Rule mới luôn nên bật Shadow Mode trước để kiểm chứng độ chính xác trên PR thật.',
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
    howTo: 'Bấm “Chốt tất cả AST nghiêm trọng” ở thanh tóm tắt trên cùng để duyệt loạt lỗi chắc chắn 100%.',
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
    title: 'Archify Pro Multi-Diagram (3 Sơ đồ)',
    tag: '6 Swimlane · Sequence · Trước↔Sau',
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
    problem: 'Code sạch AST nhưng chạy lên trình duyệt vẫn có thể lỗi runtime, vỡ API contract hoặc console error.',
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
    howTo: 'Badge đỏ trên nút “Kiểm thử AI” báo ngay số selector gãy; mở tab Tự chữa Selector để áp dụng vá tự động.',
    shortcutOrCmd: 'Phím T → Tab 2',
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
    howTo: 'Mở tab Visual Diff trong Trung tâm Xác minh, kéo thanh trượt giữa hoặc bật bản đồ nhiệt Pixel Diff.',
    shortcutOrCmd: 'Phím T → Tab 3',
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
    howTo: 'Bấm Import từ CLAUDE.md/REVIEW.md, hoặc gõ mô tả tiếng Việt → Dry-Run trên PR hiện tại → lưu Shadow Mode.',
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
  hasActiveRun = false,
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
  const [featureCat, setFeatureCat] = useState<FeatureCategory>('all');
  const [shortcutQuery, setShortcutQuery] = useState('');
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
    }
  }, [open, initialTab]);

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
        return hasActiveRun ? 'Về Launchpad' : 'Mở PR mẫu';
      case 'tour-cockpit':
        return 'Chạy Tour 6 bước';
      case 'palette':
        return 'Thử bảng lệnh ⌘K';
      case 'archify':
        return hasActiveRun ? 'Mở Archify' : 'Mở PR mẫu trước';
      case 'verification':
        return hasActiveRun ? 'Mở Kiểm thử AI' : 'Mở PR mẫu trước';
      case 'rules':
        return 'Mở Rule Studio';
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
      onClick={onClose}
    >
      <div
        className="prism-modal animate-fade-slide-up flex h-[86vh] max-h-[820px] w-full max-w-5xl flex-col overflow-hidden rounded-2xl"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label="Trung tâm Hướng dẫn PrismReview"
      >
        {/* Compact Single-Row Borderless Tonal Header */}
        <div className="flex items-center justify-between gap-3 bg-[var(--bg-elevated)]/75 px-5 py-2.5">
          <div className="flex min-w-0 items-center gap-2.5">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-violet-500/22 via-indigo-500/18 to-cyan-500/22 text-violet-700 dark:text-violet-300">
              <Compass className="h-4 w-4" />
            </div>
            <div className="min-w-0">
              <h2 className="truncate text-[13.5px] font-semibold tracking-tight text-[var(--text-primary)]">
                Hướng dẫn PrismReview
              </h2>
              <p className="truncate text-[11px] text-[var(--text-muted)]">
                Lộ trình 5 phút · Tính năng · Phím tắt
              </p>
            </div>
          </div>

          {/* 3-Tab Tonal Segmented Pill */}
          <div className="flex shrink-0 items-center gap-0.5 rounded-xl bg-[var(--bg-canvas)]/70 p-1">
            {(
              [
                {
                  id: 'quickstart' as const,
                  label: 'Lộ trình 5 phút',
                  icon: <Sparkles className="h-3.5 w-3.5" />
                },
                {
                  id: 'features' as const,
                  label: 'Toàn bộ tính năng',
                  icon: <BookOpen className="h-3.5 w-3.5" />
                },
                {
                  id: 'shortcuts' as const,
                  label: 'Phím tắt & Thuật ngữ',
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
          className={`min-h-0 flex-1 px-5 py-3.5 ${
            activeTab === 'shortcuts'
              ? 'flex flex-col overflow-y-auto md:overflow-hidden'
              : 'overflow-y-auto'
          }`}
        >
          {/* TAB 1: 5-Minute Newcomer Workflow */}
          {activeTab === 'quickstart' && (
            <div className="flex flex-col gap-3">
              {/* Visual 6-Step Connected Pipeline Strip */}
              <div className="rounded-2xl bg-[var(--bg-canvas)]/65 p-3">
                <div className="flex flex-wrap items-center justify-between gap-2 pb-2">
                  <div className="flex items-center gap-2">
                    <span className="inline-flex items-center gap-1 rounded-full bg-violet-500/14 px-2.5 py-0.5 text-[10.5px] font-semibold text-violet-700 dark:text-violet-300">
                      <Zap className="h-3 w-3" />
                      Quy trình chuẩn 6 bước
                    </span>
                    <span className="text-xs text-[var(--text-secondary)]">
                      Bấm vào từng bước để xem mẹo thực chiến hoặc bấm{' '}
                      <strong className="font-semibold text-[var(--text-primary)]">
                        Tour tương tác
                      </strong>{' '}
                      để app chỉ dẫn trực tiếp trên màn hình.
                    </span>
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-3 lg:grid-cols-6">
                  {QUICK_STEPS.map((st, idx) => {
                    const isSelected = selectedStepId === st.id;
                    return (
                      <button
                        key={st.id}
                        type="button"
                        onClick={() => setSelectedStepId(st.id)}
                        className={`group relative flex items-center gap-2 rounded-xl px-2.5 py-2 text-left transition-all ${
                          isSelected
                            ? 'bg-[var(--bg-surface)] shadow-[var(--shadow-card)]'
                            : 'bg-[var(--bg-surface)]/45 hover:bg-[var(--bg-surface)]/80'
                        }`}
                      >
                        <span
                          className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-lg font-mono text-[10.5px] font-bold ${
                            isSelected
                              ? 'bg-violet-500 text-white'
                              : `${st.accentBg} ${st.accentText}`
                          }`}
                        >
                          {st.stepNo}
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-[11.5px] font-semibold text-[var(--text-primary)]">
                            {st.shortLabel}
                          </div>
                          <div className="text-[10px] text-[var(--text-muted)]">
                            Bước {idx + 1}/6
                          </div>
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* 2×3 Interactive Step Cards */}
              <div className="grid grid-cols-1 gap-2.5 md:grid-cols-2 lg:grid-cols-3">
                {QUICK_STEPS.map((st) => {
                  const isSelected = selectedStepId === st.id;
                  return (
                    <div
                      key={st.id}
                      onMouseEnter={() => setSelectedStepId(st.id)}
                      className={`flex flex-col justify-between gap-2 rounded-2xl p-3 transition-all ${
                        isSelected
                          ? 'bg-[var(--bg-surface)] shadow-[0_6px_26px_-8px_rgba(139,92,246,0.34)]'
                          : 'bg-[var(--bg-canvas)]/60 hover:bg-[var(--bg-surface)]/85'
                      }`}
                    >
                      <div className="flex flex-col gap-2">
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-2">
                            <span
                              className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-xl ${st.accentBg} ${st.accentText}`}
                            >
                              {st.icon}
                            </span>
                            <span className="font-mono text-[10.5px] font-bold text-[var(--text-muted)]">
                              BƯỚC {st.stepNo}
                            </span>
                          </div>
                          {st.keys && (
                            <div className="flex items-center gap-1">
                              {st.keys.map((k) => (
                                <kbd
                                  key={k}
                                  className="rounded-md bg-[var(--bg-surface-2)] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[var(--text-primary)]"
                                >
                                  {k}
                                </kbd>
                              ))}
                            </div>
                          )}
                        </div>

                        <h3 className="text-[13px] font-semibold leading-snug text-[var(--text-primary)]">
                          {st.title}
                        </h3>
                        <p className="text-[11.5px] leading-relaxed text-[var(--text-secondary)]">
                          {st.summary}
                        </p>
                      </div>

                      <div className="flex flex-col gap-2 pt-1">
                        <div className="rounded-xl bg-[var(--bg-surface-2)]/60 px-2.5 py-1.5 text-[10.5px] leading-relaxed text-[var(--text-secondary)]">
                          <span className="font-semibold text-[var(--text-primary)]">Mẹo: </span>
                          {st.tip}
                        </div>

                        <button
                          type="button"
                          onClick={() => runQuickAction(st.actionId)}
                          className="inline-flex items-center justify-between rounded-xl bg-[var(--bg-surface-2)]/75 px-3 py-1.5 text-[11.5px] font-semibold text-[var(--text-primary)] transition-colors hover:bg-violet-500/16 hover:text-violet-700 dark:hover:text-violet-200"
                        >
                          <span>{getQuickActionLabel(st.actionId)}</span>
                          <ArrowRight className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>

              {/* Engine Decision Strip: AST vs AI CLI */}
              <div className="rounded-2xl bg-[var(--bg-canvas)]/65 p-3.5">
                <div className="mb-2 flex items-center gap-2 text-xs font-semibold text-[var(--text-primary)]">
                  <Cpu className="h-3.5 w-3.5 text-cyan-700 dark:text-cyan-300" />
                  <span>Chọn động cơ quét nào cho từng tình huống?</span>
                </div>
                <div className="grid grid-cols-1 gap-2 md:grid-cols-3">
                  <div className="rounded-xl bg-[var(--bg-surface)]/80 px-3 py-2">
                    <div className="flex items-center gap-1.5 text-xs font-semibold text-emerald-700 dark:text-emerald-300">
                      <span className="h-2 w-2 rounded-full bg-emerald-500" />
                      AST Only · ~0.5 giây · 0 token
                    </div>
                    <p className="mt-1 text-[11px] leading-relaxed text-[var(--text-secondary)]">
                      Dùng mặc định cho mọi PR: quét AST, Rust ast-grep, tsc, Repo DNA trùng lặp,
                      Drift và Archify chính xác 100%, không cần mạng.
                    </p>
                  </div>
                  <div className="rounded-xl bg-[var(--bg-surface)]/80 px-3 py-2">
                    <div className="flex items-center gap-1.5 text-xs font-semibold text-amber-700 dark:text-amber-300">
                      <span className="h-2 w-2 rounded-full bg-amber-500" />
                      Claude Sub / Codex Sub · Soi sâu logic
                    </div>
                    <p className="mt-1 text-[11px] leading-relaxed text-[var(--text-secondary)]">
                      Tận dụng chính gói CLI sẵn trên máy. Khuyên chạy AST trước rồi bấm{' '}
                      <strong className="font-medium text-[var(--text-primary)]">
                        Soi AI từng Unit
                      </strong>{' '}
                      cho các component rủi ro cao.
                    </p>
                  </div>
                  <div className="rounded-xl bg-[var(--bg-surface)]/80 px-3 py-2">
                    <div className="flex items-center gap-1.5 text-xs font-semibold text-violet-700 dark:text-violet-300">
                      <span className="h-2 w-2 rounded-full bg-violet-500" />
                      Cả 2 AI · Cross-check PR trọng yếu
                    </div>
                    <p className="mt-1 text-[11px] leading-relaxed text-[var(--text-secondary)]">
                      Dành cho PR thanh toán, bảo mật hoặc refactor lõi — Claude và Codex đối chiếu
                      chéo, tự gộp lỗi trùng thành 1 danh sách gọn gàng.
                    </p>
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* TAB 2: Complete Feature Handbook */}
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
                          {feat.howTo}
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

        {/* Clean Footer Bar */}
        <div className="flex flex-wrap items-center justify-between gap-2 bg-[var(--bg-elevated)]/65 px-5 py-2.5 text-[11px] text-[var(--text-muted)]">
          <div className="flex items-center gap-2">
            <HelpCircle className="h-3.5 w-3.5 text-violet-700 dark:text-violet-300" />
            <span>
              Mở lại Trung tâm Hướng dẫn bất cứ lúc nào bằng phím{' '}
              <kbd className="rounded bg-[var(--bg-surface-2)] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[var(--text-primary)]">
                ?
              </kbd>{' '}
              hoặc nút trên thanh tiêu đề.
            </span>
          </div>
          <div className="flex items-center gap-2">
            <span className="inline-flex items-center gap-1 text-emerald-700 dark:text-emerald-300">
              <CheckCircle2 className="h-3.5 w-3.5" />
              Sẵn sàng review
            </span>
            {!hasActiveRun && onStartDemo && (
              <button
                type="button"
                onClick={() => {
                  onClose();
                  onStartDemo();
                }}
                className="inline-flex items-center gap-1 rounded-lg bg-violet-500/16 px-2.5 py-1 text-[11px] font-semibold text-violet-700 transition-colors hover:bg-violet-500/24 dark:text-violet-200"
              >
                <GitBranch className="h-3 w-3" />
                Thử PR mẫu 129 file
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              className="inline-flex items-center rounded-lg bg-[var(--bg-surface)] px-3 py-1 text-[11px] font-semibold text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-surface-2)]"
            >
              Đã hiểu
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
