import type {
  Finding,
  FindingSeverity,
  FixPromptOptions,
  FixPromptResult,
  ReviewRun
} from '@prism/shared';

const SEVERITY_ORDER: Record<FindingSeverity, number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
  info: 4
};

function severityBadge(sev: FindingSeverity): string {
  switch (sev) {
    case 'critical':
      return '[CRITICAL]';
    case 'high':
      return '[HIGH]';
    case 'medium':
      return '[MEDIUM]';
    case 'low':
      return '[LOW]';
    default:
      return '[INFO]';
  }
}

function sortFindings(list: Finding[]): Finding[] {
  return [...list].sort((a, b) => {
    const sevDiff = SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity];
    if (sevDiff !== 0) return sevDiff;
    const fileDiff = a.filePath.localeCompare(b.filePath);
    if (fileDiff !== 0) return fileDiff;
    return a.line - b.line;
  });
}

function formatLocation(f: Finding): string {
  return f.endLine && f.endLine > f.line ? `${f.filePath}:${f.line}-${f.endLine}` : `${f.filePath}:${f.line}`;
}

function inferFenceLang(filePath: string): string {
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.ts') || lower.endsWith('.tsx')) return 'ts';
  if (lower.endsWith('.js') || lower.endsWith('.jsx')) return 'js';
  if (lower.endsWith('.html') || lower.endsWith('.htm')) return 'html';
  if (lower.endsWith('.scss')) return 'scss';
  if (lower.endsWith('.css')) return 'css';
  if (lower.endsWith('.json')) return 'json';
  return '';
}

