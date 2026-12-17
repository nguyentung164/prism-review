import {
  isValidAiModelId,
  type AiAccountQuotaConfig,
  type AiBudgetAlert,
  type AiBudgetSettings,
  type AiBudgetStatusResponse,
  type AiEstimateRequest,
  type AiEstimateResponse,
  type AiProviderUsageBreakdown,
  type AiTokenUsage,
  type ReviewProvider
} from '@prism/shared';
import type { AiCliProvider } from './provider.js';

export const DEFAULT_USD_TO_VND_RATE = 25_500;

/** Estimated hidden CLI overhead tokens saved per batch when lean CLI flags disable default tools/MCP/skills */
export const LEAN_CLI_OVERHEAD_SAVED_TOKENS_CLAUDE = 14_000;
export const LEAN_CLI_OVERHEAD_SAVED_TOKENS_CODEX = 4_500;

/** Measured base CLI harness overhead tokens that remain even with lean flags (system prompt + structured output harness) */
export const BASE_CLI_HARNESS_TOKENS_CLAUDE = 1_100;
export const BASE_CLI_HARNESS_TOKENS_CODEX = 18_500;

export function createDefaultAiBudgetSettings(): AiBudgetSettings {
  return {
    monthlyLimitUsd: 25,
    dailyTokenLimit: 300_000,
    maxPerRunUsd: 1.0,
    usdToVndRate: DEFAULT_USD_TO_VND_RATE,
    onLimitAction: 'fallback-ast',
    optimizations: {
      leanCliFlags: true,
      unitDiffCache: true,
      stripSemanticNoise: true,
      tieredEffort: true
    },
    accounts: {
      claude: {
        billingMode: 'subscription',
        planLabel: 'Claude Pro / Max Sub',
        inputPricePer1M: 3.0,
        outputPricePer1M: 15.0,
        monthlyLimitUsd: 20,
        dailyTokenLimit: 250_000
      },
      codex: {
        billingMode: 'subscription',
        planLabel: 'ChatGPT Plus / Codex Sub',
        inputPricePer1M: 2.5,
        outputPricePer1M: 10.0,
        monthlyLimitUsd: 20,
        dailyTokenLimit: 250_000
      }
    },
    updatedAt: new Date().toISOString()
  };
}

export function normalizeAiBudgetSettings(
  raw?: Partial<AiBudgetSettings> | null
): AiBudgetSettings {
  const def = createDefaultAiBudgetSettings();
  if (!raw || typeof raw !== 'object') return def;

  const clampNum = (v: unknown, fallback: number, min = 0, max = 100_000_000): number => {
    const n = Number(v);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, n));
  };

  const normalizeAccount = (
    src: Partial<AiAccountQuotaConfig> | undefined,
    fallback: AiAccountQuotaConfig
  ): AiAccountQuotaConfig => ({
    billingMode: src?.billingMode === 'api' ? 'api' : src?.billingMode === 'subscription' ? 'subscription' : fallback.billingMode,
    planLabel:
      typeof src?.planLabel === 'string' && src.planLabel.trim().length > 0
        ? src.planLabel.trim().slice(0, 60)
        : fallback.planLabel,
    defaultModel: isValidAiModelId(src?.defaultModel) ? src.defaultModel.trim() : '',
    inputPricePer1M: clampNum(src?.inputPricePer1M, fallback.inputPricePer1M, 0, 500),
    outputPricePer1M: clampNum(src?.outputPricePer1M, fallback.outputPricePer1M, 0, 1000),
    monthlyLimitUsd: clampNum(src?.monthlyLimitUsd, fallback.monthlyLimitUsd, 0, 100_000),
    dailyTokenLimit: Math.round(clampNum(src?.dailyTokenLimit, fallback.dailyTokenLimit, 0, 100_000_000))
  });

  const action =
    raw.onLimitAction === 'warn' ||
    raw.onLimitAction === 'fallback-ast' ||
    raw.onLimitAction === 'block'
      ? raw.onLimitAction
      : def.onLimitAction;

  const maxPerRunRaw =
    raw.maxPerRunUsd !== undefined
      ? raw.maxPerRunUsd
      : (raw as Record<string, unknown>).perPrCostLimitUsd;

  return {
    monthlyLimitUsd: clampNum(raw.monthlyLimitUsd, def.monthlyLimitUsd, 0, 100_000),
    dailyTokenLimit: Math.round(clampNum(raw.dailyTokenLimit, def.dailyTokenLimit, 0, 100_000_000)),
    maxPerRunUsd: clampNum(maxPerRunRaw, def.maxPerRunUsd, 0, 10_000),
    usdToVndRate: Math.round(clampNum(raw.usdToVndRate, def.usdToVndRate, 1_000, 100_000)),
    onLimitAction: action,
    optimizations: {
      leanCliFlags:
        typeof raw.optimizations?.leanCliFlags === 'boolean'
          ? raw.optimizations.leanCliFlags
          : def.optimizations.leanCliFlags,
      unitDiffCache:
        typeof raw.optimizations?.unitDiffCache === 'boolean'
          ? raw.optimizations.unitDiffCache
          : def.optimizations.unitDiffCache,
      stripSemanticNoise:
        typeof raw.optimizations?.stripSemanticNoise === 'boolean'
          ? raw.optimizations.stripSemanticNoise
          : def.optimizations.stripSemanticNoise,
      tieredEffort:
        typeof raw.optimizations?.tieredEffort === 'boolean'
          ? raw.optimizations.tieredEffort
          : def.optimizations.tieredEffort
    },
    accounts: {
      claude: normalizeAccount(raw.accounts?.claude, def.accounts.claude),
      codex: normalizeAccount(raw.accounts?.codex, def.accounts.codex)
    },
    updatedAt: typeof raw.updatedAt === 'string' && raw.updatedAt ? raw.updatedAt : new Date().toISOString()
  };
}

