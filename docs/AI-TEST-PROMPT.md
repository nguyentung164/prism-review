# Kiểm thử toàn diện PrismReview Desktop

Hãy lập kế hoạch và thực thi một đợt kiểm thử độc lập trên ứng dụng **PrismReview Desktop** (`apps/desktop` cùng `@prism/engine`, `@prism/shared`, `@prism/fixtures`) tại checkout hiện tại.

**Bối cảnh:** Người dùng liên tục phản ánh ứng dụng báo lỗi code sai nghiêm trọng (cảnh báo giả, gắn sai mức độ nghiêm trọng, sai dòng/file, hoặc hiển thị lệch thực tế). Hiện dự án mới chủ yếu có unit/integration test và smoke test cơ bản — chưa chứng minh được toàn bộ dữ liệu và hành vi **hiển thị thực tế trên từng màn hình Desktop** có đúng hay không. Vì vậy cần chia nhỏ theo từng màn hình/chức năng của Desktop, ghi ra từng file Markdown riêng và lưu đầy đủ bằng chứng để theo dõi trong quá trình chạy cũng như làm căn cứ đối chiếu, phản biện lại người dùng sau này.

**Phạm vi:** Chỉ kiểm thử **ứng dụng Desktop** (Tauri Desktop native, giao diện web Desktop chạy cùng Engine thật, và lõi phân tích/API/SQLite phục vụ Desktop). **Không** kiểm thử Mobile Companion, iOS Simulator, Android hay PWA. Với `CompanionPairingModal` trên Desktop, chỉ kiểm tra giao diện, trạng thái và đóng/mở phía Desktop (không cần dựng app mobile).

**Nguyên tắc hành động:** Đóng vai người dùng thực tế đang duyệt một PR trên Desktop (ví dụ Tech Lead / Senior Reviewer). Với mỗi cảnh báo hoặc số liệu hiển thị, hãy tự hỏi: *"Vì sao dòng code này bị đánh dấu? Bằng chứng hiển thị có đủ tin cậy để quyết định chặn merge hay không?"*. Đợt này ưu tiên **kiểm thử, tái hiện lỗi, đối chiếu nguồn gốc và lưu bằng chứng**; chỉ sửa mã nguồn sản phẩm khi tôi yêu cầu riêng. Sau khi lập kế hoạch, chủ động thực thi các ca chạy được và cập nhật tiến độ liên tục vào file Markdown. Nếu gặp điểm mơ hồ về tiêu chí sản phẩm, thiếu fixture hoặc thiếu quyền truy cập, hãy tổng hợp câu hỏi để hỏi lại tôi.

---

## 1. Chốt phạm vi và lập danh mục từng màn hình Desktop

1. Ghi rõ thông tin đợt chạy: Git SHA của PrismReview, trạng thái working tree, phiên bản app/build, OS, phiên bản Node/pnpm/Rust/Tauri, `git`, `tsc`, `gh` và trình duyệt dùng đối chiếu. Với mỗi lượt quét, ghi rõ repo fixture, nhánh/PR, base/head SHA, chế độ diff (`staged`, `unstaged`, `working tree`, hay branch/PR) và provider/rule đang bật để người khác tái tạo đúng đầu vào.
2. Đọc `README.md`, `package.json`, `apps/desktop/src/App.tsx`, toàn bộ component trong `apps/desktop/src/components/`, `apps/desktop/src-tauri/src/lib.rs`, `packages/shared/src/api-contract.ts`, `packages/shared/src/default-rules.ts`, các luồng phân tích/API trong `packages/engine/src/` và bộ sinh fixture trong `packages/fixtures/`. Tham khảo `audit-reports/` để biết các lỗi từng xuất hiện và các ca cần tái kiểm chứng, nhưng **mọi kết luận của đợt này bắt buộc phải có bằng chứng mới chạy trực tiếp trên checkout hiện tại**.
3. Mở ứng dụng Desktop thật để đối chiếu danh mục màn hình từ mã nguồn. Lập **một file `.md` riêng cho mỗi màn hình, trang chính, drawer hoặc modal có luồng độc lập**, gán mã ổn định (`D01`, `D02`, ...), liệt kê đầy đủ nút/bộ lọc/dữ liệu hiển thị/trạng thái/phím tắt. Bổ sung ngay nếu phát hiện màn hình hoặc luồng chưa có trong danh mục ban đầu.

