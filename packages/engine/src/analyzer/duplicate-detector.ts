import path from 'node:path';
import type ts from 'typescript';
import type {
  AssetKind,
  DuplicateMatch,
  Finding,
  ParsedFileDiff,
  RepoAsset,
  RepoDNA,
  ReviewRule,
} from '@prism/shared';
import { matchesRuleGlobs, stripInlineIgnoredFindings } from '../rules/loader.js';
import {
  extractAssetsFromSource,
  getOrParseSourceFile,
  splitIdentifierTokens,
} from './repo-dna.js';

const TRIVIAL_LITERALS = new Set([
  '',
  '0',
  '1',
  '-1',
  'true',
  'false',
  'null',
  'undefined',
  'active',
  'inactive',
  'pending',
  'error',
  'success',
  'failed',
  'loading',
  'idle',
  'open',
  'closed',
  'enabled',
  'disabled',
  'yes',
  'no',
  'default',
  'none',
  'all',
  'other',
  'unknown',
  'draft',
  'done',
  'created',
  'updated',
  'deleted',
  'asc',
  'desc',
  'get',
  'post',
  'put',
  'patch',
  'delete',
]);

function isDomainSpecificLiteral(raw: string): boolean {
  const trimmed = raw.trim();
  // Multi-word / compound tokens (snake_case, kebab-case, paths, namespaces, spaces)
  if (/[_\-/.:\s]/.test(trimmed) && trimmed.length >= 5) return true;
  // HTTP status codes (e.g. 401, 403, 404, 409, 429, 500)
  if (/^[1-5]\d{2}$/.test(trimmed)) return true;
  // Longer non-trivial domain enum words (e.g. CANCELLED, REFUNDED, SHIPPING)
  if (trimmed.length >= 7) return true;
  return false;
}

function calibrateDuplicateConfidence(match: DuplicateMatch): number {
  switch (match.matchType) {
    case 'exact-name':
      return 0.95;
    case 'value-overlap':
      return Number(Math.min(0.95, Math.max(0.72, match.similarity)).toFixed(2));
    case 'structural':
      return Number(Math.min(0.88, Math.max(0.70, match.similarity)).toFixed(2));
    case 'semantic':
      return Number(Math.min(0.85, match.similarity * 0.85).toFixed(2));
  }
}

const NOISE_PREFIX_RE = /^(my|local|temp|tmp|new|custom|app|feature|comp)_?/i;

function normalizeSymbolName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, '');
}

function stripNoisePrefix(name: string): string {
  const stripped = name.replace(NOISE_PREFIX_RE, '');
  return stripped.length >= 4 ? normalizeSymbolName(stripped) : normalizeSymbolName(name);
}

function areKindsCompatible(a: AssetKind, b: AssetKind): boolean {
  if (a === b) return true;
  const constGroup = new Set<AssetKind>(['constant', 'enum']);
  const typeGroup = new Set<AssetKind>(['interface', 'type']);
  const fnGroup = new Set<AssetKind>(['helper', 'pipe']);
  if (constGroup.has(a) && constGroup.has(b)) return true;
  if (typeGroup.has(a) && typeGroup.has(b)) return true;
  if (fnGroup.has(a) && fnGroup.has(b)) return true;
  return false;
}

function trigrams(str: string): Set<string> {
  const clean = normalizeSymbolName(str);
  const set = new Set<string>();
  if (clean.length < 3) {
    if (clean) set.add(clean);
    return set;
  }
  for (let i = 0; i <= clean.length - 3; i++) {
    set.add(clean.slice(i, i + 3));
  }
  return set;
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const item of a) {
    if (b.has(item)) intersection++;
  }
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function meaningfulLiterals(values: string[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const raw of values) {
    const norm = raw.trim().toLowerCase();
    if (!norm || TRIVIAL_LITERALS.has(norm)) continue;
    map.set(norm, raw);
  }
  return map;
}

function computeImportPath(fromFile: string, targetFile: string): string {
  const normTarget = targetFile.replace(/\\/g, '/').replace(/\.ts$/, '');
  const sharedMatch = normTarget.match(/(?:^|\/)src\/app\/shared\/(.+)$/);
  if (sharedMatch?.[1]) {
    return `@shared/${sharedMatch[1]}`;
  }
  const coreMatch = normTarget.match(/(?:^|\/)src\/app\/core\/(.+)$/);
  if (coreMatch?.[1]) {
    return `@core/${coreMatch[1]}`;
  }
  const fromDir = path.posix.dirname(fromFile.replace(/\\/g, '/'));
  let rel = path.posix.relative(fromDir, normTarget);
  if (!rel.startsWith('.')) rel = `./${rel}`;
  return rel;
}

