import path from 'node:path';
import ts from 'typescript';
import { DEFAULT_REVIEW_RULES, type Finding, type ParsedFileDiff, type ReviewRule } from '@prism/shared';
import type { RepoReader } from '../git/repo-reader.js';
import { matchesRuleGlobs } from '../rules/loader.js';
import { isTestOrGenerated } from './code-copies.js';
import type { RepoProfile } from './project-profile.js';
import { RECORD_FILE_RE } from './triplet-grouper.js';

/**
 * Where files belong is learned from the repository, not from a list of folder names: when nearly
 * all files of one kind live under one folder, or features never import each other, a change that
 * does it differently is worth a remark.
 */
export const UNUSUAL_FOLDER_RULE = 'struct-unusual-folder';
export const UNUSUAL_IMPORT_RULE = 'struct-unusual-import';

const MIN_PEERS = 10;
const FOLDER_SHARE = 0.9;
/** A folder that holds most of the project (`src`, `app`) says nothing about one kind of file. */
const GENERIC_SHARE = 0.5;
const MIN_FEATURE_FILES = 40;
const CROSS_SHARE = 0.02;

const KIND_RE = /\.([a-z][a-z-]*)\.tsx?$/i;
const FEATURE_RE = /^((?:.*\/)?(features|modules|pages|domains)\/)([^/]+)\//i;
const PUBLIC_ENTRY_RE = /^(?:index|public[-_]api)(?:\.tsx?)?$/i;

export interface PlacementInput {
  files: ParsedFileDiff[];
  rules: ReviewRule[];
  runId: string;
  unitByFile: Map<string, string>;
  base: RepoReader;
  profile?: RepoProfile;
  /** Files another structure rule already speaks about. */
  covered?: Set<string>;
}

