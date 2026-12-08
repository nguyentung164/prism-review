import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { McpClientId } from '@prism/shared';
import { afterEach, describe, expect, it } from 'vitest';
import {
  detectMcpClientStatuses,
  installMcpForClient,
} from '../mcp/mcp-installer.js';
import { runLocalVerificationBenchmark } from '../testing/benchmark-runner.js';

const createdTempDirs: string[] = [];

function makeTempHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prism-mcp-installer-test-'));
  createdTempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (createdTempDirs.length > 0) {
    const dir = createdTempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('1-Click MCP IDE Installer', () => {
  const allClients: McpClientId[] = [
    'cursor',
    'claude-code',
    'codex',
    'windsurf',
    'vscode',
  ];

  it('detects and installs cleanly across all 5 IDE/agent clients in an isolated homeDir', () => {
    const homeDir = makeTempHome();
    const fakeCliPath = path.join(homeDir, 'prism-engine', 'dist', 'cli.js');

    // Before installing anything: all 5 targets exist in status list, none detected or installed
    const beforeStatuses = detectMcpClientStatuses({
      homeDir,
      platform: 'darwin',
      cliScriptPath: fakeCliPath,
    });
    expect(beforeStatuses).toHaveLength(5);
    expect(beforeStatuses.map((s) => s.client)).toEqual(allClients);
    for (const status of beforeStatuses) {
      expect(status.detected).toBe(false);
      expect(status.installed).toBe(false);
      expect(status.configPath.startsWith(homeDir)).toBe(true);
    }

    // Install every client one by one
    for (const client of allClients) {
      const res = installMcpForClient(client, {
        homeDir,
        platform: 'darwin',
        cliScriptPath: fakeCliPath,
      });
      expect(res.ok).toBe(true);
      expect(res.client).toBe(client);
      expect(res.action).toBe('installed');
      expect(res.backupPath).toBeUndefined();
      expect(fs.existsSync(res.configPath)).toBe(true);

      // Second identical call must be idempotent
      const second = installMcpForClient(client, {
        homeDir,
        platform: 'darwin',
        cliScriptPath: fakeCliPath,
      });
      expect(second.ok).toBe(true);
      expect(second.action).toBe('already-configured');
      expect(second.backupPath).toBeUndefined();
    }

    // After installing: all 5 clients report detected=true and installed=true
    const afterStatuses = detectMcpClientStatuses({
      homeDir,
      platform: 'darwin',
      cliScriptPath: fakeCliPath,
    });
    for (const status of afterStatuses) {
      expect(status.detected).toBe(true);
      expect(status.installed).toBe(true);
      expect(status.error).toBeUndefined();
    }

    // Verify exact file formats for each client (uses absolute Node binary path on host platform so GUI IDEs don't fail on stripped PATH)
    const expectedNodeCmd = process.platform === 'darwin' ? process.execPath : 'node';
    const cursorCfg = JSON.parse(
      fs.readFileSync(path.join(homeDir, '.cursor', 'mcp.json'), 'utf8'),
    );
    expect(cursorCfg.mcpServers['prism-review']).toEqual({
      command: expectedNodeCmd,
      args: [fakeCliPath, 'mcp'],
    });

    const claudeCfg = JSON.parse(
      fs.readFileSync(path.join(homeDir, '.claude.json'), 'utf8'),
    );
    expect(claudeCfg.mcpServers['prism-review']).toEqual({
      command: expectedNodeCmd,
      args: [fakeCliPath, 'mcp'],
    });

    const windsurfCfg = JSON.parse(
      fs.readFileSync(path.join(homeDir, '.codeium', 'windsurf', 'mcp_config.json'), 'utf8'),
    );
    expect(windsurfCfg.mcpServers['prism-review']).toEqual({
      command: expectedNodeCmd,
      args: [fakeCliPath, 'mcp'],
    });

    const vscodeCfg = JSON.parse(
      fs.readFileSync(
        path.join(homeDir, 'Library', 'Application Support', 'Code', 'User', 'mcp.json'),
        'utf8',
      ),
    );
    expect(vscodeCfg.servers['prism-review']).toEqual({
      type: 'stdio',
      command: expectedNodeCmd,
      args: [fakeCliPath, 'mcp'],
    });

    const codexToml = fs.readFileSync(path.join(homeDir, '.codex', 'config.toml'), 'utf8');
    expect(codexToml).toContain('[mcp_servers.prism-review]');
    expect(codexToml).toContain(`command = ${JSON.stringify(expectedNodeCmd)}`);
    expect(codexToml).toContain(`args = [${JSON.stringify(fakeCliPath)}, "mcp"]`);
  });

  it('resolves VS Code config paths accurately across darwin, linux, and win32', () => {
    const homeDir = makeTempHome();

    const macStatus = detectMcpClientStatuses({ homeDir, platform: 'darwin' }).find(
      (s) => s.client === 'vscode',
    );
    expect(macStatus?.configPath).toBe(
      path.join(homeDir, 'Library', 'Application Support', 'Code', 'User', 'mcp.json'),
    );

    const linuxStatus = detectMcpClientStatuses({ homeDir, platform: 'linux' }).find(
      (s) => s.client === 'vscode',
    );
    expect(linuxStatus?.configPath).toBe(
      path.join(homeDir, '.config', 'Code', 'User', 'mcp.json'),
    );

    const winStatus = detectMcpClientStatuses({ homeDir, platform: 'win32' }).find(
      (s) => s.client === 'vscode',
    );
    expect(winStatus?.configPath).toBe(
      path.join(homeDir, 'AppData', 'Roaming', 'Code', 'User', 'mcp.json'),
    );
  });

  it('preserves existing JSON servers and top-level settings, creates backup, and handles updates idempotently', () => {
    const homeDir = makeTempHome();
    const cursorConfigPath = path.join(homeDir, '.cursor', 'mcp.json');
    fs.mkdirSync(path.dirname(cursorConfigPath), { recursive: true });

    const originalObj = {
      theme: 'dark-prism',
      customFlag: true,
      mcpServers: {
        'other-server': {
          command: 'npx',
          args: ['-y', '@example/other-mcp'],
          env: { API_TOKEN: 'keep-me' },
        },
      },
    };
    const originalRaw = `${JSON.stringify(originalObj, null, 2)}\n`;
    fs.writeFileSync(cursorConfigPath, originalRaw, 'utf8');

    // Detected before install, but not yet installed
    const preStatus = detectMcpClientStatuses({ homeDir }).find((s) => s.client === 'cursor');
    expect(preStatus?.detected).toBe(true);
    expect(preStatus?.installed).toBe(false);

    // Install prism-review into existing Cursor config
    const cliV1 = path.join(homeDir, 'v1', 'cli.js');
    const firstRes = installMcpForClient('cursor', { homeDir, cliScriptPath: cliV1 });
    expect(firstRes.ok).toBe(true);
    expect(firstRes.action).toBe('installed');
    expect(firstRes.backupPath).toBeDefined();
    expect(firstRes.backupPath?.startsWith(`${cursorConfigPath}.prism-backup`)).toBe(true);
    expect(fs.existsSync(firstRes.backupPath!)).toBe(true);
    expect(fs.readFileSync(firstRes.backupPath!, 'utf8')).toBe(originalRaw);

    // Verify all existing keys & other-server are 100% preserved
    const afterInstall = JSON.parse(fs.readFileSync(cursorConfigPath, 'utf8'));
    expect(afterInstall.theme).toBe('dark-prism');
    expect(afterInstall.customFlag).toBe(true);
    expect(afterInstall.mcpServers['other-server']).toEqual(originalObj.mcpServers['other-server']);
    expect(afterInstall.mcpServers['prism-review']).toEqual({
      command: process.execPath,
      args: [cliV1, 'mcp'],
    });

    // Idempotent second call returns already-configured and creates no extra backup
    const secondRes = installMcpForClient('cursor', { homeDir, cliScriptPath: cliV1 });
    expect(secondRes.ok).toBe(true);
    expect(secondRes.action).toBe('already-configured');
    expect(secondRes.backupPath).toBeUndefined();

    // Changing cliScriptPath updates only prism-review and creates a new backup
    const cliV2 = path.join(homeDir, 'v2', 'cli.js');
    const updateRes = installMcpForClient('cursor', { homeDir, cliScriptPath: cliV2 });
    expect(updateRes.ok).toBe(true);
    expect(updateRes.action).toBe('updated');
    expect(updateRes.backupPath).toBeDefined();
    expect(fs.existsSync(updateRes.backupPath!)).toBe(true);

    const afterUpdate = JSON.parse(fs.readFileSync(cursorConfigPath, 'utf8'));
    expect(afterUpdate.mcpServers['other-server']).toEqual(originalObj.mcpServers['other-server']);
    expect(afterUpdate.mcpServers['prism-review']).toEqual({
      command: process.execPath,
      args: [cliV2, 'mcp'],
    });
  });

  it('preserves Codex TOML [model] and other sections verbatim, creates backup, and updates in-place', () => {
    const homeDir = makeTempHome();
    const codexPath = path.join(homeDir, '.codex', 'config.toml');
    fs.mkdirSync(path.dirname(codexPath), { recursive: true });

    const originalToml = [
      '# User Codex configuration',
      'approval_policy = "on-request"',
      '',
      '[model]',
      'provider = "openai"',
      'name = "gpt-5-codex"',
      'reasoning_effort = "high"',
      '',
      '[mcp_servers.other-server]',
      'command = "npx"',
      'args = ["-y", "other-mcp-server"]',
      '',
    ].join('\n');
    fs.writeFileSync(codexPath, originalToml, 'utf8');

    // Detected before install, not installed yet
    const preStatus = detectMcpClientStatuses({ homeDir }).find((s) => s.client === 'codex');
    expect(preStatus?.detected).toBe(true);
    expect(preStatus?.installed).toBe(false);

    // 1. Install into existing config.toml
    const cliV1 = path.join(homeDir, 'bin', 'prism');
    const installRes = installMcpForClient('codex', { homeDir, cliScriptPath: cliV1 });
    expect(installRes.ok).toBe(true);
    expect(installRes.action).toBe('installed');
    expect(installRes.backupPath).toBeDefined();
    expect(installRes.backupPath?.startsWith(`${codexPath}.prism-backup`)).toBe(true);
    expect(fs.readFileSync(installRes.backupPath!, 'utf8')).toBe(originalToml);

    const afterInstallToml = fs.readFileSync(codexPath, 'utf8');
    // Original content preserved verbatim
    expect(afterInstallToml.startsWith(originalToml)).toBe(true);
    expect(afterInstallToml).toContain('[model]\nprovider = "openai"\nname = "gpt-5-codex"');
    expect(afterInstallToml).toContain('[mcp_servers.other-server]\ncommand = "npx"');
    expect(afterInstallToml).toContain(
      `[mcp_servers.prism-review]\ncommand = ${JSON.stringify(cliV1)}\nargs = ["mcp"]`,
    );

    // 2. Second identical call is idempotent
    const idemRes = installMcpForClient('codex', { homeDir, cliScriptPath: cliV1 });
    expect(idemRes.ok).toBe(true);
    expect(idemRes.action).toBe('already-configured');
    expect(idemRes.backupPath).toBeUndefined();

    // 3. Test in-place update when [mcp_servers.prism-review] is in the middle with multiline args
    const middleToml = [
      '[model]',
      'provider = "openai"',
      '',
      '[mcp_servers.prism-review]',
      'command = "old-node"',
      'args = [',
      '  "/old/cli.js",',
      '  "mcp",',
      ']',
      'startup_timeout_sec = 30',
      '',
      '[mcp_servers.other-server]',
      'command = "npx"',
      'args = ["-y", "other"]',
      '',
    ].join('\n');
    fs.writeFileSync(codexPath, middleToml, 'utf8');

    const cliV2 = path.join(homeDir, 'dist', 'cli.js');
    const updateRes = installMcpForClient('codex', { homeDir, cliScriptPath: cliV2 });
    expect(updateRes.ok).toBe(true);
    expect(updateRes.action).toBe('updated');
    expect(updateRes.backupPath).toBeDefined();

    const afterMiddleUpdate = fs.readFileSync(codexPath, 'utf8');
    expect(afterMiddleUpdate).toContain('[model]\nprovider = "openai"');
    expect(afterMiddleUpdate).toContain('startup_timeout_sec = 30');
    expect(afterMiddleUpdate).toContain(
      '[mcp_servers.other-server]\ncommand = "npx"\nargs = ["-y", "other"]',
    );
    expect(afterMiddleUpdate).toContain(
      `[mcp_servers.prism-review]\ncommand = ${JSON.stringify(process.execPath)}\nargs = [${JSON.stringify(cliV2)}, "mcp"]`,
    );

    // Idempotent again after update
    const afterUpdateIdem = installMcpForClient('codex', { homeDir, cliScriptPath: cliV2 });
    expect(afterUpdateIdem.action).toBe('already-configured');
  });

  it('refuses to corrupt malformed JSON config files and reports error on detection', () => {
    const homeDir = makeTempHome();
    const claudePath = path.join(homeDir, '.claude.json');
    const brokenJson = '{ "mcpServers": { "other": broken }';
    fs.writeFileSync(claudePath, brokenJson, 'utf8');

    const status = detectMcpClientStatuses({ homeDir }).find((s) => s.client === 'claude-code');
    expect(status?.detected).toBe(true);
    expect(status?.installed).toBe(false);
    expect(status?.error).toBeDefined();

    const res = installMcpForClient('claude-code', { homeDir });
    expect(res.ok).toBe(false);
    // Original file must remain 100% untouched
    expect(fs.readFileSync(claudePath, 'utf8')).toBe(brokenJson);
  });

  it('preserves VS Code existing servers & uses local prism wrapper when present', () => {
    const homeDir = makeTempHome();
    const wrapperPath = path.join(homeDir, '.local', 'bin', 'prism');
    fs.mkdirSync(path.dirname(wrapperPath), { recursive: true });
    fs.writeFileSync(wrapperPath, '#!/bin/sh\nexit 0\n', 'utf8');

    const vscodePath = path.join(homeDir, '.config', 'Code', 'User', 'mcp.json');
    fs.mkdirSync(path.dirname(vscodePath), { recursive: true });
    const original = {
      inputs: [{ id: 'token', type: 'promptString' }],
      servers: {
        'other-server': {
          type: 'stdio',
          command: 'uvx',
          args: ['mcp-server-git'],
        },
      },
    };
    fs.writeFileSync(vscodePath, `${JSON.stringify(original, null, 2)}\n`, 'utf8');

    const res = installMcpForClient('vscode', { homeDir, platform: 'linux' });
    expect(res.ok).toBe(true);
    expect(res.action).toBe('installed');
    expect(res.backupPath).toBeDefined();
    expect(fs.existsSync(res.backupPath!)).toBe(true);

    const updated = JSON.parse(fs.readFileSync(vscodePath, 'utf8'));
    expect(updated.inputs).toEqual(original.inputs);
    expect(updated.servers['other-server']).toEqual(original.servers['other-server']);
    expect(updated.servers['prism-review']).toEqual({
      type: 'stdio',
      command: wrapperPath,
      args: ['mcp'],
    });

    const second = installMcpForClient('vscode', { homeDir, platform: 'linux' });
    expect(second.action).toBe('already-configured');
  });
});

describe('Local Verification Benchmark Runner', () => {
  it('runs all 4 deterministic synthetic PR verification scenarios quickly with positive improvement delta', async () => {
    const fakeRepoPath = fs.mkdtempSync(path.join(os.tmpdir(), 'prism-benchmark-virtual-repo-'));
    try {
      const startMs = Date.now();
      const report = await runLocalVerificationBenchmark(fakeRepoPath);
      const elapsedMs = Date.now() - startMs;

      expect(report.repoPath).toBe(fakeRepoPath);
      expect(typeof report.generatedAt).toBe('string');
      expect(elapsedMs).toBeLessThan(2000);

      // Must execute all 4 representative PR scenarios
      expect(report.cases).toHaveLength(4);
      expect(report.cases.map((c) => c.id)).toEqual([
        'selector-self-healing',
        'angular-onpush-hygiene-smoke',
        'rbac-auth-guard-coverage',
        'fullstack-contract-drift',
      ]);

      for (const benchCase of report.cases) {
        expect(benchCase.passed).toBe(true);
        expect(benchCase.baselinePassRate).toBeGreaterThanOrEqual(0);
        expect(benchCase.baselinePassRate).toBeLessThan(100);
        expect(benchCase.finalPassRate).toBe(100);
        expect(benchCase.finalPassRate).toBeGreaterThan(benchCase.baselinePassRate);
        expect(benchCase.healedCount).toBeGreaterThan(0);
        expect(benchCase.durationMs).toBeGreaterThan(0);
      }

      expect(report.avgFinalPassRate).toBeGreaterThanOrEqual(report.avgBaselinePassRate);
      expect(report.avgFinalPassRate).toBe(100);
      expect(report.deltaPct).toBeGreaterThan(0);
      expect(report.deltaPct).toBe(
        Number((report.avgFinalPassRate - report.avgBaselinePassRate).toFixed(1)),
      );
      expect(report.avgDurationMs).toBeGreaterThan(0);

      // Verify 100% determinism across runs (rates, healed counts, and deltaPct stay identical)
      const secondReport = await runLocalVerificationBenchmark(fakeRepoPath);
      expect(secondReport.avgBaselinePassRate).toBe(report.avgBaselinePassRate);
      expect(secondReport.avgFinalPassRate).toBe(report.avgFinalPassRate);
      expect(secondReport.deltaPct).toBe(report.deltaPct);
      expect(secondReport.cases.map((c) => c.healedCount)).toEqual(
        report.cases.map((c) => c.healedCount),
      );
    } finally {
      fs.rmSync(fakeRepoPath, { recursive: true, force: true });
    }
  });
});
