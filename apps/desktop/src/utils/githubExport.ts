import type {
  Finding,
  GitHubReviewComment,
  ParsedFileDiff,
  ReviewRun
} from '@prism/shared';

function normalizePosixRelPath(filePath: string): string {
  return (filePath || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
}

function formatSuggestionFencePreview(replacement: string): string {
  const normalized = replacement.replace(/\r\n/g, '\n').replace(/\n$/, '');
  let maxBackticks = 2;
  const matches = normalized.match(/`+/g);
  if (matches) {
    for (const m of matches) {
      if (m.length > maxBackticks) maxBackticks = m.length;
    }
  }
  const fence = '`'.repeat(maxBackticks + 1);
  if (normalized === '') {
    return `\n\n${fence}suggestion\n${fence}`;
  }
  return `\n\n${fence}suggestion\n${normalized}\n${fence}`;
}

export interface GitHubCommentPreviewPayload {
  path: string;
  line: number;
  startLine?: number;
  side: 'RIGHT' | 'LEFT';
  lineLabel: string;
  body: string;
}

/**
 * Exact 1:1 mirror of `formatFindingForGitHubComment` in `@prism/engine`
 * so users can inspect the exact Markdown & line range that will be sent to GitHub.
 */
export function buildGitHubCommentPreview(finding: Finding): GitHubCommentPreviewPayload {
  const text = finding.editedMessage?.trim() || finding.message;
  const suggestionBlock = finding.suggestion ? `\n\n**Suggestion:**\n${finding.suggestion}` : '';
  const canAttachSuggestion = Boolean(finding.githubSuggestion) && finding.side === 'RIGHT';
  const ghSuggestionBlock = canAttachSuggestion
    ? formatSuggestionFencePreview(finding.githubSuggestion!.replacement)
    : '';

  let startLine: number | undefined;
  let line: number;
  if (canAttachSuggestion && finding.githubSuggestion) {
    line = finding.githubSuggestion.endLine ?? finding.line;
    if (
      finding.githubSuggestion.startLine &&
      Number.isInteger(finding.githubSuggestion.startLine) &&
      finding.githubSuggestion.startLine >= 1 &&
      finding.githubSuggestion.startLine < line
    ) {
      startLine = finding.githubSuggestion.startLine;
    }
  } else if (
    finding.endLine &&
    Number.isInteger(finding.endLine) &&
    finding.endLine > finding.line &&
    finding.line >= 1
  ) {
    startLine = finding.line;
    line = finding.endLine;
  } else {
    line = finding.line;
  }

  let body: string;
  if (finding.source === 'human') {
    const trimmedTitle = (finding.title || '').trim();
    const isDuplicateTitle =
      !trimmedTitle ||
      trimmedTitle === text.trim() ||
      text.trim().startsWith(trimmedTitle);
    body = isDuplicateTitle
      ? `**[${finding.severity.toUpperCase()}] Reviewer Note**\n\n${text}${suggestionBlock}${ghSuggestionBlock}`
      : `**[${finding.severity.toUpperCase()}] ${trimmedTitle}**\n\n${text}${suggestionBlock}${ghSuggestionBlock}`;
  } else {
    body = `**[${finding.severity.toUpperCase()}] ${finding.title}** (\`${finding.ruleId}\`)\n\n${text}${suggestionBlock}${ghSuggestionBlock}`;
  }

  const lineLabel = startLine ? `L${startLine}–L${line}` : `L${line}`;
  return {
    path: normalizePosixRelPath(finding.filePath),
    line,
    ...(startLine !== undefined ? { startLine } : {}),
    side: finding.side,
    lineLabel,
    body
  };
}

interface FileHunkLineSets {
  rightLines: Set<number>;
  leftLines: Set<number>;
}

function buildClientHunkIndex(files: ParsedFileDiff[]): Map<string, FileHunkLineSets[]> {
  const index = new Map<string, FileHunkLineSets[]>();
  for (const file of files) {
    const normPath = normalizePosixRelPath(file.path);
    const hunkSets: FileHunkLineSets[] = [];
    for (const hunk of file.hunks) {
      const rightLines = new Set<number>();
      const leftLines = new Set<number>();
      for (const dl of hunk.lines) {
        if ((dl.type === 'add' || dl.type === 'context') && dl.newLineNumber !== null) {
          rightLines.add(dl.newLineNumber);
        }
        if ((dl.type === 'del' || dl.type === 'context') && dl.oldLineNumber !== null) {
          leftLines.add(dl.oldLineNumber);
        }
      }
      hunkSets.push({ rightLines, leftLines });
    }
    index.set(normPath, hunkSets);
  }
  return index;
}

function isPreviewInDiffHunks(
  preview: GitHubCommentPreviewPayload,
  hunkIndex: Map<string, FileHunkLineSets[]> | null
): boolean {
  if (!preview.path || !Number.isInteger(preview.line) || preview.line < 1) {
    return false;
  }
  if (!hunkIndex) return true;
  const fileHunks = hunkIndex.get(preview.path);
  if (!fileHunks || fileHunks.length === 0) return false;
  const sideKey: keyof FileHunkLineSets = preview.side === 'LEFT' ? 'leftLines' : 'rightLines';
  const targetHunk = fileHunks.find((h) => h[sideKey].has(preview.line));
  if (!targetHunk) return false;
  if (preview.startLine !== undefined && preview.startLine < preview.line) {
    if (!targetHunk[sideKey].has(preview.startLine)) {
      return false;
    }
  }
  return true;
}

const GENERIC_RULE_IDS_FOR_DEDUP = new Set([
  'human-review',
  'ai-logic',
  'security',
  'ai-review',
  'general',
  'custom'
]);

function normalizeHeadlineWords(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]+/gu, ' ')
    .split(/\s+/)
    .map((w) => w.trim())
    .filter((w) => w.length >= 3);
}