export function resolveAiModel(
  provider: AiCliProvider,
  model: string | undefined,
  settings?: AiBudgetSettings
): string | undefined {
  const account = provider === 'claude-cli' ? 'claude' : 'codex';
  return model ?? (settings?.accounts[account].defaultModel || undefined);
}

export function resolveReviewModels(
  models: Pick<AiEstimateRequest, 'claudeModel' | 'codexModel'>,
  settings?: AiBudgetSettings
): Pick<AiEstimateRequest, 'claudeModel' | 'codexModel'> {
  return {
    claudeModel: resolveAiModel('claude-cli', models.claudeModel, settings),
    codexModel: resolveAiModel('codex-cli', models.codexModel, settings)
  };
}

/**
 * Estimates tokens from source-code / Vietnamese-mixed prompt text (~3.7 chars per token).
 */
export function estimateTokensFromText(text: string): number {
  if (!text) return 0;
  return Math.max(1, Math.ceil(text.length / 3.7));
}

const DEFAULT_CLAUDE_INPUT_PER_1M = 3.0;
const DEFAULT_CLAUDE_OUTPUT_PER_1M = 15.0;
const DEFAULT_CODEX_INPUT_PER_1M = 2.5;
const DEFAULT_CODEX_OUTPUT_PER_1M = 10.0;

export function resolveCacheReadMultiplier(provider: AiCliProvider, model: string | undefined): number {
  const m = (model ?? '').trim().toLowerCase();
  if (provider === 'claude-cli') {
    return 0.1;
  }
  if (
    m.includes('gpt-6') ||
    m.includes('gpt6') ||
    m.includes('gpt-5') ||
    m.includes('gpt5') ||
    m === '' ||
    m === 'codex-default'
  ) {
    return 0.1;
  }
  if (m.includes('gpt-4o') || /\bo1(?:\b|[-_])/.test(m)) {
    return 0.5;
  }
  // OpenAI o3, o4-mini, o3-mini, gpt-4.1, and codex-mini use 0.25x cached input pricing
  return 0.25;
}

function formatUsdCompact(amount: number): string {
  if (amount > 0 && amount < 0.01) {
    return `$${amount.toFixed(4).replace(/0+$/, '').replace(/\.$/, '')}`;
  }
  return `$${amount.toFixed(2)}`;
}

