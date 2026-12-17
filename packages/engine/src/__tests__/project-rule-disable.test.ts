import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  canDisableRuleForProject,
  disableRuleForProjectInRepo,
  type Finding,
  type ProjectRuleDisableApi
} from '@prism/shared';
import {
  applySuppressions,
  deleteSuppression,
  loadEffectiveRules,
  loadSuppressions,
  saveRule,
  saveSuppression
} from '../rules/loader.js';

const tempDirs: string[] = [];

async function makeTempRepo(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'prism-project-rule-disable-'));
  tempDirs.push(dir);
  return dir;
}

function createLocalRuleApi(): ProjectRuleDisableApi {
  return {
    async listRules(repoPath) {
      return {
        rules: loadEffectiveRules(repoPath),
        suppressions: loadSuppressions(repoPath)
      };
    },
    async saveRule(repoPath, rule) {
      return { rules: saveRule(repoPath, rule) };
    },
    async addSuppression(repoPath, suppression) {
      return { suppressions: saveSuppression(repoPath, suppression) };
    },
    async deleteSuppression(repoPath, id) {
      return { suppressions: deleteSuppression(repoPath, id) };
    }
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('project rule disable actions (.review-rules)', () => {
  it('allows specific rules and blocks human, wildcard, and broad AI rules', () => {
    expect(canDisableRuleForProject({ source: 'ast-100', ruleId: 'drift-change-detection' })).toBe(
      true
    );
    expect(canDisableRuleForProject({ source: 'ast-100', ruleId: 'ng-missing-onpush' })).toBe(true);
    expect(canDisableRuleForProject({ source: 'claude-cli', ruleId: 'custom-team-rule' })).toBe(
      true
    );

    expect(canDisableRuleForProject({ source: 'human', ruleId: 'manual-comment' })).toBe(false);
    expect(canDisableRuleForProject({ source: 'claude-cli', ruleId: 'ai-logic' })).toBe(false);
    expect(canDisableRuleForProject({ source: 'codex-cli', ruleId: 'security' })).toBe(false);
    expect(canDisableRuleForProject({ source: 'claude-cli', ruleId: '*' })).toBe(false);
    expect(canDisableRuleForProject({ source: 'ast-100', ruleId: '   ' })).toBe(false);
  });

  it('disables a built-in rule in .review-rules/rules.json and cleanly restores it on undo', async () => {
    const repoPath = await makeTempRepo();
    const api = createLocalRuleApi();

    const before = loadEffectiveRules(repoPath).find((r) => r.id === 'drift-change-detection');
    expect(before?.enabled).toBe(true);

    const res = await disableRuleForProjectInRepo(repoPath, 'drift-change-detection', api);
    expect(res.mode).toBe('rule');
    expect(res.changed).toBe(true);

    const afterDisable = loadEffectiveRules(repoPath).find(
      (r) => r.id === 'drift-change-detection'
    );
    expect(afterDisable?.enabled).toBe(false);

    // Persisted in shared <repo>/.review-rules/rules.json
    const rulesFile = path.join(repoPath, '.review-rules', 'rules.json');
    const raw = JSON.parse(await fs.readFile(rulesFile, 'utf8'));
    expect(raw.some((r: { id: string; enabled: boolean }) => r.id === 'drift-change-detection' && r.enabled === false)).toBe(true);

    // Second disable is idempotent and does not re-enable on undo
    const second = await disableRuleForProjectInRepo(repoPath, 'drift-change-detection', api);
    expect(second.changed).toBe(false);
    await second.undo();
    expect(
      loadEffectiveRules(repoPath).find((r) => r.id === 'drift-change-detection')?.enabled
    ).toBe(false);

    // First undo re-enables the rule
    await res.undo();
    expect(
      loadEffectiveRules(repoPath).find((r) => r.id === 'drift-change-detection')?.enabled
    ).toBe(true);
  });

  it('falls back to repo-scoped suppression for dynamic ruleIds and removes it on undo', async () => {
    const repoPath = await makeTempRepo();
    const api = createLocalRuleApi();

    const res = await disableRuleForProjectInRepo(repoPath, 'dynamic-custom-check', api);
    expect(res.mode).toBe('suppression');
    expect(res.changed).toBe(true);
    expect(res.suppressionId).toBeTruthy();

    const suppressions = loadSuppressions(repoPath);
    expect(suppressions).toHaveLength(1);
    expect(suppressions[0]?.scope).toBe('repo');
    expect(suppressions[0]?.filePattern).toBe('*');

    const sampleFinding: Finding = {
      id: 'f-1',
      runId: 'run-1',
      unitId: 'u-1',
      ruleId: 'dynamic-custom-check',
      ruleName: 'Dynamic custom check',
      source: 'claude-cli',
      side: 'RIGHT',
      category: 'ai-logic',
      severity: 'medium',
      verified: true,
      confidence: 0.8,
      filePath: 'src/app/orders/order.component.ts',
      line: 42,
      title: 'Dynamic check',
      message: 'Should be suppressed in future scans',
      decision: 'pending'
    };

    expect(applySuppressions([sampleFinding], suppressions)).toHaveLength(0);

    await res.undo();
    const afterUndo = loadSuppressions(repoPath);
    expect(afterUndo).toHaveLength(0);
    expect(applySuppressions([sampleFinding], afterUndo)).toHaveLength(1);
  });
});
