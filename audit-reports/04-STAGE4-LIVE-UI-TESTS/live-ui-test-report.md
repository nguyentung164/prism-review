# Stage 4 — Báo Cáo Kiểm Thử UI Thực Tế & Đối Chiếu Số Liệu (Pass 1 — Baseline Trước Khi Fix)

- **Thời điểm thực hiện:** 2026-12-06 10:35–10:46 (UTC+7)
- **Môi trường chạy thật:** Desktop Vite UI (`http://127.0.0.1:1420`) kết nối trực tiếp PrismReview Engine (`http://127.0.0.1:47891`) + SQLite thật (`~/.prism-review/prism.db`) + Repo thật (`packages/fixtures/demo-angular-repo`)
- **Trình duyệt kiểm thử:** Chromium Preview (`1440×900` & `1280×800`), kiểm tra cả **Obsidian Dark** và **Apple Daylight Light**

---

## 1. Bảng Đối Chiếu 100% Số Liệu Hiển Thị Trên UI vs Engine API vs Ground-Truth Độc Lập (Stage 3)

| Màn hình | Thành phần / Chỉ số trên UI | Giá trị quan sát trên UI | Giá trị API / Engine | Giá trị Ground-Truth ngoài (`git`/Python/disk) | Kết quả |
|---|---|---|---|---|---|
| **S01 Launchpad** | Health pills (`gh`, `Claude`, `Codex`, `Apple Silicon`) | `gh ✓`, `Claude ✓`, `Codex ✓`, `Apple Silicon` | Khớp `/api/health` | Khớp `which gh/claude/codex` | **PASS** |
| **S01 Launchpad** | Phiên gần đây | `23` phiên | `GET /api/runs` = 23 | `sqlite3 COUNT(*)` = 23 | **PASS** |
| **S01 Launchpad** | Chưa commit banner | `1 file chưa commit` | `/api/repo/info` | `git status --porcelain` = `?? .review-rules/` (1) | **PASS** |
| **S01 Launchpad** | PR card số file & dòng | `129 files`, `+2886 -35` | `pr.changedFiles=129`, `+2886/-35` | `git diff -M --numstat` = 129f, `+2886/-35` | **PASS** |
| **S01 Launchpad** | Ước tính chi phí Claude | `~60.9K tok · $0.342 (≈ 8.716 đ) -71% tối ưu · 10 batch` | `/api/ai/estimate` | `0.3418 × 25,500 ≈ 8,716 đ` | **PASS** |
| **S01 Launchpad** | Tab tên nguồn PR của demo repo | **`GitHub PRs 1`** cho nhánh local không có remote | `repo/info` gộp local branch vào `prs[]` | `demo-angular-repo` không có GitHub remote | **FAIL (`UI-11` / `S1-C1-21`)** |
| **S01 Launchpad** | Nút CTA chính `Bắt đầu Review` ở `1440×900` | Bị đẩy xuống `y=896..928` **tràn khỏi đáy màn hình** dù phía trên trống ~250px | — | — | **FAIL (`UI-10`)** |
| **S02 TitleBar** | Badge nút `Sơ đồ` | **`15`** (`14 + 1`) | `archGraph.stats.externalImpactCount (14) + circular (1)` | **21** file ngoài PR + 1 circular = **22** | **FAIL (`UI-01` / `S1-C2-10`)** |
| **S02 TitleBar** | Badge nút `Kiểm thử AI` | `2` (`2 selector E2E bị gãy`) | `/self-healing` = 2 | Python E2E vs HTML = 2 | **PASS** |
| **S04 SummaryBar** | Điểm sức khỏe & tỉ lệ nén | `29`, `129 → 45 nhóm` (bị cắt chữ thành **`129 → 45 nhón`** ở 1280px!) | `healthScore=29`, `totalFiles=129`, `logicalUnits=45` | `git`=129f, 45 nhóm | **FAIL (`UI-03` ở 1280px)** |
| **S04 SummaryBar** | 5 Tab đếm lỗi | `Tất cả 262` = `Trùng lặp 10` + `Lệch chuẩn 46` + `Lỗi cứng 204` + `AI & Thủ công 2` | Tổng 262 khớp từng danh mục | Python đếm mảng `findings[]` = 262 | **PASS số / Lệch nhãn Tab 5 (`UI-02`)** |
| **S04 Priority Strip** | Pill cảnh báo ảnh hưởng ngoài PR | **`14 file ngoài PR bị ảnh hưởng`** | Cắt cứng `MAX_EXTERNAL_NODES = 14` | **21** file ngoài PR (`BaseApiService` một mình đã báo **`20 ngoài PR`** ngay dưới 30px!) | **FAIL (`UI-01` — Mâu thuẫn trực tiếp ngay trên cùng màn hình!)** |
| **S05 UnitSidebar** | Triplet `CustomerTableComponent` | Badge `28`, `+87 -0` = `.ts (19,+51)` + `.html (3,+9)` + `.scss (6,+27)` | Khớp 100% | Khớp 100% | **PASS** |
| **S05 UnitSidebar** | **Ngăn "Nhiễu đã thu gọn (44)"** | Bấm `package-lock.json` → **bị cướp tiêu điểm nhảy sang `order.constants.ts`** | `App.tsx` auto-select ghi đè unit ngoài `reviewableUnits` | Không mở được file nhiễu | **FAIL (`S1-C2-03` — Xác nhận 100% live!)** |
| **S05 UnitSidebar** | Search + `Escape` | Lọc tức thì; bấm `Escape` xóa text & blur khỏi input | — | — | **PASS** |
| **S06 DiffWorkspace** | Semantic Diff Banner (`BaseApiService`) | Hiện đúng `buildQueryParams (dòng 12→55, 9 dòng)` | `semantic-diff.ts` | Khớp vị trí thực tế | **PASS** |
| **S06 DiffWorkspace** | Inline Findings (`CustomerTableComponent`) | Hiện đủ 19 lỗi `.ts`, nhảy dòng đúng; dòng 7 gộp 2 thẻ (`ng-missing-onpush` + `drift-change-detection`) | Khớp `findings[]` | 0 lỗi ngoài hunk | **PASS** |
| **S07 InspectorDrawer** | Tab `Lệch chuẩn (5)` | 5 trục: DI 48% (11/10), State 40% (12/8), CF 50% (9/9), CD 47% (10/9), HTTP 48% (11/10) | Khớp `consistencyMetrics` | 5 file `modified` bị loại khỏi mẫu (`EXT-02`) | **CẦN ĐỐI CHIẾU C4** |
| **S07 InspectorDrawer** | Tab `Trùng lặp (7)` | `7 mục` + `Tài sản đã lập chỉ mục: 127`, `Shared Constants: 7` | `run.duplicates.length = 7` | Khác số `10` trên Tab 2 SummaryBar (do 3 copy-paste hygiene) (`UI-06`) | **LỆCH NHÃN (`UI-06`)** |
| **S07 InspectorDrawer** | Tab `Ảnh hưởng (20)` (`BaseApiService`) | `4 vỡ build` (`TS2554`) + `20 ngoài PR`; bấm card mở đúng `CodePeekModal` dòng 18 `getPaged` | Khớp `blastRadius` | Khớp Python 20 external callers | **PASS** |
| **S08 PR Briefing** | Overview — `Trục lệch chuẩn` | Hiện **`4 trục`** dù PR có **5 trục** lệch chuẩn (bỏ mất trục HTTP 48%) | `.slice(0, 4)` trước khi đếm `.length` | 5 trục | **FAIL (`UI-07` / `S1-C5-13`)** |
| **S08 Archify Graph** | Node `order.constants.ts` | Gắn đỏ **`TS ×4`** & mũi tên đỏ **`TS2554 ×2`** dù `TS2554` chỉ do `BaseApiService.getPaged` | `compiler-check.ts` đổ oan lỗi TS theo file | `dashboard-metrics.service.ts:18` lỗi do `BaseApiService` | **FAIL (`EXT-01` — Xác nhận 100% live!)** |
| **S08 Archify Graph** | **Light Mode tương phản chữ SVG** | Nhãn pill `TS ×4`, `Blast Radius`, `Circular`, `6 lỗi` chữ pastel mờ trên nền pastel (~2.1:1) | Hardcode màu chữ sáng trên nền nhạt | Fail WCAG AA | **FAIL (`S1-C5-11` — Xác nhận 100% live!)** |
| **S09 Verification Studio** | Tab 1 TestSprite E2E — Assertion #3 | Hiện **`Rendered view includes expected heading "CustomerTable ()"`** (còn ngoặc rỗng ` ()`) | `pr-test-planner.ts` cắt `{{ ... }}` để thừa ` ()` | Sẽ fail trên app thật | **FAIL (`UI-13` / `S2-C6`)** |
| **S09 Verification Studio** | Tab 2 Autify Self-Healing (`2`) | Đúng 2 selector gãy ở `e2e/checkout.e2e.spec.ts:13,14`, confidence 99% | Khớp `/self-healing` | Khớp Python ground-truth 100% | **PASS** |
| **S09 Verification Studio** | **Tab 3 Visual Diff (Chụp Chromium)** | **CRASH: `browserType.launch: ENOENT: no such file or directory, mkdtemp '.../playwright-artifacts-...'`** | Engine daemon kế thừa `TMPDIR` cũ đã bị xóa | Lỗi runtime thật khi chạy daemon lâu | **FAIL (`UI-14` — CRITICAL LIVE CRASH!)** |
| **S10 Rule Studio** | Danh sách rule & Discover Guidelines | `27` rules, tự nhận diện `CLAUDE.md (~5 rule)` & `REVIEW.md (~4 rule)` | Khớp `/api/rules` & `/api/rules/discover` | Đúng 2 file trên disk | **PASS** |
| **S11 Export Modal** | Fix Prompt từ pending (262) | Bấm nút `"Tạo từ toàn bộ lỗi đang chờ (262)"` | Kiểm tra với C7 (xem render `<pre>` vs `<textarea>`) | — | **ĐANG KIỂM CHỨNG C7** |
| **S12 AI Budget Modal** | Quy đổi USD → VNĐ & hạn mức | `$25 ≈ 638K đ`, `$1 ≈ 26K đ`, `300K tok/ngày`, chi tiêu `$0.00` | Khớp `/api/ai/budget` | Khớp `sqlite3` 100% | **PASS** |
| **S13 Hotkeys & Tour** | Phím tắt `Z` (Zen), `?` (Guide Hub), `⌘K`/`⌘⇧F` (Diff Search `getPaged`), Tour 6 bước | Zen ẩn 2 cột + hiện pill thoát; `⌘⇧F` tìm đúng 2 dòng `getPaged` (L27 `-`, L26 `+`); Tour chạy đủ 6/6 bước | — | — | **PASS** |
| **S13 Hotkeys** | **CapsLock `J` (chữ hoa)** | Bấm `J` hoa **không chuyển unit** (`BaseApiService` đứng yên), chỉ `j` thường chạy | `App.tsx` so khớp `e.key === 'j'` nhạy hoa/thường | Lỗi thật khi bật CapsLock | **FAIL (`S1-C8-11` — Xác nhận 100% live!)** |