| Nhóm màn hình Desktop | Các màn hình / component cần lập file `.md` riêng |
| --- | --- |
| Khởi chạy, điều hướng & Tauri shell | `WelcomeSetup` (Launchpad: chọn repo, GitHub PR Inbox, local diff, Demo Angular PR, lịch sử run, chọn provider/chế độ quét); `TitleBar` (chuyển trang `Code Diff` / `Sơ đồ` / `Kiểm thử AI`, Dark/Light, Zen mode, mở IDE ngoài, Live Working-Tree Watch, Settings popover, Updater, Diagnostics); `ScanProgressOverlay` (SSE, hủy/tiếp tục checkpoint, lỗi/retry) & `ToastHost`; `CommandPalette` (`all`/`diff`), `ShortcutsHelpModal` (GuideHub), `InteractiveTourOverlay`, `CodePeekModal`, `CompanionPairingModal` (chỉ kiểm giao diện phía Desktop); tích hợp Tauri Native (chọn thư mục native, mở editor ngoài, tray/menu bar, `X-Prism-Token`, log xoay vòng). |
| Không gian duyệt code (Review Cockpit) | `ReviewSummaryBar` & `MergeReadinessStrip` (chỉ số sức khỏe, bộ đếm severity/trạng thái, cổng chặn Merge); `UnitSidebar` (gom Angular Triplet, chế độ nhóm `risk`/`cluster`/`chapters`, lọc severity/trạng thái/tìm kiếm, ngăn thu gọn file nhiễu Noise Drawer); `DiffWorkspace` (tab Triplet, Unified/Split diff, Focus mode, Semantic Diff, inline findings đúng file/dòng/side, triage `accepted`/`dismissed`/`false-positive`/batch, finding thủ công, Local Patch & Undo, Unit AI Review); `InspectorDrawer` (4 tab `drift`, `dna`, `blast` gồm Blast Radius + Hygiene + Compiler `tsc`, và `accepted`). |
| Bản đồ PR, kiến trúc & đọc nhanh | `PrBriefingModal` & `ArchitectureGraphView` (Archify Studio 6 làn kiến trúc, chế độ Thoáng dây, Circular Dependency, Cross-Feature Import, lỗi biên dịch, xuất HTML độc lập / PNG / Mermaid); `PrWalkthroughModal` (Trình chiếu 60s PR Walkthrough & AI Slop Radar). |
| Rule, AI Studio & Xuất review | `RuleStudioModal` (danh sách rule AST/Fullstack/Custom, NL Rule Compiler, Dry-Run, Repo Guidelines Importer, Suppressions); `TeamMemoryModal`; `AiBudgetModal` (chi phí, usage, pricing, hạn mức, cache SQLite, chọn Claude CLI / Codex CLI); `CrossExamModal` (Thẩm phán AI ở cả nhánh live CLI và nhánh fallback); `PrHealerModal` (tự chữa PR trong worktree cô lập, áp dụng/rollback an toàn); `AutopilotModal`; `ExportActionModal` (Fix Prompt tổng hợp & GitHub Draft Review). |
| Verification Studio (`Kiểm thử AI`) | `VerificationStudioModal` (4 tab `e2e`, `self-healing`, `visual-diff`, `mcp`), `VerificationPowerPanel` và `McpOneClickInstaller` (TestSprite E2E planner & Playwright runner, PRD intent planner, Backend API runner, Auth Profiles, Closed-Loop Verify-Heal, Regression Memory, Benchmark, xuất Playwright `.spec.ts`, cài 1-click MCP). |
| Lõi phân tích & Bộ Rules (Ground-Truth) | Kiểm định độc lập toàn bộ luật AST Angular/TypeScript, luật Fullstack/NestJS/React & Fullstack Bridge, `tsc` Compiler Check, Blast Radius, Repo DNA, Consistency Drift, Duplicate Asset Detector, Semantic Diff và AI Slop Radar trên cặp fixture vi phạm thật vs hợp lệ. |

---

