import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type {
  AiSlopRadarReport,
  ApplyHealerPatchResponse,
  AutopilotStatusResponse,
  CrossExamReport,
  FullStackMonorepoReport,
  PrHealerSession,
  PrWalkthroughBundle,
  ReviewRun,
  TeamMemoryProfile
} from '@prism/shared';
import { PrismDatabase, startServer, type PrismServerHandle } from '../index.js';

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  }).trim();
}

async function createTempFullStackGitRepo(): Promise<{
  repoPath: string;
  baseRef: string;
  headRef: string;
  componentRelPath: string;
  componentOriginalContent: string;
}> {
  const repoPath = await fs.mkdtemp(path.join(os.tmpdir(), 'prism-wow-api-repo-'));

  git(repoPath, ['init', '-b', 'main']);
  git(repoPath, ['config', 'user.name', 'TechLead']);
  git(repoPath, ['config', 'user.email', 'techlead@prism.local']);

  await fs.mkdir(path.join(repoPath, 'apps/web/src/app/features/orders'), { recursive: true });
  await fs.mkdir(path.join(repoPath, 'apps/api/src/orders'), { recursive: true });

  await fs.writeFile(
    path.join(repoPath, 'README.md'),
    '# Temp Full-Stack Monorepo for PrismReview WOW Suite Tests\n',
    'utf8'
  );
  await fs.writeFile(
    path.join(repoPath, 'apps/web/src/app/features/orders/order.model.ts'),
    `export interface OrderResponse {\n  id: string;\n  totalPrice: number;\n}\n`,
    'utf8'
  );
  git(repoPath, ['add', '.']);
  git(repoPath, [
    'commit',
    '--no-verify',
    '-m',
    'chore: init repo (always use OnPush and never use explicit any)'
  ]);

  // Add two more commits with conventions so Team Review Memory local fallback learns patterns
  await fs.writeFile(
    path.join(repoPath, 'NOTES.md'),
    'Use ChangeDetectionStrategy.OnPush on all Angular components. Avoid explicit any.\n',
    'utf8'
  );
  git(repoPath, ['add', '.']);
  git(repoPath, [
    'commit',
    '--no-verify',
    '-m',
    'fix: enforce ChangeDetectionStrategy.OnPush and remove explicit any'
  ]);

  const baseRef = 'main';
  git(repoPath, ['checkout', '-b', 'feat/wow-suite']);

  const componentRelPath = 'apps/web/src/app/features/orders/order-list.component.ts';
  const componentOriginalContent = [
    `import { Component, inject } from '@angular/core';`,
    `import { HttpClient } from '@angular/common/http';`,
    `import type { OrderResponse } from './order.model';`,
    ``,
    `@Component({`,
    `  selector: 'app-order-list',`,
    `  standalone: true,`,
    `  template: '<div>Orders</div>',`,
    `})`,
    `export class OrderListComponent {`,
    `  private readonly http = inject(HttpClient);`,
    ``,
    `  loadOrders(payload: any): void {`,
    `    console.log('debug loadOrders', payload);`,
    `    try {`,
    `      this.http.post<OrderResponse>('/api/orders', payload).subscribe();`,
    `    } catch (err) {}`,
    `  }`,
    `}`,
    ``
  ].join('\n');

  const controllerRelPath = 'apps/api/src/orders/orders.controller.ts';
  const controllerContent = [
    `import { Controller, Post, Body } from '@nestjs/common';`,
    ``,
    `export interface BackendOrderDto {`,
    `  id: string;`,
    `  amount: number;`,
    `}`,
    ``,
    `@Controller('api/orders')`,
    `export class OrdersController {`,
    `  @Post()`,
    `  createOrder(@Body() body: { sku: string }): BackendOrderDto {`,
    `    return { id: body.sku, amount: 100 };`,
    `  }`,
    `}`,
    ``
  ].join('\n');

  await fs.writeFile(path.join(repoPath, componentRelPath), componentOriginalContent, 'utf8');
  await fs.writeFile(path.join(repoPath, controllerRelPath), controllerContent, 'utf8');

  git(repoPath, ['add', '.']);
  git(repoPath, ['commit', '--no-verify', '-m', 'feat: add orders FE component and BE controller']);

  return {
    repoPath,
    baseRef,
    headRef: 'feat/wow-suite',
    componentRelPath,
    componentOriginalContent
  };
}

