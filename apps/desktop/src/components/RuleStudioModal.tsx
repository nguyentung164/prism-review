import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  BookOpenCheck,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Code2,
  Eye,
  FlaskConical,
  Loader2,
  Pencil,
  Plus,
  Search,
  ShieldAlert,
  ShieldBan,
  ShieldCheck,
  Sparkles,
  Trash2,
  Wand2,
  X,
  XCircle
} from 'lucide-react';
import {
  DEFAULT_REVIEW_RULES,
  type DryRunRuleResponse,
  type FalsePositiveSuppression,
  type ReviewRule,
  type RulePrecisionStats
} from '@prism/shared';
import { apiClient } from '../api/client';
import {
  CATEGORY_LABEL,
  SEVERITY_META,
  SUPPRESSION_SCOPE_META
} from '../utils/format';

interface RuleStudioModalProps {
  open: boolean;
  repoPath: string;
  activeRunId?: string;
  initialPrompt?: string;
  initialSampleCode?: string;
  onClose: () => void;
  onNotify: (kind: 'success' | 'error' | 'info', title: string, description?: string) => void;
}

const EXAMPLE_PROMPTS = [
  'Mọi service gọi API phải kế thừa BaseApiService và không gọi HttpClient trực tiếp',
  'Không được đặt file *.const.ts bên trong thư mục components/, phải gom vào shared/constants/',
  'Mọi nút submit thanh toán hoặc xóa dữ liệu phải có trạng thái disabled khi đang loading để chống double-click'
];

