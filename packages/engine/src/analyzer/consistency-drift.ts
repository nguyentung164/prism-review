import ts from 'typescript';
import type {
  ConsistencyMetric,
  ConsistencyVariant,
  Finding,
  ParsedFileDiff,
  RepoDNA,
  ReviewRule,
} from '@prism/shared';
import { matchesRuleGlobs, stripInlineIgnoredFindings } from '../rules/loader.js';
import { getOrParseSourceFile } from './repo-dna.js';

interface StyleOccurrence {
  filePath: string;
  line: number;
  snippet?: string;
}

function getLine(sf: ts.SourceFile, node: ts.Node): number {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

function getNodeLineRange(sf: ts.SourceFile, node: ts.Node): { start: number; end: number } {
  const start = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
  const end = sf.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
  return { start, end };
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

function isRangeTouched(
  file: ParsedFileDiff,
  addedLines: Set<number>,
  startLine: number,
  endLine = startLine,
): boolean {
  if (file.status === 'added') return true;
  for (let ln = startLine; ln <= endLine; ln++) {
    if (addedLines.has(ln)) return true;
  }
  return false;
}

function getSnippet(contentLines: string[], line: number): string | undefined {
  return contentLines[line - 1]?.trim();
}

function buildVariants(
  aLabel: string,
  aFiles: StyleOccurrence[],
  bLabel: string,
  bFiles: StyleOccurrence[],
  canonicalLabel: string,
): ConsistencyVariant[] {
  const total = aFiles.length + bFiles.length;
  const variants: ConsistencyVariant[] = [];
  if (aFiles.length > 0) {
    variants.push({
      label: aLabel,
      count: aFiles.length,
      percentage: Math.round((aFiles.length / total) * 100),
      isCanonical: canonicalLabel === aLabel,
      files: aFiles.map((f) => f.filePath),
    });
  }
  if (bFiles.length > 0) {
    variants.push({
      label: bLabel,
      count: bFiles.length,
      percentage: Math.round((bFiles.length / total) * 100),
      isCanonical: canonicalLabel === bLabel,
      files: bFiles.map((f) => f.filePath),
    });
  }
  return variants;
}

function createDriftMetricAndFindings(opts: {
  id: string;
  ruleId: string;
  ruleName: string;
  name: string;
  description: string;
  aLabel: string;
  aOccurrences: StyleOccurrence[];
  bLabel: string;
  bOccurrences: StyleOccurrence[];
  canonicalLabel: string;
  hasClearRepoBaseline: boolean;
  repoBaseline: string;
  suggestionTemplate: (outlierLabel: string, canonicalLabel: string) => string;
  runId: string;
  unitByFile: Map<string, string>;
  rule?: ReviewRule;
}): { metric: ConsistencyMetric | null; findings: Finding[] } {
  const total = opts.aOccurrences.length + opts.bOccurrences.length;
  if (total === 0) return { metric: null, findings: [] };

  const variants = buildVariants(
    opts.aLabel,
    opts.aOccurrences,
    opts.bLabel,
    opts.bOccurrences,
    opts.canonicalLabel,
  );

  const outliers =
    opts.canonicalLabel === opts.aLabel ? opts.bOccurrences : opts.aOccurrences;
  const outlierLabel =
    opts.canonicalLabel === opts.aLabel ? opts.bLabel : opts.aLabel;

  // Only flag outliers if there is either a clear repo baseline OR intra-PR split (both variants present)
  const hasIntraPrSplit = opts.aOccurrences.length > 0 && opts.bOccurrences.length > 0;
  const effectiveOutliers =
    opts.hasClearRepoBaseline || hasIntraPrSplit ? outliers : [];

  const driftScore =
    total > 0 ? Math.round((effectiveOutliers.length / total) * 100) : 0;

  const metric: ConsistencyMetric = {
    id: opts.id,
    name: opts.name,
    description: opts.description,
    canonicalLabel: opts.canonicalLabel,
    repoBaseline: opts.repoBaseline,
    variants,
    outlierFiles: effectiveOutliers.map((o) => o.filePath),
    driftScore,
  };

  if (opts.rule && !opts.rule.enabled) {
    return { metric, findings: [] };
  }

  const scopedOutliers = opts.rule
    ? effectiveOutliers.filter((o) =>
        matchesRuleGlobs(o.filePath, opts.rule!.globs ?? [], opts.rule!.excludeGlobs),
      )
    : effectiveOutliers;

  const findings: Finding[] = scopedOutliers.map((o) => ({
    id: `drift-${opts.id}-${opts.runId}-${o.filePath}-${o.line}`,
    runId: opts.runId,
    unitId: opts.unitByFile.get(o.filePath) ?? o.filePath,
    filePath: o.filePath,
    line: o.line,
    side: 'RIGHT',
    category: 'consistency',
    severity: opts.rule?.severity ?? 'medium',
    source: 'ast-100',
    ruleId: opts.ruleId,
    ruleName: opts.rule?.name ?? opts.ruleName,
    title: `Lệch chuẩn ${opts.name}: dùng ${outlierLabel} thay vì ${opts.canonicalLabel}`,
    message: `File đang dùng \`${outlierLabel}\` trong khi chuẩn của dự án/PR là \`${opts.canonicalLabel}\` (Repo baseline: ${opts.repoBaseline}). Sự thiếu đồng nhất này thường xuất hiện khi code qua nhiều phiên làm việc khác nhau.`,
    suggestion: opts.suggestionTemplate(outlierLabel, opts.canonicalLabel),
    codeSnippet: o.snippet,
    decision: 'pending',
    verified: true,
    confidence: 1.0,
    ...(opts.rule?.mode === 'shadow' ? { shadow: true } : {}),
  }));

  return { metric, findings };
}

export function analyzeConsistencyDrift(
  files: ParsedFileDiff[],
  dna: RepoDNA,
  runId: string,
  unitByFile: Map<string, string>,
  sourceFileCache?: Map<string, ts.SourceFile>,
  rules?: ReviewRule[],
): { metrics: ConsistencyMetric[]; findings: Finding[] } {
  const gp = dna.goldenPatterns;
  const stats = gp.stats;
  const ruleById = new Map<string, ReviewRule>((rules ?? []).map((r) => [r.id, r]));
  const filesByPath = new Map<string, ParsedFileDiff>();
  for (const f of files) {
    filesByPath.set(f.path.replace(/\\/g, '/').replace(/^\.\//, ''), f);
  }

  // Buckets
  const diInject: StyleOccurrence[] = [];
  const diCtor: StyleOccurrence[] = [];

  const stateSignals: StyleOccurrence[] = [];
  const stateRxjs: StyleOccurrence[] = [];

  const cfModern: StyleOccurrence[] = [];
  const cfLegacy: StyleOccurrence[] = [];

  const cdOnPush: StyleOccurrence[] = [];
  const cdDefault: StyleOccurrence[] = [];

  const httpWrapper: StyleOccurrence[] = [];
  const httpDirect: StyleOccurrence[] = [];

  const baseApiName = gp.baseApiServiceName;

  for (const file of files) {
    if (file.status === 'deleted' || file.isNoise || file.isBinary) continue;
    if (!file.newContent) continue;

    const addedLines = getAddedLineSet(file);

    // HTML templates -> control flow drift (only touched lines on modified files)
    if (file.path.endsWith('.html')) {
      const content = file.newContent;
      const lines = content.split('\n');
      let modernLine: number | null = null;
      let legacyLine: number | null = null;

      for (let idx = 0; idx < lines.length; idx++) {
        const lineNum = idx + 1;
        if (!isRangeTouched(file, addedLines, lineNum)) continue;
        const l = lines[idx];
        if (modernLine === null && /@(if|for|switch)\s*\(/.test(l)) {
          modernLine = lineNum;
        }
        if (legacyLine === null && /\*ng(If|For|Switch)\b/.test(l)) {
          legacyLine = lineNum;
        }
      }

      if (legacyLine !== null) {
        cfLegacy.push({
          filePath: file.path,
          line: legacyLine,
          snippet: getSnippet(lines, legacyLine),
        });
      } else if (modernLine !== null) {
        cfModern.push({
          filePath: file.path,
          line: modernLine,
          snippet: getSnippet(lines, modernLine),
        });
      }
      continue;
    }

    // TypeScript files (skip specs)
    if (
      !file.path.endsWith('.ts') ||
      file.path.endsWith('.spec.ts') ||
      file.path.endsWith('.test.ts')
    ) {
      continue;
    }

    const content = file.newContent;
    const contentLines = content.split('\n');
    const sf = getOrParseSourceFile(file.path, content, sourceFileCache);

    let injectLine: number | null = null;
    let ctorDiLine: number | null = null;
    let signalLine: number | null = null;
    let subjectLine: number | null = null;
    let onPushLine: number | null = null;
    let defaultCdLine: number | null = null;
    let baseApiLine: number | null = null;
    let directHttpLine: number | null = null;
    let isBaseApiDefinition = false;

    const visit = (node: ts.Node): void => {
      if (ts.isClassDeclaration(node)) {
        const clsName = node.name?.text ?? '';
        if (baseApiName && clsName === baseApiName) {
          isBaseApiDefinition = true;
        }

        // Check @Component changeDetection (only touched decorator on modified files)
        if (ts.canHaveDecorators(node)) {
          const decs = ts.getDecorators(node) ?? [];
          for (const dec of decs) {
            if (!ts.isCallExpression(dec.expression)) continue;
            if (dec.expression.expression.getText(sf) !== 'Component') continue;
            const range = getNodeLineRange(sf, dec);
            if (!isRangeTouched(file, addedLines, range.start, range.end)) continue;
            const arg = dec.expression.arguments[0];
            if (arg && ts.isObjectLiteralExpression(arg)) {
              const cdProp = arg.properties.find(
                (p) =>
                  ts.isPropertyAssignment(p) &&
                  p.name.getText(sf).replace(/^['"]|['"]$/g, '') === 'changeDetection',
              );
              if (cdProp && ts.isPropertyAssignment(cdProp) && cdProp.initializer.getText(sf).includes('OnPush')) {
                onPushLine ??= range.start;
              } else {
                defaultCdLine ??= range.start;
              }
            }
          }
        }

        // Check constructor DI and direct HttpClient / BaseApiService in constructor
        for (const member of node.members) {
          if (ts.isConstructorDeclaration(member) && member.parameters.length > 0) {
            const ctorLine = getLine(sf, member);
            const lastParamEnd = getNodeLineRange(
              sf,
              member.parameters[member.parameters.length - 1],
            ).end;
            const hasDiParam = member.parameters.some(
              (p) =>
                p.type !== undefined ||
                (ts.canHaveModifiers(p) &&
                  ts.getModifiers(p)?.some(
                    (m) =>
                      m.kind === ts.SyntaxKind.PrivateKeyword ||
                      m.kind === ts.SyntaxKind.PublicKeyword ||
                      m.kind === ts.SyntaxKind.ProtectedKeyword ||
                      m.kind === ts.SyntaxKind.ReadonlyKeyword,
                  )),
            );
            if (hasDiParam && isRangeTouched(file, addedLines, ctorLine, lastParamEnd)) {
              ctorDiLine ??= ctorLine;
            }
            for (const p of member.parameters) {
              const pRange = getNodeLineRange(sf, p);
              if (!isRangeTouched(file, addedLines, pRange.start, pRange.end)) continue;
              const typeText = p.type?.getText(sf) ?? '';
              if (typeText === 'HttpClient') {
                directHttpLine ??= pRange.start;
              } else if (baseApiName && typeText === baseApiName) {
                baseApiLine ??= pRange.start;
              }
            }
          }
        }
      }

      if (ts.isCallExpression(node)) {
        const range = getNodeLineRange(sf, node);
        if (isRangeTouched(file, addedLines, range.start, range.end)) {
          const callee = node.expression.getText(sf);
          if (callee === 'inject') {
            injectLine ??= range.start;
            const firstArg = node.arguments[0]?.getText(sf) ?? '';
            if (firstArg === 'HttpClient') {
              directHttpLine ??= range.start;
            } else if (baseApiName && firstArg === baseApiName) {
              baseApiLine ??= range.start;
            }
          } else if (
            callee === 'signal' ||
            callee === 'computed' ||
            callee === 'input' ||
            callee === 'input.required' ||
            callee === 'model' ||
            callee === 'linkedSignal'
          ) {
            signalLine ??= range.start;
          }
        }
      }

      if (ts.isNewExpression(node)) {
        const range = getNodeLineRange(sf, node);
        if (isRangeTouched(file, addedLines, range.start, range.end)) {
          const exprText = node.expression.getText(sf);
          if (
            exprText === 'BehaviorSubject' ||
            exprText === 'Subject' ||
            exprText === 'ReplaySubject'
          ) {
            subjectLine ??= range.start;
          }
        }
      }

      ts.forEachChild(node, visit);
    };

    visit(sf);

    // Record DI style
    if (ctorDiLine !== null && injectLine === null) {
      diCtor.push({ filePath: file.path, line: ctorDiLine, snippet: getSnippet(contentLines, ctorDiLine) });
    } else if (injectLine !== null && ctorDiLine === null) {
      diInject.push({ filePath: file.path, line: injectLine, snippet: getSnippet(contentLines, injectLine) });
    } else if (injectLine !== null && ctorDiLine !== null) {
      // Mixed within the same file: record whichever differs from canonical later by adding to non-canonical bucket
      if (gp.diStyle === 'constructor') {
        diInject.push({ filePath: file.path, line: injectLine, snippet: getSnippet(contentLines, injectLine) });
      } else {
        diCtor.push({ filePath: file.path, line: ctorDiLine, snippet: getSnippet(contentLines, ctorDiLine) });
      }
    }

    // Record State style
    if (subjectLine !== null && signalLine === null) {
      stateRxjs.push({ filePath: file.path, line: subjectLine, snippet: getSnippet(contentLines, subjectLine) });
    } else if (signalLine !== null && subjectLine === null) {
      stateSignals.push({ filePath: file.path, line: signalLine, snippet: getSnippet(contentLines, signalLine) });
    } else if (signalLine !== null && subjectLine !== null) {
      if (gp.stateStyle === 'rxjs') {
        stateSignals.push({ filePath: file.path, line: signalLine, snippet: getSnippet(contentLines, signalLine) });
      } else {
        stateRxjs.push({ filePath: file.path, line: subjectLine, snippet: getSnippet(contentLines, subjectLine) });
      }
    }

    // Record Change Detection
    if (defaultCdLine !== null) {
      cdDefault.push({ filePath: file.path, line: defaultCdLine, snippet: getSnippet(contentLines, defaultCdLine) });
    } else if (onPushLine !== null) {
      cdOnPush.push({ filePath: file.path, line: onPushLine, snippet: getSnippet(contentLines, onPushLine) });
    }

    // Record HTTP Layer (exclude BaseApiService definition itself)
    if (!isBaseApiDefinition) {
      if (directHttpLine !== null) {
        httpDirect.push({
          filePath: file.path,
          line: directHttpLine,
          snippet: getSnippet(contentLines, directHttpLine),
        });
      } else if (baseApiLine !== null) {
        httpWrapper.push({
          filePath: file.path,
          line: baseApiLine,
          snippet: getSnippet(contentLines, baseApiLine),
        });
      }
    }
  }

  const metrics: ConsistencyMetric[] = [];
  const findings: Finding[] = [];

  // 1. DI style
  const diCanonical =
    gp.diStyle === 'inject'
      ? 'inject()'
      : gp.diStyle === 'constructor'
        ? 'constructor DI'
        : diInject.length >= diCtor.length
          ? 'inject()'
          : 'constructor DI';
  const diResult = createDriftMetricAndFindings({
    id: 'di-style',
    ruleId: 'drift-di-style',
    ruleName: 'Không đồng nhất kiểu Dependency Injection (inject() vs constructor)',
    name: 'Kiểu Dependency Injection',
    description: 'So sánh việc dùng inject() hiện đại với constructor injection truyền thống.',
    aLabel: 'inject()',
    aOccurrences: diInject,
    bLabel: 'constructor DI',
    bOccurrences: diCtor,
    canonicalLabel: diCanonical,
    hasClearRepoBaseline: gp.diStyle !== 'mixed',
    repoBaseline:
      gp.diStyle === 'mixed'
        ? `Hỗn hợp (${stats.injectCount} inject vs ${stats.constructorCount} constructor)`
        : `${gp.diStyle === 'inject' ? 'inject()' : 'constructor DI'} (${stats.injectCount} inject / ${stats.constructorCount} constructor)`,
    suggestionTemplate: (_outlier, canonical) =>
      canonical === 'inject()'
        ? 'Chuyển các dependency trong `constructor(...)` sang hàm `private readonly svc = inject(MyService);` để đồng nhất với repo.'
        : 'Chuyển các lời gọi `inject(...)` sang `constructor(private readonly svc: MyService)` để đồng nhất với repo.',
    runId,
    unitByFile,
    rule: ruleById.get('drift-di-style'),
  });
  if (diResult.metric) metrics.push(diResult.metric);
  findings.push(...diResult.findings);

  // 2. State management style
  const stateCanonical =
    gp.stateStyle === 'signals'
      ? 'Signals'
      : gp.stateStyle === 'rxjs'
        ? 'BehaviorSubject / Subject'
        : stateSignals.length >= stateRxjs.length
          ? 'Signals'
          : 'BehaviorSubject / Subject';
  const stateResult = createDriftMetricAndFindings({
    id: 'state-style',
    ruleId: 'drift-state-style',
    ruleName: 'Không đồng nhất quản lý state (Signals vs BehaviorSubject)',
    name: 'Quản lý State',
    description: 'So sánh việc quản lý state bằng Angular Signals với RxJS BehaviorSubject/Subject.',
    aLabel: 'Signals',
    aOccurrences: stateSignals,
    bLabel: 'BehaviorSubject / Subject',
    bOccurrences: stateRxjs,
    canonicalLabel: stateCanonical,
    hasClearRepoBaseline: gp.stateStyle !== 'mixed',
    repoBaseline:
      gp.stateStyle === 'mixed'
        ? `Hỗn hợp (${stats.signalsCount} Signals vs ${stats.behaviorSubjectCount} Subject)`
        : `${gp.stateStyle === 'signals' ? 'Signals' : 'RxJS Subject'} (${stats.signalsCount} Signals / ${stats.behaviorSubjectCount} Subject)`,
    suggestionTemplate: (_outlier, canonical) =>
      canonical === 'Signals'
        ? 'Chuyển state cục bộ từ `BehaviorSubject`/`Subject` sang `signal()` và `computed()` để đồng nhất với kiến trúc Signals của dự án.'
        : 'Cân nhắc đồng nhất cách quản lý state theo chuẩn RxJS của dự án.',
    runId,
    unitByFile,
    rule: ruleById.get('drift-state-style'),
  });
  if (stateResult.metric) metrics.push(stateResult.metric);
  findings.push(...stateResult.findings);

  // 3. Control flow style
  const cfCanonical =
    gp.controlFlowStyle === 'modern-at'
      ? '@if / @for'
      : gp.controlFlowStyle === 'structural-star'
        ? '*ngIf / *ngFor'
        : cfModern.length >= cfLegacy.length
          ? '@if / @for'
          : '*ngIf / *ngFor';
  const cfResult = createDriftMetricAndFindings({
    id: 'control-flow',
    ruleId: 'drift-template-control-flow',
    ruleName: 'Trộn lẫn cú pháp template (@if/@for vs *ngIf/*ngFor)',
    name: 'Cú pháp Control Flow Template',
    description: 'So sánh cú pháp built-in control flow (@if/@for) với structural directives cũ (*ngIf/*ngFor).',
    aLabel: '@if / @for',
    aOccurrences: cfModern,
    bLabel: '*ngIf / *ngFor',
    bOccurrences: cfLegacy,
    canonicalLabel: cfCanonical,
    hasClearRepoBaseline: gp.controlFlowStyle !== 'mixed',
    repoBaseline:
      gp.controlFlowStyle === 'mixed'
        ? `Hỗn hợp (${stats.modernControlFlowCount} @if/@for vs ${stats.legacyControlFlowCount} *ngIf/*ngFor)`
        : `${gp.controlFlowStyle === 'modern-at' ? '@if / @for' : '*ngIf / *ngFor'} (${stats.modernControlFlowCount} modern / ${stats.legacyControlFlowCount} legacy)`,
    suggestionTemplate: (_outlier, canonical) =>
      canonical === '@if / @for'
        ? 'Chuyển `*ngIf` / `*ngFor` sang cú pháp Angular mới `@if (...) { ... }` và `@for (item of items; track item.id) { ... }`.'
        : 'Đồng nhất cú pháp template với các file khác trong dự án.',
    runId,
    unitByFile,
    rule: ruleById.get('drift-template-control-flow'),
  });
  if (cfResult.metric) metrics.push(cfResult.metric);
  findings.push(...cfResult.findings);

  // 4. Change Detection strategy
  const cdCanonical =
    gp.changeDetectionDefault === 'OnPush'
      ? 'OnPush'
      : gp.changeDetectionDefault === 'Default'
        ? 'Default'
        : cdOnPush.length >= cdDefault.length
          ? 'OnPush'
          : 'Default';
  const cdResult = createDriftMetricAndFindings({
    id: 'change-detection',
    ruleId: 'drift-change-detection',
    ruleName: 'Không đồng nhất ChangeDetectionStrategy (OnPush vs Default)',
    name: 'Change Detection Strategy',
    description: 'So sánh tỷ lệ Component khai báo ChangeDetectionStrategy.OnPush và Default.',
    aLabel: 'OnPush',
    aOccurrences: cdOnPush,
    bLabel: 'Default',
    bOccurrences: cdDefault,
    canonicalLabel: cdCanonical,
    hasClearRepoBaseline: gp.changeDetectionDefault !== 'mixed',
    repoBaseline:
      stats.totalComponents > 0
        ? `${stats.onPushCount}/${stats.totalComponents} component dùng OnPush`
        : 'Chưa đủ dữ liệu component',
    suggestionTemplate: () =>
      'Thêm `changeDetection: ChangeDetectionStrategy.OnPush` vào decorator `@Component({...})` để đồng nhất và tối ưu hiệu năng.',
    runId,
    unitByFile,
    rule: ruleById.get('drift-change-detection'),
  });
  if (cdResult.metric) metrics.push(cdResult.metric);
  findings.push(...cdResult.findings);

  // 5. HTTP layer (BaseApiService vs direct HttpClient)
  if (baseApiName || (httpWrapper.length > 0 && httpDirect.length > 0)) {
    const wrapperLabel = baseApiName ?? 'BaseApiService';
    const httpResult = createDriftMetricAndFindings({
      id: 'http-layer',
      ruleId: 'drift-http-layer',
      ruleName: `Không đồng nhất tầng gọi HTTP (${wrapperLabel} vs HttpClient trực tiếp)`,
      name: 'Tầng gọi HTTP API',
      description: `So sánh gọi API qua ${wrapperLabel} chuẩn của dự án với inject HttpClient trực tiếp.`,
      aLabel: wrapperLabel,
      aOccurrences: httpWrapper,
      bLabel: 'HttpClient trực tiếp',
      bOccurrences: httpDirect,
      canonicalLabel: wrapperLabel,
      hasClearRepoBaseline: Boolean(baseApiName),
      repoBaseline: baseApiName
        ? `Chuẩn hóa qua ${baseApiName}`
        : 'Gọi qua Service wrapper',
      suggestionTemplate: () =>
        `Inject và sử dụng \`${wrapperLabel}\` thay vì gọi \`HttpClient\` trực tiếp để đảm bảo logging, error handling và auth headers thống nhất.`,
      runId,
      unitByFile,
      rule: ruleById.get('drift-http-layer'),
    });
    if (httpResult.metric) metrics.push(httpResult.metric);
    findings.push(...httpResult.findings);
  }

  return { metrics, findings: stripInlineIgnoredFindings(findings, filesByPath) };
}
