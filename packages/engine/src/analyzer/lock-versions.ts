import path from 'node:path';

/**
 * Exact installed versions from a package manager's lockfile. A manifest only states a range:
 * `^21.2.17` may well mean 21.2.25 on disk.
 */

type Locked = Map<string, string[]>;
/** Returns the locked versions of the packages the project in `dir` (relative to the lockfile) asks for. */
type LockReader = (text: string, dir: string) => Locked;

const add = (into: Locked, name: string, version: string | undefined): void => {
  // `link:`, `file:` and `0.0.0` (Flutter SDK packages) are not versions.
  const plain = /^v?(\d+(?:\.\d+){0,2})/.exec(version ?? '')?.[1];
  if (plain && plain !== '0.0.0') into.set(name, [...(into.get(name) ?? []), plain]);
};

const npmLock: LockReader = (text, dir) => {
  const json = JSON.parse(text) as {
    packages?: Record<string, { version?: string }>;
    dependencies?: Record<string, { version?: string }>;
  };
  const found: Locked = new Map();
  if (!json.packages) {
    if (dir === '') for (const [name, dep] of Object.entries(json.dependencies ?? {})) add(found, name, dep.version);
    return found;
  }
  // A lockfile further up only speaks for this project when it lists it as a workspace.
  if (dir !== '' && !json.packages[dir]) return found;
  for (let at = dir; ; at = path.posix.dirname(at) === '.' ? '' : path.posix.dirname(at)) {
    const prefix = `${at ? `${at}/` : ''}node_modules/`;
    for (const [key, pkg] of Object.entries(json.packages)) {
      const name = key.startsWith(prefix) ? key.slice(prefix.length) : '';
      // Node uses the copy closest to the project.
      if (name && !name.includes('node_modules/') && !found.has(name)) add(found, name, pkg.version);
    }
    if (at === '') return found;
  }
};

const pnpmLock: LockReader = (text, dir) => {
  const found: Locked = new Map();
  const hasImporters = /^importers:/m.test(text);
  let inImporters = !hasImporters && dir === '';
  let mine = inImporters;
  let name = '';
  for (const line of text.split('\n')) {
    if (/^\S/.test(line)) {
      if (hasImporters) inImporters = line.startsWith('importers:');
      else mine = dir === '' && /^(?:dev|optional)?dependencies:/i.test(line);
      continue;
    }
    if (!inImporters) continue;
    const body = hasImporters ? line.slice(2) : `  ${line}`;
    const key = /^( *)'?([^\s'][^']*?)'?:(?:\s+(.*))?$/.exec(body);
    if (!key) continue;
    const [, indent, label, value] = key;
    if (hasImporters && indent.length === 0) mine = label === (dir || '.');
    else if (mine && indent.length === 4 && value) add(found, label, value);
    else if (indent.length === 4) name = label;
    else if (mine && indent.length === 6 && label === 'version') add(found, name, value?.replace(/^'/, ''));
  }
  return found;
};

const yarnLock: LockReader = (text) => {
  const found: Locked = new Map();
  for (const block of text.split(/\n(?=\S)/)) {
    const m = /^"?((?:@[^/@"]+\/)?[^@"\s]+)@[^\n]*:\s*\n\s+version:?\s+"?([^"\s]+)/.exec(block);
    if (m) add(found, m[1], m[2]);
  }
  return found;
};

/** `[[package]]` tables: Cargo, uv, Poetry and PDM. */
const tomlLock: LockReader = (text) => {
  const found: Locked = new Map();
  for (const m of text.matchAll(/^\[\[package\]\]\s*\nname\s*=\s*"([^"]+)"\s*\nversion\s*=\s*"([^"]+)"/gm)) add(found, m[1], m[2]);
  return found;
};

const LOCKS: Record<string, [ecosystem: string, read: LockReader]> = {
  'package-lock.json': ['npm', npmLock],
  'npm-shrinkwrap.json': ['npm', npmLock],
  'pnpm-lock.yaml': ['npm', pnpmLock],
  'yarn.lock': ['npm', yarnLock],
  'uv.lock': ['python', tomlLock],
  'poetry.lock': ['python', tomlLock],
  'pdm.lock': ['python', tomlLock],
  'Cargo.lock': ['rust', tomlLock],
  'Pipfile.lock': ['python', (text) => {
    const found: Locked = new Map();
    const json = JSON.parse(text) as Record<string, Record<string, { version?: string }> | undefined>;
    for (const [name, pkg] of Object.entries({ ...json.develop, ...json.default })) add(found, name.toLowerCase(), pkg.version?.replace(/^=+/, ''));
    return found;
  }],
  'composer.lock': ['php', (text) => {
    const found: Locked = new Map();
    const json = JSON.parse(text) as Record<string, Array<{ name: string; version: string }> | undefined>;
    for (const pkg of [...(json.packages ?? []), ...(json['packages-dev'] ?? [])]) add(found, pkg.name, pkg.version);
    return found;
  }],
  'Gemfile.lock': ['ruby', (text) => {
    const found: Locked = new Map();
    for (const m of text.matchAll(/^ {4}([\w-]+) \(([\d.]+)[^)]*\)\s*$/gm)) add(found, m[1], m[2]);
    return found;
  }],
  'pubspec.lock': ['dart', (text) => {
    const found: Locked = new Map();
    for (const m of text.matchAll(/^ {2}(\w+):\s*\n((?: {4,}.*\n?)+)/gm)) add(found, m[1], /^ {4}version:\s*"?([^"\s]+)/m.exec(m[2])?.[1]);
    return found;
  }],
  'packages.lock.json': ['dotnet', (text) => {
    const found: Locked = new Map();
    const json = JSON.parse(text) as { dependencies?: Record<string, Record<string, { resolved?: string }>> };
    for (const framework of Object.values(json.dependencies ?? {})) for (const [name, pkg] of Object.entries(framework)) add(found, name, pkg.resolved);
    return found;
  }],
  'gradle.lockfile': ['jvm', (text) => {
    const found: Locked = new Map();
    for (const m of text.matchAll(/^([\w.-]+:[\w.-]+):([^=\s]+)=/gm)) add(found, m[1], m[2]);
    return found;
  }],
};

