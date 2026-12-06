# Changelog

All notable changes to **PrismReview** are documented in this file.
This project adheres to [Semantic Versioning](https://semver.org/).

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