function buildSafeCodeFence(code: string, lang = '', indent = '     '): string[] {
  const normalized = code.replace(/\r\n/g, '\n');
  let maxBackticks = 0;
  for (const m of normalized.matchAll(/`+/g)) {
    if (m[0].length > maxBackticks) maxBackticks = m[0].length;
  }
  const fence = '`'.repeat(Math.max(3, maxBackticks + 1));
  const out: string[] = [`${indent}${fence}${lang}`];
  for (const line of normalized.split('\n')) {
    out.push(`${indent}${line}`);
  }
  out.push(`${indent}${fence}`);
  return out;
}

function appendCodeSnippetLines(lines: string[], snippet: string, filePath: string): void {
  const trimmed = snippet.trim();
  if (!trimmed) return;
  if (!trimmed.includes('\n') && !trimmed.includes('`')) {
    lines.push(`   - **Code:** \`${trimmed}\``);
  } else {
    lines.push('   - **Code:**');
    lines.push(...buildSafeCodeFence(trimmed, inferFenceLang(filePath)));
  }
}

function appendGithubSuggestionLines(lines: string[], f: Finding, isVi: boolean): void {
  if (!f.githubSuggestion) return;
  const rep = f.githubSuggestion.replacement;
  const label = isVi ? 'Đề xuất thay thế chính xác' : 'Exact replacement suggestion';
  if (rep === '') {
    lines.push(`   - **${label}:** ${isVi ? '(Xóa dòng này)' : '(Delete this line)'}`);
    return;
  }
  lines.push(`   - **${label}:**`);
  lines.push(...buildSafeCodeFence(rep, inferFenceLang(f.filePath)));
}

function selectTargetFindings(run: ReviewRun, opts: FixPromptOptions): Finding[] {
  if (opts.findingIds && opts.findingIds.length > 0) {
    const wanted = new Set(opts.findingIds);
    return sortFindings(run.findings.filter((f) => wanted.has(f.id)));
  }

  const nonShadow = run.findings.filter((f) => f.shadow !== true);
  const accepted = nonShadow.filter((f) => f.decision === 'accepted');
  if (accepted.length > 0) {
    return sortFindings(accepted);
  }

  return sortFindings(
    nonShadow.filter((f) => f.decision !== 'dismissed' && f.decision !== 'false-positive')
  );
}

export function generateFixPrompt(run: ReviewRun, opts: FixPromptOptions): FixPromptResult {
  const isVi = opts.language !== 'en';
  const findings = selectTargetFindings(run, opts);
  const uniqueFiles = new Set(findings.map((f) => f.filePath));

  const duplicateFindings = findings.filter((f) => f.category === 'duplicate');
  const structureAndConsistency = findings.filter(
    (f) => f.category === 'structure' || f.category === 'consistency'
  );
  const logicAstSecurity = findings.filter(
    (f) => f.category === 'security' || f.category === 'ast' || f.category === 'ai-logic'
  );

  const lines: string[] = [];

  // Header
  if (isVi) {
    lines.push(`# Yêu cầu sửa Review PR — ${run.pr.title}`);
    lines.push('');
    lines.push(
      `> **Repository:** \`${run.repoName}\` | **Nhánh:** \`${run.pr.headRef}\` → \`${run.pr.baseRef}\` | **Tổng số mục cần sửa:** ${findings.length} vấn đề trên ${uniqueFiles.size} file`
    );
    lines.push('');
    lines.push(
      'Hãy xử lý toàn bộ các vấn đề review dưới đây **trong 1 lần sửa đồng nhất**. Giữ nguyên hành vi nghiệp vụ đúng, tuân thủ Repo Blueprint & Golden Patterns của project, và không tạo thêm file constant/helper trùng lặp.'
    );
  } else {
    lines.push(`# PR Review Fix Instructions — ${run.pr.title}`);
    lines.push('');
    lines.push(
      `> **Repository:** \`${run.repoName}\` | **Branch:** \`${run.pr.headRef}\` → \`${run.pr.baseRef}\` | **Action Items:** ${findings.length} findings across ${uniqueFiles.size} files`
    );
    lines.push('');
    lines.push(
      'Please resolve all review findings below **in a single consistent pass**. Preserve intended business behavior, follow the repository Golden Patterns & folder blueprint, and avoid creating duplicate constants/helpers.'
    );
  }
  lines.push('');

  // Optional Repo Blueprint & Golden Patterns block
  if (opts.includeRepoBlueprint && run.repoDnaSummary) {
    const gp = run.repoDnaSummary.goldenPatterns;
    lines.push(isVi ? '## 0. Chuẩn kiến trúc của Repo (Golden Patterns)' : '## 0. Repository Golden Patterns & Blueprint');
    lines.push('');
    lines.push(`- **Dependency Injection:** \`${gp.diStyle}\``);
    lines.push(`- **State Management:** \`${gp.stateStyle}\``);
    lines.push(`- **Angular Template Control Flow:** \`${gp.controlFlowStyle}\``);
    lines.push(`- **ChangeDetection default:** \`${gp.changeDetectionDefault}\``);
    lines.push(`- **Component style:** \`${gp.componentStyle}\``);
    if (gp.baseApiServiceName) {
      lines.push(`- **Base API Service:** \`${gp.baseApiServiceName}\``);
    }
    if (gp.sharedConstantsDirs.length > 0) {
      lines.push(
        `- **${isVi ? 'Thư mục Constants chung' : 'Shared Constants dirs'}:** ${gp.sharedConstantsDirs.map((d) => `\`${d}\``).join(', ')}`
      );
    }
    if (gp.sharedUtilsDirs.length > 0) {
      lines.push(
        `- **${isVi ? 'Thư mục Utils/Helpers chung' : 'Shared Utils dirs'}:** ${gp.sharedUtilsDirs.map((d) => `\`${d}\``).join(', ')}`
      );
    }
    if (gp.sharedModelsDirs.length > 0) {
      lines.push(
        `- **${isVi ? 'Thư mục Models/Types chung' : 'Shared Models dirs'}:** ${gp.sharedModelsDirs.map((d) => `\`${d}\``).join(', ')}`
      );
    }
    lines.push('');
  }

  // Section 1: Duplicate files/constants/helpers
  if (duplicateFindings.length > 0) {
    lines.push(
      isVi
        ? '## 1. Xóa file/constant/helper bị trùng & Import từ tài sản chung có sẵn'
        : '## 1. Remove Duplicate Constants/Helpers & Reuse Existing Shared Assets'
    );
    lines.push('');
    for (let i = 0; i < duplicateFindings.length; i++) {
      const f = duplicateFindings[i];
      const msg = f.editedMessage?.trim() || f.message;
      const hasEdited = Boolean(f.editedMessage && f.editedMessage.trim().length > 0);
      lines.push(`${i + 1}. **${severityBadge(f.severity)} \`${formatLocation(f)}\`** — ${f.title}`);
      if (f.duplicateMatch) {
        const dm = f.duplicateMatch;
        if (hasEdited) {
          lines.push(`   - **${isVi ? 'Yêu cầu chỉnh sửa từ Reviewer' : 'Reviewer note'}:** ${msg}`);
        }
        if (isVi) {
          lines.push(
            `   - **Đã có sẵn trong repo:** \`${dm.existingAsset.name}\` tại \`${dm.existingAsset.filePath}:${dm.existingAsset.line}\` (độ trùng ${(Math.round(dm.similarity * 100))}%, kiểu: \`${dm.matchType}\`)`
          );
          if (dm.overlappingValues.length > 0) {
            lines.push(
              `   - **Giá trị trùng:** ${dm.overlappingValues.slice(0, 8).map((v) => `\`${v}\``).join(', ')}`
            );
          }
          lines.push(
            `   - **Hành động:** Xóa/gỡ \`${dm.newSymbol}\` trong \`${dm.newFilePath}\` và import lại \`${dm.existingAsset.name}\` từ \`${dm.existingAsset.filePath}\`.`
          );
        } else {
          lines.push(
            `   - **Existing shared asset:** \`${dm.existingAsset.name}\` in \`${dm.existingAsset.filePath}:${dm.existingAsset.line}\` (${Math.round(dm.similarity * 100)}% ${dm.matchType} match)`
          );
          if (dm.overlappingValues.length > 0) {
            lines.push(
              `   - **Overlapping values:** ${dm.overlappingValues.slice(0, 8).map((v) => `\`${v}\``).join(', ')}`
            );
          }
          lines.push(
            `   - **Action:** Remove \`${dm.newSymbol}\` from \`${dm.newFilePath}\` and import \`${dm.existingAsset.name}\` from \`${dm.existingAsset.filePath}\`.`
          );
        }
      } else {
        lines.push(`   - ${msg}`);
      }
      if (f.codeSnippet) {
        appendCodeSnippetLines(lines, f.codeSnippet, f.filePath);
      }
      appendGithubSuggestionLines(lines, f, isVi);
      if (f.suggestion) {
        lines.push(`   - **${isVi ? 'Gợi ý sửa' : 'Suggested fix'}:** ${f.suggestion}`);
      }
      lines.push('');
    }
  }

  // Section 2: Structure & Consistency Fixes
  if (structureAndConsistency.length > 0) {
    lines.push(
      isVi
        ? '## 2. Chỉnh sửa Cấu trúc thư mục & Đồng nhất code theo Golden Patterns'
        : '## 2. Structure & Consistency Fixes (Align with Golden Patterns)'
    );
    lines.push('');
    if (run.consistencyMetrics.length > 0) {
      const drifting = run.consistencyMetrics.filter((m) => m.driftScore > 0);
      if (drifting.length > 0) {
        lines.push(
          isVi
            ? '**Tóm tắt độ lệch chuẩn trong PR:**'
            : '**Detected Consistency Drift Summary:**'
        );
        for (const m of drifting) {
          lines.push(
            `- **${m.name}**: ${isVi ? 'Chuẩn mục tiêu' : 'Canonical standard'} = \`${m.canonicalLabel}\` (drift ${m.driftScore}/100, ${m.outlierFiles.length} outlier files)`
          );
        }
        lines.push('');
      }
    }

    for (let i = 0; i < structureAndConsistency.length; i++) {
      const f = structureAndConsistency[i];
      const msg = f.editedMessage?.trim() || f.message;
      lines.push(
        `${i + 1}. **${severityBadge(f.severity)} \`${formatLocation(f)}\`** (\`${f.ruleId}\`) — ${f.title}`
      );
      lines.push(`   - **${isVi ? 'Chi tiết' : 'Details'}:** ${msg}`);
      if (f.codeSnippet) {
        appendCodeSnippetLines(lines, f.codeSnippet, f.filePath);
      }
      appendGithubSuggestionLines(lines, f, isVi);
      if (f.suggestion) {
        lines.push(`   - **${isVi ? 'Cách sửa' : 'How to fix'}:** ${f.suggestion}`);
      }
      lines.push('');
    }
  }

  // Section 3: Critical / High AST, Security & AI Logic Fixes
  if (logicAstSecurity.length > 0) {
    lines.push(
      isVi
        ? '## 3. Sửa lỗi Logic, Bảo mật & Angular AST (Critical / High ưu tiên trước)'
        : '## 3. Critical/High Security, Angular AST & Business Logic Fixes'
    );
    lines.push('');
    for (let i = 0; i < logicAstSecurity.length; i++) {
      const f = logicAstSecurity[i];
      const msg = f.editedMessage?.trim() || f.message;
      if (f.source === 'human') {
        const displayTitle = f.editedMessage?.trim() ? msg.split('\n')[0].slice(0, 120) : f.title;
        lines.push(
          `${i + 1}. **${severityBadge(f.severity)} [Reviewer] \`${formatLocation(f)}\`** — ${displayTitle}`
        );
        if (msg.trim() !== displayTitle.trim()) {
          lines.push(`   - **${isVi ? 'Vấn đề' : 'Issue'}:** ${msg}`);
        }
      } else {
        lines.push(
          `${i + 1}. **${severityBadge(f.severity)} \`${formatLocation(f)}\`** (\`${f.ruleId}\`, source: \`${f.source}\`) — ${f.title}`
        );
        lines.push(`   - **${isVi ? 'Vấn đề' : 'Issue'}:** ${msg}`);
      }
      if (f.codeSnippet) {
        appendCodeSnippetLines(lines, f.codeSnippet, f.filePath);
      }
      appendGithubSuggestionLines(lines, f, isVi);
      if (f.suggestion) {
        lines.push(`   - **${isVi ? 'Hướng dẫn sửa' : 'Fix instruction'}:** ${f.suggestion}`);
      }
      lines.push('');
    }
  }

  if (findings.length === 0) {
    lines.push(
      isVi
        ? '_Không có finding nào được chọn để tạo Fix Prompt._'
        : '_No findings selected for Fix Prompt generation._'
    );
    lines.push('');
  }

  // Verification checklist
  lines.push(isVi ? '## 4. Checklist kiểm tra trước khi push lại' : '## 4. Pre-Push Verification Checklist');
  lines.push('');
  if (isVi) {
    lines.push('- [ ] Đã xóa hết file constant/helper trùng và cập nhật lại toàn bộ import sang thư mục chung.');
    lines.push('- [ ] Đã đồng nhất DI (`inject()`), State, Control Flow (`@if/@for`) và `ChangeDetectionStrategy.OnPush` trên các file vừa sửa.');
    lines.push('- [ ] Không còn `.subscribe()` bị leak, `any`, `console.log`, hoặc `[innerHTML]` chưa sanitize.');
    lines.push('- [ ] Đã chạy typecheck (`tsc --noEmit`), build và unit test pass 100%.');
  } else {
    lines.push('- [ ] Removed all duplicate constant/helper files and replaced with shared imports.');
    lines.push('- [ ] Aligned DI, state management, template control flow, and `ChangeDetectionStrategy.OnPush` across modified files.');
    lines.push('- [ ] Verified zero leaked `.subscribe()` calls, `any`, `console.log`, or unsanitized `[innerHTML]`.');
    lines.push('- [ ] Ran typecheck (`tsc --noEmit`), build, and unit tests with all checks passing.');
  }

  return {
    markdown: lines.join('\n').trim() + '\n',
    findingCount: findings.length,
    fileCount: uniqueFiles.size
  };
}
