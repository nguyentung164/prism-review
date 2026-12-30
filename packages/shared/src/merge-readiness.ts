import type {
  MergeReadinessCheck,
  MergeReadinessGate,
  ReviewRun,
} from './types.js';

export type MergeCheckVisualStatus = 'pass' | 'fail' | 'warn' | 'neutral';

export interface RichMergeReadinessCheck extends MergeReadinessCheck {
  status?: MergeCheckVisualStatus;
}

export interface RichMergeReadinessGate extends MergeReadinessGate {
  checks: RichMergeReadinessCheck[];
  warningCount: number;
  recommendation: 'ready' | 'review-carefully' | 'block';
}

/**
 * Single Source of Truth Merge Readiness Gate shared across Desktop UI
 * (MergeReadinessStrip, PrBriefingModal) and Engine (PrWalkthroughModal).
 *
 * Policy (Q-03):
 *  - BLOCK:
 *      1. Unresolved CRITICAL non-shadow findings (pending or accepted)
 *      2. Real tsc/ngc compiler errors (in-PR OR broken external callers) OR compiler crash/config error
 *      3. Unresolved CRITICAL FE<->BE API contract drift
 *  - WARN (non-blocking, visible for Tech Lead judgment):
 *      4. Open GitHub PR threads (or "Chưa đồng bộ" when sync failed — never false-green "0 thread mở")
 *      5. High/Critical Repo DNA duplicate assets
 */
