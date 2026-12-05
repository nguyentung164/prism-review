import React, { useEffect, useMemo, useState } from 'react';
import {
  BookOpenCheck,
  CheckCircle2,
  Code2,
  Loader2,
  Plus,
  Search,
  ShieldBan,
  Sparkles,
  Trash2,
  Wand2,
  X
} from 'lucide-react';
import {
  DEFAULT_REVIEW_RULES,
  type CompileRuleResponse,
  type FalsePositiveSuppression,
  type ReviewRule
} from '@prism/shared';
import { apiClient } from '../api/client';
import { CATEGORY_LABEL, SEVERITY_META } from '../utils/format';

interface RuleStudioModalProps {
  open: boolean;
  repoPath: string;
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

export const RuleStudioModal: React.FC<RuleStudioModalProps> = ({
  open,
  repoPath,
  initialPrompt,
  initialSampleCode,
  onClose,
  onNotify
}) => {
  const [tab, setTab] = useState<'compile' | 'rules' | 'suppressions'>('compile');
  const [rules, setRules] = useState<ReviewRule[]>(DEFAULT_REVIEW_RULES);
  const [suppressions, setSuppressions] = useState<FalsePositiveSuppression[]>([]);
  const [loading, setLoading] = useState(false);

  // Compiler state
  const [naturalText, setNaturalText] = useState(initialPrompt ?? '');
  const [sampleCode, setSampleCode] = useState(initialSampleCode ?? '');
  const [compiler, setCompiler] = useState<'heuristic' | 'claude-cli' | 'codex-cli'>('heuristic');
  const [compiling, setCompiling] = useState(false);
  const [compiled, setCompiled] = useState<CompileRuleResponse | null>(null);
  const [savingRule, setSavingRule] = useState(false);

  // Rules search
  const [ruleSearch, setRuleSearch] = useState('');

  useEffect(() => {
    if (!open) return;
    if (initialPrompt) {
      setNaturalText(initialPrompt);
      setSampleCode(initialSampleCode ?? '');
      setTab('compile');
      setCompiled(null);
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
        }
      } catch {
        if (!cancelled) {
          setRules(DEFAULT_REVIEW_RULES);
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
      setCompiled(res);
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

  const handleSaveCompiled = async () => {
    if (!compiled) return;
    setSavingRule(true);
    try {
      const res = await apiClient.saveRule(repoPath || '.', compiled.rule);
      setRules(res.rules);
      setCompiled(null);
      setNaturalText('');
      setSampleCode('');
      setTab('rules');
      onNotify(
        'success',
        'Đã lưu Rule vào .review-rules/',
        `Rule "${compiled.rule.name}" sẽ được áp dụng từ lần review tiếp theo.`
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

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
      onClick={onClose}
    >
      <div
        className="prism-modal animate-fade-slide-up flex max-h-[86vh] w-full max-w-4xl flex-col overflow-hidden rounded-2xl"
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
                Rule Studio — Dạy chuẩn Review cho dự án
              </h2>
              <p className="text-[11px] text-[var(--text-muted)]">
                Lưu trực tiếp tại <code className="font-mono">.review-rules/</code> để cả team dùng chung qua Git.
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
            label="Biên dịch Rule từ Tiếng Việt"
          />
          <TabBtn
            active={tab === 'rules'}
            onClick={() => setTab('rules')}
            icon={<Code2 className="h-3.5 w-3.5 text-emerald-700 dark:text-emerald-300" />}
            label="Danh sách Rules"
            count={rules.filter((r) => r.enabled).length}
          />
          <TabBtn
            active={tab === 'suppressions'}
            onClick={() => setTab('suppressions')}
            icon={<ShieldBan className="h-3.5 w-3.5 text-amber-700 dark:text-amber-300" />}
            label="Báo sai đã nhớ (FP)"
            count={suppressions.length}
          />
        </div>

        {/* Modal Body */}
        <div className="flex-1 overflow-y-auto p-5">
          {tab === 'compile' && (
            <div className="flex flex-col gap-4">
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
                  onClick={handleCompile}
                  className="prism-btn-glow inline-flex items-center gap-1.5 rounded-xl px-4 py-2 text-xs font-semibold"
                >
                  {compiling ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Sparkles className="h-3.5 w-3.5" />
                  )}
                  Biên dịch thành Rule
                </button>
              </div>

              {/* Compiled Rule Preview */}
              {compiled && (
                <div className="prism-card animate-fade-slide-up rounded-xl border-violet-500/35 p-4">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div>
                      <div className="flex items-center gap-2">
                        <CheckCircle2 className="h-4 w-4 text-emerald-700 dark:text-emerald-400" />
                        <span className="text-xs font-semibold text-[var(--text-primary)]">
                          {compiled.rule.name}
                        </span>
                        <span className="rounded bg-violet-500/15 px-1.5 py-0.5 font-mono text-[10px] text-violet-700 dark:text-violet-300">
                          {compiled.rule.engine}
                        </span>
                      </div>
                      <p className="mt-1 text-xs text-[var(--text-secondary)]">
                        {compiled.explanation || compiled.rule.description}
                      </p>
                    </div>
                    <button
                      type="button"
                      disabled={savingRule}
                      onClick={handleSaveCompiled}
                      className="prism-btn-glow inline-flex shrink-0 items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-xs font-semibold"
                    >
                      {savingRule ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Plus className="h-3.5 w-3.5" />
                      )}
                      Lưu vào .review-rules/
                    </button>
                  </div>

                  {/* Good / Bad Examples */}
                  {(compiled.rule.goodExample || compiled.rule.badExample) && (
                    <div className="mt-3 grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                      {compiled.rule.badExample && (
                        <div className="rounded-lg border border-rose-500/25 bg-rose-500/[0.06] p-2.5">
                          <div className="text-[10px] font-semibold text-rose-700 dark:text-rose-400">
                            ✗ Ví dụ vi phạm (Bad)
                          </div>
                          <pre className="mt-1 overflow-x-auto font-mono text-[11px] text-[var(--text-primary)]">
                            {compiled.rule.badExample}
                          </pre>
                        </div>
                      )}
                      {compiled.rule.goodExample && (
                        <div className="rounded-lg border border-emerald-500/25 bg-emerald-500/[0.06] p-2.5">
                          <div className="text-[10px] font-semibold text-emerald-700 dark:text-emerald-400">
                            ✓ Ví dụ đạt chuẩn (Good)
                          </div>
                          <pre className="mt-1 overflow-x-auto font-mono text-[11px] text-[var(--text-primary)]">
                            {compiled.rule.goodExample}
                          </pre>
                        </div>
                      )}
                    </div>
                  )}

                  {/* Compiled JSON */}
                  <details className="mt-3">
                    <summary className="cursor-pointer text-[11px] font-medium text-[var(--text-muted)] hover:text-[var(--text-primary)]">
                      Xem cấu hình JSON đã biên dịch
                    </summary>
                    <pre className="mt-2 max-h-44 overflow-auto rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-code)] p-3 font-mono text-[11px] text-[var(--text-secondary)]">
                      {JSON.stringify(compiled.rule, null, 2)}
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
                          </div>
                        </div>

                        <div className="flex shrink-0 items-center gap-2">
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
                  Chưa có mẫu báo sai (False Positive) nào được lưu. Khi bạn bấm “Báo sai” trên một lỗi, PrismReview sẽ tự ghi nhớ tại đây.
                </div>
              ) : (
                suppressions.map((sup) => (
                  <div
                    key={sup.id}
                    className="prism-card flex items-start justify-between gap-3 rounded-xl p-3.5"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2 font-mono text-xs">
                        <span className="font-semibold text-amber-700 dark:text-amber-300">{sup.ruleId}</span>
                        <span className="text-[var(--text-muted)]">trên</span>
                        <span className="truncate text-[var(--text-primary)]">{sup.filePattern}</span>
                      </div>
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
                ))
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
