# PrismReview — Báo Cáo Tổng Hợp Sửa Lỗi, Regression Tests & Tái Kiểm Định Sau Sửa (Stage 5 & Stage 6)

- **Workspace:** `/Users/quang-tung/.t3/scratch/2026-12-05-hien-tai-toi-muon-lam-467174e3`
- **Commit baseline:** `5f49f37` (`main`)
- **Hoàn tất sửa & tái kiểm định:** 2026-12-06 (UTC+7)
- **Phạm vi sửa đổi:** **65 file mã nguồn** (`+17,087 / -4,703` dòng) + **1 bộ regression test mới** (`packages/engine/src/__tests__/audit-regressions.test.ts`), thực hiện bởi 7 Fixer độc lập (`F1`–`F7`) với quyền sở hữu file hoàn toàn tách biệt (0 xung đột merge) + 1 hợp đồng thống kê tích hợp (`architecture-graph.ts` / `archify-engine.ts` / `ArchitectureGraphView.tsx`) + 1 Auditor hậu kiểm độc lập ở tài khoản thứ 8 (`hoaithuong2707.huflit`).

---

## 1. Phân Công 7 Fixer Độc Lập (Stage 5) & Các Nhóm Lỗi Đã Sửa

| Fixer | Tài khoản (`providerInstanceId`) | Phạm vi file sở hữu | Nhóm lỗi xác nhận 100% đã xử lý |
|---|---|---|---|
| **F1** | `anabella99811` (`antigravity_6`) | `server.ts`, `storage/db.ts`, `pipeline.ts`, `git/{diff-parser,github,editor,working-tree-watcher,inbox}.ts` (8 files) | **P0 CORS & Host hardening** (`S1-C1-02`, `S1-C8-07`, `S2-C8-NEW-04`: bỏ `ACAO: *`, trả `403` cho evil Origin & non-loopback Host, bọc `new URL()`, `400` cho JSON/URI lỗi); **P0 Triage persistence** (`S1-C1-01`, `S1-C3-02`, `S2-C3-NEW-01`: bỏ `clearDecisionsForRun` trong `db.saveRun`, bảo toàn `decision`/`editedMessage` & `suppression_id`, tránh hồi sinh manual finding đã xóa); **P0 Diff parser** (`S1-C2-02`, `S1-C2-06`, `S2-C2-NEW-04`: bỏ strip trắng xuyên hunk, giữ nguyên comment & dòng ASI-sensitive, unquote tên file UTF-8 octal); **P0 GitHub Publish** (`S1-C7-01`, `S1-C7-07`, `S2-C7-NEW-01`, `S2-C7-NEW-02`: chặn `EPIPE`, timeout 30s, validate comment nằm trong hunk, tự động refresh `githubComments`, chặn empty review); **Security** `file-slice` (`realpath` symlink + binary), `editor.ts` (chặn `.app`/dir/executable), `working-tree-watcher.ts` (ignore `.review-rules`), `inbox.ts` (báo lỗi `gh` thật); **AI Budget Ledger** (`batches_count` chỉ đếm `cached=0`, không để cache hit đẩy mất live call). |
| **F2** | `nguyentung164` (`antigravity`) | `analyzer/{compiler-check,angular-ast-rules,duplicate-detector,consistency-drift,blast-radius,hygiene-analyzer,semantic-diff,repo-dna,ast-grep-runner,triplet-grouper}.ts` (10 files) | **P0 Compiler Attribution (`EXT-01`, `S2-C4-NEW-01`, `S2-C5-NEW-01`)**: Quy gán diagnostic `TS2554`/`TS2555`/`TS2769` bằng TypeChecker/AST theo callee/receiver thay vì file-level (`BaseApiService` nhận đúng 4 lỗi, `order.constants.ts` = 0 lỗi!); **Angular AST Rules** (`S1-C4-02` XSS pipe không sanitize như `\| async`/`\| unsafe`, `S1-C4-03` OnPush false-negative, `S1-C4-05` RxJS subscribe leak, `S1-C4-08` Angular 19 Signal call không báo nhầm template method call, `S1-C4-10` chỉ phát `githubSuggestion` cho OnPush khi đã có import, `S2-C4-NEW-04` chặn delete-line trên braceless `if`/`for`); **Duplicate & Drift & Hygiene** (`S1-C4-12..31`, Tarjan SCC + `MAX_GRAPH_DEPTH=5` + merge `tsconfig.paths`, chuẩn hóa duplicate detector & copy-paste detector). |
| **F3** | `nguyentung1641` (`antigravity_2`) | `ai/{pricing,claude-cli,codex-cli,batch-reviewer,provider,rule-compiler,fix-prompt}.ts`, `rules/{loader,dry-run,local-patch,repo-guidelines}.ts`, `cli.ts`, `mcp/mcp-server.ts` (13 files) | **P0 Local Patch Engine** (`S2-C7-NEW-03`, `S2-C3-NEW-02`, `S1-C3-08`: chặn ghi văn xuôi tiếng Việt vào mã nguồn, tự thêm `ChangeDetectionStrategy` vào `@angular/core` import, hỗ trợ delete-line `replacement: ""`, Undo an toàn cả khi đảo thứ tự nhiều patch); **Official AI Pricing & Budget** (`S2-C8-NEW-07`, `S1-C8-03`, `S2-C8-NEW-02`: `o3` `$2/$8`, `gpt-5` `$1.25/$10` + `0.1x` cache, `claude-opus-4-5` `$5/$25`, cảnh báo 99.5% giữ `warning` chưa báo `exceeded`); **Rules & Security** (ReDoS/ast-grep validator, symlink `realpath` guard trong `repo-guidelines.ts`/`dry-run.ts`, `verifyAndConvertAiFindings` tôn trọng `enabled: false`, `importRepoRules` truyền `db` ghi nhận chi phí AI, `canAutoFix` trên MCP không đánh dấu văn xuôi). |
| **F4** | `nguyentung1643` (`antigravity_4`) | `testing/{pr-test-planner,playwright-runner,self-healer,visual-diff}.ts`, `components/VerificationStudioModal.tsx` (5 files) | **P0 Live `TMPDIR` `ENOENT` Crash (`S2-C6-NEW-01`)**: Thêm `ensureWritableTmpDir()` chạy trước mọi `chromium.launch(...)` trong `playwright-runner.ts` & `visual-diff.ts`; **P1 Dangling `()` (`S2-C6-NEW-02`)**: Lọc sạch ngoặc rỗng (`"CustomerTable ()"` → `"CustomerTable"`); **Self-Healing Precision (`S1-C6-07`)**: Sửa khớp class token chính xác `.btn-submit` → `.btn-submit-v2`, gộp nhiều rename trên cùng 1 dòng tránh đè patch; **VerificationStudioModal**: đồng bộ slider Visual Diff, trạng thái nút chạy và xử lý lỗi rõ ràng. |
| **F5** | `nguyentung1644` (`antigravity_nguyentung1644`) | `utils/{format,syntax}.ts`, `styles/index.css`, `components/{ReviewSummaryBar,MergeReadinessStrip,UnitSidebar,DiffWorkspace,InspectorDrawer,WelcomeSetup,TitleBar,ScanProgressOverlay,ToastHost}.tsx` (12 files) | **P0 Merge Readiness (`S1-C2-01`, `S1-C2-04`)**: Chốt lỗi Critical vẫn giữ trạng thái **Chưa nên Merge** cho tới khi sửa; `tsc` chưa chạy / `githubComments === undefined` hiển thị trung tính `neutral` thay vì tích xanh giả; **Launchpad (`UI-10`, `UI-11`, `S2-C1-NEW-01`, `S1-C1-21`)**: Kéo nút `Bắt đầu Review` lên trên nếp gấp `900px` (`y=504..536`), đổi nhãn repo local từ `"GitHub PRs 1"` → `"Nhánh PR Local 1"`; **Cockpit & CSS (`S2-C2-NEW-06`, `UI-06`, `S2-C3-NEW-03`, `S2-C3-NEW-04`)**: Sửa font `"nhóm"` từ mono → sans, đồng bộ đếm `Trùng lặp` giữa SummaryBar & Inspector (`11 === 11`), sửa CSS cascade Tailwind v4 và lỗi cắt dropdown `⋯` do `content-visibility: auto`. |
| **F6** | `nguyentung1645` (`antigravity_8`) | `App.tsx`, `api/client.ts`, `components/{RuleStudioModal,ExportActionModal,AiBudgetModal,CommandPalette,CodePeekModal,ShortcutsHelpModal,InteractiveTourOverlay}.tsx`, `src-tauri/{src/lib.rs,capabilities/default.json}` (11 files) | **P0 Data Consistency (`UI-01`, `S1-C2-10`, `S1-C5-03`)**: Tính `externalBlastCount` không giới hạn từ toàn bộ `!c.inPr` trên mọi unit (`21` thay vì `14`) + `Sơ đồ 22` (`21 + 1`); **P0 Noise Drawer (`S1-C2-03`)**: Bấm `package-lock.json` không còn bị `useEffect` giật ngược về `order.constants.ts`; **P1 Hotkeys & Focus (`S1-C8-11`, `UI-12`, `S1-C5-10`)**: Hỗ trợ CapsLock `J`/`K`, bỏ xung đột bộ gõ Telex IME, phân tầng `Escape` modal, giữ focus input `CommandPalette` khi bấm `Tab`; **Modals & Tauri**: Vá out-of-order rules toggle, không reset bản nháp ExportActionModal khi chạy nền, khóa quyền Tauri capabilities & xử lý lỗi Rust sạch. |
| **F7** | `nguyentung1646` (`antigravity_7`) | `analyzer/{architecture-graph,archify-engine}.ts`, `components/{PrBriefingModal,ArchitectureGraphView}.tsx` (4 files) | **P0 Non-Bleed & Tarjan SCC (`S2-C5-NEW-01`, `S1-C5-01`, `S1-C5-06`)**: Bỏ hoàn toàn `compilerCodeByFile` bleed, phát hiện chu trình ≥3 node bằng Tarjan SCC, bỏ qua `import type`, hash 8 ký tự chống đụng độ slug external; **P0 HTML Export (`S1-C5-08`)**: Sửa `RISK_ORDER[tier] \|\| 4` → `?? 4` để Critical (`0`) không bị đẩy xuống đáy; **P1 PR Briefing (`UI-07`, `S2-C5-NEW-02`)**: Đếm đủ `5 trục` drift trước khi cắt, lọc sạch pure-noise clusters (45 nhóm / 85 file); **P2 WCAG AA Light Mode (`S1-C5-11`)**: Nâng màu chữ pill SVG nền sáng lên `#be123c`, `#b45309`, `#7e22ce` (tương phản ≥ 4.5:1); **Contract Fix**: Giữ `stats.externalImpactCount = externalNodes.length` & `stats.circularEdgeCount = circularEdges.length` (đảm bảo bất biến tích hợp) song song với `totalExternalImpactCount` (`21`) & `circularCycleCount` (`1`). |

