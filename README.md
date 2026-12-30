# PrismReview — Native macOS Zero-Miss AI Code Review Workbench

Ứng dụng macOS độc lập (Tauri v2 + TypeScript/Angular AST Engine nhúng sẵn Node 22 LTS + Claude Code & Codex CLI) chuyên trị **PR Angular / TypeScript 100–300 file** với 4 tầng kiểm tra chống bỏ sót rule và trị dứt điểm bệnh *"mỗi phiên AI code 1 kiểu, đẻ file const/helper trùng, đặt sai cấu trúc repo"*.

<p align="center">
  <img src="docs/screenshots/cockpit-dark-blast-radius.png" alt="PrismReview Cockpit — Obsidian Dark & Real tsc Blast Radius" width="100%" />
  <br />
  <em>Review Cockpit (Obsidian Dark): nén 129 file → 45 nhóm, phát hiện khối code di chuyển (Semantic Diff) và bắt chính xác 4 caller ngoài PR vỡ biên dịch <code>TS2554</code> bằng <code>tsc</code> thật.</em>
</p>

## Giao diện ứng dụng

### 1. Review Cockpit — Apple Daylight Light, Angular Triplet & 5-Axis Consistency Drift
Gom `.component.ts + .html + .scss` thành 1 tab Triplet thống nhất, hiển thị thẻ lỗi `[AST 100%]` ngay trên từng dòng diff kèm biểu đồ **5 trục lệch chuẩn** (`inject()`, `Signals`, `@if/@for`, `OnPush`, `BaseApiService`) so với Repo DNA.

![PrismReview Cockpit Apple Daylight Light](docs/screenshots/cockpit-light-ast-drift.png)

### 2. Archify Studio — Sơ đồ Kiến trúc 6 Làn, Blast Radius & Trình chiếu 60s
Vẽ bản đồ phụ thuộc tương tác theo 6 làn kiến trúc (`Contracts → Core Services → Routing → UI Components → Config/Tests → Ngoài PR`) với chế độ **Thoáng dây**, tô nổi vòng lặp **Circular Dependency**, **Cross-Feature Import**, và mũi tên lỗi biên dịch `TS2554`, tích hợp luôn tab **Trình chiếu 60s** và hỗ trợ **Xuất HTML độc lập / Tải PNG / Copy Mermaid**.

![Archify Studio Architecture Graph](docs/screenshots/archify-architecture-graph.png)

### 3. Bản đồ PR (PR Briefing) & Cổng sẵn sàng Merge (Merge Readiness Gate)
Tổng hợp chốt chặn Merge (`Critical chưa xử lý`, `tsc vỡ caller ngoài PR`, `Thread GitHub`, `Trùng lặp tài sản`), cụm tính năng (`Feature Clusters`), Top rủi ro ngoài PR và đối chiếu trùng lặp Repo DNA.

![PR Briefing & Merge Readiness Gate](docs/screenshots/pr-briefing-merge-gate.png)

### 4. Verification Studio — TestSprite E2E, Autify Self-Healing & Visual Regression Diff
Tự sinh kịch bản E2E Playwright từ diff PR, tự chữa selector E2E bị đổi tên (Autify-style Self-Healing), chụp & kéo thanh so sánh **Visual Diff Trước ↔ Sau** bằng headless Chromium thật, và cung cấp **MCP Server (9 tools)** kết nối trực tiếp với AI Agent.

![Verification Studio Visual Regression Diff](docs/screenshots/verification-studio-visual-diff.png)

---

## Tính năng chính

1. **Angular Triplet Grouping & Nén nhiễu tự động (< 2 giây, $0):**
   - Tự gom bộ `.component.ts + .html + .scss + .spec.ts` thành **1 Logical Unit** duy nhất.
   - Tự động thu gọn file nhiễu (lockfile, OpenAPI/GraphQL generated, snapshots, rename thuần, format-only).
   - **Blast Radius:** Dùng TypeScript Compiler API chỉ rõ các file *nằm ngoài PR* đang gọi hàm/service/constant vừa bị sửa.
