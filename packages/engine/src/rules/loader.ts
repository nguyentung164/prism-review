import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Minimatch } from 'minimatch';
import {
  DEFAULT_REVIEW_RULES,
  type FalsePositiveSuppression,
  type Finding,
  type ReviewRule
} from '@prism/shared';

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

function getRulesDir(repoPath: string): string {
  return path.join(path.resolve(repoPath), RULES_DIR_NAME);
}

function getRulesFilePath(repoPath: string): string {
  return path.join(getRulesDir(repoPath), RULES_FILE_NAME);
}

function getSuppressionsFilePath(repoPath: string): string {
  return path.join(getRulesDir(repoPath), SUPPRESSIONS_FILE_NAME);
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
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2) + '\n', 'utf8');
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

export function loadCustomRules(repoPath: string): ReviewRule[] {
  const parsed = readJsonFileSafe<ReviewRule[] | { rules?: ReviewRule[] }>(
    getRulesFilePath(repoPath)
  );
  if (!parsed) return [];
  if (Array.isArray(parsed)) return parsed;
  if (Array.isArray(parsed.rules)) return parsed.rules;
  return [];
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
    if (idx >= 0 && existing[idx].enabled === false) {
      // Already disabled override; remove override to restore default
      existing.splice(idx, 1);
    } else if (idx >= 0) {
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
  const parsed = readJsonFileSafe<
    FalsePositiveSuppression[] | { suppressions?: FalsePositiveSuppression[] }
  >(getSuppressionsFilePath(repoPath));
  if (!parsed) return [];
  if (Array.isArray(parsed)) return parsed;
  if (Array.isArray(parsed.suppressions)) return parsed.suppressions;
  return [];
}

export type SuppressionInput = Omit<FalsePositiveSuppression, 'id' | 'createdAt'> & {
  id?: string;
  createdAt?: string;
};

export function saveSuppressionsBatch(
  repoPath: string,
  inputs: SuppressionInput[]
): FalsePositiveSuppression[] {
  const existing = loadSuppressions(repoPath);
  if (inputs.length === 0) return existing;

  const seen = new Set(
    existing.map((s) => `${s.ruleId}\0${s.filePattern}\0${s.symbolOrSnippet ?? ''}`)
  );
  let changed = false;

  for (const input of inputs) {
    const normalizedFilePattern = input.filePattern.replace(/\\/g, '/').trim() || '*';
    const normalizedSymbol = input.symbolOrSnippet?.trim() || undefined;
    const key = `${input.ruleId}\0${normalizedFilePattern}\0${normalizedSymbol ?? ''}`;
    if (seen.has(key)) continue;

    seen.add(key);
    existing.push({
      id: input.id ?? `sup-${crypto.randomBytes(6).toString('hex')}`,
      ruleId: input.ruleId,
      filePattern: normalizedFilePattern,
      ...(normalizedSymbol ? { symbolOrSnippet: normalizedSymbol } : {}),
      reason: input.reason?.trim() || 'Marked as false positive',
      createdAt: input.createdAt ?? new Date().toISOString()
    });
    changed = true;
  }

  if (changed) {
    writeJsonFile(getSuppressionsFilePath(repoPath), existing);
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
  const existing = loadSuppressions(repoPath);
  const filtered = existing.filter((s) => s.id !== id);
  writeJsonFile(getSuppressionsFilePath(repoPath), filtered);
  return filtered;
}

export function isFindingSuppressed(
  finding: Finding,
  suppressions: FalsePositiveSuppression[]
): boolean {
  if (!suppressions || suppressions.length === 0) return false;
  const normPath = finding.filePath.replace(/\\/g, '/').replace(/^\.\//, '');

  for (const sup of suppressions) {
    const ruleMatches = sup.ruleId === '*' || sup.ruleId === finding.ruleId;
    if (!ruleMatches) continue;

    const pattern = sup.filePattern.replace(/\\/g, '/').replace(/^\.\//, '');
    const fileMatches =
      pattern === '*' ||
      pattern === '**/*' ||
      pattern === normPath ||
      getLoaderMinimatch(pattern).match(normPath);
    if (!fileMatches) continue;

    if (sup.symbolOrSnippet && sup.symbolOrSnippet.trim().length > 0) {
      const needle = sup.symbolOrSnippet.trim().toLowerCase();
      const haystacks = [
        finding.codeSnippet ?? '',
        finding.title ?? '',
        finding.message ?? '',
        finding.duplicateMatch?.newSymbol ?? ''
      ];
      const symbolMatches = haystacks.some((h) => h.toLowerCase().includes(needle));
      if (!symbolMatches) continue;
    }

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
