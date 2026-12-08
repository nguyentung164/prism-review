import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { WorkingTreeWatchEvent } from '@prism/shared';
import { getRepoInfo } from '../git/github.js';
import {
  computeWorkingTreeFingerprint,
  startWorkingTreeWatch,
  type WorkingTreeWatcherHandle
} from '../git/working-tree-watcher.js';

const tempDirs: string[] = [];
const handles: WorkingTreeWatcherHandle[] = [];

function createTempRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prism-watch-test-'));
  tempDirs.push(dir);
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@prismreview.local'], {
    cwd: dir,
    stdio: 'ignore'
  });
  execFileSync('git', ['config', 'user.name', 'Prism Tester'], {
    cwd: dir,
    stdio: 'ignore'
  });
  fs.writeFileSync(path.join(dir, 'app.ts'), 'export const v = 1;\n', 'utf8');
  execFileSync('git', ['add', 'app.ts'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

function getHeadSha(repoDir: string): string {
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();
}

function waitForEvent(
  events: WorkingTreeWatchEvent[],
  predicate: (ev: WorkingTreeWatchEvent) => boolean,
  timeoutMs = 5000
): Promise<WorkingTreeWatchEvent> {
  const existing = events.find(predicate);
  if (existing) return Promise.resolve(existing);

  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const timer = setInterval(() => {
      const match = events.find(predicate);
      if (match) {
        clearInterval(timer);
        resolve(match);
      } else if (Date.now() > deadline) {
        clearInterval(timer);
        reject(
          new Error(
            `Timed out waiting for matching watch event after ${timeoutMs}ms. Captured: ${JSON.stringify(events)}`
          )
        );
      }
    }, 40);
  });
}

