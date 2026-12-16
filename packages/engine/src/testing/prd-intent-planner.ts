import { createHash, randomBytes } from 'node:crypto';
import type {
  AngularUnit,
  DetectedPrRoute,
  Finding,
  GenerateIntentTestPlanRequest,
  ParsedFileDiff,
  PrTestCase,
  PrTestCaseAssertion,
  PrTestCaseCategory,
  PrTestCaseStep,
  PrTestPlan,
  ReviewRun,
  StandardizedPrd,
  StandardizedPrdFeature,
} from '@prism/shared';
import { runClaudeStructured } from '../ai/claude-cli.js';
import { runCodexStructured } from '../ai/codex-cli.js';
import {
  BASE_CLI_HARNESS_TOKENS_CLAUDE,
  BASE_CLI_HARNESS_TOKENS_CODEX,
  calculateCostUsd,
  estimateTokensFromText,
  evaluateBudgetGuard,
  LEAN_CLI_OVERHEAD_SAVED_TOKENS_CLAUDE,
  LEAN_CLI_OVERHEAD_SAVED_TOKENS_CODEX,
  resolveAiModel,
  resolveModelRates,
} from '../ai/pricing.js';
import type { PrismDatabase } from '../storage/db.js';
import { generatePrTestPlan } from './pr-test-planner.js';
import { matchRegressionCasesForRun } from './regression-memory.js';

export interface BuildStandardizedPrdOptions {
  prdMarkdown?: string;
  useAi?: boolean;
  provider?: 'claude-cli' | 'codex-cli';
  db?: PrismDatabase;
}

export interface GenerateIntentDrivenTestPlanOptions
  extends GenerateIntentTestPlanRequest {
  memoryPath?: string;
  db?: PrismDatabase;
}

type DetectedFramework = PrTestPlan['detectedFramework'];

const AI_ENRICH_TIMEOUT_MS = 25_000;
const MAX_PRD_FLOW_FEATURES = 4;
const MAX_PRD_EDGE_GUARD_CASES = 2;
const MAX_INTENT_PLAN_TEST_CASES = 16;

const FRAMEWORK_ROOT_SELECTOR: Record<DetectedFramework, string> = {
  angular: 'app-root, main, [role="main"]',
  react: '#root, #__next, main, [role="main"]',
  vue: '#app, #__nuxt, main, [role="main"]',
  vite: '#app, #root, main, [role="main"]',
  generic: 'main, [role="main"], #app, #root, body',
};

const EDGE_CASE_KEYWORD_RE =
  /(?:\bedge(?:\s+case)?s?\b|\berror(?:s|ed)?\b|\bempty\b|\bblank\b|\bunauthorized\b|\bunauthenticated\b|\bforbidden\b|\b401\b|\b403\b|\b404\b|\b409\b|\b422\b|\b500\b|\binvalid\b|\bboundary\b|\bnegative\b|\bdenied\b|\bblocked\b|\bexpired?\b|\btimeout\b|\boverflow\b|\bduplicate\b|\bfail(?:ed|s|ure)?\b|\breject(?:ed)?\b|\boffline\b|lỗi|trống|rỗng|quyền|không\s+hợp\s+lệ|chưa\s+đăng\s+nhập|từ\s+chối|hết\s+hạn|quá\s+hạn|trường\s+hợp\s+biên|ngoại\s+lệ|vượt\s+quá|thất\s+bại|bị\s+chặn)/iu;

const SENSITIVE_FEATURE_RE =
  /(?:\bauth(?:entication|orization)?\b|\blogin\b|\bsign[\s-]?in\b|\bsign[\s-]?out\b|\blogout\b|\badmin\b|\brole\b|\bpermission\b|\bguard\b|\btoken\b|\bsession\b|\bcheckout\b|\bpayment\b|\bbilling\b|\binvoice\b|\bwallet\b|\btransfer\b|\bpassword\b|\bsecurity\b|\bdelete\b|\bremove\b|\b401\b|\b403\b|\bunauthorized\b|\bforbidden\b|đăng\s+nhập|phân\s+quyền|quyền|quản\s+trị|thanh\s+toán|bảo\s+mật|mật\s+khẩu|giao\s+dịch|hóa\s+đơn|xóa)/iu;

const AUTH_GUARD_RE =
  /(?:\bauth(?:entication|orization)?\b|\blogin\b|\badmin\b|\brole\b|\bpermission\b|\bguard\b|\btoken\b|\bsession\b|\b401\b|\b403\b|\bunauthorized\b|\bforbidden\b|đăng\s+nhập|phân\s+quyền|quyền|quản\s+trị|bảo\s+mật)/iu;

const P0_HINT_RE =
  /(?:\[p0\]|\bp0\b|\bcritical\b|\bblocker\b|\bmust\b|\bauth\b|\blogin\b|\bcheckout\b|\bpayment\b|\bbilling\b|\badmin\b|\bsecurity\b|\b403\b|thanh\s+toán|đăng\s+nhập|bảo\s+mật|phân\s+quyền|quản\s+trị|nghiêm\s+trọng)/iu;

const P1_HINT_RE = /(?:\[p1\]|\bp1\b|\bhigh\b|\bimportant\b|\bshould\b|quan\s+trọng|ưu\s+tiên)/iu;
const P2_HINT_RE = /(?:\[p2\]|\bp2\b|\blow\b|\bnice\s+to\s+have\b|\boptional\b|tùy\s+chọn|thấp)/iu;

const WRAPPER_SECTION_RE =
  /^(?:features?|functional\s+requirements?|requirements?|user\s+stories|scope|modules?|capabilities|tính\s+năng|chức\s+năng|danh\s+sách\s+tính\s+năng|yêu\s+cầu|phạm\s+vi)\s*:?$/iu;

const SUBSECTION_AC_RE =
  /^(?:acceptance\s+criteria|ac|criteria|user\s+flow|happy\s+path|expected\s+behavio(?:u)?r|functional\s+steps|tiêu\s+chí\s*(?:nghiệm\s+thu|chấp\s+nhận)|luồng\s+chính|kịch\s+bản\s+chính|yêu\s+cầu\s+chức\s+năng)\b/iu;

const SUBSECTION_EDGE_RE =
  /^(?:edge\s+cases?|error\s+handling|negative\s+cases?|failure\s+modes?|security|permissions?|auth(?:orization)?|constraints?|boundary\s+cases?|trường\s+hợp\s+biên|ngoại\s+lệ|xử\s+lý\s+lỗi|bảo\s+mật|phân\s+quyền|ràng\s+buộc)\b/iu;

const SUBSECTION_META_RE =
  /^(?:routes?|urls?|pages?|screens?|apis?|endpoints?|màn\s+hình|đường\s+dẫn)\b/iu;

const SUBSECTION_GOAL_RE =
  /^(?:goal|user\s+goal|objective|summary|description|overview|context|mục\s+tiêu|mô\s+tả|tổng\s+quan)\b/iu;

const GENERIC_CLUSTERS = new Set([
  '',
  'root',
  'app',
  'src',
  'shared',
  'core',
  'common',
  'utils',
  'helpers',
  'constants',
  'models',
  'types',
  'config',
  'styles',
  'assets',
  'i18n',
  'testing',
  'tests',
  'spec',
]);

const NON_ROUTE_PREFIXES = new Set(['etc', 'usr', 'var', 'tmp', 'users', 'home', 'bin', 'opt', 'dev']);

const FILE_EXT_RE =
  /\.(?:ts|tsx|js|jsx|mjs|cjs|html|htm|css|scss|sass|less|json|md|txt|png|jpg|jpeg|svg|ico|woff2?|map|yml|yaml)$/i;

interface ParsedFeatureDraft {
  title: string;
  userGoal: string;
  acceptanceCriteria: string[];
  edgeCases: string[];
  primaryRoutes: string[];
  secondaryRoutes: string[];
  endpoints: string[];
  rawText: string;
}

interface CodeSignalContext {
  routes: DetectedPrRoute[];
  endpointsByUnit: Map<string, string[]>;
  allEndpoints: string[];
  inputsByUnit: Map<string, Array<{ selector: string; label: string; sampleValue: string }>>;
  buttonsByUnit: Map<string, Array<{ selector: string; label: string }>>;
  headingsByUnit: Map<string, string[]>;
}

interface AiPrdPayload {
  productSummary: string;
  features: Array<{
    id?: string;
    title: string;
    userGoal: string;
    acceptanceCriteria: string[];
    edgeCases: string[];
    relatedRoutes: string[];
    relatedEndpoints: string[];
    priority: 'p0' | 'p1' | 'p2';
  }>;
}

const STANDARDIZED_PRD_AI_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['productSummary', 'features'],
  properties: {
    productSummary: { type: 'string' },
    features: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: [
          'id',
          'title',
          'userGoal',
          'acceptanceCriteria',
          'edgeCases',
          'relatedRoutes',
          'relatedEndpoints',
          'priority',
        ],
        properties: {
          id: { type: 'string' },
          title: { type: 'string' },
          userGoal: { type: 'string' },
          acceptanceCriteria: { type: 'array', items: { type: 'string' } },
          edgeCases: { type: 'array', items: { type: 'string' } },
          relatedRoutes: { type: 'array', items: { type: 'string' } },
          relatedEndpoints: { type: 'array', items: { type: 'string' } },
          priority: { type: 'string', enum: ['p0', 'p1', 'p2'] },
        },
      },
    },
  },
};

// ============================================================================
// Public Entry Points
// ============================================================================

/**
 * Parses user-provided PRD markdown (plus PR description if present) and/or
 * synthesizes inferred features from the PR's changed units & findings into
 * a structured `StandardizedPrd`.
 *
 * When `opts?.useAi === true`, optionally enriches via Claude CLI or Codex CLI
 * with strict JSON schema validation and guaranteed graceful fallback to the
 * deterministic result (`providerUsed: 'deterministic'`). Never throws.
 */
