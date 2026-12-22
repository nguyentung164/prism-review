import path from 'node:path';
import ts from 'typescript';
import { DEFAULT_REVIEW_RULES, type Finding, type ParsedFileDiff, type ReviewRule } from '@prism/shared';
import type { RepoReader } from '../git/repo-reader.js';
import { matchesRuleGlobs } from '../rules/loader.js';
import { getOrParseSourceFile } from './repo-dna.js';
import type { RepoProfile } from './project-profile.js';
import { RECORD_FILE_RE } from './triplet-grouper.js';

/**
 * Names can be changed, so names do not show that code was copied. This compares what functions
 * do: local names, types and layout are ignored, and everything else has to be the same.
 *
 *  - `dna-copied-code`: a new function whose body the repository (or this change) already has.
 *  - `dna-copy-drift`: a change to one of two parallel copies while the other, identical until now, keeps the old code.
 */
export const COPIED_CODE_RULE = 'dna-copied-code';
export const COPY_DRIFT_RULE = 'dna-copy-drift';

const CODE_RE = /\.(?:[cm]?ts|tsx|jsx?)$/i;
const NOT_PRODUCT_RE =
  /(?:-story|-stories)\.[cm]?[jt]sx?$|\.(?:spec|test|stories|story|generated|g|gen|min|d|config)(?:-[\w-]+)?\.[cm]?[jt]sx?$|(?:^|\/)(?:node_modules|dist|build|out|coverage|vendor|third[-_]party|generated|e2e|cypress|playwright|__tests__|__mocks__|tests?|testing|test-utils?|mocks?|fixtures|migrations?|storybook|\.[^/]+)\//i;

/** Below this many tokens equal bodies are idiom, not copying. */
const MIN_EXACT_TOKENS = 30;
/** An edited copy has to be long and nearly the same before it is called one. */
const MIN_NEAR_TOKENS = 60;
const NEAR = 0.85;
const SHINGLE = 4;
const MAX_FILES = 12_000;
const MAX_FILE_CHARS = 400_000;
const MAX_FINDINGS = 40;

interface FunctionBody {
  name: string;
  file: string;
  line: number;
  endLine: number;
  tokens: string[];
  /** Everything two copies have in common, as one string. */
  key: string;
  /** Works on its arguments only, so another file can call it as it is. */
  pure: boolean;
  /** Reachable from another file by importing it. */
  importable: boolean;
}

export interface CodeCopiesInput {
  files: ParsedFileDiff[];
  rules: ReviewRule[];
  runId: string;
  unitByFile: Map<string, string>;
  head: RepoReader;
  base: RepoReader;
  profile?: RepoProfile;
  sourceFileCache?: Map<string, ts.SourceFile>;
}

