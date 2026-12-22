import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Minimatch } from 'minimatch';
import {
  DEFAULT_REVIEW_RULES,
  type FalsePositiveSuppression,
  type Finding,
  type ParsedFileDiff,
  type ReviewRule
} from '@prism/shared';
import {
  compileRuleHeuristically,
  extractForbiddenBacktickToken,
  isBacktickTokenExplicitlyForbidden
} from '../ai/rule-compiler.js';

const LEGACY_ALERT_CONFIRM_REGEX = '\\b(window\\.)?(alert|confirm|prompt)\\s*\\(';
const SAFE_ALERT_CONFIRM_REGEX = '(?<!\\.)\\b(?:window\\.)?(alert|confirm|prompt)\\s*\\(';
const SINGLE_WORD_BOUNDARY_TOKEN_RE = /^\\b([a-zA-Z0-9_$.\\-]+)\\b$/;

function stripImportedSourceSuffix(description: string): string {
  return description.replace(/\s*\(Imported from [^)]+\)\s*$/i, '').trim();
}

function unescapeSimpleRegexToken(raw: string): string {
  return raw.replace(/\\([.*+?^${}()|[\]\\-])/g, '$1');
}

function escapeRegexLiteral(token: string): string {
  return token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Self-heals legacy `imported-*` rules persisted in `.review-rules/rules.json` by older
 * heuristic compilers before clause-local backtick guards and NgModule exception guards existed:
 * 1. Inverted `\bAllowedToken\b` regexes (e.g. `\bMessageConstant\b`, `\bParamsDto\b`,
 *    `\bApiService\.handleSuccess\b`, `\bAppForm\b`) are repaired to the actually forbidden token
 *    (e.g. `\bRuntimeException\b`) or safely downgraded to `ai-scoped`.
 * 2. Legacy `\b(window\.)?(alert|confirm|prompt)\s*\(` regexes are tightened with `(?<!\.)` so
 *    wrapper calls like `SharedConfirmService.confirm(...)` are never flagged.
 * 3. Legacy NgModule `standalone: false` rules miscompiled as `structure` with parenthetical
 *    example folders in `allowedPaths` are repaired into `ast-regex` + `excludeGlobs`.
 */
export function sanitizeLegacyImportedRule(rule: ReviewRule): ReviewRule {
  if (!rule || typeof rule.id !== 'string' || !rule.id.startsWith('imported-')) {
    return rule;
  }

  const description = typeof rule.description === 'string' ? rule.description : '';
  const directive = stripImportedSourceSuffix(description);
  if (!directive) return rule;

  // 1. Tighten legacy alert/confirm/prompt regex so service.confirm(...) is never flagged
  if (rule.engine === 'ast-regex' && rule.pattern === LEGACY_ALERT_CONFIRM_REGEX) {
    return {
      ...rule,
      pattern: SAFE_ALERT_CONFIRM_REGEX
    };
  }

  // 2. Repair legacy inverted single-token backtick regexes (e.g. \bMessageConstant\b)
  if (rule.engine === 'ast-regex' && typeof rule.pattern === 'string') {
    const tokenMatch = rule.pattern.trim().match(SINGLE_WORD_BOUNDARY_TOKEN_RE);
    if (tokenMatch?.[1]) {
      const token = unescapeSimpleRegexToken(tokenMatch[1]);
      const escapedForBacktickCheck = escapeRegexLiteral(token);
      const tokenAppearsInBackticks = new RegExp(`\`[^\`]*${escapedForBacktickCheck}[^\`]*\``).test(
        directive
      );
      const hasLegacyHeuristicBadExample =
        typeof rule.badExample === 'string' &&
        rule.badExample.startsWith('// Violates rule\n');

      if (
        (tokenAppearsInBackticks || hasLegacyHeuristicBadExample) &&
        !isBacktickTokenExplicitlyForbidden(token, directive)
      ) {
        const replacementToken = extractForbiddenBacktickToken(directive);
        if (replacementToken && replacementToken.toLowerCase() !== token.toLowerCase()) {
          const nextPattern = `\\b${escapeRegexLiteral(replacementToken)}\\b`;
          const nextBadExample = `// Violates rule\n${replacementToken}(...)`;
          return {
            ...rule,
            pattern: nextPattern,
            badExample: hasLegacyHeuristicBadExample ? nextBadExample : rule.badExample,
            mustMatch: hasLegacyHeuristicBadExample ? [nextBadExample] : rule.mustMatch
          };
        }

        const {
          pattern: _droppedPattern,
          badExample: _droppedBad,
          mustMatch: _droppedMustMatch,
          mustNotMatch: _droppedMustNotMatch,
          ...rest
        } = rule;
        return {
          ...rest,
          engine: 'ai-scoped',
          category: rule.category === 'ast' ? 'ai-logic' : rule.category,
          promptInstruction: rule.promptInstruction || directive
        };
      }
    }
  }

  // 3. Repair legacy NgModule `standalone: false` miscompiled into `structure` + blanket `allowedPaths`
  if (
    rule.engine === 'structure' &&
    /\bstandalone\s*:\s*false\b/i.test(directive) &&
    /\b(ngmodule|standalone)\b/i.test(directive)
  ) {
    const recompiled = compileRuleHeuristically({
      repoPath: '.',
      naturalLanguage: directive,
      provider: 'heuristic'
    }).rule;
    if (recompiled.engine === 'ast-regex' && recompiled.pattern) {
      const scopedDirs = (rule.globs ?? [])
        .filter((g) => !g.startsWith('!') && g.endsWith('/**'))
        .map((g) => `${g}/*.component.ts`);
      const nextGlobs =
        scopedDirs.length > 0
          ? [...scopedDirs, '!**/*.spec.ts']
          : recompiled.globs;
      const { allowedPaths: _a, disallowedPaths: _d, ...rest } = rule;
      return {
        ...rest,
        engine: 'ast-regex',
        category: recompiled.category,
        pattern: recompiled.pattern,
        globs: nextGlobs,
        excludeGlobs: recompiled.excludeGlobs ?? rule.excludeGlobs,
        goodExample: recompiled.goodExample,
        badExample: recompiled.badExample,
        mustMatch: recompiled.mustMatch,
        mustNotMatch: recompiled.mustNotMatch
      };
    }
  }

  return rule;
}

const loaderMinimatchCache = new Map<string, Minimatch>();

function getLoaderMinimatch(pattern: string): Minimatch {
  let mm = loaderMinimatchCache.get(pattern);
  if (!mm) {
    mm = new Minimatch(pattern, { dot: true, matchBase: !pattern.includes('/') });
    if (loaderMinimatchCache.size > 512) {
      loaderMinimatchCache.clear();
    }
    loaderMinimatchCache.set(pattern, mm);
  }
  return mm;
}

const RULES_DIR_NAME = '.review-rules';
const RULES_FILE_NAME = 'rules.json';
const SUPPRESSIONS_FILE_NAME = 'suppressions.json';

function createLoaderValidationError(message: string): Error & { statusCode: number } {
  const err = new Error(message) as Error & { statusCode: number };
  err.statusCode = 400;
  return err;
}

function assertSafeReviewRulesFileSync(repoPath: string, fileName: string): string {
  if (!repoPath || typeof repoPath !== 'string' || !repoPath.trim() || repoPath.includes('\0')) {
    throw createLoaderValidationError('Invalid repository path for .review-rules access.');
  }
  let repoReal: string;
  try {
    repoReal = fs.realpathSync(path.resolve(repoPath));
  } catch {
    throw createLoaderValidationError(`Repository path does not exist: "${repoPath}".`);
  }

  const rulesDir = path.join(repoReal, RULES_DIR_NAME);
  // Use lstatSync (NOT existsSync!) so dangling symlinks `.review-rules -> /nonexistent` are caught cleanly!
  try {
    const dirStat = fs.lstatSync(rulesDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      throw createLoaderValidationError(
        `Refusing to use symlink or non-directory at "${rulesDir}".`
      );
    }
    const rulesDirReal = fs.realpathSync(rulesDir);
    const relDir = path.relative(repoReal, rulesDirReal);
    if (!relDir || relDir === '..' || relDir.startsWith(`..${path.sep}`) || path.isAbsolute(relDir)) {
      throw createLoaderValidationError(
        `Refusing to access .review-rules outside repository root.`
      );
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code !== 'ENOENT') {
      throw err;
    }
  }

  const targetPath = path.join(rulesDir, fileName);
  try {
    const fileStat = fs.lstatSync(targetPath);
    if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
      throw createLoaderValidationError(
        `Refusing to use symlink or non-file at "${targetPath}".`
      );
    }
    const targetReal = fs.realpathSync(targetPath);
    const relFile = path.relative(repoReal, targetReal);
    if (!relFile || relFile === '..' || relFile.startsWith(`..${path.sep}`) || path.isAbsolute(relFile)) {
      throw createLoaderValidationError(
        `Refusing to access "${fileName}" outside repository root.`
      );
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code !== 'ENOENT') {
      throw err;
    }
  }

  return targetPath;
}