export function resolveModelRates(
  provider: AiCliProvider,
  model: string | undefined,
  settings: AiBudgetSettings
): {
  inputPer1M: number;
  outputPer1M: number;
  modelLabel: string;
  cacheReadMultiplier: number;
  usedCustomAccountRate?: boolean;
} {
  const m = (model ?? '').trim().toLowerCase();
  const account = provider === 'claude-cli' ? settings.accounts.claude : settings.accounts.codex;
  const cacheReadMultiplier = resolveCacheReadMultiplier(provider, model);

  if (provider === 'claude-cli') {
    // Claude 5.5 tiers (Sonnet 5.5 $2/$10, Opus 5.5 $4/$20, Haiku 5.5 $0.10/$0.50)
    const is55 = /(?:5[.-]5)/.test(m);
    if (is55 && m.includes('opus')) {
      return {
        inputPer1M: 4.0,
        outputPer1M: 20.0,
        modelLabel: model || 'claude-opus-5-5',
        cacheReadMultiplier,
        usedCustomAccountRate: false
      };
    }
    if (is55 && m.includes('sonnet')) {
      return {
        inputPer1M: 2.0,
        outputPer1M: 10.0,
        modelLabel: model || 'claude-sonnet-5-5',
        cacheReadMultiplier,
        usedCustomAccountRate: false
      };
    }
    if (is55 && m.includes('haiku')) {
      return {
        inputPer1M: 0.1,
        outputPer1M: 0.5,
        modelLabel: model || 'claude-haiku-5-5',
        cacheReadMultiplier,
        usedCustomAccountRate: false
      };
    }

    // Models with dedicated pricing tiers (Opus / Haiku) keep their own rates;
    // account-level overrides only apply to the default Sonnet tier or unrecognized custom models.
    if (m.includes('opus')) {
      // Claude Opus 4.5 / 4.6 / 5.x official API pricing is $5 / $25; Opus 4.0 / 4.1 / 3 is $15 / $75
      const isOpus45Plus = /(?:opus[-_\s]*(?:4[.-][5-9]|[5-9])|(?:4[.-][5-9]|[5-9])[-_\s]*opus)/.test(m);
      return isOpus45Plus
        ? {
            inputPer1M: 5.0,
            outputPer1M: 25.0,
            modelLabel: model || 'claude-opus-4-5',
            cacheReadMultiplier,
            usedCustomAccountRate: false
          }
        : {
            inputPer1M: 15.0,
            outputPer1M: 75.0,
            modelLabel: model || 'claude-opus',
            cacheReadMultiplier,
            usedCustomAccountRate: false
          };
    }
    if (m.includes('haiku')) {
      const isHaiku45Plus =
        /(?:haiku[-_\s]*(?:4[.-][5-9]|[5-9])|(?:4[.-][5-9]|[5-9])[-_\s]*haiku)/.test(m);
      if (isHaiku45Plus) {
        return {
          inputPer1M: 1.0,
          outputPer1M: 5.0,
          modelLabel: model || 'claude-haiku-4-5',
          cacheReadMultiplier,
          usedCustomAccountRate: false
        };
      }
      const isHaiku35 = /(?:haiku[-_\s]*3[.-]5|3[.-]5[-_\s]*haiku)/.test(m);
      if (isHaiku35) {
        return {
          inputPer1M: 0.8,
          outputPer1M: 4.0,
          modelLabel: model || 'claude-3-5-haiku',
          cacheReadMultiplier,
          usedCustomAccountRate: false
        };
      }
      const isHaiku30 = /(?:claude-?3[-_\s]*haiku|haiku[-_\s]*3(?:\b|[-_]))/.test(m);
      if (isHaiku30) {
        return {
          inputPer1M: 0.25,
          outputPer1M: 1.25,
          modelLabel: model || 'claude-3-haiku',
          cacheReadMultiplier,
          usedCustomAccountRate: false
        };
      }
      return {
        inputPer1M: 0.8,
        outputPer1M: 4.0,
        modelLabel: model || 'claude-haiku',
        cacheReadMultiplier,
        usedCustomAccountRate: false
      };
    }
    const isCustomized =
      account.inputPricePer1M !== DEFAULT_CLAUDE_INPUT_PER_1M ||
      account.outputPricePer1M !== DEFAULT_CLAUDE_OUTPUT_PER_1M;
    return {
      inputPer1M: account.inputPricePer1M,
      outputPer1M: account.outputPricePer1M,
      modelLabel: model || (isCustomized ? 'claude-custom' : 'claude-sonnet'),
      cacheReadMultiplier,
      usedCustomAccountRate: isCustomized
    };
  }

  // Match specific OpenAI / GPT / Codex model families in strict specificity order
  // (GPT-6.2, *-nano, *-pro, specific *-mini BEFORE generic mini/gpt-5/gpt-4.1)

  // 1. GPT-6.2 family (Sol $2/$10, Astra $8/$40)
  if (/(?:gpt[-_]?6[.-]2|gpt[-_]?6)/.test(m)) {
    if (m.includes('astra')) {
      return {
        inputPer1M: 8.0,
        outputPer1M: 40.0,
        modelLabel: model || 'gpt-6.2-astra',
        cacheReadMultiplier,
        usedCustomAccountRate: false
      };
    }
    return {
      inputPer1M: 2.0,
      outputPer1M: 10.0,
      modelLabel: model || 'gpt-6.2-sol',
      cacheReadMultiplier,
      usedCustomAccountRate: false
    };
  }

  // 2. *-nano tiers (MUST precede gpt-5.4 / gpt-5 / gpt-4.1!)
  if (m.includes('nano')) {
    if (/\bgpt-?5[.-]4\b|\bgpt-?5[.-]4[-_]/.test(m)) {
      return {
        inputPer1M: 0.2,
        outputPer1M: 1.25,
        modelLabel: model || 'gpt-5.4-nano',
        cacheReadMultiplier,
        usedCustomAccountRate: false
      };
    }
    if (m.includes('gpt-5') || m.includes('gpt5')) {
      return {
        inputPer1M: 0.05,
        outputPer1M: 0.4,
        modelLabel: model || 'gpt-5-nano',
        cacheReadMultiplier,
        usedCustomAccountRate: false
      };
    }
    if (m.includes('gpt-4.1') || m.includes('gpt-4-1')) {
      return {
        inputPer1M: 0.1,
        outputPer1M: 0.4,
        modelLabel: model || 'gpt-4.1-nano',
        cacheReadMultiplier,
        usedCustomAccountRate: false
      };
    }
    return {
      inputPer1M: 0.1,
      outputPer1M: 0.4,
      modelLabel: model || 'gpt-nano',
      cacheReadMultiplier,
      usedCustomAccountRate: false
    };
  }

  // 3. *-pro tiers (MUST precede gpt-5.4 / o3!)
  if (/\bgpt-?5[.-]4[-_]?pro\b/.test(m)) {
    return {
      inputPer1M: 30.0,
      outputPer1M: 180.0,
      modelLabel: model || 'gpt-5.4-pro',
      cacheReadMultiplier,
      usedCustomAccountRate: false
    };
  }
  if (/\bo3[-_]?pro\b/.test(m)) {
    return {
      inputPer1M: 20.0,
      outputPer1M: 80.0,
      modelLabel: model || 'o3-pro',
      cacheReadMultiplier,
      usedCustomAccountRate: false
    };
  }

  // 4. Specific *-mini tiers (MUST precede generic `mini`!)
  if (/\bgpt-?5[.-]4[-_]?mini\b/.test(m)) {
    return {
      inputPer1M: 0.75,
      outputPer1M: 4.5,
      modelLabel: model || 'gpt-5.4-mini',
      cacheReadMultiplier,
      usedCustomAccountRate: false
    };
  }
  if (m.includes('codex-mini')) {
    if (m.includes('gpt-5')) {
      return {
        inputPer1M: 0.25,
        outputPer1M: 2.0,
        modelLabel: model || 'gpt-5.1-codex-mini',
        cacheReadMultiplier,
        usedCustomAccountRate: false
      };
    }
    return {
      inputPer1M: 1.5,
      outputPer1M: 6.0,
      modelLabel: model || 'codex-mini-latest',
      cacheReadMultiplier,
      usedCustomAccountRate: false
    };
  }
  if (m.includes('o4-mini') || m.includes('o3-mini')) {
    return {
      inputPer1M: 1.1,
      outputPer1M: 4.4,
      modelLabel: model || 'o4-mini',
      cacheReadMultiplier,
      usedCustomAccountRate: false
    };
  }
  if (m.includes('o1-mini')) {
    return {
      inputPer1M: 1.1,
      outputPer1M: 4.4,
      modelLabel: model || 'o1-mini',
      cacheReadMultiplier,
      usedCustomAccountRate: false
    };
  }
  if (m.includes('gpt-4o-mini')) {
    return {
      inputPer1M: 0.15,
      outputPer1M: 0.6,
      modelLabel: model || 'gpt-4o-mini',
      cacheReadMultiplier,
      usedCustomAccountRate: false
    };
  }
  if (m.includes('gpt-5-mini')) {
    return {
      inputPer1M: 0.25,
      outputPer1M: 2.0,
      modelLabel: model || 'gpt-5-mini',
      cacheReadMultiplier,
      usedCustomAccountRate: false
    };
  }
  if (m.includes('gpt-4.1-mini') || m.includes('mini')) {
    return {
      inputPer1M: 0.4,
      outputPer1M: 1.6,
      modelLabel: model || 'gpt-4.1-mini',
      cacheReadMultiplier,
      usedCustomAccountRate: false
    };
  }

  // 5. Standard GPT-5 / o-series / GPT-4.x models
  if (/\bgpt-?5[.-]4(?:\b|[-_])/.test(m)) {
    return {
      inputPer1M: 2.5,
      outputPer1M: 15.0,
      modelLabel: model || 'gpt-5.4',
      cacheReadMultiplier,
      usedCustomAccountRate: false
    };
  }
  if (/\bgpt-?5[.-]3(?:\b|[-_])/.test(m)) {
    return {
      inputPer1M: 1.75,
      outputPer1M: 14.0,
      modelLabel: model || 'gpt-5.3-codex',
      cacheReadMultiplier,
      usedCustomAccountRate: false
    };
  }
  if (/\bgpt-?5[.-]2(?:\b|[-_])/.test(m)) {
    return {
      inputPer1M: 1.75,
      outputPer1M: 14.0,
      modelLabel: model || 'gpt-5.2',
      cacheReadMultiplier,
      usedCustomAccountRate: false
    };
  }
  if (m.includes('gpt-5') || m.includes('gpt5')) {
    return {
      inputPer1M: 1.25,
      outputPer1M: 10.0,
      modelLabel: model || 'gpt-5',
      cacheReadMultiplier,
      usedCustomAccountRate: false
    };
  }
  if (/\bo3(?:\b|[-_])/.test(m) || m === 'o3') {
    return {
      inputPer1M: 2.0,
      outputPer1M: 8.0,
      modelLabel: model || 'o3',
      cacheReadMultiplier,
      usedCustomAccountRate: false
    };
  }
  if (/\bo1(?:\b|[-_])/.test(m) || m === 'o1') {
    return {
      inputPer1M: 15.0,
      outputPer1M: 60.0,
      modelLabel: model || 'o1',
      cacheReadMultiplier,
      usedCustomAccountRate: false
    };
  }
  if (m.includes('gpt-4.1')) {
    return {
      inputPer1M: 2.0,
      outputPer1M: 8.0,
      modelLabel: model || 'gpt-4.1',
      cacheReadMultiplier,
      usedCustomAccountRate: false
    };
  }
  if (m.includes('gpt-4o')) {
    return {
      inputPer1M: 2.5,
      outputPer1M: 10.0,
      modelLabel: model || 'gpt-4o',
      cacheReadMultiplier,
      usedCustomAccountRate: false
    };
  }
  const isCodexCustomized =
    account.inputPricePer1M !== DEFAULT_CODEX_INPUT_PER_1M ||
    account.outputPricePer1M !== DEFAULT_CODEX_OUTPUT_PER_1M;
  return {
    inputPer1M: account.inputPricePer1M,
    outputPer1M: account.outputPricePer1M,
    modelLabel: model || (isCodexCustomized ? 'codex-custom' : 'codex-default'),
    cacheReadMultiplier,
    usedCustomAccountRate: isCodexCustomized
  };
}