---

## 2. Ảnh Chụp Màn Hình Bằng Chứng (Baseline Pass 1)

- Cockpit Dark (`1280×800` — lộ rõ `14 file ngoài PR` vs `20 ngoài PR` và `129 → 45 nhón`): `/Users/quang-tung/.t3/userdata/browser-artifacts/browser-screenshot-localhost-mxbago9g-94da80b2.png`
- CustomerTableComponent Inline Findings Dark: `/Users/quang-tung/.t3/userdata/browser-artifacts/browser-screenshot-localhost-mxbahjh2-ab343f42.png`
- Archify Studio Dark (lộ rõ `order.constants.ts` bị gán oan `TS ×4` & `TS2554 ×2`): `/Users/quang-tung/.t3/userdata/browser-artifacts/browser-screenshot-localhost-mxbahyir-2eb97f75.png`
- Archify Studio Light (lộ rõ pill contrast mờ): `/Users/quang-tung/.t3/userdata/browser-artifacts/browser-screenshot-localhost-mxbapmr9-e7a55be2.png`
- Verification Studio E2E (`"CustomerTable ()"`): `/Users/quang-tung/.t3/userdata/browser-artifacts/browser-screenshot-localhost-mxbaipiv-ac6821f4.png`
- Verification Studio Visual Diff (`ENOENT mkdtemp` crash): `/Users/quang-tung/.t3/userdata/browser-artifacts/browser-screenshot-localhost-mxbaj4vb-5afd9514.png`
- Export Modal: `/Users/quang-tung/.t3/userdata/browser-artifacts/browser-screenshot-localhost-mxbajd3m-6566484c.png`
- AI Budget Modal: `/Users/quang-tung/.t3/userdata/browser-artifacts/browser-screenshot-localhost-mxbajkg2-2f8e492a.png`
- Rule Studio Modal: `/Users/quang-tung/.t3/userdata/browser-artifacts/browser-screenshot-localhost-mxbajyjt-030fff91.png`
- Launchpad Dark: `/Users/quang-tung/.t3/userdata/browser-artifacts/browser-screenshot-localhost-mxbakynv-eb0082c5.png`
- Launchpad Light (lộ rõ nút `Bắt đầu Review` bị tràn khỏi đáy 900px & tab `GitHub PRs 1` cho local repo): `/Users/quang-tung/.t3/userdata/browser-artifacts/browser-screenshot-localhost-mxbampx2-e95a69aa.png`
- Cockpit Light (`1440×900`): `/Users/quang-tung/.t3/userdata/browser-artifacts/browser-screenshot-localhost-mxbaobq4-94177b71.png`