export async function buildStandardizedPrd(
  run: ReviewRun,
  opts?: BuildStandardizedPrdOptions,
): Promise<StandardizedPrd> {
  const userPrd = (opts?.prdMarkdown ?? '').trim();
  const prDescription = extractPrDescription(run.pr);
  const combinedMarkdown = [userPrd, prDescription].filter(Boolean).join('\n\n').trim();

  const codeSignals = collectCodeSignals(run);
  const parsed = combinedMarkdown
    ? parsePrdMarkdown(combinedMarkdown, run, codeSignals)
    : { productSummary: '', features: [] as StandardizedPrdFeature[] };

  const inferredFeatures = synthesizeInferredFeatures(run, codeSignals);

  let source: StandardizedPrd['source'];
  let finalFeatures: StandardizedPrdFeature[];

  if (parsed.features.length > 0) {
    const uncoveredInferred = inferredFeatures.filter(
      (inf) => !isFeatureCoveredByList(inf, parsed.features),
    );
    const highPriorityUncovered = uncoveredInferred
      .filter((inf) => inf.priority === 'p0' || inf.priority === 'p1')
      .slice(0, 2);

    if (highPriorityUncovered.length > 0) {
      source = 'hybrid';
      finalFeatures = [...parsed.features, ...highPriorityUncovered];
    } else {
      source = 'user-prd';
      finalFeatures = parsed.features;
    }
  } else {
    source = 'inferred-code';
    finalFeatures =
      inferredFeatures.length > 0
        ? inferredFeatures
        : [buildFallbackPrFeature(run, codeSignals)];
  }

  const productSummary =
    parsed.productSummary ||
    buildDefaultProductSummary(run, finalFeatures, source);

  const deterministicPrd: StandardizedPrd = {
    id: `prd-${shortHash(`${run.id}|${source}|${finalFeatures.map((f) => f.title).join('|')}`)}`,
    runId: run.id,
    generatedAt: new Date().toISOString(),
    source,
    providerUsed: 'deterministic',
    productSummary,
    features: finalFeatures,
    ...(combinedMarkdown ? { rawPrdMarkdown: combinedMarkdown } : {}),
  };

  if (opts?.useAi !== true) {
    return deterministicPrd;
  }

  return enrichPrdWithAiFallback(run, deterministicPrd, opts.provider ?? 'claude-cli', opts.db);
}

/**
 * Generates an intent-driven `PrTestPlan` combining:
 * 1. Auto-promoted Regression Memory guards (at the front, critical priority),
 * 2. Multi-step business-flow + edge-case/auth-guard test cases derived from `StandardizedPrd`,
 * 3. Deterministic foundation cases from `generatePrTestPlan(run, { baseUrl })`,
 * with a cleanly regenerated `fullPlaywrightSpec` and attached `standardizedPrd`.
 */
export async function generateIntentDrivenTestPlan(
  run: ReviewRun,
  opts?: GenerateIntentDrivenTestPlanOptions,
): Promise<PrTestPlan> {
  const basePlan = generatePrTestPlan(run, { baseUrl: opts?.baseUrl });
  const standardizedPrd = await buildStandardizedPrd(run, {
    prdMarkdown: opts?.prdMarkdown,
    useAi: opts?.useAi,
    provider: opts?.provider,
    db: opts?.db,
  });

  const codeSignals = collectCodeSignals(run, basePlan.detectedRoutes);
  const prdIntentCases = buildPrdIntentTestCases({
    run,
    plan: basePlan,
    prd: standardizedPrd,
    codeSignals,
  });

  const includeRegression = opts?.includeRegressionMemory !== false;
  const rawRegressionCases = includeRegression
    ? matchRegressionCasesForRun(run, { memoryPath: opts?.memoryPath })
    : [];

  const alignedRegressionCases = rawRegressionCases.map((tc) => ({
    ...tc,
    playwrightCode: alignBaseUrlInPlaywrightCode(tc.playwrightCode, basePlan.baseUrl),
  }));

  // Merge uniquely: regression guards first -> PRD business flows & edge guards -> foundation cases
  const mergedCases: PrTestCase[] = [];
  const seenIds = new Set<string>();
  const seenTitleRoute = new Set<string>();

  const tryAddCase = (tc: PrTestCase): boolean => {
    const titleRouteKey = `${normalizeRoutePath(tc.routePath).toLowerCase()}|${normalizeDedupTitle(tc.title)}`;
    if (seenIds.has(tc.id) || seenTitleRoute.has(titleRouteKey)) {
      return false;
    }
    seenIds.add(tc.id);
    seenTitleRoute.add(titleRouteKey);
    mergedCases.push(tc);
    return true;
  };

  let regressionCaseCount = 0;
  for (const regCase of alignedRegressionCases) {
    if (tryAddCase(regCase)) {
      regressionCaseCount += 1;
    }
  }

  for (const intentCase of prdIntentCases) {
    tryAddCase(intentCase);
  }

  const effectiveCap = Math.max(MAX_INTENT_PLAN_TEST_CASES, mergedCases.length);
  for (const baseCase of basePlan.testCases) {
    if (mergedCases.length >= effectiveCap) break;
    tryAddCase(baseCase);
  }

  const detectedRoutes = mergeDetectedRoutes(
    basePlan.detectedRoutes,
    standardizedPrd.features,
    mergedCases,
  );

  const fullPlaywrightSpec = buildIntentFullPlaywrightSpec({
    run,
    baseUrl: basePlan.baseUrl,
    framework: basePlan.detectedFramework,
    detectedRoutes,
    testCases: mergedCases,
    standardizedPrd,
    regressionCaseCount,
  });

  const planHash = shortHash(
    `${run.id}|${basePlan.baseUrl}|${standardizedPrd.id}|${regressionCaseCount}|${mergedCases.map((c) => c.id).join(',')}`,
  );

  return {
    ...basePlan,
    id: `pr-intent-plan-${planHash}`,
    generatedAt: new Date().toISOString(),
    detectedRoutes,
    testCases: mergedCases,
    fullPlaywrightSpec,
    standardizedPrd,
    regressionCaseCount,
  };
}

// ============================================================================
// PRD Markdown Parsing (English + Vietnamese)
// ============================================================================