afterEach(() => {
  while (handles.length > 0) {
    handles.pop()?.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('Working Tree & Git Commit Live Watcher', () => {
  it('detects CLI git commit immediately via .git/refs/heads/* with headChanged=true and updated headSha', async () => {
    const repoDir = createTempRepo();
    const initialSha = getHeadSha(repoDir);

    // Stage a change BEFORE starting the watcher so the commit itself only updates refs/heads/main & index
    fs.writeFileSync(path.join(repoDir, 'app.ts'), 'export const v = 2;\n', 'utf8');
    execFileSync('git', ['add', 'app.ts'], { cwd: repoDir, stdio: 'ignore' });

    const events: WorkingTreeWatchEvent[] = [];
    // Deliberately long pollIntervalMs (30s) to prove fs.watch catches CLI git commit without waiting for poll
    const handle = startWorkingTreeWatch(repoDir, (ev) => events.push(ev), {
      debounceMs: 80,
      pollIntervalMs: 30_000
    });
    handles.push(handle);

    const ready = await waitForEvent(events, (e) => e.type === 'ready');
    expect(ready.headSha).toBe(initialSha);
    expect(ready.currentBranch).toBe('main');
    expect(ready.headChanged).toBe(false);
    expect(ready.workingTree.stagedFiles).toBe(1);

    // Run CLI git commit (working tree becomes clean and HEAD advances)
    execFileSync('git', ['commit', '-m', 'bump v to 2'], { cwd: repoDir, stdio: 'ignore' });
    const nextSha = getHeadSha(repoDir);
    expect(nextSha).not.toBe(initialSha);

    const commitEv = await waitForEvent(
      events,
      (e) => e.type === 'changed' && e.headSha === nextSha,
      4000
    );
    expect(commitEv.headChanged).toBe(true);
    expect(commitEv.currentBranch).toBe('main');
    expect(commitEv.workingTree.totalFiles).toBe(0);
    expect(commitEv.changedFiles).toContain('.git/HEAD');
  });

  it('detects CLI branch switch (git checkout -b) with headChanged=true even at the same commit SHA', async () => {
    const repoDir = createTempRepo();
    const initialSha = getHeadSha(repoDir);

    const events: WorkingTreeWatchEvent[] = [];
    const handle = startWorkingTreeWatch(repoDir, (ev) => events.push(ev), {
      debounceMs: 80,
      pollIntervalMs: 30_000
    });
    handles.push(handle);

    await waitForEvent(events, (e) => e.type === 'ready');

    execFileSync('git', ['checkout', '-b', 'feat/live-watch'], { cwd: repoDir, stdio: 'ignore' });

    const branchEv = await waitForEvent(
      events,
      (e) => e.type === 'changed' && e.currentBranch === 'feat/live-watch',
      4000
    );
    expect(branchEv.headSha).toBe(initialSha);
    expect(branchEv.headChanged).toBe(true);
    expect(branchEv.changedFiles).toContain('.git/HEAD');
  });

  it('ignores .review-rules metadata writes so saving suppressions does not trigger spurious watch updates', async () => {
    const repoDir = createTempRepo();

    const events: WorkingTreeWatchEvent[] = [];
    const handle = startWorkingTreeWatch(repoDir, (ev) => events.push(ev), {
      debounceMs: 80,
      pollIntervalMs: 500
    });
    handles.push(handle);

    await waitForEvent(events, (e) => e.type === 'ready');

    fs.mkdirSync(path.join(repoDir, '.review-rules'), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, '.review-rules', 'suppressions.json'),
      JSON.stringify({ suppressions: [] }),
      'utf8'
    );

    // Wait past debounce + poll interval and confirm no spurious changed event fired
    await new Promise((r) => setTimeout(r, 750));
    expect(events.filter((e) => e.type === 'changed')).toHaveLength(0);
  });

  it('accurately parses porcelain=v2 -z renames, spaces/UTF-8 filenames, staged+unstaged, and unborn repos', async () => {
    // 1. Unborn repo check
    const unbornDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prism-watch-unborn-'));
    tempDirs.push(unbornDir);
    execFileSync('git', ['init', '-b', 'main'], { cwd: unbornDir, stdio: 'ignore' });
    fs.writeFileSync(path.join(unbornDir, 'mới 1.ts'), 'export const a = 1;\n', 'utf8');

    const unbornEvents: WorkingTreeWatchEvent[] = [];
    const unbornHandle = startWorkingTreeWatch(unbornDir, (ev) => unbornEvents.push(ev), {
      debounceMs: 80,
      pollIntervalMs: 30_000
    });
    handles.push(unbornHandle);
    const unbornReady = await waitForEvent(unbornEvents, (e) => e.type === 'ready');
    expect(unbornReady.headSha).toBe('UNBORN');
    expect(unbornReady.currentBranch).toBe('main');
    expect(unbornReady.workingTree.untrackedFiles).toBe(1);
    expect(unbornReady.workingTree.sampleFiles).toContain('mới 1.ts');

    // 2. Rename + staged/unstaged + spaced UTF-8 file in a committed repo
    const repoDir = createTempRepo();
    fs.writeFileSync(path.join(repoDir, 'both.ts'), 'export const b = 1;\n', 'utf8');
    execFileSync('git', ['add', 'both.ts'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'add both'], { cwd: repoDir, stdio: 'ignore' });

    // Rename app.ts -> "renamed file.ts" (staged rename `2 R.`)
    execFileSync('git', ['mv', 'app.ts', 'renamed file.ts'], { cwd: repoDir, stdio: 'ignore' });
    // Stage + further modify both.ts (`1 MM`)
    fs.writeFileSync(path.join(repoDir, 'both.ts'), 'export const b = 2;\n', 'utf8');
    execFileSync('git', ['add', 'both.ts'], { cwd: repoDir, stdio: 'ignore' });
    fs.writeFileSync(path.join(repoDir, 'both.ts'), 'export const b = 3;\n', 'utf8');
    // Untracked UTF-8 file with spaces (`?`)
    fs.writeFileSync(path.join(repoDir, 'tệp mới.ts'), 'export const c = 1;\n', 'utf8');

    const fp = await computeWorkingTreeFingerprint(repoDir);
    expect(fp.workingTree.stagedFiles).toBe(2); // renamed file.ts + both.ts
    expect(fp.workingTree.unstagedFiles).toBe(1); // both.ts
    expect(fp.workingTree.untrackedFiles).toBe(1); // tệp mới.ts
    expect(fp.workingTree.totalFiles).toBe(3);
    expect(fp.dirtyFiles).toEqual(['both.ts', 'renamed file.ts', 'tệp mới.ts']);
  });

  it('supports localOnly mode in getRepoInfo without calling GitHub network CLI', async () => {
    const repoDir = createTempRepo();
    execFileSync('git', ['checkout', '-b', 'feat/local-watch-test'], {
      cwd: repoDir,
      stdio: 'ignore'
    });
    fs.writeFileSync(path.join(repoDir, 'app.ts'), 'export const v = 99;\n', 'utf8');
    execFileSync('git', ['add', 'app.ts'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'feature commit'], { cwd: repoDir, stdio: 'ignore' });
    // Add a fake GitHub remote to verify localOnly skips `gh pr list` cleanly and fast
    execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/acme/nonexistent-test.git'], {
      cwd: repoDir,
      stdio: 'ignore'
    });

    const info = await getRepoInfo(repoDir, { localOnly: true });
    expect(info.currentBranch).toBe('feat/local-watch-test');
    expect(info.branches).toContain('feat/local-watch-test');
    expect(info.branches).toContain('main');
    expect(info.prs.every((p) => p.source !== 'github-pr')).toBe(true);
    expect(info.prs.some((p) => p.source === 'local-branch' && p.headRef === 'feat/local-watch-test')).toBe(
      true
    );
  });
});
