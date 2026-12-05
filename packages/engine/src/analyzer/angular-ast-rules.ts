import path from 'node:path';
import {
  ASTWithSource,
  BindingPipe,
  Call,
  ImplicitReceiver,
  PropertyRead,
  RecursiveAstVisitor,
  SafeCall,
  SafePropertyRead,
  ThisReceiver,
  TmplAstBoundAttribute,
  TmplAstBoundText,
  TmplAstForLoopBlock,
  TmplAstRecursiveVisitor,
  TmplAstTemplate,
  parseTemplate,
  tmplAstVisitAll,
  type AST,
} from '@angular/compiler';
import { Minimatch } from 'minimatch';
import ts from 'typescript';
import type {
  Finding,
  ParsedFileDiff,
  RepoDNA,
  ReviewRule,
} from '@prism/shared';
import { getOrParseSourceFile } from './repo-dna.js';

const minimatchCache = new Map<string, Minimatch>();

function getCompiledMinimatch(pattern: string): Minimatch {
  let mm = minimatchCache.get(pattern);
  if (!mm) {
    mm = new Minimatch(pattern, { dot: true, matchBase: true });
    if (minimatchCache.size > 512) {
      minimatchCache.clear();
    }
    minimatchCache.set(pattern, mm);
  }
  return mm;
}

interface CompiledGlobs {
  positives: Minimatch[];
  negatives: Minimatch[];
}

function compileGlobs(globs: string[]): CompiledGlobs {
  const positives: Minimatch[] = [];
  const negatives: Minimatch[] = [];
  for (const g of globs) {
    if (g.startsWith('!')) {
      negatives.push(getCompiledMinimatch(g.slice(1)));
    } else {
      positives.push(getCompiledMinimatch(g));
    }
  }
  return { positives, negatives };
}

function matchesCompiledGlobs(normPath: string, compiled: CompiledGlobs): boolean {
  if (compiled.positives.length === 0 && compiled.negatives.length === 0) return true;
  const matchedPositive =
    compiled.positives.length === 0 ||
    compiled.positives.some((mm) => mm.match(normPath));
  if (!matchedPositive) return false;
  return !compiled.negatives.some((mm) => mm.match(normPath));
}

