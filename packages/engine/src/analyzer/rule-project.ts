import ts from 'typescript';
import path from 'node:path';
import type { ParsedFileDiff } from '@prism/shared';

export interface RuleContext {
  root: string;
  load: () => ts.Program | undefined;
}

// Only offer automatic API substitutions when evaluation order and arity survive.
// Parsing the replacement as one expression also rejects injected trailing statements.
function preservesCall(before: string, after: string): boolean {
  const parse = (text: string) => {
    const sf = ts.createSourceFile('expression.ts', text, ts.ScriptTarget.Latest, true);
    const first = sf.statements[0];
    if (sf.statements.length !== 1 || !first || !ts.isExpressionStatement(first)) return;
    const expr = first.expression;
    if (!ts.isCallExpression(expr) && !ts.isNewExpression(expr)) return;
    return expr;
  };
  const from = parse(before);
  const to = parse(after);
  if (!from || !to || from.kind !== to.kind || ts.isOptionalChain(from) || ts.isOptionalChain(to)) return false;
  const isPath = (node: ts.Expression): boolean =>
    ts.isIdentifier(node) || node.kind === ts.SyntaxKind.ThisKeyword ||
    (ts.isPropertyAccessExpression(node) && isPath(node.expression));
  if (!isPath(from.expression) || !isPath(to.expression) ||
      from.expression.getText() === to.expression.getText()) return false;
  const args = from.arguments ?? [];
  const next = to.arguments ?? [];
  return args.length === next.length && args.every((arg, i) => arg.getText() === next[i].getText());
}