function getRulesDir(repoPath: string): string {
  return path.join(path.resolve(repoPath), RULES_DIR_NAME);
}

function getRulesFilePath(repoPath: string): string {
  return assertSafeReviewRulesFileSync(repoPath, RULES_FILE_NAME);
}

function getSuppressionsFilePath(repoPath: string): string {
  return assertSafeReviewRulesFileSync(repoPath, SUPPRESSIONS_FILE_NAME);
}

function readJsonFileSafe<T>(filePath: string): T | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf8');
    if (!raw.trim()) return null;
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function writeJsonFile(filePath: string, data: unknown): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`
  );
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2) + '\n', 'utf8');
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

export function matchesGlobs(filePath: string, globs: string[]): boolean {
  if (!globs || globs.length === 0) return true;
  const normalized = filePath.replace(/\\/g, '/').replace(/^\.\//, '');

  const positives: string[] = [];
  const negatives: string[] = [];
  for (const g of globs) {
    if (g.startsWith('!')) {
      negatives.push(g.slice(1));
    } else {
      positives.push(g);
    }
  }

  const matchedPositive =
    positives.length === 0 ||
    positives.some((pattern) => getLoaderMinimatch(pattern).match(normalized));

  if (!matchedPositive) return false;

  const matchedNegative = negatives.some((pattern) => getLoaderMinimatch(pattern).match(normalized));

  return !matchedNegative;
}

function matchesSinglePathOrGlob(normalizedPath: string, rawPattern: string): boolean {
  const cleaned = rawPattern.trim().replace(/^!/, '').replace(/\\/g, '/').replace(/^\.\//, '');
  if (!cleaned) return false;
  if (cleaned === '*' || cleaned === '**/*' || cleaned === '**') return true;
  if (cleaned === normalizedPath) return true;
  const trimmedDir = cleaned.replace(/\/\*\*$/, '').replace(/\/+$/, '');
  if (
    trimmedDir.length > 0 &&
    !/[*?[\]{}]/.test(trimmedDir) &&
    (normalizedPath === trimmedDir || normalizedPath.startsWith(`${trimmedDir}/`))
  ) {
    return true;
  }
  return getLoaderMinimatch(cleaned).match(normalizedPath);
}

export function matchesRuleGlobs(
  filePath: string,
  globs: string[],
  excludeGlobs?: string[]
): boolean {
  if (!matchesGlobs(filePath, globs)) return false;
  if (!excludeGlobs || excludeGlobs.length === 0) return true;

  const normalized = filePath.replace(/\\/g, '/').replace(/^\.\//, '');
  for (const excl of excludeGlobs) {
    if (matchesSinglePathOrGlob(normalized, excl)) {
      return false;
    }
  }
  return true;
}

export function loadCustomRules(repoPath: string): ReviewRule[] {
  let filePath: string;
  try {
    filePath = getRulesFilePath(repoPath);
  } catch {
    return [];
  }
  const parsed = readJsonFileSafe<ReviewRule[] | { rules?: ReviewRule[] }>(filePath);
  if (!parsed) return [];
  const rawList = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed.rules)
      ? parsed.rules
      : [];
  return rawList.map((r) => (r && typeof r === 'object' ? sanitizeLegacyImportedRule(r) : r));
}

export function loadEffectiveRules(repoPath: string): ReviewRule[] {
  const customRules = loadCustomRules(repoPath);
  const customById = new Map<string, ReviewRule>();
  for (const r of customRules) {
    if (r && typeof r.id === 'string' && r.id.trim().length > 0) {
      customById.set(r.id, r);
    }
  }

  const merged: ReviewRule[] = [];
  const seenIds = new Set<string>();

  for (const builtin of DEFAULT_REVIEW_RULES) {
    const override = customById.get(builtin.id);
    if (override) {
      merged.push({
        ...builtin,
        ...override,
        id: builtin.id,
        source: override.source ?? builtin.source
      });
    } else {
      merged.push({ ...builtin });
    }
    seenIds.add(builtin.id);
  }

  for (const custom of customRules) {
    if (!custom || typeof custom.id !== 'string' || seenIds.has(custom.id)) continue;
    merged.push({
      ...custom,
      source: custom.source ?? 'project'
    });
    seenIds.add(custom.id);
  }

  return merged;
}

export function saveRule(repoPath: string, rule: ReviewRule): ReviewRule[] {
  const existing = loadCustomRules(repoPath);
  const now = new Date().toISOString();
  const normalizedRule: ReviewRule = {
    ...rule,
    createdAt: rule.createdAt ?? now
  };

  const idx = existing.findIndex((r) => r.id === normalizedRule.id);
  if (idx >= 0) {
    existing[idx] = normalizedRule;
  } else {
    existing.push(normalizedRule);
  }

  writeJsonFile(getRulesFilePath(repoPath), existing);
  return loadEffectiveRules(repoPath);
}

export function deleteRule(repoPath: string, ruleId: string): ReviewRule[] {
  const existing = loadCustomRules(repoPath);
  const builtin = DEFAULT_REVIEW_RULES.find((r) => r.id === ruleId);

  if (builtin) {
    const idx = existing.findIndex((r) => r.id === ruleId);
    if (idx >= 0) {
      existing[idx] = { ...builtin, ...existing[idx], enabled: false };
    } else {
      existing.push({ ...builtin, enabled: false });
    }
  } else {
    const filtered = existing.filter((r) => r.id !== ruleId);
    writeJsonFile(getRulesFilePath(repoPath), filtered);
    return loadEffectiveRules(repoPath);
  }

  writeJsonFile(getRulesFilePath(repoPath), existing);
  return loadEffectiveRules(repoPath);
}

export function loadSuppressions(repoPath: string): FalsePositiveSuppression[] {
  let filePath: string;
  try {
    filePath = getSuppressionsFilePath(repoPath);
  } catch {
    return [];
  }
  const parsed = readJsonFileSafe<
    FalsePositiveSuppression[] | { suppressions?: FalsePositiveSuppression[] }
  >(filePath);
  if (!parsed) return [];
  if (Array.isArray(parsed)) return parsed;
  if (Array.isArray(parsed.suppressions)) return parsed.suppressions;
  return [];
}

export type SuppressionInput = Omit<FalsePositiveSuppression, 'id' | 'createdAt'> & {
  id?: string;
  createdAt?: string;
};

function normalizeSnippetForMatch(text: string): string {
  return text.trim().replace(/\s+/g, ' ').toLowerCase();
}

function snippetsMatch(a: string, b: string): boolean {
  const normA = normalizeSnippetForMatch(a);
  const normB = normalizeSnippetForMatch(b);
  if (!normA || !normB) return false;
  if (normA === normB) return true;
  const tightA = normA.replace(/\s+/g, '');
  const tightB = normB.replace(/\s+/g, '');
  const minTight = Math.min(tightA.length, tightB.length);
  if (minTight >= 12) {
    if (normA.includes(normB) || normB.includes(normA)) return true;
    if (tightA === tightB || tightA.includes(tightB) || tightB.includes(tightA)) return true;
  }
  return false;
}

function isWildcardSuppressionRuleId(ruleId: string): boolean {
  const trimmed = ruleId.trim();
  return (
    trimmed === '*' ||
    trimmed === '**' ||
    trimmed === '*/*' ||
    trimmed === '**/*' ||
    /[*?[\]{}]/.test(trimmed)
  );
}

function isCatchAllWildcardFilePattern(pat: string): boolean {
  const p = pat.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (!p) return true;
  // Patterns composed solely of wildcard characters, slashes, and dots (e.g. `*`, `**`, `**/*`, `**/**`, `**/*.*`, `*.*`, `*/**`)
  return /^[*?/.]+$/.test(p);
}

export function saveSuppressionsBatch(
  repoPath: string,
  inputs: SuppressionInput[]
): FalsePositiveSuppression[] {
  // Validate symlink/repo safety upfront so dangling `.review-rules` symlinks fail with 400
  const suppressionsFilePath = getSuppressionsFilePath(repoPath);
  const existing = loadSuppressions(repoPath);
  if (inputs.length === 0) return existing;

  const seen = new Set(
    existing.map(
      (s) =>
        `${s.ruleId}\0${s.scope ?? ''}\0${s.filePattern}\0${s.symbolOrSnippet ? normalizeSnippetForMatch(s.symbolOrSnippet) : ''}`
    )
  );
  let changed = false;

  for (const input of inputs) {
    if (!input || typeof input !== 'object') {
      throw createLoaderValidationError('Suppression payload must be an object.');
    }
    if (typeof input.ruleId !== 'string' || !input.ruleId.trim()) {
      throw createLoaderValidationError('Suppression requires a non-empty string ruleId.');
    }
    const trimmedRuleId = input.ruleId.trim();
    const scope = input.scope;

    if (input.reason !== undefined && typeof input.reason !== 'string') {
      throw createLoaderValidationError('Suppression reason must be a string.');
    }
    if (input.symbolOrSnippet !== undefined && typeof input.symbolOrSnippet !== 'string') {
      throw createLoaderValidationError('Suppression symbolOrSnippet must be a string.');
    }

    const rawFilePattern =
      typeof input.filePattern === 'string'
        ? input.filePattern.replace(/\\/g, '/').replace(/^\.\//, '').trim()
        : '';

    if (scope !== 'repo' && rawFilePattern.length === 0) {
      throw createLoaderValidationError(
        'Suppression requires a non-empty filePattern (or explicit scope="repo" for a specific ruleId).'
      );
    }

    // Reject wildcard ruleId (`*`, `**`, `**/*`, glob characters) unconditionally
    if (isWildcardSuppressionRuleId(trimmedRuleId)) {
      throw createLoaderValidationError(
        `Refusing wildcard ruleId "${trimmedRuleId}" in suppression that could silence multiple rules across the repository.`
      );
    }

    // Reject catch-all wildcard filePattern (e.g., `*`, `**/**`, `**/*.*`, `*.*`, `*/**`) unless explicit scope="repo" for a single specific ruleId
    if (scope !== 'repo' && isCatchAllWildcardFilePattern(rawFilePattern)) {
      throw createLoaderValidationError(
        `Refusing catch-all wildcard filePattern "${rawFilePattern}" in suppression; specify a concrete file/folder or use scope="repo" for a single specific ruleId.`
      );
    }

    if (rawFilePattern.startsWith('!')) {
      throw createLoaderValidationError(
        `Invalid negation filePattern "${rawFilePattern}" in suppression; provide a positive file or folder pattern.`
      );
    }

    const normalizedFilePattern = scope === 'repo' ? '*' : rawFilePattern;
    const normalizedSymbol =
      scope === 'repo' || scope === 'folder' || scope === 'file'
        ? undefined
        : input.symbolOrSnippet?.trim() || undefined;

    if (scope === 'line' && !normalizedSymbol) {
      throw createLoaderValidationError(
        'Line-scoped suppression (scope="line") requires a non-empty symbolOrSnippet or line:<N> anchor.'
      );
    }

    const key = `${trimmedRuleId}\0${scope ?? ''}\0${normalizedFilePattern}\0${normalizedSymbol ? normalizeSnippetForMatch(normalizedSymbol) : ''}`;
    if (seen.has(key)) continue;

    seen.add(key);
    existing.push({
      id: input.id ?? `sup-${crypto.randomBytes(6).toString('hex')}`,
      ruleId: trimmedRuleId,
      filePattern: normalizedFilePattern,
      ...(normalizedSymbol ? { symbolOrSnippet: normalizedSymbol } : {}),
      ...(scope ? { scope } : {}),
      reason: input.reason?.trim() || 'Marked as false positive',
      createdAt: input.createdAt ?? new Date().toISOString()
    });
    changed = true;
  }

  if (changed) {
    writeJsonFile(suppressionsFilePath, existing);
  }
  return existing;
}

export function saveSuppression(
  repoPath: string,
  input: SuppressionInput
): FalsePositiveSuppression[] {
  return saveSuppressionsBatch(repoPath, [input]);
}

export function deleteSuppression(repoPath: string, id: string): FalsePositiveSuppression[] {
  const suppressionsFilePath = getSuppressionsFilePath(repoPath);
  const existing = loadSuppressions(repoPath);
  const filtered = existing.filter((s) => s.id !== id);
  if (filtered.length !== existing.length) {
    writeJsonFile(suppressionsFilePath, filtered);
  }
  return filtered;
}

export function removeMatchingSuppression(
  repoPath: string,
  ruleId: string,
  filePath: string,
  snippet?: string,
  opts?: { suppressionId?: string; scope?: FalsePositiveSuppression['scope'] }
): FalsePositiveSuppression[] {
  const existing = loadSuppressions(repoPath);
  if (existing.length === 0) return existing;

  if (opts?.suppressionId) {
    const filteredById = existing.filter((sup) => sup.id !== opts.suppressionId);
    if (filteredById.length !== existing.length) {
      writeJsonFile(getSuppressionsFilePath(repoPath), filteredById);
    }
    return filteredById;
  }

  const normPath = filePath.replace(/\\/g, '/').replace(/^\.\//, '').trim();
  const normSnippet = snippet ? normalizeSnippetForMatch(snippet) : '';
  const requestedScope = opts?.scope;

  const filtered = existing.filter((sup) => {
    if (sup.ruleId !== ruleId) return true;

    const scope = sup.scope;
    const pattern = sup.filePattern.replace(/\\/g, '/').replace(/^\.\//, '').trim();

    if (requestedScope && scope && scope !== requestedScope) {
      return true;
    }

    if (scope === 'repo') {
      // Never accidentally wipe a team-wide repo suppression during a line/file undo unless explicitly requested
      if (requestedScope !== 'repo' && normPath !== '*' && normPath !== '**' && normPath !== '**/*') {
        return true;
      }
      return !(pattern === '*' || pattern === '**' || pattern === '**/*');
    }

    if (scope === 'folder') {
      if (requestedScope !== 'folder' && normSnippet.length > 0) {
        return true;
      }
      return !matchesSinglePathOrGlob(normPath, pattern);
    }

    if (scope === 'file') {
      if (requestedScope === 'line') return true;
      return !(pattern === normPath || matchesSinglePathOrGlob(normPath, pattern));
    }

    // 'line' or legacy suppression
    const fileMatches = pattern === normPath || matchesSinglePathOrGlob(normPath, pattern);
    if (!fileMatches) return true;

    if (sup.symbolOrSnippet && sup.symbolOrSnippet.trim().length > 0) {
      if (!normSnippet) return true;
      return !snippetsMatch(sup.symbolOrSnippet, snippet ?? '');
    }

    return scope === 'line';
  });

  if (filtered.length !== existing.length) {
    writeJsonFile(getSuppressionsFilePath(repoPath), filtered);
  }
  return filtered;
}

export function isFindingSuppressed(
  finding: Finding,
  suppressions: FalsePositiveSuppression[]
): boolean {
  if (!suppressions || suppressions.length === 0) return false;
  const normPath = finding.filePath.replace(/\\/g, '/').replace(/^\.\//, '');

  for (const sup of suppressions) {
    // Never honor wildcard ruleId entries (`*`, `**`, `**/*`, etc.) — even if committed in `.review-rules/suppressions.json`
    if (typeof sup.ruleId !== 'string' || isWildcardSuppressionRuleId(sup.ruleId)) {
      continue;
    }
    if (sup.ruleId !== finding.ruleId) continue;

    const scope = sup.scope;
    const pattern = (sup.filePattern ?? '').replace(/\\/g, '/').replace(/^\.\//, '').trim();
    if (pattern.startsWith('!')) continue;
    if (scope !== 'repo' && isCatchAllWildcardFilePattern(pattern)) {
      continue;
    }

    // Scope: 'repo' -> suppresses matching ruleId across the entire repository
    if (scope === 'repo') {
      return true;
    }

    // Scope: 'folder' -> matches folder prefix or glob, ignores snippet drift
    if (scope === 'folder') {
      if (matchesSinglePathOrGlob(normPath, pattern)) {
        return true;
      }
      continue;
    }

    // Scope: 'file' -> matches exact filePath (or file glob), ignores snippet drift
    if (scope === 'file') {
      if (pattern === normPath || matchesSinglePathOrGlob(normPath, pattern)) {
        return true;
      }
      continue;
    }

    // Scope: 'line' or legacy default
    const fileMatches =
      pattern === '*' ||
      pattern === '**' ||
      pattern === '**/*' ||
      pattern === normPath ||
      matchesSinglePathOrGlob(normPath, pattern);
    if (!fileMatches) continue;

    const sym = sup.symbolOrSnippet?.trim() ?? '';
    if (!sym) {
      // Never escalate an empty-snippet `scope: 'line'` suppression to file-level!
      if (scope === 'line') {
        continue;
      }
      return true;
    }

    // Support explicit line:<N> anchor when snippet is unavailable
    const lineAnchorMatch = sym.match(/^line:(\d+)$/i);
    if (lineAnchorMatch) {
      if (finding.line === Number(lineAnchorMatch[1])) {
        return true;
      }
      continue;
    }

    // Match ONLY against codeSnippet / evidenceQuote / duplicate newSymbol (never generic title/message!)
    const rawHaystacks = [
      finding.codeSnippet ?? '',
      finding.evidenceQuote ?? '',
      finding.duplicateMatch?.newSymbol ?? ''
    ];
    const symbolMatches = rawHaystacks.some((h) => snippetsMatch(h, sym));
    if (!symbolMatches) continue;

    return true;
  }

  return false;
}

