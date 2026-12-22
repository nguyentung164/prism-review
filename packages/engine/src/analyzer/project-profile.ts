import path from 'node:path';
import type { AngularUnit, ParsedFileDiff, ProjectProfile, ReviewRule, StackEntry } from '@prism/shared';
import { ruleFitsStack } from '@prism/shared';
import type { RepoReader } from '../git/repo-reader.js';
import { matchesRuleGlobs } from '../rules/loader.js';
import { isLockfile, lockedVersions } from './lock-versions.js';

/**
 * Finds out what each project in the repository is built with, from the files its own build tool
 * reads. The manifest names the framework and the lockfile its installed version, so nothing here is a guess.
 */

type Ecosystem = 'npm' | 'jvm' | 'python' | 'go' | 'dotnet' | 'php' | 'ruby' | 'rust' | 'dart';

const MANIFESTS: Array<[RegExp, Ecosystem]> = [
  [/^package\.json$/, 'npm'],
  [/^(?:pom\.xml|build\.gradle(?:\.kts)?|settings\.gradle(?:\.kts)?|libs\.versions\.toml)$/, 'jvm'],
  [/^(?:pyproject\.toml|requirements[\w.-]*\.txt|setup\.(?:py|cfg)|Pipfile)$/, 'python'],
  [/^go\.mod$/, 'go'],
  [/^(?:[^/]+\.(?:cs|fs|vb)proj|Directory\.(?:Build|Packages)\.props)$/, 'dotnet'],
  [/^composer\.json$/, 'php'],
  [/^(?:Gemfile|[^/]+\.gemspec)$/, 'ruby'],
  [/^Cargo\.toml$/, 'rust'],
  [/^pubspec\.yaml$/, 'dart'],
];

const IGNORED_DIR_RE = /(?:^|\/)(?:node_modules|vendor|third_party|testdata|fixtures|__fixtures__|dist|build|target)\//;

const ECOSYSTEM_BY_EXT: Record<string, Ecosystem> = {
  ts: 'npm', tsx: 'npm', mts: 'npm', cts: 'npm', js: 'npm', jsx: 'npm', mjs: 'npm', cjs: 'npm', vue: 'npm', svelte: 'npm',
  html: 'npm', scss: 'npm', css: 'npm', less: 'npm', sass: 'npm',
  java: 'jvm', kt: 'jvm', kts: 'jvm', groovy: 'jvm', scala: 'jvm',
  py: 'python', go: 'go', cs: 'dotnet', php: 'php', rb: 'ruby', rs: 'rust', dart: 'dart',
};
/** Mobile and native projects hold web pages without serving them, so such a page says nothing about their framework. */
const WEB_EXT_RE = /^(?:html|css|scss|less|sass)$/;
const servesWeb = (p: Declared): boolean => p.ecosystem !== 'dart' && p.ecosystem !== 'rust' && !p.stack.some((e) => e.id === 'android');
/** Files that belong to whatever project holds them. */
const SHARED_EXT_RE = /^(?:sql|xml|html|css|scss|less|sass|yml|yaml|properties|json)$/;

const LANGUAGE_BY_EXT: Record<string, [id: string, name: string]> = {
  ts: ['typescript', 'TypeScript'], tsx: ['typescript', 'TypeScript'], mts: ['typescript', 'TypeScript'], cts: ['typescript', 'TypeScript'],
  js: ['javascript', 'JavaScript'], jsx: ['javascript', 'JavaScript'], mjs: ['javascript', 'JavaScript'], cjs: ['javascript', 'JavaScript'],
  java: ['java', 'Java'], kt: ['kotlin', 'Kotlin'], kts: ['kotlin', 'Kotlin'], py: ['python', 'Python'], go: ['go', 'Go'],
  cs: ['csharp', 'C#'], php: ['php', 'PHP'], rb: ['ruby', 'Ruby'], rs: ['rust', 'Rust'], dart: ['dart', 'Dart'], swift: ['swift', 'Swift'],
  c: ['cpp', 'C/C++'], h: ['cpp', 'C/C++'], cc: ['cpp', 'C/C++'], cpp: ['cpp', 'C/C++'], cxx: ['cpp', 'C/C++'], hpp: ['cpp', 'C/C++'],
  sql: ['sql', 'SQL'], vue: ['vue', 'Vue'], svelte: ['svelte', 'Svelte'],
};

