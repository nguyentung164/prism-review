import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  BarChart3,
  Check,
  ChevronDown,
  ChevronUp,
  Coins,
  Database,
  Gauge,
  History,
  Info,
  Loader2,
  RefreshCw,
  RotateCcw,
  Save,
  ShieldAlert,
  ShieldCheck,
  Sliders,
  Sparkles,
  Trash2,
  Wallet,
  X,
  Zap
} from 'lucide-react';
import {
  isValidAiModelId,
  MAX_AI_MODEL_LENGTH,
  type AiAccountBillingMode,
  type AiBudgetLimitAction,
  type AiBudgetSettings,
  type AiBudgetStatusResponse
} from '@prism/shared';
import { apiClient } from '../api/client';
import {
  formatCompactTokens,
  formatRelativeTime,
  formatUsd,
  formatVnd
} from '../utils/format';
import { AiBadge } from './AiBadge';
import { SlidingTabIndicator } from './motion/PrismMotion';

interface AiBudgetModalProps {
  open: boolean;
  initialTab?: BudgetTabId;
  initialStatus: AiBudgetStatusResponse | null;
  onClose: () => void;
  onStatusChange: (status: AiBudgetStatusResponse) => void;
  onNotify: (kind: 'success' | 'error' | 'info', title: string, description?: string) => void;
}

type BudgetTabId = 'overview' | 'limits' | 'accounts';
type LogFilterId = 'all' | 'claude-cli' | 'codex-cli' | 'cached';

const MODEL_SUGGESTIONS = {
  claude: ['sonnet', 'opus', 'haiku'],
  codex: ['gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6-sol']
};

const PRESETS: Array<{
  id: string;
  label: string;
  sub: string;
  monthlyLimitUsd: number;
  dailyTokenLimit: number;
  maxPerRunUsd: number;
  accountMonthlyUsd: number;
  accountDailyTokens: number;
}> = [
  {
    id: 'lean',
    label: 'Tiết kiệm',
    sub: '$10/tháng · 150K/ngày',
    monthlyLimitUsd: 10,
    dailyTokenLimit: 150_000,
    maxPerRunUsd: 0.4,
    accountMonthlyUsd: 8,
    accountDailyTokens: 120_000
  },
  {
    id: 'standard',
    label: 'Tiêu chuẩn',
    sub: '$25/tháng · 300K/ngày',
    monthlyLimitUsd: 25,
    dailyTokenLimit: 300_000,
    maxPerRunUsd: 1.0,
    accountMonthlyUsd: 20,
    accountDailyTokens: 250_000
  },
  {
    id: 'team',
    label: 'Team',
    sub: '$100/tháng · 1.2M/ngày',
    monthlyLimitUsd: 100,
    dailyTokenLimit: 1_200_000,
    maxPerRunUsd: 3.0,
    accountMonthlyUsd: 80,
    accountDailyTokens: 1_000_000
  },
  {
    id: 'unlimited',
    label: 'Không giới hạn',
    sub: 'Không chặn hạn mức',
    monthlyLimitUsd: 0,
    dailyTokenLimit: 0,
    maxPerRunUsd: 0,
    accountMonthlyUsd: 0,
    accountDailyTokens: 0
  }
];

const LIMIT_ACTIONS: Array<{
  id: AiBudgetLimitAction;
  label: string;
  desc: string;
  badge?: string;
}> = [
  {
    id: 'fallback-ast',
    label: 'Tự chuyển AST Only',
    desc: 'Giữ nguyên kết quả AST + Repo DNA (0 AI), không làm gián đoạn quá trình review.',
    badge: 'Khuyên dùng'
  },
  {
    id: 'warn',
    label: 'Chỉ cảnh báo',
    desc: 'Hiển thị nhắc vượt ngưỡng nhưng vẫn cho phép bạn tiếp tục gọi Claude/Codex.'
  },
  {
    id: 'block',
    label: 'Chặn gọi AI',
    desc: 'Dừng gọi Claude/Codex ngay lập tức khi vượt trần ngân sách đã đặt.'
  }
];

const OPTIMIZATION_ITEMS: Array<{
  key: keyof AiBudgetSettings['optimizations'];
  title: string;
  desc: string;
  savingTag: string;
}> = [
  {
    key: 'leanCliFlags',
    title: 'Tắt Tool / MCP / Skill thừa trên CLI',
    desc: 'Tắt tool mặc định không cần thiết khi gọi Claude/Codex review để cắt overhead.',
    savingTag: '-14K tok/batch'
  },
  {
    key: 'unitDiffCache',
    title: 'SQLite Diff-Hash Cache theo Unit',
    desc: 'Lưu kết quả AI theo mã băm diff từng Unit — quét lại PR tốn 0 token phần không đổi.',
    savingTag: '0 tok re-scan'
  },
  {
    key: 'stripSemanticNoise',
    title: 'Lọc Format-Only & Moved Code',
    desc: 'Bỏ qua hunk chỉ đổi khoảng trắng/format và thu gọn block di chuyển trước khi gửi AI.',
    savingTag: '-15% → -30%'
  },
  {
    key: 'tieredEffort',
    title: 'Hạ Effort cho nhóm rủi ro thấp',
    desc: 'Dùng --effort low & rút gọn ngữ cảnh cho nhóm Medium; giữ phân tích sâu cho Critical/High.',
    savingTag: '-25% thời gian'
  }
];

function progressTone(percent: number, exceeded: boolean): string {
  if (exceeded) return 'bg-rose-500';
  if (percent >= 80) return 'bg-amber-500';
  return 'bg-emerald-500';
}

function computeQuotaPercent(used: number, limit: number): { pct: number; exceeded: boolean } {
  if (limit <= 0) return { pct: 0, exceeded: false };
  const exceeded = used >= limit;
  const rawPct = (used / limit) * 100;
  const pct = exceeded
    ? Math.min(999, Math.max(100, Math.round(rawPct)))
    : Math.min(99, Math.floor(rawPct));
  return { pct, exceeded };
}

