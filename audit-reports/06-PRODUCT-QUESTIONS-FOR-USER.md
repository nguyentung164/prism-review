# Câu Hỏi Sản Phẩm Cần Quyết Định (Product Questions for User)

Các mục dưới đây **KHÔNG phải lỗi code sai 100%** (toàn bộ lỗi sai 100% đã được tự động đưa vào Stage 5 Fix), mà là các quyết định thiết kế sản phẩm/UX có nhiều lựa chọn hợp lý.


---

## Cụm C1

## Phần 5: Product Questions for User (Các quyết định sản phẩm cần chốt trước khi sửa)

1. **Hành vi khi bấm Logo Home lúc phiên AI đang chạy (`S1-C1-26`):**
   - **Phương án A (Khuyên dùng):** Cho phép phiên tiếp tục chạy nền, giữ một thanh/badge tiến độ nhỏ trên Launchpad (hoặc auto-poll `recentRuns` mỗi vài giây) + bắn toast khi hoàn tất để user mở lại ngay.
   - **Phương án B:** Hỏi xác nhận *"Hủy phiên đang chạy hay để chạy nền?"* trước khi rời màn hình quét.
2. **Nút `"Mở PR mẫu"` khi đang chọn provider AI có phí (`S1-C1-27`):**
   - Có nên mặc định nút **"Mở PR mẫu"** luôn chạy **`AST Only`** (nhanh, $0, đúng mục đích thử Cockpit — tương tự cách Tour 6 bước ở `App.tsx:2553` đã hardcode `handleStartDemo('ast-only')`), hay vẫn chạy theo provider đang chọn (Claude/Codex) nhưng bắt buộc hiện rõ chi phí ước tính?
3. **Nút Xóa phiên review trong Recent Runs (`S1-C1-25`):**
   - Bạn muốn xác nhận 2 bước (giống nút Hủy phiên: bấm thùng rác -> `Xác nhận xóa?` tự hủy sau 4s) hay giữ 1-click kèm toast `"Hoàn tác"` (soft-delete 5s)?
4. **Hành vi tab `"GitHub PRs"` với repo chỉ có nhánh local (`S1-C1-21` / `UI-11`):**
   - **Phương án A (Khuyên dùng):** Tách sạch — tab **`GitHub PRs`** CHỈ hiển thị GitHub PR thật (có `number` & remote GitHub); nhánh local chỉ nằm ở tab **`So sánh nhánh Local`** (và tự động nhảy sang tab `So sánh nhánh Local` khi repo không có GitHub PR, liệt kê nhanh các nhánh feature gần nhất tại đó).
   - **Phương án B:** Giữ danh sách gộp nhưng đổi tên tab thành **`PRs & Nhánh`** và gắn badge màu phân biệt rõ `GitHub PR` vs `Nhánh Local`.
5. **Settings Popover khi bấm `"Chế độ tập trung Zen"` (`S1-C1-33`):**
   - Có muốn tự động đóng Settings Popover ngay khi bật Zen Mode (cho sạch màn hình tập trung), hay giữ mở giống nút Theme / Sidebar / Inspector?


---

## Cụm C2

## 6. Product Questions for User (Các Điểm Mơ Hồ Cần Quyết Định Sản Phẩm)

Những điểm dưới đây là **trade-off sản phẩm/UX thực sự** (không phải bug logic 100%) — cần ý kiến người dùng trước khi quyết định thay đổi ở Stage 5:

1. **Phạm vi số đếm trên 5 Tab của `ReviewSummaryBar` khi bật filter Sidebar (`S1-C2-06`):**
   - Các badge số trên 5 tab đầu trang nên **giữ nguyên tổng toàn PR** (để luôn nắm bức tranh toàn cảnh) và chỉ riêng nút Bulk Accept (`Chốt hết tab`) co theo `Crit/High` + `Chỉ mới sửa`, **hay** toàn bộ badge tab cũng co theo bộ lọc `Search` / `Ẩn xem` của Sidebar?
2. **Vị trí phân loại lỗi Bảo mật tĩnh `[AST 100%]` như `ng-xss-innerhtml` (`S1-C2-06` / `S2-C2-NEW-05`):**
   - Nên **(A)** giữ ở Tab 5 nhưng đổi nhãn Tab 5 thành **`Bảo mật & AI`** (rõ ràng, không gây hiểu nhầm trên bản `AST Only`), **hay (B)** chuyển mọi lỗi `source === 'ast-100'` (gồm cả `ng-xss-innerhtml`) về Tab 4 **`Lỗi cứng`** để Tab 5 thuần túy là **`AI & Thủ công`** và nút `Chốt AST Crit/High` khớp 100% với Tab 4?