export function calculateCostUsd(
  provider: AiCliProvider,
  model: string | undefined,
  inputTokens: number,
  outputTokens: number,
  cacheReadTokens: number,
  settings: AiBudgetSettings,
  cacheCreationInputTokens = 0
): number {
  const { inputPer1M, outputPer1M, cacheReadMultiplier } = resolveModelRates(provider, model, settings);
  const billableInput = Math.max(0, inputTokens);
  const cachedReads = Math.max(0, cacheReadTokens);
  const cacheWrites = Math.max(0, cacheCreationInputTokens);
  const out = Math.max(0, outputTokens);
  const cacheWriteMultiplier = provider === 'claude-cli' ? 1.25 : 1.0;
  const cost =
    (billableInput / 1_000_000) * inputPer1M +
    (cachedReads / 1_000_000) * (inputPer1M * cacheReadMultiplier) +
    (cacheWrites / 1_000_000) * (inputPer1M * cacheWriteMultiplier) +
    (out / 1_000_000) * outputPer1M;
  return Number(cost.toFixed(6));
}

export function createEmptyAiUsage(): AiTokenUsage {
  const zero = (): AiProviderUsageBreakdown => ({
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    costUsd: 0,
    batches: 0
  });
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    savedInputTokens: 0,
    costUsd: 0,
    savedCostUsd: 0,
    totalBatches: 0,
    liveBatches: 0,
    cachedUnits: 0,
    byProvider: {
      claude: zero(),
      codex: zero()
    }
  };
}

