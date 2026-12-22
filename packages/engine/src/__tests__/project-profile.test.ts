import { describe, expect, it } from 'vitest';
import { DEFAULT_REVIEW_RULES, describeStack, type AngularUnit, type RepoDNA } from '@prism/shared';
import { buildPrompts, buildReviewBatches, selectRelevantRules } from '../ai/batch-reviewer.js';
import { asAddedFile, gateFindings } from '../analyzer/finding-gate.js';
import { attachProjects, describeRuleScope, detectProjects, scopeRules } from '../analyzer/project-profile.js';
import { groupIntoAngularUnits } from '../analyzer/triplet-grouper.js';
import type { RepoReader } from '../git/repo-reader.js';

const memory = (files: Record<string, string>): RepoReader => ({
  read: (f) => files[f],
  readMany: (list) => new Map(list.filter((f) => f in files).map((f) => [f, files[f]])),
  files: () => Object.keys(files),
});
const stack = (files: Record<string, string>, file: string, content?: string): string =>
  describeStack(detectProjects(memory(files)).stackOf(file, content).stack);

const POM = `<project>
  <parent><groupId>org.springframework.boot</groupId><artifactId>spring-boot-starter-parent</artifactId><version>4.2.0</version></parent>
  <properties><java.version>25</java.version><doma.version>3.15.0</doma.version></properties>
  <dependencies>
    <dependency><groupId>org.seasar.doma</groupId><artifactId>doma-core</artifactId><version>\${doma.version}</version></dependency>
    <!-- <dependency><groupId>org.mybatis</groupId><artifactId>mybatis</artifactId></dependency> -->
    <dependency><groupId>a</groupId><artifactId>b</artifactId>
      <exclusions><exclusion><groupId>org.hibernate</groupId><artifactId>hibernate-core</artifactId></exclusion></exclusions></dependency>
  </dependencies>
</project>`;
const npm = (dependencies: Record<string, string>): string => JSON.stringify({ dependencies });
const MONOREPO = {
  'backend/pom.xml': POM,
  'web/package.json': npm({ '@angular/core': '^21.2.17' }),
  'admin/package.json': npm({ next: '15.1.0' }),
};