export function applySuppressions(
  findings: Finding[],
  suppressions: FalsePositiveSuppression[]
): Finding[] {
  if (!suppressions || suppressions.length === 0) return findings;
  return findings.filter((f) => !isFindingSuppressed(f, suppressions));
}

function parseIgnoreDirectiveRules(
  lineText: string,
  directive: 'prism-ignore-file' | 'prism-ignore-next-line' | 'prism-ignore-line'
): { matched: boolean; all: boolean; ruleIds: Set<string> } {
  const re = new RegExp(`(?:\\/\\/|\\/\\*|<!--|#)\\s*${directive}(?=$|[\\s:,(\\[])([^\\r\\n]*)`, 'i');
  const m = lineText.match(re);
  if (!m) {
    return { matched: false, all: false, ruleIds: new Set() };
  }

  // Strip HTML/block comment closings and trailing human rationale after " -- "
  const tail = (m[1] ?? '')
    .replace(/-->.*$/, '')
    .replace(/\*\/.*$/, '')
    .replace(/\s+--\s.*$/, '')
    .replace(/^\s*:/, '')
    .trim();

  if (!tail) {
    return { matched: true, all: true, ruleIds: new Set() };
  }

  const tokens = tail
    .split(/[\s,]+/)
    .map((t) => t.trim().replace(/^[(\[]+|[)\]]+$/g, ''))
    .filter((t) => t.length > 0);

  if (tokens.length === 0) {
    return { matched: true, all: false, ruleIds: new Set() };
  }
  if (tokens.includes('*') || tokens.some((t) => t.toLowerCase() === 'all')) {
    return { matched: true, all: true, ruleIds: new Set() };
  }

  return { matched: true, all: false, ruleIds: new Set(tokens) };
}