export function buildBudgetAlerts(
  settings: AiBudgetSettings,
  monthUsage: AiBudgetStatusResponse['monthUsage'],
  todayUsage: AiBudgetStatusResponse['todayUsage']
): AiBudgetAlert[] {
  const alerts: AiBudgetAlert[] = [];

  const checkCap = (
    scope: AiBudgetAlert['scope'],
    used: number,
    limit: number,
    label: string,
    fmt: (n: number) => string
  ) => {
    if (limit <= 0) return;
    const rawPct = (used / limit) * 100;
    if (used >= limit) {
      const pct = Math.max(100, Math.round(rawPct));
      alerts.push({
        level: 'exceeded',
        scope,
        percent: pct,
        message: `${label} đã đạt ${fmt(used)} / ${fmt(limit)} (${pct}%)`
      });
    } else if (rawPct >= 80) {
      const pct = Math.min(99, Math.floor(rawPct));
      alerts.push({
        level: 'warning',
        scope,
        percent: pct,
        message: `${label} sắp chạm ngưỡng: ${fmt(used)} / ${fmt(limit)} (${pct}%)`
      });
    }
  };

  const fmtUsd = (n: number) => formatUsdCompact(n);
  const fmtTok = (n: number) =>
    n >= 1_000_000
      ? `${(n / 1_000_000).toFixed(2)}M tok`
      : n >= 1_000
        ? `${(n / 1_000).toFixed(1)}K tok`
        : `${n} tok`;

  checkCap('monthly', monthUsage.costUsd, settings.monthlyLimitUsd, 'Hạn mức tháng', fmtUsd);
  checkCap('daily', todayUsage.totalTokens, settings.dailyTokenLimit, 'Token mới hôm nay', fmtTok);
  checkCap(
    'claude',
    monthUsage.claudeCostUsd,
    settings.accounts.claude.monthlyLimitUsd,
    'Hạn mức tháng Claude',
    fmtUsd
  );
  checkCap(
    'claude',
    todayUsage.claudeTokens,
    settings.accounts.claude.dailyTokenLimit,
    'Token mới hôm nay (Claude)',
    fmtTok
  );
  checkCap(
    'codex',
    monthUsage.codexCostUsd,
    settings.accounts.codex.monthlyLimitUsd,
    'Hạn mức tháng Codex',
    fmtUsd
  );
  checkCap(
    'codex',
    todayUsage.codexTokens,
    settings.accounts.codex.dailyTokenLimit,
    'Token mới hôm nay (Codex)',
    fmtTok
  );

  return alerts;
}

export function mergeAiUsage(
  prev: AiTokenUsage | undefined,
  next: AiTokenUsage
): AiTokenUsage {
  if (!prev) return next;
  return {
    inputTokens: prev.inputTokens + next.inputTokens,
    outputTokens: prev.outputTokens + next.outputTokens,
    cacheReadTokens: prev.cacheReadTokens + next.cacheReadTokens,
    savedInputTokens: prev.savedInputTokens + next.savedInputTokens,
    costUsd: Number((prev.costUsd + next.costUsd).toFixed(6)),
    savedCostUsd: Number((prev.savedCostUsd + next.savedCostUsd).toFixed(6)),
    totalBatches: prev.totalBatches + next.totalBatches,
    liveBatches: prev.liveBatches + next.liveBatches,
    cachedUnits: prev.cachedUnits + next.cachedUnits,
    estimatedOnly: Boolean(prev.estimatedOnly || next.estimatedOnly),
    budgetNotice: next.budgetNotice ?? prev.budgetNotice,
    byProvider: {
      claude: {
        inputTokens: prev.byProvider.claude.inputTokens + next.byProvider.claude.inputTokens,
        outputTokens: prev.byProvider.claude.outputTokens + next.byProvider.claude.outputTokens,
        cacheReadTokens:
          prev.byProvider.claude.cacheReadTokens + next.byProvider.claude.cacheReadTokens,
        costUsd: Number(
          (prev.byProvider.claude.costUsd + next.byProvider.claude.costUsd).toFixed(6)
        ),
        batches: prev.byProvider.claude.batches + next.byProvider.claude.batches
      },
      codex: {
        inputTokens: prev.byProvider.codex.inputTokens + next.byProvider.codex.inputTokens,
        outputTokens: prev.byProvider.codex.outputTokens + next.byProvider.codex.outputTokens,
        cacheReadTokens:
          prev.byProvider.codex.cacheReadTokens + next.byProvider.codex.cacheReadTokens,
        costUsd: Number((prev.byProvider.codex.costUsd + next.byProvider.codex.costUsd).toFixed(6)),
        batches: prev.byProvider.codex.batches + next.byProvider.codex.batches
      }
    }
  };
}