---

## Pass 2 — Post-Fix Live Browser UI Re-Verification (2026-12-06 11:44–11:48 UTC+7)

- **Engine đã khởi động lại sau `pnpm build`:** `node packages/engine/dist/server.js` tại `http://127.0.0.1:47891`
- **Fresh Post-Fix Demo Run:** `run-mxbcwc7i-8bd963` (`ast-only`, `129 files` → `45 nhóm`, `44 file nhiễu`, `246 findings`, `compilerCheck: ran=true, tool=tsc, totalErrors=7, brokenExternalCallers=4`)
- **Viewport & Theme:** `1440×900`, kiểm chứng cả **Dark Mode** và **Light Mode**.

### Bảng đối chiếu kết quả từng lỗi UI từ Pass 1 → Pass 2

| Mã lỗi | Màn hình | Pass 1 (Trước fix) | Pass 2 (Sau fix — bằng chứng DOM/Ảnh thực tế) | Kết quả |
|---|---|---|---|---|
| **`UI-01` / `S1-C2-10`** | S02 TitleBar + S04 Priority Strip | `"14 file ngoài PR bị ảnh hưởng"` mâu thuẫn với `BaseApiService` `"20 ngoài PR"`, badge `Sơ đồ 15` | `"Ưu tiên trước: 21 file ngoài PR bị ảnh hưởng · 2 selector E2E bị gãy · 1 vòng lặp Circular"`, badge **`Sơ đồ 22`** (`21 + 1`) | **PASS (100% khớp ground truth)** |
| **`EXT-01` / `S2-C4-NEW-01` / `S2-C5-NEW-01`** | S07 Inspector + S08 Archify Graph | `order.constants.ts` bị gán oan `TS ×4` & 2 mũi tên `TS2554` từ `BaseApiService` | SVG node `order.constants.ts` **KHÔNG có** `TS ×4` (`ordHasTS2554: false`); `BaseApiService` hiển thị chính xác **`TS ×4`** và **4/4** mũi tên `TS2554` (`dashboard-metrics`, `dashboard-orders`, `fulfillment-report`, `revenue-report`) | **PASS** |
| **`S1-C5-11`** | S08 Archify Graph (Light Mode) | Pill chữ SVG màu pastel `#fb7185` / `#fbbf24` / `#c084fc` độ tương phản 1.65–2.52:1 | Chuyển sang bảng màu WCAG AA ≥ 4.5:1 trên nền sáng (`#be123c`, `#b45309`, `#7e22ce`) đo trực tiếp từ thuộc tính `fill` của `<svg><text>` | **PASS** |
| **`UI-07` / `S1-C5-13`** | S08 PR Overview (`PrBriefingModal`) | Hiển thị `"4 trục"` (ẩn mất trục thứ 5) | Hiển thị đủ **`5 trục`** (`has5Truc: true`, 5 điểm lệch `48%, 40%, 50%, 47%, 48%`) | **PASS** |
| **`S2-C5-NEW-02`** | S08 PR Overview — Feature Clusters | Liệt kê 81 đơn vị gồm cả cụm noise | Hiển thị đúng **45 nhóm / 85 file reviewable** (`18 + 18 + 1 + 1 + 4 + 1 + 2 = 45 nhóm`, `129 - 44 = 85 file`), không còn cụm pure-noise | **PASS** |
| **`S1-C2-03`** | S05 Noise Drawer (`UnitSidebar` + `App.tsx`) | Bấm `package-lock.json` bị giật ngược về `order.constants.ts` | Bấm `"Nhiễu đã thu gọn 44"` → bấm `package-lock.json` → chờ 500ms → `DiffWorkspace` giữ ổn định tiêu đề **`package-lock.json`** (`noiseSelectionPersisted: true`) | **PASS** |
| **`S2-C6-NEW-01`** | S09 Verification Studio — Visual Diff | Crash `browserType.launch: ENOENT mkdtemp '.../playwright-artifacts-...'` do `TMPDIR` cũ | `ensureWritableTmpDir()` khôi phục tự động; Chromium headless chụp & render thành công **2 ảnh `1120×680`** (`hasEnoentError: false`, `hasRangeSlider: true`, `sliderValue: "42"`) | **PASS** |
| **`S2-C6-NEW-02`** | S09 Verification Studio — E2E Planner | Assertion hiển thị `"CustomerTable ()"` thừa ngoặc rỗng | `hasCustomerTableDangling: false`; toàn bộ nhãn/assertion E2E sạch không còn `" ()"` thừa | **PASS** |
| **`UI-10` / `S2-C1-NEW-01`** | S01 Launchpad (`WelcomeSetup`) | Nút CTA `Bắt đầu Review` bị cắt dưới mép 900px (`bottom: 924px`) | Ở viewport `1440×900`, nút `Bắt đầu Review` nằm tại `top: 504, bottom: 536` (`aboveFold: true` — lọt gọn trong cả màn laptop 800px!) | **PASS** |
| **`UI-11` / `S1-C1-21`** | S01 Launchpad (`WelcomeSetup`) | Demo repo local gắn nhãn sai `"GitHub PRs 1"` | Đổi thành **`Nhánh PR Local 1`** kèm badge `LOCAL` (`hasOldGithubPrs1: false`) | **PASS** |
| **`UI-06`** | S04 SummaryBar ↔ S07 Inspector | Tab `Trùng lặp` trên SummaryBar = `10` trong khi Inspector = `7` | Cả hai thống nhất chính xác **`Trùng lặp 11`** (8 duplicate assets + 3 copy-paste hygiene findings) | **PASS** |
| **`S2-C2-NEW-06`** | S04 SummaryBar | Chữ `"nhóm"` bị lem dấu thành `"nhón"` do kế thừa `font-mono` | Đổi sang `font-sans` (`-apple-system, system-ui, sans-serif`), hiển thị sắc nét `"129 → 45 nhóm"` | **PASS** |
| **`S1-C8-11`** | Global Hotkeys (`App.tsx`) | Bật CapsLock bấm `J` không chuyển unit | `KeyboardEvent({ key: 'J', shiftKey: false })` chuyển mượt từ `CrmRoleBadgeComponent` → `CheckoutSummaryComponent` (`capsLockJWorked: true`) | **PASS** |
| **`UI-12`** | S13 `CommandPalette` | Nhấn `Tab` làm trượt focus khỏi ô tìm kiếm | Nhấn `Tab` giữ nguyên `document.activeElement === cmdInput` (`tabKeptFocus: true`) | **PASS** |
| **`S1-C2-01` / `S1-C2-04`** | S04 `MergeReadinessStrip` | Chốt lỗi Critical làm dải chuyển xanh `"Sẵn sàng Merge ✓"`, hoặc tích xanh giả khi chưa chạy `tsc` / chưa tải GitHub comments | Đã kiểm chứng cả unit assertion (`ready: false, blockingFailed >= 1`, `status: 'neutral'` cho `tsc`/`github` chưa chạy) và hiển thị live Cockpit | **PASS** |

