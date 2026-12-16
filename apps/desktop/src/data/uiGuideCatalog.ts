export type UiGuideScreen =
  | 'launchpad'
  | 'titlebar'
  | 'summary'
  | 'diff'
  | 'sidebar'
  | 'briefing'
  | 'verification'
  | 'studio';

export type UiGuideKind = 'button' | 'badge' | 'icon';

export type UiGuideImpact =
  | 'safe-read'
  | 'undoable'
  | 'writes-disk'
  | 'uses-ai'
  | 'github-confirm'
  | 'destructive-confirm';

export interface UiGuideEntry {
  id: string;
  screen: UiGuideScreen;
  kind: UiGuideKind;
  title: string;
  previewVariant: string;
  meaning: string;
  onClickResult: string;
  impacts: UiGuideImpact[];
  shortcut?: string;
  keywords?: string[];
}

export const UI_GUIDE_SCREEN_META: Record<
  UiGuideScreen,
  { label: string; shortLabel: string; description: string }
> = {
  launchpad: {
    label: 'Launchpad (Chọn Repo & PR)',
    shortLabel: 'Launchpad',
    description: 'Chọn repository, danh sách PR, nhánh local, Working Tree, Inbox & Thư mục cô lập'
  },
  titlebar: {
    label: 'Thanh tiêu đề & Điều hướng',
    shortLabel: 'Thanh tiêu đề',
    description: 'Chuyển trang làm việc, AI Studio, Live Watch, PR cô lập, hoàn thành review và cài đặt'
  },
  summary: {
    label: 'Thanh tóm tắt & Duyệt nhanh',
    shortLabel: 'Thanh tóm tắt',
    description: 'Điểm sức khỏe PR, tiến độ, cảnh báo ưu tiên và các nút duyệt nhanh hàng loạt'
  },
  diff: {
    label: 'Code Diff & Thẻ nhận xét',
    shortLabel: 'Code Diff',
    description: 'Đầu nhóm Triplet, thanh công cụ file, chế độ xem Diff và mọi nút trên thẻ nhận xét'
  },
  sidebar: {
    label: 'Sidebar Nhóm & Inspector',
    shortLabel: 'Sidebar & Inspector',
    description: 'Sắp xếp/lọc cây Triplet bên trái, ngăn file nhiễu và 4 tab Inspector chi tiết bên phải'
  },
  briefing: {
    label: 'Tổng quan PR & Archify',
    shortLabel: 'Tổng quan & Sơ đồ',
    description: 'Bản đồ PR 10s, Sơ đồ Kiến trúc 6 tầng Archify và Blast Radius'
  },
  verification: {
    label: 'Kiểm thử AI (Verification Studio)',
    shortLabel: 'Kiểm thử AI',
    description: 'TestSprite E2E Chrome thật, Autify tự chữa selector, Visual Diff và cài MCP Server'
  },
  studio: {
    label: 'Rule Studio, Xuất Review & AI Studio',
    shortLabel: 'Rule & AI Studio',
    description: 'Biên dịch quy tắc từ tiếng Việt, Xuất GitHub/Fix Prompt, Hội đồng Thẩm phán và Tự chữa PR'
  }
};

export const UI_GUIDE_KIND_META: Record<UiGuideKind, { label: string; badgeClass: string }> = {
  button: {
    label: 'Nút hành động',
    badgeClass: 'bg-violet-500/14 text-violet-700 dark:text-violet-300'
  },
  badge: {
    label: 'Badge & Trạng thái',
    badgeClass: 'bg-amber-500/15 text-amber-800 dark:text-amber-300'
  },
  icon: {
    label: 'Icon & Ký hiệu',
    badgeClass: 'bg-sky-500/14 text-sky-700 dark:text-sky-300'
  }
};

export const UI_GUIDE_IMPACT_META: Record<
  UiGuideImpact,
  { label: string; badgeClass: string; tooltip: string }
> = {
  'safe-read': {
    label: 'Chỉ xem · 0 token',
    badgeClass: 'bg-emerald-500/14 text-emerald-700 dark:text-emerald-300',
    tooltip: 'Không sửa file trên máy, không đẩy lên GitHub và không tốn token AI.'
  },
  undoable: {
    label: 'Có Hoàn tác',
    badgeClass: 'bg-sky-500/14 text-sky-700 dark:text-sky-300',
    tooltip: 'Có nút Hoàn tác (Undo) ngay trên thông báo nếu muốn khôi phục lại trạng thái cũ.'
  },
  'writes-disk': {
    label: 'Ghi file local',
    badgeClass: 'bg-amber-500/16 text-amber-800 dark:text-amber-300',
    tooltip: 'Thay đổi file trong thư mục dự án trên máy (có bản sao lưu hoàn tác hoặc tạo worktree riêng).'
  },
  'uses-ai': {
    label: 'Dùng AI',
    badgeClass: 'bg-violet-500/15 text-violet-700 dark:text-violet-300',
    tooltip: 'Gọi Claude CLI hoặc Codex CLI cục bộ và ghi nhận vào thống kê Hạn mức AI.'
  },
  'github-confirm': {
    label: 'Có bước xem trước GitHub',
    badgeClass: 'bg-indigo-500/15 text-indigo-700 dark:text-indigo-300',
    tooltip: 'Mở hộp thoại xem trước & chọn chế độ (Draft / Comment / Approve) — không tự đăng ngay.'
  },
  'destructive-confirm': {
    label: 'Có hộp thoại xác nhận',
    badgeClass: 'bg-rose-500/15 text-rose-700 dark:text-rose-300',
    tooltip: 'Luôn kiểm tra an toàn và yêu cầu bạn xác nhận trước khi thực hiện thao tác xóa.'
  }
};