function getAddedLineSet(file: ParsedFileDiff): Set<number> {
  const set = new Set<number>();
  for (const h of file.hunks) {
    for (const l of h.lines) {
      if (l.type === 'add' && l.newLineNumber !== null) {
        set.add(l.newLineNumber);
      }
    }
  }
  return set;
}

function isAssetTouchedInDiff(asset: RepoAsset, file: ParsedFileDiff, addedLines: Set<number>): boolean {
  if (file.status === 'added') return true;
  // Check if asset's declaration line or the following few lines (body) were added
  for (let ln = asset.line; ln <= asset.line + 6; ln++) {
    if (addedLines.has(ln)) return true;
  }
  return false;
}

function matchPriority(matchType: DuplicateMatch['matchType']): number {
  switch (matchType) {
    case 'exact-name':
      return 4;
    case 'value-overlap':
      return 3;
    case 'structural':
      return 2;
    case 'semantic':
      return 1;
  }
}

function evaluateCandidate(
  newAsset: RepoAsset,
  existing: RepoAsset,
): DuplicateMatch | null {
  if (!areKindsCompatible(newAsset.kind, existing.kind)) return null;

  // 1. Exact or normalized name match (prefer shared location, or exact match for constants/enums/helpers)
  const normNew = normalizeSymbolName(newAsset.name);
  const normExisting = normalizeSymbolName(existing.name);
  const strippedNew = stripNoisePrefix(newAsset.name);
  const strippedExisting = stripNoisePrefix(existing.name);

  if (
    normNew.length >= 3 &&
    (normNew === normExisting || (strippedNew === strippedExisting && existing.isSharedLocation))
  ) {
    // Avoid trivial component/service collisions unless actually shared or identical
    if (
      existing.isSharedLocation ||
      newAsset.kind === 'constant' ||
      newAsset.kind === 'enum' ||
      newAsset.kind === 'helper' ||
      newAsset.kind === 'pipe'
    ) {
      return {
        newSymbol: newAsset.name,
        newKind: newAsset.kind,
        newFilePath: newAsset.filePath,
        newLine: newAsset.line,
        matchType: 'exact-name',
        similarity: normNew === normExisting ? 1.0 : 0.95,
        overlappingValues: [],
        existingAsset: existing,
      };
    }
  }

  // 2. Value overlap for constants / enums / string-union types (catches renamed duplicates!)
  if (
    newAsset.literalValues.length >= 2 &&
    existing.literalValues.length >= 2 &&
    (newAsset.kind === 'constant' || newAsset.kind === 'enum' || newAsset.kind === 'type')
  ) {
    const newVals = meaningfulLiterals(newAsset.literalValues);
    const existingVals = meaningfulLiterals(existing.literalValues);
    if (newVals.size >= 2 && existingVals.size >= 2) {
      const overlap: string[] = [];
      for (const [normVal, rawVal] of newVals.entries()) {
        if (existingVals.has(normVal)) {
          overlap.push(rawVal);
        }
      }
      const coverageOfNew = overlap.length / newVals.size;
      const minCoverage = overlap.length / Math.min(newVals.size, existingVals.size);
      const overlapRatio = Math.max(coverageOfNew, minCoverage);
      const hasStrongThreePlus = overlap.length >= 3 && overlapRatio >= 0.5;
      const hasDomainSpecificTwo =
        overlap.length >= 2 &&
        overlapRatio >= 0.75 &&
        overlap.some((v) => isDomainSpecificLiteral(v));
      if (hasStrongThreePlus || hasDomainSpecificTwo) {
        const similarity = Number(Math.min(0.99, overlapRatio).toFixed(2));
        return {
          newSymbol: newAsset.name,
          newKind: newAsset.kind,
          newFilePath: newAsset.filePath,
          newLine: newAsset.line,
          matchType: 'value-overlap',
          similarity,
          overlappingValues: overlap,
          existingAsset: existing,
        };
      }
    }
  }

  // 3. Structural field overlap for interfaces / object types (>= 70% field overlap against shared models)
  if (
    existing.isSharedLocation &&
    (newAsset.kind === 'interface' || newAsset.kind === 'type') &&
    (existing.kind === 'interface' || existing.kind === 'type') &&
    newAsset.tokens.length >= 3 &&
    existing.tokens.length >= 3
  ) {
    const newFields = new Set(newAsset.tokens.map((t) => t.toLowerCase()));
    const existingFields = new Set(existing.tokens.map((t) => t.toLowerCase()));
    const sharedFields = Array.from(newFields).filter((f) => existingFields.has(f));
    const ratio = sharedFields.length / Math.max(newFields.size, existingFields.size);
    const newCoverage = sharedFields.length / newFields.size;
    if (sharedFields.length >= 3 && (ratio >= 0.7 || (newCoverage >= 0.7 && ratio >= 0.6))) {
      return {
        newSymbol: newAsset.name,
        newKind: newAsset.kind,
        newFilePath: newAsset.filePath,
        newLine: newAsset.line,
        matchType: 'structural',
        similarity: Number(Math.max(ratio, newCoverage).toFixed(2)),
        overlappingValues: sharedFields,
        existingAsset: existing,
      };
    }
  }

  // 4. Semantic token / trigram similarity (>= 0.65) against shared helpers, pipes, constants, enums
  if (
    existing.isSharedLocation &&
    (newAsset.kind === 'helper' ||
      newAsset.kind === 'pipe' ||
      newAsset.kind === 'constant' ||
      newAsset.kind === 'enum')
  ) {
    const newNameTokens = new Set(splitIdentifierTokens(newAsset.name));
    const existingNameTokens = new Set(splitIdentifierTokens(existing.name));
    const nameTokenSim = jaccard(newNameTokens, existingNameTokens);

    const allNewTokens = new Set(newAsset.tokens.map((t) => t.toLowerCase()));
    const allExistingTokens = new Set(existing.tokens.map((t) => t.toLowerCase()));
    const fullTokenSim = jaccard(allNewTokens, allExistingTokens);

    const trigramSim = jaccard(trigrams(newAsset.name), trigrams(existing.name));
    const bestSim = Math.max(nameTokenSim, fullTokenSim, trigramSim);

    const sharedTokens = Array.from(allNewTokens).filter((t) => allExistingTokens.has(t));
    if (bestSim >= 0.65 && (sharedTokens.length >= 2 || trigramSim >= 0.7)) {
      return {
        newSymbol: newAsset.name,
        newKind: newAsset.kind,
        newFilePath: newAsset.filePath,
        newLine: newAsset.line,
        matchType: 'semantic',
        similarity: Number(bestSim.toFixed(2)),
        overlappingValues: sharedTokens,
        existingAsset: existing,
      };
    }
  }

  return null;
}