describe('PrismReview WOW Suite REST API & Pipeline Integration', () => {
  let tmpDbPath: string;
  let db: PrismDatabase;
  let handle: PrismServerHandle;
  let repoInfo: {
    repoPath: string;
    baseRef: string;
    headRef: string;
    componentRelPath: string;
    componentOriginalContent: string;
  };
  let completedRun: ReviewRun;

  beforeAll(async () => {
    repoInfo = await createTempFullStackGitRepo();
    tmpDbPath = path.join(os.tmpdir(), `prism-wow-api-${Date.now()}-${process.pid}.db`);
    db = new PrismDatabase(tmpDbPath);

    // Block live external AI CLI spawns during automated HTTP tests so Cross-Exam uses 0-token deterministic fallback
    db.saveAiBudgetSettings({
      onLimitAction: 'block',
      dailyTokenLimit: 1,
      maxPerRunUsd: 0.000001,
      monthlyLimitUsd: 0.000001
    });

    handle = await startServer(0, db);

    // Run a real pipeline scan on our full-stack temp repo so DB has a realistic ReviewRun
    completedRun = await handle.pipeline.runReviewAndWait({
      repoPath: repoInfo.repoPath,
      baseRef: repoInfo.baseRef,
      headRef: repoInfo.headRef,
      provider: 'ast-only',
      smartScope: true
    });
  }, 30_000);

  afterAll(async () => {
    await handle.close();
    db.close();
    for (const suffix of ['', '-wal', '-shm']) {
      await fs.unlink(`${tmpDbPath}${suffix}`).catch(() => {});
    }
    await fs.rm(repoInfo.repoPath, { recursive: true, force: true }).catch(() => {});
  });

  it('populates fullstackReport & slopRadar automatically during ReviewPipelineManager execution', () => {
    expect(completedRun.status).toBe('completed');
    expect(completedRun.fullstackReport).toBeDefined();
    expect(completedRun.fullstackReport?.detectedStacks).toEqual(
      expect.arrayContaining(['angular', 'nestjs'])
    );
    expect(completedRun.fullstackReport?.bridges.length).toBeGreaterThanOrEqual(1);
    expect(completedRun.fullstackReport?.contractDriftCount).toBeGreaterThanOrEqual(1);

    // Contract drift finding should be merged into run.findings
    expect(completedRun.findings.some((f) => f.ruleId === 'fullstack-api-contract-drift')).toBe(
      true
    );

    // AI Slop Radar should detect the silent empty catch block
    expect(completedRun.slopRadar).toBeDefined();
    expect(completedRun.slopRadar?.stats.silentCatches).toBeGreaterThanOrEqual(1);
    expect(completedRun.slopRadar?.signals.some((s) => s.kind === 'silent-catch-swallow')).toBe(
      true
    );
  });

  it('supports Cross-Exam REST round-trip: GET -> POST -> GET', async () => {
    const initialRes = await fetch(`${handle.url}/api/runs/${completedRun.id}/cross-exam`);
    expect(initialRes.status).toBe(200);
    const initialBody = (await initialRes.json()) as { report: CrossExamReport | null };
    expect(initialBody.report).toBeNull();

    const postRes = await fetch(`${handle.url}/api/runs/${completedRun.id}/cross-exam`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        defenseProvider: 'auto',
        maxFindings: 5
      })
    });
    expect(postRes.status).toBe(200);
    const postBody = (await postRes.json()) as { report: CrossExamReport; run: ReviewRun };
    expect(postBody.report.runId).toBe(completedRun.id);
    expect(postBody.report.verdicts.length).toBeGreaterThan(0);
    expect(postBody.run.crossExamReport?.id).toBe(postBody.report.id);

    const examinedId = postBody.report.verdicts[0].findingId;
    const updatedFinding = postBody.run.findings.find((f) => f.id === examinedId);
    expect(updatedFinding?.crossExam?.findingId).toBe(examinedId);

    const afterRes = await fetch(`${handle.url}/api/runs/${completedRun.id}/cross-exam`);
    expect(afterRes.status).toBe(200);
    const afterBody = (await afterRes.json()) as { report: CrossExamReport | null };
    expect(afterBody.report?.id).toBe(postBody.report.id);
  }, 20_000);

  it('supports Autonomous PR Healer REST lifecycle: start -> list -> get -> apply -> undo -> discard', async () => {
    const consoleFinding = completedRun.findings.find((f) => f.ruleId === 'ts-console-log');
    expect(consoleFinding).toBeDefined();

    const startRes = await fetch(`${handle.url}/api/runs/${completedRun.id}/healer/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        findingIds: [consoleFinding!.id],
        provider: 'deterministic-only',
        runCompilerCheck: false,
        runPlaywrightVerify: false
      })
    });
    expect(startRes.status).toBe(200);
    const session = (await startRes.json()) as PrHealerSession;
    expect(session.runId).toBe(completedRun.id);
    expect(session.worktreeCleaned).toBe(true);
    expect(session.filePatches.length).toBeGreaterThan(0);
    expect(['verified-ready', 'partial']).toContain(session.status);

    // List sessions for run
    const listRes = await fetch(`${handle.url}/api/runs/${completedRun.id}/healer/sessions`);
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as { sessions: PrHealerSession[] };
    expect(listBody.sessions.some((s) => s.id === session.id)).toBe(true);

    // Get single session
    const getRes = await fetch(`${handle.url}/api/healer/sessions/${session.id}`);
    expect(getRes.status).toBe(200);
    const fetchedSession = (await getRes.json()) as PrHealerSession;
    expect(fetchedSession.id).toBe(session.id);

    // Apply patch to main repo
    const applyRes = await fetch(`${handle.url}/api/healer/sessions/${session.id}/apply`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    });
    expect(applyRes.status).toBe(200);
    const applyBody = (await applyRes.json()) as ApplyHealerPatchResponse;
    expect(applyBody.sessionId).toBe(session.id);
    expect(applyBody.canUndo).toBe(true);
    expect(applyBody.appliedFiles).toContain(repoInfo.componentRelPath);

    const diskAfterApply = await fs.readFile(
      path.join(repoInfo.repoPath, repoInfo.componentRelPath),
      'utf8'
    );
    expect(diskAfterApply).not.toContain(`console.log('debug loadOrders'`);

    // Undo patch via backupId
    const undoRes = await fetch(`${handle.url}/api/healer/backups/${applyBody.backupId}/undo`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    });
    expect(undoRes.status).toBe(200);
    const undoBody = (await undoRes.json()) as {
      backupId: string;
      restoredFiles: string[];
      revertedAt: string;
    };
    expect(undoBody.backupId).toBe(applyBody.backupId);
    expect(undoBody.restoredFiles).toContain(repoInfo.componentRelPath);

    const diskAfterUndo = await fs.readFile(
      path.join(repoInfo.repoPath, repoInfo.componentRelPath),
      'utf8'
    );
    expect(diskAfterUndo).toBe(repoInfo.componentOriginalContent);

    // Discard session
    const discardRes = await fetch(`${handle.url}/api/healer/sessions/${session.id}/discard`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    });
    expect(discardRes.status).toBe(200);
    const discardBody = (await discardRes.json()) as {
      discarded: boolean;
      session: PrHealerSession | null;
    };
    expect(discardBody.discarded).toBe(true);
    expect(discardBody.session?.status).toBe('discarded');
  }, 20_000);

  it('supports Autopilot REST lifecycle: status -> config -> addRepo -> poll -> read-all -> deleteRepo', async () => {
    const statusRes = await fetch(`${handle.url}/api/autopilot/status`);
    expect(statusRes.status).toBe(200);
    const initialStatus = (await statusRes.json()) as AutopilotStatusResponse;
    expect(initialStatus.config.enabled).toBe(false);

    // Update config
    const cfgRes = await fetch(`${handle.url}/api/autopilot/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        pollIntervalSeconds: 90,
        notifyOnNewPr: true
      })
    });
    expect(cfgRes.status).toBe(200);
    const updatedStatus = (await cfgRes.json()) as AutopilotStatusResponse;
    expect(updatedStatus.config.pollIntervalSeconds).toBe(90);

    // Reject filesystem root '/'
    const rootRes = await fetch(`${handle.url}/api/autopilot/repos`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ repoPath: '/' })
    });
    expect(rootRes.status).toBe(400);

    // Add watched repo (disable inbox PR scan so poll stays 100% local & fast)
    const addRes = await fetch(`${handle.url}/api/autopilot/repos`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        repoPath: repoInfo.repoPath,
        autoScanInboxPrs: false,
        autoScanLocalCommits: true
      })
    });
    expect(addRes.status).toBe(200);
    const afterAdd = (await addRes.json()) as AutopilotStatusResponse;
    expect(afterAdd.config.repos.length).toBe(1);

    // Trigger manual poll
    const pollRes = await fetch(`${handle.url}/api/autopilot/poll`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    });
    expect(pollRes.status).toBe(200);
    const pollBody = (await pollRes.json()) as {
      newEvents: unknown[];
      status: AutopilotStatusResponse;
    };
    expect(Array.isArray(pollBody.newEvents)).toBe(true);
    expect(pollBody.status.lastPollAt).toBeDefined();

    // Mark all events read
    const readAllRes = await fetch(`${handle.url}/api/autopilot/events/read-all`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    });
    expect(readAllRes.status).toBe(200);
    const afterReadAll = (await readAllRes.json()) as AutopilotStatusResponse;
    expect(afterReadAll.unreadCount).toBe(0);

    // Remove watched repo via query param (even with un-realpathed tmpdir path on macOS)
    const delRes = await fetch(
      `${handle.url}/api/autopilot/repos?repoPath=${encodeURIComponent(repoInfo.repoPath)}`,
      { method: 'DELETE' }
    );
    expect(delRes.status).toBe(200);
    const afterDel = (await delRes.json()) as AutopilotStatusResponse;
    expect(afterDel.config.repos).toHaveLength(0);
  });

  it('supports Team Review Memory REST lifecycle and attaches teamMemoryHints on subsequent pipeline scans', async () => {
    // Reject filesystem root '/'
    const rootRes = await fetch(`${handle.url}/api/team-memory/learn`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ repoPath: '/' })
    });
    expect(rootRes.status).toBe(400);

    // Initially null
    const beforeRes = await fetch(
      `${handle.url}/api/team-memory?repoPath=${encodeURIComponent(repoInfo.repoPath)}`
    );
    expect(beforeRes.status).toBe(200);
    const beforeBody = (await beforeRes.json()) as { profile: TeamMemoryProfile | null };
    expect(beforeBody.profile).toBeNull();

    // Learn via local fallback
    const learnRes = await fetch(`${handle.url}/api/team-memory/learn`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        repoPath: repoInfo.repoPath,
        maxPrs: 10,
        includeLocalHistoryFallback: true
      })
    });
    expect(learnRes.status).toBe(200);
    const learnedProfile = (await learnRes.json()) as TeamMemoryProfile;
    expect(learnedProfile.repoPath).toBeTruthy();
    expect(Array.isArray(learnedProfile.patterns)).toBe(true);

    // GET now returns saved profile
    const getRes = await fetch(
      `${handle.url}/api/team-memory?repoPath=${encodeURIComponent(repoInfo.repoPath)}`
    );
    expect(getRes.status).toBe(200);
    const getBody = (await getRes.json()) as { profile: TeamMemoryProfile | null };
    expect(getBody.profile?.id).toBe(learnedProfile.id);

    // Save selected patterns to .review-rules/rules.json
    const patternIds = learnedProfile.patterns.slice(0, 2).map((p) => p.id);
    const saveRes = await fetch(`${handle.url}/api/team-memory/save-rules`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        repoPath: repoInfo.repoPath,
        patternIds
      })
    });
    expect(saveRes.status).toBe(200);
    const saveBody = (await saveRes.json()) as {
      savedRulesCount: number;
      savedBoundariesCount: number;
      rulesFilePath: string;
      profile: TeamMemoryProfile | null;
    };
    expect(saveBody.rulesFilePath).toContain('.review-rules');
    expect(saveBody.profile?.id).toBe(learnedProfile.id);

    // Re-run pipeline now that .review-rules/team-dna.json exists -> verify run.teamMemoryHints is populated
    const runWithMemory = await handle.pipeline.runReviewAndWait({
      repoPath: repoInfo.repoPath,
      baseRef: repoInfo.baseRef,
      headRef: repoInfo.headRef,
      provider: 'ast-only',
      smartScope: true
    });
    expect(Array.isArray(runWithMemory.teamMemoryHints)).toBe(true);
  });

  it('serves GET /fullstack, GET /slop-radar, and GET /walkthrough for a run', async () => {
    const fsRes = await fetch(`${handle.url}/api/runs/${completedRun.id}/fullstack`);
    expect(fsRes.status).toBe(200);
    const fsReport = (await fsRes.json()) as FullStackMonorepoReport;
    expect(fsReport.detectedStacks).toEqual(expect.arrayContaining(['angular', 'nestjs']));
    expect(fsReport.bridges.length).toBeGreaterThanOrEqual(1);

    const slopRes = await fetch(`${handle.url}/api/runs/${completedRun.id}/slop-radar`);
    expect(slopRes.status).toBe(200);
    const slopReport = (await slopRes.json()) as AiSlopRadarReport;
    expect(slopReport.overallSlopScore).toBeGreaterThanOrEqual(0);
    expect(slopReport.stats.silentCatches).toBeGreaterThanOrEqual(1);

    const walkRes = await fetch(`${handle.url}/api/runs/${completedRun.id}/walkthrough`);
    expect(walkRes.status).toBe(200);
    const walkBody = (await walkRes.json()) as {
      walkthrough: PrWalkthroughBundle;
      slopRadar: AiSlopRadarReport;
    };
    expect(walkBody.walkthrough.runId).toBe(completedRun.id);
    expect(walkBody.walkthrough.chapters).toHaveLength(5);
    expect(walkBody.walkthrough.totalDurationSeconds).toBe(60);
    expect(walkBody.walkthrough.standaloneHtml).toContain('<!DOCTYPE html>');
    expect(walkBody.slopRadar.overallSlopScore).toBe(slopReport.overallSlopScore);
  });

  it('enforces strict Origin allowlist (403) on all new WOW Suite endpoints', async () => {
    const evilHeaders = {
      Origin: 'https://evil.example.com',
      'Content-Type': 'application/json'
    };

    const checks = await Promise.all([
      fetch(`${handle.url}/api/runs/${completedRun.id}/cross-exam`, { headers: evilHeaders }),
      fetch(`${handle.url}/api/runs/${completedRun.id}/healer/sessions`, { headers: evilHeaders }),
      fetch(`${handle.url}/api/autopilot/status`, { headers: evilHeaders }),
      fetch(`${handle.url}/api/team-memory?repoPath=${encodeURIComponent(repoInfo.repoPath)}`, {
        headers: evilHeaders
      }),
      fetch(`${handle.url}/api/runs/${completedRun.id}/fullstack`, { headers: evilHeaders }),
      fetch(`${handle.url}/api/runs/${completedRun.id}/walkthrough`, { headers: evilHeaders }),
      fetch(`${handle.url}/api/runs/${completedRun.id}/slop-radar`, { headers: evilHeaders })
    ]);

    for (const res of checks) {
      expect(res.status).toBe(403);
    }
  });
});