3. **Hành vi phím `Escape` trong ô tìm kiếm Sidebar (`S1-C2-19`, liên quan commit `7468b88`):**
   - Commit `7468b88` chủ động thiết kế nhấn `Escape` sẽ **vừa xóa từ khóa vừa blur** để quay lại dùng phím tắt Cockpit. Bạn muốn giữ nguyên, **hay** đổi sang 2 nhịp (nhấn `Esc` lần 1 chỉ blur để dùng `j`/`k` trên danh sách đã lọc; hoặc lần 1 xóa chữ giữ focus, lần 2 mới blur)?
4. **Mật độ hiển thị `ReviewSummaryBar` trên MacBook 13"/14" (`1280px–1512px`) & chi phí VND (`S1-C2-18`):**
   - Trên độ rộng `1280px–1512px`, bạn có muốn ưu tiên hiện **Delta Pill** (so sánh phiên trước) và/hoặc hiện **VND inline** (vd `≈ 10K đ`) thay vì trong tooltip bằng cách rút gọn nhãn nút/tab không?
5. **Chỉ số `+add/-del` trên Executive Summary Bar (`S1-C2-20`) & Triplet chuẩn Angular v20 không hậu tố `.component.` (`S1-C2-21`):**
   - `+add/-del` tổng trên Summary Bar nên giữ chuẩn GitHub PR (gồm cả lockfile/generated) hay chỉ tính file reviewable (tách noise vào tooltip)?
   - Có muốn mở rộng Triplet Grouper hỗ trợ chuẩn Angular v19/v20+ không hậu tố `.component.` (`foo.ts` + `foo.html` + `foo.scss`) không?


---

## Cụm C3

## Product Questions for User (Các quyết định sản phẩm cần chốt trước khi sửa)

1. **Xử lý trùng lặp giữa Rule AST và Rule Consistency Drift (`S2-C3-NEW-05` — vd `ng-missing-onpush` + `drift-change-detection` cùng dòng 7 trên `CustomerTableComponent`):**
   - **Phương án A (Khuyên dùng):** Giữ nguyên chỉ số **Drift Metric** trong Inspector Drawer, nhưng **không sinh finding thứ 2** từ `drift-change-detection` (và `drift-http-layer`) trên các dòng đã có `ng-missing-onpush` (hoặc `ng-component-direct-http`), thay vào đó gắn thêm chú thích drift baseline vào chính thẻ finding AST để tránh trừ điểm kép và tránh đăng 2 comment giống hệt nhau lên GitHub.
   - **Phương án B:** Vẫn giữ 2 finding riêng để tab `Lỗi cứng` và tab `Lệch chuẩn` mỗi tab đều thấy lỗi, nhưng miễn trừ điểm kép và gộp/chặn trùng khi Publish GitHub.
2. **Trạng thái `decision` sau khi bấm `Hoàn tác (Undo)` một Local Auto-Fix (`S1-C3-08`):**
   - Khi user bấm `Áp dụng sửa file` (tự động chuyển finding sang `Đã chốt`) rồi bấm `Hoàn tác (Undo)` để khôi phục file gốc, bạn muốn:
     - **Phương án A:** Tự động hoàn tác luôn `decision` về trạng thái trước đó (thường là `pending`), hay
     - **Phương án B:** Giữ nguyên `Đã chốt` (vì lỗi vẫn đúng, chỉ là user muốn tự sửa tay thay vì dùng auto-patch) và chỉ gỡ badge `✓ Đã ghi file`?
3. **Hành vi bộ lọc khi Tech Lead tạo Manual Comment trong lúc đang lọc tab khác (`S1-C3-10`):**
   - Khi đang ở tab `Lỗi cứng` hoặc bật `Chỉ Critical/High` mà user tạo nhận xét thủ công (mặc định `Trung bình`), bạn muốn:
     - **Phương án A (Khuyên dùng):** Luôn hiển thị thẻ nhận xét thủ công (`source === 'human'`) ngay trên diff bất kể tab/severity filter đang chọn, hay
     - **Phương án B:** Tự động chuyển tab sang `Tất cả` (và tắt `Chỉ Critical/High` nếu cần) kèm toast thông báo?
