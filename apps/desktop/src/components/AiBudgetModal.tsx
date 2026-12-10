import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  Coins,
  Database,
  Gauge,
  History,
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
import type {
  AiAccountBillingMode,
  AiBudgetLimitAction,
  AiBudgetSettings,
  AiBudgetStatusResponse
} from '@prism/shared';
import { apiClient } from '../api/client';
import {
  formatCompactTokens,
  formatRelativeTime,
  formatUsd,
  formatVnd
} from '../utils/format';

interface AiBudgetModalProps {
  open: boolean;
  initialStatus: AiBudgetStatusResponse | null;
  onClose: () => void;
  onStatusChange: (status: AiBudgetStatusResponse) => void;
  onNotify: (kind: 'success' | 'error' | 'info', title: string, description?: string) => void;
}

const PRESETS: Array<{
  id: string;
  label: string;
  monthlyLimitUsd: number;
  dailyTokenLimit: number;
  maxPerRunUsd: number;
}> = [
  { id: 'lean', label: 'Tiết kiệm $10', monthlyLimitUsd: 10, dailyTokenLimit: 150_000, maxPerRunUsd: 0.4 },
  { id: 'standard', label: 'Tiêu chuẩn $25', monthlyLimitUsd: 25, dailyTokenLimit: 300_000, maxPerRunUsd: 1.0 },
  { id: 'team', label: 'Team $100', monthlyLimitUsd: 100, dailyTokenLimit: 1_200_000, maxPerRunUsd: 3.0 },
  { id: 'unlimited', label: 'Không giới hạn', monthlyLimitUsd: 0, dailyTokenLimit: 0, maxPerRunUsd: 0 }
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
    desc: 'Giữ nguyên kết quả AST + Repo DNA (0 token), không làm gián đoạn review.',
    badge: 'Khuyên dùng'
  },
  {
    id: 'warn',
    label: 'Chỉ cảnh báo',
    desc: 'Hiển thị cảnh báo vượt ngưỡng nhưng vẫn cho phép tiếp tục gọi AI.'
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
    desc: 'Truyền --tools "" --strict-mcp-config --setting-sources "" khi gọi Claude/Codex review.',
    savingTag: '-14K tok/batch'
  },
  {
    key: 'unitDiffCache',
    title: 'SQLite Diff-Hash Cache theo Unit',
    desc: 'Lưu kết quả AI theo mã băm diff từng Unit — quét lại PR tốn 0 token cho phần không đổi.',
    savingTag: '0 tok khi re-scan'
  },
  {
    key: 'stripSemanticNoise',
    title: 'Lọc Format-Only & Moved Code',
    desc: 'Tự bỏ qua hunk chỉ đổi khoảng trắng/format và thu gọn block di chuyển trước khi gửi AI.',
    savingTag: '-15% đến -30%'
  },
  {
    key: 'tieredEffort',
    title: 'Hạ Effort & Ngữ cảnh nhóm Medium',
    desc: 'Dùng --effort low & rút gọn DNA/Guidelines cho nhóm rủi ro thấp; giữ sâu cho Critical/High.',
    savingTag: '-25% thời gian & tok'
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
  initialStatus,
  onClose,
  onStatusChange,
  onNotify
}) => {
  const [status, setStatus] = useState<AiBudgetStatusResponse | null>(initialStatus);
  const [draft, setDraft] = useState<AiBudgetSettings | null>(initialStatus?.settings ?? null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [clearingCache, setClearingCache] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);
  const [hasMoreBelow, setHasMoreBelow] = useState(false);
  const draftTouchedRef = useRef(false);
  const bodyScrollRef = useRef<HTMLDivElement | null>(null);

  const syncScrollAffordance = useCallback(() => {
    const el = bodyScrollRef.current;
    if (!el) {
      setHasMoreBelow(false);
      return;
    }
    const remaining = el.scrollHeight - el.scrollTop - el.clientHeight;
    setHasMoreBelow(remaining > 12);
  }, []);

  const refreshStatus = useCallback(
    async (opts?: { forceSyncDraft?: boolean }) => {
      setLoading(true);
      try {
        const fresh = await apiClient.getAiBudgetStatus();
        setStatus(fresh);
        if (opts?.forceSyncDraft || !draftTouchedRef.current) {
          setDraft((prev) => (opts?.forceSyncDraft || !prev || !draftTouchedRef.current ? fresh.settings : prev));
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
    if (initialStatus) {
      setStatus(initialStatus);
      setDraft(initialStatus.settings);
    }
    void refreshStatus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  useEffect(() => {
    if (!confirmReset) return;
    const t = window.setTimeout(() => setConfirmReset(false), 4500);
    return () => window.clearTimeout(t);
  }, [confirmReset]);

  useEffect(() => {
    if (!open) return;
    const raf = window.requestAnimationFrame(syncScrollAffordance);
    window.addEventListener('resize', syncScrollAffordance);
    return () => {
      window.cancelAnimationFrame(raf);
      window.removeEventListener('resize', syncScrollAffordance);
    };
  }, [open, status, draft, syncScrollAffordance]);

  const isDirty = useMemo(() => {
    if (!status || !draft) return false;
    return JSON.stringify(status.settings) !== JSON.stringify(draft);
  }, [status, draft]);

  if (!open) return null;

  const settings = draft ?? status?.settings;
  const usdRate = settings?.usdToVndRate ?? 25_500;
  const monthUsage = status?.monthUsage;
  const todayUsage = status?.todayUsage;
  const cacheStats = status?.cacheStats;
  const alerts = status?.alerts ?? [];
  const recentLogs = status?.recentLogs ?? [];

  const monthLimitUsd = settings?.monthlyLimitUsd ?? 0;
  const { pct: monthPct, exceeded: monthExceeded } = computeQuotaPercent(
    monthUsage?.costUsd ?? 0,
    monthLimitUsd
  );

  const dailyLimitTok = settings?.dailyTokenLimit ?? 0;
  const { pct: dailyPct, exceeded: dailyExceeded } = computeQuotaPercent(
    todayUsage?.totalTokens ?? 0,
    dailyLimitTok
  );

  const totalProviderTokens =
    (monthUsage?.claudeTokens ?? 0) + (monthUsage?.codexTokens ?? 0);
  const claudeSharePct =
    totalProviderTokens > 0
      ? Math.round(((monthUsage?.claudeTokens ?? 0) / totalProviderTokens) * 100)
      : 50;

  const updateDraft = (updater: (prev: AiBudgetSettings) => AiBudgetSettings) => {
    draftTouchedRef.current = true;
    setDraft((prev) => (prev ? updater(prev) : prev));
  };

  const handleSave = async () => {
    if (!draft) return;
    setSaving(true);
    try {
      const updated = await apiClient.updateAiBudgetSettings(draft);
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

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4 backdrop-blur-sm"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Quản lý Hạn mức và Chi phí AI"
        className="prism-modal animate-fade-slide-up flex max-h-[88vh] w-full max-w-5xl flex-col overflow-hidden rounded-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex shrink-0 items-center justify-between gap-3 bg-[var(--bg-elevated)] px-5 py-3.5">
          <div className="flex min-w-0 items-center gap-3">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-violet-500/20 via-indigo-500/18 to-cyan-500/20 text-violet-700 dark:text-violet-300">
              <Wallet className="h-4.5 w-4.5" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <h2 className="truncate text-[15px] font-semibold tracking-tight text-[var(--text-primary)]">
                  Quản lý Hạn mức &amp; Chi phí AI
                </h2>
                {status?.period && (
                  <span className="rounded-full bg-[var(--bg-surface-2)] px-2 py-0.5 font-mono text-[10px] font-medium text-[var(--text-secondary)]">
                    Tháng {status.period.monthKey}
                  </span>
                )}
              </div>
              <p className="mt-0.5 truncate text-[11.5px] text-[var(--text-muted)]">
                Theo dõi token thực tế, quy đổi USD/VNĐ, giới hạn tài khoản Claude/Codex &amp; bật 4 lớp tối ưu tiết kiệm 60–85% token.
              </p>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              disabled={loading}
              onClick={() => void refreshStatus()}
              title="Làm mới số liệu thực tế từ SQLite"
              className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-[var(--bg-surface)] px-2.5 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-surface-2)] hover:text-[var(--text-primary)] disabled:opacity-50"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
              <span className="hidden sm:inline">Làm mới</span>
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
        <div className="relative flex min-h-0 flex-1 flex-col">
          <div
            ref={bodyScrollRef}
            onScroll={syncScrollAffordance}
            className="min-h-0 flex-1 overflow-y-auto px-5 pb-14 pt-4"
          >
            {!settings || !status ? (
            <div className="flex flex-col items-center justify-center py-16 text-xs text-[var(--text-muted)]">
              <Loader2 className="h-5 w-5 animate-spin text-violet-600 dark:text-violet-400" />
              <span className="mt-2.5">Đang nạp thống kê token &amp; hạn mức từ SQLite...</span>
            </div>
          ) : (
            <div className="flex flex-col gap-4">
              {/* Active Budget Alerts */}
              {alerts.length > 0 && (
                <div className="flex flex-col gap-1.5">
                  {alerts.map((alert, idx) => (
                    <div
                      key={`${alert.scope}-${idx}`}
                      className={`flex items-center gap-2.5 rounded-xl px-3.5 py-2 text-xs font-medium ${
                        alert.level === 'exceeded'
                          ? 'bg-rose-500/14 text-rose-700 dark:text-rose-300'
                          : 'bg-amber-500/14 text-amber-800 dark:text-amber-300'
                      }`}
                    >
                      <AlertTriangle className="h-4 w-4 shrink-0" />
                      <span>{alert.message}</span>
                    </div>
                  ))}
                </div>
              )}

              {/* Row 1: 4 Executive KPI Cards */}
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
                {/* KPI 1: Monthly Spend */}
                <div className="rounded-2xl bg-[var(--bg-surface)] p-3.5 shadow-[var(--shadow-card)]">
                  <div className="flex items-center justify-between text-[11px] font-medium text-[var(--text-muted)]">
                    <span className="inline-flex items-center gap-1.5">
                      <Coins className="h-3.5 w-3.5 text-violet-700 dark:text-violet-300" />
                      Chi tiêu tháng này
                    </span>
                    {monthLimitUsd > 0 && (
                      <span
                        className={`rounded-full px-1.5 py-0.5 font-mono text-[10px] font-semibold tabular-nums ${
                          monthExceeded
                            ? 'bg-rose-500/15 text-rose-700 dark:text-rose-300'
                            : monthPct >= 80
                              ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                              : 'bg-emerald-500/14 text-emerald-700 dark:text-emerald-300'
                        }`}
                      >
                        {monthPct}%
                      </span>
                    )}
                  </div>
                  <div className="mt-2 flex items-baseline gap-1.5">
                    <span className="font-mono text-xl font-bold tabular-nums text-[var(--text-primary)]">
                      {formatUsd(monthUsage?.costUsd ?? 0)}
                    </span>
                    <span className="font-mono text-[11px] text-[var(--text-muted)] tabular-nums">
                      / {monthLimitUsd > 0 ? formatUsd(monthLimitUsd) : '∞'}
                    </span>
                  </div>
                  <div className="mt-0.5 font-mono text-[10.5px] text-[var(--text-muted)] tabular-nums">
                    ≈ {formatVnd((monthUsage?.costUsd ?? 0) * usdRate)} ·{' '}
                    {formatCompactTokens(monthUsage?.totalTokens ?? 0)} tok
                  </div>
                  <div className="mt-2.5 h-1.5 w-full overflow-hidden rounded-full bg-[var(--bg-surface-2)]">
                    <div
                      className={`h-full rounded-full transition-all duration-300 ${
                        monthLimitUsd > 0 ? progressTone(monthPct, monthExceeded) : 'bg-violet-500/60'
                      }`}
                      style={{
                        width: `${
                          monthLimitUsd > 0
                            ? Math.min(100, Math.max(monthUsage && monthUsage.costUsd > 0 ? 3 : 0, monthPct))
                            : 0
                        }%`
                      }}
                    />
                  </div>
                </div>

                {/* KPI 2: Today Tokens */}
                <div className="rounded-2xl bg-[var(--bg-surface)] p-3.5 shadow-[var(--shadow-card)]">
                  <div className="flex items-center justify-between text-[11px] font-medium text-[var(--text-muted)]">
                    <span className="inline-flex items-center gap-1.5">
                      <Gauge className="h-3.5 w-3.5 text-cyan-700 dark:text-cyan-300" />
                      Token hôm nay
                    </span>
                    {dailyLimitTok > 0 && (
                      <span
                        className={`rounded-full px-1.5 py-0.5 font-mono text-[10px] font-semibold tabular-nums ${
                          dailyExceeded
                            ? 'bg-rose-500/15 text-rose-700 dark:text-rose-300'
                            : dailyPct >= 80
                              ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                              : 'bg-[var(--bg-surface-2)] text-[var(--text-secondary)]'
                        }`}
                      >
                        {dailyPct}%
                      </span>
                    )}
                  </div>
                  <div className="mt-2 flex items-baseline gap-1.5">
                    <span className="font-mono text-xl font-bold tabular-nums text-[var(--text-primary)]">
                      {formatCompactTokens(todayUsage?.totalTokens ?? 0)}
                    </span>
                    <span className="font-mono text-[11px] text-[var(--text-muted)] tabular-nums">
                      / {dailyLimitTok > 0 ? `${formatCompactTokens(dailyLimitTok)} tok` : '∞'}
                    </span>
                  </div>
                  <div className="mt-0.5 font-mono text-[10.5px] text-[var(--text-muted)] tabular-nums">
                    In {formatCompactTokens(todayUsage?.inputTokens ?? 0)} · Out{' '}
                    {formatCompactTokens(todayUsage?.outputTokens ?? 0)} ·{' '}
                    {formatUsd(todayUsage?.costUsd ?? 0)}
                  </div>
                  <div className="mt-2.5 h-1.5 w-full overflow-hidden rounded-full bg-[var(--bg-surface-2)]">
                    <div
                      className={`h-full rounded-full transition-all duration-300 ${
                        dailyLimitTok > 0 ? progressTone(dailyPct, dailyExceeded) : 'bg-cyan-500/60'
                      }`}
                      style={{
                        width: `${
                          dailyLimitTok > 0
                            ? Math.min(100, Math.max(todayUsage && todayUsage.totalTokens > 0 ? 3 : 0, dailyPct))
                            : 0
                        }%`
                      }}
                    />
                  </div>
                </div>

                {/* KPI 3: Savings & SQLite Cache */}
                <div className="rounded-2xl bg-[var(--bg-surface)] p-3.5 shadow-[var(--shadow-card)]">
                  <div className="flex items-center justify-between gap-1.5 text-[11px] font-medium text-[var(--text-muted)]">
                    <span className="inline-flex min-w-0 items-center gap-1.5 whitespace-nowrap">
                      <Zap className="h-3.5 w-3.5 shrink-0 text-emerald-700 dark:text-emerald-300" />
                      <span className="truncate">Tiết kiệm tháng này</span>
                    </span>
                    <span className="shrink-0 whitespace-nowrap rounded-full bg-emerald-500/14 px-1.5 py-0.5 font-mono text-[10px] font-semibold tabular-nums text-emerald-700 dark:text-emerald-300">
                      {monthUsage?.cacheHits ?? 0} cache
                    </span>
                  </div>
                  <div className="mt-2 flex items-baseline gap-1.5">
                    <span className="font-mono text-xl font-bold tabular-nums text-emerald-700 dark:text-emerald-300">
                      {formatCompactTokens(monthUsage?.savedTokens ?? 0)}
                    </span>
                    <span className="font-mono text-[11px] text-emerald-700/80 tabular-nums dark:text-emerald-300/80">
                      ≈ {formatUsd(monthUsage?.savedCostUsd ?? 0)}
                    </span>
                  </div>
                  <div className="mt-1.5 flex items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1 font-mono text-[10.5px] text-[var(--text-muted)] tabular-nums">
                      <Database className="h-3 w-3" />
                      Cache: {cacheStats?.cachedEntries ?? 0} units
                    </span>
                    <button
                      type="button"
                      disabled={clearingCache || (cacheStats?.cachedEntries ?? 0) === 0}
                      onClick={() => void handleClearCache()}
                      className="inline-flex items-center gap-1 rounded-md bg-[var(--bg-surface-2)] px-2 py-0.5 text-[10px] font-medium text-[var(--text-secondary)] transition-colors hover:bg-rose-500/15 hover:text-rose-700 disabled:cursor-not-allowed disabled:opacity-45 dark:hover:text-rose-300"
                    >
                      {clearingCache ? (
                        <Loader2 className="h-2.5 w-2.5 animate-spin" />
                      ) : (
                        <Trash2 className="h-2.5 w-2.5" />
                      )}
                      Xóa Cache
                    </button>
                  </div>
                </div>

                {/* KPI 4: Claude vs Codex Split */}
                <div className="rounded-2xl bg-[var(--bg-surface)] p-3.5 shadow-[var(--shadow-card)]">
                  <div className="flex items-center justify-between text-[11px] font-medium text-[var(--text-muted)]">
                    <span className="inline-flex items-center gap-1.5">
                      <Sparkles className="h-3.5 w-3.5 text-orange-700 dark:text-orange-300" />
                      Phân bổ tài khoản
                    </span>
                    <span className="font-mono text-[10px] tabular-nums text-[var(--text-secondary)]">
                      {monthUsage?.batchesCount ?? 0} batch
                    </span>
                  </div>
                  <div className="mt-2 grid grid-cols-2 gap-2">
                    <div>
                      <div className="flex items-center gap-1 text-[10px] font-medium text-orange-700 dark:text-orange-300">
                        <span className="h-1.5 w-1.5 rounded-full bg-orange-500" />
                        Claude
                      </div>
                      <div className="mt-0.5 font-mono text-xs font-bold tabular-nums text-[var(--text-primary)]">
                        {formatUsd(monthUsage?.claudeCostUsd ?? 0)}
                      </div>
                      <div className="font-mono text-[10px] text-[var(--text-muted)] tabular-nums">
                        {formatCompactTokens(monthUsage?.claudeTokens ?? 0)} tok
                      </div>
                    </div>
                    <div>
                      <div className="flex items-center gap-1 text-[10px] font-medium text-sky-700 dark:text-sky-300">
                        <span className="h-1.5 w-1.5 rounded-full bg-sky-500" />
                        Codex
                      </div>
                      <div className="mt-0.5 font-mono text-xs font-bold tabular-nums text-[var(--text-primary)]">
                        {formatUsd(monthUsage?.codexCostUsd ?? 0)}
                      </div>
                      <div className="font-mono text-[10px] text-[var(--text-muted)] tabular-nums">
                        {formatCompactTokens(monthUsage?.codexTokens ?? 0)} tok
                      </div>
                    </div>
                  </div>
                  <div className="mt-2 flex h-1.5 w-full overflow-hidden rounded-full bg-[var(--bg-surface-2)]">
                    {totalProviderTokens > 0 && (
                      <>
                        <div
                          className="h-full bg-orange-500 transition-all duration-300"
                          style={{ width: `${claudeSharePct}%` }}
                        />
                        <div
                          className="h-full bg-sky-500 transition-all duration-300"
                          style={{ width: `${100 - claudeSharePct}%` }}
                        />
                      </>
                    )}
                  </div>
                </div>
              </div>

              {/* Row 2: 2-Column Controls & Account Quota Config */}
              <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
                {/* Left Column: Global Limits + Policy + 4 Optimization Toggles */}
                <div className="flex flex-col gap-4 lg:col-span-6">
                  {/* Card A: Global Caps & Policy */}
                  <section className="rounded-2xl bg-[var(--bg-surface)] p-4 shadow-[var(--shadow-card)]">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <ShieldAlert className="h-4 w-4 text-violet-700 dark:text-violet-300" />
                        <h3 className="text-[13px] font-semibold text-[var(--text-primary)]">
                          Hạn mức &amp; Chính sách bảo vệ
                        </h3>
                      </div>
                      <div className="flex flex-wrap items-center gap-1">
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
                                  maxPerRunUsd: preset.maxPerRunUsd
                                }))
                              }
                              className={`rounded-full px-2 py-0.5 text-[10px] font-medium transition-colors ${
                                active
                                  ? 'bg-violet-500/18 text-violet-700 dark:text-violet-200'
                                  : 'bg-[var(--bg-surface-2)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                              }`}
                            >
                              {preset.label}
                            </button>
                          );
                        })}
                      </div>
                    </div>

                    <div className="mt-3 grid grid-cols-2 gap-2.5">
                      <NumericField
                        label="Hạn mức tháng (USD)"
                        hint={
                          settings.monthlyLimitUsd > 0
                            ? `≈ ${formatVnd(settings.monthlyLimitUsd * usdRate)}`
                            : '0 = Không giới hạn'
                        }
                        value={settings.monthlyLimitUsd}
                        step="1"
                        onChange={(v) =>
                          updateDraft((prev) => ({ ...prev, monthlyLimitUsd: v }))
                        }
                      />
                      <NumericField
                        label="Hạn mức Token / ngày"
                        hint={
                          settings.dailyTokenLimit > 0
                            ? `${formatCompactTokens(settings.dailyTokenLimit)} tok/ngày`
                            : '0 = Không giới hạn'
                        }
                        value={settings.dailyTokenLimit}
                        step="25000"
                        onChange={(v) =>
                          updateDraft((prev) => ({
                            ...prev,
                            dailyTokenLimit: Math.round(v)
                          }))
                        }
                      />
                      <NumericField
                        label="Trần chi phí / 1 PR (USD)"
                        hint={
                          settings.maxPerRunUsd > 0
                            ? `≈ ${formatVnd(settings.maxPerRunUsd * usdRate)} / PR`
                            : '0 = Không giới hạn'
                        }
                        value={settings.maxPerRunUsd}
                        step="0.1"
                        onChange={(v) =>
                          updateDraft((prev) => ({ ...prev, maxPerRunUsd: v }))
                        }
                      />
                      <NumericField
                        label="Tỷ giá quy đổi (VNĐ / 1$)"
                        hint="Hiển thị giá VNĐ tham khảo"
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

                    {/* Limit Action Selector */}
                    <div className="mt-3.5">
                      <div className="mb-1.5 text-[11px] font-medium text-[var(--text-secondary)]">
                        Hành động khi chạm hạn mức
                      </div>
                      <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-3">
                        {LIMIT_ACTIONS.map((opt) => {
                          const selected = settings.onLimitAction === opt.id;
                          return (
                            <button
                              key={opt.id}
                              type="button"
                              onClick={() =>
                                updateDraft((prev) => ({ ...prev, onLimitAction: opt.id }))
                              }
                              className={`flex flex-col rounded-xl p-2.5 text-left transition-colors ${
                                selected
                                  ? 'bg-[var(--bg-active)] text-[var(--text-primary)]'
                                  : 'bg-[var(--bg-canvas)]/65 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]'
                              }`}
                            >
                              <div className="flex items-center justify-between gap-1">
                                <span className="text-[11.5px] font-semibold text-[var(--text-primary)]">
                                  {opt.label}
                                </span>
                                {selected && (
                                  <Check className="h-3.5 w-3.5 shrink-0 text-violet-700 dark:text-violet-300" />
                                )}
                              </div>
                              <p className="mt-1 text-[10.5px] leading-snug text-[var(--text-muted)]">
                                {opt.desc}
                              </p>
                              {opt.badge && (
                                <span className="mt-1.5 self-start rounded-full bg-emerald-500/14 px-1.5 py-0.5 text-[9.5px] font-semibold text-emerald-700 dark:text-emerald-300">
                                  {opt.badge}
                                </span>
                              )}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  </section>

                  {/* Card B: 4 Optimization Toggles */}
                  <section className="rounded-2xl bg-[var(--bg-surface)] p-4 shadow-[var(--shadow-card)]">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <Sliders className="h-4 w-4 text-emerald-700 dark:text-emerald-300" />
                        <h3 className="text-[13px] font-semibold text-[var(--text-primary)]">
                          Bộ tối ưu giảm 60–85% Token
                        </h3>
                      </div>
                      <span className="rounded-full bg-emerald-500/14 px-2 py-0.5 text-[10px] font-semibold text-emerald-700 dark:text-emerald-300">
                        {Object.values(settings.optimizations).filter(Boolean).length}/4 đang bật
                      </span>
                    </div>

                    <div className="mt-3 flex flex-col gap-2">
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
                            className="flex items-start justify-between gap-3 rounded-xl bg-[var(--bg-canvas)]/60 px-3 py-2.5 text-left transition-colors hover:bg-[var(--bg-hover)]"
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
                              <p className="mt-0.5 text-[11px] leading-snug text-[var(--text-muted)]">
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
                                className={`h-4 w-4 rounded-full bg-white shadow-sm transition-transform ${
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

                {/* Right Column: Per-Account Claude/Codex Quota + Recent Usage Ledger */}
                <div className="flex flex-col gap-4 lg:col-span-6">
                  {/* Card C: Per-Account Quota Cards */}
                  <section className="rounded-2xl bg-[var(--bg-surface)] p-4 shadow-[var(--shadow-card)]">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <ShieldCheck className="h-4 w-4 text-cyan-700 dark:text-cyan-300" />
                        <h3 className="text-[13px] font-semibold text-[var(--text-primary)]">
                          Tài khoản &amp; Đơn giá quy đổi (Claude / Codex)
                        </h3>
                      </div>
                    </div>

                    <div className="mt-3 flex flex-col gap-3">
                      <AccountQuotaCard
                        accountKey="claude"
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
                        accountKey="codex"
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

                  {/* Card D: Recent AI Usage Ledger */}
                  <section className="flex flex-1 flex-col rounded-2xl bg-[var(--bg-surface)] p-4 shadow-[var(--shadow-card)]">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <History className="h-4 w-4 text-violet-700 dark:text-violet-300" />
                        <h3 className="text-[13px] font-semibold text-[var(--text-primary)]">
                          Nhật ký gọi AI gần đây
                        </h3>
                      </div>
                      <span className="font-mono text-[10.5px] text-[var(--text-muted)] tabular-nums">
                        {recentLogs.length} bản ghi
                      </span>
                    </div>

                    {recentLogs.length === 0 ? (
                      <div className="mt-3 flex flex-1 flex-col items-center justify-center rounded-xl bg-[var(--bg-canvas)]/55 px-4 py-7 text-center">
                        <Sparkles className="h-5 w-5 text-[var(--text-muted)]/65" />
                        <p className="mt-2 text-xs font-medium text-[var(--text-secondary)]">
                          Chưa có lệnh gọi Claude/Codex nào được ghi nhận
                        </p>
                        <p className="mt-1 max-w-xs text-[11px] text-[var(--text-muted)]">
                          Chế độ AST Only tốn 0 token. Khi chạy Soi AI trên PR hoặc Unit, chi tiết token &amp; giá quy đổi sẽ hiển thị tại đây.
                        </p>
                      </div>
                    ) : (
                      <div className="mt-2.5 flex max-h-48 flex-col gap-1.5 overflow-y-auto pr-1">
                        {recentLogs.map((row) => (
                          <div
                            key={row.id}
                            className="flex items-center justify-between gap-2 rounded-xl bg-[var(--bg-canvas)]/60 px-3 py-2 text-[11px]"
                          >
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-1.5">
                                <span
                                  className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                                    row.provider === 'claude-cli' ? 'bg-orange-500' : 'bg-sky-500'
                                  }`}
                                />
                                <span className="truncate font-semibold text-[var(--text-primary)]">
                                  {row.repoName}
                                </span>
                                <span className="truncate font-mono text-[10px] text-[var(--text-muted)]">
                                  {row.model}
                                </span>
                                {row.cached && (
                                  <span className="rounded-full bg-emerald-500/15 px-1.5 py-0 text-[9.5px] font-semibold text-emerald-700 dark:text-emerald-300">
                                    Cache
                                  </span>
                                )}
                              </div>
                              <div className="mt-0.5 flex items-center gap-2 font-mono text-[10px] text-[var(--text-muted)] tabular-nums">
                                <span>{formatRelativeTime(row.createdAt)}</span>
                                {row.savedInputTokens > 0 && (
                                  <span className="text-emerald-700 dark:text-emerald-300">
                                    Tiết kiệm {formatCompactTokens(row.savedInputTokens)} tok
                                  </span>
                                )}
                              </div>
                            </div>
                            <div className="shrink-0 text-right font-mono tabular-nums">
                              <div className="font-semibold text-[var(--text-primary)]">
                                {row.cached
                                  ? '0 tok'
                                  : `${formatCompactTokens(row.inputTokens + row.outputTokens)} tok`}
                              </div>
                              <div className="text-[10px] text-[var(--text-muted)]">
                                {formatUsd(row.costUsd)}
                              </div>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </section>
                </div>
              </div>
            </div>
          )}
          </div>
          <div
            aria-hidden={!hasMoreBelow}
            className={`pointer-events-none absolute inset-x-0 bottom-0 h-16 transition-opacity duration-200 ${
              hasMoreBelow ? 'opacity-100' : 'opacity-0'
            }`}
            style={{
              background:
                'linear-gradient(to top, var(--bg-surface) 0%, var(--bg-glass-strong) 48%, transparent 100%)'
            }}
          >
            {hasMoreBelow && (
              <div className="absolute inset-x-0 bottom-2 flex justify-center">
                <button
                  type="button"
                  onClick={() => {
                    bodyScrollRef.current?.scrollBy({ top: 240, behavior: 'smooth' });
                  }}
                  className="pointer-events-auto inline-flex items-center gap-1 rounded-full bg-[var(--bg-surface-2)] px-3 py-1 text-[10.5px] font-medium text-[var(--text-secondary)] shadow-[var(--shadow-card)] transition-all hover:text-[var(--text-primary)] hover:brightness-95 dark:hover:brightness-110"
                >
                  <span>Xem thêm bên dưới</span>
                  <ChevronDown className="h-3 w-3" />
                </button>
              </div>
            )}
          </div>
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
              disabled={saving || !draft}
              onClick={() => void handleSave()}
              className="prism-btn-glow inline-flex items-center gap-1.5 rounded-xl px-4 py-1.5 text-xs font-semibold disabled:opacity-50"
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

interface EditableNumberInputProps {
  value: number;
  min?: number;
  step?: string;
  integer?: boolean;
  onChange: (value: number) => void;
  className: string;
}

/**
 * Controlled numeric input that preserves raw text while focused so clearing
 * and typing multi-digit numbers (e.g. "25500" -> "26000") never snaps mid-keystroke.
 */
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
      className={className}
    />
  );
};