describe('detectProjects', () => {
  it.each<[string, Record<string, string>, string, string]>([
    ['pom', { 'pom.xml': POM }, 'src/A.java', 'Spring Boot 4.2.0, Doma 3.15.0, Java 25'],
    ['gradle', { 'build.gradle.kts': 'plugins {\n  id("org.springframework.boot") version "3.4.1"\n  kotlin("jvm") version "2.1.0"\n}\n// implementation("org.mybatis:mybatis:3")' }, 'src/A.kt', 'Spring Boot 3.4.1, Kotlin 2.1.0'],
    ['gradle catalog', { 'gradle/libs.versions.toml': '[versions]\nboot = "3.4.1"\n[plugins]\nboot = { id = "org.springframework.boot", version.ref = "boot" }' }, 'app/A.java', 'Spring Boot 3.4.1, Java'],
    ['npm', { 'package.json': npm({ react: '^19.1.0' }) }, 'src/a.tsx', 'React 19.1.0, TypeScript'],
    ['requirements', { 'requirements.txt': 'Django==5.1 # web\n# flask==3' }, 'app/views.py', 'Django 5.1, Python'],
    ['pyproject', { 'pyproject.toml': '[project]\nrequires-python = ">=3.12"\ndependencies = ["fastapi[standard]>=0.115"]' }, 'a.py', 'FastAPI 0.115, Python 3.12'],
    ['poetry', { 'pyproject.toml': '[tool.poetry.dependencies]\npython = "^3.11"\nflask = "^3.0"' }, 'a.py', 'Flask 3.0, Python 3.11'],
    ['go', { 'go.mod': 'module a\ngo 1.23\nrequire (\n\tgithub.com/gin-gonic/gin v1.10.0\n\tgorm.io/gorm v1.25.0 // indirect\n)' }, 'a.go', 'Gin 1.10.0, Go 1.23'],
    ['csproj', { 'Api/Api.csproj': '<Project Sdk="Microsoft.NET.Sdk.Web"><PropertyGroup><TargetFramework>net9.0</TargetFramework></PropertyGroup></Project>' }, 'Api/A.cs', 'ASP.NET Core 9.0, .NET 9.0, C#'],
    ['composer', { 'composer.json': '{"require":{"php":"^8.3","laravel/framework":"^11.0"}}' }, 'app/A.php', 'Laravel 11.0, PHP 8.3'],
    ['gemfile', { Gemfile: "gem 'rails', '~> 7.2'\n# gem 'sinatra'" }, 'app/a.rb', 'Rails 7.2, Ruby'],
    ['cargo', { 'Cargo.toml': '[dependencies]\ntokio = { version = "1.42", features = ["full"] }\naxum = "0.8"' }, 'src/a.rs', 'Tokio 1.42, Axum 0.8, Rust'],
    ['pubspec', { 'pubspec.yaml': 'environment:\n  sdk: ^3.6.0\ndependencies:\n  flutter:\n    sdk: flutter\n  flutter_riverpod: ^2.6.1' }, 'lib/a.dart', 'Flutter, Riverpod 2.6.1, Dart 3.6.0'],
  ])('reads %s', (_name, files, file, expected) => {
    expect(stack(files, file)).toBe(expected);
  });

  const PKG = npm({ '@angular/core': '^21.2.17' });
  it.each<[string, Record<string, string>, string, string]>([
    ['package-lock', { 'w/package.json': PKG, 'w/package-lock.json': JSON.stringify({ packages: { '': {}, 'node_modules/@angular/core': { version: '21.2.25' }, 'node_modules/x/node_modules/@angular/core': { version: '21.9.9' } } }) }, 'w/a.ts', 'Angular 21.2.25, TypeScript'],
    ['package-lock v1', { 'package.json': PKG, 'package-lock.json': '{"dependencies":{"@angular/core":{"version":"21.2.25"}}}' }, 'a.ts', 'Angular 21.2.25, TypeScript'],
    ['npm workspace, own copy first', { 'apps/a/package.json': PKG, 'package-lock.json': JSON.stringify({ packages: { 'apps/a': {}, 'node_modules/@angular/core': { version: '21.3.0' }, 'apps/a/node_modules/@angular/core': { version: '21.2.25' } } }) }, 'apps/a/a.ts', 'Angular 21.2.25, TypeScript'],
    ['an unrelated lockfile above', { 'apps/a/package.json': PKG, 'package-lock.json': JSON.stringify({ packages: { '': {}, 'node_modules/@angular/core': { version: '21.3.0' } } }) }, 'apps/a/a.ts', 'Angular 21.2.17, TypeScript'],
    ['pnpm', { 'web/package.json': PKG, 'pnpm-lock.yaml': "lockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    dependencies:\n      '@angular/core':\n        specifier: ^21.0.0\n        version: 21.8.0\n\n  web:\n    dependencies:\n      '@angular/core':\n        specifier: ^21.2.17\n        version: 21.2.25(rxjs@7.8.2)\n\npackages:\n\n  '@angular/core@21.8.0':\n    resolution: {}\n" }, 'web/a.ts', 'Angular 21.2.25, TypeScript'],
    ['pnpm single project', { 'package.json': PKG, 'pnpm-lock.yaml': "lockfileVersion: 5.4\n\nspecifiers:\n  '@angular/core': ^21.2.17\n\ndependencies:\n  '@angular/core': 21.2.25_rxjs@7.8.2\n" }, 'a.ts', 'Angular 21.2.25, TypeScript'],
    ['yarn', { 'package.json': PKG, 'yarn.lock': '# yarn lockfile v1\n\n\n"@angular/core@^20.0.0":\n  version "20.1.0"\n\n"@angular/core@^21.2.17":\n  version "21.2.25"\n' }, 'a.ts', 'Angular 21.2.25, TypeScript'],
    ['yarn berry', { 'package.json': PKG, 'yarn.lock': '"@angular/core@npm:^21.2.17":\n  version: 21.2.25\n  resolution: "x"\n' }, 'a.ts', 'Angular 21.2.25, TypeScript'],
    ['uv', { 'pyproject.toml': '[project]\ndependencies = ["fastapi<1"]', 'uv.lock': '[[package]]\nname = "fastapi"\nversion = "0.115.6"\n' }, 'a.py', 'FastAPI 0.115.6, Python'],
    ['cargo lock', { 'Cargo.toml': '[dependencies]\naxum = "0.8"', 'Cargo.lock': '[[package]]\nname = "axum"\nversion = "0.8.4"\n' }, 'a.rs', 'Axum 0.8.4, Rust'],
    ['composer lock', { 'composer.json': '{"require":{"laravel/framework":"^11.0"}}', 'composer.lock': '{"packages":[{"name":"laravel/framework","version":"v11.34.2"}]}' }, 'a.php', 'Laravel 11.34.2, PHP'],
    ['gemfile lock', { Gemfile: "gem 'rails', '~> 7.2'", 'Gemfile.lock': 'GEM\n  specs:\n    rails (7.2.1.2)\n      actioncable (= 7.2.1.2)\n' }, 'a.rb', 'Rails 7.2.1, Ruby'],
    ['pubspec lock', { 'pubspec.yaml': 'dependencies:\n  flutter:\n    sdk: flutter\n  flutter_riverpod: ^2.6.1', 'pubspec.lock': 'packages:\n  flutter:\n    dependency: "direct main"\n    source: sdk\n    version: "0.0.0"\n  flutter_riverpod:\n    dependency: "direct main"\n    description:\n      name: flutter_riverpod\n    version: "2.6.3"\n' }, 'a.dart', 'Flutter, Riverpod 2.6.3, Dart'],
    ['gradle lock', { 'build.gradle': "implementation 'org.seasar.doma:doma-core:3.+'", 'gradle.lockfile': '# x\norg.seasar.doma:doma-core:3.15.0=compileClasspath\n' }, 'A.java', 'Doma 3.15.0, Java'],
    ['a stale lockfile', { 'package.json': PKG, 'package-lock.json': JSON.stringify({ packages: { 'node_modules/@angular/core': { version: '20.0.0' } } }) }, 'a.ts', 'Angular 21.2.17, TypeScript'],
    ['a broken lockfile', { 'package.json': PKG, 'package-lock.json': '<<<<<<< HEAD' }, 'a.ts', 'Angular 21.2.17, TypeScript'],
  ])('takes the installed version from the lockfile: %s', (_name, files, file, expected) => {
    expect(stack(files, file)).toBe(expected);
  });

  it('gives each file the project that holds it, shared files included', () => {
    expect(stack(MONOREPO, 'web/src/a.ts')).toBe('Angular 21.2.17, TypeScript');
    expect(stack(MONOREPO, 'admin/a.tsx')).toBe('Next.js 15.1.0, React, TypeScript');
    expect(stack(MONOREPO, 'backend/src/main/resources/a.sql')).toContain('Doma 3.15.0');
    expect(stack(MONOREPO, 'web/src/a.html')).toContain('Angular');
    expect(stack({ 'pubspec.yaml': 'dependencies:\n  flutter:\n    sdk: flutter' }, 'website/index.html', '<p>x</p>')).toBe('');
    expect(stack({ ...MONOREPO, 'pubspec.yaml': 'dependencies:\n  flutter:\n    sdk: flutter' }, 'ios/A.swift')).toBe('Swift');
  });

  it('lets the nearest manifest decide the version', () => {
    const files = { 'package.json': npm({ react: '18.0.0', typescript: '5.9.0' }), 'apps/a/package.json': npm({ react: '19.0.0' }) };
    expect(stack(files, 'apps/a/x.tsx')).toBe('React 19.0.0, TypeScript 5.9.0');
  });

  it('falls back to imports when the manifest is missing or broken, and otherwise claims no framework', () => {
    expect(stack({ 'package.json': '{ oops' }, 'a.ts', "import { X } from '@angular/core';")).toBe('Angular, TypeScript');
    expect(stack({}, 'A.java', 'import org.springframework.stereotype.Service;')).toContain('Spring');
    expect(stack({}, 'a.ts', '// react and @angular/core are only mentioned')).toBe('TypeScript');
  });
});

