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
  stripTsCommentsAndStrings,
} from '../analyzer/angular-ast-rules.js';
import {
  inferAstGrepLanguageKey,
  matchAstGrepInContent,
  validateAstGrepPattern,
} from '../analyzer/ast-grep-runner.js';
import { matchesRuleGlobs } from './loader.js';

const OVERLY_BROAD_PATTERNS = new Set([
  '.*',
  '.+',
  '^.*$',
  '^.+$',
  '^.$',
  '.',
  '\\w+',
  '\\w*',
  '^\\w+$',
  '\\S+',
  '\\s*',
  '[\\s\\S]+',
  '[\\s\\S]*',
]);

const MAX_DRY_RUN_AST_GREP_MATCHES_PER_FILE = 8;

interface GroupFrame {
  hasQuantifier: boolean;
  hasAlternation: boolean;
  branches: string[];
  currentBranch: string;
}

function readQuantifierAt(pattern: string, idx: number): { isRepeating: boolean; nextIdx: number } | null {
  const ch = pattern[idx];
  if (ch === '*' || ch === '+') {
    const lazy = pattern[idx + 1] === '?' ? 1 : 0;
    return { isRepeating: true, nextIdx: idx + 1 + lazy };
  }
  if (ch === '?') {
    const lazy = pattern[idx + 1] === '?' ? 1 : 0;
    return { isRepeating: false, nextIdx: idx + 1 + lazy };
  }
  if (ch === '{') {
    const m = pattern.slice(idx).match(/^\{(\d+)(?:,(\d*))?\}(\??)/);
    if (m) {
      const min = Number(m[1]);
      const maxStr = m[2];
      const isRepeating = maxStr === '' || (maxStr !== undefined ? Number(maxStr) > 1 : min > 1);
      return { isRepeating, nextIdx: idx + m[0].length };
    }
  }
  return null;
}

function branchesOverlap(branches: string[]): boolean {
  const cleaned = branches.map((b) => b.trim()).filter((b) => b.length > 0);
  if (cleaned.length < 2) return false;

  const wildcardTokens = new Set(['.', '\\w', '\\d', '\\s', '\\S', '\\W', '\\D']);
  let wildcardBranches = 0;

  for (let i = 0; i < cleaned.length; i++) {
    const a = cleaned[i];
    if (wildcardTokens.has(a) || a.includes('.*') || a.includes('.+')) {
      wildcardBranches++;
    }
    for (let j = i + 1; j < cleaned.length; j++) {
      const b = cleaned[j];
      if (a === b) return true;
      // Prefix overlap e.g. (a|aa)+ or (ab|a)+
      if (a.startsWith(b) || b.startsWith(a)) return true;
      // Broad character class overlap e.g. (\w|\d)+
      if (
        (a === '\\w' && b === '\\d') ||
        (a === '\\d' && b === '\\w') ||
        (a === '.' || b === '.')
      ) {
        return true;
      }
    }
  }
  return wildcardBranches >= 2;
}

