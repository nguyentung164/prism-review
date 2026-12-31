import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ReviewRun } from '@prism/shared';
import {
  deletePendingGitHubReview,
  extractGhApiErrorDetails,
  formatGitHubReviewPublishError,
  getExistingPendingGitHubReview,
  publishGitHubReview,
  publishGitHubImageComment,
} from '../git/github.js';

function createTempRepoWithOrigin(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prism-gh-publish-err-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@prism.local'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/acme-org/dx-system.git'], {
    cwd: dir,
    stdio: 'ignore',
  });
  fs.writeFileSync(path.join(dir, 'README.md'), '# test\n', 'utf-8');
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

describe('GitHub PR review HTTP 422 error parsing', () => {
  const tmpDirs: string[] = [];
  const originalPath = process.env.PATH;

  afterEach(() => {
    process.env.PATH = originalPath;
    while (tmpDirs.length > 0) {
      const dir = tmpDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')('posts the selected image against the stored PR and removes the temporary files', async () => {
    const dir = createTempRepoWithOrigin();
    tmpDirs.push(dir);
    const ghPath = path.join(dir, 'gh');
    const argsPath = path.join(dir, 'attachment-args.json');
    const image = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X51sAAAAASUVORK5CYII=';
    fs.writeFileSync(ghPath, `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('--help')) {
  console.log('--attach');
} else if (args[0] === 'api') {
  console.log('main');
} else if (args[0] === 'pr' && args[1] === 'comment') {
  const body = args[args.indexOf('--body-file') + 1];
  const image = args[args.indexOf('--attach') + 1];
  fs.writeFileSync(${JSON.stringify(argsPath)}, JSON.stringify({
    url: args[2], body, image, comment: fs.readFileSync(body, 'utf8'),
    attached: fs.readFileSync(image).toString('base64')
  }));
  console.log('https://github.com/acme-org/dx-system/pull/42#issuecomment-321');
} else process.exitCode = 1;
`, { mode: 0o755 });
    process.env.PATH = dir + path.delimiter + originalPath;
    const run = { repoPath: dir, pr: { source: 'github-pr', number: 42, url: 'https://github.com/acme-org/dx-system/pull/42' } } as ReviewRun;
    expect(await publishGitHubImageComment(run, 'Compiler failure', 'dGV4dA==')).toMatchObject({ success: false });
    expect(fs.existsSync(argsPath)).toBe(false);
    const result = await publishGitHubImageComment(run, 'Compiler failure', image);
    expect(result).toMatchObject({ success: true, reviewUrl: run.pr.url + '#issuecomment-321', postedComments: 0 });
    const sent = JSON.parse(fs.readFileSync(argsPath, 'utf8'));
    expect(sent).toMatchObject({ url: run.pr.url, comment: 'Compiler failure', attached: image });
    expect(fs.existsSync(sent.image)).toBe(false);
    expect(fs.existsSync(sent.body)).toBe(false);
  });

  it('extracts JSON errors from stdout even when gh writes HTTP 422 status to stderr', () => {
    const stdout = JSON.stringify({
      message: 'Unprocessable Entity',
      errors: ['User can only have one pending review per pull request'],
      documentation_url: 'https://docs.github.com/rest/pulls/reviews#create-a-review-for-a-pull-request',
      status: '422',
    });
    const stderr = 'gh: Unprocessable Entity (HTTP 422)\n';

    const extracted = extractGhApiErrorDetails(stdout, stderr);
    expect(extracted.details).toEqual([
      'User can only have one pending review per pull request',
    ]);
    expect(extracted.summary).toContain('User can only have one pending review per pull request');

    const friendly = formatGitHubReviewPublishError({ stdout, stderr }, 564);
    expect(friendly).toContain('PR #564 đã có sẵn một Pending Draft Review trên GitHub');
    expect(friendly).toContain('Comment Review');
  });

  it('formats object errors from GitHub Validation Failed responses (stale commit_id)', () => {
    const stdout = JSON.stringify({
      message: 'Validation Failed',
      errors: [
        {
          resource: 'PullRequestReview',
          code: 'custom',
          field: 'commit_id',
          message: 'commit_id is not part of the pull request',
        },
      ],
    });
    const stderr = 'gh: Validation Failed (HTTP 422)';

    const friendly = formatGitHubReviewPublishError({ stdout, stderr }, 564);
    expect(friendly).toContain('PR #564');
    expect(friendly).toContain('Commit');
  });

  it('formats own-PR request-changes 422 clearly', () => {
    const stdout = JSON.stringify({
      message: 'Unprocessable Entity',
      errors: ['Can not request changes on your own pull request'],
    });
    const stderr = 'gh: Unprocessable Entity (HTTP 422)';

    const friendly = formatGitHubReviewPublishError({ stdout, stderr }, 42);
    expect(friendly).toContain('Request Changes');
    expect(friendly).toContain('chính bạn tạo');
  });

  it('formats out-of-diff line 422 with GitHub detail', () => {
    const stdout = JSON.stringify({
      message: 'Unprocessable Entity',
      errors: ['Pull request review thread line must be part of the diff'],
    });
    const stderr = 'gh: Unprocessable Entity (HTTP 422)';

    const friendly = formatGitHubReviewPublishError({ stdout, stderr }, 99);
    expect(friendly).toContain('PR #99');
    expect(friendly).toContain('must be part of the diff');
  });

  it('preserves unknown GitHub JSON error details instead of bare HTTP 422', () => {
    const stdout = JSON.stringify({
      message: 'Unprocessable Entity',
      errors: [{ field: 'body', message: 'body is too long (maximum is 65536 characters)' }],
    });
    const stderr = 'gh: Unprocessable Entity (HTTP 422)';

    const friendly = formatGitHubReviewPublishError({ stdout, stderr }, 77);
    expect(friendly).toContain('body is too long (maximum is 65536 characters)');
  });

  it('returns friendly pending-review error end-to-end in publishGitHubReview when gh outputs 422 JSON to stdout', async () => {
    if (process.platform === 'win32') return;

    const repoDir = createTempRepoWithOrigin();
    const fakeBinDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prism-fake-gh-'));
    tmpDirs.push(repoDir, fakeBinDir);

    const ghStub = path.join(fakeBinDir, 'gh');
    fs.writeFileSync(
      ghStub,
      `#!/bin/sh
if [ "$1" = "repo" ] && [ "$2" = "view" ]; then
  echo "acme-org/dx-system"
  exit 0
fi
if [ "$1" = "api" ] && [ "$2" = "repos/acme-org/dx-system/pulls/564/reviews?per_page=100" ]; then
  printf '%s\\n' '[{"id":6256178787,"state":"PENDING","html_url":"https://github.com/acme-org/dx-system/pull/564#pullrequestreview-6256178787"}]'
  exit 0
fi
cat >/dev/null
printf '%s\\n' '{"message":"Unprocessable Entity","errors":["User can only have one pending review per pull request"],"status":"422"}'
printf '%s\\n' 'gh: Unprocessable Entity (HTTP 422)' >&2
exit 1
`,
      { encoding: 'utf-8', mode: 0o755 },
    );

    process.env.PATH = `${fakeBinDir}${path.delimiter}${originalPath ?? ''}`;

    const result = await publishGitHubReview(repoDir, 564, {
      mode: 'pending-draft',
      summaryBody: '### PrismReview Summary',
      comments: [],
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain('PR #564 đã có sẵn một Pending Draft Review trên GitHub');
    expect(result.error).not.toBe('gh: Unprocessable Entity (HTTP 422)');
    expect(result.existingPendingReviewId).toBe(6256178787);
    expect(result.existingPendingReviewUrl).toBe(
      'https://github.com/acme-org/dx-system/pull/564#pullrequestreview-6256178787',
    );
    expect(result.existingPendingReviewFilesUrl).toBe(
      'https://github.com/acme-org/dx-system/pull/564/files',
    );
  });

  it('formats own-PR approve 422 clearly', () => {
    const stdout = JSON.stringify({
      message: 'Unprocessable Entity',
      errors: ['Can not approve your own pull request'],
    });
    const stderr = 'gh: Unprocessable Entity (HTTP 422)';

    const friendly = formatGitHubReviewPublishError({ stdout, stderr }, 564);
    expect(friendly).toContain('Approve');
    expect(friendly).toContain('chính bạn tạo');
  });

  it('sends event APPROVE for summary-only approve reviews', async () => {
    if (process.platform === 'win32') return;

    const repoDir = createTempRepoWithOrigin();
    const fakeBinDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prism-fake-gh-approve-'));
    const capturedPayloadFile = path.join(fakeBinDir, 'payload.json');
    tmpDirs.push(repoDir, fakeBinDir);

    const ghStub = path.join(fakeBinDir, 'gh');
    fs.writeFileSync(
      ghStub,
      `#!/bin/sh
if [ "$1" = "repo" ] && [ "$2" = "view" ]; then
  echo "acme-org/dx-system"
  exit 0
fi
cat > "${capturedPayloadFile}"
printf '%s\\n' '{"id":999,"html_url":"https://github.com/acme-org/dx-system/pull/564#pullrequestreview-999"}'
exit 0
`,
      { encoding: 'utf-8', mode: 0o755 },
    );

    process.env.PATH = `${fakeBinDir}${path.delimiter}${originalPath ?? ''}`;

    const result = await publishGitHubReview(repoDir, 564, {
      mode: 'approve',
      summaryBody: 'LGTM!',
      comments: [],
    });

    expect(result.success).toBe(true);
    expect(result.postedComments).toBe(0);
    expect(result.reviewUrl).toBe(
      'https://github.com/acme-org/dx-system/pull/564#pullrequestreview-999',
    );

    const sent = JSON.parse(fs.readFileSync(capturedPayloadFile, 'utf-8')) as {
      event?: string;
      body?: string;
      comments?: unknown[];
    };
    expect(sent.event).toBe('APPROVE');
    expect(sent.body).toBe('LGTM!');
    expect(sent.comments).toEqual([]);
  });

  it('fetches and deletes existing pending reviews via getExistingPendingGitHubReview & deletePendingGitHubReview', async () => {
    if (process.platform === 'win32') return;

    const repoDir = createTempRepoWithOrigin();
    const fakeBinDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prism-fake-gh-pending-'));
    const deletedLogFile = path.join(fakeBinDir, 'deleted.txt');
    tmpDirs.push(repoDir, fakeBinDir);

    const ghStub = path.join(fakeBinDir, 'gh');
    fs.writeFileSync(
      ghStub,
      `#!/bin/sh
if [ "$1" = "repo" ] && [ "$2" = "view" ]; then
  echo "acme-org/dx-system"
  exit 0
fi
if [ "$1" = "api" ] && [ "$2" = "repos/acme-org/dx-system/pulls/564/reviews?per_page=100" ]; then
  printf '%s\\n' '[{"id":6256178787,"state":"PENDING","commit_id":"aac859bcb4e0be8ccd125d0680231ba125602153","html_url":"https://github.com/acme-org/dx-system/pull/564#pullrequestreview-6256178787"}]'
  exit 0
fi
if [ "$1" = "api" ] && [ "$2" = "repos/acme-org/dx-system/pulls/564/reviews/6256178787/comments?per_page=100" ]; then
  printf '%s\\n' '[{"id":1},{"id":2}]'
  exit 0
fi
if [ "$1" = "api" ] && [ "$2" = "repos/acme-org/dx-system/pulls/564/reviews/6256178787" ] && [ "$3" = "--method" ] && [ "$4" = "DELETE" ]; then
  echo "DELETED:6256178787" > "${deletedLogFile}"
  printf '%s\\n' '{"id":6256178787,"state":"PENDING"}'
  exit 0
fi
exit 1
`,
      { encoding: 'utf-8', mode: 0o755 },
    );

    process.env.PATH = `${fakeBinDir}${path.delimiter}${originalPath ?? ''}`;

    const status = await getExistingPendingGitHubReview(repoDir, 564);
    expect(status.hasPending).toBe(true);
    expect(status.review).toEqual({
      id: 6256178787,
      htmlUrl: 'https://github.com/acme-org/dx-system/pull/564#pullrequestreview-6256178787',
      filesUrl: 'https://github.com/acme-org/dx-system/pull/564/files',
      commitId: 'aac859bcb4e0be8ccd125d0680231ba125602153',
      commentCount: 2,
    });

    const invalidDelete = await deletePendingGitHubReview(repoDir, 564, 0);
    expect(invalidDelete.deleted).toBe(false);

    const delRes = await deletePendingGitHubReview(repoDir, 564, 6256178787);
    expect(delRes.deleted).toBe(true);
    expect(delRes.reviewId).toBe(6256178787);
    expect(fs.readFileSync(deletedLogFile, 'utf-8').trim()).toBe('DELETED:6256178787');
  });
});