2. **Repo DNA & Duplicate Asset Detector (Chặn đẻ file `const` / `util` thừa):**
   - Quét toàn bộ repo chuẩn (`shared/`, `core/`) lập danh mục `constants`, `enums`, `utils`, `pipes`, `models` kèm **giá trị literal bên trong**.
   - Bắt sống các file `const` mới trùng tên hoặc trùng giá trị literal **ngay cả khi member đã đổi tên biến/file**, gợi ý luôn dòng `import` thay thế.
3. **Intra-PR & Repo Consistency Drift (Trị bệnh code nhiều phiên không đồng nhất):**
   - Đo độ lệch chuẩn trên 5 trục: `inject()` vs `constructor`, `Signals` vs `BehaviorSubject`, `@if/@for` vs `*ngIf/*ngFor`, `OnPush` vs `Default`, `BaseApiService` vs `HttpClient` trực tiếp.
   - Hiện biểu đồ phân bổ và danh sách file "lạc quẻ" để nhảy thẳng tới sửa.
4. **Rule Engine 2 lớp (`[AST 100%]` + Claude Code / Codex Subscription CLI):**
   - **Phân tích tĩnh bằng AST và regex:** RxJS `.subscribe()` leak, nested `.subscribe()`, thiếu `OnPush`, gọi method trực tiếp trong `.html` (`@angular/compiler`), thiếu `track`/`trackBy`, `[innerHTML]` XSS, inject trực tiếp `HttpClient` trong Component, import chéo giữa 2 feature, đặt file `const`/`model` sai thư mục, `any`/`@ts-ignore`, `console.log`, hardcode màu HEX trong `.scss`.
   - **Lớp AI Scoped (dùng tài khoản Sub công ty — hỗ trợ cả `claude` CLI và `codex` CLI):** Chia batch nhỏ gọn theo cụm Angular Triplet, xác thực lại từng dòng diff (Verifier chống comment ảo), và **lưu Checkpoint SQLite (`~/.prism-review/prism.db`)** để Resume nếu dính rate limit gói sub.
5. **AI Studio & Learning Loop:**
   - **Thẩm phán AI (Cross-Exam)**, **Tự chữa PR (Autonomous Healer)** trong git worktree cô lập, **Team Review Memory**, **Menu Bar Autopilot**, **Rule Studio** gõ luật bằng tiếng Việt tự nhiên, và **1-Click Export** đẩy Draft Review lên GitHub PR hoặc copy **Fix Prompt** tổng hợp.
6. **An toàn, Offline-First & Độc lập 100% cho macOS:**
   - **Đóng gói tự lập:** Nhúng sẵn Node.js 22 LTS + `@prism/engine` + `@ast-grep/napi` trong `PrismReview.app/Contents/Resources/engine/` — mở chạy ngay trên máy Mac trắng chưa cài Node.js.
   - **100% Offline UI:** Tự host font `Inter Variable` và `JetBrains Mono Variable`, không gọi Google Fonts CDN, CSP chặt không có inline `<script>`.
   - **Bảo mật Engine cục bộ:** Sinh token ngẫu nhiên 256-bit (`PRISM_ENGINE_TOKEN` / `X-Prism-Token`) cho từng phiên Tauri, chặn CORS từ origin ngoài loopback/Tauri.
   - **Chẩn đoán & Auto-Update:** Log Engine xoay vòng tại `~/Library/Logs/PrismReview/engine.log`, nút **Sao chép báo cáo lỗi (Diagnostics)** tự động che token/API key, và **Kiểm tra cập nhật** tự động qua GitHub Releases.

---

### Kiểm chứng rule trong Rule Studio

Rule `ast-grep` và `ast-regex` mới do AI hoặc bộ suy luận cục bộ tạo ra bắt đầu ở chế độ **Chỉ theo dõi**. Các rule đã lưu trước đây giữ nguyên chế độ.

1. Kiểm tra phạm vi file và các ngoại lệ. Thêm ít nhất một mẫu vi phạm và một mẫu hợp lệ. Dùng dòng `---` để phân tách các mẫu trong cùng một ô.
2. Chạy **Dry Run** và xem các vị trí khớp trên PR. Ví dụ, nếu chỉ cấm `localStorage.setItem`, hãy thử cả `localStorage.getItem('key')` ở ô mẫu hợp lệ.
3. Chọn **Bật thật** khi kết quả đúng với quy ước của nhóm. Khi lưu, API chạy lại các mẫu trên phiên bản rule hiện tại và từ chối bật nếu thiếu một nhóm mẫu hoặc có mẫu sai.