function detectCatastrophicBacktracking(pattern: string): string | null {
  const stack: GroupFrame[] = [
    { hasQuantifier: false, hasAlternation: false, branches: [], currentBranch: '' },
  ];

  let inCharClass = false;
  let i = 0;
  let justClosedGroup: GroupFrame | null = null;

  while (i < pattern.length) {
    const ch = pattern[i];

    // Escaped sequence
    if (ch === '\\') {
      const esc = pattern.slice(i, i + 2);
      if (!inCharClass) {
        stack[stack.length - 1].currentBranch += esc;
      }
      justClosedGroup = null;
      i += 2;
      continue;
    }

    if (inCharClass) {
      if (ch === ']') {
        inCharClass = false;
      }
      i++;
      continue;
    }

    if (ch === '[') {
      inCharClass = true;
      justClosedGroup = null;
      stack[stack.length - 1].currentBranch += '[';
      i++;
      continue;
    }

    if (ch === '(') {
      let advance = 1;
      // Skip non-capturing / lookahead / named capture group prefixes: (?:, (?=, (?!, (?<=, (?<!, (?<name>
      if (pattern[i + 1] === '?') {
        const prefix = pattern.slice(i, i + 4);
        if (prefix.startsWith('(?<=') || prefix.startsWith('(?<!')) {
          advance = 4;
        } else if (pattern[i + 2] === '<') {
          const closeAngle = pattern.indexOf('>', i + 3);
          if (closeAngle !== -1) {
            advance = closeAngle - i + 1;
          }
        } else if (
          prefix.startsWith('(?:') ||
          prefix.startsWith('(?=') ||
          prefix.startsWith('(?!')
        ) {
          advance = 3;
        }
      }
      stack.push({ hasQuantifier: false, hasAlternation: false, branches: [], currentBranch: '' });
      justClosedGroup = null;
      i += advance;
      continue;
    }

    if (ch === '|') {
      const top = stack[stack.length - 1];
      top.hasAlternation = true;
      top.branches.push(top.currentBranch);
      top.currentBranch = '';
      justClosedGroup = null;
      i++;
      continue;
    }

    if (ch === ')') {
      if (stack.length > 1) {
        const closed = stack.pop()!;
        closed.branches.push(closed.currentBranch);
        // Propagate inner quantifier presence upward
        if (closed.hasQuantifier) {
          stack[stack.length - 1].hasQuantifier = true;
        }
        justClosedGroup = closed;
      }
      i++;
      continue;
    }

    const quant = readQuantifierAt(pattern, i);
    if (quant) {
      if (quant.isRepeating) {
        if (justClosedGroup) {
          if (justClosedGroup.hasQuantifier) {
            return 'Nested quantifiers detected (catastrophic backtracking / ReDoS risk), e.g. (\\w+)+ or (.*)+.';
          }
          if (justClosedGroup.hasAlternation && branchesOverlap(justClosedGroup.branches)) {
            return 'Overlapping alternation inside a repeated group detected (ReDoS risk), e.g. (a|aa)+.';
          }
        }
        stack[stack.length - 1].hasQuantifier = true;
      }
      justClosedGroup = null;
      i = quant.nextIdx;
      continue;
    }

    stack[stack.length - 1].currentBranch += ch;
    justClosedGroup = null;
    i++;
  }

  // Detect quantified backreferences e.g. (\w+)\1+ and adjacent overlapping unbounded wildcards e.g. .*.*foo or \w+\w+x
  if (/\\[1-9](?:[+*]|\{\s*\d+\s*,\s*\d*\s*\})/.test(pattern)) {
    return 'Quantified backreference detected (catastrophic backtracking / ReDoS risk).';
  }
  if (/(?:^|[^\\])(?:\.[+*]\??\.[+*]|\\w[+*]\??\\w[+*]|\\d[+*]\??\\d[+*]|\\s[+*]\??\\s[+*]|\\S[+*]\??\\S[+*])/.test(pattern)) {
    return 'Adjacent overlapping unbounded quantifiers detected (polynomial ReDoS risk), e.g. .*.* or \\w+\\w+.';
  }

  return null;
}

export function checkRegexSafety(pattern: string): { safe: boolean; warning?: string } {
  const trimmed = (pattern ?? '').trim();
  if (!trimmed) {
    return { safe: false, warning: 'Regex pattern is empty.' };
  }

  let compiled: RegExp;
  try {
    compiled = new RegExp(trimmed);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { safe: false, warning: `Invalid RegExp syntax: ${msg}` };
  }

  if (OVERLY_BROAD_PATTERNS.has(trimmed)) {
    return {
      safe: false,
      warning: `Pattern \`${trimmed}\` is overly broad and would match almost every line.`,
    };
  }

  if (compiled.test('')) {
    return {
      safe: false,
      warning: 'Pattern matches empty strings and would cause excessive false positives.',
    };
  }

  const redosWarning = detectCatastrophicBacktracking(trimmed);
  if (redosWarning) {
    return { safe: false, warning: redosWarning };
  }

  return { safe: true };
}

function isNonTsOnlyRule(globs: string[]): boolean {
  if (!globs || globs.length === 0) return false;
  const positives = globs.filter((g) => !g.startsWith('!'));
  if (positives.length === 0) return false;
  return positives.every((g) => /\.(html|scss|css|sass|json|md)$/i.test(g));
}