function normalizeTextForComparison(text: string): string {
  return text.toLowerCase().replace(/\s+/g, ' ').trim();
}

function isDuplicateOnGitHub(
  finding: Finding,
  existingComments: GitHubReviewComment[]
): boolean {
  if (!existingComments || existingComments.length === 0) return false;
  const normFile = normalizePosixRelPath(finding.filePath);
  const ruleIdLower = (finding.ruleId || '').trim().toLowerCase();
  const isGenericRule = !ruleIdLower || GENERIC_RULE_IDS_FOR_DEDUP.has(ruleIdLower);
  const findingBodyText = finding.editedMessage?.trim() || finding.message || finding.title || '';
  const findingBodyNorm = normalizeTextForComparison(findingBodyText);
  const comparisonSource =
    finding.source === 'human' || isGenericRule ? findingBodyText : finding.title || findingBodyText;
  const headlineWords = normalizeHeadlineWords(comparisonSource);

  for (const comment of existingComments) {
    if (comment.isResolved) continue;
    if (normalizePosixRelPath(comment.filePath) !== normFile) continue;
    if (Math.abs(comment.line - finding.line) > 2) continue;

    const bodyLower = (comment.body || '').toLowerCase();
    const commentBodyNorm = normalizeTextForComparison(comment.body || '');

    if (!isGenericRule && bodyLower.includes(`(\`${ruleIdLower}\`)`)) {
      return true;
    }

    if (finding.source === 'human' || isGenericRule) {
      if (findingBodyNorm.length >= 12 && commentBodyNorm.includes(findingBodyNorm)) {
        return true;
      }
      if (headlineWords.length >= 2) {
        const commentWordSet = new Set(normalizeHeadlineWords(comment.body || ''));
        let overlap = 0;
        for (const word of headlineWords) {
          if (commentWordSet.has(word)) overlap++;
        }
        if (overlap / headlineWords.length >= 0.7) return true;
      }
      continue;
    }

    if (headlineWords.length > 0) {
      const commentWordSet = new Set(normalizeHeadlineWords(comment.body || ''));
      let overlap = 0;
      for (const word of headlineWords) {
        if (commentWordSet.has(word)) overlap++;
      }
      if (overlap / headlineWords.length >= 0.5) return true;
    }
  }

  return false;
}