Nếu thanh tổng quan báo **Kiểm tra AST chưa đầy đủ**, mở cảnh báo để xem phần bị bỏ qua. Kết quả không có vi phạm trong lần quét đó chưa đủ để kết luận mọi rule đều đạt.

Khi biên dịch một rule bằng AI, nếu có đủ hai nhóm mẫu nhưng pattern chưa đạt, engine có thể gọi lại cùng provider **tối đa một lần** trong thời gian và ngân sách còn lại. Lần sửa chỉ được thay pattern và phải vượt qua bộ mẫu ban đầu. Import hàng loạt giữ một lượt gọi cho mỗi batch.

Bản sửa tự động cho JavaScript và TypeScript được thử trong bộ nhớ trên các file có trong lần review. Engine bỏ gợi ý nếu phát hiện lỗi cú pháp, lỗi kiểu mới trong file được sửa hoặc không kiểm chứng được. Khi có cấu hình TypeScript, engine dùng cả dependency trong chương trình biên dịch và kiểm tra các file import hoặc re-export liên quan. Nếu thiếu cấu hình, phạm vi thu hẹp về snapshot có sẵn. Auto-fix chỉ đề xuất thay lời gọi khi giữ nguyên đối số và thứ tự đánh giá. Kiểm tra này không thay thế build và test nghiệp vụ.

Chạy `pnpm bench:rules` để kiểm tra offline trên bộ ví dụ có nhãn. Hai tùy chọn `pnpm bench:rules codex-cli` và `pnpm bench:rules claude-cli` gửi 12 chỉ dẫn mẫu đến CLI tương ứng và có thể tiêu tốn hạn mức AI. Benchmark dùng 84 mẫu độc lập, báo riêng rule bị bỏ qua và số rule đạt kiểm tra mẫu do compiler sinh. Điểm precision và recall chỉ áp dụng cho rule đã chạy.

## Cài đặt cho macOS, Windows & Linux

