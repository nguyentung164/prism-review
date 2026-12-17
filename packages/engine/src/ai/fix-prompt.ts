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
  const gsStart = f.githubSuggestion?.startLine;
  const gsEnd = f.githubSuggestion?.endLine;
  const startLine = gsStart !== undefined ? Math.min(f.line, gsStart) : f.line;
  const endLine = Math.max(f.endLine ?? f.line, gsEnd ?? f.line);
  return endLine > startLine ? `${f.filePath}:${startLine}-${endLine}` : `${f.filePath}:${f.line}`;
}

function formatInlineCode(value: string): string {
  const singleLine = value.replace(/\r?\n/g, ' ');
  let maxBackticks = 0;
  for (const m of singleLine.matchAll(/`+/g)) {
    if (m[0].length > maxBackticks) maxBackticks = m[0].length;
  }
  const delim = '`'.repeat(maxBackticks + 1);
  const needsSpacePadding =
    singleLine.startsWith('`') ||
    singleLine.endsWith('`') ||
    (singleLine.length > 0 && (singleLine.startsWith(' ') || singleLine.endsWith(' ')) && singleLine.trim().length > 0);
  return needsSpacePadding ? `${delim} ${singleLine} ${delim}` : `${delim}${singleLine}${delim}`;
}

function sanitizeInlineHeadingText(text: string): string {
  return text.replace(/\r?\n+/g, ' ').trim();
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

function appendLabeledMarkdownBlock(
  lines: string[],
  label: string | null,
  rawText: string,
  filePath: string,
  indent = '     ',
): void {
  const normalized = rawText.replace(/\r\n/g, '\n').trim();
  if (!normalized) return;

  const hasTripleBacktick = /`{3,}/.test(normalized);
  const hasTildeFence = /^[ \t]*~{3,}/m.test(normalized);
  const isMultiLine = normalized.includes('\n');

  if (!isMultiLine && !hasTripleBacktick && !hasTildeFence) {
    if (label) {
      lines.push(`   - **${label}:** ${normalized}`);
    } else {
      lines.push(`   - ${normalized}`);
    }
    return;
  }

  if (label) {
    lines.push(`   - **${label}:**`);
  }

  // Case 1: Entire text is a standalone fenced code block (possibly with nested triple backticks inside!)
  const standaloneFenceMatch = normalized.match(/^(`{3,})([^\n`]*)\n([\s\S]*?)\n(`{3,})$/);
  if (standaloneFenceMatch && standaloneFenceMatch[4].length >= standaloneFenceMatch[1].length) {
    const lang = standaloneFenceMatch[2].trim() || inferFenceLang(filePath);
    const body = standaloneFenceMatch[3];
    if (!label) {
      lines.push('   -');
    }
    lines.push(...buildSafeCodeFence(body, lang, indent));
    return;
  }

  // Case 2: Text contains triple backticks / fences (mixed prose + fenced blocks, or inline/nested triple backticks)
  if (hasTripleBacktick || hasTildeFence) {
    const rawLines = normalized.split('\n');
    // Attempt structured parse of standalone prose + balanced fenced blocks
    interface Segment {
      kind: 'prose' | 'fence';
      lang?: string;
      lines: string[];
    }
    const segments: Segment[] = [];
    let currentProse: string[] = [];
    let inFence = false;
    let fenceLen = 0;
    let fenceLang = '';
    let fenceBody: string[] = [];
    let hasInlineOrUnbalancedFence = false;

    for (let i = 0; i < rawLines.length; i++) {
      const line = rawLines[i];
      if (!inFence) {
        const openMatch = line.match(/^[ \t]*(`{3,})([^`\n]*)$/);
        if (openMatch) {
          if (currentProse.length > 0) {
            segments.push({ kind: 'prose', lines: currentProse });
            currentProse = [];
          }
          inFence = true;
          fenceLen = openMatch[1].length;
          fenceLang = openMatch[2].trim();
          fenceBody = [];
          continue;
        }
        if (/`{3,}/.test(line) || /^[ \t]*~{3,}/.test(line)) {
          hasInlineOrUnbalancedFence = true;
          break;
        }
        currentProse.push(line);
      } else {
        const closeMatch = line.match(/^[ \t]*(`{3,})[ \t]*$/);
        if (closeMatch && closeMatch[1].length >= fenceLen) {
          segments.push({ kind: 'fence', lang: fenceLang, lines: fenceBody });
          inFence = false;
          fenceLen = 0;
          fenceLang = '';
          fenceBody = [];
          continue;
        }
        fenceBody.push(line);
      }
    }

    if (inFence) {
      hasInlineOrUnbalancedFence = true;
    } else if (currentProse.length > 0) {
      segments.push({ kind: 'prose', lines: currentProse });
    }

    if (!label) {
      lines.push('   -');
    }

    if (hasInlineOrUnbalancedFence || segments.length === 0) {
      // Safely wrap with dynamically sized 4+ backtick fence so nested/unbalanced triple backticks cannot break GFM
      lines.push(...buildSafeCodeFence(normalized, '', indent));
      return;
    }

    for (const seg of segments) {
      if (seg.kind === 'fence') {
        lines.push(...buildSafeCodeFence(seg.lines.join('\n'), seg.lang || inferFenceLang(filePath), indent));
      } else {
        for (const pLine of seg.lines) {
          lines.push(pLine.trim().length === 0 ? '' : `${indent}${pLine}`);
        }
      }
    }
    return;
  }

  // Case 3: Multi-line prose without fenced blocks — indent continuation lines cleanly inside the list item
  const proseLines = normalized.split('\n');
  if (!label) {
    lines.push(`   - ${proseLines[0]}`);
    for (let i = 1; i < proseLines.length; i++) {
      lines.push(proseLines[i].trim().length === 0 ? '' : `${indent}${proseLines[i]}`);
    }
    return;
  }

  for (const pLine of proseLines) {
    lines.push(pLine.trim().length === 0 ? '' : `${indent}${pLine}`);
  }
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
  const startLine = f.githubSuggestion.startLine ?? f.githubSuggestion.endLine;
  const endLine = f.githubSuggestion.endLine;
  const rangeSuffix = endLine > startLine ? ` (L${startLine}-L${endLine})` : '';
  const label = isVi
    ? `Đề xuất thay thế chính xác${rangeSuffix}`
    : `Exact replacement suggestion${rangeSuffix}`;
  if (rep === '') {
    lines.push(`   - **${label}:** ${isVi ? '(Xóa dòng này)' : '(Delete this line)'}`);
    return;
  }
  lines.push(`   - **${label}:**`);
  lines.push(...buildSafeCodeFence(rep, inferFenceLang(f.filePath)));
}

