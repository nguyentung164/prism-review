# PrismReview — Kế Hoạch Tổng Thể Kiểm Định Phản Biện, Đối Chiếu Độc Lập & Test UI Thực Tế

- **Dự án:** PrismReview (`@prism/shared`, `@prism/engine`, `@prism/fixtures`, `@prism/desktop` / Tauri v2 macOS)
- **Workspace:** `/Users/quang-tung/.t3/scratch/2026-12-05-hien-tai-toi-muon-lam-467174e3`
- **Commit baseline:** `5f49f37` (`main`)
- **Bắt đầu:** 2026-12-06 10:27 (UTC+7)
- **Mục tiêu:**
  1. Phản biện toàn bộ màn hình & chức năng trong vai **người dùng thực tế** (Angular Tech Lead / macOS Reviewer) nhằm phá bỏ tâm lý "AI tự ngộ nhận code mình làm đã đúng".
  2. Dùng **subagent độc lập ở tài khoản khác** để phản biện chéo (Counter-Audit): vừa truy quét lỗi mà vòng 1 bỏ sót, vừa kiểm chứng từng báo cáo lỗi để phân loại rạch ròi `CONFIRMED-100%-BUG` vs `FALSE-POSITIVE` vs `AMBIGUOUS-PRODUCT-QUESTION`.
  3. **Đối chiếu bằng công cụ ngoài & tài liệu chính thức (External Ground-Truth):** `git`, `tsc`, `sqlite3`, parser Python/Node độc lập (AST, Tarjan SCC phát hiện vòng lặp import, pixel diff, đếm dòng diff), và tài liệu web chính thức (Angular 19, Anthropic/OpenAI pricing, GitHub Pull Request Reviews REST API).
  4. **Test trực tiếp trên UI thực tế (Live Chromium Preview + Engine thật):** Kiểm tra toàn bộ màn hình, tab, modal, drawer, filter, phím tắt, Dark/Light mode, và đối chiếu 100% số liệu hiển thị trên UI khớp với API & dữ liệu đối chiếu ngoài.
  5. **Fix triệt để 100% lỗi sai logic / sai data / lỗi UI / lỗi bảo mật đã xác nhận**, viết regression tests, build lại, và **re-test UI thực tế + kiểm định hậu kiểm**.

---

## 1. Danh Sách Tài Khoản Subagent Xoay Vòng

| Slot | Tài khoản | `providerInstanceId` | Model |
|---|---|---|---|
| A0 | `anabella99811` | `antigravity_6` | `gemini-4-neon` (xhigh) |
| A1 | `nguyentung164` | `antigravity` | `gemini-4-neon` (xhigh) |
| A2 | `nguyentung1641` | `antigravity_2` | `gemini-4-neon` (xhigh) |
| A3 | `nguyentung1643` | `antigravity_4` | `gemini-4-neon` (xhigh) |
| A4 | `nguyentung1644` | `antigravity_nguyentung1644` | `gemini-4-neon` (xhigh) |
| A5 | `nguyentung1645` | `antigravity_8` | `gemini-4-neon` (xhigh) |
| A6 | `nguyentung1646` | `antigravity_7` | `gemini-4-neon` (xhigh) |
| A7 | `hoaithuong2707.huflit` | `antigravity_5` | `gemini-4-neon` (xhigh) |

> Nguyên tắc chống ngộ nhận: **Mỗi cụm màn hình ở Stage 2 BẮT BUỘC chạy bởi một tài khoản KHÁC với Stage 1** (`slot[(i + 4) % 8]`), không chia sẻ hội thoại cũ, phải đọc lại code thật và kiểm chứng bằng bằng chứng thực tế.

---

## 2. Phân Rã Toàn Bộ 15 Màn Hình / Phân Hệ Thành 8 Cụm Kiểm Định (C1–C8)