describe('rules follow the stack', () => {
  const profile = detectProjects(memory(MONOREPO));
  const enabled = (file: string): string[] =>
    scopeRules(DEFAULT_REVIEW_RULES, [asAddedFile(file, 'x')], profile).filter((r) => r.enabled).map((r) => r.id);

  it('switches off packs of stacks the change does not touch', () => {
    expect(enabled('backend/src/A.java')).toEqual(expect.arrayContaining(['ai-spring', 'ai-doma', 'spring-proxy-private']));
    expect(enabled('backend/src/A.java').filter((id) => /angular|react|mybatis|django/.test(id))).toEqual([]);
    expect(enabled('web/a.ts')).toEqual(expect.arrayContaining(['ai-angular']));
    expect(enabled('web/a.ts').filter((id) => /react|nextjs|spring|doma/.test(id))).toEqual([]);
  });

  it('honours the version a rule needs', () => {
    const on = (version: string): boolean => {
      const p = detectProjects(memory({ 'package.json': npm({ '@angular/core': version }) }));
      return scopeRules(DEFAULT_REVIEW_RULES, [asAddedFile('a.component.html', 'x')], p).find((r) => r.id === 'drift-template-control-flow')!.enabled;
    };
    expect([on('^16.2.0'), on('^17.0.0'), on('latest')]).toEqual([false, true, true]);
  });

  it('drops a finding whose rule belongs to another stack', async () => {
    const hit = (ruleId: string, filePath: string) =>
      ({ id: ruleId + filePath, runId: 'r', unitId: 'u', filePath, line: 1, side: 'RIGHT', category: 'ast', severity: 'high', source: 'ast-100',
        ruleId, ruleName: ruleId, title: 'T', message: 'M', decision: 'pending', verified: true, confidence: 1 }) as never;
    const { findings } = await gateFindings({
      findings: [hit('ng-rxjs-subscribe-leak', 'web/a.ts'), hit('ng-rxjs-subscribe-leak', 'admin/a.ts')],
      files: [asAddedFile('web/a.ts', 'x'), asAddedFile('admin/a.ts', 'x')],
      rules: DEFAULT_REVIEW_RULES, head: memory(MONOREPO), profile, runRules: async () => [],
    });
    expect(findings.map((f) => f.filePath)).toEqual(['web/a.ts']);
  });

  it('tells Rule Studio which rules can never apply', () => {
    const scope = describeRuleScope(memory({ ...MONOREPO, 'backend/A.java': '', 'web/a.ts': '' }), DEFAULT_REVIEW_RULES);
    expect(scope.projects.map((p) => p.root)).toEqual(['admin', 'backend', 'web']);
    expect(scope.inactiveRuleIds).toEqual(expect.arrayContaining(['ai-django', 'ai-flutter', 'mybatis-raw-embed', 'python-sql-concat']));
    expect(scope.inactiveRuleIds.filter((id) => ['ai-spring', 'ai-angular', 'java-string-equality'].includes(id))).toEqual([]);
    expect(describeRuleScope(memory({}), DEFAULT_REVIEW_RULES)).toEqual({ projects: [], inactiveRuleIds: [] });
  });
});

