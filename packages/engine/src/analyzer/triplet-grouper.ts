import path from 'node:path';
import type {
  AngularUnit,
  FeatureCluster,
  ParsedFileDiff,
  ReadingChapterId,
  RiskTier,
} from '@prism/shared';

const RISK_ORDER: Record<RiskTier, number> = {
  critical: 4,
  high: 3,
  medium: 2,
  low: 1,
  noise: 0,
};

const CHAPTER_WEIGHT: Record<ReadingChapterId, number> = {
  contracts: 100,
  'core-services': 200,
  'routing-auth': 300,
  'ui-components': 400,
  'config-tests': 500,
};

const CONTRACTS_PATH_RE = /(constants?|models?|types?|interfaces?|enums?|dtos?)\//i;
const CORE_SERVICES_PATH_RE =
  /(core\/|shared\/(services|utils|helpers|pipes|directives)\/|services\/|stores?\/|state\/)/i;
const ROUTING_AUTH_PATH_RE = /(routes?|routing|guard|interceptor|auth)\./i;
const UI_COMPONENT_FILE_RE = /(\.component\.|\.directive\.|\.pipe\.|\.(html|scss|sass|css|less)$)/i;
const TEST_FILE_RE = /\.(spec|test)\.[a-z0-9]+$/i;

function isTestOnlyUnit(unit: AngularUnit): boolean {
  if (unit.files.length > 0) {
    return unit.files.every((f) => f.role === 'spec' || TEST_FILE_RE.test(f.path));
  }
  return TEST_FILE_RE.test(unit.basePath);
}

function countExternalBlastRadius(unit: AngularUnit): number {
  if (!unit.blastRadius || unit.blastRadius.length === 0) return 0;
  let count = 0;
  for (const caller of unit.blastRadius) {
    if (!caller.inPr) count++;
  }
  return count;
}

export function classifyReadingChapter(unit: AngularUnit): ReadingChapterId {
  if (
    unit.riskTier === 'noise' ||
    (unit.files.length > 0 && unit.files.every((f) => f.isNoise)) ||
    unit.kind === 'config' ||
    unit.kind === 'i18n' ||
    isTestOnlyUnit(unit)
  ) {
    return 'config-tests';
  }

  if (unit.kind === 'constant-file' || unit.kind === 'model-file') {
    return 'contracts';
  }
  if (unit.kind === 'service') {
    return 'core-services';
  }
  if (unit.kind === 'routing-auth') {
    return 'routing-auth';
  }
  if (unit.kind === 'component-triplet') {
    return 'ui-components';
  }

  const normalizedPaths = [
    unit.basePath.replace(/\\/g, '/'),
    ...unit.files.map((f) => f.path.replace(/\\/g, '/')),
  ];

  if (normalizedPaths.some((p) => CONTRACTS_PATH_RE.test(p))) {
    return 'contracts';
  }
  if (normalizedPaths.some((p) => CORE_SERVICES_PATH_RE.test(p))) {
    return 'core-services';
  }
  if (normalizedPaths.some((p) => ROUTING_AUTH_PATH_RE.test(p))) {
    return 'routing-auth';
  }
  if (
    normalizedPaths.some((p) => UI_COMPONENT_FILE_RE.test(p)) ||
    unit.files.some(
      (f) =>
        f.role === 'component-ts' ||
        f.role === 'component-html' ||
        f.role === 'component-scss' ||
        f.role === 'directive' ||
        f.role === 'pipe',
    )
  ) {
    return 'ui-components';
  }

  return 'config-tests';
}

export function assignReadingOrder(units: AngularUnit[]): void {
  const reviewable: AngularUnit[] = [];

  for (const unit of units) {
    unit.readingChapter = classifyReadingChapter(unit);
    if (unit.riskTier === 'noise') {
      unit.readingOrder = undefined;
    } else {
      reviewable.push(unit);
    }
  }

  reviewable.sort((a, b) => {
    const aWeight = CHAPTER_WEIGHT[a.readingChapter ?? 'config-tests'];
    const bWeight = CHAPTER_WEIGHT[b.readingChapter ?? 'config-tests'];
    if (aWeight !== bWeight) return aWeight - bWeight;

    const aBlast = countExternalBlastRadius(a);
    const bBlast = countExternalBlastRadius(b);
    if (aBlast !== bBlast) return bBlast - aBlast;

    if (a.riskScore !== b.riskScore) return b.riskScore - a.riskScore;
    if (a.totalAdditions !== b.totalAdditions) return b.totalAdditions - a.totalAdditions;

    return (
      a.name.localeCompare(b.name) ||
      a.basePath.localeCompare(b.basePath) ||
      a.id.localeCompare(b.id)
    );
  });

  for (let i = 0; i < reviewable.length; i++) {
    reviewable[i].readingOrder = i + 1;
  }
}