function buildDuplicateFinding(
  match: DuplicateMatch,
  runId: string,
  unitId: string,
  contentLines: string[],
  rule?: ReviewRule,
): Finding {
  const isConstOrEnum = match.newKind === 'constant' || match.newKind === 'enum';
  const ruleId = isConstOrEnum ? 'dna-duplicate-constant' : 'dna-duplicate-helper';
  const ruleName =
    rule?.name ??
    (isConstOrEnum
      ? 'Trùng file/biến Constant đã có trong repo chung'
      : 'Tự viết lại Helper / Pipe / Model đã có sẵn');

  const importPath = computeImportPath(match.newFilePath, match.existingAsset.filePath);
  const pct = Math.round(match.similarity * 100);

  let reasonVi: string;
  switch (match.matchType) {
    case 'exact-name':
      reasonVi = `Trùng tên trực tiếp với \`${match.existingAsset.name}\` đã có tại \`${match.existingAsset.filePath}:${match.existingAsset.line}\`.`;
      break;
    case 'value-overlap':
      reasonVi = `Trùng ${pct}% giá trị literal (${match.overlappingValues.slice(0, 6).map((v) => `'${v}'`).join(', ')}) với \`${match.existingAsset.name}\` tại \`${match.existingAsset.filePath}:${match.existingAsset.line}\` (dù đã đổi tên).`;
      break;
    case 'structural':
      reasonVi = `Trùng ${pct}% cấu trúc trường (${match.overlappingValues.slice(0, 6).join(', ')}) với \`${match.existingAsset.name}\` tại \`${match.existingAsset.filePath}:${match.existingAsset.line}\`.`;
      break;
    case 'semantic':
      reasonVi = `Có độ tương đồng ngữ nghĩa ${pct}% (tokens: ${match.overlappingValues.slice(0, 5).join(', ')}) với \`${match.existingAsset.name}\` tại \`${match.existingAsset.filePath}:${match.existingAsset.line}\`.`;
      break;
  }

  const snippet = contentLines[match.newLine - 1]?.trim();

  return {
    id: `dup-${runId}-${match.newFilePath}-${match.newLine}-${match.newSymbol}`,
    runId,
    unitId,
    filePath: match.newFilePath,
    line: match.newLine,
    side: 'RIGHT',
    category: 'duplicate',
    severity: rule?.severity ?? (isConstOrEnum ? 'high' : 'medium'),
    source: 'repo-dna',
    ruleId,
    ruleName,
    title: `Trùng lặp ${match.newKind} \`${match.newSymbol}\` với \`${match.existingAsset.name}\``,
    message: `${reasonVi} Hãy tái sử dụng tài sản có sẵn thay vì khai báo trùng lặp.`,
    suggestion: `Xóa khai báo \`${match.newSymbol}\` và import lại từ repo chung:\n\`\`\`ts\nimport { ${match.existingAsset.name} } from '${importPath}';\n\`\`\``,
    codeSnippet: snippet,
    duplicateMatch: match,
    decision: 'pending',
    verified: true,
    confidence: calibrateDuplicateConfidence(match),
    ...(rule?.mode === 'shadow' ? { shadow: true } : {}),
  };
}

