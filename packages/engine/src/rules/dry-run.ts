import { ruleProgram } from '../analyzer/compiler-check.js';
import { createRuleProject } from '../analyzer/rule-project.js';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type {
  DryRunRuleMatch,
  DryRunRuleRequest,
  DryRunRuleResponse,
  DryRunRuleTestResult,
  ParsedFileDiff,
  ReviewRule,
  ReviewRun,
} from '@prism/shared';
import {
  matchesAnyPathPattern,
  stripRuleContent,
} from '../analyzer/angular-ast-rules.js';
import {
  astAnchor,
  inferAstGrepLanguageKey,
  isSupportedAstGrepFile,
  matchAstGrepInContent,
  matchAstGrepDetailed,
  validateAstGrepPattern,
} from '../analyzer/ast-grep-runner.js';
import { matchesRuleGlobs, isLineIgnoredInRawLines } from './loader.js';

import { checkRegexSafety } from './regex-safety.js';
export { checkRegexSafety };

const MAX_DRY_RUN_AST_GREP_MATCHES_PER_FILE = 8;
function stripSampleForRule(sample: string, rule: ReviewRule): string {
  const globs = (rule.globs ?? []).filter(g => !g.startsWith('!'));
  const extension = globs[0]?.match(/\.(\w+)$/)?.[1];
  return stripRuleContent(extension && globs.every(g => g.endsWith('.' + extension))
    ? 'sample.' + extension : 'sample.ts', sample);
}