function directiveMatchesRule(
  parsed: { matched: boolean; all: boolean; ruleIds: Set<string> },
  ruleId: string
): boolean {
  if (!parsed.matched) return false;
  return parsed.all || parsed.ruleIds.has(ruleId);
}

export function isLineIgnoredInRawLines(
  getLine: (line: number) => string | undefined,
  line: number,
  ruleId: string,
): boolean {
  const matches = (n: number, directive: Parameters<typeof parseIgnoreDirectiveRules>[1]) => {
    const text = getLine(n);
    return !!text && /prism-ignore-/i.test(text) &&
      directiveMatchesRule(parseIgnoreDirectiveRules(text, directive), ruleId);
  };
  for (let i = 1; i <= 5; i++) if (matches(i, 'prism-ignore-file')) return true;
  return matches(line, 'prism-ignore-line') || (line > 1 && matches(line - 1, 'prism-ignore-next-line'));
}

function getFileLineLookup(file: ParsedFileDiff): (lineNumber: number) => string | undefined {
  if (typeof file.newContent === 'string') {
    const lines = file.newContent.split('\n');
    return (ln: number) => (ln >= 1 && ln <= lines.length ? lines[ln - 1] : undefined);
  }
  const map = new Map<number, string>();
  for (const hunk of file.hunks) {
    for (const dl of hunk.lines) {
      if (dl.newLineNumber !== null) {
        map.set(dl.newLineNumber, dl.content);
      }
    }
  }
  return (ln: number) => map.get(ln);
}