interface DnaAssetIndexes {
  byNormName: Map<string, number[]>;
  byStrippedName: Map<string, number[]>;
  byLiteralValue: Map<string, number[]>;
  byToken: Map<string, number[]>;
  byTrigram: Map<string, number[]>;
}

function addToIndex(map: Map<string, number[]>, key: string, idx: number): void {
  if (!key) return;
  let list = map.get(key);
  if (!list) {
    list = [];
    map.set(key, list);
  }
  if (list[list.length - 1] !== idx) {
    list.push(idx);
  }
}

function buildDnaAssetIndexes(dnaAssets: RepoAsset[]): DnaAssetIndexes {
  const byNormName = new Map<string, number[]>();
  const byStrippedName = new Map<string, number[]>();
  const byLiteralValue = new Map<string, number[]>();
  const byToken = new Map<string, number[]>();
  const byTrigram = new Map<string, number[]>();

  for (let i = 0; i < dnaAssets.length; i++) {
    const asset = dnaAssets[i];
    const norm = normalizeSymbolName(asset.name);
    if (norm.length >= 3) {
      addToIndex(byNormName, norm, i);
    }

    if (asset.isSharedLocation) {
      const stripped = stripNoisePrefix(asset.name);
      if (stripped.length >= 3) {
        addToIndex(byStrippedName, stripped, i);
      }
    }

    if (
      asset.literalValues.length >= 2 &&
      (asset.kind === 'constant' || asset.kind === 'enum' || asset.kind === 'type')
    ) {
      for (const normVal of meaningfulLiterals(asset.literalValues).keys()) {
        addToIndex(byLiteralValue, normVal, i);
      }
    }

    if (asset.isSharedLocation) {
      for (const tok of asset.tokens) {
        addToIndex(byToken, tok.toLowerCase(), i);
      }
      for (const tok of splitIdentifierTokens(asset.name)) {
        addToIndex(byToken, tok.toLowerCase(), i);
      }
      if (
        asset.kind === 'helper' ||
        asset.kind === 'pipe' ||
        asset.kind === 'constant' ||
        asset.kind === 'enum'
      ) {
        for (const tri of trigrams(asset.name)) {
          addToIndex(byTrigram, tri, i);
        }
      }
    }
  }

  return { byNormName, byStrippedName, byLiteralValue, byToken, byTrigram };
}

function collectCandidateIndices(
  newAsset: RepoAsset,
  indexes: DnaAssetIndexes,
): number[] {
  const candidates = new Set<number>();
  const addList = (list?: number[]) => {
    if (!list) return;
    for (const idx of list) candidates.add(idx);
  };

  const normNew = normalizeSymbolName(newAsset.name);
  if (normNew.length >= 3) {
    addList(indexes.byNormName.get(normNew));
    addList(indexes.byStrippedName.get(stripNoisePrefix(newAsset.name)));
  }

  if (
    newAsset.literalValues.length >= 2 &&
    (newAsset.kind === 'constant' || newAsset.kind === 'enum' || newAsset.kind === 'type')
  ) {
    for (const normVal of meaningfulLiterals(newAsset.literalValues).keys()) {
      addList(indexes.byLiteralValue.get(normVal));
    }
  }

  if (
    newAsset.kind === 'interface' ||
    newAsset.kind === 'type' ||
    newAsset.kind === 'helper' ||
    newAsset.kind === 'pipe' ||
    newAsset.kind === 'constant' ||
    newAsset.kind === 'enum'
  ) {
    for (const tok of newAsset.tokens) {
      addList(indexes.byToken.get(tok.toLowerCase()));
    }
    for (const tok of splitIdentifierTokens(newAsset.name)) {
      addList(indexes.byToken.get(tok.toLowerCase()));
    }
  }

  if (
    newAsset.kind === 'helper' ||
    newAsset.kind === 'pipe' ||
    newAsset.kind === 'constant' ||
    newAsset.kind === 'enum'
  ) {
    for (const tri of trigrams(newAsset.name)) {
      addList(indexes.byTrigram.get(tri));
    }
  }

  if (candidates.size <= 1) {
    return Array.from(candidates);
  }
  return Array.from(candidates).sort((a, b) => a - b);
}

