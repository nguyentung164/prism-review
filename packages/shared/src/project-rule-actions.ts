import type { FalsePositiveSuppression, Finding, ReviewRule } from './types.js';

const BROAD_UNBLOCKABLE_RULE_IDS = new Set(['ai-logic', 'security']);
const WILDCARD_RULE_RE = /[*?[\]{}]/;

export function canDisableRuleForProject(
  finding: Pick<Finding, 'source' | 'ruleId'>
): boolean {
  if (finding.source === 'human') return false;
  const ruleId = finding.ruleId?.trim() ?? '';
  if (!ruleId) return false;
  if (BROAD_UNBLOCKABLE_RULE_IDS.has(ruleId)) return false;
  if (WILDCARD_RULE_RE.test(ruleId)) return false;
  return true;
}

export interface ProjectRuleDisableApi {
  listRules(repoPath: string): Promise<{
    rules: ReviewRule[];
    suppressions?: FalsePositiveSuppression[];
  }>;
  saveRule(repoPath: string, rule: ReviewRule): Promise<{ rules: ReviewRule[] }>;
  addSuppression(
    repoPath: string,
    suppression: Omit<FalsePositiveSuppression, 'id' | 'createdAt'> & {
      id?: string;
      createdAt?: string;
    }
  ): Promise<{ suppressions: FalsePositiveSuppression[] }>;
  deleteSuppression(
    repoPath: string,
    id: string
  ): Promise<{ suppressions: FalsePositiveSuppression[] }>;
}

export interface DisableRuleForProjectResult {
  mode: 'rule' | 'suppression';
  ruleId: string;
  ruleName?: string;
  changed: boolean;
  suppressionId?: string;
  undo: () => Promise<void>;
}

function normalizeRuleGlobs(globs?: string[]): string[] {
  return Array.isArray(globs) && globs.length > 0 ? globs : ['**/*'];
}

export async function disableRuleForProjectInRepo(
  repoPath: string,
  rawRuleId: string,
  api: ProjectRuleDisableApi
): Promise<DisableRuleForProjectResult> {
  const ruleId = rawRuleId.trim();
  if (!ruleId || BROAD_UNBLOCKABLE_RULE_IDS.has(ruleId) || WILDCARD_RULE_RE.test(ruleId)) {
    throw new Error(`Rule "${rawRuleId}" không hỗ trợ tắt ở phạm vi toàn dự án.`);
  }

  const listRes = await api.listRules(repoPath);
  const existingRule = (listRes.rules ?? []).find((r) => r.id === ruleId);

  if (existingRule) {
    if (!existingRule.enabled) {
      return {
        mode: 'rule',
        ruleId,
        ruleName: existingRule.name,
        changed: false,
        undo: async () => {}
      };
    }

    const disabledRule: ReviewRule = {
      ...existingRule,
      enabled: false,
      globs: normalizeRuleGlobs(existingRule.globs)
    };
    await api.saveRule(repoPath, disabledRule);

    return {
      mode: 'rule',
      ruleId,
      ruleName: existingRule.name,
      changed: true,
      undo: async () => {
        const latest = await api.listRules(repoPath).catch(() => null);
        const currentRule = latest?.rules?.find((r) => r.id === ruleId) ?? existingRule;
        await api.saveRule(repoPath, {
          ...currentRule,
          enabled: true,
          globs: normalizeRuleGlobs(currentRule.globs)
        });
      }
    };
  }

  // Fallback for dynamic / unregistered ruleIds: persist a repo-scoped suppression in .review-rules/suppressions.json
  const alreadySuppressed = (listRes.suppressions ?? []).some(
    (s) => s.ruleId === ruleId && s.scope === 'repo'
  );
  if (alreadySuppressed) {
    return {
      mode: 'suppression',
      ruleId,
      changed: false,
      undo: async () => {}
    };
  }

  const suppressionId = `sup-rule-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  await api.addSuppression(repoPath, {
    id: suppressionId,
    ruleId,
    filePattern: '*',
    scope: 'repo',
    reason: `Tắt rule ${ruleId} cho dự án từ các lần quét sau`
  });

  return {
    mode: 'suppression',
    ruleId,
    changed: true,
    suppressionId,
    undo: async () => {
      await api.deleteSuppression(repoPath, suppressionId);
    }
  };
}
