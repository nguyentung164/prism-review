import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { InboxResponse, StartReviewRequest } from '@prism/shared';
import {
  AutopilotDaemon,
  MAX_POLL_INTERVAL_SECONDS,
  MIN_POLL_INTERVAL_SECONDS,
  type AutopilotPreScanResult
} from '../autopilot/autopilot-daemon.js';

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('Feature #4 — macOS Menu Bar Autopilot Daemon', () => {
  it('persists config atomically, clamps pollIntervalSeconds, and manages watched repos', async () => {
    const root = createTempDir('prism-autopilot-cfg-');
    const configPath = path.join(root, 'nested', 'autopilot.json');
    const repoA = path.join(root, 'repo-alpha');
    const repoB = path.join(root, 'repo-beta');
    fs.mkdirSync(repoA, { recursive: true });
    fs.mkdirSync(repoB, { recursive: true });

    const daemon = new AutopilotDaemon({
      configPath,
      getHeadSha: async () => '1111111aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      resolveRepoName: async (p) => `acme/${path.basename(p)}`
    });

    try {
      const initial = daemon.getStatus();
      expect(initial.running).toBe(false);
      expect(initial.config.enabled).toBe(false);
      expect(initial.config.pollIntervalSeconds).toBe(180);
      expect(initial.config.preScanAstOnly).toBe(true);
      expect(initial.unreadCount).toBe(0);
      expect(initial.badgeCount).toBe(0);
      expect(initial.traySummary).toBe('PrismReview · Sẵn sàng');

      // Clamp below minimum (10 -> 30)
      const clampedLow = daemon.updateConfig({
        enabled: true,
        pollIntervalSeconds: 10,
        notifyOnLocalCommit: false
      });
      expect(clampedLow.pollIntervalSeconds).toBe(MIN_POLL_INTERVAL_SECONDS);
      expect(clampedLow.enabled).toBe(true);
      expect(clampedLow.notifyOnLocalCommit).toBe(false);
      expect(daemon.getStatus().running).toBe(true);
      expect(daemon.getStatus().nextPollAt).toBeTruthy();

      // Clamp above maximum (99999 -> 3600)
      const clampedHigh = daemon.updateConfig({ pollIntervalSeconds: 99_999 });
      expect(clampedHigh.pollIntervalSeconds).toBe(MAX_POLL_INTERVAL_SECONDS);

      // Add repos & reject missing path
      await daemon.addRepo(repoA);
      await daemon.addRepo(repoB, { autoScanInboxPrs: false });
      await expect(daemon.addRepo(path.join(root, 'does-not-exist'))).rejects.toThrow();

      // Re-adding repoA updates in place without creating duplicates
      const afterDuplicateAdd = await daemon.addRepo(repoA, { autoScanLocalCommits: false });
      expect(afterDuplicateAdd.repos).toHaveLength(2);
      expect(afterDuplicateAdd.repos[0].repoName).toBe('acme/repo-alpha');
      expect(afterDuplicateAdd.repos[0].autoScanLocalCommits).toBe(false);
      expect(afterDuplicateAdd.repos[0].lastHeadSha).toBe('1111111aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');

      // Remove repoB
      const afterRemove = daemon.removeRepo(repoB);
      expect(afterRemove.repos).toHaveLength(1);
      expect(afterRemove.repos[0].repoPath).toBe(path.resolve(repoA));

      // Verify atomic persistence by reloading a fresh AutopilotDaemon instance
      expect(fs.existsSync(configPath)).toBe(true);
      daemon.stop();

      const reloaded = new AutopilotDaemon({
        configPath,
        getHeadSha: async () => undefined
      });
      try {
        const reloadedStatus = reloaded.getStatus();
        expect(reloadedStatus.config.enabled).toBe(true);
        expect(reloadedStatus.running).toBe(true);
        expect(reloadedStatus.config.pollIntervalSeconds).toBe(MAX_POLL_INTERVAL_SECONDS);
        expect(reloadedStatus.config.notifyOnLocalCommit).toBe(false);
        expect(reloadedStatus.config.repos).toHaveLength(1);
        expect(reloadedStatus.config.repos[0].repoPath).toBe(path.resolve(repoA));
      } finally {
        reloaded.stop();
      }
    } finally {
      daemon.stop();
    }
  });

  it('detects a new local commit SHA, runs $0 AST-only pre-scan, and emits broken-build-alert', async () => {
    const root = createTempDir('prism-autopilot-local-');
    const configPath = path.join(root, 'autopilot.json');
    const repoDir = path.join(root, 'checkout-app');
    fs.mkdirSync(repoDir, { recursive: true });

    let currentSha = 'aaaa111111111111111111111111111111111111';
    const scanRequests: StartReviewRequest[] = [];
    const notifications: Array<{ title: string; subtitle: string }> = [];

    const daemon = new AutopilotDaemon({
      configPath,
      getHeadSha: async () => currentSha,
      resolveRepoName: async () => 'acme/checkout-app',
      fetchInbox: async () => ({
        items: [],
        fetchedAt: new Date().toISOString(),
        ghAuthenticated: true
      }),
      enableOsNotifications: true,
      sendNotification: async (title, subtitle) => {
        notifications.push({ title, subtitle });
        return true;
      },
      startPreScan: async (req): Promise<AutopilotPreScanResult> => {
        scanRequests.push(req);
        return {
          runId: 'run-local-broken-1',
          healthScore: 62,
          brokenExternalCallers: 4,
          criticalCount: 2
        };
      }
    });

    try {
      await daemon.addRepo(repoDir, { autoScanInboxPrs: false, autoScanLocalCommits: true });

      // First poll with unchanged baseline SHA should emit 0 events
      const baselineEvents = await daemon.pollNow();
      expect(baselineEvents).toHaveLength(0);
      expect(scanRequests).toHaveLength(0);

      // Simulate a new local commit landing on HEAD
      currentSha = 'bbbb222222222222222222222222222222222222';
      const newEvents = await daemon.pollNow();

      expect(newEvents).toHaveLength(1);
      expect(scanRequests).toHaveLength(1);
      expect(scanRequests[0]).toMatchObject({
        repoPath: path.resolve(repoDir),
        headRef: currentSha,
        provider: 'ast-only',
        smartScope: true
      });

      const alert = newEvents[0];
      expect(alert.kind).toBe('broken-build-alert');
      expect(alert.runId).toBe('run-local-broken-1');
      expect(alert.healthScore).toBe(62);
      expect(alert.brokenExternalCallers).toBe(4);
      expect(alert.criticalCount).toBe(2);
      expect(alert.read).toBe(false);

      // Verify OS notification fired with broken build info
      expect(notifications).toHaveLength(1);
      expect(notifications[0].title).toContain('Vỡ build');

      // Verify status badge & tray summary reflect unread broken build
      const status = daemon.getStatus();
      expect(status.unreadCount).toBe(1);
      expect(status.badgeCount).toBe(1);
      expect(status.traySummary).toBe('PrismReview · 4 vỡ build');

      // Second poll at the same SHA should not re-scan or duplicate events
      const repeatEvents = await daemon.pollNow();
      expect(repeatEvents).toHaveLength(0);
      expect(scanRequests).toHaveLength(1);
    } finally {
      daemon.stop();
    }
  });

  it('deduplicates already-scanned inbox PRs, re-scans on PR update, and clears unread via markAllRead', async () => {
    const root = createTempDir('prism-autopilot-inbox-');
    const configPath = path.join(root, 'autopilot.json');
    const repoDir = path.join(root, 'orders-ui');
    fs.mkdirSync(repoDir, { recursive: true });

    let prUpdatedAt = '2026-12-06T10:00:00.000Z';
    const scannedPrs: number[] = [];

    const fetchInbox = vi.fn(
      async (): Promise<InboxResponse> => ({
        fetchedAt: new Date().toISOString(),
        ghAuthenticated: true,
        items: [
          {
            id: 'acme/orders-ui#412',
            number: 412,
            title: 'feat(orders): add instant checkout retry',
            author: 'minh-dev',
            repoFullName: 'acme/orders-ui',
            localRepoPath: repoDir,
            headRef: 'feat/checkout-retry',
            baseRef: 'main',
            url: 'https://github.com/acme/orders-ui/pull/412',
            updatedAt: prUpdatedAt,
            additions: 140,
            deletions: 25,
            changedFiles: 6,
            isDraft: false,
            ciStatus: 'passing',
            role: 'review-requested'
          },
          {
            id: 'acme/orders-ui#415',
            number: 415,
            title: 'WIP draft PR should be skipped',
            author: 'lan-dev',
            repoFullName: 'acme/orders-ui',
            localRepoPath: repoDir,
            headRef: 'wip/draft',
            baseRef: 'main',
            url: 'https://github.com/acme/orders-ui/pull/415',
            updatedAt: prUpdatedAt,
            additions: 10,
            deletions: 2,
            changedFiles: 1,
            isDraft: true,
            ciStatus: 'unknown',
            role: 'review-requested'
          }
        ]
      })
    );

    const daemon = new AutopilotDaemon({
      configPath,
      getHeadSha: async () => 'cccc333333333333333333333333333333333333',
      resolveRepoName: async () => 'acme/orders-ui',
      fetchInbox,
      startPreScan: async (req): Promise<AutopilotPreScanResult> => {
        if (req.prNumber) scannedPrs.push(req.prNumber);
        return {
          runId: `run-pr-${req.prNumber}-${scannedPrs.length}`,
          healthScore: 84,
          brokenExternalCallers: 2,
          criticalCount: 1,
          prNumber: req.prNumber
        };
      }
    });

    try {
      await daemon.addRepo(repoDir, { autoScanInboxPrs: true, autoScanLocalCommits: false });

      // First poll discovers PR #412 (skips draft #415)
      const firstPoll = await daemon.pollNow();
      expect(firstPoll).toHaveLength(1);
      expect(firstPoll[0].kind).toBe('new-pr-prescanned');
      expect(firstPoll[0].prNumber).toBe(412);
      expect(firstPoll[0].healthScore).toBe(84);
      expect(firstPoll[0].brokenExternalCallers).toBe(2);
      expect(firstPoll[0].criticalCount).toBe(1);
      expect(firstPoll[0].runId).toBe('run-pr-412-1');

      const afterFirst = daemon.getStatus();
      expect(afterFirst.unreadCount).toBe(1);
      expect(afterFirst.badgeCount).toBe(1);
      expect(afterFirst.traySummary).toBe('PrismReview · 1 PR chờ · 2 vỡ build');

      // Second poll with identical updatedAt must emit 0 duplicate events
      const secondPoll = await daemon.pollNow();
      expect(secondPoll).toHaveLength(0);
      expect(scannedPrs).toEqual([412]);

      // Updating PR updatedAt triggers a fresh pre-scan for the new revision
      prUpdatedAt = '2026-12-06T10:30:00.000Z';
      const thirdPoll = await daemon.pollNow();
      expect(thirdPoll).toHaveLength(1);
      expect(thirdPoll[0].runId).toBe('run-pr-412-2');
      expect(daemon.getStatus().unreadCount).toBe(2);

      // Mark one event read, then markAllRead()
      expect(daemon.markEventRead(thirdPoll[0].id)).toBe(true);
      expect(daemon.getStatus().unreadCount).toBe(1);

      const markedRemaining = daemon.markAllRead();
      expect(markedRemaining).toBe(1);

      const clearedStatus = daemon.getStatus();
      expect(clearedStatus.unreadCount).toBe(0);
      expect(clearedStatus.badgeCount).toBe(0);
      expect(clearedStatus.traySummary).toBe('PrismReview · Sẵn sàng');
    } finally {
      daemon.stop();
    }
  });

  it('prevents overlapping concurrent polls via single-flight guard', async () => {
    const root = createTempDir('prism-autopilot-race-');
    const configPath = path.join(root, 'autopilot.json');
    const repoDir = path.join(root, 'monorepo');
    fs.mkdirSync(repoDir, { recursive: true });

    let scanCalls = 0;
    const daemon = new AutopilotDaemon({
      configPath,
      getHeadSha: async () => 'dddd444444444444444444444444444444444444',
      resolveRepoName: async () => 'acme/monorepo',
      fetchInbox: async () => ({
        items: [],
        fetchedAt: new Date().toISOString(),
        ghAuthenticated: true
      }),
      startPreScan: async () => {
        scanCalls++;
        await new Promise((r) => setTimeout(r, 40));
        return {
          runId: `run-single-flight-${scanCalls}`,
          healthScore: 95,
          brokenExternalCallers: 0,
          criticalCount: 0
        };
      }
    });

    try {
      await daemon.addRepo(repoDir, {
        autoScanInboxPrs: false,
        autoScanLocalCommits: true,
        lastHeadSha: '0000000000000000000000000000000000000000'
      });

      const [resA, resB] = await Promise.all([daemon.pollNow(), daemon.pollNow()]);
      expect(scanCalls).toBe(1);
      expect(resA).toHaveLength(1);
      expect(resB).toHaveLength(1);
      expect(resA[0].id).toBe(resB[0].id);
      expect(daemon.getStatus().events).toHaveLength(1);
    } finally {
      daemon.stop();
    }
  });
});