function getAddedLines(file: ParsedFileDiff): Set<number> {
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

const MAX_ANY_FINDINGS_PER_FILE = 8;
const MAX_SCSS_HEX_FINDINGS_PER_FILE = 6;

function firstAddedLine(addedLines: Set<number>): number {
  if (addedLines.size === 0) return 1;
  let min = Infinity;
  for (const ln of addedLines) {
    if (ln < min) min = ln;
  }
  return Number.isFinite(min) ? min : 1;
}

function lineOfNode(sf: ts.SourceFile, node: ts.Node): number {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

function snippetAt(contentLines: string[] | undefined, line: number): string | undefined {
  if (!contentLines) return undefined;
  return contentLines[line - 1]?.trim();
}

function extractFeatureName(filePath: string): string | null {
  const norm = filePath.replace(/\\/g, '/');
  const match = norm.match(/(?:^|\/)features\/([^/]+)\//i);
  return match?.[1] ?? null;
}

function hasSafeUnsubscribePipe(subscribeCall: ts.CallExpression, sf: ts.SourceFile): boolean {
  if (!ts.isPropertyAccessExpression(subscribeCall.expression)) return false;
  const receiver = subscribeCall.expression.expression;

  // Walk up chained calls looking for `.pipe(...)`
  let cur: ts.Expression = receiver;
  while (ts.isCallExpression(cur)) {
    if (ts.isPropertyAccessExpression(cur.expression) && cur.expression.name.text === 'pipe') {
      const pipeText = cur.arguments.map((a) => a.getText(sf)).join(' ');
      if (
        /\b(takeUntilDestroyed|takeUntil|first|last|single)\s*\(/.test(pipeText) ||
        /\btake\s*\(\s*1\s*\)/.test(pipeText)
      ) {
        return true;
      }
    }
    if (ts.isPropertyAccessExpression(cur.expression)) {
      cur = cur.expression.expression;
    } else {
      break;
    }
  }

  return false;
}

function classHasUnsubscribeInNgOnDestroy(cls: ts.ClassDeclaration, sf: ts.SourceFile): boolean {
  for (const member of cls.members) {
    if (
      ts.isMethodDeclaration(member) &&
      member.name.getText(sf) === 'ngOnDestroy' &&
      member.body
    ) {
      const bodyText = member.body.getText(sf);
      if (
        /\.unsubscribe\s*\(/.test(bodyText) ||
        /(\.next\s*\([^)]*\)[\s\S]*\.complete\s*\()/.test(bodyText)
      ) {
        return true;
      }
    }
  }
  return false;
}

function isStoredIntoSubscription(subscribeCall: ts.CallExpression, sf: ts.SourceFile): boolean {
  const parent = subscribeCall.parent;
  if (!parent) return false;
  // this.sub = obs$.subscribe(...) or const sub = obs$.subscribe(...)
  if (ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
    return true;
  }
  if (ts.isVariableDeclaration(parent)) {
    return true;
  }
  // this.subs.add(obs$.subscribe(...)) or this.subs.push(obs$.subscribe(...))
  if (
    ts.isCallExpression(parent) &&
    ts.isPropertyAccessExpression(parent.expression) &&
    (parent.expression.name.text === 'add' || parent.expression.name.text === 'push')
  ) {
    const targetText = parent.expression.expression.getText(sf);
    if (/sub/i.test(targetText)) return true;
  }
  return false;
}

function findEnclosingClass(node: ts.Node): ts.ClassDeclaration | undefined {
  let cur: ts.Node | undefined = node.parent;
  while (cur) {
    if (ts.isClassDeclaration(cur)) return cur;
    cur = cur.parent;
  }
  return undefined;
}

function hasComponentDecorator(cls: ts.ClassDeclaration, sf: ts.SourceFile): boolean {
  if (!ts.canHaveDecorators(cls)) return false;
  const decs = ts.getDecorators(cls) ?? [];
  return decs.some(
    (d) => ts.isCallExpression(d.expression) && d.expression.expression.getText(sf) === 'Component',
  );
}

function collectSignalNamesFromTs(
  tsInfo?: { path: string; content: string },
  sourceFileCache?: Map<string, ts.SourceFile>,
): Set<string> {
  const names = new Set<string>();
  if (!tsInfo) return names;
  const sf = getOrParseSourceFile(tsInfo.path, tsInfo.content, sourceFileCache);

  const SIGNAL_CREATORS = new Set([
    'signal',
    'computed',
    'input',
    'input.required',
    'model',
    'model.required',
    'viewChild',
    'viewChild.required',
    'viewChildren',
    'contentChild',
    'contentChild.required',
    'contentChildren',
    'toSignal',
    'linkedSignal',
    'resource',
    'rxResource',
  ]);

  const visit = (node: ts.Node): void => {
    if (ts.isPropertyDeclaration(node) && node.initializer) {
      const propName = node.name.getText(sf).replace(/^['"]|['"]$/g, '');
      if (ts.isCallExpression(node.initializer)) {
        const callee = node.initializer.expression.getText(sf);
        if (SIGNAL_CREATORS.has(callee) || callee.endsWith('.asReadonly')) {
          names.add(propName);
        }
      } else if (node.type && /\b(Signal|WritableSignal|InputSignal|ModelSignal)\b/.test(node.type.getText(sf))) {
        names.add(propName);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return names;
}

class TemplateCallFinder extends RecursiveAstVisitor {
  calls: Array<{ name: string; isZeroArg: boolean; exprText: string }> = [];

  override visitCall(ast: Call, context: unknown): void {
    this.recordCall(ast);
    super.visitCall(ast, context);
  }

  override visitSafeCall(ast: SafeCall, context: unknown): void {
    this.recordCall(ast);
    super.visitSafeCall(ast, context);
  }

  private recordCall(ast: Call | SafeCall): void {
    const rec = ast.receiver;
    if (rec instanceof PropertyRead || rec instanceof SafePropertyRead) {
      const target = rec.receiver;
      // Direct component method call: foo(...) or this.foo(...)
      if (target instanceof ImplicitReceiver || target instanceof ThisReceiver) {
        this.calls.push({
          name: rec.name,
          isZeroArg: ast.args.length === 0,
          exprText: `${rec.name}(${ast.args.length > 0 ? '...' : ''})`,
        });
      }
    }
  }
}

function unwrapAst(ast: AST): AST {
  if (ast instanceof ASTWithSource) return ast.ast;
  return ast;
}

function expressionHasSanitizerPipe(ast: AST): boolean {
  let found = false;
  class PipeFinder extends RecursiveAstVisitor {
    override visitPipe(pipe: BindingPipe, context: unknown): void {
      if (/(safe|sanitiz|trust|dom)/i.test(pipe.name)) {
        found = true;
      }
      super.visitPipe(pipe, context);
    }
  }
  unwrapAst(ast).visit(new PipeFinder());
  return found;
}

export function runAngularAstRules(
  files: ParsedFileDiff[],
  rules: ReviewRule[],
  dna: RepoDNA,
  runId: string,
  unitByFile: Map<string, string>,
  sourceFileCache?: Map<string, ts.SourceFile>,
): Finding[] {
  const enabledRules = new Map<string, { rule: ReviewRule; globs: CompiledGlobs }>();
  const customRegexRules: Array<{ rule: ReviewRule; globs: CompiledGlobs; regex: RegExp }> = [];

  for (const r of rules) {
    if (!r.enabled) continue;
    const compiled = compileGlobs(r.globs ?? []);
    enabledRules.set(r.id, { rule: r, globs: compiled });
    if (r.engine === 'ast-regex' && r.pattern) {
      try {
        customRegexRules.push({ rule: r, globs: compiled, regex: new RegExp(r.pattern) });
      } catch {
        // skip invalid user regex pattern
      }
    }
  }

  const findings: Finding[] = [];
  const emittedKeys = new Set<string>();

  const pushFinding = (f: Finding): void => {
    const key = `${f.ruleId}:${f.filePath}:${f.line}`;
    if (emittedKeys.has(key)) return;
    emittedKeys.add(key);
    findings.push(f);
  };

  // Map component base path -> .component.ts info so HTML rules know which members are Signals
  const tsByCompBase = new Map<string, { path: string; content: string }>();
  const signalNamesCache = new Map<string, Set<string>>();
  for (const f of files) {
    if (f.role === 'component-ts' && f.newContent) {
      const norm = f.path.replace(/\\/g, '/');
      const base = norm.replace(/\.component\.ts$/i, '');
      tsByCompBase.set(base, { path: norm, content: f.newContent });
    }
  }

  const ruleApplies = (ruleId: string, normPath: string): ReviewRule | undefined => {
    const entry = enabledRules.get(ruleId);
    if (!entry) return undefined;
    return matchesCompiledGlobs(normPath, entry.globs) ? entry.rule : undefined;
  };

  for (const file of files) {
    if (file.status === 'deleted' || file.isNoise || file.isBinary) continue;

    const unitId = unitByFile.get(file.path) ?? file.path;
    const addedLines = getAddedLines(file);
    const content = file.newContent;
    const contentLines = content ? content.split('\n') : undefined;
    const normPath = file.path.replace(/\\/g, '/');

    // ------------------------------------------------------------------
    // 1. struct-scattered-constants
    // ------------------------------------------------------------------
    const scatteredRule = ruleApplies('struct-scattered-constants', normPath);
    if (scatteredRule && file.status === 'added') {
      const dir = path.posix.dirname(normPath);
      const allowedConstDirs = dna.goldenPatterns.sharedConstantsDirs;
      const inSharedConst =
        /(^|\/)(shared|core|common)\/constants(\/|$)/i.test(dir) ||
        /(^|\/)constants(\/|$)/i.test(dir) ||
        allowedConstDirs.some((d) => dir === d || dir.startsWith(`${d}/`));

      if (!inSharedConst) {
        const recDir = allowedConstDirs[0] ?? 'src/app/shared/constants';
        const line = firstAddedLine(addedLines);
        pushFinding({
          id: `ast-scattered-const-${runId}-${normPath}-${line}`,
          runId,
          unitId,
          filePath: normPath,
          line,
          side: 'RIGHT',
          category: scatteredRule.category,
          severity: scatteredRule.severity,
          source: 'ast-100',
          ruleId: scatteredRule.id,
          ruleName: scatteredRule.name,
          title: `File constant \`${path.posix.basename(normPath)}\` đặt sai thư mục chuẩn`,
          message: `File constant mới được tạo trong \`${dir}\` thay vì thư mục constants chuẩn của dự án (\`${recDir}\`). Tạo file constant rải rác trong thư mục component/feature dễ gây trùng lặp và khó tái sử dụng.`,
          suggestion: `Di chuyển file vào \`${recDir}/${path.posix.basename(normPath)}\` hoặc gộp vào file constant chung hiện có.`,
          codeSnippet: snippetAt(contentLines, line),
          decision: 'pending',
          verified: true,
          confidence: 1.0,
        });
      }
    }

    // ------------------------------------------------------------------
    // 2. struct-model-placement
    // ------------------------------------------------------------------
    const modelPlacementRule = ruleApplies('struct-model-placement', normPath);
    if (modelPlacementRule && /(^|\/)components\//i.test(normPath)) {
      const line = firstAddedLine(addedLines);
      const recDir = dna.goldenPatterns.sharedModelsDirs[0] ?? 'src/app/shared/models';
      pushFinding({
        id: `ast-model-placement-${runId}-${normPath}-${line}`,
        runId,
        unitId,
        filePath: normPath,
        line,
        side: 'RIGHT',
        category: modelPlacementRule.category,
        severity: modelPlacementRule.severity,
        source: 'ast-100',
        ruleId: modelPlacementRule.id,
        ruleName: modelPlacementRule.name,
        title: `File model \`${path.posix.basename(normPath)}\` nằm trong thư mục components/`,
        message: `File model/interface/DTO không nên đặt lẫn trong thư mục \`components/\`. Hãy tách ra thư mục \`models/\` của feature hoặc \`${recDir}\`.`,
        suggestion: `Chuyển file sang thư mục \`models/\` tương ứng (ví dụ \`${recDir}\`).`,
        codeSnippet: snippetAt(contentLines, line),
        decision: 'pending',
        verified: true,
        confidence: 1.0,
      });
    }

    // ------------------------------------------------------------------
    // TypeScript AST Rules
    // ------------------------------------------------------------------
    if (normPath.endsWith('.ts') && content) {
      const sf = getOrParseSourceFile(normPath, content, sourceFileCache);

      const crossFeatRule = ruleApplies('struct-cross-feature-import', normPath);
      const subscribeLeakRule = ruleApplies('ng-rxjs-subscribe-leak', normPath);
      const nestedSubRule = ruleApplies('ng-nested-subscribe', normPath);
      const missingOnPushRule = ruleApplies('ng-missing-onpush', normPath);
      const directHttpRule = ruleApplies('ng-component-direct-http', normPath);
      const anyRule = ruleApplies('ts-explicit-any-or-ignore', normPath);
      const consoleRule = ruleApplies('ts-console-log', normPath);

      const currentFeature = extractFeatureName(normPath);

      // 3. struct-cross-feature-import
      if (crossFeatRule && currentFeature) {
        for (const stmt of sf.statements) {
          if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
          const line = lineOfNode(sf, stmt);
          if (file.status !== 'added' && !addedLines.has(line)) continue;

          const spec = stmt.moduleSpecifier.text;
          let targetResolved: string | null = null;
          if (spec.startsWith('.')) {
            targetResolved = path.posix.normalize(path.posix.join(path.posix.dirname(normPath), spec));
          } else if (/^@features\//i.test(spec)) {
            targetResolved = spec.replace(/^@features\//i, 'src/app/features/');
          } else if (spec.includes('features/')) {
            targetResolved = spec;
          }

          if (targetResolved) {
            const targetFeature = extractFeatureName(targetResolved);
            if (targetFeature && targetFeature !== currentFeature) {
              const isPublicBarrel =
                /\/features\/[^/]+(\/(index|public-api))?$/i.test(targetResolved);
              if (!isPublicBarrel) {
                pushFinding({
                  id: `ast-cross-feat-${runId}-${normPath}-${line}`,
                  runId,
                  unitId,
                  filePath: normPath,
                  line,
                  side: 'RIGHT',
                  category: crossFeatRule.category,
                  severity: crossFeatRule.severity,
                  source: 'ast-100',
                  ruleId: crossFeatRule.id,
                  ruleName: crossFeatRule.name,
                  title: `Import chéo nội bộ từ feature \`${targetFeature}\` vào \`${currentFeature}\``,
                  message: `Feature \`${currentFeature}\` đang import trực tiếp file nội bộ \`${spec}\` thuộc feature \`${targetFeature}\`. Điều này gây coupling chặt giữa các feature module.`,
                  suggestion: `Chuyển symbol dùng chung sang \`shared/\` hoặc export qua public API \`features/${targetFeature}/index.ts\`.`,
                  codeSnippet: snippetAt(contentLines, line),
                  decision: 'pending',
                  verified: true,
                  confidence: 1.0,
                });
              }
            }
          }
        }
      }

      // Walk full TS AST for remaining TS rules
      const subscribeStack: ts.CallExpression[] = [];
      const anyFindingsByLine = new Map<number, Finding>();

      const visitTs = (node: ts.Node): void => {
        let pushedSubscribe = false;

        // @Component checks: ng-missing-onpush & ng-component-direct-http
        if (ts.isClassDeclaration(node) && hasComponentDecorator(node, sf)) {
          const decs = ts.getDecorators(node) ?? [];
          for (const dec of decs) {
            if (
              missingOnPushRule &&
              ts.isCallExpression(dec.expression) &&
              dec.expression.expression.getText(sf) === 'Component'
            ) {
              const decLine = lineOfNode(sf, dec);
              const arg = dec.expression.arguments[0];
              if (arg && ts.isObjectLiteralExpression(arg)) {
                const cdProp = arg.properties.find(
                  (p) =>
                    ts.isPropertyAssignment(p) &&
                    p.name.getText(sf).replace(/^['"]|['"]$/g, '') === 'changeDetection',
                );
                const hasOnPush =
                  cdProp &&
                  ts.isPropertyAssignment(cdProp) &&
                  cdProp.initializer.getText(sf).includes('OnPush');
                if (!hasOnPush && (file.status === 'added' || addedLines.has(decLine))) {
                  pushFinding({
                    id: `ast-onpush-${runId}-${normPath}-${decLine}`,
                    runId,
                    unitId,
                    filePath: normPath,
                    line: decLine,
                    side: 'RIGHT',
                    category: missingOnPushRule.category,
                    severity: missingOnPushRule.severity,
                    source: 'ast-100',
                    ruleId: missingOnPushRule.id,
                    ruleName: missingOnPushRule.name,
                    title: `Component \`${node.name?.text ?? ''}\` thiếu ChangeDetectionStrategy.OnPush`,
                    message:
                      'Component không khai báo `changeDetection: ChangeDetectionStrategy.OnPush`, khiến Angular kiểm tra lại toàn bộ cây component ở mỗi sự kiện.',
                    suggestion:
                      'Thêm `changeDetection: ChangeDetectionStrategy.OnPush` vào `@Component({ ... })`.',
                    codeSnippet: snippetAt(contentLines, decLine),
                    decision: 'pending',
                    verified: true,
                    confidence: 1.0,
                  });
                }
              }
            }
          }

          // Check direct HttpClient in constructor parameters
          if (directHttpRule) {
            for (const member of node.members) {
              if (ts.isConstructorDeclaration(member)) {
                for (const p of member.parameters) {
                  if (p.type?.getText(sf) === 'HttpClient') {
                    const line = lineOfNode(sf, p);
                    if (file.status === 'added' || addedLines.has(line)) {
                      pushFinding({
                        id: `ast-comp-http-${runId}-${normPath}-${line}`,
                        runId,
                        unitId,
                        filePath: normPath,
                        line,
                        side: 'RIGHT',
                        category: directHttpRule.category,
                        severity: directHttpRule.severity,
                        source: 'ast-100',
                        ruleId: directHttpRule.id,
                        ruleName: directHttpRule.name,
                        title: 'Component inject trực tiếp HttpClient',
                        message:
                          'Component vi phạm phân tầng kiến trúc khi inject trực tiếp `HttpClient` thay vì gọi qua Service hoặc Facade.',
                        suggestion:
                          'Tạo hoặc tái sử dụng một `@Injectable()` Service để gọi API, sau đó inject Service đó vào Component.',
                        codeSnippet: snippetAt(contentLines, line),
                        decision: 'pending',
                        verified: true,
                        confidence: 1.0,
                      });
                    }
                  }
                }
              }
            }
          }
        }

        // CallExpression checks: inject(HttpClient), .subscribe(), console.log()
        if (ts.isCallExpression(node)) {
          const calleeText = node.expression.getText(sf);

          // ng-component-direct-http via inject(HttpClient)
          if (
            directHttpRule &&
            calleeText === 'inject' &&
            node.arguments[0]?.getText(sf) === 'HttpClient'
          ) {
            const enclosingCls = findEnclosingClass(node);
            if (enclosingCls && hasComponentDecorator(enclosingCls, sf)) {
              const line = lineOfNode(sf, node);
              if (file.status === 'added' || addedLines.has(line)) {
                pushFinding({
                  id: `ast-comp-http-${runId}-${normPath}-${line}`,
                  runId,
                  unitId,
                  filePath: normPath,
                  line,
                  side: 'RIGHT',
                  category: directHttpRule.category,
                  severity: directHttpRule.severity,
                  source: 'ast-100',
                  ruleId: directHttpRule.id,
                  ruleName: directHttpRule.name,
                  title: 'Component inject trực tiếp HttpClient',
                  message:
                    'Component đang gọi `inject(HttpClient)` trực tiếp, vi phạm phân tầng kiến trúc Angular.',
                  suggestion:
                    'Đưa logic gọi HTTP vào Service/Facade riêng và inject Service đó vào Component.',
                  codeSnippet: snippetAt(contentLines, line),
                  decision: 'pending',
                  verified: true,
                  confidence: 1.0,
                });
              }
            }
          }

          // .subscribe(...) checks
          if (
            ts.isPropertyAccessExpression(node.expression) &&
            node.expression.name.text === 'subscribe'
          ) {
            const subLine = lineOfNode(sf, node.expression.name);

            // ng-nested-subscribe
            if (nestedSubRule && subscribeStack.length > 0 && addedLines.has(subLine)) {
              pushFinding({
                id: `ast-nested-sub-${runId}-${normPath}-${subLine}`,
                runId,
                unitId,
                filePath: normPath,
                line: subLine,
                side: 'RIGHT',
                category: nestedSubRule.category,
                severity: nestedSubRule.severity,
                source: 'ast-100',
                ruleId: nestedSubRule.id,
                ruleName: nestedSubRule.name,
                title: 'Nested .subscribe() bên trong callback của .subscribe()',
                message:
                  'Lồng `.subscribe()` bên trong `.subscribe()` dễ gây race condition, memory leak và khó kiểm soát thứ tự hủy stream.',
                suggestion:
                  'Chuyển sang RxJS higher-order operator như `switchMap`, `concatMap`, `exhaustMap` hoặc `mergeMap` trong `.pipe(...)`.',
                codeSnippet: snippetAt(contentLines, subLine),
                decision: 'pending',
                verified: true,
                confidence: 1.0,
              });
            }

            // ng-rxjs-subscribe-leak
            if (subscribeLeakRule && addedLines.has(subLine)) {
              const safePipe = hasSafeUnsubscribePipe(node, sf);
              const enclosingCls = findEnclosingClass(node);
              const safeDestroy =
                enclosingCls !== undefined &&
                isStoredIntoSubscription(node, sf) &&
                classHasUnsubscribeInNgOnDestroy(enclosingCls, sf);

              if (!safePipe && !safeDestroy) {
                pushFinding({
                  id: `ast-sub-leak-${runId}-${normPath}-${subLine}`,
                  runId,
                  unitId,
                  filePath: normPath,
                  line: subLine,
                  side: 'RIGHT',
                  category: subscribeLeakRule.category,
                  severity: subscribeLeakRule.severity,
                  source: 'ast-100',
                  ruleId: subscribeLeakRule.id,
                  ruleName: subscribeLeakRule.name,
                  title: 'RxJS .subscribe() không có cơ chế hủy subscription (Memory Leak)',
                  message:
                    'Lời gọi `.subscribe()` trong Component/Directive không đi kèm `takeUntilDestroyed()`, `takeUntil()`, `first()`, `take(1)` hoặc hủy subscription trong `ngOnDestroy()`.',
                  suggestion:
                    'Bổ sung `.pipe(takeUntilDestroyed(this.destroyRef))` (hoặc `async` pipe / `toSignal()`) trước `.subscribe()`.',
                  codeSnippet: snippetAt(contentLines, subLine),
                  decision: 'pending',
                  verified: true,
                  confidence: 1.0,
                });
              }
            }

            subscribeStack.push(node);
            pushedSubscribe = true;
          }

          // ts-console-log
          if (
            consoleRule &&
            ts.isPropertyAccessExpression(node.expression) &&
            node.expression.expression.getText(sf) === 'console' &&
            (node.expression.name.text === 'log' || node.expression.name.text === 'debug')
          ) {
            const line = lineOfNode(sf, node);
            if (addedLines.has(line)) {
              pushFinding({
                id: `ast-console-${runId}-${normPath}-${line}`,
                runId,
                unitId,
                filePath: normPath,
                line,
                side: 'RIGHT',
                category: consoleRule.category,
                severity: consoleRule.severity,
                source: 'ast-100',
                ruleId: consoleRule.id,
                ruleName: consoleRule.name,
                title: `Còn sót \`console.${node.expression.name.text}()\` trong code`,
                message: 'Câu lệnh debug `console.log` / `console.debug` cần được xóa trước khi merge PR.',
                suggestion: 'Xóa dòng debug này hoặc dùng LoggerService của dự án nếu cần ghi log.',
                codeSnippet: snippetAt(contentLines, line),
                decision: 'pending',
                verified: true,
                confidence: 1.0,
              });
            }
          }
        }

        // DebuggerStatement -> ts-console-log
        if (consoleRule && ts.isDebuggerStatement(node)) {
          const line = lineOfNode(sf, node);
          if (addedLines.has(line)) {
            pushFinding({
              id: `ast-debugger-${runId}-${normPath}-${line}`,
              runId,
              unitId,
              filePath: normPath,
              line,
              side: 'RIGHT',
              category: consoleRule.category,
              severity: consoleRule.severity,
              source: 'ast-100',
              ruleId: consoleRule.id,
              ruleName: consoleRule.name,
              title: 'Còn sót câu lệnh `debugger` trong code',
              message: 'Câu lệnh `debugger` sẽ tạm dừng thực thi trên trình duyệt người dùng khi mở DevTools.',
              suggestion: 'Xóa câu lệnh `debugger` này trước khi merge.',
              codeSnippet: snippetAt(contentLines, line),
              decision: 'pending',
              verified: true,
              confidence: 1.0,
            });
          }
        }

        // ts-explicit-any-or-ignore: AnyKeyword (catches `: any`, `as any`, `<any>`, `any[]`)
        // Emit at most 1 finding per line and cap per file below to keep messy files readable.
        if (anyRule && node.kind === ts.SyntaxKind.AnyKeyword) {
          const line = lineOfNode(sf, node);
          if (addedLines.has(line) && !anyFindingsByLine.has(line)) {
            anyFindingsByLine.set(line, {
              id: `ast-any-${runId}-${normPath}-${line}`,
              runId,
              unitId,
              filePath: normPath,
              line,
              side: 'RIGHT',
              category: anyRule.category,
              severity: anyRule.severity,
              source: 'ast-100',
              ruleId: anyRule.id,
              ruleName: anyRule.name,
              title: 'Sử dụng kiểu `any` làm mất an toàn kiểu TypeScript',
              message:
                'Khai báo kiểu `any` hoặc ép kiểu `as any` bỏ qua kiểm tra kiểu tĩnh của TypeScript, dễ gây lỗi runtime khó phát hiện.',
              suggestion: 'Thay `any` bằng interface/type cụ thể hoặc `unknown` kết hợp type guard.',
              codeSnippet: snippetAt(contentLines, line),
              decision: 'pending',
              verified: true,
              confidence: 1.0,
            });
          }
        }

        ts.forEachChild(node, visitTs);

        if (pushedSubscribe) {
          subscribeStack.pop();
        }
      };

      visitTs(sf);

      // Also check @ts-ignore / @ts-nocheck on added lines (at most 1 per line, capped per file)
      if (anyRule) {
        const lines = contentLines ?? [];
        for (const ln of addedLines) {
          if (anyFindingsByLine.has(ln)) continue;
          const text = lines[ln - 1] ?? '';
          if (/@ts-ignore\b|@ts-nocheck\b/.test(text)) {
            anyFindingsByLine.set(ln, {
              id: `ast-tsignore-${runId}-${normPath}-${ln}`,
              runId,
              unitId,
              filePath: normPath,
              line: ln,
              side: 'RIGHT',
              category: anyRule.category,
              severity: anyRule.severity,
              source: 'ast-100',
              ruleId: anyRule.id,
              ruleName: anyRule.name,
              title: 'Sử dụng `@ts-ignore` / `@ts-nocheck` bỏ qua lỗi biên dịch',
              message:
                'Chỉ thị `@ts-ignore` che giấu lỗi type thực sự thay vì sửa đúng kiểu dữ liệu.',
              suggestion: 'Xóa `@ts-ignore` và sửa lại type annotation cho đúng (hoặc dùng `@ts-expect-error` kèm lý do nếu thực sự bất khả kháng).',
              codeSnippet: text.trim(),
              decision: 'pending',
              verified: true,
              confidence: 1.0,
            });
          }
        }

        const sortedAnyFindings = Array.from(anyFindingsByLine.values()).sort(
          (a, b) => a.line - b.line,
        );
        const totalAnyInFile = sortedAnyFindings.length;
        const keptAny = sortedAnyFindings.slice(0, MAX_ANY_FINDINGS_PER_FILE);
        if (totalAnyInFile > MAX_ANY_FINDINGS_PER_FILE) {
          const extra = totalAnyInFile - MAX_ANY_FINDINGS_PER_FILE;
          const last = keptAny[keptAny.length - 1];
          last.message = `${last.message} (Còn thêm ${extra} dòng dùng \`any\` / \`@ts-ignore\` khác trong file này đã được ẩn bớt để tránh nhiễu.)`;
        }
        for (const f of keptAny) {
          pushFinding(f);
        }
      }
    }

    // ------------------------------------------------------------------
    // Angular HTML Template AST Rules
    // ------------------------------------------------------------------
    if (normPath.endsWith('.html') && content) {
      const tplMethodRule = ruleApplies('ng-template-method-call', normPath);
      const forTrackRule = ruleApplies('ng-for-missing-track', normPath);
      const xssRule = ruleApplies('ng-xss-innerhtml', normPath);

      if (tplMethodRule || forTrackRule || xssRule) {
        const compBase = normPath.replace(/\.component\.html$/i, '');
        let signalNames = signalNamesCache.get(compBase);
        if (!signalNames) {
          signalNames = collectSignalNamesFromTs(tsByCompBase.get(compBase), sourceFileCache);
          signalNamesCache.set(compBase, signalNames);
        }

        let parsedOk = false;
        try {
          const parsed = parseTemplate(content, normPath, {
            preserveWhitespaces: true,
          });

          if (parsed.nodes.length > 0) {
            parsedOk = true;
            const inspectBindingAst = (ast: AST, line: number): void => {
              if (!tplMethodRule || !addedLines.has(line)) return;
              const finder = new TemplateCallFinder();
              unwrapAst(ast).visit(finder);
              for (const call of finder.calls) {
                if (call.name === '$any') continue;
                // Exclude declared Angular Signals (e.g. `items()`, `totalPrice()`)
                if (call.isZeroArg && signalNames.has(call.name)) continue;

                pushFinding({
                  id: `ast-tpl-call-${runId}-${normPath}-${line}-${call.name}`,
                  runId,
                  unitId,
                  filePath: normPath,
                  line,
                  side: 'RIGHT',
                  category: tplMethodRule.category,
                  severity: tplMethodRule.severity,
                  source: 'ast-100',
                  ruleId: tplMethodRule.id,
                  ruleName: tplMethodRule.name,
                  title: `Gọi method \`${call.exprText}\` trực tiếp trong template HTML`,
                  message: `Biểu thức gọi hàm \`${call.exprText}\` trong template sẽ bị thực thi lại ở mọi chu kỳ Change Detection, gây suy giảm hiệu năng.`,
                  suggestion:
                    'Thay bằng `computed()` Signal trong Component hoặc một Pure `@Pipe` để cache kết quả tính toán.',
                  codeSnippet: snippetAt(contentLines, line),
                  decision: 'pending',
                  verified: true,
                  confidence: 1.0,
                });
              }
            };

            class TemplateRuleVisitor extends TmplAstRecursiveVisitor {
              override visitBoundText(text: TmplAstBoundText): void {
                const line = text.sourceSpan.start.line + 1;
                inspectBindingAst(text.value, line);
              }

              override visitBoundAttribute(attribute: TmplAstBoundAttribute): void {
                const line = attribute.sourceSpan.start.line + 1;
                // ng-xss-innerhtml
                if (
                  xssRule &&
                  attribute.name.toLowerCase() === 'innerhtml' &&
                  addedLines.has(line)
                ) {
                  if (!expressionHasSanitizerPipe(attribute.value)) {
                    pushFinding({
                      id: `ast-xss-${runId}-${normPath}-${line}`,
                      runId,
                      unitId,
                      filePath: normPath,
                      line,
                      side: 'RIGHT',
                      category: xssRule.category,
                      severity: xssRule.severity,
                      source: 'ast-100',
                      ruleId: xssRule.id,
                      ruleName: xssRule.name,
                      title: 'Binding `[innerHTML]` có nguy cơ XSS',
                      message:
                        'Gán trực tiếp biểu thức động vào `[innerHTML]` mà không qua sanitizer/pipe an toàn có thể dẫn đến lỗ hổng XSS.',
                      suggestion:
                        'Tránh dùng `[innerHTML]` (dùng interpolation `{{ ... }}` thay thế), hoặc làm sạch HTML qua `DomSanitizer` / Pure Sanitize Pipe đã kiểm duyệt.',
                      codeSnippet: snippetAt(contentLines, line),
                      decision: 'pending',
                      verified: true,
                      confidence: 1.0,
                    });
                  }
                }

                // ng-template-method-call on property bindings (NOT events!)
                inspectBindingAst(attribute.value, line);
              }

              override visitForLoopBlock(block: TmplAstForLoopBlock): void {
                if (forTrackRule) {
                  const line = block.sourceSpan.start.line + 1;
                  const trackSource = (block.trackBy.source ?? '').trim();
                  if (trackSource === '$index' && addedLines.has(line)) {
                    pushFinding({
                      id: `ast-for-track-${runId}-${normPath}-${line}`,
                      runId,
                      unitId,
                      filePath: normPath,
                      line,
                      side: 'RIGHT',
                      category: forTrackRule.category,
                      severity: forTrackRule.severity,
                      source: 'ast-100',
                      ruleId: forTrackRule.id,
                      ruleName: forTrackRule.name,
                      title: 'Vòng lặp `@for` đang dùng `track $index` thay vì định danh duy nhất',
                      message:
                        'Dùng `track $index` trên danh sách có thể thêm/xóa/sắp xếp lại sẽ làm Angular re-render sai state DOM và giảm hiệu năng.',
                      suggestion: `Thay \`track $index\` bằng khóa định danh duy nhất của phần tử, ví dụ \`track ${block.item.name}.id\`.`,
                      codeSnippet: snippetAt(contentLines, line),
                      decision: 'pending',
                      verified: true,
                      confidence: 1.0,
                    });
                  }
                }
                super.visitForLoopBlock(block);
              }

              override visitTemplate(template: TmplAstTemplate): void {
                if (forTrackRule) {
                  const hasNgFor = template.templateAttrs.some(
                    (attr) => attr.name === 'ngFor' || attr.name === 'ngForOf',
                  );
                  if (hasNgFor) {
                    const hasTrackBy = template.templateAttrs.some(
                      (attr) => attr.name === 'ngForTrackBy',
                    );
                    const line = template.sourceSpan.start.line + 1;
                    if (!hasTrackBy && addedLines.has(line)) {
                      pushFinding({
                        id: `ast-ngfor-track-${runId}-${normPath}-${line}`,
                        runId,
                        unitId,
                        filePath: normPath,
                        line,
                        side: 'RIGHT',
                        category: forTrackRule.category,
                        severity: forTrackRule.severity,
                        source: 'ast-100',
                        ruleId: forTrackRule.id,
                        ruleName: forTrackRule.name,
                        title: 'Directive `*ngFor` thiếu hàm `trackBy`',
                        message:
                          'Sử dụng `*ngFor` không có `trackBy` khiến Angular hủy và tạo lại toàn bộ DOM node mỗi khi mảng dữ liệu cập nhật.',
                        suggestion:
                          'Chuyển sang `@for (item of items; track item.id)` hoặc thêm `trackBy: trackById` vào `*ngFor`.',
                        codeSnippet: snippetAt(contentLines, line),
                        decision: 'pending',
                        verified: true,
                        confidence: 1.0,
                      });
                    }
                  }
                }
                super.visitTemplate(template);
              }
            }

            tmplAstVisitAll(new TemplateRuleVisitor(), parsed.nodes);
          }
        } catch {
          parsedOk = false;
        }

        // Resilient regex fallback if Angular template parser failed
        if (!parsedOk) {
          const lines = contentLines ?? [];
          for (const ln of addedLines) {
            const text = lines[ln - 1] ?? '';

            if (xssRule && /\[innerHTML\]\s*=/i.test(text) && !/\|\s*(safe|sanitiz)/i.test(text)) {
              pushFinding({
                id: `ast-xss-${runId}-${normPath}-${ln}`,
                runId,
                unitId,
                filePath: normPath,
                line: ln,
                side: 'RIGHT',
                category: xssRule.category,
                severity: xssRule.severity,
                source: 'ast-100',
                ruleId: xssRule.id,
                ruleName: xssRule.name,
                title: 'Binding `[innerHTML]` có nguy cơ XSS',
                message: 'Binding `[innerHTML]` không qua sanitizer có thể dẫn đến lỗ hổng XSS.',
                suggestion: 'Tránh `[innerHTML]` hoặc làm sạch qua `DomSanitizer` / Sanitize Pipe.',
                codeSnippet: text.trim(),
                decision: 'pending',
                verified: true,
                confidence: 1.0,
              });
            }

            if (forTrackRule) {
              if (/\*ngFor\s*=\s*["'][^"']*["']/.test(text) && !/trackBy\s*:/.test(text)) {
                pushFinding({
                  id: `ast-ngfor-track-${runId}-${normPath}-${ln}`,
                  runId,
                  unitId,
                  filePath: normPath,
                  line: ln,
                  side: 'RIGHT',
                  category: forTrackRule.category,
                  severity: forTrackRule.severity,
                  source: 'ast-100',
                  ruleId: forTrackRule.id,
                  ruleName: forTrackRule.name,
                  title: 'Directive `*ngFor` thiếu `trackBy`',
                  message: 'Vòng lặp `*ngFor` thiếu `trackBy` gây re-create DOM không cần thiết.',
                  suggestion: 'Chuyển sang `@for (...; track item.id)` hoặc thêm `trackBy`.',
                  codeSnippet: text.trim(),
                  decision: 'pending',
                  verified: true,
                  confidence: 1.0,
                });
              } else if (/@for\s*\([^)]*;\s*track\s+\$index\s*\)/.test(text)) {
                pushFinding({
                  id: `ast-for-track-${runId}-${normPath}-${ln}`,
                  runId,
                  unitId,
                  filePath: normPath,
                  line: ln,
                  side: 'RIGHT',
                  category: forTrackRule.category,
                  severity: forTrackRule.severity,
                  source: 'ast-100',
                  ruleId: forTrackRule.id,
                  ruleName: forTrackRule.name,
                  title: 'Vòng lặp `@for` đang dùng `track $index`',
                  message: 'Dùng `track $index` nên được thay bằng khóa định danh duy nhất `track item.id`.',
                  suggestion: 'Thay `track $index` bằng `track item.id`.',
                  codeSnippet: text.trim(),
                  decision: 'pending',
                  verified: true,
                  confidence: 1.0,
                });
              }
            }

            if (tplMethodRule) {
              const interpMatches = text.matchAll(/\{\{[^}]*\b([a-zA-Z_]\w*)\s*\(([^)]*)\)[^}]*\}\}/g);
              for (const m of interpMatches) {
                const fnName = m[1];
                const args = (m[2] ?? '').trim();
                if (fnName === '$any' || (!args && signalNames.has(fnName))) continue;
                pushFinding({
                  id: `ast-tpl-call-${runId}-${normPath}-${ln}-${fnName}`,
                  runId,
                  unitId,
                  filePath: normPath,
                  line: ln,
                  side: 'RIGHT',
                  category: tplMethodRule.category,
                  severity: tplMethodRule.severity,
                  source: 'ast-100',
                  ruleId: tplMethodRule.id,
                  ruleName: tplMethodRule.name,
                  title: `Gọi method \`${fnName}(...)\` trực tiếp trong template HTML`,
                  message: 'Gọi method trực tiếp trong template chạy lại ở mọi chu kỳ Change Detection.',
                  suggestion: 'Chuyển sang `computed()` Signal hoặc Pure `@Pipe`.',
                  codeSnippet: text.trim(),
                  decision: 'pending',
                  verified: true,
                  confidence: 1.0,
                });
              }
            }
          }
        }
      }
    }

    // ------------------------------------------------------------------
    // SCSS Hardcoded Hex Rule (at most 1 per line, capped at 6 per file)
    // ------------------------------------------------------------------
    const scssHexRule = ruleApplies('scss-hardcoded-hex', normPath);
    if (scssHexRule && content) {
      const baseLower = path.posix.basename(normPath).toLowerCase();
      const isTokenFile = /(variables|tokens|theme|palette|colors)/i.test(baseLower);
      if (!isTokenFile) {
        const lines = contentLines ?? [];
        const scssHexFindingsByLine = new Map<number, Finding>();
        for (const ln of addedLines) {
          if (scssHexFindingsByLine.has(ln)) continue;
          const rawLine = lines[ln - 1] ?? '';
          const trimmed = rawLine.trim();
          if (trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*')) {
            continue;
          }
          // Skip CSS custom property or SCSS variable definition lines
          if (/^\s*(--|\$)[a-zA-Z0-9_-]+\s*:/.test(rawLine)) {
            continue;
          }
          const codeWithoutInlineComment = rawLine.replace(/\/\/.*$/, '');
          const hexMatch = codeWithoutInlineComment.match(/#([0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})\b/);
          if (hexMatch) {
            scssHexFindingsByLine.set(ln, {
              id: `ast-scss-hex-${runId}-${normPath}-${ln}`,
              runId,
              unitId,
              filePath: normPath,
              line: ln,
              side: 'RIGHT',
              category: scssHexRule.category,
              severity: scssHexRule.severity,
              source: 'ast-100',
              ruleId: scssHexRule.id,
              ruleName: scssHexRule.name,
              title: `Hardcode mã màu \`${hexMatch[0]}\` trong SCSS`,
              message: `Sử dụng mã màu HEX trực tiếp \`${hexMatch[0]}\` làm khó bảo trì theme và phá vỡ sự đồng nhất Design System.`,
              suggestion: 'Thay bằng CSS variable (`var(--color-...)`) hoặc SCSS design token của dự án.',
              codeSnippet: trimmed,
              decision: 'pending',
              verified: true,
              confidence: 1.0,
            });
          }
        }

        const sortedHexFindings = Array.from(scssHexFindingsByLine.values()).sort(
          (a, b) => a.line - b.line,
        );
        const totalHexInFile = sortedHexFindings.length;
        const keptHex = sortedHexFindings.slice(0, MAX_SCSS_HEX_FINDINGS_PER_FILE);
        if (totalHexInFile > MAX_SCSS_HEX_FINDINGS_PER_FILE) {
          const extra = totalHexInFile - MAX_SCSS_HEX_FINDINGS_PER_FILE;
          const last = keptHex[keptHex.length - 1];
          last.message = `${last.message} (Còn thêm ${extra} dòng hardcode mã màu HEX khác trong file này đã được ẩn bớt để tránh nhiễu.)`;
        }
        for (const f of keptHex) {
          pushFinding(f);
        }
      }
    }

    // ------------------------------------------------------------------
    // Custom `ast-regex` Rules
    // ------------------------------------------------------------------
    if (customRegexRules.length > 0 && content) {
      const lines = contentLines ?? [];
      for (const { rule: customRule, globs, regex } of customRegexRules) {
        if (!matchesCompiledGlobs(normPath, globs)) continue;
        for (const ln of addedLines) {
          const text = lines[ln - 1] ?? '';
          if (regex.test(text)) {
            pushFinding({
              id: `ast-regex-${customRule.id}-${runId}-${normPath}-${ln}`,
              runId,
              unitId,
              filePath: normPath,
              line: ln,
              side: 'RIGHT',
              category: customRule.category,
              severity: customRule.severity,
              source: 'ast-100',
              ruleId: customRule.id,
              ruleName: customRule.name,
              title: customRule.name,
              message: customRule.description,
              suggestion: customRule.goodExample
                ? `Gợi ý sửa theo chuẩn:\n\`\`\`\n${customRule.goodExample}\n\`\`\``
                : undefined,
              codeSnippet: text.trim(),
              decision: 'pending',
              verified: true,
              confidence: 1.0,
            });
          }
        }
      }
    }
  }

  return findings;
}