4. **Nơi lưu trữ False Positive Suppressions (`S1-C3-07`):**
   - Giữ cơ chế hiện tại ghi `.review-rules/suppressions.json` trong repo (để team commit dùng chung, chỉ thêm `.review-rules` vào danh sách ignore của Live Watch), hay tách tùy chọn lưu cục bộ trong SQLite (không làm bẩn `git status`) vs lưu vào repo?


---

## Cụm C4

## 5. Product Questions for User (Các Quyết Định Thiết Kế Cần Xác Nhận)

1. **`EXT-02` — Cách tính mẫu số (denominator) cho biểu đồ 5-Axis Consistency Drift trên file `modified`:**
   - Hiện tại `consistency-drift.ts` chỉ đưa một file `modified` vào biểu đồ khi dòng khai báo (`@Component`, `inject()`, `signal()`, ...) nằm trong `addedLines`. Do đó `checkout-shell.component.ts` (chỉ sửa 1 dòng `input()`) có mặt trong biểu đồ `Signals` nhưng vắng mặt ở `OnPush`/`inject()`/`BaseApiService`.
   - **Lựa chọn A (Khuyến nghị):** Giữ nguyên cơ chế diff-scoped (để khớp 1:1 với các finding neo trong diff hunk), chỉ bổ sung chú thích ngắn trên `DriftPanel`: *"Thống kê trên các khai báo được thêm/sửa trong PR"*.
   - **Lựa chọn B:** Biểu đồ đếm toàn bộ file non-noise chạm trong PR (để phản ánh bức tranh tổng thể các file của PR), nhưng vẫn chỉ tạo finding cho các outlier chạm diff.
2. **`S1-C4-25` — Phạm vi thực sự của rule `struct-model-placement`:**
   - Tiêu đề ghi *"Đặt interface/model lớn trực tiếp trong component hoặc sai folder"* nhưng mô tả & glob hiện chỉ kiểm tra file `*.model.ts`/`*.interface.ts`/`*.dto.ts` đặt sai thư mục.
   - Người dùng muốn: **(A)** mở rộng rule quét thêm `export interface` lớn (>= 10–15 dòng) nằm trực tiếp trong `*.component.ts`, hay **(B)** đổi lại tiêu đề cho khớp chính xác với file-placement hiện tại?
3. **`S1-C4-26` — Mức độ nghiêm trọng mặc định của `ng-effect-signal-write` trên Angular 19+:**
   - Từ Angular 19, ghi Signal trong `effect()` không còn throw lỗi runtime `NG0600` mặc định (dù vẫn là anti-pattern nếu thay thế được bằng `computed()`/`linkedSignal()`).
   - Người dùng muốn giữ `severity: 'high'` hay hạ xuống `medium` sau khi đã loại hết FP (`Map.set`, `untracked`, async callbacks)?
4. **`S1-C4-22` — Phạm vi `blast-radius.ts` cho các unit `riskTier === 'low'`:**
   - Có nên chạy Blast Radius cho cả unit `low` (VD: file helper/model nhỏ bị sửa chữ ký vẫn có thể làm vỡ caller ngoài PR), hay chỉ chạy cho `critical`/`high`/`medium` + mọi unit có exported symbol bị xóa/đổi chữ ký?
5. **`S1-C4-27` — Phạm vi `hygiene-copy-paste-block`:**
   - Có muốn mở rộng rule sang cả các hàm mới thêm trong file `modified` và lặp logic giữa 2 method trong cùng 1 file (sau khi đã sửa thuật toán tránh FP trên boilerplate `try/catch/finally`), hay giữ phạm vi *"giữa 2+ file mới trong PR"* như mô tả hiện tại?


---

## Cụm C5

## 5. Product Questions for User (Các Điểm Mơ Hồ Cần Quyết Định Sản Phẩm)

Những điểm sau là đánh đổi thiết kế sản phẩm (KHÔNG nên tự ý sửa trong Stage 5 nếu chưa chốt với người dùng):

1. **Chế độ Zoom `Fit` trên sơ đồ nhiều hàng (`S1-C5-12`)**:
   - **Lựa chọn A (Khuyến nghị)**: `Fit` căn vừa **chiều rộng** (bỏ sàn clamp `0.55` để đủ cả 6 swimlane trên laptop 13"/14" không phải cuộn ngang, vẫn cuộn dọc để giữ chữ đọc rõ).
   - **Lựa chọn B**: `Fit` căn vừa **cả chiều rộng lẫn chiều cao** (thấy trọn toàn bộ sơ đồ 1 màn hình nhưng với lane 14 node chữ 9px sẽ co còn ~3.3px).
