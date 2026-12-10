import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { computeGitDiffWithLargeDiffFallback } from '../git/github.js';

function git(cwd: string, args: string[]): void {
  execFileSync('git', args, { cwd, stdio: 'ignore' });
}

function createRepoWithLargeDocsAndCode(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prism-large-diff-'));
  git(dir, ['init', '-b', 'dev']);
  git(dir, ['config', 'user.name', 'Test User']);
  git(dir, ['config', 'user.email', 'test@prism.local']);
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'app.ts'), 'export const v = 1;\n', 'utf-8');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'init']);

  git(dir, ['checkout', '-b', 'feature/mega']);
  fs.mkdirSync(path.join(dir, 'docs', 'work-items'), { recursive: true });
  // ~180 KB of docs bloat
  fs.writeFileSync(
    path.join(dir, 'docs', 'work-items', 'huge-spec.md'),
    `${'Line of spec documentation content for testing large diff fallback\n'.repeat(3000)}`,
    'utf-8',
  );
  // Small real code change (~200 bytes)
  fs.writeFileSync(
    path.join(dir, 'src', 'app.ts'),
    'export const v = 2;\nexport function greet(name: string) { return `hi ${name}`; }\n',
    'utf-8',
  );
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'feat: mega docs + code']);
  return dir;
}

describe('computeGitDiffWithLargeDiffFallback', () => {
  const tmpDirs: string[] = [];

  afterEach(() => {
    while (tmpDirs.length > 0) {
      fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('automatically falls back to code-only diff when docs/lockfile bloat exceeds maxBuffer', async () => {
    const repo = createRepoWithLargeDocsAndCode();
    tmpDirs.push(repo);

    // 32 KB maxBuffer triggers ERR_CHILD_PROCESS_STDIO_MAXBUFFER on the ~180 KB full diff,
    // but easily fits the ~300 byte code-only diff once docs/** & *.md are excluded.
    const res = await computeGitDiffWithLargeDiffFallback(repo, 'dev', 'feature/mega', {
      useCommitRange: false,
      displayRange: 'dev..feature/mega',
      maxBuffer: 32 * 1024,
    });

    expect(res.filteredLargeDiff).toBe(true);
    expect(res.stdout).toContain('src/app.ts');
    expect(res.stdout).toContain('export function greet');
    expect(res.stdout).not.toContain('docs/work-items/huge-spec.md');
  });

  it('throws a clear Vietnamese message with diff stats when even code-only diff exceeds maxBuffer', async () => {
    const repo = createRepoWithLargeDocsAndCode();
    tmpDirs.push(repo);

    // Write ~60 KB of real TS code so even code-only exceeds 16 KB
    fs.writeFileSync(
      path.join(repo, 'src', 'huge.ts'),
      `${'export const lineValue = "abcdefghijklmnopqrstuvwxyz0123456789";\n'.repeat(1200)}`,
      'utf-8',
    );
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'feat: huge code']);

    await expect(
      computeGitDiffWithLargeDiffFallback(repo, 'dev', 'feature/mega', {
        useCommitRange: false,
        displayRange: 'dev..feature/mega',
        maxBuffer: 16 * 1024,
      }),
    ).rejects.toThrow(/quá lớn.*files? changed/i);
  });
});
