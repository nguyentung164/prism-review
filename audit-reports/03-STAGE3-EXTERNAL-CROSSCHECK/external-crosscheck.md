# Stage 3 — Đối Chiếu Độc Lập Bằng Công Cụ Ngoài & Tài Liệu Chính Thức (External Ground-Truth Cross-Check)

- **Thời điểm thực hiện:** 2026-12-06 10:30–10:34 (UTC+7)
- **Run đối chiếu mẫu:** `run-mxav8vgu-76f879` (`ast-only` trên `packages/fixtures/demo-angular-repo`, `main...feature/mega-checkout-and-crm`)
- **Script đối chiếu độc lập (0% dùng chung code TypeScript với PrismReview):** [crosscheck.py](file:///Users/quang-tung/.t3/scratch/2026-12-05-hien-tai-toi-muon-lam-467174e3/audit-reports/03-STAGE3-EXTERNAL-CROSSCHECK/crosscheck.py)
- **Kết quả thô JSON:** [crosscheck-output-v2.json](file:///Users/quang-tung/.t3/scratch/2026-12-05-hien-tai-toi-muon-lam-467174e3/audit-reports/03-STAGE3-EXTERNAL-CROSSCHECK/crosscheck-output-v2.json)

---

## 1. Bảng Đối Chiếu Dữ Liệu Thực Tế (External Tool vs PrismReview Engine)

| Hạng mục kiểm chứng | Công cụ ngoài / Ground-Truth | Kết quả từ công cụ ngoài | Kết quả từ PrismReview Engine | Kết luận |
|---|---|---|---|---|
| Tổng số file thay đổi | `git diff -M --numstat main...HEAD` | **129** file (0 thiếu, 0 trùng) | **129** file (`summary.totalFiles=129`) | **KHỚP 100%** |
| Tổng dòng thêm / xóa | `git diff -M --numstat main...HEAD` | **+2,886 / -35** (0 file sai lệch) | **+2,886 / -35** | **KHỚP 100%** |
| Số file nhiễu thu gọn | Đối chiếu từng file `isNoise` | **44** file | `summary.noiseFilesCollapsed = 44` | **KHỚP 100%** |
| Vòng lặp phụ thuộc (Circular) | Python Tarjan SCC độc lập trên 105 file `.ts` | **1 vòng lặp**: `crm-export.service.ts ⇄ crm-sync.service.ts` | **1 cạnh circular**: `CrmExportService ⇄ CrmSyncService` | **KHỚP 100%** |
| Blast Radius (external callers `!inPr`) | Python reverse-import graph độc lập | **21** file ngoài PR (`BaseApiService`: 20, `order.constants.ts`: 21) | **21** file ngoài PR (`BaseApiService`: 20, `order.constants.ts`: 21) | **KHỚP 100%** |
| **Gán lỗi Compiler vào Blast Radius** | Đọc trực tiếp `dashboard-metrics.service.ts:18` & `base-api.service.ts:26` | Lỗi `TS2554 (Expected 1-2 arguments, but got 4)` **chỉ do `BaseApiService.getPaged()`**, KHÔNG do `order.constants.ts` | Gắn `compilerBroken: true, TS2554` cho **CẢ `BaseApiService` LẪN `order.constants.ts`** (4 caller bị đổ oan cho `order.constants.ts`) | **LỆCH — LỖI LOGIC (`EXT-01`)** |
| **Consistency Drift 5 trục** | Quét toàn bộ file `.ts`/`.html` trong PR | `inject()` 17 vs ctor 10; `Signals` 18 vs BS 8; `OnPush` 15 vs Default 9; `BaseApi` 16 vs `HttpClient` 10 | `inject()` 11 vs ctor 10; `Signals` 12 vs BS 8; `OnPush` 10 vs Default 9; `BaseApi` 11 vs `HttpClient` 10 | **CẦN KIỂM TRA (`EXT-02`)** — 5 file `modified` bị loại khỏi mẫu tính drift |
| E2E Broken Selectors (Self-Healing) | Quét `e2e/checkout.e2e.spec.ts` đối chiếu toàn bộ `data-testid` trong `src/**/*.html` | **2** selector gãy: `coupon-apply-btn`, `checkout-submit-btn` | **2** đề xuất heal chính xác: `promo-code-apply-btn` (L13), `checkout-confirm-order-btn` (L14) | **KHỚP 100%** |
| Findings Count & Anchoring | Tự tính tổng từ mảng `findings[]` và kiểm tra từng `line` thuộc diff hunk & biên file | 262 findings: `ast=171, consistency=46, structure=33, duplicate=10, security=2`; 0 lỗi ngoài hunk; 0 lỗi vượt dòng file; 0 lệch `unit.findingCounts` | `summary.countsByCategory/Severity/Decision` khớp từng đơn vị | **KHỚP 100%** |
| Duplicate Detector vs Findings | Đếm `run.duplicates[]` vs `findings[category='duplicate']` | `duplicates[] = 7` (từ Repo DNA), thêm 3 `hygiene-copy-paste-block` = 10 findings | `countsByCategory.duplicate = 10`, `duplicates.length = 7` | **Ghi nhận đối chiếu UI Stage 4** (tránh user hiểu nhầm số 7 trên Inspector vs số 10 trên tab Duplicate!) |
| SQLite `ai_usage_log` vs `/api/ai/budget` | Truy vấn trực tiếp `sqlite3 ~/.prism-review/prism.db` theo múi giờ local `+07` | 0 rows, 0 cache entries, today=$0, month=$0 | today=$0, month=$0 (khớp) — sẽ test lại khi có bản ghi AI thật ở Stage 4 | **KHỚP (Baseline 0)** |
| Path Traversal `/api/repo/file-slice` | Probe trực tiếp `../../../../../../etc/hosts` & `/etc/hosts` | Phải chặn (403) | HTTP `403 Access denied: filePath must stay within repoPath` | **PASS** (vẫn sẽ kiểm tra symlink & prefix-collision trong C8) |
| **CORS Engine API `127.0.0.1:47891`** | Gửi `Origin: https://evil.example.com` tới `GET /api/health` | Chỉ nên cho phép local origins (`127.0.0.1:1420`, `localhost:1420`, `tauri://localhost`) | Trả về `Access-Control-Allow-Origin: *` với đầy đủ `GET, POST, PATCH, PUT, DELETE` | **LỖI BẢO MẬT CAO (`EXT-03`)** |
| MCP Server (`node packages/engine/dist/cli.js mcp`) | Gửi trực tiếp frame JSON-RPC 2.0 `initialize` + `tools/list` qua stdio | Trả JSON-RPC hợp lệ | Trả `protocolVersion: 2024-11-05` + danh sách tool schemas hợp lệ | **PASS** |

---

## 2. Đối Chiếu Tài Liệu Web Chính Thức (External Web References)

1. **Anthropic Claude & OpenAI API Pricing vs [pricing.ts](file:///Users/quang-tung/.t3/scratch/2026-12-05-hien-tai-toi-muon-lam-467174e3/packages/engine/src/ai/pricing.ts):**
   - **Phát hiện `EXT-04`:** Trong `pricing.ts:159`, giá `o3` đang hardcode `$10.00 / $40.00` per 1M tokens — đã lỗi thời so với giá chính thức OpenAI (`o3`: `$2.00` input / `$8.00` output / `$0.50` cached; `gpt-5`: `$1.25 / $10.00`; `o4-mini`: `$1.10 / $4.40`). Ngoài ra giá Claude Opus/Sonnet/Haiku cần đối chiếu kỹ với model thật của `claude` CLI và kiểm tra cách tính `cache_creation_input_tokens` (1.25×) và OpenAI `cached_input_tokens` (đã nằm trong `input_tokens` hay tách riêng — chờ C8 đối chiếu sâu!).
2. **Tỷ giá USD/VND chính thức (SBV & Vietcombank 2026):**
   - SBV trung tâm ~25,700 VND, Sở GD mua ~25,500 VND, Vietcombank bán ~26,280 VND. Mặc định `DEFAULT_USD_TO_VND_RATE = 25_500` nằm trong biên thực tế và người dùng tự chỉnh được.
3. **GitHub REST API (`POST /repos/{owner}/{repo}/pulls/{pull_number}/reviews`):**
   - Theo tài liệu chính thức GitHub: để tạo **Draft (PENDING)** review phải **bỏ qua `event` (hoặc `null`)**; comment inline bắt buộc có `path`, `line`, `side` (`LEFT`/`RIGHT`) và dòng phải nằm trong diff hunk hiện tại (nếu nằm ngoài hunk GitHub trả HTTP 422 hỏng cả batch). Dùng làm chuẩn đối chiếu cho C7 (`github.ts`).
4. **Angular 19 Official Docs (`angular.dev`):**
   - `takeUntilDestroyed()` hợp lệ không cần tham số `DestroyRef` khi gọi trong injection context (constructor / field initializer), và bắt buộc truyền `DestroyRef` ngoài injection context.
   - Gọi Signal trong template (`{{ count() }}`, `@for (item of items(); track item.id)`) là chuẩn chính thức của Angular 19 với `OnPush` — **tuyệt đối không được báo nhầm** thành `ng-template-method-call`! Dùng làm chuẩn đối chiếu cho C4 (`angular-ast-rules.ts`).

---

## Pass 2 — Post-Fix External Ground-Truth Re-Verification (2026-12-06 11:44 UTC+7)

Chạy lại độc lập `python3 audit-reports/03-STAGE3-EXTERNAL-CROSSCHECK/crosscheck.py` trên phiên demo mới sau khi build & khởi động lại Engine (`run-mxbcwc7i-8bd963`, output đầy đủ tại [crosscheck-output-postfix.json](file:///Users/quang-tung/.t3/scratch/2026-12-05-hien-tai-toi-muon-lam-467174e3/audit-reports/03-STAGE3-EXTERNAL-CROSSCHECK/crosscheck-output-postfix.json)):

| Hạng mục đối chiếu ngoài | Pass 1 (Trước fix) | Pass 2 (Sau fix — `run-mxbcwc7i-8bd963`) | Trạng thái |
|---|---|---|---|
| **Git Diff (`git diff -M --numstat`)** | 129 files, `+2886 / -35`, 44 noise | `129 === 129`, `+2886 === +2886`, `-35 === -35`, `44 === 44`, `0` mismatch | **MATCH 100%** |
| **CORS Evil Origin (`Origin: https://evil.example.com`)** | **FAIL**: HTTP `200`, `Access-Control-Allow-Origin: *` | **PASS**: HTTP **`403 Forbidden`**, `Access-Control-Allow-Origin: null` (`{"error":"Forbidden: Origin not allowed"}`) | **FIXED & VERIFIED** |
| **Path Traversal (`../../../../etc/hosts` & `/etc/hosts`)** | HTTP `403` (`leaked: false`) | HTTP **`403`** (`leaked: false`) + bảo vệ thêm `realpath` symlink & binary | **PASS** |
| **Compiler Attribution (`EXT-01` / `S2-C4-NEW-01`)** | **FAIL**: `order.constants.ts` bị gán oan 4 lỗi `TS2554` (bleed từ `BaseApiService`) | **PASS**: `BaseApiService` = `4` broken (`TS2554`), `order.constants.ts` = **`0`** broken (`[]`), 4/4 `BROKEN EDGE` chỉ xuất phát từ `BaseApiService` | **FIXED & VERIFIED** |
| **Graph Stats Invariant + Uncapped Blast Radius** | `externalImpactCount: 14` (không có tổng `21`) | `prNodeCount(28) + externalImpactCount(14) = totalNodes(42)`, đồng thời `totalExternalImpactCount: 21`, `omittedExternalNodes: 7`, `brokenExternalCount: 4` | **FIXED & VERIFIED** |
| **Archify Validation Score (`S1-C5-02`)** | Bị trừ điểm oan còn `68/100` do PR findings | **74/100** (chỉ trừ lỗi bố cục đồ thị, giữ nguyên cảnh báo kiến trúc PR trong `issues`) | **FIXED & VERIFIED** |
| **Archify HTML Export (`S1-C5-08`)** | Có bug `RISK_ORDER[tier] \|\| 4` đẩy Critical (`0`) xuống cuối | `has RISK_ORDER \|\| 4 bug: False` (`160,914` bytes HTML sạch) | **FIXED & VERIFIED** |
| **Tarjan SCC Circular Cycles** | 1 vòng (`CrmExportService ⇄ CrmSyncService`) | Khớp 100% (`circularCycleCount: 1`, hỗ trợ chu trình ≥3 node & bỏ qua `import type`) | **MATCH 100%** |
| **E2E Self-Healing (`demo-angular-repo`)** | 2/2 selector gãy (`coupon-apply-btn`, `checkout-submit-btn`) | `MATCH_broken_count: true` (`2/2`, confidence `0.99`) | **MATCH 100%** |
| **Findings Line Bounds & Math Integrity** | 262 findings, 0 out-of-hunk | **246 findings** (giảm false positives), `0` outside-hunk, `0` out-of-bounds, `0` unit count mismatch | **MATCH 100%** |
| **AI Official Pricing (`pricing.ts`)** | `o3` $10/$40, `gpt-5` chưa cập nhật, `opus-4-5` $15/$75 | `o3` **$2/$8**, `gpt-5` **$1.25/$10 (0.1x cache)**, `claude-opus-4-5` **$5/$25** (khớp tài liệu chính thức OpenAI & Anthropic) | **FIXED & VERIFIED** |