Tải bộ cài phù hợp tại [GitHub Releases](https://github.com/nguyentung164/prism-review/releases):
- **macOS Apple Silicon (M1/M2/M3/M4):** `PrismReview_*_aarch64.dmg` *(đã ký Apple Developer ID & Notarized)*
- **macOS Intel:** `PrismReview_*_x64.dmg` *(đã ký Apple Developer ID & Notarized)*
- **Windows (x64):** `PrismReview_*_x64-setup.exe` (NSIS) hoặc `PrismReview_*_x64_en-US.msi`
- **Linux (x64):** `PrismReview_*_amd64.AppImage` hoặc `PrismReview_*_amd64.deb`

Tất cả bộ cài đều đã nhúng sẵn **Node.js 22 LTS + `@prism/engine`** bên trong — cài xong mở chạy ngay mà không cần cài Node.js, pnpm hay môi trường lập trình ngoài. *(Tùy chọn: cài `gh`, `claude` hoặc `codex` CLI nếu muốn bật review AI nâng cao hoặc xuất trực tiếp lên GitHub PR).*

---

## Phát triển, Kiểm thử & Đóng gói từ mã nguồn

Yêu cầu môi trường phát triển: **macOS 13+**, **Node.js 22+**, **pnpm 10+**, và **Rust (Cargo)**.

```bash
# Cài dependencies
pnpm install

# 1. Mở ứng dụng macOS (Tauri Dev Mode — khuyến nghị khi dev)
pnpm dev:tauri

# 2. Hoặc chạy Web UI + Engine riêng
pnpm dev:engine   # Terminal 1 (http://127.0.0.1:47891)
pnpm dev          # Terminal 2 (http://127.0.0.1:1420)

# 3. Kiểm tra kiểu, build, unit/security tests và UI E2E smoke test
pnpm typecheck && pnpm build && pnpm test && pnpm test:e2e

# 4. Đóng gói PrismReview.app + .dmg tự lập (kèm Node 22 LTS) & kiểm chứng "máy trắng"
pnpm build:dmg
pnpm verify:bundle

# 5. Chạy nhanh qua CLI trên PR thật của team
pnpm demo
pnpm cli dna /path/to/your-angular-repo
pnpm cli review /path/to/your-angular-repo --pr 123 --provider claude-cli --fix-prompt
```

Xem hướng dẫn chi tiết về **Apple Developer ID Code Signing**, **Notarization**, **Auto-Updater Keys** và **GitHub Actions Release** tại [`docs/RELEASE.md`](docs/RELEASE.md), hướng dẫn **Mobile Companion cho iOS / iPadOS / Android (PWA, APK & TestFlight)** tại [`docs/MOBILE_RELEASE.md`](docs/MOBILE_RELEASE.md), và lịch sử phiên bản tại [`CHANGELOG.md`](CHANGELOG.md).

---

## Cấu trúc dự án

- `packages/shared` — Hợp đồng kiểu dữ liệu, JSON Schema cho Claude/Codex CLI, bộ 21 rule mặc định và API contract.
- `packages/engine` — Git/GitHub (`gh`), Unified Diff Parser, Angular Triplet Grouper, Repo DNA Scanner, Duplicate Detector, Consistency Drift, Angular/TS AST Rules, Blast Radius, Claude/Codex Sub CLI Runners, SQLite Checkpoint (`node:sqlite`), HTTP/SSE Server (có xác thực `X-Prism-Token`) & CLI.
- `packages/fixtures` — Bộ sinh repo Angular 19 enterprise demo (128 file thay đổi mô phỏng 3 phiên code AI thực tế) + Integration Tests.
- `apps/desktop` — Ứng dụng macOS Tauri v2 + React 19 / Tailwind v4 Cockpit UI + bộ Playwright E2E smoke test (`apps/desktop/e2e/smoke.mjs`).
- `scripts/` — Script đóng gói tự lập Engine + Node 22 (`stage-engine-bundle.mjs`), ký binary nhúng (`sign-bundled-binaries.sh`) và kiểm chứng sạch "máy trắng" (`verify-standalone-bundle.mjs`).

## Giấy phép

Phát hành theo giấy phép [MIT](LICENSE).

### Kiểm tra độ chính xác khi review

Sau khi chạy `pnpm build`, dùng `pnpm bench:mutations` để kiểm tra AST và TypeScript trên một repo Git tạm. Dùng `pnpm bench:mutations both` để gửi diff giả lập tới Claude CLI và Codex CLI. Lệnh này dùng hạn mức AI và yêu cầu cả hai CLI đã đăng nhập.

Bộ mẫu có ba lỗi gồm bỏ kiểm tra null, nới lỏng điều kiện thanh toán và sai ngưỡng miễn phí vận chuyển. Thay đổi toán tử còn được ghi nhận riêng ở chế độ shadow, không tính thành lỗi thứ tư. Hai thay đổi hợp lệ kiểm tra khả năng tránh báo nhầm. Mỗi cảnh báo chỉ khớp được một nhãn. Bản chạy AI kiểm tra cả loại lỗi và trích dẫn yêu cầu. Cảnh báo thừa hoặc thiếu lượt gọi AI đều khiến kiểm tra thất bại.

Xem JSON và Markdown tại `.prism-cache/mutations/<provider>/`. Kết quả mẫu nhỏ không đại diện cho toàn bộ PR thực tế. Với các bộ nhãn chưa đầy đủ, xem thêm `golden.unscoredFindings` trước khi diễn giải precision.

### Đối chiếu nghiệp vụ và phản hồi

Trong `REVIEW.md` tại thư mục gốc hoặc module, mỗi tiêu chí nằm trên một dòng, ví dụ

```md
- [AC SHOP-42] Đơn hàng từ 100 điểm trở lên được miễn phí vận chuyển.
```

Dùng `node scripts/jira-criteria.mjs export.json customfield_12345` để chuyển trường nghiệm thu trong bản xuất Jira thành các dòng Markdown. Công cụ chỉ in kết quả, không kết nối Jira. Kiểm tra nội dung trước khi thêm vào tài liệu được phép gửi cho AI. Với lỗi điều kiện hoặc ngưỡng nghiệp vụ, engine đối chiếu trích dẫn với nội dung AI đã nhận và tài liệu áp dụng cho file đang xét. Trích dẫn chính xác vẫn cần người review kiểm tra cách diễn giải.

Engine ưu tiên tối đa 5 phản hồi báo nhầm phù hợp với phạm vi của batch, ưu tiên đoạn code và file cụ thể. Đây là ví dụ cung cấp cho model lúc review. Quyết định ẩn theo rule vẫn tuân theo cấu hình suppression của repo.

### Chạy lại lịch sử Git

Dùng `pnpm bench:history . 5` để phân tích offline 5 thay đổi gần đây có file TS, TSX hoặc HTML. Lệnh sử dụng cấu hình review hiện tại, giữ nguyên checkout và lưu báo cáo tại `.prism-cache/history/latest.json`. Dùng `pnpm bench:history . audit-reports/review-accuracy/controls.json` để chạy các cặp commit có nhãn. Một cặp chỉ có nhãn âm không đủ để tính recall.

Bản offline của `bench:mutations` kiểm tra thêm đường đi từ hàm trả về null qua một module trung gian tới nơi gọi và tách cấu hình TypeScript giữa hai package. Truy vết giới hạn ở các biểu thức được hỗ trợ, tối đa 8 lời gọi và 200 chẩn đoán mỗi project.

### Phản biện, độ tin cậy và kiểm tra bản sửa

- Chế độ `both` cho hai model đọc diff độc lập. Khi có lượt review trực tiếp, engine gửi từng nhóm tối đa 8 cảnh báo AI đang chờ xử lý cho model còn lại để phản biện. Bước này tiêu tốn thêm hạn mức và có thể bị bỏ qua do ngân sách hoặc giới hạn dịch vụ. Chỉ hiển thị kết luận khi trích dẫn khớp dòng code đã cung cấp. Bất đồng cần người kiểm tra. Hai model đồng ý vẫn có thể cùng sai.
- Điểm AI chỉ được điều chỉnh giảm khi có ít nhất 10 quyết định xác nhận hoặc báo sai cho rule trong repo. Quyết định bỏ qua được thống kê riêng. Đây là ước lượng kinh nghiệm, chưa phải xác suất đã kiểm định.
- Với điều kiện đơn giản đổi `&&` và `||` hoặc đổi so sánh bao gồm điểm biên, khung chi tiết hiển thị đoạn test Node.js dùng giá trị mẫu. Test mô phỏng hành vi cũ và mới, không chạy mã của PR và không tự xác định yêu cầu nghiệp vụ.
- Khi áp dụng bản sửa JS/TS, engine so sánh chẩn đoán trước và sau trong bộ nhớ. Cấu hình TypeScript gần file nhất cung cấp ngữ cảnh cho các file sử dụng nó. Không có cấu hình thì phạm vi kiểm tra giới hạn ở file được sửa.
- Để tự chạy test sau khi sửa trên repo tin cậy, đặt biến môi trường `PRISM_FIX_TEST_COMMANDS` cho tiến trình engine. Giá trị là JSON ánh xạ đường dẫn thực tuyệt đối của repo tới mảng lệnh, ví dụ `{"/absolute/path/to/trusted-project":["pnpm","test"]}`. Chỉ bật với mã bạn tin cậy, vì test chạy với quyền của người dùng. Sau 120 giây hoặc nếu lệnh lỗi, engine khôi phục file vừa sửa nếu nội dung vẫn khớp. Không hoàn tác những file khác do test tạo hoặc sửa.

### Thu thập nhãn từ quyết định review

Chạy `node scripts/export-history-labels.mjs .` để đọc SQLite của Prism ở chế độ chỉ đọc. Script xuất các quyết định về cảnh báo tĩnh trên dòng mới, có đủ mã commit gốc và đích. Các quyết định xung đột, bỏ qua, review working tree và cảnh báo AI không được dùng làm nhãn cho benchmark offline. Kiểm tra nhãn trong `.prism-cache/history/decisions.json` trước khi chạy `pnpm bench:history . .prism-cache/history/decisions.json`. Benchmark có nhãn bỏ qua danh sách ẩn cảnh báo của repo để tránh dùng đáp án trong lúc chấm. Cần bổ sung lỗi đã bị bỏ sót từ nguồn độc lập để đo recall thực tế.

### Benchmark tách khỏi bộ phát triển

Dùng `pnpm bench:mutations` khi sửa engine. Sau khi chốt phiên bản, chạy `pnpm build`, `node --test scripts/holdout/score.test.mjs` và `pnpm bench:holdout`. Lệnh `pnpm bench:holdout both` gọi Claude và Codex thật trên repo giả lập, có tính vào hạn mức AI. Báo cáo từng lượt nằm trong `.prism-cache/holdout/`. Có thể đối chiếu phiên bản đã đo bằng `shasum -a 256 -c audit-reports/holdout-v1/manifest.sha256`.

- Bộ v1 có 24 hàm TypeScript với hai đầu vào mỗi hàm. Script chạy cả hai phiên bản trước khi chấm, xác nhận bản gốc qua mọi ví dụ và bản sửa chỉ làm hỏng các hàm mang nhãn lỗi. Chỉ mã mẫu cố định được thực thi. Nhãn, đáp án và đầu vào kiểm tra được giữ ngoài repo tạm gửi cho AI.
- Mỗi lỗi chỉ nhận một điểm khi báo đúng file và dòng vừa thêm, đúng nhóm AI logic hoặc rule nullability tương ứng. Báo trùng và cảnh báo ngoài nhãn được tính thừa. Shadow được tách riêng. Đọc `predictions` để kiểm tra thêm nội dung lập luận. Điểm tự động theo vị trí không chứng minh AI hiểu đúng nguyên nhân.
- Báo cáo có khoảng Wilson 95% để minh họa độ bất định do số mẫu nhỏ. Các trường hợp nằm chung một diff nên không thể xem như 24 PR độc lập. Brier chỉ đo độ tin cậy của các cảnh báo AI được phát ra. Điểm càng thấp càng tốt. Repo mới không có lịch sử phản hồi nên không thể suy ra hiệu quả điều chỉnh điểm.
- Bộ này do người xây dựng engine soạn và đã công khai sau khi chấm. Dùng lại để kiểm tra hồi quy. Sau khi tối ưu theo kết quả v1, cần bộ mới để đánh giá khả năng tổng quát.

### Kiểm tra hợp đồng bằng ví dụ

Đặt comment ngay trên khai báo hàm, ví dụ

```ts
// @example minutes(2) => 120
export function minutes(hours: number) {
  return hours * 60;
}
```

Rule `ts-example-regression` diễn giải AST của hàm cũ và mới trên đầu vào JSON nguyên thủy, hỗ trợ biến const, điều kiện đơn giản và phép tính. Chỉ báo nếu ví dụ giữ nguyên, bản cũ đúng và bản mới sai. Bản đầu giới hạn ở hàm có một dòng thay đổi và các hunk có số dòng thêm và xóa bằng nhau. Không chạy lời gọi tùy ý trong PR. Ví dụ lỗi thời vẫn cần người xác nhận.

Điều chỉnh độ tin cậy dùng riêng lịch sử từng repo, provider và rule. Engine loại quyết định từ lần review hiện tại và cảnh báo shadow. Với tối thiểu 10 nhãn hợp lệ, engine chỉ giảm điểm khi điểm gốc vượt cận trên Wilson 95% của tỷ lệ xác nhận. Đây là quy tắc thận trọng, cần dữ liệu phản hồi độc lập để kiểm định.

### Kiểm tra gộp cảnh báo và tái hiện lỗi AST

Chạy `pnpm build`, sau đó dùng `pnpm bench:holdout ast-only v2` hoặc `pnpm bench:holdout both v2`. Thay `v2` bằng `v1` để kiểm tra hồi quy. Chế độ `both` dùng hạn mức Claude và Codex. V2 gồm 24 hàm mới, trong đó có 12 thay đổi hợp lệ và 12 lỗi. Sáu lỗi có thể phát hiện qua kiểm tra null của TypeScript. Các hàm đều là mẫu tổng hợp có mô tả hành vi mong đợi.

Trong báo cáo JSON, `labels[].outcomes` chứa đầu vào, kết quả mong đợi và kết quả hoặc ngoại lệ của bản sửa. Script dừng trước khi review nếu bản gốc sai hoặc nhãn không khớp với kết quả thực thi. Đối chiếu từng ID trong `predictions` với `labels` để phân biệt lỗi đã tái hiện với nhận định chỉ dựa trên vị trí. Phạm vi của bằng chứng này giới hạn ở ví dụ đã chạy.

Bộ gộp kiểm tra cả dòng, yêu cầu trích dẫn và phần biểu thức đã thay đổi. Với hai nhận xét logic từ các model khác nhau, khi hai trích dẫn cùng chứa một token sửa duy nhất, cùng rule và cùng yêu cầu, engine có thể gộp cả khi tiêu đề khác ngôn ngữ. Cùng dòng vẫn có thể có nhiều lỗi. Các chẩn đoán TypeScript khác thông điệp được giữ riêng.

Bộ `v3` gồm 18 hàm bổ sung. Chạy `pnpm bench:holdout ast-only v3` hoặc `pnpm bench:holdout both v3`. Khi chỉ một AI trích dẫn yêu cầu, engine kiểm tra thêm phép tính đơn giản hoặc tên phương thức đã thay đổi mà cả hai báo cáo cùng nhắc tới. Với callback có thể rỗng và truy cập thuộc tính, ưu tiên thông báo TypeScript khi xác định cùng đối tượng. Các báo cáo trước và sau khi chỉnh bộ gộp được lưu riêng trong `audit-reports/precision-v2`. Cả ba bộ đã dùng để cải tiến engine nên kết quả chạy lại là kiểm tra hồi quy.

Chạy `pnpm bench:ast` để kiểm tra 11 rule AST Angular/TypeScript/SCSS trên hai bộ code có nhãn theo dòng, không dùng AI. Mỗi bộ có cả lỗi thật và code hợp lệ dễ bị báo nhầm. Kết quả từng lượt nằm trong [audit-reports/ast-controls](audit-reports/ast-controls/README.md).

### Bộ rule theo từng project

Engine đọc manifest ở đúng commit đang review (`package.json`, `pom.xml`, Gradle, `pyproject.toml`, `go.mod`, `.csproj`, `composer.json`, `Gemfile`, `Cargo.toml`, `pubspec.yaml`) để biết từng project dùng framework nào, phiên bản nào (`packages/engine/src/analyzer/project-profile.ts`). Bước này không gọi AI. Manifest thiếu hoặc hỏng thì engine dựa vào `import` trong file. Nếu repo có lockfile (npm, pnpm, Yarn, uv, Poetry, Composer, Bundler, Cargo, pub, NuGet, Gradle…), phiên bản lấy theo bản thật sự được cài.

- Mỗi file chỉ nhận rule của project chứa nó. Rule khai báo stack cần có bằng `requires`, có thể kèm khoảng phiên bản, ví dụ `[{ stack: 'angular', min: 17 }]`.
- Mỗi lượt gọi AI chỉ chứa file của một project, kèm stack, phiên bản và danh sách lỗi đặc thù của framework đó.
- Rule Studio hiện stack tìm được và mặc định chỉ liệt kê rule áp dụng cho repo.
- File Java, SQL, Python, Dart… được chấm rủi ro theo tầng và nội dung thay đổi, nên logic nghiệp vụ được gửi cho AI. DTO, test và log thường không được gửi.
- AI báo được lỗi do xoá dòng (mất điều kiện, mất kiểm tra null) khi trích đúng dòng đã xoá. Engine đối chiếu với diff trước khi hiển thị.

### Kiểm chứng phát hiện của AI

Lượt đọc đầu của AI chỉ thấy phần thay đổi. Sau đó mỗi phát hiện được đối chiếu với toàn bộ file, nơi gọi, hàm được gọi, class liên quan và mô tả của PR (`packages/engine/src/ai/proof.ts`). Bước này gọi thêm AI, dùng cùng model và hạn mức.

- Có tình huống cụ thể gây lỗi: giữ là lỗi. Chưa đủ bằng chứng, hoặc đúng nhưng không gây lỗi khi chạy: chuyển thành "Góp ý".
- Bị bác bỏ thì ẩn đi, nhưng chỉ khi AI trích được dòng code có thật làm căn cứ.
- Nếu lượt kiểm chứng không chạy được (lỗi hoặc hết hạn mức), phát hiện mang nhãn "Chưa kiểm chứng".
- File dài được chia thành nhiều phần thay vì bị cắt. Quy tắc của team đọc ở commit gốc của PR.

Với Doma và JPA, engine còn đối chiếu `alias.cột` trong file SQL với class entity ánh xạ bảng đó (`sql-unknown-column`), không dùng AI. Nếu câu SQL khác trong repo mâu thuẫn với class thì rule bỏ qua bảng đó.

### Giữ code đồng nhất

Phần này không dùng AI và áp dụng cho TypeScript/JavaScript.

- **Hàm bị chép lại** (`dna-copied-code`): so nội dung từng hàm mới, kể cả hàm trong class, với mọi hàm trong repo. Tên biến, kiểu dữ liệu và cách xuống dòng được bỏ qua nên đổi tên vẫn bắt được. Code chỉ chuyển chỗ thì không báo.
- **Sửa một bản, quên bản kia** (`dna-copy-drift`): hai hàm trước đây giống hệt nhau, PR chỉ sửa một.
- **Hằng số và model trùng**: chỉ là lỗi khi giống hoàn toàn thứ đã nằm ở chỗ dùng chung. Giống một phần, hoặc bản gốc nằm trong feature khác, là góp ý.
- **Lệch phong cách** (`drift-*`): chỉ báo khi PR đưa phong cách khác vào. File đã viết như vậy từ trước thì bỏ qua, nhiều file cùng lệch thì gộp thành một góp ý.
- **Sai chỗ** (`struct-unusual-folder`, `struct-unusual-import`): thư mục chuẩn lấy từ chính repo. Từ 90% file cùng loại nằm dưới một thư mục thì file mới đặt chỗ khác mới được góp ý.

Hai hàm làm cùng một việc nhưng viết khác nhau hoàn toàn thì phần này không nhận ra, phải nhờ AI.

### Cổng kiểm chứng cảnh báo tĩnh

Mọi cảnh báo tĩnh, ở mọi ngôn ngữ, đi qua cùng một cổng trước khi hiển thị (`packages/engine/src/analyzer/finding-gate.ts`):

- Cảnh báo về phong cách hoặc hiệu năng mang nhãn "Góp ý", tối đa mức Medium và hầu như không trừ điểm. Chỉ cảnh báo có bằng chứng gây hại mới được coi là lỗi. Mức độ do team tự đặt trong Rule Studio được giữ nguyên.
- Engine chạy lại rule trên tối đa 60 file cùng loại ở bản trước PR. Nếu từ 25% file đã viết như vậy, các góp ý của rule đó gộp thành một dòng.
- Bản sao lưu nằm ngoài mọi dự án được build không bị báo. File rời khác chỉ bị báo khi là lỗi.
- Phần "Phạm vi kiểm tra tĩnh" cho biết mỗi ngôn ngữ được kiểm tra tới mức nào, kể cả ngôn ngữ chưa được kiểm tra.

Ngoài TypeScript và Angular, engine kiểm tra cú pháp Java, Python, Go, C#, PHP, Ruby, Rust, C/C++ (tree-sitter) và SQL, gồm Doma và MyBatis. Rule được chia theo ngôn ngữ và framework (`java-*`, `spring-*`, `doma-*`, `sql-*`…), bật tắt được trong Rule Studio. Không có kiểm tra kiểu cho các ngôn ngữ này.

### Lỗi biên dịch trong test

PrismReview mặc định cảnh báo riêng cho lỗi trong file `.spec.*` và `.test.*` của TypeScript/JavaScript. Đặt biến môi trường `PRISM_BLOCK_TEST_ERRORS=1` khi khởi động engine để các lỗi này chặn merge. Chạy lại review để áp dụng cấu hình hoặc phân loại kết quả cũ. Kiểm tra TypeScript không xác nhận lệnh build ứng dụng đã chạy thành công.
