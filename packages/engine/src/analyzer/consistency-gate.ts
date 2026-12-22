import type { Finding, ParsedFileDiff } from '@prism/shared';
import type { RepoReader } from '../git/repo-reader.js';
import { isTestOrGenerated } from './code-copies.js';
import { UNUSUAL_FOLDER_RULE } from './placement.js';

/** How each competing style shows up in source, by the label the drift findings use for it. */
const STYLE_IN_SOURCE: Record<string, RegExp> = {
  'inject()': /=\s*inject\s*[(<]/,
  'constructor DI': /\bconstructor\s*\(\s*(?:@\w+\([^)]*\)\s*)*(?:(?:private|public|protected|readonly)\s+)*\w+\s*:/,
  Signals: /\b(?:signal|computed|linkedSignal|toSignal|input|output|model|resource|rxResource|httpResource)(?:\.required)?\s*[(<]/,
  'BehaviorSubject / Subject': /\bnew\s+(?:Behavior|Replay)Subject\b/,
  '@if / @for': /@(?:if|for|switch)\s*\(/,
  '*ngIf / *ngFor': /\*ng(?:If|For|SwitchCase)\b/,
  'HttpClient trực tiếp': /\bHttpClient\b/,
};

/** One remark per style is enough; the reviewer needs the places, not the same text forty times. */
const LIST_FROM = 4;
const SHOWN = 12;

const norm = (p: string): string => p.replace(/\\/g, '/').replace(/^\.\//, '');

/**
 * Drift is something a change introduces. A file that was written in the other style before the
 * change and stays in it has not drifted, and nobody should be told to give up OnPush.
 */
export function settleConsistency(findings: Finding[], files: ParsedFileDiff[], base: RepoReader): Finding[] {
  const fileOf = new Map(files.map((f) => [norm(f.path), f]));
  const drifts = findings.filter((f) => f.ruleId.startsWith('drift-'));
  if (drifts.length === 0) return findings;
  const oldText = base.readMany(
    drifts.flatMap((f) => {
      const file = fileOf.get(norm(f.filePath));
      return file && file.status !== 'added' ? [norm(file.oldPath ?? file.path)] : [];
    }),
  );
  // A wrapper is the standard only where most callers go through it.
  const users = (word: string): number => new Set((base.grep?.(word) ?? []).map((h) => h.file).filter((p) => /\.ts$/.test(p) && !isTestOrGenerated(p))).size;
  const wrapperIsStandard = new Map<string, boolean>();
  const followsWrapper = (f: Finding): boolean => {
    const wrapper = /thay vì (\w+)$/.exec(f.title)?.[1];
    if (!wrapper || !base.grep) return true;
    if (!wrapperIsStandard.has(wrapper)) {
      const through = users(wrapper);
      wrapperIsStandard.set(wrapper, through >= 5 && through / (through + users('HttpClient')) >= 0.75);
    }
    return wrapperIsStandard.get(wrapper)!;
  };
  const introduced = (f: Finding): boolean => {
    if (isTestOrGenerated(norm(f.filePath))) return false;
    if (f.ruleId === 'drift-change-detection' && f.title.includes('dùng OnPush thay vì')) return false;
    if (f.ruleId === 'drift-http-layer' && !followsWrapper(f)) return false;
    const file = fileOf.get(norm(f.filePath));
    const before = file && file.status !== 'added' ? oldText.get(norm(file.oldPath ?? file.path)) : undefined;
    if (before === undefined) return true;
    const had = Object.keys(STYLE_IN_SOURCE).filter((s) => f.title.includes(`dùng ${s} thay vì`) || f.message.includes(`\`${s}\``));
    const strange = had.filter((s) => f.title.includes(`dùng ${s} thay vì`));
    // A file that mixes styles is old news only when both were there already.
    const checked = strange.length > 0 ? strange : had;
    return checked.length === 0 || !checked.every((s) => STYLE_IN_SOURCE[s].test(before));
  };

  return findings.filter((f) => !f.ruleId.startsWith('drift-') || introduced(f));
}

/** Folds the same remark on many files into one that names the places. */
export function listRepeats(findings: Finding[]): Finding[] {
  const groups = new Map<string, Finding[]>();
  for (const f of findings) {
    // One declaration repeated in many places is one problem, whatever each copy is called.
    const original = f.advisory ? f.duplicateMatch?.existingAsset.id : undefined;
    if (!original && !f.ruleId.startsWith('drift-') && f.ruleId !== UNUSUAL_FOLDER_RULE) continue;
    const key = `${f.ruleId}|${original ?? f.title}`;
    groups.set(key, [...(groups.get(key) ?? []), f]);
  }
  const listed = new Map<Finding, Finding | null>();
  for (const group of groups.values()) {
    if (group.length < LIST_FROM) continue;
    const places = group.slice(0, SHOWN).map((f) => `\`${f.filePath}:${f.line}\``).join(', ');
    const rest = group.length > SHOWN ? ` và ${group.length - SHOWN} chỗ khác` : '';
    group.forEach((f, i) =>
      listed.set(
        f,
        i > 0 ? null : { ...f, title: `${f.title} (${group.length} ${f.duplicateMatch ? 'chỗ' : 'file'})`, message: `${f.message}\n\nCác vị trí trong thay đổi này: ${places}${rest}.` },
      ),
    );
  }
  return findings.flatMap((f) => {
    if (!listed.has(f)) return [f];
    const one = listed.get(f);
    return one ? [one] : [];
  });
}