| Cụm | Mã màn hình & Phạm vi | File trọng tâm | Stage 1 (Phản biện người dùng) | Stage 2 (Phản biện chéo) | Trạng thái |
|---|---|---|---|---|---|
| **C1** | **S01** Launchpad (`WelcomeSetup`)<br>**S02** TitleBar / Theme / Zen / Editor / Live Watch / Toasts<br>**S03** ScanProgress / SSE / Cancel-Resume / Tauri Shell | `WelcomeSetup.tsx`, `TitleBar.tsx`, `ToastHost.tsx`, `ScanProgressOverlay.tsx`, `App.tsx` (boot/SSE/watch), `pipeline.ts`, `git/index.ts`, `git/inbox.ts`, `git/editor.ts`, `git/working-tree-watcher.ts`, `src-tauri/src/lib.rs` | `anabella99811` (`antigravity_6`) — `DONE (33)` | `nguyentung1644` (`antigravity_nguyentung1644`) — `DONE (29 confirm, 4 partial, +10 new)` | `FIXED & VERIFIED` |
| **C2** | **S04** ReviewSummaryBar & MergeReadinessStrip<br>**S05** UnitSidebar, Grouping (Risk/Cluster/Chapters), Filtering, Noise Drawer & Triplet Grouper | `ReviewSummaryBar.tsx`, `MergeReadinessStrip.tsx`, `UnitSidebar.tsx`, `utils/format.ts`, `App.tsx` (filtering/counts/persistence), `analyzer/triplet-grouper.ts`, `git/diff-parser.ts` | `nguyentung164` (`antigravity`) — `DONE (21)` | `nguyentung1645` (`antigravity_8`) — `DONE (16 confirm, 5 partial, +8 new)` | `FIXED & VERIFIED` |
| **C3** | **S06** DiffWorkspace, Triplet Tabs, Unified/Split Diff, Focus Mode, Inline Findings, Local Patch/Undo, Manual Findings, Unit AI Review | `DiffWorkspace.tsx`, `utils/syntax.ts`, `analyzer/semantic-diff.ts`, `rules/local-patch.ts`, `server.ts` (finding/manual/patch/unit-ai routes) | `nguyentung1641` (`antigravity_2`) — `DONE (22)` | `nguyentung1646` (`antigravity_7`) — `DONE (20 confirm, 2 partial, +8 new)` | `FIXED & VERIFIED` |
| **C4** | **S07** InspectorDrawer (Drift, Duplicates, Blast Radius, Hygiene/Compiler, Accepted Queue)<br>**S14** Bộ phân tích lõi & 21 Rules mặc định | `InspectorDrawer.tsx`, `default-rules.ts`, `angular-ast-rules.ts`, `repo-dna.ts`, `duplicate-detector.ts`, `consistency-drift.ts`, `blast-radius.ts`, `compiler-check.ts`, `hygiene-analyzer.ts`, `ast-grep-runner.ts` | `nguyentung1643` (`antigravity_4`) — `DONE (32)` | `hoaithuong2707.huflit` (`antigravity_5`) — `DONE (29 confirm, 3 partial, +10 new)` | `FIXED & VERIFIED` |
| **C5** | **S08** PR Briefing & Architecture Graph / Archify Engine & HTML Export | `PrBriefingModal.tsx`, `ArchitectureGraphView.tsx`, `analyzer/architecture-graph.ts`, `analyzer/archify-engine.ts`, `server.ts` (graph/archify routes) | `nguyentung1644` (`antigravity_nguyentung1644`) — `DONE (13)` | `anabella99811` (`antigravity_6`) — `DONE (11 confirm, 2 partial, +7 new)` | `FIXED & VERIFIED` |
| **C6** | **S09** Verification Studio (TestSprite E2E Planner, Playwright Runner, Self-Healing Selectors, Visual Regression Diff) | `VerificationStudioModal.tsx`, `testing/pr-test-planner.ts`, `testing/playwright-runner.ts`, `testing/self-healer.ts`, `testing/visual-diff.ts`, `server.ts` (verification routes) | `nguyentung1645` (`antigravity_8`) — `DONE (13)` | `nguyentung164` (`antigravity`) — `DONE (12 confirm, 1 partial, +8 new)` | `FIXED & VERIFIED` |
| **C7** | **S10** Rule Studio (NL Compiler, Dry-Run, Repo Guidelines Importer, Suppressions)<br>**S11** Export Action Modal (GitHub Draft Publisher & Fix Prompt) | `RuleStudioModal.tsx`, `ExportActionModal.tsx`, `rules/loader.ts`, `rules/dry-run.ts`, `rules/repo-guidelines.ts`, `ai/rule-compiler.ts`, `git/github.ts`, `ai/fix-prompt.ts` | `nguyentung1646` (`antigravity_7`) — `DONE (14)` | `nguyentung1641` (`antigravity_2`) — `DONE (13 confirm, 1 partial, +8 new)` | `FIXED & VERIFIED` |
| **C8** | **S12** AI Budget, Pricing, CLI Runners, SQLite Ledger & Cache<br>**S13** CommandPalette, CodePeek, GuideHub, InteractiveTour, Hotkeys<br>**S15** CLI, MCP Server & HTTP Security | `AiBudgetModal.tsx`, `CommandPalette.tsx`, `CodePeekModal.tsx`, `ShortcutsHelpModal.tsx`, `InteractiveTourOverlay.tsx`, `ai/pricing.ts`, `ai/claude-cli.ts`, `ai/codex-cli.ts`, `ai/batch-reviewer.ts`, `ai/provider.ts`, `storage/db.ts`, `cli.ts`, `mcp/mcp-server.ts`, `server.ts` (security/budget/slice) | `hoaithuong2707.huflit` (`antigravity_5`) — `DONE (18)` | `nguyentung1643` (`antigravity_4`) — `DONE (16 confirm, 1 partial, 1 Q, +11 new)` | `FIXED & VERIFIED` |