export const isLockfile = (file: string): boolean => path.posix.basename(file) in LOCKS;

function compare(a: string, b: string): number {
  const [x, y] = [a, b].map((v) => v.split('.').map(Number));
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
  return 0;
}

export type LockedVersion = (name: string, declared: string | undefined) => { version: string; source: string } | undefined;

/** Looks versions up for one project, in the nearest lockfile of its ecosystem that covers it. */
export function lockedVersions(locks: Map<string, string>, ecosystem: string, root: string): LockedVersion {
  const candidates = [...locks]
    .map(([file, text]) => ({ file, text, dir: path.posix.dirname(file), kind: LOCKS[path.posix.basename(file)] }))
    .filter((l) => l.kind[0] === ecosystem && (l.dir === '.' || l.dir === root || root.startsWith(`${l.dir}/`)))
    .sort((a, b) => (b.dir === '.' ? 0 : b.dir.length) - (a.dir === '.' ? 0 : a.dir.length));
  let read: Array<{ file: string; locked: Locked }> | undefined;
  return (name, declared) => {
    read ??= candidates.map(({ file, text, dir, kind }) => {
      try {
        return { file, locked: kind[1](text, path.posix.relative(dir, root)) };
      } catch {
        return { file, locked: new Map() }; // A lockfile with merge conflicts says nothing.
      }
    });
    for (const { file, locked } of read) {
      const versions = (locked.get(name) ?? []).filter((v) => !declared || compare(v, declared) >= 0).sort(compare);
      // A lockfile can hold several copies. Take the one the declared major asks for, and none if that is still unclear.
      const major = declared?.split('.')[0];
      const same = versions.filter((v) => !major || v.split('.')[0] === major);
      const pick = new Set(same.length > 0 ? same : versions);
      if (pick.size === 1) return { version: [...pick][0], source: file };
    }
    return undefined;
  };
}