export function detectDuplicateAssets(
  files: ParsedFileDiff[],
  dna: RepoDNA,
  runId: string,
  unitByFile: Map<string, string>,
  sourceFileCache?: Map<string, ts.SourceFile>,
  rules?: ReviewRule[],
): { matches: DuplicateMatch[]; findings: Finding[] } {
  const matches: DuplicateMatch[] = [];
  const findings: Finding[] = [];
  const ruleById = new Map<string, ReviewRule>((rules ?? []).map((r) => [r.id, r]));
  const filesByPath = new Map<string, ParsedFileDiff>();
  for (const f of files) {
    filesByPath.set(f.path.replace(/\\/g, '/').replace(/^\.\//, ''), f);
  }

  // Consider existing assets in RepoDNA (exclude files newly added in this same PR)
  const addedPathsInPr = new Set(
    files.filter((f) => f.status === 'added').map((f) => f.path),
  );
  const dnaAssets = dna.assets.filter((a) => !addedPathsInPr.has(a.filePath));
  if (dnaAssets.length === 0) {
    return { matches, findings };
  }

  const indexes = buildDnaAssetIndexes(dnaAssets);

  for (const file of files) {
    if (file.status === 'deleted' || file.isNoise || file.isBinary) continue;
    if (!file.path.endsWith('.ts') || file.path.endsWith('.spec.ts') || file.path.endsWith('.test.ts')) {
      continue;
    }
    if (!file.newContent) continue;

    const addedLines = getAddedLineSet(file);
    const sf = getOrParseSourceFile(file.path, file.newContent, sourceFileCache);
    const prAssets = extractAssetsFromSource(file.path, file.newContent, sf).filter((a) =>
      isAssetTouchedInDiff(a, file, addedLines),
    );
    if (prAssets.length === 0) continue;

    const contentLines = file.newContent.split('\n');
    const unitId = unitByFile.get(file.path) ?? file.path;

    for (const newAsset of prAssets) {
      // Skip Angular components/services/directives unless exact duplicate in shared location
      if (
        newAsset.kind === 'component' ||
        newAsset.kind === 'service' ||
        newAsset.kind === 'directive'
      ) {
        continue;
      }

      const candidateIndices = collectCandidateIndices(newAsset, indexes);
      let bestMatch: DuplicateMatch | null = null;

      for (const idx of candidateIndices) {
        const existing = dnaAssets[idx];
        if (existing.filePath === file.path) continue;
        // Skip comparing shared-to-shared unless exact same symbol name in another file
        const candidate = evaluateCandidate(newAsset, existing);
        if (!candidate) continue;

        if (!bestMatch) {
          bestMatch = candidate;
          continue;
        }

        const candShared = candidate.existingAsset.isSharedLocation ? 1 : 0;
        const bestShared = bestMatch.existingAsset.isSharedLocation ? 1 : 0;
        const candPrio = matchPriority(candidate.matchType);
        const bestPrio = matchPriority(bestMatch.matchType);

        if (
          candShared > bestShared ||
          (candShared === bestShared &&
            (candPrio > bestPrio ||
              (candPrio === bestPrio && candidate.similarity > bestMatch.similarity)))
        ) {
          bestMatch = candidate;
        }
      }

      if (bestMatch) {
        const isConstOrEnum = bestMatch.newKind === 'constant' || bestMatch.newKind === 'enum';
        const dupRuleId = isConstOrEnum ? 'dna-duplicate-constant' : 'dna-duplicate-helper';
        const dupRule = ruleById.get(dupRuleId);
        if (dupRule) {
          if (!dupRule.enabled) continue;
          if (!matchesRuleGlobs(file.path, dupRule.globs ?? [], dupRule.excludeGlobs)) continue;
        }
        matches.push(bestMatch);
        findings.push(buildDuplicateFinding(bestMatch, runId, unitId, contentLines, dupRule));
      }
    }
  }

  return { matches, findings: stripInlineIgnoredFindings(findings, filesByPath) };
}
