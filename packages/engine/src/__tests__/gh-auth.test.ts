import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'vitest';
import {
  buildGhAuthEnv,
  clearGhAuthCaches,
  getCachedGhAccountForRepo,
  isGhAuthOrNotFoundError,
  normalizeGhHost,
  parseGhAuthStatusJson,
  parseGhAuthStatusText,
  rememberGhAccountForRepo,
  runWithGhRepoAuth,
} from '../git/gh-auth.js';

describe('Multi-Account GitHub Auth Resolver (gh-auth)', () => {
  beforeEach(() => {
    clearGhAuthCaches();
  });

  it('normalizes GitHub hostnames cleanly', () => {
    assert.equal(normalizeGhHost(), 'github.com');
    assert.equal(normalizeGhHost(''), 'github.com');
    assert.equal(normalizeGhHost('WWW.GITHUB.COM'), 'github.com');
    assert.equal(normalizeGhHost('company.ghe.com'), 'company.ghe.com');
  });

  it('parses `gh auth status --json hosts` with multiple accounts and sorts active first', () => {
    const sample = JSON.stringify({
      hosts: {
        'github.com': [
          { state: 'success', active: false, host: 'github.com', login: 'work-account' },
          { state: 'error', active: false, host: 'github.com', login: 'expired-account' },
          { state: 'success', active: true, host: 'github.com', login: 'personal-account' },
        ],
      },
    });
    const accounts = parseGhAuthStatusJson(sample, 'github.com');
    assert.deepEqual(accounts, [
      { host: 'github.com', login: 'personal-account', active: true },
      { host: 'github.com', login: 'work-account', active: false },
    ]);
  });

  it('parses legacy text `gh auth status` output with multi-account blocks', () => {
    const sample = [
      'github.com',
      '  ✓ Logged in to github.com account work-user (keyring)',
      '  - Active account: false',
      '  - Git operations protocol: https',
      '',
      '  ✓ Logged in to github.com account personal-user (keyring)',
      '  - Active account: true',
      '  - Git operations protocol: https',
    ].join('\n');

    const accounts = parseGhAuthStatusText(sample, 'github.com');
    assert.deepEqual(accounts, [
      { host: 'github.com', login: 'personal-user', active: true },
      { host: 'github.com', login: 'work-user', active: false },
    ]);
  });

  it('distinguishes repo auth/not-found errors from missing PR errors', () => {
    assert.equal(
      isGhAuthOrNotFoundError(
        "GraphQL: Could not resolve to a Repository with the name 'org/private-repo'. (repository)",
      ),
      true,
    );
    assert.equal(
      isGhAuthOrNotFoundError(
        "remote: Repository not found.\nfatal: repository 'https://github.com/org/private-repo.git/' not found",
      ),
      true,
    );
    assert.equal(
      isGhAuthOrNotFoundError(
        'GraphQL: Could not resolve to a PullRequest with the number of 99999.',
      ),
      false,
    );
    assert.equal(isGhAuthOrNotFoundError('Command timed out after 15s'), false);
  });

  it('builds GH_TOKEN for github.com and GH_ENTERPRISE_TOKEN for GHE hosts', () => {
    assert.deepEqual(buildGhAuthEnv('github.com', 'gho_test_123'), { GH_TOKEN: 'gho_test_123' });
    assert.deepEqual(buildGhAuthEnv('acme.ghe.com', 'gho_ent_456'), {
      GH_HOST: 'acme.ghe.com',
      GH_ENTERPRISE_TOKEN: 'gho_ent_456',
    });
    assert.equal(buildGhAuthEnv('github.com', ''), undefined);
  });

  it('returns immediately on happy path without extra retries', async () => {
    let calls = 0;
    const { result } = await runWithGhRepoAuth({
      githubSlug: 'owner/public-repo',
      runner: async (env) => {
        calls += 1;
        assert.equal(env, undefined);
        return { ok: true, stdout: '[]', stderr: '' };
      },
    });
    assert.equal(calls, 1);
    assert.equal(result.ok, true);
  });

  it('caches and retrieves resolved repo accounts case-insensitively', () => {
    rememberGhAccountForRepo('OrgName/Private-Repo', 'WWW.GITHUB.COM', 'work-user');
    assert.equal(getCachedGhAccountForRepo('orgname/private-repo', 'github.com'), 'work-user');
  });
});