---

## 2. Kiểm Chứng Build, Typecheck, Tests & Regression Suite

| Lệnh kiểm chứng | Phạm vi | Kết quả |
|---|---|---|
| `pnpm typecheck` | `@prism/shared`, `@prism/engine`, `@prism/fixtures`, `@prism/desktop` | **PASS** (0 lỗi TypeScript) |
| `pnpm build` | `@prism/shared`, `@prism/engine`, `@prism/desktop` (Vite production bundle) | **PASS** (0 lỗi; Vite build `1.33s`) |
| `cargo check --manifest-path apps/desktop/src-tauri/Cargo.toml` | Tauri v2 Native macOS Rust Shell | **PASS** (0 lỗi, `0.38s`) |
| `pnpm --filter @prism/engine test` | `unit.test.ts` (3) + `ai-budget.test.ts` (4) + **`audit-regressions.test.ts` (8 mới)** | **PASS — 15/15 tests** |
| `pnpm --filter @prism/fixtures test` | `engine.integration.test.ts` (128-file Angular PR End-to-End + HTTP WOW features + MCP) | **PASS — 7/7 tests** |
| Desktop `computeMergeReadiness` regression assertions (`tsx`) | `S1-C2-01` (accepted Critical blocks merge) & `S1-C2-04` (neutral when tsc/GitHub not run) | **PASS — 100%** |