function parsePrdMarkdown(
  markdown: string,
  run: ReviewRun,
  codeSignals: CodeSignalContext,
): { productSummary: string; features: StandardizedPrdFeature[] } {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  let docTitle = '';
  const introLines: string[] = [];
  const drafts: ParsedFeatureDraft[] = [];

  let currentDraft: ParsedFeatureDraft | null = null;
  let currentSubMode: 'general' | 'ac' | 'edge' | 'meta' | 'goal' = 'general';
  let inCodeFence = false;

  const createDraft = (rawHeading: string): ParsedFeatureDraft => {
    const cleanedTitle = cleanHeadingTitle(rawHeading);
    const { routes, endpoints } = extractRoutesAndEndpoints(rawHeading);
    const draft: ParsedFeatureDraft = {
      title: cleanedTitle || rawHeading.trim(),
      userGoal: '',
      acceptanceCriteria: [],
      edgeCases: [],
      primaryRoutes: [...routes],
      secondaryRoutes: [],
      endpoints: [...endpoints],
      rawText: rawHeading,
    };
    drafts.push(draft);
    return draft;
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();

    if (/^```/.test(trimmed)) {
      inCodeFence = !inCodeFence;
      continue;
    }
    if (inCodeFence) {
      if (currentDraft) {
        const { routes, endpoints } = extractRoutesAndEndpoints(trimmed);
        pushUnique(currentDraft.primaryRoutes, routes);
        pushUnique(currentDraft.endpoints, endpoints);
      }
      continue;
    }

    if (!trimmed) continue;

    // Heading detection: #, ##, ###
    const headingMatch = trimmed.match(/^(#{1,4})\s+(.+?)\s*#*$/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const headingText = headingMatch[2].trim();

      if (level === 1) {
        if (!docTitle) {
          docTitle = headingText;
        }
        continue;
      }

      if (level === 2) {
        if (WRAPPER_SECTION_RE.test(headingText)) {
          currentSubMode = 'general';
          continue;
        }
        if (SUBSECTION_EDGE_RE.test(headingText) && currentDraft) {
          currentSubMode = 'edge';
          continue;
        }
        if (SUBSECTION_AC_RE.test(headingText) && currentDraft) {
          currentSubMode = 'ac';
          continue;
        }
        if (SUBSECTION_META_RE.test(headingText) && currentDraft) {
          currentSubMode = 'meta';
          continue;
        }
        if (SUBSECTION_GOAL_RE.test(headingText) && !currentDraft) {
          continue;
        }
        currentDraft = createDraft(headingText);
        currentSubMode = 'general';
        continue;
      }

      // level 3 or 4 (### / ####)
      if (currentDraft) {
        if (SUBSECTION_AC_RE.test(headingText)) {
          currentSubMode = 'ac';
          continue;
        }
        if (SUBSECTION_EDGE_RE.test(headingText)) {
          currentSubMode = 'edge';
          continue;
        }
        if (SUBSECTION_META_RE.test(headingText)) {
          currentSubMode = 'meta';
          continue;
        }
        if (SUBSECTION_GOAL_RE.test(headingText)) {
          currentSubMode = 'goal';
          continue;
        }
      }

      currentDraft = createDraft(headingText);
      currentSubMode = 'general';
      continue;
    }

    // Bullet item: "- ", "* ", "+ ", "• ", "1. ", "2) ", with optional markdown checkbox "[ ]" / "[x]"
    const bulletMatch = trimmed.match(
      /^(?:[-*+•]|\d+[.)])\s+(?:\[[ xX]\]\s+)?(.+)$/,
    );

    if (bulletMatch) {
      const itemText = cleanBulletText(bulletMatch[1]);
      if (!itemText) continue;

      if (!currentDraft) {
        currentDraft = createDraft(docTitle || run.pr?.title || 'Core Feature');
        currentSubMode = 'general';
      }
      const draft = currentDraft;
      draft.rawText += `\n${itemText}`;
      const { routes, endpoints } = extractRoutesAndEndpoints(itemText);
      pushUnique(draft.endpoints, endpoints);

      const isEdge =
        currentSubMode === 'edge' || EDGE_CASE_KEYWORD_RE.test(itemText);

      if (currentSubMode === 'meta') {
        pushUnique(draft.primaryRoutes, routes);
        if (routes.length === 0 && endpoints.length === 0) {
          pushUnique(
            isEdge ? draft.edgeCases : draft.acceptanceCriteria,
            [itemText],
          );
        }
      } else if (isEdge) {
        pushUnique(draft.secondaryRoutes, routes);
        pushUnique(draft.edgeCases, [itemText]);
      } else {
        pushUnique(draft.primaryRoutes, routes);
        pushUnique(draft.acceptanceCriteria, [itemText]);
      }
      continue;
    }

    // Prose line
    if (!currentDraft) {
      introLines.push(trimmed);
      continue;
    }

    currentDraft.rawText += `\n${trimmed}`;
    const { routes, endpoints } = extractRoutesAndEndpoints(trimmed);
    pushUnique(currentDraft.endpoints, endpoints);

    // Inline labeled metadata lines (Goal / Edge case / Route / Endpoint)
    const goalMatch = trimmed.match(
      /^(?:\*\*)?(?:user\s+goal|goal|objective|mục\s+tiêu)(?:\*\*)?\s*[:\-–]\s*(.+)$/iu,
    );
    if (goalMatch) {
      currentDraft.userGoal = cleanBulletText(goalMatch[1]);
      pushUnique(currentDraft.primaryRoutes, routes);
      continue;
    }

    const edgeInlineMatch = trimmed.match(
      /^(?:\*\*)?(?:edge\s+case|error\s+case|trường\s+hợp\s+biên|ngoại\s+lệ)(?:\*\*)?\s*[:\-–]\s*(.+)$/iu,
    );
    if (edgeInlineMatch) {
      pushUnique(currentDraft.secondaryRoutes, routes);
      pushUnique(currentDraft.edgeCases, [cleanBulletText(edgeInlineMatch[1])]);
      continue;
    }

    const acInlineMatch = trimmed.match(
      /^(?:\*\*)?(?:acceptance\s+criteria|ac|tiêu\s+chí(?:\s+nghiệm\s+thu)?)(?:\*\*)?\s*[:\-–]\s*(.+)$/iu,
    );
    if (acInlineMatch) {
      pushUnique(currentDraft.primaryRoutes, routes);
      pushUnique(currentDraft.acceptanceCriteria, [cleanBulletText(acInlineMatch[1])]);
      continue;
    }

    const routeInlineMatch = trimmed.match(
      /^(?:\*\*)?(?:routes?|urls?|endpoints?|apis?|đường\s+dẫn|màn\s+hình)(?:\*\*)?\s*[:\-–]\s*(.+)$/iu,
    );
    if (routeInlineMatch) {
      pushUnique(currentDraft.primaryRoutes, routes);
      continue;
    }

    if (currentSubMode === 'edge') {
      pushUnique(currentDraft.secondaryRoutes, routes);
      pushUnique(currentDraft.edgeCases, [cleanBulletText(trimmed)]);
    } else if (currentSubMode === 'ac') {
      pushUnique(currentDraft.primaryRoutes, routes);
      pushUnique(currentDraft.acceptanceCriteria, [cleanBulletText(trimmed)]);
    } else {
      pushUnique(currentDraft.primaryRoutes, routes);
      if (!currentDraft.userGoal && trimmed.length >= 8) {
        currentDraft.userGoal = cleanBulletText(trimmed);
      }
    }
  }

  // Filter out empty wrapper drafts that accumulated nothing
  const meaningfulDrafts = drafts.filter(
    (d) =>
      d.acceptanceCriteria.length > 0 ||
      d.edgeCases.length > 0 ||
      d.primaryRoutes.length > 0 ||
      d.endpoints.length > 0 ||
      d.userGoal.length > 0,
  );

  // If markdown had only plain prose (no headings & no bullets), create 1 feature if routes/endpoints/sentences exist
  if (meaningfulDrafts.length === 0 && introLines.length > 0) {
    const joinedIntro = introLines.join(' ');
    const { routes, endpoints } = extractRoutesAndEndpoints(joinedIntro);
    if (routes.length > 0 || endpoints.length > 0 || docTitle) {
      meaningfulDrafts.push({
        title: docTitle || run.pr?.title || 'PR Feature Specification',
        userGoal: truncateText(joinedIntro, 200),
        acceptanceCriteria: [truncateText(joinedIntro, 180)],
        edgeCases: EDGE_CASE_KEYWORD_RE.test(joinedIntro)
          ? [truncateText(joinedIntro, 180)]
          : [],
        primaryRoutes: routes,
        secondaryRoutes: [],
        endpoints,
        rawText: joinedIntro,
      });
    }
  }

  const features: StandardizedPrdFeature[] = meaningfulDrafts.map((draft, idx) => {
    const relatedRoutes = Array.from(
      new Set([...draft.primaryRoutes, ...draft.secondaryRoutes]),
    );
    const relatedEndpoints = Array.from(new Set(draft.endpoints));

    // Enrich missing routes / endpoints from PR code signals by keyword match
    if (relatedRoutes.length === 0) {
      const matchedRoutes = matchCodeRoutesForFeature(draft.title, draft.rawText, codeSignals.routes);
      pushUnique(relatedRoutes, matchedRoutes);
    }
    if (relatedEndpoints.length === 0) {
      const matchedEndpoints = matchCodeEndpointsForFeature(
        draft.title,
        draft.rawText,
        codeSignals.allEndpoints,
      );
      pushUnique(relatedEndpoints, matchedEndpoints);
    }

    const userGoal =
      draft.userGoal ||
      draft.acceptanceCriteria[0] ||
      `Deliver ${draft.title} cleanly across ${relatedRoutes[0] ?? 'the affected workflow'}.`;

    const priority = inferFeaturePriority(draft.title, draft.rawText, run);

    return {
      id: `prd-feat-${idx + 1}-${shortHash(`${draft.title}|${relatedRoutes.join(',')}`)}`,
      title: draft.title,
      userGoal,
      acceptanceCriteria:
        draft.acceptanceCriteria.length > 0
          ? draft.acceptanceCriteria
          : [`Verify "${draft.title}" loads cleanly and satisfies the expected user flow`],
      edgeCases: draft.edgeCases,
      relatedRoutes,
      relatedEndpoints,
      priority,
    };
  });

  const summaryParts = [docTitle, introLines.slice(0, 2).join(' ')].filter(Boolean);
  const productSummary = summaryParts.length > 0 ? truncateText(summaryParts.join(' — '), 260) : '';

  return { productSummary, features };
}

function extractRoutesAndEndpoints(text: string): {
  routes: string[];
  endpoints: string[];
} {
  const endpoints: string[] = [];
  const routes: string[] = [];
  if (!text) return { routes, endpoints };

  // 1. Extract explicit HTTP-method API endpoints first and mask them out
  const endpointRegex =
    /\b(GET|POST|PUT|PATCH|DELETE)\s+`?(\/[a-zA-Z0-9._:{}-]+(?:\/[a-zA-Z0-9._:{}-]+)*)`?/gi;

  const maskedText = text.replace(endpointRegex, (fullMatch, rawMethod: string, rawPath: string) => {
    const cleanPath = stripTrailingPunctuation(rawPath);
    if (cleanPath.startsWith('/')) {
      const formatted = `${rawMethod.toUpperCase()} ${cleanPath}`;
      if (!endpoints.includes(formatted)) {
        endpoints.push(formatted);
      }
    }
    return ' '.repeat(fullMatch.length);
  });

  // 2. Mask out full http(s)://... URLs (extracting localhost path if present, ignoring external domains)
  const withoutUrls = maskedText.replace(/https?:\/\/[^\s`'"<>)\]]+/gi, (urlStr) => {
    try {
      const parsed = new URL(stripTrailingPunctuation(urlStr));
      if (
        (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1') &&
        parsed.pathname &&
        parsed.pathname !== '/'
      ) {
        const clean = normalizeRoutePath(parsed.pathname);
        if (clean.startsWith('/api')) {
          pushUnique(endpoints, [`GET ${clean}`]);
        } else if (!FILE_EXT_RE.test(clean)) {
          pushUnique(routes, [clean]);
        }
      }
    } catch {
      // ignore malformed URL
    }
    return ' ';
  });

  // 3. Extract UI routes and bare /api/... paths (preserving arrow/comma-chained flows like /checkout->/confirmation->/receipt)
  const routeRegex =
    /(?:^|[\s`'"(\[:=,;|→➜⇒]|->)(\/[a-zA-Z][a-zA-Z0-9._:-]*(?:\/[a-zA-Z0-9._:{}-]+)*)/g;
  let match: RegExpExecArray | null;
  while ((match = routeRegex.exec(withoutUrls)) !== null) {
    const rawCandidate = stripTrailingPunctuation(match[1] ?? '');
    if (!rawCandidate || rawCandidate === '/') continue;
    if (FILE_EXT_RE.test(rawCandidate)) continue;

    const firstSeg = rawCandidate.split('/').filter(Boolean)[0]?.toLowerCase() ?? '';
    if (!firstSeg || NON_ROUTE_PREFIXES.has(firstSeg)) continue;

    const normalized = normalizeRoutePath(rawCandidate);
    if (firstSeg === 'api' || firstSeg === 'graphql') {
      const alreadyHasMethod = endpoints.some((ep) => ep.endsWith(` ${normalized}`));
      if (!alreadyHasMethod) {
        pushUnique(endpoints, [`GET ${normalized}`]);
      }
      continue;
    }

    pushUnique(routes, [normalized]);
  }

  return { routes, endpoints };
}

// ============================================================================
// Inferred Features Synthesis from Run Units & Findings
// ============================================================================

function synthesizeInferredFeatures(
  run: ReviewRun,
  codeSignals: CodeSignalContext,
): StandardizedPrdFeature[] {
  const units = (run.units ?? []).filter((u) => u.riskTier !== 'noise');
  if (units.length === 0) {
    return [];
  }

  const findingsByUnit = new Map<string, Finding[]>();
  for (const finding of run.findings ?? []) {
    const list = findingsByUnit.get(finding.unitId) ?? [];
    list.push(finding);
    findingsByUnit.set(finding.unitId, list);
  }

  // Group units by meaningful cluster (or unit name when cluster is generic)
  const groups = new Map<string, AngularUnit[]>();
  for (const unit of units) {
    const cluster = (unit.featureCluster || '').trim().toLowerCase();
    const key = cluster && !GENERIC_CLUSTERS.has(cluster) ? cluster : unit.name;
    const list = groups.get(key) ?? [];
    list.push(unit);
    groups.set(key, list);
  }

  const sortedGroups = Array.from(groups.entries()).sort((a, b) => {
    const maxA = Math.max(...a[1].map((u) => u.riskScore ?? 0));
    const maxB = Math.max(...b[1].map((u) => u.riskScore ?? 0));
    return maxB - maxA;
  });

  const features: StandardizedPrdFeature[] = [];

  for (const [groupKey, groupUnits] of sortedGroups.slice(0, 5)) {
    const groupFindings = groupUnits.flatMap((u) => findingsByUnit.get(u.id) ?? []);
    const relatedRoutes: string[] = [];
    const relatedEndpoints: string[] = [];
    const acceptanceCriteria: string[] = [];
    const edgeCases: string[] = [];

    for (const unit of groupUnits) {
      const unitEndpoints = codeSignals.endpointsByUnit.get(unit.id) ?? [];
      pushUnique(relatedEndpoints, unitEndpoints);

      const unitInputs = codeSignals.inputsByUnit.get(unit.id) ?? [];
      const unitButtons = codeSignals.buttonsByUnit.get(unit.id) ?? [];
      const unitHeadings = codeSignals.headingsByUnit.get(unit.id) ?? [];

      if (unitHeadings.length > 0) {
        pushUnique(acceptanceCriteria, [
          `Render "${unitHeadings[0]}" heading and content in ${unit.name} without layout breaks`,
        ]);
      }
      if (unitInputs.length > 0) {
        pushUnique(acceptanceCriteria, [
          `Accept valid input in ${unitInputs.slice(0, 2).map((i) => i.label).join(', ')} (${unit.name})`,
        ]);
      }
      if (unitButtons.length > 0) {
        pushUnique(acceptanceCriteria, [
          `Trigger "${unitButtons[0].label}" action in ${unit.name} with zero runtime errors`,
        ]);
      }
      if (unitEndpoints.length > 0) {
        pushUnique(acceptanceCriteria, [
          `Complete API request ${unitEndpoints[0]} with HTTP < 500 and valid state update`,
        ]);
      }
    }

    const groupFilePaths = new Set(
      groupUnits.flatMap((u) => (u.files ?? []).map((f) => f.path)),
    );
    const directRoutes = codeSignals.routes
      .filter((r) => groupFilePaths.has(r.filePath))
      .map((r) => normalizeRoutePath(r.path));
    pushUnique(relatedRoutes, directRoutes);

    if (relatedRoutes.length === 0) {
      const matchedRoutes = matchCodeRoutesForFeature(
        groupKey,
        groupUnits.map((u) => `${u.name} ${u.featureCluster} ${u.basePath}`).join(' '),
        codeSignals.routes,
      );
      pushUnique(relatedRoutes, matchedRoutes);
    }
    if (relatedRoutes.length === 0 && codeSignals.routes.length > 0) {
      relatedRoutes.push(codeSignals.routes[0].path);
    }

    if (acceptanceCriteria.length === 0) {
      acceptanceCriteria.push(
        `Navigate to ${relatedRoutes[0] ?? '/'} and verify ${groupUnits[0].name} renders cleanly with zero console or page errors`,
      );
    }

    for (const finding of groupFindings.slice(0, 3)) {
      pushUnique(edgeCases, [
        `Guard against ${finding.severity} risk (${finding.ruleId}): ${finding.title}`,
      ]);
    }
    if (
      relatedRoutes.some((r) => AUTH_GUARD_RE.test(r)) ||
      groupUnits.some((u) => u.kind === 'routing-auth')
    ) {
      pushUnique(edgeCases, [
        'Unauthorized / unauthenticated access to protected route returns 403 or redirects cleanly to login without uncaught exceptions',
      ]);
    }
    if (edgeCases.length === 0) {
      edgeCases.push(
        `Handle empty or invalid input/data states on ${relatedRoutes[0] ?? groupKey} without throwing unhandled exceptions`,
      );
    }

    const highestRisk = groupUnits.reduce((best, u) =>
      riskTierRank(u.riskTier) > riskTierRank(best) ? u.riskTier : best,
    groupUnits[0].riskTier);

    const priority: StandardizedPrdFeature['priority'] =
      highestRisk === 'critical' || SENSITIVE_FEATURE_RE.test(groupKey)
        ? 'p0'
        : highestRisk === 'high'
          ? 'p1'
          : 'p2';

    const title = formatFeatureTitle(groupKey, groupUnits[0]);
    const userGoal = `Verify PR changes in ${title} (${groupUnits.map((u) => u.name).slice(0, 2).join(', ')}) deliver expected business behavior safely.`;

    features.push({
      id: `prd-inferred-${features.length + 1}-${shortHash(`${groupKey}|${relatedRoutes.join(',')}`)}`,
      title,
      userGoal,
      acceptanceCriteria: acceptanceCriteria.slice(0, 5),
      edgeCases: edgeCases.slice(0, 4),
      relatedRoutes: relatedRoutes.slice(0, 8),
      relatedEndpoints: relatedEndpoints.slice(0, 4),
      priority,
    });
  }

  return features;
}

function buildFallbackPrFeature(
  run: ReviewRun,
  codeSignals: CodeSignalContext,
): StandardizedPrdFeature {
  const title = run.pr?.title?.trim() || `${run.repoName} PR Verification`;
  const primaryRoute = codeSignals.routes[0]?.path ?? '/';
  return {
    id: `prd-inferred-1-${shortHash(run.id)}`,
    title,
    userGoal: `Verify "${title}" operates cleanly across affected routes with zero runtime regressions.`,
    acceptanceCriteria: [
      `Primary route ${primaryRoute} loads cleanly with visible main content`,
      'Interactive controls complete without console errors, uncaught exceptions, or HTTP 5xx failures',
    ],
    edgeCases: [
      'Handle empty state or invalid requests gracefully without breaking the UI',
    ],
    relatedRoutes: [primaryRoute],
    relatedEndpoints: codeSignals.allEndpoints.slice(0, 3),
    priority: 'p1',
  };
}

// ============================================================================
// Optional AI Enrichment with Guaranteed Deterministic Fallback
// ============================================================================

async function enrichPrdWithAiFallback(
  run: ReviewRun,
  deterministic: StandardizedPrd,
  provider: 'claude-cli' | 'codex-cli',
  db?: PrismDatabase,
): Promise<StandardizedPrd> {
  try {
    const systemPrompt = [
      'You are a Principal QA & Product Architect standardizing a PR PRD into structured testable features.',
      'Return ONLY valid JSON matching the exact provided JSON Schema.',
      'Preserve concrete routes (/foo/bar), API endpoints (METHOD /api/...), and language clarity.',
      'Separate happy-path acceptanceCriteria from negative/auth/boundary edgeCases.',
    ].join('\n');

    const unitSummary = (run.units ?? [])
      .slice(0, 8)
      .map((u) => `- ${u.name} [${u.featureCluster}, risk=${u.riskTier}]: ${u.files.map((f) => f.path).slice(0, 3).join(', ')}`)
      .join('\n');

    const userPrompt = [
      `PR Title: ${run.pr?.title ?? run.repoName}`,
      `Repository: ${run.repoName}`,
      '',
      'Changed Code Units:',
      unitSummary || '(none)',
      '',
      'Deterministic Baseline PRD JSON:',
      JSON.stringify({
        productSummary: deterministic.productSummary,
        features: deterministic.features,
      }),
      ...(deterministic.rawPrdMarkdown
        ? ['', 'Raw PRD Markdown:', deterministic.rawPrdMarkdown.slice(0, 10_000)]
        : []),
    ].join('\n');

    // Honor AI Budget Guard BEFORE spawning AI CLI subprocess when `db` is provided
    const budgetStatus = db?.getAiBudgetStatus();
    const budgetSettings = budgetStatus?.settings;
    const leanCliFlags = budgetSettings ? budgetSettings.optimizations.leanCliFlags : true;
    const modelForProvider = resolveAiModel(
      provider, provider === 'claude-cli' ? run.claudeModel : run.codexModel, budgetSettings
    );

    if (budgetStatus && budgetSettings) {
      const harnessTok =
        provider === 'claude-cli'
          ? BASE_CLI_HARNESS_TOKENS_CLAUDE
          : BASE_CLI_HARNESS_TOKENS_CODEX;
      const unleanOverhead = leanCliFlags
        ? 0
        : provider === 'claude-cli'
          ? LEAN_CLI_OVERHEAD_SAVED_TOKENS_CLAUDE
          : LEAN_CLI_OVERHEAD_SAVED_TOKENS_CODEX;
      const estIn =
        estimateTokensFromText(systemPrompt) +
        estimateTokensFromText(userPrompt) +
        harnessTok +
        unleanOverhead;
      const estOut = 900;
      const estCost = calculateCostUsd(
        provider,
        modelForProvider,
        estIn,
        estOut,
        0,
        budgetSettings,
      );
      const guard = evaluateBudgetGuard(budgetStatus, estCost, estIn + estOut, provider);
      if (guard.wouldBlock) {
        return deterministic;
      }
    }

    const callOpts = {
      repoPath: run.repoPath || process.cwd(),
      systemPrompt,
      userPrompt,
      schema: STANDARDIZED_PRD_AI_SCHEMA,
      effort: 'low' as const,
      leanCliFlags,
      timeoutMs: AI_ENRICH_TIMEOUT_MS,
      ...(modelForProvider ? { model: modelForProvider } : {}),
    };

    const result =
      provider === 'codex-cli'
        ? await runCodexStructured<AiPrdPayload>(callOpts)
        : await runClaudeStructured<AiPrdPayload>(callOpts);

    if (db && budgetSettings && result?.usage) {
      const rates = resolveModelRates(
        provider,
        result.usage.model ?? modelForProvider,
        budgetSettings,
      );
      const callCacheWrite = result.usage.cacheWriteTokens ?? 0;
      const costUsd =
        typeof result.usage.costUsd === 'number' && Number.isFinite(result.usage.costUsd)
          ? Number(result.usage.costUsd.toFixed(6))
          : calculateCostUsd(
              provider,
              result.usage.model ?? modelForProvider,
              result.usage.inputTokens,
              result.usage.outputTokens,
              result.usage.cacheReadTokens,
              budgetSettings,
              callCacheWrite,
            );
      const savedTok = leanCliFlags
        ? provider === 'claude-cli'
          ? LEAN_CLI_OVERHEAD_SAVED_TOKENS_CLAUDE
          : LEAN_CLI_OVERHEAD_SAVED_TOKENS_CODEX
        : 0;
      const savedCostUsd = calculateCostUsd(
        provider,
        rates.modelLabel,
        savedTok,
        0,
        0,
        budgetSettings,
      );
      db.recordAiUsage({
        id: `usage-prd-${randomBytes(6).toString('hex')}`,
        runId: run.id,
        batchId: 'prd-intent-planner',
        repoName: run.repoName || run.repoPath.split(/[/\\]/).filter(Boolean).pop() || 'repo',
        provider,
        model: rates.modelLabel,
        inputTokens: result.usage.inputTokens + callCacheWrite,
        outputTokens: result.usage.outputTokens,
        cacheReadTokens: result.usage.cacheReadTokens,
        savedInputTokens: savedTok,
        costUsd,
        savedCostUsd,
        cached: false,
        createdAt: new Date().toISOString(),
      });
    }

    const validated = sanitizeAiPrdPayload(result?.data, deterministic);
    if (!validated) {
      return deterministic;
    }

    return {
      ...deterministic,
      generatedAt: new Date().toISOString(),
      providerUsed: provider,
      productSummary: validated.productSummary,
      features: validated.features,
    };
  } catch {
    return deterministic;
  }
}

function sanitizeAiPrdPayload(
  raw: unknown,
  fallback: StandardizedPrd,
): { productSummary: string; features: StandardizedPrdFeature[] } | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  if (!Array.isArray(obj.features) || obj.features.length === 0) {
    return null;
  }

  const sanitizedFeatures: StandardizedPrdFeature[] = [];
  for (let i = 0; i < obj.features.length; i++) {
    const item = obj.features[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const f = item as Record<string, unknown>;
    const title = typeof f.title === 'string' ? f.title.trim() : '';
    if (!title) continue;

    const fallbackMatch = fallback.features[i];
    const priority: StandardizedPrdFeature['priority'] =
      f.priority === 'p0' || f.priority === 'p1' || f.priority === 'p2'
        ? f.priority
        : fallbackMatch?.priority ?? 'p1';

    const acceptanceCriteria = toCleanStringArray(f.acceptanceCriteria);
    const edgeCases = toCleanStringArray(f.edgeCases);
    const relatedRoutes = toCleanStringArray(f.relatedRoutes).map(normalizeRoutePath);
    const relatedEndpoints = toCleanStringArray(f.relatedEndpoints);

    sanitizedFeatures.push({
      id:
        typeof f.id === 'string' && f.id.trim()
          ? f.id.trim()
          : `prd-ai-${i + 1}-${shortHash(title)}`,
      title,
      userGoal:
        typeof f.userGoal === 'string' && f.userGoal.trim()
          ? f.userGoal.trim()
          : fallbackMatch?.userGoal ?? `Deliver ${title} reliably.`,
      acceptanceCriteria:
        acceptanceCriteria.length > 0
          ? acceptanceCriteria
          : fallbackMatch?.acceptanceCriteria ?? [`Verify ${title} happy path`],
      edgeCases: edgeCases.length > 0 ? edgeCases : fallbackMatch?.edgeCases ?? [],
      relatedRoutes:
        relatedRoutes.length > 0
          ? Array.from(new Set(relatedRoutes))
          : fallbackMatch?.relatedRoutes ?? [],
      relatedEndpoints:
        relatedEndpoints.length > 0
          ? Array.from(new Set(relatedEndpoints))
          : fallbackMatch?.relatedEndpoints ?? [],
      priority,
    });
  }

  if (sanitizedFeatures.length === 0) {
    return null;
  }

  const productSummary =
    typeof obj.productSummary === 'string' && obj.productSummary.trim()
      ? obj.productSummary.trim()
      : fallback.productSummary;

  return {
    productSummary,
    features: sanitizedFeatures,
  };
}

// ============================================================================
// Business-Flow & Edge/Auth-Guard PrTestCase Generation
// ============================================================================

function buildPrdIntentTestCases(params: {
  run: ReviewRun;
  plan: PrTestPlan;
  prd: StandardizedPrd;
  codeSignals: CodeSignalContext;
}): PrTestCase[] {
  const { run, plan, prd, codeSignals } = params;
  const cases: PrTestCase[] = [];

  const sortedFeatures = [...prd.features].sort(
    (a, b) => priorityRank(b.priority) - priorityRank(a.priority),
  );

  const topFeatures = sortedFeatures.slice(0, MAX_PRD_FLOW_FEATURES);
  topFeatures.forEach((feature, idx) => {
    cases.push(
      buildBusinessFlowTestCase({
        index: idx + 1,
        feature,
        run,
        plan,
        codeSignals,
      }),
    );
  });

  // Edge-case / Auth-guard test cases for sensitive or edge-case-rich features
  const edgeCandidates = sortedFeatures
    .filter((f) => isSensitiveFeature(f) || f.edgeCases.length > 0)
    .sort((a, b) => {
      const sensDiff = Number(isSensitiveFeature(b)) - Number(isSensitiveFeature(a));
      if (sensDiff !== 0) return sensDiff;
      return priorityRank(b.priority) - priorityRank(a.priority);
    })
    .slice(0, MAX_PRD_EDGE_GUARD_CASES);

  edgeCandidates.forEach((feature, idx) => {
    cases.push(
      buildEdgeOrAuthGuardTestCase({
        index: idx + 1,
        feature,
        run,
        plan,
      }),
    );
  });

  return cases;
}

function buildBusinessFlowTestCase(params: {
  index: number;
  feature: StandardizedPrdFeature;
  run: ReviewRun;
  plan: PrTestPlan;
  codeSignals: CodeSignalContext;
}): PrTestCase {
  const { index, feature, run, plan, codeSignals } = params;
  const rawRoute =
    feature.relatedRoutes[0] ??
    matchCodeRoutesForFeature(feature.title, feature.userGoal, plan.detectedRoutes)[0] ??
    plan.detectedRoutes[0]?.path ??
    '/';
  const routeUrl = materializeRoutePath(rawRoute);
  const rootSelector = FRAMEWORK_ROOT_SELECTOR[plan.detectedFramework];
  const headingOrMainSelector = `h1, h2, ${rootSelector}`;

  const matchedUnit = findUnitForFeature(run, feature, routeUrl);
  const relatedFindingIds = collectFindingIdsForUnit(run, matchedUnit);
  const sourceFilePath =
    matchedUnit?.files[0]?.path ??
    plan.detectedRoutes.find((r) => materializeRoutePath(r.path) === routeUrl)?.filePath ??
    'prd-specification.md';

  const unitInputs = matchedUnit ? codeSignals.inputsByUnit.get(matchedUnit.id) ?? [] : [];
  const unitButtons = matchedUnit ? codeSignals.buttonsByUnit.get(matchedUnit.id) ?? [] : [];

  const title = `PRD business flow: ${feature.title}`;
  const description = [
    `End-to-end business flow for "${feature.title}" (${feature.priority.toUpperCase()}).`,
    `Goal: ${feature.userGoal}`,
    feature.relatedEndpoints.length > 0
      ? `Endpoints: ${feature.relatedEndpoints.slice(0, 3).join(', ')}.`
      : '',
  ]
    .filter(Boolean)
    .join(' ');

  const steps: PrTestCaseStep[] = [
    {
      action: 'goto',
      value: routeUrl,
      label: `Navigate to ${routeUrl} for "${feature.title}"`,
    },
    {
      action: 'wait',
      value: 'networkidle',
      label: 'Wait for page hydration and initial data loading',
    },
    {
      action: 'assert',
      selector: headingOrMainSelector,
      label: `Assert primary heading or main workspace container is visible on ${routeUrl}`,
    },
  ];

  const assertions: PrTestCaseAssertion[] = [
    {
      kind: 'url-matches',
      expected: routeUrl,
      description: `Route ${routeUrl} loads cleanly for "${feature.title}"`,
    },
    {
      kind: 'visible',
      target: headingOrMainSelector,
      description: `Heading / main container is visible for "${feature.title}"`,
    },
  ];

  // Preserve ALL non-auth follow-up routes in multi-route journeys (e.g. /checkout -> /confirmation -> /receipt)
  const followUpRoutes: string[] = [];
  const seenFlowRoutes = new Set<string>([routeUrl]);
  for (const candidate of feature.relatedRoutes.slice(1)) {
    if (AUTH_GUARD_RE.test(candidate)) continue;
    const materialized = materializeRoutePath(candidate);
    if (!materialized || seenFlowRoutes.has(materialized)) continue;
    seenFlowRoutes.add(materialized);
    followUpRoutes.push(materialized);
    if (followUpRoutes.length >= 8) break;
  }
  const hasSecondaryRoute = followUpRoutes.length > 0;

  const interactionPlaywrightLines: string[] = [];
  let usedInput = false;
  let usedButton = false;
  let varCounter = 0;

  for (const criterion of feature.acceptanceCriteria.slice(0, 3)) {
    const wantsInput =
      /(?:\benter\b|\bfill\b|\btype\b|\binput\b|\bsearch\b|\bemail\b|\bcoupon\b|\bform\b|nhập|điền|tìm\s+kiếm|mã\s+giảm\s+giá)/iu.test(
        criterion,
      );
    const wantsClick =
      /(?:\bclick\b|\bsubmit\b|\bpress\b|\bcheckout\b|\bpay\b|\bsave\b|\bcreate\b|\bconfirm\b|\bapply\b|\bupdate\b|bấm|nhấn|thanh\s+toán|xác\s+nhận|lưu|tạo|áp\s+dụng|cập\s+nhật)/iu.test(
        criterion,
      );

    if (wantsInput && !usedInput && unitInputs.length > 0) {
      usedInput = true;
      const input = unitInputs[0];
      varCounter += 1;
      steps.push({
        action: 'fill',
        selector: input.selector,
        value: input.sampleValue,
        label: `Verify AC: ${truncateText(criterion, 110)}`,
      });
      if (hasSecondaryRoute) {
        // In multi-route flows, assert page-1 element BEFORE navigating to page 2
        steps.push({
          action: 'assert',
          selector: input.selector,
          label: `Assert input ${input.selector} visible on ${routeUrl} before navigating to follow-up route`,
        });
      } else {
        assertions.push({
          kind: 'selector-exists',
          target: input.selector,
          description: `Input ${input.selector} accepts data for AC: ${truncateText(criterion, 90)}`,
        });
      }
      interactionPlaywrightLines.push(
        `  // AC: ${sanitizeSingleLine(criterion)}`,
        `  const flowEl${varCounter} = page.locator('${escapeSingleQuoted(input.selector)}').first();`,
        `  await expect(flowEl${varCounter}).toBeVisible();`,
        `  await flowEl${varCounter}.fill('${escapeSingleQuoted(input.sampleValue)}');`,
      );
    } else if (wantsClick && !usedButton && unitButtons.length > 0) {
      usedButton = true;
      const btn = unitButtons[0];
      varCounter += 1;
      if (hasSecondaryRoute) {
        // Assert page-1 action button is visible BEFORE clicking & navigating away to page 2
        steps.push({
          action: 'assert',
          selector: btn.selector,
          label: `Assert action control ${btn.selector} visible on ${routeUrl} before navigating to follow-up route`,
        });
      }
      steps.push({
        action: 'click',
        selector: btn.selector,
        label: `Verify AC: ${truncateText(criterion, 110)}`,
      });
      if (!hasSecondaryRoute) {
        assertions.push({
          kind: 'visible',
          target: btn.selector,
          description: `Action control ${btn.selector} responds cleanly for AC: ${truncateText(criterion, 90)}`,
        });
      }
      interactionPlaywrightLines.push(
        `  // AC: ${sanitizeSingleLine(criterion)}`,
        `  const flowEl${varCounter} = page.locator('${escapeSingleQuoted(btn.selector)}').first();`,
        `  await expect(flowEl${varCounter}).toBeVisible();`,
        `  await flowEl${varCounter}.click();`,
        `  await page.waitForLoadState('networkidle').catch(() => {});`,
      );
    } else {
      steps.push({
        action: 'assert',
        selector: rootSelector,
        label: `Verify AC: ${truncateText(criterion, 110)}`,
      });
      interactionPlaywrightLines.push(
        `  // AC: ${sanitizeSingleLine(criterion)}`,
        `  await expect(page.locator('${escapeSingleQuoted(rootSelector)}').first()).toBeVisible();`,
      );
    }
  }

  // Follow every secondary/trailing route in multi-step journeys (e.g. /checkout -> /confirmation -> /receipt)
  if (followUpRoutes.length > 0) {
    for (const nextUrl of followUpRoutes) {
      steps.push({
        action: 'goto',
        value: nextUrl,
        label: `Verify follow-up flow route ${nextUrl}`,
      });
      steps.push({
        action: 'wait',
        value: 'networkidle',
        label: `Wait for ${nextUrl} to settle`,
      });
      steps.push({
        action: 'assert',
        selector: rootSelector,
        label: `Assert workspace container is visible on ${nextUrl}`,
      });
      interactionPlaywrightLines.push(
        `  await page.goto(\`\${baseUrl}${escapeTemplateLiteral(nextUrl)}\`, { waitUntil: 'domcontentloaded' });`,
        `  await page.waitForLoadState('networkidle').catch(() => {});`,
        `  await expect(page.locator('${escapeSingleQuoted(rootSelector)}').first()).toBeVisible();`,
      );
    }
    // Align trailing url-matches assertion with the final navigated route so multi-route flows
    // don't false-fail by checking the initial route after transitioning through all follow-up routes.
    const finalRouteUrl = followUpRoutes[followUpRoutes.length - 1];
    const urlAssertion = assertions.find((a) => a.kind === 'url-matches');
    if (urlAssertion) {
      urlAssertion.expected = finalRouteUrl;
      urlAssertion.description = `Follow-up route ${finalRouteUrl} loads cleanly for "${feature.title}"`;
    }
  }

  steps.push({
    action: 'assert',
    label: 'Assert zero console errors, uncaught page errors, and HTTP 5xx server failures',
  });

  assertions.push(
    {
      kind: 'no-console-error',
      description: `Zero console.error logs during "${feature.title}" flow`,
    },
    {
      kind: 'no-page-error',
      description: `Zero uncaught page errors during "${feature.title}" flow`,
    },
    {
      kind: 'no-5xx',
      target: feature.relatedEndpoints[0] ?? '/api/',
      expected: '< 500',
      description: `Zero HTTP 5xx failures across "${feature.title}" API calls`,
    },
  );

  const playwrightCode = [
    `test('${escapeSingleQuoted(title)}', async ({ page }) => {`,
    `  // Feature [${feature.priority.toUpperCase()}]: ${sanitizeSingleLine(feature.userGoal)}`,
    `  const baseUrl = process.env.PRISM_BASE_URL ?? '${escapeSingleQuoted(plan.baseUrl)}';`,
    `  const consoleErrors: string[] = [];`,
    `  const pageErrors: string[] = [];`,
    `  const serverErrors: string[] = [];`,
    ``,
    `  page.on('console', (msg) => {`,
    `    if (msg.type() === 'error') consoleErrors.push(msg.text());`,
    `  });`,
    `  page.on('pageerror', (err) => pageErrors.push(err.message));`,
    `  page.on('response', (res) => {`,
    `    if (res.status() >= 500) serverErrors.push(\`\${res.status()} \${res.request().method()} \${res.url()}\`);`,
    `  });`,
    ``,
    `  const response = await page.goto(\`\${baseUrl}${escapeTemplateLiteral(routeUrl)}\`, { waitUntil: 'domcontentloaded' });`,
    `  await page.waitForLoadState('networkidle').catch(() => {});`,
    `  expect(response?.status() ?? 200).toBeLessThan(500);`,
    `  await expect(page.locator('${escapeSingleQuoted(headingOrMainSelector)}').first()).toBeVisible();`,
    ...interactionPlaywrightLines,
    ``,
    `  expect(serverErrors, 'Expected zero HTTP 5xx API failures').toEqual([]);`,
    `  expect(consoleErrors, 'Expected zero console.error logs').toEqual([]);`,
    `  expect(pageErrors, 'Expected zero uncaught runtime page errors').toEqual([]);`,
    `});`,
  ].join('\n');

  return {
    id: `tc-prd-flow-${index}-${shortHash(`${feature.id}|${routeUrl}`)}`,
    title,
    description,
    category: 'component-interaction',
    priority: feature.priority === 'p0' ? 'critical' : feature.priority === 'p1' ? 'high' : 'medium',
    routePath: routeUrl,
    ...(matchedUnit ? { sourceUnitId: matchedUnit.id } : {}),
    sourceFilePath,
    relatedFindingIds,
    steps,
    assertions,
    playwrightCode,
  };
}

