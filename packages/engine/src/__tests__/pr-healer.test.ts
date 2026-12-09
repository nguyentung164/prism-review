import { execFile as execFileCb } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import type { Finding, ReviewRun } from '@prism/shared';
import {
  applyHealerSessionToRepo,
  discardHealerSession,
  getHealerSession,
  listHealerSessionsForRun,
  runAutonomousPrHealer,
  undoHealerPatch,
} from '../testing/pr-healer.js';

const execFile = promisify(execFileCb);

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFile('git', args, { cwd });
  return stdout;
}

const createdTempDirs: string[] = [];

async function createTempGitRepo(files: Record<string, string>): Promise<string> {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'prism-healer-test-repo-'));
  createdTempDirs.push(tmpDir);

  await git(tmpDir, ['init', '-b', 'main']);
  await git(tmpDir, ['config', 'user.name', 'Prism Test']);
  await git(tmpDir, ['config', 'user.email', 'test@prism.local']);

  for (const [relPath, content] of Object.entries(files)) {
    const absPath = path.join(tmpDir, relPath);
    await fs.mkdir(path.dirname(absPath), { recursive: true });
    await fs.writeFile(absPath, content, 'utf8');
  }

  await git(tmpDir, ['add', '-A']);
  await git(tmpDir, ['commit', '--no-verify', '-m', 'Initial commit']);

  return tmpDir;
}

function buildMockReviewRun(repoPath: string, findings: Finding[], componentFilePath: string, content: string): ReviewRun {
  const now = new Date().toISOString();
  return {
    id: `run-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`,
    repoPath,
    repoName: path.basename(repoPath),
    pr: {
      id: 'local-main',
      source: 'local-branch',
      title: 'Test Autonomous PR Healer',
      author: 'tester',
      baseRef: 'main',
      headRef: 'main',
      state: 'LOCAL',
      additions: content.split('\n').length,
      deletions: 0,
      changedFiles: 1,
      updatedAt: now,
    },
    provider: 'ast-only',
    status: 'completed',
    startedAt: now,
    completedAt: now,
    summary: {
      totalFiles: 1,
      noiseFilesCollapsed: 0,
      logicalUnits: 1,
      highRiskUnits: 1,
      totalAdditions: content.split('\n').length,
      totalDeletions: 0,
      healthScore: 62,
      countsByCategory: {
        duplicate: 0,
        structure: 0,
        consistency: 0,
        ast: findings.length,
        'ai-logic': 0,
        security: 0,
      },
      countsBySeverity: {
        critical: 0,
        high: findings.filter((f) => f.severity === 'high').length,
        medium: findings.filter((f) => f.severity === 'medium').length,
        low: 0,
        info: 0,
      },
      countsByDecision: {
        pending: findings.filter((f) => f.decision === 'pending').length,
        accepted: findings.filter((f) => f.decision === 'accepted').length,
        dismissed: 0,
        'false-positive': 0,
      },
    },
    units: [
      {
        id: 'unit-order-card',
        name: 'OrderCardComponent',
        basePath: componentFilePath.replace(/\.component\.ts$/, ''),
        featureCluster: 'orders',
        kind: 'component-triplet',
        riskTier: 'high',
        riskScore: 72,
        riskReasons: ['Missing OnPush'],
        files: [
          {
            path: componentFilePath,
            status: 'modified',
            role: 'component-ts',
            additions: content.split('\n').length,
            deletions: 0,
            isBinary: false,
            isNoise: false,
            hunks: [],
            newContent: content,
          },
        ],
        totalAdditions: content.split('\n').length,
        totalDeletions: 0,
        blastRadius: [],
        findingCounts: {
          duplicate: 0,
          structure: 0,
          consistency: 0,
          ast: findings.length,
          ai: 0,
          total: findings.length,
        },
      },
    ],
    clusters: [],
    findings,
    consistencyMetrics: [],
    duplicates: [],
    checkpoints: [],
  };
}

afterEach(async () => {
  while (createdTempDirs.length > 0) {
    const dir = createdTempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }
});

