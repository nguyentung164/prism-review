import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { deleteLocalBranch, inspectLocalBranchSafety } from '../git/github.js';

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function createTempRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prism-del-branch-'));
  git(dir, ['init', '-b', 'dev']);
  git(dir, ['config', 'user.name', 'Test User']);
  git(dir, ['config', 'user.email', 'test@prism.local']);
  fs.writeFileSync(path.join(dir, 'README.md'), '# Test Repo\n', 'utf-8');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'init']);
  return dir;
}

describe('deleteLocalBranch', () => {
  const tmpDirs: string[] = [];

  afterEach(() => {
    while (tmpDirs.length > 0) {
      const dir = tmpDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('safely deletes a merged local branch with git branch -d', async () => {
    const repo = createTempRepo();
    tmpDirs.push(repo);

    git(repo, ['checkout', '-b', 'feature/merged-ok']);
    fs.writeFileSync(path.join(repo, 'a.txt'), 'hello\n', 'utf-8');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'feat: add a']);
    git(repo, ['checkout', 'dev']);
    git(repo, ['merge', '--no-ff', 'feature/merged-ok', '-m', 'merge feature']);

    const { statusCode, result } = await deleteLocalBranch(repo, 'feature/merged-ok');
    expect(statusCode).toBe(200);
    expect(result.deleted).toBe(true);
    expect(result.forced).toBe(false);
    expect(git(repo, ['branch', '--format=%(refname:short)']).split('\n')).not.toContain(
      'feature/merged-ok',
    );
  });

  it('returns 409 BRANCH_NOT_MERGED for unmerged branch, then deletes with force: true', async () => {
    const repo = createTempRepo();
    tmpDirs.push(repo);

    git(repo, ['checkout', '-b', 'feature/unmerged-work']);
    fs.writeFileSync(path.join(repo, 'b.txt'), 'unmerged\n', 'utf-8');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'wip: unmerged']);
    git(repo, ['checkout', 'dev']);

    const safeAttempt = await deleteLocalBranch(repo, 'feature/unmerged-work');
    expect(safeAttempt.statusCode).toBe(409);
    expect(safeAttempt.result.deleted).toBe(false);
    expect(safeAttempt.result.unmerged).toBe(true);
    expect(safeAttempt.result.code).toBe('BRANCH_NOT_MERGED');

    const forceAttempt = await deleteLocalBranch(repo, 'feature/unmerged-work', { force: true });
    expect(forceAttempt.statusCode).toBe(200);
    expect(forceAttempt.result.deleted).toBe(true);
    expect(forceAttempt.result.forced).toBe(true);
    expect(git(repo, ['branch', '--format=%(refname:short)']).split('\n')).not.toContain(
      'feature/unmerged-work',
    );
  });

  it('blocks protected branches and invalid git refs', async () => {
    const repo = createTempRepo();
    tmpDirs.push(repo);

    const protectedRes = await deleteLocalBranch(repo, 'dev');
    expect(protectedRes.statusCode).toBe(400);
    expect(protectedRes.result.deleted).toBe(false);
    expect(protectedRes.result.code).toBe('PROTECTED_BRANCH');

    const flagInjectionRes = await deleteLocalBranch(repo, '--all');
    expect(flagInjectionRes.statusCode).toBe(400);
    expect(flagInjectionRes.result.deleted).toBe(false);
    expect(flagInjectionRes.result.code).toBe('INVALID_BRANCH');
  });

  it('handles checked-out branch safely: blocks dirty tree, switches cleanly when clean', async () => {
    const repo = createTempRepo();
    tmpDirs.push(repo);

    git(repo, ['checkout', '-b', 'feature/active-branch']);
    // Currently checked out without checkoutBase -> 409 CHECKED_OUT
    const noSwitchRes = await deleteLocalBranch(repo, 'feature/active-branch');
    expect(noSwitchRes.statusCode).toBe(409);
    expect(noSwitchRes.result.code).toBe('CHECKED_OUT');

    // Dirty tracked file + checkoutBase -> 409 DIRTY_WORKING_TREE
    fs.writeFileSync(path.join(repo, 'README.md'), '# Modified dirty\n', 'utf-8');
    const dirtyRes = await deleteLocalBranch(repo, 'feature/active-branch', {
      checkoutBase: 'dev',
    });
    expect(dirtyRes.statusCode).toBe(409);
    expect(dirtyRes.result.code).toBe('DIRTY_WORKING_TREE');
    expect(git(repo, ['symbolic-ref', '--short', 'HEAD'])).toBe('feature/active-branch');

    // Revert dirty change -> clean switch to dev + delete succeeds
    git(repo, ['checkout', '--', 'README.md']);
    const cleanRes = await deleteLocalBranch(repo, 'feature/active-branch', {
      checkoutBase: 'dev',
    });
    expect(cleanRes.statusCode).toBe(200);
    expect(cleanRes.result.deleted).toBe(true);
    expect(cleanRes.result.switchedToBranch).toBe('dev');
    expect(git(repo, ['symbolic-ref', '--short', 'HEAD'])).toBe('dev');
  });

  it('accurately detects remote sync, unpushed commits, and local-only unmerged risk', async () => {
    const bareRemote = fs.mkdtempSync(path.join(os.tmpdir(), 'prism-del-remote-'));
    const repo = createTempRepo();
    tmpDirs.push(bareRemote, repo);

    git(bareRemote, ['init', '--bare']);
    git(repo, ['remote', 'add', 'origin', bareRemote]);
    git(repo, ['push', '-u', 'origin', 'dev']);

    // 1. Local-only unmerged branch -> riskOfDataLoss = true
    git(repo, ['checkout', '-b', 'feature/remote-check']);
    fs.writeFileSync(path.join(repo, 'work.ts'), 'export const v = 1;\n', 'utf-8');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'feat: local commit 1']);

    const localOnly = await inspectLocalBranchSafety(repo, 'feature/remote-check');
    expect(localOnly.statusCode).toBe(200);
    expect(localOnly.result?.existsOnRemote).toBe(false);
    expect(localOnly.result?.remoteCheckSource).toBe('live-remote');
    expect(localOnly.result?.remoteState).toBe('local-only-unmerged');
    expect(localOnly.result?.unpushedCommits).toBe(1);
    expect(localOnly.result?.riskOfDataLoss).toBe(true);

    // 2. Push branch to origin -> synced-remote, riskOfDataLoss = false
    git(repo, ['push', '-u', 'origin', 'feature/remote-check']);
    const synced = await inspectLocalBranchSafety(repo, 'feature/remote-check');
    expect(synced.statusCode).toBe(200);
    expect(synced.result?.existsOnRemote).toBe(true);
    expect(synced.result?.remoteRef).toBe('origin/feature/remote-check');
    expect(synced.result?.remoteState).toBe('synced-remote');
    expect(synced.result?.unpushedCommits).toBe(0);
    expect(synced.result?.riskOfDataLoss).toBe(false);

    // 3. Add 1 unpushed local commit -> ahead-of-remote, riskOfDataLoss = true
    fs.writeFileSync(path.join(repo, 'work.ts'), 'export const v = 2;\n', 'utf-8');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'feat: local commit 2 unpushed']);
    const ahead = await inspectLocalBranchSafety(repo, 'feature/remote-check');
    expect(ahead.statusCode).toBe(200);
    expect(ahead.result?.existsOnRemote).toBe(true);
    expect(ahead.result?.remoteState).toBe('ahead-of-remote');
    expect(ahead.result?.unpushedCommits).toBe(1);
    expect(ahead.result?.riskOfDataLoss).toBe(true);

    // 4. Merge into dev and delete remote branch -> local-only-merged, riskOfDataLoss = false
    git(repo, ['checkout', 'dev']);
    git(repo, ['merge', '--no-ff', 'feature/remote-check', '-m', 'merge into dev']);
    git(repo, ['push', 'origin', ':feature/remote-check']);
    const mergedLocal = await inspectLocalBranchSafety(repo, 'feature/remote-check');
    expect(mergedLocal.statusCode).toBe(200);
    expect(mergedLocal.result?.existsOnRemote).toBe(false);
    expect(mergedLocal.result?.mergedIntoDefault).toBe(true);
    expect(mergedLocal.result?.remoteState).toBe('local-only-merged');
    expect(mergedLocal.result?.riskOfDataLoss).toBe(false);
  });

  it('handles concurrent double-delete races without returning HTTP 500', async () => {
    const repo = createTempRepo();
    tmpDirs.push(repo);

    for (let i = 0; i < 4; i++) {
      const b = `feature/race-${i}`;
      git(repo, ['checkout', '-b', b]);
      git(repo, ['checkout', 'dev']);

      const [r1, r2, r3] = await Promise.all([
        deleteLocalBranch(repo, b),
        deleteLocalBranch(repo, b),
        deleteLocalBranch(repo, b),
      ]);
      const statuses = [r1.statusCode, r2.statusCode, r3.statusCode];
      expect(statuses).toContain(200);
      for (const s of statuses) {
        expect(s).toBeLessThan(500);
      }

      const after = await deleteLocalBranch(repo, b);
      expect(after.statusCode).toBe(404);
      expect(after.result.code).toBe('NOT_FOUND');
    }
  });
});