## 2. Kiểm tra dữ liệu từ nguồn chính thống có bằng chứng (Không suy đoán)

**Nguyên tắc bắt buộc:** Trước khi tin vào kết quả hiển thị trên Desktop hay output của Engine, phải lập **giá trị kỳ vọng từ nguồn chính thống** (hoặc biên soạn lại từ nguồn chính kèm đầy đủ dữ liệu đầu vào và cách tính lại). **Tuyệt đối không chấp nhận trường hợp tự suy đoán, không có nguồn hoặc không có bằng chứng.** Mọi dữ liệu phải đối chiếu đủ 3 tầng: **Nguồn độc lập (External Ground Truth) → Engine/API & SQLite → Giao diện Desktop thực tế** để chỉ rõ lỗi nằm ở bộ phân tích, lưu trữ/đồng bộ hay hiển thị UI.

| Nhóm dữ liệu / hành vi | Nguồn chính thống & công cụ ngoài dùng đối chiếu |
| --- | --- |
| PR, commit, file thay đổi, rename, số dòng diff (`base`/`head`) | Lệnh `git` độc lập (`git diff`, `git show`, `git status`, `git log`) tại đúng SHA & chế độ so sánh. Với PR GitHub, đối chiếu thêm trang **Files changed** trên trình duyệt hoặc GitHub REST API (`gh api`) tại đúng revision. |
| Luật AST, Angular/TypeScript/NestJS/React, lỗi `tsc` và Blast Radius | Mã nguồn tại đúng revision, `tsconfig` thực tế của repo fixture, chạy `tsc --noEmit` (và `ngc` nếu áp dụng) độc lập trên **cả base và head** để phân biệt lỗi có sẵn với lỗi do PR tạo ra; đối chiếu từng caller ngoài PR và trích dẫn tài liệu chính thức đúng phiên bản (Angular, TypeScript, NestJS, React, OWASP). |
| Repo DNA, 5 trục Consistency Drift, Duplicate Assets, Triplet, Archify Graph | File gốc trong repo, đường dẫn import thực tế và script độc lập (Python/Node) tính lại tử số, mẫu số, danh sách node/cạnh, vòng lặp phụ thuộc (ví dụ Tarjan SCC), kết quả sau bộ lọc và so sánh với số liệu UI. |
| Severity, Health Score, Badge, Merge Readiness Gate | Quy tắc/tiêu chí sản phẩm có căn cứ, dữ liệu đầu vào gốc và phép tính độc lập. Nếu tài liệu, rule và code mâu thuẫn hoặc chưa rõ tiêu chí sản phẩm, không tự đoán — ghi rõ điểm mâu thuẫn và đưa vào danh sách câu hỏi gửi tôi. |
| AI Finding, Cross-Exam, Walkthrough, AI Slop Radar, AI Budget | Xác minh từng khẳng định ảnh hưởng quyết định review bằng diff, source gốc hoặc kết quả chạy thực tế. Đối chiếu chi phí theo model, token usage và bảng giá chính thức của nhà cung cấp (Anthropic/OpenAI) kèm URL và ngày truy cập; ghi rõ model/provider, nhánh live CLI hay fallback và sai khác giữa các lần chạy. |
| Triage, Local Patch, PR Healer, Verification Studio & Export | Ghi trạng thái file/Git/SQLite trước và sau thao tác. Mở file kết quả bằng editor/trình duyệt hoặc chạy lại `tsc`/`git diff`/Playwright để kiểm chứng patch không làm hỏng code hay mất thay đổi chưa commit. Với Visual Diff, đối chiếu ảnh gốc và công cụ diff ảnh độc lập. Với GitHub Draft, đối chiếu đúng PR, commit, path, side và line trên PR thử nghiệm được cấp phép. |

