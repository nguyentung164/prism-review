---
description: Launch PrismReview on the current repository's working tree or PR, or run a headless CLI review with fix prompt.
argument-hint: "[--working-tree|--staged|--unstaged|--pr <N>|--headless|--fix-prompt]"
---

# PrismReview Code Review

Review the current repository using **PrismReview** (`prism`).

User arguments (if any): `$ARGUMENTS`

## Instructions

1. **Choose the mode based on `$ARGUMENTS` and user intent:**
   - **Default (Desktop UI Workbench):** Launch the native PrismReview desktop app focused on the current working tree (or requested PR / diff flags):
     ```bash
     prism . --working-tree
     ```
     - If the user passed `--staged` or `--unstaged`, pass that flag instead (`prism . --staged` / `prism . --unstaged`).
     - If the user passed `--pr <number>`, `--base <ref>`, or `--head <ref>`, run `prism . <flags>` without forcing `--working-tree`.
   - **Headless / Terminal Feedback Mode:** If `$ARGUMENTS` contains `--headless`, `--cli`, or `--fix-prompt` (or the user asks for terminal/inline feedback right here in Claude Code, or the desktop app is unavailable), run:
     ```bash
     prism review . --working-tree --fix-prompt
     ```
     (Adjust flags if `--staged`, `--unstaged`, `--pr <N>`, `--base <ref>`, `--head <ref>`, or `--provider <mode>` were requested.)

2. **Handle missing `prism` CLI:**
   - If `prism` is not found in `PATH`, check `~/.local/bin/prism` or inform the user to run `prism install-cli` (or `pnpm --filter @prism/engine cli -- install-cli`) and retry once.

3. **Report results concisely:**
   - In Desktop mode: confirm PrismReview opened on the target repo/mode and summarize what is being reviewed.
   - In Headless mode: summarize the Health Score and top `critical` / `high` findings (file, line, issue), and ask if the user wants you to apply the fixes immediately using the generated fix prompt.