interface NumericFieldProps {
  label: string;
  hint: string;
  value: number;
  min?: number;
  integer?: boolean;
  step?: string;
  onChange: (value: number) => void;
}

const NumericField: React.FC<NumericFieldProps> = ({
  label,
  hint,
  value,
  min = 0,
  integer = false,
  step = '1',
  onChange
}) => (
  <label className="flex flex-col gap-1 rounded-xl bg-[var(--bg-canvas)]/65 p-2.5">
    <span className="text-[11px] font-medium text-[var(--text-secondary)]">{label}</span>
    <EditableNumberInput
      value={value}
      min={min}
      integer={integer}
      step={step}
      onChange={onChange}
      className="w-full rounded-lg bg-[var(--bg-surface)] px-2.5 py-1.5 font-mono text-xs font-semibold tabular-nums text-[var(--text-primary)] focus:bg-[var(--bg-surface-2)] focus:outline-none"
    />
    <span className="truncate font-mono text-[10px] text-[var(--text-muted)]">{hint}</span>
  </label>
);

interface AccountQuotaCardProps {
  accountKey: 'claude' | 'codex';
  title: string;
  dotClass: string;
  badgeClass: string;
  config: AiBudgetSettings['accounts']['claude'];
  monthSpentUsd: number;
  monthTokens: number;
  onChange: (next: AiBudgetSettings['accounts']['claude']) => void;
}