interface Known {
  id: string;
  name: string;
  /** Matched against the dependency name the build tool uses. */
  dep: RegExp;
}

const KNOWN: Record<Ecosystem, Known[]> = {
  npm: [
    { id: 'angular', name: 'Angular', dep: /^@angular\/core$/ },
    { id: 'react', name: 'React', dep: /^react$/ },
    { id: 'nextjs', name: 'Next.js', dep: /^next$/ },
    { id: 'react-native', name: 'React Native', dep: /^react-native$/ },
    { id: 'vue', name: 'Vue', dep: /^vue$/ },
    { id: 'nuxt', name: 'Nuxt', dep: /^nuxt$/ },
    { id: 'svelte', name: 'Svelte', dep: /^svelte$/ },
    { id: 'nestjs', name: 'NestJS', dep: /^@nestjs\/core$/ },
    { id: 'express', name: 'Express', dep: /^express$/ },
    { id: 'fastify', name: 'Fastify', dep: /^fastify$/ },
    { id: 'firebase-functions', name: 'Firebase Functions', dep: /^firebase-functions$/ },
    { id: 'rxjs', name: 'RxJS', dep: /^rxjs$/ },
    { id: 'prisma', name: 'Prisma', dep: /^@prisma\/client$/ },
    { id: 'typeorm', name: 'TypeORM', dep: /^typeorm$/ },
    { id: 'typescript', name: 'TypeScript', dep: /^typescript$/ },
    { id: 'mysql', name: 'MySQL', dep: /^mysql2?$/ },
    { id: 'postgresql', name: 'PostgreSQL', dep: /^(?:pg|postgres)$/ },
    { id: 'mongodb', name: 'MongoDB', dep: /^(?:mongodb|mongoose)$/ },
    { id: 'sqlserver', name: 'SQL Server', dep: /^(?:mssql|tedious)$/ },
  ],
  jvm: [
    { id: 'spring-boot', name: 'Spring Boot', dep: /^org\.springframework\.boot(?::|$)/ },
    { id: 'spring', name: 'Spring', dep: /^org\.springframework:spring-/ },
    { id: 'doma', name: 'Doma', dep: /^org\.seasar\.doma:doma-core$/ },
    { id: 'doma', name: 'Doma', dep: /^org\.seasar\.doma(?:\.boot)?:/ },
    { id: 'mybatis', name: 'MyBatis', dep: /^org\.mybatis/ },
    { id: 'jpa', name: 'JPA/Hibernate', dep: /spring-boot-starter-data-jpa$|^org\.hibernate|persistence-api$/ },
    { id: 'quarkus', name: 'Quarkus', dep: /^io\.quarkus/ },
    { id: 'micronaut', name: 'Micronaut', dep: /^io\.micronaut/ },
    { id: 'android', name: 'Android', dep: /^com\.android\.(?:application|library|tools\.build:gradle)/ },
    { id: 'kotlin', name: 'Kotlin', dep: /^org\.jetbrains\.kotlin(?:[.:]|$)/ },
    { id: 'mysql', name: 'MySQL', dep: /^(?:com\.mysql:mysql-connector-j|mysql:mysql-connector-java)$/ },
    { id: 'mariadb', name: 'MariaDB', dep: /^org\.mariadb\.jdbc:/ },
    { id: 'postgresql', name: 'PostgreSQL', dep: /^org\.postgresql:(?:postgresql|r2dbc-postgresql)$/ },
    { id: 'oracle', name: 'Oracle Database', dep: /^com\.oracle\.database\.jdbc:ojdbc/ },
    { id: 'sqlserver', name: 'SQL Server', dep: /^com\.microsoft\.sqlserver:mssql-jdbc$/ },
  ],
  python: [
    { id: 'django', name: 'Django', dep: /^django$/ },
    { id: 'fastapi', name: 'FastAPI', dep: /^fastapi$/ },
    { id: 'flask', name: 'Flask', dep: /^flask$/ },
    { id: 'sqlalchemy', name: 'SQLAlchemy', dep: /^sqlalchemy$/ },
    { id: 'mysql', name: 'MySQL', dep: /^(?:mysqlclient|pymysql|aiomysql|mysql-connector-python)$/ },
    { id: 'postgresql', name: 'PostgreSQL', dep: /^(?:psycopg(?:2|2-binary)?|asyncpg)$/ },
  ],
  go: [
    { id: 'gin', name: 'Gin', dep: /^github\.com\/gin-gonic\/gin$/ },
    { id: 'echo', name: 'Echo', dep: /^github\.com\/labstack\/echo/ },
    { id: 'fiber', name: 'Fiber', dep: /^github\.com\/gofiber\/fiber/ },
    { id: 'gorm', name: 'GORM', dep: /^gorm\.io\/gorm$/ },
    { id: 'mysql', name: 'MySQL', dep: /^(?:github\.com\/go-sql-driver\/mysql|gorm\.io\/driver\/mysql)$/ },
    { id: 'postgresql', name: 'PostgreSQL', dep: /^(?:github\.com\/lib\/pq|github\.com\/jackc\/pgx(?:\/v\d+)?|gorm\.io\/driver\/postgres)$/ },
  ],
  dotnet: [
    { id: 'aspnet', name: 'ASP.NET Core', dep: /^(?:Microsoft\.AspNetCore|Microsoft\.NET\.Sdk\.Web$)/i },
    { id: 'efcore', name: 'EF Core', dep: /^Microsoft\.EntityFrameworkCore/i },
    { id: 'dapper', name: 'Dapper', dep: /^Dapper$/i },
    { id: 'mysql', name: 'MySQL', dep: /^(?:MySqlConnector|MySql\.Data|Pomelo\.EntityFrameworkCore\.MySql)$/i },
    { id: 'postgresql', name: 'PostgreSQL', dep: /^Npgsql(?:\.EntityFrameworkCore\.PostgreSQL)?$/i },
    { id: 'sqlserver', name: 'SQL Server', dep: /^Microsoft\.(?:EntityFrameworkCore\.SqlServer|Data\.SqlClient)$/i },
  ],
  php: [
    { id: 'laravel', name: 'Laravel', dep: /^laravel\/framework$/ },
    { id: 'symfony', name: 'Symfony', dep: /^symfony\/framework-bundle$/ },
  ],
  ruby: [
    { id: 'rails', name: 'Rails', dep: /^rails$/ },
    { id: 'sinatra', name: 'Sinatra', dep: /^sinatra$/ },
    { id: 'mysql', name: 'MySQL', dep: /^(?:mysql2|trilogy)$/ },
    { id: 'postgresql', name: 'PostgreSQL', dep: /^pg$/ },
  ],
  rust: [
    { id: 'tokio', name: 'Tokio', dep: /^tokio$/ },
    { id: 'axum', name: 'Axum', dep: /^axum$/ },
    { id: 'actix', name: 'Actix Web', dep: /^actix-web$/ },
    { id: 'diesel', name: 'Diesel', dep: /^diesel$/ },
  ],
  dart: [
    { id: 'flutter', name: 'Flutter', dep: /^flutter$/ },
    { id: 'riverpod', name: 'Riverpod', dep: /^(?:flutter_|hooks_)?riverpod$/ },
    { id: 'bloc', name: 'Bloc', dep: /^(?:flutter_)?bloc$/ },
    { id: 'firestore', name: 'Cloud Firestore', dep: /^cloud_firestore$/ },
  ],
};

