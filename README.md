# PrismReview — Native macOS Zero-Miss AI Code Review Workbench

Tiện ích macOS (Tauri v2 + TypeScript/Angular AST Engine + Claude Code & Codex CLI) chuyên trị **PR Angular / TypeScript 100–300 file** với 4 tầng kiểm tra chống bỏ sót rule và trị dứt điểm bệnh *"mỗi phiên AI code 1 kiểu, đẻ file const/helper trùng, đặt sai cấu trúc repo"*.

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
