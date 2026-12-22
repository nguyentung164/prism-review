import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  BookOpenCheck,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Code2,
  Cpu,
  Download,
  Eye,
  FileText,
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
  Wrench,
  X,
  XCircle
} from 'lucide-react';
import {
  DEFAULT_REVIEW_RULES,
  describeStack,
  type DryRunRuleResponse,
  type FalsePositiveSuppression,
  type ProjectProfile,
  type RepoInstructionFile,
  type ReviewRule,
  type RuleEngineKind,
  type RulePrecisionStats
} from '@prism/shared';
import { apiClient, isAbortError } from '../api/client';
import {
  CATEGORY_LABEL,
  SEVERITY_META,
  SUPPRESSION_SCOPE_META
} from '../utils/format';
import { AiBadge } from './AiBadge';
import { MotionModal, SlidingTabIndicator } from './motion/PrismMotion';

interface RuleStudioModalProps {
  open: boolean;
  repoPath: string;
  activeRunId?: string;
  initialPrompt?: string;
  initialSampleCode?: string;
  onClose: () => void;
  onNotify: (kind: 'success' | 'error' | 'info', title: string, description?: string) => void;
  onAiUsageUpdated?: () => void;
}

const EXAMPLE_PROMPTS: Array<{ label: string; prompt: string }> = [
  {
    label: 'Cấm inject HttpClient trực tiếp',
    prompt: 'Mọi service gọi API phải kế thừa BaseApiService và không gọi HttpClient trực tiếp'
  },
  {
    label: 'Cấm *.const.ts trong components/',
    prompt: 'Không được đặt file *.const.ts bên trong thư mục components/, phải gom vào shared/constants/'
  },
  {
    label: 'Nút submit cần trạng thái loading',
    prompt: 'Mọi nút submit thanh toán hoặc xóa dữ liệu phải có trạng thái disabled khi đang loading để chống double-click'
  }
];

const RULES_FOR_REPO = 'repo';

function getScopeBadgeClass(label: string): string {
  const lower = label.trim().toLowerCase();
  if (lower === 'fe' || lower === 'frontend' || lower === 'web') {
    return 'bg-cyan-500/14 text-cyan-700 dark:text-cyan-300';
  }
  if (lower === 'be' || lower === 'backend' || lower === 'api') {
    return 'bg-violet-500/15 text-violet-700 dark:text-violet-300';
  }
  if (lower === 'batch' || lower === 'worker' || lower === 'jobs') {
    return 'bg-amber-500/15 text-amber-700 dark:text-amber-300';
  }
  if (lower === 'mobile' || lower === 'flutter' || lower === 'ios' || lower === 'android') {
    return 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300';
  }
  if (lower === 'lessons') {
    return 'bg-rose-500/14 text-rose-700 dark:text-rose-300';
  }
  if (lower === 'chung') {
    return 'bg-indigo-500/15 text-indigo-700 dark:text-indigo-300';
  }
  return 'bg-sky-500/14 text-sky-700 dark:text-sky-300';
}

function inferScopeLabelFromSegment(segment: string): string {
  const lower = segment.trim().toLowerCase();
  if (/^(?:frontend|front-end|web|webapp|client|ui)$/.test(lower)) return 'FE';
  if (/^(?:backend|back-end|server|api|core-api)$/.test(lower)) return 'BE';
  if (/^(?:batch|worker|workers|jobs|cron)$/.test(lower)) return 'Batch';
  if (/^(?:mobile|mobile-app|app-mobile|flutter|ios|android|companion)$/.test(lower)) return 'Mobile';
  if (/^(?:desktop|electron|tauri)$/.test(lower)) return 'Desktop';
  if (/^(?:shared|common|libs?)$/.test(lower)) return 'Shared';
  return segment;
}

function inferRuleScopeLabel(rule: ReviewRule): string {
  if (rule.pack) return rule.pack;
  const importedMatch = rule.description.match(/\(Imported from ([^)]+)\)/i);
  if (importedMatch?.[1]) {
    const rel = importedMatch[1].trim().replace(/\\/g, '/');
    const lowerRel = rel.toLowerCase();
    if (/(?:lesson|post[-_]?mortem|pitfall)/i.test(lowerRel)) return 'Lessons';
    const lastSlash = rel.lastIndexOf('/');
    if (lastSlash > 0) {
      const dir = rel.slice(0, lastSlash);
      if (dir !== 'docs' && !dir.startsWith('docs/') && !dir.startsWith('.')) {
        const seg = dir.split('/').filter(Boolean).pop() ?? dir;
        return inferScopeLabelFromSegment(seg);
      }
    }
  }

  for (const glob of rule.globs ?? []) {
    const cleaned = glob.trim().replace(/\\/g, '/');
    if (!cleaned || cleaned.startsWith('!') || cleaned.startsWith('*')) continue;
    const prefix = cleaned.replace(/\/\*\*.*$/, '').replace(/\/\*.*$/, '').replace(/\/+$/, '');
    if (prefix && !prefix.includes('*')) {
      const seg = prefix.split('/').filter(Boolean).pop() ?? prefix;
      return inferScopeLabelFromSegment(seg);
    }
  }

  return 'Chung';
}

type EditableEngineKind = Extract<
  RuleEngineKind,
  'ast-grep' | 'ast-regex' | 'structure' | 'ai-scoped'
>;
type AstGrepLanguage = NonNullable<ReviewRule['astGrepLanguage']>;

const EDITABLE_ENGINES: Array<{
  id: EditableEngineKind;
  label: string;
  hint: string;
}> = [
  {
    id: 'ast-grep',
    label: 'ast-grep',
    hint: 'AST Structural · Rust (khớp cấu trúc cây cú pháp + Auto-Fix)'
  },
  {
    id: 'ast-regex',
    label: 'ast-regex',
    hint: 'Biểu thức Regex dòng code (chạy tức thì)'
  },
  {
    id: 'structure',
    label: 'structure',
    hint: 'Kiểm tra vị trí thư mục allowedPaths / disallowedPaths'
  },
  {
    id: 'ai-scoped',
    label: 'ai-scoped',
    hint: 'AI đánh giá ngữ nghĩa theo phạm vi & từ khóa trigger'
  }
];

