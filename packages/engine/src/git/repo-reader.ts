import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export interface RepoReader {
  /** File text in the reviewed snapshot, never from another checked-out branch. */
  read(relPath: string): string | undefined;
  readMany(relPaths: string[]): Map<string, string>;
  /** Every tracked path in the snapshot. */
  files(): string[];
  /** Lines that contain the identifier as a whole word. */
  grep?(word: string): Array<{ file: string; line: number }>;
}

const SAFE_REF_RE = /^(?!-)[\w./@^~{}-]+$/;

/** Reads one commit, or the working tree when no ref is given. */
export function createRepoReader(repoPath: string, ref?: string): RepoReader {
  const root = path.resolve(repoPath);
  const commit = ref && SAFE_REF_RE.test(ref) ? ref : undefined;
  const cache = new Map<string, string | undefined>();
  let tracked: string[] | undefined;
  const git = (args: string[], input?: string): Buffer =>
    execFileSync('git', ['-c', 'core.quotepath=false', ...args], {
      cwd: root,
      input,
      stdio: ['pipe', 'pipe', 'ignore'],
      maxBuffer: 512 * 1024 * 1024,
      timeout: 60_000,
      windowsHide: true,
    });

  const readDisk = (rel: string): string | undefined => {
    const abs = path.resolve(root, rel);
    if (!abs.startsWith(root + path.sep)) return undefined;
    try {
      return fs.statSync(abs).isFile() ? fs.readFileSync(abs, 'utf8') : undefined;
    } catch {
      return undefined;
    }
  };

  const readMany = (relPaths: string[]): Map<string, string> => {
    const wanted = [...new Set(relPaths)].filter((rel) => !cache.has(rel) && !/[\r\n]/.test(rel));
    if (wanted.length > 0 && !commit) {
      for (const rel of wanted) cache.set(rel, readDisk(rel));
    } else if (wanted.length > 0) {
      try {
        const out = git(['cat-file', '--batch'], wanted.map((rel) => `${commit}:${rel}`).join('\n') + '\n');
        let offset = 0;
        for (const rel of wanted) {
          const eol = out.indexOf(10, offset);
          if (eol < 0) break;
          const blob = /^[0-9a-f]+ (\w+) (\d+)$/.exec(out.toString('utf8', offset, eol));
          offset = eol + 1;
          if (!blob) {
            cache.set(rel, undefined);
            continue;
          }
          const end = offset + Number(blob[2]);
          cache.set(rel, blob[1] === 'blob' ? out.toString('utf8', offset, end) : undefined);
          offset = end + 1;
        }
      } catch {
        // The commit is unavailable locally. Report nothing rather than another branch's content.
      }
    }
    const result = new Map<string, string>();
    for (const rel of relPaths) {
      const text = cache.get(rel);
      if (text !== undefined) result.set(rel, text);
    }
    return result;
  };

  return {
    readMany,
    grep: (word) => {
      if (!/^[A-Za-z_]\w*$/.test(word)) return [];
      try {
        const args = ['grep', '-n', '-w', '-F', '-I', '--no-color', '--max-count=3', '-e', word, ...(commit ? [commit] : []), '--'];
        return git(args).toString('utf8').split('\n').slice(0, 400).flatMap((row) => {
          const hit = /^(.+?):(\d+):/.exec(commit && row.startsWith(`${commit}:`) ? row.slice(commit.length + 1) : row);
          return hit ? [{ file: hit[1], line: Number(hit[2]) }] : [];
        });
      } catch {
        return []; // `git grep` exits 1 when nothing matches.
      }
    },
    read: (rel) => readMany([rel]).get(rel),
    files: () => {
      if (!tracked) {
        try {
          const args = commit ? ['ls-tree', '-r', '-z', '--name-only', commit] : ['ls-files', '-z'];
          tracked = git(args).toString('utf8').split('\0').filter(Boolean);
        } catch {
          tracked = [];
        }
      }
      return tracked;
    },
  };
}