export function evaluateMergeReadiness(run: ReviewRun): RichMergeReadinessGate {
  const activeFindings = (run.findings ?? []).filter((f) => !f.shadow);

  // 1. Critical unresolved findings (BOTH pending and accepted block merge until fixed)
  let criticalPending = 0;
  let criticalAccepted = 0;
  let highUnresolved = 0;
  for (const f of activeFindings) {
    if (f.decision === 'dismissed' || f.decision === 'false-positive') continue;
    if (f.severity === 'critical') {
      if (f.decision === 'accepted') criticalAccepted++;
      else criticalPending++;
    } else if (f.severity === 'high') {
      highUnresolved++;
    }
  }
  const criticalUnresolved = criticalPending + criticalAccepted;
  const criticalDetail =
    criticalUnresolved === 0
      ? '0 lỗi Critical'
      : criticalPending > 0 && criticalAccepted > 0
        ? `${criticalUnresolved} lỗi Critical chưa xử lý (${criticalPending} chờ, ${criticalAccepted} đã chấp nhận)`
        : criticalAccepted > 0
          ? `${criticalAccepted} lỗi Critical đã chấp nhận cần sửa`
          : `${criticalPending} lỗi Critical đang chờ`;

  // 2. Compiler ground-truth (in-PR + external callers + crash/config failure)
  const compilerCheck = run.compilerCheck;
  const compilerRan = Boolean(compilerCheck?.ran);
  const compilerErrorText = compilerCheck?.error?.trim() || '';
  const brokenExternalFileSet = new Set<string>();
  for (const u of run.units ?? []) {
    for (const c of u.blastRadius ?? []) {
      if (!c.inPr && c.compilerBroken) {
        brokenExternalFileSet.add(c.filePath);
      }
    }
  }
  const brokenCallers = compilerRan
    ? Math.max(compilerCheck?.brokenExternalCallers ?? 0, brokenExternalFileSet.size)
    : brokenExternalFileSet.size;
  const compilerToolLabel =
    compilerCheck?.tool && compilerCheck.tool !== 'none' ? compilerCheck.tool : 'tsc';
  const total = compilerCheck?.totalErrors ?? 0;
  const tests = compilerCheck?.testErrors ?? 0;
  const testErrors = compilerRan && Number.isInteger(tests) && tests > 0 && tests <= total ? tests : 0;
  const compilerTotalErrors = total - testErrors;
  const strictTests = compilerCheck?.blockTestErrors === true;

  let compilerPassed: boolean;
  let compilerBlocking: boolean;
  let compilerStatus: MergeCheckVisualStatus;
  let compilerDetail: string;
  let compilerCount = brokenCallers;

  if (compilerErrorText) {
    // Compiler crashed or config error (e.g., TS18003/TS5023/OOM) -> NEVER false green!
    compilerPassed = false;
    compilerBlocking = true;
    compilerStatus = 'fail';
    compilerCount = Math.max(1, brokenCallers, compilerTotalErrors);
    compilerDetail = `Lỗi chạy ${compilerToolLabel}: ${compilerErrorText.slice(0, 80)}`;
  } else if (compilerRan) {
    if (brokenCallers > 0) {
      compilerPassed = false;
      compilerBlocking = true;
      compilerStatus = 'fail';
      compilerCount = brokenCallers;
      compilerDetail =
        compilerTotalErrors > 0
          ? `${compilerToolLabel}: ${brokenCallers} file ngoài PR có lỗi (${compilerTotalErrors} lỗi TS)`
          : `${compilerToolLabel}: ${brokenCallers} file ngoài PR có lỗi`;
    } else if (compilerTotalErrors > 0) {
      compilerPassed = false;
      compilerBlocking = true;
      compilerStatus = 'fail';
      compilerCount = compilerTotalErrors;
      compilerDetail = `${compilerToolLabel}: ${compilerTotalErrors} lỗi biên dịch`;
    } else {
      compilerPassed = true;
      compilerBlocking = true;
      compilerStatus = 'pass';
      compilerCount = 0;
      compilerDetail = compilerCheck?.missingTslib ? 'Kiểm tra chưa đầy đủ' : `${compilerToolLabel}: 0 lỗi ngoài test`;
      if (compilerCheck?.missingTslib) compilerStatus = 'neutral';
    }
  } else if (brokenCallers > 0) {
    compilerPassed = false;
    compilerBlocking = true;
    compilerStatus = 'fail';
    compilerCount = brokenCallers;
    compilerDetail = `${brokenCallers} file ngoài PR có lỗi`;
  } else {
    compilerPassed = true;
    compilerBlocking = false;
    compilerStatus = 'neutral';
    compilerDetail = `Chưa chạy ${compilerToolLabel}`;
  }

  if (compilerRan && !compilerErrorText && total > 0 && compilerCheck?.testErrors == null) {
    compilerDetail = `${compilerToolLabel}: ${total} lỗi · Review lại để phân loại test`;
  }

  // 3. Critical FE<->BE contract drift (blocking if present in fullstackReport & not dismissed)
  const normKey = (filePath: string, line: number): string =>
    `${filePath.replace(/\\/g, '/')}:${line}`;
  const dismissedBridgeFiles = new Set<string>();
  let criticalContractDriftFindings = 0;
  for (const f of activeFindings) {
    if (f.ruleId !== 'fullstack-api-contract-drift') continue;
    if (f.decision === 'dismissed' || f.decision === 'false-positive') {
      dismissedBridgeFiles.add(normKey(f.filePath, f.line));
      continue;
    }
    if (f.severity === 'critical') {
      criticalContractDriftFindings++;
    }
  }
  const reportCriticalBridges = (run.fullstackReport?.bridges ?? []).filter((b) => {
    const hasCritDrift = b.status !== 'matched' && b.severity === 'critical';
    if (!hasCritDrift) return false;
    const key = normKey(b.frontendCall.filePath, b.frontendCall.line);
    return !dismissedBridgeFiles.has(key);
  }).length;
  const criticalContractDrifts = Math.max(criticalContractDriftFindings, reportCriticalBridges);

  // 4. Unresolved GitHub PR threads (WARN, never false-green when sync failed)
  const isGitHubPr = run.pr?.source === 'github-pr' && run.pr?.number !== undefined;
  const ghSynced =
    run.githubCommentsSynced === true ||
    (run.githubCommentsSynced === undefined && Array.isArray(run.githubComments) && !run.githubCommentsError);
  const ghComments = ghSynced && Array.isArray(run.githubComments) ? run.githubComments : [];
  const unresolvedGhThreads = ghComments.filter((c) => !c.isResolved).length;

  let ghPassed: boolean;
  let ghStatus: MergeCheckVisualStatus;
  let ghDetail: string;

  if (!isGitHubPr) {
    ghPassed = true;
    ghStatus = 'neutral';
    ghDetail = 'Không áp dụng (nhánh local)';
  } else if (!ghSynced) {
    ghPassed = false;
    ghStatus = 'warn';
    ghDetail = 'Chưa đồng bộ';
  } else if (unresolvedGhThreads > 0) {
    ghPassed = false;
    ghStatus = 'warn';
    ghDetail = `${unresolvedGhThreads} thread đang mở`;
  } else {
    ghPassed = true;
    ghStatus = 'pass';
    ghDetail = ghComments.length === 0 ? '0 thread mở' : `Đã giải quyết (${ghComments.length})`;
  }

  // 5. Duplicate shared assets (High/Critical pending or accepted — WARN)
  let dupPending = 0;
  let dupAccepted = 0;
  for (const f of activeFindings) {
    if (f.category !== 'duplicate') continue;
    if (f.severity !== 'critical' && f.severity !== 'high') continue;
    if (f.decision === 'dismissed' || f.decision === 'false-positive') continue;
    if (f.decision === 'accepted') dupAccepted++;
    else dupPending++;
  }
  const dupUnresolved = dupPending + dupAccepted;
  const dupDetail =
    dupUnresolved === 0
      ? '0 trùng lặp High/Crit'
      : dupPending > 0 && dupAccepted > 0
        ? `${dupUnresolved} trùng lặp High/Crit (${dupPending} chờ, ${dupAccepted} đã chấp nhận)`
        : dupAccepted > 0
          ? `${dupAccepted} trùng lặp đã chấp nhận cần sửa`
          : `${dupPending} trùng lặp High/Crit`;

  const checks: RichMergeReadinessCheck[] = [
    {
      id: 'critical-pending',
      label: 'Lỗi Critical chưa xử lý',
      passed: criticalUnresolved === 0,
      blocking: true,
      count: criticalUnresolved,
      detail: criticalDetail,
      status: criticalUnresolved === 0 ? 'pass' : 'fail',
    },
    {
      id: 'compiler-broken',
      label: 'Kiểm tra biên dịch',
      passed: compilerPassed,
      blocking: compilerBlocking,
      count: compilerCount,
      detail: compilerDetail,
      status: compilerStatus,
    },
    ...(compilerCheck?.missingTslib ? [{
      id: 'compiler-environment',
      label: 'Môi trường kiểm tra',
      passed: false,
      blocking: false,
      count: 1,
      detail: 'Thiếu tslib trong workspace · Chưa xác minh build',
      status: 'warn' as const,
    }] : []),
    ...(testErrors > 0 ? [{
      id: 'compiler-tests',
      label: 'Biên dịch test',
      passed: false,
      blocking: strictTests,
      count: testErrors,
      detail: `${compilerToolLabel}: ${testErrors} lỗi trong file test`,
      status: strictTests ? 'fail' as const : 'warn' as const,
    }] : []),
    ...(criticalContractDrifts > 0
      ? [
          {
            id: 'contract-drift-critical',
            label: 'Lệch Contract FE↔BE Critical',
            passed: false,
            blocking: true,
            count: criticalContractDrifts,
            detail: `${criticalContractDrifts} API contract drift mức Critical`,
            status: 'fail' as MergeCheckVisualStatus,
          },
        ]
      : []),
    {
      id: 'github-threads',
      label: 'Thread GitHub mở',
      passed: ghPassed,
      blocking: false,
      count: unresolvedGhThreads,
      detail: ghDetail,
      status: ghStatus,
    },
    {
      id: 'duplicate-assets',
      label: 'Trùng lặp code',
      passed: dupUnresolved === 0,
      blocking: false,
      count: dupUnresolved,
      detail: dupDetail,
      status: dupUnresolved === 0 ? 'pass' : 'warn',
    },
  ];

  // Surface High-severity unresolved findings as an explicit non-blocking check so the banner
  // never shows yellow "review-carefully" while all check cards below look green.
  if (highUnresolved > 0) {
    checks.push({
      id: 'high-pending',
      label: 'Lỗi High chưa xử lý',
      passed: false,
      blocking: false,
      count: highUnresolved,
      detail: `${highUnresolved} lỗi High cần xem kỹ`,
      status: 'warn',
    });
  }

  if (run.astWarnings?.length) {
    checks.push({
      id: 'ast-incomplete', label: 'Phân tích tĩnh chưa đầy đủ', passed: false, blocking: false,
      count: run.astWarnings.length, detail: run.astWarnings[0], status: 'warn'
    });
  }

  const blockingFailed = checks.filter((c) => c.blocking && !c.passed).length;
  const warningCount = checks.filter((c) => c.status === 'warn').length;
  const recommendation: 'ready' | 'review-carefully' | 'block' =
    blockingFailed > 0
      ? 'block'
      : warningCount > 0 || highUnresolved > 0
        ? 'review-carefully'
        : 'ready';

  return {
    ready: blockingFailed === 0,
    blockingFailed,
    warningCount,
    recommendation,
    checks,
  };
}
