# Changelog

All notable changes to **PrismReview** are documented in this file.
This project adheres to [Semantic Versioning](https://semver.org/).

## [0.1.15] - 2027-01-02

- **PR scan** — Animate the prism and highlight the current step as the engine reads the diff, analyzes code, and saves the results. Show file counts as soon as the diff is available and mark AI as skipped in AST Only mode.
- **Progress meter** — Keep the displayed percentage tied to engine milestones. Show a bounded, labeled estimate between milestones and the elapsed time since the last update. Show 100% after the results are saved.
- **Screen transitions** — Animate the splash handoff and transitions between Launchpad, scanning, and review. Keep the diff scroll position when switching to the PR overview or verification. Respect reduced-motion preferences.

## [0.1.14] - 2027-01-02

- **Desktop startup** — Add an animated vector splash with a faceted prism, refracted light, and a sequence that moves from code to a review checkmark. Show engine connection status during startup.
- **Launchpad** — Carry the prism illustration into the history panel on a fresh workspace. Add motion to panel entrances and tab changes.
- **Review workspace** — Animate transitions between the diff, architecture, verification, and inspector views. Highlight the selected review group.
- **Accessibility** — Respect the operating system's reduced-motion preference in both light and dark themes.

## [0.1.13] - 2026-12-31

- **Desktop** — Use native macOS and Windows window controls on the same row as the review toolbar. Open the diff workspace in Findings view by default.
- **PR review** — Show blocking diagnostics with file, line, and compiler message in the overview. Block approval while required checks fail and let reviewers send the issue as a GitHub comment, with an image when supported by GitHub CLI.
- **Compiler checks** — Report test compilation and dependency issues separately from application build failures. Show static analysis coverage by language and project.
- **Verification Studio** — Resolve Angular routes from router configuration, including files outside the PR diff. Live checks fail on unexpected navigation and report observed API traffic separately from endpoints that still need a test action. Selector scans report when they reach their file limit.
- **Archify Studio** — Improve Java dependency resolution and make the architecture graph easier to navigate.

## [0.1.12] - 2026-12-23

Fewer false alarms, checks for more languages, and detection of copied or misplaced code in large Angular/TypeScript pull requests.

### Code Consistency
- **Copied functions (`dna-copied-code`)**: Compares the body of every new function and class method with the whole repository. Renamed variables and different formatting are still recognised. Code that was only moved is not reported.
- **Changed one copy, not the other (`dna-copy-drift`)**: Low-priority remark when two functions were identical and the pull request changed only one.
- **Duplicate constants and models**: Reported as a defect only when identical to something already in a shared location. Everything else is advice.
- **Unusual location (`struct-unusual-folder`, `struct-unusual-import`)**: Learns where each kind of file lives from the repository itself.
- **Style drift**: Ignores files that already used the other style and folds repeated remarks into one. No longer suggests removing `OnPush`.

### Defects Separated from Advice
- **Finding gate**: Every static finding passes one gate. Remarks about style or cost are labelled "Góp ý" and barely affect the score. Remarks on a pattern the repository already uses widely are folded into one.
- **Static coverage strip**: The report states how deeply each language was checked and names the languages that were not.
- **AST rules**: Reworked Angular/TypeScript/SCSS rules and compiler checks, with labelled controls (`pnpm bench:ast`).

### Languages and Project Stacks
- **Syntax rules** for Java, Python, Go, C#, PHP, Ruby, Rust, C/C++ and SQL (including Doma and MyBatis). There is no type checking for these languages.
- **Stack detection**: Each file is matched to its own project's languages and frameworks, and only the matching rules run. Rule Studio shows the detected stack and hides rules that do not apply.

### AI Review
- **Proof pass**: AI findings are checked against the code before they are shown as defects. Unproven ones become advice.
- **More of the diff reaches the AI**: Long diffs are split instead of cut, and deleted lines are reviewed too.
- **Merged duplicates**: Findings from Claude and Codex about the same problem are combined.
- **Generated rules**: A rule written by AI must pass its own good and bad samples before it can be enabled.

### Known Limits
- Functions that do the same thing but are written differently are only found by the AI review.
- Dart, Kotlin and Swift have no static rules.

## [0.1.11] - 2026-12-17

Major Core Diff Workspace Upgrade, P0 Security & Reliability Hardening, Pending-Only Review Filter & Smart Next, Analyzer Precision Upgrades, and ~80,000 LOC Streamlining Release.

### Core Diff Review Workspace & Triage UX
- **Stateful 13+ Language Syntax Highlighter (`syntax.ts`)**: Replaced stateless regex highlighting with a zero-dependency stateful multi-language lexer (TS/TSX/JS/JSX, HTML/Vue/Svelte/XML, CSS/SCSS, JSON, Python, Go, Rust, Java/Kotlin/C#/Swift/Dart, SQL, YAML/TOML, Bash, Dockerfile, Markdown) with isolated old/new diff hunk lexer states (`tokenizeDiffHunkLines`).
- **Word-Level Intra-Line Diff & Similarity-Aligned Split View (`wordDiff.ts`, `DiffWorkspace.tsx`)**: Highlights exact changed tokens underneath syntax colors in both Unified & Split views, aligns modified line pairs by similarity, synchronizes horizontal scrolling across Split cells, adds GitHub-style hunk gap context expansion, renders syntax-highlighted code suggestions, defaults to full readable diffs (`focusMode = false`), fixes `LEFT`/`RIGHT` GitHub comment and finding anchoring, and adds ±25-line context expansion in `CodePeekModal`.
- **Pending-Only Filter & Smart Next Navigation (`findingNavigation.ts`, `UnitSidebar.tsx`, `DiffWorkspace.tsx`, `App.tsx`)**: Added persistent `Chưa xử lý` (`onlyPendingFindings`, shortcut `U`) filtering, Smart Next that skips already-resolved findings and jumps directly to the next actionable issue across files/units, and a resolved-file stability guard banner.
- **Merge Readiness & Launchpad Polish (`merge-readiness.ts`, `CommandPalette.tsx`, `WelcomeSetup.tsx`)**: Added explicit `high-pending` warning check cards aligned with yellow `"Cần Review Kỹ"` status, fixed `CommandPalette` empty-query truncation and closed-state memo work, and fixed Launchpad `"Nạp ngay"` handling for remote repository URLs.

### Analyzer Precision, Multi-Language AST & Rule Studio
- **Sharper Static Analysis (`angular-ast-rules.ts`, `ast-grep-runner.ts`, `repo-dna.ts`, `duplicate-detector.ts`, `consistency-drift.ts`, `hygiene-analyzer.ts`, `rule-compiler.ts`, `dry-run.ts`, `RuleStudioModal.tsx`)**: Expanded multi-language AST precision, project-level rule disable/restore actions (`project-rule-actions.ts`), cleaner fix prompt formatting (`fix-prompt.ts`), and regression tests (`ast-precision-and-multilang.test.ts`, `project-rule-disable.test.ts`).

### P0 Security & Reliability Hardening
- **Engine Server, Auth & SQLite (`server.ts`, `db.ts`, `repo-guidelines.ts`, `cli.ts`)**: Tightened CORS `isAllowedOrigin()` to known Prism/Tauri ports or `PRISM_ALLOWED_ORIGINS`, added query-token auth on `/api/workspaces/:id/stream`, guarded `/api/rules/discover` with `validateGitRepoPath`, restricted extra guidelines to `.md/.mdx/.mdc/.txt`, enabled SQLite `busy_timeout=5000` & `foreign_keys=ON`, added `safePatchRunArtifact()` to eliminate stale run resurrection races, bounded verification caches, and added `0600` session token discovery for `prism open` / fail-closed `prism ci`.
- **Pipeline, AI Batch Reviewer, Pricing, Healer & Tauri Host (`pipeline.ts`, `batch-reviewer.ts`, `pricing.ts`, `pr-healer.ts`, `verify-heal-loop.ts`, `workspace-runner.ts`, `local-patch.ts`, `lib.rs`)**: Passed `effectiveHeadRef` across blast-radius/compiler/hygiene analyzers with stage isolation, enforced UTF-8 byte diff budgeting without truncated cache poisoning, applied USD caps strictly to `billingMode === 'api'` (never blocking flat-rate `subscription` users), blocked PR Healer edits to sensitive files (`package.json`, lockfiles, `.github`, `.env*`, `.git`), guarded against truncated AI full-file overwrites, fixed workspace runner stdout line buffering, and extended Tauri sidecar graceful shutdown wait to 4s.

### Architecture Streamlining (~80,000 LOC Removed)
- **Focused Desktop & Engine Footprint**: Removed redundant demo/meta-guide overlays (`UiGuideOverlay`, `InteractiveTourOverlay`, `uiGuideCatalog`), Cross-Exam theater, Team Memory, 60s PR Walkthrough & AI Slop Radar, Full-Stack Bridge heuristics, Verification QA bloat (`visual-diff`, `api-runner`, `prd-intent-planner`, `regression-memory`, `benchmark-runner`, `mcp-installer`), Archify HTML SPA bloat, and the Mobile Companion app/bridge — focusing Verification Studio on 3 core tabs (**TestSprite E2E**, **Autify Self-Healing**, **MCP Server · 8 tools**) and shrinking `ShortcutsHelpModal` to a fast 3.6 kB reference modal.

## [0.1.10] - 2026-12-16

Major Desktop Diff & SQLite History Performance Optimization, Engine/UI Stress Benchmarks, and Real-World Golden Evaluation Suite.

### Performance Optimizations
- **6.5x Faster Launchpad Run History on Large SQLite DBs (`db.ts`)**: Replaced per-query `json_extract(data_json, '$.compilerCheck')` full-blob scans in `listRunsAll` / `listRunsByRepo` with a one-time `PRAGMA user_version = 2` backfill migration into `summary_json` — reducing `GET /api/runs` p95 latency on a 122 MB / 100-run database from **103.5ms to 15.8ms**.
- **6.6x Faster Large-File Diff Rendering & 72x Fewer DOM Nodes (`DiffWorkspace.tsx`)**: Enforced bounded chunked line rendering (`Math.max(visibleLineCap, 500)`) in Focus Mode instead of `Number.MAX_SAFE_INTEGER` so 10,000-line diffs render cleanly in **464ms** with **4,789 DOM nodes** (down from 346,909), **26.8 MB JS heap** (down from 184.4 MB), and **60 FPS** scrolling.

### Performance Benchmarking & Real-World Evaluation Suite
- **CI Performance Regression Guard (`perf-budgets.test.ts`)**: Enforces diff parser throughput (250 files / 15k lines), 50-run SQLite query & batch-triage latency, and `newContent` payload stripping on every CI run.
- **Engine & SQLite Stress Benchmark (`pnpm bench:engine`)**: Measures sidecar cold-start p50, 500-file and 2,000-file full AST pipeline throughput + peak RSS, and 100-run SQLite HTTP p95 SLAs.
- **Desktop UI Perf & Heap Leak E2E (`pnpm bench:ui`)**: Seeds a 140-unit / 10,000-line Mega-PR and verifies Cockpit load, bounded DOM nodes, 50-frame scroll FPS, 20-unit switch latency, and retained JS heap/listener delta via Chrome DevTools Protocol with forced GC.
- **Real-World & Golden Evaluator (`pnpm eval:real`, `docs/PERFORMANCE_AND_EVAL.md`)**: Scores Recall/Precision/F1/False-Positives on the built-in 128-file Angular golden repo (`--repo demo`) or any real local Git repository with `ast-only`, `claude-cli`, `codex-cli`, or `dual`.

## [0.1.9] - 2026-12-16

Multi-Account GitHub CLI Auth Resolution, Default AI Model Selection, Streamlined Verification Studio UI, Actionable Review Progress, and Analyzer Precision upgrades.

### Multi-Account GitHub Auth & Remote Workspace Reliability
- **Automatic Multi-Account `gh` Resolution (`gh-auth.ts`, `workspace-manager.ts`, `github.ts`)**: Automatically detects and tries all logged-in `gh` CLI accounts for a GitHub host when accessing private organization repositories (remote link inspection, bare mirror clone/fetch, worktree checkout, local repo PR listing, diff fetching, and GitHub review publishing), caching the matched account per repo in memory without ever persisting or logging tokens.
- **Neutral `cwd`, Host-Scoped Credential Reset & SSH Fallback (`workspace-manager.ts`)**: Runs repo-less `git ls-remote` / `git clone` from `os.tmpdir()` to avoid inheriting unrelated `.git/config` or `includeIf` credential rules, clears host-specific `credential.https://<host>.helper` and `username` overrides when using `!gh auth git-credential`, and adds non-interactive SSH (`BatchMode=yes`) fallback for SSH-only private repos.

### Desktop Cockpit, AI Model Controls & Verification Studio UX
- **Actionable «Còn N nhóm cần xem» Progress (`ReviewSummaryBar.tsx`, `UnitSidebar.tsx`, `review-progress.ts`, `App.tsx`)**: Replaced total-unit `Đã xem X/Y` counter with an actionable filter button focusing on units with pending findings or unviewed High/Critical risk, plus bulk mark-as-viewed with Undo in the `⋯` menu.
- **Per-Provider Default AI Model Selection (`ai-model.ts`, `TitleBar.tsx`, `batch-reviewer.ts`, `pipeline.ts`)**: Added configurable default models for Claude Code and Codex in Settings (with CLI-default reset and full dual-provider support).
- **Redesigned Verification Studio Controls (`VerificationStudioModal.tsx`, `VerificationPowerPanel.tsx`)**: Separated primary PR Sandbox / Live App execution from collapsible `Tùy chọn lượt chạy` and `Công cụ` drawers, with automatic server chip matching and inline AI auto-heal triggers on failed runs.
- **Interactive UI Guide & Blast Radius / Structure Rule Precision (`UiGuideOverlay.tsx`, `blast-radius.ts`, `angular-ast-rules.ts`)**: Added interactive UI guide overlays and tightened blast-radius and structural AST rule accuracy with regression test coverage.

## [0.1.8] - 2026-12-10

GitHub PR Review Export v2, Large-Diff Code-Only Fallback, Codex Rule Extraction, Safe Local Branch Deletion, and Motion UI Polish release.

### GitHub PR Review Export v2
- **Actionable HTTP 422 Diagnostics (`github.ts`)**: Parses structured GitHub JSON error responses (`stdout` + `stderr`) from `gh api` so conflicts such as existing Pending Draft Reviews, self-PR `REQUEST_CHANGES`/`APPROVE`, stale `commit_id`, and out-of-diff lines display clear, actionable Vietnamese guidance instead of bare `HTTP 422`.
- **In-Modal Pending Draft Detection & Cleanup (`github.ts`, `server.ts`, `ExportActionModal.tsx`)**: Proactively detects existing `PENDING` reviews on the target PR (`GET /api/runs/:runId/github-pending-review`), links directly to the draft review and `Files changed` tab, and provides 2-step confirmed 1-click deletion (`DELETE /api/runs/:runId/github-pending-review/:reviewId`) + retry.
- **Full Inline Comment Preview, Inline Editing & Pre-flight Badges (`githubExport.ts`, `ExportActionModal.tsx`)**: Expandable 1:1 Markdown preview for every inline comment before publishing (with `Xem đầy đủ tất cả`), direct inline `editedMessage` editing (`⌘/Ctrl+Enter`), and pre-flight `Đã có trên GitHub` / `Gộp vào Summary` badges.
- **Approve PR & Summary-Only Reviews**: Added `Approve PR` (`APPROVE`) review mode with Merge Gate caution banner, unlocked summary-only reviews with 0 inline comments, and aligned `defaultSummary` category breakdowns and `RIGHT`-side `suggestionCount`.

### Large-Diff Reliability & Git Workspace Hardening
- **Automatic Large-Diff Code-Only Fallback (`github.ts`)**: Preserves `code`/`killed`/`message` in `safeExec` and automatically falls back to excluding `docs/**`, `*.md`, lockfiles, and build/minified bloat when `git diff` exceeds the 50 MB buffer (tagging `large-diff-code-only`), or surfaces clear `--shortstat` guidance if even code-only exceeds limits.
- **Safe Local Branch Deletion & Windows Longpaths (`github.ts`, `workspace-manager.ts`)**: Added local branch safety inspection and safe deletion (`inspectLocalBranchSafety` / `deleteLocalBranch`) plus `core.longpaths=true` resilience in isolated PR workspaces.

### Desktop Motion UI & Codex Rule Extraction
- **Desktop UI Polish (`MotionModal`, `ActionConfirmModal`, `TitleBar`, `DiffWorkspace`, `ArchitectureGraphView`, `WelcomeSetup`)**: Refined Framer Motion modal transitions, responsive minimum window dimensions (`720x560`), confirmation modals, and workspace layout polish.
- **Codex CLI Rule Extraction (`codex-cli.ts`, `rule-compiler.ts`, `repo-guidelines.ts`, `RuleStudioModal.tsx`)**: Hardened Codex rule compilation and guideline discovery across monorepos.

## [0.1.7] - 2026-12-09

Remote Repo / PR URL Inspection, Isolated PR Workspaces (`git worktree` + bare mirror cache), Local Dev/Test Runner, and Post-Review Cleanup release.

### Remote Repo / PR URL & Isolated PR Workspaces
- **Direct Remote Repo & PR Link Support (`workspace-manager.ts`, `WelcomeSetup.tsx`)**: Paste any GitHub/GitLab/SSH repo URL or direct Pull Request URL (`https://github.com/org/repo/pull/123`) into Launchpad to inspect open PRs and remote branches (including private GitHub repos via `gh` credential helper & API fallback), and review directly in an isolated PR folder without cloning manually or touching your working tree.
- **Blobless Bare Mirror Cache & Isolated PR Worktrees (`workspace-manager.ts`)**: Uses `--filter=blob:none` bare mirror caching (`~/.prism-review/workspaces/_mirrors/`) with isolated `git worktree` checkouts per PR (`~/.prism-review/workspaces/prs/`), process-group timeout cleanup, symlink-safe path boundaries, and on-demand isolation from the Cockpit (`Chạy PR cô lập`) with SQLite run persistence.
- **Local PR Runner & Live E2E Verification Handoff (`workspace-runner.ts`, `IsolatedWorkspaceModal.tsx`, `VerificationStudioModal.tsx`, `TitleBar.tsx`)**: Auto-detects install/dev/test/build/lint presets across monorepos (Node/pnpm/npm/yarn/bun, Maven, Gradle, Flutter, Cargo, Go, Python), supports custom commands per subfolder, streams live terminal output over SSE, detects active `localhost` dev server URLs onto a pulsing TitleBar pill (`● PR · :<port>`), and pre-fills Verification Studio to run real Chromium E2E checks directly against the isolated PR server.
- **Post-Review Cleanup Everywhere (`WelcomeSetup.tsx`, `IsolatedWorkspaceModal.tsx`, `ExportActionModal.tsx`)**: Supports 1-click folder cleanup after review from `IsolatedWorkspaceModal` (with optional linked review run deletion), from the `ExportActionModal` footer, and in bulk on Launchpad's `Thư mục PR` tab (`Xóa hết PR` + independent `Xóa cache` for Git mirrors), cleanly stopping all running child processes before deleting files.
- **Scan Progress Accuracy (`ScanProgressOverlay.tsx`)**: Fixed `isResumeFlow` detection so fresh PR scans accurately show step 1 as in-progress instead of prematurely marking initial stages done.

## [0.1.6] - 2026-12-09

Windows installer & auto-update reliability hotfix preventing `Can't write: ...\engine\bin\node.exe` file-lock errors during upgrades.

### Windows Installer & Engine Lifecycle Hardening
- **NSIS Pre-Install & Pre-Uninstall Hooks (`nsis/hooks.nsh`)**: Uses Windows Restart Manager (`RmShutdown`) scoped strictly to `$INSTDIR\engine\bin\node.exe` plus a path-scoped PowerShell fallback (`$INSTDIR\engine\`) and write-lock release probe before overwriting or uninstalling files — fixing upgrades even when coming from older versions (`v0.1.4` / `v0.1.5`) without Job Objects.
- **Windows Job Object (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`)**: Binds the spawned Node.js engine process tree to a Win32 Job Object in `apps/desktop/src-tauri/src/lib.rs` so the OS kernel atomically terminates `engine\bin\node.exe` and any descendant workers whenever `PrismReview.exe` exits or is terminated.
- **Pre-Update Engine Shutdown & Cancel Recovery (`prepare_for_update`, `updater.ts`)**: Synchronously shuts down the bundled engine after update download completes and before `update.install()` runs, with automatic recovery (`resume_engine_after_update_cancel`) if installation is cancelled or fails.
- **Instant Engine HTTP/SSE Shutdown (`server.ts`)**: Calls `server.closeAllConnections()` during graceful shutdown to immediately release keep-alive/SSE sockets instead of stalling up to 3s, and tightens `PRISM_PARENT_PID` watchdog polling from 1500ms to 750ms.

## [0.1.5] - 2026-12-09

In-App Auto-Update v2, Topbar Version & Update Pill, and Monorepo Auto-Rules & Path-Scoped Guidelines release.

### Auto-Update v2 & Topbar UX
- **In-App Auto-Update v2 (`AppUpdateModal`, `updater.ts`)**: Silent background update check 5s after startup and every 6 hours, persistent Topbar update pill (`Cập nhật vX.Y.Z` → `Đang tải 68%` → `Khởi động lại · vX.Y.Z`), borderless Release Notes modal with live download progress (`%` + `MB/MB`), minisign signature badge, background hide-while-downloading, and per-version Skip persistence.
- **Topbar Version Chip (`TitleBar.tsx`)**: Displays dynamic current version badge (`v0.1.5`) directly beside the PrismReview brand mark on Obsidian Dark & Apple Porcelain Light with 1-click update check trigger.

### Monorepo Auto-Rules & Path-Scoped Guidelines
- **Recursive Monorepo Rule Discovery (`repo-guidelines.ts`)**: Automatically scans nested `**/AGENTS.md`, `**/CLAUDE.md`, `**/REVIEW.md`, `.cursor/rules/*`, and `docs/*lessons*.md` / guidelines up to depth 4, auto-deriving folder-scoped `globs` (e.g. `program-code/frontend/**`, `program-code/backend/**`, `program-code/batch/**`, `program-code/mobile-app/**`) and friendly scope tags (`Chung`, `FE`, `BE`, `Batch`, `Mobile`, `Lessons`).
- **Lesson-Aware & Normative Table Extraction**: Parses `Phòng ngừa:` / `Prevention:` takeaways from project lessons logs and `Không được làm` / `Được làm` Markdown architecture tables while preserving prompt-injection defenses.
- **Path-Aware AI Review Guidelines (`batch-reviewer.ts`, `pipeline.ts`)**: Scopes injected guidelines and unit AI cache keys per batch file path so Frontend reviews only load root + shared + Frontend + Lessons guidelines without cross-module noise from Backend/Batch/Mobile.
- **Rule Studio Monorepo UI (`RuleStudioModal.tsx`)**: Added per-file selection checkboxes, custom repo-relative `.md` file adder, scope filter chips on both preview and active rules tabs, and scope/glob badges.

## [0.1.4] - 2026-12-08

Cross-platform Windows/Linux compiler performance and CI reliability release.

### Compiler Check Performance & Cross-Platform Reliability
- **Virtual FS Overlay Git-Tree Lookup (`compiler-check.ts`)**: Switched `createVirtualTsProgram` to SHA-keyed `git ls-tree -r --name-only` indexing (`-c core.quotepath=false`) and case-insensitive lookup on Windows/macOS (`ts.sys.useCaseSensitiveFileNames`), eliminating hundreds of redundant `git show` subprocess spawns during TypeScript module resolution probes (`BUG-C06` dropped from >51s timeout on Windows to <1s locally).
- **Cross-Platform CI Test Fixes**: Fixed `mcp-installer-benchmark.test.ts` cross-OS `platform: 'darwin'` node command expectation on Linux/Windows runners, removed hash-order eviction fragility in `prd-regression.test.ts`, and added an explicit 20s timeout margin on the Git/TypeScript `BUG-C06` compiler regression test.

## [0.1.3] - 2026-12-08

Mobile Companion (`@prism/companion`) bundle, sync, and 120fps scrolling performance release alongside bundled Desktop Companion PWA updates.

### Mobile Companion Performance & UX Upgrades
- **Code Splitting & Lazy QR Scanner (~89.5% smaller entry chunk)**: Configured Vite `manualChunks` (`vendor-react`, `vendor-motion`, `vendor-lucide`, `vendor-jsqr`), converted `PairingView`, `WalkthroughTab`, `FilesDiffTab`, `TriageTab`, `ArchitectureTab`, and `SettingsSheet` to prefetchable `React.lazy`, and dynamically imported `jsqr` only when opening the camera QR scanner — reducing main `index.js` from `735.99 kB` (`221.79 kB` gzip) down to `77.34 kB` (`21.56 kB` gzip) with zero chunks > 500 kB.
- **Auto-Versioned Service Worker**: Added `stampServiceWorkerVersion()` build stamping (`prism-companion-v<version>-<hash>`) so upgrades automatically purge stale precached chunks while never caching pairing PINs or auth tokens (`code`, `pair`, `token`, `companionToken`).
- **Instant iOS & Android Background-Resume Sync**: Added `visibilitychange`, `online`, and `pageshow` listeners to `subscribeMobileSync` to immediately re-open half-closed SSE sockets after device sleep/unlock and resync workspace state.
- **120fps MotionValue Pull-to-Refresh & Large-Diff Pagination**: Replaced per-pixel `touchmove` React state updates with GPU-driven `useMotionValue`/`useTransform`, added `.prism-diff-hunk` `content-visibility: auto`, and paginated large file diffs at 300 lines per step (`Xem thêm 300 dòng` / `Hiện tất cả`) while preserving full deep-link line anchoring.
- **Cross-Exam Clarity Parity**: Updated mobile `AiInsightsPanel` verdict cards to display **Khả năng là lỗi thật** (`100% → 3% · Rất có thể báo sai`) matching Desktop `CrossExamModal`.

## [0.1.2] - 2026-12-08

Reliability, analyzer precision, and **Real-Time Git & CLI Commit Watch** release for **PrismReview Desktop** (alongside Mobile Companion concurrency/resync hardening).

### Real-Time Git & CLI Commit Watch
- **Instant CLI Commit & Branch Detection**: Added watch coverage for `.git/refs/heads/*` (excluding `*.lock`) and `.git/packed-refs` in `@prism/engine` with atomic `git status --porcelain=v2 --branch -uall -z` + `GIT_OPTIONAL_LOCKS=0`, reducing idle background CPU by ~20× while preventing `.git/index.lock` contention during CLI `git commit`.
- **Live Launchpad Sync (Zero GitHub Spam)**: Launchpad automatically updates Working Tree status, checked-out branch, and local branch stats via SSE and window-focus refreshes (`localOnly=1` avoiding redundant `gh pr list` calls).
- **Cockpit Live Watch & One-Click Update Pill**: Extended Live Watch to local branch reviews (`base..head`), accurately distinguishing plain `git checkout` from real commits on `baseRef`, re-evaluating stale HEAD checks across historical runs of the same repo, and lighting up an actionable TitleBar update pill (`Commit mới / Đã commit · Cập nhật`) for AI-analyzed and GitHub PR runs without burning tokens or overwriting AI findings.

### Desktop Audit Remediation & Security Hardening
- **Shared Merge Readiness Gate & Cross-Module Seam Fixes**: Introduced single-source `evaluateMergeReadiness` in `@prism/shared`, enforced Tauri `port-conflict` WebView/Tray blocks, propagated HTTP `409 Conflict` on safe-undo collisions, and hardened local Engine auth/CORS/symlink boundaries.
- **Analyzer & AI Engine Precision**: Hardened `CrossExam` with comment-preserving line stripping before mitigation checks, improved `ng-rxjs-subscribe-leak` multi-line `.pipe(...)` / `ngOnDestroy` precision, refined `[innerHTML]` JSON-LD handling and custom regex safety, and added `authHeaders` support plus fixes across API Runner, Verification Studio, PR Healer, Autopilot, and Team Memory.
- **Cross-Exam AI UX Clarity**: Clarified `confidenceAfter` in `CrossExamModal` and `DiffWorkspace` as **Khả năng là lỗi thật** (`100% → 3% · Rất có thể báo sai`) with an explanatory tooltip so dismissed false positives are never misread as low judge confidence.

### Mobile Companion Hardening
- Added concurrency sequence guards, one-time QR payload consumption, revoked profile recovery, per-run walkthrough progress persistence, and SSE reconnect resync.

## [0.1.1] - 2026-12-07

Cross-platform stability release for **macOS, Windows & Linux**, shipping Verification Engine v2, Mobile Companion v2 with Apple-grade PrismMotion, and zero-border frameless windows.

### Cross-Platform Windows & Linux Fixes
- **Fixed Windows Bundled Engine Hang (`\\?\` Verbatim Paths)**: Normalized Windows `resource_dir()` verbatim paths (`\\?\C:\...`) in Tauri host & `isDirectServerExecution()`, added `PRISM_ENGINE_AUTOSTART=1`, enriched `engine.log` with spawn details & `Engine Child State`, and added Windows (`netstat`) + Linux (`ss`) stale orphan listener eviction.
- **True Zero-Border Frameless Window (macOS, Windows 10/11 & Linux)**: Enforced `decorations: false` + `shadow: false` across Windows & Linux (eliminating the native Windows titlebar and 1px DWM top-line artifact), DWM Dark Mode + rounded corners (`DWMWCP_ROUND` + `DWMWA_COLOR_NONE`), OS-matched corner radius (`8px` Win / `12px` Linux / `14px` macOS), Wayland/WebKitGTK drag support, and Restore icon on maximized Windows/Linux frames.
- **Windows CLI & Console Hardening**: Fixed Windows `.cmd`/`.bat` detection for `claude` & `codex` CLIs, added `windowsHide: true` across all `git`/`gh` subprocesses (zero console flashes), and expanded auto-discovery PATHs for Scoop, WinGet, `NVM_SYMLINK` (Windows) and `/snap/bin`, `~/.npm-global/bin` (Linux).
- **Private-Repo Update Check Fallback**: Added authenticated `GET /api/app/latest-release` (`gh api`) fallback when unauthenticated `latest.json` returns 404 on private GitHub repos, replacing raw English errors with accurate version checks and one-click **Mở Releases**.

### Major Feature & UI Upgrades
- **Verification Engine v2**: Encrypted AES-256-GCM Auth Profiles, Dev-Server Auto-Discover, PRD/Intent Multi-Route Planner, Backend API Verification Runner, Closed-Loop Worktree Auto-Heal, Playwright `.spec.ts` Exporter, 1-Click MCP Server Installer (Cursor, Claude Code, Codex CLI, Windsurf, VS Code), and Local Verification Benchmark (`50% → 100%`).
- **Mobile Companion v2 + Apple PrismMotion**: 5-tab mobile suite (`Inbox`, `60s PR`, `Diff + Inline Comments`, `Swipe Triage`, `SVG Architecture Graph`), `SettingsSheet` with LAN RTT & AI Budget, realtime 2-way SSE sync with Desktop, and Triage-Only `403` security enforcement.
- **Desktop UX Polish**: Eliminated double vertical scrollbar on Launchpad (`WelcomeSetup`) via true viewport flex containment, fixed `Escape` / `role="dialog"` handling in `CompanionPairingModal`, hid desktop scrollbar on Mobile `TriageTab` filter chips, and fixed React 19 `setState-in-render` warning in Verification Studio.

## [0.1.0] - 2026-12-06

First public macOS desktop release of **PrismReview — Native macOS Zero-Miss AI Code Review Workbench**.

### Core Review & AI Capabilities
- **Angular Triplet Grouping & Noise Compression**: Combines `.component.ts + .html + .scss + .spec.ts` into unified logical units, collapses generated/lockfile/format-only noise, and computes real TypeScript Compiler (`tsc`) Blast Radius across callers outside the PR.
- **Repo DNA, Duplicate Asset Detector & 5-Axis Consistency Drift**: Scans `shared/` and `core/` catalogs to catch duplicated constants/helpers/enums (even when renamed) and measures PR drift across `inject()`, Signals, `@if/@for`, `OnPush`, and `BaseApiService`.
- **2-Layer Rule Engine (`[AST 100%]` + Claude Code / Codex CLI)**: Deterministic AST rules (`@ast-grep/napi` + `@angular/compiler`) paired with scoped AI review batches, diff-line verifier, SQLite checkpointing, and Rule Studio natural-language compilation.
- **Archify Studio & Embedded 60s PR Walkthrough**: 6-lane interactive architecture diagram with `Thoáng dây` calm edges, Circular Dependency / Cross-Feature / `TS2554` highlighting, PNG/HTML/Mermaid export, and embedded **Trình chiếu 60s** tab right inside **Sơ đồ**.
- **Verification Studio & Next-Gen AI Suite**: Playwright E2E test planner with parameterized route matching, Autify-style selector self-healing, headless Chromium Visual Regression Diff, AI Cross-Exam, Autonomous PR Healer (isolated git worktree), Team Review Memory, Menu Bar Autopilot, and 7-tool MCP Server.

### Desktop UX Polish
- Streamlined single-row Code Diff headers with persisted collapsible **Ưu tiên (N) ▾** banner.
- Slim 42px sub-tab bars in **Sơ đồ** and **Kiểm thử AI** without duplicate PR headers.
- Launchpad quick hover `Review →`, inline **Động cơ** switcher, compact diff stats, and **Repo gần đây** cards.
- Instant 1-frame flash-free Obsidian Dark ↔ Apple Daylight Light theme switching with WCAG-compliant Light Mode contrast.

### Release Engineering, Security & Packaging
- **100% Self-Contained macOS Bundle**: Bundles official Node.js `v22.14.0` LTS runtime, `@prism/engine` production dependencies (symlink-free with native `@ast-grep/napi`), and `@prism/fixtures` inside `PrismReview.app/Contents/Resources/engine` — zero system Node.js or pnpm required.
- **Code Signing, Hardened Runtime & Notarization Pipeline**: Added `entitlements.plist`, `entitlements.node.plist`, `scripts/stage-engine-bundle.mjs`, `scripts/sign-bundled-binaries.sh`, and universal macOS release workflow (`aarch64-apple-darwin` + `x86_64-apple-darwin`) producing signed `.app` and `.dmg`.
- **Tauri & Local Engine Hardening**: Strict production CSP with external `theme-init.js` (zero inline scripts), offline self-hosted `Inter Variable` and `JetBrains Mono Variable` fonts (zero external Google Fonts CDN calls), strict loopback/Tauri CORS, and per-session cryptographic `PRISM_ENGINE_TOKEN` (`X-Prism-Token`) authentication between Tauri and the local Engine.
- **Diagnostics & Auto-Update**: Rotating Engine logs at `~/Library/Logs/PrismReview/engine.log`, one-click **Sao chép báo cáo lỗi (Diagnostics)** with automatic secret/token redaction, and `tauri-plugin-updater` + `tauri-plugin-process` **Kiểm tra cập nhật** flow via GitHub Releases.
- **Automated Verification & CI/CD**: Added engine security auth tests, Playwright Desktop UI E2E smoke suite (`pnpm test:e2e`), clean-room standalone bundle verifier (`pnpm verify:bundle`), and GitHub Actions CI/Release workflows.