function selectTargetFindings(run: ReviewRun, opts: FixPromptOptions): Finding[] {
  const nonShadow = run.findings.filter((f) => f.shadow !== true);

  if (Array.isArray(opts.findingIds)) {
    if (opts.findingIds.length === 0) {
      return [];
    }
    const wanted = new Set(opts.findingIds);
    return sortFindings(nonShadow.filter((f) => wanted.has(f.id)));
  }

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

  // Optional Repo Blueprint & Golden Patterns block (only show Angular axes when the repo actually uses Angular!)
  if (opts.includeRepoBlueprint && run.repoDnaSummary) {
    const gp = run.repoDnaSummary.goldenPatterns;
    const stats = gp.stats;
    const hasAngularSignals =
      stats.totalComponents > 0 ||
      stats.injectCount + stats.constructorCount > 0 ||
      stats.modernControlFlowCount + stats.legacyControlFlowCount > 0 ||
      gp.angularMajorVersion !== undefined;
    const hasAnyBlueprintInfo =
      hasAngularSignals ||
      Boolean(gp.baseApiServiceName) ||
      gp.sharedConstantsDirs.length > 0 ||
      gp.sharedUtilsDirs.length > 0 ||
      gp.sharedModelsDirs.length > 0;

    if (hasAnyBlueprintInfo) {
      lines.push(
        isVi
          ? '## 0. Chuẩn kiến trúc của Repo (Golden Patterns)'
          : '## 0. Repository Golden Patterns & Blueprint',
      );
      lines.push('');
      if (hasAngularSignals) {
        if (gp.angularMajorVersion !== undefined) {
          lines.push(`- **Angular version:** \`v${gp.angularMajorVersion}\``);
        }
        lines.push(`- **Dependency Injection:** \`${gp.diStyle}\``);
        lines.push(`- **State Management:** \`${gp.stateStyle}\``);
        lines.push(`- **Angular Template Control Flow:** \`${gp.controlFlowStyle}\``);
        lines.push(`- **ChangeDetection default:** \`${gp.changeDetectionDefault}\``);
        lines.push(`- **Component style:** \`${gp.componentStyle}\``);
      }
      if (gp.baseApiServiceName) {
        lines.push(`- **Base API Service:** \`${gp.baseApiServiceName}\``);
      }
      if (gp.sharedConstantsDirs.length > 0) {
        lines.push(
          `- **${isVi ? 'Thư mục Constants chung' : 'Shared Constants dirs'}:** ${gp.sharedConstantsDirs.map((d) => `\`${d}\``).join(', ')}`,
        );
      }
      if (gp.sharedUtilsDirs.length > 0) {
        lines.push(
          `- **${isVi ? 'Thư mục Utils/Helpers chung' : 'Shared Utils dirs'}:** ${gp.sharedUtilsDirs.map((d) => `\`${d}\``).join(', ')}`,
        );
      }
      if (gp.sharedModelsDirs.length > 0) {
        lines.push(
          `- **${isVi ? 'Thư mục Models/Types chung' : 'Shared Models dirs'}:** ${gp.sharedModelsDirs.map((d) => `\`${d}\``).join(', ')}`,
        );
      }
      lines.push('');
    }
  }

  // Section 1: Duplicate files/constants/helpers
  if (duplicateFindings.length > 0) {
    lines.push(
      isVi
        ? '## 1. Xóa file/constant/helper bị trùng & Import từ code dùng chung có sẵn'
        : '## 1. Remove Duplicate Constants/Helpers & Reuse Existing Shared Assets'
    );
    lines.push('');
    for (let i = 0; i < duplicateFindings.length; i++) {
      const f = duplicateFindings[i];
      const msg = f.editedMessage?.trim() || f.message;
      const hasEdited = Boolean(f.editedMessage && f.editedMessage.trim().length > 0);
      lines.push(
        `${i + 1}. **${severityBadge(f.severity)} ${formatInlineCode(formatLocation(f))}** — ${sanitizeInlineHeadingText(f.title)}`,
      );
      if (f.duplicateMatch) {
        const dm = f.duplicateMatch;
        if (hasEdited) {
          appendLabeledMarkdownBlock(
            lines,
            isVi ? 'Yêu cầu chỉnh sửa từ Reviewer' : 'Reviewer note',
            msg,
            f.filePath,
          );
        }
        if (isVi) {
          lines.push(
            `   - **Đã có sẵn trong repo:** ${formatInlineCode(dm.existingAsset.name)} tại ${formatInlineCode(`${dm.existingAsset.filePath}:${dm.existingAsset.line}`)} (độ trùng ${Math.round(dm.similarity * 100)}%, kiểu: ${formatInlineCode(dm.matchType)})`,
          );
          if (dm.overlappingValues.length > 0) {
            lines.push(
              `   - **Giá trị trùng:** ${dm.overlappingValues.slice(0, 8).map((v) => formatInlineCode(v)).join(', ')}`,
            );
          }
          const sharedConstDir = run.repoDnaSummary?.goldenPatterns.sharedConstantsDirs[0];
          const sharedTargetHint = sharedConstDir
            ? formatInlineCode(`${sharedConstDir}/`)
            : '`shared/` / `core/`';
          lines.push(
            dm.existingAsset.isSharedLocation
              ? `   - **Hành động:** Xóa/gỡ ${formatInlineCode(dm.newSymbol)} trong ${formatInlineCode(dm.newFilePath)} và import lại ${formatInlineCode(dm.existingAsset.name)} từ ${formatInlineCode(dm.existingAsset.filePath)}.`
              : `   - **Hành động:** Không import chéo trực tiếp từ feature ${formatInlineCode(dm.existingAsset.filePath)}. Nếu cần dùng chung, tách ${formatInlineCode(dm.existingAsset.name)} lên ${sharedTargetHint} cho cả hai nơi cùng import; nếu giữ phạm vi cục bộ, có thể bỏ qua.`,
          );
        } else {
          lines.push(
            `   - **Existing shared asset:** ${formatInlineCode(dm.existingAsset.name)} in ${formatInlineCode(`${dm.existingAsset.filePath}:${dm.existingAsset.line}`)} (${Math.round(dm.similarity * 100)}% ${dm.matchType} match)`,
          );
          if (dm.overlappingValues.length > 0) {
            lines.push(
              `   - **Overlapping values:** ${dm.overlappingValues.slice(0, 8).map((v) => formatInlineCode(v)).join(', ')}`,
            );
          }
          const sharedConstDir = run.repoDnaSummary?.goldenPatterns.sharedConstantsDirs[0];
          const sharedTargetHint = sharedConstDir
            ? formatInlineCode(`${sharedConstDir}/`)
            : '`shared/` / `core/`';
          lines.push(
            dm.existingAsset.isSharedLocation
              ? `   - **Action:** Remove ${formatInlineCode(dm.newSymbol)} from ${formatInlineCode(dm.newFilePath)} and import ${formatInlineCode(dm.existingAsset.name)} from ${formatInlineCode(dm.existingAsset.filePath)}.`
              : `   - **Action:** Avoid cross-feature importing directly from ${formatInlineCode(dm.existingAsset.filePath)}. Lift ${formatInlineCode(dm.existingAsset.name)} to ${sharedTargetHint} to share cleanly, or keep local if intentionally scoped.`,
          );
        }
      } else {
        appendLabeledMarkdownBlock(lines, null, msg, f.filePath);
      }
      if (f.codeSnippet) {
        appendCodeSnippetLines(lines, f.codeSnippet, f.filePath);
      }
      appendGithubSuggestionLines(lines, f, isVi);
      if (f.suggestion) {
        appendLabeledMarkdownBlock(
          lines,
          isVi ? 'Gợi ý sửa' : 'Suggested fix',
          f.suggestion,
          f.filePath,
        );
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
        `${i + 1}. **${severityBadge(f.severity)} ${formatInlineCode(formatLocation(f))}** (${formatInlineCode(f.ruleId)}) — ${sanitizeInlineHeadingText(f.title)}`,
      );
      appendLabeledMarkdownBlock(lines, isVi ? 'Chi tiết' : 'Details', msg, f.filePath);
      if (f.codeSnippet) {
        appendCodeSnippetLines(lines, f.codeSnippet, f.filePath);
      }
      appendGithubSuggestionLines(lines, f, isVi);
      if (f.suggestion) {
        appendLabeledMarkdownBlock(lines, isVi ? 'Cách sửa' : 'How to fix', f.suggestion, f.filePath);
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
        const displayTitle = f.editedMessage?.trim()
          ? sanitizeInlineHeadingText(msg.split('\n')[0].slice(0, 120))
          : sanitizeInlineHeadingText(f.title);
        lines.push(
          `${i + 1}. **${severityBadge(f.severity)} [Reviewer] ${formatInlineCode(formatLocation(f))}** — ${displayTitle}`,
        );
        if (msg.trim() !== displayTitle.trim()) {
          appendLabeledMarkdownBlock(lines, isVi ? 'Vấn đề' : 'Issue', msg, f.filePath);
        }
      } else {
        lines.push(
          `${i + 1}. **${severityBadge(f.severity)} ${formatInlineCode(formatLocation(f))}** (${formatInlineCode(f.ruleId)}, source: ${formatInlineCode(f.source)}) — ${sanitizeInlineHeadingText(f.title)}`,
        );
        appendLabeledMarkdownBlock(lines, isVi ? 'Vấn đề' : 'Issue', msg, f.filePath);
      }
      if (f.codeSnippet) {
        appendCodeSnippetLines(lines, f.codeSnippet, f.filePath);
      }
      appendGithubSuggestionLines(lines, f, isVi);
      if (f.suggestion) {
        appendLabeledMarkdownBlock(
          lines,
          isVi ? 'Hướng dẫn sửa' : 'Fix instruction',
          f.suggestion,
          f.filePath,
        );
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

  // Verification checklist — dynamically aligned with the repo's actual Golden Patterns & selected findings!
  lines.push(
    isVi ? '## 4. Checklist kiểm tra trước khi push lại' : '## 4. Pre-Push Verification Checklist',
  );
  lines.push('');

  const gp = run.repoDnaSummary?.goldenPatterns;
  const hasTsFiles = Array.from(uniqueFiles).some((p) => /\.[cm]?[jt]sx?$/i.test(p));
  const hasRxjsIssues = findings.some(
    (f) => f.ruleId === 'ng-rxjs-subscribe-leak' || f.ruleId === 'ng-nested-subscribe',
  );
  const hasSecurityIssues = findings.some((f) => f.category === 'security');
  const hasAnyOrConsole = findings.some(
    (f) => f.ruleId === 'ts-explicit-any-or-ignore' || f.ruleId === 'ts-console-log',
  );

  const consistencyParts: string[] = [];
  if (gp && structureAndConsistency.length > 0) {
    if (gp.diStyle === 'inject') consistencyParts.push('DI (`inject()`)');
    else if (gp.diStyle === 'constructor') consistencyParts.push('DI (`constructor`)');
    if (gp.stateStyle === 'signals') consistencyParts.push('State (`Signals`)');
    else if (gp.stateStyle === 'rxjs') consistencyParts.push('State (`RxJS`)');
    if (gp.controlFlowStyle === 'modern-at') consistencyParts.push('Control Flow (`@if/@for`)');
    else if (gp.controlFlowStyle === 'structural-star') {
      consistencyParts.push('Control Flow (`*ngIf/*ngFor`)');
    }
    if (gp.changeDetectionDefault === 'OnPush') {
      consistencyParts.push('`ChangeDetectionStrategy.OnPush`');
    } else if (gp.changeDetectionDefault === 'Default') {
      consistencyParts.push('`ChangeDetectionStrategy.Default`');
    }
  }

  if (isVi) {
    if (duplicateFindings.length > 0) {
      lines.push(
        '- [ ] Đã rà soát các constant/helper trùng lặp và tách/import từ thư mục dùng chung (không import chéo nội bộ giữa các feature).',
      );
    }
    if (structureAndConsistency.length > 0) {
      lines.push(
        consistencyParts.length > 0
          ? `- [ ] Đã đồng nhất ${consistencyParts.join(', ')} theo đúng chuẩn từng vùng kiến trúc của repo (giữ nguyên ngoại lệ hợp lệ giữa vùng standalone và NgModule nếu có).`
          : '- [ ] Đã giữ đúng cấu trúc thư mục và quy ước kiến trúc nhất quán trong từng vùng của repo.',
      );
    }
    if (hasRxjsIssues || hasSecurityIssues || hasAnyOrConsole) {
      const checks: string[] = [];
      if (hasRxjsIssues) checks.push('stream `.subscribe()` được dọn dẹp đúng vòng đời');
      if (hasSecurityIssues) checks.push('không còn lỗ hổng bảo mật / XSS / SQLi / thiếu auth');
      if (hasAnyOrConsole) checks.push('không còn `any` / `console.log` thừa');
      lines.push(`- [ ] Đã xác minh: ${checks.join(', ')}.`);
    }
    lines.push(
      hasTsFiles
        ? '- [ ] Đã chạy typecheck (`tsc --noEmit`), build và unit test pass 100%.'
        : '- [ ] Đã chạy kiểm tra biên dịch/lint, build và unit test pass 100%.',
    );
  } else {
    if (duplicateFindings.length > 0) {
      lines.push(
        '- [ ] Resolved duplicate constants/helpers via shared directories without introducing cross-feature private imports.',
      );
    }
    if (structureAndConsistency.length > 0) {
      lines.push(
        consistencyParts.length > 0
          ? `- [ ] Aligned ${consistencyParts.join(', ')} consistently within each architectural zone of the repository.`
          : '- [ ] Verified folder structure and architectural conventions across modified files.',
      );
    }
    if (hasRxjsIssues || hasSecurityIssues || hasAnyOrConsole) {
      const checks: string[] = [];
      if (hasRxjsIssues) checks.push('all long-lived `.subscribe()` streams cleaned up');
      if (hasSecurityIssues) checks.push('zero security/XSS/SQLi/auth-boundary issues');
      if (hasAnyOrConsole) checks.push('no leftover `any` or debug `console.log`');
      lines.push(`- [ ] Verified: ${checks.join(', ')}.`);
    }
    lines.push(
      hasTsFiles
        ? '- [ ] Ran typecheck (`tsc --noEmit`), build, and unit tests with all checks passing.'
        : '- [ ] Ran lint/compiler checks, build, and unit tests with all checks passing.',
    );
  }

  return {
    markdown: lines.join('\n').trim() + '\n',
    findingCount: findings.length,
    fileCount: uniqueFiles.size
  };
}