export function stripInlineIgnoredFindings(
  findings: Finding[],
  filesByPath: Map<string, ParsedFileDiff>
): Finding[] {
  if (findings.length === 0 || filesByPath.size === 0) return findings;

  // Build normalized lookup so paths with/without leading ./ match reliably
  const lookupCache = new Map<string, (ln: number) => string | undefined>();
  const fileIgnoreCache = new Map<
    string,
    Array<{ matched: boolean; all: boolean; ruleIds: Set<string> }>
  >();

  const resolveLookup = (filePath: string): ((ln: number) => string | undefined) | null => {
    const norm = filePath.replace(/\\/g, '/').replace(/^\.\//, '');
    if (lookupCache.has(norm)) return lookupCache.get(norm)!;
    const file = filesByPath.get(norm) ?? filesByPath.get(filePath);
    if (!file) return null;
    const fn = getFileLineLookup(file);
    lookupCache.set(norm, fn);
    return fn;
  };

  return findings.filter((f) => {
    if (f.source === 'human') return true;
    const norm = f.filePath.replace(/\\/g, '/').replace(/^\.\//, '');
    const getLine = resolveLookup(norm);
    if (!getLine) return true;

    // 1. Check top 5 lines for prism-ignore-file
    let fileDirectives = fileIgnoreCache.get(norm);
    if (!fileDirectives) {
      fileDirectives = [];
      for (let ln = 1; ln <= 5; ln++) {
        const text = getLine(ln);
        if (text && /prism-ignore-file/i.test(text)) {
          fileDirectives.push(parseIgnoreDirectiveRules(text, 'prism-ignore-file'));
        }
      }
      fileIgnoreCache.set(norm, fileDirectives);
    }
    if (fileDirectives.some((d) => directiveMatchesRule(d, f.ruleId))) {
      return false;
    }

    // 2. Check target line for prism-ignore-line ONLY
    const targetText = getLine(f.line);
    if (targetText && /prism-ignore-line\b/i.test(targetText)) {
      if (directiveMatchesRule(parseIgnoreDirectiveRules(targetText, 'prism-ignore-line'), f.ruleId)) {
        return false;
      }
    }

    // 3. Check immediately preceding line (line - 1) for prism-ignore-next-line
    if (f.line > 1) {
      const prevText = getLine(f.line - 1);
      if (prevText && /prism-ignore-next-line/i.test(prevText)) {
        if (
          directiveMatchesRule(
            parseIgnoreDirectiveRules(prevText, 'prism-ignore-next-line'),
            f.ruleId
          )
        ) {
          return false;
        }
      }
    }

    return true;
  });
}
