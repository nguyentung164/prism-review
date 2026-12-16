import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, it } from 'vitest';
import { pathToFileURL } from 'node:url';
import type {
  CleanupWorkspacesResponse,
  DeleteIsolatedWorkspaceResponse,
  IsolatedPrWorkspace,
  ListIsolatedWorkspacesResponse,
  RemoteRepoInspectResponse,
  ReviewRun,
  WorkspaceProcessInfo,
} from '@prism/shared';
import {
  detectWorkspaceCommandPresets,
  extractLocalUrlsFromLogLine,
  looksLikeRemoteRepoInput,
  parseRemoteRepoInput,
} from '../git/index.js';
import { startServer, type PrismServerHandle } from '../server.js';
import { PrismDatabase } from '../storage/db.js';

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

describe('Remote Repo & Isolated PR Workspaces (Per-PR Folder + Local Runner + Cleanup)', () => {
  let tmpRoot: string;
  let workspacesDir: string;
  let bareRemoteDir: string;
  let localDevRepoDir: string;
  let db: PrismDatabase;
  let serverHandle: PrismServerHandle;
  let prevWorkspacesEnv: string | undefined;
  let prevAllowFileEnv: string | undefined;

  beforeAll(async () => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'prism-isolated-ws-test-'));
    workspacesDir = path.join(tmpRoot, 'prism-workspaces');
    bareRemoteDir = path.join(tmpRoot, 'remote-demo-app.git');
    const seedDir = path.join(tmpRoot, 'seed-repo');
    localDevRepoDir = path.join(tmpRoot, 'local-dev-repo');

    prevWorkspacesEnv = process.env.PRISM_WORKSPACES_DIR;
    prevAllowFileEnv = process.env.PRISM_ALLOW_FILE_REMOTE;
    process.env.PRISM_WORKSPACES_DIR = workspacesDir;
    process.env.PRISM_ALLOW_FILE_REMOTE = '1';

    // 1. Create a bare remote repo with main + feat/order-pr + refs/pull/42/head
    fs.mkdirSync(bareRemoteDir, { recursive: true });
    git(bareRemoteDir, ['init', '--bare', '--initial-branch=main']);

    fs.mkdirSync(seedDir, { recursive: true });
    git(seedDir, ['init', '-b', 'main']);
    git(seedDir, ['config', 'user.name', 'Test Bot']);
    git(seedDir, ['config', 'user.email', 'bot@example.com']);

    fs.writeFileSync(
      path.join(seedDir, 'package.json'),
      JSON.stringify(
        {
          name: 'remote-demo-app',
          version: '1.0.0',
          scripts: {
            dev: 'node -e "console.log(\'Local: http://localhost:5199/\')"',
            test: 'node -e "console.log(\'ALL_TESTS_OK\')"',
            build: 'node -e "console.log(\'BUILD_OK\')"',
          },
        },
        null,
        2,
      ),
    );
    fs.mkdirSync(path.join(seedDir, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(seedDir, 'src', 'order.ts'),
      'export function total(a: number, b: number): number {\n  return a + b;\n}\n',
    );
    git(seedDir, ['add', '.']);
    git(seedDir, ['commit', '-m', 'chore: initial commit']);
    git(seedDir, ['remote', 'add', 'origin', bareRemoteDir]);
    git(seedDir, ['push', '-u', 'origin', 'main']);

    // Feature branch + PR #42 ref
    git(seedDir, ['checkout', '-b', 'feat/order-pr']);
    fs.writeFileSync(
      path.join(seedDir, 'src', 'order.ts'),
      [
        'export function total(a: number, b: number): number {',
        '  // PR #42 isolated change',
        '  const discount = 0;',
        '  return a + b - discount;',
        '}',
        '',
      ].join('\n'),
    );
    fs.writeFileSync(
      path.join(seedDir, 'src', 'badge.component.ts'),
      [
        'export class BadgeComponent {',
        '  render(html: string) {',
        '    document.body.innerHTML = html;',
        '  }',
        '}',
        '',
      ].join('\n'),
    );
    git(seedDir, ['add', '.']);
    git(seedDir, ['commit', '-m', 'feat: add order badge in PR #42']);
    git(seedDir, ['push', 'origin', 'feat/order-pr']);
    // Publish synthetic PR ref `refs/pull/42/head` into bare remote just like GitHub does
    git(seedDir, ['push', 'origin', 'HEAD:refs/pull/42/head']);

    // 2. Also create a local developer clone with an uncommitted dirty file on `main`
    git(tmpRoot, ['clone', bareRemoteDir, localDevRepoDir]);
    git(localDevRepoDir, ['config', 'user.name', 'Local Dev']);
    git(localDevRepoDir, ['config', 'user.email', 'dev@example.com']);
    fs.writeFileSync(path.join(localDevRepoDir, 'UNCOMMITTED_WIP.txt'), 'do not touch my wip!');

    // 3. Boot ephemeral Engine server
    db = new PrismDatabase(path.join(tmpRoot, 'prism.db'));
    serverHandle = await startServer(0, db);
  });

  afterAll(async () => {
    if (serverHandle) {
      await serverHandle.close();
    }
    try {
      db?.close();
    } catch {
      // ignore
    }
    if (prevWorkspacesEnv === undefined) {
      delete process.env.PRISM_WORKSPACES_DIR;
    } else {
      process.env.PRISM_WORKSPACES_DIR = prevWorkspacesEnv;
    }
    if (prevAllowFileEnv === undefined) {
      delete process.env.PRISM_ALLOW_FILE_REMOTE;
    } else {
      process.env.PRISM_ALLOW_FILE_REMOTE = prevAllowFileEnv;
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 6, retryDelay: 250 });
  });

  it('parses GitHub repo URLs, PR URLs, SSH URLs, GitLab MR URLs and blocks unsafe inputs', () => {
    assert.equal(looksLikeRemoteRepoInput('https://github.com/org/repo'), true);
    assert.equal(looksLikeRemoteRepoInput('https://github.com/org/repo/pull/123'), true);
    assert.equal(looksLikeRemoteRepoInput('git@github.com:org/repo.git'), true);
    assert.equal(looksLikeRemoteRepoInput('org/repo'), true);
    assert.equal(looksLikeRemoteRepoInput('/Users/dev/project'), false);
    assert.equal(looksLikeRemoteRepoInput('C:\\Users\\dev\\project'), false);

    const prParsed = parseRemoteRepoInput('https://github.com/systemexe-rd/dx-system/pull/42/files');
    assert.equal(prParsed.githubSlug, 'systemexe-rd/dx-system');
    assert.equal(prParsed.remoteUrl, 'https://github.com/systemexe-rd/dx-system.git');
    assert.equal(prParsed.requestedPrNumber, 42);

    const shortParsed = parseRemoteRepoInput('nguyentung164/prism-review#17');
    assert.equal(shortParsed.githubSlug, 'nguyentung164/prism-review');
    assert.equal(shortParsed.requestedPrNumber, 17);

    const sshParsed = parseRemoteRepoInput('git@github.com:org/app.git');
    assert.equal(sshParsed.githubSlug, 'org/app');
    assert.equal(sshParsed.host, 'github.com');

    const glParsed = parseRemoteRepoInput('https://gitlab.com/team/sub/service/-/merge_requests/88');
    assert.equal(glParsed.host, 'gitlab.com');
    assert.equal(glParsed.requestedPrNumber, 88);
    assert.equal(glParsed.remoteUrl, 'https://gitlab.com/team/sub/service.git');

    assert.throws(() => parseRemoteRepoInput('--upload-pack=evil'));
    assert.throws(() => parseRemoteRepoInput('ext::sh -c id'));
    assert.throws(() => parseRemoteRepoInput('javascript:alert(1)'));
  });

  it('extracts local preview URLs from Vite, Angular & Spring Boot terminal output', () => {
    assert.deepEqual(
      extractLocalUrlsFromLogLine('\x1b[32m  ➜  Local:   http://localhost:5173/\x1b[0m'),
      ['http://localhost:5173'],
    );
    assert.deepEqual(
      extractLocalUrlsFromLogLine('Local: http://0.0.0.0:4200/orders'),
      ['http://localhost:4200/orders'],
    );
    assert.deepEqual(
      extractLocalUrlsFromLogLine('Tomcat started on port(s): 8080 (http) with context path'),
      ['http://localhost:8080'],
    );
  });

  it('inspects remote repo, creates isolated PR folder, runs review & local commands, then deletes cleanly', async () => {
    const remoteFileUrl = pathToFileURL(bareRemoteDir).href;

    // 1. Inspect remote repo without full clone
    const inspectRes = await fetch(`${serverHandle.url}/api/workspaces/remote/inspect`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: remoteFileUrl }),
    });
    assert.equal(inspectRes.status, 200);
    const inspected = (await inspectRes.json()) as RemoteRepoInspectResponse;
    assert.equal(inspected.defaultBranch, 'main');
    assert.ok(inspected.branches.includes('main'));
    assert.ok(inspected.branches.includes('feat/order-pr'));
    assert.equal(inspected.mirrorCached, false);

    // 2. Start PR #42 review directly from remoteUrl -> creates isolated folder automatically
    const startRes = await fetch(`${serverHandle.url}/api/runs/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        repoPath: '',
        remoteUrl: remoteFileUrl,
        isolateWorkspace: true,
        prNumber: 42,
        baseRef: 'main',
        headRef: 'feat/order-pr',
        provider: 'ast-only',
      }),
    });
    assert.equal(startRes.status, 200);
    const started = (await startRes.json()) as {
      runId: string;
      repoPath: string;
      workspace?: IsolatedPrWorkspace;
    };
    assert.ok(started.runId);
    assert.ok(started.workspace);
    assert.equal(started.workspace.prNumber, 42);
    assert.equal(started.workspace.existsOnDisk, true);
    const nativeReal =
      typeof fs.realpathSync.native === 'function' ? fs.realpathSync.native : fs.realpathSync;
    const expectedRoot = nativeReal(workspacesDir).replace(/^\\\\\?\\([A-Za-z]:\\)/, '$1');
    const actualWorkspace = started.workspace.workspacePath.replace(/^\\\\\?\\([A-Za-z]:\\)/, '$1');
    if (process.platform === 'win32') {
      assert.ok(actualWorkspace.toLowerCase().startsWith(expectedRoot.toLowerCase()));
    } else {
      assert.ok(actualWorkspace.startsWith(expectedRoot));
    }
    assert.ok(fs.existsSync(path.join(started.workspace.workspacePath, 'src', 'badge.component.ts')));

    // Wait for AST-only review pipeline to complete
    let run: ReviewRun | null = null;
    for (let i = 0; i < 200; i++) {
      const r = await fetch(`${serverHandle.url}/api/runs/${encodeURIComponent(started.runId)}`);
      run = (await r.json()) as ReviewRun;
      if (run.status !== 'running') break;
      await new Promise((res) => setTimeout(res, 150));
    }
    assert.ok(run);
    assert.equal(run.status, 'completed');
    assert.equal(run.isolatedWorkspace?.id, started.workspace.id);
    assert.ok(run.summary.totalFiles >= 2);

    // 3. Inspect workspace detail & verify auto-detected presets
    const wsId = started.workspace.id;
    const detailRes = await fetch(`${serverHandle.url}/api/workspaces/${encodeURIComponent(wsId)}`);
    assert.equal(detailRes.status, 200);
    const wsDetail = (await detailRes.json()) as IsolatedPrWorkspace;
    assert.ok((wsDetail.sizeBytes ?? 0) > 0);
    const presets = wsDetail.commandPresets ?? [];
    assert.ok(presets.some((p) => p.kind === 'install'));
    assert.ok(presets.some((p) => p.kind === 'dev'));
    assert.ok(presets.some((p) => p.kind === 'test'));

    // Also verify monorepo subfolder detection directly
    const directPresets = await detectWorkspaceCommandPresets(wsDetail.workspacePath);
    assert.ok(directPresets.length >= 3);

    // 4. Run a local command inside the isolated PR folder that emits a localhost URL and stays alive
    const runCmdRes = await fetch(
      `${serverHandle.url}/api/workspaces/${encodeURIComponent(wsId)}/run`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          label: 'Local Dev Mock',
          kind: 'dev',
          cwdRelative: '.',
          command: `node -e "console.log('Local: http://localhost:5199/'); setInterval(() => {}, 1000)"`,
        }),
      },
    );
    assert.equal(runCmdRes.status, 200);
    const proc = (await runCmdRes.json()) as WorkspaceProcessInfo;
    assert.equal(proc.status, 'running');

    // Wait briefly for stdout URL detection
    let liveProc: WorkspaceProcessInfo | undefined;
    for (let i = 0; i < 30; i++) {
      const procsRes = await fetch(
        `${serverHandle.url}/api/workspaces/${encodeURIComponent(wsId)}/processes`,
      );
      const body = (await procsRes.json()) as { processes: WorkspaceProcessInfo[] };
      liveProc = body.processes.find((p) => p.id === proc.id);
      if (liveProc && liveProc.detectedUrls.includes('http://localhost:5199')) break;
      await new Promise((res) => setTimeout(res, 100));
    }
    assert.ok(liveProc?.detectedUrls.includes('http://localhost:5199'));

    // 5. Delete isolated workspace AFTER review -> must stop running process, delete folder & linked run!
    const delRes = await fetch(
      `${serverHandle.url}/api/workspaces/${encodeURIComponent(wsId)}?deleteRuns=1`,
      { method: 'DELETE' },
    );
    assert.equal(delRes.status, 200);
    const deleted = (await delRes.json()) as DeleteIsolatedWorkspaceResponse;
    assert.equal(deleted.ok, true);
    assert.equal(deleted.stoppedProcesses, 1);
    assert.ok(deleted.freedBytes > 0);
    assert.ok(deleted.deletedRunIds.includes(started.runId));
    assert.equal(fs.existsSync(wsDetail.workspacePath), false);

    // Verify linked run was also deleted
    const runCheckRes = await fetch(
      `${serverHandle.url}/api/runs/${encodeURIComponent(started.runId)}`,
    );
    assert.equal(runCheckRes.status, 404);
  }, 25_000);

  it('isolates a PR from a local repo without touching the user branch or uncommitted files, and supports bulk cleanup', async () => {
    const prepRes = await fetch(`${serverHandle.url}/api/workspaces/prepare`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sourceRepoPath: localDevRepoDir,
        prNumber: 42,
        baseRef: 'main',
        headRef: 'feat/order-pr',
      }),
    });
    assert.equal(prepRes.status, 200);
    const { workspace } = (await prepRes.json()) as { workspace: IsolatedPrWorkspace };
    assert.equal(workspace.kind, 'local-pr');
    assert.equal(workspace.existsOnDisk, true);
    // Isolated PR folder has PR #42 file, NOT the user's uncommitted WIP file
    assert.ok(fs.existsSync(path.join(workspace.workspacePath, 'src', 'badge.component.ts')));
    assert.equal(fs.existsSync(path.join(workspace.workspacePath, 'UNCOMMITTED_WIP.txt')), false);

    // User's original local repo stays 100% untouched on `main` with their WIP file intact!
    assert.equal(git(localDevRepoDir, ['rev-parse', '--abbrev-ref', 'HEAD']), 'main');
    assert.equal(
      fs.readFileSync(path.join(localDevRepoDir, 'UNCOMMITTED_WIP.txt'), 'utf8'),
      'do not touch my wip!',
    );

    // List workspaces shows our local-pr folder and the remote mirror cache
    const listRes = await fetch(`${serverHandle.url}/api/workspaces`);
    assert.equal(listRes.status, 200);
    const listed = (await listRes.json()) as ListIsolatedWorkspacesResponse;
    assert.ok(listed.workspaces.some((w) => w.id === workspace.id));
    assert.ok(listed.mirrors.length >= 1);

    // Bulk cleanup including mirrors removes everything cleanly
    const cleanRes = await fetch(`${serverHandle.url}/api/workspaces/cleanup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ includeMirrors: true }),
    });
    assert.equal(cleanRes.status, 200);
    const cleaned = (await cleanRes.json()) as CleanupWorkspacesResponse;
    assert.equal(cleaned.ok, true);
    assert.ok(cleaned.deletedWorkspaceIds.includes(workspace.id));
    assert.ok(cleaned.deletedMirrorIds.length >= 1);
    assert.equal(fs.existsSync(workspace.workspacePath), false);
  }, 25_000);
});
