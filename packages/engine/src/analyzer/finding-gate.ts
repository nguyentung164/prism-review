import path from 'node:path';
import { DEFAULT_REVIEW_RULES, ruleFitsStack, type Finding, type ParsedFileDiff, type ReviewRule } from '@prism/shared';
import { classifyAngularFileRole } from '../git/diff-parser.js';
import type { RepoReader } from '../git/repo-reader.js';
import type { RepoProfile } from './project-profile.js';

/**
 * A rule match is a suspicion. Before it reaches a reviewer it has to answer three questions,
 * whatever the language: does it show harm or only a preference, is the file part of something
 * that gets built, and does the repository already work this way on purpose?
 */

/** Rules whose match is true as stated but does not show that anything goes wrong at runtime. */
const ADVISORY_RULE_RE =
  /^(?:ng-missing-onpush|ng-for-missing-track|ng-template-method-call|ts-explicit-any-or-ignore|ts-console-log|scss-hardcoded-hex|react-index-as-key|nestjs-n-plus-one-loop|struct-scattered-constants|struct-model-placement|hygiene-copy-paste-block|hygiene-unused-export|drift-.+)$/;

/** Files in which the rule could have matched; the share of violations is meaningless without it. */
const APPLIES_TO: Record<string, RegExp> = {
  'ng-missing-onpush': /@Component\s*\(/,
  'ng-for-missing-track': /\*ngFor\b/,
  'ng-template-method-call': /\{\{[^}]*\(|\*ng(?:If|For)\s*=|\]\s*=\s*"[^"]*\(/,
  'ng-nested-subscribe': /\.subscribe\s*\(/,
  'ng-rxjs-subscribe-leak': /\.subscribe\s*\(/,
  'scss-hardcoded-hex': /\bcolor|background|border/,
  'react-index-as-key': /\bkey=\{/,
};

const MANIFEST_RE =
  /(?:^|\/)(?:package\.json|tsconfig(?:\.\w+)?\.json|angular\.json|deno\.jsonc?|pom\.xml|build\.gradle(?:\.kts)?|build\.xml|go\.mod|pyproject\.toml|setup\.py|requirements\.txt|Cargo\.toml|composer\.json|Gemfile|[^/]+\.(?:csproj|gemspec))$/;

const SAMPLE_SIZE = 60;
const MIN_PEERS = 5;
const HABIT_SHARE = 0.25;

export interface GateInput {
  findings: Finding[];
  files: ParsedFileDiff[];
  rules: ReviewRule[];
  /** Snapshot of the reviewed commit. */
  head: RepoReader;
  /** Snapshot before the change; without it repository habits are not judged. */
  base?: RepoReader;
  /** What each project is built with; without it every rule counts as applicable. */
  profile?: RepoProfile;
  /** Runs the given rules over files as if every line were new. */
  runRules: (files: ParsedFileDiff[], rules: ReviewRule[]) => Promise<Finding[]>;
}

export interface GateResult {
  findings: Finding[];
  notes: string[];
}

const norm = (p: string): string => p.replace(/\\/g, '/').replace(/^\.\//, '');

function projectRoots(files: string[]): Set<string> {
  return new Set(files.filter((f) => MANIFEST_RE.test(f)).map((f) => path.posix.dirname(f)));
}

function isInsideProject(file: string, roots: Set<string>): boolean {
  if (roots.has('.')) return true;
  for (let dir = path.posix.dirname(file); dir !== '.' && dir !== '/'; dir = path.posix.dirname(dir)) {
    if (roots.has(dir)) return true;
  }
  return false;
}

/** Presents an existing file as fully added so the rules look at all of it. */
export function asAddedFile(filePath: string, content: string): ParsedFileDiff {
  const lines = content.split('\n');
  return {
    path: filePath,
    status: 'added',
    role: classifyAngularFileRole(filePath),
    additions: lines.length,
    deletions: 0,
    isBinary: false,
    isNoise: false,
    hunks: [
      {
        header: `@@ -0,0 +1,${lines.length} @@`,
        oldStart: 0,
        oldCount: 0,
        newStart: 1,
        newCount: lines.length,
        lines: lines.map((text, i) => ({
          type: 'add' as const,
          content: text,
          oldLineNumber: null,
          newLineNumber: i + 1,
        })),
      },
    ],
    newContent: content,
  };
}

/** Evenly spread and repeatable, so the same commit always gives the same verdict. */
function evenSample(items: string[], size: number): string[] {
  if (items.length <= size) return items;
  const step = items.length / size;
  return Array.from({ length: size }, (_, i) => items[Math.floor(i * step)]);
}

function isTunedByTeam(rule: ReviewRule | undefined): boolean {
  if (!rule) return false;
  const builtIn = DEFAULT_REVIEW_RULES.find((r) => r.id === rule.id);
  return !builtIn || builtIn.severity !== rule.severity;
}

function collapse(group: Finding[], offenders: number, peers: number): Finding {
  const [first] = group;
  const places = group.map((f) => `\`${f.filePath}:${f.line}\``);
  const shown = places.slice(0, 8).join(', ');
  const rest = places.length > 8 ? ` và ${places.length - 8} chỗ khác` : '';
  return {
    ...first,
    severity: 'low',
    advisory: true,
    title: group.length > 1 ? `${first.title} (${group.length} chỗ)` : first.title,
    message:
      `${first.message}\n\nRepo này đang viết như vậy sẵn: ${offenders}/${peers} file cùng loại được lấy mẫu trước PR cũng thế, ` +
      `nên đây là thói quen chung chứ không phải lỗi của PR.` +
      (group.length > 1 ? ` Các vị trí trong PR: ${shown}${rest}.` : ''),
  };
}

export async function gateFindings(input: GateInput): Promise<GateResult> {
  const { files, rules, head, base, profile, runRules } = input;
  const notes: string[] = [];
  const ruleById = new Map(rules.map((r) => [r.id, r]));

  // 0. A rule speaks only about projects built with the framework it was written for.
  const contentOf = new Map(files.map((f) => [norm(f.path), f.newContent]));
  const applicable = profile
    ? input.findings.filter((f) => {
        const rule = ruleById.get(f.ruleId);
        const file = norm(f.filePath);
        return !rule?.requires || ruleFitsStack(rule, profile.stackOf(file, contentOf.get(file)).stack);
      })
    : input.findings;

  // 1. Files that no build picks up.
  const tracked = head.files();
  const roots = projectRoots(tracked);
  const productNames = new Set(
    roots.size > 0 ? tracked.filter((f) => isInsideProject(f, roots)).map((f) => path.posix.basename(f)) : [],
  );
  const outside = new Set<string>();
  const copies = new Set<string>();
  let kept = applicable.filter((f) => {
    const file = norm(f.filePath);
    if (f.source === 'human' || roots.size === 0 || isInsideProject(file, roots)) return true;
    // A same-named file inside a project means this one is a saved copy, e.g. evidence in `docs/`.
    if (productNames.has(path.posix.basename(file))) {
      copies.add(file);
      return false;
    }
    if (f.advisory || ADVISORY_RULE_RE.test(f.ruleId)) {
      outside.add(file);
      return false;
    }
    return true;
  });
  if (copies.size > 0) {
    notes.push(`Bỏ qua ${copies.size} file là bản sao lưu nằm ngoài dự án được build (vd: ${[...copies][0]}).`);
  }
  if (outside.size > 0) {
    notes.push(`Không góp ý phong cách cho ${outside.size} file nằm ngoài dự án được build (vd: ${[...outside][0]}).`);
  }

  // 2. Preferences are labelled as such and never look like defects.
  kept = kept.map((f) => {
    if (!f.advisory && !ADVISORY_RULE_RE.test(f.ruleId)) return f;
    const loud = f.severity === 'critical' || f.severity === 'high';
    const severity = loud && !isTunedByTeam(ruleById.get(f.ruleId)) ? ('medium' as const) : f.severity;
    return { ...f, advisory: true, severity };
  });

  // 3. What the repository already does everywhere is one remark, not one per line.
  if (!base) return { findings: kept, notes };
  const inPr = new Set(files.flatMap((f) => [norm(f.path), ...(f.oldPath ? [norm(f.oldPath)] : [])]));
  const groups = new Map<string, Finding[]>();
  for (const f of kept) {
    if (!f.advisory || f.shadow || isTunedByTeam(ruleById.get(f.ruleId)) || !ruleById.has(f.ruleId)) continue;
    // Whole-repo analyses cannot be repeated on a handful of sampled files.
    if (/^(?:drift|struct|hygiene|dna)-/.test(f.ruleId)) continue;
    // Habits belong to a project: how the web app is written says nothing about the server.
    const key = `${f.ruleId}|${profile?.stackOf(f.filePath).root ?? ''}`;
    groups.set(key, [...(groups.get(key) ?? []), f]);
  }
  if (groups.size === 0) return { findings: kept, notes };

  const baseFiles = base.files().filter((f) => !inPr.has(f));
  const baseRoots = projectRoots(baseFiles);
  const replaced = new Map<Finding, Finding | null>();
  for (const group of groups.values()) {
    const ruleId = group[0].ruleId;
    const root = profile?.stackOf(group[0].filePath).root;
    const rule = ruleById.get(ruleId)!;
    const kinds = new Set(group.map((f) => `${classifyAngularFileRole(f.filePath)}|${path.posix.extname(f.filePath)}`));
    const peers = baseFiles.filter(
      (f) =>
        kinds.has(`${classifyAngularFileRole(f)}|${path.posix.extname(f)}`) &&
        (baseRoots.size === 0 || isInsideProject(f, baseRoots)) &&
        (!root || root === '.' || f.startsWith(`${root}/`)),
    );
    // Oversample, because many peers do not contain the construct at all.
    const texts = base.readMany(evenSample(peers, SAMPLE_SIZE * 5));
    const comparable = [...texts].filter(([, text]) => !APPLIES_TO[ruleId] || APPLIES_TO[ruleId].test(text));
    const sample = evenSample(comparable.map(([f]) => f), SAMPLE_SIZE);
    if (sample.length < MIN_PEERS) continue;
    const hits = await runRules(sample.map((f) => asAddedFile(f, texts.get(f)!)), [rule]);
    const offenders = new Set(hits.filter((h) => h.ruleId === ruleId && (h.advisory || ADVISORY_RULE_RE.test(ruleId))).map((h) => norm(h.filePath))).size;
    if (offenders / sample.length < HABIT_SHARE) continue;
    group.forEach((f, i) => replaced.set(f, i === 0 ? collapse(group, offenders, sample.length) : null));
  }
  return {
    findings: kept.flatMap((f) => {
      if (!replaced.has(f)) return [f];
      const next = replaced.get(f);
      return next ? [next] : [];
    }),
    notes,
  };
}