/** Known by their driver, whose version says nothing about the server's. */
const DATABASES = new Set(['mysql', 'mariadb', 'postgresql', 'mongodb', 'sqlserver', 'oracle']);

/** Using one of these means using the other as well. */
const IMPLIES: Record<string, [id: string, name: string]> = {
  'spring-boot': ['spring', 'Spring'],
  nextjs: ['react', 'React'],
  'react-native': ['react', 'React'],
  nuxt: ['vue', 'Vue'],
};

type Dep = { name: string; version?: string };

/** `^21.2.17`, `~5.9`, `>=3.2.3 <4` → the first plain number; an upper bound alone (`<5`) is not a version. */
function cleanVersion(raw: string | undefined): string | undefined {
  return /^[\s"'^~>=v]*(\d+(?:\.\d+){0,2})/.exec(raw ?? '')?.[1];
}

const stripXmlComments = (xml: string): string => xml.replace(/<!--[\s\S]*?-->/g, '');
const stripHash = (text: string): string => text.replace(/(^|\s)#.*$/gm, '$1');

function readNpm(text: string): { deps: Dep[] } {
  const json = JSON.parse(text) as Record<string, unknown>;
  const deps: Dep[] = [];
  for (const field of ['peerDependencies', 'devDependencies', 'dependencies']) {
    const group = json[field];
    if (!group || typeof group !== 'object') continue;
    for (const [name, version] of Object.entries(group)) deps.push({ name, version: cleanVersion(String(version)) });
  }
  return { deps };
}

function readPom(text: string): { deps: Dep[]; language?: Array<Omit<StackEntry, 'source'>> } {
  const xml = stripXmlComments(text);
  const props = new Map<string, string>();
  for (const block of xml.matchAll(/<properties>([\s\S]*?)<\/properties>/g)) {
    for (const p of block[1].matchAll(/<([\w.-]+)>\s*([^<]*?)\s*<\/\1>/g)) props.set(p[1], p[2]);
  }
  const resolve = (raw?: string): string | undefined => cleanVersion(raw?.replace(/\$\{([\w.-]+)\}/g, (_, k: string) => props.get(k) ?? ''));
  const deps: Dep[] = [];
  // Exclusions name libraries the project does not want.
  const used = xml.replace(/<exclusions>[\s\S]*?<\/exclusions>/g, '');
  for (const m of used.matchAll(/<(parent|dependency|plugin)>([\s\S]*?)<\/\1>/g)) {
    const field = (name: string): string | undefined => new RegExp(`<${name}>\\s*([^<]*?)\\s*</${name}>`).exec(m[2])?.[1];
    const group = field('groupId');
    const artifact = field('artifactId');
    if (group && artifact) deps.push({ name: `${group}:${artifact}`, version: resolve(field('version')) });
  }
  const java = resolve(props.get('java.version') ?? props.get('maven.compiler.release') ?? props.get('maven.compiler.source'));
  return { deps, language: java ? [{ id: 'java', name: 'Java', version: java }] : undefined };
}

function readGradle(text: string): { deps: Dep[]; language?: Array<Omit<StackEntry, 'source'>> } {
  const code = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)(?:\/\/|#).*$/gm, '$1');
  const deps: Dep[] = [];
  const versions = new Map([...code.matchAll(/^\s*([\w-]+)\s*=\s*"([\d.][^"]*)"/gm)].map((m) => [m[1], m[2]]));
  for (const m of code.matchAll(/["']([\w.-]+:[\w.-]+)(?::([^"'@]+))?["'](?:[^\n]*version\.ref\s*=\s*"([\w-]+)")?/g)) {
    deps.push({ name: m[1], version: cleanVersion(m[2] ?? versions.get(m[3] ?? '')) });
  }
  for (const m of code.matchAll(/\bid\s*(?:\(\s*|=\s*)?["']([\w.-]+)["']\s*\)?(?:\s*,?\s*version(?:\.ref)?\s*=?\s*["']([^"']+)["'])?/g)) {
    deps.push({ name: m[1], version: cleanVersion(versions.get(m[2] ?? '') ?? m[2]) });
  }
  for (const m of code.matchAll(/\bkotlin\s*\(\s*["']([\w.-]+)["']\s*\)(?:\s*version\s*["']([^"']+)["'])?/g)) {
    deps.push({ name: 'org.jetbrains.kotlin', version: cleanVersion(m[2]) });
  }
  const java = /(?:JavaLanguageVersion\.of\(|JavaVersion\.VERSION_|sourceCompatibility\s*=\s*["']?)(\d+)/.exec(code)?.[1];
  return { deps, language: java ? [{ id: 'java', name: 'Java', version: java }] : undefined };
}

function readPython(text: string, file: string): { deps: Dep[]; language?: Array<Omit<StackEntry, 'source'>> } {
  const body = stripHash(text);
  const deps: Dep[] = [];
  const spec = /^([A-Za-z][\w.-]*)(?:\[[^\]]*\])?\s*(?:(?:==|>=|~=|>)\s*([\d.]+))?/;
  const add = (raw: string): void => {
    const m = spec.exec(raw.trim());
    if (m) deps.push({ name: m[1].toLowerCase().replace(/_/g, '-'), version: cleanVersion(m[2]) });
  };
  if (/\.txt$/.test(file)) body.split('\n').forEach((l) => /^\s*[A-Za-z]/.test(l) && add(l));
  else {
    for (const list of body.matchAll(/(?:dependencies|install_requires|\w+)\s*=\s*\[((?:"[^"\n]*"|'[^'\n]*'|[^\]"'])*)\]/g)) {
      for (const item of list[1].matchAll(/["']([^"']+)["']/g)) add(item[1]);
    }
    // Poetry and Pipfile: `django = "^5.0"` inside a dependency table.
    for (const table of body.matchAll(/^\[(?:tool\.poetry(?:\.group\.[\w-]+)?\.(?:dev-)?dependencies|packages|dev-packages)\]\s*$([\s\S]*?)(?=^\[|(?![\s\S]))/gm)) {
      for (const m of table[1].matchAll(/^\s*([\w.-]+)\s*=\s*(?:\{[^}\n]*version\s*=\s*)?["']([^"']*)["']/gm)) {
        deps.push({ name: m[1].toLowerCase(), version: cleanVersion(m[2]) });
      }
    }
  }
  const python = cleanVersion(/(?:requires-python|python_requires|python_version|^\s*python)\s*=\s*["']([^"']+)["']/m.exec(body)?.[1]);
  return { deps, language: python ? [{ id: 'python', name: 'Python', version: python }] : undefined };
}

function readManifest(file: string, text: string, ecosystem: Ecosystem): { deps: Dep[]; language?: Array<Omit<StackEntry, 'source'>> } {
  switch (ecosystem) {
    case 'npm':
      return readNpm(text);
    case 'jvm':
      return file.endsWith('pom.xml') ? readPom(text) : readGradle(text);
    case 'python':
      return readPython(text, file);
    case 'go': {
      const version = /^go\s+([\d.]+)/m.exec(text)?.[1];
      return {
        deps: [...text.replace(/\/\/ indirect.*$/gm, '#').matchAll(/^\s*(?:require\s+)?([\w.-]+\.[\w-]+\/[\w./-]+)\s+(v[\d.]+[^\s#]*)\s*$/gm)].map((m) => ({
          name: m[1],
          version: cleanVersion(m[2]),
        })),
        language: version ? [{ id: 'go', name: 'Go', version }] : undefined,
      };
    }
    case 'dotnet': {
      const xml = stripXmlComments(text);
      const deps = [...xml.matchAll(/<(?:PackageReference|PackageVersion|FrameworkReference)\s+[^>]*?(?:Include|Update)="([^"]+)"(?:[^>]*?Version="([^"]+)")?/g)].map(
        (m) => ({ name: m[1], version: cleanVersion(m[2]) }),
      );
      const net = /<TargetFrameworks?>\s*net(?:coreapp)?([\d.]+)/.exec(xml)?.[1];
      const sdk = /<Project\s+Sdk="([^"]+)"/.exec(xml)?.[1];
      if (sdk) deps.push({ name: sdk, version: net });
      return { deps, language: net ? [{ id: 'dotnet', name: '.NET', version: net }] : undefined };
    }
    case 'php': {
      const json = JSON.parse(text) as Record<string, Record<string, string> | undefined>;
      const all = { ...json['require-dev'], ...json.require };
      const php = cleanVersion(all.php);
      return {
        deps: Object.entries(all).map(([name, v]) => ({ name, version: cleanVersion(v) })),
        language: php ? [{ id: 'php', name: 'PHP', version: php }] : undefined,
      };
    }
    case 'ruby':
      return {
        deps: [...stripHash(text).matchAll(/^\s*(?:gem|\w+\.add_(?:runtime_|development_)?dependency)\s*\(?\s*["']([\w-]+)["'](?:\s*,\s*["']([^"']+)["'])?/gm)].map((m) => ({
          name: m[1],
          version: cleanVersion(m[2]),
        })),
      };
    case 'rust': {
      const deps: Dep[] = [];
      for (const table of stripHash(text).matchAll(/^\[(?:workspace\.|target\.[^\]]+\.)?(?:dev-|build-)?dependencies\]\s*$([\s\S]*?)(?=^\[|(?![\s\S]))/gm)) {
        for (const m of table[1].matchAll(/^\s*([\w-]+)\s*=\s*(?:\{[^}\n]*?version\s*=\s*)?(?:"([^"]*)")?/gm)) deps.push({ name: m[1], version: cleanVersion(m[2]) });
      }
      return { deps };
    }
    case 'dart': {
      const deps: Dep[] = [];
      let inDeps = false;
      for (const line of stripHash(text).split('\n')) {
        if (/^\S/.test(line)) inDeps = /^(?:dependencies|dev_dependencies)\s*:/.test(line);
        const m = inDeps ? /^ {2}([\w]+)\s*:\s*(.*)$/.exec(line) : null;
        if (m) deps.push({ name: m[1], version: cleanVersion(m[2]) });
      }
      const sdk = cleanVersion(/^\s+sdk\s*:\s*["']?([^"'\n]+)/m.exec(text)?.[1]);
      return { deps, language: sdk ? [{ id: 'dart', name: 'Dart', version: sdk }] : undefined };
    }
  }
}

const ecosystemOf = (file: string): Ecosystem | undefined => MANIFESTS.find(([re]) => re.test(path.posix.basename(file)))?.[1];
const normalize = (file: string): string => file.replace(/\\/g, '/').replace(/^\.\//, '');
const extOf = (file: string): string => path.posix.extname(file).slice(1).toLowerCase();

interface Declared {
  root: string;
  ecosystem: Ecosystem;
  stack: StackEntry[];
}

export interface RepoProfile {
  /** Every project with something recognisable in its manifest. */
  projects: ProjectProfile[];
  /** What this file is built with: its own project first, then what the file itself imports. */
  stackOf(filePath: string, content?: string): ProjectProfile;
}

function mergeStack(into: Map<string, StackEntry>, entries: StackEntry[]): void {
  for (const e of entries) {
    const known = into.get(e.id);
    if (!known) into.set(e.id, { ...e });
    else if (!known.version && e.version) known.version = e.version;
  }
}

export function detectProjects(reader: RepoReader): RepoProfile {
  const manifests = reader.files().filter((f) => ecosystemOf(f) && !IGNORED_DIR_RE.test(`/${f}`));
  const locks = reader.files().filter((f) => isLockfile(f) && !IGNORED_DIR_RE.test(`/${f}`));
  const texts = reader.readMany([...manifests, ...locks]);
  const lockTexts = new Map(locks.flatMap((f) => (texts.has(f) ? [[f, texts.get(f)!] as const] : [])));
  const declared = new Map<string, Declared>();
  for (const file of manifests) {
    const text = texts.get(file);
    if (text === undefined) continue;
    const ecosystem = ecosystemOf(file)!;
    // `gradle/libs.versions.toml` describes the project above it.
    const dir = path.posix.dirname(file);
    const root = file.endsWith('libs.versions.toml') && path.posix.basename(dir) === 'gradle' ? path.posix.dirname(dir) : dir;
    let parsed: ReturnType<typeof readManifest>;
    try {
      parsed = readManifest(file, text, ecosystem);
    } catch {
      continue; // A broken manifest says nothing; the file's own imports still count.
    }
    const found = new Map<string, StackEntry>();
    const locked = lockedVersions(lockTexts, ecosystem, root);
    // Later matches of the same framework only fill in a missing version, so the most exact pattern goes first.
    for (const known of KNOWN[ecosystem]) {
      for (const dep of parsed.deps) {
        if (known.dep.test(dep.name) && DATABASES.has(known.id)) {
          mergeStack(found, [{ id: known.id, name: known.name, source: file }]);
        } else if (known.dep.test(dep.name)) {
          mergeStack(found, [{ id: known.id, name: known.name, version: dep.version, source: file, ...locked(dep.name, dep.version) }]);
        }
      }
    }
    mergeStack(found, (parsed.language ?? []).map((l) => ({ ...l, source: file })));
    for (const entry of [...found.values()]) {
      const implied = IMPLIES[entry.id];
      if (implied) mergeStack(found, [{ id: implied[0], name: implied[1], source: file }]);
    }
    const key = `${ecosystem}|${root}`;
    const project = declared.get(key) ?? { root, ecosystem, stack: [] };
    const merged = new Map(project.stack.map((e) => [e.id, e]));
    mergeStack(merged, [...found.values()]);
    project.stack = [...merged.values()];
    declared.set(key, project);
  }
  const all = [...declared.values()];

  const holders = (file: string, ecosystem?: Ecosystem): Declared[] =>
    all
      .filter((p) => (!ecosystem || p.ecosystem === ecosystem) && (p.root === '.' || file.startsWith(`${p.root}/`)))
      .sort((a, b) => (b.root === '.' ? 0 : b.root.length) - (a.root === '.' ? 0 : a.root.length));

  const stackOf = (rawPath: string, content?: string): ProjectProfile => {
    const file = normalize(rawPath);
    const ext = extOf(file);
    const own = ECOSYSTEM_BY_EXT[ext];
    let owners = own ? holders(file, own) : [];
    if (owners.length === 0 && SHARED_EXT_RE.test(ext)) {
      const nearest = holders(file).find((p) => !WEB_EXT_RE.test(ext) || servesWeb(p));
      owners = nearest ? holders(file, nearest.ecosystem) : [];
    }
    const merged = new Map<string, StackEntry>();
    // Workspaces declare shared packages in a parent manifest; the nearest one decides the version.
    for (const owner of owners) mergeStack(merged, owner.stack);
    if (content) mergeStack(merged, stackFromSource(file, content, merged));
    const language = LANGUAGE_BY_EXT[ext];
    if (language) mergeStack(merged, [{ id: language[0], name: language[1], source: file }]);
    return { root: owners[0]?.root ?? '', stack: [...merged.values()] };
  };

  return {
    projects: all
      .filter((p) => p.stack.length > 0)
      .map(({ root, stack }) => ({ root, stack }))
      .sort((a, b) => a.root.localeCompare(b.root)),
    stackOf,
  };
}

const IMPORTS: Array<[RegExp, id: string, name: string]> = [
  [/(?:from|require\s*\()\s*['"]@angular\//, 'angular', 'Angular'],
  [/(?:from|require\s*\()\s*['"]react(?:-dom)?(?:\/[^'"]*)?['"]/, 'react', 'React'],
  [/(?:from|require\s*\()\s*['"]next\//, 'nextjs', 'Next.js'],
  [/(?:from|require\s*\()\s*['"]@nestjs\//, 'nestjs', 'NestJS'],
  [/(?:from|require\s*\()\s*['"]express['"]/, 'express', 'Express'],
  [/(?:from|require\s*\()\s*['"]vue['"]/, 'vue', 'Vue'],
  [/^\s*import\s+(?:static\s+)?org\.springframework\./m, 'spring', 'Spring'],
  [/^\s*import\s+org\.seasar\.doma\./m, 'doma', 'Doma'],
  [/^\s*import\s+(?:javax|jakarta)\.persistence\./m, 'jpa', 'JPA/Hibernate'],
  [/<mapper\s+namespace|^\s*import\s+org\.apache\.ibatis\./m, 'mybatis', 'MyBatis'],
  [/^\s*(?:from|import)\s+django\b/m, 'django', 'Django'],
  [/^\s*(?:from|import)\s+fastapi\b/m, 'fastapi', 'FastAPI'],
  [/^\s*(?:from|import)\s+flask\b/m, 'flask', 'Flask'],
  [/^\s*using\s+Microsoft\.AspNetCore\b/m, 'aspnet', 'ASP.NET Core'],
  [/^\s*import\s+['"]package:flutter\//m, 'flutter', 'Flutter'],
];

/** An import in the file itself is as good as a manifest, and covers repositories without one. */
function stackFromSource(file: string, content: string, known: Map<string, StackEntry>): StackEntry[] {
  const found: StackEntry[] = IMPORTS.filter(([re]) => re.test(content)).map(([, id, name]) => ({ id, name, source: file }));
  const ext = extOf(file);
  if (ext === 'sql' && /\/\*%(?:if|for|expand|populate)\b/.test(content)) found.push({ id: 'doma', name: 'Doma', source: file });
  const hasFrontend = ['angular', 'react', 'vue', 'svelte'].some((id) => known.has(id));
  if (ext === 'html' && !hasFrontend && (/\.component\.html$/i.test(file) || /\*ng(?:If|For)\b|\[\(ngModel\)\]|@for\s*\([^)]*;\s*track\b/.test(content))) {
    found.push({ id: 'angular', name: 'Angular', source: file });
  }
  for (const entry of [...found]) {
    const implied = IMPLIES[entry.id];
    if (implied) found.push({ id: implied[0], name: implied[1], source: file });
  }
  return found;
}

/** Records on each unit which project it lives in, so every later step reviews it as that stack. */
export function attachProjects(units: AngularUnit[], profile: RepoProfile): void {
  for (const unit of units) {
    const merged = new Map<string, StackEntry>();
    let root = '';
    for (const file of unit.files) {
      const project = profile.stackOf(file.path, file.newContent);
      root ||= project.root;
      mergeStack(merged, project.stack);
    }
    unit.project = { root, stack: [...merged.values()] };
  }
}

/** Switches off rules for stacks this change does not touch, so their checks never run. */
export function scopeRules(rules: ReviewRule[], files: ParsedFileDiff[], profile: RepoProfile): ReviewRule[] {
  const stacks = files.filter((f) => !f.isNoise).map((f) => profile.stackOf(f.path, f.newContent).stack);
  return rules.map((r) => (r.enabled && !stacks.some((s) => ruleFitsStack(r, s)) ? { ...r, enabled: false } : r));
}

/** What the repository is built with, and which rules can never apply to any file in it. */
export function describeRuleScope(reader: RepoReader, rules: ReviewRule[]): { projects: ProjectProfile[]; inactiveRuleIds: string[] } {
  const profile = detectProjects(reader);
  const groups = new Map<string, { stack: StackEntry[]; files: string[] }>();
  for (const file of reader.files()) {
    const project = profile.stackOf(file);
    const key = `${project.root}|${extOf(file)}|${project.stack.length}`;
    const group = groups.get(key) ?? { stack: project.stack, files: [] };
    group.files.push(file);
    groups.set(key, group);
  }
  if (groups.size === 0) return { projects: [], inactiveRuleIds: [] };
  const applies = (rule: ReviewRule): boolean =>
    [...groups.values()].some((g) => ruleFitsStack(rule, g.stack) && g.files.some((f) => matchesRuleGlobs(f, rule.globs, rule.excludeGlobs)));
  return { projects: profile.projects, inactiveRuleIds: rules.filter((r) => !applies(r)).map((r) => r.id) };
}