2. **Hiển thị con số Blast Radius ngoài PR khi vượt ngưỡng 14 node (`S1-C5-03`)**:
   - **Lựa chọn A (Khuyến nghị)**: `ReviewSummaryBar`, `PrBriefingModal` badge và bộ lọc luôn báo **tổng số file ngoài PR thực tế** (vd `21` trên demo repo), còn canvas SVG hiển thị top 14 node ưu tiên + chip `"+7 file ngoài PR bị thu gọn"` (tương tự `omittedPrUnits`).
   - **Lựa chọn B**: Cắt đồng bộ ở 14 node trên toàn bộ UI (không khuyến nghị vì dễ bỏ sót caller ngoài PR).
3. **Hiển thị external caller sạch (0 lỗi compile) trong tab `Trước ↔ Sau PR` (`S1-C5-03`)**:
   - **Lựa chọn A (Khuyến nghị)**: Tách rõ 2 trạng thái `'broken-external'` (`⚠ Vỡ ngoài PR`, màu đỏ, chỉ đếm file có lỗi compile) và `'affected-external'` (`Ảnh hưởng ngoài PR`, màu hổ phách, 0 lỗi compile) để KPI `Vỡ ngoài PR` chính xác 100% (4 thay vì 6 trên demo repo).
   - **Lựa chọn B**: Chỉ hiển thị các external caller thực sự vỡ compile trong tab `Trước ↔ Sau PR`, không trộn caller sạch vào tab này.
4. **Ngữ nghĩa `findingCount` trên node SVG khi user Dismiss lỗi (`S1-C5-03`)**:
   - **Lựa chọn A**: Giữ `findingCount` là tổng mọi lỗi không-shadow (nhất quán với `unit.findingCounts.total` và Sidebar).
   - **Lựa chọn B**: Chỉ đếm lỗi chưa bị dismiss (`pending` + `accepted`) để sơ đồ "sạch dần" khi reviewer loại bỏ false positive.
5. **Chiến lược giữ ngữ cảnh file cho `/archify` và `reviewSingleUnitWithAi` sau `stripNewContentFromRun` (`S1-C5-04`, `S2-C5-NEW-03`)**:
   - **Lựa chọn A (Khuyến nghị)**: Lưu thêm metadata AST gọn (`imports`, `exportedClasses`, `diFields`) vào `ReviewRun` trước khi strip `newContent` (không phụ thuộc trạng thái git checkout sau này), kết hợp fallback đọc đĩa từ `run.repoPath` cho các run cũ trong SQLite.
   - **Lựa chọn B**: Chỉ đọc lại trực tiếp từ `run.repoPath` mỗi lần gọi API `/archify` (nhanh, gọn DB nhưng sẽ lệch nếu user đổi branch sau khi scan).


---

## Cụm C6

## Product Questions for User (Cần Quyết Định Sản Phẩm Trước Khi Sửa)

1. **Hành vi khi Live Server URL không kết nối được (Tab 1 & Tab 3 — liên quan `S1-C6-02`):**
   - Khi người dùng đã chủ động nhập `devServerUrl` (Tab 1) hoặc `Base/Head URL` (Tab 3) nhưng server chưa bật / timeout, bạn muốn:
     - **(A — Khuyến nghị):** Báo lỗi dừng hẳn (không chạy Sandbox giả), kèm nút phụ *"Chạy tạm bằng PR Sandbox Preview"* nếu user chủ động chọn.
     - **(B):** Tự động chạy Sandbox nhưng hiển thị banner cảnh báo màu vàng/đỏ nổi bật giải thích rõ Live Server không phản hồi và kết quả đang hiển thị chỉ là mô phỏng tĩnh.
2. **Ngân sách số lượng test case chạy mặc định (Tab 1 — liên quan `S1-C6-04`):**
   - Bạn muốn nút **"Chạy Chromium E2E"** mặc định:
     - **(A — Khuyến nghị):** Nâng `MAX_TEST_CASES` của runner lên `10` để khớp 100% với `pr-test-planner` (tất cả 10 kịch bản đều có trạng thái, thêm nút chạy lẻ từng test case).
     - **(B):** Giữ giới hạn chạy nhanh `6` test mặc định nhưng chọn cân bằng đủ 5 nhóm (Smoke, Interaction, API Contract, Console Health, Visual Check) và gắn pill `Bỏ qua (chưa chạy)` rõ ràng cho 4 test còn lại.