const norm = (p: string): string => p.replace(/\\/g, '/').replace(/^\.\//, '');
const isProductCode = (p: string): boolean => CODE_RE.test(p) && !NOT_PRODUCT_RE.test(p);
/** Tests, stories and generated files: written by other rules than the product. */
export const isTestOrGenerated = (p: string): boolean => NOT_PRODUCT_RE.test(p);

function hasModifier(node: ts.Node, kind: ts.SyntaxKind): boolean {
  return ts.canHaveModifiers(node) && (ts.getModifiers(node) ?? []).some((m) => m.kind === kind);
}

function readBody(
  fn: ts.FunctionLikeDeclaration,
  selfName: string,
  sf: ts.SourceFile,
): { tokens: string[]; key: string; pure: boolean } {
  const locals = new Map<string, string>();
  const bind = (name: ts.BindingName): void => {
    if (ts.isIdentifier(name)) {
      if (!locals.has(name.text)) locals.set(name.text, `$${locals.size}`);
      return;
    }
    for (const el of name.elements) if (ts.isBindingElement(el)) bind(el.name);
  };
  const collect = (node: ts.Node): void => {
    if (ts.isParameter(node) || ts.isVariableDeclaration(node)) bind(node.name);
    ts.forEachChild(node, collect);
  };
  fn.parameters.forEach(collect);
  if (fn.body) collect(fn.body);
  if (selfName && !locals.has(selfName)) locals.set(selfName, '$self');

  const tokens: string[] = [];
  let pure = true;
  const walk = (node: ts.Node): void => {
    if (ts.isTypeNode(node) || ts.isTypeParameterDeclaration(node) || ts.isJSDoc(node)) return;
    if (node.kind === ts.SyntaxKind.ThisKeyword || node.kind === ts.SyntaxKind.SuperKeyword) pure = false;
    // `(x) => y` and `x => y`, `a!` and `a`, `a as T` and `a` do the same.
    if (
      ((node.kind === ts.SyntaxKind.OpenParenToken || node.kind === ts.SyntaxKind.CloseParenToken) && ts.isArrowFunction(node.parent)) ||
      (node.kind === ts.SyntaxKind.ExclamationToken && ts.isNonNullExpression(node.parent)) ||
      node.kind === ts.SyntaxKind.AsKeyword ||
      node.kind === ts.SyntaxKind.SatisfiesKeyword
    ) {
      return;
    }
    if (ts.isIdentifier(node)) {
      const { parent } = node;
      // `{ id }` is `{ id: id }`, which matters once the local is called something else.
      const isShort =
        (ts.isShorthandPropertyAssignment(parent) && parent.name === node) ||
        (ts.isBindingElement(parent) && parent.name === node && !parent.propertyName && !parent.dotDotDotToken &&
          ts.isObjectBindingPattern(parent.parent));
      if (isShort) tokens.push(node.text, ':');
      const isMember =
        (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
        (ts.isPropertyAssignment(parent) && parent.name === node) ||
        (ts.isBindingElement(parent) && parent.propertyName === node);
      tokens.push(isMember ? node.text : (locals.get(node.text) ?? node.text));
      return;
    }
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      tokens.push(`'${node.text}'`);
      return;
    }
    const children = node.getChildren(sf);
    if (children.length > 0) {
      children.forEach(walk);
      return;
    }
    if (
      node.kind === ts.SyntaxKind.SemicolonToken ||
      node.kind === ts.SyntaxKind.CommaToken ||
      (node.kind === ts.SyntaxKind.ColonToken && (ts.isParameter(node.parent) || ts.isVariableDeclaration(node.parent)))
    ) {
      return;
    }
    const text = node.getText(sf);
    if (text) tokens.push(text);
  };
  if (fn.body) {
    // `x => value` and `x => { return value; }` are the same function.
    const only = ts.isBlock(fn.body) && fn.body.statements.length === 1 ? fn.body.statements[0] : undefined;
    walk(only && ts.isReturnStatement(only) && only.expression ? only.expression : fn.body);
  }
  // Default values and destructuring are part of what the function does.
  const params = fn.parameters.filter((p) => p.initializer || !ts.isIdentifier(p.name)).length;
  return { tokens, key: `${fn.parameters.length}/${params}|${tokens.join(' ')}`, pure };
}

export function readFunctions(file: string, sf: ts.SourceFile, minTokens = MIN_EXACT_TOKENS): FunctionBody[] {
  const found: FunctionBody[] = [];
  const lineOf = (pos: number): number => sf.getLineAndCharacterOfPosition(pos).line + 1;
  const reexported = new Set<string>();
  for (const stmt of sf.statements) {
    if (ts.isExportDeclaration(stmt) && !stmt.moduleSpecifier && stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
      for (const el of stmt.exportClause.elements) reexported.add((el.propertyName ?? el.name).text);
    }
  }
  const visit = (node: ts.Node): void => {
    let fn: ts.FunctionLikeDeclaration | undefined;
    let name = '';
    let importable = false;
    if (ts.isFunctionDeclaration(node) && node.body && node.name) {
      fn = node;
      name = node.name.text;
      importable = node.parent === sf && (hasModifier(node, ts.SyntaxKind.ExportKeyword) || reexported.has(name));
    } else if (ts.isMethodDeclaration(node) && node.body) {
      fn = node;
      name = node.name.getText(sf);
      importable =
        ts.isClassDeclaration(node.parent) &&
        hasModifier(node.parent, ts.SyntaxKind.ExportKeyword) &&
        // A component is not a place to import helpers from.
        (ts.getDecorators(node.parent) ?? []).length === 0 &&
        hasModifier(node, ts.SyntaxKind.StaticKeyword) &&
        !hasModifier(node, ts.SyntaxKind.PrivateKeyword) &&
        !hasModifier(node, ts.SyntaxKind.ProtectedKeyword);
    } else if (
      (ts.isVariableDeclaration(node) || ts.isPropertyDeclaration(node)) &&
      node.initializer &&
      (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
    ) {
      fn = node.initializer;
      name = node.name.getText(sf);
      const statement = node.parent?.parent;
      importable =
        ts.isVariableDeclaration(node) &&
        ts.isVariableStatement(statement) &&
        statement.parent === sf &&
        (hasModifier(statement, ts.SyntaxKind.ExportKeyword) || reexported.has(name));
    }
    if (fn) {
      const body = readBody(fn, name, sf);
      if (body.tokens.length >= minTokens) {
        found.push({ name, file, line: lineOf(node.getStart(sf)), endLine: lineOf(node.end), importable, ...body });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

const shinglesOf = (tokens: string[]): Set<string> => {
  const set = new Set<string>();
  for (let i = 0; i + SHINGLE <= tokens.length; i++) set.add(tokens.slice(i, i + SHINGLE).join(' '));
  return set;
};

function similarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  if (Math.min(a.size, b.size) / Math.max(a.size, b.size) < NEAR) return 0;
  let shared = 0;
  for (const s of a) if (b.has(s)) shared++;
  return shared / (a.size + b.size - shared);
}

const WORD_RE = /[A-Za-z_][A-Za-z0-9_]{3,}/g;

const COMMON_WORDS = new Set(['return', 'const', 'null', 'undefined', 'true', 'false', 'else', 'typeof', 'await', 'length', 'string', 'number', 'this']);

/** Words a copy must still contain; local names are gone from the tokens already. */
const wordsOf = (tokens: string[]): Set<string> => new Set(tokens.join(' ').match(WORD_RE) ?? []);

/** Only files that hold most of a function's words can hold a copy of it. */
function filesWorthParsing(targets: FunctionBody[], texts: Map<string, string>): Set<string> {
  const targetsByWord = new Map<string, number[]>();
  const needed = targets.map((t, i) => {
    const words = wordsOf(t.tokens);
    for (const w of words) targetsByWord.set(w, [...(targetsByWord.get(w) ?? []), i]);
    return Math.ceil(words.size * 0.75);
  });
  const worth = new Set<string>();
  for (const [file, text] of texts) {
    const hits = new Uint16Array(targets.length);
    for (const w of new Set(text.match(WORD_RE) ?? [])) for (const i of targetsByWord.get(w) ?? []) hits[i]++;
    if (hits.some((n, i) => n >= needed[i])) worth.add(file);
  }
  return worth;
}

/** Leaves out functions that sit inside another one of the list. */
function outermost<T extends { fn: FunctionBody }>(list: T[]): T[] {
  return list.filter(
    ({ fn }) =>
      !list.some(
        ({ fn: other }) =>
          other !== fn && other.file === fn.file && other.line <= fn.line && other.endLine >= fn.endLine &&
          other.tokens.length > fn.tokens.length,
      ),
  );
}

/** `docs/x/src/app/a.ts` next to `src/app/a.ts` is a kept snapshot; nobody maintains or imports it. */
function withoutSavedCopies(paths: string[]): string[] {
  const all = new Set(paths);
  return paths.filter((p) => {
    if (RECORD_FILE_RE.test(p)) return false;
    const parts = p.split('/');
    for (let i = 1; i < parts.length - 2; i++) if (all.has(parts.slice(i).join('/'))) return false;
    return true;
  });
}

interface Copy {
  fn: FunctionBody;
  twin: FunctionBody;
  sim: number;
}

export function findCodeCopies(input: CodeCopiesInput): Finding[] {
  const { files, rules, runId, unitByFile, head, base, profile, sourceFileCache } = input;
  const ruleOf = (id: string): ReviewRule | undefined => {
    const rule = rules.find((r) => r.id === id) ?? DEFAULT_REVIEW_RULES.find((r) => r.id === id);
    return rule?.enabled ? rule : undefined;
  };
  const copyRule = ruleOf(COPIED_CODE_RULE);
  const driftRule = ruleOf(COPY_DRIFT_RULE);
  if (!copyRule && !driftRule) return [];

  const changed = files.filter(
    (f) => f.status !== 'deleted' && !f.isNoise && !f.isBinary && f.newContent && isProductCode(norm(f.path)) && !RECORD_FILE_RE.test(norm(f.path)),
  );
  if (changed.length === 0) return [];
  const oldPathOf = (f: ParsedFileDiff): string | undefined =>
    f.status === 'added' ? undefined : norm(f.oldPath ?? f.path);
  const baseTexts = base.readMany(changed.flatMap((f) => oldPathOf(f) ?? []));

  const fresh: FunctionBody[] = [];
  const edited: Array<{ before: FunctionBody; after: FunctionBody }> = [];
  const isNew = new Set<string>();
  const idOf = (f: FunctionBody): string => `${f.file}:${f.line}:${f.name}`;
  for (const file of changed) {
    const here = norm(file.path);
    const after = readFunctions(here, getOrParseSourceFile(here, file.newContent!, sourceFileCache));
    const oldPath = oldPathOf(file);
    const oldText = oldPath ? baseTexts.get(oldPath) : undefined;
    // Without the old text it is unknown what is new, so nothing is claimed about this file.
    if (oldPath && oldText === undefined) continue;
    const before = oldText === undefined ? [] : readFunctions(oldPath!, getOrParseSourceFile(`base:${oldPath}`, oldText));
    const oldKeys = new Set(before.map((f) => f.key));
    for (const fn of after) {
      if (oldKeys.has(fn.key)) continue;
      const sameName = before.filter((f) => f.name === fn.name);
      if (sameName.length === 0) {
        fresh.push(fn);
        isNew.add(idOf(fn));
      } else if (sameName.length === 1) {
        edited.push({ before: sameName[0], after: fn });
      }
    }
  }
  if (fresh.length === 0 && edited.length === 0) return [];

  // The other side has to exist in the reviewed commit: code that was moved is not a copy.
  const changedPaths = new Map(changed.map((f) => [norm(f.path), f.newContent!]));
  const paths = withoutSavedCopies(head.files().map(norm).filter(isProductCode)).slice(0, MAX_FILES);
  const texts = new Map(changedPaths);
  for (const [file, text] of head.readMany(paths.filter((p) => !changedPaths.has(p)))) {
    if (text.length <= MAX_FILE_CHARS) texts.set(file, text);
  }
  const targets = [...(copyRule ? fresh : []), ...(driftRule ? edited.map((e) => e.before) : [])];
  const pool: FunctionBody[] = [];
  for (const file of filesWorthParsing(targets, texts)) {
    const cache = changedPaths.has(file) ? sourceFileCache : undefined;
    pool.push(...readFunctions(file, getOrParseSourceFile(file, texts.get(file)!, cache)));
  }
  const byKey = new Map<string, FunctionBody[]>();
  for (const f of pool) byKey.set(f.key, [...(byKey.get(f.key) ?? []), f]);
  const shingles = new Map<FunctionBody, Set<string>>();
  const shinglesFor = (f: FunctionBody): Set<string> => {
    let set = shingles.get(f);
    if (!set) shingles.set(f, (set = shinglesOf(f.tokens)));
    return set;
  };
  const rootOf = (file: string): string => profile?.stackOf(file).root ?? '';

  const findings: Finding[] = [];
  if (copyRule) {
    const copies: Copy[] = [];
    for (const fn of fresh) {
      if (!matchesRuleGlobs(fn.file, copyRule.globs ?? [], copyRule.excludeGlobs)) continue;
      // Of two new copies only the later one is reported.
      const usable = (t: FunctionBody): boolean =>
        t.file !== fn.file && (!isNew.has(idOf(t)) || t.file < fn.file);
      const rank = (t: FunctionBody): number =>
        (isNew.has(idOf(t)) ? 0 : 4) + (t.importable ? 2 : 0) + (rootOf(t.file) === rootOf(fn.file) ? 1 : 0);
      let best: Copy | undefined;
      for (const twin of byKey.get(fn.key) ?? []) {
        if (usable(twin) && (!best || rank(twin) > rank(best.twin))) best = { fn, twin, sim: 1 };
      }
      if (!best && fn.tokens.length >= MIN_NEAR_TOKENS) {
        for (const twin of pool) {
          if (twin.tokens.length < MIN_NEAR_TOKENS || !usable(twin)) continue;
          const sim = similarity(shinglesFor(fn), shinglesFor(twin));
          if (sim >= NEAR && (!best || sim > best.sim)) best = { fn, twin, sim };
        }
      }
      if (best) copies.push(best);
    }
    const byPair = new Map<string, Copy[]>();
    for (const copy of outermost(copies)) {
      const proven = copy.sim === 1 && copy.fn.pure && copy.twin.importable && !isNew.has(idOf(copy.twin)) &&
        rootOf(copy.fn.file) === rootOf(copy.twin.file);
      const key = proven ? `${idOf(copy.fn)}|proven` : `${copy.fn.file}|${copy.twin.file}`;
      byPair.set(key, [...(byPair.get(key) ?? []), copy]);
    }
    for (const [key, group] of byPair) {
      findings.push(
        copyFinding(group, key.endsWith('|proven'), group.every((c) => isNew.has(idOf(c.twin))), copyRule, runId, unitByFile),
      );
    }
  }

  if (driftRule) {
    const drifts: Copy[] = [];
    for (const { before, after } of edited) {
      if (before.tokens.length < MIN_NEAR_TOKENS) continue;
      if (!matchesRuleGlobs(after.file, driftRule.globs ?? [], driftRule.excludeGlobs)) continue;
      // Only pairs that were the same until now: copies that went separate ways did so on purpose.
      const twin = (byKey.get(before.key) ?? []).find(
        (t) => t.name === before.name && t.file !== after.file && t.file !== before.file,
      );
      if (twin) drifts.push({ fn: after, twin, sim: 1 });
    }
    const byPair = new Map<string, Copy[]>();
    for (const d of outermost(drifts)) {
      const key = `${d.fn.file}|${d.twin.file}`;
      byPair.set(key, [...(byPair.get(key) ?? []), d]);
    }
    for (const group of byPair.values()) findings.push(driftFinding(group, driftRule, runId, unitByFile));
  }

  return findings
    .sort((a, b) => Number(a.advisory ?? false) - Number(b.advisory ?? false))
    .slice(0, MAX_FINDINGS);
}

/** The line-based check may find part of a function already reported as copied in full. */
export function withoutRepeatedCopies(hygiene: Finding[], copies: Finding[]): Finding[] {
  const known = copies.filter((c) => c.ruleId === COPIED_CODE_RULE);
  return hygiene.filter((h) => {
    if (h.ruleId !== 'hygiene-copy-paste-block') return true;
    const fn = /trong `([^`]+)\(\)`/.exec(h.message)?.[1];
    return !fn || !known.some((c) => c.filePath === norm(h.filePath) && `${c.title}${c.message}`.includes(`\`${fn}\``));
  });
}

/**
 * A helper that shares only its name with an existing one is a naming clash, not a rewrite.
 * One that was already reported for its body needs no second remark for its name.
 */
export function judgeHelperNamesByBody(findings: Finding[], copies: Finding[], files: ParsedFileDiff[], head: RepoReader): Finding[] {
  const contentOf = new Map(files.map((f) => [norm(f.path), f.newContent]));
  const cache = new Map<string, FunctionBody[]>();
  const functionsOf = (file: string): FunctionBody[] => {
    let list = cache.get(file);
    if (!list) {
      const text = contentOf.get(file) ?? head.read(file);
      cache.set(file, (list = text ? readFunctions(file, getOrParseSourceFile(file, text), 1) : []));
    }
    return list;
  };
  return findings.flatMap((f) => {
    const match = f.duplicateMatch;
    const isFn = (kind: string): boolean => kind === 'helper' || kind === 'pipe';
    if (!match || !isFn(match.newKind) || !isFn(match.existingAsset.kind)) return [f];
    if (copies.some((c) => c.ruleId === COPIED_CODE_RULE && c.filePath === norm(f.filePath) && c.line === f.line)) return [];
    const bodyOf = (file: string, name: string, kind: string): FunctionBody | undefined =>
      functionsOf(norm(file)).find((x) => x.name === (kind === 'pipe' ? 'transform' : name));
    const mine = bodyOf(match.newFilePath, match.newSymbol, match.newKind);
    const theirs = bodyOf(match.existingAsset.filePath, match.existingAsset.name, match.existingAsset.kind);
    if (!mine || !theirs || mine.key === theirs.key) return [f];
    const a = wordsOf(mine.tokens);
    const b = wordsOf(theirs.tokens);
    const shared = [...a].filter((w) => b.has(w) && !COMMON_WORDS.has(w)).length;
    const alike = shared / Math.max(1, new Set([...a, ...b].filter((w) => !COMMON_WORDS.has(w))).size);
    if (match.matchType === 'semantic') {
      // A similar name with different contents, or a wrapper around the existing one, repeats nothing.
      return alike >= 0.5 && !a.has(match.existingAsset.name) ? [f] : [];
    }
    if (match.matchType !== 'exact-name' || match.newKind === 'pipe' || alike >= 0.5) return [f];
    return [{
      ...f,
      advisory: true,
      severity: f.severity === 'low' ? ('low' as const) : ('medium' as const),
      title: `Trùng tên \`${match.newSymbol}\` với hàm đã có nhưng nội dung khác`,
      message: `\`${match.existingAsset.filePath}:${match.existingAsset.line}\` đã có hàm cùng tên nhưng làm việc khác. Hai hàm cùng tên dễ bị import nhầm.`,
      suggestion: `Đổi tên cho rõ việc hàm này làm, hoặc dùng hàm có sẵn nếu nó đáp ứng được.`,
    }];
  });
}

const place = (f: FunctionBody): string => `\`${f.file}:${f.line}\``;
const percent = (sim: number): string => (sim === 1 ? 'giống hệt' : `giống ${Math.floor(sim * 100)}%`);

function copyFinding(
  group: Copy[],
  proven: boolean,
  inThisChange: boolean,
  rule: ReviewRule,
  runId: string,
  unitByFile: Map<string, string>,
): Finding {
  const { fn, twin, sim } = group[0];
  const many = group.length > 1;
  const twinName = path.posix.basename(twin.file);
  const where = inThisChange ? 'cũng được thêm trong thay đổi này' : 'đã có sẵn trong repo';
  const list = group
    .slice(0, 8)
    .map((c) => `\`${c.fn.name}\` (dòng ${c.fn.line}) ${percent(c.sim)} \`${c.twin.name}\` tại dòng ${c.twin.line}`)
    .join('; ');
  const rest = group.length > 8 ? `; và ${group.length - 8} hàm khác` : '';
  return {
    id: `copy-${runId}-${fn.file}-${fn.line}-${twin.file}`,
    runId,
    unitId: unitByFile.get(fn.file) ?? fn.file,
    filePath: fn.file,
    line: fn.line,
    endLine: many ? undefined : fn.endLine,
    side: 'RIGHT',
    category: 'duplicate',
    severity: rule.severity,
    ...(proven ? {} : { advisory: true }),
    source: 'repo-dna',
    ruleId: COPIED_CODE_RULE,
    ruleName: rule.name,
    title: many
      ? `${group.length} hàm chép từ \`${twinName}\``
      : `\`${fn.name}\` ${sim === 1 ? 'chép lại' : 'gần như chép lại'} \`${twin.name}\` trong \`${twinName}\``,
    message: many
      ? `File này lặp lại ${group.length} hàm của \`${twin.file}\` (${where}): ${list}${rest}. Đã so nội dung hàm, bỏ qua tên biến và kiểu dữ liệu.`
      : `Nội dung hàm ${percent(sim)} \`${twin.name}\` tại ${place(twin)} (${where}). Đã so nội dung hàm, bỏ qua tên biến và kiểu dữ liệu.`,
    suggestion: proven
      ? `Xóa \`${fn.name}\` và import \`${twin.name}\` từ \`${twin.file}\`.`
      : `Đưa phần giống nhau vào một chỗ dùng chung (hàm, service hoặc lớp cha) rồi gọi từ cả hai file. Nếu cố ý tách để hai bên phát triển riêng thì giữ nguyên cũng được.`,
    ...(many || inThisChange
      ? {}
      : {
          duplicateMatch: {
            newSymbol: fn.name,
            newKind: 'helper' as const,
            newFilePath: fn.file,
            newLine: fn.line,
            matchType: 'same-body' as const,
            similarity: Number(sim.toFixed(2)),
            overlappingValues: [],
            existingAsset: {
              id: `${twin.file}:${twin.name}:${twin.line}`,
              name: twin.name,
              kind: 'helper' as const,
              filePath: twin.file,
              line: twin.line,
              exported: twin.importable,
              // Decides between "import it" and "move it somewhere shared first".
              isSharedLocation: proven,
              tokens: [],
              literalValues: [],
            },
          },
        }),
    decision: 'pending',
    verified: true,
    confidence: sim === 1 ? 0.95 : 0.85,
    ...(rule.mode === 'shadow' ? { shadow: true } : {}),
  };
}

function driftFinding(group: Copy[], rule: ReviewRule, runId: string, unitByFile: Map<string, string>): Finding {
  const { fn, twin } = group[0];
  const names = group.slice(0, 6).map((d) => `\`${d.fn.name}\` (dòng ${d.fn.line}, bản kia ở dòng ${d.twin.line})`).join('; ');
  return {
    id: `copy-drift-${runId}-${fn.file}-${fn.line}-${twin.file}`,
    runId,
    unitId: unitByFile.get(fn.file) ?? fn.file,
    filePath: fn.file,
    line: fn.line,
    side: 'RIGHT',
    category: 'consistency',
    severity: rule.severity,
    advisory: true,
    source: 'repo-dna',
    ruleId: COPY_DRIFT_RULE,
    ruleName: rule.name,
    title:
      group.length > 1
        ? `Sửa ${group.length} hàm ở đây nhưng bản song song trong \`${path.posix.basename(twin.file)}\` vẫn giữ code cũ`
        : `Sửa \`${fn.name}\` ở đây nhưng bản song song trong \`${path.posix.basename(twin.file)}\` vẫn giữ code cũ`,
    message: `\`${twin.file}\` có bản trước đây giống hệt, nay chỉ một bên được sửa: ${names}.`,
    suggestion: `Kiểm tra xem \`${twin.file}\` có cần sửa giống vậy không. Nếu hai bên cố ý khác nhau thì bỏ qua.`,
    decision: 'pending',
    verified: true,
    confidence: 0.8,
    ...(rule.mode === 'shadow' ? { shadow: true } : {}),
  };
}