const norm = (p: string): string => p.replace(/\\/g, '/').replace(/^\.\//, '');
const isOurs = (p: string): boolean => /\.tsx?$/i.test(p) && !isTestOrGenerated(p) && !RECORD_FILE_RE.test(p);
const foldersOf = (file: string): Set<string> => new Set(file.split('/').slice(0, -1));

function firstAdded(file: ParsedFileDiff): number {
  for (const h of file.hunks) for (const l of h.lines) if (l.type === 'add' && l.newLineNumber) return l.newLineNumber;
  return 1;
}

/** Relative imports that reach into the private files of a sibling feature. */
function reachedFeatures(file: string, text: string): Array<{ feature: string; spec: string; line: number }> {
  const own = FEATURE_RE.exec(file);
  if (!own) return [];
  const out: Array<{ feature: string; spec: string; line: number }> = [];
  for (const { fileName, pos } of ts.preProcessFile(text, true, true).importedFiles) {
    if (!fileName.startsWith('.')) continue;
    const target = path.posix.normalize(path.posix.join(path.posix.dirname(file), fileName));
    const other = FEATURE_RE.exec(`${target}/`);
    if (!other || other[1] !== own[1] || other[3] === own[3]) continue;
    const inside = target.slice(other[0].length);
    if (inside === '' || PUBLIC_ENTRY_RE.test(inside)) continue;
    out.push({ feature: other[3], spec: fileName, line: text.slice(0, pos).split('\n').length });
  }
  return out;
}

export function reviewPlacement(input: PlacementInput): Finding[] {
  const { files, rules, runId, unitByFile, base, profile, covered } = input;
  const ruleOf = (id: string): ReviewRule | undefined => {
    const rule = rules.find((r) => r.id === id) ?? DEFAULT_REVIEW_RULES.find((r) => r.id === id);
    return rule?.enabled ? rule : undefined;
  };
  const folderRule = ruleOf(UNUSUAL_FOLDER_RULE);
  const importRule = ruleOf(UNUSUAL_IMPORT_RULE);
  const live = files.filter((f) => f.status !== 'deleted' && !f.isNoise && !f.isBinary && f.newContent && isOurs(norm(f.path)));
  if (live.length === 0 || (!folderRule && !importRule)) return [];

  const existing = base.files().map(norm).filter(isOurs);
  const rootOf = (file: string): string => profile?.stackOf(file).root ?? '';
  const inProject = new Map<string, string[]>();
  for (const f of existing) {
    const root = rootOf(f);
    const list = inProject.get(root);
    if (list) list.push(f);
    else inProject.set(root, [f]);
  }
  const make = (file: ParsedFileDiff, line: number, rule: ReviewRule, text: Pick<Finding, 'title' | 'message' | 'suggestion'>): Finding => ({
    id: `${rule.id}-${runId}-${norm(file.path)}-${line}`,
    runId,
    unitId: unitByFile.get(file.path) ?? norm(file.path),
    filePath: norm(file.path),
    line,
    side: 'RIGHT',
    category: 'structure',
    severity: rule.severity,
    advisory: true,
    source: 'repo-dna',
    ruleId: rule.id,
    ruleName: rule.name,
    ...text,
    decision: 'pending',
    verified: true,
    confidence: 0.85,
    ...(rule.mode === 'shadow' ? { shadow: true } : {}),
  });
  const findings: Finding[] = [];

  if (folderRule) {
    const habits = new Map<string, { folder: string; count: number; total: number } | null>();
    const habitOf = (kind: string, root: string): { folder: string; count: number; total: number } | null => {
      const key = `${root}|${kind}`;
      const known = habits.get(key);
      if (known !== undefined) return known;
      const all = inProject.get(root) ?? [];
      const peers = all.filter((f) => KIND_RE.exec(f)?.[1].toLowerCase() === kind);
      let habit: { folder: string; count: number; total: number } | null = null;
      if (peers.length >= MIN_PEERS) {
        const count = new Map<string, number>();
        for (const f of peers) for (const d of foldersOf(f)) count.set(d, (count.get(d) ?? 0) + 1);
        const best = [...count]
          .filter(([d, n]) => n / peers.length >= FOLDER_SHARE && all.filter((f) => foldersOf(f).has(d)).length / all.length < GENERIC_SHARE)
          .sort((a, b) => b[1] - a[1])[0];
        if (best) habit = { folder: best[0], count: best[1], total: peers.length };
      }
      habits.set(key, habit);
      return habit;
    };
    for (const file of live) {
      const here = norm(file.path);
      if (file.status !== 'added' && file.status !== 'renamed') continue;
      if (covered?.has(here) || !matchesRuleGlobs(here, folderRule.globs ?? [], folderRule.excludeGlobs)) continue;
      const kind = KIND_RE.exec(here)?.[1].toLowerCase();
      const habit = kind ? habitOf(kind, rootOf(here)) : null;
      if (!habit || foldersOf(here).has(habit.folder)) continue;
      // Moving a file that never followed the habit is not a new departure from it.
      if (file.status === 'renamed' && file.oldPath && !foldersOf(norm(file.oldPath)).has(habit.folder)) continue;
      findings.push(
        make(file, firstAdded(file), folderRule, {
          title: `File \`.${kind}.ts\` đặt ngoài thư mục \`${habit.folder}/\``,
          message: `${habit.count}/${habit.total} file \`*.${kind}.ts\` có sẵn trong dự án nằm dưới thư mục \`${habit.folder}/\`, còn file mới này nằm ở \`${path.posix.dirname(here)}/\`.`,
          suggestion: `Chuyển file vào \`${habit.folder}/\` tương ứng, hoặc giữ nguyên nếu chỗ này là chủ ý.`,
        }),
      );
    }
  }

  if (importRule) {
    const crossing = live.flatMap((file) => {
      const here = norm(file.path);
      if (covered?.has(here) || !matchesRuleGlobs(here, importRule.globs ?? [], importRule.excludeGlobs)) return [];
      const added = new Set(file.hunks.flatMap((h) => h.lines.filter((l) => l.type === 'add').map((l) => l.newLineNumber)));
      const hits = reachedFeatures(here, file.newContent!).filter((r) => added.has(r.line));
      return hits.length > 0 ? [{ file, here, hits }] : [];
    });
    const texts = crossing.length > 0 ? base.readMany(existing.filter((f) => crossing.some((c) => f.startsWith(FEATURE_RE.exec(c.here)![1])))) : new Map<string, string>();
    for (const { file, here, hits } of crossing) {
      const [, home, , own] = FEATURE_RE.exec(here)!;
      const peers = [...texts].filter(([f]) => f.startsWith(home) && FEATURE_RE.exec(f)?.[1] === home);
      if (peers.length < MIN_FEATURE_FILES) continue;
      const already = peers.filter(([f, text]) => reachedFeatures(f, text).length > 0);
      if (already.length / peers.length > CROSS_SHARE) continue;
      // The file did this before the change, so nothing new is introduced.
      if (already.some(([f]) => f === norm(file.oldPath ?? file.path))) continue;
      const [hit] = hits;
      findings.push(
        make(file, hit.line, importRule, {
          title: `\`${own}\` import thẳng file bên trong \`${hit.feature}\``,
          message: `Trong ${peers.length} file dưới \`${home}\` chỉ có ${already.length} file import chéo sang thư mục khác. File này import \`${hit.spec}\` của \`${hit.feature}\`, khiến hai phần phụ thuộc trực tiếp vào nhau.`,
          suggestion: `Đưa phần dùng chung ra thư mục chung, hoặc import qua \`index.ts\` của \`${hit.feature}\`.`,
        }),
      );
    }
  }
  return findings;
}