- Mọi nguồn viện dẫn phải ghi rõ **URL chính thức + phiên bản + ngày truy cập + đoạn trích/diễn giải có dẫn nguồn**, hoặc **đường dẫn `file:line` tại SHA đã ghi**, hoặc **lệnh chạy lại được kèm output thực tế**. Nếu thiếu nguồn đủ tin cậy để khẳng định kỳ vọng, đánh dấu `BLOCKED` và hỏi lại tôi.
- Ưu tiên cao nhất cho các lỗi gây mất niềm tin người dùng: finding `critical`/`high` báo oan, cổng chặn merge sai, sai path/dòng/side, bỏ sót lỗ hổng nghiêm trọng và số liệu lệch giữa các màn hình.
- Với mỗi rule ưu tiên, kiểm thử trên **cặp fixture đối xứng**: ít nhất 1 mẫu **vi phạm thật đã xác nhận** (bắt lỗi bỏ sót) và 1 mẫu **code hợp lệ có hình thức gần giống** (bắt lỗi báo oan). Nếu có case từ phản ánh thực tế của người dùng, dùng đúng đầu vào được phép hoặc dựng bản tái hiện tối giản giữ nguyên điều kiện gây lỗi.
- Phân loại rạch ròi từng sai lệch: `False Positive (báo sai)`, `False Negative (bỏ sót)`, `Sai Severity`, `Sai vị trí/dòng`, `Finding trùng`, `Stale data (dữ liệu cũ)` và `Lỗi hiển thị UI`. Mọi tỷ lệ thống kê phải ghi rõ mẫu số và tách biệt chế độ `AST-only / Deterministic` với chế độ `AI`.

---

## 3. Phản biện trong vai người dùng thực tế bằng subagent độc lập

Sử dụng danh sách tài khoản sau để phân công subagent chạy xoay vòng theo từng cụm màn hình/chức năng. **Có thể dùng trùng lặp tài khoản thoải mái, xoay vòng linh hoạt theo chức năng — không giới hạn số lượng subagent theo số lượng tài khoản.** Trước khi phân công, kiểm tra các provider instance thực tế đang có trong môi trường.

- `anabella99811`, `nguyentung164`, `nguyentung1641`, `nguyentung1643`, `nguyentung1644`, `nguyentung1645`, `nguyentung1646`, `hoaithuong2707.huflit`, `tungme16491`.

1. **Chống tâm lý "AI tự ngộ nhận kết quả của mình đã đúng":** Mỗi cụm màn hình chạy theo quy trình **phản biện chéo 2 lượt độc lập**:
   - **Lượt 1 (Người dùng thực tế):** Subagent A đóng vai reviewer thực tế, tự thiết kế ca kiểm thử, lập kỳ vọng từ nguồn gốc, kiểm tra dữ liệu và hiển thị trên màn hình Desktop của cụm được giao.
   - **Lượt 2 (Phản biện độc lập):** Subagent B (ưu tiên tài khoản khác) phản biện lại cùng cụm màn hình đó mà **không đọc trước kết luận của Lượt 1** (chỉ nhận scope, SHA, fixture và cách chạy môi trường). Nhiệm vụ của Lượt 2 là truy quét những lỗi Lượt 1 bỏ sót và phản biện những chỗ Lượt 1 dễ bỏ qua hoặc ngộ nhận là đúng.
   - Sau khi cả hai lượt đã ghi báo cáo riêng mới đối chiếu chéo để liệt kê điểm thống nhất, lỗi mới phát hiện và điểm bất đồng.
2. **Trưởng đợt tự xác minh lại:** Mỗi subagent bắt buộc trả về: mã ca, giả thuyết, nguồn chính thống, bước chạy, kết quả quan sát và đường dẫn bằng chứng. Với mọi điểm bất đồng giữa hai lượt và mọi lỗi `critical`/`high`, trưởng đợt phải **tự chạy lại trực tiếp** trên môi trường Desktop thật, đối chiếu nguồn gốc rồi mới chốt kết luận cuối cùng. Nếu môi trường thiếu tài khoản/agent để chạy đủ lượt phản biện, ghi rõ lượt còn thiếu và tiếp tục các phần độc lập.
3. **Cô lập dữ liệu khi chạy song song:** Các subagent test luồng ghi dữ liệu (triage, SQLite, local patch, PR Healer, export, rule studio) phải dùng Engine port, SQLite DB và bản sao repo fixture cô lập. Xếp lịch tuần tự cho các ca thao tác chung trên một cửa sổ Desktop native.

---

## 4. Test thực tế trên ứng dụng Desktop và đối chiếu bằng công cụ ngoài