function buildEdgeOrAuthGuardTestCase(params: {
  index: number;
  feature: StandardizedPrdFeature;
  run: ReviewRun;
  plan: PrTestPlan;
}): PrTestCase {
  const { index, feature, run, plan } = params;
  const isAuthSensitive =
    AUTH_GUARD_RE.test(
      `${feature.title} ${feature.userGoal} ${feature.edgeCases.join(' ')} ${feature.relatedRoutes.join(' ')}`,
    );

  const edgeMentionedRoute = feature.edgeCases
    .map((e) => e.match(/\/[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_:-]+)*/)?.[0])
    .find((r): r is string => Boolean(r));
  const authRelatedRoute = isAuthSensitive
    ? feature.relatedRoutes.find((r) => AUTH_GUARD_RE.test(r)) ??
      (edgeMentionedRoute && AUTH_GUARD_RE.test(edgeMentionedRoute) ? edgeMentionedRoute : undefined) ??
      plan.detectedRoutes.find((r) => AUTH_GUARD_RE.test(r.path))?.path
    : undefined;

  const rawRoute =
    authRelatedRoute ??
    edgeMentionedRoute ??
    feature.relatedRoutes[0] ??
    matchCodeRoutesForFeature(feature.title, feature.userGoal, plan.detectedRoutes)[0] ??
    plan.detectedRoutes[0]?.path ??
    '/';
  const routeUrl = materializeRoutePath(rawRoute);
  const rootSelector = FRAMEWORK_ROOT_SELECTOR[plan.detectedFramework];
  const matchedUnit = findUnitForFeature(run, feature, routeUrl);
  const relatedFindingIds = collectFindingIdsForUnit(run, matchedUnit);
  const sourceFilePath = matchedUnit?.files[0]?.path ?? 'prd-specification.md';

  const topEdges =
    feature.edgeCases.length > 0
      ? feature.edgeCases.slice(0, 3)
      : [
          isAuthSensitive
            ? 'Unauthenticated or unauthorized access is cleanly blocked (401/403 or login redirect) without crashing the app'
            : 'Empty / invalid boundary state renders a clear UI message without HTTP 5xx or uncaught exceptions',
        ];

  const title = isAuthSensitive
    ? `PRD auth guard & edge check: ${feature.title} enforces access & boundary safety`
    : `PRD edge case guard: ${feature.title} handles error & empty states cleanly`;

  const description = [
    `${isAuthSensitive ? 'Auth-guard and negative edge-case' : 'Edge-case and boundary'} verification for "${feature.title}" on "${routeUrl}".`,
    `Covered cases: ${topEdges.join('; ')}.`,
  ].join(' ');

  const steps: PrTestCaseStep[] = [
    {
      action: 'goto',
      value: routeUrl,
      label: isAuthSensitive
        ? `Navigate to protected route ${routeUrl} to verify auth/role guard behavior`
        : `Navigate to ${routeUrl} to verify boundary and error handling`,
    },
    {
      action: 'wait',
      value: 'networkidle',
      label: 'Wait for guard redirect, validation feedback, or fallback state to settle',
    },
    {
      action: 'assert',
      selector: rootSelector,
      label: 'Assert UI renders a valid view, login redirect, or error boundary (no blank crash screen)',
    },
    {
      action: 'assert',
      label: `Verify edge cases (${truncateText(topEdges[0], 95)}) with zero HTTP 5xx & zero uncaught page errors`,
    },
  ];

  const assertions: PrTestCaseAssertion[] = [
    {
      kind: 'visible',
      target: rootSelector,
      description: 'Application renders a healthy view or guard screen without crashing',
    },
    {
      kind: 'no-5xx',
      target: feature.relatedEndpoints[0] ?? '/api/',
      expected: '< 500',
      description: 'Boundary / unauthorized requests never trigger HTTP 5xx server crashes',
    },
    {
      kind: 'no-page-error',
      description: 'Zero uncaught runtime page errors during edge/guard handling',
    },
    ...(!isAuthSensitive
      ? [
          {
            kind: 'no-console-error' as const,
            description: 'Zero console.error logs during empty/invalid state rendering',
          },
        ]
      : []),
  ];

  const edgeComments = topEdges.map((edge) => `  // Edge case: ${sanitizeSingleLine(edge)}`);

  const playwrightCode = [
    `test('${escapeSingleQuoted(title)}', async ({ page }) => {`,
    ...edgeComments,
    `  const baseUrl = process.env.PRISM_BASE_URL ?? '${escapeSingleQuoted(plan.baseUrl)}';`,
    `  const pageErrors: string[] = [];`,
    `  const serverErrors: string[] = [];`,
    `  page.on('pageerror', (err) => pageErrors.push(err.message));`,
    `  page.on('response', (res) => {`,
    `    if (res.status() >= 500) serverErrors.push(\`\${res.status()} \${res.request().method()} \${res.url()}\`);`,
    `  });`,
    ``,
    `  const response = await page.goto(\`\${baseUrl}${escapeTemplateLiteral(routeUrl)}\`, { waitUntil: 'domcontentloaded' });`,
    `  await page.waitForLoadState('networkidle').catch(() => {});`,
    `  expect(response?.status() ?? 200).toBeLessThan(500);`,
    `  await expect(page.locator('${escapeSingleQuoted(rootSelector)}').first()).toBeVisible();`,
    `  await expect(page.locator('body')).not.toBeEmpty();`,
    ``,
    `  expect(serverErrors, 'Expected zero HTTP 5xx responses on guard/edge flow').toEqual([]);`,
    `  expect(pageErrors, 'Expected zero uncaught runtime errors on guard/edge flow').toEqual([]);`,
    `});`,
  ].join('\n');

  return {
    id: `tc-prd-${isAuthSensitive ? 'auth-guard' : 'edge'}-${index}-${shortHash(`${feature.id}|edge|${routeUrl}`)}`,
    title,
    description,
    category: isAuthSensitive ? 'route-smoke' : 'component-interaction',
    priority: isAuthSensitive || feature.priority === 'p0' ? 'critical' : 'high',
    routePath: routeUrl,
    ...(matchedUnit ? { sourceUnitId: matchedUnit.id } : {}),
    sourceFilePath,
    relatedFindingIds,
    steps,
    assertions,
    playwrightCode,
  };
}

