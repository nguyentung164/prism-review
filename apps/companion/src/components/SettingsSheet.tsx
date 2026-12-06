import React, { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Check,
  Coins,
  Laptop,
  Loader2,
  Moon,
  QrCode,
  RefreshCw,
  Shield,
  ShieldCheck,
  Sparkles,
  Sun,
  Wifi,
  X
} from 'lucide-react';
import type { AiBudgetStatusResponse } from '@prism/shared';
import type { CompanionApiClient, CompanionHostProfile } from '../api/companionClient';
import { triggerHaptic } from '../utils/haptics';

export interface SettingsSheetProps {
  isOpen: boolean;
  onClose: () => void;
  theme: 'dark' | 'light';
  onToggleTheme: () => void;
  profile: CompanionHostProfile;
  profiles: CompanionHostProfile[];
  client: CompanionApiClient | null;
  liveConnected: boolean;
  onSelectProfile: (profile: CompanionHostProfile) => void;
  onOpenPairing: () => void;
}

function formatUsd(amount: number): string {
  if (!Number.isFinite(amount) || amount <= 0) return '$0.00';
  if (amount < 0.01) return `$${amount.toFixed(4)}`;
  return `$${amount.toFixed(2)}`;
}

function formatVnd(usd: number, rate: number): string {
  if (!Number.isFinite(usd) || !Number.isFinite(rate) || rate <= 0) return '';
  return `${Math.round(usd * rate).toLocaleString('vi-VN')}đ`;
}

function formatCompactTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '0';
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(2)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}K`;
  return String(Math.round(tokens));
}

function pingQualityMeta(ms: number | null, error: boolean): {
  label: string;
  valueClass: string;
} {
  if (error) {
    return {
      label: 'Không phản hồi',
      valueClass: 'text-rose-600 dark:text-rose-400'
    };
  }
  if (ms === null) {
    return {
      label: 'Chưa đo',
      valueClass: 'text-[var(--text-muted)]'
    };
  }
  if (ms < 40) {
    return {
      label: 'LAN rất nhanh',
      valueClass: 'text-emerald-600 dark:text-emerald-400'
    };
  }
  if (ms < 120) {
    return {
      label: 'Ổn định',
      valueClass: 'text-amber-600 dark:text-amber-400'
    };
  }
  return {
    label: 'Độ trễ cao',
    valueClass: 'text-rose-600 dark:text-rose-400'
  };
}

export const SettingsSheet: React.FC<SettingsSheetProps> = ({
  isOpen,
  onClose,
  theme,
  onToggleTheme,
  profile,
  profiles,
  client,
  liveConnected,
  onSelectProfile,
  onOpenPairing
}) => {
  const [pingMs, setPingMs] = useState<number | null>(null);
  const [pingLoading, setPingLoading] = useState(false);
  const [pingError, setPingError] = useState(false);

  const [budget, setBudget] = useState<AiBudgetStatusResponse | null>(null);
  const [budgetLoading, setBudgetLoading] = useState(false);
  const [budgetError, setBudgetError] = useState<string | null>(null);

  const measurePing = useCallback(async () => {
    if (!client) return;
    setPingLoading(true);
    setPingError(false);
    try {
      const rtt = await client.pingLatency();
      setPingMs(rtt);
    } catch {
      setPingMs(null);
      setPingError(true);
    } finally {
      setPingLoading(false);
    }
  }, [client]);

  const loadBudget = useCallback(async () => {
    if (!client) return;
    setBudgetLoading(true);
    setBudgetError(null);
    try {
      const status = await client.getAiBudget();
      setBudget(status);
    } catch (err) {
      setBudgetError(err instanceof Error ? err.message : 'Không thể tải dữ liệu ngân sách AI.');
    } finally {
      setBudgetLoading(false);
    }
  }, [client]);

  // Refresh diagnostics & AI budget whenever sheet opens or active host changes
  useEffect(() => {
    if (!isOpen || !client) return;
    let active = true;

    setPingLoading(true);
    setPingError(false);
    void client
      .pingLatency()
      .then((rtt) => {
        if (active) setPingMs(rtt);
      })
      .catch(() => {
        if (active) {
          setPingMs(null);
          setPingError(true);
        }
      })
      .finally(() => {
        if (active) setPingLoading(false);
      });

    setBudgetLoading(true);
    setBudgetError(null);
    void client
      .getAiBudget()
      .then((status) => {
        if (active) setBudget(status);
      })
      .catch((err) => {
        if (active) {
          setBudgetError(err instanceof Error ? err.message : 'Không thể tải ngân sách AI.');
        }
      })
      .finally(() => {
        if (active) setBudgetLoading(false);
      });

    return () => {
      active = false;
    };
  }, [isOpen, client, profile.id]);

  // Escape key closes sheet
  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  const pingMeta = pingQualityMeta(pingMs, pingError);

  const monthlyLimitUsd = budget?.settings.monthlyLimitUsd ?? 0;
  const monthCostUsd = budget?.monthUsage.costUsd ?? 0;
  const hasMonthlyCap = monthlyLimitUsd > 0;
  const budgetPct = hasMonthlyCap ? (monthCostUsd / monthlyLimitUsd) * 100 : 0;
  const clampedBarPct = hasMonthlyCap ? Math.min(100, Math.max(monthCostUsd > 0 ? 3 : 0, budgetPct)) : 100;
  const budgetBarClass = !hasMonthlyCap
    ? 'bg-emerald-500/45'
    : budgetPct >= 100
      ? 'bg-rose-500'
      : budgetPct >= 75
        ? 'bg-amber-500'
        : 'bg-emerald-500';
  const activeAlerts = (budget?.alerts ?? []).filter((a) => a.level !== 'ok');

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Cài đặt PrismReview Companion"
      className="fixed inset-0 z-50 flex items-end justify-center md:items-center md:p-6"
    >
      {/* Backdrop */}
      <div
        aria-hidden="true"
        onClick={() => {
          triggerHaptic('light');
          onClose();
        }}
        className="absolute inset-0 bg-black/55 backdrop-blur-sm"
      />

      {/* Sheet Container */}
      <div className="safe-bottom relative z-10 flex max-h-[88dvh] w-full flex-col overflow-hidden rounded-t-3xl bg-[var(--bg-elevated)] shadow-2xl md:max-h-[84dvh] md:max-w-lg md:rounded-3xl">
        {/* Mobile Grabber Pill */}
        <div className="flex justify-center pt-2.5 md:hidden">
          <div className="h-1 w-10 rounded-full bg-[var(--text-muted)]/35" />
        </div>

        {/* Header */}
        <div className="flex items-center justify-between gap-3 px-5 pb-3 pt-3.5">
          <div>
            <h2 className="text-base font-bold text-[var(--text-primary)]">Cài đặt &amp; Máy chủ</h2>
            <p className="text-[11px] text-[var(--text-muted)]">
              Kết nối 2 chiều, giao diện &amp; hạn mức AI trên Desktop
            </p>
          </div>

          <button
            type="button"
            onClick={() => {
              triggerHaptic('light');
              onClose();
            }}
            aria-label="Đóng cài đặt"
            className="flex h-9 w-9 items-center justify-center rounded-xl bg-[var(--bg-surface)] text-[var(--text-secondary)] shadow-[var(--shadow-card)] active:scale-95"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Scrollable Body */}
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain px-4 pb-6 pt-1">
          {/* 1. Connection & Host Status Card */}
          <section className="space-y-3 rounded-2xl bg-[var(--bg-surface)] p-4 shadow-[var(--shadow-card)]">
            <div className="flex items-start justify-between gap-3">
              <div className="flex min-w-0 items-center gap-3">
                <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-violet-500/14 text-violet-600 dark:text-violet-300">
                  <Laptop className="h-5 w-5" />
                </div>
                <div className="min-w-0">
                  <div className="truncate text-sm font-bold text-[var(--text-primary)]">
                    {profile.hostName}
                  </div>
                  <div className="truncate font-mono text-[11px] text-[var(--text-muted)]">
                    {profile.hostUrl}
                  </div>
                </div>
              </div>

              <span
                className={`inline-flex shrink-0 items-center gap-1 rounded-lg px-2 py-1 text-[10.5px] font-bold ${
                  profile.permissionMode === 'full'
                    ? 'bg-emerald-500/14 text-emerald-700 dark:text-emerald-300'
                    : 'bg-amber-500/14 text-amber-700 dark:text-amber-300'
                }`}
              >
                {profile.permissionMode === 'full' ? (
                  <ShieldCheck className="h-3 w-3" />
                ) : (
                  <Shield className="h-3 w-3" />
                )}
                <span>{profile.permissionMode === 'full' ? 'Full Control' : 'Triage-Only'}</span>
              </span>
            </div>

            {/* Live 2-Way SSE Status */}
            <div className="flex items-center justify-between gap-2 rounded-xl bg-[var(--bg-surface-2)]/70 px-3 py-2.5">
              <div className="flex items-center gap-2">
                <span
                  className={`h-2.5 w-2.5 shrink-0 rounded-full ${
                    liveConnected ? 'bg-emerald-500' : 'animate-pulse bg-amber-500'
                  }`}
                />
                <span className="text-xs font-medium text-[var(--text-primary)]">
                  {liveConnected
                    ? 'Đồng bộ 2 chiều: Đang hoạt động'
                    : 'Đồng bộ 2 chiều: Đang kết nối lại...'}
                </span>
              </div>
              <Wifi
                className={`h-3.5 w-3.5 shrink-0 ${
                  liveConnected
                    ? 'text-emerald-600 dark:text-emerald-400'
                    : 'text-amber-600 dark:text-amber-400'
                }`}
              />
            </div>

            {/* Live LAN / Tailscale Ping RTT */}
            <div className="flex items-center justify-between gap-2 rounded-xl bg-[var(--bg-surface-2)]/70 px-3 py-2.5">
              <div className="flex items-center gap-2.5">
                <Activity className="h-4 w-4 shrink-0 text-[var(--text-muted)]" />
                <div>
                  <div className="text-xs font-medium text-[var(--text-primary)]">
                    Độ trễ LAN / Tailscale
                  </div>
                  <div className="flex items-center gap-1.5 text-[11px]">
                    <span className={`font-mono font-bold ${pingMeta.valueClass}`}>
                      {pingLoading
                        ? 'Đang đo...'
                        : pingMs !== null
                          ? `${pingMs} ms`
                          : '-- ms'}
                    </span>
                    <span className="text-[var(--text-muted)]">· {pingMeta.label}</span>
                  </div>
                </div>
              </div>

              <button
                type="button"
                disabled={pingLoading || !client}
                onClick={() => {
                  triggerHaptic('light');
                  void measurePing();
                }}
                className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-[var(--bg-surface)] px-2.5 text-[11px] font-semibold text-[var(--text-secondary)] shadow-sm active:scale-95 disabled:opacity-50"
              >
                <RefreshCw className={`h-3 w-3 ${pingLoading ? 'animate-spin' : ''}`} />
                <span>Đo lại</span>
              </button>
            </div>
          </section>

          {/* 2. Appearance Section */}
          <section className="space-y-2.5 rounded-2xl bg-[var(--bg-surface)] p-4 shadow-[var(--shadow-card)]">
            <div className="text-xs font-semibold uppercase tracking-wider text-[var(--text-muted)]">
              Giao diện
            </div>

            <div className="grid grid-cols-2 gap-1.5 rounded-xl bg-[var(--bg-elevated)] p-1">
              <button
                type="button"
                onClick={() => {
                  if (theme !== 'dark') {
                    triggerHaptic('selection');
                    onToggleTheme();
                  }
                }}
                className={`flex h-10 items-center justify-center gap-2 rounded-lg px-3 text-xs font-semibold transition-all ${
                  theme === 'dark'
                    ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-sm'
                    : 'text-[var(--text-muted)] hover:text-[var(--text-secondary)]'
                }`}
              >
                <Moon className="h-3.5 w-3.5" />
                <span>Obsidian Dark</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  if (theme !== 'light') {
                    triggerHaptic('selection');
                    onToggleTheme();
                  }
                }}
                className={`flex h-10 items-center justify-center gap-2 rounded-lg px-3 text-xs font-semibold transition-all ${
                  theme === 'light'
                    ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-sm'
                    : 'text-[var(--text-muted)] hover:text-[var(--text-secondary)]'
                }`}
              >
                <Sun className="h-3.5 w-3.5" />
                <span>Apple Porcelain</span>
              </button>
            </div>
          </section>

          {/* 3. AI Budget & Token Usage Dashboard */}
          <section className="space-y-3 rounded-2xl bg-[var(--bg-surface)] p-4 shadow-[var(--shadow-card)]">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <div className="flex h-8 w-8 items-center justify-center rounded-xl bg-amber-500/14 text-amber-600 dark:text-amber-400">
                  <Coins className="h-4 w-4" />
                </div>
                <div>
                  <div className="text-xs font-bold text-[var(--text-primary)]">
                    Ngân sách AI &amp; Token
                  </div>
                  <div className="text-[11px] text-[var(--text-muted)]">
                    {budget ? `Kỳ tháng ${budget.period.monthKey}` : 'Thống kê từ máy chủ Desktop'}
                  </div>
                </div>
              </div>

              <button
                type="button"
                disabled={budgetLoading || !client}
                onClick={() => {
                  triggerHaptic('light');
                  void loadBudget();
                }}
                aria-label="Làm mới ngân sách AI"
                className="flex h-8 w-8 items-center justify-center rounded-xl bg-[var(--bg-surface-2)] text-[var(--text-secondary)] active:scale-95 disabled:opacity-50"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${budgetLoading ? 'animate-spin' : ''}`} />
              </button>
            </div>

            {budgetLoading && !budget ? (
              <div className="flex items-center justify-center gap-2 py-6 text-xs text-[var(--text-muted)]">
                <Loader2 className="h-4 w-4 animate-spin text-violet-500" />
                <span>Đang tải thống kê AI...</span>
              </div>
            ) : budgetError && !budget ? (
              <div className="rounded-xl bg-[var(--bg-surface-2)]/70 p-3 text-center text-xs text-[var(--text-muted)]">
                {budgetError}
              </div>
            ) : budget ? (
              <div className="space-y-3">
                {/* Monthly Spend vs Cap */}
                <div className="space-y-2">
                  <div className="flex items-baseline justify-between gap-2">
                    <div className="flex items-baseline gap-2">
                      <span className="font-mono text-xl font-bold text-[var(--text-primary)]">
                        {formatUsd(monthCostUsd)}
                      </span>
                      {budget.settings.usdToVndRate > 0 && monthCostUsd > 0 && (
                        <span className="font-mono text-[11px] text-[var(--text-muted)]">
                          ≈ {formatVnd(monthCostUsd, budget.settings.usdToVndRate)}
                        </span>
                      )}
                    </div>
                    <span className="font-mono text-xs font-semibold text-[var(--text-secondary)]">
                      {hasMonthlyCap
                        ? `/ ${formatUsd(monthlyLimitUsd)} (${Math.round(budgetPct)}%)`
                        : 'Không giới hạn'}
                    </span>
                  </div>

                  {/* Smooth Progress Bar */}
                  <div className="h-2.5 w-full overflow-hidden rounded-full bg-[var(--bg-surface-2)]">
                    <div
                      className={`h-full rounded-full transition-all duration-300 ${budgetBarClass}`}
                      style={{ width: `${clampedBarPct}%` }}
                    />
                  </div>
                </div>

                {/* Input / Output Token Summary */}
                <div className="grid grid-cols-2 gap-2">
                  <div className="rounded-xl bg-[var(--bg-surface-2)]/70 p-3">
                    <div className="text-[10.5px] font-medium text-[var(--text-muted)]">
                      Input Tokens
                    </div>
                    <div className="mt-0.5 font-mono text-sm font-bold text-[var(--text-primary)]">
                      {formatCompactTokens(budget.monthUsage.inputTokens)}
                    </div>
                  </div>
                  <div className="rounded-xl bg-[var(--bg-surface-2)]/70 p-3">
                    <div className="text-[10.5px] font-medium text-[var(--text-muted)]">
                      Output Tokens
                    </div>
                    <div className="mt-0.5 font-mono text-sm font-bold text-[var(--text-primary)]">
                      {formatCompactTokens(budget.monthUsage.outputTokens)}
                    </div>
                  </div>
                </div>

                {/* Claude vs Codex Breakdown */}
                <div className="grid grid-cols-2 gap-2">
                  <div className="rounded-xl bg-violet-500/10 p-3">
                    <div className="flex items-center justify-between gap-1">
                      <span className="inline-flex items-center gap-1 text-[11px] font-bold text-violet-700 dark:text-violet-300">
                        <Sparkles className="h-3 w-3" />
                        Claude
                      </span>
                      <span className="truncate font-mono text-[10px] text-[var(--text-muted)]">
                        {budget.settings.accounts.claude.planLabel || 'CLI'}
                      </span>
                    </div>
                    <div className="mt-1 font-mono text-sm font-bold text-[var(--text-primary)]">
                      {formatUsd(budget.monthUsage.claudeCostUsd)}
                    </div>
                    <div className="font-mono text-[10.5px] text-[var(--text-muted)]">
                      {formatCompactTokens(budget.monthUsage.claudeTokens)} tok
                    </div>
                  </div>

                  <div className="rounded-xl bg-emerald-500/10 p-3">
                    <div className="flex items-center justify-between gap-1">
                      <span className="text-[11px] font-bold text-emerald-700 dark:text-emerald-300">
                        Codex
                      </span>
                      <span className="truncate font-mono text-[10px] text-[var(--text-muted)]">
                        {budget.settings.accounts.codex.planLabel || 'CLI'}
                      </span>
                    </div>
                    <div className="mt-1 font-mono text-sm font-bold text-[var(--text-primary)]">
                      {formatUsd(budget.monthUsage.codexCostUsd)}
                    </div>
                    <div className="font-mono text-[10.5px] text-[var(--text-muted)]">
                      {formatCompactTokens(budget.monthUsage.codexTokens)} tok
                    </div>
                  </div>
                </div>

                {/* Today & Cache Savings Sub-strip */}
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-[var(--bg-surface-2)]/55 px-3 py-2 text-[11px]">
                  <span className="text-[var(--text-secondary)]">
                    Hôm nay:{' '}
                    <strong className="font-mono text-[var(--text-primary)]">
                      {formatCompactTokens(budget.todayUsage.totalTokens)} tok
                    </strong>
                  </span>
                  {(budget.monthUsage.savedCostUsd > 0 || budget.monthUsage.cacheHits > 0) && (
                    <span className="font-semibold text-emerald-700 dark:text-emerald-300">
                      Tiết kiệm cache: {formatUsd(budget.monthUsage.savedCostUsd)} (
                      {budget.monthUsage.cacheHits} hit)
                    </span>
                  )}
                </div>

                {/* Active Budget Alerts */}
                {activeAlerts.length > 0 && (
                  <div className="space-y-1.5">
                    {activeAlerts.map((alert, idx) => (
                      <div
                        key={`${alert.scope}-${idx}`}
                        className={`flex items-start gap-2 rounded-xl px-3 py-2 text-[11px] font-medium ${
                          alert.level === 'exceeded'
                            ? 'bg-rose-500/14 text-rose-700 dark:text-rose-300'
                            : 'bg-amber-500/14 text-amber-700 dark:text-amber-300'
                        }`}
                      >
                        <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                        <span>{alert.message}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ) : null}
          </section>

          {/* 4. Saved Desktop Hosts Switcher */}
          <section className="space-y-2.5 rounded-2xl bg-[var(--bg-surface)] p-4 shadow-[var(--shadow-card)]">
            <div className="flex items-center justify-between">
              <div className="text-xs font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                Máy chủ Desktop đã lưu ({profiles.length})
              </div>
            </div>

            <div className="space-y-2">
              {profiles.map((host) => {
                const isActive = host.id === profile.id;
                return (
                  <button
                    key={host.id}
                    type="button"
                    onClick={() => {
                      triggerHaptic('selection');
                      if (!isActive) {
                        onSelectProfile(host);
                      }
                      onClose();
                    }}
                    className={`flex w-full items-center justify-between gap-3 rounded-xl p-3 text-left transition-colors active:scale-[0.99] ${
                      isActive
                        ? 'bg-violet-500/14'
                        : 'bg-[var(--bg-surface-2)]/65 hover:bg-[var(--bg-surface-2)]'
                    }`}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="truncate text-xs font-bold text-[var(--text-primary)]">
                          {host.hostName}
                        </span>
                        <span
                          className={`shrink-0 rounded-md px-1.5 py-0.5 text-[10px] font-semibold ${
                            host.permissionMode === 'full'
                              ? 'bg-emerald-500/14 text-emerald-700 dark:text-emerald-300'
                              : 'bg-[var(--bg-surface)] text-[var(--text-muted)]'
                          }`}
                        >
                          {host.permissionMode === 'full' ? 'Full' : 'Triage'}
                        </span>
                      </div>
                      <div className="mt-0.5 truncate font-mono text-[10.5px] text-[var(--text-muted)]">
                        {host.hostUrl}
                      </div>
                    </div>

                    {isActive ? (
                      <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-violet-600 text-white">
                        <Check className="h-3.5 w-3.5" />
                      </span>
                    ) : (
                      <span className="shrink-0 text-[11px] font-semibold text-violet-600 dark:text-violet-300">
                        Chuyển
                      </span>
                    )}
                  </button>
                );
              })}
            </div>

            <button
              type="button"
              onClick={() => {
                triggerHaptic('medium');
                onClose();
                onOpenPairing();
              }}
              className="mt-1 inline-flex h-11 w-full items-center justify-center gap-2 rounded-xl bg-violet-600 px-4 text-xs font-semibold text-white shadow-sm active:scale-[0.98] hover:bg-violet-500"
            >
              <QrCode className="h-4 w-4" />
              <span>Ghép đôi máy tính khác (QR)</span>
            </button>
          </section>
        </div>
      </div>
    </div>
  );
};