export const UI_GUIDE_CATALOG: readonly UiGuideEntry[] = [
  // ── 1. LAUNCHPAD ──────────────────────────────────────────────────────────
  {
    id: 'launchpad-repo-input',
    screen: 'launchpad',
    kind: 'button',
    title: 'Ô nhập đường dẫn Git Repo & nút Nạp',
    previewVariant: 'launchpad-repo-input',
    meaning: 'Chọn thư mục Git trên máy (hoặc mở hộp thoại Finder) để PrismReview đọc danh sách PR, nhánh local và Working Tree.',
    onClickResult: 'Nạp danh sách GitHub PR, nhánh local, trạng thái thay đổi chưa commit và kiểm tra Repo DNA của dự án.',
    impacts: ['safe-read'],
    keywords: ['repo', 'folder', 'nạp', 'git', 'thư mục']
  },
  {
    id: 'launchpad-demo-btn',
    screen: 'launchpad',
    kind: 'button',
    title: 'Mở PR mẫu (Demo Angular 120+ file)',
    previewVariant: 'launchpad-demo-btn',
    meaning: 'Chạy ngay một phiên review mẫu với PR 129 file Angular sẵn có trong app mà không cần repo thật.',
    onClickResult: 'Mở thẳng Cockpit với đầy đủ lỗi cứng AST, Repo DNA trùng lặp, Sơ đồ Kiến trúc Archify và TestSprite.',
    impacts: ['safe-read'],
    keywords: ['demo', 'pr mẫu', 'thử nghiệm']
  },
  {
    id: 'launchpad-env-pills',
    screen: 'launchpad',
    kind: 'badge',
    title: 'Bảng Môi trường & Công cụ CLI (gh · Claude · Codex · prism .)',
    previewVariant: 'launchpad-env-pills',
    meaning: 'Hiển thị gọn 3 biểu tượng công cụ (gh, Claude, Codex) kèm chấm trạng thái tức thì (xanh = sẵn sàng, vàng = cần đăng nhập, mờ = chưa cài) ngay trên thanh tiêu đề.',
    onClickResult: 'Mở bảng tổng hợp toàn bộ trạng thái CLI, thông số phần cứng (Apple Silicon / RAM), lệnh cài nhanh cho công cụ thiếu và hướng dẫn cài lệnh Terminal prism . / skill /prism-review.',
    impacts: ['safe-read'],
    keywords: ['git', 'gh', 'claude', 'codex', 'cli', 'môi trường', 'prism .', 'apple silicon']
  },
  {
    id: 'launchpad-source-tabs',
    screen: 'launchpad',
    kind: 'button',
    title: 'Tab nguồn quét (GitHub PR · Nhánh Local · Chưa commit)',
    previewVariant: 'launchpad-working-tree-tab',
    meaning: 'Chọn đối tượng muốn review trong repo: Pull Request trên GitHub, so sánh 2 nhánh Git bất kỳ, hoặc thay đổi Working Tree chưa commit.',
    onClickResult: 'Chuyển chế độ chọn nguồn diff tương ứng ngay bên dưới.',
    impacts: ['safe-read'],
    keywords: ['working tree', 'chưa commit', 'nhánh local', 'github pr', 'staged', 'unstaged']
  },
  {
    id: 'launchpad-right-tabs',
    screen: 'launchpad',
    kind: 'button',
    title: 'Cột phải Launchpad (Lịch sử · Inbox PR · Thư mục cô lập)',
    previewVariant: 'launchpad-right-tabs',
    meaning: 'Truy cập nhanh các phiên review cũ đã lưu, danh sách PR đang chờ bạn review trên mọi repo GitHub (Inbox), và quản lý/dọn dung lượng các thư mục PR cô lập.',
    onClickResult: 'Chuyển giữa Lịch sử phiên, Inbox PR đa repo và trình quản lý ổ đĩa worktree cô lập.',
    impacts: ['safe-read'],
    keywords: ['lịch sử', 'inbox', 'thư mục cô lập', 'workspace']
  },
  {
    id: 'launchpad-isolate-toggle',
    screen: 'launchpad',
    kind: 'button',
    title: 'Checkbox “Cô lập thư mục PR”',
    previewVariant: 'launchpad-isolate-toggle',
    meaning: 'Quyết định xem khi bấm Review một PR sẽ đọc trực tiếp từ repo hiện tại hay tạo một Git worktree tách biệt.',
    onClickResult: 'Khi bật: PrismReview tự tạo thư mục riêng tại ~/.prism-review/workspaces để chạy build/test PR mà KHÔNG đụng tới nhánh bạn đang code dở.',
    impacts: ['writes-disk'],
    keywords: ['cô lập', 'worktree', 'isolate', 'thư mục riêng']
  },
  {
    id: 'launchpad-local-badge',
    screen: 'launchpad',
    kind: 'badge',
    title: 'Badge LOCAL trên dòng PR',
    previewVariant: 'launchpad-local-badge',
    meaning: 'Đánh dấu đây là nhánh Git chỉ mới tồn tại cục bộ trên máy (chưa mở Pull Request trên GitHub), tự động so sánh với nhánh gốc (dev/main).',
    onClickResult: 'Chọn dòng hoặc bấm Review → để quét diff giữa nhánh local này với nhánh gốc mà không cần push lên GitHub.',
    impacts: ['safe-read'],
    keywords: ['local', 'nhánh', 'branch', 'badge']
  },
  {
    id: 'launchpad-huge-diff-badge',
    screen: 'launchpad',
    kind: 'badge',
    title: 'Badge “⚠ Nhánh lớn”',
    previewVariant: 'launchpad-huge-diff-badge',
    meaning: 'Cảnh báo nhánh hoặc PR này có trên 50.000 dòng thay đổi (thường do dính thư mục dist/build/vendor hoặc lệch base branch).',
    onClickResult: 'Nhắc bạn kiểm tra lại nhánh gốc trước khi chạy AI để tránh tốn token vào file sinh tự động.',
    impacts: ['safe-read'],
    keywords: ['nhánh lớn', 'huge diff', 'cảnh báo', 'dist']
  },
  {
    id: 'launchpad-diff-stats',
    screen: 'launchpad',
    kind: 'badge',
    title: 'Thống kê “N file / +X -Y”',
    previewVariant: 'launchpad-diff-stats',
    meaning: 'Tổng số file thay đổi, số dòng thêm mới (màu xanh +) và số dòng bị xóa (màu đỏ −) của PR/nhánh.',
    onClickResult: 'Giúp ước lượng nhanh độ lớn PR trước khi bấm Review.',
    impacts: ['safe-read'],
    keywords: ['file', 'additions', 'deletions', 'dòng', 'stat']
  },
  {
    id: 'launchpad-pr-review-btn',
    screen: 'launchpad',
    kind: 'button',
    title: 'Nút “Review →” trên dòng PR',
    previewVariant: 'launchpad-pr-review-btn',
    meaning: 'Khởi động phiên phân tích PR ngay lập tức (tương đương nhấn đúp vào dòng PR).',
    onClickResult: 'Chạy bộ phân tích AST/Repo DNA (và AI nếu đang bật Claude/Codex) rồi mở thẳng màn hình Cockpit 3 cột.',
    impacts: ['safe-read'],
    keywords: ['review', 'quét', 'mở pr']
  },
  {
    id: 'launchpad-delete-branch-btn',
    screen: 'launchpad',
    kind: 'icon',
    title: 'Icon Thùng rác “Xóa nhánh local”',
    previewVariant: 'launchpad-delete-branch-btn',
    meaning: 'Chỉ hiện trên các nhánh LOCAL không phải nhánh bảo vệ (main/master/dev) để dọn dẹp nhánh cũ ngay từ Launchpad.',
    onClickResult: 'Mở hộp thoại kiểm tra an toàn (có commit chưa push hay chưa merge lên remote không) trước khi xóa nhánh Git local.',
    impacts: ['destructive-confirm'],
    keywords: ['xóa nhánh', 'delete branch', 'trash', 'thùng rác']
  },

  // ── 2. TITLEBAR ───────────────────────────────────────────────────────────
  {
    id: 'titlebar-home',
    screen: 'titlebar',
    kind: 'button',
    title: 'Logo PrismReview / Về Launchpad',
    previewVariant: 'titlebar-home',
    meaning: 'Quay lại màn hình chính Launchpad để chọn repo khác, PR khác hoặc mở lịch sử các phiên review.',
    onClickResult: 'Đóng khung xem PR hiện tại và trở về Launchpad (tiến độ đánh dấu và nhận xét của PR cũ vẫn được tự lưu trong SQLite).',
    impacts: ['safe-read'],
    keywords: ['home', 'launchpad', 'trang chủ', 'logo']
  },
  {
    id: 'titlebar-version-pill',
    screen: 'titlebar',
    kind: 'badge',
    title: 'Nhãn phiên bản “v0.1.x” (Kiểm tra cập nhật)',
    previewVariant: 'titlebar-version-pill',
    meaning: 'Hiển thị phiên bản PrismReview đang chạy; chấm xanh xuất hiện khi có bản phát hành mới trên GitHub Releases.',
    onClickResult: 'Kiểm tra bản cập nhật mới nhất hoặc mở bảng Release Notes để tải & tự cài đè ứng dụng.',
    impacts: ['safe-read'],
    keywords: ['version', 'cập nhật', 'update', 'phiên bản']
  },
  {
    id: 'titlebar-page-review',
    screen: 'titlebar',
    kind: 'button',
    title: 'Tab “Code Diff”',
    previewVariant: 'titlebar-page-review',
    meaning: 'Trang làm việc chính gồm 3 cột: Sidebar gom nhóm Triplet, trình đọc Diff kèm thẻ lỗi và Inspector chi tiết.',
    onClickResult: 'Chuyển về màn hình đọc code và chấp nhận/bỏ qua từng nhận xét (giữ nguyên vị trí cuộn và bộ lọc).',
    impacts: ['safe-read'],
    keywords: ['code diff', 'review', 'cockpit']
  },
  {
    id: 'titlebar-page-briefing',
    screen: 'titlebar',
    kind: 'button',
    title: 'Tab “Tổng quan” (Bản đồ PR & Sơ đồ Archify)',
    previewVariant: 'titlebar-page-briefing',
    meaning: 'Gom toàn bộ góc nhìn toàn cảnh PR vào 1 chỗ: Bản đồ PR 10s, Sơ đồ Kiến trúc 6 tầng Archify và Blast Radius.',
    onClickResult: 'Mở không gian Tổng quan PR; chấm số màu đỏ/vàng (nếu có) báo hiệu số caller ngoài PR bị vỡ build hoặc vòng lặp phụ thuộc.',
    impacts: ['safe-read'],
    shortcut: 'G',
    keywords: ['tổng quan', 'sơ đồ', 'archify', 'briefing', 'blast radius']
  },
  {
    id: 'titlebar-page-verification',
    screen: 'titlebar',
    kind: 'button',
    title: 'Tab “Kiểm thử AI” (Verification Studio)',
    previewVariant: 'titlebar-page-verification',
    meaning: 'Trung tâm kiểm chứng runtime: chạy E2E TestSprite bằng Chrome thật, Autify tự chữa selector .spec, Visual Diff và cài MCP Server.',
    onClickResult: 'Mở trang Kiểm thử AI để chạy test hoặc soi sai lệch giao diện Trước ↔ Sau PR.',
    impacts: ['safe-read'],
    shortcut: 'T',
    keywords: ['kiểm thử', 'testsprite', 'autify', 'visual diff', 'mcp', 'e2e']
  },
  {
    id: 'titlebar-ai-studio',
    screen: 'titlebar',
    kind: 'button',
    title: 'Menu “✨ AI Studio”',
    previewVariant: 'titlebar-ai-studio',
    meaning: 'Tập hợp 4 công cụ AI nâng cao: Hội đồng Thẩm phán (Claude ↔ Codex), Tự chữa lành PR, Team Review Memory và Menu Bar Autopilot.',
    onClickResult: 'Mở menu thả xuống để chọn công cụ AI chuyên sâu; chấm đỏ báo hiệu Autopilot vừa quét xong PR mới ở nền.',
    impacts: ['safe-read', 'uses-ai'],
    keywords: ['ai studio', 'thẩm phán', 'healer', 'team memory', 'autopilot']
  },
  {
    id: 'titlebar-autopilot',
    screen: 'titlebar',
    kind: 'button',
    title: 'Nút “Autopilot” (Quét nền 0đ trên Menu Bar)',
    previewVariant: 'titlebar-live-watch',
    meaning: 'Theo dõi nền PR mới và commit local của repo ngay cả khi bạn thu nhỏ cửa sổ — quét sẵn 100% AST-only miễn phí (0 token).',
    onClickResult: 'Mở bảng bật/tắt Autopilot, chọn chu kỳ quét và xem danh sách PR vừa được quét sẵn.',
    impacts: ['safe-read'],
    keywords: ['autopilot', 'quét nền', 'menu bar', 'tự động']
  },
  {
    id: 'titlebar-team-memory',
    screen: 'titlebar',
    kind: 'button',
    title: 'Nút “Team Memory” (Bộ nhớ Review của Team)',
    previewVariant: 'titlebar-ai-studio',
    meaning: 'Học quy ước code, ranh giới kiến trúc và lỗi hay lặp lại từ lịch sử các PR cũ đã merge trong repo của team.',
    onClickResult: 'Mở bảng Team Review Memory để quét lịch sử 30–100 PR gần nhất và quản lý các bài học đã trích xuất.',
    impacts: ['safe-read'],
    keywords: ['team memory', 'bộ nhớ', 'lịch sử pr', 'quy ước']
  },
  {
    id: 'titlebar-rule-studio',
    screen: 'titlebar',
    kind: 'button',
    title: 'Nút “Rule Studio” (Quản lý bộ quy tắc dự án)',
    previewVariant: 'rule-import-mode',
    meaning: 'Nơi tạo rule bằng tiếng Việt, trích xuất rule từ AGENTS.md / CLAUDE.md, chuyển rule giữa Bật thật / Chỉ theo dõi và quản lý bộ nhớ Báo sai (FP).',
    onClickResult: 'Mở cửa sổ Rule Studio để soạn, chạy thử Dry-Run hoặc tinh chỉnh bộ quy tắc riêng của dự án.',
    impacts: ['safe-read'],
    keywords: ['rule studio', 'quy tắc', 'ast-grep', 'agents.md', 'shadow']
  },
  {
    id: 'titlebar-live-watch',
    screen: 'titlebar',
    kind: 'button',
    title: 'Nút “Live Watch” (Theo dõi thay đổi trực tiếp)',
    previewVariant: 'titlebar-live-watch',
    meaning: 'Theo dõi thư mục repo thời gian thực khi bạn sửa file hoặc chạy git commit từ terminal/IDE.',
    onClickResult: 'Khi bật (chấm xanh): tự động quét lại ngay mỗi khi file thay đổi và hiển thị số lỗi vừa sửa được; bấm lần nữa để tắt ngay 1-click.',
    impacts: ['safe-read'],
    keywords: ['live watch', 'tự động quét', 'realtime', 'watch']
  },
  {
    id: 'titlebar-rescan',
    screen: 'titlebar',
    kind: 'icon',
    title: 'Nút “Quét lại PR” (Incremental Re-Review)',
    previewVariant: 'titlebar-rescan',
    meaning: 'Cập nhật lại diff mới nhất của PR và so sánh Delta với lần review trước (giữ nguyên các lỗi bạn đã bỏ qua ở file không đổi).',
    onClickResult: 'Chạy quét lại và hiển thị pill Delta (✓ Đã sửa · Còn lại · +Mới thêm). Khi repo có commit mới, nút tự chuyển sang badge vàng nhấp nháy.',
    impacts: ['safe-read'],
    keywords: ['quét lại', 'rescan', 'delta', 'refresh']
  },
  {
    id: 'titlebar-isolated-workspace',
    screen: 'titlebar',
    kind: 'icon',
    title: 'Nút “Chạy PR cô lập / Thư mục PR”',
    previewVariant: 'titlebar-isolated-workspace',
    meaning: 'Tạo hoặc quản lý một thư mục Git Worktree riêng cho PR đang xem để cài gói, chạy dev server & unit test mà không ảnh hưởng nhánh hiện tại.',
    onClickResult: 'Mở bảng xác nhận tạo thư mục cô lập (hoặc mở terminal/log & trình duyệt nếu thư mục cô lập đã tồn tại).',
    impacts: ['writes-disk'],
    keywords: ['cô lập', 'worktree', 'dev server', 'terminal', 'chạy pr']
  },
  {
    id: 'titlebar-command-palette',
    screen: 'titlebar',
    kind: 'icon',
    title: 'Nút “⌘K” (Bảng lệnh nhanh & Tìm trong Diff)',
    previewVariant: 'titlebar-command-palette',
    meaning: 'Thanh tìm kiếm đa năng kiểu Spotlight/Raycast để nhảy tới bất kỳ file, component, lệnh nhanh hoặc dòng code nào trong PR.',
    onClickResult: 'Mở bảng lệnh nhanh (dùng ⌘⇧F để nhảy thẳng sang chế độ tìm kiếm toàn văn trong Code Diff).',
    impacts: ['safe-read'],
    shortcut: '⌘K',
    keywords: ['command palette', 'tìm kiếm', 'bảng lệnh', 'cmd+k']
  },
  {
    id: 'titlebar-export',
    screen: 'titlebar',
    kind: 'button',
    title: 'Nút “Hoàn thành review”',
    previewVariant: 'titlebar-export',
    meaning: 'Nút chính đi theo tiến độ review. Bạn có thể tiếp tục xem, xác nhận duyệt PR, gửi yêu cầu sửa hoặc lưu kết quả local.',
    onClickResult: 'Sau khi xử lý phát hiện và xem các nhóm rủi ro cao, bạn có thể chốt review. Menu ⋯ có thể đánh dấu đã xem hàng loạt, xuất review hoặc sao chép Fix Prompt.',
    impacts: ['github-confirm'],
    keywords: ['xuất review', 'export', 'github', 'approve', 'fix prompt']
  },
  {
    id: 'titlebar-xray-toggle',
    screen: 'titlebar',
    kind: 'icon',
    title: 'Nút “Soi giao diện” (UI X-Ray)',
    previewVariant: 'titlebar-xray-toggle',
    meaning: 'Bật chế độ giải thích trực tiếp ngay trên màn hình hiện tại (What’s This?).',
    onClickResult: 'Rê chuột hoặc bấm vào bất kỳ nút, badge, icon nào để xem nó làm gì mà KHÔNG sợ bấm nhầm hành động thật. Bấm Esc để thoát.',
    impacts: ['safe-read'],
    shortcut: '⌘⇧/',
    keywords: ['soi giao diện', 'xray', 'inspect', 'hướng dẫn', 'giải thích']
  },
  {
    id: 'titlebar-guide-hub',
    screen: 'titlebar',
    kind: 'icon',
    title: 'Nút “?” (Trung tâm Hướng dẫn & Từ điển UI)',
    previewVariant: 'titlebar-guide-hub',
    meaning: 'Mở Guide Hub gồm 4 tab: Lộ trình 5 phút, Từ điển Nút/Badge/Icon, Kho tính năng và Bảng phím tắt.',
    onClickResult: 'Mở hộp thoại hướng dẫn và cho phép khởi chạy lại Tour tương tác 6 bước bất cứ lúc nào.',
    impacts: ['safe-read'],
    shortcut: '?',
    keywords: ['trợ giúp', 'help', 'hướng dẫn', 'phím tắt', 'từ điển']
  },
  {
    id: 'titlebar-settings',
    screen: 'titlebar',
    kind: 'button',
    title: 'Nút “Cài đặt & Môi trường”',
    previewVariant: 'titlebar-settings',
    meaning: 'Nơi đổi động cơ AI, đặt model mặc định cho Claude và Codex, chọn Editor (phím O), mở Rule Studio, chỉnh hạn mức AI và giao diện.',
    onClickResult: 'Mở bảng cài đặt nhanh. Chấm màu nhỏ trên nút phản ánh trạng thái CLI hiện tại (xanh: sẵn sàng, vàng: thiếu CLI/sắp chạm hạn mức, đỏ: vượt hạn mức).',
    impacts: ['safe-read'],
    keywords: ['cài đặt', 'settings', 'provider', 'editor', 'theme', 'chấm màu']
  },

  // ── 3. SUMMARY BAR & CATEGORY TABS ────────────────────────────────────────
  {
    id: 'summary-sidebar-toggle',
    screen: 'summary',
    kind: 'icon',
    title: 'Icon Đóng/Mở Sidebar trái',
    previewVariant: 'summary-sidebar-toggle',
    meaning: 'Ẩn hoặc hiện cột danh sách Nhóm (Unit) bên trái. Ở cửa sổ nhỏ (<920px), Sidebar mở dạng ngăn kéo phủ gọn không làm co code.',
    onClickResult: 'Chuyển đổi hiển thị Sidebar trái để mở rộng chiều ngang đọc Diff.',
    impacts: ['safe-read'],
    shortcut: '[',
    keywords: ['sidebar', 'panel', 'ẩn hiện']
  },
  {
    id: 'summary-health-gauge',
    screen: 'summary',
    kind: 'badge',
    title: 'Vòng tròn Điểm sức khỏe PR (0–100)',
    previewVariant: 'summary-health-gauge',
    meaning: 'Điểm tổng hợp chất lượng PR dựa trên mức độ nghiêm trọng của các lỗi còn đang mở (Critical trừ nặng nhất). Xanh ≥80, Vàng 55–79, Đỏ <55.',
    onClickResult: 'Tự động tăng điểm ngay lập tức khi bạn bỏ qua lỗi báo sai hoặc khi Dev sửa lỗi và quét lại.',
    impacts: ['safe-read'],
    keywords: ['điểm', 'health score', 'vòng tròn', 'chất lượng']
  },
  {
    id: 'summary-briefing-pill',
    screen: 'summary',
    kind: 'button',
    title: 'Nút “Tổng quan” (Bản đồ PR)',
    previewVariant: 'summary-briefing-pill',
    meaning: 'Mở nhanh Bản đồ PR — hiển thị số file đã được gom thành nhóm logic (ẩn file nhiễu lockfile/generated) cùng phân bổ rủi ro toàn PR.',
    onClickResult: 'Mở thẳng Tổng quan PR (Bản đồ PR 10 giây, phân bổ rủi ro và thứ tự đọc khuyến nghị).',
    impacts: ['safe-read'],
    keywords: ['tổng quan', 'nhóm', 'triplet', 'bản đồ pr', 'briefing']
  },
  {
    id: 'summary-progress-pill',
    screen: 'summary',
    kind: 'button',
    title: 'Nút “Còn N nhóm cần xem”',
    previewVariant: 'summary-progress-pill',
    meaning: 'Đếm nhóm có phát hiện chờ xử lý và nhóm rủi ro Cao hoặc Nghiêm trọng chưa xem.',
    onClickResult: 'Lọc sidebar về các nhóm cần xem. Khi danh sách đã hết, thanh tóm tắt hiện “Đã xử lý hết”.',
    impacts: ['safe-read'],
    keywords: ['tiến độ', 'cần xem', 'đã xem', 'chờ xử lý']
  },
  {
    id: 'summary-ai-cost-pill',
    screen: 'summary',
    kind: 'button',
    title: 'Pill Token & Chi phí AI (“12k · $0.04”)',
    previewVariant: 'summary-ai-cost-pill',
    meaning: 'Tổng số token và chi phí ước tính đã tiêu thụ trong phiên review hiện tại (tự ẩn khi chỉ chạy Kiểm tra tĩnh 0 token).',
    onClickResult: 'Mở bảng Quản lý Hạn mức & Chi phí AI để xem chi tiết token đã tiết kiệm, đặt giới hạn ngày/tháng hoặc xóa cache.',
    impacts: ['safe-read'],
    keywords: ['token', 'cost', 'chi phí', 'usd', 'ngân sách']
  },
  {
    id: 'summary-priority-pill',
    screen: 'summary',
    kind: 'button',
    title: 'Cảnh báo “⚠ Ưu tiên”',
    previewVariant: 'summary-priority-pill',
    meaning: 'Nổi bật các cảnh báo rủi ro cao cần xem đầu tiên (ảnh hưởng file ngoài PR, vòng lặp Circular, Contract Drift FE↔BE, lỗi Critical, AI Slop cao). Nếu chỉ có 1 cảnh báo sẽ hiện thẳng nội dung để bấm nhảy ngay; từ 2 cảnh báo trở lên sẽ gom thành “Ưu tiên (N)”.',
    onClickResult: 'Nhảy thẳng tới màn hình xử lý (nếu 1 cảnh báo) hoặc bung dải cảnh báo Ưu tiên ngay bên dưới thanh tóm tắt (nếu ≥ 2 cảnh báo).',
    impacts: ['safe-read'],
    keywords: ['ưu tiên', 'priority', 'cảnh báo', 'vỡ build', 'circular']
  },
  {
    id: 'summary-delta-pill',
    screen: 'summary',
    kind: 'badge',
    title: 'Badge biến động “Đã sửa A · +B mới”',
    previewVariant: 'summary-delta-pill',
    meaning: 'Chỉ xuất hiện khi PR có commit mới làm thay đổi kết quả so với lần quét trước: cho biết bao nhiêu lỗi cũ đã sửa và bao nhiêu lỗi mới phát sinh.',
    onClickResult: 'Giúp review vòng 2 cực nhanh mà không bị nhiễu khi quét lại chưa có thay đổi.',
    impacts: ['safe-read'],
    keywords: ['delta', 're-review', 'vòng 2', 'đã sửa']
  },
  {
    id: 'summary-bulk-ast',
    screen: 'summary',
    kind: 'button',
    title: 'Nút “Chấp nhận lỗi tĩnh Crit/High (N)”',
    previewVariant: 'summary-bulk-ast',
    meaning: 'Xuất hiện khi không bật lọc Loại/Mức độ và còn lỗi kiểm tra tĩnh độ tin cậy cao (compiler / rule cấu trúc chuẩn) mức Nghiêm trọng/Cao đang chờ duyệt.',
    onClickResult: 'Chấp nhận hàng loạt toàn bộ các lỗi kiểm tra tĩnh nghiêm trọng trong 1 cú bấm (có Hoàn tác).',
    impacts: ['undoable'],
    keywords: ['chốt lỗi tĩnh', 'chốt ast', 'kiểm tra tĩnh', 'hàng loạt', 'bulk', 'accept']
  },
  {
    id: 'summary-bulk-accept-tab',
    screen: 'summary',
    kind: 'button',
    title: 'Nút “Chấp nhận hết (N)” theo bộ lọc',
    previewVariant: 'summary-bulk-accept-tab',
    meaning: 'Xuất hiện trên thanh tóm tắt khi bạn đang lọc theo Loại lỗi hoặc Mức độ ở Sidebar.',
    onClickResult: 'Đánh dấu Chấp nhận (Accepted) toàn bộ N lỗi đang chờ khớp bộ lọc hiện tại để chuẩn bị xuất review (có Hoàn tác 6s).',
    impacts: ['undoable'],
    keywords: ['chốt hết', 'chấp nhận tất cả', 'category', 'bộ lọc', 'bulk']
  },
  {
    id: 'summary-bulk-dismiss-tab',
    screen: 'summary',
    kind: 'button',
    title: 'Nút “Bỏ qua hết” theo bộ lọc',
    previewVariant: 'summary-bulk-dismiss-tab',
    meaning: 'Nút đối xứng với “Chấp nhận hết” cho phép dọn nhanh toàn bộ lỗi khớp bộ lọc hiện tại mà bạn không muốn nhắc trong PR này.',
    onClickResult: 'Đánh dấu Bỏ qua (Dismissed) toàn bộ lỗi đang chờ khớp bộ lọc hiện tại (không đưa vào bài review, có nút Hoàn tác 6s).',
    impacts: ['undoable'],
    keywords: ['bỏ qua hết', 'dismiss all', 'ignore', 'category', 'bộ lọc', 'bulk']
  },
  {
    id: 'summary-zen-toggle',
    screen: 'summary',
    kind: 'icon',
    title: 'Icon Phóng to “Chế độ tập trung Zen”',
    previewVariant: 'summary-zen-toggle',
    meaning: 'Tạm ẩn cả Sidebar trái, Inspector phải và dải Ưu tiên để dành 100% diện tích màn hình cho Code Diff.',
    onClickResult: 'Bật/tắt Zen Mode tức thì (bấm lại hoặc nhấn Z để khôi phục nguyên trạng 3 cột).',
    impacts: ['safe-read'],
    shortcut: 'Z',
    keywords: ['zen', 'toàn màn hình', 'tập trung', 'maximize']
  },
  {
    id: 'summary-inspector-toggle',
    screen: 'summary',
    kind: 'icon',
    title: 'Icon Đóng/Mở Inspector phải',
    previewVariant: 'summary-inspector-toggle',
    meaning: 'Mở cột Inspector bên phải xem Tổng quan nhóm, Blast Radius, danh sách Trùng lặp Repo DNA và giỏ Nhận xét đã chấp nhận.',
    onClickResult: 'Chấm đỏ cho biết có lỗi Critical/vỡ build; chấm xanh cho biết số nhận xét bạn đã chấp nhận sẵn sàng xuất.',
    impacts: ['safe-read'],
    shortcut: ']',
    keywords: ['inspector', 'panel phải', 'chi tiết']
  },

  // ── 4. DIFF WORKSPACE & FINDING CARDS ─────────────────────────────────────
  {
    id: 'diff-unit-stepper',
    screen: 'diff',
    kind: 'icon',
    title: 'Nút “^ / v” Chuyển nhanh giữa các Nhóm (Unit)',
    previewVariant: 'diff-unit-stepper',
    meaning: 'Điều hướng tuần tự sang Nhóm component trước đó hoặc tiếp theo trong danh sách đang lọc.',
    onClickResult: 'Chuyển thẳng trình đọc Diff sang nhóm kế tiếp mà không cần rời mắt về Sidebar.',
    impacts: ['safe-read'],
    shortcut: 'j / k',
    keywords: ['chuyển nhóm', 'unit', 'tiếp theo', 'trước đó', 'j k']
  },
  {
    id: 'diff-ai-unit-review',
    screen: 'diff',
    kind: 'button',
    title: 'Nút “✨ Soi AI” (Soi sâu riêng nhóm hiện tại)',
    previewVariant: 'diff-ai-unit-review',
    meaning: 'Gọi AI phân tích sâu CHỈ RIÊNG nhóm file hiện tại — cực tiết kiệm token khi bạn quét toàn PR bằng AST Only.',
    onClickResult: 'Mở chọn Claude / Codex (và ghi chú trọng tâm nếu muốn) để soi logic sâu, bảo mật, race condition cho riêng component này.',
    impacts: ['uses-ai'],
    keywords: ['soi ai', 'ai unit', 'phân tích sâu', 'claude', 'codex']
  },
  {
    id: 'diff-mark-reviewed',
    screen: 'diff',
    kind: 'button',
    title: 'Nút “✓ Đã xem & Tiếp →”',
    previewVariant: 'diff-mark-reviewed',
    meaning: 'Đánh dấu nhóm file (Unit) hiện tại đã review xong để cập nhật thanh tiến độ PR.',
    onClickResult: 'Gắn tích xanh cho nhóm ở Sidebar trái và tự động nhảy sang nhóm tiếp theo chưa xem.',
    impacts: ['safe-read'],
    shortcut: 'v',
    keywords: ['đã xem', 'reviewed', 'tiếp theo']
  },
  {
    id: 'diff-triplet-tabs',
    screen: 'diff',
    kind: 'button',
    title: 'Tab file Triplet (.ts · .html · .scss · .spec)',
    previewVariant: 'diff-triplet-tabs',
    meaning: 'Chuyển nhanh giữa các file thuộc cùng 1 component Angular/module; số màu vàng là số lỗi đang chờ xử lý trong từng file.',
    onClickResult: 'Chuyển trình đọc Diff sang file tương ứng trong nhóm hiện tại.',
    impacts: ['safe-read'],
    keywords: ['triplet', 'tab file', '.ts', '.html', '.scss', '.spec']
  },
  {
    id: 'diff-finding-stepper',
    screen: 'diff',
    kind: 'icon',
    title: 'Bộ nhảy lỗi “1/12 (12 chờ) < >”',
    previewVariant: 'diff-finding-stepper',
    meaning: 'Hiển thị vị trí lỗi đang chọn trên tổng số lỗi trong file và số lỗi còn chờ quyết định.',
    onClickResult: 'Nhảy mượt tới lỗi trước/sau và tự động cuộn code + bung thẻ chi tiết của lỗi đó.',
    impacts: ['safe-read'],
    shortcut: 'n / p',
    keywords: ['nhảy lỗi', 'stepper', 'next finding', 'n p']
  },
  {
    id: 'diff-file-bulk-accept',
    screen: 'diff',
    kind: 'button',
    title: 'Nút Split “Chấp nhận N | ▾” trên thanh file',
    previewVariant: 'diff-file-bulk-accept',
    meaning: 'Chấp nhận nhanh toàn bộ lỗi đang chờ bên trong riêng file đang mở (khi file có từ 2 lỗi trở lên).',
    onClickResult: 'Bấm phần chính để chấp nhận toàn bộ lỗi đang chờ của file; bấm mũi tên “▾” để mở tùy chọn Bỏ qua cả file (có Hoàn tác).',
    impacts: ['undoable'],
    keywords: ['chốt file', 'bulk file', 'accept file', 'split button']
  },
  {
    id: 'diff-file-bulk-dismiss',
    screen: 'diff',
    kind: 'button',
    title: 'Mũi tên “▾” → Bỏ qua cả N lỗi trong file',
    previewVariant: 'diff-file-bulk-dismiss',
    meaning: 'Nằm gọn trong menu caret cạnh nút “Chấp nhận N” để bỏ qua toàn bộ lỗi đang chờ của file mà tránh bấm nhầm.',
    onClickResult: 'Đánh dấu Bỏ qua toàn bộ lỗi đang chờ của file (có Hoàn tác).',
    impacts: ['undoable'],
    keywords: ['bỏ qua file', 'dismiss file', 'caret']
  },
  {
    id: 'diff-view-mode',
    screen: 'diff',
    kind: 'icon',
    title: 'Bộ chuyển “Gộp | Song song | Chỉ lỗi”',
    previewVariant: 'diff-view-mode',
    meaning: 'Chọn chế độ đọc: Gộp (Unified 1 cột), Song song (Split 2 cột Trái/Phải), hoặc Chỉ lỗi (xem danh sách thẻ lỗi gọn như feed).',
    onClickResult: 'Đổi chế độ hiển thị ngay lập tức mà không mất vị trí dòng đang xem.',
    impacts: ['safe-read'],
    keywords: ['unified', 'split', 'chỉ lỗi', 'song song', 'gộp', 'diff']
  },
  {
    id: 'diff-display-options',
    screen: 'diff',
    kind: 'button',
    title: 'Menu “Hiển thị” (Tùy chọn khung Code Diff)',
    previewVariant: 'diff-display-options',
    meaning: 'Gom gọn toàn bộ công tắc phụ vào 1 menu có mô tả rõ ràng: Chỉ hiện code quanh lỗi (±4 dòng, mặc định bật), Tập trung 1 thẻ lỗi, Ẩn thẻ nhận xét (phím c), Tự động xuống dòng (Wrap), Lọc diff đổi format và Copy đường dẫn đầy đủ.',
    onClickResult: 'Mở menu công tắc hiển thị để tùy biến khung đọc code mà không gây rối thanh công cụ.',
    impacts: ['safe-read'],
    shortcut: 'c',
    keywords: ['hiển thị', 'tùy chọn', 'wrap', 'xuống dòng', 'chỉ hiện lỗi', 'ẩn thẻ', 'tập trung', 'focus', 'semantic diff']
  },
  {
    id: 'diff-open-editor',
    screen: 'diff',
    kind: 'button',
    title: 'Nút “Mở VS Code / Cursor” & “Mở dòng N”',
    previewVariant: 'diff-open-editor',
    meaning: 'Mở thẳng file hiện tại tại đúng số dòng code trong IDE mặc định bạn đã chọn ở Cài đặt.',
    onClickResult: 'Khởi chạy VS Code / Cursor / Zed / WebStorm và đặt con trỏ tại đúng dòng đang xem.',
    impacts: ['safe-read'],
    shortcut: 'O',
    keywords: ['mở vs code', 'cursor', 'editor', 'ide', 'mở dòng']
  },
  {
    id: 'finding-severity-badge',
    screen: 'diff',
    kind: 'badge',
    title: 'Badge mức độ “Nghiêm trọng / Cao / Trung bình / Gợi ý”',
    previewVariant: 'finding-severity-badge',
    meaning: 'Phân loại độ ưu tiên xử lý: Đỏ (Critical — lỗi crash/bảo mật/vỡ build), Cam (High — bug logic/rò rỉ bộ nhớ), Vàng (Medium — lệch chuẩn), Xám (Low — gợi ý).',
    onClickResult: 'Ảnh hưởng trực tiếp tới điểm sức khỏe PR và cổng Merge Gate trước khi Approve.',
    impacts: ['safe-read'],
    keywords: ['severity', 'critical', 'high', 'medium', 'low', 'nghiêm trọng']
  },
  {
    id: 'finding-source-badge',
    screen: 'diff',
    kind: 'badge',
    title: 'Badge nguồn phát hiện (“AST 100%” / “Regex Rule” / “Rule cấu trúc” / “Repo DNA” / “AI”)',
    previewVariant: 'finding-source-badge',
    meaning: 'Cho biết chính xác động cơ nào phát hiện lỗi: AST 100% là phân tích cú pháp compiler/ast-grep chính xác cao; Regex Rule & Rule cấu trúc là quy tắc tùy chỉnh của dự án (nên đọc nhanh ngữ cảnh); Repo DNA là đối chiếu trùng lặp từ mã nguồn repo; Claude/Codex là đánh giá ngữ nghĩa AI.',
    onClickResult: 'Giúp bạn phân biệt rạch ròi lỗi cứng AST 100% với quy tắc Regex/Cấu trúc dự án hay góp ý ngữ nghĩa AI.',
    impacts: ['safe-read'],
    keywords: ['ast 100%', 'regex rule', 'rule cấu trúc', 'repo dna', 'claude', 'codex', 'nguồn']
  },
  {
    id: 'finding-accept-btn',
    screen: 'diff',
    kind: 'button',
    title: 'Nút “✓ Chấp nhận” trên thẻ lỗi',
    previewVariant: 'finding-accept-btn',
    meaning: 'Xác nhận đây là lỗi thật cần Dev sửa.',
    onClickResult: 'Đưa nhận xét này vào giỏ “Đã chấp nhận” (sẽ được xuất khi đẩy Review lên GitHub hoặc tạo Fix Prompt) và nhảy sang lỗi kế tiếp.',
    impacts: ['undoable'],
    shortcut: 'a',
    keywords: ['chốt', 'accept', 'chấp nhận', 'duyệt']
  },
  {
    id: 'finding-dismiss-btn',
    screen: 'diff',
    kind: 'button',
    title: 'Nút “× Bỏ qua” trên thẻ lỗi',
    previewVariant: 'finding-dismiss-btn',
    meaning: 'Bỏ qua nhận xét này trong PR hiện tại (ví dụ trường hợp ngoại lệ có chủ đích).',
    onClickResult: 'Thu gọn lỗi khỏi danh sách chờ, không xuất lên GitHub và tự nhớ khi quét lại Delta (có Hoàn tác 5s).',
    impacts: ['undoable'],
    shortcut: 'd',
    keywords: ['bỏ qua', 'dismiss', 'skip']
  },
  {
    id: 'finding-apply-fix-btn',
    screen: 'diff',
    kind: 'button',
    title: 'Nút “Áp dụng sửa file” (Auto-Fix 1-click)',
    previewVariant: 'finding-apply-fix-btn',
    meaning: 'Xuất hiện khi thẻ lỗi có sẵn đoạn code gợi ý thay thế chính xác.',
    onClickResult: 'Ghi trực tiếp bản vá vào file trên máy cục bộ và lưu snapshot để bạn có thể bấm Hoàn tác file 1-click bất kỳ lúc nào.',
    impacts: ['writes-disk', 'undoable'],
    keywords: ['áp dụng sửa file', 'auto fix', 'patch', 'ghi file']
  },
  {
    id: 'finding-same-rule-accept',
    screen: 'diff',
    kind: 'button',
    title: 'Mũi tên “▾” trên nút Chấp nhận (Chấp nhận cả N chỗ cùng rule)',
    previewVariant: 'finding-same-rule-accept',
    meaning: 'Hiện ngay cạnh nút “Chấp nhận” khi quy tắc này có từ 2 lỗi đang chờ trở lên trên toàn PR.',
    onClickResult: 'Mở menu chọn “Chấp nhận cả N chỗ cùng rule” để chấp nhận hàng loạt trong 1 cú bấm (có Hoàn tác).',
    impacts: ['undoable'],
    keywords: ['cùng rule', 'chấp nhận cả', 'chốt cả', 'hàng loạt', 'split button']
  },
  {
    id: 'finding-same-rule-dismiss',
    screen: 'diff',
    kind: 'button',
    title: 'Mũi tên “▾” trên nút Bỏ qua (Bỏ qua cả N chỗ cùng rule)',
    previewVariant: 'finding-same-rule-dismiss',
    meaning: 'Hiện ngay cạnh nút “Bỏ qua” khi quy tắc này có từ 2 lỗi đang chờ trở lên trên toàn PR.',
    onClickResult: 'Mở menu chọn “Bỏ qua cả N chỗ cùng rule” để bỏ nhanh loạt cảnh báo lặp lại không áp dụng (có Hoàn tác).',
    impacts: ['undoable'],
    keywords: ['bỏ qua cả', 'cùng rule', 'dismiss rule', 'split button']
  },
  {
    id: 'finding-same-rule-list',
    screen: 'diff',
    kind: 'button',
    title: 'Nút “Xem N chỗ cùng rule >”',
    previewVariant: 'finding-same-rule-list',
    meaning: 'Liệt kê toàn bộ các file & dòng code khác trong PR cũng vi phạm đúng quy tắc này.',
    onClickResult: 'Mở danh sách liên kết nhanh ngay trong thẻ để bạn bấm nhảy qua từng vị trí trước khi quyết định chấp nhận/bỏ qua hàng loạt.',
    impacts: ['safe-read'],
    keywords: ['xem chỗ cùng rule', 'danh sách cùng rule', 'occurrences']
  },
  {
    id: 'finding-more-menu',
    screen: 'diff',
    kind: 'icon',
    title: 'Nút “⋯” (Sửa nội dung · Báo sai · Tạo Rule)',
    previewVariant: 'finding-more-menu',
    meaning: 'Menu thao tác nâng cao trên từng thẻ nhận xét.',
    onClickResult: 'Cho phép chỉnh sửa lại lời góp ý trước khi đẩy GitHub, đánh dấu Báo sai (False Positive) để tắt vĩnh viễn cho repo, hoặc tạo Rule mới từ lỗi này.',
    impacts: ['writes-disk'],
    keywords: ['thao tác khác', 'báo sai', 'false positive', 'sửa nội dung', 'tạo rule']
  },
  {
    id: 'finding-cross-exam-btn',
    screen: 'diff',
    kind: 'button',
    title: 'Nút “Thẩm phán AI” (Cross-Exam)',
    previewVariant: 'finding-cross-exam-btn',
    meaning: 'Shortcut ngữ cảnh xuất hiện trên thẻ lỗi Critical đang chờ (và luôn mở được từ menu ✨ AI Studio → Hội đồng Thẩm phán).',
    onClickResult: 'Mở Hội đồng Thẩm phán AI để mô hình đối lập (Claude ↔ Codex) hoặc kiểm chứng tĩnh phản biện chéo chống báo sai.',
    impacts: ['uses-ai'],
    keywords: ['thẩm phán ai', 'cross-exam', 'phản biện']
  },
  {
    id: 'finding-healer-btn',
    screen: 'diff',
    kind: 'button',
    title: 'Nút “Tự chữa PR” (Worktree Healer)',
    previewVariant: 'finding-healer-btn',
    meaning: 'Shortcut ngữ cảnh cho lỗi Critical / vỡ build (cũng có trong menu ✨ AI Studio).',
    onClickResult: 'Mở Worktree Healer để AI sinh bản vá thử nghiệm trong thư mục Git cô lập và tự chạy build/test kiểm chứng trước khi áp dụng.',
    impacts: ['uses-ai', 'writes-disk'],
    keywords: ['tự chữa pr', 'healer', 'worktree', 'patch']
  },

  // ── 5. SIDEBAR & INSPECTOR ────────────────────────────────────────────────
  {
    id: 'sidebar-sort-tabs',
    screen: 'sidebar',
    kind: 'button',
    title: 'Chế độ sắp xếp Sidebar (“Rủi ro · Cluster · Trình tự”)',
    previewVariant: 'sidebar-sort-tabs',
    meaning: 'Chọn cách sắp xếp các nhóm trong PR: Rủi ro (ưu tiên lỗi nặng nhất lên đầu), Cluster (gom theo tính năng/thư mục), Trình tự (theo thứ tự đọc từ Model → Service → UI).',
    onClickResult: 'Sắp xếp lại danh sách nhóm ở Sidebar trái ngay lập tức.',
    impacts: ['safe-read'],
    keywords: ['rủi ro', 'cluster', 'trình tự', 'sắp xếp', 'sidebar']
  },
  {
    id: 'sidebar-quick-filters',
    screen: 'sidebar',
    kind: 'button',
    title: 'Bộ lọc hợp nhất Sidebar (Loại lỗi · Mức độ · Trạng thái)',
    previewVariant: 'sidebar-quick-filters',
    meaning: 'Gom toàn bộ 3 trục lọc vào 1 nút phễu duy nhất trên Sidebar: Loại lỗi (Trùng lặp, Lệch chuẩn, Lỗi cứng, AI & Bảo mật — phím 1–5), Mức độ (Crit/High hoặc chọn nhiều trong 5 mức), Trạng thái nhóm và “Ẩn đã xem” (phím V). Mọi bộ lọc đang bật hiện thành chip có nút × tắt nhanh ngay bên cạnh.',
    onClickResult: 'Mở menu bộ lọc 3 mục đồng bộ cả Sidebar lẫn Code Diff; đồng thời cập nhật nút Chấp nhận hết / Bỏ qua hết trên thanh tóm tắt.',
    impacts: ['safe-read'],
    shortcut: '1 – 5',
    keywords: ['lọc', 'filter', 'loại lỗi', 'category', 'trùng lặp', 'lệch chuẩn', 'lỗi cứng', 'trạng thái', 'có lỗi', 'chờ xử lý', 'đã xử lý', 'crit/high', 'ẩn xem', 'ẩn đã xem', 'lọc sidebar']
  },
  {
    id: 'sidebar-risk-badge',
    screen: 'sidebar',
    kind: 'badge',
    title: 'Chấm màu & Chip đếm lỗi trên Sidebar',
    previewVariant: 'sidebar-risk-badge',
    meaning: 'Dùng chung 1 bảng màu theo mức độ lỗi cao nhất còn chờ xử lý (đồng bộ giữa tiêu đề nhóm và từng file bên trong): Đỏ = có Nghiêm trọng, Cam = có Cao, Tím = Trung bình / Thấp, Xanh ✓ = đã xử lý hết. Nhãn “N mục” mờ bên cạnh là số nhóm file trong thư mục.',
    onClickResult: 'Giúp bạn nhận biết ngay điểm nóng cần ưu tiên mà không bị lẫn giữa số file với số lỗi.',
    impacts: ['safe-read'],
    keywords: ['rủi ro', 'risk', 'cao', 'nhiễu', 'sidebar', 'màu sắc', 'đếm lỗi']
  },
  {
    id: 'sidebar-noise-drawer',
    screen: 'sidebar',
    kind: 'button',
    title: 'Ngăn “Nhiễu đã thu gọn (N)”',
    previewVariant: 'sidebar-noise-drawer',
    meaning: 'Tự động thu gọn lockfile (pnpm-lock, package-lock), snapshot, file sinh tự động để danh sách review sạch gọn.',
    onClickResult: 'Bấm để mở rộng nếu bạn vẫn muốn kiểm tra thủ công các file nhiễu này.',
    impacts: ['safe-read'],
    keywords: ['file nhiễu', 'noise', 'lockfile', 'generated']
  },
  {
    id: 'inspector-tabs',
    screen: 'sidebar',
    kind: 'button',
    title: '4 Tab Inspector phải (“Lệch chuẩn · Trùng lặp · Ảnh hưởng · Chấp nhận”)',
    previewVariant: 'inspector-tabs',
    meaning: 'Xem sâu 4 góc độ bổ sung: mức độ lệch phong cách so với Repo DNA, code dùng chung bị viết trùng, các file gọi tới component này (Blast Radius) và giỏ nhận xét bạn đã chấp nhận.',
    onClickResult: 'Chuyển bảng chi tiết ở cột phải mà không làm mất vị trí Code Diff ở giữa.',
    impacts: ['safe-read'],
    keywords: ['lệch chuẩn', 'trùng lặp', 'ảnh hưởng', 'đã chốt', 'inspector']
  },
  {
    id: 'inspector-smart-cta',
    screen: 'sidebar',
    kind: 'button',
    title: 'Dải hành động thông minh đầu Inspector',
    previewVariant: 'inspector-smart-cta',
    meaning: 'Tự chọn đúng 1 hành động ưu tiên cao nhất cho PR: gợi ý “Tự chữa →” nếu có caller vỡ build, hoặc “Thẩm định →” nếu còn lỗi Critical chờ duyệt.',
    onClickResult: 'Mở thẳng Worktree Healer hoặc Hội đồng Thẩm phán AI tương ứng.',
    impacts: ['uses-ai'],
    keywords: ['inspector', 'thẩm định', 'tự chữa', 'vỡ build']
  },

  // ── 6. TỔNG QUAN PR & ARCHIFY ─────────────────────────────────────────────
  {
    id: 'briefing-subtabs',
    screen: 'briefing',
    kind: 'button',
    title: '2 Góc nhìn Tổng quan (“Tổng quan PR · Archify Studio”)',
    previewVariant: 'briefing-subtabs',
    meaning: 'Chuyển giữa tóm tắt điều hành PR (kèm nút Xuất HTML) và sơ đồ kiến trúc phụ thuộc Archify Studio & Blast Radius.',
    onClickResult: 'Hiển thị trực quan bức tranh tổng thể của PR trước khi đi sâu từng dòng code.',
    impacts: ['safe-read'],
    shortcut: 'G',
    keywords: ['bản đồ pr', 'archify', 'blast radius', 'tổng quan', 'xuất html']
  },
  {
    id: 'archify-view-modes',
    screen: 'briefing',
    kind: 'button',
    title: 'Sơ đồ Kiến trúc & Blast Radius (Archify · Xuất PNG/HTML)',
    previewVariant: 'archify-view-modes',
    meaning: 'Cho phép soi sơ đồ phụ thuộc 6 tầng, phát hiện vùng ảnh hưởng ngoài PR, vòng lặp Circular và xuất ảnh PNG/HTML gửi cho team.',
    onClickResult: 'Lọc sơ đồ kiến trúc hoặc xuất file báo cáo kiến trúc offline.',
    impacts: ['safe-read'],
    keywords: ['archify', 'swimlane', 'blast radius', 'png', 'html']
  },
  {
    id: 'studio-slop-radar',
    screen: 'briefing',
    kind: 'badge',
    title: 'Chỉ số “AI Slop Radar”',
    previewVariant: 'studio-slop-radar',
    meaning: 'Đo mật độ code kém chất lượng thường do AI sinh ẩu: lạm dụng as any / @ts-ignore, trùng lặp boilerplate, comment thừa, khối try/catch nuốt lỗi.',
    onClickResult: 'Hiển thị điểm Slop từng file và danh sách chỗ cần dọn gọn trước khi merge.',
    impacts: ['safe-read'],
    keywords: ['slop', 'radar', 'as any', 'boilerplate', 'ai slop']
  },

  // ── 7. KIỂM THỬ AI (VERIFICATION STUDIO) ──────────────────────────────────
  {
    id: 'verification-tabs',
    screen: 'verification',
    kind: 'button',
    title: '2 Tab Kiểm thử cốt lõi + Labs (“TestSprite E2E · MCP Server · Labs (2)”)',
    previewVariant: 'verification-tabs',
    meaning: 'Tập trung 2 công cụ chính: chạy E2E thật trên Chrome (TestSprite) và kết nối MCP Server cho Cursor/Claude; bấm Labs (2) để mở rộng Tự chữa Selector (Autify) & Visual Diff.',
    onClickResult: 'Chuyển giữa các mô-đun kiểm chứng runtime trong trang Kiểm thử AI.',
    impacts: ['safe-read'],
    shortcut: 'T',
    keywords: ['testsprite', 'autify', 'visual diff', 'mcp', 'kiểm thử']
  },
  {
    id: 'verification-run-btn',
    screen: 'verification',
    kind: 'button',
    title: 'Nút “Chạy PR Sandbox / Chạy Live E2E”',
    previewVariant: 'verification-run-btn',
    meaning: 'Tự đổi theo chế độ đích bạn chọn: chạy PR Sandbox dựng nhanh từ code PR (không cần bật dev server), hoặc chạy Live E2E trên Chromium thật vào URL dev server (vd: localhost:4200).',
    onClickResult: 'Hiển thị tiến độ realtime, ảnh chụp từng bước pass/fail và cho phép xuất thành file Playwright .spec.ts.',
    impacts: ['safe-read'],
    keywords: ['chạy e2e', 'sandbox', 'live app', 'chromium', 'playwright', 'visual diff']
  },
  {
    id: 'verification-self-healing',
    screen: 'verification',
    kind: 'button',
    title: 'Nút bật/tắt “Tự chữa” (Self-Healing)',
    previewVariant: 'verification-tabs',
    meaning: 'Khi bật, nếu kịch bản E2E gặp selector HTML/CSS bị đổi trong PR, PrismReview sẽ tự dò tìm phần tử thay thế tương đương để bài test không gãy oan.',
    onClickResult: 'Bật hoặc tắt khả năng tự động chữa selector ngay trong lúc chạy Playwright E2E.',
    impacts: ['safe-read'],
    keywords: ['self-healing', 'autify', 'selector', 'tự chữa']
  },

  // ── 8. RULE STUDIO, EXPORT & AI STUDIO ────────────────────────────────────
  {
    id: 'rule-import-mode',
    screen: 'studio',
    kind: 'button',
    title: 'Chế độ trích xuất Rule (“Nhanh (<1s)” / “Claude AI” / “Codex AI”)',
    previewVariant: 'rule-import-mode',
    meaning: 'Chọn công cụ đọc file AGENTS.md / CLAUDE.md / docs/*lessons*.md trong repo để sinh bộ rule dự án.',
    onClickResult: '“Nhanh (<1s)” chạy tức thì 0 token (~50ms); “Claude AI / Codex AI” tinh chỉnh tiêu đề & ngữ cảnh theo batch song song (luôn có nút Hủy).',
    impacts: ['safe-read', 'uses-ai'],
    keywords: ['trích xuất', 'rule studio', 'agents.md', 'claude.md', 'nhanh']
  },
  {
    id: 'rule-shadow-enforce',
    screen: 'studio',
    kind: 'badge',
    title: 'Chế độ Rule “Bật thật” vs “Chỉ theo dõi”',
    previewVariant: 'rule-shadow-enforce',
    meaning: 'Bật thật: rule chạy chính thức, trừ điểm PR và đưa vào nhận xét review. Chỉ theo dõi: rule chỉ ghi nhận ngầm để đo tỉ lệ báo sai trước khi bật thật.',
    onClickResult: 'Bấm để chuyển qua lại giữa Bật thật và Chỉ theo dõi bất cứ lúc nào.',
    impacts: ['writes-disk'],
    keywords: ['shadow', 'enforce', 'bật thật', 'chỉ theo dõi', 'rule', 'thử nghiệm']
  },
  {
    id: 'export-publish-modes',
    screen: 'studio',
    kind: 'button',
    title: 'Chế độ Xuất Review (“Đẩy GitHub PR” & “Copy Fix Prompt”)',
    previewVariant: 'export-publish-modes',
    meaning: 'Chọn đẩy nhận xét lên GitHub PR (Pending Draft / Comment / Request Changes / Approve) hoặc xuất thành Fix Prompt gửi trực tiếp cho Dev / AI Agent.',
    onClickResult: 'Chuyển tab xuất hoặc chọn hình thức đăng bài review — chỉ đẩy lên GitHub sau khi bạn bấm nút xác nhận cuối cùng.',
    impacts: ['github-confirm'],
    keywords: ['draft', 'approve', 'request changes', 'comment', 'github', 'fix prompt']
  },
  {
    id: 'export-fix-prompt',
    screen: 'studio',
    kind: 'button',
    title: 'Tùy chọn & Nút “Copy Fix Prompt” (kèm Repo DNA Blueprint)',
    previewVariant: 'export-publish-modes',
    meaning: 'Đóng gói toàn bộ lỗi đã chấp nhận (kèm số dòng, gợi ý sửa và chuẩn kiến trúc Repo DNA) thành 1 đoạn prompt gọn đẹp bằng Tiếng Việt hoặc Tiếng Anh.',
    onClickResult: 'Sao chép Fix Prompt vào clipboard để bạn dán ngay cho thành viên team hoặc vào Claude Code / Cursor sửa tự động.',
    impacts: ['safe-read'],
    keywords: ['fix prompt', 'copy', 'repo dna', 'blueprint', 'member']
  },
  {
    id: 'studio-cross-exam-verdict',
    screen: 'studio',
    kind: 'badge',
    title: 'Nhãn Phản biện “2/2 · 1/1 · Tĩnh · Bác bỏ”',
    previewVariant: 'studio-cross-exam-verdict',
    meaning: '2/2 (Xác thực kép): cả 2 AI độc lập đồng ý là lỗi thật; 1/1: 1 mô hình xác nhận; Tĩnh: kiểm chứng bằng bằng chứng AST/diff 0 token; Bác bỏ: khả năng cao là báo sai.',
    onClickResult: 'Giúp bạn chấp nhận hàng loạt các lỗi xác thực kép và loại bỏ nhanh lỗi bị bác bỏ.',
    impacts: ['safe-read'],
    keywords: ['2/2', '1/1', 'tĩnh', 'xác thực kép', 'bác bỏ', 'disputed']
  }
];

export const UI_GUIDE_BY_ID: ReadonlyMap<string, UiGuideEntry> = new Map(
  UI_GUIDE_CATALOG.map((entry) => [entry.id, entry])
);

export function getUiGuideEntry(id: string | null | undefined): UiGuideEntry | undefined {
  if (!id) return undefined;
  return UI_GUIDE_BY_ID.get(id);
}