function stripSampleForRule(sample: string, rule: ReviewRule): string {
  if (isNonTsOnlyRule(rule.globs)) {
    return sample
      .replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\r\n]/g, ' '))
      .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\r\n]/g, ' '))
      .replace(/\/\/[^\r\n]*/g, (m) => ' '.repeat(m.length));
  }
  return stripTsCommentsAndStrings(sample);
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
  }
  return 'typescript';
}

function rangeOverlapsLineSet(startLine: number, endLine: number, lineSet: Set<number>): boolean {
  for (let ln = startLine; ln <= endLine; ln++) {
    if (lineSet.has(ln)) return true;
  }
  return false;
}

function testRuleAgainstSample(
  sample: string,
  rule: ReviewRule,
  regex: RegExp | null,
): { matched: boolean; matchedSnippet?: string } {
  if (rule.engine === 'ast-grep') {
    if (!rule.pattern?.trim()) {
      return { matched: false };
    }
    const matches = matchAstGrepInContent(
      sample,
      rule.pattern,
      inferRuleAstGrepLanguage(rule),
      rule.fixPattern,
    );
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
      const rawLines = sample.split('\n');
      const strippedLines = stripped.split('\n');
      for (let i = 0; i < strippedLines.length; i++) {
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
    const rawLines = sample.split('\n');
    const strippedLines = stripped.split('\n');
    for (let i = 0; i < strippedLines.length; i++) {
      if (regex.test(strippedLines[i] ?? '')) {
        return { matched: true, matchedSnippet: (rawLines[i] ?? '').trim() };
      }
    }
    return { matched: false };
  }

  if (rule.engine === 'ai-scoped' && rule.triggers && rule.triggers.length > 0) {
    const rawLines = sample.split('\n');
    for (const rawLine of rawLines) {
      const lowerLine = rawLine.toLowerCase();
      if (rule.triggers.some((t) => t.trim().length > 0 && lowerLine.includes(t.toLowerCase()))) {
        return { matched: true, matchedSnippet: rawLine.trim() };
      }
    }
    return { matched: false };
  }

  return { matched: false };
}

function getFileContentForDryRun(file: ParsedFileDiff, repoPath: string): string | null {
  if (typeof file.newContent === 'string') {
    return file.newContent;
  }
  if (repoPath) {
    try {
      const repoReal = fs.realpathSync(repoPath);
      const abs = path.resolve(repoReal, file.path);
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

  const patternEngineFailed =
    !regexSafe && (rule.engine === 'ast-regex' || rule.engine === 'ast-grep');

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
      passed: !res.matched,
      ...(res.matchedSnippet ? { matchedSnippet: res.matchedSnippet } : {}),
    });
  }

  // 2. Dry-run against non-noise files in the active PR run
  const allPrMatches: DryRunRuleMatch[] = [];

  if (run && run.units && !patternEngineFailed) {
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

        if (rule.engine === 'structure') {
          const hitsDisallowed =
            Boolean(rule.disallowedPaths?.length) &&
            matchesAnyPathPattern(normPath, rule.disallowedPaths);
          const outsideAllowed =
            Boolean(rule.allowedPaths?.length) &&
            !matchesAnyPathPattern(normPath, rule.allowedPaths);
          if (!hitsDisallowed && !outsideAllowed) continue;

          if (compiledRegex) {
            const fullContent = getFileContentForDryRun(file, req.repoPath);
            let matchedEntry: { line: number; snippet: string } | null = null;
            if (fullContent !== null) {
              const rawLines = fullContent.split('\n');
              const strippedLines = (
                normPath.endsWith('.ts') || normPath.endsWith('.js')
                  ? stripTsCommentsAndStrings(fullContent)
                  : fullContent
              ).split('\n');
              for (const entry of addedEntries) {
                if (compiledRegex.test(strippedLines[entry.line - 1] ?? '')) {
                  matchedEntry = {
                    line: entry.line,
                    snippet: (rawLines[entry.line - 1] ?? entry.content).trim(),
                  };
                  break;
                }
              }
            } else {
              for (const entry of addedEntries) {
                const scan =
                  normPath.endsWith('.ts') || normPath.endsWith('.js')
                    ? stripTsCommentsAndStrings(entry.content)
                    : entry.content;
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
            const first = addedEntries[0];
            allPrMatches.push({
              filePath: normPath,
              line: first?.line ?? 1,
              snippet: first?.content.trim() || normPath,
            });
          }
          continue;
        }

        if (rule.engine === 'ast-regex' && compiledRegex) {
          const fullContent = getFileContentForDryRun(file, req.repoPath);
          if (fullContent !== null) {
            const rawLines = fullContent.split('\n');
            const stripped =
              normPath.endsWith('.ts') || normPath.endsWith('.js')
                ? stripTsCommentsAndStrings(fullContent)
                : fullContent
                    .replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\r\n]/g, ' '))
                    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\r\n]/g, ' '))
                    .replace(/\/\/[^\r\n]*/g, (m) => ' '.repeat(m.length));
            const strippedLines = stripped.split('\n');
            for (const entry of addedEntries) {
              if (compiledRegex.test(strippedLines[entry.line - 1] ?? '')) {
                allPrMatches.push({
                  filePath: normPath,
                  line: entry.line,
                  snippet: (rawLines[entry.line - 1] ?? entry.content).trim(),
                });
              }
            }
          } else {
            for (const entry of addedEntries) {
              const scan =
                normPath.endsWith('.ts') || normPath.endsWith('.js')
                  ? stripTsCommentsAndStrings(entry.content)
                  : entry.content;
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
          const fileLang = inferAstGrepLanguageKey(rule.astGrepLanguage, normPath);
          const fullContent = getFileContentForDryRun(file, req.repoPath);
          const addedLineSet = new Set(addedEntries.map((e) => e.line));

          if (fullContent !== null) {
            const rawLines = fullContent.split('\n');
            const matches = matchAstGrepInContent(
              fullContent,
              rule.pattern,
              fileLang,
              rule.fixPattern,
            );
            let fileHits = 0;
            for (const m of matches) {
              if (fileHits >= MAX_DRY_RUN_AST_GREP_MATCHES_PER_FILE) break;
              const overlaps =
                file.status === 'added' ||
                rangeOverlapsLineSet(m.startLine, m.endLine, addedLineSet);
              if (!overlaps) continue;
              const snippet =
                m.text
                  .trim()
                  .split('\n')
                  .map((l) => l.trim())
                  .find((l) => l.length > 0) ?? (rawLines[m.startLine - 1] ?? '').trim();
              allPrMatches.push({
                filePath: normPath,
                line: m.startLine,
                snippet: snippet.slice(0, 240),
              });
              fileHits++;
            }
          } else if (addedEntries.length > 0) {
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
                const endIdx = Math.min(hunkLines.length - 1, m.endLine - 1);
                let touchesAdd = file.status === 'added';
                for (let idx = startIdx; idx <= endIdx; idx++) {
                  if (hunkLines[idx]?.isAdd) {
                    touchesAdd = true;
                    break;
                  }
                }
                if (!touchesAdd) continue;
                const mappedLine = hunkLines[startIdx]?.line ?? 1;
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
          const triggers = (rule.triggers ?? []).map((t) => t.trim().toLowerCase()).filter(Boolean);
          if (triggers.length > 0) {
            for (const entry of addedEntries) {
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
            allPrMatches.push({
              filePath: normPath,
              line: addedEntries[0].line,
              snippet: addedEntries[0].content.trim() || normPath,
            });
          }
        }
      }
    }
  }

  const warnings: string[] = [];
  if (isBuiltInNonPatternEngine) {
    warnings.push(
      `Rule engine "${rule.engine}" runs via the dedicated TypeScript AST / Repo DNA / Consistency analyzer during full PR scans (pattern dry-run is not applicable).`,
    );
  }
  if (!regexSafe && regexWarning) {
    warnings.push(regexWarning);
  }
  const failedMustNotMatch = testResults.filter((r) => r.kind === 'must-not-match' && !r.passed);
  if (failedMustNotMatch.length > 0) {
    warnings.push(
      `Rule matched ${failedMustNotMatch.length} must-not-match (good) sample(s) — high false-positive risk!`,
    );
  }
  const failedMustMatch = testResults.filter((r) => r.kind === 'must-match' && !r.passed);
  if (failedMustMatch.length > 0) {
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