function toPascalCase(str: string): string {
  return str
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('');
}

function getComponentBasePath(filePath: string): string | null {
  const match = filePath.match(/^(.+)\.component\.(ts|html|scss|css|sass|less|spec\.ts)$/i);
  return match ? match[1] : null;
}

function inferFeatureCluster(filePath: string): string {
  const norm = filePath.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
  const dir = path.posix.dirname(norm);
  // Root-level files (e.g. package-lock.json, angular.json, README.md) always group under 'root' (S1-C2-13)
  if (dir === '.' || dir === '') return 'root';

  // Require trailing `/` after subfolder name so direct files inside core/shared/features/pages/modules
  // never become individual filename clusters (S1-C2-13).
  const featMatch = norm.match(/(?:^|\/)features\/([^/]+)\//i);
  if (featMatch?.[1]) return `features/${featMatch[1]}`;
  if (/(?:^|\/)features\//i.test(norm)) return 'features';

  const pagesMatch = norm.match(/(?:^|\/)pages\/([^/]+)\//i);
  if (pagesMatch?.[1]) return `pages/${pagesMatch[1]}`;
  if (/(?:^|\/)pages\//i.test(norm)) return 'pages';

  const modulesMatch = norm.match(/(?:^|\/)modules\/([^/]+)\//i);
  if (modulesMatch?.[1]) return `modules/${modulesMatch[1]}`;
  if (/(?:^|\/)modules\//i.test(norm)) return 'modules';

  const sharedMatch = norm.match(/(?:^|\/)shared\/([^/]+)\//i);
  if (sharedMatch?.[1]) return `shared/${sharedMatch[1]}`;
  if (/(^|\/)shared(\/|$)/i.test(norm)) return 'shared';

  const coreMatch = norm.match(/(?:^|\/)core\/([^/]+)\//i);
  if (coreMatch?.[1]) return `core/${coreMatch[1]}`;
  if (/(^|\/)core(\/|$)/i.test(norm)) return 'core';

  if (/(^|\/)(i18n|locales)(\/|$)/i.test(norm)) return 'i18n';

  const appSubMatch = norm.match(/(?:^|\/)src\/app\/([^/]+)\//i);
  if (appSubMatch?.[1] && !appSubMatch[1].includes('.')) {
    return appSubMatch[1];
  }

  return dir.split('/').slice(0, 2).join('/');
}

function extractClassNameFromTs(content?: string): string | undefined {
  if (!content) return undefined;
  // Prefer the Angular-decorated class rather than an earlier helper class (S1-C2-21)
  const decoratedMatch = content.match(
    /@(?:Component|Injectable|Directive|Pipe|NgModule)\s*\([\s\S]*?\)\s*export\s+(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z0-9_$]+)/,
  );
  if (decoratedMatch?.[1]) return decoratedMatch[1];

  const match = content.match(
    /export\s+(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z0-9_$]+)/,
  );
  return match?.[1];
}

function mapFileToUnitKind(file: ParsedFileDiff): AngularUnit['kind'] {
  switch (file.role) {
    case 'service':
    case 'state':
      return 'service';
    case 'constant':
      return 'constant-file';
    case 'model':
      return 'model-file';
    case 'route':
    case 'guard':
    case 'interceptor':
      return 'routing-auth';
    case 'i18n':
      return 'i18n';
    case 'config':
      return 'config';
    default:
      return 'standalone';
  }
}

function computeRisk(
  kind: AngularUnit['kind'],
  files: ParsedFileDiff[],
  basePath: string,
): { riskScore: number; riskTier: RiskTier; riskReasons: string[] } {
  if (files.every((f) => f.isNoise)) {
    const reasons = Array.from(
      new Set(
        files
          .map((f) => f.noiseReason)
          .filter(Boolean)
          .map((r) => `File nhiễu (${r})`),
      ),
    );
    return {
      riskScore: 0,
      riskTier: 'noise',
      riskReasons: reasons.length > 0 ? reasons : ['File nhiễu không cần review sâu'],
    };
  }

  let score = 10;
  const reasons: string[] = [];
  const lowerPath = basePath.toLowerCase();

  const totalAdditions = files.reduce((s, f) => s + f.additions, 0);
  const totalDeletions = files.reduce((s, f) => s + f.deletions, 0);
  const totalChurn = totalAdditions + totalDeletions;

  if (kind === 'routing-auth') {
    score += 45;
    reasons.push('Thay đổi Routing / Guard / Interceptor ảnh hưởng bảo mật & điều hướng');
  } else if (/(auth|security|payment|checkout|billing|permission|token|role)/i.test(lowerPath)) {
    score += 30;
    reasons.push('Thuộc luồng nghiệp vụ nhạy cảm (auth / payment / checkout / security)');
  }

  if (kind === 'service') {
    score += 28;
    reasons.push('Thay đổi Service / State quản lý logic và dữ liệu dùng chung');
  }

  if (kind === 'component-triplet') {
    const hasTs = files.some((f) => f.role === 'component-ts');
    const hasHtml = files.some((f) => f.role === 'component-html');
    if (hasTs && hasHtml) {
      score += 22;
      reasons.push('Thay đổi đồng thời logic (.ts) và giao diện (.html) của Component');
    } else if (hasTs) {
      score += 18;
      reasons.push('Thay đổi logic Component (.ts)');
    } else if (hasHtml) {
      score += 14;
      reasons.push('Thay đổi template HTML của Component');
    }
  }

  if (kind === 'constant-file') {
    const isSharedConst = /(^|\/)(shared|core|common)\/constants\//i.test(lowerPath);
    if (!isSharedConst && files.some((f) => f.status === 'added')) {
      score += 28;
      reasons.push('Tạo file constant mới ngoài thư mục shared/constants chuẩn');
    } else {
      score += 15;
      reasons.push('Thay đổi file constants dùng chung');
    }
  }

  if (kind === 'model-file') {
    score += 20;
    reasons.push('Thay đổi Model / Interface / DTO có thể ảnh hưởng contract nhiều nơi');
  }

  if (/(^|\/)(shared|core)\//i.test(lowerPath)) {
    score += 15;
    reasons.push('Nằm trong thư mục dùng chung (shared / core), phạm vi ảnh hưởng rộng');
  }

  // Inspect added lines for risky patterns
  const addedCode = files
    .flatMap((f) => f.hunks)
    .flatMap((h) => h.lines)
    .filter((l) => l.type === 'add')
    .map((l) => l.content)
    .join('\n');

  const riskySignals: string[] = [];
  if (/\.subscribe\s*\(/.test(addedCode)) riskySignals.push('RxJS .subscribe()');
  if (/\[innerHTML\]|bypassSecurityTrust/i.test(addedCode)) riskySignals.push('innerHTML / DOM');
  if (/\bHttpClient\b/.test(addedCode)) riskySignals.push('HttpClient');
  if (/\b(localStorage|sessionStorage)\b/.test(addedCode)) riskySignals.push('Web Storage');
  if (/\bas\s+any\b|:\s*any\b|@ts-ignore/.test(addedCode)) riskySignals.push('any / @ts-ignore');

  if (riskySignals.length > 0) {
    score += Math.min(25, 10 + riskySignals.length * 5);
    reasons.push(`Phát hiện mẫu nhạy cảm: ${riskySignals.join(', ')}`);
  }

  if (totalChurn >= 250) {
    score += 22;
    reasons.push(`Khối lượng thay đổi rất lớn (+${totalAdditions}/-${totalDeletions} dòng)`);
  } else if (totalChurn >= 100) {
    score += 12;
    reasons.push(`Khối lượng thay đổi đáng kể (+${totalAdditions}/-${totalDeletions} dòng)`);
  }

  // Lower priority for pure i18n / config / spec / style-only units,
  // EXCEPT sensitive CI/CD, Dockerfile, package.json, or proxy config files (S1-C2-15)
  const SENSITIVE_CONFIG_RE =
    /(?:^|\/)(?:\.github\/workflows\/|dockerfile(?:\.|$)|package\.json$|proxy\.conf\.)/i;
  const hasSensitiveConfig = files.some((f) => SENSITIVE_CONFIG_RE.test(f.path.replace(/\\/g, '/')));
  const onlyLowRiskFiles =
    !hasSensitiveConfig &&
    riskySignals.length === 0 &&
    files.every(
      (f) =>
        f.role === 'spec' ||
        f.role === 'i18n' ||
        f.role === 'component-scss' ||
        f.role === 'config',
    );
  if (onlyLowRiskFiles) {
    score = Math.min(score, totalChurn >= 150 ? 35 : 22);
    if (reasons.length === 0) {
      reasons.push('Chỉ thay đổi test / style / i18n / cấu hình');
    }
  }

  const riskScore = Math.max(1, Math.min(100, score));
  let riskTier: RiskTier;
  if (riskScore >= 75) riskTier = 'critical';
  else if (riskScore >= 50) riskTier = 'high';
  else if (riskScore >= 25) riskTier = 'medium';
  else riskTier = 'low';

  if (reasons.length === 0) {
    reasons.push(`Thay đổi ${totalAdditions + totalDeletions} dòng`);
  }

  return { riskScore, riskTier, riskReasons: reasons };
}

function makeUnitId(kind: string, basePath: string): string {
  const slug = basePath
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return `unit-${kind}-${slug || 'root'}`;
}

export function groupIntoAngularUnits(files: ParsedFileDiff[]): {
  units: AngularUnit[];
  clusters: FeatureCluster[];
} {
  const componentGroups = new Map<string, ParsedFileDiff[]>();
  const standaloneFiles: ParsedFileDiff[] = [];

  for (const file of files) {
    const compBase = getComponentBasePath(file.path);
    if (compBase) {
      const existing = componentGroups.get(compBase) ?? [];
      existing.push(file);
      componentGroups.set(compBase, existing);
    } else {
      standaloneFiles.push(file);
    }
  }

  const units: AngularUnit[] = [];
  const usedIds = new Set<string>();

  const uniqueId = (candidate: string): string => {
    let id = candidate;
    let n = 2;
    while (usedIds.has(id)) {
      id = `${candidate}-${n++}`;
    }
    usedIds.add(id);
    return id;
  };

  // Build component-triplet units
  for (const [basePath, groupFiles] of componentGroups.entries()) {
    // Sort triplet files cleanly: .component.ts, .component.html, .component.scss, .component.spec.ts
    const roleOrder: Record<string, number> = {
      'component-ts': 0,
      'component-html': 1,
      'component-scss': 2,
      spec: 3,
    };
    groupFiles.sort((a, b) => (roleOrder[a.role] ?? 9) - (roleOrder[b.role] ?? 9));

    const tsFile = groupFiles.find((f) => f.role === 'component-ts');
    const derivedName =
      extractClassNameFromTs(tsFile?.newContent) ??
      `${toPascalCase(path.posix.basename(basePath))}Component`;

    const featureCluster = inferFeatureCluster(basePath);
    const { riskScore, riskTier, riskReasons } = computeRisk(
      'component-triplet',
      groupFiles,
      basePath,
    );

    units.push({
      id: uniqueId(makeUnitId('comp', basePath)),
      name: derivedName,
      basePath,
      featureCluster,
      kind: 'component-triplet',
      riskTier,
      riskScore,
      riskReasons,
      files: groupFiles,
      totalAdditions: groupFiles.reduce((s, f) => s + f.additions, 0),
      totalDeletions: groupFiles.reduce((s, f) => s + f.deletions, 0),
      blastRadius: [],
      findingCounts: {
        duplicate: 0,
        structure: 0,
        consistency: 0,
        ast: 0,
        ai: 0,
        total: 0,
      },
    });
  }

  // Build non-triplet units
  for (const file of standaloneFiles) {
    const kind = mapFileToUnitKind(file);
    const featureCluster = inferFeatureCluster(file.path);
    const { riskScore, riskTier, riskReasons } = computeRisk(kind, [file], file.path);

    const tsClass =
      kind === 'service' || kind === 'routing-auth'
        ? extractClassNameFromTs(file.newContent)
        : undefined;
    const displayName = tsClass ?? path.posix.basename(file.path);

    units.push({
      id: uniqueId(makeUnitId(kind, file.path)),
      name: displayName,
      basePath: file.path,
      featureCluster,
      kind,
      riskTier,
      riskScore,
      riskReasons,
      files: [file],
      totalAdditions: file.additions,
      totalDeletions: file.deletions,
      blastRadius: [],
      findingCounts: {
        duplicate: 0,
        structure: 0,
        consistency: 0,
        ast: 0,
        ai: 0,
        total: 0,
      },
    });
  }

  // Sort units by riskScore desc, then name asc
  units.sort((a, b) => b.riskScore - a.riskScore || a.name.localeCompare(b.name));

  // Classify every unit into its architectural chapter and assign sequential readingOrder (1..N)
  assignReadingOrder(units);

  // Build FeatureCluster summary
  const clusterMap = new Map<string, AngularUnit[]>();
  for (const unit of units) {
    const list = clusterMap.get(unit.featureCluster) ?? [];
    list.push(unit);
    clusterMap.set(unit.featureCluster, list);
  }

  const clusters: FeatureCluster[] = [];
  for (const [clusterName, clusterUnits] of clusterMap.entries()) {
    let maxRiskTier: RiskTier = 'noise';
    let fileCount = 0;
    let additions = 0;
    let deletions = 0;

    for (const u of clusterUnits) {
      fileCount += u.files.length;
      additions += u.totalAdditions;
      deletions += u.totalDeletions;
      if (RISK_ORDER[u.riskTier] > RISK_ORDER[maxRiskTier]) {
        maxRiskTier = u.riskTier;
      }
    }

    clusters.push({
      id: clusterName,
      name: clusterName,
      unitIds: clusterUnits.map((u) => u.id),
      fileCount,
      additions,
      deletions,
      maxRiskTier,
      findingCount: 0,
    });
  }

  clusters.sort(
    (a, b) =>
      RISK_ORDER[b.maxRiskTier] - RISK_ORDER[a.maxRiskTier] ||
      b.fileCount - a.fileCount ||
      a.name.localeCompare(b.name),
  );

  return { units, clusters };
}
