import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Bug,
  Camera,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Code2,
  Columns2,
  Copy,
  Cpu,
  ExternalLink,
  Eye,
  FileCode2,
  FlaskConical,
  Globe,
  Layers,
  Loader2,
  Maximize2,
  Moon,
  MoveHorizontal,
  Network,
  Play,
  Plug,
  RefreshCw,
  ScanEye,
  ShieldCheck,
  Sparkles,
  SplitSquareHorizontal,
  Sun,
  Terminal,
  Undo2,
  Wand2,
  X,
  XCircle,
  Zap
} from 'lucide-react';
import type {
  McpConfigResponse,
  McpToolInfo,
  PrRuntimeVerificationRun,
  PrTestCase,
  PrTestCaseCategory,
  PrTestCaseResult,
  PrTestPlan,
  ReviewRun,
  RuntimeDiagnosticEvent,
  SelfHealingProposal,
  SelfHealingReport,
  SelfHealingStrategy,
  VisualDiffEntry,
  VisualRegressionReport
} from '@prism/shared';
import { apiClient } from '../api/client';

export type VerificationStudioTab = 'e2e' | 'self-healing' | 'visual-diff' | 'mcp';

export interface VerificationStudioModalProps {
  open: boolean;
  run: ReviewRun | null;
  theme: 'dark' | 'light';
  initialTab?: VerificationStudioTab;
  editorLabel?: string;
  onClose: () => void;
  onOpenInEditor?: (filePath: string, line?: number) => void;
  onJumpToFile?: (filePath: string) => void;
  onNotify?: (toast: {
    kind: 'success' | 'error' | 'info';
    title: string;
    description?: string;
    action?: { label: string; onClick: () => void };
  }) => void;
}

type VisualViewMode = 'slider' | 'diff' | 'side-by-side';
type McpClientTab = 'claude' | 'cursor' | 'codex';

interface LightboxImage {
  src: string;
  title: string;
  subtitle?: string;
}

const CATEGORY_META: Record<PrTestCaseCategory, { label: string; badgeClass: string }> = {
  'route-smoke': {
    label: 'Route Smoke',
    badgeClass: 'bg-sky-500/14 text-sky-700 dark:text-sky-300'
  },
  'component-interaction': {
    label: 'Tương tác UI',
    badgeClass: 'bg-violet-500/14 text-violet-700 dark:text-violet-300'
  },
  'api-contract': {
    label: 'API Contract',
    badgeClass: 'bg-indigo-500/14 text-indigo-700 dark:text-indigo-300'
  },
  'console-health': {
    label: 'Console Health',
    badgeClass: 'bg-emerald-500/14 text-emerald-700 dark:text-emerald-300'
  },
  'visual-check': {
    label: 'Visual Check',
    badgeClass: 'bg-amber-500/14 text-amber-700 dark:text-amber-300'
  }
};

const PRIORITY_META: Record<PrTestCase['priority'], { label: string; badgeClass: string }> = {
  critical: {
    label: 'Critical',
    badgeClass: 'bg-rose-500/15 text-rose-700 dark:text-rose-300'
  },
  high: {
    label: 'High',
    badgeClass: 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
  },
  medium: {
    label: 'Medium',
    badgeClass: 'bg-sky-500/14 text-sky-700 dark:text-sky-300'
  }
};

const STRATEGY_META: Record<SelfHealingStrategy, { label: string; badgeClass: string }> = {
  'data-testid': {
    label: 'data-testid',
    badgeClass: 'bg-emerald-500/14 text-emerald-700 dark:text-emerald-300'
  },
  'aria-role': {
    label: 'aria-role',
    badgeClass: 'bg-sky-500/14 text-sky-700 dark:text-sky-300'
  },
  'pr-diff-rename': {
    label: 'pr-diff-rename',
    badgeClass: 'bg-violet-500/14 text-violet-700 dark:text-violet-300'
  },
  'label-text': {
    label: 'label-text',
    badgeClass: 'bg-indigo-500/14 text-indigo-700 dark:text-indigo-300'
  },
  'css-similarity': {
    label: 'css-similarity',
    badgeClass: 'bg-amber-500/14 text-amber-700 dark:text-amber-300'
  }
};

const ROOT_CAUSE_LAYER_LABEL: Record<
  NonNullable<PrTestCaseResult['rootCause']>['layer'],
  string
> = {
  'ui-dom': 'UI / DOM',
  'client-runtime': 'Client Runtime',
  'api-network': 'API / Network',
  'selector-drift': 'Selector Drift',
  unknown: 'Không xác định'
};

const MCP_CATEGORY_META: Record<McpToolInfo['category'], { label: string; badgeClass: string }> = {
  review: {
    label: 'Review',
    badgeClass: 'bg-violet-500/14 text-violet-700 dark:text-violet-300'
  },
  archify: {
    label: 'Archify',
    badgeClass: 'bg-sky-500/14 text-sky-700 dark:text-sky-300'
  },
  testsprite: {
    label: 'TestSprite',
    badgeClass: 'bg-emerald-500/14 text-emerald-700 dark:text-emerald-300'
  },
  autify: {
    label: 'Autify',
    badgeClass: 'bg-amber-500/14 text-amber-700 dark:text-amber-300'
  }
};

const FRAMEWORK_LABEL: Record<PrTestPlan['detectedFramework'], string> = {
  angular: 'Angular',
  react: 'React',
  vue: 'Vue',
  vite: 'Vite',
  generic: 'Web App'
};

const VISUAL_STATUS_META: Record<
  VisualDiffEntry['status'],
  { label: string; dotClass: string; badgeClass: string }
> = {
  identical: {
    label: 'Giống hệt',
    dotClass: 'bg-emerald-500',
    badgeClass: 'bg-emerald-500/14 text-emerald-700 dark:text-emerald-300'
  },
  'minor-shift': {
    label: 'Dịch chuyển nhẹ',
    dotClass: 'bg-amber-500',
    badgeClass: 'bg-amber-500/14 text-amber-700 dark:text-amber-300'
  },
  'regression-alert': {
    label: 'Cảnh báo vỡ layout',
    dotClass: 'bg-rose-500',
    badgeClass: 'bg-rose-500/14 text-rose-700 dark:text-rose-300'
  }
};

function normalizeConfidence(value: number): number {
  const raw = value <= 1 ? value * 100 : value;
  return Math.max(0, Math.min(100, Math.round(raw)));
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      return ok;
    } catch {
      return false;
    }
  }
}