export const AiBudgetModal: React.FC<AiBudgetModalProps> = ({
  open,
  initialTab = 'overview',
  initialStatus,
  onClose,
  onStatusChange,
  onNotify
}) => {
  const [status, setStatus] = useState<AiBudgetStatusResponse | null>(initialStatus);
  const [draft, setDraft] = useState<AiBudgetSettings | null>(initialStatus?.settings ?? null);
  const [activeTab, setActiveTab] = useState<BudgetTabId>(initialTab);
  const [logFilter, setLogFilter] = useState<LogFilterId>('all');
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [clearingCache, setClearingCache] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);
  const draftTouchedRef = useRef(false);

  const refreshStatus = useCallback(
    async (opts?: { forceSyncDraft?: boolean }) => {
      setLoading(true);
      try {
        const fresh = await apiClient.getAiBudgetStatus();
        setStatus(fresh);
        if (opts?.forceSyncDraft || !draftTouchedRef.current) {
          setDraft((prev) =>
            opts?.forceSyncDraft || !prev || !draftTouchedRef.current ? fresh.settings : prev
          );
        }
        onStatusChange(fresh);
      } catch (err) {
        onNotify(
          'error',
          'Không thể tải dữ liệu Hạn mức AI',
          err instanceof Error ? err.message : undefined
        );
      } finally {
        setLoading(false);
      }
    },
    [onNotify, onStatusChange]
  );

  useEffect(() => {
    if (!open) return;
    draftTouchedRef.current = false;
    setConfirmReset(false);
    setActiveTab(initialTab);
    setLogFilter('all');
    if (initialStatus) {
      setStatus(initialStatus);
      setDraft(initialStatus.settings);
    }
    void refreshStatus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, initialTab]);

  useEffect(() => {
    if (!confirmReset) return;
    const t = window.setTimeout(() => setConfirmReset(false), 4500);
    return () => window.clearTimeout(t);
  }, [confirmReset]);

  const isDirty = useMemo(() => {
    if (!status || !draft) return false;
    return JSON.stringify(status.settings) !== JSON.stringify(draft);
  }, [status, draft]);

  const recentLogs = status?.recentLogs ?? [];
  const filteredLogs = useMemo(() => {
    if (logFilter === 'all') return recentLogs;
    if (logFilter === 'cached') return recentLogs.filter((r) => r.cached);
    return recentLogs.filter((r) => r.provider === logFilter);
  }, [recentLogs, logFilter]);

  if (!open) return null;

  const settings = draft ?? status?.settings;
  const hasInvalidModel = settings && Object.values(settings.accounts).some(({ defaultModel }) =>
    Boolean(defaultModel?.trim()) && !isValidAiModelId(defaultModel)
  );
  const usdRate = settings?.usdToVndRate ?? 25_500;
  const monthUsage = status?.monthUsage;
  const todayUsage = status?.todayUsage;
  const cacheStats = status?.cacheStats;
  const alerts = status?.alerts ?? [];

  const allSubscription = Boolean(
    settings &&
      settings.accounts.claude.billingMode === 'subscription' &&
      settings.accounts.codex.billingMode === 'subscription'
  );

  const monthFreshTokens = monthUsage?.totalTokens ?? 0;
  const monthCacheReadTokens = monthUsage?.cacheReadTokens ?? 0;
  const todayFreshTokens = todayUsage?.totalTokens ?? 0;
  const todayCacheReadTokens = todayUsage?.cacheReadTokens ?? 0;

  const monthLimitUsd = settings?.monthlyLimitUsd ?? 0;
  const { pct: monthPct, exceeded: monthExceeded } = computeQuotaPercent(
    monthUsage?.costUsd ?? 0,
    monthLimitUsd
  );

  const dailyLimitTok = settings?.dailyTokenLimit ?? 0;
  const { pct: dailyPct, exceeded: dailyExceeded } = computeQuotaPercent(
    todayFreshTokens,
    dailyLimitTok
  );

  const enabledOptCount = settings
    ? Object.values(settings.optimizations).filter(Boolean).length
    : 4;

  const updateDraft = (updater: (prev: AiBudgetSettings) => AiBudgetSettings) => {
    draftTouchedRef.current = true;
    setDraft((prev) => (prev ? updater(prev) : prev));
  };

  const handleSave = async () => {
    if (!draft || hasInvalidModel) return;
    setSaving(true);
    try {
      const updated = await apiClient.updateAiBudgetSettings({
        ...draft,
        accounts: {
          claude: { ...draft.accounts.claude, defaultModel: draft.accounts.claude.defaultModel?.trim() ?? '' },
          codex: { ...draft.accounts.codex, defaultModel: draft.accounts.codex.defaultModel?.trim() ?? '' }
        }
      });
      draftTouchedRef.current = false;
      setStatus(updated);
      setDraft(updated.settings);
      onStatusChange(updated);
      onNotify(
        'success',
        'Đã lưu cấu hình Hạn mức & Tối ưu AI',
        updated.settings.monthlyLimitUsd > 0
          ? `Trần tháng ${formatUsd(updated.settings.monthlyLimitUsd)} · Trần mỗi PR ${
              updated.settings.maxPerRunUsd > 0
                ? formatUsd(updated.settings.maxPerRunUsd)
                : 'Không giới hạn'
            }`
          : 'Cấu hình đã được áp dụng tức thì cho các phiên review.'
      );
    } catch (err) {
      onNotify(
        'error',
        'Lưu cấu hình thất bại',
        err instanceof Error ? err.message : undefined
      );
    } finally {
      setSaving(false);
    }
  };

  const handleClearCache = async () => {
    setClearingCache(true);
    try {
      const res = await apiClient.clearAiCache();
      setStatus(res.status);
      onStatusChange(res.status);
      onNotify(
        'info',
        'Đã dọn sạch SQLite AI Unit Cache',
        `Đã xóa ${res.clearedEntries} mục cache — lần soi AI tiếp theo sẽ phân tích mới hoàn toàn.`
      );
    } catch (err) {
      onNotify(
        'error',
        'Không thể xóa AI Cache',
        err instanceof Error ? err.message : undefined
      );
    } finally {
      setClearingCache(false);
    }
  };

  const handleResetMonth = async () => {
    setResetting(true);
    try {
      const res = await apiClient.resetAiUsage('month');
      setStatus(res.status);
      onStatusChange(res.status);
      setConfirmReset(false);
      onNotify(
        'info',
        'Đã đặt lại bộ đếm chi tiêu tháng này',
        `Đã xóa ${res.deletedRows} dòng nhật ký AI trong tháng ${res.status.period.monthKey}.`
      );
    } catch (err) {
      onNotify(
        'error',
        'Đặt lại bộ đếm thất bại',
        err instanceof Error ? err.message : undefined
      );
    } finally {
      setResetting(false);
    }
  };

  const TABS: Array<{ id: BudgetTabId; label: string; icon: React.ReactNode; badge?: string }> = [
    {
      id: 'overview',
      label: 'Tổng quan',
      icon: <BarChart3 className="h-3.5 w-3.5" />
    },
    {
      id: 'limits',
      label: 'Hạn mức',
      icon: <ShieldAlert className="h-3.5 w-3.5" />,
      badge: alerts.length > 0 ? String(alerts.length) : undefined
    },
    {
      id: 'accounts',
      label: 'Tài khoản & Tối ưu',
      icon: <Sliders className="h-3.5 w-3.5" />,
      badge: `${enabledOptCount}/4`
    }
  ];

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4 backdrop-blur-sm"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Quản lý Hạn mức và Chi phí AI"
        className="prism-modal animate-fade-slide-up flex max-h-[86vh] w-full max-w-4xl flex-col overflow-hidden rounded-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Clean Header + 3-Tab Switcher */}
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-3 bg-[var(--bg-elevated)] px-5 py-3.5">
          <div className="flex min-w-0 items-center gap-2.5">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-violet-500/15 text-violet-700 dark:text-violet-300">
              <Wallet className="h-4 w-4" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <h2 className="truncate text-[14.5px] font-semibold tracking-tight text-[var(--text-primary)]">
                  Hạn mức &amp; Chi phí AI
                </h2>
                <AiBadge size="xs" />
                {status?.period && (
                  <span className="rounded-full bg-[var(--bg-surface-2)] px-2 py-0.5 font-mono text-[10px] font-medium text-[var(--text-secondary)]">
                    {status.period.monthKey}
                  </span>
                )}
              </div>
            </div>
          </div>

          <div className="flex items-center gap-2">
            {/* Segmented Tab Switcher */}
            <div
              role="tablist"
              aria-label="Phân mục Hạn mức AI"
              className="inline-flex items-center gap-0.5 rounded-xl bg-[var(--bg-surface)] p-1"
            >
              {TABS.map((t) => {
                const active = activeTab === t.id;
                return (
                  <button
                    key={t.id}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    onClick={() => setActiveTab(t.id)}
                    className={`relative inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-[11.5px] font-medium transition-colors ${
                      active
                        ? 'font-semibold text-[var(--text-primary)]'
                        : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    {active && (
                      <SlidingTabIndicator
                        layoutId="ai-budget-tab"
                        className="rounded-lg bg-[var(--bg-active)]"
                      />
                    )}
                    <span className="relative z-10 inline-flex items-center gap-1.5">
                      {t.icon}
                      <span className="whitespace-nowrap">{t.label}</span>
                      {t.badge && (
                        <span
                          className={`rounded-full px-1.5 py-0 font-mono text-[9.5px] font-semibold tabular-nums ${
                            t.id === 'limits' && alerts.length > 0
                              ? 'bg-rose-500/18 text-rose-700 dark:text-rose-300'
                              : 'bg-emerald-500/14 text-emerald-700 dark:text-emerald-300'
                          }`}
                        >
                          {t.badge}
                        </span>
                      )}
                    </span>
                  </button>
                );
              })}
            </div>

            <button
              type="button"
              disabled={loading}
              onClick={() => void refreshStatus()}
              title="Làm mới số liệu thực tế từ SQLite"
              aria-label="Làm mới số liệu"
              className="flex h-8 w-8 items-center justify-center rounded-lg bg-[var(--bg-surface)] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-surface-2)] hover:text-[var(--text-primary)] disabled:opacity-50"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="Đóng quản lý hạn mức AI"
              className="flex h-8 w-8 items-center justify-center rounded-lg bg-[var(--bg-surface)] text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-surface-2)] hover:text-[var(--text-primary)]"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          {!settings || !status ? (
            <div className="flex flex-col items-center justify-center py-16 text-xs text-[var(--text-muted)]">
              <Loader2 className="h-5 w-5 animate-spin text-violet-600 dark:text-violet-400" />
              <span className="mt-2.5">Đang nạp thống kê token &amp; hạn mức từ SQLite...</span>
            </div>
          ) : activeTab === 'overview' ? (
            /* ================================================================
             * TAB 1: TỔNG QUAN (Executive Dashboard — Zero Inputs, Pure Clarity)
             * ================================================================ */
            <div className="flex flex-col gap-4">
              {/* Consolidated Alert Banner (if any real limit is exceeded/near) */}
              {alerts.length > 0 && (
                <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-xl bg-rose-500/12 px-3.5 py-2.5 text-xs text-rose-700 dark:text-rose-300">
                  <div className="flex min-w-0 flex-1 items-start gap-2.5">
                    <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                    <div className="min-w-0">
                      <div className="font-semibold">{alerts[0].message}</div>
                      {alerts.length > 1 && (
                        <div className="mt-0.5 text-[11px] opacity-85">
                          +{alerts.length - 1} cảnh báo khác:{' '}
                          {alerts
                            .slice(1)
                            .map((a) => a.message)
                            .join(' · ')}
                        </div>
                      )}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => setActiveTab('limits')}
                    className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-rose-500/18 px-2.5 py-1 text-[11px] font-semibold text-rose-700 transition-colors hover:bg-rose-500/28 dark:text-rose-200"
                  >
                    <span>Chỉnh hạn mức</span>
                    <ArrowRight className="h-3 w-3" />
                  </button>
                </div>
              )}

              {/* Row 1: 3 Balanced Executive KPI Cards (Zero Shadow, Zero Border) */}
              <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
                {/* KPI 1: Monthly Spend / API Equivalent */}
                <div className="flex flex-col justify-between rounded-2xl bg-[var(--bg-surface)] p-4">
                  <div className="flex items-center justify-between gap-2 text-[11.5px] font-medium text-[var(--text-muted)]">
                    <span className="inline-flex items-center gap-1.5">
                      <Coins className="h-3.5 w-3.5 text-violet-700 dark:text-violet-300" />
                      {allSubscription ? 'Quy đổi tháng này' : 'Chi tiêu tháng này'}
                    </span>
                    {monthLimitUsd > 0 ? (
                      <span
                        className={`rounded-full px-2 py-0.5 font-mono text-[10px] font-semibold tabular-nums ${
                          monthExceeded
                            ? 'bg-rose-500/15 text-rose-700 dark:text-rose-300'
                            : monthPct >= 80
                              ? 'bg-amber-500/15 text-amber-800 dark:text-amber-300'
                              : 'bg-emerald-500/14 text-emerald-700 dark:text-emerald-300'
                        }`}
                      >
                        {monthPct}%
                      </span>
                    ) : (
                      <span className="rounded-full bg-[var(--bg-surface-2)] px-2 py-0.5 text-[10px] font-medium text-[var(--text-muted)]">
                        Không trần
                      </span>
                    )}
                  </div>

                  <div className="mt-2.5 flex items-baseline gap-1.5">
                    <span className="font-mono text-2xl font-bold tracking-tight tabular-nums text-[var(--text-primary)]">
                      {formatUsd(monthUsage?.costUsd ?? 0)}
                    </span>
                    <span className="font-mono text-xs text-[var(--text-muted)] tabular-nums">
                      / {monthLimitUsd > 0 ? formatUsd(monthLimitUsd) : '∞'}
                    </span>
                  </div>

                  <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-[11px] text-[var(--text-muted)] tabular-nums">
                    <span>≈ {formatVnd((monthUsage?.costUsd ?? 0) * usdRate)}</span>
                    <span>·</span>
                    <span>{formatCompactTokens(monthFreshTokens)} tok mới</span>
                    {allSubscription && (
                      <span
                        title="Cả Claude & Codex đang ở chế độ Subscription — giá USD/VNĐ chỉ để tham khảo quy đổi theo biểu giá API"
                        className="rounded bg-violet-500/12 px-1.5 py-0 font-sans text-[9.5px] font-medium text-violet-700 dark:text-violet-300"
                      >
                        Sub
                      </span>
                    )}
                  </div>

                  <div className="mt-3 h-1.5 w-full overflow-hidden rounded-full bg-[var(--bg-surface-2)]">
                    <div
                      className={`h-full rounded-full transition-all duration-300 ${
                        monthLimitUsd > 0
                          ? progressTone(monthPct, monthExceeded)
                          : 'bg-violet-500/60'
                      }`}
                      style={{
                        width: `${
                          monthLimitUsd > 0
                            ? Math.min(
                                100,
                                Math.max(monthUsage && monthUsage.costUsd > 0 ? 3 : 0, monthPct)
                              )
                            : 0
                        }%`
                      }}
                    />
                  </div>
                </div>

                {/* KPI 2: Today Fresh Tokens (+ Separate Prompt Cache Read Disclosure) */}
                <div className="flex flex-col justify-between rounded-2xl bg-[var(--bg-surface)] p-4">
                  <div className="flex items-center justify-between gap-2 text-[11.5px] font-medium text-[var(--text-muted)]">
                    <span className="inline-flex items-center gap-1.5">
                      <Gauge className="h-3.5 w-3.5 text-cyan-700 dark:text-cyan-300" />
                      Token mới hôm nay
                    </span>
                    {dailyLimitTok > 0 ? (
                      <span
                        className={`rounded-full px-2 py-0.5 font-mono text-[10px] font-semibold tabular-nums ${
                          dailyExceeded
                            ? 'bg-rose-500/15 text-rose-700 dark:text-rose-300'
                            : dailyPct >= 80
                              ? 'bg-amber-500/15 text-amber-800 dark:text-amber-300'
                              : 'bg-emerald-500/14 text-emerald-700 dark:text-emerald-300'
                        }`}
                      >
                        {dailyPct}%
                      </span>
                    ) : (
                      <span className="rounded-full bg-[var(--bg-surface-2)] px-2 py-0.5 text-[10px] font-medium text-[var(--text-muted)]">
                        Không trần
                      </span>
                    )}
                  </div>

                  <div className="mt-2.5 flex items-baseline gap-1.5">
                    <span className="font-mono text-2xl font-bold tracking-tight tabular-nums text-[var(--text-primary)]">
                      {formatCompactTokens(todayFreshTokens)}
                    </span>
                    <span className="font-mono text-xs text-[var(--text-muted)] tabular-nums">
                      / {dailyLimitTok > 0 ? `${formatCompactTokens(dailyLimitTok)} tok` : '∞'}
                    </span>
                  </div>

                  <div className="mt-1 flex flex-col gap-0.5 font-mono text-[11px] text-[var(--text-muted)] tabular-nums">
                    <span>
                      In {formatCompactTokens(todayUsage?.inputTokens ?? 0)} · Out{' '}
                      {formatCompactTokens(todayUsage?.outputTokens ?? 0)} ·{' '}
                      {formatUsd(todayUsage?.costUsd ?? 0)}
                    </span>
                    {todayCacheReadTokens > 0 && (
                      <span
                        className="text-[10px] text-cyan-700 dark:text-cyan-300"
                        title="Token đọc từ Prompt Cache trên máy chủ Claude/OpenAI (giảm ~90% đơn giá, KHÔNG tính vào trần token mới/ngày)"
                      >
                        + {formatCompactTokens(todayCacheReadTokens)} prompt cache đọc (-90% phí)
                      </span>
                    )}
                  </div>

                  <div className="mt-3 h-1.5 w-full overflow-hidden rounded-full bg-[var(--bg-surface-2)]">
                    <div
                      className={`h-full rounded-full transition-all duration-300 ${
                        dailyLimitTok > 0 ? progressTone(dailyPct, dailyExceeded) : 'bg-cyan-500/60'
                      }`}
                      style={{
                        width: `${
                          dailyLimitTok > 0
                            ? Math.min(100, Math.max(todayFreshTokens > 0 ? 3 : 0, dailyPct))
                            : 0
                        }%`
                      }}
                    />
                  </div>
                </div>

                {/* KPI 3: Savings & Local SQLite Cache */}
                <div className="flex flex-col justify-between rounded-2xl bg-[var(--bg-surface)] p-4">
                  <div className="flex items-center justify-between gap-2 text-[11.5px] font-medium text-[var(--text-muted)]">
                    <span className="inline-flex items-center gap-1.5">
                      <Zap className="h-3.5 w-3.5 text-emerald-700 dark:text-emerald-300" />
                      Tiết kiệm tháng này
                    </span>
                    <button
                      type="button"
                      onClick={() => setActiveTab('accounts')}
                      className="rounded-full bg-emerald-500/14 px-2 py-0.5 font-mono text-[10px] font-semibold text-emerald-700 transition-colors hover:bg-emerald-500/22 dark:text-emerald-300"
                    >
                      {enabledOptCount}/4 tối ưu
                    </button>
                  </div>

                  <div className="mt-2.5 flex items-baseline gap-1.5">
                    <span className="font-mono text-2xl font-bold tracking-tight tabular-nums text-emerald-700 dark:text-emerald-300">
                      {formatCompactTokens(monthUsage?.savedTokens ?? 0)}
                    </span>
                    <span className="font-mono text-xs text-emerald-700/80 tabular-nums dark:text-emerald-300/80">
                      ≈ {formatUsd(monthUsage?.savedCostUsd ?? 0)}
                    </span>
                  </div>

                  <div className="mt-2 flex items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1.5 font-mono text-[11px] text-[var(--text-muted)] tabular-nums">
                      <Database className="h-3 w-3 shrink-0" />
                      <span>
                        {monthUsage?.cacheHits ?? 0} lượt · {cacheStats?.cachedEntries ?? 0} units
                      </span>
                    </span>
                    <button
                      type="button"
                      disabled={clearingCache || (cacheStats?.cachedEntries ?? 0) === 0}
                      onClick={() => void handleClearCache()}
                      className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-[var(--bg-surface-2)] px-2 py-1 text-[10.5px] font-medium text-[var(--text-secondary)] transition-colors hover:bg-rose-500/15 hover:text-rose-700 disabled:cursor-not-allowed disabled:opacity-45 dark:hover:text-rose-300"
                    >
                      {clearingCache ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : (
                        <Trash2 className="h-3 w-3" />
                      )}
                      <span>Xóa Cache</span>
                    </button>
                  </div>
                </div>
              </div>

              {/* Row 2: 2 Clean Account Summary Cards (Read-Only Overview) */}
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <AccountSummaryStrip
                  title="Claude Code CLI"
                  dotClass="bg-orange-500"
                  barClass="bg-orange-500"
                  config={settings.accounts.claude}
                  monthCostUsd={monthUsage?.claudeCostUsd ?? 0}
                  monthFreshTokens={monthUsage?.claudeTokens ?? 0}
                  monthCacheReadTokens={monthUsage?.claudeCacheReadTokens ?? 0}
                  todayFreshTokens={todayUsage?.claudeTokens ?? 0}
                  onConfigure={() => setActiveTab('accounts')}
                />
                <AccountSummaryStrip
                  title="OpenAI Codex CLI"
                  dotClass="bg-sky-500"
                  barClass="bg-sky-500"
                  config={settings.accounts.codex}
                  monthCostUsd={monthUsage?.codexCostUsd ?? 0}
                  monthFreshTokens={monthUsage?.codexTokens ?? 0}
                  monthCacheReadTokens={monthUsage?.codexCacheReadTokens ?? 0}
                  todayFreshTokens={todayUsage?.codexTokens ?? 0}
                  onConfigure={() => setActiveTab('accounts')}
                />
              </div>

              {/* Row 3: Spacious Recent AI Calls Ledger with Provider Filters */}
              <section className="rounded-2xl bg-[var(--bg-surface)] p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <History className="h-4 w-4 text-violet-700 dark:text-violet-300" />
                    <h3 className="text-[13px] font-semibold text-[var(--text-primary)]">
                      Nhật ký gọi AI gần đây
                    </h3>
                    <span className="rounded-full bg-[var(--bg-surface-2)] px-2 py-0.5 font-mono text-[10px] font-medium tabular-nums text-[var(--text-muted)]">
                      {filteredLogs.length}
                      {logFilter !== 'all' ? `/${recentLogs.length}` : ''} bản ghi
                    </span>
                    {monthCacheReadTokens > 0 && (
                      <span
                        className="hidden items-center gap-1 rounded-full bg-cyan-500/12 px-2 py-0.5 font-mono text-[10px] font-medium text-cyan-700 sm:inline-flex dark:text-cyan-300"
                        title="Tổng token đọc từ Prompt Cache trong tháng (giảm ~90% đơn giá, tách khỏi token mới)"
                      >
                        Prompt cache tháng: {formatCompactTokens(monthCacheReadTokens)}
                      </span>
                    )}
                  </div>

                  {recentLogs.length > 0 && (
                    <div className="inline-flex items-center gap-1 rounded-lg bg-[var(--bg-canvas)]/70 p-0.5 text-[10.5px]">
                      {(
                        [
                          ['all', 'Tất cả'],
                          ['claude-cli', 'Claude'],
                          ['codex-cli', 'Codex'],
                          ['cached', 'Cache']
                        ] as const
                      ).map(([id, label]) => (
                        <button
                          key={id}
                          type="button"
                          onClick={() => setLogFilter(id)}
                          className={`rounded-md px-2 py-0.5 font-medium transition-colors ${
                            logFilter === id
                              ? 'bg-[var(--bg-active)] text-[var(--text-primary)]'
                              : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                          }`}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                {filteredLogs.length === 0 ? (
                  <div className="mt-3 flex flex-col items-center justify-center rounded-xl bg-[var(--bg-canvas)]/55 px-4 py-8 text-center">
                    <Sparkles className="h-5 w-5 text-[var(--text-muted)]/65" />
                    <p className="mt-2 text-xs font-medium text-[var(--text-secondary)]">
                      {recentLogs.length === 0
                        ? 'Chưa có lệnh gọi Claude/Codex nào được ghi nhận'
                        : 'Không có bản ghi nào khớp bộ lọc đang chọn'}
                    </p>
                    {recentLogs.length === 0 && (
                      <p className="mt-1 max-w-sm text-[11px] text-[var(--text-muted)]">
                        Chế độ AST Only tốn 0 token. Khi chạy Soi AI trên PR hoặc Unit, chi tiết
                        token mới, prompt cache &amp; giá quy đổi sẽ hiển thị tại đây.
                      </p>
                    )}
                  </div>
                ) : (
                  <div className="mt-3 flex max-h-64 flex-col gap-1.5 overflow-y-auto pr-1">
                    {filteredLogs.map((row) => {
                      const freshTotal = row.inputTokens + row.outputTokens;
                      return (
                        <div
                          key={row.id}
                          className="flex items-center justify-between gap-3 rounded-xl bg-[var(--bg-canvas)]/60 px-3 py-2 text-[11.5px]"
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span
                                className={`h-2 w-2 shrink-0 rounded-full ${
                                  row.provider === 'claude-cli' ? 'bg-orange-500' : 'bg-sky-500'
                                }`}
                              />
                              <span className="truncate font-semibold text-[var(--text-primary)]">
                                {row.repoName}
                              </span>
                              <span className="truncate rounded bg-[var(--bg-surface-2)] px-1.5 py-0 font-mono text-[10px] text-[var(--text-secondary)]">
                                {row.model}
                              </span>
                              {row.cached && (
                                <span className="rounded-full bg-emerald-500/15 px-1.5 py-0 text-[9.5px] font-semibold text-emerald-700 dark:text-emerald-300">
                                  Cache
                                </span>
                              )}
                            </div>
                            <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-[10px] text-[var(--text-muted)] tabular-nums">
                              <span>{formatRelativeTime(row.createdAt)}</span>
                              {!row.cached && (
                                <span>
                                  In {formatCompactTokens(row.inputTokens)} · Out{' '}
                                  {formatCompactTokens(row.outputTokens)}
                                </span>
                              )}
                              {row.cacheReadTokens > 0 && (
                                <span className="text-cyan-700 dark:text-cyan-300">
                                  +{formatCompactTokens(row.cacheReadTokens)} cache đọc
                                </span>
                              )}
                              {row.savedInputTokens > 0 && (
                                <span className="text-emerald-700 dark:text-emerald-300">
                                  Tiết kiệm {formatCompactTokens(row.savedInputTokens)}
                                </span>
                              )}
                            </div>
                          </div>
                          <div className="shrink-0 text-right font-mono tabular-nums">
                            <div className="text-xs font-semibold text-[var(--text-primary)]">
                              {row.cached ? '0 tok' : `${formatCompactTokens(freshTotal)} tok`}
                            </div>
                            <div className="text-[10.5px] text-[var(--text-muted)]">
                              {formatUsd(row.costUsd)}
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>
            </div>
          ) : activeTab === 'limits' ? (
            /* ================================================================
             * TAB 2: HẠN MỨC & BẢO VỆ (Spacious, Full-Width, Zero Clipping)
             * ================================================================ */
            <div className="flex flex-col gap-3">
              {/* Quick Presets */}
              <section className="rounded-2xl bg-[var(--bg-surface)] p-3.5">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-[13px] font-semibold text-[var(--text-primary)]">
                    Gói hạn mức nhanh
                  </h3>
                  <span className="text-[11px] text-[var(--text-muted)]">
                    Đồng bộ cả hạn mức tổng và hạn mức Claude/Codex
                  </span>
                </div>
                <div className="mt-2.5 grid grid-cols-2 gap-2 sm:grid-cols-4">
                  {PRESETS.map((preset) => {
                    const active =
                      settings.monthlyLimitUsd === preset.monthlyLimitUsd &&
                      settings.dailyTokenLimit === preset.dailyTokenLimit &&
                      settings.maxPerRunUsd === preset.maxPerRunUsd;
                    return (
                      <button
                        key={preset.id}
                        type="button"
                        onClick={() =>
                          updateDraft((prev) => ({
                            ...prev,
                            monthlyLimitUsd: preset.monthlyLimitUsd,
                            dailyTokenLimit: preset.dailyTokenLimit,
                            maxPerRunUsd: preset.maxPerRunUsd,
                            accounts: {
                              claude: {
                                ...prev.accounts.claude,
                                monthlyLimitUsd: preset.accountMonthlyUsd,
                                dailyTokenLimit: preset.accountDailyTokens
                              },
                              codex: {
                                ...prev.accounts.codex,
                                monthlyLimitUsd: preset.accountMonthlyUsd,
                                dailyTokenLimit: preset.accountDailyTokens
                              }
                            }
                          }))
                        }
                        className={`flex flex-col items-start rounded-xl px-3 py-2 text-left transition-colors ${
                          active
                            ? 'bg-[var(--bg-active)] text-[var(--text-primary)]'
                            : 'bg-[var(--bg-canvas)]/65 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]'
                        }`}
                      >
                        <div className="flex w-full items-center justify-between gap-1">
                          <span className="text-xs font-semibold text-[var(--text-primary)]">
                            {preset.label}
                          </span>
                          {active && (
                            <Check className="h-3.5 w-3.5 shrink-0 text-violet-700 dark:text-violet-300" />
                          )}
                        </div>
                        <span className="mt-0.5 font-mono text-[10.5px] text-[var(--text-muted)]">
                          {preset.sub}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </section>

              {/* Custom Numeric Caps */}
              <section className="rounded-2xl bg-[var(--bg-surface)] p-3.5">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-[13px] font-semibold text-[var(--text-primary)]">
                    Ngưỡng chi tiêu &amp; Token mới
                  </h3>
                  <span className="font-mono text-[10.5px] text-[var(--text-muted)]">
                    Nhập 0 = không giới hạn
                  </span>
                </div>

                <div className="mt-2.5 grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                  <NumericField
                    label="Hạn mức tháng"
                    unit="USD"
                    hint={
                      settings.monthlyLimitUsd > 0
                        ? `≈ ${formatVnd(settings.monthlyLimitUsd * usdRate)} / tháng`
                        : 'Không giới hạn tháng'
                    }
                    value={settings.monthlyLimitUsd}
                    step="1"
                    onChange={(v) =>
                      updateDraft((prev) => ({ ...prev, monthlyLimitUsd: v }))
                    }
                  />
                  <NumericField
                    label="Hạn mức Token mới / ngày"
                    unit="tok"
                    hint={
                      settings.dailyTokenLimit > 0
                        ? `${formatCompactTokens(settings.dailyTokenLimit)} token mới (In + Out) / ngày`
                        : 'Không giới hạn ngày'
                    }
                    value={settings.dailyTokenLimit}
                    step="25000"
                    integer
                    onChange={(v) =>
                      updateDraft((prev) => ({
                        ...prev,
                        dailyTokenLimit: Math.round(v)
                      }))
                    }
                  />
                  <NumericField
                    label="Trần chi phí / 1 PR"
                    unit="USD"
                    hint={
                      settings.maxPerRunUsd > 0
                        ? `≈ ${formatVnd(settings.maxPerRunUsd * usdRate)} / PR`
                        : 'Không giới hạn mỗi PR'
                    }
                    value={settings.maxPerRunUsd}
                    step="0.1"
                    onChange={(v) => updateDraft((prev) => ({ ...prev, maxPerRunUsd: v }))}
                  />
                  <NumericField
                    label="Tỷ giá quy đổi tham khảo"
                    unit="₫ / $"
                    hint="Chỉ dùng để hiển thị ước tính VNĐ"
                    value={settings.usdToVndRate}
                    min={1000}
                    integer
                    step="500"
                    onChange={(v) =>
                      updateDraft((prev) => ({
                        ...prev,
                        usdToVndRate: Math.max(1000, Math.round(v))
                      }))
                    }
                  />
                </div>

                <div className="mt-2.5 flex items-center gap-2 rounded-xl bg-cyan-500/10 px-3 py-1.5 text-[11px] text-cyan-800 dark:text-cyan-200">
                  <Info className="h-3.5 w-3.5 shrink-0" />
                  <span>
                    <strong>Token mới / ngày</strong> chỉ đếm <strong>Input + Output</strong> — các
                    lượt <strong>Prompt Cache đọc lại</strong> (giảm 90% phí) được tách riêng để
                    không chặn oan Claude/Codex.
                  </span>
                </div>
              </section>

              {/* Full-Width 3-Column Limit Action Selector */}
              <section className="rounded-2xl bg-[var(--bg-surface)] p-3.5">
                <h3 className="text-[13px] font-semibold text-[var(--text-primary)]">
                  Hành động khi chạm hạn mức
                </h3>
                <div className="mt-2.5 grid grid-cols-1 gap-2 sm:grid-cols-3">
                  {LIMIT_ACTIONS.map((opt) => {
                    const selected = settings.onLimitAction === opt.id;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() =>
                          updateDraft((prev) => ({ ...prev, onLimitAction: opt.id }))
                        }
                        className={`flex flex-col justify-between rounded-xl p-2.5 text-left transition-colors ${
                          selected
                            ? 'bg-[var(--bg-active)] text-[var(--text-primary)]'
                            : 'bg-[var(--bg-canvas)]/65 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]'
                        }`}
                      >
                        <div>
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-xs font-semibold text-[var(--text-primary)]">
                              {opt.label}
                            </span>
                            {selected && (
                              <Check className="h-3.5 w-3.5 shrink-0 text-violet-700 dark:text-violet-300" />
                            )}
                          </div>
                          <p className="mt-1 text-[10.5px] leading-snug text-[var(--text-muted)]">
                            {opt.desc}
                          </p>
                        </div>
                        {opt.badge && (
                          <span className="mt-2 self-start rounded-full bg-emerald-500/14 px-2 py-0.5 text-[9.5px] font-semibold text-emerald-700 dark:text-emerald-300">
                            {opt.badge}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              </section>
            </div>
          ) : (
            /* ================================================================
             * TAB 3: TÀI KHOẢN & TỐI ƯU (Progressive Disclosure + 2×2 Switches)
             * ================================================================ */
            <div className="flex flex-col gap-4">
              {/* Per-Account Config Cards Side-by-Side */}
              <section className="rounded-2xl bg-[var(--bg-surface)] p-4">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <ShieldCheck className="h-4 w-4 text-cyan-700 dark:text-cyan-300" />
                    <h3 className="text-[13px] font-semibold text-[var(--text-primary)]">
                      Tài khoản Claude &amp; Codex
                    </h3>
                  </div>
                  <span className="text-[11px] text-[var(--text-muted)]">
                    Đơn giá API chỉ dùng để quy đổi tham khảo khi ở chế độ Subscription
                  </span>
                </div>

                <div className="mt-3 grid grid-cols-1 gap-3 md:grid-cols-2">
                  <AccountQuotaCard
                    account="claude"
                    title="Claude Code CLI"
                    dotClass="bg-orange-500"
                    badgeClass="bg-orange-500/14 text-orange-700 dark:text-orange-300"
                    config={settings.accounts.claude}
                    monthSpentUsd={monthUsage?.claudeCostUsd ?? 0}
                    monthTokens={monthUsage?.claudeTokens ?? 0}
                    onChange={(next) =>
                      updateDraft((prev) => ({
                        ...prev,
                        accounts: { ...prev.accounts, claude: next }
                      }))
                    }
                  />
                  <AccountQuotaCard
                    account="codex"
                    title="OpenAI Codex CLI"
                    dotClass="bg-sky-500"
                    badgeClass="bg-sky-500/14 text-sky-700 dark:text-sky-300"
                    config={settings.accounts.codex}
                    monthSpentUsd={monthUsage?.codexCostUsd ?? 0}
                    monthTokens={monthUsage?.codexTokens ?? 0}
                    onChange={(next) =>
                      updateDraft((prev) => ({
                        ...prev,
                        accounts: { ...prev.accounts, codex: next }
                      }))
                    }
                  />
                </div>
              </section>

              {/* 4 Optimization Toggles in Clean 2×2 Grid */}
              <section className="rounded-2xl bg-[var(--bg-surface)] p-4">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <Sliders className="h-4 w-4 text-emerald-700 dark:text-emerald-300" />
                    <h3 className="text-[13px] font-semibold text-[var(--text-primary)]">
                      Bộ tối ưu giảm 60–85% Token
                    </h3>
                  </div>
                  <span className="rounded-full bg-emerald-500/14 px-2 py-0.5 text-[10.5px] font-semibold text-emerald-700 dark:text-emerald-300">
                    {enabledOptCount}/4 đang bật
                  </span>
                </div>

                <div className="mt-3 grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                  {OPTIMIZATION_ITEMS.map((item) => {
                    const enabled = settings.optimizations[item.key];
                    return (
                      <button
                        key={item.key}
                        type="button"
                        role="switch"
                        aria-checked={enabled}
                        onClick={() =>
                          updateDraft((prev) => ({
                            ...prev,
                            optimizations: {
                              ...prev.optimizations,
                              [item.key]: !prev.optimizations[item.key]
                            }
                          }))
                        }
                        className="flex items-start justify-between gap-3 rounded-xl bg-[var(--bg-canvas)]/60 px-3.5 py-3 text-left transition-colors hover:bg-[var(--bg-hover)]"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="text-xs font-semibold text-[var(--text-primary)]">
                              {item.title}
                            </span>
                            <span className="rounded-full bg-emerald-500/14 px-1.5 py-0.5 font-mono text-[9.5px] font-semibold text-emerald-700 dark:text-emerald-300">
                              {item.savingTag}
                            </span>
                          </div>
                          <p className="mt-1 text-[11px] leading-snug text-[var(--text-muted)]">
                            {item.desc}
                          </p>
                        </div>
                        <span
                          aria-hidden="true"
                          className={`mt-0.5 inline-flex h-5 w-9 shrink-0 items-center rounded-full p-0.5 transition-colors ${
                            enabled ? 'bg-emerald-500' : 'bg-[var(--bg-surface-2)]'
                          }`}
                        >
                          <span
                            className={`h-4 w-4 rounded-full bg-white transition-transform ${
                              enabled ? 'translate-x-4' : 'translate-x-0'
                            }`}
                          />
                        </span>
                      </button>
                    );
                  })}
                </div>
              </section>
            </div>
          )}
        </div>

        {/* Sticky Footer */}
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-3 bg-[var(--bg-elevated)] px-5 py-3">
          <div className="flex items-center gap-2">
            {confirmReset ? (
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => setConfirmReset(false)}
                  className="rounded-lg bg-[var(--bg-surface-2)] px-2.5 py-1.5 text-xs font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                >
                  Hủy
                </button>
                <button
                  type="button"
                  disabled={resetting}
                  onClick={() => void handleResetMonth()}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-rose-500/20 px-3 py-1.5 text-xs font-semibold text-rose-700 transition-colors hover:bg-rose-500/28 dark:text-rose-200"
                >
                  {resetting ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <RotateCcw className="h-3.5 w-3.5" />
                  )}
                  Xác nhận Reset tháng này?
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setConfirmReset(true)}
                className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--bg-surface)] px-3 py-1.5 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-rose-500/14 hover:text-rose-700 dark:hover:text-rose-300"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                Reset bộ đếm tháng
              </button>
            )}

            {isDirty && (
              <span className="rounded-full bg-amber-500/14 px-2.5 py-0.5 text-[11px] font-medium text-amber-800 dark:text-amber-300">
                Có thay đổi chưa lưu
              </span>
            )}
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-xl bg-[var(--bg-surface)] px-3.5 py-1.5 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-surface-2)] hover:text-[var(--text-primary)]"
            >
              Đóng
            </button>
            <button
              type="button"
              disabled={saving || !draft || hasInvalidModel}
              onClick={() => void handleSave()}
              className={`inline-flex items-center gap-1.5 rounded-xl px-4 py-1.5 text-xs font-semibold transition-all disabled:opacity-50 ${
                isDirty
                  ? 'prism-btn-glow'
                  : 'bg-[var(--bg-surface-2)] text-[var(--text-primary)] hover:brightness-105'
              }`}
            >
              {saving ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Save className="h-3.5 w-3.5" />
              )}
              Lưu cấu hình
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

interface AccountSummaryStripProps {
  title: string;
  dotClass: string;
  barClass: string;
  config: AiBudgetSettings['accounts']['claude'];
  monthCostUsd: number;
  monthFreshTokens: number;
  monthCacheReadTokens: number;
  todayFreshTokens: number;
  onConfigure: () => void;
}

const AccountSummaryStrip: React.FC<AccountSummaryStripProps> = ({
  title,
  dotClass,
  barClass,
  config,
  monthCostUsd,
  monthFreshTokens,
  monthCacheReadTokens,
  todayFreshTokens,
  onConfigure
}) => {
  const { pct: dailyPct, exceeded: dailyExceeded } = computeQuotaPercent(
    todayFreshTokens,
    config.dailyTokenLimit
  );

  return (
    <div className="rounded-2xl bg-[var(--bg-surface)] p-3.5">
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className={`h-2 w-2 shrink-0 rounded-full ${dotClass}`} />
          <span className="truncate text-xs font-semibold text-[var(--text-primary)]">{title}</span>
          <span className="shrink-0 rounded-full bg-[var(--bg-surface-2)] px-2 py-0 text-[9.5px] font-medium text-[var(--text-secondary)]">
            {config.billingMode === 'subscription' ? 'Subscription' : 'API'}
          </span>
        </div>
        <button
          type="button"
          onClick={onConfigure}
          className="shrink-0 text-[10.5px] font-medium text-[var(--text-muted)] transition-colors hover:text-[var(--text-primary)]"
        >
          Cấu hình →
        </button>
      </div>

      <div className="mt-2.5 flex items-baseline justify-between gap-2">
        <div className="flex items-baseline gap-1.5 font-mono tabular-nums">
          <span className="text-base font-bold text-[var(--text-primary)]">
            {formatUsd(monthCostUsd)}
          </span>
          <span className="text-[11px] text-[var(--text-muted)]">
            · {formatCompactTokens(monthFreshTokens)} tok mới
          </span>
        </div>
        {config.dailyTokenLimit > 0 && (
          <span
            className={`font-mono text-[10px] font-semibold tabular-nums ${
              dailyExceeded
                ? 'text-rose-700 dark:text-rose-300'
                : 'text-[var(--text-muted)]'
            }`}
          >
            Hôm nay: {formatCompactTokens(todayFreshTokens)}/{formatCompactTokens(config.dailyTokenLimit)}
          </span>
        )}
      </div>

      {monthCacheReadTokens > 0 && (
        <div className="mt-0.5 font-mono text-[10px] text-cyan-700 tabular-nums dark:text-cyan-300">
          + {formatCompactTokens(monthCacheReadTokens)} prompt cache đọc tháng này
        </div>
      )}

      <div className="mt-2.5 h-1.5 w-full overflow-hidden rounded-full bg-[var(--bg-surface-2)]">
        <div
          className={`h-full rounded-full transition-all duration-300 ${
            dailyExceeded ? 'bg-rose-500' : barClass
          }`}
          style={{
            width: `${
              config.dailyTokenLimit > 0
                ? Math.min(100, Math.max(todayFreshTokens > 0 ? 4 : 0, dailyPct))
                : monthFreshTokens > 0
                  ? 18
                  : 0
            }%`
          }}
        />
      </div>
    </div>
  );
};

interface EditableNumberInputProps {
  value: number;
  min?: number;
  step?: string;
  integer?: boolean;
  onChange: (value: number) => void;
  className: string;
}

const EditableNumberInput: React.FC<EditableNumberInputProps> = ({
  value,
  min = 0,
  step = '1',
  integer = false,
  onChange,
  className
}) => {
  const [focused, setFocused] = useState(false);
  const [raw, setRaw] = useState(() => String(Number.isFinite(value) ? value : 0));

  useEffect(() => {
    if (!focused) {
      setRaw(String(Number.isFinite(value) ? value : 0));
    }
  }, [value, focused]);

  const commitValue = (text: string, clampMin: boolean) => {
    const trimmed = text.replace(/,/g, '.').trim();
    if (!trimmed) {
      onChange(clampMin ? min : 0);
      return;
    }
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed)) return;
    const normalized = integer ? Math.round(parsed) : parsed;
    if (clampMin) {
      onChange(Math.max(min, normalized));
    } else if (normalized >= min) {
      onChange(normalized);
    }
  };

  return (
    <input
      type="number"
      min={min}
      step={step}
      value={raw}
      onFocus={() => setFocused(true)}
      onChange={(e) => {
        const nextText = e.target.value;
        setRaw(nextText);
        commitValue(nextText, false);
      }}
      onBlur={() => {
        setFocused(false);
        const trimmed = raw.replace(/,/g, '.').trim();
        const parsed = trimmed === '' ? min : Number(trimmed);
        const finalVal = Number.isFinite(parsed)
          ? Math.max(min, integer ? Math.round(parsed) : parsed)
          : Math.max(min, value);
        onChange(finalVal);
        setRaw(String(finalVal));
      }}
      className={`[appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none ${className}`}
    />
  );
};

interface NumericFieldProps {
  label: string;
  unit: string;
  hint: string;
  value: number;
  min?: number;
  integer?: boolean;
  step?: string;
  onChange: (value: number) => void;
}

const NumericField: React.FC<NumericFieldProps> = ({
  label,
  unit,
  hint,
  value,
  min = 0,
  integer = false,
  step = '1',
  onChange
}) => (
  <label className="flex flex-col gap-1 rounded-xl bg-[var(--bg-canvas)]/60 px-3 py-2.5">
    <span className="text-[11px] font-medium text-[var(--text-secondary)]">{label}</span>
    <div className="flex items-center gap-2 rounded-lg bg-[var(--bg-surface)] px-2.5 py-1.5 focus-within:bg-[var(--bg-surface-2)]">
      <EditableNumberInput
        value={value}
        min={min}
        integer={integer}
        step={step}
        onChange={onChange}
        className="w-full min-w-0 bg-transparent font-mono text-xs font-semibold tabular-nums text-[var(--text-primary)] focus:outline-none"
      />
      <span className="shrink-0 font-mono text-[10px] font-medium text-[var(--text-muted)]">
        {unit}
      </span>
    </div>
    <span className="truncate font-mono text-[10px] text-[var(--text-muted)]">{hint}</span>
  </label>
);

interface AccountQuotaCardProps {
  account: keyof AiBudgetSettings['accounts'];
  title: string;
  dotClass: string;
  badgeClass: string;
  config: AiBudgetSettings['accounts']['claude'];
  monthSpentUsd: number;
  monthTokens: number;
  onChange: (next: AiBudgetSettings['accounts']['claude']) => void;
}

const AccountQuotaCard: React.FC<AccountQuotaCardProps> = ({
  account,
  title,
  dotClass,
  badgeClass,
  config,
  monthSpentUsd,
  monthTokens,
  onChange
}) => {
  const [showRates, setShowRates] = useState(config.billingMode === 'api');
  const model = config.defaultModel ?? '';
  const invalidModel = Boolean(model.trim()) && !isValidAiModelId(model);
  const modelOptionsId = `prism-${account}-models`;

  const setBillingMode = (billingMode: AiAccountBillingMode) => {
    onChange({ ...config, billingMode });
    if (billingMode === 'api') setShowRates(true);
  };

  return (
    <div className="flex flex-col gap-3 rounded-xl bg-[var(--bg-canvas)]/60 p-3.5">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span className={`h-2 w-2 shrink-0 rounded-full ${dotClass}`} />
            <span className="truncate text-xs font-semibold text-[var(--text-primary)]">
              {title}
            </span>
          </div>
          <span
            className={`mt-1 inline-flex rounded-full px-2 py-0.5 font-mono text-[10px] font-medium tabular-nums ${badgeClass}`}
          >
            Tháng này: {formatUsd(monthSpentUsd)} · {formatCompactTokens(monthTokens)} tok mới
          </span>
        </div>

        {/* Subscription vs API Segmented Switch */}
        <div className="inline-flex shrink-0 rounded-lg bg-[var(--bg-surface)] p-0.5 text-[10.5px]">
          <button
            type="button"
            onClick={() => setBillingMode('subscription')}
            className={`rounded-md px-2 py-0.5 font-medium transition-colors ${
              config.billingMode === 'subscription'
                ? 'bg-[var(--bg-active)] text-[var(--text-primary)]'
                : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
            }`}
          >
            Subscription
          </button>
          <button
            type="button"
            onClick={() => setBillingMode('api')}
            className={`rounded-md px-2 py-0.5 font-medium transition-colors ${
              config.billingMode === 'api'
                ? 'bg-[var(--bg-active)] text-[var(--text-primary)]'
                : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
            }`}
          >
            Trả phí API
          </button>
        </div>
      </div>

      <div>
        <label className="flex flex-col gap-1">
          <span className="text-[10.5px] font-medium text-[var(--text-muted)]">Model mặc định</span>
          <input
            type="text"
            aria-label={`Model mặc định ${title}`}
            aria-invalid={invalidModel}
            aria-describedby={`${modelOptionsId}-hint`}
            list={modelOptionsId}
            autoComplete="off"
            spellCheck={false}
            maxLength={MAX_AI_MODEL_LENGTH}
            placeholder="Mặc định CLI"
            value={model}
            onChange={(e) => onChange({ ...config, defaultModel: e.target.value })}
            className="w-full rounded-lg bg-[var(--bg-surface)] px-2.5 py-1.5 font-mono text-xs text-[var(--text-primary)] focus:bg-[var(--bg-surface-2)] focus:outline-none"
          />
          <datalist id={modelOptionsId}>
            {MODEL_SUGGESTIONS[account].map((id) => <option key={id} value={id} />)}
          </datalist>
        </label>
        <div className="mt-1 flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
          <p id={`${modelOptionsId}-hint`} className={`text-[10.5px] ${invalidModel ? 'text-rose-700 dark:text-rose-300' : 'text-[var(--text-muted)]'}`}>
            {invalidModel ? 'Nhập mã model hợp lệ, ví dụ ' + MODEL_SUGGESTIONS[account][0] : 'Chọn gợi ý hoặc nhập mã model của bạn.'}
          </p>
          {model && (
            <button
              type="button"
              onClick={() => onChange({ ...config, defaultModel: '' })}
              className="text-[10.5px] font-medium text-violet-700 hover:underline dark:text-violet-300"
            >
              Dùng mặc định CLI
            </button>
          )}
        </div>
      </div>

      <label className="flex flex-col gap-1">
        <span className="text-[10.5px] font-medium text-[var(--text-muted)]">Gói / Nhãn</span>
        <input
          type="text"
          value={config.planLabel}
          onChange={(e) => onChange({ ...config, planLabel: e.target.value })}
          className="w-full rounded-lg bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs font-medium text-[var(--text-primary)] focus:bg-[var(--bg-surface-2)] focus:outline-none"
        />
      </label>

      <div className="grid grid-cols-2 gap-2.5">
        <label className="flex flex-col gap-1">
          <span className="whitespace-nowrap text-[10.5px] font-medium text-[var(--text-muted)]">
            Trần tháng (USD)
          </span>
          <EditableNumberInput
            step="1"
            value={config.monthlyLimitUsd}
            onChange={(v) => onChange({ ...config, monthlyLimitUsd: v })}
            className="w-full rounded-lg bg-[var(--bg-surface)] px-2.5 py-1.5 font-mono text-xs font-semibold tabular-nums text-[var(--text-primary)] focus:bg-[var(--bg-surface-2)] focus:outline-none"
          />
        </label>
        <label className="flex flex-col gap-1">
          <span className="whitespace-nowrap text-[10.5px] font-medium text-[var(--text-muted)]">
            Token mới / ngày
          </span>
          <EditableNumberInput
            step="25000"
            integer
            value={config.dailyTokenLimit}
            onChange={(v) => onChange({ ...config, dailyTokenLimit: Math.round(v) })}
            className="w-full rounded-lg bg-[var(--bg-surface)] px-2.5 py-1.5 font-mono text-xs font-semibold tabular-nums text-[var(--text-primary)] focus:bg-[var(--bg-surface-2)] focus:outline-none"
          />
        </label>
      </div>

      {/* Progressive disclosure for API per-1M pricing */}
      <div>
        <button
          type="button"
          onClick={() => setShowRates((v) => !v)}
          className="inline-flex items-center gap-1 text-[10.5px] font-medium text-[var(--text-muted)] transition-colors hover:text-[var(--text-primary)]"
        >
          {showRates ? <ChevronUp className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />}
          <span>
            Đơn giá quy đổi (${config.inputPricePer1M} / ${config.outputPricePer1M} per 1M)
          </span>
        </button>

        {showRates && (
          <div className="mt-2 grid grid-cols-2 gap-2.5">
            <label className="flex flex-col gap-1">
              <span className="whitespace-nowrap text-[10px] text-[var(--text-muted)]">
                Input ($/1M tok)
              </span>
              <EditableNumberInput
                step="0.1"
                value={config.inputPricePer1M}
                onChange={(v) => onChange({ ...config, inputPricePer1M: v })}
                className="w-full rounded-lg bg-[var(--bg-surface)] px-2.5 py-1.5 font-mono text-xs font-semibold tabular-nums text-[var(--text-primary)] focus:bg-[var(--bg-surface-2)] focus:outline-none"
              />
            </label>
            <label className="flex flex-col gap-1">
              <span className="whitespace-nowrap text-[10px] text-[var(--text-muted)]">
                Output ($/1M tok)
              </span>
              <EditableNumberInput
                step="0.5"
                value={config.outputPricePer1M}
                onChange={(v) => onChange({ ...config, outputPricePer1M: v })}
                className="w-full rounded-lg bg-[var(--bg-surface)] px-2.5 py-1.5 font-mono text-xs font-semibold tabular-nums text-[var(--text-primary)] focus:bg-[var(--bg-surface-2)] focus:outline-none"
              />
            </label>
          </div>
        )}
      </div>
    </div>
  );
};