---

## 3. Lộ Trình Thực Thi & Cấu Trúc File Theo Dõi

- `audit-reports/00-MASTER-PLAN.md` — File tổng hợp & dashboard tiến độ sống.
- `audit-reports/01-STAGE1-REAL-USER-CRITIQUE/C1.md` .. `C8.md` — Báo cáo phản biện người dùng thực tế của 8 cụm.
- `audit-reports/02-STAGE2-COUNTER-AUDIT/C1.md` .. `C8.md` — Báo cáo phản biện chéo độc lập của 8 cụm (phân loại `CONFIRMED-100%-BUG` / `FALSE-POSITIVE` / `AMBIGUOUS-PRODUCT-QUESTION` + các lỗi bỏ sót mới phát hiện).
- `audit-reports/03-STAGE3-EXTERNAL-CROSSCHECK/external-crosscheck.md` — Đối chiếu độc lập bằng `git`, `tsc`, `sqlite3`, script Python/Node độc lập và tài liệu web chính thức (Angular 19, Anthropic/OpenAI pricing, GitHub REST API).
- `audit-reports/04-STAGE4-LIVE-UI-TESTS/live-ui-test-report.md` — Kịch bản và kết quả test trực tiếp trên trình duyệt thật (Dark + Light mode, tất cả màn hình, đối chiếu 100% số liệu hiển thị với API & external ground truth, kèm ảnh chụp màn hình).
- `audit-reports/05-FIX-LOG-AND-REVERIFY.md` — Toàn bộ các bản vá cho lỗi xác nhận 100%, unit/integration regression tests, kết quả build/typecheck/test, kết quả re-test UI sau fix và kiểm định hậu kiểm độc lập.

---

## 4. Bảng Tiến Độ Sống (Live Status)

| Giai đoạn | Trạng thái | Ghi chú |
|---|---|---|
| Baseline (`typecheck` + `test`) | `DONE` | Typecheck 4/4 packages PASS; Engine 7/7 tests PASS; Fixtures 7/7 tests PASS |
| Stage 1: Real-User Adversarial Critique (C1–C8) | `DONE` | 8/8 cụm hoàn tất (166 findings ban đầu, ~520KB báo cáo) |
| Stage 2: Independent Cross-Account Counter-Audit (C1–C8) | `DONE` | 8/8 cụm xoay vòng `(i+4)%8` hoàn tất (146 confirm, 19 partial, 1 Q + **70 lỗi mới bổ sung**) |
| Stage 3: External Tools & Web Ground-Truth Cross-Check | `DONE` | Pass 1 + Pass 2 (`crosscheck.py` + docs chính thức Angular 19 / Anthropic / OpenAI / GitHub) — Pass 2 MATCH 100% |
| Stage 4: Live Browser UI Verification & Data Reconciliation | `DONE` | Pass 1 + Pass 2 trên `127.0.0.1:1420` + Engine thật `47891` (Dark + Light `1440×900`) — 15/15 lỗi tái hiện đều PASS |
| Stage 5: Fix 100%-Confirmed Bugs + Regression Tests | `DONE` | 7 Fixers (`F1`–`F7`), 65 files sửa + `audit-regressions.test.ts` (8 regression groups); `pnpm typecheck && build && test` + `cargo check` PASS 100% |
| Stage 6: Post-Fix Live UI Re-Test & Independent Sign-Off | `DONE` | Hậu kiểm độc lập tài khoản #8 (`hoaithuong2707.huflit`): **`0 blocking regressions found`**, đã áp dụng thêm cả 4 mục hardening/test nhỏ |