export type GitHubPreflightStatus = 'inline' | 'out-of-diff' | 'duplicate';

export interface GitHubPreflightReport {
  statusById: Map<string, GitHubPreflightStatus>;
  inlineCount: number;
  outOfDiffCount: number;
  duplicateCount: number;
}

export function analyzeFindingsForGitHubPublish(
  findings: Finding[],
  files: ParsedFileDiff[],
  existingComments: GitHubReviewComment[]
): GitHubPreflightReport {
  const hunkIndex = files.length > 0 ? buildClientHunkIndex(files) : null;
  const statusById = new Map<string, GitHubPreflightStatus>();
  let inlineCount = 0;
  let outOfDiffCount = 0;
  let duplicateCount = 0;

  for (const f of findings) {
    if (isDuplicateOnGitHub(f, existingComments)) {
      statusById.set(f.id, 'duplicate');
      duplicateCount++;
      continue;
    }
    const preview = buildGitHubCommentPreview(f);
    if (isPreviewInDiffHunks(preview, hunkIndex)) {
      statusById.set(f.id, 'inline');
      inlineCount++;
    } else {
      statusById.set(f.id, 'out-of-diff');
      outOfDiffCount++;
    }
  }

  return { statusById, inlineCount, outOfDiffCount, duplicateCount };
}

/**
 * Generates an accurate Markdown review summary whose category breakdown
 * always matches `findings.length` (including AI, Security, Manual, AST, Duplicate, etc.).
 */
export function buildDefaultGitHubSummary(run: ReviewRun, findings: Finding[]): string {
  const header = `### PrismReview Summary (Điểm PR: ${run.summary.healthScore}/100)`;
  const scopeLine = `- Đã rà soát **${run.summary.totalFiles} file** (gom thành ${run.summary.logicalUnits} nhóm, lọc ${run.summary.noiseFilesCollapsed} file nhiễu).`;

  if (findings.length === 0) {
    return `${header}\n\n${scopeLine}\n- Không có nhận xét chặn nào cần chỉnh sửa — PR sẵn sàng xem xét merge.`;
  }

  let duplicate = 0;
  let ast = 0;
  let customRules = 0;
  let security = 0;
  let aiLogic = 0;
  let human = 0;
  let other = 0;

  for (const f of findings) {
    const isCustomStatic =
      f.source === 'custom-rule' ||
      f.ruleEngine === 'ast-regex' ||
      f.ruleEngine === 'structure' ||
      f.id.startsWith('ast-regex-') ||
      f.id.startsWith('ast-struct-');

    if (f.source === 'human') {
      human++;
    } else if (f.category === 'duplicate') {
      duplicate++;
    } else if (isCustomStatic) {
      customRules++;
    } else if (f.category === 'security') {
      security++;
    } else if (f.source === 'ast-100' || f.category === 'ast') {
      ast++;
    } else if (
      f.category === 'ai-logic' ||
      f.source === 'claude-cli' ||
      f.source === 'codex-cli'
    ) {
      aiLogic++;
    } else {
      other++;
    }
  }

  const parts: string[] = [];
  if (duplicate > 0) parts.push(`${duplicate} trùng lặp code`);
  if (security > 0) parts.push(`${security} bảo mật`);
  if (ast > 0) parts.push(`${ast} lỗi cứng AST`);
  if (customRules > 0) parts.push(`${customRules} quy tắc dự án`);
  if (aiLogic > 0) parts.push(`${aiLogic} phân tích AI/logic`);
  if (human > 0) parts.push(`${human} ghi chú reviewer`);
  if (other > 0) parts.push(`${other} cấu trúc/nhất quán`);

  const detailSuffix = parts.length > 0 ? ` (${parts.join(', ')})` : '';
  return `${header}\n\n${scopeLine}\n- Chấp nhận **${findings.length} nhận xét** cần xử lý${detailSuffix}.`;
}