const AccountQuotaCard: React.FC<AccountQuotaCardProps> = ({
  title,
  dotClass,
  badgeClass,
  config,
  monthSpentUsd,
  monthTokens,
  onChange
}) => {
  const setBillingMode = (billingMode: AiAccountBillingMode) => {
    onChange({ ...config, billingMode });
  };

  return (
    <div className="rounded-xl bg-[var(--bg-canvas)]/65 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className={`h-2 w-2 rounded-full ${dotClass}`} />
          <span className="text-xs font-semibold text-[var(--text-primary)]">{title}</span>
          <span className={`rounded-full px-2 py-0.5 font-mono text-[10px] font-medium tabular-nums ${badgeClass}`}>
            {formatUsd(monthSpentUsd)} · {formatCompactTokens(monthTokens)} tok
          </span>
        </div>

        {/* Subscription vs API Segmented Switch */}
        <div className="inline-flex rounded-lg bg-[var(--bg-surface)] p-0.5 text-[10.5px]">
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

      <div className="mt-2.5 flex flex-col gap-2">
        <div className="grid grid-cols-12 gap-2">
          <label className="col-span-12 flex flex-col gap-0.5 sm:col-span-6">
            <span className="text-[10px] text-[var(--text-muted)]">Gói / Nhãn</span>
            <input
              type="text"
              value={config.planLabel}
              onChange={(e) => onChange({ ...config, planLabel: e.target.value })}
              className="w-full rounded-lg bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] focus:bg-[var(--bg-surface-2)] focus:outline-none"
            />
          </label>
          <label className="col-span-6 flex flex-col gap-0.5 sm:col-span-3">
            <span className="whitespace-nowrap text-[10px] text-[var(--text-muted)]">Input $/1M</span>
            <EditableNumberInput
              step="0.1"
              value={config.inputPricePer1M}
              onChange={(v) => onChange({ ...config, inputPricePer1M: v })}
              className="w-full rounded-lg bg-[var(--bg-surface)] px-2.5 py-1 font-mono text-[11px] font-semibold tabular-nums text-[var(--text-primary)] focus:bg-[var(--bg-surface-2)] focus:outline-none"
            />
          </label>
          <label className="col-span-6 flex flex-col gap-0.5 sm:col-span-3">
            <span className="whitespace-nowrap text-[10px] text-[var(--text-muted)]">Output $/1M</span>
            <EditableNumberInput
              step="0.5"
              value={config.outputPricePer1M}
              onChange={(v) => onChange({ ...config, outputPricePer1M: v })}
              className="w-full rounded-lg bg-[var(--bg-surface)] px-2.5 py-1 font-mono text-[11px] font-semibold tabular-nums text-[var(--text-primary)] focus:bg-[var(--bg-surface-2)] focus:outline-none"
            />
          </label>
        </div>

        <div className="grid grid-cols-2 gap-2">
          <label className="flex flex-col gap-0.5">
            <span className="whitespace-nowrap text-[10px] text-[var(--text-muted)]">Trần tháng (USD)</span>
            <EditableNumberInput
              step="1"
              value={config.monthlyLimitUsd}
              onChange={(v) => onChange({ ...config, monthlyLimitUsd: v })}
              className="w-full rounded-lg bg-[var(--bg-surface)] px-2.5 py-1 font-mono text-[11px] font-semibold tabular-nums text-[var(--text-primary)] focus:bg-[var(--bg-surface-2)] focus:outline-none"
            />
          </label>
          <label className="flex flex-col gap-0.5">
            <span className="whitespace-nowrap text-[10px] text-[var(--text-muted)]">Hạn mức Token / ngày</span>
            <EditableNumberInput
              step="25000"
              integer
              value={config.dailyTokenLimit}
              onChange={(v) => onChange({ ...config, dailyTokenLimit: Math.round(v) })}
              className="w-full rounded-lg bg-[var(--bg-surface)] px-2.5 py-1 font-mono text-[11px] font-semibold tabular-nums text-[var(--text-primary)] focus:bg-[var(--bg-surface-2)] focus:outline-none"
            />
          </label>
        </div>
      </div>
    </div>
  );
};