function parseCommaList(input: string): string[] {
  return input
    .split(/[\n,]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function parseTestSamples(input: string): string[] {
  const trimmed = input.trim();
  if (!trimmed) return [];
  if (trimmed.includes('\n---\n')) {
    return trimmed
      .split(/\n---\n/)
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return [trimmed];
}

export const RuleStudioModal: React.FC<RuleStudioModalProps> = ({
  open,
  repoPath,
  activeRunId,
  initialPrompt,
  initialSampleCode,
  onClose,
  onNotify
}) => {
  const [tab, setTab] = useState<'compile' | 'rules' | 'suppressions'>('compile');
  const [rules, setRules] = useState<ReviewRule[]>(DEFAULT_REVIEW_RULES);
  const [suppressions, setSuppressions] = useState<FalsePositiveSuppression[]>([]);
  const [stats, setStats] = useState<Record<string, RulePrecisionStats>>({});
  const [loading, setLoading] = useState(false);

  // Compiler & Rule Testbench state
  const [naturalText, setNaturalText] = useState(initialPrompt ?? '');
  const [sampleCode, setSampleCode] = useState(initialSampleCode ?? '');
  const [compiler, setCompiler] = useState<'heuristic' | 'claude-cli' | 'codex-cli'>('heuristic');
  const [compiling, setCompiling] = useState(false);
  const [draftRule, setDraftRule] = useState<ReviewRule | null>(null);
  const [draftExplanation, setDraftExplanation] = useState<string>('');
  const [isEditingExisting, setIsEditingExisting] = useState(false);
  const [savingRule, setSavingRule] = useState(false);

  // Editable text fields for Rule Testbench
  const [globsInput, setGlobsInput] = useState('');
  const [excludeGlobsInput, setExcludeGlobsInput] = useState('');
  const [patternInput, setPatternInput] = useState('');
  const [allowedPathsInput, setAllowedPathsInput] = useState('');
  const [disallowedPathsInput, setDisallowedPathsInput] = useState('');
  const [badSampleInput, setBadSampleInput] = useState('');
  const [goodSampleInput, setGoodSampleInput] = useState('');

  // Dry-Run state
  const [dryRunning, setDryRunning] = useState(false);
  const [dryRunResult, setDryRunResult] = useState<DryRunRuleResponse | null>(null);
  const [prMatchesExpanded, setPrMatchesExpanded] = useState(false);

  // Rules search
  const [ruleSearch, setRuleSearch] = useState('');

  const buildRuleFromEditor = useCallback(
    (base: ReviewRule): ReviewRule => {
      const globs = parseCommaList(globsInput);
      const excludeGlobs = parseCommaList(excludeGlobsInput);
      const allowedPaths = parseCommaList(allowedPathsInput);
      const disallowedPaths = parseCommaList(disallowedPathsInput);
      const mustMatch = parseTestSamples(badSampleInput);
      const mustNotMatch = parseTestSamples(goodSampleInput);

      return {
        ...base,
        globs: globs.length > 0 ? globs : base.globs,
        excludeGlobs: excludeGlobs.length > 0 ? excludeGlobs : undefined,
        pattern:
          base.engine === 'ast-regex' || base.pattern !== undefined
            ? patternInput.trim() || undefined
            : base.pattern,
        allowedPaths:
          base.engine === 'structure'
            ? allowedPaths.length > 0
              ? allowedPaths
              : undefined
            : base.allowedPaths,
        disallowedPaths:
          base.engine === 'structure'
            ? disallowedPaths.length > 0
              ? disallowedPaths
              : undefined
            : base.disallowedPaths,
        badExample: mustMatch[0] ?? base.badExample,
        goodExample: mustNotMatch[0] ?? base.goodExample,
        mustMatch: mustMatch.length > 0 ? mustMatch : undefined,
        mustNotMatch: mustNotMatch.length > 0 ? mustNotMatch : undefined
      };
    },
    [
      globsInput,
      excludeGlobsInput,
      patternInput,
      allowedPathsInput,
      disallowedPathsInput,
      badSampleInput,
      goodSampleInput
    ]
  );

  const executeDryRun = useCallback(
    async (targetRule: ReviewRule, mustMatch: string[], mustNotMatch: string[]) => {
      setDryRunning(true);
      setPrMatchesExpanded(false);
      try {
        const res = await apiClient.dryRunRule({
          repoPath: repoPath || '.',
          rule: targetRule,
          runId: activeRunId,
          mustMatch: mustMatch.length > 0 ? mustMatch : undefined,
          mustNotMatch: mustNotMatch.length > 0 ? mustNotMatch : undefined
        });
        setDryRunResult(res);
      } catch (err) {
        onNotify(
          'error',
          'Chạy thử Dry-Run thất bại',
          err instanceof Error ? err.message : 'Vui lòng kiểm tra Engine server'
        );
      } finally {
        setDryRunning(false);
      }
    },
    [repoPath, activeRunId, onNotify]
  );

  const loadRuleIntoEditor = useCallback(
    (rule: ReviewRule, explanation: string, existing: boolean, autoDryRun = true) => {
      const badInit =
        rule.mustMatch && rule.mustMatch.length > 0
          ? rule.mustMatch.join('\n---\n')
          : (rule.badExample ?? '');
      const goodInit =
        rule.mustNotMatch && rule.mustNotMatch.length > 0
          ? rule.mustNotMatch.join('\n---\n')
          : (rule.goodExample ?? '');

      setDraftRule(rule);
      setDraftExplanation(explanation);
      setIsEditingExisting(existing);
      setGlobsInput(rule.globs.join(', '));
      setExcludeGlobsInput((rule.excludeGlobs ?? []).join(', '));
      setPatternInput(rule.pattern ?? '');
      setAllowedPathsInput((rule.allowedPaths ?? []).join(', '));
      setDisallowedPathsInput((rule.disallowedPaths ?? []).join(', '));
      setBadSampleInput(badInit);
      setGoodSampleInput(goodInit);
      setDryRunResult(null);
      setPrMatchesExpanded(false);

      if (autoDryRun) {
        void executeDryRun(rule, parseTestSamples(badInit), parseTestSamples(goodInit));
      }
    },
    [executeDryRun]
  );

  useEffect(() => {
    if (!open) return;
    if (initialPrompt) {
      setNaturalText(initialPrompt);
      setSampleCode(initialSampleCode ?? '');
      setTab('compile');
      setDraftRule(null);
      setDraftExplanation('');
      setIsEditingExisting(false);
      setDryRunResult(null);
    }
  }, [open, initialPrompt, initialSampleCode]);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    const load = async () => {
      setLoading(true);
      try {
        const res = await apiClient.listRules(repoPath || '.');
        if (!cancelled) {
          setRules(res.rules.length > 0 ? res.rules : DEFAULT_REVIEW_RULES);
          setSuppressions(res.suppressions ?? []);
          setStats(res.stats ?? {});
        }
      } catch {
        if (!cancelled) {
          setRules(DEFAULT_REVIEW_RULES);
          setStats({});
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [open, repoPath]);

  const filteredRules = useMemo(() => {
    const q = ruleSearch.trim().toLowerCase();
    if (!q) return rules;
    return rules.filter(
      (r) =>
        r.name.toLowerCase().includes(q) ||
        r.id.toLowerCase().includes(q) ||
        r.description.toLowerCase().includes(q)
    );
  }, [rules, ruleSearch]);

  if (!open) return null;

  const handleCompile = async () => {
    if (!naturalText.trim()) return;
    setCompiling(true);
    try {
      const res = await apiClient.compileRule({
        repoPath: repoPath || '.',
        naturalLanguage: naturalText.trim(),
        sampleCode: sampleCode.trim() || undefined,
        provider: compiler
      });
      loadRuleIntoEditor(res.rule, res.explanation || res.rule.description, false, true);
    } catch (err) {
      onNotify(
        'error',
        'Không thể biên dịch Rule',
        err instanceof Error ? err.message : 'Vui lòng kiểm tra Engine server'
      );
    } finally {
      setCompiling(false);
    }
  };

  const handleManualDryRun = () => {
    if (!draftRule) return;
    const prepared = buildRuleFromEditor(draftRule);
    setDraftRule(prepared);
    void executeDryRun(
      prepared,
      parseTestSamples(badSampleInput),
      parseTestSamples(goodSampleInput)
    );
  };

  const handleToggleDraftMode = () => {
    if (!draftRule) return;
    const nextMode: 'enforce' | 'shadow' = draftRule.mode === 'shadow' ? 'enforce' : 'shadow';
    setDraftRule({ ...draftRule, mode: nextMode });
  };

  const handleSaveDraft = async () => {
    if (!draftRule) return;
    const prepared = buildRuleFromEditor(draftRule);
    setSavingRule(true);
    try {
      const res = await apiClient.saveRule(repoPath || '.', prepared);
      setRules(res.rules);
      setDraftRule(null);
      setDraftExplanation('');
      setIsEditingExisting(false);
      setDryRunResult(null);
      setNaturalText('');
      setSampleCode('');
      setTab('rules');
      onNotify(
        'success',
        isEditingExisting ? 'Đã cập nhật Rule trong .review-rules/' : 'Đã lưu Rule vào .review-rules/',
        `Rule "${prepared.name}" (${prepared.mode === 'shadow' ? 'Shadow Mode' : 'Enforce'}) sẽ áp dụng từ lần review tiếp theo.`
      );
    } catch (err) {
      onNotify(
        'error',
        'Lưu Rule thất bại',
        err instanceof Error ? err.message : 'Lỗi không xác định'
      );
    } finally {
      setSavingRule(false);
    }
  };

  const handleToggleRule = async (rule: ReviewRule) => {
    const updated: ReviewRule = { ...rule, enabled: !rule.enabled };
    setRules((prev) => prev.map((r) => (r.id === rule.id ? updated : r)));
    try {
      const res = await apiClient.saveRule(repoPath || '.', updated);
      setRules(res.rules);
    } catch (err) {
      setRules((prev) => prev.map((r) => (r.id === rule.id ? rule : r)));
      onNotify(
        'error',
        'Cập nhật trạng thái Rule thất bại',
        err instanceof Error ? err.message : undefined
      );
    }
  };

  const handleToggleRuleMode = async (rule: ReviewRule) => {
    const nextMode: 'enforce' | 'shadow' = rule.mode === 'shadow' ? 'enforce' : 'shadow';
    const updated: ReviewRule = { ...rule, mode: nextMode };
    setRules((prev) => prev.map((r) => (r.id === rule.id ? updated : r)));
    try {
      const res = await apiClient.saveRule(repoPath || '.', updated);
      setRules(res.rules);
      onNotify(
        'info',
        nextMode === 'shadow' ? `Đã chuyển "${rule.name}" sang Shadow` : `Đã bật Enforce cho "${rule.name}"`,
        nextMode === 'shadow'
          ? 'Rule chỉ theo dõi độ chính xác, chưa trừ điểm PR hay đẩy lên GitHub.'
          : 'Rule sẽ tính vào điểm PR và xuất review bình thường.'
      );
    } catch (err) {
      setRules((prev) => prev.map((r) => (r.id === rule.id ? rule : r)));
      onNotify(
        'error',
        'Đổi chế độ Shadow/Enforce thất bại',
        err instanceof Error ? err.message : undefined
      );
    }
  };

  const handleEditExistingRule = (rule: ReviewRule) => {
    setTab('compile');
    loadRuleIntoEditor(rule, rule.description, true, true);
  };

  const handleDeleteRule = async (ruleId: string) => {
    try {
      const res = await apiClient.deleteRule(repoPath || '.', ruleId);
      setRules(res.rules);
      onNotify('success', 'Đã xóa Rule', ruleId);
    } catch (err) {
      onNotify(
        'error',
        'Không thể xóa Rule',
        err instanceof Error ? err.message : undefined
      );
    }
  };

  const handleDeleteSuppression = async (id: string) => {
    try {
      const res = await apiClient.deleteSuppression(repoPath || '.', id);
      setSuppressions(res.suppressions);
      onNotify('success', 'Đã gỡ bộ lọc False Positive');
    } catch (err) {
      onNotify(
        'error',
        'Không thể gỡ suppression',
        err instanceof Error ? err.message : undefined
      );
    }
  };

  const effectivePreviewRule = draftRule ? buildRuleFromEditor(draftRule) : null;
  const passedTests = dryRunResult
    ? dryRunResult.testResults.filter((t) => t.passed).length
    : 0;
  const totalTests = dryRunResult ? dryRunResult.testResults.length : 0;
  const failedTests = dryRunResult
    ? dryRunResult.testResults.filter((t) => !t.passed)
    : [];
  const highNoiseWarning = Boolean(
    dryRunResult && (dryRunResult.prMatchCount > 20 || dryRunResult.warning)
  );

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
      onClick={onClose}
    >
      <div
        className="prism-modal animate-fade-slide-up flex max-h-[88vh] w-full max-w-4xl flex-col overflow-hidden rounded-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Modal Header */}
        <div className="flex items-center justify-between border-b border-[var(--border-hairline)] px-5 py-3.5">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-xl bg-violet-500/15 text-violet-700 dark:text-violet-300">
              <BookOpenCheck className="h-4 w-4" />
            </div>
            <div>
              <h2 className="text-sm font-semibold text-[var(--text-primary)]">
                Rule Studio — Quản trị độ chính xác &amp; Chuẩn Review
              </h2>
              <p className="text-[11px] text-[var(--text-muted)]">
                Lưu trực tiếp tại <code className="font-mono">.review-rules/</code> · Kiểm thử ReDoS, Dry-Run trên PR thực &amp; theo dõi Shadow Mode.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Navigation Tabs */}
        <div className="flex items-center gap-1 border-b border-[var(--border-hairline)] bg-[var(--bg-canvas)]/45 px-5 py-2">
          <TabBtn
            active={tab === 'compile'}
            onClick={() => setTab('compile')}
            icon={<Wand2 className="h-3.5 w-3.5 text-violet-700 dark:text-violet-300" />}
            label="Tạo Rule bằng Tiếng Việt"
          />
          <TabBtn
            active={tab === 'rules'}
            onClick={() => setTab('rules')}
            icon={<Code2 className="h-3.5 w-3.5 text-emerald-700 dark:text-emerald-300" />}
            label="Bộ Rule đang chạy"
            count={rules.filter((r) => r.enabled).length}
          />
          <TabBtn
            active={tab === 'suppressions'}
            onClick={() => setTab('suppressions')}
            icon={<ShieldBan className="h-3.5 w-3.5 text-amber-700 dark:text-amber-300" />}
            label="Bộ nhớ Báo sai"
            count={suppressions.length}
          />
        </div>

        {/* Modal Body */}
        <div className="flex-1 overflow-y-auto p-5">
          {tab === 'compile' && (
            <div className="flex flex-col gap-4">
              {isEditingExisting && draftRule ? (
                <div className="flex items-center justify-between gap-2 rounded-xl border border-violet-500/30 bg-violet-500/[0.08] px-3.5 py-2 text-xs">
                  <div className="flex items-center gap-2 text-[var(--text-primary)]">
                    <Pencil className="h-3.5 w-3.5 text-violet-700 dark:text-violet-300" />
                    <span>
                      Đang chỉnh sửa Rule có sẵn:{' '}
                      <strong className="font-mono">{draftRule.id}</strong>
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setDraftRule(null);
                      setIsEditingExisting(false);
                      setDryRunResult(null);
                    }}
                    className="rounded-md px-2 py-0.5 text-[11px] font-medium text-violet-700 hover:bg-violet-500/15 dark:text-violet-300"
                  >
                    Tạo Rule mới
                  </button>
                </div>
              ) : (
                <>
                  <div>
                    <label className="block text-xs font-semibold text-[var(--text-primary)]">
                      Mô tả quy tắc bằng ngôn ngữ tự nhiên (Tiếng Việt hoặc Tiếng Anh)
                    </label>
                    <textarea
                      rows={3}
                      value={naturalText}
                      onChange={(e) => setNaturalText(e.target.value)}
                      placeholder='Ví dụ: "Mọi service gọi API phải kế thừa BaseApiService và không inject HttpClient trực tiếp"'
                      className="mt-2 w-full rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-canvas)] p-3 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-violet-500/60 focus:outline-none"
                    />

                    {/* Quick example chips */}
                    <div className="mt-2 flex flex-wrap items-center gap-1.5">
                      <span className="text-[10px] text-[var(--text-muted)]">Gợi ý nhanh:</span>
                      {EXAMPLE_PROMPTS.map((ex) => (
                        <button
                          key={ex}
                          type="button"
                          onClick={() => setNaturalText(ex)}
                          className="max-w-xs truncate rounded-full border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-2.5 py-0.5 text-[10px] text-[var(--text-secondary)] transition-colors hover:border-violet-500/40 hover:text-[var(--text-primary)]"
                        >
                          {ex}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div>
                    <label className="block text-xs font-medium text-[var(--text-secondary)]">
                      Đoạn code ví dụ sai / cần kiểm tra (tùy chọn)
                    </label>
                    <textarea
                      rows={2}
                      value={sampleCode}
                      onChange={(e) => setSampleCode(e.target.value)}
                      placeholder="Dán 1 đoạn code mẫu để compiler sinh regex/AST chính xác hơn..."
                      className="mt-1.5 w-full rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-code)] p-2.5 font-mono text-[11px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-violet-500/60 focus:outline-none"
                    />
                  </div>

                  {/* Compiler Selector + Action */}
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex items-center gap-1.5">
                      <span className="text-xs text-[var(--text-muted)]">Trình biên dịch:</span>
                      {(
                        [
                          ['heuristic', 'Heuristic / Nhanh'],
                          ['claude-cli', 'Claude Sub'],
                          ['codex-cli', 'Codex Sub']
                        ] as const
                      ).map(([id, label]) => (
                        <button
                          key={id}
                          type="button"
                          onClick={() => setCompiler(id)}
                          className={`rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors ${
                            compiler === id
                              ? 'border-violet-500/45 bg-violet-500/15 text-violet-700 dark:text-violet-300'
                              : 'border-[var(--border-hairline)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                          }`}
                        >
                          {label}
                        </button>
                      ))}
                    </div>

                    <button
                      type="button"
                      disabled={compiling || !naturalText.trim()}
                      onClick={() => void handleCompile()}
                      className="prism-btn-glow inline-flex items-center gap-1.5 rounded-xl px-4 py-2 text-xs font-semibold"
                    >
                      {compiling ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Sparkles className="h-3.5 w-3.5" />
                      )}
                      Biên dịch Rule
                    </button>
                  </div>
                </>
              )}

              {/* Compiled / Edited Rule Preview + Testbench + Dry-Run */}
              {draftRule && effectivePreviewRule && (
                <div className="prism-card animate-fade-slide-up flex flex-col gap-3.5 rounded-xl border-violet-500/35 p-4">
                  {/* Rule Header + Primary Actions */}
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-700 dark:text-emerald-400" />
                        <span className="text-xs font-semibold text-[var(--text-primary)]">
                          {draftRule.name}
                        </span>
                        <span className="rounded bg-violet-500/15 px-1.5 py-0.5 font-mono text-[10px] text-violet-700 dark:text-violet-300">
                          {draftRule.engine}
                        </span>
                        <span
                          className={`rounded border px-1.5 py-0 text-[10px] font-semibold ${SEVERITY_META[draftRule.severity].badgeClass}`}
                        >
                          {SEVERITY_META[draftRule.severity].label}
                        </span>
                        {draftRule.mode === 'shadow' && (
                          <span className="rounded border border-dashed border-amber-500/45 bg-amber-500/10 px-1.5 py-0 text-[10px] font-semibold text-amber-700 dark:text-amber-300">
                            Shadow Mode
                          </span>
                        )}
                      </div>
                      <p className="mt-1 text-xs text-[var(--text-secondary)]">
                        {draftExplanation || draftRule.description}
                      </p>
                    </div>

                    <div className="flex shrink-0 flex-wrap items-center gap-2">
                      <button
                        type="button"
                        disabled={dryRunning}
                        onClick={handleManualDryRun}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-violet-500/40 bg-violet-500/12 px-3 py-1.5 text-xs font-semibold text-violet-700 transition-colors hover:bg-violet-500/20 disabled:opacity-50 dark:text-violet-300"
                      >
                        {dryRunning ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <FlaskConical className="h-3.5 w-3.5" />
                        )}
                        Chạy thử trên PR hiện tại (Dry-Run)
                      </button>

                      <button
                        type="button"
                        disabled={savingRule || (dryRunResult !== null && !dryRunResult.regexSafe)}
                        onClick={() => void handleSaveDraft()}
                        className="prism-btn-glow inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-xs font-semibold"
                        title={
                          dryRunResult && !dryRunResult.regexSafe
                            ? 'Regex có nguy cơ ReDoS — hãy sửa pattern trước khi lưu'
                            : undefined
                        }
                      >
                        {savingRule ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <Plus className="h-3.5 w-3.5" />
                        )}
                        {isEditingExisting ? 'Cập nhật Rule' : 'Lưu vào .review-rules/'}
                      </button>
                    </div>
                  </div>

                  {/* Scope & Pattern Controls */}
                  <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                    <div>
                      <label className="block text-[10.5px] font-medium text-[var(--text-secondary)]">
                        Phạm vi file (globs, phân tách bằng dấu phẩy)
                      </label>
                      <input
                        type="text"
                        value={globsInput}
                        onChange={(e) => setGlobsInput(e.target.value)}
                        placeholder="**/*.ts, **/*.html"
                        className="mt-1 w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-2.5 py-1.5 font-mono text-[11px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-violet-500/60 focus:outline-none"
                      />
                    </div>
                    <div>
                      <label className="block text-[10.5px] font-medium text-[var(--text-secondary)]">
                        Loại trừ (excludeGlobs, tùy chọn)
                      </label>
                      <input
                        type="text"
                        value={excludeGlobsInput}
                        onChange={(e) => setExcludeGlobsInput(e.target.value)}
                        placeholder="**/*.spec.ts, src/legacy/**"
                        className="mt-1 w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-2.5 py-1.5 font-mono text-[11px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-violet-500/60 focus:outline-none"
                      />
                    </div>
                  </div>

                  {/* Regex Pattern Input (for regex rules) */}
                  {(draftRule.engine === 'ast-regex' || draftRule.pattern !== undefined) && (
                    <div>
                      <label className="block text-[10.5px] font-medium text-[var(--text-secondary)]">
                        Biểu thức Regex (pattern)
                      </label>
                      <input
                        type="text"
                        value={patternInput}
                        onChange={(e) => setPatternInput(e.target.value)}
                        placeholder="Ví dụ: new\s+HttpClient\b"
                        className="mt-1 w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-code)] px-2.5 py-1.5 font-mono text-[11px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-violet-500/60 focus:outline-none"
                      />
                    </div>
                  )}

                  {/* Allowed / Disallowed Paths (for structure rules) */}
                  {draftRule.engine === 'structure' && (
                    <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                      <div>
                        <label className="block text-[10.5px] font-medium text-[var(--text-secondary)]">
                          Thư mục hợp lệ (allowedPaths)
                        </label>
                        <input
                          type="text"
                          value={allowedPathsInput}
                          onChange={(e) => setAllowedPathsInput(e.target.value)}
                          placeholder="src/app/shared/constants/**"
                          className="mt-1 w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-2.5 py-1.5 font-mono text-[11px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-violet-500/60 focus:outline-none"
                        />
                      </div>
                      <div>
                        <label className="block text-[10.5px] font-medium text-[var(--text-secondary)]">
                          Thư mục cấm đặt (disallowedPaths)
                        </label>
                        <input
                          type="text"
                          value={disallowedPathsInput}
                          onChange={(e) => setDisallowedPathsInput(e.target.value)}
                          placeholder="**/components/**"
                          className="mt-1 w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-2.5 py-1.5 font-mono text-[11px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-violet-500/60 focus:outline-none"
                        />
                      </div>
                    </div>
                  )}

                  {/* Shadow Mode Toggle Strip */}
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-canvas)]/60 px-3 py-2">
                    <div className="flex items-center gap-2 text-xs">
                      <Eye className="h-3.5 w-3.5 text-amber-600 dark:text-amber-400" />
                      <div>
                        <span className="font-medium text-[var(--text-primary)]">
                          Chế độ Shadow
                        </span>
                        <span className="ml-1.5 text-[11px] text-[var(--text-muted)]">
                          (theo dõi độ chính xác, chưa trừ điểm / chưa đẩy GitHub)
                        </span>
                      </div>
                    </div>
                    <div className="inline-flex rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-surface)] p-0.5 text-[11px]">
                      <button
                        type="button"
                        onClick={() => setDraftRule({ ...draftRule, mode: 'enforce' })}
                        className={`rounded-md px-2.5 py-0.5 font-medium transition-colors ${
                          draftRule.mode !== 'shadow'
                            ? 'bg-violet-500/18 text-violet-700 dark:text-violet-300'
                            : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                        }`}
                      >
                        Enforce
                      </button>
                      <button
                        type="button"
                        onClick={() => setDraftRule({ ...draftRule, mode: 'shadow' })}
                        className={`rounded-md px-2.5 py-0.5 font-medium transition-colors ${
                          draftRule.mode === 'shadow'
                            ? 'bg-amber-500/20 text-amber-700 dark:text-amber-300'
                            : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                        }`}
                      >
                        Shadow
                      </button>
                    </div>
                  </div>

                  {/* 2 Compact Test Inputs: Must Match (Bad) & Must Not Match (Good) */}
                  <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                    <div className="rounded-lg border border-rose-500/25 bg-rose-500/[0.05] p-2.5">
                      <label className="block text-[10.5px] font-semibold text-rose-700 dark:text-rose-400">
                        ✗ Mẫu phải bắt (Bad)
                      </label>
                      <textarea
                        rows={2}
                        value={badSampleInput}
                        onChange={(e) => setBadSampleInput(e.target.value)}
                        placeholder="Đoạn code sai mà rule BẮT BUỘC phải phát hiện..."
                        className="mt-1.5 w-full rounded-md border border-rose-500/20 bg-[var(--bg-code)] p-2 font-mono text-[11px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-rose-500/50 focus:outline-none"
                      />
                    </div>
                    <div className="rounded-lg border border-emerald-500/25 bg-emerald-500/[0.05] p-2.5">
                      <label className="block text-[10.5px] font-semibold text-emerald-700 dark:text-emerald-400">
                        ✓ Mẫu không được bắt (Good)
                      </label>
                      <textarea
                        rows={2}
                        value={goodSampleInput}
                        onChange={(e) => setGoodSampleInput(e.target.value)}
                        placeholder="Đoạn code đúng mà rule KHÔNG được báo nhầm..."
                        className="mt-1.5 w-full rounded-md border border-emerald-500/20 bg-[var(--bg-code)] p-2 font-mono text-[11px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-emerald-500/50 focus:outline-none"
                      />
                    </div>
                  </div>

                  {/* Dry-Run Results Strip */}
                  {(dryRunning || dryRunResult) && (
                    <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-canvas)]/75 p-3">
                      {dryRunning ? (
                        <div className="flex items-center gap-2 text-xs text-[var(--text-muted)]">
                          <Loader2 className="h-3.5 w-3.5 animate-spin text-violet-600 dark:text-violet-400" />
                          <span>Đang kiểm tra ReDoS, mẫu kiểm thử và chạy thử trên PR hiện tại...</span>
                        </div>
                      ) : dryRunResult ? (
                        <div className="flex flex-col gap-2.5">
                          <div className="flex flex-wrap items-center gap-2">
                            {/* ReDoS Safety Indicator */}
                            {dryRunResult.regexSafe ? (
                              <span className="inline-flex items-center gap-1 rounded-full border border-emerald-500/30 bg-emerald-500/12 px-2.5 py-0.5 text-[11px] font-semibold text-emerald-700 dark:text-emerald-300">
                                <ShieldCheck className="h-3 w-3" />
                                ✓ Regex an toàn
                              </span>
                            ) : (
                              <span className="inline-flex items-center gap-1 rounded-full border border-rose-500/40 bg-rose-500/15 px-2.5 py-0.5 text-[11px] font-semibold text-rose-700 dark:text-rose-300">
                                <ShieldAlert className="h-3 w-3" />
                                Regex không an toàn (ReDoS)
                              </span>
                            )}

                            {/* Test Cases Pass/Fail Chip */}
                            {totalTests > 0 && (
                              <span
                                className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] font-semibold tabular-nums ${
                                  passedTests === totalTests
                                    ? 'border-emerald-500/30 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                                    : 'border-rose-500/35 bg-rose-500/12 text-rose-700 dark:text-rose-300'
                                }`}
                              >
                                {passedTests === totalTests ? (
                                  <CheckCircle2 className="h-3 w-3" />
                                ) : (
                                  <XCircle className="h-3 w-3" />
                                )}
                                {passedTests === totalTests
                                  ? `✓ ${passedTests}/${totalTests} mẫu kiểm thử đạt`
                                  : `✗ ${passedTests}/${totalTests} mẫu kiểm thử đạt`}
                              </span>
                            )}

                            {/* Live PR Match Count */}
                            {activeRunId ? (
                              <button
                                type="button"
                                disabled={dryRunResult.prMatches.length === 0}
                                onClick={() => setPrMatchesExpanded((v) => !v)}
                                className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] font-semibold tabular-nums transition-colors ${
                                  dryRunResult.prMatchCount > 20
                                    ? 'border-rose-500/40 bg-rose-500/15 text-rose-700 hover:bg-rose-500/20 dark:text-rose-300'
                                    : dryRunResult.prMatchCount > 0
                                      ? 'border-violet-500/35 bg-violet-500/12 text-violet-700 hover:bg-violet-500/20 dark:text-violet-300'
                                      : 'border-[var(--border-hairline)] bg-[var(--bg-surface)] text-[var(--text-secondary)]'
                                }`}
                              >
                                {dryRunResult.prMatches.length > 0 &&
                                  (prMatchesExpanded ? (
                                    <ChevronDown className="h-3 w-3" />
                                  ) : (
                                    <ChevronRight className="h-3 w-3" />
                                  ))}
                                <span>Khớp {dryRunResult.prMatchCount} vị trí trên PR này</span>
                              </button>
                            ) : (
                              <span className="rounded-full border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-2.5 py-0.5 text-[10.5px] text-[var(--text-muted)]">
                                Mở một PR để xem Dry-Run trực tiếp trên diff
                              </span>
                            )}
                          </div>

                          {/* ReDoS Warning Detail */}
                          {!dryRunResult.regexSafe && dryRunResult.regexWarning && (
                            <div className="flex items-start gap-2 rounded-lg border border-rose-500/35 bg-rose-500/10 px-3 py-2 text-[11px] text-rose-700 dark:text-rose-300">
                              <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                              <span>{dryRunResult.regexWarning}</span>
                            </div>
                          )}

                          {/* Failed Test Samples Detail */}
                          {failedTests.length > 0 && (
                            <div className="flex flex-col gap-1 rounded-lg border border-rose-500/30 bg-rose-500/[0.07] p-2 text-[11px]">
                              {failedTests.map((ft, idx) => (
                                <div key={idx} className="flex items-start gap-1.5 text-rose-700 dark:text-rose-300">
                                  <XCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                                  <div className="min-w-0 flex-1">
                                    <span className="font-semibold">
                                      {ft.kind === 'must-match'
                                        ? 'Không bắt được mẫu Bad:'
                                        : 'Báo nhầm trên mẫu Good:'}
                                    </span>{' '}
                                    <code className="rounded bg-black/10 px-1 py-0.5 font-mono text-[10.5px] dark:bg-white/10">
                                      {ft.sample.slice(0, 120)}
                                    </code>
                                  </div>
                                </div>
                              ))}
                            </div>
                          )}

                          {/* High-Noise / >20 PR Matches Alert Banner */}
                          {highNoiseWarning && (
                            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-rose-500/35 bg-rose-500/10 px-3 py-2 text-[11px] text-rose-700 dark:text-rose-300">
                              <div className="flex items-start gap-2">
                                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                                <span>
                                  {dryRunResult.warning ||
                                    `Rule khớp tới ${dryRunResult.prMatchCount} vị trí trên PR này — dễ gây nhiễu! Nên thu hẹp globs/excludeGlobs hoặc bật Shadow Mode trước.`}
                                </span>
                              </div>
                              {draftRule.mode !== 'shadow' && (
                                <button
                                  type="button"
                                  onClick={handleToggleDraftMode}
                                  className="shrink-0 rounded-md border border-rose-500/40 bg-rose-500/15 px-2 py-0.5 text-[10.5px] font-semibold text-rose-700 hover:bg-rose-500/25 dark:text-rose-200"
                                >
                                  Bật Shadow Mode
                                </button>
                              )}
                            </div>
                          )}

                          {/* Expandable PR Matches Preview List */}
                          {prMatchesExpanded && dryRunResult.prMatches.length > 0 && (
                            <div className="max-h-44 overflow-y-auto rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-code)] p-2">
                              <div className="flex flex-col gap-1.5">
                                {dryRunResult.prMatches.map((m, idx) => (
                                  <div
                                    key={`${m.filePath}-${m.line}-${idx}`}
                                    className="rounded-md border border-[var(--border-hairline)]/60 bg-[var(--bg-surface)]/70 px-2.5 py-1.5"
                                  >
                                    <div className="font-mono text-[10px] font-semibold text-violet-700 dark:text-violet-300">
                                      {m.filePath}:{m.line}
                                    </div>
                                    <pre className="mt-0.5 overflow-x-auto font-mono text-[10.5px] text-[var(--text-secondary)]">
                                      {m.snippet}
                                    </pre>
                                  </div>
                                ))}
                              </div>
                            </div>
                          )}
                        </div>
                      ) : null}
                    </div>
                  )}

                  {/* Compiled JSON */}
                  <details>
                    <summary className="cursor-pointer text-[11px] font-medium text-[var(--text-muted)] hover:text-[var(--text-primary)]">
                      Xem cấu hình JSON đã biên dịch
                    </summary>
                    <pre className="mt-2 max-h-44 overflow-auto rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-code)] p-3 font-mono text-[11px] text-[var(--text-secondary)]">
                      {JSON.stringify(effectivePreviewRule, null, 2)}
                    </pre>
                  </details>
                </div>
              )}
            </div>
          )}

          {tab === 'rules' && (
            <div className="flex flex-col gap-3">
              <div className="relative">
                <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
                <input
                  type="text"
                  value={ruleSearch}
                  onChange={(e) => setRuleSearch(e.target.value)}
                  placeholder="Tìm rule theo tên, id hoặc mô tả..."
                  className="w-full rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-canvas)] py-2 pl-9 pr-3 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-violet-500/60 focus:outline-none"
                />
              </div>

              {loading ? (
                <div className="flex items-center justify-center py-10 text-xs text-[var(--text-muted)]">
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                  Đang tải bộ Rule...
                </div>
              ) : (
                <div className="flex flex-col gap-2">
                  {filteredRules.map((rule) => {
                    const sev = SEVERITY_META[rule.severity];
                    const ruleStats = stats[rule.id];
                    const precisionPct =
                      ruleStats && ruleStats.precision !== null
                        ? Math.round(ruleStats.precision * 100)
                        : null;
                    const isShadow = rule.mode === 'shadow';

                    return (
                      <div
                        key={rule.id}
                        className={`prism-card flex items-start justify-between gap-3 rounded-xl p-3.5 transition-opacity ${
                          rule.enabled ? '' : 'opacity-55'
                        }`}
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="text-xs font-semibold text-[var(--text-primary)]">
                              {rule.name}
                            </span>
                            <span
                              className={`rounded border px-1.5 py-0 text-[10px] font-semibold ${sev.badgeClass}`}
                            >
                              {sev.label}
                            </span>
                            <span className="rounded bg-[var(--bg-surface-2)] px-1.5 py-0 text-[10px] text-[var(--text-secondary)]">
                              {CATEGORY_LABEL[rule.category]}
                            </span>
                            <span className="rounded bg-violet-500/12 px-1.5 py-0 font-mono text-[10px] text-violet-700 dark:text-violet-300">
                              {rule.engine}
                            </span>

                            {/* Precision Scoreboard Badge */}
                            {ruleStats && precisionPct !== null && (
                              <span
                                title={`Đã chốt: ${ruleStats.accepted} · Bỏ qua: ${ruleStats.dismissed} · Báo sai (FP): ${ruleStats.falsePositives}`}
                                className={`rounded-full border px-2 py-0 font-mono text-[10px] font-semibold tabular-nums ${
                                  ruleStats.suggestDisable
                                    ? 'border-rose-500/40 bg-rose-500/15 text-rose-700 dark:text-rose-300'
                                    : ruleStats.noisy
                                      ? 'border-amber-500/40 bg-amber-500/15 text-amber-700 dark:text-amber-300'
                                      : precisionPct >= 80
                                        ? 'border-emerald-500/35 bg-emerald-500/14 text-emerald-700 dark:text-emerald-300'
                                        : 'border-[var(--border-hairline)] bg-[var(--bg-surface-2)] text-[var(--text-secondary)]'
                                }`}
                              >
                                {ruleStats.suggestDisable
                                  ? `Nên tắt ${precisionPct}%`
                                  : ruleStats.noisy
                                    ? `⚠ Hay báo nhầm ${precisionPct}%`
                                    : precisionPct >= 80
                                      ? `${precisionPct}% chính xác (${ruleStats.accepted}/${ruleStats.total})`
                                      : `${precisionPct}% (${ruleStats.accepted}/${ruleStats.total})`}
                              </span>
                            )}

                            {/* Shadow Badge */}
                            {isShadow && (
                              <span className="rounded border border-dashed border-amber-500/45 bg-amber-500/10 px-1.5 py-0 text-[10px] font-semibold text-amber-700 dark:text-amber-300">
                                Shadow
                              </span>
                            )}

                            {rule.source !== 'builtin' && (
                              <span className="rounded bg-cyan-500/15 px-1.5 py-0 text-[10px] font-medium text-cyan-700 dark:text-cyan-300">
                                Custom
                              </span>
                            )}
                          </div>
                          <p className="mt-1 text-xs leading-relaxed text-[var(--text-secondary)]">
                            {rule.description}
                          </p>
                          <div className="mt-1.5 flex flex-wrap items-center gap-1.5 font-mono text-[10px] text-[var(--text-muted)]">
                            <span>{rule.id}</span>
                            {rule.globs.length > 0 && (
                              <>
                                <span>·</span>
                                <span>{rule.globs.slice(0, 3).join(', ')}</span>
                              </>
                            )}
                            {rule.excludeGlobs && rule.excludeGlobs.length > 0 && (
                              <span className="rounded bg-[var(--bg-surface-2)] px-1.5 py-0 text-[9.5px] text-[var(--text-secondary)]">
                                Trừ: {rule.excludeGlobs.slice(0, 2).join(', ')}
                                {rule.excludeGlobs.length > 2
                                  ? ` +${rule.excludeGlobs.length - 2}`
                                  : ''}
                              </span>
                            )}
                          </div>
                        </div>

                        <div className="flex shrink-0 items-center gap-1.5">
                          {/* 1-Click Shadow <-> Enforce Toggle */}
                          <button
                            type="button"
                            onClick={() => void handleToggleRuleMode(rule)}
                            title={
                              isShadow
                                ? 'Đang ở Shadow Mode — bấm để chuyển sang Enforce'
                                : 'Đang ở Enforce — bấm để chuyển sang Shadow Mode (theo dõi độ chính xác)'
                            }
                            className={`rounded-lg border px-2 py-1 text-[10px] font-semibold transition-colors ${
                              isShadow
                                ? 'border-amber-500/40 bg-amber-500/12 text-amber-700 hover:bg-amber-500/20 dark:text-amber-300'
                                : 'border-[var(--border-hairline)] bg-[var(--bg-surface)] text-[var(--text-muted)] hover:border-violet-500/35 hover:text-[var(--text-primary)]'
                            }`}
                          >
                            {isShadow ? 'Shadow → Enforce' : 'Enforce → Shadow'}
                          </button>

                          {/* Edit / Dry-Run in Tab 1 */}
                          <button
                            type="button"
                            onClick={() => handleEditExistingRule(rule)}
                            className="rounded-lg p-1.5 text-[var(--text-muted)] transition-colors hover:bg-violet-500/15 hover:text-violet-700 dark:hover:text-violet-300"
                            title="Chỉnh sửa & Chạy thử Dry-Run"
                          >
                            <Pencil className="h-3.5 w-3.5" />
                          </button>

                          {rule.source !== 'builtin' && (
                            <button
                              type="button"
                              onClick={() => void handleDeleteRule(rule.id)}
                              className="rounded-lg p-1.5 text-[var(--text-muted)] transition-colors hover:bg-rose-500/15 hover:text-rose-700 dark:hover:text-rose-300"
                              title="Xóa rule tùy chỉnh"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          )}

                          <button
                            type="button"
                            role="switch"
                            aria-checked={rule.enabled}
                            onClick={() => void handleToggleRule(rule)}
                            className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full transition-colors ${
                              rule.enabled ? 'bg-violet-500' : 'bg-[var(--bg-surface-2)]'
                            }`}
                          >
                            <span
                              className={`inline-block h-3.5 w-3.5 rounded-full bg-white shadow transition-transform ${
                                rule.enabled ? 'translate-x-4.5' : 'translate-x-1'
                              }`}
                            />
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {tab === 'suppressions' && (
            <div className="flex flex-col gap-2.5">
              {suppressions.length === 0 ? (
                <div className="rounded-xl border border-dashed border-[var(--border-hairline)] py-12 text-center text-xs text-[var(--text-muted)]">
                  Chưa có mẫu báo sai (False Positive) nào được lưu. Khi bạn bấm “Báo sai” trên một lỗi, PrismReview sẽ tự ghi nhớ phạm vi bỏ qua tại đây.
                </div>
              ) : (
                suppressions.map((sup) => {
                  const scopeMeta = SUPPRESSION_SCOPE_META[sup.scope ?? 'file'];
                  return (
                    <div
                      key={sup.id}
                      className="prism-card flex items-start justify-between gap-3 rounded-xl p-3.5"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2 font-mono text-xs">
                          <span
                            className={`rounded border px-1.5 py-0 font-sans text-[10px] font-semibold ${scopeMeta.badgeClass}`}
                            title={scopeMeta.description}
                          >
                            {scopeMeta.shortLabel}
                          </span>
                          <span className="font-semibold text-amber-700 dark:text-amber-300">
                            {sup.ruleId}
                          </span>
                          <span className="font-sans text-[var(--text-muted)]">trên</span>
                          <span className="truncate text-[var(--text-primary)]">
                            {sup.filePattern}
                          </span>
                        </div>
                        {sup.symbolOrSnippet && (
                          <div className="mt-1 truncate font-mono text-[10.5px] text-[var(--text-muted)]">
                            Mẫu: <code className="rounded bg-[var(--bg-surface-2)] px-1">{sup.symbolOrSnippet}</code>
                          </div>
                        )}
                        <p className="mt-1 text-xs text-[var(--text-secondary)]">{sup.reason}</p>
                      </div>
                      <button
                        type="button"
                        onClick={() => void handleDeleteSuppression(sup.id)}
                        className="rounded-lg p-1.5 text-[var(--text-muted)] hover:bg-rose-500/15 hover:text-rose-700 dark:hover:text-rose-300"
                        title="Xóa suppression"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  );
                })
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

const TabBtn: React.FC<{
  active: boolean;
  onClick: () => void;
  icon: React.ReactNode;
  label: string;
  count?: number;
}> = ({ active, onClick, icon, label, count }) => (
  <button
    type="button"
    onClick={onClick}
    className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors ${
      active
        ? 'bg-[var(--bg-surface-2)] text-[var(--text-primary)]'
        : 'text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-secondary)]'
    }`}
  >
    {icon}
    <span>{label}</span>
    {typeof count === 'number' && (
      <span className="rounded-full bg-[var(--bg-canvas)] px-1.5 py-0 font-mono text-[10px] tabular-nums text-[var(--text-secondary)]">
        {count}
      </span>
    )}
  </button>
);
