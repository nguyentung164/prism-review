# PrismReview — Native macOS Zero-Miss AI Code Review Workbench

Tiện ích macOS (Tauri v2 + TypeScript/Angular AST Engine + Claude Code & Codex CLI) chuyên trị **PR Angular / TypeScript 100–300 file** với 4 tầng kiểm tra chống bỏ sót rule và trị dứt điểm bệnh *"mỗi phiên AI code 1 kiểu, đẻ file const/helper trùng, đặt sai cấu trúc repo"*.

<p align="center">
  <img src="docs/screenshots/cockpit-dark-blast-radius.png" alt="PrismReview Cockpit — Obsidian Dark & Real tsc Blast Radius" width="100%" />
  <br />
  <em>Review Cockpit (Obsidian Dark): nén 129 file → 45 nhóm, phát hiện khối code di chuyển (Semantic Diff) và bắt chính xác 4 caller ngoài PR vỡ biên dịch <code>TS2554</code> bằng <code>tsc</code> thật.</em>
</p>

## Giao diện ứng dụng

### 1. Review Cockpit — Apple Daylight Light, Angular Triplet & 5-Axis Consistency Drift
Gom `.component.ts + .html + .scss` thành 1 tab Triplet thống nhất, hiển thị thẻ lỗi `[AST 100%]` ngay trên từng dòng diff kèm biểu đồ **5 trục lệch chuẩn** (`inject()`, `Signals`, `@if/@for`, `OnPush`, `BaseApiService`) so với Repo DNA.

![PrismReview Cockpit Apple Daylight Light](docs/screenshots/cockpit-light-ast-drift.png)

### 2. Archify Studio — Sơ đồ Kiến trúc 6 Làn & Blast Radius
Vẽ bản đồ phụ thuộc tương tác theo 6 làn kiến trúc (`Contracts → Core Services → Routing → UI Components → Config/Tests → Ngoài PR`), tô nổi vòng lặp **Circular Dependency**, **Cross-Feature Import**, và mũi tên lỗi biên dịch `TS2554`, hỗ trợ **Xuất HTML độc lập / Tải PNG / Copy Mermaid**.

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
5. **Review Cockpit macOS Native + Learning Loop:**
   - Giao diện Obsidian Dark & Apple Daylight Light, điều khiển bàn phím (`⌘K`, `1`–`5`, `j`/`k`, `a`/`d`).
   - **Rule Studio:** Gõ rule bằng tiếng Việt tự nhiên → biên dịch thành AST/Scoped Rule lưu tại `.review-rules/`. Đánh dấu *False Positive* để tool tự học gu review của team.
   - **1-Click Export:** Đẩy Draft Review trực tiếp lên từng dòng trên GitHub PR (qua `gh` CLI) hoặc Copy **Fix Prompt** tổng hợp gửi lại cho member/AI fix sạch trong 1 lượt.

---

## Cách chạy nhanh

### 1. Mở ứng dụng macOS (Tauri Dev Mode — khuyến nghị khi dev)
```bash
pnpm dev:tauri
```
*(Tauri tự động bật Engine server ở `http://127.0.0.1:47891` nếu chưa chạy, và mở cửa sổ macOS native. Bạn có thể bấm ngay nút **"Chạy thử ngay: Demo PR Angular 120+ file"** để trải nghiệm trên repo demo 128 file có sẵn).*

### 2. Hoặc chạy bản macOS `.app` đã đóng gói
Sau khi build bằng `pnpm build:tauri`, mở trực tiếp:
```bash
open apps/desktop/src-tauri/target/release/bundle/macos/PrismReview.app
```

### 3. Hoặc chạy chế độ Web + Engine riêng
```bash
# Terminal 1: Engine API + SSE
pnpm dev:engine

# Terminal 2: Cockpit UI
pnpm dev
```

### 4. Chạy nhanh qua CLI trên PR thật của team
```bash
# Test nhanh trên repo demo 128 file (AST + Repo DNA)
pnpm demo

# Quét Repo DNA của dự án Angular thật
pnpm cli dna /path/to/your-angular-repo

# Review 1 GitHub PR bằng AST + Claude Code Sub CLI (hoặc codex-cli / both / ast-only)
pnpm cli review /path/to/your-angular-repo --pr 123 --provider claude-cli --fix-prompt
```

## Cấu trúc dự án

- `packages/shared` — Hợp đồng kiểu dữ liệu, JSON Schema cho Claude/Codex CLI, bộ 21 rule mặc định và API contract.
- `packages/engine` — Git/GitHub (`gh`), Unified Diff Parser, Angular Triplet Grouper, Repo DNA Scanner, Duplicate Detector, Consistency Drift, Angular/TS AST Rules, Blast Radius, Claude/Codex Sub CLI Runners, SQLite Checkpoint (`node:sqlite`), HTTP/SSE Server & CLI.
- `packages/fixtures` — Bộ sinh repo Angular 19 enterprise demo (128 file thay đổi mô phỏng 3 phiên code AI thực tế) + Integration Tests.
- `apps/desktop` — Ứng dụng macOS Tauri v2 + React/Tailwind v4 Cockpit UI.