### Chi tiết 8 Regression Tests mới trong [audit-regressions.test.ts](file:///Users/quang-tung/.t3/scratch/2026-12-05-hien-tai-toi-muon-lam-467174e3/packages/engine/src/__tests__/audit-regressions.test.ts)
1. **`S1-C1-02` / `S1-C8-07`**: Evil Origin (`https://evil.example.com`) bị chặn `HTTP 403` không có `ACAO: *`; localhost Origin được phép và echo rõ ràng; JSON lỗi trả `HTTP 400`.
2. **`S1-C1-01` / `S1-C3-02`**: `db.saveRun()` giữ nguyên `decision: 'accepted'` và `editedMessage` sau khi re-save run cùng ID.
3. **`S2-C5-NEW-01` / `S1-C5-01` / `S1-C5-06` / `S1-C5-08`**: `order.constants.ts` không dính lây `TS2554` từ `BaseApiService`; bất biến node/edge của `graph.stats` đúng tuyệt đối; chu trình 3 node được phát hiện (`circularCycleCount=1, circularEdgeCount=3`); `import type` cycle bị bỏ qua; `exportArchifyStandaloneHtml` không còn bug `|| 4`.
4. **`S1-C4-02`**: `ng-xss-innerhtml` bắt được `[innerHTML]="content | async"` và `| unsafePipe`, đồng thời cho qua `| safeHtml`.
5. **`S1-C2-06` / `S2-C2-NEW-04`**: Di chuyển dòng bảo vệ `if (!isAdmin) return;` xuyên qua context KHÔNG bị xếp vào nhiễu; đường dẫn git C-quoted UTF-8 `\304\221\341\273\221i.ts` giải mã đúng thành `src/đối.ts`.
6. **`S1-C3-08` / `S2-C7-NEW-03` / `S2-C7-NEW-07`**: `applyFindingFixToLocalFile` từ chối văn xuôi tiếng Việt; tự import `ChangeDetectionStrategy` cho `ng-missing-onpush` và Undo khôi phục byte-for-byte; áp dụng 2 patch và Undo patch #1 trước vẫn giữ nguyên patch #2.
7. **`S2-C6-NEW-01` / `S2-C6-NEW-02` / `S1-C6-07`**: `ensureWritableTmpDir()` tự khôi phục khi `TMPDIR` trỏ vào `/dev/null/prism-stale-tmpdir`; `generatePrTestPlan` không phát sinh `"()"`; `analyzePrSelfHealing` vá đúng `.btn-submit` → `.btn-submit-v2`.
8. **`S2-C8-NEW-07` / `S1-C8-03` / `S2-C8-NEW-02`**: Giá `o3` (`$2/$8`), `gpt-5` (`$1.25/$10`, cache `0.1x`), `claude-opus-4-5` (`$5/$25`) khớp chính thức; hạn mức 99.5% trả `warning` (`99%`), không nhảy sớm sang `exceeded`.