describe('Autonomous PR Healer (Isolated Git Worktree)', () => {
  it('heals OnPush + console.log + explicit any in an isolated worktree, keeps main repo untouched, cleans up worktree, applies & safe-undos byte-for-byte', async () => {
    const componentRelPath = 'src/app/orders/order-card.component.ts';
    const originalComponent = [
      `import { Component } from '@angular/core';`,
      ``,
      `@Component({`,
      `  selector: 'app-order-card',`,
      `  template: '<div>Order</div>',`,
      `})`,
      `export class OrderCardComponent {`,
      `  handleSubmit(payload: any): void {`,
      `    console.log("debug");`,
      `    this.lastPayload = payload;`,
      `  }`,
      `  lastPayload: unknown;`,
      `}`,
      ``,
    ].join('\n');

    const repoDir = await createTempGitRepo({
      [componentRelPath]: originalComponent,
    });
    const componentAbsPath = path.join(repoDir, componentRelPath);
    const originalBytes = await fs.readFile(componentAbsPath);

    const findings: Finding[] = [
      {
        id: 'f-onpush',
        runId: 'run-healer-1',
        unitId: 'unit-order-card',
        filePath: componentRelPath,
        line: 3,
        side: 'RIGHT',
        category: 'ast',
        severity: 'high',
        source: 'ast-100',
        ruleId: 'ng-missing-onpush',
        ruleName: 'Missing OnPush ChangeDetection',
        title: 'Component thiếu ChangeDetectionStrategy.OnPush',
        message: 'Thêm ChangeDetectionStrategy.OnPush vào @Component.',
        decision: 'accepted',
        verified: true,
        confidence: 1,
      },
      {
        id: 'f-any',
        runId: 'run-healer-1',
        unitId: 'unit-order-card',
        filePath: componentRelPath,
        line: 8,
        side: 'RIGHT',
        category: 'ast',
        severity: 'high',
        source: 'ast-100',
        ruleId: 'ts-explicit-any-or-ignore',
        ruleName: 'Explicit any',
        title: 'Tránh dùng kiểu any tường minh',
        message: 'Thay `: any` bằng `: unknown`.',
        decision: 'accepted',
        verified: true,
        confidence: 1,
      },
      {
        id: 'f-console',
        runId: 'run-healer-1',
        unitId: 'unit-order-card',
        filePath: componentRelPath,
        line: 9,
        side: 'RIGHT',
        category: 'ast',
        severity: 'medium',
        source: 'ast-100',
        ruleId: 'ts-console-log',
        ruleName: 'No console.log',
        title: 'Xóa console.log debug',
        message: 'Không để lại console.log trong production code.',
        codeSnippet: 'console.log("debug");',
        decision: 'accepted',
        verified: true,
        confidence: 1,
      },
    ];

    const run = buildMockReviewRun(repoDir, findings, componentRelPath, originalComponent);
    const progressSnapshots: string[] = [];

    const session = await runAutonomousPrHealer({
      run,
      request: {
        provider: 'deterministic-only',
        runCompilerCheck: false,
      },
      onProgress: (snap) => {
        progressSnapshots.push(`${snap.status}:${snap.worktreeCleaned}`);
      },
    });

    // 1. Verify healer session outcome
    expect(session.status).toBe('verified-ready');
    expect(session.worktreeCleaned).toBe(true);
    expect(session.filePatches).toHaveLength(1);
    expect(session.filePatches[0].filePath).toBe(componentRelPath);
    expect(session.resolvedFindingIds).toEqual(expect.arrayContaining(['f-onpush', 'f-any', 'f-console']));
    expect(session.remainingFindingIds).toHaveLength(0);
    expect(session.combinedPatch).toContain('ChangeDetectionStrategy.OnPush');
    expect(session.combinedPatch).toContain('ChangeDetectionStrategy');
    expect(session.combinedPatch).toContain('payload: unknown');
    expect(session.combinedPatch).toContain('-    console.log("debug");');
    expect(progressSnapshots.length).toBeGreaterThan(0);

    // 2. Verify main repo working tree is 100% UNMODIFIED after healing
    const afterHealBytes = await fs.readFile(componentAbsPath);
    expect(afterHealBytes.equals(originalBytes)).toBe(true);
    const gitStatusAfterHeal = await git(repoDir, ['status', '--porcelain']);
    expect(gitStatusAfterHeal.trim()).toBe('');

    // 3. Verify ZERO leaked worktrees in git worktree list
    const worktreeList = await git(repoDir, ['worktree', 'list', '--porcelain']);
    const worktreeEntries = worktreeList
      .split(/\r?\n/)
      .filter((line) => line.startsWith('worktree '));
    expect(worktreeEntries).toHaveLength(1);

    // 4. Verify in-memory session lookup helpers
    expect(getHealerSession(session.id)?.id).toBe(session.id);
    expect(listHealerSessionsForRun(run.id).map((s) => s.id)).toContain(session.id);

    // 5. Apply verified patch onto main repo
    const applied = await applyHealerSessionToRepo(session.id);
    expect(applied.sessionId).toBe(session.id);
    expect(applied.appliedFiles).toEqual([componentRelPath]);
    expect(applied.canUndo).toBe(true);
    expect(applied.backupId).toBeTruthy();
    expect(getHealerSession(session.id)?.status).toBe('applied');

    const diskAfterApply = await fs.readFile(componentAbsPath, 'utf8');
    expect(diskAfterApply).toContain(`import { Component, ChangeDetectionStrategy } from '@angular/core';`);
    expect(diskAfterApply).toContain('changeDetection: ChangeDetectionStrategy.OnPush,');
    expect(diskAfterApply).toContain('handleSubmit(payload: unknown): void');
    expect(diskAfterApply).not.toContain('console.log("debug")');

    // 6. Safe Undo restores the target file BYTE-FOR-BYTE to original
    const undone = await undoHealerPatch(applied.backupId);
    expect(undone.backupId).toBe(applied.backupId);
    expect(undone.restoredFiles).toEqual([componentRelPath]);

    const diskAfterUndoBytes = await fs.readFile(componentAbsPath);
    expect(diskAfterUndoBytes.equals(originalBytes)).toBe(true);
    expect(getHealerSession(session.id)?.status).toBe('verified-ready');
  });

  it('safely skips deleting console.log inside a braceless if statement and supports discarding sessions', async () => {
    const componentRelPath = 'src/app/orders/braceless.ts';
    const originalFile = [
      `export function run(flag: boolean): number {`,
      `  if (flag)`,
      `    console.log('braceless');`,
      `  return 42;`,
      `}`,
      ``,
    ].join('\n');

    const repoDir = await createTempGitRepo({
      [componentRelPath]: originalFile,
    });

    const findings: Finding[] = [
      {
        id: 'f-braceless-console',
        runId: 'run-healer-2',
        unitId: 'unit-order-card',
        filePath: componentRelPath,
        line: 3,
        side: 'RIGHT',
        category: 'ast',
        severity: 'high',
        source: 'ast-100',
        ruleId: 'ts-console-log',
        ruleName: 'No console.log',
        title: 'Xóa console.log',
        message: 'Không dùng console.log',
        codeSnippet: "console.log('braceless');",
        decision: 'accepted',
        verified: true,
        confidence: 1,
      },
    ];

    const run = buildMockReviewRun(repoDir, findings, componentRelPath, originalFile);
    const session = await runAutonomousPrHealer({
      run,
      request: {
        provider: 'deterministic-only',
        runCompilerCheck: false,
      },
    });

    expect(session.worktreeCleaned).toBe(true);
    expect(session.filePatches).toHaveLength(0);
    expect(session.remainingFindingIds).toEqual(['f-braceless-console']);
    expect(session.status).toBe('failed');

    const discarded = discardHealerSession(session.id);
    expect(discarded?.status).toBe('discarded');
    await expect(applyHealerSessionToRepo(session.id)).rejects.toThrow();

    const worktreeList = await git(repoDir, ['worktree', 'list', '--porcelain']);
    const worktreeEntries = worktreeList
      .split(/\r?\n/)
      .filter((line) => line.startsWith('worktree '));
    expect(worktreeEntries).toHaveLength(1);
  });

  it('runs real tsc --noEmit verification in isolated worktree when tsconfig.json exists', async () => {
    const componentRelPath = 'src/order-card.component.ts';
    const originalComponent = [
      `import { Component } from '@angular/core';`,
      ``,
      `@Component({`,
      `  selector: 'app-order-card',`,
      `  template: '<div>Order</div>',`,
      `})`,
      `export class OrderCardComponent {`,
      `  logItem(item: any): void {`,
      `    console.log('debug', item);`,
      `  }`,
      `}`,
      ``,
    ].join('\n');

    const tsconfigJson = JSON.stringify(
      {
        compilerOptions: {
          target: 'ES2022',
          module: 'ESNext',
          moduleResolution: 'Bundler',
          strict: true,
          experimentalDecorators: true,
          noEmit: true,
          skipLibCheck: true,
        },
        include: ['src/**/*.ts'],
      },
      null,
      2,
    );

    const repoDir = await createTempGitRepo({
      'tsconfig.json': tsconfigJson,
      [componentRelPath]: originalComponent,
    });

    const findings: Finding[] = [
      {
        id: 'f-tsc-onpush',
        runId: 'run-healer-tsc',
        unitId: 'unit-order-card',
        filePath: componentRelPath,
        line: 3,
        side: 'RIGHT',
        category: 'ast',
        severity: 'high',
        source: 'ast-100',
        ruleId: 'ng-missing-onpush',
        ruleName: 'Missing OnPush',
        title: 'Thiếu OnPush',
        message: 'Thêm ChangeDetectionStrategy.OnPush',
        decision: 'accepted',
        verified: true,
        confidence: 1,
      },
      {
        id: 'f-tsc-console',
        runId: 'run-healer-tsc',
        unitId: 'unit-order-card',
        filePath: componentRelPath,
        line: 9,
        side: 'RIGHT',
        category: 'ast',
        severity: 'medium',
        source: 'ast-100',
        ruleId: 'ts-console-log',
        ruleName: 'No console.log',
        title: 'Xóa console.log',
        message: 'Xóa console.log',
        decision: 'accepted',
        verified: true,
        confidence: 1,
      },
    ];

    const run = buildMockReviewRun(repoDir, findings, componentRelPath, originalComponent);
    const session = await runAutonomousPrHealer({
      run,
      request: {
        provider: 'deterministic-only',
        runCompilerCheck: true,
      },
    });

    expect(session.status).toBe('verified-ready');
    expect(session.worktreeCleaned).toBe(true);
    expect(session.compilerBefore?.totalErrors).toBe(0);
    expect(session.compilerAfter?.totalErrors).toBe(0);
    expect(session.steps.find((s) => s.kind === 'compiler-check')?.status).toBe('passed');

    const worktreeList = await git(repoDir, ['worktree', 'list', '--porcelain']);
    const worktreeEntries = worktreeList
      .split(/\r?\n/)
      .filter((line) => line.startsWith('worktree '));
    expect(worktreeEntries).toHaveLength(1);
  }, 25_000);
});
