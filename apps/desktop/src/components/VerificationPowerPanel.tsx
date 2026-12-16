import React, { useCallback, useEffect, useId, useMemo, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowRight,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Copy,
  Ellipsis,
  FileCode2,
  FileText,
  Gauge,
  History,
  KeyRound,
  Loader2,
  Lock,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Server,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  Wand2,
  X,
  XCircle
} from 'lucide-react';
import type {
  BackendApiTestCaseResult,
  BackendApiTestKind,
  BackendApiVerificationReport,
  DetectedDevServer,
  ExportPlaywrightSpecResponse,
  PrRuntimeVerificationRun,
  PrTestPlan,
  RegressionMemoryEntry,
  ReviewRun,
  VerificationAuthProfile,
  VerificationBenchmarkReport,
  VerificationHealLoopResult
} from '@prism/shared';
import { apiClient } from '../api/client';
import { AiBadge } from './AiBadge';

export interface VerificationPowerPanelProps {
  run: ReviewRun;
  isLiveTarget: boolean;
  liveBaseUrl: string;
  onSelectBaseUrl: (url: string) => void;
  failedVerification?: PrRuntimeVerificationRun;
  runningE2e?: boolean;
  enableSelfHealing?: boolean;
  onToggleSelfHealing?: () => void;
  selectedAuthProfileId: string | null;
  onSelectAuthProfileId: (profileId: string | null) => void;
  prdMarkdown: string;
  onChangePrdMarkdown: (md: string) => void;
  includeBackendApi: boolean;
  onToggleIncludeBackendApi: (val: boolean) => void;
  apiBaseUrl: string;
  onChangeApiBaseUrl: (url: string) => void;
  onPlanGenerated?: (plan: PrTestPlan) => void;
  onVerificationUpdated?: (verification: PrRuntimeVerificationRun) => void;
  onRunSandboxFallback?: () => void;
  onNotify?: (toast: {
    kind: 'success' | 'error' | 'info';
    title: string;
    description?: string;
  }) => void;
}

type OpenDrawer = 'auth' | 'prd' | null;
type OpenPanel = 'options' | 'tools' | null;

const FRAMEWORK_LABELS: Record<NonNullable<DetectedDevServer['framework']>, string> = {
  angular: 'Angular',
  react: 'React',
  vue: 'Vue',
  vite: 'Vite',
  next: 'Next.js',
  node: 'Node',
  generic: 'Local'
};

const API_BUCKET_DEFINITIONS: Array<{
  key: 'happy' | 'auth' | 'payload' | 'schema';
  label: string;
  kinds: BackendApiTestKind[];
}> = [
  { key: 'happy', label: 'Happy Path', kinds: ['happy-path'] },
  { key: 'auth', label: 'Missing Auth', kinds: ['missing-auth', 'invalid-role'] },
  { key: 'payload', label: 'Bad Payload', kinds: ['bad-payload'] },
  { key: 'schema', label: 'Schema', kinds: ['schema-contract'] }
];

function normalizeUrlForCompare(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '').toLowerCase();
  if (!trimmed) return '';
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//.test(trimmed) ? trimmed : `http://${trimmed}`;
  try {
    const u = new URL(withScheme);
    const host = u.hostname === '127.0.0.1' ? 'localhost' : u.hostname;
    const port = u.port ? `:${u.port}` : '';
    const pathname = u.pathname.replace(/\/+$/, '');
    return `${u.protocol}//${host}${port}${pathname}`;
  } catch {
    return trimmed;
  }
}

function formatCompactServerLabel(srv: DetectedDevServer): string {
  const fwLabel = FRAMEWORK_LABELS[srv.framework ?? 'generic'] ?? 'Local';
  try {
    const u = new URL(srv.url);
    const isLoopback = u.hostname === '127.0.0.1' || u.hostname === 'localhost';
    const hostPart = isLoopback ? `:${u.port || srv.port}` : `${u.hostname}:${u.port || srv.port}`;
    return `${hostPart} · ${fwLabel}`;
  } catch {
    return `:${srv.port} · ${fwLabel}`;
  }
}