/** Load the compiler overlay only when a rule needs type information. */
export function createRuleProject(files: Pick<ParsedFileDiff, 'path' | 'newContent'>[],
  context?: RuleContext, warn?: (message: string) => void) {
  const root = context ? path.resolve(context.root) : '/';
  const normalize = (file: string) => path.resolve(root, file).replace(/\\/g, '/');
  let loaded = false;
  let base: ts.Program | undefined;
  function load() {
    if (loaded) return;
    loaded = true;
    try {
      base = context?.load();
      for (const source of base?.getSourceFiles() ?? []) {
        const key = normalize(source.fileName);
        if (!sources.has(key)) sources.set(key, ts.ScriptSnapshot.fromString(source.text));
      }
    } catch {
      warn?.('Không đọc được cấu hình TypeScript, chỉ kiểm tra trên các file của PR.');
    }
  }
  const sources = new Map<string, ts.IScriptSnapshot>();
  const versions = new Map<string, number>();
  for (const file of files) {
    if (typeof file.newContent === 'string' && /\.[cm]?[jt]sx?$/i.test(file.path)) {
      sources.set(normalize(file.path), ts.ScriptSnapshot.fromString(file.newContent));
    }
  }
  const service = ts.createLanguageService({
    getCompilationSettings: () => ({
      target: ts.ScriptTarget.Latest, module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler, jsx: ts.JsxEmit.Preserve,
      allowJs: true, checkJs: true, noLib: true, types: [], skipLibCheck: true,
      experimentalDecorators: true, strictNullChecks: true,
      ...base?.getCompilerOptions(), noEmit: true
    }),
    getCurrentDirectory: () => root,
    getDefaultLibFileName: () => 'lib.d.ts',
    getScriptFileNames: () => [...sources.keys()],
    getScriptSnapshot: name => sources.get(name),
    getScriptVersion: name => String(versions.get(name) ?? 0),
    fileExists: name => sources.has(name),
    readFile: name => {
      const snapshot = sources.get(name);
      return snapshot?.getText(0, snapshot.getLength());
    }
  });

  function angular(file: string) {
    load();
    const original = base?.getSourceFile(normalize(file));
    const snapshot = sources.get(normalize(file));
    const program = original && snapshot && original.text === snapshot.getText(0, snapshot.getLength())
      ? base : service.getProgram();
    const source = program?.getSourceFile(normalize(file));
    if (!program || !source) return;
    const checker = program.getTypeChecker();
    const calls = new Map<number, ts.CallExpression>();
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node)) calls.set(node.getStart(source), node);
      ts.forEachChild(node, visit);
    };
    visit(source);
    return {
      binding(index: number): string | undefined {
        const expr = calls.get(index)?.expression;
        if (!expr) return;
        const id = ts.isPropertyAccessExpression(expr) ? expr.expression : expr;
        const decl = checker.getSymbolAtLocation(id)?.declarations?.[0];
        if (!decl) return;
        if (ts.isImportSpecifier(decl) || ts.isNamespaceImport(decl)) {
          const imp = ts.isImportSpecifier(decl) ? decl.parent.parent.parent : decl.parent.parent;
          if (!ts.isImportDeclaration(imp) || !ts.isStringLiteral(imp.moduleSpecifier) ||
              imp.moduleSpecifier.text !== '@angular/core') return 'other';
          if (ts.isImportSpecifier(decl)) return (decl.propertyName ?? decl.name).text;
          if (ts.isPropertyAccessExpression(expr)) return expr.name.text;
        }
        return 'other';
      },
      receiver(index: number): 'signal' | 'other' | undefined {
        const expr = calls.get(index)?.expression;
        if (!expr || !ts.isPropertyAccessExpression(expr)) return;
        const type = checker.getTypeAtLocation(expr.expression);
        if (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return;
        const value = checker.getNonNullableType(type);
        if (value.getCallSignatures().length && value.getProperty('set') && value.getProperty('update')) return 'signal';
        if (!value.getCallSignatures().length && value.getProperty(expr.name.text)) return 'other';
      }
    };
  }

  // Include consumers of changed exports, including re-exports through barrel files.
  let consumers: Map<string, Set<string>> | undefined;
  function affected(name: string) {
    if (!consumers) {
      consumers = new Map();
      const program = service.getProgram();
      const checker = program?.getTypeChecker();
      for (const sf of program?.getSourceFiles() ?? []) {
        if (sf.isDeclarationFile) continue;
        for (const stmt of sf.statements) {
          if ((!ts.isImportDeclaration(stmt) && !ts.isExportDeclaration(stmt)) || !stmt.moduleSpecifier) continue;
          const target = checker?.getSymbolAtLocation(stmt.moduleSpecifier)?.valueDeclaration?.getSourceFile();
          if (!target) continue;
          const edges = consumers.get(target.fileName) ?? new Set<string>();
          edges.add(sf.fileName);
          consumers.set(target.fileName, edges);
        }
      }
    }
    const files = new Set([name]);
    for (const current of files) {
      for (const importer of consumers.get(current) ?? []) files.add(importer);
    }
    return files;
  }

  function verify(file: string, start: number, end: number, replacement: string) {
    const original = sources.get(normalize(file));
    if (!original || !preservesCall(original.getText(start,end),replacement)) return false;
    return checkEdit(file,start,end,replacement);
  }

  function checkEdit(file: string, start: number, end: number, replacement: string) {
    load();
    const name = normalize(file);
    const original = sources.get(name);
    if (!original) return false;
    const text = original.getText(0, original.getLength());
    if (start < 0 || end > text.length || end < start) return false;
    const replace = (snapshot: ts.IScriptSnapshot) => {
      sources.set(name, snapshot);
      versions.set(name, (versions.get(name) ?? 0) + 1);
    };
    const impacted = affected(name);
    const diagnostics = () => [...impacted].flatMap(path =>
      service.getSemanticDiagnostics(path).map(d =>
        path + ':' + d.code + ':' + ts.flattenDiagnosticMessageText(d.messageText, ' ')));
    const baseline = diagnostics();
    try {
      replace(ts.ScriptSnapshot.fromString(text.slice(0, start) + replacement + text.slice(end)));
      if (service.getSyntacticDiagnostics(name).length) return false;
      for (const message of diagnostics()) {
        const existing = baseline.indexOf(message);
        if (existing < 0) return false;
        baseline.splice(existing, 1);
      }
      return true;
    } finally {
      replace(original);
    }
  }
  function addSnapshot(file: string, text: string) {
    const name = normalize(file);
    if (!sources.has(name) && /\.[cm]?[jt]sx?$/i.test(file)) {
      consumers = undefined;
      sources.set(name, ts.ScriptSnapshot.fromString(text));
    }
  }
  return { angular, verify, checkEdit, addSnapshot, dispose: () => service.dispose() };
}

export type RuleProject = ReturnType<typeof createRuleProject>;