describe('AI review follows the stack', () => {
  const units = (files: Record<string, string>): AngularUnit[] => {
    const built = groupIntoAngularUnits(Object.entries(files).map(([f, text]) => asAddedFile(f, text))).units;
    attachProjects(built, detectProjects(memory({ ...MONOREPO, ...files })));
    return built;
  };
  const service = 'package a;\nclass CartService {\n  int f(int a) {\n    if (a > 1) { return 1; }\n    return a;\n  }\n}\n';
  const dna = { goldenPatterns: { diStyle: 'inject', stateStyle: 'signals', sharedConstantsDirs: [], sharedUtilsDirs: [], sharedModelsDirs: [] }, assets: [] } as unknown as RepoDNA;

  it('never mixes projects and briefs each batch on its own stack', () => {
    const batches = buildReviewBatches(units({
      'backend/src/main/java/a/CartService.java': service,
      'web/src/cart.service.ts': 'export class CartService {\n  f(a: number) { return a > 1 ? 1 : a; }\n}\n',
    }), 'claude-cli');
    expect(batches.map((b) => b.units.length)).toEqual([1, 1]);
    const java = batches.find((b) => b.units[0].project?.root === 'backend')!;
    const rules = selectRelevantRules(java.units, DEFAULT_REVIEW_RULES);
    const { systemPrompt, userPrompt } = buildPrompts(java, rules, dna, []);
    expect(systemPrompt).toContain('Spring Boot 4.2.0, Doma 3.15.0, Java 25');
    expect(userPrompt).toContain('ai-spring');
    expect(systemPrompt + userPrompt).not.toMatch(/Angular|RxJS|React/);
    const web = batches.find((b) => b !== java)!;
    expect(buildPrompts(web, selectRelevantRules(web.units, DEFAULT_REVIEW_RULES), dna, []).systemPrompt).toContain('Angular 21.2.17');
  });

  it('sends logic of every stack to the AI, and leaves data classes and tests out', () => {
    const tier = (file: string, text: string): string => units({ [file]: text })[0].riskTier;
    const py = 'def f(a):\n    if a:\n        return 1\n    return a\n';
    expect(tier('backend/src/main/java/a/CartService.java', service)).toBe('medium');
    expect(tier('api/orders/views.py', py)).toBe('medium');
    expect(tier('lib/cart_provider.dart', 'int f(int a) {\n  if (a > 1) return 1;\n  return a;\n}\n')).toBe('medium');
    expect(tier('backend/src/main/resources/dao/a.sql', 'SELECT a FROM t WHERE id = /* id */1\n')).toBe('medium');
    expect(tier('db/V2__a.sql', 'ALTER TABLE t DROP COLUMN a;\n')).toBe('medium');
    expect(tier('backend/src/main/java/a/dto/CartDto.java', 'package a;\nclass CartDto {\n  private Integer id;\n}\n')).toBe('low');
    expect(tier('backend/src/test/java/a/CartServiceTest.java', service)).toBe('low');
    expect(tier('api/tests/test_views.py', py)).toBe('low');
    expect(tier('docs/evidence/token-run.log', 'line\n'.repeat(400))).toBe('low');
    expect(tier('db/seed.sql', "INSERT INTO t (a) VALUES ('x');\n")).toBe('low');
  });
});