3. **Cấu hình chụp Visual Diff ở chế độ Live URL (Tab 3 — liên quan `S1-C6-10`):**
   - Bạn muốn mặc định chụp `fullPage: false` (viewport `1120×680` ổn định tỉ lệ) kèm toggle **"Chụp toàn trang (Full Page)"** + bộ chọn Viewport (Desktop / Mobile), hay chuyển mặc định sang `fullPage: true` luôn?


---

## Cụm C7

## 5. Product Questions for User (Các quyết định sản phẩm cần Tech Lead / User chốt)

1. **Khi đánh dấu Báo sai (False Positive) với phạm vi `file` / `folder` / `repo` (`S1-C7-05` nhánh #3):**
   - Nên **tự động** chuyển toàn bộ các finding khớp phạm vi đó trong PR đang mở sang `false-positive` ngay lập tức (cập nhật luôn Health Score), hay **chỉ hỏi xác nhận / hiện nút hành động trên toast** ("Áp dụng cho 11 lỗi tương tự trong PR này") để tránh đổi hàng loạt ngoài ý muốn?
2. **Khi Tech Lead tắt TẤT CẢ 3 built-in `ai-scoped` rules nhưng vẫn chọn provider `Claude Sub` / `Codex Sub` (`S1-C7-06`):**
   - AI reviewer vẫn nên chạy auditor tổng quát (`ai-logic` / `security`), hay nên **bỏ qua hoàn toàn AI batches** (tiết kiệm 100% token) khi không còn rule `ai-scoped` nào đang bật?
3. **Luồng UX của Auto-Import Repo Guidelines (`CLAUDE.md` / `REVIEW.md` / `.cursor/rules`) (`S1-C7-11`):**
   - Nên giữ chế độ **1-click Import & Save ngay** (kèm tôn trọng trình biên dịch user chọn + toast hoàn tác), hay bổ sung **hộp thoại chọn file & xem trước danh sách rule** trước khi ghi xuống `.review-rules/rules.json`?
4. **Bộ lọc Severity trên Tab Copy Fix Prompt (`S1-C7-10`):**
   - Nên **dùng chung** bộ lọc severity / checkbox loại trừ với Tab GitHub, hay giữ **bộ lọc độc lập** cho Tab Fix Prompt?


---

## Cụm C8

## 6. Product Questions for User (Các Câu Hỏi Sản Phẩm Cần Quyết Định)

1. **Undo Store cho `prism_apply_local_fix` (`S1-C8-18`):**
   Bạn muốn **(A)** lưu bản sao patch undo xuống SQLite (`prism.db`, kèm TTL 7 ngày + giới hạn 2MB/file) để có thể Undo chéo giữa `prism mcp` và Desktop App sau khi restart, hay **(B)** giữ nhẹ trong RAM như hiện tại và chỉ ghi rõ trong `undoHint`/UI rằng `patchId` chỉ có hiệu lực trong phiên tiến trình hiện tại?
2. **Hành vi thực tế phân biệt `'block'` vs `'fallback-ast'` (`S1-C8-02`):**
   Khi vượt hạn mức AI với chế độ **`Chặn gọi AI` (`block`)**, bạn muốn hệ thống:
   - **(A)** Từ chối chạy luôn trước khi quét (trả lỗi `BudgetExceededError` / HTTP 402/429 ở cả full-PR, single-unit deep-dive & Rule Studio), hay
   - **(B)** Chấm dứt phiên với trạng thái riêng `blocked-budget` (vẫn hiển thị AST nhưng hiện banner chặn đỏ rõ ràng thay vì `completed` bình thường)?
3. **Cờ `--ignore-user-config` của Codex CLI khi bật `leanCliFlags` (mục 4.1):**
   Vì `--ignore-user-config` bỏ qua `~/.codex/config.toml`, người dùng doanh nghiệp khai báo custom base URL / proxy / model trong `config.toml` có thể bị lỗi. Bạn muốn giữ `--ignore-user-config` mặc định trong `leanCliFlags` (và ghi chú rõ trong tooltip UI) hay tách thành tùy chọn riêng / bỏ khỏi `leanCliFlags`?
4. **Quy tắc tính `cache_read_tokens` vào `Hạn mức Token / ngày` (`S1-C8-03`):**
   Bạn muốn `dailyTokenLimit` tính theo **(A)** chỉ `input + output` không cache (giữ nguyên cho quota trả phí/ITPM Anthropic) và chỉ hiển thị thêm `cacheReadTokens` ở dòng phụ, hay **(B)** tổng toàn bộ token gồm cả `cache_read_tokens` (phản ánh sát hơn TPM của OpenAI Codex)?