Không dừng ở unit test hay smoke test. Phải mở và thao tác trực tiếp trên ứng dụng Desktop thật để kiểm chứng **100% dữ liệu ở mục 2 hiển thị lên từng màn hình có đúng hay không**:

1. **Baseline kỹ thuật:** Cài phụ thuộc theo lockfile và chạy `pnpm typecheck`, `pnpm build`, `pnpm test`, `pnpm test:e2e`, cùng kiểm tra biên dịch Rust (`cargo check` trong `apps/desktop/src-tauri`). Ghi lại đầy đủ kết quả pass/fail và lỗi cụ thể. Lưu ý: `pnpm test:e2e` mới là smoke test tối thiểu trên Chromium — không được coi là bằng chứng đủ cho toàn bộ màn hình.
2. **Test trên App Desktop Native (Tauri macOS):** Khởi chạy app Desktop thật bằng `pnpm dev:tauri` hoặc bản build `PrismReview.app` (`pnpm build:dmg` / `pnpm verify:bundle` khi cần kiểm chứng bản đóng gói độc lập) kết nối **Engine thật**. Thao tác trực tiếp từ mở repo, quét PR/local diff, xem tiến độ SSE, mở từng unit, đọc diff, triage, mở các drawer/modal đến xuất kết quả. Kiểm tra đầy đủ tính năng native: hộp thoại chọn thư mục, mở file tại đúng dòng trong IDE ngoài, tray/menu bar, phím tắt hệ thống, tự host font offline (0 request CDN), xác thực `X-Prism-Token`, log xoay vòng và Diagnostics/Updater. *(Nếu có môi trường Windows/Linux thì chạy và ghi riêng theo từng OS; nếu không có thì đánh dấu `BLOCKED` cho các ca đặc thù Windows/Linux.)*
3. **Test trên Desktop Web UI + Engine thật (phục vụ kiểm chứng DOM, mạng & ảnh đối chiếu):** Khởi chạy `pnpm dev:engine` (`127.0.0.1:47891`) + `pnpm dev` (`127.0.0.1:1420`) và thao tác trên trình duyệt thật / Playwright để chụp ảnh độ phân giải chuẩn (`1440×900`, `1280×800`), kiểm tra console errors, network requests, phản hồi API/SSE thô và đối chiếu từng con số/nhãn trên DOM với dữ liệu nguồn. Ghi rõ từng bằng chứng thuộc **Tauri Native** hay **Desktop Web/Chromium**.
4. **Dùng phần mềm và công cụ ngoài để đối chiếu:** Không tự dùng PrismReview để xác nhận PrismReview. Đối chiếu trực tiếp kết quả hiển thị trên màn hình Desktop với:
   - Terminal: `git`, `tsc`, `sqlite3` và script Python/Node độc lập.
   - Trình duyệt/Web: trang **Files changed** của GitHub PR, tài liệu chính thức (Angular, TypeScript, NestJS, React, GitHub API, bảng giá AI), và kiểm tra trực tiếp file HTML/PNG/Mermaid xuất từ Archify Studio.
   - IDE/Editor ngoài: xác minh nút "Mở trong IDE" nhảy đúng file & dòng, và kiểm tra kết quả sau Local Patch / PR Healer.
5. **Các trạng thái & tình huống thực tế cần phủ theo từng màn hình:** Dữ liệu chuẩn (Demo Angular PR + fixture tùy chỉnh), dữ liệu trống (0 findings / 0 diff), PR lớn (100+ file), đang tải/stream SSE, hủy giữa chừng và resume, lỗi Engine/mất kết nối/retry, đổi repo/PR/run liên tục (bắt stale data), reload/mở lại app (kiểm tra persistence), Dark Mode và Light Mode, thu phóng/resize cửa sổ và điều hướng bàn phím.
6. **An toàn dữ liệu test:** Dùng SQLite DB riêng, bản sao repo fixture và PR thử nghiệm được cấp phép cho mọi thao tác ghi/vá/xóa/xuất GitHub. Nếu ca nào buộc dùng mock, phải ghi rõ kết quả chỉ xác minh đường đi qua mock. Che toàn bộ token (`X-Prism-Token`), API key, cookie, thông tin đăng nhập và mã nguồn riêng tư khỏi log, ảnh chụp và báo cáo.