function extractPathFromStructureSample(sample: string): string | null {
  const lines = sample
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return null;

  // Single-line bare path like "src/app/features/orders/foo.const.ts"
  const first = lines[0];
  if (
    lines.length === 1 &&
    !first.includes(' ') &&
    (first.includes('/') || /\.[a-z0-9]+$/i.test(first))
  ) {
    return first.replace(/\\/g, '/').replace(/^\.\//, '');
  }

  // Comment header like "// features/orders/foo.const.ts"
  const commentPath = first.match(/^\/\/\s*([a-zA-Z0-9_@./-]+\.[a-zA-Z0-9]+)\s*$/);
  if (commentPath?.[1]) {
    return commentPath[1].replace(/\\/g, '/').replace(/^\.\//, '');
  }

  return null;
}

function inferRuleAstGrepLanguage(rule: ReviewRule): NonNullable<ReviewRule['astGrepLanguage']> {
  if (rule.astGrepLanguage) {
    return rule.astGrepLanguage;
  }
  const positives = (rule.globs ?? []).filter((g) => !g.startsWith('!'));
  if (positives.length > 0) {
    if (positives.every((g) => /\.(html|htm)$/i.test(g))) return 'html';
    if (positives.every((g) => /\.(scss|sass|css|less)$/i.test(g))) return 'css';
    if (positives.every((g) => /\.(tsx|jsx)$/i.test(g))) return 'tsx';
    if (positives.every((g) => /\.(js|mjs|cjs)$/i.test(g))) return 'javascript';
  }
  return 'typescript';
}

function testRuleAgainstSample(
  sample: string,
  rule: ReviewRule,
  regex: RegExp | null,
): { matched: boolean; matchedSnippet?: string } {
  const sampleRawLines = sample.split('\n');
  const getSampleLine = (ln: number): string | undefined => sampleRawLines[ln - 1];

  if (rule.engine === 'ast-grep') {
    if (!rule.pattern?.trim()) {
      return { matched: false };
    }
    const matches = matchAstGrepInContent(
      sample,
      rule.pattern,
      inferRuleAstGrepLanguage(rule),
      rule.fixPattern,
    ).filter(m => !isLineIgnoredInRawLines(getSampleLine, m.startLine, rule.id) &&
      !isLineIgnoredInRawLines(getSampleLine, m.focusLine ?? m.startLine, rule.id));
    if (matches.length > 0) {
      return { matched: true, matchedSnippet: matches[0].text.trim() };
    }
    return { matched: false };
  }

  if (rule.engine === 'structure') {
    const candidatePath = extractPathFromStructureSample(sample);
    if (!candidatePath) {
      return { matched: false };
    }
    if (!matchesRuleGlobs(candidatePath, rule.globs ?? [], rule.excludeGlobs)) {
      return { matched: false };
    }
    const hitsDisallowed =
      Boolean(rule.disallowedPaths?.length) &&
      matchesAnyPathPattern(candidatePath, rule.disallowedPaths);
    const outsideAllowed =
      Boolean(rule.allowedPaths?.length) &&
      !matchesAnyPathPattern(candidatePath, rule.allowedPaths);

    if (!hitsDisallowed && !outsideAllowed) {
      return { matched: false };
    }

    if (regex) {
      const stripped = stripSampleForRule(sample, rule);
      const rawLines = sampleRawLines;
      const strippedLines = stripped.split('\n');
      for (let i = 0; i < strippedLines.length; i++) {
        if (isLineIgnoredInRawLines(getSampleLine, i + 1, rule.id)) continue;
        if (regex.test(strippedLines[i] ?? '')) {
          return { matched: true, matchedSnippet: (rawLines[i] ?? '').trim() || candidatePath };
        }
      }
      return { matched: false };
    }

    return { matched: true, matchedSnippet: candidatePath };
  }

  if (regex) {
    const stripped = stripSampleForRule(sample, rule);
    const rawLines = sampleRawLines;
    const strippedLines = stripped.split('\n');
    for (let i = 0; i < strippedLines.length; i++) {
      if (isLineIgnoredInRawLines(getSampleLine, i + 1, rule.id)) continue;
      if (regex.test(strippedLines[i] ?? '')) {
        return { matched: true, matchedSnippet: (rawLines[i] ?? '').trim() };
      }
    }
    return { matched: false };
  }

  if (rule.engine === 'ai-scoped' && rule.triggers && rule.triggers.length > 0) {
    for (let i = 0; i < sampleRawLines.length; i++) {
      if (isLineIgnoredInRawLines(getSampleLine, i + 1, rule.id)) continue;
      const rawLine = sampleRawLines[i];
      const lowerLine = rawLine.toLowerCase();
      if (rule.triggers.some((t) => t.trim().length > 0 && lowerLine.includes(t.toLowerCase()))) {
        return { matched: true, matchedSnippet: rawLine.trim() };
      }
    }
    return { matched: false };
  }

  return { matched: false };
}

function isSafeGitRefForDryRun(ref: string | undefined): string | null {
  if (!ref || typeof ref !== 'string') return null;
  const trimmed = ref.trim();
  if (
    !trimmed ||
    trimmed.startsWith('-') ||
    trimmed === 'WORKING_TREE' ||
    trimmed.includes('\0') ||
    trimmed.includes('..') ||
    /[\s~^:?*[\]\\]/.test(trimmed)
  ) {
    return null;
  }
  return trimmed;
}

function readGitShowFileForDryRun(
  repoReal: string,
  gitRef: string,
  normPath: string,
): { found: boolean; refValid: boolean; content: string | null } {
  try {
    const content = execFileSync('git', ['show', `${gitRef}:${normPath}`], {
      cwd: repoReal,
      encoding: 'utf8',
      maxBuffer: 8 * 1024 * 1024,
      timeout: 5_000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return { found: true, refValid: true, content };
  } catch {
    try {
      execFileSync('git', ['rev-parse', '--verify', `${gitRef}^{commit}`], {
        cwd: repoReal,
        encoding: 'utf8',
        timeout: 3_000,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      return { found: false, refValid: true, content: null };
    } catch {
      return { found: false, refValid: false, content: null };
    }
  }
}

function getFileContentForDryRun(
  file: ParsedFileDiff,
  repoPath: string,
  run?: ReviewRun | null,
): string | null {
  if (typeof file.newContent === 'string') {
    return file.newContent;
  }
  if (!repoPath) return null;

  let repoReal: string;
  try {
    repoReal = fs.realpathSync(repoPath);
  } catch {
    return null;
  }

  const normPath = file.path.replace(/\\/g, '/').replace(/^\.\//, '');
  if (!normPath || normPath.includes('\0')) return null;

  // On persisted non-working-tree runs (where SQLite stripped file.newContent), read the exact
  // PR headRef commit via `git show <ref>:<path>` instead of dirty/wrong-branch working-tree disk!
  const isWorkingTreeRun = run?.pr?.source === 'working-tree';
  if (run && !isWorkingTreeRun) {
    const candidateRefs = Array.from(
      new Set(
        [
          isSafeGitRefForDryRun(run.headCommitSha),
          isSafeGitRefForDryRun(run.pr?.headRef),
        ].filter((r): r is string => Boolean(r)),
      ),
    );
    let anyValidRef = false;
    for (const ref of candidateRefs) {
      const gitRes = readGitShowFileForDryRun(repoReal, ref, normPath);
      if (gitRes.found && gitRes.content !== null) {
        return gitRes.content;
      }
      if (gitRes.refValid) {
        anyValidRef = true;
      }
    }
    // If the commit ref exists in git but the file wasn't in it, never fall back to wrong-branch disk
    if (anyValidRef) {
      return null;
    }
  }

  try {
    const abs = path.resolve(repoReal, normPath);
    const targetReal = fs.realpathSync(abs);
    const rel = path.relative(repoReal, targetReal);
    if (rel === '' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      return null;
    }
    if (fs.statSync(targetReal).isFile()) {
      return fs.readFileSync(targetReal, 'utf8');
    }
  } catch {
    // fall back to hunk lines
  }
  return null;
}

function getAddedEntriesFromFile(file: ParsedFileDiff): Array<{ line: number; content: string }> {
  const entries: Array<{ line: number; content: string }> = [];
  const seen = new Set<number>();
  for (const hunk of file.hunks) {
    for (const dl of hunk.lines) {
      if (dl.type === 'add' && dl.newLineNumber !== null && !seen.has(dl.newLineNumber)) {
        seen.add(dl.newLineNumber);
        entries.push({ line: dl.newLineNumber, content: dl.content });
      }
    }
  }
  return entries;
}

export function dryRunRule(req: DryRunRuleRequest, run?: ReviewRun | null): DryRunRuleResponse {
  const { rule } = req;

  let regexSafe = true;
  let regexWarning: string | undefined;
  let compiledRegex: RegExp | null = null;

  const isBuiltInNonPatternEngine =
    rule.engine === 'ast-builtin' || rule.engine === 'duplicate' || rule.engine === 'consistency';

  if (rule.engine === 'ast-grep') {
    const validation = validateAstGrepPattern(rule.pattern ?? '', inferRuleAstGrepLanguage(rule));
    regexSafe = validation.valid;
    regexWarning = validation.error;
  } else if (
    rule.engine === 'ast-regex' ||
    (rule.engine === 'structure' && Boolean(rule.pattern && rule.pattern.trim().length > 0))
  ) {
    const safety = checkRegexSafety(rule.pattern ?? '');
    regexSafe = safety.safe;
    regexWarning = safety.warning;
    if (regexSafe && rule.pattern) {
      compiledRegex = new RegExp(rule.pattern);
    }
  }

  // 1. Evaluate mustMatch / mustNotMatch testbench samples (skip synthetic fails for dedicated built-in engines)
  const mustMatchSamples = isBuiltInNonPatternEngine
    ? []
    : (
        req.mustMatch && req.mustMatch.length > 0
          ? req.mustMatch
          : rule.mustMatch && rule.mustMatch.length > 0
            ? rule.mustMatch
            : rule.badExample
              ? [rule.badExample]
              : []
      )
        .map((s) => s.trim())
        .filter((s) => s.length > 0);

  const mustNotMatchSamples = isBuiltInNonPatternEngine
    ? []
    : (
        req.mustNotMatch && req.mustNotMatch.length > 0
          ? req.mustNotMatch
          : rule.mustNotMatch && rule.mustNotMatch.length > 0
            ? rule.mustNotMatch
            : rule.goodExample
              ? [rule.goodExample]
              : []
      )
        .map((s) => s.trim())
        .filter((s) => s.length > 0);

  const testResults: DryRunRuleTestResult[] = [];

  const patternEngineFailed = !regexSafe;

  for (const sample of mustMatchSamples) {
    const res = patternEngineFailed
      ? { matched: false }
      : testRuleAgainstSample(sample, rule, compiledRegex);
    testResults.push({
      kind: 'must-match',
      sample,
      passed: res.matched,
      ...(res.matchedSnippet ? { matchedSnippet: res.matchedSnippet } : {}),
    });
  }

  for (const sample of mustNotMatchSamples) {
    const res = patternEngineFailed
      ? { matched: false }
      : testRuleAgainstSample(sample, rule, compiledRegex);
    testResults.push({
      kind: 'must-not-match',
      sample,
      passed: !patternEngineFailed && !res.matched,
      ...(res.matchedSnippet ? { matchedSnippet: res.matchedSnippet } : {}),
    });
  }

  // 2. Dry-run against non-noise files in the active PR run
  const allPrMatches: DryRunRuleMatch[] = [];
  const incomplete = new Set<string>();

  if (run && run.units && !patternEngineFailed) {
    const project = rule.engine === 'ast-grep'
      ? createRuleProject(run.units.flatMap(unit => unit.files).filter(file => !file.isNoise && !file.isBinary && file.status !== 'deleted'),
          run.repoPath ? {
            root: run.repoPath,
            load: () => ruleProgram(run.repoPath, run.units,
              run.pr?.source === 'working-tree' ? undefined : run.headCommitSha ?? run.pr?.headRef)
          } : undefined, () => incomplete.add('tsconfig'))
      : undefined;
    const seenFilePaths = new Set<string>();
    for (const unit of run.units) {
      if (unit.riskTier === 'noise') continue;
      for (const file of unit.files) {
        if (file.isNoise || file.isBinary || file.status === 'deleted') continue;
        const normPath = file.path.replace(/\\/g, '/').replace(/^\.\//, '');
        if (seenFilePaths.has(normPath)) continue;
        seenFilePaths.add(normPath);

        if (!matchesRuleGlobs(normPath, rule.globs ?? [], rule.excludeGlobs)) continue;

        const addedEntries = getAddedEntriesFromFile(file);
        const hunkLineMap = new Map<number, string>();
        for (const hunk of file.hunks) {
          for (const dl of hunk.lines) {
            if (dl.type !== 'del' && dl.newLineNumber !== null) {
              hunkLineMap.set(dl.newLineNumber, dl.content);
            }
          }
        }
        const buildLineLookup = (rawLines: string[] | null) => (ln: number): string | undefined =>
          rawLines ? rawLines[ln - 1] : hunkLineMap.get(ln);

        if (rule.engine === 'structure') {
          if (!compiledRegex && file.status !== 'added' && file.status !== 'renamed') continue;
          const hitsDisallowed =
            Boolean(rule.disallowedPaths?.length) &&
            matchesAnyPathPattern(normPath, rule.disallowedPaths);
          const outsideAllowed =
            Boolean(rule.allowedPaths?.length) &&
            !matchesAnyPathPattern(normPath, rule.allowedPaths);
          if (!hitsDisallowed && !outsideAllowed) continue;

          if (compiledRegex) {
            const fullContent = getFileContentForDryRun(file, req.repoPath, run);
            let matchedEntry: { line: number; snippet: string } | null = null;
            if (fullContent !== null) {
              const rawLines = fullContent.split('\n');
              const getLine = buildLineLookup(rawLines);
              const strippedLines = stripRuleContent(normPath, fullContent).split('\n');
              for (const entry of addedEntries) {
                if (isLineIgnoredInRawLines(getLine, entry.line, rule.id)) continue;
                if (compiledRegex.test(strippedLines[entry.line - 1] ?? '')) {
                  matchedEntry = {
                    line: entry.line,
                    snippet: (rawLines[entry.line - 1] ?? entry.content).trim(),
                  };
                  break;
                }
              }
            } else {
              const getLine = buildLineLookup(null);
              for (const entry of addedEntries) {
                if (isLineIgnoredInRawLines(getLine, entry.line, rule.id)) continue;
                const scan = stripRuleContent(normPath, entry.content);
                if (compiledRegex.test(scan)) {
                  matchedEntry = { line: entry.line, snippet: entry.content.trim() };
                  break;
                }
              }
            }
            if (!matchedEntry) continue;
            allPrMatches.push({
              filePath: normPath,
              line: matchedEntry.line,
              snippet: matchedEntry.snippet,
            });
          } else {
            const fullContent = getFileContentForDryRun(file, req.repoPath, run);
            const rawLines = fullContent !== null ? fullContent.split('\n') : null;
            const getLine = buildLineLookup(rawLines);
            const first = addedEntries[0];
            const checkLine = first?.line ?? 1;
            if (isLineIgnoredInRawLines(getLine, checkLine, rule.id)) continue;
            allPrMatches.push({
              filePath: normPath,
              line: checkLine,
              snippet: first?.content.trim() || normPath,
            });
          }
          continue;
        }

        if (rule.engine === 'ast-regex' && compiledRegex) {
          const fullContent = getFileContentForDryRun(file, req.repoPath, run);
          if (fullContent !== null) {
            const rawLines = fullContent.split('\n');
            const getLine = buildLineLookup(rawLines);
            const stripped = stripRuleContent(normPath, fullContent);
            const strippedLines = stripped.split('\n');
            for (const entry of addedEntries) {
              if (isLineIgnoredInRawLines(getLine, entry.line, rule.id)) continue;
              if (compiledRegex.test(strippedLines[entry.line - 1] ?? '')) {
                allPrMatches.push({
                  filePath: normPath,
                  line: entry.line,
                  snippet: (rawLines[entry.line - 1] ?? entry.content).trim(),
                });
              }
            }
          } else {
            const getLine = buildLineLookup(null);
            for (const entry of addedEntries) {
              if (isLineIgnoredInRawLines(getLine, entry.line, rule.id)) continue;
              const scan = stripRuleContent(normPath, entry.content);
              if (compiledRegex.test(scan)) {
                allPrMatches.push({
                  filePath: normPath,
                  line: entry.line,
                  snippet: entry.content.trim(),
                });
              }
            }
          }
          continue;
        }

        if (rule.engine === 'ast-grep' && rule.pattern) {
          if (!isSupportedAstGrepFile(normPath)) continue;
          const fileLang = inferAstGrepLanguageKey(rule.astGrepLanguage, normPath);
          const fullContent = getFileContentForDryRun(file, req.repoPath, run);
          const addedLineSet = new Set(addedEntries.map((e) => e.line));

          if (fullContent !== null) {
            const rawLines = fullContent.split('\n');
            const getLine = buildLineLookup(rawLines);
            project?.addSnapshot(normPath, fullContent);
            const matches = matchAstGrepDetailed(fullContent, rule.pattern, fileLang, rule.fixPattern,
              () => incomplete.add(normPath), undefined, project, normPath);
            let fileHits = 0;
            for (const m of matches) {
              if (fileHits >= MAX_DRY_RUN_AST_GREP_MATCHES_PER_FILE) break;
              const line = astAnchor(m, addedLineSet, file.status === 'added');
              if (line === null || isLineIgnoredInRawLines(getLine, line, rule.id)) continue;
              if (m.focusLine && isLineIgnoredInRawLines(getLine, m.startLine, rule.id)) continue;
              const snippet =
                m.text
                  .trim()
                  .split('\n')
                  .map((l) => l.trim())
                  .find((l) => l.length > 0) ?? (rawLines[m.startLine - 1] ?? '').trim();
              let verifiedReplacement: string | undefined;
              if (rule.fixPattern && m.replacement !== undefined && allPrMatches.length < 25) {
                try {
                  if (project?.verify(normPath, m.startIndex, m.endIndex, m.replacement)) {
                    verifiedReplacement = m.replacement;
                  }
                } catch {
                  incomplete.add(normPath);
                }
              }
              allPrMatches.push({
                filePath: normPath,
                line,
                snippet: snippet.slice(0, 240),
                ...(rule.fixPattern ? { fixVerified: verifiedReplacement !== undefined, verifiedReplacement } : {}),
              });
              fileHits++;
            }
          } else if (addedEntries.length > 0) {
            incomplete.add(normPath);
            const getLine = buildLineLookup(null);
            let fileHits = 0;
            for (const hunk of file.hunks) {
              if (fileHits >= MAX_DRY_RUN_AST_GREP_MATCHES_PER_FILE) break;
              const hunkLines: Array<{ line: number; content: string; isAdd: boolean }> = [];
              for (const dl of hunk.lines) {
                if (dl.type !== 'del' && dl.newLineNumber !== null) {
                  hunkLines.push({
                    line: dl.newLineNumber,
                    content: dl.content,
                    isAdd: dl.type === 'add',
                  });
                }
              }
              if (hunkLines.length === 0) continue;
              const hunkText = hunkLines.map((l) => l.content).join('\n');
              const matches = matchAstGrepInContent(
                hunkText,
                rule.pattern,
                fileLang,
                rule.fixPattern,
              );
              for (const m of matches) {
                if (fileHits >= MAX_DRY_RUN_AST_GREP_MATCHES_PER_FILE) break;
                const startIdx = Math.max(0, m.startLine - 1);
                const offset = hunkLines[0].line - 1;
                const mappedLine = astAnchor({
                  ...m, startLine: m.startLine + offset, endLine: m.endLine + offset,
                  focusLine: m.focusLine && m.focusLine + offset,
                }, addedLineSet, file.status === 'added');
                if (mappedLine === null) continue;
                if (m.focusLine && isLineIgnoredInRawLines(getLine, m.startLine + offset, rule.id)) continue;
                if (isLineIgnoredInRawLines(getLine, mappedLine, rule.id)) continue;
                const snippet =
                  m.text
                    .trim()
                    .split('\n')
                    .map((l) => l.trim())
                    .find((l) => l.length > 0) ?? (hunkLines[startIdx]?.content ?? '').trim();
                allPrMatches.push({
                  filePath: normPath,
                  line: mappedLine,
                  snippet: snippet.slice(0, 240),
                });
                fileHits++;
              }
            }
          }
          continue;
        }

        if (rule.engine === 'ai-scoped') {
          const getLine = buildLineLookup(null);
          const triggers = (rule.triggers ?? []).map((t) => t.trim().toLowerCase()).filter(Boolean);
          if (triggers.length > 0) {
            for (const entry of addedEntries) {
              if (isLineIgnoredInRawLines(getLine, entry.line, rule.id)) continue;
              const lower = entry.content.toLowerCase();
              if (triggers.some((t) => lower.includes(t))) {
                allPrMatches.push({
                  filePath: normPath,
                  line: entry.line,
                  snippet: entry.content.trim(),
                });
              }
            }
          } else if (addedEntries.length > 0) {
            const firstNonIgnored = addedEntries.find(
              (entry) => !isLineIgnoredInRawLines(getLine, entry.line, rule.id),
            );
            if (firstNonIgnored) {
              allPrMatches.push({
                filePath: normPath,
                line: firstNonIgnored.line,
                snippet: firstNonIgnored.content.trim() || normPath,
              });
            }
          }
        }
      }
    }
    project?.dispose();
  }

  const warnings: string[] = [];
  if (incomplete.size) warnings.push(`Không kiểm tra đầy đủ ${incomplete.size} file. Kết quả có thể thiếu ngữ cảnh.`);
  if (isBuiltInNonPatternEngine) {
    warnings.push(
      `Rule engine "${rule.engine}" runs via the dedicated TypeScript AST / Repo DNA / Consistency analyzer during full PR scans (pattern dry-run is not applicable).`,
    );
  }
  if (!regexSafe && regexWarning) {
    warnings.push(regexWarning);
  }
  const failedMustNotMatch = testResults.filter((r) => r.kind === 'must-not-match' && !r.passed);
  if (regexSafe && failedMustNotMatch.length > 0) {
    warnings.push(
      `Rule matched ${failedMustNotMatch.length} must-not-match (good) sample(s) — high false-positive risk!`,
    );
  }
  const failedMustMatch = testResults.filter((r) => r.kind === 'must-match' && !r.passed);
  if (regexSafe && failedMustMatch.length > 0) {
    warnings.push(`Rule failed to match ${failedMustMatch.length} must-match (bad) sample(s).`);
  }
  if (allPrMatches.length > 20) {
    warnings.push(
      `Noisy rule alert: matched ${allPrMatches.length} places in this PR (> 20). Consider narrowing globs, adding excludeGlobs, or starting in shadow mode.`,
    );
  }

  return {
    regexSafe,
    ...(regexWarning ? { regexWarning } : {}),
    testResults,
    prMatchCount: allPrMatches.length,
    prMatches: allPrMatches.slice(0, 25),
    ...(warnings.length > 0 ? { warning: warnings.join(' ') } : {}),
  };
}

/** Re-evaluate the current draft, never trust an earlier editor preview. */
export function sampleValidationError(rule: ReviewRule): string | undefined {
  if (rule.engine !== 'ast-grep' && rule.engine !== 'ast-regex') return;
  const result = dryRunRule({ repoPath: '', rule });
  if (!result.regexSafe) return result.regexWarning ?? 'Pattern không hợp lệ.';
  const kinds = new Set(result.testResults.map(test => test.kind));
  if (kinds.size < 2) return 'Cần cả mẫu vi phạm và mẫu hợp lệ trước khi bật rule.';
  const failures = result.testResults.filter(test => !test.passed);
  if (failures.length) return `${failures.length} mẫu chưa đạt. Chạy Dry Run để kiểm tra trước khi bật rule.`;
}