// ============================================================================
// Full Playwright Spec Assembly
// ============================================================================

function buildIntentFullPlaywrightSpec(params: {
  run: ReviewRun;
  baseUrl: string;
  framework: DetectedFramework;
  detectedRoutes: DetectedPrRoute[];
  testCases: PrTestCase[];
  standardizedPrd: StandardizedPrd;
  regressionCaseCount: number;
}): string {
  const {
    run,
    baseUrl,
    framework,
    detectedRoutes,
    testCases,
    standardizedPrd,
    regressionCaseCount,
  } = params;

  const prTitle = run.pr?.title || run.repoName || 'PR Intent Verification';
  const describeName = `PrismReview Intent & Regression Verification — ${prTitle}`;
  const routesSummary = detectedRoutes
    .slice(0, 8)
    .map((r) => r.path)
    .join(', ');

  const categoryCounts = testCases.reduce<Record<PrTestCaseCategory, number>>(
    (acc, tc) => {
      acc[tc.category] = (acc[tc.category] ?? 0) + 1;
      return acc;
    },
    {
      'route-smoke': 0,
      'component-interaction': 0,
      'api-contract': 0,
      'console-health': 0,
      'visual-check': 0,
    },
  );

  const indentedTests = testCases
    .map((tc) => {
      const tag = tc.id.startsWith('tc-regression-')
        ? 'REGRESSION-GUARD'
        : tc.id.startsWith('tc-prd-')
          ? 'PRD-INTENT'
          : tc.category.toUpperCase();
      const metaComment = `  // [${tag} | ${tc.priority}] Source: ${tc.sourceFilePath}`;
      const body = tc.playwrightCode
        .split('\n')
        .map((line) => (line.length > 0 ? `  ${line}` : ''))
        .join('\n');
      return `${metaComment}\n${body}`;
    })
    .join('\n\n');

  return [
    `/**`,
    ` * Auto-generated by PrismReview PRD Intent Planner & Regression Memory`,
    ` * Run ID: ${sanitizeJsDoc(run.id)}`,
    ` * PR: ${sanitizeJsDoc(prTitle)}`,
    ` * Framework: ${framework} | Default Base URL: ${sanitizeJsDoc(baseUrl)}`,
    ` * PRD: source=${standardizedPrd.source}, provider=${standardizedPrd.providerUsed}, features=${standardizedPrd.features.length}`,
    ` * Regression Guards Promoted: ${regressionCaseCount}`,
    ` * Detected Routes (${detectedRoutes.length}): ${sanitizeJsDoc(routesSummary || '/')}`,
    ` * Coverage: ${categoryCounts['route-smoke']} smoke, ${categoryCounts['component-interaction']} interaction, ${categoryCounts['api-contract']} api, ${categoryCounts['console-health']} console-health, ${categoryCounts['visual-check']} visual`,
    ` *`,
    ` * Run locally:`,
    ` *   PRISM_BASE_URL=${sanitizeJsDoc(baseUrl)} npx playwright test`,
    ` */`,
    `import { test, expect } from '@playwright/test';`,
    ``,
    `test.describe('${escapeSingleQuoted(describeName)}', () => {`,
    indentedTests,
    `});`,
    ``,
  ].join('\n');
}

