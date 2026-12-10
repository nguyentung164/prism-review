import { execFile as execFileCb } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import {
  deleteIsolatedWorkspace,
  formatGitWorktreeError,
  isFilenameTooLongError,
  makeWorkspaceId,
  prepareIsolatedPrWorkspace,
} from '../git/workspace-manager.js';

const execFile = promisify(execFileCb);

async function runGit(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFile('git', ['-c', 'core.longpaths=true', ...args], {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test User',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test User',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  });
  return stdout.trim();
}

describe('workspace-manager long paths & error formatting', () => {
  const tempDirs: string[] = [];
  const prevWorkspacesEnv = process.env.PRISM_WORKSPACES_DIR;

  afterEach(async () => {
    if (prevWorkspacesEnv === undefined) {
      delete process.env.PRISM_WORKSPACES_DIR;
    } else {
      process.env.PRISM_WORKSPACES_DIR = prevWorkspacesEnv;
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('keeps makeWorkspaceId compact even for long org/repo and long branch names', () => {
    const id1 = makeWorkspaceId({
      repoName: 'systemexe-research-and-development/enterprise-material-estimate-platform-monorepo',
      headRef: 'feature/very-long-branch-name-for-inventory-stock-preservation-and-export',
      scopeKey: 'https://github.com/systemexe-research-and-development/enterprise-material-estimate-platform-monorepo.git',
    });
    const id2 = makeWorkspaceId({
      repoName: 'other-org/enterprise-material-estimate-platform-monorepo',
      headRef: 'feature/very-long-branch-name-for-inventory-stock-preservation-and-export',
      scopeKey: 'https://github.com/other-org/enterprise-material-estimate-platform-monorepo.git',
    });
    const prId = makeWorkspaceId({
      repoName: 'systemexe-research-and-development/dx-system',
      prNumber: 565,
      scopeKey: 'https://github.com/systemexe-research-and-development/dx-system.git',
    });

    expect(id1.length).toBeLessThanOrEqual(48);
    expect(id1).not.toBe(id2); // scopeKey hash prevents org collision
    expect(prId).toMatch(/^dx-system--pr-565-[0-9a-f]{6}$/);
  });

  it('detects and concisely formats Filename too long stderr without progress spam', () => {
    const rawStderr = [
      'Preparing worktree (detached HEAD ba0ab79b)',
      'Updating files:  31% (549/1769)\rUpdating files:  32% (567/1769)',
      'error: unable to create file 02_source_code/backend/src/main/java/jp/co/a/material/estimate/entity/custom/materialsinquirydetail/MaterialsInquiryDetailAgencyCodeEntity.java: Filename too long',
      'error: unable to create file 02_source_code/backend/src/main/resources/META-INF/jp/co/a/material/estimate/dao/domagen/TMaterialsInquiryDetailIntegrationDao/selectCurrentVersionByIdForUpdate.sql: Filename too long',
      "fatal: cannot create directory at '02_source_code/batch/src/main/resources/META-INF/jp/co/a/material/estimate/batch/dao/custom/ame/MaterialsInquiryDetailIntegrationDao': Filename too long",
    ].join('\n');

    expect(isFilenameTooLongError(rawStderr)).toBe(true);
    const formatted = formatGitWorktreeError(rawStderr);
    expect(formatted).not.toContain('Updating files:');
    expect(formatted).toContain('3 file/thư mục');
    expect(formatted).toContain('MaterialsInquiryDetailAgencyCodeEntity.java');
    expect(formatted).toContain('core.longpaths true');
    expect(formatted.length).toBeLessThan(500);
  });

  it('creates and deletes an isolated PR workspace for deeply nested enterprise Java paths', async () => {
    const rootTmp = await fs.mkdtemp(path.join(os.tmpdir(), 'prism-ws-longpath-'));
    tempDirs.push(rootTmp);

    const repoDir = path.join(rootTmp, 'enterprise-java-repo');
    const wsRoot = path.join(rootTmp, 'ws');
    await fs.mkdir(repoDir, { recursive: true });
    process.env.PRISM_WORKSPACES_DIR = wsRoot;

    await runGit(repoDir, ['init', '-b', 'main']);

    const deepRelPaths = [
      '02_source_code/backend/src/main/java/jp/co/a/material/estimate/entity/custom/materialsinquirydetail/MaterialsInquiryDetailAgencyCodeEntity.java',
      '02_source_code/backend/src/main/resources/META-INF/jp/co/a/material/estimate/dao/domagen/TMaterialsInquiryDetailIntegrationDao/selectCurrentVersionByIdForUpdate.sql',
      '02_source_code/batch/src/main/resources/META-INF/jp/co/a/material/estimate/batch/dao/custom/ame/MaterialsInquiryDetailIntegrationDao/updateStatus.sql',
    ];

    for (const rel of deepRelPaths) {
      const abs = path.join(repoDir, rel);
      await fs.mkdir(path.dirname(abs), { recursive: true });
      await fs.writeFile(abs, `-- sample content for ${path.basename(rel)}\n`, 'utf8');
    }
    await runGit(repoDir, ['add', '-A']);
    await runGit(repoDir, ['commit', '-m', 'init deep enterprise tree']);

    await runGit(repoDir, ['checkout', '-b', 'feature/deep-java-dao-update-for-material-inquiry']);
    const editedFile = path.join(repoDir, deepRelPaths[1]);
    await fs.appendFile(editedFile, 'SELECT 1;\n', 'utf8');
    await runGit(repoDir, ['add', '-A']);
    await runGit(repoDir, ['commit', '-m', 'update sql']);

    const prepared = await prepareIsolatedPrWorkspace({
      sourceRepoPath: repoDir,
      baseRef: 'main',
      headRef: 'feature/deep-java-dao-update-for-material-inquiry',
    });

    expect(prepared.reused).toBe(false);
    expect(prepared.workspace.existsOnDisk).toBe(true);
    expect(prepared.workspace.id.length).toBeLessThanOrEqual(48);

    // Every deeply nested file must exist intact in the isolated worktree
    for (const rel of deepRelPaths) {
      const content = await fs.readFile(path.join(prepared.workspace.workspacePath, rel), 'utf8');
      expect(content).toContain(path.basename(rel));
    }

    const delRes = await deleteIsolatedWorkspace(prepared.workspace.id);
    expect(delRes.ok).toBe(true);
    await expect(fs.access(prepared.workspace.workspacePath)).rejects.toThrow();
  });
});
