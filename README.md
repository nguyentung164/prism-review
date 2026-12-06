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
Tự sinh kịch bản E2E Playwright từ diff PR, tự chữa selector E2E bị đổi tên (Autify-style Self-Healing), chụp & kéo thanh so sánh **Visual Diff Trước ↔ Sau** bằng headless Chromium thật, và cung cấp **MCP Server (7 tools)** kết nối trực tiếp với AI Agent.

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
   - **Lớp AST 100% (0% bỏ sót):** RxJS `.subscribe()` leak, nested `.subscribe()`, thiếu `OnPush`, gọi method trực tiếp trong `.html` (`@angular/compiler`), thiếu `track`/`trackBy`, `[innerHTML]` XSS, inject trực tiếp `HttpClient` trong Component, import chéo giữa 2 feature, đặt file `const`/`model` sai thư mục, `any`/`@ts-ignore`, `console.log`, hardcode màu HEX trong `.scss`.
   - **Lớp AI Scoped (dùng tài khoản Sub công ty — hỗ trợ cả `claude` CLI và `codex` CLI):** Chia batch nhỏ gọn theo cụm Angular Triplet, xác thực lại từng dòng diff (Verifier chống comment ảo), và **lưu Checkpoint SQLite (`~/.prism-review/prism.db`)** để Resume nếu dính rate limit gói sub.
5. **AI Studio & Learning Loop:**
   - **Thẩm phán AI (Cross-Exam)**, **Tự chữa PR (Autonomous Healer)** trong git worktree cô lập, **Team Review Memory**, **Menu Bar Autopilot**, **Rule Studio** gõ luật bằng tiếng Việt tự nhiên, và **1-Click Export** đẩy Draft Review lên GitHub PR hoặc copy **Fix Prompt** tổng hợp.
6. **An toàn, Offline-First & Độc lập 100% cho macOS:**
   - **Đóng gói tự lập:** Nhúng sẵn Node.js 22 LTS + `@prism/engine` + `@ast-grep/napi` trong `PrismReview.app/Contents/Resources/engine/` — mở chạy ngay trên máy Mac trắng chưa cài Node.js.
   - **100% Offline UI:** Tự host font `Inter Variable` và `JetBrains Mono Variable`, không gọi Google Fonts CDN, CSP chặt không có inline `<script>`.
   - **Bảo mật Engine cục bộ:** Sinh token ngẫu nhiên 256-bit (`PRISM_ENGINE_TOKEN` / `X-Prism-Token`) cho từng phiên Tauri, chặn CORS từ origin ngoài loopback/Tauri.
   - **Chẩn đoán & Auto-Update:** Log Engine xoay vòng tại `~/Library/Logs/PrismReview/engine.log`, nút **Sao chép báo cáo lỗi (Diagnostics)** tự động che token/API key, và **Kiểm tra cập nhật** tự động qua GitHub Releases.

---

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