// ============================================================================
// Code Signal Extraction & Matching Helpers
// ============================================================================

function collectCodeSignals(
  run: ReviewRun,
  preDetectedRoutes?: DetectedPrRoute[],
): CodeSignalContext {
  const routesMap = new Map<string, DetectedPrRoute>();
  for (const r of preDetectedRoutes ?? []) {
    routesMap.set(normalizeRoutePath(r.path), r);
  }

  const endpointsByUnit = new Map<string, string[]>();
  const allEndpoints: string[] = [];
  const inputsByUnit = new Map<
    string,
    Array<{ selector: string; label: string; sampleValue: string }>
  >();
  const buttonsByUnit = new Map<string, Array<{ selector: string; label: string }>>();
  const headingsByUnit = new Map<string, string[]>();

  for (const ep of run.fullstackReport?.endpoints ?? []) {
    const label = `${ep.method} ${normalizeRoutePath(ep.normalizedPath || ep.rawPath)}`;
    pushUnique(allEndpoints, [label]);
  }
  for (const call of run.fullstackReport?.frontendCalls ?? []) {
    const label = `${call.method} ${normalizeRoutePath(call.normalizedPath || call.rawPath)}`;
    pushUnique(allEndpoints, [label]);
  }

  for (const unit of run.units ?? []) {
    const unitEndpoints: string[] = [];
    const unitInputs: Array<{ selector: string; label: string; sampleValue: string }> = [];
    const unitButtons: Array<{ selector: string; label: string }> = [];
    const unitHeadings: string[] = [];

    for (const file of unit.files ?? []) {
      if (file.isBinary || file.status === 'deleted') continue;
      const text = getFileSourceText(file);
      if (!text) continue;

      // Routes in code
      const pathRe = /\bpath\s*:\s*['"`]([^'"`\n]+)['"`]/g;
      let pathMatch: RegExpExecArray | null;
      while ((pathMatch = pathRe.exec(text)) !== null) {
        const candidate = pathMatch[1]?.trim();
        if (!candidate || candidate === '**' || candidate.startsWith('/api/')) continue;
        const norm = normalizeRoutePath(candidate);
        if (!routesMap.has(norm)) {
          routesMap.set(norm, {
            path: norm,
            componentName: unit.name,
            filePath: file.path,
            changedInPr: true,
          });
        }
      }

      // API calls in code
      const httpRe =
        /\b(?:http|httpClient|axios|api)\.(get|post|put|patch|delete)\s*(?:<[^>]*>)?\s*\(\s*[`'"]([^`'"\n]+)[`'"]/gi;
      let httpMatch: RegExpExecArray | null;
      while ((httpMatch = httpRe.exec(text)) !== null) {
        const method = httpMatch[1].toUpperCase();
        const url = cleanCodeEndpoint(httpMatch[2]);
        if (url) {
          const entry = `${method} ${url}`;
          pushUnique(unitEndpoints, [entry]);
          pushUnique(allEndpoints, [entry]);
        }
      }

      const fetchRe = /\bfetch\s*\(\s*[`'"]([^`'"\n]*\/api\/[^`'"\n]*)[`'"]/gi;
      let fetchMatch: RegExpExecArray | null;
      while ((fetchMatch = fetchRe.exec(text)) !== null) {
        const url = cleanCodeEndpoint(fetchMatch[1]);
        if (url) {
          const entry = `GET ${url}`;
          pushUnique(unitEndpoints, [entry]);
          pushUnique(allEndpoints, [entry]);
        }
      }

      // Template controls (inputs, buttons, headings)
      if (/\.(html|tsx|jsx|vue)$/i.test(file.path) || file.role === 'component-html') {
        const headingRe = /<h[12]\b[^>]*>([^<{]{2,80})<\/h[12]>/gi;
        let hMatch: RegExpExecArray | null;
        while ((hMatch = headingRe.exec(text)) !== null) {
          const hText = hMatch[1].replace(/\s+/g, ' ').trim();
          if (hText) pushUnique(unitHeadings, [hText]);
        }

        const inputRe = /<(input|textarea)\b([^>]*)>/gi;
        let inMatch: RegExpExecArray | null;
        while ((inMatch = inputRe.exec(text)) !== null) {
          const attrs = inMatch[2] ?? '';
          if (/type\s*=\s*['"]hidden['"]/i.test(attrs)) continue;
          const testId = extractAttr(attrs, 'data-testid') || extractAttr(attrs, 'data-test');
          const name = extractAttr(attrs, 'name') || extractAttr(attrs, 'formControlName');
          const placeholder = extractAttr(attrs, 'placeholder');
          const inputType = extractAttr(attrs, 'type') || 'text';
          const selector = testId
            ? `[data-testid="${escapeAttr(testId)}"]`
            : name
              ? `${inMatch[1].toLowerCase()}[name="${escapeAttr(name)}"]`
              : placeholder
                ? `${inMatch[1].toLowerCase()}[placeholder="${escapeAttr(placeholder)}"]`
                : null;
          if (selector && !unitInputs.some((i) => i.selector === selector)) {
            const label = placeholder || name || testId || 'input field';
            unitInputs.push({
              selector,
              label,
              sampleValue: sampleValueForInput(label, inputType),
            });
          }
        }

        const buttonRe = /<button\b([^>]*)>([\s\S]*?)<\/button>/gi;
        let btnMatch: RegExpExecArray | null;
        while ((btnMatch = buttonRe.exec(text)) !== null) {
          const attrs = btnMatch[1] ?? '';
          const inner = (btnMatch[2] ?? '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
          const testId = extractAttr(attrs, 'data-testid') || extractAttr(attrs, 'data-test');
          const ariaLabel = extractAttr(attrs, 'aria-label');
          const selector = testId
            ? `[data-testid="${escapeAttr(testId)}"]`
            : ariaLabel
              ? `button[aria-label="${escapeAttr(ariaLabel)}"]`
              : null;
          if (selector && !unitButtons.some((b) => b.selector === selector)) {
            unitButtons.push({
              selector,
              label: inner || ariaLabel || testId || 'Submit',
            });
          }
        }
      }
    }

    if (unitEndpoints.length > 0) endpointsByUnit.set(unit.id, unitEndpoints);
    if (unitInputs.length > 0) inputsByUnit.set(unit.id, unitInputs);
    if (unitButtons.length > 0) buttonsByUnit.set(unit.id, unitButtons);
    if (unitHeadings.length > 0) headingsByUnit.set(unit.id, unitHeadings);
  }

  return {
    routes: Array.from(routesMap.values()),
    endpointsByUnit,
    allEndpoints,
    inputsByUnit,
    buttonsByUnit,
    headingsByUnit,
  };
}

function matchCodeRoutesForFeature(
  title: string,
  text: string,
  routes: DetectedPrRoute[],
): string[] {
  const tokens = extractKeywords(`${title} ${text}`);
  if (tokens.size === 0 || routes.length === 0) return [];

  const scored = routes
    .map((r) => {
      const routeTokens = extractKeywords(`${r.path} ${r.componentName ?? ''} ${r.filePath}`);
      let hits = 0;
      for (const tok of routeTokens) {
        if (tokens.has(tok)) hits += 1;
      }
      return { path: normalizeRoutePath(r.path), hits };
    })
    .filter((item) => item.hits > 0)
    .sort((a, b) => b.hits - a.hits);

  return scored.slice(0, 5).map((s) => s.path);
}

function matchCodeEndpointsForFeature(
  title: string,
  text: string,
  endpoints: string[],
): string[] {
  const tokens = extractKeywords(`${title} ${text}`);
  if (tokens.size === 0 || endpoints.length === 0) return [];

  return endpoints
    .filter((ep) => {
      const epTokens = extractKeywords(ep);
      for (const tok of epTokens) {
        if (tokens.has(tok)) return true;
      }
      return false;
    })
    .slice(0, 3);
}

function findUnitForFeature(
  run: ReviewRun,
  feature: StandardizedPrdFeature,
  routeUrl: string,
): AngularUnit | undefined {
  const units = run.units ?? [];
  if (units.length === 0) return undefined;

  const featureTokens = extractKeywords(
    `${feature.title} ${feature.userGoal} ${feature.relatedRoutes.join(' ')} ${routeUrl}`,
  );

  let bestUnit: AngularUnit | undefined;
  let bestScore = 0;

  for (const unit of units) {
    const unitTokens = extractKeywords(
      `${unit.name} ${unit.featureCluster} ${unit.basePath} ${unit.files.map((f) => f.path).join(' ')}`,
    );
    let score = 0;
    for (const tok of unitTokens) {
      if (featureTokens.has(tok)) score += 1;
    }
    if (score > bestScore) {
      bestScore = score;
      bestUnit = unit;
    }
  }

  return bestUnit ?? units[0];
}

function isFeatureCoveredByList(
  inferred: StandardizedPrdFeature,
  existing: StandardizedPrdFeature[],
): boolean {
  const infRoutes = new Set(inferred.relatedRoutes.map((r) => normalizeRoutePath(r).toLowerCase()));
  const infTokens = extractKeywords(`${inferred.title} ${inferred.relatedRoutes.join(' ')}`);

  for (const feat of existing) {
    for (const r of feat.relatedRoutes) {
      const norm = normalizeRoutePath(r).toLowerCase();
      if (norm !== '/' && infRoutes.has(norm)) return true;
    }
    const featTokens = extractKeywords(
      `${feat.title} ${feat.userGoal} ${feat.acceptanceCriteria.join(' ')} ${feat.relatedRoutes.join(' ')}`,
    );
    for (const tok of infTokens) {
      if (featTokens.has(tok)) return true;
    }
  }
  return false;
}

function mergeDetectedRoutes(
  baseRoutes: DetectedPrRoute[],
  features: StandardizedPrdFeature[],
  testCases: PrTestCase[],
): DetectedPrRoute[] {
  const byPath = new Map<string, DetectedPrRoute>();
  for (const route of baseRoutes) {
    byPath.set(normalizeRoutePath(route.path), route);
  }
  for (const feature of features) {
    for (const r of feature.relatedRoutes) {
      const norm = normalizeRoutePath(r);
      if (!byPath.has(norm)) {
        byPath.set(norm, {
          path: norm,
          filePath: 'prd-specification.md',
          changedInPr: true,
        });
      }
    }
  }
  for (const tc of testCases) {
    const norm = normalizeRoutePath(tc.routePath);
    if (!byPath.has(norm)) {
      byPath.set(norm, {
        path: norm,
        filePath: tc.sourceFilePath,
        changedInPr: true,
      });
    }
    for (const step of tc.steps) {
      if (step.action === 'goto' && step.value) {
        const stepNorm = normalizeRoutePath(step.value);
        if (!byPath.has(stepNorm)) {
          byPath.set(stepNorm, {
            path: stepNorm,
            filePath: tc.sourceFilePath,
            changedInPr: true,
          });
        }
      }
    }
  }
  return Array.from(byPath.values());
}

// ============================================================================
// Pure Utilities
// ============================================================================

function extractPrDescription(pr: ReviewRun['pr'] | undefined): string {
  if (!pr || typeof pr !== 'object') return '';
  const extended = pr as { description?: unknown; body?: unknown };
  const candidate = extended.description ?? extended.body;
  return typeof candidate === 'string' ? candidate.trim() : '';
}

function isSensitiveFeature(feature: StandardizedPrdFeature): boolean {
  const combined = [
    feature.title,
    feature.userGoal,
    ...feature.edgeCases,
    ...feature.relatedRoutes,
    ...feature.relatedEndpoints,
  ].join(' ');
  return SENSITIVE_FEATURE_RE.test(combined);
}

function inferFeaturePriority(
  title: string,
  rawText: string,
  run: ReviewRun,
): StandardizedPrdFeature['priority'] {
  const headingLine = rawText.split('\n')[0] ?? title;
  if (/\[p0\]|\bp0\b/i.test(headingLine)) return 'p0';
  if (/\[p2\]|\bp2\b/i.test(headingLine)) return 'p2';
  if (/\[p1\]|\bp1\b/i.test(headingLine)) return 'p1';

  const combined = `${title}\n${rawText}`;
  if (P0_HINT_RE.test(combined)) return 'p0';
  if (P2_HINT_RE.test(headingLine)) return 'p2';
  if (P1_HINT_RE.test(combined)) return 'p1';

  const featureTokens = extractKeywords(title);
  for (const unit of run.units ?? []) {
    if (unit.riskTier !== 'critical') continue;
    const unitTokens = extractKeywords(`${unit.name} ${unit.featureCluster}`);
    for (const tok of unitTokens) {
      if (featureTokens.has(tok)) return 'p0';
    }
  }
  return 'p1';
}

function priorityRank(priority: StandardizedPrdFeature['priority']): number {
  if (priority === 'p0') return 3;
  if (priority === 'p1') return 2;
  return 1;
}

function riskTierRank(tier: AngularUnit['riskTier']): number {
  switch (tier) {
    case 'critical':
      return 4;
    case 'high':
      return 3;
    case 'medium':
      return 2;
    case 'low':
      return 1;
    default:
      return 0;
  }
}

function buildDefaultProductSummary(
  run: ReviewRun,
  features: StandardizedPrdFeature[],
  source: StandardizedPrd['source'],
): string {
  const prTitle = run.pr?.title?.trim() || run.repoName;
  const featureNames = features
    .slice(0, 3)
    .map((f) => f.title)
    .join(', ');
  const origin =
    source === 'user-prd'
      ? 'Parsed from PRD specification'
      : source === 'hybrid'
        ? 'Combined from PRD specification and PR code analysis'
        : 'Synthesized from PR diff units and review findings';
  return truncateText(`${prTitle} — ${origin} (${features.length} feature(s): ${featureNames}).`, 260);
}

function formatFeatureTitle(groupKey: string, unit: AngularUnit): string {
  if (groupKey === unit.name) return unit.name;
  const words = groupKey
    .split(/[-_/]+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1));
  return words.length > 0 ? `${words.join(' ')} (${unit.name})` : unit.name;
}

function cleanHeadingTitle(heading: string): string {
  return heading
    .replace(/\s*\(\s*`?\/[a-zA-Z0-9._:{}/-]+`?\s*\)\s*/g, ' ')
    .replace(/\s*`(\/[a-zA-Z0-9._:{}/-]+)`\s*/g, ' ')
    .replace(/\s*\[(P[012])\]\s*/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function cleanBulletText(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function stripTrailingPunctuation(token: string): string {
  return token.replace(/[.,;:!?)'"`\]}>]+$/g, '');
}

function normalizeRoutePath(routePath: string): string {
  const trimmed = routePath.trim();
  if (!trimmed) return '/';
  const withoutQuery = trimmed.split(/[?#]/)[0] ?? '/';
  const collapsed = `/${withoutQuery}`.replace(/\/+/g, '/');
  return collapsed.length > 1 ? collapsed.replace(/\/+$/, '') : '/';
}

function materializeRoutePath(routePath: string): string {
  return normalizeRoutePath(routePath)
    .replace(/:([a-zA-Z0-9_]+)/g, '1')
    .replace(/\[[^\]]+\]/g, '1')
    .replace(/\{[^}]+\}/g, '1');
}

function cleanCodeEndpoint(raw: string): string | null {
  const cleaned = raw.trim().replace(/\$\{[^}]+\}/g, ':id');
  const apiIdx = cleaned.indexOf('/api/');
  if (apiIdx >= 0) {
    return normalizeRoutePath(cleaned.slice(apiIdx));
  }
  if (cleaned.startsWith('/')) {
    return normalizeRoutePath(cleaned);
  }
  return null;
}

function getFileSourceText(file: ParsedFileDiff): string {
  if (typeof file.newContent === 'string' && file.newContent.length > 0) {
    return file.newContent;
  }
  const lines: string[] = [];
  for (const hunk of file.hunks ?? []) {
    for (const line of hunk.lines ?? []) {
      if (line.type !== 'del') lines.push(line.content);
    }
  }
  return lines.join('\n');
}

function extractAttr(attrs: string, name: string): string | undefined {
  const re = new RegExp(`\\b${name}\\s*=\\s*["']([^"']+)["']`, 'i');
  return re.exec(attrs)?.[1]?.trim();
}

function sampleValueForInput(label: string, inputType: string): string {
  const lower = `${label} ${inputType}`.toLowerCase();
  if (lower.includes('email')) return 'qa-user@example.com';
  if (lower.includes('phone') || lower.includes('tel')) return '0901234567';
  if (lower.includes('coupon') || lower.includes('promo') || lower.includes('code')) return 'SAVE20';
  if (lower.includes('number') || lower.includes('qty') || lower.includes('amount')) return '2';
  if (lower.includes('password')) return 'PrismTest#2026';
  return 'Prism QA Sample';
}

function collectFindingIdsForUnit(
  run: ReviewRun,
  unit: AngularUnit | undefined,
): string[] {
  if (!unit) return [];
  return (run.findings ?? [])
    .filter((f) => f.unitId === unit.id)
    .slice(0, 6)
    .map((f) => f.id);
}

function extractKeywords(text: string): Set<string> {
  const tokens = new Set<string>();
  const normalized = text
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .replace(/[^a-z0-9\p{L}]+/gu, ' ');

  for (const word of normalized.split(' ')) {
    if (word.length < 3 || GENERIC_CLUSTERS.has(word)) continue;
    tokens.add(word);
    if (word.endsWith('s') && word.length >= 4 && !word.endsWith('ss')) {
      tokens.add(word.slice(0, -1));
    }
  }
  return tokens;
}

function normalizeDedupTitle(title: string): string {
  return title
    .toLowerCase()
    .replace(/^(?:\[?\s*regression(?:\s+guard)?\s*\]?\s*[:\-–—]*\s*)+/i, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function alignBaseUrlInPlaywrightCode(code: string, baseUrl: string): string {
  return code.replace(
    /process\.env\.PRISM_BASE_URL\s*\?\?\s*'[^']*'/,
    `process.env.PRISM_BASE_URL ?? '${escapeSingleQuoted(baseUrl)}'`,
  );
}

function toCleanStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    .map((item) => item.trim());
}

function pushUnique(target: string[], items: string[]): void {
  for (const item of items) {
    if (item && !target.includes(item)) {
      target.push(item);
    }
  }
}

function shortHash(input: string): string {
  return createHash('sha256').update(input).digest('hex').slice(0, 8);
}

function truncateText(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  return `${text.slice(0, maxLen - 1).trimEnd()}…`;
}

function sanitizeSingleLine(value: string): string {
  return value.replace(/\r?\n/g, ' ').replace(/\*\//g, '* /').trim();
}

function sanitizeJsDoc(value: string): string {
  return value.replace(/\*\//g, '* /').replace(/\r?\n/g, ' ');
}

function escapeSingleQuoted(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'")
    .replace(/\r?\n/g, ' ');
}

function escapeTemplateLiteral(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/`/g, '\\`')
    .replace(/\$\{/g, '\\${')
    .replace(/\r?\n/g, ' ');
}

function escapeAttr(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}