export const VerificationStudioModal: React.FC<VerificationStudioModalProps> = ({
  open,
  run,
  theme,
  initialTab = 'e2e',
  editorLabel,
  onClose,
  onOpenInEditor,
  onJumpToFile,
  onNotify
}) => {
  const [activeTab, setActiveTab] = useState<VerificationStudioTab>(initialTab);
  const [lightbox, setLightbox] = useState<LightboxImage | null>(null);

  // Per-run caches so switching tabs or reopening the modal for the same run stays instant
  const testPlanCacheRef = useRef<Map<string, PrTestPlan>>(new Map());
  const verificationCacheRef = useRef<Map<string, PrRuntimeVerificationRun>>(new Map());
  const selfHealingCacheRef = useRef<Map<string, SelfHealingReport>>(new Map());
  const visualReportCacheRef = useRef<Map<string, VisualRegressionReport>>(new Map());
  const visualAutoTriggeredRef = useRef<Set<string>>(new Set());
  const mcpConfigCacheRef = useRef<McpConfigResponse | null>(null);

  // Tab 1 — TestSprite E2E Runtime state (hydrated synchronously from prefetch cache when available)
  const initialPrefetchedPlan = run?.id ? apiClient.peekTestPlan(run.id) : null;
  const initialPrefetchedHealing = run?.id ? apiClient.peekSelfHealing(run.id) : null;
  const initialPrefetchedMcp = apiClient.peekMcpConfig();

  const [testPlan, setTestPlan] = useState<PrTestPlan | null>(() => initialPrefetchedPlan);
  const [loadingPlan, setLoadingPlan] = useState(false);
  const [planError, setPlanError] = useState<string | null>(null);
  const [devServerUrl, setDevServerUrl] = useState('');
  const [enableSelfHealing, setEnableSelfHealing] = useState(true);
  const [runningE2e, setRunningE2e] = useState(false);
  const [verification, setVerification] = useState<PrRuntimeVerificationRun | null>(null);
  const [e2eError, setE2eError] = useState<string | null>(null);
  const [selectedTestCaseId, setSelectedTestCaseId] = useState<string | null>(
    () => initialPrefetchedPlan?.testCases[0]?.id ?? null
  );
  const [showFullSpec, setShowFullSpec] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  // Tab 2 — Autify Self-Healing state
  const [selfHealingReport, setSelfHealingReport] = useState<SelfHealingReport | null>(
    () => initialPrefetchedHealing
  );
  const [loadingSelfHealing, setLoadingSelfHealing] = useState(false);
  const [selfHealingError, setSelfHealingError] = useState<string | null>(null);
  const [appliedPatches, setAppliedPatches] = useState<Record<string, string>>({});
  const [patchingIds, setPatchingIds] = useState<Record<string, boolean>>({});
  const [undoingIds, setUndoingIds] = useState<Record<string, boolean>>({});

  // Tab 3 — Visual Regression Before/After Split Slider state
  const [visualReport, setVisualReport] = useState<VisualRegressionReport | null>(null);
  const [loadingVisual, setLoadingVisual] = useState(false);
  const [visualError, setVisualError] = useState<string | null>(null);
  const [visualBaseUrl, setVisualBaseUrl] = useState('');
  const [visualHeadUrl, setVisualHeadUrl] = useState('');
  const [showVisualUrls, setShowVisualUrls] = useState(false);
  const [visualTheme, setVisualTheme] = useState<'dark' | 'light'>(theme);
  const [selectedVisualId, setSelectedVisualId] = useState<string | null>(null);
  const [visualMode, setVisualMode] = useState<VisualViewMode>('slider');
  const [sliderPos, setSliderPos] = useState<number>(42);
  const sliderContainerRef = useRef<HTMLDivElement | null>(null);
  const sliderClipRef = useRef<HTMLDivElement | null>(null);
  const sliderDividerRef = useRef<HTMLDivElement | null>(null);
  const sliderHandleRef = useRef<HTMLDivElement | null>(null);
  const sliderPctLabelRef = useRef<HTMLSpanElement | null>(null);
  const sliderRangeRef = useRef<HTMLInputElement | null>(null);
  const sliderDraggingRef = useRef<boolean>(false);
  const sliderRectRef = useRef<DOMRect | null>(null);
  const sliderLivePosRef = useRef<number>(42);

  // Tab 4 — MCP Server state
  const [mcpConfig, setMcpConfig] = useState<McpConfigResponse | null>(() => initialPrefetchedMcp);
  const [loadingMcp, setLoadingMcp] = useState(false);
  const [mcpError, setMcpError] = useState<string | null>(null);
  const [mcpClientTab, setMcpClientTab] = useState<McpClientTab>('claude');

  const runId = run?.id ?? null;

  const markCopied = useCallback((key: string) => {
    setCopiedKey(key);
    window.setTimeout(() => {
      setCopiedKey((prev) => (prev === key ? null : prev));
    }, 1800);
  }, []);

  const handleCopy = useCallback(
    async (key: string, text: string, successTitle: string, description?: string) => {
      const ok = await copyText(text);
      if (ok) {
        markCopied(key);
        onNotify?.({ kind: 'success', title: successTitle, description });
      } else {
        onNotify?.({ kind: 'error', title: 'Không thể copy vào clipboard' });
      }
    },
    [markCopied, onNotify]
  );

  // Sync initialTab & theme when modal opens
  useEffect(() => {
    if (!open) return;
    setActiveTab(initialTab);
    setVisualTheme(theme);
    setLightbox(null);
  }, [open, initialTab, theme]);

  // ESC closes lightbox first, then modal
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        if (lightbox) {
          setLightbox(null);
        } else {
          onClose();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, lightbox, onClose]);

  // Load Tab 1 (Test Plan), Tab 2 (Self-Healing), and Tab 4 (MCP Config) on open
  useEffect(() => {
    if (!open) return;
    let cancelled = false;

    // MCP config (global, cached once — check client prefetch cache synchronously first)
    const cachedMcp = mcpConfigCacheRef.current ?? apiClient.peekMcpConfig();
    if (cachedMcp) {
      mcpConfigCacheRef.current = cachedMcp;
      setMcpConfig(cachedMcp);
    } else {
      setLoadingMcp(true);
      setMcpError(null);
      apiClient
        .getMcpConfig()
        .then((cfg) => {
          if (cancelled) return;
          mcpConfigCacheRef.current = cfg;
          setMcpConfig(cfg);
        })
        .catch((err) => {
          if (cancelled) return;
          setMcpError(
            err instanceof Error ? err.message : 'Không thể tải cấu hình PrismReview MCP Server'
          );
        })
        .finally(() => {
          if (!cancelled) setLoadingMcp(false);
        });
    }

    if (!runId) {
      setTestPlan(null);
      setVerification(null);
      setSelfHealingReport(null);
      setVisualReport(null);
      return () => {
        cancelled = true;
      };
    }

    // Restore cached runtime verification & visual diff for this runId
    const cachedVerification = verificationCacheRef.current.get(runId) ?? null;
    setVerification(cachedVerification);
    setE2eError(null);

    const cachedVisual = visualReportCacheRef.current.get(runId) ?? null;
    setVisualReport(cachedVisual);
    setSelectedVisualId(cachedVisual?.entries[0]?.id ?? null);
    sliderLivePosRef.current = 42;
    setSliderPos(42);
    setVisualError(null);

    // Tab 1: Auto-fetch PR Test Plan (cached per runId + idle prefetch cache)
    const cachedPlan = testPlanCacheRef.current.get(runId) ?? apiClient.peekTestPlan(runId);
    if (cachedPlan) {
      testPlanCacheRef.current.set(runId, cachedPlan);
      setTestPlan(cachedPlan);
      setSelectedTestCaseId((prev) =>
        prev && cachedPlan.testCases.some((tc) => tc.id === prev)
          ? prev
          : (cachedPlan.testCases[0]?.id ?? null)
      );
      setPlanError(null);
    } else {
      setLoadingPlan(true);
      setPlanError(null);
      setTestPlan(null);
      apiClient
        .generateTestPlan(runId)
        .then((plan) => {
          if (cancelled) return;
          testPlanCacheRef.current.set(runId, plan);
          setTestPlan(plan);
          setSelectedTestCaseId(plan.testCases[0]?.id ?? null);
        })
        .catch((err) => {
          if (cancelled) return;
          setPlanError(
            err instanceof Error ? err.message : 'Không thể sinh kế hoạch kiểm thử PR Test Plan'
          );
        })
        .finally(() => {
          if (!cancelled) setLoadingPlan(false);
        });
    }

    // Tab 2: Auto-fetch Autify Self-Healing analysis (cached per runId + idle prefetch cache)
    const cachedHealing =
      selfHealingCacheRef.current.get(runId) ?? apiClient.peekSelfHealing(runId);
    if (cachedHealing) {
      selfHealingCacheRef.current.set(runId, cachedHealing);
      setSelfHealingReport(cachedHealing);
      setSelfHealingError(null);
      const preApplied: Record<string, string> = {};
      for (const p of cachedHealing.proposals) {
        if (p.appliedPatchId) preApplied[p.id] = p.appliedPatchId;
      }
      if (Object.keys(preApplied).length > 0) {
        setAppliedPatches((prev) => ({ ...preApplied, ...prev }));
      }
    } else {
      setLoadingSelfHealing(true);
      setSelfHealingError(null);
      setSelfHealingReport(null);
      apiClient
        .analyzeSelfHealing(runId)
        .then((report) => {
          if (cancelled) return;
          selfHealingCacheRef.current.set(runId, report);
          setSelfHealingReport(report);
          const preApplied: Record<string, string> = {};
          for (const p of report.proposals) {
            if (p.appliedPatchId) preApplied[p.id] = p.appliedPatchId;
          }
          if (Object.keys(preApplied).length > 0) {
            setAppliedPatches((prev) => ({ ...preApplied, ...prev }));
          }
        })
        .catch((err) => {
          if (cancelled) return;
          setSelfHealingError(
            err instanceof Error ? err.message : 'Không thể quét selector .spec trong PR'
          );
        })
        .finally(() => {
          if (!cancelled) setLoadingSelfHealing(false);
        });
    }

    return () => {
      cancelled = true;
    };
  }, [open, runId]);

  const handleRunVisualRegression = useCallback(
    async (overrideTheme?: 'dark' | 'light') => {
      if (!runId) return;
      setLoadingVisual(true);
      setVisualError(null);
      const targetTheme = overrideTheme ?? visualTheme;
      try {
        const report = await apiClient.runVisualRegression(runId, {
          baseUrl: visualBaseUrl.trim() || undefined,
          headUrl: visualHeadUrl.trim() || undefined,
          theme: targetTheme
        });
        visualReportCacheRef.current.set(runId, report);
        setVisualReport(report);
        setSelectedVisualId(report.entries[0]?.id ?? null);
        applySliderDomPosition(42);
        setSliderPos(42);
      } catch (err) {
        const msg =
          err instanceof Error ? err.message : 'Không thể chụp và so sánh Visual Diff';
        setVisualError(msg);
        onNotify?.({
          kind: 'error',
          title: 'Chụp Visual Diff thất bại',
          description: msg
        });
      } finally {
        setLoadingVisual(false);
      }
    },
    [runId, visualBaseUrl, visualHeadUrl, visualTheme, onNotify]
  );

  // Auto-trigger 1 initial Chromium Sandbox Visual Diff the first time user opens Tab 3
  useEffect(() => {
    if (!open || !runId || activeTab !== 'visual-diff') return;
    if (visualReportCacheRef.current.has(runId)) return;
    if (visualAutoTriggeredRef.current.has(runId)) return;
    visualAutoTriggeredRef.current.add(runId);
    void handleRunVisualRegression(theme);
  }, [open, runId, activeTab, theme, handleRunVisualRegression]);

  const handleRunE2e = async () => {
    if (!runId || runningE2e) return;
    setRunningE2e(true);
    setE2eError(null);
    setShowFullSpec(false);
    try {
      const result = await apiClient.runRuntimeVerification(runId, {
        baseUrl: devServerUrl.trim() || undefined,
        enableSelfHealing
      });
      verificationCacheRef.current.set(runId, result);
      setVerification(result);
      if (result.results.length > 0) {
        const firstFailed = result.results.find((r) => r.status === 'failed');
        const firstHealed = result.results.find((r) => r.status === 'healed');
        const target = firstFailed ?? firstHealed ?? result.results[0];
        if (target) setSelectedTestCaseId(target.testCaseId);
      }
      onNotify?.({
        kind: result.totals.failed > 0 ? 'error' : 'success',
        title:
          result.totals.failed > 0
            ? `Chromium E2E: ${result.totals.failed}/${result.totals.total} kịch bản lỗi`
            : result.totals.healed > 0
              ? `Chromium E2E Xanh · Autify tự chữa ${result.totals.healed} kịch bản`
              : `Chromium E2E Pass ${result.totals.passed}/${result.totals.total}`,
        description: `${result.browserInfo.mode === 'chromium-live' ? 'Chromium Live' : 'Chromium Sandbox'} · ${formatDuration(result.durationMs)}`
      });
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : 'Chạy xác minh Chromium E2E thất bại';
      setE2eError(msg);
      onNotify?.({
        kind: 'error',
        title: 'Chạy Chromium E2E thất bại',
        description: msg
      });
    } finally {
      setRunningE2e(false);
    }
  };

  const handleRescanSelfHealing = async () => {
    if (!runId || loadingSelfHealing) return;
    setLoadingSelfHealing(true);
    setSelfHealingError(null);
    try {
      const report = await apiClient.analyzeSelfHealing(runId, { force: true });
      selfHealingCacheRef.current.set(runId, report);
      setSelfHealingReport(report);
      onNotify?.({
        kind: 'info',
        title: `Đã quét ${report.scannedSpecFiles} file .spec`,
        description:
          report.brokenSelectorsFound > 0
            ? `Phát hiện ${report.brokenSelectorsFound} selector cần tự chữa`
            : 'Tất cả selector đều tương thích với thay đổi PR'
      });
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : 'Không thể quét lại selector .spec';
      setSelfHealingError(msg);
      onNotify?.({
        kind: 'error',
        title: 'Quét Self-Healing thất bại',
        description: msg
      });
    } finally {
      setLoadingSelfHealing(false);
    }
  };

  const handleUndoProposal = useCallback(
    async (proposalId: string, patchId: string) => {
      setUndoingIds((prev) => ({ ...prev, [proposalId]: true }));
      try {
        const res = await apiClient.undoLocalPatch(patchId);
        setAppliedPatches((prev) => {
          const next = { ...prev };
          delete next[proposalId];
          return next;
        });
        onNotify?.({
          kind: 'info',
          title: 'Đã hoàn tác bản vá selector',
          description: res.filePath
        });
      } catch (err) {
        onNotify?.({
          kind: 'error',
          title: 'Hoàn tác thất bại',
          description: err instanceof Error ? err.message : 'Không thể hoàn tác file'
        });
      } finally {
        setUndoingIds((prev) => ({ ...prev, [proposalId]: false }));
      }
    },
    [onNotify]
  );

  const handleApplyProposal = async (proposal: SelfHealingProposal) => {
    if (!runId || patchingIds[proposal.id]) return;
    setPatchingIds((prev) => ({ ...prev, [proposal.id]: true }));
    try {
      const res = await apiClient.applySelfHealing(runId, { proposal });
      const patchId = res.patch.patchId;
      setAppliedPatches((prev) => ({ ...prev, [proposal.id]: patchId }));
      onNotify?.({
        kind: 'success',
        title: `Đã vá selector trong ${proposal.specFilePath.split('/').pop() ?? proposal.specFilePath}`,
        description: `Dòng ${proposal.specLine} · ${proposal.originalSelector} → ${proposal.healedSelector}`,
        action: {
          label: 'Hoàn tác',
          onClick: () => {
            void handleUndoProposal(proposal.id, patchId);
          }
        }
      });
    } catch (err) {
      onNotify?.({
        kind: 'error',
        title: 'Vá file .spec.ts thất bại',
        description: err instanceof Error ? err.message : 'Không thể ghi bản vá vào file'
      });
    } finally {
      setPatchingIds((prev) => ({ ...prev, [proposal.id]: false }));
    }
  };

  // Interactive split slider — direct DOM style updates during pointer drag for locked 60 FPS
  // with zero per-pixel React re-renders and zero per-move layout reflows
  const applySliderDomPosition = useCallback((pct: number) => {
    const clamped = Math.max(0, Math.min(100, pct));
    sliderLivePosRef.current = clamped;
    if (sliderClipRef.current) {
      sliderClipRef.current.style.clipPath = `inset(0 ${100 - clamped}% 0 0)`;
    }
    if (sliderDividerRef.current) {
      sliderDividerRef.current.style.left = `${clamped}%`;
    }
    const rounded = Math.round(clamped);
    if (sliderPctLabelRef.current) {
      sliderPctLabelRef.current.textContent = `Kéo thanh giữa · ${rounded}% / ${100 - rounded}%`;
    }
    if (sliderRangeRef.current) {
      sliderRangeRef.current.value = String(rounded);
    }
  }, []);

  const updateSliderFromClientX = useCallback(
    (clientX: number, cachedRect?: DOMRect | null) => {
      const rect = cachedRect ?? sliderContainerRef.current?.getBoundingClientRect() ?? null;
      if (!rect || rect.width <= 0) return;
      const pct = ((clientX - rect.left) / rect.width) * 100;
      applySliderDomPosition(pct);
    },
    [applySliderDomPosition]
  );

  const handleSliderPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    sliderDraggingRef.current = true;
    const rect = sliderContainerRef.current?.getBoundingClientRect() ?? null;
    sliderRectRef.current = rect;
    if (sliderHandleRef.current) {
      sliderHandleRef.current.classList.remove('scale-100');
      sliderHandleRef.current.classList.add('scale-110');
    }
    updateSliderFromClientX(e.clientX, rect);
  };

  const handleSliderPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!sliderDraggingRef.current) return;
    updateSliderFromClientX(e.clientX, sliderRectRef.current);
  };

  const handleSliderPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    if (!sliderDraggingRef.current) return;
    sliderDraggingRef.current = false;
    sliderRectRef.current = null;
    if (sliderHandleRef.current) {
      sliderHandleRef.current.classList.remove('scale-110');
      sliderHandleRef.current.classList.add('scale-100');
    }
    setSliderPos(sliderLivePosRef.current);
  };

  // Derived data
  const resultByTestCaseId = useMemo(() => {
    const map = new Map<string, PrTestCaseResult>();
    if (verification) {
      for (const r of verification.results) {
        map.set(r.testCaseId, r);
      }
    }
    return map;
  }, [verification]);

  const selectedTestCase = useMemo(() => {
    if (!testPlan || testPlan.testCases.length === 0) return null;
    return (
      testPlan.testCases.find((tc) => tc.id === selectedTestCaseId) ??
      testPlan.testCases[0] ??
      null
    );
  }, [testPlan, selectedTestCaseId]);

  const selectedResult = useMemo(() => {
    if (!selectedTestCase) return null;
    return resultByTestCaseId.get(selectedTestCase.id) ?? null;
  }, [selectedTestCase, resultByTestCaseId]);

  const activeVisualEntry = useMemo(() => {
    if (!visualReport || visualReport.entries.length === 0) return null;
    return (
      visualReport.entries.find((e) => e.id === selectedVisualId) ??
      visualReport.entries[0] ??
      null
    );
  }, [visualReport, selectedVisualId]);

  const activeMcpSnippet = useMemo(() => {
    if (!mcpConfig) return { filename: '', content: '' };
    if (mcpClientTab === 'claude') {
      return { filename: '.mcp.json (Claude Code)', content: mcpConfig.claudeCodeJson };
    }
    if (mcpClientTab === 'cursor') {
      return { filename: '.cursor/mcp.json (Cursor)', content: mcpConfig.cursorJson };
    }
    return { filename: '~/.codex/config.toml (Codex CLI)', content: mcpConfig.codexToml };
  }, [mcpConfig, mcpClientTab]);

  // Tab badge helpers
  const e2eBadge = useMemo(() => {
    if (verification) {
      const ok = verification.totals.passed + verification.totals.healed;
      const tone =
        verification.totals.failed > 0
          ? 'bg-rose-500/16 text-rose-700 dark:text-rose-300'
          : verification.totals.healed > 0
            ? 'bg-violet-500/16 text-violet-700 dark:text-violet-300'
            : 'bg-emerald-500/16 text-emerald-700 dark:text-emerald-300';
      return { text: `${ok}/${verification.totals.total}`, tone };
    }
    if (testPlan) {
      return {
        text: `${testPlan.testCases.length}`,
        tone: 'bg-[var(--bg-canvas)] text-[var(--text-secondary)]'
      };
    }
    return null;
  }, [verification, testPlan]);

  const selfHealingBadge = useMemo(() => {
    if (!selfHealingReport) return null;
    const broken = selfHealingReport.brokenSelectorsFound;
    if (broken > 0) {
      return {
        text: `${broken}`,
        tone: 'bg-rose-500/16 text-rose-700 dark:text-rose-300'
      };
    }
    return {
      text: '0',
      tone: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
    };
  }, [selfHealingReport]);

  const visualBadge = useMemo(() => {
    if (!visualReport) return null;
    const maxPct = visualReport.summary.maxDiffPercent;
    const tone =
      visualReport.summary.regressionAlerts > 0
        ? 'bg-rose-500/16 text-rose-700 dark:text-rose-300'
        : visualReport.summary.minorShift > 0
          ? 'bg-amber-500/16 text-amber-700 dark:text-amber-300'
          : 'bg-emerald-500/16 text-emerald-700 dark:text-emerald-300';
    return { text: `${maxPct.toFixed(1)}%`, tone };
  }, [visualReport]);

  if (!open) return null;

  const patchedCount = selfHealingReport
    ? selfHealingReport.proposals.filter((p) => Boolean(appliedPatches[p.id])).length
    : 0;

  const visualViewportW =
    activeVisualEntry && activeVisualEntry.viewport.width > 0
      ? activeVisualEntry.viewport.width
      : 1120;
  const visualViewportH =
    activeVisualEntry && activeVisualEntry.viewport.height > 0
      ? activeVisualEntry.viewport.height
      : 680;
  const visualSliderMaxH = 400;
  const visualSliderMaxW = Math.round((visualSliderMaxH * visualViewportW) / visualViewportH);
  const visualDiffMaxH =
    activeVisualEntry && activeVisualEntry.changedRegions.length > 0 ? 360 : 400;
  const visualDiffMaxW = Math.round((visualDiffMaxH * visualViewportW) / visualViewportH);

  return (
    <div
      className="fixed inset-0 z-[48] flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
      onClick={onClose}
    >
      <div
        className="prism-modal animate-fade-slide-up flex h-[88vh] w-full max-w-6xl flex-col overflow-hidden rounded-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Modal Header */}
        <div className="prism-aura flex items-center justify-between gap-4 bg-[var(--bg-elevated)]/70 px-5 py-3.5">
          <div className="flex min-w-0 items-center gap-3">
            <div className="relative flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-violet-500/22 via-indigo-500/18 to-cyan-500/22 text-violet-700 shadow-xs dark:text-violet-300">
              <FlaskConical className="h-4.5 w-4.5" />
              <span className="absolute -right-1 -bottom-1 flex h-4 w-4 items-center justify-center rounded-full bg-emerald-500/20 text-emerald-700 dark:text-emerald-300">
                <ShieldCheck className="h-2.5 w-2.5" />
              </span>
            </div>
            <div className="min-w-0">
              <h2 className="truncate text-sm font-semibold tracking-tight text-[var(--text-primary)]">
                Trung tâm Xác minh Runtime &amp; Tự chữa AI
              </h2>
              <p className="truncate text-[11px] text-[var(--text-muted)]">
                {run ? (
                  <>
                    <span className="font-semibold text-[var(--text-secondary)]">
                      {run.repoName}
                    </span>
                    <span className="mx-1.5 opacity-60">·</span>
                    {run.pr.number ? (
                      <span className="mr-1 font-mono text-violet-700 dark:text-violet-300">
                        #{run.pr.number}
                      </span>
                    ) : null}
                    <span>{run.pr.title}</span>
                  </>
                ) : (
                  'Local TestSprite · Autify Self-Healing · Pixelmatch Visual Diff · MCP Closed-Loop'
                )}
              </p>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            {verification && (
              <span
                className={`hidden items-center gap-1.5 rounded-full px-2.5 py-1 text-[10.5px] font-semibold sm:inline-flex ${
                  verification.browserInfo.mode === 'chromium-live'
                    ? 'bg-emerald-500/14 text-emerald-700 dark:text-emerald-300'
                    : 'bg-sky-500/14 text-sky-700 dark:text-sky-300'
                }`}
              >
                <span className="h-1.5 w-1.5 rounded-full bg-current" />
                {verification.browserInfo.mode === 'chromium-live'
                  ? 'Chromium Live'
                  : 'Chromium Sandbox'}
              </span>
            )}
            <button
              type="button"
              onClick={onClose}
              aria-label="Đóng Trung tâm Xác minh"
              className="rounded-lg p-1.5 text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* 4-Tab Borderless Tonal Bar */}
        <div className="flex flex-wrap items-center gap-1.5 bg-[var(--bg-elevated)]/45 px-5 py-2">
          <StudioTabBtn
            active={activeTab === 'e2e'}
            onClick={() => setActiveTab('e2e')}
            icon={<FlaskConical className="h-3.5 w-3.5 text-emerald-700 dark:text-emerald-300" />}
            label="TestSprite · E2E Runtime"
            badgeText={e2eBadge?.text}
            badgeClass={e2eBadge?.tone}
          />
          <StudioTabBtn
            active={activeTab === 'self-healing'}
            onClick={() => setActiveTab('self-healing')}
            icon={<Wand2 className="h-3.5 w-3.5 text-violet-700 dark:text-violet-300" />}
            label="Autify · Tự chữa Selector"
            badgeText={selfHealingBadge?.text}
            badgeClass={selfHealingBadge?.tone}
          />
          <StudioTabBtn
            active={activeTab === 'visual-diff'}
            onClick={() => setActiveTab('visual-diff')}
            icon={
              <SplitSquareHorizontal className="h-3.5 w-3.5 text-amber-700 dark:text-amber-300" />
            }
            label="Visual Diff · Trước ↔ Sau"
            badgeText={visualBadge?.text}
            badgeClass={visualBadge?.tone}
          />
          <StudioTabBtn
            active={activeTab === 'mcp'}
            onClick={() => setActiveTab('mcp')}
            icon={<Cpu className="h-3.5 w-3.5 text-sky-700 dark:text-sky-300" />}
            label="MCP Server · Vòng lặp AI"
            badgeText={`${mcpConfig?.tools.length ?? 7} tools`}
            badgeClass="bg-sky-500/14 text-sky-700 dark:text-sky-300"
          />
        </div>

        {/* Modal Body */}
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-[var(--bg-canvas)]/55">
          {!run && activeTab !== 'mcp' ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
              <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-[var(--bg-surface-2)] text-[var(--text-muted)]">
                <FlaskConical className="h-5 w-5" />
              </div>
              <p className="text-sm font-semibold text-[var(--text-primary)]">
                Chưa có phiên Review PR nào đang mở
              </p>
              <p className="max-w-md text-xs text-[var(--text-muted)]">
                Hãy chạy một phiên review PR để mở khóa Local TestSprite E2E, Autify Self-Healing và
                Pixelmatch Visual Diff. Bạn vẫn có thể xem cấu hình MCP Server ở tab bên cạnh.
              </p>
            </div>
          ) : (
            <>
              {/* =================================================================
               * TAB 1: LOCAL TESTSPRITE (PR E2E PLAYWRIGHT)
               * ================================================================= */}
              {activeTab === 'e2e' && (
                <div className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-hidden p-3 sm:px-4 sm:py-3">
                  {/* Top Control Strip */}
                  <div className="flex flex-col gap-2 rounded-2xl bg-[var(--bg-surface)]/90 p-3 shadow-xs">
                    <div className="flex flex-wrap items-center gap-2">
                      {/* Framework & Route Chips */}
                      {testPlan ? (
                        <div className="flex items-center gap-1.5">
                          <span className="inline-flex items-center gap-1.5 rounded-full bg-violet-500/14 px-2.5 py-0.5 text-[11px] font-semibold text-violet-700 dark:text-violet-300">
                            <Zap className="h-3 w-3" />
                            {FRAMEWORK_LABEL[testPlan.detectedFramework]}
                          </span>
                          <span className="inline-flex items-center gap-1 rounded-full bg-sky-500/14 px-2.5 py-0.5 font-mono text-[10.5px] font-semibold text-sky-700 dark:text-sky-300">
                            {testPlan.detectedRoutes.length} routes
                          </span>
                        </div>
                      ) : loadingPlan ? (
                        <span className="inline-flex items-center gap-1.5 rounded-full bg-[var(--bg-surface-2)] px-2.5 py-0.5 text-[11px] text-[var(--text-muted)]">
                          <Loader2 className="h-3 w-3 animate-spin" />
                          Đang phân tích route &amp; kịch bản PR...
                        </span>
                      ) : null}

                      {/* Dev Server URL Input */}
                      <div className="relative min-w-[240px] flex-1">
                        <Globe className="pointer-events-none absolute top-1/2 left-3 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
                        <input
                          type="text"
                          value={devServerUrl}
                          onChange={(e) => setDevServerUrl(e.target.value)}
                          placeholder="http://localhost:4200 — để trống để chạy PR Chromium Sandbox"
                          aria-label="Dev Server URL (tùy chọn)"
                          className="w-full rounded-xl bg-[var(--bg-surface-2)]/85 py-1.5 pr-3 pl-8.5 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] transition-colors focus:bg-[var(--bg-surface-2)] focus:outline-none"
                        />
                      </div>

                      {/* Autify Self-Healing Toggle Pill */}
                      <button
                        type="button"
                        onClick={() => setEnableSelfHealing((v) => !v)}
                        className={`inline-flex shrink-0 items-center gap-2 rounded-xl px-3 py-1.5 text-[11.5px] font-semibold transition-all ${
                          enableSelfHealing
                            ? 'bg-violet-500/16 text-violet-700 dark:text-violet-300'
                            : 'bg-[var(--bg-surface-2)] text-[var(--text-muted)] hover:text-[var(--text-secondary)]'
                        }`}
                        title="Tự động chữa selector bị vỡ ngay trong lúc chạy Playwright"
                      >
                        <Sparkles className="h-3.5 w-3.5" />
                        <span>Autify Self-Healing</span>
                        <span
                          className={`inline-flex h-4 w-7 items-center rounded-full p-0.5 transition-colors ${
                            enableSelfHealing
                              ? 'bg-violet-600 dark:bg-violet-500'
                              : 'bg-[var(--bg-canvas)]'
                          }`}
                        >
                          <span
                            className={`h-3 w-3 rounded-full bg-white shadow-xs transition-transform ${
                              enableSelfHealing ? 'translate-x-3' : 'translate-x-0'
                            }`}
                          />
                        </span>
                      </button>

                      {/* Primary Run Chromium E2E CTA */}
                      <button
                        type="button"
                        disabled={runningE2e || loadingPlan || !runId}
                        onClick={() => void handleRunE2e()}
                        className="prism-btn-glow inline-flex shrink-0 items-center gap-2 rounded-xl px-3.5 py-1.5 text-xs font-semibold"
                      >
                        {runningE2e ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <Play className="h-3.5 w-3.5 fill-current" />
                        )}
                        <span>{runningE2e ? 'Đang chạy Chromium...' : 'Chạy Chromium E2E'}</span>
                      </button>
                    </div>

                    {/* Clear 1-line mode explanation: PR Sandbox vs Live Dev Server */}
                    <div className="flex min-w-0 items-center gap-1.5 text-[11px] leading-snug text-[var(--text-muted)]">
                      <span
                        className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                          devServerUrl.trim() ? 'bg-emerald-500' : 'bg-sky-400'
                        }`}
                      />
                      {devServerUrl.trim() ? (
                        <span className="truncate">
                          <strong className="font-semibold text-[var(--text-secondary)]">
                            Live Server:
                          </strong>{' '}
                          Chromium sẽ mở trực tiếp{' '}
                          <span className="font-mono text-[var(--text-primary)]">
                            {devServerUrl.trim()}
                          </span>{' '}
                          để chạy E2E, bắt lỗi console &amp; HTTP 5xx thực tế.
                        </span>
                      ) : (
                        <span className="truncate">
                          <strong className="font-semibold text-[var(--text-secondary)]">
                            PR Sandbox:
                          </strong>{' '}
                          dựng nhanh từ code thay đổi trong PR để kiểm tra cấu trúc — nhập URL dev
                          server thật (vd:{' '}
                          <span className="font-mono text-[var(--text-secondary)]">
                            http://localhost:4200
                          </span>
                          ) nếu muốn test app đang chạy.
                        </span>
                      )}
                    </div>

                    {/* Single-Row Detected Route Chips (max 4 + overflow) & Right-Aligned Spec Actions */}
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex min-w-0 flex-1 flex-nowrap items-center gap-1.5 overflow-x-auto">
                        {testPlan?.detectedRoutes.slice(0, 4).map((route) => (
                          <span
                            key={`${route.path}:${route.filePath}`}
                            title={route.filePath}
                            className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-2 py-0.5 font-mono text-[10.5px] ${
                              route.changedInPr
                                ? 'bg-emerald-500/14 text-emerald-700 dark:text-emerald-300'
                                : 'bg-[var(--bg-surface-2)]/80 text-[var(--text-secondary)]'
                            }`}
                          >
                            {route.changedInPr && (
                              <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-500" />
                            )}
                            <span>{route.path}</span>
                            {route.componentName && (
                              <span className="font-sans text-[10px] opacity-75">
                                {route.componentName}
                              </span>
                            )}
                          </span>
                        ))}
                        {testPlan && testPlan.detectedRoutes.length > 4 && (
                          <span className="shrink-0 whitespace-nowrap rounded-full bg-[var(--bg-surface-2)] px-2 py-0.5 text-[10px] font-medium text-[var(--text-muted)]">
                            +{testPlan.detectedRoutes.length - 4} routes
                          </span>
                        )}
                      </div>

                      {testPlan && (
                        <div className="flex shrink-0 items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() =>
                              void handleCopy(
                                'full-spec',
                                testPlan.fullPlaywrightSpec,
                                'Đã copy file Playwright Spec đầy đủ',
                                `${testPlan.testCases.length} kịch bản kiểm thử PR`
                              )
                            }
                            className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-lg bg-[var(--bg-surface-2)]/85 px-2.5 py-1 text-[11px] font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-surface-2)] hover:text-[var(--text-primary)]"
                          >
                            {copiedKey === 'full-spec' ? (
                              <Check className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-300" />
                            ) : (
                              <Copy className="h-3.5 w-3.5" />
                            )}
                            <span>
                              {copiedKey === 'full-spec' ? 'Đã copy Spec' : 'Copy Playwright Spec'}
                            </span>
                          </button>

                          <button
                            type="button"
                            onClick={() => setShowFullSpec((v) => !v)}
                            className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-lg px-2.5 py-1 text-[11px] font-medium transition-colors ${
                              showFullSpec
                                ? 'bg-violet-500/16 text-violet-700 dark:text-violet-300'
                                : 'bg-[var(--bg-surface-2)]/85 text-[var(--text-secondary)] hover:bg-[var(--bg-surface-2)] hover:text-[var(--text-primary)]'
                            }`}
                          >
                            <Code2 className="h-3.5 w-3.5" />
                            <span>{showFullSpec ? 'Đóng code Spec' : 'Xem code Spec'}</span>
                          </button>
                        </div>
                      )}
                    </div>
                  </div>

                  {/* Error Banners */}
                  {(planError || e2eError) && (
                    <div className="flex items-center justify-between gap-3 rounded-xl bg-rose-500/14 px-4 py-2.5 text-xs text-rose-700 dark:text-rose-300">
                      <div className="flex items-center gap-2">
                        <AlertTriangle className="h-4 w-4 shrink-0" />
                        <span>{e2eError ?? planError}</span>
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          if (e2eError) {
                            void handleRunE2e();
                          } else if (runId) {
                            testPlanCacheRef.current.delete(runId);
                            setPlanError(null);
                            setLoadingPlan(true);
                            apiClient
                              .generateTestPlan(runId, { force: true })
                              .then((plan) => {
                                testPlanCacheRef.current.set(runId, plan);
                                setTestPlan(plan);
                                setSelectedTestCaseId(plan.testCases[0]?.id ?? null);
                              })
                              .catch((err) => {
                                setPlanError(
                                  err instanceof Error ? err.message : 'Tải Test Plan thất bại'
                                );
                              })
                              .finally(() => setLoadingPlan(false));
                          }
                        }}
                        className="shrink-0 rounded-lg bg-rose-500/18 px-2.5 py-1 text-[11px] font-semibold hover:bg-rose-500/28"
                      >
                        Thử lại
                      </button>
                    </div>
                  )}

                  {/* KPI Summary Strip after Runtime Verification */}
                  {verification && (
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl bg-[var(--bg-surface)]/85 px-3.5 py-1.5 shadow-xs">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span
                          className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${
                            verification.browserInfo.mode === 'chromium-live'
                              ? 'bg-emerald-500/14 text-emerald-700 dark:text-emerald-300'
                              : 'bg-sky-500/14 text-sky-700 dark:text-sky-300'
                          }`}
                        >
                          <Globe className="h-3 w-3" />
                          {verification.browserInfo.mode === 'chromium-live'
                            ? 'Chromium Live'
                            : 'Chromium Sandbox'}
                        </span>

                        <KpiPill
                          label="Pass"
                          value={verification.totals.passed}
                          toneClass="bg-emerald-500/14 text-emerald-700 dark:text-emerald-300"
                        />
                        <KpiPill
                          label="Tự chữa"
                          value={verification.totals.healed}
                          toneClass="bg-violet-500/14 text-violet-700 dark:text-violet-300"
                        />
                        <KpiPill
                          label="Lỗi"
                          value={verification.totals.failed}
                          toneClass={
                            verification.totals.failed > 0
                              ? 'bg-rose-500/15 text-rose-700 dark:text-rose-300'
                              : 'bg-[var(--bg-surface-2)] text-[var(--text-muted)]'
                          }
                        />
                        <KpiPill
                          label="Console"
                          value={verification.totals.consoleErrors}
                          toneClass={
                            verification.totals.consoleErrors > 0
                              ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                              : 'bg-[var(--bg-surface-2)] text-[var(--text-muted)]'
                          }
                        />
                        <KpiPill
                          label="5xx / Net"
                          value={verification.totals.networkErrors}
                          toneClass={
                            verification.totals.networkErrors > 0
                              ? 'bg-rose-500/15 text-rose-700 dark:text-rose-300'
                              : 'bg-[var(--bg-surface-2)] text-[var(--text-muted)]'
                          }
                        />
                        <span className="inline-flex items-center gap-1 rounded-full bg-[var(--bg-surface-2)] px-2.5 py-0.5 font-mono text-[10.5px] tabular-nums text-[var(--text-secondary)]">
                          <Clock className="h-3 w-3 opacity-70" />
                          {formatDuration(verification.durationMs)}
                        </span>
                      </div>

                      {verification.agentFeedbackPrompt && (
                        <button
                          type="button"
                          onClick={() =>
                            void handleCopy(
                              'ai-autofix-report',
                              verification.agentFeedbackPrompt,
                              'Đã copy Báo cáo AI Auto-Fix',
                              'Dán trực tiếp vào Claude Code / Cursor / Codex để tự sửa lỗi'
                            )
                          }
                          className="inline-flex items-center gap-1.5 rounded-xl bg-violet-500/16 px-3 py-1 text-[11px] font-semibold text-violet-700 transition-colors hover:bg-violet-500/24 dark:text-violet-300"
                        >
                          {copiedKey === 'ai-autofix-report' ? (
                            <Check className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-300" />
                          ) : (
                            <Sparkles className="h-3.5 w-3.5" />
                          )}
                          <span>
                            {copiedKey === 'ai-autofix-report'
                              ? 'Đã copy Báo cáo AI'
                              : 'Copy Báo cáo AI Auto-Fix'}
                          </span>
                        </button>
                      )}
                    </div>
                  )}

                  {/* Full Spec Viewer Overlay OR 2-Column Split Workspace */}
                  {showFullSpec && testPlan ? (
                    <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-2xl bg-[var(--bg-surface)] shadow-xs">
                      <div className="flex items-center justify-between bg-[var(--bg-surface-2)]/60 px-4 py-2.5">
                        <div className="flex items-center gap-2 font-mono text-xs text-[var(--text-primary)]">
                          <FileCode2 className="h-4 w-4 text-violet-700 dark:text-violet-300" />
                          <span>prism-pr-{run?.pr.number ?? 'verify'}.spec.ts</span>
                          <span className="rounded-full bg-[var(--bg-canvas)] px-2 py-0.5 font-sans text-[10px] text-[var(--text-muted)]">
                            {testPlan.testCases.length} test cases
                          </span>
                        </div>
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() =>
                              void handleCopy(
                                'full-spec-inner',
                                testPlan.fullPlaywrightSpec,
                                'Đã copy Playwright Spec'
                              )
                            }
                            className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                          >
                            {copiedKey === 'full-spec-inner' ? (
                              <Check className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-300" />
                            ) : (
                              <Copy className="h-3.5 w-3.5" />
                            )}
                            <span>{copiedKey === 'full-spec-inner' ? 'Đã copy' : 'Copy'}</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => setShowFullSpec(false)}
                            className="rounded-lg bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                          >
                            Quay lại danh sách
                          </button>
                        </div>
                      </div>
                      <pre className="flex-1 overflow-auto bg-[var(--bg-code)] p-4 font-mono text-[11.5px] leading-relaxed text-[var(--text-primary)]">
                        <code>{testPlan.fullPlaywrightSpec}</code>
                      </pre>
                    </div>
                  ) : loadingPlan && !testPlan ? (
                    <div className="flex flex-1 flex-col items-center justify-center gap-3 rounded-2xl bg-[var(--bg-surface)]/65 p-10 text-center">
                      <Loader2 className="h-7 w-7 animate-spin text-violet-600 dark:text-violet-300" />
                      <p className="text-xs font-medium text-[var(--text-primary)]">
                        TestSprite đang sinh kịch bản E2E Playwright từ thay đổi PR...
                      </p>
                      <p className="text-[11px] text-[var(--text-muted)]">
                        Tự động phát hiện routes, component tương tác &amp; assertions ưu tiên cao
                      </p>
                    </div>
                  ) : testPlan && testPlan.testCases.length === 0 ? (
                    <div className="flex flex-1 flex-col items-center justify-center gap-2 rounded-2xl bg-[var(--bg-surface)]/70 p-10 text-center">
                      <FlaskConical className="h-7 w-7 text-[var(--text-muted)]" />
                      <p className="text-xs font-semibold text-[var(--text-primary)]">
                        Chưa phát hiện kịch bản E2E tự động cho PR này
                      </p>
                      <p className="text-[11px] text-[var(--text-muted)]">
                        PR có thể chỉ thay đổi file cấu hình hoặc tài liệu không ảnh hưởng giao diện.
                      </p>
                    </div>
                  ) : (
                    <div className="grid min-h-0 flex-1 grid-cols-1 gap-3 overflow-hidden lg:grid-cols-12">
                      {/* Left Column: Test Cases List */}
                      <div className="flex min-h-0 flex-col gap-2 overflow-y-auto pr-1 lg:col-span-4">
                        {testPlan?.testCases.map((tc) => {
                          const res = resultByTestCaseId.get(tc.id);
                          const isSelected = selectedTestCase?.id === tc.id;
                          const prio = PRIORITY_META[tc.priority];
                          const cat = CATEGORY_META[tc.category];

                          return (
                            <button
                              key={tc.id}
                              type="button"
                              onClick={() => setSelectedTestCaseId(tc.id)}
                              className={`group flex flex-col gap-2 rounded-2xl p-3.5 text-left transition-all ${
                                isSelected
                                  ? 'bg-[var(--bg-surface)] shadow-sm'
                                  : 'bg-[var(--bg-surface-2)]/45 hover:bg-[var(--bg-surface)]/75'
                              }`}
                            >
                              <div className="flex items-start justify-between gap-2">
                                <div className="flex min-w-0 items-start gap-2">
                                  <span
                                    className={`mt-1 h-2 w-2 shrink-0 rounded-full transition-transform ${
                                      isSelected
                                        ? 'scale-110 bg-violet-500'
                                        : 'bg-[var(--text-muted)]/40 group-hover:bg-violet-500/60'
                                    }`}
                                  />
                                  <span className="line-clamp-2 text-xs font-semibold leading-snug text-[var(--text-primary)]">
                                    {tc.title}
                                  </span>
                                </div>
                                {res && <TestStatusPill status={res.status} />}
                              </div>

                              <div className="flex flex-wrap items-center gap-1.5 pl-4">
                                <span
                                  className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${prio.badgeClass}`}
                                >
                                  {prio.label}
                                </span>
                                <span
                                  className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${cat.badgeClass}`}
                                >
                                  {cat.label}
                                </span>
                                {res && (
                                  <span className="ml-auto font-mono text-[10px] tabular-nums text-[var(--text-muted)]">
                                    {formatDuration(res.durationMs)}
                                  </span>
                                )}
                              </div>

                              <div className="flex items-center justify-between gap-2 pl-4 font-mono text-[10.5px] text-[var(--text-muted)]">
                                <span className="truncate">{tc.routePath}</span>
                                <span className="shrink-0 font-sans text-[10px] opacity-75">
                                  {tc.steps.length} bước
                                </span>
                              </div>
                            </button>
                          );
                        })}
                      </div>

                      {/* Right Column: Detailed Inspector */}
                      <div className="flex min-h-0 flex-col gap-3 overflow-y-auto rounded-2xl bg-[var(--bg-surface)]/85 p-3.5 shadow-xs lg:col-span-8">
                        {selectedTestCase ? (
                          <>
                            {/* Test Case Title Header */}
                            <div className="flex flex-wrap items-start justify-between gap-2.5 rounded-xl bg-[var(--bg-surface-2)]/55 p-3">
                              <div className="min-w-0 flex-1">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <span
                                    className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${PRIORITY_META[selectedTestCase.priority].badgeClass}`}
                                  >
                                    {PRIORITY_META[selectedTestCase.priority].label}
                                  </span>
                                  <span
                                    className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${CATEGORY_META[selectedTestCase.category].badgeClass}`}
                                  >
                                    {CATEGORY_META[selectedTestCase.category].label}
                                  </span>
                                  <span className="rounded-full bg-[var(--bg-canvas)] px-2 py-0.5 font-mono text-[10.5px] text-[var(--text-secondary)]">
                                    {selectedTestCase.routePath}
                                  </span>
                                  {selectedResult && (
                                    <TestStatusPill status={selectedResult.status} />
                                  )}
                                </div>

                                <h3 className="mt-1.5 text-sm font-semibold text-[var(--text-primary)]">
                                  {selectedTestCase.title}
                                </h3>
                                <p className="mt-0.5 text-xs leading-relaxed text-[var(--text-secondary)]">
                                  {selectedTestCase.description}
                                </p>
                              </div>

                              <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                                {selectedTestCase.sourceFilePath && onOpenInEditor && (
                                  <button
                                    type="button"
                                    onClick={() => onOpenInEditor(selectedTestCase.sourceFilePath)}
                                    className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--bg-surface)] px-2.5 py-1.5 text-[11px] font-medium text-[var(--text-secondary)] shadow-xs transition-colors hover:text-[var(--text-primary)]"
                                    title={selectedTestCase.sourceFilePath}
                                  >
                                    <ExternalLink className="h-3 w-3" />
                                    <span>Mở trong {editorLabel || 'Editor'}</span>
                                  </button>
                                )}
                                {selectedTestCase.sourceFilePath && onJumpToFile && (
                                  <button
                                    type="button"
                                    onClick={() => {
                                      onJumpToFile(selectedTestCase.sourceFilePath);
                                      onClose();
                                    }}
                                    className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--bg-surface)] px-2.5 py-1.5 text-[11px] font-medium text-[var(--text-secondary)] shadow-xs transition-colors hover:text-[var(--text-primary)]"
                                  >
                                    <Eye className="h-3 w-3" />
                                    <span>Xem Diff</span>
                                  </button>
                                )}
                              </div>
                            </div>

                            {/* AFTER RUN: Above-the-Fold Real Chromium Screenshot & Root-Cause Analysis */}
                            {selectedResult &&
                              (selectedResult.finalScreenshotDataUrl ||
                                selectedResult.rootCause) && (
                                <div
                                  className={
                                    selectedResult.finalScreenshotDataUrl &&
                                    selectedResult.rootCause
                                      ? 'grid shrink-0 grid-cols-1 items-stretch gap-3 md:grid-cols-12'
                                      : 'flex shrink-0 flex-col gap-3'
                                  }
                                >
                                  {/* Real Chromium Screenshot Preview Card */}
                                  {selectedResult.finalScreenshotDataUrl && (
                                    <div
                                      className={`flex flex-col gap-2 rounded-2xl bg-[var(--bg-surface-2)]/55 p-2.5 ${
                                        selectedResult.rootCause ? 'md:col-span-6' : ''
                                      }`}
                                    >
                                      <div className="flex items-center justify-between gap-2 px-1">
                                        <span className="inline-flex items-center gap-1.5 text-[11.5px] font-semibold text-[var(--text-primary)]">
                                          <Camera className="h-3.5 w-3.5 text-sky-600 dark:text-sky-300" />
                                          Ảnh chụp Chromium Thực tế
                                        </span>
                                        <button
                                          type="button"
                                          onClick={() =>
                                            setLightbox({
                                              src: selectedResult.finalScreenshotDataUrl!,
                                              title: selectedTestCase.title,
                                              subtitle: `${selectedTestCase.routePath} · ${formatDuration(selectedResult.durationMs)}`
                                            })
                                          }
                                          className="inline-flex items-center gap-1 rounded-lg bg-[var(--bg-surface)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--text-secondary)] shadow-xs transition-colors hover:text-[var(--text-primary)]"
                                        >
                                          <Maximize2 className="h-3 w-3" />
                                          <span>Phóng to</span>
                                        </button>
                                      </div>

                                      <button
                                        type="button"
                                        onClick={() =>
                                          setLightbox({
                                            src: selectedResult.finalScreenshotDataUrl!,
                                            title: selectedTestCase.title,
                                            subtitle: `${selectedTestCase.routePath} · ${formatDuration(selectedResult.durationMs)}`
                                          })
                                        }
                                        className="group relative flex-1 cursor-zoom-in overflow-hidden rounded-xl bg-[var(--bg-code)] text-left shadow-xs transition-transform hover:scale-[1.005]"
                                      >
                                        <img
                                          src={selectedResult.finalScreenshotDataUrl}
                                          alt={`Chromium screenshot: ${selectedTestCase.title}`}
                                          className="max-h-48 w-full cursor-zoom-in rounded-xl object-cover object-top"
                                        />
                                        <div className="pointer-events-none absolute right-2.5 bottom-2.5 left-2.5 flex items-center">
                                          <span className="inline-flex max-w-full items-center gap-1.5 rounded-full bg-slate-950/72 px-2.5 py-1 text-[10.5px] font-semibold text-white shadow-sm backdrop-blur-md transition-colors group-hover:bg-slate-950/88">
                                            <Maximize2 className="h-3 w-3 shrink-0 text-sky-300" />
                                            <span className="truncate">
                                              Ảnh chụp Chromium thật · Bấm để phóng to
                                            </span>
                                          </span>
                                        </div>
                                      </button>
                                    </div>
                                  )}

                                  {/* Root-Cause Analysis Card */}
                                  {selectedResult.rootCause && (
                                    <div
                                      className={`flex flex-col justify-between gap-2 rounded-2xl bg-rose-500/12 p-3 ${
                                        selectedResult.finalScreenshotDataUrl
                                          ? 'md:col-span-6'
                                          : ''
                                      }`}
                                    >
                                      <div className="flex flex-col gap-2">
                                        <div className="flex flex-wrap items-center justify-between gap-2">
                                          <div className="flex flex-wrap items-center gap-1.5">
                                            <Bug className="h-4 w-4 shrink-0 text-rose-700 dark:text-rose-300" />
                                            <span className="text-xs font-semibold text-rose-800 dark:text-rose-200">
                                              Phân tích Nguyên nhân gốc
                                            </span>
                                            <span className="rounded-full bg-rose-500/18 px-2 py-0.5 font-mono text-[10px] font-semibold text-rose-800 dark:text-rose-200">
                                              {ROOT_CAUSE_LAYER_LABEL[selectedResult.rootCause.layer]}
                                            </span>
                                          </div>
                                          {onOpenInEditor &&
                                            (selectedResult.rootCause.probableFilePath ||
                                              selectedTestCase.sourceFilePath) && (
                                              <button
                                                type="button"
                                                onClick={() =>
                                                  onOpenInEditor(
                                                    selectedResult.rootCause?.probableFilePath ??
                                                      selectedTestCase.sourceFilePath
                                                  )
                                                }
                                                className="inline-flex items-center gap-1 rounded-lg bg-rose-500/18 px-2.5 py-1 text-[10.5px] font-semibold text-rose-800 transition-colors hover:bg-rose-500/28 dark:text-rose-200"
                                              >
                                                <ExternalLink className="h-3 w-3" />
                                                <span>Mở trong {editorLabel || 'Editor'}</span>
                                              </button>
                                            )}
                                        </div>

                                        <p className="text-xs leading-relaxed text-[var(--text-primary)]">
                                          {selectedResult.rootCause.summary}
                                        </p>

                                        <div className="rounded-xl bg-[var(--bg-surface)]/80 px-3 py-2 text-xs text-[var(--text-secondary)]">
                                          <span className="font-semibold text-emerald-700 dark:text-emerald-300">
                                            Đề xuất sửa:{' '}
                                          </span>
                                          {selectedResult.rootCause.suggestedFix}
                                        </div>
                                      </div>

                                      {verification?.agentFeedbackPrompt && (
                                        <div className="flex items-center justify-end pt-0.5">
                                          <button
                                            type="button"
                                            onClick={() =>
                                              void handleCopy(
                                                'root-cause-autofix',
                                                verification.agentFeedbackPrompt,
                                                'Đã copy Báo cáo AI Auto-Fix'
                                              )
                                            }
                                            className="inline-flex items-center gap-1.5 rounded-lg bg-violet-600 px-3 py-1.5 text-[11px] font-semibold text-white shadow-xs transition-colors hover:bg-violet-500"
                                          >
                                            {copiedKey === 'root-cause-autofix' ? (
                                              <Check className="h-3.5 w-3.5" />
                                            ) : (
                                              <Sparkles className="h-3.5 w-3.5" />
                                            )}
                                            <span>
                                              {copiedKey === 'root-cause-autofix'
                                                ? 'Đã copy Báo cáo AI Auto-Fix'
                                                : 'Copy Báo cáo AI Auto-Fix'}
                                            </span>
                                          </button>
                                        </div>
                                      )}
                                    </div>
                                  )}
                                </div>
                              )}

                            {/* AFTER RUN: Step-by-step Execution Trace */}
                            {selectedResult ? (
                              <div className="flex flex-col gap-2">
                                <div className="flex items-center justify-between">
                                  <span className="text-xs font-semibold text-[var(--text-primary)]">
                                    Nhật ký Thực thi từng bước ({selectedResult.steps.length})
                                  </span>
                                  <span className="font-mono text-[10.5px] tabular-nums text-[var(--text-muted)]">
                                    Tổng {formatDuration(selectedResult.durationMs)}
                                  </span>
                                </div>
                                <div className="flex flex-col gap-1.5">
                                  {selectedResult.steps.map((step) => (
                                    <div
                                      key={step.stepIndex}
                                      className={`flex flex-col gap-1.5 rounded-xl px-3.5 py-2.5 text-xs ${
                                        step.status === 'failed'
                                          ? 'bg-rose-500/12'
                                          : step.status === 'healed'
                                            ? 'bg-violet-500/12'
                                            : 'bg-[var(--bg-surface-2)]/55'
                                      }`}
                                    >
                                      <div className="flex items-center justify-between gap-2">
                                        <div className="flex min-w-0 items-center gap-2">
                                          {step.status === 'passed' && (
                                            <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
                                          )}
                                          {step.status === 'healed' && (
                                            <Sparkles className="h-3.5 w-3.5 shrink-0 text-violet-600 dark:text-violet-300" />
                                          )}
                                          {step.status === 'failed' && (
                                            <XCircle className="h-3.5 w-3.5 shrink-0 text-rose-600 dark:text-rose-400" />
                                          )}
                                          <span className="font-mono text-[10px] text-[var(--text-muted)]">
                                            #{step.stepIndex + 1}
                                          </span>
                                          <span className="truncate font-medium text-[var(--text-primary)]">
                                            {step.label}
                                          </span>
                                        </div>
                                        <span className="shrink-0 font-mono text-[10.5px] tabular-nums text-[var(--text-muted)]">
                                          {formatDuration(step.durationMs)}
                                        </span>
                                      </div>

                                      {step.healedSelector && (
                                        <div className="flex flex-wrap items-center gap-1.5 pl-5.5 text-[11px] text-violet-700 dark:text-violet-300">
                                          <span>Autify tự chữa selector →</span>
                                          <code className="rounded-md bg-violet-500/16 px-1.5 py-0.5 font-mono text-[10.5px]">
                                            {step.healedSelector}
                                          </code>
                                        </div>
                                      )}

                                      {step.error && (
                                        <p className="pl-5.5 font-mono text-[11px] text-rose-700 dark:text-rose-300">
                                          {step.error}
                                        </p>
                                      )}
                                    </div>
                                  ))}
                                </div>
                              </div>
                            ) : (
                              /* BEFORE RUN: Planned Steps & Assertions */
                              <div className="grid grid-cols-1 gap-3.5 md:grid-cols-2">
                                <div className="flex flex-col gap-2 rounded-xl bg-[var(--bg-surface-2)]/45 p-3.5">
                                  <span className="text-xs font-semibold text-[var(--text-primary)]">
                                    Các bước dự kiến ({selectedTestCase.steps.length})
                                  </span>
                                  <div className="flex flex-col gap-1.5">
                                    {selectedTestCase.steps.map((step, idx) => (
                                      <div
                                        key={`${idx}-${step.label}`}
                                        className="flex items-start gap-2 rounded-lg bg-[var(--bg-surface)]/80 px-2.5 py-2 text-xs"
                                      >
                                        <span className="mt-0.5 rounded bg-violet-500/14 px-1.5 py-0 font-mono text-[10px] font-semibold text-violet-700 dark:text-violet-300">
                                          {step.action}
                                        </span>
                                        <div className="min-w-0 flex-1">
                                          <p className="text-[11.5px] text-[var(--text-primary)]">
                                            {step.label}
                                          </p>
                                          {step.selector && (
                                            <code className="mt-0.5 block truncate font-mono text-[10px] text-[var(--text-muted)]">
                                              {step.selector}
                                            </code>
                                          )}
                                        </div>
                                      </div>
                                    ))}
                                  </div>
                                </div>

                                <div className="flex flex-col gap-2 rounded-xl bg-[var(--bg-surface-2)]/45 p-3.5">
                                  <span className="text-xs font-semibold text-[var(--text-primary)]">
                                    Assertions ({selectedTestCase.assertions.length})
                                  </span>
                                  <div className="flex flex-col gap-1.5">
                                    {selectedTestCase.assertions.map((a, idx) => (
                                      <div
                                        key={`${idx}-${a.kind}`}
                                        className="flex items-start gap-2 rounded-lg bg-[var(--bg-surface)]/80 px-2.5 py-2 text-xs"
                                      >
                                        <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
                                        <div className="min-w-0 flex-1">
                                          <p className="text-[11.5px] text-[var(--text-primary)]">
                                            {a.description}
                                          </p>
                                          <div className="mt-0.5 flex flex-wrap items-center gap-1.5 font-mono text-[10px] text-[var(--text-muted)]">
                                            <span className="rounded bg-emerald-500/12 px-1.5 py-0 text-emerald-700 dark:text-emerald-300">
                                              {a.kind}
                                            </span>
                                            {a.target && (
                                              <span className="truncate">{a.target}</span>
                                            )}
                                          </div>
                                        </div>
                                      </div>
                                    ))}
                                  </div>
                                </div>
                              </div>
                            )}

                            {/* AFTER RUN: Diagnostics List */}
                            {selectedResult && selectedResult.diagnostics.length > 0 && (
                              <div className="flex flex-col gap-2">
                                <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
                                  <Network className="h-3.5 w-3.5 text-amber-600 dark:text-amber-300" />
                                  Chẩn đoán Runtime ({selectedResult.diagnostics.length})
                                </span>
                                <div className="flex flex-col gap-1.5">
                                  {selectedResult.diagnostics.map((diag, idx) => (
                                    <DiagnosticCard
                                      key={`${idx}-${diag.kind}-${diag.message.slice(0, 24)}`}
                                      diag={diag}
                                      onOpenInEditor={onOpenInEditor}
                                    />
                                  ))}
                                </div>
                              </div>
                            )}

                            {/* AFTER RUN: Healed Selectors Shortcut */}
                            {selectedResult && selectedResult.healedSelectors.length > 0 && (
                              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-violet-500/12 px-3.5 py-2.5 text-xs">
                                <div className="flex items-center gap-2 text-violet-800 dark:text-violet-200">
                                  <Sparkles className="h-4 w-4 shrink-0" />
                                  <span>
                                    Autify đã tự chữa{' '}
                                    <strong>{selectedResult.healedSelectors.length}</strong>{' '}
                                    selector trong kịch bản này.
                                  </span>
                                </div>
                                <button
                                  type="button"
                                  onClick={() => setActiveTab('self-healing')}
                                  className="inline-flex items-center gap-1 rounded-lg bg-violet-500/18 px-2.5 py-1 text-[11px] font-semibold text-violet-800 hover:bg-violet-500/28 dark:text-violet-200"
                                >
                                  <span>Xem &amp; Vá file .spec</span>
                                  <ArrowRight className="h-3 w-3" />
                                </button>
                              </div>
                            )}

                            {/* Playwright Code Block */}
                            <div className="flex flex-col gap-1.5">
                              <div className="flex items-center justify-between">
                                <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
                                  <Terminal className="h-3.5 w-3.5 text-violet-600 dark:text-violet-300" />
                                  Playwright Test Code
                                </span>
                                <button
                                  type="button"
                                  onClick={() =>
                                    void handleCopy(
                                      `tc-${selectedTestCase.id}`,
                                      selectedTestCase.playwrightCode,
                                      'Đã copy đoạn mã Playwright'
                                    )
                                  }
                                  className="inline-flex items-center gap-1 rounded-lg bg-[var(--bg-surface-2)]/80 px-2 py-1 text-[10.5px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                                >
                                  {copiedKey === `tc-${selectedTestCase.id}` ? (
                                    <Check className="h-3 w-3 text-emerald-600 dark:text-emerald-300" />
                                  ) : (
                                    <Copy className="h-3 w-3" />
                                  )}
                                  <span>
                                    {copiedKey === `tc-${selectedTestCase.id}`
                                      ? 'Đã copy'
                                      : 'Copy snippet'}
                                  </span>
                                </button>
                              </div>
                              <pre className="max-h-56 overflow-auto rounded-xl bg-[var(--bg-code)] p-3.5 font-mono text-[11px] leading-relaxed text-[var(--text-primary)]">
                                <code>{selectedTestCase.playwrightCode}</code>
                              </pre>
                            </div>
                          </>
                        ) : null}
                      </div>
                    </div>
                  )}
                </div>
              )}

              {/* =================================================================
               * TAB 2: AUTIFY SELF-HEALING SELECTORS
               * ================================================================= */}
              {activeTab === 'self-healing' && (
                <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4 sm:p-5">
                  {/* KPI Strip */}
                  <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl bg-[var(--bg-surface)]/90 p-3.5 shadow-xs">
                    <div className="flex flex-wrap items-center gap-2.5">
                      <div className="flex items-center gap-2 rounded-xl bg-sky-500/12 px-3 py-2">
                        <FileCode2 className="h-4 w-4 text-sky-700 dark:text-sky-300" />
                        <div className="text-xs">
                          <span className="text-[var(--text-muted)]">Đã quét </span>
                          <strong className="font-mono tabular-nums text-[var(--text-primary)]">
                            {selfHealingReport?.scannedSpecFiles ?? 0}
                          </strong>
                          <span className="text-[var(--text-muted)]"> file .spec</span>
                        </div>
                      </div>

                      <div
                        className={`flex items-center gap-2 rounded-xl px-3 py-2 ${
                          (selfHealingReport?.brokenSelectorsFound ?? 0) > 0
                            ? 'bg-rose-500/12'
                            : 'bg-emerald-500/12'
                        }`}
                      >
                        {(selfHealingReport?.brokenSelectorsFound ?? 0) > 0 ? (
                          <AlertTriangle className="h-4 w-4 text-rose-700 dark:text-rose-300" />
                        ) : (
                          <ShieldCheck className="h-4 w-4 text-emerald-700 dark:text-emerald-300" />
                        )}
                        <div className="text-xs">
                          <span className="text-[var(--text-muted)]">Phát hiện </span>
                          <strong
                            className={`font-mono tabular-nums ${
                              (selfHealingReport?.brokenSelectorsFound ?? 0) > 0
                                ? 'text-rose-700 dark:text-rose-300'
                                : 'text-emerald-700 dark:text-emerald-300'
                            }`}
                          >
                            {selfHealingReport?.brokenSelectorsFound ?? 0}
                          </strong>
                          <span className="text-[var(--text-muted)]"> selector bị gãy do PR</span>
                        </div>
                      </div>

                      {patchedCount > 0 && (
                        <div className="flex items-center gap-1.5 rounded-xl bg-emerald-500/14 px-3 py-2 text-xs font-semibold text-emerald-700 dark:text-emerald-300">
                          <CheckCircle2 className="h-3.5 w-3.5" />
                          <span>
                            Đã vá {patchedCount}/{selfHealingReport?.proposals.length ?? 0}
                          </span>
                        </div>
                      )}
                    </div>

                    <button
                      type="button"
                      disabled={loadingSelfHealing}
                      onClick={() => void handleRescanSelfHealing()}
                      className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--bg-surface-2)] px-3.5 py-2 text-xs font-semibold text-[var(--text-primary)] transition-colors hover:brightness-105 disabled:opacity-50"
                    >
                      <RefreshCw
                        className={`h-3.5 w-3.5 ${loadingSelfHealing ? 'animate-spin' : ''}`}
                      />
                      <span>{loadingSelfHealing ? 'Đang quét...' : 'Quét lại'}</span>
                    </button>
                  </div>

                  {selfHealingError && (
                    <div className="flex items-center justify-between gap-2 rounded-xl bg-rose-500/14 px-4 py-3 text-xs text-rose-700 dark:text-rose-300">
                      <div className="flex items-center gap-2">
                        <AlertTriangle className="h-4 w-4 shrink-0" />
                        <span>{selfHealingError}</span>
                      </div>
                      <button
                        type="button"
                        onClick={() => void handleRescanSelfHealing()}
                        className="rounded-lg bg-rose-500/18 px-2.5 py-1 text-[11px] font-semibold hover:bg-rose-500/28"
                      >
                        Thử lại
                      </button>
                    </div>
                  )}

                  {loadingSelfHealing && !selfHealingReport ? (
                    <div className="flex flex-1 flex-col items-center justify-center gap-3 rounded-2xl bg-[var(--bg-surface)]/65 py-16 text-center">
                      <Loader2 className="h-7 w-7 animate-spin text-violet-600 dark:text-violet-300" />
                      <p className="text-xs font-medium text-[var(--text-primary)]">
                        Autify đang đối chiếu PR template diff với các file *.spec.ts...
                      </p>
                    </div>
                  ) : selfHealingReport && selfHealingReport.proposals.length === 0 ? (
                    <div className="flex flex-col items-center justify-center gap-3 rounded-2xl bg-emerald-500/12 px-6 py-14 text-center">
                      <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-emerald-500/18 text-emerald-700 dark:text-emerald-300">
                        <ShieldCheck className="h-6 w-6" />
                      </div>
                      <h3 className="text-sm font-semibold text-emerald-800 dark:text-emerald-200">
                        Không phát hiện selector .spec nào bị vỡ bởi thay đổi template trong PR này
                      </h3>
                      <p className="max-w-lg text-xs leading-relaxed text-[var(--text-secondary)]">
                        Đã quét {selfHealingReport.scannedSpecFiles} file kiểm thử (.spec) và đối
                        chiếu toàn bộ thuộc tính <code className="font-mono">data-testid</code>,{' '}
                        <code className="font-mono">aria-label</code>, class CSS &amp; role trong
                        PR. Toàn bộ bộ locator hiện tại đều an toàn.
                      </p>
                    </div>
                  ) : (
                    <div className="flex flex-col gap-3.5">
                      {selfHealingReport?.proposals.map((proposal) => {
                        const patchId = appliedPatches[proposal.id] ?? proposal.appliedPatchId;
                        const isPatched = Boolean(patchId);
                        const isPatching = Boolean(patchingIds[proposal.id]);
                        const isUndoing = Boolean(undoingIds[proposal.id]);
                        const confidencePct = normalizeConfidence(proposal.confidence);
                        const strategyMeta = STRATEGY_META[proposal.strategy];

                        return (
                          <div
                            key={proposal.id}
                            className="prism-card flex flex-col gap-3 rounded-2xl p-4"
                          >
                            {/* Proposal Header */}
                            <div className="flex flex-wrap items-center justify-between gap-3">
                              <div className="flex min-w-0 flex-wrap items-center gap-2">
                                <button
                                  type="button"
                                  onClick={() =>
                                    onOpenInEditor?.(proposal.specFilePath, proposal.specLine)
                                  }
                                  className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--bg-surface-2)]/85 px-2.5 py-1 font-mono text-xs font-semibold text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-active)]"
                                >
                                  <FileCode2 className="h-3.5 w-3.5 text-violet-600 dark:text-violet-300" />
                                  <span className="truncate">
                                    {proposal.specFilePath}:{proposal.specLine}
                                  </span>
                                </button>
                                <span
                                  className={`rounded-full px-2.5 py-0.5 font-mono text-[10.5px] font-semibold ${strategyMeta.badgeClass}`}
                                >
                                  {strategyMeta.label}
                                </span>
                              </div>

                              {/* Visual Confidence Bar */}
                              <div className="flex items-center gap-2.5">
                                <div className="h-2 w-24 overflow-hidden rounded-full bg-[var(--bg-surface-2)]">
                                  <div
                                    className={`h-full rounded-full transition-all ${
                                      confidencePct >= 80
                                        ? 'bg-gradient-to-r from-emerald-500 to-teal-400'
                                        : 'bg-gradient-to-r from-amber-500 to-orange-400'
                                    }`}
                                    style={{ width: `${confidencePct}%` }}
                                  />
                                </div>
                                <span
                                  className={`font-mono text-[11px] font-semibold tabular-nums ${
                                    confidencePct >= 80
                                      ? 'text-emerald-700 dark:text-emerald-300'
                                      : 'text-amber-700 dark:text-amber-300'
                                  }`}
                                >
                                  {confidencePct}% tin cậy
                                </span>
                              </div>
                            </div>

                            {/* Explanation Banner + Linked PR Template */}
                            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-[var(--bg-surface-2)]/65 px-3.5 py-2.5 text-xs">
                              <p className="min-w-0 flex-1 leading-relaxed text-[var(--text-secondary)]">
                                {proposal.reason}
                              </p>
                              {proposal.sourceTemplateFile && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    if (onOpenInEditor) {
                                      onOpenInEditor(
                                        proposal.sourceTemplateFile!,
                                        proposal.sourceTemplateLine
                                      );
                                    } else if (onJumpToFile) {
                                      onJumpToFile(proposal.sourceTemplateFile!);
                                      onClose();
                                    }
                                  }}
                                  className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-violet-500/14 px-2.5 py-1 font-mono text-[10.5px] font-medium text-violet-700 transition-colors hover:bg-violet-500/22 dark:text-violet-300"
                                >
                                  <span>
                                    {proposal.sourceTemplateFile}
                                    {proposal.sourceTemplateLine
                                      ? `:${proposal.sourceTemplateLine}`
                                      : ''}
                                  </span>
                                  <ExternalLink className="h-3 w-3" />
                                </button>
                              )}
                            </div>

                            {/* Selector Transformation Pill */}
                            <div className="flex flex-wrap items-center gap-2 font-mono text-[11px]">
                              <span className="rounded-lg bg-rose-500/12 px-2 py-0.5 text-rose-700 line-through dark:text-rose-300">
                                {proposal.originalSelector}
                              </span>
                              <ArrowRight className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                              <span className="rounded-lg bg-emerald-500/14 px-2 py-0.5 font-semibold text-emerald-700 dark:text-emerald-300">
                                {proposal.healedSelector}
                              </span>
                            </div>

                            {/* Crisp Before / After Selector Diff Box */}
                            <div className="overflow-hidden rounded-xl bg-[var(--bg-code)] font-mono text-[11.5px]">
                              <div className="flex items-start gap-2.5 bg-rose-500/14 px-3.5 py-2 text-rose-700 dark:text-rose-300">
                                <span className="select-none font-bold opacity-80">-</span>
                                <code className="min-w-0 flex-1 overflow-x-auto whitespace-pre">
                                  {proposal.beforeSpecLine}
                                </code>
                              </div>
                              <div className="flex items-start gap-2.5 bg-emerald-500/14 px-3.5 py-2 text-emerald-700 dark:text-emerald-300">
                                <span className="select-none font-bold opacity-80">+</span>
                                <code className="min-w-0 flex-1 overflow-x-auto whitespace-pre">
                                  {proposal.afterSpecLine}
                                </code>
                              </div>
                            </div>

                            {/* Action Buttons */}
                            <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                              <div className="flex flex-wrap items-center gap-2">
                                {isPatched && patchId ? (
                                  <>
                                    <span className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-500/16 px-3 py-1.5 text-xs font-semibold text-emerald-700 dark:text-emerald-300">
                                      <CheckCircle2 className="h-3.5 w-3.5" />
                                      <span>✓ Đã vá file</span>
                                    </span>
                                    <button
                                      type="button"
                                      disabled={isUndoing}
                                      onClick={() => void handleUndoProposal(proposal.id, patchId)}
                                      className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--bg-surface-2)] px-3 py-1.5 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:text-[var(--text-primary)] disabled:opacity-50"
                                    >
                                      {isUndoing ? (
                                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                                      ) : (
                                        <Undo2 className="h-3.5 w-3.5" />
                                      )}
                                      <span>Hoàn tác (Undo)</span>
                                    </button>
                                  </>
                                ) : (
                                  <button
                                    type="button"
                                    disabled={!proposal.canAutoPatch || isPatching}
                                    onClick={() => void handleApplyProposal(proposal)}
                                    className="prism-btn-glow inline-flex items-center gap-1.5 rounded-xl px-3.5 py-1.5 text-xs font-semibold"
                                  >
                                    {isPatching ? (
                                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                                    ) : (
                                      <Wand2 className="h-3.5 w-3.5" />
                                    )}
                                    <span>
                                      {isPatching ? 'Đang vá file...' : 'Vá file .spec.ts'}
                                    </span>
                                  </button>
                                )}
                              </div>

                              <div className="flex items-center gap-2">
                                {onOpenInEditor && (
                                  <button
                                    type="button"
                                    onClick={() =>
                                      onOpenInEditor(proposal.specFilePath, proposal.specLine)
                                    }
                                    className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--bg-surface-2)]/85 px-3 py-1.5 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-surface-2)] hover:text-[var(--text-primary)]"
                                  >
                                    <ExternalLink className="h-3.5 w-3.5" />
                                    <span>Mở trong {editorLabel || 'Editor'}</span>
                                  </button>
                                )}
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}

              {/* =================================================================
               * TAB 3: VISUAL REGRESSION BEFORE/AFTER SPLIT SLIDER
               * ================================================================= */}
              {activeTab === 'visual-diff' && (
                <div className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto p-3 sm:px-4 sm:py-3">
                  {/* Top Capture Control Bar */}
                  <div className="flex flex-col gap-2 rounded-2xl bg-[var(--bg-surface)]/90 px-3 py-2 shadow-xs">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          onClick={() => setShowVisualUrls((v) => !v)}
                          className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--bg-surface-2)]/85 px-3 py-1.5 text-[11.5px] font-medium text-[var(--text-secondary)] transition-colors hover:text-[var(--text-primary)]"
                        >
                          {showVisualUrls ? (
                            <ChevronDown className="h-3.5 w-3.5" />
                          ) : (
                            <ChevronRight className="h-3.5 w-3.5" />
                          )}
                          <Globe className="h-3.5 w-3.5" />
                          <span>Base / Head URL (tùy chọn)</span>
                        </button>

                        {/* Dark / Light Theme Segmented Pill */}
                        <div className="inline-flex items-center gap-1 rounded-xl bg-[var(--bg-surface-2)]/85 p-1">
                          <button
                            type="button"
                            onClick={() => setVisualTheme('dark')}
                            className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-0.5 text-[11px] font-semibold transition-colors ${
                              visualTheme === 'dark'
                                ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs'
                                : 'text-[var(--text-muted)] hover:text-[var(--text-secondary)]'
                            }`}
                          >
                            <Moon className="h-3 w-3" />
                            <span>Dark</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => setVisualTheme('light')}
                            className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-0.5 text-[11px] font-semibold transition-colors ${
                              visualTheme === 'light'
                                ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs'
                                : 'text-[var(--text-muted)] hover:text-[var(--text-secondary)]'
                            }`}
                          >
                            <Sun className="h-3 w-3" />
                            <span>Light</span>
                          </button>
                        </div>
                      </div>

                      <button
                        type="button"
                        disabled={loadingVisual || !runId}
                        onClick={() => void handleRunVisualRegression()}
                        className="prism-btn-glow inline-flex items-center gap-2 rounded-xl px-3.5 py-1.5 text-xs font-semibold"
                      >
                        {loadingVisual ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <Camera className="h-3.5 w-3.5" />
                        )}
                        <span>
                          {loadingVisual
                            ? 'Đang chụp Chromium & so sánh pixel...'
                            : 'Chụp & So sánh Pixel (Chromium)'}
                        </span>
                      </button>
                    </div>

                    {showVisualUrls && (
                      <div className="grid grid-cols-1 gap-2.5 pt-1 sm:grid-cols-2">
                        <input
                          type="text"
                          value={visualBaseUrl}
                          onChange={(e) => setVisualBaseUrl(e.target.value)}
                          placeholder="Base URL (Trước PR) — vd: http://localhost:4200"
                          className="rounded-xl bg-[var(--bg-surface-2)]/85 px-3 py-2 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:bg-[var(--bg-surface-2)] focus:outline-none"
                        />
                        <input
                          type="text"
                          value={visualHeadUrl}
                          onChange={(e) => setVisualHeadUrl(e.target.value)}
                          placeholder="Head URL (Sau PR) — vd: http://localhost:4201"
                          className="rounded-xl bg-[var(--bg-surface-2)]/85 px-3 py-2 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:bg-[var(--bg-surface-2)] focus:outline-none"
                        />
                      </div>
                    )}
                  </div>

                  {visualError && (
                    <div className="flex items-center justify-between gap-2 rounded-xl bg-rose-500/14 px-4 py-3 text-xs text-rose-700 dark:text-rose-300">
                      <div className="flex items-center gap-2">
                        <AlertTriangle className="h-4 w-4 shrink-0" />
                        <span>{visualError}</span>
                      </div>
                      <button
                        type="button"
                        onClick={() => void handleRunVisualRegression()}
                        className="rounded-lg bg-rose-500/18 px-2.5 py-1 text-[11px] font-semibold hover:bg-rose-500/28"
                      >
                        Chụp lại
                      </button>
                    </div>
                  )}

                  {loadingVisual && !visualReport ? (
                    <div className="flex flex-1 flex-col items-center justify-center gap-3 rounded-2xl bg-[var(--bg-surface)]/70 py-16 text-center">
                      <Loader2 className="h-7 w-7 animate-spin text-violet-600 dark:text-violet-300" />
                      <p className="text-xs font-semibold text-[var(--text-primary)]">
                        Đang dựng bản xem trước Trước PR &amp; Sau PR trên Chromium thật...
                      </p>
                      <p className="text-[11px] text-[var(--text-muted)]">
                        Pixelmatch đang tính độ lệch từng điểm ảnh và khoanh vùng thay đổi layout
                      </p>
                    </div>
                  ) : visualReport && activeVisualEntry ? (
                    <>
                      {/* View Selector Pills + Mode Switcher */}
                      <div className="flex flex-wrap items-center justify-between gap-2.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          {visualReport.entries.map((entry) => {
                            const selected = entry.id === activeVisualEntry.id;
                            const st = VISUAL_STATUS_META[entry.status];
                            return (
                              <button
                                key={entry.id}
                                type="button"
                                onClick={() => {
                                  setSelectedVisualId(entry.id);
                                  applySliderDomPosition(42);
                                  setSliderPos(42);
                                }}
                                className={`inline-flex items-center gap-2 rounded-xl px-3 py-1.5 text-xs font-medium transition-all ${
                                  selected
                                    ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-sm'
                                    : 'bg-[var(--bg-surface-2)]/60 text-[var(--text-secondary)] hover:bg-[var(--bg-surface)]/75'
                                }`}
                              >
                                <span className={`h-2 w-2 rounded-full ${st.dotClass}`} />
                                <span>{entry.label}</span>
                                <span
                                  className={`rounded-full px-1.5 py-0 font-mono text-[10px] font-semibold tabular-nums ${st.badgeClass}`}
                                >
                                  {entry.diffPercent.toFixed(2)}%
                                </span>
                              </button>
                            );
                          })}
                        </div>

                        {/* 3-Mode Switcher */}
                        <div className="inline-flex flex-wrap items-center gap-1 rounded-xl bg-[var(--bg-surface-2)]/80 p-1">
                          <VisualModeBtn
                            active={visualMode === 'slider'}
                            onClick={() => setVisualMode('slider')}
                            icon={<SplitSquareHorizontal className="h-3.5 w-3.5" />}
                            label="Kéo so sánh (Before ↔ After)"
                          />
                          <VisualModeBtn
                            active={visualMode === 'diff'}
                            onClick={() => setVisualMode('diff')}
                            icon={<ScanEye className="h-3.5 w-3.5" />}
                            label="Bản đồ Pixel Diff (Pixelmatch)"
                          />
                          <VisualModeBtn
                            active={visualMode === 'side-by-side'}
                            onClick={() => setVisualMode('side-by-side')}
                            icon={<Columns2 className="h-3.5 w-3.5" />}
                            label="Song song (Side-by-Side)"
                          />
                        </div>
                      </div>

                      {/* Main Visual Stage */}
                      <div className="rounded-2xl bg-[var(--bg-surface)] p-3 shadow-sm">
                        {visualMode === 'slider' && (
                          <div className="flex flex-col gap-2">
                            {/* Always-Visible Orientation Header — above the fold & zero overlap with screenshot */}
                            <div className="flex items-center justify-between gap-2 px-1 text-[11px]">
                              <span className="inline-flex items-center gap-1.5 rounded-full bg-amber-500/14 px-2.5 py-0.5 font-semibold text-amber-700 dark:text-amber-300">
                                <span className="h-1.5 w-1.5 rounded-full bg-amber-500" />
                                Trước PR (Baseline)
                              </span>
                              <span
                                ref={sliderPctLabelRef}
                                className="font-mono text-[10.5px] text-[var(--text-muted)] tabular-nums"
                              >
                                Kéo thanh giữa · {Math.round(sliderPos)}% /{' '}
                                {100 - Math.round(sliderPos)}%
                              </span>
                              <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-500/14 px-2.5 py-0.5 font-semibold text-emerald-700 dark:text-emerald-300">
                                Sau PR (Head)
                                <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
                              </span>
                            </div>

                            <div
                              ref={sliderContainerRef}
                              onPointerDown={handleSliderPointerDown}
                              onPointerMove={handleSliderPointerMove}
                              onPointerUp={handleSliderPointerUp}
                              onPointerCancel={handleSliderPointerUp}
                              className="relative mx-auto w-full shrink-0 cursor-ew-resize select-none overflow-hidden rounded-xl bg-[var(--bg-code)] shadow-xs"
                              style={{
                                touchAction: 'none',
                                aspectRatio: `${visualViewportW} / ${visualViewportH}`,
                                maxWidth: `${visualSliderMaxW}px`,
                                maxHeight: `${visualSliderMaxH}px`
                              }}
                            >
                              {/* Base layer: Sau PR (After) */}
                              <img
                                src={activeVisualEntry.afterDataUrl}
                                alt="Sau PR"
                                draggable={false}
                                className="pointer-events-none absolute inset-0 block h-full w-full object-contain"
                              />

                              {/* Clipped overlay: Trước PR (Before) */}
                              <div
                                ref={sliderClipRef}
                                className="pointer-events-none absolute inset-0"
                                style={{
                                  clipPath: `inset(0 ${100 - sliderPos}% 0 0)`,
                                  willChange: 'clip-path'
                                }}
                              >
                                <img
                                  src={activeVisualEntry.beforeDataUrl}
                                  alt="Trước PR"
                                  draggable={false}
                                  className="block h-full w-full object-contain"
                                />
                              </div>

                              {/* Vertical Luminous Hairline Divider + Draggable Handle */}
                              <div
                                ref={sliderDividerRef}
                                className="pointer-events-none absolute top-0 bottom-0 z-10"
                                style={{ left: `${sliderPos}%`, willChange: 'left' }}
                              >
                                <div className="h-full w-0.5 -translate-x-1/2 bg-gradient-to-b from-violet-400 via-white to-cyan-400 shadow-[0_0_16px_rgba(139,92,246,0.95)]" />
                                <div
                                  ref={sliderHandleRef}
                                  className="scale-100 absolute top-1/2 left-0 flex h-10 w-10 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full bg-[var(--bg-surface)] text-violet-700 shadow-lg transition-transform dark:text-violet-300"
                                >
                                  <MoveHorizontal className="h-4.5 w-4.5" />
                                </div>
                              </div>
                            </div>

                            {/* Accessible Range Control + Quick Snap Pills */}
                            <div className="flex flex-wrap items-center gap-3 rounded-xl bg-[var(--bg-surface-2)]/65 px-3 py-1.5">
                              <span className="text-[11px] font-medium text-[var(--text-secondary)]">
                                Trước PR
                              </span>
                              <input
                                ref={sliderRangeRef}
                                type="range"
                                min={0}
                                max={100}
                                step={1}
                                value={Math.round(sliderPos)}
                                onChange={(e) => {
                                  const next = Number(e.target.value);
                                  sliderLivePosRef.current = next;
                                  setSliderPos(next);
                                }}
                                aria-label="Thanh kéo so sánh Trước PR và Sau PR"
                                className="h-1.5 flex-1 cursor-pointer accent-violet-600 dark:accent-violet-400"
                              />
                              <span className="text-[11px] font-medium text-[var(--text-secondary)]">
                                Sau PR
                              </span>
                              <div className="flex items-center gap-1 pl-1">
                                {[0, 50, 100].map((preset) => (
                                  <button
                                    key={preset}
                                    type="button"
                                    onClick={() => {
                                      applySliderDomPosition(preset);
                                      setSliderPos(preset);
                                    }}
                                    className={`rounded-lg px-2 py-0.5 font-mono text-[10px] font-semibold transition-colors ${
                                      Math.round(sliderPos) === preset
                                        ? 'bg-violet-500/18 text-violet-700 dark:text-violet-300'
                                        : 'bg-[var(--bg-surface)] text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                                    }`}
                                  >
                                    {preset}%
                                  </button>
                                ))}
                              </div>
                            </div>
                          </div>
                        )}

                        {visualMode === 'diff' && (
                          <div className="flex flex-col gap-2.5">
                            <button
                              type="button"
                              onClick={() =>
                                setLightbox({
                                  src: activeVisualEntry.diffDataUrl,
                                  title: `Bản đồ Pixel Diff — ${activeVisualEntry.label}`,
                                  subtitle: `${activeVisualEntry.diffPercent.toFixed(2)}% lệch (${activeVisualEntry.diffPixels.toLocaleString()} px)`
                                })
                              }
                              className="group relative mx-auto block w-full shrink-0 overflow-hidden rounded-xl bg-[var(--bg-code)] text-left shadow-xs"
                              style={{
                                aspectRatio: `${visualViewportW} / ${visualViewportH}`,
                                maxWidth: `${visualDiffMaxW}px`,
                                maxHeight: `${visualDiffMaxH}px`
                              }}
                            >
                              <img
                                src={activeVisualEntry.diffDataUrl}
                                alt={`Pixelmatch diff: ${activeVisualEntry.label}`}
                                className="absolute inset-0 block h-full w-full object-contain"
                              />
                              <div className="pointer-events-none absolute bottom-3 left-3 inline-flex items-center gap-1.5 rounded-full bg-slate-950/72 px-3 py-1 text-[11px] font-semibold text-white shadow-sm backdrop-blur-md">
                                <Layers className="h-3 w-3 text-rose-400" />
                                Pixelmatch Heatmap ({activeVisualEntry.diffPercent.toFixed(2)}%)
                              </div>
                              <div className="pointer-events-none absolute right-3 bottom-3 inline-flex items-center gap-1.5 rounded-full bg-slate-950/72 px-3 py-1 text-[10.5px] font-semibold text-white opacity-0 shadow-sm backdrop-blur-md transition-opacity group-hover:opacity-100">
                                <Maximize2 className="h-3 w-3" />
                                Phóng to
                              </div>
                            </button>

                            {/* Changed Regions Bounding-Box Legend */}
                            {activeVisualEntry.changedRegions.length > 0 && (
                              <div className="flex flex-col gap-1.5 rounded-xl bg-[var(--bg-surface-2)]/60 p-2.5">
                                <span className="text-[11px] font-semibold text-[var(--text-primary)]">
                                  Các vùng thay đổi phát hiện bởi Pixelmatch (
                                  {activeVisualEntry.changedRegions.length})
                                </span>
                                <div className="flex flex-wrap gap-1.5">
                                  {activeVisualEntry.changedRegions.map((reg, idx) => (
                                    <span
                                      key={`${idx}-${reg.label}`}
                                      className="inline-flex items-center gap-1.5 rounded-full bg-rose-500/14 px-2.5 py-0.5 text-[11px] text-rose-700 dark:text-rose-300"
                                    >
                                      <span className="h-1.5 w-1.5 rounded-full bg-rose-500" />
                                      <span className="font-medium">{reg.label}</span>
                                      <span className="font-mono text-[10px] opacity-80">
                                        ({reg.x},{reg.y} · {reg.width}×{reg.height})
                                      </span>
                                    </span>
                                  ))}
                                </div>
                              </div>
                            )}
                          </div>
                        )}

                        {visualMode === 'side-by-side' && (
                          <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                            <div className="flex flex-col gap-1.5">
                              <div className="flex items-center justify-between">
                                <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
                                  <span className="h-2 w-2 rounded-full bg-amber-500" />
                                  Trước PR
                                </span>
                                <span className="font-mono text-[10px] text-[var(--text-muted)]">
                                  Base
                                </span>
                              </div>
                              <button
                                type="button"
                                onClick={() =>
                                  setLightbox({
                                    src: activeVisualEntry.beforeDataUrl,
                                    title: `Trước PR — ${activeVisualEntry.label}`
                                  })
                                }
                                className="overflow-hidden rounded-xl bg-[var(--bg-code)]"
                              >
                                <img
                                  src={activeVisualEntry.beforeDataUrl}
                                  alt="Trước PR"
                                  className="mx-auto block max-h-[380px] w-full object-contain"
                                />
                              </button>
                            </div>

                            <div className="flex flex-col gap-1.5">
                              <div className="flex items-center justify-between">
                                <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
                                  <span className="h-2 w-2 rounded-full bg-violet-500" />
                                  Sau PR
                                </span>
                                <span className="font-mono text-[10px] text-[var(--text-muted)]">
                                  Head
                                </span>
                              </div>
                              <button
                                type="button"
                                onClick={() =>
                                  setLightbox({
                                    src: activeVisualEntry.afterDataUrl,
                                    title: `Sau PR — ${activeVisualEntry.label}`
                                  })
                                }
                                className="overflow-hidden rounded-xl bg-[var(--bg-code)]"
                              >
                                <img
                                  src={activeVisualEntry.afterDataUrl}
                                  alt="Sau PR"
                                  className="mx-auto block max-h-[380px] w-full object-contain"
                                />
                              </button>
                            </div>
                          </div>
                        )}
                      </div>

                      {/* Bottom Metrics Strip */}
                      <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-2xl bg-[var(--bg-surface)]/90 px-3.5 py-2 shadow-xs">
                        <div className="flex flex-wrap items-center gap-2.5 text-xs">
                          <span
                            className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] font-semibold ${VISUAL_STATUS_META[activeVisualEntry.status].badgeClass}`}
                          >
                            <span
                              className={`h-1.5 w-1.5 rounded-full ${VISUAL_STATUS_META[activeVisualEntry.status].dotClass}`}
                            />
                            {VISUAL_STATUS_META[activeVisualEntry.status].label}
                          </span>

                          <span className="rounded-full bg-[var(--bg-surface-2)] px-2.5 py-1 font-mono text-[11px] font-semibold tabular-nums text-[var(--text-primary)]">
                            {activeVisualEntry.diffPercent.toFixed(2)}% khác biệt
                          </span>

                          <span className="font-mono text-[11px] tabular-nums text-[var(--text-secondary)]">
                            {activeVisualEntry.diffPixels.toLocaleString()} /{' '}
                            {activeVisualEntry.totalPixels.toLocaleString()} px
                          </span>

                          <span className="rounded-full bg-[var(--bg-surface-2)]/80 px-2.5 py-1 font-mono text-[10.5px] text-[var(--text-muted)]">
                            {activeVisualEntry.viewport.width} × {activeVisualEntry.viewport.height}
                          </span>

                          <span className="rounded-full bg-sky-500/12 px-2.5 py-1 text-[10.5px] font-medium text-sky-700 dark:text-sky-300">
                            {visualReport.mode === 'live-url' ? 'Live URL' : 'Chromium Sandbox'}
                          </span>
                        </div>

                        {activeVisualEntry.sourceFilePath && (
                          <button
                            type="button"
                            onClick={() => {
                              if (onOpenInEditor) {
                                onOpenInEditor(activeVisualEntry.sourceFilePath!);
                              } else if (onJumpToFile) {
                                onJumpToFile(activeVisualEntry.sourceFilePath!);
                                onClose();
                              }
                            }}
                            className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--bg-surface-2)] px-3 py-1.5 text-xs font-semibold text-[var(--text-primary)] transition-colors hover:brightness-105"
                          >
                            <ExternalLink className="h-3.5 w-3.5 text-violet-600 dark:text-violet-300" />
                            <span>Mở file component</span>
                          </button>
                        )}
                      </div>
                    </>
                  ) : (
                    <div className="flex flex-1 flex-col items-center justify-center gap-3 rounded-2xl bg-[var(--bg-surface)]/70 py-14 text-center">
                      <SplitSquareHorizontal className="h-7 w-7 text-[var(--text-muted)]" />
                      <p className="text-xs font-semibold text-[var(--text-primary)]">
                        Sẵn sàng chụp &amp; so sánh Visual Diff Trước ↔ Sau PR
                      </p>
                      <button
                        type="button"
                        onClick={() => void handleRunVisualRegression()}
                        className="prism-btn-glow inline-flex items-center gap-2 rounded-xl px-4 py-2 text-xs font-semibold"
                      >
                        <Camera className="h-3.5 w-3.5" />
                        <span>Chụp &amp; So sánh Pixel (Chromium)</span>
                      </button>
                    </div>
                  )}
                </div>
              )}

              {/* =================================================================
               * TAB 4: PRISMREVIEW MCP SERVER CLOSED-LOOP AI
               * ================================================================= */}
              {activeTab === 'mcp' && (
                <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4 sm:p-5">
                  {/* Visual 4-Step Closed-Loop Pipeline Banner */}
                  <div className="prism-aura shrink-0 rounded-2xl bg-[var(--bg-surface)]/95 p-3.5 shadow-xs">
                    <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <Plug className="h-4 w-4 text-violet-700 dark:text-violet-300" />
                        <h3 className="text-xs font-semibold text-[var(--text-primary)]">
                          Vòng lặp AI Tự xác minh &amp; Tự sửa lỗi khép kín (MCP Closed-Loop)
                        </h3>
                      </div>
                      {mcpConfig && (
                        <code className="rounded-full bg-[var(--bg-surface-2)] px-2.5 py-0.5 font-mono text-[10.5px] text-[var(--text-secondary)]">
                          {mcpConfig.command} {mcpConfig.args.join(' ')}
                        </code>
                      )}
                    </div>

                    <div className="grid grid-cols-1 gap-2.5 md:grid-cols-4">
                      <PipelineStepCard
                        step="01"
                        title="Claude Code / Cursor / Codex"
                        subtitle="AI Agent viết code, chỉnh UI & tạo thay đổi trên nhánh PR"
                        toneClass="bg-violet-500/14 text-violet-700 dark:text-violet-300"
                      />
                      <PipelineStepCard
                        step="02"
                        title="prism mcp (stdio)"
                        subtitle="Gọi trực tiếp 7 công cụ xác minh nội bộ qua giao thức MCP"
                        toneClass="bg-sky-500/14 text-sky-700 dark:text-sky-300"
                      />
                      <PipelineStepCard
                        step="03"
                        title="AST + Playwright + Autify Self-Heal"
                        subtitle="Quét AST, chạy Chromium E2E, Visual Diff & tự chữa selector"
                        toneClass="bg-amber-500/14 text-amber-700 dark:text-amber-300"
                      />
                      <PipelineStepCard
                        step="04"
                        title="Tự sửa code đến khi Xanh 100%"
                        subtitle="Nhận Root-Cause JSON & lặp lại đến khi pass toàn bộ cổng merge"
                        toneClass="bg-emerald-500/14 text-emerald-700 dark:text-emerald-300"
                      />
                    </div>
                  </div>

                  {mcpError && (
                    <div className="flex shrink-0 items-center gap-2 rounded-xl bg-rose-500/14 px-4 py-3 text-xs text-rose-700 dark:text-rose-300">
                      <AlertTriangle className="h-4 w-4 shrink-0" />
                      <span>{mcpError}</span>
                    </div>
                  )}

                  {loadingMcp && !mcpConfig ? (
                    <div className="flex shrink-0 flex-col items-center justify-center gap-2 rounded-2xl bg-[var(--bg-surface)]/70 py-14 text-center">
                      <Loader2 className="h-6 w-6 animate-spin text-sky-600 dark:text-sky-300" />
                      <p className="text-xs text-[var(--text-muted)]">
                        Đang tải cấu hình PrismReview MCP Server...
                      </p>
                    </div>
                  ) : mcpConfig ? (
                    <>
                      {/* 1-Click Copy Config Card — Action-First Above the Fold */}
                      <div className="flex shrink-0 flex-col overflow-hidden rounded-2xl bg-[var(--bg-surface)] shadow-xs">
                        <div className="flex flex-wrap items-center justify-between gap-2 bg-[var(--bg-surface-2)]/60 px-4 py-2.5">
                          <div className="inline-flex flex-wrap items-center gap-1 rounded-xl bg-[var(--bg-canvas)]/70 p-1">
                            <McpClientBtn
                              active={mcpClientTab === 'claude'}
                              onClick={() => setMcpClientTab('claude')}
                              label="Claude Code (.mcp.json)"
                            />
                            <McpClientBtn
                              active={mcpClientTab === 'cursor'}
                              onClick={() => setMcpClientTab('cursor')}
                              label="Cursor (.cursor/mcp.json)"
                            />
                            <McpClientBtn
                              active={mcpClientTab === 'codex'}
                              onClick={() => setMcpClientTab('codex')}
                              label="Codex CLI (config.toml)"
                            />
                          </div>

                          <button
                            type="button"
                            onClick={() =>
                              void handleCopy(
                                `mcp-${mcpClientTab}`,
                                activeMcpSnippet.content,
                                `Đã copy cấu hình ${activeMcpSnippet.filename}`
                              )
                            }
                            className={`inline-flex items-center gap-1.5 rounded-xl px-3.5 py-1.5 text-xs font-semibold transition-all ${
                              copiedKey === `mcp-${mcpClientTab}`
                                ? 'bg-emerald-500/18 text-emerald-700 dark:text-emerald-300'
                                : 'prism-btn-glow'
                            }`}
                          >
                            {copiedKey === `mcp-${mcpClientTab}` ? (
                              <Check className="h-3.5 w-3.5" />
                            ) : (
                              <Copy className="h-3.5 w-3.5" />
                            )}
                            <span>
                              {copiedKey === `mcp-${mcpClientTab}`
                                ? '✓ Đã copy'
                                : 'Copy cấu hình'}
                            </span>
                          </button>
                        </div>

                        <pre className="overflow-x-auto bg-[var(--bg-code)] p-3.5 font-mono text-[11.5px] leading-relaxed text-[var(--text-primary)]">
                          <code>{activeMcpSnippet.content}</code>
                        </pre>
                      </div>

                      {/* 2-Column Grid of All 7 MCP Tools */}
                      <div className="flex shrink-0 flex-col gap-2.5">
                        <div className="flex items-center justify-between">
                          <h3 className="text-xs font-semibold text-[var(--text-primary)]">
                            Danh sách công cụ MCP ({mcpConfig.tools.length} tools)
                          </h3>
                          <span className="text-[11px] text-[var(--text-muted)]">
                            Server: <code className="font-mono">{mcpConfig.serverName}</code>
                          </span>
                        </div>

                        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                          {mcpConfig.tools.map((tool) => {
                            const meta = MCP_CATEGORY_META[tool.category];
                            return (
                              <div
                                key={tool.name}
                                className="prism-card flex flex-col gap-2 rounded-xl p-3.5"
                              >
                                <div className="flex items-center justify-between gap-2">
                                  <code className="truncate font-mono text-xs font-semibold text-[var(--text-primary)]">
                                    {tool.name}
                                  </code>
                                  <span
                                    className={`shrink-0 rounded-full px-2.5 py-0.5 text-[10px] font-semibold ${meta.badgeClass}`}
                                  >
                                    {meta.label}
                                  </span>
                                </div>
                                <p className="text-xs leading-relaxed text-[var(--text-secondary)]">
                                  {tool.description}
                                </p>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    </>
                  ) : null}
                </div>
              )}
            </>
          )}
        </div>
      </div>

      {/* Full-Screen Screenshot Lightbox */}
      {lightbox && (
        <div
          className="fixed inset-0 z-[60] flex items-center justify-center bg-black/82 p-6 backdrop-blur-md"
          onClick={(e) => {
            e.stopPropagation();
            setLightbox(null);
          }}
        >
          <div
            className="prism-modal animate-fade-slide-up flex max-h-[92vh] max-w-6xl flex-col overflow-hidden rounded-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-4 bg-[var(--bg-elevated)]/85 px-4 py-3">
              <div className="min-w-0">
                <p className="truncate text-xs font-semibold text-[var(--text-primary)]">
                  {lightbox.title}
                </p>
                {lightbox.subtitle && (
                  <p className="truncate font-mono text-[10.5px] text-[var(--text-muted)]">
                    {lightbox.subtitle}
                  </p>
                )}
              </div>
              <button
                type="button"
                onClick={() => setLightbox(null)}
                aria-label="Đóng xem ảnh phóng to"
                className="rounded-lg p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="flex-1 overflow-auto bg-[var(--bg-code)] p-3">
              <img
                src={lightbox.src}
                alt={lightbox.title}
                className="mx-auto max-h-[80vh] w-auto rounded-xl object-contain"
              />
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

/* ============================================================================
 * Subcomponents — 100% Borderless Tonal Surface
 * ============================================================================ */

const StudioTabBtn: React.FC<{
  active: boolean;
  onClick: () => void;
  icon: React.ReactNode;
  label: string;
  badgeText?: string;
  badgeClass?: string;
}> = ({ active, onClick, icon, label, badgeText, badgeClass }) => (
  <button
    type="button"
    onClick={onClick}
    className={`inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-medium transition-all ${
      active
        ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-sm'
        : 'text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-secondary)]'
    }`}
  >
    {icon}
    <span>{label}</span>
    {badgeText !== undefined && (
      <span
        className={`rounded-full px-1.5 py-0 font-mono text-[10px] font-semibold tabular-nums ${
          badgeClass ?? 'bg-[var(--bg-canvas)] text-[var(--text-secondary)]'
        }`}
      >
        {badgeText}
      </span>
    )}
  </button>
);

const KpiPill: React.FC<{
  label: string;
  value: number;
  toneClass: string;
}> = ({ label, value, toneClass }) => (
  <span
    className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${toneClass}`}
  >
    <span className="opacity-85">{label}</span>
    <span className="font-mono tabular-nums">{value}</span>
  </span>
);