function formatPct(value: number): string {
  if (!Number.isFinite(value)) return '0';
  const rounded = Math.round(value * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

function normalizeBenchmarkRates(report: VerificationBenchmarkReport): {
  baseline: number;
  final: number;
  delta: number;
} {
  let baseline = report.avgBaselinePassRate;
  let final = report.avgFinalPassRate;
  const delta = report.deltaPct;
  if (
    baseline >= 0 &&
    baseline <= 1 &&
    final >= 0 &&
    final <= 1 &&
    Math.abs((final - baseline) * 100 - delta) < Math.abs(final - baseline - delta)
  ) {
    baseline *= 100;
    final *= 100;
  }
  return { baseline, final, delta };
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

export const VerificationPowerPanel: React.FC<VerificationPowerPanelProps> = ({
  run,
  isLiveTarget,
  liveBaseUrl,
  onSelectBaseUrl,
  failedVerification,
  runningE2e = false,
  enableSelfHealing = true,
  onToggleSelfHealing,
  selectedAuthProfileId,
  onSelectAuthProfileId,
  prdMarkdown,
  onChangePrdMarkdown,
  includeBackendApi,
  onToggleIncludeBackendApi,
  apiBaseUrl,
  onChangeApiBaseUrl,
  onPlanGenerated,
  onVerificationUpdated,
  onRunSandboxFallback,
  onNotify
}) => {
  const panelId = useId();
  const [openPanel, setOpenPanel] = useState<OpenPanel>(null);
  const [openDrawer, setOpenDrawer] = useState<OpenDrawer>(null);

  // 1. Auto-Detect Local Dev Servers
  const [detectedServers, setDetectedServers] = useState<DetectedDevServer[]>([]);
  const [detectingServers, setDetectingServers] = useState(false);

  // 2. Auth Session (storageState) Manager
  const [authProfiles, setAuthProfiles] = useState<VerificationAuthProfile[]>([]);
  const [loadingProfiles, setLoadingProfiles] = useState(false);
  const [showCaptureForm, setShowCaptureForm] = useState(false);
  const [captureName, setCaptureName] = useState('');
  const [captureRole, setCaptureRole] = useState('');
  const [captureLoginUrl, setCaptureLoginUrl] = useState('');
  const [capturingAuth, setCapturingAuth] = useState(false);
  const [deletingProfileId, setDeletingProfileId] = useState<string | null>(null);

  // 3. PRD / Intent Spec & Regression Memory
  const [regressionEntries, setRegressionEntries] = useState<RegressionMemoryEntry[]>([]);
  const [loadingMemory, setLoadingMemory] = useState(false);
  const [deletingMemoryId, setDeletingMemoryId] = useState<string | null>(null);
  const [showAllMemory, setShowAllMemory] = useState(false);
  const [useAiPlanner, setUseAiPlanner] = useState(true);
  const [generatingPrdPlan, setGeneratingPrdPlan] = useState(false);
  const [generatedPlanMeta, setGeneratedPlanMeta] = useState<{
    testCount: number;
    featureCount: number;
    regressionCount: number;
  } | null>(null);

  // 4. Backend API Verification
  const [runningApiVerify, setRunningApiVerify] = useState(false);
  const [apiReport, setApiReport] = useState<BackendApiVerificationReport | null>(null);
  const [showApiDetails, setShowApiDetails] = useState(false);

  // 5. Closed-Loop Auto-Heal + Export .spec.ts + Benchmark
  const [runningHealLoop, setRunningHealLoop] = useState(false);
  const [healResult, setHealResult] = useState<VerificationHealLoopResult | null>(null);
  const [applyingPatches, setApplyingPatches] = useState(false);
  const [undoingPatches, setUndoingPatches] = useState(false);
  const [appliedHealInfo, setAppliedHealInfo] = useState<{
    appliedFiles: string[];
    backupId: string;
  } | null>(null);

  const [exportingSpec, setExportingSpec] = useState(false);
  const [exportResult, setExportResult] = useState<ExportPlaywrightSpecResponse | null>(null);
  const [copiedExportPath, setCopiedExportPath] = useState(false);

  const [runningBenchmark, setRunningBenchmark] = useState(false);
  const [benchmarkReport, setBenchmarkReport] = useState<VerificationBenchmarkReport | null>(null);
  const [showBenchmarkCases, setShowBenchmarkCases] = useState(false);

  const [inlineError, setInlineError] = useState<string | null>(null);

  // Reset per-run ephemeral outputs when switching PR runs
  useEffect(() => {
    setApiReport(null);
    setShowApiDetails(false);
    setHealResult(null);
    setAppliedHealInfo(null);
    setExportResult(null);
    setGeneratedPlanMeta(null);
    setInlineError(null);
  }, [run.id]);

  // 1. Fetch detected local dev servers
  const refreshDevServers = useCallback(async (silent = false) => {
    setDetectingServers(true);
    try {
      const res = await apiClient.detectDevServers();
      setDetectedServers(Array.isArray(res.servers) ? res.servers : []);
    } catch (err) {
      if (!silent) {
        const msg = err instanceof Error ? err.message : String(err);
        onNotify?.({
          kind: 'error',
          title: 'Không thể quét local dev server',
          description: msg
        });
      }
    } finally {
      setDetectingServers(false);
    }
  }, [onNotify]);

  useEffect(() => {
    let cancelled = false;
    setDetectingServers(true);
    apiClient
      .detectDevServers()
      .then((res) => {
        if (!cancelled) {
          setDetectedServers(Array.isArray(res.servers) ? res.servers : []);
        }
      })
      .catch(() => {
        // Non-blocking background detection on mount
      })
      .finally(() => {
        if (!cancelled) {
          setDetectingServers(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // 2 & 3. Load Auth Profiles + Regression Memory for current repoPath
  const refreshAuthProfiles = useCallback(async () => {
    if (!run.repoPath) return;
    setLoadingProfiles(true);
    try {
      const res = await apiClient.listAuthProfiles(run.repoPath);
      setAuthProfiles(Array.isArray(res.profiles) ? res.profiles : []);
    } catch {
      // Keep existing profiles on transient failure
    } finally {
      setLoadingProfiles(false);
    }
  }, [run.repoPath]);

  const refreshRegressionMemory = useCallback(async () => {
    if (!run.repoPath) return;
    setLoadingMemory(true);
    try {
      const res = await apiClient.listRegressionMemory(run.repoPath);
      setRegressionEntries(Array.isArray(res.entries) ? res.entries : []);
    } catch {
      // Keep existing entries on transient failure
    } finally {
      setLoadingMemory(false);
    }
  }, [run.repoPath]);

  useEffect(() => {
    let cancelled = false;
    if (!run.repoPath) {
      setAuthProfiles([]);
      setRegressionEntries([]);
      return;
    }

    setLoadingProfiles(true);
    setLoadingMemory(true);

    apiClient
      .listAuthProfiles(run.repoPath)
      .then((res) => {
        if (!cancelled) {
          setAuthProfiles(Array.isArray(res.profiles) ? res.profiles : []);
        }
      })
      .catch(() => {
        if (!cancelled) setAuthProfiles([]);
      })
      .finally(() => {
        if (!cancelled) setLoadingProfiles(false);
      });

    apiClient
      .listRegressionMemory(run.repoPath)
      .then((res) => {
        if (!cancelled) {
          setRegressionEntries(Array.isArray(res.entries) ? res.entries : []);
        }
      })
      .catch(() => {
        if (!cancelled) setRegressionEntries([]);
      })
      .finally(() => {
        if (!cancelled) setLoadingMemory(false);
      });

    return () => {
      cancelled = true;
    };
  }, [run.repoPath]);

  // Pre-fill loginUrl when opening the capture form if empty
  useEffect(() => {
    if (!showCaptureForm || captureLoginUrl.trim()) return;
    const base = liveBaseUrl.trim() || detectedServers[0]?.url || 'http://localhost:4200';
    const trimmedBase = base.replace(/\/+$/, '');
    setCaptureLoginUrl(`${trimmedBase}/login`);
  }, [showCaptureForm, captureLoginUrl, liveBaseUrl, detectedServers]);

  const selectedProfile = useMemo(
    () => authProfiles.find((p) => p.id === selectedAuthProfileId) ?? null,
    [authProfiles, selectedAuthProfileId]
  );

  const normalizedLiveUrl = useMemo(
    () => normalizeUrlForCompare(liveBaseUrl),
    [liveBaseUrl]
  );

  const apiBucketStats = useMemo(() => {
    if (!apiReport) return [];
    return API_BUCKET_DEFINITIONS.map((bucket) => {
      const items = apiReport.results.filter((r) => bucket.kinds.includes(r.kind));
      const passed = items.filter((r) => r.status === 'passed').length;
      const failed = items.filter((r) => r.status === 'failed').length;
      const skipped = items.filter((r) => r.status === 'skipped').length;
      return {
        ...bucket,
        total: items.length,
        passed,
        failed,
        skipped
      };
    });
  }, [apiReport]);

  const failedApiCases = useMemo<BackendApiTestCaseResult[]>(
    () => apiReport?.results.filter((r) => r.status === 'failed') ?? [],
    [apiReport]
  );

  const uniqueHealChangedFilesCount = useMemo(() => {
    if (!healResult) return 0;
    if (healResult.filePatches.length > 0) return healResult.filePatches.length;
    const set = new Set<string>();
    for (const iter of healResult.iterations) {
      for (const f of iter.changedFiles) set.add(f);
    }
    return set.size;
  }, [healResult]);

  // Handlers
  const handleToggleDrawer = (drawer: Exclude<OpenDrawer, null>) => {
    setOpenDrawer((cur) => (cur === drawer ? null : drawer));
  };

  const handleCaptureAuthProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    if (capturingAuth) return;
    const trimmedName = captureName.trim();
    const trimmedLoginUrl = captureLoginUrl.trim();
    if (!trimmedName || !trimmedLoginUrl) {
      setInlineError('Vui lòng nhập tên phiên và URL đăng nhập trước khi mở Chromium.');
      return;
    }

    setCapturingAuth(true);
    setInlineError(null);
    onNotify?.({
      kind: 'info',
      title: 'Đang mở Chromium để lưu phiên đăng nhập',
      description: 'Hãy đăng nhập 1 lần trong cửa sổ Chromium vừa mở để PrismReview mã hóa storageState.'
    });
    try {
      const res = await apiClient.captureAuthProfile({
        repoPath: run.repoPath,
        name: trimmedName,
        role: captureRole.trim() || undefined,
        loginUrl: trimmedLoginUrl
      });
      setAuthProfiles((prev) => [
        res.profile,
        ...prev.filter((item) => item.id !== res.profile.id)
      ]);
      onSelectAuthProfileId(res.profile.id);
      setCaptureName('');
      setCaptureRole('');
      setCaptureLoginUrl('');
      setShowCaptureForm(false);
      onNotify?.({
        kind: 'success',
        title: `Đã lưu phiên "${res.profile.name}"`,
        description: `Đã mã hóa ${res.profile.cookieCount} cookies · ${res.profile.originCount} origins.`
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setInlineError(msg);
      onNotify?.({
        kind: 'error',
        title: 'Không thể lưu phiên đăng nhập',
        description: msg
      });
    } finally {
      setCapturingAuth(false);
    }
  };

  const handleDeleteAuthProfile = async (profile: VerificationAuthProfile) => {
    if (deletingProfileId) return;
    setDeletingProfileId(profile.id);
    setInlineError(null);
    try {
      await apiClient.deleteAuthProfile(profile.id);
      setAuthProfiles((prev) => prev.filter((item) => item.id !== profile.id));
      if (selectedAuthProfileId === profile.id) {
        onSelectAuthProfileId(null);
      }
      onNotify?.({
        kind: 'info',
        title: `Đã xóa phiên "${profile.name}"`,
        description: 'Dữ liệu storageState đã được gỡ khỏi máy.'
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setInlineError(msg);
      onNotify?.({
        kind: 'error',
        title: 'Xóa phiên đăng nhập thất bại',
        description: msg
      });
    } finally {
      setDeletingProfileId(null);
    }
  };

  const handleGenerateIntentPlan = async () => {
    if (generatingPrdPlan) return;
    setGeneratingPrdPlan(true);
    setInlineError(null);
    try {
      const plan = await apiClient.generateIntentTestPlan(run.id, {
        baseUrl: liveBaseUrl.trim() || undefined,
        prdMarkdown: prdMarkdown.trim() || undefined,
        useAi: useAiPlanner,
        includeRegressionMemory: true
      });
      onPlanGenerated?.(plan);
      setGeneratedPlanMeta({
        testCount: plan.testCases.length,
        featureCount: plan.standardizedPrd?.features.length ?? 0,
        regressionCount: plan.regressionCaseCount ?? 0
      });
      onNotify?.({
        kind: 'success',
        title: 'Đã sinh Test Plan theo PRD & Intent',
        description: `${plan.testCases.length} kịch bản${
          plan.regressionCaseCount ? ` (kèm ${plan.regressionCaseCount} regression)` : ''
        }`
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setInlineError(msg);
      onNotify?.({
        kind: 'error',
        title: 'Sinh Test Plan theo PRD thất bại',
        description: msg
      });
    } finally {
      setGeneratingPrdPlan(false);
    }
  };

  const handleRunBackendApiVerify = async () => {
    if (runningApiVerify) return;
    const effectiveApiBaseUrl = apiBaseUrl.trim() || liveBaseUrl.trim();
    if (!effectiveApiBaseUrl) {
      const msg = 'Vui lòng nhập API Base URL hoặc chọn một local dev server trước khi chạy API Verify.';
      setInlineError(msg);
      onNotify?.({
        kind: 'info',
        title: 'Chưa có API Base URL',
        description: msg
      });
      return;
    }

    setRunningApiVerify(true);
    setInlineError(null);
    try {
      const report = await apiClient.runBackendApiVerification(run.id, {
        apiBaseUrl: effectiveApiBaseUrl,
        authProfileId: selectedAuthProfileId ?? undefined
      });
      setApiReport(report);
      setShowApiDetails(report.totals.failed > 0);
      onNotify?.({
        kind: report.status === 'passed' ? 'success' : report.status === 'failed' ? 'error' : 'info',
        title:
          report.status === 'passed'
            ? 'Backend API Verification đạt toàn bộ'
            : report.status === 'failed'
              ? `Backend API phát hiện ${report.totals.failed} lỗi`
              : 'Backend API Verification hoàn tất',
        description: `${report.totals.passed}/${report.totals.total} checks đạt (${report.durationMs}ms)`
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setInlineError(msg);
      onNotify?.({
        kind: 'error',
        title: 'Chạy Backend API Verify thất bại',
        description: msg
      });
    } finally {
      setRunningApiVerify(false);
    }
  };

  const handleRunHealLoop = async (baseUrl = liveBaseUrl) => {
    if (runningHealLoop || runningE2e) return;
    setRunningHealLoop(true);
    setInlineError(null);
    setAppliedHealInfo(null);
    try {
      const result = await apiClient.runVerificationHealLoop(run.id, {
        baseUrl: baseUrl.trim() || undefined,
        authProfileId: selectedAuthProfileId ?? undefined,
        prdMarkdown: prdMarkdown.trim() || undefined,
        includeBackendApi,
        apiBaseUrl: apiBaseUrl.trim() || undefined,
        provider: 'auto'
      });
      setHealResult(result);
      if (result.status === 'failed' && result.error) {
        setInlineError(result.error);
      }
      if (result.finalVerification) {
        onVerificationUpdated?.(result.finalVerification);
      }
      onNotify?.({
        kind:
          result.status === 'converged' || result.status === 'improved'
            ? 'success'
            : result.status === 'failed'
              ? 'error'
              : 'info',
        title:
          result.status === 'converged'
            ? 'Tự sửa & Verify đã hội tụ Xanh!'
            : result.status === 'improved'
              ? 'Đã cải thiện tỷ lệ Pass sau Auto-Heal'
              : result.status === 'failed'
                ? 'Vòng lặp Tự sửa gặp lỗi'
                : 'Không có thay đổi thêm sau Auto-Heal',
        description: `${formatPct(result.baselinePassRate)}% → ${formatPct(result.finalPassRate)}% · ${result.iterations.length} vòng`
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setInlineError(msg);
      onNotify?.({
        kind: 'error',
        title: 'Vòng lặp Tự sửa & Verify thất bại',
        description: msg
      });
    } finally {
      setRunningHealLoop(false);
    }
  };

  const handleApplyHealPatches = async () => {
    if (!healResult || applyingPatches || appliedHealInfo) return;
    setApplyingPatches(true);
    setInlineError(null);
    try {
      const res = await apiClient.applyVerificationHealPatches(healResult.id);
      setAppliedHealInfo(res);
      onNotify?.({
        kind: 'success',
        title: `Đã áp dụng Patch vào ${res.appliedFiles.length} file`,
        description: `Mã sao lưu an toàn: ${res.backupId}`
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setInlineError(msg);
      onNotify?.({
        kind: 'error',
        title: 'Áp dụng Patch thất bại',
        description: msg
      });
    } finally {
      setApplyingPatches(false);
    }
  };

  const handleUndoHealPatches = async (backupId: string) => {
    if (!backupId || undoingPatches) return;
    setUndoingPatches(true);
    setInlineError(null);
    try {
      const res = await apiClient.undoVerificationHealBackup(backupId);
      setAppliedHealInfo(null);
      onNotify?.({
        kind: 'info',
        title: `Đã hoàn tác ${res.restoredFiles.length} file`,
        description: `Khôi phục nguyên bản từ bản sao lưu ${res.backupId}`
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setInlineError(msg);
      onNotify?.({
        kind: 'error',
        title: 'Hoàn tác Patch thất bại',
        description: msg
      });
    } finally {
      setUndoingPatches(false);
    }
  };

  const handleDeleteRegressionEntry = async (entry: RegressionMemoryEntry) => {
    if (deletingMemoryId) return;
    setDeletingMemoryId(entry.id);
    setInlineError(null);
    try {
      await apiClient.deleteRegressionMemoryEntry(entry.id);
      setRegressionEntries((prev) => prev.filter((item) => item.id !== entry.id));
      onNotify?.({
        kind: 'info',
        title: `Đã xóa Regression Memory "${entry.title}"`,
        description: `Route ${entry.routePath} đã được gỡ khỏi bộ nhớ regression.`
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setInlineError(msg);
      onNotify?.({
        kind: 'error',
        title: 'Xóa Regression Memory thất bại',
        description: msg
      });
    } finally {
      setDeletingMemoryId(null);
    }
  };

  const handleExportSpec = async () => {
    if (exportingSpec) return;
    setExportingSpec(true);
    setInlineError(null);
    try {
      const res = await apiClient.exportPlaywrightSpec(run.id, {
        includeApiTests: true,
        baseUrl: liveBaseUrl.trim() || undefined,
        prdMarkdown: prdMarkdown.trim() || undefined
      });
      setExportResult(res);
      onNotify?.({
        kind: 'success',
        title: 'Đã xuất file .spec.ts vào Repo',
        description: `${res.relativePath} (${res.testCount} kịch bản)`
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setInlineError(msg);
      onNotify?.({
        kind: 'error',
        title: 'Xuất file Playwright Spec thất bại',
        description: msg
      });
    } finally {
      setExportingSpec(false);
    }
  };

  const handleCopyExportPath = async () => {
    if (!exportResult) return;
    try {
      await navigator.clipboard.writeText(exportResult.relativePath);
      setCopiedExportPath(true);
      window.setTimeout(() => setCopiedExportPath(false), 1600);
    } catch {
      onNotify?.({
        kind: 'info',
        title: 'Đường dẫn file .spec.ts',
        description: exportResult.relativePath
      });
    }
  };

  const handleRunBenchmark = async () => {
    if (runningBenchmark) return;
    setRunningBenchmark(true);
    setInlineError(null);
    try {
      const report = await apiClient.runVerificationBenchmark(run.repoPath);
      setBenchmarkReport(report);
      const rates = normalizeBenchmarkRates(report);
      onNotify?.({
        kind: 'success',
        title: 'Hoàn tất Verification Benchmark',
        description: `${formatPct(rates.baseline)}% → ${formatPct(rates.final)}% (${
          rates.delta >= 0 ? '+' : ''
        }${formatPct(rates.delta)}%) · ${Math.round(report.avgDurationMs)}ms`
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setInlineError(msg);
      onNotify?.({
        kind: 'error',
        title: 'Chạy Benchmark thất bại',
        description: msg
      });
    } finally {
      setRunningBenchmark(false);
    }
  };

  const benchmarkRates = useMemo(
    () => (benchmarkReport ? normalizeBenchmarkRates(benchmarkReport) : null),
    [benchmarkReport]
  );

  const handleTogglePanel = (next: Exclude<OpenPanel, null>) => {
    setOpenPanel((cur) => {
      const target = cur === next ? null : next;
      if (target !== 'options') {
        setOpenDrawer(null);
      }
      return target;
    });
  };

  const activeOptionTags = useMemo(() => {
    const tags: string[] = [];
    if (selectedProfile) tags.push(`Auth: ${selectedProfile.name}`);
    if (includeBackendApi) tags.push('API');
    if (prdMarkdown.trim()) tags.push('PRD');
    if (onToggleSelfHealing && !enableSelfHealing) tags.push('Tắt tự chữa');
    return tags;
  }, [selectedProfile, includeBackendApi, prdMarkdown, onToggleSelfHealing, enableSelfHealing]);

  const visibleMemoryEntries = showAllMemory
    ? regressionEntries
    : regressionEntries.slice(0, 6);

  const apiUrlField = (
    <label className="flex min-w-0 flex-col gap-1.5">
      <span className="text-xs font-medium text-[var(--text-primary)]">URL backend</span>
      <input
        type="text"
        inputMode="url"
        spellCheck={false}
        value={apiBaseUrl}
        onChange={(e) => onChangeApiBaseUrl(e.target.value)}
        placeholder="http://localhost:3000"
        className="h-8 w-full min-w-0 rounded-lg bg-[var(--bg-surface)] px-2.5 font-mono text-xs text-[var(--text-primary)] ring-1 ring-inset ring-black/6 outline-none placeholder:text-[var(--text-muted)] focus:ring-violet-500/60 dark:ring-white/10 dark:focus:ring-violet-400/60"
      />
    </label>
  );

  const healButton = (
    <button
      type="button"
      disabled={runningHealLoop || runningE2e}
      onClick={() => void handleRunHealLoop(
        failedVerification
          ? failedVerification.browserInfo.mode === 'chromium-live' ? failedVerification.baseUrl : ''
          : liveBaseUrl
      )}
      className="inline-flex min-h-8 items-center justify-center gap-1.5 rounded-lg bg-violet-500/12 px-2.5 py-1.5 text-xs font-semibold text-violet-700 transition-colors hover:bg-violet-500/20 focus-visible:outline-2 focus-visible:outline-violet-500 disabled:opacity-55 dark:text-violet-200"
    >
      {runningHealLoop ? <Loader2 aria-hidden="true" className="h-3.5 w-3.5 animate-spin" /> : <Wand2 aria-hidden="true" className="h-3.5 w-3.5" />}
      {runningHealLoop ? 'Đang sửa và chạy lại…' : 'Thử sửa bằng AI và chạy lại'}
    </button>
  );

  return (
    <section aria-label="Tùy chọn và công cụ kiểm thử">
      {isLiveTarget && (
        <div className="flex min-w-0 items-center gap-2 px-4 pb-3 sm:px-5">
          {detectedServers.length > 0 ? (
            <>
              <span className="shrink-0 text-[11px] font-medium text-[var(--text-secondary)]">Server tìm thấy</span>
              <div className="flex min-w-0 items-center gap-1.5 overflow-x-auto">
                {detectedServers.map((srv) => {
                  const selected = normalizedLiveUrl === normalizeUrlForCompare(srv.url);
                  return (
                    <button
                      key={srv.url}
                      type="button"
                      aria-pressed={selected}
                      title={srv.url}
                      onClick={() => onSelectBaseUrl(srv.url)}
                      className={`inline-flex h-7 shrink-0 items-center gap-1.5 rounded-lg px-2 font-mono text-[11px] transition-colors focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-violet-500 ${
                        selected
                          ? 'bg-emerald-500/14 font-semibold text-emerald-800 dark:text-emerald-200'
                          : 'bg-[var(--bg-canvas)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]'
                      }`}
                    >
                      {selected ? <Check aria-hidden="true" className="h-3 w-3" /> : <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-emerald-500" />}
                      {formatCompactServerLabel(srv)}
                    </button>
                  );
                })}
              </div>
            </>
          ) : (
            <span className="text-[11px] text-[var(--text-secondary)]" aria-live="polite">
              {detectingServers ? 'Đang tìm server cục bộ…' : 'Chưa tìm thấy server cục bộ'}
            </span>
          )}
          <button
            type="button"
            disabled={detectingServers}
            onClick={() => void refreshDevServers(false)}
            title="Tìm lại server cục bộ"
            aria-label="Tìm lại server cục bộ"
            className="grid h-7 w-7 shrink-0 place-items-center rounded-lg text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] focus-visible:outline-2 focus-visible:outline-violet-500 disabled:opacity-55"
          >
            <RefreshCw aria-hidden="true" className={`h-3.5 w-3.5 ${detectingServers ? 'animate-spin' : ''}`} />
          </button>
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-1.5 border-t border-black/5 bg-[var(--bg-canvas)]/55 px-3.5 py-1.5 sm:px-4.5 dark:border-white/8">
        <div className="flex flex-wrap items-center gap-1">
          {([
            { value: 'options', title: 'Tùy chọn lượt chạy', icon: SlidersHorizontal },
            { value: 'tools', title: 'Công cụ', icon: Ellipsis }
          ] as const).map(({ value, title, icon: Icon }) => {
            const expanded = openPanel === value;
            return (
              <button
                key={value}
                type="button"
                aria-expanded={expanded}
                aria-controls={expanded ? panelId : undefined}
                onClick={() => handleTogglePanel(value)}
                className={`inline-flex min-h-8 items-center gap-1.5 rounded-lg px-2 text-xs font-medium transition-colors focus-visible:outline-2 focus-visible:outline-violet-500 ${
                  expanded
                    ? 'bg-[var(--bg-active)] text-violet-700 dark:text-violet-200'
                    : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                }`}
              >
                <Icon aria-hidden="true" className="h-3.5 w-3.5" />
                {title}
                {value === 'options' && activeOptionTags.length > 0 && (
                  <span className="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-violet-500/18 px-1 font-mono text-[10px] font-semibold text-violet-700 dark:text-violet-200">
                    {activeOptionTags.length}
                  </span>
                )}
                {expanded ? <ChevronUp aria-hidden="true" className="h-3.5 w-3.5 opacity-70" /> : <ChevronDown aria-hidden="true" className="h-3.5 w-3.5 opacity-70" />}
              </button>
            );
          })}
          {openPanel !== 'options' && activeOptionTags.length > 0 && (
            <div className="ml-1 flex flex-wrap items-center gap-1">
              {activeOptionTags.map((tag) => (
                <span
                  key={tag}
                  className="inline-flex items-center rounded-md bg-[var(--bg-surface)] px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--text-secondary)]"
                >
                  {tag}
                </span>
              ))}
            </div>
          )}
        </div>
        {(failedVerification || runningHealLoop) && healButton}
      </div>

      {(openPanel || inlineError || healResult || apiReport || exportResult || benchmarkReport) && (
        <div id={panelId} className="max-h-[min(42dvh,24rem)] space-y-3 overflow-y-auto border-t border-black/5 bg-[var(--bg-canvas)]/55 px-4 py-3 sm:px-5 dark:border-white/8">
          {openPanel === 'options' && (
            <div className="space-y-3">
              <div className="grid gap-2 sm:grid-cols-2">
                {onToggleSelfHealing && (
                  <label data-ui-guide="verification-self-healing" className="flex cursor-pointer items-start gap-2.5 rounded-xl bg-[var(--bg-surface)] px-3 py-2.5">
                    <input
                      type="checkbox"
                      checked={enableSelfHealing}
                      onChange={onToggleSelfHealing}
                      className="mt-0.5 size-4 shrink-0 accent-violet-600"
                    />
                    <span className="text-xs font-medium text-[var(--text-primary)]">
                      Tự chữa selector
                      <span className="mt-0.5 block text-[11px] font-normal text-[var(--text-secondary)]">
                        Tìm lại phần tử khi selector đổi.
                      </span>
                    </span>
                  </label>
                )}
                <div className="rounded-xl bg-[var(--bg-surface)] px-3 py-2.5">
                  <label className="flex cursor-pointer items-start gap-2.5">
                    <input
                      type="checkbox"
                      checked={includeBackendApi}
                      onChange={(e) => onToggleIncludeBackendApi(e.target.checked)}
                      className="mt-0.5 size-4 shrink-0 accent-violet-600"
                    />
                    <span className="text-xs font-medium text-[var(--text-primary)]">
                      Kiểm tra API cùng E2E
                      <span className="mt-0.5 block text-[11px] font-normal text-[var(--text-secondary)]">
                        Kiểm tra đăng nhập, dữ liệu và cấu trúc phản hồi.
                      </span>
                    </span>
                  </label>
                  {includeBackendApi && (
                    <div className="mt-2.5">
                      {apiUrlField}
                      {!isLiveTarget && !apiBaseUrl.trim() && (
                        <p className="mt-1.5 text-[11px] text-amber-800 dark:text-amber-300">Nhập URL backend để chạy kiểm tra API cùng PR Sandbox.</p>
                      )}
                    </div>
                  )}
                </div>
              </div>

              <div className="flex flex-wrap gap-1.5">
                <button
                  type="button"
                  aria-expanded={openDrawer === 'auth'}
                  onClick={() => handleToggleDrawer('auth')}
                  className="inline-flex min-h-8 min-w-0 items-center gap-1.5 rounded-lg bg-[var(--bg-surface)] px-2.5 text-xs font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)] aria-expanded:bg-[var(--bg-active)]"
                >
                  <KeyRound aria-hidden="true" className={`h-3.5 w-3.5 shrink-0 ${selectedProfile ? 'text-emerald-600 dark:text-emerald-300' : 'text-[var(--text-secondary)]'}`} />
                  <span className="truncate">{selectedProfile?.name ?? 'Phiên đăng nhập'}</span>
                  <ChevronDown aria-hidden="true" className="h-3 w-3 shrink-0 text-[var(--text-muted)]" />
                </button>
                <button
                  type="button"
                  aria-expanded={openDrawer === 'prd'}
                  onClick={() => handleToggleDrawer('prd')}
                  className="inline-flex min-h-8 items-center gap-1.5 rounded-lg bg-[var(--bg-surface)] px-2.5 text-xs font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)] aria-expanded:bg-[var(--bg-active)]"
                >
                  <FileText aria-hidden="true" className={`h-3.5 w-3.5 ${prdMarkdown.trim() ? 'text-violet-600 dark:text-violet-300' : 'text-[var(--text-secondary)]'}`} />
                  Yêu cầu kiểm thử (PRD)
                  {prdMarkdown.trim() && <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-violet-500" />}
                  <ChevronDown aria-hidden="true" className="h-3 w-3 text-[var(--text-muted)]" />
                </button>
              </div>
            </div>
          )}

          {openPanel === 'tools' && (
            <div className="grid gap-2 sm:grid-cols-2">
              <div className="flex min-w-0 flex-col items-start gap-2 rounded-xl bg-[var(--bg-surface)] p-3">
                <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
                  <Server aria-hidden="true" className="h-3.5 w-3.5 text-sky-700 dark:text-sky-300" />
                  Kiểm tra API riêng
                </span>
                <p className="-mt-1 text-[11px] text-[var(--text-secondary)]">Chạy ngay phần kiểm tra API, không cần chạy E2E.</p>
                <div className="w-full">{apiUrlField}</div>
                <button
                  type="button"
                  disabled={runningApiVerify}
                  onClick={() => void handleRunBackendApiVerify()}
                  className="inline-flex min-h-8 items-center gap-1.5 rounded-lg bg-sky-500/12 px-2.5 text-xs font-medium text-sky-800 transition-colors hover:bg-sky-500/20 disabled:opacity-55 dark:text-sky-200"
                >
                  {runningApiVerify && <Loader2 aria-hidden="true" className="h-3.5 w-3.5 animate-spin" />}
                  {runningApiVerify ? 'Đang kiểm tra API…' : 'Chạy kiểm tra API'}
                </button>
              </div>
              <div className="flex flex-col gap-1 rounded-xl bg-[var(--bg-surface)] p-1.5">
                {([
                  {
                    key: 'export',
                    icon: FileCode2,
                    tone: 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300',
                    busy: exportingSpec,
                    disabled: exportingSpec,
                    title: exportingSpec ? 'Đang xuất file Playwright…' : 'Xuất file Playwright vào repo',
                    hint: 'Lưu kịch bản thành .spec.ts để chạy lại hoặc dùng trong CI.',
                    onClick: () => void handleExportSpec()
                  },
                  {
                    key: 'benchmark',
                    icon: Gauge,
                    tone: 'bg-amber-500/12 text-amber-700 dark:text-amber-300',
                    busy: runningBenchmark,
                    disabled: runningBenchmark,
                    title: runningBenchmark ? 'Đang chạy benchmark mẫu…' : 'Chạy benchmark mẫu',
                    hint: 'Đo khả năng tự chữa trên bộ ca mẫu, không dùng code PR.',
                    onClick: () => void handleRunBenchmark()
                  },
                  ...(!failedVerification && !runningHealLoop
                    ? [{
                        key: 'heal',
                        icon: Wand2,
                        tone: 'bg-violet-500/12 text-violet-700 dark:text-violet-300',
                        busy: false,
                        disabled: runningE2e,
                        title: 'Thử sửa bằng AI và chạy lại',
                        hint: 'Sửa trong workspace tách riêng, bạn duyệt patch trước khi áp dụng.',
                        onClick: () => void handleRunHealLoop(liveBaseUrl)
                      }]
                    : [])
                ]).map(({ key, icon: Icon, tone, busy, disabled, title, hint, onClick }) => (
                  <button
                    key={key}
                    type="button"
                    disabled={disabled}
                    onClick={onClick}
                    className="flex min-w-0 items-center gap-2.5 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-[var(--bg-hover)] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-violet-500 disabled:opacity-55"
                  >
                    <span className={`grid h-7 w-7 shrink-0 place-items-center rounded-lg ${tone}`}>
                      {busy ? <Loader2 aria-hidden="true" className="h-3.5 w-3.5 animate-spin" /> : <Icon aria-hidden="true" className="h-3.5 w-3.5" />}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block text-xs font-medium text-[var(--text-primary)]">{title}</span>
                      <span className="mt-0.5 block truncate text-[11px] text-[var(--text-secondary)]">{hint}</span>
                    </span>
                  </button>
                ))}
              </div>
            </div>
          )}

          {inlineError && (
            <div
              role="alert"
              className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-rose-500/14 px-3 py-2 text-[11.5px] text-rose-700 dark:text-rose-300"
            >
              <div className="flex min-w-0 flex-1 items-center gap-2">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                <span className="break-words">{inlineError}</span>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                {onRunSandboxFallback &&
                  /url|econnrefused|timeout|không kết nối|unreachable/i.test(inlineError) && (
                    <button
                      type="button"
                      onClick={() => {
                        setInlineError(null);
                        onRunSandboxFallback();
                      }}
                      className="rounded-lg bg-[var(--bg-surface)] px-2.5 py-1 text-[10.5px] font-semibold text-sky-700 shadow-xs transition-colors hover:bg-[var(--bg-surface-2)] dark:text-sky-300"
                    >
                      Chạy PR Sandbox
                    </button>
                  )}
                <button
                  type="button"
                  onClick={() => setInlineError(null)}
                  aria-label="Đóng thông báo lỗi"
                  className="shrink-0 rounded-md p-0.5 hover:bg-rose-500/18"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          )}

          {/* Collapsible Drawer A: Auth Session (storageState) Manager */}
          {openPanel === 'options' && openDrawer === 'auth' && (
            <div className="flex flex-col gap-2.5 rounded-xl bg-[var(--bg-surface)] p-3 shadow-[var(--shadow-card)]">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Lock className="h-3.5 w-3.5 text-violet-600 dark:text-violet-300" />
                  <span className="text-xs font-semibold text-[var(--text-primary)]">
                    Quản lý phiên đăng nhập mã hóa (storageState)
                  </span>
                  {loadingProfiles && (
                    <Loader2 className="h-3 w-3 animate-spin text-[var(--text-muted)]" />
                  )}
                </div>

                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => setShowCaptureForm((v) => !v)}
                    className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-[11px] font-semibold transition-colors ${
                      showCaptureForm
                        ? 'bg-violet-500/18 text-violet-700 dark:text-violet-300'
                        : 'bg-violet-600 text-white hover:bg-violet-500 dark:bg-violet-500 dark:hover:bg-violet-400'
                    }`}
                  >
                    <Plus className="h-3 w-3" />
                    <span>Lưu phiên đăng nhập 1 lần</span>
                  </button>
                  <button
                    type="button"
                    disabled={loadingProfiles}
                    onClick={() => void refreshAuthProfiles()}
                    title="Tải lại danh sách phiên"
                    aria-label="Tải lại danh sách phiên"
                    className="inline-flex h-6 w-6 items-center justify-center rounded-lg bg-[var(--bg-surface-2)] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  >
                    <RefreshCw className={`h-3 w-3 ${loadingProfiles ? 'animate-spin' : ''}`} />
                  </button>
                  <button
                    type="button"
                    onClick={() => setOpenDrawer(null)}
                    aria-label="Đóng quản lý phiên"
                    className="inline-flex h-6 w-6 items-center justify-center rounded-lg text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>

              {/* Saved Session Pills */}
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => onSelectAuthProfileId(null)}
                  className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-[11px] font-semibold transition-all ${
                    selectedAuthProfileId === null
                      ? 'bg-violet-600 text-white shadow-xs dark:bg-violet-500'
                      : 'bg-[var(--bg-surface-2)]/85 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  <span>Không đăng nhập</span>
                </button>

                {authProfiles.map((profile) => {
                  const isActive = selectedAuthProfileId === profile.id;
                  const isDeleting = deletingProfileId === profile.id;
                  return (
                    <div
                      key={profile.id}
                      className={`inline-flex items-center gap-1 rounded-full pl-3 pr-1.5 py-1 text-[11px] transition-all ${
                        isActive
                          ? 'bg-emerald-600 text-white shadow-xs dark:bg-emerald-500'
                          : 'bg-[var(--bg-surface-2)]/85 text-[var(--text-primary)] hover:bg-[var(--bg-surface-2)]'
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() => onSelectAuthProfileId(profile.id)}
                        title={`${profile.baseUrl} · ${profile.cookieCount} cookies · ${profile.originCount} origins`}
                        className="inline-flex items-center gap-1.5 font-semibold"
                      >
                        <ShieldCheck className="h-3 w-3 shrink-0" />
                        <span>{profile.name}</span>
                        {profile.role && (
                          <span
                            className={`rounded-full px-1.5 py-0 font-mono text-[9.5px] ${
                              isActive
                                ? 'bg-white/20 text-white'
                                : 'bg-[var(--bg-canvas)]/80 text-[var(--text-secondary)]'
                            }`}
                          >
                            {profile.role}
                          </span>
                        )}
                        <span
                          className={`font-mono text-[9.5px] tabular-nums ${
                            isActive ? 'text-white/85' : 'text-[var(--text-muted)]'
                          }`}
                        >
                          {profile.cookieCount} cookies
                        </span>
                      </button>

                      <button
                        type="button"
                        disabled={Boolean(deletingProfileId)}
                        onClick={() => void handleDeleteAuthProfile(profile)}
                        title={`Xóa phiên ${profile.name}`}
                        aria-label={`Xóa phiên ${profile.name}`}
                        className={`ml-0.5 inline-flex h-5 w-5 items-center justify-center rounded-full transition-colors ${
                          isActive
                            ? 'text-white/80 hover:bg-white/20 hover:text-white'
                            : 'text-[var(--text-muted)] hover:bg-rose-500/18 hover:text-rose-600 dark:hover:text-rose-300'
                        }`}
                      >
                        {isDeleting ? (
                          <Loader2 className="h-2.5 w-2.5 animate-spin" />
                        ) : (
                          <Trash2 className="h-2.5 w-2.5" />
                        )}
                      </button>
                    </div>
                  );
                })}
              </div>

              {/* Inline 1-Time Chromium Login Capture Form */}
              {showCaptureForm && (
                <form
                  onSubmit={(e) => void handleCaptureAuthProfile(e)}
                  className="flex flex-col gap-2.5 rounded-xl bg-[var(--bg-elevated)]/90 p-3"
                >
                  <p className="text-[11px] leading-relaxed text-[var(--text-secondary)]">
                    PrismReview sẽ mở cửa sổ <strong className="text-[var(--text-primary)]">Chromium hiển thị trực tiếp</strong> để bạn đăng nhập 1 lần, sau đó tự động mã hóa &amp; lưu phiên (<code className="font-mono">storageState</code>) cho các lần xác minh sau.
                  </p>
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                    <label className="flex flex-col gap-1">
                      <span className="text-[10.5px] font-semibold text-[var(--text-muted)]">
                        Tên phiên *
                      </span>
                      <input
                        type="text"
                        required
                        value={captureName}
                        onChange={(e) => setCaptureName(e.target.value)}
                        placeholder="VD: Admin Staging"
                        className="rounded-lg bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none focus-visible:shadow-[0_0_0_2px_rgba(139,92,246,0.45)]"
                      />
                    </label>
                    <label className="flex flex-col gap-1">
                      <span className="text-[10.5px] font-semibold text-[var(--text-muted)]">
                        Vai trò (Role)
                      </span>
                      <input
                        type="text"
                        value={captureRole}
                        onChange={(e) => setCaptureRole(e.target.value)}
                        placeholder="VD: admin, manager, user"
                        className="rounded-lg bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none focus-visible:shadow-[0_0_0_2px_rgba(139,92,246,0.45)]"
                      />
                    </label>
                    <label className="flex flex-col gap-1">
                      <span className="text-[10.5px] font-semibold text-[var(--text-muted)]">
                        URL đăng nhập *
                      </span>
                      <input
                        type="text"
                        required
                        value={captureLoginUrl}
                        onChange={(e) => setCaptureLoginUrl(e.target.value)}
                        placeholder="http://localhost:4200/login"
                        className="rounded-lg bg-[var(--bg-surface)] px-2.5 py-1.5 font-mono text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none focus-visible:shadow-[0_0_0_2px_rgba(139,92,246,0.45)]"
                      />
                    </label>
                  </div>

                  <div className="flex items-center justify-end gap-2">
                    <button
                      type="button"
                      disabled={capturingAuth}
                      onClick={() => setShowCaptureForm(false)}
                      className="rounded-lg bg-[var(--bg-surface-2)] px-3 py-1.5 text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                    >
                      Hủy
                    </button>
                    <button
                      type="submit"
                      disabled={capturingAuth}
                      className="prism-btn-glow inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-[11px] font-semibold"
                    >
                      {capturingAuth ? (
                        <>
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          <span>Đang mở Chromium chờ đăng nhập...</span>
                        </>
                      ) : (
                        <>
                          <Play className="h-3.5 w-3.5" />
                          <span>Mở Chromium &amp; Lưu phiên</span>
                        </>
                      )}
                    </button>
                  </div>
                </form>
              )}
            </div>
          )}

          {/* Collapsible Drawer B: PRD / Intent Spec & Regression Memory */}
          {openPanel === 'options' && openDrawer === 'prd' && (
            <div className="flex flex-col gap-2.5 rounded-xl bg-[var(--bg-surface)] p-3 shadow-[var(--shadow-card)]">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <FileText className="h-3.5 w-3.5 text-violet-600 dark:text-violet-300" />
                  <span className="text-xs font-semibold text-[var(--text-primary)]">
                    Đặc tả PRD / Acceptance Criteria &amp; Ký ức Regression
                  </span>
                  <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/15 px-2 py-0.5 font-mono text-[10px] font-semibold tabular-nums text-amber-700 dark:text-amber-300">
                    <History className="h-3 w-3" />
                    <span>
                      {loadingMemory
                        ? 'Đang nạp...'
                        : `${regressionEntries.length} Regression Memory khớp`}
                    </span>
                  </span>
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  {/* AI Intent Planner Toggle */}
                  <button
                    type="button"
                    role="switch"
                    aria-checked={useAiPlanner}
                    onClick={() => setUseAiPlanner((v) => !v)}
                    className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-[11px] font-semibold transition-colors ${
                      useAiPlanner
                        ? 'bg-violet-500/16 text-violet-700 dark:text-violet-300'
                        : 'bg-[var(--bg-surface-2)] text-[var(--text-muted)]'
                    }`}
                  >
                    <Sparkles className="h-3 w-3" />
                    <span>AI Intent Planner: {useAiPlanner ? 'Bật' : 'Tắt'}</span>
                  </button>

                  <button
                    type="button"
                    disabled={generatingPrdPlan}
                    onClick={() => void handleGenerateIntentPlan()}
                    className="prism-btn-glow inline-flex items-center gap-1.5 rounded-lg px-3 py-1 text-[11px] font-semibold"
                  >
                    {generatingPrdPlan ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Sparkles className="h-3.5 w-3.5" />
                    )}
                    <span>
                      {generatingPrdPlan ? 'Đang sinh Test Plan...' : 'Sinh Test Plan theo PRD'}
                    </span>
                    <span className="rounded-full bg-white/20 px-1.5 py-0 font-mono text-[9.5px] font-bold">
                      {useAiPlanner ? 'AI' : '0 AI'}
                    </span>
                  </button>

                  <button
                    type="button"
                    disabled={loadingMemory}
                    onClick={() => void refreshRegressionMemory()}
                    title="Tải lại Regression Memory"
                    aria-label="Tải lại Regression Memory"
                    className="inline-flex h-6 w-6 items-center justify-center rounded-lg bg-[var(--bg-surface-2)] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  >
                    <RefreshCw className={`h-3 w-3 ${loadingMemory ? 'animate-spin' : ''}`} />
                  </button>

                  <button
                    type="button"
                    onClick={() => setOpenDrawer(null)}
                    aria-label="Đóng khung PRD"
                    className="inline-flex h-6 w-6 items-center justify-center rounded-lg text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>

              <div className="relative">
                <textarea
                  rows={4}
                  value={prdMarkdown}
                  onChange={(e) => onChangePrdMarkdown(e.target.value)}
                  placeholder="Dán mô tả PRD, Jira ticket hoặc Acceptance Criteria (Markdown)... Ví dụ:&#10;- Người dùng phải không gửi được đơn nếu tổng tiền <= 0&#10;- Vai trò Staff không được thấy nút Xóa tài khoản..."
                  className="w-full resize-y rounded-xl bg-[var(--bg-canvas)]/80 px-3 py-2 font-mono text-[11.5px] leading-relaxed text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none transition-shadow focus-visible:shadow-[0_0_0_2px_rgba(139,92,246,0.45)]"
                />
                {prdMarkdown.trim().length > 0 && (
                  <button
                    type="button"
                    onClick={() => onChangePrdMarkdown('')}
                    className="absolute right-2 top-2 rounded-md bg-[var(--bg-surface-2)] px-2 py-0.5 text-[10px] font-medium text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  >
                    Xóa
                  </button>
                )}
              </div>

              {generatedPlanMeta && (
                <div className="flex flex-wrap items-center gap-2 rounded-lg bg-emerald-500/12 px-2.5 py-1.5 text-[11px] text-emerald-700 dark:text-emerald-300">
                  <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                  <span>
                    Đã cập nhật Test Plan: <strong>{generatedPlanMeta.testCount} kịch bản</strong>
                    {generatedPlanMeta.featureCount > 0
                      ? ` · ${generatedPlanMeta.featureCount} tính năng PRD chuẩn hóa`
                      : ''}
                    {generatedPlanMeta.regressionCount > 0
                      ? ` · ${generatedPlanMeta.regressionCount} kịch bản từ Regression Memory`
                      : ''}
                  </span>
                </div>
              )}

              {/* Matched Regression Memory Chips */}
              {regressionEntries.length > 0 && (
                <div className="flex flex-col gap-1.5">
                  <div className="flex items-center justify-between">
                    <span className="text-[10.5px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                      Ký ức Regression tự động chèn vào Test Plan ({regressionEntries.length})
                    </span>
                    {regressionEntries.length > 6 && (
                      <button
                        type="button"
                        onClick={() => setShowAllMemory((v) => !v)}
                        className="text-[10.5px] font-medium text-violet-700 hover:underline dark:text-violet-300"
                      >
                        {showAllMemory ? 'Thu gọn' : `Xem tất cả (+${regressionEntries.length - 6})`}
                      </button>
                    )}
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {visibleMemoryEntries.map((entry) => {
                      const isDeleting = deletingMemoryId === entry.id;
                      return (
                        <span
                          key={entry.id}
                          title={`${entry.caughtBugSummary} (Route: ${entry.routePath} · Phát hiện ${entry.timesCaught} lần)`}
                          className="inline-flex max-w-full items-center gap-1.5 rounded-lg bg-[var(--bg-elevated)] py-1 pl-2 pr-1 text-[10.5px] text-[var(--text-secondary)]"
                        >
                          <code className="shrink-0 rounded bg-[var(--bg-surface-2)] px-1.5 py-0 font-mono text-[9.5px] text-[var(--text-primary)]">
                            {entry.routePath}
                          </code>
                          <span className="max-w-[220px] truncate font-medium text-[var(--text-primary)]">
                            {entry.title}
                          </span>
                          <span className="shrink-0 rounded-full bg-amber-500/16 px-1.5 font-mono text-[9.5px] font-semibold tabular-nums text-amber-700 dark:text-amber-300">
                            ×{entry.timesCaught}
                          </span>
                          <button
                            type="button"
                            disabled={Boolean(deletingMemoryId)}
                            onClick={() => void handleDeleteRegressionEntry(entry)}
                            title={`Xóa Regression Memory "${entry.title}"`}
                            aria-label={`Xóa Regression Memory ${entry.title}`}
                            className="ml-0.5 inline-flex h-4.5 w-4.5 shrink-0 items-center justify-center rounded-md text-[var(--text-muted)] transition-colors hover:bg-rose-500/18 hover:text-rose-600 disabled:opacity-50 dark:hover:text-rose-300"
                          >
                            {isDeleting ? (
                              <Loader2 className="h-2.5 w-2.5 animate-spin" />
                            ) : (
                              <Trash2 className="h-2.5 w-2.5" />
                            )}
                          </button>
                        </span>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Live Result Banner 1: Backend API Verification Pills */}
          {apiReport && (
            <div className="flex flex-col gap-2 rounded-xl bg-[var(--bg-surface)] px-3 py-2.5 shadow-[var(--shadow-card)]">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span
                    className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[10.5px] font-semibold ${
                      apiReport.status === 'passed'
                        ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                        : apiReport.status === 'failed'
                          ? 'bg-rose-500/15 text-rose-700 dark:text-rose-300'
                          : 'bg-[var(--bg-surface-2)] text-[var(--text-secondary)]'
                    }`}
                  >
                    <Server className="h-3 w-3" />
                    <span>
                      API Verify: {apiReport.totals.passed}/{apiReport.totals.total} đạt
                    </span>
                  </span>

                  {apiBucketStats.map((bucket) => {
                    const tone =
                      bucket.total === 0
                        ? 'bg-[var(--bg-surface-2)]/75 text-[var(--text-muted)]'
                        : bucket.failed > 0
                          ? 'bg-rose-500/15 text-rose-700 dark:text-rose-300'
                          : bucket.passed > 0
                            ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                            : 'bg-amber-500/15 text-amber-700 dark:text-amber-300';
                    return (
                      <span
                        key={bucket.key}
                        className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[10.5px] font-semibold ${tone}`}
                      >
                        {bucket.total > 0 &&
                          (bucket.failed > 0 ? (
                            <XCircle className="h-3 w-3" />
                          ) : (
                            <CheckCircle2 className="h-3 w-3" />
                          ))}
                        <span>{bucket.label}</span>
                        <span className="font-mono text-[10px] tabular-nums opacity-85">
                          {bucket.passed}/{bucket.total}
                        </span>
                      </span>
                    );
                  })}

                  <span className="inline-flex items-center gap-1 font-mono text-[10px] tabular-nums text-[var(--text-muted)]">
                    <Clock className="h-3 w-3" />
                    {apiReport.durationMs}ms
                  </span>
                </div>

                <div className="flex items-center gap-1.5">
                  {failedApiCases.length > 0 && (
                    <button
                      type="button"
                      onClick={() => setShowApiDetails((v) => !v)}
                      className="rounded-lg bg-[var(--bg-surface-2)] px-2 py-0.5 text-[10.5px] font-semibold text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                    >
                      {showApiDetails
                        ? 'Ẩn chi tiết lỗi'
                        : `Xem ${failedApiCases.length} lỗi API`}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setApiReport(null)}
                    aria-label="Đóng kết quả Backend API"
                    className="rounded-md p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>

              {showApiDetails && failedApiCases.length > 0 && (
                <div className="flex flex-col gap-1.5">
                  {failedApiCases.map((tc) => (
                    <div
                      key={tc.id}
                      className="flex flex-col gap-1 rounded-lg bg-rose-500/10 px-2.5 py-1.5 text-[11px]"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex min-w-0 items-center gap-1.5">
                          <span className="rounded bg-rose-500/18 px-1.5 py-0 font-mono text-[10px] font-bold text-rose-700 dark:text-rose-300">
                            {tc.method}
                          </span>
                          <code className="truncate font-mono text-[10.5px] font-semibold text-[var(--text-primary)]">
                            {tc.endpoint}
                          </code>
                          <span className="text-[10.5px] text-[var(--text-secondary)]">
                            · {tc.title}
                          </span>
                        </div>
                        <span className="shrink-0 font-mono text-[10px] tabular-nums text-rose-700 dark:text-rose-300">
                          Kỳ vọng [{tc.expectedStatus.join('/')}] · Nhận{' '}
                          {tc.actualStatus ?? 'ERR'}
                        </span>
                      </div>
                      {(tc.error || tc.schemaViolations.length > 0) && (
                        <p className="font-mono text-[10px] text-[var(--text-secondary)]">
                          {tc.error || tc.schemaViolations.join(' · ')}
                        </p>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Live Result Banner 2: Closed-Loop Auto-Heal Trace + 1-Click Apply Patches */}
          {healResult && (
            <div className="flex flex-col gap-2 rounded-xl bg-[var(--bg-surface)] px-3 py-2.5 shadow-[var(--shadow-card)]">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span
                    className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[10.5px] font-semibold ${
                      healResult.status === 'converged'
                        ? 'bg-emerald-500/16 text-emerald-700 dark:text-emerald-300'
                        : healResult.status === 'improved'
                          ? 'bg-sky-500/16 text-sky-700 dark:text-sky-300'
                          : healResult.status === 'failed'
                            ? 'bg-rose-500/16 text-rose-700 dark:text-rose-300'
                            : 'bg-amber-500/16 text-amber-700 dark:text-amber-300'
                    }`}
                  >
                    <Wand2 className="h-3 w-3" />
                    <span>
                      {healResult.status === 'converged'
                        ? 'Hội tụ Xanh'
                        : healResult.status === 'improved'
                          ? 'Đã cải thiện'
                          : healResult.status === 'failed'
                            ? 'Thất bại'
                            : 'Không thay đổi'}
                    </span>
                  </span>

                  <span className="inline-flex items-center gap-1 rounded-full bg-[var(--bg-elevated)] px-2.5 py-0.5 font-mono text-[11px] font-bold tabular-nums text-[var(--text-primary)]">
                    <span>{formatPct(healResult.baselinePassRate)}%</span>
                    <ArrowRight className="h-3 w-3 text-violet-500" />
                    <span className="text-emerald-600 dark:text-emerald-400">
                      {formatPct(healResult.finalPassRate)}%
                    </span>
                  </span>

                  <span className="rounded-full bg-[var(--bg-surface-2)] px-2 py-0.5 font-mono text-[10px] font-medium tabular-nums text-[var(--text-secondary)]">
                    {healResult.iterations.length} vòng · {uniqueHealChangedFilesCount} file thay đổi
                  </span>

                  <span className="inline-flex items-center gap-1 font-mono text-[10px] tabular-nums text-[var(--text-muted)]">
                    <Clock className="h-3 w-3" />
                    {Math.round(healResult.durationMs)}ms
                  </span>
                </div>

                <div className="flex items-center gap-1.5">
                  {appliedHealInfo ? (
                    <div className="flex items-center gap-1.5">
                      <span
                        title={`Backup ID: ${appliedHealInfo.backupId}`}
                        className="inline-flex items-center gap-1 rounded-lg bg-emerald-500/16 px-2.5 py-1 text-[11px] font-semibold text-emerald-700 dark:text-emerald-300"
                      >
                        <CheckCircle2 className="h-3.5 w-3.5" />
                        <span>Đã áp dụng {appliedHealInfo.appliedFiles.length} file</span>
                      </span>
                      <button
                        type="button"
                        disabled={undoingPatches}
                        onClick={() => void handleUndoHealPatches(appliedHealInfo.backupId)}
                        title={`Hoàn tác an toàn từ bản sao lưu ${appliedHealInfo.backupId}`}
                        className="inline-flex items-center gap-1 rounded-lg bg-amber-500/14 px-2.5 py-1 text-[11px] font-semibold text-amber-800 transition-colors hover:bg-amber-500/22 disabled:opacity-55 dark:text-amber-300"
                      >
                        {undoingPatches ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <RotateCcw className="h-3.5 w-3.5" />
                        )}
                        <span>{undoingPatches ? 'Đang hoàn tác...' : 'Hoàn tác (Undo)'}</span>
                      </button>
                    </div>
                  ) : (
                    healResult.filePatches.length > 0 && (
                      <button
                        type="button"
                        disabled={applyingPatches}
                        onClick={() => void handleApplyHealPatches()}
                        className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-1 text-[11px] font-semibold text-white shadow-xs transition-colors hover:bg-emerald-500 disabled:opacity-55 dark:bg-emerald-500 dark:hover:bg-emerald-400"
                      >
                        {applyingPatches ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <Check className="h-3.5 w-3.5" />
                        )}
                        <span>
                          {applyingPatches
                            ? 'Đang áp dụng...'
                            : `Áp dụng Patch (${healResult.filePatches.length})`}
                        </span>
                      </button>
                    )
                  )}

                  <button
                    type="button"
                    onClick={() => setHealResult(null)}
                    aria-label="Đóng kết quả Auto-Heal"
                    className="rounded-md p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>

              {(healResult.summary || healResult.error) && (
                <p
                  className={`text-[11px] leading-relaxed ${
                    healResult.error
                      ? 'text-rose-700 dark:text-rose-300'
                      : 'text-[var(--text-secondary)]'
                  }`}
                >
                  {healResult.error || healResult.summary}
                </p>
              )}

              {/* Iterations Trace */}
              {healResult.iterations.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {healResult.iterations.map((iter) => (
                    <div
                      key={iter.iteration}
                      title={iter.summary}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--bg-elevated)] px-2.5 py-1 text-[10.5px]"
                    >
                      <span className="font-mono font-semibold text-[var(--text-primary)]">
                        Vòng #{iter.iteration}
                      </span>
                      <span className="font-mono tabular-nums text-[var(--text-secondary)]">
                        {iter.failedBefore}→{iter.failedAfter} lỗi
                      </span>
                      <span
                        className={`rounded-full px-1.5 py-0 font-mono text-[9.5px] font-semibold ${
                          iter.tscPassed
                            ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                            : 'bg-rose-500/15 text-rose-700 dark:text-rose-300'
                        }`}
                      >
                        tsc {iter.tscPassed ? '✓' : '✗'}
                      </span>
                      <span className="font-mono text-[10px] text-[var(--text-muted)]">
                        {iter.changedFiles.length} file
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Live Result Banner 3: Exported .spec.ts Confirmation */}
          {exportResult && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-emerald-500/12 px-3 py-2 text-[11px] text-emerald-800 dark:text-emerald-200">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
                <span className="font-semibold">Đã xuất Playwright Spec:</span>
                <code className="truncate rounded-md bg-[var(--bg-surface)]/85 px-2 py-0.5 font-mono text-[10.5px] text-[var(--text-primary)]">
                  {exportResult.relativePath}
                </code>
                <span className="font-mono text-[10px] tabular-nums opacity-85">
                  {exportResult.testCount} kịch bản · {formatBytes(exportResult.bytesWritten)}
                </span>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => void handleCopyExportPath()}
                  className="inline-flex items-center gap-1 rounded-lg bg-emerald-500/18 px-2 py-0.5 text-[10.5px] font-semibold transition-colors hover:bg-emerald-500/26"
                >
                  {copiedExportPath ? (
                    <Check className="h-3 w-3" />
                  ) : (
                    <Copy className="h-3 w-3" />
                  )}
                  <span>{copiedExportPath ? 'Đã chép' : 'Chép path'}</span>
                </button>
                <button
                  type="button"
                  onClick={() => setExportResult(null)}
                  aria-label="Đóng thông báo xuất spec"
                  className="rounded-md p-0.5 opacity-75 hover:opacity-100"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          )}

          {/* Live Result Banner 4: Synthetic Verification Benchmark Metric Strip */}
          {benchmarkReport && benchmarkRates && (
            <div className="flex flex-col gap-2 rounded-xl bg-[var(--bg-surface)] px-3 py-2.5 shadow-[var(--shadow-card)]">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="inline-flex items-center gap-1 rounded-full bg-violet-500/15 px-2.5 py-0.5 text-[10.5px] font-semibold text-violet-700 dark:text-violet-300">
                    <Activity className="h-3 w-3" />
                    <span>Synthetic Benchmark</span>
                  </span>

                  <span className="inline-flex items-center gap-1 rounded-full bg-[var(--bg-elevated)] px-2.5 py-0.5 font-mono text-[11px] font-bold tabular-nums text-[var(--text-primary)]">
                    <span>Baseline {formatPct(benchmarkRates.baseline)}%</span>
                    <ArrowRight className="h-3 w-3 text-violet-500" />
                    <span>Final {formatPct(benchmarkRates.final)}%</span>
                  </span>

                  <span
                    className={`rounded-full px-2.5 py-0.5 font-mono text-[10.5px] font-bold tabular-nums ${
                      benchmarkRates.delta >= 0
                        ? 'bg-emerald-500/16 text-emerald-700 dark:text-emerald-300'
                        : 'bg-rose-500/16 text-rose-700 dark:text-rose-300'
                    }`}
                  >
                    {benchmarkRates.delta >= 0 ? '+' : ''}
                    {formatPct(benchmarkRates.delta)}%
                  </span>

                  <span className="inline-flex items-center gap-1 rounded-full bg-[var(--bg-surface-2)] px-2 py-0.5 font-mono text-[10px] font-medium tabular-nums text-[var(--text-secondary)]">
                    <Clock className="h-3 w-3" />
                    <span>{Math.round(benchmarkReport.avgDurationMs)} ms</span>
                  </span>

                  <span className="font-mono text-[10px] tabular-nums text-[var(--text-muted)]">
                    {benchmarkReport.cases.filter((c) => c.passed).length}/
                    {benchmarkReport.cases.length} cases mẫu đạt
                  </span>
                </div>

                <div className="flex items-center gap-1.5">
                  {benchmarkReport.cases.length > 0 && (
                    <button
                      type="button"
                      onClick={() => setShowBenchmarkCases((v) => !v)}
                      className="rounded-lg bg-[var(--bg-surface-2)] px-2 py-0.5 text-[10.5px] font-semibold text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                    >
                      {showBenchmarkCases ? 'Ẩn cases' : 'Chi tiết'}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setBenchmarkReport(null)}
                    aria-label="Đóng kết quả Benchmark"
                    className="rounded-md p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>

              <p className="text-[10.5px] leading-relaxed text-[var(--text-muted)]">
                Kiểm chuẩn tổng hợp trên bộ fixture mẫu nội bộ (synthetic cases) nhằm đo năng lực hội tụ của Auto-Heal — không phản ánh kết quả runtime thực tế của PR hiện tại.
              </p>

              {showBenchmarkCases && benchmarkReport.cases.length > 0 && (
                <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2 lg:grid-cols-3">
                  {benchmarkReport.cases.map((bc) => (
                    <div
                      key={bc.id}
                      className="flex items-center justify-between gap-2 rounded-lg bg-[var(--bg-elevated)] px-2.5 py-1.5 text-[10.5px]"
                    >
                      <div className="flex min-w-0 items-center gap-1.5">
                        {bc.passed ? (
                          <CheckCircle2 className="h-3 w-3 shrink-0 text-emerald-500" />
                        ) : (
                          <XCircle className="h-3 w-3 shrink-0 text-rose-500" />
                        )}
                        <span className="truncate font-medium text-[var(--text-primary)]">
                          {bc.name}
                        </span>
                      </div>
                      <span className="shrink-0 font-mono text-[10px] tabular-nums text-[var(--text-secondary)]">
                        {formatPct(bc.baselinePassRate)}%→{formatPct(bc.finalPassRate)}% ·{' '}
                        {bc.durationMs}ms
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
};