### Ảnh chụp màn hình Pass 2 (Post-Fix Evidence)
- S01 Launchpad (Loaded, CTA `y=504..536` trên nếp gấp, `Nhánh PR Local 1`): `/Users/quang-tung/.t3/userdata/browser-artifacts/browser-screenshot-localhost-mxbcypqp-6da0818e.png`
- S04–S07 Cockpit Light Mode (`21 file ngoài PR`, `Sơ đồ 22`, `Trùng lặp 11`, `"129 → 45 nhóm"`): `/Users/quang-tung/.t3/userdata/browser-artifacts/browser-screenshot-localhost-mxbcz81a-e5ba4e99.png`
- S08 Archify Graph Light Mode (WCAG AA pills, `order.constants.ts` không còn `TS ×4`, `BaseApiService` có `TS ×4`, `+7 ngoài PR thu gọn`): `/Users/quang-tung/.t3/userdata/browser-artifacts/browser-screenshot-localhost-mxbd00ui-25d7de98.png`
- S08 PR Overview (`5 trục`, 45 reviewable units, 0 noise clusters): `/Users/quang-tung/.t3/userdata/browser-artifacts/browser-screenshot-localhost-mxbd0j2c-2e1bb1b3.png`
- S09 Verification Studio — Visual Diff Before/After (real headless Chromium `1120×680` screenshots, ZERO `ENOENT` error): `/Users/quang-tung/.t3/userdata/browser-artifacts/browser-screenshot-localhost-mxbd1f57-a50bb937.png`
- S04–S07 Cockpit Dark Mode (`BaseApiService` + `20 Ảnh hưởng` + `4 vỡ build TS2554`): `/Users/quang-tung/.t3/userdata/browser-artifacts/browser-screenshot-localhost-mxbd28i3-adc3a283.png`