const TestStatusPill: React.FC<{ status: PrTestCaseResult['status'] }> = ({ status }) => {
  if (status === 'passed') {
    return (
      <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10px] font-semibold text-emerald-700 dark:text-emerald-300">
        ✓ Pass
      </span>
    );
  }
  if (status === 'healed') {
    return (
      <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-violet-500/16 px-2 py-0.5 text-[10px] font-semibold text-violet-700 dark:text-violet-300">
        ✨ Tự chữa
      </span>
    );
  }
  if (status === 'failed') {
    return (
      <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-rose-500/16 px-2 py-0.5 text-[10px] font-semibold text-rose-700 dark:text-rose-300">
        ✗ Lỗi
      </span>
    );
  }
  return (
    <span className="inline-flex shrink-0 items-center rounded-full bg-[var(--bg-surface-2)] px-2 py-0.5 text-[10px] font-medium text-[var(--text-muted)]">
      Bỏ qua
    </span>
  );
};

const DiagnosticCard: React.FC<{
  diag: RuntimeDiagnosticEvent;
  onOpenInEditor?: (filePath: string, line?: number) => void;
}> = ({ diag, onOpenInEditor }) => {
  const isError =
    diag.kind === 'page-error' ||
    diag.kind === 'network-error' ||
    diag.kind === 'assertion-failed';

  return (
    <div
      className={`flex flex-col gap-1 rounded-xl px-3.5 py-2.5 text-xs ${
        isError ? 'bg-rose-500/12' : 'bg-amber-500/12'
      }`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span
            className={`rounded-full px-2 py-0.5 font-mono text-[10px] font-semibold ${
              isError
                ? 'bg-rose-500/18 text-rose-700 dark:text-rose-300'
                : 'bg-amber-500/18 text-amber-700 dark:text-amber-300'
            }`}
          >
            {diag.kind}
          </span>
          {diag.statusCode !== undefined && (
            <span className="rounded-full bg-rose-500/20 px-1.5 py-0 font-mono text-[10px] font-semibold text-rose-800 dark:text-rose-200">
              HTTP {diag.statusCode}
            </span>
          )}
        </div>
        {diag.filePath && onOpenInEditor && (
          <button
            type="button"
            onClick={() => onOpenInEditor(diag.filePath!, diag.line)}
            className="inline-flex items-center gap-1 rounded-md bg-[var(--bg-surface)]/80 px-2 py-0.5 font-mono text-[10px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
          >
            <span>
              {diag.filePath}
              {diag.line ? `:${diag.line}` : ''}
            </span>
            <ExternalLink className="h-2.5 w-2.5" />
          </button>
        )}
      </div>
      <p className="font-mono text-[11px] leading-relaxed text-[var(--text-primary)]">
        {diag.message}
      </p>
      {(diag.url || diag.selector) && (
        <div className="flex flex-wrap items-center gap-2 font-mono text-[10px] text-[var(--text-muted)]">
          {diag.url && <span className="truncate">{diag.url}</span>}
          {diag.selector && (
            <code className="rounded bg-[var(--bg-surface)]/75 px-1.5 py-0.5">
              {diag.selector}
            </code>
          )}
        </div>
      )}
    </div>
  );
};

const VisualModeBtn: React.FC<{
  active: boolean;
  onClick: () => void;
  icon: React.ReactNode;
  label: string;
}> = ({ active, onClick, icon, label }) => (
  <button
    type="button"
    onClick={onClick}
    className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-[11px] font-semibold transition-all ${
      active
        ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs'
        : 'text-[var(--text-muted)] hover:text-[var(--text-secondary)]'
    }`}
  >
    {icon}
    <span>{label}</span>
  </button>
);

const McpClientBtn: React.FC<{
  active: boolean;
  onClick: () => void;
  label: string;
}> = ({ active, onClick, label }) => (
  <button
    type="button"
    onClick={onClick}
    className={`rounded-lg px-3 py-1 text-[11.5px] font-semibold transition-all ${
      active
        ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs'
        : 'text-[var(--text-muted)] hover:text-[var(--text-secondary)]'
    }`}
  >
    {label}
  </button>
);

const PipelineStepCard: React.FC<{
  step: string;
  title: string;
  subtitle: string;
  toneClass: string;
}> = ({ step, title, subtitle, toneClass }) => (
  <div className="flex flex-col gap-1.5 rounded-xl bg-[var(--bg-surface-2)]/60 p-3">
    <div className="flex items-center justify-between gap-2">
      <span
        className={`rounded-full px-2 py-0.5 font-mono text-[10px] font-bold ${toneClass}`}
      >
        BƯỚC {step}
      </span>
      <ArrowRight className="h-3 w-3 text-[var(--text-muted)] opacity-60" />
    </div>
    <p className="text-xs font-semibold text-[var(--text-primary)]">{title}</p>
    <p className="text-[11px] leading-relaxed text-[var(--text-secondary)]">{subtitle}</p>
  </div>
);
