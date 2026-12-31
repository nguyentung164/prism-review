import type { CompilerDiagnostic, MergeReadinessCheck, ReviewRun } from '@prism/shared';

export type MergeIssueDiagnostic = Pick<CompilerDiagnostic, 'filePath' | 'line' | 'column' | 'message'> & {
  code?: string;
};

function compilerDetails(run: ReviewRun, testOnly: boolean): MergeIssueDiagnostic[] {
  if (run.compilerCheck?.diagnostics) {
    return run.compilerCheck.diagnostics.filter(({ scope }) => (scope === 'test') === testOnly);
  }

  // Old runs only saved representative diagnostics on affected callers.
  const saved = new Map<string, MergeIssueDiagnostic>();
  for (const unit of run.units) {
    for (const caller of unit.blastRadius ?? []) {
      if (!(testOnly ? caller.compilerTestError : caller.compilerBroken) || !caller.compilerMessage) continue;
      const { filePath, line, compilerCode: code, compilerMessage: message } = caller;
      const key = JSON.stringify([filePath, line, code, message]);
      saved.set(key, { filePath, line, code, message });
    }
  }
  return [...saved.values()];
}

export function getMergeIssueDiagnostics(run: ReviewRun, checkId: string): MergeIssueDiagnostic[] {
  if (checkId === 'compiler-broken' || checkId === 'compiler-tests') {
    return compilerDetails(run, checkId === 'compiler-tests');
  }

  if (!['critical-pending', 'high-pending', 'contract-drift-critical', 'duplicate-assets'].includes(checkId)) return [];
  const findingIsActive = (finding: ReviewRun['findings'][number]) =>
    !finding.shadow && finding.decision !== 'dismissed' && finding.decision !== 'false-positive';
  const findings = run.findings
    .filter((finding) =>
      findingIsActive(finding) &&
      (checkId === 'duplicate-assets'
        ? finding.category === 'duplicate' && (finding.severity === 'high' || finding.severity === 'critical')
        : finding.severity === (checkId === 'high-pending' ? 'high' : 'critical')) &&
      (checkId !== 'contract-drift-critical' || finding.ruleId === 'fullstack-api-contract-drift')
    )
    .map(({ filePath, line, title, message, duplicateMatch }) => ({
      filePath,
      line,
      message: [
        title, message !== title ? message : '',
        duplicateMatch ? `Trùng với ${duplicateMatch.existingAsset.filePath}:${duplicateMatch.existingAsset.line}` : ''
      ].filter(Boolean).join('\n')
    }));

  if (checkId !== 'contract-drift-critical') return findings;

  const locationKey = (filePath: string, line: number) => JSON.stringify([filePath.replace(/\\/g, '/'), line]);
  const known = new Set(run.findings.filter((finding) =>
    !finding.shadow && finding.ruleId === 'fullstack-api-contract-drift' &&
    (!findingIsActive(finding) || finding.severity === 'critical')
  ).map(({ filePath, line }) => locationKey(filePath, line)));
  for (const bridge of run.fullstackReport?.bridges ?? []) {
    const { filePath, line } = bridge.frontendCall;
    if (bridge.status === 'matched' || bridge.severity !== 'critical' || known.has(locationKey(filePath, line))) continue;
    findings.push({
      filePath,
      line,
      message: [`${bridge.method} ${bridge.path}`, ...bridge.driftDetails].join('\n')
    });
  }
  return findings;
}

export function getSavedCompilerErrorCount(run: ReviewRun, checkId: string): number | undefined {
  const compiler = run.compilerCheck;
  if (!compiler || compiler.diagnostics) return undefined;
  if (checkId === 'compiler-tests') return compiler.testErrors ?? 0;
  if (checkId === 'compiler-broken') return compiler.totalErrors - (compiler.testErrors ?? 0);
  return undefined;
}

export const GITHUB_ISSUE_COMMENT_LIMIT = 50_000;

function plainTextBlock(value: string): string {
  const longestRun = Math.max(2, ...(value.match(/`+/g) ?? []).map((match) => match.length));
  const fence = '`'.repeat(longestRun + 1);
  return `${fence}text\n${value}\n${fence}`;
}

function truncateDiagnostic(text: string): string {
  const limit = 2_000;
  return text.length > limit ? `${text.slice(0, limit)}… [đã rút gọn]` : text;
}

export function buildGitHubIssueComment(run: ReviewRun, checks: MergeReadinessCheck[]): string {
  const issues = checks.filter((check) => !check.passed)
    .sort((a, b) => Number(b.blocking) - Number(a.blocking));
  if (!issues.length) return '';

  const parts = ['## PrismReview · Lỗi cần xem'];
  if (run.headCommitSha && /^[a-f0-9]{40}$/i.test(run.headCommitSha)) {
    parts.push(`Commit đã phân tích \`${run.headCommitSha.slice(0, 12)}\`.`);
  }
  const seen = new Set<string>();
  let remainingDetails = 26_000;
  for (const issue of issues) {
    parts.push(`### ${issue.label}`, plainTextBlock(truncateDiagnostic(issue.detail)));
    if (issue.id === 'compiler-broken' && run.compilerCheck?.error) {
      parts.push(plainTextBlock(truncateDiagnostic(run.compilerCheck.error)));
    }
    if (issue.id === 'ast-incomplete') {
      const warnings = (run.astWarnings ?? []).slice(1, 6);
      if (warnings.length) parts.push(plainTextBlock(truncateDiagnostic(warnings.join('\n'))));
    }
    const diagnostics = getMergeIssueDiagnostics(run, issue.id);
    const lines: string[] = [];
    let omitted = 0;
    for (const { filePath, line, column, code, message } of diagnostics) {
      const location = line > 0 ? `${filePath}:${line}${column ? `:${column}` : ''}` : filePath;
      const detail = truncateDiagnostic(`${code ? `${code}  ` : ''}${location}\n${message}`);
      if (seen.has(detail)) continue;
      if (detail.length + 2 > remainingDetails) {
        omitted++;
        continue;
      }
      remainingDetails -= detail.length + 2;
      seen.add(detail);
      lines.push(detail);
    }
    if (lines.length) parts.push(plainTextBlock(lines.join('\n\n')));
    if (omitted) parts.push(`Rút gọn ${omitted} lỗi để comment dễ đọc. Chi tiết có trong PrismReview.`);

    const storedCount = getSavedCompilerErrorCount(run, issue.id);
    if (storedCount !== undefined && diagnostics.length < storedCount) {
      parts.push(`Lượt review chỉ lưu chi tiết ${diagnostics.length}/${storedCount} lỗi biên dịch.`);
    }
  }

  return parts.join('\n\n');
}