/**
 * Fast heuristic pre-scan token & USD estimator when full diff units haven't been parsed yet
 * (e.g. Launchpad PR selector, Branch compare, Working Tree, or un-cached Demo PR).
 */
export function estimateQuickAiCost(
  req: AiEstimateRequest,
  status: AiBudgetStatusResponse
): AiEstimateResponse {
  const { settings } = status;
  const provider = req.provider;

  if (provider === 'ast-only') {
    return {
      provider: 'ast-only',
      estimatedBatches: 0,
      scopedUnits: 0,
      cachedUnits: 0,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      costUsd: 0,
      costVnd: 0,
      unoptimizedInputTokens: 0,
      savedTokens: 0,
      savedCostUsd: 0,
      savingsPercent: 100,
      exceedsPerRunLimit: false,
      exceedsDailyLimit: false,
      exceedsMonthlyLimit: false,
      wouldBlock: false,
      note: 'Chế độ AST Only chạy 100% cục bộ (TypeScript AST + Rust ast-grep + Repo DNA + tsc) — 0 token, $0.00.'
    };
  }

  const smartScope = req.smartScope !== false;
  const leanCli = settings.optimizations.leanCliFlags;
  const stripNoise = settings.optimizations.stripSemanticNoise;
  const tieredEffort = settings.optimizations.tieredEffort;

  // Baseline counts derived from real PR measurements (e.g. 129-file demo = 42 scoped units, 11 claude / 19 both batches)
  const isDemo = req.mode === 'demo';
  const changedFiles = Math.max(
    1,
    req.changedFiles ?? (isDemo ? 129 : req.mode === 'working-tree' ? 8 : 18)
  );
  const totalChurnLines = Math.max(
    changedFiles * 12,
    (req.additions ?? (isDemo ? 4200 : changedFiles * 28)) +
      (req.deletions ?? (isDemo ? 480 : changedFiles * 10))
  );

  // Noise collapse (~34% files are spec/mock/lock/i18n) & Angular triplet grouping (~1.9 files/unit)
  const effectiveUnits = Math.max(1, Math.round((changedFiles * 0.66) / 1.9));
  const scopedUnits = isDemo
    ? smartScope
      ? 42
      : 45
    : Math.max(1, Math.round(effectiveUnits * (smartScope ? 0.86 : 1.0)));

  const baseBatchesSingle = isDemo
    ? smartScope
      ? 11
      : 13
    : Math.max(1, Math.ceil(scopedUnits / 4));

  const claudeBatches =
    provider === 'claude-cli'
      ? baseBatchesSingle
      : provider === 'both'
        ? isDemo
          ? 11
          : baseBatchesSingle
        : 0;
  const codexBatches =
    provider === 'codex-cli'
      ? baseBatchesSingle
      : provider === 'both'
        ? isDemo
          ? 8
          : Math.max(1, Math.ceil(baseBatchesSingle * 0.72))
        : 0;
  const estimatedBatches = claudeBatches + codexBatches;

  // Estimate per-batch diff + context tokens
  const avgDiffTokensPerBatch = Math.min(
    4_800,
    Math.max(950, Math.round((totalChurnLines * 14) / Math.max(1, baseBatchesSingle)))
  );
  const baseContextTokens = tieredEffort ? 1_450 : 1_850;
  const rawBatchInput = avgDiffTokensPerBatch + baseContextTokens;
  const semanticStripFactor = stripNoise ? 0.86 : 1.0;
  const optBatchInput = Math.round(rawBatchInput * semanticStripFactor);
  const perBatchOutput = Math.min(1_900, Math.max(480, Math.round((scopedUnits / Math.max(1, baseBatchesSingle)) * 340)));

  const claudeIn =
    claudeBatches *
    (optBatchInput +
      BASE_CLI_HARNESS_TOKENS_CLAUDE +
      (leanCli ? 0 : LEAN_CLI_OVERHEAD_SAVED_TOKENS_CLAUDE));
  // Codex keeps ~18.5K base harness on batch 1, with ~75% prompt-cache discount on subsequent batches
  const codexFreshIn =
    codexBatches > 0
      ? optBatchInput * codexBatches +
        BASE_CLI_HARNESS_TOKENS_CODEX +
        Math.max(0, codexBatches - 1) * Math.round(BASE_CLI_HARNESS_TOKENS_CODEX * 0.25) +
        (leanCli ? 0 : codexBatches * LEAN_CLI_OVERHEAD_SAVED_TOKENS_CODEX)
      : 0;
  const codexCacheReadIn =
    codexBatches > 1 ? (codexBatches - 1) * Math.round(BASE_CLI_HARNESS_TOKENS_CODEX * 0.75) : 0;
  const codexIn = codexFreshIn;
  const claudeOut = claudeBatches * perBatchOutput;
  const codexOut = codexBatches * perBatchOutput;

  const claudeUnoptIn =
    claudeBatches * (rawBatchInput + BASE_CLI_HARNESS_TOKENS_CLAUDE + LEAN_CLI_OVERHEAD_SAVED_TOKENS_CLAUDE);
  const codexUnoptIn =
    codexBatches * (rawBatchInput + BASE_CLI_HARNESS_TOKENS_CODEX + LEAN_CLI_OVERHEAD_SAVED_TOKENS_CODEX);

  const inputTokens = claudeIn + codexIn;
  const outputTokens = claudeOut + codexOut;
  const totalTokens = inputTokens + outputTokens;
  const unoptimizedInputTokens = claudeUnoptIn + codexUnoptIn;
  const { claudeModel, codexModel } = resolveReviewModels(req, settings);

  const claudeCost =
    claudeBatches > 0
      ? calculateCostUsd('claude-cli', claudeModel, claudeIn, claudeOut, 0, settings)
      : 0;
  const codexCost =
    codexBatches > 0
      ? calculateCostUsd('codex-cli', codexModel, codexIn, codexOut, codexCacheReadIn, settings)
      : 0;
  const costUsd = Number((claudeCost + codexCost).toFixed(4));

  const unoptClaudeCost =
    claudeBatches > 0
      ? calculateCostUsd('claude-cli', claudeModel, claudeUnoptIn, claudeOut, 0, settings)
      : 0;
  const unoptCodexCost =
    codexBatches > 0
      ? calculateCostUsd('codex-cli', codexModel, codexUnoptIn, codexOut, 0, settings)
      : 0;
  const unoptTotalCost = unoptClaudeCost + unoptCodexCost;

  const savedTokens = Math.max(0, unoptimizedInputTokens - inputTokens);
  const savedCostUsd = Number(Math.max(0, unoptTotalCost - costUsd).toFixed(4));
  const baselineTotal = Math.max(totalTokens, unoptimizedInputTokens + outputTokens);
  const savingsPercent =
    baselineTotal > 0 ? Math.max(0, Math.min(99, Math.round((savedTokens / baselineTotal) * 100))) : 0;

  const guard = evaluateBudgetGuard(status, costUsd, totalTokens, provider, 0, {
    claudeCostUsd: claudeCost,
    claudeTokens: claudeIn + claudeOut,
    codexCostUsd: codexCost,
    codexTokens: codexIn + codexOut
  });
  const isSub =
    (provider === 'claude-cli' && settings.accounts.claude.billingMode === 'subscription') ||
    (provider === 'codex-cli' && settings.accounts.codex.billingMode === 'subscription') ||
    (provider === 'both' &&
      settings.accounts.claude.billingMode === 'subscription' &&
      settings.accounts.codex.billingMode === 'subscription');

  const note = isSub
    ? `Quy đổi theo đơn giá API (đang dùng gói Subscription, không trừ tiền lẻ — giúp kiểm soát hạn mức quota).`
    : `Ước tính chi phí API thực tế theo đơn giá trong Quản lý Hạn mức AI.`;

  return {
    provider,
    estimatedBatches,
    scopedUnits,
    cachedUnits: 0,
    inputTokens,
    outputTokens,
    totalTokens,
    costUsd,
    costVnd: Math.round(costUsd * settings.usdToVndRate),
    unoptimizedInputTokens,
    savedTokens,
    savedCostUsd,
    savingsPercent,
    ...guard,
    note
  };
}

