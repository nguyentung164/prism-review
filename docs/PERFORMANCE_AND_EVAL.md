# Performance Benchmarking & Real-World Evaluation Guide

PrismReview ships with a 3-layer performance, stress, and real-world accuracy verification suite:

| Suite | Command | What it measures | Output report |
| --- | --- | --- | --- |
| **CI Perf Regression Guard** | `pnpm test` (`perf-budgets.test.ts`) | 250-file / 15k-line diff parse speed, 50-run SQLite `listRuns`/`getRun`/batch triage, `newContent` stripping | Vitest pass/fail on every CI OS |
| **Engine & SQLite Stress Benchmark** | `pnpm bench:engine` | Engine cold-start p50, 500-file & 2,000-file PR pipeline throughput + peak RSS, 100-run SQLite HTTP p95 SLAs | `.prism-cache/perf-reports/engine-bench-latest.json` |
| **Desktop UI Perf & Heap Leak E2E** | `pnpm bench:ui` | 140-unit / 240-finding / 10,000-line diff Cockpit load, scroll FPS & p95 frame time, 20-unit switch p95, retained JS heap & listener growth after forced GC | `.prism-cache/perf-reports/ui-perf-latest.json` |
| **Real-World & Golden Evaluator** | `pnpm eval:real` | Precision / Recall / F1 / False Positives on `demo` or any real local repo (`--base`/`--head`, `--pr`, `--working-tree`) with `ast-only`, `claude-cli`, `codex-cli`, or `dual` | `.prism-cache/perf-reports/eval-<repo>-latest.{json,md}` |

## Quick Examples

```bash
# 1. Build workspace first
pnpm build

# 2. Run full Engine + Desktop UI performance suites
pnpm bench

# Quick engine check (500 files, 50 DB runs)
pnpm bench:engine -- --quick

# 3. Run Golden Accuracy Evaluation on built-in 128-file Angular PR
pnpm eval:real -- --repo demo

# 4. Evaluate on a real local repository (AST-only or with real AI CLI)
pnpm eval:real -- --repo /path/to/your-repo --base dev --head HEAD --provider ast-only
pnpm eval:real -- --repo /path/to/your-repo --pr 123 --provider claude-cli --claude-model sonnet
```

## Custom Golden Ground-Truth Format (`--golden spec.json`)

```json
{
  "name": "Enterprise Repo Golden Set",
  "minRecall": 0.9,
  "maxFalsePositivesOnClean": 0,
  "mustCatch": [
    { "id": "auth-xss", "ruleId": "ng-xss-innerhtml", "fileIncludes": "auth/" }
  ],
  "mustBeClean": [
    { "id": "clean-shared-pipe", "fileIncludes": "shared/pipes/", "ruleId": "ng-rxjs-subscribe-leak" }
  ]
}
```