const AST_GREP_LANGUAGES: AstGrepLanguage[] = ['typescript', 'javascript', 'tsx', 'html', 'css'];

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
  onNotify,
  onAiUsageUpdated
}) => {
  const normalizedRepoPath = repoPath.trim();
  const hasRepo = normalizedRepoPath.length > 0 && normalizedRepoPath !== '.';
  const repoDisplayName = useMemo(() => {
    if (!hasRepo) return '';
    const cleaned = normalizedRepoPath.replace(/\/+$/, '');
    return cleaned.split('/').filter(Boolean).pop() ?? cleaned;
  }, [hasRepo, normalizedRepoPath]);
  const [tab, setTab] = useState<'compile' | 'import' | 'rules' | 'suppressions'>('compile');
  const [rules, setRules] = useState<ReviewRule[]>(DEFAULT_REVIEW_RULES);
  const [suppressions, setSuppressions] = useState<FalsePositiveSuppression[]>([]);
  const [stats, setStats] = useState<Record<string, RulePrecisionStats>>({});
  const [projects, setProjects] = useState<ProjectProfile[]>([]);
  const [inactiveRuleIds, setInactiveRuleIds] = useState<ReadonlySet<string>>(new Set());
  const [loading, setLoading] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [reloadSeq, setReloadSeq] = useState(0);
  const rulesMutationSeqRef = useRef(0);

  // Compiler & Rule Testbench state
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [naturalText, setNaturalText] = useState(initialPrompt ?? '');
  const [sampleCode, setSampleCode] = useState(initialSampleCode ?? '');
  const [showSampleCode, setShowSampleCode] = useState(Boolean(initialSampleCode?.trim()));
  const [compiler, setCompiler] = useState<'heuristic' | 'claude-cli' | 'codex-cli'>('heuristic');
  const [compiling, setCompiling] = useState(false);
  const [compileElapsedSec, setCompileElapsedSec] = useState(0);
  const [draftRule, setDraftRule] = useState<ReviewRule | null>(null);
  const [draftExplanation, setDraftExplanation] = useState<string>('');
  const [isEditingExisting, setIsEditingExisting] = useState(false);
  const [savingRule, setSavingRule] = useState(false);
  const openRef = useRef(open);
  openRef.current = open;
  const compileAbortRef = useRef<AbortController | null>(null);
  const importAbortRef = useRef<AbortController | null>(null);

  // Editable text fields for Rule Testbench
  const [globsInput, setGlobsInput] = useState('');
  const [excludeGlobsInput, setExcludeGlobsInput] = useState('');
  const [patternInput, setPatternInput] = useState('');
  const [astGrepLanguageInput, setAstGrepLanguageInput] = useState<AstGrepLanguage>('typescript');
  const [fixPatternInput, setFixPatternInput] = useState('');
  const [allowedPathsInput, setAllowedPathsInput] = useState('');
  const [disallowedPathsInput, setDisallowedPathsInput] = useState('');
  const [badSampleInput, setBadSampleInput] = useState('');
  const [goodSampleInput, setGoodSampleInput] = useState('');

  // Auto-Import Repo Instructions (CLAUDE.md / REVIEW.md / AGENTS.md / .cursor/rules / Lessons) — preview-first!
  const [discoveredFiles, setDiscoveredFiles] = useState<RepoInstructionFile[]>([]);
  const [selectedDiscoveredPaths, setSelectedDiscoveredPaths] = useState<Set<string>>(
    () => new Set()
  );
  const [extraDocPathInput, setExtraDocPathInput] = useState('');
  const [extraDocPaths, setExtraDocPaths] = useState<string[]>([]);
  const [addingExtraDoc, setAddingExtraDoc] = useState(false);
  const [importCompiler, setImportCompiler] = useState<'heuristic' | 'claude-cli' | 'codex-cli'>(
    'heuristic'
  );
  const [importingRepoRules, setImportingRepoRules] = useState(false);
  const [importElapsedSec, setImportElapsedSec] = useState(0);
  const [savingImportedRules, setSavingImportedRules] = useState(false);
  const [importedPreviewRules, setImportedPreviewRules] = useState<ReviewRule[]>([]);
  const [selectedImportRuleIds, setSelectedImportRuleIds] = useState<Set<string>>(
    () => new Set()
  );
  const [previewScopeFilter, setPreviewScopeFilter] = useState<string>('all');
  const [importPreviewSourceLabel, setImportPreviewSourceLabel] = useState('');
  const [importResultMsg, setImportResultMsg] = useState<string | null>(null);

  // Dry-Run state
  const previewSeq = useRef(0);
  const [dryRunning, setDryRunning] = useState(false);
  const [dryRunResult, setDryRunResult] = useState<DryRunRuleResponse | null>(null);
  const [prMatchesExpanded, setPrMatchesExpanded] = useState(false);

  // Rules search & scope filter
  const [ruleSearch, setRuleSearch] = useState('');
  const [ruleScopeFilter, setRuleScopeFilter] = useState<string>(RULES_FOR_REPO);

  const buildRuleFromEditor = useCallback(
    (base: ReviewRule): ReviewRule => {
      const globs = parseCommaList(globsInput);
      const excludeGlobs = parseCommaList(excludeGlobsInput);
      const allowedPaths = parseCommaList(allowedPathsInput);
      const disallowedPaths = parseCommaList(disallowedPathsInput);
      const mustMatch = parseTestSamples(badSampleInput);
      const mustNotMatch = parseTestSamples(goodSampleInput);

      const isPatternEngine =
        base.engine === 'ast-regex' || base.engine === 'ast-grep';
      const isStructureEngine = base.engine === 'structure';
      const trimmedPattern = patternInput.trim();

      return {
        ...base,
        globs: globs.length > 0 ? globs : base.globs,
        excludeGlobs: excludeGlobs.length > 0 ? excludeGlobs : undefined,
        pattern:
          isPatternEngine || (isStructureEngine && trimmedPattern.length > 0)
            ? trimmedPattern || undefined
            : undefined,
        astGrepLanguage:
          base.engine === 'ast-grep' ? astGrepLanguageInput : undefined,
        fixPattern:
          base.engine === 'ast-grep' ? fixPatternInput.trim() || undefined : undefined,
        allowedPaths: isStructureEngine
          ? allowedPaths.length > 0
            ? allowedPaths
            : undefined
          : undefined,
        disallowedPaths: isStructureEngine
          ? disallowedPaths.length > 0
            ? disallowedPaths
            : undefined
          : undefined,
        badExample: mustMatch[0],
        goodExample: mustNotMatch[0],
        mustMatch: mustMatch.length > 0 ? mustMatch : undefined,
        mustNotMatch: mustNotMatch.length > 0 ? mustNotMatch : undefined
      };
    },
    [
      globsInput,
      excludeGlobsInput,
      patternInput,
      astGrepLanguageInput,
      fixPatternInput,
      allowedPathsInput,
      disallowedPathsInput,
      badSampleInput,
      goodSampleInput
    ]
  );

  const executeDryRun = useCallback(
    async (targetRule: ReviewRule, mustMatch: string[], mustNotMatch: string[]) => {
      const seq = ++previewSeq.current;
      setDryRunning(true);
      setPrMatchesExpanded(false);
      try {
        const res = await apiClient.dryRunRule({
          repoPath: hasRepo ? normalizedRepoPath : '',
          rule: targetRule,
          runId: activeRunId,
          mustMatch: mustMatch.length > 0 ? mustMatch : undefined,
          mustNotMatch: mustNotMatch.length > 0 ? mustNotMatch : undefined
        });
        if (seq === previewSeq.current) setDryRunResult(res);
      } catch (err) {
        if (seq !== previewSeq.current) return;
        onNotify(
          'error',
          'Chạy thử Dry-Run thất bại',
          err instanceof Error ? err.message : 'Vui lòng kiểm tra Engine server'
        );
      } finally {
        if (seq === previewSeq.current) setDryRunning(false);
      }
    },
    [hasRepo, normalizedRepoPath, activeRunId, onNotify]
  );

  const invalidatePreview = useCallback(() => {
    previewSeq.current++;
    setDryRunning(false);
    setDryRunResult(null);
  }, []);

  const loadRuleIntoEditor = useCallback(
    (rule: ReviewRule, explanation: string, existing: boolean, autoDryRun = true) => {
      setAdvancedOpen(false);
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
      setAstGrepLanguageInput(rule.astGrepLanguage ?? 'typescript');
      setFixPatternInput(rule.fixPattern ?? '');
      setAllowedPathsInput((rule.allowedPaths ?? []).join(', '));
      setDisallowedPathsInput((rule.disallowedPaths ?? []).join(', '));
      setBadSampleInput(badInit);
      setGoodSampleInput(goodInit);
      invalidatePreview();
      setPrMatchesExpanded(false);

      if (autoDryRun) {
        void executeDryRun(rule, parseTestSamples(badInit), parseTestSamples(goodInit));
      }
    },
    [executeDryRun, invalidatePreview]
  );

  useEffect(() => {
    invalidatePreview();
  }, [activeRunId, normalizedRepoPath, invalidatePreview]);

  useEffect(() => {
    if (!open) return;
    if (initialPrompt) {
      setNaturalText(initialPrompt);
      setSampleCode(initialSampleCode ?? '');
      setShowSampleCode(Boolean(initialSampleCode?.trim()));
      setTab('compile');
      setDraftRule(null);
      setDraftExplanation('');
      setIsEditingExisting(false);
      invalidatePreview();
    }
  }, [open, initialPrompt, initialSampleCode, invalidatePreview]);

  useEffect(() => {
    if (!open) return;
    if (!hasRepo) {
      setRules(DEFAULT_REVIEW_RULES);
      setSuppressions([]);
      setStats({});
      setProjects([]);
      setInactiveRuleIds(new Set());
      setListError(null);
      setLoading(false);
      return;
    }
    let cancelled = false;
    const load = async () => {
      setLoading(true);
      setListError(null);
      try {
        const res = await apiClient.listRules(normalizedRepoPath);
        if (!cancelled) {
          setRules(res.rules.length > 0 ? res.rules : DEFAULT_REVIEW_RULES);
          setSuppressions(res.suppressions ?? []);
          setStats(res.stats ?? {});
          setProjects(res.projects ?? []);
          setInactiveRuleIds(new Set(res.inactiveRuleIds ?? []));
        }
      } catch (err) {
        if (!cancelled) {
          const msg =
            err instanceof Error
              ? err.message
              : 'Không thể tải danh sách Rule từ Engine server';
          setListError(msg);
          setSuppressions([]);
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
  }, [open, hasRepo, normalizedRepoPath, reloadSeq]);

  useEffect(() => {
    if (!open || !hasRepo) {
      setDiscoveredFiles([]);
      setSelectedDiscoveredPaths(new Set());
      setExtraDocPaths([]);
      setExtraDocPathInput('');
      setImportResultMsg(null);
      setPreviewScopeFilter('all');
      setRuleScopeFilter('all');
      return;
    }
    let cancelled = false;
    setDiscoveredFiles([]);
    setSelectedDiscoveredPaths(new Set());
    setExtraDocPaths([]);
    setExtraDocPathInput('');
    setImportResultMsg(null);
    setPreviewScopeFilter('all');

    const discover = async () => {
      try {
        const res = await apiClient.discoverRepoInstructions(normalizedRepoPath);
        if (!cancelled) {
          const found = res.files ?? [];
          setDiscoveredFiles(found);
          setSelectedDiscoveredPaths(new Set(found.map((f) => f.relativePath)));
        }
      } catch {
        // Silently ignore if no instruction files or engine doesn't expose discovery yet
      }
    };
    void discover();
    return () => {
      cancelled = true;
    };
  }, [open, hasRepo, normalizedRepoPath]);

  const availableRuleScopes = useMemo(() => {
    const counts = new Map<string, number>();
    for (const r of rules) {
      const label = inferRuleScopeLabel(r);
      // Packs for other stacks stay out of the way until the whole list is asked for.
      if (inactiveRuleIds.has(r.id) && ruleScopeFilter !== 'all' && ruleScopeFilter !== label) continue;
      counts.set(label, (counts.get(label) ?? 0) + 1);
    }
    return Array.from(counts.entries()).sort((a, b) => {
      if (a[0] === 'Chung') return -1;
      if (b[0] === 'Chung') return 1;
      return a[0].localeCompare(b[0]);
    });
  }, [rules, inactiveRuleIds, ruleScopeFilter]);

  const filteredRules = useMemo(() => {
    const q = ruleSearch.trim().toLowerCase();
    return rules.filter((r) => {
      if (ruleScopeFilter === RULES_FOR_REPO) {
        if (inactiveRuleIds.has(r.id)) return false;
      } else if (ruleScopeFilter !== 'all' && inferRuleScopeLabel(r) !== ruleScopeFilter) {
        return false;
      }
      if (!q) return true;
      return (
        r.name.toLowerCase().includes(q) ||
        r.id.toLowerCase().includes(q) ||
        r.description.toLowerCase().includes(q) ||
        r.globs.some((g) => g.toLowerCase().includes(q))
      );
    });
  }, [rules, ruleSearch, ruleScopeFilter, inactiveRuleIds]);

  const previewScopes = useMemo(() => {
    const counts = new Map<string, number>();
    for (const r of importedPreviewRules) {
      const label = inferRuleScopeLabel(r);
      counts.set(label, (counts.get(label) ?? 0) + 1);
    }
    return Array.from(counts.entries());
  }, [importedPreviewRules]);

  const visiblePreviewRules = useMemo(() => {
    if (previewScopeFilter === 'all') return importedPreviewRules;
    return importedPreviewRules.filter((r) => inferRuleScopeLabel(r) === previewScopeFilter);
  }, [importedPreviewRules, previewScopeFilter]);

  useEffect(() => {
    if (!importingRepoRules) {
      setImportElapsedSec(0);
      return;
    }
    const startedAt = Date.now();
    const timer = window.setInterval(() => {
      setImportElapsedSec(Math.floor((Date.now() - startedAt) / 1000));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [importingRepoRules]);

  useEffect(() => {
    if (!compiling) {
      setCompileElapsedSec(0);
      return;
    }
    const startedAt = Date.now();
    const timer = window.setInterval(() => {
      setCompileElapsedSec(Math.floor((Date.now() - startedAt) / 1000));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [compiling]);

  // Abort any in-flight rule extraction / compilation immediately when modal closes or unmounts
  useEffect(() => {
    if (!open) {
      importAbortRef.current?.abort();
      importAbortRef.current = null;
      compileAbortRef.current?.abort();
      compileAbortRef.current = null;
      setImportingRepoRules(false);
      setCompiling(false);
    }
  }, [open]);

  useEffect(() => {
    return () => {
      importAbortRef.current?.abort();
      importAbortRef.current = null;
      compileAbortRef.current?.abort();
      compileAbortRef.current = null;
    };
  }, []);

  const handleCancelCompile = () => {
    compileAbortRef.current?.abort();
    compileAbortRef.current = null;
    setCompiling(false);
    onNotify('info', 'Đã hủy biên dịch Rule');
  };

  const handleCompile = async () => {
    if (!naturalText.trim()) return;
    compileAbortRef.current?.abort();
    const controller = new AbortController();
    compileAbortRef.current = controller;
    setCompiling(true);
    try {
      const res = await apiClient.compileRule(
        {
          repoPath: hasRepo ? normalizedRepoPath : '',
          naturalLanguage: naturalText.trim(),
          sampleCode: sampleCode.trim() || undefined,
          provider: compiler
        },
        controller.signal
      );
      if (controller.signal.aborted || !openRef.current) return;
      if (compiler !== 'heuristic') {
        onAiUsageUpdated?.();
      }
      loadRuleIntoEditor(res.rule, res.explanation || res.rule.description, false, true);
    } catch (err) {
      if (isAbortError(err) || controller.signal.aborted) {
        return;
      }
      onNotify(
        'error',
        'Không thể biên dịch Rule',
        err instanceof Error ? err.message : 'Vui lòng kiểm tra Engine server'
      );
    } finally {
      if (compileAbortRef.current === controller) {
        compileAbortRef.current = null;
        setCompiling(false);
      }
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

  const handleSelectDraftEngine = (nextEngine: EditableEngineKind) => {
    if (!draftRule || draftRule.engine === nextEngine || draftRule.source === 'builtin') return;
    let nextLang = astGrepLanguageInput;
    if (nextEngine === 'ast-grep' && !draftRule.astGrepLanguage) {
      const lowerGlobs = globsInput.toLowerCase();
      if (lowerGlobs.includes('.html')) nextLang = 'html';
      else if (lowerGlobs.includes('.scss') || lowerGlobs.includes('.css')) nextLang = 'css';
      else if (lowerGlobs.includes('.tsx')) nextLang = 'tsx';
      else nextLang = 'typescript';
      setAstGrepLanguageInput(nextLang);
    }
    // Strip stale fields from previous engine type
    if (nextEngine !== 'ast-grep' && nextEngine !== 'ast-regex') {
      setPatternInput('');
    }
    if (nextEngine !== 'ast-grep') {
      setFixPatternInput('');
    }
    if (nextEngine !== 'structure') {
      setAllowedPathsInput('');
      setDisallowedPathsInput('');
    }
    setDraftRule({
      ...draftRule,
      engine: nextEngine,
      pattern:
        nextEngine === 'ast-grep' || nextEngine === 'ast-regex' ? draftRule.pattern : undefined,
      astGrepLanguage: nextEngine === 'ast-grep' ? nextLang : undefined,
      fixPattern: nextEngine === 'ast-grep' ? draftRule.fixPattern : undefined,
      allowedPaths: nextEngine === 'structure' ? draftRule.allowedPaths : undefined,
      disallowedPaths: nextEngine === 'structure' ? draftRule.disallowedPaths : undefined
    });
    invalidatePreview();
  };

  const handleStartManualAstGrep = () => {
    if (draftRule) {
      if (draftRule.engine !== 'ast-grep') {
        handleSelectDraftEngine('ast-grep');
      }
      setAdvancedOpen(true);
      return;
    }
    const desc = naturalText.trim() || 'Quy tắc AST Structural bằng ast-grep';
    const shortName = desc.length > 68 ? `${desc.slice(0, 65).trim()}...` : desc;
    const slug = `custom-ast-grep-${Date.now().toString(36).slice(-5)}`;
    const blankRule: ReviewRule = {
      id: slug,
      name: shortName,
      description: desc,
      enabled: true,
      engine: 'ast-grep',
      astGrepLanguage: 'typescript',
      category: 'ast',
      severity: 'high',
      globs: ['**/*.ts', '!**/*.spec.ts'],
      pattern: '',
      fixPattern: '',
      badExample: sampleCode.trim() || undefined,
      source: 'project',
      createdAt: new Date().toISOString()
    };
    loadRuleIntoEditor(blankRule, desc, false, false);
    setAdvancedOpen(true);
  };

  const handleAddExtraDocFile = async () => {
    const cleaned = extraDocPathInput
      .trim()
      .replace(/\\/g, '/')
      .replace(/^\.\//, '')
      .replace(/^\/+/, '');
    if (!cleaned || !hasRepo || addingExtraDoc) return;

    const nextExtras = Array.from(new Set([...extraDocPaths, cleaned]));
    setAddingExtraDoc(true);
    try {
      const res = await apiClient.discoverRepoInstructions(normalizedRepoPath, nextExtras);
      const found = res.files ?? [];
      const matched = found.find(
        (f) => f.relativePath.toLowerCase() === cleaned.toLowerCase()
      );
      if (!matched) {
        onNotify(
          'error',
          'Không tìm thấy file trong repo',
          `Không đọc được "${cleaned}" bên trong thư mục dự án hiện tại.`
        );
        return;
      }
      setExtraDocPaths(nextExtras);
      setExtraDocPathInput('');
      setDiscoveredFiles(found);
      setSelectedDiscoveredPaths((prev) => {
        const next = new Set(prev);
        next.add(matched.relativePath);
        return next;
      });
      onNotify(
        'success',
        `Đã thêm ${matched.relativePath}`,
        `Phát hiện ~${matched.estimatedRuleCount} rule đề xuất (${matched.scopeLabel ?? 'Custom'}).`
      );
    } catch (err) {
      onNotify(
        'error',
        'Không thể đọc file quy ước',
        err instanceof Error ? err.message : String(err)
      );
    } finally {
      setAddingExtraDoc(false);
    }
  };

  const handleCancelImportRepoRules = () => {
    if (!importAbortRef.current) return;
    importAbortRef.current.abort();
    importAbortRef.current = null;
    setImportingRepoRules(false);
    onNotify(
      'info',
      'Đã hủy trích xuất Rule',
      'Tiến trình trích xuất trên Engine đã được dừng ngay lập tức.'
    );
  };

  // Step 1: Preview-first Repo Guidelines import (never blindly auto-saves untrusted rules to disk)
  const handleImportRepoRules = async () => {
    if (importingRepoRules || !hasRepo) return;
    const chosenPaths = discoveredFiles
      .filter((f) => selectedDiscoveredPaths.has(f.relativePath))
      .map((f) => f.relativePath);
    if (discoveredFiles.length > 0 && chosenPaths.length === 0) {
      onNotify('info', 'Chưa chọn file quy ước', 'Hãy tích ít nhất 1 file để trích xuất rule.');
      return;
    }

    importAbortRef.current?.abort();
    const controller = new AbortController();
    importAbortRef.current = controller;

    setImportingRepoRules(true);
    setImportResultMsg(null);
    setImportedPreviewRules([]);
    setSelectedImportRuleIds(new Set());
    setPreviewScopeFilter('all');
    try {
      const res = await apiClient.importRepoRules(
        {
          repoPath: normalizedRepoPath,
          filePaths: chosenPaths.length > 0 ? chosenPaths : undefined,
          extraFilePaths: extraDocPaths.length > 0 ? extraDocPaths : undefined,
          provider: importCompiler,
          save: false
        },
        controller.signal
      );
      if (controller.signal.aborted || !openRef.current) return;
      if (importCompiler !== 'heuristic') {
        onAiUsageUpdated?.();
      }

      const sourceFiles = res.files.length > 0 ? res.files : discoveredFiles;
      const fileList =
        sourceFiles.length <= 3
          ? sourceFiles.map((f) => f.relativePath).join(', ')
          : `${sourceFiles.length} file (${sourceFiles
              .slice(0, 2)
              .map((f) => f.scopeLabel || f.relativePath)
              .join(', ')}…)`;
      setImportPreviewSourceLabel(fileList);

      if (res.importedRules.length === 0) {
        const msg = `Chưa trích xuất được rule mới từ ${fileList} (hoặc các rule đã tồn tại trong .review-rules/rules.json)`;
        setImportResultMsg(msg);
        onNotify('info', 'Đã quét file quy ước repo', msg);
        return;
      }

      setImportedPreviewRules(res.importedRules);
      setSelectedImportRuleIds(new Set(res.importedRules.map((r) => r.id)));
      onNotify(
        'info',
        `Tìm thấy ${res.importedRules.length} rule đề xuất từ ${fileList}`,
        'Mỗi rule đã tự động gắn phạm vi thư mục (globs). Kiểm tra kỹ rồi bấm Lưu vào .review-rules/rules.json.'
      );
    } catch (err) {
      if (isAbortError(err) || controller.signal.aborted) {
        return;
      }
      onNotify(
        'error',
        'Trích xuất Rule từ Repo Guidelines thất bại',
        err instanceof Error ? err.message : 'Vui lòng kiểm tra Engine server'
      );
    } finally {
      if (importAbortRef.current === controller) {
        importAbortRef.current = null;
        setImportingRepoRules(false);
      }
    }
  };

  // Step 2: Explicitly save ONLY user-approved rules from the preview list
  const handleConfirmSaveImportedRules = async () => {
    if (savingImportedRules || !hasRepo) return;
    const toSave = importedPreviewRules.filter((r) => selectedImportRuleIds.has(r.id));
    if (toSave.length === 0) return;

    setSavingImportedRules(true);
    const seq = ++rulesMutationSeqRef.current;
    try {
      let savedCount = 0;
      for (const rule of toSave) {
        await apiClient.saveRule(normalizedRepoPath, rule);
        savedCount++;
      }
      try {
        const listRes = await apiClient.listRules(normalizedRepoPath);
        if (seq === rulesMutationSeqRef.current) {
          setRules(listRes.rules.length > 0 ? listRes.rules : DEFAULT_REVIEW_RULES);
          setSuppressions(listRes.suppressions ?? []);
          setStats(listRes.stats ?? {});
          setProjects(listRes.projects ?? []);
          setInactiveRuleIds(new Set(listRes.inactiveRuleIds ?? []));
          setListError(null);
        }
      } catch {
        if (seq === rulesMutationSeqRef.current) {
          setRules((prev) => {
            const byId = new Map(prev.map((r) => [r.id, r]));
            for (const r of toSave) byId.set(r.id, r);
            return Array.from(byId.values());
          });
        }
      }

      const confirmation = `Đã lưu ${savedCount} rule đã duyệt từ ${importPreviewSourceLabel || 'Repo Guidelines'}`;
      setImportResultMsg(confirmation);
      setImportedPreviewRules([]);
      setSelectedImportRuleIds(new Set());
      onNotify('success', `Đã lưu ${savedCount} rule từ Repo Guidelines`, confirmation);
    } catch (err) {
      onNotify(
        'error',
        'Lưu Rule từ Repo Guidelines thất bại',
        err instanceof Error ? err.message : 'Vui lòng kiểm tra Engine server'
      );
    } finally {
      setSavingImportedRules(false);
    }
  };

  const requiresNonEmptyPattern = Boolean(
    draftRule && (draftRule.engine === 'ast-grep' || draftRule.engine === 'ast-regex')
  );
  const patternMissing = requiresNonEmptyPattern && !patternInput.trim();

  const handleSaveDraft = async () => {
    if (!draftRule) return;
    if (!hasRepo) {
      onNotify('error', 'Chưa chọn Repository', 'Hãy nạp một repository ở Launchpad trước khi lưu Rule.');
      return;
    }
    if (patternMissing) {
      onNotify(
        'error',
        draftRule.engine === 'ast-grep' ? 'Thiếu Structural Pattern' : 'Thiếu biểu thức Regex',
        'Hãy nhập pattern hợp lệ trước khi lưu Rule.'
      );
      return;
    }
    const prepared = buildRuleFromEditor(draftRule);
    setSavingRule(true);
    const seq = ++rulesMutationSeqRef.current;
    try {
      const res = await apiClient.saveRule(normalizedRepoPath, prepared);
      if (seq === rulesMutationSeqRef.current) {
        setRules(res.rules);
        setListError(null);
      }
      setDraftRule(null);
      setDraftExplanation('');
      setIsEditingExisting(false);
      invalidatePreview();
      setNaturalText('');
      setSampleCode('');
      setTab('rules');
      onNotify(
        'success',
        isEditingExisting ? 'Đã cập nhật Rule trong .review-rules/' : 'Đã lưu Rule vào .review-rules/',
        `Rule "${prepared.name}" (${prepared.mode === 'shadow' ? 'Chỉ theo dõi' : 'Bật thật'}) sẽ áp dụng từ lần review tiếp theo.`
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
    if (!hasRepo) return;
    const updated: ReviewRule = { ...rule, enabled: !rule.enabled };
    const seq = ++rulesMutationSeqRef.current;
    setRules((prev) => prev.map((r) => (r.id === rule.id ? updated : r)));
    try {
      const res = await apiClient.saveRule(normalizedRepoPath, updated);
      if (seq === rulesMutationSeqRef.current) {
        setRules(res.rules);
      }
    } catch (err) {
      if (seq === rulesMutationSeqRef.current) {
        setRules((prev) => prev.map((r) => (r.id === rule.id ? rule : r)));
      }
      onNotify(
        'error',
        'Cập nhật trạng thái Rule thất bại',
        err instanceof Error ? err.message : undefined
      );
    }
  };

  const handleToggleRuleMode = async (rule: ReviewRule) => {
    if (!hasRepo) return;
    const nextMode: 'enforce' | 'shadow' = rule.mode === 'shadow' ? 'enforce' : 'shadow';
    const updated: ReviewRule = { ...rule, mode: nextMode };
    const seq = ++rulesMutationSeqRef.current;
    setRules((prev) => prev.map((r) => (r.id === rule.id ? updated : r)));
    try {
      const res = await apiClient.saveRule(normalizedRepoPath, updated);
      if (seq === rulesMutationSeqRef.current) {
        setRules(res.rules);
      }
      onNotify(
        'info',
        nextMode === 'shadow' ? `Đã chuyển "${rule.name}" sang Chỉ theo dõi` : `Đã bật thật "${rule.name}"`,
        nextMode === 'shadow'
          ? 'Rule chỉ theo dõi độ chính xác, chưa trừ điểm PR hay đẩy lên GitHub.'
          : 'Rule sẽ tính vào điểm PR và xuất review bình thường.'
      );
    } catch (err) {
      if (seq === rulesMutationSeqRef.current) {
        setRules((prev) => prev.map((r) => (r.id === rule.id ? rule : r)));
      }
      onNotify(
        'error',
        'Đổi chế độ rule thất bại',
        err instanceof Error ? err.message : undefined
      );
    }
  };

  const handleEditExistingRule = (rule: ReviewRule) => {
    setTab('compile');
    loadRuleIntoEditor(rule, rule.description, true, true);
  };

  const handleDeleteRule = async (ruleId: string) => {
    if (!hasRepo) return;
    const seq = ++rulesMutationSeqRef.current;
    try {
      const res = await apiClient.deleteRule(normalizedRepoPath, ruleId);
      if (seq === rulesMutationSeqRef.current) {
        setRules(res.rules);
      }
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
    if (!hasRepo) return;
    try {
      const res = await apiClient.deleteSuppression(normalizedRepoPath, id);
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
  // Suppress highNoiseWarning for curated built-in AST rules (ast-builtin) during Dry-Run
  const highNoiseWarning = Boolean(
    dryRunResult &&
      draftRule?.engine !== 'ast-builtin' &&
      (dryRunResult.prMatchCount > 20 || dryRunResult.warning)
  );

  const totalEstimatedImportRules = useMemo(
    () =>
      discoveredFiles
        .filter((f) => selectedDiscoveredPaths.has(f.relativePath))
        .reduce((acc, f) => acc + (f.estimatedRuleCount || 0), 0),
    [discoveredFiles, selectedDiscoveredPaths]
  );

  return (
    <MotionModal
      open={open}
      onClose={onClose}
      ariaLabel="Rule Studio"
      overlayClassName="bg-black/60 p-4 backdrop-blur-sm"
      panelClassName="prism-modal flex max-h-[88vh] w-full max-w-4xl flex-col overflow-hidden rounded-2xl"
    >
        {/* Modal Header */}
        <div className="flex items-center justify-between bg-[var(--bg-elevated)]/65 px-5 py-3.5">
          <div className="flex min-w-0 items-center gap-2.5">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-violet-500/15 text-violet-700 dark:text-violet-300">
              <BookOpenCheck className="h-4 w-4" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <h2 className="text-sm font-semibold text-[var(--text-primary)]">Rule Studio</h2>
                <span className="hidden rounded-full bg-[var(--bg-surface-2)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--text-muted)] sm:inline-block">
                  Chuẩn Review &amp; Độ chính xác
                </span>
              </div>
              <p
                className="mt-0.5 truncate text-[11px] text-[var(--text-muted)]"
                title={hasRepo ? normalizedRepoPath : undefined}
              >
                {hasRepo ? (
                  <>
                    <span className="font-semibold text-[var(--text-secondary)]">
                      {repoDisplayName}
                    </span>{' '}
                    · Lưu tại <code className="font-mono">.review-rules/</code>
                  </>
                ) : (
                  <>
                    Chưa nạp repository — Chọn repo để lưu vào{' '}
                    <code className="font-mono">.review-rules/</code>
                  </>
                )}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Đóng Rule Studio"
            className="rounded-lg p-1.5 text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Navigation Tabs — 4 Focused Workflows */}
        <div className="flex flex-wrap items-center gap-1 bg-[var(--bg-elevated)]/45 px-5 py-2">
          <TabBtn
            active={tab === 'compile'}
            onClick={() => setTab('compile')}
            icon={<Wand2 className="h-3.5 w-3.5 text-violet-700 dark:text-violet-300" />}
            label="Tạo Rule"
          />
          {hasRepo && (
            <TabBtn
              active={tab === 'import'}
              onClick={() => setTab('import')}
              icon={<FileText className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-300" />}
              label="Import từ Repo"
              count={discoveredFiles.length > 0 ? discoveredFiles.length : undefined}
            />
          )}
          <TabBtn
            active={tab === 'rules'}
            onClick={() => setTab('rules')}
            icon={<Code2 className="h-3.5 w-3.5 text-emerald-700 dark:text-emerald-300" />}
            label="Bộ Rule đang chạy"
            count={rules.filter((r) => r.enabled && !inactiveRuleIds.has(r.id)).length}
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
          {!hasRepo && (
            <div className="mb-4 flex items-center gap-2.5 rounded-xl bg-amber-500/12 px-3.5 py-2.5 text-xs text-amber-800 dark:text-amber-200">
              <AlertTriangle className="h-4 w-4 shrink-0" />
              <span>
                Bạn chưa nạp Repository nào. Hãy chọn thư mục Git ở Launchpad (hoặc mở 1 PR) để đọc/lưu{' '}
                <code className="font-mono">.review-rules/</code> và Import file quy ước.
              </span>
            </div>
          )}

          {listError && (
            <div className="mb-4 flex items-center justify-between gap-2.5 rounded-xl bg-rose-500/12 px-3.5 py-2.5 text-xs text-rose-700 dark:text-rose-300">
              <div className="flex items-center gap-2">
                <ShieldAlert className="h-4 w-4 shrink-0" />
                <span>Không thể tải bộ Rule từ repo: {listError}</span>
              </div>
              <button
                type="button"
                onClick={() => setReloadSeq((n) => n + 1)}
                className="shrink-0 rounded-lg bg-rose-500/18 px-2.5 py-1 text-[11px] font-semibold hover:bg-rose-500/28"
              >
                Thử lại
              </button>
            </div>
          )}

          {/* TAB 1: DEDICATED SINGLE-RULE COMPOSER */}
          {tab === 'compile' && (
            <div className="flex flex-col gap-3.5">
              {/* Calm 1-Line Discovery Nudge -> Jumps Straight to Dedicated Import Tab */}
              {hasRepo && discoveredFiles.length > 0 && !isEditingExisting && !draftRule && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-indigo-500/8 px-3.5 py-2">
                  <div className="flex min-w-0 items-center gap-2 text-xs">
                    <FileText className="h-3.5 w-3.5 shrink-0 text-indigo-600 dark:text-indigo-300" />
                    <span className="truncate text-[var(--text-secondary)]">
                      Phát hiện{' '}
                      <strong className="font-semibold text-[var(--text-primary)]">
                        {discoveredFiles.length} file quy ước
                      </strong>{' '}
                      trong repo
                      {totalEstimatedImportRules > 0
                        ? ` (~${totalEstimatedImportRules} rule đề xuất)`
                        : ''}
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => setTab('import')}
                    className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-indigo-500/14 px-2.5 py-1 text-[11px] font-semibold text-indigo-700 transition-colors hover:bg-indigo-500/22 dark:text-indigo-200"
                  >
                    <span>Import từ Repo</span>
                    <ChevronRight className="h-3 w-3" />
                  </button>
                </div>
              )}

              {isEditingExisting && draftRule ? (
                <div className="flex items-center justify-between gap-2 rounded-xl bg-violet-500/12 px-3.5 py-2 text-xs">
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
                      invalidatePreview();
                    }}
                    className="rounded-md bg-violet-500/12 px-2 py-0.5 text-[11px] font-medium text-violet-700 hover:bg-violet-500/20 dark:text-violet-300"
                  >
                    Tạo Rule mới
                  </button>
                </div>
              ) : (
                <div className="flex flex-col gap-3.5 rounded-2xl bg-[var(--bg-surface-2)]/45 p-4">
                  {/* Natural-language authoring (manual patterns live under Tùy chỉnh nâng cao) */}
                  <>
                      <div>
                        <label className="block text-xs font-semibold text-[var(--text-primary)]">
                          Mô tả quy tắc cần kiểm tra (Tiếng Việt hoặc Tiếng Anh)
                        </label>
                        <textarea
                          rows={3}
                          value={naturalText}
                          onChange={(e) => setNaturalText(e.target.value)}
                          placeholder='Ví dụ: "Mọi component Angular mới phải bật ChangeDetectionStrategy.OnPush và dùng signal()"'
                          className="mt-2 w-full rounded-xl bg-[var(--bg-surface)] p-3 text-xs leading-relaxed text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"
                        />

                        {/* Quick example chips */}
                        <div className="mt-2 flex flex-wrap items-center gap-1.5">
                          <span className="text-[10.5px] text-[var(--text-muted)]">Gợi ý:</span>
                          {EXAMPLE_PROMPTS.map((ex) => (
                            <button
                              key={ex.label}
                              type="button"
                              title={ex.prompt}
                              onClick={() => setNaturalText(ex.prompt)}
                              className="whitespace-nowrap rounded-full bg-[var(--bg-surface)] px-2.5 py-0.5 text-[10.5px] font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                            >
                              {ex.label}
                            </button>
                          ))}
                        </div>
                      </div>

                      {/* Progressive Disclosure for Optional Sample Code */}
                      {showSampleCode || sampleCode.trim().length > 0 ? (
                        <div>
                          <div className="flex items-center justify-between gap-2">
                            <label className="text-xs font-medium text-[var(--text-secondary)]">
                              Đoạn code ví dụ sai (giúp sinh AST/regex chuẩn hơn)
                            </label>
                            {!sampleCode.trim() && (
                              <button
                                type="button"
                                onClick={() => setShowSampleCode(false)}
                                className="text-[10.5px] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                              >
                                Thu gọn
                              </button>
                            )}
                          </div>
                          <textarea
                            rows={3}
                            value={sampleCode}
                            onChange={(e) => setSampleCode(e.target.value)}
                            placeholder="Dán 1 đoạn code vi phạm mẫu để trình biên dịch bắt chính xác cấu trúc..."
                            className="mt-1.5 w-full rounded-xl bg-[var(--bg-code)] p-2.5 font-mono text-[11px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"
                          />
                        </div>
                      ) : (
                        <div>
                          <button
                            type="button"
                            onClick={() => setShowSampleCode(true)}
                            className="inline-flex items-center gap-1.5 rounded-lg px-2 py-1 text-[11px] font-medium text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)]"
                          >
                            <Plus className="h-3 w-3" />
                            <span>Thêm đoạn code ví dụ sai (tùy chọn)</span>
                          </button>
                        </div>
                      )}

                      {/* Unified Compiler Selector (Consistent Labels) + Primary Action */}
                      <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-[11.5px] font-medium text-[var(--text-muted)]">
                            Trình biên dịch:
                          </span>
                          <div className="inline-flex items-center gap-0.5 rounded-xl bg-[var(--bg-canvas)]/80 p-0.5">
                            {(
                              [
                                ['heuristic', 'Nhanh (<1s)'],
                                ['claude-cli', 'Claude'],
                                ['codex-cli', 'Codex']
                              ] as const
                            ).map(([id, label]) => (
                              <button
                                key={id}
                                type="button"
                                onClick={() => setCompiler(id)}
                                className={`inline-flex items-center gap-1 rounded-[9px] px-2.5 py-1 text-[11px] font-medium transition-colors ${
                                  compiler === id
                                    ? 'bg-[var(--bg-surface)] text-violet-700 shadow-xs dark:text-violet-300'
                                    : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                                }`}
                              >
                                <span>{label}</span>
                                {id !== 'heuristic' && <AiBadge size="xs" hideIcon />}
                              </button>
                            ))}
                          </div>
                        </div>

                        <div className="flex items-center gap-1.5">
                          {!compiling && !draftRule && (
                            <button
                              type="button"
                              onClick={handleStartManualAstGrep}
                              title="Dành cho người rành ast-grep: tự viết Structural Pattern từ đầu"
                              className="rounded-lg px-2 py-1.5 text-[11px] font-medium text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)]"
                            >
                              Tự viết pattern
                            </button>
                          )}
                          {compiling && (
                            <button
                              type="button"
                              onClick={handleCancelCompile}
                              className="inline-flex items-center gap-1 rounded-xl bg-rose-500/15 px-3 py-2 text-xs font-semibold text-rose-700 transition-colors hover:bg-rose-500/25 dark:text-rose-300"
                            >
                              <XCircle className="h-3.5 w-3.5" />
                              Hủy
                            </button>
                          )}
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
                            {compiling
                              ? `Đang biên dịch${compileElapsedSec > 0 ? ` (${compileElapsedSec}s)` : ''}…`
                              : 'Biên dịch Rule'}
                            {compiler !== 'heuristic' && (
                              <span className="rounded-full bg-white/20 px-1.5 py-0 font-mono text-[9.5px] font-bold">
                                AI
                              </span>
                            )}
                          </button>
                        </div>
                      </div>
                  </>
                </div>
              )}

              {/* Compiled / Edited Rule Preview + Testbench + Dry-Run */}
              {draftRule && effectivePreviewRule && (
                <div className="prism-card animate-fade-slide-up flex flex-col gap-3 rounded-xl p-3.5">
                  {/* Rule Header + Primary Actions */}
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-700 dark:text-emerald-400" />
                        <span className="text-xs font-semibold text-[var(--text-primary)]">
                          {draftRule.name}
                        </span>
                        <span
                          className={`rounded px-1.5 py-0 text-[10px] font-semibold ${SEVERITY_META[draftRule.severity].badgeClass}`}
                        >
                          {SEVERITY_META[draftRule.severity].label}
                        </span>
                        {draftRule.mode === 'shadow' && (
                          <span className="rounded bg-amber-500/14 px-1.5 py-0 text-[10px] font-semibold text-amber-700 dark:text-amber-300">
                            Chỉ theo dõi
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
                        className="inline-flex items-center gap-1.5 rounded-lg bg-violet-500/15 px-3 py-1.5 text-xs font-semibold text-violet-700 transition-colors hover:bg-violet-500/24 disabled:opacity-50 dark:text-violet-300"
                      >
                        {dryRunning ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <FlaskConical className="h-3.5 w-3.5" />
                        )}
                        Chạy thử trên PR
                      </button>

                      <button
                        type="button"
                        disabled={
                          savingRule ||
                          !hasRepo ||
                          patternMissing ||
                          (dryRunResult !== null && !dryRunResult.regexSafe)
                        }
                        onClick={() => void handleSaveDraft()}
                        className="prism-btn-glow inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-xs font-semibold disabled:opacity-50"
                        title={
                          !hasRepo
                            ? 'Hãy nạp một repository trước khi lưu Rule'
                            : patternMissing
                              ? draftRule.engine === 'ast-grep'
                                ? 'Hãy nhập Structural Pattern trong Tùy chỉnh nâng cao trước khi lưu'
                                : 'Hãy nhập biểu thức Regex trong Tùy chỉnh nâng cao trước khi lưu'
                              : dryRunResult && !dryRunResult.regexSafe
                                ? draftRule.engine === 'ast-grep'
                                  ? 'AST Pattern chưa hợp lệ — hãy kiểm tra lại pattern trước khi lưu'
                                  : 'Regex có nguy cơ ReDoS — hãy sửa pattern trước khi lưu'
                                : 'Lưu vào .review-rules/ của repo'
                        }
                      >
                        {savingRule ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <Plus className="h-3.5 w-3.5" />
                        )}
                        {isEditingExisting ? 'Cập nhật rule' : 'Lưu rule'}
                      </button>
                    </div>
                  </div>

                  {/* Basics everyone understands: name + severity */}
                  <div className="grid grid-cols-1 items-end gap-2.5 sm:grid-cols-[minmax(0,1fr)_auto]">
                    {draftRule.source !== 'builtin' ? (
                      <div>
                        <label className="block text-[10.5px] font-medium text-[var(--text-secondary)]">
                          Tên rule
                        </label>
                        <input
                          type="text"
                          value={draftRule.name}
                          onChange={(e) => {
                            const val = e.target.value;
                            setDraftRule((prev) =>
                              prev ? { ...prev, name: val, description: val } : prev
                            );
                            setDraftExplanation(val);
                          }}
                          placeholder="VD: Cấm ghi signal trong effect()"
                          className="mt-1 w-full rounded-lg bg-[var(--bg-surface-2)] px-2.5 py-1.5 text-[11px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] transition-colors focus:brightness-105 focus:outline-none"
                        />
                      </div>
                    ) : (
                      <div />
                    )}
                    <div>
                      <span className="block text-[10.5px] font-medium text-[var(--text-secondary)]">
                        Mức độ
                      </span>
                      <div
                        role="radiogroup"
                        aria-label="Mức độ của rule"
                        className="mt-1 inline-flex rounded-lg bg-[var(--bg-surface-2)] p-0.5 text-[11px]"
                      >
                        {(['critical', 'high', 'medium', 'low'] as const).map((sev) => {
                          const active = draftRule.severity === sev;
                          return (
                            <button
                              key={sev}
                              type="button"
                              role="radio"
                              aria-checked={active}
                              disabled={draftRule.source === 'builtin'}
                              onClick={() => setDraftRule((prev) => (prev ? { ...prev, severity: sev } : prev))}
                              className={`rounded-md px-2.5 py-1 font-medium transition-colors disabled:cursor-not-allowed ${
                                active
                                  ? SEVERITY_META[sev].badgeClass
                                  : 'text-[var(--text-muted)] hover:text-[var(--text-primary)] disabled:opacity-50'
                              }`}
                            >
                              {SEVERITY_META[sev].label}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  </div>

                  {/* Enforce / Shadow mode in plain words */}
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-[var(--bg-surface-2)]/60 px-3 py-2">
                    <div className="flex min-w-0 items-center gap-2 text-xs">
                      {draftRule.mode === 'shadow' ? (
                        <Eye className="h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
                      ) : (
                        <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-violet-700 dark:text-violet-300" />
                      )}
                      <div className="min-w-0">
                        <span className="font-medium text-[var(--text-primary)]">Khi phát hiện vi phạm</span>
                        <span className="ml-1.5 text-[11px] text-[var(--text-muted)]">
                          {draftRule.mode === 'shadow'
                            ? 'Chỉ ghi nhận để đo độ chính xác, chưa trừ điểm PR hay gửi lên GitHub.'
                            : 'Trừ điểm PR và đưa vào nhận xét review.'}
                        </span>
                      </div>
                    </div>
                    <div
                      data-ui-guide="rule-shadow-enforce"
                      className="inline-flex rounded-lg bg-[var(--bg-surface)] p-0.5 text-[11px]"
                    >
                      <button
                        type="button"
                        onClick={() => setDraftRule({ ...draftRule, mode: 'enforce' })}
                        className={`rounded-md px-2.5 py-0.5 font-medium transition-colors ${
                          draftRule.mode !== 'shadow'
                            ? 'bg-violet-500/18 text-violet-700 dark:text-violet-300'
                            : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                        }`}
                      >
                        Bật thật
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
                        Chỉ theo dõi
                      </button>
                    </div>
                  </div>

                  {/* 2 Compact Test Inputs: Must Match (Bad) & Must Not Match (Good) */}
                  <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                    <div className="rounded-lg bg-rose-500/[0.08] p-2.5">
                      <label className="block text-[10.5px] font-semibold text-rose-700 dark:text-rose-400">
                        ✗ Code sai — rule phải bắt
                      </label>
                      <textarea
                        rows={2}
                        value={badSampleInput}
                        onChange={(e) => {
                          setBadSampleInput(e.target.value);
                          invalidatePreview();
                        }}
                        placeholder="Dán đoạn code vi phạm…"
                        className="mt-1.5 w-full rounded-md bg-[var(--bg-code)] p-2 font-mono text-[11px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] transition-colors focus:brightness-105 focus:outline-none"
                      />
                    </div>
                    <div className="rounded-lg bg-emerald-500/[0.08] p-2.5">
                      <label className="block text-[10.5px] font-semibold text-emerald-700 dark:text-emerald-400">
                        ✓ Code đúng — rule không được bắt
                      </label>
                      <textarea
                        rows={2}
                        value={goodSampleInput}
                        onChange={(e) => {
                          setGoodSampleInput(e.target.value);
                          invalidatePreview();
                        }}
                        placeholder="Dán đoạn code hợp lệ…"
                        className="mt-1.5 w-full rounded-md bg-[var(--bg-code)] p-2 font-mono text-[11px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] transition-colors focus:brightness-105 focus:outline-none"
                      />
                    </div>
                  </div>

                  {draftRule.requiresSampleValidation && requiresNonEmptyPattern && (
                    <p className="text-[11px] text-[var(--text-muted)]">
                      Để bật rule, mỗi ô cần ít nhất một mẫu và tất cả mẫu phải đạt. Ngăn cách các mẫu bằng dòng <code>---</code>.
                    </p>
                  )}

                  {/* Dry-Run Results Strip */}
                  {(dryRunning || dryRunResult) && (
                    <div className="rounded-xl bg-[var(--bg-canvas)]/75 p-3">
                      {dryRunning ? (
                        <div className="flex items-center gap-2 text-xs text-[var(--text-muted)]">
                          <Loader2 className="h-3.5 w-3.5 animate-spin text-violet-600 dark:text-violet-400" />
                          <span>Đang kiểm tra ReDoS, mẫu kiểm thử và chạy thử trên PR hiện tại...</span>
                        </div>
                      ) : dryRunResult ? (
                        <div className="flex flex-col gap-2.5">
                          <div className="flex flex-wrap items-center gap-2">
                            {/* Pattern / ReDoS Safety Indicator */}
                            {dryRunResult.regexSafe ? (
                              <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/14 px-2.5 py-0.5 text-[11px] font-semibold text-emerald-700 dark:text-emerald-300">
                                <ShieldCheck className="h-3 w-3" />
                                {draftRule.engine === 'ast-grep'
                                  ? 'Rule hợp lệ'
                                  : 'Regex an toàn'}
                              </span>
                            ) : (
                              <span className="inline-flex items-center gap-1 rounded-full bg-rose-500/16 px-2.5 py-0.5 text-[11px] font-semibold text-rose-700 dark:text-rose-300">
                                <ShieldAlert className="h-3 w-3" />
                                {draftRule.engine === 'ast-grep'
                                  ? 'Pattern chưa hợp lệ'
                                  : 'Regex không an toàn (ReDoS)'}
                              </span>
                            )}

                            {/* Test Cases Pass/Fail Chip */}
                            {totalTests > 0 && (
                              <span
                                className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-semibold tabular-nums ${
                                  passedTests === totalTests
                                    ? 'bg-emerald-500/14 text-emerald-700 dark:text-emerald-300'
                                    : 'bg-rose-500/14 text-rose-700 dark:text-rose-300'
                                }`}
                              >
                                {passedTests === totalTests ? (
                                  <CheckCircle2 className="h-3 w-3" />
                                ) : (
                                  <XCircle className="h-3 w-3" />
                                )}
                                {passedTests === totalTests
                                  ? `${passedTests}/${totalTests} mẫu kiểm thử đạt`
                                  : `${passedTests}/${totalTests} mẫu kiểm thử đạt`}
                              </span>
                            )}

                            {/* Live PR Match Count */}
                            {activeRunId ? (
                              <button
                                type="button"
                                disabled={dryRunResult.prMatches.length === 0}
                                onClick={() => setPrMatchesExpanded((v) => !v)}
                                className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-semibold tabular-nums transition-colors ${
                                  dryRunResult.prMatchCount > 20
                                    ? 'bg-rose-500/16 text-rose-700 hover:bg-rose-500/24 dark:text-rose-300'
                                    : dryRunResult.prMatchCount > 0
                                      ? 'bg-violet-500/15 text-violet-700 hover:bg-violet-500/24 dark:text-violet-300'
                                      : 'bg-[var(--bg-surface)] text-[var(--text-secondary)]'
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
                              <span className="rounded-full bg-[var(--bg-surface)] px-2.5 py-0.5 text-[10.5px] text-[var(--text-muted)]">
                                Mở một PR để xem Dry-Run trực tiếp trên diff
                              </span>
                            )}
                          </div>

                          {/* ReDoS Warning Detail */}
                          {!dryRunResult.regexSafe && dryRunResult.regexWarning && (
                            <div className="flex items-start gap-2 rounded-lg bg-rose-500/12 px-3 py-2 text-[11px] text-rose-700 dark:text-rose-300">
                              <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                              <span>{dryRunResult.regexWarning}</span>
                            </div>
                          )}

                          {/* Failed Test Samples Detail */}
                          {failedTests.length > 0 && (
                            <div className="flex flex-col gap-1 rounded-lg bg-rose-500/10 p-2 text-[11px]">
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
                            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-rose-500/12 px-3 py-2 text-[11px] text-rose-700 dark:text-rose-300">
                              <div className="flex items-start gap-2">
                                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                                <span>
                                  {dryRunResult.warning ||
                                    `Rule khớp tới ${dryRunResult.prMatchCount} vị trí trên PR này — dễ gây nhiễu! Nên thu hẹp phạm vi file trong Tùy chỉnh nâng cao hoặc chuyển sang Chỉ theo dõi trước.`}
                                </span>
                              </div>
                              {draftRule.mode !== 'shadow' && (
                                <button
                                  type="button"
                                  onClick={handleToggleDraftMode}
                                  className="shrink-0 rounded-md bg-rose-500/18 px-2 py-0.5 text-[10.5px] font-semibold text-rose-700 hover:bg-rose-500/28 dark:text-rose-200"
                                >
                                  Chuyển sang Chỉ theo dõi
                                </button>
                              )}
                            </div>
                          )}

                          {/* Expandable PR Matches Preview List */}
                          {prMatchesExpanded && dryRunResult.prMatches.length > 0 && (
                            <div className="max-h-44 overflow-y-auto rounded-lg bg-[var(--bg-code)] p-2">
                              <div className="flex flex-col gap-1.5">
                                {dryRunResult.prMatches.map((m, idx) => (
                                  <div
                                    key={`${m.filePath}-${m.line}-${idx}`}
                                    className="rounded-md bg-[var(--bg-surface)]/80 px-2.5 py-1.5"
                                  >
                                    <div className="font-mono text-[10px] font-semibold text-violet-700 dark:text-violet-300">
                                      {m.filePath}:{m.line}
                                    </div>
                                    <pre className="mt-0.5 overflow-x-auto font-mono text-[10.5px] text-[var(--text-secondary)]">
                                      {m.snippet}
                                    </pre>
                                    {m.fixVerified === true && (
                                      <div className="mt-1 text-[11px] text-emerald-700 dark:text-emerald-300">
                                        Bản sửa đã qua kiểm tra TypeScript trên các file hiện có
                                        <pre className="overflow-x-auto">{m.verifiedReplacement}</pre>
                                      </div>
                                    )}
                                    {m.fixVerified === false && (
                                      <div className="mt-1 text-[11px] text-amber-700 dark:text-amber-300">
                                        Chưa xác minh được bản sửa. Chỉ báo vi phạm.
                                      </div>
                                    )}
                                  </div>
                                ))}
                              </div>
                            </div>
                          )}
                        </div>
                      ) : null}
                    </div>
                  )}

                  {/* Advanced (engine, scope, patterns, JSON) — collapsed by default */}
                  <div className="rounded-xl bg-[var(--bg-surface-2)]/35">
                    <button
                      type="button"
                      aria-expanded={advancedOpen || patternMissing}
                      onClick={() => setAdvancedOpen((v) => !v)}
                      className="flex w-full items-center gap-2 rounded-xl px-3 py-2 text-left text-xs transition-colors hover:bg-[var(--bg-surface-2)]/60"
                    >
                      {advancedOpen || patternMissing ? (
                        <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                      ) : (
                        <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                      )}
                      <span className="font-medium text-[var(--text-primary)]">Tùy chỉnh nâng cao</span>
                      <span className="min-w-0 truncate text-[11px] text-[var(--text-muted)]">
                        Cách kiểm tra, phạm vi file, pattern
                      </span>
                      <span className="ml-auto shrink-0 rounded bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
                        {draftRule.engine}
                      </span>
                    </button>
                    {(advancedOpen || patternMissing) && (
                      <div className="flex flex-col gap-3 px-3 pb-3 pt-1">
                        {/* Engine Selector Strip */}
                        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-[var(--bg-surface-2)]/60 px-3 py-2">
                          <div className="flex items-center gap-1.5 text-xs">
                            <Cpu className="h-3.5 w-3.5 text-cyan-700 dark:text-cyan-300" />
                            <span className="font-medium text-[var(--text-primary)]">
                              Động cơ phân tích (Engine)
                            </span>
                          </div>
                          <div className="inline-flex flex-wrap items-center gap-1 rounded-lg bg-[var(--bg-surface)] p-0.5 text-[11px]">
                            {EDITABLE_ENGINES.map((eng) => {
                              const active = draftRule.engine === eng.id;
                              const lockedBuiltin = draftRule.source === 'builtin';
                              return (
                                <button
                                  key={eng.id}
                                  type="button"
                                  disabled={lockedBuiltin}
                                  title={
                                    lockedBuiltin
                                      ? 'Không thể đổi động cơ của Rule mặc định (built-in)'
                                      : eng.hint
                                  }
                                  onClick={() => handleSelectDraftEngine(eng.id)}
                                  className={`inline-flex items-center gap-1 rounded-md px-2.5 py-0.5 font-mono text-[10.5px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
                                    active
                                      ? eng.id === 'ast-grep'
                                        ? 'bg-cyan-500/20 font-semibold text-cyan-700 dark:text-cyan-300'
                                        : 'bg-violet-500/18 text-violet-700 dark:text-violet-300'
                                      : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                                  }`}
                                >
                                  <span>{eng.label}</span>
                                  {eng.id === 'ai-scoped' && <AiBadge size="xs" hideIcon />}
                                </button>
                              );
                            })}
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
                              onChange={(e) => {
                                setGlobsInput(e.target.value);
                                invalidatePreview();
                              }}
                              placeholder="**/*.ts, **/*.html"
                              className="mt-1 w-full rounded-lg bg-[var(--bg-surface-2)] px-2.5 py-1.5 font-mono text-[11px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] transition-colors focus:brightness-105 focus:outline-none"
                            />
                          </div>
                          <div>
                            <label className="block text-[10.5px] font-medium text-[var(--text-secondary)]">
                              Loại trừ (excludeGlobs, tùy chọn)
                            </label>
                            <input
                              type="text"
                              value={excludeGlobsInput}
                              onChange={(e) => {
                                setExcludeGlobsInput(e.target.value);
                                invalidatePreview();
                              }}
                              placeholder="**/*.spec.ts, src/legacy/**"
                              className="mt-1 w-full rounded-lg bg-[var(--bg-surface-2)] px-2.5 py-1.5 font-mono text-[11px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] transition-colors focus:brightness-105 focus:outline-none"
                            />
                          </div>
                        </div>

                        {/* ast-grep Structural Pattern & Auto-Fix Panel */}
                        {draftRule.engine === 'ast-grep' && (
                          <div className="flex flex-col gap-2.5 rounded-xl bg-[var(--bg-surface-2)]/45 p-3">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <span className="inline-flex items-center gap-1.5 rounded-full bg-cyan-500/18 px-2.5 py-0.5 text-[10.5px] font-semibold text-cyan-700 dark:text-cyan-300">
                                <Cpu className="h-3 w-3" />
                                <span>ast-grep</span>
                                <span className="opacity-75">·</span>
                                <span>AST Structural · Rust</span>
                              </span>

                              <div className="flex items-center gap-1.5">
                                <span className="text-[10.5px] font-medium text-[var(--text-muted)]">
                                  Ngôn ngữ:
                                </span>
                                <div className="inline-flex rounded-lg bg-[var(--bg-surface)] p-0.5">
                                  {AST_GREP_LANGUAGES.map((lang) => {
                                    const active = astGrepLanguageInput === lang;
                                    return (
                                      <button
                                        key={lang}
                                        type="button"
                                        onClick={() => {
                                          setAstGrepLanguageInput(lang);
                                          invalidatePreview();
                                          setDraftRule((prev) =>
                                            prev ? { ...prev, astGrepLanguage: lang } : prev
                                          );
                                        }}
                                        className={`rounded-md px-2 py-0.5 font-mono text-[10.5px] font-medium transition-colors ${
                                          active
                                            ? 'bg-cyan-500/20 font-semibold text-cyan-700 dark:text-cyan-300'
                                            : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                                        }`}
                                      >
                                        {lang}
                                      </button>
                                    );
                                  })}
                                </div>
                              </div>
                            </div>


                            <div>
                              <label className="block text-[10.5px] font-medium text-[var(--text-secondary)]">
                                Structural Pattern (ast-grep)
                              </label>
                              <input
                                type="text"
                                value={patternInput}
                                onChange={(e) => {
                                  setPatternInput(e.target.value);
                                  invalidatePreview();
                                }}
                                placeholder="VD: effect(() => { $$$A $SIG.set($$$V) $$$B })"
                                className="mt-1 w-full rounded-lg bg-[var(--bg-code)] px-2.5 py-1.5 font-mono text-[11px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] transition-colors focus:brightness-105 focus:outline-none"
                              />
                            </div>

                            <div>
                              <label className="flex items-center gap-1.5 text-[10.5px] font-medium text-[var(--text-secondary)]">
                                <Wrench className="h-3 w-3 text-cyan-700 dark:text-cyan-300" />
                                <span>Auto-Fix Pattern (1-click GitHub Suggestion)</span>
                                <span className="text-[10px] font-normal text-[var(--text-muted)]">
                                  (tùy chọn)
                                </span>
                              </label>
                              <input
                                type="text"
                                value={fixPatternInput}
                                onChange={(e) => {
                                  setFixPatternInput(e.target.value);
                                  invalidatePreview();
                                }}
                                placeholder="VD: this.tokenStorage.set($KEY, $VAL)"
                                className="mt-1 w-full rounded-lg bg-[var(--bg-code)] px-2.5 py-1.5 font-mono text-[11px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] transition-colors focus:brightness-105 focus:outline-none"
                              />
                            </div>
                          </div>
                        )}

                        {/* Regex Pattern Input (for regex rules) */}
                        {draftRule.engine !== 'ast-grep' &&
                          (draftRule.engine === 'ast-regex' ||
                            (draftRule.engine === 'structure' && draftRule.pattern !== undefined)) && (
                            <div>
                              <label className="block text-[10.5px] font-medium text-[var(--text-secondary)]">
                                Biểu thức Regex (pattern)
                              </label>
                              <input
                                type="text"
                                value={patternInput}
                                onChange={(e) => {
                                  setPatternInput(e.target.value);
                                  invalidatePreview();
                                }}
                                placeholder="Ví dụ: new\s+HttpClient\b"
                                className="mt-1 w-full rounded-lg bg-[var(--bg-code)] px-2.5 py-1.5 font-mono text-[11px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] transition-colors focus:brightness-105 focus:outline-none"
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
                                onChange={(e) => {
                                  setAllowedPathsInput(e.target.value);
                                  invalidatePreview();
                                }}
                                placeholder="src/app/shared/constants/**"
                                className="mt-1 w-full rounded-lg bg-[var(--bg-surface-2)] px-2.5 py-1.5 font-mono text-[11px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] transition-colors focus:brightness-105 focus:outline-none"
                              />
                            </div>
                            <div>
                              <label className="block text-[10.5px] font-medium text-[var(--text-secondary)]">
                                Thư mục cấm đặt (disallowedPaths)
                              </label>
                              <input
                                type="text"
                                value={disallowedPathsInput}
                                onChange={(e) => {
                                  setDisallowedPathsInput(e.target.value);
                                  invalidatePreview();
                                }}
                                placeholder="**/components/**"
                                className="mt-1 w-full rounded-lg bg-[var(--bg-surface-2)] px-2.5 py-1.5 font-mono text-[11px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] transition-colors focus:brightness-105 focus:outline-none"
                              />
                            </div>
                          </div>
                        )}

                        {/* Compiled JSON */}
                        <details>
                          <summary className="cursor-pointer text-[10.5px] font-medium text-[var(--text-muted)] hover:text-[var(--text-primary)]">
                            Xem cấu hình JSON
                          </summary>
                          <pre className="mt-2 max-h-44 overflow-auto rounded-lg bg-[var(--bg-code)] p-3 font-mono text-[11px] text-[var(--text-secondary)]">
                            {JSON.stringify(effectivePreviewRule, null, 2)}
                          </pre>
                        </details>
                      </div>
                    )}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* TAB 2: DEDICATED REPO MARKDOWN / GUIDELINES IMPORT WORKSPACE */}
          {tab === 'import' && hasRepo && (
            <div className="flex flex-col gap-3.5">
              <div className="flex flex-col gap-3 rounded-2xl bg-[var(--bg-surface-2)]/45 p-4">
                {/* Row 1: Summary + Select All + Primary Extract CTA */}
                <div className="flex flex-wrap items-center justify-between gap-2.5">
                  <div className="min-w-0">
                    <h3 className="text-xs font-semibold text-[var(--text-primary)]">
                      {discoveredFiles.length > 0
                        ? `Tài liệu quy ước & bài học trong repo (${discoveredFiles.length} file)`
                        : 'Import quy tắc từ AGENTS.md / CLAUDE.md / docs/*.md'}
                    </h3>
                    <p className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                      {discoveredFiles.length > 0
                        ? `Đã chọn ${selectedDiscoveredPaths.size}/${discoveredFiles.length} file${
                            totalEstimatedImportRules > 0
                              ? ` · Ước tính ~${totalEstimatedImportRules} rule`
                              : ''
                          } · Tự động gắn phạm vi (BE, FE, Mobile...)`
                        : 'Thêm đường dẫn file .md bên dưới để trích xuất rule tự động.'}
                    </p>
                  </div>

                  {discoveredFiles.length > 0 && (
                    <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        disabled={importingRepoRules}
                        onClick={() => {
                          if (selectedDiscoveredPaths.size === discoveredFiles.length) {
                            setSelectedDiscoveredPaths(new Set());
                          } else {
                            setSelectedDiscoveredPaths(
                              new Set(discoveredFiles.map((f) => f.relativePath))
                            );
                          }
                        }}
                        className="rounded-xl bg-[var(--bg-surface)] px-2.5 py-1.5 text-[11px] font-medium text-[var(--text-secondary)] transition-colors hover:text-[var(--text-primary)] disabled:opacity-50"
                      >
                        {selectedDiscoveredPaths.size === discoveredFiles.length
                          ? 'Bỏ chọn tất cả'
                          : 'Chọn tất cả'}
                      </button>
                      {importingRepoRules && (
                        <button
                          type="button"
                          onClick={handleCancelImportRepoRules}
                          className="inline-flex shrink-0 items-center gap-1 rounded-xl bg-rose-500/16 px-2.5 py-1.5 text-[11px] font-semibold text-rose-700 transition-colors hover:bg-rose-500/26 dark:text-rose-300"
                        >
                          <XCircle className="h-3.5 w-3.5" />
                          <span>Hủy</span>
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={
                          importingRepoRules ||
                          savingImportedRules ||
                          selectedDiscoveredPaths.size === 0
                        }
                        onClick={() => void handleImportRepoRules()}
                        className="prism-btn-glow inline-flex shrink-0 items-center gap-1.5 rounded-xl px-3.5 py-1.5 text-[11.5px] font-semibold disabled:opacity-50"
                      >
                        {importingRepoRules ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <Eye className="h-3.5 w-3.5" />
                        )}
                        <span>
                          {importingRepoRules
                            ? `Đang trích xuất${importElapsedSec > 0 ? ` (${importElapsedSec}s)` : ''}…`
                            : `Xem trước Rule (${selectedDiscoveredPaths.size}/${discoveredFiles.length})`}
                        </span>
                        {importCompiler !== 'heuristic' && (
                          <span className="rounded-full bg-white/20 px-1.5 py-0 font-mono text-[9.5px] font-bold">
                            AI
                          </span>
                        )}
                      </button>
                    </div>
                  )}
                </div>

                {/* Row 2: Unified Extraction Mode Switcher */}
                {discoveredFiles.length > 0 && (
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div
                      data-ui-guide="rule-import-mode"
                      className="flex flex-wrap items-center gap-2"
                    >
                      <span className="text-[11px] font-medium text-[var(--text-muted)]">
                        Chế độ trích xuất:
                      </span>
                      <div className="inline-flex items-center gap-0.5 rounded-xl bg-[var(--bg-canvas)]/80 p-0.5">
                        {(
                          [
                            [
                              'heuristic',
                              'Nhanh (<1s)',
                              'Phân tích trực tiếp bằng Heuristic/AST, tức thì và không tốn token AI (Khuyên dùng).'
                            ],
                            [
                              'claude-cli',
                              'Claude',
                              'Dùng Claude Sub tinh chỉnh theo batch (tự fallback về Heuristic nếu quá hạn mức hoặc lỗi).'
                            ],
                            [
                              'codex-cli',
                              'Codex',
                              'Dùng Codex Sub tinh chỉnh theo batch (tự fallback về Heuristic nếu quá hạn mức hoặc lỗi).'
                            ]
                          ] as const
                        ).map(([id, label, tip]) => (
                          <button
                            key={id}
                            type="button"
                            title={tip}
                            disabled={importingRepoRules}
                            onClick={() => setImportCompiler(id)}
                            className={`inline-flex items-center gap-1 rounded-[9px] px-2.5 py-1 text-[11px] font-medium transition-colors disabled:opacity-50 ${
                              importCompiler === id
                                ? 'bg-[var(--bg-surface)] text-violet-700 shadow-xs dark:text-violet-300'
                                : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                            }`}
                          >
                            <span>{label}</span>
                            {id !== 'heuristic' && <AiBadge size="xs" hideIcon />}
                          </button>
                        ))}
                      </div>
                    </div>
                    {importingRepoRules && importCompiler !== 'heuristic' && (
                      <span className="text-[10.5px] text-indigo-700 dark:text-indigo-300">
                        Đang xử lý song song bằng{' '}
                        {importCompiler === 'codex-cli' ? 'Codex Sub' : 'Claude Sub'} · bấm Hủy bất
                        cứ lúc nào.
                      </span>
                    )}
                  </div>
                )}

                {/* Row 3: Clean 2-Column File Picker Grid */}
                {discoveredFiles.length > 0 && (
                  <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                    {discoveredFiles.map((file) => {
                      const selected = selectedDiscoveredPaths.has(file.relativePath);
                      const scopeLabel = file.scopeLabel || 'Chung';
                      const scopeGlobHint =
                        file.scopeGlobs && file.scopeGlobs.length > 0
                          ? file.scopeGlobs.join(', ')
                          : '**/*';
                      return (
                        <label
                          key={file.relativePath}
                          title={`${file.relativePath} · Phạm vi tự động: ${scopeGlobHint}\n\n${file.preview}`}
                          className={`flex cursor-pointer items-center justify-between gap-2 rounded-xl px-3 py-2 transition-colors ${
                            selected
                              ? 'bg-[var(--bg-surface)]'
                              : 'bg-[var(--bg-surface)]/45 opacity-60 hover:opacity-90'
                          }`}
                        >
                          <span className="flex min-w-0 items-center gap-2">
                            <input
                              type="checkbox"
                              checked={selected}
                              onChange={() =>
                                setSelectedDiscoveredPaths((prev) => {
                                  const next = new Set(prev);
                                  if (next.has(file.relativePath)) {
                                    next.delete(file.relativePath);
                                  } else {
                                    next.add(file.relativePath);
                                  }
                                  return next;
                                })
                              }
                              className="h-3.5 w-3.5 shrink-0 rounded accent-violet-600"
                            />
                            <span
                              className={`shrink-0 rounded-md px-1.5 py-0.5 text-[10px] font-semibold ${getScopeBadgeClass(
                                scopeLabel
                              )}`}
                            >
                              {scopeLabel}
                            </span>
                            <span className="truncate font-mono text-[11px] text-[var(--text-primary)]">
                              {file.relativePath}
                            </span>
                          </span>
                          {file.estimatedRuleCount > 0 && (
                            <span className="shrink-0 rounded-md bg-[var(--bg-surface-2)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)] tabular-nums">
                              ~{file.estimatedRuleCount}
                            </span>
                          )}
                        </label>
                      );
                    })}
                  </div>
                )}

                {/* Row 4: Add Custom Markdown File */}
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    value={extraDocPathInput}
                    onChange={(e) => setExtraDocPathInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        void handleAddExtraDocFile();
                      }
                    }}
                    placeholder="Thêm file .md khác trong repo (vd: docs/project-lessons.md, services/AGENTS.md)..."
                    className="min-w-0 flex-1 rounded-xl bg-[var(--bg-surface)] px-3 py-2 font-mono text-[11px] text-[var(--text-primary)] placeholder:font-sans placeholder:text-[var(--text-muted)] focus:outline-none"
                  />
                  <button
                    type="button"
                    disabled={!extraDocPathInput.trim() || addingExtraDoc}
                    onClick={() => void handleAddExtraDocFile()}
                    className="inline-flex shrink-0 items-center gap-1 rounded-xl bg-[var(--bg-surface)] px-3 py-2 text-[11px] font-semibold text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-45"
                  >
                    {addingExtraDoc ? (
                      <Loader2 className="h-3 w-3 animate-spin" />
                    ) : (
                      <Plus className="h-3 w-3" />
                    )}
                    <span>Thêm file</span>
                  </button>
                </div>
              </div>

              {/* Spacious Extracted Rules Preview Table */}
              {importedPreviewRules.length > 0 && (
                <div className="flex flex-col gap-2.5 rounded-2xl bg-[var(--bg-surface-2)]/45 p-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-[var(--text-primary)]">
                      Xem trước {importedPreviewRules.length} rule tự gắn phạm vi (chưa lưu)
                    </span>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        disabled={savingImportedRules}
                        onClick={() => {
                          const allVisibleSelected = visiblePreviewRules.every((r) =>
                            selectedImportRuleIds.has(r.id)
                          );
                          setSelectedImportRuleIds((prev) => {
                            const next = new Set(prev);
                            for (const r of visiblePreviewRules) {
                              if (allVisibleSelected) next.delete(r.id);
                              else next.add(r.id);
                            }
                            return next;
                          });
                        }}
                        className="rounded-lg bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                      >
                        {visiblePreviewRules.every((r) => selectedImportRuleIds.has(r.id))
                          ? 'Bỏ chọn nhóm'
                          : 'Chọn nhóm'}
                      </button>
                      <button
                        type="button"
                        disabled={savingImportedRules}
                        onClick={() => {
                          setImportedPreviewRules([]);
                          setSelectedImportRuleIds(new Set());
                          setPreviewScopeFilter('all');
                        }}
                        className="rounded-lg bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                      >
                        Hủy
                      </button>
                      <button
                        type="button"
                        disabled={savingImportedRules || selectedImportRuleIds.size === 0}
                        onClick={() => void handleConfirmSaveImportedRules()}
                        className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-3 py-1 text-[11px] font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
                      >
                        {savingImportedRules ? (
                          <Loader2 className="h-3 w-3 animate-spin" />
                        ) : (
                          <Download className="h-3 w-3" />
                        )}
                        <span>
                          Lưu {selectedImportRuleIds.size}/{importedPreviewRules.length} rule đã
                          chọn
                        </span>
                      </button>
                    </div>
                  </div>

                  {previewScopes.length > 1 && (
                    <div className="flex flex-wrap items-center gap-1">
                      <button
                        type="button"
                        onClick={() => setPreviewScopeFilter('all')}
                        className={`rounded-full px-2.5 py-0.5 text-[10.5px] font-semibold transition-colors ${
                          previewScopeFilter === 'all'
                            ? 'bg-violet-500/20 text-violet-700 dark:text-violet-300'
                            : 'bg-[var(--bg-surface)] text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                        }`}
                      >
                        Tất cả ({importedPreviewRules.length})
                      </button>
                      {previewScopes.map(([label, count]) => (
                        <button
                          key={label}
                          type="button"
                          onClick={() => setPreviewScopeFilter(label)}
                          className={`rounded-full px-2.5 py-0.5 text-[10.5px] font-semibold transition-colors ${
                            previewScopeFilter === label
                              ? getScopeBadgeClass(label)
                              : 'bg-[var(--bg-surface)] text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                          }`}
                        >
                          {label} ({count})
                        </button>
                      ))}
                    </div>
                  )}

                  <div className="flex max-h-[320px] flex-col gap-1.5 overflow-y-auto pr-0.5">
                    {visiblePreviewRules.map((rule) => {
                      const checked = selectedImportRuleIds.has(rule.id);
                      const scopeLabel = inferRuleScopeLabel(rule);
                      return (
                        <label
                          key={rule.id}
                          className="flex cursor-pointer items-start gap-2.5 rounded-xl bg-[var(--bg-surface)] px-3 py-2 text-[11px] transition-colors hover:bg-[var(--bg-hover)]"
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() =>
                              setSelectedImportRuleIds((prev) => {
                                const next = new Set(prev);
                                if (next.has(rule.id)) next.delete(rule.id);
                                else next.add(rule.id);
                                return next;
                              })
                            }
                            className="mt-0.5 h-3.5 w-3.5 rounded accent-violet-600"
                          />
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span
                                className={`rounded px-1.5 py-0 text-[9.5px] font-semibold ${getScopeBadgeClass(
                                  scopeLabel
                                )}`}
                              >
                                {scopeLabel}
                              </span>
                              <span className="font-semibold text-[var(--text-primary)]">
                                {rule.name}
                              </span>
                              {rule.engine === 'ai-scoped' ? (
                                <AiBadge
                                  size="xs"
                                  label="AI · ai-scoped"
                                  title="Quy tắc ngữ nghĩa chạy bằng AI (Claude/Codex) — chỉ kích hoạt khi bật động cơ AI"
                                />
                              ) : (
                                <code className="rounded bg-[var(--bg-surface-2)] px-1.5 py-0 font-mono text-[9.5px] text-[var(--text-muted)]">
                                  {rule.engine}
                                </code>
                              )}
                              <span className="rounded bg-[var(--bg-surface-2)] px-1.5 py-0 font-mono text-[9.5px] text-[var(--text-secondary)]">
                                {rule.severity}
                              </span>
                              {rule.globs.length > 0 && (
                                <code className="rounded bg-[var(--bg-surface-2)] px-1.5 py-0 font-mono text-[9.5px] text-indigo-700 dark:text-indigo-300">
                                  {rule.globs[0]}
                                </code>
                              )}
                            </div>
                            <p className="mt-0.5 line-clamp-2 text-[10.5px] text-[var(--text-muted)]">
                              {rule.promptInstruction || rule.pattern || rule.description}
                            </p>
                          </div>
                        </label>
                      );
                    })}
                  </div>
                </div>
              )}

              {importResultMsg && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-emerald-500/12 px-3.5 py-2.5 text-xs text-emerald-700 dark:text-emerald-300">
                  <div className="flex items-center gap-2">
                    <CheckCircle2 className="h-4 w-4 shrink-0" />
                    <span>{importResultMsg}</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => setTab('rules')}
                    className="shrink-0 rounded-lg bg-emerald-500/18 px-2.5 py-1 text-[11px] font-semibold transition-colors hover:bg-emerald-500/28"
                  >
                    Xem Bộ Rule →
                  </button>
                </div>
              )}
            </div>
          )}

          {tab === 'rules' && (
            <div className="flex flex-col gap-3">
              <div className="flex flex-col gap-2">
                <div className="relative">
                  <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
                  <input
                    type="text"
                    value={ruleSearch}
                    onChange={(e) => setRuleSearch(e.target.value)}
                    placeholder="Tìm rule theo tên, id, mô tả hoặc phạm vi thư mục..."
                    className="w-full rounded-xl bg-[var(--bg-surface-2)]/75 py-2 pl-9 pr-3 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] transition-colors focus:bg-[var(--bg-surface-2)] focus:outline-none"
                  />
                </div>

                {projects.length > 0 && (
                  <div className="max-h-28 overflow-auto rounded-xl bg-[var(--bg-surface-2)]/60 px-3 py-2 text-[11px] text-[var(--text-secondary)]">
                    {projects.map((project) => (
                      <div key={`${project.root}-${project.stack[0]?.source ?? ''}`}>
                        <span className="font-mono">{project.root === '.' ? 'Gốc repo' : project.root}</span>
                        {': '}
                        {describeStack(project.stack)}
                      </div>
                    ))}
                  </div>
                )}

                {availableRuleScopes.length > 1 && (
                  <div className="flex flex-wrap items-center gap-1.5">
                    {inactiveRuleIds.size > 0 && (
                      <button
                        type="button"
                        onClick={() => setRuleScopeFilter(RULES_FOR_REPO)}
                        className={`rounded-full px-2.5 py-0.5 text-[10.5px] font-semibold transition-colors ${
                          ruleScopeFilter === RULES_FOR_REPO
                            ? 'bg-violet-500/20 text-violet-700 dark:text-violet-300'
                            : 'bg-[var(--bg-surface-2)] text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                        }`}
                      >
                        Áp dụng cho repo này ({rules.filter((r) => !inactiveRuleIds.has(r.id)).length})
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => setRuleScopeFilter('all')}
                      className={`rounded-full px-2.5 py-0.5 text-[10.5px] font-semibold transition-colors ${
                        ruleScopeFilter === 'all' || (ruleScopeFilter === RULES_FOR_REPO && inactiveRuleIds.size === 0)
                          ? 'bg-violet-500/20 text-violet-700 dark:text-violet-300'
                          : 'bg-[var(--bg-surface-2)] text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                      }`}
                    >
                      Tất cả ({rules.length})
                    </button>
                    {availableRuleScopes.map(([label, count]) => (
                      <button
                        key={label}
                        type="button"
                        onClick={() => setRuleScopeFilter(label)}
                        className={`rounded-full px-2.5 py-0.5 text-[10.5px] font-semibold transition-colors ${
                          ruleScopeFilter === label
                            ? getScopeBadgeClass(label)
                            : 'bg-[var(--bg-surface-2)] text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                        }`}
                      >
                        {label} ({count})
                      </button>
                    ))}
                  </div>
                )}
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
                          rule.enabled && !inactiveRuleIds.has(rule.id) ? '' : 'opacity-55'
                        }`}
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="text-xs font-semibold text-[var(--text-primary)]">
                              {rule.name}
                            </span>
                            <span
                              className={`rounded px-1.5 py-0 text-[10px] font-semibold ${sev.badgeClass}`}
                            >
                              {sev.label}
                            </span>
                            <span className="rounded bg-[var(--bg-surface-2)] px-1.5 py-0 text-[10px] text-[var(--text-secondary)]">
                              {CATEGORY_LABEL[rule.category]}
                            </span>
                            {rule.engine === 'ai-scoped' ? (
                              <AiBadge
                                size="xs"
                                label="AI · ai-scoped"
                                title="Quy tắc ngữ nghĩa chạy bằng AI (Claude/Codex) — chỉ kích hoạt khi bật động cơ AI"
                              />
                            ) : (
                              <span
                                className={`rounded px-1.5 py-0 font-mono text-[10px] ${
                                  rule.engine === 'ast-grep'
                                    ? 'bg-cyan-500/18 font-semibold text-cyan-700 dark:text-cyan-300'
                                    : 'bg-violet-500/12 text-violet-700 dark:text-violet-300'
                                }`}
                              >
                                {rule.engine}
                              </span>
                            )}

                            {rule.engine === 'ast-grep' && rule.fixPattern && (
                              <span className="rounded bg-emerald-500/14 px-1.5 py-0 text-[10px] font-medium text-emerald-700 dark:text-emerald-300">
                                Auto-Fix
                              </span>
                            )}

                            {/* Precision Scoreboard Badge */}
                            {ruleStats && precisionPct !== null && (
                              <span
                                title={`Đã chấp nhận: ${ruleStats.accepted} · Bỏ qua: ${ruleStats.dismissed} · Báo sai (FP): ${ruleStats.falsePositives}`}
                                className={`rounded-full px-2 py-0 font-mono text-[10px] font-semibold tabular-nums ${
                                  ruleStats.suggestDisable
                                    ? 'bg-rose-500/15 text-rose-700 dark:text-rose-300'
                                    : ruleStats.noisy
                                      ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                                      : precisionPct >= 80
                                        ? 'bg-emerald-500/14 text-emerald-700 dark:text-emerald-300'
                                        : 'bg-[var(--bg-surface-2)] text-[var(--text-secondary)]'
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

                            {inactiveRuleIds.has(rule.id) && (
                              <span className="rounded bg-[var(--bg-surface-2)] px-1.5 py-0 text-[10px] text-[var(--text-muted)]">
                                Repo này không dùng {rule.pack ?? 'loại file này'}
                              </span>
                            )}

                            {/* Shadow Badge */}
                            {isShadow && (
                              <span className="rounded bg-amber-500/14 px-1.5 py-0 text-[10px] font-semibold text-amber-700 dark:text-amber-300">
                                Chỉ theo dõi
                              </span>
                            )}

                            {rule.source !== 'builtin' && (() => {
                              const scopeLbl = inferRuleScopeLabel(rule);
                              return (
                                <>
                                  <span
                                    className={`rounded px-1.5 py-0 text-[10px] font-semibold ${getScopeBadgeClass(
                                      scopeLbl
                                    )}`}
                                  >
                                    {scopeLbl}
                                  </span>
                                  <span className="rounded bg-indigo-500/14 px-1.5 py-0 text-[10px] font-medium text-indigo-700 dark:text-indigo-300">
                                    Custom
                                  </span>
                                </>
                              );
                            })()}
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
                            data-ui-guide="rule-shadow-enforce"
                            disabled={!hasRepo}
                            onClick={() => void handleToggleRuleMode(rule)}
                            title={
                              !hasRepo
                                ? 'Hãy nạp một repository trước để thay đổi chế độ Rule'
                                : isShadow
                                  ? 'Đang chỉ theo dõi — bấm để bật thật (trừ điểm PR, đưa vào review)'
                                  : 'Đang bật thật — bấm để chuyển sang chỉ theo dõi (đo độ chính xác, chưa trừ điểm)'
                            }
                            className={`rounded-lg px-2 py-1 text-[10px] font-semibold transition-colors disabled:cursor-not-allowed disabled:opacity-45 ${
                              isShadow
                                ? 'bg-amber-500/15 text-amber-700 hover:bg-amber-500/24 dark:text-amber-300'
                                : 'bg-[var(--bg-surface-2)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:brightness-105'
                            }`}
                          >
                            {isShadow ? '→ Bật thật' : '→ Chỉ theo dõi'}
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
                              disabled={!hasRepo}
                              onClick={() => void handleDeleteRule(rule.id)}
                              className="rounded-lg p-1.5 text-[var(--text-muted)] transition-colors hover:bg-rose-500/15 hover:text-rose-700 disabled:cursor-not-allowed disabled:opacity-45 dark:hover:text-rose-300"
                              title="Xóa rule tùy chỉnh"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          )}

                          <button
                            type="button"
                            role="switch"
                            aria-checked={rule.enabled}
                            disabled={!hasRepo}
                            onClick={() => void handleToggleRule(rule)}
                            className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full transition-colors disabled:cursor-not-allowed disabled:opacity-45 ${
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
                <div className="rounded-xl bg-[var(--bg-surface-2)]/55 py-12 text-center text-xs text-[var(--text-muted)]">
                  Chưa có mẫu báo sai (False Positive) nào được lưu. Khi bạn bấm “Báo sai” trên một lỗi, PrismReview sẽ tự ghi nhớ phạm vi bỏ qua tại đây.
                </div>
              ) : (
                suppressions.map((sup) => {
                  const scopeMeta = SUPPRESSION_SCOPE_META[sup.scope ?? 'line'];
                  return (
                    <div
                      key={sup.id}
                      className="prism-card flex items-start justify-between gap-3 rounded-xl p-3.5"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2 font-mono text-xs">
                          <span
                            className={`rounded px-1.5 py-0 font-sans text-[10px] font-semibold ${scopeMeta.badgeClass}`}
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
    </MotionModal>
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
    className={`relative inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors ${
      active
        ? 'text-[var(--text-primary)]'
        : 'text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-secondary)]'
    }`}
  >
    {active && (
      <SlidingTabIndicator
        layoutId="rule-studio-tab"
        className="rounded-lg bg-[var(--bg-surface)] shadow-sm"
      />
    )}
    <span className="relative z-10 inline-flex items-center">{icon}</span>
    <span className="relative z-10">{label}</span>
    {typeof count === 'number' && (
      <span className="relative z-10 rounded-full bg-[var(--bg-canvas)] px-1.5 py-0 font-mono text-[10px] tabular-nums text-[var(--text-secondary)]">
        {count}
      </span>
    )}
  </button>
);