export function evaluateBudgetGuard(
  status: AiBudgetStatusResponse,
  projectedCostUsd: number,
  projectedTokens: number,
  provider: ReviewProvider,
  runSpentSoFarUsd = 0,
  providerBreakdown?: {
    claudeCostUsd?: number;
    claudeTokens?: number;
    codexCostUsd?: number;
    codexTokens?: number;
  }
): {
  exceedsPerRunLimit: boolean;
  exceedsDailyLimit: boolean;
  exceedsMonthlyLimit: boolean;
  wouldBlock: boolean;
  warningMessage?: string;
} {
  if (provider === 'ast-only') {
    return {
      exceedsPerRunLimit: false,
      exceedsDailyLimit: false,
      exceedsMonthlyLimit: false,
      wouldBlock: false
    };
  }

  const { settings, monthUsage, todayUsage } = status;
  const usesClaude = provider === 'claude-cli' || provider === 'both';
  const usesCodex = provider === 'codex-cli' || provider === 'both';
  const claudeUsesApiBilling = usesClaude && settings.accounts.claude.billingMode === 'api';
  const codexUsesApiBilling = usesCodex && settings.accounts.codex.billingMode === 'api';
  const anyApiBilling = claudeUsesApiBilling || codexUsesApiBilling;

  // USD caps only apply to API-billed providers; flat-rate Subscription plans (Claude Pro/Max, ChatGPT Plus/Pro)
  // are guarded by token quotas instead so subscribers are never falsely downgraded to AST-only.
  const totalRunCostUsd = runSpentSoFarUsd + projectedCostUsd;
  const exceedsPerRunLimit =
    anyApiBilling && settings.maxPerRunUsd > 0 && totalRunCostUsd >= settings.maxPerRunUsd;
  const exceedsGlobalDailyLimit =
    settings.dailyTokenLimit > 0 &&
    todayUsage.totalTokens + projectedTokens >= settings.dailyTokenLimit;
  const exceedsGlobalMonthlyLimit =
    anyApiBilling &&
    settings.monthlyLimitUsd > 0 &&
    monthUsage.costUsd + projectedCostUsd >= settings.monthlyLimitUsd;

  const claudeAddedCost =
    provider === 'both'
      ? providerBreakdown?.claudeCostUsd !== undefined
        ? providerBreakdown.claudeCostUsd
        : projectedCostUsd * 0.55
      : projectedCostUsd;
  const codexAddedCost =
    provider === 'both'
      ? providerBreakdown?.codexCostUsd !== undefined
        ? providerBreakdown.codexCostUsd
        : projectedCostUsd * 0.45
      : projectedCostUsd;
  const claudeAddedTok =
    provider === 'both'
      ? providerBreakdown?.claudeTokens !== undefined
        ? providerBreakdown.claudeTokens
        : Math.round(projectedTokens * 0.55)
      : projectedTokens;
  const codexAddedTok =
    provider === 'both'
      ? providerBreakdown?.codexTokens !== undefined
        ? providerBreakdown.codexTokens
        : Math.round(projectedTokens * 0.45)
      : projectedTokens;

  const accountClaudeMonthlyExceeds =
    claudeUsesApiBilling &&
    settings.accounts.claude.monthlyLimitUsd > 0 &&
    monthUsage.claudeCostUsd + claudeAddedCost >= settings.accounts.claude.monthlyLimitUsd;

  const accountCodexMonthlyExceeds =
    codexUsesApiBilling &&
    settings.accounts.codex.monthlyLimitUsd > 0 &&
    monthUsage.codexCostUsd + codexAddedCost >= settings.accounts.codex.monthlyLimitUsd;

  const accountClaudeDailyExceeds =
    (provider === 'claude-cli' || provider === 'both') &&
    settings.accounts.claude.dailyTokenLimit > 0 &&
    todayUsage.claudeTokens + claudeAddedTok >= settings.accounts.claude.dailyTokenLimit;

  const accountCodexDailyExceeds =
    (provider === 'codex-cli' || provider === 'both') &&
    settings.accounts.codex.dailyTokenLimit > 0 &&
    todayUsage.codexTokens + codexAddedTok >= settings.accounts.codex.dailyTokenLimit;

  const exceedsDailyLimit =
    exceedsGlobalDailyLimit || accountClaudeDailyExceeds || accountCodexDailyExceeds;
  const exceedsMonthlyLimit =
    exceedsGlobalMonthlyLimit || accountClaudeMonthlyExceeds || accountCodexMonthlyExceeds;

  const anyExceeded = exceedsPerRunLimit || exceedsDailyLimit || exceedsMonthlyLimit;

  let warningMessage: string | undefined;
  if (exceedsPerRunLimit) {
    warningMessage = `Chi phí dự kiến (${formatUsdCompact(totalRunCostUsd)}) vượt trần mỗi PR (${formatUsdCompact(settings.maxPerRunUsd)}).`;
  } else if (exceedsGlobalMonthlyLimit) {
    warningMessage = `Sẽ vượt hạn mức tháng (${formatUsdCompact(monthUsage.costUsd + projectedCostUsd)} / ${formatUsdCompact(settings.monthlyLimitUsd)}).`;
  } else if (exceedsGlobalDailyLimit) {
    warningMessage = `Sẽ vượt hạn mức token ngày (${Math.round((todayUsage.totalTokens + projectedTokens) / 1000)}K / ${Math.round(settings.dailyTokenLimit / 1000)}K tok).`;
  } else if (accountClaudeMonthlyExceeds) {
    warningMessage = `Tài khoản Claude sắp vượt hạn mức tháng (${formatUsdCompact(settings.accounts.claude.monthlyLimitUsd)}).`;
  } else if (accountCodexMonthlyExceeds) {
    warningMessage = `Tài khoản Codex sắp vượt hạn mức tháng (${formatUsdCompact(settings.accounts.codex.monthlyLimitUsd)}).`;
  } else if (accountClaudeDailyExceeds) {
    warningMessage = `Tài khoản Claude sắp vượt hạn mức token ngày (${Math.round(settings.accounts.claude.dailyTokenLimit / 1000)}K tok).`;
  } else if (accountCodexDailyExceeds) {
    warningMessage = `Tài khoản Codex sắp vượt hạn mức token ngày (${Math.round(settings.accounts.codex.dailyTokenLimit / 1000)}K tok).`;
  }

  const wouldBlock = anyExceeded && settings.onLimitAction !== 'warn';

  return {
    exceedsPerRunLimit,
    exceedsDailyLimit,
    exceedsMonthlyLimit,
    wouldBlock,
    warningMessage
  };
}