---

## 5. Lưu tiến độ, file Markdown theo từng màn hình và kho bằng chứng

Tạo thư mục riêng cho từng đợt kiểm thử tại `audit-reports/runs/<YYYY-MM-DD>-<short-sha>/` (nếu chạy nhiều đợt trong cùng ngày trên cùng commit, thêm hậu tố `-r2`, `-r3`, ... để không ghi đè bằng chứng cũ).

| Đường dẫn | Mục đích & nội dung bắt buộc |
| --- | --- |
| `00-plan.md` | Phạm vi Desktop, thông số môi trường, danh mục toàn bộ màn hình (`D01`..`Dn`), phân công subagent 2 lượt xoay vòng và bảng tiến độ cập nhật liên tục trong lúc chạy. |
| `desktop/<ID>-<ten-man-hinh>.md` | **Một file `.md` riêng cho từng màn hình/modal/phân hệ**, ví dụ `desktop/D01-welcome-setup.md`, `desktop/D06-diff-workspace.md`, `desktop/D17-verification-studio.md`. |
| `evidence/<case-id>/` | Ảnh chụp màn hình Desktop (Dark/Light, Native/Web), log/JSON API đã che bí mật, file SQLite/export trích xuất, lệnh + output đối chiếu từ `git`/`tsc`/script ngoài, và trích dẫn tài liệu nguồn chính thống. Dùng link tương đối từ các file `.md` để mở trực tiếp. |
| `findings.md` | Tổng hợp toàn bộ lỗi đã xác minh (kèm severity có căn cứ, màn hình bị ảnh hưởng, bước tái hiện, tầng gây lỗi `Engine`/`Storage`/`UI`, bằng chứng) và mục riêng cho **điểm bất đồng / câu hỏi cần tôi xác nhận**. |
| `summary.md` | Báo cáo tổng kết: coverage theo từng màn hình và môi trường (`Tauri Native` vs `Desktop Web`), số lượng `PASS`/`FAIL`/`BLOCKED`/`NOT RUN`, tỷ lệ báo sai/bỏ sót theo mẫu số rõ ràng (`AST-only` vs `AI`), và tóm tắt bằng chứng chính thống sẵn sàng dùng để phản biện người dùng. |

Trong **mỗi file màn hình (`desktop/Dxx-*.md`)**, ghi ngắn gọn cách mở màn hình, phạm vi dữ liệu kiểm tra và bảng theo dõi chuẩn sau (với mọi ca `FAIL`, ghi thêm mục **Các bước tái hiện** đủ chi tiết để người khác chạy lại y hệt):

| Mã ca | Môi trường & fixture | Thao tác | Kỳ vọng & nguồn chính thống | Engine/API | Hiển thị Desktop UI | Bằng chứng | Phản biện chéo | Trạng thái |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |

Quy ước trạng thái:
- `PASS`: Đã chạy trực tiếp trên môi trường ghi trong ca, có nguồn kỳ vọng kiểm chứng được và dữ liệu hiển thị khớp 100%.
- `FAIL`: Đã chạy trực tiếp và phát hiện sai lệch giữa nguồn gốc, Engine/API hoặc hiển thị trên Desktop UI.
- `BLOCKED`: Thiếu môi trường (ví dụ Windows/Linux), thiếu quyền (PR thử nghiệm), thiếu fixture hoặc thiếu nguồn xác định kỳ vọng; ghi rõ điều kiện để gỡ chặn.
- `NOT RUN`: Ca có áp dụng nhưng chưa chạy. Dùng `N/A` nếu không áp dụng và ghi rõ lý do.

Khi tổng kết, rà soát để đảm bảo 100% màn hình trong danh mục đều có file `.md`, trạng thái và bằng chứng tương ứng. Nếu cần thêm fixture từ phản ánh thực tế của người dùng, quyền truy cập PR thử nghiệm hoặc quyết định sản phẩm cho những chỗ đang mơ hồ, hãy gom rõ từng câu hỏi kèm mã ca và bằng chứng hiện có để hỏi lại tôi; trong lúc chờ, tiếp tục chạy các phần có thể kiểm thử độc lập.