---

## 3. Tái Kiểm Định Đối Chiếu Ngoài (Stage 3 Pass 2) & Live UI (Stage 4 Pass 2)

- **External Ground-Truth Pass 2** ([external-crosscheck.md](file:///Users/quang-tung/.t3/scratch/2026-12-05-hien-tai-toi-muon-lam-467174e3/audit-reports/03-STAGE3-EXTERNAL-CROSSCHECK/external-crosscheck.md), dữ liệu thô [crosscheck-output-postfix.json](file:///Users/quang-tung/.t3/scratch/2026-12-05-hien-tai-toi-muon-lam-467174e3/audit-reports/03-STAGE3-EXTERNAL-CROSSCHECK/crosscheck-output-postfix.json)):
  - **100% MATCH** trên Git Diff (`129` files, `+2886/-35`, `44` noise), Tarjan SCC (`1` cycle), E2E Self-Healing (`2/2`), Findings bounds (`0` outside-hunk, `0` mismatch).
  - **CORS Evil Origin** chuyển từ `200 / ACAO: *` → **`403 Forbidden / ACAO: null`**.
  - **Compiler Attribution**: `BaseApiService` = `4` lỗi `TS2554`, `order.constants.ts` = **`0` lỗi**.
  - **Archify HTML Export**: `has RISK_ORDER || 4 bug: False`.
- **Live Browser UI Pass 2** ([live-ui-test-report.md](file:///Users/quang-tung/.t3/scratch/2026-12-05-hien-tai-toi-muon-lam-467174e3/audit-reports/04-STAGE4-LIVE-UI-TESTS/live-ui-test-report.md)):
  - **15/15 lỗi UI & logic tái hiện từ Pass 1 đều PASS trên trình duyệt thật** (Dark + Light mode `1440×900`, chạy với Engine thật vừa build lại): Launchpad CTA trên nếp gấp (`y=504..536`), `Nhánh PR Local 1`, `21 file ngoài PR`, `Sơ đồ 22`, `Trùng lặp 11 === 11`, `"129 → 45 nhóm"` sắc nét, Noise Drawer `package-lock.json` giữ ổn định, CapsLock `J`, CommandPalette `Tab`, Archify SVG không còn `TS ×4` giả trên `order.constants.ts`, Light Mode WCAG AA `#be123c`/`#b45309`/`#7e22ce`, PR Overview `5 trục` + `45 nhóm` reviewable, và **Visual Diff Chromium chạy thật chụp ra 2 ảnh `1120×680` không còn lỗi `ENOENT`**.

---

## 4. Hậu Kiểm Độc Lập Sau Sửa (Stage 6 — Tài khoản #8 `hoaithuong2707.huflit`)

Subagent hậu kiểm độc lập (`antigravity_5`, không tham gia viết bản vá ở Stage 5) đã đọc trực tiếp toàn bộ `git diff` trên 10 khu vực rủi ro cao nhất và chạy kiểm chứng tự động (read-only):

- **Kết luận tổng quát:** **`0 blocking regressions found`** — 0 lỗi hồi quy chặn phát hành; `pnpm test` (15/15 engine + 7/7 fixtures) & `tsc --noEmit` đều PASS.
- **Kết quả chi tiết 10/10 khu vực:**
  1. **CORS / Host / Path Security:** `PASS-WITH-NOTE` → Đã siết thêm ngay cả 2 khuyến nghị hardening không chặn từ hậu kiểm: chặn `.git/` trong `/api/repo/file-slice` (`403`) và chặn mở file có POSIX exec bit `+x` bằng trình mở mặc định `'default'` trong `editor.ts`.
  2. **Triage Persistence (`db.ts`, `pipeline.ts`):** `PASS-WITH-NOTE` (bảo toàn 100% `decision`/`editedMessage`/`suppression_id`, không hồi sinh manual findings đã xóa).
  3. **Compiler Attribution & Graph Contract:** `PASS` (`order.constants.ts` 0 bleed, `prNodeCount + externalImpactCount === nodes.length`, Tarjan SCC 3+ node, bỏ `import type`, 0 mẫu `|| 4`).
  4. **Local Patch Engine:** `PASS-WITH-NOTE` (từ chối văn xuôi, tự import `ChangeDetectionStrategy`, hỗ trợ delete-line `replacement: ""`, Undo lệch thứ tự).
  5. **Verification Studio:** `PASS` (`ensureWritableTmpDir()` trước mọi `chromium.launch()`, `stripEmptyBrackets`, self-healing lookaround chính xác `.btn-submit` → `.btn-submit-v2`).
  6. **Merge Readiness & UI Correctness:** `PASS` (Critical accepted giữ chặn merge, `tsc`/GitHub thiếu hiển thị trung tính, Noise Drawer `package-lock.json` ổn định, CapsLock `J`, Launchpad CTA trên fold 900px + `Nhánh PR Local`).
  7. **AI Pricing & Budget:** `PASS` (`o3` `$2/$8`, `gpt-5` `$1.25/$10`, `opus-4-5` `$5/$25`, cảnh báo 99.5% giữ `warning`).
  8. **Diff Parser:** `PASS` (moved guard statement không thành nhiễu, C-quoted UTF-8 giải mã chuẩn).
  9. **Tauri Capabilities:** `PASS` (4 quyền tối thiểu, sắp xếp Node SemVer số học `v22 > v9`).
  10. **Regression Suite Coverage:** `PASS-WITH-NOTE` → Đã bổ sung ngay theo khuyến nghị hậu kiểm: regex `/RISK_ORDER\[[^\]]+\]\s*\|\|\s*4/`, template interpolation `CustomerTable ({{ count }})` cho `stripEmptyBrackets`, test `/api/repo/file-slice` symlink escape & `.git/config` (`403`), và test `githubSuggestion` delete-line (`replacement: ""`) + Undo.
